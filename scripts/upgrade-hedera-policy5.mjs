import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { createPublicClient, createWalletClient, http, decodeEventLog } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { Hbar } from "@hiero-ledger/sdk";
import { computeCanonicalClauseHash } from "../packages/core/index.mjs";
import { POLICY_VAULT_V2_ABI } from "../packages/core/abis.mjs";
import {
  HEDERA_TESTNET_CHAIN,
  createHederaClient,
  createNestedTriggerAccount,
  createPreSignedPayoutSchedule,
  publishHcsMessage
} from "../packages/hedera/index.mjs";

const tinybarsToWeibars = (tb) => BigInt(tb) * 10_000_000_000n;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
dotenv.config({ path: path.join(ROOT, ".env") });

function pk(v) {
  return v.startsWith("0x") ? v : `0x${v}`;
}

async function main() {
  const depPath = path.join(ROOT, "deployments/hedera-testnet.json");
  const dep = JSON.parse(fs.readFileSync(depPath, "utf8"));

  const hClient = createHederaClient(
    process.env.DEPLOYER_HEDERA_ACCOUNT_ID || dep.actors.deployer.accountId,
    process.env.DEPLOYER_PRIVATE_KEY
  );
  hClient.setDefaultMaxTransactionFee(new Hbar(20));

  const transport = http(process.env.HEDERA_RPC_URL || "https://testnet.hashio.io/api");
  const pub = createPublicClient({ chain: HEDERA_TESTNET_CHAIN, transport });
  const deployer = privateKeyToAccount(pk(process.env.DEPLOYER_PRIVATE_KEY));
  const buyerAcct = privateKeyToAccount(pk(process.env.BUYER_PRIVATE_KEY));
  const uwAcct = privateKeyToAccount(pk(process.env.UNDERWRITER_PRIVATE_KEY));
  const walletDeployer = createWalletClient({ account: deployer, chain: HEDERA_TESTNET_CHAIN, transport });

  const vaultEvm = dep.policyVault.evmAddress;
  const vaultContractId = dep.policyVault.contractId;
  const hcsTopicId = dep.hcsTopic.topicId;

  const nextHint = Number(
    await pub.readContract({ address: vaultEvm, abi: POLICY_VAULT_V2_ABI, functionName: "nextPolicyId" })
  );
  console.log(`Binding Active Judging-Week Policy #${nextHint} on PolicyVaultV2 (${vaultContractId})...`);

  const uwKey = process.env.UNDERWRITER_PRIVATE_KEY;
  const labAKey = process.env.LAB_A_PRIVATE_KEY;
  const labBKey = process.env.LAB_B_PRIVATE_KEY;
  const labCKey = process.env.LAB_C_PRIVATE_KEY;

  // Create real nested KeyList(2-of-2 [Underwriter, 2-of-3 Labs]) trigger account funded with 1.0 HBAR
  const trig = await createNestedTriggerAccount(
    hClient,
    uwKey,
    [labAKey, labBKey, labCKey],
    1.0,
    `ClauseCover v2 #${nextHint} Trigger`
  );

  // Active Multi-Day Cover expiring Dec 14, 2026 18:00 UTC (survives entire ETHGlobal judging week Dec 6-10!)
  const clauseText =
    "Triggers payout if CoinGecko or DeFiLlama reports USDC/USD spot price at or below $0.970 USD for at least 30 consecutive minutes before Dec 14, 2026 18:00 UTC.";
  const allowedDomains = ["api.coingecko.com", "defillama.com", "status.circle.com"];
  const clauseHash = computeCanonicalClauseHash({ clauseText, allowedDomains });
  const payoutTiny = 25_000_000n; // 0.25 HBAR
  const premTiny = 1_500_000n; // 0.015 HBAR
  const expirySec = BigInt(Math.floor(Date.parse("2026-12-14T18:00:00Z") / 1000));
  const ensName = `policy-${nextHint}.clausecover.eth`;

  const bindTx = await walletDeployer.writeContract({
    address: vaultEvm,
    abi: POLICY_VAULT_V2_ABI,
    functionName: "bindPolicy",
    args: [
      clauseHash,
      ensName,
      buyerAcct.address,
      uwAcct.address,
      268n, // QuantDesk Pricer ERC-8004 #268
      trig.evmAddress,
      payoutTiny,
      premTiny,
      expirySec,
      true
    ],
    value: tinybarsToWeibars(payoutTiny + premTiny),
    gas: 3_000_000n
  });
  const bindRcpt = await pub.waitForTransactionReceipt({ hash: bindTx });
  if (bindRcpt.status !== "success") throw new Error("bindPolicy #5 reverted!");

  let boundId = nextHint;
  for (const log of bindRcpt.logs || []) {
    try {
      const dec = decodeEventLog({ abi: POLICY_VAULT_V2_ABI, data: log.data, topics: log.topics });
      if (dec.eventName === "PolicyBound") {
        boundId = Number(dec.args.policyId);
        break;
      }
    } catch {}
  }

  const pol = await pub.readContract({
    address: vaultEvm,
    abi: POLICY_VAULT_V2_ABI,
    functionName: "getPolicy",
    args: [BigInt(boundId)]
  });

  const sched = await createPreSignedPayoutSchedule(hClient, {
    contractIdStr: vaultContractId,
    policyId: boundId,
    triggerAccountIdStr: trig.accountId,
    underwriterKeyHex: uwKey,
    expirySec: Number(expirySec)
  });

  const hcs = await publishHcsMessage(hClient, hcsTopicId, {
    type: "ACTIVE_JUDGING_POLICY_BOUND",
    policyId: boundId,
    vault: vaultContractId,
    ensPolicyName: `policy-${boundId}.clausecover.eth`,
    clauseHash,
    underwriterAgentId: 268,
    runtimeModels: [
      "Anthropic/claude-haiku-5-5",
      "OpenAI/gpt-5.6-luna",
      "DeepSeek/deepseek-v4.1-flash"
    ],
    expiryUtc: "2026-12-14T18:00:00.000Z"
  });

  const expIso = new Date(Number(expirySec) * 1000).toISOString();
  console.log(
    `Policy #${boundId} LIVE! Trigger ${trig.accountId} | Schedule ${sched.scheduleId} | HIP-1215 ${pol.expiryScheduleAddress} | Expiry ${expIso} | HCS #${hcs.sequenceNumber}`
  );

  dep.policy5_judging_active_depeg = {
    policyId: boundId,
    ensPolicyName: `policy-${boundId}.clausecover.eth`,
    clauseText,
    allowedDomains,
    clauseHash,
    payoutHbar: "0.25",
    premiumHbar: "0.015",
    underwriterAgentId: 268,
    expiryUnix: Number(expirySec),
    expiryUtc: expIso,
    bindTx,
    triggerAccount: trig,
    payoutScheduleId: sched.scheduleId,
    hip1215ExpiryScheduleAddress: pol.expiryScheduleAddress,
    hcsSequence: Number(hcs.sequenceNumber),
    hashscanScheduleUrl: `https://hashscan.io/testnet/schedule/${sched.scheduleId}`,
    hashscanBindUrl: `https://hashscan.io/testnet/transaction/${bindTx}`
  };
  dep.policyVault.sourcifyVerified = true;
  fs.writeFileSync(depPath, JSON.stringify(dep, null, 2));
  console.log("Updated deployments/hedera-testnet.json");
  hClient.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
