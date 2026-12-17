import { useCallback, useEffect, useState } from "react";

type ScmFile = { path: string; code: string; staged: boolean };

function splitRelPath(relPath: string): { name: string; dir: string } {
  const normalized = relPath.replace(/\\/g, "/").replace(/^"+|"+$/g, "");
  const idx = normalized.lastIndexOf("/");
  if (idx < 0) return { name: normalized, dir: "" };
  return { name: normalized.slice(idx + 1), dir: normalized.slice(0, idx) };
}

export function SourceControl(props: {
  rootLabel: string;
  onOpenFile: (path: string) => void;
  onCompare: (path: string) => void;
  onDiscarded?: (path: string) => void;
  refreshTick?: number;
}) {
  const [repo, setRepo] = useState(true);
  const [branch, setBranch] = useState("");
  const [files, setFiles] = useState<ScmFile[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [diff, setDiff] = useState("");
  const [history, setHistory] = useState<Array<{ hash: string; subject: string }>>([]);
  const [message, setMessage] = useState("");
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmPath, setConfirmPath] = useState<string | null>(null);
  const [confirmAll, setConfirmAll] = useState(false);

  const refresh = useCallback(() => {
    void window.wanwu.git.changes().then((r) => {
      setRepo(r.repo);
      setBranch(r.branch);
      setFiles(r.files);
    }).catch(() => {
      setRepo(false);
      setBranch("");
      setFiles([]);
    });
  }, []);

  useEffect(() => {
    refresh();
  }, [props.rootLabel, props.refreshTick, refresh]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = window.wanwu.fs.onChanged(() => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => refresh(), 300);
    });
    return () => {
      off();
      if (timer) clearTimeout(timer);
    };
  }, [refresh]);

  useEffect(() => {
    if (selected && !files.some((f) => f.path === selected)) setSelected(null);
  }, [files, selected]);

  useEffect(() => {
    if (!selected) {
      setDiff("");
      setHistory([]);
      return;
    }
    void window.wanwu.git.diff(selected).then(setDiff).catch(() => setDiff(""));
    void window.wanwu.git.log(selected).then(setHistory).catch(() => setHistory([]));
  }, [selected, files]);

  async function stage(file: ScmFile, next: boolean): Promise<void> {
    setBusy(true);
    try {
      const r = await window.wanwu.git.stage([file.path], next);
      setStatus(r.text);
      refresh();
    } finally {
      setBusy(false);
    }
  }

  async function discard(path: string): Promise<void> {
    setBusy(true);
    try {
      const r = await window.wanwu.git.discard(path);
      setStatus(r.text);
      setConfirmPath(null);
      if (r.ok) props.onDiscarded?.(path);
      if (selected === path) setSelected(null);
      refresh();
    } finally {
      setBusy(false);
    }
  }

  async function stageAll(): Promise<void> {
    setBusy(true);
    try {
      const r = await window.wanwu.git.stageAll();
      setStatus(r.text);
      refresh();
    } finally {
      setBusy(false);
    }
  }

  async function discardAll(): Promise<void> {
    setBusy(true);
    try {
      const r = await window.wanwu.git.discardAll();
      setStatus(r.text);
      setConfirmAll(false);
      if (r.ok) {
        for (const file of files) props.onDiscarded?.(file.path);
        setSelected(null);
      }
      refresh();
    } finally {
      setBusy(false);
    }
  }

  async function push(): Promise<void> {
    setBusy(true);
    try {
      const r = await window.wanwu.git.push();
      setStatus(r.text);
    } finally {
      setBusy(false);
    }
  }

  async function pull(): Promise<void> {
    setBusy(true);
    try {
      const r = await window.wanwu.git.pull();
      setStatus(r.text);
      refresh();
    } finally {
      setBusy(false);
    }
  }

  async function commit(): Promise<void> {
    setBusy(true);
    try {
      const r = await window.wanwu.git.commit(message);
      setStatus(r.text);
      if (r.ok) setMessage("");
      refresh();
    } finally {
      setBusy(false);
    }
  }

  if (!repo) {
    return <div className="empty">当前文件夹不是 Git 仓库。文件树上也不会再刷 fatal 报错。</div>;
  }

  const stagedCount = files.filter((f) => f.staged).length;

  return (
    <div className="scm-panel">
      <div className="scm-header">
        <div className="scm-branch-row">
          <span className="scm-branch" title={branch || "当前分支"}>
            {branch || "HEAD"}
          </span>
          <span className="scm-count-pill">
            {files.length} 个更改{stagedCount > 0 ? ` · 已暂存 ${stagedCount}` : ""}
          </span>
        </div>
        <div className="scm-toolbar">
          <button type="button" className="scm-mini-btn" onClick={refresh} disabled={busy} title="刷新更改列表">
            刷新
          </button>
          <button
            type="button"
            className="scm-mini-btn"
            onClick={() => void stageAll()}
            disabled={busy || files.length === 0}
            title="暂存所有更改"
          >
            全部暂存
          </button>
          <button type="button" className="scm-mini-btn" onClick={() => void pull()} disabled={busy} title="拉取远程更新">
            拉取
          </button>
          <button type="button" className="scm-mini-btn" onClick={() => void push()} disabled={busy} title="推送到远程">
            推送
          </button>
          {confirmAll ? (
            <>
              <button
                type="button"
                className="scm-mini-btn danger"
                onClick={() => void discardAll()}
                disabled={busy}
              >
                确定放弃
              </button>
              <button type="button" className="scm-mini-btn" onClick={() => setConfirmAll(false)} disabled={busy}>
                取消
              </button>
            </>
          ) : (
            <button
              type="button"
              className="scm-mini-btn danger-ghost"
              disabled={busy || files.length === 0}
              title="放弃全部更改（未跟踪的文件会被删除）"
              onClick={() => setConfirmAll(true)}
            >
              全部放弃
            </button>
          )}
        </div>
      </div>
      <div className="scm-scroll">
        {files.length === 0 ? <p className="empty">工作区是干净的。</p> : null}
        <ul className="scm-list">
          {files.map((f) => {
            const { name, dir } = splitRelPath(f.path);
            const isConfirming = confirmPath === f.path;
            return (
              <li
                key={f.path}
                className={`scm-row${selected === f.path ? " active" : ""}${isConfirming ? " confirming" : ""}`}
                title={f.path}
              >
                <label className="scm-check" title={f.staged ? "取消暂存" : "暂存此文件"}>
                  <input
                    type="checkbox"
                    checked={f.staged}
                    disabled={busy}
                    onChange={(e) => void stage(f, e.target.checked)}
                    aria-label={f.staged ? `取消暂存 ${f.path}` : `暂存 ${f.path}`}
                  />
                </label>
                <span className={`scm-badge scm-${f.code}`}>{f.code}</span>
                <button
                  type="button"
                  className="scm-path"
                  onClick={() => setSelected(f.path)}
                  onDoubleClick={() => props.onCompare(f.path)}
                  title={`${f.path}（单击预览差异，双击对比）`}
                >
                  <span className="scm-name">{name}</span>
                  {dir ? <span className="scm-dir">{dir}</span> : null}
                </button>
                <div className="scm-row-actions">
                  {isConfirming ? (
                    <>
                      <button
                        type="button"
                        className="scm-act danger"
                        disabled={busy}
                        onClick={() => void discard(f.path)}
                      >
                        确定
                      </button>
                      <button
                        type="button"
                        className="scm-act"
                        disabled={busy}
                        onClick={() => setConfirmPath(null)}
                      >
                        取消
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="scm-act"
                        onClick={() => props.onCompare(f.path)}
                        title="在编辑器中对比差异"
                      >
                        对比
                      </button>
                      <button
                        type="button"
                        className="scm-act"
                        onClick={() => props.onOpenFile(f.path)}
                        title="打开文件"
                      >
                        打开
                      </button>
                      <button
                        type="button"
                        className="scm-act danger-ghost"
                        disabled={busy}
                        onClick={() => setConfirmPath(f.path)}
                        title={f.code === "?" ? "这个文件还没跟踪，放弃会删掉它" : "放弃这个文件的更改"}
                      >
                        放弃
                      </button>
                    </>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
        {selected ? (
          <div className="scm-preview-box">
            <div className="scm-preview-head">
              <span className="scm-preview-title" title={selected}>
                {splitRelPath(selected).name}
              </span>
              <button type="button" className="scm-mini-btn" onClick={() => props.onCompare(selected)}>
                打开对比
              </button>
            </div>
            {diff ? <pre className="scm-diff">{diff}</pre> : <p className="scm-empty-note">没有可显示的文本差异。</p>}
            <ul className="scm-log" aria-label="最近提交">
              {history.length === 0 ? <li className="field-hint">这个文件还没有提交记录。</li> : null}
              {history.map((entry) => (
                <li key={entry.hash}>
                  <span className="scm-hash">{entry.hash}</span>
                  <span className="scm-subject">{entry.subject}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
      <div className="scm-commit">
        <label className="field">
          <span className="field-label">提交说明</span>
          <textarea
            className="scm-commit-input"
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && message.trim() && !busy) {
                e.preventDefault();
                void commit();
              }
            }}
            placeholder="输入提交说明（Ctrl+Enter 提交）"
            rows={3}
          />
        </label>
        <button
          type="button"
          className="btn primary scm-commit-btn"
          disabled={busy || !message.trim()}
          onClick={() => void commit()}
        >
          {stagedCount > 0 ? `提交 (${stagedCount})` : "提交"}
        </button>
        {status ? <p className="field-hint scm-status-msg">{status}</p> : null}
      </div>
    </div>
  );
}
