# Uniswap v4 Developer Feedback — ClauseCover (`ClauseCoverHook`)

Built during **ETHGlobal Agentic Markets 2026** (`Start from Scratch` track).
Repository: `clausecover` · Contracts: `contracts/src/ClauseCoverHook.sol`, `contracts/src/ClauseCoverV4Router.sol` · Scripts: `scripts/deploy-sepolia-hook.mjs`, `scripts/run-sepolia-v4-swaps.mjs`.

## What We Built on Uniswap v4
We deployed **`ClauseCoverHook`** via deterministic `CREATE2` salt mining (`low 14 bits == 0x2080`: `BEFORE_INITIALIZE_FLAG | BEFORE_SWAP_FLAG`) onto the official Ethereum Sepolia `PoolManager` (`0xE03A1074c86CFeDd5C142C4F04F1a1536e203543`), built a minimal `IUnlockCallback` liquidity & swap router (**`ClauseCoverV4Router`** at `0x01dcf192f7d6232b3bd306c7ae0d8842c6c6f3de`), added concentrated liquidity, and executed **three live dynamic-fee swaps on Sepolia** proving all three fee regimes end-to-end (`CALM 0.05%` → `0xa355484e…`, `TRIGGERED 1.50%` → `0x16c9af6c…`, `ELEVATED 0.30%` → `0xf4bbb8ea…`, with `swapsGuarded = 3` and `surgeSwapsProtected = 2` on-chain).

`ClauseCoverHook` connects Uniswap v4 LP protection directly to **ClauseCover's two-sided parametric risk market**:
- Under normal conditions (`CALM`), swaps pay `0.05%` (`500` pips with `OVERRIDE_FEE_FLAG = 0x400000`).
- When 2-of-3 independent frontier-lab Claims Tribunal verifiers (Anthropic, OpenAI, DeepSeek) verify verbatim primary-source evidence of a covered governance/exploit/depeg event, they publish the evidence hash to Hedera HCS AND produce **EIP-712 `ClauseCoverAlert` signatures** bound to the pool's `clauseHash`, `hcsSequence`, and anti-replay `nonce`.
- Anyone can submit those 2 signatures permissionlessly to `updatePoolRiskWithQuorum(...)`, surging `beforeSwap` dynamic fees (`0.30%` on `ELEVATED`, `1.50%` on `TRIGGERED`) to shield LPs from black-swan LVR / toxic flow.

## Concrete Developer Experience Feedback (Strengths & Friction)

### What Worked Great
1. **Dynamic-fee override ergonomics (`OVERRIDE_FEE_FLAG = 0x400000`):** Returning `(selector, 0, activeFee | 0x400000)` directly from `beforeSwap` made event-driven LVR protection clean, gas-cheap, and zero-storage-write on the pool side compared to maintaining custom fee curves.
2. **Minimal ABI surface for standalone hooks:** Because `PoolKey` and `SwapParams` have stable ABI layouts, building a zero-bloat standalone hook without pulling the entire `v4-periphery` dependency tree compiled in `<2.5s` with Solc `0.8.28` + `via_ir`.
3. **Sepolia `PoolManager` availability:** Official Sepolia `PoolManager` (`0xE03A1074c86CFeDd5C142C4F04F1a1536e203543`) accepted our `CREATE2`-mined hook and initialized our dynamic-fee pool cleanly on the first attempt.

### Friction Points & Actionable Suggestions for Uniswap Labs
1. **Hook flag bit-position reference across tutorials vs. final v4-core:** Several older community tutorials still cite `initialize(key, sqrtPriceX96, hookData)` (3 args) instead of final v4-core's 2-arg `initialize(key, sqrtPriceX96)`, and omit clarifying that **all unset flag bits in the low 14 bits must be strictly `0`** (not merely setting the desired bits). A single canonical 1-page "Sepolia / Mainnet v4 Cheat Sheet" listing exact `PoolManager` ABIs, exact `0x3FFF` mask verification formula, and `OVERRIDE_FEE_FLAG` vs. `DYNAMIC_FEE_FLAG` would save hackathon builders hours.
2. **Off-chain `CREATE2` salt mining utility in `@uniswap/v4-sdk`:** Today, JS/TS deployment scripts (`viem` / `ethers`) must hand-roll `keccak256(0xff ++ deployer ++ salt ++ initCodeHash)` loops to target `0x4e59b44847b379578588920cA78FbF26c0B4956C`. Exposing a tiny `mineHookSalt({ deployer, initCodeHash, flags })` helper in `@uniswap/v4-sdk` would immediately eliminate a common footgun.
3. **Cross-chain / asynchronous attestation standard for `beforeSwap` hooks:** For agentic DeFi hooks driven by multi-model consensus or off-chain event tribunals, a standard `EIP-712` risk-attestation pattern (or ERC-7930 interop metadata binding `PoolId -> ENS policy root`) would let wallets and routers warn traders *before* signing when a pool enters a surge-fee `TRIGGERED` state.
4. **`BalanceDelta` bit-packing ergonomics for minimal custom routers:** Implementing `IUnlockCallback` directly (`int128(delta >> 128)` for `amount0`, `int128(delta)` for `amount1`, followed by `sync -> transferFrom -> settle` / `take`) worked cleanly on first execution, but having a tiny zero-dependency Solidity snippet in the official Sepolia quickstart showing `unlockCallback` + `BalanceDelta` unpacking without importing the full `v4-periphery` dependency graph would cut builder setup time significantly.
