import { describe, expect, it, vi } from "vitest";
import { homedir } from "node:os";
import { applyWanwuAgentEnv } from "./agentEnv.js";

describe("applyWanwuAgentEnv", () => {
  it("sets WANWU_SKILLS_ROOT when unset", () => {
    const prev = process.env.WANWU_SKILLS_ROOT;
    delete process.env.WANWU_SKILLS_ROOT;
    applyWanwuAgentEnv();
    expect(process.env.WANWU_SKILLS_ROOT).toContain(homedir());
    if (prev === undefined) delete process.env.WANWU_SKILLS_ROOT;
    else process.env.WANWU_SKILLS_ROOT = prev;
  });

  it("does not override existing WANWU_SKILLS_ROOT", () => {
    vi.stubEnv("WANWU_SKILLS_ROOT", "/custom/pack");
    applyWanwuAgentEnv();
    expect(process.env.WANWU_SKILLS_ROOT).toBe("/custom/pack");
    vi.unstubAllEnvs();
  });
});