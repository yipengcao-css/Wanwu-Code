import { describe, expect, it, vi } from "vitest";
import {
  BUILTIN_CHINA_CLUSTERS,
  formatKustoResult,
  isAllowedKustoCluster,
  NativeKustoMcpClient,
  validateReadOnlyKql,
} from "./nativeKusto.js";

describe("NativeKustoMcpClient", () => {
  it("blocks destructive Kusto control commands while allowing read-only KQL and .show", () => {
    expect(validateReadOnlyKql("StormEvents | where StartTime > ago(1h) | take 10")).toEqual({
      ok: true,
      isMgmt: false,
      cleaned: "StormEvents | where StartTime > ago(1h) | take 10",
    });
    expect(validateReadOnlyKql("// comment\n.show tables")).toEqual({
      ok: true,
      isMgmt: true,
      cleaned: "// comment\n.show tables",
    });
    expect(validateReadOnlyKql(".drop table Foo").ok).toBe(false);
    expect(validateReadOnlyKql(".ingest inline into table Foo <| a,b").ok).toBe(false);
    expect(validateReadOnlyKql(".alter table Foo (a:string)").ok).toBe(false);
    expect(validateReadOnlyKql(".delete table Foo records").ok).toBe(false);
  });

  it("refuses sending bearer tokens to non-Kusto domains", () => {
    expect(isAllowedKustoCluster("https://aznwchinamc.chinanorth2.kusto.chinacloudapi.cn", []).ok).toBe(true);
    expect(isAllowedKustoCluster("https://mycluster.kusto.windows.net", []).ok).toBe(true);
    expect(isAllowedKustoCluster("https://evil.example.com", []).ok).toBe(false);
    expect(isAllowedKustoCluster("http://aznwchinamc.chinanorth2.kusto.chinacloudapi.cn", []).ok).toBe(false);
  });

  it("formats v2 DataTable frames and v1 Tables responses as Markdown tables", () => {
    const v2 = formatKustoResult(
      [
        {
          FrameType: "DataTable",
          TableKind: "PrimaryResult",
          Columns: [{ ColumnName: "Time" }, { ColumnName: "Msg" }],
          Rows: [
            ["2026-12-14T00:00:00Z", "ok"],
            ["2026-12-14T00:01:00Z", "fail"],
          ],
        },
      ],
      1,
    );
    expect(v2.totalRows).toBe(2);
    expect(v2.rowCount).toBe(1);
    expect(v2.text).toContain("共 2 行（已截取前 1 行");
    expect(v2.text).toContain("| Time | Msg |");
    expect(v2.text).toContain("| 2026-12-14T00:00:00Z | ok |");

    const v1 = formatKustoResult({
      Tables: [
        {
          Columns: [{ ColumnName: "TableName" }],
          Rows: [["WafLogs"]],
        },
      ],
    });
    expect(v1.text).toContain("| TableName |");
    expect(v1.text).toContain("| WafLogs |");
  });

  it("lists built-in China clusters, initializes by short name, and executes read-only queries", async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (u.endsWith("/v2/rest/query")) {
        return new Response(
          JSON.stringify([
            {
              FrameType: "DataTable",
              TableKind: "PrimaryResult",
              Columns: [{ ColumnName: "Event" }, { ColumnName: "Count" }],
              Rows: [["BlockedByWAF", 12]],
            },
          ]),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ Tables: [{ Columns: [{ ColumnName: "TableName" }], Rows: [["GatewayLogs"]] }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const client = new NativeKustoMcpClient({
      fetchImpl: fetchMock,
      tokenProvider: async () => ({ token: "mock-token-never-logged", expiresAtMs: Date.now() + 600_000 }),
    });
    await client.start();

    const tools = await client.listTools();
    expect(tools.every((t) => t.annotations?.readOnlyHint === true)).toBe(true);
    expect(tools.map((t) => t.name)).toContain("initialize-connection");
    expect(tools.map((t) => t.name)).toContain("execute-query");

    const listed = await client.callTool("list-clusters", { filter: "aznw" });
    expect(listed).toContain("aznwchinamc");
    expect(BUILTIN_CHINA_CLUSTERS.length).toBeGreaterThanOrEqual(19);

    const initOut = await client.callTool("initialize-connection", { cluster_url: "aznwchinamc" });
    expect(initOut).toContain("https://aznwchinamc.chinanorth2.kusto.chinacloudapi.cn");
    expect(initOut).toContain("aznwmds");
    expect(initOut).not.toContain("mock-token-never-logged");

    const qOut = await client.callTool("execute-query", { query: "GatewayLogs | take 5" });
    expect(qOut).toContain("BlockedByWAF");
    expect(qOut).toContain("12");

    const tablesOut = await client.callTool("show-tables", {});
    expect(tablesOut).toContain("GatewayLogs");

    await expect(client.callTool("execute-query", { query: ".drop table GatewayLogs" })).rejects.toThrow(/只读/);
  });

  it("auto-renews via ePass on HTTP 401 when smart card is matched and retries query", async () => {
    let tokenCalls = 0;
    const runLogin = vi.fn(async () => ({
      ok: true,
      code: 0,
      reason: "ok",
      user: "demo@example.com",
      message: "ePass 自动登录成功 ✓",
    }));
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const auth = String((init?.headers as Record<string, string>)?.Authorization ?? "");
      if (auth === "Bearer stale-token") {
        return new Response("Unauthorized", { status: 401 });
      }
      return new Response(
        JSON.stringify([
          {
            FrameType: "DataTable",
            TableKind: "PrimaryResult",
            Columns: [{ ColumnName: "Ok" }],
            Rows: [["recovered"]],
          },
        ]),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const client = new NativeKustoMcpClient({
      fetchImpl: fetchMock,
      autoRenewEnabled: true,
      authChecker: async () => ({ azInstalled: true, loggedIn: false, cloud: "AzureChinaCloud" }),
      tokenProvider: async () => {
        tokenCalls += 1;
        return {
          token: runLogin.mock.calls.length > 0 ? "fresh-token" : "stale-token",
          expiresAtMs: Date.now() + 600_000,
        };
      },
      epassProvider: {
        isAvailable: () => true,
        getStatus: async () => ({
          available: true,
          token_ok: false,
          pin_blocked: false,
          pin_remaining_sec: 0,
          cert_count: 1,
          matched_cert: { cert: "Demo (SmartCard)", rule: "Demo" },
        }),
        getDoctor: async () => ({ available: true, dependencies: { playwright: true, pywinauto: true } }),
        runLogin,
        switchToChinaCloud: async () => true,
      },
    });
    await client.start();

    const out = await client.callTool("execute-query", {
      cluster_url: "aznwchinamc",
      query: "GatewayLogs | take 1",
    });
    expect(out).toContain("recovered");
    expect(runLogin).toHaveBeenCalledTimes(1);
    expect(tokenCalls).toBeGreaterThanOrEqual(2);
  });

  it("blocks auto-renew immediately when ePass is in 24h PIN cooldown (anti-lockout)", async () => {
    const runLogin = vi.fn(async () => ({
      ok: true,
      code: 0,
      reason: "ok",
      message: "ok",
    }));
    const client = new NativeKustoMcpClient({
      autoRenewEnabled: true,
      authChecker: async () => ({ azInstalled: true, loggedIn: false, cloud: "AzureChinaCloud" }),
      tokenProvider: async () => {
        throw new Error("Please run 'az login' to setup account.");
      },
      epassProvider: {
        isAvailable: () => true,
        getStatus: async () => ({
          available: true,
          token_ok: false,
          pin_blocked: true,
          pin_remaining_sec: 7200,
          cert_count: 1,
          matched_cert: { cert: "Demo (SmartCard)", rule: "Demo" },
        }),
        getDoctor: async () => ({ available: true }),
        runLogin,
        switchToChinaCloud: async () => true,
      },
    });
    await client.start();

    await expect(
      client.callTool("execute-query", { cluster_url: "aznwchinamc", query: "GatewayLogs | take 1" }),
    ).rejects.toThrow(/防锁卡冷却/);
    expect(runLogin).not.toHaveBeenCalled();

    const statusOut = await client.callTool("epass-status", {});
    expect(statusOut).toContain("冷却中");
  });

  it("switches to AzureChinaCloud automatically when az is pointed at global AzureCloud", async () => {
    const switchToChinaCloud = vi.fn(async () => true);
    const runLogin = vi.fn(async () => ({
      ok: true,
      code: 0,
      reason: "ok",
      message: "ePass 自动登录成功 ✓",
    }));
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify([
          {
            FrameType: "DataTable",
            TableKind: "PrimaryResult",
            Columns: [{ ColumnName: "Status" }],
            Rows: [["china-ok"]],
          },
        ]),
        { status: 200 },
      ),
    ) as unknown as typeof fetch;

    const client = new NativeKustoMcpClient({
      fetchImpl: fetchMock,
      autoRenewEnabled: true,
      authChecker: async () => ({ azInstalled: true, loggedIn: false, cloud: "AzureCloud" }),
      tokenProvider: async () => {
        if (switchToChinaCloud.mock.calls.length === 0) {
          throw new Error("AADSTS token error");
        }
        return { token: "china-token", expiresAtMs: Date.now() + 600_000 };
      },
      epassProvider: {
        isAvailable: () => true,
        getStatus: async () => ({
          available: true,
          token_ok: false,
          pin_blocked: false,
          pin_remaining_sec: 0,
          cert_count: 1,
          matched_cert: { cert: "Demo (SmartCard)", rule: "Demo" },
        }),
        getDoctor: async () => ({ available: true }),
        runLogin,
        switchToChinaCloud,
      },
    });
    await client.start();

    const out = await client.callTool("execute-query", {
      cluster_url: "aznwchinamc",
      query: "GatewayLogs | take 1",
    });
    expect(out).toContain("china-ok");
    expect(switchToChinaCloud).toHaveBeenCalledTimes(1);
    expect(runLogin).toHaveBeenCalledTimes(1);
  });
});
