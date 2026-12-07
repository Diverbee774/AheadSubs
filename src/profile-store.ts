import { isRecord } from './types.ts';
import type {
  AccessMode, ApplyProfiles, LegacySettings, PrivateProfile, PrivateProviders, PrivateService,
  ProfileCatalog, ProfileDraft, ProviderKind, PublicProfile, PublicProfileCatalog, PublicProviders,
  PublicService, TimestampMode,
} from './types.ts';

// Privileged sandbox only. This module never touches the DOM or emits page events.
const STORE_KEY = 'pretrans.profiles.v2';
const LEGACY_KEY = 'pretrans.providers.v1';
const LOCAL_URL = 'http://127.0.0.1:8000/v1';
const ASR_MODEL = 'deepdml/faster-whisper-large-v3-turbo-ct2';
const MT_MODEL = 'qwen2.5:1.5b';
let inheritedDefaults: LegacySettings | undefined;
let queue: Promise<void> = Promise.resolve();
let idSequence = 0;

// Reads share the mutation lock: simultaneous first reads cannot migrate twice, and a
// read cannot observe a pending GM write. Rejected operations must not poison the lock.
function serialized<T>(operation: () => Promise<T>): Promise<T> {
  const result = queue.then(operation);
  queue = result.then(() => undefined, () => undefined);
  return result;
}
function failure(message: string): Error { return new Error(message); }
function checkedOrigin(value: unknown): string {
  if (typeof value !== 'string') throw failure('网站须为完整 HTTP(S) origin。');
  let url: URL;
  try { url = new URL(value); } catch { throw failure('网站须为完整 HTTP(S) origin。'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.origin !== value) {
    throw failure('网站须为规范 HTTP(S) origin，不含路径、账号、查询参数或片段。');
  }
  return url.origin;
}
function checkedOrigins(value: unknown): string[] {
  if (!Array.isArray(value)) throw failure('已授权网站列表无效。');
  return [...new Set(value.map((item: unknown) => checkedOrigin(item)))];
}
function checkedMode(value: unknown): AccessMode {
  if (value !== 'sites' && value !== 'all') throw failure('网站访问模式无效。');
  return value;
}
function normalizeUrl(value: unknown): string {
  if (typeof value !== 'string' || /[\u0000-\u0020\u007f]/.test(value.trim()) || /[?#]/.test(value)) {
    throw failure('服务地址须为不带账号、查询参数或片段的 HTTP(S) URL。');
  }
  let url: URL;
  try { url = new URL(value.trim()); } catch { throw failure('服务地址不是有效的 HTTP(S) URL。'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || /^https?:\/\/[^/]*@/i.test(value.trim())) {
    throw failure('服务地址须为不带账号的 HTTP(S) URL。');
  }
  let path = url.pathname.replace(/\/+$/, '').replace(/\/(audio\/transcriptions|chat\/completions)$/, '');
  if (!path) path = '/v1';
  url.pathname = path;
  return url.href.replace(/\/+$/, '');
}
function modelName(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || /[\u0000-\u001f\u007f-\u009f]/.test(value)) {
    throw failure('模型名不能为空或包含控制字符。');
  }
  return value.trim();
}
function checkedService(raw: unknown, asr: true): PrivateService & { timestamps: TimestampMode };
function checkedService(raw: unknown, asr?: false): PrivateService;
function checkedService(raw: unknown, asr = false): PrivateService {
  if (!isRecord(raw)) throw failure('服务配置无效。');
  const baseUrl = normalizeUrl(raw.baseUrl);
  const model = modelName(raw.model);
  const apiKey = raw.apiKey === undefined ? '' : raw.apiKey;
  if (typeof apiKey !== 'string' || /[\u0000-\u0020\u007f-\u009f]/.test(apiKey)) {
    throw failure('密钥不能包含空白或控制字符。');
  }
  const url = new URL(baseUrl);
  if (apiKey && url.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw failure('带密钥的服务只允许 HTTPS 或本机 HTTP（127.0.0.1、localhost、::1）。');
  }
  const timestamps = raw.timestamps;
  if (asr && timestamps !== 'segment' && timestamps !== 'word') throw failure('请选择句级或词级时间戳。');
  const concurrency = raw.concurrency === undefined ? 1 : raw.concurrency;
  if (typeof concurrency !== 'number' || !Number.isInteger(concurrency) || concurrency < 1 || concurrency > 4) {
    throw failure((asr ? 'ASR' : '翻译') + ' 并发数须为 1、2、3 或 4。');
  }
  const thinking = raw.thinking === undefined ? 'default' : raw.thinking;
  if (!asr && thinking !== 'default' && thinking !== 'disabled' && thinking !== 'enabled') throw failure('思考模式设置无效。');
  const result: PrivateService = { baseUrl, model, apiKey, concurrency };
  if (asr && (timestamps === 'word' || timestamps === 'segment')) result.timestamps = timestamps;
  if (!asr && (thinking === 'default' || thinking === 'disabled' || thinking === 'enabled') && raw.thinking !== undefined) result.thinking = thinking;
  return result;
}
function checkedId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(value)) throw failure('服务档案 ID 无效。');
  return value;
}
function checkedName(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 80 || /[\u0000-\u001f\u007f-\u009f]/.test(value)) {
    throw failure('服务名称不能为空，且不能超过 80 个字符或包含控制字符。');
  }
  return value.trim();
}
function checkedRevision(value: unknown, minimum = 0): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) throw failure('配置版本无效。');
  return value;
}
function checkedProfiles(raw: unknown, kind: ProviderKind, ids: Set<string>): PrivateProfile[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 32) throw failure('每类服务须保留 1 至 32 个档案。');
  return raw.map((item: unknown) => {
    if (!isRecord(item)) throw failure('服务档案无效。');
    const id = checkedId(item.id);
    if (ids.has(id)) throw failure('服务档案 ID 重复。');
    ids.add(id);
    return { id, name: checkedName(item.name), updatedAt: item.updatedAt === undefined ? 0 : checkedRevision(item.updatedAt), service: kind === 'asr' ? checkedService(item.service, true) : checkedService(item.service) };
  });
}
function checkedCatalog(raw: unknown): ProfileCatalog {
  if (!isRecord(raw) || raw.schemaVersion !== 2) throw failure('档案版本无效。');
  const ids = new Set<string>();
  const asrProfiles = checkedProfiles(raw.asrProfiles, 'asr', ids);
  const mtProfiles = checkedProfiles(raw.mtProfiles, 'mt', ids);
  const activeAsrId = checkedId(raw.activeAsrId), activeMtId = checkedId(raw.activeMtId);
  if (!asrProfiles.some((profile) => profile.id === activeAsrId) || !mtProfiles.some((profile) => profile.id === activeMtId)) {
    throw failure('当前使用的服务档案不存在。');
  }
  return {
    schemaVersion: 2, revision: checkedRevision(raw.revision, 1), accessMode: checkedMode(raw.accessMode),
    allowedOrigins: checkedOrigins(raw.allowedOrigins), activeAsrId, activeMtId, asrProfiles, mtProfiles,
  };
}
function defaults(legacy?: LegacySettings): ProfileCatalog {
  if (legacy !== undefined && isRecord(legacy)) {
    inheritedDefaults = {};
    if (typeof legacy.server === 'string') inheritedDefaults.server = legacy.server;
    if (typeof legacy.llmModel === 'string') inheritedDefaults.llmModel = legacy.llmModel;
  }
  const fallback = legacy ?? inheritedDefaults;
  let baseUrl = LOCAL_URL, model = MT_MODEL;
  try { if (fallback?.server) baseUrl = normalizeUrl(fallback.server); } catch { /* Invalid public prefill is ignored. */ }
  try { if (fallback?.llmModel) model = modelName(fallback.llmModel); } catch { /* Never trust page settings as private storage. */ }
  return {
    schemaVersion: 2, revision: 0, accessMode: 'sites', allowedOrigins: [],
    activeAsrId: 'default-asr', activeMtId: 'default-mt',
    asrProfiles: [{ id: 'default-asr', name: '默认语音识别服务', updatedAt: 0, service: { baseUrl, model: ASR_MODEL, apiKey: '', timestamps: 'word', concurrency: 1 } }],
    mtProfiles: [{ id: 'default-mt', name: '默认翻译服务', updatedAt: 0, service: { baseUrl, model, apiKey: '', concurrency: 1 } }],
  };
}
async function getStored(key: string): Promise<unknown> {
  try { return await GM_getValue?.(key, null); }
  catch { throw failure('无法读取私有服务配置，请检查或更新油猴存储权限。'); }
}
function requireStorage(): void {
  if (typeof GM_getValue !== 'function' || typeof GM_setValue !== 'function') {
    throw failure('无法保存：请更新脚本并授予 GM_getValue / GM_setValue 私有存储权限；不会使用 localStorage。');
  }
}
async function persist(value: ProfileCatalog): Promise<void> {
  requireStorage();
  try { await GM_setValue?.(STORE_KEY, value); }
  catch { throw failure('私有服务配置保存失败，请检查油猴存储权限后重试。'); }
}
async function load(legacy?: LegacySettings): Promise<ProfileCatalog> {
  if (typeof GM_getValue !== 'function') return defaults(legacy);
  const raw = await getStored(STORE_KEY);
  if (raw !== null && raw !== undefined) {
    try { return checkedCatalog(raw); }
    catch { throw failure('私有服务档案配置无效，请重新打开设置检查；不会覆盖已有配置。'); }
  }
  const old = await getStored(LEGACY_KEY);
  if (old === null || old === undefined) return defaults(legacy);
  let migrated: ProfileCatalog;
  try {
    if (!isRecord(old)) throw failure('旧配置无效。');
    migrated = {
      schemaVersion: 2, revision: checkedRevision(old.revision, 1), accessMode: 'sites',
      allowedOrigins: checkedOrigins(old.allowedOrigins === undefined ? [] : old.allowedOrigins),
      activeAsrId: 'legacy-asr', activeMtId: 'legacy-mt',
      asrProfiles: [{ id: 'legacy-asr', name: '原有语音识别服务', updatedAt: checkedRevision(old.revision, 1), service: checkedService(old.asr, true) }],
      mtProfiles: [{ id: 'legacy-mt', name: '原有翻译服务', updatedAt: checkedRevision(old.revision, 1), service: checkedService(old.mt) }],
    };
  } catch { throw failure('旧私有服务配置无效，迁移失败；不会覆盖旧配置或密钥，请重新打开设置检查。'); }
  await persist(migrated); // Leave the entire v1 record untouched, including unknown fields.
  return migrated;
}
function publicService(service: PrivateService): PublicService {
  const result: PublicService = { baseUrl: service.baseUrl, model: service.model, concurrency: service.concurrency, hasKey: !!service.apiKey };
  if (service.timestamps !== undefined) result.timestamps = service.timestamps;
  if (service.thinking !== undefined) result.thinking = service.thinking;
  return result;
}
function publicCatalog(value: ProfileCatalog): PublicProfileCatalog {
  const expose = (profile: PrivateProfile): PublicProfile => ({ id: profile.id, name: profile.name, updatedAt: profile.updatedAt ?? 0, service: publicService(profile.service) });
  return {
    schemaVersion: 2, revision: value.revision, accessMode: value.accessMode, allowedOrigins: value.allowedOrigins.slice(),
    activeAsrId: value.activeAsrId, activeMtId: value.activeMtId,
    asrProfiles: value.asrProfiles.map(expose), mtProfiles: value.mtProfiles.map(expose),
  };
}
function activeProfile(value: ProfileCatalog, kind: ProviderKind): PrivateProfile {
  const profile = (kind === 'asr' ? value.asrProfiles : value.mtProfiles).find((item) => item.id === (kind === 'asr' ? value.activeAsrId : value.activeMtId));
  if (!profile) throw failure('当前使用的服务档案不存在。');
  return profile;
}
function checkExpected(value: ProfileCatalog, expected: unknown): void {
  if (checkedRevision(expected) !== value.revision) throw failure('配置已被其他操作修改，请重新打开设置后重试。');
  if (value.revision === Number.MAX_SAFE_INTEGER) throw failure('配置版本已达上限，无法保存。');
}
function checkedKind(kind: unknown): ProviderKind {
  if (kind !== 'asr' && kind !== 'mt') throw failure('服务类型无效。');
  return kind;
}
function newId(kind: ProviderKind, value: ProfileCatalog): string {
  const ids = new Set([...value.asrProfiles, ...value.mtProfiles].map((profile) => profile.id));
  let id: string;
  do { id = `${kind}-${Date.now().toString(36)}-${(++idSequence).toString(36)}`; } while (ids.has(id));
  return id;
}

