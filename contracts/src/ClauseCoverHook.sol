// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title ClauseCoverHook (Uniswap v4 Directional Dynamic-Fee Event-Risk LP Shield)
/// @notice Protects Uniswap v4 Liquidity Providers from event-driven toxic flow (LVR) during black-swan
///         governance votes, protocol exploits, or stablecoin depegs — while keeping stabilizing counter-flow cheap.
/// @dev Deployed via CREATE2 to an address whose low 14 bits equal `BEFORE_INITIALIZE_FLAG | BEFORE_SWAP_FLAG` (`0x2080`),
///      compatible with official Uniswap v4 `PoolManager` (Sepolia: `0xE03A1074c86CFeDd5C142C4F04F1a1536e203543`).
///
///      Key Uniswap v4 engineering properties:
///      1. Directional Asymmetric LVR Shield: when event risk is ELEVATED/TRIGGERED, swaps in the toxic dump direction
///         (`params.zeroForOne == shield.toxicZeroForOne`) pay the surged LP fee (0.30% / 1.50%), while peg-restoring
///         counter-flow pays CALM fee (0.05%) so arbitrageurs can heal the pool without penalty.
///      2. Automatic TTL Time-Decay: surged states automatically decay back to CALM after `surgeExpiresAt`, ensuring
///         no pool can ever be permanently bricked at 1.50% if oracle labs go offline.
///      3. True Zero-SSTORE `beforeSwap` Hot Path: reads a single packed storage slot and emits `SwapFeeApplied` with
///         zero storage mutations during swap execution.
///      4. Cross-Chain Cryptographic Cohesion: risk updates require 2-of-3 distinct EIP-712 signatures from the same
///         independent frontier-lab Claims Tribunal anchored on Sepolia ENSv2 (`clausecover.eth`) and Hedera HCS.
contract ClauseCoverHook {
    // Uniswap v4 LPFeeLibrary bit flags
    uint24 public constant DYNAMIC_FEE_FLAG = 0x800000;
    uint24 public constant OVERRIDE_FEE_FLAG = 0x400000;

    // Fee schedule in hundredths of a bip (pips): 500 = 0.05%, 3000 = 0.30%, 15000 = 1.50%
    uint24 public constant CALM_FEE_PIPS = 500;
    uint24 public constant ELEVATED_FEE_PIPS = 3_000;
    uint24 public constant TRIGGERED_FEE_PIPS = 15_000;

    // Default TTL for elevated/triggered surge before automatic decay back to CALM (24 hours)
    uint64 public constant DEFAULT_SURGE_TTL = 24 hours;

    // EIP-712 constants
    bytes32 public constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 public constant NAME_HASH = keccak256("ClauseCoverHook");
    bytes32 public constant VERSION_HASH = keccak256("2");
    bytes32 public constant ALERT_TYPEHASH =
        keccak256(
            "ClauseCoverAlert(bytes32 poolId,uint8 newState,bytes32 clauseHash,bytes32 evidenceHash,uint64 hcsSequence,uint64 nonce,uint64 deadline)"
        );

    enum RiskState {
        CALM,
        ELEVATED,
        TRIGGERED
    }

    // Exact ABI layout matching Uniswap v4-core `PoolKey` and `SwapParams`
    struct PoolKey {
        address currency0;
        address currency1;
        uint24 fee;
        int24 tickSpacing;
        address hooks;
    }

    struct SwapParams {
        bool zeroForOne;
        int256 amountSpecified;
        uint160 sqrtPriceLimitX96;
    }

    /// @dev Packed first storage slot for ultra-cheap single-SLOAD `beforeSwap` hot path:
    ///      configured (1B) + toxicZeroForOne (1B) + state (1B) + surgeExpiresAt (8B) + updatedAt (8B) + nonce (8B) = 27B
    struct PoolShield {
        bool configured;
        bool toxicZeroForOne;      // Swap direction penalized during ELEVATED/TRIGGERED surges
        RiskState state;
        uint64 surgeExpiresAt;     // Automatic TTL decay timestamp (0 = no expiry / CALM)
        uint64 updatedAt;
        uint64 nonce;
        uint64 lastHcsSequence;
        uint64 surgeTtl;           // Configurable per-pool surge decay window
        bytes32 clauseHash;
        bytes32 lastEvidenceHash;
        string ensPolicyName;
    }

    address public immutable poolManager;
    uint256 private immutable _initialChainId;
    bytes32 private immutable _initialDomainSeparator;

    address public owner;
    address[3] public tribunalLabs;
    mapping(address => bool) public isTribunalLab;
    mapping(bytes32 => PoolShield) public poolShields;

    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event TribunalLabsUpdated(address lab0, address lab1, address lab2);
    event PoolClauseBound(
        bytes32 indexed poolId,
        bytes32 indexed clauseHash,
        string ensPolicyName,
        bool toxicZeroForOne,
        uint64 surgeTtl
    );
    event PoolRiskUpdated(
        bytes32 indexed poolId,
        RiskState previousState,
        RiskState newState,
        uint24 toxicFeePips,
        uint24 counterFlowFeePips,
        uint64 surgeExpiresAt,
        bytes32 evidenceHash,
        uint64 hcsSequence,
        address signerA,
        address signerB
    );
    event SwapFeeApplied(
        bytes32 indexed poolId,
        address indexed sender,
        RiskState effectiveRiskState,
        bool zeroForOne,
        bool isToxicDirection,
        uint24 feePips
    );

    error OnlyPoolManager();
    error OnlyOwner();
    error MustUseDynamicFee();
    error InvalidParams();
    error PoolAlreadyConfigured();
    error PoolNotConfigured();
    error ClauseHashMismatch();
    error AttestationExpired();
    error StateUnchanged();
    error StaleHcsSequence();
    error InvalidQuorumSignatures();

    modifier onlyPoolManager() {
        if (msg.sender != poolManager) revert OnlyPoolManager();
        _;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert OnlyOwner();
        _;
    }

    constructor(address _poolManager, address _owner, address[3] memory _tribunalLabs) {
        if (_poolManager == address(0) || _owner == address(0)) revert InvalidParams();
        poolManager = _poolManager;
        owner = _owner;
        _setTribunalLabs(_tribunalLabs);

        _initialChainId = block.chainid;
        _initialDomainSeparator = _computeDomainSeparator();
    }

    /// @notice Fork-safe EIP-712 domain separator (recomputes automatically if chainId changes).
    function DOMAIN_SEPARATOR() public view returns (bytes32) {
        return block.chainid == _initialChainId ? _initialDomainSeparator : _computeDomainSeparator();
    }

    function _computeDomainSeparator() internal view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, address(this)));
    }

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert InvalidParams();
        address prev = owner;
        owner = newOwner;
        emit OwnershipTransferred(prev, newOwner);
    }

    function setTribunalLabs(address[3] calldata _labs) external onlyOwner {
        _setTribunalLabs(_labs);
    }

    function _setTribunalLabs(address[3] memory _labs) internal {
        for (uint8 i = 0; i < 3; i++) {
            if (tribunalLabs[i] != address(0)) {
                isTribunalLab[tribunalLabs[i]] = false;
            }
        }
        for (uint8 i = 0; i < 3; i++) {
            if (_labs[i] == address(0)) revert InvalidParams();
            for (uint8 j = 0; j < i; j++) {
                if (_labs[i] == _labs[j]) revert InvalidParams();
            }
            tribunalLabs[i] = _labs[i];
            isTribunalLab[_labs[i]] = true;
        }
        emit TribunalLabsUpdated(_labs[0], _labs[1], _labs[2]);
    }

    function computePoolId(PoolKey calldata key) public pure returns (bytes32) {
        return keccak256(abi.encode(key));
    }

    function feeForState(RiskState state) public pure returns (uint24) {
        if (state == RiskState.TRIGGERED) return TRIGGERED_FEE_PIPS;
        if (state == RiskState.ELEVATED) return ELEVATED_FEE_PIPS;
        return CALM_FEE_PIPS;
    }

    /// @notice Returns the effective risk state after applying automatic TTL time-decay.
    function effectiveState(bytes32 poolId) public view returns (RiskState) {
        PoolShield storage s = poolShields[poolId];
        RiskState st = s.state;
        if (st != RiskState.CALM && s.surgeExpiresAt != 0 && block.timestamp >= s.surgeExpiresAt) {
            return RiskState.CALM;
        }
        return st;
    }

    /// @notice Returns the directional dynamic swap fee (pips) for a given pool and swap direction.
    function previewSwapFee(bytes32 poolId, bool zeroForOne) public view returns (uint24 feePips, bool isToxic) {
        PoolShield storage s = poolShields[poolId];
        RiskState st = effectiveState(poolId);
        if (st == RiskState.CALM || !s.configured) {
            return (CALM_FEE_PIPS, false);
        }
        isToxic = (zeroForOne == s.toxicZeroForOne);
        feePips = isToxic ? feeForState(st) : CALM_FEE_PIPS;
    }

    /// @notice One-time immutable binding of a Uniswap v4 pool to an ENS-anchored ClauseCover policy hash.
    /// @param toxicZeroForOne If true, `zeroForOne` swaps (dumping token0 for token1) pay surge fees while
    ///        counter-flow (`!zeroForOne`) stays at CALM 0.05% to incentivize peg restoration.
    /// @param surgeTtl Automatic decay window in seconds (pass 0 to use DEFAULT_SURGE_TTL = 24h).
    function bindPoolClause(
        bytes32 poolId,
        bytes32 clauseHash,
        string calldata ensPolicyName,
        bool toxicZeroForOne,
        uint64 surgeTtl
    ) external onlyOwner {
        if (poolId == bytes32(0) || clauseHash == bytes32(0)) revert InvalidParams();
        PoolShield storage s = poolShields[poolId];
        if (s.configured) revert PoolAlreadyConfigured();

        uint64 ttl = surgeTtl == 0 ? DEFAULT_SURGE_TTL : surgeTtl;
        if (ttl < 60 || ttl > 30 days) revert InvalidParams();

        s.configured = true;
        s.toxicZeroForOne = toxicZeroForOne;
        s.state = RiskState.CALM;
        s.surgeExpiresAt = 0;
        s.updatedAt = uint64(block.timestamp);
        s.surgeTtl = ttl;
        s.clauseHash = clauseHash;
        s.ensPolicyName = ensPolicyName;

        emit PoolClauseBound(poolId, clauseHash, ensPolicyName, toxicZeroForOne, ttl);
    }

    /// @notice Uniswap v4 `beforeInitialize` callback. Strictly enforces exact `DYNAMIC_FEE_FLAG` (`0x800000`).
    function beforeInitialize(address, PoolKey calldata key, uint160)
        external
        view
        onlyPoolManager
        returns (bytes4)
    {
        if (key.fee != DYNAMIC_FEE_FLAG) revert MustUseDynamicFee();
        return this.beforeInitialize.selector;
    }

    /// @notice Uniswap v4 `beforeSwap` callback. True ZERO-SSTORE hot path applying directional LVR protection
    ///         and automatic TTL decay on a single packed storage read.
    /// @return selector `beforeSwap.selector`
    /// @return beforeSwapDelta Zero delta (`0`)
    /// @return lpFeeOverride Active directional fee pips OR'd with `OVERRIDE_FEE_FLAG` (`0x400000`)
    function beforeSwap(
        address sender,
        PoolKey calldata key,
        SwapParams calldata params,
        bytes calldata
    ) external onlyPoolManager returns (bytes4, int256, uint24) {
        bytes32 poolId = keccak256(abi.encode(key));
        PoolShield storage s = poolShields[poolId];

        // Single packed SLOAD: configured, toxicZeroForOne, state, surgeExpiresAt
        bool configured = s.configured;
        bool toxicDir = s.toxicZeroForOne;
        RiskState st = s.state;
        uint64 exp = s.surgeExpiresAt;

        if (st != RiskState.CALM && exp != 0 && block.timestamp >= exp) {
            st = RiskState.CALM;
        }

        bool isToxic = configured && st != RiskState.CALM && (params.zeroForOne == toxicDir);
        uint24 activeFee = isToxic ? feeForState(st) : CALM_FEE_PIPS;

        emit SwapFeeApplied(poolId, sender, st, params.zeroForOne, isToxic, activeFee);
        return (this.beforeSwap.selector, 0, activeFee | OVERRIDE_FEE_FLAG);
    }

    /// @notice Permissionless update of a pool's risk regime using 2-of-3 distinct EIP-712 frontier-lab signatures.
    /// @dev Enforces state change (prevents no-op gas burns), monotonic HCS sequence (>= lastHcsSequence, > 0),
    ///      strict clauseHash equality, replay-protected nonce, and automatic TTL expiration for surged states.
    function updatePoolRiskWithQuorum(
        bytes32 poolId,
        RiskState newState,
        bytes32 clauseHash,
        bytes32 evidenceHash,
        uint64 hcsSequence,
        uint64 deadline,
        bytes[2] calldata signatures
    ) external {
        PoolShield storage s = poolShields[poolId];
        if (!s.configured) revert PoolNotConfigured();
        if (s.clauseHash != clauseHash) revert ClauseHashMismatch();
        if (block.timestamp > deadline) revert AttestationExpired();
        if (evidenceHash == bytes32(0) || hcsSequence == 0) revert InvalidParams();
        if (hcsSequence < s.lastHcsSequence) revert StaleHcsSequence();

        RiskState prev = effectiveState(poolId);
        if (newState == prev) revert StateUnchanged();

        bytes32 structHash = keccak256(
            abi.encode(
                ALERT_TYPEHASH,
                poolId,
                uint8(newState),
                clauseHash,
                evidenceHash,
                hcsSequence,
                s.nonce,
                deadline
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR(), structHash));

        address signer0 = _recoverSigner(digest, signatures[0]);
        address signer1 = _recoverSigner(digest, signatures[1]);

        if (!isTribunalLab[signer0] || !isTribunalLab[signer1] || signer0 == signer1) {
            revert InvalidQuorumSignatures();
        }

        uint64 nextExpiry = newState == RiskState.CALM ? 0 : uint64(block.timestamp) + s.surgeTtl;
        s.state = newState;
        s.surgeExpiresAt = nextExpiry;
        s.lastEvidenceHash = evidenceHash;
        s.lastHcsSequence = hcsSequence;
        s.updatedAt = uint64(block.timestamp);
        s.nonce += 1;

        emit PoolRiskUpdated(
            poolId,
            prev,
            newState,
            feeForState(newState),
            CALM_FEE_PIPS,
            nextExpiry,
            evidenceHash,
            hcsSequence,
            signer0,
            signer1
        );
    }

    function getActiveFee(bytes32 poolId) external view returns (uint24) {
        return feeForState(effectiveState(poolId));
    }

    function getPoolShield(bytes32 poolId) external view returns (PoolShield memory) {
        return poolShields[poolId];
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
        // Reject malleable upper-half s values (EIP-2)
        if (uint256(s) > 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0) {
            return address(0);
        }
        return ecrecover(digest, v, r, s);
    }
}
