# Design System: ClauseCover — Swiss Actuarial & Parametric Clearing Desk

## 1. Visual Theme & Atmosphere
An editorial Swiss institutional financial desk and actuarial clearing ledger — calm, bright, razor-sharp, and tactile like a printed Zurich reinsurance slip rendered for live real-time execution.
- **Density:** Balanced-High Financial Desk (6/10) — information-rich yet uncrowded, governed by crisp `1px` architectural hairline rules instead of heavy stacked boxes.
- **Variance:** Offset Asymmetric (7/10) — deliberate 58/42 asymmetric splits, top editorial ledger tape, and redline judicial docket splits rather than predictable symmetric card grids.
- **Motion:** Restrained Tactile Spring (5/10) — subtle `transform`/`opacity` press response and skeletal shimmer loading; zero flashy glow animations.

## 2. Color Palette & Roles
Strictly one singular chromatic accent below 80% saturation on warm archival neutral paper. Zero pure black (`#000000`), zero dark-mode AI purple/cyan neon glows, zero gradient headers.
- **Archival Paper Canvas** (`#F5F3EE`) — Primary page background surface, sunlit warm stone neutral.
- **Folio Surface** (`#FFFFFF`) — Primary instrument sheets, bid ladder rows, and active policy slips.
- **Recessed Ledger Surface** (`#ECE9E1`) — Secondary structural strips, tabular headers, and input wells.
- **Deep Carbon Ink** (`#141619`) — Primary headings, key numeric values, and authoritative ledger text.
- **Graphite Slate** (`#575B63`) — Secondary rationale prose, labels, and explanatory subtext.
- **Architectural Hairline** (`#D7D3C9`) — Crisp `1px` structural borders, grid dividers, and rule lines (replaces heavy card drop shadows).
- **Lloyd's Forest Emerald** (`#0F5C46`) — Singular primary brand accent (saturation 72%): primary bind/execute CTAs, winning lowest bid indicator bar, active navigation underline, and verified verbatim evidence highlight fill (`rgba(15, 92, 70, 0.08)`).
- **Sealed Wax Vermilion** (`#A62D24`) — Semantic ink-tinted alert signal exclusively for `DECLINED` underwriting stamps, `BLOCKED_PROMPT_INJECTION` judicial blocks, and `TRIGGERED` 1.50% LVR surge fee indicators.
- **Brass Ochre** (`#8F5B12`) — Semantic ink-tinted warning signal exclusively for `ELEVATED` 0.30% fee state and pending quorum holds.

## 3. Typography Rules
Strictly Sans-Serif + Monospace software-UI pairing (`Inter` and generic serifs are strictly BANNED).
- **Display & Headings:** `Geist` (weight 600–700, tight letter-spacing `-0.03em`, controlled scale via `clamp()`, hierarchy through weight and crisp uppercase micro-labels rather than shouting giant type).
- **Body & Controls:** `Geist` (weight 400–500, relaxed leading `1.55`, max `65ch` prose measure in Deep Carbon Ink and Graphite Slate).
- **Financial Numbers, Hashes & Verbatim Quotes:** `JetBrains Mono` (tabular lining figures `font-variant-numeric: tabular-nums` for ALL HBAR amounts, BPS spreads, probabilities, latency ms, Hedera IDs, EIP-712 nonces, and character-for-character verbatim citations).

## 4. Component Stylings
- **Buttons:** Flat architectural rectangles with `4px` corner radius (`ROUND_FOUR`), zero outer glow, subtle tactile `translateY(1px)` active press feedback. Primary CTA filled in Lloyd's Forest Emerald (`#0F5C46`) with crisp white text; secondary controls outlined with `1px` Architectural Hairline (`#D7D3C9`) on Folio White.
- **Surfaces & Bid Ladder:** Replace generic floating dark cards with structured **ledger folios** separated by crisp `1px` top/bottom hairlines (`#D7D3C9`) and left `3px` status accent bars (Emerald for lowest winning bid, Vermilion for declined/blocked).
- **Status Stamps:** Flat rectangular editorial ink stamps (uppercase `JetBrains Mono`, `11px`, `letter-spacing: 0.06em`, `1px` crisp border, `white-space: nowrap`) — NEVER stretched glowing rounded pills, NEVER emojis.
- **Inputs & Clause Composer:** Crisp `1px` bordered white wells inside Recessed Ledger frames; label cleanly positioned above input; focus border shifts cleanly to `#0F5C46` without blurry glow rings.
- **Loaders:** Matched rectangular skeletal shimmer bars (`#ECE9E1` → `#E2DED4`) — zero generic circular spinners.

## 5. Layout Principles
- **Maximum Width:** `1380px` centered editorial canvas with generous outer margins and disciplined `1px` structural grid divisions.
- **Asymmetric Split Architecture:**
  - Top **On-Chain Coordinate Strip**: Single horizontal typographic ledger bar divided by vertical hairlines displaying live Hedera `PolicyVault`, `HCS Topic`, `ENS clausecover.eth`, and `Uniswap v4 Hook` fee state.
  - **Underwriting Market Desk (56% / 44% Asymmetric Split):** Left side is the tactile Clause Term Sheet composer; right side is the live 3-lab Underwriting Bid Ladder (Anthropic, OpenAI, DeepSeek) with spread summary header.
  - **Adversarial Claims Tribunal (48% / 52% Courtroom Docket Split):** Left side displays the Untrusted Primary Source Exhibit with live attack presets; right side displays the 3-Lab Judicial Ruling Ledger with inline deterministic gate ticks and character-for-character verbatim highlights.
  - **Uniswap v4 LP Shield & Proof Vault:** Horizontal 3-tier fee regime control bar (`0.05% CALM` / `0.30% ELEVATED` / `1.50% TRIGGERED`) over an asymmetric on-chain evidence ledger.
- **Responsive Collapse (< 768px):** Single-column collapse with zero horizontal scroll, `44px` minimum tap targets, and clean `min-h-[100dvh]`.

## 6. Motion & Interaction
- Crisp cubic-bezier transitions (`cubic-bezier(0.22, 1, 0.36, 1)`, `180ms`) strictly on `transform`, `opacity`, and `border-color`.
- Staggered `40ms` reveal cascade when live 3-lab underwriter quotes or tribunal rulings arrive.
- Subtle live status heartbeat indicator solely on the real-time Snapshot governance clock (no flashing neon dots).

## 7. Anti-Patterns (Strictly Banned)
- NO emojis anywhere in the interface (replace all checkmarks/shields/warnings with crisp typographic stamps or geometric 1.5px SVG strokes).
- NO `Inter` font; NO generic serif fonts.
- NO dark-mode AI purple/cyan neon glows, gradient buttons, or glassmorphism cards.
- NO pure black (`#000000`).
- NO generic 3-equal-column feature card rows or centered marketing hero blocks.
- NO fabricated vanity metrics ("99.99% uptime", fake TVL, "LABEL // 2026"). Display ONLY real verified on-chain Hedera, Sepolia, Snapshot, and ENS values.
- NO AI copywriting clichés ("Elevate", "Seamless", "Unleash", "Next-Gen").
