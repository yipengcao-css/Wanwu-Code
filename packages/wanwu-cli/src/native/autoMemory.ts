/**
 * Conservative auto-memory: only fire when the user explicitly asked to remember.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writebackMemory } from "../memoryWriteback.js";

const REMEMBER_RE =
  /记住|记一下|以后都|从今以后|\bremember(?:\s+that)?\b|\balways (?:use|prefer|do)\b/i;

export function shouldAutoRemember(userPrompt: string): boolean {
  return REMEMBER_RE.test(userPrompt);
}

/** Strip host wrappers so we remember the user's words, not MODE/editor chrome. */
export function memorySourcePrompt(prompt: string): string {
  return prompt
    .replace(/\[MODE=\w+\]/gi, "")
    .replace(/\[EDITOR_CONTEXT\][\s\S]*?\[\/EDITOR_CONTEXT\]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractMemoryNote(userPrompt: string, assistantText: string): string | undefined {
  const source = memorySourcePrompt(userPrompt);
  if (!shouldAutoRemember(source) && !shouldAutoRemember(userPrompt)) return undefined;
  // Prefer the user's explicit rule over arbitrary assistant conversational filler.
  const fromUser = source
    .replace(REMEMBER_RE, "")
    .replace(/^[：:，,\s]+/, "")
    .replace(/\s+/g, " ")
    .trim();
  const fromAssistant = assistantText
    .split(/\n/)
    .map((l) => l.trim())
    .find((l) => l.length >= 12 && !l.startsWith("```"));
  const chosen = fromUser.length >= 4 ? fromUser : (fromAssistant || source || userPrompt);
  const note = chosen.slice(0, 240);
  return note.trim() || undefined;
}

function alreadyRecorded(workspaceRoot: string, note: string): boolean {
  const path = join(workspaceRoot, "WANWU.md");
  if (!existsSync(path)) return false;
  try {
    const normalized = note.toLowerCase().replace(/\s+/g, " ").trim();
    const existing = readFileSync(path, "utf8").toLowerCase().replace(/\s+/g, " ");
    return existing.includes(normalized);
  } catch {
    return false;
  }
}

/**
 * Persist a lesson into WANWU.md when the user explicitly asked to remember.
 * Deduplicates against existing WANWU.md entries.
 * Returns the written note, or undefined when skipped.
 */
export function maybeAutoRemember(
  workspaceRoot: string,
  userPrompt: string,
  assistantText: string,
): string | undefined {
  if (process.env.WANWU_AUTO_MEMORY === "0") return undefined;
  const note = extractMemoryNote(userPrompt, assistantText);
  if (!note) return undefined;
  if (alreadyRecorded(workspaceRoot, note)) return undefined;
  writebackMemory({ note, yes: true, cwd: workspaceRoot, quiet: true });
  return note;
}
