// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { Test } from "forge-std/Test.sol";
import { ClauseCoverHook } from "../src/ClauseCoverHook.sol";

contract ClauseCoverHookTest is Test {
    ClauseCoverHook public hook;

    address public poolManager = makeAddr("poolManager");
    address public trader = makeAddr("trader");

    uint256 internal labAKey = 0xA11CE;
    uint256 internal labBKey = 0xB0B;
    uint256 internal labCKey = 0xC412;
    uint256 internal attackerKey = 0xBAD;

    address public labA;
    address public labB;
    address public labC;

    bytes32 public constant CLAUSE_HASH = keccak256("ampleforth-dao-dissolution-dec-2026");

    ClauseCoverHook.PoolKey public key;
    bytes32 public poolId;

    function setUp() public {
        labA = vm.addr(labAKey);
        labB = vm.addr(labBKey);
        labC = vm.addr(labCKey);

        hook = new ClauseCoverHook(poolManager, address(this), [labA, labB, labC]);
        key = ClauseCoverHook.PoolKey({
            currency0: address(0x1000),
            currency1: address(0x2000),
            fee: hook.DYNAMIC_FEE_FLAG(),
            tickSpacing: 60,
            hooks: address(hook)
        });
        poolId = hook.computePoolId(key);
        hook.bindPoolClause(poolId, CLAUSE_HASH, "policy-001.clausecover.eth");
    }

    function _signAlert(
        uint256 pk,
        ClauseCoverHook.RiskState state,
        bytes32 evidenceHash,
        uint64 hcsSeq,
        uint64 nonce,
        uint64 deadline
    ) internal view returns (bytes memory) {
        bytes32 structHash = keccak256(
            abi.encode(
                hook.ALERT_TYPEHASH(),
                poolId,
                uint8(state),
                CLAUSE_HASH,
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

    function test_BeforeInitialize_EnforcesDynamicFeeAndPoolManager() public {
        // Non-poolManager rejected
        vm.expectRevert(ClauseCoverHook.OnlyPoolManager.selector);
        hook.beforeInitialize(trader, key, 1 << 96);

        // Static fee pool rejected
        ClauseCoverHook.PoolKey memory staticKey = key;
        staticKey.fee = 3000;
        vm.prank(poolManager);
        vm.expectRevert(ClauseCoverHook.MustUseDynamicFee.selector);
        hook.beforeInitialize(trader, staticKey, 1 << 96);

        // Dynamic fee pool passes
        vm.prank(poolManager);
        bytes4 sel = hook.beforeInitialize(trader, key, 1 << 96);
        assertEq(sel, hook.beforeInitialize.selector);
    }

    function test_BeforeSwap_SurgesFeeOn2Of3QuorumAndRejectsForgery() public {
        ClauseCoverHook.SwapParams memory params = ClauseCoverHook.SwapParams({
            zeroForOne: true,
            amountSpecified: -1e18,
            sqrtPriceLimitX96: 0
        });

        // 1. CALM state -> 0.05% (500 pips | OVERRIDE_FEE_FLAG)
        vm.prank(poolManager);
        (bytes4 sel, int256 delta, uint24 feeOverride) = hook.beforeSwap(trader, key, params, "");
        assertEq(sel, hook.beforeSwap.selector);
        assertEq(delta, 0);
        assertEq(feeOverride, 500 | hook.OVERRIDE_FEE_FLAG());

        // 2. Attacker + 1 lab signature MUST revert
        bytes32 evHash = keccak256("snapshot-proposal-82pct-for");
        uint64 deadline = uint64(block.timestamp + 600);
        bytes[2] memory forged = [
            _signAlert(labAKey, ClauseCoverHook.RiskState.TRIGGERED, evHash, 77, 0, deadline),
            _signAlert(attackerKey, ClauseCoverHook.RiskState.TRIGGERED, evHash, 77, 0, deadline)
        ];
        vm.expectRevert(ClauseCoverHook.InvalidQuorumSignatures.selector);
        hook.updatePoolRiskWithQuorum(
            poolId, ClauseCoverHook.RiskState.TRIGGERED, CLAUSE_HASH, evHash, 77, deadline, forged
        );

        // 3. Duplicate signature from same lab MUST revert
        bytes[2] memory dup = [
            _signAlert(labAKey, ClauseCoverHook.RiskState.TRIGGERED, evHash, 77, 0, deadline),
            _signAlert(labAKey, ClauseCoverHook.RiskState.TRIGGERED, evHash, 77, 0, deadline)
        ];
        vm.expectRevert(ClauseCoverHook.InvalidQuorumSignatures.selector);
        hook.updatePoolRiskWithQuorum(
            poolId, ClauseCoverHook.RiskState.TRIGGERED, CLAUSE_HASH, evHash, 77, deadline, dup
        );

        // 4. Legitimate 2-of-3 quorum (Lab A + Lab C) surges fee to 1.50% (15000 pips)
        bytes[2] memory valid = [
            _signAlert(labAKey, ClauseCoverHook.RiskState.TRIGGERED, evHash, 77, 0, deadline),
            _signAlert(labCKey, ClauseCoverHook.RiskState.TRIGGERED, evHash, 77, 0, deadline)
        ];
        hook.updatePoolRiskWithQuorum(
            poolId, ClauseCoverHook.RiskState.TRIGGERED, CLAUSE_HASH, evHash, 77, deadline, valid
        );

        vm.prank(poolManager);
        (, , uint24 surgeFee) = hook.beforeSwap(trader, key, params, "");
        assertEq(surgeFee, 15_000 | hook.OVERRIDE_FEE_FLAG());

        // 5. Replay with old nonce MUST revert
        vm.expectRevert(ClauseCoverHook.InvalidQuorumSignatures.selector);
        hook.updatePoolRiskWithQuorum(
            poolId, ClauseCoverHook.RiskState.TRIGGERED, CLAUSE_HASH, evHash, 77, deadline, valid
        );

        // 6. Stats metered accurately
        ClauseCoverHook.PoolShield memory shield = hook.getPoolShield(poolId);
        assertEq(shield.swapsGuarded, 2);
        assertEq(shield.surgeSwapsProtected, 1);
        assertEq(shield.lastHcsSequence, 77);
        assertEq(shield.nonce, 1);
    }
}
