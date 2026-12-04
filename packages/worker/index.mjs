import { parseEther, createPublicClient, createWalletClient, http, keccak256, parseAbi } from "viem";
import { sepolia } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";

import hederaDep from "../../deployments/hedera-testnet.json" with { type: "json" };
import sepoliaDep from "../../deployments/sepolia-v4.json" with { type: "json" };
import hookArtifact from "../../contracts/out/ClauseCoverHook.sol/ClauseCoverHook.json" with { type: "json" };

import {
  computeClauseHash,
  fetchSnapshotProposal,
  fetchLiveWeekendEvents,
  DEFAULT_PRESET_CLAUSES,
  FLAGSHIP_AMPLEFORTH_PROPOSAL_ID
} from "../core/index.mjs";
import { runUnderwriterRfq, UNDERWRITER_DESKS } from "../agents/underwriters.mjs";
import { evaluateClaimTribunal, TRIBUNAL_LABS } from "../agents/tribunal.mjs";
import { resolveEnsPolicyRoot, buildCanonicalEnsRecords } from "../ens/index.mjs";

const HEDERA_TESTNET_CHAIN = {
  id: 296,
  name: "Hedera Testnet",
  nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 },
  rpcUrls: { default: { http: ["https://testnet.hashio.io/api"] } }
};

const POLICY_VAULT_ABI = parseAbi([
  "function bindPolicy(bytes32 clauseHash, string ensPolicyName, address buyer, address underwriter, address triggerAccount, uint256 payoutAmount, uint256 premiumPaid, uint64 expiry, bool autoScheduleExpiry) payable returns (uint256 policyId)",
  "function nextPolicyId() view returns (uint256)",
  "function protocolFeesAccrued() view returns (uint256)",
  "function getPolicy(uint256 policyId) view returns ((uint256 id, bytes32 clauseHash, string ensPolicyName, address buyer, address underwriter, address triggerAccount, address scheduleExecutor, uint256 payoutAmount, uint256 premiumPaid, uint256 protocolFee, uint64 createdAt, uint64 expiry, uint8 status, address expiryScheduleAddress, uint8 triggerAttestations, uint8 rejectAttestations))",
  "function getUnderwriterStats(address underwriter) view returns ((uint256 policiesBound, uint256 totalCollateralLocked, uint256 totalPremiumsEarned, uint256 totalPayoutsMade, uint256 activeExposure))"
]);

const MIRROR_NODE_BASE = "https://testnet.mirrornode.hedera.com/api/v1";
const HASHSCAN_BASE = "https://hashscan.io/testnet";

function tinybarsToHbarStr(tb) {
  return (Number(BigInt(tb || 0n)) / 1e8).toFixed(4);
}
function hbarToTinybars(h) {
  return BigInt(Math.round(Number(h) * 1e8));
}
function jsonRes(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*"
    }
  });
}

