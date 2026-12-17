import { execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type ScmFile = {
  path: string;
  code: string;
  staged: boolean;
};

const GIT_SAFE_PREFIX = ["-c", "core.quotepath=false", "-c", "safe.directory=*"];

function runGit(
  cwd: string,
  args: string[],
  timeout = 8000,
  env?: NodeJS.ProcessEnv,
): { ok: boolean; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync("git", [...GIT_SAFE_PREFIX, ...args], {
      cwd,
      encoding: "utf8",
      timeout,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: env ? { ...process.env, ...env } : undefined,
    });
    return { ok: true, stdout, stderr: "" };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: e.stdout ?? "",
      stderr: (e.stderr || e.message || "git failed").toString(),
    };
  }
}

async function runGitAsync(
  cwd: string,
  args: string[],
  timeout = 8000,
  env?: NodeJS.ProcessEnv,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync("git", [...GIT_SAFE_PREFIX, ...args], {
      cwd,
      encoding: "utf8",
      timeout,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      env: env ? { ...process.env, ...env } : undefined,
    });
    return { ok: true, stdout: stdout ?? "", stderr: stderr ?? "" };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: e.stdout ?? "",
      stderr: (e.stderr || e.message || "git failed").toString(),
    };
  }
}

export function safeRepoPath(rel: string): string | null {
  const norm = rel.replace(/\\/g, "/").replace(/^\.\//, "").trim();
  if (!norm || norm.startsWith("/") || /^[A-Za-z]:/.test(norm)) return null;
  if (norm.split("/").includes("..")) return null;
  return norm;
}

export function gitIsRepo(cwd: string): boolean {
  if (!cwd) return false;
  const r = runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
  return r.ok && r.stdout.trim() === "true";
}

export function gitScmStatus(cwd: string): { repo: boolean; files: ScmFile[] } {
  if (!gitIsRepo(cwd)) return { repo: false, files: [] };
  const r = runGit(cwd, ["status", "--porcelain=v1"]);
  if (!r.ok && !r.stdout) return { repo: true, files: [] };
  const files: ScmFile[] = [];
  for (const line of r.stdout.split(/\r?\n/)) {
    if (line.length < 4) continue;
    const raw = line.slice(0, 2);
    const rest = line.slice(3);
    const file = rest.includes(" -> ") ? rest.slice(rest.lastIndexOf(" -> ") + 4) : rest;
    const rel = safeRepoPath(file.trim());
    if (!rel) continue;
    const letter = (raw[1] !== " " && raw[1] !== "?" ? raw[1] : raw[0]) ?? "?";
    files.push({
      path: rel,
      code: letter === "?" ? "?" : letter,
      staged: raw[0] !== " " && raw[0] !== "?",
    });
  }
  return { repo: true, files };
}

function untrackedDiff(cwd: string, rel: string): string {
  const abs = path.join(cwd, ...rel.split("/"));
  if (!existsSync(abs)) return "";
  let text: string;
  try {
    text = readFileSync(abs, "utf8");
  } catch {
    return "";
  }
  if (text.includes("\0")) return "（二进制文件，没有文本差异）";
  const lines = text.split(/\r?\n/);
  const shown = lines.slice(0, 200);
  const more = lines.length > 200 ? "\n…（只显示前 200 行）" : "";
  return `--- 新文件 ---\n${shown.map((line) => `+${line}`).join("\n")}${more}`;
}

export function gitDiff(cwd: string, rel: string): string {
  const safe = safeRepoPath(rel);
  if (!safe || !gitIsRepo(cwd)) return "";
  const unstaged = runGit(cwd, ["diff", "--no-color", "--", safe]);
  const staged = runGit(cwd, ["diff", "--cached", "--no-color", "--", safe]);
  const parts = [
    staged.stdout && `--- 已暂存 ---\n${staged.stdout}`,
    unstaged.stdout && `--- 未暂存 ---\n${unstaged.stdout}`,
  ].filter(Boolean);
  if (parts.length) return parts.join("\n");
  const status = runGit(cwd, ["status", "--porcelain=v1", "--", safe]);
  const line = status.stdout.split(/\r?\n/).find((row) => row.trim());
  if (!line?.startsWith("??")) return "";
  return untrackedDiff(cwd, safe);
}

export function gitStage(cwd: string, rels: string[], staged: boolean): { ok: boolean; text: string } {
  const paths = rels.map(safeRepoPath).filter((p): p is string => Boolean(p));
  if (!paths.length) return { ok: false, text: "没有可暂存的路径" };
  if (!gitIsRepo(cwd)) return { ok: false, text: "当前文件夹不是 Git 仓库" };
  const args = staged ? ["add", "--", ...paths] : ["restore", "--staged", "--", ...paths];
  const r = runGit(cwd, args);
  return { ok: r.ok, text: r.ok ? (staged ? "已暂存" : "已取消暂存") : r.stderr.slice(0, 400) };
}

export function gitBranch(cwd: string): string {
  if (!gitIsRepo(cwd)) return "";
  const r = runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  return r.ok ? r.stdout.trim() : "";
}

export type GitLogEntry = { hash: string; subject: string };

export function gitFileLog(cwd: string, rel: string, limit = 5): GitLogEntry[] {
  const safe = safeRepoPath(rel);
  if (!safe || !gitIsRepo(cwd)) return [];
  const n = Math.min(20, Math.max(1, Math.floor(limit)));
  const r = runGit(cwd, ["log", "-n", String(n), "--pretty=format:%h%x09%s", "--", safe]);
  if (!r.stdout.trim()) return [];
  return r.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const tab = line.indexOf("\t");
      if (tab < 0) return { hash: line.slice(0, 12), subject: line };
      return { hash: line.slice(0, tab), subject: line.slice(tab + 1) };
    });
}

