import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildEmlDocument,
  MAIL_DRAFT_END,
  MAIL_DRAFT_START,
  mergeAddressList,
  renderMailDraft,
  sanitizeEmailCommentText,
  toolDraftEmail,
} from "./mailTemplates.js";

describe("mailTemplates", () => {
  it("renders Sev A with red business impact box and hourly SLA", () => {
    const d = renderMailDraft(
      {
        template: "sev-a",
        srNumber: "20261211434809",
        caseTitle: "需要查看WAF log日志，并且配置规则",
        to: "customer@example.com",
        customerName: "杨先生",
        issueDefinition: "当前环境的服务api被防火墙拦截\nLocation: China North 3",
        issueScope: "协助您调查WAF日志查看及配置排除规则的问题",
      },
      { engineerName: "SupportEng", defaultCc: "team@example.com" },
    );
    expect(d.subject).toBe("SR_20261211434809_需要查看WAF log日志，并且配置规则");
    expect(d.to).toBe("customer@example.com");
    expect(d.cc).toBe("team@example.com");
    expect(d.html).toContain("尊敬的杨先生先生/女士：");
    expect(d.html).toContain("技术支持工程师SupportEng");
    expect(d.html).toContain("严重级别为A级");
    expect(d.html).toContain("#dc3545");
    expect(d.html).toContain("若1小时内无法联系到您，我们将按照支持策略降级至B级");
    expect(d.html).toContain("当前环境的服务api被防火墙拦截<br>Location: China North 3");
    expect(d.missingFields).toEqual([]);
  });

  it("renders Sev B and Sev C without red impact box and with matching SLA", () => {
    const b = renderMailDraft(
      {
        template: "sev-b",
        srNumber: "20261214435006",
        caseTitle: "备份慢",
        to: "user1@example.com",
        cc: "user1@example.com",
        customerName: "李女士",
        issueDefinition: "备份任务耗时明显变长",
        issueScope: "协助您调查上述备份速度慢的问题",
      },
      { defaultCc: "team@example.com" },
    );
    expect(b.html).not.toContain('class="business-impact"');
    expect(b.html).not.toContain("请您提供当前的商业影响");
    expect(b.html).toContain("至少每个工作日向您报告一次最新进展");
    expect(b.cc).toBe("user1@example.com; team@example.com");

    const c = renderMailDraft({
      template: "sev-c",
      srNumber: "20261214435062",
      caseTitle: "新vault无法加载vm列表",
      to: "user2@example.com",
      customerName: "陈先生",
      issueDefinition: "源vault：pa-prod-rsv",
      issueScope: "协助您调查虚拟机列表加载问题",
    });
    expect(c.html).toContain("至少每三个工作日向您报告一次最新进展");
    expect(c.cc).toBe("");
    expect(c.html).toContain("【请填写工程师姓名】");
  });

  it("renders convert-en escalation email and flags missing msTicketId", () => {
    const d = renderMailDraft({
      template: "convert-en",
      srNumber: "20261214435099",
      caseTitle: "VPN tunnel logs connectivity",
      to: "kane.lin@example.com",
      customerName: "LinKane",
      issueDefinition: "please kindly help assign this ticket to Microsoft support team",
      issueScope: "I will assist you in investigating the VPN tunnel logs connectivity.",
    });
    expect(d.html).toContain("Hello LinKane,");
    expect(d.html).toContain("escalated your problem to the Microsoft Technical Team");
    expect(d.html).toContain("at least once every 3 business days");
    expect(d.html).toContain("[Your Name]");
    expect(d.missingFields).toContain("微软工单号 (msTicketId)");
  });

  it("strips CRLF from EML headers to prevent header injection", () => {
    const eml = buildEmlDocument({
      to: "a@example.com\r\nBcc: evil@example.com",
      cc: "c@example.com\nX-Injected: 1",
      subject: "Hello\r\nBcc: evil2@example.com",
      html: "<p>body</p>",
      text: "body",
    });
    const headerBlock = eml.split("\r\n\r\n")[0] ?? "";
    expect(headerBlock).not.toMatch(/\r\nBcc:/i);
    expect(headerBlock).not.toMatch(/\r\nX-Injected:/i);
  });

  it("builds RFC 5322 draft .eml with X-Unsent: 1 and UTF-8 base64 subject/body", () => {
    const d = renderMailDraft({
      template: "sev-c",
      srNumber: "202612140001",
      caseTitle: "中文主题测试",
      to: "a@b.com",
      customerName: "张三",
      issueDefinition: "问题描述",
      issueScope: "处理范围",
    });
    const eml = buildEmlDocument(d);
    expect(eml).toContain("X-Unsent: 1");
    expect(eml).toContain("MIME-Version: 1.0");
    expect(eml).toContain("Subject: =?utf-8?b?");
    expect(eml).toContain('Content-Type: text/html; charset="utf-8"');
  });

  it("deduplicates Cc addresses case-insensitively", () => {
    expect(mergeAddressList("a@x.com; TEAM@EXAMPLE.COM", "team@example.com")).toBe(
      "a@x.com; TEAM@EXAMPLE.COM",
    );
  });

  it("strips ticket comment boilerplate (本案例有附件注意查看 & OrgId:xxxxx) from email fields", () => {
    expect(
      sanitizeEmailCommentText(
        "本案例有附件注意查看\nOrgId:9a8b7c6d-1234-5678\n客户反馈 VPN 网关连接间歇性超时",
      ),
    ).toBe("客户反馈 VPN 网关连接间歇性超时");

    expect(
      sanitizeEmailCommentText(
        "【本案例有附件，请注意查看】VPN 隧道断开，OrgId：21V-ORG-00123，请协助排查",
      ),
    ).toBe("VPN 隧道断开，请协助排查");

    const draft = renderMailDraft({
      template: "sev-c",
      srNumber: "20261216435329",
      caseTitle: "VPN 隧道断开",
      to: "user@example.com",
      customerName: "王五",
      issueDefinition: "本案例有附件注意查看\nOrgId:abc-12345\n客户 Azure VPN 网关 B2S 隧道在 14:00 后中断",
      issueScope: "协助排查 VPN 网关连接中断原因（OrgId:abc-12345）",
      initialFeedback: "本案例有附件注意查看。已检查网关状态。",
    });
    expect(draft.html).not.toContain("本案例有附件");
    expect(draft.html).not.toContain("OrgId");
    expect(draft.text).not.toContain("本案例有附件");
    expect(draft.text).not.toContain("OrgId");
    expect(draft.html).toContain("客户 Azure VPN 网关 B2S 隧道在 14:00 后中断");
    expect(draft.html).toContain("已检查网关状态。");
    expect(draft.missingFields).toEqual([]);

    // If issueDefinition ONLY had boilerplate, flag it as missing
    const onlyBoilerplate = renderMailDraft({
      template: "sev-c",
      srNumber: "20261216435329",
      to: "user@example.com",
      customerName: "王五",
      issueDefinition: "本案例有附件注意查看\nOrgId:998877",
    });
    expect(onlyBoilerplate.missingFields).toContain("问题定义");
  });

  it("toolDraftEmail persists .eml inside workspace and embeds structured marker", () => {
    const root = mkdtempSync(join(tmpdir(), "wanwu-mail-"));
    try {
      const res = toolDraftEmail(root, {
        template: "sev-b",
        srNumber: "202612149999",
        caseTitle: "测试工单",
        to: "user@example.com",
        customerName: "李四",
        issueDefinition: "测试问题",
        issueScope: "测试范围",
      });
      expect(res.ok).toBe(true);
      expect(res.text).toContain(MAIL_DRAFT_START);
      expect(res.text).toContain(MAIL_DRAFT_END);
      const eml = readFileSync(join(root, ".wanwu/mail-drafts/SR_202612149999_测试工单.eml"), "utf8");
      expect(eml).toContain("X-Unsent: 1");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
