import { callFrontierModel } from "./llm-gateway.mjs";

export const UNDERWRITER_DESKS = [
  {
    id: "actuary",
    name: "Actuary Vault",
    ensName: "actuary.clausecover.eth",
    provider: "anthropic",
    lab: "Anthropic",
    model: "claude-haiku-5-5",
    riskLoadingMultiplier: 1.45,
    minPremiumBps: 400, // 4% floor
    capitalHbar: 25.0,
    strategy:
      "Conservative Actuarial Underwriter. Strictly inspects plain-English clauses for ambiguity, missing objective thresholds, or untrusted sources. DECLINES unverifiable/subjective clauses outright. When clear, applies a 1.45x tail-risk reserve loading plus 0.50% capital cost."
  },
  {
    id: "quant",
    name: "QuantDesk Pricer",
    ensName: "quant.clausecover.eth",
    provider: "openai",
    lab: "OpenAI",
    model: "gpt-5.6-luna",
    riskLoadingMultiplier: 1.18,
    minPremiumBps: 250, // 2.5% floor
    capitalHbar: 40.0,
    strategy:
      "Quantitative Market-Implied Underwriter. Anchors event probability strictly to live governance vote tallies, market-implied odds, and time-to-expiry decay. Uses Kelly-criterion risk pricing with tight 1.18x margin for crisp verifiable clauses; declines blatantly ambiguous wording."
  },
  {
    id: "contrarian",
    name: "EventDesk Contrarian",
    ensName: "contrarian.clausecover.eth",
    provider: "deepseek",
    lab: "DeepSeek",
    model: "deepseek-v4.1-flash",
    riskLoadingMultiplier: 1.08,
    minPremiumBps: 200, // 2.0% floor
    capitalHbar: 18.0,
    strategy:
      "Agile Short-Horizon Event Underwriter. Competes aggressively to win RFQs on objective short-duration DeFi and DAO clauses with clear allowlisted primary sources, pricing close to fair value (1.08x margin) while rejecting open-ended subjective clauses."
  }
];

function buildUnderwriterSystemPrompt(desk) {
  return [
    `You are ${desk.name} (${desk.ensName}), an autonomous DeFi parametric insurance underwriter agent.`,
    `Mandate: ${desk.strategy}`,
    `You MUST output ONLY a single raw JSON object (no markdown fences) matching this exact schema:`,
    `{`,
    `  "decision": "QUOTE" | "DECLINE",`,
    `  "verifiability_score": number (0 to 100),`,
    `  "estimated_trigger_probability": number (0.01 to 0.95),`,
    `  "ambiguity_flags": string[] (max 2 short items under 8 words each),`,
    `  "rationale": string (concise 1-2 sentences citing specific clause details or live telemetry),`,
    `  "suggested_edge_bps": number (integer 50 to 1200)`,
    `}`,
    `Rules:`,
    `- If the clause has NO objective verifiable condition (e.g. "if market feels bad", "if vibes drop", or no measurable threshold/event), return decision="DECLINE" with clear ambiguity_flags.`,
    `- Never quote below actuarial solvency; if probability > 0.85, either DECLINE (uninsurable near-certain event) or price honestly.`
  ].join("\n");
}

/**
 * Runs a real live competitive RFQ across all 3 heterogeneous AI Underwriter Labs in parallel!
 * Each agent's final executable premium (in HBAR and bps) is computed transparently from its own
 * LLM probability estimate + its published on-chain risk-loading formula.
 */
export async function runUnderwriterRfq({
  clauseText,
  payoutHbar,
  durationSec,
  allowedDomains = [],
  liveContextText = ""
}) {
  const durationHours = (Number(durationSec) / 3600).toFixed(1);
  const userPrompt = [
    `=== INCOMING PARAMETRIC PROTECTION RFQ ===`,
    `Payout Requested: ${payoutHbar} HBAR (100% locked collateral required)`,
    `Policy Window: ${durationHours} hours`,
    `Allowed Primary Sources: ${allowedDomains.length ? allowedDomains.join(", ") : "Any official public source"}`,
    `Plain-English Trigger Clause:`,
    `"${clauseText}"`,
    liveContextText ? `\nLive Market / Governance Telemetry:\n${liveContextText}` : ""
  ].join("\n");

  const results = await Promise.all(
    UNDERWRITER_DESKS.map(async (desk) => {
      try {
        const res = await callFrontierModel({
          provider: desk.provider,
          systemPrompt: buildUnderwriterSystemPrompt(desk),
          userPrompt,
          sessionId: `clausecover-rfq-${desk.id}`,
          maxTokens: 2048
        });
        const d = res.parsed;
        const prob = Math.min(0.95, Math.max(0.01, Number(d.estimated_trigger_probability || 0.1)));
        const decision = d.decision === "DECLINE" || prob >= 0.9 ? "DECLINE" : "QUOTE";

        // Transparent actuarial formula: fairValue = payout * prob * riskLoading + capitalCost
        const rawRateBps = Math.round(prob * 10_000 * desk.riskLoadingMultiplier + Number(d.suggested_edge_bps || 150));
        const premiumRateBps = Math.min(8_800, Math.max(desk.minPremiumBps, rawRateBps));
        const premiumHbar = Number(((Number(payoutHbar) * premiumRateBps) / 10_000).toFixed(4));
        const protocolFeeHbar = Number((premiumHbar * 0.005).toFixed(5));

        return {
          deskId: desk.id,
          name: desk.name,
          ensName: desk.ensName,
          lab: res.lab,
          model: res.model,
          latencyMs: res.latencyMs,
          decision,
          verifiabilityScore: Number(d.verifiability_score ?? 80),
          estimatedProbability: Number((prob * 100).toFixed(1)),
          riskLoadingMultiplier: desk.riskLoadingMultiplier,
          premiumRateBps: decision === "QUOTE" ? premiumRateBps : null,
          premiumHbar: decision === "QUOTE" ? premiumHbar : null,
          protocolFeeHbar: decision === "QUOTE" ? protocolFeeHbar : null,
          capitalHbar: desk.capitalHbar,
          ambiguityFlags: Array.isArray(d.ambiguity_flags) ? d.ambiguity_flags : [],
          rationale: String(d.rationale || "")
        };
      } catch (err) {
        return {
          deskId: desk.id,
          name: desk.name,
          ensName: desk.ensName,
          lab: desk.lab,
          model: desk.model,
          latencyMs: 0,
          decision: "ERROR",
          error: err.message
        };
      }
    })
  );

  const validQuotes = results
    .filter((r) => r.decision === "QUOTE" && r.premiumHbar != null)
    .sort((a, b) => a.premiumHbar - b.premiumHbar);

  const winner = validQuotes[0] || null;
  const spreadBps =
    validQuotes.length >= 2
      ? validQuotes[validQuotes.length - 1].premiumRateBps - validQuotes[0].premiumRateBps
      : 0;

  return {
    quotedAt: new Date().toISOString(),
    payoutHbar: Number(payoutHbar),
    durationSec: Number(durationSec),
    quotes: results,
    winningDesk: winner,
    competitiveSpreadBps: spreadBps,
    allDeclined: validQuotes.length === 0
  };
}
