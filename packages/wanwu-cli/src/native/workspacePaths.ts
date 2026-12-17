import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { listSkillSandboxRoots } from "@wanwu/skills";

export class PathSandboxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathSandboxError";
  }
}

function escapeCheck(root: string, candidate: string, userPath: string): void {
  const rel = relative(root, candidate);
  if (rel.startsWith("..") || rel === ".." || isAbsolute(rel)) {
    throw new PathSandboxError(`path escapes workspace: ${userPath}`);
  }
}

/** Resolve realpath of `candidate` or its nearest existing ancestor to catch symlinked parent dirs. */
function resolveRealTarget(candidate: string): string {
  if (existsSync(candidate)) return safeRealpath(candidate);
  const tail: string[] = [];
  let cur = candidate;
  while (true) {
    const parent = dirname(cur);
    if (parent === cur) return candidate;
    tail.unshift(cur.slice(parent.length).replace(/^[\\/]+/, ""));
    cur = parent;
    if (existsSync(cur)) {
      return join(safeRealpath(cur), ...tail);
    }
  }
}

function tryInsideRoot(root: string, candidate: string, userPath: string): string | undefined {
  try {
    escapeCheck(root, candidate, userPath);
    if (normalizedIncludesSsh(candidate)) {
      throw new PathSandboxError(`refuses .ssh path: ${userPath}`);
    }
    const real = resolveRealTarget(candidate);
    escapeCheck(safeRealpath(root), real, userPath);
    if (normalizedIncludesSsh(real)) {
      throw new PathSandboxError(`refuses .ssh path: ${userPath}`);
    }
    return candidate;
  } catch (err) {
    if (err instanceof PathSandboxError) return undefined;
    throw err;
  }
}

function normalizedIncludesSsh(normalized: string): boolean {
  const lower = normalized.toLowerCase();
  const s = sep.toLowerCase();
  return lower.includes(`${s}.ssh${s}`) || lower.endsWith(`${s}.ssh`);
}

function expandHomePrefix(userPath: string, home: string): string {
  if (userPath === "~") return home;
  if (userPath.startsWith("~/") || userPath.startsWith("~\\")) {
    return join(home, userPath.slice(2));
  }
  return userPath;
}

export function getBrowserDownloadRoot(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  const override = env.WANWU_BROWSER_DOWNLOAD_DIR?.trim();
  if (override) return resolve(expandHomePrefix(override, home));
  return join(home, ".wanwu", "browser-downloads");
}

export function getUserAttachmentsRoot(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  const override = env.WANWU_ATTACHMENTS_DIR?.trim();
  if (override) return resolve(expandHomePrefix(override, home));
  return join(home, ".wanwu", "attachments");
}

export function assertInsideWorkspace(
  workspaceRoot: string,
  userPath: string,
  opts?: { allowBrowserDownloads?: boolean; allowAttachments?: boolean; writable?: boolean },
): string {
  const root = resolve(workspaceRoot);
  const rootReal = safeRealpath(root);
  const home = homedir();
  const expanded = expandHomePrefix(userPath, home);
  const candidate = isAbsolute(expanded) ? resolve(expanded) : resolve(root, expanded);
  const normalized = normalize(candidate);

  const inWorkspace = tryInsideRoot(root, normalized, userPath);
  if (inWorkspace) return inWorkspace;

  if (!opts?.writable) {
    const extraRoots = [...listSkillSandboxRoots(process.env, home)];
    if (opts?.allowBrowserDownloads || opts?.allowAttachments) {
      extraRoots.push(getBrowserDownloadRoot(process.env, home));
      extraRoots.push(getUserAttachmentsRoot(process.env, home));
    }
    for (const extra of extraRoots) {
      const hit = tryInsideRoot(extra, normalized, userPath);
      if (hit) return hit;
    }
  }

  escapeCheck(root, normalized, userPath);
  const real = resolveRealTarget(normalized);
  escapeCheck(rootReal, real, userPath);
  if (normalizedIncludesSsh(normalized) || normalizedIncludesSsh(real)) {
    throw new PathSandboxError(`refuses .ssh path: ${userPath}`);
  }
  return normalized;
}

export function safeRealpath(p: string): string {
  try {
    return existsSync(p) ? realpathSync(p) : p;
  } catch {
    return p;
  }
}

export function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function joinWorkspace(workspaceRoot: string, ...parts: string[]): string {
  return assertInsideWorkspace(workspaceRoot, join(...parts));
}