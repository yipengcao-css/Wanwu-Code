import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildWanwuHookCommand, syncEpassRuntime, wireDefaultEpassHooks } from "./epassInstall.ts";

const root = mkdtempSync(join(tmpdir(), "wanwu-epass-sync-"));
const src = join(root, "src");
const dest = join(root, "dest");

mkdirSync(join(src, "epass"), { recursive: true });
mkdirSync(join(src, "agent"), { recursive: true });
writeFileSync(join(src, "Start.py"), "print('v1')\n", "utf8");
writeFileSync(join(src, "Start.pyw"), "print('ui')\n", "utf8");
writeFileSync(join(src, ".epass-revision"), "1", "utf8");
writeFileSync(join(src, "epass", "login_flow.py"), "# v1\n", "utf8");
writeFileSync(join(src, "agent", "SKILL.md"), "# skill\n", "utf8");

// Pre-existing user config.json & logs must NEVER be clobbered by sync
mkdirSync(join(dest, "logs"), { recursive: true });
const existingCfg = {
  account: "demo-user",
  certs: [{ match: "Demo Cert", pin: "ENCRYPTED_DPAPI_BLOB" }],
  settings: { domain: "@cme.gbl", on_fallback_cmd: "", on_fail_cmd: "" },
};
writeFileSync(join(dest, "config.json"), JSON.stringify(existingCfg, null, 2), "utf8");
writeFileSync(join(dest, "logs", "state.json"), JSON.stringify({ pin_block_until: 999 }), "utf8");

assert.equal(syncEpassRuntime(src, dest), true);
assert.equal(existsSync(join(dest, "Start.py")), true);
assert.equal(existsSync(join(dest, "wanwu_hook_bridge.py")), true);

// Existing user config & logs preserved untouched
const afterSyncCfg = JSON.parse(readFileSync(join(dest, "config.json"), "utf8")) as typeof existingCfg;
assert.equal(afterSyncCfg.account, "demo-user");
assert.equal(afterSyncCfg.certs[0]?.pin, "ENCRYPTED_DPAPI_BLOB");
assert.equal(JSON.parse(readFileSync(join(dest, "logs", "state.json"), "utf8")).pin_block_until, 999);

// Wiring default hooks fills empty on_fallback_cmd/on_fail_cmd WITHOUT touching account/certs/pin
assert.equal(wireDefaultEpassHooks(dest), true);
const afterHookCfg = JSON.parse(readFileSync(join(dest, "config.json"), "utf8")) as {
  account: string;
  certs: Array<{ match: string; pin: string }>;
  settings: { on_fallback_cmd: string; on_fail_cmd: string };
};
assert.equal(afterHookCfg.account, "demo-user");
assert.equal(afterHookCfg.certs[0]?.pin, "ENCRYPTED_DPAPI_BLOB");
assert.equal(afterHookCfg.settings.on_fallback_cmd, buildWanwuHookCommand(dest));
assert.equal(afterHookCfg.settings.on_fail_cmd, buildWanwuHookCommand(dest));

// Second wire call is a no-op (never overwrites existing hooks)
assert.equal(wireDefaultEpassHooks(dest), false);

// Revision bump updates Start.py without touching config.json
writeFileSync(join(src, "Start.py"), "print('v2')\n", "utf8");
writeFileSync(join(src, ".epass-revision"), "2", "utf8");
assert.equal(syncEpassRuntime(src, dest), true);
assert.equal(readFileSync(join(dest, "Start.py"), "utf8"), "print('v2')\n");
assert.equal(JSON.parse(readFileSync(join(dest, "config.json"), "utf8")).certs[0].pin, "ENCRYPTED_DPAPI_BLOB");

console.log("epassInstall tests passed");
