import assert from 'node:assert/strict';
import { createBatcher } from '../src/batcher.ts';

// No network/browser/model, real sleeps or real intervals: controlled promises + clock/tick.
const originalNow = Date.now;
const originalInterval = globalThis.setInterval;
const originalClear = globalThis.clearInterval;
let clock = 100000;
const intervals = new Set();
Date.now = () => clock;
globalThis.setInterval = (fn, ms) => {
  assert.equal(ms, 500);
  const timer = { fn, unref() {} };
  intervals.add(timer);
  return timer;
};
globalThis.clearInterval = (timer) => intervals.delete(timer);
const drain = async () => { for (let i = 0; i < 16; i++) await Promise.resolve(); };
const init = new Uint8Array([0]);
const fixtures = [];
function fixture(options = {}) {
  let time = options.time ?? 0;
  const calls = [], errors = [], gates = [];
  const cfg = { bucketSec: 10, overlapSec: 0, maxBuckets: 40, ...options.cfg };
  const pool = createBatcher({
    cfg, getTime: () => time,
    canSchedule: (context) => { gates.push(context); return options.gate?.(context) ?? true; },
    onError: (error) => { errors.push(error); options.onError?.(error); },
    onBatch: (job) => {
      let resolve, reject;
      const promise = new Promise((a, b) => { resolve = a; reject = b; });
      calls.push({ job, resolve, reject });
      options.onBatch?.(job, pool);
      return promise;
    },
  });
  const f = {
    pool, cfg, calls, errors, gates,
    push(t0, t1, extra = {}) { pool.push({ t0, t1, init, trackId: 'a', bytes: new Uint8Array([1]), mime: 'audio/mp4', ...extra }); },
    seek(t) { time = t; pool.reset(t); },
    tick() { for (const timer of [...intervals]) timer.fn(); },
  };
  fixtures.push(f);
  return f;
}
const tests = [];
function test(name, fn) { tests.push([name, fn]); }

test('dynamic 1..4 pool, nearest-first atomic claims and lowering without oversubscription', async () => {
  let allow = false;
  const f = fixture({ gate: () => allow, cfg: { asrLeadHighSec: 0 } });
  for (const t of [50, 20, 0, 40, 10, 30]) f.push(t, t + 10);
  allow = true; f.pool.reset();
  assert.deepEqual(f.calls.map((x) => x.job.t0), [0]);
  assert.equal(f.pool.stats().concurrency, 1);
  f.cfg.asrConcurrency = 99; f.pool.reset();
  assert.deepEqual(f.calls.map((x) => x.job.t0), [0, 10, 20, 30]);
  assert.equal(new Set(f.pool.inflights().map((x) => x.workerId)).size, 4);
  assert.equal(f.pool.stats().active, 4);
  assert.equal(f.pool.stats().waiting, 2);
  assert.equal(f.gates.at(-1).inflight.length, 3);
  assert.deepEqual(f.pool.inflight().t0, 0);
  f.cfg.asrConcurrency = 2;
  f.calls[0].resolve(); await drain();
  assert.equal(f.calls.length, 4);
  f.calls[1].resolve(); await drain();
  assert.equal(f.calls.length, 4);
  f.calls[2].resolve(); await drain();
  assert.equal(f.calls.length, 5);
  assert.equal(f.calls[4].job.t0, 40);
  assert.equal(f.pool.stats().active, 2);
  f.calls[3].resolve(); await drain();
  assert.equal(f.calls[5].job.t0, 50);
  f.calls[4].resolve(); f.calls[5].resolve(); await drain();
  assert.equal(f.pool.stats().held, 0);
  assert.equal(f.pool.stats().active, 0);
  f.cfg.asrConcurrency = 0; assert.equal(f.pool.stats().concurrency, 1);
  f.cfg.asrConcurrency = NaN; assert.equal(f.pool.stats().concurrency, 1);
});

test('gate gets selected job before reserve; blocked nearest never bypassed; no idle spin', async () => {
  const f = fixture({ cfg: { asrConcurrency: 4 }, gate: () => false });
  f.push(20, 30); f.push(0, 10); f.push(10, 20);
  f.gates.length = 0;
  f.pool.reset();
  assert.ok(f.gates.length > 0 && f.gates.every((x) => x.job.t0 === 0 && x.active === 0));
  const count = f.gates.length;
  await drain();
  assert.equal(f.gates.length, count, 'idle workers must not queue microtask polling');
  assert.equal(f.calls.length, 0);
  assert.equal(f.pool.stats().waiting, 3);
});

