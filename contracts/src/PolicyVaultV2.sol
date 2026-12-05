// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { IHederaScheduleService } from "./interfaces/IHederaScheduleService.sol";

/// @title PolicyVault (v2 — Hardened Two-Sided Parametric DeFi Protection Vault on Hedera EVM)
/// @notice Enforces zero-backdoor, solvent, keeperless parametric protection on Hedera EVM:
/// @dev Cryptographic & solvency invariants:
///      1. Strict Solvency Separation: `totalLockedCollateral`, `protocolFeesAccrued`, `totalClaimableBalances`, and
///         `gasTankBalance` are explicitly accounted so HIP-1215 scheduling fees can NEVER touch locked policy collateral.
///      2. Zero-Backdoor Payout Authorization (NO `scheduleExecutor` EOA bypass!):
///         - Path A (`executePayout`): callable ONLY by `policy.triggerAccount` — a per-policy Hedera account controlled
///           by nested KeyList(2-of-2: [Underwriter_PreSigned, ThresholdKey(2-of-3: [LabA, LabB, LabC])]).
///         - Path B (`executePayoutWithUnderwriterSig`): callable with a cryptographic EIP-712 `UnderwriterPreAuth`
///           signature from `policy.underwriter` PLUS >= 2 distinct `policyLabs` TRIGGERED attestations on-chain.
///         In BOTH paths, even 3 colluding AI labs CANNOT execute payout without the Underwriter's cryptographic consent,
///         and payout destination is hardcoded to `policy.buyer`.
///      3. Per-Policy Immutable Tribunal Snapshot + Address-Keyed Attestations:
///         `policyLabs[policyId]` is frozen at `bindPolicy` time and attestations are keyed by `address` (never index),
///         preventing single-lab double-voting or retroactive lab replacement. Labs that attested `NOT_TRIGGERED` early
///         can still upgrade to `TRIGGERED` if the event occurs later before `expiry`.
///      4. Disjoint Settlement Grace Window + Live `+3s` HIP-1215 Buffer:
///         `executePayout` is valid while `block.timestamp <= refundAfter`; `expirePolicy` unlocks strictly after
///         `block.timestamp > refundAfter`, and HIP-1215 (`0x16b`) schedules at `refundAfter + 3` so Hedera EVM
///         block-start timestamps are guaranteed eligible on consensus execution.
///      5. DoS-Resistant Pull-Fallback Settlement: attempts direct HBAR credit first, falling back to `claimableBalances`
///         if a smart-contract recipient reverts — guaranteeing HIP-1215 expiry refunds and payouts can never be bricked.
contract PolicyVaultV2 {
    address public constant HSS_PRECOMPILE = address(0x16b);
    int64 public constant HEDERA_SUCCESS = 22;
    uint256 public constant EXPIRY_CALLBACK_GAS = 300_000;
    uint16 public constant PROTOCOL_FEE_BPS = 50; // 0.50% origination fee on premiums
    uint16 public constant BPS_DENOMINATOR = 10_000;
    uint256 public constant MIN_PAYOUT_TINYBARS = 10_000_000; // 0.10 HBAR minimum (prevents dust gas-tank griefing)
    uint64 public constant MIN_DURATION_SEC = 30;
    uint64 public constant MAX_DURATION_SEC = 30 days;
    uint64 public constant SETTLEMENT_GRACE_SEC = 10; // Disjoint window after coverage expiry before refund unlocks
    uint256 public constant MIN_GAS_TANK_RESERVE = 15_000_000; // 0.15 HBAR min gas tank to attempt 0x16b self-schedule

    // EIP-712 Underwriter Pre-Authorization (for zero-backdoor EVM/Edge settlement)
    bytes32 public constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 public constant NAME_HASH = keccak256("ClauseCoverPolicyVault");
    bytes32 public constant VERSION_HASH = keccak256("2");
    bytes32 public constant UNDERWRITER_PREAUTH_TYPEHASH =
        keccak256(
            "UnderwriterPayoutPreAuth(uint256 policyId,bytes32 clauseHash,address buyer,address underwriter,uint256 payoutAmount,uint64 expiry)"
        );

    enum PolicyStatus {
        NONE,
        ACTIVE,
        PAID_OUT,
        EXPIRED_REFUNDED
    }

    struct Policy {
        uint256 id;
        bytes32 clauseHash;            // keccak256 of canonical ENS clause JSON
        string ensPolicyName;          // e.g. "policy-1.clausecover.eth" or "clausecover.eth"
        address buyer;                 // Protected DeFi user / agent receiving payout on trigger
        address underwriter;           // Winning AI underwriter agent posting 100% payout collateral
        uint256 underwriterAgentId;    // On-chain Hedera ERC-8004 agent token ID (e.g. 267/268/269)
        address triggerAccount;        // Dedicated Hedera KeyList(2-of-2: [UW, 2-of-3 Labs]) payer account
        uint256 payoutAmount;          // 100% locked collateral in Hedera EVM tinybars (1 HBAR = 10^8 tinybars)
        uint256 premiumPaid;           // Buyer's premium in Hedera EVM tinybars
        uint256 protocolFee;           // 0.50% fee retained by protocol treasury (tinybars)
        uint64 createdAt;
        uint64 expiry;                 // Coverage end unix timestamp
        uint64 refundAfter;            // expiry + SETTLEMENT_GRACE_SEC (strictly disjoint payout vs refund)
        PolicyStatus status;
        address expiryScheduleAddress; // Returned by Hedera HIP-1215 0x16b scheduleCall
        uint8 triggerAttestations;     // Count of distinct policyLabs attesting TRIGGERED
        uint8 rejectAttestations;      // Count of distinct policyLabs currently attesting NOT_TRIGGERED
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
    address public immutable erc8004Registry;
    uint256 private immutable _initialChainId;
    bytes32 private immutable _initialDomainSeparator;

    address public owner;
    uint256 public nextPolicyId = 1;
    uint256 public totalLockedCollateral;
    uint256 public protocolFeesAccrued;
    uint256 public totalClaimableBalances;
    uint256 private _locked = 1;

    /// @notice Active default tribunal verifier addresses snapshotted into newly bound policies
    address[3] public tribunalLabs;

    mapping(uint256 => Policy) public policies;
    mapping(uint256 => address[3]) public policyLabs;
    mapping(uint256 => mapping(address => LabAttestation)) public labAttestations;
    mapping(address => UnderwriterStats) public underwriterStats;
    mapping(address => uint256) public claimableBalances;

    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event TribunalLabsUpdated(address lab0, address lab1, address lab2);
    event PolicyBound(
        uint256 indexed policyId,
        bytes32 indexed clauseHash,
        string ensPolicyName,
        address indexed buyer,
        address underwriter,
        uint256 underwriterAgentId,
        address triggerAccount,
        uint256 payoutAmount,
        uint256 premiumPaid,
        uint64 expiry,
        uint64 refundAfter
    );
    event ExpiryAutoScheduled(
        uint256 indexed policyId,
        address indexed scheduleAddress,
        uint64 targetSecond,
        int64 responseCode
    );
    event ExpiryScheduleFallback(uint256 indexed policyId, int64 responseCode);
    event LabAttested(
        uint256 indexed policyId,
        address indexed labAddress,
        bool triggered,
        bytes32 evidenceHash,
        uint64 hcsSequence
    );
    event PolicyPaidOut(
        uint256 indexed policyId,
        address indexed buyer,
        address indexed executor,
        uint256 payoutAmount,
        uint8 triggerAttestations,
        bool viaEip712PreAuth
    );
    event PolicyExpiredRefunded(
        uint256 indexed policyId,
        address indexed underwriter,
        uint256 refundAmount,
        bool triggeredByHssSelfCall
    );
    event BalanceCreditedForPull(address indexed recipient, uint256 amount);
    event ClaimableWithdrawn(address indexed recipient, uint256 amount);
    event GasTankFunded(address indexed sender, uint256 amount);
    event GasTankWithdrawn(address indexed to, uint256 amount);
    event ProtocolFeesWithdrawn(address indexed treasury, uint256 amount);

    error Unauthorized();
    error InvalidParams();
    error PolicyNotActive();
    error PolicyExpired();
    error PolicyNotYetExpired();
    error InsufficientFunding();
    error AlreadyAttestedTriggered();
    error QuorumNotRecorded();
    error InvalidUnderwriterSignature();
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

    constructor(address _treasury, address _erc8004Registry, address[3] memory _tribunalLabs) payable {
        if (_treasury == address(0)) revert InvalidParams();
        treasury = _treasury;
        erc8004Registry = _erc8004Registry;
        owner = msg.sender;
        _setTribunalLabs(_tribunalLabs);
        _initialChainId = block.chainid;
        _initialDomainSeparator = _computeDomainSeparator();
    }

    /// @notice Allows funding PolicyVault's dedicated HBAR gas tank for Hedera HIP-1215 (`0x16b`) self-scheduling.
    receive() external payable {
        emit GasTankFunded(msg.sender, msg.value);
    }

    function DOMAIN_SEPARATOR() public view returns (bytes32) {
        return block.chainid == _initialChainId ? _initialDomainSeparator : _computeDomainSeparator();
    }

    function _computeDomainSeparator() internal view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, address(this)));
    }

    /// @notice Returns the unencumbered HBAR gas tank balance strictly above all user/treasury liabilities.
    function availableGasTank() public view returns (uint256) {
        uint256 liabilities = totalLockedCollateral + protocolFeesAccrued + totalClaimableBalances;
        uint256 bal = address(this).balance;
        return bal > liabilities ? bal - liabilities : 0;
    }

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert InvalidParams();
        address prev = owner;
        owner = newOwner;
        emit OwnershipTransferred(prev, newOwner);
    }

    /// @notice Updates default tribunal labs for FUTURE policies only (existing policies keep their immutable snapshot).
    function setTribunalLabs(address[3] calldata _labs) external onlyOwner {
        _setTribunalLabs(_labs);
    }

    function _setTribunalLabs(address[3] memory _labs) internal {
        for (uint8 i = 0; i < 3; i++) {
            if (_labs[i] == address(0)) revert InvalidParams();
            for (uint8 j = 0; j < i; j++) {
                if (_labs[i] == _labs[j]) revert InvalidParams();
            }
            tribunalLabs[i] = _labs[i];
        }
        emit TribunalLabsUpdated(_labs[0], _labs[1], _labs[2]);
    }

    /// @notice Binds a 100%-collateralized two-sided parametric protection policy.
    /// @dev `msg.value` must be >= `payoutAmount + premiumPaid` (tinybars on Hedera EVM, 1 HBAR = 10^8 tinybars).
    ///      Excess `msg.value` above `payoutAmount + premiumPaid` explicitly funds the HIP-1215 gas tank.
    function bindPolicy(
        bytes32 clauseHash,
        string calldata ensPolicyName,
        address buyer,
        address underwriter,
        uint256 underwriterAgentId,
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
            payoutAmount < MIN_PAYOUT_TINYBARS ||
            premiumPaid == 0 ||
            premiumPaid >= payoutAmount ||
            expiry < block.timestamp + MIN_DURATION_SEC ||
            expiry > block.timestamp + MAX_DURATION_SEC
        ) {
            revert InvalidParams();
        }
        if (msg.value < payoutAmount + premiumPaid) {
            revert InsufficientFunding();
        }

        uint256 protocolFee = (premiumPaid * PROTOCOL_FEE_BPS) / BPS_DENOMINATOR;
        uint256 netPremium = premiumPaid - protocolFee;
        uint64 refundAfter = expiry + SETTLEMENT_GRACE_SEC;

        protocolFeesAccrued += protocolFee;
        totalLockedCollateral += payoutAmount;

        policyId = nextPolicyId++;
        Policy storage p = policies[policyId];
        p.id = policyId;
        p.clauseHash = clauseHash;
        p.ensPolicyName = ensPolicyName;
        p.buyer = buyer;
        p.underwriter = underwriter;
        p.underwriterAgentId = underwriterAgentId;
        p.triggerAccount = triggerAccount;
        p.payoutAmount = payoutAmount;
        p.premiumPaid = premiumPaid;
        p.protocolFee = protocolFee;
        p.createdAt = uint64(block.timestamp);
        p.expiry = expiry;
        p.refundAfter = refundAfter;
        p.status = PolicyStatus.ACTIVE;

        // Snapshot immutable tribunal verifier addresses for this policy
        policyLabs[policyId] = tribunalLabs;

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
            underwriterAgentId,
            triggerAccount,
            payoutAmount,
            premiumPaid,
            expiry,
            refundAfter
        );

        // Immediately settle net premium to underwriter (with pull fallback so binding can never be DoS'd)
        _deliverOrCredit(underwriter, netPremium);

        // Only attempt HIP-1215 self-scheduling if dedicated unencumbered gas tank has safe reserve
        if (autoScheduleExpiry) {
            _tryScheduleExpiry(policyId, refundAfter);
        }
    }

    function _tryScheduleExpiry(uint256 policyId, uint64 refundAfter) internal {
        // Strict solvency gate: never let 0x16b dip into locked policy collateral or accrued fees
        if (availableGasTank() < MIN_GAS_TANK_RESERVE) {
            emit ExpiryScheduleFallback(policyId, -4);
            return;
        }

        IHederaScheduleService hss = IHederaScheduleService(HSS_PRECOMPILE);
        bytes memory cb = abi.encodeCall(this.expirePolicy, (policyId));
        // Schedule strictly after refundAfter (+3s) so Hedera EVM block-start timestamp is guaranteed > refundAfter
        uint64 targetSecond = refundAfter + 3;

        try hss.hasScheduleCapacity(uint256(targetSecond), EXPIRY_CALLBACK_GAS) returns (bool hasCap) {
            if (!hasCap) {
                emit ExpiryScheduleFallback(policyId, -1);
                return;
            }
        } catch {
            emit ExpiryScheduleFallback(policyId, -2);
            return;
        }

        try hss.scheduleCall(address(this), uint256(targetSecond), EXPIRY_CALLBACK_GAS, 0, cb) returns (
            int64 rc,
            address scheduleAddr
        ) {
            if (rc == HEDERA_SUCCESS && scheduleAddr != address(0)) {
                policies[policyId].expiryScheduleAddress = scheduleAddr;
                emit ExpiryAutoScheduled(policyId, scheduleAddr, targetSecond, rc);
            } else {
                emit ExpiryScheduleFallback(policyId, rc);
            }
        } catch {
            emit ExpiryScheduleFallback(policyId, -3);
        }
    }

    function _isPolicyLab(uint256 policyId, address candidate) internal view returns (bool) {
        address[3] storage labs = policyLabs[policyId];
        return (candidate == labs[0] || candidate == labs[1] || candidate == labs[2]);
    }

    /// @notice Each policy-snapshotted frontier-lab tribunal verifier records its HCS-backed attestation on-chain.
    /// @dev Keyed by `msg.sender` (never mutable index). A lab that previously attested `NOT_TRIGGERED` early can
    ///      upgrade to `TRIGGERED` if the covered event occurs later before `refundAfter`; `TRIGGERED` is final.
    function recordLabAttestation(
        uint256 policyId,
        bool triggered,
        bytes32 evidenceHash,
        uint64 hcsSequence
    ) external {
        Policy storage p = policies[policyId];
        if (p.status != PolicyStatus.ACTIVE) revert PolicyNotActive();
        if (block.timestamp > p.refundAfter) revert PolicyExpired();
        if (!_isPolicyLab(policyId, msg.sender)) revert Unauthorized();
        if (evidenceHash == bytes32(0)) revert InvalidParams();

        LabAttestation storage att = labAttestations[policyId][msg.sender];
        if (att.submitted) {
            // Once TRIGGERED is recorded, prevent duplicate votes
            if (att.triggered) revert AlreadyAttestedTriggered();
            // Allow upgrading an earlier NOT_TRIGGERED check to TRIGGERED, or refreshing NOT_TRIGGERED evidence
            if (triggered) {
                p.rejectAttestations -= 1;
                p.triggerAttestations += 1;
            }
        } else {
            att.submitted = true;
            if (triggered) {
                p.triggerAttestations += 1;
            } else {
                p.rejectAttestations += 1;
            }
        }

        att.triggered = triggered;
        att.evidenceHash = evidenceHash;
        att.hcsSequence = hcsSequence;
        att.timestamp = uint64(block.timestamp);

        emit LabAttested(policyId, msg.sender, triggered, evidenceHash, hcsSequence);
    }

    /// @notice Path A — Executes instant payout to `policy.buyer` strictly from Hedera's nested KeyList `triggerAccount`.
    /// @dev ZERO `scheduleExecutor` backdoor: `msg.sender` MUST equal `p.triggerAccount`, which Hedera consensus
    ///      protects with `KeyList(2-of-2: [Underwriter_PreSigned, ThresholdKey(2-of-3: Labs)])`.
    function executePayout(uint256 policyId) external nonReentrant {
        Policy storage p = policies[policyId];
        if (p.status != PolicyStatus.ACTIVE) revert PolicyNotActive();
        if (msg.sender != p.triggerAccount) revert Unauthorized();
        if (block.timestamp > p.refundAfter) revert PolicyExpired();
        if (p.triggerAttestations < 2) revert QuorumNotRecorded();

        _finalizePayout(policyId, p, false);
    }

    /// @notice Path B — Zero-backdoor cryptographic EVM/Edge payout authorized by Underwriter's EIP-712 pre-signature
    ///         AND >= 2 distinct `policyLabs` on-chain TRIGGERED attestations.
    function executePayoutWithUnderwriterSig(
        uint256 policyId,
        bytes calldata underwriterPreSig
    ) external nonReentrant {
        Policy storage p = policies[policyId];
        if (p.status != PolicyStatus.ACTIVE) revert PolicyNotActive();
        if (block.timestamp > p.refundAfter) revert PolicyExpired();
        if (p.triggerAttestations < 2) revert QuorumNotRecorded();

        bytes32 digest = computeUnderwriterPreAuthDigest(policyId);
        address recovered = _recoverSigner(digest, underwriterPreSig);
        if (recovered == address(0) || recovered != p.underwriter) revert InvalidUnderwriterSignature();

        _finalizePayout(policyId, p, true);
    }

    function computeUnderwriterPreAuthDigest(uint256 policyId) public view returns (bytes32) {
        Policy storage p = policies[policyId];
        bytes32 structHash = keccak256(
            abi.encode(
                UNDERWRITER_PREAUTH_TYPEHASH,
                p.id,
                p.clauseHash,
                p.buyer,
                p.underwriter,
                p.payoutAmount,
                p.expiry
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR(), structHash));
    }

    function _finalizePayout(uint256 policyId, Policy storage p, bool viaEip712) internal {
        p.status = PolicyStatus.PAID_OUT;
        uint256 amount = p.payoutAmount;
        address recipient = p.buyer;

        totalLockedCollateral -= amount;
        UnderwriterStats storage stats = underwriterStats[p.underwriter];
        stats.totalPayoutsMade += amount;
        stats.activeExposure -= amount;

        emit PolicyPaidOut(policyId, recipient, msg.sender, amount, p.triggerAttestations, viaEip712);
        _deliverOrCredit(recipient, amount);
    }

    /// @notice Returns 100% locked collateral to `policy.underwriter` strictly after `refundAfter` (`expiry + grace`).
    /// @dev Automatically invoked by Hedera HIP-1215 (`0x16b`) where `msg.sender == address(this)`, and permissionless
    ///      after `refundAfter` as a liveness safety net.
    function expirePolicy(uint256 policyId) external nonReentrant {
        Policy storage p = policies[policyId];
        if (p.status != PolicyStatus.ACTIVE) revert PolicyNotActive();
        if (block.timestamp <= p.refundAfter) revert PolicyNotYetExpired();

        p.status = PolicyStatus.EXPIRED_REFUNDED;
        uint256 refund = p.payoutAmount;
        address uw = p.underwriter;

        totalLockedCollateral -= refund;
        underwriterStats[uw].activeExposure -= refund;

        bool byHss = (msg.sender == address(this));
        emit PolicyExpiredRefunded(policyId, uw, refund, byHss);
        _deliverOrCredit(uw, refund);
    }

    /// @notice Pull-fallback withdrawal for smart-contract recipients that could not receive direct HBAR push.
    function withdrawClaimable() external nonReentrant {
        uint256 amount = claimableBalances[msg.sender];
        if (amount == 0) revert InvalidParams();
        claimableBalances[msg.sender] = 0;
        totalClaimableBalances -= amount;

        emit ClaimableWithdrawn(msg.sender, amount);
        (bool ok, ) = payable(msg.sender).call{ value: amount }("");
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

    /// @notice Allows owner to reclaim ONLY surplus gas-tank HBAR strictly above all locked user & fee liabilities.
    function withdrawGasTank(address payable to, uint256 amount) external onlyOwner nonReentrant {
        if (to == address(0) || amount == 0 || amount > availableGasTank()) revert InvalidParams();
        emit GasTankWithdrawn(to, amount);
        (bool ok, ) = to.call{ value: amount }("");
        if (!ok) revert TransferFailed();
    }

    function _deliverOrCredit(address recipient, uint256 amount) internal {
        // Bounded gas push so a malicious receiver contract cannot consume HIP-1215 callback gas
        (bool ok, ) = payable(recipient).call{ value: amount, gas: 30_000 }("");
        if (!ok) {
            claimableBalances[recipient] += amount;
            totalClaimableBalances += amount;
            emit BalanceCreditedForPull(recipient, amount);
        }
    }

    function _recoverSigner(bytes32 digest, bytes memory sig) internal pure returns (address) {
        if (sig.length != 65) return address(0);
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly ("memory-safe") {
            r := mload(add(sig, 32))
            s := mload(add(sig, 64))
            v := byte(0, mload(add(sig, 96)))
        }
        if (v < 27) v += 27;
        if (v != 27 && v != 28) return address(0);
        if (uint256(s) > 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0) {
            return address(0);
        }
        return ecrecover(digest, v, r, s);
    }

    function getPolicy(uint256 policyId) external view returns (Policy memory) {
        return policies[policyId];
    }

    function getPolicyLabs(uint256 policyId) external view returns (address[3] memory) {
        return policyLabs[policyId];
    }

    function getAttestation(uint256 policyId, address labAddress)
        external
        view
        returns (LabAttestation memory)
    {
        return labAttestations[policyId][labAddress];
    }

    function getUnderwriterStats(address underwriter)
        external
        view
        returns (UnderwriterStats memory)
    {
        return underwriterStats[underwriter];
    }
}
