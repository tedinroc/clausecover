// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { Test } from "forge-std/Test.sol";
import { PolicyVault } from "../src/PolicyVault.sol";
import { IHederaScheduleService } from "../src/interfaces/IHederaScheduleService.sol";

/// @notice Local mock of Hedera HIP-1215 System Contract at 0x16b for deterministic Foundry testing.
contract MockHederaScheduleService is IHederaScheduleService {
    bool public capacityAvailable = true;
    int64 public nextResponseCode = 22;
    address public lastTarget;
    uint256 public lastExpiry;
    uint256 public lastGasLimit;
    bytes public lastCallData;
    uint256 public callCount;

    function setCapacity(bool _cap) external {
        capacityAvailable = _cap;
    }

    function setResponseCode(int64 _rc) external {
        nextResponseCode = _rc;
    }

    function hasScheduleCapacity(uint256, uint256) external view returns (bool) {
        return capacityAvailable;
    }

    function scheduleCall(
        address to,
        uint256 expirySecond,
        uint256 gasLimit,
        uint64,
        bytes memory callData
    ) external returns (int64 responseCode, address scheduleAddress) {
        callCount += 1;
        lastTarget = to;
        lastExpiry = expirySecond;
        lastGasLimit = gasLimit;
        lastCallData = callData;
        if (nextResponseCode != 22) {
            return (nextResponseCode, address(0));
        }
        scheduleAddress = address(uint160(0x5C4E0000 + callCount));
        return (22, scheduleAddress);
    }
}

