// Pure mocked GM storage. No DOM, browser, build, network, API, or model is used.
import assert from 'node:assert/strict';
import test from 'node:test';

const V1 = 'pretrans.providers.v1';
const V2 = 'pretrans.profiles.v2';
const SECRET = 'private-key-never-public';
let sequence = 0;
function oldStore() {
  return {
    revision: 42, allowedOrigins: ['https://player.example', 'https://other.example'],
    asr: { baseUrl: 'https://asr.example/custom/v1/audio/transcriptions/', model: 'whisper-1', apiKey: SECRET, concurrency: 4, timestamps: 'segment' },
    mt: { baseUrl: 'https://mt.example/v1/chat/completions', model: 'translate', apiKey: 'mt-secret', concurrency: 3, thinking: 'disabled' },
    preservedUnknownField: { original: true },
  };
}
async function fixture(entries = [], options = {}) {
  const values = new Map(entries.map(([key, value]) => [key, structuredClone(value)]));
  const writes = [], reads = [], events = [];
  globalThis.fetch = () => { throw new Error('network forbidden'); };
  globalThis.localStorage = new Proxy({}, { get() { throw new Error('localStorage forbidden'); } });
  globalThis.window = { postMessage: (...args) => events.push(args) };
  globalThis.document = new Proxy({}, { get() { throw new Error('DOM forbidden'); } });
  globalThis.GM_getValue = async (key, fallback) => {
    reads.push(key);
    if (options.readError) throw new Error(`private raw error ${SECRET}`);
    return structuredClone(values.has(key) ? values.get(key) : fallback);
  };
  globalThis.GM_setValue = async (key, value) => {
    if (options.beforeWrite) await options.beforeWrite(key, value);
    if (options.writeError) throw new Error(`private raw error ${SECRET}`);
    writes.push({ key, value: structuredClone(value) });
    values.set(key, structuredClone(value));
  };
  const store = await import(`../src/profile-store.ts?fixture=${++sequence}`);
  return { store, values, writes, reads, events, options };
}
function draft(profile, overrides = {}) {
  return { id: profile.id, name: profile.name, baseUrl: profile.service.baseUrl, model: profile.service.model,
    concurrency: profile.service.concurrency, timestamps: profile.service.timestamps, thinking: profile.service.thinking, ...overrides };
}
function apply(catalog, overrides = {}) {
  return { activeAsrId: catalog.activeAsrId, activeMtId: catalog.activeMtId, accessMode: catalog.accessMode,
    expectedRevision: catalog.revision, ...overrides };
}
function publicOnly(value) {
  assert.equal(JSON.stringify(value).includes(SECRET), false);
  const visit = (item) => {
    if (!item || typeof item !== 'object') return;
    assert.equal('apiKey' in item, false);
    for (const child of Object.values(item)) visit(child);
  };
  visit(value);
}

test('new install defaults stay ephemeral; legacy is only unprivileged prefill and cannot authorize', async () => {
  const f = await fixture();
  const initial = await f.store.readProfileCatalog();
  assert.equal(initial.schemaVersion, 2);
  assert.equal(initial.revision, 0);
  assert.equal(initial.accessMode, 'sites');
  assert.equal(initial.activeAsrId, initial.asrProfiles[0].id);
  assert.equal(initial.activeMtId, initial.mtProfiles[0].id);
  const legacy = { server: 'http://proxy.example:9000/custom/v1/', llmModel: 'legacy-model', apiKey: SECRET, allowedOrigins: ['https://player.example'] };
  const value = await f.store.resolveProviders(legacy);
  assert.equal(value.mt.baseUrl, 'http://proxy.example:9000/custom/v1');
  assert.equal(value.mt.model, 'legacy-model');
  assert.equal(value.asr.apiKey, '');
  assert.equal(value.mt.apiKey, '');
  assert.deepEqual(value.allowedOrigins, []);
  assert.equal(f.store.isAllowed('https://player.example', value), false);
  assert.equal((await f.store.resolveProviders()).mt.model, 'legacy-model');
  assert.equal(f.writes.length, 0);
  assert.equal(f.values.size, 0);
});

