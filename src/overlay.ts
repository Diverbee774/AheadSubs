import { saveCfg, setTune, clearTune, resetCfg } from './config.ts';
import { esc, pickVideo, selectVideo, clamp } from './util.ts';
import { dbg, setDebug, isDebug, debugLines } from './debug.ts';
import { overlayCss } from './overlay.css.ts';
import { redactDiagnosticText } from './diagnostics.ts';
import type { AppConfig, BridgeStatus, Cue, InflightJob, PublicProviders, TranslationStatus, TimingSnapshot, WindowJob } from './types.ts';
import type { ProgressSnapshot } from './progress.ts';
import { VERSION } from './version.ts';
export interface RecognitionPolicy { held: boolean; high: number; low: number; reservedGap: number; error?: string; loading?: boolean }
export interface OverlayHooks {
  timing?(): { asr: TimingSnapshot; mt: TimingSnapshot };
  pending?(): number; pendingMt?(): number; processed?(): number | null;
  inflight?(): WindowJob | null; inflights?(): InflightJob[];
  asrPoolStatus?(): { active: number; concurrency: number };
  progressState?(): Partial<ProgressSnapshot>;
  translationStatus?(): TranslationStatus;
  recognitionPolicy?(): RecognitionPolicy;
  providerStatus?(): { status: string; config: PublicProviders | null };
  onSeek?(t?: number): void; onConfigChange?(kind: string): void; onClear?(): void;
  sourceLabel?(): string; bridgeStatus?(): BridgeStatus;
}
export interface Overlay {
  addCues(list: Cue[]): Cue[];
  replaceByRange(list: Cue[], lo: number, hi: number, w: number): Cue[];
  invalidate(): void; status(message?: string): void; mount(): void; clearCues(): void;
  readonly cues: Cue[];
}


const LANGS = ['auto', 'en', 'ja', 'ko', 'zh'];
const MODES = ['both', 'zh', 'orig'];
const MODE_LABEL: Record<string, string> = { both: '双语', zh: '译文', orig: '原文' };

