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
export const TREASURY_ACCOUNT_ID = "0.0.11694773";
const MAX_AUTONOMOUS_HEDGE_HBAR = 0.02;

const SAUCERSWAP_ROUTER_ABI = parseAbi([
  "function exactInput((bytes path, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum) params) payable returns (uint256 amountOut)"
]);

const HedgeDecisionSchema = z.object({
  action: z.enum(["HEDGE", "HOLD", "DE_RISK_HOLD"]),
  hedge_hbar: z.coerce.number().finite().min(0).max(MAX_AUTONOMOUS_HEDGE_HBAR).catch(0),
  slippage_bps: z.coerce.number().int().min(50).max(500).catch(200),
  risk_assessment: z.enum(["LOW", "ELEVATED", "HIGH"]).catch("ELEVATED"),
  reasoning: z.coerce
    .string()
    .transform((s) => s.slice(0, 420))
    .catch("Evaluated live vault exposure, current SAUCE hedge ratio, and SaucerSwap V2 pool conditions.")
});

/**
 * Fetches live Hedera Mirror Node treasury HBAR + SAUCE (0.0.1183558) inventory so the AI Treasury Agent
 * reasons over real portfolio balances and hedge ratios instead of blindly executing fixed-rule swaps.
 */
export async function fetchHederaTreasuryPortfolio(accountId = TREASURY_ACCOUNT_ID) {
  const mirror = "https://testnet.mirrornode.hedera.com";
  try {
    const [acctRes, tokRes] = await Promise.all([
      fetch(`${mirror}/api/v1/accounts/${encodeURIComponent(accountId)}`, { signal: AbortSignal.timeout(6_000) }),
      fetch(`${mirror}/api/v1/accounts/${encodeURIComponent(accountId)}/tokens?token.id=${SAUCE_TOKEN_ID}`, {
        signal: AbortSignal.timeout(6_000)
      })
    ]);
    if (!acctRes.ok || !tokRes.ok) {
      return {
        ok: false,
        accountId,
        hbarBalance: null,
        sauceBalance: null,
        sauceRaw: null,
        error: `Mirror Node HTTP error (account=${acctRes.status}, tokens=${tokRes.status})`
      };
    }
    const acctJson = await acctRes.json();
    const tokJson = await tokRes.json();
    const hbarTinybars = Number(acctJson?.balance?.balance ?? NaN);
    if (!Number.isFinite(hbarTinybars)) {
      return { ok: false, accountId, hbarBalance: null, sauceBalance: null, sauceRaw: null, error: "Invalid Mirror Node balance payload" };
    }
    const sauceEntry = Array.isArray(tokJson?.tokens)
      ? tokJson.tokens.find((t) => t.token_id === SAUCE_TOKEN_ID) || tokJson.tokens[0]
      : null;
    const sauceRaw = Number(sauceEntry?.balance ?? 0);
    return {
      ok: true,
      accountId,
      hbarBalance: hbarTinybars / 1e8,
      sauceBalance: sauceRaw / 1e6,
      sauceRaw
    };
  } catch (err) {
    return {
      ok: false,
      accountId,
      hbarBalance: null,
      sauceBalance: null,
      sauceRaw: null,
      error: err.message
    };
  }
}