test('validated v1 migrates exactly once across parallel reads, retains all credentials and leaves old record unchanged', async () => {
  const old = oldStore();
  const f = await fixture([[V1, old]]);
  const results = await Promise.all([f.store.readProfileCatalog(), f.store.publicProfileCatalog(), f.store.resolveProviders(), f.store.publicActiveProviders()]);
  const value = results[0];
  assert.equal(value.revision, old.revision);
  assert.equal(value.accessMode, 'sites');
  assert.equal(value.asrProfiles[0].name, '原有语音识别服务');
  assert.equal(value.mtProfiles[0].name, '原有翻译服务');
  assert.notEqual(value.asrProfiles[0].id, value.mtProfiles[0].id);
  assert.equal(value.asrProfiles[0].service.apiKey, SECRET);
  assert.equal(value.mtProfiles[0].service.apiKey, 'mt-secret');
  assert.equal(value.asrProfiles[0].service.concurrency, 4);
  assert.equal(value.mtProfiles[0].service.concurrency, 3);
  assert.equal(value.asrProfiles[0].service.timestamps, 'segment');
  assert.equal(value.mtProfiles[0].service.thinking, 'disabled');
  assert.equal(value.asrProfiles[0].service.baseUrl, 'https://asr.example/custom/v1');
  assert.equal(value.mtProfiles[0].service.baseUrl, 'https://mt.example/v1');
  assert.deepEqual(value.allowedOrigins, old.allowedOrigins);
  assert.deepEqual(f.values.get(V1), old);
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].key, V2);
  await f.store.readProfileCatalog();
  assert.equal(f.writes.length, 1);
  publicOnly(results[1]); publicOnly(results[3]);
  assert.deepEqual(f.events, []);
});

test('old missing allowlist and concurrency migrate safely; explicit default thinking survives', async () => {
  const old = oldStore();
  delete old.allowedOrigins; delete old.asr.concurrency; delete old.mt.concurrency;
  old.mt.thinking = 'default';
  const f = await fixture([[V1, old]]);
  const value = await f.store.resolveProviders();
  assert.equal(value.asr.concurrency, 1);
  assert.equal(value.mt.concurrency, 1);
  assert.equal(value.mt.thinking, 'default');
  assert.deepEqual(value.allowedOrigins, []);
  assert.deepEqual(f.values.get(V1), old);
});

test('public projections redact every key and are detached from GM data', async () => {
  const f = await fixture([[V1, oldStore()]]);
  const catalog = await f.store.publicProfileCatalog();
  const active = await f.store.publicActiveProviders();
  publicOnly(catalog); publicOnly(active);
  assert.equal(catalog.asrProfiles[0].service.hasKey, true);
  assert.equal(active.activeAsrName, '原有语音识别服务');
  assert.equal(active.activeMtName, '原有翻译服务');
  assert.equal(active.asr.timestamps, 'segment');
  catalog.allowedOrigins.push('https://evil.example');
  catalog.asrProfiles[0].name = 'mutated';
  active.mt.model = 'mutated';
  const privateValue = await f.store.resolveProviders();
  assert.equal(privateValue.mt.model, 'translate');
  assert.equal(privateValue.allowedOrigins.includes('https://evil.example'), false);
  assert.equal(privateValue.asr.apiKey, SECRET);
  assert.equal((await f.store.readProfileCatalog()).asrProfiles[0].name, '原有语音识别服务');
});

test('add and edit standby profiles without activation, switch saved credentials, then delete inactive only', async () => {
  const f = await fixture();
  let value = await f.store.publicProfileCatalog();
  const originalId = value.activeAsrId;
  value = await f.store.saveProfile('asr', { name: '备用识别', baseUrl: 'https://standby.example/audio/transcriptions/', model: 'whisper-1', concurrency: 2, timestamps: 'word', enteredKey: SECRET }, value.revision);
  assert.equal(value.revision, 1);
  assert.equal(value.asrProfiles.length, 2);
  const standby = value.asrProfiles.find((profile) => profile.id !== originalId);
  assert.ok(standby);
  assert.equal(value.activeAsrId, originalId);
  assert.equal((await f.store.resolveProviders()).asr.apiKey, '');
  value = await f.store.saveProfile('asr', draft(standby, { name: '备用改名', concurrency: 3 }), value.revision);
  assert.equal(value.activeAsrId, originalId);
  assert.equal((await f.store.resolveProviders()).asr.apiKey, '');
  await assert.rejects(f.store.deleteProfile('asr', originalId, value.revision), /当前使用/);
  await assert.rejects(f.store.deleteProfile('mt', value.activeMtId, value.revision), /最后一个/);
  value = await f.store.applyProfiles(apply(value, { activeAsrId: standby.id }));
  const active = await f.store.resolveProviders();
  assert.equal(active.asr.apiKey, SECRET, 'switching existing profile never requires key reentry');
  assert.equal(active.asr.concurrency, 3);
  assert.equal((await f.store.publicActiveProviders()).activeAsrName, '备用改名');
  value = await f.store.deleteProfile('asr', originalId, value.revision);
  assert.equal(value.asrProfiles.length, 1);
  await assert.rejects(f.store.deleteProfile('asr', standby.id, value.revision), /最后一个/);
  publicOnly(value);
  assert.deepEqual(f.events, []);
});

