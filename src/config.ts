import { isRecord } from './types.ts';
import type { AppConfig } from './types.ts';
const KEY = 'pretrans.cfg.v3';
const TUNE_KEY = 'pretrans.tune';
const DEFAULTS: AppConfig = {
  server: 'http://127.0.0.1:8000', asrModel: 'deepdml/faster-whisper-large-v3-turbo-ct2',
  llmModel: 'qwen2.5:1.5b', mtEngine: 'ollama', deeplxUrl: 'http://127.0.0.1:1188',
  lang: 'auto', target: '中文', translate: false, offset: 0, mode: 'both',
  bucketSec: 24, overlapSec: 2, asrLeadHighSec: 96, asrLeadLowSec: 48,
  asrConcurrency: 1, mtConcurrency: 1, maxBuckets: 40, maxLineChars: 38, maxLineSec: 5.5, fontSize: 26,
  subtitleBottomVh: 9, subtitleBackgroundOpacity: 0.48,
};
const TUNE_KEYS: (keyof AppConfig)[] = ['bucketSec'];
const PERSIST: (keyof AppConfig)[] = ['server', 'lang', 'target', 'translate', 'fontSize', 'mtEngine', 'deeplxUrl', 'offset', 'mode', 'subtitleBottomVh', 'subtitleBackgroundOpacity'];
function stored(key: string): Record<string, unknown> {
  try { const x: unknown = JSON.parse(localStorage.getItem(key) || '{}'); return isRecord(x) ? x : {}; }
  catch { return {}; }
}
const validUrl = (x: string): boolean => {
  try { const u = new URL(x); return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password; }
  catch { return false; }
};
function validated(raw: Record<string, unknown> | Partial<AppConfig>, keys: readonly (keyof AppConfig)[]): Partial<AppConfig> {
  const out: Partial<AppConfig> = {};
  for (const k of keys) {
    const v = raw[k];
    if ((k === 'server' || k === 'deeplxUrl') && typeof v === 'string' && validUrl(v)) out[k] = v.replace(/\/+$/, '');
    else if (k === 'bucketSec' && typeof v === 'number' && [10, 15, 20, 24, 25, 30].includes(v)) out[k] = v;
    else if (k === 'llmModel' && typeof v === 'string' && v.trim() && v.length < 160) out[k] = v.trim();
    else if (k === 'fontSize' && typeof v === 'number' && Number.isFinite(v)) out[k] = Math.max(12, Math.min(64, v));
    else if (k === 'offset' && typeof v === 'number' && Number.isFinite(v)) out[k] = Math.max(-120, Math.min(120, v));
    else if (k === 'subtitleBottomVh' && typeof v === 'number' && Number.isFinite(v)) out[k] = Math.max(4, Math.min(40, v));
    else if (k === 'subtitleBackgroundOpacity' && typeof v === 'number' && Number.isFinite(v)) out[k] = Math.max(0, Math.min(0.8, v));
    else if (k === 'translate' && typeof v === 'boolean') out[k] = v;
    else if (k === 'mode' && typeof v === 'string' && ['both', 'zh', 'orig'].includes(v)) out[k] = v;
    else if (k === 'mtEngine' && typeof v === 'string' && ['ollama', 'deeplx'].includes(v)) out[k] = v;
    else if (k === 'lang' && typeof v === 'string' && ['auto', 'en', 'ja', 'ko', 'zh'].includes(v)) out[k] = v;
    else if (k === 'target' && typeof v === 'string' && v.trim().length > 0 && v.length < 40) out[k] = v.trim();
  }
  return out;
}
function readTune(): Partial<AppConfig> { return validated(stored(TUNE_KEY), TUNE_KEYS); }
export const CFG: AppConfig = Object.assign({}, DEFAULTS, validated(stored(KEY), PERSIST), readTune());
const legacyTune = validated(stored(TUNE_KEY), ['llmModel']);
if (legacyTune.llmModel) CFG.llmModel = legacyTune.llmModel;
export function setTune(patch: Partial<AppConfig>): void {
  const next = Object.assign({}, readTune(), validated(patch, TUNE_KEYS));
  try { localStorage.setItem(TUNE_KEY, JSON.stringify(next)); } catch {}
  Object.assign(CFG, next);
}
export function clearTune(): void { try { localStorage.removeItem(TUNE_KEY); } catch {} }
export function saveCfg(): void { try { localStorage.setItem(KEY, JSON.stringify(validated(CFG, PERSIST))); } catch {} }
export function resetCfg(): void { try { localStorage.removeItem(KEY); localStorage.removeItem(TUNE_KEY); } catch {} }
