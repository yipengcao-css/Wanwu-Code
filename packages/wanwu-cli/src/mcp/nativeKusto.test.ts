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
});
