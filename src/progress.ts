import type { Cue, Range, WindowJob } from './types.ts';

export interface ProgressSnapshot {
  asrEnd: number;
  translationEnd: number;
  gap: number;
  backlog: number;
  budgetRanges: Range[];
  asrDisplayEnd: number | null;
  translationDisplayEnd: number | null;
  originals: Range[];
  translated: Range[];
}
export interface Progress {
  record(a: number, b: number, cues?: Cue[]): void;
  snapshot(anchor: number, translationEnabled?: boolean): ProgressSnapshot;
  projected(snapshot: Pick<ProgressSnapshot, 'budgetRanges'>, jobs: WindowJob[], anchor: number): number;
  prune(anchor: number, maxWindows?: number): void;
  clear(): void;
  size(): number;
}
interface ProgressWindow { a: number; b: number; cues: Cue[] }

const EPS = 0.1;
export function mergeRanges(ranges: Range[]): Range[] {
  const out: Range[] = [];
  for (const [a, b] of ranges.filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b > a).sort((a, b) => a[0] - b[0])) {
    const last = out[out.length - 1];
    if (last && a <= last[1] + EPS) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}
function frontier(ranges: Range[], anchor: number): number {
  let end = anchor;
  for (const [a, b] of mergeRanges(ranges)) {
    if (b <= end) continue;
    if (a > end + EPS) break;
    end = b;
  }
  return end;
}
function subtract(range: Range, holes: Range[]): Range[] {
  const out: Range[] = [];
  let cursor = range[0];
  for (const [a, b] of mergeRanges(holes)) {
    if (b <= cursor || a >= range[1]) continue;
    if (a > cursor) out.push([cursor, Math.min(a, range[1])]);
    cursor = Math.max(cursor, b);
    if (cursor >= range[1]) break;
  }
  if (cursor < range[1]) out.push([cursor, range[1]]);
  return out;
}

/** 成功ASR窗口是事实；字幕对象保留引用，翻译回填后自动更新就绪区间。
 * 静音成功窗口无cue，天然无需翻译；失败/未请求窗口从不写入。
 */
export function createProgress(): Progress {
  const windows = new Map<string, ProgressWindow>();
  function record(a: number, b: number, cues: Cue[] = []) {
    const key = a.toFixed(4) + '|' + b.toFixed(4);
    const previous = windows.get(key);
    const refs = [...new Set([...(previous?.cues || []), ...cues])];
    windows.set(key, { a, b, cues: refs });
  }
  function snapshot(anchor: number, translationEnabled = true): ProgressSnapshot {
    const originals = mergeRanges([...windows.values()].map((w) => [w.a, w.b]));
    const blocked: Range[] = [];
    if (translationEnabled) {
      for (const w of windows.values()) for (const c of w.cues) {
        if (typeof c.z === 'string' && c.z.trim()) continue;
        // 已经播完的旧句不阻塞新播放位置；它没有被伪标“已翻译”，回拖时会重新阻塞。
        if (c.b <= anchor) continue;
        const a = Math.max(anchor, w.a, c.a), b = Math.min(w.b, c.b);
        if (b > a) blocked.push([a, b]);
      }
    }
    const holes = mergeRanges(blocked);
    const translated = mergeRanges(originals.flatMap((r) => subtract(r, holes)));
    const asrEnd = frontier(originals, anchor);
    const translationEnd = frontier(translated, anchor);
    // 积压只计实际已经处理的音频，不把未缓冲/未知空洞跨度算作翻译欠账。
    // 无未译句时积压为0，即使全部结果位于播放点很远的将来。
    const firstPending = holes.length ? holes[0][0] : null;
    const budgetRanges: Range[] = firstPending === null ? [] : originals
      .map(([a, b]): Range => [Math.max(anchor, firstPending, a), b]).filter(([a, b]) => b > a);
    const backlog = budgetRanges.reduce((sum, [a, b]) => sum + b - a, 0);
    const hasAsr = originals.some(([a, b]) => a <= anchor + EPS && b >= anchor - EPS);
    const hasTranslation = translated.some(([a, b]) => a <= anchor + EPS && b >= anchor - EPS);
    let pastAsr: number | null = null, pastTranslation: number | null = null;
    for (const [, b] of originals) if (b <= anchor) pastAsr = b;
    for (const [, b] of translated) if (b <= anchor) pastTranslation = b;
    return {
      asrEnd, translationEnd, gap: Math.max(0, asrEnd - translationEnd),
      backlog,
      budgetRanges,
      asrDisplayEnd: hasAsr ? asrEnd : pastAsr,
      translationDisplayEnd: hasTranslation ? translationEnd : pastTranslation,
      originals, translated,
    };
  }
  function projected(snapshot: Pick<ProgressSnapshot, 'budgetRanges'>, jobs: WindowJob[], anchor: number): number {
    // 并发预留按真实窗口长度并集计算；不能把远端起点距播放头的空白也计入。
    return mergeRanges([...snapshot.budgetRanges,
      ...jobs.filter((j) => j.t1 > anchor).map((j): Range => [Math.max(anchor, j.t0), j.t1]),
    ]).reduce((sum, [a, b]) => sum + b - a, 0);
  }
  function prune(anchor: number, maxWindows = 1600) {
    if (windows.size <= maxWindows) return;
    const oldest = [...windows.entries()].filter(([, w]) => w.b < anchor).sort((a, b) => a[1].a - b[1].a);
    for (const [key] of oldest) { if (windows.size <= maxWindows) break; windows.delete(key); }
  }
  return { record, snapshot, projected, prune, clear: () => windows.clear(), size: () => windows.size };
}
