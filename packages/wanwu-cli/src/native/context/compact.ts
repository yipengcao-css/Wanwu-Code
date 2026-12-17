import type { ChatMessage } from "@wanwu/providers";

/**
 * Heuristic token estimate: CJK chars ≈ 1 token, others ≈ 1/4 token.
 * Good enough for context budgeting (exact counts need provider tokenizers).
 */
export function estimateTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (
      (cp >= 0x4e00 && cp <= 0x9fff) ||
      (cp >= 0x3000 && cp <= 0x303f) ||
      (cp >= 0xff00 && cp <= 0xffef) ||
      (cp >= 0x3040 && cp <= 0x30ff) ||
      (cp >= 0xac00 && cp <= 0xd7af)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.ceil(cjk + other / 4);
}

export function messageText(m: ChatMessage): string {
  let text = "";
  if (typeof m.content === "string") {
    text = m.content;
  } else if (Array.isArray(m.content)) {
    text = m.content
      .map((p) => (p.type === "text" ? p.text : `[${p.type}]`))
      .join("\n");
  }
  if (m.toolCalls?.length) {
    text += m.toolCalls.map((t) => `${t.name}(${t.arguments})`).join("\n");
  }
  return text;
}

export function estimateMessagesTokens(messages: ChatMessage[]): number {
  let total = 0;
  for (const m of messages) {
    total += estimateTokens(messageText(m)) + 4; // per-message overhead
  }
  return total;
}

export interface CompactOptions {
  budgetTokens: number;
  /** Recent messages to preserve verbatim (default 12). */
  keepRecent?: number;
  /** LLM summarizer; when absent/failing, falls back to a truncation marker. */
  summarize?: (text: string) => Promise<string>;
  /** Real provider-reported inputTokens from the prior turn to calibrate budget checks. */
  reportedInputTokens?: number;
  /** Optional rendered Todo state to preserve across compaction. */
  todoReminder?: string;
  /** Force compaction even when under budget (used by /compact). */
  force?: boolean;
}

export interface CompactResult {
  messages: ChatMessage[];
  compacted: boolean;
  droppedCount: number;
  droppedTokens: number;
  /** Number of stale bulky tool outputs folded in Stage 1 observation masking. */
  maskedToolOutputs?: number;
}

const TOOL_FOLD_MIN_CHARS = 600;

/**
 * Stage 1 (zero LLM cost): fold bulky tool outputs older than the recent window
 * into compact stubs while preserving assistant tool_calls pairing.
 */
export function foldStaleToolOutputs(
  messages: ChatMessage[],
  keepRecent: number,
): { messages: ChatMessage[]; masked: number; savedTokens: number } {
  const cutoff = Math.max(1, messages.length - keepRecent);
  let masked = 0;
  let savedTokens = 0;
  const next = messages.map((m, idx) => {
    if (idx >= cutoff) return m;
    if (m.role === "user" && Array.isArray(m.content)) {
      const firstText = m.content.find((p) => p.type === "text")?.text ?? "";
      if (firstText.startsWith("[WANWU_TOOL_IMAGE]") && m.content.some((p) => p.type === "image")) {
        const imgCount = m.content.filter((p) => p.type === "image").length;
        savedTokens += imgCount * 800;
        masked += 1;
        return { ...m, content: `[WANWU_TOOL_IMAGE] [已折叠早期工具读取的 ${imgCount} 张图片附件]` };
      }
      return m;
    }
    if (m.role !== "tool" || typeof m.content !== "string") return m;
    if (m.content.length <= TOOL_FOLD_MIN_CHARS) return m;
    if (m.content.startsWith("[folded tool output:")) return m;
    const firstLine = m.content.split(/\r?\n/).find((l) => l.trim())?.slice(0, 140) ?? "";
    const stub = `[folded tool output: ${m.name ?? "tool"}, ${m.content.length} chars; head: ${firstLine}]`;
    savedTokens += Math.max(0, estimateTokens(m.content) - estimateTokens(stub));
    masked += 1;
    return { ...m, content: stub };
  });
  return { messages: next, masked, savedTokens };
}

