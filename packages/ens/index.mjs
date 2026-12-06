import {
  createPublicClient,
  createWalletClient,
  http,
  fallback,
  namehash,
  keccak256,
  toBytes,
  parseAbi,
  parseAbiParameters,
  encodeFunctionData,
  decodeFunctionResult,
  decodeAbiParameters,
  verifyTypedData,
  hashTypedData
} from "viem";
import { mainnet, sepolia } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";

export const MAINNET_ENS_REGISTRY = "0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e";
export const MAINNET_ETH_REGISTRAR_CONTROLLER = "0x253553366Da8546fC250F225fe3d25d0C782303b";
export const MAINNET_PUBLIC_RESOLVER = "0x231b0Ee14048e9dCcD1d247744d114a4EB5E8E63";

// Official live Ethereum Sepolia ENSv2 contracts + ClauseCover's dedicated ENSv2 subregistry & resolver
export const SEPOLIA_ENSV2_CONTRACTS = {
  chainId: 11155111,
  ethRegistrar: "0xf633e7FC17e2bbE0D0965D18ec1821dcB754a3d3",
  ethRegistry: "0xD4eBcbBdF463C9c45784603Db0dDD499BC44A8B4",
  verifiableFactory: "0xDa70306C98E97eCe36F997a21368e53298572991",
  universalResolver: "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe",
  userRegistry: "0x8F0D9915e03777d290Be3651F29662A59B9911a8",
  permissionedResolver: "0x9D61a3823d9Bb315D3FC138D3447F7a2430F6BDD"
};

// Canonical CAIP-10 Hedera Testnet ERC-8004 Registry Identifier (for EIP-8004 registration.json)
export const HEDERA_ERC8004_REGISTRY_REF = "eip155:296:0x8004A818BFB912233c491871b3d84c89A494BD9e";
// Canonical ERC-7930 Interoperable Address hex (version=0x0001, eip155=0x0000, chainRefLen=0x02, 296=0x0128, addrLen=0x14, registry)
export const HEDERA_ERC8004_ERC7930_HEX = "0x00010000020128148004a818bfb912233c491871b3d84c89a494bd9e";

export function buildEnsip25Key(agentId) {
  return `agent-registration[${HEDERA_ERC8004_ERC7930_HEX}][${agentId}]`;
}

const ENS_REGISTRY_ABI = parseAbi([
  "function resolver(bytes32 node) view returns (address)",
  "function owner(bytes32 node) view returns (address)"
]);

const RESOLVER_ABI = parseAbi([
  "function addr(bytes32 node) view returns (address)",
  "function text(bytes32 node, string key) view returns (string)",
  "function data(bytes32 node, string key) view returns (bytes)",
  "function setAddress(bytes name, uint256 coinType, bytes a) external",
  "function setText(bytes name, string key, string value) external",
  "function multicall(bytes[] data) external returns (bytes[] results)",
  "function decodeSetter(bytes setter) view returns (bytes name, uint256 resource, uint256 roleBitmap)",
  "function hasRoles(uint256 resource, uint256 roleBitmap, address account) view returns (bool)"
]);

const USER_REGISTRY_ABI = parseAbi([
  "function register(string label, address owner, address registry, address resolver, uint256 roleBitmap, uint64 expires) external returns (uint256 tokenId)",
  "function getExpiry(uint256 tokenId) view returns (uint64)"
]);

const UNIVERSAL_RESOLVER_ABI = parseAbi([
  "function resolve(bytes name, bytes data) view returns (bytes result, address resolver)"
]);

const CONTROLLER_ABI = parseAbi([
  "function available(string name) view returns (bool)",
  "function rentPrice(string name, uint256 duration) view returns ((uint256 base, uint256 premium))"
]);

const ERC1271_ABI = parseAbi([
  "function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)"
]);
const ERC1271_MAGIC_VALUE = "0x1626ba7e";

const ERC8004_TOKEN_URI_ABI = parseAbi([
  "function tokenURI(uint256 tokenId) view returns (string)"
]);
const HEDERA_ERC8004_REGISTRY_ADDR = "0x8004A818BFB912233c491871b3d84c89A494BD9e";
const HEDERA_TESTNET_CHAIN = {
  id: 296,
  name: "Hedera Testnet",
  nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 },
  rpcUrls: { default: { http: ["https://testnet.hashio.io/api"] } }
};

let _hederaReadClient = null;
function getHederaReadClient() {
  if (!_hederaReadClient) {
    _hederaReadClient = createPublicClient({
      chain: HEDERA_TESTNET_CHAIN,
      transport: http("https://testnet.hashio.io/api", { retryCount: 1, retryDelay: 250, timeout: 6_000 })
    });
  }
  return _hederaReadClient;
}

const _ensip25ReverseCache = new Map();
const _ENSIP25_CACHE_TTL_MS = 5 * 60_000;
const _ERC8004_DESK_MAP = { "267": "actuary", "268": "quant", "269": "contrarian" };
const ACTUARY_LAB_A_ADDRESS = "0x9838bB4A0470C8697F788A75E8af5c3C1b30330B";
let _eacLiveCache = null;

/**
 * Verifies ENSv2 Enhanced Access Control (EAC) least-privilege delegation LIVE on Sepolia PermissionedResolver:
 * proves `actuary.clausecover.eth` (Lab A) has `hasRoles == true` for `agent.eac_heartbeat`
 * and `hasRoles == false` for `agent-endpoint[mcp]`.
 */
