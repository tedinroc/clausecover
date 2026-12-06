/**
 * Settles Pre-Registered Flagship Policy #3 (Ampleforth DAO Snapshot Proposal)
 * right after its official close at Sun Dec 6, 2026 15:58:48 UTC and before
 * HIP-1215 auto-expiry fires at 16:28:48 UTC.
 *
 * Also refreshes Sepolia Uniswap v4 ClauseCoverHook via 2-of-3 EIP-712 quorum (TRIGGERED 1.50%)
 * and updates `policy-3.clausecover.eth` status on Sepolia ENSv2 if the payout executes.
 *
 * Fully idempotent across retries:
 *   - Skips duplicate recordLabAttestation (checks `existingAtt.submitted && existingAtt.triggered`)
 *   - Treats `NO_NEW_VALID_SIGNATURES` / `SCHEDULE_ALREADY_EXECUTED` as idempotent success
 *   - If Policy #3 is already PAID_OUT (status === 2), jumps straight to Sepolia v4 / ENSv2 sync
 *
 * Usage:
 *   node scripts/settle-policy3-sunday.mjs --dry-run   # Verify exact clauseHash, Sepolia getPoolShield & Snapshot safely
 *   node scripts/settle-policy3-sunday.mjs             # Execute live settlement after 15:58:48 UTC
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { createPublicClient, createWalletClient, http, fallback, parseAbi, keccak256, encodePacked } from "viem";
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
  fetchScheduleStatus,
  fetchHcsMessages
} from "../packages/hedera/index.mjs";
import { SEPOLIA_ENSV2_CONTRACTS, dnsEncode, resolveSepoliaEnsv2Name } from "../packages/ens/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
dotenv.config({ path: path.join(ROOT, ".env") });

const RESOLVER_SET_TEXT_ABI = parseAbi(["function setText(bytes name, string key, string value) external"]);

async function relayV4TriggeredQuorum({ sepDep, sepPub, sepWal, evidenceHash, hcsSequence, signerKeys, expectedClauseHash }) {
  const hookAddr = sepDep.clauseCoverHook.address;
  const poolId = sepDep.v4Pool.poolId;
  // IMPORTANT: use `getPoolShield` (named struct), NOT `poolShields` (positional array)!
  const [shield, effState] = await Promise.all([
    sepPub.readContract({ address: hookAddr, abi: CLAUSECOVER_HOOK_ABI, functionName: "getPoolShield", args: [poolId] }),
    sepPub.readContract({ address: hookAddr, abi: CLAUSECOVER_HOOK_ABI, functionName: "effectiveState", args: [poolId] })
  ]);
  if (expectedClauseHash && String(expectedClauseHash).toLowerCase() !== String(shield.clauseHash).toLowerCase()) {
    return { skipped: true, reason: `clauseHash mismatch (${shield.clauseHash} vs ${expectedClauseHash})` };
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
  const message = {
    poolId,
    newState: 2,
    clauseHash: shield.clauseHash,
    evidenceHash,
    hcsSequence: nextHcsSeq,
    nonce: shield.nonce,
    deadline
  };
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
  const rcpt = await sepPub.waitForTransactionReceipt({ hash: txHash, pollingInterval: 6_000 });
  if (rcpt.status !== "success") throw new Error(`updatePoolRiskWithQuorum reverted (tx=${txHash})`);
  return { skipped: false, txHash, gasUsed: rcpt.gasUsed.toString() };
}

async function readHederaWithRetry(fn, label = "hedera-read", attempts = 3) {
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      if (i < attempts) {
        console.warn(`${label} transient error (attempt ${i}/${attempts}):`, String(e?.message || e).slice(0, 120));
        await new Promise((r) => setTimeout(r, 1500 * i));
      }
    }
  }
  throw lastErr;
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const hedDep = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments/hedera-testnet.json"), "utf8"));
  const sepDep = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments/sepolia-v4.json"), "utf8"));
  const p3 = hedDep.liveProofs.policy3_flagship_ampleforth_live;

  // Load canonical Policy #3 clause text from DEFAULT_PRESET_CLAUSES and assert exact on-chain clauseHash match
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

  const hedPub = createPublicClient({
    chain: HEDERA_TESTNET_CHAIN,
    transport: http("https://testnet.hashio.io/api", { retryCount: 2, retryDelay: 350, timeout: 8_000 })
  });
  const sepRpcList = [];
  if (process.env.SEPOLIA_RPC_URL && /^https:\/\//i.test(process.env.SEPOLIA_RPC_URL)) {
    sepRpcList.push(http(process.env.SEPOLIA_RPC_URL, { retryCount: 1, timeout: 10_000 }));
  }
  sepRpcList.push(
    http("https://ethereum-sepolia-rpc.publicnode.com", { retryCount: 2, timeout: 10_000 }),
    http("https://sepolia.gateway.tenderly.co", { retryCount: 2, timeout: 10_000 })
  );
  const sepTransport = fallback(sepRpcList);
  const sepPub = createPublicClient({
    chain: sepolia,
    batch: { multicall: { batchSize: 4096, wait: 16 } },
    transport: sepTransport
  });

  const onchainPol = await hedPub.readContract({
    address: hedDep.policyVault.evmAddress,
    abi: POLICY_VAULT_V2_ABI,
    functionName: "getPolicy",
    args: [3n]
  });
  const polStatus = Number(onchainPol.status);

  let snap = null;
  if (dryRun || polStatus === 1) {
    const maxSnapPolls = dryRun ? 1 : 64; // Up to ~26 min waiting for Snapshot scores_state="final" (bounded by expiry - 120s)
    for (let attempt = 1; attempt <= maxSnapPolls; attempt++) {
      console.log(`Fetching live Snapshot GraphQL proposal (attempt ${attempt}/${maxSnapPolls}):`, FLAGSHIP_AMPLEFORTH_PROPOSAL_ID);
      try {
        snap = await fetchSnapshotProposal(FLAGSHIP_AMPLEFORTH_PROPOSAL_ID);
        const snapEndIso = snap.proposal?.end ? new Date(Number(snap.proposal.end) * 1000).toISOString() : "unknown";
        console.log(
          "Snapshot state:",
          snap.proposal.state,
          "| scores_state:",
          snap.proposal.scores_state || "unknown",
          "| votes:",
          snap.proposal.votes,
          "| scores_total:",
          snap.proposal.scores_total,
          "| end:",
          snapEndIso
        );
        if (dryRun) break;
        const stLow = String(snap?.proposal?.state || "").toLowerCase();
        const scLow = String(snap?.proposal?.scores_state || "").toLowerCase();
        const hasScores = Number(snap?.proposal?.scores_total || 0) > 0;
        const isFinalized = stLow === "closed" && (!scLow || scLow === "final") && hasScores;
        if (isFinalized) break;
      } catch (snapErr) {
        if (dryRun) throw snapErr;
        console.warn(`Snapshot GraphQL transient error on poll #${attempt} (retrying in 25s):`, String(snapErr?.message || snapErr).slice(0, 140));
      }
      const nowLoop = Math.floor(Date.now() / 1000);
      if (nowLoop >= Number(onchainPol.expiry) - 120) {
        console.warn("Approaching Policy #3 expiry; stopping Snapshot finalization poll.");
        break;
      }
      if (attempt < maxSnapPolls) {
        console.log("Waiting 25s for Snapshot proposal state='closed' & scores_state='final'...");
        await new Promise((r) => setTimeout(r, 25_000));
      }
    }
  }

  if (dryRun) {
    const [sched, shield] = await Promise.all([
      fetchScheduleStatus(p3.payoutSchedule.scheduleId),
      sepPub.readContract({
        address: sepDep.clauseCoverHook.address,
        abi: CLAUSECOVER_HOOK_ABI,
        functionName: "getPoolShield",
        args: [sepDep.v4Pool.poolId]
      })
    ]);
    console.log("DRY-RUN PASS:");
    console.log("  - On-chain Policy #3 status:", polStatus, "(1=ACTIVE, 2=PAID_OUT, 3=EXPIRED_REFUNDED)");
    console.log("  - On-chain Policy #3 clauseHash match:", onchainPol.clauseHash.toLowerCase() === clauseHash.toLowerCase());
    console.log("  - Sepolia v4 getPoolShield clauseHash match:", String(shield.clauseHash).toLowerCase() === clauseHash.toLowerCase());
    console.log("  - Sepolia v4 nonce / lastHcsSequence:", Number(shield.nonce), "/", Number(shield.lastHcsSequence));
    console.log("  - Schedule 0.0.11743019 executed_timestamp:", sched?.executed_timestamp || "pending");
    console.log("  - Ready to execute live right after Sun Dec 6 2026 15:58:48 UTC.");
    return;
  }

  const labKeys = [
    normalizePrivateKey(process.env.LAB_A_PRIVATE_KEY),
    normalizePrivateKey(process.env.LAB_B_PRIVATE_KEY),
    normalizePrivateKey(process.env.LAB_C_PRIVATE_KEY)
  ];

  let paidOut = polStatus === 2;
  let relayEvidenceHash = keccak256(encodePacked(["string", "bytes32"], ["policy3-settled-", clauseHash]));
  let relayHcsSeq = 18;
  let relaySignerKeys = [labKeys[0], labKeys[2]];

  if (polStatus === 3) {
    console.log("Policy #3 is ALREADY EXPIRED_REFUNDED (status=3); aborting settlement cleanly without publishing false HCS messages.");
    return;
  } else if (polStatus !== 1 && polStatus !== 2) {
    console.error(`Policy #3 has unexpected on-chain status=${polStatus}; aborting.`);
    process.exitCode = 2;
    return;
  }

  if (paidOut) {
    console.log("Policy #3 is ALREADY PAID_OUT on Hedera PolicyVaultV2; skipping Hedera settlement and syncing Sepolia v4 + ENSv2...");
    const latestHcs = await fetchHcsMessages(hedDep.hcsTopic.topicId, 5).catch(() => []);
    if (latestHcs[0]?.sequenceNumber) relayHcsSeq = Number(latestHcs[0].sequenceNumber);
  } else {
    const nowSec = Math.floor(Date.now() / 1000);
    if (nowSec >= Number(onchainPol.expiry)) {
      console.error(`Policy #3 payout schedule expiry elapsed (now=${nowSec} >= expiry=${onchainPol.expiry}); skipping settlement.`);
      process.exitCode = 2;
      return;
    }
    if (String(snap?.proposal?.state || "").toLowerCase() !== "closed") {
      console.error("Proposal is still OPEN (not yet closed). Re-run after 2026-12-06T15:58:50Z.");
      process.exitCode = 2;
      return;
    }
    const scoresState = String(snap?.proposal?.scores_state || "").toLowerCase();
    if (scoresState && scoresState !== "final") {
      console.error(`Snapshot proposal closed but scores_state="${scoresState}" (waiting for "final"). Re-run in 30s.`);
      process.exitCode = 2;
      return;
    }
    if (!(Number(snap?.proposal?.scores_total || 0) > 0)) {
      console.error("Snapshot proposal closed but scores_total not yet indexed (>0). Re-run in 30s.");
      process.exitCode = 2;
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
      console.error("Quorum not met; leaving Policy #3 untouched (exiting non-zero for retry).");
      process.exitCode = 2;
      return;
    }

    // Keep ALL approving labs (up to 3) so a transient RPC error on Lab 0/1 fails over to Lab 2!
    const allApprovingLabs = evaluation.labs.filter((l) => l.willSignSchedule);
    relayEvidenceHash = allApprovingLabs[0].evidenceHash;
    relaySignerKeys = allApprovingLabs.slice(0, 2).map((sl) => labKeys[sl.index]);

    const hClient = createHederaClient(process.env.DEPLOYER_HEDERA_ACCOUNT_ID, normalizePrivateKey(process.env.DEPLOYER_PRIVATE_KEY));
    try {
      // Idempotent HCS log: reuse an existing Policy #3 live settlement sequence if a retry already logged it
      const recentHcs = await fetchHcsMessages(hedDep.hcsTopic.topicId, 5).catch(() => []);
      const existingP3Hcs = recentHcs.find(
        (m) => m.payload?.type === "FLAGSHIP_POLICY3_LIVE_SETTLEMENT" && Number(m.payload?.policyId) === 3
      );
      let hcsSeq;
      if (existingP3Hcs?.sequenceNumber) {
        hcsSeq = Number(existingP3Hcs.sequenceNumber);
        console.log("Reusing existing HCS settlement sequence:", hcsSeq);
      } else {
        const hcs = await publishHcsMessage(hClient, hedDep.hcsTopic.topicId, {
          type: "FLAGSHIP_POLICY3_LIVE_SETTLEMENT",
          policyId: 3,
          proposalId: FLAGSHIP_AMPLEFORTH_PROPOSAL_ID,
          clauseHash,
          outcome: evaluation.consensusOutcome,
          quorum: `${evaluation.quorumAchieved}/3`,
          panel: evaluation.labs.map((l) => `${l.lab}/${l.model}=${l.finalDecision}`).join(" | ")
        });
        hcsSeq = Number(hcs.sequenceNumber);
        console.log("Published HCS settlement log:", hcs);
      }
      relayHcsSeq = hcsSeq;

      // Phase 1: Record lab attestations with failover across all approving labs until >= 2 recorded
      const attestedLabs = [];
      for (const sl of allApprovingLabs) {
        const curPol = await readHederaWithRetry(
          () =>
            hedPub.readContract({
              address: hedDep.policyVault.evmAddress,
              abi: POLICY_VAULT_V2_ABI,
              functionName: "getPolicy",
              args: [3n]
            }),
          `getPolicy(3) before ${sl.name}`
        );
        if (Number(curPol.status) === 2) {
          paidOut = true;
          break;
        }
        if (Number(curPol.triggerAttestations) >= 2) {
          console.log("2+ lab attestations already recorded on-chain; proceeding directly to ScheduleSign.");
          break;
        }
        const labAcct = privateKeyToAccount(labKeys[sl.index]);
        try {
          const existingAtt = await readHederaWithRetry(
            () =>
              hedPub.readContract({
                address: hedDep.policyVault.evmAddress,
                abi: POLICY_VAULT_V2_ABI,
                functionName: "getAttestation",
                args: [3n, labAcct.address]
              }),
            `getAttestation(${sl.name})`
          );
          if (existingAtt?.submitted && existingAtt?.triggered) {
            console.log(`Lab ${sl.name} already attested TRIGGERED on-chain; skipping duplicate tx.`);
            attestedLabs.push(sl);
            continue;
          }
          const wLab = createWalletClient({
            account: labAcct,
            chain: HEDERA_TESTNET_CHAIN,
            transport: http("https://testnet.hashio.io/api", { retryCount: 2, retryDelay: 350, timeout: 12_000 })
          });
          const attTx = await wLab.writeContract({
            address: hedDep.policyVault.evmAddress,
            abi: POLICY_VAULT_V2_ABI,
            functionName: "recordLabAttestation",
            args: [3n, true, sl.evidenceHash, BigInt(hcsSeq)],
            gas: 350_000n
          });
          const attRcpt = await hedPub.waitForTransactionReceipt({ hash: attTx });
          if (attRcpt.status !== "success") {
            throw new Error(`recordLabAttestation reverted for ${sl.name} (tx=${attTx})`);
          }
          console.log(`Recorded lab attestation (${sl.name}):`, attTx);
          attestedLabs.push(sl);
        } catch (attErr) {
          console.warn(`Lab attestation error for ${sl.name} (will fail over if 3rd lab available):`, attErr.message);
        }
      }

      // CRITICAL C1 GUARD: Re-read Policy #3 on-chain BEFORE Phase 2 ScheduleSign!
      // If Hashio transiently failed in Phase 1 and triggerAttestations < 2, NEVER submit native ScheduleSign
      // (which would trigger PolicyVaultV2.executePayout -> QuorumNotRecorded() and permanently brick 0.0.11743019!).
      if (!paidOut) {
        const postAttPol = await readHederaWithRetry(
          () =>
            hedPub.readContract({
              address: hedDep.policyVault.evmAddress,
              abi: POLICY_VAULT_V2_ABI,
              functionName: "getPolicy",
              args: [3n]
            }),
          "postAttPol getPolicy(3)"
        );
        const postStatus = Number(postAttPol.status);
        const postCount = Number(postAttPol.triggerAttestations);
        if (postStatus === 2) {
          paidOut = true;
        } else if (postCount < 2) {
          console.error(
            `ABORTING Phase 2 ScheduleSign to protect schedule 0.0.11743019: on-chain triggerAttestations=${postCount} (< 2 required). Retry script cleanly.`
          );
          process.exitCode = 2;
          return;
        }
      }

      // Phase 2: Submit native Hedera ScheduleSign calls with failover until 2 signatures land or schedule executes
      if (!paidOut) {
        let signCount = 0;
        for (const sl of allApprovingLabs) {
          if (signCount >= 2) break;
          try {
            const signRes = await submitLabScheduleSign(hClient, p3.payoutSchedule.scheduleId, labKeys[sl.index]);
            console.log(`Submitted native ScheduleSign (${sl.name}):`, signRes);
            signCount += 1;
          } catch (signErr) {
            const msg = String(signErr?.message || signErr);
            if (/NO_NEW_VALID_SIGNATURES|SCHEDULE_ALREADY_EXECUTED/i.test(msg)) {
              console.log(`ScheduleSign (${sl.name}) already recorded/executed (${msg.slice(0, 80)}); continuing.`);
              signCount += 1;
              if (/SCHEDULE_ALREADY_EXECUTED/i.test(msg)) break;
            } else {
              console.warn(`ScheduleSign warning for ${sl.name} (failing over):`, msg.slice(0, 120));
            }
          }
        }
      }

      // Poll Hedera PolicyVaultV2 & Mirror Node until status == PAID_OUT (2)
      for (let i = 0; i < 8; i++) {
        await new Promise((r) => setTimeout(r, 3000));
        try {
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
        } catch (pollErr) {
          console.warn(`Poll #${i + 1} transient RPC error (continuing):`, String(pollErr?.message || pollErr).slice(0, 120));
        }
      }
      if (!paidOut) {
        console.error("Policy #3 did NOT reach PAID_OUT within poll window; exiting non-zero for retry.");
        process.exitCode = 2;
      }
    } finally {
      hClient.close();
    }
  }

  if (paidOut) {
    console.log("Policy #3 PAID_OUT confirmed on Hedera PolicyVaultV2!");
    const depAcct = privateKeyToAccount(normalizePrivateKey(process.env.DEPLOYER_PRIVATE_KEY));
    const sepWal = createWalletClient({ account: depAcct, chain: sepolia, transport: sepTransport });

    // 1. Relay live 2-of-3 EIP-712 TRIGGERED (1.50%) surge to Sepolia Uniswap v4 ClauseCoverHook (transitions CALM/ELEVATED -> TRIGGERED)
    let nextSepNonce = null;
    try {
      const preNonce = await sepPub.getTransactionCount({ address: depAcct.address, blockTag: "pending" });
      const relay = await relayV4TriggeredQuorum({
        sepDep,
        sepPub,
        sepWal,
        evidenceHash: relayEvidenceHash,
        hcsSequence: relayHcsSeq,
        signerKeys: relaySignerKeys,
        expectedClauseHash: clauseHash
      });
      if (!relay.skipped) nextSepNonce = preNonce + 1;
      console.log("Relayed Sepolia Uniswap v4 TRIGGERED surge:", relay);
    } catch (e) {
      console.warn("Sepolia v4 surge relay warning:", e.message);
      process.exitCode = 2;
    }

    // 2. Idempotently update policy-3.clausecover.eth policy.status -> PAID_OUT on Sepolia ENSv2
    try {
      const curEns = await resolveSepoliaEnsv2Name("policy-3.clausecover.eth", ["policy.status"], sepPub, {
        skipDeepVerification: true
      }).catch(() => null);
      if (curEns?.records?.["policy.status"] === "PAID_OUT") {
        console.log("policy-3.clausecover.eth policy.status is ALREADY PAID_OUT; skipping duplicate setText.");
      } else {
        const freshNonce = await sepPub.getTransactionCount({ address: depAcct.address, blockTag: "pending" });
        const txNonce = nextSepNonce !== null ? Math.max(freshNonce, nextSepNonce) : freshNonce;
        const tx = await sepWal.writeContract({
          address: SEPOLIA_ENSV2_CONTRACTS.permissionedResolver,
          abi: RESOLVER_SET_TEXT_ABI,
          functionName: "setText",
          args: [dnsEncode("policy-3.clausecover.eth"), "policy.status", "PAID_OUT"],
          nonce: txNonce
        });
        const rcpt = await sepPub.waitForTransactionReceipt({ hash: tx, pollingInterval: 6_000 });
        if (rcpt.status !== "success") throw new Error(`setText reverted (tx=${tx})`);
        console.log("Updated policy-3.clausecover.eth policy.status = PAID_OUT:", tx);
      }
    } catch (e) {
      console.warn("ENSv2 policy-3 status update warning:", e.message);
      process.exitCode = 2;
    }
  }
}

main().catch((err) => {
  console.error("Policy #3 settlement error:", err);
  process.exit(1);
});
