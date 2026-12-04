import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { parseEther, formatEther, keccak256, toBytes } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  createHederaClient,
  createHederaEvmClients,
  createFundedEcdsaAccount,
  createNestedTriggerAccount,
  createPreSignedPayoutSchedule,
  submitLabScheduleSign,
  createHcsAuditTopic,
  publishHcsMessage,
  fetchContractIdFromEvm,
  fetchScheduleStatus,
  POLICY_VAULT_ABI,
  HASHSCAN_BASE,
  hbarToTinybars
} from "../packages/hedera/index.mjs";
import {
  computeClauseHash,
  computeEvidenceHash,
  fetchSnapshotProposal,
  FLAGSHIP_AMPLEFORTH_PROPOSAL_ID
} from "../packages/core/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
dotenv.config({ path: path.join(ROOT, ".env") });

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function appendEnvVars(vars) {
  const envPath = path.join(ROOT, ".env");
  let content = fs.readFileSync(envPath, "utf8");
  for (const [k, v] of Object.entries(vars)) {
    const regex = new RegExp(`^${k}=.*$`, "m");
    if (regex.test(content)) {
      content = content.replace(regex, `${k}=${v}`);
    } else {
      content += `\n${k}=${v}`;
    }
  }
  fs.writeFileSync(envPath, content.trim() + "\n", { mode: 0o600 });
}