export function gitBlameLine(cwd: string, rel: string, line: number): { text: string } {
  const safe = safeRepoPath(rel);
  const n = Math.floor(line);
  if (!safe || n < 1 || !gitIsRepo(cwd)) return { text: "" };
  const r = runGit(cwd, ["blame", "-L", `${n},${n}`, "--porcelain", "--", safe]);
  return parseBlamePorcelain(r);
}

export async function gitBlameLineAsync(cwd: string, rel: string, line: number): Promise<{ text: string }> {
  const safe = safeRepoPath(rel);
  const n = Math.floor(line);
  if (!safe || n < 1) return { text: "" };
  const check = await runGitAsync(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (!check.ok || check.stdout.trim() !== "true") return { text: "" };
  const r = await runGitAsync(cwd, ["blame", "-L", `${n},${n}`, "--porcelain", "--", safe]);
  return parseBlamePorcelain(r);
}

function parseBlamePorcelain(r: { ok: boolean; stdout: string }): { text: string } {
  if (!r.ok || !r.stdout.trim()) return { text: "这一行还没有提交记录" };
  const first = r.stdout.split(/\r?\n/)[0] ?? "";
  const full = first.split(" ")[0] ?? "";
  if (!full || /^0+$/.test(full)) return { text: "这一行还没有提交记录" };
  let author = "";
  let summary = "";
  for (const row of r.stdout.split(/\r?\n/)) {
    if (row.startsWith("author ")) author = row.slice("author ".length).trim();
    else if (row.startsWith("summary ")) summary = row.slice("summary ".length).trim();
  }
  const short = full.slice(0, 7);
  const parts = [short, author, summary].filter(Boolean);
  return { text: parts.join(" · ") };
}

export function gitFileSides(
  cwd: string,
  rel: string,
): { original: string; modified: string; untracked: boolean } {
  const safe = safeRepoPath(rel);
  if (!safe || !gitIsRepo(cwd)) return { original: "", modified: "", untracked: false };
  const status = runGit(cwd, ["status", "--porcelain=v1", "--", safe]);
  const line = status.stdout.split(/\r?\n/).find((row) => row.trim()) ?? "";
  const untracked = line.startsWith("??");
  let original = "";
  if (!untracked) {
    const shown = runGit(cwd, ["show", `HEAD:${safe}`]);
    if (shown.ok) original = shown.stdout;
  }
  let modified = "";
  const abs = path.join(cwd, ...safe.split("/"));
  if (existsSync(abs)) {
    try {
      const text = readFileSync(abs, "utf8");
      modified = text.includes("\0") ? "" : text;
    } catch {
      modified = "";
    }
  }
  return { original, modified, untracked };
}

export function gitDiscard(cwd: string, rel: string): { ok: boolean; text: string } {
  const safe = safeRepoPath(rel);
  if (!safe || !gitIsRepo(cwd)) return { ok: false, text: "当前文件夹不是 Git 仓库" };
  const status = runGit(cwd, ["status", "--porcelain=v1", "--", safe]);
  const line = status.stdout.split(/\r?\n/).find((row) => row.trim()) ?? "";
  if (!line) return { ok: false, text: "这个文件没有可放弃的更改" };
  const abs = path.join(cwd, ...safe.split("/"));
  if (line.startsWith("??")) {
    if (!existsSync(abs)) return { ok: true, text: "已放弃" };
    try {
      if (statSync(abs).isDirectory()) return { ok: false, text: "这是文件夹，请到文件树里处理" };
      unlinkSync(abs);
    } catch {
      return { ok: false, text: "放弃失败" };
    }
    return { ok: true, text: "已删除未跟踪的文件" };
  }
  const restored = runGit(cwd, ["restore", "--source=HEAD", "--staged", "--worktree", "--", safe]);
  if (restored.ok) return { ok: true, text: "已放弃更改" };
  const unstage = runGit(cwd, ["restore", "--staged", "--", safe]);
  if (!unstage.ok) return { ok: false, text: (restored.stderr || "放弃失败").slice(0, 400) };
  if (existsSync(abs)) {
    try {
      if (!statSync(abs).isDirectory()) unlinkSync(abs);
    } catch {
      return { ok: false, text: "已取消暂存，但文件还在" };
    }
  }
  return { ok: true, text: "已放弃新增的文件" };
}

export function gitStageAll(cwd: string): { ok: boolean; text: string } {
  if (!gitIsRepo(cwd)) return { ok: false, text: "当前文件夹不是 Git 仓库" };
  if (!gitScmStatus(cwd).files.length) return { ok: false, text: "没有可暂存的更改" };
  const r = runGit(cwd, ["add", "-A", "--", "."]);
  return { ok: r.ok, text: r.ok ? "已全部暂存" : r.stderr.slice(0, 400) };
}

export function gitDiscardAll(cwd: string): { ok: boolean; text: string } {
  if (!gitIsRepo(cwd)) return { ok: false, text: "当前文件夹不是 Git 仓库" };
  if (!gitScmStatus(cwd).files.length) return { ok: false, text: "没有可放弃的更改" };
  runGit(cwd, ["restore", "--source=HEAD", "--staged", "--worktree", "--", "."]);
  runGit(cwd, ["restore", "--staged", "--", "."]);
  let skippedDir = false;
  for (const file of gitScmStatus(cwd).files) {
    if (file.code !== "?" && file.code !== "A") continue;
    const safe = safeRepoPath(file.path);
    if (!safe) continue;
    const abs = path.join(cwd, ...safe.split("/"));
    if (!existsSync(abs)) continue;
    try {
      if (statSync(abs).isDirectory()) {
        skippedDir = true;
        continue;
      }
      unlinkSync(abs);
    } catch {
      return { ok: false, text: "有文件没有放弃" };
    }
  }
  const remain = gitScmStatus(cwd).files.filter((file) => file.code !== "?");
  if (remain.length) return { ok: false, text: "还有更改没有放弃" };
  return { ok: true, text: skippedDir ? "已放弃更改。文件夹请到文件树里处理。" : "已放弃全部更改" };
}

const networkGitEnv: NodeJS.ProcessEnv = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_ASKPASS: "echo",
  SSH_ASKPASS: "echo",
};

