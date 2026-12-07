import {
  log, readRanges, addedRange, registerMediaSourceUrl,
  registerMediaSourceObject, getVideoSourceId,
} from './util.ts';
import { dbg, dbgWarn } from './debug.ts';
import type { AudioChunk, Range } from './types.ts';

export { getVideoSourceId };
export type { AudioChunk } from './types.ts';

export type TrackKind = 'audio' | 'video' | 'unknown';
export interface TrackInfo { trackId: string; mime: string; kind: TrackKind }
export interface SourceInfo {
  sourceId: string;
  readyState: MediaSource['readyState'];
  hasAudio: boolean;
  tracks: TrackInfo[];
}
export type ChunkListener = (chunk: AudioChunk) => void;
export type SourceListener = (info: SourceInfo) => void;
export interface CaptureController {
  getInit: typeof getInit;
  getSourceInfo: typeof getSourceInfo;
  getVideoSourceId: typeof getVideoSourceId;
  subscribe: typeof subscribe;
}

type Bytes = Uint8Array<ArrayBuffer>;
// These browser extensions are deliberately local: no ambient DOM augmentation.
interface CaptureMediaSource extends EventTarget {
  readonly readyState: MediaSource['readyState'];
  readonly handle?: object;
  addSourceBuffer(mime: string): SourceBuffer;
  removeSourceBuffer(sourceBuffer: SourceBuffer): void;
}
interface MediaSourceConstructor {
  new (): CaptureMediaSource;
  prototype: CaptureMediaSource;
}
interface CaptureWindow {
  MediaSource?: MediaSourceConstructor;
  ManagedMediaSource?: MediaSourceConstructor;
  SourceBuffer?: typeof SourceBuffer;
}
interface SourceState {
  sourceId: string;
  readyState: MediaSource['readyState'];
  tracks: Map<string, TrackState>;
}
interface TrackState {
  source: SourceState;
  trackId: string;
  mime: string;
  init: Bytes | null;
  initPrefix: Bytes | null;
  pending: PendingAppend[];
}
interface Mp4Inspection {
  initChanged: boolean;
  init: Bytes | null;
  initPrefix: Bytes | null;
  bytes: Bytes | null;
  incompleteMedia: boolean;
}
interface PendingAppend {
  parsed: Mp4Inspection | null;
  init: Bytes | null;
  mime: string;
  bytes: Bytes | null;
  before: Range[] | null;
  after: Range[] | null;
  failed: boolean;
}
function pendingAppend(): PendingAppend {
  return { parsed: null, init: null, mime: '', bytes: null, before: null, after: null, failed: false };
}

const sourceObjects = new WeakMap<CaptureMediaSource, SourceState>();
const sources = new Map<string, SourceState>();
const buffers = new WeakMap<SourceBuffer, TrackState>();
const chunkListeners = new Set<ChunkListener>();
const sourceListeners = new Set<SourceListener>();
let nextSource = 0;
let nextTrack = 0;
let installed = false;

function kindOf(mime: string): TrackKind {
  return /^audio\//i.test(mime) ? 'audio' : /^video\//i.test(mime) ? 'video' : 'unknown';
}

export function getSourceInfo(sourceId: string): SourceInfo | null {
  const source = sources.get(sourceId);
  if (!source) return null;
  const tracks = [...source.tracks.values()].map(({ trackId, mime }) => ({ trackId, mime, kind: kindOf(mime) }));
  return { sourceId, readyState: source.readyState, hasAudio: tracks.some((track) => track.kind === 'audio'), tracks };
}

/** Prefer (sourceId, trackId). Legacy getInit(mime) is safe only if unambiguous. */
export function getInit(mime: string): Bytes | null;
export function getInit(sourceId: string, trackId: string): Bytes | null;
export function getInit(sourceId: string, trackId?: string): Bytes | null {
  if (trackId !== undefined) return sources.get(sourceId)?.tracks.get(trackId)?.init || null;
  const matches = [...sources.values()].flatMap((source) => [...source.tracks.values()])
    .filter((track) => track.mime === sourceId && track.init);
  return matches.length === 1 ? matches[0].init : null;
}

