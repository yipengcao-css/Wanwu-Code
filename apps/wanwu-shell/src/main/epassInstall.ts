import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const EPASS_SYNC_FILES = [
  "Start.py",
  "Start.pyw",
  "requirements.txt",
  "config.example.json",
  "README.md",
  ".epass-revision",
];

const EPASS_SYNC_DIRS = ["epass", "agent"];

/** Stdlib-only Python hook receiver: writes sanitized JSON events into ~/.wanwu/epass-events/ (never reads PIN/tokens). */
const WANWU_HOOK_BRIDGE_PY = `# -*- coding: utf-8 -*-
"""Bridge ePass hook events (handover / fail / pin_rejected) to Wanwu-Code Shell."""
import json
import os
import time
import uuid

def main() -> None:
    events_dir = os.path.join(os.path.expanduser("~"), ".wanwu", "epass-events")
    os.makedirs(events_dir, exist_ok=True)
    payload = {
        "event": os.environ.get("EPASS_EVENT", "fail"),
        "reason": os.environ.get("EPASS_REASON", ""),
        "cdpPort": int(os.environ.get("EPASS_CDP_PORT", "0") or 0),
        "screenshotPath": os.environ.get("EPASS_SCREENSHOT", ""),
        "logPath": os.environ.get("EPASS_LOG_PATH", ""),
        "statePath": os.environ.get("EPASS_STATE_PATH", ""),
        "url": os.environ.get("EPASS_URL", ""),
        "timestamp": int(time.time() * 1000),
    }
    name = f"{payload['timestamp']}-{uuid.uuid4().hex[:8]}.json"
    tmp = os.path.join(events_dir, name + ".tmp")
    dest = os.path.join(events_dir, name)
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False)
    os.replace(tmp, dest)

if __name__ == "__main__":
    main()
`;

export function userEpassRoot(home: string = homedir()): string {
  return join(home, ".wanwu", "epass-login");
}

export function epassEventsDir(home: string = homedir()): string {
  return join(home, ".wanwu", "epass-events");
}

function readRevision(dir: string): string {
  try {
    return readFileSync(join(dir, ".epass-revision"), "utf8").trim();
  } catch {
    return "";
  }
}

export function epassLooksInstalled(dest: string): boolean {
  return (
    existsSync(join(dest, "Start.py")) &&
    existsSync(join(dest, "epass", "login_flow.py")) &&
    existsSync(join(dest, "wanwu_hook_bridge.py"))
  );
}

/**
 * Sync bundled epass_login code files into destination while strictly preserving
 * user data (`config.json`, `logs/`, `logs/state.json`).
 */
export function syncEpassRuntime(srcDir: string, destDir: string): boolean {
  if (!existsSync(join(srcDir, "Start.py"))) return false;
  const srcRev = readRevision(srcDir);
  const destRev = readRevision(destDir);
  const needsCopy = !epassLooksInstalled(destDir) || (Boolean(srcRev) && srcRev !== destRev);

  mkdirSync(destDir, { recursive: true });
  if (needsCopy) {
    for (const file of EPASS_SYNC_FILES) {
      const from = join(srcDir, file);
      if (existsSync(from)) {
        cpSync(from, join(destDir, file), { force: true });
      }
    }
    for (const dir of EPASS_SYNC_DIRS) {
      const from = join(srcDir, dir);
      if (existsSync(from)) {
        cpSync(from, join(destDir, dir), {
          recursive: true,
          force: true,
          filter: (p) => {
            const base = p.split(/[/\\]/).pop() ?? "";
            return base !== "__pycache__" && !base.endsWith(".pyc");
          },
        });
      }
    }
  }

  const bridgePath = join(destDir, "wanwu_hook_bridge.py");
  if (!existsSync(bridgePath) || needsCopy) {
    writeFileSync(bridgePath, WANWU_HOOK_BRIDGE_PY, "utf8");
  }
  return epassLooksInstalled(destDir);
}

export function buildWanwuHookCommand(runtimeDir: string): string {
  const bridge = join(runtimeDir, "wanwu_hook_bridge.py");
  return `python "${bridge}"`;
}

/**
 * Wire Wanwu's non-intrusive event bridge into ePass `config.json` ONLY when
 * `on_fallback_cmd` / `on_fail_cmd` are currently empty (never overwrites custom user hooks or touches account/certs/PIN).
 */
export function wireDefaultEpassHooks(runtimeDir: string): boolean {
  const cfgPath = join(runtimeDir, "config.json");
  const hookCmd = buildWanwuHookCommand(runtimeDir);
  let data: Record<string, unknown> = {};
  if (existsSync(cfgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(cfgPath, "utf8").replace(/^\uFEFF/, "")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        data = parsed as Record<string, unknown>;
      } else {
        return false;
      }
    } catch {
      // Never overwrite a corrupt user config.json
      return false;
    }
  }
  const settings =
    data.settings && typeof data.settings === "object" && !Array.isArray(data.settings)
      ? { ...(data.settings as Record<string, unknown>) }
      : {};
  let changed = false;
  if (!String(settings.on_fallback_cmd ?? "").trim()) {
    settings.on_fallback_cmd = hookCmd;
    changed = true;
  }
  if (!String(settings.on_fail_cmd ?? "").trim()) {
    settings.on_fail_cmd = hookCmd;
    changed = true;
  }
  if (!changed) return false;

  const next = {
    account: typeof data.account === "string" ? data.account : "",
    certs: Array.isArray(data.certs) ? data.certs : [],
    ...data,
    settings,
  };
  writeFileSync(cfgPath, JSON.stringify(next, null, 2), "utf8");
  return true;
}

export interface EpassAppPaths {
  isPackaged?: boolean;
  resourcesPath?: string;
  appPath?: string;
}

function bundledEpassPack(paths?: EpassAppPaths): string | null {
  try {
    if (paths?.isPackaged && paths.resourcesPath) {
      const p = join(paths.resourcesPath, "epass-login");
      return existsSync(join(p, "Start.py")) ? p : null;
    }
    const appPath = paths?.appPath ?? process.cwd();
    const dev = join(appPath, "resources", "epass-login");
    if (existsSync(join(dev, "Start.py"))) return dev;
    const mono = join(appPath, "..", "..", "apps", "wanwu-shell", "resources", "epass-login");
    if (existsSync(join(mono, "Start.py"))) return mono;
  } catch {
    /* ignore */
  }
  return null;
}

/** Ensure bundled epass_login runtime is synced into `~/.wanwu/epass-login` without touching user config/logs. */
export function ensureEpassLoginInstalled(paths?: EpassAppPaths): string | null {
  const dest = userEpassRoot();
  const src = bundledEpassPack(paths);
  try {
    mkdirSync(epassEventsDir(), { recursive: true });
    if (src) {
      if (syncEpassRuntime(src, dest)) {
        wireDefaultEpassHooks(dest);
        return dest;
      }
    }
    if (existsSync(join(dest, "Start.py"))) {
      const bridgePath = join(dest, "wanwu_hook_bridge.py");
      if (!existsSync(bridgePath)) {
        writeFileSync(bridgePath, WANWU_HOOK_BRIDGE_PY, "utf8");
      }
      wireDefaultEpassHooks(dest);
      return dest;
    }
  } catch {
    /* ignore install error */
  }
  return null;
}
