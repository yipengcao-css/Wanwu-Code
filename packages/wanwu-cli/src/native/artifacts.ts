import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { sessionUpdate } from "./jsonRpcStdio.js";
import type { ToolResult } from "./tools.js";
import { assertInsideWorkspace } from "./workspacePaths.js";

export type ArtifactKind = "plan" | "report" | "rca" | "doc";

export interface ArtifactPayload {
  id: string;
  name: string;
  title: string;
  summary: string;
  kind: ArtifactKind;
  path: string;
  content: string;
  requestFeedback: boolean;
  createdAt: string;
}

export const ARTIFACT_MARKER_START = "[[WANWU_ARTIFACT]]";
export const ARTIFACT_MARKER_END = "[[/WANWU_ARTIFACT]]";

const VALID_KINDS = new Set<ArtifactKind>(["plan", "report", "rca", "doc"]);

export function sanitizeArtifactFileName(rawName?: string, fallbackTitle?: string): string {
  const base = (rawName?.trim() || fallbackTitle?.trim() || `artifact-${Date.now().toString(36)}`)
    .replace(/\\/g, "/")
    .split("/")
    .pop() ?? "";
  const cleaned = base
    .replace(/\.md$/i, "")
    .replace(/[^\p{L}\p{N}._-]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 72);
  const stem = cleaned || `artifact-${Date.now().toString(36)}`;
  return `${stem}.md`;
}

export function normalizeArtifactKind(raw?: string): ArtifactKind {
  const k = String(raw ?? "doc").trim().toLowerCase();
  return VALID_KINDS.has(k as ArtifactKind) ? (k as ArtifactKind) : "doc";
}

export interface CreateArtifactArgs {
  name?: string;
  title?: string;
  summary?: string;
  content?: string;
  kind?: string;
  requestFeedback?: boolean;
}

export function toolCreateArtifact(
  workspaceRoot: string,
  sessionId: string,
  args: CreateArtifactArgs,
): ToolResult {
  const content = String(args.content ?? "").trim();
  if (!content) {
    return { ok: false, title: "CreateArtifact", text: "CreateArtifact requires non-empty markdown content" };
  }
  const title =
    String(args.title ?? "").trim() ||
    content.match(/^#\s+(.+)$/m)?.[1]?.trim() ||
    String(args.name ?? "分析文档").replace(/\.md$/i, "");
  const summary =
    String(args.summary ?? "").trim() ||
    content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith("#") && !l.startsWith("---"))
      ?.slice(0, 180) ||
    title;
  const kind = normalizeArtifactKind(args.kind);
  const fileName = sanitizeArtifactFileName(args.name, title);
  const rel = `.wanwu/artifacts/${fileName}`;
  const requestFeedback = args.requestFeedback === true;

  let persistedPath = rel;
  try {
    const abs = assertInsideWorkspace(workspaceRoot, rel, { writable: true });
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
    persistedPath = rel;
  } catch (err) {
    return {
      ok: false,
      title: "CreateArtifact",
      text: `无法写入 Artifact 文件：${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const payload: ArtifactPayload = {
    id: `art-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    name: fileName,
    title,
    summary,
    kind,
    path: persistedPath,
    content: content.slice(0, 48_000),
    requestFeedback,
    createdAt: new Date().toISOString(),
  };

  sessionUpdate(sessionId, {
    sessionUpdate: "artifact_update",
    artifact: payload,
  });

  const label =
    kind === "plan"
      ? "执行计划"
      : kind === "rca"
        ? "根因分析 (RCA)"
        : kind === "report"
          ? "分析报告"
          : "结构化文档";

  const lines = [
    `已生成 ${label} Artifact：${title}`,
    `文件路径：${persistedPath}`,
    `摘要：${summary}`,
    ...(requestFeedback ? ["状态：等待用户审阅并点击「批准并执行」"] : []),
    "",
    `${ARTIFACT_MARKER_START}${JSON.stringify(payload)}${ARTIFACT_MARKER_END}`,
  ];
  return {
    ok: true,
    title: "CreateArtifact",
    text: lines.join("\n"),
  };
}
