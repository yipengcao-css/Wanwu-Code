import assert from "node:assert/strict";
import { rankBrowserCandidates, scoreBrowserCandidate } from "./browserMatch.ts";

// Partial ticket suffix ("5329" -> "20261215435329")
const hits = rankBrowserCandidates("5329", [
  { id: "e1", text: "全部工单", isInteractive: true, inMain: false },
  {
    id: "e2",
    text: "20261215435329",
    rowText: "20261215435329 | 需要查看WAF日志 | Sev A | 杨翮",
    isInteractive: true,
    inMain: true,
  },
  {
    id: "e3",
    text: "20261215435329 | 需要查看WAF日志 | Sev A | 杨翮 | 很长的一整行包裹文本……".repeat(4),
    isInteractive: false,
    inMain: true,
  },
]);
assert.equal(hits[0]?.candidate.id, "e2");
assert.equal(hits[0]?.reason, "suffix");

// Separator-insensitive match ("SR20261215435329" -> "SR_20261215435329")
const sepHit = scoreBrowserCandidate("SR20261215435329", {
  id: "e4",
  text: "SR_20261215435329",
  isInteractive: true,
  inMain: true,
});
assert.ok(sepHit.score >= 100);

// Multi-token fuzzy row match ("沃尔沃 WAF")
const multi = rankBrowserCandidates("沃尔沃 WAF", [
  {
    id: "r1",
    text: "20261214435006",
    rowText: "20261214435006 | 备份慢 | 康兰",
    isInteractive: true,
    inMain: true,
  },
  {
    id: "r2",
    text: "20261215435329",
    rowText: "20261215435329 | 沃尔沃 需要查看WAF log | Sev A",
    isInteractive: true,
    inMain: true,
  },
]);
assert.equal(multi.length, 1);
assert.equal(multi[0]?.candidate.id, "r2");

console.log("browserMatch tests passed");
