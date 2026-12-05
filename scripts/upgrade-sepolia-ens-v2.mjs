import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { createPublicClient, createWalletClient, http, fallback, namehash, parseAbi, encodeFunctionData } from "viem";
import { sepolia } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";
import {
  SEPOLIA_ENSV2_CONTRACTS,
  dnsEncode,
  buildCanonicalEnsRecords,
  buildEnsip25Key,
  mintPolicySubnameOnSepolia,
  resolveEnsPolicyRoot,
  resolveClauseCoverAgentDirectory
} from "../packages/ens/index.mjs";
import { normalizePrivateKey } from "../packages/core/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
dotenv.config({ path: path.join(ROOT, ".env") });

const RESOLVER_ABI = parseAbi([
  "function setAddress(bytes name, uint256 coinType, bytes a) external",
  "function setText(bytes name, string key, string value) external",
  "function multicall(bytes[] data) external returns (bytes[] results)"
]);

async function main() {
  const pk = normalizePrivateKey(process.env.DEPLOYER_PRIVATE_KEY);
  const deployer = privateKeyToAccount(pk);
  const transport = fallback([
    http(process.env.SEPOLIA_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com"),
    http("https://sepolia.drpc.org")
  ]);
  const publicClient = createPublicClient({ chain: sepolia, transport });
  const walletClient = createWalletClient({ account: deployer, chain: sepolia, transport });

  const hederaDep = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments/hedera-testnet.json"), "utf8"));
  const sepoliaDep = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments/sepolia-v4.json"), "utf8"));
  const ensDep = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments/sepolia-ens.json"), "utf8"));

  const resolverAddr = SEPOLIA_ENSV2_CONTRACTS.permissionedResolver;
  const rootRecords = buildCanonicalEnsRecords({
    hederaDeployment: hederaDep,
    sepoliaDeployment: sepoliaDep,
    appUrl: "https://clausecover.pages.dev"
  });

  console.log("=== 1. Updating clausecover.eth root + 3 distinct underwriter subnames with ENSIP-25 on Sepolia ENSv2 ===");
  const calls = [];
  const rootDns = dnsEncode("clausecover.eth");
  for (const [k, v] of Object.entries(rootRecords)) {
    calls.push(encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [rootDns, k, String(v)] }));
  }

  // Distinct EVM addresses + ENSIP-25 agent-registration keys + EIP-8004 registration URLs for all 3 underwriter desks
  const deskUpdates = [
    {
      name: "actuary.clausecover.eth",
      addr: hederaDep.actors.labA.evmAddress,
      agentId: 267,
      riskLoading: "1.45",
      hederaAccount: hederaDep.actors.labA.accountId,
      regUrl: "https://clausecover.pages.dev/api/agents/actuary/registration.json"
    },
    {
      name: "quant.clausecover.eth",
      addr: hederaDep.actors.labB.evmAddress,
      agentId: 268,
      riskLoading: "1.18",
      hederaAccount: hederaDep.actors.labB.accountId,
      regUrl: "https://clausecover.pages.dev/api/agents/quant/registration.json"
    },
    {
      name: "contrarian.clausecover.eth",
      addr: hederaDep.actors.labC.evmAddress,
      agentId: 269,
      riskLoading: "1.08",
      hederaAccount: hederaDep.actors.labC.accountId,
      regUrl: "https://clausecover.pages.dev/api/agents/contrarian/registration.json"
    }
  ];

  for (const d of deskUpdates) {
    const subDns = dnsEncode(d.name);
    calls.push(encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setAddress", args: [subDns, 60n, d.addr] }));
    calls.push(encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [subDns, "hedera.account", d.hederaAccount] }));
    calls.push(encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [subDns, "agent.risk_loading", d.riskLoading] }));
    calls.push(encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [subDns, "url", d.regUrl] }));
    calls.push(encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [subDns, buildEnsip25Key(d.agentId), "1"] }));
  }

  const mcTx = await walletClient.writeContract({
    address: resolverAddr,
    abi: RESOLVER_ABI,
    functionName: "multicall",
    args: [calls]
  });
  const mcRcpt = await publicClient.waitForTransactionReceipt({ hash: mcTx });
  if (mcRcpt.status !== "success") throw new Error("ENSv2 root/desk multicall reverted!");
  console.log("    Updated root + 3 desks in 1 atomic multicall! tx:", mcTx, "gasUsed:", mcRcpt.gasUsed.toString());

  console.log("=== 2. Minting live policy-3.clausecover.eth subname on Sepolia ENSv2 UserRegistry ===");
  const pol3Ens = await mintPolicySubnameOnSepolia({
    policyId: 3,
    clauseText: rootRecords["policy.flagship.clause"],
    allowedDomains: ["hub.snapshot.org", "snapshot.box", "snapshot.org"],
    clauseHash: sepoliaDep.v4Pool.clauseHash,
    hederaVaultId: hederaDep.policyVault.contractId,
    payoutHbar: "0.20",
    privateKey: pk
  });
  console.log("    Minted policy-3.clausecover.eth LIVE:", pol3Ens.explorerUrl, "| tx:", pol3Ens.setRecordsTx);

  // Verify live resolution via UniversalResolver
  const [rootVerified, dirVerified, pol3Verified] = await Promise.all([
    resolveEnsPolicyRoot("clausecover.eth", "sepolia"),
    resolveClauseCoverAgentDirectory(),
    resolveEnsPolicyRoot("policy-3.clausecover.eth", "sepolia")
  ]);
  console.log("    Verified Root Hook:", rootVerified.records["policy.hook.sepolia"]);
  console.log("    Verified ENSIP-25 #267:", rootVerified.records[buildEnsip25Key(267)]);
  console.log("    Verified 3 Distinct Desk Addrs:", dirVerified.slice(0, 3).map((x) => `${x.ensName}=${x.resolvedAddr}`).join(" | "));
  console.log("    Verified policy-3.clausecover.eth:", pol3Verified.registered, "hash=", pol3Verified.records["policy.hash"]);

  // Update manifests cleanly (no stale resolvedAddress or clobbered registerTx!)
  const prevPol3RegTx = ensDep.policySubnames?.[0]?.registerTx || "0x5692f79ae962e078772dd46418b10b6a52a8116bb5df0cd7e0bfdf7ef7a5c537";
  if (!pol3Ens.registerTx && prevPol3RegTx) pol3Ens.registerTx = prevPol3RegTx;
  ensDep.upgradedAt = new Date().toISOString();
  ensDep.ensip25MulticallTx = mcTx;
  ensDep.ensip25Standard = "ERC-7930-hex";
  ensDep.policySubnames = [pol3Ens];
  if (ensDep.universalResolverVerified) {
    ensDep.universalResolverVerified.actuaryAddr = deskUpdates[0].addr;
  }
  for (const s of ensDep.subnames || []) {
    const match = deskUpdates.find((d) => d.name === s.name);
    if (match) {
      s.addr = match.addr;
      s.resolvedAddress = match.addr;
      s.hederaAccount = match.hederaAccount;
      s.ensip25Key = buildEnsip25Key(match.agentId);
      if (s.records) s.records["agent.risk_loading"] = match.riskLoading;
    }
  }
  fs.writeFileSync(path.join(ROOT, "deployments/sepolia-ens.json"), JSON.stringify(ensDep, null, 2));

  // Fix stale deployments/mainnet-ens-records-ready.json (was pointing at vercel.app!)
  const mainnetReady = {
    ensName: "clausecover.eth",
    generatedAt: new Date().toISOString(),
    appUrl: "https://clausecover.pages.dev",
    records: rootRecords
  };
  fs.writeFileSync(path.join(ROOT, "deployments/mainnet-ens-records-ready.json"), JSON.stringify(mainnetReady, null, 2));
  console.log("🎉 SEPOLIA ENSv2 + ENSIP-25 + policy-3.clausecover.eth UPGRADE COMPLETE!");
}

main().catch((err) => {
  console.error("ENSv2 upgrade failed:", err);
  process.exit(1);
});
