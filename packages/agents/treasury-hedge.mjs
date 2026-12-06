import crypto from "node:crypto";
import { createPublicClient, createWalletClient, http, parseAbi, encodePacked } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { z } from "zod";
import { callFrontierModel } from "./llm-gateway.mjs";
import { UNDERWRITER_DESKS } from "./underwriters.mjs";
import { normalizePrivateKey } from "../core/index.mjs";

const HEDERA_TESTNET_CHAIN = {
  id: 296,
  name: "Hedera Testnet",
  nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 },
  rpcUrls: { default: { http: ["https://testnet.hashio.io/api"] } }
};

export const SAUCERSWAP_V2_ROUTER = "0x0000000000000000000000000000000000159398"; // 0.0.1414040
export const WHBAR_EVM = "0x0000000000000000000000000000000000003aD2"; // 0.0.15058
export const SAUCE_EVM = "0x0000000000000000000000000000000000120f46"; // 0.0.1183558
export const SAUCE_TOKEN_ID = "0.0.1183558";
export const WHBAR_TOKEN_ID = "0.0.15058";
export const TREASURY_ACCOUNT_ID = "0.0.11694773";
const MAX_AUTONOMOUS_HEDGE_HBAR = 0.02;
const MAX_AUTONOMOUS_UNWIND_SAUCE = 1.0;

const SAUCERSWAP_ROUTER_ABI = parseAbi([
  "function exactInput((bytes path, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum) params) payable returns (uint256 amountOut)"
]);
const ERC20_APPROVE_ABI = parseAbi([
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)"
]);

const SafeNonNegNumber = (maxVal) =>
  z.preprocess(
    (v) => (typeof v === "boolean" || v == null || v === "" ? 0 : v),
    z.coerce
      .number()
      .finite()
      .min(0)
      .transform((n) => Math.min(maxVal, n))
      .catch(0)
  );

const HedgeDecisionSchema = z.object({
  action: z.enum(["HEDGE", "HOLD", "DE_RISK_UNWIND"]),
  hedge_hbar: SafeNonNegNumber(MAX_AUTONOMOUS_HEDGE_HBAR),
  unwind_sauce: SafeNonNegNumber(MAX_AUTONOMOUS_UNWIND_SAUCE),
  slippage_bps: z.coerce.number().int().min(50).max(500).catch(200),
  risk_assessment: z.enum(["LOW", "ELEVATED", "HIGH"]).catch("ELEVATED"),
  reasoning: z.preprocess(
    (v) =>
      v == null || String(v).trim() === ""
        ? "Evaluated live vault exposure, current SAUCE reserve ratio, and SaucerSwap V2 pool conditions."
        : String(v),
    z.string().transform((s) => s.slice(0, 420))
  )
});

/**
 * Fetches live Hedera Mirror Node treasury HBAR + SAUCE (0.0.1183558) inventory so the AI Treasury Agent
 * reasons over real portfolio balances and hedge ratios instead of blindly executing fixed-rule swaps.
 */
export async function fetchHederaTreasuryPortfolio(accountId = TREASURY_ACCOUNT_ID) {
  const mirror = "https://testnet.mirrornode.hedera.com";
  let lastErr = "Mirror Node fetch failed";
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const [acctRes, tokRes] = await Promise.all([
        fetch(`${mirror}/api/v1/accounts/${encodeURIComponent(accountId)}`, { signal: AbortSignal.timeout(9_000) }),
        fetch(`${mirror}/api/v1/accounts/${encodeURIComponent(accountId)}/tokens?limit=25`, {
          signal: AbortSignal.timeout(9_000)
        })
      ]);
      if (!acctRes.ok || !tokRes.ok) {
        lastErr = `Mirror Node HTTP error (account=${acctRes.status}, tokens=${tokRes.status})`;
      } else {
        const acctJson = await acctRes.json();
        const tokJson = await tokRes.json();
        const hbarTinybars = Number(acctJson?.balance?.balance ?? NaN);
        if (!Number.isFinite(hbarTinybars)) {
          lastErr = "Invalid Mirror Node balance payload";
        } else {
          const toks = Array.isArray(tokJson?.tokens) ? tokJson.tokens : [];
          const sauceEntry = toks.find((t) => t.token_id === SAUCE_TOKEN_ID) || null;
          const whbarEntry = toks.find((t) => t.token_id === WHBAR_TOKEN_ID) || null;
          const sauceRaw = Number(sauceEntry?.balance ?? 0);
          const whbarRaw = Number(whbarEntry?.balance ?? 0);
          return {
            ok: true,
            accountId,
            hbarBalance: hbarTinybars / 1e8,
            whbarBalance: whbarRaw / 1e8,
            sauceBalance: sauceRaw / 1e6,
            sauceRaw,
            whbarRaw
          };
        }
      }
    } catch (err) {
      lastErr = err.message;
    }
    if (attempt === 0) await new Promise((r) => setTimeout(r, 350));
  }
  return {
    ok: false,
    accountId,
    hbarBalance: null,
    sauceBalance: null,
    sauceRaw: null,
    error: lastErr
  };
}