contract PolicyVaultTest is Test {
    PolicyVault public vault;
    MockHederaScheduleService public mockHss;

    address public treasury = makeAddr("treasury");
    address public buyer = makeAddr("buyer");
    address public underwriter = makeAddr("underwriter");
    address public triggerAccount = makeAddr("triggerAccount");
    address public attacker = makeAddr("attacker");

    address public labA = makeAddr("labA_anthropic");
    address public labB = makeAddr("labB_openai");
    address public labC = makeAddr("labC_deepseek");

    bytes32 public constant SAMPLE_CLAUSE_HASH = keccak256("ampleforth-dao-dissolution-dec-2026");

    function setUp() public {
        MockHederaScheduleService impl = new MockHederaScheduleService();
        vm.etch(address(0x16b), address(impl).code);
        mockHss = MockHederaScheduleService(address(0x16b));
        mockHss.setCapacity(true);
        mockHss.setResponseCode(22);

        vault = new PolicyVault{ value: 2 ether }(treasury, [labA, labB, labC]);
        vm.deal(underwriter, 100 ether);
        vm.deal(buyer, 100 ether);
    }

    function _bindDefault(uint64 duration, bool autoSched) internal returns (uint256 id) {
        uint256 payout = 10 ether;
        uint256 premium = 1 ether;
        uint64 expiry = uint64(block.timestamp) + duration;
        id = vault.bindPolicy{ value: payout + premium }(
            SAMPLE_CLAUSE_HASH,
            "policy-001.clausecover.eth",
            buyer,
            underwriter,
            triggerAccount,
            payout,
            premium,
            expiry,
            autoSched
        );
    }

    function test_BindPolicy_SchedulesHip1215AndSettlesNetPremium() public {
        uint256 uwBefore = underwriter.balance;
        uint256 id = _bindDefault(3600, true);

        PolicyVault.Policy memory p = vault.getPolicy(id);
        assertEq(p.id, 1);
        assertEq(p.clauseHash, SAMPLE_CLAUSE_HASH);
        assertEq(p.buyer, buyer);
        assertEq(p.underwriter, underwriter);
        assertEq(p.triggerAccount, triggerAccount);
        assertEq(p.payoutAmount, 10 ether);
        assertEq(p.premiumPaid, 1 ether);
        assertEq(p.protocolFee, 0.005 ether); // 0.50%
        assertEq(uint8(p.status), uint8(PolicyVault.PolicyStatus.ACTIVE));
        assertTrue(p.expiryScheduleAddress != address(0), "HIP-1215 schedule address should be saved");

        // Underwriter immediately receives net premium (0.995 ETH) while 10 ETH collateral stays locked
        assertEq(underwriter.balance - uwBefore, 0.995 ether);
        assertEq(vault.protocolFeesAccrued(), 0.005 ether);
        assertEq(mockHss.callCount(), 1);
        assertEq(mockHss.lastTarget(), address(vault));
    }

    function test_ExecutePayout_Requires2Of3LabsAndTriggerAccount() public {
        uint256 id = _bindDefault(3600, true);

        // 0 labs attested -> reverts QuorumNotRecorded even from triggerAccount
        vm.prank(triggerAccount);
        vm.expectRevert(PolicyVault.QuorumNotRecorded.selector);
        vault.executePayout(id);

        // Lab A attests TRIGGERED (1/3 -> still fails!)
        vm.prank(labA);
        vault.recordLabAttestation(id, true, keccak256("evidence-A"), 101);

        vm.prank(triggerAccount);
        vm.expectRevert(PolicyVault.QuorumNotRecorded.selector);
        vault.executePayout(id);

        // Lab A cannot double-attest
        vm.prank(labA);
        vm.expectRevert(PolicyVault.AlreadyAttested.selector);
        vault.recordLabAttestation(id, true, keccak256("evidence-A2"), 102);

        // Lab B attests TRIGGERED (2/3 quorum achieved!)
        vm.prank(labB);
        vault.recordLabAttestation(id, true, keccak256("evidence-B"), 103);

        // Unauthorized caller (even buyer or lab) CANNOT call executePayout
        vm.prank(buyer);
        vm.expectRevert(PolicyVault.Unauthorized.selector);
        vault.executePayout(id);

        vm.prank(labA);
        vm.expectRevert(PolicyVault.Unauthorized.selector);
        vault.executePayout(id);

        // Only dedicated Hedera KeyList triggerAccount succeeds
        uint256 buyerBefore = buyer.balance;
        vm.prank(triggerAccount);
        vault.executePayout(id);

        assertEq(buyer.balance - buyerBefore, 10 ether);
        PolicyVault.Policy memory p = vault.getPolicy(id);
        assertEq(uint8(p.status), uint8(PolicyVault.PolicyStatus.PAID_OUT));

        // Mutual exclusion: subsequent expirePolicy after expiry MUST revert PolicyNotActive
        vm.warp(p.expiry + 10);
        vm.expectRevert(PolicyVault.PolicyNotActive.selector);
        vault.expirePolicy(id);
    }

    function test_SingleCompromisedLabRejectedByQuorum() public {
        uint256 id = _bindDefault(3600, true);

        // 1 prompt-injected lab votes TRIGGERED, 2 honest labs vote NOT_TRIGGERED
        vm.prank(labA);
        vault.recordLabAttestation(id, true, keccak256("poisoned"), 201);
        vm.prank(labB);
        vault.recordLabAttestation(id, false, keccak256("honest-B"), 202);
        vm.prank(labC);
        vault.recordLabAttestation(id, false, keccak256("honest-C"), 203);

        vm.prank(triggerAccount);
        vm.expectRevert(PolicyVault.QuorumNotRecorded.selector);
        vault.executePayout(id);

        PolicyVault.Policy memory p = vault.getPolicy(id);
        assertEq(p.triggerAttestations, 1);
        assertEq(p.rejectAttestations, 2);
        assertEq(uint8(p.status), uint8(PolicyVault.PolicyStatus.ACTIVE));
    }

    function test_ExpirePolicy_AutoRefundsUnderwriterViaHip1215SelfCall() public {
        uint256 id = _bindDefault(120, true);
        PolicyVault.Policy memory p = vault.getPolicy(id);

        // Cannot expire early
        vm.expectRevert(PolicyVault.PolicyNotYetExpired.selector);
        vault.expirePolicy(id);

        // Advance consensus time to T_expiry and simulate HIP-1215 self-call (msg.sender == address(vault))
        vm.warp(p.expiry);
        uint256 uwBefore = underwriter.balance;
        vm.prank(address(vault));
        vault.expirePolicy(id);

        assertEq(underwriter.balance - uwBefore, 10 ether);
        PolicyVault.Policy memory afterExp = vault.getPolicy(id);
        assertEq(uint8(afterExp.status), uint8(PolicyVault.PolicyStatus.EXPIRED_REFUNDED));

        // Mutual exclusion: late payout after expiry refund MUST fail
        vm.prank(triggerAccount);
        vm.expectRevert(PolicyVault.PolicyNotActive.selector);
        vault.executePayout(id);
    }

    function test_Hip1215CapacityFallbackStillBindsAndAllowsPermissionlessExpiry() public {
        mockHss.setCapacity(false);
        uint256 id = _bindDefault(120, true);

        PolicyVault.Policy memory p = vault.getPolicy(id);
        assertEq(p.expiryScheduleAddress, address(0));

        vm.warp(p.expiry + 1);
        uint256 uwBefore = underwriter.balance;
        vm.prank(attacker); // Anyone can trigger permissionless expiry safety net
        vault.expirePolicy(id);
        assertEq(underwriter.balance - uwBefore, 10 ether);
    }

    function test_WithdrawProtocolFees() public {
        _bindDefault(3600, true);
        uint256 tBefore = treasury.balance;

        vm.prank(attacker);
        vm.expectRevert(PolicyVault.Unauthorized.selector);
        vault.withdrawProtocolFees();

        vm.prank(treasury);
        vault.withdrawProtocolFees();
        assertEq(treasury.balance - tBefore, 0.005 ether);
        assertEq(vault.protocolFeesAccrued(), 0);
    }

    function test_UnderwriterCannotRugEarly() public {
        uint256 id = _bindDefault(3600, true);
        vm.prank(underwriter);
        vm.expectRevert(PolicyVault.PolicyNotYetExpired.selector);
        vault.expirePolicy(id);

        vm.prank(underwriter);
        vm.expectRevert(PolicyVault.Unauthorized.selector);
        vault.executePayout(id);
    }
}
