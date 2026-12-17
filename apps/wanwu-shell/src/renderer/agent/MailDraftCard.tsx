import { useEffect, useState } from "react";

export interface MailDraftData {
  template: string;
  templateLabel: string;
  to: string;
  cc: string;
  subject: string;
  html: string;
  text: string;
  missingFields?: string[];
  emlPath?: string;
  suggestedFileName?: string;
}

const START_MARK = "[[WANWU_MAIL_DRAFT]]";
const END_MARK = "[[/WANWU_MAIL_DRAFT]]";

export function parseMailDraft(detail?: string): MailDraftData | null {
  if (!detail) return null;
  const start = detail.indexOf(START_MARK);
  const end = detail.indexOf(END_MARK);
  if (start < 0 || end < 0 || end <= start) return null;
  try {
    const raw = detail.slice(start + START_MARK.length, end);
    const parsed = JSON.parse(raw) as Partial<MailDraftData>;
    if (typeof parsed.html !== "string" || typeof parsed.subject !== "string") return null;
    return {
      template: String(parsed.template ?? "custom"),
      templateLabel: String(parsed.templateLabel ?? "邮件草稿"),
      to: String(parsed.to ?? ""),
      cc: String(parsed.cc ?? ""),
      subject: parsed.subject,
      html: parsed.html,
      text: String(parsed.text ?? ""),
      missingFields: Array.isArray(parsed.missingFields)
        ? parsed.missingFields.map((x) => String(x)).filter(Boolean)
        : [],
      emlPath: typeof parsed.emlPath === "string" ? parsed.emlPath : undefined,
      suggestedFileName:
        typeof parsed.suggestedFileName === "string" ? parsed.suggestedFileName : undefined,
    };
  } catch {
    return null;
  }
}