export function subscribe(onSourceInfo?: SourceListener | null): () => boolean | void {
  if (typeof onSourceInfo !== 'function') return () => {};
  sourceListeners.add(onSourceInfo);
  return () => sourceListeners.delete(onSourceInfo);
}

function notify(source: SourceState): void {
  const info = getSourceInfo(source.sourceId);
  if (!info) return;
  for (const callback of sourceListeners) {
    try { callback(info); } catch (e) { dbgWarn('source listener failed', String(e)); }
  }
}

function ensureSource(mediaSource: CaptureMediaSource): SourceState {
  const existing = sourceObjects.get(mediaSource);
  if (existing) return existing;
  const source: SourceState = { sourceId: 'source-' + (++nextSource), readyState: mediaSource.readyState, tracks: new Map() };
  sourceObjects.set(mediaSource, source);
  sources.set(source.sourceId, source);
  registerMediaSourceObject(mediaSource, source.sourceId);
  // MediaSourceHandle can be assigned to srcObject on supporting browsers.
  // Worker-created MediaSources are not visible to hooks in this window.
  try { if (mediaSource.handle) registerMediaSourceObject(mediaSource.handle, source.sourceId); } catch (e) {}
  for (const event of ['sourceopen', 'sourceended', 'sourceclose']) {
    mediaSource.addEventListener(event, () => {
      source.readyState = mediaSource.readyState;
      if (event === 'sourceclose') {
        // Detachment destroys this source's buffers, not other MediaSources.
        for (const track of source.tracks.values()) {
          track.pending.length = 0;
          track.init = track.initPrefix = null;
        }
        source.tracks.clear();
      }
      notify(source);
    });
  }
  notify(source);
  return source;
}

function join(parts: readonly Bytes[]): Bytes {
  const result = new Uint8Array(parts.reduce((size, part) => size + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) { result.set(part, offset); offset += part.byteLength; }
  return result;
}

/** Parse complete top-level ISO BMFF boxes, not just the first fourcc.
 * styp is a media segment header, never an initialization segment by itself.
 * Partial/unknown formats are skipped rather than assigned invented timing.
 */
function inspectMp4(bytes: Bytes, track: TrackState): Mp4Inspection | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const boxes: { tag: string; bytes: Bytes }[] = [];
  for (let offset = 0; offset < bytes.byteLength;) {
    if (offset + 8 > bytes.byteLength) return null;
    let size = view.getUint32(offset);
    const tag = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    let header = 8;
    if (size === 1) {
      if (offset + 16 > bytes.byteLength) return null;
      size = view.getUint32(offset + 8) * 4294967296 + view.getUint32(offset + 12);
      header = 16;
    } else if (size === 0) size = bytes.byteLength - offset;
    if (!Number.isSafeInteger(size) || size < header || offset + size > bytes.byteLength) return null;
    boxes.push({ tag, bytes: bytes.subarray(offset, offset + size) });
    offset += size;
  }
  if (!boxes.length) return null;
  const ftyp = boxes.filter((box) => box.tag === 'ftyp').map((box) => box.bytes);
  const moov = boxes.filter((box) => box.tag === 'moov').map((box) => box.bytes);
  const hasMedia = boxes.some((box) => box.tag === 'mdat');
  const hasMoof = boxes.some((box) => box.tag === 'moof');
  const initChanged = ftyp.length > 0 || moov.length > 0;
  const prefix = ftyp.length ? join(ftyp) : track.initPrefix;
  const init = moov.length ? join([...(prefix ? [prefix] : []), ...moov]) : ftyp.length ? null : track.init;
  return {
    initChanged, init, initPrefix: moov.length ? null : prefix,
    // Keep segment headers/metadata with media, but don't duplicate ftyp/moov
    // when an append contains both initialization and media boxes.
    bytes: hasMedia && (hasMoof || moov.length > 0)
      ? join(boxes.filter((box) => box.tag !== 'ftyp' && box.tag !== 'moov').map((box) => box.bytes)) : null,
    incompleteMedia: hasMoof !== hasMedia,
  };
}

