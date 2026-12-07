// Offline UI contract tests only: mocked DOM + GM, never browser/network/model requests.
import assert from 'node:assert/strict';
import test from 'node:test';
import { CHANNEL } from '../src/rpc-common.ts';

const STORE_KEY = 'pretrans.profiles.v2';
const SECRET = 'private-key-do-not-expose';
let sequence = 0;
class Element {
  constructor(tag) {
    this.tagName = tag; this.children = []; this.handlers = {}; this.attributes = {};
    this.value = ''; this.checked = false; this.textContent = ''; this.name = ''; this.style = {};
    this.classList = { add: (name) => { this.className = name; } };
  }
  appendChild(child) { if (child.parent) child.remove(); child.parent = this; this.children.push(child); return child; }
  replaceChildren() { for (const child of this.children) child.parent = null; this.children = []; }
  setAttribute(name, value) { this.attributes[name] = value; }
  addEventListener(type, fn) { this.handlers[type] = fn; }
  removeEventListener(type) { delete this.handlers[type]; }
  dispatchEvent(event) { return this.handlers[event.type]?.(event); }
  attachShadow(options) { this.shadowOptions = options; this.privateRoot = new Element('shadow'); return this.privateRoot; }
  get shadowRoot() { return null; }
  get descendants() { return this.children.flatMap((child) => [child, ...child.descendants]); }
  get elements() { return { namedItem: (name) => this.descendants.find((element) => element.name === name) }; }
  get lastElementChild() { return this.children.at(-1); }
  querySelectorAll(selector) {
    if (selector === 'input[type="password"]') return this.descendants.filter((el) => el.tagName === 'input' && el.type === 'password');
    if (selector === 'button') return this.descendants.filter((el) => el.tagName === 'button');
    return this.descendants.filter((el) => ['button', 'input', 'select', 'summary'].includes(el.tagName));
  }
  closest() { return null; }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this); this.parent = null; }
  focus() { this.focused = true; }
}
function stored({ accessMode = 'sites' } = {}) {
  const service = (kind, model) => ({ baseUrl: `https://${kind}.example/v1`, model, apiKey: SECRET, concurrency: 1, ...(kind === 'asr' ? { timestamps: 'segment' } : { thinking: 'disabled' }) });
  return {
    schemaVersion: 2, revision: 42, accessMode, allowedOrigins: ['https://other.example'], activeAsrId: 'asr-main', activeMtId: 'mt-main',
    asrProfiles: [{ id: 'asr-main', name: '主识别服务', service: service('asr', 'whisper-1') }, { id: 'asr-spare', name: '备用识别服务', service: service('asr', 'spare-asr') }],
    mtProfiles: [{ id: 'mt-main', name: '主翻译服务', service: service('mt', 'gpt-4o-mini') }, { id: 'mt-spare', name: '备用翻译服务', service: service('mt', 'spare-mt') }],
  };
}
async function fixture(initial = stored(), permissions = true) {
  let value = structuredClone(initial), writes = 0, menuCalls = 0, menuCallback, menuTitle;
  const body = new Element('body'), previousFocus = new Element('button');
  const messages = [], alerts = [], confirms = [], answers = [];
  globalThis.HTMLElement = Element;
  globalThis.document = { body, documentElement: body, activeElement: previousFocus, createElement: (tag) => new Element(tag), addEventListener(type, fn) { this[type] = fn; }, removeEventListener(type) { delete this[type]; } };
  globalThis.window = { location: { origin: 'https://player.example' }, postMessage(data, target) { assert.equal(target, '*'); messages.push(structuredClone(data)); } };
  globalThis.alert = (message) => alerts.push(message);
  globalThis.confirm = (message) => { confirms.push(message); return answers.shift() ?? true; };
  globalThis.localStorage = new Proxy({}, { get() { throw new Error('localStorage must not be used'); } });
  globalThis.fetch = () => { throw new Error('network must not be used'); };
  globalThis.GM_registerMenuCommand = (title, callback) => { menuCalls++; menuCallback = callback; menuTitle = title; };
  if (permissions) {
    globalThis.GM_getValue = async (key, fallback) => key === STORE_KEY && value !== null ? structuredClone(value) : fallback;
    globalThis.GM_setValue = async (key, next) => { assert.equal(key, STORE_KEY); writes++; value = structuredClone(next); };
  } else { delete globalThis.GM_getValue; delete globalThis.GM_setValue; }
  const mod = await import(`../src/provider-settings.ts?test=${++sequence}`);
  // Store reads are serialized across module users; advance microtasks without timers/network.
  const settle = async () => { for (let i = 0; i < 100; i++) await Promise.resolve(); };
  const getHost = () => (document.fullscreenElement || body).children.find((item) => item.attributes['data-pretrans-provider-panel']);
  const getForm = () => getHost()?.privateRoot.descendants.find((item) => item.tagName === 'form');
  return {
    mod, body, previousFocus, messages, alerts, confirms, answers, settle, getForm, getHost,
    field(name) { const field = getForm().elements.namedItem(name); assert.ok(field, `field ${name}`); return field; },
    section(kind) { return getForm().children.filter((item) => item.tagName === 'fieldset')[kind === 'asr' ? 0 : 1]; },
    async change(name, value) { const field = this.field(name); if (typeof value === 'boolean') field.checked = value; else field.value = value; field.handlers.change?.({ target: field }); await settle(); },
    error: () => getForm()?.descendants.find((item) => item.className === 'error').textContent,
    snapshot: () => structuredClone(value), writes: () => writes, menuCalls: () => menuCalls, menuTitle: () => menuTitle,
    async open(legacy, origin = 'https://player.example') { assert.deepEqual(await mod.openProviderSettings(legacy, origin), { opened: true }); await settle(); return getForm(); },
    async menu() { menuCallback(); await settle(); },
    async submit() { getForm().handlers.submit({ preventDefault() {} }); await settle(); },
    async click(label, kind) { const parent = kind ? this.section(kind) : getForm(); const el = parent.descendants.find((item) => item.tagName === 'button' && (item.textContent === label || label === '保存服务' && item.attributes['data-action'] === 'save-profile')); assert.ok(el, label); if (!el.disabled) el.handlers.click(); await settle(); return el; },
    profile(kind, id) { return this.snapshot()[`${kind}Profiles`].find((profile) => profile.id === id); },
  };
}

