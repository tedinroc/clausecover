import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import http from "node:http";
import dotenv from "dotenv";
import {
  parseUnits,
  formatUnits,
  createPublicClient,
  createWalletClient,
  http as viemHttp,
  fallback,
  keccak256,
  encodePacked,
  decodeEventLog,
  parseAbi
} from "viem";
import { sepolia } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";
import { z } from "zod";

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
import {
  createHederaClient,
  createNestedTriggerAccount,
  createPreSignedPayoutSchedule,
  submitLabScheduleSign,
  publishHcsMessage,
  fetchHcsMessages,
  fetchScheduleStatus,
  HEDERA_TESTNET_CHAIN
} from "../hedera/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");

function sanitizeServerError(err) {
  const raw = err?.shortMessage || err?.message || String(err || "Internal server error");
  return String(raw).replace(/https?:\/\/[^\s"'<>]+/gi, "[endpoint]").slice(0, 260);
}

function buildLocalAgentRegistrationJson(deskId, hederaDep, appBaseUrl = "https://clausecover.pages.dev") {
  const desk = UNDERWRITER_DESKS.find((d) => d.id === deskId);
  const ercEntry = (hederaDep?.erc8004?.agents || []).find((a) => a.deskId === deskId);
  if (!desk || !ercEntry) return null;
  return {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: desk.name,
    description: desk.strategy,
    ensName: desk.ensName,
    active: true,
    services: [
      { name: "MCP", endpoint: `${appBaseUrl}/api/mcp`, version: "2024-11-05" },
      { name: "A2A", endpoint: `${appBaseUrl}/api/agents/${desk.id}/a2a.json`, version: "1.0.0" },
      { name: "ENS", endpoint: desk.ensName, version: "v1" },
      { name: "ENS", endpoint: "clausecover.eth", version: "v2", scope: "protocol-root" },
      { name: "ENSv2", endpoint: `https://explorer.ens.domains/${desk.ensName}`, version: "v2" }
    ],
    registrations: [{ agentId: ercEntry.agentId, agentRegistry: HEDERA_ERC8004_REGISTRY_REF }],
    model: `${desk.lab}/${desk.model}`,
    riskLoadingMultiplier: desk.riskLoadingMultiplier
  };
}
dotenv.config({ path: path.join(ROOT, ".env") });

const PORT = Number(process.env.PORT || 4030);
const PUBLIC_DIR = path.join(ROOT, "packages/app/public");
const SESSION_POLICIES_PATH = path.join(ROOT, "deployments/session-policies.json");

const POOL_MANAGER_EVENTS_ABI = parseAbi([
  "event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)"
]);

const MIN_SQRT_PRICE_PLUS_1 = 4295128740n;
const MAX_SQRT_PRICE_MINUS_1 = 1461446703485210103287273052203988822378723970341n;
const POLICY_STATUS_NAMES = ["NONE", "ACTIVE", "PAID_OUT", "EXPIRED_REFUNDED"];
const RISK_STATE_NAMES = ["CALM", "ELEVATED", "TRIGGERED"];

function readJsonSafe(p) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

function loadSessionPolicies() {
  return readJsonSafe(SESSION_POLICIES_PATH) || [];
}
function saveSessionPolicy(rec) {
  const list = loadSessionPolicies();
  const idx = list.findIndex((p) => p.policyId === rec.policyId);
  if (idx >= 0) list[idx] = rec;
  else list.unshift(rec);
  fs.writeFileSync(SESSION_POLICIES_PATH, JSON.stringify(list.slice(0, 25), null, 2));
}

const writeTimestamps = [];
function canWriteOnchain() {
  const now = Date.now();
  while (writeTimestamps.length && now - writeTimestamps[0] > 3_600_000) writeTimestamps.shift();
  return writeTimestamps.length < 25;
}
function recordOnchainWrite() {
  writeTimestamps.push(Date.now());
}

const DOMAIN_TOKEN_SCHEMA = z
  .string()
  .trim()
  .toLowerCase()
  .max(128)
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, "Invalid public hostname");

const ipLlmTimestamps = new Map();
function allowLlmForIp(ip) {
  const now = Date.now();
  if (ipLlmTimestamps.size > 512) {
    for (const [k, v] of ipLlmTimestamps.entries()) {
      if (!v.length || now - v[v.length - 1] > 60_000) ipLlmTimestamps.delete(k);
    }
  }
  const arr = (ipLlmTimestamps.get(ip) || []).filter((t) => now - t < 60_000);
  if (arr.length >= 25) return false;
  arr.push(now);
  ipLlmTimestamps.set(ip, arr);
  return true;
}

const safeNumber = () =>
  z.preprocess(
    (v) => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN),
    z.number().finite()
  );

function hasRealPrivateKey(val) {
  const s = String(val || "").trim().replace(/^0x/i, "");
  return /^[0-9a-f]{64}$/i.test(s) && !/^0+$/.test(s);
}
function hasRealHederaAccount(val) {
  const s = String(val || "").trim();
  return /^0\.0\.[1-9]\d*$/.test(s);
}

const RfqSchema = z.object({
  clauseText: z.string().trim().min(15).max(2000),
  payoutHbar: safeNumber().pipe(z.number().min(0.1).max(0.5)).optional().default(0.25),
  durationSec: safeNumber().pipe(z.number().int().min(60).max(604_800)).optional().default(86_400),
  allowedDomains: z.array(DOMAIN_TOKEN_SCHEMA).max(12).optional().default([]),
  snapshotProposalId: z.string().trim().max(128).nullable().optional()
});

const BindSchema = z.object({
  clauseText: z.string().trim().min(15).max(2000),
  payoutHbar: safeNumber().pipe(z.number().min(0.1).max(0.5)),
  premiumHbar: safeNumber().pipe(z.number().positive().max(0.45)),
  premiumRateBps: safeNumber().pipe(z.number().min(100).max(8800)).optional(),
  durationSec: safeNumber().pipe(z.number().int().min(60).max(604_800)).optional().default(3600),
  allowedDomains: z.array(DOMAIN_TOKEN_SCHEMA).min(1).max(12),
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

const V4SurgeSchema = z.object({ targetState: safeNumber().pipe(z.number().int().min(0).max(2)) });
const V4SwapSchema = z.object({
  direction: z.enum(["toxic", "counterflow"]).optional().default("toxic"),
  amountInTokens: safeNumber().pipe(z.number().min(1).max(25)).optional().default(25)
});
const AgentHedgeSchema = z.object({ executeSwap: z.boolean().optional().default(true) });
const ENS_NAME_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

function tinybarsToHbarStr(tb) {
  return (Number(BigInt(tb || 0n)) / 1e8).toFixed(4);
}
function hbarToTinybars(h) {
  return BigInt(Math.round(Number(h) * 1e8));
}
function tinybarsToWeibars(tb) {
  return BigInt(tb) * 10_000_000_000n;
}

const hederaPublicClient = createPublicClient({
  chain: HEDERA_TESTNET_CHAIN,
  transport: viemHttp("https://testnet.hashio.io/api", { retryCount: 2, retryDelay: 350, timeout: 8_000 })
});
const sepoliaRpcList = [];
if (process.env.SEPOLIA_RPC_URL && /^https:\/\//i.test(process.env.SEPOLIA_RPC_URL)) {
  sepoliaRpcList.push(viemHttp(process.env.SEPOLIA_RPC_URL, { retryCount: 1, timeout: 8_000 }));
}
sepoliaRpcList.push(
  viemHttp("https://ethereum-sepolia-rpc.publicnode.com", { retryCount: 2, timeout: 8_000 }),
  viemHttp("https://sepolia.gateway.tenderly.co", { retryCount: 2, timeout: 8_000 })
);
const sepoliaTransport = fallback(sepoliaRpcList);
const sepoliaPublicClient = createPublicClient({
  chain: sepolia,
  batch: { multicall: { batchSize: 4096, wait: 16 } },
  transport: sepoliaTransport
});

function sendJson(res, status, data, req = null) {
  const effectiveReq = req || res._req;
  const pathname = effectiveReq?.url ? new URL(effectiveReq.url, `http://127.0.0.1:${PORT}`).pathname : "";
  const isPublicDiscovery =
    pathname === "/api/mcp" ||
    pathname === "/.well-known/agent.json" ||
    pathname === "/.well-known/agent-card.json" ||
    /^\/api\/agents\/[a-z0-9-]+\/(a2a|registration)\.json$/i.test(pathname);
  const origin = effectiveReq?.headers?.origin || "";
  const allow = isPublicDiscovery
    ? "*"
    : /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)
    ? origin
    : `http://127.0.0.1:${PORT}`;
  const headers = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": allow,
    Vary: "Origin"
  };
  if (status === 413) headers.Connection = "close";
  res.writeHead(status, headers);
  res.end(JSON.stringify(data));
}

