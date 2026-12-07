// Pure offline contract tests. Run from plugin root: node --test test/provider-api.test.mjs
// Every transport is replaced; importing this file never contacts a provider/browser/model.
import assert from 'node:assert/strict';
import test from 'node:test';
import { asr, mt, mtDeeplx, openAIEndpoint } from '../src/api.ts';

const secret = 'sk-offline-secret-never-echo';
const originalGM = globalThis.GM_xmlhttpRequest;
const originalFetch = globalThis.fetch;
const speech = { text: 'Hello', segments: [{ start: 0, end: 1.25, text: 'Hello' }] };
const audio = (extra = {}) => ({ server: 'https://api.example', model: 'speech-model',
  buf: new Uint8Array([0, 1, 2]).buffer, mime: 'audio/mp4', lang: 'auto', ...extra });
const translation = (extra = {}) => ({ server: 'https://api.example/v1', model: 'chat-model',
  texts: ['Hello', 'World'], target: '简体中文', ...extra });
const completion = (content, finish_reason = 'stop') => ({ choices: [{ message: { content }, finish_reason }] });
const configError = (error) => error.name === 'ProviderConfigError';
const noSecret = (error) => !String(error.message).includes(secret);
let calls = [];
let aborted = 0;
function mockGM(replies) {
  calls = []; aborted = 0;
  const queue = replies.slice();
  globalThis.fetch = () => { throw new Error('Unexpected fetch: real networking is forbidden'); };
  globalThis.GM_xmlhttpRequest = (opts) => {
    calls.push(opts);
    assert.ok(queue.length, 'unexpected extra GM request');
    const reply = queue.shift();
    queueMicrotask(() => {
      if (typeof reply === 'function') return reply(opts);
      opts.onload({ status: 200, finalUrl: opts.url,
        responseText: JSON.stringify(reply) });
    });
    return { abort() { aborted++; opts.onabort(); } };
  };
}

