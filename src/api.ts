import { isRecord } from './types.ts';
import type { AsrResult, RequestOptions, Thinking, TimestampMode } from './types.ts';
import type { GMResponse } from './globals.d.ts';

interface ApiProvider { server: string; model: string; apiKey?: string }
export interface ApiAsrPayload extends ApiProvider {
  buf: ArrayBuffer; mime?: string; lang?: string; timestamps?: TimestampMode;
}
export interface ApiMtPayload extends ApiProvider {
  texts: string[]; target: string; thinking?: Thinking; temperature?: number;
}
interface ApiDeeplxPayload { texts: string[]; url?: string; src?: string; dst?: string }
interface TransportOptions {
  url: string; method?: string; headers?: Record<string, string>;
  data?: FormData | string; timeout?: number; signal?: AbortSignal;
}
interface ChatMessage { role: 'system' | 'user'; content: string }
interface ChatBody {
  model: string; max_tokens: number; stream: boolean; messages: ChatMessage[];
  thinking?: { type: 'disabled' | 'enabled' }; temperature?: number;
}

function namedError(message: string, name: string): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

function abortError(signal?: AbortSignal): Error {
  return signal && signal.reason instanceof Error ? signal.reason : namedError('请求已取消', 'AbortError');
}

function providerError(message: string): Error {
  return namedError(message, 'ProviderConfigError');
}

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(hostname);
}

function httpUrl(value: string): string {
  let url;
  try { url = new URL(value); } catch (_) { throw providerError('服务地址不是有效 URL'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw providerError('仅允许 http(s) 服务地址');
  if (url.username || url.password || url.search || url.hash || /[?#]/.test(value)) {
    throw providerError('服务地址禁止包含用户名、密码、query 或 hash；密钥请单独填写');
  }
  // net-main owns the trusted server setting; keyless HTTP also supports LAN deployments.
  return url.href;
}

// Pure URL helper: UI callers may reuse this without performing any network operation.
export function openAIEndpoint(base: string, kind: string): string {
  const paths: Record<string, string> = { asr: '/audio/transcriptions', mt: '/chat/completions',
    'audio/transcriptions': '/audio/transcriptions', 'chat/completions': '/chat/completions' };
  const suffix = Object.prototype.hasOwnProperty.call(paths, kind) ? paths[kind] : null;
  if (!suffix) throw providerError('未知 OpenAI 接口类型');
  if (typeof base !== 'string' || !base.trim()) throw providerError('服务地址不能为空');
  const url = new URL(httpUrl(base.trim()));
  let path = url.pathname.replace(/\/+$/, '');
  const existing = ['/audio/transcriptions', '/chat/completions'].find((item) => path.endsWith(item));
  if (existing) path = path.slice(0, -existing.length);
  if (!path) path = '/v1';
  url.pathname = path + suffix;
  return url.href;
}

function endpoint(server: string | undefined, path: string): string {
  if (typeof server !== 'string' || !server.trim()) throw providerError('服务地址不能为空');
  return httpUrl(server.replace(/\/+$/, '') + path);
}

function authorization(p: { apiKey?: string }, url: string): Record<string, string> {
  if (p.apiKey == null || p.apiKey === '') return {};
  if (typeof p.apiKey !== 'string' || !p.apiKey.trim() || /[\r\n]/.test(p.apiKey)) {
    throw providerError('API Key 格式无效');
  }
  const target = new URL(url);
  if (target.protocol !== 'https:' && !isLoopback(target.hostname)) {
    throw providerError('携带 API Key 的请求必须使用 HTTPS（本机 loopback 除外）');
  }
  return { Authorization: 'Bearer ' + p.apiKey.trim() };
}

function httpError(status: number): Error {
  const help: Record<number, string> = {
    400: '请求参数不兼容，请核对模型、音频格式、verbose_json 和时间戳支持',
    401: '认证失败，请核对 API Key',
    403: '无权访问，请核对 API Key 权限和模型访问权限',
    404: '接口或模型不存在，请核对服务地址、实际 endpoint 和模型名',
    429: '请求过于频繁或额度不足，请稍后重试并检查配额',
  };
  const message = 'HTTP ' + status + '：' + (help[status] || '服务请求失败，请检查服务状态');
  return [400, 401, 403, 404].includes(status) ? providerError(message) : new Error(message);
}

function parseJSON(text: string, label: string): unknown {
  try { return JSON.parse(text); } catch (_) { throw new Error(label + '响应不是有效 JSON'); }
}

// All transports share settlement/cleanup, and abort the real HTTP operation, not just its Promise.
function request(opts: TransportOptions): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const signal = opts.signal;
    if (signal && signal.aborted) return reject(abortError(signal));
    let url;
    try { url = httpUrl(opts.url); } catch (error) { return reject(error); }
    const timeout = opts.timeout == null ? 180000 : opts.timeout;
    if (!Number.isFinite(timeout) || timeout <= 0) return reject(namedError('请求超时', 'TimeoutError'));
    let settled = false;
    let cancelled = false;
    let xhr: unknown;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    const finish = (error: Error | null, value = '') => {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve(value);
      return true;
    };
    const cancel = (error: Error) => {
      if (!finish(error)) return;
      cancelled = true;
      controller.abort(error);
      if (isRecord(xhr) && typeof xhr.abort === 'function') {
        try { xhr.abort(); } catch (_) {}
      }
    };
    const onAbort = () => cancel(abortError(signal));
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => cancel(namedError('请求超时', 'TimeoutError')), timeout);
    if (signal && signal.aborted) return onAbort();
    try {
      if (typeof GM_xmlhttpRequest === 'function') {
        xhr = GM_xmlhttpRequest({
          method: opts.method || 'GET', url, headers: opts.headers, data: opts.data,
          timeout: Math.max(1, Math.ceil(timeout)), anonymous: true, redirect: 'error',
          // Managers that support redirect:'error' reject before forwarding credentials.
          // finalUrl is supplementary detection ONLY: it cannot undo a leaked redirect.
          onredirect: () => cancel(providerError('服务重定向已拒绝，请填写最终接口地址')),
          onload: (response: unknown) => {
            if (!isRecord(response) || typeof response.status !== 'number' || !Number.isFinite(response.status) ||
                typeof response.responseText !== 'string' ||
                (response.finalUrl !== undefined && typeof response.finalUrl !== 'string')) {
              finish(new Error('服务响应协议无效'));
              return;
            }
            const r: GMResponse = { status: response.status, responseText: response.responseText,
              ...(typeof response.finalUrl === 'string' ? { finalUrl: response.finalUrl } : {}) };
            if (r.finalUrl) {
              try {
                if (new URL(httpUrl(r.finalUrl)).origin !== new URL(url).origin) {
                  return finish(providerError('服务响应跨源重定向，请填写最终接口地址'));
                }
              } catch (_) { return finish(providerError('服务响应地址无效或不安全')); }
            }
            if (r.status >= 200 && r.status < 300) finish(null, r.responseText);
            else finish(httpError(r.status));
          },
          onerror: () => finish(new Error('网络错误')),
          ontimeout: () => cancel(namedError('请求超时', 'TimeoutError')),
          onabort: () => finish(namedError('请求已取消', 'AbortError')),
        });
        // Some managers can synchronously dispatch callbacks while creating the handle.
        if (cancelled && isRecord(xhr) && typeof xhr.abort === 'function') {
          try { xhr.abort(); } catch (_) {}
        }
      } else {
        fetch(url, {
          method: opts.method || 'GET', headers: opts.headers, body: opts.data, signal: controller.signal,
          redirect: 'error', credentials: 'omit',
        })
          .then((r) => {
            if (!r.ok) {
              finish(httpError(r.status));
              return null;
            }
            return r.text();
          })
          .then((text) => { if (text !== null) finish(null, text); },
            () => finish(new Error('网络请求失败（重定向已禁用），请检查服务地址和网络')));
      }
    } catch (_) {
      finish(new Error('网络请求无法启动，请检查服务地址和网络权限'));
    }
  });
}

