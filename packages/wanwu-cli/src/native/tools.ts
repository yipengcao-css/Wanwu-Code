import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, isAbsolute, join, relative } from "node:path";
import type { PermissionMode, SandboxMode } from "@wanwu/config";
import type { ContentPart } from "@wanwu/providers";
import { assessBash } from "../permission.js";
import { readFileOrAttachment } from "./attachmentReader.js";
import { runSandboxed, runSandboxedAsync } from "./sandbox/runSandboxed.js";
import { isIgnoredPath, loadIgnore } from "./ignore.js";
import { PathSandboxError, assertInsideWorkspace, isDirectory } from "./workspacePaths.js";

export interface ToolResult {
  ok: boolean;
  title: string;
  text: string;
  diff?: { path: string; before: string; after: string };
  /** True when the edit was persisted to disk (false = propose-only). */
  applied?: boolean;
  /** Optional multimodal parts (e.g. images loaded by Read) for vision-capable models. */
  attachments?: ContentPart[];
}

export interface EditBlock {
  old_string: string;
  new_string: string;
  replace_all?: boolean;
}

const WALK_MAX = 5000;
const GREP_MAX_FILES = 1000;
const GREP_MAX_MATCHES = 100;
const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".wanwu",
  "dist",
  "out",
  ".next",
  "coverage",
  "target",
]);

function walkFiles(
  root: string,
  dir: string,
  out: string[],
  max = WALK_MAX,
  ignore: (rel: string, isDir: boolean) => boolean = () => false,
): void {
  if (out.length >= max) return;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    const rel = (relative(root, full) || name).replace(/\\/g, "/");
    if (ignore(rel, st.isDirectory())) continue;
    if (st.isDirectory()) {
      walkFiles(root, full, out, max, ignore);
    } else if (st.isFile()) {
      out.push(rel);
      if (out.length >= max) return;
    }
  }
}

const globCache = new Map<string, RegExp>();

function globToRegExp(pattern: string): RegExp {
  const cached = globCache.get(pattern);
  if (cached) return cached;
  const pat = pattern.replace(/\\/g, "/");
  let reSrc = "";
  for (let i = 0; i < pat.length; ) {
    if (pat[i] === "*" && pat[i + 1] === "*") {
      reSrc += ".*";
      i += 2;
      if (pat[i] === "/") {
        i += 1;
      }
      continue;
    }
    if (pat[i] === "*") {
      reSrc += "[^/]*";
      i += 1;
      continue;
    }
    if (pat[i] === "?") {
      reSrc += "[^/]";
      i += 1;
      continue;
    }
    const ch = pat[i]!;
    if (/[.+^${}()|[\]\\]/.test(ch)) reSrc += `\\${ch}`;
    else reSrc += ch;
    i += 1;
  }
  const re = new RegExp(`^${reSrc}$`);
  if (globCache.size > 200) globCache.clear();
  globCache.set(pattern, re);
  return re;
}

function matchGlob(relPath: string, pattern: string): boolean {
  const path = relPath.replace(/\\/g, "/");
  return globToRegExp(pattern).test(path);
}

