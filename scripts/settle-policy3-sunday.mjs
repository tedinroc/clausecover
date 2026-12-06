/**
 * Settles Pre-Registered Flagship Policy #3 (Ampleforth DAO Snapshot Proposal)
 * right after its official close at Sun Dec 6, 2026 15:58:48 UTC and before
 * HIP-1215 auto-expiry fires at 16:28:48 UTC.
 *
 * Also refreshes Sepolia Uniswap v4 ClauseCoverHook via 2-of-3 EIP-712 quorum (TRIGGERED 1.50%)
 * and updates `policy-3.clausecover.eth` status on Sepolia ENSv2 if the payout executes.
 *
 * Usage:
 *   node scripts/settle-policy3-sunday.mjs --dry-run   # Verify exact clauseHash & live Snapshot state safely
 *   node scripts/settle-policy3-sunday.mjs             # Execute live settlement after 15:58:48 UTC
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { createPublicClient, createWalletClient, http, fallback, encodeFunctionData, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import {
  fetchSnapshotProposal,
  FLAGSHIP_AMPLEFORTH_PROPOSAL_ID,
  DEFAULT_PRESET_CLAUSES,
  buildCanonicalClauseObject,
  computeCanonicalClauseHash,
  normalizePrivateKey
} from "../packages/core/index.mjs";
import { POLICY_VAULT_V2_ABI, CLAUSECOVER_HOOK_ABI } from "../packages/core/abis.mjs";
import { evaluateClaimTribunal } from "../packages/agents/tribunal.mjs";
import {
  HEDERA_TESTNET_CHAIN,
  createHederaClient,
  publishHcsMessage,
  submitLabScheduleSign,
  fetchScheduleStatus
} from "../packages/hedera/index.mjs";
import { SEPOLIA_ENSV2_CONTRACTS, dnsEncode } from "../packages/ens/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
dotenv.config({ path: path.join(ROOT, ".env") });

const RESOLVER_SET_TEXT_ABI = parseAbi(["function setText(bytes name, string key, string value) external"]);

async function relayV4TriggeredQuorum({ sepDep, sepPub, sepWal, evidenceHash, hcsSequence, signerKeys, expectedClauseHash }) {
  const hookAddr = sepDep.clauseCoverHook.address;
  const poolId = sepDep.v4Pool.poolId;
  const [shield, effState] = await Promise.all([
    sepPub.readContract({ address: hookAddr, abi: CLAUSECOVER_HOOK_ABI, functionName: "poolShields", args: [poolId] }),
    sepPub.readContract({ address: hookAddr, abi: CLAUSECOVER_HOOK_ABI, functionName: "effectiveState", args: [poolId] })
  ]);
  if (expectedClauseHash && String(expectedClauseHash).toLowerCase() !== String(shield.clauseHash).toLowerCase()) {
    return { skipped: true, reason: "clauseHash mismatch with bound Sepolia hook pool" };
  }
  if (Number(effState) === 2) return { skipped: true, reason: "Pool already TRIGGERED" };
  const nextHcsSeq = BigInt(Math.max(Number(hcsSequence || 1), Number(shield.lastHcsSequence || 0)));
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 900);
  const domain = { name: "ClauseCoverHook", version: "2", chainId: 11155111, verifyingContract: hookAddr };
  const types = {
    ClauseCoverAlert: [
      { name: "poolId", type: "bytes32" },
      { name: "newState", type: "uint8" },
      { name: "clauseHash", type: "bytes32" },
      { name: "evidenceHash", type: "bytes32" },
      { name: "hcsSequence", type: "uint64" },
      { name: "nonce", type: "uint64" },
      { name: "deadline", type: "uint64" }
    ]
  };
  const message = { poolId, newState: 2, clauseHash: shield.clauseHash, evidenceHash, hcsSequence: nextHcsSeq, nonce: shield.nonce, deadline };
  const [acct0, acct1] = [privateKeyToAccount(signerKeys[0]), privateKeyToAccount(signerKeys[1])];
  const [sig0, sig1] = await Promise.all([
    acct0.signTypedData({ domain, types, primaryType: "ClauseCoverAlert", message }),
    acct1.signTypedData({ domain, types, primaryType: "ClauseCoverAlert", message })
  ]);
  const txHash = await sepWal.writeContract({
    address: hookAddr,
    abi: CLAUSECOVER_HOOK_ABI,
    functionName: "updatePoolRiskWithQuorum",
    args: [poolId, 2, shield.clauseHash, evidenceHash, nextHcsSeq, deadline, [sig0, sig1]],
    gas: 220_000n
  });
  const rcpt = await sepPub.waitForTransactionReceipt({ hash: txHash });
  if (rcpt.status !== "success") throw new Error(`updatePoolRiskWithQuorum reverted (tx=${txHash})`);
  return { skipped: false, txHash, gasUsed: rcpt.gasUsed.toString() };
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const hedDep = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments/hedera-testnet.json"), "utf8"));
  const sepDep = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments/sepolia-v4.json"), "utf8"));
  const p3 = hedDep.liveProofs.policy3_flagship_ampleforth_live;

  // Load canonical Policy #3 clause text from DEFAULT_PRESET_CLAUSES and assert exact on-chain clauseHash match!
  const preset = DEFAULT_PRESET_CLAUSES.find((c) => c.id === "ampleforth-dao-dissolution");
  if (!preset?.clauseText) {
    throw new Error("Missing ampleforth-dao-dissolution preset in DEFAULT_PRESET_CLAUSES");
  }
  const canonicalObj = buildCanonicalClauseObject({
    clauseText: preset.clauseText,
    allowedDomains: preset.allowedDomains
  });
  const clauseHash = computeCanonicalClauseHash(canonicalObj);
  if (clauseHash.toLowerCase() !== String(p3.clauseHash).toLowerCase()) {
    throw new Error(`Policy #3 clauseHash mismatch! Computed=${clauseHash} Expected=${p3.clauseHash}`);
  }
  console.log("Verified Policy #3 canonical clauseHash:", clauseHash);

  console.log("Fetching live Snapshot GraphQL proposal:", FLAGSHIP_AMPLEFORTH_PROPOSAL_ID);
  const snap = await fetchSnapshotProposal(FLAGSHIP_AMPLEFORTH_PROPOSAL_ID);
  console.log("Snapshot state:", snap.proposal.state, "| votes:", snap.proposal.votes, "| end:", snap.endUtc);

  if (dryRun) {
    const hedPub = createPublicClient({ chain: HEDERA_TESTNET_CHAIN, transport: http("https://testnet.hashio.io/api") });
    const onchainPol = await hedPub.readContract({
      address: hedDep.policyVault.evmAddress,
      abi: POLICY_VAULT_V2_ABI,
      functionName: "getPolicy",
      args: [3n]
    });
    const sched = await fetchScheduleStatus(p3.payoutSchedule.scheduleId);
    console.log("DRY-RUN PASS:");
    console.log("  - On-chain Policy #3 status:", Number(onchainPol.status), "(0=ACTIVE, 2=PAID_OUT)");
    console.log("  - On-chain clauseHash match:", onchainPol.clauseHash.toLowerCase() === clauseHash.toLowerCase());
    console.log("  - Schedule 0.0.11743019 executed_timestamp:", sched?.executed_timestamp || "pending");
    console.log("  - Ready to execute live right after Sun Dec 6 2026 15:58:48 UTC.");
    return;
  }

  if (String(snap.proposal.state).toLowerCase() !== "closed") {
    console.log("Proposal is still OPEN (not yet closed). Re-run after 2026-12-06T15:58:50Z.");
    return;
  }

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
  let hcs = null;
  const signingLabs = evaluation.labs.filter((l) => l.willSignSchedule).slice(0, 2);
  const labKeys = [
    normalizePrivateKey(process.env.LAB_A_PRIVATE_KEY),
    normalizePrivateKey(process.env.LAB_B_PRIVATE_KEY),
    normalizePrivateKey(process.env.LAB_C_PRIVATE_KEY)
  ];

  try {
    hcs = await publishHcsMessage(hClient, hedDep.hcsTopic.topicId, {
      type: "FLAGSHIP_POLICY3_LIVE_SETTLEMENT",
      policyId: 3,
      proposalId: FLAGSHIP_AMPLEFORTH_PROPOSAL_ID,
      clauseHash,
      outcome: evaluation.consensusOutcome,
      quorum: `${evaluation.quorumAchieved}/3`,
      panel: evaluation.labs.map((l) => `${l.lab}/${l.model}=${l.finalDecision}`).join(" | ")
    });
    console.log("Published HCS settlement log:", hcs);

    for (const sl of signingLabs) {
      const labAcct = privateKeyToAccount(labKeys[sl.index]);
      const existingAtt = await hedPub.readContract({
        address: hedDep.policyVault.evmAddress,
        abi: POLICY_VAULT_V2_ABI,
        functionName: "getAttestation",
        args: [3n, labAcct.address]
      });
      if (existingAtt?.attested && existingAtt?.triggered) {
        console.log(`Lab ${sl.name} already attested TRIGGERED on-chain; skipping duplicate tx.`);
      } else {
        const wLab = createWalletClient({ account: labAcct, chain: HEDERA_TESTNET_CHAIN, transport: http("https://testnet.hashio.io/api") });
        const attTx = await wLab.writeContract({
          address: hedDep.policyVault.evmAddress,
          abi: POLICY_VAULT_V2_ABI,
          functionName: "recordLabAttestation",
          args: [3n, true, sl.evidenceHash, BigInt(hcs.sequenceNumber)],
          gas: 350_000n
        });
        const attRcpt = await hedPub.waitForTransactionReceipt({ hash: attTx });
        if (attRcpt.status !== "success") {
          throw new Error(`recordLabAttestation reverted for ${sl.name} (tx=${attTx})`);
        }
        console.log(`Recorded lab attestation (${sl.name}):`, attTx);
      }
      const signRes = await submitLabScheduleSign(hClient, p3.payoutSchedule.scheduleId, labKeys[sl.index]);
      console.log(`Submitted native ScheduleSign (${sl.name}):`, signRes);
    }

    // Poll Hedera PolicyVaultV2 & Mirror Node until status == PAID_OUT (2)
    let paidOut = false;
    for (let i = 0; i < 8; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      const pol = await hedPub.readContract({
        address: hedDep.policyVault.evmAddress,
        abi: POLICY_VAULT_V2_ABI,
        functionName: "getPolicy",
        args: [3n]
      });
      const sched = await fetchScheduleStatus(p3.payoutSchedule.scheduleId).catch(() => null);
      console.log(`Poll #${i + 1}: vault status=${Number(pol.status)}, schedule executed=${sched?.executed_timestamp || "pending"}`);
      if (Number(pol.status) === 2) {
        paidOut = true;
        break;
      }
    }

    if (paidOut) {
      console.log("Policy #3 PAID_OUT confirmed on Hedera PolicyVaultV2!");
      // 1. Relay live 2-of-3 EIP-712 TRIGGERED (1.50%) surge to Sepolia Uniswap v4 ClauseCoverHook (refreshes 24h TTL)
      const depAcct = privateKeyToAccount(normalizePrivateKey(process.env.DEPLOYER_PRIVATE_KEY));
      const sepTransport = fallback([
        http("https://ethereum-sepolia-rpc.publicnode.com", { retryCount: 2 }),
        http("https://sepolia.drpc.org", { retryCount: 2 })
      ]);
      const sepPub = createPublicClient({ chain: sepolia, transport: sepTransport });
      const sepWal = createWalletClient({ account: depAcct, chain: sepolia, transport: sepTransport });
      try {
        const relay = await relayV4TriggeredQuorum({
          sepDep,
          sepPub,
          sepWal,
          evidenceHash: signingLabs[0].evidenceHash,
          hcsSequence: Number(hcs.sequenceNumber),
          signerKeys: signingLabs.map((sl) => labKeys[sl.index]),
          expectedClauseHash: clauseHash
        });
        console.log("Relayed Sepolia Uniswap v4 TRIGGERED surge:", relay);
      } catch (e) {
        console.warn("Sepolia v4 surge relay warning:", e.message);
      }

      // 2. Update policy-3.clausecover.eth policy.status -> PAID_OUT on Sepolia ENSv2
      try {
        const tx = await sepWal.writeContract({
          address: SEPOLIA_ENSV2_CONTRACTS.permissionedResolver,
          abi: RESOLVER_SET_TEXT_ABI,
          functionName: "setText",
          args: [dnsEncode("policy-3.clausecover.eth"), "policy.status", "PAID_OUT"]
        });
        await sepPub.waitForTransactionReceipt({ hash: tx });
        console.log("Updated policy-3.clausecover.eth policy.status = PAID_OUT:", tx);
      } catch (e) {
        console.warn("ENSv2 policy-3 status update warning:", e.message);
      }
    }
  } finally {
    hClient.close();
  }
}

main().catch((err) => {
  console.error("Policy #3 settlement error:", err);
  process.exit(1);
});