function budget(maxMs: number, options: RequestOptions = {}) {
  const controller = new AbortController();
  const external = options.signal;
  let deadlineAt = Date.now() + maxMs;
  if (options.deadlineAt !== undefined) {
    if (!Number.isFinite(options.deadlineAt)) throw new TypeError('无效 deadlineAt');
    deadlineAt = Math.min(deadlineAt, options.deadlineAt);
  }
  if (options.timeoutMs !== undefined) {
    if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) throw new TypeError('无效 timeoutMs');
    deadlineAt = Math.min(deadlineAt, Date.now() + options.timeoutMs);
  }
  const onAbort = () => controller.abort(abortError(external));
  if (external) {
    external.addEventListener('abort', onAbort, { once: true });
    if (external.aborted) onAbort();
  }
  const timer = setTimeout(() => controller.abort(namedError('请求总预算超时', 'TimeoutError')), Math.max(0, deadlineAt - Date.now()));
  return {
    signal: controller.signal,
    remaining() {
      if (controller.signal.aborted) throw abortError(controller.signal);
      const left = deadlineAt - Date.now();
      if (left <= 0) {
        const error = namedError('请求总预算超时', 'TimeoutError');
        controller.abort(error);
        throw error;
      }
      return left;
    },
    dispose() {
      clearTimeout(timer);
      if (external) external.removeEventListener('abort', onAbort);
    },
  };
}

