/**
 * Fuzzy matching & scoring helpers for built-in browser element/row discovery.
 * Supports partial ticket suffixes (e.g. "5329" -> "20261215435329"),
 * separator-insensitive matches ("SR_20261215435329"), and multi-token queries ("沃尔沃 WAF").
 */

export interface FuzzyCandidate {
  id: string;
  /** Primary element text / label / href */
  text: string;
  /** Surrounding row or card text (optional) */
  rowText?: string;
  /** True if element is natively interactive (a, button, role=link/button, cursor:pointer) */
  isInteractive?: boolean;
  /** True if located inside main content rather than top nav/sidebar */
  inMain?: boolean;
}

export interface FuzzyMatchResult<T extends FuzzyCandidate = FuzzyCandidate> {
  candidate: T;
  score: number;
  reason: string;
}

export function normalizeFuzzyText(s: string): string {
  return String(s || "")
    .toLowerCase()
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function stripSeparators(s: string): string {
  return normalizeFuzzyText(s).replace(/[\s_\-./:#|]+/g, "");
}

/**
 * Score how well `query` matches a browser element candidate.
 * Returns 0 when not a match; higher scores win.
 */
export function scoreBrowserCandidate(query: string, cand: FuzzyCandidate): { score: number; reason: string } {
  const qNorm = normalizeFuzzyText(query);
  if (!qNorm) return { score: 0, reason: "" };
  const qCompact = stripSeparators(qNorm);
  const tokens = qNorm.split(/\s+/).filter(Boolean);

  const textNorm = normalizeFuzzyText(cand.text);
  const textCompact = stripSeparators(textNorm);
  const rowNorm = normalizeFuzzyText(cand.rowText ?? "");
  const rowCompact = stripSeparators(rowNorm);

  let score = 0;
  let reason = "";

  // 1. Direct exact / suffix / substring match on element's own text
  if (textNorm && textNorm === qNorm) {
    score = 120;
    reason = "exact";
  } else if (textCompact && qCompact.length >= 3 && textCompact === qCompact) {
    score = 115;
    reason = "exact-compact";
  } else if (textCompact && qCompact.length >= 3 && textCompact.endsWith(qCompact)) {
    // e.g. "5329" -> "20261215435329" (classic ticket suffix!)
    score = 105;
    reason = "suffix";
  } else if (textNorm && textNorm.includes(qNorm)) {
    // Prefer tighter elements over huge wrapper divs
    const tightness = Math.max(0, 20 - Math.floor(Math.max(0, textNorm.length - qNorm.length) / 8));
    score = 80 + tightness;
    reason = "substring";
  } else if (textCompact && qCompact.length >= 3 && textCompact.includes(qCompact)) {
    score = 76;
    reason = "compact-substring";
  }

  // 2. Multi-token match on element text (e.g. "沃尔沃 WAF")
  if (score === 0 && tokens.length > 1 && textNorm) {
    const matched = tokens.filter((t) => textNorm.includes(t) || (t.length >= 3 && textCompact.includes(stripSeparators(t))));
    if (matched.length === tokens.length) {
      score = 74;
      reason = "all-tokens";
    }
  }

  // 3. Fallback: match against surrounding row/card text (e.g. clicking the link in the row that contains "5329" or "沃尔沃 WAF")
  if (score === 0 && rowNorm) {
    if (qCompact.length >= 3 && rowCompact.includes(qCompact)) {
      score = 62;
      reason = "row-substring";
    } else if (tokens.length > 1) {
      const matched = tokens.filter((t) => rowNorm.includes(t) || (t.length >= 3 && rowCompact.includes(stripSeparators(t))));
      if (matched.length === tokens.length) {
        score = 60;
        reason = "row-all-tokens";
      }
    } else if (rowNorm.includes(qNorm)) {
      score = 58;
      reason = "row-match";
    }
  }

  if (score === 0) return { score: 0, reason: "" };

  // Boost clickable elements inside main content, penalize giant wrappers
  if (cand.isInteractive) score += 14;
  if (cand.inMain) score += 8;
  if (textNorm.length > 180) score -= 18;

  return { score, reason };
}

export function rankBrowserCandidates<T extends FuzzyCandidate>(
  query: string,
  candidates: ReadonlyArray<T>,
  limit = 10,
): FuzzyMatchResult<T>[] {
  const hits: FuzzyMatchResult<T>[] = [];
  for (const candidate of candidates) {
    const { score, reason } = scoreBrowserCandidate(query, candidate);
    if (score > 0) hits.push({ candidate, score, reason });
  }
  hits.sort((a, b) => b.score - a.score || a.candidate.text.length - b.candidate.text.length);
  return hits.slice(0, limit);
}