await test('OpenAI compatible provider API — offline only', async (t) => {
  try {
    await t.test('endpoint handles origin, v1, custom prefix, full endpoint and trailing slash', () => {
      for (const base of ['https://api.example', 'https://api.example/', 'https://api.example/v1',
        'https://api.example/v1/', 'https://api.example/v1/audio/transcriptions']) {
        assert.equal(openAIEndpoint(base, 'asr'), 'https://api.example/v1/audio/transcriptions');
        assert.equal(openAIEndpoint(base, 'mt'), 'https://api.example/v1/chat/completions');
      }
      for (const base of ['https://api.example/custom/openai/v1',
        'https://api.example/custom/openai/v1/chat/completions/']) {
        assert.equal(openAIEndpoint(base, 'asr'), 'https://api.example/custom/openai/v1/audio/transcriptions');
        assert.equal(openAIEndpoint(base, 'mt'), 'https://api.example/custom/openai/v1/chat/completions');
      }
      assert.equal(openAIEndpoint('http://192.0.2.10:8000', 'mt'),
        'http://192.0.2.10:8000/v1/chat/completions');
      assert.equal(openAIEndpoint('https://api.example/v1', 'audio/transcriptions'),
        'https://api.example/v1/audio/transcriptions');
      for (const base of ['', 'not a url', 'ftp://api.example', 'https://u:p@api.example',
        'https://u@api.example', 'https://api.example?key=' + secret, 'https://api.example#hash',
        'https://api.example?', 'https://api.example#']) {
        assert.throws(() => openAIEndpoint(base, 'asr'), (e) => configError(e) && noSecret(e));
      }
      assert.throws(() => openAIEndpoint('https://api.example', '__proto__'), configError);
    });

    await t.test('ASR fMP4, word+segment, headers only key, anonymous and redirect policy', async () => {
      mockGM([speech]);
      assert.deepEqual(await asr(audio({ apiKey: secret, timestamps: 'word', lang: 'en' })), speech);
      const req = calls[0];
      assert.equal(req.url, 'https://api.example/v1/audio/transcriptions');
      assert.equal(req.headers.Authorization, 'Bearer ' + secret);
      assert.equal(req.anonymous, true); assert.equal(req.redirect, 'error');
      assert.equal(req.data.get('model'), 'speech-model');
      assert.equal(req.data.get('response_format'), 'verbose_json');
      assert.deepEqual(req.data.getAll('timestamp_granularities[]'), ['word', 'segment']);
      assert.equal(req.data.get('language'), 'en');
      assert.equal(req.data.get('file').name, 'clip.mp4');
      assert.equal(req.data.get('file').type, 'audio/mp4');
      assert.ok(!req.url.includes(secret));
      assert.ok(![...req.data.values()].some((value) => typeof value === 'string' && value.includes(secret)));
      assert.equal(req.headers['Content-Type'], undefined, 'multipart boundary belongs to transport');
    });

    await t.test('segment mode sends only segment; TS/default word remain compatible', async () => {
      mockGM([speech, speech]);
      await asr(audio({ timestamps: 'segment', mime: 'video/mp2t' }));
      assert.deepEqual(calls[0].data.getAll('timestamp_granularities[]'), ['segment']);
      assert.equal(calls[0].data.get('file').name, 'clip.ts');
      assert.equal(calls[0].data.has('language'), false);
      await asr(audio());
      assert.deepEqual(calls[1].data.getAll('timestamp_granularities[]'), ['word', 'segment']);
      await assert.rejects(asr(audio({ timestamps: 'invalid' })), configError);
      assert.equal(calls.length, 2);
    });

    await t.test('ASR accepts null for unused granularity without inventing timing arrays', async () => {
      const segmentResponse = { ...speech, words: null };
      const wordResponse = { text: 'Hello', segments: null, words: [{ start: 0, end: 1.25, word: 'Hello' }] };
      mockGM([segmentResponse, wordResponse, { text: '', segments: [], words: null }]);
      assert.deepEqual(await asr(audio({ timestamps: 'segment' })), speech);
      assert.deepEqual(calls[0].data.getAll('timestamp_granularities[]'), ['segment']);
      assert.deepEqual(await asr(audio()), { text: 'Hello', words: wordResponse.words });
      assert.deepEqual(await asr(audio({ timestamps: 'segment' })), { text: '', segments: [] });
      for (const response of [
        { text: 'Hello', segments: null, words: null },
        { text: '', segments: null, words: null },
        { text: 'Hello', segments: [], words: null },
        { ...speech, words: {} },
        { ...speech, words: '[]' },
        { ...speech, words: [{ start: '0', end: 1, word: 'Hello' }] },
      ]) {
        mockGM([response]);
        await assert.rejects(asr(audio({ timestamps: 'segment' })), configError);
      }
    });

    await t.test('ASR validates finite relative seconds, schema and missing timestamp support', async () => {
      const words = { words: [{ start: 0, end: 0.5, word: 'Hi' }] };
      mockGM([words, { text: '', segments: [], words: [] }]);
      assert.deepEqual(await asr(audio()), words);
      assert.deepEqual(await asr(audio()), { text: '', segments: [], words: [] });
      for (const data of [{ text: 'has text', segments: [], words: [] }, { text: 'only text' },
        {}, null, [], { segments: {} }, { segments: null }, { text: 42, segments: [] },
        { segments: [{ start: -1, end: 1, text: 'Hi' }] },
        { segments: [{ start: '0', end: 1, text: 'Hi' }] },
        { segments: [{ start: 2, end: 1, text: 'Hi' }] },
        { words: [{ start: 0, end: null, word: 'Hi' }] },
        { words: [{ start: 0, end: 1, word: '' }] },
        { ...speech, words: [{ start: 0, end: 1 }] }]) {
        mockGM([data]);
        await assert.rejects(asr(audio()), configError);
      }
    });

    await t.test('HTTP400/401/403/404 permanent, 429/5xx retryable, errors never echo body', async () => {
      for (const status of [400, 401, 403, 404, 429, 500]) {
        mockGM([(opts) => opts.onload({ status, responseText: secret, finalUrl: opts.url })]);
        await assert.rejects(asr(audio()), (error) => {
          assert.equal(error.name, [400, 401, 403, 404].includes(status) ? 'ProviderConfigError' : 'Error');
          assert.match(error.message, new RegExp('HTTP ' + status));
          assert.ok(noSecret(error));
          if (status === 400) assert.match(error.message, /音频格式.*verbose_json.*时间戳/);
          return true;
        });
      }
      mockGM([(opts) => opts.onload({ status: 200, responseText: secret })]);
      await assert.rejects(asr(audio()), noSecret);
    });

    await t.test('unsafe URLs/key HTTP rejected before sending; trusted keyless LAN and key loopback allowed', async () => {
      mockGM([speech, speech, speech, speech]);
      await assert.rejects(asr(audio({ server: 'http://api.example', apiKey: secret })), configError);
      await assert.rejects(asr(audio({ server: 'http://127.attacker.example', apiKey: secret })), configError);
      await assert.rejects(asr(audio({ apiKey: 'bad\nkey' })), configError);
      await assert.rejects(asr(audio({ server: 'https://api.example?key=' + secret })), configError);
      assert.equal(calls.length, 0);
      await asr(audio({ server: 'http://192.0.2.10:8000' }));
      for (const server of ['http://localhost:8000', 'http://127.0.0.2:8000', 'http://[::1]:8000']) {
        await asr(audio({ server, apiKey: secret }));
        assert.equal(calls.at(-1).headers.Authorization, 'Bearer ' + secret);
      }
    });

    await t.test('GM redirect callback aborts; cross-origin finalUrl rejects as supplementary check', async () => {
      mockGM([(opts) => opts.onredirect({ redirectUrl: 'https://elsewhere.example' })]);
      await assert.rejects(asr(audio({ apiKey: secret })), configError);
      assert.equal(aborted, 1);
      mockGM([(opts) => opts.onload({ status: 200, responseText: JSON.stringify(speech),
        finalUrl: 'https://elsewhere.example/v1/audio/transcriptions' })]);
      await assert.rejects(asr(audio({ apiKey: secret })), configError);
      // This observes a completed redirect, not proof that an unsupported manager prevented leakage.
    });

    await t.test('MT strict JSON multi-line, optional temperature and only generic parameters', async () => {
      mockGM([completion('```json\n["你好", "世界"]\n```'), completion('["你好", "世界"]')]);
      assert.deepEqual(await mt(translation({ apiKey: secret })), ['你好', '世界']);
      const req = calls[0];
      const body = JSON.parse(req.data);
      assert.equal(req.url, 'https://api.example/v1/chat/completions');
      assert.equal(req.headers.Authorization, 'Bearer ' + secret);
      assert.equal(req.anonymous, true); assert.equal(req.redirect, 'error');
      assert.equal(body.stream, false); assert.equal(body.max_tokens, 320);
      assert.equal(Object.hasOwn(body, 'temperature'), false);
      assert.deepEqual(Object.keys(body).sort(), ['max_tokens', 'messages', 'model', 'stream']);
      assert.ok(!req.data.includes(secret));
      await mt(translation({ temperature: 0.2 }));
      assert.equal(JSON.parse(calls[1].data).temperature, 0.2);
    });

    await t.test('thinking extension is opt-in; reasoning-only output pauses instead of repeated billing', async () => {
      mockGM([completion('["你好", "世界"]')]);
      assert.deepEqual(await mt(translation({ thinking: 'disabled' })), ['你好', '世界']);
      assert.deepEqual(JSON.parse(calls[0].data).thinking, { type: 'disabled' });
      mockGM([{ choices: [{ finish_reason: 'length', message: { content: '', reasoning_content: 'internal-only' } }] }]);
      await assert.rejects(mt(translation()), (e) => configError(e) && /reasoning_content/.test(e.message));
      assert.equal(calls.length, 1);
    });

    await t.test('MT format mismatch falls back line-by-line without padding/flattening', async () => {
      mockGM([completion('["wrong count"]'), completion('你好'), completion('["世界"]')]);
      assert.deepEqual(await mt(translation()), ['你好', '世界']);
      assert.equal(calls.length, 3);
      assert.equal(JSON.parse(calls[1].data).messages[1].content, 'Hello');
      assert.equal(JSON.parse(calls[2].data).messages[1].content, 'World');
      mockGM([completion('[["nested"], "wrong"]'), completion('["extra", "entry"]')]);
      await assert.rejects(mt(translation()), /严格一致/);
      assert.equal(calls.length, 2);
      mockGM([completion('["cut"]', 'length')]);
      await assert.rejects(mt(translation()), /token/);
      assert.equal(calls.length, 1, 'transport/protocol failures never get line fallback');
      mockGM([(opts) => opts.onload({ status: 401, responseText: secret })]);
      await assert.rejects(mt(translation()), (e) => configError(e) && noSecret(e));
      assert.equal(calls.length, 1);
    });

    await t.test('actual GM handle cancellation, pre-aborted signal and shared timeout budget', async () => {
      mockGM([() => {}]);
      const controller = new AbortController();
      const promise = asr(audio(), { signal: controller.signal });
      controller.abort();
      await assert.rejects(promise, (e) => e.name === 'AbortError');
      assert.equal(aborted, 1);
      await assert.rejects(asr(audio(), { signal: controller.signal }), (e) => e.name === 'AbortError');
      assert.equal(calls.length, 1);
      mockGM([() => {}]);
      await assert.rejects(asr(audio(), { timeoutMs: 15 }), (e) => e.name === 'TimeoutError');
      assert.equal(aborted, 1);
      mockGM([completion('bad JSON'), () => {}]);
      await assert.rejects(mt(translation(), { timeoutMs: 20 }), (e) => e.name === 'TimeoutError');
      assert.equal(calls.length, 2, 'fallback shares original budget');
      assert.equal(aborted, 1);
      mockGM([]);
      await assert.rejects(asr(audio(), { deadlineAt: Date.now() - 1 }), (e) => e.name === 'TimeoutError');
      assert.equal(calls.length, 0);
    });

    await t.test('fetch fallback explicitly omits credentials and blocks redirects, with real abort signal', async () => {
      delete globalThis.GM_xmlhttpRequest;
      let captured;
      globalThis.fetch = async (url, opts) => {
        captured = { url, ...opts };
        return { ok: true, text: async () => JSON.stringify(speech) };
      };
      await asr(audio({ apiKey: secret }));
      assert.equal(captured.redirect, 'error');
      assert.equal(captured.credentials, 'omit');
      assert.equal(captured.headers.Authorization, 'Bearer ' + secret);
      globalThis.fetch = async () => { throw new Error(secret); };
      await assert.rejects(asr(audio()), noSecret);
      globalThis.fetch = async () => ({ ok: false, status: 403 });
      await assert.rejects(asr(audio()), configError);
      globalThis.fetch = (_url, opts) => new Promise((_resolve, reject) => {
        captured = opts;
        opts.signal.addEventListener('abort', () => reject(opts.signal.reason), { once: true });
      });
      const controller = new AbortController();
      const promise = asr(audio(), { signal: controller.signal });
      controller.abort();
      await assert.rejects(promise, (e) => e.name === 'AbortError');
      assert.equal(captured.signal.aborted, true);
    });

    await t.test('DeepLX export remains compatible and never receives OpenAI key', async () => {
      mockGM([{ code: 200, data: '你好' }, { code: 200, data: '世界' }]);
      assert.deepEqual(await mtDeeplx(translation({ apiKey: secret })), ['你好', '世界']);
      assert.equal(calls[0].url, 'http://127.0.0.1:1188/translate');
      for (const req of calls) {
        assert.equal(req.headers.Authorization, undefined);
        assert.ok(!req.url.includes(secret)); assert.ok(!req.data.includes(secret));
      }
      mockGM([{ code: 500, message: secret }]);
      await assert.rejects(mtDeeplx(translation()), noSecret);
    });
  } finally {
    if (originalGM === undefined) delete globalThis.GM_xmlhttpRequest;
    else globalThis.GM_xmlhttpRequest = originalGM;
    globalThis.fetch = originalFetch;
  }
});
