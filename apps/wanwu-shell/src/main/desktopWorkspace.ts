import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const ILLEGAL = /[\\/:*?"<>|]/g;
const AUTO_README_MARKER = "未打开工作区时，Wanwu 在桌面自动创建此文件夹";

/** Folder-safe name from the user's first task. */
export function slugTaskName(prompt: string): string {
  const cleaned = prompt
    .replace(/\[MODE=\w+\]\s*/g, "")
    .replace(/\[SKILLS=[^\]]*\]\s*/g, "")
    .replace(/\[EDITOR_CONTEXT\][\s\S]*?\[\/EDITOR_CONTEXT\]\s*/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const slug = (cleaned || "task")
    .replace(ILLEGAL, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40)
    .replace(/[.。!！?？,，;；\- ]+$/g, "");
  return slug || "task";
}

/** Normalize an explicit ticket/SR number (8–20 digits); returns null for partial suffixes like "5329". */
export function normalizeTicketNumber(raw?: string | null): string | null {
  if (!raw) return null;
  const cleaned = String(raw)
    .trim()
    .replace(/^SR\s*[#_\-:：]?\s*/i, "")
    .replace(/[^\d]/g, "");
  if (!/^\d{8,20}$/.test(cleaned)) return null;
  return cleaned;
}

/** Format the workspace folder name for a ticket number: `SR#<工单号>`. */
export function formatTicketWorkspaceName(ticketNumber: string): string {
  const norm = normalizeTicketNumber(ticketNumber);
  if (!norm) {
    const fallback = ticketNumber.replace(ILLEGAL, "").trim() || "unknown";
    return `SR#${fallback}`;
  }
  return `SR#${norm}`;
}

/**
 * Extract a full ticket/SR number from a prompt, URL, title, or clicked link.
 * Deliberately ignores short 4-digit suffixes like "5329" so temporary workspaces wait
 * until the full queried ticket number (e.g. "20261215435329") is known.
 */
export function extractTicketNumber(text?: string | null): string | null {
  if (!text) return null;
  const src = String(text);

  // 1. Explicit SR prefix: SR#20261215435329 / SR_20261215435329 / SR-20261215435329
  const srPrefix = src.match(/(?<![A-Za-z0-9])SR\s*[#_\-:：]?\s*(\d{8,20})(?!\d)/i);
  if (srPrefix?.[1]) return srPrefix[1];

  // 2. Labeled ticket/case/SR field
  const labeled = src.match(
    /(?:案例编号|案例号|工单编号|工单号|服务请求编号|服务请求号|service\s*request(?:\s*(?:number|no\.?|id|#))?|case\s*(?:number|no\.?|id|#)|ticket\s*(?:number|no\.?|id|#))\s*[:：#]?\s*(?:SR\s*[#_\-]?\s*)?(\d{8,20})(?!\d)/i,
  );
  if (labeled?.[1]) return labeled[1];

  // 3. Standard 21Vianet/Azure date-prefixed SR number (YYYYMMDD + 4..10 digits, e.g. 20261215435329)
  const dated = src.match(/(?<!\d)(20[2-9]\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{4,10})(?!\d)/);
  if (dated?.[1]) return dated[1];

  return null;
}

/**
 * Extract a ticket number from full page content ONLY when unambiguous (a single unique SR
 * is present on the page, avoiding falsely picking a row from a multi-ticket list table).
 */
export function extractUnambiguousTicketNumber(text?: string | null): string | null {
  if (!text) return null;
  const src = String(text);
  const found = new Set<string>();

  for (const m of src.matchAll(/(?<![A-Za-z0-9])SR\s*[#_\-:：]?\s*(\d{8,20})(?!\d)/gi)) {
    if (m[1]) found.add(m[1]);
  }
  for (const m of src.matchAll(
    /(?:案例编号|案例号|工单编号|工单号|服务请求编号|服务请求号|service\s*request(?:\s*(?:number|no\.?|id|#))?|case\s*(?:number|no\.?|id|#)|ticket\s*(?:number|no\.?|id|#))\s*[:：#]?\s*(?:SR\s*[#_\-]?\s*)?(\d{8,20})(?!\d)/gi,
  )) {
    if (m[1]) found.add(m[1]);
  }
  if (found.size === 1) return [...found][0]!;
  if (found.size > 1) return null;

  for (const m of src.matchAll(/(?<!\d)(20[2-9]\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{4,10})(?!\d)/g)) {
    if (m[1]) found.add(m[1]);
  }
  return found.size === 1 ? [...found][0]! : null;
}

/**
 * Choose which SR# (if any) to bind when auto-creating a workspace for a new session.
 * - Explicit full SR# in the user's prompt always wins.
 * - Active browser tab's SR# is used only when it neither conflicts with a partial numeric
 *   suffix in the prompt (e.g. prompt asks for "6001" while browser still shows "...5329")
 *   nor points back to the exact `SR#<prev>` workspace the user just left via "新建会话".
 */
export function resolveTicketForNewWorkspace(
  promptText: string,
  browserTicket: string | null | undefined,
  previousWorkspaceRoot?: string | null,
): string | null {
  const fromPrompt = extractTicketNumber(promptText);
  if (fromPrompt) return fromPrompt;

  const fromBrowser = normalizeTicketNumber(browserTicket);
  if (!fromBrowser) return null;

  const shortNums = [...String(promptText || "").matchAll(/(?<!\d)(\d{4,7})(?!\d)/g)].map((m) => m[1]!);
  if (shortNums.length > 0 && shortNums.every((n) => !fromBrowser.includes(n))) {
    return null;
  }

  const prevBase = previousWorkspaceRoot ? basename(previousWorkspaceRoot) : "";
  const prevTicket = prevBase ? extractTicketNumber(prevBase) : null;
  if (prevTicket && prevTicket === fromBrowser) {
    return null;
  }

  return fromBrowser;
}

export function uniqueProjectDir(
  desktop: string,
  slug: string,
  exists: (p: string) => boolean = existsSync,
): string {
  const base = join(desktop, `Wanwu-${slug}`);
  if (!exists(base)) return base;
  for (let i = 2; i < 100; i += 1) {
    const next = `${base}-${i}`;
    if (!exists(next)) return next;
  }
  return `${base}-${Date.now()}`;
}

export interface DesktopWorkspaceResult {
  dir: string;
  ticketNumber: string | null;
  isTicketWorkspace: boolean;
}

/** Create (or reuse for `SR#<ticket>`) a desktop workspace folder for an untitled session. */
export function createDesktopWorkspace(
  desktop: string,
  prompt: string,
  ticketNumber?: string | null,
): DesktopWorkspaceResult {
  mkdirSync(desktop, { recursive: true });
  const sr = normalizeTicketNumber(ticketNumber) ?? extractTicketNumber(prompt);
  if (sr) {
    const folderName = formatTicketWorkspaceName(sr);
    const dir = join(desktop, folderName);
    const existed = existsSync(dir);
    mkdirSync(dir, { recursive: true });
    const readme = join(dir, "README.md");
    if (!existed && !existsSync(readme)) {
      const note = [
        `# ${folderName}`,
        "",
        `${AUTO_README_MARKER}，后续工单记录与草稿文件保存在这里。`,
        "",
      ].join("\n");
      writeFileSync(readme, note, "utf8");
    }
    return { dir, ticketNumber: sr, isTicketWorkspace: true };
  }

  const slug = slugTaskName(prompt);
  const dir = uniqueProjectDir(desktop, slug);
  mkdirSync(dir, { recursive: true });
  const note = [
    `# ${slug}`,
    "",
    `${AUTO_README_MARKER}，后续生成的文件都写在这里。`,
    "",
  ].join("\n");
  writeFileSync(join(dir, "README.md"), note, "utf8");
  return { dir, ticketNumber: null, isTicketWorkspace: false };
}

/** Create a new project folder on the desktop for an untitled session. */
export function createDesktopProject(
  desktop: string,
  prompt: string,
  ticketNumber?: string | null,
): string {
  return createDesktopWorkspace(desktop, prompt, ticketNumber).dir;
}

function mergeDirInto(srcDir: string, destDir: string): void {
  mkdirSync(destDir, { recursive: true });
  for (const name of readdirSync(srcDir)) {
    const src = join(srcDir, name);
    const dest = join(destDir, name);
    const st = statSync(src);
    if (st.isDirectory()) {
      mergeDirInto(src, dest);
    } else if (st.isFile()) {
      if (name === "README.md" && existsSync(dest)) continue;
      copyFileSync(src, dest);
    }
  }
}

function rewriteSessionWorkspaceRoot(workspaceDir: string, fromDir: string, toDir: string): void {
  const sessDir = join(workspaceDir, ".wanwu", "sessions");
  if (!existsSync(sessDir)) return;
  const fromNorm = resolve(fromDir).toLowerCase();
  for (const name of readdirSync(sessDir)) {
    if (!name.endsWith(".json")) continue;
    const file = join(sessDir, name);
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      if (typeof parsed.workspaceRoot === "string" && resolve(parsed.workspaceRoot).toLowerCase() === fromNorm) {
        parsed.workspaceRoot = toDir;
        writeFileSync(file, JSON.stringify(parsed, null, 2), "utf8");
      }
    } catch {
      /* ignore malformed session file */
    }
  }
}

function updateAutoReadme(workspaceDir: string, folderName: string): void {
  const readme = join(workspaceDir, "README.md");
  if (!existsSync(readme)) return;
  try {
    const content = readFileSync(readme, "utf8");
    if (!content.includes(AUTO_README_MARKER)) return;
    const updated = content.replace(/^#\s+.+$/m, `# ${folderName}`);
    writeFileSync(readme, updated, "utf8");
  } catch {
    /* ignore */
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Promote an auto-created temporary desktop workspace (`Desktop/Wanwu-...`) to `Desktop/SR#<ticket>`.
 * Handles Windows brief directory-lock retries and merges cleanly if `SR#<ticket>` already exists.
 */
export async function promoteAutoDesktopWorkspace(
  fromDir: string,
  ticketNumber: string,
): Promise<{ root: string; renamed: boolean; ticketNumber: string } | null> {
  const sr = normalizeTicketNumber(ticketNumber);
  if (!sr) return null;
  const fromAbs = resolve(fromDir);
  if (!existsSync(fromAbs)) return null;

  const folderName = formatTicketWorkspaceName(sr);
  const targetAbs = resolve(join(dirname(fromAbs), folderName));
  if (fromAbs.toLowerCase() === targetAbs.toLowerCase()) {
    return { root: targetAbs, renamed: false, ticketNumber: sr };
  }

  let moved = false;
  if (!existsSync(targetAbs)) {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        renameSync(fromAbs, targetAbs);
        moved = true;
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if ((code === "EBUSY" || code === "EPERM" || code === "EACCES") && attempt < 5) {
          await delay(120 * (attempt + 1));
          continue;
        }
        break;
      }
    }
  }

  if (!moved) {
    // Target already exists OR rename hit a lingering lock: merge files into target and remove temp dir.
    mergeDirInto(fromAbs, targetAbs);
    try {
      rmSync(fromAbs, { recursive: true, force: true });
    } catch {
      /* best-effort cleanup on Windows */
    }
  }

  updateAutoReadme(targetAbs, folderName);
  rewriteSessionWorkspaceRoot(targetAbs, fromAbs, targetAbs);
  return { root: targetAbs, renamed: true, ticketNumber: sr };
}
