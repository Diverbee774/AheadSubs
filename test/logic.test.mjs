import assert from 'node:assert';
import { addedRange } from '../src/util.ts';
import { createBatcher } from '../src/batcher.ts';
import { buildCues } from '../src/cues.ts';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- addedRange ----------
const cases = [
  { name: '首个区间', before: [], after: [[0, 6]], want: [0, 6] },
  { name: '尾部追加', before: [[0, 100]], after: [[0, 106]], want: [100, 106] },
  { name: '回填空洞', before: [[0, 100], [200, 300]], after: [[0, 106], [200, 300]], want: [100, 106] },
  { name: '跳转后新段', before: [[0, 100]], after: [[0, 100], [400, 406]], want: [400, 406] },
  { name: '第二段尾部', before: [[0, 100], [200, 300]], after: [[0, 100], [200, 306]], want: [300, 306] },
  { name: '无增长', before: [[0, 100]], after: [[0, 100]], want: null },
];
for (const c of cases) {
  const got = addedRange(c.before, c.after);
  const ok = c.want === null ? got === null : got && Math.abs(got[0] - c.want[0]) < 1e-6 && Math.abs(got[1] - c.want[1]) < 1e-6;
  console.log((ok ? 'PASS' : 'FAIL') + '  addedRange · ' + c.name);
  assert.ok(ok, c.name);
}

// ---------- 桶模型 ----------
{
  const jobs = [];
  let now = 0;
  const b = createBatcher({
    cfg: { bucketSec: 12, maxBuckets: 40, minCover: 0.9 },
    getTime: () => now,
    onBatch: async (job) => { jobs.push(job); },
  });
  const chunk = (t0, t1) => b.push({ bytes: new Uint8Array([1]), mime: 'audio/mp4', t0, t1 });

  // 只有 4 秒（不足一半）-> 先不发
  chunk(0, 4);
  await sleep(300);
  console.log('PASS  桶模型 · 数据不足 ->', jobs.length === 0 ? '不发' : '发了');
  assert.equal(jobs.length, 0, '不足一半不应发送');

  // 补齐 -> 满桶 [0,12)
  for (let t = 4; t < 12; t += 4) chunk(t, t + 4);
  await sleep(400);
  const j0 = jobs.find((j) => j.t0 === 0 && j.t1 === 12);
  console.log('PASS  桶模型 · 满桶 ->', j0 ? `${j0.parts.length} 块` : '无');
  assert.ok(j0, '满桶应发送');
  assert.equal(j0.parts.length, 3);

  // 重复推同一段不应重复发
  const before = jobs.length;
  for (let t = 0; t < 12; t += 4) chunk(t, t + 4);
  await sleep(250);
  console.log('PASS  桶模型 · 重复块去重 ->', jobs.length === before ? '未重复' : '重复了');
  assert.equal(jobs.length, before, '重复块不应重复发送');
}

// ---------- 播放头与数据错位时，仍挑最近的桶 ----------
{
  const jobs = [];
  const b = createBatcher({
    cfg: { bucketSec: 12, maxBuckets: 40, minCover: 0.9 },
    getTime: () => 0,                       // 播放头在 0
    onBatch: async (job) => { jobs.push(job); },
  });
  for (let t = 24; t < 36; t += 4) {
    b.push({ bytes: new Uint8Array([1]), mime: 'audio/mp4', t0: t, t1: t + 4 });
  }
  await sleep(400);
  console.log('PASS  桶模型 · 错位取最近 ->', jobs[0] ? `[${jobs[0].t0},${jobs[0].t1}]` : '无');
  assert.ok(jobs[0], '应该发送 24 秒处的桶');
  assert.equal(jobs[0].t0, 24);
}

// ---------- 从中间开始播：前面的音频永远拿不到 ----------
{
  const jobs = [];
  let now = 180;
  const b = createBatcher({
    cfg: { bucketSec: 24, maxBuckets: 40, minCover: 0.9 },
    getTime: () => now,
    onBatch: async (job) => { jobs.push(job); },
  });
  // 播放器从 180 秒开始缓冲（之前的分片永远不会有）
  for (let t = 180; t < 192; t += 4) {
    b.push({ bytes: new Uint8Array([1]), mime: 'audio/mp4', t0: t, t1: t + 4 });
  }
  await sleep(400);
  console.log('PASS  桶模型 · 中途起播 ->', jobs[0] ? `[${jobs[0].t0},${jobs[0].t1}]` : '无');
  assert.ok(jobs[0], '应该发出包含 180 秒的桶');
}

// ---------- 词级组句 ----------
{
  const res = {
    words: [
      { start: 0.0, end: 0.54, word: ' And' },
      { start: 0.54, end: 0.88, word: ' so,' },
      { start: 1.12, end: 1.22, word: ' my' },
      { start: 1.22, end: 1.56, word: ' fellow' },
      { start: 1.56, end: 2.14, word: ' Americans,' },
      { start: 3.06, end: 3.92, word: ' ask...' },
    ],
  };
  const cfg = { maxLineChars: 42, maxLineSec: 6 };
  const cues = buildCues(res, 100, 100, 112, cfg);
  console.log('PASS  组句 ->', cues.map((c) => `[${c.a.toFixed(2)}-${c.b.toFixed(2)}] ${c.o}`));
  assert.equal(cues.length, 2);
  assert.equal(cues[0].a, 100);
  assert.ok(Math.abs(cues[1].a - 103.06) < 1e-6);
}

console.log('\n全部通过 ✅');
