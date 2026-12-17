import { useEffect, useState, type ReactElement } from "react";
import { findFileRefs } from "./fileRefs";
import { parseInlines, type Inline } from "./markdownLite";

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

const ARTIFACT_START = "[[WANWU_ARTIFACT]]";
const ARTIFACT_END = "[[/WANWU_ARTIFACT]]";

export function parseArtifactFromToolDetail(detail?: string): ArtifactPayload | null {
  if (!detail) return null;
  const s = detail.indexOf(ARTIFACT_START);
  const e = detail.indexOf(ARTIFACT_END);
  if (s < 0 || e <= s) return null;
  try {
    const parsed = JSON.parse(detail.slice(s + ARTIFACT_START.length, e)) as Partial<ArtifactPayload>;
    if (!parsed || typeof parsed.title !== "string" || typeof parsed.content !== "string") return null;
    const k = String(parsed.kind ?? "doc");
    const kind: ArtifactKind = k === "plan" || k === "report" || k === "rca" ? k : "doc";
    return {
      id: typeof parsed.id === "string" ? parsed.id : `art-${Date.now().toString(36)}`,
      name: typeof parsed.name === "string" ? parsed.name : "artifact.md",
      title: parsed.title,
      summary: typeof parsed.summary === "string" ? parsed.summary : "",
      kind,
      path: typeof parsed.path === "string" ? parsed.path : "",
      content: parsed.content,
      requestFeedback: parsed.requestFeedback === true,
      createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : "",
    };
  } catch {
    return null;
  }
}

function kindMeta(kind: ArtifactKind): { label: string; icon: string; cls: string } {
  switch (kind) {
    case "plan":
      return { label: "执行计划", icon: "📋", cls: "kind-plan" };
    case "rca":
      return { label: "根因分析 RCA", icon: "🔍", cls: "kind-rca" };
    case "report":
      return { label: "分析报告", icon: "📊", cls: "kind-report" };
    default:
      return { label: "结构化文档", icon: "📄", cls: "kind-doc" };
  }
}

type RichBlock =
  | { type: "heading"; level: 1 | 2 | 3 | 4; text: string }
  | { type: "code"; lang: string; code: string }
  | { type: "alert"; tone: "note" | "tip" | "important" | "warning" | "caution"; lines: string[] }
  | { type: "table"; headers: string[]; rows: string[][] }
  | { type: "ul"; items: string[] }
  | { type: "ol"; items: string[] }
  | { type: "hr" }
  | { type: "quote"; lines: string[] }
  | { type: "p"; text: string };

