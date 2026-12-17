import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { flattenText, type ChatMessage } from "@wanwu/providers";
import { redactSecrets } from "./redact.js";

function sanitizeHistory(history: ChatMessage[]): ChatMessage[] {
  return history.map((m) => {
    if (typeof m.content === "string") {
      return { ...m, content: redactSecrets(m.content) };
    }
    if (Array.isArray(m.content)) {
      const firstText = m.content.find((p) => p.type === "text")?.text ?? "";
      if (m.role === "user" && firstText.startsWith("[WANWU_TOOL_IMAGE]")) {
        const imgCount = m.content.filter((p) => p.type === "image").length;
        return {
          ...m,
          content: `[WANWU_TOOL_IMAGE] [会话存档已省略工具读取的 ${imgCount} 张图片数据]`,
        };
      }
      return {
        ...m,
        content: m.content.map((p) => (p.type === "text" ? { ...p, text: redactSecrets(p.text) } : p)),
      };
    }
    return m;
  });
}

export interface StoredSession {
  id: string;
  workspaceRoot: string;
  createdAt: string;
  updatedAt: string;
  history: ChatMessage[];
  /** User-facing name. Survives later saves that only refresh history. */
  title?: string;
}

function sessionsRoot(workspaceRoot: string): string {
  return join(workspaceRoot, ".wanwu", "sessions");
}

const SESSION_ID = /^[\w.-]+$/;

function assertValidSessionId(id: string): boolean {
  return Boolean(id) && id !== "." && id !== ".." && SESSION_ID.test(id);
}

export function saveSession(session: StoredSession): void {
  if (!assertValidSessionId(session.id)) {
    throw new Error(`invalid session id: ${session.id}`);
  }
  const dir = sessionsRoot(session.workspaceRoot);
  mkdirSync(dir, { recursive: true });
  const prev = loadSession(session.workspaceRoot, session.id);
  const next: StoredSession = {
    ...session,
    history: sanitizeHistory(session.history),
    title: session.title ?? prev?.title,
  };
  writeFileSync(join(dir, `${session.id}.json`), JSON.stringify(next, null, 2), "utf8");
}

/** Remove a saved session. Missing files are fine. Rejects path tricks. */
export function deleteSession(workspaceRoot: string, id: string): boolean {
  if (!assertValidSessionId(id)) return false;
  const file = join(sessionsRoot(workspaceRoot), `${id}.json`);
  if (!existsSync(file)) return false;
  unlinkSync(file);
  return true;
}

export function renameSession(workspaceRoot: string, id: string, title: string): boolean {
  if (!assertValidSessionId(id)) return false;
  const clean = title.trim().slice(0, 80);
  if (!clean) return false;
  const existing = loadSession(workspaceRoot, id);
  const now = new Date().toISOString();
  saveSession({
    id,
    workspaceRoot,
    createdAt: existing?.createdAt ?? now,
    updatedAt: existing?.updatedAt ?? now,
    history: existing?.history ?? [],
    title: clean,
  });
  return true;
}

export function loadSession(
  workspaceRoot: string,
  id: string,
): StoredSession | undefined {
  if (!assertValidSessionId(id)) return undefined;
  const path = join(sessionsRoot(workspaceRoot), `${id}.json`);
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as StoredSession;
  } catch {
    return undefined;
  }
}

export function listSessions(workspaceRoot: string): StoredSession[] {
  const dir = sessionsRoot(workspaceRoot);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => n.endsWith(".json"))
    .map((n) => loadSession(workspaceRoot, n.slice(0, -5)))
    .filter((s): s is StoredSession => Boolean(s))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** First user-visible line of a session, for history rails. */
export function sessionPreview(history: ChatMessage[]): string {
  for (const m of history) {
    if (m.role !== "user") continue;
    const raw = flattenText(m.content).trim();
    if (raw.startsWith("[WANWU_TOOL_IMAGE]")) continue;
    const t = raw
      .replace(/\[MODE=\w+\][^\n]*\n?/g, "")
      .replace(/\[EDITOR_CONTEXT\][\s\S]*?\[\/EDITOR_CONTEXT\]\n?/g, "")
      .replace(/\[ATTACHED_FILES\][\s\S]*?\[\/ATTACHED_FILES\]\n?/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (t) return t.slice(0, 48);
  }
  return "空会话";
}

export interface SessionSummary {
  id: string;
  createdAt: string;
  updatedAt: string;
  messages: number;
  preview: string;
  title?: string;
}

export function listSessionSummaries(workspaceRoot: string): SessionSummary[] {
  return listSessions(workspaceRoot).map((s) => ({
    id: s.id,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
      messages: s.history.length,
      preview: sessionPreview(s.history),
      title: s.title,
    }));
}
