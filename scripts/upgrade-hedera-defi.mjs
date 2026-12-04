import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { createPublicClient, createWalletClient, http, parseAbi, parseEventLogs } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { TransferTransaction, Hbar, AccountId } from "@hiero-ledger/sdk";
import {
  createHederaClient,
  parseEcdsaPrivateKey,
  HEDERA_TESTNET_CHAIN,
  ERC8004_IDENTITY_REGISTRY,
  HASHSCAN_BASE
} from "../packages/hedera/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
dotenv.config({ path: path.join(ROOT, ".env") });

const ERC8004_ABI = parseAbi([
  "function register(string agentURI) returns (uint256 agentId)",
  "event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)"
]);

async function sweepExcessHbar(operatorId, operatorKey, fromAccountId, fromKeyHex, amountHbar) {
  const client = createHederaClient(operatorId, operatorKey);
  const fromKey = parseEcdsaPrivateKey(fromKeyHex);
  const tx = await new TransferTransaction()
    .addHbarTransfer(AccountId.fromString(fromAccountId), new Hbar(-amountHbar))
    .addHbarTransfer(AccountId.fromString(operatorId), new Hbar(amountHbar))
    .freezeWith(client);
  const signed = await tx.sign(fromKey);
  const resp = await signed.execute(client);
  const rcpt = await resp.getReceipt(client);
  client.close();
  return { status: rcpt.status.toString(), txId: resp.transactionId.toString() };
}

async function main() {
  const depPath = path.join(ROOT, "deployments/hedera-testnet.json");
  const hederaDep = JSON.parse(fs.readFileSync(depPath, "utf8"));

  const opId = process.env.DEPLOYER_HEDERA_ACCOUNT_ID;
  const opKey = process.env.DEPLOYER_PRIVATE_KEY;

  // 1. Consolidate excess idle testnet HBAR from our own actors into operator so judges have plenty of bind gas!
  const sweeps = [
    { id: hederaDep.actors.underwriter.accountId, key: process.env.UNDERWRITER_PRIVATE_KEY, amt: 1.2 },
    { id: hederaDep.actors.buyer.accountId, key: process.env.BUYER_PRIVATE_KEY, amt: 0.9 },
    { id: hederaDep.actors.labA.accountId, key: process.env.LAB_A_PRIVATE_KEY, amt: 0.6 },
    { id: hederaDep.actors.labB.accountId, key: process.env.LAB_B_PRIVATE_KEY, amt: 0.6 },
    { id: hederaDep.actors.labC.accountId, key: process.env.LAB_C_PRIVATE_KEY, amt: 0.8 }
  ];

  console.log("[Hedera Upgrade] Consolidating excess testnet HBAR to operator", opId);
  for (const s of sweeps) {
    if (!s.key) continue;
    const info = await fetch(`https://testnet.mirrornode.hedera.com/api/v1/accounts/${s.id}`).then((r) => r.json());
    const bal = (info?.balance?.balance || 0) / 1e8;
    if (bal - s.amt >= 0.5) {
      const r = await sweepExcessHbar(opId, opKey, s.id, s.key, s.amt);
      console.log(`  Swept ${s.amt} HBAR from ${s.id} (${r.status})`);
    }
  }

  // 2. Register all 3 ClauseCover AI Underwriter Agents on canonical Hedera ERC-8004 Identity Registry!
  const transport = http("https://testnet.hashio.io/api");
  const publicClient = createPublicClient({ chain: HEDERA_TESTNET_CHAIN, transport });

  const agents = [
    {
      deskId: "actuary",
      name: "Actuary Vault",
      ensName: "actuary.clausecover.eth",
      model: "Anthropic claude-haiku-5-5",
      key: process.env.LAB_A_PRIVATE_KEY,
      uri: "https://clausecover.pages.dev/api/ens/resolve?name=actuary.clausecover.eth&network=sepolia"
    },
    {
      deskId: "quant",
      name: "QuantDesk Pricer",
      ensName: "quant.clausecover.eth",
      model: "OpenAI gpt-5.6-luna",
      key: process.env.LAB_B_PRIVATE_KEY,
      uri: "https://clausecover.pages.dev/api/ens/resolve?name=quant.clausecover.eth&network=sepolia"
    },
    {
      deskId: "contrarian",
      name: "EventDesk Contrarian",
      ensName: "contrarian.clausecover.eth",
      model: "DeepSeek deepseek-v4.1-flash",
      key: process.env.LAB_C_PRIVATE_KEY,
      uri: "https://clausecover.pages.dev/api/ens/resolve?name=contrarian.clausecover.eth&network=sepolia"
    }
  ];

  const erc8004Registrations = [];
  for (const a of agents) {
    const acct = privateKeyToAccount(opKey.startsWith("0x") ? opKey : `0x${opKey}`);
    const wc = createWalletClient({ account: acct, chain: HEDERA_TESTNET_CHAIN, transport });
    console.log(`[ERC-8004] Registering ${a.name} (${a.ensName}) from protocol operator ${acct.address}...`);
    const txHash = await wc.writeContract({
      address: ERC8004_IDENTITY_REGISTRY,
      abi: ERC8004_ABI,
      functionName: "register",
      args: [a.uri],
      gas: 350_000n
    });
    const rcpt = await publicClient.waitForTransactionReceipt({ hash: txHash });
    let agentId = null;
    try {
      const logs = parseEventLogs({ abi: ERC8004_ABI, logs: rcpt.logs, eventName: "Transfer" });
      if (logs[0]?.args?.tokenId !== undefined) agentId = Number(logs[0].args.tokenId);
    } catch {}
    erc8004Registrations.push({
      deskId: a.deskId,
      name: a.name,
      ensName: a.ensName,
      model: a.model,
      ownerAddress: acct.address,
      agentId,
      agentURI: a.uri,
      txHash,
      hashscanTxUrl: `${HASHSCAN_BASE}/transaction/${txHash}`
    });
    console.log(`  Registered agentId=#${agentId} tx=${txHash}`);
  }

  hederaDep.erc8004 = {
    registryAddress: ERC8004_IDENTITY_REGISTRY,
    hashscanRegistryUrl: `${HASHSCAN_BASE}/contract/${ERC8004_IDENTITY_REGISTRY}`,
    agents: erc8004Registrations
  };
  hederaDep.saucerSwapV2 = {
    routerContractId: "0.0.1414040",
    pools: {
      usdcDai: {
        poolId: "0.0.2661063",
        evmAddress: "0xb431866114b634f611774ec0d094bf11cb91c7e4",
        feePips: 500,
        hashscanUrl: `${HASHSCAN_BASE}/contract/0.0.2661063`
      },
      whbarSauce: {
        poolId: "0.0.2661057",
        evmAddress: "0x37814edc1ae88cf27c0c346648721fb04e7e0ae7",
        feePips: 3000,
        hashscanUrl: `${HASHSCAN_BASE}/contract/0.0.2661057`
      }
    }
  };

  fs.writeFileSync(depPath, JSON.stringify(hederaDep, null, 2));
  const opInfo = await fetch(`https://testnet.mirrornode.hedera.com/api/v1/accounts/${opId}`).then((r) => r.json());
  console.log("[Hedera Upgrade] COMPLETE! New operator balance:", ((opInfo?.balance?.balance || 0) / 1e8).toFixed(4), "HBAR");
}

main().catch((err) => {
  console.error("[Hedera Upgrade] ERROR:", err);
  process.exit(1);
});
