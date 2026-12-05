// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { Test } from "forge-std/Test.sol";
import { ClauseCoverV4Router, IPoolManagerV4 } from "../src/ClauseCoverV4Router.sol";
import { MockPoolToken } from "../src/MockPoolToken.sol";

contract MockPoolManager is IPoolManagerV4 {
    mapping(bytes32 => int256) public positionLiquidity;
    uint256 public nextSwapOut = 995e18; // simulated swap output

    function setNextSwapOut(uint256 outAmt) external {
        nextSwapOut = outAmt;
    }

    function unlock(bytes calldata data) external returns (bytes memory) {
        return ClauseCoverV4Router(msg.sender).unlockCallback(data);
    }

    function modifyLiquidity(
        PoolKey memory key,
        ModifyLiquidityParams memory params,
        bytes calldata
    ) external returns (int256 callerDelta, int256 feesAccrued) {
        bytes32 posId = keccak256(abi.encode(msg.sender, key.currency0, key.currency1, params.tickLower, params.tickUpper, params.salt));
        int256 newLiq = positionLiquidity[posId] + params.liquidityDelta;
        require(newLiq >= 0, "INSUFFICIENT_POSITION_LIQUIDITY");
        positionLiquidity[posId] = newLiq;

        // Pack (amount0 = -liquidityDelta, amount1 = -liquidityDelta)
        int128 amt = int128(-params.liquidityDelta);
        callerDelta = (int256(amt) << 128) | int256(uint256(uint128(amt)));
        feesAccrued = 0;
    }

    function swap(
        PoolKey memory,
        SwapParams memory params,
        bytes calldata
    ) external view returns (int256 swapDelta) {
        int128 inAmt = int128(params.amountSpecified); // negative = exactIn owed by trader
        int128 outAmt = int128(int256(nextSwapOut));
        int128 a0 = params.zeroForOne ? inAmt : outAmt;
        int128 a1 = params.zeroForOne ? outAmt : inAmt;
        swapDelta = (int256(a0) << 128) | int256(uint256(uint128(a1)));
    }

    function sync(address) external {}
    function settle() external payable returns (uint256) {
        return 0;
    }

    function take(address currency, address to, uint256 amount) external {
        MockPoolToken(currency).transfer(to, amount);
    }
}

contract ClauseCoverV4RouterTest is Test {
    MockPoolManager public pm;
    ClauseCoverV4Router public router;
    MockPoolToken public token0;
    MockPoolToken public token1;
    IPoolManagerV4.PoolKey public key;

    address public lpOwner = makeAddr("lpOwner");
    address public attacker = makeAddr("attacker");

    function setUp() public {
        pm = new MockPoolManager();
        router = new ClauseCoverV4Router(address(pm));
        token0 = new MockPoolToken("ccUSD", "ccUSD", 18, 1_000_000e18);
        token1 = new MockPoolToken("ccETH", "ccETH", 18, 1_000_000e18);

        key = IPoolManagerV4.PoolKey({
            currency0: address(token0),
            currency1: address(token1),
            fee: 0x800000,
            tickSpacing: 60,
            hooks: address(0x2080)
        });

        token0.transfer(lpOwner, 100_000e18);
        token1.transfer(lpOwner, 100_000e18);
        token0.transfer(address(pm), 100_000e18);
        token1.transfer(address(pm), 100_000e18);

        vm.startPrank(lpOwner);
        token0.approve(address(router), type(uint256).max);
        token1.approve(address(router), type(uint256).max);
        vm.stopPrank();
    }

    function test_P0_1_AttackerCannotStealLpPositionViaNegativeDeltaOrRemoveLiquidity() public {
        uint256 deadline = block.timestamp + 300;
        IPoolManagerV4.ModifyLiquidityParams memory addParams = IPoolManagerV4.ModifyLiquidityParams({
            tickLower: -600,
            tickUpper: 600,
            liquidityDelta: 10_000e18,
            salt: bytes32(uint256(1))
        });

        // 1. Legitimate LP adds 10,000 liquidity
        vm.prank(lpOwner);
        router.addLiquidity(key, addParams, deadline);

        // 2. Attacker tries passing negative liquidityDelta to addLiquidity -> REVERTS InvalidParams
        IPoolManagerV4.ModifyLiquidityParams memory stealParams = addParams;
        stealParams.liquidityDelta = -10_000e18;
        vm.prank(attacker);
        vm.expectRevert(ClauseCoverV4Router.InvalidParams.selector);
        router.addLiquidity(key, stealParams, deadline);

        // 3. Attacker calls removeLiquidity with the exact same public salt -> REVERTS because salt is scoped to msg.sender!
        vm.prank(attacker);
        vm.expectRevert("INSUFFICIENT_POSITION_LIQUIDITY");
        router.removeLiquidity(key, stealParams, deadline);

        // 4. Legitimate LP owner CAN cleanly remove their own liquidity
        uint256 balBefore = token0.balanceOf(lpOwner);
        vm.prank(lpOwner);
        router.removeLiquidity(key, stealParams, deadline);
        assertEq(token0.balanceOf(lpOwner) - balBefore, 10_000e18);
    }

    function test_Swap_EnforcesDeadlineAndMinAmountOutSlippage() public {
        uint256 deadline = block.timestamp + 300;
        IPoolManagerV4.SwapParams memory sp = IPoolManagerV4.SwapParams({
            zeroForOne: true,
            amountSpecified: -1_000e18,
            sqrtPriceLimitX96: 0
        });

        // Expired deadline reverts
        vm.prank(lpOwner);
        vm.expectRevert(ClauseCoverV4Router.DeadlineExpired.selector);
        router.swap(key, sp, 900e18, block.timestamp - 1);

        // Slippage check: actualOut (995e18) < minAmountOut (998e18) -> reverts SlippageExceeded
        vm.prank(lpOwner);
        vm.expectRevert(abi.encodeWithSelector(ClauseCoverV4Router.SlippageExceeded.selector, 995e18, 998e18));
        router.swap(key, sp, 998e18, deadline);

        // Within slippage -> succeeds
        vm.prank(lpOwner);
        (int128 a0, int128 a1) = router.swap(key, sp, 990e18, deadline);
        assertEq(a0, -1_000e18);
        assertEq(a1, 995e18);
    }

    function test_OnlyPoolManagerCanCallUnlockCallback() public {
        vm.prank(attacker);
        vm.expectRevert(ClauseCoverV4Router.OnlyPoolManager.selector);
        router.unlockCallback("");
    }
}