test('keys stay private and preserved; normalized address changes require explicit reentry or clear', async () => {
  const f = await fixture([[V1, oldStore()]]);
  let value = await f.store.publicProfileCatalog();
  const id = value.activeAsrId;
  value = await f.store.saveProfile('asr', draft(value.asrProfiles[0], { model: 'updated', baseUrl: 'https://asr.example/custom/v1/audio/transcriptions/' }), value.revision);
  assert.equal((await f.store.resolveProviders()).asr.apiKey, SECRET);
  const profile = value.asrProfiles[0];
  for (const baseUrl of ['https://different.example/v1', 'https://asr.example/other/v1']) {
    await assert.rejects(f.store.saveProfile('asr', draft(profile, { baseUrl }), value.revision), /重新输入密钥或勾选清除/);
  }
  await assert.rejects(f.store.saveProfile('asr', draft(profile, { apiKey: 'injected' }), value.revision), /enteredKey/);
  await assert.rejects(f.store.saveProfile('asr', draft(profile, { enteredKey: 'new-key', clearKey: true }), value.revision), /同时/);
  value = await f.store.saveProfile('asr', draft(profile, { baseUrl: 'https://different.example/v1', enteredKey: 'new-key' }), value.revision);
  assert.equal(value.activeAsrId, id);
  assert.equal((await f.store.resolveProviders()).asr.apiKey, 'new-key');
  value = await f.store.saveProfile('asr', draft(value.asrProfiles[0], { baseUrl: 'http://remote.example/v1', clearKey: true }), value.revision);
  assert.equal((await f.store.resolveProviders()).asr.apiKey, '');
  assert.equal(value.asrProfiles[0].service.hasKey, false);
  await assert.rejects(f.store.saveProfile('asr', draft(value.asrProfiles[0], { baseUrl: 'http://other.example/v1' }), value.revision), /重新输入密钥或勾选清除/);
});

test('all allows only valid canonical HTTP(S) origins; switching back to sites preserves other sites', async () => {
  const f = await fixture([[V1, oldStore()]]);
  let value = await f.store.publicProfileCatalog();
  value = await f.store.applyProfiles(apply(value, { accessMode: 'all', origin: 'https://player.example', allowOrigin: false }));
  assert.deepEqual(value.allowedOrigins, oldStore().allowedOrigins, 'all must preserve even unchecked saved sites');
  const providers = await f.store.resolveProviders();
  assert.equal(f.store.isAllowed('https://new.example', providers), true);
  assert.equal(f.store.isAllowed('http://localhost:8000', providers), true);
  for (const origin of [undefined, null, {}, '', 'null', 'ftp://example.com', 'data:text/plain,hello', 'https://new.example/', 'https://new.example/path', 'https://new.example?x', 'https://new.example#x', 'https://user@new.example', 'https://@new.example', ' https://new.example', 'https://NEW.example', 'https://new.example:443']) {
    assert.equal(f.store.isAllowed(origin, providers), false, String(origin));
  }
  value = await f.store.applyProfiles(apply(value, { accessMode: 'sites', origin: 'https://player.example', allowOrigin: false }));
  assert.deepEqual(value.allowedOrigins, ['https://other.example']);
  value = await f.store.applyProfiles(apply(value, { origin: 'https://new.example', allowOrigin: true }));
  assert.deepEqual(value.allowedOrigins, ['https://other.example', 'https://new.example']);
  const sites = await f.store.resolveProviders();
  assert.equal(f.store.isAllowed('https://other.example', sites), true);
  assert.equal(f.store.isAllowed('https://player.example', sites), false);
  assert.equal(f.store.isAllowed('https://new.example', { allowedOrigins: sites.allowedOrigins }), true, 'missing accessMode defaults to sites');
  await assert.rejects(f.store.applyProfiles(apply(value, { activeMtId: 'nonexistent' })), /不存在/);
  await assert.rejects(f.store.applyProfiles(apply(value, { origin: undefined, allowOrigin: true })), /未知网站/);
});

