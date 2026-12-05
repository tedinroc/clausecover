import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import dotenv from "dotenv";
import { parseEther, formatEther, createPublicClient, createWalletClient, http, keccak256 } from "viem";
import { sepolia } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";

import {
  computeClauseHash,
  fetchSnapshotProposal,
  fetchLiveWeekendEvents,
  fetchSaucerSwapV2Telemetry,
  DEFAULT_PRESET_CLAUSES,
  FLAGSHIP_AMPLEFORTH_PROPOSAL_ID
} from "../core/index.mjs";
import {
  createHederaClient,
  createHederaEvmClients,
  createNestedTriggerAccount,
  createPreSignedPayoutSchedule,
  submitLabScheduleSign,
  publishHcsMessage,
  fetchHcsMessages,
  fetchScheduleStatus,
  POLICY_VAULT_ABI,
  HASHSCAN_BASE,
  hbarToTinybars,
  tinybarsToHbarStr
} from "../hedera/index.mjs";
import { runUnderwriterRfq, UNDERWRITER_DESKS } from "../agents/underwriters.mjs";
import { evaluateClaimTribunal, TRIBUNAL_LABS } from "../agents/tribunal.mjs";
import {
  createEnsClients,
  resolveEnsPolicyRoot,
  resolveClauseCoverAgentDirectory,
  buildCanonicalEnsRecords
} from "../ens/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");
dotenv.config({ path: path.join(ROOT, ".env") });

const PORT = Number(process.env.PORT || 4030);
const app = express();
app.use(express.json({ limit: "256kb" }));
app.use(express.static(path.join(ROOT, "packages/app/public")));

// Load live deployment manifests dynamically
function loadJsonSafe(relPath) {
  const full = path.join(ROOT, relPath);
  if (!fs.existsSync(full)) return null;
  try {
    return JSON.parse(fs.readFileSync(full, "utf8"));
  } catch {
    return null;
  }
}

function loadHookAbi() {
  const art = loadJsonSafe("contracts/out/ClauseCoverHook.sol/ClauseCoverHook.json");
  return art?.abi || [];
}

// Track newly bound interactive session policies in memory + disk ledger
const SESSION_POLICIES_PATH = path.join(ROOT, "deployments/session-policies.json");
function readSessionPolicies() {
  if (!fs.existsSync(SESSION_POLICIES_PATH)) return [];
  try {
    return JSON.parse(fs.readFileSync(SESSION_POLICIES_PATH, "utf8"));
  } catch {
    return [];
  }
}
function saveSessionPolicy(entry) {
  const list = readSessionPolicies();
  const idx = list.findIndex((x) => x.policyId === entry.policyId);
  if (idx >= 0) list[idx] = { ...list[idx], ...entry };
  else list.unshift(entry);
  fs.mkdirSync(path.dirname(SESSION_POLICIES_PATH), { recursive: true });
  fs.writeFileSync(SESSION_POLICIES_PATH, JSON.stringify(list, null, 2));
}

// Simple rate guard for public testnet-sponsored on-chain writes (prevents abuse while letting judges test freely)
let recentOnchainWrites = [];
function allowOnchainWrite() {
  const now = Date.now();
  recentOnchainWrites = recentOnchainWrites.filter((t) => now - t < 3600_000);
  if (recentOnchainWrites.length >= 25) return false;
  recentOnchainWrites.push(now);
  return true;
}

