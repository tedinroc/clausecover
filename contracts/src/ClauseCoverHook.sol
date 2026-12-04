// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title ClauseCoverHook (Uniswap v4 Dynamic-Fee Event-Risk LP Shield)
/// @notice Protects Uniswap v4 Liquidity Providers from event-driven toxic flow (LVR) during black-swan
///         governance votes, protocol exploits, or stablecoin depegs.
/// @dev Designed to be deployed via CREATE2 to an address whose low 14 bits equal
///      `BEFORE_INITIALIZE_FLAG | BEFORE_SWAP_FLAG` (`0x2080`), compatible with Uniswap v4 `PoolManager`
///      (Sepolia official PoolManager: `0xE03A1074c86CFeDd5C142C4F04F1a1536e203543`).
///
///      Cross-chain cryptographic cohesion with Hedera `PolicyVault` & Mainnet ENS `clausecover.eth`:
///      - Each protected v4 pool binds to a `clauseHash` anchored on `clausecover.eth`.
///      - Risk transitions (`CALM -> ELEVATED -> TRIGGERED`) require 2-of-3 distinct EIP-712 signatures from
///        the same independent frontier-lab Claims Tribunal (`LabA`, `LabB`, `LabC`) tied to the exact Hedera
///        HCS `evidenceHash` and `hcsSequence`.
contract ClauseCoverHook {
    // Uniswap v4 LPFeeLibrary bit flags
    uint24 public constant DYNAMIC_FEE_FLAG = 0x800000;
    uint24 public constant OVERRIDE_FEE_FLAG = 0x400000;

    // Fee schedule in hundredths of a bip (pips): 500 = 0.05%, 3000 = 0.30%, 15000 = 1.50%
    uint24 public constant CALM_FEE_PIPS = 500;
    uint24 public constant ELEVATED_FEE_PIPS = 3_000;
    uint24 public constant TRIGGERED_FEE_PIPS = 15_000;

    // EIP-712 constants
    bytes32 public constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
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

    struct PoolShield {
        bool configured;
        bytes32 clauseHash;
        string ensPolicyName;
        RiskState state;
        bytes32 lastEvidenceHash;
        uint64 lastHcsSequence;
        uint64 updatedAt;
        uint64 nonce;
        uint256 swapsGuarded;
        uint256 surgeSwapsProtected;
    }

    address public immutable poolManager;
    address public owner;
    bytes32 public immutable DOMAIN_SEPARATOR;

    address[3] public tribunalLabs;
    mapping(address => bool) public isTribunalLab;
    mapping(bytes32 => PoolShield) public poolShields;

    event PoolClauseBound(bytes32 indexed poolId, bytes32 indexed clauseHash, string ensPolicyName);
    event PoolRiskUpdated(
        bytes32 indexed poolId,
        RiskState previousState,
        RiskState newState,
        uint24 activeFeePips,
        bytes32 evidenceHash,
        uint64 hcsSequence,
        address signerA,
        address signerB
    );
    event SwapFeeApplied(bytes32 indexed poolId, address indexed sender, RiskState state, uint24 feePips);

    error OnlyPoolManager();
    error OnlyOwner();
    error MustUseDynamicFee();
    error InvalidParams();
    error PoolNotConfigured();
    error ClauseHashMismatch();
    error AttestationExpired();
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

        for (uint8 i = 0; i < 3; i++) {
            if (_tribunalLabs[i] == address(0)) revert InvalidParams();
            for (uint8 j = 0; j < i; j++) {
                if (_tribunalLabs[i] == _tribunalLabs[j]) revert InvalidParams();
            }
            tribunalLabs[i] = _tribunalLabs[i];
            isTribunalLab[_tribunalLabs[i]] = true;
        }

        DOMAIN_SEPARATOR = keccak256(
            abi.encode(
                DOMAIN_TYPEHASH,
                keccak256("ClauseCoverHook"),
                keccak256("1"),
                block.chainid,
                address(this)
            )
        );
    }

    function computePoolId(PoolKey calldata key) public pure returns (bytes32) {
        return keccak256(abi.encode(key));
    }

    function feeForState(RiskState state) public pure returns (uint24) {
        if (state == RiskState.TRIGGERED) return TRIGGERED_FEE_PIPS;
        if (state == RiskState.ELEVATED) return ELEVATED_FEE_PIPS;
        return CALM_FEE_PIPS;
    }

    /// @notice Binds a Uniswap v4 pool to an ENS-anchored ClauseCover risk policy hash.
    function bindPoolClause(
        bytes32 poolId,
        bytes32 clauseHash,
        string calldata ensPolicyName
    ) external onlyOwner {
        if (poolId == bytes32(0) || clauseHash == bytes32(0)) revert InvalidParams();
        PoolShield storage s = poolShields[poolId];
        s.configured = true;
        s.clauseHash = clauseHash;
        s.ensPolicyName = ensPolicyName;
        s.updatedAt = uint64(block.timestamp);
        emit PoolClauseBound(poolId, clauseHash, ensPolicyName);
    }

    /// @notice Uniswap v4 `beforeInitialize` callback. Enforces dynamic-fee flag (`0x800000`).
    function beforeInitialize(address, PoolKey calldata key, uint160)
        external
        onlyPoolManager
        returns (bytes4)
    {
        if ((key.fee & DYNAMIC_FEE_FLAG) == 0) revert MustUseDynamicFee();
        return this.beforeInitialize.selector;
    }

    /// @notice Uniswap v4 `beforeSwap` callback. Dynamically surges LP swap fee when event risk triggers.
    /// @return selector `beforeSwap.selector`
    /// @return beforeSwapDelta Zero delta (`0`)
    /// @return lpFeeOverride Active fee pips OR'd with `OVERRIDE_FEE_FLAG` (`0x400000`)
    function beforeSwap(
        address sender,
        PoolKey calldata key,
        SwapParams calldata,
        bytes calldata
    ) external onlyPoolManager returns (bytes4, int256, uint24) {
        bytes32 poolId = keccak256(abi.encode(key));
        PoolShield storage s = poolShields[poolId];
        RiskState st = s.state;
        uint24 activeFee = feeForState(st);

        s.swapsGuarded += 1;
        if (st != RiskState.CALM) {
            s.surgeSwapsProtected += 1;
        }

        emit SwapFeeApplied(poolId, sender, st, activeFee);
        return (this.beforeSwap.selector, 0, activeFee | OVERRIDE_FEE_FLAG);
    }

    /// @notice Permissionless update of a pool's risk state using 2-of-3 distinct EIP-712 lab signatures.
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
        if (evidenceHash == bytes32(0)) revert InvalidParams();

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
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR, structHash));

        address signer0 = _recoverSigner(digest, signatures[0]);
        address signer1 = _recoverSigner(digest, signatures[1]);

        if (!isTribunalLab[signer0] || !isTribunalLab[signer1] || signer0 == signer1) {
            revert InvalidQuorumSignatures();
        }

        RiskState prev = s.state;
        s.state = newState;
        s.lastEvidenceHash = evidenceHash;
        s.lastHcsSequence = hcsSequence;
        s.updatedAt = uint64(block.timestamp);
        s.nonce += 1;

        emit PoolRiskUpdated(
            poolId,
            prev,
            newState,
            feeForState(newState),
            evidenceHash,
            hcsSequence,
            signer0,
            signer1
        );
    }

    function getActiveFee(bytes32 poolId) external view returns (uint24) {
        return feeForState(poolShields[poolId].state);
    }

    function getPoolShield(bytes32 poolId) external view returns (PoolShield memory) {
        return poolShields[poolId];
    }

    function _recoverSigner(bytes32 digest, bytes memory sig) internal pure returns (address) {
        if (sig.length != 65) return address(0);
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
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
