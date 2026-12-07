// Deterministic deferred-Promise tests: no network, model or browser.
import assert from 'node:assert/strict';
import { createTranslationPool } from '../src/translation-pool.ts';
const tick = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const cue = (a) => ({ a, b: a + 2, o: 'line-' + a, z: '' });
function setup(cues, n = 2) {
  const x = { cues, n, time: 0, enabled: true, calls: [], errors: [] };
  x.pool = createTranslationPool({ getCues: () => x.cues, getTime: () => x.time,
    getConcurrency: () => x.n, enabled: () => x.enabled,
    translate: (job) => new Promise((resolve, reject) => x.calls.push({ ...job, resolve, reject })),
    onError: (e) => x.errors.push(e),
  });
  return x;
}
{
  const x = setup(Array.from({ length: 10 }, (_, i) => cue(i * 3)));
  x.pool.wake(); x.pool.wake();
  assert.equal(x.calls.length, 2);
  assert.deepEqual(x.calls.map((c) => c.batch.length), [4, 4], '尽量取满4条而不是急件拆小批');
  assert.equal(new Set(x.calls.flatMap((c) => c.batch)).size, 8, '领取前同步占用，不能重复');
  x.calls[1].resolve(x.calls[1].batch.map(() => '译文')); await tick();
  assert.equal(x.calls.length, 3, '先完成worker立刻再次领任务，不等第一批');
  assert.equal(x.calls[2].batch.length, 2, '不足4条直接发');
  assert.equal(x.calls[0].batch.some((c) => c.z), false, '乱序结果不写错对象');
  x.pool.dispose(); x.calls[0].resolve(x.calls[0].batch.map(() => '迟到')); x.calls[2].resolve(['迟到', '迟到']); await tick();
  assert.equal(x.calls[0].batch.some((c) => c.z), false, '销毁/换会话后不回写旧结果');
}
{
  const x = setup([cue(10)], 3);
  x.pool.wake();
  assert.equal(x.calls.length, 1); assert.equal(x.calls[0].batch.length, 1, '1条也立即发，不凑批');
  x.pool.cancelAll(); x.pool.wake();
  assert.equal(x.calls.length, 1, '取消完成前仍占对象和工作槽');
  x.calls[0].reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); await tick();
  assert.equal(x.calls.length, 2, '取消完成后才能重领');
  x.pool.dispose(); x.calls[1].reject(new Error('abort')); await tick();
}
{
  const nowCue = cue(100), future = cue(103), old = cue(90);
  const x = setup([cue(160), old, future, nowCue], 1); x.time = 101;
  x.pool.wake();
  assert.deepEqual(x.calls[0].batch, [nowCue, future, x.cues[0]], '当前优先、未来按时间、跳过结束字幕');
  x.time = 600; x.cues.push(cue(600)); x.pool.seek(600);
  assert.equal(x.calls[0].signal.aborted, true);
  assert.equal(x.calls.length, 1);
  x.calls[0].reject(new Error('aborted')); await tick();
  assert.equal(x.calls[1].batch[0].a, 600, '快进后下一次领取新位置');
  x.pool.dispose(); x.calls[1].resolve(['迟到']); await tick();
}
{
  const x = setup(Array.from({ length: 20 }, (_, i) => cue(i * 3)), 3);
  x.pool.wake(); assert.equal(x.calls.length, 3);
  x.n = 1;
  x.calls[1].resolve(x.calls[1].batch.map(() => '译')); await tick();
  x.calls[2].resolve(x.calls[2].batch.map(() => '译')); await tick();
  assert.equal(x.calls.length, 3, '降低并发后不再补额外槽');
  x.calls[0].resolve(x.calls[0].batch.map(() => '译')); await tick();
  assert.equal(x.calls.length, 4); assert.equal(x.pool.status().active, 1);
  x.pool.dispose(); x.calls[3].reject(new Error('abort')); await tick();
}
{
  const x = setup([cue(0), cue(3)], 2); x.pool.wake();
  x.calls[0].reject(new Error('HTTP 429')); await tick();
  assert.ok(x.pool.status().cooldownMs > 0);
  assert.equal(x.pool.status().last.kind, 'failed');
  assert.equal(x.calls.length, 1, '429后全翻译池冷却，不立即换worker重打');
  assert.equal(x.pool.pending(), 2);
  x.pool.dispose();
}
console.log('PASS: 翻译工作池原子领4条/不足即发/动态并发/乱序/取消与快进/429冷却');
