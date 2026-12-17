import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { completeChat, hasProviderCredentials } from "@wanwu/providers";
import { loadWanwuConfig } from "@wanwu/config";
import { WorkflowMachine } from "@wanwu/workflow";
import { minimalBashEnv } from "./native/tools.js";
import { findWorkspaceRoot } from "./workspaceRoot.js";

function readPackageScripts(cwd: string): Record<string, string> | undefined {
  const pkgPath = join(cwd, "package.json");
  if (!existsSync(pkgPath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: unknown };
    if (parsed.scripts && typeof parsed.scripts === "object") {
      return parsed.scripts as Record<string, string>;
    }
  } catch {
    /* ignore invalid package.json */
  }
  return undefined;
}

export interface VerifyResult {
  code: number;
  log: string;
  state: string;
  /** LLM reviewer summary when credentials are available. */
  review?: string;
}

export type VerifyStep = [string, string[]];

/** Detect project type and return appropriate verify steps (honors [verify].verify_commands). */
export function detectVerifySteps(cwd: string): VerifyStep[] {
  try {
    const configured = loadWanwuConfig(cwd).config.verify?.verifyCommands;
    if (configured?.length) {
      const parsed = configured
        .map((cmd) => cmd.trim().split(/\s+/).filter(Boolean))
        .filter((parts) => parts.length > 0)
        .map(([bin, ...args]): VerifyStep => [bin!, args]);
      if (parsed.length) return parsed;
    }
  } catch {
    /* fall through to project auto-detection */
  }
  const has = (p: string) => existsSync(join(cwd, p));
  const scripts = readPackageScripts(cwd);

  if (has("pnpm-lock.yaml") || has("pnpm-workspace.yaml")) {
    const steps: VerifyStep[] = [];
    if (!scripts || scripts.typecheck) steps.push(["pnpm", ["typecheck"]]);
    if (!scripts || scripts.test) steps.push(["pnpm", ["test"]]);
    if (!scripts || scripts.lint) steps.push(["pnpm", ["lint"]]);
    if (steps.length) return steps;
  }
  if (has("package-lock.json") || has("npm-shrinkwrap.json")) {
    return [
      ["npm", ["run", "typecheck", "--if-present"]],
      ["npm", ["test", "--if-present"]],
      ["npm", ["run", "lint", "--if-present"]],
    ];
  }
  if (has("yarn.lock")) {
    return [
      ["yarn", ["typecheck"]],
      ["yarn", ["test"]],
      ["yarn", ["lint"]],
    ];
  }
  if (has("Cargo.toml")) {
    return [
      ["cargo", ["check"]],
      ["cargo", ["test"]],
      ["cargo", ["clippy", "--", "-D", "warnings"]],
    ];
  }
  if (has("go.mod")) {
    return [
      ["go", ["build", "./..."]],
      ["go", ["test", "./..."]],
      ["go", ["vet", "./..."]],
    ];
  }
  if (has("pyproject.toml") || has("requirements.txt") || has("setup.py")) {
    return [
      ["python", ["-m", "pytest"]],
      ["python", ["-m", "mypy", "."]],
    ];
  }
  if (has("package.json")) {
    return [
      ["npm", ["run", "typecheck", "--if-present"]],
      ["npm", ["test", "--if-present"]],
      ["npm", ["run", "lint", "--if-present"]],
    ];
  }

  // Fallback: no recognized project type
  return [];
}

export function runVerify(
  cwd: string = findWorkspaceRoot(),
  opts?: { quiet?: boolean },
): number {
  return runVerifyDetailed(cwd, opts).code;
}

/** Isolated verify gate; when `quiet`, do not touch stdout (ACP-safe). */
export function runVerifyDetailed(
  cwd: string = findWorkspaceRoot(),
  opts?: { quiet?: boolean },
): VerifyResult {
  const quiet = Boolean(opts?.quiet);
  const wf = new WorkflowMachine("acting");
  wf.send("start_verify");
  const lines: string[] = [];
  const emit = (line: string) => {
    lines.push(line);
    if (!quiet) console.log(line);
  };

  emit(`[wanwu verify] workflow → ${wf.state} (isolated checker)`);
  const steps = detectVerifySteps(cwd);
  if (steps.length === 0) {
    emit("[wanwu verify] no recognized project type; skipping verify");
  }

  const cleanEnv = minimalBashEnv(process.env);
  for (const [cmd, args] of steps) {
    emit(`[wanwu verify] $ ${cmd} ${args.join(" ")}`);
    const result = spawnSync(cmd, args, {
      cwd,
      encoding: "utf8",
      env: cleanEnv,
      shell: process.platform === "win32",
      windowsHide: true,
    });
    if (result.stdout) {
      lines.push(result.stdout);
      if (!quiet) process.stdout.write(result.stdout);
    }
    if (result.stderr) {
      lines.push(result.stderr);
      if (!quiet) process.stderr.write(result.stderr);
    }
    if ((result.status ?? 1) !== 0) {
      wf.send("verify_fail");
      emit(`[wanwu verify] FAILED at ${cmd}; workflow → ${wf.state}`);
      return { code: result.status ?? 1, log: lines.join(""), state: wf.state };
    }
  }

  wf.send("verify_pass");
  emit(`[wanwu verify] PASSED; workflow → ${wf.state}`);
  return { code: 0, log: lines.join(""), state: wf.state };
}

/**
 * Verify + independent LLM review of the current diff.
 * The reviewer sees only the verify log and `git diff`, not the Act transcript.
 */
export async function runVerifyWithReview(
  cwd: string = findWorkspaceRoot(),
  opts?: { quiet?: boolean },
): Promise<VerifyResult> {
  const base = runVerifyDetailed(cwd, opts);
  const { config } = loadWanwuConfig(cwd);
  if (!hasProviderCredentials(config)) {
    return base;
  }

  const diffStat = spawnSync("git", ["diff", "--stat", "HEAD"], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
  const diffPatch = spawnSync("git", ["diff", "HEAD"], {
    cwd,
    encoding: "utf8",
    maxBuffer: 2 * 1024 * 1024,
    windowsHide: true,
  });
  const statText = `${diffStat.stdout ?? ""}\n${diffStat.stderr ?? ""}`.trim().slice(0, 2000);
  const patchText = (diffPatch.stdout ?? "").trim().slice(0, 6000);

  try {
    const res = await completeChat({
      config,
      request: {
        messages: [
          {
            role: "system",
            content:
              "You are Wanwu Verify, an independent reviewer. Given the gate log, diff stat, and actual patch diff, " +
              "reply in Chinese with: 结论（通过/不通过）+ 主要风险 + 建议。Be concise.",
          },
          {
            role: "user",
            content: `Verify exit=${base.code}\n\nLog:\n${base.log.slice(-3000)}\n\nDiff stat:\n${statText || "(no diff)"}\n\nDiff patch:\n${patchText || "(empty patch)"}`,
          },
        ],
        temperature: 0.1,
        maxTokens: 1024,
      },
    });
    return { ...base, review: res.text };
  } catch {
    return base;
  }
}
