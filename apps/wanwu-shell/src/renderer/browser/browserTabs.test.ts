import assert from "node:assert/strict";
import {
  MAX_BROWSER_TABS,
  activateBrowserTab,
  closeBrowserTab,
  createInitialTabsState,
  displayBrowserTabTitle,
  matchBrowserTab,
  normalizeBrowserInputUrl,
  openBrowserTab,
  serializeTabsState,
  updateBrowserTab,
} from "./browserTabs.ts";

// 1. Legacy single-URL migration and persistence roundtrip
const legacy = createInitialTabsState(null, "https://portal.corp.com/cases");
assert.equal(legacy.tabs.length, 1);
assert.equal(legacy.tabs[0]!.url, "https://portal.corp.com/cases");
assert.equal(legacy.activeId, legacy.tabs[0]!.id);
assert.equal(displayBrowserTabTitle(legacy.tabs[0]!), "portal.corp.com");

const emptyInit = createInitialTabsState(null, null);
assert.equal(emptyInit.tabs.length, 1);
assert.equal(emptyInit.tabs[0]!.url, "");
assert.equal(displayBrowserTabTitle(emptyInit.tabs[0]!), "新标签页");

// 2. Opening tabs (foreground, background, reuse blank)
const reuseRes = openBrowserTab(emptyInit, {
  url: "portal.corp.com/home",
  reuseBlankActive: true,
});
assert.equal(reuseRes.reused, true);
assert.equal(reuseRes.state.tabs.length, 1);
assert.equal(reuseRes.state.tabs[0]!.url, "https://portal.corp.com/home");

const fg = openBrowserTab(reuseRes.state, {
  url: "https://portal.corp.com/case/20261215435329",
  title: "SR 20261215435329",
  activate: true,
});
assert.equal(fg.state.tabs.length, 2);
assert.equal(fg.state.activeId, fg.openedTabId);

const bg = openBrowserTab(fg.state, {
  url: "https://docs.example.com/vpn",
  title: "VPN Guide",
  activate: false,
});
assert.equal(bg.state.tabs.length, 3);
assert.equal(bg.state.activeId, fg.openedTabId);

// 3. Persistence roundtrip preserves active index & URLs
const serialized = serializeTabsState(bg.state);
const restored = createInitialTabsState(serialized, null);
assert.equal(restored.tabs.length, 3);
assert.equal(restored.tabs[1]!.url, "https://portal.corp.com/case/20261215435329");
assert.equal(restored.activeId, restored.tabs[1]!.id);

// 4. Updating & activating & closing tabs
const updated = updateBrowserTab(bg.state, bg.state.tabs[0]!.id, { title: "Case List", canBack: true });
assert.equal(updated.tabs[0]!.title, "Case List");
assert.equal(updated.tabs[0]!.canBack, true);

const switched = activateBrowserTab(updated, updated.tabs[2]!.id);
assert.equal(switched.activeId, updated.tabs[2]!.id);

// Closing active rightmost tab focuses its left neighbor
const afterCloseRight = closeBrowserTab(switched, switched.tabs[2]!.id);
assert.equal(afterCloseRight.tabs.length, 2);
assert.equal(afterCloseRight.activeId, afterCloseRight.tabs[1]!.id);

// Closing last remaining tab creates a clean blank tab
const oneTab = closeBrowserTab(afterCloseRight, afterCloseRight.tabs[0]!.id);
assert.equal(oneTab.tabs.length, 1);
const resetBlank = closeBrowserTab(oneTab, oneTab.tabs[0]!.id);
assert.equal(resetBlank.tabs.length, 1);
assert.equal(resetBlank.tabs[0]!.url, "");

// 5. Tab fuzzy matching (by 1-based index, ticket suffix, title, URL)
assert.equal(matchBrowserTab(updated.tabs, "2")?.url, "https://portal.corp.com/case/20261215435329");
assert.equal(matchBrowserTab(updated.tabs, "#1")?.title, "Case List");
assert.equal(matchBrowserTab(updated.tabs, "5329")?.url, "https://portal.corp.com/case/20261215435329");
assert.equal(matchBrowserTab(updated.tabs, "vpn")?.title, "VPN Guide");
assert.equal(normalizeBrowserInputUrl("intranet.corp/cases"), "https://intranet.corp/cases");

// 6. Max tabs cap respected
let capped = createInitialTabsState(null, "https://a.test/0");
for (let i = 1; i <= MAX_BROWSER_TABS + 3; i += 1) {
  capped = openBrowserTab(capped, { url: `https://a.test/${i}` }).state;
}
assert.equal(capped.tabs.length, MAX_BROWSER_TABS);

console.log("browserTabs tests passed");
