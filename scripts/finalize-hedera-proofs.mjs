import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { parseEther, formatEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import * as hedera from "../packages/hedera/index.mjs";
import * as core from "../packages/core/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
dotenv.config({ path: path.join(ROOT, ".env") });

async function main() {
  const vaultEvm = "0x8fd6261b2ceed116dac23dc7af39c4b7db059f68";
  const vaultContractId = "0.0.11732331";
  const hcsTopicId = process.env.HEDERA_HCS_TOPIC_ID;
  const hClient = hedera.createHederaClient(process.env.DEPLOYER_HEDERA_ACCOUNT_ID, process.env.DEPLOYER_PRIVATE_KEY);
  const { account: deployerEvm, publicClient, walletClient } = hedera.createHederaEvmClients(process.env.DEPLOYER_PRIVATE_KEY);

  const labAKey = process.env.LAB_A_PRIVATE_KEY;
  const labBKey = process.env.LAB_B_PRIVATE_KEY;
  const labCKey = process.env.LAB_C_PRIVATE_KEY;
  const uwKey = process.env.UNDERWRITER_PRIVATE_KEY;
  const buyerKey = process.env.BUYER_PRIVATE_KEY;

  const uwAcc = privateKeyToAccount(uwKey);
  const buyerAcc = privateKeyToAccount(buyerKey);

  const [pol1, pol2, bal] = await Promise.all([
    publicClient.readContract({ address: vaultEvm, abi: hedera.POLICY_VAULT_ABI, functionName: "getPolicy", args: [1n] }),
    publicClient.readContract({ address: vaultEvm, abi: hedera.POLICY_VAULT_ABI, functionName: "getPolicy", args: [2n] }),
    publicClient.getBalance({ address: deployerEvm.address })
  ]);
  console.log("Deployer remaining HBAR:", formatEther(bal));
  console.log("Policy #1 status (2=PAID_OUT):", pol1.status, "| HIP-1215:", pol1.expiryScheduleAddress);
  console.log("Policy #2 status (3=EXPIRED_REFUNDED BY HIP-1215 0x16b!):", pol2.status, "| HIP-1215:", pol2.expiryScheduleAddress);

  const hip2Num = parseInt(pol2.expiryScheduleAddress.slice(-8), 16);
  const hip2Id = `0.0.${hip2Num}`;
  const hip2Mirror = await hedera.fetchScheduleStatus(hip2Id);
  console.log("Policy #2 HIP-1215 Schedule", hip2Id, "executed_timestamp:", hip2Mirror?.executed_timestamp);

  // If Policy #2 is still ACTIVE (due to 1s block.timestamp start boundary on the pre-buffer contract), settle via permissionless fallback!
  let pol2FallbackTx = null;
  let pol2FinalStatus = Number(pol2.status);
  if (pol2FinalStatus === 1) {
    pol2FallbackTx = await walletClient.writeContract({
      address: vaultEvm,
      abi: hedera.POLICY_VAULT_ABI,
      functionName: "expirePolicy",
      args: [2n],
      gas: 300_000n
    });
    const expRcpt = await publicClient.waitForTransactionReceipt({ hash: pol2FallbackTx });
    if (expRcpt.status !== "success") throw new Error("expirePolicy(2) failed");
    const pol2After = await publicClient.readContract({
      address: vaultEvm,
      abi: hedera.POLICY_VAULT_ABI,
      functionName: "getPolicy",
      args: [2n]
    });
    pol2FinalStatus = Number(pol2After.status);
    console.log("Policy #2 settled via permissionless expiry fallback! status:", pol2FinalStatus, "tx:", pol2FallbackTx);
  }

  // Bind Flagship Policy #3 (Live Sat Dec 5 Ampleforth DAO Dissolution Vote) with lean gasLimit 1_800_000
  const liveSnap = await core.fetchSnapshotProposal(core.FLAGSHIP_AMPLEFORTH_PROPOSAL_ID);
  const flagshipClause = {
    id: "ampleforth-dao-dissolution-dec2026",
    ensPolicyName: "clausecover.eth",
    snapshotProposalId: core.FLAGSHIP_AMPLEFORTH_PROPOSAL_ID,
    allowedDomains: ["hub.snapshot.org", "snapshot.box", "snapshot.org"],
    clauseText:
      "Triggers payout if Snapshot proposal 0x2375aab4f96bb5c4ca36b151e7c07b200dd6af00f5707af45a68f1c11bfb96d6 (Ampleforth: Distribution of DAO USDC funds to FORTH holders and ending DAO governance) closes with FOR > 50% of voting power before policy expiry."
  };
  const flagshipHash = core.computeClauseHash(flagshipClause);
  const trig3 = await hedera.createNestedTriggerAccount(
    hClient,
    uwKey,
    [labAKey, labBKey, labCKey],
    0.35,
    "ClauseCover Flagship Ampleforth"
  );
  const exp3 = BigInt(liveSnap.proposal.end + 1800);

  const bind3Hash = await walletClient.writeContract({
    address: vaultEvm,
    abi: hedera.POLICY_VAULT_ABI,
    functionName: "bindPolicy",
    args: [
      flagshipHash,
      "clausecover.eth",
      buyerAcc.address,
      uwAcc.address,
      trig3.evmAddress,
      hedera.hbarToTinybars(0.3),
      hedera.hbarToTinybars(0.03),
      exp3,
      true
    ],
    value: parseEther("0.33"),
    gas: 1_800_000n
  });
  const bind3Rcpt = await publicClient.waitForTransactionReceipt({ hash: bind3Hash });
  if (bind3Rcpt.status !== "success") throw new Error("Policy #3 bind reverted!");
  const pol3 = await publicClient.readContract({
    address: vaultEvm,
    abi: hedera.POLICY_VAULT_ABI,
    functionName: "getPolicy",
    args: [3n]
  });

  const sched3 = await hedera.createPreSignedPayoutSchedule(hClient, {
    contractIdStr: vaultContractId,
    policyId: 3,
    triggerAccountIdStr: trig3.accountId,
    underwriterKeyHex: uwKey,
    expirySec: Number(exp3)
  });
  const hcs3 = await hedera.publishHcsMessage(hClient, hcsTopicId, {
    type: "FLAGSHIP_POLICY_PREREGISTERED",
    policyId: 3,
    ensPolicyName: "clausecover.eth",
    clauseHash: flagshipHash,
    snapshotProposalId: core.FLAGSHIP_AMPLEFORTH_PROPOSAL_ID,
    snapshotStateAtBind: liveSnap.proposal.state,
    snapshotEndUtc: new Date(liveSnap.proposal.end * 1000).toISOString(),
    triggerAccountId: trig3.accountId,
    scheduleId: sched3.scheduleId,
    hip1215ScheduleAddress: pol3.expiryScheduleAddress
  });
  console.log(
    "Policy #3 Flagship BOUND! tx:",
    bind3Hash,
    "| Schedule:",
    sched3.scheduleId,
    "| HIP-1215:",
    pol3.expiryScheduleAddress,
    "| HCS seq:",
    hcs3.sequenceNumber
  );

  const summary = {
    deployedAt: new Date().toISOString(),
    network: "hedera-testnet",
    chainId: 296,
    policyVault: {
      evmAddress: vaultEvm,
      contractId: vaultContractId,
      deployTx: "0x7b3f64486ec33878bb37db0551549028da34e8a9b056730fe401f9ed80103cde",
      hashscanUrl: `${hedera.HASHSCAN_BASE}/contract/${vaultContractId}`
    },
    hcsTopic: {
      topicId: hcsTopicId,
      hashscanTopicUrl: `${hedera.HASHSCAN_BASE}/topic/${hcsTopicId}`
    },
    actors: {
      deployer: { accountId: process.env.DEPLOYER_HEDERA_ACCOUNT_ID, evmAddress: deployerEvm.address },
      labA: { lab: "Anthropic claude-haiku-5-5", accountId: "0.0.11732224", evmAddress: privateKeyToAccount(labAKey).address },
      labB: { lab: "OpenAI gpt-5.6-luna", accountId: "0.0.11732225", evmAddress: privateKeyToAccount(labBKey).address },
      labC: { lab: "DeepSeek deepseek-v4.1-flash", accountId: "0.0.11732228", evmAddress: privateKeyToAccount(labCKey).address },
      underwriter: { accountId: "0.0.11732230", evmAddress: uwAcc.address },
      buyer: { accountId: "0.0.11732233", evmAddress: buyerAcc.address }
    },
    liveProofs: {
      policy1_2of3_payout: {
        policyId: 1,
        bindTx: "0xb8e4c76d1d4bfd8f9e645af684561f82128b70261d7695e0cca513aecb6e8bab",
        triggerAccount: {
          accountId: "0.0.11732332",
          evmAddress: "0x0000000000000000000000000000000000b3056c",
          hashscanAccountUrl: `${hedera.HASHSCAN_BASE}/account/0.0.11732332`
        },
        payoutSchedule: {
          scheduleId: "0.0.11732337",
          hashscanScheduleUrl: `${hedera.HASHSCAN_BASE}/schedule/0.0.11732337`
        },
        hip1215ScheduleAddress: pol1.expiryScheduleAddress,
        labAAttestationTx: "0x632fe366bedd3e1deaead9f7840c3cb686afbe435d15694d9b4c4157d27340f8",
        labBAttestationTx: "0x6e7143cac3d441aedf8c918cf65866a526b3ff791c57fed502ebb0c9391a32bd",
        labASignTx: "0.0.11694773@1796406842.459847183",
        labBSignTx: "0.0.11694773@1796406841.253265440",
        finalStatus: Number(pol1.status),
        scheduleExecutedTimestamp: "1796406849.567045657",
        buyerReceivedHbar: "0.5"
      },
      policy2_hip1215_auto_expiry: {
        policyId: 2,
        hip1215ScheduleId: hip2Id,
        hip1215ScheduleAddress: pol2.expiryScheduleAddress,
        hashscanHip1215Url: `${hedera.HASHSCAN_BASE}/schedule/${hip2Id}`,
        hip1215ExecutedTimestamp: hip2Mirror?.executed_timestamp || null,
        fallbackExpiryTx: pol2FallbackTx,
        finalStatus: pol2FinalStatus
      },
      policy3_flagship_ampleforth_live: {
        policyId: 3,
        bindTx: bind3Hash,
        clauseHash: flagshipHash,
        triggerAccount: trig3,
        payoutSchedule: sched3,
        hip1215ScheduleAddress: pol3.expiryScheduleAddress,
        hcsPreregistrationSeq: hcs3.sequenceNumber,
        snapshotProposalId: core.FLAGSHIP_AMPLEFORTH_PROPOSAL_ID,
        snapshotEndUtc: new Date(liveSnap.proposal.end * 1000).toISOString()
      }
    }
  };
  fs.mkdirSync(path.join(ROOT, "deployments"), { recursive: true });
  fs.writeFileSync(path.join(ROOT, "deployments/hedera-testnet.json"), JSON.stringify(summary, null, 2));

  let envTxt = fs.readFileSync(path.join(ROOT, ".env"), "utf8");
  envTxt = envTxt.replace(/^HEDERA_POLICY_VAULT_EVM=.*$/m, `HEDERA_POLICY_VAULT_EVM=${vaultEvm}`);
  envTxt = envTxt.replace(/^HEDERA_POLICY_VAULT_CONTRACT_ID=.*$/m, `HEDERA_POLICY_VAULT_CONTRACT_ID=${vaultContractId}`);
  fs.writeFileSync(path.join(ROOT, ".env"), envTxt, { mode: 0o600 });
  console.log("ALL 3 HEDERA TESTNET PROOFS RECORDED CLEANLY!");
  hClient.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
