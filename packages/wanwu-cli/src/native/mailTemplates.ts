import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertInsideWorkspace } from "./workspacePaths.js";
import type { ToolResult } from "./tools.js";

export type MailTemplateId = "sev-a" | "sev-b" | "sev-c" | "convert-en" | "custom";

export interface DraftEmailArgs {
  template?: string;
  srNumber?: string;
  caseTitle?: string;
  subject?: string;
  to?: string;
  cc?: string;
  customerName?: string;
  engineerName?: string;
  severity?: string;
  issueDefinition?: string;
  issueScope?: string;
  initialFeedback?: string;
  actionPlan?: string;
  msTicketId?: string;
  body?: string;
  html?: string;
  signature?: string;
  missingFields?: string[];
  includeDefaultCc?: boolean;
}

export interface RenderedMailDraft {
  template: MailTemplateId;
  templateLabel: string;
  to: string;
  cc: string;
  subject: string;
  html: string;
  text: string;
  missingFields: string[];
  emlPath?: string;
  suggestedFileName: string;
}

export const MAIL_DRAFT_START = "[[WANWU_MAIL_DRAFT]]";
export const MAIL_DRAFT_END = "[[/WANWU_MAIL_DRAFT]]";

const DEFAULT_ENGINEER_PLACEHOLDER = "【请填写工程师姓名】";
const DEFAULT_CC = "";
const DEFAULT_EN_SIGNATURE_HTML = [
  `<div style="margin-top: 20px; padding-top: 12px; border-top: 1px solid #ddd; font-size: 13px; color: #333; line-height: 1.6;">`,
  `  <div><strong>[Your Name]</strong> | [Title] | [Team / Company]</div>`,
  `  <div>Support direct line: [Phone] &nbsp; Case submission &amp; history: <a href="https://support.azure.cn/support/support-azure" target="_blank" rel="noopener">https://support.azure.cn/support/support-azure</a></div>`,
  `  <div>If you have any feedback about my work, please contact me or my manager at [Manager Email]</div>`,
  `</div>`,
].join("\n");

const DEFAULT_EN_SIGNATURE_TEXT = [
  "[Your Name] | [Title] | [Team / Company]",
  "Support direct line: [Phone]  Case submission & history: https://support.azure.cn/support/support-azure",
  "If you have any feedback about my work, please contact me or my manager at [Manager Email]",
].join("\n");

const SHARED_STYLE = `<style>
body { font-family: "Microsoft YaHei", Arial, sans-serif; line-height: 1.6; font-size: 14px; text-align: left; color: #1f2328; }
p { text-align: left; margin: 0.5em 0; }
div { text-align: left; }
.section-title { white-space: pre-line; font-weight: bold; margin-top: 1em; text-align: left; }
a { color: blue; text-decoration: underline; }
pre { background-color: #f5f5f5; padding: 10px; border-radius: 4px; overflow-x: auto; font-family: Consolas, monospace; }
hr { border: 0; height: 1px; background: #ddd; margin: 15px 0; }
.business-impact { margin: 15px 0; padding: 10px; background-color: #f8f9fa; border-left: 4px solid #dc3545; }
.action-plan-placeholder { background-color: #fff8e1; border-left: 4px solid #ffc107; padding: 12px; margin: 10px 0; color: #856404; }
</style>`;

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function multilineToHtml(s: string): string {
  return escapeHtml(s.trim()).replace(/\r?\n/g, "<br>");
}

export function normalizeTemplateId(raw?: string, severity?: string): MailTemplateId {
  const v = (raw ?? "").trim().toLowerCase().replace(/[\s_]+/g, "-");
  if (v === "sev-a" || v === "seva" || v === "a") return "sev-a";
  if (v === "sev-b" || v === "sevb" || v === "b") return "sev-b";
  if (v === "sev-c" || v === "sevc" || v === "c") return "sev-c";
  if (v === "convert" || v === "convert-en" || v === "escalate" || v === "microsoft") return "convert-en";
  if (v === "custom") return "custom";
  const sev = (severity ?? "").trim().toUpperCase();
  if (sev === "A" || sev === "SEV A" || sev === "SEVA") return "sev-a";
  if (sev === "B" || sev === "SEV B" || sev === "SEVB") return "sev-b";
  return "sev-c";
}

