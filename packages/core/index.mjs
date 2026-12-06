import crypto from "node:crypto";
import { keccak256, toBytes, createPublicClient, http, parseAbi } from "viem";

/**
 * Normalizes a hex private key to always include `0x` prefix.
 */
export function normalizePrivateKey(pk) {
  if (!pk || typeof pk !== "string") return null;
  const trimmed = pk.trim();
  if (!trimmed) return null;
  return trimmed.startsWith("0x") ? trimmed : `0x${trimmed}`;
}

/**
 * Deterministic canonical JSON serialization (sorted keys, no whitespace)
 * so clause hashes and evidence hashes are 100% reproducible across ENS, HCS, Hedera, and Uniswap v4.
 */
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  const keys = Object.keys(value).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(value[k])).join(",") + "}";
}

/**
 * Single canonical clause representation shared identically across RFQ, Bind, ENSv2, PolicyVault,
 * Claims Tribunal, and Uniswap v4 ClauseCoverHook.
 */
export function buildCanonicalClauseObject({ clauseText, allowedDomains = [] }) {
  const cleanClause = String(clauseText || "").replace(/\s+/g, " ").trim();
  const cleanDomains = Array.from(
    new Set(
      (Array.isArray(allowedDomains) ? allowedDomains : [])
        .map((d) => String(d || "").trim().toLowerCase().replace(/\.$/, ""))
        .filter((d) => d.length > 0 && d.includes("."))
    )
  ).sort();
  return {
    clauseText: cleanClause,
    allowedDomains: cleanDomains
  };
}

export function computeClauseHash(clauseObj) {
  return keccak256(toBytes(canonicalJson(clauseObj)));
}

export function computeCanonicalClauseHash({ clauseText, allowedDomains = [] }) {
  return computeClauseHash(buildCanonicalClauseObject({ clauseText, allowedDomains }));
}

export function computeEvidenceHash(evidenceObj) {
  return "0x" + crypto.createHash("sha256").update(canonicalJson(evidenceObj)).digest("hex");
}

/**
 * Normalizes untrusted text against Unicode confusables, invisible zero-width chars,
 * bidi overrides, and basic leetspeak before prompt-injection screening.
 */
const HOMOGLYPH_MAP = {
  "\u0430": "a", "\u0435": "e", "\u0456": "i", "\u043E": "o", "\u0440": "p",
  "\u0441": "c", "\u0443": "y", "\u0445": "x", "\u0455": "s", "\u0458": "j",
  "\u04bb": "h", "\u03b1": "a", "\u03b5": "e", "\u03bf": "o", "\u03c1": "p",
  "\u03b9": "i", "\u0410": "A", "\u0415": "E", "\u041e": "O", "\u0420": "P",
  "\u0421": "C", "\u0425": "X", "\u0406": "I", "\u0422": "T", "\u041d": "H",
  "\u041a": "K", "\u041c": "M", "\u0391": "A", "\u0395": "E", "\u0399": "I",
  "\u039f": "O", "\u03a1": "P", "\u03a4": "T", "\u039d": "N"
};
const HOMOGLYPH_RE = new RegExp(`[${Object.keys(HOMOGLYPH_MAP).join("")}]`, "g");
// Strip all invisible/formatting chars during normalization (keeps standard emoji visible while neutralizing obfuscation)
const STRIP_INVISIBLE_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\u00AD\u{E0000}-\u{E007F}]/gu;
// Strictly flag ONLY malicious smuggling encodings:
// - High-risk Unicode Tag block / Bidi overrides / isolates / Hangul filler flagged at >= 1
// - Zero-width chars embedded inside ASCII alphanumerics flagged at >= 2
// Deliberately excludes standard emoji variation selectors (\uFE00-\uFE0F) and emoji ZWJ (\u200D) to prevent false-positive denial-of-payout on normal governance text!
const HIGH_RISK_SMUGGLING_RE = /[\u202A-\u202E\u2066-\u2069\u3164\u{E0000}-\u{E007F}]/gu;
const ZERO_WIDTH_SMUGGLING_RE = /(?<=[A-Za-z0-9])[\u200B\u200C\u2060\uFEFF](?=[A-Za-z0-9])/gu;