export function toolRead(
  workspaceRoot: string,
  pathArg: string,
  opts?: { offset?: number; limit?: number },
): ToolResult {
  try {
    const abs = assertInsideWorkspace(workspaceRoot, pathArg, { allowBrowserDownloads: true });
    const rel = relative(workspaceRoot, abs).replace(/\\/g, "/");
    const inWorkspace = !rel.startsWith("..") && !isAbsolute(rel);
    if (inWorkspace && isIgnoredPath(workspaceRoot, rel, false)) {
      return { ok: false, title: "Read", text: `ignored by .wanwuignore: ${rel}` };
    }
    if (!existsSync(abs) || isDirectory(abs)) {
      return { ok: false, title: "Read", text: `not a file: ${pathArg}` };
    }
    const readRes = readFileOrAttachment(abs, opts);
    return {
      ok: readRes.ok,
      title: "Read",
      text: readRes.text,
      ...(readRes.attachments?.length ? { attachments: readRes.attachments } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      title: "Read",
      text: err instanceof PathSandboxError ? err.message : String(err),
    };
  }
}

const LIST_DIR_MAX = 200;

export function toolListDir(
  workspaceRoot: string,
  pathArg = ".",
  depth = 1,
): ToolResult {
  try {
    const rel = pathArg.trim() || ".";
    const abs = assertInsideWorkspace(workspaceRoot, rel, { allowBrowserDownloads: true });
    if (!existsSync(abs) || !isDirectory(abs)) {
      return { ok: false, title: "ListDir", text: `not a directory: ${rel}` };
    }
    const maxDepth = Math.min(4, Math.max(1, Math.floor(depth)));
    const relFromWs = relative(workspaceRoot, abs).replace(/\\/g, "/");
    const inWorkspace = !relFromWs.startsWith("..") && !isAbsolute(relFromWs);
    const ignore = inWorkspace ? loadIgnore(workspaceRoot) : () => false;
    const out: string[] = [];
    const walk = (dir: string, prefix: string, level: number): void => {
      if (out.length >= LIST_DIR_MAX) return;
      let names: string[];
      try {
        names = readdirSync(dir);
      } catch {
        return;
      }
      names.sort((a, b) => a.localeCompare(b));
      for (const name of names) {
        if (SKIP_DIRS.has(name)) continue;
        const full = join(dir, name);
        const child = prefix === "." ? name : `${prefix.replace(/\\/g, "/")}/${name}`;
        let st;
        try {
          st = statSync(full);
        } catch {
          continue;
        }
        if (ignore(child.replace(/\\/g, "/"), st.isDirectory())) continue;
        if (st.isDirectory()) {
          out.push(`${child}/`);
          if (level < maxDepth) walk(full, child, level + 1);
        } else if (st.isFile()) {
          out.push(child);
        }
        if (out.length >= LIST_DIR_MAX) return;
      }
    };
    walk(abs, rel === "." ? "." : rel.replace(/\\/g, "/"), 1);
    const body = out
      .map((p) => (p.startsWith("./") ? p.slice(2) : p === "." ? p : p.replace(/^\.\//, "")))
      .join("\n");
    return {
      ok: true,
      title: "ListDir",
      text: body || "(empty)",
    };
  } catch (err) {
    return {
      ok: false,
      title: "ListDir",
      text: err instanceof PathSandboxError ? err.message : String(err),
    };
  }
}

/** List workspace files (walk caps apply) — used by TUI @-completion. */
export function listWorkspaceFiles(workspaceRoot: string, max = WALK_MAX): string[] {
  const files: string[] = [];
  walkFiles(workspaceRoot, workspaceRoot, files, max, loadIgnore(workspaceRoot));
  return files;
}

export function toolGlob(workspaceRoot: string, pattern: string): ToolResult {
  const files: string[] = [];
  walkFiles(workspaceRoot, workspaceRoot, files, WALK_MAX, loadIgnore(workspaceRoot));
  const pat = pattern.trim() || "**/*";
  const hits = files.filter((f) => matchGlob(f, pat));
  const capped = hits.length > 200;
  const walkCapped = files.length >= WALK_MAX;
  const notes: string[] = [];
  if (capped) notes.push(`showing 200 of ${hits.length} matches`);
  if (walkCapped) notes.push(`workspace scan capped at ${WALK_MAX} files; use a narrower pattern or ListDir`);
  const suffix = notes.length ? `\n…(${notes.join("; ")})` : "";
  return {
    ok: true,
    title: "Glob",
    text: hits.length ? hits.slice(0, 200).join("\n") + suffix : "(no matches)",
  };
}

function tryRipgrep(workspaceRoot: string, pattern: string, globPat: string): string[] | undefined {
  if (process.env.WANWU_DISABLE_RG === "1") return undefined;
  const args = [
    "--no-heading",
    "--line-number",
    "--color=never",
    "--ignore-case",
    "--max-count=10",
    "--max-filesize=512K",
  ];
  if (globPat && globPat !== "**/*") {
    args.push("--glob", globPat);
  }
  args.push("--", pattern, ".");
  const res = spawnSync("rg", args, {
    cwd: workspaceRoot,
    encoding: "utf8",
    timeout: 10_000,
    maxBuffer: 2 * 1024 * 1024,
    windowsHide: true,
  });
  if (res.error) return undefined;
  // rg exits 0 (matches), 1 (no matches), 2 (regex/IO error)
  if (res.status !== 0 && res.status !== 1) return undefined;
  const ignore = loadIgnore(workspaceRoot);
  const out: string[] = [];
  for (const rawLine of (res.stdout ?? "").split(/\r?\n/)) {
    if (!rawLine) continue;
    const norm = rawLine.replace(/^\.[\\/]/, "").replace(/\\/g, "/");
    const firstColon = norm.indexOf(":");
    if (firstColon <= 0) continue;
    const rel = norm.slice(0, firstColon);
    if (ignore(rel, false)) continue;
    out.push(norm.slice(0, 260));
    if (out.length >= GREP_MAX_MATCHES) break;
  }
  return out;
}

export function toolGrep(workspaceRoot: string, pattern: string, globPat = "**/*"): ToolResult {
  let re: RegExp;
  try {
    re = new RegExp(pattern, "i");
  } catch {
    return { ok: false, title: "Grep", text: `invalid regexp: ${pattern}` };
  }
  const rgHits = tryRipgrep(workspaceRoot, pattern, globPat);
  if (rgHits !== undefined) {
    const suffix = rgHits.length >= GREP_MAX_MATCHES ? `\n…(capped at ${GREP_MAX_MATCHES} matches; narrow pattern or glob)` : "";
    return {
      ok: true,
      title: "Grep",
      text: rgHits.length ? rgHits.join("\n") + suffix : "(no matches)",
    };
  }
  const files: string[] = [];
  walkFiles(workspaceRoot, workspaceRoot, files, WALK_MAX, loadIgnore(workspaceRoot));
  const filtered = files.filter((f) => matchGlob(f, globPat));
  const lines: string[] = [];
  const scanned = filtered.slice(0, GREP_MAX_FILES);
  for (const rel of scanned) {
    try {
      const abs = assertInsideWorkspace(workspaceRoot, rel);
      const content = readFileSync(abs, "utf8");
      content.split(/\r?\n/).forEach((line, i) => {
        if (re.test(line) && lines.length < GREP_MAX_MATCHES) {
          lines.push(`${rel}:${i + 1}:${line.slice(0, 200)}`);
        }
      });
    } catch {
      /* skip */
    }
    if (lines.length >= GREP_MAX_MATCHES) break;
  }
  const notes: string[] = [];
  if (lines.length >= GREP_MAX_MATCHES) notes.push(`capped at ${GREP_MAX_MATCHES} matches`);
  if (filtered.length > GREP_MAX_FILES) notes.push(`scanned ${GREP_MAX_FILES} of ${filtered.length} matching files`);
  const suffix = notes.length ? `\n…(${notes.join("; ")})` : "";
  return {
    ok: true,
    title: "Grep",
    text: lines.length ? lines.join("\n") + suffix : "(no matches)",
  };
}

/**
 * Replace every match. Exact text uses one split so the replacement is not
 * searched again. If the file uses different newlines, walk tolerant matches
 * and only advance through the original text.
 */
function replaceAllOccurrences(
  content: string,
  oldString: string,
  newString: string,
): { after: string; count: number } {
  const exact = countOccurrences(content, oldString);
  if (exact > 0) return { after: content.split(oldString).join(newString), count: exact };
  const parts: string[] = [];
  let cursor = 0;
  let count = 0;
  while (cursor < content.length && count < 1000) {
    const match = findEditMatch(content.slice(cursor), oldString);
    if (!match || match.end <= match.start) break;
    parts.push(content.slice(cursor, cursor + match.start));
    parts.push(newString);
    cursor += match.end;
    count += 1;
  }
  if (!count) return { after: content, count: 0 };
  parts.push(content.slice(cursor));
  return { after: parts.join(""), count };
}

/** Count non-overlapping occurrences of `needle` in `haystack`. */
function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let idx = 0;
  while (true) {
    idx = haystack.indexOf(needle, idx);
    if (idx === -1) return count;
    count += 1;
    idx += needle.length;
  }
}

/** Normalize line trailing whitespace — tolerant fallback for exact match. */
function normalizeLineEndings(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .map((l) => l.replace(/[ \t]+$/g, ""))
    .join("\n");
}

/**
 * Find a match for `oldString` in `content`.
 * 1) exact match; 2) fallback: match after trimming trailing whitespace per line
 *    (returns the original-text span so replacement preserves file content).
 */
export function findEditMatch(
  content: string,
  oldString: string,
): { start: number; end: number; matched: string } | undefined {
  const exact = content.indexOf(oldString);
  if (exact !== -1) {
    return { start: exact, end: exact + oldString.length, matched: oldString };
  }
  // Tolerant pass: align normalized lines back to original offsets.
  const contentLines = content.split("\n");
  const oldLines = normalizeLineEndings(oldString).split("\n");
  if (!oldLines.length || oldLines.length > contentLines.length) return undefined;
  const normContent = contentLines.map((l) => l.replace(/\r$/, "").replace(/[ \t]+$/g, ""));
  outer: for (let i = 0; i + oldLines.length <= contentLines.length; i += 1) {
    for (let j = 0; j < oldLines.length; j += 1) {
      if (normContent[i + j] !== oldLines[j]) continue outer;
    }
    // Compute original offsets for line range [i, i + oldLines.length)
    let start = 0;
    for (let k = 0; k < i; k += 1) start += contentLines[k]!.length + 1;
    let end = start;
    for (let k = i; k < i + oldLines.length; k += 1) {
      end += contentLines[k]!.length;
      if (k < i + oldLines.length - 1) end += 1;
    }
    return { start, end, matched: content.slice(start, end) };
  }
  return undefined;
}

/** Best-effort context snippet when a block fails to match. */
function nearMissHint(content: string, oldString: string): string {
  const firstLine = oldString.split("\n").find((l) => l.trim().length > 0) ?? "";
  if (!firstLine) return "";
  const trimmed = firstLine.trim();
  const lines = content.split("\n");
  // Try full line, then shrinking prefixes, to locate the closest region.
  let idx = -1;
  for (const len of [40, 24, 12]) {
    const key = trimmed.slice(0, len);
    if (!key) continue;
    idx = lines.findIndex((l) => l.includes(key));
    if (idx !== -1) break;
  }
  if (idx === -1) return "";
  const from = Math.max(0, idx - 2);
  const to = Math.min(lines.length, idx + 3);
  const snippet = lines
    .slice(from, to)
    .map((l, i) => `${from + i + 1}: ${l}`)
    .join("\n");
  return `\nNear miss around line ${idx + 1}:\n${snippet}`;
}

export interface EditApplyResult {
  ok: boolean;
  after: string;
  replacements: number;
  error?: string;
}

/** Apply search/replace blocks sequentially. Pure — no IO. */
export function applyEditBlocks(content: string, blocks: EditBlock[]): EditApplyResult {
  let current = content;
  let replacements = 0;
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    if (typeof block.old_string !== "string" || typeof block.new_string !== "string") {
      return { ok: false, after: content, replacements, error: `block ${i + 1}: old_string/new_string must be strings` };
    }
    if (block.old_string === "") {
      return { ok: false, after: content, replacements, error: `block ${i + 1}: old_string must not be empty (use Write to create files)` };
    }
    if (block.old_string === block.new_string) {
      return { ok: false, after: content, replacements, error: `block ${i + 1}: old_string and new_string are identical` };
    }
    if (block.replace_all) {
      const replaced = replaceAllOccurrences(current, block.old_string, block.new_string);
      if (replaced.count === 0) {
        return {
          ok: false,
          after: content,
          replacements,
          error: `block ${i + 1}: old_string not found${nearMissHint(current, block.old_string)}`,
        };
      }
      current = replaced.after;
      replacements += replaced.count;
      continue;
    }
    const exactCount = countOccurrences(current, block.old_string);
    if (exactCount > 1) {
      return {
        ok: false,
        after: content,
        replacements,
        error: `block ${i + 1}: old_string matches ${exactCount} times — add more context or set replace_all`,
      };
    }
    const match = findEditMatch(current, block.old_string);
    if (!match) {
      return {
        ok: false,
        after: content,
        replacements,
        error: `block ${i + 1}: old_string not found${nearMissHint(current, block.old_string)}`,
      };
    }
    current = current.slice(0, match.start) + block.new_string + current.slice(match.end);
    replacements += 1;
  }
  return { ok: true, after: current, replacements };
}

function refuseIgnored(workspaceRoot: string, abs: string, title: string): ToolResult | null {
  const rel = relative(workspaceRoot, abs).replace(/\\/g, "/");
  if (!isIgnoredPath(workspaceRoot, rel, false)) return null;
  return { ok: false, title, text: `ignored by .wanwuignore: ${rel}`, applied: false };
}

/** Targeted edits to an existing file via search/replace blocks. */
export function toolEdit(
  workspaceRoot: string,
  pathArg: string,
  blocks: EditBlock[],
  opts: { apply: boolean },
): ToolResult {
  try {
    const abs = assertInsideWorkspace(workspaceRoot, pathArg, { writable: true });
    const ignored = refuseIgnored(workspaceRoot, abs, "Edit");
    if (ignored) return ignored;
    if (!existsSync(abs) || isDirectory(abs)) {
      return { ok: false, title: "Edit", text: `file does not exist: ${pathArg} (use Write to create it)`, applied: false };
    }
    if (!Array.isArray(blocks) || blocks.length === 0) {
      return { ok: false, title: "Edit", text: "edits must be a non-empty array of {old_string, new_string}", applied: false };
    }
    const before = readFileSync(abs, "utf8");
    const result = applyEditBlocks(before, blocks);
    if (!result.ok) {
      return { ok: false, title: "Edit", text: result.error ?? "edit failed", applied: false };
    }
    if (opts.apply) {
      writeFileSync(abs, result.after, "utf8");
    }
    return {
      ok: true,
      title: "Edit",
      text: `${opts.apply ? "applied" : "proposed"} ${result.replacements} replacement(s) in ${pathArg}`,
      diff: { path: pathArg, before, after: result.after },
      applied: opts.apply,
    };
  } catch (err) {
    return {
      ok: false,
      title: "Edit",
      text: err instanceof PathSandboxError ? err.message : String(err),
      applied: false,
    };
  }
}

/** Create a new file or overwrite an existing file entirely. */
export function toolWrite(
  workspaceRoot: string,
  pathArg: string,
  content: string,
  opts: { apply: boolean },
): ToolResult {
  try {
    const abs = assertInsideWorkspace(workspaceRoot, pathArg, { writable: true });
    const ignored = refuseIgnored(workspaceRoot, abs, "Write");
    if (ignored) return ignored;
    const before = existsSync(abs) && !isDirectory(abs) ? readFileSync(abs, "utf8") : "";
    if (opts.apply) {
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content, "utf8");
    }
    return {
      ok: true,
      title: "Write",
      text: `${opts.apply ? "wrote" : "proposed write for"} ${pathArg} (${content.length} chars)`,
      diff: { path: pathArg, before, after: content },
      applied: opts.apply,
    };
  } catch (err) {
    return {
      ok: false,
      title: "Write",
      text: err instanceof PathSandboxError ? err.message : String(err),
      applied: false,
    };
  }
}

const SECRET_ENV_PATTERN =
  /(?:^|_)(?:API_KEY|API_SECRET|ACCESS_KEY|SECRET_KEY|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|CREDENTIAL)/i;

/** Strip obvious credential env vars before spawning Bash. */
export function minimalBashEnv(
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    if (SECRET_ENV_PATTERN.test(k)) continue;
    out[k] = v;
  }
  return out;
}

