import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../../..");
const tsxCli = path.join(repoRoot, "node_modules", "tsx", "dist", "cli.mjs");
const cliEntry = path.join(repoRoot, "packages", "wanwu-cli", "src", "index.ts");
const serverEntry = path.join(repoRoot, "packages", "wanwu-cli", "src", "native", "acpServer.ts");

interface RpcResponse {
  id?: number;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

async function runAcpHandshake(args: string[], extraEnv: Record<string, string>): Promise<{
  stderr: string;
  responses: RpcResponse[];
}> {
  const workspaceRoot = mkdtempSync(path.join(tmpdir(), "wanwu-acp-single-"));
  const child = spawn(process.execPath, args, {
    cwd: workspaceRoot,
    env: {
      ...process.env,
      WANWU_WORKSPACE_ROOT: workspaceRoot,
      WANWU_FORCE_DETERMINISTIC: "1",
      ...extraEnv,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stderr = "";
  let stdoutBuf = "";
  const responses: RpcResponse[] = [];
  const waitForId = new Map<number, (msg: RpcResponse) => void>();

  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  child.stdout.on("data", (chunk: Buffer) => {
    stdoutBuf += chunk.toString("utf8");
    let nl = stdoutBuf.indexOf("\n");
    while (nl !== -1) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (line) {
        try {
          const parsed = JSON.parse(line) as RpcResponse;
          if (typeof parsed.id === "number" && (parsed.result !== undefined || parsed.error !== undefined)) {
            responses.push(parsed);
            const resolver = waitForId.get(parsed.id);
            if (resolver) {
              waitForId.delete(parsed.id);
              resolver(parsed);
            }
          }
        } catch {
          /* ignore non-JSON */
        }
      }
      nl = stdoutBuf.indexOf("\n");
    }
  });

  const sendAndWait = (id: number, method: string, params: Record<string, unknown>): Promise<RpcResponse> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waitForId.delete(id);
        reject(new Error(`Timed out waiting for RPC id=${id} (${method}). stderr=${stderr}`));
      }, 10_000);
      waitForId.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  try {
    const init = await sendAndWait(1, "initialize", {
      protocolVersion: "0.1.0-wanwu",
      clientInfo: { name: "wanwu-shell", version: "1.0.0-beta" },
    });
    expect(init.error).toBeUndefined();

    const created = await sendAndWait(2, "session/new", { cwd: workspaceRoot });
    expect(created.error).toBeUndefined();
    const sessionId = String(created.result?.sessionId ?? "");
    expect(sessionId).toMatch(/^wanwu-/);

    const promptRes = await sendAndWait(3, "session/prompt", {
      sessionId,
      prompt: "hello",
      text: "hello",
    });
    expect(promptRes.error).toBeUndefined();

    // Give any duplicate instance a brief window to flush duplicate stdout/stderr lines.
    await new Promise((r) => setTimeout(r, 150));
    return { stderr, responses };
  } finally {
    child.kill();
  }
}

describe("wanwu-native ACP server single-instance lifecycle", () => {
  it("starts exactly once when launched via CLI --wanwu-internal-acp + WANWU_INTERNAL_ACP=1", async () => {
    const { stderr, responses } = await runAcpHandshake(
      [tsxCli, cliEntry, "--wanwu-internal-acp"],
      { WANWU_INTERNAL_ACP: "1" },
    );

    const readyMatches = stderr.match(/\[wanwu-native\] ready/g) ?? [];
    expect(readyMatches).toHaveLength(1);
    expect(responses.filter((r) => r.id === 1)).toHaveLength(1);
    expect(responses.filter((r) => r.id === 2)).toHaveLength(1);
    expect(responses.filter((r) => r.id === 3)).toHaveLength(1);
    expect(responses.find((r) => r.id === 3)?.result?.stopReason).toBe("end_turn");
  }, 20_000);

  it("starts exactly once when acpServer.ts is executed directly", async () => {
    const { stderr, responses } = await runAcpHandshake(
      [tsxCli, serverEntry],
      { WANWU_INTERNAL_ACP: "" },
    );

    const readyMatches = stderr.match(/\[wanwu-native\] ready/g) ?? [];
    expect(readyMatches).toHaveLength(1);
    expect(responses.filter((r) => r.id === 1)).toHaveLength(1);
    expect(responses.filter((r) => r.id === 2)).toHaveLength(1);
    expect(responses.filter((r) => r.id === 3)).toHaveLength(1);
    expect(responses.find((r) => r.id === 3)?.result?.stopReason).toBe("end_turn");
  }, 20_000);
});
