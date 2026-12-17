import assert from "node:assert/strict";
import {
  classifyPopupRequest,
  isDirectAttachmentContentType,
  isSafePopupNavigationUrl,
  resolveHtmlPopupAction,
  rewriteContentDispositionForAttachment,
  shouldAdoptHtmlPopupIntoMainWebview,
} from "./browserPopupPolicy.ts";

// 1. Popup request classification
assert.deepEqual(classifyPopupRequest({ url: "" }), {
  kind: "allow-hidden-popup",
  isBlankInitial: true,
  reason: "blank-opener-redirect",
});
assert.deepEqual(classifyPopupRequest({ url: "about:blank" }), {
  kind: "allow-hidden-popup",
  isBlankInitial: true,
  reason: "blank-opener-redirect",
});
assert.deepEqual(
  classifyPopupRequest({ url: "https://portal.corp.internal/toolkit/download?id=123", disposition: "foreground-tab" }),
  {
    kind: "allow-hidden-popup",
    isBlankInitial: false,
    reason: "http-popup-or-redirect",
  },
);
assert.equal(classifyPopupRequest({ url: "blob:https://portal.corp.internal/uuid-1" }).kind, "direct-download");
assert.equal(classifyPopupRequest({ url: "data:image/png;base64,iVBORw0KGgo=" }).kind, "direct-download");
assert.equal(classifyPopupRequest({ url: "data:text/html,<h1>Preview</h1>" }).kind, "allow-hidden-popup");
assert.equal(classifyPopupRequest({ url: "mailto:support@example.com" }).kind, "open-external");
assert.equal(classifyPopupRequest({ url: "http://169.254.169.254/latest/meta-data" }).kind, "deny");
assert.equal(classifyPopupRequest({ url: "file:///C:/Windows/win.ini" }).kind, "deny");
assert.equal(classifyPopupRequest({ url: "javascript:alert(1)" }).kind, "deny");

// 2. Safe popup redirect/navigation guard
assert.equal(isSafePopupNavigationUrl("https://xxx.blob.core.chinacloudapi.cn/files/a.png?sv=1"), true);
assert.equal(isSafePopupNavigationUrl("about:blank"), true);
assert.equal(isSafePopupNavigationUrl("blob:https://portal.example.com/123"), true);
assert.equal(isSafePopupNavigationUrl("http://169.254.169.254/latest/meta-data"), false);
assert.equal(isSafePopupNavigationUrl("file:///etc/passwd"), false);

// 3. Direct inline attachment detection (redirect without Content-Disposition: attachment)
assert.equal(isDirectAttachmentContentType("image/png", "https://blob.core.chinacloudapi.cn/x?sig=abc"), true);
assert.equal(isDirectAttachmentContentType("image/jpeg; charset=binary"), true);
assert.equal(isDirectAttachmentContentType("application/pdf"), true);
assert.equal(isDirectAttachmentContentType("text/plain; charset=utf-8"), true);
assert.equal(isDirectAttachmentContentType("application/json"), true);
assert.equal(isDirectAttachmentContentType("application/octet-stream"), true);
assert.equal(isDirectAttachmentContentType("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"), true);
assert.equal(isDirectAttachmentContentType("", "https://storage.example.com/dump/error.log?token=1"), true);
assert.equal(isDirectAttachmentContentType("", "https://storage.example.com/dump/capture.har"), true);
assert.equal(isDirectAttachmentContentType("text/html; charset=utf-8", "https://portal.example.com/error.png"), false);
assert.equal(isDirectAttachmentContentType("text/html", "https://portal.example.com/case/20261215435329"), false);

// 4. Adopt same-origin ticket HTML into main webview vs keep popup window visible
assert.equal(
  shouldAdoptHtmlPopupIntoMainWebview(
    "https://portal.corp.com/cases",
    { disposition: "foreground-tab" },
    "https://portal.corp.com/case/20261215435329",
  ),
  true,
);
assert.equal(
  shouldAdoptHtmlPopupIntoMainWebview(
    "https://portal.corp.com/case/20261215435329",
    { disposition: "foreground-tab" },
    "https://portal.corp.com/toolkit/attachment-preview?id=9",
  ),
  false,
);
assert.equal(
  shouldAdoptHtmlPopupIntoMainWebview(
    "https://portal.corp.com/case/20261215435329",
    { disposition: "foreground-tab" },
    "https://sharepoint.other.com/sites/cases/doc.aspx",
  ),
  false,
);
assert.equal(
  shouldAdoptHtmlPopupIntoMainWebview(
    "https://portal.corp.com/case/20261215435329",
    { disposition: "foreground-tab" },
    "https://login.partner.microsoftonline.cn/oauth2/authorize",
  ),
  false,
);
assert.equal(
  shouldAdoptHtmlPopupIntoMainWebview(
    "https://portal.corp.com/case/20261215435329",
    { hasPostBody: true, disposition: "foreground-tab" },
    "https://portal.corp.com/case/export",
  ),
  false,
);
assert.equal(
  shouldAdoptHtmlPopupIntoMainWebview(
    "https://portal.corp.com/case/20261215435329",
    { isBlankInitial: true },
    "https://portal.corp.com/case/20261215435329",
  ),
  false,
);
assert.equal(
  shouldAdoptHtmlPopupIntoMainWebview(
    "https://portal.corp.com/case/20261215435329",
    { features: "width=800,height=600" },
    "https://portal.corp.com/case/20261215435329",
  ),
  false,
);

// 5. Content-Disposition rewrite for first-pass attachment capture
assert.equal(rewriteContentDispositionForAttachment(undefined), "attachment");
assert.equal(rewriteContentDispositionForAttachment(""), "attachment");
assert.equal(rewriteContentDispositionForAttachment("inline"), "attachment");
assert.equal(
  rewriteContentDispositionForAttachment('inline; filename="error.png"'),
  'attachment; filename="error.png"',
);
assert.equal(
  rewriteContentDispositionForAttachment("INLINE; filename*=UTF-8''%E6%88%AA%E5%9B%BE.pdf"),
  "attachment; filename*=UTF-8''%E6%88%AA%E5%9B%BE.pdf",
);
assert.equal(
  rewriteContentDispositionForAttachment('attachment; filename="logs.zip"'),
  'attachment; filename="logs.zip"',
);

// 6. Multi-tab HTML popup routing
assert.deepEqual(
  resolveHtmlPopupAction({ disposition: "foreground-tab" }, "https://portal.corp.com/case/20261215435329"),
  { kind: "open-tab", activate: true },
);
assert.deepEqual(
  resolveHtmlPopupAction({ disposition: "background-tab" }, "https://docs.microsoft.com/azure/vpn"),
  { kind: "open-tab", activate: false },
);
assert.deepEqual(
  resolveHtmlPopupAction({ disposition: "foreground-tab" }, "https://login.partner.microsoftonline.cn/oauth2/authorize"),
  { kind: "show-popup" },
);
assert.deepEqual(
  resolveHtmlPopupAction({ hasPostBody: true, disposition: "foreground-tab" }, "https://portal.corp.com/export"),
  { kind: "show-popup" },
);
assert.deepEqual(
  resolveHtmlPopupAction({ isBlankInitial: true }, "https://portal.corp.com/preview"),
  { kind: "show-popup" },
);
assert.deepEqual(
  resolveHtmlPopupAction({ features: "width=640,height=480" }, "https://portal.corp.com/dialog"),
  { kind: "show-popup" },
);

console.log("browserPopupPolicy tests passed");
