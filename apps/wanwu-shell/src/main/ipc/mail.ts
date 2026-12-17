import { app, BrowserWindow, clipboard, dialog, ipcMain, shell } from "electron";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { buildMailtoUrl } from "../mailLinks.js";
import { resolveInsideRoot } from "../pathSandbox.js";

const execFileAsync = promisify(execFile);

export type MailAutoOpenMode = "mailto" | "outlook" | "off";

export interface MailProfile {
  engineerName: string;
  defaultCc: string;
  signature: string;
  autoOpenDraft: boolean;
  autoOpenMode: MailAutoOpenMode;
}

const DEFAULT_PROFILE: MailProfile = {
  engineerName: "",
  defaultCc: "",
  signature: "",
  autoOpenDraft: true,
  autoOpenMode: "mailto",
};

function normalizeAutoOpenMode(raw: unknown, legacyAutoOpen?: unknown): MailAutoOpenMode {
  if (raw === "mailto" || raw === "outlook" || raw === "off") return raw;
  if (legacyAutoOpen === true) return "outlook";
  // Default to auto-launching via mailto: right after email generation
  return "mailto";
}

function profileFilePath(): string {
  return path.join(os.homedir(), ".wanwu", "mail-profile.json");
}

export function loadMailProfile(): MailProfile {
  try {
    const file = profileFilePath();
    if (!existsSync(file)) return { ...DEFAULT_PROFILE };
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<MailProfile>;
    const autoOpenMode = normalizeAutoOpenMode(parsed.autoOpenMode, parsed.autoOpenDraft);
    return {
      engineerName: typeof parsed.engineerName === "string"
        ? parsed.engineerName.trim()
        : DEFAULT_PROFILE.engineerName,
      defaultCc: typeof parsed.defaultCc === "string"
        ? parsed.defaultCc.trim()
        : DEFAULT_PROFILE.defaultCc,
      signature: typeof parsed.signature === "string"
        ? parsed.signature.trim()
        : DEFAULT_PROFILE.signature,
      autoOpenMode,
      autoOpenDraft: autoOpenMode !== "off",
    };
  } catch {
    return { ...DEFAULT_PROFILE };
  }
}

export function saveMailProfile(patch: Partial<MailProfile>): MailProfile {
  const cur = loadMailProfile();
  let nextMode: MailAutoOpenMode = cur.autoOpenMode;
  if (patch.autoOpenMode === "mailto" || patch.autoOpenMode === "outlook" || patch.autoOpenMode === "off") {
    nextMode = patch.autoOpenMode;
  } else if (patch.autoOpenDraft !== undefined) {
    nextMode = patch.autoOpenDraft ? (cur.autoOpenMode === "off" ? "mailto" : cur.autoOpenMode) : "off";
  }
  const next: MailProfile = {
    engineerName: patch.engineerName !== undefined ? patch.engineerName.trim() : cur.engineerName,
    defaultCc: patch.defaultCc !== undefined ? patch.defaultCc.trim() : cur.defaultCc,
    signature: patch.signature !== undefined ? patch.signature.trim() : cur.signature,
    autoOpenMode: nextMode,
    autoOpenDraft: nextMode !== "off",
  };
  const file = profileFilePath();
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(next, null, 2), "utf8");
  return next;
}

export function mailProfileEnv(): Record<string, string> {
  const p = loadMailProfile();
  return {
    WANWU_MAIL_ENGINEER: p.engineerName,
    WANWU_MAIL_DEFAULT_CC: p.defaultCc,
    WANWU_MAIL_SIGNATURE: p.signature,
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

function sanitizeFileName(name: string): string {
  const cleaned = name
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 96);
  const base = cleaned || `mail-draft-${Date.now()}`;
  return base.toLowerCase().endsWith(".eml") ? base : `${base}.eml`;
}

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

/** Build an Outlook/Foxmail-ready RFC 5322 .eml draft (X-Unsent: 1). */
export function buildDraftEml(draft: {
  to?: string;
  cc?: string;
  subject: string;
  html: string;
  text: string;
}): string {
  const boundary = `===============wanwu${Date.now()}${Math.floor(Math.random() * 1e6)}==`;
  const cleanTo = draft.to ? sanitizeHeaderValue(draft.to) : "";
  const cleanCc = draft.cc ? sanitizeHeaderValue(draft.cc) : "";
  const cleanSubject = sanitizeHeaderValue(draft.subject || "邮件草稿") || "邮件草稿";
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

type MailDraftPayload = {
  to?: string;
  cc?: string;
  subject: string;
  html: string;
  text: string;
  suggestedFileName?: string;
};

async function openViaOutlookCom(payload: MailDraftPayload): Promise<boolean> {
  if (process.platform !== "win32") return false;
  const tmpDir = path.join(os.tmpdir(), "wanwu-mail-drafts");
  const tmpJson = path.join(tmpDir, `outlook-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.json`);
  try {
    await fs.mkdir(tmpDir, { recursive: true });
    await fs.writeFile(
      tmpJson,
      JSON.stringify({
        to: payload.to ?? "",
        cc: payload.cc ?? "",
        subject: payload.subject ?? "",
        html: payload.html ?? "",
      }),
      "utf8",
    );
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "$raw = [System.IO.File]::ReadAllText($env:WANWU_OUTLOOK_DRAFT_JSON, [System.Text.Encoding]::UTF8)",
      "$d = $raw | ConvertFrom-Json",
      "$ol = New-Object -ComObject Outlook.Application",
      "$m = $ol.CreateItem(0)",
      "if ($d.to) { $m.To = [string]$d.to }",
      "if ($d.cc) { $m.CC = [string]$d.cc }",
      "if ($d.subject) { $m.Subject = [string]$d.subject }",
      "if ($d.html) { $m.HTMLBody = [string]$d.html }",
      "$m.Display()",
    ].join("; ");
    await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
      {
        env: { ...process.env, WANWU_OUTLOOK_DRAFT_JSON: tmpJson },
        timeout: 12_000,
        windowsHide: true,
      },
    );
    return true;
  } catch {
    return false;
  } finally {
    await fs.unlink(tmpJson).catch(() => undefined);
  }
}

