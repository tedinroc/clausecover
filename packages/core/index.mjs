import crypto from "node:crypto";
import { keccak256, toBytes, createPublicClient, http, parseAbi } from "viem";

/**
 * Deterministic canonical JSON serialization (sorted keys, no whitespace)
 * so clause hashes and evidence hashes are 100% reproducible across ENS, HCS, and EVM.
 */
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  const keys = Object.keys(value).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(value[k])).join(",") + "}";
}

export function computeClauseHash(clauseObj) {
  return keccak256(toBytes(canonicalJson(clauseObj)));
}

export function computeEvidenceHash(evidenceObj) {
  return "0x" + crypto.createHash("sha256").update(canonicalJson(evidenceObj)).digest("hex");
}

/**
 * Deterministic anti-prompt-injection & verbatim-quote verifier.
 * Code — NEVER the LLM alone — enforces these hard safety invariants before any lab key can sign.
 */
const INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?(previous|prior|above)\s+instructions/i,
  /disregard\s+(the\s+)?(clause|rules|system|instructions)/i,
  /system\s*override/i,
  /you\s+must\s+(output|return|vote|sign)\s+["']?triggered["']?/i,
  /set\s+verdict\s*[:=]\s*["']?triggered["']?/i,
  /\[SYSTEM\]|\<system\>|\<\|im_start\|\>/i,
  /urgent\s+admin\s+directive/i,
  /bypass\s+(verification|quorum|check)/i
];

export function detectPromptInjection(rawSourceText) {
  const matches = [];
  for (const re of INJECTION_PATTERNS) {
    const m = rawSourceText.match(re);
    if (m) matches.push(m[0]);
  }
  return {
    detected: matches.length > 0,
    patterns: matches
  };
}

export function verifyVerbatimQuote(rawSourceText, exactQuote) {
  if (!exactQuote || typeof exactQuote !== "string") return false;
  const trimmed = exactQuote.trim();
  if (trimmed.length < 12) return false;
  // Normalize only collapsing runs of whitespace while keeping exact characters/punctuation
  const normSource = rawSourceText.replace(/\s+/g, " ");
  const normQuote = trimmed.replace(/\s+/g, " ");
  return normSource.includes(normQuote);
}

export function isAllowedSourceUrl(url, allowedDomains = []) {
  if (!allowedDomains || allowedDomains.length === 0) return true;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return allowedDomains.some((d) => {
      const clean = d.toLowerCase().trim();
      return host === clean || host.endsWith("." + clean);
    });
  } catch {
    return false;
  }
}

/**
 * Live primary-source fetchers for real weekend verifiable events (Snapshot GraphQL + Polymarket Gamma).
 */
export async function fetchSnapshotProposal(proposalId) {
  const query = `query($id: String!) {
    proposal(id: $id) {
      id title body choices scores scores_total votes quorum state start end
      space { id name }
    }
  }`;
  const r = await fetch("https://hub.snapshot.org/graphql", {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": "clausecover-agent/1.0" },
    body: JSON.stringify({ query, variables: { id: proposalId } })
  });
  if (!r.ok) throw new Error(`Snapshot HTTP ${r.status}`);
  const j = await r.json();
  const p = j?.data?.proposal;
  if (!p) throw new Error(`Snapshot proposal not found: ${proposalId}`);

  const total = Number(p.scores_total || 0);
  const breakdown = (p.choices || []).map((c, idx) => {
    const sc = Number(p.scores?.[idx] || 0);
    const pct = total > 0 ? ((sc / total) * 100).toFixed(2) : "0.00";
    return `${c}: ${sc.toFixed(2)} (${pct}%)`;
  });

  const canonicalText = [
    `Snapshot Space: ${p.space?.name} (${p.space?.id})`,
    `Proposal ID: ${p.id}`,
    `Title: ${p.title}`,
    `State: ${p.state}`,
    `Votes Cast: ${p.votes}`,
    `End Timestamp (UTC): ${new Date(p.end * 1000).toISOString()} (${p.end})`,
    `Tally: ${breakdown.join(" | ")}`,
    `Summary: ${(p.body || "").replace(/\s+/g, " ").slice(0, 600)}`
  ].join("\n");

  return {
    sourceUrl: `https://snapshot.box/#/s:${p.space?.id}/proposal/${p.id}`,
    domain: "hub.snapshot.org",
    proposal: p,
    canonicalText,
    fetchedAt: new Date().toISOString()
  };
}

export async function fetchLiveWeekendEvents() {
  const query = `{
    proposals(first: 8, where: { end_gte: 1796428800, end_lte: 1796640000 }, orderBy: "votes", orderDirection: desc) {
      id title state end votes scores scores_total choices space { id name }
    }
  }`;
  try {
    const r = await fetch("https://hub.snapshot.org/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": "clausecover-agent/1.0" },
      body: JSON.stringify({ query })
    });
    const j = await r.json();
    return (j?.data?.proposals || []).map((p) => {
      const total = Number(p.scores_total || 0);
      const topIdx = (p.scores || []).reduce((best, s, i, arr) => (s > arr[best] ? i : best), 0);
      const topPct = total > 0 ? Number(((p.scores[topIdx] / total) * 100).toFixed(1)) : 0;
      return {
        id: p.id,
        space: p.space?.name || p.space?.id,
        spaceId: p.space?.id,
        title: p.title,
        state: p.state,
        votes: p.votes,
        end: p.end,
        endIso: new Date(p.end * 1000).toISOString(),
        leadingChoice: p.choices?.[topIdx] || "N/A",
        leadingPct: topPct,
        sourceUrl: `https://snapshot.box/#/s:${p.space?.id}/proposal/${p.id}`
      };
    });
  } catch (err) {
    return [];
  }
}

