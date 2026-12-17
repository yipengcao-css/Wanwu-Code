import fs from "node:fs";
import path from "node:path";

function safeRealpath(p: string): string {
  try {
    return fs.existsSync(p) ? fs.realpathSync(p) : p;
  } catch {
    return p;
  }
}

function resolveRealTarget(candidate: string): string {
  if (fs.existsSync(candidate)) return safeRealpath(candidate);
  const tail: string[] = [];
  let cur = candidate;
  while (true) {
    const parent = path.dirname(cur);
    if (parent === cur) return candidate;
    tail.unshift(cur.slice(parent.length).replace(/^[\\/]+/, ""));
    cur = parent;
    if (fs.existsSync(cur)) {
      return path.join(safeRealpath(cur), ...tail);
    }
  }
}

/** Resolve `candidate` under `root`; throws if outside workspace (including symlink escapes). */
export function resolveInsideRoot(root: string, candidate: string): string {
  const absRoot = path.resolve(root);
  const abs = path.resolve(absRoot, candidate);
  const rel = path.relative(absRoot, abs);
  if (rel.startsWith("..") || rel === ".." || path.isAbsolute(rel)) {
    throw new Error(`path escapes workspace: ${candidate}`);
  }
  const realRoot = safeRealpath(absRoot);
  const realTarget = resolveRealTarget(abs);
  const realRel = path.relative(realRoot, realTarget);
  if (realRel.startsWith("..") || realRel === ".." || path.isAbsolute(realRel)) {
    throw new Error(`path escapes workspace: ${candidate}`);
  }
  return abs;
}

export function isInsideRoot(root: string, candidate: string): boolean {
  try {
    resolveInsideRoot(root, candidate);
    return true;
  } catch {
    return false;
  }
}
