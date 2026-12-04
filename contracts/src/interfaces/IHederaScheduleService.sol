// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title IHederaScheduleService (HIP-755 / HIP-1215)
/// @notice System contract deployed at 0x000000000000000000000000000000000000016b on Hedera.
interface IHederaScheduleService {
    /// @notice Schedules `to.call{value: value}(callData)` at the first consensus second >= `expirySecond`.
    /// @dev Calling contract is the fee payer for the scheduled transaction.
    /// @return responseCode 22 (SUCCESS) on success.
    /// @return scheduleAddress The created schedule entity address, or address(0) on failure.
    function scheduleCall(
        address to,
        uint256 expirySecond,
        uint256 gasLimit,
        uint64 value,
        bytes memory callData
    ) external returns (int64 responseCode, address scheduleAddress);

    /// @notice Returns true if consensus capacity is available at `expirySecond` for `gasLimit`.
    function hasScheduleCapacity(uint256 expirySecond, uint256 gasLimit)
        external
        view
        returns (bool hasCapacity);
}
