/**
 * Sanctioned OpenCode Go Multi-Lab LLM Gateway
 * Supports independent frontier labs across Anthropic Messages, OpenAI Responses,
 * OpenAI Chat Completions, and Google GenerateContent protocols.
 */

const USER_AGENT = "clausecover-agent/1.0";

export const MODEL_PROFILES = {
  anthropic: {
    lab: "Anthropic",
    model: "claude-haiku-5-5",
    protocol: "anthropic-messages",
    url: "https://opencode.ai/inference/go/anthropic/v1/messages"
  },
  openai: {
    lab: "OpenAI",
    model: "gpt-5.6-luna",
    protocol: "openai-responses",
    url: "https://opencode.ai/inference/go/openai/v1/responses"
  },
  deepseek: {
    lab: "DeepSeek",
    model: "deepseek-v4.1-flash",
    protocol: "openai-chat",
    url: "https://opencode.ai/inference/go/openai/v1/chat/completions"
  },
  zhipu: {
    lab: "ZhipuAI",
    model: "glm-5.3-flash",
    protocol: "openai-chat",
    url: "https://opencode.ai/inference/go/openai/v1/chat/completions"
  },
  google: {
    lab: "Google",
    model: "gemini-4-argon",
    protocol: "google-generate",
    url: "https://opencode.ai/inference/go/google/v1beta/models/gemini-4-argon:generateContent"
  }
};

function extractJson(rawText) {
  const cleaned = String(rawText || "").trim();
  // Try direct parse first
  try {
    return JSON.parse(cleaned);
  } catch {}
  // Strip ```json fences
  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    try {
      return JSON.parse(fenced[1].trim());
    } catch {}
  }
  // Extract first balanced JSON object
  const first = cleaned.indexOf("{");
  const last = cleaned.lastIndexOf("}");
  if (first >= 0 && last > first) {
    return JSON.parse(cleaned.slice(first, last + 1));
  }
  throw new Error(`Invalid JSON from model: ${cleaned.slice(0, 220)}`);
}

export async function callFrontierModel({ provider, systemPrompt, userPrompt, sessionId, apiKey, maxTokens = 2048 }) {
  const key = apiKey || process.env.OPENCODE_GO_API_KEY;
  if (!key) throw new Error("Missing OPENCODE_GO_API_KEY");
  const profile = MODEL_PROFILES[provider];
  if (!profile) throw new Error(`Unknown provider: ${provider}`);

  const t0 = Date.now();
  let rawText = "";
  let httpStatus = 0;

  const baseHeaders = {
    "Content-Type": "application/json",
    "User-Agent": USER_AGENT,
    "x-opencode-session": sessionId || `clausecover-${provider}`
  };

  if (profile.protocol === "anthropic-messages") {
    const r = await fetch(profile.url, {
      method: "POST",
      headers: {
        ...baseHeaders,
        "x-api-key": key,
        "anthropic-version": "2023-06-01"
      },
      body: JSON.stringify({
        model: profile.model,
        max_tokens: maxTokens,
        system: systemPrompt,
        messages: [{ role: "user", content: userPrompt }]
      })
    });
    httpStatus = r.status;
    const j = await r.json();
    if (!r.ok) throw new Error(`${profile.model} HTTP ${r.status}: ${j?.error?.message || JSON.stringify(j).slice(0, 180)}`);
    const textBlock = (j.content || []).find((b) => b.type === "text");
    rawText = textBlock?.text || "";
  } else if (profile.protocol === "openai-responses") {
    const r = await fetch(profile.url, {
      method: "POST",
      headers: {
        ...baseHeaders,
        Authorization: `Bearer ${key}`
      },
      body: JSON.stringify({
        model: profile.model,
        max_output_tokens: maxTokens,
        instructions: systemPrompt,
        input: userPrompt
      })
    });
    httpStatus = r.status;
    const j = await r.json();
    if (!r.ok) throw new Error(`${profile.model} HTTP ${r.status}: ${j?.error?.message || JSON.stringify(j).slice(0, 180)}`);
    rawText =
      j.output_text ||
      j.output?.find((o) => o.type === "message")?.content?.find((c) => c.text)?.text ||
      "";
  } else if (profile.protocol === "openai-chat") {
    const r = await fetch(profile.url, {
      method: "POST",
      headers: {
        ...baseHeaders,
        Authorization: `Bearer ${key}`
      },
      body: JSON.stringify({
        model: profile.model,
        max_tokens: maxTokens,
        temperature: 0,
        reasoning_effort: "low",
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt }
        ]
      })
    });
    httpStatus = r.status;
    const j = await r.json();
    if (!r.ok) throw new Error(`${profile.model} HTTP ${r.status}: ${j?.error?.message || JSON.stringify(j).slice(0, 180)}`);
    rawText = j.choices?.[0]?.message?.content || "";
  } else if (profile.protocol === "google-generate") {
    const r = await fetch(profile.url, {
      method: "POST",
      headers: {
        ...baseHeaders,
        "x-goog-api-key": key,
        Authorization: `Bearer ${key}`
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: `${systemPrompt}\n\n${userPrompt}` }] }]
      })
    });
    httpStatus = r.status;
    const j = await r.json();
    if (!r.ok) throw new Error(`${profile.model} HTTP ${r.status}: ${j?.error?.message || JSON.stringify(j).slice(0, 180)}`);
    rawText = j.candidates?.[0]?.content?.parts?.[0]?.text || "";
  }

  const parsed = extractJson(rawText);
  return {
    provider,
    lab: profile.lab,
    model: profile.model,
    httpStatus,
    latencyMs: Date.now() - t0,
    parsed,
    rawText
  };
}
