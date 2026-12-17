import assert from "node:assert/strict";
import { matchSlashQuery, parseSlashSubmission } from "./slashCommands.js";

assert.equal(matchSlashQuery("/", 1).length >= 7, true);
assert.deepEqual(
  matchSlashQuery("/co", 3).map((c) => c.name),
  ["compact"],
);
assert.deepEqual(matchSlashQuery("hello /compact", 14), []);

const compact = parseSlashSubmission("/compact");
assert.equal(compact?.cmd.name, "compact");
assert.equal(compact?.arg, "");

const rca = parseSlashSubmission("/rca 5329 VPN 断连");
assert.equal(rca?.cmd.name, "rca");
assert.equal(rca?.arg, "5329 VPN 断连");

assert.equal(parseSlashSubmission("/unknown-cmd"), null);
console.log("slashCommands tests passed");