function checkLocalMutationGuard(req) {
  const ct = String(req.headers["content-type"] || "").toLowerCase();
  if (!ct.includes("application/json")) return "Content-Type must be application/json";
  const origin = req.headers.origin;
  if (origin && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
    return `Origin not allowed: ${origin}`;
  }
  return null;
}

function readBody(req, maxBytes = 131_072) {
  return new Promise((resolve, reject) => {
    const contentLen = Number(req.headers["content-length"] || 0);
    if (contentLen > maxBytes) {
      req.resume();
      const err = new Error("Payload too large");
      err.statusCode = 413;
      return reject(err);
    }
    const chunks = [];
    let total = 0;
    let aborted = false;
    req.on("data", (chunk) => {
      if (aborted) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        aborted = true;
        chunks.length = 0;
        req.resume();
        const err = new Error("Payload too large");
        err.statusCode = 413;
        reject(err);
        return;
      }
      chunks.push(buf);
    });
    req.on("error", (err) => {
      if (!aborted) reject(err);
    });
    req.on("end", () => {
      if (aborted) return;
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(text ? JSON.parse(text) : {});
      } catch {
        const err = new Error("Invalid JSON body");
        err.statusCode = 400;
        reject(err);
      }
    });
  });
}

function safeValidate(schema, raw) {
  try {
    return schema.safeParse(raw);
  } catch {
    return { success: false, error: { issues: [{ message: "Invalid payload types" }] } };
  }
}

