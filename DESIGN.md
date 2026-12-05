# ClauseCover Design System (`DESIGN.md`)
**Theme:** Swiss Actuarial Paper & Ink (crafted via Google Stitch, Design System `assets/5096724974484758619`, Project `projects/7741374702815693259`)

## 1. Visual Philosophy & Anti-AI Aesthetic
ClauseCover deliberately avoids generic dark-mode neon Web3 templates ("AI slop"). Instead, it draws from Swiss financial ledgers, Lloyd's underwriting slips, and institutional clearing terminals: warm archival alabaster paper, razor-sharp `1px` hairline architectural borders, tabular monospaced numbers, WCAG AA compliant typography, and strict chromatic restraint.

## 2. Color Palette & Surface Hierarchy (Synced 1:1 with `styles.css`)
- **Primary Paper Surface (`--surface`):** `#FBF9F4` (Warm Archival Alabaster)
- **Recessed Surface Low (`--surface-low`):** `#F5F3EE` (Structured matrix cells, recessed parameter strips)
- **Recessed Surface Mid (`--surface-mid`):** `#F0EEE9` (Immutable ENS clause exhibits)
- **Elevated Card Surface (`--surface-lowest`):** `#FFFFFF` (Crisp white underwriting slips & judicial dockets)
- **Primary Ink (`--ink`):** `#1B1C19` (Deep editorial charcoal — never harsh `#000000`)
- **Secondary Muted Ink (`--ink-muted`):** `#4B524D` (Body descriptions & rationales, >7.2:1 contrast)
- **Tertiary Soft Ink (`--ink-soft`):** `#565E5A` (Micro-labels & metadata, >=5.56:1 WCAG AA across all surfaces)
- **Primary Accent (`--primary`):** `#004331` (Lloyd's Forest Emerald — verified consensus, winning bids, primary CTAs)
- **Hover Primary (`--primary-container`):** `#0F5C46`
- **Primary Tint (`--primary-tint`):** `#EEF5F1` (Winning bid highlights & verified ruling banners)
- **Alert / Blocked (`--vermilion`):** `#8E241D` (Swiss Vermilion — blocked prompt injections, untrusted domains, triggered 1.50% surge, error feedback)
- **Warning / Elevated (`--ochre`):** `#8A5610` (Actuarial Ochre — declined clauses, elevated 0.30% LP shield)
- **Hairline Borders (`--hairline` / `--hairline-soft`):** `#CFC9BE` / `#E2DED4`

## 3. Typography & Multi-Script Support
- **Headings & UI Copy:** `Geist`, `Noto Sans TC` (Traditional Chinese), `Noto Sans JP` (Japanese), system sans-serif.
- **Data, Prices, Hashes, Addresses & Timestamps:** `JetBrains Mono` with `font-variant-numeric: tabular-nums`.
- **Micro-Labels:** `10.5px–11px`, uppercase, `0.07em` tracking, `--ink-soft`.

## 4. Layout Geometry, Approachability & Accessibility
- **Container Max-Width:** `1400px` centered with `1px` architectural hairlines and `2–4px` sharp corners.
- **Asymmetric Workspace Splits:** `65% / 35%` Flagship Banner, `56% / 44%` Underwriting Desk, `48% / 52%` Claims Tribunal & Cross-Chain Proofs.
- **Approachable UX:** Collapsible 3-step onboarding ribbon, plain-English leverage/refund summary bar, human-readable duration quick-pills (`5 min`, `24 hrs`, `48 hrs`, `72 hrs`), live HTTPS vs Sandbox toggle, and interactive ENSv2 resolver search bar.
- **4-Breakpoint Responsive Ergonomics (`1200 / 1024 / 768 / 540`):** On `<=768px` mobile, masthead switches to `position: static` to maximize content viewport, inputs scale to `16px` to prevent iOS Safari zoom, and tabs form a `2×2` grid with `>=44px` tap targets.
- **WCAG Focus & Semantics:** `:focus-within` / `:focus-visible` emerald rings, full ARIA tablist/tabpanel semantics, and throttled `aria-live` announcements.
