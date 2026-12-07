import { dbg, dbgWarn } from './debug.ts';
import { asError } from './types.ts';
import { createAttemptTiming } from './timing.ts';
import type { AppConfig, AudioChunk, InflightJob, Range, WindowJob, TimingSnapshot } from './types.ts';

export type BatcherConfig = Pick<AppConfig, 'bucketSec'> &
  Partial<Pick<AppConfig, 'overlapSec' | 'maxBuckets' | 'asrConcurrency'>>;
export interface ScheduleContext {
  job: WindowJob;
  inflight: WindowJob[];
  active: number;
  concurrency: number;
}
interface Bucket {
  k: number;
  parts: AudioChunk[];
  done: Range[];
  failures: number;
  retryAt: number;
  inflight: BatchToken | null;
}
interface AudioRun {
  start: number;
  end: number;
  trackId: string;
  init: AudioChunk['init'];
  parts: AudioChunk[];
}
interface BatchCandidate extends WindowJob {
  bucket: Bucket;
  parts: AudioChunk[];
  mime: string;
  inputStart: number;
  inputEnd: number;
  final: boolean;
  score: number;
}
interface BatchToken extends BatchCandidate {
  generation: number;
  workerId: number;
  startedAt: number;
  controller: AbortController;
}
export interface BatchJob extends BatchToken { signal: AbortSignal }
interface Worker { id: number; running: boolean; token: BatchToken | null }
interface RequestError extends Error { status?: number; statusCode?: number }
export interface BatcherOptions {
  cfg: BatcherConfig;
  onBatch: (job: BatchJob) => void | Promise<void>;
  getTime: () => number;
  canSchedule?: (context: ScheduleContext) => boolean;
  onError?: (error: Error) => void;
}
export interface BatcherStats {
  pending: number;
  held: number;
  total: number;
  active: number;
  concurrency: number;
  waiting: number;
  cooldownMs: number;
}
export interface Batcher {
  push(chunk: AudioChunk): void;
  reset(t?: number): void;
  clearAll(): void;
  cancelCurrent(): void;
  flush(): void;
  flushAll(): void;
  stats(): BatcherStats;
  inflights(): InflightJob[];
  pending(): number;
  isBusy(): boolean;
  inflight(): (WindowJob & { elapsedMs: number }) | null;
  timing(): TimingSnapshot;
  dispose(): void;
}

const EPS = 0.1; // 媒体时间戳允许的小间隙，不是覆盖率阈值。
const merge = (ranges: Range[]): Range[] => {
  const out: Range[] = [];
  for (const r of ranges.slice().sort((a, b) => a[0] - b[0])) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1] + EPS) last[1] = Math.max(last[1], r[1]);
    else out.push(r.slice() as Range);
  }
  return out;
};
const covered = (ranges: Range[], a: number, b: number) => ranges.some(([s, e]) => s <= a + EPS && e >= b - EPS);