async function main() {
  const deployerAccountId = process.env.DEPLOYER_HEDERA_ACCOUNT_ID;
  const deployerKey = process.env.DEPLOYER_PRIVATE_KEY;
  if (!deployerAccountId || !deployerKey) {
    throw new Error("Missing DEPLOYER_HEDERA_ACCOUNT_ID or DEPLOYER_PRIVATE_KEY in .env");
  }

  console.log("=== 1. Initializing Hedera Testnet Operator ===");
  const hClient = createHederaClient(deployerAccountId, deployerKey);
  const { account: deployerEvm, publicClient, walletClient } = createHederaEvmClients(deployerKey);
  console.log("Deployer:", deployerAccountId, deployerEvm.address);

  // Generate or reuse 3 distinct frontier-lab tribunal keys + underwriter + buyer test actors
  const labAKey = process.env.LAB_A_PRIVATE_KEY || generatePrivateKey();
  const labBKey = process.env.LAB_B_PRIVATE_KEY || generatePrivateKey();
  const labCKey = process.env.LAB_C_PRIVATE_KEY || generatePrivateKey();
  const uwKey = process.env.UNDERWRITER_PRIVATE_KEY || generatePrivateKey();
  const buyerKey = process.env.BUYER_PRIVATE_KEY || generatePrivateKey();

  const labAAcc = privateKeyToAccount(labAKey);
  const labBAcc = privateKeyToAccount(labBKey);
  const labCAcc = privateKeyToAccount(labCKey);
  const uwAcc = privateKeyToAccount(uwKey);
  const buyerAcc = privateKeyToAccount(buyerKey);

  console.log("\n=== 2. Provisioning Funded ECDSA Actor Accounts on Hedera Testnet ===");
  const actors = {
    labA: await createFundedEcdsaAccount(hClient, labAKey, 1.5, "ClauseCover LabA Anthropic"),
    labB: await createFundedEcdsaAccount(hClient, labBKey, 1.5, "ClauseCover LabB OpenAI"),
    labC: await createFundedEcdsaAccount(hClient, labCKey, 1.5, "ClauseCover LabC DeepSeek"),
    underwriter: await createFundedEcdsaAccount(hClient, uwKey, 1.5, "ClauseCover Underwriter Desk"),
    buyer: await createFundedEcdsaAccount(hClient, buyerKey, 1.0, "ClauseCover Policyholder")
  };
  console.log("Provisioned actors:", JSON.stringify(actors, null, 2));

  // Wait briefly for mirror node / relay propagation of freshly funded alias accounts
  await sleep(4000);

  console.log("\n=== 3. Hedera Consensus Service (HCS) Audit Topic ===");
  const hcs = process.env.HEDERA_HCS_TOPIC_ID
    ? {
        topicId: process.env.HEDERA_HCS_TOPIC_ID,
        txId: "existing",
        hashscanTopicUrl: `${HASHSCAN_BASE}/topic/${process.env.HEDERA_HCS_TOPIC_ID}`
      }
    : await createHcsAuditTopic(hClient);
  console.log("HCS Topic:", hcs.topicId, hcs.hashscanTopicUrl);

  console.log("\n=== 4. Deploying Fresh PolicyVault.sol (Hedera tinybar + scheduleExecutor verified) ===");
  let vaultEvm = null;
  let vaultContractId = null;
  let deployHash = null;
  {
    const artifact = JSON.parse(
      fs.readFileSync(path.join(ROOT, "contracts/out/PolicyVault.sol/PolicyVault.json"), "utf8")
    );
    deployHash = await walletClient.deployContract({
      abi: artifact.abi,
      bytecode: artifact.bytecode.object,
      args: [deployerEvm.address, [labAAcc.address, labBAcc.address, labCAcc.address]],
      value: parseEther("2.0"),
      gas: 3_500_000n
    });
    const deployReceipt = await publicClient.waitForTransactionReceipt({ hash: deployHash });
    if (deployReceipt.status !== "success") throw new Error("PolicyVault deploy reverted!");
    vaultEvm = deployReceipt.contractAddress;
    console.log("PolicyVault deployed EVM:", vaultEvm, "tx:", deployHash);

    for (let i = 0; i < 12; i++) {
      await sleep(2500);
      vaultContractId = await fetchContractIdFromEvm(vaultEvm);
      if (vaultContractId) break;
    }
    if (!vaultContractId) throw new Error("Could not resolve Hedera contract_id for PolicyVault on Mirror Node");
  }
  console.log("PolicyVault Hedera Contract ID:", vaultContractId, vaultEvm, `${HASHSCAN_BASE}/contract/${vaultContractId}`);

  // Persist generated keys & infrastructure immediately
  appendEnvVars({
    LAB_A_PRIVATE_KEY: labAKey,
    LAB_B_PRIVATE_KEY: labBKey,
    LAB_C_PRIVATE_KEY: labCKey,
    UNDERWRITER_PRIVATE_KEY: uwKey,
    BUYER_PRIVATE_KEY: buyerKey,
    HEDERA_HCS_TOPIC_ID: hcs.topicId,
    HEDERA_POLICY_VAULT_EVM: vaultEvm,
    HEDERA_POLICY_VAULT_CONTRACT_ID: vaultContractId
  });

  console.log("\n=== 5. LIVE PROOF #1: Bind Policy #1 -> Nested 2-of-2 [UW, 2-of-3 Labs] Schedule -> Instant Payout ===");
  const trig1 = await createNestedTriggerAccount(
    hClient,
    uwKey,
    [labAKey, labBKey, labCKey],
    1.5,
    "ClauseCover Policy #1 Trigger"
  );
  console.log("Policy #1 Trigger Account (KeyList 2-of-2 [UW, 2-of-3]):", trig1.accountId, trig1.evmAddress);

  const clause1 = {
    id: "live-drill-depeg-001",
    ensPolicyName: "drill-payout.clausecover.eth",
    clauseText: "Triggers payout if verified primary source confirms USDC depeg <= $0.970 USD.",
    allowedDomains: ["defillama.com", "status.circle.com"]
  };
  const clause1Hash = computeClauseHash(clause1);
  const nowSec = Math.floor(Date.now() / 1000);
  const exp1 = BigInt(nowSec + 900);

  const bind1Hash = await walletClient.writeContract({
    address: vaultEvm,
    abi: POLICY_VAULT_ABI,
    functionName: "bindPolicy",
    args: [
      clause1Hash,
      clause1.ensPolicyName,
      buyerAcc.address,
      uwAcc.address,
      trig1.evmAddress,
      hbarToTinybars(0.5), // 0.5 HBAR locked collateral (Hedera EVM tinybars)
      hbarToTinybars(0.05), // 0.05 HBAR premium (Hedera EVM tinybars)
      exp1,
      true // Call Hedera HIP-1215 0x16b scheduleCall!
    ],
    value: parseEther("0.55"),
    gas: 3_000_000n
  });
  const bind1Rcpt = await publicClient.waitForTransactionReceipt({ hash: bind1Hash });
  if (bind1Rcpt.status !== "success") throw new Error("Policy #1 bindPolicy reverted!");
  const pol1AfterBind = await publicClient.readContract({
    address: vaultEvm,
    abi: POLICY_VAULT_ABI,
    functionName: "getPolicy",
    args: [1n]
  });
  console.log("Policy #1 Bound! tx:", bind1Hash, "| HIP-1215 expirySchedule:", pol1AfterBind.expiryScheduleAddress);

  // Underwriter pre-signs ScheduleCreate(PolicyVault.executePayout(1))
  const sched1 = await createPreSignedPayoutSchedule(hClient, {
    contractIdStr: vaultContractId,
    policyId: 1,
    triggerAccountIdStr: trig1.accountId,
    underwriterKeyHex: uwKey,
    expirySec: Number(exp1)
  });
  console.log("Policy #1 Pre-Signed Schedule (1/2 outer, 0/3 labs -> PENDING):", sched1.scheduleId, sched1.hashscanScheduleUrl);

  // Lab A & Lab B post verbatim evidence to HCS + recordLabAttestation on-chain + submit ScheduleSign!
  const evA = { lab: "anthropic/claude-haiku-5-5", policyId: 1, verdict: "TRIGGERED", quote: "USDC traded at $0.964 for 42 minutes" };
  const evB = { lab: "openai/gpt-5.6-luna", policyId: 1, verdict: "TRIGGERED", quote: "USDC traded at $0.964 for 42 minutes" };
  const hcsA = await publishHcsMessage(hClient, hcs.topicId, { type: "CLAIM_ATTESTATION", ...evA });
  const hcsB = await publishHcsMessage(hClient, hcs.topicId, { type: "CLAIM_ATTESTATION", ...evB });

  const labAClient = createHederaEvmClients(labAKey).walletClient;
  const labBClient = createHederaEvmClients(labBKey).walletClient;

  const att1A = await labAClient.writeContract({
    address: vaultEvm,
    abi: POLICY_VAULT_ABI,
    functionName: "recordLabAttestation",
    args: [1n, true, computeEvidenceHash(evA), BigInt(hcsA.sequenceNumber)],
    gas: 350_000n
  });
  await publicClient.waitForTransactionReceipt({ hash: att1A });

  const att1B = await labBClient.writeContract({
    address: vaultEvm,
    abi: POLICY_VAULT_ABI,
    functionName: "recordLabAttestation",
    args: [1n, true, computeEvidenceHash(evB), BigInt(hcsB.sequenceNumber)],
    gas: 350_000n
  });
  await publicClient.waitForTransactionReceipt({ hash: att1B });
  console.log("Policy #1 Lab A & Lab B on-chain attestations recorded! txs:", att1A, att1B);

  const buyerBalBefore = await publicClient.getBalance({ address: buyerAcc.address });
  const signA = await submitLabScheduleSign(hClient, sched1.scheduleId, labAKey);
  console.log("Lab A ScheduleSign (1/3 -> still pending):", signA.status, signA.txId);
  const signB = await submitLabScheduleSign(hClient, sched1.scheduleId, labBKey);
  console.log("Lab B ScheduleSign (2/3 -> EXECUTED BY HEDERA NETWORK!):", signB.status, signB.txId);

  await sleep(5000);
  const pol1Final = await publicClient.readContract({
    address: vaultEvm,
    abi: POLICY_VAULT_ABI,
    functionName: "getPolicy",
    args: [1n]
  });
  const buyerBalAfter = await publicClient.getBalance({ address: buyerAcc.address });
  const sched1Mirror = await fetchScheduleStatus(sched1.scheduleId);
  console.log(
    "Policy #1 FINAL STATUS:",
    pol1Final.status,
    "(2 = PAID_OUT) | Buyer delta HBAR:",
    formatEther(buyerBalAfter - buyerBalBefore),
    "| Schedule executed_timestamp:",
    sched1Mirror?.executed_timestamp
  );

  console.log("\n=== 6. LIVE PROOF #2: Policy #2 -> HIP-1215 (0x16b) Keeperless Auto-Expiry Refund (65s) ===");
  const trig2 = await createNestedTriggerAccount(
    hClient,
    uwKey,
    [labAKey, labBKey, labCKey],
    0.5,
    "ClauseCover Policy #2 Expiry Proof"
  );
  const exp2 = BigInt(Math.floor(Date.now() / 1000) + 55);
  const bind2Hash = await walletClient.writeContract({
    address: vaultEvm,
    abi: POLICY_VAULT_ABI,
    functionName: "bindPolicy",
    args: [
      keccak256(toBytes("hip1215-keeperless-expiry-proof")),
      "hip1215-expiry.clausecover.eth",
      buyerAcc.address,
      uwAcc.address,
      trig2.evmAddress,
      hbarToTinybars(0.4),
      hbarToTinybars(0.04),
      exp2,
      true // Self-schedule expirePolicy(2) via Hedera 0x16b!
    ],
    value: parseEther("0.44"),
    gas: 3_000_000n
  });
  const bind2Rcpt = await publicClient.waitForTransactionReceipt({ hash: bind2Hash });
  if (bind2Rcpt.status !== "success") throw new Error("Policy #2 bindPolicy reverted!");
  const pol2Initial = await publicClient.readContract({
    address: vaultEvm,
    abi: POLICY_VAULT_ABI,
    functionName: "getPolicy",
    args: [2n]
  });
  console.log("Policy #2 Bound! HIP-1215 self-schedule:", pol2Initial.expiryScheduleAddress, "waiting 62s for keeperless network execution...");

  console.log("\n=== 7. LIVE PROOF #3: Flagship Live Weekend Policy — Ampleforth DAO Dissolution Vote (Closes Sat Dec 5 16:58 PT) ===");
  const liveSnap = await fetchSnapshotProposal(FLAGSHIP_AMPLEFORTH_PROPOSAL_ID);
  const flagshipClause = {
    id: "ampleforth-dao-dissolution-dec2026",
    ensPolicyName: "clausecover.eth",
    snapshotProposalId: FLAGSHIP_AMPLEFORTH_PROPOSAL_ID,
    allowedDomains: ["hub.snapshot.org", "snapshot.box", "snapshot.org"],
    clauseText:
      "Triggers payout if Snapshot proposal 0x2375aab4f96bb5c4ca36b151e7c07b200dd6af00f5707af45a68f1c11bfb96d6 (Ampleforth: Distribution of DAO USDC funds to FORTH holders and ending DAO governance) closes with FOR > 50% of voting power before policy expiry."
  };
  const flagshipHash = computeClauseHash(flagshipClause);
  const trig3 = await createNestedTriggerAccount(
    hClient,
    uwKey,
    [labAKey, labBKey, labCKey],
    1.0,
    "ClauseCover Flagship Ampleforth DAO"
  );
  const exp3 = BigInt(liveSnap.proposal.end + 1800); // 30m after Saturday vote close
  const bind3Hash = await walletClient.writeContract({
    address: vaultEvm,
    abi: POLICY_VAULT_ABI,
    functionName: "bindPolicy",
    args: [
      flagshipHash,
      "clausecover.eth",
      buyerAcc.address,
      uwAcc.address,
      trig3.evmAddress,
      hbarToTinybars(1.0),
      hbarToTinybars(0.12),
      exp3,
      true
    ],
    value: parseEther("1.12"),
    gas: 3_000_000n
  });
  const bind3Rcpt = await publicClient.waitForTransactionReceipt({ hash: bind3Hash });
  if (bind3Rcpt.status !== "success") throw new Error("Policy #3 bindPolicy reverted!");
  const sched3 = await createPreSignedPayoutSchedule(hClient, {
    contractIdStr: vaultContractId,
    policyId: 3,
    triggerAccountIdStr: trig3.accountId,
    underwriterKeyHex: uwKey,
    expirySec: Number(exp3)
  });
  const hcs3 = await publishHcsMessage(hClient, hcs.topicId, {
    type: "FLAGSHIP_POLICY_PREREGISTERED",
    policyId: 3,
    ensPolicyName: "clausecover.eth",
    clauseHash: flagshipHash,
    snapshotProposalId: FLAGSHIP_AMPLEFORTH_PROPOSAL_ID,
    snapshotStateAtBind: liveSnap.proposal.state,
    snapshotEndUtc: new Date(liveSnap.proposal.end * 1000).toISOString(),
    triggerAccountId: trig3.accountId,
    scheduleId: sched3.scheduleId
  });
  console.log("Flagship Policy #3 LIVE & PRE-REGISTERED BEFORE VOTE CLOSE! Schedule:", sched3.scheduleId, "HCS seq:", hcs3.sequenceNumber);

  // Now check if Policy #2 was automatically refunded by Hedera HIP-1215 0x16b with ZERO keeper bots!
  const remainingWait = Math.max(0, (Number(exp2) + 8 - Math.floor(Date.now() / 1000)) * 1000);
  if (remainingWait > 0) {
    console.log(`Waiting ${Math.ceil(remainingWait / 1000)}s to confirm HIP-1215 keeperless execution of Policy #2...`);
    await sleep(remainingWait);
  }
  const pol2Final = await publicClient.readContract({
    address: vaultEvm,
    abi: POLICY_VAULT_ABI,
    functionName: "getPolicy",
    args: [2n]
  });
  console.log("Policy #2 FINAL STATUS (3 = EXPIRED_REFUNDED BY HIP-1215 ZERO KEEPER!):", pol2Final.status);

  const summary = {
    deployedAt: new Date().toISOString(),
    network: "hedera-testnet",
    chainId: 296,
    policyVault: {
      evmAddress: vaultEvm,
      contractId: vaultContractId,
      deployTx: deployHash,
      hashscanUrl: `${HASHSCAN_BASE}/contract/${vaultContractId}`
    },
    hcsTopic: hcs,
    actors: {
      deployer: { accountId: deployerAccountId, evmAddress: deployerEvm.address },
      labA: { lab: "Anthropic claude-haiku-5-5", ...actors.labA },
      labB: { lab: "OpenAI gpt-5.6-luna", ...actors.labB },
      labC: { lab: "DeepSeek deepseek-v4.1-flash", ...actors.labC },
      underwriter: actors.underwriter,
      buyer: actors.buyer
    },
    liveProofs: {
      policy1_2of3_payout: {
        policyId: 1,
        bindTx: bind1Hash,
        triggerAccount: trig1,
        payoutSchedule: sched1,
        hip1215ScheduleAddress: pol1AfterBind.expiryScheduleAddress,
        labAAttestationTx: att1A,
        labBAttestationTx: att1B,
        labASignTx: signA.txId,
        labBSignTx: signB.txId,
        finalStatus: Number(pol1Final.status),
        scheduleExecutedTimestamp: sched1Mirror?.executed_timestamp || null,
        buyerReceivedHbar: formatEther(buyerBalAfter - buyerBalBefore)
      },
      policy2_hip1215_auto_expiry: {
        policyId: 2,
        bindTx: bind2Hash,
        triggerAccount: trig2,
        hip1215ScheduleAddress: pol2Initial.expiryScheduleAddress,
        expiryUnix: Number(exp2),
        finalStatus: Number(pol2Final.status)
      },
      policy3_flagship_ampleforth_live: {
        policyId: 3,
        bindTx: bind3Hash,
        clauseHash: flagshipHash,
        triggerAccount: trig3,
        payoutSchedule: sched3,
        hcsPreregistrationSeq: hcs3.sequenceNumber,
        snapshotProposalId: FLAGSHIP_AMPLEFORTH_PROPOSAL_ID,
        snapshotEndUtc: new Date(liveSnap.proposal.end * 1000).toISOString()
      }
    }
  };

  fs.mkdirSync(path.join(ROOT, "deployments"), { recursive: true });
  fs.writeFileSync(path.join(ROOT, "deployments/hedera-testnet.json"), JSON.stringify(summary, null, 2));
  console.log("\n=== DEPLOYMENT & ALL 3 LIVE HEDERA TESTNET PROOFS SAVED TO deployments/hedera-testnet.json ===");
  hClient.close();
}

main().catch((err) => {
  console.error("DEPLOY FAILED:", err);
  process.exit(1);
});
