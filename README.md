# ClauseCover

![ClauseCover Cover](docs/media/cover.jpg)

**A Two-Sided Plain-English Parametric DeFi Protection Market.**

🌐 **Live 24/7 Public HTTPS Desk (Zero Wallet Required):** https://clausecover.tedinroc-alpha-node.workers.dev  
🎨 **Interface Design System:** Crafted with **Google Stitch** ([`DESIGN.md`](DESIGN.md), Swiss Actuarial Paper & Ink — `Geist` + `JetBrains Mono`, warm archival paper `#FBF9F4`, Lloyd's Forest Emerald `#004331`, hairline `1px` architectural grids, zero dark-mode neon gradients).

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
  - Live Proof #1 (2-of-3 Nested Schedule Payout — `+0.5 HBAR` natively paid by Hedera Consensus): Schedule [`0.0.11732337`](https://hashscan.io/testnet/schedule/0.0.11732337) · Trigger Account [`0.0.11732332`](https://hashscan.io/testnet/account/0.0.11732332)
  - Live Proof #2 (HIP-1215 `0x16b` Auto-Expiry Schedule + Fallback Refund): Schedule [`0.0.11732347`](https://hashscan.io/testnet/schedule/0.0.11732347) · Expiry Settlement Tx [`0xdea37de3…`](https://hashscan.io/testnet/transaction/0xdea37de316911cfb5c05fb102cf91ec599f770606c63d63f1d44ee138816f10b)
  - Live Proof #3 (Pre-Registered Weekend Flagship — Live Ampleforth DAO Dissolution Vote closing Sat Dec 5, 2026): Schedule [`0.0.11732410`](https://hashscan.io/testnet/schedule/0.0.11732410) · Bind Tx [`0xcd04b25d…`](https://hashscan.io/testnet/transaction/0xcd04b25d1a067caf8c731f99d6a28470bbfde8dae0822b6a24831c914504b20b) · HCS Pre-Reg Seq `#6`
- **Ethereum Sepolia (`chainId 11155111` — Official Uniswap v4):**
  - `ClauseCoverHook.sol` (`CREATE2` flag mask `0x2080`: `BEFORE_INITIALIZE | BEFORE_SWAP`): [`0x100296557f2531Ef1b49bE75755C367326D56080`](https://sepolia.etherscan.io/address/0x100296557f2531Ef1b49bE75755C367326D56080)
  - Official Uniswap v4 `PoolManager`: `0xE03A1074c86CFeDd5C142C4F04F1a1536e203543`
  - Initialized Dynamic-Fee `USDC / WETH` Pool (`0x800000`): [`0x5185ec56…`](https://sepolia.etherscan.io/tx/0x5185ec56c5b294119272b1ede3d9fbe58b8619c9db3a3f865e558b18357820fb)
  - Live 2-of-3 EIP-712 Lab Quorum Fee Surge (`0.05% -> 0.30%`): [`0x6df5b995…`](https://sepolia.etherscan.io/tx/0x6df5b995f756b926e7bb7f6115d81587cc46a1dc05338667d4a2feb960fab0c6)
  - Uniswap v4 technical feedback: [`FEEDBACK.md`](FEEDBACK.md)
- **Ethereum ENS (`clausecover.eth`):**
  - Live Policy Root & ENSIP-25/26 resolver: [`packages/ens/index.mjs`](packages/ens/index.mjs) · Atomic Mainnet Commit-Reveal registrar: [`scripts/register-mainnet-ens.mjs`](scripts/register-mainnet-ens.mjs)

### Live UI Walkthrough Screenshots (Google Stitch — Swiss Actuarial Paper & Ink)
| Underwriting Market Desk (3-Lab RFQ) | Adversarial Claims Tribunal (Prompt Injection Blocked) |
| :---: | :---: |
| ![Market Desk](docs/media/01-market-desk-rfq.png) | ![Tribunal](docs/media/02-tribunal-injection-blocked.png) |
| **Uniswap v4 LP Shield & Hedera Proofs** | **ENS Policy Root & Live HCS Trail** |
| ![v4 Proofs](docs/media/03-v4-shield-and-proofs.png) | ![ENS HCS](docs/media/04-ens-and-hcs-audit.png) |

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

# 3. Run the 10-check live end-to-end verification suite
npm run verify:e2e
```

See [`PLAN.md`](PLAN.md), [`FEEDBACK.md`](FEEDBACK.md), and [`AI_DISCLOSURE.md`](AI_DISCLOSURE.md) for architecture provenance and disclosures.