test('same worker is non-reentrant when onBatch synchronously pushes/resets', async () => {
  let f;
  f = fixture({ cfg: { asrConcurrency: 4 }, onBatch: () => { if (f) { f.pool.reset(); f.push(0, 10); } } });
  f.push(0, 10);
  for (let i = 0; i < 10; i++) { f.pool.reset(); f.tick(); }
  assert.equal(f.calls.length, 1);
  assert.equal(f.pool.stats().active, 1);
});

test('different init, holes and late tails remain sequential within one bucket', async () => {
  let allow = false;
  const a = new Uint8Array([2]), b = new Uint8Array([3]);
  const f = fixture({ cfg: { asrConcurrency: 4 }, gate: () => allow });
  f.push(0, 3, { init: a }); f.push(5, 7, { init: a }); f.push(7, 10, { init: b });
  allow = true; f.pool.reset();
  assert.equal(f.calls.length, 1);
  assert.deepEqual([f.calls[0].job.t0, f.calls[0].job.t1], [0, 3]);
  f.push(3, 5, { init: a }); // arrived while first run was already in flight
  f.calls[0].resolve(); await drain();
  assert.equal(f.calls.length, 2);
  assert.deepEqual([f.calls[1].job.t0, f.calls[1].job.t1], [3, 7]);
  assert.equal(f.calls[1].job.parts.length, 2);
  assert.ok(f.calls[1].job.parts.every((p) => p.init === a));
  f.calls[1].resolve(); await drain();
  assert.equal(f.calls.length, 3);
  assert.deepEqual([f.calls[2].job.t0, f.calls[2].job.t1], [7, 10]);
  assert.equal(f.calls[2].job.parts[0].init, b);
  f.calls[2].resolve(); await drain();
  assert.equal(f.pool.stats().held, 0);
  f.push(0, 3, { init: a }); f.push(3, 7, { init: a }); f.push(7, 10, { init: b });
  assert.equal(f.calls.length, 3, 'successful real intervals are not requested again');
});

test('partial-overlap tail is retained rather than concatenated or dropped', async () => {
  let allow = false;
  const f = fixture({ cfg: { asrConcurrency: 4 }, gate: () => allow });
  f.push(0, 6); f.push(4, 10);
  allow = true; f.pool.reset();
  assert.equal(f.calls[0].job.parts.length, 1);
  f.calls[0].resolve(); await drain();
  assert.deepEqual([f.calls[1].job.t0, f.calls[1].job.t1], [4, 10]);
  assert.equal(f.calls[1].job.parts.length, 1);
  f.calls[1].resolve(); await drain();
  assert.equal(f.pool.stats().held, 0);
});

test('reset cancels only fully expired requests and preserves future success/done', async () => {
  const f = fixture({ cfg: { asrConcurrency: 3 } });
  f.push(0, 10); f.push(10, 20); f.push(20, 30); f.push(30, 40);
  f.seek(10);
  assert.equal(f.calls[0].job.signal.aborted, true);
  assert.equal(f.calls[1].job.signal.aborted, false);
  assert.equal(f.calls[2].job.signal.aborted, false);
  assert.equal(f.pool.stats().active, 3, 'abort does not return the slot');
  assert.equal(f.calls.length, 3);
  assert.equal(f.pool.inflights()[0].cancelled, true);
  assert.equal(f.pool.inflight().t0, 10);
  f.calls[0].resolve(); await drain();
  assert.equal(f.calls[3].job.t0, 30);
  f.calls[1].resolve(); f.calls[2].resolve(); f.calls[3].resolve(); await drain();
  f.seek(0);
  assert.equal(f.calls[4].job.t0, 0, 'cancelled expired interval was not marked done');
  f.calls[4].resolve(); await drain();
  f.push(10, 20); f.push(20, 30);
  assert.equal(f.calls.length, 5, 'future success survived reset');
});

test('cancelCurrent and clearAll abort all generations but keep slots until finally', async () => {
  const f = fixture({ cfg: { asrConcurrency: 2 } });
  f.push(0, 10); f.push(10, 20); f.push(20, 30);
  f.pool.cancelCurrent();
  assert.ok(f.calls.every((x) => x.job.signal.aborted));
  assert.equal(f.pool.stats().active, 2);
  assert.equal(f.pool.inflight(), null);
  f.pool.clearAll(); f.push(0, 10); f.push(30, 40);
  assert.equal(f.calls.length, 2);
  f.calls[0].resolve(); await drain();
  assert.equal(f.calls[2].job.t0, 0);
  assert.equal(f.pool.stats().active, 2);
  f.pool.clearAll();
  assert.ok(f.calls.every((x) => x.job.signal.aborted));
  f.calls[1].reject(new Error('late aborted failure')); f.calls[2].resolve(); await drain();
  assert.equal(f.pool.stats().active, 0);
  assert.equal(f.errors.length, 0);
  assert.equal(f.pool.stats().total, 0);
});

