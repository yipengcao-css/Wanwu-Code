import { lookup } from "node:dns/promises";
import { fetchWithRetry, type FetchLike } from "@wanwu/providers";
import type { ToolResult } from "./tools.js";

const DEFAULT_FETCH_MAX_CHARS = 20_000;
const MAX_BODY_BYTES = 512 * 1024;
const MAX_REDIRECTS = 5;

function fetchMaxChars(): number {
  return Number(process.env.WANWU_WEB_FETCH_MAX_CHARS ?? "") || DEFAULT_FETCH_MAX_CHARS;
}

function isPrivateOrLocalHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (
    host === "localhost" ||
    host === "0.0.0.0" ||
    host === "::1" ||
    host === "::" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata.google.internal"
  ) {
    return true;
  }
  // IPv6 unique local (fc00::/7), link-local (fe80::/10), IPv4-mapped (::ffff:...)
  if (host.includes(":")) {
    if (/^(?:fc|fd|fe[89ab])[0-9a-f]{0,2}:/i.test(host)) return true;
    const v4MappedDotted = host.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
    if (v4MappedDotted?.[1]) return isPrivateOrLocalHost(v4MappedDotted[1]);
    const v4MappedHex = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
    if (v4MappedHex?.[1] && v4MappedHex?.[2]) {
      const hi = parseInt(v4MappedHex[1], 16);
      const lo = parseInt(v4MappedHex[2], 16);
      return isPrivateOrLocalHost(`${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`);
    }
    return false;
  }
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 169 && b === 254) return true; // link-local & AWS/GCP/Azure IMDS
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Alibaba IMDS 100.100.100.200
  }
  return false;
}

/** Validate an http(s) URL and block SSRF to loopback/private/metadata hosts unless opted in. */
export function checkSafeWebUrl(url: string): { ok: true; parsed: URL } | { ok: false; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, reason: `only http(s) URLs allowed: ${url}` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: `only http(s) URLs allowed: ${url}` };
  }
  if (process.env.WANWU_ALLOW_PRIVATE_URLS !== "1" && isPrivateOrLocalHost(parsed.hostname)) {
    return {
      ok: false,
      reason: `SSRF blocked: private/loopback/metadata host "${parsed.hostname}" is disallowed (set WANWU_ALLOW_PRIVATE_URLS=1 to allow)`,
    };
  }
  return { ok: true, parsed };
}

async function checkResolvedDnsSafe(hostname: string): Promise<string | undefined> {
  if (process.env.WANWU_ALLOW_PRIVATE_URLS === "1") return undefined;
  const host = hostname.trim().replace(/^\[|\]$/g, "");
  if (!host || /^(\d{1,3}\.){3}\d{1,3}$/.test(host) || host.includes(":")) return undefined;
  try {
    const addrs = await lookup(host, { all: true });
    for (const a of addrs) {
      if (isPrivateOrLocalHost(a.address)) {
        return `SSRF blocked: host "${hostname}" resolves to private/loopback address ${a.address}`;
      }
    }
  } catch {
    /* let fetch surface DNS failures directly */
  }
  return undefined;
}

