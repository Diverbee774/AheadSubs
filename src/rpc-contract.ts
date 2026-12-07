import { isRecord } from './types.ts';
import type { AsrPayload, LegacySettings, MtPayload, NetworkHandlers, ProvidersPayload, RequestOptions, RpcOp, RpcSpec } from './types.ts';
export type RpcRequest = { [K in RpcOp]: { op: K; payload: RpcSpec[K]['payload'] } }[RpcOp];
export function isRpcOp(value: unknown): value is RpcOp { return value === 'ping' || value === 'providers' || value === 'asr' || value === 'mt'; }
function text(value: unknown, label: string, max = 1000): asserts value is string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new TypeError('无效的 ' + label);
}
function fields(p: Record<string, unknown>, allowed: string[]): void {
  if (Object.keys(p).some((key) => !allowed.includes(key))) throw new TypeError('RPC payload 含未知字段');
}
function buffer(value: unknown): value is ArrayBuffer {
  // Intrinsic getter checks actual ArrayBuffer internal slots across realms, not a spoofable toStringTag.
  try {
    const getter = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')?.get;
    return !!getter && typeof getter.call(value) === 'number';
  } catch { return false; }
}
function legacy(value: unknown): LegacySettings {
  if (!isRecord(value)) throw new TypeError('无效的旧设置');
  fields(value, ['server', 'llmModel']);
  const out: LegacySettings = {};
  if (value.server !== undefined) {
    text(value.server, '旧服务地址', 8192);
    const u = new URL(value.server);
    if (!['http:', 'https:'].includes(u.protocol)) throw new TypeError('旧服务仅允许http(s)');
    out.server = value.server;
  }
  if (value.llmModel !== undefined) { text(value.llmModel, '旧翻译模型', 160); out.llmModel = value.llmModel; }
  return out;
}
/** 所有来自页面的参数先unknown验证，再形成有判别字段的请求。 */
export function parseRequest(op: unknown, value: unknown): RpcRequest {
  if (!isRpcOp(op) || !isRecord(value)) throw new TypeError('不支持的RPC请求');
  if (op === 'ping') { fields(value, []); return { op, payload: {} }; }
  if (op === 'providers') {
    fields(value, ['action', 'legacy']);
    if (value.action !== 'get' && value.action !== 'open') throw new TypeError('仅允许读取或打开接口设置');
    const payload: ProvidersPayload = { action: value.action };
    if (value.legacy !== undefined) payload.legacy = legacy(value.legacy);
    return { op, payload };
  }
  if (typeof value.providerRevision !== 'number' || !Number.isSafeInteger(value.providerRevision) || value.providerRevision < 0) throw new TypeError('缺少接口配置版本');
  if (op === 'asr') {
    fields(value, ['providerRevision', 'lang', 'mime', 'buf']);
    const audio = buffer(value.buf) ? value.buf : ArrayBuffer.isView(value.buf)
      ? new Uint8Array(value.buf.buffer, value.buf.byteOffset, value.buf.byteLength).slice().buffer : null;
    if (!audio || !audio.byteLength || audio.byteLength > 25 * 1048576) throw new TypeError('音频必须为1字节至25MiB的ArrayBuffer或二进制视图');
    const payload: AsrPayload = { providerRevision: value.providerRevision, buf: audio };
    if (value.lang !== undefined) { text(value.lang, 'lang'); payload.lang = value.lang; }
    if (value.mime !== undefined) { text(value.mime, 'mime'); payload.mime = value.mime; }
    return { op, payload };
  }
  fields(value, ['providerRevision', 'target', 'texts']);
  text(value.target, 'target', 40);
  if (!Array.isArray(value.texts) || value.texts.length === 0 || value.texts.length > 4) throw new TypeError('texts必须是1–4条字符串数组');
  const texts = Array.from(value.texts, (x: unknown) => { text(x, 'texts', 20000); return x; });
  const payload: MtPayload = { providerRevision: value.providerRevision, target: value.target, texts };
  return { op, payload };
}
export function dispatch(handlers: NetworkHandlers, request: RpcRequest, options: RequestOptions): Promise<unknown> {
  switch (request.op) {
    case 'ping': return Promise.resolve(handlers.ping(request.payload, options));
    case 'providers': return Promise.resolve(handlers.providers(request.payload, options));
    case 'asr': return Promise.resolve(handlers.asr(request.payload, options));
    case 'mt': return Promise.resolve(handlers.mt(request.payload, options));
  }
}