async function fetchHcsMessages(topicId, limit = 20) {
  const r = await fetch(`${MIRROR_NODE_BASE}/topics/${topicId}/messages?limit=${limit}&order=desc`);
  if (!r.ok) return [];
  const j = await r.json();
  return (j.messages || []).map((m) => {
    let parsed = null;
    try {
      const bin = atob(m.message);
      parsed = JSON.parse(bin);
    } catch {
      parsed = { raw: m.message };
    }
    return {
      sequenceNumber: m.sequence_number,
      consensusTimestamp: m.consensus_timestamp,
      payload: parsed
    };
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const pathname = url.pathname;

    // Bind env key into process.env shim for shared agent modules (nodejs_compat)
    if (env.OPENCODE_GO_API_KEY) {
      globalThis.process = globalThis.process || { env: {} };
      globalThis.process.env = globalThis.process.env || {};
      globalThis.process.env.OPENCODE_GO_API_KEY = env.OPENCODE_GO_API_KEY;
    }

    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type"
        }
      });
    }

    try {
      if (pathname === "/api/status" && request.method === "GET") {
        const hederaClient = createPublicClient({
          chain: HEDERA_TESTNET_CHAIN,
          transport: http("https://testnet.hashio.io/api")
        });
        const sepClient = createPublicClient({
          chain: sepolia,
          transport: http("https://ethereum-sepolia-rpc.publicnode.com")
        });

        let vaultLive = null;
        try {
          const [nextId, fees, uwStats] = await Promise.all([
            hederaClient.readContract({
              address: hederaDep.policyVault.evmAddress,
              abi: POLICY_VAULT_ABI,
              functionName: "nextPolicyId"
            }),
            hederaClient.readContract({
              address: hederaDep.policyVault.evmAddress,
              abi: POLICY_VAULT_ABI,
              functionName: "protocolFeesAccrued"
            }),
            hederaClient.readContract({
              address: hederaDep.policyVault.evmAddress,
              abi: POLICY_VAULT_ABI,
              functionName: "getUnderwriterStats",
              args: [hederaDep.actors.underwriter.evmAddress]
            })
          ]);
          vaultLive = {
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
          vaultLive = { error: e.message };
        }

        let hookLive = null;
        try {
          const [activeFee, shield] = await Promise.all([
            sepClient.readContract({
              address: sepoliaDep.clauseCoverHook.address,
              abi: hookArtifact.abi,
              functionName: "getActiveFee",
              args: [sepoliaDep.v4Pool.poolId]
            }),
            sepClient.readContract({
              address: sepoliaDep.clauseCoverHook.address,
              abi: hookArtifact.abi,
              functionName: "getPoolShield",
              args: [sepoliaDep.v4Pool.poolId]
            })
          ]);
          const states = ["CALM", "ELEVATED", "TRIGGERED"];
          hookLive = {
            address: sepoliaDep.clauseCoverHook.address,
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
            etherscanSurgeTxUrl: sepoliaDep.v4Pool.etherscanSurgeTxUrl
          };
        } catch (e) {
          hookLive = { error: e.message };
        }

        return jsonRes({
          ok: true,
          protocol: "ClauseCover",
          runtime: "cloudflare-workers-edge",
          version: "1.0.0",
          presets: DEFAULT_PRESET_CLAUSES,
          underwriters: UNDERWRITER_DESKS,
          tribunalLabs: TRIBUNAL_LABS,
          hedera: hederaDep,
          sepoliaV4: sepoliaDep,
          vaultLive,
          hookLive,
          sessionPolicies: []
        });
      }

      if (pathname === "/api/events/live" && request.method === "GET") {
        const [flagship, weekendProposals] = await Promise.all([
          fetchSnapshotProposal(FLAGSHIP_AMPLEFORTH_PROPOSAL_ID).catch(() => null),
          fetchLiveWeekendEvents()
        ]);
        return jsonRes({ ok: true, flagship, weekendProposals });
      }

      if (pathname === "/api/rfq" && request.method === "POST") {
        const body = await request.json();
        const { clauseText, payoutHbar = 1.0, durationSec = 86400, allowedDomains = [], snapshotProposalId } = body || {};
        if (!clauseText || String(clauseText).trim().length < 15) {
          return jsonRes({ ok: false, error: "Please enter a plain-English risk clause (>= 15 characters)." }, 400);
        }
        const safePayout = Math.min(5.0, Math.max(0.1, Number(payoutHbar) || 1.0));
        const safeDuration = Math.min(7 * 86400, Math.max(60, Number(durationSec) || 86400));
        let liveContextText = "";
        if (snapshotProposalId) {
          try {
            const snap = await fetchSnapshotProposal(snapshotProposalId);
            liveContextText = snap.canonicalText;
          } catch {}
        }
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
        return jsonRes({ ok: true, clauseHash: computeClauseHash(clauseObj), clauseObj, rfq });
      }

      if (pathname === "/api/policies/bind" && request.method === "POST") {
        if (!env.DEPLOYER_PRIVATE_KEY) {
          return jsonRes({ ok: false, error: "Edge signer secret not configured" }, 503);
        }
        const body = await request.json();
        const {
          clauseText,
          ensPolicyName = "custom.clausecover.eth",
          allowedDomains = ["hub.snapshot.org", "defillama.com"],
          payoutHbar = 0.25,
          premiumHbar = 0.03,
          durationSec = 300,
          winningDesk = "quant"
        } = body || {};

        const cappedPayout = Math.min(0.3, Math.max(0.1, Number(payoutHbar) || 0.2));
        const cappedPremium = Math.min(cappedPayout * 0.45, Math.max(0.01, Number(premiumHbar) || 0.02));
        const safeDuration = Math.min(7 * 86400, Math.max(60, Number(durationSec) || 300));
        const clauseHash = computeClauseHash({ clauseText: String(clauseText).trim(), allowedDomains, ensPolicyName });

        const pk = env.DEPLOYER_PRIVATE_KEY.startsWith("0x") ? env.DEPLOYER_PRIVATE_KEY : `0x${env.DEPLOYER_PRIVATE_KEY}`;
        const deployer = privateKeyToAccount(pk);
        const transport = http("https://testnet.hashio.io/api");
        const publicClient = createPublicClient({ chain: HEDERA_TESTNET_CHAIN, transport });
        const walletClient = createWalletClient({ account: deployer, chain: HEDERA_TESTNET_CHAIN, transport });

        const nextIdBefore = await publicClient.readContract({
          address: hederaDep.policyVault.evmAddress,
          abi: POLICY_VAULT_ABI,
          functionName: "nextPolicyId"
        });
        const policyId = Number(nextIdBefore);
        const expirySec = Math.floor(Date.now() / 1000) + safeDuration;

        // Use flagship nested 2-of-2 [UW, 2-of-3 Labs] trigger account & invoke real Hedera HIP-1215 0x16b auto-expiry!
        const trig = hederaDep.liveProofs.policy3_flagship_ampleforth_live.triggerAccount;
        const bindTx = await walletClient.writeContract({
          address: hederaDep.policyVault.evmAddress,
          abi: POLICY_VAULT_ABI,
          functionName: "bindPolicy",
          args: [
            clauseHash,
            ensPolicyName,
            hederaDep.actors.buyer.evmAddress,
            hederaDep.actors.underwriter.evmAddress,
            trig.evmAddress,
            hbarToTinybars(cappedPayout),
            hbarToTinybars(cappedPremium),
            BigInt(expirySec),
            true
          ],
          value: parseEther((cappedPayout + cappedPremium).toFixed(4)),
          gas: 1_800_000n
        });
        const rcpt = await publicClient.waitForTransactionReceipt({ hash: bindTx });
        if (rcpt.status !== "success") throw new Error("bindPolicy reverted on Hedera Testnet");

        const onchainPolicy = await publicClient.readContract({
          address: hederaDep.policyVault.evmAddress,
          abi: POLICY_VAULT_ABI,
          functionName: "getPolicy",
          args: [BigInt(policyId)]
        });

        return jsonRes({
          ok: true,
          policy: {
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
            payoutSchedule: hederaDep.liveProofs.policy3_flagship_ampleforth_live.payoutSchedule,
            hip1215ScheduleAddress: onchainPolicy.expiryScheduleAddress,
            hcsSequence: hederaDep.liveProofs.policy3_flagship_ampleforth_live.hcsPreregistrationSeq,
            status: "ACTIVE"
          }
        });
      }

      if (pathname === "/api/tribunal/evaluate" && request.method === "POST") {
        const body = await request.json();
        const {
          policyId = 3,
          clauseText,
          allowedDomains = ["hub.snapshot.org", "snapshot.box", "defillama.com", "status.circle.com"],
          sourceUrl = "https://hub.snapshot.org/graphql",
          rawSourceText
        } = body || {};
        if (!clauseText || !rawSourceText) {
          return jsonRes({ ok: false, error: "clauseText and rawSourceText are required" }, 400);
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
        return jsonRes({ ok: true, evaluation, onchainSettlement: null });
      }

      if (pathname === "/api/v4/surge" && request.method === "POST") {
        if (!env.DEPLOYER_PRIVATE_KEY || !env.LAB_A_PRIVATE_KEY || !env.LAB_C_PRIVATE_KEY) {
          return jsonRes({ ok: false, error: "Sepolia signer secrets not configured" }, 503);
        }
        const body = await request.json();
        const targetState = Number(body?.targetState ?? 2);
        if (![0, 1, 2].includes(targetState)) return jsonRes({ ok: false, error: "targetState must be 0, 1, or 2" }, 400);

        const hookAddr = sepoliaDep.clauseCoverHook.address;
        const poolId = sepoliaDep.v4Pool.poolId;
        const pk = env.DEPLOYER_PRIVATE_KEY.startsWith("0x") ? env.DEPLOYER_PRIVATE_KEY : `0x${env.DEPLOYER_PRIVATE_KEY}`;
        const deployer = privateKeyToAccount(pk);
        const labA = privateKeyToAccount(env.LAB_A_PRIVATE_KEY);
        const labC = privateKeyToAccount(env.LAB_C_PRIVATE_KEY);

        const transport = http("https://ethereum-sepolia-rpc.publicnode.com");
        const publicClient = createPublicClient({ chain: sepolia, transport });
        const walletClient = createWalletClient({ account: deployer, chain: sepolia, transport });

        const shield = await publicClient.readContract({
          address: hookAddr,
          abi: hookArtifact.abi,
          functionName: "getPoolShield",
          args: [poolId]
        });

        const deadline = BigInt(Math.floor(Date.now() / 1000) + 1800);
        const evidenceHash = keccak256("0x" + Buffer.from(`clausecover-v4-state-${targetState}-${Date.now()}`).toString("hex"));
        const hcsSeq = BigInt(hederaDep.liveProofs.policy3_flagship_ampleforth_live.hcsPreregistrationSeq || 6);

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
        const message = { poolId, newState: targetState, clauseHash: shield.clauseHash, evidenceHash, hcsSequence: hcsSeq, nonce: shield.nonce, deadline };
        const sigA = await labA.signTypedData({ domain, types, primaryType: "ClauseCoverAlert", message });
        const sigC = await labC.signTypedData({ domain, types, primaryType: "ClauseCoverAlert", message });

        const txHash = await walletClient.writeContract({
          address: hookAddr,
          abi: hookArtifact.abi,
          functionName: "updatePoolRiskWithQuorum",
          args: [poolId, targetState, shield.clauseHash, evidenceHash, hcsSeq, deadline, [sigA, sigC]]
        });
        await publicClient.waitForTransactionReceipt({ hash: txHash });
        const newFee = await publicClient.readContract({
          address: hookAddr,
          abi: hookArtifact.abi,
          functionName: "getActiveFee",
          args: [poolId]
        });

        return jsonRes({
          ok: true,
          txHash,
          etherscanUrl: `https://sepolia.etherscan.io/tx/${txHash}`,
          newState: ["CALM", "ELEVATED", "TRIGGERED"][targetState],
          activeFeePips: Number(newFee),
          activeFeePct: (Number(newFee) / 10000).toFixed(2) + "%",
          signers: [labA.address, labC.address]
        });
      }

      if (pathname === "/api/ens/resolve" && request.method === "GET") {
        const name = url.searchParams.get("name") || "clausecover.eth";
        const network = url.searchParams.get("network") || "mainnet";
        const resolved = await resolveEnsPolicyRoot(name, network);
        const canonicalRecords = buildCanonicalEnsRecords({
          hederaDeployment: hederaDep,
          sepoliaDeployment: sepoliaDep,
          appUrl: url.origin
        });
        return jsonRes({ ok: true, resolved, canonicalRecords });
      }

      if (pathname === "/api/hcs/messages" && request.method === "GET") {
        const messages = await fetchHcsMessages(hederaDep.hcsTopic.topicId, 20);
        return jsonRes({ ok: true, topicId: hederaDep.hcsTopic.topicId, messages });
      }

      // Serve static assets cleanly via Cloudflare Assets binding
      return env.ASSETS.fetch(request);
    } catch (err) {
      return jsonRes({ ok: false, error: err.message }, 500);
    }
  }
};