/**
 * Autonomous AI Treasury Risk & Hedge Agent for Hedera PolicyVaultV2.
 * Reads live vault exposure, isolated gas tank reserve, Mirror Node SAUCE & HBAR inventory,
 * SaucerSwap V2 USDC/DAI peg deviation and WHBAR/SAUCE liquidity/spot, computes live hedge ratio vs
 * dynamic target band, lets an LLM autonomously decide HEDGE / HOLD / DE_RISK_HOLD, enforces hard
 * code guardrails (<= 0.02 HBAR, spot-anchored slippage cap), and executes a live SaucerSwap V2 swap
 * when HEDGE is selected.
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
    telemetryHealthy && exposure > 0 ? (sauceValueInHbar / exposure) * 100 : telemetryHealthy ? 0 : null;

  // Reference reserve diversification band (25% base, +10% if USDC/DAI stress >= 20 bps, +10% if exposure >= 0.40 HBAR, max 50%)
  const targetHedgeRatioPct = Math.min(
    50,
    25 + ((usdcDaiDeviationBps ?? 0) >= 20 ? 10 : 0) + (exposure >= 0.4 ? 10 : 0)
  );
  const hedgeGapHbar =
    telemetryHealthy ? Math.max(0, (targetHedgeRatioPct / 100) * exposure - sauceValueInHbar) : 0;

  const systemPrompt = [
    "You are ClauseCover Treasury Risk Agent (actuary.clausecover.eth, ERC-8004 #267) managing Hedera PolicyVaultV2 treasury reserve diversification on SaucerSwap V2.",
    "Weigh ALL live on-chain signals together: active locked HBAR policy exposure, Mirror Node SAUCE & HBAR reserve balances, current SAUCE reserve ratio vs the reference target band, USDC/DAI stablecoin peg stress, WHBAR/SAUCE pool liquidity/unlock state, and HIP-1215 gas tank headroom.",
    "Use your own risk judgment to choose one action:",
    '- "HEDGE": diversify a prudent slice (0.005 to 0.02 HBAR) into SAUCE when reserve allocation sits materially below the risk-adjusted target band, pool liquidity is unlocked, and gas/HBAR buffers are healthy.',
    '- "HOLD": keep current reserves unchanged when allocation is reasonably balanced, exposure is low, or telemetry/gas headroom warrants caution.',
    '- "DE_RISK_HOLD": halt further buys and flag an unwind review when SAUCE concentration exceeds the target band or pool conditions look stressed.',
    "Return ONLY raw JSON (no markdown):",
    "{",
    '  "action": "HEDGE" | "HOLD" | "DE_RISK_HOLD",',
    '  "hedge_hbar": number (0.005 to 0.02 if HEDGE, else 0),',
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
    `- Current SAUCE Reserve Ratio: ${currentHedgeRatioPct !== null ? `${currentHedgeRatioPct.toFixed(1)}%` : "UNAVAILABLE"} vs Reference Target: ${targetHedgeRatioPct.toFixed(1)}% (Gap: ${hedgeGapHbar.toFixed(4)} HBAR)`,
    `- Live SaucerSwap V2 USDC/DAI Spot: ${usdcDaiSpot > 0 ? usdcDaiSpot.toFixed(4) : "unavailable"} (Peg Deviation: ${usdcDaiDeviationBps !== null ? `${usdcDaiDeviationBps} bps` : "unavailable"})`,
    `- Live SaucerSwap V2 WHBAR/SAUCE Spot: ${whbarSauceSpot > 0 ? whbarSauceSpot.toFixed(4) : "UNAVAILABLE"} SAUCE/HBAR (Unlocked: ${whbarSauceUnlocked})`,
    `- Total Vault Policies Bound: ${totalPoliciesBound}`,
    `- SaucerSwap Summary: ${poolSummary}`,
    `- Hard Code Guardrail: fail-closed if Mirror Node or slot0 unavailable; max ${MAX_AUTONOMOUS_HEDGE_HBAR} HBAR per execution; slippage 50-500 bps`
  ].join("\n");

  let llmRes = null;
  let decision = null;
  try {
    llmRes = await callFrontierModel({
      provider: "anthropic",
      systemPrompt,
      userPrompt,
      sessionId: `clausecover-hedge-${crypto.randomUUID().slice(0, 8)}`,
      apiKey,
      maxTokens: 1024
    });
    const parsed = HedgeDecisionSchema.safeParse(llmRes.parsed);
    if (parsed.success) decision = parsed.data;
  } catch {
    try {
      llmRes = await callFrontierModel({
        provider: "openai",
        systemPrompt,
        userPrompt,
        sessionId: `clausecover-hedge-${crypto.randomUUID().slice(0, 8)}`,
        apiKey,
        maxTokens: 1024
      });
      const parsed = HedgeDecisionSchema.safeParse(llmRes.parsed);
      if (parsed.success) decision = parsed.data;
    } catch {}
  }

  if (!decision) {
    if (!telemetryHealthy) {
      decision = {
        action: "HOLD",
        hedge_hbar: 0,
        slippage_bps: 200,
        risk_assessment: "ELEVATED",
        reasoning: "Fail-closed: live Hedera Mirror Node inventory or SaucerSwap V2 slot0 spot is unavailable or locked; halting autonomous swaps."
      };
    } else if (currentHedgeRatioPct > targetHedgeRatioPct + 10) {
      decision = {
        action: "DE_RISK_HOLD",
        hedge_hbar: 0,
        slippage_bps: 200,
        risk_assessment: (usdcDaiDeviationBps ?? 0) >= 20 ? "HIGH" : "ELEVATED",
        reasoning: `Current SAUCE reserve ratio (${currentHedgeRatioPct.toFixed(1)}%) exceeds target (${targetHedgeRatioPct.toFixed(1)}%); holding and flagging unwind review.`
      };
    } else if (exposure > 0.05 && hedgeGapHbar >= 0.005) {
      const sized = Math.min(MAX_AUTONOMOUS_HEDGE_HBAR, Math.max(0.005, Number(hedgeGapHbar.toFixed(3))));
      decision = {
        action: "HEDGE",
        hedge_hbar: sized,
        slippage_bps: 200,
        risk_assessment: (usdcDaiDeviationBps ?? 0) >= 20 ? "HIGH" : "ELEVATED",
        reasoning: `Current SAUCE reserve ratio (${currentHedgeRatioPct.toFixed(1)}%) sits below target (${targetHedgeRatioPct.toFixed(1)}%) across ${exposure.toFixed(4)} HBAR exposure; rebalancing ${sized.toFixed(4)} HBAR into SAUCE.`
      };
    } else {
      decision = {
        action: "HOLD",
        hedge_hbar: 0,
        slippage_bps: 150,
        risk_assessment: "LOW",
        reasoning: `Current SAUCE reserve ratio (${currentHedgeRatioPct.toFixed(1)}%) is within target band (${targetHedgeRatioPct.toFixed(1)}%); holding existing allocation.`
      };
    }
  }

  // Enforce hard code guardrails regardless of LLM output (fail-closed on missing telemetry or over-hedged cap)
  const telemetryFailClosed = !telemetryHealthy && decision.action === "HEDGE";
  const overHedgedCapTriggered =
    telemetryHealthy && currentHedgeRatioPct > targetHedgeRatioPct + 15 && decision.action === "HEDGE";
  const effectiveAction = telemetryFailClosed
    ? "HOLD"
    : overHedgedCapTriggered
    ? "DE_RISK_HOLD"
    : decision.action;
  const cappedHbar =
    effectiveAction === "HEDGE"
      ? Math.min(MAX_AUTONOMOUS_HEDGE_HBAR, Math.max(0.005, Number(decision.hedge_hbar || 0.01)))
      : 0;

  let execution = null;
  if (effectiveAction === "HEDGE" && executeSwap && deployerPrivateKey) {
    try {
      const cleanKey = normalizePrivateKey(deployerPrivateKey);
      const account = privateKeyToAccount(cleanKey);
      const transport = http("https://testnet.hashio.io/api");
      const publicClient = createPublicClient({ chain: HEDERA_TESTNET_CHAIN, transport });
      const walletClient = createWalletClient({ account, chain: HEDERA_TESTNET_CHAIN, transport });

      const amountInTinybars = BigInt(Math.round(cappedHbar * 1e8));
      const valueWeibars = amountInTinybars * 10_000_000_000n;
      const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
      const swapPath = encodePacked(["address", "uint24", "address"], [WHBAR_EVM, 3000, SAUCE_EVM]);

      const sim = await publicClient.simulateContract({
        account: account.address,
        address: SAUCERSWAP_V2_ROUTER,
        abi: SAUCERSWAP_ROUTER_ABI,
        functionName: "exactInput",
        args: [{ path: swapPath, recipient: account.address, deadline, amountIn: amountInTinybars, amountOutMinimum: 0n }],
        value: valueWeibars
      });

      // Spot-anchored sanity check against pool slot0 spot price (prevents executing into severely manipulated pool state)
      const simSauceOut = Number(sim.result) / 1e6;
      if (whbarSauceSpot > 0) {
        const spotExpectedSauce = cappedHbar * whbarSauceSpot;
        const deviation = Math.abs(simSauceOut - spotExpectedSauce) / spotExpectedSauce;
        if (deviation > 0.15) {
          throw new Error(
            `Simulated swap output (${simSauceOut.toFixed(4)} SAUCE) deviated ${(deviation * 100).toFixed(1)}% from slot0 spot reference (${spotExpectedSauce.toFixed(4)} SAUCE)`
          );
        }
      }

      const slip = BigInt(Math.min(500, Math.max(50, decision.slippage_bps || 200)));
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
        throw new Error(`SaucerSwap V2 autonomous hedge reverted (tx=${txHash})`);
      }

      // Check actual post-trade SAUCE balance delta via Mirror Node (allow brief indexing lag, up to 2 polls)
      let actualSauceReceived = null;
      if (portfolioBefore.ok) {
        for (let attempt = 0; attempt < 2; attempt++) {
          await new Promise((r) => setTimeout(r, attempt === 0 ? 2500 : 2000));
          const portfolioAfter = await fetchHederaTreasuryPortfolio(TREASURY_ACCOUNT_ID).catch(() => null);
          if (portfolioAfter?.ok && portfolioAfter.sauceBalance > sauceBalance) {
            actualSauceReceived = Number((portfolioAfter.sauceBalance - sauceBalance).toFixed(4));
            break;
          }
        }
      }

      execution = {
        executed: true,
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
    } catch (swapErr) {
      execution = {
        executed: false,
        routerContractId: "0.0.1414040",
        error: swapErr.message
      };
    }
  }

  return {
    agent: {
      ensName: "actuary.clausecover.eth",
      erc8004AgentId: 267,
      lab: llmRes?.lab || "Deterministic Guardrail",
      model: llmRes?.model || "inventory-ratio-guardrail",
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
      usdcDaiSpot: usdcDaiSpot > 0 ? Number(usdcDaiSpot.toFixed(4)) : null,
      usdcDaiDeviationBps,
      whbarSauceSpot: whbarSauceSpot > 0 ? Number(whbarSauceSpot.toFixed(4)) : null
    },
    guardrails: {
      maxNotionalHbar: MAX_AUTONOMOUS_HEDGE_HBAR,
      enforcedNotionalHbar: cappedHbar,
      telemetryFailClosed,
      overHedgedCapTriggered
    },
    decision: {
      action: effectiveAction,
      hedgeHbar: cappedHbar,
      slippageBps: decision.slippage_bps,
      riskAssessment: decision.risk_assessment,
      reasoning: telemetryFailClosed
        ? `${decision.reasoning} [Fail-closed guardrail overrode HEDGE -> HOLD because live Mirror Node inventory or SaucerSwap V2 slot0 spot is unavailable.]`
        : overHedgedCapTriggered
        ? `${decision.reasoning} [Code guardrail overrode HEDGE -> DE_RISK_HOLD because SAUCE ratio ${currentHedgeRatioPct.toFixed(1)}% exceeds target cap.]`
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
    defaultInputModes: ["application/json", "text/plain"],
    defaultOutputModes: ["application/json", "text/plain"],
    capabilities: { streaming: false, pushNotifications: false },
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
        name: "Autonomous Hedera SaucerSwap V2 Hedge",
        description: "Evaluates live PolicyVaultV2 active exposure, SAUCE inventory ratio, and SaucerSwap V2 pools to decide HEDGE/HOLD/DE_RISK_HOLD.",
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
            allowedDomains: { type: "array", items: { type: "string" } }
          }
        }
      }
    ]
  };
}
