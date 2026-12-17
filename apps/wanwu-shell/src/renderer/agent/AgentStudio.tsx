import { useEffect, useMemo, useRef, useState } from "react";
import type { WanwuMode } from "../layout/OrbitBar";
import { buildEditorContext, diagnosticsForActiveFile, type CursorFocus } from "../editor/editorContext";
import {
  applyMention,
  completeMentions,
  mentionTokenAt,
  type MentionSuggestion,
} from "./mentionComplete";
import { contextEstimate, contextPercent, contextWindowFor } from "./contextMeter";
import { MessageBody, ToolChip } from "./MessageBody";
import { MailDraftCard, parseMailDraft } from "./MailDraftCard";
import {
  ArtifactCard,
  ArtifactModal,
  parseArtifactFromToolDetail,
  type ArtifactPayload,
} from "./ArtifactCard";
import {
  AskUserCard,
  type AskUserReplyPayload,
  type AskUserRequestPayload,
} from "./AskUserCard";
import { LiveProgressBar, type LiveStepRow } from "./LiveProgressBar";
import {
  matchSlashQuery,
  parseSlashSubmission,
  type SlashCommandDef,
} from "./slashCommands";
import { MicIcon, VoiceInputBar } from "./VoiceInputBar";
import { useVoiceInput } from "./useVoiceInput";
import { modelsForProvider } from "./modelPresets";
import {
  appendStreamText,
  historyToLog,
  parseDebugWaiting,
  parseTodoToolText,
  groupLog,
  upsertToolLog,
  type LogItem,
  type TodoRow,
} from "./sessionLog";
import { WorkflowRail } from "./WorkflowRail";
import type { WorkflowState } from "@wanwu/workflow";

type StudioSkill = {
  id: string;
  name: string;
  source: "workspace" | "agents" | "user" | "pack";
  summary: string;
};

type FileSkill = {
  id: string;
  name: string;
  source: "file";
  summary: string;
  path?: string;
  body?: string;
};

const FILE_SKILLS_KEY = "wanwu.fileSkills";

function skillsStorageKey(root: string): string {
  return `wanwu.attachedSkills:${root}`;
}

function sourceLabel(source: StudioSkill["source"] | "file"): string {
  if (source === "agents") return "仓库";
  if (source === "user") return "用户";
  if (source === "pack") return "技能包";
  if (source === "file") return "文件";
  return "工作区";
}

