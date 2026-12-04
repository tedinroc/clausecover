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
/// @notice Minimal Uniswap v4 `IUnlockCallback` liquidity & swap router targeting official Sepolia `PoolManager`.
/// @dev Executes live liquidity additions and dynamic-fee swaps through `ClauseCoverHook.beforeSwap`.
contract ClauseCoverV4Router {
    IPoolManagerV4 public immutable poolManager;

    enum Action {
        ADD_LIQUIDITY,
        SWAP
    }

    error OnlyPoolManager();

    constructor(address _poolManager) {
        poolManager = IPoolManagerV4(_poolManager);
    }

    function addLiquidity(
        IPoolManagerV4.PoolKey calldata key,
        IPoolManagerV4.ModifyLiquidityParams calldata params
    ) external returns (int128 amount0, int128 amount1) {
        bytes memory res = poolManager.unlock(abi.encode(Action.ADD_LIQUIDITY, msg.sender, key, abi.encode(params)));
        return abi.decode(res, (int128, int128));
    }

    function swap(
        IPoolManagerV4.PoolKey calldata key,
        IPoolManagerV4.SwapParams calldata params
    ) external returns (int128 amount0, int128 amount1) {
        bytes memory res = poolManager.unlock(abi.encode(Action.SWAP, msg.sender, key, abi.encode(params)));
        return abi.decode(res, (int128, int128));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert OnlyPoolManager();
        (Action action, address payer, IPoolManagerV4.PoolKey memory key, bytes memory inner) =
            abi.decode(data, (Action, address, IPoolManagerV4.PoolKey, bytes));

        int256 delta;
        if (action == Action.ADD_LIQUIDITY) {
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
            uint256 owed = uint256(int256(-amount));
            poolManager.sync(currency);
            require(IERC20Minimal(currency).transferFrom(user, address(poolManager), owed), "TRANSFER_FROM_FAILED");
            poolManager.settle();
        } else if (amount > 0) {
            poolManager.take(currency, user, uint256(int256(amount)));
        }
    }
}