test('exports remain compatible and public values, closed panel, menu and notifications redact all saved keys', async () => {
  const f = await fixture();
  assert.equal((await f.mod.readProviders()).asr.apiKey, SECRET);
  const pub = await f.mod.publicProviders();
  assert.equal(pub.asr.hasKey, true); assert.equal(pub.activeAsrName, '主识别服务');
  assert.equal('apiKey' in pub.asr, false); assert.equal(JSON.stringify(pub).includes(SECRET), false);
  assert.equal(await f.mod.isOriginAllowed('https://other.example'), true);
  assert.equal(await f.mod.isOriginAllowed('https://player.example'), false);
  f.mod.installProviderMenu(); f.mod.installProviderMenu(); assert.equal(f.menuCalls(), 1);
  assert.equal(f.menuTitle(), '预翻译字幕：识别与翻译服务'); await f.menu();
  assert.equal(f.getHost().shadowRoot, null); assert.deepEqual(f.getHost().shadowOptions, { mode: 'closed' });
  assert.ok(f.getForm().descendants.some((el) => el.textContent === '识别与翻译服务'));
  assert.ok(f.getForm().descendants.some((el) => el.textContent === '已保存服务可在此浏览器的不同网站使用'));
  assert.ok(f.getForm().descendants.some((el) => el.textContent === '当前播放页：https://player.example'));
  await f.click('编辑', 'asr');
  assert.ok(f.section('asr').descendants.some((el) => el.textContent === '保存当前服务修改'));
  assert.ok(f.section('asr').descendants.some((el) => /正在使用的服务，保存修改后会更新后续请求/.test(el.textContent)));
  assert.equal(f.field('asr-key').value, ''); assert.match(f.field('asr-key').placeholder, /已保存/);
  assert.equal(f.getForm().descendants.some((el) => el.value === SECRET || el.textContent.includes(SECRET)), false);
  let notified = 0; const unsubscribe = f.mod.onProvidersChanged(() => { notified++; });
  f.mod.onProvidersChanged(() => { throw new Error('listener failure'); });
  f.field('asr-name').value = '重命名识别'; f.field('asr-concurrency').value = '3';
  await f.click('保存服务');
  assert.equal(f.profile('asr', 'asr-main').name, '重命名识别');
  assert.equal(f.profile('asr', 'asr-main').service.concurrency, 3);
  assert.equal(f.profile('asr', 'asr-main').service.apiKey, SECRET);
  assert.equal(notified, 1); unsubscribe();
  assert.deepEqual(f.messages, [{ ch: CHANNEL, dir: 'providers-changed' }]);
  assert.equal(JSON.stringify(f.messages).includes(SECRET), false);
});

