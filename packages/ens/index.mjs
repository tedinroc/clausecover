import { createPublicClient, http, namehash, parseAbi } from "viem";
import { mainnet, sepolia } from "viem/chains";

export const MAINNET_ENS_REGISTRY = "0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e";
export const MAINNET_ETH_REGISTRAR_CONTROLLER = "0x253553366Da8546fC250F225fe3d25d0C782303b";
export const MAINNET_PUBLIC_RESOLVER = "0x231b0Ee14048e9dCcD1d247744d114a4EB5E8E63";

// Official ENSv2 Beta Sepolia contracts (from ensdomains/ens-cli)
export const SEPOLIA_ENSV2_CONTRACTS = {
  chainId: 11155111,
  ethRegistry: "0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e",
  publicResolver: "0x8FADE66B79cC9f707aB26799354482EB93a5B7dD"
};

const ENS_REGISTRY_ABI = parseAbi([
  "function resolver(bytes32 node) view returns (address)",
  "function owner(bytes32 node) view returns (address)"
]);

const RESOLVER_ABI = parseAbi([
  "function addr(bytes32 node) view returns (address)",
  "function text(bytes32 node, string key) view returns (string)"
]);

const CONTROLLER_ABI = parseAbi([
  "function available(string name) view returns (bool)",
  "function rentPrice(string name, uint256 duration) view returns ((uint256 base, uint256 premium))"
]);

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

/**
 * Resolves a live ENS policy root directly from Ethereum Mainnet (or Sepolia fallback)
 * with zero centralized backend trust.
 */
export async function resolveEnsPolicyRoot(ensName = "clausecover.eth", network = "mainnet") {
  const { mainnetClient, sepoliaClient } = createEnsClients();
  const client = network === "sepolia" ? sepoliaClient : mainnetClient;
  const registry = network === "sepolia" ? SEPOLIA_ENSV2_CONTRACTS.ethRegistry : MAINNET_ENS_REGISTRY;

  const node = namehash(ensName);
  const label = ensName.replace(/\.eth$/i, "");

  let available = null;
  let rentPriceWei = null;
  if (network === "mainnet" && !label.includes(".")) {
    try {
      available = await client.readContract({
        address: MAINNET_ETH_REGISTRAR_CONTROLLER,
        abi: CONTROLLER_ABI,
        functionName: "available",
        args: [label]
      });
      const price = await client.readContract({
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
    owner = await client.readContract({
      address: registry,
      abi: ENS_REGISTRY_ABI,
      functionName: "owner",
      args: [node]
    });
    resolver = await client.readContract({
      address: registry,
      abi: ENS_REGISTRY_ABI,
      functionName: "resolver",
      args: [node]
    });

    if (resolver && resolver !== "0x0000000000000000000000000000000000000000") {
      try {
        resolvedAddr = await client.readContract({
          address: resolver,
          abi: RESOLVER_ABI,
          functionName: "addr",
          args: [node]
        });
      } catch {}

      await Promise.all(
        CLAUSECOVER_TEXT_KEYS.map(async (k) => {
          try {
            const v = await client.readContract({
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
    return { ensName, network, node, error: err.message };
  }

  return {
    ensName,
    network,
    node,
    registered: owner !== "0x0000000000000000000000000000000000000000",
    availableOnMainnet: available,
    estimatedOneYearRentWei: rentPriceWei,
    owner,
    resolver,
    resolvedAddr,
    records,
    appEnsUrl:
      network === "mainnet"
        ? `https://app.ens.domains/${ensName}`
        : `https://sepolia.app.ens.domains/${ensName}`
  };
}

/**
 * Generates the exact canonical ENSIP-25 / ENSIP-26 / Policy Root records payload
 * to anchor onto `clausecover.eth` (Mainnet) and Sepolia ENSv2 subnames.
 */
export function buildCanonicalEnsRecords({ hederaDeployment, sepoliaDeployment, appUrl }) {
  const flagship = hederaDeployment?.liveProofs?.policy3_flagship_ampleforth_live;
  const actors = hederaDeployment?.actors;
  return {
    url: appUrl || "https://clausecover.eth.limo",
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
    "agent-endpoint[mcp]": `${appUrl || "http://localhost:4030"}/api/rfq`
  };
}
