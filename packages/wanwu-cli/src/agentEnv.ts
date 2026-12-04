import { skillPackEnv } from "@wanwu/skills";

/** Ensure CLI / ACP child processes see skill-pack paths (same keys as Wanwu Shell). */
export function applyWanwuAgentEnv(): void {
  for (const [key, value] of Object.entries(skillPackEnv())) {
    if (!value?.trim()) continue;
    if (!process.env[key]?.trim()) process.env[key] = value;
  }
}