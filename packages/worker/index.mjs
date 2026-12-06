import {
  parseUnits,
  formatUnits,
  createPublicClient,
  createWalletClient,
  http,
  fallback,
  keccak256,
  encodePacked,
  decodeEventLog,
  parseAbi
} from "viem";
import { sepolia } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";
import { z } from "zod";

import hederaDep from "../../deployments/hedera-testnet.json" with { type: "json" };
import sepoliaDep from "../../deployments/sepolia-v4.json" with { type: "json" };
import sepoliaEnsDep from "../../deployments/sepolia-ens.json" with { type: "json" };
import { POLICY_VAULT_V2_ABI as POLICY_VAULT_ABI, CLAUSECOVER_HOOK_ABI, CLAUSECOVER_V4_ROUTER_ABI } from "../core/abis.mjs";
import {
  buildCanonicalClauseObject,
  computeCanonicalClauseHash,
  detectPromptInjection,
  fetchSnapshotProposal,
  fetchLivePrimarySource,
  fetchSaucerSwapV2Telemetry,
  isAllowedSourceUrl,
  DEFAULT_PRESET_CLAUSES,
  FLAGSHIP_AMPLEFORTH_PROPOSAL_ID,
  normalizePrivateKey
} from "../core/index.mjs";
import { runUnderwriterRfq, UNDERWRITER_DESKS } from "../agents/underwriters.mjs";
import { evaluateClaimTribunal, TRIBUNAL_LABS } from "../agents/tribunal.mjs";
import {
  runAutonomousTreasuryHedge,
  fetchHederaTreasuryPortfolio,
  TREASURY_ACCOUNT_ID,
  buildRootA2aAgentCard,
  buildDeskA2aAgentCard,
  buildMcpManifest
} from "../agents/treasury-hedge.mjs";
import {
  createEnsClients,
  resolveEnsPolicyRoot,
  resolveClauseCoverAgentDirectory,
  resolveUnderwriterEnsOverrides,
  mintPolicySubnameOnSepolia,
  buildCanonicalEnsRecords,
  HEDERA_ERC8004_REGISTRY_REF
} from "../ens/index.mjs";

const HEDERA_TESTNET_CHAIN = {
  id: 296,
  name: "Hedera Testnet",
  nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 },
  rpcUrls: { default: { http: ["https://testnet.hashio.io/api"] } }
};

const POOL_MANAGER_EVENTS_ABI = parseAbi([
  "event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)"
]);

const MIRROR_NODE_BASE = "https://testnet.mirrornode.hedera.com/api/v1";
const HASHSCAN_BASE = "https://hashscan.io/testnet";
const MIN_SQRT_PRICE_PLUS_1 = 4295128740n;
const MAX_SQRT_PRICE_MINUS_1 = 1461446703485210103287273052203988822378723970341n;
const POLICY_STATUS_NAMES = ["NONE", "ACTIVE", "PAID_OUT", "EXPIRED_REFUNDED"];
const RISK_STATE_NAMES = ["CALM", "ELEVATED", "TRIGGERED"];
const ALLOWED_ORIGINS = new Set([
  "https://clausecover.pages.dev",
  "http://localhost:4030",
  "http://127.0.0.1:4030"
]);

// Per-isolate rate limits (LLM calls per minute per IP + on-chain writes per hour)
const ipLlmTimestamps = new Map();
const onchainWriteTimestamps = [];
const MAX_LLM_PER_MIN_PER_IP = 20;
const MAX_ONCHAIN_WRITES_PER_HOUR = 18;

function allowLlmForIp(ip) {
  const now = Date.now();
  if (ipLlmTimestamps.size > 512) {
    for (const [k, v] of ipLlmTimestamps.entries()) {
      if (!v.length || now - v[v.length - 1] > 60_000) ipLlmTimestamps.delete(k);
    }
  }
  const arr = (ipLlmTimestamps.get(ip) || []).filter((t) => now - t < 60_000);
  if (arr.length >= MAX_LLM_PER_MIN_PER_IP) return false;
  arr.push(now);
  ipLlmTimestamps.set(ip, arr);
  return true;
}

function canWriteOnchain() {
  const now = Date.now();
  while (onchainWriteTimestamps.length && now - onchainWriteTimestamps[0] > 3_600_000) {
    onchainWriteTimestamps.shift();
  }
  return onchainWriteTimestamps.length < MAX_ONCHAIN_WRITES_PER_HOUR;
}

function recordOnchainWrite() {
  onchainWriteTimestamps.push(Date.now());
}

// Strict finite numeric parser that never throws TypeError on { toString: null } and never coerces null/""/false/[] to 0
const safeNumber = () =>
  z.preprocess(
    (v) => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN),
    z.number().finite()
  );

const DOMAIN_TOKEN_SCHEMA = z
  .string()
  .trim()
  .toLowerCase()
  .max(128)
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, "Invalid public hostname");

// Strict Zod schemas for every POST endpoint
const RfqSchema = z.object({
  clauseText: z.string().trim().min(15, "Clause must be at least 15 characters").max(2000),
  payoutHbar: safeNumber().pipe(z.number().min(0.1).max(0.5)).optional().default(0.25),
  durationSec: safeNumber().pipe(z.number().int().min(60).max(604_800)).optional().default(86_400),
  allowedDomains: z.array(DOMAIN_TOKEN_SCHEMA).max(12).optional().default([]),
  snapshotProposalId: z.string().trim().max(128).nullable().optional()
});

const BindSchema = z.object({
  clauseText: z.string().trim().min(15, "Clause must be at least 15 characters").max(2000),
  payoutHbar: safeNumber().pipe(z.number().min(0.1).max(0.5)),
  premiumHbar: safeNumber().pipe(z.number().positive().max(0.45)),
  premiumRateBps: safeNumber().pipe(z.number().min(100).max(8800)).optional(),
  durationSec: safeNumber().pipe(z.number().int().min(60).max(604_800)).optional().default(3600),
  allowedDomains: z.array(DOMAIN_TOKEN_SCHEMA).min(1, "At least one trusted HTTPS source domain is required").max(12),
  winningDeskId: z.string().trim().max(64).optional().default("actuary"),
  winningDeskName: z.string().trim().max(128).optional().default("AI Underwriter"),
  mintEnsSubname: z.boolean().optional().default(true)
});

const TribunalSchema = z.object({
  policyId: safeNumber().pipe(z.number().int().min(1).max(10_000)).optional().default(3),
  clauseText: z.string().trim().min(10).max(2000),
  allowedDomains: z.array(DOMAIN_TOKEN_SCHEMA).min(1).max(12),
  sourceUrl: z.string().trim().url().max(512),
  rawSourceText: z.string().max(16_000).optional().default(""),
  fetchMode: z.enum(["sandbox", "live"]).optional().default("sandbox"),
  snapshotProposalId: z.string().trim().max(128).nullable().optional(),
  executeOnChain: z.boolean().optional().default(false),
  relayV4Shield: z.boolean().optional().default(false)
});

const V4SurgeSchema = z.object({
  targetState: safeNumber().pipe(z.number().int().min(0).max(2))
});

const V4SwapSchema = z.object({
  direction: z.enum(["toxic", "counterflow"]).optional().default("toxic"),
  amountInTokens: safeNumber().pipe(z.number().min(1).max(25)).optional().default(25)
});

const AgentHedgeSchema = z.object({
  executeSwap: z.boolean().optional().default(true)
});

const ENS_NAME_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const SAFE_POLICY_ENS_RE = /^policy-\d+\.clausecover\.eth$/i;
const DESK_NAME_BY_AGENT_ID = {
  267: "Actuary Vault",
  268: "QuantDesk Pricer",
  269: "EventDesk Contrarian"
};

function tinybarsToHbarStr(tb) {
  return (Number(BigInt(tb || 0n)) / 1e8).toFixed(4);
}
function hbarToTinybars(h) {
  return BigInt(Math.round(Number(h) * 1e8));
}
function tinybarsToWeibars(tb) {
  return BigInt(tb) * 10_000_000_000n;
}

const PAGES_PREVIEW_ORIGIN_RE = /^https:\/\/[a-z0-9-]+\.clausecover\.pages\.dev$/;

function corsHeaders(request) {
  const pathname = request ? new URL(request.url).pathname : "";
  // Public read-only ENSIP-26 discovery & MCP endpoints allow cross-origin browser MCP clients/inspectors
  if (
    pathname === "/api/mcp" ||
    pathname === "/.well-known/agent.json" ||
    pathname === "/.well-known/agent-card.json" ||
    /^\/api\/agents\/[a-z0-9-]+\/(a2a|registration)\.json$/i.test(pathname)
  ) {
    return {
      "Access-Control-Allow-Origin": "*",
      Vary: "Origin"
    };
  }
  const origin = request?.headers?.get("Origin") || "";
  const allow =
    ALLOWED_ORIGINS.has(origin) || PAGES_PREVIEW_ORIGIN_RE.test(origin)
      ? origin
      : "https://clausecover.pages.dev";
  return {
    "Access-Control-Allow-Origin": allow,
    Vary: "Origin"
  };
}

function jsonRes(data, status = 200, request = null) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...corsHeaders(request)
    }
  });
}

