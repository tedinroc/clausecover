import {
  createPublicClient,
  http,
  fallback,
  namehash,
  parseAbi,
  encodeFunctionData,
  decodeFunctionResult
} from "viem";
import { mainnet, sepolia } from "viem/chains";

export const MAINNET_ENS_REGISTRY = "0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e";
export const MAINNET_ETH_REGISTRAR_CONTROLLER = "0x253553366Da8546fC250F225fe3d25d0C782303b";
export const MAINNET_PUBLIC_RESOLVER = "0x231b0Ee14048e9dCcD1d247744d114a4EB5E8E63";

// Official live Ethereum Sepolia ENSv2 contracts (verified on-chain Dec 2026)
export const SEPOLIA_ENSV2_CONTRACTS = {
  chainId: 11155111,
  ethRegistrar: "0xf633e7FC17e2bbE0D0965D18ec1821dcB754a3d3",
  ethRegistry: "0xD4eBcbBdF463C9c45784603Db0dDD499BC44A8B4",
  verifiableFactory: "0xDa70306C98E97eCe36F997a21368e53298572991",
  universalResolver: "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe"
};

const ENS_REGISTRY_ABI = parseAbi([
  "function resolver(bytes32 node) view returns (address)",
  "function owner(bytes32 node) view returns (address)"
]);

const RESOLVER_ABI = parseAbi([
  "function addr(bytes32 node) view returns (address)",
  "function text(bytes32 node, string key) view returns (string)"
]);

const UNIVERSAL_RESOLVER_ABI = parseAbi([
  "function resolve(bytes name, bytes data) view returns (bytes result, address resolver)"
]);

const CONTROLLER_ABI = parseAbi([
  "function available(string name) view returns (bool)",
  "function rentPrice(string name, uint256 duration) view returns ((uint256 base, uint256 premium))"
]);

export function dnsEncode(name) {
  const parts = String(name).split(".").filter(Boolean);
  const bytes = [];
  for (const part of parts) {
    const encoded = new TextEncoder().encode(part);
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
  "agent-endpoint[mcp]"
];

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
  const node = namehash(ensName);
  const dnsName = dnsEncode(ensName);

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

  const [addrRes, ...textResults] = await Promise.all([addrPromise, ...textPromises]);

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

  const registered = Boolean(
    resolver &&
      resolver !== "0x0000000000000000000000000000000000000000" &&
      (resolvedAddr || Object.keys(records).length > 0)
  );

  return {
    ensName,
    network: "sepolia-ensv2",
    node,
    registered,
    resolver,
    resolvedAddr,
    records,
    universalResolver: SEPOLIA_ENSV2_CONTRACTS.universalResolver,
    appEnsUrl: `https://explorer.ens.domains/${ensName}`
  };
}

/**
 * Resolves all 6 ClauseCover AI Underwriter & Tribunal agent subnames in a shared Multicall3 batch.
 */
export async function resolveClauseCoverAgentDirectory(sharedClient = null) {
  const sepoliaClient = sharedClient || createEnsClients().sepoliaClient;
  const keys = ["description", "agent.role", "agent.model", "agent.risk_loading", "hedera.account", "erc8004.agentId"];
  return Promise.all(CLAUSECOVER_AGENT_SUBNAMES.map((name) => resolveSepoliaEnsv2Name(name, keys, sepoliaClient)));
}

/**
 * Resolves a live ENS policy root directly from Ethereum Mainnet OR Ethereum Sepolia ENSv2.
 * Shares one Multicall3-batched Sepolia client for sub-second, zero-rate-limit resolution.
 */
export async function resolveEnsPolicyRoot(ensName = "clausecover.eth", network = "auto", sharedClients = null) {
  const clients = sharedClients || createEnsClients();
  if (network === "sepolia" || network === "sepolia-ensv2") {
    const keys =
      ensName.split(".").length > 2
        ? ["description", "agent.role", "agent.model", "agent.risk_loading", "hedera.account", "erc8004.agentId", "url"]
        : CLAUSECOVER_TEXT_KEYS;
    return resolveSepoliaEnsv2Name(ensName, keys, clients.sepoliaClient);
  }

  const { mainnetClient, sepoliaClient } = clients;
  const node = namehash(ensName);
  const label = ensName.replace(/\.eth$/i, "");

  // Run Mainnet availability/owner check AND live Sepolia ENSv2 resolution concurrently via Multicall3!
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
      if (!label.includes(".")) {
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
          ...CLAUSECOVER_TEXT_KEYS.map((k) =>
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
    resolveSepoliaEnsv2Name(ensName, CLAUSECOVER_TEXT_KEYS, sepoliaClient).catch(() => null)
  ]);

  if (mRes.mainnetRegistered) {
    return {
      ensName,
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
      appEnsUrl: `https://app.ens.domains/${ensName}`,
      mainnetAppEnsUrl: `https://app.ens.domains/${ensName}`
    };
  }

  return {
    ensName,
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
    appEnsUrl: `https://explorer.ens.domains/${ensName}`,
    mainnetAppEnsUrl: `https://app.ens.domains/${ensName}`
  };
}

/**
 * Generates the exact canonical ENSIP-25 / ENSIP-26 / Policy Root records payload
 * to anchor onto `clausecover.eth` (Sepolia ENSv2 & Mainnet).
 */
export function buildCanonicalEnsRecords({ hederaDeployment, sepoliaDeployment, appUrl }) {
  const flagship = hederaDeployment?.liveProofs?.policy3_flagship_ampleforth_live;
  const actors = hederaDeployment?.actors;
  return {
    url: appUrl || "https://clausecover.pages.dev",
    description:
      "ClauseCover — Two-Sided Plain-English Parametric DeFi Protection Market (Hedera PolicyVault + HIP-1215 + 2-of-3 Multi-Lab Claims Tribunal + Uniswap v4 LP Shield)",
    "policy.flagship.id": "3",
    "policy.flagship.clause":
      "Triggers payout if Snapshot proposal 0x2375aab4f96bb5c4ca36b151e7c07b200dd6af00f5707af45a68f1c11bfb96d6 (Ampleforth: Distribution of DAO USDC funds to FORTH holders and ending DAO governance) closes with FOR > 50% of voting power before policy expiry.",
    "policy.flagship.hash": flagship?.clauseHash || "",
    "policy.flagship.sources": "hub.snapshot.org,snapshot.box,snapshot.org",
    "policy.vault.hedera": hederaDeployment?.policyVault?.contractId || "",
    "policy.hcs.topic": hederaDeployment?.hcsTopic?.topicId || "",
    "policy.hook.sepolia": sepoliaDeployment?.clauseCoverHook?.address || "",
    "tribunal.quorum": "2-of-3",
    "tribunal.labs": actors
      ? JSON.stringify([
          { lab: "Anthropic claude-haiku-5-5", address: actors.labA.evmAddress, hedera: actors.labA.accountId },
          { lab: "OpenAI gpt-5.6-luna", address: actors.labB.evmAddress, hedera: actors.labB.accountId },
          { lab: "DeepSeek deepseek-v4.1-flash", address: actors.labC.evmAddress, hedera: actors.labC.accountId }
        ])
      : "",
    "agent-context":
      "Two-sided parametric DeFi underwriting & 2-of-3 frontier-lab claims settlement protocol. Read policy.flagship.clause & policy.flagship.hash before quoting or signing.",
    "agent-endpoint[mcp]": `${appUrl || "https://clausecover.pages.dev"}/api/rfq`
  };
}
