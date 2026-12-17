import type { ToolSpec } from "@wanwu/providers";

/** OpenAI-compat tool definitions for wanwu-native tools. */
export const WANWU_TOOL_SPECS: ToolSpec[] = [
  {
    name: "Read",
    description:
      "Read a file inside the workspace, user attachments (~/.wanwu/attachments), or browser downloads (~/.wanwu/browser-downloads). Supports UTF-8/UTF-16/GBK text & logs (line-numbered NNNNNN|text), images (.png/.jpg/.webp/.gif/.bmp for visual inspection), and attachments (.docx/.xlsx/.pptx/.pdf/.zip). Use offset/limit for large text files.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            "Relative path from workspace root, or absolute/tilde path under ~/.wanwu/attachments, ~/.wanwu/browser-downloads, or skill packs",
        },
        offset: { type: "number", description: "1-based start line (optional pagination)" },
        limit: { type: "number", description: "Max lines to return (default 200 when offset/limit set)" },
      },
      required: ["path"],
    },
  },
  {
    name: "ListDir",
    description:
      "List files and subdirectories in a folder (gitignore-style skips node_modules/.git). Prefer this over Glob **/* or Bash ls for exploration.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative directory (default .)" },
        depth: { type: "number", description: "How many levels to recurse (1-4, default 1)" },
      },
    },
  },
  {
    name: "Glob",
    description: "List files matching a glob pattern under the workspace.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Glob pattern, e.g. **/*.md" },
      },
      required: ["pattern"],
    },
  },
  {
    name: "Grep",
    description: "Search file contents for a regex/string pattern.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        glob: { type: "string", description: "Optional file glob filter" },
      },
      required: ["pattern"],
    },
  },
  {
    name: "Edit",
    description:
      "Change an existing file. Prefer exact edits (old_string copied from the file). If you only know the intent, pass intent and a best-effort sketch — a fast apply model rewrites it into exact hunks. For new files, use Write.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative path from workspace root" },
        intent: {
          type: "string",
          description: "What to change, in one or two sentences. Used by the apply model when old_string may not match.",
        },
        edits: {
          type: "array",
          items: {
            type: "object",
            properties: {
              old_string: { type: "string", description: "Exact text to find (must be unique unless replace_all)" },
              new_string: { type: "string", description: "Replacement text" },
              replace_all: { type: "boolean", description: "Replace every occurrence" },
            },
            required: ["old_string", "new_string"],
          },
        },
      },
      required: ["path"],
    },
  },
  {
    name: "Write",
    description:
      "Create a new file or overwrite an existing file with full contents (Agent mode only). Prefer Edit for targeted changes to existing files.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative path from workspace root" },
        content: { type: "string", description: "Full new file contents" },
        intent: {
          type: "string",
          description: "When the file already exists, describe the change. A fast apply model turns this into exact hunks instead of overwriting the file.",
        },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "Bash",
    description: "Run a shell command in the workspace (subject to deny-first permissions).",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string" },
      },
      required: ["command"],
    },
  },
  {
    name: "Diagnose",
    description:
      "Run the project's fast static checker (tsc --noEmit / cargo check / go vet / python compileall) and return errors. Use after edits to confirm nothing broke.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "SearchCodebase",
    description:
      "Semantic search over the workspace codebase (embeddings index; keyword fallback). Returns relevant code chunks with path:line refs. Prefer over Grep for conceptual questions like 'where is auth handled'.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Natural-language or identifier query" },
        limit: { type: "number", description: "Max chunks (default 8)" },
      },
      required: ["query"],
    },
  },
  {
    name: "Todo",
    description:
      "Track a multi-step task list for this session. Rewrite the whole list each call. Use it for any task with 3+ steps: mark the current step in_progress, completed when done.",
    parameters: {
      type: "object",
      properties: {
        items: {
          type: "array",
          items: {
            type: "object",
            properties: {
              content: { type: "string", description: "Task description" },
              status: { type: "string", enum: ["pending", "in_progress", "completed"] },
            },
            required: ["content", "status"],
          },
        },
      },
      required: ["items"],
    },
  },
  {
    name: "UpdateSteps",
    description:
      "Show the user a live sticky progress checklist for multi-step work (3-12 steps). Send the full ordered list every call, marking the active step in_progress and finished ones done/skipped/failed.",
    parameters: {
      type: "object",
      properties: {
        steps: {
          type: "array",
          items: {
            type: "object",
            properties: {
              title: { type: "string", description: "Short imperative step title (2-8 words)" },
              status: {
                type: "string",
                enum: ["pending", "in_progress", "done", "skipped", "failed"],
              },
            },
            required: ["title", "status"],
          },
        },
      },
      required: ["steps"],
    },
  },
  {
    name: "UpdateFocus",
    description:
      "Update the concise live status pill shown above the chat stream while executing multi-step tool calls (e.g. '查询 Kusto VPN 网关连接日志' or '运行全仓类型检查').",
    parameters: {
      type: "object",
      properties: {
        focus: { type: "string", description: "Concise status phrase describing current phase" },
      },
      required: ["focus"],
    },
  },
  {
    name: "CreateArtifact",
    description:
      "Create a structured Markdown artifact under .wanwu/artifacts/<name>.md and display it as an interactive card + full document viewer in the UI. Use for implementation plans (kind='plan', requestFeedback=true for 1-click Proceed approval), ticket RCA reports (kind='rca'), audit reports (kind='report'), or long specs (kind='doc'). Supports GFM tables, code blocks, and GitHub alerts (> [!NOTE] / [!IMPORTANT] / [!WARNING]).",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Artifact file name (e.g. implementation_plan.md or rca_5329.md)" },
        title: { type: "string", description: "Display title of the artifact" },
        summary: { type: "string", description: "1-2 sentence summary shown on the inline card" },
        kind: { type: "string", enum: ["plan", "report", "rca", "doc"], description: "Artifact category" },
        content: { type: "string", description: "Full Markdown document contents" },
        requestFeedback: {
          type: "boolean",
          description: "Set true for executable plans so the user gets a primary '批准并执行' button",
        },
      },
      required: ["title", "content"],
    },
  },
  {
    name: "AskUser",
    description:
      "Ask the user 1-6 structured multiple-choice questions via an interactive card in the desktop UI (automatically includes an '其他' free-text option). Put the recommended option first with '(推荐)' prefix. Use when requirements, scope, or trade-offs are ambiguous instead of guessing.",
    parameters: {
      type: "object",
      properties: {
        questions: {
          type: "array",
          items: {
            type: "object",
            properties: {
              question: { type: "string", description: "Clear, concise question" },
              options: {
                type: "array",
                items: { type: "string" },
                description: "Choice labels (put recommended option first with '(推荐)')",
              },
              isMultiSelect: { type: "boolean", description: "Allow selecting multiple options" },
            },
            required: ["question", "options"],
          },
        },
      },
      required: ["questions"],
    },
  },
  {
    name: "WebFetch",
    description: "Fetch an http(s) URL and return its text content (HTML is stripped to text).",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "http(s) URL to fetch" },
      },
      required: ["url"],
    },
  },
  {
    name: "WebSearch",
    description:
      "Search the web (DuckDuckGo by default; WANWU_WEB_SEARCH_URL overrides the endpoint). Returns titles, URLs, snippets.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query" },
      },
      required: ["query"],
    },
  },
  {
    name: "Browser",
    description:
      "Operate or read the live multi-tab built-in browser panel (supports multiple tabs sharing persisted SSO login, real JS-rendered intranet pages, Shadow DOM, same-origin & cross-origin iframes, redirect/popup download links, and automatic silent attachment downloads). Multi-tab actions: use action='tabs' to list open tabs, action='new_tab' (with optional url) to open a new page without leaving the current tab, action='switch_tab' (target='1'/'2' or title/URL/ticket suffix like '5329') to switch tabs, and action='close_tab' to close a tab. Fast-path fuzzy matching: when the user gives a partial ticket suffix (e.g. '5329' for '20261215435329') or fuzzy keywords (e.g. '沃尔沃 WAF'), call action='click' with target='5329' directly (it auto-matches suffix/substring/row context, clicks, waits for DOM settle or new-tab open, and returns the opened detail page in 1 step!) or action='find' with query='5329' to inspect candidates. Attachments workflow: to fetch case attachments, click target='TOOLKIT' then click target='获取附件' (or specific attachment/download link — redirect/new-tab download links are followed automatically with SSO cookies and saved without any Save-As dialog, or call action='download' with url/target directly) — exact local file path(s) are returned in the tool output (or list them via action='downloads'); then call Read({ path }) to visually inspect images or parse files/logs/docs/zips. Use action='read' (optionally with query) to read the active tab. If not on the current page, use action='type' with target='搜索框', text='5329', pressEnter=true in 1 step. If a login/SSO/CAPTCHA screen appears, stop and ask the user to sign in inside the browser panel.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "read",
            "find",
            "downloads",
            "download",
            "tabs",
            "new_tab",
            "switch_tab",
            "close_tab",
            "navigate",
            "snapshot",
            "click",
            "type",
            "scroll",
            "wait",
            "screenshot",
          ],
        },
        url: { type: "string", description: "Target http(s) URL (for navigate, new_tab, or download)" },
        query: {
          type: "string",
          description: "Fuzzy search keyword or partial ticket suffix (e.g. '5329' or '沃尔沃 WAF') for find/read",
        },
        target: {
          type: "string",
          description:
            "Element ref (e.g. e1, m1), partial/full ticket number ('5329'), fuzzy text, or '搜索框' for click/type",
        },
        selector: { type: "string", description: "Optional CSS selector for click/type/wait" },
        text: { type: "string", description: "Text to type (for type) or text to wait for (for wait)" },
        pressEnter: {
          type: "boolean",
          description: "Set true with action='type' to submit/trigger search immediately in one step",
        },
        doubleClick: {
          type: "boolean",
          description: "Set true with action='click' when a grid row requires double-click to open",
        },
        direction: { type: "string", enum: ["down", "up", "top", "bottom"], description: "Scroll direction" },
        waitMs: { type: "number", description: "Wait timeout in ms (default 5000)" },
        path: { type: "string", description: "Workspace-relative PNG path for screenshot" },
      },
      required: ["action"],
    },
  },
  {
    name: "DraftEmail",
    description:
      "Render a formatted corporate support email draft with live HTML preview, one-click rich-text copy, Outlook direct draft launch, and .eml export (X-Unsent: 1). Templates: 'sev-a' (Sev A 中文首响+红色商业影响框), 'sev-b' (Sev B 中文首响), 'sev-c' (Sev C 中文首响), 'convert-en' (英文升级转微软技术团队), 'custom' (通用自定义邮件). Always extract real values from the browser page or user prompt; NEVER copy internal ticket comment boilerplate like '本案例有附件注意查看' or 'OrgId:xxxxx' into the email — analyze and summarize the actual technical issue from the comment (and attachments if read). NEVER fabricate missing info — list missing items in missingFields.",
    parameters: {
      type: "object",
      properties: {
        template: {
          type: "string",
          enum: ["sev-a", "sev-b", "sev-c", "convert-en", "custom"],
          description: "Email template id",
        },
        srNumber: { type: "string", description: "Service request number (e.g. 20261214435062)" },
        caseTitle: { type: "string", description: "Case title for Subject SR_<srNumber>_<caseTitle>" },
        subject: { type: "string", description: "Optional full subject override" },
        to: { type: "string", description: "Recipient email(s), separated by ';'" },
        cc: { type: "string", description: "Additional CC email(s); user's configured default CC is auto-merged" },
        customerName: { type: "string", description: "Customer name for greeting" },
        engineerName: { type: "string", description: "Support engineer name (optional, uses default profile)" },
        severity: { type: "string", description: "Severity level A / B / C (used for convert-en SLA notice)" },
        issueDefinition: {
          type: "string",
          description:
            "Analyzed issue definition / customer description & resource info (omit boilerplate like '本案例有附件注意查看' and 'OrgId:xxxxx')",
        },
        issueScope: { type: "string", description: "Concise case scope summary" },
        initialFeedback: { type: "string", description: "Initial investigation feedback (optional for Sev A/B/C)" },
        msTicketId: { type: "string", description: "Microsoft escalated ticket number (for convert-en)" },
        actionPlan: { type: "string", description: "Optional custom Action Plan override (for convert-en)" },
        body: { type: "string", description: "Plain body content (for custom template)" },
        missingFields: {
          type: "array",
          items: { type: "string" },
          description: "List of fields not found on the page that need human fill-in",
        },
      },
      required: ["template"],
    },
  },
  {
    name: "Debug",
    description:
      "Debug-mode only. Record hypotheses, mark wait_for_repro (stop and ask the user to reproduce), then analyze / fixed / cleanup. Instrumentation must be tagged WANWU_DEBUG and removed in cleanup.",
    parameters: {
      type: "object",
      properties: {
        phase: {
          type: "string",
          enum: ["hypotheses", "wait_for_repro", "analyze", "fixed", "cleanup"],
        },
        hypotheses: { type: "array", items: { type: "string" } },
        notes: { type: "string" },
        waiting: { type: "boolean" },
      },
      required: ["phase"],
    },
  },
  {
    name: "Task",
    description:
      "Run isolated subagents in parallel. explore=read-only, plan=plan-only, coder=edit (propose-only).",
    parameters: {
      type: "object",
      properties: {
        agents: {
          type: "array",
          items: {
            type: "object",
            properties: {
              kind: { type: "string", enum: ["explore", "coder", "plan"] },
              prompt: { type: "string" },
              name: { type: "string" },
            },
            required: ["kind", "prompt"],
          },
        },
        concurrency: { type: "number", description: "Max parallel subagents (1-4)" },
      },
      required: ["agents"],
    },
  },
];