async function readLiveV4HookState(sepoliaDep) {
  const hookAddr = sepoliaDep.clauseCoverHook.address;
  const poolId = sepoliaDep.v4Pool.poolId;
  const [shield, effState, toxicPreview, counterPreview] = await Promise.all([
    sepoliaPublicClient.readContract({ address: hookAddr, abi: CLAUSECOVER_HOOK_ABI, functionName: "getPoolShield", args: [poolId] }),
    sepoliaPublicClient.readContract({ address: hookAddr, abi: CLAUSECOVER_HOOK_ABI, functionName: "effectiveState", args: [poolId] }),
    sepoliaPublicClient.readContract({ address: hookAddr, abi: CLAUSECOVER_HOOK_ABI, functionName: "previewSwapFee", args: [poolId, true] }),
    sepoliaPublicClient.readContract({ address: hookAddr, abi: CLAUSECOVER_HOOK_ABI, functionName: "previewSwapFee", args: [poolId, false] })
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

async function signAndRelayV4Quorum({ sepoliaDep, targetState, evidenceHash, hcsSequence, signerKeys, expectedClauseHash = null }) {
  const deployer = privateKeyToAccount(normalizePrivateKey(process.env.DEPLOYER_PRIVATE_KEY));
  const walletSepolia = createWalletClient({ account: deployer, chain: sepolia, transport: sepoliaTransport });
  const hookAddr = sepoliaDep.clauseCoverHook.address;
  const poolId = sepoliaDep.v4Pool.poolId;

  const [shield, effState] = await Promise.all([
    sepoliaPublicClient.readContract({ address: hookAddr, abi: CLAUSECOVER_HOOK_ABI, functionName: "getPoolShield", args: [poolId] }),
    sepoliaPublicClient.readContract({ address: hookAddr, abi: CLAUSECOVER_HOOK_ABI, functionName: "effectiveState", args: [poolId] })
  ]);
  if (expectedClauseHash && String(expectedClauseHash).toLowerCase() !== String(shield.clauseHash).toLowerCase()) {
    return {
      skipped: true,
      clauseHashMismatch: true,
      reason: "Evaluated clauseHash does not match pool bound clauseHash; use Tab 03 manual regime control for sandbox simulation."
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

  const txHash = await walletSepolia.writeContract({
    address: hookAddr,
    abi: CLAUSECOVER_HOOK_ABI,
    functionName: "updatePoolRiskWithQuorum",
    args: [poolId, targetState, shield.clauseHash, evidenceHash, nextHcsSeq, deadline, [sig0, sig1]],
    gas: 220_000n
  });
  const rcpt = await sepoliaPublicClient.waitForTransactionReceipt({ hash: txHash });
  if (rcpt.status !== "success") throw new Error(`ClauseCoverHook.updatePoolRiskWithQuorum reverted (tx=${txHash})`);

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

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg"
};

const server = http.createServer(async (req, res) => {
  res._req = req;
  const clientIp = req.socket?.remoteAddress || "127.0.0.1";
  try {
    const url = new URL(req.url, `http://localhost:${PORT}`);
    const pathname = url.pathname;

    if (req.method === "OPTIONS") {
      const isPublicDiscovery =
        pathname === "/api/mcp" ||
        pathname === "/.well-known/agent.json" ||
        pathname === "/.well-known/agent-card.json" ||
        /^\/api\/agents\/[a-z0-9-]+\/(a2a|registration)\.json$/i.test(pathname);
      const origin = req.headers.origin || "";
      const allow = isPublicDiscovery
        ? "*"
        : /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)
        ? origin
        : `http://127.0.0.1:${PORT}`;
      res.writeHead(204, {
        "Access-Control-Allow-Origin": allow,
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version",
        Vary: "Origin"
      });
      return res.end();
    }

    const hederaDep = readJsonSafe(path.join(ROOT, "deployments/hedera-testnet.json"));
    const sepoliaDep = readJsonSafe(path.join(ROOT, "deployments/sepolia-v4.json"));
    const sepoliaEnsDep = readJsonSafe(path.join(ROOT, "deployments/sepolia-ens.json"));

    const appBaseUrl = process.env.PUBLIC_APP_URL || "https://clausecover.pages.dev";
    if ((pathname === "/.well-known/agent.json" || pathname === "/.well-known/agent-card.json") && (req.method === "GET" || req.method === "HEAD")) {
      return sendJson(res, 200, buildRootA2aAgentCard(appBaseUrl));
    }
    const a2aMatch = pathname.match(/^\/api\/agents\/([a-z0-9-]+)\/a2a\.json$/i);
    if (a2aMatch && (req.method === "GET" || req.method === "HEAD")) {
      const card = buildDeskA2aAgentCard(a2aMatch[1].toLowerCase(), appBaseUrl);
      if (!card) return sendJson(res, 404, { ok: false, error: "Unknown agent desk" });
      return sendJson(res, 200, card);
    }
    if (pathname === "/api/mcp" && (req.method === "GET" || req.method === "HEAD")) {
      return sendJson(res, 200, buildMcpManifest(appBaseUrl));
    }
    if (pathname === "/api/mcp" && req.method === "POST") {
      const ct = String(req.headers["content-type"] || "").toLowerCase();
      if (!ct.includes("application/json")) {
        return sendJson(res, 403, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Content-Type must be application/json" } });
      }
      let rpc;
      try {
        rpc = await readBody(req, 65_536);
      } catch (parseErr) {
        const st = parseErr.statusCode === 413 ? 413 : 400;
        return sendJson(res, st, { jsonrpc: "2.0", id: null, error: { code: st === 413 ? -32600 : -32700, message: parseErr.message } });
      }
      const validRpcId =
        rpc && (rpc.id === undefined || rpc.id === null || typeof rpc.id === "string" || (typeof rpc.id === "number" && Number.isFinite(rpc.id)));
      if (!rpc || typeof rpc !== "object" || Array.isArray(rpc) || rpc.jsonrpc !== "2.0" || typeof rpc.method !== "string" || !validRpcId) {
        return sendJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" } });
      }
      const id = rpc.id ?? null;
      const method = rpc.method;
      const manifest = buildMcpManifest(appBaseUrl);
      if (method === "notifications/initialized" || method === "notifications/cancelled") {
        if (rpc.id === undefined) {
          res.writeHead(202, { "Access-Control-Allow-Origin": "*", Vary: "Origin" });
          return res.end();
        }
        return sendJson(res, 200, { jsonrpc: "2.0", id, result: {} });
      }
      if (method === "ping") return sendJson(res, 200, { jsonrpc: "2.0", id, result: {} });
      if (method === "initialize") {
        return sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          result: { protocolVersion: manifest.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: manifest.name, version: manifest.version } }
        });
      }
      if (method === "tools/list") return sendJson(res, 200, { jsonrpc: "2.0", id, result: { tools: manifest.tools } });
      if (method === "tools/call") {
        const toolName = rpc?.params?.name;
        const rawArgs = rpc?.params?.arguments;
        if (rawArgs !== undefined && (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs))) {
          return sendJson(res, 400, { jsonrpc: "2.0", id, error: { code: -32602, message: "Tool arguments must be a JSON object" } });
        }
        const args = rawArgs || {};
        if (typeof toolName !== "string") {
          return sendJson(res, 400, { jsonrpc: "2.0", id, error: { code: -32602, message: "Tool name must be a string" } });
        }
        try {
          if (toolName === "resolve_ens_agent") {
            if (!allowLlmForIp(clientIp)) {
              return sendJson(res, 429, { jsonrpc: "2.0", id, error: { code: -32000, message: "Rate limit exceeded" } });
            }
            if (args.name !== undefined && typeof args.name !== "string") {
              return sendJson(res, 400, { jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid ENS name type" } });
            }
            const target = (args.name || "actuary.clausecover.eth").trim().toLowerCase();
            if (!ENS_NAME_RE.test(target) || target.length > 253) {
              return sendJson(res, 400, { jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid ENS name" } });
            }
            const resolved = await resolveEnsPolicyRoot(target, "sepolia", createEnsClients(process.env.SEPOLIA_RPC_URL), {
              registrationResolver: (deskId) => buildLocalAgentRegistrationJson(deskId, hederaDep, appBaseUrl)
            });
            return sendJson(res, 200, { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(resolved) }] } });
          }
          if (toolName === "get_vault_status") {
            if (!allowLlmForIp(clientIp)) {
              return sendJson(res, 429, { jsonrpc: "2.0", id, error: { code: -32000, message: "Rate limit exceeded" } });
            }
            const vaultEvm = hederaDep.policyVault.evmAddress;
            const uwEvm = hederaDep.actors.underwriter.evmAddress;
            const [gasTank, uwStats, hookLive] = await Promise.all([
              hederaPublicClient.readContract({ address: vaultEvm, abi: POLICY_VAULT_ABI, functionName: "availableGasTank" }),
              hederaPublicClient.readContract({ address: vaultEvm, abi: POLICY_VAULT_ABI, functionName: "getUnderwriterStats", args: [uwEvm] }),
              readLiveV4HookState(sepoliaDep)
            ]);
            return sendJson(res, 200, {
              jsonrpc: "2.0",
              id,
              result: { content: [{ type: "text", text: JSON.stringify({ vaultContractId: hederaDep.policyVault.contractId, activeExposureHbar: tinybarsToHbarStr(uwStats.activeExposure), availableGasTankHbar: tinybarsToHbarStr(gasTank), v4Hook: hookLive }) }] }
            });
          }
          if (toolName === "quote_clause") {
            if (!allowLlmForIp(clientIp)) {
              return sendJson(res, 429, { jsonrpc: "2.0", id, error: { code: -32000, message: "Rate limit exceeded" } });
            }
            const check = safeValidate(RfqSchema, args);
            if (!check.success) {
              return sendJson(res, 400, { jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid quote_clause arguments" } });
            }
            const snapId = check.data.snapshotProposalId && /^(0x[a-fA-F0-9]{64}|Qm[a-zA-Z0-9]{44}|bafy[a-zA-Z0-9]{40,})$/.test(check.data.snapshotProposalId)
              ? check.data.snapshotProposalId
              : null;
            const [ensOverrides, saucer, snapLive] = await Promise.all([
              resolveUnderwriterEnsOverrides(createEnsClients(process.env.SEPOLIA_RPC_URL).sepoliaClient).catch(() => null),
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
              apiKey: process.env.OPENCODE_GO_API_KEY
            });
            return sendJson(res, 200, { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(rfq) }] } });
          }
          return sendJson(res, 404, { jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown tool: ${toolName}` } });
        } catch (toolErr) {
          return sendJson(res, 502, { jsonrpc: "2.0", id, error: { code: -32603, message: sanitizeServerError(toolErr) } });
        }
      }
      return sendJson(res, 400, { jsonrpc: "2.0", id, error: { code: -32601, message: `Unsupported method: ${method}` } });
    }

    const regMatch = pathname.match(/^\/api\/agents\/([a-z0-9-]+)\/registration\.json$/i);
    if (regMatch && (req.method === "GET" || req.method === "HEAD")) {
      const deskId = regMatch[1].toLowerCase();
      const desk = UNDERWRITER_DESKS.find((d) => d.id === deskId);
      const ercEntry = (hederaDep?.erc8004?.agents || []).find((a) => a.deskId === deskId);
      if (!desk || !ercEntry) return sendJson(res, 404, { ok: false, error: "Unknown agent desk" });
      return sendJson(res, 200, {
        type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
        name: desk.name,
        description: desk.strategy,
        ensName: desk.ensName,
        active: true,
        services: [
          { name: "MCP", endpoint: `${appBaseUrl}/api/mcp`, version: "2024-11-05" },
          { name: "A2A", endpoint: `${appBaseUrl}/api/agents/${desk.id}/a2a.json`, version: "1.0.0" },
          { name: "ENS", endpoint: desk.ensName, version: "v1" },
          { name: "ENS", endpoint: "clausecover.eth", version: "v2", scope: "protocol-root" },
          { name: "ENSv2", endpoint: `https://explorer.ens.domains/${desk.ensName}`, version: "v2" }
        ],
        registrations: [{ agentId: ercEntry.agentId, agentRegistry: HEDERA_ERC8004_REGISTRY_REF }],
        model: `${desk.lab}/${desk.model}`,
        riskLoadingMultiplier: desk.riskLoadingMultiplier
      });
    }

    if (pathname === "/api/status" && req.method === "GET") {
      let vaultLive = null;
      let hookLive = null;
      let saucerSwapLive = null;
      let treasuryPortfolio = null;

      if (hederaDep?.policyVault?.evmAddress) {
        const vaultEvm = hederaDep.policyVault.evmAddress;
        const uwEvm = hederaDep.actors.underwriter.evmAddress;
        const p1Id = BigInt(hederaDep.liveProofs?.policy1_2of3_payout?.policyId || 4);
        const p2Id = BigInt(hederaDep.liveProofs?.policy2_hip1215_auto_expiry?.policyId || 2);
        const p3Id = BigInt(hederaDep.liveProofs?.policy3_flagship_ampleforth_live?.policyId || 3);
        const p5Id = hederaDep.policy5_judging_active_depeg?.policyId
          ? BigInt(hederaDep.policy5_judging_active_depeg.policyId)
          : null;
        const [nextIdRes, feesRes, gasTankRes, uwStatsRes, p1Res, p2Res, p3Res, p5Res, ssRes, portRes] = await Promise.allSettled([
          hederaPublicClient.readContract({ address: vaultEvm, abi: POLICY_VAULT_ABI, functionName: "nextPolicyId" }),
          hederaPublicClient.readContract({ address: vaultEvm, abi: POLICY_VAULT_ABI, functionName: "protocolFeesAccrued" }),
          hederaPublicClient.readContract({ address: vaultEvm, abi: POLICY_VAULT_ABI, functionName: "availableGasTank" }),
          hederaPublicClient.readContract({ address: vaultEvm, abi: POLICY_VAULT_ABI, functionName: "getUnderwriterStats", args: [uwEvm] }),
          hederaPublicClient.readContract({ address: vaultEvm, abi: POLICY_VAULT_ABI, functionName: "getPolicy", args: [p1Id] }),
          hederaPublicClient.readContract({ address: vaultEvm, abi: POLICY_VAULT_ABI, functionName: "getPolicy", args: [p2Id] }),
          hederaPublicClient.readContract({ address: vaultEvm, abi: POLICY_VAULT_ABI, functionName: "getPolicy", args: [p3Id] }),
          p5Id
            ? hederaPublicClient.readContract({ address: vaultEvm, abi: POLICY_VAULT_ABI, functionName: "getPolicy", args: [p5Id] })
            : Promise.resolve(null),
          fetchSaucerSwapV2Telemetry(),
          fetchHederaTreasuryPortfolio(TREASURY_ACCOUNT_ID)
        ]);
        if (ssRes.status === "fulfilled") saucerSwapLive = ssRes.value;
        if (
          nextIdRes.status === "fulfilled" &&
          feesRes.status === "fulfilled" &&
          gasTankRes.status === "fulfilled" &&
          uwStatsRes.status === "fulfilled"
        ) {
          const uwStats = uwStatsRes.value;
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
            policies: [p1Res, p2Res, p3Res, p5Res]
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
              }))
          };
        } else {
          const firstErr = [nextIdRes, feesRes, gasTankRes, uwStatsRes].find((r) => r.status === "rejected");
          vaultLive = { error: String(firstErr?.reason?.message || "Hedera RPC temporarily unavailable").slice(0, 200) };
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
      }

      if (sepoliaDep?.clauseCoverHook?.address) {
        try {
          hookLive = await readLiveV4HookState(sepoliaDep);
        } catch (e) {
          hookLive = { error: String(e.message || e).replace(/https?:\/\/[^\s"'<>]+/gi, "[endpoint]").slice(0, 200) };
        }
      }

      const localSessions = loadSessionPolicies();
      const mergedSessions = [...localSessions];
      if (hederaDep?.policy5_judging_active_depeg && !mergedSessions.some((x) => Number(x.policyId) === 5)) {
        const p5Meta = hederaDep.policy5_judging_active_depeg;
        const p5Live = (vaultLive?.policies || []).find((x) => Number(x.id) === 5);
        mergedSessions.push({
          policyId: 5,
          status: p5Live?.status || "ACTIVE",
          ensPolicyName: "policy-5.clausecover.eth",
          clauseHash: p5Meta.clauseHash,
          payoutHbar: p5Meta.payoutHbar,
          premiumHbar: p5Meta.premiumHbar,
          winningDesk: "EventDesk Contrarian",
          settlementRail: "HEDERA_V2_NESTED_KEYLIST_ACTIVE",
          ensExplorerUrl: "https://explorer.ens.domains/policy-5.clausecover.eth"
        });
      }

      return sendJson(res, 200, {
        ok: true,
        service: "ClauseCover Local Full-Stack Engine",
        version: "2.2.0",
        hedera: hederaDep,
        sepolia: sepoliaDep,
        sepoliaEns: sepoliaEnsDep,
        erc8004: hederaDep?.erc8004 || null,
        saucerSwapLive,
        treasuryPortfolio,
        vaultLive,
        hookLive,
        underwriterDesks: UNDERWRITER_DESKS,
        tribunalLabs: TRIBUNAL_LABS,
        presetClauses: DEFAULT_PRESET_CLAUSES,
        sessionPolicies: mergedSessions
      });
    }

    if (pathname === "/api/events/live" && req.method === "GET") {
      const flagship = await fetchSnapshotProposal(FLAGSHIP_AMPLEFORTH_PROPOSAL_ID).catch(() => null);
      return sendJson(res, 200, { ok: true, flagship });
    }

    if (pathname === "/api/hcs/messages" && req.method === "GET") {
      const topicId = hederaDep?.hcsTopic?.topicId;
      if (!topicId) return sendJson(res, 200, { ok: true, messages: [] });
      try {
        const messages = await fetchHcsMessages(topicId, 20);
        return sendJson(res, 200, {
          ok: true,
          topicId,
          hashscanTopicUrl: `https://hashscan.io/testnet/topic/${topicId}`,
          messages
        });
      } catch (err) {
        return sendJson(res, 502, {
          ok: false,
          topicId,
          hashscanTopicUrl: `https://hashscan.io/testnet/topic/${topicId}`,
          messages: [],
          error: sanitizeServerError(err)
        });
      }
    }

    if (pathname === "/api/ens/resolve" && req.method === "GET") {
      const ensName = (url.searchParams.get("name") || "clausecover.eth").trim().toLowerCase().replace(/\.$/, "");
      if (!ensName || ensName.length > 253 || !ENS_NAME_RE.test(ensName)) {
        return sendJson(res, 400, { ok: false, error: "Invalid ENS name format" });
      }
      const network = url.searchParams.get("network") || "auto";
      const clients = createEnsClients();
      const [resolved, agentDirectory] = await Promise.all([
        resolveEnsPolicyRoot(ensName, network, clients, {
          registrationResolver: (deskId) => buildLocalAgentRegistrationJson(deskId, hederaDep, appBaseUrl)
        }),
        ensName === "clausecover.eth"
          ? resolveClauseCoverAgentDirectory(clients.sepoliaClient).catch(() => [])
          : Promise.resolve([])
      ]);
      const canonicalRecords = buildCanonicalEnsRecords({
        hederaDeployment: hederaDep,
        sepoliaDeployment: sepoliaDep,
        appUrl: process.env.PUBLIC_APP_URL || "https://clausecover.pages.dev"
      });
      return sendJson(res, 200, {
        ok: true,
        resolved,
        agentDirectory,
        sepoliaEnsManifest: sepoliaEnsDep,
        canonicalRecords
      });
    }

    if (pathname === "/api/rfq" && req.method === "POST") {
      const guardErr = checkLocalMutationGuard(req);
      if (guardErr) return sendJson(res, 403, { ok: false, error: guardErr });
      if (!allowLlmForIp(clientIp)) return sendJson(res, 429, { ok: false, error: "Rate limit exceeded" });
      const body = await readBody(req);
      const check = safeValidate(RfqSchema, body);
      if (!check.success) return sendJson(res, 400, { ok: false, error: check.error.issues.map((i) => i.message).join("; ") });
      const { clauseText, payoutHbar, durationSec, allowedDomains, snapshotProposalId } = check.data;

      const canonicalObj = buildCanonicalClauseObject({ clauseText, allowedDomains });
      const clauseHash = computeCanonicalClauseHash(canonicalObj);

      const [snap, saucer, ensOverrides] = await Promise.all([
        snapshotProposalId ? fetchSnapshotProposal(snapshotProposalId).catch(() => null) : Promise.resolve(null),
        fetchSaucerSwapV2Telemetry().catch(() => null),
        resolveUnderwriterEnsOverrides().catch(() => null)
      ]);
      const contextParts = [];
      if (snap?.canonicalText) contextParts.push(snap.canonicalText);
      if (saucer?.canonicalSummary) contextParts.push(`Live Hedera SaucerSwap V2 On-Chain DEX Telemetry:\n${saucer.canonicalSummary}`);

      const rfq = await runUnderwriterRfq({
        clauseText: canonicalObj.clauseText,
        payoutHbar,
        durationSec,
        allowedDomains: canonicalObj.allowedDomains,
        liveContextText: contextParts.join("\n\n"),
        ensOverrides,
        apiKey: process.env.OPENCODE_GO_API_KEY
      });
      const ensResolvedCount = ensOverrides ? Object.values(ensOverrides).filter((x) => x.registered).length : 0;
      return sendJson(res, 200, {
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
      });
    }

    if (pathname === "/api/policies/bind" && req.method === "POST") {
      const guardErr = checkLocalMutationGuard(req);
      if (guardErr) return sendJson(res, 403, { ok: false, error: guardErr });
      const body = await readBody(req);
      const check = safeValidate(BindSchema, body);
      if (!check.success) return sendJson(res, 400, { ok: false, error: check.error.issues.map((i) => i.message).join("; ") });
      if (
        !hasRealHederaAccount(process.env.DEPLOYER_HEDERA_ACCOUNT_ID) ||
        !hasRealPrivateKey(process.env.DEPLOYER_PRIVATE_KEY) ||
        !hasRealPrivateKey(process.env.UNDERWRITER_PRIVATE_KEY) ||
        !hasRealPrivateKey(process.env.BUYER_PRIVATE_KEY) ||
        !hasRealPrivateKey(process.env.LAB_A_PRIVATE_KEY) ||
        !hasRealPrivateKey(process.env.LAB_B_PRIVATE_KEY) ||
        !hasRealPrivateKey(process.env.LAB_C_PRIVATE_KEY)
      ) {
        return sendJson(res, 500, { ok: false, error: "Configure real Hedera deployer, underwriter, buyer, and lab keys in .env to bind on-chain policies." });
      }
      if (!canWriteOnchain()) return sendJson(res, 429, { ok: false, error: "Hourly testnet write budget reached." });
      const { clauseText, payoutHbar, premiumHbar, premiumRateBps, durationSec, allowedDomains, winningDeskId, winningDeskName, mintEnsSubname } = check.data;

      // Screen prompt-injection clauses before spending gas or writing to Hedera / ENSv2 (H5)
      const clauseInjection = detectPromptInjection(clauseText);
      if (clauseInjection.detected) {
        return sendJson(res, 400, {
          ok: false,
          error: `Prompt-injection directive rejected before binding (${clauseInjection.patterns.slice(0, 2).join(", ")})`
        });
      }

      const canonicalObj = buildCanonicalClauseObject({ clauseText, allowedDomains });
      const clauseHash = computeCanonicalClauseHash(canonicalObj);
      const cappedPayout = Math.min(0.5, Math.max(0.1, payoutHbar));
      const derivedPrem = premiumRateBps ? Number(((cappedPayout * premiumRateBps) / 10_000).toFixed(4)) : premiumHbar;
      const cappedPremium = Math.min(Number((cappedPayout * 0.88).toFixed(4)), Math.max(0.005, derivedPrem));
      const payoutTiny = hbarToTinybars(cappedPayout);
      const premiumTiny = hbarToTinybars(cappedPremium);
      const exactValueWeibars = tinybarsToWeibars(payoutTiny + premiumTiny);

      const hClient = createHederaClient(process.env.DEPLOYER_HEDERA_ACCOUNT_ID, normalizePrivateKey(process.env.DEPLOYER_PRIVATE_KEY));
      try {
        const uwKey = normalizePrivateKey(process.env.UNDERWRITER_PRIVATE_KEY);
        const labKeys = [
          normalizePrivateKey(process.env.LAB_A_PRIVATE_KEY),
          normalizePrivateKey(process.env.LAB_B_PRIVATE_KEY),
          normalizePrivateKey(process.env.LAB_C_PRIVATE_KEY)
        ];
        const deployerAcct = privateKeyToAccount(normalizePrivateKey(process.env.DEPLOYER_PRIVATE_KEY));
        const uwAcct = privateKeyToAccount(uwKey);
        const buyerAcct = privateKeyToAccount(normalizePrivateKey(process.env.BUYER_PRIVATE_KEY));
        const walletHedera = createWalletClient({
          account: deployerAcct,
          chain: HEDERA_TESTNET_CHAIN,
          transport: viemHttp("https://testnet.hashio.io/api")
        });

        const vaultEvm = hederaDep.policyVault.evmAddress;
        const nextIdHint = Number(
          await hederaPublicClient.readContract({ address: vaultEvm, abi: POLICY_VAULT_ABI, functionName: "nextPolicyId" })
        );
        const predictedEnsName = `policy-${nextIdHint}.clausecover.eth`;
        const triggerAcct = await createNestedTriggerAccount(hClient, uwKey, labKeys, 0.25, `ClauseCover #${nextIdHint} Trigger`);
        const expirySec = Math.floor(Date.now() / 1000) + durationSec;
        const deskAgentMap = { actuary: 267n, quant: 268n, contrarian: 269n };
        const winningAgentId = deskAgentMap[winningDeskId] || 267n;

        const bindTx = await walletHedera.writeContract({
          address: vaultEvm,
          abi: POLICY_VAULT_ABI,
          functionName: "bindPolicy",
          args: [clauseHash, predictedEnsName, buyerAcct.address, uwAcct.address, winningAgentId, triggerAcct.evmAddress, payoutTiny, premiumTiny, BigInt(expirySec), true],
          value: exactValueWeibars,
          gas: 3_000_000n
        });
        recordOnchainWrite();
        const bindRcpt = await hederaPublicClient.waitForTransactionReceipt({ hash: bindTx });
        if (bindRcpt.status !== "success") return sendJson(res, 502, { ok: false, error: `bindPolicy reverted (tx=${bindTx})` });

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

        const boundOnChain = await hederaPublicClient.readContract({
          address: vaultEvm,
          abi: POLICY_VAULT_ABI,
          functionName: "getPolicy",
          args: [BigInt(policyId)]
        });
        const hip1215Addr = boundOnChain.expiryScheduleAddress;
        const hip1215ScheduleId =
          hip1215Addr && hip1215Addr !== "0x0000000000000000000000000000000000000000" ? `0.0.${BigInt(hip1215Addr)}` : null;

        const sched = await createPreSignedPayoutSchedule(hClient, {
          contractIdStr: hederaDep.policyVault.contractId,
          policyId,
          triggerAccountIdStr: triggerAcct.accountId,
          underwriterKeyHex: uwKey,
          expirySec
        });
        const hcs = await publishHcsMessage(hClient, hederaDep.hcsTopic.topicId, {
          type: "POLICY_BOUND",
          policyId,
          ensPolicyName: `policy-${policyId}.clausecover.eth`,
          winningDesk: winningDeskName,
          payoutHbar: cappedPayout,
          premiumHbar: cappedPremium,
          clauseHash,
          triggerAccountId: triggerAcct.accountId,
          payoutScheduleId: sched.scheduleId,
          hip1215ScheduleId
        });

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
              privateKey: process.env.DEPLOYER_PRIVATE_KEY,
              sepoliaRpcUrl: process.env.SEPOLIA_RPC_URL
            });
          } catch (e) {
            ensSubnameProof = { error: sanitizeServerError(e) };
          }
        }

        const policyRecord = {
          policyId,
          status: "ACTIVE",
          settlementRail: "HEDERA_NESTED_KEYLIST_SCHEDULE",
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
          hashscanBindTxUrl: `https://hashscan.io/testnet/transaction/${bindTx}`,
          triggerAccount: triggerAcct,
          payoutSchedule: sched,
          hip1215ScheduleId,
          hashscanHip1215Url: hip1215ScheduleId ? `https://hashscan.io/testnet/schedule/${hip1215ScheduleId}` : null,
          hcsSequence: hcs.sequenceNumber
        };
        saveSessionPolicy(policyRecord);
        return sendJson(res, 200, { ok: true, policy: policyRecord });
      } finally {
        hClient.close();
      }
    }

    if (pathname === "/api/tribunal/evaluate" && req.method === "POST") {
      const guardErr = checkLocalMutationGuard(req);
      if (guardErr) return sendJson(res, 403, { ok: false, error: guardErr });
      if (!allowLlmForIp(clientIp)) return sendJson(res, 429, { ok: false, error: "Rate limit exceeded" });
      const body = await readBody(req);
      const check = safeValidate(TribunalSchema, body);
      if (!check.success) return sendJson(res, 400, { ok: false, error: check.error.issues.map((i) => i.message).join("; ") });
      const { policyId, clauseText, allowedDomains, sourceUrl, rawSourceText, fetchMode, snapshotProposalId, executeOnChain, relayV4Shield } = check.data;

      const canonicalObj = buildCanonicalClauseObject({ clauseText, allowedDomains });
      const clauseHash = computeCanonicalClauseHash(canonicalObj);

      let effectiveSourceUrl = sourceUrl;
      let effectiveSourceText = rawSourceText;
      let liveFetchProof = null;
      if (fetchMode === "live") {
        if (isAllowedSourceUrl(sourceUrl, canonicalObj.allowedDomains)) {
          try {
            const fetched = await fetchLivePrimarySource({ sourceUrl, allowedDomains: canonicalObj.allowedDomains, snapshotProposalId });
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
            return sendJson(res, isClientBlock ? 400 : 502, { ok: false, error: msg });
          }
        } else {
          effectiveSourceText = rawSourceText || "(Blocked before live fetch: domain not in policy allowlist)";
        }
      } else if (!effectiveSourceText.trim()) {
        return sendJson(res, 400, { ok: false, error: "rawSourceText is required in sandbox mode" });
      }

      const evaluation = await evaluateClaimTribunal({
        policyId,
        clauseText: canonicalObj.clauseText,
        clauseHash,
        allowedDomains: canonicalObj.allowedDomains,
        sourceUrl: effectiveSourceUrl,
        rawSourceText: effectiveSourceText,
        apiKey: process.env.OPENCODE_GO_API_KEY
      });

      let hcsRecord = null;
      let onchainSettlement = null;
      let v4ShieldAutoSurge = null;

      // Gate live Hedera HCS publication to real TLS-fetched evaluations (or sandbox settlement on #6+) so client sandbox tests NEVER pollute production HCS! (H6)
      const allowHcsPublish = fetchMode === "live" || (executeOnChain && evaluation.quorumMet && policyId >= 6);
      if (executeOnChain && evaluation.quorumMet && (policyId === 3 || policyId === 5)) {
        onchainSettlement = {
          protectedFlagship: true,
          note: `Policy #${policyId} is a protected live demonstration policy. Bind a fresh sandbox policy (#6+) on Tab 01 to test live payout settlement.`
        };
      }
      if (allowHcsPublish && hederaDep?.hcsTopic?.topicId && hasRealHederaAccount(process.env.DEPLOYER_HEDERA_ACCOUNT_ID) && hasRealPrivateKey(process.env.DEPLOYER_PRIVATE_KEY)) {
        let hClient = null;
        try {
          hClient = createHederaClient(process.env.DEPLOYER_HEDERA_ACCOUNT_ID, normalizePrivateKey(process.env.DEPLOYER_PRIVATE_KEY));
          hcsRecord = await publishHcsMessage(hClient, hederaDep.hcsTopic.topicId, {
            type: fetchMode === "live" ? "TRIBUNAL_EVALUATION" : "SANDBOX_POLICY_SETTLEMENT_LOG",
            policyId,
            outcome: evaluation.consensusOutcome,
            quorum: `${evaluation.quorumAchieved}/3`,
            sourceUrl: effectiveSourceUrl,
            panel: evaluation.labs.map((l) => `${l.lab}/${l.model}=${l.finalDecision}`).join(" | ")
          });

          const sessionMatch = loadSessionPolicies().find((p) => p.policyId === policyId && p.status === "ACTIVE");
          if (executeOnChain && evaluation.quorumMet && policyId >= 6 && sessionMatch && canWriteOnchain()) {
            const vaultEvm = hederaDep.policyVault.evmAddress;
            const onchainPol = await hederaPublicClient.readContract({
              address: vaultEvm,
              abi: POLICY_VAULT_ABI,
              functionName: "getPolicy",
              args: [BigInt(policyId)]
            });
            const nowSec = BigInt(Math.floor(Date.now() / 1000));
            if (Number(onchainPol.status) !== 1 || nowSec > onchainPol.refundAfter) {
              onchainSettlement = { error: `Policy #${policyId} is not active or refund window elapsed` };
            } else if (onchainPol.clauseHash.toLowerCase() !== clauseHash.toLowerCase()) {
              onchainSettlement = { blockedClauseHashMismatch: true, error: "Canonical clauseHash mismatch" };
            } else {
              recordOnchainWrite();
              const labKeys = [
                normalizePrivateKey(process.env.LAB_A_PRIVATE_KEY),
                normalizePrivateKey(process.env.LAB_B_PRIVATE_KEY),
                normalizePrivateKey(process.env.LAB_C_PRIVATE_KEY)
              ];
              const allApprovingLabs = evaluation.labs.filter((l) => l.willSignSchedule);
              const scheduleSigns = [];
              let attestedCount = 0;
              for (const sl of allApprovingLabs) {
                if (attestedCount >= 2) break;
                const key = labKeys[sl.index];
                if (!key) continue;
                try {
                  const labAcct = privateKeyToAccount(key);
                  const prevAtt = await hederaPublicClient.readContract({
                    address: vaultEvm,
                    abi: POLICY_VAULT_ABI,
                    functionName: "getAttestation",
                    args: [BigInt(policyId), labAcct.address]
                  });
                  let attTx = null;
                  if (!(prevAtt.submitted && prevAtt.triggered)) {
                    const wLab = createWalletClient({ account: labAcct, chain: HEDERA_TESTNET_CHAIN, transport: viemHttp("https://testnet.hashio.io/api") });
                    attTx = await wLab.writeContract({
                      address: vaultEvm,
                      abi: POLICY_VAULT_ABI,
                      functionName: "recordLabAttestation",
                      args: [BigInt(policyId), true, sl.evidenceHash, BigInt(hcsRecord.sequenceNumber)],
                      gas: 350_000n
                    });
                    const attRcpt = await hederaPublicClient.waitForTransactionReceipt({ hash: attTx });
                    if (attRcpt.status !== "success") throw new Error(`Lab attestation reverted for ${sl.name}`);
                  }
                  let sRes = null;
                  try {
                    sRes = await submitLabScheduleSign(hClient, sessionMatch.payoutSchedule.scheduleId, key);
                  } catch (signErr) {
                    const msg = String(signErr?.message || signErr);
                    if (/NO_NEW_VALID_SIGNATURES|SCHEDULE_ALREADY_EXECUTED/i.test(msg)) {
                      sRes = { skipped: true, reason: msg.slice(0, 80) };
                    } else {
                      throw signErr;
                    }
                  }
                  scheduleSigns.push({ lab: sl.name, attestationTx: attTx, scheduleSign: sRes });
                  attestedCount += 1;
                } catch (labErr) {
                  scheduleSigns.push({ lab: sl.name, error: sanitizeServerError(labErr) });
                }
              }
              let schedMirror = null;
              for (const waitMs of [3000, 4000, 5000]) {
                await new Promise((r) => setTimeout(r, waitMs));
                schedMirror = await fetchScheduleStatus(sessionMatch.payoutSchedule.scheduleId).catch(() => null);
                if (schedMirror?.executed_timestamp) break;
              }
              if (schedMirror?.executed_timestamp) {
                sessionMatch.status = "PAID_OUT";
                saveSessionPolicy(sessionMatch);
              }
              onchainSettlement = {
                executedPayout: Boolean(schedMirror?.executed_timestamp),
                settlementRail: "HEDERA_NESTED_KEYLIST_SCHEDULE",
                scheduleId: sessionMatch.payoutSchedule.scheduleId,
                hashscanPayoutTxUrl: `https://hashscan.io/testnet/schedule/${sessionMatch.payoutSchedule.scheduleId}`,
                scheduleExecutedTimestamp: schedMirror?.executed_timestamp || null,
                scheduleSigns
              };
            }
          }
        } catch (e) {
          onchainSettlement = { error: sanitizeServerError(e) };
        } finally {
          if (hClient) hClient.close();
        }
      }

      if (relayV4Shield && evaluation.quorumMet && sepoliaDep) {
        if (fetchMode !== "live") {
          v4ShieldAutoSurge = {
            skipped: true,
            reason: "Auto-relay to Sepolia Uniswap v4 requires live server TLS fetch mode (disabled for client sandbox paste)."
          };
        } else if (hasRealPrivateKey(process.env.DEPLOYER_PRIVATE_KEY) && canWriteOnchain()) {
          try {
            const labKeys = [process.env.LAB_A_PRIVATE_KEY, process.env.LAB_B_PRIVATE_KEY, process.env.LAB_C_PRIVATE_KEY];
            const signingLabs = evaluation.labs.filter((l) => l.willSignSchedule).slice(0, 2);
            const keys = signingLabs.map((sl) => labKeys[sl.index]).filter(Boolean);
            if (keys.length === 2) {
              v4ShieldAutoSurge = await signAndRelayV4Quorum({
                sepoliaDep,
                targetState: 2,
                evidenceHash: signingLabs[0].evidenceHash,
                hcsSequence: hcsRecord?.sequenceNumber || 18,
                signerKeys: keys,
                expectedClauseHash: clauseHash
              });
              if (v4ShieldAutoSurge?.txHash) recordOnchainWrite();
            }
          } catch (e) {
            v4ShieldAutoSurge = { error: sanitizeServerError(e) };
          }
        }
      }

      return sendJson(res, 200, { ok: true, fetchMode, liveFetchProof, evaluation, hcsRecord, onchainSettlement, v4ShieldAutoSurge });
    }

    if (pathname === "/api/hedera/agent-hedge" && req.method === "POST") {
      const guardErr = checkLocalMutationGuard(req);
      if (guardErr) return sendJson(res, 403, { ok: false, error: guardErr });
      if (!allowLlmForIp(clientIp)) return sendJson(res, 429, { ok: false, error: "Rate limit exceeded" });
      const body = await readBody(req);
      const check = safeValidate(AgentHedgeSchema, body);
      if (!check.success) return sendJson(res, 400, { ok: false, error: "Invalid hedge params" });
      if (check.data.executeSwap && !canWriteOnchain()) return sendJson(res, 429, { ok: false, error: "Hourly testnet write budget reached." });
      const vaultEvm = hederaDep.policyVault.evmAddress;
      const uwEvm = hederaDep.actors.underwriter.evmAddress;
      const [nextId, gasTank, uwStats, saucer] = await Promise.all([
        hederaPublicClient.readContract({ address: vaultEvm, abi: POLICY_VAULT_ABI, functionName: "nextPolicyId" }),
        hederaPublicClient.readContract({ address: vaultEvm, abi: POLICY_VAULT_ABI, functionName: "availableGasTank" }),
        hederaPublicClient.readContract({ address: vaultEvm, abi: POLICY_VAULT_ABI, functionName: "getUnderwriterStats", args: [uwEvm] }),
        fetchSaucerSwapV2Telemetry().catch(() => null)
      ]);
      const result = await runAutonomousTreasuryHedge({
        activeExposureHbar: tinybarsToHbarStr(uwStats.activeExposure),
        availableGasTankHbar: tinybarsToHbarStr(gasTank),
        totalPoliciesBound: Number(nextId) - 1,
        saucerSwapTelemetry: saucer,
        executeSwap: check.data.executeSwap,
        deployerPrivateKey: hasRealPrivateKey(process.env.DEPLOYER_PRIVATE_KEY) ? process.env.DEPLOYER_PRIVATE_KEY : null,
        apiKey: process.env.OPENCODE_GO_API_KEY
      });
      if (result?.execution?.executed) recordOnchainWrite();
      // Log autonomous bidirectional AI treasury decisions immutably to Hedera HCS Audit Tape
      let hcsRecord = null;
      if (hederaDep?.hcsTopic?.topicId && hasRealHederaAccount(process.env.DEPLOYER_HEDERA_ACCOUNT_ID) && hasRealPrivateKey(process.env.DEPLOYER_PRIVATE_KEY)) {
        let hClient = null;
        try {
          hClient = createHederaClient(process.env.DEPLOYER_HEDERA_ACCOUNT_ID, normalizePrivateKey(process.env.DEPLOYER_PRIVATE_KEY));
          const isUnwind = result.decision.action === "DE_RISK_UNWIND" || result.execution?.direction === "UNWIND";
          hcsRecord = await publishHcsMessage(hClient, hederaDep.hcsTopic.topicId, {
            type: isUnwind ? "AUTONOMOUS_AI_TREASURY_UNWIND" : "AUTONOMOUS_AI_TREASURY_HEDGE",
            agentEns: result.agent.ensName,
            erc8004AgentId: result.agent.erc8004AgentId,
            model: `${result.agent.lab}/${result.agent.model}`,
            action: result.decision.action,
            direction: result.execution?.direction || (isUnwind ? "UNWIND" : "HOLD"),
            pair: result.execution?.pair || null,
            activeExposureHbar: result.vaultSnapshot.activeExposureHbar,
            sauceBalance: result.portfolioSnapshot?.sauceBalance ?? null,
            currentHedgeRatioPct: result.portfolioSnapshot?.currentHedgeRatioPct ?? null,
            targetHedgeRatioPct: result.portfolioSnapshot?.targetHedgeRatioPct ?? null,
            usdcDaiDeviationBps: result.portfolioSnapshot?.usdcDaiDeviationBps ?? null,
            whbarSauceSpot: result.portfolioSnapshot?.whbarSauceSpot ?? null,
            ...(isUnwind
              ? {
                  amountInSauce: result.execution?.actualSauceSpent || result.execution?.amountInSauce || "0",
                  whbarOut: result.execution?.actualWhbarOut || result.execution?.expectedWhbarOut || "0"
                }
              : {
                  amountInHbar: result.execution?.amountInHbar || "0",
                  sauceOut: result.execution?.actualSauceOut || "0"
                }),
            mirrorVerifiedDelta: result.execution?.actualSauceVerifiedOnMirror ?? null,
            txHash: result.execution?.txHash || null
          });
        } catch {} finally {
          if (hClient) hClient.close();
        }
      }
      return sendJson(res, 200, { ok: true, ...result, hcsRecord });
    }

    if (pathname === "/api/v4/surge" && req.method === "POST") {
      const guardErr = checkLocalMutationGuard(req);
      if (guardErr) return sendJson(res, 403, { ok: false, error: guardErr });
      const body = await readBody(req);
      const check = safeValidate(V4SurgeSchema, body);
      if (!check.success) return sendJson(res, 400, { ok: false, error: "targetState must be 0, 1, or 2" });
      if (!hasRealPrivateKey(process.env.DEPLOYER_PRIVATE_KEY) || !hasRealPrivateKey(process.env.LAB_A_PRIVATE_KEY) || !hasRealPrivateKey(process.env.LAB_C_PRIVATE_KEY)) {
        return sendJson(res, 500, { ok: false, error: "Missing Sepolia / Lab signing keys" });
      }
      if (!canWriteOnchain()) return sendJson(res, 429, { ok: false, error: "Hourly testnet write budget reached." });
      const { targetState } = check.data;
      const latestHcs = await fetchHcsMessages(hederaDep.hcsTopic.topicId, 1).catch(() => []);
      const realHcsSeq = latestHcs[0]?.sequenceNumber || 18;
      const evidenceHash = keccak256(encodePacked(["string", "uint8", "uint256"], ["clausecover-v4-sandbox-regime-", targetState, BigInt(Date.now())]));
      const result = await signAndRelayV4Quorum({
        sepoliaDep,
        targetState,
        evidenceHash,
        hcsSequence: realHcsSeq,
        signerKeys: [process.env.LAB_A_PRIVATE_KEY, process.env.LAB_C_PRIVATE_KEY]
      });
      if (!result.skipped && result.txHash) recordOnchainWrite();
      return sendJson(res, 200, { ok: true, alreadyInState: Boolean(result.skipped), ...result });
    }

    if (pathname === "/api/v4/swap" && req.method === "POST") {
      const guardErr = checkLocalMutationGuard(req);
      if (guardErr) return sendJson(res, 403, { ok: false, error: guardErr });
      const body = await readBody(req);
      const check = safeValidate(V4SwapSchema, body);
      if (!check.success) return sendJson(res, 400, { ok: false, error: "Invalid swap params" });
      if (!hasRealPrivateKey(process.env.DEPLOYER_PRIVATE_KEY)) {
        return sendJson(res, 500, { ok: false, error: "Missing DEPLOYER_PRIVATE_KEY" });
      }
      if (!canWriteOnchain()) return sendJson(res, 429, { ok: false, error: "Hourly testnet write budget reached." });
      recordOnchainWrite();
      const { direction, amountInTokens } = check.data;

      const deployer = privateKeyToAccount(normalizePrivateKey(process.env.DEPLOYER_PRIVATE_KEY));
      const walletSepolia = createWalletClient({ account: deployer, chain: sepolia, transport: sepoliaTransport });
      const hookAddr = sepoliaDep.clauseCoverHook.address;
      const routerAddr = sepoliaDep.router.address;
      const poolKey = sepoliaDep.v4Pool.poolKey;
      const poolId = sepoliaDep.v4Pool.poolId;

      const zeroForOne = direction === "toxic";
      const [effState, preview] = await Promise.all([
        sepoliaPublicClient.readContract({ address: hookAddr, abi: CLAUSECOVER_HOOK_ABI, functionName: "effectiveState", args: [poolId] }),
        sepoliaPublicClient.readContract({ address: hookAddr, abi: CLAUSECOVER_HOOK_ABI, functionName: "previewSwapFee", args: [poolId, zeroForOne] })
      ]);
      const stateName = RISK_STATE_NAMES[Number(effState)] || "CALM";
      const feePips = Number(preview[0]);
      const isToxic = Boolean(preview[1]);

      const amountInWei = parseUnits(String(amountInTokens), 18);
      const minOutWei = (amountInWei * 85n) / 100n;
      const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);

      const txHash = await walletSepolia.writeContract({
        address: routerAddr,
        abi: CLAUSECOVER_V4_ROUTER_ABI,
        functionName: "swap",
        args: [poolKey, { zeroForOne, amountSpecified: -amountInWei, sqrtPriceLimitX96: zeroForOne ? MIN_SQRT_PRICE_PLUS_1 : MAX_SQRT_PRICE_MINUS_1 }, minOutWei, deadline],
        gas: 400_000n
      });
      const rcpt = await sepoliaPublicClient.waitForTransactionReceipt({ hash: txHash });
      if (rcpt.status !== "success") return sendJson(res, 502, { ok: false, error: `Uniswap v4 swap reverted (tx=${txHash})` });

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

      return sendJson(res, 200, {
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
      });
    }

    if (pathname.startsWith("/api/")) {
      return sendJson(res, 404, { ok: false, error: `Unknown API route: ${pathname}` });
    }

    let filePath = path.join(PUBLIC_DIR, pathname === "/" ? "index.html" : pathname);
    if (!filePath.startsWith(PUBLIC_DIR + path.sep) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(PUBLIC_DIR, "index.html");
    }
    const ext = path.extname(filePath);
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
    fs.createReadStream(filePath).pipe(res);
  } catch (err) {
    const status = err?.statusCode === 400 || err?.statusCode === 413 ? err.statusCode : 500;
    if (status === 500) console.error("[ClauseCover API Error]", err);
    const safeMsg = String(err?.shortMessage || err?.message || String(err || "Internal server error"))
      .replace(/https?:\/\/[^\s"'<>]+/gi, "[endpoint]")
      .slice(0, 260);
    sendJson(res, status, { ok: false, error: safeMsg });
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`\nClauseCover Local Full-Stack Engine v2.2.0 running at http://127.0.0.1:${PORT}`);
  console.log(`Live UI & Zero-Wallet Judge Sandbox ready.\n`);
});
