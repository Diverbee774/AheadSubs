// 全部mock，不连接供应商、不发送音频、不产生费用。
import assert from 'node:assert/strict';
const configs = {
  revision: 5,
  allowedOrigins: ['https://player.example'],
  asr: { baseUrl: 'https://speech.example/v1', model: 'whisper-1', apiKey: 'private-asr-key', timestamps: 'segment' },
  mt: { baseUrl: 'https://text.example/api/v1', model: 'example-chat', apiKey: 'private-mt-key' },
};
let reads = 0, hold = false, aborts = 0;
globalThis.GM_getValue = (key) => {
  assert.equal(key, 'pretrans.profiles.v2'); reads++;
  return structuredClone({ schemaVersion: 2, revision: configs.revision,
    accessMode: configs.accessMode || 'sites', allowedOrigins: configs.allowedOrigins,
    activeAsrId: 'saved-asr', activeMtId: 'saved-mt',
    asrProfiles: [{ id: 'saved-asr', name: '识别测试服务', service: configs.asr }],
    mtProfiles: [{ id: 'saved-mt', name: '翻译测试服务', service: configs.mt }],
  });
};
const requests = [];
function complete(opts) {
  const response = opts.url.includes('/audio/transcriptions')
    ? { text: 'hello', segments: [{ start: 0, end: 1, text: 'hello' }] }
    : { choices: [{ finish_reason: 'stop', message: { content: '["你好"]' } }] };
  opts.onload({ status: 200, finalUrl: opts.url, responseText: JSON.stringify(response) });
}
globalThis.fetch = () => { throw new Error('real network is forbidden'); };
globalThis.GM_xmlhttpRequest = (opts) => {
  requests.push(opts);
  if (!hold) queueMicrotask(() => complete(opts));
  return { abort() { aborts++; opts.onabort(); } };
};
const settle = async () => { for (let i = 0; i < 100; i++) await Promise.resolve(); };
const { networkHandlers } = await import('../src/net-main.ts');
const context = { origin: 'https://player.example' };
const asrPayload = (extra = {}) => ({ providerRevision: configs.revision, mime: 'audio/mp4', buf: new Uint8Array([1]).buffer, ...extra });
const mtPayload = (extra = {}) => ({ providerRevision: configs.revision, target: '中文', texts: ['hello'], ...extra });
const visible = await networkHandlers.providers({ action: 'get' }, context);
assert.equal(visible.asr.hasKey, true);
assert.equal(visible.asr.concurrency, 1, '旧store默认ASR并发1');
assert.equal(visible.mt.concurrency, 1, '旧store默认MT并发1');
assert.equal('apiKey' in visible.asr || 'apiKey' in visible.mt, false, '公开字段不含apiKey');
assert.equal(JSON.stringify(visible).includes('private-'), false, '公共配置不应包含密钥');
const readsBeforeASR = reads;
const result = await networkHandlers.asr(asrPayload({ server: 'https://untrusted.example', model: 'untrusted', apiKey: 'untrusted' }), context);
assert.equal(reads, readsBeforeASR + 1, '每次请求只读取一次私有配置');
assert.equal(result.segments[0].text, 'hello');
assert.equal(requests[0].url, 'https://speech.example/v1/audio/transcriptions');
assert.equal(requests[0].headers.Authorization, 'Bearer private-asr-key');
assert.equal(requests[0].data.get('model'), 'whisper-1');
assert.deepEqual(requests[0].data.getAll('timestamp_granularities[]'), ['segment']);
assert.deepEqual(await networkHandlers.mt(mtPayload({ server: 'https://untrusted.example' }), context), ['你好']);
assert.equal(requests[1].url, 'https://text.example/api/v1/chat/completions');
assert.equal(requests[1].headers.Authorization, 'Bearer private-mt-key');
const payload = JSON.parse(requests[1].data);
assert.equal(payload.model, 'example-chat');
assert.equal('thinking' in payload, false, '默认thinking不发送扩展');
assert.equal(requests[1].data.includes('private-mt-key'), false, 'Key只在header，不能拼入提示词');
configs.mt.thinking = 'disabled';
await networkHandlers.mt(mtPayload({ thinking: 'enabled' }), context);
assert.deepEqual(JSON.parse(requests.at(-1).data).thinking, { type: 'disabled' }, 'thinking仍以私有配置为准');
configs.revision = 6;
async function rejectsWithoutRequest(kind, p, options, name) {
  const beforeRequests = requests.length, beforeReads = reads;
  await assert.rejects(networkHandlers[kind](p, options), (error) => error.name === name);
  assert.equal(reads, beforeReads + 1, '失败请求也只读一次配置');
  assert.equal(requests.length, beforeRequests, '版本错误/未授权/取消不得发请求');
}
await rejectsWithoutRequest('mt', mtPayload({ providerRevision: 5 }), context, 'ProviderChangedError');
await rejectsWithoutRequest('asr', asrPayload(), { origin: 'https://not-allowed.example' }, 'ProviderConfigError');

