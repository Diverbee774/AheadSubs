// 纯内存回归：不启动浏览器、不访问网络、不加载模型。
import assert from 'node:assert/strict';
import { createBatcher } from '../src/batcher.ts';
import { addedRange } from '../src/util.ts';
import { buildCues } from '../src/cues.ts';

const tick = () => new Promise((r) => setImmediate(r));
const init = new Uint8Array([1]);
const part = (t0, t1, header = init) => ({ t0, t1, bytes: new Uint8Array([2]), init: header, trackId: 'audio', sourceId: 'main', mime: 'audio/mp4' });
function setup(t = 0, callback) {
  const state = { time: t, jobs: [] };
  state.b = createBatcher({ cfg: { bucketSec: 24, overlapSec: 2, maxBuckets: 40 },
    getTime: () => state.time, onBatch: callback || (async (j) => { state.jobs.push(j); }) });
  return state;
}
assert.deepEqual(addedRange([[10, 20]], [[6, 20]]), [6, 10]);
assert.equal(addedRange([[4, 8]], [[0, 12]]), null, '多段差分不可伪造成单区间');
{
  const x = setup();
  x.b.push(part(0, 22)); await tick();
  assert.equal(x.jobs.length, 0, '不能因90%覆盖抢跑');
  x.b.push(part(22, 24)); await tick();
  assert.equal(x.jobs.length, 1); assert.equal(x.jobs[0].t1, 24);
  x.b.push(part(0, 24)); await tick();
  assert.equal(x.jobs.length, 1, '成功窗口不重复发送');
  assert.equal(x.b.pending(), 0, '只有预卷不能计入待处理队列');
  x.b.dispose();
}
{
  const x = setup(180);
  x.b.push(part(180, 192)); await tick();
  assert.equal(x.jobs[0].t0, 180, '中途起播不伪造168秒音频');
  assert.equal(x.jobs[0].parts[0].t0, 180);
  x.b.dispose();
}
{
  const x = setup();
  x.b.push(part(0, 8)); x.b.push(part(10, 24)); await tick(); await tick();
  assert.deepEqual(x.jobs.map((j) => [j.t0, j.t1]), [[0, 8], [10, 24]], '不拼洞，也不漏掉闭合子段');
  x.b.dispose();
}
{
  const x = setup();
  x.b.push(part(0, 12)); x.b.push(part(12, 24, new Uint8Array([3]))); await tick(); await tick();
  assert.deepEqual(x.jobs.map((j) => [j.t0, j.t1]), [[0, 12], [12, 24]], '不同init分别请求');
  x.b.dispose();
}
{
  let release;
  const x = setup(0, (j) => { x.jobs.push(j); return new Promise((r) => { release = r; }); });
  x.b.push(part(0, 24)); x.b.push(part(24, 48));
  assert.equal(x.jobs.length, 1, '识别单并发');
  x.time = 600; x.b.push(part(600, 624)); release(); await tick();
  assert.equal(x.jobs.length, 2); assert.equal(x.jobs[1].t0, 600, '跳转后跳过旧桶');
  x.b.clearAll(); assert.equal(x.jobs[1].signal.aborted, true, '换源取消旧请求');
  release(); await tick(); x.b.dispose();
}
{
  const lines = buildCues({ segments: [{ start: 22, end: 24, text: '边缘句不丢' }] }, 0, 0, 24, {});
  assert.equal(lines.length, 1, '不再裁掉窗口边缘句');
}
{
  const store = new Map([
    ['pretrans.cfg.v3', JSON.stringify({ llmModel: 'qwen2.5:7b', bucketSec: 10, translate: true })],
    ['pretrans.tune', JSON.stringify({ llmModel: 'qwen2.5:1.5b', bucketSec: 24 })],
  ]);
  globalThis.localStorage = { getItem: (k) => store.get(k) || null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
  const { CFG, setTune, saveCfg } = await import('../src/config.ts');
  assert.equal(CFG.llmModel, 'qwen2.5:1.5b'); assert.equal(CFG.bucketSec, 24);
  setTune({ bucketSec: 30, llmModel: 'qwen2.5:3b' }); saveCfg();
  assert.equal(CFG.llmModel, 'qwen2.5:1.5b', '模型仅为迁移线索，改服务应走GM接口设置');
  assert.equal(CFG.bucketSec, 30);
  assert.equal(JSON.parse(store.get('pretrans.cfg.v3')).llmModel, undefined, '模型不能双份持久化');
  delete globalThis.localStorage;
}
{
  const { mt } = await import('../src/api.ts');
  let calls = 0;
  globalThis.GM_xmlhttpRequest = (opts) => {
    const data = JSON.parse(opts.data);
    const content = ++calls === 1 ? '["只有一条，不能补空冒充两条"]' : '译：' + data.messages.at(-1).content;
    queueMicrotask(() => opts.onload({ status: 200, responseText: JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content } }] }) }));
    return { abort() {} };
  };
  const out = await mt({ server: 'http://example.invalid', model: 'fake', target: '中文', texts: ['A', 'B'] });
  assert.deepEqual(out, ['译：A', '译：B']); assert.equal(calls, 3, '批量缺项必须逐句重取');
  let aborted = 0;
  globalThis.GM_xmlhttpRequest = () => ({ abort() { aborted++; } });
  const c = new AbortController();
  const request = mt({ server: 'http://example.invalid', model: 'fake', target: '中文', texts: ['A'] }, { signal: c.signal });
  c.abort();
  await assert.rejects(request, (e) => e.name === 'AbortError');
  assert.equal(aborted, 1, '取消必须调用真正的GM请求句柄');
  delete globalThis.GM_xmlhttpRequest;
}
console.log('PASS: 1.3 纯内存回归（桶完整性/分段/跳转/取消/边缘句/配置/翻译兜底）');
