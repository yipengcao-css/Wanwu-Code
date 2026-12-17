import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { assertInsideWorkspace } from "./workspacePaths.js";

/**
 * Turn-scoped checkpoints: before the agent applies an Edit/Write, the
 * file's previous bytes are backed up under .wanwu/checkpoints/<turnId>/.
 * Restore copies them back and deletes files the turn created.
 * Git-independent and precise — covers agent-caused damage, which is what
 * users actually want to undo.
 */

export interface CheckpointFile {
  path: string;
  existed: boolean;
  size: number;
}

export interface CheckpointMeta {
  id: string;
  sessionId: string;
  createdAt: string;
  files: CheckpointFile[];
}

const KEEP = 20;
const SAFE_CHECKPOINT_ID = /^[A-Za-z0-9._-]+$/;

function assertSafeTurnId(id: string): string {
  if (!id || id === "." || id === ".." || !SAFE_CHECKPOINT_ID.test(id)) {
    throw new Error(`invalid checkpoint id: ${id}`);
  }
  return id;
}

function checkpointsDir(root: string): string {
  return join(root, ".wanwu", "checkpoints");
}

function metaPath(root: string, id: string): string {
  return join(checkpointsDir(root), assertSafeTurnId(id), "meta.json");
}

function resolveBackupPath(root: string, turnId: string, normRel: string): string {
  const filesRoot = resolve(checkpointsDir(root), assertSafeTurnId(turnId), "files");
  const candidate = resolve(filesRoot, normRel);
  const rel = relative(filesRoot, candidate);
  if (rel.startsWith("..") || rel === ".." || isAbsolute(rel)) {
    throw new Error(`checkpoint backup path escapes store: ${normRel}`);
  }
  return candidate;
}

export function newTurnId(sessionId: string): string {
  const stamp = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 6);
  const safeSession = sessionId.replace(/[^\w.-]/g, "_").slice(-16);
  return `${stamp}-${safeSession}-${rand}`;
}

function readMeta(root: string, id: string): CheckpointMeta | undefined {
  if (!id || id === "." || id === ".." || !SAFE_CHECKPOINT_ID.test(id)) return undefined;
  const path = metaPath(root, id);
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as CheckpointMeta;
    // Bind meta.id to the actual directory name so tampered meta.json cannot pivot deletes.
    return {
      ...parsed,
      id,
      files: Array.isArray(parsed.files) ? parsed.files : [],
    };
  } catch {
    return undefined;
  }
}

function writeMeta(root: string, meta: CheckpointMeta): void {
  const safeId = assertSafeTurnId(meta.id);
  const dir = join(checkpointsDir(root), safeId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(metaPath(root, safeId), JSON.stringify({ ...meta, id: safeId }, null, 2), "utf8");
}

/**
 * Back up the current content of `relPath` into the turn checkpoint.
 * Idempotent per file per turn (first backup wins — that's the pre-turn state).
 */
export function recordFileBackup(root: string, turnId: string, sessionId: string, relPath: string): void {
  const safeId = assertSafeTurnId(turnId);
  const abs = assertInsideWorkspace(root, relPath, { writable: true });
  const normRel = relative(resolve(root), abs).replace(/\\/g, "/");
  if (!normRel || normRel.startsWith("..") || isAbsolute(normRel)) {
    throw new Error(`checkpoint path escapes workspace: ${relPath}`);
  }

  const meta = readMeta(root, safeId) ?? {
    id: safeId,
    sessionId,
    createdAt: new Date().toISOString(),
    files: [],
  };
  if (meta.files.some((f) => f.path === normRel || f.path === relPath)) return;

  const existed = existsSync(abs);
  const backupPath = resolveBackupPath(root, safeId, normRel);
  mkdirSync(dirname(backupPath), { recursive: true });
  let size = 0;
  if (existed) {
    const content = readFileSync(abs);
    writeFileSync(backupPath, content);
    size = content.byteLength;
  } else {
    // marker for "created by this turn" → delete on restore
    writeFileSync(resolveBackupPath(root, safeId, `${normRel}.created`), "");
  }
  meta.files.push({ path: normRel, existed, size });
  writeMeta(root, meta);
}

export function listCheckpoints(root: string): CheckpointMeta[] {
  const dir = checkpointsDir(root);
  if (!existsSync(dir)) return [];
  const out: CheckpointMeta[] = [];
  for (const name of readdirSync(dir)) {
    const meta = readMeta(root, name);
    if (meta) out.push(meta);
  }
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function latestCheckpoint(root: string): CheckpointMeta | undefined {
  return listCheckpoints(root)[0];
}

/** Restore a checkpoint: copy backups back; delete files the turn created. */
export function restoreCheckpoint(
  root: string,
  turnId: string,
): { restored: string[]; deleted: string[]; missing: string[] } {
  if (!turnId || turnId === "." || turnId === ".." || !SAFE_CHECKPOINT_ID.test(turnId)) {
    return { restored: [], deleted: [], missing: [] };
  }
  const meta = readMeta(root, turnId);
  if (!meta) return { restored: [], deleted: [], missing: [] };
  const restored: string[] = [];
  const deleted: string[] = [];
  const missing: string[] = [];
  for (const f of meta.files) {
    try {
      const abs = assertInsideWorkspace(root, f.path, { writable: true });
      const normRel = relative(resolve(root), abs).replace(/\\/g, "/");
      if (f.existed) {
        const backup = resolveBackupPath(root, turnId, normRel);
        if (!existsSync(backup)) {
          missing.push(f.path);
          continue;
        }
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, readFileSync(backup));
        restored.push(f.path);
      } else {
        if (existsSync(abs)) {
          rmSync(abs);
          deleted.push(f.path);
        }
      }
    } catch {
      missing.push(f.path);
    }
  }
  return { restored, deleted, missing };
}

/** Keep the newest N checkpoints. */
export function pruneCheckpoints(root: string, keep = KEEP): number {
  const all = listCheckpoints(root);
  let pruned = 0;
  for (const meta of all.slice(keep)) {
    try {
      const safeId = assertSafeTurnId(meta.id);
      rmSync(join(checkpointsDir(root), safeId), { recursive: true, force: true });
      pruned += 1;
    } catch {
      /* ignore */
    }
  }
  return pruned;
}

/** Total on-disk size (for doctor/inspect). */
export function checkpointsSize(root: string): number {
  const dir = checkpointsDir(root);
  if (!existsSync(dir)) return 0;
  let total = 0;
  const walk = (d: string): void => {
    for (const name of readdirSync(d)) {
      const full = join(d, name);
      try {
        const st = statSync(full);
        if (st.isDirectory()) walk(full);
        else total += st.size;
      } catch {
        /* skip */
      }
    }
  };
  walk(dir);
  return total;
}
