import {
  createPublicClient,
  http,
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

export function createEnsClients() {
  return {
    mainnetClient: createPublicClient({
      chain: mainnet,
      transport: http("https://ethereum-rpc.publicnode.com")
    }),
    sepoliaClient: createPublicClient({
      chain: sepolia,
      transport: http("https://ethereum-sepolia-rpc.publicnode.com")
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
 * Resolves ANY ENSv2 name on Ethereum Sepolia directly via the official UniversalResolver (0xeEeEEEeE...)
 * using ENSIP-10 DNS-encoded resolution — zero centralized backend trust.
 */
export async function resolveSepoliaEnsv2Name(ensName, textKeys = CLAUSECOVER_TEXT_KEYS) {
  const { sepoliaClient } = createEnsClients();
  const node = namehash(ensName);
  const dnsName = dnsEncode(ensName);

  let resolver = null;
  let resolvedAddr = null;
  const records = {};

  try {
    const [addrData, addrResolver] = await sepoliaClient.readContract({
      address: SEPOLIA_ENSV2_CONTRACTS.universalResolver,
      abi: UNIVERSAL_RESOLVER_ABI,
      functionName: "resolve",
      args: [dnsName, encodeFunctionData({ abi: RESOLVER_ABI, functionName: "addr", args: [node] })]
    });
    resolver = addrResolver;
    const decoded = decodeFunctionResult({ abi: RESOLVER_ABI, functionName: "addr", data: addrData });
    if (decoded && decoded !== "0x0000000000000000000000000000000000000000") {
      resolvedAddr = decoded;
    }
  } catch {}

  await Promise.all(
    textKeys.map(async (k) => {
      try {
        const [txtData, txtResolver] = await sepoliaClient.readContract({
          address: SEPOLIA_ENSV2_CONTRACTS.universalResolver,
          abi: UNIVERSAL_RESOLVER_ABI,
          functionName: "resolve",
          args: [dnsName, encodeFunctionData({ abi: RESOLVER_ABI, functionName: "text", args: [node, k] })]
        });
        if (!resolver && txtResolver) resolver = txtResolver;
        const val = decodeFunctionResult({ abi: RESOLVER_ABI, functionName: "text", data: txtData });
        if (val) records[k] = val;
      } catch {}
    })
  );

  const registered = Boolean(
    (resolver && resolver !== "0x0000000000000000000000000000000000000000") &&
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
    appEnsUrl: `https://sepolia.app.ens.domains/${ensName}`
  };
}

/**
 * Resolves all 6 ClauseCover AI Underwriter & Tribunal agent subnames live via Sepolia ENSv2 UniversalResolver.
 */
export async function resolveClauseCoverAgentDirectory() {
  const keys = ["description", "agent.role", "agent.model", "agent.risk_loading", "hedera.account", "erc8004.agentId"];
  return Promise.all(CLAUSECOVER_AGENT_SUBNAMES.map((name) => resolveSepoliaEnsv2Name(name, keys)));
}

/**
 * Resolves a live ENS policy root directly from Ethereum Mainnet OR Ethereum Sepolia ENSv2.
 * When network="auto" (default), checks Mainnet first and automatically falls through to live on-chain Sepolia ENSv2!
 */
export async function resolveEnsPolicyRoot(ensName = "clausecover.eth", network = "auto") {
  if (network === "sepolia" || network === "sepolia-ensv2") {
    const keys = ensName.split(".").length > 2
      ? ["description", "agent.role", "agent.model", "agent.risk_loading", "hedera.account", "erc8004.agentId", "url"]
      : CLAUSECOVER_TEXT_KEYS;
    return resolveSepoliaEnsv2Name(ensName, keys);
  }

  const { mainnetClient } = createEnsClients();
  const node = namehash(ensName);
  const label = ensName.replace(/\.eth$/i, "");

  let availableOnMainnet = null;
  let rentPriceWei = null;
  if (!label.includes(".")) {
    try {
      availableOnMainnet = await mainnetClient.readContract({
        address: MAINNET_ETH_REGISTRAR_CONTROLLER,
        abi: CONTROLLER_ABI,
        functionName: "available",
        args: [label]
      });
      const price = await mainnetClient.readContract({
        address: MAINNET_ETH_REGISTRAR_CONTROLLER,
        abi: CONTROLLER_ABI,
        functionName: "rentPrice",
        args: [label, 31536000n]
      });
      rentPriceWei = (price.base + price.premium).toString();
    } catch {}
  }

  let owner = "0x0000000000000000000000000000000000000000";
  let resolver = "0x0000000000000000000000000000000000000000";
  let resolvedAddr = null;
  const records = {};

  try {
    owner = await mainnetClient.readContract({
      address: MAINNET_ENS_REGISTRY,
      abi: ENS_REGISTRY_ABI,
      functionName: "owner",
      args: [node]
    });
    resolver = await mainnetClient.readContract({
      address: MAINNET_ENS_REGISTRY,
      abi: ENS_REGISTRY_ABI,
      functionName: "resolver",
      args: [node]
    });

    if (resolver && resolver !== "0x0000000000000000000000000000000000000000") {
      try {
        resolvedAddr = await mainnetClient.readContract({
          address: resolver,
          abi: RESOLVER_ABI,
          functionName: "addr",
          args: [node]
        });
      } catch {}

      await Promise.all(
        CLAUSECOVER_TEXT_KEYS.map(async (k) => {
          try {
            const v = await mainnetClient.readContract({
              address: resolver,
              abi: RESOLVER_ABI,
              functionName: "text",
              args: [node, k]
            });
            if (v) records[k] = v;
          } catch {}
        })
      );
    }
  } catch (err) {
    if (network === "mainnet") {
      return { ensName, network, node, error: err.message };
    }
  }

  const mainnetRegistered = owner !== "0x0000000000000000000000000000000000000000";
  if (mainnetRegistered || network === "mainnet") {
    // Also attach live Sepolia ENSv2 resolution so UI can show both Mainnet status & live on-chain ENSv2!
    const sepoliaLive = await resolveSepoliaEnsv2Name(ensName).catch(() => null);
    return {
      ensName,
      network: mainnetRegistered ? "mainnet" : sepoliaLive?.registered ? "sepolia-ensv2" : "mainnet",
      node,
      registered: mainnetRegistered || Boolean(sepoliaLive?.registered),
      mainnetRegistered,
      sepoliaEnsv2Registered: Boolean(sepoliaLive?.registered),
      availableOnMainnet,
      estimatedOneYearRentWei: rentPriceWei,
      owner: mainnetRegistered ? owner : null,
      resolver: mainnetRegistered ? resolver : sepoliaLive?.resolver || null,
      resolvedAddr: mainnetRegistered ? resolvedAddr : sepoliaLive?.resolvedAddr || null,
      records: mainnetRegistered && Object.keys(records).length ? records : sepoliaLive?.records || {},
      universalResolver: SEPOLIA_ENSV2_CONTRACTS.universalResolver,
      appEnsUrl: mainnetRegistered
        ? `https://app.ens.domains/${ensName}`
        : `https://sepolia.app.ens.domains/${ensName}`,
      mainnetAppEnsUrl: `https://app.ens.domains/${ensName}`
    };
  }

  // network === "auto" and Mainnet not registered yet -> resolve live on-chain Sepolia ENSv2!
  const sepoliaLive = await resolveSepoliaEnsv2Name(ensName);
  return {
    ...sepoliaLive,
    mainnetRegistered: false,
    sepoliaEnsv2Registered: sepoliaLive.registered,
    availableOnMainnet,
    estimatedOneYearRentWei: rentPriceWei,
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
