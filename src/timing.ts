import type { TimingSnapshot } from './types.ts';
export type AttemptOutcome = 'success' | 'failed' | 'cancelled';
export interface AttemptTiming {
  start(): { finish(outcome: AttemptOutcome): number };
  snapshot(): TimingSnapshot;
}
/** 页面会话内的任务端到端计时。并发时总和会叠加，不表示CPU秒数或墙钟耗时。 */
export function createAttemptTiming(clock: () => number = () => performance.now()): AttemptTiming {
  const state: TimingSnapshot = { started: 0, success: 0, failed: 0, cancelled: 0,
    totalMs: 0, successMs: 0, lastSuccessMs: null, lastAttemptMs: null };
  return {
    start() {
      const start = clock();
      state.started++;
      let finished: number | null = null;
      return { finish(outcome) {
        if (finished !== null) return finished;
        const elapsed = Math.max(0, clock() - start);
        finished = elapsed;
        state[outcome]++;
        state.totalMs += elapsed;
        state.lastAttemptMs = elapsed;
        if (outcome === 'success') { state.successMs += elapsed; state.lastSuccessMs = elapsed; }
        return elapsed;
      } };
    },
    snapshot: () => ({ ...state }),
  };
}
