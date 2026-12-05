// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { Test } from "forge-std/Test.sol";
import { ClauseCoverHook } from "../src/ClauseCoverHook.sol";

contract ClauseCoverHookTest is Test {
    ClauseCoverHook public hook;

    address public poolManager = makeAddr("uniswapV4PoolManager");
    address public owner = address(this);
    address public trader = makeAddr("trader");

    uint256 public labAPk = 0xA11CE;
    uint256 public labBPk = 0xB0B;
    uint256 public labCPk = 0xCAFE;
    uint256 public attackerPk = 0xDEAD;

    address public labA;
    address public labB;
    address public labC;

    ClauseCoverHook.PoolKey public poolKey;
    bytes32 public poolId;
    bytes32 public constant CLAUSE_HASH = keccak256("AMPLEFORTH_GOVERNANCE_PROTECTION");
    bytes32 public constant EVIDENCE_HASH = keccak256("verbatim-snapshot-proposal-closed-for-74pct");

    function setUp() public {
        labA = vm.addr(labAPk);
        labB = vm.addr(labBPk);
        labC = vm.addr(labCPk);

        hook = new ClauseCoverHook(poolManager, owner, [labA, labB, labC]);

        poolKey = ClauseCoverHook.PoolKey({
            currency0: address(0x1111),
            currency1: address(0x2222),
            fee: hook.DYNAMIC_FEE_FLAG(),
            tickSpacing: 60,
            hooks: address(hook)
        });
        poolId = hook.computePoolId(poolKey);
        // Bind pool with toxicZeroForOne = true (selling token0 into pool pays surge fee; buying token0 stays 0.05%)
        hook.bindPoolClause(poolId, CLAUSE_HASH, "clausecover.eth", true, 3600);
    }

    function _signAlert(
        uint256 pk,
        ClauseCoverHook.RiskState newState,
        bytes32 clauseHash,
        bytes32 evidenceHash,
        uint64 hcsSeq,
        uint64 nonce,
        uint64 deadline
    ) internal view returns (bytes memory) {
        bytes32 structHash = keccak256(
            abi.encode(
                hook.ALERT_TYPEHASH(),
                poolId,
                uint8(newState),
                clauseHash,
                evidenceHash,
                hcsSeq,
                nonce,
                deadline
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", hook.DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function test_BeforeInitialize_EnforcesExactDynamicFeeAndPoolManager() public {
        vm.expectRevert(ClauseCoverHook.OnlyPoolManager.selector);
        hook.beforeInitialize(trader, poolKey, 0);

        ClauseCoverHook.PoolKey memory staticKey = poolKey;
        staticKey.fee = 3000;
        vm.prank(poolManager);
        vm.expectRevert(ClauseCoverHook.MustUseDynamicFee.selector);
        hook.beforeInitialize(trader, staticKey, 0);

        // Non-exact bitmask (DYNAMIC_FEE_FLAG | 500) must also revert
        ClauseCoverHook.PoolKey memory dirtyKey = poolKey;
        dirtyKey.fee = hook.DYNAMIC_FEE_FLAG() | 500;
        vm.prank(poolManager);
        vm.expectRevert(ClauseCoverHook.MustUseDynamicFee.selector);
        hook.beforeInitialize(trader, dirtyKey, 0);

        vm.prank(poolManager);
        bytes4 sel = hook.beforeInitialize(trader, poolKey, 0);
        assertEq(sel, hook.beforeInitialize.selector);
    }

    function test_BindPoolClause_IsOneTimeImmutable() public {
        vm.expectRevert(ClauseCoverHook.PoolAlreadyConfigured.selector);
        hook.bindPoolClause(poolId, keccak256("TAMPERED_CLAUSE"), "evil.eth", false, 3600);
    }

    function test_DirectionalAsymmetricLvrProtection_ToxicSurgesWhileCounterFlowStaysCalm() public {
        ClauseCoverHook.SwapParams memory toxicDump = ClauseCoverHook.SwapParams({
            zeroForOne: true,
            amountSpecified: -1e18,
            sqrtPriceLimitX96: 0
        });
        ClauseCoverHook.SwapParams memory pegRestore = ClauseCoverHook.SwapParams({
            zeroForOne: false,
            amountSpecified: -1e18,
            sqrtPriceLimitX96: 0
        });

        // 1. CALM regime: both directions pay 0.05% (500 pips)
        vm.prank(poolManager);
        (, , uint24 calmToxicFee) = hook.beforeSwap(trader, poolKey, toxicDump, "");
        assertEq(calmToxicFee, 500 | hook.OVERRIDE_FEE_FLAG());

        vm.prank(poolManager);
        (, , uint24 calmRestoreFee) = hook.beforeSwap(trader, poolKey, pegRestore, "");
        assertEq(calmRestoreFee, 500 | hook.OVERRIDE_FEE_FLAG());

        // 2. 2-of-3 Quorum transitions to TRIGGERED
        uint64 deadline = uint64(block.timestamp + 600);
        bytes memory sigA = _signAlert(labAPk, ClauseCoverHook.RiskState.TRIGGERED, CLAUSE_HASH, EVIDENCE_HASH, 7, 0, deadline);
        bytes memory sigC = _signAlert(labCPk, ClauseCoverHook.RiskState.TRIGGERED, CLAUSE_HASH, EVIDENCE_HASH, 7, 0, deadline);
        hook.updatePoolRiskWithQuorum(poolId, ClauseCoverHook.RiskState.TRIGGERED, CLAUSE_HASH, EVIDENCE_HASH, 7, deadline, [sigA, sigC]);

        // Toxic dump direction (zeroForOne == true) surges 30x to 1.50% (15000 pips)!
        vm.prank(poolManager);
        (, , uint24 surgeToxicFee) = hook.beforeSwap(trader, poolKey, toxicDump, "");
        assertEq(surgeToxicFee, 15_000 | hook.OVERRIDE_FEE_FLAG());

        // Peg-restoring counter-flow (zeroForOne == false) stays at 0.05% (500 pips) so arbs heal the pool!
        vm.prank(poolManager);
        (, , uint24 surgeRestoreFee) = hook.beforeSwap(trader, poolKey, pegRestore, "");
        assertEq(surgeRestoreFee, 500 | hook.OVERRIDE_FEE_FLAG());
    }

    function test_AutomaticTtlDecayRestoresCalmWithoutGovernance() public {
        uint64 deadline = uint64(block.timestamp + 600);
        bytes memory sigA = _signAlert(labAPk, ClauseCoverHook.RiskState.TRIGGERED, CLAUSE_HASH, EVIDENCE_HASH, 7, 0, deadline);
        bytes memory sigB = _signAlert(labBPk, ClauseCoverHook.RiskState.TRIGGERED, CLAUSE_HASH, EVIDENCE_HASH, 7, 0, deadline);
        hook.updatePoolRiskWithQuorum(poolId, ClauseCoverHook.RiskState.TRIGGERED, CLAUSE_HASH, EVIDENCE_HASH, 7, deadline, [sigA, sigB]);

        assertEq(uint8(hook.effectiveState(poolId)), uint8(ClauseCoverHook.RiskState.TRIGGERED));

        // Warp past 3600s TTL -> pool automatically decays to CALM (0.05%) even if all labs vanish!
        vm.warp(block.timestamp + 3601);
        assertEq(uint8(hook.effectiveState(poolId)), uint8(ClauseCoverHook.RiskState.CALM));

        ClauseCoverHook.SwapParams memory dump = ClauseCoverHook.SwapParams({
            zeroForOne: true,
            amountSpecified: -1e18,
            sqrtPriceLimitX96: 0
        });
        vm.prank(poolManager);
        (, , uint24 decayedFee) = hook.beforeSwap(trader, poolKey, dump, "");
        assertEq(decayedFee, 500 | hook.OVERRIDE_FEE_FLAG());
    }

    function test_BeforeSwap_ZeroStorageWrites() public {
        ClauseCoverHook.SwapParams memory sp = ClauseCoverHook.SwapParams({
            zeroForOne: true,
            amountSpecified: -1e18,
            sqrtPriceLimitX96: 0
        });
        vm.record();
        vm.prank(poolManager);
        hook.beforeSwap(trader, poolKey, sp, "");
        (, bytes32[] memory writes) = vm.accesses(address(hook));
        assertEq(writes.length, 0, "beforeSwap hot path must perform ZERO SSTOREs");
    }

    function test_QuorumRejectsForgeryDuplicatesReplayExpiryMismatchAndNoOps() public {
        uint64 deadline = uint64(block.timestamp + 600);

        // 1. Duplicate signer (LabA + LabA) rejected
        bytes memory sigA = _signAlert(labAPk, ClauseCoverHook.RiskState.ELEVATED, CLAUSE_HASH, EVIDENCE_HASH, 5, 0, deadline);
        vm.expectRevert(ClauseCoverHook.InvalidQuorumSignatures.selector);
        hook.updatePoolRiskWithQuorum(poolId, ClauseCoverHook.RiskState.ELEVATED, CLAUSE_HASH, EVIDENCE_HASH, 5, deadline, [sigA, sigA]);

        // 2. Non-lab attacker signature rejected
        bytes memory sigAttacker = _signAlert(attackerPk, ClauseCoverHook.RiskState.ELEVATED, CLAUSE_HASH, EVIDENCE_HASH, 5, 0, deadline);
        vm.expectRevert(ClauseCoverHook.InvalidQuorumSignatures.selector);
        hook.updatePoolRiskWithQuorum(poolId, ClauseCoverHook.RiskState.ELEVATED, CLAUSE_HASH, EVIDENCE_HASH, 5, deadline, [sigA, sigAttacker]);

        // 3. Clause hash mismatch rejected
        bytes memory sigB = _signAlert(labBPk, ClauseCoverHook.RiskState.ELEVATED, keccak256("WRONG"), EVIDENCE_HASH, 5, 0, deadline);
        vm.expectRevert(ClauseCoverHook.ClauseHashMismatch.selector);
        hook.updatePoolRiskWithQuorum(poolId, ClauseCoverHook.RiskState.ELEVATED, keccak256("WRONG"), EVIDENCE_HASH, 5, deadline, [sigA, sigB]);

        // 4. Expired deadline rejected
        vm.expectRevert(ClauseCoverHook.AttestationExpired.selector);
        hook.updatePoolRiskWithQuorum(poolId, ClauseCoverHook.RiskState.ELEVATED, CLAUSE_HASH, EVIDENCE_HASH, 5, uint64(block.timestamp - 1), [sigA, sigB]);

        // 5. Unconfigured pool rejected
        vm.expectRevert(ClauseCoverHook.PoolNotConfigured.selector);
        hook.updatePoolRiskWithQuorum(keccak256("UNKNOWN_POOL"), ClauseCoverHook.RiskState.ELEVATED, CLAUSE_HASH, EVIDENCE_HASH, 5, deadline, [sigA, sigB]);

        // 6. No-op transition (CALM -> CALM) rejected
        vm.expectRevert(ClauseCoverHook.StateUnchanged.selector);
        hook.updatePoolRiskWithQuorum(poolId, ClauseCoverHook.RiskState.CALM, CLAUSE_HASH, EVIDENCE_HASH, 5, deadline, [sigA, sigB]);

        // 7. Valid transition CALM -> ELEVATED succeeds at hcsSequence = 10
        bytes memory okA = _signAlert(labAPk, ClauseCoverHook.RiskState.ELEVATED, CLAUSE_HASH, EVIDENCE_HASH, 10, 0, deadline);
        bytes memory okB = _signAlert(labBPk, ClauseCoverHook.RiskState.ELEVATED, CLAUSE_HASH, EVIDENCE_HASH, 10, 0, deadline);
        hook.updatePoolRiskWithQuorum(poolId, ClauseCoverHook.RiskState.ELEVATED, CLAUSE_HASH, EVIDENCE_HASH, 10, deadline, [okA, okB]);

        // 8. Replay same signatures (nonce=0) rejected
        bytes memory okA2 = _signAlert(labAPk, ClauseCoverHook.RiskState.TRIGGERED, CLAUSE_HASH, EVIDENCE_HASH, 11, 0, deadline);
        bytes memory okB2 = _signAlert(labBPk, ClauseCoverHook.RiskState.TRIGGERED, CLAUSE_HASH, EVIDENCE_HASH, 11, 0, deadline);
        vm.expectRevert(ClauseCoverHook.InvalidQuorumSignatures.selector);
        hook.updatePoolRiskWithQuorum(poolId, ClauseCoverHook.RiskState.TRIGGERED, CLAUSE_HASH, EVIDENCE_HASH, 11, deadline, [okA2, okB2]);

        // 9. Stale hcsSequence (9 < 10) rejected
        bytes memory staleA = _signAlert(labAPk, ClauseCoverHook.RiskState.TRIGGERED, CLAUSE_HASH, EVIDENCE_HASH, 9, 1, deadline);
        bytes memory staleB = _signAlert(labBPk, ClauseCoverHook.RiskState.TRIGGERED, CLAUSE_HASH, EVIDENCE_HASH, 9, 1, deadline);
        vm.expectRevert(ClauseCoverHook.StaleHcsSequence.selector);
        hook.updatePoolRiskWithQuorum(poolId, ClauseCoverHook.RiskState.TRIGGERED, CLAUSE_HASH, EVIDENCE_HASH, 9, deadline, [staleA, staleB]);
    }

    function testFuzz_BeforeSwap_AlwaysSetsOverrideFlagAndValidBounds(bool zeroForOne, int256 amountSpecified) public {
        ClauseCoverHook.SwapParams memory sp = ClauseCoverHook.SwapParams({
            zeroForOne: zeroForOne,
            amountSpecified: amountSpecified,
            sqrtPriceLimitX96: 0
        });
        vm.prank(poolManager);
        (bytes4 sel, int256 delta, uint24 feeOut) = hook.beforeSwap(trader, poolKey, sp, "");
        assertEq(sel, hook.beforeSwap.selector);
        assertEq(delta, 0);
        assertTrue((feeOut & hook.OVERRIDE_FEE_FLAG()) != 0);
        uint24 rawPips = feeOut & ~hook.OVERRIDE_FEE_FLAG();
        assertTrue(rawPips == 500 || rawPips == 3_000 || rawPips == 15_000);
    }
}
