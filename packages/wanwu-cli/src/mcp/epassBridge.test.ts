import { describe, expect, it } from "vitest";
import {
  decideKustoAuthRecovery,
  formatEpassLoginOutcome,
  parseLastJsonObject,
  resolveEpassDir,
  type EpassStatusSnapshot,
} from "./epassBridge.js";

function baseStatus(overrides: Partial<EpassStatusSnapshot> = {}): EpassStatusSnapshot {
  return {
    available: true,
    runtimeDir: "C:/Users/demo/.wanwu/epass-login",
    token_ok: false,
    pin_blocked: false,
    pin_remaining_sec: 0,
    cert_count: 1,
    matched_cert: { cert: "Demo User (SmartCard)", rule: "Demo" },
    ...overrides,
  };
}

describe("epassBridge", () => {
  it("parses final JSON payload even when preceding log lines exist", () => {
    const out = [
      "[main] 预检命中证书: Demo",
      "[main] 登录成功",
      '{"code": 0, "reason": "ok", "user": "oe-demo@cme.gbl"}',
    ].join("\n");
    expect(parseLastJsonObject(out)).toEqual({
      code: 0,
      reason: "ok",
      user: "oe-demo@cme.gbl",
    });
    expect(parseLastJsonObject("not json at all")).toBeNull();
  });

  it("prefers WANWU_EPASS_DIR over ~/.wanwu/epass-login when Start.py exists", () => {
    const exists = (p: string) => p.replace(/\\/g, "/").endsWith("/custom/epass/Start.py");
    expect(
      resolveEpassDir({
        env: { WANWU_EPASS_DIR: "/custom/epass" },
        home: "/home/demo",
        exists,
      }),
    ).toBe("/custom/epass");
  });

  it("enforces pin_blocked circuit breaker above every other recovery rule", () => {
    const decision = decideKustoAuthRecovery({
      epassStatus: baseStatus({ pin_blocked: true, pin_remaining_sec: 3600 }),
      currentCloud: "AzureCloud",
      expectChinaCloud: true,
      autoRenewEnabled: true,
    });
    expect(decision.action).toBe("block_pin_cooldown");
    if (decision.action === "block_pin_cooldown") {
      expect(decision.remainingMinutes).toBe(60);
      expect(decision.message).toMatch(/防锁卡|冷却/);
    }
  });

  it("switches to AzureChinaCloud when targeting China Kusto while az is on AzureCloud", () => {
    const decision = decideKustoAuthRecovery({
      epassStatus: baseStatus(),
      currentCloud: "AzureCloud",
      expectChinaCloud: true,
      autoRenewEnabled: true,
    });
    expect(decision.action).toBe("switch_cloud_first");
  });

  it("selects epass_login only when card is matched, autoRenew is enabled, and not pin_blocked", () => {
    expect(
      decideKustoAuthRecovery({
        epassStatus: baseStatus(),
        currentCloud: "AzureChinaCloud",
        expectChinaCloud: true,
        autoRenewEnabled: true,
      }).action,
    ).toBe("epass_login");

    expect(
      decideKustoAuthRecovery({
        epassStatus: baseStatus(),
        currentCloud: "AzureChinaCloud",
        expectChinaCloud: true,
        autoRenewEnabled: false,
      }).action,
    ).toBe("manual_login");
  });

  it("distinguishes no_card vs cert_not_matched cleanly without popping browser", () => {
    expect(
      decideKustoAuthRecovery({
        epassStatus: baseStatus({ matched_cert: null, cert_count: 0 }),
        currentCloud: "AzureChinaCloud",
        expectChinaCloud: true,
        autoRenewEnabled: true,
      }).action,
    ).toBe("no_card");

    expect(
      decideKustoAuthRecovery({
        epassStatus: baseStatus({ matched_cert: null, cert_count: 2 }),
        currentCloud: "AzureChinaCloud",
        expectChinaCloud: true,
        autoRenewEnabled: true,
      }).action,
    ).toBe("cert_not_matched");
  });

  it("formats exit codes including pin_rejected (6) and conditional access (53003)", () => {
    expect(formatEpassLoginOutcome({ code: 0, reason: "ok", user: "demo@example.com" })).toContain("登录成功");
    expect(formatEpassLoginOutcome({ code: 6, reason: "pin_rejected" })).toContain("24 小时防锁卡冷却");
    expect(formatEpassLoginOutcome({ code: 3, reason: "no_card" })).toContain("no_card");
    expect(formatEpassLoginOutcome({ code: 4, reason: "AADSTS53003" })).toContain("53003");
  });
});