function strings(value: unknown, length: number, label = '译文'): string[] {
  if (!Array.isArray(value) || value.length !== length ||
      Array.from(value).some((item) => typeof item !== 'string' || !item.trim())) {
    throw new Error(label + '必须为非空字符串数组，且与输入数量严格一致');
  }
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') throw new Error(label + '必须为字符串数组');
    result.push(item.trim());
  }
  return result;
}

function inputs(p: { texts: string[] }): string[] {
  if (!Array.isArray(p.texts) || !p.texts.length) throw new TypeError('texts 不能为空');
  return strings(p.texts, p.texts.length, '输入');
}

function validateASR(data: unknown): AsrResult {
  if (!isRecord(data)) {
    throw providerError('ASR 响应必须包含 segments 或 words 时间戳（相对上传音频起点的秒数）');
  }
  if (data.text !== undefined && typeof data.text !== 'string') {
    throw providerError('ASR text 字段必须为字符串');
  }
  if (data.language !== undefined && typeof data.language !== 'string') {
    throw providerError('ASR language 字段必须为字符串');
  }
  const result: AsrResult = {};
  if (typeof data.text === 'string') result.text = data.text;
  if (typeof data.language === 'string') result.language = data.language;
  let hasArray = false;
  let count = 0;
  for (const field of ['segments', 'words']) {
    const records: unknown = data[field];
    // Providers may serialize an unrequested timestamp granularity as null.
    // Missing/null is optional; at least one actual timestamp array is still required below.
    if (records === undefined || records === null) continue;
    if (!Array.isArray(records)) throw providerError('ASR ' + field + ' 时间戳字段必须为数组');
    hasArray = true;
    if (field === 'segments') result.segments = [];
    else result.words = [];
    for (const raw of records) {
      const record: unknown = raw;
      const textField = field === 'segments' ? 'text' : 'word';
      if (!isRecord(record) || typeof record.start !== 'number' || typeof record.end !== 'number' ||
          !Number.isFinite(record.start) || !Number.isFinite(record.end) ||
          record.start < 0 || record.end < record.start) {
        throw providerError('ASR 时间戳无效：需要非负、有限的相对秒数 start/end 和非空文本');
      }
      const text = record[textField];
      if (typeof text !== 'string' || !text.trim()) {
        throw providerError('ASR 时间戳无效：需要非负、有限的相对秒数 start/end 和非空文本');
      }
      if (field === 'segments') result.segments?.push({ start: record.start, end: record.end, text });
      else result.words?.push({ start: record.start, end: record.end, word: text });
    }
    count += records.length;
  }
  if (!hasArray || (!count && typeof data.text === 'string' && data.text.trim())) {
    throw providerError('ASR 不支持所需时间戳：请核对模型、verbose_json、word/segment 支持；不能仅返回识别文本');
  }
  return result; // Explicit empty timestamp arrays with no text represent silence.
}

export async function asr(p: ApiAsrPayload, options: RequestOptions = {}): Promise<AsrResult> {
  const job = budget(180000, options);
  try {
    job.remaining();
    const url = openAIEndpoint(p.server, 'asr');
    const headers = authorization(p, url);
    const timestamps = p.timestamps === undefined ? 'word' : p.timestamps;
    if (timestamps !== 'word' && timestamps !== 'segment') throw providerError('ASR timestamps 仅支持 word 或 segment');
    const blob = new Blob([p.buf], { type: /mp4/i.test(p.mime || '') ? 'audio/mp4' : 'application/octet-stream' });
    const fd = new FormData();
    fd.append('file', blob, /mp4/i.test(p.mime || '') ? 'clip.mp4' : 'clip.ts');
    fd.append('model', p.model);
    fd.append('response_format', 'verbose_json');
    if (timestamps === 'word') fd.append('timestamp_granularities[]', 'word');
    fd.append('timestamp_granularities[]', 'segment');
    if (p.lang && p.lang !== 'auto') fd.append('language', p.lang);
    const text = await request({
      method: 'POST', url, headers, data: fd,
      timeout: job.remaining(), signal: job.signal,
    });
    job.remaining();
    return validateASR(parseJSON(text, 'ASR'));
  } finally {
    job.dispose();
  }
}

function parseTranslations(content: string, count: number): string[] {
  // Accept a single enclosing Markdown fence, but never extract, flatten, pad or truncate results.
  const clean = content.trim().replace(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i, '$1').trim();
  return strings(parseJSON(clean, '翻译内容'), count);
}

