import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  loadMcpServers,
  parseQualifiedMcpTool,
  qualifyMcpTool,
} from "./loadConfig.js";

describe("mcp loadConfig", () => {
  it("loads .wanwu/mcp.json (Cursor-style)", () => {
    const root = mkdtempSync(join(tmpdir(), "wanwu-mcp-json-"));
    mkdirSync(join(root, ".wanwu"), { recursive: true });
    writeFileSync(
      join(root, ".wanwu", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          echo: { command: "node", args: ["echo.js"] },
        },
      }),
      "utf8",
    );
    const { servers, source } = loadMcpServers(root);
    expect(source).toContain("mcp.json");
    expect(servers).toHaveLength(1);
    expect(servers[0]?.name).toBe("echo");
    expect(servers[0]?.command).toBe("node");
  });

  it("loads .wanwu/mcp.toml preferentially", () => {
    const root = mkdtempSync(join(tmpdir(), "wanwu-mcp-toml-"));
    mkdirSync(join(root, ".wanwu"), { recursive: true });
    writeFileSync(
      join(root, ".wanwu", "mcp.toml"),
      `[mcp.servers.fs]\ncommand = "npx"\nargs = ["-y", "x"]\n`,
      "utf8",
    );
    writeFileSync(
      join(root, ".mcp.json"),
      JSON.stringify({ mcpServers: { other: { command: "false" } } }),
      "utf8",
    );
    const { servers, source } = loadMcpServers(root);
    expect(source).toContain("mcp.toml");
    expect(servers.map((s) => s.name)).toEqual(["fs"]);
  });

  it("loads HTTP MCP servers from url", () => {
    const root = mkdtempSync(join(tmpdir(), "wanwu-mcp-http-cfg-"));
    mkdirSync(join(root, ".wanwu"), { recursive: true });
    writeFileSync(
      join(root, ".wanwu", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          slack: {
            url: "https://mcp.example.test/mcp",
            oauth: {
              authorization_url: "https://example.test/authorize",
              token_url: "https://example.test/token",
              client_id: "cid",
            },
          },
        },
      }),
      "utf8",
    );
    const { servers } = loadMcpServers(root);
    expect(servers[0]?.url).toBe("https://mcp.example.test/mcp");
    expect(servers[0]?.transport).toBe("http");
    expect(servers[0]?.oauth?.clientId).toBe("cid");
  });

  it("merges user ~/.wanwu/mcp.toml with workspace overrides", () => {
    const home = mkdtempSync(join(tmpdir(), "wanwu-mcp-user-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    mkdirSync(join(home, ".wanwu"), { recursive: true });
    writeFileSync(
      join(home, ".wanwu", "mcp.toml"),
      `[mcp.servers.kusto-mcp]\ncommand = "npx"\nargs = ["-y", "kusto-mcp"]\n`,
      "utf8",
    );
    const root = mkdtempSync(join(tmpdir(), "wanwu-mcp-ws-"));
    mkdirSync(join(root, ".wanwu"), { recursive: true });
    writeFileSync(
      join(root, ".wanwu", "mcp.toml"),
      `[mcp.servers.kusto-mcp]\ncommand = "node"\nargs = ["override.js"]\n`,
      "utf8",
    );
    const { servers, sources } = loadMcpServers(root);
    expect(sources?.some((s) => s.includes(home))).toBe(true);
    const k = servers.find((s) => s.name === "kusto-mcp");
    expect(k?.command).toBe("node");
    expect(k?.args).toEqual(["override.js"]);
    vi.unstubAllEnvs();
  });

  it("qualifies tool names", () => {
    expect(qualifyMcpTool("my-server", "list_files")).toBe("mcp__my-server__list_files");
    expect(parseQualifiedMcpTool("mcp__my-server__list_files")).toEqual({
      server: "my-server",
      tool: "list_files",
    });
  });
});