// ==================== API: STATUS & DEPLOYMENTS ====================
app.get("/api/status", async (_req, res) => {
  try {
    const hederaDep = loadJsonSafe("deployments/hedera-testnet.json");
    const sepoliaDep = loadJsonSafe("deployments/sepolia-v4.json");
    const sepoliaEnsDep = loadJsonSafe("deployments/sepolia-ens.json");
    const mainnetEnsDep = loadJsonSafe("deployments/mainnet-ens.json");

    let vaultSummary = null;
    if (hederaDep?.policyVault?.evmAddress && process.env.DEPLOYER_PRIVATE_KEY) {
      try {
        const { publicClient } = createHederaEvmClients(process.env.DEPLOYER_PRIVATE_KEY);
        const [nextId, fees, uwStats] = await Promise.all([
          publicClient.readContract({
            address: hederaDep.policyVault.evmAddress,
            abi: POLICY_VAULT_ABI,
            functionName: "nextPolicyId"
          }),
          publicClient.readContract({
            address: hederaDep.policyVault.evmAddress,
            abi: POLICY_VAULT_ABI,
            functionName: "protocolFeesAccrued"
          }),
          publicClient.readContract({
            address: hederaDep.policyVault.evmAddress,
            abi: POLICY_VAULT_ABI,
            functionName: "getUnderwriterStats",
            args: [hederaDep.actors.underwriter.evmAddress]
          })
        ]);
        vaultSummary = {
          totalPolicies: Number(nextId) - 1,
          protocolFeesHbar: tinybarsToHbarStr(fees),
          underwriterStats: {
            policiesBound: Number(uwStats.policiesBound),
            totalCollateralLockedHbar: tinybarsToHbarStr(uwStats.totalCollateralLocked),
            totalPremiumsEarnedHbar: tinybarsToHbarStr(uwStats.totalPremiumsEarned),
            totalPayoutsMadeHbar: tinybarsToHbarStr(uwStats.totalPayoutsMade),
            activeExposureHbar: tinybarsToHbarStr(uwStats.activeExposure)
          }
        };
      } catch (e) {
        vaultSummary = { error: e.message };
      }
    }

    let hookSummary = null;
    if (sepoliaDep?.clauseCoverHook?.address && sepoliaDep?.v4Pool?.poolId) {
      try {
        const sepClient = createPublicClient({ chain: sepolia, transport: http("https://ethereum-sepolia-rpc.publicnode.com") });
        const hookAbi = loadHookAbi();
        const [activeFee, shield] = await Promise.all([
          sepClient.readContract({
            address: sepoliaDep.clauseCoverHook.address,
            abi: hookAbi,
            functionName: "getActiveFee",
            args: [sepoliaDep.v4Pool.poolId]
          }),
          sepClient.readContract({
            address: sepoliaDep.clauseCoverHook.address,
            abi: hookAbi,
            functionName: "getPoolShield",
            args: [sepoliaDep.v4Pool.poolId]
          })
        ]);
        const states = ["CALM", "ELEVATED", "TRIGGERED"];
          hookSummary = {
            address: sepoliaDep.clauseCoverHook.address,
            routerAddress: sepoliaDep.router?.address || null,
            pairLabel: sepoliaDep.v4Pool.pairLabel || "ccUSD / ccETH",
            poolId: sepoliaDep.v4Pool.poolId,
            activeFeePips: Number(activeFee),
            activeFeePct: (Number(activeFee) / 10000).toFixed(2) + "%",
            state: states[Number(shield.state)] || "CALM",
            clauseHash: shield.clauseHash,
            ensPolicyName: shield.ensPolicyName,
            lastHcsSequence: Number(shield.lastHcsSequence),
            nonce: Number(shield.nonce),
            swapsGuarded: Number(shield.swapsGuarded),
            surgeSwapsProtected: Number(shield.surgeSwapsProtected),
            etherscanUrl: sepoliaDep.clauseCoverHook.etherscanUrl,
            etherscanSurgeTxUrl: sepoliaDep.v4Pool.etherscanSurgeTxUrl,
            liveSwaps: sepoliaDep.v4Pool.liveSwaps || null
          };
      } catch (e) {
        hookSummary = { error: e.message };
      }
    }

    res.json({
      ok: true,
      protocol: "ClauseCover",
      version: "1.0.0",
      presets: DEFAULT_PRESET_CLAUSES,
      underwriters: UNDERWRITER_DESKS,
      tribunalLabs: TRIBUNAL_LABS,
      hedera: hederaDep,
      sepoliaV4: sepoliaDep,
      sepoliaEns: sepoliaEnsDep,
      mainnetEns: mainnetEnsDep,
      vaultLive: vaultSummary,
      hookLive: hookSummary,
      sessionPolicies: readSessionPolicies()
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ==================== API: LIVE WEEKEND SNAPSHOT EVENTS & SAUCERSWAP V2 ====================
app.get("/api/events/live", async (_req, res) => {
  try {
    const [flagship, weekendProposals, saucerSwapV2] = await Promise.all([
      fetchSnapshotProposal(FLAGSHIP_AMPLEFORTH_PROPOSAL_ID).catch(() => null),
      fetchLiveWeekendEvents(),
      fetchSaucerSwapV2Telemetry().catch(() => null)
    ]);
    res.json({ ok: true, flagship, weekendProposals, saucerSwapV2 });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ==================== API: LIVE 3-LAB UNDERWRITER RFQ ====================
app.post("/api/rfq", async (req, res) => {
  try {
    const { clauseText, payoutHbar = 1.0, durationSec = 86400, allowedDomains = [], snapshotProposalId } = req.body || {};
    if (!clauseText || String(clauseText).trim().length < 15) {
      return res.status(400).json({ ok: false, error: "Please enter a plain-English risk clause (>= 15 characters)." });
    }
    const safePayout = Math.min(5.0, Math.max(0.1, Number(payoutHbar) || 1.0));
    const safeDuration = Math.min(7 * 86400, Math.max(60, Number(durationSec) || 86400));

    const telemetryChunks = [];
    if (snapshotProposalId) {
      try {
        const snap = await fetchSnapshotProposal(snapshotProposalId);
        telemetryChunks.push(snap.canonicalText);
      } catch {}
    }
    try {
      const ss = await fetchSaucerSwapV2Telemetry();
      if (ss?.canonicalSummary) telemetryChunks.push(ss.canonicalSummary);
    } catch {}
    const liveContextText = telemetryChunks.join("\n\n");

    const rfq = await runUnderwriterRfq({
      clauseText: String(clauseText).trim(),
      payoutHbar: safePayout,
      durationSec: safeDuration,
      allowedDomains: Array.isArray(allowedDomains) ? allowedDomains : [],
      liveContextText
    });

    const clauseObj = {
      clauseText: String(clauseText).trim(),
      allowedDomains: Array.isArray(allowedDomains) ? allowedDomains : [],
      payoutHbar: safePayout,
      durationSec: safeDuration
    };
    const clauseHash = computeClauseHash(clauseObj);

    res.json({
      ok: true,
      clauseHash,
      clauseObj,
      rfq
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ==================== API: BIND POLICY LIVE ON HEDERA TESTNET ====================
app.post("/api/policies/bind", async (req, res) => {
  try {
    if (!allowOnchainWrite()) {
      return res.status(429).json({ ok: false, error: "Testnet sponsor hourly write budget reached. Please retry shortly." });
    }
    const hederaDep = loadJsonSafe("deployments/hedera-testnet.json");
    if (!hederaDep?.policyVault?.evmAddress) {
      return res.status(503).json({ ok: false, error: "PolicyVault not yet deployed" });
    }

    const {
      clauseText,
      ensPolicyName = "custom.clausecover.eth",
      allowedDomains = ["hub.snapshot.org", "defillama.com"],
      payoutHbar = 0.25,
      premiumHbar = 0.03,
      durationSec = 300,
      winningDesk = "quant"
    } = req.body || {};

    // Cap testnet sponsor outlay per judge click so faucet funds stay abundant
    const cappedPayout = Math.min(0.5, Math.max(0.1, Number(payoutHbar) || 0.25));
    const cappedPremium = Math.min(cappedPayout * 0.45, Math.max(0.01, Number(premiumHbar) || 0.03));
    const safeDuration = Math.min(7 * 86400, Math.max(60, Number(durationSec) || 300));

    const clauseHash = computeClauseHash({ clauseText: String(clauseText).trim(), allowedDomains, ensPolicyName });
    const hClient = createHederaClient(process.env.DEPLOYER_HEDERA_ACCOUNT_ID, process.env.DEPLOYER_PRIVATE_KEY);
    const { publicClient, walletClient } = createHederaEvmClients(process.env.DEPLOYER_PRIVATE_KEY);

    const uwKey = process.env.UNDERWRITER_PRIVATE_KEY;
    const labKeys = [process.env.LAB_A_PRIVATE_KEY, process.env.LAB_B_PRIVATE_KEY, process.env.LAB_C_PRIVATE_KEY];
    const uwAddr = privateKeyToAccount(uwKey).address;
    const buyerAddr = privateKeyToAccount(process.env.BUYER_PRIVATE_KEY).address;

    // 1. Provision dedicated nested 2-of-2 [UW, 2-of-3 Labs] triggerAccount on Hedera!
    const trig = await createNestedTriggerAccount(
      hClient,
      uwKey,
      labKeys,
      0.8,
      `ClauseCover Live Policy (${winningDesk})`
    );

    const nextIdBefore = await publicClient.readContract({
      address: hederaDep.policyVault.evmAddress,
      abi: POLICY_VAULT_ABI,
      functionName: "nextPolicyId"
    });
    const policyId = Number(nextIdBefore);
    const expirySec = Math.floor(Date.now() / 1000) + safeDuration;

    // 2. Bind policy on PolicyVault.sol (Hedera EVM tinybars in args, weibars in JSON-RPC msg.value!)
    const payoutTiny = hbarToTinybars(cappedPayout);
    const premiumTiny = hbarToTinybars(cappedPremium);
    const totalWeibars = parseEther((cappedPayout + cappedPremium).toFixed(4));
    const bindTx = await walletClient.writeContract({
      address: hederaDep.policyVault.evmAddress,
      abi: POLICY_VAULT_ABI,
      functionName: "bindPolicy",
      args: [
        clauseHash,
        ensPolicyName,
        buyerAddr,
        uwAddr,
        trig.evmAddress,
        payoutTiny,
        premiumTiny,
        BigInt(expirySec),
        true
      ],
      value: totalWeibars,
      gas: 1_800_000n
    });
    const bindRcpt = await publicClient.waitForTransactionReceipt({ hash: bindTx });
    if (bindRcpt.status !== "success") throw new Error("bindPolicy transaction reverted on Hedera Testnet");

    const onchainPolicy = await publicClient.readContract({
      address: hederaDep.policyVault.evmAddress,
      abi: POLICY_VAULT_ABI,
      functionName: "getPolicy",
      args: [BigInt(policyId)]
    });

    // 3. Underwriter pre-signs ScheduleCreate(PolicyVault.executePayout(policyId))
    const sched = await createPreSignedPayoutSchedule(hClient, {
      contractIdStr: hederaDep.policyVault.contractId,
      policyId,
      triggerAccountIdStr: trig.accountId,
      underwriterKeyHex: uwKey,
      expirySec
    });

    // 4. Publish immutable binding proof to HCS
    const hcs = await publishHcsMessage(hClient, hederaDep.hcsTopic.topicId, {
      type: "POLICY_BOUND",
      policyId,
      ensPolicyName,
      clauseHash,
      winningDesk,
      payoutHbar: cappedPayout,
      premiumHbar: cappedPremium,
      expiryIso: new Date(expirySec * 1000).toISOString(),
      triggerAccountId: trig.accountId,
      payoutScheduleId: sched.scheduleId,
      hip1215ScheduleAddress: onchainPolicy.expiryScheduleAddress
    });

    hClient.close();

    const record = {
      policyId,
      clauseText: String(clauseText).trim(),
      clauseHash,
      ensPolicyName,
      allowedDomains,
      winningDesk,
      payoutHbar: cappedPayout,
      premiumHbar: cappedPremium,
      expirySec,
      expiryIso: new Date(expirySec * 1000).toISOString(),
      bindTx,
      hashscanBindUrl: `${HASHSCAN_BASE}/transaction/${bindTx}`,
      triggerAccount: trig,
      payoutSchedule: sched,
      hip1215ScheduleAddress: onchainPolicy.expiryScheduleAddress,
      hcsSequence: hcs.sequenceNumber,
      status: "ACTIVE"
    };
    saveSessionPolicy(record);
    res.json({ ok: true, policy: record });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ==================== API: LIVE 3-LAB ADVERSARIAL CLAIMS TRIBUNAL ====================
app.post("/api/tribunal/evaluate", async (req, res) => {
  try {
    const {
      policyId = 3,
      clauseText,
      allowedDomains = ["hub.snapshot.org", "defillama.com", "status.circle.com"],
      sourceUrl = "https://hub.snapshot.org/graphql",
      rawSourceText,
      executeOnChain = false
    } = req.body || {};

    if (!clauseText || !rawSourceText) {
      return res.status(400).json({ ok: false, error: "clauseText and rawSourceText are required" });
    }

    const clauseHash = computeClauseHash({ clauseText: String(clauseText).trim(), allowedDomains });
    const evaluation = await evaluateClaimTribunal({
      policyId,
      clauseText: String(clauseText).trim(),
      clauseHash,
      allowedDomains,
      sourceUrl,
      rawSourceText: String(rawSourceText)
    });

    // Optionally publish tribunal verdict to Hedera HCS & execute real 2-of-3 ScheduleSign if quorum met!
    let onchainSettlement = null;
    const hederaDep = loadJsonSafe("deployments/hedera-testnet.json");
    if (hederaDep?.hcsTopic?.topicId && allowOnchainWrite()) {
      const hClient = createHederaClient(process.env.DEPLOYER_HEDERA_ACCOUNT_ID, process.env.DEPLOYER_PRIVATE_KEY);
      const hcsLog = await publishHcsMessage(hClient, hederaDep.hcsTopic.topicId, {
        type: "TRIBUNAL_EVALUATION",
        policyId,
        consensusOutcome: evaluation.consensusOutcome,
        quorumAchieved: evaluation.quorumAchieved,
        sourceUrl,
        labs: evaluation.labs.map((l) => ({
          lab: `${l.lab}/${l.model}`,
          verdict: l.finalDecision,
          quoteVerified: l.quoteVerified,
          injectionDetected: l.injectionDetected,
          evidenceHash: l.evidenceHash
        }))
      });
      onchainSettlement = { hcsLog };

      // If executeOnChain is requested AND quorumMet AND we have a pending session policy schedule -> REAL ScheduleSign!
      const sessionPol = readSessionPolicies().find((p) => Number(p.policyId) === Number(policyId));
      if (executeOnChain && evaluation.quorumMet && sessionPol?.payoutSchedule?.scheduleId && sessionPol.status === "ACTIVE") {
        const labKeys = [process.env.LAB_A_PRIVATE_KEY, process.env.LAB_B_PRIVATE_KEY, process.env.LAB_C_PRIVATE_KEY];
        const { publicClient } = createHederaEvmClients(process.env.DEPLOYER_PRIVATE_KEY);
        const signingLabs = evaluation.labs.filter((l) => l.willSignSchedule).slice(0, 2);
        const signReceipts = [];

        for (const sl of signingLabs) {
          const labKey = labKeys[sl.index];
          const labWallet = createHederaEvmClients(labKey).walletClient;
          const attTx = await labWallet.writeContract({
            address: hederaDep.policyVault.evmAddress,
            abi: POLICY_VAULT_ABI,
            functionName: "recordLabAttestation",
            args: [BigInt(policyId), true, sl.evidenceHash, BigInt(hcsLog.sequenceNumber)],
            gas: 350_000n
          });
          await publicClient.waitForTransactionReceipt({ hash: attTx });
          const schedSign = await submitLabScheduleSign(hClient, sessionPol.payoutSchedule.scheduleId, labKey);
          signReceipts.push({ lab: sl.lab, model: sl.model, attestationTx: attTx, scheduleSign: schedSign });
        }

        const schedMirror = await fetchScheduleStatus(sessionPol.payoutSchedule.scheduleId);
        saveSessionPolicy({ ...sessionPol, status: "PAID_OUT", settledAt: new Date().toISOString() });
        onchainSettlement.executedPayout = true;
        onchainSettlement.signReceipts = signReceipts;
        onchainSettlement.scheduleMirror = schedMirror;
      }

      hClient.close();
    }

    res.json({ ok: true, evaluation, onchainSettlement });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ==================== API: LIVE UNISWAP v4 SEPOLIA FEE SURGE ====================
app.post("/api/v4/surge", async (req, res) => {
  try {
    if (!allowOnchainWrite()) {
      return res.status(429).json({ ok: false, error: "Rate limit reached." });
    }
    const sepoliaDep = loadJsonSafe("deployments/sepolia-v4.json");
    const hederaDep = loadJsonSafe("deployments/hedera-testnet.json");
    if (!sepoliaDep?.clauseCoverHook?.address) {
      return res.status(503).json({ ok: false, error: "Sepolia ClauseCoverHook not deployed yet" });
    }
    const targetState = Number(req.body?.targetState ?? 2); // 0=CALM, 1=ELEVATED, 2=TRIGGERED
    if (![0, 1, 2].includes(targetState)) {
      return res.status(400).json({ ok: false, error: "targetState must be 0, 1, or 2" });
    }

    const hookAddr = sepoliaDep.clauseCoverHook.address;
    const poolId = sepoliaDep.v4Pool.poolId;
    const hookAbi = loadHookAbi();
    const deployer = privateKeyToAccount(
      process.env.DEPLOYER_PRIVATE_KEY.startsWith("0x")
        ? process.env.DEPLOYER_PRIVATE_KEY
        : `0x${process.env.DEPLOYER_PRIVATE_KEY}`
    );
    const labA = privateKeyToAccount(process.env.LAB_A_PRIVATE_KEY);
    const labC = privateKeyToAccount(process.env.LAB_C_PRIVATE_KEY);

    const transport = http("https://ethereum-sepolia-rpc.publicnode.com");
    const publicClient = createPublicClient({ chain: sepolia, transport });
    const walletClient = createWalletClient({ account: deployer, chain: sepolia, transport });

    const shield = await publicClient.readContract({
      address: hookAddr,
      abi: hookAbi,
      functionName: "getPoolShield",
      args: [poolId]
    });

    const deadline = BigInt(Math.floor(Date.now() / 1000) + 1800);
    const evidenceHash = keccak256(
      "0x" + Buffer.from(`clausecover-v4-state-${targetState}-${Date.now()}`).toString("hex")
    );
    const hcsSeq = BigInt(hederaDep?.liveProofs?.policy3_flagship_ampleforth_live?.hcsPreregistrationSeq || 1);

    const domain = { name: "ClauseCoverHook", version: "1", chainId: 11155111, verifyingContract: hookAddr };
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
      newState: targetState,
      clauseHash: shield.clauseHash,
      evidenceHash,
      hcsSequence: hcsSeq,
      nonce: shield.nonce,
      deadline
    };

    const sigA = await labA.signTypedData({ domain, types, primaryType: "ClauseCoverAlert", message });
    const sigC = await labC.signTypedData({ domain, types, primaryType: "ClauseCoverAlert", message });

    const txHash = await walletClient.writeContract({
      address: hookAddr,
      abi: hookAbi,
      functionName: "updatePoolRiskWithQuorum",
      args: [poolId, targetState, shield.clauseHash, evidenceHash, hcsSeq, deadline, [sigA, sigC]]
    });
    await publicClient.waitForTransactionReceipt({ hash: txHash });
    const newFee = await publicClient.readContract({
      address: hookAddr,
      abi: hookAbi,
      functionName: "getActiveFee",
      args: [poolId]
    });

    res.json({
      ok: true,
      txHash,
      etherscanUrl: `https://sepolia.etherscan.io/tx/${txHash}`,
      newState: ["CALM", "ELEVATED", "TRIGGERED"][targetState],
      activeFeePips: Number(newFee),
      activeFeePct: (Number(newFee) / 10000).toFixed(2) + "%",
      signers: [labA.address, labC.address]
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ==================== API: LIVE ENS & HCS EXPLORER ====================
app.post("/api/v4/swap", async (req, res) => {
  try {
    if (!allowOnchainWrite()) return res.status(429).json({ ok: false, error: "Rate limit reached." });
    const sepoliaDep = loadJsonSafe("deployments/sepolia-v4.json");
    if (!sepoliaDep?.router?.address) return res.status(503).json({ ok: false, error: "Sepolia v4 router not deployed" });
    const routerArt = loadJsonSafe("contracts/out/ClauseCoverV4Router.sol/ClauseCoverV4Router.json");
    const hookAbi = loadHookAbi();
    const pk = process.env.DEPLOYER_PRIVATE_KEY;
    const deployer = privateKeyToAccount(pk.startsWith("0x") ? pk : `0x${pk}`);
    const transport = http("https://ethereum-sepolia-rpc.publicnode.com");
    const publicClient = createPublicClient({ chain: sepolia, transport });
    const walletClient = createWalletClient({ account: deployer, chain: sepolia, transport });
    const zeroForOne = req.body?.zeroForOne !== false;
    const swapTx = await walletClient.writeContract({
      address: sepoliaDep.router.address,
      abi: routerArt.abi,
      functionName: "swap",
      args: [
        sepoliaDep.v4Pool.poolKey,
        {
          zeroForOne,
          amountSpecified: -parseEther("2"),
          sqrtPriceLimitX96: zeroForOne ? 4295128740n : 1461446703485210103287273052203988822378723970341n
        }
      ]
    });
    await publicClient.waitForTransactionReceipt({ hash: swapTx });
    const [activeFee, shield] = await Promise.all([
      publicClient.readContract({ address: sepoliaDep.clauseCoverHook.address, abi: hookAbi, functionName: "getActiveFee", args: [sepoliaDep.v4Pool.poolId] }),
      publicClient.readContract({ address: sepoliaDep.clauseCoverHook.address, abi: hookAbi, functionName: "getPoolShield", args: [sepoliaDep.v4Pool.poolId] })
    ]);
    const states = ["CALM", "ELEVATED", "TRIGGERED"];
    res.json({
      ok: true,
      txHash: swapTx,
      etherscanUrl: `https://sepolia.etherscan.io/tx/${swapTx}`,
      state: states[Number(shield.state)] || "CALM",
      appliedFeePips: Number(activeFee),
      appliedFeePct: (Number(activeFee) / 10000).toFixed(2) + "%",
      swapsGuarded: Number(shield.swapsGuarded),
      surgeSwapsProtected: Number(shield.surgeSwapsProtected)
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get("/api/ens/resolve", async (req, res) => {
  try {
    const name = String(req.query.name || process.env.MAINNET_ENS_NAME || "clausecover.eth");
    const network = String(req.query.network || "auto");
    const sharedClients = createEnsClients();
    const [resolved, agentDirectory] = await Promise.all([
      resolveEnsPolicyRoot(name, network, sharedClients),
      name === "clausecover.eth"
        ? resolveClauseCoverAgentDirectory(sharedClients.sepoliaClient).catch(() => [])
        : Promise.resolve([])
    ]);
    const hederaDep = loadJsonSafe("deployments/hedera-testnet.json");
    const sepoliaDep = loadJsonSafe("deployments/sepolia-v4.json");
    const sepoliaEnsDep = loadJsonSafe("deployments/sepolia-ens.json");
    const canonicalRecords = buildCanonicalEnsRecords({
      hederaDeployment: hederaDep,
      sepoliaDeployment: sepoliaDep,
      appUrl: process.env.PUBLIC_APP_URL || `http://localhost:${PORT}`
    });
    res.json({ ok: true, resolved, agentDirectory, sepoliaEnsManifest: sepoliaEnsDep, canonicalRecords });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get("/api/hcs/messages", async (_req, res) => {
  try {
    const hederaDep = loadJsonSafe("deployments/hedera-testnet.json");
    if (!hederaDep?.hcsTopic?.topicId) return res.json({ ok: true, messages: [] });
    const messages = await fetchHcsMessages(hederaDep.hcsTopic.topicId, 20);
    res.json({ ok: true, topicId: hederaDep.hcsTopic.topicId, messages });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`ClauseCover Desk live at http://localhost:${PORT}`);
});
