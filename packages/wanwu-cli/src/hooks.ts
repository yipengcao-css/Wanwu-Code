import { existsSync, readFileSync, readdirSync } from "node:fs";
import { delimiter, join } from "node:path";
import { spawnSync } from "node:child_process";
import { loadWanwuConfig } from "@wanwu/config";
import { parse as parseToml } from "smol-toml";

const HOOK_SECRET_ENV_RE =
  /(?:^|_)(?:API_KEY|API_SECRET|ACCESS_KEY|SECRET_KEY|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|CREDENTIAL)/i;

function sanitizedHookEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (base.WANWU_HOOK_ENV === "full") return { ...base };
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    if (HOOK_SECRET_ENV_RE.test(k)) continue;
    out[k] = v;
  }
  return out;
}

function resolveBashBin(): string | undefined {
  if (process.platform !== "win32") return "bash";
  const paths = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  for (const dir of paths) {
    for (const ext of [".exe", ".cmd", ""]) {
      const candidate = join(dir, `bash${ext}`);
      if (existsSync(candidate)) return candidate;
    }
  }
  const commonWin = [
    join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "bin", "bash.exe"),
    join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "usr", "bin", "bash.exe"),
  ];
  for (const candidate of commonWin) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

export type HookEvent =
  | "PreToolUse"
  | "PostToolUse"
  | "Stop"
  | "SessionStart"
  | "SessionEnd"
  | "UserPromptSubmit"
  | "ToolCallApproved"
  | "ToolCallDenied"
  | "SubagentStart"
  | "SubagentEnd"
  | "Error";

export interface HookDef {
  event: HookEvent;
  command: string;
}

export interface HookContext {
  toolName?: string;
  toolArgs?: string;
  sessionId?: string;
  sessionSource?: "new" | "load";
  prompt?: string;
  mode?: string;
  permissionChoice?: string;
  denyReason?: string;
  subagentId?: string;
  subagentKind?: string;
  subagentName?: string;
  subagentOk?: boolean;
  errorMessage?: string;
  errorSource?: string;
  stopReason?: string;
}

const KNOWN_EVENTS = new Set<string>([
  "PreToolUse",
  "PostToolUse",
  "Stop",
  "SessionStart",
  "SessionEnd",
  "UserPromptSubmit",
  "ToolCallApproved",
  "ToolCallDenied",
  "SubagentStart",
  "SubagentEnd",
  "Error",
]);

export function loadHooks(cwd: string): HookDef[] {
  const file = join(cwd, ".wanwu", "hooks.toml");
  if (!existsSync(file)) {
    // also discover executable scripts under hooks/ named by event prefix
    const dir = join(cwd, ".wanwu", "hooks");
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((n) => n.endsWith(".sh"))
      .map((n) => {
        const event = [...KNOWN_EVENTS].find((e) => n.startsWith(e));
        return event ? { event: event as HookEvent, command: join(dir, n) } : undefined;
      })
      .filter((h): h is HookDef => Boolean(h));
  }
  let parsed: { hooks?: unknown };
  try {
    parsed = parseToml(readFileSync(file, "utf8")) as { hooks?: unknown };
  } catch {
    return [];
  }
  const hooks = Array.isArray(parsed.hooks) ? parsed.hooks : [];
  return hooks
    .map((h) => h as Record<string, unknown>)
    .filter((h) => typeof h.event === "string" && typeof h.command === "string")
    .filter((h) => KNOWN_EVENTS.has(h.event as string))
    .map((h) => ({ event: h.event as HookEvent, command: String(h.command) }));
}

export function runHooks(
  cwd: string,
  event: HookEvent,
  ctx?: HookContext,
): { ok: boolean; outputs: string[] } {
  if (process.env.WANWU_DISABLE_HOOKS === "1") {
    return { ok: true, outputs: [] };
  }
  try {
    if (loadWanwuConfig(cwd).config.managedPolicy?.disableWorkspaceHooks) {
      return { ok: true, outputs: [] };
    }
  } catch {
    /* ignore config read errors when evaluating managed policy */
  }
  const hooks = loadHooks(cwd).filter((h) => h.event === event);
  const outputs: string[] = [];
  const timeoutMs = Number(process.env.WANWU_HOOK_TIMEOUT_MS ?? "30000") || 30_000;
  const bashBin = resolveBashBin();
  for (const h of hooks) {
    const env: NodeJS.ProcessEnv = {
      ...sanitizedHookEnv(),
      WANWU_HOOK_EVENT: event,
      ...(ctx?.toolName ? { WANWU_TOOL_NAME: ctx.toolName } : {}),
      ...(ctx?.toolArgs ? { WANWU_TOOL_ARGS: ctx.toolArgs.slice(0, 4000) } : {}),
      ...(ctx?.sessionId ? { WANWU_SESSION_ID: ctx.sessionId } : {}),
      ...(ctx?.sessionSource ? { WANWU_SESSION_SOURCE: ctx.sessionSource } : {}),
      ...(ctx?.prompt ? { WANWU_PROMPT: ctx.prompt.slice(0, 2000) } : {}),
      ...(ctx?.mode ? { WANWU_MODE: ctx.mode } : {}),
      ...(ctx?.permissionChoice ? { WANWU_PERMISSION_CHOICE: ctx.permissionChoice } : {}),
      ...(ctx?.denyReason ? { WANWU_DENY_REASON: ctx.denyReason } : {}),
      ...(ctx?.subagentId ? { WANWU_SUBAGENT_ID: ctx.subagentId } : {}),
      ...(ctx?.subagentKind ? { WANWU_SUBAGENT_KIND: ctx.subagentKind } : {}),
      ...(ctx?.subagentName ? { WANWU_SUBAGENT_NAME: ctx.subagentName } : {}),
      ...(ctx?.subagentOk !== undefined
        ? { WANWU_SUBAGENT_OK: String(ctx.subagentOk) }
        : {}),
      ...(ctx?.errorMessage ? { WANWU_ERROR_MESSAGE: ctx.errorMessage } : {}),
      ...(ctx?.errorSource ? { WANWU_ERROR_SOURCE: ctx.errorSource } : {}),
      ...(ctx?.stopReason ? { WANWU_STOP_REASON: ctx.stopReason } : {}),
    };
    let result = bashBin
      ? spawnSync(bashBin, ["-lc", h.command], {
          cwd,
          encoding: "utf8",
          timeout: timeoutMs,
          windowsHide: true,
          env,
        })
      : spawnSync(h.command, {
          cwd,
          encoding: "utf8",
          shell: true,
          timeout: timeoutMs,
          windowsHide: true,
          env,
        });
    if (
      bashBin &&
      (result.status ?? 1) !== 0 &&
      /NtCreateDirectoryObject|0xC0000022/i.test(`${result.stdout ?? ""}${result.stderr ?? ""}`)
    ) {
      result = spawnSync(h.command, {
        cwd,
        encoding: "utf8",
        shell: true,
        timeout: timeoutMs,
        windowsHide: true,
        env,
      });
    }
    const text = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
    if (text) outputs.push(text);
    if ((result.status ?? 1) !== 0) {
      return { ok: false, outputs };
    }
  }
  return { ok: true, outputs };
}