function templateLabel(id: MailTemplateId): string {
  switch (id) {
    case "sev-a":
      return "Sev A 中文首响";
    case "sev-b":
      return "Sev B 中文首响";
    case "sev-c":
      return "Sev C 中文首响";
    case "convert-en":
      return "Convert 英文转微软";
    case "custom":
      return "自定义邮件";
  }
}

export function mergeAddressList(primary?: string, extra?: string): string {
  const parts = `${primary ?? ""};${extra ?? ""}`
    .split(/[;,\r\n]+/)
    .map((s) => s.replace(/[\r\n]+/g, " ").trim())
    .filter(Boolean);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const addr of parts) {
    const key = addr.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(addr);
  }
  return out.join("; ");
}

function sanitizeFileName(name: string): string {
  const cleaned = name
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 96);
  return cleaned || `mail-draft-${Date.now()}`;
}

const ATTACHMENT_BOILERPLATE_RE =
  /(?:[【\[（(]\s*本案例有附件[\s,，、;；:：!！。\-]*请?注意查看[\s!！。]*[】\]）)]|本案例有附件[\s,，、;；:：!！。\-]*请?注意查看[\s!！。]*)/gi;
const ORG_ID_BOILERPLATE_RE =
  /(?:[【\[（(]\s*org\s*_?\s*id\s*[:：]\s*[^\s,，;；。.!！|()（）【】\[\]]+\s*[】\]）)]|(?<![A-Za-z0-9_])org\s*_?\s*id\s*[:：]\s*[^\s,，;；。.!！|()（）【】\[\]]+)/gi;

/**
 * Remove internal ticket-portal boilerplate that should never appear in customer emails:
 * - "本案例有附件注意查看" (and punctuation/bracket variants)
 * - "OrgId:xxxxx" (ASCII/fullwidth colon, case-insensitive)
 * Preserves all meaningful technical comment text untouched.
 */