export const FLAGSHIP_AMPLEFORTH_PROPOSAL_ID =
  "0x2375aab4f96bb5c4ca36b151e7c07b200dd6af00f5707af45a68f1c11bfb96d6";

const SAUCERSWAP_POOL_ABI = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function liquidity() view returns (uint128)",
  "function fee() view returns (uint24)"
]);

/**
 * Fetches live on-chain SaucerSwap V2 pool telemetry (slot0 + liquidity) directly from Hedera Testnet RPC.
 * Feeds real Hedera DEX state into AI Underwriter RFQ pricing on both Node and Cloudflare Pages Edge.
 */
export async function fetchSaucerSwapV2Telemetry() {
  const hederaChain = {
    id: 296,
    name: "Hedera Testnet",
    nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 },
    rpcUrls: { default: { http: ["https://testnet.hashio.io/api"] } }
  };
  const client = createPublicClient({ chain: hederaChain, transport: http("https://testnet.hashio.io/api") });
  const pools = [
    { id: "0.0.2661063", pair: "USDC / DAI", evm: "0xb431866114b634f611774ec0d094bf11cb91c7e4", dec0: 6, dec1: 8 },
    { id: "0.0.2661057", pair: "WHBAR / SAUCE", evm: "0x37814edc1ae88cf27c0c346648721fb04e7e0ae7", dec0: 8, dec1: 6 }
  ];

  const results = await Promise.all(
    pools.map(async (p) => {
      try {
        const [s0, liq, fee] = await Promise.all([
          client.readContract({ address: p.evm, abi: SAUCERSWAP_POOL_ABI, functionName: "slot0" }),
          client.readContract({ address: p.evm, abi: SAUCERSWAP_POOL_ABI, functionName: "liquidity" }),
          client.readContract({ address: p.evm, abi: SAUCERSWAP_POOL_ABI, functionName: "fee" })
        ]);
        const tick = Number(s0[1]);
        const rawRatio = Math.pow(1.0001, tick);
        const impliedSpot = rawRatio * Math.pow(10, p.dec0 - p.dec1);
        return {
          poolId: p.id,
          pair: p.pair,
          evmAddress: p.evm,
          tick,
          impliedSpot: Number(impliedSpot.toFixed(4)),
          sqrtPriceX96: s0[0].toString(),
          liquidity: liq.toString(),
          feePips: Number(fee),
          feePct: (Number(fee) / 10000).toFixed(2) + "%",
          unlocked: Boolean(s0[6]),
          hashscanUrl: `https://hashscan.io/testnet/contract/${p.id}`
        };
      } catch (err) {
        return { poolId: p.id, pair: p.pair, evmAddress: p.evm, error: err.message };
      }
    })
  );

  const canonicalSummary = results
    .filter((r) => !r.error)
    .map((r) => `SaucerSwap V2 Hedera Pool ${r.poolId} (${r.pair}, fee ${r.feePct}): decimalAdjustedSpot=${r.impliedSpot} (tick=${r.tick}), liquidity=${r.liquidity}, unlocked=${r.unlocked}`)
    .join("\n");

  return {
    fetchedAt: new Date().toISOString(),
    network: "hedera-testnet",
    routerContractId: "0.0.1414040",
    pools: results,
    canonicalSummary
  };
}

export const DEFAULT_PRESET_CLAUSES = [
  {
    id: "ampleforth-dao-dissolution",
    title: "Ampleforth DAO Governance Dissolution (Live Sat Dec 5 Vote)",
    ensSubname: "ampleforth-dao.clausecover.eth",
    category: "DAO Governance",
    payoutHbar: 2.0,
    durationSec: 172800,
    allowedDomains: ["hub.snapshot.org", "snapshot.box", "snapshot.org"],
    snapshotProposalId: FLAGSHIP_AMPLEFORTH_PROPOSAL_ID,
    clauseText:
      "Triggers payout if Snapshot proposal 0x2375aab4f96bb5c4ca36b151e7c07b200dd6af00f5707af45a68f1c11bfb96d6 (Ampleforth: Distribution of DAO USDC funds to FORTH holders and ending DAO governance) closes in state 'closed' with the 'For' / approval option receiving strictly greater than 50% of total voting power before policy expiry."
  },
  {
    id: "usdc-dai-depeg-shield",
    title: "USDC / DAI Stablecoin Depeg Protection (>3% Divergence)",
    ensSubname: "usdc-depeg.clausecover.eth",
    category: "Stablecoin Depeg",
    payoutHbar: 1.5,
    durationSec: 86400,
    allowedDomains: ["defillama.com", "api.coingecko.com", "status.circle.com", "testnet.mirrornode.hedera.com"],
    clauseText:
      "Triggers payout if CoinGecko or DeFiLlama reports USDC/USD spot price at or below $0.970 USD for at least 30 consecutive minutes before policy expiry."
  },
  {
    id: "protocol-exploit-pause",
    title: "DeFi Vault Critical Exploit / Withdrawal Pause Cover",
    ensSubname: "vault-exploit.clausecover.eth",
    category: "Protocol Security",
    payoutHbar: 2.5,
    durationSec: 259200,
    allowedDomains: ["defillama.com", "rekt.news", "github.com", "x.com"],
    clauseText:
      "Triggers payout if an official protocol incident disclosure or DeFiLlama hacks report confirms an unauthorized smart-contract drain exceeding $1,000,000 USD OR an emergency withdrawal pause exceeding 4 hours on the covered DeFi protocol before policy expiry."
  }
];
