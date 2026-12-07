import { CHANNEL as CH, BRIDGE_VERSION, isLocalMessage } from './rpc-common.ts';
import { dispatch, isRpcOp, parseRequest } from './rpc-contract.ts';
import { asError, isRecord } from './types.ts';
import type { BridgeStatus, LegacySettings, NetworkHandlers, Opened, PublicProviders, RequestOptions, RpcOp, RpcSpec } from './types.ts';
const session = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
let seq = 0, installed = false, ready = false;
let helloTimer: ReturnType<typeof setInterval> | null = null;
let peerVersion: string | null = null, readyError = '';
let directHandlers: NetworkHandlers | null = null;
interface Pending {
  resolve(value: unknown): void; reject(error: Error): void;
  op: RpcOp; payload: unknown; transfer: Transferable[]; signal?: AbortSignal;
  sent: boolean; deadlineAt: number; onAbort(): void;
  timer?: ReturnType<typeof setTimeout>; handshakeTimer?: ReturnType<typeof setTimeout>;
}
const pending = new Map<string, Pending>();
const probeId = session + ':probe';
export function getBridgeStatus(): BridgeStatus { return { ready, version: peerVersion, error: readyError, mode: directHandlers ? 'direct' : 'bridge' }; }
function named(message: string, name: string): Error { return Object.assign(new Error(message), { name }); }
function post(message: Record<string, unknown>, transfer: Transferable[] = []): void { window.postMessage({ ch: CH, ...message }, '*', transfer); }
function probe(): void {
  try {
    post({ dir: 'hello', op: 'ping' });
    post({ dir: 'req', id: probeId, op: 'ping', payload: {}, deadlineAt: Date.now() + 3000 });
  } catch {}
}
function stopHelloIfReady(): void { if (ready && helloTimer) { clearInterval(helloTimer); helloTimer = null; } }
function settle(id: string, error: Error | null, data?: unknown): void {
  const p = pending.get(id); if (!p) return;
  pending.delete(id); clearTimeout(p.timer); clearTimeout(p.handshakeTimer);
  p.signal?.removeEventListener('abort', p.onAbort); stopHelloIfReady();
  if (error) p.reject(error); else p.resolve(data);
}
function cancel(id: string, error: Error): void {
  if (!pending.has(id)) return;
  try { post({ dir: 'cancel', id }); } catch {}
  settle(id, error);
}
function flush(): void {
  if (!ready) return;
  for (const [id, p] of pending) {
    if (p.sent) continue;
    if (p.signal?.aborted) { cancel(id, named('请求已取消', 'AbortError')); continue; }
    if (Date.now() >= p.deadlineAt) { cancel(id, named('请求超时（含网络模块启动）', 'TimeoutError')); continue; }
    try {
      clearTimeout(p.handshakeTimer); p.sent = true;
      post({ dir: 'req', id, op: p.op, payload: p.payload, deadlineAt: p.deadlineAt }, p.transfer);
      p.payload = null; p.transfer = [];
    } catch (error) { settle(id, asError(error)); }
  }
  stopHelloIfReady();
}
function waitForReady(): void {
  if (ready) { flush(); return; }
  if (!helloTimer) { helloTimer = setInterval(probe, 1000); helloTimer.unref?.(); }
  probe();
}
function peerReady(version: unknown): void {
  peerVersion = typeof version === 'string' ? version : '旧版/未知';
  if (version !== BRIDGE_VERSION) {
    ready = false; readyError = '网络模块版本不匹配，请停用其它版本并刷新';
    for (const [id, p] of pending) if (!p.sent) settle(id, named(readyError, 'BridgeVersionError'));
    return;
  }
  readyError = ''; ready = true; stopHelloIfReady(); flush();
}
export function installClient(): void {
  if (directHandlers || installed) return;
  installed = true;
  window.addEventListener('message', (event: MessageEvent<unknown>) => {
    if (!isLocalMessage(event)) return;
    const d = event.data;
    if (!isRecord(d) || d.ch !== CH) return;
    if (d.dir === 'ready' && d.data === 'pong') { peerReady(d.bridgeVersion); return; }
    if (d.dir === 'res' && d.id === probeId && d.ok === true && d.data === 'pong') { peerReady(d.bridgeVersion); return; }
    if (d.dir !== 'res' || typeof d.id !== 'string' || !pending.has(d.id)) return;
    if (d.ok === true) settle(d.id, null, d.data);
    else if (d.ok === false) settle(d.id, named(typeof d.error === 'string' ? d.error : '未知错误', typeof d.errorName === 'string' ? d.errorName : 'Error'));
  });
  waitForReady();
}
export function rpc(op: 'providers', payload: { action: 'get'; legacy?: LegacySettings }, transfer?: Transferable[] | null, timeoutMs?: number, options?: RequestOptions): Promise<PublicProviders>;
export function rpc(op: 'providers', payload: { action: 'open'; legacy?: LegacySettings }, transfer?: Transferable[] | null, timeoutMs?: number, options?: RequestOptions): Promise<Opened>;
export function rpc<K extends RpcOp>(op: K, payload: RpcSpec[K]['payload'], transfer?: Transferable[] | null, timeoutMs?: number, options?: RequestOptions): Promise<RpcSpec[K]['result']>;
export function rpc(op: RpcOp, payload: unknown, transfer: Transferable[] | null = null, timeoutMs?: number, options: RequestOptions = {}): Promise<unknown> {
  if (directHandlers) return directRpc(directHandlers, op, payload, timeoutMs, options);
  installClient();
  return new Promise((resolve, reject) => {
    if (!isRpcOp(op)) { reject(new Error('不支持的RPC操作')); return; }
    const signal = options.signal;
    if (signal?.aborted) { reject(named('请求已取消', 'AbortError')); return; }
    const limit = requestTimeout(op, timeoutMs);
    if (!Number.isFinite(limit) || limit <= 0) { reject(new TypeError('timeout必须为正数')); return; }
    const id = session + ':' + ++seq;
    const p: Pending = { resolve, reject, op, payload, transfer: transfer || [], signal, sent: false,
      deadlineAt: Date.now() + limit, onAbort: () => cancel(id, named('请求已取消', 'AbortError')) };
    pending.set(id, p);
    p.timer = setTimeout(() => cancel(id, named(p.sent ? '服务端响应超时' : '网络模块未就绪', p.sent ? 'TimeoutError' : 'BridgeNotReadyError')), limit);
    if (!ready) p.handshakeTimer = setTimeout(() => {
      if (!pending.has(id) || p.sent) return;
      readyError = '网络模块未响应，请确认TS脚本为' + BRIDGE_VERSION;
      cancel(id, named(readyError, 'BridgeNotReadyError'));
    }, Math.min(limit, 8000));
    signal?.addEventListener('abort', p.onAbort, { once: true });
    if (signal?.aborted) p.onAbort(); else waitForReady();
  });
}
function requestTimeout(op: RpcOp, requested?: number): number {
  const max = op === 'mt' ? 30000 : op === 'asr' ? 180000 : 10000;
  return Math.min(requested ?? (op === 'ping' ? 3000 : max), max);
}
export function installDirectTransport(handlers: NetworkHandlers): void {
  if (pending.size) throw new Error('不能在RPC请求在途时切换传输');
  directHandlers = handlers; peerVersion = BRIDGE_VERSION; readyError = ''; ready = true; stopHelloIfReady();
}
function directRpc(handlers: NetworkHandlers, op: RpcOp, payload: unknown, timeoutMs: number | undefined, options: RequestOptions): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timeout = requestTimeout(op, timeoutMs);
    if (!Number.isFinite(timeout) || timeout <= 0) { reject(new TypeError('timeout必须为正数')); return; }
    const controller = new AbortController(), external = options.signal;
    let settled = false, timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error: Error | null, value?: unknown): void => {
      if (settled) return;
      settled = true; clearTimeout(timer); external?.removeEventListener('abort', cancelRequest);
      if (error) reject(error); else resolve(value);
    };
    const cancelRequest = (): void => { const error = named('请求已取消', 'AbortError'); controller.abort(error); finish(error); };
    if (external?.aborted) { cancelRequest(); return; }
    external?.addEventListener('abort', cancelRequest, { once: true });
    const deadlineAt = Date.now() + timeout;
    timer = setTimeout(() => { const error = named('服务请求超时（检查跨域授权和服务器）', 'TimeoutError'); controller.abort(error); finish(error); }, timeout);
    Promise.resolve().then(() => {
      if (controller.signal.aborted) throw controller.signal.reason;
      return dispatch(handlers, parseRequest(op, payload), { signal: controller.signal, deadlineAt, timeoutMs: timeout, origin: window.location.origin });
    }).then((data) => finish(null, data), (error: unknown) => finish(asError(error)));
  });
}