/** 领桶式并发：同步 claim 独占桶，worker 在 await 完成后才归还全局槽。 */
export function createBatcher({ cfg, onBatch, getTime, canSchedule = () => true, onError = () => {} }: BatcherOptions): Batcher {
  const B = cfg.bucketSec;
  const OV = Math.max(0, cfg.overlapSec ?? 2);
  const MAX = cfg.maxBuckets || 40;
  const buckets = new Map<number, Bucket>();
  const timing = createAttemptTiming();
  const workers: Worker[] = Array.from({ length: 4 }, (_, i) => ({ id: i + 1, running: false, token: null }));
  let generation = 0;
  let ended = false;
  let disposed = false;
  let pumping = false;
  let cooldownUntil = 0;
  let rateLimitFailures = 0;

  function concurrency() {
    const n = Number(cfg.asrConcurrency);
    return Number.isFinite(n) ? Math.max(1, Math.min(4, Math.floor(n))) : 1;
  }
  function now() { const t = getTime(); return Number.isFinite(t) ? t : 0; }
  function tokens(): BatchToken[] { return workers.map((w) => w.token).filter((token): token is BatchToken => token !== null); }
  function get(k: number): Bucket {
    let bucket = buckets.get(k);
    if (!bucket) {
      bucket = { k, parts: [], done: [], failures: 0, retryAt: 0, inflight: null };
      buckets.set(k, bucket);
    }
    return bucket;
  }
  function push(chunk: AudioChunk) {
    if (disposed || !Number.isFinite(chunk.t0) || !Number.isFinite(chunk.t1) || chunk.t1 <= chunk.t0 || !chunk.bytes?.byteLength) return;
    const first = Math.max(0, Math.floor(chunk.t0 / B));
    const last = Math.floor((chunk.t1 + OV - 1e-6) / B);
    for (let k = first; k <= last; k++) {
      const b = get(k);
      const a = Math.max(k * B, chunk.t0), z = Math.min((k + 1) * B, chunk.t1);
      if (z > a && covered(b.done, a, z)) continue;
      if (b.parts.some((p) => p.trackId === chunk.trackId && Math.abs(p.t0 - chunk.t0) < 0.001 && Math.abs(p.t1 - chunk.t1) < 0.001)) continue;
      b.parts.push(chunk);
    }
    evict();
    schedule();
  }

  // 绝不把中间有空洞或初始化不同的音频直接拼起来。
  function runs(b: Bucket): AudioRun[] {
    const out: AudioRun[] = [];
    for (const p of b.parts.slice().sort((a, z) => a.t0 - z.t0)) {
      const last = out[out.length - 1];
      if (last && p.trackId === last.trackId && p.init === last.init && p.t0 <= last.end + EPS) {
        // 重复/覆盖的分片不能重复拼字节。
        if (p.t1 <= last.end + 0.001) continue;
        if (p.t0 < last.end - EPS) {
          // 部分重叠还带新尾部：另起请求段，不能连同新尾部一起丢掉。
          out.push({ start: p.t0, end: p.t1, trackId: p.trackId, init: p.init, parts: [p] });
        } else { last.parts.push(p); last.end = Math.max(last.end, p.t1); }
      } else out.push({ start: p.t0, end: p.t1, trackId: p.trackId, init: p.init, parts: [p] });
    }
    return out;
  }

  function candidate(b: Bucket, t: number): BatchCandidate | null {
    const lo = b.k * B, hi = lo + B;
    if (b.inflight || hi <= t) return null; // 过去桶只缓存，不补发历史积压。
    if (b.retryAt > Date.now()) return null;
    const segments = runs(b);
    const tailArrived = segments.some((r) => r.end >= hi - EPS);
    for (const run of segments) {
      const a = Math.max(lo, run.start), z = Math.min(hi, run.end);
      if (z <= a + EPS || (z <= t && !ended) || covered(b.done, a, z)) continue;
      const full = run.start <= lo + EPS && run.end >= hi - EPS;
      // 中途起播/缺前缀：只有桶尾已到、播放点已进入这段才发；不会抢跑半桶。
      const middleStart = run.end >= hi - EPS && (t >= a - EPS || b.done.length > 0);
      const finalTail = ended && z >= t - B && a <= t + EPS;
      // 桶尾已到但中间缺块/换init：分别处理已闭合的连续子段，绝不拼洞或永久漏掉前段。
      const closedRun = tailArrived && run.end < hi - EPS;
      if (!full && !middleStart && !finalTail && !closedRun) continue;
      const parts = run.parts.filter((p) => p.t1 > a - OV + 0.001 && p.t0 < z - 0.001);
      if (!parts.length) continue;
      return { bucket: b, t0: a, t1: z, parts, mime: parts[0].mime,
        inputStart: parts[0].t0, inputEnd: parts[parts.length - 1].t1,
        final: ended, score: a <= t && z > t ? -1 : Math.max(0, a - t) };
    }
    return null;
  }
  function pick(t: number): BatchCandidate | null {
    let best: BatchCandidate | null = null;
    for (const b of buckets.values()) {
      // clearAll 后同编号的新桶也等旧的已取消请求 finally，避免跨 generation 重领。
      if (tokens().some((token) => token.bucket.k === b.k)) continue;
      const job = candidate(b, t);
      if (job && (!best || job.score < best.score)) best = job;
    }
    return best;
  }
  function claim(worker: Worker): BatchToken | null {
    if (disposed || worker.id > concurrency() || tokens().length >= concurrency() || Date.now() < cooldownUntil) return null;
    const job = pick(now());
    if (!job) return null;
    const g = generation;
    const inflight = tokens().map(({ t0, t1 }) => ({ t0, t1 }));
    // gate 只能判定最近候选；被挡住不扫描更远桶绕过 A-T 窗口。
    if (!canSchedule({ job: { t0: job.t0, t1: job.t1 }, inflight, active: inflight.length, concurrency: concurrency() })) return null;
    if (disposed || g !== generation || buckets.get(job.bucket.k) !== job.bucket || job.bucket.inflight ||
        worker.id > concurrency() || tokens().length >= concurrency() || Date.now() < cooldownUntil) return null;
    const token = { ...job, generation, workerId: worker.id, startedAt: performance.now(), controller: new AbortController() };
    // 必须同步、在任何 onBatch/await 之前占住桶和全局槽。
    job.bucket.inflight = token;
    worker.token = token;
    return token;
  }
  async function work(worker: Worker): Promise<void> {
    try {
      while (!disposed && worker.id <= concurrency()) {
        const token = claim(worker);
        if (!token) break; // 没任务就退出，由 push/reset/500ms tick 唤醒，不忙轮询。
        dbg('识别开始', `[${token.t0.toFixed(1)},${token.t1.toFixed(1)}]`, token.parts.length + '块');
        const attempt = timing.start();
        let outcome: 'success' | 'failed' | 'cancelled' = 'cancelled';
        try {
          await onBatch({ ...token, signal: token.controller.signal });
          if (token.generation === generation && !token.controller.signal.aborted) {
            outcome = 'success';
            const b = token.bucket;
            b.done = merge([...b.done, [token.t0, token.t1]]);
            b.failures = 0; b.retryAt = 0;
            if (Date.now() >= cooldownUntil) rateLimitFailures = 0;
            // 只释放已成功区间，await 期间新到且未覆盖的尾部保留。
            b.parts = b.parts.filter((p) => {
              const a = Math.max(b.k * B, p.t0), z = Math.min((b.k + 1) * B, p.t1);
              return z > a + EPS && !covered(b.done, a, z);
            });
          }
        } catch (cause) {
          const e: RequestError = asError(cause);
          if (token.generation === generation && !token.controller.signal.aborted) {
            outcome = 'failed';
            const b = token.bucket;
            b.retryAt = Date.now() + Math.min(8000, 1000 * ++b.failures);
            if (e?.status === 429 || e?.statusCode === 429 || /HTTP\s*429\b|RateLimit|TooManyRequests/i.test(`${e?.name} ${e?.message}`)) {
              const delay = Math.min(30000, 2000 * 2 ** Math.min(rateLimitFailures++, 4));
              cooldownUntil = Math.max(cooldownUntil, Date.now() + delay);
              b.retryAt = Math.max(b.retryAt, cooldownUntil);
            }
            dbgWarn('识别失败', e?.message, e?.name === 'ProviderConfigError' ? '请修改接口设置' : '稍后重试');
            onError(e); // 原 error 交给 root，永久错误仍由 root gate 决定。
          }
        } finally {
          attempt.finish(outcome);
          if (token.bucket.inflight === token) token.bucket.inflight = null;
          if (worker.token === token) worker.token = null;
          evict();
          schedule();
        }
      }
    } finally {
      worker.running = false;
    }
  }
  function schedule() {
    if (disposed || pumping) return;
    pumping = true;
    try {
      for (const worker of workers) {
        if (worker.id > concurrency() || tokens().length >= concurrency()) break;
        if (worker.running) continue;
        worker.running = true;
        void work(worker);
      }
    } finally { pumping = false; }
  }
  function evict() {
    const t = now();
    const held = [...buckets.values()].filter((b) => b.parts.length && !b.inflight);
    const active = [...buckets.values()].filter((b) => b.parts.length && b.inflight).length;
    // 过去的最早先丢；如果全部在未来，保留当前位置附近的数据。
    held.sort((a, b) => {
      const ap = (a.k + 1) * B <= t, bp = (b.k + 1) * B <= t;
      return ap !== bp ? (ap ? -1 : 1) : ap ? a.k - b.k : b.k - a.k;
    });
    const count = Math.max(0, held.length + active - MAX);
    for (const b of held.slice(0, count)) buckets.delete(b.k);
    if (count) dbgWarn('释放旧桶', count + '个');
    // 成功记录也不能无限积累；字节另有 MAX 上限，所有在途桶都受保护。
    if (buckets.size > MAX * 8) {
      for (const [k, b] of buckets) {
        if (!b.parts.length && !b.inflight) buckets.delete(k);
        if (buckets.size <= MAX * 8) break;
      }
    }
  }
  function cancelCurrent() {
    generation += 1;
    for (const token of tokens()) token.controller.abort();
    // 不清 token/inflight；已 abort 但尚未 finally 的请求仍占全局槽。
  }
  function clearAll() {
    cancelCurrent();
    buckets.clear();
    ended = false;
    cooldownUntil = 0; rateLimitFailures = 0;
  }
  function reset(t?: number) {
    ended = false;
    const at = t !== undefined && Number.isFinite(t) ? t : now();
    for (const token of tokens()) if (token.t1 <= at) token.controller.abort();
    schedule();
  }
  function flushAll() { ended = true; schedule(); }
  function stats(): BatcherStats {
    const t = now();
    let pending = 0, held = 0, waiting = 0;
    for (const b of buckets.values()) {
      if (b.parts.length) {
        held++;
        if ((b.k + 1) * B > t && b.parts.some((p) => {
          const a = Math.max(b.k * B, p.t0), z = Math.min((b.k + 1) * B, p.t1);
          return z > a + EPS && !covered(b.done, a, z);
        })) {
          pending++;
          if (!b.inflight) waiting++;
        }
      }
    }
    // pending 含 active 桶；waiting 是未被 worker 领取的未来未完成桶（可尚未 ready）。
    return { pending, held, total: buckets.size, active: tokens().length, concurrency: concurrency(), waiting,
      cooldownMs: Math.max(0, cooldownUntil - Date.now()) };
  }
  function inflights(): InflightJob[] {
    return tokens().sort((a, b) => a.startedAt - b.startedAt || a.workerId - b.workerId).map((token) => ({
      workerId: token.workerId, t0: token.t0, t1: token.t1, elapsedMs: performance.now() - token.startedAt,
      ...(token.controller.signal.aborted ? { cancelled: true } : {}),
    }));
  }
  const timer = setInterval(() => { evict(); schedule(); }, 500);
  timer.unref?.();
  return { push, reset, clearAll, cancelCurrent, flush: flushAll, flushAll, stats, inflights,
    timing: () => timing.snapshot(),
    pending: () => stats().pending, isBusy: () => tokens().length > 0,
    inflight: () => {
      const token = inflights().find((item) => !item.cancelled);
      return token ? { t0: token.t0, t1: token.t1, elapsedMs: token.elapsedMs } : null;
    },
    dispose() { disposed = true; clearInterval(timer); clearAll(); } };
}