function finishAppend(track: TrackState): void {
  const pending = track.pending.shift(); // release EVERY completed operation before callbacks
  if (!pending?.parsed || pending.failed) return;
  if (!pending.bytes) {
    if (pending.parsed.incompleteMedia) dbgWarn('跳过跨 append 的不完整媒体段', track.source.sourceId, track.trackId);
    return;
  }
  if (!pending.init) {
    dbgWarn('媒体段缺少该 source/track 的完整 init，跳过', track.source.sourceId, track.trackId);
    return;
  }
  const range = pending.before && pending.after && addedRange(pending.before, pending.after);
  if (!range) {
    dbgWarn('append 时间差为空或不连续，无法精确定位，跳过', track.source.sourceId, track.trackId);
    return;
  }
  const chunk: AudioChunk = {
    sourceId: track.source.sourceId, trackId: track.trackId,
    init: pending.init, mime: pending.mime, bytes: pending.bytes, t0: range[0], t1: range[1],
  };
  dbg('chunk', chunk.sourceId, chunk.trackId, chunk.mime.replace(/;.*/, ''),
    range[0].toFixed(2) + '→' + range[1].toFixed(2), (chunk.bytes.byteLength / 1024).toFixed(0) + 'KB');
  for (const callback of chunkListeners) {
    try { callback(chunk); } catch (e) { dbgWarn('chunk listener failed', String(e)); }
  }
}

const controller: CaptureController = { getInit, getSourceInfo, getVideoSourceId, subscribe };

