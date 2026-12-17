import assert from "node:assert/strict";
import { buildMailtoUrl } from "./mailLinks.ts";

const simple = buildMailtoUrl({
  to: "customer@example.com",
  cc: "a@b.com; team@example.com",
  subject: "SR_202612160001_测试工单",
  body: "您好！\n请查看问题定义。",
});
assert.equal(simple.truncated, false);
assert.ok(simple.url.startsWith("mailto:customer@example.com?"));
assert.ok(simple.url.includes("cc=a%40b.com%2Cteam%40example.com"));
assert.ok(simple.url.includes("subject="));
assert.ok(simple.url.includes("body="));
assert.ok(simple.url.includes("%0D%0A")); // CRLF preserved for Outlook

// Long Chinese body must truncate cleanly under 1900 chars without cutting mid-escape
const huge = buildMailtoUrl({
  to: "user@example.com",
  cc: "team@example.com",
  subject: "SR_202612169999_长正文测试",
  body: "这是一段很长的工单问题定义与温馨提示。".repeat(120),
});
assert.equal(huge.truncated, true);
assert.ok(huge.url.length <= 1900);
assert.ok(!/%[0-9a-fA-F]?$/.test(huge.url)); // no broken percent-encoding at tail

// Display-name angle brackets & Chinese separators normalize cleanly for Windows Outlook mailto:
const named = buildMailtoUrl({
  to: "张三 <zhangsan@example.com>；李四 <lisi@example.com>",
  cc: "Support Team <team@example.com>，ops@corp.com",
  subject: "SR_202612170001_测试",
  body: "Hi",
});
assert.ok(named.url.startsWith("mailto:zhangsan@example.com,lisi@example.com?"));
assert.ok(named.url.includes("cc=team%40example.com%2Cops%40corp.com"));
assert.ok(!named.url.includes("%3C"));

console.log("mailLinks tests passed");
