import type { AppConfig, AsrResult, Cue, TimedWord } from './types.ts';

export type CueConfig = Pick<AppConfig, 'maxLineChars' | 'maxLineSec'>;

/** 用词级时间戳把整段音频切成可读字幕行 */
export function buildCues(res: AsrResult, base: number, winLo: number, winHi: number, cfg: CueConfig, isFinal?: boolean): Cue[] {
  const out: Cue[] = [];
  const words = res.words || [];

  if (words.length) {
    let cur: TimedWord[] = [];
    const flushLine = () => {
      if (!cur.length) return;
      const text = cur.map((w) => w.word).join('').trim();
      if (text) {
        out.push({
          a: base + cur[0].start,
          b: base + cur[cur.length - 1].end,
          o: text,
          z: '',
        });
      }
      cur = [];
    };

    for (const w of words) {
      cur.push(w);
      const text = cur.map((x) => x.word).join('').trim();
      const dur = cur[cur.length - 1].end - cur[0].start;
      const strong = /[.!?。！？;；]["')\]]?$/.test(w.word.trim());
      const soft = /[,，、:：]["')\]]?$/.test(w.word.trim());
      if (
        (strong && text.length >= 8) ||
        (soft && text.length >= 20) ||
        text.length >= cfg.maxLineChars ||
        dur >= cfg.maxLineSec
      ) {
        flushLine();
      }
    }
    flushLine();
  } else {
    for (const s of res.segments || []) {
      const t = (s.text || '').trim();
      if (t) out.push({ a: base + s.start, b: base + s.end, o: t, z: '' });
    }
  }

  // 保留所有与本次窗口相交的句子，包括边缘半句和预卷。
  // 不假设下一桶一定能恢复它；重叠只在显示时择优，不在生成阶段删句。
  return out.filter((c) => Number.isFinite(c.a) && Number.isFinite(c.b) &&
    c.b > c.a && c.b > winLo - 0.1 && c.a < winHi + 0.1);
}
