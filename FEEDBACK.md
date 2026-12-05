# Uniswap v4 Developer Feedback — ClauseCover (`ClauseCoverHook v2` & `ClauseCoverV4Router v2`)

**Project:** ClauseCover (ETHGlobal Agentic Markets 2026)  
**Target Stack:** Official Uniswap v4 `PoolManager` on Ethereum Sepolia (`0xE03A1074c86CFeDd5C142C4F04F1a1536e203543`)  
**Hardened v2 Contracts Live on Sepolia:**
- `ClauseCoverHook v2` (`CREATE2` flag mask `0x2080`: `BEFORE_INITIALIZE | BEFORE_SWAP`): [`0x36B21ad1393A75F19A4894830DAA0366014F2080`](https://sepolia.etherscan.io/address/0x36B21ad1393A75F19A4894830DAA0366014F2080)
- `ClauseCoverV4Router v2` (caller-namespaced LP position salt, `deadline`, `minAmountOut`): [`0xb9fd33b2a1059dc5dfaca23916193a007e85df50`](https://sepolia.etherscan.io/address/0xb9fd33b2a1059dc5dfaca23916193a007e85df50)

---

## 1. Empirical Gas & Economic Telemetry (Foundry + Live Sepolia)

We audited our v1 hook, eliminated per-swap `SSTORE` counters in `beforeSwap`, added **directional asymmetric LVR protection** (`params.zeroForOne == shield.toxicZeroForOne`), and added **automatic 24h TTL decay** (`surgeExpiresAt`). Measured results:

| Operation / Proof | Gas Measured | On-Chain Result / Proof |
| :--- | :---: | :--- |
| `ClauseCoverHook.beforeInitialize` (Foundry avg) | `866 gas` | Strictly enforces `key.fee == DYNAMIC_FEE_FLAG (0x800000)` |
| `ClauseCoverHook.beforeSwap` (Foundry avg, **0 SSTOREs** via `vm.record()`) | **`29,838 gas`** | Single packed SLOAD + directional LVR override (`OVERRIDE_FEE_FLAG`) |
| `ClauseCoverHook.updatePoolRiskWithQuorum` (Sepolia warm) | `77,699 gas` | 2-of-3 EIP-712 `ecrecover` + monotonic `hcsSequence` + 24h TTL (`0x8f2feb3f…`) |
| `ClauseCoverV4Router.addLiquidity` (`10,000e18` ccUSD/ccETH) | `820,335 gas` | Caller-namespaced LP salt (`0x8c80890a…`) |
| **Live Swap #1 — `CALM` (`0.05%`, `zeroForOne=true`)** | `266,023 gas` | `-100 ccUSD → +98.960886 ccETH`, `PoolManager` `fee = 500` (`0x9d4dd3ed…`) |
| **Live Swap #2 — `TRIGGERED` Toxic Dump (`1.50%`, `zeroForOne=true`)** | **`163,138 gas`** | `-100 ccUSD → +95.627507 ccETH`, `PoolManager` `fee = 15000` (**30× LVR Surge**, `0xe9626219…`) |
| **Live Swap #3 — `TRIGGERED` Peg-Restore (`0.05%`, `zeroForOne=false`)** | `260,676 gas` | `-100 ccETH → +102.907407 ccUSD`, `PoolManager` `fee = 500` (**Asymmetric LVR Shield**, `0xf949954a…`) |
| **Live Swap #4 — `ELEVATED` Toxic Dump (`0.30%`, `zeroForOne=true`)** | `163,151 gas` | `-100 ccUSD → +96.865233 ccETH`, `PoolManager` `fee = 3000` (`0x947e3fbd…`) |

> *Precision Note on Output Deltas:* Sequential output changes from Swap #1 (`+98.9609`) to Swap #2 (`+95.6275`) reflect **both** cumulative concentrated-liquidity bonding-curve price impact (~2%) **and** the **30× dynamic LP fee surge** (`PoolManager.Swap.fee = 500 → 15000`); Swap #3 (`+102.9074` at `fee = 500`) demonstrates that stabilizing arbitrageurs earn the displaced spread without paying the LVR penalty.

---

## 2. What Worked Great in Uniswap v4
1. **Per-Swap Dynamic Fee Override (`OVERRIDE_FEE_FLAG = 0x400000`) Makes Directional LVR Trivial & Ultra-Cheap:** Returning `activeFee | OVERRIDE_FEE_FLAG` directly from `beforeSwap` let us inspect `params.zeroForOne` and penalize toxic dumps (`1.50%`) while keeping stabilizing arbitrage counter-flow at `0.05%` with **zero storage writes** (`29,838` avg gas verified via Foundry `vm.record()`).
2. **Deterministic `CREATE2` Hook Bitmask Deployment (`0x2080`):** Mining a valid salt against canonical `0x4e59b448...` took only `3,138` keccak hashes in pure JS (`<20ms`) and deployed cleanly on Sepolia (`0x36B21ad1...2080`).
3. **Singleton `PoolManager` `unlock` / `unlockCallback` Flash Accounting:** Packing both `int128` deltas into one `int256` (`amount0 = int128(delta >> 128)`, `amount1 = int128(delta)`) keeps custom routers compact (~4.4 KB bytecode).

---

## 3. Concrete Developer Pain Points & Actionable Recommendations
1. **Router LP Position Ownership Footgun (`modifyLiquidity` Salt Scoping):**
   - **Real bug we caught during red-teaming:** Because `PoolManager` attributes LP positions to `msg.sender` (the router contract), a minimal custom router that forwards caller-supplied `ModifyLiquidityParams` directly allows ANY external user to pass negative `liquidityDelta` with another LP's `salt` and drain 100% of their liquidity & fees!
   - **Fix & Suggestion:** We hardened `ClauseCoverV4Router v2` by computing `keccak256(abi.encode(msg.sender, userSalt))` and splitting `addLiquidity` (`> 0`) from `removeLiquidity` (`< 0`). Official v4 quickstart examples for custom `IUnlockCallback` routers should ship with a giant warning box and a canonical `ScopedRouter` base contract so builders don't accidentally deploy drainable demo routers.
2. **Exact `DYNAMIC_FEE_FLAG` Bitmask Check vs Dirty Fee Bits:**
   - Checking `(key.fee & DYNAMIC_FEE_FLAG) == 0` allows pools with dirty low bits (`0x800000 | 500`); `beforeInitialize` should strictly enforce `key.fee == DYNAMIC_FEE_FLAG` (`0x800000`). Clearer NatSpec in `LPFeeLibrary` on exact equality vs bitmask testing would prevent subtle misconfigurations.
3. **Int128 Negation Overflow Trap in Delta Settlement:**
   - Unpacking `int128` deltas and writing `uint256(int256(-amount))` overflows on `type(int128).min`; developers must widen BEFORE negating (`uint256(-int256(amount))`). Including a tiny `BalanceDeltaHelpers` snippet in the v4 docs would eliminate this recurring audit finding.
4. **Canonical Multi-Chain Deployment Manifest JSON:**
   - A single machine-readable `deployments.json` published by Uniswap Labs listing verified `PoolManager`, `PositionManager`, `UniversalRouter`, and `StateView` addresses across Mainnet + Sepolia + Base Sepolia would save hours of manual address verification during hackathons.
