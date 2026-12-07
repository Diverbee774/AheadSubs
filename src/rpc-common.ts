import { CHANNEL, VERSION } from './version.ts';
export { CHANNEL };
export const BRIDGE_VERSION = VERSION;

/** 扩展沙箱的 MessageEvent.source 可能为 null，也可能是页面的 WindowProxy。
 * 不能只比较 sandbox window 身份；保留同源检查及请求ID匹配。
 * 同页桥对页面脚本可见，不是认证/保密边界。
 */
export function isLocalMessage(event: MessageEvent<unknown>): boolean {
  const origin = window.location.origin;
  if (event.origin !== origin) return false;
  if (event.source == null || event.source === window) return true;
  try {
    if (typeof unsafeWindow !== 'undefined' && event.source === unsafeWindow) return true;
  } catch {}
  return false;
}
