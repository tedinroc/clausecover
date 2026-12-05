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
const MAX_AUTONOMOUS_HEDGE_HBAR = 0.02;

const SAUCERSWAP_ROUTER_ABI = parseAbi([
  "function exactInput((bytes path, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum) params) payable returns (uint256 amountOut)"
]);

const HedgeDecisionSchema = z.object({
  action: z.enum(["HEDGE", "HOLD"]),
  hedge_hbar: z.coerce.number().finite().min(0).max(MAX_AUTONOMOUS_HEDGE_HBAR).catch(0.02),
  slippage_bps: z.coerce.number().int().min(50).max(500).catch(200),
  risk_assessment: z.enum(["LOW", "ELEVATED", "HIGH"]).catch("ELEVATED"),
  reasoning: z.coerce.string().transform((s) => s.slice(0, 400)).catch("Exposure warrants partial WHBAR-to-SAUCE hedge.")
});

/**
 * Autonomous AI Treasury Hedge Agent for Hedera PolicyVaultV2.
 * Reads live active collateral exposure, isolated gas tank reserve, and SaucerSwap V2 WHBAR/SAUCE pool state,
 * reasons via Anthropic/OpenAI whether to hedge or hold, enforces hard notional guardrails (<= 0.02 HBAR),
 * and executes a real SaucerSwap V2 exactInput swap on Hedera Testnet (0.0.1414040) when action === "HEDGE".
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
  const poolSummary = saucerSwapTelemetry?.canonicalSummary || "SaucerSwap V2 WHBAR/SAUCE 0.30% pool active on Hedera Testnet";

  const systemPrompt = [
    "You are ClauseCover Treasury Risk Agent (actuary.clausecover.eth, ERC-8004 #267) managing Hedera PolicyVaultV2 collateral risk.",
    "Evaluate live vault exposure and SaucerSwap V2 liquidity. Decide whether to execute a small HBAR-to-SAUCE hedge (up to 0.02 HBAR per cycle) or HOLD.",
    "Return ONLY raw JSON (no markdown):",
    "{",
    '  "action": "HEDGE" | "HOLD",',
    '  "hedge_hbar": number (0.005 to 0.02 if HEDGE, else 0),',
    '  "slippage_bps": integer (50 to 300),',
    '  "risk_assessment": "LOW" | "ELEVATED" | "HIGH",',
    '  "reasoning": string (1-2 concise sentences citing exposure and pool conditions)',
    "}",
    "Rule: If activeExposureHbar >= 0.15, recommend HEDGE with 0.01 to 0.02 HBAR and 200 bps slippage guard. If activeExposureHbar < 0.15, recommend HOLD."
  ].join("\n");

  const userPrompt = [
    `Live Hedera PolicyVaultV2 State:`,
    `- Active Locked Exposure: ${exposure.toFixed(4)} HBAR`,
    `- Isolated Gas Tank: ${gasTank.toFixed(4)} HBAR`,
    `- Total Policies Bound: ${totalPoliciesBound}`,
    `- SaucerSwap V2 Telemetry: ${poolSummary}`,
    `- Hard Code Guardrail: max ${MAX_AUTONOMOUS_HEDGE_HBAR} HBAR per autonomous execution`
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
  } catch (e) {
    // Fallback to second independent provider if first times out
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
    decision = {
      action: exposure >= 0.15 ? "HEDGE" : "HOLD",
      hedge_hbar: exposure >= 0.15 ? 0.015 : 0,
      slippage_bps: 200,
      risk_assessment: exposure >= 0.15 ? "ELEVATED" : "LOW",
      reasoning:
        exposure >= 0.15
          ? `Active exposure (${exposure.toFixed(4)} HBAR) exceeds 0.15 HBAR threshold; executing bounded 0.015 HBAR WHBAR->SAUCE hedge.`
          : `Active exposure (${exposure.toFixed(4)} HBAR) is below 0.15 HBAR threshold; holding HBAR collateral.`
    };
  }

  // Enforce hard code cap regardless of LLM output
  const cappedHbar =
    decision.action === "HEDGE"
      ? Math.min(MAX_AUTONOMOUS_HEDGE_HBAR, Math.max(0.005, Number(decision.hedge_hbar || 0.015)))
      : 0;

  let execution = null;
  if (decision.action === "HEDGE" && executeSwap && deployerPrivateKey) {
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
    const rcpt = await publicClient.waitForTransactionReceipt({ hash: txHash });
    if (rcpt.status !== "success") {
      throw new Error(`SaucerSwap V2 autonomous hedge reverted (tx=${txHash})`);
    }
    execution = {
      executed: true,
      routerContractId: "0.0.1414040",
      routerEvmAddress: SAUCERSWAP_V2_ROUTER,
      pair: "WHBAR -> SAUCE (0.30%)",
      amountInHbar: cappedHbar.toFixed(4),
      expectedSauceOut: (Number(sim.result) / 1e6).toFixed(4),
      minSauceOut: (Number(minOut) / 1e6).toFixed(4),
      slippageBps: Number(slip),
      gasUsed: rcpt.gasUsed.toString(),
      txHash,
      hashscanTxUrl: `https://hashscan.io/testnet/transaction/${txHash}`
    };
  }

  return {
    agent: {
      ensName: "actuary.clausecover.eth",
      erc8004AgentId: 267,
      lab: llmRes?.lab || "Deterministic Guardrail",
      model: llmRes?.model || "fallback-rule",
      latencyMs: llmRes?.latencyMs || 0
    },
    vaultSnapshot: {
      activeExposureHbar: exposure.toFixed(4),
      availableGasTankHbar: gasTank.toFixed(4),
      totalPoliciesBound
    },
    guardrails: {
      maxNotionalHbar: MAX_AUTONOMOUS_HEDGE_HBAR,
      enforcedNotionalHbar: cappedHbar
    },
    decision: {
      action: decision.action,
      hedgeHbar: cappedHbar,
      slippageBps: decision.slippage_bps,
      riskAssessment: decision.risk_assessment,
      reasoning: decision.reasoning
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
    version: "2.1.0",
    ensName: "clausecover.eth",
    protocol: "a2a/1.0",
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
        description: "Runs 3 competing AI underwriter desks (Anthropic, OpenAI, DeepSeek) using live ENSv2 risk_loading parameters."
      },
      {
        id: "adjudicate_claim",
        name: "Adjudicate Parametric Claim",
        description: "Runs 2-of-3 code-gated verbatim adjudication against allowlisted HTTPS sources with anti-injection checks."
      },
      {
        id: "autonomous_treasury_hedge",
        name: "Autonomous Hedera SaucerSwap V2 Hedge",
        description: "Evaluates live PolicyVaultV2 active exposure and executes bounded WHBAR->SAUCE hedges on SaucerSwap V2."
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
    version: "2.1.0",
    ensName: desk.ensName,
    erc8004AgentId: desk.erc8004AgentId,
    model: `${desk.lab}/${desk.model}`,
    riskLoadingMultiplier: desk.riskLoadingMultiplier,
    protocol: "a2a/1.0",
    endpoints: {
      mcp: `${appUrl}/api/mcp`,
      rfq: `${appUrl}/api/rfq`,
      registration: `${appUrl}/api/agents/${desk.id}/registration.json`
    },
    skills: [
      {
        id: "underwrite_clause",
        name: `${desk.name} Underwriting`,
        description: `Quotes verifiable DeFi parametric clauses with ${desk.riskLoadingMultiplier}x ENSv2 risk loading.`
      }
    ]
  };
}

export function buildMcpManifest(appUrl = "https://clausecover.pages.dev") {
  return {
    name: "clausecover-mcp",
    version: "2.1.0",
    protocolVersion: "2024-11-05",
    ensName: "clausecover.eth",
    endpoint: `${appUrl}/api/mcp`,
    transport: "json-rpc-2.0-http",
    tools: [
      {
        name: "resolve_ens_agent",
        description: "Resolves any ClauseCover ENSv2 name (root, agent subname, or policy subname) live on Sepolia UniversalResolver including ENSIP-25/26/28/31 records.",
        inputSchema: {
          type: "object",
          properties: { name: { type: "string", default: "actuary.clausecover.eth" } }
        }
      },
      {
        name: "get_vault_status",
        description: "Returns live Hedera PolicyVaultV2 active exposure, isolated gas tank balance, and Sepolia Uniswap v4 ClauseCoverHook fee regime.",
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