export interface ToolBashOptions {
  /** True when caller already passed gateToolCall (only hard DENY patterns still apply). */
  preApproved?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
}

function checkBashPermission(
  command: string,
  permissionMode: PermissionMode,
  preApproved?: boolean,
): ToolResult | undefined {
  const verdict = assessBash(command, permissionMode);
  if (verdict.allow) return undefined;
  // When gateToolCall already approved (via workspace rule or interactive user approval),
  // allow promptable commands through, while keeping hard DENY blocks intact.
  if (preApproved && verdict.requiresPrompt) return undefined;
  return {
    ok: false,
    title: "Bash",
    text: `Blocked by permission: ${verdict.reason}${
      verdict.requiresPrompt ? " (requires confirmation)" : ""
    }`,
  };
}

export function toolBash(
  workspaceRoot: string,
  command: string,
  permissionMode: PermissionMode,
  sandbox: SandboxMode = "workspace",
  opts?: ToolBashOptions,
): ToolResult {
  const blocked = checkBashPermission(command, permissionMode, opts?.preApproved);
  if (blocked) return blocked;
  const env =
    process.env.WANWU_BASH_ENV === "full" ? process.env : minimalBashEnv();
  const result = runSandboxed({
    workspaceRoot,
    command,
    mode: sandbox,
    env,
    timeout: opts?.timeoutMs ?? 60_000,
  });
  if (result.error) {
    return {
      ok: false,
      title: "Bash",
      text: `Sandbox error: ${result.error}`,
    };
  }
  const out = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  const code = result.status ?? 1;
  return {
    ok: code === 0,
    title: "Bash",
    text: out || `(exit ${code})`,
  };
}

export async function toolBashAsync(
  workspaceRoot: string,
  command: string,
  permissionMode: PermissionMode,
  sandbox: SandboxMode = "workspace",
  opts?: ToolBashOptions,
): Promise<ToolResult> {
  const blocked = checkBashPermission(command, permissionMode, opts?.preApproved);
  if (blocked) return blocked;
  const env =
    process.env.WANWU_BASH_ENV === "full" ? process.env : minimalBashEnv();
  const result = await runSandboxedAsync({
    workspaceRoot,
    command,
    mode: sandbox,
    env,
    timeout: opts?.timeoutMs ?? 60_000,
    signal: opts?.signal,
  });
  if (result.error) {
    return {
      ok: false,
      title: "Bash",
      text: result.error === "aborted" ? "Bash aborted by user" : `Sandbox error: ${result.error}`,
    };
  }
  const out = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  const code = result.status ?? 1;
  return {
    ok: code === 0,
    title: "Bash",
    text: out || `(exit ${code})`,
  };
}