test('parallel mutations serialize pending GM writes and reject stale expected revision; queue recovers', async () => {
  const f = await fixture();
  const initial = await f.store.publicProfileCatalog();
  let release, entered;
  const blocked = new Promise((resolve) => { entered = resolve; });
  const writeGate = new Promise((resolve) => { release = resolve; });
  f.options.beforeWrite = async () => { entered(); await writeGate; };
  const first = f.store.saveProfile('mt', draft(initial.mtProfiles[0], { model: 'first' }), initial.revision);
  await blocked;
  const second = f.store.saveProfile('mt', draft(initial.mtProfiles[0], { model: 'stale' }), initial.revision);
  const readDuringWrite = f.store.resolveProviders();
  release();
  const [a, b] = await Promise.allSettled([first, second]);
  assert.equal(a.status, 'fulfilled');
  assert.equal(b.status, 'rejected');
  assert.match(b.reason.message, /重新打开/);
  assert.equal(f.writes.length, 1);
  assert.equal((await readDuringWrite).mt.model, 'first');
  const next = await f.store.saveProfile('mt', draft(a.value.mtProfiles[0], { model: 'next' }), a.value.revision);
  assert.equal(next.revision, 2);
  assert.equal(f.writes.length, 2);
});

test('invalid v1/v2 never get overwritten or fall back to defaults; storage errors are sanitized', async () => {
  const old = oldStore();
  for (const invalid of [false, '', '{bad json', {}, { ...old, revision: 0 }, { ...old, allowedOrigins: ['https://player.example/path'] }, { ...old, mt: { ...old.mt, apiKey: null } }, { ...old, asr: { ...old.asr, timestamps: 'invalid' } }]) {
    const f = await fixture([[V1, invalid]]);
    await assert.rejects(f.store.publicProfileCatalog(), /迁移失败/);
    await assert.rejects(f.store.saveProfile('mt', { name: 'new', baseUrl: 'https://example.com', model: 'model', concurrency: 1 }, 0), /迁移失败/);
    assert.equal(f.writes.length, 0);
    assert.deepEqual(f.values.get(V1), invalid);
    assert.equal(f.values.has(V2), false);
  }
  const seed = await fixture([[V1, old]]);
  const valid = await seed.store.readProfileCatalog();
  for (const invalid of [false, '', {}, { ...valid, schemaVersion: 1 }, { ...valid, revision: 0 }, { ...valid, accessMode: 'invalid' }, { ...valid, activeAsrId: 'missing' }, { ...valid, asrProfiles: [] }, { ...valid, mtProfiles: [{ ...valid.mtProfiles[0], id: valid.asrProfiles[0].id }] }]) {
    const f = await fixture([[V2, invalid], [V1, old]]);
    await assert.rejects(f.store.readProfileCatalog(), /配置无效/);
    await assert.rejects(f.store.applyProfiles(apply(valid)), /配置无效/);
    assert.equal(f.writes.length, 0);
    assert.deepEqual(f.values.get(V2), invalid);
    assert.deepEqual(f.values.get(V1), old);
  }
  for (const options of [{ readError: true }, { writeError: true }]) {
    const f = await fixture([[V1, old]], options);
    await assert.rejects(f.store.publicProfileCatalog(), (error) => !error.message.includes(SECRET) && /权限/.test(error.message));
    assert.equal(f.values.has(V2), false);
    assert.deepEqual(f.values.get(V1), old);
    assert.equal(f.writes.length, 0);
  }
});

test('strict draft validation rejects unsafe fields; HTTPS and exact loopback keys work; no-key HTTP works', async () => {
  const f = await fixture();
  const value = await f.store.publicProfileCatalog();
  const valid = { name: '测试', baseUrl: 'https://example.com/v1', model: 'model', concurrency: 1 };
  const invalids = [
    { name: '' }, { name: ' '.repeat(2) }, { name: 'x'.repeat(81) }, { name: 'bad\nname' },
    { model: '' }, { model: 'bad\nmodel' }, { enteredKey: 'bad key' }, { enteredKey: null }, { clearKey: 'true' },
    { concurrency: 0 }, { concurrency: 5 }, { concurrency: 1.5 }, { concurrency: '2' }, { thinking: 'invalid' },
    { id: 'not-found' }, { id: '../bad' }, { apiKey: SECRET },
    ...['ftp://host/v1', 'https://user:pass@host/v1', 'https://@host/v1', 'https://host/v1?', 'https://host/v1#', 'https://ho\nst/v1'].map((baseUrl) => ({ baseUrl })),
    ...['http://remote.example', 'http://127.0.0.2', 'http://localhost.evil', 'http://[::2]'].map((baseUrl) => ({ baseUrl, enteredKey: SECRET })),
  ];
  for (const invalid of invalids) {
    await assert.rejects(f.store.saveProfile('mt', { ...valid, ...invalid }, value.revision), (error) => !error.message.includes(SECRET));
    assert.equal(f.writes.length, 0, JSON.stringify(invalid));
  }
  await assert.rejects(f.store.saveProfile('asr', { ...valid, timestamps: 'none' }, 0), /时间戳/);
  let current = value;
  for (const baseUrl of ['https://cloud.example/v1', 'http://127.0.0.1:8000/v1', 'http://localhost:8000/v1', 'http://[::1]:8000/v1']) {
    current = await f.store.saveProfile('mt', { ...valid, baseUrl, enteredKey: SECRET }, current.revision);
    publicOnly(current);
  }
  current = await f.store.saveProfile('mt', { ...valid, baseUrl: 'http://remote.example' }, current.revision);
  const remote = current.mtProfiles.find((profile) => profile.service.baseUrl === 'http://remote.example/v1');
  assert.equal(remote.service.hasKey, false);
});

