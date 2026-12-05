/**
 * Settles Pre-Registered Flagship Policy #3 (Ampleforth DAO Snapshot Proposal)
 * right after its official close at Sun Dec 6, 2026 15:58:48 UTC and before
 * HIP-1215 auto-expiry fires at 16:29:01 UTC.
 *
 * Usage:
 *   node scripts/settle-policy3-sunday.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { createPublicClient, createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  fetchSnapshotProposal,
  FLAGSHIP_AMPLEFORTH_PROPOSAL_ID,
  buildCanonicalClauseObject,
  computeCanonicalClauseHash,
  normalizePrivateKey
} from "../packages/core/index.mjs";
import { POLICY_VAULT_V2_ABI } from "../packages/core/abis.mjs";
import { evaluateClaimTribunal } from "../packages/agents/tribunal.mjs";
import {
  HEDERA_TESTNET_CHAIN,
  createHederaClient,
  publishHcsMessage,
  submitLabScheduleSign,
  fetchScheduleStatus
} from "../packages/hedera/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
dotenv.config({ path: path.join(ROOT, ".env") });

async function main() {
  const hedDep = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments/hedera-testnet.json"), "utf8"));
  const p3 = hedDep.liveProofs.policy3_flagship_ampleforth_live;

  console.log("Fetching live Snapshot GraphQL proposal:", FLAGSHIP_AMPLEFORTH_PROPOSAL_ID);
  const snap = await fetchSnapshotProposal(FLAGSHIP_AMPLEFORTH_PROPOSAL_ID);
  console.log("Snapshot state:", snap.proposal.state, "| votes:", snap.proposal.votes);
  if (String(snap.proposal.state).toLowerCase() !== "closed") {
    console.log("Proposal is still OPEN (not yet closed). Re-run after 2026-12-06T15:58:50Z.");
    return;
  }

  const canonicalObj = buildCanonicalClauseObject({
    clauseText: p3.clauseText,
    allowedDomains: ["hub.snapshot.org", "snapshot.box", "snapshot.org"]
  });
  const clauseHash = computeCanonicalClauseHash(canonicalObj);
  const evaluation = await evaluateClaimTribunal({
    policyId: 3,
    clauseText: canonicalObj.clauseText,
    clauseHash,
    allowedDomains: canonicalObj.allowedDomains,
    sourceUrl: "https://hub.snapshot.org/graphql",
    rawSourceText: snap.canonicalText,
    apiKey: process.env.OPENCODE_GO_API_KEY
  });
  console.log("Tribunal verdict:", evaluation.consensusOutcome, `(${evaluation.quorumAchieved}/3)`);
  if (!evaluation.quorumMet) {
    console.log("Quorum not met; leaving Policy #3 untouched.");
    return;
  }

  const hedPub = createPublicClient({ chain: HEDERA_TESTNET_CHAIN, transport: http("https://testnet.hashio.io/api") });
  const hClient = createHederaClient(process.env.DEPLOYER_HEDERA_ACCOUNT_ID, normalizePrivateKey(process.env.DEPLOYER_PRIVATE_KEY));
  try {
    const hcs = await publishHcsMessage(hClient, hedDep.hcsTopic.topicId, {
      type: "FLAGSHIP_POLICY3_LIVE_SETTLEMENT",
      policyId: 3,
      proposalId: FLAGSHIP_AMPLEFORTH_PROPOSAL_ID,
      outcome: evaluation.consensusOutcome,
      quorum: `${evaluation.quorumAchieved}/3`,
      panel: evaluation.labs.map((l) => `${l.lab}/${l.model}=${l.finalDecision}`).join(" | ")
    });
    console.log("Published HCS settlement log:", hcs);

    const labKeys = [
      normalizePrivateKey(process.env.LAB_A_PRIVATE_KEY),
      normalizePrivateKey(process.env.LAB_B_PRIVATE_KEY),
      normalizePrivateKey(process.env.LAB_C_PRIVATE_KEY)
    ];
    const signingLabs = evaluation.labs.filter((l) => l.willSignSchedule).slice(0, 2);
    for (const sl of signingLabs) {
      const labAcct = privateKeyToAccount(labKeys[sl.index]);
      const wLab = createWalletClient({ account: labAcct, chain: HEDERA_TESTNET_CHAIN, transport: http("https://testnet.hashio.io/api") });
      const attTx = await wLab.writeContract({
        address: hedDep.policyVault.evmAddress,
        abi: POLICY_VAULT_V2_ABI,
        functionName: "recordLabAttestation",
        args: [3n, true, sl.evidenceHash, BigInt(hcs.sequenceNumber)],
        gas: 350_000n
      });
      await hedPub.waitForTransactionReceipt({ hash: attTx });
      console.log(`Recorded lab attestation (${sl.name}):`, attTx);
      const signRes = await submitLabScheduleSign(hClient, p3.payoutSchedule.scheduleId, labKeys[sl.index]);
      console.log(`Submitted native ScheduleSign (${sl.name}):`, signRes);
    }
    await new Promise((r) => setTimeout(r, 4000));
    const schedStatus = await fetchScheduleStatus(p3.payoutSchedule.scheduleId);
    console.log("Schedule 0.0.11743019 executed_timestamp:", schedStatus?.executed_timestamp);
  } finally {
    hClient.close();
  }
}

main().catch((err) => {
  console.error("Policy #3 settlement error:", err);
  process.exit(1);
});
