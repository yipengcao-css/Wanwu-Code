import { app } from "electron";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_PACK_ID, userSkillPackRoot } from "@wanwu/skills";

function bundledAzureOpsPack(): string | null {
  if (app.isPackaged) {
    const p = join(process.resourcesPath, "skill-packs", DEFAULT_PACK_ID);
    return existsSync(p) ? p : null;
  }
  const dev = join(app.getAppPath(), "resources", "skill-packs", DEFAULT_PACK_ID);
  if (existsSync(dev)) return dev;
  const monorepo = join(app.getAppPath(), "..", "..", "resources", "skill-packs", DEFAULT_PACK_ID);
  return existsSync(monorepo) ? monorepo : null;
}

function readPackRevision(dir: string): string {
  try {
    return readFileSync(join(dir, ".pack-revision"), "utf8").trim();
  } catch {
    return "";
  }
}

function packLooksInstalled(dest: string): boolean {
  return (
    existsSync(join(dest, "AKS", "SKILL.md")) &&
    existsSync(join(dest, "kusto-adx", "SKILL.md")) &&
    existsSync(join(dest, "epass-login-ops", "SKILL.md"))
  );
}

function needsRefresh(src: string, dest: string): boolean {
  if (!packLooksInstalled(dest)) return true;
  if (existsSync(join(dest, "_shared", "kusto-adx", "SKILL.md"))) return true;
  const srcRev = readPackRevision(src);
  const destRev = readPackRevision(dest);
  if (srcRev && srcRev !== destRev) return true;
  return false;
}

/** Install or refresh bundled Azure ops pack into `~/.wanwu/skill-packs/azure-ops`. */
export function ensureUserSkillPackInstalled(): string | null {
  const dest = userSkillPackRoot(homedir(), DEFAULT_PACK_ID);
  const src = bundledAzureOpsPack();
  if (!src) return packLooksInstalled(dest) ? dest : null;

  if (!needsRefresh(src, dest)) return dest;

  try {
    mkdirSync(join(homedir(), ".wanwu", "skill-packs"), { recursive: true });
    if (existsSync(dest)) rmSync(dest, { recursive: true, force: true });
    cpSync(src, dest, {
      recursive: true,
      filter: (p) => {
        const base = p.split(/[/\\]/).pop() ?? "";
        if (base === "__pycache__" || base === ".wanwu" || base === ".agents") return false;
        return true;
      },
    });
    if (!packLooksInstalled(dest)) return null;
    return dest;
  } catch {
    return null;
  }
}

export function bundledPackStats(): { src: string | null; dest: string; ready: boolean } {
  const dest = userSkillPackRoot(homedir(), DEFAULT_PACK_ID);
  const src = bundledAzureOpsPack();
  let ready = packLooksInstalled(dest);
  if (!ready && src) {
    try {
      ready = statSync(src).isDirectory();
    } catch {
      ready = false;
    }
  }
  return { src, dest, ready };
}