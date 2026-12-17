import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import type { SandboxMode } from "@wanwu/config";
import { detectSandboxBackend } from "./detect.js";
import { runPathJail, runPathJailAsync, spawnCollected } from "./pathJail.js";
import { resolveSandboxPolicy } from "./policy.js";

export interface SandboxRunOptions {
  workspaceRoot: string;
  command: string;
  mode: SandboxMode;
  env: NodeJS.ProcessEnv;
  timeout?: number;
  signal?: AbortSignal;
}

export interface SandboxRunResult {
  status: number;
  stdout: string;
  stderr: string;
  error?: string;
}

function escapeSbplString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[\r\n]/g, "");
}

function buildBwrapArgs(opts: SandboxRunOptions): string[] {
  const args: string[] = ["--die-with-parent", "--new-session"];
  for (const sysDir of ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc"]) {
    if (existsSync(sysDir)) {
      args.push("--ro-bind", sysDir, sysDir);
    }
  }
  args.push(
    "--bind",
    opts.workspaceRoot,
    opts.workspaceRoot,
    "--chdir",
    opts.workspaceRoot,
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--tmpfs",
    "/tmp",
  );
  if (opts.mode === "strict") {
    args.push("--unshare-net");
  }
  args.push("--", "bash", "-lc", opts.command);
  return args;
}

function buildSeatbeltProfile(opts: SandboxRunOptions): string {
  const ws = escapeSbplString(opts.workspaceRoot);
  const home = homedir();
  const sshDir = escapeSbplString(join(home, ".ssh"));
  const credFile = escapeSbplString(join(home, ".wanwu", "credentials.env"));
  return `
(version 1)
(deny default)
(allow process*)
(allow file-read* (subpath "/"))
(deny file-read* (subpath "${sshDir}") (literal "${credFile}"))
(allow file-write* (subpath "${ws}") (subpath "/tmp") (subpath "/private/tmp"))
${opts.mode === "strict" ? "(deny network*)" : "(allow network*)"}
`;
}

function runRaw(opts: SandboxRunOptions): SandboxRunResult {
  const result = spawnSync(opts.command, {
    cwd: opts.workspaceRoot,
    encoding: "utf8",
    shell: true,
    timeout: opts.timeout ?? 60_000,
    env: opts.env,
  }) as SpawnSyncReturns<string>;
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error?.message,
  };
}

function runBwrap(opts: SandboxRunOptions): SandboxRunResult {
  const args = buildBwrapArgs(opts);
  const result = spawnSync("bwrap", args, {
    cwd: opts.workspaceRoot,
    encoding: "utf8",
    timeout: opts.timeout ?? 60_000,
    env: opts.env,
  }) as SpawnSyncReturns<string>;
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error?.message,
  };
}

function runSeatbelt(opts: SandboxRunOptions): SandboxRunResult {
  const profile = buildSeatbeltProfile(opts);
  const args = ["-p", profile, "bash", "-lc", opts.command];
  const result = spawnSync("sandbox-exec", args, {
    cwd: opts.workspaceRoot,
    encoding: "utf8",
    timeout: opts.timeout ?? 60_000,
    env: opts.env,
  }) as SpawnSyncReturns<string>;
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error?.message,
  };
}

function runDocker(opts: SandboxRunOptions): SandboxRunResult {
  const args = [
    "run",
    "--rm",
    "--network",
    opts.mode === "strict" ? "none" : "bridge",
    "-v",
    `${opts.workspaceRoot}:/workspace`,
    "-w",
    "/workspace",
    "node:22-alpine",
    "sh",
    "-c",
    opts.command,
  ];
  const result = spawnSync("docker", args, {
    cwd: opts.workspaceRoot,
    encoding: "utf8",
    timeout: opts.timeout ?? 120_000,
    env: opts.env,
  }) as SpawnSyncReturns<string>;
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error?.message,
  };
}

/**
 * Run a shell command under the configured OS sandbox.
 * workspace + no OS backend uses the path jail (Windows included).
 * strict + no OS backend fails closed. mode=off stays a raw spawn.
 */
export function runSandboxed(opts: SandboxRunOptions): SandboxRunResult {
  const backend = detectSandboxBackend();
  const policy = resolveSandboxPolicy(opts.mode, backend);

  if (!policy.enforce) {
    if (opts.mode === "strict") {
      return {
        status: 1,
        stdout: "",
        stderr: "",
        error: policy.reason ?? "sandbox strict unavailable",
      };
    }
    if (opts.mode === "workspace") return runPathJail(opts);
    return runRaw(opts);
  }

  switch (backend) {
    case "bwrap":
      return runBwrap(opts);
    case "sandbox-exec":
      return runSeatbelt(opts);
    case "docker":
      return runDocker(opts);
    default:
      return runRaw(opts);
  }
}

/**
 * Non-blocking version of runSandboxed for ACP / LLM tool execution.
 * Avoids blocking the Node event loop and supports AbortSignal + process-tree kill.
 */
export async function runSandboxedAsync(opts: SandboxRunOptions): Promise<SandboxRunResult> {
  const backend = detectSandboxBackend();
  const policy = resolveSandboxPolicy(opts.mode, backend);

  if (!policy.enforce) {
    if (opts.mode === "strict") {
      return {
        status: 1,
        stdout: "",
        stderr: "",
        error: policy.reason ?? "sandbox strict unavailable",
      };
    }
    if (opts.mode === "workspace") return runPathJailAsync(opts);
    return spawnCollected(opts.command, undefined, {
      cwd: opts.workspaceRoot,
      env: opts.env,
      timeoutMs: opts.timeout ?? 60_000,
      shell: true,
      signal: opts.signal,
    });
  }

  switch (backend) {
    case "bwrap": {
      return spawnCollected("bwrap", buildBwrapArgs(opts), {
        cwd: opts.workspaceRoot,
        env: opts.env,
        timeoutMs: opts.timeout ?? 60_000,
        signal: opts.signal,
      });
    }
    case "sandbox-exec": {
      const profile = buildSeatbeltProfile(opts);
      return spawnCollected("sandbox-exec", ["-p", profile, "bash", "-lc", opts.command], {
        cwd: opts.workspaceRoot,
        env: opts.env,
        timeoutMs: opts.timeout ?? 60_000,
        signal: opts.signal,
      });
    }
    case "docker": {
      const args = [
        "run",
        "--rm",
        "--network",
        opts.mode === "strict" ? "none" : "bridge",
        "-v",
        `${opts.workspaceRoot}:/workspace`,
        "-w",
        "/workspace",
        "node:22-alpine",
        "sh",
        "-c",
        opts.command,
      ];
      return spawnCollected("docker", args, {
        cwd: opts.workspaceRoot,
        env: opts.env,
        timeoutMs: opts.timeout ?? 120_000,
        signal: opts.signal,
      });
    }
    default:
      return spawnCollected(opts.command, undefined, {
        cwd: opts.workspaceRoot,
        env: opts.env,
        timeoutMs: opts.timeout ?? 60_000,
        shell: true,
        signal: opts.signal,
      });
  }
}
