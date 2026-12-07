import { bootCapture } from './capture-main.ts';
import { networkHandlers } from './net-main.ts';
import { installDirectTransport } from './rpc-client.ts';
import { installServer } from './rpc-server.ts';
import { CHANNEL, isLocalMessage } from './rpc-common.ts';
import { installProviderMenu } from './provider-settings.ts';

import { VERSION } from './version.ts';
import { asError, isRecord } from './types.ts';
// Only guards this userscript sandbox; the page core has its own, different guard.
const SANDBOX_GUARD = '__pretransSingleSandboxTS';
const ERROR_ID = '__pretrans_single_error';

function showError(error: unknown): void {
  const message = asError(error).message;
  console.error('[pretrans] 单脚本启动失败：' + message);
  const render = () => {
    if (!document.body || !document.querySelector('video')) return false;
    let panel = document.getElementById(ERROR_ID);
    if (!panel) {
      panel = document.createElement('div');
      panel.id = ERROR_ID;
      panel.setAttribute('role', 'alert');
      panel.style.cssText = 'position:fixed!important;left:10px!important;right:10px!important;bottom:16px!important;z-index:2147483647!important;padding:14px!important;border:2px solid #fb7185!important;border-radius:10px!important;background:#30151d!important;color:#fff!important;font:14px/1.6 sans-serif!important;white-space:pre-wrap!important;overflow-wrap:anywhere!important;max-height:55vh!important;overflow:auto!important;box-shadow:0 4px 24px #0008!important;';
      document.body.appendChild(panel);
    }
    panel.textContent = '预翻译字幕 TS ' + VERSION + '：启动失败\n' + message + '\n请先停用旧①捕获端和②网络端，仅启用单脚本版，然后刷新网页。';
    return true;
  };
  if (render()) return;
  const observer = new MutationObserver(() => {
    if (render()) observer.disconnect();
  });
  observer.observe(document, { childList: true, subtree: true });
}

function sharesPagePrototypes() {
  try {
    // Without an explicit page-window reference, a sandbox's own constructors
    // say nothing about the page realm. In particular, do not use unsafeWindow ?? window.
    if (typeof unsafeWindow === 'undefined' || !unsafeWindow) return false;
    if (unsafeWindow === window) return true;
    return (['MediaSource', 'SourceBuffer', 'URL'] as const).every((name) => {
      const local = window[name];
      const page = unsafeWindow[name];
      return !!local?.prototype && !!page?.prototype && local.prototype === page.prototype;
    });
  } catch (_) {
    return false;
  }
}

function injectPage(bundle: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let finished = false;
    let fallbackStarted = false;
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
    let rootObserver: MutationObserver | undefined;
    let injectionError = '';
    const cleanups: (() => void)[] = [];
    const finish = (error?: Error): void => {
      if (finished) return;
      finished = true;
      clearTimeout(deadlineTimer);
      clearTimeout(fallbackTimer);
      rootObserver?.disconnect();
      window.removeEventListener('message', onMessage);
      for (const cleanup of cleanups) cleanup();
      if (error) reject(error);
      else resolve();
    };
    const onMessage = (event: MessageEvent<unknown>): void => {
      if (!isLocalMessage(event)) return;
      const data = event.data;
      if (!isRecord(data) || data.ch !== CHANNEL) return;
      if (data.dir === 'page-error') {
        finish(new Error(String(data.error || '页面捕获端启动失败')));
      } else if (data.dir === 'page-boot') {
        if (data.bridgeVersion !== VERSION) {
          finish(new Error('页面捕获端版本不匹配，请停用旧①②并刷新'));
        } else {
          finish();
        }
      }
    };
    const deadlineTimer = setTimeout(() => {
      finish(new Error('未收到页面捕获端启动确认。脚本注入可能被网站 CSP / Trusted Types 或脚本管理器限制阻止；并非已启动。请检查脚本权限或换用支持页面注入的管理器。' + (injectionError ? '\n注入信息：' + injectionError : '')));
    }, 8000);
    // Register before injection: managers may execute a script synchronously.
    window.addEventListener('message', onMessage);

    const domFallback = () => {
      if (finished || fallbackStarted) return;
      fallbackStarted = true;
      const append = () => {
        if (finished) return true;
        const parent = document.head || document.documentElement || document.body;
        if (!parent) return false;
        try {
          const script = document.createElement('script');
          const nonce = document.querySelector<HTMLScriptElement>('script[nonce]')?.nonce;
          if (nonce) script.setAttribute('nonce', nonce);
          script.textContent = bundle;
          script.addEventListener('error', () => {
            injectionError = 'DOM script 被拒绝，可能受 CSP 限制';
          }, { once: true });
          cleanups.push(() => script.remove());
          parent.appendChild(script);
          // An appended element is not evidence of execution; only page-boot is.
        } catch (error) {
          injectionError = asError(error).message;
        }
        return true;
      };
      if (append()) return;
      rootObserver = new MutationObserver(() => {
        if (append()) rootObserver?.disconnect();
      });
      rootObserver.observe(document, { childList: true, subtree: true });
    };

    if (typeof GM_addElement === 'function') {
      // Some managers return an element, others a Promise. Neither is a boot ACK.
      fallbackTimer = setTimeout(domFallback, 1200);
      try {
        const result = GM_addElement('script', { textContent: bundle });
        if (result && 'then' in result && typeof result.then === 'function') {
          Promise.resolve(result).catch((error) => {
            injectionError = asError(error).message;
            domFallback();
          });
        }
      } catch (error) {
        injectionError = asError(error).message;
        domFallback();
      }
    } else {
      domFallback();
    }
  });
}

async function start() {
  if (typeof GM_xmlhttpRequest !== 'function') {
    throw new Error('缺少 GM_xmlhttpRequest 特权请求 API；请通过支持此权限的油猴脚本管理器安装，不能当普通网页脚本运行。');
  }
  installProviderMenu();
  if (sharesPagePrototypes()) {
    installDirectTransport(networkHandlers);
    const result = await bootCapture();
    if (result?.ok !== true) throw new Error(result?.error || '捕获端未确认启动');
  } else {
    installServer(networkHandlers);
    // Replaced with a separately built, header-free page IIFE by build.mjs.
    await injectPage(__PRETRANS_PAGE_BUNDLE__);
  }
  window[SANDBOX_GUARD] = 'ready';
  console.info('[pretrans] 单脚本 v' + VERSION + ' 已确认启动');
}

if (!window[SANDBOX_GUARD]) {
  window[SANDBOX_GUARD] = 'starting';
  start().catch((error: unknown) => {
    window[SANDBOX_GUARD] = 'failed';
    showError(error);
  });
}