// Concurrent requests read the serialized profile store, then reserve private capacity synchronously.
configs.asr.concurrency = 3;
const publicThree = await networkHandlers.providers({ action: 'get' }, context);
assert.equal(publicThree.asr.concurrency, 3);
assert.equal(JSON.stringify(publicThree).includes('private-'), false);
hold = true;
const beforeHeld = requests.length, beforeHeldReads = reads;
const held = Array.from({ length: 3 }, () => networkHandlers.asr(asrPayload({ concurrency: 4, asr: { concurrency: 4 } }), context));
const fourthRejected = assert.rejects(networkHandlers.asr(asrPayload({ concurrency: 4 }), context), /识别已有请求/);
await fourthRejected; await settle();
assert.equal(reads, beforeHeldReads + 4, '并发请求各自只读取一次私有配置');
assert.equal(requests.length, beforeHeld + 3, '3个ASR持有时，第4个必须拒绝，页面不能提高cap');
const asrRequests = requests.slice(beforeHeld);
const heldMT = networkHandlers.mt(mtPayload({ concurrency: 4 }), context);
await settle();
assert.equal(requests.length, beforeHeld + 4, 'ASR占满不阻塞独立MT');
const mtRequest = requests.at(-1);
await assert.rejects(networkHandlers.mt(mtPayload(), context), /翻译已有请求/, 'MT仍只有一个槽位');
await rejectsWithoutRequest('asr', asrPayload({ providerRevision: 5 }), context, 'ProviderChangedError');
await rejectsWithoutRequest('asr', asrPayload({ allowedOrigins: ['https://not-allowed.example'] }), { origin: 'https://not-allowed.example' }, 'ProviderConfigError');
const cancelled = new AbortController(); cancelled.abort();
await rejectsWithoutRequest('asr', asrPayload(), { ...context, signal: cancelled.signal }, 'AbortError');
complete(asrRequests[0]); await held[0];
const replacement = networkHandlers.asr(asrPayload(), context); await settle();
assert.equal(requests.length, beforeHeld + 5, '单个结束只释放一个槽位');
const replacementRequest = requests.at(-1);
await assert.rejects(networkHandlers.asr(asrPayload(), context), /识别已有请求/);
complete(asrRequests[1]); complete(asrRequests[2]); complete(replacementRequest); complete(mtRequest);
await Promise.all([...held, replacement, heldMT]);

// MT uses its own private cap too; simultaneous reads cannot over-reserve it.
configs.mt.concurrency = 3;
const publicMTThree = await networkHandlers.providers({ action: 'get', concurrency: 4, mt: { concurrency: 4 } }, context);
assert.equal(publicMTThree.mt.concurrency, 3, '页面providers payload不能改私有MT cap');
assert.equal(JSON.stringify(publicMTThree).includes('private-'), false);