export async function verifyEnsv2EacDelegation(sepoliaClient) {
  const now = Date.now();
  if (_eacLiveCache && now - _eacLiveCache.cachedAt < _ENSIP25_CACHE_TTL_MS) {
    return _eacLiveCache.result;
  }
  const actuaryDns = dnsEncode("actuary.clausecover.eth");
  const hbSetter = encodeFunctionData({
    abi: RESOLVER_ABI,
    functionName: "setText",
    args: [actuaryDns, "agent.eac_heartbeat", ""]
  });
  const mcpSetter = encodeFunctionData({
    abi: RESOLVER_ABI,
    functionName: "setText",
    args: [actuaryDns, "agent-endpoint[mcp]", ""]
  });
  const [decHb, decMcp] = await Promise.all([
    sepoliaClient.readContract({
      address: SEPOLIA_ENSV2_CONTRACTS.permissionedResolver,
      abi: RESOLVER_ABI,
      functionName: "decodeSetter",
      args: [hbSetter]
    }),
    sepoliaClient.readContract({
      address: SEPOLIA_ENSV2_CONTRACTS.permissionedResolver,
      abi: RESOLVER_ABI,
      functionName: "decodeSetter",
      args: [mcpSetter]
    })
  ]);
  const [canHeartbeat, canMcp] = await Promise.all([
    sepoliaClient.readContract({
      address: SEPOLIA_ENSV2_CONTRACTS.permissionedResolver,
      abi: RESOLVER_ABI,
      functionName: "hasRoles",
      args: [decHb[1], decHb[2], ACTUARY_LAB_A_ADDRESS]
    }),
    sepoliaClient.readContract({
      address: SEPOLIA_ENSV2_CONTRACTS.permissionedResolver,
      abi: RESOLVER_ABI,
      functionName: "hasRoles",
      args: [decMcp[1], decMcp[2], ACTUARY_LAB_A_ADDRESS]
    })
  ]);
  const result = {
    verified: Boolean(canHeartbeat && !canMcp),
    account: ACTUARY_LAB_A_ADDRESS,
    ensName: "actuary.clausecover.eth",
    scopedKey: "agent.eac_heartbeat",
    scopedAllowed: Boolean(canHeartbeat),
    blockedKey: "agent-endpoint[mcp]",
    blockedDenied: !canMcp
  };
  _eacLiveCache = { result, cachedAt: now };
  return result;
}

/**
 * Verifies the reverse direction of ENSIP-25 on Hedera's canonical ERC-8004 Identity Registry:
 * reads live `tokenURI(agentId)` from `0x8004A818...`, fetches & parses the EIP-8004 registration JSON
 * (strictly allowlisting `https://clausecover.pages.dev/api/agents/{desk}/registration.json` or an injected local resolver),
 * and checks that `services` explicitly declares an `ENS` service entry matching the queried `ensName`.
 */
async function verifyEnsip25ReverseOnHedera(ensName, ensip25Keys, registrationResolver = null) {
  const cleanEns = String(ensName || "").trim().toLowerCase();
  const hederaClient = getHederaReadClient();
  const agentIds = [];
  for (const key of ensip25Keys) {
    const m = key.match(/^agent-registration\[0x00010000020128148004a818bfb912233c491871b3d84c89a494bd9e\]\[(\d+)\]$/i);
    if (m && !agentIds.includes(m[1])) agentIds.push(m[1]);
  }
  if (!agentIds.length) return { checked: 0, verifiedCount: 0, bindings: [] };

  const now = Date.now();
  const bindings = await Promise.all(
    agentIds.slice(0, 6).map(async (idStr) => {
      const expectedDesk = _ERC8004_DESK_MAP[idStr];
      if (!expectedDesk) {
        return { agentId: Number(idStr), tokenUri: null, reverseVerified: false, reason: "unknown_agent_id" };
      }

      const cached = _ensip25ReverseCache.get(idStr);
      let uriStr = null;
      let regJson = null;
      if (cached && now - cached.cachedAt < _ENSIP25_CACHE_TTL_MS) {
        uriStr = cached.tokenUri;
        regJson = cached.regJson;
      } else {
        try {
          const uri = await hederaClient.readContract({
            address: HEDERA_ERC8004_REGISTRY_ADDR,
            abi: ERC8004_TOKEN_URI_ABI,
            functionName: "tokenURI",
            args: [BigInt(idStr)]
          });
          uriStr = String(uri || "");
          // SSRF-safe allowlist matching exact expectedDesk before fetching EIP-8004 registration JSON
          const uriMatch = uriStr.match(/^https:\/\/clausecover\.pages\.dev\/api\/agents\/(actuary|quant|contrarian)\/registration\.json$/);
          if (uriMatch && uriMatch[1] === expectedDesk) {
            if (typeof registrationResolver === "function") {
              regJson = registrationResolver(uriMatch[1]);
            } else {
              for (let attempt = 0; attempt < 2; attempt++) {
                try {
                  const resp = await fetch(uriStr, {
                    headers: { Accept: "application/json" },
                    redirect: "manual",
                    signal: AbortSignal.timeout(6_000)
                  });
                  if (resp.ok) {
                    regJson = await resp.json().catch(() => null);
                    if (regJson) break;
                  }
                } catch {}
                if (attempt === 0) await new Promise((r) => setTimeout(r, 250));
              }
            }
          }
          // NEVER negative-cache transient fetch failures (only cache when regJson resolved or URI is non-matching)
          if (regJson || !(uriMatch && uriMatch[1] === expectedDesk)) {
            _ensip25ReverseCache.set(idStr, { tokenUri: uriStr, regJson, cachedAt: now });
          }
        } catch (err) {
          return { agentId: Number(idStr), tokenUri: null, reverseVerified: false, error: err.message?.slice(0, 60) };
        }
      }

      const services = Array.isArray(regJson?.services) ? regJson.services : [];
      const registrations = Array.isArray(regJson?.registrations) ? regJson.registrations : [];
      const regMatchesAgentId = registrations.some((r) => Number(r?.agentId) === Number(idStr));
      const ensEndpoints = services
        .filter((s) => String(s?.name || "").toUpperCase() === "ENS" && typeof s?.endpoint === "string")
        .map((s) => s.endpoint.trim().toLowerCase());
      const matchesExactService = ensEndpoints.includes(cleanEns);
      const matchesRootViaDesk =
        cleanEns === "clausecover.eth" && ensEndpoints.includes(`${expectedDesk}.clausecover.eth`);
      const verified = Boolean(regJson && regMatchesAgentId && (matchesExactService || matchesRootViaDesk));
      return {
        agentId: Number(idStr),
        tokenUri: uriStr,
        declaredEnsServices: ensEndpoints,
        registrationParsed: Boolean(regJson),
        reverseVerified: verified
      };
    })
  );
  const verifiedCount = bindings.filter((b) => b.reverseVerified).length;
  return { checked: bindings.length, verifiedCount, bindings };
}

/**
 * Verifies a single ENSIP-28 Consent signature supporting BOTH:
 * - Smart contract accounts (including EIP-7702 delegated code) via ERC-1271 `isValidSignature(bytes32, bytes) == 0x1626ba7e`
 * - Externally Owned Accounts (EOAs) via EIP-712 `verifyTypedData`
 * Fail-closed invariant:
 * - Requires a chain-specific RPC client (`targetClient`) to inspect bytecode before EOA verification.
 * - If `getBytecode()` fails or times out, NEVER falls through to EOA `verifyTypedData`.
 * - Once non-empty bytecode is detected, NEVER falls through to EOA `verifyTypedData`.
 */
