# ClauseCover

![ClauseCover Cover](docs/media/cover.jpg)

**A Two-Sided Plain-English Parametric DeFi Protection Market.**

> Write any verifiable plain-English DeFi risk → 3 competing AI desks pull their parameters from ENSv2 and price it live with locked Hedera collateral → 2-of-3 verbatim-cited labs settle claims & auto-surge directional Uniswap v4 LP fees.

- **Live 24/7 Public HTTPS Desk (Zero Wallet Required):** https://clausecover.pages.dev
- **Design System:** Google Stitch *Swiss Actuarial Paper & Ink* ([`DESIGN.md`](DESIGN.md) — `Geist` + `Noto Sans TC/JP` + `JetBrains Mono`, warm archival paper `#FBF9F4`, WCAG AA contrast, **4-language i18n (`EN` / `繁中` / `日本語` / `ES`)**, 3-step guided UX, and full 4-breakpoint responsive adaptation).
- Built from scratch by `@tedinroc` for **ETHGlobal Agentic Markets 2026** (Dec 3–6, 2026).

---

## System Architecture

```mermaid
sequenceDiagram
    actor Buyer as Policyholder / DeFi Agent
    participant ENS as Ethereum Sepolia ENSv2 (clausecover.eth + ENSIP-25)
    participant UW as 3 Competing AI Underwriters (Anthropic / OpenAI / DeepSeek)
    participant Vault as Hedera PolicyVaultV2 (0.0.11742244) + HCS (0.0.11732235)
    participant Trib as 2-of-3 Isolated Frontier-Lab Claims Tribunal
    participant V4 as Sepolia Uniswap v4 ClauseCoverHook v2 (0x36B2...2080)

    Buyer->>ENS: 1. Resolve desk risk_loading & anchor canonical clauseHash (policy-N.clausecover.eth)
    Buyer->>UW: 2. Request live 3-lab RFQ (Snapshot + Hedera SaucerSwap V2 telemetry)
    UW->>Buyer: 3. Return Zod-validated quotes or decline ambiguous / >85% adverse selection
    Buyer->>Vault: 4. Bind lowest valid bid (locks 100% payout collateral + HIP-1215 expiry + mints ENSv2 subname)
    alt Verified Primary Source Match (Live HTTPS Fetch or Sandbox, 2-of-3 Verbatim Consensus)
        Trib->>Vault: 5a. Publish HCS rationale + 2-of-3 lab attestations + Nested KeyList payout
        Trib->>V4: 5b. Same 2 signing labs auto-relay EIP-712 v2 alert -> Toxic 1.50% / Restore 0.05% (24h TTL)
    else Prompt Injection / Zero-Width Smuggling / Untrusted Domain / Unclosed Vote
        Trib->>Vault: 6. Deterministic code gates + single-lab veto block payout (0/3 signatures)
    else Expiry Reached Without Trigger
        Vault-->>UW: 7. HIP-1215 (0x16b) / permissionless expiry refunds 100% collateral to underwriter
    end
```

---

## Hardened Security & Engineering Invariants (Verified via 19/19 Foundry + Fuzz Tests)

1. **Deterministic AI Security Gates (`packages/core/index.mjs`, `packages/agents/tribunal.mjs`):**
   - Fail-closed HTTPS domain allowlist (rejects empty allowlists, non-`https:`, embedded `user:pass@`, trailing dots).
   - Unicode `NFKC` normalization + zero-width/bidi character stripping + leetspeak folding + multi-language injection patterns + per-request cryptographic nonce delimiters (`<untrusted_source_<hex>>`) preventing XML tag breakout.
   - Fail-closed single-lab injection veto (1 lab detecting injection blocks quorum even if 2 labs disagree) + character-exact verbatim substring gate + `zod` schema validation preventing `NaN` quotes.
   - Live server-side HTTPS primary-source fetching (`fetchMode: "live"`) with TLS SHA-256 provenance alongside an explicitly fenced adversarial red-team sandbox.
2. **Uniswap v4 Directional LVR Shield & Hardened Router (`ClauseCoverHook.sol` v2 + `ClauseCoverV4Router.sol` v2):**
   - **Directional Asymmetric LVR:** Penalizes toxic dump direction (`zeroForOne == toxicZeroForOne`) up to `1.50%` while keeping peg-restoring counter-flow at `0.05%` so stabilizing arbitrageurs heal the pool.
   - **Zero-SSTORE `beforeSwap` Hot Path:** Reads 1 packed storage slot (~`29,838` avg gas, **0 SSTOREs** proven via Foundry `vm.record()`).
   - **Automatic 24h TTL Decay** (`surgeExpiresAt`), one-time immutable `bindPoolClause`, monotonic `hcsSequence`, and fork-safe `DOMAIN_SEPARATOR()`.
   - **Caller-Scoped Router LP Positions:** `ClauseCoverV4Router v2` namespaces every LP `salt` via `keccak256(abi.encode(msg.sender, userSalt))`, splits `addLiquidity`/`removeLiquidity`, and enforces `deadline` + `minAmountOut` slippage bounds.