const beforeMT = requests.length, beforeMTReads = reads;
const heldTranslations = Array.from({ length: 3 }, () => networkHandlers.mt(mtPayload({ concurrency: 4, mt: { concurrency: 4 } }), context));
const fourthMTRejected = assert.rejects(networkHandlers.mt(mtPayload({ concurrency: 4, mt: { concurrency: 4 } }), context), /翻译已有请求/);
await fourthMTRejected; await settle();
assert.equal(reads, beforeMTReads + 4, '每个MT请求仅read一次，随后同步check/reserve');
assert.equal(requests.length, beforeMT + 3, 'MT私有cap3时第4个拒绝，页面concurrency不可提权');
const translationRequests = requests.slice(beforeMT);
const independentASR = networkHandlers.asr(asrPayload(), context); await settle();
assert.equal(requests.length, beforeMT + 4, 'MT占满不阻塞独立ASR');
const independentASRRequest = requests.at(-1);
await rejectsWithoutRequest('mt', mtPayload({ providerRevision: 5 }), context, 'ProviderChangedError');
await rejectsWithoutRequest('mt', mtPayload({ allowedOrigins: ['https://not-allowed.example'] }), { origin: 'https://not-allowed.example' }, 'ProviderConfigError');
const cancelledMT = new AbortController(); cancelledMT.abort();
await rejectsWithoutRequest('mt', mtPayload(), { ...context, signal: cancelledMT.signal }, 'AbortError');
complete(translationRequests[0]); await heldTranslations[0];
const replacementMT = networkHandlers.mt(mtPayload(), context); await settle();
assert.equal(requests.length, beforeMT + 5, 'MT单个结束只释放一个槽位');
const replacementMTRequest = requests.at(-1);
await assert.rejects(networkHandlers.mt(mtPayload({ concurrency: 4 }), context), /翻译已有请求/);
complete(translationRequests[1]); complete(translationRequests[2]); complete(replacementMTRequest); complete(independentASRRequest);
await Promise.all([...heldTranslations, replacementMT, independentASR]);

// Failures and actual cancellation both release their reserved slot through finally.
configs.asr.concurrency = 1;
const abortController = new AbortController();
const aborting = networkHandlers.asr(asrPayload({ concurrency: 4 }), { ...context, signal: abortController.signal });
const aborted = assert.rejects(aborting, (error) => error.name === 'AbortError');
await settle();
await assert.rejects(networkHandlers.asr(asrPayload({ concurrency: 4 }), context), /识别已有请求/);
abortController.abort(); await aborted;
assert.equal(aborts, 1, '取消必须中止真实mock transport');
const failing = networkHandlers.asr(asrPayload(), context);
const failed = assert.rejects(failing, /网络错误/);
await settle(); requests.at(-1).onerror(); await failed;
configs.mt.concurrency = 1;
const mtAbortController = new AbortController();
const abortingMT = networkHandlers.mt(mtPayload({ concurrency: 4 }), { ...context, signal: mtAbortController.signal });
const mtAborted = assert.rejects(abortingMT, (error) => error.name === 'AbortError');
await settle();
await assert.rejects(networkHandlers.mt(mtPayload({ concurrency: 4 }), context), /翻译已有请求/);
mtAbortController.abort(); await mtAborted;
assert.equal(aborts, 2, 'MT取消必须中止mock transport并由finally释放槽位');
const failingMT = networkHandlers.mt(mtPayload(), context);
const mtFailed = assert.rejects(failingMT, /网络错误/);
await settle(); requests.at(-1).onerror(); await mtFailed;
hold = false;
await networkHandlers.asr(asrPayload(), context);
await networkHandlers.mt(mtPayload(), context);
configs.accessMode = 'all';
await networkHandlers.asr(asrPayload(), { origin: 'https://another.example' });
await networkHandlers.mt(mtPayload(), { origin: 'https://another.example' });
await assert.rejects(networkHandlers.mt(mtPayload(), { origin: 'null' }), (e) => e.name === 'ProviderConfigError');
configs.accessMode = 'sites';
await assert.rejects(networkHandlers.mt(mtPayload(), { origin: 'https://another.example' }), (e) => e.name === 'ProviderConfigError');
delete globalThis.GM_xmlhttpRequest; delete globalThis.GM_getValue; delete globalThis.fetch;
console.log('PASS: 私有ASR/MT cap/一次read/并发3与第4拒绝/独立槽位/取消及失败释放/origin与revision/密钥与thinking');
