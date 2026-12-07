import { bootCapture } from './capture-main.ts';
import { CHANNEL } from './rpc-common.ts';

import { VERSION } from './version.ts';
import { asError } from './types.ts';

function reportError(error: unknown): void {
  const message = asError(error).message;
  console.error('[pretrans] 页面捕获端启动失败：' + message);
  const render = () => {
    if (!document.body || !document.querySelector('video')) return false;
    let panel = document.getElementById('__pretrans_single_error');
    if (!panel) {
      panel = document.createElement('div');
      panel.id = '__pretrans_single_error';
      panel.setAttribute('role', 'alert');
      panel.style.cssText = 'position:fixed!important;left:10px!important;right:10px!important;bottom:16px!important;z-index:2147483647!important;padding:14px!important;border:2px solid #fb7185!important;border-radius:10px!important;background:#30151d!important;color:#fff!important;font:14px/1.6 sans-serif!important;white-space:pre-wrap!important;overflow-wrap:anywhere!important;max-height:55vh!important;overflow:auto!important;';
      document.body.appendChild(panel);
    }
    panel.textContent = '预翻译字幕 TS ' + VERSION + '：启动失败\n' + message + '\n请停用旧①捕获端和②网络端，仅启用单脚本版，然后刷新网页。';
    return true;
  };
  if (!render()) {
    const observer = new MutationObserver(() => {
      if (render()) observer.disconnect();
    });
    observer.observe(document, { childList: true, subtree: true });
  }
  window.postMessage({ ch: CHANNEL, dir: 'page-error', bridgeVersion: VERSION, error: message }, '*');
}

// This entry never listens for page-boot: an ACK cannot trigger another boot/ACK.
(async () => {
  try {
    const result = await bootCapture();
    if (result?.ok !== true) throw new Error(result?.error || '页面捕获端未确认启动');
    window.postMessage({ ch: CHANNEL, dir: 'page-boot', bridgeVersion: VERSION }, '*');
  } catch (error) {
    reportError(error);
  }
})();
