import { spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import type { SandboxMode } from "@wanwu/config";
import { listSkillSandboxRoots } from "@wanwu/skills";
import { getBrowserDownloadRoot, getUserAttachmentsRoot } from "../workspacePaths.js";

export interface PathJailOptions {
  workspaceRoot: string;
  command: string;
  mode: SandboxMode;
  env: NodeJS.ProcessEnv;
  timeout?: number;
  signal?: AbortSignal;
}

export interface PathJailResult {
  status: number;
  stdout: string;
  stderr: string;
  error?: string;
}

function inside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function insideAny(roots: readonly string[], target: string): boolean {
  return roots.some((r) => inside(r, target));
}

const HOME_VAR_RE =
  /(?:\$(?:\{)?(?:HOME|USERPROFILE|APPDATA|LOCALAPPDATA)(?:\})?|%(?:USERPROFILE|APPDATA|LOCALAPPDATA|HOMEPATH)%)/i;

/** Absolute paths, home shortcuts, and `..` that leave the workspace (and allowed skill-pack roots). */
export function outsideWorkspacePaths(command: string, workspaceRoot: string): string[] {
  const root = path.resolve(workspaceRoot);
  const home = homedir();
  const allowedRoots = [
    root,
    ...listSkillSandboxRoots(process.env, home),
    getBrowserDownloadRoot(process.env, home),
    getUserAttachmentsRoot(process.env, home),
  ];
  const rawTokens = command.split(/[\s"'`;|&<>()]+/);
  const candidates: string[] = [];
  for (const raw of rawTokens) {
    if (!raw) continue;
    const eqIdx = raw.indexOf("=");
    if (eqIdx > 0 && eqIdx < raw.length - 1) {
      // Inspect right-hand side of --flag=/etc/passwd and VAR=/etc/passwd.
      candidates.push(raw.slice(eqIdx + 1));
    }
    if (!raw.startsWith("-")) {
      candidates.push(raw);
    }
  }
  const found: string[] = [];
  for (const token of candidates) {
    if (!token) continue;
    if (token === "/dev/null") continue;
    if (process.platform === "win32" && /^\/[A-Za-z]$/.test(token)) continue;
    if (HOME_VAR_RE.test(token)) {
      found.push(token);
      continue;
    }
    const isDriveRelative = /^[A-Za-z]:[^\\/]/.test(token);
    if (isDriveRelative) {
      found.push(token);
      continue;
    }
    const looksAbs =
      token === "~" ||
      token.startsWith("~/") ||
      token.startsWith("~\\") ||
      token.startsWith("\\\\") ||
      token.startsWith("/") ||
      /^[A-Za-z]:[\\/]/.test(token);
    const hasParent = token.split(/[\\/]/).includes("..");
    if (!looksAbs && !hasParent) continue;
    if (token.startsWith("~")) {
      const expanded =
        token === "~" ? home : path.resolve(home, token.slice(2));
      if (!insideAny(allowedRoots, expanded)) {
        found.push(token);
      }
      continue;
    }
    if ((/^[A-Za-z]:[\\/]/.test(token) || token.startsWith("\\\\")) && process.platform !== "win32") {
      found.push(token);
      continue;
    }
    const resolved = path.resolve(root, token);
    if (!insideAny(allowedRoots, resolved)) found.push(token);
  }
  return found;
}

/**
 * Workspace confinement when the OS has no bwrap, Seatbelt, or Docker.
 * This is the Windows path, and the fallback on other systems.
 * Strict mode does not use this: it still fails closed so network stays blocked.
 */
export function runPathJail(opts: PathJailOptions): PathJailResult {
  const outside = outsideWorkspacePaths(opts.command, opts.workspaceRoot);
  if (outside.length) {
    const text = `sandbox: refused path outside workspace: ${outside[0]}`;
    return { status: 1, stdout: "", stderr: text, error: text };
  }
  const result = spawnSync(opts.command, {
    cwd: opts.workspaceRoot,
    encoding: "utf8",
    shell: true,
    timeout: opts.timeout ?? 60_000,
    env: opts.env,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }) as SpawnSyncReturns<string>;
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error?.message,
  };
}

const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

export function killProcessTree(pid: number | undefined): void {
  if (!pid || pid <= 0) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
    } else {
      process.kill(-pid, "SIGKILL");
    }
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* process already exited */
    }
  }
}

export function spawnCollected(
  command: string,
  args: string[] | undefined,
  opts: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    shell?: boolean;
    signal?: AbortSignal;
  },
): Promise<PathJailResult> {
  if (opts.signal?.aborted) {
    return Promise.resolve({ status: 1, stdout: "", stderr: "", error: "aborted" });
  }
  return new Promise((resolve) => {
    const child = args
      ? spawn(command, args, {
          cwd: opts.cwd,
          env: opts.env,
          shell: opts.shell ?? false,
          detached: process.platform !== "win32",
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        })
      : spawn(command, {
          cwd: opts.cwd,
          env: opts.env,
          shell: true,
          detached: process.platform !== "win32",
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });

    let stdout = "";
    let stderr = "";
    let settled = false;
    let abortedReason: string | undefined;

    const finish = (res: PathJailResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve(res);
    };

    const onAbort = () => {
      abortedReason = "aborted";
      killProcessTree(child.pid);
    };

    const timer = setTimeout(() => {
      abortedReason = `command timed out after ${opts.timeoutMs}ms`;
      killProcessTree(child.pid);
    }, opts.timeoutMs);

    opts.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT_BYTES) {
        stdout += chunk.toString("utf8");
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_OUTPUT_BYTES) {
        stderr += chunk.toString("utf8");
      }
    });
    child.on("error", (err) => {
      finish({ status: 1, stdout, stderr, error: err.message });
    });
    child.on("close", (code) => {
      finish({
        status: abortedReason ? 1 : (code ?? 1),
        stdout,
        stderr,
        error: abortedReason,
      });
    });
  });
}

export async function runPathJailAsync(opts: PathJailOptions): Promise<PathJailResult> {
  const outside = outsideWorkspacePaths(opts.command, opts.workspaceRoot);
  if (outside.length) {
    const text = `sandbox: refused path outside workspace: ${outside[0]}`;
    return { status: 1, stdout: "", stderr: text, error: text };
  }
  return spawnCollected(opts.command, undefined, {
    cwd: opts.workspaceRoot,
    env: opts.env,
    timeoutMs: opts.timeout ?? 60_000,
    shell: true,
    signal: opts.signal,
  });
}
