import { asr, mt } from './api.ts';
import { readProviders, publicProviders, openProviderSettings } from './provider-settings.ts';
import { isAllowed } from './profile-store.ts';
import { asError } from './types.ts';
import type { LegacySettings, NetworkHandlers, PrivateProviders, PrivateService, RequestOptions } from './types.ts';

let legacyDefaults: LegacySettings | undefined;
const lanes = { asr: 0, mt: 0 };

function configError(message: string): Error {
  const error = new Error(message);
  error.name = 'ProviderConfigError';
  return error;
}
async function configured<T>(kind: 'asr' | 'mt', revision: number, options: RequestOptions,
  run: (service: PrivateService) => Promise<T>): Promise<T> {
  // URL/key/model are exclusively read from private GM storage, never from page RPC payload.
  let providers: PrivateProviders;
  try { providers = await readProviders(); }
  catch { throw configError('无法读取私有接口配置，请打开油猴菜单检查服务与密钥。'); }
  if (!isAllowed(options.origin, providers)) {
    throw configError('当前网站尚未启用服务。请打开“识别与翻译服务”，允许此网站，或选择允许所有网站后应用。');
  }
  if (revision !== providers.revision) {
    const error = new Error('接口配置已变更，正在重新加载');
    error.name = 'ProviderChangedError';
    throw error;
  }
  if (options.signal?.aborted) throw asError(options.signal.reason || new Error('请求已取消'));
  const service = providers[kind];
  if (!service.baseUrl || !service.model) {
    throw configError('请先在接口设置中填写' + (kind === 'asr' ? '语音识别' : '翻译') + '地址和模型');
  }
  // No await between checking the private cap and reserving a slot: concurrent
  // storage reads can complete together, but reservation stays atomic in this realm.
  const cap = service.concurrency;
  if (lanes[kind] >= cap) throw new Error((kind === 'asr' ? '识别' : '翻译') + '已有请求在处理，请稍后重试');
  lanes[kind]++;
  try {
    return await run(service);
  } finally {
    // Cancellation only releases capacity once the actual API promise settles.
    lanes[kind]--;
  }
}
export const networkHandlers: NetworkHandlers = {
  ping: () => 'pong',
  providers: (p, options) => {
    // Legacy localStorage settings only prefill the privileged UI; never become active providers by themselves.
    if (legacyDefaults === undefined && p.legacy !== undefined) legacyDefaults = p.legacy;
    return p.action === 'open'
      ? openProviderSettings(legacyDefaults, options.origin)
      : publicProviders(legacyDefaults);
  },
  asr: (p, options) => configured('asr', p.providerRevision, options, (service) =>
    asr({ server: service.baseUrl, model: service.model, apiKey: service.apiKey,
      timestamps: service.timestamps, lang: p.lang, mime: p.mime, buf: p.buf }, options)),
  mt: (p, options) => configured('mt', p.providerRevision, options, (service) =>
    mt({ server: service.baseUrl, model: service.model, apiKey: service.apiKey,
      target: p.target, texts: p.texts, thinking: service.thinking }, options)),
};