export function sanitizeEmailCommentText(raw?: string): string {
  if (!raw) return "";
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const cleanedLines: string[] = [];

  for (const line of lines) {
    let next = line;
    let changed = false;

    const afterAttach = next.replace(ATTACHMENT_BOILERPLATE_RE, () => {
      changed = true;
      return " ";
    });
    next = afterAttach;

    const afterOrg = next.replace(ORG_ID_BOILERPLATE_RE, () => {
      changed = true;
      return " ";
    });
    next = afterOrg;

    if (changed) {
      next = next
        .replace(/([,，;；、|])\s*([,，;；、|])+/g, "$1")
        .replace(/^\s*[,，;；、|·\-:：。.]+\s*/g, "")
        .replace(/\s*[,，;；、|·\-]+\s*$/g, "")
        .replace(/[ \t]{2,}/g, " ")
        .trim();
      if (!next) continue;
    }

    cleanedLines.push(next);
  }

  return cleanedLines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function buildSubject(args: DraftEmailArgs): string {
  const override = sanitizeEmailCommentText(args.subject);
  if (override) return override;
  const sr = args.srNumber?.trim().replace(/^SR_/i, "");
  const title = sanitizeEmailCommentText(args.caseTitle);
  if (sr && title) return `SR_${sr}_${title}`;
  if (sr) return `SR_${sr}`;
  if (title) return title;
  return "Azure 技术支持工单回复";
}

function zhSeverityMeta(id: "sev-a" | "sev-b" | "sev-c"): {
  level: string;
  slaLine: string;
  slaPlain: string;
  businessImpactHtml: string;
  businessImpactPlain: string;
} {
  if (id === "sev-a") {
    return {
      level: "A级",
      slaLine:
        '• 您的服务请求的 <a href="https://www.azure.cn/zh-cn/support/plans" target="_blank" rel="noopener" style="color: blue; text-decoration: underline;">严重级别</a> 为A级，在对问题进行调查分析期间，我们将每小时与您沟通一次最新进展，并需要您配合持续操作验证。若1小时内无法联系到您，我们将按照支持策略降级至B级。在问题解决以后，我们会与您联系并确认是否可以关闭此案例。',
      slaPlain:
        "• 您的服务请求的严重级别为A级，在对问题进行调查分析期间，我们将每小时与您沟通一次最新进展，并需要您配合持续操作验证。若1小时内无法联系到您，我们将按照支持策略降级至B级。在问题解决以后，我们会与您联系并确认是否可以关闭此案例。",
      businessImpactHtml: `<div class="business-impact" style="margin: 15px 0; padding: 10px; background-color: #f8f9fa; border-left: 4px solid #dc3545;">
您当前的服务请求严重级别为A级，这意味着该问题已经对您生产造成了严重影响，请您提供当前的商业影响：<br>
· 是否影响到生产环境：<br>
· 具体影响到什么服务：<br>
· 受影响的服务用于什么业务：<br>
· 影响到具体多少的用户量：<br>
是否可以和工程师7 * 24一起工作直到问题解决：<br>
</div>`,
      businessImpactPlain: [
        "您当前的服务请求严重级别为A级，这意味着该问题已经对您生产造成了严重影响，请您提供当前的商业影响：",
        "· 是否影响到生产环境：",
        "· 具体影响到什么服务：",
        "· 受影响的服务用于什么业务：",
        "· 影响到具体多少的用户量：",
        "是否可以和工程师7 * 24一起工作直到问题解决：",
      ].join("\n"),
    };
  }
  if (id === "sev-b") {
    return {
      level: "B级",
      slaLine:
        '• 您的服务请求的 <a href="https://www.azure.cn/zh-cn/support/plans" target="_blank" rel="noopener" style="color: blue; text-decoration: underline;">严重级别</a> 为B级，在对问题进行调查分析期间，我们将至少每个工作日向您报告一次最新进展。在问题解决以后，我们会与您联系并确认是否可以关闭此案例。',
      slaPlain:
        "• 您的服务请求的严重级别为B级，在对问题进行调查分析期间，我们将至少每个工作日向您报告一次最新进展。在问题解决以后，我们会与您联系并确认是否可以关闭此案例。",
      businessImpactHtml: "",
      businessImpactPlain: "",
    };
  }
  return {
    level: "C级",
    slaLine:
      '• 您的服务请求的 <a href="https://www.azure.cn/zh-cn/support/plans" target="_blank" rel="noopener" style="color: blue; text-decoration: underline;">严重级别</a> 为C级，在对问题进行调查分析期间，我们将至少每三个工作日向您报告一次最新进展。在问题解决以后，我们会与您联系并确认是否可以关闭此案例。',
    slaPlain:
      "• 您的服务请求的严重级别为C级，在对问题进行调查分析期间，我们将至少每三个工作日向您报告一次最新进展。在问题解决以后，我们会与您联系并确认是否可以关闭此案例。",
    businessImpactHtml: "",
    businessImpactPlain: "",
  };
}

function enSeverityNotice(severity?: string): string {
  const s = (severity ?? "C").trim().toUpperCase().replace(/^SEV\s*/i, "");
  if (s === "A") {
    return "The severity level of your service request has been set as A. During the investigation we will communicate updates with you every hour and require your continuous cooperation for troubleshooting. If we cannot reach you within 1 hour, the case will be downgraded to severity B per support policy. After the problem is resolved, we will contact you to verify if the case is ready to be closed.";
  }
  if (s === "B") {
    return "The severity level of your service request has been set as B. During the investigation you can expect to receive an update on the progress at least once every business day. After the problem is resolved, we will contact you to verify if the case is ready to be closed.";
  }
  return "The severity level of your service request has been set as C. During the investigation you can expect to receive an update on the progress at least once every 3 business days. After the problem is resolved, we will contact you to verify if the case is ready to be closed.";
}

export function renderMailDraft(
  args: DraftEmailArgs,
  defaults?: { engineerName?: string; defaultCc?: string; signature?: string },
): RenderedMailDraft {
  const template = normalizeTemplateId(args.template, args.severity);
  const missing = new Set<string>(
    (args.missingFields ?? []).map((s) => String(s).trim()).filter(Boolean),
  );

  const engineerName =
    args.engineerName?.trim() ||
    defaults?.engineerName?.trim() ||
    process.env.WANWU_MAIL_ENGINEER?.trim() ||
    DEFAULT_ENGINEER_PLACEHOLDER;
  const defaultCc =
    args.includeDefaultCc === false
      ? ""
      : defaults?.defaultCc?.trim() || process.env.WANWU_MAIL_DEFAULT_CC?.trim() || DEFAULT_CC;
  const to = mergeAddressList(args.to);
  const cc = mergeAddressList(args.cc, defaultCc);
  const subject = buildSubject(args);

  if (!to) missing.add("收件人邮箱 (To)");
  if (!args.srNumber?.trim() && !args.subject?.trim() && template !== "custom") {
    missing.add("案例编号 (SR Number)");
  }

  let html = "";
  let text = "";

  if (template === "sev-a" || template === "sev-b" || template === "sev-c") {
    const customer = args.customerName?.trim() || "客户";
    if (!args.customerName?.trim()) missing.add("客户姓名");
    const cleanIssueDef = sanitizeEmailCommentText(args.issueDefinition);
    const issueDef = cleanIssueDef || "【待补充问题定义】";
    if (!cleanIssueDef) missing.add("问题定义");
    const issueScope = sanitizeEmailCommentText(args.issueScope) || "协助您调查上述问题";
    const feedback = sanitizeEmailCommentText(args.initialFeedback);
    const meta = zhSeverityMeta(template);
    const titleStyle = 'white-space: pre-line; font-weight: bold; margin-top: 1em; text-align: left;';

    html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
${SHARED_STYLE}
</head>
<body style='font-family: "Microsoft YaHei", Arial, sans-serif; line-height: 1.6; font-size: 14px; text-align: left; color: #1f2328;'>
<p style="margin: 0.5em 0;">尊敬的${escapeHtml(customer)}先生/女士：</p>
<p style="margin: 0.5em 0;">您好！</p>
<p style="margin: 0.5em 0;">感谢您联系世纪互联Microsoft Azure技术支持中心，我是Microsoft Azure技术支持工程师${escapeHtml(engineerName)}，很高兴有机会协助您处理问题。您可以随时通过邮件标题中的数字案例号码与我们联系。（为了更好地保证技术支持工作的质量，在您回复邮件时，请选择"回复所有人"）</p>
<br>
<p style="margin: 0.5em 0;">为准确地定位问题，现提供以下问题定义及处理范围，如果您对此有任何异议，请及时告知我们。</p>
<div class="section-title" style="${titleStyle}">问题定义：<br>===========</div>
<div>${multilineToHtml(issueDef)}</div>
<div class="section-title" style="${titleStyle}"><br>处理范围：<br>===========</div>
<div>${multilineToHtml(issueScope)}</div>
<div class="section-title" style="${titleStyle}"><br>*初步调查反馈：<br>==============</div>
<div>${feedback ? multilineToHtml(feedback) : "&nbsp;"}</div>
${meta.businessImpactHtml ? `\n${meta.businessImpactHtml}\n` : ""}
<div class="section-title" style="${titleStyle}"><br>温馨提示：<br>===========</div>
<div>
${meta.slaLine}<br>
• 您也可以参阅 <a href="https://support.azure.cn/docs/azure-operations-guide/index.html" target="_blank" rel="noopener" style="color: blue; text-decoration: underline;">常用操作指南</a>，快速了解Azure 支持中的热点话题，进行自助定位与解决问题。<br>
• 如果您对我们的产品和服务有任何意见或建议，可以发送邮件至 <a href="mailto:feedback@oe.21vianet.com" style="color: blue; text-decoration: underline;">feedback@oe.21vianet.com</a>。我们的客服专员将会尽快与您联系，为您提供反馈信息并协商解决方案。<br>
• 如果您想快速咨询，请点击 <a href="https://support.azure.cn/zh-cn/support/support-azure/?chatbot=unfolded" target="_blank" rel="noopener" style="color: blue; text-decoration: underline;">在线客服</a>，获取即时解答。<br><br>
感谢您的理解和支持，祝您工作顺利！
</div>
</body>
</html>`;

    text = [
      `尊敬的${customer}先生/女士：`,
      "",
      "您好！",
      `感谢您联系世纪互联Microsoft Azure技术支持中心，我是Microsoft Azure技术支持工程师${engineerName}，很高兴有机会协助您处理问题。您可以随时通过邮件标题中的数字案例号码与我们联系。（为了更好地保证技术支持工作的质量，在您回复邮件时，请选择"回复所有人"）`,
      "",
      "为准确地定位问题，现提供以下问题定义及处理范围，如果您对此有任何异议，请及时告知我们。",
      "",
      "问题定义：",
      "===========",
      issueDef,
      "",
      "处理范围：",
      "===========",
      issueScope,
      "",
      "*初步调查反馈：",
      "==============",
      feedback || "",
      meta.businessImpactPlain ? `\n${meta.businessImpactPlain}` : "",
      "",
      "温馨提示：",
      "===========",
      meta.slaPlain,
      "• 您也可以参阅 常用操作指南 (https://support.azure.cn/docs/azure-operations-guide/index.html)，快速了解Azure 支持中的热点话题，进行自助定位与解决问题。",
      "• 如果您对我们的产品和服务有任何意见或建议，可以发送邮件至 feedback@oe.21vianet.com。",
      "• 如果您想快速咨询，请点击 在线客服 (https://support.azure.cn/zh-cn/support/support-azure/?chatbot=unfolded)，获取即时解答。",
      "",
      "感谢您的理解和支持，祝您工作顺利！",
    ]
      .filter((line, idx, arr) => !(line === "" && arr[idx - 1] === ""))
      .join("\n");
  } else if (template === "convert-en") {
    const customer = args.customerName?.trim() || "Customer";
    if (!args.customerName?.trim()) missing.add("Customer Name");
    const cleanIssueDef = sanitizeEmailCommentText(args.issueDefinition);
    const issueDef = cleanIssueDef || "[Pending Issue Definition]";
    if (!cleanIssueDef) missing.add("Issue Definition");
    const issueScope =
      sanitizeEmailCommentText(args.issueScope) || "I will assist you in investigating this issue.";
    const msTicket = args.msTicketId?.trim() || "[待补充微软工单号]";
    if (!args.msTicketId?.trim()) missing.add("微软工单号 (msTicketId)");

    const defaultActionPlan = [
      "Azure service in China is operated by 21Vianet, based on the technologies licensed from Microsoft. When you submit this ticket, you have agreed that we could contact Microsoft engineers for a joint investigation if the issue is technical complex, and grant Microsoft engineers' permission to collect and access your support data. So we have escalated your problem to the Microsoft Technical Team.",
      `Next, a Microsoft technical engineer will contact you and help you in ticket ${msTicket}. To avoid syncing duplicate information, the 21Vianet ticket will be closed and all the subsequent investigation will be continued in ticket ${msTicket}. Thanks for your understanding.`,
    ].join("\n");
    const actionPlan = sanitizeEmailCommentText(args.actionPlan) || defaultActionPlan;
    const noticeSla = enSeverityNotice(args.severity);
    const customSig =
      args.signature?.trim() ||
      defaults?.signature?.trim() ||
      process.env.WANWU_MAIL_SIGNATURE?.trim();
    const sigHtml = customSig
      ? `<div style="margin-top: 20px; padding-top: 12px; border-top: 1px solid #ddd; font-size: 13px; color: #333;">${multilineToHtml(customSig)}</div>`
      : DEFAULT_EN_SIGNATURE_HTML;
    const sigText = customSig || DEFAULT_EN_SIGNATURE_TEXT;
    const titleStyle = 'white-space: pre-line; font-weight: bold; margin-top: 1em; text-align: left;';

    html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
${SHARED_STYLE}
</head>
<body style='font-family: "Microsoft YaHei", Arial, sans-serif; line-height: 1.6; font-size: 14px; text-align: left; color: #1f2328;'>
<p style="margin: 0.5em 0;">Hello ${escapeHtml(customer)},</p>
<p style="margin: 0.5em 0;">Thank you for choosing Microsoft Azure operated by 21Vianet. I will be the support professional to work with you on this ticket. I am glad to have the opportunity to work with you. You may contact us referring the digit service request number in the email subject. To ensure the service quality, please select "Reply to All" when replying to the emails.</p>
<p style="margin: 0.5em 0;">Here I am providing you the issue definition and case scope as below.</p>
<div class="section-title" style="${titleStyle}">Issue Definition：<br>===========</div>
<div>${multilineToHtml(issueDef)}</div>
<div class="section-title" style="${titleStyle}"><br>Issue Scope：<br>===========</div>
<div>${multilineToHtml(issueScope)}</div>
<div class="section-title" style="${titleStyle}"><br>Action Plan：<br>==============</div>
<div>${multilineToHtml(actionPlan)}</div>
<p style="margin: 1em 0 0.5em;">If you do not agree with the scope defined above, or would like to amend it, please let me know as soon as possible.</p>
<div class="section-title" style="${titleStyle}">Notice:<br>===========</div>
<div>
• ${escapeHtml(noticeSla)}<br>
• You may also refer to <a href="https://support.azure.cn/docs/azure-operations-guide/index.html" target="_blank" rel="noopener" style="color: blue; text-decoration: underline;">Azure Operations Guide</a>, for more hot topics on Azure support, and self-help on issue troubleshooting and resolution.<br>
• If you have any suggestion or comment on our product or service, please send emails to <a href="mailto:feedback@oe.21vianet.com" style="color: blue; text-decoration: underline;">feedback@oe.21vianet.com</a>. Our service supervisor will contact you as soon as possible.
</div>
${sigHtml}
</body>
</html>`;

    text = [
      `Hello ${customer},`,
      'Thank you for choosing Microsoft Azure operated by 21Vianet. I will be the support professional to work with you on this ticket. I am glad to have the opportunity to work with you. You may contact us referring the digit service request number in the email subject. To ensure the service quality, please select "Reply to All" when replying to the emails.',
      "",
      "Here I am providing you the issue definition and case scope as below.",
      "Issue Definition：",
      "===========",
      issueDef,
      "",
      "Issue Scope：",
      "===========",
      issueScope,
      "",
      "Action Plan：",
      "==============",
      actionPlan,
      "",
      "If you do not agree with the scope defined above, or would like to amend it, please let me know as soon as possible.",
      "Notice:",
      "===========",
      `• ${noticeSla}`,
      "• You may also refer to Azure Operations Guide (https://support.azure.cn/docs/azure-operations-guide/index.html), for more hot topics on Azure support, and self-help on issue troubleshooting and resolution.",
      "• If you have any suggestion or comment on our product or service, please send emails to feedback@oe.21vianet.com. Our service supervisor will contact you as soon as possible.",
      "",
      sigText,
    ].join("\n");
  } else {
    const rawBody =
      sanitizeEmailCommentText(args.body) || sanitizeEmailCommentText(args.issueDefinition) || "";
    html =
      args.html?.trim() ||
      `<!doctype html>
<html>
<head><meta charset="utf-8">${SHARED_STYLE}</head>
<body style='font-family: "Microsoft YaHei", Arial, sans-serif; line-height: 1.6; font-size: 14px; text-align: left; color: #1f2328;'>
<div>${multilineToHtml(rawBody)}</div>
</body>
</html>`;
    text = rawBody || html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  }

  return {
    template,
    templateLabel: templateLabel(template),
    to,
    cc,
    subject,
    html,
    text,
    missingFields: [...missing],
    suggestedFileName: `${sanitizeFileName(subject)}.eml`,
  };
}

function encodeRfc2047Utf8(value: string): string {
  if (/^[\x20-\x7e]*$/.test(value)) return value;
  const b64 = Buffer.from(value, "utf8").toString("base64");
  return `=?utf-8?b?${b64}?=`;
}

function wrapBase64(b64: string, width = 76): string {
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += width) {
    lines.push(b64.slice(i, i + width));
  }
  return lines.join("\r\n");
}

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

