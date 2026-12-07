const KEY = 'pretrans.debug';
let on = false;
try { on = localStorage.getItem(KEY) === '1'; } catch (e) {}

export function isDebug() { return on; }

export function setDebug(v: boolean) {
  on = !!v;
  try { localStorage.setItem(KEY, on ? '1' : '0'); } catch (e) {}
  if (on) console.log('%c[pretrans] 调试已开启', 'color:#22c55e;font-weight:bold');
  else console.log('%c[pretrans] 调试已关闭', 'color:#94a3b8');
}

const TAG = 'color:#38bdf8;font-weight:bold';
export interface DebugLine { t: number; kind: 'i' | 'w'; msg: string }
const RING: DebugLine[] = [];
export function debugLines() { return RING; }
function pushRing(kind: 'i' | 'w', args: unknown[]) {
  // 分片细节仍可在开启后的console中看，手机窗口只留请求/完成/绑定/错误。
  if (kind === 'i' && args[0] === 'chunk') return;
  const msg = args.map((a) => {
    if (typeof a === 'string') return a;
    if (a instanceof Error) return a.message;
    try { return JSON.stringify(a); } catch { return String(a); }
  }).join(' ');
  const last = RING[RING.length - 1];
  if (last && last.kind === kind && last.msg === msg && Date.now() - last.t < 2000) return;
  RING.push({ t: Date.now(), kind, msg });
  if (RING.length > 60) RING.shift();
}

export function dbg(...args: unknown[]) {
  pushRing('i', args);
  if (!on) return;
  try { console.log('%c[pretrans]', TAG, ...args); } catch (e) {}
}

export function dbgWarn(...args: unknown[]) {
  pushRing('w', args);
  if (!on) return;
  try { console.warn('%c[pretrans]', TAG, ...args); } catch (e) {}
}

export function dbgGroup(label: string) {
  if (!on) return;
  try { console.groupCollapsed('%c[pretrans] ' + label, TAG); } catch (e) {}
}

export function dbgEnd() {
  if (!on) return;
  try { console.groupEnd(); } catch (e) {}
}
