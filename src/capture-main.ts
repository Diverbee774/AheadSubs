import { CFG } from './config.ts';
import { installCapture, getVideoSourceId, getSourceInfo } from './capture.ts';
import { createBatcher } from './batcher.ts';
import { createOverlay } from './overlay.ts';
import { installClient, rpc, getBridgeStatus } from './rpc-client.ts';
import { buildCues } from './cues.ts';
import { pickVideo } from './util.ts';
import { dbg, dbgWarn } from './debug.ts';
import { CHANNEL, isLocalMessage } from './rpc-common.ts';
import { createProgress } from './progress.ts';
import { createTranslationPool } from './translation-pool.ts';
import type { TranslationPool } from './translation-pool.ts';
import type { Overlay } from './overlay.ts';
import type { ScheduleContext } from './batcher.ts';
import { asError } from './types.ts';
import type { AudioChunk, PublicProviders } from './types.ts';
import { VERSION } from './version.ts';
interface ActiveBinding { video: HTMLVideoElement; sourceId: string; trackId: string | null; mime: string; url: string; object: MediaProvider | null }
export type BootResult = { ok: true; version: string; already?: boolean } | { ok: false; error: string };


export function bootCapture(): BootResult {
  if (window.__pretransBooted) {
    return window.__pretransVersion === VERSION && window.__pretransInitialized === true
      ? { ok: true, already: true, version: VERSION }
      : { ok: false, error: '存在旧版或未完成启动的脚本，请停用旧①②并刷新页面' };
  }
  window.__pretransBooted = true;
  window.__pretransVersion = VERSION;
  installClient();
  console.info('[pretrans] TypeScript ' + VERSION + ' 已加载');
  let overlay: Overlay;
  let epoch = 0;
  let active: ActiveBinding | null = null;
  let mtPool: TranslationPool;
  const progress = createProgress();
  let recognitionHeld = false;
  let providerConfig: PublicProviders | null = null;
  let providerLoad: Promise<void> | null = null;
  let providerReloadQueued = false;
  let lastProviderFetch = 0;
  let asrConfigError = '';
  let mtConfigError = '';
  let providerStatus = '正在读取接口设置';
  const legacyProviderConfig = { server: CFG.server, llmModel: CFG.llmModel };
  const staged: AudioChunk[] = [];
  let stagedBytes = 0;
  let drainingStaged = false;

  const time = () => { const v = pickVideo(); return v && Number.isFinite(v.currentTime) ? v.currentTime : 0; };
  const abortError = () => Object.assign(new Error('视频源已改变'), { name: 'AbortError' });
  function liveBindingMatches() {
    const v = pickVideo();
    return !!active && v === active.video && getVideoSourceId(v) === active.sourceId;
  }
  const progressState = () => progress.snapshot(time(), CFG.translate);
  function processedEnd() { return progressState().asrDisplayEnd; }
  function shouldRecognize({ job, inflight = [] }: Partial<ScheduleContext> = {}): boolean {
    if (!providerConfig || asrConfigError) return false;
    if (!CFG.translate) { recognitionHeld = false; return true; }
    const t = time(), state = progress.snapshot(t, true);
    const previous = recognitionHeld;
    // 正常为A−T；乱序或前桶未完成时，还要计入已经做了却尚不连续的工作。
    const backlog = Math.max(state.gap, state.backlog);
    if (recognitionHeld && backlog <= CFG.asrLeadLowSec) recognitionHeld = false;
    else if (!recognitionHeld && backlog >= CFG.asrLeadHighSec) recognitionHeld = true;
    const reserved = progress.projected(state, inflight, t);
    const projected = job ? progress.projected(state, [...inflight, job], t) : reserved;
    const existingEnd = Math.max(state.asrEnd, ...state.originals.map(([, b]) => b), ...inflight.map((j) => j.t1));
    // 修补前方缺口不会扩大远端积压，必须能领取，否则乱序完成可能导致死锁。
    const repairsGap = job && job.t0 <= state.asrEnd + 0.1 && job.t1 <= existingEnd + 0.1;
    const capacity = projected <= CFG.asrLeadHighSec + 0.1;
    if (previous !== recognitionHeld) dbg(recognitionHeld ? '原文领先中文过多，暂缓领桶' : '中文追上，恢复领桶', backlog.toFixed(1) + 's');
    return !!repairsGap || (!recognitionHeld && capacity);
  }
  function mtStatus() {
    return { ...mtPool.status(), enabled: CFG.translate, configError: mtConfigError };
  }
  function cancelUnneededTranslation(t: number) { mtPool.seek(t, CFG.bucketSec); }
  function drainMt() { mtPool?.wake(); }
  function resetSession(clearCues = true) {
    epoch++;
    mtPool?.cancelAll();
    batcher.clearAll();
    recognitionHeld = false;
    if (clearCues) {
      progress.clear();
      mtPool?.clearHistory(); mtPool?.resetRetries();
      overlay?.clearCues();
    }
  }

  const batcher = createBatcher({
    cfg: CFG,
    getTime: time,
    onError: (e) => {
      if (e.name === 'ProviderConfigError') {
        asrConfigError = e.message;
        overlay?.status('识别已暂停：' + e.message + '；请打开接口设置');
      } else if (e.name === 'ProviderChangedError') void loadProviders(true);
    },
    canSchedule: shouldRecognize,
    onBatch: async (job) => {
      syncBinding();
      if (job.signal.aborted) throw abortError();
      const version = epoch;
      const config = providerConfig;
      if (!config) throw new Error('接口设置尚未加载');
      const stamp = performance.now();
      if (!active || !job.parts.length) throw new Error('没有可识别的音频');
      const sourceId = active.sourceId;
      const trackId = active.trackId;
      if (job.parts.some((p) => p.sourceId !== sourceId || p.trackId !== trackId)) throw new Error('音频源/轨道不一致，未发送');
      const chunks = [];
      const init = job.parts[0].init;
      if (init?.byteLength) chunks.push(init);
      if (/mp4/i.test(job.mime) && !init?.byteLength) throw new Error('缺少音轨初始化段，请刷新视频页面');
      chunks.push(...job.parts.map((p) => p.bytes));
      const size = chunks.reduce((n, p) => n + p.byteLength, 0);
      const buf = new Uint8Array(size);
      let pos = 0;
      for (const p of chunks) { buf.set(p, pos); pos += p.byteLength; }
      // 相对时间的零点是实际上传音频起点，绝不是逻辑桶起点。
      const base = job.parts[0].t0;
      overlay.status(getBridgeStatus().ready ? '识别中（若弹出跨域授权请选择允许）' : '等待网络模块，尚未发送音频');
      const res = await rpc('asr', {
        providerRevision: config.revision, lang: CFG.lang,
        mime: job.mime, buf: buf.buffer,
      }, [buf.buffer], 180000, { signal: job.signal });
      syncBinding();
      if (version !== epoch || job.signal.aborted || !liveBindingMatches()) throw abortError();
      if (!res || typeof res !== 'object' || (!Array.isArray(res.words) && !Array.isArray(res.segments))) {
        throw new Error('识别结果缺少时间戳，未标记处理成功');
      }
      const records = Array.isArray(res.words) && res.words.length ? res.words : (Array.isArray(res.segments) ? res.segments : []);
      if (!records.length && typeof res.text === 'string' && res.text.trim()) throw new Error('有识别文本但没有时间戳，未标记处理成功');
      if (records.some((r) => !r || !Number.isFinite(r.start) || !Number.isFinite(r.end) || r.end < r.start ||
          typeof ('word' in r ? r.word : r.text) !== 'string')) throw new Error('识别时间戳无效，未标记处理成功');
      const cues = buildCues(res, base, job.t0, job.t1, CFG, job.final);
      const references = overlay.replaceByRange(cues, job.t0, job.t1, job.t1 - job.t0);
      progress.record(job.t0, job.t1, references);
      progress.prune(time());
      dbg('识别完成', `[${job.t0.toFixed(1)},${job.t1.toFixed(1)}]`,
        Math.round(performance.now() - stamp) + 'ms', cues.length ? cues.length + '句' : '无语音');
      overlay.status(cues.length ? '+' + cues.length + '句' : '无语音（已处理）');
      const jobs = window.__ptJobs = window.__ptJobs || [];
      jobs.push({ t0: job.t0, t1: job.t1, ms: Math.round(performance.now() - stamp), n: cues.length });
      if (jobs.length > 100) jobs.shift();
      void drainMt();
    },
  });

  mtPool = createTranslationPool({
    getCues: () => overlay?.cues || [],
    getTime: time,
    getConcurrency: () => CFG.mtConcurrency,
    enabled: () => CFG.translate && !!providerConfig && !mtConfigError && !!overlay && liveBindingMatches(),
    translate: async ({ batch, signal }) => {
      const version = epoch;
      const config = providerConfig;
      if (!config) throw new Error('接口设置尚未加载');
      const zh = await rpc('mt', {
        providerRevision: config.revision, target: CFG.target,
        texts: batch.map((c) => c.o),
      }, null, 30000, { signal });
      syncBinding();
      if (version !== epoch || signal.aborted || !CFG.translate || !liveBindingMatches()) throw abortError();
      return zh;
    },
    onCommit: () => overlay.invalidate(),
    onError: (e) => {
      if (e.name === 'ProviderChangedError') {
        mtConfigError = '接口设置已变更，正在重新加载';
        void loadProviders(true); return;
      }
      if (e.name === 'ProviderConfigError') mtConfigError = e.message;
      overlay.invalidate();
    },
  });
  async function loadProviders(force = false): Promise<void> {
    if (providerLoad) {
      if (force) providerReloadQueued = true;
      return providerLoad;
    }
    if (!force && Date.now() - lastProviderFetch < 2000) return;
    lastProviderFetch = Date.now();
    providerLoad = (async () => {
      try {
        const next = await rpc('providers', { action: 'get', legacy: legacyProviderConfig }, null, 10000);
        if (!next || !Number.isSafeInteger(next.revision) || !next.asr?.baseUrl || !next.asr.model || !next.mt?.baseUrl || !next.mt.model) throw new Error('接口设置返回格式无效');
        const firstLoad = !providerConfig;
        const asrChanged = providerConfig && (JSON.stringify(next.asr) !== JSON.stringify(providerConfig.asr) || next.asrConfigVersion !== providerConfig.asrConfigVersion);
        const mtChanged = providerConfig && (JSON.stringify(next.mt) !== JSON.stringify(providerConfig.mt) || next.mtConfigVersion !== providerConfig.mtConfigVersion);
        const accessChanged = providerConfig && (next.accessMode !== providerConfig.accessMode ||
          next.allowedOrigins.includes(window.location.origin) !== providerConfig.allowedOrigins.includes(window.location.origin));
        const changed = !!providerConfig && !!(asrChanged || mtChanged || accessChanged);
        if (changed) {
          epoch++;
          batcher.cancelCurrent(); mtPool?.cancelAll();
          // 切换服务不删除成功字幕及已捕获音频；后续任务改用新设置。
          mtPool.resetRetries();
          dbg('接口设置已更新', 'ASR=' + next.asr.model, '翻译=' + next.mt.model);
        }
        providerConfig = next;
        CFG.asrModel = next.asr.model; CFG.asrBaseUrl = next.asr.baseUrl;
        CFG.asrConcurrency = next.asr.concurrency || 1;
        CFG.llmModel = next.mt.model; CFG.mtBaseUrl = next.mt.baseUrl; CFG.mtEngine = 'openai';
        CFG.mtConcurrency = next.mt.concurrency || 1;
        if (firstLoad || changed) {
          const authorized = next.accessMode === 'all' || next.allowedOrigins.includes(window.location.origin);
          const permissionMessage = '请打开“识别与翻译服务”，选择服务与网站使用范围后应用';
          asrConfigError = authorized ? '' : permissionMessage;
          mtConfigError = authorized ? '' : permissionMessage;
          mtPool.clearHistory();
          providerStatus = authorized ? 'OpenAI兼容接口已配置' : permissionMessage;
          overlay?.status(providerStatus);
        } else if (mtConfigError === '接口设置已变更，正在重新加载') {
          // 仅保存备用档案也会升catalog版本；无需取消当前工作，只解除短暂版本等待。
          mtConfigError = '';
        }
        batcher.reset(); void drainMt();
      } catch (reason) {
        const e = asError(reason);
        providerStatus = '无法读取接口设置：' + e.message;
        dbgWarn('接口设置', e.message);
        overlay?.status(providerStatus);
      }
    })().finally(() => {
      providerLoad = null;
      if (providerReloadQueued) {
        providerReloadQueued = false;
        queueMicrotask(() => void loadProviders(true));
      }
    });
    return providerLoad;
  }
  async function openProviders() {
    try {
      await rpc('providers', { action: 'open', legacy: legacyProviderConfig }, null, 10000);
      overlay?.status('已打开识别与翻译服务');
    } catch (e) { overlay?.status('无法打开接口设置：' + asError(e).message); }
  }
  function configChanged(kind: string) {
    if (kind === 'translate') {
      if (!CFG.translate) mtPool?.cancelAll();
      recognitionHeld = false; batcher.reset();
    }
    if (kind === 'providers') { void openProviders(); return; }
    if (kind === 'lang') {
      epoch++;
      batcher.cancelCurrent();
      mtPool?.cancelAll();
      mtPool.resetRetries();
      asrConfigError = ''; mtConfigError = '';
      // 修改服务/语言不是换视频：保留已截音频、字幕和成功覆盖，下一请求使用新设置。
      overlay.status('设置已变更，后续请求使用新设置');
    }
    void drainMt();
  }
  overlay = createOverlay(CFG, {
    pending: () => batcher.pending(), processed: processedEnd,
    inflight: () => getBridgeStatus().ready ? batcher.inflight() : null,
    inflights: () => getBridgeStatus().ready ? batcher.inflights() : [],
    asrPoolStatus: () => batcher.stats(),
    progressState: progressState,
    timing: () => ({ asr: batcher.timing(), mt: mtPool.timing() }),
    pendingMt: () => CFG.translate ? mtPool.pending() : 0,
    onSeek: () => {
      syncBinding();
      cancelUnneededTranslation(time());
      batcher.reset();
      void drainMt();
    },
    translationStatus: mtStatus,
    recognitionPolicy: () => ({ held: recognitionHeld, high: CFG.asrLeadHighSec, low: CFG.asrLeadLowSec,
      error: asrConfigError, loading: !providerConfig,
      reservedGap: progress.projected(progressState(), batcher.inflights().filter((j) => !j.cancelled), time()),
    }),
    providerStatus: () => ({ status: providerStatus, config: providerConfig }),
    onConfigChange: configChanged,
    onClear: () => {
      mtPool.cancelAll(); mtPool.resetRetries(); mtPool.clearHistory(); progress.clear(); recognitionHeld = false;
    },
    sourceLabel: () => active ? active.sourceId + '/' + (active.trackId || '等待音轨') : '等待MSE源',
    bridgeStatus: getBridgeStatus,
  });

  function accept(chunk: AudioChunk): boolean {
    if (!active || !liveBindingMatches() || chunk.sourceId !== active.sourceId || chunk.trackId !== active.trackId || chunk.mime !== active.mime) return false;
    batcher.push(chunk);
    return true;
  }
  function syncBinding() {
    const v = pickVideo();
    const sourceId = v && getVideoSourceId(v);
    if (!v || !sourceId) {
      // 首次未绑定只等待；已有源真正解绑时立即失效，不能等新source出现才挡旧结果。
      if (active && (v !== active.video || (v?.src || v?.currentSrc || '') !== active.url || v?.srcObject !== active.object)) {
        resetSession(); active = null;
        dbg('主视频正在换源，等待新关联');
      }
      return;
    }
    const info = getSourceInfo(sourceId);
    if (!info) return;
    const tracks = info.tracks || [];
    const audio = tracks.filter((t) => t.kind === 'audio' || /^audio\//i.test(t.mime));
    const pool = audio.length ? audio : tracks;
    const bound = active;
    const prior = bound?.sourceId === sourceId && pool.find((t) => t.trackId === bound.trackId);
    const track = prior || pool[0];
    const changed = active && (active.video !== v || active.sourceId !== sourceId);
    if (changed && active) {
      resetSession();
      dbgWarn('切换主视频', active.sourceId + ' → ' + sourceId);
    }
    const trackChanged = !changed && active && (active.trackId !== (track?.trackId || null) || active.mime !== (track?.mime || ''));
    if (trackChanged) {
      resetSession(false);
      dbg('切换音轨/编码', track?.trackId || '等待新轨', track?.mime || '');
    }
    if (!active || changed) dbg('绑定主视频', sourceId);
    active = { video: v, sourceId, trackId: track?.trackId || null, mime: track?.mime || '', url: v.src || v.currentSrc || '', object: v.srcObject };
    if (!drainingStaged && active.trackId) {
      drainingStaged = true;
      for (let i = 0; i < staged.length;) {
        const c = staged[i];
        if (c.sourceId === sourceId) {
          staged.splice(i, 1); stagedBytes -= c.bytes.byteLength;
          accept(c);
        } else i++;
      }
      drainingStaged = false;
    }
  }
  installCapture((chunk) => {
    syncBinding();
    if (accept(chunk)) return;
    // 元素尚未挂上src时先暂存，不能因初始化早于DOM就丢前几分钟。
    // 已知主源的其它轨道不存；非主源短暂暂存以便用户切换，严格限量。
    if (active?.sourceId === chunk.sourceId && active.trackId) return;
    staged.push(chunk); stagedBytes += chunk.bytes.byteLength;
    while (staged.length > 64 || stagedBytes > 16 * 1048576) { const oldest = staged.shift(); if (oldest) stagedBytes -= oldest.bytes.byteLength; }
  }, () => syncBinding());

  document.addEventListener('ended', (e) => {
    if (e.target === active?.video) batcher.flush();
  }, true);
  // 注册源/DOM可能先后发生，用轻量轮询补齐；不再比较duration/src并周期清空。
  let lastBridge = '';
  const timer = setInterval(() => {
    syncBinding(); void drainMt();
    if (!providerConfig) void loadProviders();
    const bridge = getBridgeStatus();
    const state = bridge.ready ? 'ready' : bridge.error || 'waiting';
    if (state !== lastBridge) {
      lastBridge = state;
      if (bridge.ready) { void loadProviders(); dbg(bridge.mode === 'direct' ? '网络模块直连成功' : '网络模块握手成功', bridge.version); overlay.status('网络模块已连接'); }
      else overlay.status(bridge.error || '等待网络模块启动，尚未发送音频');
    }
  }, 500);
  timer.unref?.();
  rpc('ping', {}, null, 10000)
    .then(() => loadProviders(true))
    .catch((reason: unknown) => {
      const e = asError(reason);
      if (getBridgeStatus().ready) return;
      dbgWarn('网络端未就绪', e.message);
      overlay.status('⚠ ' + e.message);
    });
  window.addEventListener('message', (event: MessageEvent<unknown>) => {
    const data = event.data;
    if (!isLocalMessage(event) || typeof data !== 'object' || data === null || !('ch' in data) || data.ch !== CHANNEL || !('dir' in data) || data.dir !== 'providers-changed') return;
    void loadProviders(true);
  });
  window.addEventListener('focus', () => void loadProviders());
  window.__pt = overlay;
  window.__ptb = batcher;
  window.__ptmt = { status: () => mtPool.status() };
  window.__pretransInitialized = true;
  return { ok: true, version: VERSION };
}
