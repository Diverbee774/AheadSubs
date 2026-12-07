import { CHANNEL } from './rpc-common.ts';
import { asError } from './types.ts';
import type { AccessMode, LegacySettings, Opened, ProfileDraft, ProviderKind, PublicProfile, PublicProfileCatalog } from './types.ts';
import { applyProfiles, deleteProfile, isAllowed, publicActiveProviders, publicProfileCatalog, resolveProviders, saveProfile } from './profile-store.ts';
import { providerSettingsCss } from './provider-settings.css.ts';

// Privileged userscript UI: only public, redacted catalogs are used for rendering.
export const readProviders = resolveProviders;
export const publicProviders = publicActiveProviders;
export const isProviderOriginAllowed = isAllowed;
export async function isOriginAllowed(origin: unknown, legacy?: LegacySettings): Promise<boolean> {
  return isAllowed(origin, await resolveProviders(legacy));
}
const kinds: readonly ProviderKind[] = ['asr', 'mt'];
const listeners = new Set<() => void>();
let menuInstalled = false;
let opening = false;
let panel: { host: HTMLDivElement; form: HTMLFormElement; restore: HTMLElement | null; cleanup: () => void } | null = null;
export function onProvidersChanged(listener: () => void): () => boolean {
  if (typeof listener !== 'function') throw new Error('配置监听器必须是函数。');
  listeners.add(listener);
  return () => listeners.delete(listener);
}
function changed() {
  for (const listener of listeners) { try { listener(); } catch {} }
  try { window.postMessage({ ch: CHANNEL, dir: 'providers-changed' }, '*'); } catch {}
}
function clearKeys(form: HTMLFormElement) {
  for (const input of form.querySelectorAll<HTMLInputElement>('input[type="password"]')) input.value = '';
}
function closePanel() {
  if (!panel) return;
  const previous = panel;
  panel = null;
  clearKeys(previous.form);
  previous.cleanup();
  previous.host.remove();
  try { previous.restore?.focus(); } catch {}
}
function control<K extends keyof HTMLElementTagNameMap>(parent: Node, tag: K, name?: string | null, text?: string): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (name && 'name' in el) el.name = name;
  if (text) el.textContent = text;
  parent.appendChild(el);
  return el;
}
function button(parent: Node, text: string, action: () => void, actionName?: string, kind?: ProviderKind) {
  const el = control(parent, 'button', null, text); el.type = 'button';
  if (actionName) el.setAttribute('data-action', actionName);
  if (kind) el.setAttribute('data-kind', kind);
  el.addEventListener('click', action);
  return el;
}
function input(parent: Node, name: string, title: string, value: string, type = 'text') {
  const label = control(parent, 'label', null, title);
  const el = control(label, 'input', name); el.type = type; el.value = value;
  return el;
}
function select(parent: Node, name: string, title: string, options: readonly (readonly [string, string])[], value: string) {
  const label = control(parent, 'label', null, title);
  const el = control(label, 'select', name);
  for (const [id, text] of options) { const option = control(el, 'option', null, text); option.value = id; }
  el.value = value;
  return el;
}
function validOrigin(origin?: string): string | undefined {
  if (!origin) return undefined;
  try { const url = new URL(origin); return ['https:', 'http:'].includes(url.protocol) && url.origin === origin ? origin : undefined; }
  catch { return undefined; }
}
function confirmAction(message: string): boolean { return typeof confirm === 'function' && confirm(message); }

