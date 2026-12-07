// 无浏览器/模型/网络：验证单脚本直连及扩展 source:null 的后备桥。
import assert from 'node:assert/strict';
import { CHANNEL, BRIDGE_VERSION, isLocalMessage } from '../src/rpc-common.ts';

const origin = 'https://player.example';
const listeners = [];
const sent = [];
globalThis.window = {
  location: { origin },
  addEventListener(type, callback) { if (type === 'message') listeners.push(callback); },
  postMessage(data, target, transfer) {
    assert.equal(target, '*');
    const clone = structuredClone(data, { transfer: transfer || [] });
    sent.push(clone);
    // 扩展发出的消息允许source为null，这是上一版遗漏的路径。
    queueMicrotask(() => listeners.slice().forEach((fn) => fn({ data: clone, origin, source: null })));
  },
};
assert.equal(isLocalMessage({ origin, source: null }), true);
assert.equal(isLocalMessage({ origin: 'https://unrelated.example', source: null }), false);
assert.equal(isLocalMessage({ origin, source: {} }), false);

const direct = await import('../src/rpc-client.ts?direct-unit');
let posts = sent.length;
let stopped = false;
direct.installDirectTransport({
  ping: () => 'pong',
  providers: async () => ({ revision: 1 }),
  asr: async (p) => ({ length: p.buf.byteLength }),
  mt: (p, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => { stopped = true; reject(signal.reason); }, { once: true });
  }),
});
assert.equal(await direct.rpc('ping', {}), 'pong');
assert.equal(direct.getBridgeStatus().mode, 'direct');
assert.equal(sent.length, posts, '直连不得发送握手或postMessage');
const data = new Uint8Array([1, 2, 3]);
assert.deepEqual(await direct.rpc('asr', { providerRevision: 1, buf: data.buffer }, [data.buffer]), { length: 3 });
const ctrl = new AbortController();
const request = direct.rpc('mt', { providerRevision: 1, target: '中文', texts: ['A'] }, null, 1000, { signal: ctrl.signal });
await Promise.resolve(); ctrl.abort();
await assert.rejects(request, (e) => e.name === 'AbortError');
assert.equal(stopped, true, '取消必须传到实际处理器');
assert.equal(sent.length, posts, '直接请求和取消均不走消息桥');

const bridge = await import('../src/rpc-client.ts?bridge-unit');
const ping = bridge.rpc('ping', {}, null, 1500);
assert.equal(bridge.getBridgeStatus().ready, false);
const { installServer } = await import('../src/rpc-server.ts?bridge-unit');
installServer({
  ping: () => 'pong',
  providers: async () => ({ revision: 1 }),
  asr: async (p) => ({ bytes: p.buf.byteLength }),
  mt: async (p) => p.texts.map((x) => '译:' + x),
});
assert.equal(await ping, 'pong', '网络模块后启动也能握手恢复');
assert.equal(bridge.getBridgeStatus().version, BRIDGE_VERSION);
assert.deepEqual(await bridge.rpc('providers', { action: 'get' }, null, 1000), { revision: 1 });
await assert.rejects(bridge.rpc('providers', { action: 'set', apiKey: 'must-not-save' }, null, 1000), /未知字段|仅允许/);
const audio = new Uint8Array([1, 2, 3]);
assert.deepEqual(await bridge.rpc('asr', { providerRevision: 1, buf: audio.buffer }, [audio.buffer], 1000), { bytes: 3 });
assert.equal(audio.byteLength, 0, '后备桥在就绪后才转移音频所有权');
assert.ok(sent.some((m) => m.ch === CHANNEL && m.dir === 'hello'));
window.__pretransBooted = true;
window.__pretransVersion = '1.3.0';
const { bootCapture } = await import('../src/capture-main.ts');
assert.equal(bootCapture().ok, false, '旧版仍在运行不能假装单脚本已启动');
window.__pretransVersion = BRIDGE_VERSION;
assert.equal(bootCapture().ok, false, '未完成初始化不能误发成功ACK');
window.__pretransInitialized = true;
assert.equal(bootCapture().already, true, '同版已完整启动不重复hook');
delete globalThis.window;
console.log('PASS: 单脚本直连/取消 + source:null 后备桥/延迟启动/音频转移 + 旧版启动冲突');