async function persistDraftEml(getRoot: () => string | null, payload: MailDraftPayload): Promise<string> {
  const fileName = sanitizeFileName(payload.suggestedFileName || payload.subject || "draft.eml");
  const root = getRoot();
  const abs = root
    ? resolveInsideRoot(root, `.wanwu/mail-drafts/${fileName}`)
    : path.join(os.tmpdir(), "wanwu-mail-drafts", fileName);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, buildDraftEml(payload), "utf8");
  return abs;
}

export function registerMailIpc(
  getRoot: () => string | null,
  getWin: () => BrowserWindow | null,
): void {
  ipcMain.handle("mail:copyRich", (_e, payload: { html: string; text?: string }) => {
    const html = String(payload?.html ?? "");
    const text = String(payload?.text ?? html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
    clipboard.write({ html, text });
    return { ok: true };
  });

  ipcMain.handle("mail:exportEml", async (_e, payload: MailDraftPayload) => {
    const win = getWin();
    const defaultDir = getRoot() || app.getPath("desktop");
    const fileName = sanitizeFileName(payload.suggestedFileName || payload.subject || "draft.eml");
    const saveOpts = {
      title: "导出 .eml 邮件草稿",
      defaultPath: path.join(defaultDir, fileName),
      filters: [{ name: "Outlook / 邮件草稿 (*.eml)", extensions: ["eml"] }],
    };
    const res =
      win && !win.isDestroyed()
        ? await dialog.showSaveDialog(win, saveOpts)
        : await dialog.showSaveDialog(saveOpts);
    if (res.canceled || !res.filePath) return { saved: false };
    const eml = buildDraftEml(payload);
    await fs.writeFile(res.filePath, eml, "utf8");
    return { saved: true, path: res.filePath };
  });

  /**
   * Smart Outlook / default mail client launcher:
   * 1) Windows Outlook Classic COM (full rich HTML compose window, no length limit)
   * 2) Default .eml handler with X-Unsent: 1 (New Outlook / Foxmail / Thunderbird, full rich HTML)
   * 3) Universal `mailto:` fallback (+ syncs full rich HTML to clipboard for 1-click paste)
   */
  ipcMain.handle("mail:openEml", async (_e, payload: MailDraftPayload) => {
    const abs = await persistDraftEml(getRoot, payload);
    if (await openViaOutlookCom(payload)) {
      return { ok: true, method: "outlook-com", path: abs };
    }
    const err = await shell.openPath(abs);
    if (!err) {
      return { ok: true, method: "eml", path: abs };
    }
    // Fallback to mailto: if .eml has no OS handler
    const plain = payload.text || payload.html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    clipboard.write({ html: payload.html || "", text: plain });
    const built = buildMailtoUrl({
      to: payload.to,
      cc: payload.cc,
      subject: payload.subject,
      body: plain,
    });
    try {
      await shell.openExternal(built.url);
      return { ok: true, method: "mailto", truncated: built.truncated, path: abs };
    } catch (mailtoErr) {
      return {
        ok: false,
        error: `${err}; mailto fallback failed: ${mailtoErr instanceof Error ? mailtoErr.message : String(mailtoErr)}`,
        path: abs,
      };
    }
  });

  /** Directly launch system default mail client (Outlook) via RFC 6068 `mailto:` + copy rich HTML to clipboard. */
  ipcMain.handle("mail:openMailto", async (_e, payload: MailDraftPayload) => {
    const plain = payload.text || payload.html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    clipboard.write({ html: payload.html || "", text: plain });
    const built = buildMailtoUrl({
      to: payload.to,
      cc: payload.cc,
      subject: payload.subject,
      body: plain,
    });
    try {
      await shell.openExternal(built.url);
      return { ok: true, truncated: built.truncated, copiedRich: true, url: built.url };
    } catch (err) {
      if (process.platform === "win32") {
        try {
          await execFileAsync(
            "powershell.exe",
            [
              "-NoProfile",
              "-NonInteractive",
              "-ExecutionPolicy",
              "Bypass",
              "-Command",
              "Start-Process -FilePath $env:WANWU_MAILTO_URL",
            ],
            {
              env: { ...process.env, WANWU_MAILTO_URL: built.url },
              timeout: 10_000,
              windowsHide: true,
            },
          );
          return { ok: true, truncated: built.truncated, copiedRich: true, url: built.url };
        } catch {
          /* return original error below */
        }
      }
      return {
        ok: false,
        url: built.url,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  ipcMain.handle("mail:getProfile", () => loadMailProfile());
  ipcMain.handle("mail:saveProfile", (_e, patch: Partial<MailProfile>) => saveMailProfile(patch));
}
