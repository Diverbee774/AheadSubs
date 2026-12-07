import { CHANNEL as CH, BRIDGE_VERSION, isLocalMessage } from './rpc-common.ts';
import { dispatch, parseRequest } from './rpc-contract.ts';
import { asError, isRecord } from './types.ts';
import type { NetworkHandlers } from './types.ts';
let installed = false;
interface Task { controller: AbortController; timer?: ReturnType<typeof setTimeout>; finish(): boolean }
function validId(id: unknown): id is string | number {
  return (typeof id === 'string' && id.length > 0 && id.length <= 160) || (typeof id === 'number' && Number.isSafeInteger(id) && id > 0);
}
export function installServer(handlers: NetworkHandlers): void {
  if (installed) return;
  installed = true;
  const active = new Map<string | number, Task>();
  const post = (message: Record<string, unknown>): void => window.postMessage({ ch: CH, bridgeVersion: BRIDGE_VERSION, ...message }, '*');
  const announce = (): void => post({ dir: 'ready', data: 'pong' });
  const respondError = (id: string | number, reason: unknown): void => {
    const error = asError(reason);
    post({ dir: 'res', id, ok: false, error: error.message, errorName: error.name });
  };
  window.addEventListener('message', (event: MessageEvent<unknown>) => {
    if (!isLocalMessage(event)) return;
    const d = event.data;
    if (!isRecord(d) || d.ch !== CH) return;
    if (d.dir === 'hello' && d.op === 'ping') { announce(); return; }
    if (!validId(d.id)) return;
    const id = d.id;
    if (d.dir === 'cancel') {
      const task = active.get(id);
      if (task) {
        const error = Object.assign(new Error('请求已取消'), { name: 'AbortError' });
        task.finish(); task.controller.abort(error);
      }
      return;
    }
    if (d.dir !== 'req' || active.has(id)) return;
    let request;
    try {
      request = parseRequest(d.op, d.payload);
      if (d.deadlineAt !== undefined && (typeof d.deadlineAt !== 'number' || !Number.isFinite(d.deadlineAt))) throw new TypeError('无效的RPC deadline');
    } catch (error) { respondError(id, error); return; }
    const max = request.op === 'mt' ? 30000 : request.op === 'asr' ? 180000 : request.op === 'providers' ? 10000 : 3000;
    const deadlineAt = Math.min(typeof d.deadlineAt === 'number' ? d.deadlineAt : Infinity, Date.now() + max);
    if (deadlineAt <= Date.now()) { respondError(id, Object.assign(new Error('请求超时'), { name: 'TimeoutError' })); return; }
    const controller = new AbortController();
    const task: Task = {
      controller,
      finish() {
        if (active.get(id) !== task) return false;
        active.delete(id); clearTimeout(task.timer); return true;
      },
    };
    active.set(id, task);
    task.timer = setTimeout(() => {
      const error = Object.assign(new Error('请求超时'), { name: 'TimeoutError' });
      if (task.finish()) { controller.abort(error); respondError(id, error); }
    }, Math.max(1, deadlineAt - Date.now()));
    Promise.resolve().then(() => {
      if (controller.signal.aborted) throw controller.signal.reason;
      return dispatch(handlers, request, { signal: controller.signal, deadlineAt, timeoutMs: Math.max(1, deadlineAt - Date.now()), origin: event.origin });
    }).then((data) => { if (task.finish()) post({ dir: 'res', id, ok: true, data }); }, (error: unknown) => { if (task.finish()) respondError(id, error); });
  });
  announce();
}