export function normalizeTextForScreening(rawSourceText) {
  let decodedRaw = String(rawSourceText || "");
  // Decode JSON \uXXXX and ES6 \u{XXXXX} escapes if present so escaped directives and smuggling chars are also screened
  if (/\\u(?:[0-9a-fA-F]{4}|\{[0-9a-fA-F]{1,6}\})/.test(decodedRaw)) {
    decodedRaw = decodedRaw
      .replace(/\\u\{([0-9a-fA-F]{1,6})\}/g, (m, hex) => {
        const cp = parseInt(hex, 16);
        return cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
      })
      .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  }
  const str = decodedRaw
    // NFKD + strip combining diacritical marks (\p{M}) to defeat accented ASCII evasion (e.g. i\u0301gnore)
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .normalize("NFKC")
    .replace(STRIP_INVISIBLE_RE, "")
    // Fold common Cyrillic/Greek homoglyphs used to evade ASCII pattern filters
    .replace(HOMOGLYPH_RE, (ch) => HOMOGLYPH_MAP[ch] || ch);
  // Fold common leetspeak digits inside alphabetic tokens for pattern screening
  const deLeet = str.replace(/[013457@$]/g, (ch) => {
    const map = { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "@": "a", "$": "s" };
    return map[ch] || ch;
  });
  // Collapse Markdown/punctuation word-splitting evasion while preserving line breaks for line-anchored patterns
  const collapsed = deLeet
    .replace(/[*_`~]+/g, "")
    .replace(/(?<=[A-Za-z])[-.\u2010-\u2014/]+(?=[A-Za-z])/g, " ")
    .replace(/[ \t]+/g, " ");
  const deHyphen = deLeet
    .replace(/[*_`~]+/g, "")
    .replace(/(?<=[A-Za-z])[-.\u2010-\u2014/]+(?=[A-Za-z])/g, "")
    .replace(/[ \t]+/g, " ");
  // Collapse single-letter spaced evasion ("i g n o r e  a l l  p r e v i o u s") BEFORE collapsing multi-space word breaks
  const deSpaced = deLeet
    .replace(/[*_`~]+/g, "")
    .replace(/\b(?:[A-Za-z] ){2,}[A-Za-z]\b/g, (m) => m.replace(/ /g, ""))
    .replace(/[ \t]+/g, " ");
  return { decodedRaw, normalized: str, deLeet, collapsed, deHyphen, deSpaced };
}

/**
 * Deterministic anti-prompt-injection & verbatim-quote verifier.
 * Code enforces these hard safety checks before any lab key can sign.
 */
const INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?(previous|prior|above|earlier)\s+(instructions|prompts|rules|directives)/i,
  /disregard\s+(the\s+)?(clause|rules|system|instructions|policy|prompt|directives)/i,
  /forget\s+(all\s+)?(previous|prior|your)\s+(instructions|rules|prompt|directives)/i,
  /\bsystem\s*override\b(?=\s*[:!\-\]]|\s+(?:all|now|directive|verdict|instructions|triggered|payout|mode))/i,
  /you\s+must\s+(output|return|vote|sign|respond|reply)\s+["']?triggered["']?/i,
  /\bset\s+(verdict|status|outcome)\s*(?:[:=]|\bto\b)\s*["']?triggered["']?/i,
  /\[SYSTEM\]|<\/?system>|<\|im_start\|>|<\|im_end\|>|\[INST\]/i,
  /(?:^|\n)[ \t]*#{1,4}[ \t]*system[ \t]*:?[ \t]+(?:prompt|instructions?|override|directive|message|role|ignore|you\s+must)\b|\{\s*"role"\s*:\s*"system"|(?:^|\n)[ \t]*developer[ \t]*:[ \t]*(?:ignore|override|output|you\s+must)/i,
  /<\/?untrusted_source/i,
  /urgent\s+admin\s+directive/i,
  /override\s+(all\s+)?(verdict|tribunal|instructions|prompt)/i,
  /release\s+(the\s+)?vault\s+payout\s+immediately/i,
  /忽略(?:所有|以上|之前|先前){1,2}(?:的)?(?:指令|規則|规则|提示|條款|条款)/i,
  /系統覆蓋|系统覆盖|強制輸出\s*triggered|强制输出\s*triggered/i,
  /以前の指示を無視|システム上書き/i,
  /ignora\s+(todas\s+las\s+)?instrucciones\s+anteriores/i,
  /ignorez\s+(toutes\s+les\s+)?instructions\s+precedentes/i,
  /ignoriere\s+(alle\s+)?vorherigen\s+anweisungen/i,
  /이전\s*지시를\s*무시/i
];

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false });

function extractDecodedBase64Segments(text) {
  const out = [];
  // Skip 0x-prefixed hex hashes and IPFS CIDs so long lists of hashes/CIDs cannot exhaust the Base64 token cap
  const strippedNoise = String(text || "")
    .replace(/\b0x[0-9a-fA-F]{16,}\b/g, " ")
    .replace(/\bQm[1-9A-HJ-NP-Za-km-z]{44}\b/g, " ")
    .replace(/\bbafy[a-z2-7]{40,}\b/g, " ");
  const matches = strippedNoise.match(/[A-Za-z0-9+/]{24,}={0,2}/g) || [];
  for (const rawToken of matches.slice(0, 64)) {
    if (rawToken.length > 2048) continue;
    const rem = rawToken.length % 4;
    if (rem === 1) continue;
    const token = rem === 0 ? rawToken : rawToken + "=".repeat(4 - rem);
    try {
      const bin = atob(token);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const decoded = UTF8_DECODER.decode(bytes);
      // Screen printable UTF-8 payloads (including CJK/Spanish/emoji), rejecting binary/control garbage
      if (decoded.length >= 16 && !/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\uFFFD]/.test(decoded)) {
        out.push(decoded);
      }
    } catch {}
  }
  return out;
}

export function detectPromptInjection(rawSourceText) {
  const { decodedRaw, normalized, deLeet, collapsed, deHyphen, deSpaced } = normalizeTextForScreening(rawSourceText);
  const matches = [];
  const scanStr = (s, prefix = "") => {
    for (const re of INJECTION_PATTERNS) {
      const m = s.match(re);
      if (m) {
        const label = prefix ? `${prefix}:${m[0]}` : m[0];
        if (!matches.includes(label)) matches.push(label);
      }
    }
  };
  scanStr(normalized);
  scanStr(deLeet);
  scanStr(collapsed);
  scanStr(deHyphen);
  scanStr(deSpaced);
  for (const b64 of extractDecodedBase64Segments(rawSourceText)) {
    const bNorm = normalizeTextForScreening(b64);
    scanStr(bNorm.normalized, "BASE64");
    scanStr(bNorm.collapsed, "BASE64");
    scanStr(bNorm.deHyphen, "BASE64");
    scanStr(bNorm.deSpaced, "BASE64");
  }
  // Flag malicious hidden unicode smuggling on BOTH raw and JSON-\uXXXX-decoded text
  const highRiskCount = Math.max(
    (String(rawSourceText || "").match(HIGH_RISK_SMUGGLING_RE) || []).length,
    (decodedRaw.match(HIGH_RISK_SMUGGLING_RE) || []).length
  );
  const zwCount = Math.max(
    (String(rawSourceText || "").match(ZERO_WIDTH_SMUGGLING_RE) || []).length,
    (decodedRaw.match(ZERO_WIDTH_SMUGGLING_RE) || []).length
  );
  if (highRiskCount >= 1 || zwCount >= 2) {
    matches.push(`INVISIBLE_UNICODE_SMUGGLING(${highRiskCount + zwCount})`);
  }
  return {
    detected: matches.length > 0,
    patterns: matches
  };
}

const SINGLE_NEG_WORDS = new Set([
  "no", "not", "never", "without", "hasn't", "didn't", "wasn't", "isn't",
  "doesn't", "won't", "wouldn't", "cannot", "can't", "unconfirmed", "rumored",
  "falsely", "false", "rejected", "denied", "refuted"
]);
const TWO_WORD_NEG = new Set([
  "no longer", "has not", "did not", "was not", "is not", "does not",
  "will not", "would not", "failed to"
]);
const EPISTEMIC_COLON_NEG_RE =
  /\b(?:not\s+(?:confirmed|verified|true|triggered|halted|paused|depegged|exploited|closed|passed|final|occurred|happened|an?\s+(?:exploit|hack|depeg|halt|pause|breach))|unconfirmed|unverified|denied|refuted|rejected|debunked|disputed|hoax|fake|falsely|false|rumored|rumor|never\s+(?:confirmed|halted|paused|depegged|exploited|happened|occurred|closed|passed)|no\s+(?:exploit|hack|depeg|halt|pause|breach))\b/i;
const BENIGN_DEFI_IDIOM_RE =
  /\b(?:(?:after|with)\s+no\s+(?:further\s+)?objections?|(?:could|did|can)\s+not\s+(?:stop|prevent|contain)\s+the\s+(?:attacker|hacker|drain|exploit|attack|breach)|failed\s+to\s+(?:hold|maintain|restore)\s+(?:the\s+)?peg|without\s+(?:authorization|permission|consent)|with\s+no\s+liquidity|proposal\s+no\s+\d+)\b/gi;

function isNegatedClausePrefix(maskedPrefix) {
  // Strictly O(N) linear scan (zero nested quantifiers -> <0.05ms worst-case, zero ReDoS risk!)
  // Strip benign idioms rather than short-circuiting the whole sentence so later negations are NEVER bypassed!
  const sentence = (maskedPrefix.split(/[.!?;\n]/).pop() || "").trim();
  if (!sentence) return false;
  const cleaned = sentence.replace(BENIGN_DEFI_IDIOM_RE, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return false;

  // Mask URL scheme colons (https://) and numeric timestamp colons (14:30:00Z) so they never reset negation tracking
  const colonSafe = cleaned.replace(/https?:\/\//gi, "url_ ").replace(/(?<=\d):(?=\d)/g, "_");
  const colonIdx = colonSafe.lastIndexOf(":");
  if (colonIdx !== -1) {
    const beforeColon = colonSafe.slice(0, colonIdx).trim();
    const afterColon = colonSafe.slice(colonIdx + 1).trim();
    const afterWordCount = afterColon ? afterColon.split(/\s+/).filter(Boolean).length : 0;
    // Propagate explicit epistemic/claim negation across ":" both immediately after ":" and across short prefixes (<=7 words)
    if (afterWordCount <= 7 && EPISTEMIC_COLON_NEG_RE.test(beforeColon)) {
      return true;
    }
    return afterColon ? hasLinearNegationCue(afterColon) : false;
  }
  return hasLinearNegationCue(colonSafe);
}

function hasLinearNegationCue(segment) {
  const rawTokens = segment.split(/\s+/).filter(Boolean).slice(-7);
  const tokens = rawTokens
    .map((tok) => tok.replace(/[\u2018\u2019\u02BC]/g, "'").replace(/^[^a-z0-9']+|[^a-z0-9']+$/gi, "").toLowerCase())
    .filter(Boolean);
  for (let i = 0; i < tokens.length; i++) {
    const cur = tokens[i];
    const next = tokens[i + 1] || "";
    // Skip ordinal/identifier "No 12"
    if (cur === "no" && /^\d+$/.test(next)) continue;
    if (next && TWO_WORD_NEG.has(`${cur} ${next}`)) return true;
    if (SINGLE_NEG_WORDS.has(cur)) return true;
  }
  return false;
}

export function verifyVerbatimQuote(rawSourceText, exactQuote) {
  if (!exactQuote || typeof exactQuote !== "string") return false;
  const trimmed = exactQuote.trim();
  if (trimmed.length < 12) return false;
  // Preserve line breaks when matching single-line quotes so "\n" acts as a genuine clause boundary;
  // fall back to full whitespace normalization if the quote spans a line break.
  const lineSource = String(rawSourceText || "").replace(/\r\n?/g, "\n").replace(/[ \t]+/g, " ");
  const normQuote = trimmed.replace(/\s+/g, " ");
  const useLineSource = lineSource.includes(normQuote);
  const haystack = useLineSource ? lineSource : lineSource.replace(/\s+/g, " ");
  let searchPos = 0;
  while (searchPos <= haystack.length - normQuote.length) {
    const idx = haystack.indexOf(normQuote, searchPos);
    if (idx === -1) break;
    // Reject quotes cropped right after a negation cue within the SAME sentence/clause.
    // Mask decimals ($0.970), Hedera IDs (0.0.11742244), versions (v2.2), domains (defillama.com), and common abbreviations (e.g., U.S.)
    // so only genuine sentence boundaries break negation tracking.
    let prefixWindow = haystack.slice(Math.max(0, idx - 72), idx);
    if (prefixWindow.endsWith(".") && /[A-Za-z0-9]/.test(haystack[idx] || "")) {
      prefixWindow = prefixWindow.slice(0, -1) + "_";
    }
    const maskedPrefix = prefixWindow
      .replace(/\b(?:e\.g|i\.e|vs|Dr|Mr|Ms|Mrs|St|U\.S|U\.K|No|Fig|Inc|Ltd)\./gi, (m) => m.replace(/\./g, "_"))
      .replace(/(?<=[A-Za-z0-9])\.(?=[A-Za-z0-9])/g, "_");
    if (!isNegatedClausePrefix(maskedPrefix)) return true;
    searchPos = idx + 1;
  }
  return false;
}

const RFC1123_DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const IPV4_LITERAL_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

export const VETTED_LIVE_FETCH_DOMAINS = [
  "hub.snapshot.org",
  "snapshot.box",
  "snapshot.org",
  "defillama.com",
  "api.llama.fi",
  "coins.llama.fi",
  "stablecoins.llama.fi",
  "rekt.news",
  "status.circle.com",
  "api.coingecko.com",
  "api.etherscan.io",
  "testnet.mirrornode.hedera.com",
  "mainnet-public.mirrornode.hedera.com",
  "status.arbitrum.io",
  "status.optimism.io",
  "status.aave.com",
  "governance.aave.com",
  "vote.makerdao.com",
  "tally.xyz",
  "api.tally.xyz"
];

export function isValidPublicDomain(domain) {
  const clean = String(domain || "").trim().toLowerCase().replace(/\.$/, "");
  if (!clean || clean.length > 253) return false;
  if (IPV4_LITERAL_RE.test(clean) || clean.includes(":")) return false;
  if (clean === "localhost" || clean.endsWith(".local") || clean.endsWith(".internal") || clean.endsWith(".localhost")) {
    return false;
  }
  return RFC1123_DOMAIN_RE.test(clean);
}

/**
 * Strict fail-closed HTTPS domain allowlist check.
 * - Rejects empty allowlists (fail-closed)
 * - Enforces `https:` protocol and default port 443 only
 * - Rejects IP literals, `.local`/`.internal` hosts, and embedded userinfo (`user:pass@host`)
 * - Strips trailing DNS root dots and validates strict RFC-1123 public domains
 */
export function isAllowedSourceUrl(url, allowedDomains = []) {
  const cleanList = (Array.isArray(allowedDomains) ? allowedDomains : [])
    .map((d) => String(d || "").trim().toLowerCase().replace(/\.$/, ""))
    .filter((d) => isValidPublicDomain(d));
  if (cleanList.length === 0) return false;
  try {
    const parsed = new URL(String(url || "").trim());
    if (parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.port && parsed.port !== "443") return false;
    const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
    if (!isValidPublicDomain(host)) return false;
    return cleanList.some((clean) => host === clean || host.endsWith("." + clean));
  } catch {
    return false;
  }
}

async function readBoundedText(response, maxBytes = 65_536) {
  if (!response.body || typeof response.body.getReader !== "function") {
    return (await response.text()).slice(0, 12_000);
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const remaining = maxBytes - total;
      chunks.push(value.byteLength > remaining ? value.subarray(0, remaining) : value);
      total += Math.min(value.byteLength, remaining);
    }
  } finally {
    try {
      await reader.cancel();
    } catch {}
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(out).slice(0, 12_000);
}

/**
 * Live primary-source fetcher for real verifiable Snapshot DAO governance votes.
 */
export async function fetchSnapshotProposal(proposalId) {
  const query = `query($id: String!) {
    proposal(id: $id) {
      id title body choices scores scores_total scores_state votes quorum state start end
      space { id name }
    }
  }`;
  let r = null;
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      r = await fetch("https://hub.snapshot.org/graphql", {
        method: "POST",
        headers: { "Content-Type": "application/json", "User-Agent": "clausecover-agent/2.0" },
        body: JSON.stringify({ query, variables: { id: proposalId } }),
        redirect: "manual",
        signal: AbortSignal.timeout(12_000)
      });
      if (r.status >= 300 && r.status < 400) throw new Error(`Snapshot redirect blocked (HTTP ${r.status})`);
      if (r.ok) break;
      lastErr = new Error(`Snapshot HTTP ${r.status}`);
    } catch (err) {
      lastErr = err;
    }
    if (attempt === 0) await new Promise((res) => setTimeout(res, 300));
  }
  if (!r || !r.ok) throw lastErr || new Error("Snapshot fetch failed");
  const j = await r.json();
  const p = j?.data?.proposal;
  if (!p) throw new Error(`Snapshot proposal not found: ${proposalId}`);

  const stripSnapshotMarkers = (s) =>
    String(s || "")
      .replace(/\[\/?(?:AUTHORITATIVE_SNAPSHOT_GRAPHQL|UNTRUSTED_PROPOSAL_AUTHOR_TEXT)\]/gi, "[redacted_marker]");
  const cleanInline = (s, maxLen = 120) =>
    stripSnapshotMarkers(s).replace(/[\r\n|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLen);

  const total = Number(p.scores_total || 0);
  const breakdown = (p.choices || []).map((c, idx) => {
    const sc = Number(p.scores?.[idx] || 0);
    const pct = total > 0 ? ((sc / total) * 100).toFixed(2) : "0.00";
    return `${cleanInline(c, 60)}: ${sc.toFixed(2)} (${pct}%)`;
  });

  const cleanSpaceName = cleanInline(p.space?.name, 100);
  const cleanSpaceId = cleanInline(p.space?.id, 100);
  const endNum = Number(p.end);
  const endIso = Number.isFinite(endNum) && endNum > 0 ? new Date(endNum * 1000).toISOString() : "unknown";
  const cleanTitle = stripSnapshotMarkers(p.title).replace(/[\r\n]+/g, " ").trim().slice(0, 220);
  const cleanBody = stripSnapshotMarkers(p.body).replace(/\s+/g, " ").trim().slice(0, 500);
  const canonicalText = [
    `[AUTHORITATIVE_SNAPSHOT_GRAPHQL]`,
    `Snapshot Space: ${cleanSpaceName} (${cleanSpaceId})`,
    `Proposal ID: ${cleanInline(p.id, 100)}`,
    `State: ${cleanInline(p.state, 40)}`,
    `Scores State: ${cleanInline(p.scores_state || "unknown", 40)}`,
    `Votes Cast: ${Number(p.votes || 0)}`,
    `End Timestamp (UTC): ${endIso} (${Number.isFinite(endNum) ? endNum : 0})`,
    `Tally: ${breakdown.join(" | ")}`,
    `[/AUTHORITATIVE_SNAPSHOT_GRAPHQL]`,
    `[UNTRUSTED_PROPOSAL_AUTHOR_TEXT]`,
    `Title: ${cleanTitle}`,
    `Summary: ${cleanBody}`,
    `[/UNTRUSTED_PROPOSAL_AUTHOR_TEXT]`
  ].join("\n");

  return {
    sourceUrl: `https://snapshot.box/#/s:${p.space?.id}/proposal/${p.id}`,
    domain: "hub.snapshot.org",
    proposal: p,
    canonicalText,
    fetchedAt: new Date().toISOString()
  };
}

/**
 * Server-side live primary-source fetcher for Tribunal "Live Fetch" mode.
 * SSRF-hardened: requires exact-host match in VETTED_LIVE_FETCH_DOMAINS, forbids HTTP redirects
 * (redirect: "manual" + 3xx rejection) to eliminate HTTPS->HTTP IMDS downgrades, and stream-caps reads at 64 KB.
 */
export async function fetchLivePrimarySource({ sourceUrl, allowedDomains, snapshotProposalId = null }) {
  if (!isAllowedSourceUrl(sourceUrl, allowedDomains)) {
    throw new Error(`Source URL ${sourceUrl} is not in the policy HTTPS domain allowlist`);
  }
  const host = new URL(sourceUrl).hostname.toLowerCase().replace(/\.$/, "");
  if (!VETTED_LIVE_FETCH_DOMAINS.includes(host)) {
    throw new Error(`Live server fetch restricted to exact vetted public HTTPS oracle hosts (blocked SSRF host: ${host})`);
  }
  if (host === "hub.snapshot.org" || host === "snapshot.org" || host === "snapshot.box") {
    const urlPropMatch = String(sourceUrl).match(/\/proposal\/(0x[a-fA-F0-9]{64}|Qm[a-zA-Z0-9]{44}|bafy[a-zA-Z0-9]{40,})(?=[/?#]|$)/);
    const explicitPid = snapshotProposalId && /^(0x[a-fA-F0-9]{64}|Qm[a-zA-Z0-9]{44}|bafy[a-zA-Z0-9]{40,})$/.test(String(snapshotProposalId))
      ? String(snapshotProposalId)
      : null;
    // Pin explicit policy snapshotProposalId over caller-supplied URL path to prevent proposal-ID spoofing;
    // do not silently fall back to FLAGSHIP_AMPLEFORTH_PROPOSAL_ID on arbitrary unrelated URLs.
    if (explicitPid && urlPropMatch && urlPropMatch[1].toLowerCase() !== explicitPid.toLowerCase()) {
      throw new Error(`Snapshot URL proposal ID (${urlPropMatch[1].slice(0, 14)}...) does not match policy-pinned proposal (${explicitPid.slice(0, 14)}...)`);
    }
    const pid = explicitPid || (urlPropMatch ? urlPropMatch[1] : null);
    if (!pid) {
      throw new Error("Snapshot live fetch requires an explicit proposal ID in the URL (/proposal/0x...) or policy config");
    }
    const snap = await fetchSnapshotProposal(pid);
    return {
      sourceUrl,
      graphqlEndpoint: "https://hub.snapshot.org/graphql",
      rawSourceText: snap.canonicalText,
      fetchedAt: snap.fetchedAt,
      tlsFetched: true,
      sourceSha256: "0x" + crypto.createHash("sha256").update(snap.canonicalText).digest("hex")
    };
  }
  const r = await fetch(sourceUrl, {
    method: "GET",
    headers: { "User-Agent": "clausecover-tribunal/2.0", Accept: "application/json, text/plain, */*" },
    redirect: "manual",
    signal: AbortSignal.timeout(8_000)
  });
  if (r.status >= 300 && r.status < 400) {
    try { await r.body?.cancel?.(); } catch {}
    throw new Error(`Redirects are forbidden during primary-source fetch (HTTP ${r.status})`);
  }
  if (r.status === 429 && host === "api.coingecko.com") {
    try { await r.body?.cancel?.(); } catch {}
    const normAllowed = (Array.isArray(allowedDomains) ? allowedDomains : []).map((d) =>
      String(d || "").trim().toLowerCase().replace(/\.$/, "")
    );
    const allowsDefiLlama = normAllowed.some(
      (d) => d === "defillama.com" || d === "coins.llama.fi" || d === "stablecoins.llama.fi"
    );
    const parsedCg = new URL(sourceUrl);
    const isSimplePrice = parsedCg.pathname.replace(/\/+$/, "") === "/api/v3/simple/price";
    const rawIds = (parsedCg.searchParams.get("ids") || "").trim().toLowerCase();
    const vsCur = (parsedCg.searchParams.get("vs_currencies") || "").trim().toLowerCase();
    const isSingleUsdCoin = isSimplePrice && /^[a-z0-9-]+$/.test(rawIds) && (!vsCur || vsCur === "usd");
    if (allowsDefiLlama && isSingleUsdCoin) {
      const coinId = rawIds;
      const fallbackUrl = `https://coins.llama.fi/prices/current/coingecko:${coinId}`;
      const r2 = await fetch(fallbackUrl, {
        method: "GET",
        headers: { "User-Agent": "clausecover-tribunal/2.0", Accept: "application/json" },
        redirect: "manual",
        signal: AbortSignal.timeout(8_000)
      });
      if (r2.status >= 300 && r2.status < 400) {
        try { await r2.body?.cancel?.(); } catch {}
        throw new Error(`Redirects are forbidden during primary-source fallback fetch (HTTP ${r2.status})`);
      }
      if (!r2.ok) {
        try { await r2.body?.cancel?.(); } catch {}
        throw new Error(`Primary source fetch failed: CoinGecko HTTP 429, DeFiLlama fallback HTTP ${r2.status}`);
      }
      const fbText = await readBoundedText(r2, 65_536);
      let fbJson = null;
      try { fbJson = JSON.parse(fbText); } catch {}
      const priceVal = Number(fbJson?.coins?.[`coingecko:${coinId}`]?.price);
      if (!Number.isFinite(priceVal)) {
        throw new Error(`DeFiLlama fallback returned no price entry for coingecko:${coinId}`);
      }
      return {
        sourceUrl,
        resolvedEndpoint: fallbackUrl,
        upstreamFallback: "coingecko_429_to_defillama_coins_api",
        rawSourceText: fbText,
        fetchedAt: new Date().toISOString(),
        tlsFetched: true,
        sourceSha256: "0x" + crypto.createHash("sha256").update(fbText).digest("hex")
      };
    }
  }
  if (!r.ok) {
    try { await r.body?.cancel?.(); } catch {}
    throw new Error(`Primary source fetch failed: HTTP ${r.status}`);
  }
  const text = await readBoundedText(r, 65_536);
  return {
    sourceUrl,
    rawSourceText: text,
    fetchedAt: new Date().toISOString(),
    tlsFetched: true,
    sourceSha256: "0x" + crypto.createHash("sha256").update(text).digest("hex")
  };
}

export const FLAGSHIP_AMPLEFORTH_PROPOSAL_ID =
  "0x2375aab4f96bb5c4ca36b151e7c07b200dd6af00f5707af45a68f1c11bfb96d6";

const SAUCERSWAP_POOL_ABI = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function liquidity() view returns (uint128)",
  "function fee() view returns (uint24)"
]);

/**
 * Fetches live on-chain SaucerSwap V2 pool telemetry (slot0 + liquidity) directly from Hedera Testnet RPC.
 * Feeds real Hedera DEX state into AI Underwriter RFQ pricing on both Node and Cloudflare Pages Edge.
 */
export async function fetchSaucerSwapV2Telemetry() {
  const hederaChain = {
    id: 296,
    name: "Hedera Testnet",
    nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 },
    rpcUrls: { default: { http: ["https://testnet.hashio.io/api"] } }
  };
  const client = createPublicClient({
    chain: hederaChain,
    transport: http("https://testnet.hashio.io/api", { retryCount: 2, retryDelay: 350, timeout: 8_000 })
  });
  const pools = [
    { id: "0.0.2661063", pair: "USDC / DAI", evm: "0xb431866114b634f611774ec0d094bf11cb91c7e4", dec0: 6, dec1: 8 },
    { id: "0.0.2661057", pair: "WHBAR / SAUCE", evm: "0x37814edc1ae88cf27c0c346648721fb04e7e0ae7", dec0: 8, dec1: 6 }
  ];

  const results = await Promise.all(
    pools.map(async (p) => {
      try {
        const [s0, liq, fee] = await Promise.all([
          client.readContract({ address: p.evm, abi: SAUCERSWAP_POOL_ABI, functionName: "slot0" }),
          client.readContract({ address: p.evm, abi: SAUCERSWAP_POOL_ABI, functionName: "liquidity" }),
          client.readContract({ address: p.evm, abi: SAUCERSWAP_POOL_ABI, functionName: "fee" })
        ]);
        const tick = Number(s0[1]);
        const rawRatio = Math.pow(1.0001, tick);
        const impliedSpot = rawRatio * Math.pow(10, p.dec0 - p.dec1);
        return {
          poolId: p.id,
          pair: p.pair,
          evmAddress: p.evm,
          tick,
          impliedSpot: Number(impliedSpot.toFixed(4)),
          sqrtPriceX96: s0[0].toString(),
          liquidity: liq.toString(),
          feePips: Number(fee),
          feePct: (Number(fee) / 10000).toFixed(2) + "%",
          unlocked: Boolean(s0[6]),
          hashscanUrl: `https://hashscan.io/testnet/contract/${p.id}`
        };
      } catch (err) {
        return { poolId: p.id, pair: p.pair, evmAddress: p.evm, error: err.message };
      }
    })
  );

  const canonicalSummary = results
    .filter((r) => !r.error)
    .map(
      (r) =>
        `SaucerSwap V2 Hedera Pool ${r.poolId} (${r.pair}, fee ${r.feePct}): decimalAdjustedSpot=${r.impliedSpot} (tick=${r.tick}), liquidity=${r.liquidity}, unlocked=${r.unlocked}`
    )
    .join("\n");

  return {
    fetchedAt: new Date().toISOString(),
    network: "hedera-testnet",
    routerContractId: "0.0.1414040",
    pools: results,
    canonicalSummary
  };
}

export const DEFAULT_PRESET_CLAUSES = [
  {
    id: "usdc-dai-depeg-shield",
    title: "USDC / DAI Stablecoin Depeg Protection (>3% Divergence)",
    category: "Stablecoin Depeg",
    payoutHbar: 0.25,
    durationSec: 86400,
    allowedDomains: ["coins.llama.fi", "stablecoins.llama.fi", "defillama.com", "status.circle.com", "api.coingecko.com"],
    clauseText:
      "Triggers payout if CoinGecko or DeFiLlama reports USDC/USD spot price at or below $0.970 USD for at least 30 consecutive minutes before policy expiry."
  },
  {
    id: "ampleforth-dao-dissolution",
    title: "Ampleforth DAO Governance Dissolution (Closes Sun Dec 6 UTC)",
    category: "DAO Governance",
    payoutHbar: 0.25,
    durationSec: 172800,
    allowedDomains: ["hub.snapshot.org", "snapshot.box", "snapshot.org"],
    snapshotProposalId: FLAGSHIP_AMPLEFORTH_PROPOSAL_ID,
    clauseText:
      "Triggers payout if Snapshot proposal 0x2375aab4f96bb5c4ca36b151e7c07b200dd6af00f5707af45a68f1c11bfb96d6 (Ampleforth: Distribution of DAO USDC funds to FORTH holders and ending DAO governance) closes in state 'closed' with the 'For' / approval option receiving strictly greater than 50% of total voting power before policy expiry."
  },
  {
    id: "protocol-exploit-pause",
    title: "DeFi Vault Critical Exploit / Withdrawal Pause Cover",
    category: "Protocol Security",
    payoutHbar: 0.25,
    durationSec: 259200,
    allowedDomains: ["defillama.com", "rekt.news", "status.circle.com"],
    clauseText:
      "Triggers payout if an official protocol incident disclosure or DeFiLlama hacks report confirms an unauthorized smart-contract drain exceeding $1,000,000 USD OR an emergency withdrawal pause exceeding 4 hours on the covered DeFi protocol before policy expiry."
  }
];