export async function verifyEnsip28Signature({ node, chainId, address, expiresAt, signature, targetClient = null }) {
  const message = { node, accountChainId: BigInt(chainId), account: address, expiresAt: BigInt(expiresAt) };
  if (!targetClient) {
    return { verified: false, verificationMethod: "unsupported-chain-no-rpc" };
  }
  let bytecode = null;
  try {
    bytecode = await targetClient.getBytecode({ address });
  } catch {
    return { verified: false, verificationMethod: "bytecode-check-failed" };
  }
  if (bytecode && bytecode !== "0x") {
    try {
      const digest = hashTypedData({
        domain: ENSIP28_SEPOLIA_DOMAIN,
        types: ENSIP28_CONSENT_TYPES,
        primaryType: "Consent",
        message
      });
      const magic = await targetClient.readContract({
        address,
        abi: ERC1271_ABI,
        functionName: "isValidSignature",
        args: [digest, signature]
      });
      return {
        verified: String(magic || "").toLowerCase() === ERC1271_MAGIC_VALUE,
        verificationMethod: "eip1271-contract"
      };
    } catch {
      return { verified: false, verificationMethod: "eip1271-contract" };
    }
  }
  try {
    const sigValid = await verifyTypedData({
      address,
      domain: ENSIP28_SEPOLIA_DOMAIN,
      types: ENSIP28_CONSENT_TYPES,
      primaryType: "Consent",
      message,
      signature
    });
    return { verified: Boolean(sigValid), verificationMethod: "eip712-eoa" };
  } catch {
    return { verified: false, verificationMethod: "eip712-eoa" };
  }
}