export function createOverlay(cfg: AppConfig, hooks: OverlayHooks = {}): Overlay {
  const getPending = hooks.pending || (() => 0);
  const getMtPending = hooks.pendingMt || (() => 0);
  const getProcessed = hooks.processed || (() => null);
  const getInflights = hooks.inflights || (() => []);
  const getPoolStatus = hooks.asrPoolStatus || (() => ({ active: 0, concurrency: 1 }));
  const getProgress: () => Partial<ProgressSnapshot> = hooks.progressState || (() => ({}));
  const getTranslationStatus = hooks.translationStatus || (() => ({ enabled: false, active: 0, concurrency: 1, inflights: [], inflight: null, pending: 0, last: null, error: null, cooldownMs: 0, configError: '' }));
  const getRecognitionPolicy: () => RecognitionPolicy = hooks.recognitionPolicy || (() => ({ held: false, high: 96, low: 48, reservedGap: 0 }));
  const getProviderStatus = hooks.providerStatus || (() => ({ status: '等待配置', config: null }));
  const onSeek = hooks.onSeek || (() => {});
  const onConfigChange = hooks.onConfigChange || (() => {});
  const onClear = hooks.onClear || (() => {});
  const bridgeStatus = hooks.bridgeStatus || (() => ({ ready: false, mode: 'bridge', version: null, error: '' }));

  let box: HTMLDivElement | null = null, txtEl: HTMLDivElement | null = null, statusEl: HTMLDivElement | null = null, diagEl: HTMLDivElement | null = null, cfgEl: HTMLDivElement | null = null;
  let restoreEl: HTMLButtonElement | null = null;
  let expanded = false, drawerOpen = false, needsRefresh = false;
  let activeTab = 'display';
  let returnFocus: HTMLElement | null = null;
  let videoChoices: HTMLVideoElement[] = [];
  let diagnosticCopy = '';
  const runningBucketSec = cfg.bucketSec;
  let stagedBucketSec = runningBucketSec;
  let cues: Cue[] = [];
  let offset = Number(cfg.offset) || 0;
  let mode = MODES.indexOf(cfg.mode) >= 0 ? cfg.mode : 'both';
  let mounted = false;
  let hidden = false;

  const video = () => pickVideo();
  const now = () => { const v = video(); return (v ? v.currentTime : 0) + offset; };
  let maxEnd: number[] = [];
  function indexCues() {
    cues.sort((a, b) => a.a - b.a || a.b - b.b);
    let end = -Infinity;
    maxEnd = cues.map((c) => (end = Math.max(end, c.b)));
  }
  function replaceByRange(list: Cue[], _lo: number, _hi: number, w: number): Cue[] {
    const referenced: Cue[] = [];
    // 时间相同但文本不同的版本也保留；只去掉真正相同的字幕。
    const key = (c: Cue) => c.a.toFixed(3) + '|' + c.b.toFixed(3) + '|' + c.o;
    const seen = new Map(cues.map((c) => [key(c), c]));
    for (const c of list || []) {
      if (!Number.isFinite(c.a) || !Number.isFinite(c.b) || c.b <= c.a || typeof c.o !== 'string' || !c.o.trim()) continue;
      const old = seen.get(key(c));
      if (old) { if (!old.z && c.z) old.z = c.z; referenced.push(old); continue; }
      const obj = { a: c.a, b: c.b, o: c.o, z: c.z || '', w };
      seen.set(key(c), obj); cues.push(obj); referenced.push(obj);
    }
    // 只限制长期内存，绝不因为seek或新窗口覆盖而删除当前字幕。
    if (cues.length > 10000) {
      const t = now();
      const ranked = cues.slice().sort((a, b) => Math.abs((a.a + a.b) / 2 - t) - Math.abs((b.a + b.b) / 2 - t));
      cues = ranked.slice(0, 10000);
    }
    indexCues();
    invalidate();
    return referenced;
  }
  function addCues(list: Cue[]) { return replaceByRange(list, 0, 0, 0); }
  function invalidate() { if (txtEl) txtEl.dataset.k = ''; }
  function activeCue(): Cue | null {
    const t = now();
    let lo = 0, hi = cues.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (cues[m].a <= t) lo = m + 1; else hi = m; }
    let best: Cue | null = null, linger: Cue | null = null;
    let distance = Infinity, lingerDistance = Infinity;
    // prefix-max-end允许安全提前停止，不再错误假设end随start递增。
    for (let i = lo - 1; i >= 0 && maxEnd[i] >= t - 3; i--) {
      const c = cues[i];
      const d = Math.abs((c.a + c.b) / 2 - t);
      if (c.b >= t && (d < distance || (d === distance && c.z && !best?.z))) { best = c; distance = d; }
      else if (c.b < t && t - c.b <= 3 && d < lingerDistance) { linger = c; lingerDistance = d; }
    }
    return best || linger;
  }
  function render() {
    if (!txtEl || hidden) return;
    const c = activeCue();
    let html = '';
    if (c) {
      if (mode === 'orig') html = '<div class="o">' + esc(c.o) + '</div>';
      else if (mode === 'zh') html = c.z ? '<div class="z">' + esc(c.z) + '</div>' : '<div class="o">' + esc(c.o) + '</div>';
      else if (c.z) html = '<div class="z">' + esc(c.z) + '</div><div class="o">' + esc(c.o) + '</div>';
      else html = '<div class="o">' + esc(c.o) + '</div>';
    }
    if (txtEl.dataset.k !== html) { txtEl.innerHTML = html; txtEl.dataset.k = html; }
  }
  let lastMsg = '等待音频…';
  function bufferEnd(v: HTMLVideoElement | null): number | null {
    if (!v) return null;
    try {
      // 只报告包含当前播放点的连续缓存，不把远处孤立区间当领先量。
      for (let i = 0; i < v.buffered.length; i++) {
        if (v.buffered.start(i) <= v.currentTime + 0.1 && v.buffered.end(i) >= v.currentTime - 0.1) return v.buffered.end(i);
      }
    } catch {}
    return v.currentTime;
  }
  const cueAhead = (t: number) => cues.reduce((n, c) => n + (c.b > t ? 1 : 0), 0);
  const signed = (v: number) => { const n = Math.round(v); return (n >= 0 ? '+' : '') + n + 's'; };
  const seconds = (ms: number) => (Math.max(0, ms || 0) / 1000).toFixed(1) + 's';
  const requestRange = (j: WindowJob, t: number) => '[' + signed(j.t0 - t) + ', ' + signed(j.t1 - t) + ']';
  function metrics() {
    const v = video(), t = v ? v.currentTime : 0;
    const end = bufferEnd(v), processed = getProcessed(), jobs = getInflights();
    const pool = getPoolStatus(), progress = getProgress();
    const policy = getRecognitionPolicy(), mt = getTranslationStatus();
    let translation = '关';
    if (mt.enabled) {
      if (mt.configError) translation = '暂停：' + mt.configError;
      else if (mt.inflights?.length) translation = mt.inflights.map((j) => '#' + j.workerId + ' ' + requestRange(j, t) + ' ' + j.count + '条/' + seconds(j.elapsedMs) + (j.cancelled ? '（取消中）' : '')).join('；');
      else if (mt.cooldownMs > 0) translation = '限流冷却 ' + seconds(mt.cooldownMs);
      else if (getMtPending() > 0) translation = '等待调度/重试';
      else if (mt.last?.kind === 'success') translation = '空闲（上次' + mt.last.count + '条/' + seconds(mt.last.ms) + '）';
      else if (mt.last?.kind === 'failed') translation = '空闲（最近翻译失败）';
      else if (mt.last?.kind === 'cancelled') translation = '已取消旧位置，等待新字幕';
      else translation = '等待未译字幕';
    }
    return {
      time: t, buffer: end === null ? '—' : signed(end - t),
      processed: typeof processed === 'number' && Number.isFinite(processed) ? signed(processed - t) : '—',
      request: jobs.length ? jobs.map((j) => '#' + j.workerId + ' ' + requestRange(j, t) + ' ' + seconds(j.elapsedMs) + (j.cancelled ? '（取消中）' : '')).join('；') :
        (policy.error ? '暂停：' + policy.error : policy.loading ? '等待接口设置' : policy.held || policy.reservedGap >= policy.high ? '暂缓（原文/中文差距充足）' : '等待可用桶'),
      pool, jobs,
      translated: !mt.enabled ? '关' : typeof progress.translationDisplayEnd === 'number' && Number.isFinite(progress.translationDisplayEnd) ? signed(progress.translationDisplayEnd - t) : '—',
      gap: mt.enabled ? Math.round(progress.gap || 0) + 's' : '—',
      reserved: mt.enabled ? Math.round(policy.reservedGap || 0) + 's' : '—',
      translation, policy, mt, mtError: mt.error, mtActive: mt.active || 0, mtConcurrency: mt.concurrency || 1,
      cues: cueAhead(t),
    };
  }
  const safe = (text: string) => redactDiagnosticText(text);
  const emptyTiming = (): TimingSnapshot => ({ started: 0, success: 0, failed: 0, cancelled: 0, totalMs: 0, successMs: 0, lastSuccessMs: null, lastAttemptMs: null });
  const getTiming = () => hooks.timing?.() || { asr: emptyTiming(), mt: emptyTiming() };
  function timingText(t: TimingSnapshot, waiting: number): string {
    return '最近成功 ' + (t.lastSuccessMs === null ? '—' : seconds(t.lastSuccessMs)) +
      ' · 成功平均 ' + (t.success ? seconds(t.successMs / t.success) : '—') +
      '\n已结束累计 ' + seconds(t.totalMs) + ' · 正在等待 ' + seconds(waiting) +
      '\n开始 ' + t.started + ' · 成功 ' + t.success + ' · 失败 ' + t.failed + ' · 取消 ' + t.cancelled;
  }
  function timingCard(title: string, t: TimingSnapshot, waiting: number): string {
    return '<h3>' + title + '</h3><div class="pt-card"><div class="pt-timing">' +
      [['最近成功', t.lastSuccessMs === null ? '—' : seconds(t.lastSuccessMs)],
        ['成功平均', t.success ? seconds(t.successMs / t.success) : '—'],
        ['已结束累计', seconds(t.totalMs)], ['正在等待（在途累计）', seconds(waiting)]]
        .map(([label, value]) => '<div>' + label + '<strong>' + value + '</strong></div>').join('') +
      '</div><p class="pt-help">开始 ' + t.started + ' · 成功 ' + t.success + ' · 失败 ' + t.failed + ' · 取消 ' + t.cancelled + '</p></div>';
  }
  // Events intentionally exclude free-form payloads: URLs, subtitles and service responses
  // must not enter the copy buffer. Error details use the shared redactor below.
  function recentEvents(): string {
    return debugLines().slice(-14).map((line) => {
      const label = /识别完成/.test(line.msg) ? '识别完成' : /翻译完成/.test(line.msg) ? '翻译完成' :
        /seek/.test(line.msg) ? '播放位置改变' : /暂缓/.test(line.msg) ? '原文领先，暂缓识别' :
        /恢复/.test(line.msg) ? '恢复识别' : /接口/.test(line.msg) ? '接口状态改变' :
        /绑定|音频源/.test(line.msg) ? '视频绑定改变' : line.kind === 'w' ? '警告事件（详情见错误状态）' : '任务状态更新';
      return new Date(line.t).toLocaleTimeString([], { hour12: false }) + ' ' + label;
    }).join('\n') || '暂无事件';
  }
  function renderDiag() {
    if (!diagEl) return;
    const m = metrics(), timing = getTiming();
    const asrWaiting = m.jobs.reduce((sum, j) => sum + Math.max(0, j.elapsedMs), 0);
    const mtWaiting = m.mt.inflights.reduce((sum, j) => sum + Math.max(0, j.elapsedMs), 0);
    const progress = '播放 ' + m.time.toFixed(1) + 's · 偏移 ' + signed(offset) +
      '\n缓冲 ' + m.buffer + ' · 原文 ' + m.processed + ' · 中文 ' + m.translated +
      '\nASR 活动 ' + m.pool.active + '/' + m.pool.concurrency + ' · MT 活动 ' + m.mtActive + '/' + m.mtConcurrency +
      '\n音频队列 ' + getPending() + ' · 待译 ' + getMtPending() + ' · 后续字幕 ' + m.cues +
      '\n原文/中文差距 ' + m.gap + ' · 预留 ' + m.reserved +
      '\n网络模块 ' + (bridgeStatus().ready ? bridgeStatus().mode === 'direct' ? '直连' : '已连接（页面桥）' : '等待连接');
    const errors = safe([m.policy.error, m.mt.configError, m.mtError?.message, bridgeStatus().error].filter(Boolean).join('\n') || '无');
    const events = safe(recentEvents());
    const inflight = safe('ASR：' + m.request + '\nMT：' + m.translation);
    const providers = getProviderStatus();
    const models = safe(providers.config ? 'ASR ' + providers.config.asr.model + ' · MT ' + providers.config.mt.model : providers.status);
    diagnosticCopy = safe('预翻译 TS ' + VERSION + '\n进度\n' + progress +
      '\nASR 请求端到端\n' + timingText(timing.asr, asrWaiting) +
      '\nMT 请求端到端\n' + timingText(timing.mt, mtWaiting) +
      '\n本页累计请求时长（并发可叠加，非播放时长）；已结束含失败/取消；正在等待单列。不是模型纯推理时间。' +
      '\n错误\n' + errors + '\n最近事件\n' + events);
    diagEl.innerHTML = '<h3>进度</h3><div class="pt-card"><pre>' + esc(safe(progress)) + '</pre></div>' +
      '<p class="pt-help">本页累计请求时长（并发可叠加，非播放时长）。请求端到端耗时，不是模型纯推理时间；已结束含失败、取消，正在等待单列。</p>' +
      timingCard('ASR 识别耗时', timing.asr, asrWaiting) + timingCard('MT 翻译耗时', timing.mt, mtWaiting) +
      '<h3>在途列表</h3><div class="pt-card"><pre>' + esc(inflight) + '</pre></div>' +
      '<p class="pt-help">' + esc(models) + ' · 桶 ' + cfg.bucketSec + 's</p>' +
      '<h3>错误状态</h3><div class="pt-card' + (errors !== '无' ? ' pt-error' : '') + '"><pre>' + esc(errors) + '</pre></div>' +
      '<h3>最近事件</h3><div class="pt-card"><pre>' + esc(events) + '</pre></div>';
  }
  function status(s?: string): void {
    if (s) lastMsg = safe(s);
    if (!box || !statusEl) return;
    const m = metrics();
    const bridgeError = bridgeStatus().error;
    const error = m.policy.error || m.mt.configError || bridgeError || '';
    const held = m.policy.held || m.policy.reservedGap >= m.policy.high;
    const retrying = !error && (m.mt.cooldownMs > 0 || (!m.mtActive && getMtPending() > 0 && m.mt.last?.kind === 'failed'));
    const state = error ? '需要处理' : m.policy.loading ? '等待设置' : retrying ? '等待重试' : m.pool.active || m.mtActive ? '运行中' : held ? '等待中文追上' : '就绪';
    const pill = box.querySelector<HTMLElement>('.pt-pill');
    if (pill) pill.dataset.tone = error ? 'error' : held || retrying ? 'held' : m.policy.loading ? 'loading' : 'normal';
    const stateEl = box.querySelector('.pt-state');
    if (stateEl) stateEl.textContent = state;
    const lead = box.querySelector('.pt-lead');
    if (lead) lead.textContent = '中文 ' + m.translated;
    statusEl.textContent = safe(error || (held ? '原文已领先，暂缓识别；等待中文追上（正常调度）' : lastMsg));
    statusEl.classList.toggle('pt-error', !!error);
    const stats = box.querySelector('.pt-stats');
    if (stats && expanded) stats.innerHTML = [
      ['缓冲', m.buffer], ['原文提前', m.processed], ['中文提前', m.translated],
      ['ASR 活动', String(m.pool.active)], ['MT 活动', String(m.mtActive)], ['待译字幕', String(getMtPending())],
    ].map(([label, value]) => '<div>' + label + '<strong>' + esc(value) + '</strong></div>').join('');
  }
  function clearCues() {
    cues = []; maxEnd = [];
    if (txtEl) { txtEl.innerHTML = ''; txtEl.dataset.k = ''; }
    status('已清空当前字幕');
  }
  function applyDisplay() {
    if (!box) return;
    box.style.fontSize = cfg.fontSize + 'px';
    box.style.bottom = 'max(env(safe-area-inset-bottom,0px),' + clamp(cfg.subtitleBottomVh ?? 9, 4, 40) + 'vh)';
    box.style.setProperty('--pt-bg', String(clamp(cfg.subtitleBackgroundOpacity ?? .48, 0, .8)));
    syncControls();
  }
  function setFont(delta: number) { cfg.fontSize = clamp(cfg.fontSize + delta, 12, 64); applyDisplay(); saveCfg(); }
  function syncControls() {
    if (!cfgEl) return;
    const values: Record<string, string> = { fontSize: String(cfg.fontSize), subtitleBottomVh: String(cfg.subtitleBottomVh ?? 9),
      subtitleBackgroundOpacity: String(cfg.subtitleBackgroundOpacity ?? .48), offset: offset.toFixed(2), mode, lang: cfg.lang };
    cfgEl.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-setting]').forEach((input) => {
      if (input.dataset.setting === 'translate' && input instanceof HTMLInputElement) input.checked = cfg.translate;
      else input.value = values[input.dataset.setting || ''] || '';
    });
    cfgEl.querySelectorAll<HTMLOutputElement>('[data-output]').forEach((output) => {
      const key = output.dataset.output || '';
      output.value = key === 'fontSize' ? cfg.fontSize + 'px' : key === 'subtitleBottomVh' ? (cfg.subtitleBottomVh ?? 9) + 'vh' : Math.round((cfg.subtitleBackgroundOpacity ?? .48) * 100) + '%';
    });
    box?.querySelectorAll('[data-a="mode"]').forEach((el) => { el.textContent = MODE_LABEL[mode]; });
    const note = cfgEl.querySelector<HTMLElement>('[data-refresh-note]');
    if (note) note.hidden = !needsRefresh;
    cfgEl.querySelectorAll<HTMLElement>('[data-tune]').forEach((el) => el.setAttribute('aria-pressed', String(Number(el.dataset.val) === stagedBucketSec)));
  }
  function refreshVideos() {
    videoChoices = [...document.querySelectorAll('video')];
    const select = cfgEl?.querySelector<HTMLSelectElement>('[data-video]');
    if (!select) return;
    select.innerHTML = videoChoices.map((v, i) => '<option value="' + i + '">' + (i + 1) + ' · ' +
      Math.round(v.clientWidth) + ' × ' + Math.round(v.clientHeight) + ' · ' +
      (Number.isFinite(v.duration) ? Math.round(v.duration) + 's' : '时长未知') + (v === video() ? '（当前）' : '') + '</option>').join('');
    select.value = String(videoChoices.indexOf(video() as HTMLVideoElement));
  }
  function setTab(tab: string) {
    activeTab = tab;
    cfgEl?.querySelectorAll<HTMLElement>('[role="tab"]').forEach((el) => {
      const selected = el.dataset.tab === tab;
      el.setAttribute('aria-selected', String(selected)); el.tabIndex = selected ? 0 : -1;
    });
    cfgEl?.querySelectorAll<HTMLElement>('[role="tabpanel"]').forEach((el) => { el.hidden = el.dataset.panel !== tab; });
    if (tab === 'diagnostics') renderDiag();
  }
  function openDrawer(tab = 'display') {
    if (!cfgEl) return;
    if (!drawerOpen) returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    drawerOpen = true; cfgEl.hidden = false; cfgEl.style.display = 'block';
    box?.querySelectorAll('[data-a="cfg"],[data-a="diag"]').forEach((el) => el.setAttribute('aria-expanded', 'true'));
    syncControls(); refreshVideos(); setTab(tab);
    cfgEl.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
  }
  function closeDrawer() {
    if (!cfgEl) return;
    drawerOpen = false; cfgEl.hidden = true; cfgEl.style.display = 'none';
    box?.querySelectorAll('[data-a="cfg"],[data-a="diag"]').forEach((el) => el.setAttribute('aria-expanded', 'false'));
    if (returnFocus?.isConnected) returnFocus.focus();
  }
  function setHidden(value: boolean) {
    hidden = value;
    if (value) closeDrawer();
    if (box) box.hidden = value;
    if (restoreEl) restoreEl.hidden = !value;
    if (!value) { invalidate(); render(); box?.querySelector<HTMLButtonElement>('[data-a="expand"]')?.focus(); }
  }
  async function copyDiagnostics() {
    renderDiag();
    const feedback = cfgEl?.querySelector<HTMLElement>('[data-copy-status]');
    const fallback = cfgEl?.querySelector<HTMLTextAreaElement>('[data-copy-fallback]');
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable');
      await navigator.clipboard.writeText(diagnosticCopy);
      if (feedback) feedback.textContent = '已复制脱敏诊断（不含字幕正文、地址或密钥）';
      if (fallback) fallback.hidden = true;
    } catch {
      if (feedback) feedback.textContent = '无法自动复制，请在下方选择并手动复制脱敏文本。';
      if (fallback) { fallback.value = diagnosticCopy; fallback.hidden = false; fallback.focus(); fallback.select(); }
    }
  }
  function mount() {
    if (mounted || !document.body || !document.querySelector('video')) return;
    mounted = true;
    box = document.createElement('div'); box.id = 'pretrans-box';
    box.innerHTML = '<style>' + overlayCss + '</style><div class="t" aria-live="off"></div>' +
      '<div class="pt-controls"><div class="pt-pill"><button data-a="expand" aria-expanded="false" aria-controls="pretrans-summary" aria-label="展开运行状态"><i class="pt-dot" aria-hidden="true"></i><span class="pt-state">等待音频</span><span class="pt-lead">中文 —</span></button>' +
      '<button data-a="cfg" aria-expanded="false" aria-controls="pretrans-cfg" aria-label="打开字幕设置">设置</button></div>' +
      '<div class="pt-summary" id="pretrans-summary" hidden><div class="pt-stats"></div><div class="s"></div>' +
      '<div class="pt-actions"><button data-a="mode" aria-label="切换字幕模式">' + MODE_LABEL[mode] + '</button><button data-a="fs-" aria-label="减小字幕字号">A−</button><button data-a="fs+" aria-label="增大字幕字号">A＋</button>' +
      '<button data-a="diag" aria-expanded="false" aria-controls="pretrans-cfg">诊断</button><button data-a="srv">接口</button><button data-a="hide">隐藏</button></div></div></div>';
    document.body.appendChild(box);
    txtEl = box.querySelector<HTMLDivElement>('.t'); statusEl = box.querySelector<HTMLDivElement>('.s');
    cfgEl = document.createElement('div'); cfgEl.id = 'pretrans-cfg'; cfgEl.hidden = true; cfgEl.style.display = 'none';
    cfgEl.innerHTML = '<div class="pt-backdrop" data-a="close" aria-hidden="true"></div><section class="pt-drawer" role="dialog" aria-modal="true" aria-labelledby="pretrans-settings-title" tabindex="-1">' +
      '<header class="pt-head"><h2 id="pretrans-settings-title">字幕设置 <small>TS ' + esc(VERSION) + '</small></h2><button data-a="close" aria-label="关闭设置">关闭</button></header>' +
      '<div class="pt-tabs" role="tablist" aria-label="设置分类">' + [['display','显示'],['recognition','识别翻译'],['advanced','高级'],['diagnostics','诊断']].map(([id,label]) =>
        '<button role="tab" id="pretrans-tab-' + id + '" data-tab="' + id + '" aria-selected="false" aria-controls="pretrans-panel-' + id + '">' + label + '</button>').join('') + '</div><div class="pt-body">' +
      '<section role="tabpanel" id="pretrans-panel-display" aria-labelledby="pretrans-tab-display" data-panel="display">' +
      '<label class="pt-field"><span>字幕模式</span><select data-setting="mode"><option value="both">双语 · 中文大 / 原文小</option><option value="zh">仅中文</option><option value="orig">仅原文</option></select></label>' +
      '<label class="pt-field"><span>字号 <output data-output="fontSize"></output></span><input type="range" data-setting="fontSize" min="12" max="64" step="1"></label>' +
      '<label class="pt-field"><span>字幕距底部 <output data-output="subtitleBottomVh"></output></span><input type="range" data-setting="subtitleBottomVh" min="4" max="40" step="1"></label>' +
      '<label class="pt-field"><span>字幕背景浓度 <output data-output="subtitleBackgroundOpacity"></output></span><input type="range" data-setting="subtitleBackgroundOpacity" min="0" max="0.8" step="0.01"></label>' +
      '<label class="pt-field"><span>字幕时间偏移（秒，正值提前）</span><input type="number" data-setting="offset" min="-120" max="120" step="0.25"></label>' +
      '<p class="pt-help">即时生效并保存。快捷键 Alt + [ / ] 调整时间，Alt + 0 归零。手机安全区始终保留。</p><button data-a="hide">隐藏界面与字幕</button></section>' +
      '<section role="tabpanel" id="pretrans-panel-recognition" aria-labelledby="pretrans-tab-recognition" data-panel="recognition" hidden>' +
      '<label class="pt-field"><span>源语言</span><select data-setting="lang">' + LANGS.map((lang) => '<option value="' + lang + '">' + ({auto:'自动检测',en:'英语',ja:'日语',ko:'韩语',zh:'中文'}[lang] || lang) + '</option>').join('') + '</select></label>' +
      '<label class="pt-field pt-row"><input type="checkbox" data-setting="translate" style="width:24px;height:24px;min-height:44px"> 启用中文翻译</label>' +
      '<button data-a="srv" class="pt-primary">识别 / 翻译接口设置</button><p class="pt-help">在网络模块的私有面板管理服务、模型、并发与密钥。本界面不读取或保存密钥。</p>' +
      '<label class="pt-field"><span>主视频</span><select data-video aria-label="选择主视频"></select></label><button data-a="video">刷新视频列表</button>' +
      '<p class="pt-help">选择后沿用原有调度行为；暂停不会自动切换视频。</p></section>' +
      '<section role="tabpanel" id="pretrans-panel-advanced" aria-labelledby="pretrans-tab-advanced" data-panel="advanced" hidden>' +
      '<h3>识别桶大小</h3><div class="pt-row">' + [10,15,20,24,25,30].map((n) => '<button data-tune="bucketSec" data-val="' + n + '" aria-pressed="false">' + n + 's</button>').join('') + '</div>' +
      '<p class="pt-help">仅修改下次加载配置，不自动刷新、不改变当前调度。</p><div class="pt-card pt-warning" data-refresh-note hidden>设置已保存，需刷新后生效。<br><button data-a="reload" class="pt-primary">现在刷新页面</button></div>' +
      '<h3>维护</h3><div class="pt-row"><button data-a="dbg">调试日志：' + (isDebug() ? '开' : '关') + '</button><button data-a="clear" class="pt-danger">清空当前字幕</button><button data-a="reset">重置播放设置</button></div>' +
      '<p class="pt-help">清空会移除当前字幕并清理翻译状态，不清除接口配置，也不会主动重跑全部音频。</p></section>' +
      '<section role="tabpanel" id="pretrans-panel-diagnostics" aria-labelledby="pretrans-tab-diagnostics" data-panel="diagnostics" hidden><div class="pt-row" style="margin-top:12px"><button data-a="copy">复制脱敏诊断</button><span data-copy-status role="status" class="pt-help"></span></div>' +
      '<label class="pt-field"><textarea data-copy-fallback readonly hidden aria-label="脱敏诊断文本，请手动复制"></textarea></label><div id="pretrans-diag"></div></section></div></section>';
    document.body.appendChild(cfgEl); diagEl = cfgEl.querySelector<HTMLDivElement>('#pretrans-diag');
    restoreEl = document.createElement('button'); restoreEl.id = 'pretrans-restore'; restoreEl.textContent = 'CC 恢复字幕'; restoreEl.setAttribute('aria-label', '恢复字幕与控制界面'); restoreEl.hidden = true;
    restoreEl.onclick = () => setHidden(false); document.body.appendChild(restoreEl);
    applyDisplay();
    function action(e: MouseEvent) {
      if (!(e.target instanceof Element)) return;
      const target = e.target.closest<HTMLElement>('[data-a],[data-tab],[data-tune]');
      if (!target) return;
      if (target.dataset.tab) { setTab(target.dataset.tab); return; }
      if (target.dataset.tune === 'bucketSec') {
        const value = Number(target.dataset.val);
        if (![10,15,20,24,25,30].includes(value)) return;
        setTune({ bucketSec: value });
        // setTune persists and mutates CFG; keep this page's scheduling bucket unchanged.
        cfg.bucketSec = runningBucketSec; stagedBucketSec = value;
        needsRefresh = true; syncControls(); return;
      }
      switch (target.dataset.a) {
        case 'expand': {
          expanded = !expanded; target.setAttribute('aria-expanded', String(expanded)); target.setAttribute('aria-label', expanded ? '收起运行状态' : '展开运行状态');
          const summary = box?.querySelector<HTMLElement>('.pt-summary'); if (summary) summary.hidden = !expanded; status(); break;
        }
        case 'fs+': setFont(2); break;
        case 'fs-': setFont(-2); break;
        case 'mode': mode = MODES[(MODES.indexOf(mode) + 1) % MODES.length]; cfg.mode = mode; saveCfg(); syncControls(); invalidate(); render(); break;
        case 'cfg': openDrawer(); break;
        case 'diag': openDrawer('diagnostics'); break;
        case 'close': closeDrawer(); break;
        case 'srv': closeDrawer(); onConfigChange('providers'); break;
        case 'video': refreshVideos(); break;
        case 'hide': setHidden(true); restoreEl?.focus(); break;
        case 'copy': void copyDiagnostics(); break;
        case 'dbg': setDebug(!isDebug()); target.textContent = '调试日志：' + (isDebug() ? '开' : '关'); break;
        case 'clear': if (confirm('清空当前字幕？这会清理当前字幕与翻译状态，不会删除接口配置。')) { onClear(); clearCues(); } break;
        case 'reload': location.reload(); break;
        case 'reset': if (confirm('重置播放设置？接口密钥不受影响，需手动刷新生效。')) { clearTune(); resetCfg(); needsRefresh = true; syncControls(); } break;
      }
    }
    box.addEventListener('click', action); cfgEl.addEventListener('click', action);
    cfgEl.addEventListener('input', (event) => {
      const input = event.target;
      if (!(input instanceof HTMLInputElement)) return;
      const setting = input.dataset.setting, value = Number(input.value);
      if (!Number.isFinite(value)) return;
      if (setting === 'fontSize') cfg.fontSize = clamp(value, 12, 64);
      else if (setting === 'subtitleBottomVh') cfg.subtitleBottomVh = clamp(value, 4, 40);
      else if (setting === 'subtitleBackgroundOpacity') cfg.subtitleBackgroundOpacity = clamp(value, 0, .8);
      else return;
      applyDisplay(); saveCfg(); render();
    });
    cfgEl.addEventListener('change', (event) => {
      const input = event.target;
      if (!(input instanceof HTMLSelectElement || input instanceof HTMLInputElement)) return;
      if (input instanceof HTMLSelectElement && input.hasAttribute('data-video')) {
        const choice = videoChoices[Number(input.value)]; if (choice?.isConnected) { selectVideo(choice); onSeek(); status('已选择主视频'); } return;
      }
      switch (input.dataset.setting) {
        case 'offset': { const value = Number(input.value); if (Number.isFinite(value)) { offset = clamp(value, -120, 120); cfg.offset = offset; invalidate(); render(); } break; }
        case 'mode': if (MODES.includes(input.value)) { mode = input.value; cfg.mode = mode; invalidate(); render(); } break;
        case 'lang': if (LANGS.includes(input.value)) { cfg.lang = input.value; onConfigChange('lang'); } break;
        case 'translate': if (input instanceof HTMLInputElement) { cfg.translate = input.checked; onConfigChange('translate'); } break;
        default: return;
      }
      saveCfg(); syncControls(); status();
    });
    document.addEventListener('keydown', (event) => {
      if (!drawerOpen || !cfgEl) return;
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeDrawer(); return; }
      const target = event.target;
      if (target instanceof HTMLElement && target.getAttribute('role') === 'tab' && ['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) {
        const tabs = [...cfgEl.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
        const index = tabs.indexOf(target as HTMLButtonElement), next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
        setTab(tabs[next].dataset.tab || 'display'); tabs[next].focus(); event.preventDefault(); return;
      }
      if (event.key !== 'Tab') return;
      const focusables = [...cfgEl.querySelectorAll<HTMLElement>('button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea,[tabindex="0"]')].filter((el) => !el.closest('[hidden]') && el.getAttribute('tabindex') !== '-1');
      const first = focusables[0], last = focusables[focusables.length - 1];
      if (event.shiftKey && (document.activeElement === first || !cfgEl.contains(document.activeElement))) { last?.focus(); event.preventDefault(); }
      else if (!event.shiftKey && (document.activeElement === last || !cfgEl.contains(document.activeElement))) { first?.focus(); event.preventDefault(); }
    }, true);
    setInterval(render, 100);
    setInterval(() => { if (!hidden) status(); if (drawerOpen && activeTab === 'diagnostics') renderDiag(); }, 1000);
    document.addEventListener('seeking', (e) => {
      const v = video(); if (!v || e.target !== v) return;
      const t = v.currentTime; dbg('seek ->', t.toFixed(1));
      if (txtEl) txtEl.dataset.k = ''; // Only invalidate rendering; never delete cue data.
      onSeek(t);
    }, true);
    function moveToFullscreen() {
      const root = document.fullscreenElement || document.body;
      for (const el of [box, cfgEl, restoreEl]) if (el && !root.contains(el)) root.appendChild(el);
    }
    document.addEventListener('fullscreenchange', moveToFullscreen); moveToFullscreen();
    window.addEventListener('keydown', (e) => {
      if (!e.altKey || drawerOpen || (e.target instanceof HTMLElement && (e.target.isContentEditable || /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)))) return;
      if (e.key === '[') offset -= .25;
      else if (e.key === ']') offset += .25;
      else if (e.key === '0') offset = 0;
      else return;
      offset = clamp(offset, -120, 120); cfg.offset = offset; saveCfg(); syncControls(); e.preventDefault();
    });
    status('已就绪');
  }
  const timer = setInterval(() => { if (!mounted) mount(); else clearInterval(timer); }, 500);
  return { addCues, replaceByRange, invalidate, status, mount, clearCues, get cues() { return cues; } };
}
