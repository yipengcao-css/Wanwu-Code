import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  createDesktopProject,
  createDesktopWorkspace,
  extractTicketNumber,
  extractUnambiguousTicketNumber,
  formatTicketWorkspaceName,
  normalizeTicketNumber,
  promoteAutoDesktopWorkspace,
  resolveTicketForNewWorkspace,
  slugTaskName,
  uniqueProjectDir,
} from "./desktopWorkspace.ts";

assert.equal(slugTaskName("[MODE=agent] 修登录页 bug"), "修登录页-bug");
assert.equal(slugTaskName("fix: a/b:c"), "fix-abc");
assert.equal(slugTaskName("打开浏览器。"), "打开浏览器");
assert.equal(slugTaskName("fix bug..."), "fix-bug");
assert.equal(slugTaskName("   "), "task");

// Ticket extraction & normalization
assert.equal(normalizeTicketNumber("20261215435329"), "20261215435329");
assert.equal(normalizeTicketNumber("SR#20261215435329"), "20261215435329");
assert.equal(normalizeTicketNumber("SR_20261215435329"), "20261215435329");
assert.equal(normalizeTicketNumber("5329"), null); // partial suffix should NOT become folder name prematurely
assert.equal(formatTicketWorkspaceName("20261215435329"), "SR#20261215435329");
assert.equal(extractTicketNumber("帮我查一下工单 20261215435329"), "20261215435329");
assert.equal(extractTicketNumber("SR_20261214435062_新vault无法加载"), "20261214435062");
assert.equal(extractTicketNumber("案例编号：20261211434809"), "20261211434809");
assert.equal(extractTicketNumber("帮我查一下 5329 这个工单"), null);
assert.equal(extractTicketNumber("OrgId: 9988776655 电话 010-12345678"), null);

// Unambiguous page extraction skips multi-ticket list tables
assert.equal(
  extractUnambiguousTicketNumber("列表：20261215435301 | 20261215435329"),
  null,
);
assert.equal(
  extractUnambiguousTicketNumber("工单详情 案例编号: 20261215435329\n主题：WAF日志排查"),
  "20261215435329",
);

const taken = new Set([join("/desk", "Wanwu-login"), join("/desk", "Wanwu-login-2")]);
assert.equal(
  uniqueProjectDir("/desk", "login", (p) => taken.has(p)),
  join("/desk", "Wanwu-login-3"),
);

// Normal non-ticket tasks still create Wanwu-<slug>
const desktop = mkdtempSync(join(tmpdir(), "wanwu-desk-"));
const first = createDesktopProject(desktop, "做个待办应用");
assert.ok(existsSync(join(first, "README.md")));
assert.match(readFileSync(join(first, "README.md"), "utf8"), /桌面自动创建/);
const second = createDesktopProject(desktop, "做个待办应用");
assert.notEqual(first, second);
assert.equal(readdirSync(desktop).length, 2);

// Full ticket number in prompt immediately creates SR#<ticket> and reuses on second call
const ticketWs = createDesktopWorkspace(desktop, "帮我查一下 20261215435329 的附件");
assert.equal(ticketWs.isTicketWorkspace, true);
assert.equal(ticketWs.ticketNumber, "20261215435329");
assert.equal(basename(ticketWs.dir), "SR#20261215435329");
assert.match(readFileSync(join(ticketWs.dir, "README.md"), "utf8"), /^# SR#20261215435329/m);
const reused = createDesktopWorkspace(desktop, "继续处理 SR#20261215435329");
assert.equal(reused.dir, ticketWs.dir);

// Temporary auto-workspace promotes cleanly to SR#<ticket> and updates session metadata
const promoDesk = mkdtempSync(join(tmpdir(), "wanwu-promo-"));
const tempWs = createDesktopWorkspace(promoDesk, "查一下 5329 这个工单");
assert.equal(tempWs.isTicketWorkspace, false);
mkdirSync(join(tempWs.dir, ".wanwu", "sessions"), { recursive: true });
writeFileSync(
  join(tempWs.dir, ".wanwu", "sessions", "s1.json"),
  JSON.stringify({ id: "s1", workspaceRoot: tempWs.dir, history: [] }),
  "utf8",
);
const promoted = await promoteAutoDesktopWorkspace(tempWs.dir, "20261215435329");
assert.ok(promoted);
assert.equal(promoted.renamed, true);
assert.equal(basename(promoted.root), "SR#20261215435329");
assert.equal(existsSync(tempWs.dir), false);
assert.match(readFileSync(join(promoted.root, "README.md"), "utf8"), /^# SR#20261215435329/m);
const updatedSess = JSON.parse(readFileSync(join(promoted.root, ".wanwu", "sessions", "s1.json"), "utf8")) as {
  workspaceRoot: string;
};
assert.equal(updatedSess.workspaceRoot, promoted.root);

// Promoting when SR#<ticket> already exists merges files without clobbering existing README
const tempWs2 = createDesktopWorkspace(promoDesk, "再次查 5329");
mkdirSync(join(tempWs2.dir, ".wanwu", "mail-drafts"), { recursive: true });
writeFileSync(join(tempWs2.dir, ".wanwu", "mail-drafts", "draft.eml"), "X-Unsent: 1", "utf8");
const merged = await promoteAutoDesktopWorkspace(tempWs2.dir, "20261215435329");
assert.ok(merged);
assert.equal(merged.root, promoted.root);
assert.equal(existsSync(join(promoted.root, ".wanwu", "mail-drafts", "draft.eml")), true);

// New-session ticket resolution avoids bouncing back to the previous SR# workspace or stale browser tab
assert.equal(
  resolveTicketForNewWorkspace("帮我查一下 20261217436001", "20261215435329", "C:/Users/me/Desktop/SR#20261215435329"),
  "20261217436001",
);
assert.equal(
  resolveTicketForNewWorkspace("读取当前浏览器页面内容", "20261217436001", "C:/Users/me/Desktop/SR#20261215435329"),
  "20261217436001",
);
assert.equal(
  resolveTicketForNewWorkspace("帮我查一下工单 6001", "20261215435329", "C:/Users/me/Desktop/SR#20261215435329"),
  null,
);
assert.equal(
  resolveTicketForNewWorkspace("写一个日志分析脚本", "20261215435329", "C:/Users/me/Desktop/SR#20261215435329"),
  null,
);
assert.equal(
  resolveTicketForNewWorkspace("帮我查一下 6001", "20261215435329", null),
  null,
);
assert.equal(
  resolveTicketForNewWorkspace("帮我查一下 5329 的报错", "20261215435329", null),
  "20261215435329",
);

console.log("desktopWorkspace tests passed");
