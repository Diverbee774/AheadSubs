import type { Range } from './types.ts';

const htmlEscapes: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
export const esc = (s: unknown): string =>
  String(s).replace(/[&<>"]/g, (c) => htmlEscapes[c]);

export const clamp = (v: number, a: number, b: number): number => Math.min(b, Math.max(a, v));

export function log(...args: unknown[]): void {
  try { console.log('%c[pretrans]', 'color:#38bdf8;font-weight:bold', ...args); } catch (e) {}
}

export function waitForBody(cb: () => void): void {
  const t = setInterval(() => {
    if (document.body) { clearInterval(t); cb(); }
  }, 200);
}

interface VideoInteraction { video: HTMLVideoElement; time: number }
interface WebkitFullscreenDocument { readonly webkitFullscreenElement?: Element | null }

let sticky: HTMLVideoElement | null = null;
let selectionEventsInstalled = false;
let lastInteraction: VideoInteraction | null = null;
const sourceUrls = new Map<string, string>();
const sourceObjects = new WeakMap<object, string>();

/** URL only identifies a source. Registering a newer URL never selects a video. */
export function registerMediaSourceUrl(url: string, sourceId: string): void {
  if (url && sourceId) sourceUrls.set(String(url), sourceId);
}

export function registerMediaSourceObject(object: unknown, sourceId: string): void {
  if (object && (typeof object === 'object' || typeof object === 'function') && sourceId) {
    sourceObjects.set(object, sourceId);
  }
}

export function getVideoSourceId(video: HTMLVideoElement | null | undefined): string | null {
  if (!video) return null;
  try {
    if (video.srcObject) return sourceObjects.get(video.srcObject) || null;
    // An explicit new src supersedes stale currentSrc during a resource switch.
    // If it is not registered, return null instead of falling back to the old source.
    const url = video.src || video.currentSrc;
    return sourceUrls.get(url) || null;
  } catch (e) { return null; }
}

// Compatibility aliases; neither function affects the selected video.
export function addPtUrl(url: string, sourceId: string): void { registerMediaSourceUrl(url, sourceId); }
export function clearPtUrls(): void { sourceUrls.clear(); }
export function resetSticky(): void { sticky = null; lastInteraction = null; }

function isVideoElement(target: EventTarget | null | undefined): target is HTMLVideoElement {
  return !!target && 'nodeType' in target && target.nodeType === 1 &&
    'tagName' in target && target.tagName === 'VIDEO';
}

function validVideo(video: HTMLVideoElement | null | undefined): video is HTMLVideoElement {
  return !!video && video.isConnected !== false &&
    !!(video.srcObject || video.currentSrc || video.src || video.readyState > 0);
}

/** Explicit UI/user correction takes precedence over automatic selection. */
export function selectVideo(video: HTMLVideoElement | null | undefined): HTMLVideoElement | null {
  if (!validVideo(video) || video.tagName !== 'VIDEO') return null;
  sticky = video;
  lastInteraction = { video, time: Date.now() };
  return video;
}

function visibleArea(video: HTMLVideoElement): number {
  try {
    const style = window.getComputedStyle(video);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return 0;
    const r = video.getBoundingClientRect();
    const width = Math.max(0, Math.min(r.right, window.innerWidth) - Math.max(0, r.left));
    const height = Math.max(0, Math.min(r.bottom, window.innerHeight) - Math.max(0, r.top));
    return width * height;
  } catch (e) { return 0; }
}

function videoAtTarget(target: EventTarget | null): HTMLVideoElement | null {
  if (!target || !('nodeType' in target) || target.nodeType !== 1) return null;
  // A DOM event target with nodeType 1 is an Element (also across realms).
  const element = target as Element;
  if (isVideoElement(element)) return element;
  // Player controls usually live beside the video, not inside it. Stop before
  // body so clicking unrelated page UI cannot select the page's only video.
  for (let node: Element | null = element; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
    const videos = node.querySelectorAll('video');
    if (videos.length === 1) return videos[0];
    if (videos.length > 1) return null;
  }
  return null;
}

function installSelectionEvents(): void {
  if (selectionEventsInstalled || typeof document === 'undefined') return;
  selectionEventsInstalled = true;
  const interact = (event: Event): void => {
    if (!event.isTrusted) return;
    const video = videoAtTarget(event.target);
    if (validVideo(video)) {
      sticky = video;
      lastInteraction = { video, time: Date.now() };
    }
  };
  document.addEventListener('pointerdown', interact, true);
  document.addEventListener('keydown', interact, true);
  document.addEventListener('play', (event) => {
    const video = event.target;
    if (!isVideoElement(video) || !validVideo(video)) return;
    // Autoplay (including ads) must not steal sticky selection. A play after
    // a user interaction, or during transient user activation, may select it.
    const recent = lastInteraction && lastInteraction.video === video && Date.now() - lastInteraction.time < 2000;
    if (event.isTrusted && (recent || (typeof navigator !== 'undefined' && navigator.userActivation?.isActive))) sticky = video;
  }, true);
  const fullscreen = (): void => {
    const root = document.fullscreenElement || (document as unknown as WebkitFullscreenDocument).webkitFullscreenElement;
    if (!root) return;
    const videos = isVideoElement(root) ? [root] : [...root.querySelectorAll('video')];
    const candidates = videos.filter(validVideo).sort((a, b) => visibleArea(b) - visibleArea(a));
    if (candidates.length) sticky = candidates[0];
  };
  document.addEventListener('fullscreenchange', fullscreen, true);
  document.addEventListener('webkitfullscreenchange', fullscreen, true);
}

export function pickVideo(): HTMLVideoElement | null {
  installSelectionEvents();
  const videos = [...document.querySelectorAll('video')].filter(validVideo);
  if (sticky && videos.includes(sticky)) return sticky; // paused remains sticky
  sticky = null;
  const visible = videos.map((video) => ({ video, area: visibleArea(video) }))
    .filter(({ area }) => area > 0).sort((a, b) => b.area - a.area);
  if (visible.length) sticky = visible[0].video;
  return sticky;
}

export function readRanges(sourceBuffer: SourceBuffer): Range[] {
  // HTMLMediaElement.buffered is the intersection of its active tracks, not a
  // union. Only this SourceBuffer's ranges can describe this append's change.
  const ranges = sourceBuffer && sourceBuffer.buffered;
  const out: Range[] = [];
  if (!ranges) return out;
  for (let i = 0; i < ranges.length; i++) out.push([ranges.start(i), ranges.end(i)]);
  return out;
}

/** after \\ before: supports forward extension, backfill and filling holes.
 * More than one added interval cannot be represented by one chunk timestamp;
 * do not invent a bounding interval or silently choose the longest piece.
 */
export function addedRange(before: Range[], after: Range[]): Range | null {
  const epsilon = 0.001;
  if (![...before, ...after].every(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && e >= s)) return null;
  const previous = [...before].sort((a, b) => a[0] - b[0]);
  const added: Range[] = [];
  for (const [start, end] of after) {
    let cursor = start;
    for (const [oldStart, oldEnd] of previous) {
      if (oldEnd <= cursor || oldStart >= end) continue;
      if (oldStart > cursor + epsilon) added.push([cursor, Math.min(oldStart, end)]);
      cursor = Math.max(cursor, oldEnd);
      if (cursor >= end) break;
    }
    if (end > cursor + epsilon) added.push([cursor, end]);
  }
  return added.length === 1 ? added[0] : null;
}
