# ClauseCover

![ClauseCover Cover](docs/media/cover.jpg)

**A two-sided parametric DeFi protection market priced and settled from plain-English rules.**

> Write an objective DeFi risk clause -> three competing AI desks pull their risk loading from ENSv2 and quote against Hedera collateral -> a 2-of-3 claims tribunal verifies primary sources before settling Hedera payouts and adjusting directional Uniswap v4 LP fees.

- **Live demo (no wallet needed):** https://clausecover.pages.dev
- **UI:** Light paper-and-ink layout ([`DESIGN.md`](DESIGN.md)), WCAG AA contrast, 4 languages (`EN` / `繁中` / `日本語` / `ES`), responsive across desktop and mobile.
- Built solo from scratch by `@tedinroc` for **ETHGlobal Agentic Markets 2026** (Dec 3-6, 2026).

### 90-Second Judge Walkthrough (Zero Wallet Required)
1. **Tab 01 (`Underwriting Desk`):** Click **Request Live 3-Lab Quotes** on `USDC/USD >3% Depeg` to watch Anthropic, OpenAI, and DeepSeek pull live `agent.risk_loading` from Sepolia ENSv2 (`UniversalResolver`) + live SaucerSwap V2 `slot0` feeds and compete on price.
2. **Tab 02 (`Claims Tribunal`):** Run the default **Prompt-Injection Attack** (`0/3 BLOCKED_PROMPT_INJECTION`, 0ms deterministic veto), then toggle **Live Server HTTPS Fetch** to verify real Snapshot GraphQL adjudication.
3. **Tab 03 (`v4 LP Shield & Proofs`):** Click **Run AI Treasury Hedge** on Hedera (live bidirectional `WHBAR <-> SAUCE` rebalancing on SaucerSwap V2 Router `0.0.1414040`), then click **Sign TRIGGERED (1.50%)** (if currently `ELEVATED` or `CALM`) and send live Sepolia Uniswap v4 directional swaps comparing toxic dump (`1.50%`) vs peg-restoring counter-flow (`0.05%`).
4. **Tab 04 (`ENS Root & HCS Ledger`):** Inspect `clausecover.eth` / `actuary.clausecover.eth` to verify live ENSIP-25 bidirectional ERC-8004 links, ENSIP-26 MCP/A2A endpoints, ENSIP-28 EOA + ERC-1271 signed consents, and ENSIP-31 ERC-7930 payment rails, then click `policy-5.clausecover.eth` (active through Dec 14) alongside live Hedera HCS `#1-#18` audit records.

---

## System Architecture

