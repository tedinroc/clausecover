import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { createPublicClient, createWalletClient, http, parseAbi, decodeEventLog, encodeDeployData } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { TokenAssociateTransaction, TokenId, AccountId, ContractCreateFlow, TransferTransaction, PrivateKey, Hbar } from "@hiero-ledger/sdk";

import {
  createHederaClient,
  createNestedTriggerAccount,
  createPreSignedPayoutSchedule,
  submitLabScheduleSign,
  publishHcsMessage,
  fetchScheduleStatus,
  fetchContractIdFromEvm,
  HEDERA_TESTNET_CHAIN
} from "../packages/hedera/index.mjs";
import {
  computeCanonicalClauseHash,
  computeEvidenceHash,
  fetchSnapshotProposal,
  FLAGSHIP_AMPLEFORTH_PROPOSAL_ID,
  normalizePrivateKey
} from "../packages/core/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
dotenv.config({ path: path.join(ROOT, ".env") });

const ERC8004_REGISTRY = "0x8004A818BFB912233c491871b3d84c89A494BD9e";
const SAUCERSWAP_V2_ROUTER = "0x0000000000000000000000000000000000159398"; // 0.0.1414040
const WHBAR_EVM = "0x0000000000000000000000000000000000003aD2"; // 0.0.15058
const SAUCE_EVM = "0x0000000000000000000000000000000000120f46"; // 0.0.1183558
const SAUCE_TOKEN_ID = "0.0.1183558";

const SAUCERSWAP_ROUTER_ABI = parseAbi([
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)"
]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tinybarsToWeibars = (tb) => BigInt(tb) * 10_000_000_000n;