/** Privileged result: never forward this catalog to the page, DOM, bridge, or logs. */
export function readProfileCatalog(legacy?: LegacySettings): Promise<ProfileCatalog> {
  return serialized(() => load(legacy));
}
export function publicProfileCatalog(legacy?: LegacySettings): Promise<PublicProfileCatalog> {
  return serialized(async () => publicCatalog(await load(legacy)));
}
/** Privileged active providers, compatible with existing request handlers. */
export function resolveProviders(legacy?: LegacySettings): Promise<PrivateProviders> {
  return serialized(async () => {
    const value = await load(legacy);
    return {
      revision: value.revision, accessMode: value.accessMode, allowedOrigins: value.allowedOrigins.slice(),
      asr: checkedService(activeProfile(value, 'asr').service, true), mt: checkedService(activeProfile(value, 'mt').service),
    };
  });
}
export function publicActiveProviders(legacy?: LegacySettings): Promise<PublicProviders> {
  return serialized(async () => {
    const value = await load(legacy), asr = activeProfile(value, 'asr'), mt = activeProfile(value, 'mt');
    const asrService = checkedService(asr.service, true);
    return {
      revision: value.revision, accessMode: value.accessMode, allowedOrigins: value.allowedOrigins.slice(),
      activeAsrName: asr.name, activeMtName: mt.name, activeAsrId: asr.id, activeMtId: mt.id,
      asrConfigVersion: `${asr.id}:${asr.updatedAt ?? 0}`, mtConfigVersion: `${mt.id}:${mt.updatedAt ?? 0}`,
      asr: { ...publicService(asrService), timestamps: asrService.timestamps }, mt: publicService(mt.service),
    };
  });
}
export function isAllowed(origin: unknown, providers: Pick<PrivateProviders, 'allowedOrigins' | 'accessMode'>): boolean {
  let canonical: string;
  try { canonical = checkedOrigin(origin); } catch { return false; }
  if (!isRecord(providers)) return false;
  if (providers.accessMode === 'all') return true;
  if (providers.accessMode !== undefined && providers.accessMode !== 'sites') return false;
  return Array.isArray(providers.allowedOrigins) && providers.allowedOrigins.includes(canonical);
}
export function saveProfile(kind: ProviderKind, draft: ProfileDraft, expectedRevision: number, legacy?: LegacySettings): Promise<PublicProfileCatalog> {
  return serialized(async () => {
    requireStorage();
    checkedKind(kind);
    const previous = await load(legacy);
    checkExpected(previous, expectedRevision);
    if (!isRecord(draft) || 'apiKey' in draft) throw failure('服务档案输入无效：只能使用 enteredKey / clearKey 修改密钥。');
    if (draft.enteredKey !== undefined && typeof draft.enteredKey !== 'string') throw failure('新密钥无效。');
    if (draft.clearKey !== undefined && typeof draft.clearKey !== 'boolean') throw failure('清除密钥选项无效。');
    const list = kind === 'asr' ? previous.asrProfiles : previous.mtProfiles;
    const id = draft.id === undefined ? newId(kind, previous) : checkedId(draft.id);
    const existing = list.find((profile) => profile.id === id);
    if (draft.id !== undefined && !existing) throw failure('服务档案不存在，请重新打开设置。');
    if (!existing && list.length >= 32) throw failure('每类服务最多保存 32 个档案。');
    const baseUrl = normalizeUrl(draft.baseUrl);
    const entered = draft.enteredKey ?? '', clear = draft.clearKey ?? false;
    if (clear && entered) throw failure('请勿同时填写新密钥和勾选清除密钥。');
    if (existing && existing.service.baseUrl !== baseUrl && !entered && !clear) {
      throw failure('服务地址已改变：必须重新输入密钥或勾选清除，不能把旧密钥自动发送到新地址。');
    }
    const raw = { baseUrl, model: draft.model, concurrency: draft.concurrency, timestamps: draft.timestamps, thinking: draft.thinking, apiKey: clear ? '' : entered || existing?.service.apiKey || '' };
    const profile: PrivateProfile = { id, name: checkedName(draft.name), updatedAt: previous.revision + 1, service: kind === 'asr' ? checkedService(raw, true) : checkedService(raw) };
    const nextList = existing ? list.map((item) => item.id === id ? profile : item) : [...list, profile];
    const next: ProfileCatalog = { ...previous, revision: previous.revision + 1, ...(kind === 'asr' ? { asrProfiles: nextList } : { mtProfiles: nextList }) };
    await persist(next); // Saving a draft deliberately does not switch either active ID.
    return publicCatalog(next);
  });
}
export function deleteProfile(kind: ProviderKind, id: string, expectedRevision: number, legacy?: LegacySettings): Promise<PublicProfileCatalog> {
  return serialized(async () => {
    requireStorage();
    checkedKind(kind); checkedId(id);
    const previous = await load(legacy);
    checkExpected(previous, expectedRevision);
    const list = kind === 'asr' ? previous.asrProfiles : previous.mtProfiles;
    if (!list.some((profile) => profile.id === id)) throw failure('服务档案不存在，请重新打开设置。');
    if (list.length <= 1) throw failure('每类服务至少保留一个档案，不能删除最后一个。');
    if (id === (kind === 'asr' ? previous.activeAsrId : previous.activeMtId)) throw failure('不能删除当前使用的服务档案，请先切换。');
    const nextList = list.filter((profile) => profile.id !== id);
    const next: ProfileCatalog = { ...previous, revision: previous.revision + 1, ...(kind === 'asr' ? { asrProfiles: nextList } : { mtProfiles: nextList }) };
    await persist(next);
    return publicCatalog(next);
  });
}
/** Trusted UI call; the UI must independently confirm the broad `all` permission. */
export function applyProfiles(change: ApplyProfiles, legacy?: LegacySettings): Promise<PublicProfileCatalog> {
  return serialized(async () => {
    requireStorage();
    if (!isRecord(change)) throw failure('应用设置无效。');
    const previous = await load(legacy);
    checkExpected(previous, change.expectedRevision);
    const activeAsrId = checkedId(change.activeAsrId), activeMtId = checkedId(change.activeMtId);
    const accessMode = checkedMode(change.accessMode);
    if (!previous.asrProfiles.some((profile) => profile.id === activeAsrId) || !previous.mtProfiles.some((profile) => profile.id === activeMtId)) {
      throw failure('当前使用的服务档案不存在，请重新打开设置。');
    }
    if (change.allowOrigin !== undefined && typeof change.allowOrigin !== 'boolean') throw failure('网站授权选项无效。');
    const origin = change.origin === undefined ? undefined : checkedOrigin(change.origin);
    if (change.allowOrigin !== undefined && origin === undefined) throw failure('未知网站不能修改授权。');
    let allowedOrigins = previous.allowedOrigins.slice();
    if (accessMode === 'sites' && origin !== undefined && change.allowOrigin !== undefined) {
      allowedOrigins = allowedOrigins.filter((item) => item !== origin);
      if (change.allowOrigin) allowedOrigins.push(origin);
    }
    const next: ProfileCatalog = { ...previous, revision: previous.revision + 1, activeAsrId, activeMtId, accessMode, allowedOrigins };
    await persist(next);
    return publicCatalog(next);
  });
}