test('each kind permits at most 32 valid unique IDs and at least one profile', async () => {
  const f = await fixture();
  let value = await f.store.publicProfileCatalog();
  for (let index = 1; index < 32; index++) {
    value = await f.store.saveProfile('mt', { name: `服务${index}`, baseUrl: 'https://example.com', model: 'model', concurrency: 1 }, value.revision);
  }
  assert.equal(value.mtProfiles.length, 32);
  assert.equal(new Set([...value.asrProfiles, ...value.mtProfiles].map((profile) => profile.id)).size, 33);
  assert.ok(value.mtProfiles.every((profile) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(profile.id)));
  await assert.rejects(f.store.saveProfile('mt', { name: 'overflow', baseUrl: 'https://example.com', model: 'model', concurrency: 1 }, value.revision), /32/);
  value = await f.store.deleteProfile('mt', value.mtProfiles[1].id, value.revision);
  assert.equal(value.mtProfiles.length, 31);
  assert.equal(value.activeMtId, 'default-mt');
});

test('per-profile versions isolate standby saves and detect active key rotation without exposing secrets', async () => {
  const f = await fixture([[V1, oldStore()]]);
  let catalog = await f.store.publicProfileCatalog();
  const before = await f.store.publicActiveProviders();
  assert.equal(catalog.asrProfiles[0].updatedAt, 42);
  assert.equal(before.asrConfigVersion, `${catalog.activeAsrId}:42`);
  assert.equal(before.activeMtId, catalog.activeMtId);
  catalog = await f.store.saveProfile('asr', { name: '备用', baseUrl: 'https://backup.example', model: 'whisper-1', concurrency: 1, timestamps: 'word' }, catalog.revision);
  const afterStandby = await f.store.publicActiveProviders();
  assert.equal(afterStandby.asrConfigVersion, before.asrConfigVersion);
  assert.equal(afterStandby.mtConfigVersion, before.mtConfigVersion);
  assert.ok(afterStandby.revision > before.revision);
  assert.equal(catalog.asrProfiles[1].updatedAt, catalog.revision);
  catalog = await f.store.saveProfile('asr', draft(catalog.asrProfiles[0], { enteredKey: 'rotated-private-key' }), catalog.revision);
  const rotated = await f.store.publicActiveProviders();
  assert.notEqual(rotated.asrConfigVersion, before.asrConfigVersion);
  assert.equal(rotated.mtConfigVersion, before.mtConfigVersion);
  assert.equal(rotated.asr.hasKey, true);
  publicOnly(rotated);
  assert.equal(JSON.stringify(rotated).includes('rotated-private-key'), false);
  const legacyV2 = f.values.get(V2);
  for (const profile of [...legacyV2.asrProfiles, ...legacyV2.mtProfiles]) delete profile.updatedAt;
  f.values.set(V2, legacyV2);
  assert.equal((await f.store.readProfileCatalog()).asrProfiles[0].updatedAt, 0);
  assert.equal((await f.store.publicActiveProviders()).asrConfigVersion, `${catalog.activeAsrId}:0`);
});

test('missing GM permissions never persists defaults and cannot overwrite keys through fallback', async () => {
  const f = await fixture();
  delete globalThis.GM_getValue;
  delete globalThis.GM_setValue;
  assert.equal((await f.store.readProfileCatalog()).revision, 0);
  await assert.rejects(f.store.saveProfile('mt', { name: 'test', baseUrl: 'https://example.com', model: 'model', concurrency: 1 }, 0), /localStorage/);
  assert.equal(f.writes.length, 0);
});
