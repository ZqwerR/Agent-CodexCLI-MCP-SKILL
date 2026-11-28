export interface GuardResult {
  allowed: boolean;
  reason?: string;
}

export interface RateLimitMatch {
  matched: boolean;
  reason?: string;
}

/**
 * Best-effort filter for explicit requests to run `/usage` or redeem a quota reset card.
 * Intentionally narrow to avoid false positives on normal dev prompts (e.g. `git reset`, `memory usage`, `docs/usage.md`).
 */
const FORBIDDEN_PROMPT_PATTERNS: Array<{ regex: RegExp; reason: string }> = [
  {
    regex: /(?<![^\s`"'(\[【（])\/usage(?=$|[\s`"')\]】），。,.!?;:])/gi,
    reason: "Blocked `/usage` command: Codex CLI is not allowed to open usage controls or trigger quota reset cards.",
  },
  {
    regex: /(?:使用|點擊|点击|觸發|触发|啟用|激活|兌換|兑换)\s*[「“"' ]*(?:(?:用量|配額|配额|額度|额度)\s*)?重[置設设]卡/gi,
    reason: "Blocked reset-card action: Codex CLI is not allowed to use a quota reset card.",
  },
  {
    regex: /(?:點擊|点击|選擇|选择|按|執行|执行)\s*[「“"' ]*使用重[置設设]/gi,
    reason: "Blocked '使用重置' action: Codex CLI is not allowed to redeem a quota reset card.",
  },
  {
    regex: /\b(?:use|redeem|click|trigger|activate)\s+(?:the\s+|a\s+)?(?:quota\s+)?reset\s+card\b/gi,
    reason: "Blocked reset-card action: Codex CLI is not allowed to redeem a quota reset card.",
  },
];

export function validatePromptNoResetCard(prompt: string): GuardResult {
  const text = prompt.normalize("NFKC");
  for (const rule of FORBIDDEN_PROMPT_PATTERNS) {
    for (const match of text.matchAll(rule.regex)) {
      const prefix = text.slice(Math.max(0, match.index - 96), match.index);
      const negated = /(?:\b(?:do not|don['’]t|never|must not|should not|avoid)\s+(?:(?:run(?:ning)?|execute|executing|invoke|invoking|open(?:ing)?|call(?:ing)?)\s+)?|(?:不要|不得|不可|請勿|请勿|切勿|禁止)\s*(?:(?:執行|执行|運行|运行|開啟|打开)\s*)?)[`"'「“\s]*$/i.test(prefix);
      if (!negated) return { allowed: false, reason: rule.reason };
    }
  }
  return { allowed: true };
}

const DEFAULT_RATE_LIMIT_PATTERNS: Array<{ regex: RegExp; label: string }> = [
  { regex: /\brate[_\s-]limit[_\s-](?:exceeded|reached|hit)\b/i, label: "rate_limit" },
  { regex: /\busage[_\s-]limit[_\s-](?:exceeded|reached|hit)\b/i, label: "usage_limit" },
  { regex: /\binsufficient[_\s-]?quota\b/i, label: "insufficient_quota" },
  { regex: /\bquota\s+(?:exceeded|exhausted|reached)\b/i, label: "quota_exceeded" },
  { regex: /\bcredits?\s+(?:exhausted|depleted|insufficient)\b/i, label: "credits_exhausted" },
  { regex: /\btoo\s+many\s+requests\b/i, label: "too_many_requests" },
  { regex: /\b(?:http|status(?:\s+code)?)\s*[:=]?\s*429\b/i, label: "http_429" },
  { regex: /\b429\s+too\s+many\s+requests\b/i, label: "http_429" },
  { regex: /\b(?:you(?:'ve| have)\s+)?(?:hit|reached)\s+your\s+(?:codex\s+|chatgpt\s+|usage\s+|rate\s+|weekly\s+|5-hour\s+)?limit\b/i, label: "limit_reached" },
  { regex: /(?:额度|額度|配额|配額)(?:已)?(?:耗尽|耗盡|用完|不足)/i, label: "quota_exhausted_cn" },
];

export function isBenignConfigWarning(text: string): boolean {
  return /Codex is ignoring \d+ unrecognized configuration setting/i.test(text);
}

export function detectRateLimit(text: string, extraPatterns: string[] = []): RateLimitMatch {
  for (const line of text.split(/\r?\n/)) {
    // A warning may share a buffer or JSONL event with an actual provider error.
    const diagnostic = line.replace(/Codex is ignoring \d+ unrecognized configuration settings?\.?/gi, "").trim();
    if (!diagnostic) continue;
    const match = detectRateLimitLine(diagnostic, extraPatterns);
    if (match.matched) return match;
  }
  return { matched: false };
}

function detectRateLimitLine(text: string, extraPatterns: string[]): RateLimitMatch {
  for (const rule of DEFAULT_RATE_LIMIT_PATTERNS) {
    if (rule.regex.test(text)) {
      return { matched: true, reason: `${rule.label}: ${truncate(text, 300)}` };
    }
  }

  for (const raw of extraPatterns) {
    if (!raw) continue;
    try {
      const regex = new RegExp(raw, "i");
      if (regex.test(text)) {
        return { matched: true, reason: `custom(${raw}): ${truncate(text, 300)}` };
      }
    } catch {
      if (text.toLowerCase().includes(raw.toLowerCase())) {
        return { matched: true, reason: `custom(${raw}): ${truncate(text, 300)}` };
      }
    }
  }

  return { matched: false };
}

function truncate(text: string, maxLen: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length > maxLen ? `${single.slice(0, maxLen)}...` : single;
}