/**
 * Autonomous Bidirectional AI Treasury Reserve Agent for Hedera PolicyVaultV2.
 * Reads live vault exposure, isolated gas tank reserve, Mirror Node SAUCE & HBAR inventory,
 * SaucerSwap V2 USDC/DAI peg deviation and WHBAR/SAUCE liquidity/spot, computes live reserve ratio vs
 * dynamic target band, lets an LLM autonomously decide HEDGE / HOLD / DE_RISK_UNWIND, enforces hard
 * code guardrails (<= 0.02 HBAR hedge, <= 1.0 SAUCE unwind, 15% spot sanity guard, fail-closed telemetry,
 * zero-exposure & underweight-unwind protection), and executes live bidirectional SaucerSwap V2 swaps.
 */
export async function runAutonomousTreasuryHedge({
  activeExposureHbar,
  availableGasTankHbar,
  totalPoliciesBound,
  saucerSwapTelemetry,
  executeSwap = true,
  deployerPrivateKey = null,
  apiKey = null
}) {
  const exposure = Number(activeExposureHbar || 0);
  const gasTank = Number(availableGasTankHbar || 0);
  const poolSummary =
    saucerSwapTelemetry?.canonicalSummary || "SaucerSwap V2 WHBAR/SAUCE 0.30% pool active on Hedera Testnet";

  // Extract live SaucerSwap V2 pool metrics
  const pools = Array.isArray(saucerSwapTelemetry?.pools) ? saucerSwapTelemetry.pools : [];
  const whbarSaucePool =
    pools.find((p) => String(p.pair || "").toUpperCase().includes("SAUCE")) ||
    saucerSwapTelemetry?.whbarSauce ||
    null;
  const usdcDaiPool =
    pools.find((p) => String(p.pair || "").toUpperCase().includes("USDC")) ||
    saucerSwapTelemetry?.usdcDai ||
    null;

  const whbarSauceSpot = Number(whbarSaucePool?.impliedSpot || whbarSaucePool?.spotPrice || whbarSaucePool?.saucePerHbar || 0);
  const whbarSauceUnlocked = whbarSaucePool?.unlocked === true;
  const usdcDaiSpot = Number(usdcDaiPool?.impliedSpot || usdcDaiPool?.spotPrice || usdcDaiPool?.price || 0);
  const usdcDaiDeviationBps =
    Number.isFinite(usdcDaiSpot) && usdcDaiSpot > 0 ? Math.round(Math.abs(usdcDaiSpot - 1.0) * 10_000) : null;

  // Fetch live Hedera Mirror Node SAUCE + HBAR inventory
  const portfolioBefore = await fetchHederaTreasuryPortfolio(TREASURY_ACCOUNT_ID);
  const telemetryHealthy =
    portfolioBefore.ok && Number.isFinite(whbarSauceSpot) && whbarSauceSpot > 0 && whbarSauceUnlocked;
  const sauceBalance = portfolioBefore.ok ? Number(portfolioBefore.sauceBalance) : null;
  const hbarBalance = portfolioBefore.ok ? Number(portfolioBefore.hbarBalance) : null;
  const sauceValueInHbar = telemetryHealthy ? sauceBalance / whbarSauceSpot : null;
  const currentHedgeRatioPct =
    telemetryHealthy && exposure > 0 ? (sauceValueInHbar / exposure) * 100 : null;

  // Reference reserve diversification band: 0% when active exposure is 0; otherwise 25% base, +10% if USDC/DAI stress >= 20 bps, +10% if exposure >= 0.40 HBAR (max 50%)
  const targetHedgeRatioPct =
    exposure > 0
      ? Math.min(50, 25 + ((usdcDaiDeviationBps ?? 0) >= 20 ? 10 : 0) + (exposure >= 0.4 ? 10 : 0))
      : 0;
  const targetSauceValueHbar = (targetHedgeRatioPct / 100) * exposure;
  const hedgeGapHbar =
    telemetryHealthy && exposure > 0 ? Math.max(0, targetSauceValueHbar - sauceValueInHbar) : 0;
  const excessSauce =
    telemetryHealthy && whbarSauceSpot > 0
      ? Math.max(0, sauceBalance - targetSauceValueHbar * whbarSauceSpot)
      : 0;

  const systemPrompt = [
    "You are ClauseCover Bidirectional Treasury Risk Agent (actuary.clausecover.eth, ERC-8004 #267) managing Hedera PolicyVaultV2 treasury reserve diversification on SaucerSwap V2.",
    "Weigh ALL live on-chain signals together: active locked HBAR policy exposure, Mirror Node SAUCE & HBAR reserve balances, current SAUCE reserve ratio vs the reference target band, USDC/DAI stablecoin peg stress, WHBAR/SAUCE pool liquidity/unlock state, and HIP-1215 gas tank headroom.",
    "Use your own risk judgment to choose one bidirectional action:",
    '- "HEDGE": swap a prudent slice (0.005 to 0.02 HBAR) WHBAR -> SAUCE when active exposure > 0, reserve allocation sits materially below the target band, pool liquidity is unlocked, and gas/HBAR buffers are healthy.',
    '- "HOLD": keep current reserves unchanged when allocation is balanced near target or telemetry/gas headroom warrants caution.',
    '- "DE_RISK_UNWIND": swap a prudent slice (0.10 to 1.00 SAUCE) SAUCE -> WHBAR back into HBAR reserves when SAUCE reserve concentration sits materially above the target band (e.g. after a policy settles/expires and exposure drops).',
    "Return ONLY raw JSON (no markdown):",
    "{",
    '  "action": "HEDGE" | "HOLD" | "DE_RISK_UNWIND",',
    '  "hedge_hbar": number (0.005 to 0.02 if HEDGE, else 0),',
    '  "unwind_sauce": number (0.10 to 1.00 if DE_RISK_UNWIND, else 0),',
    '  "slippage_bps": integer (50 to 300),',
    '  "risk_assessment": "LOW" | "ELEVATED" | "HIGH",',
    '  "reasoning": string (1-2 concise sentences citing exposure, current vs target reserve ratio, and SaucerSwap V2 conditions)',
    "}"
  ].join("\n");

  const userPrompt = [
    `Live Hedera PolicyVaultV2 & Treasury Portfolio State:`,
    `- Active Locked Exposure: ${exposure.toFixed(4)} HBAR`,
    `- Isolated HIP-1215 Gas Tank: ${gasTank.toFixed(4)} HBAR`,
    `- Treasury Wallet (${TREASURY_ACCOUNT_ID}) HBAR Balance: ${portfolioBefore.ok ? hbarBalance.toFixed(4) : "UNAVAILABLE (fail-closed)"} HBAR`,
    `- Treasury Wallet SAUCE (${SAUCE_TOKEN_ID}) Balance: ${portfolioBefore.ok ? sauceBalance.toFixed(4) : "UNAVAILABLE"} SAUCE (${sauceValueInHbar !== null ? `~${sauceValueInHbar.toFixed(4)} HBAR eq.` : "spot unavailable"})`,
    `- Current SAUCE Reserve Ratio: ${currentHedgeRatioPct !== null ? `${currentHedgeRatioPct.toFixed(1)}%` : exposure <= 0 ? "N/A (0 exposure)" : "UNAVAILABLE"} vs Reference Target: ${targetHedgeRatioPct.toFixed(1)}% (Underweight Gap: ${hedgeGapHbar.toFixed(4)} HBAR | Overweight Excess: ${excessSauce.toFixed(2)} SAUCE)`,
    `- Live SaucerSwap V2 USDC/DAI Spot: ${usdcDaiSpot > 0 ? usdcDaiSpot.toFixed(4) : "unavailable"} (Peg Deviation: ${usdcDaiDeviationBps !== null ? `${usdcDaiDeviationBps} bps` : "unavailable"})`,
    `- Live SaucerSwap V2 WHBAR/SAUCE Spot: ${whbarSauceSpot > 0 ? whbarSauceSpot.toFixed(4) : "UNAVAILABLE"} SAUCE/HBAR (Unlocked: ${whbarSauceUnlocked})`,
    `- Total Vault Policies Bound: ${totalPoliciesBound}`,
    `- SaucerSwap Summary: ${poolSummary}`,
    `- Hard Code Guardrails: fail-closed if Mirror Node or slot0 unavailable; HEDGE <= ${MAX_AUTONOMOUS_HEDGE_HBAR} HBAR; DE_RISK_UNWIND <= ${MAX_AUTONOMOUS_UNWIND_SAUCE} SAUCE; slippage 50-500 bps`
  ].join("\n");

  let llmRes = null;
  let decision = null;
  try {
    const primaryRes = await callFrontierModel({
      provider: "anthropic",
      systemPrompt,
      userPrompt,
      sessionId: `clausecover-hedge-${crypto.randomUUID().slice(0, 8)}`,
      apiKey,
      maxTokens: 1024
    });
    const parsed = HedgeDecisionSchema.safeParse(primaryRes.parsed);
    if (!parsed.success) throw new Error("Primary hedge schema validation failed");
    llmRes = primaryRes;
    decision = parsed.data;
  } catch {
    try {
      const backupRes = await callFrontierModel({
        provider: "openai",
        systemPrompt,
        userPrompt,
        sessionId: `clausecover-hedge-${crypto.randomUUID().slice(0, 8)}`,
        apiKey,
        maxTokens: 1024
      });
      const parsed = HedgeDecisionSchema.safeParse(backupRes.parsed);
      if (parsed.success) {
        llmRes = backupRes;
        decision = parsed.data;
      }
    } catch {}
  }

  if (!decision) {
    if (!telemetryHealthy) {
      decision = {
        action: "HOLD",
        hedge_hbar: 0,
        unwind_sauce: 0,
        slippage_bps: 200,
        risk_assessment: "ELEVATED",
        reasoning: "Fail-closed: live Hedera Mirror Node inventory or SaucerSwap V2 slot0 spot is unavailable or locked; halting autonomous swaps."
      };
    } else if ((exposure <= 0 && sauceBalance >= 0.25) || (currentHedgeRatioPct !== null && currentHedgeRatioPct > targetHedgeRatioPct + 10 && excessSauce >= 0.15)) {
      const unwindAmt = Math.min(MAX_AUTONOMOUS_UNWIND_SAUCE, Math.max(0.15, Number((excessSauce * 0.5).toFixed(2))));
      decision = {
        action: "DE_RISK_UNWIND",
        hedge_hbar: 0,
        unwind_sauce: Math.min(unwindAmt, Number(sauceBalance.toFixed(2))),
        slippage_bps: 200,
        risk_assessment: (usdcDaiDeviationBps ?? 0) >= 20 ? "HIGH" : "ELEVATED",
        reasoning: `SAUCE reserve ratio (${currentHedgeRatioPct !== null ? currentHedgeRatioPct.toFixed(1) + "%" : "overweight on 0 exposure"}) exceeds target (${targetHedgeRatioPct.toFixed(1)}%); unwinding ${unwindAmt.toFixed(2)} SAUCE back to WHBAR.`
      };
    } else if (exposure > 0.05 && hedgeGapHbar >= 0.005) {
      const sized = Math.min(MAX_AUTONOMOUS_HEDGE_HBAR, Math.max(0.005, Number(hedgeGapHbar.toFixed(3))));
      decision = {
        action: "HEDGE",
        hedge_hbar: sized,
        unwind_sauce: 0,
        slippage_bps: 200,
        risk_assessment: (usdcDaiDeviationBps ?? 0) >= 20 ? "HIGH" : "ELEVATED",
        reasoning: `Current SAUCE reserve ratio (${currentHedgeRatioPct.toFixed(1)}%) sits below target (${targetHedgeRatioPct.toFixed(1)}%) across ${exposure.toFixed(4)} HBAR exposure; rebalancing ${sized.toFixed(4)} HBAR into SAUCE.`
      };
    } else {
      decision = {
        action: "HOLD",
        hedge_hbar: 0,
        unwind_sauce: 0,
        slippage_bps: 150,
        risk_assessment: "LOW",
        reasoning: `Current SAUCE reserve ratio (${currentHedgeRatioPct !== null ? currentHedgeRatioPct.toFixed(1) + "%" : "0 exposure"}) is within target band (${targetHedgeRatioPct.toFixed(1)}%); holding existing allocation.`
      };
    }
  }

  // Enforce hard code guardrails regardless of LLM output (fail-closed on missing telemetry, zero exposure, underweight unwind, zero notional, or over-hedged cap)
  const rawAction = decision.action;
  const telemetryFailClosed = !telemetryHealthy && (rawAction === "HEDGE" || rawAction === "DE_RISK_UNWIND");
  const zeroExposureBlocked = telemetryHealthy && exposure <= 0 && rawAction === "HEDGE";
  const underweightUnwindBlocked =
    telemetryHealthy && exposure > 0 && rawAction === "DE_RISK_UNWIND" && excessSauce < 0.1;
  const overHedgedCapTriggered =
    telemetryHealthy &&
    currentHedgeRatioPct !== null &&
    currentHedgeRatioPct > targetHedgeRatioPct + 15 &&
    rawAction === "HEDGE";

  let effectiveAction = rawAction;
  if (telemetryFailClosed || zeroExposureBlocked || underweightUnwindBlocked) {
    effectiveAction = "HOLD";
  } else if (overHedgedCapTriggered) {
    effectiveAction = excessSauce >= 0.15 && sauceBalance >= 0.2 ? "DE_RISK_UNWIND" : "HOLD";
  }

  let cappedHbar = 0;
  let cappedSauce = 0;
  if (effectiveAction === "HEDGE") {
    const reqHbar = Number(decision.hedge_hbar || 0);
    if (reqHbar <= 0) {
      effectiveAction = "HOLD";
    } else {
      cappedHbar = Math.min(MAX_AUTONOMOUS_HEDGE_HBAR, Math.max(0.005, reqHbar));
    }
  } else if (effectiveAction === "DE_RISK_UNWIND") {
    const maxAllowedUnwind =
      exposure > 0
        ? Math.min(MAX_AUTONOMOUS_UNWIND_SAUCE, sauceBalance, excessSauce)
        : Math.min(MAX_AUTONOMOUS_UNWIND_SAUCE, sauceBalance);
    const reqSauce = overHedgedCapTriggered
      ? Math.min(maxAllowedUnwind, Math.max(0.15, Number((excessSauce * 0.5).toFixed(2))))
      : Number(decision.unwind_sauce || 0);
    if (reqSauce <= 0 || !portfolioBefore.ok || maxAllowedUnwind < 0.1) {
      effectiveAction = "HOLD";
    } else {
      cappedSauce = Math.floor(Math.min(maxAllowedUnwind, Math.max(0.1, reqSauce)) * 1e4) / 1e4;
    }
  }

  let execution = null;
  if ((effectiveAction === "HEDGE" || effectiveAction === "DE_RISK_UNWIND") && executeSwap && deployerPrivateKey) {
    try {
      const cleanKey = normalizePrivateKey(deployerPrivateKey);
      const account = privateKeyToAccount(cleanKey);
      const transport = http("https://testnet.hashio.io/api", { retryCount: 2, retryDelay: 350, timeout: 10_000 });
      const publicClient = createPublicClient({ chain: HEDERA_TESTNET_CHAIN, transport });
      const walletClient = createWalletClient({ account, chain: HEDERA_TESTNET_CHAIN, transport });
      const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
      const slip = BigInt(Math.min(500, Math.max(50, decision.slippage_bps || 200)));

      if (effectiveAction === "HEDGE") {
        const amountInTinybars = BigInt(Math.round(cappedHbar * 1e8));
        const valueWeibars = amountInTinybars * 10_000_000_000n;
        const swapPath = encodePacked(["address", "uint24", "address"], [WHBAR_EVM, 3000, SAUCE_EVM]);

        const sim = await publicClient.simulateContract({
          account: account.address,
          address: SAUCERSWAP_V2_ROUTER,
          abi: SAUCERSWAP_ROUTER_ABI,
          functionName: "exactInput",
          args: [{ path: swapPath, recipient: account.address, deadline, amountIn: amountInTinybars, amountOutMinimum: 0n }],
          value: valueWeibars
        });

        const simSauceOut = Number(sim.result) / 1e6;
        const spotExpectedSauce = cappedHbar * whbarSauceSpot;
        const deviation = Math.abs(simSauceOut - spotExpectedSauce) / spotExpectedSauce;
        if (deviation > 0.15) {
          throw new Error(
            `Simulated HEDGE output (${simSauceOut.toFixed(4)} SAUCE) deviated ${(deviation * 100).toFixed(1)}% from slot0 spot reference (${spotExpectedSauce.toFixed(4)} SAUCE)`
          );
        }

        const minOut = (sim.result * (10_000n - slip)) / 10_000n;
        const gasPrice = await publicClient.getGasPrice();
        const txHash = await walletClient.writeContract({
          address: SAUCERSWAP_V2_ROUTER,
          abi: SAUCERSWAP_ROUTER_ABI,
          functionName: "exactInput",
          args: [{ path: swapPath, recipient: account.address, deadline, amountIn: amountInTinybars, amountOutMinimum: minOut }],
          value: valueWeibars,
          gas: 1_100_000n,
          gasPrice
        });
        const rcpt = await publicClient.waitForTransactionReceipt({ hash: txHash, timeout: 45_000 });
        if (rcpt.status !== "success") {
          throw new Error(`SaucerSwap V2 autonomous HEDGE reverted (tx=${txHash})`);
        }

        let actualSauceReceived = null;
        if (portfolioBefore.ok) {
          for (let attempt = 0; attempt < 2; attempt++) {
            await new Promise((r) => setTimeout(r, attempt === 0 ? 2500 : 2000));
            const portfolioAfter = await fetchHederaTreasuryPortfolio(TREASURY_ACCOUNT_ID).catch(() => null);
            if (portfolioAfter?.ok && portfolioAfter.sauceRaw > portfolioBefore.sauceRaw) {
              actualSauceReceived = Number(((portfolioAfter.sauceRaw - portfolioBefore.sauceRaw) / 1e6).toFixed(4));
              break;
            }
          }
        }

        execution = {
          executed: true,
          direction: "HEDGE",
          routerContractId: "0.0.1414040",
          routerEvmAddress: SAUCERSWAP_V2_ROUTER,
          pair: "WHBAR -> SAUCE (0.30%)",
          amountInHbar: cappedHbar.toFixed(4),
          expectedSauceOut: simSauceOut.toFixed(4),
          actualSauceOut: actualSauceReceived !== null ? actualSauceReceived.toFixed(4) : simSauceOut.toFixed(4),
          actualSauceVerifiedOnMirror: actualSauceReceived !== null,
          minSauceOut: (Number(minOut) / 1e6).toFixed(4),
          slippageBps: Number(slip),
          gasUsed: rcpt.gasUsed.toString(),
          txHash,
          hashscanTxUrl: `https://hashscan.io/testnet/transaction/${txHash}`
        };
      } else {
        // Bidirectional DE_RISK_UNWIND: SAUCE -> WHBAR (0.30% pool) via SaucerSwap V2 exactInput
        const amountInSauceRaw = BigInt(Math.round(cappedSauce * 1e6));
        const swapPath = encodePacked(["address", "uint24", "address"], [SAUCE_EVM, 3000, WHBAR_EVM]);

        // Ensure bounded ERC-20 SAUCE allowance for SaucerSwap V2 Router
        const currentAllowance = await publicClient.readContract({
          address: SAUCE_EVM,
          abi: ERC20_APPROVE_ABI,
          functionName: "allowance",
          args: [account.address, SAUCERSWAP_V2_ROUTER]
        });
        let approveTxHash = null;
        if (currentAllowance < amountInSauceRaw) {
          const gasPriceApp = await publicClient.getGasPrice();
          approveTxHash = await walletClient.writeContract({
            address: SAUCE_EVM,
            abi: ERC20_APPROVE_ABI,
            functionName: "approve",
            args: [SAUCERSWAP_V2_ROUTER, 50_000_000n], // Bounded 50 SAUCE allowance
            gas: 900_000n,
            gasPrice: gasPriceApp
          });
          const appRcpt = await publicClient.waitForTransactionReceipt({ hash: approveTxHash, timeout: 45_000 });
          if (appRcpt.status !== "success") {
            throw new Error(`SAUCE approve reverted (tx=${approveTxHash})`);
          }
        }

        const sim = await publicClient.simulateContract({
          account: account.address,
          address: SAUCERSWAP_V2_ROUTER,
          abi: SAUCERSWAP_ROUTER_ABI,
          functionName: "exactInput",
          args: [{ path: swapPath, recipient: account.address, deadline, amountIn: amountInSauceRaw, amountOutMinimum: 0n }]
        });

        const simWhbarOut = Number(sim.result) / 1e8;
        const spotExpectedWhbar = cappedSauce / whbarSauceSpot;
        const deviation = Math.abs(simWhbarOut - spotExpectedWhbar) / spotExpectedWhbar;
        if (deviation > 0.15) {
          throw new Error(
            `Simulated UNWIND output (${simWhbarOut.toFixed(4)} WHBAR) deviated ${(deviation * 100).toFixed(1)}% from slot0 spot reference (${spotExpectedWhbar.toFixed(4)} WHBAR)`
          );
        }

        const minOut = (sim.result * (10_000n - slip)) / 10_000n;
        const gasPrice = await publicClient.getGasPrice();
        const txHash = await walletClient.writeContract({
          address: SAUCERSWAP_V2_ROUTER,
          abi: SAUCERSWAP_ROUTER_ABI,
          functionName: "exactInput",
          args: [{ path: swapPath, recipient: account.address, deadline, amountIn: amountInSauceRaw, amountOutMinimum: minOut }],
          gas: 1_100_000n,
          gasPrice
        });
        const rcpt = await publicClient.waitForTransactionReceipt({ hash: txHash, timeout: 45_000 });
        if (rcpt.status !== "success") {
          throw new Error(`SaucerSwap V2 autonomous DE_RISK_UNWIND reverted (tx=${txHash})`);
        }

        let actualSauceSpent = null;
        let actualWhbarGained = null;
        if (portfolioBefore.ok) {
          for (let attempt = 0; attempt < 2; attempt++) {
            await new Promise((r) => setTimeout(r, attempt === 0 ? 2500 : 2000));
            const portfolioAfter = await fetchHederaTreasuryPortfolio(TREASURY_ACCOUNT_ID).catch(() => null);
            if (portfolioAfter?.ok && portfolioAfter.sauceRaw < portfolioBefore.sauceRaw) {
              actualSauceSpent = Number(((portfolioBefore.sauceRaw - portfolioAfter.sauceRaw) / 1e6).toFixed(4));
              if (portfolioAfter.whbarRaw > portfolioBefore.whbarRaw) {
                actualWhbarGained = Number(((portfolioAfter.whbarRaw - portfolioBefore.whbarRaw) / 1e8).toFixed(4));
              }
              break;
            }
          }
        }

        execution = {
          executed: true,
          direction: "UNWIND",
          routerContractId: "0.0.1414040",
          routerEvmAddress: SAUCERSWAP_V2_ROUTER,
          pair: "SAUCE -> WHBAR (0.30%)",
          amountInSauce: cappedSauce.toFixed(4),
          actualSauceSpent: actualSauceSpent !== null ? actualSauceSpent.toFixed(4) : cappedSauce.toFixed(4),
          expectedWhbarOut: simWhbarOut.toFixed(4),
          actualWhbarOut: actualWhbarGained !== null ? actualWhbarGained.toFixed(4) : simWhbarOut.toFixed(4),
          actualSauceVerifiedOnMirror: actualSauceSpent !== null,
          actualWhbarVerifiedOnMirror: actualWhbarGained !== null,
          minWhbarOut: (Number(minOut) / 1e8).toFixed(4),
          slippageBps: Number(slip),
          approveTxHash,
          gasUsed: rcpt.gasUsed.toString(),
          txHash,
          hashscanTxUrl: `https://hashscan.io/testnet/transaction/${txHash}`
        };
      }
    } catch (swapErr) {
      execution = {
        executed: false,
        direction: effectiveAction === "DE_RISK_UNWIND" ? "UNWIND" : "HEDGE",
        routerContractId: "0.0.1414040",
        error: String(swapErr?.shortMessage || swapErr?.message || "Swap failed")
          .replace(/https?:\/\/[^\s"'<>]+/gi, "[endpoint]")
          .slice(0, 220)
      };
    }
  }

  return {
    agent: {
      ensName: "actuary.clausecover.eth",
      erc8004AgentId: 267,
      lab: llmRes?.lab || "Deterministic Guardrail",
      model: llmRes?.model || "bidirectional-inventory-guardrail",
      latencyMs: llmRes?.latencyMs || 0
    },
    vaultSnapshot: {
      activeExposureHbar: exposure.toFixed(4),
      availableGasTankHbar: gasTank.toFixed(4),
      totalPoliciesBound
    },
    portfolioSnapshot: {
      treasuryAccountId: TREASURY_ACCOUNT_ID,
      telemetryHealthy,
      hbarBalance: portfolioBefore.ok ? hbarBalance.toFixed(4) : null,
      sauceBalance: portfolioBefore.ok ? sauceBalance.toFixed(4) : null,
      sauceValueInHbar: sauceValueInHbar !== null ? Number(sauceValueInHbar.toFixed(4)) : null,
      currentHedgeRatioPct: currentHedgeRatioPct !== null ? Number(currentHedgeRatioPct.toFixed(1)) : null,
      targetHedgeRatioPct: Number(targetHedgeRatioPct.toFixed(1)),
      hedgeGapHbar: Number(hedgeGapHbar.toFixed(4)),
      excessSauce: Number(excessSauce.toFixed(4)),
      usdcDaiSpot: usdcDaiSpot > 0 ? Number(usdcDaiSpot.toFixed(4)) : null,
      usdcDaiDeviationBps,
      whbarSauceSpot: whbarSauceSpot > 0 ? Number(whbarSauceSpot.toFixed(4)) : null
    },
    guardrails: {
      maxNotionalHbar: MAX_AUTONOMOUS_HEDGE_HBAR,
      maxUnwindSauce: MAX_AUTONOMOUS_UNWIND_SAUCE,
      enforcedNotionalHbar: cappedHbar,
      enforcedUnwindSauce: cappedSauce,
      telemetryFailClosed,
      zeroExposureBlocked,
      underweightUnwindBlocked,
      overHedgedCapTriggered
    },
    decision: {
      action: effectiveAction,
      hedgeHbar: cappedHbar,
      unwindSauce: cappedSauce,
      slippageBps: decision.slippage_bps,
      riskAssessment: decision.risk_assessment,
      reasoning: telemetryFailClosed
        ? `${decision.reasoning} [Fail-closed guardrail overrode ${rawAction} -> HOLD because live Mirror Node inventory or SaucerSwap V2 slot0 spot is unavailable.]`
        : zeroExposureBlocked
        ? `${decision.reasoning} [Code guardrail overrode HEDGE -> HOLD because active vault exposure is 0 HBAR.]`
        : underweightUnwindBlocked
        ? `${decision.reasoning} [Code guardrail overrode DE_RISK_UNWIND -> HOLD because SAUCE reserve is not overweight above target.]`
        : overHedgedCapTriggered
        ? `${decision.reasoning} [Code guardrail overrode HEDGE -> ${effectiveAction} because SAUCE ratio ${currentHedgeRatioPct.toFixed(1)}% exceeds target cap.]`
        : decision.reasoning
    },
    execution,
    decidedAt: new Date().toISOString()
  };
}

export function buildRootA2aAgentCard(appUrl = "https://clausecover.pages.dev") {
  return {
    name: "ClauseCover Protocol",
    description:
      "Parametric DeFi insurance underwriting and 2-of-3 multi-model claims tribunal across Hedera PolicyVaultV2, Sepolia Uniswap v4, and ENSv2.",
    url: `${appUrl}/`,
    version: "2.2.0",
    ensName: "clausecover.eth",
    protocol: "a2a/1.0",
    capabilities: { streaming: false, pushNotifications: false },
    defaultInputModes: ["application/json", "text/plain"],
    defaultOutputModes: ["application/json", "text/plain"],
    endpoints: {
      mcp: `${appUrl}/api/mcp`,
      rfq: `${appUrl}/api/rfq`,
      tribunal: `${appUrl}/api/tribunal/evaluate`,
      treasuryHedge: `${appUrl}/api/hedera/agent-hedge`,
      ensResolve: `${appUrl}/api/ens/resolve`
    },
    skills: [
      {
        id: "quote_parametric_clause",
        name: "Quote Parametric DeFi Clause",
        description: "Runs 3 competing AI underwriter desks (Anthropic, OpenAI, DeepSeek) using live ENSv2 risk_loading parameters.",
        tags: ["defi", "insurance", "rfq", "ensv2", "hedera"]
      },
      {
        id: "adjudicate_claim",
        name: "Adjudicate Parametric Claim",
        description: "Runs 2-of-3 code-gated verbatim adjudication against allowlisted HTTPS sources with anti-injection checks.",
        tags: ["claims", "tribunal", "security", "hedera-hcs", "uniswap-v4"]
      },
      {
        id: "autonomous_treasury_hedge",
        name: "Autonomous Hedera SaucerSwap V2 Rebalancer",
        description: "Evaluates live PolicyVaultV2 active exposure, SAUCE reserve ratio, and SaucerSwap V2 pools to execute bidirectional HEDGE / HOLD / DE_RISK_UNWIND.",
        tags: ["treasury", "hedging", "saucerswap", "hedera", "autonomous-agent"]
      }
    ],
    agents: UNDERWRITER_DESKS.map((d) => ({
      id: d.id,
      name: d.name,
      ensName: d.ensName,
      erc8004AgentId: d.erc8004AgentId,
      cardUrl: `${appUrl}/api/agents/${d.id}/a2a.json`,
      registrationUrl: `${appUrl}/api/agents/${d.id}/registration.json`
    }))
  };
}

export function buildDeskA2aAgentCard(deskId, appUrl = "https://clausecover.pages.dev") {
  const desk = UNDERWRITER_DESKS.find((d) => d.id === deskId);
  if (!desk) return null;
  return {
    name: desk.name,
    description: desk.strategy,
    url: `${appUrl}/`,
    version: "2.2.0",
    ensName: desk.ensName,
    erc8004AgentId: desk.erc8004AgentId,
    model: `${desk.lab}/${desk.model}`,
    riskLoadingMultiplier: desk.riskLoadingMultiplier,
    protocol: "a2a/1.0",
    capabilities: { streaming: false, pushNotifications: false },
    defaultInputModes: ["application/json", "text/plain"],
    defaultOutputModes: ["application/json", "text/plain"],
    endpoints: {
      mcp: `${appUrl}/api/mcp`,
      rfq: `${appUrl}/api/rfq`,
      registration: `${appUrl}/api/agents/${desk.id}/registration.json`
    },
    skills: [
      {
        id: "underwrite_clause",
        name: `${desk.name} Underwriting`,
        description: `Quotes verifiable DeFi parametric clauses with ${desk.riskLoadingMultiplier}x ENSv2 risk loading.`,
        tags: ["underwriting", "defi", "ensv2", "erc-8004"]
      }
    ]
  };
}

export function buildMcpManifest(appUrl = "https://clausecover.pages.dev") {
  return {
    name: "clausecover-mcp",
    version: "2.2.0",
    protocolVersion: "2024-11-05",
    ensName: "clausecover.eth",
    endpoint: `${appUrl}/api/mcp`,
    transport: "json-rpc-2.0-http",
    tools: [
      {
        name: "resolve_ens_agent",
        description:
          "Resolves any ClauseCover ENSv2 name (root, agent subname, or policy subname) live on Sepolia UniversalResolver including ENSIP-25/26/28/31 records and live cryptographic verification.",
        inputSchema: {
          type: "object",
          properties: { name: { type: "string", default: "actuary.clausecover.eth" } }
        }
      },
      {
        name: "get_vault_status",
        description:
          "Returns live Hedera PolicyVaultV2 active exposure, isolated gas tank balance, and Sepolia Uniswap v4 ClauseCoverHook fee regime.",
        inputSchema: { type: "object", properties: {} }
      },
      {
        name: "quote_clause",
        description: "Runs a live 3-lab underwriting RFQ using ENSv2 risk_loading records.",
        inputSchema: {
          type: "object",
          required: ["clauseText"],
          properties: {
            clauseText: { type: "string" },
            payoutHbar: { type: "number", default: 0.25 },
            durationSec: { type: "integer", default: 86400 },
            allowedDomains: { type: "array", items: { type: "string" } },
            snapshotProposalId: { type: "string", description: "Optional Snapshot proposal ID for live governance telemetry" }
          }
        }
      }
    ]
  };
}
