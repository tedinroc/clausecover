# Partner Developer Feedback: Uniswap v4, Hedera (`PolicyVaultV2` / HIP-1215) & ENSv2

**Project:** ClauseCover (ETHGlobal Agentic Markets 2026)  
**Part 1 Target Stack:** Official Uniswap v4 `PoolManager` on Ethereum Sepolia ([`0xE03A1074c86CFeDd5C142C4F04F1a1536e203543`](https://sepolia.etherscan.io/address/0xE03A1074c86CFeDd5C142C4F04F1a1536e203543))  
**Live v2 Contracts on Sepolia (Sourcify Verified):**
- `ClauseCoverHook v2` (`CREATE2` flag mask `0x2080`: `BEFORE_INITIALIZE | BEFORE_SWAP`): [`0x36B21ad1393A75F19A4894830DAA0366014F2080`](https://sepolia.etherscan.io/address/0x36B21ad1393A75F19A4894830DAA0366014F2080)
- `ClauseCoverV4Router v2` (caller-namespaced LP position salt, `deadline`, `minAmountOut`): [`0xb9Fd33b2A1059dc5dFAcA23916193a007E85Df50`](https://sepolia.etherscan.io/address/0xb9Fd33b2A1059dc5dFAcA23916193a007E85Df50)

---

## Part 1: Uniswap v4 Empirical Gas & Developer Feedback

### 1.1 Empirical Gas & Economic Telemetry (Foundry + Live Sepolia)

After reviewing our v1 hook, we eliminated per-swap `SSTORE` counters in `beforeSwap`, added **directional asymmetric LVR protection** (`params.zeroForOne == shield.toxicZeroForOne`), and added **automatic 24h TTL decay** (`surgeExpiresAt`). Measured results:

| Operation / Proof | Gas Measured | On-Chain Result / Proof |
| :--- | :---: | :--- |
| `ClauseCoverHook.beforeInitialize` (Foundry avg) | `866 gas` | Strictly enforces `key.fee == DYNAMIC_FEE_FLAG (0x800000)` |
| `ClauseCoverHook.beforeSwap` (Foundry `--gas-report`, **0 SSTOREs** via `vm.record()`) | **`~29.8k` total tx gas (`~4-8k` hook delta)** | Includes `21,000` intrinsic tx base gas; actual in-`PoolManager` overhead is 1 packed SLOAD + directional `OVERRIDE_FEE_FLAG` (~2.5k of which is `SwapFeeApplied` event) |
| `ClauseCoverHook.updatePoolRiskWithQuorum` (Sepolia cold / warm) | `175,524` cold / `57,649-77,699` warm | 2-of-3 EIP-712 `ecrecover` + monotonic `hcsSequence` + 24h TTL ([`0x0d84bb92...`](https://sepolia.etherscan.io/tx/0x0d84bb92da9bfe524d00cfa76df02bbcf6a00617a00225029fd2624c5c3c213d) cold / [`0x8f2feb3f...`](https://sepolia.etherscan.io/tx/0x8f2feb3fb20b293f4c1cf66b28faa4a4bc44f7e81209d588c1dc56e7e38a2bb4), [`0xcb361038...`](https://sepolia.etherscan.io/tx/0xcb361038f98784d7b7258f69a967aff8ee850645f1b1a396130052227cec3d19) warm) |
| `ClauseCoverV4Router.addLiquidity` (`100,000e18` wide-range `[-6000, +6000]`) | `742,979 gas` | Caller-namespaced LP salt ([`0x7a9e838c...`](https://sepolia.etherscan.io/tx/0x7a9e838c8f68264ff067a8d780c853e9aa4b82219a285863c73a7a893af40b1b)) |
| **Live Swap #1: `CALM` (`0.05%`, `zeroForOne=true`)** | `266,023 gas` | `-100 ccUSD -> +98.960886 ccETH`, `PoolManager` `fee = 500` ([`0x9d4dd3ed...`](https://sepolia.etherscan.io/tx/0x9d4dd3edad9d8d8a89a0417fc40a02e27e6cd2dafa7e06070875bfd1c3d5b93e)) |
| **Live Swap #2: `TRIGGERED` Toxic Dump (`1.50%`, `zeroForOne=true`)** | **`163,138 gas`** | `-100 ccUSD -> +95.627507 ccETH`, `PoolManager` `fee = 15000` (**30x LVR Surge**, [`0xe9626219...`](https://sepolia.etherscan.io/tx/0xe96262197db677cc93026cf0be9eb86feb99dd7088573b1c0ffbf921bafa2947)) |
| **Live Swap #3: `TRIGGERED` Peg-Restore (`0.05%`, `zeroForOne=false`)** | `260,676 gas` | `-100 ccETH -> +102.907407 ccUSD`, `PoolManager` `fee = 500` (**Asymmetric LVR Shield**, [`0xf949954a...`](https://sepolia.etherscan.io/tx/0xf949954a97407ad2dd0fd9059899408ae6a824cdd57313f183243f30ac3d647a)) |
| **Live Swap #4: `ELEVATED` Toxic Dump (`0.30%`, `zeroForOne=true`)** | `163,151 gas` | `-100 ccUSD -> +96.865233 ccETH`, `PoolManager` `fee = 3000` ([`0x947e3fbd...`](https://sepolia.etherscan.io/tx/0x947e3fbd07bf0f2065501a2569798c0e2cb1ed8d41d7b2d4850062b9dda8982e)) |

> *Precision Note on Output Deltas:* Sequential output changes from Swap #1 (`+98.9609`) to Swap #2 (`+95.6275`) reflect **both** cumulative concentrated-liquidity bonding-curve price impact (~2%) **and** the **30x dynamic LP fee surge** (`PoolManager.Swap.fee = 500 -> 15000`); Swap #3 (`+102.9074` at `fee = 500`) shows stabilizing arbitrageurs earning the spread without paying the LVR surcharge.

---

### 1.2 What Worked Well in Uniswap v4
1. **Per-Swap Dynamic Fee Override (`OVERRIDE_FEE_FLAG = 0x400000`) Keeps Directional Fees Simple:** Returning `activeFee | OVERRIDE_FEE_FLAG` directly from `beforeSwap` let us inspect `params.zeroForOne` and charge toxic dumps `1.50%` while keeping peg-restoring counter-flow at `0.05%` with zero storage writes (`~29.8k` Foundry `--gas-report` avg including 21k base tx gas; ~4-8k net hook delta inside `PoolManager`).
2. **Deterministic `CREATE2` Hook Bitmask Deployment (`0x2080`):** Mining a valid salt against canonical `0x4e59b448...` took `3,138` keccak hashes in pure JS (`<20ms`) and deployed cleanly on Sepolia (`0x36B21ad1...2080`).
3. **Singleton `PoolManager` `unlock` / `unlockCallback` Flash Accounting:** Packing both `int128` deltas into one `int256` (`amount0 = int128(delta >> 128)`, `amount1 = int128(delta)`) keeps custom routers compact (~4.4 KB bytecode).

---

### 1.3 Concrete Developer Pain Points & Actionable Recommendations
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

---

## Part 2: Hedera EVM, HIP-1215 (`0x16b`) & SaucerSwap V2 Developer Feedback

Built live on Hedera Testnet (`chainId 296`): [`PolicyVaultV2 0.0.11742244`](https://hashscan.io/testnet/contract/0.0.11742244), [`HCS 0.0.11732235`](https://hashscan.io/testnet/topic/0.0.11732235), and SaucerSwap V2 Router `0.0.1414040`.

1. **HIP-1215 (`0x16b`) Block-Start `T-1s` Execution Timing Trap (Empirical Finding):**
   - Scheduling `scheduleCall(targetTime, ...)` where the callback checks `require(block.timestamp >= targetTime)` reverted in our v1 tests because Hedera executes the scheduled self-call inside the block whose `block.timestamp` is `targetTime - 1`. Adding a `+3s` buffer (`scheduleCall(refundAfter + 3, ...)`) fixed this completely, proving pure keeperless auto-expiry on schedule [`0.0.11743003`](https://hashscan.io/testnet/schedule/0.0.11743003) (`triggeredByHssSelfCall = true`, 0 fallback tx). HIP-1215 docs should highlight the `block.timestamp` rounding boundary explicitly.
2. **EVM `msg.value` Tinybar vs. JSON-RPC Weibar (`10^10` Scale Split):**
   - JSON-RPC `eth_sendRawTransaction` expects 18-decimal weibars while Solidity `msg.value` / `address(this).balance` sees 8-decimal tinybars. Any floating-point `.toFixed(4)` rounding in JS causes sub-tinybar truncation, JSON-RPC non-multiple-of-`10^10` weibar rejection, or `InsufficientFunding()` contract reverts unless callers derive integer tinybars first and multiply by `10_000_000_000n` (`tinybarsToWeibars`).
3. **HTS ERC-20 `approve()` Gas vs. Native `AccountAllowanceApproveTransaction`:**
   - Calling ERC-20 `SAUCE.approve(router, amount)` via Hedera EVM JSON-RPC hit `INSUFFICIENT_GAS` at `350,000` gas, requiring `900,000` gas or a native Hedera `AccountAllowanceApproveTransaction` ([`0.0.11694773@1796526773.332145441`](https://hashscan.io/testnet/transaction/0.0.11694773@1796526773.332145441)) before executing `DE_RISK_UNWIND` (`SAUCE -> WHBAR`, [`0x593c2a1a...`](https://hashscan.io/testnet/transaction/0x593c2a1ac7ecaaf41074ecd997eededc1d54b573a7b0d961526ae654ab3b8661)).
4. **Edge/Serverless Runtime Support for `@hiero-ledger/sdk`:**
   - `@hiero-ledger/sdk` relies on Node gRPC (`@grpc/grpc-js`), which cannot execute inside Cloudflare Workers / edge runtimes. An official lightweight HTTP/gRPC-Web client for HCS topic submission and `ScheduleSign` would unlock zero-backend edge agents on Hedera.

---

## Part 3: Official ENSv2 (`PermissionedResolver`, EAC & ENSIP-25/28/31) Developer Feedback

Built live on Sepolia ENSv2: [`clausecover.eth`](https://explorer.ens.domains/clausecover.eth), `UserRegistry` [`0x8F0D9915...`](https://sepolia.etherscan.io/address/0x8F0D9915e03777d290Be3651F29662A59B9911a8), and `PermissionedResolver` [`0x9D61a382...`](https://sepolia.etherscan.io/address/0x9D61a3823d9Bb315D3FC138D3447F7a2430F6BDD).

1. **`PermissionedResolver.decodeSetter` + `grantSetterRoles` + `hasRoles` Worked Cleanly:**
   - Delegating key-scoped `ROLE_SET_TEXT` solely for `agent.eac_heartbeat` and `agent.risk_loading` ([`0x5a130ab7...`](https://sepolia.etherscan.io/tx/0x5a130ab7beac71cc585e8b84612970baf2890883533d1f50971502558992551b)) let non-deployer wallet `labA` self-update its heartbeat ([`0x21cfbf23...`](https://sepolia.etherscan.io/tx/0x21cfbf23d926c1cf356568822c3f67725613cb034e191d5eabf8e3734396688d)) while reverting on `agent-endpoint[mcp]`. Publishing first-class `viem` helpers for `decodeSetter` / `grantSetterRoles` and ENSIP-24 `setData`/`data` would speed up agent onboarding significantly.
2. **ENSIP-28 EIP-712 / ERC-1271 + ENSIP-31 Binary Encoding Reference Vectors:**
   - Building fail-closed runtime verifiers for ENSIP-28 (`accounts-chains`, `accounts[chainId]`, `accounts[chainId][addr]`) and ENSIP-31 ERC-7930 payment rails required careful hand-encoding of 32-byte padded addresses and minimal big-endian `chainReference` lengths. An official `@ensdomains/ensip-agent-codecs` test-vector package would prevent subtle interoperability bugs across agent wallets.
3. **Sepolia ENSv2 Explorer Indexing Transparency:**
   - `UniversalResolver` (`0xeEeEEEeE...`) resolved all root, subname, and `data()` records immediately upon confirmation, while `explorer.ens.domains` occasionally lagged custom `PermissionedResolver` `data()` keys. Showing raw ENSIP-24 `data()` records in the ENSv2 explorer UI would make ENSIP-28/31 debugging instant for builders.