function importSkillName(name: string): string {
  const slug = name
    .trim()
    .replace(/[^\p{L}\p{N}._-]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug || "skill";
}

type ChatSession = {
  localId: string;
  title: string;
  acpSessionId?: string;
  log: LogItem[];
  hydrated?: boolean;
};

type PendingImage = { id: string; name: string; path: string; preview?: string };
type PendingFile = { id: string; name: string; path: string; sizeBytes: number; ext: string };

function formatFileSize(bytes?: number): string {
  if (!bytes || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function fileBadgeLabel(ext?: string, name?: string): string {
  const raw = (ext || (name?.includes(".") ? name.slice(name.lastIndexOf(".")) : ""))
    .replace(/^\./, "")
    .toUpperCase()
    .slice(0, 5);
  return raw || "FILE";
}

function newLocalId(): string {
  return `chat-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function emptyWelcome(): LogItem[] {
  return [
    {
      kind: "status",
      text: "Agent Studio · wanwu-native ACP。在顶栏选择 Mode，在下方输入任务描述并发送。",
    },
    {
      kind: "status",
      text: "快捷键：Ctrl/Cmd+I 聚焦输入 · @ 引用文件/终端/诊断 · Plan 完成后可「按此计划执行」。",
    },
  ];
}

export type StudioSelection = {
  path: string;
  text: string;
  startLine: number;
  endLine: number;
};

function sessionErrorText(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  if (/unknown session|session not found/i.test(raw)) return "会话已失效，请新开一个会话";
  return raw;
}

function modePrefix(mode: WanwuMode): string {
  if (mode === "plan") return "[MODE=plan] 只产出计划，不要修改文件。\n";
  if (mode === "ask") return "[MODE=ask] 只回答问题，不要修改文件。\n";
  if (mode === "verify") return "[MODE=verify] 验证最近变更（测试/lint），不要继续写功能。\n";
  if (mode === "debug") {
    return "[MODE=debug] 先假设再插桩（标记 WANWU_DEBUG），等用户复现，再定点修并清理插桩。不要一上来改业务。\n";
  }
  return "[MODE=agent] 可以在权限允许下修改代码。\n";
}

export function AgentStudio(props: {
  mode: WanwuMode;
  enabled: boolean;
  workspaceRoot: string | null;
  activePath: string | null;
  openTabs?: string[];
  recentFiles?: string[];
  selection?: StudioSelection | null;
  cursor?: CursorFocus | null;
  addSelectionTick?: number;
  modelLabel?: string;
  /** Flattened LSP diagnostics for @diagnostics mention resolution. */
  diagnosticsSummary?: string;
  /** Recent terminal output for @terminal mention resolution. */
  terminalSummary?: string;
  onStatus: (s: string) => void;
  onMode?: (m: WanwuMode) => void;
  onOpenSettings?: () => void;
  onModelChange?: (label: string) => void;
  onOpenFile?: (path: string, line?: number) => void;
  onApplyCode?: (code: string, mode: "insert" | "replace") => void;
}) {
  const [chats, setChats] = useState<ChatSession[]>([
    { localId: newLocalId(), title: "会话 1", log: emptyWelcome() },
  ]);
  const [activeLocalId, setActiveLocalId] = useState(chats[0]!.localId);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [cursor, setCursor] = useState(0);
  const [files, setFiles] = useState<string[]>([]);
  const [activeSug, setActiveSug] = useState(0);
  const [mentionOpen, setMentionOpen] = useState(true);
  const [images, setImages] = useState<PendingImage[]>([]);
  const [attachedFiles, setAttachedFiles] = useState<PendingFile[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [queued, setQueued] = useState(0);
  const [lastCkpt, setLastCkpt] = useState<string | null>(null);
  const [lastUsage, setLastUsage] = useState<{ in?: number; out?: number; cacheRead?: number } | null>(null);
  const [todos, setTodos] = useState<TodoRow[]>([]);
  const [stickToBottom, setStickToBottom] = useState(true);
  const logRef = useRef<HTMLDivElement>(null);
  const [includeSelection, setIncludeSelection] = useState(true);
  const [planDraft, setPlanDraft] = useState<string | null>(null);
  const [debugWaiting, setDebugWaiting] = useState(false);
  const [lastPrompt, setLastPrompt] = useState<string | null>(null);
  const [availableSkills, setAvailableSkills] = useState<StudioSkill[]>([]);
  const [sessionQuery, setSessionQuery] = useState("");
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [attachedSkillIds, setAttachedSkillIds] = useState<string[]>([]);
  const [skillPickerOpen, setSkillPickerOpen] = useState(false);
  const [fileSkills, setFileSkills] = useState<FileSkill[]>([]);
  const [makerOpen, setMakerOpen] = useState(false);
  const [makerBrief, setMakerBrief] = useState("");
  const [makerName, setMakerName] = useState("");
  const [makerBody, setMakerBody] = useState("");
  const [makerBusy, setMakerBusy] = useState(false);
  const [makerError, setMakerError] = useState<string | null>(null);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [modelChoices, setModelChoices] = useState<string[]>([]);
  const [currentModel, setCurrentModel] = useState("");
  const [modelBusy, setModelBusy] = useState(false);
  const [libraryText, setLibraryText] = useState("");
  const [workflowState, setWorkflowState] = useState<WorkflowState | null>(null);
  const [liveSteps, setLiveSteps] = useState<LiveStepRow[]>([]);
  const [liveFocus, setLiveFocus] = useState("");
  const [activeArtifact, setActiveArtifact] = useState<ArtifactPayload | null>(null);
  const [askQueue, setAskQueue] = useState<AskUserRequestPayload[]>([]);
  const [slashOpen, setSlashOpen] = useState(true);
  const [activeSlashIdx, setActiveSlashIdx] = useState(0);
  const [compacting, setCompacting] = useState(false);
  const [lightbox, setLightbox] = useState<{ src: string; name: string; path?: string } | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileSkillsHydrated = useRef(false);
  const activeLocalIdRef = useRef(activeLocalId);
  const chatsRef = useRef(chats);
  const busyRef = useRef(false);
  const autoOpenedMailRef = useRef<Set<string>>(new Set());
  const onStatusRef = useRef(props.onStatus);
  onStatusRef.current = props.onStatus;
  const queueRef = useRef<
    Array<{
      prompt: string;
      images: PendingImage[];
      files?: PendingFile[];
      mode?: WanwuMode;
      userLabel?: string;
      fromQueue?: boolean;
    }>
  >([]);
  const sendRef = useRef<
    (override?: {
      prompt: string;
      images: PendingImage[];
      files?: PendingFile[];
      mode?: WanwuMode;
      userLabel?: string;
      fromQueue?: boolean;
    }) => Promise<void>
  >(async () => undefined);
  activeLocalIdRef.current = activeLocalId;
  chatsRef.current = chats;

  const active = chats.find((c) => c.localId === activeLocalId) ?? chats[0]!;

  const voice = useVoiceInput({
    enabled: props.enabled,
    onFocusComposer: () => {
      inputRef.current?.focus();
    },
    onStatus: (msg) => props.onStatus(msg),
    onTranscript: (spoken, meta) => {
      const cleaned = spoken.trim();
      if (!cleaned) return;
      if (meta.autoSend) {
        const current = text.trim();
        const combined = current ? `${current} ${cleaned}` : cleaned;
        const sendImgs = images.slice();
        const sendFiles = attachedFiles.slice();
        setText("");
        setImages([]);
        setAttachedFiles([]);
        void sendRef.current({
          prompt: combined,
          images: sendImgs,
          files: sendFiles,
          userLabel: combined,
        });
        return;
      }
      setText((prev) => {
        const el = inputRef.current;
        if (el && document.activeElement === el) {
          const start = el.selectionStart ?? prev.length;
          const end = el.selectionEnd ?? prev.length;
          const before = prev.slice(0, start);
          const after = prev.slice(end);
          const padLeft = before && !/\s$/.test(before) ? " " : "";
          const padRight = after && !/^\s/.test(after) ? " " : "";
          const next = `${before}${padLeft}${cleaned}${padRight}${after}`;
          const nextCaret = before.length + padLeft.length + cleaned.length;
          requestAnimationFrame(() => {
            el.focus();
            el.setSelectionRange(nextCaret, nextCaret);
            setCursor(nextCaret);
          });
          return next;
        }
        const sep = prev.trim() && !/\s$/.test(prev) ? " " : "";
        const next = `${prev}${sep}${cleaned}`;
        requestAnimationFrame(() => {
          inputRef.current?.focus();
          setCursor(next.length);
        });
        return next;
      });
    },
  });

  useEffect(() => {
    const el = logRef.current;
    if (!el || !stickToBottom) return;
    el.scrollTop = el.scrollHeight;
  }, [active.log, stickToBottom, todos]);

  useEffect(() => {
    if (!props.workspaceRoot) {
      setLibraryText("");
      return;
    }
    let cancelled = false;
    void window.wanwu.library
      .list()
      .then((listed) => {
        if (cancelled) return;
        const text = [
          ...listed.rules.map((rule) => rule.body),
          ...listed.memories.map((row) => row.text),
        ].join("\n");
        setLibraryText(text);
      })
      .catch(() => {
        if (!cancelled) setLibraryText("");
      });
    return () => {
      cancelled = true;
    };
  }, [props.workspaceRoot]);

  function patchActive(updater: (log: LogItem[]) => LogItem[]): void {
    const id = activeLocalIdRef.current;
    setChats((prev) =>
      prev.map((c) => (c.localId === id ? { ...c, log: updater(c.log) } : c)),
    );
  }

  useEffect(() => {
    return window.wanwu.shell.onFocusAgent(() => inputRef.current?.focus());
  }, []);

  useEffect(() => {
    if (!lightbox) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") setLightbox(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [lightbox]);

  async function openImagePreview(img: { name: string; path: string; preview?: string }): Promise<void> {
    if (img.preview) {
      setLightbox({ src: img.preview, name: img.name, path: img.path });
      return;
    }
    try {
      const src = await window.wanwu.media.readDataUrl(img.path);
      setLightbox({ src, name: img.name, path: img.path });
    } catch (err) {
      props.onStatus(`无法预览图片：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  useEffect(() => {
    setIncludeSelection(true);
  }, [props.selection?.path, props.selection?.startLine, props.selection?.endLine, props.selection?.text]);

  useEffect(() => {
    const tick = props.addSelectionTick;
    const sel = props.selection;
    if (!tick || !sel) return;
    const pin = `@${sel.path}:${sel.startLine}-${sel.endLine}`;
    setText((prev) => {
      if (prev.includes(pin)) return prev;
      return `${prev}${prev && !prev.endsWith(" ") && !prev.endsWith("\n") ? " " : ""}${pin} `;
    });
    setIncludeSelection(true);
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [props.addSelectionTick]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    let cancelled = false;
    if (!props.workspaceRoot) setFiles([]);
    else void window.wanwu.fs.listFiles().then(setFiles).catch(() => setFiles([]));
    const root = props.workspaceRoot;
    void (async () => {
      const list = await window.wanwu.skills.list().catch(() => []);
      if (cancelled) return;
      setAvailableSkills(list);
      let paths: string[] = [];
      try {
        const raw = sessionStorage.getItem(FILE_SKILLS_KEY);
        const parsed = raw ? (JSON.parse(raw) as unknown) : [];
        if (Array.isArray(parsed)) paths = parsed.filter((p): p is string => typeof p === "string");
      } catch {
        paths = [];
      }
      const loaded: FileSkill[] = [];
      for (const p of paths) {
        try {
          const s = await window.wanwu.skills.readMarkdown(p);
          loaded.push({ id: s.id, name: s.name, source: "file", summary: s.summary, path: s.path });
        } catch {
          /* missing file */
        }
      }
      if (cancelled) return;
      fileSkillsHydrated.current = true;
      setFileSkills((prev) => {
        const drafts = prev.filter((s) => s.body && !s.path);
        const byId = new Map<string, FileSkill>();
        for (const s of [...loaded, ...prev.filter((s) => s.path), ...drafts]) byId.set(s.id, s);
        return [...byId.values()];
      });
      if (!root) {
        setAttachedSkillIds((ids) => ids.filter((id) => id.startsWith("file/")));
        return;
      }
      try {
        const saved = sessionStorage.getItem(skillsStorageKey(root));
        if (saved !== null) {
          const ids = JSON.parse(saved) as unknown;
          if (Array.isArray(ids)) {
            setAttachedSkillIds(ids.filter((id): id is string => typeof id === "string"));
            return;
          }
        }
      } catch {
        /* first load */
      }
      setAttachedSkillIds(list.filter((s) => s.source === "workspace").map((s) => s.id));
    })();
    return () => {
      cancelled = true;
    };
  }, [props.workspaceRoot]);

  useEffect(() => {
    if (!props.workspaceRoot) return;
    try {
      sessionStorage.setItem(skillsStorageKey(props.workspaceRoot), JSON.stringify(attachedSkillIds));
    } catch {
      /* ignore quota */
    }
  }, [attachedSkillIds, props.workspaceRoot]);

  useEffect(() => {
    if (!fileSkillsHydrated.current) return;
    try {
      sessionStorage.setItem(
        FILE_SKILLS_KEY,
        JSON.stringify(fileSkills.map((s) => s.path).filter((p): p is string => Boolean(p))),
      );
    } catch {
      /* ignore quota */
    }
  }, [fileSkills]);

  const token = useMemo(() => mentionTokenAt(text, cursor), [text, cursor]);
  const suggestions = useMemo(
    () => (token && mentionOpen ? completeMentions(token.partial, files) : []),
    [token, files, mentionOpen],
  );
  const slashMatches = useMemo(
    () => (!suggestions.length && slashOpen ? matchSlashQuery(text, cursor) : []),
    [suggestions.length, slashOpen, text, cursor],
  );

  function insertMention(sug: MentionSuggestion): void {
    if (!token) return;
    const next = applyMention(text, token, sug.insert);
    setText(next);
    setActiveSug(0);
    const pos = token.start + sug.insert.length + (sug.insert.endsWith(":") ? 0 : 1);
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(pos, pos);
      setCursor(pos);
    });
  }

  function resetSessionTransientState(): void {
    setTodos([]);
    setLiveSteps([]);
    setLiveFocus("");
    setActiveArtifact(null);
    setAskQueue([]);
    setDebugWaiting(false);
    setWorkflowState(null);
    setPlanDraft(null);
    setLastCkpt(null);
    setLastUsage(null);
    setLastPrompt(null);
    setImages([]);
    setAttachedFiles([]);
  }

  const prevRootRef = useRef<string | null>(null);
  const renamedRootRef = useRef<string | null>(null);
  const autoCreatedRootRef = useRef<string | null>(null);
  const ensuringDesktopRef = useRef(false);
  const workspaceClearedRef = useRef(false);

  useEffect(() => {
    return window.wanwu.workspace.onRenamed(({ to, ticketNumber }) => {
      renamedRootRef.current = to;
      patchActive((prev) => [
        ...prev,
        { kind: "status", text: `已根据查询到的工单号自动将工作区命名为 SR#${ticketNumber}` },
      ]);
    });
  }, []);

  useEffect(() => {
    const next = props.workspaceRoot;
    if (!next) {
      prevRootRef.current = null;
      return;
    }
    workspaceClearedRef.current = false;
    if (renamedRootRef.current && renamedRootRef.current === next) {
      renamedRootRef.current = null;
      prevRootRef.current = next;
      return;
    }
    if (ensuringDesktopRef.current || (autoCreatedRootRef.current && autoCreatedRootRef.current === next)) {
      autoCreatedRootRef.current = null;
      prevRootRef.current = next;
      return;
    }
    const switched = Boolean(prevRootRef.current && prevRootRef.current !== next);
    prevRootRef.current = next;
    if (switched) {
      setBusy(false);
      busyRef.current = false;
      queueRef.current = [];
      setQueued(0);
      resetSessionTransientState();
    }
    void (async () => {
      try {
        const { sessions } = await window.wanwu.acp.listSessions();
        if (!sessions.length) {
          if (switched) {
            const id = newLocalId();
            activeLocalIdRef.current = id;
            setChats([
              {
                localId: id,
                title: "会话 1",
                hydrated: true,
                log: [
                  {
                    kind: "status",
                    text: `工作区已切换 · ${next}（将创建新 ACP session）`,
                  },
                ],
              },
            ]);
            setActiveLocalId(id);
          }
          return;
        }
        const mapped: ChatSession[] = sessions.map((s) => ({
          localId: s.id,
          title: (s.title || s.preview || "会话").slice(0, 48),
          acpSessionId: s.id,
          hydrated: false,
          log: [
            {
              kind: "status",
              text: `已保存 · ${(s.updatedAt ?? "").slice(0, 16).replace("T", " ")} · 点击加载`,
            },
          ],
        }));
        activeLocalIdRef.current = mapped[0]!.localId;
        setChats(mapped);
        setActiveLocalId(mapped[0]!.localId);
        const first = mapped[0]!;
        if (first.acpSessionId) {
          const loaded = await window.wanwu.acp.loadSession(first.acpSessionId);
          setChats((prev) =>
            prev.map((c) =>
              c.localId === first.localId
                ? loaded.missing
                  ? {
                      ...c,
                      hydrated: true,
                      acpSessionId: undefined,
                      log: [{ kind: "status", text: "这份会话记录已经不在了，可以直接开始新的对话。" }],
                    }
                  : { ...c, hydrated: true, log: historyToLog(loaded.history ?? []) }
                : c,
            ),
          );
        }
      } catch {
        /* first prompt still creates a session */
      }
    })();
  }, [props.workspaceRoot]);

  useEffect(() => {
    const offs = [
      window.wanwu.acp.onMessage((t) => patchActive((prev) => appendStreamText(prev, "assistant", t))),
      window.wanwu.acp.onThought((t) => patchActive((prev) => appendStreamText(prev, "thought", t))),
      window.wanwu.acp.onTool((tool) => {
        const parsed = tool.title === "Todo" ? parseTodoToolText(tool.detail) : null;
        if (parsed) setTodos(parsed);
        const waiting = parseDebugWaiting(tool.title, tool.detail);
        if (waiting !== null) setDebugWaiting(waiting);
        patchActive((prev) => upsertToolLog(prev, tool));
        if (tool.title === "DraftEmail" && tool.status === "completed") {
          const draft = parseMailDraft(tool.detail);
          const key = tool.id || draft?.subject || "";
          if (draft && key && !autoOpenedMailRef.current.has(key)) {
            autoOpenedMailRef.current.add(key);
            void window.wanwu.mail
              .getProfile()
              .then((p) => {
                const mode = p.autoOpenMode ?? (p.autoOpenDraft ? "outlook" : "off");
                if (mode === "off") return;
                const payload = {
                  to: draft.to,
                  cc: draft.cc,
                  subject: draft.subject,
                  html: draft.html,
                  text: draft.text,
                  suggestedFileName: draft.suggestedFileName,
                };
                if (mode === "mailto") {
                  return window.wanwu.mail.openMailto(payload).then((res) => {
                    if (res.ok) {
                      const msg = res.truncated
                        ? "已自动通过 mailto 启动邮件客户端（正文较长已截断；完整富文本已复制到剪贴板，在正文 Ctrl+A → Ctrl+V 即可）"
                        : "已自动通过 mailto 启动默认邮件客户端 ✓（完整富文本 HTML 已同步复制到剪贴板）";
                      onStatusRef.current(msg);
                      patchActive((prev) => [...prev, { kind: "status", text: msg }]);
                    } else {
                      const errMsg = `自动 mailto 启动失败：${res.error || "请检查系统默认邮件客户端设置"}`;
                      onStatusRef.current(errMsg);
                      patchActive((prev) => [...prev, { kind: "status", text: errMsg }]);
                    }
                  });
                }
                return window.wanwu.mail.openEml(payload).then((res) => {
                  if (res.ok) {
                    const msg =
                      res.method === "outlook-com"
                        ? "已自动在 Outlook 中打开富文本草稿 ✓"
                        : res.method === "mailto"
                          ? "已自动通过 mailto 启动默认邮件客户端（完整富文本已复制到剪贴板）"
                          : "已自动在 Outlook / 邮件客户端打开草稿 ✓";
                    onStatusRef.current(msg);
                    patchActive((prev) => [...prev, { kind: "status", text: msg }]);
                  }
                });
              })
              .catch(() => undefined);
          }
        }
      }),
      window.wanwu.acp.onError((t) =>
        patchActive((prev) => [...prev, { kind: "error", text: t }]),
      ),
      window.wanwu.acp.onPermission((req) => {
        const line = req.summary.split("\n").slice(0, 2).join(" · ");
        patchActive((prev) => [
          ...prev,
          {
            kind: "status",
            text: `等待权限确认 · ${req.toolName} · ${line.slice(0, 120)}`,
          },
        ]);
      }),
      window.wanwu.acp.onSession((info) => {
        const sid = info.sessionId;
        if (!sid) return;
        setChats((prev) => {
          if (prev.some((c) => c.acpSessionId === sid)) return prev;
          return prev.map((c) => {
            if (c.localId !== activeLocalIdRef.current || c.acpSessionId) return c;
            return {
              ...c,
              acpSessionId: sid,
              log: [
                ...c.log,
                {
                  kind: "status",
                  text: `session=${sid} · cwd=${info.cwd ?? "?"}`,
                },
              ],
            };
          });
        });
      }),
      window.wanwu.acp.onWorkflow((state) => {
        setWorkflowState(state as WorkflowState);
      }),
      window.wanwu.acp.onSteps((steps) => {
        setLiveSteps(steps);
      }),
      window.wanwu.acp.onFocus((focus) => {
        setLiveFocus(focus);
      }),
      window.wanwu.acp.onArtifact((art) => {
        if (art.kind === "plan" && art.requestFeedback) {
          setPlanDraft(art.content);
        }
        onStatusRef.current(`已生成 Artifact · ${art.title}`);
      }),
      window.wanwu.acp.onAskUser((req) => {
        setAskQueue((prev) => (prev.some((x) => x.id === req.id) ? prev : [...prev, req]));
        onStatusRef.current("Agent 需要你确认选项");
      }),
    ];
    return () => offs.forEach((off) => off());
  }, []);

  async function switchChat(localId: string): Promise<void> {
    if (busy || localId === activeLocalId) return;
    const target = chats.find((c) => c.localId === localId);
    if (!target) return;
    activeLocalIdRef.current = localId;
    setActiveLocalId(localId);
    resetSessionTransientState();
    try {
      if (target.acpSessionId && !target.hydrated) {
        const loaded = await window.wanwu.acp.loadSession(target.acpSessionId);
        setChats((prev) =>
          prev.map((c) =>
            c.localId === localId
              ? loaded.missing
                ? {
                    ...c,
                    hydrated: true,
                    acpSessionId: undefined,
                    log: [{ kind: "status", text: "这份会话记录已经不在了，可以直接开始新的对话。" }],
                  }
                : { ...c, hydrated: true, log: historyToLog(loaded.history ?? []) }
              : c,
          ),
        );
        props.onStatus(loaded.missing ? "会话记录已不在" : `恢复会话 · ${target.title}`);
        return;
      }
      if (target.acpSessionId) {
        await window.wanwu.acp.setSession(target.acpSessionId);
        props.onStatus(`切换会话 · ${target.title}`);
      }
    } catch (err) {
      props.onStatus(sessionErrorText(err));
    }
  }

  async function closeChat(localId: string): Promise<void> {
    if (busyRef.current && localId === activeLocalIdRef.current) return;
    const current = chatsRef.current;
    const target = current.find((c) => c.localId === localId);
    if (!target) return;
    if (target.acpSessionId) {
      await window.wanwu.acp.deleteSession(target.acpSessionId).catch(() => undefined);
    }
    const rest = current.filter((c) => c.localId !== localId);
    if (rest.length === 0) {
      const id = newLocalId();
      activeLocalIdRef.current = id;
      resetSessionTransientState();
      setChats([{ localId: id, title: "会话 1", hydrated: true, log: emptyWelcome() }]);
      setActiveLocalId(id);
      props.onStatus("已关闭会话");
      return;
    }
    setChats(rest);
    if (activeLocalIdRef.current !== localId) {
      props.onStatus("已关闭会话");
      return;
    }
    const next = rest[0]!;
    activeLocalIdRef.current = next.localId;
    resetSessionTransientState();
    setActiveLocalId(next.localId);
    try {
      if (next.acpSessionId && !next.hydrated) {
        const loaded = await window.wanwu.acp.loadSession(next.acpSessionId);
        setChats((prev) =>
          prev.map((c) =>
            c.localId === next.localId
              ? loaded.missing
                ? {
                    ...c,
                    hydrated: true,
                    acpSessionId: undefined,
                    log: [{ kind: "status", text: "这份会话记录已经不在了，可以直接开始新的对话。" }],
                  }
                : { ...c, hydrated: true, log: historyToLog(loaded.history ?? []) }
              : c,
          ),
        );
      } else if (next.acpSessionId) {
        await window.wanwu.acp.setSession(next.acpSessionId);
      }
    } catch (err) {
      props.onStatus(sessionErrorText(err));
      return;
    }
    props.onStatus("已关闭会话");
  }

  async function createChat(): Promise<void> {
    if (!props.enabled || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      // Every new chat starts cleanly with a fresh workspace (detached from the previous
      // workspace; the first prompt automatically creates a brand-new desktop folder or SR#<ticket>).
      workspaceClearedRef.current = true;
      await window.wanwu.workspace.clear();
      const localId = newLocalId();
      prevRootRef.current = null;
      autoCreatedRootRef.current = null;
      renamedRootRef.current = null;
      activeLocalIdRef.current = localId;
      queueRef.current = [];
      setQueued(0);
      resetSessionTransientState();
      setChats([
        {
          localId,
          title: "会话 1",
          hydrated: true,
          log: [
            {
              kind: "status",
              text: "已开启独立新会话并重置工作区 · 发送首条消息时将自动创建新工作区（识别到工单号将自动命名为 SR#<工单号>）",
            },
          ],
        },
      ]);
      setActiveLocalId(localId);
      props.onStatus("新会话已就绪 · 发送消息时将自动创建新工作区");
      requestAnimationFrame(() => inputRef.current?.focus());
    } catch (err) {
      workspaceClearedRef.current = false;
      props.onStatus(err instanceof Error ? err.message : String(err));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  async function ensureDesktopWorkspace(prompt: string): Promise<string | null> {
    ensuringDesktopRef.current = true;
    try {
      const ensured = await window.wanwu.workspace.ensureDesktop(prompt);
      workspaceClearedRef.current = false;
      if (ensured.created) {
        autoCreatedRootRef.current = ensured.root;
        const name = ensured.root.split(/[\\/]/).filter(Boolean).pop() ?? ensured.root;
        patchActive((prev) => [
          ...prev,
          { kind: "status", text: `已为新会话创建桌面工作区 ${name}，后续文件写在这里` },
        ]);
        props.onStatus(`桌面工作区 · ${ensured.root}`);
      }
      return ensured.root;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      patchActive((prev) => [...prev, { kind: "error", text: `无法在桌面创建工作区：${message}` }]);
      props.onStatus(`错误 · ${message}`);
      return null;
    } finally {
      ensuringDesktopRef.current = false;
    }
  }

  async function attachFiles(incoming: File[]): Promise<void> {
    if (!incoming.length) return;
    let added = 0;
    for (const file of incoming) {
      const displayName = file.name && file.name.trim() ? file.name : `paste-${Date.now()}`;
      const hostPath = window.wanwu.media.getPathForFile(file);
      try {
        const staged = hostPath
          ? await window.wanwu.media.saveFile({
              name: displayName,
              mime: file.type || undefined,
              sourcePath: hostPath,
            })
          : await window.wanwu.media.saveFile({
              name: displayName,
              mime: file.type || undefined,
              dataBase64: await fileToBase64(file),
            });
        const id = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}-${staged.name}`;
        if (staged.kind === "image") {
          setImages((prev) => [
            ...prev,
            { id, name: staged.name, path: staged.path, preview: staged.preview },
          ]);
        } else {
          setAttachedFiles((prev) => [
            ...prev,
            { id, name: staged.name, path: staged.path, sizeBytes: staged.sizeBytes, ext: staged.ext },
          ]);
        }
        added += 1;
      } catch (err) {
        props.onStatus(err instanceof Error ? err.message : String(err));
      }
    }
    if (added > 0) {
      props.onStatus(`已附加 ${added} 个文件`);
    }
  }

  async function pickFiles(): Promise<void> {
    try {
      const stagedList = await window.wanwu.media.pickFiles();
      if (!stagedList.length) return;
      const nextImages: PendingImage[] = [];
      const nextFiles: PendingFile[] = [];
      for (const item of stagedList) {
        const id = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}-${item.name}`;
        if (item.kind === "image") {
          nextImages.push({ id, name: item.name, path: item.path, preview: item.preview });
        } else {
          nextFiles.push({ id, name: item.name, path: item.path, sizeBytes: item.sizeBytes, ext: item.ext });
        }
      }
      if (nextImages.length) setImages((prev) => [...prev, ...nextImages]);
      if (nextFiles.length) setAttachedFiles((prev) => [...prev, ...nextFiles]);
      props.onStatus(`已附加 ${stagedList.length} 个文件`);
    } catch (err) {
      props.onStatus(err instanceof Error ? err.message : String(err));
    }
  }

  function openAttachedFile(filePath: string): void {
    const isAbs = /^[a-zA-Z]:[\\/]|^\/|^\\\\/.test(filePath);
    if (!isAbs && props.onOpenFile) {
      props.onOpenFile(filePath);
      return;
    }
    void window.wanwu.media.openFile(filePath).then((res) => {
      if (!res.ok && res.error) props.onStatus(`无法打开文件：${res.error}`);
    });
  }

  async function send(override?: {
    prompt: string;
    images: PendingImage[];
    files?: PendingFile[];
    mode?: WanwuMode;
    userLabel?: string;
    fromQueue?: boolean;
  }): Promise<void> {
    const prompt = override?.prompt ?? text.trim();
    const pending = override?.images ?? images;
    const pendingFiles = override?.files ?? attachedFiles;
    const sendMode = override?.mode ?? props.mode;
    if ((!prompt && pending.length === 0 && pendingFiles.length === 0) || !props.enabled) return;

    if (!override) {
      const slash = parseSlashSubmission(prompt);
      if (slash) {
        setText("");
        setSlashOpen(false);
        if (slash.cmd.action === "compact") {
          await runCompact();
          return;
        }
        if (slash.cmd.action === "clear") {
          await createChat();
          return;
        }
        if (slash.cmd.action === "undo") {
          await undoLast();
          return;
        }
        if (slash.cmd.action === "prompt" && slash.cmd.promptTemplate) {
          const nextMode = slash.cmd.mode ?? props.mode;
          if (slash.cmd.mode) props.onMode?.(slash.cmd.mode);
          const sendImgs = pending.slice();
          const sendFiles = pendingFiles.slice();
          setImages([]);
          setAttachedFiles([]);
          await send({
            prompt: slash.cmd.promptTemplate(slash.arg),
            images: sendImgs,
            files: sendFiles,
            mode: nextMode,
            userLabel: prompt,
          });
          return;
        }
      }
    }

    if (!props.workspaceRoot || workspaceClearedRef.current) {
      const fallbackName = prompt || pendingFiles[0]?.name || pending[0]?.name || "task";
      const root = await ensureDesktopWorkspace(fallbackName);
      if (!root) return;
    }
    if (busyRef.current && !override?.fromQueue) {
      queueRef.current.push({
        prompt,
        images: pending,
        files: pendingFiles,
        mode: override?.mode,
        userLabel: override?.userLabel,
        fromQueue: true,
      });
      setQueued(queueRef.current.length);
      if (!override) {
        setText("");
        setImages([]);
        setAttachedFiles([]);
      }
      const queuedLabel =
        override?.userLabel ?? (prompt || (pending.length || pendingFiles.length ? "" : "（附件）"));
      patchActive((prev) => [
        ...prev,
        {
          kind: "user",
          text: `${queuedLabel}\n（已排队）`,
          images: pending.length
            ? pending.map((i) => ({ name: i.name, path: i.path, preview: i.preview }))
            : undefined,
          files: pendingFiles.length
            ? pendingFiles.map((f) => ({ name: f.name, path: f.path, sizeBytes: f.sizeBytes, ext: f.ext }))
            : undefined,
        },
      ]);
      props.onStatus(`已排队 · ${queueRef.current.length} 条（当前回合结束后发送）`);
      return;
    }
    busyRef.current = true;
    setBusy(true);
    if (!override) {
      setText("");
      setImages([]);
      setAttachedFiles([]);
    }
    if (!override?.fromQueue && (!override || override.userLabel)) {
      const shown = override?.userLabel ?? (prompt || (pending.length || pendingFiles.length ? "" : "（附件）"));
      const attachedImgs = pending.length
        ? pending.map((i) => ({ name: i.name, path: i.path, preview: i.preview }))
        : undefined;
      const attachedFileRows = pendingFiles.length
        ? pendingFiles.map((f) => ({ name: f.name, path: f.path, sizeBytes: f.sizeBytes, ext: f.ext }))
        : undefined;
      const titleFromPrompt = (
        override?.userLabel ?? (prompt || pendingFiles[0]?.name || pending[0]?.name || "附件")
      ).slice(0, 24);
      setChats((prev) =>
        prev.map((c) =>
          c.localId === activeLocalIdRef.current
            ? {
                ...c,
                title: c.title.startsWith("会话") && c.log.filter((l) => l.kind === "user").length === 0
                  ? titleFromPrompt
                  : c.title,
                log: [
                  ...c.log,
                  { kind: "user", text: shown, images: attachedImgs, files: attachedFileRows },
                ],
              }
            : c,
        ),
      );
    }
    try {
      props.onStatus("连接 ACP…");
      const targetLocalId = activeLocalIdRef.current;
      const resumeId = chatsRef.current.find((c) => c.localId === targetLocalId)?.acpSessionId;
      const { sessionId, cwd } = await window.wanwu.acp.ensure(resumeId);
      setChats((prev) =>
        prev.map((c) =>
          c.localId === targetLocalId
            ? { ...c, acpSessionId: sessionId ?? c.acpSessionId }
            : c,
        ),
      );
      if (resumeId && sessionId && sessionId !== resumeId) {
        patchActive((prev) => [...prev, { kind: "status", text: "原会话已失效，已开始新的会话" }]);
      }
      props.onStatus(`session=${sessionId ?? "?"} · ${cwd ?? props.workspaceRoot ?? "?"}`);
      if (!override) setLastPrompt(prompt);
      const attachedDirs = availableSkills.filter((s) => attachedSkillIds.includes(s.id));
      const attachedFiles = fileSkills.filter((s) => attachedSkillIds.includes(s.id));
      const attached = [...attachedDirs, ...attachedFiles];
      if (attached.length) {
        patchActive((prev) => [
          ...prev,
          {
            kind: "status",
            text: `本轮 Skill：${attached.map((s) => s.name).join("、")}`,
          },
        ]);
      }
      const skillsReady = availableSkills.length > 0 || attachedDirs.length > 0;
      const skillTag = skillsReady ? `[SKILLS=${attachedDirs.map((s) => s.id).join(",")}]\n` : "";
      const fileBlocks = attachedFiles
        .map((s) => {
          if (s.path) return `[SKILLFILE=${s.path}]`;
          const body = (s.body ?? "").replaceAll("[/SKILL_IMPORT]", "[/SKILL IMPORT]").trim();
          if (!body) return "";
          return `[SKILL_IMPORT name="${importSkillName(s.name)}"]\n${body}\n[/SKILL_IMPORT]`;
        })
        .filter(Boolean);
      const prefix = `${modePrefix(sendMode)}${skillTag}${fileBlocks.length ? `${fileBlocks.join("\n")}\n` : ""}`;
      const ctx = buildEditorContext({
        activePath: props.activePath,
        openTabs: props.openTabs,
        recentFiles: props.recentFiles,
        selection: includeSelection ? props.selection : null,
        cursor: props.cursor,
        diagnostics: diagnosticsForActiveFile(props.diagnosticsSummary, props.activePath),
      });
      const fallbackPrompt =
        pending.length && pendingFiles.length
          ? "请查看附图并分析我附加的文件。"
          : pendingFiles.length
            ? "请读取并分析我附加的文件。"
            : "请查看附图。";
      const result = await window.wanwu.acp.prompt(
        `${prefix}${ctx}${prompt || fallbackPrompt}`,
        {
          diagnostics: props.diagnosticsSummary,
          terminal: props.terminalSummary,
          images: pending.length ? pending.map((img) => img.path) : undefined,
          files: pendingFiles.length ? pendingFiles.map((f) => f.path) : undefined,
        },
        sessionId,
      );
      if (result?.sessionId && result.sessionId !== sessionId) {
        setChats((prev) =>
          prev.map((c) =>
            c.localId === targetLocalId ? { ...c, acpSessionId: result.sessionId } : c,
          ),
        );
      }
      pending.forEach((img) => {
        if (img.preview?.startsWith("blob:")) URL.revokeObjectURL(img.preview);
      });
      const usage = result?.usage;
      const cachePart =
        usage?.cacheReadTokens && usage.inputTokens
          ? ` (缓存 ${Math.min(100, Math.round((usage.cacheReadTokens / Math.max(1, usage.inputTokens + usage.cacheReadTokens)) * 100))}%)`
          : "";
      const tokens =
        usage && (usage.inputTokens !== undefined || usage.outputTokens !== undefined)
          ? ` · in ${usage.inputTokens ?? 0}${cachePart} / out ${usage.outputTokens ?? 0}`
          : "";
      const ckpt = result?.checkpointId ? ` · ckpt ${result.checkpointId}` : "";
      if (result?.checkpointId) setLastCkpt(result.checkpointId);
      if (usage) {
        setLastUsage({
          in: usage.inputTokens,
          out: usage.outputTokens,
          cacheRead: usage.cacheReadTokens,
        });
      }
      const attCount = pending.length + pendingFiles.length;
      const attPart = attCount ? ` · 已发送 ${attCount} 个附件` : "";
      props.onStatus(`回合完成${tokens}${ckpt}${attPart}`);
      if (sendMode === "plan") {
        setChats((prev) => {
          const c = prev.find((x) => x.localId === activeLocalIdRef.current);
          const last = [...(c?.log ?? [])].reverse().find((i) => i.kind === "assistant");
          if (last?.kind === "assistant" && last.text.trim()) setPlanDraft(last.text);
          return prev;
        });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/abort/i.test(message)) {
        patchActive((prev) => [...prev, { kind: "status", text: "已停止生成" }]);
        props.onStatus("已停止");
      } else {
        if (!override) {
          setImages(pending);
          setAttachedFiles(pendingFiles);
        }
        patchActive((prev) => [...prev, { kind: "error", text: message }]);
        props.onStatus(`错误 · ${message}`);
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
      const next = queueRef.current.shift();
      setQueued(queueRef.current.length);
      if (next) void send(next);
    }
  }

  sendRef.current = send;

  useEffect(() => {
    const onPromote = (e: Event): void => {
      const d =
        (e as CustomEvent<{ instruction?: string; selection?: string; path?: string }>).detail ?? {};
      props.onMode?.("agent");
      const prompt = [
        "内联编辑升格（Ctrl+K → Agent）：",
        d.path ? `文件：${d.path}` : "",
        d.instruction ? `指令：${d.instruction}` : "",
        d.selection ? `选区：\n\`\`\`\n${String(d.selection).slice(0, 8000)}\n\`\`\`` : "",
        "请按指令在仓库里完成修改；需要配套变更时一并处理。",
      ]
        .filter(Boolean)
        .join("\n");
      void sendRef.current({
        prompt,
        images: [],
        mode: "agent",
        userLabel: `升格：${d.instruction || "内联编辑"}`,
      });
    };
    window.addEventListener("wanwu-promote-agent", onPromote);
    const onBrowserPrompt = (e: Event): void => {
      const d = (e as CustomEvent<{ prompt?: string; userLabel?: string }>).detail ?? {};
      if (!d.prompt) return;
      void sendRef.current({
        prompt: d.prompt,
        images: [],
        userLabel: d.userLabel ?? d.prompt,
      });
    };
    window.addEventListener("wanwu-browser-prompt", onBrowserPrompt);
    return () => {
      window.removeEventListener("wanwu-promote-agent", onPromote);
      window.removeEventListener("wanwu-browser-prompt", onBrowserPrompt);
    };
  }, [props.onMode]);

  async function stop(): Promise<void> {
    queueRef.current = [];
    setQueued(0);
    try {
      await window.wanwu.acp.cancel();
    } catch (err) {
      props.onStatus(err instanceof Error ? err.message : String(err));
    }
  }

  async function pickMarkdownSkill(): Promise<void> {
    setSkillPickerOpen(false);
    try {
      const picked = await window.wanwu.skills.pickMarkdown();
      if (!picked) return;
      setFileSkills((prev) => [
        ...prev.filter((s) => s.path !== picked.path),
        { id: picked.id, name: picked.name, source: "file", summary: picked.summary, path: picked.path },
      ]);
      setAttachedSkillIds((ids) => (ids.includes(picked.id) ? ids : [...ids, picked.id]));
      props.onStatus(`已附加 Markdown · ${picked.name}`);
    } catch (err) {
      props.onStatus(err instanceof Error ? err.message : String(err));
    }
  }

  async function draftSkill(): Promise<void> {
    const brief = makerBrief.trim();
    if (!brief || makerBusy) return;
    setMakerBusy(true);
    setMakerError(null);
    try {
      const r = await window.wanwu.skills.draft({ brief, name: makerName.trim() || undefined });
      if (r.error || !r.markdown.trim()) {
        setMakerError(r.error || "没有生成内容");
        return;
      }
      setMakerBody(r.markdown);
      props.onStatus("Skill 已生成。选择是否保存到 Skill 目录。");
    } catch (err) {
      setMakerError(err instanceof Error ? err.message : String(err));
    } finally {
      setMakerBusy(false);
    }
  }

  function attachDraftOnly(): void {
    const body = makerBody.trim();
    if (!body) return;
    const name = importSkillName(makerName || "draft");
    const id = `file/${name}-${Date.now().toString(36)}`;
    const summary = body.split("\n").map((l) => l.trim()).find((l) => l && !l.startsWith("---")) ?? name;
    setFileSkills((prev) => [
      ...prev,
      { id, name, source: "file", summary: summary.replace(/^#+\s*/, "").slice(0, 80), body },
    ]);
    setAttachedSkillIds((ids) => [...ids, id]);
    setMakerOpen(false);
    setMakerBody("");
    setMakerBrief("");
    props.onStatus(`已附加本次 Skill · ${name}（未写入目录）`);
  }

  async function saveDraft(dest: "workspace" | "user"): Promise<void> {
    const body = makerBody.trim();
    if (!body || makerBusy) return;
    setMakerBusy(true);
    setMakerError(null);
    try {
      const saved = await window.wanwu.skills.save({
        dest,
        name: makerName.trim() || undefined,
        body,
      });
      const list = await window.wanwu.skills.list().catch(() => []);
      setAvailableSkills(list);
      setAttachedSkillIds((ids) => (ids.includes(saved.id) ? ids : [...ids, saved.id]));
      setMakerOpen(false);
      setMakerBody("");
      setMakerBrief("");
      props.onStatus(
        dest === "workspace"
          ? `已保存到工作区 .wanwu/skills · ${saved.name}`
          : `已保存到本机 ~/.wanwu/skills · ${saved.name}`,
      );
    } catch (err) {
      setMakerError(err instanceof Error ? err.message : String(err));
    } finally {
      setMakerBusy(false);
    }
  }

  async function pickModel(model: string): Promise<void> {
    if (busy || modelBusy) return;
    if (model === currentModel) {
      setModelMenuOpen(false);
      return;
    }
    setModelBusy(true);
    try {
      const saved = await window.wanwu.settings.save({ model });
      await window.wanwu.acp.dispose();
      const label = `${saved.activeProvider}/${saved.model}`;
      setCurrentModel(saved.model);
      props.onModelChange?.(label);
      props.onStatus(`已切换模型 · ${label}`);
      setModelMenuOpen(false);
    } catch (err) {
      props.onStatus(err instanceof Error ? err.message : String(err));
    } finally {
      setModelBusy(false);
    }
  }

  async function runCompact(): Promise<void> {
    if (!props.enabled || busyRef.current || compacting) return;
    setCompacting(true);
    try {
      const targetId = chatsRef.current.find((c) => c.localId === activeLocalIdRef.current)?.acpSessionId;
      if (!targetId) {
        props.onStatus("当前尚无历史上下文可压缩");
        return;
      }
      props.onStatus("正在压缩会话上下文…");
      const res = await window.wanwu.acp.compact(targetId);
      if (!res.compacted) {
        const msg = "当前上下文较短，无需压缩";
        props.onStatus(msg);
        patchActive((prev) => [...prev, { kind: "status", text: `🗜 ${msg}` }]);
        return;
      }
      const saved = Math.max(0, res.beforeTokens - res.afterTokens);
      const summary = `🗜 已压缩上下文：~${res.beforeTokens} → ~${res.afterTokens} tokens（节省 ~${saved} tokens，折叠 ${res.droppedCount} 条消息 / ${res.maskedToolOutputs} 条工具输出）`;
      setLastUsage((prev) => (prev ? { ...prev, in: res.afterTokens } : { in: res.afterTokens }));
      props.onStatus(summary);
      patchActive((prev) => [...prev, { kind: "status", text: summary }]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      props.onStatus(`压缩失败：${msg}`);
      patchActive((prev) => [...prev, { kind: "error", text: `压缩上下文失败：${msg}` }]);
    } finally {
      setCompacting(false);
    }
  }

  function applySlashPick(cmd: SlashCommandDef): void {
    setSlashOpen(false);
    setActiveSlashIdx(0);
    if (cmd.action === "compact" || cmd.action === "clear" || cmd.action === "undo") {
      setText("");
      if (cmd.action === "compact") void runCompact();
      else if (cmd.action === "clear") void createChat();
      else void undoLast();
      return;
    }
    const next = `/${cmd.name} `;
    setText(next);
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(next.length, next.length);
      setCursor(next.length);
    });
  }

  function proceedWithArtifact(art: ArtifactPayload): void {
    props.onMode?.("agent");
    void send({
      prompt: `请按已批准的计划 Artifact「${art.title}」（${art.path}）开始实施，严格遵循计划步骤并在完成后执行验证。\n\n## 已批准计划\n${art.content}`,
      images: [],
      mode: "agent",
      userLabel: `批准并执行：${art.title}`,
    });
  }

  function handleAskUserSubmit(id: number, reply: AskUserReplyPayload): void {
    void window.wanwu.acp.respondAskUser(id, reply);
    setAskQueue((prev) => prev.filter((item) => item.id !== id));
    if (reply.cancelled) {
      patchActive((prev) => [...prev, { kind: "status", text: "已跳过交互提问，由 Agent 按推荐默认继续" }]);
      props.onStatus("已跳过提问");
    } else {
      const summary = reply.answers
        .map((a) => [...a.selected, ...(a.customText ? [a.customText] : [])].join(" / "))
        .filter(Boolean)
        .join("；");
      if (summary) {
        patchActive((prev) => [...prev, { kind: "status", text: `已回复确认：${summary}` }]);
      }
      props.onStatus("已提交确认回答");
    }
  }

  async function undoLast(): Promise<void> {
    try {
      const r = await window.wanwu.ckpt.restore(lastCkpt ?? undefined);
      const n = r.restored.length + r.deleted.length;
      props.onStatus(`已撤销 ${r.id} · ${n} 个文件`);
      patchActive((prev) => [
        ...prev,
        { kind: "status", text: `已撤销检查点 ${r.id}（${n} 个文件）` },
      ]);
    } catch (err) {
      props.onStatus(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <>
      <div className="session-rail" role="tablist" aria-label="会话列表">
        <input
          className="session-search"
          value={sessionQuery}
          onChange={(e) => setSessionQuery(e.target.value)}
          placeholder="搜索会话"
          aria-label="搜索会话"
        />
        <div className="session-list">
          {chats
            .filter((c) => {
              const q = sessionQuery.trim().toLowerCase();
              if (!q) return true;
              return c.title.toLowerCase().includes(q) || (c.acpSessionId ?? "").toLowerCase().includes(q);
            })
            .map((c) => (
            <div
              key={c.localId}
              role="tab"
              aria-selected={c.localId === activeLocalId}
              className={`session-tab${c.localId === activeLocalId ? " active" : ""}`}
              title={c.acpSessionId ?? c.title}
            >
              {renamingId === c.localId ? (
                <input
                  className="session-rename"
                  value={renameDraft}
                  aria-label={`会话名称 ${c.title}`}
                  onChange={(e) => setRenameDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") setRenamingId(null);
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void (async () => {
                        const title = renameDraft.trim().slice(0, 48);
                        if (!title) return;
                        if (c.acpSessionId) {
                          await window.wanwu.acp.renameSession(c.acpSessionId, title).catch(() => undefined);
                        }
                        setChats((prev) => prev.map((row) => (row.localId === c.localId ? { ...row, title } : row)));
                        setRenamingId(null);
                        props.onStatus(`已重命名会话 · ${title}`);
                      })();
                    }
                  }}
                />
              ) : (
                <button
                  type="button"
                  className="session-label"
                  disabled={busy && c.localId !== activeLocalId}
                  title="双击改名"
                  onClick={() => void switchChat(c.localId)}
                  onDoubleClick={() => {
                    setRenamingId(c.localId);
                    setRenameDraft(c.title);
                  }}
                >
                  {c.title}
                </button>
              )}
              <button
                type="button"
                className="session-close"
                aria-label={`关闭会话 ${c.title}`}
                disabled={busy && c.localId === activeLocalId}
                onClick={() => void closeChat(c.localId)}
              >
                ×
              </button>
            </div>
          ))}
        </div>
        <button
          type="button"
          className="btn"
          disabled={!props.enabled || busy}
          onClick={() => void createChat()}
        >
          新建会话
        </button>
      </div>
      <div
        className="agent-log"
        ref={logRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
          setStickToBottom(nearBottom);
        }}
      >
        <LiveProgressBar focus={liveFocus} steps={liveSteps} busy={busy} />
        <WorkflowRail state={workflowState} />
        {todos.length ? (
          <div className="todo-panel" aria-label="任务清单">
            {(() => {
              const done = todos.filter((t) => t.status === "completed").length;
              const pct = Math.round((done / Math.max(1, todos.length)) * 100);
              return (
                <>
                  <div className="todo-head">
                    <span>
                      任务 {done}/{todos.length}
                    </span>
                    <span className="todo-pct">{pct}%</span>
                  </div>
                  <div className="todo-progress" aria-hidden>
                    <span style={{ width: `${pct}%` }} />
                  </div>
                </>
              );
            })()}
            <ul>
              {todos.map((t, i) => (
                <li key={`${t.content}-${i}`} className={`todo-item ${t.status}`}>
                  <span className="todo-mark">
                    {t.status === "completed" ? "●" : t.status === "in_progress" ? "◐" : "○"}
                  </span>
                  {t.content}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {debugWaiting || props.mode === "debug" ? (
          <div className="debug-banner" role="status">
            {debugWaiting
              ? "Debug：请在本机复现，把日志或现象发回。Agent 会先分析再改，并在收工前去掉 WANWU_DEBUG 插桩。"
              : "Debug 模式：先假设 → 插桩（WANWU_DEBUG）→ 等你复现 → 定点修 → 清理。不是 DAP 调试器。"}
          </div>
        ) : null}
        {(() => {
          let latestThought = -1;
          for (let n = 0; n < active.log.length; n += 1) {
            if (active.log[n]?.kind === "thought") latestThought = n;
          }
          return groupLog(active.log).map((group) => {
          if (group.kind === "subagent") {
            return (
              <details key={group.id} className="subagent" open>
                <summary>{group.title}</summary>
                {group.items.map((item, j) =>
                  item.kind === "tool" ? (
                    <ToolChip key={item.id ?? j} item={item} onOpenFile={props.onOpenFile} />
                  ) : null,
                )}
              </details>
            );
          }
          const item = group.item;
          const i = group.index;
          if (item.kind === "tool") {
            const mailDraft = item.title === "DraftEmail" ? parseMailDraft(item.detail) : null;
            if (mailDraft) {
              return <MailDraftCard key={item.id ?? i} draft={mailDraft} onStatus={props.onStatus} />;
            }
            const artifact = item.title === "CreateArtifact" ? parseArtifactFromToolDetail(item.detail) : null;
            if (artifact) {
              return (
                <ArtifactCard
                  key={item.id ?? i}
                  artifact={artifact}
                  onOpenModal={setActiveArtifact}
                  onProceed={proceedWithArtifact}
                  onOpenFile={props.onOpenFile}
                  disabled={!props.enabled || busy}
                />
              );
            }
            if (item.title === "UpdateSteps" || item.title === "UpdateFocus") {
              return null;
            }
            return <ToolChip key={item.id ?? i} item={item} onOpenFile={props.onOpenFile} />;
          }
          if (item.kind === "status") {
            return (
              <div key={i} className="card" style={{ opacity: 0.75, fontSize: 12 }}>
                {item.text}
              </div>
            );
          }
          if (item.kind === "thought") {
            return (
              <div key={i} className="card thought">
                <MessageBody text={item.text} thinking defaultThinkOpen={busy && i === latestThought} />
              </div>
            );
          }
          if (item.kind === "assistant") {
            return (
              <div key={i} className="card assistant">
                <MessageBody
                  text={item.text}
                  defaultThinkOpen={busy && i === active.log.length - 1}
                  onOpenFile={props.onOpenFile}
                  onApplyCode={props.onApplyCode}
                />
              </div>
            );
          }
          if (item.kind === "user") {
            return (
              <div key={i} className="card user">
                {item.text ? <div className="user-msg-text">{item.text}</div> : null}
                {item.files?.length ? (
                  <div className="user-file-row" aria-label="附带文件">
                    {item.files.map((f, idx) => (
                      <button
                        key={`${f.path}-${idx}`}
                        type="button"
                        className="user-file-chip"
                        title={`点击打开文件 · ${f.path}`}
                        onClick={() => openAttachedFile(f.path)}
                      >
                        <span className="attach-file-badge">{fileBadgeLabel(f.ext, f.name)}</span>
                        <span className="attach-name">{f.name}</span>
                        {f.sizeBytes ? (
                          <span className="attach-file-size">{formatFileSize(f.sizeBytes)}</span>
                        ) : null}
                      </button>
                    ))}
                  </div>
                ) : null}
                {item.images?.length ? (
                  <div className="user-img-grid" aria-label="附带图片">
                    {item.images.map((img, idx) => (
                      <button
                        key={`${img.path}-${idx}`}
                        type="button"
                        className="user-img-card"
                        title={`点击查看大图 · ${img.name}`}
                        onClick={() => void openImagePreview(img)}
                      >
                        {img.preview ? (
                          <img src={img.preview} alt={img.name} className="user-img-thumb" />
                        ) : (
                          <span className="user-img-placeholder">🖼 {img.name}</span>
                        )}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            );
          }
          return (
            <div key={i} className={`card ${item.kind}`}>
              {item.text}
            </div>
          );
          });
        })()}
        {!stickToBottom ? (
          <button
            type="button"
            className="scroll-bottom-btn"
            onClick={() => {
              setStickToBottom(true);
              if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
            }}
          >
            ↓ 回到最新
          </button>
        ) : null}
      </div>
      {askQueue.length > 0 ? (
        <AskUserCard
          request={askQueue[0]!}
          queueCount={askQueue.length}
          onSubmit={handleAskUserSubmit}
        />
      ) : null}
      <div
        className={`composer${dragOver ? " drag-over" : ""}`}
        onDragOver={(e) => {
          if (!props.enabled) return;
          e.preventDefault();
          if (!dragOver) setDragOver(true);
        }}
        onDragLeave={(e) => {
          if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
          setDragOver(false);
        }}
        onDrop={(e) => {
          if (!props.enabled) return;
          e.preventDefault();
          setDragOver(false);
          void attachFiles(Array.from(e.dataTransfer.files));
        }}
      >
        {dragOver ? (
          <div className="composer-drop-hint" aria-live="polite">
            📎 松开鼠标以附加文件或图片（支持日志 / PDF / Word / Excel / ZIP / 代码 / 截图）
          </div>
        ) : null}
        {slashMatches.length > 0 ? (
          <ul className="mention-menu slash-menu" role="listbox" aria-label="/ 快捷命令">
            {slashMatches.map((c, i) => (
              <li key={c.name}>
                <button
                  type="button"
                  role="option"
                  aria-selected={i === activeSlashIdx}
                  className={`mention-item${i === activeSlashIdx ? " active" : ""}`}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    applySlashPick(c);
                  }}
                >
                  <span className="slash-cmd-name">{c.label}</span>
                  <span className="mention-hint">{c.description}</span>
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        {suggestions.length > 0 ? (
          <ul className="mention-menu" role="listbox" aria-label="@ 上下文补全">
            {suggestions.map((s, i) => (
              <li key={s.insert}>
                <button
                  type="button"
                  role="option"
                  aria-selected={i === activeSug}
                  className={`mention-item${i === activeSug ? " active" : ""}`}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    insertMention(s);
                  }}
                >
                  <span>{s.label}</span>
                  {s.hint ? <span className="mention-hint">{s.hint}</span> : null}
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        {makerOpen ? (
          <form
            className="skill-maker"
            aria-label="制作 Skill"
            onSubmit={(e) => {
              e.preventDefault();
              void draftSkill();
            }}
          >
            <label className="field">
              <span className="field-label">这个 Skill 要让 Agent 遵守什么</span>
              <textarea
                value={makerBrief}
                rows={3}
                disabled={makerBusy}
                placeholder="例如：改 UI 前先对照现有间距，不要引入新的颜色"
                onChange={(e) => setMakerBrief(e.target.value)}
              />
            </label>
            <label className="field">
              <span className="field-label">名称（可选）</span>
              <input
                value={makerName}
                disabled={makerBusy}
                placeholder="例如 ui-spacing"
                onChange={(e) => setMakerName(e.target.value)}
              />
            </label>
            <div className="skill-maker-actions">
              <button type="submit" className="btn primary" disabled={makerBusy || !makerBrief.trim()}>
                {makerBusy ? "生成中…" : "生成"}
              </button>
              <button
                type="button"
                className="btn"
                disabled={makerBusy}
                onClick={() => {
                  setMakerOpen(false);
                  setMakerError(null);
                }}
              >
                关闭
              </button>
            </div>
            {makerError ? <p className="skill-maker-error">{makerError}</p> : null}
            {makerBody ? (
              <div className="skill-maker-preview">
                <label className="field">
                  <span className="field-label">预览（可改）</span>
                  <textarea
                    value={makerBody}
                    rows={8}
                    disabled={makerBusy}
                    onChange={(e) => setMakerBody(e.target.value)}
                  />
                </label>
                <p className="skill-maker-ask">要不要把这个 Skill 放到存放 Skill 的目录？以后可以直接附加。</p>
                <div className="skill-maker-actions">
                  <button
                    type="button"
                    className="btn primary"
                    disabled={makerBusy || !props.workspaceRoot}
                    title={props.workspaceRoot ? "写入 .wanwu/skills" : "请先打开工作区"}
                    onClick={() => void saveDraft("workspace")}
                  >
                    保存到工作区
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={makerBusy}
                    onClick={() => void saveDraft("user")}
                  >
                    保存到本机
                  </button>
                  <button type="button" className="btn" disabled={makerBusy} onClick={attachDraftOnly}>
                    不保存，仅本次使用
                  </button>
                </div>
              </div>
            ) : null}
          </form>
        ) : null}
        <div className="skill-row" aria-label="本任务附加的 Skill">
          {[...fileSkills, ...availableSkills]
            .filter((s) => attachedSkillIds.includes(s.id))
            .map((s) => (
              <span key={s.id} className="skill-chip" title={s.summary}>
                <span className="skill-source">{sourceLabel(s.source)}</span>
                {s.name}
                <button
                  type="button"
                  className="attach-remove"
                  aria-label={`移除 Skill ${s.name}`}
                  onClick={() => setAttachedSkillIds((ids) => ids.filter((id) => id !== s.id))}
                >
                  ×
                </button>
              </span>
            ))}
          <div className="skill-picker-wrap">
            <button
              type="button"
              className="btn"
              disabled={!props.enabled}
              aria-expanded={skillPickerOpen}
              onClick={() => setSkillPickerOpen((v) => !v)}
            >
              附加 Skill
            </button>
            {skillPickerOpen ? (
              <ul className="skill-menu" role="listbox" aria-label="可选 Skill">
                <li>
                  <button
                    type="button"
                    className="skill-item"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      void pickMarkdownSkill();
                    }}
                  >
                    <span>选择 Markdown 文件…</span>
                    <span className="mention-hint">本机文件</span>
                  </button>
                </li>
                {availableSkills.length === 0 && fileSkills.length === 0 ? (
                  <li className="skill-empty">目录里还没有 Skill。也可以直接选一个 Markdown。</li>
                ) : null}
                {[...fileSkills, ...availableSkills].map((s) => {
                  const on = attachedSkillIds.includes(s.id);
                  return (
                    <li key={s.id}>
                      <button
                        type="button"
                        role="option"
                        aria-selected={on}
                        className={`skill-item${on ? " active" : ""}`}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          setAttachedSkillIds((ids) =>
                            on ? ids.filter((id) => id !== s.id) : [...ids, s.id],
                          );
                        }}
                      >
                        <span>
                          {s.name}
                          <span className="mention-hint">{sourceLabel(s.source)}</span>
                        </span>
                        <span className="mention-hint">{on ? "已附加" : s.summary}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : null}
          </div>
          <button
            type="button"
            className="btn"
            disabled={!props.enabled}
            onClick={() => {
              setSkillPickerOpen(false);
              setMakerOpen(true);
              setMakerError(null);
            }}
          >
            制作 Skill
          </button>
        </div>
        {props.selection && includeSelection ? (
          <div className="context-chip-row" aria-label="将随消息发送的选区">
            <span className="context-chip">
              选区 {props.selection.path}:{props.selection.startLine}–{props.selection.endLine}
              <button
                type="button"
                className="attach-remove"
                aria-label="本次不发送选区"
                onClick={() => setIncludeSelection(false)}
              >
                ×
              </button>
            </span>
          </div>
        ) : null}
        {props.mode === "plan" && planDraft && !busy ? (
          <div className="plan-build-row">
            <span className="plan-build-hint">计划已生成。确认后交给 Agent 实施。</span>
            <button
              type="button"
              className="btn primary"
              disabled={!props.enabled}
              onClick={() => {
                props.onMode?.("agent");
                void send({
                  prompt: `按已批准的计划实施，不要扩大范围。\n\n## 计划\n${planDraft}`,
                  images: [],
                  mode: "agent",
                  userLabel: "按此计划执行",
                });
              }}
            >
              按此计划执行
            </button>
          </div>
        ) : null}
        {images.length || attachedFiles.length ? (
          <div className="attach-row" aria-label="待发送附件">
            {attachedFiles.map((f) => (
              <span key={f.id} className="attach-chip attach-file-chip">
                <button
                  type="button"
                  className="attach-preview-btn"
                  title={`点击打开文件 · ${f.path}`}
                  onClick={() => openAttachedFile(f.path)}
                >
                  <span className="attach-file-badge">{fileBadgeLabel(f.ext, f.name)}</span>
                  <span className="attach-name">{f.name}</span>
                  {f.sizeBytes ? (
                    <span className="attach-file-size">{formatFileSize(f.sizeBytes)}</span>
                  ) : null}
                </button>
                <button
                  type="button"
                  className="attach-remove"
                  aria-label={`移除 ${f.name}`}
                  disabled={!props.enabled}
                  onClick={() => setAttachedFiles((prev) => prev.filter((x) => x.id !== f.id))}
                >
                  ×
                </button>
              </span>
            ))}
            {images.map((img) => (
              <span key={img.id} className="attach-chip">
                <button
                  type="button"
                  className="attach-preview-btn"
                  title={`点击查看大图 · ${img.name}`}
                  onClick={() => void openImagePreview(img)}
                >
                  {img.preview ? (
                    <img src={img.preview} alt={img.name} className="attach-thumb" />
                  ) : (
                    <span className="attach-thumb attach-thumb-fallback" aria-hidden>
                      图
                    </span>
                  )}
                  <span className="attach-name">{img.name}</span>
                </button>
                <button
                  type="button"
                  className="attach-remove"
                  aria-label={`移除 ${img.name}`}
                  disabled={!props.enabled}
                  onClick={() => {
                    if (img.preview?.startsWith("blob:")) URL.revokeObjectURL(img.preview);
                    setImages((prev) => prev.filter((x) => x.id !== img.id));
                  }}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        ) : null}
        <VoiceInputBar
          phase={voice.phase}
          activeEngine={voice.activeEngine}
          elapsedSec={voice.elapsedSec}
          levels={voice.levels}
          partialText={voice.partialText}
          confirmedText={voice.confirmedText}
          notice={voice.notice}
          isWindows={voice.isWindows}
          onStop={() => void voice.stop()}
          onCancel={() => void voice.cancel()}
          onDismissNotice={voice.dismissNotice}
          onTriggerSystemDictation={() => void voice.triggerSystemDictation()}
          onOpenPrivacySettings={voice.openPrivacySettings}
          onOpenSettings={props.onOpenSettings}
        />
        <textarea
          ref={inputRef}
          value={text}
          disabled={!props.enabled}
          placeholder={
            !props.enabled
              ? "Agent 未就绪"
              : !props.workspaceRoot
                ? "描述任务… 未打开文件夹时，需要写文件会在桌面自动建项目"
              : busy
                ? "输入后续消息，当前回合结束后发送…"
                : props.mode === "plan"
                  ? "描述要规划的任务… Agent 会先探索再出计划，不会改文件"
                  : props.mode === "ask"
                    ? "提问… 只读代码库，不会改文件"
                    : props.mode === "debug"
                      ? "描述要复现的 bug… Agent 会先假设并插桩，等你复现后再改"
                      : "描述你的意图… 输入 @ 引用项目文件，支持点击「附加文件」、拖拽或粘贴文件/图片"
          }
          onChange={(e) => {
            setText(e.target.value);
            setCursor(e.target.selectionStart);
            setActiveSug(0);
            setMentionOpen(true);
            setActiveSlashIdx(0);
            setSlashOpen(true);
          }}
          onClick={(e) => setCursor(e.currentTarget.selectionStart)}
          onKeyUp={(e) => setCursor(e.currentTarget.selectionStart)}
          onPaste={(e) => {
            const fromFiles = Array.from(e.clipboardData?.files ?? []);
            const fromItems = Array.from(e.clipboardData?.items ?? [])
              .filter((it) => it.kind === "file")
              .map((it) => it.getAsFile())
              .filter((f): f is File => Boolean(f));
            const pasted = fromFiles.length ? fromFiles : fromItems;
            if (!pasted.length) return;
            e.preventDefault();
            void attachFiles(pasted);
          }}
          onKeyDown={(e) => {
            if (slashMatches.length > 0) {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setActiveSlashIdx((i) => (i + 1) % slashMatches.length);
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setActiveSlashIdx((i) => (i - 1 + slashMatches.length) % slashMatches.length);
                return;
              }
              if (e.key === "Tab" || (e.key === "Enter" && !e.metaKey && !e.ctrlKey)) {
                e.preventDefault();
                const pick = slashMatches[activeSlashIdx] ?? slashMatches[0];
                if (pick) applySlashPick(pick);
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                setSlashOpen(false);
                return;
              }
            }
            if (suggestions.length > 0) {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setActiveSug((i) => (i + 1) % suggestions.length);
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setActiveSug((i) => (i - 1 + suggestions.length) % suggestions.length);
                return;
              }
              if (e.key === "Tab" || (e.key === "Enter" && !e.metaKey && !e.ctrlKey)) {
                e.preventDefault();
                const pick = suggestions[activeSug] ?? suggestions[0];
                if (pick) insertMention(pick);
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                setMentionOpen(false);
                return;
              }
            }
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <div className="composer-row">
          {(() => {
            const textBody = active.log
              .map((item) => (item.kind === "tool" ? `${item.title}\n${item.detail ?? ""}` : item.text))
              .join("\n");
            const editorCtx = buildEditorContext({
              activePath: props.activePath,
              openTabs: props.openTabs,
              recentFiles: props.recentFiles,
              selection: includeSelection ? props.selection : null,
              cursor: props.cursor,
              diagnostics: diagnosticsForActiveFile(props.diagnosticsSummary, props.activePath),
            });
            const skillBodies = fileSkills
              .filter((skill) => attachedSkillIds.includes(skill.id))
              .map((skill) => skill.body ?? "")
              .join("\n");
            const tokens = contextEstimate(
              [modePrefix(props.mode), textBody, editorCtx, text, skillBodies, libraryText],
              lastUsage?.in ?? 0,
            );
            const winSize = contextWindowFor(props.modelLabel ?? "");
            const pct = contextPercent(tokens, winSize);
            const tone = pct >= 90 ? " danger" : pct >= 75 ? " warn" : "";
            const breakdownTip = [
              `上下文估算：~${tokens.toLocaleString()} / ${winSize.toLocaleString()} tokens (${pct}%)`,
              lastUsage?.in !== undefined ? `最近输入：${lastUsage.in.toLocaleString()} tokens` : "",
              lastUsage?.cacheRead ? `缓存命中：${lastUsage.cacheRead.toLocaleString()} tokens` : "",
              lastUsage?.out !== undefined ? `最近输出：${lastUsage.out.toLocaleString()} tokens` : "",
              "提示：输入 /compact 或点击右侧「压缩」按钮可立即压缩历史上下文",
            ]
              .filter(Boolean)
              .join("\n");
            return (
              <span className="context-meter-group">
                <span className={`context-meter${tone}`} title={breakdownTip}>
                  <span className="context-bar" aria-hidden>
                    <span style={{ width: `${pct}%` }} />
                  </span>
                  上下文 {pct}%
                </span>
                {active.acpSessionId && !busy && (pct >= 35 || active.log.length > 10) ? (
                  <button
                    type="button"
                    className="context-compact-btn"
                    disabled={compacting}
                    title="执行 /compact 压缩早期对话与工具输出，释放上下文窗口"
                    onClick={() => void runCompact()}
                  >
                    {compacting ? "压缩中…" : "压缩"}
                  </button>
                ) : null}
              </span>
            );
          })()}
          <span style={{ color: "var(--ww-muted)", fontSize: 12 }}>
            <span className="model-menu-wrap">
              <button
                type="button"
                className="model-link"
                disabled={busy || modelBusy}
                aria-expanded={modelMenuOpen}
                aria-haspopup="menu"
                onClick={() => {
                  if (busy || modelBusy) return;
                  setModelMenuOpen((open) => {
                    const next = !open;
                    if (next) {
                      void window.wanwu.settings.get().then((s) => {
                        setCurrentModel(s.model);
                        setModelChoices(modelsForProvider(s.activeProvider, s.model));
                      });
                    }
                    return next;
                  });
                }}
                title="切换当前模型"
              >
                {modelBusy ? "切换中…" : props.modelLabel || props.mode}
              </button>
              {modelMenuOpen ? (
                <div className="model-menu" role="menu" aria-label="选择模型">
                  {modelChoices.map((model) => (
                    <button
                      key={model}
                      type="button"
                      role="menuitem"
                      className={`model-menu-item${model === currentModel ? " current" : ""}`}
                      disabled={modelBusy}
                      onClick={() => void pickModel(model)}
                    >
                      {model === currentModel ? `${model} · 当前` : model}
                    </button>
                  ))}
                  <button
                    type="button"
                    role="menuitem"
                    className="model-menu-item"
                    onClick={() => {
                      setModelMenuOpen(false);
                      props.onOpenSettings?.();
                    }}
                  >
                    打开完整设置
                  </button>
                </div>
              ) : null}
            </span>
            {` · ${props.mode}`}
            {lastUsage
              ? ` · in ${lastUsage.in ?? 0}${
                  lastUsage.cacheRead
                    ? ` (缓存 ${Math.min(100, Math.round((lastUsage.cacheRead / Math.max(1, (lastUsage.in ?? 0) + lastUsage.cacheRead)) * 100))}%)`
                    : ""
                }/out ${lastUsage.out ?? 0}`
              : ""}
            {queued ? ` · 队列 ${queued}` : ""}
            {lastCkpt ? ` · ckpt` : ""}
            {" · / 命令 · @ 引用 · Alt+V 语音 · Ctrl/Cmd+Enter"}
          </span>
          <div className="composer-actions">
            {!busy && lastCkpt && props.mode === "agent" ? (
              <button
                type="button"
                className="btn verify-quick"
                disabled={!props.enabled}
                onClick={() => {
                  props.onMode?.("verify");
                  void send({
                    prompt: "请运行隔离 Verify（typecheck / test / lint）并对本轮变更做独立评审。",
                    images: [],
                    mode: "verify",
                    userLabel: "运行 Verify 验收",
                  });
                }}
                title="切换到 Verify 模式并执行隔离验收（typecheck → test → lint → 独立评审）"
              >
                验收
              </button>
            ) : null}
            <button
              type="button"
              className="btn"
              disabled={!props.enabled || busy || !lastPrompt}
              onClick={() => {
                if (!lastPrompt) return;
                void send({ prompt: lastPrompt, images: [], userLabel: lastPrompt });
              }}
              title="重试上一条用户消息"
            >
              重试
            </button>
            <button
              type="button"
              className="btn"
              disabled={!props.enabled || !lastCkpt}
              onClick={() => void undoLast()}
              title="撤销上一轮 Agent 改动"
            >
              撤销
            </button>
            <button
              type="button"
              className={`btn voice-btn${voice.phase !== "idle" ? " active" : ""}`}
              disabled={!props.enabled || voice.phase === "transcribing"}
              onClick={voice.toggle}
              aria-pressed={voice.phase !== "idle"}
              title={
                voice.phase === "listening"
                  ? "点击完成语音识别（Alt+V）"
                  : voice.phase === "transcribing"
                    ? "正在转写语音…"
                    : "语音输入指令（Alt+V）"
              }
            >
              <MicIcon active={voice.phase === "listening"} />
              <span>
                {voice.phase === "listening"
                  ? "完成"
                  : voice.phase === "starting"
                    ? "启动中"
                    : voice.phase === "transcribing"
                      ? "识别中"
                      : "语音"}
              </span>
            </button>
            <button
              type="button"
              className="btn"
              disabled={!props.enabled}
              onClick={() => void pickFiles()}
              title="附加任意文件或图片（支持多选、拖拽或粘贴：日志 / PDF / Word / Excel / ZIP / 代码 / 截图）"
            >
              📎 附加文件
            </button>
            {busy ? (
              <button type="button" className="btn danger" onClick={() => void stop()}>
                停止
              </button>
            ) : null}
            <button
              type="button"
              className="btn primary"
              disabled={!props.enabled || (!text.trim() && images.length === 0 && attachedFiles.length === 0)}
              onClick={() => void send()}
            >
              {busy ? "排队" : "运行"}
            </button>
          </div>
        </div>
      </div>
      <ArtifactModal
        artifact={activeArtifact}
        onClose={() => setActiveArtifact(null)}
        onProceed={proceedWithArtifact}
        onOpenFile={props.onOpenFile}
        onStatus={props.onStatus}
        disabled={!props.enabled || busy}
      />
      {lightbox ? (
        <div
          className="lightbox-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={`预览图片 ${lightbox.name}`}
          onClick={() => setLightbox(null)}
        >
          <div className="lightbox-card" onClick={(e) => e.stopPropagation()}>
            <div className="lightbox-head">
              <div className="lightbox-meta">
                <span className="lightbox-name">{lightbox.name}</span>
                {lightbox.path ? <span className="lightbox-path">{lightbox.path}</span> : null}
              </div>
              <button
                type="button"
                className="btn"
                onClick={() => setLightbox(null)}
                aria-label="关闭预览"
              >
                关闭
              </button>
            </div>
            <div className="lightbox-body">
              <img src={lightbox.src} alt={lightbox.name} className="lightbox-img" />
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}

async function fileToBase64(file: File): Promise<string> {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}