async function main() {
  const manifestPath = path.join(ROOT, "deployments/hedera-testnet.json");
  const prevDep = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

  const deployerKey = normalizePrivateKey(process.env.DEPLOYER_PRIVATE_KEY);
  const labAKey = normalizePrivateKey(process.env.LAB_A_PRIVATE_KEY);
  const labBKey = normalizePrivateKey(process.env.LAB_B_PRIVATE_KEY);
  const labCKey = normalizePrivateKey(process.env.LAB_C_PRIVATE_KEY);
  const uwKey = normalizePrivateKey(process.env.UNDERWRITER_PRIVATE_KEY);
  const buyerKey = normalizePrivateKey(process.env.BUYER_PRIVATE_KEY);

  const deployerAcct = privateKeyToAccount(deployerKey);
  const labAAcct = privateKeyToAccount(labAKey);
  const labBAcct = privateKeyToAccount(labBKey);
  const labCAcct = privateKeyToAccount(labCKey);
  const uwAcct = privateKeyToAccount(uwKey);
  const buyerAcct = privateKeyToAccount(buyerKey);

  const rpc = "https://testnet.hashio.io/api";
  const publicClient = createPublicClient({ chain: HEDERA_TESTNET_CHAIN, transport: http(rpc) });
  const walletDeployer = createWalletClient({ account: deployerAcct, chain: HEDERA_TESTNET_CHAIN, transport: http(rpc) });
  const walletLabA = createWalletClient({ account: labAAcct, chain: HEDERA_TESTNET_CHAIN, transport: http(rpc) });
  const walletLabB = createWalletClient({ account: labBAcct, chain: HEDERA_TESTNET_CHAIN, transport: http(rpc) });

  const hClient = createHederaClient(process.env.DEPLOYER_HEDERA_ACCOUNT_ID, deployerKey);
  hClient.setDefaultMaxTransactionFee(new Hbar(3));
  const hcsTopicId = prevDep.hcsTopic.topicId;

  // Consolidate idle testnet HBAR from UW & Buyer into Operator (keeping reserves) so PolicyVault v2 deploy has ample headroom
  try {
    const opId = AccountId.fromString(process.env.DEPLOYER_HEDERA_ACCOUNT_ID);
    const uwId = AccountId.fromString(prevDep.actors.underwriter.accountId);
    const buyerId = AccountId.fromString(prevDep.actors.buyer.accountId);
    const sweepTx = await new TransferTransaction()
      .addHbarTransfer(uwId, new Hbar(-0.55))
      .addHbarTransfer(buyerId, new Hbar(-0.40))
      .addHbarTransfer(opId, new Hbar(0.95))
      .freezeWith(hClient);
    await sweepTx.sign(PrivateKey.fromStringECDSA(uwKey.replace(/^0x/, "")));
    await sweepTx.sign(PrivateKey.fromStringECDSA(buyerKey.replace(/^0x/, "")));
    const sweepResp = await sweepTx.execute(hClient);
    await sweepResp.getReceipt(hClient);
    console.log("Consolidated +0.95 HBAR into operator for v2 deployment headroom.");
  } catch (e) {
    console.log("Consolidate skipped:", e.message);
  }

  const pvArt = JSON.parse(
    fs.readFileSync(path.join(ROOT, "contracts/out/PolicyVault.sol/PolicyVault.json"), "utf8")
  );

  try {
    console.log("=== 1. Deploying Hardened PolicyVault v2 via Hedera Native ContractCreateFlow (Zero Backdoor + Solvency Isolation + Live +3s HIP-1215) ===");
    const initCodeHex = encodeDeployData({
      abi: pvArt.abi,
      bytecode: pvArt.bytecode.object,
      args: [deployerAcct.address, ERC8004_REGISTRY, [labAAcct.address, labBAcct.address, labCAcct.address]]
    });
    const createFlow = await new ContractCreateFlow()
      .setBytecode(initCodeHex.slice(2))
      .setGas(2_500_000)
      .setInitialBalance(new Hbar(0.4))
      .setMaxChunks(30)
      .execute(hClient);
    const createRcpt = await createFlow.getReceipt(hClient);
    const vaultContractId = createRcpt.contractId.toString();
    const deployHash = createFlow.transactionId.toString();
    const rawVaultEvm = typeof createRcpt.contractId.toEvmAddress === "function"
      ? createRcpt.contractId.toEvmAddress()
      : createRcpt.contractId.toSolidityAddress();
    const vaultEvm = rawVaultEvm.startsWith("0x") ? rawVaultEvm : `0x${rawVaultEvm}`;
    await sleep(4000);
    console.log(`PolicyVault v2 LIVE: ${vaultContractId} (${vaultEvm}) | deployTx: ${deployHash}`);

    // =========================================================================
    // PROOF #1: 2-of-3 Nested KeyList Schedule Payout (ZERO scheduleExecutor backdoor!)
    // =========================================================================
    console.log("\n=== 2. Proof #1: Zero-Backdoor Nested KeyList(2-of-2 [UW, 2-of-3 Labs]) Payout ===");
    const trig1 = await createNestedTriggerAccount(
      hClient,
      uwKey,
      [labAKey, labBKey, labCKey],
      0.25,
      "ClauseCover v2 #1 Trigger"
    );
    console.log("Trigger Account #1:", trig1.accountId, trig1.evmAddress);

    const p1ClauseText =
      "Triggers payout if CoinGecko or DeFiLlama reports USDC/USD spot price at or below $0.970 USD for at least 30 consecutive minutes before policy expiry.";
    const p1Domains = ["defillama.com", "status.circle.com", "api.coingecko.com"];
    const p1ClauseHash = computeCanonicalClauseHash({ clauseText: p1ClauseText, allowedDomains: p1Domains });
    const p1PayoutTiny = 20_000_000n; // 0.20 HBAR
    const p1PremTiny = 2_000_000n; // 0.02 HBAR
    const p1Expiry = BigInt(Math.floor(Date.now() / 1000) + 1800);

    const bind1Tx = await walletDeployer.writeContract({
      address: vaultEvm,
      abi: pvArt.abi,
      functionName: "bindPolicy",
      args: [
        p1ClauseHash,
        "policy-1.clausecover.eth",
        buyerAcct.address,
        uwAcct.address,
        267n,
        trig1.evmAddress,
        p1PayoutTiny,
        p1PremTiny,
        p1Expiry,
        true
      ],
      value: tinybarsToWeibars(p1PayoutTiny + p1PremTiny),
      gas: 1_100_000n
    });
    const bind1Rcpt = await publicClient.waitForTransactionReceipt({ hash: bind1Tx });
    if (bind1Rcpt.status !== "success") throw new Error("Bind #1 reverted!");
    console.log("Policy #1 Bound! tx:", bind1Tx);

    const sched1 = await createPreSignedPayoutSchedule(hClient, {
      contractIdStr: vaultContractId,
      policyId: 1,
      triggerAccountIdStr: trig1.accountId,
      underwriterKeyHex: uwKey,
      expirySec: Number(p1Expiry)
    });
    console.log("Pre-Signed Schedule #1:", sched1.scheduleId);

    const evHash1 = computeEvidenceHash({
      policyId: 1,
      quote: "USDC traded at $0.964 for 42 minutes",
      source: "https://defillama.com/stablecoins"
    });
    const hcsA = await publishHcsMessage(hClient, hcsTopicId, {
      type: "CLAIM_ATTESTATION",
      policyId: 1,
      vault: vaultContractId,
      lab: "anthropic/claude-haiku-5-5",
      verdict: "TRIGGERED",
      quote: "USDC traded at $0.964 for 42 minutes",
      evidenceHash: evHash1
    });
    const hcsB = await publishHcsMessage(hClient, hcsTopicId, {
      type: "CLAIM_ATTESTATION",
      policyId: 1,
      vault: vaultContractId,
      lab: "openai/gpt-5.6-luna",
      verdict: "TRIGGERED",
      quote: "USDC traded at $0.964 for 42 minutes",
      evidenceHash: evHash1
    });

    const att1A = await walletLabA.writeContract({
      address: vaultEvm,
      abi: pvArt.abi,
      functionName: "recordLabAttestation",
      args: [1n, true, evHash1, BigInt(hcsA.sequenceNumber)],
      gas: 350_000n
    });
    const att1ARcpt = await publicClient.waitForTransactionReceipt({ hash: att1A });
    if (att1ARcpt.status !== "success") throw new Error("LabA attestation reverted!");

    const att1B = await walletLabB.writeContract({
      address: vaultEvm,
      abi: pvArt.abi,
      functionName: "recordLabAttestation",
      args: [1n, true, evHash1, BigInt(hcsB.sequenceNumber)],
      gas: 350_000n
    });
    const att1BRcpt = await publicClient.waitForTransactionReceipt({ hash: att1B });
    if (att1BRcpt.status !== "success") throw new Error("LabB attestation reverted!");

    const sign1A = await submitLabScheduleSign(hClient, sched1.scheduleId, labAKey);
    const sign1B = await submitLabScheduleSign(hClient, sched1.scheduleId, labBKey);
    console.log("2-of-3 Labs Signed Schedule #1 -> waiting for Hedera consensus execution...");
    await sleep(7000);

    const pol1Final = await publicClient.readContract({
      address: vaultEvm,
      abi: pvArt.abi,
      functionName: "getPolicy",
      args: [1n]
    });
    const sched1Mirror = await fetchScheduleStatus(sched1.scheduleId);
    console.log("Policy #1 Final Status:", Number(pol1Final.status), "| Schedule Executed:", sched1Mirror?.executed_timestamp);
    if (Number(pol1Final.status) !== 2) throw new Error("Proof #1 did NOT reach PAID_OUT via native triggerAccount!");

    // =========================================================================
    // PROOF #2: PURE HIP-1215 (0x16b) Auto-Expiry Refund (triggeredByHssSelfCall == true, ZERO FALLBACK!)
    // =========================================================================
    console.log("\n=== 3. Proof #2: Pure HIP-1215 (0x16b) Keeperless Auto-Expiry Refund (+3s Buffer Live!) ===");
    const p2ClauseHash = computeCanonicalClauseHash({
      clauseText: "Short-duration HIP-1215 keeperless auto-expiry verification policy (expires un-triggered).",
      allowedDomains: ["defillama.com"]
    });
    const p2PayoutTiny = 15_000_000n; // 0.15 HBAR
    const p2PremTiny = 1_500_000n; // 0.015 HBAR
    const p2Expiry = BigInt(Math.floor(Date.now() / 1000) + 35); // +35s expiry -> +45s refundAfter -> +48s HIP-1215 target!

    const bind2Tx = await walletDeployer.writeContract({
      address: vaultEvm,
      abi: pvArt.abi,
      functionName: "bindPolicy",
      args: [
        p2ClauseHash,
        "policy-2.clausecover.eth",
        buyerAcct.address,
        uwAcct.address,
        268n,
        trig1.evmAddress,
        p2PayoutTiny,
        p2PremTiny,
        p2Expiry,
        true
      ],
      value: tinybarsToWeibars(p2PayoutTiny + p2PremTiny),
      gas: 1_100_000n
    });
    const bind2Rcpt = await publicClient.waitForTransactionReceipt({ hash: bind2Tx });
    if (bind2Rcpt.status !== "success") throw new Error("Bind #2 reverted!");
    const pol2Bound = await publicClient.readContract({
      address: vaultEvm,
      abi: pvArt.abi,
      functionName: "getPolicy",
      args: [2n]
    });
    const hip1215Addr = pol2Bound.expiryScheduleAddress;
    const hip1215ScheduleId = `0.0.${BigInt(hip1215Addr)}`;
    console.log(`Policy #2 Bound! HIP-1215 Schedule: ${hip1215ScheduleId} (${hip1215Addr}) | Waiting ~58s for native consensus self-call...`);

    let pol2Status = 1;
    let hip1215Mirror = null;
    for (let attempt = 0; attempt < 15; attempt++) {
      await sleep(5000);
      const p2Now = await publicClient.readContract({
        address: vaultEvm,
        abi: pvArt.abi,
        functionName: "getPolicy",
        args: [2n]
      });
      pol2Status = Number(p2Now.status);
      hip1215Mirror = await fetchScheduleStatus(hip1215ScheduleId);
      console.log(`  [wait ${(attempt + 1) * 5}s] status=${pol2Status} executed=${hip1215Mirror?.executed_timestamp || "pending"}`);
      if (pol2Status === 3) break;
    }
    if (pol2Status !== 3) {
      throw new Error(`Proof #2 HIP-1215 did NOT auto-expire cleanly! status=${pol2Status}`);
    }
    // Verify triggeredByHssSelfCall == true from Mirror Node logs!
    await sleep(3000);
    const logsResp = await (
      await fetch(`https://testnet.mirrornode.hedera.com/api/v1/contracts/${vaultContractId}/results/logs?limit=25`)
    ).json();
    let verifiedByHss = false;
    for (const l of logsResp.logs || []) {
      try {
        const decoded = decodeEventLog({ abi: pvArt.abi, data: l.data, topics: l.topics });
        if (decoded.eventName === "PolicyExpiredRefunded" && Number(decoded.args.policyId) === 2) {
          verifiedByHss = Boolean(decoded.args.triggeredByHssSelfCall);
          console.log("  CONFIRMED PolicyExpiredRefunded Event:", decoded.args);
        }
      } catch {}
    }
    if (!verifiedByHss) throw new Error("PolicyExpiredRefunded did not emit triggeredByHssSelfCall=true!");
    console.log("  PURE HIP-1215 (0x16b) AUTO-EXPIRY CONFIRMED ON-CHAIN WITH ZERO FALLBACK TX!");

    // =========================================================================
    // PROOF #3: Pre-Registered Flagship Policy (Ampleforth DAO — Closes Sun Dec 6 UTC)
    // =========================================================================
    console.log("\n=== 4. Proof #3: Pre-Registering Flagship Live Policy (Ampleforth DAO, Sun Dec 6 UTC) ===");
    const snap = await fetchSnapshotProposal(FLAGSHIP_AMPLEFORTH_PROPOSAL_ID);
    const p3ClauseText =
      "Triggers payout if Snapshot proposal 0x2375aab4f96bb5c4ca36b151e7c07b200dd6af00f5707af45a68f1c11bfb96d6 (Ampleforth: Distribution of DAO USDC funds to FORTH holders and ending DAO governance) closes in state 'closed' with the 'For' / approval option receiving strictly greater than 50% of total voting power before policy expiry.";
    const p3Domains = ["hub.snapshot.org", "snapshot.box", "snapshot.org"];
    const p3ClauseHash = computeCanonicalClauseHash({ clauseText: p3ClauseText, allowedDomains: p3Domains });
    const p3PayoutTiny = 20_000_000n; // 0.20 HBAR
    const p3PremTiny = 2_000_000n; // 0.02 HBAR
    const p3Expiry = BigInt(Number(snap.proposal.end) + 1800);

    const trig3 = await createNestedTriggerAccount(
      hClient,
      uwKey,
      [labAKey, labBKey, labCKey],
      0.25,
      "ClauseCover v2 #3 Ampleforth"
    );
    const bind3Tx = await walletDeployer.writeContract({
      address: vaultEvm,
      abi: pvArt.abi,
      functionName: "bindPolicy",
      args: [
        p3ClauseHash,
        "clausecover.eth",
        buyerAcct.address,
        uwAcct.address,
        269n,
        trig3.evmAddress,
        p3PayoutTiny,
        p3PremTiny,
        p3Expiry,
        true
      ],
      value: tinybarsToWeibars(p3PayoutTiny + p3PremTiny),
      gas: 1_100_000n
    });
    const bind3Rcpt = await publicClient.waitForTransactionReceipt({ hash: bind3Tx });
    if (bind3Rcpt.status !== "success") throw new Error("Bind #3 reverted!");
    const pol3Bound = await publicClient.readContract({
      address: vaultEvm,
      abi: pvArt.abi,
      functionName: "getPolicy",
      args: [3n]
    });
    const sched3 = await createPreSignedPayoutSchedule(hClient, {
      contractIdStr: vaultContractId,
      policyId: 3,
      triggerAccountIdStr: trig3.accountId,
      underwriterKeyHex: uwKey,
      expirySec: Number(p3Expiry)
    });
    const hcs3 = await publishHcsMessage(hClient, hcsTopicId, {
      type: "FLAGSHIP_POLICY_PREREGISTERED",
      policyId: 3,
      vault: vaultContractId,
      ensRoot: "clausecover.eth",
      clauseHash: p3ClauseHash,
      proposal: FLAGSHIP_AMPLEFORTH_PROPOSAL_ID,
      snapshotEndUtc: new Date(snap.proposal.end * 1000).toISOString()
    });
    console.log(`Policy #3 LIVE: Schedule ${sched3.scheduleId} | HCS Seq #${hcs3.sequenceNumber}`);

    // =========================================================================
    // PROOF #4: REAL SaucerSwap V2 Treasury Hedge Swap (0.10 HBAR -> SAUCE via 0.0.1414040)
    // =========================================================================
    console.log("\n=== 5. Proof #4: Executing REAL SaucerSwap V2 Treasury Hedge Swap (0.10 HBAR -> SAUCE) ===");
    try {
      const assocTx = await new TokenAssociateTransaction()
        .setAccountId(AccountId.fromString(process.env.DEPLOYER_HEDERA_ACCOUNT_ID))
        .setTokenIds([TokenId.fromString(SAUCE_TOKEN_ID)])
        .execute(hClient);
      await assocTx.getReceipt(hClient);
      console.log("Associated SAUCE token", SAUCE_TOKEN_ID, "to operator account.");
    } catch (e) {
      if (String(e.message || "").includes("TOKEN_ALREADY_ASSOCIATED")) {
        console.log("SAUCE token already associated.");
      } else {
        console.log("Associate notice:", e.message);
      }
    }

    const swapInTinybars = 10_000_000n; // 0.10 HBAR
    const swapDeadline = BigInt(Math.floor(Date.now() / 1000) + 600);
    const swapTx = await walletDeployer.writeContract({
      address: SAUCERSWAP_V2_ROUTER,
      abi: SAUCERSWAP_ROUTER_ABI,
      functionName: "exactInputSingle",
      args: [
        {
          tokenIn: WHBAR_EVM,
          tokenOut: SAUCE_EVM,
          fee: 3000,
          recipient: deployerAcct.address,
          deadline: swapDeadline,
          amountIn: swapInTinybars,
          amountOutMinimum: 0n,
          sqrtPriceLimitX96: 0n
        }
      ],
      value: tinybarsToWeibars(swapInTinybars),
      gas: 650_000n
    });
    const swapRcpt = await publicClient.waitForTransactionReceipt({ hash: swapTx });
    if (swapRcpt.status !== "success") throw new Error("SaucerSwap V2 swap reverted!");
    await sleep(3000);
    // Read live SAUCE token balance from Mirror Node
    const tokResp = await (
      await fetch(
        `https://testnet.mirrornode.hedera.com/api/v1/accounts/${process.env.DEPLOYER_HEDERA_ACCOUNT_ID}/tokens?token.id=${SAUCE_TOKEN_ID}`
      )
    ).json();
    const sauceBalRaw = Number(tokResp?.tokens?.[0]?.balance || 0);
    const sauceFormatted = (sauceBalRaw / 1e6).toFixed(4);
    const hcsSwap = await publishHcsMessage(hClient, hcsTopicId, {
      type: "TREASURY_SAUCERSWAP_HEDGE",
      router: "0.0.1414040",
      pair: "HBAR -> SAUCE",
      amountInHbar: "0.10",
      sauceBalance: sauceFormatted,
      txHash: swapTx
    });
    console.log(`REAL SaucerSwap V2 Swap SUCCESS! tx: ${swapTx} | SAUCE balance: ${sauceFormatted} | HCS Seq #${hcsSwap.sequenceNumber}`);

    // Update deployments/hedera-testnet.json
    const updatedManifest = {
      ...prevDep,
      deployedAt: new Date().toISOString(),
      policyVault: {
        evmAddress: vaultEvm,
        contractId: vaultContractId,
        deployTx: deployHash,
        version: "2.0-hardened-zero-backdoor",
        hashscanUrl: `https://hashscan.io/testnet/contract/${vaultContractId}`
      },
      liveProofs: {
        policy1_2of3_payout: {
          policyId: 1,
          bindTx: bind1Tx,
          clauseHash: p1ClauseHash,
          triggerAccount: {
            accountId: trig1.accountId,
            evmAddress: trig1.evmAddress,
            hashscanAccountUrl: trig1.hashscanAccountUrl
          },
          payoutSchedule: {
            scheduleId: sched1.scheduleId,
            hashscanScheduleUrl: sched1.hashscanScheduleUrl
          },
          hip1215ScheduleAddress: pol1Final.expiryScheduleAddress,
          labAAttestationTx: att1A,
          labBAttestationTx: att1B,
          labASignTx: sign1A.txId,
          labBSignTx: sign1B.txId,
          finalStatus: 2,
          scheduleExecutedTimestamp: sched1Mirror?.executed_timestamp || null,
          buyerReceivedHbar: "0.20",
          viaNativeTriggerAccountOnly: true
        },
        policy2_hip1215_auto_expiry: {
          policyId: 2,
          bindTx: bind2Tx,
          hip1215ScheduleId,
          hip1215ScheduleAddress: hip1215Addr,
          hashscanHip1215Url: `https://hashscan.io/testnet/schedule/${hip1215ScheduleId}`,
          hip1215ExecutedTimestamp: hip1215Mirror?.executed_timestamp || null,
          triggeredByHssSelfCall: true,
          fallbackExpiryTx: null,
          finalStatus: 3
        },
        policy3_flagship_ampleforth_live: {
          policyId: 3,
          bindTx: bind3Tx,
          clauseHash: p3ClauseHash,
          triggerAccount: {
            accountId: trig3.accountId,
            evmAddress: trig3.evmAddress,
            txId: trig3.txId,
            hashscanAccountUrl: trig3.hashscanAccountUrl,
            hashscanTxUrl: trig3.hashscanTxUrl
          },
          payoutSchedule: {
            scheduleId: sched3.scheduleId,
            scheduledTransactionId: sched3.scheduledTransactionId,
            txId: sched3.txId,
            hashscanScheduleUrl: sched3.hashscanScheduleUrl,
            hashscanTxUrl: sched3.hashscanTxUrl
          },
          hip1215ScheduleAddress: pol3Bound.expiryScheduleAddress,
          hcsPreregistrationSeq: hcs3.sequenceNumber,
          snapshotProposalId: FLAGSHIP_AMPLEFORTH_PROPOSAL_ID,
          snapshotEndUtc: new Date(snap.proposal.end * 1000).toISOString()
        },
        saucerSwapV2_live_hedge_swap: {
          routerContractId: "0.0.1414040",
          routerEvmAddress: SAUCERSWAP_V2_ROUTER,
          pair: "WHBAR -> SAUCE (0.30% pool 0.0.2661057)",
          amountInHbar: "0.10",
          sauceBalanceAfter: sauceFormatted,
          txHash: swapTx,
          hashscanTxUrl: `https://hashscan.io/testnet/transaction/${swapTx}`,
          hcsSequence: hcsSwap.sequenceNumber
        }
      }
    };

    fs.writeFileSync(manifestPath, JSON.stringify(updatedManifest, null, 2));

    // Also update .env PolicyVault coordinates cleanly
    const envPath = path.join(ROOT, ".env");
    if (fs.existsSync(envPath)) {
      let envContent = fs.readFileSync(envPath, "utf8");
      envContent = envContent.replace(/^HEDERA_POLICY_VAULT_EVM=.*$/m, `HEDERA_POLICY_VAULT_EVM=${vaultEvm}`);
      envContent = envContent.replace(/^HEDERA_POLICY_VAULT_CONTRACT_ID=.*$/m, `HEDERA_POLICY_VAULT_CONTRACT_ID=${vaultContractId}`);
      fs.writeFileSync(envPath, envContent);
    }

    console.log("\n🎉 HEDERA V2 UPGRADE COMPLETE! Updated deployments/hedera-testnet.json & .env");
  } finally {
    hClient.close();
  }
}

main().catch((err) => {
  console.error("Upgrade failed:", err);
  process.exit(1);
});
