# ClauseCover — Architecture & Implementation Plan

## Core Thesis
**ClauseCover** is a two-sided plain-English parametric DeFi protection market built for **ETHGlobal Agentic Markets 2026**.
1. **Policy Root & Agent Discovery (Ethereum Official ENSv2 — `clausecover.eth` + ENSIP-25):** Canonical clauses, allowlisted HTTPS primary sources, ERC-8004 agent cross-references (`agent-registration[eip155:296:0x8004A818...][267..269]`), and per-policy subnames (`policy-<id>.clausecover.eth`) are anchored on Sepolia ENSv2 (`UserRegistry` + `PermissionedResolver`) and resolved live via Multicall3 `UniversalResolver`. Ethereum Mainnet atomic commit-reveal script is ready at `scripts/register-mainnet-ens.mjs`.
2. **Competing 3-Lab AI Underwriters:** Three heterogeneous frontier labs (**Anthropic `claude-haiku-5-5`**, **OpenAI `gpt-5.6-luna`**, **DeepSeek `deepseek-v4.1-flash`**) pull their live `agent.risk_loading` and distinct addresses from ENSv2, ingest live Snapshot governance & Hedera **SaucerSwap V2** pool telemetry, validate outputs with `zod`, and quote competitive collateralized premiums (declining subjective clauses and >85%-skewed "burning-house" adverse selection).
3. **Hedera Parametric Escrow & Settlement (`PolicyVault` + `PolicyVaultV2` + HIP-1215 + Nested `KeyList` + HCS + ERC-8004):**
   - Live Hedera Testnet **`PolicyVaultV2`** (`0.0.11742244`, zero-backdoor + pure HIP-1215 zero-fallback refund `0.0.11743003`) + HCS Audit Ledger (`0.0.11732235`) + ERC-8004 Agents (`#267/#268/#269`) + live SaucerSwap V2 swap (`0x8c6607f2…`, `0.10 HBAR → +4.9111 SAUCE`) & pool telemetry (`0.0.2661063`, `0.0.2661057`).
   - Audited `PolicyVaultV2.sol` (9/9 Foundry tests) eliminates the v1 `scheduleExecutor` fallback via cryptographic EIP-712 `UnderwriterPayoutPreAuth`, enforces explicit gas-tank solvency separation, address-keyed immutable per-policy lab snapshots, pull-fallback DoS immunity, and `+3s` HIP-1215 expiry buffer.
4. **2-of-3 Adversarial Claims Tribunal + Synchronized Directional Uniswap v4 LP Shield (`ClauseCoverHook v2`):**
   - Supports both **Live Server HTTPS Fetch** (with TLS SHA-256 provenance) and **Adversarial Sandbox** modes behind fail-closed HTTPS domain allowlists, Unicode NFKC / zero-width / multi-language prompt-injection screens, per-request cryptographic nonce delimiters, character-exact verbatim quote checks, and fail-closed single-lab injection vetoes.
   - Upon 2-of-3 quorum trigger, the exact 2 signing labs auto-relay EIP-712 `v2` alerts to Sepolia **`ClauseCoverHook v2`** (`0x36B21ad1393A75F19A4894830DAA0366014F2080`), surging toxic dump fees (`0.05% → 1.50%`) while keeping peg-restoring counter-flow cheap (`0.05%`) with 24h TTL auto-decay and zero SSTOREs in `beforeSwap`.

## Target Prize Allocation (3 Partner Slots + Main Track)
- **Main Track Finalist (Top 7)**
- **Hedera — Smartest DeFi Agent (\$7,000)**
- **ENS — Best AI Agent & ENSv2 Integration (\$5,000)**
- **Uniswap Foundation — Start from Scratch (\$3,000)**
