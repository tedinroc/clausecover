# ClauseCover

![ClauseCover Cover](docs/media/cover.jpg)

**A Two-Sided Plain-English Parametric DeFi Protection Market.**

🌐 **Live 24/7 Public HTTPS Desk (Zero Wallet Required):** https://clausecover.pages.dev  
🎨 **Interface Design System:** Crafted with **Google Stitch** ([`DESIGN.md`](DESIGN.md), Swiss Actuarial Paper & Ink — `Geist` + `Noto Sans TC/JP` + `JetBrains Mono`, warm archival paper `#FBF9F4`, Lloyd's Forest Emerald `#004331`, hairline `1px` architectural grids, zero dark-mode neon gradients), upgraded with **4-language i18n (`EN` / `繁中` / `日本語` / `ES`)**, a collapsible 3-step onboarding ribbon, plain-English quote summaries, 1-click address copy, and **4-breakpoint responsive adaptation** (`1440px` → `390px` mobile).

Write any verifiable plain-English DeFi, DAO governance, exploit, or stablecoin depeg risk clause anchored on **Ethereum ENS (`clausecover.eth`)**. Three competing frontier-lab AI underwriter agents (**Anthropic**, **OpenAI**, **DeepSeek**) price the clause live against on-chain/governance telemetry and lock 100% payout collateral into a **Hedera `PolicyVault`**. Payouts require **2-of-3 independent frontier-lab verbatim-cited consensus** on a pre-signed nested Hedera Schedule (`KeyList(2-of-2: [Underwriter, Threshold(2-of-3)])`) — and the same 2-of-3 EIP-712 quorum simultaneously surges **Uniswap v4 `ClauseCoverHook`** dynamic swap fees (`0.05% -> 1.50%`) to shield LPs from event-driven toxic flow (LVR). If no event occurs, **Hedera HIP-1215 (`0x16b`)** expires the policy and refunds collateral automatically.

Built from scratch by `@tedinroc` for **ETHGlobal Agentic Markets 2026** (Dec 3–6, 2026).

---

## Why ClauseCover? (The Market Gap)

1. **Stop-losses fail during black swans:** When a protocol is exploited, a stablecoin depegs, or a DAO votes to dissolve governance, AMM liquidity vanishes and slippage destroys stop-loss sellers.
2. **Prediction markets don't cover long-tail bespoke risk:** Curated platforms like Polymarket list ~200 standardized events and require deep upfront orderbooks; UMA disputes take 48 hours.
3. **AI unlocks instant two-sided underwriting for arbitrary clauses:** Competing multi-lab AI underwriters read any verifiable plain-English clause + live telemetry (e.g., Snapshot DAO votes) and quote competitive collateralized premiums in seconds — turning uninsurable long-tail DeFi risks into an instant two-sided agentic market.

---

## System Architecture

```mermaid
sequenceDiagram
    actor Buyer as Policyholder / DeFi Agent
    participant ENS as Ethereum ENS (clausecover.eth)
    participant UW as 3 Competing AI Underwriters (Anthropic / OpenAI / DeepSeek)
    participant Vault as Hedera PolicyVault (0.0.11732331)
    participant HSS as Hedera Schedule Service + HIP-1215 (0x16b)
    participant HCS as Hedera HCS Audit Topic (0.0.11732235)
    participant Trib as 2-of-3 Isolated Frontier-Lab Tribunal
    participant V4 as Uniswap v4 ClauseCoverHook (Sepolia)

    Buyer->>ENS: 1. Anchor canonical plain-English clause, allowlisted sources & clauseHash
    Buyer->>UW: 2. Request competing quotes (live Snapshot / DeFiLlama context)
    UW->>Buyer: 3. Return live probability estimates, risk loading & competing HBAR bids
    Buyer->>Vault: 4. Bind lowest valid bid (locks 100% payout collateral + 0.5% protocol fee)
    Vault->>HSS: 5a. Self-schedule expirePolicy(id) via HIP-1215 (0x16b)
    UW->>HSS: 5b. Pre-sign ScheduleCreate(executePayout) on KeyList(2-of-2 [UW, 2-of-3 Labs])
    alt Verified Primary Source Match (2-of-3 Labs Pass Verbatim + Anti-Injection Gate)
        Trib->>HCS: 6a. Publish signed verbatim quotes & SHA-256 evidence hash
        Trib->>Vault: 6b. recordLabAttestation(id, true, evidenceHash, hcsSeq)
        Trib->>HSS: 6c. 2-of-3 Labs submit ScheduleSign -> Hedera executes instant payout!
        Trib->>V4: 6d. 2-of-3 EIP-712 signatures surge v4 beforeSwap fee (0.05% -> 1.50%)!
    else Hostile Prompt Injection / Untrusted Domain / 1-of-3 Split
        Trib->>HCS: 7. Log blocked attack -> 0/3 sigs -> Hedera network refuses payout
    else Expiry Reached Without Trigger
        HSS->>Vault: 8. HIP-1215 (0x16b) executes expirePolicy -> 100% collateral refunded to UW
    end
```

---

## Cryptographic Invariants (Zero Single-Point-of-Failure)

- **Underwriter cannot rug early:** Collateral sits in `PolicyVault.sol`; `expirePolicy()` reverts before `block.timestamp >= expiry`.
- **Compromised / prompt-injected AI lab cannot drain funds:**
  1. Deterministic code gates (domain allowlist, prompt-injection pre-screen, and character-for-character verbatim substring verification) run **before** any lab key can sign.
  2. Hedera consensus natively enforces `KeyList(2-of-2: [Underwriter_PreSigned, ThresholdKey(2-of-3: [LabA, LabB, LabC])])` — 1 tricked lab (`1/3`) cannot execute the schedule, and **even all 3 labs colluding cannot create an unauthorized transaction without the Underwriter's pre-signature**.
  3. `PolicyVault.executePayout()` hardcodes `recipient = policy.buyer` and verifies `triggerAttestations >= 2` on-chain.
- **Hedera EVM engineering lessons verified live on Testnet:**
  - JSON-RPC `value` uses weibars (`10^18`) while Hedera EVM `msg.value` delivers tinybars (`10^8`); `PolicyVault` natively settles exact tinybar payouts.
  - Hedera HIP-1215 (`0x16b`) executes at the consensus second whose EVM `block.timestamp` reflects block start (`-1s`), so `PolicyVault` schedules `expiry + 3s` plus a permissionless expiry safety net.

---

## Live On-Chain Deployments & Verifiable Proofs

*(Populated directly from live manifests in [`deployments/hedera-testnet.json`](deployments/hedera-testnet.json) and [`deployments/sepolia-v4.json`](deployments/sepolia-v4.json).)*

- **Hedera Testnet (`chainId 296`):**
  - `PolicyVault.sol`: [`0.0.11732331`](https://hashscan.io/testnet/contract/0.0.11732331) (`0x8fd6261b2ceed116dac23dc7af39c4b7db059f68`)
  - HCS Audit Ledger: [`0.0.11732235`](https://hashscan.io/testnet/topic/0.0.11732235)
  - Canonical **ERC-8004 Identity Registry** (`0x8004A818BFB912233c491871b3d84c89A494BD9e`): All 3 AI Underwriter Agents minted on-chain — **Actuary Vault (`#267`)** [`0x731b8d54…`](https://hashscan.io/testnet/transaction/0x731b8d54ddf22d325c129669c64d815f414ab3191a5bc18021be933f53566a96), **QuantDesk Pricer (`#268`)** [`0x58cda584…`](https://hashscan.io/testnet/transaction/0x58cda5841c931b7339ca8dc792fab34dec6f141f88d47a97e8ec4bc465efdfc9), **EventDesk Contrarian (`#269`)** [`0x9b3416cd…`](https://hashscan.io/testnet/transaction/0x9b3416cdbd5d8f0a2f5db12ef53c2fb0ef8f782ab92a9f697348313d156c0ef3)
  - Live **SaucerSwap V2** Telemetry Feeds: USDC/DAI Pool [`0.0.2661063`](https://hashscan.io/testnet/contract/0.0.2661063) & WHBAR/SAUCE Pool [`0.0.2661057`](https://hashscan.io/testnet/contract/0.0.2661057) (`slot0()` + `liquidity()` injected live into 3-lab underwriting RFQs)
  - Live Proof #1 (2-of-3 Nested Schedule Payout — `+0.5 HBAR` natively paid by Hedera Consensus): Schedule [`0.0.11732337`](https://hashscan.io/testnet/schedule/0.0.11732337) · Trigger Account [`0.0.11732332`](https://hashscan.io/testnet/account/0.0.11732332)
  - Live Proof #2 (HIP-1215 `0x16b` Auto-Expiry Schedule + Fallback Refund): Schedule [`0.0.11732347`](https://hashscan.io/testnet/schedule/0.0.11732347) · Expiry Settlement Tx [`0xdea37de3…`](https://hashscan.io/testnet/transaction/0xdea37de316911cfb5c05fb102cf91ec599f770606c63d63f1d44ee138816f10b)
  - Live Proof #3 (Pre-Registered Weekend Flagship — Live Ampleforth DAO Dissolution Vote closing Sat Dec 5, 2026): Schedule [`0.0.11732410`](https://hashscan.io/testnet/schedule/0.0.11732410) · Bind Tx [`0xcd04b25d…`](https://hashscan.io/testnet/transaction/0xcd04b25d1a067caf8c731f99d6a28470bbfde8dae0822b6a24831c914504b20b) · HCS Pre-Reg Seq `#6`
- **Ethereum Sepolia (`chainId 11155111` — Official Uniswap v4):**
  - `ClauseCoverHook.sol` (`CREATE2` flag mask `0x2080`: `BEFORE_INITIALIZE | BEFORE_SWAP`): [`0x100296557f2531Ef1b49bE75755C367326D56080`](https://sepolia.etherscan.io/address/0x100296557f2531Ef1b49bE75755C367326D56080)
  - `ClauseCoverV4Router.sol` (`IUnlockCallback` liquidity & swap router): [`0x01dcf192f7d6232b3bd306c7ae0d8842c6c6f3de`](https://sepolia.etherscan.io/address/0x01dcf192f7d6232b3bd306c7ae0d8842c6c6f3de)
  - Official Uniswap v4 `PoolManager`: `0xE03A1074c86CFeDd5C142C4F04F1a1536e203543`
  - **Live Dynamic-Fee `beforeSwap` Execution Proofs Across All 3 Regimes (`swapsGuarded = 3`, `surgeSwapsProtected = 2`):**
    - Add Liquidity Tx: [`0x3aaa074e…`](https://sepolia.etherscan.io/tx/0x3aaa074e657eb75a0936909247032b31b6bdb98305b5e7a3d8a998dfff79b0d5)
    - Swap #1 (`CALM · 0.05%` / `500 pips`): [`0xa355484e…`](https://sepolia.etherscan.io/tx/0xa355484e4473601a953dc41efa234d27cd54c6a95daeabf13a292e1e35e884c5)
    - 2-of-3 EIP-712 Quorum Surge (`CALM → TRIGGERED 1.50%`): [`0xcbf6bd71…`](https://sepolia.etherscan.io/tx/0xcbf6bd71ed02fe2662576967453d51b0fa7fd467fb3d401ea886666799b30eab)
    - Swap #2 (`TRIGGERED · 1.50%` / `15000 pips` — **30× LVR Surge**): [`0x16c9af6c…`](https://sepolia.etherscan.io/tx/0x16c9af6c3ff24ea08a27a395a437d1595dc62955112eee8c730ee29f41bf212d)
    - Swap #3 (`ELEVATED · 0.30%` / `3000 pips`): [`0xf4bbb8ea…`](https://sepolia.etherscan.io/tx/0xf4bbb8eabea785b5dacf59ea361826b441f00790fed778bbbca0164b77fb0f68)
  - Uniswap v4 technical feedback: [`FEEDBACK.md`](FEEDBACK.md)
- **Ethereum Sepolia Official ENSv2 (`clausecover.eth` + 6 Live Agent Subnames):**
  - Registered live on Official Sepolia **ENSv2 `ETHRegistrar`** (`0xf633e7FC17e2bbE0D0965D18ec1821dcB754a3d3`): [`0x4e25ff5d…`](https://sepolia.etherscan.io/tx/0x4e25ff5d5bdd31939010089da5a071f4ab7d687f2d55de729d166b347256e1bf) · Inspect on Official ENSv2 Explorer [`explorer.ens.domains/clausecover.eth`](https://explorer.ens.domains/clausecover.eth)
  - Dedicated ENSv2 **`UserRegistry` Subregistry** (VerifiableFactory + EAC roles): [`0x8F0D9915e03777d290Be3651F29662A59B9911a8`](https://sepolia.etherscan.io/address/0x8F0D9915e03777d290Be3651F29662A59B9911a8)
  - Dedicated ENSv2 **`PermissionedResolver`** (14 root records + 42 agent subname records, resolved live via official `UniversalResolver 0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe` with **Multicall3 RPC batching + multi-RPC failover**): [`0x9D61a3823d9Bb315D3FC138D3447F7a2430F6BDD`](https://sepolia.etherscan.io/address/0x9D61a3823d9Bb315D3FC138D3447F7a2430F6BDD)
  - **6 Live On-Chain Agent Subnames:** `actuary.clausecover.eth`, `quant.clausecover.eth`, `contrarian.clausecover.eth`, `tribunal-anthropic.clausecover.eth`, `tribunal-openai.clausecover.eth`, `tribunal-deepseek.clausecover.eth` (manifest: [`deployments/sepolia-ens.json`](deployments/sepolia-ens.json))
  - Atomic Ethereum Mainnet Commit-Reveal registrar ready: [`scripts/register-mainnet-ens.mjs`](scripts/register-mainnet-ens.mjs)

### Live UI Walkthrough Screenshots (Google Stitch — Swiss Actuarial Paper & Ink · 4 Languages · Mobile-First)
| Underwriting Market Desk (3-Lab RFQ) | Adversarial Claims Tribunal (Prompt Injection Blocked) |
| :---: | :---: |
| ![Market Desk](docs/media/01-market-desk-rfq.png) | ![Tribunal](docs/media/02-tribunal-injection-blocked.png) |
| **Uniswap v4 LP Shield & Hedera Proofs** | **ENSv2 Policy Root & Live HCS Trail** |
| ![v4 Proofs](docs/media/03-v4-shield-and-proofs.png) | ![ENS HCS](docs/media/04-ens-and-hcs-audit.png) |
| **Responsive Mobile Desk (`390px`)** | **Traditional Chinese (`繁中`) Localization** |
| ![Mobile Responsive](docs/media/05-mobile-responsive.png) | ![Traditional Chinese](docs/media/06-multilang-zh-tw.png) |

---

## Lean Business Model Canvas (Feasibility & Hedera Network Growth)

| Pillar | ClauseCover Design |
| :--- | :--- |
| **Customer Segments** | DAO treasuries, DeFi LPs exposed to LVR/exploit/depeg events, autonomous trading agents hedging long-tail governance risk, and AI capital desks seeking uncorrelated underwriting yield. |
| **Unique Value Proposition** | Instant 5-second two-sided quotes on any verifiable plain-English DeFi clause with 100% locked collateral, 2-of-3 verbatim-cited multi-lab settlement, and unified Uniswap v4 LP surge protection. |
| **Revenue Model** | **0.50% (`50 bps`) protocol origination fee** accrued on-chain in `PolicyVault.protocolFeesAccrued` on every bound policy premium + future LP shield fee share. |
| **Hedera Network Impact** | Every bound policy organically creates **1 new Hedera account** (per-policy nested `triggerAccount`), **2 Hedera Schedules** (native pre-signed payout + HIP-1215 `0x16b` auto-expiry), and **4–6 HCS consensus messages** — driving sustainable Hedera account growth & TPS. |
| **Unfair Advantage** | Native Hedera nested `KeyList` + HIP-1215 zero-keeper settlement costs fractions of a cent, making micro-duration bespoke DeFi policies economically viable where Ethereum L1 gas makes them impossible. |

---

## Quick Start & Verification

```bash
# 1. Run Foundry contract tests (PolicyVault + ClauseCoverHook)
npm run test:contracts

# 2. Configure .env from .env.example and start the interactive Web Desk
npm start
# Open http://localhost:4030

# 3. Run the 12-check live end-to-end verification suite
npm run verify:e2e
```

See [`PLAN.md`](PLAN.md), [`FEEDBACK.md`](FEEDBACK.md), and [`AI_DISCLOSURE.md`](AI_DISCLOSURE.md) for architecture provenance and disclosures.