/** onSourceInfo is metadata notification, NOT a global episode/reset callback. */
export function installCapture(onChunk?: ChunkListener | null, onSourceInfo?: SourceListener | null): CaptureController {
  if (typeof onChunk === 'function') chunkListeners.add(onChunk);
  subscribe(onSourceInfo);
  if (installed) return controller;
  const captureWindow = window as unknown as CaptureWindow;
  const constructors = [captureWindow.MediaSource, captureWindow.ManagedMediaSource]
    .filter((constructor): constructor is MediaSourceConstructor => !!constructor);
  const SB = captureWindow.SourceBuffer;
  if (!constructors.length || !SB) {
    dbgWarn('当前页面不是 MSE 播放器，无法截获');
    return controller;
  }
  installed = true;

  try {
    const original = URL.createObjectURL;
    URL.createObjectURL = function (this: typeof URL, object: Blob | MediaSource): string {
      const url = original.apply(this, arguments as unknown as Parameters<typeof original>);
      if (object && constructors.some((MS) => object instanceof MS)) {
        // instanceof above verifies the local MSE structure without ambient types.
        const source = ensureSource(object as unknown as CaptureMediaSource);
        registerMediaSourceUrl(url, source.sourceId);
        notify(source); // metadata and URL association now both exist
      }
      return url;
    };
    // Do not drop mappings on revokeObjectURL: an attached video may continue
    // using the revoked URL for the entire playback session.
  } catch (e) { log('MediaSource URL hook 挂载失败', e); }

  for (const prototype of new Set(constructors.map((MS) => MS.prototype))) {
    // An inherited method is already hooked on the MediaSource prototype.
    if (!Object.prototype.hasOwnProperty.call(prototype, 'addSourceBuffer')) continue;
    const originalAdd = prototype.addSourceBuffer;
    prototype.addSourceBuffer = function (this: CaptureMediaSource, mime: string): SourceBuffer {
      const sourceBuffer = originalAdd.apply(this, arguments as unknown as Parameters<typeof originalAdd>);
      const source = ensureSource(this);
      const track: TrackState = {
        source, trackId: 'track-' + (++nextTrack), mime: String(mime),
        init: null, initPrefix: null, pending: [],
      };
      buffers.set(sourceBuffer, track);
      source.tracks.set(track.trackId, track);
      // Snapshot at update, before page listeners can start the next append.
      // updateend can already be queued when updating becomes false.
      sourceBuffer.addEventListener('update', () => {
        const pending = track.pending[0];
        if (pending?.parsed && !pending.failed) {
          try { pending.after = readRanges(sourceBuffer); } catch (e) { pending.after = null; }
          // A successful update has accepted this initialization. Commit before
          // page update listeners can append media using the new track init.
          if (pending.parsed.initChanged) {
            track.init = pending.parsed.init;
            track.initPrefix = pending.parsed.initPrefix;
          }
        }
      }, true);
      sourceBuffer.addEventListener('updateend', () => finishAppend(track), true);
      for (const event of ['error', 'abort']) {
        sourceBuffer.addEventListener(event, () => {
          const pending = track.pending[0];
          if (pending) {
            // Retain a byte-free operation slot until its queued updateend;
            // otherwise it could accidentally complete a newer append.
            pending.failed = true;
            pending.parsed = pending.bytes = pending.init = pending.before = pending.after = null;
          }
        }, true);
      }
      source.readyState = this.readyState;
      notify(source);
      return sourceBuffer;
    };
    const originalRemove = prototype.removeSourceBuffer;
    if (originalRemove) prototype.removeSourceBuffer = function (this: CaptureMediaSource, sourceBuffer: SourceBuffer): void {
      const result = originalRemove.apply(this, arguments as unknown as Parameters<typeof originalRemove>);
      const track = buffers.get(sourceBuffer);
      if (track) {
        track.pending.length = 0;
        track.init = null;
        track.initPrefix = null;
        track.source.tracks.delete(track.trackId);
        buffers.delete(sourceBuffer);
        notify(track.source);
      }
      return result;
    };
  }

  const originalAppend = SB.prototype.appendBuffer;
  SB.prototype.appendBuffer = function (this: SourceBuffer, data: Parameters<typeof originalAppend>[0]): void {
    const track = buffers.get(this);
    const pending = track ? pendingAppend() : null;
    if (track && pending) {
      // Every native operation gets a slot, including unsupported formats.
      // A rejected append rolls back only its own slot, never an earlier one.
      track.pending.push(pending);
      // 独立音轨已存在时，不复制/解析整条视频数据；仍保留无字节操作槽以配对updateend。
      const wanted = kindOf(track.mime) === 'audio' ||
        ![...track.source.tracks.values()].some((t) => kindOf(t.mime) === 'audio');
      if (!this.updating && wanted) {
        try {
          const input = data instanceof ArrayBuffer ? new Uint8Array(data)
            : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;
          const parsed = input && inspectMp4(input.slice(), track);
          if (parsed) {
            Object.assign(pending, { parsed, init: parsed.init, mime: track.mime, bytes: parsed.bytes, before: readRanges(this) });
          } else {
            dbgWarn('无法确认完整 ISO BMFF append，跳过', track.source.sourceId, track.trackId);
          }
        } catch (e) { dbgWarn('读取 append 失败，跳过', String(e)); }
      }
    }
    try {
      return originalAppend.apply(this, arguments as unknown as Parameters<typeof originalAppend>);
    } catch (e) {
      if (track && pending) {
        const index = track.pending.indexOf(pending);
        if (index >= 0) track.pending.splice(index, 1);
      }
      throw e;
    }
  };

  const originalRemove = SB.prototype.remove;
  if (originalRemove) SB.prototype.remove = function (this: SourceBuffer): void {
    const track = buffers.get(this);
    const pending = pendingAppend();
    if (track) track.pending.push(pending); // remove also emits update/updateend
    try { return originalRemove.apply(this, arguments as unknown as Parameters<typeof originalRemove>); }
    catch (e) {
      if (track) {
        const index = track.pending.indexOf(pending);
        if (index >= 0) track.pending.splice(index, 1);
      }
      throw e;
    }
  };

  const originalChangeType = SB.prototype.changeType;
  if (originalChangeType) SB.prototype.changeType = function (this: SourceBuffer, mime: string): void {
    const result = originalChangeType.apply(this, arguments as unknown as Parameters<typeof originalChangeType>);
    const track = buffers.get(this);
    if (track) {
      track.mime = String(mime);
      track.init = null;
      track.initPrefix = null;
      notify(track.source);
    }
    return result;
  };
  dbg('capture installed: SourceBuffer → MediaSource → video');
  return controller;
}
