import type { FetchLike } from "./types.js";

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

export interface FetchRetryOptions {
  /** Per-attempt timeout (default 60s, env WANWU_HTTP_TIMEOUT_MS). */
  timeoutMs?: number;
  /** Max retries after the first attempt (default 3, env WANWU_HTTP_RETRIES). */
  retries?: number;
  /** Backoff base ms (default 1000, env WANWU_HTTP_RETRY_BASE_MS — tests use 1). */
  retryBaseMs?: number;
  /** Caller cancellation — abort from here never retries. */
  signal?: AbortSignal;
}

function envNumber(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error("aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function parseRetryAfterMs(res: Response): number | undefined {
  const raw = res.headers.get("retry-after")?.trim();
  if (!raw) return undefined;
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs >= 0) {
    return Math.min(secs * 1000, 60_000);
  }
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    return delta > 0 ? Math.min(delta, 60_000) : 0;
  }
  return undefined;
}

/** Read next chunk from a ReadableStream with caller abort + per-chunk idle timeout. */
export async function readStreamChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  opts?: { signal?: AbortSignal; idleTimeoutMs?: number },
): Promise<{ done: boolean; value?: Uint8Array }> {
  if (opts?.signal?.aborted) {
    await reader.cancel().catch(() => undefined);
    throw opts.signal.reason instanceof Error ? opts.signal.reason : new Error("aborted");
  }
  const idleMs = opts?.idleTimeoutMs ?? envNumber("WANWU_STREAM_IDLE_MS", 90_000);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await new Promise<{ done: boolean; value?: Uint8Array }>((resolve, reject) => {
      if (idleMs > 0) {
        timer = setTimeout(() => {
          void reader.cancel().catch(() => undefined);
          reject(new Error(`stream idle timeout after ${idleMs}ms`));
        }, idleMs);
      }
      if (opts?.signal) {
        onAbort = () => {
          void reader.cancel().catch(() => undefined);
          reject(opts.signal?.reason instanceof Error ? opts.signal.reason : new Error("aborted"));
        };
        opts.signal.addEventListener("abort", onAbort, { once: true });
      }
      reader.read().then(resolve, reject);
    });
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort && opts?.signal) opts.signal.removeEventListener("abort", onAbort);
  }
}

function backoffMs(attempt: number, base: number): number {
  const jitter = Math.floor(Math.random() * base * 0.5);
  return Math.min(base * 2 ** attempt + jitter, 30_000);
}

/**
 * fetch with per-attempt timeout + exponential backoff on 429/5xx and
 * network errors. Caller aborts and non-retryable statuses return at once.
 * Retry wraps only the initial request — once a response arrives (including
 * SSE streams), the caller owns the body.
 */
export async function fetchWithRetry(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  opts?: FetchRetryOptions,
): Promise<Response> {
  const retries = opts?.retries ?? envNumber("WANWU_HTTP_RETRIES", 3);
  const timeoutMs = opts?.timeoutMs ?? envNumber("WANWU_HTTP_TIMEOUT_MS", 60_000);
  const base = opts?.retryBaseMs ?? envNumber("WANWU_HTTP_RETRY_BASE_MS", 1000);

  let attempt = 0;
  for (;;) {
    if (opts?.signal?.aborted) {
      throw opts.signal.reason instanceof Error ? opts.signal.reason : new Error("aborted");
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error(`request timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    const onCallerAbort = () => {
      controller.abort(
        opts?.signal?.reason instanceof Error ? opts.signal.reason : new Error("aborted"),
      );
    };
    opts?.signal?.addEventListener("abort", onCallerAbort, { once: true });

    try {
      const res = await fetchImpl(url, { ...init, signal: controller.signal });
      if (!res.ok && RETRYABLE_STATUS.has(res.status) && attempt < retries) {
        const retryAfter = res.status === 429 ? parseRetryAfterMs(res) : undefined;
        await res.arrayBuffer().catch(() => undefined); // drain before retry
        await sleep(retryAfter ?? backoffMs(attempt, base), opts?.signal);
        attempt += 1;
        continue;
      }
      return res;
    } catch (err) {
      if (opts?.signal?.aborted) throw err;
      if (attempt >= retries) throw err;
      await sleep(backoffMs(attempt, base), opts?.signal);
      attempt += 1;
    } finally {
      clearTimeout(timer);
      opts?.signal?.removeEventListener("abort", onCallerAbort);
    }
  }
}
