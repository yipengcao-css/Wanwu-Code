/**
 * RFC 6068 `mailto:` URI builder with Windows ShellExecute length safety (~2048 chars).
 */

export interface MailtoInput {
  to?: string;
  cc?: string;
  subject?: string;
  body?: string;
}

export interface MailtoBuildResult {
  url: string;
  truncated: boolean;
}

const MAX_MAILTO_URL_LEN = 1900;
const TRUNCATE_NOTICE = "\r\n\r\n[正文较长，完整富文本已复制到剪贴板，请按 Ctrl+A 后 Ctrl+V 粘贴]";

function extractSingleEmail(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const angle = trimmed.match(/<\s*([^<>\s@]+@[^<>\s@]+)\s*>/);
  if (angle?.[1]) return angle[1].trim();
  return trimmed;
}

function normalizeRecipientsForUri(raw?: string): string {
  if (!raw) return "";
  return raw
    .replace(/[\r\n]+/g, ",")
    .split(/[;,；，]+/)
    .map(extractSingleEmail)
    .filter(Boolean)
    .join(",");
}

function encodeRfc6068(value: string): string {
  return encodeURIComponent(value.replace(/\r?\n/g, "\r\n"));
}

/**
 * Build a safe `mailto:` URL that launches Outlook / default mail client on Windows
 * without hitting Windows' ~2048-char ShellExecute URL limit.
 */
export function buildMailtoUrl(input: MailtoInput, maxUrlLen = MAX_MAILTO_URL_LEN): MailtoBuildResult {
  const to = normalizeRecipientsForUri(input.to);
  const cc = normalizeRecipientsForUri(input.cc);
  const subject = (input.subject ?? "").replace(/[\r\n]+/g, " ").trim();
  const body = (input.body ?? "").trim();

  const baseParams: string[] = [];
  if (cc) baseParams.push(`cc=${encodeRfc6068(cc)}`);
  if (subject) baseParams.push(`subject=${encodeRfc6068(subject)}`);

  const head = `mailto:${encodeURIComponent(to).replace(/%40/g, "@").replace(/%2C/g, ",")}`;
  const prefix = baseParams.length ? `${head}?${baseParams.join("&")}` : head;

  if (!body) {
    return { url: prefix, truncated: false };
  }

  const sep = baseParams.length ? "&" : "?";
  const fullBodyEncoded = encodeRfc6068(body);
  const fullUrl = `${prefix}${sep}body=${fullBodyEncoded}`;
  if (fullUrl.length <= maxUrlLen) {
    return { url: fullUrl, truncated: false };
  }

  const noticeEncoded = encodeRfc6068(TRUNCATE_NOTICE);
  const budget = maxUrlLen - prefix.length - sep.length - "body=".length - noticeEncoded.length;
  if (budget <= 0) {
    const safeTrunc = `${prefix}${sep}body=${noticeEncoded}`
      .slice(0, maxUrlLen)
      .replace(/%[0-9A-Fa-f]?$/, "");
    return { url: safeTrunc, truncated: true };
  }

  // Binary search the longest UTF-16 prefix whose encoded length fits in `budget`
  let lo = 0;
  let hi = body.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (encodeRfc6068(body.slice(0, mid)).length <= budget) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  const clipped = body.slice(0, lo).trimEnd();
  return {
    url: `${prefix}${sep}body=${encodeRfc6068(clipped)}${noticeEncoded}`,
    truncated: true,
  };
}
