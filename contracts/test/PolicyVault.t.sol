// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { Test } from "forge-std/Test.sol";
import { PolicyVaultV2 as PolicyVault } from "../src/PolicyVaultV2.sol";
import { IHederaScheduleService } from "../src/interfaces/IHederaScheduleService.sol";

contract MockHederaScheduleService is IHederaScheduleService {
    bool public capacity = true;
    int64 public returnCode = 22;
    address public fakeScheduleAddr = address(0x5C4ED001);
    uint256 public scheduledCount;
    uint256 public lastTargetSecond;
    bytes public lastCallData;

    function configure(bool _cap, int64 _rc, address _addr) external {
        capacity = _cap;
        returnCode = _rc;
        fakeScheduleAddr = _addr;
    }

    function setCapacity(bool _cap) external {
        capacity = _cap;
    }

    function hasScheduleCapacity(uint256, uint256) external view returns (bool) {
        return capacity;
    }

    function scheduleCall(
        address,
        uint256 expirySecond,
        uint256,
        uint64,
        bytes memory callData
    ) external returns (int64 responseCode, address scheduleAddress) {
        scheduledCount += 1;
        lastTargetSecond = expirySecond;
        lastCallData = callData;
        return (returnCode, fakeScheduleAddr);
    }
}

contract RevertingReceiver {
    receive() external payable {
        revert("NO_ETH_ACCEPTED");
    }
}

