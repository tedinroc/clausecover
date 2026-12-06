# ClauseCover: Architecture & Implementation Plan

## Core Thesis
**ClauseCover** is a two-sided plain-English parametric DeFi protection market built for **ETHGlobal Agentic Markets 2026**.

1. **Policy Root & Agent Discovery (Ethereum Official ENSv2: `clausecover.eth` + ENSIP-25/26/28/31 + EAC):**
   - Canonical clauses, allowlisted HTTPS primary sources, ERC-7930 ENSIP-25 bidirectional cross-references (`agent-registration[0x00010000020128148004a818bfb912233c491871b3d84c89a494bd9e][267/268/269]` verified forward on Sepolia ENSv2 and reverse via live Hedera ERC-8004 `tokenURI`), ENSIP-26 MCP/A2A endpoints, ENSIP-28 signed operated-account consent (EOA + ERC-1271), ENSIP-31 payment preferences, and per-policy subnames (`policy-<id>.clausecover.eth`) are anchored on Sepolia ENSv2 (`UserRegistry` + `PermissionedResolver`) and resolved live via Multicall3 `UniversalResolver`.
   - Least-privilege ENSv2 Enhanced Access Control (`grantSetterRoles`) delegates key-scoped `setText` permissions to desk wallets without root admin access. Ethereum Mainnet commit-reveal script is ready at `scripts/register-mainnet-ens.mjs`.
2. **Competing 3-Model AI Underwriters:**
   - Three independent providers (**Anthropic `claude-haiku-5-5`**, **OpenAI `gpt-5.6-luna`**, **DeepSeek `deepseek-v4.1-flash`**) pull their live `agent.risk_loading` and distinct addresses from ENSv2, read live Snapshot governance and Hedera **SaucerSwap V2** pool telemetry, validate outputs with `zod`, and quote competitive collateralized premiums (declining subjective clauses and >85%-skewed adverse selection).
3. **Hedera Parametric Escrow, Autonomous Hedge Agent & Settlement (`PolicyVaultV2` + HIP-1215 + Nested `KeyList` + HCS + ERC-8004):**
   - Live Sourcify-verified Hedera Testnet **`PolicyVaultV2`** (`0.0.11742244`, no admin backdoor + pure HIP-1215 0-fallback refund `0.0.11743003` + Active Judging-Week Policy #5 through Dec 14, 2026) + HCS Audit Ledger (`0.0.11732235`) + ERC-8004 Agents (`#267/#268/#269`) + autonomous AI Treasury Hedge Agent executing bidirectional bounded swaps (`HEDGE` `WHBAR -> SAUCE` and `DE_RISK_UNWIND` `SAUCE -> WHBAR`) on SaucerSwap V2 (`0.0.1414040`).
   - Tested `PolicyVaultV2.sol` (9/9 Foundry tests) replaces the v1 `scheduleExecutor` path with cryptographic EIP-712 `UnderwriterPayoutPreAuth`, isolates a dedicated gas tank (`availableGasTank()`), freezes immutable per-policy lab snapshots by address, provides pull-fallback DoS immunity, and adds a `+3s` HIP-1215 expiry buffer.
4. **2-of-3 Adversarial Claims Tribunal + Synchronized Directional Uniswap v4 LP Shield (`ClauseCoverHook v2`):**
   - Supports both **Live Server HTTPS Fetch** (with TLS SHA-256 provenance) and **Adversarial Sandbox** modes behind fail-closed HTTPS domain allowlists, Unicode NFKC / homoglyph / invisible-char anti-injection checks, per-request cryptographic nonce delimiters, character-exact verbatim quote checks, and fail-closed single-lab injection vetoes.
   - Upon 2-of-3 quorum trigger matching the bound `clauseHash`, the exact 2 signing labs auto-relay EIP-712 `v2` alerts to Sepolia **`ClauseCoverHook v2`** (`0x36B21ad1393A75F19A4894830DAA0366014F2080`), surging toxic dump fees (`0.05% -> 1.50%`) while keeping peg-restoring counter-flow cheap (`0.05%`) with 24h TTL auto-decay and zero SSTOREs in `beforeSwap`.

## Partner Integrations (ETHGlobal Agentic Markets 2026)
- **Main Track (Top 10 Finalist)**
- **Hedera:** `Smartest DeFi Agent`
- **ENS:** `Best Integration of AI Agents with ENSv2`
- **Uniswap Foundation:** `Build with Uniswap`