export function gitPush(cwd: string): { ok: boolean; text: string } {
  if (!gitIsRepo(cwd)) return { ok: false, text: "当前文件夹不是 Git 仓库" };
  const r = runGit(cwd, ["push"], 20000, networkGitEnv);
  const text = (r.stderr || r.stdout).trim().slice(0, 500);
  return { ok: r.ok, text: text || (r.ok ? "已推送" : "推送失败") };
}

export async function gitPushAsync(cwd: string): Promise<{ ok: boolean; text: string }> {
  const check = await runGitAsync(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (!check.ok || check.stdout.trim() !== "true") return { ok: false, text: "当前文件夹不是 Git 仓库" };
  const r = await runGitAsync(cwd, ["push"], 20000, networkGitEnv);
  const text = (r.stderr || r.stdout).trim().slice(0, 500);
  return { ok: r.ok, text: text || (r.ok ? "已推送" : "推送失败") };
}

export function gitPull(cwd: string): { ok: boolean; text: string } {
  if (!gitIsRepo(cwd)) return { ok: false, text: "当前文件夹不是 Git 仓库" };
  const r = runGit(cwd, ["pull", "--no-edit"], 20000, networkGitEnv);
  const text = (r.stderr || r.stdout).trim().slice(0, 500);
  return { ok: r.ok, text: text || (r.ok ? "已拉取" : "拉取失败") };
}

export async function gitPullAsync(cwd: string): Promise<{ ok: boolean; text: string }> {
  const check = await runGitAsync(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (!check.ok || check.stdout.trim() !== "true") return { ok: false, text: "当前文件夹不是 Git 仓库" };
  const r = await runGitAsync(cwd, ["pull", "--no-edit"], 20000, networkGitEnv);
  const text = (r.stderr || r.stdout).trim().slice(0, 500);
  return { ok: r.ok, text: text || (r.ok ? "已拉取" : "拉取失败") };
}

export type GitHunk = { index: number; header: string; preview: string };

function splitDiffHunks(diff: string): { preamble: string; bodies: string[] } {
  const lines = diff.split("\n");
  const start = lines.findIndex((line) => line.startsWith("@@"));
  if (start < 0) return { preamble: diff, bodies: [] };
  const preamble = `${lines.slice(0, start).join("\n")}\n`;
  const bodies: string[] = [];
  let current: string[] = [];
  for (const line of lines.slice(start)) {
    if (line.startsWith("@@") && current.length) {
      bodies.push(`${current.join("\n")}\n`);
      current = [line];
    } else {
      current.push(line);
    }
  }
  if (current.length) bodies.push(`${current.join("\n")}\n`);
  return { preamble, bodies };
}

function hunkPreview(body: string): { header: string; preview: string } {
  const rows = body.split("\n");
  const header = rows[0]?.trim() || "改动";
  const changed = rows.find((row) => (row.startsWith("+") || row.startsWith("-")) && !row.startsWith("+++") && !row.startsWith("---"));
  const preview = (changed ?? header).slice(0, 80);
  return { header, preview };
}

export function gitUnstagedHunks(cwd: string, rel: string): { hunks: GitHunk[]; note: string } {
  const safe = safeRepoPath(rel);
  if (!safe || !gitIsRepo(cwd)) return { hunks: [], note: "" };
  const status = runGit(cwd, ["status", "--porcelain=v1", "--", safe]);
  const line = status.stdout.split(/\r?\n/).find((row) => row.trim()) ?? "";
  if (line.startsWith("??")) return { hunks: [], note: "新文件没有分块，请用勾选暂存整个文件" };
  const diff = runGit(cwd, ["diff", "--no-color", "-U3", "--", safe]);
  if (!diff.stdout.trim()) return { hunks: [], note: "没有未暂存的改动" };
  const parts = splitDiffHunks(diff.stdout);
  return {
    hunks: parts.bodies.map((body, index) => ({ index, ...hunkPreview(body) })),
    note: "",
  };
}

export function gitStageHunk(cwd: string, rel: string, index: number): { ok: boolean; text: string } {
  const safe = safeRepoPath(rel);
  if (!safe || !gitIsRepo(cwd)) return { ok: false, text: "当前文件夹不是 Git 仓库" };
  const diff = runGit(cwd, ["diff", "--no-color", "-U3", "--", safe]);
  const parts = splitDiffHunks(diff.stdout);
  const body = parts.bodies[index];
  if (!body) return { ok: false, text: "这块改动已经不在了" };
  const patch = `${parts.preamble}${body}`;
  const file = path.join(tmpdir(), `wanwu-hunk-${process.pid}-${index}.patch`);
  try {
    writeFileSync(file, patch);
    const applied = runGit(cwd, ["apply", "--cached", "--whitespace=nowarn", "--", file]);
    return { ok: applied.ok, text: applied.ok ? "已暂存这块" : (applied.stderr || "暂存这块失败").slice(0, 400) };
  } catch {
    return { ok: false, text: "暂存这块失败" };
  } finally {
    try {
      unlinkSync(file);
    } catch {
      /* ignore */
    }
  }
}

export function gitCommit(cwd: string, message: string): { ok: boolean; text: string } {
  const msg = message.trim();
  if (!msg) return { ok: false, text: "请先写提交说明" };
  if (!gitIsRepo(cwd)) return { ok: false, text: "当前文件夹不是 Git 仓库" };
  const staged = runGit(cwd, ["diff", "--cached", "--name-only"]);
  if (!staged.stdout.trim()) return { ok: false, text: "没有已暂存的更改。请先勾选要提交的文件。" };
  const r = runGit(cwd, ["commit", "-m", msg]);
  const text = (r.stdout || r.stderr).trim().slice(0, 500);
  return { ok: r.ok, text: text || (r.ok ? "已提交" : "提交失败") };
}

export async function gitCommitAsync(cwd: string, message: string): Promise<{ ok: boolean; text: string }> {
  const msg = message.trim();
  if (!msg) return { ok: false, text: "请先写提交说明" };
  const check = await runGitAsync(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (!check.ok || check.stdout.trim() !== "true") return { ok: false, text: "当前文件夹不是 Git 仓库" };
  const staged = await runGitAsync(cwd, ["diff", "--cached", "--name-only"]);
  if (!staged.stdout.trim()) return { ok: false, text: "没有已暂存的更改。请先勾选要提交的文件。" };
  const r = await runGitAsync(cwd, ["commit", "-m", msg], 30_000);
  const text = (r.stdout || r.stderr).trim().slice(0, 500);
  return { ok: r.ok, text: text || (r.ok ? "已提交" : "提交失败") };
}
