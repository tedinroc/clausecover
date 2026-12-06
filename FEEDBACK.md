# Uniswap v4 Developer Feedback: ClauseCover (`ClauseCoverHook v2` & `ClauseCoverV4Router v2`)

**Project:** ClauseCover (ETHGlobal Agentic Markets 2026)  
**Target Stack:** Official Uniswap v4 `PoolManager` on Ethereum Sepolia (`0xE03A1074c86CFeDd5C142C4F04F1a1536e203543`)  
**Live v2 Contracts on Sepolia (Sourcify Verified):**
- `ClauseCoverHook v2` (`CREATE2` flag mask `0x2080`: `BEFORE_INITIALIZE | BEFORE_SWAP`): [`0x36B21ad1393A75F19A4894830DAA0366014F2080`](https://sepolia.etherscan.io/address/0x36B21ad1393A75F19A4894830DAA0366014F2080)
- `ClauseCoverV4Router v2` (caller-namespaced LP position salt, `deadline`, `minAmountOut`): [`0xb9fd33b2a1059dc5dfaca23916193a007e85df50`](https://sepolia.etherscan.io/address/0xb9fd33b2a1059dc5dfaca23916193a007e85df50)

---

## 1. Empirical Gas & Economic Telemetry (Foundry + Live Sepolia)

After reviewing our v1 hook, we eliminated per-swap `SSTORE` counters in `beforeSwap`, added **directional asymmetric LVR protection** (`params.zeroForOne == shield.toxicZeroForOne`), and added **automatic 24h TTL decay** (`surgeExpiresAt`). Measured results:

| Operation / Proof | Gas Measured | On-Chain Result / Proof |
| :--- | :---: | :--- |
| `ClauseCoverHook.beforeInitialize` (Foundry avg) | `866 gas` | Strictly enforces `key.fee == DYNAMIC_FEE_FLAG (0x800000)` |
| `ClauseCoverHook.beforeSwap` (Foundry `--gas-report`, **0 SSTOREs** via `vm.record()`) | **`~29.8k` total tx gas (`~4-8k` hook delta)** | Includes `21,000` intrinsic tx base gas; actual in-`PoolManager` overhead is 1 packed SLOAD + directional `OVERRIDE_FEE_FLAG` (~2.5k of which is `SwapFeeApplied` event) |
| `ClauseCoverHook.updatePoolRiskWithQuorum` (Sepolia cold / warm) | `175,524` cold / `57,649-77,699` warm | 2-of-3 EIP-712 `ecrecover` + monotonic `hcsSequence` + 24h TTL (`0x0d84bb92...` cold / `0x8f2feb3f...`, `0xcb361038...` warm) |
| `ClauseCoverV4Router.addLiquidity` (`100,000e18` wide-range `[-6000, +6000]`) | `742,979 gas` | Caller-namespaced LP salt (`0x7a9e838c...`) |
| **Live Swap #1: `CALM` (`0.05%`, `zeroForOne=true`)** | `266,023 gas` | `-100 ccUSD -> +98.960886 ccETH`, `PoolManager` `fee = 500` (`0x9d4dd3ed...`) |
| **Live Swap #2: `TRIGGERED` Toxic Dump (`1.50%`, `zeroForOne=true`)** | **`163,138 gas`** | `-100 ccUSD -> +95.627507 ccETH`, `PoolManager` `fee = 15000` (**30x LVR Surge**, `0xe9626219...`) |
| **Live Swap #3: `TRIGGERED` Peg-Restore (`0.05%`, `zeroForOne=false`)** | `260,676 gas` | `-100 ccETH -> +102.907407 ccUSD`, `PoolManager` `fee = 500` (**Asymmetric LVR Shield**, `0xf949954a...`) |
| **Live Swap #4: `ELEVATED` Toxic Dump (`0.30%`, `zeroForOne=true`)** | `163,151 gas` | `-100 ccUSD -> +96.865233 ccETH`, `PoolManager` `fee = 3000` (`0x947e3fbd...`) |

> *Precision Note on Output Deltas:* Sequential output changes from Swap #1 (`+98.9609`) to Swap #2 (`+95.6275`) reflect **both** cumulative concentrated-liquidity bonding-curve price impact (~2%) **and** the **30x dynamic LP fee surge** (`PoolManager.Swap.fee = 500 -> 15000`); Swap #3 (`+102.9074` at `fee = 500`) shows stabilizing arbitrageurs earning the spread without paying the LVR surcharge.

---

## 2. What Worked Well in Uniswap v4
1. **Per-Swap Dynamic Fee Override (`OVERRIDE_FEE_FLAG = 0x400000`) Keeps Directional Fees Simple:** Returning `activeFee | OVERRIDE_FEE_FLAG` directly from `beforeSwap` let us inspect `params.zeroForOne` and charge toxic dumps `1.50%` while keeping peg-restoring counter-flow at `0.05%` with zero storage writes (`~29.8k` Foundry `--gas-report` avg including 21k base tx gas; ~4-8k net hook delta inside `PoolManager`).
2. **Deterministic `CREATE2` Hook Bitmask Deployment (`0x2080`):** Mining a valid salt against canonical `0x4e59b448...` took `3,138` keccak hashes in pure JS (`<20ms`) and deployed cleanly on Sepolia (`0x36B21ad1...2080`).
3. **Singleton `PoolManager` `unlock` / `unlockCallback` Flash Accounting:** Packing both `int128` deltas into one `int256` (`amount0 = int128(delta >> 128)`, `amount1 = int128(delta)`) keeps custom routers compact (~4.4 KB bytecode).

---

## 3. Concrete Developer Pain Points & Actionable Recommendations
1. **Router LP Position Ownership Footgun (`modifyLiquidity` Salt Scoping):**
   - **Real bug we caught during testing:** Because `PoolManager` attributes LP positions to `msg.sender` (the router contract), a minimal custom router that forwards caller-supplied `ModifyLiquidityParams` directly allows any external user to pass negative `liquidityDelta` with another LP's `salt` and withdraw their liquidity and fees.
   - **Fix & Suggestion:** In `ClauseCoverV4Router v2`, we compute `keccak256(abi.encode(msg.sender, userSalt))` and split `addLiquidity` (`> 0`) from `removeLiquidity` (`< 0`). Official v4 quickstart examples for custom `IUnlockCallback` routers should include a clear warning and a canonical `ScopedRouter` base contract so builders do not accidentally deploy drainable routers.
2. **Exact `DYNAMIC_FEE_FLAG` Bitmask Check vs Dirty Fee Bits:**
   - Checking `(key.fee & DYNAMIC_FEE_FLAG) == 0` allows pools with dirty low bits (`0x800000 | 500`); `beforeInitialize` should strictly enforce `key.fee == DYNAMIC_FEE_FLAG` (`0x800000`). Clearer NatSpec in `LPFeeLibrary` on exact equality vs bitmask testing would prevent subtle misconfigurations.
3. **Int128 Negation Overflow Trap in Delta Settlement:**
   - Unpacking `int128` deltas and writing `uint256(int256(-amount))` overflows on `type(int128).min`; developers must widen before negating (`uint256(-int256(amount))`). Including a small `BalanceDeltaHelpers` snippet in the v4 docs would eliminate this recurring issue.
4. **Exact-Output Slippage Asymmetry & Zero-Delta Fee Collection in Custom Routers:**
   - **Real gaps we audited in `ClauseCoverV4Router v2`:** First, passing `params.amountSpecified > 0` (exact-output swap) fixes the output while leaving input unbounded, so a single `minAmountOut` bound does not protect exact-output callers without a companion `maxAmountIn` guard (or rejecting `amountSpecified > 0`). Second, rejecting `liquidityDelta == 0` blocks fee-only harvesting without removing liquidity, which matters directly for surge-fee LVR hooks where LPs want to claim elevated fees mid-crisis. Official v4 router templates should show separate `exactInput` / `exactOutput` slippage checks and a dedicated `collectFees` (`liquidityDelta == 0`) example.
5. **Redundant Hook Events vs `PoolManager.Swap.fee` & Step-Function TTL Cliffs:**
   - Because `PoolManager` already emits `Swap(..., uint24 fee)` with the overridden dynamic fee, emitting a custom `SwapFeeApplied` event inside `beforeSwap` adds ~2.5k gas per swap on the hottest path. Likewise, a hard 24h TTL drop (`1.50% -> 0.05%` in one block) creates an MEV snipe boundary; official dynamic-fee hook examples should recommend smooth linear or exponential decay curves and reusing `PoolManager.Swap.fee` instead of extra hook logs.
6. **Canonical Multi-Chain Deployment Manifest JSON:**
   - A single machine-readable `deployments.json` published by Uniswap Labs listing verified `PoolManager`, `PositionManager`, `UniversalRouter`, and `StateView` addresses across Mainnet, Sepolia, and L2 testnets would save hours of manual address verification during hackathons.
