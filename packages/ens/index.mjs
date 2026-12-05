import {
  createPublicClient,
  createWalletClient,
  http,
  fallback,
  namehash,
  parseAbi,
  encodeFunctionData,
  decodeFunctionResult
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
  "function multicall(bytes[] data) external returns (bytes[] results)"
]);

const USER_REGISTRY_ABI = parseAbi([
  "function register(string label, address owner, address registry, address resolver, uint256 roleBitmap, uint64 expires) external returns (uint256 tokenId)"
]);

const UNIVERSAL_RESOLVER_ABI = parseAbi([
  "function resolve(bytes name, bytes data) view returns (bytes result, address resolver)"
]);

const CONTROLLER_ABI = parseAbi([
  "function available(string name) view returns (bool)",
  "function rentPrice(string name, uint256 duration) view returns ((uint256 base, uint256 premium))"
]);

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
export function createEnsClients() {
  return {
    mainnetClient: createPublicClient({
      chain: mainnet,
      batch: { multicall: { batchSize: 4096, wait: 16 } },
      transport: fallback([
        http("https://ethereum-rpc.publicnode.com", { retryCount: 2 }),
        http("https://eth.drpc.org", { retryCount: 2 })
      ])
    }),
    sepoliaClient: createPublicClient({
      chain: sepolia,
      batch: { multicall: { batchSize: 4096, wait: 16 } },
      transport: fallback([
        http("https://ethereum-sepolia-rpc.publicnode.com", { retryCount: 2 }),
        http("https://sepolia.drpc.org", { retryCount: 2 }),
        http("https://1rpc.io/sepolia", { retryCount: 1 })
      ])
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
export async function resolveSepoliaEnsv2Name(ensName, textKeys = CLAUSECOVER_TEXT_KEYS, sharedClient = null) {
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

  const dataKeys = textKeys.includes("agent-endpoint[mcp]") ? ENSIP_DATA_KEYS : [];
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

  const registered = Boolean(
    resolver &&
      resolver !== "0x0000000000000000000000000000000000000000" &&
      (resolvedAddr || Object.keys(records).length > 0 || Object.keys(dataRecords).length > 0)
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
  return Promise.all(CLAUSECOVER_AGENT_SUBNAMES.map((name) => resolveSepoliaEnsv2Name(name, keys, sepoliaClient)));
}

/**
 * Load-bearing ENSv2 helper used directly by `/api/rfq` to pull each competing AI underwriter's
 * on-chain `agent.risk_loading`, `erc8004.agentId`, and distinct EVM address via UniversalResolver.
 */
export async function resolveUnderwriterEnsOverrides(sharedClient = null) {
  const sepoliaClient = sharedClient || createEnsClients().sepoliaClient;
  const deskNames = ["actuary.clausecover.eth", "quant.clausecover.eth", "contrarian.clausecover.eth"];
  const keys = ["agent.model", "agent.risk_loading", "hedera.account", "erc8004.agentId"];
  const list = await Promise.all(deskNames.map((n) => resolveSepoliaEnsv2Name(n, keys, sepoliaClient)));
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
  privateKey
}) {
  const cleanPk = String(privateKey || "").trim();
  const normPk = cleanPk.startsWith("0x") ? cleanPk : `0x${cleanPk}`;
  const account = privateKeyToAccount(normPk);
  const label = `policy-${policyId}`;
  const fullName = `${label}.clausecover.eth`;
  const node = namehash(fullName);

  const transport = fallback([
    http("https://ethereum-sepolia-rpc.publicnode.com", { retryCount: 2 }),
    http("https://sepolia.drpc.org", { retryCount: 2 })
  ]);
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
    const regRcpt = await publicClient.waitForTransactionReceipt({ hash: regTx });
    if (regRcpt.status !== "success") throw new Error(`ENSv2 subname register reverted for ${fullName}`);
  } catch (e) {
    // If subname already registered on UserRegistry, continue directly to updating resolver records
    if (!String(e.message || "").toLowerCase().includes("already")) {
      const existing = await resolveSepoliaEnsv2Name(fullName, ["policy.id"], publicClient).catch(() => null);
      if (!existing?.registered) throw e;
    }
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
  const setRcpt = await publicClient.waitForTransactionReceipt({ hash: setTx });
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
export async function resolveEnsPolicyRoot(ensName = "clausecover.eth", network = "auto", sharedClients = null) {
  const clients = sharedClients || createEnsClients();
  const cleanName = String(ensName || "clausecover.eth").trim().toLowerCase();
  const isSubname = cleanName.split(".").length > 2;
  const sepoliaKeys = isSubname ? CLAUSECOVER_SUBNAME_KEYS : CLAUSECOVER_TEXT_KEYS;

  if (network === "sepolia" || network === "sepolia-ensv2") {
    return resolveSepoliaEnsv2Name(cleanName, sepoliaKeys, clients.sepoliaClient);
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
    resolveSepoliaEnsv2Name(cleanName, sepoliaKeys, sepoliaClient).catch(() => null)
  ]);

  if (mRes.mainnetRegistered) {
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
      records: Object.keys(mRes.records).length ? mRes.records : sRes?.records || {},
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
    universalResolver: SEPOLIA_ENSV2_CONTRACTS.universalResolver,
    appEnsUrl: `https://explorer.ens.domains/${cleanName}`,
    mainnetAppEnsUrl: `https://app.ens.domains/${cleanName}`
  };
}

/**
 * Generates the exact canonical ENSIP-25 + Policy Root records payload
 * to anchor onto `clausecover.eth` (Sepolia ENSv2 & Mainnet).
 */
export function buildCanonicalEnsRecords({ hederaDeployment, sepoliaDeployment, appUrl }) {
  const flagship = hederaDeployment?.liveProofs?.policy3_flagship_ampleforth_live;
  const actors = hederaDeployment?.actors;
  return {
    url: appUrl || "https://clausecover.pages.dev",
    description:
      "ClauseCover — Two-Sided Plain-English Parametric DeFi Protection Market (Hedera PolicyVault + HIP-1215 + 2-of-3 Multi-Lab Claims Tribunal + Uniswap v4 Directional LP Shield)",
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
    "agent-context": "https://clausecover.pages.dev/api/agents/actuary/registration.json",
    "agent-endpoint[mcp]": "https://clausecover.pages.dev/api/rfq",
    [buildEnsip25Key(267)]: "1",
    [buildEnsip25Key(268)]: "1",
    [buildEnsip25Key(269)]: "1"
  };
}