async function chat(p: ApiMtPayload, messages: ChatMessage[], job: ReturnType<typeof budget>, maxTokens: number, stepMs: number): Promise<string> {
  const url = openAIEndpoint(p.server, 'mt');
  const body: ChatBody = { model: p.model, max_tokens: maxTokens, stream: false, messages };
  if (p.thinking && p.thinking !== 'default') {
    if (!['disabled', 'enabled'].includes(p.thinking)) throw providerError('thinking 仅支持 default、disabled、enabled');
    // DeepSeek-compatible OpenAI endpoints accept this extra-body field. It is omitted by default for other providers.
    body.thinking = { type: p.thinking };
  }
  if (p.temperature !== undefined) {
    if (!Number.isFinite(p.temperature)) throw providerError('temperature 必须为有限数值');
    body.temperature = p.temperature;
  }
  const text = await request({
    method: 'POST', url,
    headers: { 'Content-Type': 'application/json', ...authorization(p, url) },
    data: JSON.stringify(body),
    timeout: Math.min(job.remaining(), stepMs), signal: job.signal,
  });
  job.remaining();
  const data = parseJSON(text, '翻译');
  const choice: unknown = isRecord(data) && Array.isArray(data.choices) ? data.choices[0] : undefined;
  const message: unknown = isRecord(choice) ? choice.message : undefined;
  if (!isRecord(choice) || !isRecord(message) || typeof message.content !== 'string' || !message.content.trim()) {
    if (isRecord(message) && message.reasoning_content) {
      throw providerError('模型只返回了 reasoning_content，没有最终 content；请在接口设置关闭模型思考模式，并确认输出预算留给最终译文。');
    }
    throw new Error('翻译响应缺少非空 message.content');
  }
  if (choice.finish_reason === 'length') throw new Error('译文达到 token 上限，拒绝截断结果');
  return message.content;
}

function messages(p: ApiMtPayload, texts: string[]): ChatMessage[] {
  return [
    {
      role: 'system',
      content: '把每条字幕译成' + p.target + '（只输出译文，不要保留原文）。' +
        '保持口语自然、术语一致、不合并句子、不加解释。只输出一维 JSON 非空字符串数组，长度必须与输入相同。',
    },
    { role: 'user', content: JSON.stringify(texts) },
  ];
}

export async function mt(p: ApiMtPayload, options: RequestOptions = {}): Promise<string[]> {
  const texts = inputs(p);
  const job = budget(30000, options);
  try {
    const content = await chat(p, messages(p, texts), job,
      texts.length === 1 ? 256 : Math.min(1024, texts.length * 160), 12000);
    try {
      return parseTranslations(content, texts.length);
    } catch (_) {
      // Only format errors get a per-line fallback. Transport/protocol failures go to the main queue.
      // The fallback shares the original deadline, not 30 seconds per sentence.
      job.remaining();
      const out = [];
      for (let i = 0; i < texts.length; i++) {
        const stepMs = Math.max(1, Math.floor(job.remaining() / (texts.length - i)));
        const one = await chat(p, [
          { role: 'system', content: '把用户给的这一条字幕译成' + p.target + '。只输出译文本身，不保留原文，不加解释，不输出JSON。' },
          { role: 'user', content: texts[i] },
        ], job, 256, stepMs);
        // 逐句请求天然一一对应，可接受纯译文；若仍返回JSON，必须严格解析为一条。
        const clean = one.trim();
        out.push(/^[\[{]/.test(clean) || /^```/.test(clean) ? parseTranslations(clean, 1)[0] : clean);
      }
      job.remaining();
      return strings(out, texts.length);
    }
  } finally {
    job.dispose();
  }
}

export async function mtDeeplx(p: ApiDeeplxPayload, options: RequestOptions = {}): Promise<string[]> {
  const texts = inputs(p);
  const job = budget(30000, options);
  try {
    const out = [];
    // Standard DeepLX uses one scalar text -> one scalar data. Array extensions have
    // incompatible schemas; do not guess ordering or silently coerce unknown responses.
    for (let i = 0; i < texts.length; i++) {
      const text = await request({
        method: 'POST', url: endpoint(p.url || 'http://127.0.0.1:1188', '/translate'),
        headers: { 'Content-Type': 'application/json' },
        data: JSON.stringify({ text: texts[i], source_lang: p.src || 'auto', target_lang: p.dst || 'ZH' }),
        timeout: Math.max(1, Math.floor(job.remaining() / (texts.length - i))), signal: job.signal,
      });
      job.remaining();
      const data = parseJSON(text, 'DeepLX');
      if (!isRecord(data) || (data.code !== undefined && data.code !== 200)) {
        throw new Error('DeepLX 请求失败，请检查服务状态');
      }
      if (typeof data.data !== 'string' || !data.data.trim()) {
        throw new Error('DeepLX 响应协议不明确：需要单句非空 data 字符串，不支持猜测数组映射');
      }
      out.push(data.data.trim());
    }
    return strings(out, texts.length);
  } finally {
    job.dispose();
  }
}
