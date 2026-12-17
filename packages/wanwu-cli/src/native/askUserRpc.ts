import { send } from "./jsonRpcStdio.js";
import type { ToolResult } from "./tools.js";

export interface AskUserQuestion {
  question: string;
  options: string[];
  isMultiSelect?: boolean;
}

export interface AskUserAnswer {
  question: string;
  selected: string[];
  customText?: string;
}

export interface AskUserResponse {
  cancelled?: boolean;
  answers: AskUserAnswer[];
}

type PendingAsk = {
  resolve: (res: AskUserResponse) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupAbort?: () => void;
};

const pending = new Map<number, PendingAsk>();
let nextAskId = 3_000_000;

export function normalizeAskQuestions(raw: unknown): AskUserQuestion[] {
  if (!Array.isArray(raw)) return [];
  const out: AskUserQuestion[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const question = String(rec.question ?? "").trim();
    const rawOpts = Array.isArray(rec.options) ? rec.options : [];
    const options = rawOpts
      .map((o) => String(o ?? "").trim())
      .filter(Boolean)
      .slice(0, 8);
    if (!question || options.length === 0) continue;
    out.push({
      question,
      options,
      isMultiSelect: rec.isMultiSelect === true || rec.is_multi_select === true,
    });
    if (out.length >= 6) break;
  }
  return out;
}

export function resolveAskUserResponse(id: number, result?: unknown): boolean {
  const entry = pending.get(id);
  if (!entry) return false;
  pending.delete(id);
  clearTimeout(entry.timer);
  entry.cleanupAbort?.();

  const rec = result && typeof result === "object" ? (result as Record<string, unknown>) : {};
  const cancelled = rec.cancelled === true;
  const rawAnswers = Array.isArray(rec.answers) ? rec.answers : [];
  const answers: AskUserAnswer[] = rawAnswers
    .filter((a): a is Record<string, unknown> => Boolean(a && typeof a === "object"))
    .map((a) => ({
      question: String(a.question ?? ""),
      selected: Array.isArray(a.selected) ? a.selected.map((s) => String(s)).filter(Boolean) : [],
      customText: typeof a.customText === "string" && a.customText.trim() ? a.customText.trim() : undefined,
    }));
  entry.resolve({ cancelled, answers });
  return true;
}

export function askUserInteractive(
  sessionId: string,
  questions: AskUserQuestion[],
  signal?: AbortSignal,
  timeoutMs = 5 * 60_000,
): Promise<AskUserResponse> {
  if (signal?.aborted) {
    return Promise.resolve({ cancelled: true, answers: [] });
  }
  if (process.env.WANWU_ACP_STDIO !== "1") {
    return Promise.resolve({ cancelled: true, answers: [] });
  }
  const id = ++nextAskId;
  return new Promise((resolve) => {
    const finish = (res: AskUserResponse) => {
      const entry = pending.get(id);
      if (!entry) return;
      pending.delete(id);
      clearTimeout(entry.timer);
      entry.cleanupAbort?.();
      resolve(res);
    };
    const timer = setTimeout(() => {
      finish({ cancelled: true, answers: [] });
    }, timeoutMs);

    let cleanupAbort: (() => void) | undefined;
    if (signal) {
      const onAbort = () => finish({ cancelled: true, answers: [] });
      signal.addEventListener("abort", onAbort, { once: true });
      cleanupAbort = () => signal.removeEventListener("abort", onAbort);
    }

    pending.set(id, { resolve, timer, cleanupAbort });
    send({
      jsonrpc: "2.0",
      id,
      method: "session/ask_user",
      params: {
        sessionId,
        questions,
      },
    });
  });
}

export async function toolAskUser(
  sessionId: string,
  rawQuestions: unknown,
  signal?: AbortSignal,
): Promise<ToolResult> {
  const questions = normalizeAskQuestions(rawQuestions);
  if (!questions.length) {
    return {
      ok: false,
      title: "AskUser",
      text: "AskUser requires a non-empty questions array, each with question and options[]",
    };
  }
  if (process.env.WANWU_ACP_STDIO !== "1") {
    const rendered = questions
      .map((q, idx) => `${idx + 1}. ${q.question}\n   选项：${q.options.join(" / ")}`)
      .join("\n");
    return {
      ok: false,
      title: "AskUser",
      text: `当前非交互桌面模式，无法弹出提问卡片。请在回复中直接向用户确认：\n${rendered}`,
    };
  }
  const res = await askUserInteractive(sessionId, questions, signal);
  if (res.cancelled || res.answers.length === 0) {
    return {
      ok: true,
      title: "AskUser",
      text: "用户跳过了本次提问（未做选择）。请按推荐默认方案继续或用简短文字确认。",
    };
  }
  const lines = ["用户已回答提问：", ""];
  for (let i = 0; i < res.answers.length; i += 1) {
    const ans = res.answers[i]!;
    const picked = [
      ...ans.selected,
      ...(ans.customText ? [`其他：${ans.customText}`] : []),
    ];
    lines.push(`${i + 1}. ${ans.question}`);
    lines.push(`   回答：${picked.length ? picked.join("；") : "（未选）"}`);
  }
  return {
    ok: true,
    title: "AskUser",
    text: lines.join("\n"),
  };
}