async function render(legacy?: LegacySettings, requestedOrigin?: string): Promise<void> {
  if (panel) { panel.form.focus(); return; }
  const origin = validOrigin(requestedOrigin);
  let catalog = await publicProfileCatalog(legacy);
  if (!document.body && !document.documentElement) throw new Error('页面尚未就绪。');
  const restore = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const host = document.createElement('div');
  host.setAttribute('data-pretrans-provider-panel', 'typescript'); host.tabIndex = -1;
  host.style.cssText = 'position:fixed!important;inset:0!important;z-index:2147483647!important;';
  const root = host.attachShadow({ mode: 'closed' });
  control(root, 'style').textContent = providerSettingsCss;
  const backdrop = control(root, 'div'); backdrop.className = 'backdrop';
  const form = control(backdrop, 'form'); form.tabIndex = -1;
  form.setAttribute('role', 'dialog'); form.setAttribute('aria-modal', 'true'); form.setAttribute('aria-label', '识别与翻译服务');
  let selected: Record<ProviderKind, string> = { asr: catalog.activeAsrId, mt: catalog.activeMtId };
  let mode: AccessMode = catalog.accessMode;
  let allowOrigin = !!origin && catalog.allowedOrigins.includes(origin);
  let busy = false;
  let editor: { kind: ProviderKind; id?: string; draft: () => ProfileDraft; initial: string } | null = null;
  let error: HTMLParagraphElement;
  const profiles = (kind: ProviderKind): PublicProfile[] => kind === 'asr' ? catalog.asrProfiles : catalog.mtProfiles;
  const activeId = (kind: ProviderKind) => kind === 'asr' ? catalog.activeAsrId : catalog.activeMtId;
  const dirty = () => editor !== null && JSON.stringify(editor.draft()) !== editor.initial;
  const discard = () => !dirty() || confirmAction('尚有未保存的服务编辑，放弃这些修改？');
  const requestClose = () => { if (!busy && discard()) closePanel(); };
  const showError = (message: string) => { error.textContent = message; };
  async function mutate(action: () => Promise<PublicProfileCatalog>, message: string) {
    if (busy) return;
    busy = true; showError('');
    for (const el of form.querySelectorAll<HTMLButtonElement>('button')) el.disabled = true;
    try {
      const next = await action();
      if (panel?.host !== host) return;
      const previousRevision = catalog.revision;
      catalog = next;
      // Saving a spare profile must not replace the user's still-unapplied selections/access choices.
      for (const kind of kinds) if (!profiles(kind).some((profile) => profile.id === selected[kind])) selected[kind] = activeId(kind);
      clearKeys(form); editor = null;
      draw(message); form.focus();
      if (next.revision !== previousRevision) changed();
    } catch (reason) { showError(asError(reason).message || '保存失败，请重试。'); }
    finally {
      busy = false;
      for (const el of form.querySelectorAll<HTMLButtonElement>('button')) el.disabled = false;
      refreshDeleteButtons();
    }
  }
  let deleteButtons: Partial<Record<ProviderKind, HTMLButtonElement>> = {};
  function refreshDeleteButtons() {
    for (const kind of kinds) {
      const el = deleteButtons[kind];
      if (el) el.disabled = busy || selected[kind] === activeId(kind) || profiles(kind).length <= 1;
    }
  }
  function beginEdit(kind: ProviderKind, profile?: PublicProfile) {
    if (busy || !discard()) return;
    clearKeys(form); editor = null;
    draw('', { kind, profile });
    (form.elements.namedItem(`${kind}-name`) as HTMLInputElement | null)?.focus();
  }
  function draw(message = '', editing?: { kind: ProviderKind; profile?: PublicProfile }) {
    clearKeys(form); form.replaceChildren(); deleteButtons = {};
    const header = control(form, 'header');
    const heading = control(header, 'div'); control(heading, 'h2', null, '识别与翻译服务');
    control(heading, 'small', null, '已保存服务可在此浏览器的不同网站使用');
    button(header, '关闭', requestClose, 'close-panel').setAttribute('aria-label', '关闭识别与翻译服务');
    for (const kind of kinds) {
      const section = control(form, 'fieldset'); section.setAttribute('data-kind', kind);
      control(section, 'legend', null, kind === 'asr' ? '语音识别' : '字幕翻译');
      const chosen = select(section, `${kind}-profile`, '已保存配置', profiles(kind).map((profile) => [profile.id, profile.name]), selected[kind]);
      const status = control(section, 'p'); status.className = 'status';
      const preview = control(section, 'p'); preview.className = 'muted'; preview.setAttribute('data-role', 'service-preview');
      const updateStatus = () => {
        const active = profiles(kind).find((profile) => profile.id === activeId(kind));
        const chosenProfile = profiles(kind).find((profile) => profile.id === selected[kind]);
        status.textContent = `当前使用：${active?.name ?? '未选择'}${selected[kind] !== activeId(kind) ? ' · 待应用' : ''}`;
        preview.textContent = chosenProfile ? `${kind === 'asr' ? '语音' : '字幕'}将发送到：${chosenProfile.service.baseUrl} · 模型：${chosenProfile.service.model} · ${chosenProfile.service.hasKey ? '密钥已保存' : '未保存密钥'}` : '';
      };
      updateStatus();
      chosen.addEventListener('change', () => {
        if (busy) { chosen.value = selected[kind]; return; }
        if (editor && !discard()) { chosen.value = selected[kind]; return; }
        selected[kind] = chosen.value;
        if (editor) { clearKeys(form); editor = null; draw(); }
        else { updateStatus(); refreshDeleteButtons(); }
      });
      const row = control(section, 'div'); row.className = 'row';
      button(row, '新增', () => beginEdit(kind), 'new-profile', kind);
      button(row, '编辑', () => beginEdit(kind, profiles(kind).find((profile) => profile.id === selected[kind])), 'edit-profile', kind);
      const remove = button(row, '删除', () => {
        if (busy || selected[kind] === activeId(kind) || profiles(kind).length <= 1) return;
        if (!discard()) return;
        if (!confirmAction('删除此备用服务？此操作不可撤销。')) return;
        void mutate(() => deleteProfile(kind, selected[kind], catalog.revision, legacy), '备用服务已删除。');
      }, 'delete-profile', kind);
      remove.className = 'danger'; deleteButtons[kind] = remove;
      control(section, 'small', null, '当前使用的服务不能删除，请先选另一个并应用；每类至少保留一个服务。');
      if (editing?.kind === kind) renderEditor(section, kind, editing.profile);
    }
    const access = control(form, 'fieldset'); control(access, 'legend', null, '网站使用权限');
    const accessSelect = select(access, 'access-mode', '访问模式', [['sites', '逐站授权'], ['all', '允许所有网站（便捷模式）']], mode);
    accessSelect.addEventListener('change', () => { mode = accessSelect.value === 'all' ? 'all' : 'sites'; siteControls.hidden = mode === 'all'; });
    const siteControls = control(access, 'div'); siteControls.hidden = mode === 'all';
    control(siteControls, 'p', null, '当前播放页：' + (origin ?? '无有效 HTTP(S) 网站')); siteControls.lastElementChild?.classList.add('origin');
    const label = control(siteControls, 'label', null, '允许当前播放页使用已选服务'); label.className = 'check';
    const checkbox = control(label, 'input', 'allow-origin'); checkbox.type = 'checkbox'; checkbox.checked = allowOrigin; checkbox.disabled = !origin;
    checkbox.addEventListener('change', () => { allowOrigin = checkbox.checked; });
    control(access, 'small', null, '访问模式与服务选择仅在点击“应用选择”后生效。切换模式会保留原有逐站授权。');
    control(access, 'small', null, '便捷模式不再逐站确认，但任何打开的网站都可能触发服务调用并消耗额度；请为付费账号设置用量上限。油猴对API域名的跨域请求许可仍可能单独提示。');
    const help = control(form, 'details'); control(help, 'summary', null, '使用说明');
    control(help, 'p', null, '语音发送到识别服务，字幕文本发送到翻译服务。保存与预设均不会发起测试请求。仅在可信页面输入密钥；已授权网站可能利用脚本调用服务，私有存储不代表能抵抗恶意网页。');
    control(help, 'p', null, '本机地址指当前设备；手机访问电脑服务请填写电脑 IP。URL 支持 API 根或完整 endpoint。跨站保存不会自动授权其他网站。');
    error = control(form, 'p'); error.className = 'error'; error.setAttribute('role', 'status'); error.textContent = message;
    const footer = control(form, 'div'); footer.className = 'footer';
    const apply = control(footer, 'button', null, '应用选择'); apply.type = 'submit'; apply.className = 'primary'; apply.setAttribute('data-action', 'apply-profiles');
    control(footer, 'small', null, '应用上方所选服务与网站权限；不会保存尚未保存的服务编辑。');
    refreshDeleteButtons();
  }
  function renderEditor(section: HTMLElement, kind: ProviderKind, profile?: PublicProfile) {
    const container = control(section, 'div'); container.className = 'editor'; container.setAttribute('data-kind', kind);
    const editingActive = profile?.id === activeId(kind);
    control(container, 'h3', null, profile ? '编辑服务' : '新增备用服务');
    control(container, 'small', null, editingActive ? '正在使用的服务，保存修改后会更新后续请求。切换服务仍需“应用选择”。' : '保存服务仅存为备用，不会自动切换当前使用的服务。');
    const name = input(container, `${kind}-name`, '服务名称', profile?.name ?? '');
    const presets = control(container, 'div'); presets.className = 'row';
    const local = button(presets, '本机示例', () => preset('http://127.0.0.1:8000/v1', kind === 'asr' ? 'deepdml/faster-whisper-large-v3-turbo-ct2' : 'qwen2.5:1.5b', 'word'), 'preset-local', kind);
    const official = button(presets, 'OpenAI 官方', () => preset('https://api.openai.com/v1', kind === 'asr' ? 'whisper-1' : 'gpt-4o-mini', 'segment'), 'preset-openai', kind);
    local.title = official.title = '仅预填表单，不请求、不保存';
    const url = input(container, `${kind}-url`, 'API 地址', profile?.service.baseUrl ?? 'http://127.0.0.1:8000/v1');
    const model = input(container, `${kind}-model`, '模型', profile?.service.model ?? (kind === 'asr' ? 'deepdml/faster-whisper-large-v3-turbo-ct2' : 'qwen2.5:1.5b'));
    const concurrency = select(container, `${kind}-concurrency`, '并发数', ['1', '2', '3', '4'].map((value) => [value, value]), String(profile?.service.concurrency ?? 1));
    const timestamps = kind === 'asr' ? select(container, 'asr-timestamps', '时间戳粒度', [['segment', '句级'], ['word', '词级']], profile?.service.timestamps ?? 'word') : null;
    const thinking = kind === 'mt' ? select(container, 'mt-thinking', '思考模式', [['default', '跟随服务默认'], ['disabled', '关闭（兼容 DeepSeek thinking）'], ['enabled', '开启（服务须支持）']], profile?.service.thinking ?? 'default') : null;
    control(container, 'small', null, profile?.service.hasKey ? '密钥已保存' : '未保存密钥');
    const key = input(container, `${kind}-key`, 'API 密钥（可选，留空保持已存密钥）', '', 'password');
    key.autocomplete = 'new-password'; key.spellcheck = false; key.placeholder = profile?.service.hasKey ? '已保存；留空保持' : '无需密钥可留空';
    const clearLabel = control(container, 'label', null, '清除已保存密钥'); clearLabel.className = 'check';
    const clear = control(clearLabel, 'input', `${kind}-clear`); clear.type = 'checkbox';
    const help = control(container, 'details'); control(help, 'summary', null, '服务参数帮助');
    control(help, 'p', null, '地址改变后须重新输入密钥或勾选清除，不能自动转用旧密钥。带密钥仅允许 HTTPS 或本机 HTTP。本地 CPU 建议并发 1；云服务建议 2/3，注意配额。');
    control(help, 'p', null, kind === 'asr' ? '时间戳须由模型支持。OpenAI 示例 whisper-1 支持句级与词级；其他转录模型不保证兼容。' : '每批最多 4 条字幕，不等待凑满。字幕翻译建议关闭思考；仅支持 DeepSeek thinking 扩展的服务选择开启或关闭，其他服务保持默认。');
    function preset(baseUrl: string, modelName: string, stamp: 'word' | 'segment') {
      url.value = baseUrl; model.value = modelName; key.value = '';
      if (timestamps) timestamps.value = stamp;
    }
    const draft = (): ProfileDraft => ({ ...(profile ? { id: profile.id } : {}), name: name.value, baseUrl: url.value, model: model.value, concurrency: Number(concurrency.value), enteredKey: key.value, clearKey: clear.checked, ...(timestamps ? { timestamps: timestamps.value as 'word' | 'segment' } : {}), ...(thinking ? { thinking: thinking.value as 'default' | 'disabled' | 'enabled' } : {}) });
    editor = { kind, ...(profile ? { id: profile.id } : {}), draft, initial: JSON.stringify(draft()) };
    const row = control(container, 'div'); row.className = 'row';
    button(row, editingActive ? '保存当前服务修改' : '保存服务', () => {
      void mutate(() => saveProfile(kind, draft(), catalog.revision, legacy), editingActive ? '当前服务修改已保存，后续请求将使用新参数。' : '服务已保存。选择备用服务后，点击“应用选择”切换。');
    }, 'save-profile', kind).className = 'primary';
    button(row, '取消编辑', () => { if (!busy && discard()) { editor = null; draw(); form.focus(); } }, 'cancel-edit', kind);
  }
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (busy || !discard()) return;
    if (mode === 'all' && catalog.accessMode !== 'all' && !confirmAction('任何打开的网站都可利用此脚本调用已存服务，可能消耗额度。仅在信任环境启用')) {
      mode = 'sites';
      const field = form.elements.namedItem('access-mode') as HTMLSelectElement | null;
      if (field) { field.value = 'sites'; field.dispatchEvent(new Event('change')); }
      return;
    }
    void mutate(() => applyProfiles({ activeAsrId: selected.asr, activeMtId: selected.mt, accessMode: mode, ...(origin ? { origin, allowOrigin } : {}), expectedRevision: catalog.revision }, legacy), '选择已应用。');
  });
  form.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') { event.preventDefault(); requestClose(); }
    if (event.key !== 'Tab') return;
    const focusable = [...form.querySelectorAll<HTMLElement>('button,input,select,summary,[tabindex="0"]')].filter((el) => !('disabled' in el && el.disabled) && !el.closest('[hidden]'));
    if (!focusable.length) { event.preventDefault(); form.focus(); return; }
    const current = root.activeElement;
    if (event.shiftKey && (current === focusable[0] || current === form)) { event.preventDefault(); focusable[focusable.length - 1]?.focus(); }
    else if (!event.shiftKey && (current === focusable[focusable.length - 1] || current === form)) { event.preventDefault(); focusable[0]?.focus(); }
  });
  backdrop.addEventListener('click', (event) => { if (event.target === backdrop) requestClose(); });
  const mount = () => (document.fullscreenElement || document.body || document.documentElement).appendChild(host);
  document.addEventListener('fullscreenchange', mount);
  panel = { host, form, restore, cleanup: () => document.removeEventListener('fullscreenchange', mount) };
  draw(); mount(); form.focus();
}

/** RPC-safe: returns immediately and never returns a save capability or catalog. */
export async function openProviderSettings(legacy?: LegacySettings, origin?: string): Promise<Opened> {
  if (!opening) {
    opening = true;
    void render(legacy, origin).catch(() => {
      if (typeof alert === 'function') alert('无法打开识别与翻译服务，请检查油猴权限并从菜单重试。');
    }).finally(() => { opening = false; });
  }
  return { opened: true };
}
export function installProviderMenu() {
  if (menuInstalled || typeof GM_registerMenuCommand !== 'function') return;
  try {
    GM_registerMenuCommand('预翻译字幕：识别与翻译服务', () => { void openProviderSettings(undefined, window.location?.origin); });
    menuInstalled = true;
  } catch { /* Permission may become available later. */ }
}