/** Build an Outlook/Foxmail-compatible RFC 5322 draft .eml with X-Unsent: 1. */
export function buildEmlDocument(draft: {
  to?: string;
  cc?: string;
  subject: string;
  html: string;
  text: string;
}): string {
  const boundary = `===============wanwu${Date.now()}${Math.floor(Math.random() * 1e6)}==`;
  const cleanTo = draft.to ? sanitizeHeaderValue(draft.to) : "";
  const cleanCc = draft.cc ? sanitizeHeaderValue(draft.cc) : "";
  const cleanSubject = sanitizeHeaderValue(draft.subject || "Untitled Draft") || "Untitled Draft";
  const headers = [
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    "MIME-Version: 1.0",
    "X-Unsent: 1",
    ...(cleanTo ? [`To: ${cleanTo}`] : []),
    ...(cleanCc ? [`Cc: ${cleanCc}`] : []),
    `Subject: ${encodeRfc2047Utf8(cleanSubject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <wanwu.${Date.now()}.${Math.floor(Math.random() * 1e9)}@wanwu.local>`,
  ];
  const plainB64 = wrapBase64(Buffer.from(draft.text || "", "utf8").toString("base64"));
  const htmlB64 = wrapBase64(Buffer.from(draft.html || "", "utf8").toString("base64"));

  return [
    ...headers,
    "",
    `--${boundary}`,
    'Content-Type: text/plain; charset="utf-8"',
    "MIME-Version: 1.0",
    "Content-Transfer-Encoding: base64",
    "",
    plainB64,
    "",
    `--${boundary}`,
    'Content-Type: text/html; charset="utf-8"',
    "MIME-Version: 1.0",
    "Content-Transfer-Encoding: base64",
    "",
    htmlB64,
    "",
    `--${boundary}--`,
    "",
  ].join("\r\n");
}

export function toolDraftEmail(workspaceRoot: string, args: DraftEmailArgs): ToolResult {
  const rendered = renderMailDraft(args);
  let emlPath: string | undefined;
  try {
    const rel = `.wanwu/mail-drafts/${rendered.suggestedFileName}`;
    const abs = assertInsideWorkspace(workspaceRoot, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, buildEmlDocument(rendered), "utf8");
    emlPath = rel;
  } catch {
    /* Workspace may be read-only or unavailable; UI can still copy/export via dialog */
  }
  const payload: RenderedMailDraft = { ...rendered, emlPath };
  const summaryLines = [
    `已生成邮件草稿（${payload.templateLabel}）`,
    `主题：${payload.subject}`,
    `收件人：${payload.to || "（未填）"}`,
    `抄送：${payload.cc || "（无）"}`,
    ...(payload.missingFields.length ? [`待补充字段：${payload.missingFields.join("、")}`] : []),
    ...(emlPath ? [`草稿文件：${emlPath}`] : []),
    "",
    `${MAIL_DRAFT_START}${JSON.stringify(payload)}${MAIL_DRAFT_END}`,
  ];
  return {
    ok: true,
    title: "DraftEmail",
    text: summaryLines.join("\n"),
  };
}