test('past-only bounded cache and eviction protect every inflight bucket', async () => {
  const f = fixture({ time: 30, cfg: { maxBuckets: 2, asrConcurrency: 2 } });
  f.push(0, 10); f.push(10, 20); f.push(20, 30);
  f.pool.flushAll();
  assert.equal(f.calls.length, 0, 'even flush does not request past buckets');
  assert.equal(f.pool.stats().held, 2);
  f.push(30, 40); f.push(40, 50);
  assert.equal(f.pool.stats().active, 2);
  for (let t = 50; t < 120; t += 10) f.push(t, t + 10);
  assert.equal(f.pool.stats().held, 2);
  f.calls[0].resolve(); f.calls[1].resolve(); await drain();
  assert.equal(f.calls.length, 2, 'eviction did not delete then resurrect an inflight bucket');
  f.push(30, 40); f.push(40, 50);
  assert.equal(f.calls.length, 2);
});

test('HTTP429 globally cools every worker at 2/4/8/16/30 seconds, preserving original errors', async () => {
  const f = fixture({ cfg: { asrConcurrency: 2 } });
  f.push(0, 10); f.push(10, 20); f.push(20, 30);
  let failed = f.calls[0];
  for (const seconds of [2, 4, 8, 16, 30, 30]) {
    const error = new Error('HTTP429: too many requests');
    failed.reject(error); await drain();
    assert.equal(f.errors.at(-1), error);
    assert.equal(f.pool.stats().cooldownMs, seconds * 1000);
    const count = f.calls.length;
    if (seconds === 2) { f.calls[1].resolve(); await drain(); }
    assert.equal(f.calls.length, count, 'peer success may not bypass global cooldown');
    clock += seconds * 1000 - 1; f.tick(); await drain();
    assert.equal(f.calls.length, count);
    clock += 1; f.tick(); await drain();
    assert.ok(f.calls.length > count, 'tick resumes after cooldown');
    failed = f.calls[count];
  }
});

test('ordinary errors retry only their bucket; root gate can latch permanent errors', async () => {
  let permanent = false;
  const f = fixture({ cfg: { asrConcurrency: 2 }, gate: () => !permanent,
    onError: (e) => { if (e.name === 'ProviderConfigError') permanent = true; } });
  f.push(0, 10); f.push(10, 20); f.push(20, 30);
  const error = new Error('temporary');
  f.calls[0].reject(error); await drain();
  assert.equal(f.calls[2].job.t0, 20, 'other ready bucket is not globally delayed');
  assert.equal(f.errors[0], error);
  const permanentError = new Error('bad key'); permanentError.name = 'ProviderConfigError';
  f.calls[1].reject(permanentError); await drain();
  f.calls[2].resolve(); await drain();
  clock += 60000; f.tick(); await drain();
  assert.equal(f.calls.length, 3, 'retry does not override root permanent-error gate');
});

test('dispose clears interval and cancels without restarting; push after dispose is ignored', async () => {
  const f = fixture({ cfg: { asrConcurrency: 2 } });
  f.push(0, 10); f.push(10, 20);
  const count = intervals.size;
  f.pool.dispose();
  assert.equal(intervals.size, count - 1);
  assert.ok(f.pool.inflights().every((x) => x.cancelled));
  f.push(20, 30); f.pool.reset();
  f.calls[0].resolve(); f.calls[1].resolve(); await drain();
  assert.equal(f.calls.length, 2);
  assert.equal(f.pool.stats().active, 0);
});

try {
  for (const [name, fn] of tests) {
    clock = 100000;
    try {
      await fn();
      console.log('PASS', name);
    } finally {
      for (const f of fixtures.splice(0)) {
        f.pool.dispose();
        for (const call of f.calls) call.resolve();
      }
      await drain();
      assert.equal(intervals.size, 0, 'test leaked an interval');
    }
  }
  console.log(`\n${tests.length} worker-pool tests passed (pure memory).`);
} finally {
  Date.now = originalNow;
  globalThis.setInterval = originalInterval;
  globalThis.clearInterval = originalClear;
}