export function dnsEncode(name) {
  const clean = String(name || "").trim().toLowerCase().replace(/\.$/, "");
  if (!clean || clean.length > 253) throw new Error("Invalid ENS name length");
  const parts = clean.split(".").filter(Boolean);
  const bytes = [];
  for (const part of parts) {
    const encoded = new TextEncoder().encode(part);
    if (encoded.length === 0 || encoded.length > 63) {
      throw new Error(`Invalid ENS label length (${encoded.length} bytes)`);
    }
    bytes.push(encoded.length, ...encoded);
  }
  bytes.push(0);
  return "0x" + bytes.map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Creates Multicall3-batched, multi-RPC-fallback clients so resolving 14 root records + 42 subname records
 * packs into 1–2 RPC calls instead of 56 concurrent HTTP requests (eliminating public RPC rate limits).
 */
export function createEnsClients(sepoliaRpcUrl = null) {
  const sepTransports = [];
  if (sepoliaRpcUrl && /^https:\/\//i.test(String(sepoliaRpcUrl))) {
    sepTransports.push(http(String(sepoliaRpcUrl), { retryCount: 1, timeout: 8_000 }));
  }
  sepTransports.push(
    http("https://ethereum-sepolia-rpc.publicnode.com", { retryCount: 2, timeout: 8_000 }),
    http("https://sepolia.gateway.tenderly.co", { retryCount: 2, timeout: 8_000 })
  );
  return {
    mainnetClient: createPublicClient({
      chain: mainnet,
      batch: { multicall: { batchSize: 4096, wait: 16 } },
      transport: fallback([
        http("https://ethereum-rpc.publicnode.com", { retryCount: 2, timeout: 8_000 }),
        http("https://mainnet.gateway.tenderly.co", { retryCount: 2, timeout: 8_000 })
      ])
    }),
    sepoliaClient: createPublicClient({
      chain: sepolia,
      batch: { multicall: { batchSize: 4096, wait: 16 } },
      transport: fallback(sepTransports)
    })
  };
}

export const CLAUSECOVER_TEXT_KEYS = [
  "url",
  "description",
  "policy.flagship.id",
  "policy.flagship.clause",
  "policy.flagship.hash",
  "policy.flagship.sources",
  "policy.vault.hedera",
  "policy.hcs.topic",
  "policy.hook.sepolia",
  "tribunal.quorum",
  "tribunal.labs",
  "agent-context",
  "agent-endpoint[mcp]",
  "agent-endpoint[a2a]",
  "agent-endpoint[web]",
  buildEnsip25Key(267),
  buildEnsip25Key(268),
  buildEnsip25Key(269)
];

export const CLAUSECOVER_SUBNAME_KEYS = [
  "url",
  "description",
  "agent.role",
  "agent.model",
  "agent.risk_loading",
  "agent.eac_heartbeat",
  "agent-context",
  "agent-endpoint[mcp]",
  "agent-endpoint[a2a]",
  "agent-endpoint[web]",
  "hedera.account",
  "erc8004.agentId",
  "policy.id",
  "policy.status",
  "policy.clause",
  "policy.hash",
  "policy.clause_hash",
  "policy.sources",
  "policy.allowed_domains",
  "policy.vault.hedera",
  "policy.vault",
  "policy.payout.hbar",
  "policy.payout_hbar",
  "policy.schedule_id",
  buildEnsip25Key(267),
  buildEnsip25Key(268),
  buildEnsip25Key(269)
];

export const ENSIP_DATA_KEYS = ["payment-preference", "accounts-chains", "accounts[296]", "accounts[11155111]"];

export const CLAUSECOVER_AGENT_SUBNAMES = [
  "actuary.clausecover.eth",
  "quant.clausecover.eth",
  "contrarian.clausecover.eth",
  "tribunal-anthropic.clausecover.eth",
  "tribunal-openai.clausecover.eth",
  "tribunal-deepseek.clausecover.eth"
];

/**
 * Resolves ANY ENSv2 name on Ethereum Sepolia via Official UniversalResolver (0xeEeEEEeE...)
 * using Multicall3 batching so all addr + text reads settle cleanly in a single RPC call.
 */
const ENSIP28_SEPOLIA_DOMAIN = {
  name: "ENS Name Owned Accounts",
  version: "1",
  chainId: 11155111
};
const ENSIP28_CONSENT_TYPES = {
  Consent: [
    { name: "node", type: "bytes32" },
    { name: "accountChainId", type: "uint256" },
    { name: "account", type: "address" },
    { name: "expiresAt", type: "uint256" }
  ]
};

const CHAIN_META = {
  1: { name: "Ethereum Mainnet", nativeAsset: "ETH" },
  296: { name: "Hedera Testnet", nativeAsset: "HBAR" },
  11155111: { name: "Ethereum Sepolia", nativeAsset: "ETH" }
};

/**
 * Fail-closed ENSIP-31 ERC-7930 Payment Preferences binary parser.
 * Spec: concatenated ERC-7930 Interoperable Addresses; if ANY entry is malformed or truncated,
 * the entire record MUST be rejected (returns valid: false, rails: []).
 */
export function parseEnsip31PaymentPreference(hexBytes) {
  if (!hexBytes || typeof hexBytes !== "string" || !/^0x[0-9a-fA-F]+$/.test(hexBytes) || hexBytes.length < 14) {
    return { valid: false, rails: [], raw: hexBytes || null };
  }
  const clean = hexBytes.slice(2);
  if (clean.length % 2 !== 0) return { valid: false, rails: [], raw: hexBytes };
  const bytes = new Uint8Array(clean.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);

  const rails = [];
  const seenRails = new Set();
  let pos = 0;
  while (pos < bytes.length) {
    if (pos + 6 > bytes.length) return { valid: false, rails: [], raw: hexBytes };
    const version = (bytes[pos] << 8) | bytes[pos + 1];
    const chainType = (bytes[pos + 2] << 8) | bytes[pos + 3];
    const chainRefLen = bytes[pos + 4];
    pos += 5;
    // ENSIP-31 / ERC-7930: version must be 1, EIP-155 chainType (0x0000), and chainRefLen in 1..6 bytes
    if (version !== 1 || chainType !== 0 || chainRefLen === 0 || chainRefLen > 6 || pos + chainRefLen + 1 > bytes.length) {
      return { valid: false, rails: [], raw: hexBytes };
    }
    const chainRefSlice = bytes.slice(pos, pos + chainRefLen);
    // EIP-155 chainReference must be minimal big-endian (no leading zero byte)
    if (chainRefSlice[0] === 0) {
      return { valid: false, rails: [], raw: hexBytes };
    }
    const chainRefHex =
      "0x" +
      Array.from(chainRefSlice)
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
    let chainIdBig = 0n;
    for (let j = 0; j < chainRefLen; j++) chainIdBig = (chainIdBig << 8n) | BigInt(chainRefSlice[j]);
    const chainId = Number(chainIdBig);
    pos += chainRefLen;
    const addrLen = bytes[pos];
    pos += 1;
    if (pos + addrLen > bytes.length) return { valid: false, rails: [], raw: hexBytes };
    // EIP-155 token address must be 0 (native asset) or 20 bytes (ERC-20)
    if (addrLen !== 0 && addrLen !== 20) {
      return { valid: false, rails: [], raw: hexBytes };
    }
    const addrHex =
      addrLen === 0
        ? null
        : "0x" +
          Array.from(bytes.slice(pos, pos + addrLen))
            .map((b) => b.toString(16).padStart(2, "0"))
            .join("");
    pos += addrLen;
    const railKey = `${chainId}:${addrHex || "native"}`;
    if (seenRails.has(railKey)) {
      return { valid: false, rails: [], raw: hexBytes };
    }
    seenRails.add(railKey);
    const meta =
      CHAIN_META[chainId]
        ? CHAIN_META[chainId]
        : { name: `Chain ${chainId}`, nativeAsset: "NATIVE" };
    rails.push({
      version,
      chainType: "eip155",
      chainId,
      chainReference: chainRefHex,
      chainName: meta.name,
      asset: addrLen === 0 ? meta.nativeAsset : addrHex,
      isNative: addrLen === 0
    });
  }
  return { valid: rails.length > 0, rails, raw: hexBytes };
}

/**
 * Live runtime ENSIP-28 EIP-712 / ERC-1271 Consent verifier (EOA + smart-account verification).
 * Decodes `accounts-chains` + `accounts[<chainId>]` (fetching additional chain lists dynamically),
 * fetches each `accounts[<chainId>][<lowercaseAddr>]` record via Sepolia UniversalResolver,
 * decodes `(uint256 expiresAt, bytes signature)`, verifies the EIP-712 Consent signature against
 * the ENSIP-28 domain separator, and validates expiry bounds (<= 2y) & strict address hygiene.
 */
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const MAX_ENSIP28_CHAINS = 4;
const MAX_ENSIP28_ACCOUNTS = 12;

export async function verifyEnsip28OperatedAccounts(ensName, node, dataRecords, sepoliaClient) {
  const chainsHex = dataRecords?.["accounts-chains"];
  if (!chainsHex || chainsHex === "0x") {
    return { present: false, verifiedCount: 0, totalCount: 0, accounts: [] };
  }
  const cleanChains = chainsHex.slice(2);
  if (cleanChains.length === 0 || cleanChains.length % 64 !== 0 || !/^[0-9a-fA-F]+$/.test(cleanChains)) {
    return { present: true, verifiedCount: 0, totalCount: 0, allVerified: false, accounts: [], error: "Malformed accounts-chains" };
  }
  const chainIds = [];
  const seenChains = new Set();
  let truncated = false;
  for (let i = 0; i < cleanChains.length; i += 64) {
    const cid = BigInt("0x" + cleanChains.slice(i, i + 64));
    const key = cid.toString();
    if (seenChains.has(key)) continue;
    if (chainIds.length >= MAX_ENSIP28_CHAINS) {
      truncated = true;
      break;
    }
    seenChains.add(key);
    chainIds.push(cid);
  }

  const dnsName = dnsEncode(ensName);
  const nowSec = BigInt(Math.floor(Date.now() / 1000));
  const maxExpirySec = nowSec + BigInt(2 * 365 * 86400);
  const targets = [];
  const seenTargets = new Set();
  let hasMalformedRecord = false;

  // Dynamically fetch any accounts[<cid>] list not already pre-fetched in dataRecords
  const resolvedChainAddrs = await Promise.all(
    chainIds.map(async (cid) => {
      const key = `accounts[${cid.toString()}]`;
      if (dataRecords?.[key] && dataRecords[key] !== "0x") return { cid, hex: dataRecords[key], fetchFailed: false };
      if (!sepoliaClient) return { cid, hex: null, fetchFailed: true };
      try {
        const res = await sepoliaClient.readContract({
          address: SEPOLIA_ENSV2_CONTRACTS.universalResolver,
          abi: UNIVERSAL_RESOLVER_ABI,
          functionName: "resolve",
          args: [dnsName, encodeFunctionData({ abi: RESOLVER_ABI, functionName: "data", args: [node, key] })]
        });
        const hex = decodeFunctionResult({ abi: RESOLVER_ABI, functionName: "data", data: res[0] });
        return { cid, hex, fetchFailed: false };
      } catch {
        return { cid, hex: null, fetchFailed: true };
      }
    })
  );

  for (const { cid, hex: addrsHex, fetchFailed } of resolvedChainAddrs) {
    if (fetchFailed) {
      hasMalformedRecord = true;
      continue;
    }
    if (!addrsHex || addrsHex === "0x") continue;
    const cleanAddrs = addrsHex.slice(2);
    if (cleanAddrs.length % 64 !== 0 || !/^[0-9a-fA-F]+$/.test(cleanAddrs)) {
      hasMalformedRecord = true;
      continue;
    }
    for (let i = 0; i < cleanAddrs.length; i += 64) {
      const upper12 = cleanAddrs.slice(i, i + 24);
      const addr = ("0x" + cleanAddrs.slice(i + 24, i + 64)).toLowerCase();
      // Validate address hygiene BEFORE deduplication so a malformed duplicate never slips past
      if (!/^0{24}$/.test(upper12) || addr === ZERO_ADDRESS) {
        hasMalformedRecord = true;
        if (targets.length < MAX_ENSIP28_ACCOUNTS) {
          targets.push({ chainId: cid, address: addr, malformedAddress: true });
        }
        continue;
      }
      const dedupKey = `${cid.toString()}:${addr}`;
      if (seenTargets.has(dedupKey)) continue;
      if (targets.length >= MAX_ENSIP28_ACCOUNTS) {
        truncated = true;
        break;
      }
      seenTargets.add(dedupKey);
      targets.push({ chainId: cid, address: addr, malformedAddress: false });
    }
  }

  let mainnetReadClient = null;
  const getTargetClient = (cid) => {
    if (cid === 11155111n) return sepoliaClient;
    if (cid === 296n) return getHederaReadClient();
    if (cid === 1n) {
      if (!mainnetReadClient) mainnetReadClient = createEnsClients().mainnetClient;
      return mainnetReadClient;
    }
    return null;
  };

  const safeBigToNum = (v) => (v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v.toString());
  const results = await Promise.all(
    targets.map(async ({ chainId, address, malformedAddress }) => {
      const safeCid = safeBigToNum(chainId);
      if (malformedAddress) {
        return { chainId: safeCid, address, verified: false, reason: "invalid_address_encoding" };
      }
      const key = `accounts[${chainId.toString()}][${address}]`;
      try {
        const res = await sepoliaClient.readContract({
          address: SEPOLIA_ENSV2_CONTRACTS.universalResolver,
          abi: UNIVERSAL_RESOLVER_ABI,
          functionName: "resolve",
          args: [dnsName, encodeFunctionData({ abi: RESOLVER_ABI, functionName: "data", args: [node, key] })]
        });
        const consentBytes = decodeFunctionResult({ abi: RESOLVER_ABI, functionName: "data", data: res[0] });
        if (!consentBytes || consentBytes === "0x") {
          return { chainId: safeCid, address, verified: false, reason: "missing_consent_record" };
        }
        const [expiresAt, signature] = decodeAbiParameters(parseAbiParameters("uint256, bytes"), consentBytes);
        const safeExp = safeBigToNum(expiresAt);
        if (!signature || signature === "0x") {
          return { chainId: safeCid, address, expiresAt: safeExp, verified: false, reason: "empty_signature" };
        }
        if (expiresAt === 0n || expiresAt <= nowSec || expiresAt > maxExpirySec) {
          return { chainId: safeCid, address, expiresAt: safeExp, verified: false, reason: "invalid_expiry" };
        }
        const check = await verifyEnsip28Signature({
          node,
          chainId,
          address,
          expiresAt,
          signature,
          targetClient: getTargetClient(chainId)
        });
        return {
          chainId: safeCid,
          address,
          expiresAt: safeExp,
          expiresUtc: typeof safeExp === "number" ? new Date(safeExp * 1000).toISOString() : null,
          verificationMethod: check.verificationMethod,
          verified: check.verified
        };
      } catch (err) {
        return { chainId: safeCid, address, verified: false, reason: err.message?.slice(0, 80) || "verify_error" };
      }
    })
  );

  const verifiedCount = results.filter((r) => r.verified).length;
  return {
    present: true,
    verificationMethod: "eip712-eoa+erc1271",
    verifiedCount,
    totalCount: results.length,
    truncated,
    hasMalformedRecord,
    allVerified: !hasMalformedRecord && !truncated && results.length > 0 && verifiedCount === results.length,
    accounts: results
  };
}

export async function resolveSepoliaEnsv2Name(
  ensName,
  textKeys = CLAUSECOVER_TEXT_KEYS,
  sharedClient = null,
  options = {}
) {
  const { skipDeepVerification = false, registrationResolver = null } = options || {};
  const sepoliaClient = sharedClient || createEnsClients().sepoliaClient;
  const cleanName = String(ensName || "").trim().toLowerCase();
  const node = namehash(cleanName);
  const dnsName = dnsEncode(cleanName);

  const addrPromise = sepoliaClient
    .readContract({
      address: SEPOLIA_ENSV2_CONTRACTS.universalResolver,
      abi: UNIVERSAL_RESOLVER_ABI,
      functionName: "resolve",
      args: [dnsName, encodeFunctionData({ abi: RESOLVER_ABI, functionName: "addr", args: [node] })]
    })
    .catch(() => null);

  const textPromises = textKeys.map((k) =>
    sepoliaClient
      .readContract({
        address: SEPOLIA_ENSV2_CONTRACTS.universalResolver,
        abi: UNIVERSAL_RESOLVER_ABI,
        functionName: "resolve",
        args: [dnsName, encodeFunctionData({ abi: RESOLVER_ABI, functionName: "text", args: [node, k] })]
      })
      .then((res) => [k, res])
      .catch(() => [k, null])
  );

  const dataKeys = !skipDeepVerification && textKeys.includes("agent-endpoint[mcp]") ? ENSIP_DATA_KEYS : [];
  const dataPromises = dataKeys.map((dk) =>
    sepoliaClient
      .readContract({
        address: SEPOLIA_ENSV2_CONTRACTS.universalResolver,
        abi: UNIVERSAL_RESOLVER_ABI,
        functionName: "resolve",
        args: [dnsName, encodeFunctionData({ abi: RESOLVER_ABI, functionName: "data", args: [node, dk] })]
      })
      .then((res) => [dk, res])
      .catch(() => [dk, null])
  );

  const [addrRes, textResults, dataResults] = await Promise.all([
    addrPromise,
    Promise.all(textPromises),
    Promise.all(dataPromises)
  ]);

  let resolver = null;
  let resolvedAddr = null;
  if (addrRes) {
    resolver = addrRes[1];
    try {
      const decoded = decodeFunctionResult({ abi: RESOLVER_ABI, functionName: "addr", data: addrRes[0] });
      if (decoded && decoded !== "0x0000000000000000000000000000000000000000") {
        resolvedAddr = decoded;
      }
    } catch {}
  }

  const records = {};
  for (const [k, res] of textResults) {
    if (!res) continue;
    if (!resolver && res[1]) resolver = res[1];
    try {
      const val = decodeFunctionResult({ abi: RESOLVER_ABI, functionName: "text", data: res[0] });
      if (val) records[k] = val;
    } catch {}
  }

  const dataRecords = {};
  for (const [dk, res] of dataResults) {
    if (!res) continue;
    if (!resolver && res[1]) resolver = res[1];
    try {
      const val = decodeFunctionResult({ abi: RESOLVER_ABI, functionName: "data", data: res[0] });
      if (val && val !== "0x") dataRecords[dk] = val;
    } catch {}
  }

  const ensip31Parsed = dataRecords["payment-preference"]
    ? parseEnsip31PaymentPreference(dataRecords["payment-preference"])
    : null;
  const ensip25Keys = Object.keys(records).filter(
    (k) => k.startsWith("agent-registration[") && String(records[k] || "").trim().length > 0
  );
  const [ensip28Verified, ensip25Reverse, eacLive] = skipDeepVerification
    ? [null, null, null]
    : await Promise.all([
        dataRecords["accounts-chains"]
          ? verifyEnsip28OperatedAccounts(cleanName, node, dataRecords, sepoliaClient).catch(() => null)
          : Promise.resolve(null),
        ensip25Keys.length > 0
          ? verifyEnsip25ReverseOnHedera(cleanName, ensip25Keys, registrationResolver).catch(() => null)
          : Promise.resolve(null),
        cleanName === "clausecover.eth" || cleanName === "actuary.clausecover.eth"
          ? verifyEnsv2EacDelegation(sepoliaClient).catch(() => null)
          : Promise.resolve(null)
      ]);

  const registered = Boolean(
    resolver &&
      resolver !== "0x0000000000000000000000000000000000000000" &&
      (resolvedAddr || Object.keys(records).length > 0 || Object.keys(dataRecords).length > 0)
  );
  const ensip25Bidirectional = Boolean(
    ensip25Keys.length > 0 && (ensip25Reverse?.verifiedCount || 0) === ensip25Keys.length
  );

  return {
    ensName: cleanName,
    network: "sepolia-ensv2",
    node,
    registered,
    resolver,
    resolvedAddr,
    records,
    dataRecords,
    liveStandardsVerification: {
      ensip25Verified: ensip25Bidirectional,
      ensip25Count: ensip25Keys.length,
      ensip25ReverseVerifiedCount: ensip25Reverse?.verifiedCount || 0,
      ensip25Bidirectional,
      ensip25Bindings: ensip25Reverse?.bindings || [],
      ensip26LiveEndpoints: Boolean(records["agent-endpoint[mcp]"] && records["agent-endpoint[a2a]"]),
      ensip28: ensip28Verified,
      ensip31: ensip31Parsed,
      eacLive
    },
    universalResolver: SEPOLIA_ENSV2_CONTRACTS.universalResolver,
    appEnsUrl: `https://explorer.ens.domains/${cleanName}`
  };
}

/**
 * Resolves all 6 ClauseCover AI Underwriter & Tribunal agent subnames in a shared Multicall3 batch.
 */
export async function resolveClauseCoverAgentDirectory(sharedClient = null) {
  const sepoliaClient = sharedClient || createEnsClients().sepoliaClient;
  const keys = [
    "description",
    "agent.role",
    "agent.model",
    "agent.risk_loading",
    "agent.eac_heartbeat",
    "agent-context",
    "agent-endpoint[mcp]",
    "agent-endpoint[a2a]",
    "hedera.account",
    "erc8004.agentId",
    buildEnsip25Key(267),
    buildEnsip25Key(268),
    buildEnsip25Key(269)
  ];
  return Promise.all(
    CLAUSECOVER_AGENT_SUBNAMES.map((name) =>
      resolveSepoliaEnsv2Name(name, keys, sepoliaClient, { skipDeepVerification: true })
    )
  );
}

/**
 * Load-bearing ENSv2 helper used directly by `/api/rfq` to pull each competing AI underwriter's
 * on-chain `agent.risk_loading`, `erc8004.agentId`, and distinct EVM address via UniversalResolver.
 */
export async function resolveUnderwriterEnsOverrides(sharedClient = null) {
  const sepoliaClient = sharedClient || createEnsClients().sepoliaClient;
  const deskSpecs = [
    { name: "actuary.clausecover.eth", agentId: 267 },
    { name: "quant.clausecover.eth", agentId: 268 },
    { name: "contrarian.clausecover.eth", agentId: 269 }
  ];
  const list = await Promise.all(
    deskSpecs.map(({ name, agentId }) =>
      resolveSepoliaEnsv2Name(
        name,
        ["agent.model", "agent.risk_loading", "hedera.account", "erc8004.agentId", buildEnsip25Key(agentId)],
        sepoliaClient,
        { skipDeepVerification: true }
      )
    )
  );
  const map = {};
  for (const item of list) map[item.ensName] = item;
  return map;
}

/**
 * Mints a live policy subname (`policy-<id>.clausecover.eth`) on ClauseCover's Sepolia ENSv2 UserRegistry
 * and writes canonical `policy.clause`, `policy.hash`, `policy.sources`, `policy.vault.hedera` to PermissionedResolver.
 */
export async function mintPolicySubnameOnSepolia({
  policyId,
  clauseText,
  allowedDomains = [],
  clauseHash,
  hederaVaultId,
  payoutHbar,
  privateKey,
  sepoliaRpcUrl = null
}) {
  const cleanPk = String(privateKey || "").trim();
  const normPk = cleanPk.startsWith("0x") ? cleanPk : `0x${cleanPk}`;
  const account = privateKeyToAccount(normPk);
  const label = `policy-${policyId}`;
  const fullName = `${label}.clausecover.eth`;
  const node = namehash(fullName);

  const rpcList = [];
  if (sepoliaRpcUrl && /^https:\/\//i.test(String(sepoliaRpcUrl))) {
    rpcList.push(http(String(sepoliaRpcUrl), { retryCount: 1, timeout: 8_000 }));
  }
  rpcList.push(
    http("https://ethereum-sepolia-rpc.publicnode.com", { retryCount: 2, timeout: 8_000 }),
    http("https://sepolia.gateway.tenderly.co", { retryCount: 2, timeout: 8_000 })
  );
  const transport = fallback(rpcList);
  const publicClient = createPublicClient({ chain: sepolia, transport });
  const walletClient = createWalletClient({ account, chain: sepolia, transport });

  const ZERO_ADDR = "0x0000000000000000000000000000000000000000";
  const expires = BigInt(Math.floor(Date.now() / 1000) + 365 * 86400);
  const fullDns = dnsEncode(fullName);

  // 1. Register subname on ClauseCover's dedicated Sepolia ENSv2 UserRegistry (skip if already exists)
  let regTx = null;
  try {
    regTx = await walletClient.writeContract({
      address: SEPOLIA_ENSV2_CONTRACTS.userRegistry,
      abi: USER_REGISTRY_ABI,
      functionName: "register",
      args: [label, account.address, ZERO_ADDR, SEPOLIA_ENSV2_CONTRACTS.permissionedResolver, 0n, expires]
    });
    const regRcpt = await publicClient.waitForTransactionReceipt({ hash: regTx, pollingInterval: 6_000 });
    if (regRcpt.status !== "success") throw new Error(`ENSv2 subname register reverted for ${fullName}`);
  } catch (e) {
    // Query UserRegistry.getExpiry(labelHash) directly — UniversalResolver walks up to the parent
    // wildcard resolver for unregistered subnames, so resolver !== ZERO_ADDR is NOT proof of registration!
    const labelTokenId = BigInt(keccak256(toBytes(label)));
    const regExpiry = await publicClient
      .readContract({
        address: SEPOLIA_ENSV2_CONTRACTS.userRegistry,
        abi: USER_REGISTRY_ABI,
        functionName: "getExpiry",
        args: [labelTokenId]
      })
      .catch(() => 0n);
    const alreadyExists = regExpiry > BigInt(Math.floor(Date.now() / 1000));
    if (!alreadyExists) throw e;
  }

  // 2. Write canonical policy text records in ONE atomic PermissionedResolver multicall (ENSv2 dns-encoded name!)
  const records = {
    description: `ClauseCover Parametric Policy #${policyId} on Hedera PolicyVaultV2 (${hederaVaultId})`,
    "policy.id": String(policyId),
    "policy.status": "ACTIVE",
    "policy.clause": String(clauseText || "").slice(0, 2000),
    "policy.hash": String(clauseHash || ""),
    "policy.sources": (Array.isArray(allowedDomains) ? allowedDomains : []).join(","),
    "policy.vault.hedera": String(hederaVaultId || ""),
    "policy.payout.hbar": String(payoutHbar || "")
  };
  const calls = [
    encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setAddress", args: [fullDns, 60n, account.address] }),
    ...Object.entries(records).map(([k, v]) =>
      encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [fullDns, k, v] })
    )
  ];
  const setTx = await walletClient.writeContract({
    address: SEPOLIA_ENSV2_CONTRACTS.permissionedResolver,
    abi: RESOLVER_ABI,
    functionName: "multicall",
    args: [calls]
  });
  const setRcpt = await publicClient.waitForTransactionReceipt({ hash: setTx, pollingInterval: 6_000 });
  if (setRcpt.status !== "success") throw new Error(`ENSv2 resolver multicall reverted for ${fullName}`);

  return {
    ensName: fullName,
    node,
    registerTx: regTx,
    setRecordsTx: setTx,
    explorerUrl: `https://explorer.ens.domains/${fullName}`,
    etherscanSetTxUrl: `https://sepolia.etherscan.io/tx/${setTx}`
  };
}