test('selection/access stay unapplied; saving a spare preserves pending selections and only application activates them', async () => {
  const f = await fixture(); await f.open();
  await f.change('asr-profile', 'asr-spare'); await f.change('mt-profile', 'mt-spare');
  await f.change('allow-origin', true);
  assert.equal(f.writes(), 0); assert.equal(f.snapshot().activeAsrId, 'asr-main');
  assert.ok(f.section('asr').descendants.some((el) => /当前使用：主识别服务.*待应用/.test(el.textContent)));
  assert.ok(f.section('asr').descendants.some((el) => /语音将发送到：https:\/\/asr.example\/v1.*模型：spare-asr.*密钥已保存/.test(el.textContent)));
  await f.click('新增', 'asr'); f.field('asr-name').value = '新备用';
  await f.click('保存服务');
  assert.equal(f.writes(), 1); assert.equal(f.snapshot().asrProfiles.length, 3);
  assert.equal(f.snapshot().activeAsrId, 'asr-main');
  assert.equal(f.field('asr-profile').value, 'asr-spare'); assert.equal(f.field('mt-profile').value, 'mt-spare');
  assert.equal(f.field('allow-origin').checked, true); assert.deepEqual(f.snapshot().allowedOrigins, ['https://other.example']);
  await f.submit();
  assert.equal(f.writes(), 2); assert.equal(f.snapshot().activeAsrId, 'asr-spare'); assert.equal(f.snapshot().activeMtId, 'mt-spare');
  assert.deepEqual(f.snapshot().allowedOrigins, ['https://other.example', 'https://player.example']);
  assert.equal(await f.mod.isOriginAllowed('https://player.example'), true);
  assert.equal(f.messages.length, 2);
});

test('all-sites risk is confirmed once on first apply; cancellation restores sites without removing previous authorizations', async () => {
  const f = await fixture(); await f.open();
  await f.change('access-mode', 'all'); assert.equal(f.writes(), 0);
  f.answers.push(false); await f.submit();
  assert.equal(f.writes(), 0); assert.equal(f.field('access-mode').value, 'sites');
  assert.deepEqual(f.snapshot().allowedOrigins, ['https://other.example']);
  assert.match(f.confirms[0], /任何打开的网站都可利用此脚本调用已存服务，可能消耗额度。仅在信任环境启用/);
  await f.change('access-mode', 'all'); await f.submit();
  assert.equal(f.snapshot().accessMode, 'all'); assert.equal(f.confirms.length, 2);
  assert.equal(await f.mod.isOriginAllowed('https://new.example'), true);
  await f.change('asr-profile', 'asr-spare'); await f.submit();
  assert.equal(f.confirms.length, 2, 'existing all mode must not ask repeatedly');
  await f.change('access-mode', 'sites'); await f.submit();
  assert.deepEqual(f.snapshot().allowedOrigins, ['https://other.example']);
  assert.equal(await f.mod.isOriginAllowed('https://new.example'), false);
});