function parseArtifactMarkdown(md: string): RichBlock[] {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const blocks: RichBlock[] = [];
  let i = 0;

  const isTableSep = (line: string): boolean => /^\s*\|?(?:\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$/.test(line);
  const splitRow = (line: string): string[] =>
    line
      .trim()
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split("|")
      .map((c) => c.trim());

  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fence = line.match(/^```([^\n`]*)$/);
    if (fence) {
      const lang = (fence[1] ?? "").trim();
      const buf: string[] = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i] ?? "")) {
        buf.push(lines[i] ?? "");
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ type: "code", lang, code: buf.join("\n") });
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(line)) {
      blocks.push({ type: "hr" });
      i += 1;
      continue;
    }

    // Heading
    const heading = line.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      blocks.push({
        type: "heading",
        level: heading[1]!.length as 1 | 2 | 3 | 4,
        text: heading[2]!.trim(),
      });
      i += 1;
      continue;
    }

    // GFM Table
    if (line.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1] ?? "")) {
      const headers = splitRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && (lines[i] ?? "").includes("|") && (lines[i] ?? "").trim()) {
        rows.push(splitRow(lines[i]!));
        i += 1;
      }
      blocks.push({ type: "table", headers, rows });
      continue;
    }

    // GitHub alert or blockquote
    if (/^>\s?/.test(line)) {
      const qLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i] ?? "")) {
        qLines.push((lines[i] ?? "").replace(/^>\s?/, ""));
        i += 1;
      }
      const alertMatch = (qLines[0] ?? "").trim().match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]$/i);
      if (alertMatch) {
        blocks.push({
          type: "alert",
          tone: alertMatch[1]!.toLowerCase() as "note" | "tip" | "important" | "warning" | "caution",
          lines: qLines.slice(1).filter((l) => l.trim().length > 0),
        });
      } else {
        blocks.push({ type: "quote", lines: qLines });
      }
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i] ?? "")) {
        items.push((lines[i] ?? "").replace(/^\s*[-*+]\s+/, ""));
        i += 1;
      }
      blocks.push({ type: "ul", items });
      continue;
    }

    // Ordered list
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i] ?? "")) {
        items.push((lines[i] ?? "").replace(/^\s*\d+[.)]\s+/, ""));
        i += 1;
      }
      blocks.push({ type: "ol", items });
      continue;
    }

    // Paragraph
    const para: string[] = [line];
    i += 1;
    while (
      i < lines.length &&
      (lines[i] ?? "").trim() &&
      !/^```/.test(lines[i] ?? "") &&
      !/^#{1,4}\s+/.test(lines[i] ?? "") &&
      !/^>\s?/.test(lines[i] ?? "") &&
      !/^\s*[-*+]\s+/.test(lines[i] ?? "") &&
      !/^\s*\d+[.)]\s+/.test(lines[i] ?? "") &&
      !(lines[i]!.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1] ?? ""))
    ) {
      para.push(lines[i]!);
      i += 1;
    }
    blocks.push({ type: "p", text: para.join("\n") });
  }
  return blocks;
}

function RichInlines(props: {
  text: string;
  onOpenFile?: (path: string, line?: number) => void;
}): ReactElement {
  const parts: Inline[] = parseInlines(props.text);
  const renderRefs = (raw: string) => {
    const refs = props.onOpenFile ? findFileRefs(raw) : [];
    if (!props.onOpenFile || !refs.length) return raw;
    const out: ReactElement[] = [];
    let last = 0;
    refs.forEach((r, idx) => {
      if (r.start > last) out.push(<span key={`t-${idx}`}>{raw.slice(last, r.start)}</span>);
      out.push(
        <button
          key={`r-${idx}`}
          type="button"
          className="file-ref"
          onClick={() => props.onOpenFile?.(r.path, r.line)}
        >
          {raw.slice(r.start, r.end)}
        </button>,
      );
      last = r.end;
    });
    if (last < raw.length) out.push(<span key="tail">{raw.slice(last)}</span>);
    return out;
  };
  return (
    <>
      {parts.map((p, idx) => {
        if (p.type === "code") {
          return (
            <code key={idx} className="md-code">
              {renderRefs(p.text)}
            </code>
          );
        }
        if (p.type === "strong") return <strong key={idx}>{renderRefs(p.text)}</strong>;
        if (p.type === "em") return <em key={idx}>{renderRefs(p.text)}</em>;
        if (p.type === "link") {
          return (
            <a key={idx} className="md-link" href={p.href} target="_blank" rel="noreferrer noopener">
              {p.text}
            </a>
          );
        }
        return <span key={idx}>{renderRefs(p.text)}</span>;
      })}
    </>
  );
}

const ALERT_LABELS: Record<"note" | "tip" | "important" | "warning" | "caution", string> = {
  note: "说明 NOTE",
  tip: "建议 TIP",
  important: "重点 IMPORTANT",
  warning: "注意 WARNING",
  caution: "警告 CAUTION",
};

export function ArtifactCard(props: {
  artifact: ArtifactPayload;
  onOpenModal: (artifact: ArtifactPayload) => void;
  onProceed?: (artifact: ArtifactPayload) => void;
  onOpenFile?: (path: string) => void;
  disabled?: boolean;
}): ReactElement {
  const meta = kindMeta(props.artifact.kind);
  const lineCount = props.artifact.content.split(/\r?\n/).length;

  return (
    <div className={`artifact-card ${meta.cls}`}>
      <div className="artifact-card-head">
        <span className="artifact-kind-badge">
          {meta.icon} {meta.label}
        </span>
        <span className="artifact-meta-info">{lineCount} 行</span>
        {props.artifact.path && props.onOpenFile ? (
          <button
            type="button"
            className="artifact-path-link"
            title={`在编辑器中打开 ${props.artifact.path}`}
            onClick={() => props.onOpenFile?.(props.artifact.path)}
          >
            {props.artifact.name}
          </button>
        ) : (
          <span className="artifact-meta-info">{props.artifact.name}</span>
        )}
      </div>
      <div className="artifact-card-title">{props.artifact.title}</div>
      {props.artifact.summary ? (
        <div className="artifact-card-summary">{props.artifact.summary}</div>
      ) : null}
      <div className="artifact-card-actions">
        <button
          type="button"
          className="btn"
          onClick={() => props.onOpenModal(props.artifact)}
        >
          查看完整文档
        </button>
        {props.artifact.requestFeedback && props.onProceed ? (
          <button
            type="button"
            className="btn primary"
            disabled={props.disabled}
            onClick={() => props.onProceed?.(props.artifact)}
          >
            ✓ 批准并执行
          </button>
        ) : null}
      </div>
    </div>
  );
}

export function ArtifactModal(props: {
  artifact: ArtifactPayload | null;
  onClose: () => void;
  onProceed?: (artifact: ArtifactPayload) => void;
  onOpenFile?: (path: string, line?: number) => void;
  onStatus?: (msg: string) => void;
  disabled?: boolean;
}): ReactElement | null {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!props.artifact) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") props.onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [props.artifact, props.onClose]);

  if (!props.artifact) return null;
  const art = props.artifact;
  const meta = kindMeta(art.kind);
  const blocks = parseArtifactMarkdown(art.content);

  async function copyMarkdown(): Promise<void> {
    try {
      await navigator.clipboard.writeText(art.content);
      setCopied(true);
      props.onStatus?.(`已复制 Markdown：${art.title}`);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      props.onStatus?.("复制失败");
    }
  }

  return (
    <div
      className="artifact-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={art.title}
      onClick={props.onClose}
    >
      <div className="artifact-modal" onClick={(e) => e.stopPropagation()}>
        <header className="artifact-modal-head">
          <div className="artifact-modal-title-wrap">
            <span className={`artifact-kind-badge ${meta.cls}`}>
              {meta.icon} {meta.label}
            </span>
            <h3>{art.title}</h3>
            {art.path ? <span className="artifact-modal-path">{art.path}</span> : null}
          </div>
          <div className="artifact-modal-head-actions">
            <button type="button" className="btn" onClick={() => void copyMarkdown()}>
              {copied ? "已复制 ✓" : "复制 Markdown"}
            </button>
            {art.path && props.onOpenFile ? (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  props.onOpenFile?.(art.path);
                  props.onClose();
                }}
              >
                在编辑器打开
              </button>
            ) : null}
            <button type="button" className="btn" onClick={props.onClose}>
              关闭
            </button>
          </div>
        </header>
        <div className="artifact-modal-body">
          {blocks.map((b, idx) => {
            if (b.type === "heading") {
              const Tag = b.level === 1 ? "h2" : b.level === 2 ? "h3" : b.level === 3 ? "h4" : "h5";
              return (
                <Tag key={idx} className={`art-h art-h${b.level}`}>
                  <RichInlines text={b.text} onOpenFile={props.onOpenFile} />
                </Tag>
              );
            }
            if (b.type === "hr") return <hr key={idx} className="art-hr" />;
            if (b.type === "code") {
              return (
                <pre key={idx} className="art-code">
                  {b.lang ? <div className="art-code-lang">{b.lang}</div> : null}
                  <code>{b.code}</code>
                </pre>
              );
            }
            if (b.type === "alert") {
              return (
                <div key={idx} className={`art-alert tone-${b.tone}`}>
                  <div className="art-alert-title">{ALERT_LABELS[b.tone]}</div>
                  <div className="art-alert-body">
                    {b.lines.map((l, j) => (
                      <p key={j}>
                        <RichInlines text={l} onOpenFile={props.onOpenFile} />
                      </p>
                    ))}
                  </div>
                </div>
              );
            }
            if (b.type === "table") {
              return (
                <div key={idx} className="art-table-wrap">
                  <table className="art-table">
                    <thead>
                      <tr>
                        {b.headers.map((h, j) => (
                          <th key={j}>
                            <RichInlines text={h} onOpenFile={props.onOpenFile} />
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {b.rows.map((r, ri) => (
                        <tr key={ri}>
                          {b.headers.map((_, ci) => (
                            <td key={ci}>
                              <RichInlines text={r[ci] ?? ""} onOpenFile={props.onOpenFile} />
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              );
            }
            if (b.type === "ul" || b.type === "ol") {
              const Tag = b.type === "ul" ? "ul" : "ol";
              return (
                <Tag key={idx} className="art-list">
                  {b.items.map((item, j) => (
                    <li key={j}>
                      <RichInlines text={item} onOpenFile={props.onOpenFile} />
                    </li>
                  ))}
                </Tag>
              );
            }
            if (b.type === "quote") {
              return (
                <blockquote key={idx} className="art-quote">
                  {b.lines.map((l, j) => (
                    <p key={j}>
                      <RichInlines text={l} onOpenFile={props.onOpenFile} />
                    </p>
                  ))}
                </blockquote>
              );
            }
            return (
              <p key={idx} className="art-p">
                <RichInlines text={b.text} onOpenFile={props.onOpenFile} />
              </p>
            );
          })}
        </div>
        {art.requestFeedback && props.onProceed ? (
          <footer className="artifact-modal-foot">
            <span className="artifact-foot-hint">审阅计划无误后，可一键切换到 Agent 模式按此计划实施</span>
            <button
              type="button"
              className="btn primary"
              disabled={props.disabled}
              onClick={() => {
                props.onProceed?.(art);
                props.onClose();
              }}
            >
              ✓ 批准并执行
            </button>
          </footer>
        ) : null}
      </div>
    </div>
  );
}