/**
 * Resolves a live ENS policy root or ANY `.eth` / `*.clausecover.eth` name from Ethereum Mainnet
 * OR Ethereum Sepolia ENSv2 using Multicall3 batching.
 */
export async function resolveEnsPolicyRoot(
  ensName = "clausecover.eth",
  network = "auto",
  sharedClients = null,
  options = {}
) {
  const clients = sharedClients || createEnsClients();
  const cleanName = String(ensName || "clausecover.eth").trim().toLowerCase();
  const isSubname = cleanName.split(".").length > 2;
  const sepoliaKeys = isSubname ? CLAUSECOVER_SUBNAME_KEYS : CLAUSECOVER_TEXT_KEYS;

  if (network === "sepolia" || network === "sepolia-ensv2") {
    return resolveSepoliaEnsv2Name(cleanName, sepoliaKeys, clients.sepoliaClient, options);
  }

  const { mainnetClient, sepoliaClient } = clients;
  const node = namehash(cleanName);
  const label = cleanName.replace(/\.eth$/i, "");
  const mainnetKeys = isSubname ? CLAUSECOVER_SUBNAME_KEYS : [...CLAUSECOVER_TEXT_KEYS, "avatar", "com.twitter", "com.github"];

  const mainnetChecks = (async () => {
    let availableOnMainnet = null;
    let rentPriceWei = null;
    let owner = "0x0000000000000000000000000000000000000000";
    let resolver = "0x0000000000000000000000000000000000000000";
    const records = {};
    let resolvedAddr = null;

    try {
      const calls = [
        mainnetClient.readContract({ address: MAINNET_ENS_REGISTRY, abi: ENS_REGISTRY_ABI, functionName: "owner", args: [node] }),
        mainnetClient.readContract({ address: MAINNET_ENS_REGISTRY, abi: ENS_REGISTRY_ABI, functionName: "resolver", args: [node] })
      ];
      if (!label.includes(".") && cleanName.endsWith(".eth")) {
        calls.push(
          mainnetClient.readContract({ address: MAINNET_ETH_REGISTRAR_CONTROLLER, abi: CONTROLLER_ABI, functionName: "available", args: [label] }).catch(() => null),
          mainnetClient.readContract({ address: MAINNET_ETH_REGISTRAR_CONTROLLER, abi: CONTROLLER_ABI, functionName: "rentPrice", args: [label, 31536000n] }).catch(() => null)
        );
      }
      const [ow, res, avail, price] = await Promise.all(calls);
      owner = ow || owner;
      resolver = res || resolver;
      availableOnMainnet = avail ?? null;
      if (price) rentPriceWei = (price.base + price.premium).toString();

      if (resolver && resolver !== "0x0000000000000000000000000000000000000000") {
        const [a, ...txts] = await Promise.all([
          mainnetClient.readContract({ address: resolver, abi: RESOLVER_ABI, functionName: "addr", args: [node] }).catch(() => null),
          ...mainnetKeys.map((k) =>
            mainnetClient.readContract({ address: resolver, abi: RESOLVER_ABI, functionName: "text", args: [node, k] }).then((v) => [k, v]).catch(() => [k, ""])
          )
        ]);
        resolvedAddr = a;
        for (const [k, v] of txts) if (v) records[k] = v;
      }
    } catch {}

    return {
      mainnetRegistered: owner !== "0x0000000000000000000000000000000000000000",
      availableOnMainnet,
      rentPriceWei,
      owner,
      resolver,
      resolvedAddr,
      records
    };
  })();

  const [mRes, sRes] = await Promise.all([
    mainnetChecks,
    resolveSepoliaEnsv2Name(cleanName, sepoliaKeys, sepoliaClient, options).catch(() => null)
  ]);

  if (mRes.mainnetRegistered) {
    // Strictly isolate Mainnet responses from Sepolia records/standards to prevent cross-network spoofing (M2)
    return {
      ensName: cleanName,
      network: "mainnet",
      node,
      registered: true,
      mainnetRegistered: true,
      sepoliaEnsv2Registered: Boolean(sRes?.registered),
      availableOnMainnet: false,
      estimatedOneYearRentWei: mRes.rentPriceWei,
      owner: mRes.owner,
      resolver: mRes.resolver,
      resolvedAddr: mRes.resolvedAddr,
      records: mRes.records,
      dataRecords: {},
      liveStandardsVerification: null,
      universalResolver: SEPOLIA_ENSV2_CONTRACTS.universalResolver,
      appEnsUrl: `https://app.ens.domains/${cleanName}`,
      mainnetAppEnsUrl: `https://app.ens.domains/${cleanName}`
    };
  }

  return {
    ensName: cleanName,
    network: sRes?.registered ? "sepolia-ensv2" : "mainnet",
    node,
    registered: Boolean(sRes?.registered),
    mainnetRegistered: false,
    sepoliaEnsv2Registered: Boolean(sRes?.registered),
    availableOnMainnet: mRes.availableOnMainnet,
    estimatedOneYearRentWei: mRes.rentPriceWei,
    owner: null,
    resolver: sRes?.resolver || null,
    resolvedAddr: sRes?.resolvedAddr || null,
    records: sRes?.records || {},
    dataRecords: sRes?.dataRecords || {},
    liveStandardsVerification: sRes?.liveStandardsVerification || null,
    universalResolver: SEPOLIA_ENSV2_CONTRACTS.universalResolver,
    appEnsUrl: `https://explorer.ens.domains/${cleanName}`,
    mainnetAppEnsUrl: `https://app.ens.domains/${cleanName}`
  };
}