test('editing keeps blank keys, explicit clear removes them, and address changes require re-entry or clear', async () => {
  const f = await fixture(); await f.open(); await f.click('编辑', 'asr');
  f.field('asr-model').value = 'edited'; await f.click('保存服务');
  assert.equal(f.profile('asr', 'asr-main').service.apiKey, SECRET);
  await f.click('编辑', 'asr'); f.field('asr-url').value = 'https://new-asr.example/v1';
  await f.click('保存服务'); assert.match(f.error(), /重新输入密钥或勾选清除/); assert.equal(f.writes(), 1);
  f.field('asr-clear').checked = true; await f.click('保存服务');
  assert.equal(f.profile('asr', 'asr-main').service.apiKey, '');
  assert.equal(f.profile('mt', 'mt-main').service.apiKey, SECRET);
  await f.click('编辑', 'asr'); assert.equal(f.field('asr-key').value, '');
  f.field('asr-key').value = 'replacement-key'; await f.click('保存服务');
  assert.equal(f.profile('asr', 'asr-main').service.apiKey, 'replacement-key');
  assert.equal(f.getForm().descendants.some((el) => el.value === 'replacement-key'), false);
});

test('presets only prefill editor; dirty dropdown changes can be canceled; closing wipes entered keys and restores focus', async () => {
  const f = await fixture(); await f.open(); await f.click('编辑', 'asr');
  await f.click('OpenAI 官方', 'asr');
  assert.equal(f.field('asr-url').value, 'https://api.openai.com/v1'); assert.equal(f.field('asr-model').value, 'whisper-1');
  assert.equal(f.field('asr-timestamps').value, 'segment'); assert.equal(f.field('asr-key').value, '');
  assert.equal(f.writes(), 0); assert.equal(f.messages.length, 0);
  f.field('asr-key').value = 'unsaved-key';
  f.answers.push(false); await f.change('asr-profile', 'asr-spare');
  assert.equal(f.field('asr-profile').value, 'asr-main'); assert.equal(f.field('asr-key').value, 'unsaved-key');
  const key = f.field('asr-key'); await f.change('asr-profile', 'asr-spare');
  assert.equal(key.value, ''); assert.equal(f.field('asr-profile').value, 'asr-spare');
  await f.click('编辑', 'mt'); f.field('mt-key').value = 'discarded-key'; const secondKey = f.field('mt-key');
  f.getForm().handlers.keydown({ key: 'Escape', preventDefault() {} });
  assert.equal(secondKey.value, ''); assert.equal(f.body.children.length, 0); assert.equal(f.previousFocus.focused, true);
});

test('active and last profiles cannot be deleted; spare deletion confirmation contains neither URL nor key', async () => {
  const f = await fixture(); await f.open();
  const activeDelete = await f.click('删除', 'asr'); assert.equal(activeDelete.disabled, true); assert.equal(f.writes(), 0);
  await f.change('asr-profile', 'asr-spare');
  await f.click('删除', 'asr'); assert.equal(f.writes(), 1); assert.equal(f.snapshot().asrProfiles.length, 1);
  assert.equal(f.field('asr-profile').value, 'asr-main');
  assert.equal(f.confirms.length, 1); assert.equal(/https?:|private-key/.test(f.confirms[0]), false);
  assert.equal((await f.click('删除', 'asr')).disabled, true);
});

test('open returns immediately during GM read, mounts in fullscreen and follows fullscreen transitions', async () => {
  const f = await fixture(); const initial = stored(); let finishRead;
  globalThis.GM_getValue = () => new Promise((resolve) => { finishRead = resolve; });
  const fullscreen = new Element('section'); document.fullscreenElement = fullscreen;
  assert.deepEqual(await f.mod.openProviderSettings(), { opened: true });
  await f.settle(); assert.equal(fullscreen.children.length, 0); assert.equal(typeof finishRead, 'function');
  finishRead(initial); await f.settle();
  assert.equal(f.body.children.length, 0); assert.equal(fullscreen.children.length, 1);
  document.fullscreenElement = null; document.fullscreenchange();
  assert.equal(fullscreen.children.length, 0); assert.equal(f.body.children.length, 1);
});

test('missing GM permissions do not fall back to localStorage and failures never expose keys', async () => {
  const f = await fixture(null, false); await f.open(); await f.click('新增', 'mt');
  f.field('mt-name').value = '备用'; f.field('mt-key').value = SECRET;
  await f.click('保存服务'); assert.equal(f.writes(), 0); assert.match(f.error(), /更新脚本|权限/);
  assert.equal(f.error().includes(SECRET), false); assert.equal(f.messages.length, 0);
});