3. **Hedera EVM Engineering Discoveries & Hardened `PolicyVaultV2.sol`:**
   - Live on Hedera Testnet at [`0.0.11742244`](https://hashscan.io/testnet/contract/0.0.11742244): [`contracts/src/PolicyVaultV2.sol`](contracts/src/PolicyVaultV2.sol) (9/9 Foundry tests) incorporates our live HIP-1215 `T-1s` engineering discovery (`+3s` buffer above a disjoint settlement grace window), proving **100% pure keeperless HIP-1215 (`0x16b`) self-execution (`0.0.11743003`, `triggeredByHssSelfCall = true`, 0 fallback tx)**, removing the v1 `scheduleExecutor` backdoor in favor of cryptographic EIP-712 `UnderwriterPayoutPreAuth`, isolating the `5 HBAR` HIP-1215 gas tank from locked collateral (`availableGasTank()`), snapshotting immutable per-policy `policyLabs` keyed by `address`, allowing `NOT_TRIGGERED → TRIGGERED` upgrades, and using DoS-immune pull-fallback settlement (`claimableBalances`).

---

## Live On-Chain Deployments & Verifiable Proofs

### 1. Hedera Testnet (`chainId 296` · [`deployments/hedera-testnet.json`](deployments/hedera-testnet.json))
- **`PolicyVaultV2.sol` (Zero-Backdoor + Isolated Gas Tank + Pure HIP-1215):** [`0.0.11742244`](https://hashscan.io/testnet/contract/0.0.11742244) (`0x0000000000000000000000000000000000b32c24`) · Legacy v1 archive `0.0.11732331`
- HCS Audit Ledger: [`0.0.11732235`](https://hashscan.io/testnet/topic/0.0.11732235)
- Canonical **ERC-8004 Identity Registry** (`0x8004A818BFB912233c491871b3d84c89A494BD9e`) + valid EIP-8004 JSON at `/api/agents/{actuary,quant,contrarian}/registration.json`:
  - **Actuary Vault (`#267`)** [`0x731b8d54…`](https://hashscan.io/testnet/transaction/0x731b8d54ddf22d325c129669c64d815f414ab3191a5bc18021be933f53566a96) · **QuantDesk Pricer (`#268`)** [`0x58cda584…`](https://hashscan.io/testnet/transaction/0x58cda5841c931b7339ca8dc792fab34dec6f141f88d47a97e8ec4bc465efdfc9) · **EventDesk Contrarian (`#269`)** [`0x9b3416cd…`](https://hashscan.io/testnet/transaction/0x9b3416cdbd5d8f0a2f5db12ef53c2fb0ef8f782ab92a9f697348313d156c0ef3)
- **Live SaucerSwap V2 Swap + Telemetry (`0.0.1414040`):**
  - **Proof #4 (`REAL Treasury Hedge Swap`):** Swapped **`0.10 HBAR → +4.9111 SAUCE`** via SwapRouter `0.0.1414040` (`exactInput`) · Tx [`0x8c6607f2…`](https://hashscan.io/testnet/transaction/0x8c6607f2e119cbd6e6a6189d532ef3d66e625b7720258678fef56c66278e066f) · HCS Seq `#13`
  - Live Pool Feeds: USDC/DAI [`0.0.2661063`](https://hashscan.io/testnet/contract/0.0.2661063) & WHBAR/SAUCE [`0.0.2661057`](https://hashscan.io/testnet/contract/0.0.2661057)
- **Proof #1 (`ZERO-BACKDOOR PAID_OUT`, Policy #4, `+0.20 HBAR` via nested `KeyList` `triggerAccount` ONLY):** Schedule [`0.0.11743025`](https://hashscan.io/testnet/schedule/0.0.11743025) · Trigger [`0.0.11743020`](https://hashscan.io/testnet/account/0.0.11743020) · Executed `1796462340.268985105`
- **Proof #2 (`PURE HIP-1215 EXPIRED_REFUNDED`, Policy #2 — `triggeredByHssSelfCall = true`, ZERO fallback tx!):** Schedule [`0.0.11743003`](https://hashscan.io/testnet/schedule/0.0.11743003) · Executed natively by Hedera consensus at `1796462277.060323208`
- **Proof #3 (`ACTIVE` Pre-Registered Flagship — Ampleforth DAO vote closing Sun Dec 6, 2026 15:58 UTC):** Policy #3 · Schedule [`0.0.11743019`](https://hashscan.io/testnet/schedule/0.0.11743019) · Trigger [`0.0.11743017`](https://hashscan.io/testnet/account/0.0.11743017) · HCS Seq `#10`

### 2. Ethereum Sepolia Official Uniswap v4 (`chainId 11155111` · [`deployments/sepolia-v4.json`](deployments/sepolia-v4.json))
- **`ClauseCoverHook v2`** (`CREATE2` mask `0x2080`, directional LVR + 24h TTL + 0-SSTORE `beforeSwap`): [`0x36B21ad1393A75F19A4894830DAA0366014F2080`](https://sepolia.etherscan.io/address/0x36B21ad1393A75F19A4894830DAA0366014F2080)
  - Core Hook Code: [`beforeInitialize`](contracts/src/ClauseCoverHook.sol#L250-L260) · [`beforeSwap` (0 SSTORE, 29.8k avg gas)](contracts/src/ClauseCoverHook.sol#L265-L291) · [`updatePoolRiskWithQuorum` (2-of-3 EIP-712 + 24h TTL)](contracts/src/ClauseCoverHook.sol#L294-L354)
- **`ClauseCoverV4Router v2`** (caller-scoped LP salt + deadline + slippage): [`0xb9fd33b2a1059dc5dfaca23916193a007e85df50`](https://sepolia.etherscan.io/address/0xb9fd33b2a1059dc5dfaca23916193a007e85df50)
  - Core Router Code: [`addLiquidity`](contracts/src/ClauseCoverV4Router.sol#L79-L96) · [`removeLiquidity`](contracts/src/ClauseCoverV4Router.sol#L98-L115) · [`swap`](contracts/src/ClauseCoverV4Router.sol#L117-L134) · [`unlockCallback`](contracts/src/ClauseCoverV4Router.sol#L136-L177)
- Official `PoolManager`: `0xE03A1074c86CFeDd5C142C4F04F1a1536e203543` · Pool ID: `0xfabbb151…f49bae`
- **4 Live Directional `beforeSwap` Proofs (Exact Decoded `PoolManager.Swap` Receipts; sequential deltas reflect both concentrated-liquidity price impact and the 30× LP fee surge `fee = 500 → 15000`):**
  - Add Liquidity (`10,000e18`): [`0x8c80890a…`](https://sepolia.etherscan.io/tx/0x8c80890a2147020b5d6f95b736317a84fc4a665dc7495cccea504ed578ee34f5)
  - Swap #1 (`CALM · 0.05% · zeroForOne=true`): `-100 → +98.9609` · [`0x9d4dd3ed…`](https://sepolia.etherscan.io/tx/0x9d4dd3edad9d8d8a89a0417fc40a02e27e6cd2dafa7e06070875bfd1c3d5b93e)
  - 2-of-3 EIP-712 v2 Surge (`CALM → TRIGGERED`): [`0x0d84bb92…`](https://sepolia.etherscan.io/tx/0x0d84bb92da9bfe524d00cfa76df02bbcf6a00617a00225029fd2624c5c3c213d)
  - Swap #2 (`TRIGGERED · Toxic Dump 1.50% · zeroForOne=true`): `-100 → +95.6275` (**30× LVR Surge**, `163,138 gas`) · [`0xe9626219…`](https://sepolia.etherscan.io/tx/0xe96262197db677cc93026cf0be9eb86feb99dd7088573b1c0ffbf921bafa2947)
  - Swap #3 (`TRIGGERED · Peg-Restoring Counter-Flow 0.05% · zeroForOne=false`): `-100 → +102.9074` (**Asymmetric LVR Shield**) · [`0xf949954a…`](https://sepolia.etherscan.io/tx/0xf949954a97407ad2dd0fd9059899408ae6a824cdd57313f183243f30ac3d647a)
  - Swap #4 (`ELEVATED · Toxic Dump 0.30% · zeroForOne=true`): `-100 → +96.8652` (`163,151 gas`) · [`0x947e3fbd…`](https://sepolia.etherscan.io/tx/0x947e3fbd07bf0f2065501a2569798c0e2cb1ed8d41d7b2d4850062b9dda8982e)
- Empirical Gas & Developer Feedback: [`FEEDBACK.md`](FEEDBACK.md)

### 3. Ethereum Sepolia Official ENSv2 + ENSIP-25 (`clausecover.eth` · [`deployments/sepolia-ens.json`](deployments/sepolia-ens.json))
- Root registered live on Official ENSv2 `ETHRegistrar`: [`explorer.ens.domains/clausecover.eth`](https://explorer.ens.domains/clausecover.eth) (`tx 0x4e25ff5d…`; *switch wallet to Sepolia on explorer or inspect zero-wallet live in Tab 04*)
- Dedicated ENSv2 `UserRegistry` (`0x8F0D9915e03777d290Be3651F29662A59B9911a8`) + `PermissionedResolver` (`0x9D61a3823d9Bb315D3FC138D3447F7a2430F6BDD`) resolved via Multicall3 `UniversalResolver` (`0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe`)
- **Bidirectional ERC-7930 ENSIP-25 ↔ ERC-8004 Loop (`tx 0xc0fe191e…`):**
  - On-chain Sepolia ENSv2 stores spec-exact ERC-7930 hex `agent-registration[0x00010000020128148004a818bfb912233c491871b3d84c89a494bd9e][267/268/269] = "1"`, numeric load-bearing `agent.risk_loading` (`1.45` / `1.18` / `1.08`), and 3 distinct EVM addresses for `actuary/quant/contrarian.clausecover.eth`.
  - On-chain Hedera ERC-8004 `tokenURI(267/268/269)` points directly to `/api/agents/{actuary,quant,contrarian}/registration.json`, which declares `{ name: "ENS", endpoint: "<desk>.clausecover.eth", version: "v1" }` — closing the full ENSIP-25 bidirectional verification loop!
- **Live Policy Subname Minting & Tab 02 Hydration:** [`policy-3.clausecover.eth`](https://explorer.ens.domains/policy-3.clausecover.eth) (`register 0x5692f79a…`, `v2 sync 0x50ef4981…`) live on-chain with exact canonical `policy.hash` matching `ClauseCoverHook v2`; binding sandbox policies mints `policy-<id>.clausecover.eth` dynamically and Tab 02 resolves `policy-<id>.clausecover.eth` live to hydrate clauses & allowlists.
- Mainnet atomic registrar ready: [`scripts/register-mainnet-ens.mjs`](scripts/register-mainnet-ens.mjs) (*ENSv2 is currently live only on Sepolia; Mainnet script registers ENSv1 fallback*).

---

## Business Model, Hedera Economics & Settlement Rails
- **Unit Economics (`PROTOCOL_FEE_BPS = 50` / `0.50%` Origination Fee):** Each full Hedera policy lifecycle (nested `KeyList` `AccountCreate`, `bindPolicy` + `0x16b` HIP-1215 auto-expiry schedule, HCS attestations, and `ScheduleSign` payout) settles for fixed-USD Hedera fees (~`< $0.003` / `~0.04 HBAR` total), delivering `>99%` gross margin on institutional `$10k+` DeFi protection policies — economically impossible on L1 Ethereum gas while scaling linearly with agentic RFQ / policy / SaucerSwap re-hedge TPS on Hedera.
- **Execution Architecture:** Local Node mode (`npm start` → `packages/app/server.mjs`) executes full Path A native Hedera `AccountCreate` nested `KeyList` + `ScheduleCreate` + HCS logging; our 24/7 zero-wallet Cloudflare Pages edge demo (`https://clausecover.pages.dev`) settles sandbox policies (`#5+`) via Path B `PolicyVaultV2.executePayoutWithUnderwriterSig` (EIP-712 `UnderwriterPayoutPreAuth`, verified `DIGEST_MATCH=true` on Hedera `chainId 296`).

### Live UI Walkthrough Screenshots (Google Stitch — 4 Languages · Mobile-First)
| Underwriting Market Desk (3-Lab RFQ) | Adversarial Claims Tribunal (Prompt Injection Blocked) |
| :---: | :---: |
| ![Market Desk](docs/media/01-market-desk-rfq.png) | ![Tribunal](docs/media/02-tribunal-injection-blocked.png) |
| **Directional Uniswap v4 Shield & Hedera Proofs** | **Interactive ENSv2 Resolver & Live HCS Trail** |
| ![v4 Proofs](docs/media/03-v4-shield-and-proofs.png) | ![ENS HCS](docs/media/04-ens-and-hcs-audit.png) |
| **Responsive Mobile Desk (`390px`)** | **Traditional Chinese (`繁中`) Localization** |
| ![Mobile Responsive](docs/media/05-mobile-responsive.png) | ![Traditional Chinese](docs/media/06-multilang-zh-tw.png) |

---

## Quick Start & Verification

```bash
# 1. Install dependencies (works out-of-the-box — contract ABIs are tracked in packages/core/abis.mjs)
npm install

# 2. Run all 19 hardened Foundry unit & fuzz tests (PolicyVaultV2 + ClauseCoverHook v2 + ClauseCoverV4Router v2)
npm run test:contracts

# 3. Copy .env.example -> .env and start the local full-stack desk (http://localhost:4030)
npm start

# 4. Run the full live end-to-end & red-team security verification suite (requires OPENCODE_GO_API_KEY in .env)
npm run verify:e2e
```

Licensed under [MIT](LICENSE). See [`PLAN.md`](PLAN.md), [`FEEDBACK.md`](FEEDBACK.md), [`DESIGN.md`](DESIGN.md), and [`AI_DISCLOSURE.md`](AI_DISCLOSURE.md).