/**
 * Two-stage context compression when over budget:
 * 1) Zero-cost Observation Masking: fold old bulky tool outputs.
 * 2) If still over budget, summarize dropped middle turns via LLM and re-anchor Todo state.
 * The cut point aligns to a user message so tool-call groups stay intact.
 */
export async function compactMessages(
  messages: ChatMessage[],
  opts: CompactOptions,
): Promise<CompactResult> {
  const estimated = estimateMessagesTokens(messages);
  const effectiveTotal = Math.max(estimated, opts.reportedInputTokens ?? 0);
  if (!opts.force && effectiveTotal <= opts.budgetTokens) {
    return { messages, compacted: false, droppedCount: 0, droppedTokens: 0 };
  }

  const keepRecent = opts.keepRecent ?? 12;
  // Stage 1: zero-cost observation masking of stale tool outputs
  const folded = foldStaleToolOutputs(messages, keepRecent);
  const working = folded.masked > 0 ? folded.messages : messages;
  const afterFold = Math.max(estimateMessagesTokens(working), (opts.reportedInputTokens ?? 0) - folded.savedTokens);
  if (!opts.force && folded.masked > 0 && afterFold <= opts.budgetTokens) {
    return {
      messages: working,
      compacted: true,
      droppedCount: 0,
      droppedTokens: folded.savedTokens,
      maskedToolOutputs: folded.masked,
    };
  }

  const system = working[0]?.role === "system" ? working[0] : undefined;
  const body = system ? working.slice(1) : working.slice();
  if (body.length <= keepRecent) {
    if (folded.masked > 0) {
      return {
        messages: working,
        compacted: true,
        droppedCount: 0,
        droppedTokens: folded.savedTokens,
        maskedToolOutputs: folded.masked,
      };
    }
    return { messages: working, compacted: false, droppedCount: 0, droppedTokens: 0 };
  }

  let cut = body.length - keepRecent;
  // Walk to the nearest user message so assistant/tool groups are not split.
  while (cut > 0 && body[cut]!.role !== "user") cut -= 1;
  // In long single-turn tool loops there may be no second user message; fall back
  // to cutting right before an assistant message (never mid tool-result group).
  if (cut === 0) {
    let fallbackCut = body.length - keepRecent;
    while (fallbackCut > 1 && body[fallbackCut]!.role === "tool") fallbackCut -= 1;
    if (fallbackCut > 1 && body[fallbackCut]!.role === "assistant") {
      cut = fallbackCut;
    }
  }
  if (cut === 0) {
    return {
      messages: working,
      compacted: folded.masked > 0,
      droppedCount: 0,
      droppedTokens: folded.savedTokens,
      maskedToolOutputs: folded.masked || undefined,
    };
  }

  const dropped = body.slice(0, cut);
  const kept = body.slice(cut);
  const droppedTokens = estimateMessagesTokens(dropped) + folded.savedTokens;

  const rendered = dropped
    .map((m) => `[${m.role}] ${messageText(m).slice(0, 2000)}`)
    .join("\n\n")
    .slice(0, 24_000);

  let note: string;
  if (opts.summarize) {
    try {
      const summary = await opts.summarize(rendered);
      note = `[Context compacted — summary of ${dropped.length} earlier messages (~${droppedTokens} tokens)]\n${summary.trim()}`;
    } catch {
      note = `[Context compacted — dropped ${dropped.length} earlier messages (~${droppedTokens} tokens); summary unavailable]`;
    }
  } else {
    note = `[Context compacted — dropped ${dropped.length} earlier messages (~${droppedTokens} tokens)]`;
  }

  if (opts.todoReminder?.trim()) {
    note = `${note}\n\n[Active Todo list preserved]\n${opts.todoReminder.trim()}`;
  }

  const out: ChatMessage[] = [
    ...(system ? [system] : []),
    { role: "user", content: note },
    ...kept,
  ];
  return {
    messages: out,
    compacted: true,
    droppedCount: dropped.length,
    droppedTokens,
    maskedToolOutputs: folded.masked || undefined,
  };
}
