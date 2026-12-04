# ClauseCover — Engineering & Architecture Plan

> Built from scratch for **ETHGlobal Agentic Markets 2026** (Dec 3–6, 2026).
> Target Tracks: **Main Track Finalist (Top 7 Start-from-Scratch)** + **Hedera Smartest DeFi Agent ($7k)** + **ENS ($5k, Mainnet + ENSv2)** + **Uniswap Foundation ($3k, v4 Dynamic-Fee Hook)**.

## 1. Core Thesis
**Two-Sided Plain-English Parametric DeFi Protection Market.**
- Long-tail DeFi, DAO governance, protocol exploit, and stablecoin depeg risks cannot be hedged reliably with AMM stop-losses (liquidity vanishes during crashes) and are not listed on curated prediction markets like Polymarket.
- `ClauseCover` turns arbitrary verifiable plain-English risk clauses into an instant two-sided on-chain market:
  1. **Tamper-Proof Clause Root (Mainnet ENS + ENSv2):** Policyholders anchor canonical clause text, source allowlist, and `policyHash` on **Ethereum Mainnet ENS (`clausecover.eth`)** and **Sepolia ENSv2** (ENSIP-25/26).
  2. **Competing Multi-Lab AI Underwriter Desk:** Three economically distinct AI underwriting agents from three separate frontier labs (`actuary` = Anthropic Claude Haiku 5.5, `quant` = OpenAI GPT-5.6 Luna, `contrarian` = DeepSeek V4.1 Flash) read the immutable ENS clause plus live on-chain/governance data (e.g., Snapshot DAO vote tallies, DeFiLlama, Polymarket) and compete with binding premium quotes.
  3. **Cryptographically Locked Hedera Settlement (`PolicyVault.sol`):**
     - Winning Underwriter locks 100% payout collateral into `PolicyVault.sol` on Hedera Testnet.
     - **Every bound policy provisions a dedicated Hedera `triggerAccount`** with nested key `KeyList(2-of-2: [Underwriter, ThresholdKey(2-of-3: [LabA, LabB, LabC])])`.
     - Underwriter pre-signs `ScheduleCreate(ContractExecute(PolicyVault.executePayout(policyId)))` — **even if all 3 AI labs collude, they cannot invent an unauthorized transaction or redirect funds.**
     - Simultaneously, **`PolicyVault.sol` calls Hedera HIP-1215 (`0x16b` `scheduleCall`)** to self-schedule `expirePolicy(policyId)` at `T_expiry` with **zero off-chain keepers**.
  4. **Isolated 2-of-3 Frontier-Lab Claims Tribunal (HCS + Deterministic Quote Gate):**
     - Each lab independently fetches allowlisted primary sources, extracts verbatim substring quotes (verified deterministically in code with anti-prompt-injection rejection), posts signed evidence hashes to **Hedera HCS**, calls `PolicyVault.recordLabAttestation()`, and submits `ScheduleSignTransaction` ONLY on full clause match.
     - 1 compromised or prompt-injected model (`1/3`) is natively rejected by Hedera consensus; 2-of-3 agreement atomically unlocks instant payout to the policyholder.
  5. **Uniswap v4 Event-Risk LP Shield (`ClauseCoverHook.sol` on Sepolia):**
     - One event-risk engine protects **both** sides of DeFi: when `ClauseCover`'s 2-of-3 tribunal attests `ALERT / TRIGGERED` for a pool's covered risk clause, `ClauseCoverHook` dynamically surges `beforeSwap` fees (`0.05% -> 1.50%`) to shield Uniswap v4 LPs from black-swan toxic flow (LVR).

## 2. Milestones & Incremental Commit Plan
1. `docs`: Repo scaffold, `.gitignore`, `.env.example`, `PLAN.md`.
2. `contracts (Hedera)`: `PolicyVault.sol` + `IHederaScheduleService.sol` + full Foundry unit/security/HIP-1215 tests.
3. `contracts (Uniswap v4)`: `ClauseCoverHook.sol` + CREATE2 deployment script + Foundry dynamic-fee & attestation tests.
4. `packages/hedera`: Nested `KeyList`/`ThresholdKey` account provisioning, `ScheduleCreate`/`ScheduleSign`, HCS topic & Mirror Node verifier, ERC-8004 registration, live Hedera Testnet deployment & proof transactions.
5. `packages/agents`: Multi-lab OpenCode Go client (Anthropic/OpenAI/DeepSeek/GLM), 3 competing Underwriter Agents, 3 isolated Claims Tribunal Verifiers with deterministic quote & anti-injection guard, live Snapshot GraphQL & Polymarket feeds.
6. `packages/ens`: Mainnet `clausecover.eth` resolver + commit-reveal registration script + Sepolia ENSv2 subname & ENSIP-25/26 publisher.
7. `packages/app`: Judge-ready zero-wallet interactive web desk (Live Market Desk, Custom Clause RFQ, Live Adversarial Claims Tribunal, HIP-1215 Countdown, Uniswap v4 LP Shield Simulator, HashScan/ENS/Etherscan Inspector) deployed to public HTTPS.
8. `verification`: Live E2E proof run (including real Dec 5 Snapshot DAO vote flagship policy), visual QA, `README.md` (with Lean Canvas), `FEEDBACK.md`, `AI_DISCLOSURE.md` (`@tedinroc` only), and submission readiness audit.
