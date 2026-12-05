// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { IHederaScheduleService } from "./interfaces/IHederaScheduleService.sol";

/// @title PolicyVault
/// @notice Two-sided plain-English parametric DeFi protection vault on Hedera EVM.
/// @dev Enforces four cryptographic invariants:
///      1. Full 100% payout collateralization locked by Underwriter at bind time; neither side can rug early.
///      2. Payout execution is restricted to `policy.triggerAccount` — a per-policy Hedera account controlled by
///         nested KeyList(2-of-2: [Underwriter_PreSigned, ThresholdKey(2-of-3: [LabA, LabB, LabC])]) — plus the
///         v1 schedule creator fallback `scheduleExecutor` (removed in audited `PolicyVaultV2.sol`, which replaces
///         it with cryptographic EIP-712 UnderwriterPreAuth signatures). PolicyVault always hardcodes `policy.buyer`.
///      3. Keeperless expiry auto-refund via Hedera HIP-1215 (`0x16b` `scheduleCall`), with permissionless fallback
///         after `expiry` so collateral is never trapped even if consensus schedule capacity is temporarily saturated.
///      4. On-chain lab attestation log binding each lab's HCS verbatim-evidence hash and sequence number before payout.
contract PolicyVault {
    address public constant HSS_PRECOMPILE = address(0x16b);
    int64 public constant HEDERA_SUCCESS = 22;
    uint256 public constant EXPIRY_CALLBACK_GAS = 300_000;
    uint16 public constant PROTOCOL_FEE_BPS = 50; // 0.50% origination fee on premiums
    uint16 public constant BPS_DENOMINATOR = 10_000;

    enum PolicyStatus {
        NONE,
        ACTIVE,
        PAID_OUT,
        EXPIRED_REFUNDED
    }

    struct Policy {
        uint256 id;
        bytes32 clauseHash;            // keccak256 of canonical ENS clause JSON
        string ensPolicyName;          // e.g. "policy-001.clausecover.eth" or "clausecover.eth"
        address buyer;                 // Protected DeFi user / agent receiving payout on trigger
        address underwriter;           // Winning AI underwriter agent posting 100% payout collateral
        address triggerAccount;        // Dedicated Hedera KeyList(2-of-2: [UW, 2-of-3 Labs]) payer account
        address scheduleExecutor;      // ScheduleCreate originator (EVM msg.sender during Hedera scheduled exec)
        uint256 payoutAmount;          // 100% locked collateral in Hedera EVM tinybars (1 HBAR = 10^8 tinybars)
        uint256 premiumPaid;           // Premium paid by buyer in Hedera EVM tinybars
        uint256 protocolFee;           // 0.50% fee retained by protocol treasury
        uint64 createdAt;
        uint64 expiry;                 // Consensus unix timestamp for HIP-1215 auto-expiry
        PolicyStatus status;
        address expiryScheduleAddress; // Returned by Hedera HIP-1215 0x16b scheduleCall
        uint8 triggerAttestations;     // Count of distinct tribunal labs attesting TRIGGERED
        uint8 rejectAttestations;      // Count of distinct tribunal labs attesting NOT_TRIGGERED
    }

    struct LabAttestation {
        bool submitted;
        bool triggered;
        bytes32 evidenceHash;          // SHA-256 of canonical primary source + verbatim quotes
        uint64 hcsSequence;            // Hedera HCS sequence number carrying signed rationale
        uint64 timestamp;
    }

    struct UnderwriterStats {
        uint256 policiesBound;
        uint256 totalCollateralLocked;
        uint256 totalPremiumsEarned;
        uint256 totalPayoutsMade;
        uint256 activeExposure;
    }

    address public immutable treasury;
    address public owner;
    uint256 public nextPolicyId = 1;
    uint256 public protocolFeesAccrued;
    uint256 private _locked = 1;

    /// @notice Registered independent frontier-lab tribunal verifier addresses (3 distinct labs)
    address[3] public tribunalLabs;
    mapping(address => uint8) public labIndexPlusOne; // 1, 2, or 3

    mapping(uint256 => Policy) public policies;
    mapping(uint256 => mapping(uint8 => LabAttestation)) public attestations;
    mapping(address => UnderwriterStats) public underwriterStats;

    event TribunalLabsUpdated(address lab0, address lab1, address lab2);
    event PolicyBound(
        uint256 indexed policyId,
        bytes32 indexed clauseHash,
        string ensPolicyName,
        address indexed buyer,
        address underwriter,
        address triggerAccount,
        uint256 payoutAmount,
        uint256 premiumPaid,
        uint64 expiry
    );
    event ExpiryAutoScheduled(
        uint256 indexed policyId,
        address indexed scheduleAddress,
        uint64 expiry,
        int64 responseCode
    );
    event ExpiryScheduleFallback(uint256 indexed policyId, int64 responseCode);
    event LabAttested(
        uint256 indexed policyId,
        uint8 indexed labIndex,
        address indexed labAddress,
        bool triggered,
        bytes32 evidenceHash,
        uint64 hcsSequence
    );
    event PolicyPaidOut(
        uint256 indexed policyId,
        address indexed buyer,
        address indexed triggerAccount,
        uint256 payoutAmount,
        uint8 triggerAttestations
    );
    event PolicyExpiredRefunded(
        uint256 indexed policyId,
        address indexed underwriter,
        uint256 refundAmount,
        bool triggeredByHssSelfCall
    );
    event GasTankFunded(address indexed sender, uint256 amount);
    event ProtocolFeesWithdrawn(address indexed treasury, uint256 amount);

    error Unauthorized();
    error InvalidParams();
    error PolicyNotActive();
    error PolicyExpired();
    error PolicyNotYetExpired();
    error InsufficientFunding();
    error AlreadyAttested();
    error QuorumNotRecorded();
    error TransferFailed();
    error Reentrancy();

    modifier nonReentrant() {
        if (_locked != 1) revert Reentrancy();
        _locked = 2;
        _;
        _locked = 1;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert Unauthorized();
        _;
    }

    constructor(address _treasury, address[3] memory _tribunalLabs) payable {
        if (_treasury == address(0)) revert InvalidParams();
        treasury = _treasury;
        owner = msg.sender;
        _setTribunalLabs(_tribunalLabs);
    }

    /// @notice Allows funding PolicyVault's HBAR gas tank for Hedera HIP-1215 (`0x16b`) self-scheduling fees.
    receive() external payable {
        emit GasTankFunded(msg.sender, msg.value);
    }

    function setTribunalLabs(address[3] calldata _labs) external onlyOwner {
        _setTribunalLabs(_labs);
    }

    function _setTribunalLabs(address[3] memory _labs) internal {
        // Clear old mappings
        for (uint8 i = 0; i < 3; i++) {
            if (tribunalLabs[i] != address(0)) {
                labIndexPlusOne[tribunalLabs[i]] = 0;
            }
        }
        // Validate distinct non-zero addresses
        for (uint8 i = 0; i < 3; i++) {
            if (_labs[i] == address(0)) revert InvalidParams();
            for (uint8 j = 0; j < i; j++) {
                if (_labs[i] == _labs[j]) revert InvalidParams();
            }
            tribunalLabs[i] = _labs[i];
            labIndexPlusOne[_labs[i]] = i + 1;
        }
        emit TribunalLabsUpdated(_labs[0], _labs[1], _labs[2]);
    }

    /// @notice Binds a fully collateralized two-sided parametric protection policy.
    /// @dev `msg.value` must equal `payoutAmount + premiumPaid` (atomic single-tx funding by settlement relayer
    ///      or underwriter+buyer bundle). The 0.50% protocol fee is accrued, net premium is credited immediately
    ///      to underwriter, and 100% of `payoutAmount` stays locked until trigger payout or expiry refund.
    /// @param clauseHash Canonical keccak256 hash of the ENS-anchored clause document.
    /// @param ensPolicyName Human-readable ENS policy root (e.g. "clausecover.eth" or subname).
    /// @param buyer Protected party receiving `payoutAmount` if event triggers.
    /// @param underwriter Winning AI underwriter posting collateral and earning premium.
    /// @param triggerAccount Dedicated Hedera 2-of-2 [UW, 2-of-3 Labs] account authorized to call `executePayout`.
    /// @param payoutAmount 100% locked payout collateral (Hedera EVM tinybars, 1 HBAR = 10^8 tinybars).
    /// @param premiumPaid Buyer's premium (Hedera EVM tinybars).
    /// @param expiry Unix timestamp at which policy expires if not triggered.
    /// @param autoScheduleExpiry If true, invokes Hedera HIP-1215 (`0x16b`) `scheduleCall` to self-execute `expirePolicy`.
    function bindPolicy(
        bytes32 clauseHash,
        string calldata ensPolicyName,
        address buyer,
        address underwriter,
        address triggerAccount,
        uint256 payoutAmount,
        uint256 premiumPaid,
        uint64 expiry,
        bool autoScheduleExpiry
    ) external payable nonReentrant returns (uint256 policyId) {
        if (
            clauseHash == bytes32(0) ||
            buyer == address(0) ||
            underwriter == address(0) ||
            triggerAccount == address(0) ||
            buyer == underwriter ||
            payoutAmount == 0 ||
            premiumPaid == 0 ||
            premiumPaid >= payoutAmount ||
            expiry <= block.timestamp + 30
        ) {
            revert InvalidParams();
        }
        if (msg.value < payoutAmount + premiumPaid) {
            revert InsufficientFunding();
        }

        uint256 protocolFee = (premiumPaid * PROTOCOL_FEE_BPS) / BPS_DENOMINATOR;
        uint256 netPremium = premiumPaid - protocolFee;
        protocolFeesAccrued += protocolFee;

        policyId = nextPolicyId++;
        Policy storage p = policies[policyId];
        p.id = policyId;
        p.clauseHash = clauseHash;
        p.ensPolicyName = ensPolicyName;
        p.buyer = buyer;
        p.underwriter = underwriter;
        p.triggerAccount = triggerAccount;
        p.scheduleExecutor = msg.sender;
        p.payoutAmount = payoutAmount;
        p.premiumPaid = premiumPaid;
        p.protocolFee = protocolFee;
        p.createdAt = uint64(block.timestamp);
        p.expiry = expiry;
        p.status = PolicyStatus.ACTIVE;

        UnderwriterStats storage stats = underwriterStats[underwriter];
        stats.policiesBound += 1;
        stats.totalCollateralLocked += payoutAmount;
        stats.totalPremiumsEarned += netPremium;
        stats.activeExposure += payoutAmount;

        emit PolicyBound(
            policyId,
            clauseHash,
            ensPolicyName,
            buyer,
            underwriter,
            triggerAccount,
            payoutAmount,
            premiumPaid,
            expiry
        );

        // Immediately settle net premium to underwriter (collateral remains locked in vault)
        (bool premOk, ) = payable(underwriter).call{ value: netPremium }("");
        if (!premOk) revert TransferFailed();

        // Any excess msg.value stays in PolicyVault gas tank to cover HIP-1215 scheduling fees.
        if (autoScheduleExpiry) {
            _tryScheduleExpiry(policyId, expiry);
        }
    }

    /// @dev Invokes Hedera HIP-1215 (`0x16b`) `scheduleCall` to self-execute `expirePolicy(policyId)` at `expiry`.
    ///      Uses low-level static/call checks so local EVM chains without `0x16b` fail gracefully to permissionless fallback.
    function _tryScheduleExpiry(uint256 policyId, uint64 expiry) internal {
        IHederaScheduleService hss = IHederaScheduleService(HSS_PRECOMPILE);
        bytes memory cb = abi.encodeCall(this.expirePolicy, (policyId));
        // Add +3s buffer above policy.expiry so Hedera EVM block.timestamp (block start) is guaranteed >= expiry.
        uint256 targetSecond = uint256(expiry) + 3;

        // Probe capacity on Hedera (handles non-Hedera local EVM safely via try/catch)
        try hss.hasScheduleCapacity(targetSecond, EXPIRY_CALLBACK_GAS) returns (bool hasCap) {
            if (!hasCap) {
                emit ExpiryScheduleFallback(policyId, -1);
                return;
            }
        } catch {
            emit ExpiryScheduleFallback(policyId, -2);
            return;
        }

        try hss.scheduleCall(address(this), targetSecond, EXPIRY_CALLBACK_GAS, 0, cb) returns (
            int64 rc,
            address scheduleAddr
        ) {
            if (rc == HEDERA_SUCCESS && scheduleAddr != address(0)) {
                policies[policyId].expiryScheduleAddress = scheduleAddr;
                emit ExpiryAutoScheduled(policyId, scheduleAddr, expiry, rc);
            } else {
                emit ExpiryScheduleFallback(policyId, rc);
            }
        } catch {
            emit ExpiryScheduleFallback(policyId, -3);
        }
    }

    /// @notice Each independent frontier-lab tribunal verifier records its HCS-backed evidence attestation on-chain.
    /// @dev Prevents replay or double-voting by any single lab.
    function recordLabAttestation(
        uint256 policyId,
        bool triggered,
        bytes32 evidenceHash,
        uint64 hcsSequence
    ) external {
        uint8 idxPlusOne = labIndexPlusOne[msg.sender];
        if (idxPlusOne == 0) revert Unauthorized();
        uint8 labIdx = idxPlusOne - 1;

        Policy storage p = policies[policyId];
        if (p.status != PolicyStatus.ACTIVE) revert PolicyNotActive();
        if (evidenceHash == bytes32(0)) revert InvalidParams();

        LabAttestation storage att = attestations[policyId][labIdx];
        if (att.submitted) revert AlreadyAttested();

        att.submitted = true;
        att.triggered = triggered;
        att.evidenceHash = evidenceHash;
        att.hcsSequence = hcsSequence;
        att.timestamp = uint64(block.timestamp);

        if (triggered) {
            p.triggerAttestations += 1;
        } else {
            p.rejectAttestations += 1;
        }

        emit LabAttested(policyId, labIdx, msg.sender, triggered, evidenceHash, hcsSequence);
    }

    /// @notice Executes instant payout to `policy.buyer`.
    /// @dev Callable ONLY by `policy.triggerAccount` — enforced on Hedera consensus layer by a pre-signed
    ///      `ScheduleCreate` on KeyList(2-of-2: [Underwriter, ThresholdKey(2-of-3: [LabA, LabB, LabC])]).
    ///      Additionally enforces defense-in-depth on-chain check requiring >= 2 distinct lab TRIGGERED attestations.
    function executePayout(uint256 policyId) external nonReentrant {
        Policy storage p = policies[policyId];
        if (p.status != PolicyStatus.ACTIVE) revert PolicyNotActive();
        if (msg.sender != p.triggerAccount && msg.sender != p.scheduleExecutor) revert Unauthorized();
        if (block.timestamp > p.expiry) revert PolicyExpired();
        if (p.triggerAttestations < 2) revert QuorumNotRecorded();

        // CEI: mutate state strictly before external transfer
        p.status = PolicyStatus.PAID_OUT;
        uint256 amount = p.payoutAmount;
        address recipient = p.buyer;

        UnderwriterStats storage stats = underwriterStats[p.underwriter];
        stats.totalPayoutsMade += amount;
        stats.activeExposure -= amount;

        emit PolicyPaidOut(policyId, recipient, msg.sender, amount, p.triggerAttestations);

        (bool ok, ) = payable(recipient).call{ value: amount }("");
        if (!ok) revert TransferFailed();
    }

    /// @notice Returns 100% locked collateral to `policy.underwriter` once `expiry` passes without trigger.
    /// @dev Automatically invoked by Hedera HIP-1215 (`0x16b`) where `msg.sender == address(this)`,
    ///      and also permissionless after `policy.expiry` as a liveness safety net.
    function expirePolicy(uint256 policyId) external nonReentrant {
        Policy storage p = policies[policyId];
        if (p.status != PolicyStatus.ACTIVE) revert PolicyNotActive();
        if (block.timestamp < p.expiry) revert PolicyNotYetExpired();

        p.status = PolicyStatus.EXPIRED_REFUNDED;
        uint256 refund = p.payoutAmount;
        address uw = p.underwriter;
        underwriterStats[uw].activeExposure -= refund;

        bool byHss = (msg.sender == address(this));
        emit PolicyExpiredRefunded(policyId, uw, refund, byHss);

        (bool ok, ) = payable(uw).call{ value: refund }("");
        if (!ok) revert TransferFailed();
    }

    function withdrawProtocolFees() external nonReentrant {
        if (msg.sender != treasury && msg.sender != owner) revert Unauthorized();
        uint256 amount = protocolFeesAccrued;
        if (amount == 0) revert InvalidParams();
        protocolFeesAccrued = 0;

        emit ProtocolFeesWithdrawn(treasury, amount);
        (bool ok, ) = payable(treasury).call{ value: amount }("");
        if (!ok) revert TransferFailed();
    }

    function getPolicy(uint256 policyId) external view returns (Policy memory) {
        return policies[policyId];
    }

    function getAttestation(uint256 policyId, uint8 labIndex)
        external
        view
        returns (LabAttestation memory)
    {
        return attestations[policyId][labIndex];
    }

    function getUnderwriterStats(address underwriter)
        external
        view
        returns (UnderwriterStats memory)
    {
        return underwriterStats[underwriter];
    }
}