```mermaid
sequenceDiagram
    actor Buyer as Policyholder / DeFi Agent
    participant ENS as Ethereum Sepolia ENSv2 (ENSIP-25/26/28/31 + EAC)
    participant UW as 3 Competing AI Underwriters (Anthropic / OpenAI / DeepSeek)
    participant Vault as Hedera PolicyVaultV2 (0.0.11742244) + HCS (0.0.11732235)
    participant Trib as 2-of-3 Claims Tribunal
    participant V4 as Sepolia Uniswap v4 ClauseCoverHook v2 (0x36B2...2080)

    Buyer->>ENS: 1. Resolve desk risk_loading & anchor canonical clauseHash (policy-N.clausecover.eth)
    Buyer->>UW: 2. Request live 3-model RFQ (Snapshot + Hedera SaucerSwap V2 telemetry)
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

### Why ClauseCover? (30-Second Overview)
- **Beyond price-feed oracles & prediction markets:** Any objective plain-English DeFi risk clause (stablecoin depegs, DAO dissolution votes, bridge/vault pauses) is competitively priced by 3 rival AI desks (Anthropic, OpenAI, DeepSeek) with 100% locked collateral and settled deterministically without manual dispute committees.
- **Fail-closed AI adjudication:** Strict code gates (HTTPS domain allowlist, Unicode/homoglyph/Base64 anti-injection screen, randomized XML nonces, character-exact verbatim quote checks, single-lab veto) run BEFORE any cryptographic key can sign.
- **Closed cross-chain defense loop:** The exact 2 signing labs that settle Hedera `PolicyVaultV2` payouts simultaneously relay EIP-712 alerts to Sepolia Uniswap v4 `ClauseCoverHook v2`, raising toxic dump fees 30x (`0.05% -> 1.50%`) while keeping peg-restoring counter-flow cheap (`0.05%`).

| Partner Track | Live On-Chain Proof | Core Technical Differentiation |
| :--- | :--- | :--- |
| **Hedera (`$7,000` Smartest DeFi Agent)** | [`PolicyVaultV2 0.0.11742244`](https://hashscan.io/testnet/contract/0.0.11742244) · [`HCS 0.0.11732235`](https://hashscan.io/testnet/topic/0.0.11732235) | Native nested `KeyList` payouts (`0.0.11743025`), pure HIP-1215 `0x16b` keeperless expiry (`0.0.11743003`), ERC-8004 `#267-#269`, live bidirectional SaucerSwap V2 AI agent (`HCS #17/#18`) |
| **ENS (`$5,000` AI Agents + ENSv2)** | [`clausecover.eth`](https://explorer.ens.domains/clausecover.eth) · [`PermissionedResolver`](https://sepolia.etherscan.io/address/0x9D61a3823d9Bb315D3FC138D3447F7a2430F6BDD) | Official Sepolia ENSv2 (`UserRegistry` + `UniversalResolver`), all 4 agent standards (`ENSIP-25/26/28/31` with live JSON-parsed reverse & ERC-1271 checks), key-scoped EAC `grantSetterRoles` + live `hasRoles` proof |
| **Uniswap Foundation (`$5,000` Build with Uniswap)** | [`ClauseCoverHook v2`](https://sepolia.etherscan.io/address/0x36B21ad1393A75F19A4894830DAA0366014F2080) · [`Router v2`](https://sepolia.etherscan.io/address/0xb9Fd33b2A1059dc5dFAcA23916193a007E85Df50) | Official Sepolia `PoolManager`, `CREATE2 0x2080`, 0-SSTORE directional LVR `beforeSwap` (`1.50%` vs `0.05%`), 24h TTL decay, caller-scoped LP salts, 4+ live swaps, Sourcify `exact_match` |

---

## Security & Engineering Notes (19/19 Foundry + Fuzz Tests, Sourcify 3/3 Verified)

1. **Code Gates Around the AI Tribunal (`packages/core/index.mjs`, `packages/agents/tribunal.mjs`):**
   - Fail-closed HTTPS domain allowlist (rejects empty allowlists, plain HTTP, IPv4/IPv6 literals, non-443 ports, userinfo, and HTTP redirects) plus a 64 KB streaming body cap on live server fetches.
   - Unicode `NFKD` diacritic stripping + `NFKC` normalization, malicious tag/bidi/zero-width smuggling detection (excluding standard emoji variation selectors to prevent false-positive payout denial), Cyrillic/Greek homoglyph folding, leetspeak/Markdown-split/Base64 screening, and per-request random nonce XML tags (`<untrusted_source_<hex>>`).
   - Deterministic gate failures short-circuit before calling paid LLMs. On live model runs, any single lab flagging injection vetoes quorum, and triggered verdicts must include a verbatim substring copied from the source text (rejecting negation-cropped quotes).
2. **Uniswap v4 Directional LVR Hook & Scoped Router (`ClauseCoverHook.sol`, `ClauseCoverV4Router.sol`):**
   - Toxic dump swaps (`zeroForOne == toxicZeroForOne`) pay up to `1.50%`, while counter-flow arbitrage restoring the peg stays at `0.05%`.
   - `beforeSwap` reads one packed storage slot with 0 SSTOREs verified via Foundry `vm.record()` (`~29.8k` Foundry `--gas-report` avg including 21k intrinsic tx gas; ~4-8k net hook overhead inside `PoolManager`).
   - Automatic 24h TTL decay (`surgeExpiresAt`), immutable one-time `bindPoolClause`, monotonic `hcsSequence`, and fork-safe `DOMAIN_SEPARATOR()`.
   - `ClauseCoverV4Router` scopes LP position salts by caller (`keccak256(abi.encode(msg.sender, userSalt))`), splits `addLiquidity` / `removeLiquidity`, and enforces `deadline` and `minAmountOut`.
3. **Hedera EVM, `PolicyVaultV2.sol`, and Autonomous Treasury Hedge Agent:**
   - Live and Sourcify-verified (`exact_match`) on Hedera Testnet at [`0.0.11742244`](https://hashscan.io/testnet/contract/0.0.11742244). During v1 testing, HIP-1215 (`0x16b`) fired when EVM `block.timestamp` was still `T-1s` (block start). `PolicyVaultV2` fixes this with a `+3s` buffer past a 10s grace window, proving native keeperless auto-expiry on schedule `0.0.11743003` (`triggeredByHssSelfCall = true`, 0 fallback tx).
   - Removes the v1 `scheduleExecutor` EOA path in favor of native `triggerAccount` nested `KeyList` schedules and EIP-712 `UnderwriterPayoutPreAuth`, isolates a dedicated gas tank (`availableGasTank()`), freezes `policyLabs` per policy by `address`, allows `NOT_TRIGGERED -> TRIGGERED` upgrades, and uses pull-fallback settlement (`claimableBalances`) so reverting receivers cannot brick expiry refunds.
   - Bidirectional Autonomous Hedera Treasury Reserve Agent (`packages/agents/treasury-hedge.mjs`, `POST /api/hedera/agent-hedge`) reads live `activeExposure`, `availableGasTank`, Hedera Mirror Node SAUCE (`0.0.1183558`) & HBAR reserve balances, and live SaucerSwap V2 `USDC/DAI` peg deviation & `WHBAR/SAUCE` `slot0` liquidity. It fails closed whenever Mirror Node or `slot0` telemetry is unavailable, blocks `HEDGE` buys on zero exposure (while permitting residual `DE_RISK_UNWIND`) and blocks underweight unwinds, lets the AI weigh bidirectional reserve rebalancing across `HEDGE` (`WHBAR -> SAUCE`, `<= 0.02 HBAR`), `HOLD`, and `DE_RISK_UNWIND` (`SAUCE -> WHBAR`, `<= 1.0 SAUCE`), enforces a `15%` spot-anchored sanity guard and over-hedged circuit breaker, verifies Mirror Node balance deltas, and logs autonomous decisions to HCS `0.0.11732235` on local Node runs (hosted Cloudflare Pages Workers executes both swap directions directly on Router `0.0.1414040`).

---

## Live On-Chain Deployments & Verifiable Proofs

### 1. Hedera Testnet (`chainId 296` · [`deployments/hedera-testnet.json`](deployments/hedera-testnet.json))
- **`PolicyVaultV2.sol` (No Admin Backdoor + Isolated Gas Tank + Pure HIP-1215, Sourcify `exact_match`):** [`0.0.11742244`](https://hashscan.io/testnet/contract/0.0.11742244) (`0x0000000000000000000000000000000000b32c24`)
- HCS Audit Ledger: [`0.0.11732235`](https://hashscan.io/testnet/topic/0.0.11732235)
- Canonical **ERC-8004 Identity Registry** (`0x8004A818BFB912233c491871b3d84c89A494BD9e`) + valid EIP-8004 JSON at `/api/agents/{actuary,quant,contrarian}/registration.json`:
  - **Actuary Vault (`#267`)** [`0x731b8d54...`](https://hashscan.io/testnet/transaction/0x731b8d54ddf22d325c129669c64d815f414ab3191a5bc18021be933f53566a96) · **QuantDesk Pricer (`#268`)** [`0x58cda584...`](https://hashscan.io/testnet/transaction/0x58cda5841c931b7339ca8dc792fab34dec6f141f88d47a97e8ec4bc465efdfc9) · **EventDesk Contrarian (`#269`)** [`0x9b3416cd...`](https://hashscan.io/testnet/transaction/0x9b3416cdbd5d8f0a2f5db12ef53c2fb0ef8f782ab92a9f697348313d156c0ef3)
- **Live SaucerSwap V2 Swaps + Autonomous Hedge Agent (`0.0.1414040`):**
  - **Proof #4 (`Treasury Hedge Swap`):** Swapped **`0.10 HBAR -> +4.9111 SAUCE`** via SwapRouter `0.0.1414040` (`exactInput`) · Tx [`0x8c6607f2...`](https://hashscan.io/testnet/transaction/0x8c6607f2e119cbd6e6a6189d532ef3d66e625b7720258678fef56c66278e066f) · HCS Seq `#13`
  - **Live Bidirectional Autonomous AI Treasury Proofs (`POST /api/hedera/agent-hedge`, Router `0.0.1414040`):**
    - **`HEDGE` (`WHBAR -> SAUCE`):** `Anthropic claude-haiku-5-5` evaluated `0.4500 HBAR` exposure and `34.4%` vs `45.0%` target (`USDC/DAI` `23 bps`, spot `51.0754`), executing **`0.0100 HBAR -> 0.5092 SAUCE`** (`mirrorVerifiedDelta: true`) · Tx [`0xcbb77712...`](https://hashscan.io/testnet/transaction/0xcbb7771234a94264925283b60439e92a8d448cf29a072ccf75afebea9cc88d6e) · HCS Seq `#17` (prior runs [`0x44565189...`](https://hashscan.io/testnet/transaction/0x445651895e228891904fa1e335920daeeae8151cfd4168fbe202621a19ba4b28) / [`0xe15db868...`](https://hashscan.io/testnet/transaction/0xe15db868260730f6fa4b7aade37b68c924a3d8991fec645a81807a75228d62a4))
    - **`DE_RISK_UNWIND` (`SAUCE -> WHBAR`, Real Post-Policy-#3 Settlement):** Immediately after Flagship Policy #3 settled `PAID_OUT` and live `PolicyVaultV2` exposure dropped from `0.4500 -> 0.2500 HBAR` (`7.9152 SAUCE` = `60.7%` vs `35.0%` target), `Anthropic claude-haiku-5-5` autonomously unwound **`1.0000 SAUCE -> +0.0191 WHBAR`** (`actualSauceVerifiedOnMirror: true`, `actualWhbarVerifiedOnMirror: true`) · Tx [`0x3c08ff5c...`](https://hashscan.io/testnet/transaction/0x3c08ff5c24ae63ac38fe46cc0699cbc8b75701687d6b94959aeb2ae26c51cd5d) · HCS Seq `#20` (prior dry-run unwind [`0x593c2a1a...`](https://hashscan.io/testnet/transaction/0x593c2a1ac7ecaaf41074ecd997eededc1d54b573a7b0d961526ae654ab3b8661) · HCS `#18`)
  - Live Pool Feeds: USDC/DAI [`0.0.2661063`](https://hashscan.io/testnet/contract/0.0.2661063) & WHBAR/SAUCE [`0.0.2661057`](https://hashscan.io/testnet/contract/0.0.2661057)
- **Proof #1 (`KEYLIST ONLY · PAID_OUT`, Policy #4, `+0.20 HBAR` via nested `KeyList` `triggerAccount`):** Schedule [`0.0.11743025`](https://hashscan.io/testnet/schedule/0.0.11743025) · Trigger [`0.0.11743020`](https://hashscan.io/testnet/account/0.0.11743020) · Executed `1796462340.268985105`
- **Proof #2 (`PURE HIP-1215 EXPIRED_REFUNDED`, Policy #2: `triggeredByHssSelfCall = true`, 0 fallback tx):** Schedule [`0.0.11743003`](https://hashscan.io/testnet/schedule/0.0.11743003) · Executed natively by Hedera consensus at `1796462277.060323208`
- **Proof #3 (`LIVE SETTLED · PAID_OUT`, Flagship Ampleforth DAO Vote Closed Dec 6, 2026 `15:58:48 UTC`):** Pre-registered 2 days before vote close (HCS `#10`), adjudicated `3/3` on live finalized Snapshot (`16 votes`, `3.33M FORTH`, HCS `#19`), settled natively via nested `KeyList` Schedule [`0.0.11743019`](https://hashscan.io/testnet/schedule/0.0.11743019) at `1796572950.059410105`, relayed `CALM -> TRIGGERED (1.50%)` to Sepolia Uniswap v4 ([`0x752c8e4f...`](https://sepolia.etherscan.io/tx/0x752c8e4faa2d95c3382a9e79b395d716f9eeb2d7efe9a2266cde3d10045c53b5), `77,687 gas`, fresh 24h TTL), and updated [`policy-3.clausecover.eth`](https://explorer.ens.domains/policy-3.clausecover.eth) to `PAID_OUT` ([`0x1db803f7...`](https://sepolia.etherscan.io/tx/0x1db803f7b1b5ed90556364b1e9be24e889c6bc33adc2efaabefea0dd5bc7428f))!
- **Proof #5 (`ACTIVE Multi-Day Depeg Cover`, expires Dec 14, 2026 18:00 UTC):** Policy #5 (`0.25 HBAR` collateral) · Schedule [`0.0.11747311`](https://hashscan.io/testnet/schedule/0.0.11747311) · Trigger [`0.0.11747307`](https://hashscan.io/testnet/account/0.0.11747307) · HCS Seq `#15`

### 2. Ethereum Sepolia Official Uniswap v4 (`chainId 11155111` · [`deployments/sepolia-v4.json`](deployments/sepolia-v4.json))
- **`ClauseCoverHook v2`** (`CREATE2` mask `0x2080`, directional LVR + 24h TTL + 0-SSTORE `beforeSwap`, Sourcify verified): [`0x36B21ad1393A75F19A4894830DAA0366014F2080`](https://sepolia.etherscan.io/address/0x36B21ad1393A75F19A4894830DAA0366014F2080)
  - Core Hook Code: [`beforeInitialize`](contracts/src/ClauseCoverHook.sol#L250-L258) · [`beforeSwap` (0 SSTORE, ~29.8k avg gas)](contracts/src/ClauseCoverHook.sol#L265-L289) · [`updatePoolRiskWithQuorum` (2-of-3 EIP-712 + 24h TTL)](contracts/src/ClauseCoverHook.sol#L294-L354)
- **`ClauseCoverV4Router v2`** (caller-scoped LP salt + deadline + slippage, Sourcify verified): [`0xb9Fd33b2A1059dc5dFAcA23916193a007E85Df50`](https://sepolia.etherscan.io/address/0xb9Fd33b2A1059dc5dFAcA23916193a007E85Df50)
  - Core Router Code: [`addLiquidity`](contracts/src/ClauseCoverV4Router.sol#L79-L96) · [`removeLiquidity`](contracts/src/ClauseCoverV4Router.sol#L98-L115) · [`swap`](contracts/src/ClauseCoverV4Router.sol#L117-L134) · [`unlockCallback`](contracts/src/ClauseCoverV4Router.sol#L136-L158)
- Official `PoolManager`: `0xE03A1074c86CFeDd5C142C4F04F1a1536e203543` · Pool ID: `0xfabbb151...f49bae`
- **4 Live Directional `beforeSwap` Proofs + Deep Wide-Range Liquidity (`100,000e18` across `[-6000, +6000]`):**
  - Initial Liquidity (`10,000e18`): [`0x8c80890a...`](https://sepolia.etherscan.io/tx/0x8c80890a2147020b5d6f95b736317a84fc4a665dc7495cccea504ed578ee34f5) · Deep Wide-Range Liquidity (`100,000e18`): [`0x7a9e838c...`](https://sepolia.etherscan.io/tx/0x7a9e838c8f68264ff067a8d780c853e9aa4b82219a285863c73a7a893af40b1b)
  - Swap #1 (`CALM · 0.05% · zeroForOne=true`): `-100 -> +98.9609` · [`0x9d4dd3ed...`](https://sepolia.etherscan.io/tx/0x9d4dd3edad9d8d8a89a0417fc40a02e27e6cd2dafa7e06070875bfd1c3d5b93e)
  - 2-of-3 EIP-712 v2 Surge (`CALM -> TRIGGERED`): initial [`0x0d84bb92...`](https://sepolia.etherscan.io/tx/0x0d84bb92da9bfe524d00cfa76df02bbcf6a00617a00225029fd2624c5c3c213d) · live Policy #3 settlement surge [`0x752c8e4f...`](https://sepolia.etherscan.io/tx/0x752c8e4faa2d95c3382a9e79b395d716f9eeb2d7efe9a2266cde3d10045c53b5) (`77,687 gas`, Nonce `#5`, HCS `#19`)
  - Swap #2 (`TRIGGERED · Toxic Dump 1.50% · zeroForOne=true`): `-100 -> +95.6275` (`163,138 gas`) · [`0xe9626219...`](https://sepolia.etherscan.io/tx/0xe96262197db677cc93026cf0be9eb86feb99dd7088573b1c0ffbf921bafa2947)
  - Swap #3 (`TRIGGERED · Peg-Restoring Counter-Flow 0.05% · zeroForOne=false`): `-100 -> +102.9074` · [`0xf949954a...`](https://sepolia.etherscan.io/tx/0xf949954a97407ad2dd0fd9059899408ae6a824cdd57313f183243f30ac3d647a)
  - Swap #4 (`ELEVATED · Toxic Dump 0.30% · zeroForOne=true`): `-100 -> +96.8652` (`163,151 gas`) · [`0x947e3fbd...`](https://sepolia.etherscan.io/tx/0x947e3fbd07bf0f2065501a2569798c0e2cb1ed8d41d7b2d4850062b9dda8982e)
- Empirical Gas & Developer Feedback: [`FEEDBACK.md`](FEEDBACK.md)

### 3. Ethereum Sepolia Official ENSv2 (`clausecover.eth` · [`deployments/sepolia-ens.json`](deployments/sepolia-ens.json))
- Root registered live on Official ENSv2 `ETHRegistrar`: [`explorer.ens.domains/clausecover.eth`](https://explorer.ens.domains/clausecover.eth) ([`tx 0x4e25ff5d...`](https://sepolia.etherscan.io/tx/0x4e25ff5d5bdd31939010089da5a071f4ab7d687f2d55de729d166b347256e1bf); inspect live zero-wallet in Tab 04).
- Dedicated ENSv2 `UserRegistry` ([`0x8F0D9915...`](https://sepolia.etherscan.io/address/0x8F0D9915e03777d290Be3651F29662A59B9911a8)) + `PermissionedResolver` ([`0x9D61a382...`](https://sepolia.etherscan.io/address/0x9D61a3823d9Bb315D3FC138D3447F7a2430F6BDD)) resolved via Multicall3 `UniversalResolver` ([`0xeEeEEEeE...`](https://sepolia.etherscan.io/address/0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe)).
- **All Four Official ENSIP Agent Standards Implemented On-Chain:**
  - **ENSIP-25 (Bidirectional ERC-7930 <-> ERC-8004, [`tx 0xc0fe191e...`](https://sepolia.etherscan.io/tx/0xc0fe191e6000219d62d4fce197f962d39d9dc362817ad18bea84fe59f64e9fd5)):** Stores ERC-7930 hex `agent-registration[0x00010000020128148004a818bfb912233c491871b3d84c89a494bd9e][267/268/269] = "1"` and live `agent.risk_loading` (`1.45` / `1.18` / `1.08`) read during RFQ pricing. Reverse verification reads Hedera ERC-8004 `tokenURI(267/268/269)` and parses the EIP-8004 `registration.json` `services` array for matching `ENS` bindings.
  - **ENSIP-26 (Live MCP & A2A Discovery, [`tx 0x72ef0cf7...`](https://sepolia.etherscan.io/tx/0x72ef0cf72937f8317471be779e8664b5412560769e4fd39af537f0adbb170bf1)):** Publishes `agent-context`, `agent-endpoint[mcp]` -> [`https://clausecover.pages.dev/api/mcp`](https://clausecover.pages.dev/api/mcp) (live JSON-RPC 2.0 MCP server returning HTTP 200), and `agent-endpoint[a2a]` -> [`https://clausecover.pages.dev/.well-known/agent.json`](https://clausecover.pages.dev/.well-known/agent.json) + [`/api/agents/actuary/a2a.json`](https://clausecover.pages.dev/api/agents/actuary/a2a.json) (HTTP 200 A2A AgentCards).
  - **ENSIP-28 (Live Verified Signed Consent, [`tx 0x72ef0cf7...`](https://sepolia.etherscan.io/tx/0x72ef0cf72937f8317471be779e8664b5412560769e4fd39af537f0adbb170bf1)):** Publishes `accounts-chains`, `accounts[296]`, `accounts[11155111]`, and EIP-712 `Consent` proofs via ENSIP-24 `setData` verified fail-closed at runtime for both EOAs (`verifyTypedData`) and smart accounts (ERC-1271 `isValidSignature(bytes32,bytes)`) against Sepolia domain separator `0x0e8de794261382cbb6e04b05bebc36d7e32e3461ee7f992d81fb7236a1419cd6`.
  - **ENSIP-31 (Fail-Closed Parsed Payment Preferences, [`tx 0x72ef0cf7...`](https://sepolia.etherscan.io/tx/0x72ef0cf72937f8317471be779e8664b5412560769e4fd39af537f0adbb170bf1)):** Publishes ERC-7930 `payment-preference` (`0x00010000020128000001000003aa36a700`: Hedera Testnet native HBAR + Sepolia native ETH) via ENSIP-24 `setData` and decodes it fail-closed in `packages/ens/index.mjs`.
- **Least-Privilege ENSv2 Enhanced Access Control (EAC):**
  - `PermissionedResolver.grantSetterRoles` ([`tx 0x5a130ab7...`](https://sepolia.etherscan.io/tx/0x5a130ab7beac71cc585e8b84612970baf2890883533d1f50971502558992551b)) delegates ONLY key-scoped `ROLE_SET_TEXT` (`agent.eac_heartbeat` / `agent.risk_loading`) to each desk wallet without root admin access, verified live at runtime via `PermissionedResolver.hasRoles`.
  - Non-deployer agent `actuary` (`0x9838...`) executed its own on-chain `setText` update ([`tx 0x21cfbf23...`](https://sepolia.etherscan.io/tx/0x21cfbf23d926c1cf356568822c3f67725613cb034e191d5eabf8e3734396688d)), while simulation verified that attempting to edit an ungranted key (`agent-endpoint[mcp]`) reverts.
- **Complete On-Chain Policy Subname Coverage:** [`policy-2.clausecover.eth`](https://explorer.ens.domains/policy-2.clausecover.eth) ([`0x4a638a85...`](https://sepolia.etherscan.io/tx/0x4a638a85c713fe5d84ddb43b9a2d4d56974e88918d83e718fcde66c1439b7fc8)), [`policy-3.clausecover.eth`](https://explorer.ens.domains/policy-3.clausecover.eth) ([`0x50ef4981...`](https://sepolia.etherscan.io/tx/0x50ef49818895b792239ec6d21c9e543ba198cc7397e9dc01114cd28f1ceea4c8)), [`policy-4.clausecover.eth`](https://explorer.ens.domains/policy-4.clausecover.eth) ([`0x90ef1e0d...`](https://sepolia.etherscan.io/tx/0x90ef1e0d73db6fe1349506360a50d13196f0227f67e7168e6ed0d8a3bcbe97d7)), and [`policy-5.clausecover.eth`](https://explorer.ens.domains/policy-5.clausecover.eth) ([`0x67312265...`](https://sepolia.etherscan.io/tx/0x67312265a2ee6d632ebc5a12e9f01dd5be35b72d5e5e41e53c6d2ae48716ccd4)) all resolve live via `UniversalResolver`, and Tab 02 hydrates bound policies directly from ENSv2.
- Mainnet commit-reveal script ready: [`scripts/register-mainnet-ens.mjs`](scripts/register-mainnet-ens.mjs).

---

## Business Model, Hedera Network Impact & Validation
- **Revenue & Unit Economics (`PROTOCOL_FEE_BPS = 50`, `0.50%`):** ClauseCover collects a 50 bps origination fee on bound policy premiums plus optional LP Shield subscription routing for Uniswap v4 pools. Empirical Mirror Node receipts from our live policies show a full Path A native Hedera lifecycle (`AccountCreate` nested `KeyList` `~1.88 HBAR` + `bindPolicy` with `0x16b` HIP-1215 `~3.68 HBAR` + `ScheduleCreate` `~2.23 HBAR` + lab attestations, `ScheduleSign`, and HCS logs) totals `~8.26 HBAR` (`~$0.41 USD` fixed at `$0.049/HBAR`), while Path B EIP-712 settlement cuts overhead by >50% (`~$0.20 USD`) and individual HCS audit writes (`~$0.0004`) / `ScheduleSign` (`~$0.0012`) stay under `$0.002`. Predictable USD-pegged fees keep short-horizon parametric cover (`$50-$5,000+` notional, 24h-72h windows) viable without Ethereum L1 gas spikes.
- **Measurable Hedera Network Impact (Accounts & TPS per Policy):** Every bound policy organically creates **1 new native Hedera account** (per-policy nested `KeyList` `triggerAccount`), **2 native Scheduled Transactions** (HIP-1215 auto-expiry + pre-signed payout schedule), **4 to 6 ordered HCS messages** (bind, tribunal audit, settlement, treasury rebalance), and **SaucerSwap V2 swap volume** as the autonomous treasury agent rebalances `WHBAR <-> SAUCE` against active exposure. At 1,000 policies/day, ClauseCover drives 1,000 net new Hedera accounts/day and ~8,000-10,000 consensus transactions/day across EVM, HSS, HCS, and HTS.
- **Target Segments & Go-To-Market:** (1) DAO treasuries and delegates hedging high-stakes Snapshot/Tally votes before vote close; (2) stablecoin LPs and vault depositors buying short-horizon depeg or exploit cover; and (3) Uniswap v4 pool deployers attaching `ClauseCoverHook` for directional LVR defense without trusting a single centralized risk oracle.
- **Empirical Validation & Adversarial Testing:** Verified across 19 Foundry unit/fuzz tests (`PolicyVaultV2`, `ClauseCoverHook v2`, `ClauseCoverV4Router v2`), 40 live zero-API-key end-to-end assertions (`npm run verify:e2e`), 3/3 Sourcify `exact_match` deployments, live Hedera/Sepolia transactions on every claim path (`PAID_OUT`, pure `HIP-1215` `EXPIRED_REFUNDED`, `ACTIVE`, bidirectional SaucerSwap V2 `HEDGE` + `DE_RISK_UNWIND`), and multi-round red-team testing against prompt-injection, SSRF, ReDoS, and LP-theft vectors.

## Execution Rails & Security Custody Boundary
- **Two settlement paths:** Running locally (`npm start` -> `packages/app/server.mjs`) executes Path A native Hedera `AccountCreate` nested `KeyList` schedules and HCS writes. The hosted Cloudflare Pages demo (`https://clausecover.pages.dev`) settles sandbox policies (`#6+`) via Path B `PolicyVaultV2.executePayoutWithUnderwriterSig` (EIP-712 `UnderwriterPayoutPreAuth`, verified on Hedera `chainId 296`), since `@hiero-ledger/sdk` gRPC requires Node.
- **Sandbox custody boundary & production roadmap (transparent threat model):**
  - *Hosted zero-wallet testnet sandbox:* For one-click judging without wallet setup, the Cloudflare Pages Worker co-locates the testnet sandbox deployer, underwriter, and 3 lab keys. On-chain `PolicyVaultV2` strictly separates collateralized `underwriter` (`0x5cE3...`) from `labA/B/C` (`0x9838...`, `0xd3e8...`, `0x355a...`); on testnet, those 3 lab keys are shared across quoting and tribunal ENSv2 subnames and `deployer` (`0x4bbf...`) holds ERC-8004 registry NFTs `#267-#269`. Production splits each tribunal lab key into independent enclave/operator signers and keeps underwriter margin keys separate from buyer deposits via EIP-712 underwriter-signed quotes and pooled margin accounts.
  - *Contract hardening roadmap (post-hackathon v3):* Enforce a minimum non-zero fee floor (`MIN_PREMIUM_TINYBARS >= 200`), per-schedule HIP-1215 gas liability accounting (`reservedScheduleGas`) inside `availableGasTank()`, on-chain `erc8004Registry` ownership checks in `PolicyVaultV2`, immutable per-pool `poolLabs` snapshots + smooth linear TTL decay in `ClauseCoverHook`, and `maxAmountIn` + zero-delta `collectFees` in `ClauseCoverV4Router`.
  - *HCS audit-tape note:* Early HCS messages `#8-#12` were recorded during initial PolicyVaultV2 bring-up using earlier gateway model IDs (`kimi-k2.5` / `glm-5`) before upgrading all live desks and tribunal labs to `Anthropic claude-haiku-5-5`, `OpenAI gpt-5.6-luna`, and `DeepSeek deepseek-v4.1-flash` (logged from HCS `#14` onward). HCS `#16` was logged before the Mirror-Node ratio patch (`currentHedgeRatioPct` reads `0`); HCS `#17` and `#18` carry full Mirror-verified reserve ratios and balance deltas.

### UI Screenshots (4 Languages, Desktop & Mobile)
| Underwriting Market Desk (3-Lab Live RFQ + Copy Hash) | Adversarial Claims Tribunal (0/3 Prompt Injection Blocked) |
| :---: | :---: |
| ![Market Desk](docs/media/01-market-desk-rfq.png) | ![Tribunal](docs/media/02-tribunal-injection-blocked.png) |
| **Uniswap v4 `TRIGGERED 1.50%`, Live Policy #3 `PAID_OUT` & Real Unwind (`HCS #20`)** | **Above-Fold ENSv2 (`ENSIP-25/26/28/31 + Live hasRoles`) & HCS `#20/#19`** |
| ![v4 Proofs](docs/media/03-v4-shield-and-proofs.png) | ![ENS HCS](docs/media/04-ens-and-hcs-audit.png) |
| **Responsive Mobile Desk (`390px`, Zero Overflow)** | **Traditional Chinese (`繁中`) Tab 03 Localization** |
| <img src="docs/media/05-mobile-responsive.png" alt="Mobile Responsive" width="235" /> | ![Traditional Chinese](docs/media/06-multilang-zh-tw.png) |

---

## Quick Start & Verification

```bash
# 1. Install dependencies (works out of the box; contract ABIs are tracked in packages/core/abis.mjs)
npm install

# 2. Run all 19 Foundry unit & fuzz tests (PolicyVaultV2 + ClauseCoverHook v2 + ClauseCoverV4Router v2)
npm run test:contracts

# 3. Copy .env.example -> .env and start the local full-stack desk (http://127.0.0.1:4030)
npm start

# 4. Run the full 40-assertion live end-to-end & red-team verification suite (works with ZERO API keys via hosted demo endpoints, or direct local models if OPENCODE_GO_API_KEY is set)
npm run verify:e2e
```

Licensed under [MIT](LICENSE). See [`PLAN.md`](PLAN.md), [`FEEDBACK.md`](FEEDBACK.md), [`DESIGN.md`](DESIGN.md), and [`AI_DISCLOSURE.md`](AI_DISCLOSURE.md).