function checkMutationGuard(request) {
  const ct = (request.headers.get("Content-Type") || "").toLowerCase();
  if (!ct.includes("application/json")) {
    return "Content-Type must be application/json";
  }
  const origin = request.headers.get("Origin");
  if (origin && !ALLOWED_ORIGINS.has(origin) && !PAGES_PREVIEW_ORIGIN_RE.test(origin)) {
    return `Origin not allowed: ${origin}`;
  }
  return null;
}

async function parseJsonBody(request, schema) {
  const lenHeader = Number(request.headers.get("Content-Length") || 0);
  if (lenHeader > 131_072) {
    return { error: "Request body exceeds 128 KB limit", status: 413 };
  }
  let text;
  try {
    text = await request.text();
  } catch {
    return { error: "Unable to read request body", status: 400 };
  }
  if (new TextEncoder().encode(text).length > 131_072) {
    return { error: "Request body exceeds 128 KB limit", status: 413 };
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return { error: "Malformed JSON request body", status: 400 };
  }
  let check;
  try {
    check = schema.safeParse(raw);
  } catch {
    return { error: "Invalid request payload types", status: 400 };
  }
  if (!check.success) {
    const msg = check.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ");
    return { error: msg, status: 400 };
  }
  return { data: check.data };
}

function sanitizeServerError(err) {
  const raw = err?.shortMessage || err?.message || String(err || "Internal server error");
  return String(raw).replace(/https?:\/\/[^\s"'<>]+/gi, "[endpoint]").slice(0, 260);
}

function decodeBase64Utf8(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder("utf-8").decode(bytes);
}

async function fetchHcsMessages(topicId, limit = 20) {
  const r = await fetch(`${MIRROR_NODE_BASE}/topics/${topicId}/messages?limit=${limit}&order=desc`, {
    signal: AbortSignal.timeout(8_000)
  });
  if (!r.ok) throw new Error(`Mirror Node HCS HTTP ${r.status}`);
  const j = await r.json();
  return (j.messages || []).map((m) => {
    let parsed = null;
    try {
      parsed = JSON.parse(decodeBase64Utf8(m.message));
    } catch {
      parsed = { raw: m.message };
    }
    return {
      sequenceNumber: m.sequence_number,
      consensusTimestamp: m.consensus_timestamp,
      payload: parsed
    };
  });
}

function makeSepoliaClients(deployerKey, env = null) {
  const rpcList = [];
  if (env?.SEPOLIA_RPC_URL && /^https:\/\//i.test(env.SEPOLIA_RPC_URL)) {
    rpcList.push(http(env.SEPOLIA_RPC_URL, { retryCount: 1, timeout: 8_000 }));
  }
  rpcList.push(
    http("https://ethereum-sepolia-rpc.publicnode.com", { retryCount: 2, timeout: 8_000 }),
    http("https://sepolia.gateway.tenderly.co", { retryCount: 2, timeout: 8_000 })
  );
  const transport = fallback(rpcList);
  const publicClient = createPublicClient({
    chain: sepolia,
    batch: { multicall: { batchSize: 4096, wait: 16 } },
    transport
  });
  const walletClient = deployerKey
    ? createWalletClient({ account: privateKeyToAccount(normalizePrivateKey(deployerKey)), chain: sepolia, transport })
    : null;
  return { publicClient, walletClient };
}

function buildAgentRegistrationJson(deskId, appUrl = "https://clausecover.pages.dev") {
  const desk = UNDERWRITER_DESKS.find((d) => d.id === deskId);
  const ercEntry = (hederaDep.erc8004?.agents || []).find((a) => a.deskId === deskId);
  if (!desk || !ercEntry) return null;
  return {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: desk.name,
    description: desk.strategy,
    ensName: desk.ensName,
    active: true,
    services: [
      { name: "MCP", endpoint: `${appUrl}/api/mcp`, version: "2024-11-05" },
      { name: "A2A", endpoint: `${appUrl}/api/agents/${desk.id}/a2a.json`, version: "1.0.0" },
      { name: "ENS", endpoint: desk.ensName, version: "v1" },
      { name: "ENS", endpoint: "clausecover.eth", version: "v2", scope: "protocol-root" },
      { name: "ENSv2", endpoint: `https://explorer.ens.domains/${desk.ensName}`, version: "v2" }
    ],
    registrations: [
      {
        agentId: ercEntry.agentId,
        agentRegistry: HEDERA_ERC8004_REGISTRY_REF
      }
    ],
    model: `${desk.lab}/${desk.model}`,
    riskLoadingMultiplier: desk.riskLoadingMultiplier
  };
}

async function loadOnchainSessionPolicies(hederaClient, vaultEvm, knownNextId = null, knownP5 = null) {
  try {
    const nextId =
      knownNextId != null
        ? Number(knownNextId)
        : Number(
            await hederaClient.readContract({
              address: vaultEvm,
              abi: POLICY_VAULT_ABI,
              functionName: "nextPolicyId"
            })
          );
    const latestId = nextId - 1;
    // Cap to latest 6 session policies to stay well within Cloudflare Workers 50-subrequest limit
    const startId = Math.max(5, latestId - 5);
    if (latestId < startId) return [];
    const expectedUw = hederaDep.actors.underwriter.evmAddress.toLowerCase();
    const ids = [];
    for (let id = startId; id <= latestId; id++) ids.push(id);
    const results = await Promise.all(
      ids.map((id) => {
        if (id === 5 && knownP5) return Promise.resolve({ id: 5, p: knownP5 });
        return hederaClient
          .readContract({
            address: vaultEvm,
            abi: POLICY_VAULT_ABI,
            functionName: "getPolicy",
            args: [BigInt(id)]
          })
          .then((p) => ({ id, p }))
          .catch(() => null);
      })
    );
    const items = [];
    for (const row of results) {
      if (!row) continue;
      const { id, p } = row;
      if (String(p.underwriter || "").toLowerCase() !== expectedUw) continue;
      const expectedEns = `policy-${id}.clausecover.eth`;
      const safeEns = String(p.ensPolicyName || "").toLowerCase() === expectedEns ? expectedEns : expectedEns;
      items.push({
        policyId: id,
        status: POLICY_STATUS_NAMES[Number(p.status)] || "ACTIVE",
        ensPolicyName: safeEns,
        clauseHash: p.clauseHash,
        payoutHbar: Number(tinybarsToHbarStr(p.payoutAmount)),
        premiumHbar: Number(tinybarsToHbarStr(p.premiumPaid)),
        expiry: Number(p.expiry),
        settlementRail: id === 5 ? "HEDERA_V2_NESTED_KEYLIST_ACTIVE" : "HEDERA_EVM_EDGE_SANDBOX",
        winningDesk: DESK_NAME_BY_AGENT_ID[Number(p.underwriterAgentId)] || "AI Underwriter",
        hashscanVaultUrl: `${HASHSCAN_BASE}/contract/${hederaDep.policyVault.contractId}`,
        ensExplorerUrl: `https://explorer.ens.domains/${safeEns}`
      });
    }
    return items.reverse();
  } catch {
    return [];
  }
}

async function readLiveV4HookState(sepoliaClient) {
  const hookAddr = sepoliaDep.clauseCoverHook.address;
  const poolId = sepoliaDep.v4Pool.poolId;
  const [shield, effState, toxicPreview, counterPreview] = await Promise.all([
    sepoliaClient.readContract({ address: hookAddr, abi: CLAUSECOVER_HOOK_ABI, functionName: "getPoolShield", args: [poolId] }),
    sepoliaClient.readContract({ address: hookAddr, abi: CLAUSECOVER_HOOK_ABI, functionName: "effectiveState", args: [poolId] }),
    sepoliaClient.readContract({ address: hookAddr, abi: CLAUSECOVER_HOOK_ABI, functionName: "previewSwapFee", args: [poolId, true] }),
    sepoliaClient.readContract({ address: hookAddr, abi: CLAUSECOVER_HOOK_ABI, functionName: "previewSwapFee", args: [poolId, false] })
  ]);
  const stateNum = Number(effState);
  const toxicFeePips = Number(toxicPreview[0]);
  const counterFeePips = Number(counterPreview[0]);
  return {
    stateNum,
    state: RISK_STATE_NAMES[stateNum] || "CALM",
    activeFeePips: toxicFeePips,
    activeFeePct: (toxicFeePips / 10000).toFixed(2) + "%",
    counterFlowFeePips: counterFeePips,
    counterFlowFeePct: (counterFeePips / 10000).toFixed(2) + "%",
    toxicZeroForOne: Boolean(shield.toxicZeroForOne),
    surgeExpiresAt: Number(shield.surgeExpiresAt),
    surgeTtlSec: Number(shield.surgeTtl),
    nonce: Number(shield.nonce),
    lastHcsSequence: Number(shield.lastHcsSequence),
    clauseHash: shield.clauseHash,
    ensPolicyName: shield.ensPolicyName,
    swapsGuarded: sepoliaDep.v4Pool.swapsGuarded,
    surgeSwapsProtected: sepoliaDep.v4Pool.surgeSwapsProtected
  };
}

async function signAndRelayV4Quorum({
  targetState,
  evidenceHash,
  hcsSequence,
  signerKeys,
  deployerKey,
  expectedClauseHash = null,
  env = null
}) {
  const { publicClient, walletClient } = makeSepoliaClients(deployerKey, env);
  const hookAddr = sepoliaDep.clauseCoverHook.address;
  const poolId = sepoliaDep.v4Pool.poolId;

  const [shield, effState] = await Promise.all([
    publicClient.readContract({ address: hookAddr, abi: CLAUSECOVER_HOOK_ABI, functionName: "getPoolShield", args: [poolId] }),
    publicClient.readContract({ address: hookAddr, abi: CLAUSECOVER_HOOK_ABI, functionName: "effectiveState", args: [poolId] })
  ]);
  if (expectedClauseHash && String(expectedClauseHash).toLowerCase() !== String(shield.clauseHash).toLowerCase()) {
    return {
      skipped: true,
      clauseHashMismatch: true,
      reason: `Evaluated clauseHash (${String(expectedClauseHash).slice(0, 12)}...) does not match pool bound clauseHash (${String(shield.clauseHash).slice(0, 12)}...); use Tab 03 manual regime control for sandbox simulation.`
    };
  }
  if (Number(effState) === targetState) {
    return { skipped: true, reason: `Pool already in ${RISK_STATE_NAMES[targetState]} state`, state: RISK_STATE_NAMES[targetState] };
  }

  const nextHcsSeq = BigInt(Math.max(Number(hcsSequence || 1), Number(shield.lastHcsSequence || 0)));
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 900);
  const domain = { name: "ClauseCoverHook", version: "2", chainId: 11155111, verifyingContract: hookAddr };
  const types = {
    ClauseCoverAlert: [
      { name: "poolId", type: "bytes32" },
      { name: "newState", type: "uint8" },
      { name: "clauseHash", type: "bytes32" },
      { name: "evidenceHash", type: "bytes32" },
      { name: "hcsSequence", type: "uint64" },
      { name: "nonce", type: "uint64" },
      { name: "deadline", type: "uint64" }
    ]
  };
  const message = {
    poolId,
    newState: targetState,
    clauseHash: shield.clauseHash,
    evidenceHash,
    hcsSequence: nextHcsSeq,
    nonce: shield.nonce,
    deadline
  };

  const acct0 = privateKeyToAccount(normalizePrivateKey(signerKeys[0]));
  const acct1 = privateKeyToAccount(normalizePrivateKey(signerKeys[1]));
  const sig0 = await acct0.signTypedData({ domain, types, primaryType: "ClauseCoverAlert", message });
  const sig1 = await acct1.signTypedData({ domain, types, primaryType: "ClauseCoverAlert", message });

  const txHash = await walletClient.writeContract({
    address: hookAddr,
    abi: CLAUSECOVER_HOOK_ABI,
    functionName: "updatePoolRiskWithQuorum",
    args: [poolId, targetState, shield.clauseHash, evidenceHash, nextHcsSeq, deadline, [sig0, sig1]],
    gas: 220_000n
  });
  const rcpt = await publicClient.waitForTransactionReceipt({ hash: txHash, pollingInterval: 6_000 });
  if (rcpt.status !== "success") {
    throw new Error(`ClauseCoverHook.updatePoolRiskWithQuorum reverted (tx=${txHash})`);
  }
  return {
    skipped: false,
    txHash,
    etherscanTxUrl: `https://sepolia.etherscan.io/tx/${txHash}`,
    newState: RISK_STATE_NAMES[targetState],
    toxicFeePct: targetState === 2 ? "1.50%" : targetState === 1 ? "0.30%" : "0.05%",
    counterFlowFeePct: "0.05%",
    hcsSequence: Number(nextHcsSeq),
    gasUsed: rcpt.gasUsed.toString(),
    signers: [acct0.address, acct1.address]
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const clientIp = request.headers.get("CF-Connecting-IP") || "local";

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          ...corsHeaders(request),
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version"
        }
      });
    }

    const hederaClient = createPublicClient({
      chain: HEDERA_TESTNET_CHAIN,
      transport: http("https://testnet.hashio.io/api", { retryCount: 2, retryDelay: 350, timeout: 8_000 })
    });
    const { publicClient: sepoliaClient } = makeSepoliaClients(null, env);

    try {
      // =====================================================================
      // GET /.well-known/agent.json & /api/agents/:deskId/a2a.json (ENSIP-26 A2A!)
      // =====================================================================
      if ((pathname === "/.well-known/agent.json" || pathname === "/.well-known/agent-card.json") && (request.method === "GET" || request.method === "HEAD")) {
        return jsonRes(buildRootA2aAgentCard("https://clausecover.pages.dev"), 200, request);
      }
      const a2aMatch = pathname.match(/^\/api\/agents\/([a-z0-9-]+)\/a2a\.json$/i);
      if (a2aMatch && (request.method === "GET" || request.method === "HEAD")) {
        const card = buildDeskA2aAgentCard(a2aMatch[1].toLowerCase(), "https://clausecover.pages.dev");
        if (!card) return jsonRes({ ok: false, error: "Unknown agent desk" }, 404, request);
        return jsonRes(card, 200, request);
      }

      // =====================================================================
      // GET / HEAD / POST /api/mcp (ENSIP-26 Working MCP JSON-RPC 2.0 Server!)
      // =====================================================================
      if (pathname === "/api/mcp" && (request.method === "GET" || request.method === "HEAD")) {
        return jsonRes(buildMcpManifest("https://clausecover.pages.dev"), 200, request);
      }
      if (pathname === "/api/mcp" && request.method === "POST") {
        // Public read-only ENSIP-26 MCP endpoint: require JSON content-type (blocks simple form CSRF) while allowing browser MCP inspectors
        const ct = (request.headers.get("Content-Type") || "").toLowerCase();
        if (!ct.includes("application/json")) {
          return jsonRes({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Content-Type must be application/json" } }, 403, request);
        }
        const lenHeader = Number(request.headers.get("Content-Length") || 0);
        if (lenHeader > 65_536) return jsonRes({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Body too large" } }, 413, request);
        let rawText;
        let rpc;
        try {
          rawText = await request.text();
          if (new TextEncoder().encode(rawText).byteLength > 65_536) {
            return jsonRes({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Body too large" } }, 413, request);
          }
          rpc = JSON.parse(rawText);
        } catch {
          return jsonRes({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400, request);
        }
        const validRpcId =
          rpc && (rpc.id === undefined || rpc.id === null || typeof rpc.id === "string" || (typeof rpc.id === "number" && Number.isFinite(rpc.id)));
        if (!rpc || typeof rpc !== "object" || Array.isArray(rpc) || rpc.jsonrpc !== "2.0" || typeof rpc.method !== "string" || !validRpcId) {
          return jsonRes({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" } }, 400, request);
        }
        const id = rpc.id ?? null;
        const method = rpc.method;
        const manifest = buildMcpManifest("https://clausecover.pages.dev");
        if (method === "notifications/initialized" || method === "notifications/cancelled") {
          if (rpc.id === undefined) {
            return new Response(null, { status: 202, headers: corsHeaders(request) });
          }
          return jsonRes({ jsonrpc: "2.0", id, result: {} }, 200, request);
        }
        if (method === "ping") {
          return jsonRes({ jsonrpc: "2.0", id, result: {} }, 200, request);
        }
        if (method === "initialize") {
          return jsonRes(
            {
              jsonrpc: "2.0",
              id,
              result: {
                protocolVersion: manifest.protocolVersion,
                capabilities: { tools: {} },
                serverInfo: { name: manifest.name, version: manifest.version }
              }
            },
            200,
            request
          );
        }
        if (method === "tools/list") {
          return jsonRes({ jsonrpc: "2.0", id, result: { tools: manifest.tools } }, 200, request);
        }
        if (method === "tools/call") {
          const toolName = rpc?.params?.name;
          const rawArgs = rpc?.params?.arguments;
          if (rawArgs !== undefined && (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs))) {
            return jsonRes({ jsonrpc: "2.0", id, error: { code: -32602, message: "Tool arguments must be a JSON object" } }, 400, request);
          }
          const args = rawArgs || {};
          if (typeof toolName !== "string") {
            return jsonRes({ jsonrpc: "2.0", id, error: { code: -32602, message: "Tool name must be a string" } }, 400, request);
          }
          try {
            if (toolName === "resolve_ens_agent") {
              if (!allowLlmForIp(clientIp)) {
                return jsonRes({ jsonrpc: "2.0", id, error: { code: -32000, message: "Rate limit exceeded" } }, 429, request);
              }
              if (args.name !== undefined && typeof args.name !== "string") {
                return jsonRes({ jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid ENS name type" } }, 400, request);
              }
              const target = (args.name || "actuary.clausecover.eth").trim().toLowerCase();
              if (!ENS_NAME_RE.test(target) || target.length > 253) {
                return jsonRes({ jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid ENS name" } }, 400, request);
              }
              const resolved = await resolveEnsPolicyRoot(target, "sepolia", createEnsClients(env.SEPOLIA_RPC_URL), {
                registrationResolver: (deskId) => buildAgentRegistrationJson(deskId)
              });
              return jsonRes(
                { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(resolved) }] } },
                200,
                request
              );
            }
            if (toolName === "get_vault_status") {
              if (!allowLlmForIp(clientIp)) {
                return jsonRes({ jsonrpc: "2.0", id, error: { code: -32000, message: "Rate limit exceeded" } }, 429, request);
              }
              const vaultEvm = hederaDep.policyVault.evmAddress;
              const uwEvm = hederaDep.actors.underwriter.evmAddress;
              const [gasTank, uwStats, hookLive] = await Promise.all([
                hederaClient.readContract({ address: vaultEvm, abi: POLICY_VAULT_ABI, functionName: "availableGasTank" }),
                hederaClient.readContract({ address: vaultEvm, abi: POLICY_VAULT_ABI, functionName: "getUnderwriterStats", args: [uwEvm] }),
                readLiveV4HookState(sepoliaClient)
              ]);
              const snap = {
                vaultContractId: hederaDep.policyVault.contractId,
                activeExposureHbar: tinybarsToHbarStr(uwStats.activeExposure),
                availableGasTankHbar: tinybarsToHbarStr(gasTank),
                v4Hook: hookLive
              };
              return jsonRes(
                { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(snap) }] } },
                200,
                request
              );
            }
            if (toolName === "quote_clause") {
              if (!allowLlmForIp(clientIp)) {
                return jsonRes({ jsonrpc: "2.0", id, error: { code: -32000, message: "Rate limit exceeded" } }, 429, request);
              }
              let check;
              try {
                check = RfqSchema.safeParse(args);
              } catch {
                return jsonRes({ jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid quote_clause arguments" } }, 400, request);
              }
              if (!check.success) {
                return jsonRes({ jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid quote_clause arguments" } }, 400, request);
              }
              const snapId = check.data.snapshotProposalId && /^(0x[a-fA-F0-9]{64}|Qm[a-zA-Z0-9]{44}|bafy[a-zA-Z0-9]{40,})$/.test(check.data.snapshotProposalId)
                ? check.data.snapshotProposalId
                : null;
              const [ensOverrides, saucer, snapLive] = await Promise.all([
                resolveUnderwriterEnsOverrides(createEnsClients(env.SEPOLIA_RPC_URL).sepoliaClient).catch(() => null),
                fetchSaucerSwapV2Telemetry().catch(() => null),
                snapId ? fetchSnapshotProposal(snapId).catch(() => null) : Promise.resolve(null)
              ]);
              const canonicalObj = buildCanonicalClauseObject({
                clauseText: check.data.clauseText,
                allowedDomains: check.data.allowedDomains
              });
              const liveParts = [];
              if (saucer?.canonicalSummary) liveParts.push(`Live Hedera SaucerSwap V2 Telemetry:\n${saucer.canonicalSummary}`);
              if (snapLive?.canonicalText) liveParts.push(`Live Snapshot Governance Feed:\n${snapLive.canonicalText}`);
              const rfq = await runUnderwriterRfq({
                clauseText: canonicalObj.clauseText,
                payoutHbar: check.data.payoutHbar,
                durationSec: check.data.durationSec,
                allowedDomains: canonicalObj.allowedDomains,
                liveContextText: liveParts.join("\n\n"),
                ensOverrides,
                apiKey: env.OPENCODE_GO_API_KEY
              });
              return jsonRes(
                { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(rfq) }] } },
                200,
                request
              );
            }
            return jsonRes({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown tool: ${toolName}` } }, 404, request);
          } catch (toolErr) {
            return jsonRes({ jsonrpc: "2.0", id, error: { code: -32603, message: sanitizeServerError(toolErr) } }, 502, request);
          }
        }
        return jsonRes({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unsupported method: ${method}` } }, 400, request);
      }

      // =====================================================================
      // GET /api/agents/:deskId/registration.json (Valid EIP-8004 Schema!)
      // =====================================================================
      const regMatch = pathname.match(/^\/api\/agents\/([a-z0-9-]+)\/registration\.json$/i);
      if (regMatch && (request.method === "GET" || request.method === "HEAD")) {
        const regDoc = buildAgentRegistrationJson(regMatch[1].toLowerCase(), "https://clausecover.pages.dev");
        if (!regDoc) return jsonRes({ ok: false, error: "Unknown agent desk" }, 404, request);
        return jsonRes(regDoc, 200, request);
      }

      // =====================================================================
      // GET /api/status
      // =====================================================================
      if (pathname === "/api/status" && request.method === "GET") {
        let vaultLive = null;
        let hookLive = null;
        let sessionPolicies = [];
        let saucerSwapLive = null;
        let treasuryPortfolio = null;

        const vaultEvm = hederaDep.policyVault.evmAddress;
        const uwEvm = hederaDep.actors.underwriter.evmAddress;
        const p1Id = BigInt(hederaDep.liveProofs?.policy1_2of3_payout?.policyId || 4);
        const p2Id = BigInt(hederaDep.liveProofs?.policy2_hip1215_auto_expiry?.policyId || 2);
        const p3Id = BigInt(hederaDep.liveProofs?.policy3_flagship_ampleforth_live?.policyId || 3);
        const p5Id = hederaDep.policy5_judging_active_depeg?.policyId
          ? BigInt(hederaDep.policy5_judging_active_depeg.policyId)
          : null;

        // Isolate independent upstream calls via Promise.allSettled so one transient Hashio glitch never blanks the dashboard!
        const [
          nextIdRes,
          feesRes,
          gasTankRes,
          uwStatsRes,
          p1Res,
          p2Res,
          p3Res,
          p5Res,
          ssRes,
          portRes,
          hookRes
        ] = await Promise.allSettled([
          hederaClient.readContract({ address: vaultEvm, abi: POLICY_VAULT_ABI, functionName: "nextPolicyId" }),
          hederaClient.readContract({ address: vaultEvm, abi: POLICY_VAULT_ABI, functionName: "protocolFeesAccrued" }),
          hederaClient.readContract({ address: vaultEvm, abi: POLICY_VAULT_ABI, functionName: "availableGasTank" }),
          hederaClient.readContract({ address: vaultEvm, abi: POLICY_VAULT_ABI, functionName: "getUnderwriterStats", args: [uwEvm] }),
          hederaClient.readContract({ address: vaultEvm, abi: POLICY_VAULT_ABI, functionName: "getPolicy", args: [p1Id] }),
          hederaClient.readContract({ address: vaultEvm, abi: POLICY_VAULT_ABI, functionName: "getPolicy", args: [p2Id] }),
          hederaClient.readContract({ address: vaultEvm, abi: POLICY_VAULT_ABI, functionName: "getPolicy", args: [p3Id] }),
          p5Id
            ? hederaClient.readContract({ address: vaultEvm, abi: POLICY_VAULT_ABI, functionName: "getPolicy", args: [p5Id] })
            : Promise.resolve(null),
          fetchSaucerSwapV2Telemetry(),
          fetchHederaTreasuryPortfolio(TREASURY_ACCOUNT_ID),
          readLiveV4HookState(sepoliaClient)
        ]);

        // Deduplicate nextPolicyId & Policy #5 reads when loading recent session policies (keeps subrequests well below 50!)
        sessionPolicies = await loadOnchainSessionPolicies(
          hederaClient,
          vaultEvm,
          nextIdRes.status === "fulfilled" ? nextIdRes.value : null,
          p5Res.status === "fulfilled" ? p5Res.value : null
        );
        if (ssRes.status === "fulfilled") saucerSwapLive = ssRes.value;
        if (hookRes.status === "fulfilled") hookLive = hookRes.value;
        else hookLive = { error: sanitizeServerError(hookRes.reason) };

        if (
          nextIdRes.status === "fulfilled" &&
          feesRes.status === "fulfilled" &&
          gasTankRes.status === "fulfilled" &&
          uwStatsRes.status === "fulfilled"
        ) {
          const uwStats = uwStatsRes.value;
          const policies = [p1Res, p2Res, p3Res, p5Res]
            .filter((r) => r.status === "fulfilled" && r.value)
            .map((r) => r.value)
            .map((p) => ({
              id: Number(p.id),
              status: POLICY_STATUS_NAMES[Number(p.status)] || String(p.status),
              payoutHbar: tinybarsToHbarStr(p.payoutAmount),
              premiumHbar: tinybarsToHbarStr(p.premiumPaid),
              triggerAttestations: Number(p.triggerAttestations),
              expiry: Number(p.expiry),
              clauseHash: p.clauseHash,
              ensPolicyName: p.ensPolicyName,
              expiryScheduleAddress: p.expiryScheduleAddress
            }));
          vaultLive = {
            totalPoliciesBound: Number(nextIdRes.value) - 1,
            protocolFeesAccruedHbar: tinybarsToHbarStr(feesRes.value),
            availableGasTankHbar: tinybarsToHbarStr(gasTankRes.value),
            underwriterStats: {
              policiesBound: Number(uwStats.policiesBound),
              totalCollateralLockedHbar: tinybarsToHbarStr(uwStats.totalCollateralLocked),
              totalPremiumsEarnedHbar: tinybarsToHbarStr(uwStats.totalPremiumsEarned),
              totalPayoutsMadeHbar: tinybarsToHbarStr(uwStats.totalPayoutsMade),
              activeExposureHbar: tinybarsToHbarStr(uwStats.activeExposure)
            },
            policies
          };
        } else {
          const firstErr = [nextIdRes, feesRes, gasTankRes, uwStatsRes].find((r) => r.status === "rejected");
          vaultLive = { error: sanitizeServerError(firstErr?.reason || "Hedera RPC temporarily unavailable") };
        }

        if (portRes.status === "fulfilled" && portRes.value?.ok) {
          const port = portRes.value;
          const vaultOk = Boolean(vaultLive && !vaultLive.error && vaultLive.underwriterStats);
          const exposureNum = vaultOk ? Number(vaultLive.underwriterStats.activeExposureHbar) : null;
          const whbarSaucePool = saucerSwapLive?.pools?.find((p) => String(p.pair || "").toUpperCase().includes("SAUCE"));
          const usdcDaiPool = saucerSwapLive?.pools?.find((p) => String(p.pair || "").toUpperCase().includes("USDC"));
          const spot = Number(whbarSaucePool?.impliedSpot || 0);
          const usdcSpot = Number(usdcDaiPool?.impliedSpot || 0);
          const usdcDevBps = usdcSpot > 0 ? Math.round(Math.abs(usdcSpot - 1.0) * 10_000) : null;
          const sauceHbarEq = spot > 0 ? port.sauceBalance / spot : null;
          const curRatio =
            sauceHbarEq !== null && exposureNum !== null && exposureNum > 0
              ? Number(((sauceHbarEq / exposureNum) * 100).toFixed(1))
              : null;
          const tgtRatio =
            exposureNum === null
              ? null
              : exposureNum <= 0
              ? 0
              : Math.min(50, 25 + ((usdcDevBps ?? 0) >= 20 ? 10 : 0) + (exposureNum >= 0.4 ? 10 : 0));
          treasuryPortfolio = {
            accountId: port.accountId,
            hbarBalance: port.hbarBalance.toFixed(4),
            sauceBalance: port.sauceBalance.toFixed(4),
            sauceValueInHbar: sauceHbarEq !== null ? Number(sauceHbarEq.toFixed(4)) : null,
            whbarSauceSpot: spot > 0 ? spot : null,
            usdcDaiDeviationBps: usdcDevBps,
            currentHedgeRatioPct: curRatio,
            targetHedgeRatioPct: tgtRatio
          };
        }

        return jsonRes(
          {
            ok: true,
            service: "ClauseCover Cloudflare Pages Full-Stack Engine",
            version: "2.2.0",
            hedera: hederaDep,
            sepolia: sepoliaDep,
            sepoliaEns: sepoliaEnsDep,
            erc8004: hederaDep.erc8004 || null,
            saucerSwapLive,
            treasuryPortfolio,
            vaultLive,
            hookLive,
            underwriterDesks: UNDERWRITER_DESKS,
            tribunalLabs: TRIBUNAL_LABS,
            presetClauses: DEFAULT_PRESET_CLAUSES,
            sessionPolicies
          },
          200,
          request
        );
      }

      // =====================================================================
      // GET /api/events/live
      // =====================================================================
      if (pathname === "/api/events/live" && request.method === "GET") {
        const flagship = await fetchSnapshotProposal(FLAGSHIP_AMPLEFORTH_PROPOSAL_ID).catch(() => null);
        return jsonRes({ ok: true, flagship }, 200, request);
      }

      // =====================================================================
      // GET /api/hcs/messages
      // =====================================================================
      if (pathname === "/api/hcs/messages" && request.method === "GET") {
        const topicId = hederaDep.hcsTopic.topicId;
        try {
          const messages = await fetchHcsMessages(topicId, 20);
          return jsonRes(
            { ok: true, topicId, hashscanTopicUrl: `${HASHSCAN_BASE}/topic/${topicId}`, messages },
            200,
            request
          );
        } catch (err) {
          return jsonRes(
            { ok: false, topicId, hashscanTopicUrl: `${HASHSCAN_BASE}/topic/${topicId}`, messages: [], error: sanitizeServerError(err) },
            502,
            request
          );
        }
      }

      // =====================================================================
      // GET /api/ens/resolve (Supports ANY valid .eth or *.clausecover.eth name!)
      // =====================================================================
      if (pathname === "/api/ens/resolve" && request.method === "GET") {
        const ensName = (url.searchParams.get("name") || "clausecover.eth").trim().toLowerCase().replace(/\.$/, "");
        if (!ensName || ensName.length > 253 || !ENS_NAME_RE.test(ensName)) {
          return jsonRes({ ok: false, error: "Invalid ENS name format" }, 400, request);
        }
        const network = url.searchParams.get("network") || "auto";
        const clients = createEnsClients();
        const [resolved, agentDirectory] = await Promise.all([
          resolveEnsPolicyRoot(ensName, network, clients, {
            registrationResolver: (deskId) => buildAgentRegistrationJson(deskId)
          }),
          ensName === "clausecover.eth"
            ? resolveClauseCoverAgentDirectory(clients.sepoliaClient).catch(() => [])
            : Promise.resolve([])
        ]);
        const canonicalRecords = buildCanonicalEnsRecords({
          hederaDeployment: hederaDep,
          sepoliaDeployment: sepoliaDep,
          appUrl: "https://clausecover.pages.dev"
        });
        return jsonRes(
          {
            ok: true,
            resolved,
            agentDirectory,
            sepoliaEnsManifest: sepoliaEnsDep,
            canonicalRecords
          },
          200,
          request
        );
      }

      // =====================================================================
      // POST /api/rfq (Load-Bearing ENSv2 + Live Snapshot + SaucerSwap V2 + Zod)
      // =====================================================================
      if (pathname === "/api/rfq" && request.method === "POST") {
        const guardErr = checkMutationGuard(request);
        if (guardErr) return jsonRes({ ok: false, error: guardErr }, 403, request);
        if (!allowLlmForIp(clientIp)) {
          return jsonRes({ ok: false, error: "Rate limit exceeded (max 20 RFQs/min per IP)" }, 429, request);
        }
        const parsed = await parseJsonBody(request, RfqSchema);
        if (parsed.error) return jsonRes({ ok: false, error: parsed.error }, parsed.status || 400, request);
        const { clauseText, payoutHbar, durationSec, allowedDomains, snapshotProposalId } = parsed.data;

        const canonicalObj = buildCanonicalClauseObject({ clauseText, allowedDomains });
        const clauseHash = computeCanonicalClauseHash(canonicalObj);

        const [snap, saucer, ensOverrides] = await Promise.all([
          snapshotProposalId ? fetchSnapshotProposal(snapshotProposalId).catch(() => null) : Promise.resolve(null),
          fetchSaucerSwapV2Telemetry().catch(() => null),
          resolveUnderwriterEnsOverrides().catch(() => null)
        ]);

        const contextParts = [];
        if (snap?.canonicalText) contextParts.push(snap.canonicalText);
        if (saucer?.canonicalSummary) {
          contextParts.push(`Live Hedera SaucerSwap V2 On-Chain DEX Telemetry:\n${saucer.canonicalSummary}`);
        }

        const rfq = await runUnderwriterRfq({
          clauseText: canonicalObj.clauseText,
          payoutHbar,
          durationSec,
          allowedDomains: canonicalObj.allowedDomains,
          liveContextText: contextParts.join("\n\n"),
          ensOverrides,
          apiKey: env.OPENCODE_GO_API_KEY
        });

        const ensResolvedCount = ensOverrides
          ? Object.values(ensOverrides).filter((x) => x.registered).length
          : 0;

        return jsonRes(
          {
            ok: true,
            clauseHash,
            canonicalClause: canonicalObj,
            ensProvenance: {
              loadBearing: ensResolvedCount > 0,
              desksResolvedOnChain: ensResolvedCount,
              universalResolver: "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe",
              desks: ensOverrides || {}
            },
            saucerSwapTelemetry: saucer,
            rfq
          },
          200,
          request
        );
      }

      // =====================================================================
      // POST /api/policies/bind (Zero Rounding Revert + PolicyBound Log + Live ENSv2 Subname!)
      // =====================================================================
      if (pathname === "/api/policies/bind" && request.method === "POST") {
        const guardErr = checkMutationGuard(request);
        if (guardErr) return jsonRes({ ok: false, error: guardErr }, 403, request);
        const parsed = await parseJsonBody(request, BindSchema);
        if (parsed.error) return jsonRes({ ok: false, error: parsed.error }, parsed.status || 400, request);
        if (!canWriteOnchain()) {
          return jsonRes({ ok: false, error: "Hourly testnet write budget reached; please retry shortly." }, 429, request);
        }
        const {
          clauseText,
          payoutHbar,
          premiumHbar,
          premiumRateBps,
          durationSec,
          allowedDomains,
          winningDeskId,
          winningDeskName,
          mintEnsSubname
        } = parsed.data;

        if (!env.DEPLOYER_PRIVATE_KEY) {
          return jsonRes({ ok: false, error: "Server missing DEPLOYER_PRIVATE_KEY secret" }, 500, request);
        }

        // Reject prompt-injection clauses before spending gas or writing to Hedera / ENSv2 (H5)
        const clauseInjection = detectPromptInjection(clauseText);
        if (clauseInjection.detected) {
          return jsonRes(
            { ok: false, error: `Prompt-injection directive rejected before binding (${clauseInjection.patterns.slice(0, 2).join(", ")})` },
            400,
            request
          );
        }

        const canonicalObj = buildCanonicalClauseObject({ clauseText, allowedDomains });
        const clauseHash = computeCanonicalClauseHash(canonicalObj);

        // Exact proportional scaling aligned with 8800 bps (88%) underwriter quote ceiling (H5)
        const cappedPayout = Math.min(0.5, Math.max(0.1, payoutHbar));
        const derivedPrem = premiumRateBps
          ? Number(((cappedPayout * premiumRateBps) / 10_000).toFixed(4))
          : premiumHbar;
        const cappedPremium = Math.min(Number((cappedPayout * 0.88).toFixed(4)), Math.max(0.005, derivedPrem));

        const payoutTiny = hbarToTinybars(cappedPayout);
        const premiumTiny = hbarToTinybars(cappedPremium);
        // Exact weibar conversion from integer tinybars -> ZERO .toFixed(4) rounding revert!
        const exactValueWeibars = tinybarsToWeibars(payoutTiny + premiumTiny);

        const deployerAcct = privateKeyToAccount(normalizePrivateKey(env.DEPLOYER_PRIVATE_KEY));
        const walletHedera = createWalletClient({
          account: deployerAcct,
          chain: HEDERA_TESTNET_CHAIN,
          transport: http("https://testnet.hashio.io/api")
        });

        const vaultEvm = hederaDep.policyVault.evmAddress;
        const nextIdHint = Number(
          await hederaClient.readContract({
            address: vaultEvm,
            abi: POLICY_VAULT_ABI,
            functionName: "nextPolicyId"
          })
        );
        const predictedEnsName = `policy-${nextIdHint}.clausecover.eth`;
        const expirySec = Math.floor(Date.now() / 1000) + durationSec;
        const deskAgentMap = { actuary: 267n, quant: 268n, contrarian: 269n };
        const winningAgentId = deskAgentMap[winningDeskId] || 267n;

        const bindTx = await walletHedera.writeContract({
          address: vaultEvm,
          abi: POLICY_VAULT_ABI,
          functionName: "bindPolicy",
          args: [
            clauseHash,
            predictedEnsName,
            hederaDep.actors.buyer.evmAddress,
            hederaDep.actors.underwriter.evmAddress,
            winningAgentId,
            hederaDep.liveProofs.policy3_flagship_ampleforth_live.triggerAccount.evmAddress,
            payoutTiny,
            premiumTiny,
            BigInt(expirySec),
            true
          ],
          value: exactValueWeibars,
          gas: 3_000_000n
        });
        recordOnchainWrite();
        const bindRcpt = await hederaClient.waitForTransactionReceipt({ hash: bindTx, pollingInterval: 4_000 });
        if (bindRcpt.status !== "success") {
          return jsonRes({ ok: false, error: `Hedera PolicyVault.bindPolicy reverted (tx=${bindTx})` }, 502, request);
        }

        // Decode actual policyId directly from PolicyBound event log (eliminates concurrency race!)
        let policyId = nextIdHint;
        for (const log of bindRcpt.logs) {
          try {
            const dec = decodeEventLog({ abi: POLICY_VAULT_ABI, data: log.data, topics: log.topics });
            if (dec.eventName === "PolicyBound") {
              policyId = Number(dec.args.policyId);
              break;
            }
          } catch {}
        }

        const boundOnChain = await hederaClient.readContract({
          address: vaultEvm,
          abi: POLICY_VAULT_ABI,
          functionName: "getPolicy",
          args: [BigInt(policyId)]
        });
        const hip1215Addr = boundOnChain.expiryScheduleAddress;
        const hip1215ScheduleId =
          hip1215Addr && hip1215Addr !== "0x0000000000000000000000000000000000000000"
            ? `0.0.${BigInt(hip1215Addr)}`
            : null;

        // Optionally mint real live `policy-<id>.clausecover.eth` subname on Sepolia ENSv2 UserRegistry!
        let ensSubnameProof = null;
        if (mintEnsSubname) {
          try {
            ensSubnameProof = await mintPolicySubnameOnSepolia({
              policyId,
              clauseText: canonicalObj.clauseText,
              allowedDomains: canonicalObj.allowedDomains,
              clauseHash,
              hederaVaultId: hederaDep.policyVault.contractId,
              payoutHbar: cappedPayout,
              privateKey: env.DEPLOYER_PRIVATE_KEY,
              sepoliaRpcUrl: env.SEPOLIA_RPC_URL
            });
          } catch (e) {
            ensSubnameProof = { error: sanitizeServerError(e) };
          }
        }

        const policyRecord = {
          policyId,
          status: "ACTIVE",
          settlementRail: "HEDERA_EVM_EDGE_SANDBOX",
          clauseText: canonicalObj.clauseText,
          allowedDomains: canonicalObj.allowedDomains,
          clauseHash,
          ensPolicyName: ensSubnameProof?.ensName || `policy-${policyId}.clausecover.eth`,
          ensSubnameProof,
          winningDeskId,
          winningDesk: winningDeskName,
          payoutHbar: cappedPayout,
          premiumHbar: cappedPremium,
          expiry: expirySec,
          bindTx,
          hashscanBindTxUrl: `${HASHSCAN_BASE}/transaction/${bindTx}`,
          hip1215ScheduleId,
          hashscanHip1215Url: hip1215ScheduleId ? `${HASHSCAN_BASE}/schedule/${hip1215ScheduleId}` : null
        };

        return jsonRes({ ok: true, policy: policyRecord }, 200, request);
      }

      // =====================================================================
      // POST /api/tribunal/evaluate (Live HTTPS Fetch OR Sandbox + Auto v4 Surge!)
      // =====================================================================
      if (pathname === "/api/tribunal/evaluate" && request.method === "POST") {
        const guardErr = checkMutationGuard(request);
        if (guardErr) return jsonRes({ ok: false, error: guardErr }, 403, request);
        if (!allowLlmForIp(clientIp)) {
          return jsonRes({ ok: false, error: "Rate limit exceeded (max 20 tribunal runs/min per IP)" }, 429, request);
        }
        const parsed = await parseJsonBody(request, TribunalSchema);
        if (parsed.error) return jsonRes({ ok: false, error: parsed.error }, parsed.status || 400, request);
        const {
          policyId,
          clauseText,
          allowedDomains,
          sourceUrl,
          rawSourceText,
          fetchMode,
          snapshotProposalId,
          executeOnChain,
          relayV4Shield
        } = parsed.data;

        const canonicalObj = buildCanonicalClauseObject({ clauseText, allowedDomains });
        const clauseHash = computeCanonicalClauseHash(canonicalObj);

        // Support real server-side primary-source TLS fetching in "live" mode!
        let effectiveSourceUrl = sourceUrl;
        let effectiveSourceText = rawSourceText;
        let liveFetchProof = null;
        if (fetchMode === "live") {
          if (isAllowedSourceUrl(sourceUrl, canonicalObj.allowedDomains)) {
            try {
              const fetched = await fetchLivePrimarySource({
                sourceUrl,
                allowedDomains: canonicalObj.allowedDomains,
                snapshotProposalId
              });
              effectiveSourceUrl = fetched.sourceUrl;
              effectiveSourceText = fetched.rawSourceText;
              liveFetchProof = {
                tlsFetched: true,
                fetchedAt: fetched.fetchedAt,
                sourceSha256: fetched.sourceSha256,
                graphqlEndpoint: fetched.graphqlEndpoint || null,
                resolvedEndpoint: fetched.resolvedEndpoint || null,
                upstreamFallback: fetched.upstreamFallback || null
              };
            } catch (fetchErr) {
              const msg = sanitizeServerError(fetchErr);
              const isClientBlock = /allowlist|ssrf|redirect|not found|proposal id/i.test(msg);
              return jsonRes({ ok: false, error: msg }, isClientBlock ? 400 : 502, request);
            }
          } else {
            effectiveSourceText = rawSourceText || "(Blocked before live fetch: domain not in policy allowlist)";
          }
        } else if (!effectiveSourceText.trim()) {
          return jsonRes({ ok: false, error: "rawSourceText is required in sandbox mode" }, 400, request);
        }

        const evaluation = await evaluateClaimTribunal({
          policyId,
          clauseText: canonicalObj.clauseText,
          clauseHash,
          allowedDomains: canonicalObj.allowedDomains,
          sourceUrl: effectiveSourceUrl,
          rawSourceText: effectiveSourceText,
          apiKey: env.OPENCODE_GO_API_KEY
        });

        let onchainSettlement = null;
        let v4ShieldAutoSurge = null;

        // 1. On-chain Hedera PolicyVaultV2 settlement ONLY for sandbox policies #6+ whose on-chain clauseHash matches!
        // (Protects pre-registered Flagship Policy #3 and Judging-Week Active Policy #5 from accidental sandbox overwrite)
        if (executeOnChain && evaluation.quorumMet && policyId >= 6 && env.DEPLOYER_PRIVATE_KEY) {
          if (!canWriteOnchain()) {
            onchainSettlement = { error: "Hourly testnet write budget reached" };
          } else {
            try {
              const vaultEvm = hederaDep.policyVault.evmAddress;
              const onchainPol = await hederaClient.readContract({
                address: vaultEvm,
                abi: POLICY_VAULT_ABI,
                functionName: "getPolicy",
                args: [BigInt(policyId)]
              });
              const uwKeyPre = normalizePrivateKey(env.UNDERWRITER_PRIVATE_KEY);
              const uwAcctPre = uwKeyPre ? privateKeyToAccount(uwKeyPre) : null;
              const nowSec = BigInt(Math.floor(Date.now() / 1000));
              const onchainStatus = Number(onchainPol.status);
              if (onchainStatus === 2) {
                onchainSettlement = { alreadySettled: true, status: "PAID_OUT", policyId };
              } else if (onchainStatus !== 1) {
                onchainSettlement = { error: `Policy #${policyId} is not ACTIVE (status=${POLICY_STATUS_NAMES[onchainStatus] || onchainStatus})` };
              } else if (!uwAcctPre || onchainPol.underwriter.toLowerCase() !== uwAcctPre.address.toLowerCase()) {
                onchainSettlement = { error: `Policy #${policyId} underwriter does not match sandbox underwriter key` };
              } else if (nowSec > onchainPol.refundAfter) {
                onchainSettlement = { error: `Policy #${policyId} refundAfter window already elapsed` };
              } else if (onchainPol.clauseHash.toLowerCase() !== clauseHash.toLowerCase()) {
                onchainSettlement = {
                  blockedClauseHashMismatch: true,
                  error: `Canonical clauseHash mismatch; refusing to attest. Bound=${onchainPol.clauseHash.slice(0, 14)}... vs Submitted=${clauseHash.slice(0, 14)}...`
                };
              } else {
                recordOnchainWrite();
                const labKeys = [env.LAB_A_PRIVATE_KEY, env.LAB_B_PRIVATE_KEY, env.LAB_C_PRIVATE_KEY];
                const allApprovingLabs = evaluation.labs.filter((l) => l.willSignSchedule);
                const attestationTxs = [];
                let attestedCount = 0;
                for (const sl of allApprovingLabs) {
                  if (attestedCount >= 2) break;
                  const key = normalizePrivateKey(labKeys[sl.index]);
                  if (!key) continue;
                  try {
                    const labAcct = privateKeyToAccount(key);
                    const prevAtt = await hederaClient.readContract({
                      address: vaultEvm,
                      abi: POLICY_VAULT_ABI,
                      functionName: "getAttestation",
                      args: [BigInt(policyId), labAcct.address]
                    });
                    if (prevAtt.submitted && prevAtt.triggered) {
                      attestationTxs.push({ lab: sl.name, skipped: true, reason: "already attested" });
                      attestedCount += 1;
                      continue;
                    }
                    const wLab = createWalletClient({
                      account: labAcct,
                      chain: HEDERA_TESTNET_CHAIN,
                      transport: http("https://testnet.hashio.io/api")
                    });
                    // Note: edge sandbox does not write native HCS, so records hcsSequence = 0n honestly (never fake 6n!)
                    const tx = await wLab.writeContract({
                      address: vaultEvm,
                      abi: POLICY_VAULT_ABI,
                      functionName: "recordLabAttestation",
                      args: [BigInt(policyId), true, sl.evidenceHash, 0n],
                      gas: 350_000n
                    });
                    const rcpt = await hederaClient.waitForTransactionReceipt({ hash: tx, pollingInterval: 4_000 });
                    if (rcpt.status !== "success") throw new Error(`Lab attestation reverted for ${sl.name}`);
                    attestationTxs.push({ lab: sl.name, txHash: tx, hashscanUrl: `${HASHSCAN_BASE}/transaction/${tx}` });
                    attestedCount += 1;
                  } catch (attErr) {
                    attestationTxs.push({ lab: sl.name, error: sanitizeServerError(attErr) });
                  }
                }
                if (attestedCount < 2) {
                  throw new Error(`Only ${attestedCount}/2 lab attestations succeeded on-chain`);
                }

                // PolicyVaultV2 ZERO-BACKDOOR settlement: Underwriter signs EIP-712 UnderwriterPayoutPreAuth
                const uwKey = normalizePrivateKey(env.UNDERWRITER_PRIVATE_KEY);
                if (!uwKey) throw new Error("UNDERWRITER_PRIVATE_KEY not configured for zero-backdoor EIP-712 settlement");
                const uwAcct = privateKeyToAccount(uwKey);
                const uwSig = await uwAcct.signTypedData({
                  domain: {
                    name: "ClauseCoverPolicyVault",
                    version: "2",
                    chainId: 296,
                    verifyingContract: vaultEvm
                  },
                  types: {
                    UnderwriterPayoutPreAuth: [
                      { name: "policyId", type: "uint256" },
                      { name: "clauseHash", type: "bytes32" },
                      { name: "buyer", type: "address" },
                      { name: "underwriter", type: "address" },
                      { name: "payoutAmount", type: "uint256" },
                      { name: "expiry", type: "uint64" }
                    ]
                  },
                  primaryType: "UnderwriterPayoutPreAuth",
                  message: {
                    policyId: BigInt(policyId),
                    clauseHash: onchainPol.clauseHash,
                    buyer: onchainPol.buyer,
                    underwriter: onchainPol.underwriter,
                    payoutAmount: onchainPol.payoutAmount,
                    expiry: onchainPol.expiry
                  }
                });

                const deployerAcct = privateKeyToAccount(normalizePrivateKey(env.DEPLOYER_PRIVATE_KEY));
                const wDep = createWalletClient({
                  account: deployerAcct,
                  chain: HEDERA_TESTNET_CHAIN,
                  transport: http("https://testnet.hashio.io/api")
                });
                const payTx = await wDep.writeContract({
                  address: vaultEvm,
                  abi: POLICY_VAULT_ABI,
                  functionName: "executePayoutWithUnderwriterSig",
                  args: [BigInt(policyId), uwSig],
                  gas: 350_000n
                });
                const payRcpt = await hederaClient.waitForTransactionReceipt({ hash: payTx, pollingInterval: 4_000 });
                if (payRcpt.status !== "success") throw new Error(`executePayoutWithUnderwriterSig reverted (tx=${payTx})`);

                onchainSettlement = {
                  executedPayout: true,
                  settlementRail: "HEDERA_V2_ZERO_BACKDOOR_EIP712",
                  attestationTxs,
                  payoutTx: payTx,
                  hashscanPayoutTxUrl: `${HASHSCAN_BASE}/transaction/${payTx}`
                };
              }
            } catch (e) {
              onchainSettlement = { error: sanitizeServerError(e) };
            }
          }
        } else if (executeOnChain && evaluation.quorumMet && (policyId === 3 || policyId === 5)) {
          onchainSettlement = {
            protectedFlagship: true,
            note: `Policy #${policyId} is a protected live demonstration policy. Bind a fresh sandbox policy (#6+) on Tab 01 to test live payout settlement.`
          };
        }

        // 2. CLOSED CROSS-CHAIN LOOP: Auto-relay 2-of-3 EIP-712 signatures to Sepolia v4 Hook ONLY on live TLS-fetched evidence!
        if (relayV4Shield && fetchMode === "live" && evaluation.quorumMet && env.DEPLOYER_PRIVATE_KEY && canWriteOnchain()) {
          try {
            const labKeys = [env.LAB_A_PRIVATE_KEY, env.LAB_B_PRIVATE_KEY, env.LAB_C_PRIVATE_KEY];
            const signingLabs = evaluation.labs.filter((l) => l.willSignSchedule).slice(0, 2);
            const keys = signingLabs.map((sl) => labKeys[sl.index]).filter(Boolean);
            if (keys.length === 2) {
              const latestHcs = await fetchHcsMessages(hederaDep.hcsTopic.topicId, 1).catch(() => []);
              const realHcsSeq = latestHcs[0]?.sequenceNumber || 18;
              v4ShieldAutoSurge = await signAndRelayV4Quorum({
                targetState: 2, // TRIGGERED (1.50% toxic / 0.05% counter-flow)
                evidenceHash: signingLabs[0].evidenceHash,
                hcsSequence: realHcsSeq,
                signerKeys: keys,
                deployerKey: env.DEPLOYER_PRIVATE_KEY,
                expectedClauseHash: clauseHash,
                env
              });
              if (!v4ShieldAutoSurge?.skipped) recordOnchainWrite();
            }
          } catch (e) {
            v4ShieldAutoSurge = { error: sanitizeServerError(e) };
          }
        } else if (relayV4Shield && fetchMode !== "live" && evaluation.quorumMet) {
          v4ShieldAutoSurge = {
            skipped: true,
            reason: "Auto-relay to Sepolia Uniswap v4 requires live server TLS fetch mode (use Tab 03 controls for sandbox regime tests)."
          };
        }

        return jsonRes(
          {
            ok: true,
            fetchMode,
            liveFetchProof,
            evaluation,
            onchainSettlement,
            v4ShieldAutoSurge
          },
          200,
          request
        );
      }

      // =====================================================================
      // POST /api/hedera/agent-hedge (Autonomous AI Treasury Hedge on SaucerSwap V2!)
      // =====================================================================
      if (pathname === "/api/hedera/agent-hedge" && request.method === "POST") {
        const guardErr = checkMutationGuard(request);
        if (guardErr) return jsonRes({ ok: false, error: guardErr }, 403, request);
        if (!allowLlmForIp(clientIp)) {
          return jsonRes({ ok: false, error: "Rate limit exceeded" }, 429, request);
        }
        const parsed = await parseJsonBody(request, AgentHedgeSchema);
        if (parsed.error) return jsonRes({ ok: false, error: parsed.error }, parsed.status || 400, request);
        const executeSwap = parsed.data.executeSwap;
        if (executeSwap && !canWriteOnchain()) {
          return jsonRes({ ok: false, error: "Hourly testnet write budget reached; please retry shortly." }, 429, request);
        }

        const vaultEvm = hederaDep.policyVault.evmAddress;
        const uwEvm = hederaDep.actors.underwriter.evmAddress;
        const [nextId, gasTank, uwStats, saucer] = await Promise.all([
          hederaClient.readContract({ address: vaultEvm, abi: POLICY_VAULT_ABI, functionName: "nextPolicyId" }),
          hederaClient.readContract({ address: vaultEvm, abi: POLICY_VAULT_ABI, functionName: "availableGasTank" }),
          hederaClient.readContract({ address: vaultEvm, abi: POLICY_VAULT_ABI, functionName: "getUnderwriterStats", args: [uwEvm] }),
          fetchSaucerSwapV2Telemetry().catch(() => null)
        ]);
        const result = await runAutonomousTreasuryHedge({
          activeExposureHbar: tinybarsToHbarStr(uwStats.activeExposure),
          availableGasTankHbar: tinybarsToHbarStr(gasTank),
          totalPoliciesBound: Number(nextId) - 1,
          saucerSwapTelemetry: saucer,
          executeSwap,
          deployerPrivateKey: env.DEPLOYER_PRIVATE_KEY || null,
          apiKey: env.OPENCODE_GO_API_KEY
        });
        if (result.execution?.executed) recordOnchainWrite();
        return jsonRes({ ok: true, ...result }, 200, request);
      }

      // =====================================================================
      // POST /api/v4/surge (EIP-712 v2 + No-Op Rejection + Receipt Check)
      // =====================================================================
      if (pathname === "/api/v4/surge" && request.method === "POST") {
        const guardErr = checkMutationGuard(request);
        if (guardErr) return jsonRes({ ok: false, error: guardErr }, 403, request);
        const parsed = await parseJsonBody(request, V4SurgeSchema);
        if (parsed.error) return jsonRes({ ok: false, error: parsed.error }, parsed.status || 400, request);
        if (!canWriteOnchain()) {
          return jsonRes({ ok: false, error: "Hourly testnet write budget reached; please retry shortly." }, 429, request);
        }
        const { targetState } = parsed.data;

        if (!env.DEPLOYER_PRIVATE_KEY || !env.LAB_A_PRIVATE_KEY || !env.LAB_C_PRIVATE_KEY) {
          return jsonRes({ ok: false, error: "Missing Sepolia / Lab signing keys in Pages secrets" }, 500, request);
        }

        const latestHcs = await fetchHcsMessages(hederaDep.hcsTopic.topicId, 1).catch(() => []);
        const realHcsSeq = latestHcs[0]?.sequenceNumber || 18;
        const evidenceHash = keccak256(
          encodePacked(["string", "uint8", "uint256"], ["clausecover-v4-sandbox-regime-", targetState, BigInt(Date.now())])
        );
        const res = await signAndRelayV4Quorum({
          targetState,
          evidenceHash,
          hcsSequence: realHcsSeq,
          signerKeys: [env.LAB_A_PRIVATE_KEY, env.LAB_C_PRIVATE_KEY],
          deployerKey: env.DEPLOYER_PRIVATE_KEY,
          env
        });
        if (res.skipped) {
          return jsonRes({ ok: true, alreadyInState: true, ...res }, 200, request);
        }
        recordOnchainWrite();
        return jsonRes({ ok: true, ...res }, 200, request);
      }

      // =====================================================================
      // POST /api/v4/swap (Directional Toxic vs Peg-Restoring Counter-Flow + Decoded amountOut!)
      // =====================================================================
      if (pathname === "/api/v4/swap" && request.method === "POST") {
        const guardErr = checkMutationGuard(request);
        if (guardErr) return jsonRes({ ok: false, error: guardErr }, 403, request);
        const parsed = await parseJsonBody(request, V4SwapSchema);
        if (parsed.error) return jsonRes({ ok: false, error: parsed.error }, parsed.status || 400, request);
        if (!canWriteOnchain()) {
          return jsonRes({ ok: false, error: "Hourly testnet write budget reached; please retry shortly." }, 429, request);
        }
        const { direction, amountInTokens } = parsed.data;

        if (!env.DEPLOYER_PRIVATE_KEY) {
          return jsonRes({ ok: false, error: "Missing DEPLOYER_PRIVATE_KEY secret" }, 500, request);
        }

        const { publicClient, walletClient } = makeSepoliaClients(env.DEPLOYER_PRIVATE_KEY, env);
        const hookAddr = sepoliaDep.clauseCoverHook.address;
        const routerAddr = sepoliaDep.router.address;
        const poolKey = sepoliaDep.v4Pool.poolKey;
        const poolId = sepoliaDep.v4Pool.poolId;

        const zeroForOne = direction === "toxic";
        const [effState, preview] = await Promise.all([
          publicClient.readContract({ address: hookAddr, abi: CLAUSECOVER_HOOK_ABI, functionName: "effectiveState", args: [poolId] }),
          publicClient.readContract({ address: hookAddr, abi: CLAUSECOVER_HOOK_ABI, functionName: "previewSwapFee", args: [poolId, zeroForOne] })
        ]);
        const stateName = RISK_STATE_NAMES[Number(effState)] || "CALM";
        const feePips = Number(preview[0]);
        const isToxic = Boolean(preview[1]);

        const amountInWei = parseUnits(String(amountInTokens), 18);
        const minOutWei = (amountInWei * 85n) / 100n; // 15% conservative test bound (slippage protected!)
        const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);

        recordOnchainWrite();
        const txHash = await walletClient.writeContract({
          address: routerAddr,
          abi: CLAUSECOVER_V4_ROUTER_ABI,
          functionName: "swap",
          args: [
            poolKey,
            {
              zeroForOne,
              amountSpecified: -amountInWei,
              sqrtPriceLimitX96: zeroForOne ? MIN_SQRT_PRICE_PLUS_1 : MAX_SQRT_PRICE_MINUS_1
            },
            minOutWei,
            deadline
          ],
          gas: 400_000n
        });
        const rcpt = await publicClient.waitForTransactionReceipt({ hash: txHash, pollingInterval: 6_000 });
        if (rcpt.status !== "success") {
          return jsonRes({ ok: false, error: `Uniswap v4 swap reverted (tx=${txHash})` }, 502, request);
        }

        // Decode actual PoolManager Swap event & Hook SwapFeeApplied event to prove economic fee delta!
        let amount0 = null;
        let amount1 = null;
        let actualPoolFeePips = feePips;
        for (const log of rcpt.logs) {
          try {
            const d = decodeEventLog({ abi: POOL_MANAGER_EVENTS_ABI, data: log.data, topics: log.topics });
            if (d.eventName === "Swap") {
              amount0 = Number(formatUnits(d.args.amount0, 18)).toFixed(4);
              amount1 = Number(formatUnits(d.args.amount1, 18)).toFixed(4);
              actualPoolFeePips = Number(d.args.fee);
            }
          } catch {}
        }

        return jsonRes(
          {
            ok: true,
            txHash,
            etherscanTxUrl: `https://sepolia.etherscan.io/tx/${txHash}`,
            state: stateName,
            direction,
            zeroForOne,
            isToxicDirection: isToxic,
            feePips: actualPoolFeePips,
            feePct: (actualPoolFeePips / 10000).toFixed(2) + "%",
            amountInTokens,
            amount0,
            amount1,
            amountOut: zeroForOne ? amount1 : amount0,
            gasUsed: rcpt.gasUsed.toString(),
            routerAddress: routerAddr,
            poolManager: sepoliaDep.poolManager
          },
          200,
          request
        );
      }

      // Unknown /api/* routes return clean JSON 404 (never HTML fallback!)
      if (pathname.startsWith("/api/")) {
        return jsonRes({ ok: false, error: `Unknown API route: ${pathname}` }, 404, request);
      }

      if (env.ASSETS) {
        return env.ASSETS.fetch(request);
      }
      return jsonRes({ ok: false, error: "Not found" }, 404, request);
    } catch (err) {
      return jsonRes({ ok: false, error: sanitizeServerError(err) }, 500, request);
    }
  }
};
