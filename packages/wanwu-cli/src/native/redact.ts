/**
 * Lightweight DLP / Secret Redactor for enterprise agent harnesses.
 * Scans text before sending tool outputs to an LLM or persisting session history.
 * Disable explicitly with WANWU_DLP_REDACT=0 when debugging local fixtures.
 */

interface SecretRule {
  label: string;
  re: RegExp;
}

const SECRET_RULES: SecretRule[] = [
  {
    label: "PRIVATE_KEY",
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  {
    label: "AWS_ACCESS_KEY",
    re: /\b(?:AKIA|ASIA|AIDA|AROA)[0-9A-Z]{16}\b/g,
  },
  {
    label: "GITHUB_TOKEN",
    re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,255}\b|\bgithub_pat_[A-Za-z0-9_]{22,255}\b/g,
  },
  {
    label: "ANTHROPIC_KEY",
    re: /\bsk-ant-[A-Za-z0-9_-]{20,200}\b/g,
  },
  {
    label: "OPENAI_KEY",
    re: /\bsk-(?:proj-|svcacct-|live-|test-)?[A-Za-z0-9_-]{24,200}\b/g,
  },
  {
    label: "SLACK_TOKEN",
    re: /\bxox[baprs]-[0-9A-Za-z-]{10,200}\b/g,
  },
  {
    label: "BEARER_TOKEN",
    re: /(\bAuthorization\s*:\s*Bearer\s+)[A-Za-z0-9._~+/=-]{20,}/gi,
  },
  {
    label: "JWT",
    re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  },
  {
    label: "URL_CREDENTIALS",
    re: /\b((?:postgres|postgresql|mysql|mongodb(?:\+srv)?|redis|amqp|https?):\/\/[^:\s/@]+:)([^@\s/]{6,})(@)/gi,
  },
];

export interface RedactResult {
  text: string;
  redactedCount: number;
}

export function redactSecretsDetailed(input: string): RedactResult {
  if (!input || process.env.WANWU_DLP_REDACT === "0") {
    return { text: input, redactedCount: 0 };
  }
  let text = input;
  let redactedCount = 0;
  for (const rule of SECRET_RULES) {
    if (rule.label === "BEARER_TOKEN") {
      text = text.replace(rule.re, (_m, prefix: string) => {
        redactedCount += 1;
        return `${prefix}[REDACTED:BEARER_TOKEN]`;
      });
    } else if (rule.label === "URL_CREDENTIALS") {
      text = text.replace(rule.re, (_m, pre: string, _secret: string, at: string) => {
        redactedCount += 1;
        return `${pre}[REDACTED:PASSWORD]${at}`;
      });
    } else {
      text = text.replace(rule.re, () => {
        redactedCount += 1;
        return `[REDACTED:${rule.label}]`;
      });
    }
  }
  return { text, redactedCount };
}

export function redactSecrets(input: string): string {
  return redactSecretsDetailed(input).text;
}
