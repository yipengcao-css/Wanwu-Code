import { send } from "./jsonRpcStdio.js";

export interface HostBrowserRequest {
  action: string;
  url?: string;
  target?: string;
  query?: string;
  text?: string;
  selector?: string;
  direction?: string;
  waitMs?: number;
  pressEnter?: boolean;
  doubleClick?: boolean;
  path?: string;
}

export interface HostBrowserResponse {
  ok: boolean;
  text: string;
}

type PendingCall = {
  resolve: (res: HostBrowserResponse) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
};

const pending = new Map<number, PendingCall>();
let nextId = 2_000_000;
let hostEnabled = false;

export function setHostBrowserEnabled(enabled: boolean): void {
  hostEnabled = enabled;
}

export function isHostBrowserEnabled(): boolean {
  return hostEnabled && process.env.WANWU_ACP_STDIO === "1";
}

export function resolveHostBrowserResponse(
  id: number,
  result?: unknown,
  errorMessage?: string,
): boolean {
  const entry = pending.get(id);
  if (!entry) return false;
  pending.delete(id);
  clearTimeout(entry.timer);
  if (errorMessage) {
    entry.resolve({ ok: false, text: errorMessage });
    return true;
  }
  const obj = result && typeof result === "object" ? (result as Record<string, unknown>) : {};
  entry.resolve({
    ok: obj.ok !== false,
    text: typeof obj.text === "string" ? obj.text : JSON.stringify(result ?? {}),
  });
  return true;
}

export function callHostBrowser(
  params: HostBrowserRequest,
  timeoutMs = 30_000,
): Promise<HostBrowserResponse> {
  if (!isHostBrowserEnabled()) {
    return Promise.resolve({
      ok: false,
      text: "桌面端内置浏览器桥接未连接（host/browser unavailable）",
    });
  }
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      resolve({ ok: false, text: `内置浏览器操作超时（${Math.round(timeoutMs / 1000)}s）：${params.action}` });
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    send({
      jsonrpc: "2.0",
      id,
      method: "host/browser",
      params,
    });
  });
}
