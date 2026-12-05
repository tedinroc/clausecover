// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

interface IERC20Minimal {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

interface IPoolManagerV4 {
    struct PoolKey {
        address currency0;
        address currency1;
        uint24 fee;
        int24 tickSpacing;
        address hooks;
    }

    struct ModifyLiquidityParams {
        int24 tickLower;
        int24 tickUpper;
        int256 liquidityDelta;
        bytes32 salt;
    }

    struct SwapParams {
        bool zeroForOne;
        int256 amountSpecified;
        uint160 sqrtPriceLimitX96;
    }

    function unlock(bytes calldata data) external returns (bytes memory);
    function modifyLiquidity(
        PoolKey memory key,
        ModifyLiquidityParams memory params,
        bytes calldata hookData
    ) external returns (int256 callerDelta, int256 feesAccrued);
    function swap(
        PoolKey memory key,
        SwapParams memory params,
        bytes calldata hookData
    ) external returns (int256 swapDelta);
    function sync(address currency) external;
    function settle() external payable returns (uint256 paid);
    function take(address currency, address to, uint256 amount) external;
}

/// @title ClauseCoverV4Router
/// @notice Hardened Uniswap v4 `IUnlockCallback` liquidity & swap router targeting official Sepolia `PoolManager`.
/// @dev Security invariants:
///      1. Per-caller position isolation: every LP position salt is namespaced via `keccak256(abi.encode(payer, userSalt))`,
///         preventing external callers from removing or draining another LP's liquidity or accrued swap fees.
///      2. Explicit split between `addLiquidity` (`liquidityDelta > 0`) and `removeLiquidity` (`liquidityDelta < 0`).
///      3. Deadline & `minAmountOut` slippage protection on swaps, plus safe `int128.min` widening before negation.
contract ClauseCoverV4Router {
    IPoolManagerV4 public immutable poolManager;

    enum Action {
        ADD_LIQUIDITY,
        REMOVE_LIQUIDITY,
        SWAP
    }

    error OnlyPoolManager();
    error InvalidParams();
    error DeadlineExpired();
    error SlippageExceeded(uint256 actualOut, uint256 minAmountOut);
    error TransferFailed();

    constructor(address _poolManager) {
        if (_poolManager == address(0)) revert InvalidParams();
        poolManager = IPoolManagerV4(_poolManager);
    }

    /// @notice Computes the caller-isolated PoolManager position salt so LPs can never touch each other's positions.
    function computeScopedSalt(address owner, bytes32 userSalt) public pure returns (bytes32) {
        return keccak256(abi.encode(owner, userSalt));
    }

    function addLiquidity(
        IPoolManagerV4.PoolKey calldata key,
        IPoolManagerV4.ModifyLiquidityParams calldata params,
        uint256 deadline
    ) external returns (int128 amount0, int128 amount1) {
        if (block.timestamp > deadline) revert DeadlineExpired();
        if (params.liquidityDelta <= 0 || params.tickLower >= params.tickUpper) revert InvalidParams();
        if (key.currency0 == address(0) || key.currency1 == address(0)) revert InvalidParams();

        IPoolManagerV4.ModifyLiquidityParams memory scoped = IPoolManagerV4.ModifyLiquidityParams({
            tickLower: params.tickLower,
            tickUpper: params.tickUpper,
            liquidityDelta: params.liquidityDelta,
            salt: computeScopedSalt(msg.sender, params.salt)
        });
        bytes memory res = poolManager.unlock(abi.encode(Action.ADD_LIQUIDITY, msg.sender, key, abi.encode(scoped)));
        return abi.decode(res, (int128, int128));
    }

    function removeLiquidity(
        IPoolManagerV4.PoolKey calldata key,
        IPoolManagerV4.ModifyLiquidityParams calldata params,
        uint256 deadline
    ) external returns (int128 amount0, int128 amount1) {
        if (block.timestamp > deadline) revert DeadlineExpired();
        if (params.liquidityDelta >= 0 || params.tickLower >= params.tickUpper) revert InvalidParams();
        if (key.currency0 == address(0) || key.currency1 == address(0)) revert InvalidParams();

        IPoolManagerV4.ModifyLiquidityParams memory scoped = IPoolManagerV4.ModifyLiquidityParams({
            tickLower: params.tickLower,
            tickUpper: params.tickUpper,
            liquidityDelta: params.liquidityDelta,
            salt: computeScopedSalt(msg.sender, params.salt)
        });
        bytes memory res = poolManager.unlock(abi.encode(Action.REMOVE_LIQUIDITY, msg.sender, key, abi.encode(scoped)));
        return abi.decode(res, (int128, int128));
    }

    function swap(
        IPoolManagerV4.PoolKey calldata key,
        IPoolManagerV4.SwapParams calldata params,
        uint256 minAmountOut,
        uint256 deadline
    ) external returns (int128 amount0, int128 amount1) {
        if (block.timestamp > deadline) revert DeadlineExpired();
        if (params.amountSpecified == 0) revert InvalidParams();
        if (key.currency0 == address(0) || key.currency1 == address(0)) revert InvalidParams();

        bytes memory res = poolManager.unlock(abi.encode(Action.SWAP, msg.sender, key, abi.encode(params)));
        (amount0, amount1) = abi.decode(res, (int128, int128));

        // Output currency is currency1 when zeroForOne == true, else currency0
        int128 outSigned = params.zeroForOne ? amount1 : amount0;
        uint256 actualOut = outSigned > 0 ? uint256(int256(outSigned)) : 0;
        if (actualOut < minAmountOut) revert SlippageExceeded(actualOut, minAmountOut);
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert OnlyPoolManager();
        (Action action, address payer, IPoolManagerV4.PoolKey memory key, bytes memory inner) =
            abi.decode(data, (Action, address, IPoolManagerV4.PoolKey, bytes));

        int256 delta;
        if (action == Action.ADD_LIQUIDITY || action == Action.REMOVE_LIQUIDITY) {
            IPoolManagerV4.ModifyLiquidityParams memory lp =
                abi.decode(inner, (IPoolManagerV4.ModifyLiquidityParams));
            (delta, ) = poolManager.modifyLiquidity(key, lp, "");
        } else {
            IPoolManagerV4.SwapParams memory sp = abi.decode(inner, (IPoolManagerV4.SwapParams));
            delta = poolManager.swap(key, sp, "");
        }

        int128 amount0 = int128(delta >> 128);
        int128 amount1 = int128(delta);

        _settleOrTake(key.currency0, payer, amount0);
        _settleOrTake(key.currency1, payer, amount1);

        return abi.encode(amount0, amount1);
    }

    function _settleOrTake(address currency, address user, int128 amount) internal {
        if (amount < 0) {
            // Widen to int256 BEFORE negating so int128.min never overflows
            uint256 owed = uint256(-int256(amount));
            poolManager.sync(currency);
            _safeTransferFrom(currency, user, address(poolManager), owed);
            poolManager.settle();
        } else if (amount > 0) {
            poolManager.take(currency, user, uint256(int256(amount)));
        }
    }

    function _safeTransferFrom(address token, address from, address to, uint256 value) internal {
        (bool ok, bytes memory ret) = token.call(
            abi.encodeWithSelector(IERC20Minimal.transferFrom.selector, from, to, value)
        );
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }
}
