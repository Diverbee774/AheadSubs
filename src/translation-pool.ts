import { dbg, dbgWarn } from './debug.ts';
import { asError } from './types.ts';
import { createAttemptTiming } from './timing.ts';
import type { AttemptResult, Cue, PoolStatus, TranslationError, TranslationJob, WindowJob, TimingSnapshot } from './types.ts';

export interface TranslationRequest {
  batch: Cue[];
  signal: AbortSignal;
  workerId: number;
}
export interface TranslationPoolOptions {
  getCues: () => Cue[];
  getTime: () => number;
  getConcurrency?: () => number;
  enabled: () => boolean;
  translate: (job: TranslationRequest) => string[] | Promise<string[]>;
  onCommit?: (batch: Cue[]) => void;
  onError?: (error: Error) => void;
}
export interface TranslationPool {
  wake(): void;
  seek(at?: number, nearSec?: number): void;
  cancelAll(): void;
  status(): PoolStatus;
  timing(): TimingSnapshot;
  inflights(): TranslationJob[];
  pending(): number;
  resetRetries(): void;
  clearHistory(): void;
  dispose(): void;
}
interface TranslationToken extends WindowJob {
  batch: Cue[];
  generation: number;
  workerId: number;
  startedAt: number;
  controller: AbortController;
}
interface Worker { id: number; running: boolean; token: TranslationToken | null }
interface Retry { count: number; at: number }
interface RequestError extends Error { status?: number }

