import type { AppConfig } from './types.ts';
export interface GMResponse { status: number; responseText: string; finalUrl?: string }
export interface GMRequestOptions {
  method?: string; url: string; headers?: Record<string, string>; data?: FormData | string;
  timeout?: number; anonymous?: boolean; redirect?: 'error' | 'follow' | 'manual';
  onload?: (response: GMResponse) => void; onerror?: () => void;
  ontimeout?: () => void; onabort?: () => void; onredirect?: () => void;
}
declare global {
  const GM_xmlhttpRequest: ((options: GMRequestOptions) => { abort(): void }) | undefined;
  const GM_getValue: ((key: string, fallback?: unknown) => unknown | Promise<unknown>) | undefined;
  const GM_setValue: ((key: string, value: unknown) => void | Promise<void>) | undefined;
  const GM_registerMenuCommand: ((title: string, callback: () => void) => unknown) | undefined;
  const GM_addElement: ((tag: string, attributes: Record<string, string>) => Element | null | Promise<Element | null>) | undefined;
  const unsafeWindow: Window & typeof globalThis;
  const __PRETRANS_PAGE_BUNDLE__: string;
  interface Window {
    __pretransBooted?: boolean; __pretransVersion?: string; __pretransInitialized?: boolean;
    __pretransSingleSandboxTS?: string;
    __pt?: unknown; __ptb?: unknown; __ptmt?: unknown;
    __ptJobs?: { t0: number; t1: number; ms: number; n: number }[];
    __ptCfg?: AppConfig;
    ManagedMediaSource?: typeof MediaSource;
  }
}
export {};