export function MailDraftCard(props: {
  draft: MailDraftData;
  onStatus: (text: string) => void;
}) {
  const [to, setTo] = useState(props.draft.to);
  const [cc, setCc] = useState(props.draft.cc);
  const [subject, setSubject] = useState(props.draft.subject);
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [autoMailto, setAutoMailto] = useState(true);

  useEffect(() => {
    void window.wanwu.mail
      .getProfile()
      .then((p) => setAutoMailto(p.autoOpenMode === "mailto"))
      .catch(() => undefined);
  }, []);

  async function toggleAutoMailto(checked: boolean): Promise<void> {
    setAutoMailto(checked);
    try {
      await window.wanwu.mail.saveProfile({
        autoOpenMode: checked ? "mailto" : "off",
        autoOpenDraft: checked,
      });
      props.onStatus(checked ? "已开启：邮件生成后自动通过 mailto 启动" : "已关闭：邮件生成后仅预览不自动启动");
    } catch (err) {
      props.onStatus(`保存设置失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const missing = props.draft.missingFields ?? [];

  async function copyRich(): Promise<void> {
    try {
      await window.wanwu.mail.copyRich({ html: props.draft.html, text: props.draft.text });
      setCopied(true);
      props.onStatus("已复制富文本邮件（可直接粘贴至 Outlook / 企微邮箱 / Foxmail）");
      setTimeout(() => setCopied(false), 2200);
    } catch (err) {
      props.onStatus(`复制失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function exportEml(): Promise<void> {
    if (busy) return;
    setBusy(true);
    try {
      const res = await window.wanwu.mail.exportEml({
        to,
        cc,
        subject,
        html: props.draft.html,
        text: props.draft.text,
        suggestedFileName: props.draft.suggestedFileName,
      });
      if (res.saved && res.path) {
        props.onStatus(`已导出 .eml 草稿 · ${res.path}`);
      }
    } catch (err) {
      props.onStatus(`导出失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  }

  async function openInOutlook(): Promise<void> {
    if (busy) return;
    setBusy(true);
    try {
      const res = await window.wanwu.mail.openEml({
        to,
        cc,
        subject,
        html: props.draft.html,
        text: props.draft.text,
        suggestedFileName: props.draft.suggestedFileName,
      });
      if (res.ok) {
        if (res.method === "outlook-com") {
          props.onStatus("已在 Outlook 中直接打开富文本草稿 ✓");
        } else if (res.method === "mailto") {
          props.onStatus("已通过 mailto 拉起邮件客户端（完整富文本已同步复制到剪贴板，Ctrl+A → Ctrl+V 可保留样式）");
        } else {
          props.onStatus("已通过 .eml 在 Outlook / 默认邮件客户端打开草稿 ✓");
        }
      } else {
        props.onStatus(`打开草稿失败：${res.error || "可改点 mailto 拉起或先导出 .eml"}`);
      }
    } catch (err) {
      props.onStatus(`打开草稿失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  }

  async function openViaMailto(): Promise<void> {
    if (busy) return;
    setBusy(true);
    try {
      const res = await window.wanwu.mail.openMailto({
        to,
        cc,
        subject,
        html: props.draft.html,
        text: props.draft.text,
        suggestedFileName: props.draft.suggestedFileName,
      });
      if (res.ok) {
        props.onStatus(
          res.truncated
            ? "已通过 mailto 拉起邮件客户端（正文超长已截断；完整富文本已复制到剪贴板，在正文 Ctrl+A → Ctrl+V 即可）"
            : "已通过 mailto 拉起邮件客户端（同时已复制富文本 HTML 到剪贴板，如需红色框/链接样式可 Ctrl+A → Ctrl+V）",
        );
      } else {
        props.onStatus(`mailto 启动失败：${res.error || "请检查系统默认邮件客户端设置"}`);
      }
    } catch (err) {
      props.onStatus(`mailto 启动失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mail-card" role="region" aria-label={`邮件草稿：${subject}`}>
      <div className="mail-card-head">
        <div className="mail-card-title-row">
          <span className={`mail-tpl-badge tpl-${props.draft.template}`}>
            {props.draft.templateLabel}
          </span>
          <span className="mail-card-subtitle">邮件草稿预览（可微调收件人/主题后直接用 Outlook 启动）</span>
        </div>
        <button
          type="button"
          className="scm-mini-btn"
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? "收起高度" : "放大预览"}
        </button>
      </div>

      {missing.length > 0 ? (
        <div className="mail-missing-banner" role="alert">
          待人工核对/补充字段：{missing.join("、")}
        </div>
      ) : null}

      <div className="mail-fields">
        <label className="mail-field-row">
          <span className="mail-field-key">收件人</span>
          <input
            type="text"
            value={to}
            onChange={(e) => setTo(e.target.value)}
            placeholder="填写收件人邮箱（多个用分号 ; 分隔）"
          />
        </label>
        <label className="mail-field-row">
          <span className="mail-field-key">抄送</span>
          <input
            type="text"
            value={cc}
            onChange={(e) => setCc(e.target.value)}
            placeholder="抄送邮箱（多个用分号 ; 分隔）"
          />
        </label>
        <label className="mail-field-row">
          <span className="mail-field-key">主题</span>
          <input
            type="text"
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
            placeholder="邮件主题"
          />
        </label>
      </div>

      <div className={`mail-preview-wrap${expanded ? " expanded" : ""}`}>
        <iframe
          title={`邮件预览 ${subject}`}
          srcDoc={props.draft.html}
          sandbox=""
          className="mail-preview-frame"
        />
      </div>

      <div className="mail-card-actions">
        <button
          type="button"
          className="btn primary"
          disabled={busy}
          onClick={() => void openViaMailto()}
          title="执行标准 mailto: 协议直接启动系统默认邮件客户端（Outlook 等），并同步复制富文本 HTML 到剪贴板"
        >
          mailto 启动邮件
        </button>
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={() => void openInOutlook()}
          title="通过 Outlook COM 或 .eml 草稿打开完整富文本邮件"
        >
          Outlook 富文本草稿
        </button>
        <button type="button" className="btn" onClick={() => void copyRich()}>
          {copied ? "已复制富文本 ✓" : "复制富文本"}
        </button>
        <button type="button" className="btn" disabled={busy} onClick={() => void exportEml()}>
          导出 .eml
        </button>
        <label
          className="mail-auto-toggle"
          style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 11.5, color: "var(--ww-muted)", marginLeft: "auto", cursor: "pointer" }}
          title="勾选后，每次生成邮件草稿会自动执行 mailto: 启动默认邮件客户端"
        >
          <input
            type="checkbox"
            checked={autoMailto}
            onChange={(e) => void toggleAutoMailto(e.target.checked)}
          />
          <span>生成后自动 mailto 启动</span>
        </label>
      </div>
    </div>
  );
}