/** 独立翻译工作池：一次原子领取最多4条，所有已领取对象在finally前保持占用。 */
export function createTranslationPool({ getCues, getTime, getConcurrency = () => 1, enabled,
  translate, onCommit = () => {}, onError = () => {} }: TranslationPoolOptions): TranslationPool {
  const workers: Worker[] = Array.from({ length: 4 }, (_, i) => ({ id: i + 1, running: false, token: null }));
  const reserved = new Set<Cue>();
  const timing = createAttemptTiming();
  let retries = new WeakMap<Cue, Retry>();
  let generation = 0, disposed = false, pumping = false;
  let last: AttemptResult | null = null;
  let error: TranslationError | null = null;
  let cooldownUntil = 0, rateFailures = 0;
  const tokens = (): TranslationToken[] => workers.map((w) => w.token).filter((token): token is TranslationToken => token !== null);
  const limit = () => Math.max(1, Math.min(4, Math.floor(Number(getConcurrency()) || 1)));
  const time = () => { const t = getTime(); return Number.isFinite(t) ? t : 0; };
  function eligible(c: Cue, t: number) {
    const retry = retries.get(c);
    return !c.z && c.b > t && (retry?.count || 0) < 3 && (retry?.at || 0) <= Date.now() && !reserved.has(c);
  }
  function candidates() {
    const t = time();
    return getCues().filter((c) => eligible(c, t)).sort((a, b) => {
      const ac = a.a <= t && a.b > t, bc = b.a <= t && b.b > t;
      if (ac !== bc) return ac ? -1 : 1;
      return ac ? Math.abs((a.a + a.b) / 2 - t) - Math.abs((b.a + b.b) / 2 - t) : a.a - b.a;
    });
  }
  function claim(worker: Worker): TranslationToken | null {
    if (disposed || !enabled() || worker.id > limit() || tokens().length >= limit() || Date.now() < cooldownUntil) return null;
    const batch = candidates().slice(0, 4);
    if (!batch.length) return null;
    const token = { batch, generation, workerId: worker.id, startedAt: performance.now(),
      t0: Math.min(...batch.map((c) => c.a)), t1: Math.max(...batch.map((c) => c.b)),
      controller: new AbortController() };
    for (const c of batch) reserved.add(c); // 同步占用，下一工作循环不能领到这些对象。
    worker.token = token;
    return token;
  }
  async function work(worker: Worker): Promise<void> {
    try {
      while (!disposed && worker.id <= limit()) {
        const token = claim(worker);
        if (!token) break;
        dbg('翻译开始', '#' + worker.id, token.batch.length + '句', `[${token.t0.toFixed(1)},${token.t1.toFixed(1)}]`);
        const attempt = timing.start();
        let outcome: 'success' | 'failed' | 'cancelled' = 'cancelled';
        try {
          const zh = await translate({ batch: token.batch, signal: token.controller.signal, workerId: worker.id });
          if (disposed || token.generation !== generation || token.controller.signal.aborted) continue;
          if (!Array.isArray(zh) || zh.length !== token.batch.length || zh.some((s) => typeof s !== 'string' || !s.trim())) {
            throw new Error('译文数量/格式不符');
          }
          outcome = 'success';
          token.batch.forEach((c, i) => { c.z = zh[i].trim(); retries.delete(c); });
          last = { kind: 'success', count: token.batch.length, ms: performance.now() - token.startedAt, at: Date.now() };
          if (Date.now() >= cooldownUntil) rateFailures = 0;
          dbg('翻译完成', '#' + worker.id, token.batch.length + '句', Math.round(last.ms) + 'ms');
          onCommit(token.batch);
        } catch (cause) {
          const e: RequestError = asError(cause);
          if (disposed || token.generation !== generation || token.controller.signal.aborted) continue;
          outcome = 'failed';
          if (e.name !== 'ProviderChangedError') {
            for (const c of token.batch) {
              const count = (retries.get(c)?.count || 0) + 1;
              retries.set(c, { count, at: Date.now() + count * 1500 });
            }
            if (e?.status === 429 || /HTTP\s*429\b|RateLimit|TooManyRequests/i.test(`${e?.name} ${e?.message}`)) {
              cooldownUntil = Math.max(cooldownUntil, Date.now() + Math.min(30000, 2000 * 2 ** Math.min(rateFailures++, 4)));
            }
            error = { message: e.message || String(e), at: Date.now(), t0: token.t0, t1: token.t1,
              ms: performance.now() - token.startedAt };
            last = { kind: 'failed', count: token.batch.length, ms: error.ms, at: error.at };
            dbgWarn('翻译失败', '#' + worker.id, error.message, '最多重试2次');
          }
          onError(e);
        } finally {
          attempt.finish(outcome);
          for (const c of token.batch) reserved.delete(c);
          if (worker.token === token) worker.token = null;
          wake();
        }
      }
    } finally { worker.running = false; }
  }
  function wake() {
    if (disposed || pumping) return;
    pumping = true;
    try {
      for (const worker of workers) {
        if (worker.id > limit() || tokens().length >= limit()) break;
        if (worker.running) continue;
        worker.running = true;
        void work(worker);
      }
    } finally { pumping = false; }
  }
  function cancelAll() {
    generation++;
    for (const token of tokens()) token.controller.abort();
    // 不清token或reserved，等待实际Promise结束后释放，避免超并发/重领。
  }
  function seek(at = time(), nearSec = 24) {
    for (const token of tokens()) {
      if (token.controller.signal.aborted) continue;
      if (token.batch.some((c) => c.b > at && c.a < at + nearSec)) continue;
      token.controller.abort();
      last = { kind: 'cancelled', count: token.batch.length, ms: performance.now() - token.startedAt,
        at: Date.now(), message: '跳转后取消旧位置翻译' };
      dbg('跳转：取消旧翻译', '#' + token.workerId, `[${token.t0.toFixed(1)},${token.t1.toFixed(1)}]`);
    }
    wake();
  }
  function inflights(): TranslationJob[] {
    return tokens().map((token) => ({ workerId: token.workerId, t0: token.t0, t1: token.t1,
      count: token.batch.length, elapsedMs: performance.now() - token.startedAt,
      ...(token.controller.signal.aborted ? { cancelled: true } : {}) }));
  }
  function pending() {
    const t = time();
    return getCues().filter((c) => !c.z && c.b > t && (retries.get(c)?.count || 0) < 3).length;
  }
  function status(): PoolStatus {
    const jobs = inflights();
    return { active: jobs.length, concurrency: limit(), inflights: jobs,
      inflight: jobs.find((j) => !j.cancelled) || null,
      pending: pending(), last, error, cooldownMs: Math.max(0, cooldownUntil - Date.now()) };
  }
  const timer = setInterval(wake, 500);
  timer.unref?.();
  return { wake, seek, cancelAll, status, inflights, pending, timing: () => timing.snapshot(),
    resetRetries() { retries = new WeakMap<Cue, Retry>(); cooldownUntil = 0; rateFailures = 0; },
    clearHistory() { last = null; error = null; },
    dispose() { disposed = true; clearInterval(timer); cancelAll(); } };
}