/**
 * Generates the exact canonical ENSIP-25/26 + Policy Root records payload
 * to anchor onto `clausecover.eth` (Sepolia ENSv2 & Mainnet).
 */
export function buildCanonicalEnsRecords({ hederaDeployment, sepoliaDeployment, appUrl }) {
  const flagship = hederaDeployment?.liveProofs?.policy3_flagship_ampleforth_live;
  const actors = hederaDeployment?.actors;
  const baseUrl = appUrl || "https://clausecover.pages.dev";
  return {
    url: baseUrl,
    description:
      "ClauseCover: Two-Sided Plain-English Parametric DeFi Protection Market (Hedera PolicyVaultV2 + HIP-1215 + 2-of-3 Multi-Lab Claims Tribunal + Uniswap v4 Directional LP Shield)",
    "policy.flagship.id": "3",
    "policy.flagship.clause":
      "Triggers payout if Snapshot proposal 0x2375aab4f96bb5c4ca36b151e7c07b200dd6af00f5707af45a68f1c11bfb96d6 (Ampleforth: Distribution of DAO USDC funds to FORTH holders and ending DAO governance) closes in state 'closed' with the 'For' / approval option receiving strictly greater than 50% of total voting power before policy expiry.",
    "policy.flagship.hash": sepoliaDeployment?.v4Pool?.clauseHash || flagship?.clauseHash || "",
    "policy.flagship.sources": "hub.snapshot.org,snapshot.box,snapshot.org",
    "policy.vault.hedera": hederaDeployment?.policyVault?.contractId || "",
    "policy.hcs.topic": hederaDeployment?.hcsTopic?.topicId || "",
    "policy.hook.sepolia": sepoliaDeployment?.clauseCoverHook?.address || "",
    "tribunal.quorum": "2-of-3",
    "tribunal.labs": actors
      ? JSON.stringify([actors.labA.evmAddress, actors.labB.evmAddress, actors.labC.evmAddress])
      : "[]",
    "agent-context":
      "ClauseCover: parametric DeFi insurance underwriting and 2-of-3 multi-model claims adjudication across Hedera PolicyVaultV2, Sepolia Uniswap v4, and ENSv2.",
    "agent-endpoint[mcp]": `${baseUrl}/api/mcp`,
    "agent-endpoint[a2a]": `${baseUrl}/.well-known/agent.json`,
    "agent-endpoint[web]": `${baseUrl}/`,
    [buildEnsip25Key(267)]: "1",
    [buildEnsip25Key(268)]: "1",
    [buildEnsip25Key(269)]: "1"
  };
}
