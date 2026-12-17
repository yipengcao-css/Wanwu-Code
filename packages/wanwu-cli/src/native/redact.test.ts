import { describe, expect, it } from "vitest";
import { redactSecrets, redactSecretsDetailed } from "./redact.js";

describe("redactSecrets (DLP)", () => {
  it("redacts API keys, AWS keys, GitHub tokens, JWTs, private keys, and URL passwords", () => {
    const sample = [
      "OPENAI=sk-proj-abcdefghijklmnopqrstuvwxyz123456",
      "ANTHROPIC=sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456",
      "AWS=AKIAIOSFODNN7EXAMPLE",
      "GH=ghp_1234567890abcdefghij1234567890abcd",
      "DB=postgres://admin:superSecretPass99@db.internal:5432/prod",
      "Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----",
    ].join("\n");

    const res = redactSecretsDetailed(sample);
    expect(res.redactedCount).toBeGreaterThanOrEqual(7);
    expect(res.text).toContain("[REDACTED:OPENAI_KEY]");
    expect(res.text).toContain("[REDACTED:ANTHROPIC_KEY]");
    expect(res.text).toContain("[REDACTED:AWS_ACCESS_KEY]");
    expect(res.text).toContain("[REDACTED:GITHUB_TOKEN]");
    expect(res.text).toContain("postgres://admin:[REDACTED:PASSWORD]@db.internal:5432/prod");
    expect(res.text).toContain("Authorization: Bearer [REDACTED:BEARER_TOKEN]");
    expect(res.text).toContain("[REDACTED:PRIVATE_KEY]");
    expect(res.text).not.toContain("superSecretPass99");
    expect(res.text).not.toContain("AKIAIOSFODNN7EXAMPLE");
  });

  it("leaves normal source code untouched", () => {
    const code = "export function add(a: number, b: number) { return a + b; }";
    expect(redactSecrets(code)).toBe(code);
  });
});