/** Crude but safe HTML → text: drop script/style, strip tags, decode common entities. */
export function htmlToText(html: string): string {
  let text = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  text = text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ");
  return text
    .split("\n")
    .map((l) => l.replace(/[ \t]+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

async function readBodyCapped(res: Response, maxBytes: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return res.text();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.byteLength;
      if (total >= maxBytes) {
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
  }
  return new TextDecoder().decode(
    chunks.length === 1 ? chunks[0] : concatBytes(chunks),
  );
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((n, c) => n + c.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

export async function toolWebFetch(
  url: string,
  opts?: { fetchImpl?: FetchLike },
): Promise<ToolResult> {
  const safe = checkSafeWebUrl(url);
  if (!safe.ok) {
    return { ok: false, title: "WebFetch", text: safe.reason };
  }
  const fetchFn = opts?.fetchImpl ?? fetch;
  const checkDns = !opts?.fetchImpl;
  let currentUrl = url;
  let res: Response | undefined;
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const check = checkSafeWebUrl(currentUrl);
      if (!check.ok) {
        return { ok: false, title: "WebFetch", text: hop > 0 ? `redirect ${check.reason}` : check.reason };
      }
      if (checkDns) {
        const dnsErr = await checkResolvedDnsSafe(check.parsed.hostname);
        if (dnsErr) {
          return { ok: false, title: "WebFetch", text: hop > 0 ? `redirect ${dnsErr}` : dnsErr };
        }
      }
      res = await fetchWithRetry(fetchFn, currentUrl, {
        headers: { "user-agent": "wanwu-cli/1.0 (+https://github.com/yipengcao-css/Wanwu-Code)" },
        redirect: "manual",
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        if (!loc) break;
        await res.arrayBuffer().catch(() => undefined);
        if (hop === MAX_REDIRECTS) {
          return { ok: false, title: "WebFetch", text: `too many redirects (>${MAX_REDIRECTS}) for ${url}` };
        }
        currentUrl = new URL(loc, currentUrl).toString();
        continue;
      }
      break;
    }
  } catch (err) {
    return { ok: false, title: "WebFetch", text: `fetch failed: ${String(err)}` };
  }
  if (!res) {
    return { ok: false, title: "WebFetch", text: `fetch failed for ${url}` };
  }
  if (res.url) {
    const redirected = checkSafeWebUrl(res.url);
    if (!redirected.ok) {
      return { ok: false, title: "WebFetch", text: `redirect ${redirected.reason}` };
    }
  }
  if (!res.ok) {
    return { ok: false, title: "WebFetch", text: `HTTP ${res.status} for ${url}` };
  }
  const contentType = res.headers.get("content-type") ?? "";
  const raw = await readBodyCapped(res, MAX_BODY_BYTES);
  const isHtml = /text\/html|application\/xhtml/i.test(contentType);
  const text = isHtml ? htmlToText(raw) : raw;
  const max = fetchMaxChars();
  const clipped = text.length > max ? `${text.slice(0, max)}\n…(truncated)` : text;
  return {
    ok: true,
    title: "WebFetch",
    text: `URL: ${currentUrl}\nContent-Type: ${contentType}\n\n${clipped}`,
  };
}

export interface WebSearchHit {
  title: string;
  url: string;
  snippet: string;
}

/** Parse DuckDuckGo html endpoint results (keyless default). */
export function parseDuckDuckGoHtml(html: string, limit = 8): WebSearchHit[] {
  const links: Array<{ title: string; url: string }> = [];
  const linkRe = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(html)) && links.length < limit) {
    const rawUrl = m[1] ?? "";
    // DDG wraps targets in //duckduckgo.com/l/?uddg=<encoded>
    const uddg = rawUrl.match(/[?&]uddg=([^&]+)/);
    const url = uddg?.[1] ? decodeURIComponent(uddg[1]) : rawUrl;
    const title = htmlToText(m[2] ?? "").trim();
    if (title && url) links.push({ title, url });
  }
  const snippets: string[] = [];
  const snipRe = /<a[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
  while ((m = snipRe.exec(html)) && snippets.length < limit) {
    snippets.push(htmlToText(m[1] ?? "").trim());
  }
  return links.map((l, i) => ({ ...l, snippet: snippets[i] ?? "" }));
}

export async function toolWebSearch(
  query: string,
  opts?: { fetchImpl?: FetchLike },
): Promise<ToolResult> {
  const q = query.trim();
  if (!q) return { ok: false, title: "WebSearch", text: "empty query" };
  const endpoint =
    process.env.WANWU_WEB_SEARCH_URL ?? "https://html.duckduckgo.com/html/?q={q}";
  const url = endpoint.replace("{q}", encodeURIComponent(q));
  let res: Response;
  try {
    res = await fetchWithRetry(opts?.fetchImpl ?? fetch, url, {
      headers: { "user-agent": "wanwu-cli/1.0 (+https://github.com/yipengcao-css/Wanwu-Code)" },
    });
  } catch (err) {
    return { ok: false, title: "WebSearch", text: `search failed: ${String(err)}` };
  }
  if (!res.ok) {
    return { ok: false, title: "WebSearch", text: `search HTTP ${res.status}` };
  }
  const html = await readBodyCapped(res, MAX_BODY_BYTES);
  const hits = parseDuckDuckGoHtml(html);
  if (!hits.length) {
    return {
      ok: true,
      title: "WebSearch",
      text: `no parsed results for "${q}" (endpoint: ${endpoint})`,
    };
  }
  const text = hits
    .map((h, i) => `${i + 1}. ${h.title}\n   ${h.url}\n   ${h.snippet}`)
    .join("\n\n");
  return { ok: true, title: "WebSearch", text: `Results for "${q}":\n\n${text}` };
}
