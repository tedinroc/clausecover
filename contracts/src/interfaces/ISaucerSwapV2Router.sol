// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title ISaucerSwapV2Router
/// @notice Minimal exact-input swap interface for SaucerSwap V2 SwapRouter (Testnet 0.0.1414040).
interface ISaucerSwapV2Router {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 deadline;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params)
        external
        payable
        returns (uint256 amountOut);

    function refundETH() external payable;
}