contract PolicyVaultTest is Test {
    PolicyVault public vault;
    MockHederaScheduleService public mockHss;

    address public treasury = makeAddr("treasury");
    address public erc8004 = address(0x8004A818BFB912233c491871b3d84c89A494BD9e);
    address public buyer = makeAddr("buyer");
    uint256 public uwPk = 0x5555;
    address public underwriter;
    address public triggerAccount = makeAddr("triggerAccount2of2");

    address public labA = makeAddr("labA_Anthropic");
    address public labB = makeAddr("labB_OpenAI");
    address public labC = makeAddr("labC_DeepSeek");
    address public labD = makeAddr("labD_Replacement");
    address public attacker = makeAddr("attacker");

    bytes32 public constant CLAUSE_HASH = keccak256("AMPLEFORTH_DAO_SNAPSHOT_CLAUSE_V2");
    bytes32 public constant EVIDENCE_HASH = keccak256("verbatim-snapshot-closed-for-74pct");

    function setUp() public {
        underwriter = vm.addr(uwPk);
        mockHss = new MockHederaScheduleService();
        vm.etch(address(0x16b), address(mockHss).code);
        MockHederaScheduleService(address(0x16b)).configure(true, 22, address(0x5C4ED001));

        // Seed PolicyVault with 2 HBAR gas tank (tinybars: 2 * 10^8)
        vault = new PolicyVault{ value: 200_000_000 }(treasury, erc8004, [labA, labB, labC]);
        vm.deal(address(this), 10_000_000_000);
        vm.deal(attacker, 10_000_000_000);
    }

    function _signUnderwriterPreAuth(uint256 policyId) internal view returns (bytes memory) {
        bytes32 digest = vault.computeUnderwriterPreAuthDigest(policyId);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(uwPk, digest);
        return abi.encodePacked(r, s, v);
    }

    function test_BindPolicy_SchedulesHip1215With3sBufferAndTracksSolvency() public {
        uint256 payout = 100_000_000; // 1.0 HBAR
        uint256 premium = 10_000_000; // 0.1 HBAR
        uint64 expiry = uint64(block.timestamp + 3600);

        uint256 uwBefore = underwriter.balance;
        uint256 pid = vault.bindPolicy{ value: payout + premium }(
            CLAUSE_HASH,
            "policy-1.clausecover.eth",
            buyer,
            underwriter,
            267,
            triggerAccount,
            payout,
            premium,
            expiry,
            true
        );

        assertEq(pid, 1);
        PolicyVault.Policy memory p = vault.getPolicy(pid);
        assertEq(uint8(p.status), uint8(PolicyVault.PolicyStatus.ACTIVE));
        assertEq(p.underwriterAgentId, 267);
        assertEq(p.refundAfter, expiry + vault.SETTLEMENT_GRACE_SEC());
        assertEq(p.expiryScheduleAddress, address(0x5C4ED001));
        assertEq(p.protocolFee, 50_000); // 0.50% of 10_000_000
        assertEq(underwriter.balance - uwBefore, premium - 50_000);
        assertEq(vault.totalLockedCollateral(), payout);
        assertEq(vault.availableGasTank(), 200_000_000);
    }

    function test_NoScheduleExecutorBackdoor_DeployerCannotExecuteWithoutUwPreSig() public {
        uint256 payout = 100_000_000;
        uint256 premium = 10_000_000;
        uint64 expiry = uint64(block.timestamp + 3600);

        // Bind from address(this) — previously `scheduleExecutor = msg.sender` backdoor!
        uint256 pid = vault.bindPolicy{ value: payout + premium }(
            CLAUSE_HASH,
            "policy-1.clausecover.eth",
            buyer,
            underwriter,
            268,
            triggerAccount,
            payout,
            premium,
            expiry,
            true
        );

        vm.prank(labA);
        vault.recordLabAttestation(pid, true, EVIDENCE_HASH, 42);
        vm.prank(labB);
        vault.recordLabAttestation(pid, true, EVIDENCE_HASH, 43);

        // Deployer / binder EOA can NO LONGER call executePayout directly!
        vm.expectRevert(PolicyVault.Unauthorized.selector);
        vault.executePayout(pid);

        // Attacker forging EIP-712 sig fails
        (uint8 fv, bytes32 fr, bytes32 fs) = vm.sign(0x9999, vault.computeUnderwriterPreAuthDigest(pid));
        vm.expectRevert(PolicyVault.InvalidUnderwriterSignature.selector);
        vault.executePayoutWithUnderwriterSig(pid, abi.encodePacked(fr, fs, fv));

        // Path A: Native Hedera triggerAccount succeeds
        uint256 buyerBefore = buyer.balance;
        vm.prank(triggerAccount);
        vault.executePayout(pid);
        assertEq(buyer.balance - buyerBefore, payout);
        assertEq(vault.totalLockedCollateral(), 0);
    }

    function test_PathB_Eip712UnderwriterPreAuthSucceedsWith2Of3Quorum() public {
        uint256 payout = 50_000_000;
        uint256 premium = 5_000_000;
        uint64 expiry = uint64(block.timestamp + 3600);

        uint256 pid = vault.bindPolicy{ value: payout + premium }(
            CLAUSE_HASH,
            "policy-edge.clausecover.eth",
            buyer,
            underwriter,
            269,
            triggerAccount,
            payout,
            premium,
            expiry,
            false
        );

        bytes memory uwSig = _signUnderwriterPreAuth(pid);

        // Even with valid Underwriter EIP-712 sig, 1 lab is NOT enough
        vm.prank(labA);
        vault.recordLabAttestation(pid, true, EVIDENCE_HASH, 10);
        vm.expectRevert(PolicyVault.QuorumNotRecorded.selector);
        vault.executePayoutWithUnderwriterSig(pid, uwSig);

        // 2nd distinct lab completes quorum -> payout settles to buyer
        vm.prank(labC);
        vault.recordLabAttestation(pid, true, EVIDENCE_HASH, 11);

        uint256 buyerBefore = buyer.balance;
        vm.prank(attacker); // Permissionless relayer can submit once BOTH UW pre-sig & 2-of-3 quorum exist
        vault.executePayoutWithUnderwriterSig(pid, uwSig);

        assertEq(buyer.balance - buyerBefore, payout);
        assertEq(uint8(vault.getPolicy(pid).status), uint8(PolicyVault.PolicyStatus.PAID_OUT));
    }

    function test_NoLabSlotCollisionAndPerPolicyImmutableLabs() public {
        uint256 pid = vault.bindPolicy{ value: 55_000_000 }(
            CLAUSE_HASH,
            "policy-immutable.clausecover.eth",
            buyer,
            underwriter,
            267,
            triggerAccount,
            50_000_000,
            5_000_000,
            uint64(block.timestamp + 3600),
            false
        );

        vm.prank(labA);
        vault.recordLabAttestation(pid, true, EVIDENCE_HASH, 1);

        // Owner rotates & reorders default tribunal labs: [labB, labA, labD]
        vault.setTribunalLabs([labB, labA, labD]);

        // 1. LabA STILL cannot double-vote on policy #1 (keyed by address, not mutable index!)
        vm.prank(labA);
        vm.expectRevert(PolicyVault.AlreadyAttestedTriggered.selector);
        vault.recordLabAttestation(pid, true, EVIDENCE_HASH, 2);

        // 2. New labD is NOT authorized on already-bound policy #1 (immutable per-policy snapshot!)
        vm.prank(labD);
        vm.expectRevert(PolicyVault.Unauthorized.selector);
        vault.recordLabAttestation(pid, true, EVIDENCE_HASH, 3);

        // 3. Original labC is STILL authorized on policy #1
        vm.prank(labC);
        vault.recordLabAttestation(pid, true, EVIDENCE_HASH, 4);
        assertEq(vault.getPolicy(pid).triggerAttestations, 2);
    }

    function test_NotTriggeredDoesNotBrickPolicy_CanUpgradeToTriggeredLater() public {
        uint256 pid = vault.bindPolicy{ value: 55_000_000 }(
            CLAUSE_HASH,
            "policy-upgrade.clausecover.eth",
            buyer,
            underwriter,
            267,
            triggerAccount,
            50_000_000,
            5_000_000,
            uint64(block.timestamp + 3600),
            false
        );

        // Premature check: 2 labs truthfully record NOT_TRIGGERED
        vm.prank(labA);
        vault.recordLabAttestation(pid, false, EVIDENCE_HASH, 1);
        vm.prank(labB);
        vault.recordLabAttestation(pid, false, EVIDENCE_HASH, 2);
        assertEq(vault.getPolicy(pid).rejectAttestations, 2);
        assertEq(vault.getPolicy(pid).triggerAttestations, 0);

        // Event actually happens later before expiry -> both labs upgrade to TRIGGERED cleanly!
        vm.prank(labA);
        vault.recordLabAttestation(pid, true, EVIDENCE_HASH, 3);
        vm.prank(labB);
        vault.recordLabAttestation(pid, true, EVIDENCE_HASH, 4);

        assertEq(vault.getPolicy(pid).rejectAttestations, 0);
        assertEq(vault.getPolicy(pid).triggerAttestations, 2);
    }

    function test_DisjointGraceWindowAndHip1215AutoRefund() public {
        uint256 payout = 100_000_000;
        uint256 premium = 8_000_000;
        uint64 expiry = uint64(block.timestamp + 120);

        uint256 pid = vault.bindPolicy{ value: payout + premium }(
            CLAUSE_HASH,
            "policy-expiry.clausecover.eth",
            buyer,
            underwriter,
            268,
            triggerAccount,
            payout,
            premium,
            expiry,
            true
        );

        uint64 refundAfter = vault.getPolicy(pid).refundAfter;

        // At exact refundAfter, expirePolicy STILL reverts (strictly disjoint: <= refundAfter is payout, > refundAfter is refund)
        vm.warp(refundAfter);
        vm.expectRevert(PolicyVault.PolicyNotYetExpired.selector);
        vault.expirePolicy(pid);

        // At refundAfter + 1 (and at HIP-1215 refundAfter + 3), self-call succeeds
        vm.warp(refundAfter + 3);
        uint256 uwBefore = underwriter.balance;
        vm.prank(address(vault));
        vault.expirePolicy(pid);

        assertEq(underwriter.balance - uwBefore, payout);
        assertEq(uint8(vault.getPolicy(pid).status), uint8(PolicyVault.PolicyStatus.EXPIRED_REFUNDED));
        assertEq(vault.totalLockedCollateral(), 0);
    }

    function test_DustGriefingAndGasTankSolvencyProtection() public {
        // 3-tinybar dust policy rejected by MIN_PAYOUT_TINYBARS (0.10 HBAR)
        vm.expectRevert(PolicyVault.InvalidParams.selector);
        vault.bindPolicy{ value: 3 }(
            CLAUSE_HASH,
            "dust.clausecover.eth",
            buyer,
            underwriter,
            267,
            triggerAccount,
            2,
            1,
            uint64(block.timestamp + 3600),
            true
        );

        // Bind a valid policy and confirm owner cannot withdraw locked collateral via withdrawGasTank
        vault.bindPolicy{ value: 55_000_000 }(
            CLAUSE_HASH,
            "solvency.clausecover.eth",
            buyer,
            underwriter,
            267,
            triggerAccount,
            50_000_000,
            5_000_000,
            uint64(block.timestamp + 3600),
            false
        );

        uint256 surplus = vault.availableGasTank();
        assertEq(surplus, 200_000_000);

        // Trying to withdraw 1 tinybar more than surplus reverts!
        vm.expectRevert(PolicyVault.InvalidParams.selector);
        vault.withdrawGasTank(payable(treasury), surplus + 1);

        // Withdrawing exact surplus succeeds while collateral + protocol fee remain 100% intact
        vault.withdrawGasTank(payable(treasury), surplus);
        assertEq(vault.availableGasTank(), 0);
        assertEq(address(vault).balance, vault.totalLockedCollateral() + vault.protocolFeesAccrued());
    }

    function test_RevertingContractRecipientFallsBackToPullClaimable() public {
        RevertingReceiver badUw = new RevertingReceiver();
        uint256 payout = 50_000_000;
        uint256 premium = 5_000_000;
        uint64 expiry = uint64(block.timestamp + 60);

        // Even with reverting underwriter contract, bindPolicy succeeds & credits netPremium to claimableBalances
        uint256 pid = vault.bindPolicy{ value: payout + premium }(
            CLAUSE_HASH,
            "pull-fallback.clausecover.eth",
            buyer,
            address(badUw),
            267,
            triggerAccount,
            payout,
            premium,
            expiry,
            false
        );
        uint256 expectedNetPrem = premium - ((premium * 50) / 10_000);
        assertEq(vault.claimableBalances(address(badUw)), expectedNetPrem);

        // Expiry refund also succeeds without reverting HIP-1215, crediting payout to claimableBalances
        vm.warp(vault.getPolicy(pid).refundAfter + 3);
        vm.prank(address(vault));
        vault.expirePolicy(pid);
        assertEq(vault.claimableBalances(address(badUw)), expectedNetPrem + payout);
        assertEq(vault.totalLockedCollateral(), 0);
        assertEq(vault.totalClaimableBalances(), expectedNetPrem + payout);
    }

    function test_WithdrawProtocolFeesAndOwnershipTransfer() public {
        vault.bindPolicy{ value: 110_000_000 }(
            CLAUSE_HASH,
            "fees.clausecover.eth",
            buyer,
            underwriter,
            267,
            triggerAccount,
            100_000_000,
            10_000_000,
            uint64(block.timestamp + 3600),
            false
        );

        uint256 tBefore = treasury.balance;
        vault.withdrawProtocolFees();
        assertEq(treasury.balance - tBefore, 50_000);

        vault.transferOwnership(treasury);
        assertEq(vault.owner(), treasury);
    }
}
