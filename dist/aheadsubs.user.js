// ==UserScript==
// @name         AheadSubs · AI 字幕（Beta）
// @namespace    https://github.com/Diverbee774/AheadSubs
// @version      2.0.0-beta.4
// @description  提前识别和翻译网页视频音频，支持自建与云端 OpenAI 兼容服务
// @author       Diverbee774
// @license      MIT
// @homepageURL  https://github.com/Diverbee774/AheadSubs
// @supportURL   https://github.com/Diverbee774/AheadSubs/issues
// @downloadURL  https://raw.githubusercontent.com/Diverbee774/AheadSubs/main/dist/aheadsubs.user.js
// @updateURL    https://raw.githubusercontent.com/Diverbee774/AheadSubs/main/dist/aheadsubs.meta.js
// @match        *://*/*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @grant        GM_addElement
// @sandbox      JavaScript
// @connect      *
// ==/UserScript==

"use strict";
(() => {
  // src/types.ts
  function asError(value) {
    return value instanceof Error ? value : new Error(typeof value === "string" ? value : "未知错误");
  }
  function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }

  // src/config.ts
  var KEY = "pretrans.cfg.v3";
  var TUNE_KEY = "pretrans.tune";
  var DEFAULTS = {
    server: "http://127.0.0.1:8000",
    asrModel: "deepdml/faster-whisper-large-v3-turbo-ct2",
    llmModel: "qwen2.5:1.5b",
    mtEngine: "ollama",
    deeplxUrl: "http://127.0.0.1:1188",
    lang: "auto",
    target: "中文",
    translate: false,
    offset: 0,
    mode: "both",
    bucketSec: 24,
    overlapSec: 2,
    asrLeadHighSec: 96,
    asrLeadLowSec: 48,
    asrConcurrency: 1,
    mtConcurrency: 1,
    maxBuckets: 40,
    maxLineChars: 38,
    maxLineSec: 5.5,
    fontSize: 26,
    subtitleBottomVh: 9,
    subtitleBackgroundOpacity: 0.48
  };
  var TUNE_KEYS = ["bucketSec"];
  var PERSIST = ["server", "lang", "target", "translate", "fontSize", "mtEngine", "deeplxUrl", "offset", "mode", "subtitleBottomVh", "subtitleBackgroundOpacity"];
  function stored(key) {
    try {
      const x = JSON.parse(localStorage.getItem(key) || "{}");
      return isRecord(x) ? x : {};
    } catch {
      return {};
    }
  }
  var validUrl = (x) => {
    try {
      const u = new URL(x);
      return ["http:", "https:"].includes(u.protocol) && !u.username && !u.password;
    } catch {
      return false;
    }
  };
  function validated(raw, keys) {
    const out = {};
    for (const k of keys) {
      const v = raw[k];
      if ((k === "server" || k === "deeplxUrl") && typeof v === "string" && validUrl(v)) out[k] = v.replace(/\/+$/, "");
      else if (k === "bucketSec" && typeof v === "number" && [10, 15, 20, 24, 25, 30].includes(v)) out[k] = v;
      else if (k === "llmModel" && typeof v === "string" && v.trim() && v.length < 160) out[k] = v.trim();
      else if (k === "fontSize" && typeof v === "number" && Number.isFinite(v)) out[k] = Math.max(12, Math.min(64, v));
      else if (k === "offset" && typeof v === "number" && Number.isFinite(v)) out[k] = Math.max(-120, Math.min(120, v));
      else if (k === "subtitleBottomVh" && typeof v === "number" && Number.isFinite(v)) out[k] = Math.max(4, Math.min(40, v));
      else if (k === "subtitleBackgroundOpacity" && typeof v === "number" && Number.isFinite(v)) out[k] = Math.max(0, Math.min(0.8, v));
      else if (k === "translate" && typeof v === "boolean") out[k] = v;
      else if (k === "mode" && typeof v === "string" && ["both", "zh", "orig"].includes(v)) out[k] = v;
      else if (k === "mtEngine" && typeof v === "string" && ["ollama", "deeplx"].includes(v)) out[k] = v;
      else if (k === "lang" && typeof v === "string" && ["auto", "en", "ja", "ko", "zh"].includes(v)) out[k] = v;
      else if (k === "target" && typeof v === "string" && v.trim().length > 0 && v.length < 40) out[k] = v.trim();
    }
    return out;
  }
  function readTune() {
    return validated(stored(TUNE_KEY), TUNE_KEYS);
  }
  var CFG = Object.assign({}, DEFAULTS, validated(stored(KEY), PERSIST), readTune());
  var legacyTune = validated(stored(TUNE_KEY), ["llmModel"]);
  if (legacyTune.llmModel) CFG.llmModel = legacyTune.llmModel;
  function setTune(patch) {
    const next = Object.assign({}, readTune(), validated(patch, TUNE_KEYS));
    try {
      localStorage.setItem(TUNE_KEY, JSON.stringify(next));
    } catch {
    }
    Object.assign(CFG, next);
  }
  function clearTune() {
    try {
      localStorage.removeItem(TUNE_KEY);
    } catch {
    }
  }
  function saveCfg() {
    try {
      localStorage.setItem(KEY, JSON.stringify(validated(CFG, PERSIST)));
    } catch {
    }
  }
  function resetCfg() {
    try {
      localStorage.removeItem(KEY);
      localStorage.removeItem(TUNE_KEY);
    } catch {
    }
  }

  // src/util.ts
  var htmlEscapes = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
  var esc = (s) => String(s).replace(/[&<>"]/g, (c) => htmlEscapes[c]);
  var clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  function log(...args) {
    try {
      console.log("%c[pretrans]", "color:#38bdf8;font-weight:bold", ...args);
    } catch (e) {
    }
  }
  var sticky = null;
  var selectionEventsInstalled = false;
  var lastInteraction = null;
  var sourceUrls = /* @__PURE__ */ new Map();
  var sourceObjects = /* @__PURE__ */ new WeakMap();
  function registerMediaSourceUrl(url, sourceId) {
    if (url && sourceId) sourceUrls.set(String(url), sourceId);
  }
  function registerMediaSourceObject(object, sourceId) {
    if (object && (typeof object === "object" || typeof object === "function") && sourceId) {
      sourceObjects.set(object, sourceId);
    }
  }
  function getVideoSourceId(video) {
    if (!video) return null;
    try {
      if (video.srcObject) return sourceObjects.get(video.srcObject) || null;
      const url = video.src || video.currentSrc;
      return sourceUrls.get(url) || null;
    } catch (e) {
      return null;
    }
  }
  function isVideoElement(target) {
    return !!target && "nodeType" in target && target.nodeType === 1 && "tagName" in target && target.tagName === "VIDEO";
  }
  function validVideo(video) {
    return !!video && video.isConnected !== false && !!(video.srcObject || video.currentSrc || video.src || video.readyState > 0);
  }
  function selectVideo(video) {
    if (!validVideo(video) || video.tagName !== "VIDEO") return null;
    sticky = video;
    lastInteraction = { video, time: Date.now() };
    return video;
  }
  function visibleArea(video) {
    try {
      const style = window.getComputedStyle(video);
      if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return 0;
      const r = video.getBoundingClientRect();
      const width = Math.max(0, Math.min(r.right, window.innerWidth) - Math.max(0, r.left));
      const height = Math.max(0, Math.min(r.bottom, window.innerHeight) - Math.max(0, r.top));
      return width * height;
    } catch (e) {
      return 0;
    }
  }
  function videoAtTarget(target) {
    if (!target || !("nodeType" in target) || target.nodeType !== 1) return null;
    const element = target;
    if (isVideoElement(element)) return element;
    for (let node = element; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
      const videos = node.querySelectorAll("video");
      if (videos.length === 1) return videos[0];
      if (videos.length > 1) return null;
    }
    return null;
  }
  function installSelectionEvents() {
    if (selectionEventsInstalled || typeof document === "undefined") return;
    selectionEventsInstalled = true;
    const interact = (event) => {
      if (!event.isTrusted) return;
      const video = videoAtTarget(event.target);
      if (validVideo(video)) {
        sticky = video;
        lastInteraction = { video, time: Date.now() };
      }
    };
    document.addEventListener("pointerdown", interact, true);
    document.addEventListener("keydown", interact, true);
    document.addEventListener("play", (event) => {
      const video = event.target;
      if (!isVideoElement(video) || !validVideo(video)) return;
      const recent = lastInteraction && lastInteraction.video === video && Date.now() - lastInteraction.time < 2e3;
      if (event.isTrusted && (recent || typeof navigator !== "undefined" && navigator.userActivation?.isActive)) sticky = video;
    }, true);
    const fullscreen = () => {
      const root = document.fullscreenElement || document.webkitFullscreenElement;
      if (!root) return;
      const videos = isVideoElement(root) ? [root] : [...root.querySelectorAll("video")];
      const candidates = videos.filter(validVideo).sort((a, b) => visibleArea(b) - visibleArea(a));
      if (candidates.length) sticky = candidates[0];
    };
    document.addEventListener("fullscreenchange", fullscreen, true);
    document.addEventListener("webkitfullscreenchange", fullscreen, true);
  }
  function pickVideo() {
    installSelectionEvents();
    const videos = [...document.querySelectorAll("video")].filter(validVideo);
    if (sticky && videos.includes(sticky)) return sticky;
    sticky = null;
    const visible = videos.map((video) => ({ video, area: visibleArea(video) })).filter(({ area }) => area > 0).sort((a, b) => b.area - a.area);
    if (visible.length) sticky = visible[0].video;
    return sticky;
  }
  function readRanges(sourceBuffer) {
    const ranges = sourceBuffer && sourceBuffer.buffered;
    const out = [];
    if (!ranges) return out;
    for (let i = 0; i < ranges.length; i++) out.push([ranges.start(i), ranges.end(i)]);
    return out;
  }
  function addedRange(before, after) {
    const epsilon = 1e-3;
    if (![...before, ...after].every(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && e >= s)) return null;
    const previous = [...before].sort((a, b) => a[0] - b[0]);
    const added = [];
    for (const [start2, end] of after) {
      let cursor = start2;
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

  // src/debug.ts
  var KEY2 = "pretrans.debug";
  var on = false;
  try {
    on = localStorage.getItem(KEY2) === "1";
  } catch (e) {
  }
  function isDebug() {
    return on;
  }
  function setDebug(v) {
    on = !!v;
    try {
      localStorage.setItem(KEY2, on ? "1" : "0");
    } catch (e) {
    }
    if (on) console.log("%c[pretrans] 调试已开启", "color:#22c55e;font-weight:bold");
    else console.log("%c[pretrans] 调试已关闭", "color:#94a3b8");
  }
  var TAG = "color:#38bdf8;font-weight:bold";
  var RING = [];
  function debugLines() {
    return RING;
  }
  function pushRing(kind, args) {
    if (kind === "i" && args[0] === "chunk") return;
    const msg = args.map((a) => {
      if (typeof a === "string") return a;
      if (a instanceof Error) return a.message;
      try {
        return JSON.stringify(a);
      } catch {
        return String(a);
      }
    }).join(" ");
    const last = RING[RING.length - 1];
    if (last && last.kind === kind && last.msg === msg && Date.now() - last.t < 2e3) return;
    RING.push({ t: Date.now(), kind, msg });
    if (RING.length > 60) RING.shift();
  }
  function dbg(...args) {
    pushRing("i", args);
    if (!on) return;
    try {
      console.log("%c[pretrans]", TAG, ...args);
    } catch (e) {
    }
  }
  function dbgWarn(...args) {
    pushRing("w", args);
    if (!on) return;
    try {
      console.warn("%c[pretrans]", TAG, ...args);
    } catch (e) {
    }
  }

  // src/capture.ts
  function pendingAppend() {
    return { parsed: null, init: null, mime: "", bytes: null, before: null, after: null, failed: false };
  }
  var sourceObjects2 = /* @__PURE__ */ new WeakMap();
  var sources = /* @__PURE__ */ new Map();
  var buffers = /* @__PURE__ */ new WeakMap();
  var chunkListeners = /* @__PURE__ */ new Set();
  var sourceListeners = /* @__PURE__ */ new Set();
  var nextSource = 0;
  var nextTrack = 0;
  var installed = false;
  function kindOf(mime) {
    return /^audio\//i.test(mime) ? "audio" : /^video\//i.test(mime) ? "video" : "unknown";
  }
  function getSourceInfo(sourceId) {
    const source = sources.get(sourceId);
    if (!source) return null;
    const tracks = [...source.tracks.values()].map(({ trackId, mime }) => ({ trackId, mime, kind: kindOf(mime) }));
    return { sourceId, readyState: source.readyState, hasAudio: tracks.some((track) => track.kind === "audio"), tracks };
  }
  function getInit(sourceId, trackId) {
    if (trackId !== void 0) return sources.get(sourceId)?.tracks.get(trackId)?.init || null;
    const matches = [...sources.values()].flatMap((source) => [...source.tracks.values()]).filter((track) => track.mime === sourceId && track.init);
    return matches.length === 1 ? matches[0].init : null;
  }
  function subscribe(onSourceInfo) {
    if (typeof onSourceInfo !== "function") return () => {
    };
    sourceListeners.add(onSourceInfo);
    return () => sourceListeners.delete(onSourceInfo);
  }
  function notify(source) {
    const info = getSourceInfo(source.sourceId);
    if (!info) return;
    for (const callback of sourceListeners) {
      try {
        callback(info);
      } catch (e) {
        dbgWarn("source listener failed", String(e));
      }
    }
  }
  function ensureSource(mediaSource) {
    const existing = sourceObjects2.get(mediaSource);
    if (existing) return existing;
    const source = { sourceId: "source-" + ++nextSource, readyState: mediaSource.readyState, tracks: /* @__PURE__ */ new Map() };
    sourceObjects2.set(mediaSource, source);
    sources.set(source.sourceId, source);
    registerMediaSourceObject(mediaSource, source.sourceId);
    try {
      if (mediaSource.handle) registerMediaSourceObject(mediaSource.handle, source.sourceId);
    } catch (e) {
    }
    for (const event of ["sourceopen", "sourceended", "sourceclose"]) {
      mediaSource.addEventListener(event, () => {
        source.readyState = mediaSource.readyState;
        if (event === "sourceclose") {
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
  function join(parts) {
    const result = new Uint8Array(parts.reduce((size, part) => size + part.byteLength, 0));
    let offset = 0;
    for (const part of parts) {
      result.set(part, offset);
      offset += part.byteLength;
    }
    return result;
  }
  function inspectMp4(bytes, track) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const boxes = [];
    for (let offset = 0; offset < bytes.byteLength; ) {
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
    const ftyp = boxes.filter((box) => box.tag === "ftyp").map((box) => box.bytes);
    const moov = boxes.filter((box) => box.tag === "moov").map((box) => box.bytes);
    const hasMedia = boxes.some((box) => box.tag === "mdat");
    const hasMoof = boxes.some((box) => box.tag === "moof");
    const initChanged = ftyp.length > 0 || moov.length > 0;
    const prefix = ftyp.length ? join(ftyp) : track.initPrefix;
    const init = moov.length ? join([...prefix ? [prefix] : [], ...moov]) : ftyp.length ? null : track.init;
    return {
      initChanged,
      init,
      initPrefix: moov.length ? null : prefix,
      // Keep segment headers/metadata with media, but don't duplicate ftyp/moov
      // when an append contains both initialization and media boxes.
      bytes: hasMedia && (hasMoof || moov.length > 0) ? join(boxes.filter((box) => box.tag !== "ftyp" && box.tag !== "moov").map((box) => box.bytes)) : null,
      incompleteMedia: hasMoof !== hasMedia
    };
  }
  function finishAppend(track) {
    const pending2 = track.pending.shift();
    if (!pending2?.parsed || pending2.failed) return;
    if (!pending2.bytes) {
      if (pending2.parsed.incompleteMedia) dbgWarn("跳过跨 append 的不完整媒体段", track.source.sourceId, track.trackId);
      return;
    }
    if (!pending2.init) {
      dbgWarn("媒体段缺少该 source/track 的完整 init，跳过", track.source.sourceId, track.trackId);
      return;
    }
    const range = pending2.before && pending2.after && addedRange(pending2.before, pending2.after);
    if (!range) {
      dbgWarn("append 时间差为空或不连续，无法精确定位，跳过", track.source.sourceId, track.trackId);
      return;
    }
    const chunk = {
      sourceId: track.source.sourceId,
      trackId: track.trackId,
      init: pending2.init,
      mime: pending2.mime,
      bytes: pending2.bytes,
      t0: range[0],
      t1: range[1]
    };
    dbg(
      "chunk",
      chunk.sourceId,
      chunk.trackId,
      chunk.mime.replace(/;.*/, ""),
      range[0].toFixed(2) + "→" + range[1].toFixed(2),
      (chunk.bytes.byteLength / 1024).toFixed(0) + "KB"
    );
    for (const callback of chunkListeners) {
      try {
        callback(chunk);
      } catch (e) {
        dbgWarn("chunk listener failed", String(e));
      }
    }
  }
  var controller = { getInit, getSourceInfo, getVideoSourceId, subscribe };
  function installCapture(onChunk, onSourceInfo) {
    if (typeof onChunk === "function") chunkListeners.add(onChunk);
    subscribe(onSourceInfo);
    if (installed) return controller;
    const captureWindow = window;
    const constructors = [captureWindow.MediaSource, captureWindow.ManagedMediaSource].filter((constructor) => !!constructor);
    const SB = captureWindow.SourceBuffer;
    if (!constructors.length || !SB) {
      dbgWarn("当前页面不是 MSE 播放器，无法截获");
      return controller;
    }
    installed = true;
    try {
      const original = URL.createObjectURL;
      URL.createObjectURL = function(object) {
        const url = original.apply(this, arguments);
        if (object && constructors.some((MS) => object instanceof MS)) {
          const source = ensureSource(object);
          registerMediaSourceUrl(url, source.sourceId);
          notify(source);
        }
        return url;
      };
    } catch (e) {
      log("MediaSource URL hook 挂载失败", e);
    }
    for (const prototype of new Set(constructors.map((MS) => MS.prototype))) {
      if (!Object.prototype.hasOwnProperty.call(prototype, "addSourceBuffer")) continue;
      const originalAdd = prototype.addSourceBuffer;
      prototype.addSourceBuffer = function(mime) {
        const sourceBuffer = originalAdd.apply(this, arguments);
        const source = ensureSource(this);
        const track = {
          source,
          trackId: "track-" + ++nextTrack,
          mime: String(mime),
          init: null,
          initPrefix: null,
          pending: []
        };
        buffers.set(sourceBuffer, track);
        source.tracks.set(track.trackId, track);
        sourceBuffer.addEventListener("update", () => {
          const pending2 = track.pending[0];
          if (pending2?.parsed && !pending2.failed) {
            try {
              pending2.after = readRanges(sourceBuffer);
            } catch (e) {
              pending2.after = null;
            }
            if (pending2.parsed.initChanged) {
              track.init = pending2.parsed.init;
              track.initPrefix = pending2.parsed.initPrefix;
            }
          }
        }, true);
        sourceBuffer.addEventListener("updateend", () => finishAppend(track), true);
        for (const event of ["error", "abort"]) {
          sourceBuffer.addEventListener(event, () => {
            const pending2 = track.pending[0];
            if (pending2) {
              pending2.failed = true;
              pending2.parsed = pending2.bytes = pending2.init = pending2.before = pending2.after = null;
            }
          }, true);
        }
        source.readyState = this.readyState;
        notify(source);
        return sourceBuffer;
      };
      const originalRemove2 = prototype.removeSourceBuffer;
      if (originalRemove2) prototype.removeSourceBuffer = function(sourceBuffer) {
        const result = originalRemove2.apply(this, arguments);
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
    SB.prototype.appendBuffer = function(data) {
      const track = buffers.get(this);
      const pending2 = track ? pendingAppend() : null;
      if (track && pending2) {
        track.pending.push(pending2);
        const wanted = kindOf(track.mime) === "audio" || ![...track.source.tracks.values()].some((t) => kindOf(t.mime) === "audio");
        if (!this.updating && wanted) {
          try {
            const input2 = data instanceof ArrayBuffer ? new Uint8Array(data) : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;
            const parsed = input2 && inspectMp4(input2.slice(), track);
            if (parsed) {
              Object.assign(pending2, { parsed, init: parsed.init, mime: track.mime, bytes: parsed.bytes, before: readRanges(this) });
            } else {
              dbgWarn("无法确认完整 ISO BMFF append，跳过", track.source.sourceId, track.trackId);
            }
          } catch (e) {
            dbgWarn("读取 append 失败，跳过", String(e));
          }
        }
      }
      try {
        return originalAppend.apply(this, arguments);
      } catch (e) {
        if (track && pending2) {
          const index = track.pending.indexOf(pending2);
          if (index >= 0) track.pending.splice(index, 1);
        }
        throw e;
      }
    };
    const originalRemove = SB.prototype.remove;
    if (originalRemove) SB.prototype.remove = function() {
      const track = buffers.get(this);
      const pending2 = pendingAppend();
      if (track) track.pending.push(pending2);
      try {
        return originalRemove.apply(this, arguments);
      } catch (e) {
        if (track) {
          const index = track.pending.indexOf(pending2);
          if (index >= 0) track.pending.splice(index, 1);
        }
        throw e;
      }
    };
    const originalChangeType = SB.prototype.changeType;
    if (originalChangeType) SB.prototype.changeType = function(mime) {
      const result = originalChangeType.apply(this, arguments);
      const track = buffers.get(this);
      if (track) {
        track.mime = String(mime);
        track.init = null;
        track.initPrefix = null;
        notify(track.source);
      }
      return result;
    };
    dbg("capture installed: SourceBuffer → MediaSource → video");
    return controller;
  }

  // src/timing.ts
  function createAttemptTiming(clock = () => performance.now()) {
    const state = {
      started: 0,
      success: 0,
      failed: 0,
      cancelled: 0,
      totalMs: 0,
      successMs: 0,
      lastSuccessMs: null,
      lastAttemptMs: null
    };
    return {
      start() {
        const start2 = clock();
        state.started++;
        let finished = null;
        return { finish(outcome) {
          if (finished !== null) return finished;
          const elapsed = Math.max(0, clock() - start2);
          finished = elapsed;
          state[outcome]++;
          state.totalMs += elapsed;
          state.lastAttemptMs = elapsed;
          if (outcome === "success") {
            state.successMs += elapsed;
            state.lastSuccessMs = elapsed;
          }
          return elapsed;
        } };
      },
      snapshot: () => ({ ...state })
    };
  }

  // src/batcher.ts
  var EPS = 0.1;
  var merge = (ranges) => {
    const out = [];
    for (const r of ranges.slice().sort((a, b) => a[0] - b[0])) {
      const last = out[out.length - 1];
      if (last && r[0] <= last[1] + EPS) last[1] = Math.max(last[1], r[1]);
      else out.push(r.slice());
    }
    return out;
  };
  var covered = (ranges, a, b) => ranges.some(([s, e]) => s <= a + EPS && e >= b - EPS);
  function createBatcher({ cfg, onBatch, getTime, canSchedule = () => true, onError = () => {
  } }) {
    const B = cfg.bucketSec;
    const OV = Math.max(0, cfg.overlapSec ?? 2);
    const MAX = cfg.maxBuckets || 40;
    const buckets = /* @__PURE__ */ new Map();
    const timing = createAttemptTiming();
    const workers = Array.from({ length: 4 }, (_, i) => ({ id: i + 1, running: false, token: null }));
    let generation = 0;
    let ended = false;
    let disposed = false;
    let pumping = false;
    let cooldownUntil = 0;
    let rateLimitFailures = 0;
    function concurrency() {
      const n = Number(cfg.asrConcurrency);
      return Number.isFinite(n) ? Math.max(1, Math.min(4, Math.floor(n))) : 1;
    }
    function now() {
      const t = getTime();
      return Number.isFinite(t) ? t : 0;
    }
    function tokens() {
      return workers.map((w) => w.token).filter((token) => token !== null);
    }
    function get(k) {
      let bucket = buckets.get(k);
      if (!bucket) {
        bucket = { k, parts: [], done: [], failures: 0, retryAt: 0, inflight: null };
        buckets.set(k, bucket);
      }
      return bucket;
    }
    function push(chunk) {
      if (disposed || !Number.isFinite(chunk.t0) || !Number.isFinite(chunk.t1) || chunk.t1 <= chunk.t0 || !chunk.bytes?.byteLength) return;
      const first = Math.max(0, Math.floor(chunk.t0 / B));
      const last = Math.floor((chunk.t1 + OV - 1e-6) / B);
      for (let k = first; k <= last; k++) {
        const b = get(k);
        const a = Math.max(k * B, chunk.t0), z = Math.min((k + 1) * B, chunk.t1);
        if (z > a && covered(b.done, a, z)) continue;
        if (b.parts.some((p) => p.trackId === chunk.trackId && Math.abs(p.t0 - chunk.t0) < 1e-3 && Math.abs(p.t1 - chunk.t1) < 1e-3)) continue;
        b.parts.push(chunk);
      }
      evict();
      schedule();
    }
    function runs(b) {
      const out = [];
      for (const p of b.parts.slice().sort((a, z) => a.t0 - z.t0)) {
        const last = out[out.length - 1];
        if (last && p.trackId === last.trackId && p.init === last.init && p.t0 <= last.end + EPS) {
          if (p.t1 <= last.end + 1e-3) continue;
          if (p.t0 < last.end - EPS) {
            out.push({ start: p.t0, end: p.t1, trackId: p.trackId, init: p.init, parts: [p] });
          } else {
            last.parts.push(p);
            last.end = Math.max(last.end, p.t1);
          }
        } else out.push({ start: p.t0, end: p.t1, trackId: p.trackId, init: p.init, parts: [p] });
      }
      return out;
    }
    function candidate(b, t) {
      const lo = b.k * B, hi = lo + B;
      if (b.inflight || hi <= t) return null;
      if (b.retryAt > Date.now()) return null;
      const segments = runs(b);
      const tailArrived = segments.some((r) => r.end >= hi - EPS);
      for (const run of segments) {
        const a = Math.max(lo, run.start), z = Math.min(hi, run.end);
        if (z <= a + EPS || z <= t && !ended || covered(b.done, a, z)) continue;
        const full = run.start <= lo + EPS && run.end >= hi - EPS;
        const middleStart = run.end >= hi - EPS && (t >= a - EPS || b.done.length > 0);
        const finalTail = ended && z >= t - B && a <= t + EPS;
        const closedRun = tailArrived && run.end < hi - EPS;
        if (!full && !middleStart && !finalTail && !closedRun) continue;
        const parts = run.parts.filter((p) => p.t1 > a - OV + 1e-3 && p.t0 < z - 1e-3);
        if (!parts.length) continue;
        return {
          bucket: b,
          t0: a,
          t1: z,
          parts,
          mime: parts[0].mime,
          inputStart: parts[0].t0,
          inputEnd: parts[parts.length - 1].t1,
          final: ended,
          score: a <= t && z > t ? -1 : Math.max(0, a - t)
        };
      }
      return null;
    }
    function pick(t) {
      let best = null;
      for (const b of buckets.values()) {
        if (tokens().some((token) => token.bucket.k === b.k)) continue;
        const job = candidate(b, t);
        if (job && (!best || job.score < best.score)) best = job;
      }
      return best;
    }
    function claim(worker) {
      if (disposed || worker.id > concurrency() || tokens().length >= concurrency() || Date.now() < cooldownUntil) return null;
      const job = pick(now());
      if (!job) return null;
      const g = generation;
      const inflight = tokens().map(({ t0, t1 }) => ({ t0, t1 }));
      if (!canSchedule({ job: { t0: job.t0, t1: job.t1 }, inflight, active: inflight.length, concurrency: concurrency() })) return null;
      if (disposed || g !== generation || buckets.get(job.bucket.k) !== job.bucket || job.bucket.inflight || worker.id > concurrency() || tokens().length >= concurrency() || Date.now() < cooldownUntil) return null;
      const token = { ...job, generation, workerId: worker.id, startedAt: performance.now(), controller: new AbortController() };
      job.bucket.inflight = token;
      worker.token = token;
      return token;
    }
    async function work(worker) {
      try {
        while (!disposed && worker.id <= concurrency()) {
          const token = claim(worker);
          if (!token) break;
          dbg("识别开始", `[${token.t0.toFixed(1)},${token.t1.toFixed(1)}]`, token.parts.length + "块");
          const attempt = timing.start();
          let outcome = "cancelled";
          try {
            await onBatch({ ...token, signal: token.controller.signal });
            if (token.generation === generation && !token.controller.signal.aborted) {
              outcome = "success";
              const b = token.bucket;
              b.done = merge([...b.done, [token.t0, token.t1]]);
              b.failures = 0;
              b.retryAt = 0;
              if (Date.now() >= cooldownUntil) rateLimitFailures = 0;
              b.parts = b.parts.filter((p) => {
                const a = Math.max(b.k * B, p.t0), z = Math.min((b.k + 1) * B, p.t1);
                return z > a + EPS && !covered(b.done, a, z);
              });
            }
          } catch (cause) {
            const e = asError(cause);
            if (token.generation === generation && !token.controller.signal.aborted) {
              outcome = "failed";
              const b = token.bucket;
              b.retryAt = Date.now() + Math.min(8e3, 1e3 * ++b.failures);
              if (e?.status === 429 || e?.statusCode === 429 || /HTTP\s*429\b|RateLimit|TooManyRequests/i.test(`${e?.name} ${e?.message}`)) {
                const delay = Math.min(3e4, 2e3 * 2 ** Math.min(rateLimitFailures++, 4));
                cooldownUntil = Math.max(cooldownUntil, Date.now() + delay);
                b.retryAt = Math.max(b.retryAt, cooldownUntil);
              }
              dbgWarn("识别失败", e?.message, e?.name === "ProviderConfigError" ? "请修改接口设置" : "稍后重试");
              onError(e);
            }
          } finally {
            attempt.finish(outcome);
            if (token.bucket.inflight === token) token.bucket.inflight = null;
            if (worker.token === token) worker.token = null;
            evict();
            schedule();
          }
        }
      } finally {
        worker.running = false;
      }
    }
    function schedule() {
      if (disposed || pumping) return;
      pumping = true;
      try {
        for (const worker of workers) {
          if (worker.id > concurrency() || tokens().length >= concurrency()) break;
          if (worker.running) continue;
          worker.running = true;
          void work(worker);
        }
      } finally {
        pumping = false;
      }
    }
    function evict() {
      const t = now();
      const held = [...buckets.values()].filter((b) => b.parts.length && !b.inflight);
      const active = [...buckets.values()].filter((b) => b.parts.length && b.inflight).length;
      held.sort((a, b) => {
        const ap = (a.k + 1) * B <= t, bp = (b.k + 1) * B <= t;
        return ap !== bp ? ap ? -1 : 1 : ap ? a.k - b.k : b.k - a.k;
      });
      const count = Math.max(0, held.length + active - MAX);
      for (const b of held.slice(0, count)) buckets.delete(b.k);
      if (count) dbgWarn("释放旧桶", count + "个");
      if (buckets.size > MAX * 8) {
        for (const [k, b] of buckets) {
          if (!b.parts.length && !b.inflight) buckets.delete(k);
          if (buckets.size <= MAX * 8) break;
        }
      }
    }
    function cancelCurrent() {
      generation += 1;
      for (const token of tokens()) token.controller.abort();
    }
    function clearAll() {
      cancelCurrent();
      buckets.clear();
      ended = false;
      cooldownUntil = 0;
      rateLimitFailures = 0;
    }
    function reset(t) {
      ended = false;
      const at = t !== void 0 && Number.isFinite(t) ? t : now();
      for (const token of tokens()) if (token.t1 <= at) token.controller.abort();
      schedule();
    }
    function flushAll() {
      ended = true;
      schedule();
    }
    function stats() {
      const t = now();
      let pending2 = 0, held = 0, waiting = 0;
      for (const b of buckets.values()) {
        if (b.parts.length) {
          held++;
          if ((b.k + 1) * B > t && b.parts.some((p) => {
            const a = Math.max(b.k * B, p.t0), z = Math.min((b.k + 1) * B, p.t1);
            return z > a + EPS && !covered(b.done, a, z);
          })) {
            pending2++;
            if (!b.inflight) waiting++;
          }
        }
      }
      return {
        pending: pending2,
        held,
        total: buckets.size,
        active: tokens().length,
        concurrency: concurrency(),
        waiting,
        cooldownMs: Math.max(0, cooldownUntil - Date.now())
      };
    }
    function inflights() {
      return tokens().sort((a, b) => a.startedAt - b.startedAt || a.workerId - b.workerId).map((token) => ({
        workerId: token.workerId,
        t0: token.t0,
        t1: token.t1,
        elapsedMs: performance.now() - token.startedAt,
        ...token.controller.signal.aborted ? { cancelled: true } : {}
      }));
    }
    const timer = setInterval(() => {
      evict();
      schedule();
    }, 500);
    timer.unref?.();
    return {
      push,
      reset,
      clearAll,
      cancelCurrent,
      flush: flushAll,
      flushAll,
      stats,
      inflights,
      timing: () => timing.snapshot(),
      pending: () => stats().pending,
      isBusy: () => tokens().length > 0,
      inflight: () => {
        const token = inflights().find((item) => !item.cancelled);
        return token ? { t0: token.t0, t1: token.t1, elapsedMs: token.elapsedMs } : null;
      },
      dispose() {
        disposed = true;
        clearInterval(timer);
        clearAll();
      }
    };
  }

  // src/overlay.css.ts
  var overlayCss = `
#pretrans-box,#pretrans-cfg,#pretrans-restore{font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#e7eef9;box-sizing:border-box;text-shadow:none}
#pretrans-box *,#pretrans-cfg *{box-sizing:border-box}
#pretrans-box{--pt-bg:.48;position:fixed;left:50%;bottom:max(env(safe-area-inset-bottom,0px),9vh);transform:translateX(-50%);width:min(94vw,1040px);z-index:2147483645;pointer-events:none;font-weight:650;line-height:1.42}
#pretrans-box .t{text-align:center;white-space:pre-wrap;overflow-wrap:anywhere;max-height:48vh;overflow:hidden;text-shadow:0 1px 3px #000}
#pretrans-box .t>div{width:fit-content;max-width:100%;margin:3px auto;padding:3px 12px;border-radius:8px;background:rgba(10,17,29,var(--pt-bg))}
#pretrans-box .z{font-size:1em;color:#fff}#pretrans-box .o{font-size:.62em;font-weight:450;color:#d5dce8}
#pretrans-box .pt-controls{pointer-events:auto;width:fit-content;max-width:100%;margin:10px auto 0;font-size:12px;font-weight:500;line-height:1.5}
#pretrans-box .pt-pill{display:flex;align-items:center;justify-content:center;padding:0 4px;border:1px solid #3a4c65;border-radius:28px;background:#142033;box-shadow:0 3px 12px #0004}
#pretrans-box button,#pretrans-cfg button,#pretrans-restore{appearance:none;cursor:pointer;color:#e7eef9;border:1px solid #42536d;border-radius:10px;background:#22314a;min-height:44px;min-width:44px;padding:8px 12px;font:500 13px/1.4 system-ui}
#pretrans-box .pt-pill button{background:transparent;border:0;border-radius:24px}#pretrans-box .pt-pill [data-a=expand]{display:flex;gap:8px;align-items:center}
#pretrans-box .pt-dot{width:7px;height:7px;border-radius:50%;background:#75d5ae;flex:none}#pretrans-box [data-tone=error] .pt-dot{background:#ff8f9b}#pretrans-box [data-tone=error] .pt-state{color:#ffb1ba}#pretrans-box [data-tone=held] .pt-dot{background:#e9bf77}
#pretrans-box .pt-summary{margin-top:8px;border:1px solid #334660;border-radius:16px;padding:12px;background:#121e30;max-width:560px}
#pretrans-box .pt-stats{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;font-size:12px;color:#a9bad0}#pretrans-box .pt-stats strong{display:block;font-size:16px;color:#e7eef9;font-weight:650}
#pretrans-box .pt-actions{display:flex;justify-content:center;gap:6px;flex-wrap:wrap;margin-top:12px}
#pretrans-box .s{color:#adbed4;font:12px/1.5 system-ui;overflow-wrap:anywhere;margin-top:10px;text-align:left}
#pretrans-box .s.pt-error,#pretrans-cfg .pt-error pre{color:#ffabba}
#pretrans-box[hidden],#pretrans-cfg[hidden],#pretrans-box [hidden],#pretrans-cfg [hidden],#pretrans-restore[hidden]{display:none!important}
#pretrans-cfg{position:fixed;inset:0;z-index:2147483647;pointer-events:auto;font-size:14px;line-height:1.6}
#pretrans-cfg .pt-backdrop{position:absolute;inset:0;background:#03091699}
#pretrans-cfg .pt-drawer{position:absolute;inset:auto 0 0;max-height:88vh;max-height:88dvh;background:#121d2e;border:1px solid #35455e;border-bottom:0;border-radius:22px 22px 0 0;padding:12px max(18px,env(safe-area-inset-right)) max(18px,env(safe-area-inset-bottom));box-shadow:0 -12px 40px #0005;display:flex;flex-direction:column;overflow:hidden}
#pretrans-cfg .pt-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex:none}#pretrans-cfg h2{font-size:18px;margin:0}#pretrans-cfg h3{font-size:14px;margin:20px 0 8px;color:#d4e5ff}
#pretrans-cfg .pt-tabs{display:flex;gap:4px;overflow:auto;border-bottom:1px solid #34425a;padding:8px 0;flex:none}#pretrans-cfg [role=tab]{white-space:nowrap;background:transparent;border-color:transparent;flex:1;padding:8px}
#pretrans-cfg [aria-selected=true],#pretrans-cfg button[aria-pressed=true]{background:#234878;border-color:#599eff;color:#fff}
#pretrans-cfg .pt-body{overflow:auto;overscroll-behavior:contain;padding-bottom:8px;min-height:0;scrollbar-width:thin}
#pretrans-cfg .pt-field{display:block;margin:18px 0}#pretrans-cfg .pt-field>span{display:flex;justify-content:space-between;align-items:center;margin-bottom:6px}#pretrans-cfg output{color:#a1caff;font-variant-numeric:tabular-nums}
#pretrans-cfg input[type=range]{width:100%;min-height:44px;margin:0;accent-color:#70adff}#pretrans-cfg select,#pretrans-cfg input[type=number]{width:100%;min-height:44px;background:#1c2b42;color:#ecf3ff;border:1px solid #475a77;border-radius:8px;padding:9px;font:inherit}
#pretrans-cfg .pt-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}#pretrans-cfg .pt-help{font-size:12px;color:#9fb0c9;margin:8px 0}#pretrans-cfg .pt-warning{color:#f6cb81}#pretrans-cfg .pt-error{color:#ffabba}#pretrans-cfg .pt-danger{border-color:#9b5b69;color:#ffc1ca}#pretrans-cfg .pt-primary{background:#2b62a5;border-color:#70adff}
#pretrans-cfg .pt-card{padding:12px;border:1px solid #334660;border-radius:12px;background:#17243a;margin:10px 0}#pretrans-cfg pre{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font:12px/1.7 ui-monospace,SFMono-Regular,monospace;color:#cfdbed}
#pretrans-cfg .pt-timing{display:grid;grid-template-columns:1fr 1fr;gap:8px;color:#9fb0c9;font-size:12px}#pretrans-cfg .pt-timing strong{display:block;color:#eaf2ff;font-size:16px;font-weight:650}
#pretrans-cfg textarea{width:100%;min-height:160px;background:#0d1625;color:#e8f0ff;border:1px solid #5d779c;border-radius:8px;padding:10px;font:12px/1.6 ui-monospace,monospace}
#pretrans-restore{position:fixed;right:max(12px,env(safe-area-inset-right));bottom:max(70px,calc(env(safe-area-inset-bottom) + 24px));z-index:2147483646;border-radius:24px;background:#142033;box-shadow:0 2px 10px #0005}
#pretrans-box button:focus-visible,#pretrans-cfg :is(button,input,select,textarea):focus-visible,#pretrans-restore:focus-visible{outline:3px solid #84baff;outline-offset:2px}
@media(orientation:landscape) and (min-width:640px){#pretrans-cfg .pt-drawer{inset:0 0 0 auto;width:min(480px,55vw);max-height:100vh;max-height:100dvh;border-radius:18px 0 0 18px;border-bottom:1px solid #35455e;padding-top:max(16px,env(safe-area-inset-top))}}
@media(max-width:420px){#pretrans-box .pt-pill button{font-size:12px;padding:8px}#pretrans-box .pt-summary{max-width:94vw}#pretrans-box .pt-stats{gap:8px}}
@media(prefers-reduced-motion:reduce){#pretrans-box *,#pretrans-cfg *,#pretrans-restore{animation:none!important;transition:none!important;scroll-behavior:auto!important}}
`;

  // src/diagnostics.ts
  function redactDiagnosticText(text2) {
    return text2.replace(/https?:\/\/[^\s<>"'）)\]}]+/gi, "[服务地址已隐藏]").replace(/\b(?:Bearer|Basic)\s+[^\s,;"']+/gi, "[认证信息已隐藏]").replace(/\b(?:sk|gsk|key|token)[-_][A-Za-z0-9_-]{8,}\b/gi, "[密钥已隐藏]").replace(/((?:api[_ -]?key|access[_ -]?token|token|authorization|secret|password|密钥)\s*[=:：]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi, "$1[已隐藏]").replace(/\b[A-Za-z0-9_+\/-]{32,}={0,2}\b/g, "[长标识已隐藏]").slice(0, 16e3);
  }

  // src/version.ts
  var VERSION = "2.0.0-beta.4";
  var CHANNEL = "__pretrans_rpc_ts_v2";

  // src/overlay.ts
  var LANGS = ["auto", "en", "ja", "ko", "zh"];
  var MODES = ["both", "zh", "orig"];
  var MODE_LABEL = { both: "双语", zh: "译文", orig: "原文" };
  function createOverlay(cfg, hooks = {}) {
    const getPending = hooks.pending || (() => 0);
    const getMtPending = hooks.pendingMt || (() => 0);
    const getProcessed = hooks.processed || (() => null);
    const getInflights = hooks.inflights || (() => []);
    const getPoolStatus = hooks.asrPoolStatus || (() => ({ active: 0, concurrency: 1 }));
    const getProgress = hooks.progressState || (() => ({}));
    const getTranslationStatus = hooks.translationStatus || (() => ({ enabled: false, active: 0, concurrency: 1, inflights: [], inflight: null, pending: 0, last: null, error: null, cooldownMs: 0, configError: "" }));
    const getRecognitionPolicy = hooks.recognitionPolicy || (() => ({ held: false, high: 96, low: 48, reservedGap: 0 }));
    const getProviderStatus = hooks.providerStatus || (() => ({ status: "等待配置", config: null }));
    const onSeek = hooks.onSeek || (() => {
    });
    const onConfigChange = hooks.onConfigChange || (() => {
    });
    const onClear = hooks.onClear || (() => {
    });
    const bridgeStatus = hooks.bridgeStatus || (() => ({ ready: false, mode: "bridge", version: null, error: "" }));
    let box = null, txtEl = null, statusEl = null, diagEl = null, cfgEl = null;
    let restoreEl = null;
    let expanded = false, drawerOpen = false, needsRefresh = false;
    let activeTab = "display";
    let returnFocus = null;
    let videoChoices = [];
    let diagnosticCopy = "";
    const runningBucketSec = cfg.bucketSec;
    let stagedBucketSec = runningBucketSec;
    let cues = [];
    let offset = Number(cfg.offset) || 0;
    let mode = MODES.indexOf(cfg.mode) >= 0 ? cfg.mode : "both";
    let mounted = false;
    let hidden = false;
    const video = () => pickVideo();
    const now = () => {
      const v = video();
      return (v ? v.currentTime : 0) + offset;
    };
    let maxEnd = [];
    function indexCues() {
      cues.sort((a, b) => a.a - b.a || a.b - b.b);
      let end = -Infinity;
      maxEnd = cues.map((c) => end = Math.max(end, c.b));
    }
    function replaceByRange(list, _lo, _hi, w) {
      const referenced = [];
      const key = (c) => c.a.toFixed(3) + "|" + c.b.toFixed(3) + "|" + c.o;
      const seen = new Map(cues.map((c) => [key(c), c]));
      for (const c of list || []) {
        if (!Number.isFinite(c.a) || !Number.isFinite(c.b) || c.b <= c.a || typeof c.o !== "string" || !c.o.trim()) continue;
        const old = seen.get(key(c));
        if (old) {
          if (!old.z && c.z) old.z = c.z;
          referenced.push(old);
          continue;
        }
        const obj = { a: c.a, b: c.b, o: c.o, z: c.z || "", w };
        seen.set(key(c), obj);
        cues.push(obj);
        referenced.push(obj);
      }
      if (cues.length > 1e4) {
        const t = now();
        const ranked = cues.slice().sort((a, b) => Math.abs((a.a + a.b) / 2 - t) - Math.abs((b.a + b.b) / 2 - t));
        cues = ranked.slice(0, 1e4);
      }
      indexCues();
      invalidate();
      return referenced;
    }
    function addCues(list) {
      return replaceByRange(list, 0, 0, 0);
    }
    function invalidate() {
      if (txtEl) txtEl.dataset.k = "";
    }
    function activeCue() {
      const t = now();
      let lo = 0, hi = cues.length;
      while (lo < hi) {
        const m = lo + hi >> 1;
        if (cues[m].a <= t) lo = m + 1;
        else hi = m;
      }
      let best = null, linger = null;
      let distance = Infinity, lingerDistance = Infinity;
      for (let i = lo - 1; i >= 0 && maxEnd[i] >= t - 3; i--) {
        const c = cues[i];
        const d = Math.abs((c.a + c.b) / 2 - t);
        if (c.b >= t && (d < distance || d === distance && c.z && !best?.z)) {
          best = c;
          distance = d;
        } else if (c.b < t && t - c.b <= 3 && d < lingerDistance) {
          linger = c;
          lingerDistance = d;
        }
      }
      return best || linger;
    }
    function render2() {
      if (!txtEl || hidden) return;
      const c = activeCue();
      let html = "";
      if (c) {
        if (mode === "orig") html = '<div class="o">' + esc(c.o) + "</div>";
        else if (mode === "zh") html = c.z ? '<div class="z">' + esc(c.z) + "</div>" : '<div class="o">' + esc(c.o) + "</div>";
        else if (c.z) html = '<div class="z">' + esc(c.z) + '</div><div class="o">' + esc(c.o) + "</div>";
        else html = '<div class="o">' + esc(c.o) + "</div>";
      }
      if (txtEl.dataset.k !== html) {
        txtEl.innerHTML = html;
        txtEl.dataset.k = html;
      }
    }
    let lastMsg = "等待音频…";
    function bufferEnd(v) {
      if (!v) return null;
      try {
        for (let i = 0; i < v.buffered.length; i++) {
          if (v.buffered.start(i) <= v.currentTime + 0.1 && v.buffered.end(i) >= v.currentTime - 0.1) return v.buffered.end(i);
        }
      } catch {
      }
      return v.currentTime;
    }
    const cueAhead = (t) => cues.reduce((n, c) => n + (c.b > t ? 1 : 0), 0);
    const signed = (v) => {
      const n = Math.round(v);
      return (n >= 0 ? "+" : "") + n + "s";
    };
    const seconds = (ms) => (Math.max(0, ms || 0) / 1e3).toFixed(1) + "s";
    const requestRange = (j, t) => "[" + signed(j.t0 - t) + ", " + signed(j.t1 - t) + "]";
    function metrics() {
      const v = video(), t = v ? v.currentTime : 0;
      const end = bufferEnd(v), processed = getProcessed(), jobs = getInflights();
      const pool = getPoolStatus(), progress = getProgress();
      const policy = getRecognitionPolicy(), mt2 = getTranslationStatus();
      let translation = "关";
      if (mt2.enabled) {
        if (mt2.configError) translation = "暂停：" + mt2.configError;
        else if (mt2.inflights?.length) translation = mt2.inflights.map((j) => "#" + j.workerId + " " + requestRange(j, t) + " " + j.count + "条/" + seconds(j.elapsedMs) + (j.cancelled ? "（取消中）" : "")).join("；");
        else if (mt2.cooldownMs > 0) translation = "限流冷却 " + seconds(mt2.cooldownMs);
        else if (getMtPending() > 0) translation = "等待调度/重试";
        else if (mt2.last?.kind === "success") translation = "空闲（上次" + mt2.last.count + "条/" + seconds(mt2.last.ms) + "）";
        else if (mt2.last?.kind === "failed") translation = "空闲（最近翻译失败）";
        else if (mt2.last?.kind === "cancelled") translation = "已取消旧位置，等待新字幕";
        else translation = "等待未译字幕";
      }
      return {
        time: t,
        buffer: end === null ? "—" : signed(end - t),
        processed: typeof processed === "number" && Number.isFinite(processed) ? signed(processed - t) : "—",
        request: jobs.length ? jobs.map((j) => "#" + j.workerId + " " + requestRange(j, t) + " " + seconds(j.elapsedMs) + (j.cancelled ? "（取消中）" : "")).join("；") : policy.error ? "暂停：" + policy.error : policy.loading ? "等待接口设置" : policy.held || policy.reservedGap >= policy.high ? "暂缓（原文/中文差距充足）" : "等待可用桶",
        pool,
        jobs,
        translated: !mt2.enabled ? "关" : typeof progress.translationDisplayEnd === "number" && Number.isFinite(progress.translationDisplayEnd) ? signed(progress.translationDisplayEnd - t) : "—",
        gap: mt2.enabled ? Math.round(progress.gap || 0) + "s" : "—",
        reserved: mt2.enabled ? Math.round(policy.reservedGap || 0) + "s" : "—",
        translation,
        policy,
        mt: mt2,
        mtError: mt2.error,
        mtActive: mt2.active || 0,
        mtConcurrency: mt2.concurrency || 1,
        cues: cueAhead(t)
      };
    }
    const safe = (text2) => redactDiagnosticText(text2);
    const emptyTiming = () => ({ started: 0, success: 0, failed: 0, cancelled: 0, totalMs: 0, successMs: 0, lastSuccessMs: null, lastAttemptMs: null });
    const getTiming = () => hooks.timing?.() || { asr: emptyTiming(), mt: emptyTiming() };
    function timingText(t, waiting) {
      return "最近成功 " + (t.lastSuccessMs === null ? "—" : seconds(t.lastSuccessMs)) + " · 成功平均 " + (t.success ? seconds(t.successMs / t.success) : "—") + "\n已结束累计 " + seconds(t.totalMs) + " · 正在等待 " + seconds(waiting) + "\n开始 " + t.started + " · 成功 " + t.success + " · 失败 " + t.failed + " · 取消 " + t.cancelled;
    }
    function timingCard(title, t, waiting) {
      return "<h3>" + title + '</h3><div class="pt-card"><div class="pt-timing">' + [
        ["最近成功", t.lastSuccessMs === null ? "—" : seconds(t.lastSuccessMs)],
        ["成功平均", t.success ? seconds(t.successMs / t.success) : "—"],
        ["已结束累计", seconds(t.totalMs)],
        ["正在等待（在途累计）", seconds(waiting)]
      ].map(([label, value]) => "<div>" + label + "<strong>" + value + "</strong></div>").join("") + '</div><p class="pt-help">开始 ' + t.started + " · 成功 " + t.success + " · 失败 " + t.failed + " · 取消 " + t.cancelled + "</p></div>";
    }
    function recentEvents() {
      return debugLines().slice(-14).map((line) => {
        const label = /识别完成/.test(line.msg) ? "识别完成" : /翻译完成/.test(line.msg) ? "翻译完成" : /seek/.test(line.msg) ? "播放位置改变" : /暂缓/.test(line.msg) ? "原文领先，暂缓识别" : /恢复/.test(line.msg) ? "恢复识别" : /接口/.test(line.msg) ? "接口状态改变" : /绑定|音频源/.test(line.msg) ? "视频绑定改变" : line.kind === "w" ? "警告事件（详情见错误状态）" : "任务状态更新";
        return new Date(line.t).toLocaleTimeString([], { hour12: false }) + " " + label;
      }).join("\n") || "暂无事件";
    }
    function renderDiag() {
      if (!diagEl) return;
      const m = metrics(), timing = getTiming();
      const asrWaiting = m.jobs.reduce((sum, j) => sum + Math.max(0, j.elapsedMs), 0);
      const mtWaiting = m.mt.inflights.reduce((sum, j) => sum + Math.max(0, j.elapsedMs), 0);
      const progress = "播放 " + m.time.toFixed(1) + "s · 偏移 " + signed(offset) + "\n缓冲 " + m.buffer + " · 原文 " + m.processed + " · 中文 " + m.translated + "\nASR 活动 " + m.pool.active + "/" + m.pool.concurrency + " · MT 活动 " + m.mtActive + "/" + m.mtConcurrency + "\n音频队列 " + getPending() + " · 待译 " + getMtPending() + " · 后续字幕 " + m.cues + "\n原文/中文差距 " + m.gap + " · 预留 " + m.reserved + "\n网络模块 " + (bridgeStatus().ready ? bridgeStatus().mode === "direct" ? "直连" : "已连接（页面桥）" : "等待连接");
      const errors = safe([m.policy.error, m.mt.configError, m.mtError?.message, bridgeStatus().error].filter(Boolean).join("\n") || "无");
      const events = safe(recentEvents());
      const inflight = safe("ASR：" + m.request + "\nMT：" + m.translation);
      const providers = getProviderStatus();
      const models = safe(providers.config ? "ASR " + providers.config.asr.model + " · MT " + providers.config.mt.model : providers.status);
      diagnosticCopy = safe("预翻译 TS " + VERSION + "\n进度\n" + progress + "\nASR 请求端到端\n" + timingText(timing.asr, asrWaiting) + "\nMT 请求端到端\n" + timingText(timing.mt, mtWaiting) + "\n本页累计请求时长（并发可叠加，非播放时长）；已结束含失败/取消；正在等待单列。不是模型纯推理时间。\n错误\n" + errors + "\n最近事件\n" + events);
      diagEl.innerHTML = '<h3>进度</h3><div class="pt-card"><pre>' + esc(safe(progress)) + '</pre></div><p class="pt-help">本页累计请求时长（并发可叠加，非播放时长）。请求端到端耗时，不是模型纯推理时间；已结束含失败、取消，正在等待单列。</p>' + timingCard("ASR 识别耗时", timing.asr, asrWaiting) + timingCard("MT 翻译耗时", timing.mt, mtWaiting) + '<h3>在途列表</h3><div class="pt-card"><pre>' + esc(inflight) + '</pre></div><p class="pt-help">' + esc(models) + " · 桶 " + cfg.bucketSec + 's</p><h3>错误状态</h3><div class="pt-card' + (errors !== "无" ? " pt-error" : "") + '"><pre>' + esc(errors) + '</pre></div><h3>最近事件</h3><div class="pt-card"><pre>' + esc(events) + "</pre></div>";
    }
    function status(s) {
      if (s) lastMsg = safe(s);
      if (!box || !statusEl) return;
      const m = metrics();
      const bridgeError = bridgeStatus().error;
      const error = m.policy.error || m.mt.configError || bridgeError || "";
      const held = m.policy.held || m.policy.reservedGap >= m.policy.high;
      const retrying = !error && (m.mt.cooldownMs > 0 || !m.mtActive && getMtPending() > 0 && m.mt.last?.kind === "failed");
      const state = error ? "需要处理" : m.policy.loading ? "等待设置" : retrying ? "等待重试" : m.pool.active || m.mtActive ? "运行中" : held ? "等待中文追上" : "就绪";
      const pill = box.querySelector(".pt-pill");
      if (pill) pill.dataset.tone = error ? "error" : held || retrying ? "held" : m.policy.loading ? "loading" : "normal";
      const stateEl = box.querySelector(".pt-state");
      if (stateEl) stateEl.textContent = state;
      const lead = box.querySelector(".pt-lead");
      if (lead) lead.textContent = "中文 " + m.translated;
      statusEl.textContent = safe(error || (held ? "原文已领先，暂缓识别；等待中文追上（正常调度）" : lastMsg));
      statusEl.classList.toggle("pt-error", !!error);
      const stats = box.querySelector(".pt-stats");
      if (stats && expanded) stats.innerHTML = [
        ["缓冲", m.buffer],
        ["原文提前", m.processed],
        ["中文提前", m.translated],
        ["ASR 活动", String(m.pool.active)],
        ["MT 活动", String(m.mtActive)],
        ["待译字幕", String(getMtPending())]
      ].map(([label, value]) => "<div>" + label + "<strong>" + esc(value) + "</strong></div>").join("");
    }
    function clearCues() {
      cues = [];
      maxEnd = [];
      if (txtEl) {
        txtEl.innerHTML = "";
        txtEl.dataset.k = "";
      }
      status("已清空当前字幕");
    }
    function applyDisplay() {
      if (!box) return;
      box.style.fontSize = cfg.fontSize + "px";
      box.style.bottom = "max(env(safe-area-inset-bottom,0px)," + clamp(cfg.subtitleBottomVh ?? 9, 4, 40) + "vh)";
      box.style.setProperty("--pt-bg", String(clamp(cfg.subtitleBackgroundOpacity ?? 0.48, 0, 0.8)));
      syncControls();
    }
    function setFont(delta) {
      cfg.fontSize = clamp(cfg.fontSize + delta, 12, 64);
      applyDisplay();
      saveCfg();
    }
    function syncControls() {
      if (!cfgEl) return;
      const values = {
        fontSize: String(cfg.fontSize),
        subtitleBottomVh: String(cfg.subtitleBottomVh ?? 9),
        subtitleBackgroundOpacity: String(cfg.subtitleBackgroundOpacity ?? 0.48),
        offset: offset.toFixed(2),
        mode,
        lang: cfg.lang
      };
      cfgEl.querySelectorAll("[data-setting]").forEach((input2) => {
        if (input2.dataset.setting === "translate" && input2 instanceof HTMLInputElement) input2.checked = cfg.translate;
        else input2.value = values[input2.dataset.setting || ""] || "";
      });
      cfgEl.querySelectorAll("[data-output]").forEach((output) => {
        const key = output.dataset.output || "";
        output.value = key === "fontSize" ? cfg.fontSize + "px" : key === "subtitleBottomVh" ? (cfg.subtitleBottomVh ?? 9) + "vh" : Math.round((cfg.subtitleBackgroundOpacity ?? 0.48) * 100) + "%";
      });
      box?.querySelectorAll('[data-a="mode"]').forEach((el) => {
        el.textContent = MODE_LABEL[mode];
      });
      const note = cfgEl.querySelector("[data-refresh-note]");
      if (note) note.hidden = !needsRefresh;
      cfgEl.querySelectorAll("[data-tune]").forEach((el) => el.setAttribute("aria-pressed", String(Number(el.dataset.val) === stagedBucketSec)));
    }
    function refreshVideos() {
      videoChoices = [...document.querySelectorAll("video")];
      const select2 = cfgEl?.querySelector("[data-video]");
      if (!select2) return;
      select2.innerHTML = videoChoices.map((v, i) => '<option value="' + i + '">' + (i + 1) + " · " + Math.round(v.clientWidth) + " × " + Math.round(v.clientHeight) + " · " + (Number.isFinite(v.duration) ? Math.round(v.duration) + "s" : "时长未知") + (v === video() ? "（当前）" : "") + "</option>").join("");
      select2.value = String(videoChoices.indexOf(video()));
    }
    function setTab(tab) {
      activeTab = tab;
      cfgEl?.querySelectorAll('[role="tab"]').forEach((el) => {
        const selected = el.dataset.tab === tab;
        el.setAttribute("aria-selected", String(selected));
        el.tabIndex = selected ? 0 : -1;
      });
      cfgEl?.querySelectorAll('[role="tabpanel"]').forEach((el) => {
        el.hidden = el.dataset.panel !== tab;
      });
      if (tab === "diagnostics") renderDiag();
    }
    function openDrawer(tab = "display") {
      if (!cfgEl) return;
      if (!drawerOpen) returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      drawerOpen = true;
      cfgEl.hidden = false;
      cfgEl.style.display = "block";
      box?.querySelectorAll('[data-a="cfg"],[data-a="diag"]').forEach((el) => el.setAttribute("aria-expanded", "true"));
      syncControls();
      refreshVideos();
      setTab(tab);
      cfgEl.querySelector('[role="tab"][aria-selected="true"]')?.focus();
    }
    function closeDrawer() {
      if (!cfgEl) return;
      drawerOpen = false;
      cfgEl.hidden = true;
      cfgEl.style.display = "none";
      box?.querySelectorAll('[data-a="cfg"],[data-a="diag"]').forEach((el) => el.setAttribute("aria-expanded", "false"));
      if (returnFocus?.isConnected) returnFocus.focus();
    }
    function setHidden(value) {
      hidden = value;
      if (value) closeDrawer();
      if (box) box.hidden = value;
      if (restoreEl) restoreEl.hidden = !value;
      if (!value) {
        invalidate();
        render2();
        box?.querySelector('[data-a="expand"]')?.focus();
      }
    }
    async function copyDiagnostics() {
      renderDiag();
      const feedback = cfgEl?.querySelector("[data-copy-status]");
      const fallback = cfgEl?.querySelector("[data-copy-fallback]");
      try {
        if (!navigator.clipboard?.writeText) throw new Error("clipboard unavailable");
        await navigator.clipboard.writeText(diagnosticCopy);
        if (feedback) feedback.textContent = "已复制脱敏诊断（不含字幕正文、地址或密钥）";
        if (fallback) fallback.hidden = true;
      } catch {
        if (feedback) feedback.textContent = "无法自动复制，请在下方选择并手动复制脱敏文本。";
        if (fallback) {
          fallback.value = diagnosticCopy;
          fallback.hidden = false;
          fallback.focus();
          fallback.select();
        }
      }
    }
    function mount() {
      if (mounted || !document.body || !document.querySelector("video")) return;
      mounted = true;
      box = document.createElement("div");
      box.id = "pretrans-box";
      box.innerHTML = "<style>" + overlayCss + '</style><div class="t" aria-live="off"></div><div class="pt-controls"><div class="pt-pill"><button data-a="expand" aria-expanded="false" aria-controls="pretrans-summary" aria-label="展开运行状态"><i class="pt-dot" aria-hidden="true"></i><span class="pt-state">等待音频</span><span class="pt-lead">中文 —</span></button><button data-a="cfg" aria-expanded="false" aria-controls="pretrans-cfg" aria-label="打开字幕设置">设置</button></div><div class="pt-summary" id="pretrans-summary" hidden><div class="pt-stats"></div><div class="s"></div><div class="pt-actions"><button data-a="mode" aria-label="切换字幕模式">' + MODE_LABEL[mode] + '</button><button data-a="fs-" aria-label="减小字幕字号">A−</button><button data-a="fs+" aria-label="增大字幕字号">A＋</button><button data-a="diag" aria-expanded="false" aria-controls="pretrans-cfg">诊断</button><button data-a="srv">接口</button><button data-a="hide">隐藏</button></div></div></div>';
      document.body.appendChild(box);
      txtEl = box.querySelector(".t");
      statusEl = box.querySelector(".s");
      cfgEl = document.createElement("div");
      cfgEl.id = "pretrans-cfg";
      cfgEl.hidden = true;
      cfgEl.style.display = "none";
      cfgEl.innerHTML = '<div class="pt-backdrop" data-a="close" aria-hidden="true"></div><section class="pt-drawer" role="dialog" aria-modal="true" aria-labelledby="pretrans-settings-title" tabindex="-1"><header class="pt-head"><h2 id="pretrans-settings-title">字幕设置 <small>TS ' + esc(VERSION) + '</small></h2><button data-a="close" aria-label="关闭设置">关闭</button></header><div class="pt-tabs" role="tablist" aria-label="设置分类">' + [["display", "显示"], ["recognition", "识别翻译"], ["advanced", "高级"], ["diagnostics", "诊断"]].map(([id, label]) => '<button role="tab" id="pretrans-tab-' + id + '" data-tab="' + id + '" aria-selected="false" aria-controls="pretrans-panel-' + id + '">' + label + "</button>").join("") + '</div><div class="pt-body"><section role="tabpanel" id="pretrans-panel-display" aria-labelledby="pretrans-tab-display" data-panel="display"><label class="pt-field"><span>字幕模式</span><select data-setting="mode"><option value="both">双语 · 中文大 / 原文小</option><option value="zh">仅中文</option><option value="orig">仅原文</option></select></label><label class="pt-field"><span>字号 <output data-output="fontSize"></output></span><input type="range" data-setting="fontSize" min="12" max="64" step="1"></label><label class="pt-field"><span>字幕距底部 <output data-output="subtitleBottomVh"></output></span><input type="range" data-setting="subtitleBottomVh" min="4" max="40" step="1"></label><label class="pt-field"><span>字幕背景浓度 <output data-output="subtitleBackgroundOpacity"></output></span><input type="range" data-setting="subtitleBackgroundOpacity" min="0" max="0.8" step="0.01"></label><label class="pt-field"><span>字幕时间偏移（秒，正值提前）</span><input type="number" data-setting="offset" min="-120" max="120" step="0.25"></label><p class="pt-help">即时生效并保存。快捷键 Alt + [ / ] 调整时间，Alt + 0 归零。手机安全区始终保留。</p><button data-a="hide">隐藏界面与字幕</button></section><section role="tabpanel" id="pretrans-panel-recognition" aria-labelledby="pretrans-tab-recognition" data-panel="recognition" hidden><label class="pt-field"><span>源语言</span><select data-setting="lang">' + LANGS.map((lang) => '<option value="' + lang + '">' + ({ auto: "自动检测", en: "英语", ja: "日语", ko: "韩语", zh: "中文" }[lang] || lang) + "</option>").join("") + '</select></label><label class="pt-field pt-row"><input type="checkbox" data-setting="translate" style="width:24px;height:24px;min-height:44px"> 启用中文翻译</label><button data-a="srv" class="pt-primary">识别 / 翻译接口设置</button><p class="pt-help">在网络模块的私有面板管理服务、模型、并发与密钥。本界面不读取或保存密钥。</p><label class="pt-field"><span>主视频</span><select data-video aria-label="选择主视频"></select></label><button data-a="video">刷新视频列表</button><p class="pt-help">选择后沿用原有调度行为；暂停不会自动切换视频。</p></section><section role="tabpanel" id="pretrans-panel-advanced" aria-labelledby="pretrans-tab-advanced" data-panel="advanced" hidden><h3>识别桶大小</h3><div class="pt-row">' + [10, 15, 20, 24, 25, 30].map((n) => '<button data-tune="bucketSec" data-val="' + n + '" aria-pressed="false">' + n + "s</button>").join("") + '</div><p class="pt-help">仅修改下次加载配置，不自动刷新、不改变当前调度。</p><div class="pt-card pt-warning" data-refresh-note hidden>设置已保存，需刷新后生效。<br><button data-a="reload" class="pt-primary">现在刷新页面</button></div><h3>维护</h3><div class="pt-row"><button data-a="dbg">调试日志：' + (isDebug() ? "开" : "关") + '</button><button data-a="clear" class="pt-danger">清空当前字幕</button><button data-a="reset">重置播放设置</button></div><p class="pt-help">清空会移除当前字幕并清理翻译状态，不清除接口配置，也不会主动重跑全部音频。</p></section><section role="tabpanel" id="pretrans-panel-diagnostics" aria-labelledby="pretrans-tab-diagnostics" data-panel="diagnostics" hidden><div class="pt-row" style="margin-top:12px"><button data-a="copy">复制脱敏诊断</button><span data-copy-status role="status" class="pt-help"></span></div><label class="pt-field"><textarea data-copy-fallback readonly hidden aria-label="脱敏诊断文本，请手动复制"></textarea></label><div id="pretrans-diag"></div></section></div></section>';
      document.body.appendChild(cfgEl);
      diagEl = cfgEl.querySelector("#pretrans-diag");
      restoreEl = document.createElement("button");
      restoreEl.id = "pretrans-restore";
      restoreEl.textContent = "CC 恢复字幕";
      restoreEl.setAttribute("aria-label", "恢复字幕与控制界面");
      restoreEl.hidden = true;
      restoreEl.onclick = () => setHidden(false);
      document.body.appendChild(restoreEl);
      applyDisplay();
      function action(e) {
        if (!(e.target instanceof Element)) return;
        const target = e.target.closest("[data-a],[data-tab],[data-tune]");
        if (!target) return;
        if (target.dataset.tab) {
          setTab(target.dataset.tab);
          return;
        }
        if (target.dataset.tune === "bucketSec") {
          const value = Number(target.dataset.val);
          if (![10, 15, 20, 24, 25, 30].includes(value)) return;
          setTune({ bucketSec: value });
          cfg.bucketSec = runningBucketSec;
          stagedBucketSec = value;
          needsRefresh = true;
          syncControls();
          return;
        }
        switch (target.dataset.a) {
          case "expand": {
            expanded = !expanded;
            target.setAttribute("aria-expanded", String(expanded));
            target.setAttribute("aria-label", expanded ? "收起运行状态" : "展开运行状态");
            const summary = box?.querySelector(".pt-summary");
            if (summary) summary.hidden = !expanded;
            status();
            break;
          }
          case "fs+":
            setFont(2);
            break;
          case "fs-":
            setFont(-2);
            break;
          case "mode":
            mode = MODES[(MODES.indexOf(mode) + 1) % MODES.length];
            cfg.mode = mode;
            saveCfg();
            syncControls();
            invalidate();
            render2();
            break;
          case "cfg":
            openDrawer();
            break;
          case "diag":
            openDrawer("diagnostics");
            break;
          case "close":
            closeDrawer();
            break;
          case "srv":
            closeDrawer();
            onConfigChange("providers");
            break;
          case "video":
            refreshVideos();
            break;
          case "hide":
            setHidden(true);
            restoreEl?.focus();
            break;
          case "copy":
            void copyDiagnostics();
            break;
          case "dbg":
            setDebug(!isDebug());
            target.textContent = "调试日志：" + (isDebug() ? "开" : "关");
            break;
          case "clear":
            if (confirm("清空当前字幕？这会清理当前字幕与翻译状态，不会删除接口配置。")) {
              onClear();
              clearCues();
            }
            break;
          case "reload":
            location.reload();
            break;
          case "reset":
            if (confirm("重置播放设置？接口密钥不受影响，需手动刷新生效。")) {
              clearTune();
              resetCfg();
              needsRefresh = true;
              syncControls();
            }
            break;
        }
      }
      box.addEventListener("click", action);
      cfgEl.addEventListener("click", action);
      cfgEl.addEventListener("input", (event) => {
        const input2 = event.target;
        if (!(input2 instanceof HTMLInputElement)) return;
        const setting = input2.dataset.setting, value = Number(input2.value);
        if (!Number.isFinite(value)) return;
        if (setting === "fontSize") cfg.fontSize = clamp(value, 12, 64);
        else if (setting === "subtitleBottomVh") cfg.subtitleBottomVh = clamp(value, 4, 40);
        else if (setting === "subtitleBackgroundOpacity") cfg.subtitleBackgroundOpacity = clamp(value, 0, 0.8);
        else return;
        applyDisplay();
        saveCfg();
        render2();
      });
      cfgEl.addEventListener("change", (event) => {
        const input2 = event.target;
        if (!(input2 instanceof HTMLSelectElement || input2 instanceof HTMLInputElement)) return;
        if (input2 instanceof HTMLSelectElement && input2.hasAttribute("data-video")) {
          const choice = videoChoices[Number(input2.value)];
          if (choice?.isConnected) {
            selectVideo(choice);
            onSeek();
            status("已选择主视频");
          }
          return;
        }
        switch (input2.dataset.setting) {
          case "offset": {
            const value = Number(input2.value);
            if (Number.isFinite(value)) {
              offset = clamp(value, -120, 120);
              cfg.offset = offset;
              invalidate();
              render2();
            }
            break;
          }
          case "mode":
            if (MODES.includes(input2.value)) {
              mode = input2.value;
              cfg.mode = mode;
              invalidate();
              render2();
            }
            break;
          case "lang":
            if (LANGS.includes(input2.value)) {
              cfg.lang = input2.value;
              onConfigChange("lang");
            }
            break;
          case "translate":
            if (input2 instanceof HTMLInputElement) {
              cfg.translate = input2.checked;
              onConfigChange("translate");
            }
            break;
          default:
            return;
        }
        saveCfg();
        syncControls();
        status();
      });
      document.addEventListener("keydown", (event) => {
        if (!drawerOpen || !cfgEl) return;
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          closeDrawer();
          return;
        }
        const target = event.target;
        if (target instanceof HTMLElement && target.getAttribute("role") === "tab" && ["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
          const tabs = [...cfgEl.querySelectorAll('[role="tab"]')];
          const index = tabs.indexOf(target), next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : (index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
          setTab(tabs[next].dataset.tab || "display");
          tabs[next].focus();
          event.preventDefault();
          return;
        }
        if (event.key !== "Tab") return;
        const focusables = [...cfgEl.querySelectorAll('button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea,[tabindex="0"]')].filter((el) => !el.closest("[hidden]") && el.getAttribute("tabindex") !== "-1");
        const first = focusables[0], last = focusables[focusables.length - 1];
        if (event.shiftKey && (document.activeElement === first || !cfgEl.contains(document.activeElement))) {
          last?.focus();
          event.preventDefault();
        } else if (!event.shiftKey && (document.activeElement === last || !cfgEl.contains(document.activeElement))) {
          first?.focus();
          event.preventDefault();
        }
      }, true);
      setInterval(render2, 100);
      setInterval(() => {
        if (!hidden) status();
        if (drawerOpen && activeTab === "diagnostics") renderDiag();
      }, 1e3);
      document.addEventListener("seeking", (e) => {
        const v = video();
        if (!v || e.target !== v) return;
        const t = v.currentTime;
        dbg("seek ->", t.toFixed(1));
        if (txtEl) txtEl.dataset.k = "";
        onSeek(t);
      }, true);
      function moveToFullscreen() {
        const root = document.fullscreenElement || document.body;
        for (const el of [box, cfgEl, restoreEl]) if (el && !root.contains(el)) root.appendChild(el);
      }
      document.addEventListener("fullscreenchange", moveToFullscreen);
      moveToFullscreen();
      window.addEventListener("keydown", (e) => {
        if (!e.altKey || drawerOpen || e.target instanceof HTMLElement && (e.target.isContentEditable || /INPUT|TEXTAREA|SELECT/.test(e.target.tagName))) return;
        if (e.key === "[") offset -= 0.25;
        else if (e.key === "]") offset += 0.25;
        else if (e.key === "0") offset = 0;
        else return;
        offset = clamp(offset, -120, 120);
        cfg.offset = offset;
        saveCfg();
        syncControls();
        e.preventDefault();
      });
      status("已就绪");
    }
    const timer = setInterval(() => {
      if (!mounted) mount();
      else clearInterval(timer);
    }, 500);
    return { addCues, replaceByRange, invalidate, status, mount, clearCues, get cues() {
      return cues;
    } };
  }

  // src/rpc-common.ts
  var BRIDGE_VERSION = VERSION;
  function isLocalMessage(event) {
    const origin = window.location.origin;
    if (event.origin !== origin) return false;
    if (event.source == null || event.source === window) return true;
    try {
      if (typeof unsafeWindow !== "undefined" && event.source === unsafeWindow) return true;
    } catch {
    }
    return false;
  }

  // src/rpc-contract.ts
  function isRpcOp(value) {
    return value === "ping" || value === "providers" || value === "asr" || value === "mt";
  }
  function text(value, label, max = 1e3) {
    if (typeof value !== "string" || !value.trim() || value.length > max) throw new TypeError("无效的 " + label);
  }
  function fields(p, allowed) {
    if (Object.keys(p).some((key) => !allowed.includes(key))) throw new TypeError("RPC payload 含未知字段");
  }
  function buffer(value) {
    try {
      const getter = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength")?.get;
      return !!getter && typeof getter.call(value) === "number";
    } catch {
      return false;
    }
  }
  function legacy(value) {
    if (!isRecord(value)) throw new TypeError("无效的旧设置");
    fields(value, ["server", "llmModel"]);
    const out = {};
    if (value.server !== void 0) {
      text(value.server, "旧服务地址", 8192);
      const u = new URL(value.server);
      if (!["http:", "https:"].includes(u.protocol)) throw new TypeError("旧服务仅允许http(s)");
      out.server = value.server;
    }
    if (value.llmModel !== void 0) {
      text(value.llmModel, "旧翻译模型", 160);
      out.llmModel = value.llmModel;
    }
    return out;
  }
  function parseRequest(op, value) {
    if (!isRpcOp(op) || !isRecord(value)) throw new TypeError("不支持的RPC请求");
    if (op === "ping") {
      fields(value, []);
      return { op, payload: {} };
    }
    if (op === "providers") {
      fields(value, ["action", "legacy"]);
      if (value.action !== "get" && value.action !== "open") throw new TypeError("仅允许读取或打开接口设置");
      const payload2 = { action: value.action };
      if (value.legacy !== void 0) payload2.legacy = legacy(value.legacy);
      return { op, payload: payload2 };
    }
    if (typeof value.providerRevision !== "number" || !Number.isSafeInteger(value.providerRevision) || value.providerRevision < 0) throw new TypeError("缺少接口配置版本");
    if (op === "asr") {
      fields(value, ["providerRevision", "lang", "mime", "buf"]);
      const audio = buffer(value.buf) ? value.buf : ArrayBuffer.isView(value.buf) ? new Uint8Array(value.buf.buffer, value.buf.byteOffset, value.buf.byteLength).slice().buffer : null;
      if (!audio || !audio.byteLength || audio.byteLength > 25 * 1048576) throw new TypeError("音频必须为1字节至25MiB的ArrayBuffer或二进制视图");
      const payload2 = { providerRevision: value.providerRevision, buf: audio };
      if (value.lang !== void 0) {
        text(value.lang, "lang");
        payload2.lang = value.lang;
      }
      if (value.mime !== void 0) {
        text(value.mime, "mime");
        payload2.mime = value.mime;
      }
      return { op, payload: payload2 };
    }
    fields(value, ["providerRevision", "target", "texts"]);
    text(value.target, "target", 40);
    if (!Array.isArray(value.texts) || value.texts.length === 0 || value.texts.length > 4) throw new TypeError("texts必须是1–4条字符串数组");
    const texts = Array.from(value.texts, (x) => {
      text(x, "texts", 2e4);
      return x;
    });
    const payload = { providerRevision: value.providerRevision, target: value.target, texts };
    return { op, payload };
  }
  function dispatch(handlers, request2, options) {
    switch (request2.op) {
      case "ping":
        return Promise.resolve(handlers.ping(request2.payload, options));
      case "providers":
        return Promise.resolve(handlers.providers(request2.payload, options));
      case "asr":
        return Promise.resolve(handlers.asr(request2.payload, options));
      case "mt":
        return Promise.resolve(handlers.mt(request2.payload, options));
    }
  }

  // src/rpc-client.ts
  var session = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
  var seq = 0;
  var installed2 = false;
  var ready = false;
  var helloTimer = null;
  var peerVersion = null;
  var readyError = "";
  var directHandlers = null;
  var pending = /* @__PURE__ */ new Map();
  var probeId = session + ":probe";
  function getBridgeStatus() {
    return { ready, version: peerVersion, error: readyError, mode: directHandlers ? "direct" : "bridge" };
  }
  function named(message, name) {
    return Object.assign(new Error(message), { name });
  }
  function post(message, transfer = []) {
    window.postMessage({ ch: CHANNEL, ...message }, "*", transfer);
  }
  function probe() {
    try {
      post({ dir: "hello", op: "ping" });
      post({ dir: "req", id: probeId, op: "ping", payload: {}, deadlineAt: Date.now() + 3e3 });
    } catch {
    }
  }
  function stopHelloIfReady() {
    if (ready && helloTimer) {
      clearInterval(helloTimer);
      helloTimer = null;
    }
  }
  function settle(id, error, data) {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    clearTimeout(p.timer);
    clearTimeout(p.handshakeTimer);
    p.signal?.removeEventListener("abort", p.onAbort);
    stopHelloIfReady();
    if (error) p.reject(error);
    else p.resolve(data);
  }
  function cancel(id, error) {
    if (!pending.has(id)) return;
    try {
      post({ dir: "cancel", id });
    } catch {
    }
    settle(id, error);
  }
  function flush() {
    if (!ready) return;
    for (const [id, p] of pending) {
      if (p.sent) continue;
      if (p.signal?.aborted) {
        cancel(id, named("请求已取消", "AbortError"));
        continue;
      }
      if (Date.now() >= p.deadlineAt) {
        cancel(id, named("请求超时（含网络模块启动）", "TimeoutError"));
        continue;
      }
      try {
        clearTimeout(p.handshakeTimer);
        p.sent = true;
        post({ dir: "req", id, op: p.op, payload: p.payload, deadlineAt: p.deadlineAt }, p.transfer);
        p.payload = null;
        p.transfer = [];
      } catch (error) {
        settle(id, asError(error));
      }
    }
    stopHelloIfReady();
  }
  function waitForReady() {
    if (ready) {
      flush();
      return;
    }
    if (!helloTimer) {
      helloTimer = setInterval(probe, 1e3);
      helloTimer.unref?.();
    }
    probe();
  }
  function peerReady(version) {
    peerVersion = typeof version === "string" ? version : "旧版/未知";
    if (version !== BRIDGE_VERSION) {
      ready = false;
      readyError = "网络模块版本不匹配，请停用其它版本并刷新";
      for (const [id, p] of pending) if (!p.sent) settle(id, named(readyError, "BridgeVersionError"));
      return;
    }
    readyError = "";
    ready = true;
    stopHelloIfReady();
    flush();
  }
  function installClient() {
    if (directHandlers || installed2) return;
    installed2 = true;
    window.addEventListener("message", (event) => {
      if (!isLocalMessage(event)) return;
      const d = event.data;
      if (!isRecord(d) || d.ch !== CHANNEL) return;
      if (d.dir === "ready" && d.data === "pong") {
        peerReady(d.bridgeVersion);
        return;
      }
      if (d.dir === "res" && d.id === probeId && d.ok === true && d.data === "pong") {
        peerReady(d.bridgeVersion);
        return;
      }
      if (d.dir !== "res" || typeof d.id !== "string" || !pending.has(d.id)) return;
      if (d.ok === true) settle(d.id, null, d.data);
      else if (d.ok === false) settle(d.id, named(typeof d.error === "string" ? d.error : "未知错误", typeof d.errorName === "string" ? d.errorName : "Error"));
    });
    waitForReady();
  }
  function rpc(op, payload, transfer = null, timeoutMs, options = {}) {
    if (directHandlers) return directRpc(directHandlers, op, payload, timeoutMs, options);
    installClient();
    return new Promise((resolve, reject) => {
      if (!isRpcOp(op)) {
        reject(new Error("不支持的RPC操作"));
        return;
      }
      const signal = options.signal;
      if (signal?.aborted) {
        reject(named("请求已取消", "AbortError"));
        return;
      }
      const limit = requestTimeout(op, timeoutMs);
      if (!Number.isFinite(limit) || limit <= 0) {
        reject(new TypeError("timeout必须为正数"));
        return;
      }
      const id = session + ":" + ++seq;
      const p = {
        resolve,
        reject,
        op,
        payload,
        transfer: transfer || [],
        signal,
        sent: false,
        deadlineAt: Date.now() + limit,
        onAbort: () => cancel(id, named("请求已取消", "AbortError"))
      };
      pending.set(id, p);
      p.timer = setTimeout(() => cancel(id, named(p.sent ? "服务端响应超时" : "网络模块未就绪", p.sent ? "TimeoutError" : "BridgeNotReadyError")), limit);
      if (!ready) p.handshakeTimer = setTimeout(() => {
        if (!pending.has(id) || p.sent) return;
        readyError = "网络模块未响应，请确认TS脚本为" + BRIDGE_VERSION;
        cancel(id, named(readyError, "BridgeNotReadyError"));
      }, Math.min(limit, 8e3));
      signal?.addEventListener("abort", p.onAbort, { once: true });
      if (signal?.aborted) p.onAbort();
      else waitForReady();
    });
  }
  function requestTimeout(op, requested) {
    const max = op === "mt" ? 3e4 : op === "asr" ? 18e4 : 1e4;
    return Math.min(requested ?? (op === "ping" ? 3e3 : max), max);
  }
  function installDirectTransport(handlers) {
    if (pending.size) throw new Error("不能在RPC请求在途时切换传输");
    directHandlers = handlers;
    peerVersion = BRIDGE_VERSION;
    readyError = "";
    ready = true;
    stopHelloIfReady();
  }
  function directRpc(handlers, op, payload, timeoutMs, options) {
    return new Promise((resolve, reject) => {
      const timeout = requestTimeout(op, timeoutMs);
      if (!Number.isFinite(timeout) || timeout <= 0) {
        reject(new TypeError("timeout必须为正数"));
        return;
      }
      const controller2 = new AbortController(), external = options.signal;
      let settled = false, timer;
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        external?.removeEventListener("abort", cancelRequest);
        if (error) reject(error);
        else resolve(value);
      };
      const cancelRequest = () => {
        const error = named("请求已取消", "AbortError");
        controller2.abort(error);
        finish(error);
      };
      if (external?.aborted) {
        cancelRequest();
        return;
      }
      external?.addEventListener("abort", cancelRequest, { once: true });
      const deadlineAt = Date.now() + timeout;
      timer = setTimeout(() => {
        const error = named("服务请求超时（检查跨域授权和服务器）", "TimeoutError");
        controller2.abort(error);
        finish(error);
      }, timeout);
      Promise.resolve().then(() => {
        if (controller2.signal.aborted) throw controller2.signal.reason;
        return dispatch(handlers, parseRequest(op, payload), { signal: controller2.signal, deadlineAt, timeoutMs: timeout, origin: window.location.origin });
      }).then((data) => finish(null, data), (error) => finish(asError(error)));
    });
  }

  // src/cues.ts
  function buildCues(res, base, winLo, winHi, cfg, isFinal) {
    const out = [];
    const words = res.words || [];
    if (words.length) {
      let cur = [];
      const flushLine = () => {
        if (!cur.length) return;
        const text2 = cur.map((w) => w.word).join("").trim();
        if (text2) {
          out.push({
            a: base + cur[0].start,
            b: base + cur[cur.length - 1].end,
            o: text2,
            z: ""
          });
        }
        cur = [];
      };
      for (const w of words) {
        cur.push(w);
        const text2 = cur.map((x) => x.word).join("").trim();
        const dur = cur[cur.length - 1].end - cur[0].start;
        const strong = /[.!?。！？;；]["')\]]?$/.test(w.word.trim());
        const soft = /[,，、:：]["')\]]?$/.test(w.word.trim());
        if (strong && text2.length >= 8 || soft && text2.length >= 20 || text2.length >= cfg.maxLineChars || dur >= cfg.maxLineSec) {
          flushLine();
        }
      }
      flushLine();
    } else {
      for (const s of res.segments || []) {
        const t = (s.text || "").trim();
        if (t) out.push({ a: base + s.start, b: base + s.end, o: t, z: "" });
      }
    }
    return out.filter((c) => Number.isFinite(c.a) && Number.isFinite(c.b) && c.b > c.a && c.b > winLo - 0.1 && c.a < winHi + 0.1);
  }

  // src/progress.ts
  var EPS2 = 0.1;
  function mergeRanges(ranges) {
    const out = [];
    for (const [a, b] of ranges.filter(([a2, b2]) => Number.isFinite(a2) && Number.isFinite(b2) && b2 > a2).sort((a2, b2) => a2[0] - b2[0])) {
      const last = out[out.length - 1];
      if (last && a <= last[1] + EPS2) last[1] = Math.max(last[1], b);
      else out.push([a, b]);
    }
    return out;
  }
  function frontier(ranges, anchor) {
    let end = anchor;
    for (const [a, b] of mergeRanges(ranges)) {
      if (b <= end) continue;
      if (a > end + EPS2) break;
      end = b;
    }
    return end;
  }
  function subtract(range, holes) {
    const out = [];
    let cursor = range[0];
    for (const [a, b] of mergeRanges(holes)) {
      if (b <= cursor || a >= range[1]) continue;
      if (a > cursor) out.push([cursor, Math.min(a, range[1])]);
      cursor = Math.max(cursor, b);
      if (cursor >= range[1]) break;
    }
    if (cursor < range[1]) out.push([cursor, range[1]]);
    return out;
  }
  function createProgress() {
    const windows = /* @__PURE__ */ new Map();
    function record(a, b, cues = []) {
      const key = a.toFixed(4) + "|" + b.toFixed(4);
      const previous = windows.get(key);
      const refs = [.../* @__PURE__ */ new Set([...previous?.cues || [], ...cues])];
      windows.set(key, { a, b, cues: refs });
    }
    function snapshot(anchor, translationEnabled = true) {
      const originals = mergeRanges([...windows.values()].map((w) => [w.a, w.b]));
      const blocked = [];
      if (translationEnabled) {
        for (const w of windows.values()) for (const c of w.cues) {
          if (typeof c.z === "string" && c.z.trim()) continue;
          if (c.b <= anchor) continue;
          const a = Math.max(anchor, w.a, c.a), b = Math.min(w.b, c.b);
          if (b > a) blocked.push([a, b]);
        }
      }
      const holes = mergeRanges(blocked);
      const translated = mergeRanges(originals.flatMap((r) => subtract(r, holes)));
      const asrEnd = frontier(originals, anchor);
      const translationEnd = frontier(translated, anchor);
      const firstPending = holes.length ? holes[0][0] : null;
      const budgetRanges = firstPending === null ? [] : originals.map(([a, b]) => [Math.max(anchor, firstPending, a), b]).filter(([a, b]) => b > a);
      const backlog = budgetRanges.reduce((sum, [a, b]) => sum + b - a, 0);
      const hasAsr = originals.some(([a, b]) => a <= anchor + EPS2 && b >= anchor - EPS2);
      const hasTranslation = translated.some(([a, b]) => a <= anchor + EPS2 && b >= anchor - EPS2);
      let pastAsr = null, pastTranslation = null;
      for (const [, b] of originals) if (b <= anchor) pastAsr = b;
      for (const [, b] of translated) if (b <= anchor) pastTranslation = b;
      return {
        asrEnd,
        translationEnd,
        gap: Math.max(0, asrEnd - translationEnd),
        backlog,
        budgetRanges,
        asrDisplayEnd: hasAsr ? asrEnd : pastAsr,
        translationDisplayEnd: hasTranslation ? translationEnd : pastTranslation,
        originals,
        translated
      };
    }
    function projected(snapshot2, jobs, anchor) {
      return mergeRanges([
        ...snapshot2.budgetRanges,
        ...jobs.filter((j) => j.t1 > anchor).map((j) => [Math.max(anchor, j.t0), j.t1])
      ]).reduce((sum, [a, b]) => sum + b - a, 0);
    }
    function prune(anchor, maxWindows = 1600) {
      if (windows.size <= maxWindows) return;
      const oldest = [...windows.entries()].filter(([, w]) => w.b < anchor).sort((a, b) => a[1].a - b[1].a);
      for (const [key] of oldest) {
        if (windows.size <= maxWindows) break;
        windows.delete(key);
      }
    }
    return { record, snapshot, projected, prune, clear: () => windows.clear(), size: () => windows.size };
  }

  // src/translation-pool.ts
  function createTranslationPool({
    getCues,
    getTime,
    getConcurrency = () => 1,
    enabled,
    translate,
    onCommit = () => {
    },
    onError = () => {
    }
  }) {
    const workers = Array.from({ length: 4 }, (_, i) => ({ id: i + 1, running: false, token: null }));
    const reserved = /* @__PURE__ */ new Set();
    const timing = createAttemptTiming();
    let retries = /* @__PURE__ */ new WeakMap();
    let generation = 0, disposed = false, pumping = false;
    let last = null;
    let error = null;
    let cooldownUntil = 0, rateFailures = 0;
    const tokens = () => workers.map((w) => w.token).filter((token) => token !== null);
    const limit = () => Math.max(1, Math.min(4, Math.floor(Number(getConcurrency()) || 1)));
    const time = () => {
      const t = getTime();
      return Number.isFinite(t) ? t : 0;
    };
    function eligible(c, t) {
      const retry = retries.get(c);
      return !c.z && c.b > t && (retry?.count || 0) < 3 && (retry?.at || 0) <= Date.now() && !reserved.has(c);
    }
    function candidates() {
      const t = time();
      return getCues().filter((c) => eligible(c, t)).sort((a, b) => {
        const ac = a.a <= t && a.b > t, bc = b.a <= t && b.b > t;
        if (ac !== bc) return ac ? -1 : 1;
        return ac ? Math.abs((a.a + a.b) / 2 - t) - Math.abs((b.a + b.b) / 2 - t) : a.a - b.a;
      });
    }
    function claim(worker) {
      if (disposed || !enabled() || worker.id > limit() || tokens().length >= limit() || Date.now() < cooldownUntil) return null;
      const batch = candidates().slice(0, 4);
      if (!batch.length) return null;
      const token = {
        batch,
        generation,
        workerId: worker.id,
        startedAt: performance.now(),
        t0: Math.min(...batch.map((c) => c.a)),
        t1: Math.max(...batch.map((c) => c.b)),
        controller: new AbortController()
      };
      for (const c of batch) reserved.add(c);
      worker.token = token;
      return token;
    }
    async function work(worker) {
      try {
        while (!disposed && worker.id <= limit()) {
          const token = claim(worker);
          if (!token) break;
          dbg("翻译开始", "#" + worker.id, token.batch.length + "句", `[${token.t0.toFixed(1)},${token.t1.toFixed(1)}]`);
          const attempt = timing.start();
          let outcome = "cancelled";
          try {
            const zh = await translate({ batch: token.batch, signal: token.controller.signal, workerId: worker.id });
            if (disposed || token.generation !== generation || token.controller.signal.aborted) continue;
            if (!Array.isArray(zh) || zh.length !== token.batch.length || zh.some((s) => typeof s !== "string" || !s.trim())) {
              throw new Error("译文数量/格式不符");
            }
            outcome = "success";
            token.batch.forEach((c, i) => {
              c.z = zh[i].trim();
              retries.delete(c);
            });
            last = { kind: "success", count: token.batch.length, ms: performance.now() - token.startedAt, at: Date.now() };
            if (Date.now() >= cooldownUntil) rateFailures = 0;
            dbg("翻译完成", "#" + worker.id, token.batch.length + "句", Math.round(last.ms) + "ms");
            onCommit(token.batch);
          } catch (cause) {
            const e = asError(cause);
            if (disposed || token.generation !== generation || token.controller.signal.aborted) continue;
            outcome = "failed";
            if (e.name !== "ProviderChangedError") {
              for (const c of token.batch) {
                const count = (retries.get(c)?.count || 0) + 1;
                retries.set(c, { count, at: Date.now() + count * 1500 });
              }
              if (e?.status === 429 || /HTTP\s*429\b|RateLimit|TooManyRequests/i.test(`${e?.name} ${e?.message}`)) {
                cooldownUntil = Math.max(cooldownUntil, Date.now() + Math.min(3e4, 2e3 * 2 ** Math.min(rateFailures++, 4)));
              }
              error = {
                message: e.message || String(e),
                at: Date.now(),
                t0: token.t0,
                t1: token.t1,
                ms: performance.now() - token.startedAt
              };
              last = { kind: "failed", count: token.batch.length, ms: error.ms, at: error.at };
              dbgWarn("翻译失败", "#" + worker.id, error.message, "最多重试2次");
            }
            onError(e);
          } finally {
            attempt.finish(outcome);
            for (const c of token.batch) reserved.delete(c);
            if (worker.token === token) worker.token = null;
            wake();
          }
        }
      } finally {
        worker.running = false;
      }
    }
    function wake() {
      if (disposed || pumping) return;
      pumping = true;
      try {
        for (const worker of workers) {
          if (worker.id > limit() || tokens().length >= limit()) break;
          if (worker.running) continue;
          worker.running = true;
          void work(worker);
        }
      } finally {
        pumping = false;
      }
    }
    function cancelAll() {
      generation++;
      for (const token of tokens()) token.controller.abort();
    }
    function seek(at = time(), nearSec = 24) {
      for (const token of tokens()) {
        if (token.controller.signal.aborted) continue;
        if (token.batch.some((c) => c.b > at && c.a < at + nearSec)) continue;
        token.controller.abort();
        last = {
          kind: "cancelled",
          count: token.batch.length,
          ms: performance.now() - token.startedAt,
          at: Date.now(),
          message: "跳转后取消旧位置翻译"
        };
        dbg("跳转：取消旧翻译", "#" + token.workerId, `[${token.t0.toFixed(1)},${token.t1.toFixed(1)}]`);
      }
      wake();
    }
    function inflights() {
      return tokens().map((token) => ({
        workerId: token.workerId,
        t0: token.t0,
        t1: token.t1,
        count: token.batch.length,
        elapsedMs: performance.now() - token.startedAt,
        ...token.controller.signal.aborted ? { cancelled: true } : {}
      }));
    }
    function pending2() {
      const t = time();
      return getCues().filter((c) => !c.z && c.b > t && (retries.get(c)?.count || 0) < 3).length;
    }
    function status() {
      const jobs = inflights();
      return {
        active: jobs.length,
        concurrency: limit(),
        inflights: jobs,
        inflight: jobs.find((j) => !j.cancelled) || null,
        pending: pending2(),
        last,
        error,
        cooldownMs: Math.max(0, cooldownUntil - Date.now())
      };
    }
    const timer = setInterval(wake, 500);
    timer.unref?.();
    return {
      wake,
      seek,
      cancelAll,
      status,
      inflights,
      pending: pending2,
      timing: () => timing.snapshot(),
      resetRetries() {
        retries = /* @__PURE__ */ new WeakMap();
        cooldownUntil = 0;
        rateFailures = 0;
      },
      clearHistory() {
        last = null;
        error = null;
      },
      dispose() {
        disposed = true;
        clearInterval(timer);
        cancelAll();
      }
    };
  }

  // src/capture-main.ts
  function bootCapture() {
    if (window.__pretransBooted) {
      return window.__pretransVersion === VERSION && window.__pretransInitialized === true ? { ok: true, already: true, version: VERSION } : { ok: false, error: "存在旧版或未完成启动的脚本，请停用旧①②并刷新页面" };
    }
    window.__pretransBooted = true;
    window.__pretransVersion = VERSION;
    installClient();
    console.info("[pretrans] TypeScript " + VERSION + " 已加载");
    let overlay;
    let epoch = 0;
    let active = null;
    let mtPool;
    const progress = createProgress();
    let recognitionHeld = false;
    let providerConfig = null;
    let providerLoad = null;
    let providerReloadQueued = false;
    let lastProviderFetch = 0;
    let asrConfigError = "";
    let mtConfigError = "";
    let providerStatus = "正在读取接口设置";
    const legacyProviderConfig = { server: CFG.server, llmModel: CFG.llmModel };
    const staged = [];
    let stagedBytes = 0;
    let drainingStaged = false;
    const time = () => {
      const v = pickVideo();
      return v && Number.isFinite(v.currentTime) ? v.currentTime : 0;
    };
    const abortError2 = () => Object.assign(new Error("视频源已改变"), { name: "AbortError" });
    function liveBindingMatches() {
      const v = pickVideo();
      return !!active && v === active.video && getVideoSourceId(v) === active.sourceId;
    }
    const progressState = () => progress.snapshot(time(), CFG.translate);
    function processedEnd() {
      return progressState().asrDisplayEnd;
    }
    function shouldRecognize({ job, inflight = [] } = {}) {
      if (!providerConfig || asrConfigError) return false;
      if (!CFG.translate) {
        recognitionHeld = false;
        return true;
      }
      const t = time(), state = progress.snapshot(t, true);
      const previous = recognitionHeld;
      const backlog = Math.max(state.gap, state.backlog);
      if (recognitionHeld && backlog <= CFG.asrLeadLowSec) recognitionHeld = false;
      else if (!recognitionHeld && backlog >= CFG.asrLeadHighSec) recognitionHeld = true;
      const reserved = progress.projected(state, inflight, t);
      const projected = job ? progress.projected(state, [...inflight, job], t) : reserved;
      const existingEnd = Math.max(state.asrEnd, ...state.originals.map(([, b]) => b), ...inflight.map((j) => j.t1));
      const repairsGap = job && job.t0 <= state.asrEnd + 0.1 && job.t1 <= existingEnd + 0.1;
      const capacity = projected <= CFG.asrLeadHighSec + 0.1;
      if (previous !== recognitionHeld) dbg(recognitionHeld ? "原文领先中文过多，暂缓领桶" : "中文追上，恢复领桶", backlog.toFixed(1) + "s");
      return !!repairsGap || !recognitionHeld && capacity;
    }
    function mtStatus() {
      return { ...mtPool.status(), enabled: CFG.translate, configError: mtConfigError };
    }
    function cancelUnneededTranslation(t) {
      mtPool.seek(t, CFG.bucketSec);
    }
    function drainMt() {
      mtPool?.wake();
    }
    function resetSession(clearCues = true) {
      epoch++;
      mtPool?.cancelAll();
      batcher.clearAll();
      recognitionHeld = false;
      if (clearCues) {
        progress.clear();
        mtPool?.clearHistory();
        mtPool?.resetRetries();
        overlay?.clearCues();
      }
    }
    const batcher = createBatcher({
      cfg: CFG,
      getTime: time,
      onError: (e) => {
        if (e.name === "ProviderConfigError") {
          asrConfigError = e.message;
          overlay?.status("识别已暂停：" + e.message + "；请打开接口设置");
        } else if (e.name === "ProviderChangedError") void loadProviders(true);
      },
      canSchedule: shouldRecognize,
      onBatch: async (job) => {
        syncBinding();
        if (job.signal.aborted) throw abortError2();
        const version = epoch;
        const config = providerConfig;
        if (!config) throw new Error("接口设置尚未加载");
        const stamp = performance.now();
        if (!active || !job.parts.length) throw new Error("没有可识别的音频");
        const sourceId = active.sourceId;
        const trackId = active.trackId;
        if (job.parts.some((p) => p.sourceId !== sourceId || p.trackId !== trackId)) throw new Error("音频源/轨道不一致，未发送");
        const chunks = [];
        const init = job.parts[0].init;
        if (init?.byteLength) chunks.push(init);
        if (/mp4/i.test(job.mime) && !init?.byteLength) throw new Error("缺少音轨初始化段，请刷新视频页面");
        chunks.push(...job.parts.map((p) => p.bytes));
        const size = chunks.reduce((n, p) => n + p.byteLength, 0);
        const buf = new Uint8Array(size);
        let pos = 0;
        for (const p of chunks) {
          buf.set(p, pos);
          pos += p.byteLength;
        }
        const base = job.parts[0].t0;
        overlay.status(getBridgeStatus().ready ? "识别中（若弹出跨域授权请选择允许）" : "等待网络模块，尚未发送音频");
        const res = await rpc("asr", {
          providerRevision: config.revision,
          lang: CFG.lang,
          mime: job.mime,
          buf: buf.buffer
        }, [buf.buffer], 18e4, { signal: job.signal });
        syncBinding();
        if (version !== epoch || job.signal.aborted || !liveBindingMatches()) throw abortError2();
        if (!res || typeof res !== "object" || !Array.isArray(res.words) && !Array.isArray(res.segments)) {
          throw new Error("识别结果缺少时间戳，未标记处理成功");
        }
        const records = Array.isArray(res.words) && res.words.length ? res.words : Array.isArray(res.segments) ? res.segments : [];
        if (!records.length && typeof res.text === "string" && res.text.trim()) throw new Error("有识别文本但没有时间戳，未标记处理成功");
        if (records.some((r) => !r || !Number.isFinite(r.start) || !Number.isFinite(r.end) || r.end < r.start || typeof ("word" in r ? r.word : r.text) !== "string")) throw new Error("识别时间戳无效，未标记处理成功");
        const cues = buildCues(res, base, job.t0, job.t1, CFG, job.final);
        const references = overlay.replaceByRange(cues, job.t0, job.t1, job.t1 - job.t0);
        progress.record(job.t0, job.t1, references);
        progress.prune(time());
        dbg(
          "识别完成",
          `[${job.t0.toFixed(1)},${job.t1.toFixed(1)}]`,
          Math.round(performance.now() - stamp) + "ms",
          cues.length ? cues.length + "句" : "无语音"
        );
        overlay.status(cues.length ? "+" + cues.length + "句" : "无语音（已处理）");
        const jobs = window.__ptJobs = window.__ptJobs || [];
        jobs.push({ t0: job.t0, t1: job.t1, ms: Math.round(performance.now() - stamp), n: cues.length });
        if (jobs.length > 100) jobs.shift();
        void drainMt();
      }
    });
    mtPool = createTranslationPool({
      getCues: () => overlay?.cues || [],
      getTime: time,
      getConcurrency: () => CFG.mtConcurrency,
      enabled: () => CFG.translate && !!providerConfig && !mtConfigError && !!overlay && liveBindingMatches(),
      translate: async ({ batch, signal }) => {
        const version = epoch;
        const config = providerConfig;
        if (!config) throw new Error("接口设置尚未加载");
        const zh = await rpc("mt", {
          providerRevision: config.revision,
          target: CFG.target,
          texts: batch.map((c) => c.o)
        }, null, 3e4, { signal });
        syncBinding();
        if (version !== epoch || signal.aborted || !CFG.translate || !liveBindingMatches()) throw abortError2();
        return zh;
      },
      onCommit: () => overlay.invalidate(),
      onError: (e) => {
        if (e.name === "ProviderChangedError") {
          mtConfigError = "接口设置已变更，正在重新加载";
          void loadProviders(true);
          return;
        }
        if (e.name === "ProviderConfigError") mtConfigError = e.message;
        overlay.invalidate();
      }
    });
    async function loadProviders(force = false) {
      if (providerLoad) {
        if (force) providerReloadQueued = true;
        return providerLoad;
      }
      if (!force && Date.now() - lastProviderFetch < 2e3) return;
      lastProviderFetch = Date.now();
      providerLoad = (async () => {
        try {
          const next = await rpc("providers", { action: "get", legacy: legacyProviderConfig }, null, 1e4);
          if (!next || !Number.isSafeInteger(next.revision) || !next.asr?.baseUrl || !next.asr.model || !next.mt?.baseUrl || !next.mt.model) throw new Error("接口设置返回格式无效");
          const firstLoad = !providerConfig;
          const asrChanged = providerConfig && (JSON.stringify(next.asr) !== JSON.stringify(providerConfig.asr) || next.asrConfigVersion !== providerConfig.asrConfigVersion);
          const mtChanged = providerConfig && (JSON.stringify(next.mt) !== JSON.stringify(providerConfig.mt) || next.mtConfigVersion !== providerConfig.mtConfigVersion);
          const accessChanged = providerConfig && (next.accessMode !== providerConfig.accessMode || next.allowedOrigins.includes(window.location.origin) !== providerConfig.allowedOrigins.includes(window.location.origin));
          const changed2 = !!providerConfig && !!(asrChanged || mtChanged || accessChanged);
          if (changed2) {
            epoch++;
            batcher.cancelCurrent();
            mtPool?.cancelAll();
            mtPool.resetRetries();
            dbg("接口设置已更新", "ASR=" + next.asr.model, "翻译=" + next.mt.model);
          }
          providerConfig = next;
          CFG.asrModel = next.asr.model;
          CFG.asrBaseUrl = next.asr.baseUrl;
          CFG.asrConcurrency = next.asr.concurrency || 1;
          CFG.llmModel = next.mt.model;
          CFG.mtBaseUrl = next.mt.baseUrl;
          CFG.mtEngine = "openai";
          CFG.mtConcurrency = next.mt.concurrency || 1;
          if (firstLoad || changed2) {
            const authorized = next.accessMode === "all" || next.allowedOrigins.includes(window.location.origin);
            const permissionMessage = "请打开“识别与翻译服务”，选择服务与网站使用范围后应用";
            asrConfigError = authorized ? "" : permissionMessage;
            mtConfigError = authorized ? "" : permissionMessage;
            mtPool.clearHistory();
            providerStatus = authorized ? "OpenAI兼容接口已配置" : permissionMessage;
            overlay?.status(providerStatus);
          } else if (mtConfigError === "接口设置已变更，正在重新加载") {
            mtConfigError = "";
          }
          batcher.reset();
          void drainMt();
        } catch (reason) {
          const e = asError(reason);
          providerStatus = "无法读取接口设置：" + e.message;
          dbgWarn("接口设置", e.message);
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
        await rpc("providers", { action: "open", legacy: legacyProviderConfig }, null, 1e4);
        overlay?.status("已打开识别与翻译服务");
      } catch (e) {
        overlay?.status("无法打开接口设置：" + asError(e).message);
      }
    }
    function configChanged(kind) {
      if (kind === "translate") {
        if (!CFG.translate) mtPool?.cancelAll();
        recognitionHeld = false;
        batcher.reset();
      }
      if (kind === "providers") {
        void openProviders();
        return;
      }
      if (kind === "lang") {
        epoch++;
        batcher.cancelCurrent();
        mtPool?.cancelAll();
        mtPool.resetRetries();
        asrConfigError = "";
        mtConfigError = "";
        overlay.status("设置已变更，后续请求使用新设置");
      }
      void drainMt();
    }
    overlay = createOverlay(CFG, {
      pending: () => batcher.pending(),
      processed: processedEnd,
      inflight: () => getBridgeStatus().ready ? batcher.inflight() : null,
      inflights: () => getBridgeStatus().ready ? batcher.inflights() : [],
      asrPoolStatus: () => batcher.stats(),
      progressState,
      timing: () => ({ asr: batcher.timing(), mt: mtPool.timing() }),
      pendingMt: () => CFG.translate ? mtPool.pending() : 0,
      onSeek: () => {
        syncBinding();
        cancelUnneededTranslation(time());
        batcher.reset();
        void drainMt();
      },
      translationStatus: mtStatus,
      recognitionPolicy: () => ({
        held: recognitionHeld,
        high: CFG.asrLeadHighSec,
        low: CFG.asrLeadLowSec,
        error: asrConfigError,
        loading: !providerConfig,
        reservedGap: progress.projected(progressState(), batcher.inflights().filter((j) => !j.cancelled), time())
      }),
      providerStatus: () => ({ status: providerStatus, config: providerConfig }),
      onConfigChange: configChanged,
      onClear: () => {
        mtPool.cancelAll();
        mtPool.resetRetries();
        mtPool.clearHistory();
        progress.clear();
        recognitionHeld = false;
      },
      sourceLabel: () => active ? active.sourceId + "/" + (active.trackId || "等待音轨") : "等待MSE源",
      bridgeStatus: getBridgeStatus
    });
    function accept(chunk) {
      if (!active || !liveBindingMatches() || chunk.sourceId !== active.sourceId || chunk.trackId !== active.trackId || chunk.mime !== active.mime) return false;
      batcher.push(chunk);
      return true;
    }
    function syncBinding() {
      const v = pickVideo();
      const sourceId = v && getVideoSourceId(v);
      if (!v || !sourceId) {
        if (active && (v !== active.video || (v?.src || v?.currentSrc || "") !== active.url || v?.srcObject !== active.object)) {
          resetSession();
          active = null;
          dbg("主视频正在换源，等待新关联");
        }
        return;
      }
      const info = getSourceInfo(sourceId);
      if (!info) return;
      const tracks = info.tracks || [];
      const audio = tracks.filter((t) => t.kind === "audio" || /^audio\//i.test(t.mime));
      const pool = audio.length ? audio : tracks;
      const bound = active;
      const prior = bound?.sourceId === sourceId && pool.find((t) => t.trackId === bound.trackId);
      const track = prior || pool[0];
      const changed2 = active && (active.video !== v || active.sourceId !== sourceId);
      if (changed2 && active) {
        resetSession();
        dbgWarn("切换主视频", active.sourceId + " → " + sourceId);
      }
      const trackChanged = !changed2 && active && (active.trackId !== (track?.trackId || null) || active.mime !== (track?.mime || ""));
      if (trackChanged) {
        resetSession(false);
        dbg("切换音轨/编码", track?.trackId || "等待新轨", track?.mime || "");
      }
      if (!active || changed2) dbg("绑定主视频", sourceId);
      active = { video: v, sourceId, trackId: track?.trackId || null, mime: track?.mime || "", url: v.src || v.currentSrc || "", object: v.srcObject };
      if (!drainingStaged && active.trackId) {
        drainingStaged = true;
        for (let i = 0; i < staged.length; ) {
          const c = staged[i];
          if (c.sourceId === sourceId) {
            staged.splice(i, 1);
            stagedBytes -= c.bytes.byteLength;
            accept(c);
          } else i++;
        }
        drainingStaged = false;
      }
    }
    installCapture((chunk) => {
      syncBinding();
      if (accept(chunk)) return;
      if (active?.sourceId === chunk.sourceId && active.trackId) return;
      staged.push(chunk);
      stagedBytes += chunk.bytes.byteLength;
      while (staged.length > 64 || stagedBytes > 16 * 1048576) {
        const oldest = staged.shift();
        if (oldest) stagedBytes -= oldest.bytes.byteLength;
      }
    }, () => syncBinding());
    document.addEventListener("ended", (e) => {
      if (e.target === active?.video) batcher.flush();
    }, true);
    let lastBridge = "";
    const timer = setInterval(() => {
      syncBinding();
      void drainMt();
      if (!providerConfig) void loadProviders();
      const bridge = getBridgeStatus();
      const state = bridge.ready ? "ready" : bridge.error || "waiting";
      if (state !== lastBridge) {
        lastBridge = state;
        if (bridge.ready) {
          void loadProviders();
          dbg(bridge.mode === "direct" ? "网络模块直连成功" : "网络模块握手成功", bridge.version);
          overlay.status("网络模块已连接");
        } else overlay.status(bridge.error || "等待网络模块启动，尚未发送音频");
      }
    }, 500);
    timer.unref?.();
    rpc("ping", {}, null, 1e4).then(() => loadProviders(true)).catch((reason) => {
      const e = asError(reason);
      if (getBridgeStatus().ready) return;
      dbgWarn("网络端未就绪", e.message);
      overlay.status("⚠ " + e.message);
    });
    window.addEventListener("message", (event) => {
      const data = event.data;
      if (!isLocalMessage(event) || typeof data !== "object" || data === null || !("ch" in data) || data.ch !== CHANNEL || !("dir" in data) || data.dir !== "providers-changed") return;
      void loadProviders(true);
    });
    window.addEventListener("focus", () => void loadProviders());
    window.__pt = overlay;
    window.__ptb = batcher;
    window.__ptmt = { status: () => mtPool.status() };
    window.__pretransInitialized = true;
    return { ok: true, version: VERSION };
  }

  // src/api.ts
  function namedError(message, name) {
    const error = new Error(message);
    error.name = name;
    return error;
  }
  function abortError(signal) {
    return signal && signal.reason instanceof Error ? signal.reason : namedError("请求已取消", "AbortError");
  }
  function providerError(message) {
    return namedError(message, "ProviderConfigError");
  }
  function isLoopback(hostname) {
    return hostname === "localhost" || hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(hostname);
  }
  function httpUrl(value) {
    let url;
    try {
      url = new URL(value);
    } catch (_) {
      throw providerError("服务地址不是有效 URL");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") throw providerError("仅允许 http(s) 服务地址");
    if (url.username || url.password || url.search || url.hash || /[?#]/.test(value)) {
      throw providerError("服务地址禁止包含用户名、密码、query 或 hash；密钥请单独填写");
    }
    return url.href;
  }
  function openAIEndpoint(base, kind) {
    const paths = {
      asr: "/audio/transcriptions",
      mt: "/chat/completions",
      "audio/transcriptions": "/audio/transcriptions",
      "chat/completions": "/chat/completions"
    };
    const suffix = Object.prototype.hasOwnProperty.call(paths, kind) ? paths[kind] : null;
    if (!suffix) throw providerError("未知 OpenAI 接口类型");
    if (typeof base !== "string" || !base.trim()) throw providerError("服务地址不能为空");
    const url = new URL(httpUrl(base.trim()));
    let path = url.pathname.replace(/\/+$/, "");
    const existing = ["/audio/transcriptions", "/chat/completions"].find((item) => path.endsWith(item));
    if (existing) path = path.slice(0, -existing.length);
    if (!path) path = "/v1";
    url.pathname = path + suffix;
    return url.href;
  }
  function authorization(p, url) {
    if (p.apiKey == null || p.apiKey === "") return {};
    if (typeof p.apiKey !== "string" || !p.apiKey.trim() || /[\r\n]/.test(p.apiKey)) {
      throw providerError("API Key 格式无效");
    }
    const target = new URL(url);
    if (target.protocol !== "https:" && !isLoopback(target.hostname)) {
      throw providerError("携带 API Key 的请求必须使用 HTTPS（本机 loopback 除外）");
    }
    return { Authorization: "Bearer " + p.apiKey.trim() };
  }
  function httpError(status) {
    const help = {
      400: "请求参数不兼容，请核对模型、音频格式、verbose_json 和时间戳支持",
      401: "认证失败，请核对 API Key",
      403: "无权访问，请核对 API Key 权限和模型访问权限",
      404: "接口或模型不存在，请核对服务地址、实际 endpoint 和模型名",
      429: "请求过于频繁或额度不足，请稍后重试并检查配额"
    };
    const message = "HTTP " + status + "：" + (help[status] || "服务请求失败，请检查服务状态");
    return [400, 401, 403, 404].includes(status) ? providerError(message) : new Error(message);
  }
  function parseJSON(text2, label) {
    try {
      return JSON.parse(text2);
    } catch (_) {
      throw new Error(label + "响应不是有效 JSON");
    }
  }
  function request(opts) {
    return new Promise((resolve, reject) => {
      const signal = opts.signal;
      if (signal && signal.aborted) return reject(abortError(signal));
      let url;
      try {
        url = httpUrl(opts.url);
      } catch (error) {
        return reject(error);
      }
      const timeout = opts.timeout == null ? 18e4 : opts.timeout;
      if (!Number.isFinite(timeout) || timeout <= 0) return reject(namedError("请求超时", "TimeoutError"));
      let settled = false;
      let cancelled = false;
      let xhr;
      let timer;
      const controller2 = new AbortController();
      const finish = (error, value = "") => {
        if (settled) return false;
        settled = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
        if (error) reject(error);
        else resolve(value);
        return true;
      };
      const cancel2 = (error) => {
        if (!finish(error)) return;
        cancelled = true;
        controller2.abort(error);
        if (isRecord(xhr) && typeof xhr.abort === "function") {
          try {
            xhr.abort();
          } catch (_) {
          }
        }
      };
      const onAbort = () => cancel2(abortError(signal));
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => cancel2(namedError("请求超时", "TimeoutError")), timeout);
      if (signal && signal.aborted) return onAbort();
      try {
        if (typeof GM_xmlhttpRequest === "function") {
          xhr = GM_xmlhttpRequest({
            method: opts.method || "GET",
            url,
            headers: opts.headers,
            data: opts.data,
            timeout: Math.max(1, Math.ceil(timeout)),
            anonymous: true,
            redirect: "error",
            // Managers that support redirect:'error' reject before forwarding credentials.
            // finalUrl is supplementary detection ONLY: it cannot undo a leaked redirect.
            onredirect: () => cancel2(providerError("服务重定向已拒绝，请填写最终接口地址")),
            onload: (response) => {
              if (!isRecord(response) || typeof response.status !== "number" || !Number.isFinite(response.status) || typeof response.responseText !== "string" || response.finalUrl !== void 0 && typeof response.finalUrl !== "string") {
                finish(new Error("服务响应协议无效"));
                return;
              }
              const r = {
                status: response.status,
                responseText: response.responseText,
                ...typeof response.finalUrl === "string" ? { finalUrl: response.finalUrl } : {}
              };
              if (r.finalUrl) {
                try {
                  if (new URL(httpUrl(r.finalUrl)).origin !== new URL(url).origin) {
                    return finish(providerError("服务响应跨源重定向，请填写最终接口地址"));
                  }
                } catch (_) {
                  return finish(providerError("服务响应地址无效或不安全"));
                }
              }
              if (r.status >= 200 && r.status < 300) finish(null, r.responseText);
              else finish(httpError(r.status));
            },
            onerror: () => finish(new Error("网络错误")),
            ontimeout: () => cancel2(namedError("请求超时", "TimeoutError")),
            onabort: () => finish(namedError("请求已取消", "AbortError"))
          });
          if (cancelled && isRecord(xhr) && typeof xhr.abort === "function") {
            try {
              xhr.abort();
            } catch (_) {
            }
          }
        } else {
          fetch(url, {
            method: opts.method || "GET",
            headers: opts.headers,
            body: opts.data,
            signal: controller2.signal,
            redirect: "error",
            credentials: "omit"
          }).then((r) => {
            if (!r.ok) {
              finish(httpError(r.status));
              return null;
            }
            return r.text();
          }).then(
            (text2) => {
              if (text2 !== null) finish(null, text2);
            },
            () => finish(new Error("网络请求失败（重定向已禁用），请检查服务地址和网络"))
          );
        }
      } catch (_) {
        finish(new Error("网络请求无法启动，请检查服务地址和网络权限"));
      }
    });
  }
  function budget(maxMs, options = {}) {
    const controller2 = new AbortController();
    const external = options.signal;
    let deadlineAt = Date.now() + maxMs;
    if (options.deadlineAt !== void 0) {
      if (!Number.isFinite(options.deadlineAt)) throw new TypeError("无效 deadlineAt");
      deadlineAt = Math.min(deadlineAt, options.deadlineAt);
    }
    if (options.timeoutMs !== void 0) {
      if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) throw new TypeError("无效 timeoutMs");
      deadlineAt = Math.min(deadlineAt, Date.now() + options.timeoutMs);
    }
    const onAbort = () => controller2.abort(abortError(external));
    if (external) {
      external.addEventListener("abort", onAbort, { once: true });
      if (external.aborted) onAbort();
    }
    const timer = setTimeout(() => controller2.abort(namedError("请求总预算超时", "TimeoutError")), Math.max(0, deadlineAt - Date.now()));
    return {
      signal: controller2.signal,
      remaining() {
        if (controller2.signal.aborted) throw abortError(controller2.signal);
        const left = deadlineAt - Date.now();
        if (left <= 0) {
          const error = namedError("请求总预算超时", "TimeoutError");
          controller2.abort(error);
          throw error;
        }
        return left;
      },
      dispose() {
        clearTimeout(timer);
        if (external) external.removeEventListener("abort", onAbort);
      }
    };
  }
  function strings(value, length, label = "译文") {
    if (!Array.isArray(value) || value.length !== length || Array.from(value).some((item) => typeof item !== "string" || !item.trim())) {
      throw new Error(label + "必须为非空字符串数组，且与输入数量严格一致");
    }
    const result = [];
    for (const item of value) {
      if (typeof item !== "string") throw new Error(label + "必须为字符串数组");
      result.push(item.trim());
    }
    return result;
  }
  function inputs(p) {
    if (!Array.isArray(p.texts) || !p.texts.length) throw new TypeError("texts 不能为空");
    return strings(p.texts, p.texts.length, "输入");
  }
  function validateASR(data) {
    if (!isRecord(data)) {
      throw providerError("ASR 响应必须包含 segments 或 words 时间戳（相对上传音频起点的秒数）");
    }
    if (data.text !== void 0 && typeof data.text !== "string") {
      throw providerError("ASR text 字段必须为字符串");
    }
    if (data.language !== void 0 && typeof data.language !== "string") {
      throw providerError("ASR language 字段必须为字符串");
    }
    const result = {};
    if (typeof data.text === "string") result.text = data.text;
    if (typeof data.language === "string") result.language = data.language;
    let hasArray = false;
    let count = 0;
    for (const field of ["segments", "words"]) {
      const records = data[field];
      if (records === void 0 || records === null) continue;
      if (!Array.isArray(records)) throw providerError("ASR " + field + " 时间戳字段必须为数组");
      hasArray = true;
      if (field === "segments") result.segments = [];
      else result.words = [];
      for (const raw of records) {
        const record = raw;
        const textField = field === "segments" ? "text" : "word";
        if (!isRecord(record) || typeof record.start !== "number" || typeof record.end !== "number" || !Number.isFinite(record.start) || !Number.isFinite(record.end) || record.start < 0 || record.end < record.start) {
          throw providerError("ASR 时间戳无效：需要非负、有限的相对秒数 start/end 和非空文本");
        }
        const text2 = record[textField];
        if (typeof text2 !== "string" || !text2.trim()) {
          throw providerError("ASR 时间戳无效：需要非负、有限的相对秒数 start/end 和非空文本");
        }
        if (field === "segments") result.segments?.push({ start: record.start, end: record.end, text: text2 });
        else result.words?.push({ start: record.start, end: record.end, word: text2 });
      }
      count += records.length;
    }
    if (!hasArray || !count && typeof data.text === "string" && data.text.trim()) {
      throw providerError("ASR 不支持所需时间戳：请核对模型、verbose_json、word/segment 支持；不能仅返回识别文本");
    }
    return result;
  }
  async function asr(p, options = {}) {
    const job = budget(18e4, options);
    try {
      job.remaining();
      const url = openAIEndpoint(p.server, "asr");
      const headers = authorization(p, url);
      const timestamps = p.timestamps === void 0 ? "word" : p.timestamps;
      if (timestamps !== "word" && timestamps !== "segment") throw providerError("ASR timestamps 仅支持 word 或 segment");
      const blob = new Blob([p.buf], { type: /mp4/i.test(p.mime || "") ? "audio/mp4" : "application/octet-stream" });
      const fd = new FormData();
      fd.append("file", blob, /mp4/i.test(p.mime || "") ? "clip.mp4" : "clip.ts");
      fd.append("model", p.model);
      fd.append("response_format", "verbose_json");
      if (timestamps === "word") fd.append("timestamp_granularities[]", "word");
      fd.append("timestamp_granularities[]", "segment");
      if (p.lang && p.lang !== "auto") fd.append("language", p.lang);
      const text2 = await request({
        method: "POST",
        url,
        headers,
        data: fd,
        timeout: job.remaining(),
        signal: job.signal
      });
      job.remaining();
      return validateASR(parseJSON(text2, "ASR"));
    } finally {
      job.dispose();
    }
  }
  function parseTranslations(content, count) {
    const clean = content.trim().replace(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i, "$1").trim();
    return strings(parseJSON(clean, "翻译内容"), count);
  }
  async function chat(p, messages2, job, maxTokens, stepMs) {
    const url = openAIEndpoint(p.server, "mt");
    const body = { model: p.model, max_tokens: maxTokens, stream: false, messages: messages2 };
    if (p.thinking && p.thinking !== "default") {
      if (!["disabled", "enabled"].includes(p.thinking)) throw providerError("thinking 仅支持 default、disabled、enabled");
      body.thinking = { type: p.thinking };
    }
    if (p.temperature !== void 0) {
      if (!Number.isFinite(p.temperature)) throw providerError("temperature 必须为有限数值");
      body.temperature = p.temperature;
    }
    const text2 = await request({
      method: "POST",
      url,
      headers: { "Content-Type": "application/json", ...authorization(p, url) },
      data: JSON.stringify(body),
      timeout: Math.min(job.remaining(), stepMs),
      signal: job.signal
    });
    job.remaining();
    const data = parseJSON(text2, "翻译");
    const choice = isRecord(data) && Array.isArray(data.choices) ? data.choices[0] : void 0;
    const message = isRecord(choice) ? choice.message : void 0;
    if (!isRecord(choice) || !isRecord(message) || typeof message.content !== "string" || !message.content.trim()) {
      if (isRecord(message) && message.reasoning_content) {
        throw providerError("模型只返回了 reasoning_content，没有最终 content；请在接口设置关闭模型思考模式，并确认输出预算留给最终译文。");
      }
      throw new Error("翻译响应缺少非空 message.content");
    }
    if (choice.finish_reason === "length") throw new Error("译文达到 token 上限，拒绝截断结果");
    return message.content;
  }
  function messages(p, texts) {
    return [
      {
        role: "system",
        content: "把每条字幕译成" + p.target + "（只输出译文，不要保留原文）。保持口语自然、术语一致、不合并句子、不加解释。只输出一维 JSON 非空字符串数组，长度必须与输入相同。"
      },
      { role: "user", content: JSON.stringify(texts) }
    ];
  }
  async function mt(p, options = {}) {
    const texts = inputs(p);
    const job = budget(3e4, options);
    try {
      const content = await chat(
        p,
        messages(p, texts),
        job,
        texts.length === 1 ? 256 : Math.min(1024, texts.length * 160),
        12e3
      );
      try {
        return parseTranslations(content, texts.length);
      } catch (_) {
        job.remaining();
        const out = [];
        for (let i = 0; i < texts.length; i++) {
          const stepMs = Math.max(1, Math.floor(job.remaining() / (texts.length - i)));
          const one = await chat(p, [
            { role: "system", content: "把用户给的这一条字幕译成" + p.target + "。只输出译文本身，不保留原文，不加解释，不输出JSON。" },
            { role: "user", content: texts[i] }
          ], job, 256, stepMs);
          const clean = one.trim();
          out.push(/^[\[{]/.test(clean) || /^```/.test(clean) ? parseTranslations(clean, 1)[0] : clean);
        }
        job.remaining();
        return strings(out, texts.length);
      }
    } finally {
      job.dispose();
    }
  }

  // src/profile-store.ts
  var STORE_KEY = "pretrans.profiles.v2";
  var LEGACY_KEY = "pretrans.providers.v1";
  var LOCAL_URL = "http://127.0.0.1:8000/v1";
  var ASR_MODEL = "deepdml/faster-whisper-large-v3-turbo-ct2";
  var MT_MODEL = "qwen2.5:1.5b";
  var inheritedDefaults;
  var queue = Promise.resolve();
  var idSequence = 0;
  function serialized(operation) {
    const result = queue.then(operation);
    queue = result.then(() => void 0, () => void 0);
    return result;
  }
  function failure(message) {
    return new Error(message);
  }
  function checkedOrigin(value) {
    if (typeof value !== "string") throw failure("网站须为完整 HTTP(S) origin。");
    let url;
    try {
      url = new URL(value);
    } catch {
      throw failure("网站须为完整 HTTP(S) origin。");
    }
    if (!["http:", "https:"].includes(url.protocol) || url.origin !== value) {
      throw failure("网站须为规范 HTTP(S) origin，不含路径、账号、查询参数或片段。");
    }
    return url.origin;
  }
  function checkedOrigins(value) {
    if (!Array.isArray(value)) throw failure("已授权网站列表无效。");
    return [...new Set(value.map((item) => checkedOrigin(item)))];
  }
  function checkedMode(value) {
    if (value !== "sites" && value !== "all") throw failure("网站访问模式无效。");
    return value;
  }
  function normalizeUrl(value) {
    if (typeof value !== "string" || /[\u0000-\u0020\u007f]/.test(value.trim()) || /[?#]/.test(value)) {
      throw failure("服务地址须为不带账号、查询参数或片段的 HTTP(S) URL。");
    }
    let url;
    try {
      url = new URL(value.trim());
    } catch {
      throw failure("服务地址不是有效的 HTTP(S) URL。");
    }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || /^https?:\/\/[^/]*@/i.test(value.trim())) {
      throw failure("服务地址须为不带账号的 HTTP(S) URL。");
    }
    let path = url.pathname.replace(/\/+$/, "").replace(/\/(audio\/transcriptions|chat\/completions)$/, "");
    if (!path) path = "/v1";
    url.pathname = path;
    return url.href.replace(/\/+$/, "");
  }
  function modelName(value) {
    if (typeof value !== "string" || !value.trim() || /[\u0000-\u001f\u007f-\u009f]/.test(value)) {
      throw failure("模型名不能为空或包含控制字符。");
    }
    return value.trim();
  }
  function checkedService(raw, asr2 = false) {
    if (!isRecord(raw)) throw failure("服务配置无效。");
    const baseUrl = normalizeUrl(raw.baseUrl);
    const model = modelName(raw.model);
    const apiKey = raw.apiKey === void 0 ? "" : raw.apiKey;
    if (typeof apiKey !== "string" || /[\u0000-\u0020\u007f-\u009f]/.test(apiKey)) {
      throw failure("密钥不能包含空白或控制字符。");
    }
    const url = new URL(baseUrl);
    if (apiKey && url.protocol !== "https:" && !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
      throw failure("带密钥的服务只允许 HTTPS 或本机 HTTP（127.0.0.1、localhost、::1）。");
    }
    const timestamps = raw.timestamps;
    if (asr2 && timestamps !== "segment" && timestamps !== "word") throw failure("请选择句级或词级时间戳。");
    const concurrency = raw.concurrency === void 0 ? 1 : raw.concurrency;
    if (typeof concurrency !== "number" || !Number.isInteger(concurrency) || concurrency < 1 || concurrency > 4) {
      throw failure((asr2 ? "ASR" : "翻译") + " 并发数须为 1、2、3 或 4。");
    }
    const thinking = raw.thinking === void 0 ? "default" : raw.thinking;
    if (!asr2 && thinking !== "default" && thinking !== "disabled" && thinking !== "enabled") throw failure("思考模式设置无效。");
    const result = { baseUrl, model, apiKey, concurrency };
    if (asr2 && (timestamps === "word" || timestamps === "segment")) result.timestamps = timestamps;
    if (!asr2 && (thinking === "default" || thinking === "disabled" || thinking === "enabled") && raw.thinking !== void 0) result.thinking = thinking;
    return result;
  }
  function checkedId(value) {
    if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(value)) throw failure("服务档案 ID 无效。");
    return value;
  }
  function checkedName(value) {
    if (typeof value !== "string" || !value.trim() || value.trim().length > 80 || /[\u0000-\u001f\u007f-\u009f]/.test(value)) {
      throw failure("服务名称不能为空，且不能超过 80 个字符或包含控制字符。");
    }
    return value.trim();
  }
  function checkedRevision(value, minimum = 0) {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) throw failure("配置版本无效。");
    return value;
  }
  function checkedProfiles(raw, kind, ids) {
    if (!Array.isArray(raw) || raw.length < 1 || raw.length > 32) throw failure("每类服务须保留 1 至 32 个档案。");
    return raw.map((item) => {
      if (!isRecord(item)) throw failure("服务档案无效。");
      const id = checkedId(item.id);
      if (ids.has(id)) throw failure("服务档案 ID 重复。");
      ids.add(id);
      return { id, name: checkedName(item.name), updatedAt: item.updatedAt === void 0 ? 0 : checkedRevision(item.updatedAt), service: kind === "asr" ? checkedService(item.service, true) : checkedService(item.service) };
    });
  }
  function checkedCatalog(raw) {
    if (!isRecord(raw) || raw.schemaVersion !== 2) throw failure("档案版本无效。");
    const ids = /* @__PURE__ */ new Set();
    const asrProfiles = checkedProfiles(raw.asrProfiles, "asr", ids);
    const mtProfiles = checkedProfiles(raw.mtProfiles, "mt", ids);
    const activeAsrId = checkedId(raw.activeAsrId), activeMtId = checkedId(raw.activeMtId);
    if (!asrProfiles.some((profile) => profile.id === activeAsrId) || !mtProfiles.some((profile) => profile.id === activeMtId)) {
      throw failure("当前使用的服务档案不存在。");
    }
    return {
      schemaVersion: 2,
      revision: checkedRevision(raw.revision, 1),
      accessMode: checkedMode(raw.accessMode),
      allowedOrigins: checkedOrigins(raw.allowedOrigins),
      activeAsrId,
      activeMtId,
      asrProfiles,
      mtProfiles
    };
  }
  function defaults(legacy2) {
    if (legacy2 !== void 0 && isRecord(legacy2)) {
      inheritedDefaults = {};
      if (typeof legacy2.server === "string") inheritedDefaults.server = legacy2.server;
      if (typeof legacy2.llmModel === "string") inheritedDefaults.llmModel = legacy2.llmModel;
    }
    const fallback = legacy2 ?? inheritedDefaults;
    let baseUrl = LOCAL_URL, model = MT_MODEL;
    try {
      if (fallback?.server) baseUrl = normalizeUrl(fallback.server);
    } catch {
    }
    try {
      if (fallback?.llmModel) model = modelName(fallback.llmModel);
    } catch {
    }
    return {
      schemaVersion: 2,
      revision: 0,
      accessMode: "sites",
      allowedOrigins: [],
      activeAsrId: "default-asr",
      activeMtId: "default-mt",
      asrProfiles: [{ id: "default-asr", name: "默认语音识别服务", updatedAt: 0, service: { baseUrl, model: ASR_MODEL, apiKey: "", timestamps: "word", concurrency: 1 } }],
      mtProfiles: [{ id: "default-mt", name: "默认翻译服务", updatedAt: 0, service: { baseUrl, model, apiKey: "", concurrency: 1 } }]
    };
  }
  async function getStored(key) {
    try {
      return await GM_getValue?.(key, null);
    } catch {
      throw failure("无法读取私有服务配置，请检查或更新油猴存储权限。");
    }
  }
  function requireStorage() {
    if (typeof GM_getValue !== "function" || typeof GM_setValue !== "function") {
      throw failure("无法保存：请更新脚本并授予 GM_getValue / GM_setValue 私有存储权限；不会使用 localStorage。");
    }
  }
  async function persist(value) {
    requireStorage();
    try {
      await GM_setValue?.(STORE_KEY, value);
    } catch {
      throw failure("私有服务配置保存失败，请检查油猴存储权限后重试。");
    }
  }
  async function load(legacy2) {
    if (typeof GM_getValue !== "function") return defaults(legacy2);
    const raw = await getStored(STORE_KEY);
    if (raw !== null && raw !== void 0) {
      try {
        return checkedCatalog(raw);
      } catch {
        throw failure("私有服务档案配置无效，请重新打开设置检查；不会覆盖已有配置。");
      }
    }
    const old = await getStored(LEGACY_KEY);
    if (old === null || old === void 0) return defaults(legacy2);
    let migrated;
    try {
      if (!isRecord(old)) throw failure("旧配置无效。");
      migrated = {
        schemaVersion: 2,
        revision: checkedRevision(old.revision, 1),
        accessMode: "sites",
        allowedOrigins: checkedOrigins(old.allowedOrigins === void 0 ? [] : old.allowedOrigins),
        activeAsrId: "legacy-asr",
        activeMtId: "legacy-mt",
        asrProfiles: [{ id: "legacy-asr", name: "原有语音识别服务", updatedAt: checkedRevision(old.revision, 1), service: checkedService(old.asr, true) }],
        mtProfiles: [{ id: "legacy-mt", name: "原有翻译服务", updatedAt: checkedRevision(old.revision, 1), service: checkedService(old.mt) }]
      };
    } catch {
      throw failure("旧私有服务配置无效，迁移失败；不会覆盖旧配置或密钥，请重新打开设置检查。");
    }
    await persist(migrated);
    return migrated;
  }
  function publicService(service) {
    const result = { baseUrl: service.baseUrl, model: service.model, concurrency: service.concurrency, hasKey: !!service.apiKey };
    if (service.timestamps !== void 0) result.timestamps = service.timestamps;
    if (service.thinking !== void 0) result.thinking = service.thinking;
    return result;
  }
  function publicCatalog(value) {
    const expose = (profile) => ({ id: profile.id, name: profile.name, updatedAt: profile.updatedAt ?? 0, service: publicService(profile.service) });
    return {
      schemaVersion: 2,
      revision: value.revision,
      accessMode: value.accessMode,
      allowedOrigins: value.allowedOrigins.slice(),
      activeAsrId: value.activeAsrId,
      activeMtId: value.activeMtId,
      asrProfiles: value.asrProfiles.map(expose),
      mtProfiles: value.mtProfiles.map(expose)
    };
  }
  function activeProfile(value, kind) {
    const profile = (kind === "asr" ? value.asrProfiles : value.mtProfiles).find((item) => item.id === (kind === "asr" ? value.activeAsrId : value.activeMtId));
    if (!profile) throw failure("当前使用的服务档案不存在。");
    return profile;
  }
  function checkExpected(value, expected) {
    if (checkedRevision(expected) !== value.revision) throw failure("配置已被其他操作修改，请重新打开设置后重试。");
    if (value.revision === Number.MAX_SAFE_INTEGER) throw failure("配置版本已达上限，无法保存。");
  }
  function checkedKind(kind) {
    if (kind !== "asr" && kind !== "mt") throw failure("服务类型无效。");
    return kind;
  }
  function newId(kind, value) {
    const ids = new Set([...value.asrProfiles, ...value.mtProfiles].map((profile) => profile.id));
    let id;
    do {
      id = `${kind}-${Date.now().toString(36)}-${(++idSequence).toString(36)}`;
    } while (ids.has(id));
    return id;
  }
  function publicProfileCatalog(legacy2) {
    return serialized(async () => publicCatalog(await load(legacy2)));
  }
  function resolveProviders(legacy2) {
    return serialized(async () => {
      const value = await load(legacy2);
      return {
        revision: value.revision,
        accessMode: value.accessMode,
        allowedOrigins: value.allowedOrigins.slice(),
        asr: checkedService(activeProfile(value, "asr").service, true),
        mt: checkedService(activeProfile(value, "mt").service)
      };
    });
  }
  function publicActiveProviders(legacy2) {
    return serialized(async () => {
      const value = await load(legacy2), asr2 = activeProfile(value, "asr"), mt2 = activeProfile(value, "mt");
      const asrService = checkedService(asr2.service, true);
      return {
        revision: value.revision,
        accessMode: value.accessMode,
        allowedOrigins: value.allowedOrigins.slice(),
        activeAsrName: asr2.name,
        activeMtName: mt2.name,
        activeAsrId: asr2.id,
        activeMtId: mt2.id,
        asrConfigVersion: `${asr2.id}:${asr2.updatedAt ?? 0}`,
        mtConfigVersion: `${mt2.id}:${mt2.updatedAt ?? 0}`,
        asr: { ...publicService(asrService), timestamps: asrService.timestamps },
        mt: publicService(mt2.service)
      };
    });
  }
  function isAllowed(origin, providers) {
    let canonical;
    try {
      canonical = checkedOrigin(origin);
    } catch {
      return false;
    }
    if (!isRecord(providers)) return false;
    if (providers.accessMode === "all") return true;
    if (providers.accessMode !== void 0 && providers.accessMode !== "sites") return false;
    return Array.isArray(providers.allowedOrigins) && providers.allowedOrigins.includes(canonical);
  }
  function saveProfile(kind, draft, expectedRevision, legacy2) {
    return serialized(async () => {
      requireStorage();
      checkedKind(kind);
      const previous = await load(legacy2);
      checkExpected(previous, expectedRevision);
      if (!isRecord(draft) || "apiKey" in draft) throw failure("服务档案输入无效：只能使用 enteredKey / clearKey 修改密钥。");
      if (draft.enteredKey !== void 0 && typeof draft.enteredKey !== "string") throw failure("新密钥无效。");
      if (draft.clearKey !== void 0 && typeof draft.clearKey !== "boolean") throw failure("清除密钥选项无效。");
      const list = kind === "asr" ? previous.asrProfiles : previous.mtProfiles;
      const id = draft.id === void 0 ? newId(kind, previous) : checkedId(draft.id);
      const existing = list.find((profile2) => profile2.id === id);
      if (draft.id !== void 0 && !existing) throw failure("服务档案不存在，请重新打开设置。");
      if (!existing && list.length >= 32) throw failure("每类服务最多保存 32 个档案。");
      const baseUrl = normalizeUrl(draft.baseUrl);
      const entered = draft.enteredKey ?? "", clear = draft.clearKey ?? false;
      if (clear && entered) throw failure("请勿同时填写新密钥和勾选清除密钥。");
      if (existing && existing.service.baseUrl !== baseUrl && !entered && !clear) {
        throw failure("服务地址已改变：必须重新输入密钥或勾选清除，不能把旧密钥自动发送到新地址。");
      }
      const raw = { baseUrl, model: draft.model, concurrency: draft.concurrency, timestamps: draft.timestamps, thinking: draft.thinking, apiKey: clear ? "" : entered || existing?.service.apiKey || "" };
      const profile = { id, name: checkedName(draft.name), updatedAt: previous.revision + 1, service: kind === "asr" ? checkedService(raw, true) : checkedService(raw) };
      const nextList = existing ? list.map((item) => item.id === id ? profile : item) : [...list, profile];
      const next = { ...previous, revision: previous.revision + 1, ...kind === "asr" ? { asrProfiles: nextList } : { mtProfiles: nextList } };
      await persist(next);
      return publicCatalog(next);
    });
  }
  function deleteProfile(kind, id, expectedRevision, legacy2) {
    return serialized(async () => {
      requireStorage();
      checkedKind(kind);
      checkedId(id);
      const previous = await load(legacy2);
      checkExpected(previous, expectedRevision);
      const list = kind === "asr" ? previous.asrProfiles : previous.mtProfiles;
      if (!list.some((profile) => profile.id === id)) throw failure("服务档案不存在，请重新打开设置。");
      if (list.length <= 1) throw failure("每类服务至少保留一个档案，不能删除最后一个。");
      if (id === (kind === "asr" ? previous.activeAsrId : previous.activeMtId)) throw failure("不能删除当前使用的服务档案，请先切换。");
      const nextList = list.filter((profile) => profile.id !== id);
      const next = { ...previous, revision: previous.revision + 1, ...kind === "asr" ? { asrProfiles: nextList } : { mtProfiles: nextList } };
      await persist(next);
      return publicCatalog(next);
    });
  }
  function applyProfiles(change, legacy2) {
    return serialized(async () => {
      requireStorage();
      if (!isRecord(change)) throw failure("应用设置无效。");
      const previous = await load(legacy2);
      checkExpected(previous, change.expectedRevision);
      const activeAsrId = checkedId(change.activeAsrId), activeMtId = checkedId(change.activeMtId);
      const accessMode = checkedMode(change.accessMode);
      if (!previous.asrProfiles.some((profile) => profile.id === activeAsrId) || !previous.mtProfiles.some((profile) => profile.id === activeMtId)) {
        throw failure("当前使用的服务档案不存在，请重新打开设置。");
      }
      if (change.allowOrigin !== void 0 && typeof change.allowOrigin !== "boolean") throw failure("网站授权选项无效。");
      const origin = change.origin === void 0 ? void 0 : checkedOrigin(change.origin);
      if (change.allowOrigin !== void 0 && origin === void 0) throw failure("未知网站不能修改授权。");
      let allowedOrigins = previous.allowedOrigins.slice();
      if (accessMode === "sites" && origin !== void 0 && change.allowOrigin !== void 0) {
        allowedOrigins = allowedOrigins.filter((item) => item !== origin);
        if (change.allowOrigin) allowedOrigins.push(origin);
      }
      const next = { ...previous, revision: previous.revision + 1, activeAsrId, activeMtId, accessMode, allowedOrigins };
      await persist(next);
      return publicCatalog(next);
    });
  }

  // src/provider-settings.css.ts
  var providerSettingsCss = `
:host{all:initial;color-scheme:dark}*{box-sizing:border-box}button,input,select{font:inherit}button,input:not([type=checkbox]),select{min-height:44px}button{cursor:pointer;border:1px solid #3b506d;border-radius:11px;padding:9px 14px;background:#20324d;color:#e6eefb}button:disabled{opacity:.45;cursor:not-allowed}button.primary{background:#3775ca;border-color:#6198e3;color:white}button.danger{color:#ffbdc4}button:focus-visible,input:focus-visible,select:focus-visible,summary:focus-visible{outline:3px solid #83baff;outline-offset:3px}.backdrop{position:absolute;inset:0;background:#030916a6;display:flex;justify-content:flex-end;align-items:stretch;padding:12px max(12px,env(safe-area-inset-right)) max(12px,env(safe-area-inset-bottom)) 12px}form{margin:0;background:#111d30;color:#e7effc;font:14px/1.6 system-ui,sans-serif;border:1px solid #334866;border-radius:20px;width:min(500px,100%);max-height:100%;overflow:auto;overscroll-behavior:contain;padding:20px;box-shadow:0 20px 80px #0008}header{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}h2{font-size:21px;line-height:1.3;margin:0 0 8px}p{margin:8px 0}small,.muted{color:#a9bdd8;overflow-wrap:anywhere}small{display:block}fieldset{border:1px solid #334866;border-radius:14px;padding:14px;min-width:0;margin:18px 0}legend{font-size:16px;font-weight:650;padding:0 7px}label{display:block;margin:10px 0}input:not([type=checkbox]),select{display:block;width:100%;min-width:0;margin-top:6px;padding:9px 11px;background:#0b1627;border:1px solid #435a7a;border-radius:9px;color:#eff5ff}input[type=checkbox]{accent-color:#70aaff;width:20px;height:20px;vertical-align:middle;margin:0 8px 0 0}.check{display:flex;align-items:center;min-height:44px}.row{display:flex;gap:8px;flex-wrap:wrap}.status{color:#94bdff;font-size:13px}.editor{margin-top:14px;padding-top:10px;border-top:1px solid #334866}.editor h3{font-size:16px;margin:6px 0}.error{color:#ffb5bc;white-space:pre-wrap;overflow-wrap:anywhere}.origin{overflow-wrap:anywhere;color:#d4e4fa}.footer{position:sticky;bottom:-20px;background:#111d30;padding:14px 0 4px;border-top:1px solid #334866;margin-top:18px}.footer button{width:100%}details{margin:12px 0;color:#b6c7df}summary{cursor:pointer;min-height:44px;display:flex;align-items:center}details p{font-size:13px} @media(orientation:portrait){.backdrop{align-items:flex-end;justify-content:center;padding:30px 0 0}form{width:min(680px,100%);max-height:94dvh;border-radius:22px 22px 0 0;padding-bottom:max(20px,env(safe-area-inset-bottom))}}
`;

  // src/provider-settings.ts
  var readProviders = resolveProviders;
  var publicProviders = publicActiveProviders;
  var kinds = ["asr", "mt"];
  var listeners = /* @__PURE__ */ new Set();
  var menuInstalled = false;
  var opening = false;
  var panel = null;
  function changed() {
    for (const listener of listeners) {
      try {
        listener();
      } catch {
      }
    }
    try {
      window.postMessage({ ch: CHANNEL, dir: "providers-changed" }, "*");
    } catch {
    }
  }
  function clearKeys(form) {
    for (const input2 of form.querySelectorAll('input[type="password"]')) input2.value = "";
  }
  function closePanel() {
    if (!panel) return;
    const previous = panel;
    panel = null;
    clearKeys(previous.form);
    previous.cleanup();
    previous.host.remove();
    try {
      previous.restore?.focus();
    } catch {
    }
  }
  function control(parent, tag, name, text2) {
    const el = document.createElement(tag);
    if (name && "name" in el) el.name = name;
    if (text2) el.textContent = text2;
    parent.appendChild(el);
    return el;
  }
  function button(parent, text2, action, actionName, kind) {
    const el = control(parent, "button", null, text2);
    el.type = "button";
    if (actionName) el.setAttribute("data-action", actionName);
    if (kind) el.setAttribute("data-kind", kind);
    el.addEventListener("click", action);
    return el;
  }
  function input(parent, name, title, value, type = "text") {
    const label = control(parent, "label", null, title);
    const el = control(label, "input", name);
    el.type = type;
    el.value = value;
    return el;
  }
  function select(parent, name, title, options, value) {
    const label = control(parent, "label", null, title);
    const el = control(label, "select", name);
    for (const [id, text2] of options) {
      const option = control(el, "option", null, text2);
      option.value = id;
    }
    el.value = value;
    return el;
  }
  function validOrigin(origin) {
    if (!origin) return void 0;
    try {
      const url = new URL(origin);
      return ["https:", "http:"].includes(url.protocol) && url.origin === origin ? origin : void 0;
    } catch {
      return void 0;
    }
  }
  function confirmAction(message) {
    return typeof confirm === "function" && confirm(message);
  }
  async function render(legacy2, requestedOrigin) {
    if (panel) {
      panel.form.focus();
      return;
    }
    const origin = validOrigin(requestedOrigin);
    let catalog = await publicProfileCatalog(legacy2);
    if (!document.body && !document.documentElement) throw new Error("页面尚未就绪。");
    const restore = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const host = document.createElement("div");
    host.setAttribute("data-pretrans-provider-panel", "typescript");
    host.tabIndex = -1;
    host.style.cssText = "position:fixed!important;inset:0!important;z-index:2147483647!important;";
    const root = host.attachShadow({ mode: "closed" });
    control(root, "style").textContent = providerSettingsCss;
    const backdrop = control(root, "div");
    backdrop.className = "backdrop";
    const form = control(backdrop, "form");
    form.tabIndex = -1;
    form.setAttribute("role", "dialog");
    form.setAttribute("aria-modal", "true");
    form.setAttribute("aria-label", "识别与翻译服务");
    let selected = { asr: catalog.activeAsrId, mt: catalog.activeMtId };
    let mode = catalog.accessMode;
    let allowOrigin = !!origin && catalog.allowedOrigins.includes(origin);
    let busy = false;
    let editor = null;
    let error;
    const profiles = (kind) => kind === "asr" ? catalog.asrProfiles : catalog.mtProfiles;
    const activeId = (kind) => kind === "asr" ? catalog.activeAsrId : catalog.activeMtId;
    const dirty = () => editor !== null && JSON.stringify(editor.draft()) !== editor.initial;
    const discard = () => !dirty() || confirmAction("尚有未保存的服务编辑，放弃这些修改？");
    const requestClose = () => {
      if (!busy && discard()) closePanel();
    };
    const showError2 = (message) => {
      error.textContent = message;
    };
    async function mutate(action, message) {
      if (busy) return;
      busy = true;
      showError2("");
      for (const el of form.querySelectorAll("button")) el.disabled = true;
      try {
        const next = await action();
        if (panel?.host !== host) return;
        const previousRevision = catalog.revision;
        catalog = next;
        for (const kind of kinds) if (!profiles(kind).some((profile) => profile.id === selected[kind])) selected[kind] = activeId(kind);
        clearKeys(form);
        editor = null;
        draw(message);
        form.focus();
        if (next.revision !== previousRevision) changed();
      } catch (reason) {
        showError2(asError(reason).message || "保存失败，请重试。");
      } finally {
        busy = false;
        for (const el of form.querySelectorAll("button")) el.disabled = false;
        refreshDeleteButtons();
      }
    }
    let deleteButtons = {};
    function refreshDeleteButtons() {
      for (const kind of kinds) {
        const el = deleteButtons[kind];
        if (el) el.disabled = busy || selected[kind] === activeId(kind) || profiles(kind).length <= 1;
      }
    }
    function beginEdit(kind, profile) {
      if (busy || !discard()) return;
      clearKeys(form);
      editor = null;
      draw("", { kind, profile });
      form.elements.namedItem(`${kind}-name`)?.focus();
    }
    function draw(message = "", editing) {
      clearKeys(form);
      form.replaceChildren();
      deleteButtons = {};
      const header = control(form, "header");
      const heading = control(header, "div");
      control(heading, "h2", null, "识别与翻译服务");
      control(heading, "small", null, "已保存服务可在此浏览器的不同网站使用");
      button(header, "关闭", requestClose, "close-panel").setAttribute("aria-label", "关闭识别与翻译服务");
      for (const kind of kinds) {
        const section = control(form, "fieldset");
        section.setAttribute("data-kind", kind);
        control(section, "legend", null, kind === "asr" ? "语音识别" : "字幕翻译");
        const chosen = select(section, `${kind}-profile`, "已保存配置", profiles(kind).map((profile) => [profile.id, profile.name]), selected[kind]);
        const status = control(section, "p");
        status.className = "status";
        const preview = control(section, "p");
        preview.className = "muted";
        preview.setAttribute("data-role", "service-preview");
        const updateStatus = () => {
          const active = profiles(kind).find((profile) => profile.id === activeId(kind));
          const chosenProfile = profiles(kind).find((profile) => profile.id === selected[kind]);
          status.textContent = `当前使用：${active?.name ?? "未选择"}${selected[kind] !== activeId(kind) ? " · 待应用" : ""}`;
          preview.textContent = chosenProfile ? `${kind === "asr" ? "语音" : "字幕"}将发送到：${chosenProfile.service.baseUrl} · 模型：${chosenProfile.service.model} · ${chosenProfile.service.hasKey ? "密钥已保存" : "未保存密钥"}` : "";
        };
        updateStatus();
        chosen.addEventListener("change", () => {
          if (busy) {
            chosen.value = selected[kind];
            return;
          }
          if (editor && !discard()) {
            chosen.value = selected[kind];
            return;
          }
          selected[kind] = chosen.value;
          if (editor) {
            clearKeys(form);
            editor = null;
            draw();
          } else {
            updateStatus();
            refreshDeleteButtons();
          }
        });
        const row = control(section, "div");
        row.className = "row";
        button(row, "新增", () => beginEdit(kind), "new-profile", kind);
        button(row, "编辑", () => beginEdit(kind, profiles(kind).find((profile) => profile.id === selected[kind])), "edit-profile", kind);
        const remove = button(row, "删除", () => {
          if (busy || selected[kind] === activeId(kind) || profiles(kind).length <= 1) return;
          if (!discard()) return;
          if (!confirmAction("删除此备用服务？此操作不可撤销。")) return;
          void mutate(() => deleteProfile(kind, selected[kind], catalog.revision, legacy2), "备用服务已删除。");
        }, "delete-profile", kind);
        remove.className = "danger";
        deleteButtons[kind] = remove;
        control(section, "small", null, "当前使用的服务不能删除，请先选另一个并应用；每类至少保留一个服务。");
        if (editing?.kind === kind) renderEditor(section, kind, editing.profile);
      }
      const access = control(form, "fieldset");
      control(access, "legend", null, "网站使用权限");
      const accessSelect = select(access, "access-mode", "访问模式", [["sites", "逐站授权"], ["all", "允许所有网站（便捷模式）"]], mode);
      accessSelect.addEventListener("change", () => {
        mode = accessSelect.value === "all" ? "all" : "sites";
        siteControls.hidden = mode === "all";
      });
      const siteControls = control(access, "div");
      siteControls.hidden = mode === "all";
      control(siteControls, "p", null, "当前播放页：" + (origin ?? "无有效 HTTP(S) 网站"));
      siteControls.lastElementChild?.classList.add("origin");
      const label = control(siteControls, "label", null, "允许当前播放页使用已选服务");
      label.className = "check";
      const checkbox = control(label, "input", "allow-origin");
      checkbox.type = "checkbox";
      checkbox.checked = allowOrigin;
      checkbox.disabled = !origin;
      checkbox.addEventListener("change", () => {
        allowOrigin = checkbox.checked;
      });
      control(access, "small", null, "访问模式与服务选择仅在点击“应用选择”后生效。切换模式会保留原有逐站授权。");
      control(access, "small", null, "便捷模式不再逐站确认，但任何打开的网站都可能触发服务调用并消耗额度；请为付费账号设置用量上限。油猴对API域名的跨域请求许可仍可能单独提示。");
      const help = control(form, "details");
      control(help, "summary", null, "使用说明");
      control(help, "p", null, "语音发送到识别服务，字幕文本发送到翻译服务。保存与预设均不会发起测试请求。仅在可信页面输入密钥；已授权网站可能利用脚本调用服务，私有存储不代表能抵抗恶意网页。");
      control(help, "p", null, "本机地址指当前设备；手机访问电脑服务请填写电脑 IP。URL 支持 API 根或完整 endpoint。跨站保存不会自动授权其他网站。");
      error = control(form, "p");
      error.className = "error";
      error.setAttribute("role", "status");
      error.textContent = message;
      const footer = control(form, "div");
      footer.className = "footer";
      const apply = control(footer, "button", null, "应用选择");
      apply.type = "submit";
      apply.className = "primary";
      apply.setAttribute("data-action", "apply-profiles");
      control(footer, "small", null, "应用上方所选服务与网站权限；不会保存尚未保存的服务编辑。");
      refreshDeleteButtons();
    }
    function renderEditor(section, kind, profile) {
      const container = control(section, "div");
      container.className = "editor";
      container.setAttribute("data-kind", kind);
      const editingActive = profile?.id === activeId(kind);
      control(container, "h3", null, profile ? "编辑服务" : "新增备用服务");
      control(container, "small", null, editingActive ? "正在使用的服务，保存修改后会更新后续请求。切换服务仍需“应用选择”。" : "保存服务仅存为备用，不会自动切换当前使用的服务。");
      const name = input(container, `${kind}-name`, "服务名称", profile?.name ?? "");
      const presets = control(container, "div");
      presets.className = "row";
      const local = button(presets, "本机示例", () => preset("http://127.0.0.1:8000/v1", kind === "asr" ? "deepdml/faster-whisper-large-v3-turbo-ct2" : "qwen2.5:1.5b", "word"), "preset-local", kind);
      const official = button(presets, "OpenAI 官方", () => preset("https://api.openai.com/v1", kind === "asr" ? "whisper-1" : "gpt-4o-mini", "segment"), "preset-openai", kind);
      local.title = official.title = "仅预填表单，不请求、不保存";
      const url = input(container, `${kind}-url`, "API 地址", profile?.service.baseUrl ?? "http://127.0.0.1:8000/v1");
      const model = input(container, `${kind}-model`, "模型", profile?.service.model ?? (kind === "asr" ? "deepdml/faster-whisper-large-v3-turbo-ct2" : "qwen2.5:1.5b"));
      const concurrency = select(container, `${kind}-concurrency`, "并发数", ["1", "2", "3", "4"].map((value) => [value, value]), String(profile?.service.concurrency ?? 1));
      const timestamps = kind === "asr" ? select(container, "asr-timestamps", "时间戳粒度", [["segment", "句级"], ["word", "词级"]], profile?.service.timestamps ?? "word") : null;
      const thinking = kind === "mt" ? select(container, "mt-thinking", "思考模式", [["default", "跟随服务默认"], ["disabled", "关闭（兼容 DeepSeek thinking）"], ["enabled", "开启（服务须支持）"]], profile?.service.thinking ?? "default") : null;
      control(container, "small", null, profile?.service.hasKey ? "密钥已保存" : "未保存密钥");
      const key = input(container, `${kind}-key`, "API 密钥（可选，留空保持已存密钥）", "", "password");
      key.autocomplete = "new-password";
      key.spellcheck = false;
      key.placeholder = profile?.service.hasKey ? "已保存；留空保持" : "无需密钥可留空";
      const clearLabel = control(container, "label", null, "清除已保存密钥");
      clearLabel.className = "check";
      const clear = control(clearLabel, "input", `${kind}-clear`);
      clear.type = "checkbox";
      const help = control(container, "details");
      control(help, "summary", null, "服务参数帮助");
      control(help, "p", null, "地址改变后须重新输入密钥或勾选清除，不能自动转用旧密钥。带密钥仅允许 HTTPS 或本机 HTTP。本地 CPU 建议并发 1；云服务建议 2/3，注意配额。");
      control(help, "p", null, kind === "asr" ? "时间戳须由模型支持。OpenAI 示例 whisper-1 支持句级与词级；其他转录模型不保证兼容。" : "每批最多 4 条字幕，不等待凑满。字幕翻译建议关闭思考；仅支持 DeepSeek thinking 扩展的服务选择开启或关闭，其他服务保持默认。");
      function preset(baseUrl, modelName2, stamp) {
        url.value = baseUrl;
        model.value = modelName2;
        key.value = "";
        if (timestamps) timestamps.value = stamp;
      }
      const draft = () => ({ ...profile ? { id: profile.id } : {}, name: name.value, baseUrl: url.value, model: model.value, concurrency: Number(concurrency.value), enteredKey: key.value, clearKey: clear.checked, ...timestamps ? { timestamps: timestamps.value } : {}, ...thinking ? { thinking: thinking.value } : {} });
      editor = { kind, ...profile ? { id: profile.id } : {}, draft, initial: JSON.stringify(draft()) };
      const row = control(container, "div");
      row.className = "row";
      button(row, editingActive ? "保存当前服务修改" : "保存服务", () => {
        void mutate(() => saveProfile(kind, draft(), catalog.revision, legacy2), editingActive ? "当前服务修改已保存，后续请求将使用新参数。" : "服务已保存。选择备用服务后，点击“应用选择”切换。");
      }, "save-profile", kind).className = "primary";
      button(row, "取消编辑", () => {
        if (!busy && discard()) {
          editor = null;
          draw();
          form.focus();
        }
      }, "cancel-edit", kind);
    }
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (busy || !discard()) return;
      if (mode === "all" && catalog.accessMode !== "all" && !confirmAction("任何打开的网站都可利用此脚本调用已存服务，可能消耗额度。仅在信任环境启用")) {
        mode = "sites";
        const field = form.elements.namedItem("access-mode");
        if (field) {
          field.value = "sites";
          field.dispatchEvent(new Event("change"));
        }
        return;
      }
      void mutate(() => applyProfiles({ activeAsrId: selected.asr, activeMtId: selected.mt, accessMode: mode, ...origin ? { origin, allowOrigin } : {}, expectedRevision: catalog.revision }, legacy2), "选择已应用。");
    });
    form.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        requestClose();
      }
      if (event.key !== "Tab") return;
      const focusable = [...form.querySelectorAll('button,input,select,summary,[tabindex="0"]')].filter((el) => !("disabled" in el && el.disabled) && !el.closest("[hidden]"));
      if (!focusable.length) {
        event.preventDefault();
        form.focus();
        return;
      }
      const current = root.activeElement;
      if (event.shiftKey && (current === focusable[0] || current === form)) {
        event.preventDefault();
        focusable[focusable.length - 1]?.focus();
      } else if (!event.shiftKey && (current === focusable[focusable.length - 1] || current === form)) {
        event.preventDefault();
        focusable[0]?.focus();
      }
    });
    backdrop.addEventListener("click", (event) => {
      if (event.target === backdrop) requestClose();
    });
    const mount = () => (document.fullscreenElement || document.body || document.documentElement).appendChild(host);
    document.addEventListener("fullscreenchange", mount);
    panel = { host, form, restore, cleanup: () => document.removeEventListener("fullscreenchange", mount) };
    draw();
    mount();
    form.focus();
  }
  async function openProviderSettings(legacy2, origin) {
    if (!opening) {
      opening = true;
      void render(legacy2, origin).catch(() => {
        if (typeof alert === "function") alert("无法打开识别与翻译服务，请检查油猴权限并从菜单重试。");
      }).finally(() => {
        opening = false;
      });
    }
    return { opened: true };
  }
  function installProviderMenu() {
    if (menuInstalled || typeof GM_registerMenuCommand !== "function") return;
    try {
      GM_registerMenuCommand("预翻译字幕：识别与翻译服务", () => {
        void openProviderSettings(void 0, window.location?.origin);
      });
      menuInstalled = true;
    } catch {
    }
  }

  // src/net-main.ts
  var legacyDefaults;
  var lanes = { asr: 0, mt: 0 };
  function configError(message) {
    const error = new Error(message);
    error.name = "ProviderConfigError";
    return error;
  }
  async function configured(kind, revision, options, run) {
    let providers;
    try {
      providers = await readProviders();
    } catch {
      throw configError("无法读取私有接口配置，请打开油猴菜单检查服务与密钥。");
    }
    if (!isAllowed(options.origin, providers)) {
      throw configError("当前网站尚未启用服务。请打开“识别与翻译服务”，允许此网站，或选择允许所有网站后应用。");
    }
    if (revision !== providers.revision) {
      const error = new Error("接口配置已变更，正在重新加载");
      error.name = "ProviderChangedError";
      throw error;
    }
    if (options.signal?.aborted) throw asError(options.signal.reason || new Error("请求已取消"));
    const service = providers[kind];
    if (!service.baseUrl || !service.model) {
      throw configError("请先在接口设置中填写" + (kind === "asr" ? "语音识别" : "翻译") + "地址和模型");
    }
    const cap = service.concurrency;
    if (lanes[kind] >= cap) throw new Error((kind === "asr" ? "识别" : "翻译") + "已有请求在处理，请稍后重试");
    lanes[kind]++;
    try {
      return await run(service);
    } finally {
      lanes[kind]--;
    }
  }
  var networkHandlers = {
    ping: () => "pong",
    providers: (p, options) => {
      if (legacyDefaults === void 0 && p.legacy !== void 0) legacyDefaults = p.legacy;
      return p.action === "open" ? openProviderSettings(legacyDefaults, options.origin) : publicProviders(legacyDefaults);
    },
    asr: (p, options) => configured("asr", p.providerRevision, options, (service) => asr({
      server: service.baseUrl,
      model: service.model,
      apiKey: service.apiKey,
      timestamps: service.timestamps,
      lang: p.lang,
      mime: p.mime,
      buf: p.buf
    }, options)),
    mt: (p, options) => configured("mt", p.providerRevision, options, (service) => mt({
      server: service.baseUrl,
      model: service.model,
      apiKey: service.apiKey,
      target: p.target,
      texts: p.texts,
      thinking: service.thinking
    }, options))
  };

  // src/rpc-server.ts
  var installed3 = false;
  function validId(id) {
    return typeof id === "string" && id.length > 0 && id.length <= 160 || typeof id === "number" && Number.isSafeInteger(id) && id > 0;
  }
  function installServer(handlers) {
    if (installed3) return;
    installed3 = true;
    const active = /* @__PURE__ */ new Map();
    const post2 = (message) => window.postMessage({ ch: CHANNEL, bridgeVersion: BRIDGE_VERSION, ...message }, "*");
    const announce = () => post2({ dir: "ready", data: "pong" });
    const respondError = (id, reason) => {
      const error = asError(reason);
      post2({ dir: "res", id, ok: false, error: error.message, errorName: error.name });
    };
    window.addEventListener("message", (event) => {
      if (!isLocalMessage(event)) return;
      const d = event.data;
      if (!isRecord(d) || d.ch !== CHANNEL) return;
      if (d.dir === "hello" && d.op === "ping") {
        announce();
        return;
      }
      if (!validId(d.id)) return;
      const id = d.id;
      if (d.dir === "cancel") {
        const task2 = active.get(id);
        if (task2) {
          const error = Object.assign(new Error("请求已取消"), { name: "AbortError" });
          task2.finish();
          task2.controller.abort(error);
        }
        return;
      }
      if (d.dir !== "req" || active.has(id)) return;
      let request2;
      try {
        request2 = parseRequest(d.op, d.payload);
        if (d.deadlineAt !== void 0 && (typeof d.deadlineAt !== "number" || !Number.isFinite(d.deadlineAt))) throw new TypeError("无效的RPC deadline");
      } catch (error) {
        respondError(id, error);
        return;
      }
      const max = request2.op === "mt" ? 3e4 : request2.op === "asr" ? 18e4 : request2.op === "providers" ? 1e4 : 3e3;
      const deadlineAt = Math.min(typeof d.deadlineAt === "number" ? d.deadlineAt : Infinity, Date.now() + max);
      if (deadlineAt <= Date.now()) {
        respondError(id, Object.assign(new Error("请求超时"), { name: "TimeoutError" }));
        return;
      }
      const controller2 = new AbortController();
      const task = {
        controller: controller2,
        finish() {
          if (active.get(id) !== task) return false;
          active.delete(id);
          clearTimeout(task.timer);
          return true;
        }
      };
      active.set(id, task);
      task.timer = setTimeout(() => {
        const error = Object.assign(new Error("请求超时"), { name: "TimeoutError" });
        if (task.finish()) {
          controller2.abort(error);
          respondError(id, error);
        }
      }, Math.max(1, deadlineAt - Date.now()));
      Promise.resolve().then(() => {
        if (controller2.signal.aborted) throw controller2.signal.reason;
        return dispatch(handlers, request2, { signal: controller2.signal, deadlineAt, timeoutMs: Math.max(1, deadlineAt - Date.now()), origin: event.origin });
      }).then((data) => {
        if (task.finish()) post2({ dir: "res", id, ok: true, data });
      }, (error) => {
        if (task.finish()) respondError(id, error);
      });
    });
    announce();
  }

  // src/combined-main.ts
  var SANDBOX_GUARD = "__pretransSingleSandboxTS";
  var ERROR_ID = "__pretrans_single_error";
  function showError(error) {
    const message = asError(error).message;
    console.error("[pretrans] 单脚本启动失败：" + message);
    const render2 = () => {
      if (!document.body || !document.querySelector("video")) return false;
      let panel2 = document.getElementById(ERROR_ID);
      if (!panel2) {
        panel2 = document.createElement("div");
        panel2.id = ERROR_ID;
        panel2.setAttribute("role", "alert");
        panel2.style.cssText = "position:fixed!important;left:10px!important;right:10px!important;bottom:16px!important;z-index:2147483647!important;padding:14px!important;border:2px solid #fb7185!important;border-radius:10px!important;background:#30151d!important;color:#fff!important;font:14px/1.6 sans-serif!important;white-space:pre-wrap!important;overflow-wrap:anywhere!important;max-height:55vh!important;overflow:auto!important;box-shadow:0 4px 24px #0008!important;";
        document.body.appendChild(panel2);
      }
      panel2.textContent = "预翻译字幕 TS " + VERSION + "：启动失败\n" + message + "\n请先停用旧①捕获端和②网络端，仅启用单脚本版，然后刷新网页。";
      return true;
    };
    if (render2()) return;
    const observer = new MutationObserver(() => {
      if (render2()) observer.disconnect();
    });
    observer.observe(document, { childList: true, subtree: true });
  }
  function sharesPagePrototypes() {
    try {
      if (typeof unsafeWindow === "undefined" || !unsafeWindow) return false;
      if (unsafeWindow === window) return true;
      return ["MediaSource", "SourceBuffer", "URL"].every((name) => {
        const local = window[name];
        const page = unsafeWindow[name];
        return !!local?.prototype && !!page?.prototype && local.prototype === page.prototype;
      });
    } catch (_) {
      return false;
    }
  }
  function injectPage(bundle) {
    return new Promise((resolve, reject) => {
      let finished = false;
      let fallbackStarted = false;
      let fallbackTimer;
      let rootObserver;
      let injectionError = "";
      const cleanups = [];
      const finish = (error) => {
        if (finished) return;
        finished = true;
        clearTimeout(deadlineTimer);
        clearTimeout(fallbackTimer);
        rootObserver?.disconnect();
        window.removeEventListener("message", onMessage);
        for (const cleanup of cleanups) cleanup();
        if (error) reject(error);
        else resolve();
      };
      const onMessage = (event) => {
        if (!isLocalMessage(event)) return;
        const data = event.data;
        if (!isRecord(data) || data.ch !== CHANNEL) return;
        if (data.dir === "page-error") {
          finish(new Error(String(data.error || "页面捕获端启动失败")));
        } else if (data.dir === "page-boot") {
          if (data.bridgeVersion !== VERSION) {
            finish(new Error("页面捕获端版本不匹配，请停用旧①②并刷新"));
          } else {
            finish();
          }
        }
      };
      const deadlineTimer = setTimeout(() => {
        finish(new Error("未收到页面捕获端启动确认。脚本注入可能被网站 CSP / Trusted Types 或脚本管理器限制阻止；并非已启动。请检查脚本权限或换用支持页面注入的管理器。" + (injectionError ? "\n注入信息：" + injectionError : "")));
      }, 8e3);
      window.addEventListener("message", onMessage);
      const domFallback = () => {
        if (finished || fallbackStarted) return;
        fallbackStarted = true;
        const append = () => {
          if (finished) return true;
          const parent = document.head || document.documentElement || document.body;
          if (!parent) return false;
          try {
            const script = document.createElement("script");
            const nonce = document.querySelector("script[nonce]")?.nonce;
            if (nonce) script.setAttribute("nonce", nonce);
            script.textContent = bundle;
            script.addEventListener("error", () => {
              injectionError = "DOM script 被拒绝，可能受 CSP 限制";
            }, { once: true });
            cleanups.push(() => script.remove());
            parent.appendChild(script);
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
      if (typeof GM_addElement === "function") {
        fallbackTimer = setTimeout(domFallback, 1200);
        try {
          const result = GM_addElement("script", { textContent: bundle });
          if (result && "then" in result && typeof result.then === "function") {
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
    if (typeof GM_xmlhttpRequest !== "function") {
      throw new Error("缺少 GM_xmlhttpRequest 特权请求 API；请通过支持此权限的油猴脚本管理器安装，不能当普通网页脚本运行。");
    }
    installProviderMenu();
    if (sharesPagePrototypes()) {
      installDirectTransport(networkHandlers);
      const result = await bootCapture();
      if (result?.ok !== true) throw new Error(result?.error || "捕获端未确认启动");
    } else {
      installServer(networkHandlers);
      await injectPage(`"use strict";
(() => {
  // src/types.ts
  function asError(value) {
    return value instanceof Error ? value : new Error(typeof value === "string" ? value : "未知错误");
  }
  function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }

  // src/config.ts
  var KEY = "pretrans.cfg.v3";
  var TUNE_KEY = "pretrans.tune";
  var DEFAULTS = {
    server: "http://127.0.0.1:8000",
    asrModel: "deepdml/faster-whisper-large-v3-turbo-ct2",
    llmModel: "qwen2.5:1.5b",
    mtEngine: "ollama",
    deeplxUrl: "http://127.0.0.1:1188",
    lang: "auto",
    target: "中文",
    translate: false,
    offset: 0,
    mode: "both",
    bucketSec: 24,
    overlapSec: 2,
    asrLeadHighSec: 96,
    asrLeadLowSec: 48,
    asrConcurrency: 1,
    mtConcurrency: 1,
    maxBuckets: 40,
    maxLineChars: 38,
    maxLineSec: 5.5,
    fontSize: 26,
    subtitleBottomVh: 9,
    subtitleBackgroundOpacity: 0.48
  };
  var TUNE_KEYS = ["bucketSec"];
  var PERSIST = ["server", "lang", "target", "translate", "fontSize", "mtEngine", "deeplxUrl", "offset", "mode", "subtitleBottomVh", "subtitleBackgroundOpacity"];
  function stored(key) {
    try {
      const x = JSON.parse(localStorage.getItem(key) || "{}");
      return isRecord(x) ? x : {};
    } catch {
      return {};
    }
  }
  var validUrl = (x) => {
    try {
      const u = new URL(x);
      return ["http:", "https:"].includes(u.protocol) && !u.username && !u.password;
    } catch {
      return false;
    }
  };
  function validated(raw, keys) {
    const out = {};
    for (const k of keys) {
      const v = raw[k];
      if ((k === "server" || k === "deeplxUrl") && typeof v === "string" && validUrl(v)) out[k] = v.replace(/\\/+$/, "");
      else if (k === "bucketSec" && typeof v === "number" && [10, 15, 20, 24, 25, 30].includes(v)) out[k] = v;
      else if (k === "llmModel" && typeof v === "string" && v.trim() && v.length < 160) out[k] = v.trim();
      else if (k === "fontSize" && typeof v === "number" && Number.isFinite(v)) out[k] = Math.max(12, Math.min(64, v));
      else if (k === "offset" && typeof v === "number" && Number.isFinite(v)) out[k] = Math.max(-120, Math.min(120, v));
      else if (k === "subtitleBottomVh" && typeof v === "number" && Number.isFinite(v)) out[k] = Math.max(4, Math.min(40, v));
      else if (k === "subtitleBackgroundOpacity" && typeof v === "number" && Number.isFinite(v)) out[k] = Math.max(0, Math.min(0.8, v));
      else if (k === "translate" && typeof v === "boolean") out[k] = v;
      else if (k === "mode" && typeof v === "string" && ["both", "zh", "orig"].includes(v)) out[k] = v;
      else if (k === "mtEngine" && typeof v === "string" && ["ollama", "deeplx"].includes(v)) out[k] = v;
      else if (k === "lang" && typeof v === "string" && ["auto", "en", "ja", "ko", "zh"].includes(v)) out[k] = v;
      else if (k === "target" && typeof v === "string" && v.trim().length > 0 && v.length < 40) out[k] = v.trim();
    }
    return out;
  }
  function readTune() {
    return validated(stored(TUNE_KEY), TUNE_KEYS);
  }
  var CFG = Object.assign({}, DEFAULTS, validated(stored(KEY), PERSIST), readTune());
  var legacyTune = validated(stored(TUNE_KEY), ["llmModel"]);
  if (legacyTune.llmModel) CFG.llmModel = legacyTune.llmModel;
  function setTune(patch) {
    const next = Object.assign({}, readTune(), validated(patch, TUNE_KEYS));
    try {
      localStorage.setItem(TUNE_KEY, JSON.stringify(next));
    } catch {
    }
    Object.assign(CFG, next);
  }
  function clearTune() {
    try {
      localStorage.removeItem(TUNE_KEY);
    } catch {
    }
  }
  function saveCfg() {
    try {
      localStorage.setItem(KEY, JSON.stringify(validated(CFG, PERSIST)));
    } catch {
    }
  }
  function resetCfg() {
    try {
      localStorage.removeItem(KEY);
      localStorage.removeItem(TUNE_KEY);
    } catch {
    }
  }

  // src/util.ts
  var htmlEscapes = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
  var esc = (s) => String(s).replace(/[&<>"]/g, (c) => htmlEscapes[c]);
  var clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  function log(...args) {
    try {
      console.log("%c[pretrans]", "color:#38bdf8;font-weight:bold", ...args);
    } catch (e) {
    }
  }
  var sticky = null;
  var selectionEventsInstalled = false;
  var lastInteraction = null;
  var sourceUrls = /* @__PURE__ */ new Map();
  var sourceObjects = /* @__PURE__ */ new WeakMap();
  function registerMediaSourceUrl(url, sourceId) {
    if (url && sourceId) sourceUrls.set(String(url), sourceId);
  }
  function registerMediaSourceObject(object, sourceId) {
    if (object && (typeof object === "object" || typeof object === "function") && sourceId) {
      sourceObjects.set(object, sourceId);
    }
  }
  function getVideoSourceId(video) {
    if (!video) return null;
    try {
      if (video.srcObject) return sourceObjects.get(video.srcObject) || null;
      const url = video.src || video.currentSrc;
      return sourceUrls.get(url) || null;
    } catch (e) {
      return null;
    }
  }
  function isVideoElement(target) {
    return !!target && "nodeType" in target && target.nodeType === 1 && "tagName" in target && target.tagName === "VIDEO";
  }
  function validVideo(video) {
    return !!video && video.isConnected !== false && !!(video.srcObject || video.currentSrc || video.src || video.readyState > 0);
  }
  function selectVideo(video) {
    if (!validVideo(video) || video.tagName !== "VIDEO") return null;
    sticky = video;
    lastInteraction = { video, time: Date.now() };
    return video;
  }
  function visibleArea(video) {
    try {
      const style = window.getComputedStyle(video);
      if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return 0;
      const r = video.getBoundingClientRect();
      const width = Math.max(0, Math.min(r.right, window.innerWidth) - Math.max(0, r.left));
      const height = Math.max(0, Math.min(r.bottom, window.innerHeight) - Math.max(0, r.top));
      return width * height;
    } catch (e) {
      return 0;
    }
  }
  function videoAtTarget(target) {
    if (!target || !("nodeType" in target) || target.nodeType !== 1) return null;
    const element = target;
    if (isVideoElement(element)) return element;
    for (let node = element; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
      const videos = node.querySelectorAll("video");
      if (videos.length === 1) return videos[0];
      if (videos.length > 1) return null;
    }
    return null;
  }
  function installSelectionEvents() {
    if (selectionEventsInstalled || typeof document === "undefined") return;
    selectionEventsInstalled = true;
    const interact = (event) => {
      if (!event.isTrusted) return;
      const video = videoAtTarget(event.target);
      if (validVideo(video)) {
        sticky = video;
        lastInteraction = { video, time: Date.now() };
      }
    };
    document.addEventListener("pointerdown", interact, true);
    document.addEventListener("keydown", interact, true);
    document.addEventListener("play", (event) => {
      const video = event.target;
      if (!isVideoElement(video) || !validVideo(video)) return;
      const recent = lastInteraction && lastInteraction.video === video && Date.now() - lastInteraction.time < 2e3;
      if (event.isTrusted && (recent || typeof navigator !== "undefined" && navigator.userActivation?.isActive)) sticky = video;
    }, true);
    const fullscreen = () => {
      const root = document.fullscreenElement || document.webkitFullscreenElement;
      if (!root) return;
      const videos = isVideoElement(root) ? [root] : [...root.querySelectorAll("video")];
      const candidates = videos.filter(validVideo).sort((a, b) => visibleArea(b) - visibleArea(a));
      if (candidates.length) sticky = candidates[0];
    };
    document.addEventListener("fullscreenchange", fullscreen, true);
    document.addEventListener("webkitfullscreenchange", fullscreen, true);
  }
  function pickVideo() {
    installSelectionEvents();
    const videos = [...document.querySelectorAll("video")].filter(validVideo);
    if (sticky && videos.includes(sticky)) return sticky;
    sticky = null;
    const visible = videos.map((video) => ({ video, area: visibleArea(video) })).filter(({ area }) => area > 0).sort((a, b) => b.area - a.area);
    if (visible.length) sticky = visible[0].video;
    return sticky;
  }
  function readRanges(sourceBuffer) {
    const ranges = sourceBuffer && sourceBuffer.buffered;
    const out = [];
    if (!ranges) return out;
    for (let i = 0; i < ranges.length; i++) out.push([ranges.start(i), ranges.end(i)]);
    return out;
  }
  function addedRange(before, after) {
    const epsilon = 1e-3;
    if (![...before, ...after].every(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && e >= s)) return null;
    const previous = [...before].sort((a, b) => a[0] - b[0]);
    const added = [];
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

  // src/debug.ts
  var KEY2 = "pretrans.debug";
  var on = false;
  try {
    on = localStorage.getItem(KEY2) === "1";
  } catch (e) {
  }
  function isDebug() {
    return on;
  }
  function setDebug(v) {
    on = !!v;
    try {
      localStorage.setItem(KEY2, on ? "1" : "0");
    } catch (e) {
    }
    if (on) console.log("%c[pretrans] 调试已开启", "color:#22c55e;font-weight:bold");
    else console.log("%c[pretrans] 调试已关闭", "color:#94a3b8");
  }
  var TAG = "color:#38bdf8;font-weight:bold";
  var RING = [];
  function debugLines() {
    return RING;
  }
  function pushRing(kind, args) {
    if (kind === "i" && args[0] === "chunk") return;
    const msg = args.map((a) => {
      if (typeof a === "string") return a;
      if (a instanceof Error) return a.message;
      try {
        return JSON.stringify(a);
      } catch {
        return String(a);
      }
    }).join(" ");
    const last = RING[RING.length - 1];
    if (last && last.kind === kind && last.msg === msg && Date.now() - last.t < 2e3) return;
    RING.push({ t: Date.now(), kind, msg });
    if (RING.length > 60) RING.shift();
  }
  function dbg(...args) {
    pushRing("i", args);
    if (!on) return;
    try {
      console.log("%c[pretrans]", TAG, ...args);
    } catch (e) {
    }
  }
  function dbgWarn(...args) {
    pushRing("w", args);
    if (!on) return;
    try {
      console.warn("%c[pretrans]", TAG, ...args);
    } catch (e) {
    }
  }

  // src/capture.ts
  function pendingAppend() {
    return { parsed: null, init: null, mime: "", bytes: null, before: null, after: null, failed: false };
  }
  var sourceObjects2 = /* @__PURE__ */ new WeakMap();
  var sources = /* @__PURE__ */ new Map();
  var buffers = /* @__PURE__ */ new WeakMap();
  var chunkListeners = /* @__PURE__ */ new Set();
  var sourceListeners = /* @__PURE__ */ new Set();
  var nextSource = 0;
  var nextTrack = 0;
  var installed = false;
  function kindOf(mime) {
    return /^audio\\//i.test(mime) ? "audio" : /^video\\//i.test(mime) ? "video" : "unknown";
  }
  function getSourceInfo(sourceId) {
    const source = sources.get(sourceId);
    if (!source) return null;
    const tracks = [...source.tracks.values()].map(({ trackId, mime }) => ({ trackId, mime, kind: kindOf(mime) }));
    return { sourceId, readyState: source.readyState, hasAudio: tracks.some((track) => track.kind === "audio"), tracks };
  }
  function getInit(sourceId, trackId) {
    if (trackId !== void 0) return sources.get(sourceId)?.tracks.get(trackId)?.init || null;
    const matches = [...sources.values()].flatMap((source) => [...source.tracks.values()]).filter((track) => track.mime === sourceId && track.init);
    return matches.length === 1 ? matches[0].init : null;
  }
  function subscribe(onSourceInfo) {
    if (typeof onSourceInfo !== "function") return () => {
    };
    sourceListeners.add(onSourceInfo);
    return () => sourceListeners.delete(onSourceInfo);
  }
  function notify(source) {
    const info = getSourceInfo(source.sourceId);
    if (!info) return;
    for (const callback of sourceListeners) {
      try {
        callback(info);
      } catch (e) {
        dbgWarn("source listener failed", String(e));
      }
    }
  }
  function ensureSource(mediaSource) {
    const existing = sourceObjects2.get(mediaSource);
    if (existing) return existing;
    const source = { sourceId: "source-" + ++nextSource, readyState: mediaSource.readyState, tracks: /* @__PURE__ */ new Map() };
    sourceObjects2.set(mediaSource, source);
    sources.set(source.sourceId, source);
    registerMediaSourceObject(mediaSource, source.sourceId);
    try {
      if (mediaSource.handle) registerMediaSourceObject(mediaSource.handle, source.sourceId);
    } catch (e) {
    }
    for (const event of ["sourceopen", "sourceended", "sourceclose"]) {
      mediaSource.addEventListener(event, () => {
        source.readyState = mediaSource.readyState;
        if (event === "sourceclose") {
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
  function join(parts) {
    const result = new Uint8Array(parts.reduce((size, part) => size + part.byteLength, 0));
    let offset = 0;
    for (const part of parts) {
      result.set(part, offset);
      offset += part.byteLength;
    }
    return result;
  }
  function inspectMp4(bytes, track) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const boxes = [];
    for (let offset = 0; offset < bytes.byteLength; ) {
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
    const ftyp = boxes.filter((box) => box.tag === "ftyp").map((box) => box.bytes);
    const moov = boxes.filter((box) => box.tag === "moov").map((box) => box.bytes);
    const hasMedia = boxes.some((box) => box.tag === "mdat");
    const hasMoof = boxes.some((box) => box.tag === "moof");
    const initChanged = ftyp.length > 0 || moov.length > 0;
    const prefix = ftyp.length ? join(ftyp) : track.initPrefix;
    const init = moov.length ? join([...prefix ? [prefix] : [], ...moov]) : ftyp.length ? null : track.init;
    return {
      initChanged,
      init,
      initPrefix: moov.length ? null : prefix,
      // Keep segment headers/metadata with media, but don't duplicate ftyp/moov
      // when an append contains both initialization and media boxes.
      bytes: hasMedia && (hasMoof || moov.length > 0) ? join(boxes.filter((box) => box.tag !== "ftyp" && box.tag !== "moov").map((box) => box.bytes)) : null,
      incompleteMedia: hasMoof !== hasMedia
    };
  }
  function finishAppend(track) {
    const pending2 = track.pending.shift();
    if (!pending2?.parsed || pending2.failed) return;
    if (!pending2.bytes) {
      if (pending2.parsed.incompleteMedia) dbgWarn("跳过跨 append 的不完整媒体段", track.source.sourceId, track.trackId);
      return;
    }
    if (!pending2.init) {
      dbgWarn("媒体段缺少该 source/track 的完整 init，跳过", track.source.sourceId, track.trackId);
      return;
    }
    const range = pending2.before && pending2.after && addedRange(pending2.before, pending2.after);
    if (!range) {
      dbgWarn("append 时间差为空或不连续，无法精确定位，跳过", track.source.sourceId, track.trackId);
      return;
    }
    const chunk = {
      sourceId: track.source.sourceId,
      trackId: track.trackId,
      init: pending2.init,
      mime: pending2.mime,
      bytes: pending2.bytes,
      t0: range[0],
      t1: range[1]
    };
    dbg(
      "chunk",
      chunk.sourceId,
      chunk.trackId,
      chunk.mime.replace(/;.*/, ""),
      range[0].toFixed(2) + "→" + range[1].toFixed(2),
      (chunk.bytes.byteLength / 1024).toFixed(0) + "KB"
    );
    for (const callback of chunkListeners) {
      try {
        callback(chunk);
      } catch (e) {
        dbgWarn("chunk listener failed", String(e));
      }
    }
  }
  var controller = { getInit, getSourceInfo, getVideoSourceId, subscribe };
  function installCapture(onChunk, onSourceInfo) {
    if (typeof onChunk === "function") chunkListeners.add(onChunk);
    subscribe(onSourceInfo);
    if (installed) return controller;
    const captureWindow = window;
    const constructors = [captureWindow.MediaSource, captureWindow.ManagedMediaSource].filter((constructor) => !!constructor);
    const SB = captureWindow.SourceBuffer;
    if (!constructors.length || !SB) {
      dbgWarn("当前页面不是 MSE 播放器，无法截获");
      return controller;
    }
    installed = true;
    try {
      const original = URL.createObjectURL;
      URL.createObjectURL = function(object) {
        const url = original.apply(this, arguments);
        if (object && constructors.some((MS) => object instanceof MS)) {
          const source = ensureSource(object);
          registerMediaSourceUrl(url, source.sourceId);
          notify(source);
        }
        return url;
      };
    } catch (e) {
      log("MediaSource URL hook 挂载失败", e);
    }
    for (const prototype of new Set(constructors.map((MS) => MS.prototype))) {
      if (!Object.prototype.hasOwnProperty.call(prototype, "addSourceBuffer")) continue;
      const originalAdd = prototype.addSourceBuffer;
      prototype.addSourceBuffer = function(mime) {
        const sourceBuffer = originalAdd.apply(this, arguments);
        const source = ensureSource(this);
        const track = {
          source,
          trackId: "track-" + ++nextTrack,
          mime: String(mime),
          init: null,
          initPrefix: null,
          pending: []
        };
        buffers.set(sourceBuffer, track);
        source.tracks.set(track.trackId, track);
        sourceBuffer.addEventListener("update", () => {
          const pending2 = track.pending[0];
          if (pending2?.parsed && !pending2.failed) {
            try {
              pending2.after = readRanges(sourceBuffer);
            } catch (e) {
              pending2.after = null;
            }
            if (pending2.parsed.initChanged) {
              track.init = pending2.parsed.init;
              track.initPrefix = pending2.parsed.initPrefix;
            }
          }
        }, true);
        sourceBuffer.addEventListener("updateend", () => finishAppend(track), true);
        for (const event of ["error", "abort"]) {
          sourceBuffer.addEventListener(event, () => {
            const pending2 = track.pending[0];
            if (pending2) {
              pending2.failed = true;
              pending2.parsed = pending2.bytes = pending2.init = pending2.before = pending2.after = null;
            }
          }, true);
        }
        source.readyState = this.readyState;
        notify(source);
        return sourceBuffer;
      };
      const originalRemove2 = prototype.removeSourceBuffer;
      if (originalRemove2) prototype.removeSourceBuffer = function(sourceBuffer) {
        const result = originalRemove2.apply(this, arguments);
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
    SB.prototype.appendBuffer = function(data) {
      const track = buffers.get(this);
      const pending2 = track ? pendingAppend() : null;
      if (track && pending2) {
        track.pending.push(pending2);
        const wanted = kindOf(track.mime) === "audio" || ![...track.source.tracks.values()].some((t) => kindOf(t.mime) === "audio");
        if (!this.updating && wanted) {
          try {
            const input = data instanceof ArrayBuffer ? new Uint8Array(data) : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;
            const parsed = input && inspectMp4(input.slice(), track);
            if (parsed) {
              Object.assign(pending2, { parsed, init: parsed.init, mime: track.mime, bytes: parsed.bytes, before: readRanges(this) });
            } else {
              dbgWarn("无法确认完整 ISO BMFF append，跳过", track.source.sourceId, track.trackId);
            }
          } catch (e) {
            dbgWarn("读取 append 失败，跳过", String(e));
          }
        }
      }
      try {
        return originalAppend.apply(this, arguments);
      } catch (e) {
        if (track && pending2) {
          const index = track.pending.indexOf(pending2);
          if (index >= 0) track.pending.splice(index, 1);
        }
        throw e;
      }
    };
    const originalRemove = SB.prototype.remove;
    if (originalRemove) SB.prototype.remove = function() {
      const track = buffers.get(this);
      const pending2 = pendingAppend();
      if (track) track.pending.push(pending2);
      try {
        return originalRemove.apply(this, arguments);
      } catch (e) {
        if (track) {
          const index = track.pending.indexOf(pending2);
          if (index >= 0) track.pending.splice(index, 1);
        }
        throw e;
      }
    };
    const originalChangeType = SB.prototype.changeType;
    if (originalChangeType) SB.prototype.changeType = function(mime) {
      const result = originalChangeType.apply(this, arguments);
      const track = buffers.get(this);
      if (track) {
        track.mime = String(mime);
        track.init = null;
        track.initPrefix = null;
        notify(track.source);
      }
      return result;
    };
    dbg("capture installed: SourceBuffer → MediaSource → video");
    return controller;
  }

  // src/timing.ts
  function createAttemptTiming(clock = () => performance.now()) {
    const state = {
      started: 0,
      success: 0,
      failed: 0,
      cancelled: 0,
      totalMs: 0,
      successMs: 0,
      lastSuccessMs: null,
      lastAttemptMs: null
    };
    return {
      start() {
        const start = clock();
        state.started++;
        let finished = null;
        return { finish(outcome) {
          if (finished !== null) return finished;
          const elapsed = Math.max(0, clock() - start);
          finished = elapsed;
          state[outcome]++;
          state.totalMs += elapsed;
          state.lastAttemptMs = elapsed;
          if (outcome === "success") {
            state.successMs += elapsed;
            state.lastSuccessMs = elapsed;
          }
          return elapsed;
        } };
      },
      snapshot: () => ({ ...state })
    };
  }

  // src/batcher.ts
  var EPS = 0.1;
  var merge = (ranges) => {
    const out = [];
    for (const r of ranges.slice().sort((a, b) => a[0] - b[0])) {
      const last = out[out.length - 1];
      if (last && r[0] <= last[1] + EPS) last[1] = Math.max(last[1], r[1]);
      else out.push(r.slice());
    }
    return out;
  };
  var covered = (ranges, a, b) => ranges.some(([s, e]) => s <= a + EPS && e >= b - EPS);
  function createBatcher({ cfg, onBatch, getTime, canSchedule = () => true, onError = () => {
  } }) {
    const B = cfg.bucketSec;
    const OV = Math.max(0, cfg.overlapSec ?? 2);
    const MAX = cfg.maxBuckets || 40;
    const buckets = /* @__PURE__ */ new Map();
    const timing = createAttemptTiming();
    const workers = Array.from({ length: 4 }, (_, i) => ({ id: i + 1, running: false, token: null }));
    let generation = 0;
    let ended = false;
    let disposed = false;
    let pumping = false;
    let cooldownUntil = 0;
    let rateLimitFailures = 0;
    function concurrency() {
      const n = Number(cfg.asrConcurrency);
      return Number.isFinite(n) ? Math.max(1, Math.min(4, Math.floor(n))) : 1;
    }
    function now() {
      const t = getTime();
      return Number.isFinite(t) ? t : 0;
    }
    function tokens() {
      return workers.map((w) => w.token).filter((token) => token !== null);
    }
    function get(k) {
      let bucket = buckets.get(k);
      if (!bucket) {
        bucket = { k, parts: [], done: [], failures: 0, retryAt: 0, inflight: null };
        buckets.set(k, bucket);
      }
      return bucket;
    }
    function push(chunk) {
      if (disposed || !Number.isFinite(chunk.t0) || !Number.isFinite(chunk.t1) || chunk.t1 <= chunk.t0 || !chunk.bytes?.byteLength) return;
      const first = Math.max(0, Math.floor(chunk.t0 / B));
      const last = Math.floor((chunk.t1 + OV - 1e-6) / B);
      for (let k = first; k <= last; k++) {
        const b = get(k);
        const a = Math.max(k * B, chunk.t0), z = Math.min((k + 1) * B, chunk.t1);
        if (z > a && covered(b.done, a, z)) continue;
        if (b.parts.some((p) => p.trackId === chunk.trackId && Math.abs(p.t0 - chunk.t0) < 1e-3 && Math.abs(p.t1 - chunk.t1) < 1e-3)) continue;
        b.parts.push(chunk);
      }
      evict();
      schedule();
    }
    function runs(b) {
      const out = [];
      for (const p of b.parts.slice().sort((a, z) => a.t0 - z.t0)) {
        const last = out[out.length - 1];
        if (last && p.trackId === last.trackId && p.init === last.init && p.t0 <= last.end + EPS) {
          if (p.t1 <= last.end + 1e-3) continue;
          if (p.t0 < last.end - EPS) {
            out.push({ start: p.t0, end: p.t1, trackId: p.trackId, init: p.init, parts: [p] });
          } else {
            last.parts.push(p);
            last.end = Math.max(last.end, p.t1);
          }
        } else out.push({ start: p.t0, end: p.t1, trackId: p.trackId, init: p.init, parts: [p] });
      }
      return out;
    }
    function candidate(b, t) {
      const lo = b.k * B, hi = lo + B;
      if (b.inflight || hi <= t) return null;
      if (b.retryAt > Date.now()) return null;
      const segments = runs(b);
      const tailArrived = segments.some((r) => r.end >= hi - EPS);
      for (const run of segments) {
        const a = Math.max(lo, run.start), z = Math.min(hi, run.end);
        if (z <= a + EPS || z <= t && !ended || covered(b.done, a, z)) continue;
        const full = run.start <= lo + EPS && run.end >= hi - EPS;
        const middleStart = run.end >= hi - EPS && (t >= a - EPS || b.done.length > 0);
        const finalTail = ended && z >= t - B && a <= t + EPS;
        const closedRun = tailArrived && run.end < hi - EPS;
        if (!full && !middleStart && !finalTail && !closedRun) continue;
        const parts = run.parts.filter((p) => p.t1 > a - OV + 1e-3 && p.t0 < z - 1e-3);
        if (!parts.length) continue;
        return {
          bucket: b,
          t0: a,
          t1: z,
          parts,
          mime: parts[0].mime,
          inputStart: parts[0].t0,
          inputEnd: parts[parts.length - 1].t1,
          final: ended,
          score: a <= t && z > t ? -1 : Math.max(0, a - t)
        };
      }
      return null;
    }
    function pick(t) {
      let best = null;
      for (const b of buckets.values()) {
        if (tokens().some((token) => token.bucket.k === b.k)) continue;
        const job = candidate(b, t);
        if (job && (!best || job.score < best.score)) best = job;
      }
      return best;
    }
    function claim(worker) {
      if (disposed || worker.id > concurrency() || tokens().length >= concurrency() || Date.now() < cooldownUntil) return null;
      const job = pick(now());
      if (!job) return null;
      const g = generation;
      const inflight = tokens().map(({ t0, t1 }) => ({ t0, t1 }));
      if (!canSchedule({ job: { t0: job.t0, t1: job.t1 }, inflight, active: inflight.length, concurrency: concurrency() })) return null;
      if (disposed || g !== generation || buckets.get(job.bucket.k) !== job.bucket || job.bucket.inflight || worker.id > concurrency() || tokens().length >= concurrency() || Date.now() < cooldownUntil) return null;
      const token = { ...job, generation, workerId: worker.id, startedAt: performance.now(), controller: new AbortController() };
      job.bucket.inflight = token;
      worker.token = token;
      return token;
    }
    async function work(worker) {
      try {
        while (!disposed && worker.id <= concurrency()) {
          const token = claim(worker);
          if (!token) break;
          dbg("识别开始", \`[\${token.t0.toFixed(1)},\${token.t1.toFixed(1)}]\`, token.parts.length + "块");
          const attempt = timing.start();
          let outcome = "cancelled";
          try {
            await onBatch({ ...token, signal: token.controller.signal });
            if (token.generation === generation && !token.controller.signal.aborted) {
              outcome = "success";
              const b = token.bucket;
              b.done = merge([...b.done, [token.t0, token.t1]]);
              b.failures = 0;
              b.retryAt = 0;
              if (Date.now() >= cooldownUntil) rateLimitFailures = 0;
              b.parts = b.parts.filter((p) => {
                const a = Math.max(b.k * B, p.t0), z = Math.min((b.k + 1) * B, p.t1);
                return z > a + EPS && !covered(b.done, a, z);
              });
            }
          } catch (cause) {
            const e = asError(cause);
            if (token.generation === generation && !token.controller.signal.aborted) {
              outcome = "failed";
              const b = token.bucket;
              b.retryAt = Date.now() + Math.min(8e3, 1e3 * ++b.failures);
              if (e?.status === 429 || e?.statusCode === 429 || /HTTP\\s*429\\b|RateLimit|TooManyRequests/i.test(\`\${e?.name} \${e?.message}\`)) {
                const delay = Math.min(3e4, 2e3 * 2 ** Math.min(rateLimitFailures++, 4));
                cooldownUntil = Math.max(cooldownUntil, Date.now() + delay);
                b.retryAt = Math.max(b.retryAt, cooldownUntil);
              }
              dbgWarn("识别失败", e?.message, e?.name === "ProviderConfigError" ? "请修改接口设置" : "稍后重试");
              onError(e);
            }
          } finally {
            attempt.finish(outcome);
            if (token.bucket.inflight === token) token.bucket.inflight = null;
            if (worker.token === token) worker.token = null;
            evict();
            schedule();
          }
        }
      } finally {
        worker.running = false;
      }
    }
    function schedule() {
      if (disposed || pumping) return;
      pumping = true;
      try {
        for (const worker of workers) {
          if (worker.id > concurrency() || tokens().length >= concurrency()) break;
          if (worker.running) continue;
          worker.running = true;
          void work(worker);
        }
      } finally {
        pumping = false;
      }
    }
    function evict() {
      const t = now();
      const held = [...buckets.values()].filter((b) => b.parts.length && !b.inflight);
      const active = [...buckets.values()].filter((b) => b.parts.length && b.inflight).length;
      held.sort((a, b) => {
        const ap = (a.k + 1) * B <= t, bp = (b.k + 1) * B <= t;
        return ap !== bp ? ap ? -1 : 1 : ap ? a.k - b.k : b.k - a.k;
      });
      const count = Math.max(0, held.length + active - MAX);
      for (const b of held.slice(0, count)) buckets.delete(b.k);
      if (count) dbgWarn("释放旧桶", count + "个");
      if (buckets.size > MAX * 8) {
        for (const [k, b] of buckets) {
          if (!b.parts.length && !b.inflight) buckets.delete(k);
          if (buckets.size <= MAX * 8) break;
        }
      }
    }
    function cancelCurrent() {
      generation += 1;
      for (const token of tokens()) token.controller.abort();
    }
    function clearAll() {
      cancelCurrent();
      buckets.clear();
      ended = false;
      cooldownUntil = 0;
      rateLimitFailures = 0;
    }
    function reset(t) {
      ended = false;
      const at = t !== void 0 && Number.isFinite(t) ? t : now();
      for (const token of tokens()) if (token.t1 <= at) token.controller.abort();
      schedule();
    }
    function flushAll() {
      ended = true;
      schedule();
    }
    function stats() {
      const t = now();
      let pending2 = 0, held = 0, waiting = 0;
      for (const b of buckets.values()) {
        if (b.parts.length) {
          held++;
          if ((b.k + 1) * B > t && b.parts.some((p) => {
            const a = Math.max(b.k * B, p.t0), z = Math.min((b.k + 1) * B, p.t1);
            return z > a + EPS && !covered(b.done, a, z);
          })) {
            pending2++;
            if (!b.inflight) waiting++;
          }
        }
      }
      return {
        pending: pending2,
        held,
        total: buckets.size,
        active: tokens().length,
        concurrency: concurrency(),
        waiting,
        cooldownMs: Math.max(0, cooldownUntil - Date.now())
      };
    }
    function inflights() {
      return tokens().sort((a, b) => a.startedAt - b.startedAt || a.workerId - b.workerId).map((token) => ({
        workerId: token.workerId,
        t0: token.t0,
        t1: token.t1,
        elapsedMs: performance.now() - token.startedAt,
        ...token.controller.signal.aborted ? { cancelled: true } : {}
      }));
    }
    const timer = setInterval(() => {
      evict();
      schedule();
    }, 500);
    timer.unref?.();
    return {
      push,
      reset,
      clearAll,
      cancelCurrent,
      flush: flushAll,
      flushAll,
      stats,
      inflights,
      timing: () => timing.snapshot(),
      pending: () => stats().pending,
      isBusy: () => tokens().length > 0,
      inflight: () => {
        const token = inflights().find((item) => !item.cancelled);
        return token ? { t0: token.t0, t1: token.t1, elapsedMs: token.elapsedMs } : null;
      },
      dispose() {
        disposed = true;
        clearInterval(timer);
        clearAll();
      }
    };
  }

  // src/overlay.css.ts
  var overlayCss = \`
#pretrans-box,#pretrans-cfg,#pretrans-restore{font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#e7eef9;box-sizing:border-box;text-shadow:none}
#pretrans-box *,#pretrans-cfg *{box-sizing:border-box}
#pretrans-box{--pt-bg:.48;position:fixed;left:50%;bottom:max(env(safe-area-inset-bottom,0px),9vh);transform:translateX(-50%);width:min(94vw,1040px);z-index:2147483645;pointer-events:none;font-weight:650;line-height:1.42}
#pretrans-box .t{text-align:center;white-space:pre-wrap;overflow-wrap:anywhere;max-height:48vh;overflow:hidden;text-shadow:0 1px 3px #000}
#pretrans-box .t>div{width:fit-content;max-width:100%;margin:3px auto;padding:3px 12px;border-radius:8px;background:rgba(10,17,29,var(--pt-bg))}
#pretrans-box .z{font-size:1em;color:#fff}#pretrans-box .o{font-size:.62em;font-weight:450;color:#d5dce8}
#pretrans-box .pt-controls{pointer-events:auto;width:fit-content;max-width:100%;margin:10px auto 0;font-size:12px;font-weight:500;line-height:1.5}
#pretrans-box .pt-pill{display:flex;align-items:center;justify-content:center;padding:0 4px;border:1px solid #3a4c65;border-radius:28px;background:#142033;box-shadow:0 3px 12px #0004}
#pretrans-box button,#pretrans-cfg button,#pretrans-restore{appearance:none;cursor:pointer;color:#e7eef9;border:1px solid #42536d;border-radius:10px;background:#22314a;min-height:44px;min-width:44px;padding:8px 12px;font:500 13px/1.4 system-ui}
#pretrans-box .pt-pill button{background:transparent;border:0;border-radius:24px}#pretrans-box .pt-pill [data-a=expand]{display:flex;gap:8px;align-items:center}
#pretrans-box .pt-dot{width:7px;height:7px;border-radius:50%;background:#75d5ae;flex:none}#pretrans-box [data-tone=error] .pt-dot{background:#ff8f9b}#pretrans-box [data-tone=error] .pt-state{color:#ffb1ba}#pretrans-box [data-tone=held] .pt-dot{background:#e9bf77}
#pretrans-box .pt-summary{margin-top:8px;border:1px solid #334660;border-radius:16px;padding:12px;background:#121e30;max-width:560px}
#pretrans-box .pt-stats{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;font-size:12px;color:#a9bad0}#pretrans-box .pt-stats strong{display:block;font-size:16px;color:#e7eef9;font-weight:650}
#pretrans-box .pt-actions{display:flex;justify-content:center;gap:6px;flex-wrap:wrap;margin-top:12px}
#pretrans-box .s{color:#adbed4;font:12px/1.5 system-ui;overflow-wrap:anywhere;margin-top:10px;text-align:left}
#pretrans-box .s.pt-error,#pretrans-cfg .pt-error pre{color:#ffabba}
#pretrans-box[hidden],#pretrans-cfg[hidden],#pretrans-box [hidden],#pretrans-cfg [hidden],#pretrans-restore[hidden]{display:none!important}
#pretrans-cfg{position:fixed;inset:0;z-index:2147483647;pointer-events:auto;font-size:14px;line-height:1.6}
#pretrans-cfg .pt-backdrop{position:absolute;inset:0;background:#03091699}
#pretrans-cfg .pt-drawer{position:absolute;inset:auto 0 0;max-height:88vh;max-height:88dvh;background:#121d2e;border:1px solid #35455e;border-bottom:0;border-radius:22px 22px 0 0;padding:12px max(18px,env(safe-area-inset-right)) max(18px,env(safe-area-inset-bottom));box-shadow:0 -12px 40px #0005;display:flex;flex-direction:column;overflow:hidden}
#pretrans-cfg .pt-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex:none}#pretrans-cfg h2{font-size:18px;margin:0}#pretrans-cfg h3{font-size:14px;margin:20px 0 8px;color:#d4e5ff}
#pretrans-cfg .pt-tabs{display:flex;gap:4px;overflow:auto;border-bottom:1px solid #34425a;padding:8px 0;flex:none}#pretrans-cfg [role=tab]{white-space:nowrap;background:transparent;border-color:transparent;flex:1;padding:8px}
#pretrans-cfg [aria-selected=true],#pretrans-cfg button[aria-pressed=true]{background:#234878;border-color:#599eff;color:#fff}
#pretrans-cfg .pt-body{overflow:auto;overscroll-behavior:contain;padding-bottom:8px;min-height:0;scrollbar-width:thin}
#pretrans-cfg .pt-field{display:block;margin:18px 0}#pretrans-cfg .pt-field>span{display:flex;justify-content:space-between;align-items:center;margin-bottom:6px}#pretrans-cfg output{color:#a1caff;font-variant-numeric:tabular-nums}
#pretrans-cfg input[type=range]{width:100%;min-height:44px;margin:0;accent-color:#70adff}#pretrans-cfg select,#pretrans-cfg input[type=number]{width:100%;min-height:44px;background:#1c2b42;color:#ecf3ff;border:1px solid #475a77;border-radius:8px;padding:9px;font:inherit}
#pretrans-cfg .pt-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}#pretrans-cfg .pt-help{font-size:12px;color:#9fb0c9;margin:8px 0}#pretrans-cfg .pt-warning{color:#f6cb81}#pretrans-cfg .pt-error{color:#ffabba}#pretrans-cfg .pt-danger{border-color:#9b5b69;color:#ffc1ca}#pretrans-cfg .pt-primary{background:#2b62a5;border-color:#70adff}
#pretrans-cfg .pt-card{padding:12px;border:1px solid #334660;border-radius:12px;background:#17243a;margin:10px 0}#pretrans-cfg pre{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font:12px/1.7 ui-monospace,SFMono-Regular,monospace;color:#cfdbed}
#pretrans-cfg .pt-timing{display:grid;grid-template-columns:1fr 1fr;gap:8px;color:#9fb0c9;font-size:12px}#pretrans-cfg .pt-timing strong{display:block;color:#eaf2ff;font-size:16px;font-weight:650}
#pretrans-cfg textarea{width:100%;min-height:160px;background:#0d1625;color:#e8f0ff;border:1px solid #5d779c;border-radius:8px;padding:10px;font:12px/1.6 ui-monospace,monospace}
#pretrans-restore{position:fixed;right:max(12px,env(safe-area-inset-right));bottom:max(70px,calc(env(safe-area-inset-bottom) + 24px));z-index:2147483646;border-radius:24px;background:#142033;box-shadow:0 2px 10px #0005}
#pretrans-box button:focus-visible,#pretrans-cfg :is(button,input,select,textarea):focus-visible,#pretrans-restore:focus-visible{outline:3px solid #84baff;outline-offset:2px}
@media(orientation:landscape) and (min-width:640px){#pretrans-cfg .pt-drawer{inset:0 0 0 auto;width:min(480px,55vw);max-height:100vh;max-height:100dvh;border-radius:18px 0 0 18px;border-bottom:1px solid #35455e;padding-top:max(16px,env(safe-area-inset-top))}}
@media(max-width:420px){#pretrans-box .pt-pill button{font-size:12px;padding:8px}#pretrans-box .pt-summary{max-width:94vw}#pretrans-box .pt-stats{gap:8px}}
@media(prefers-reduced-motion:reduce){#pretrans-box *,#pretrans-cfg *,#pretrans-restore{animation:none!important;transition:none!important;scroll-behavior:auto!important}}
\`;

  // src/diagnostics.ts
  function redactDiagnosticText(text2) {
    return text2.replace(/https?:\\/\\/[^\\s<>"'）)\\]}]+/gi, "[服务地址已隐藏]").replace(/\\b(?:Bearer|Basic)\\s+[^\\s,;"']+/gi, "[认证信息已隐藏]").replace(/\\b(?:sk|gsk|key|token)[-_][A-Za-z0-9_-]{8,}\\b/gi, "[密钥已隐藏]").replace(/((?:api[_ -]?key|access[_ -]?token|token|authorization|secret|password|密钥)\\s*[=:：]\\s*)(?:"[^"\\n]*"|'[^'\\n]*'|[^\\s,;]+)/gi, "$1[已隐藏]").replace(/\\b[A-Za-z0-9_+\\/-]{32,}={0,2}\\b/g, "[长标识已隐藏]").slice(0, 16e3);
  }

  // src/version.ts
  var VERSION = "2.0.0-beta.4";
  var CHANNEL = "__pretrans_rpc_ts_v2";

  // src/overlay.ts
  var LANGS = ["auto", "en", "ja", "ko", "zh"];
  var MODES = ["both", "zh", "orig"];
  var MODE_LABEL = { both: "双语", zh: "译文", orig: "原文" };
  function createOverlay(cfg, hooks = {}) {
    const getPending = hooks.pending || (() => 0);
    const getMtPending = hooks.pendingMt || (() => 0);
    const getProcessed = hooks.processed || (() => null);
    const getInflights = hooks.inflights || (() => []);
    const getPoolStatus = hooks.asrPoolStatus || (() => ({ active: 0, concurrency: 1 }));
    const getProgress = hooks.progressState || (() => ({}));
    const getTranslationStatus = hooks.translationStatus || (() => ({ enabled: false, active: 0, concurrency: 1, inflights: [], inflight: null, pending: 0, last: null, error: null, cooldownMs: 0, configError: "" }));
    const getRecognitionPolicy = hooks.recognitionPolicy || (() => ({ held: false, high: 96, low: 48, reservedGap: 0 }));
    const getProviderStatus = hooks.providerStatus || (() => ({ status: "等待配置", config: null }));
    const onSeek = hooks.onSeek || (() => {
    });
    const onConfigChange = hooks.onConfigChange || (() => {
    });
    const onClear = hooks.onClear || (() => {
    });
    const bridgeStatus = hooks.bridgeStatus || (() => ({ ready: false, mode: "bridge", version: null, error: "" }));
    let box = null, txtEl = null, statusEl = null, diagEl = null, cfgEl = null;
    let restoreEl = null;
    let expanded = false, drawerOpen = false, needsRefresh = false;
    let activeTab = "display";
    let returnFocus = null;
    let videoChoices = [];
    let diagnosticCopy = "";
    const runningBucketSec = cfg.bucketSec;
    let stagedBucketSec = runningBucketSec;
    let cues = [];
    let offset = Number(cfg.offset) || 0;
    let mode = MODES.indexOf(cfg.mode) >= 0 ? cfg.mode : "both";
    let mounted = false;
    let hidden = false;
    const video = () => pickVideo();
    const now = () => {
      const v = video();
      return (v ? v.currentTime : 0) + offset;
    };
    let maxEnd = [];
    function indexCues() {
      cues.sort((a, b) => a.a - b.a || a.b - b.b);
      let end = -Infinity;
      maxEnd = cues.map((c) => end = Math.max(end, c.b));
    }
    function replaceByRange(list, _lo, _hi, w) {
      const referenced = [];
      const key = (c) => c.a.toFixed(3) + "|" + c.b.toFixed(3) + "|" + c.o;
      const seen = new Map(cues.map((c) => [key(c), c]));
      for (const c of list || []) {
        if (!Number.isFinite(c.a) || !Number.isFinite(c.b) || c.b <= c.a || typeof c.o !== "string" || !c.o.trim()) continue;
        const old = seen.get(key(c));
        if (old) {
          if (!old.z && c.z) old.z = c.z;
          referenced.push(old);
          continue;
        }
        const obj = { a: c.a, b: c.b, o: c.o, z: c.z || "", w };
        seen.set(key(c), obj);
        cues.push(obj);
        referenced.push(obj);
      }
      if (cues.length > 1e4) {
        const t = now();
        const ranked = cues.slice().sort((a, b) => Math.abs((a.a + a.b) / 2 - t) - Math.abs((b.a + b.b) / 2 - t));
        cues = ranked.slice(0, 1e4);
      }
      indexCues();
      invalidate();
      return referenced;
    }
    function addCues(list) {
      return replaceByRange(list, 0, 0, 0);
    }
    function invalidate() {
      if (txtEl) txtEl.dataset.k = "";
    }
    function activeCue() {
      const t = now();
      let lo = 0, hi = cues.length;
      while (lo < hi) {
        const m = lo + hi >> 1;
        if (cues[m].a <= t) lo = m + 1;
        else hi = m;
      }
      let best = null, linger = null;
      let distance = Infinity, lingerDistance = Infinity;
      for (let i = lo - 1; i >= 0 && maxEnd[i] >= t - 3; i--) {
        const c = cues[i];
        const d = Math.abs((c.a + c.b) / 2 - t);
        if (c.b >= t && (d < distance || d === distance && c.z && !best?.z)) {
          best = c;
          distance = d;
        } else if (c.b < t && t - c.b <= 3 && d < lingerDistance) {
          linger = c;
          lingerDistance = d;
        }
      }
      return best || linger;
    }
    function render() {
      if (!txtEl || hidden) return;
      const c = activeCue();
      let html = "";
      if (c) {
        if (mode === "orig") html = '<div class="o">' + esc(c.o) + "</div>";
        else if (mode === "zh") html = c.z ? '<div class="z">' + esc(c.z) + "</div>" : '<div class="o">' + esc(c.o) + "</div>";
        else if (c.z) html = '<div class="z">' + esc(c.z) + '</div><div class="o">' + esc(c.o) + "</div>";
        else html = '<div class="o">' + esc(c.o) + "</div>";
      }
      if (txtEl.dataset.k !== html) {
        txtEl.innerHTML = html;
        txtEl.dataset.k = html;
      }
    }
    let lastMsg = "等待音频…";
    function bufferEnd(v) {
      if (!v) return null;
      try {
        for (let i = 0; i < v.buffered.length; i++) {
          if (v.buffered.start(i) <= v.currentTime + 0.1 && v.buffered.end(i) >= v.currentTime - 0.1) return v.buffered.end(i);
        }
      } catch {
      }
      return v.currentTime;
    }
    const cueAhead = (t) => cues.reduce((n, c) => n + (c.b > t ? 1 : 0), 0);
    const signed = (v) => {
      const n = Math.round(v);
      return (n >= 0 ? "+" : "") + n + "s";
    };
    const seconds = (ms) => (Math.max(0, ms || 0) / 1e3).toFixed(1) + "s";
    const requestRange = (j, t) => "[" + signed(j.t0 - t) + ", " + signed(j.t1 - t) + "]";
    function metrics() {
      const v = video(), t = v ? v.currentTime : 0;
      const end = bufferEnd(v), processed = getProcessed(), jobs = getInflights();
      const pool = getPoolStatus(), progress = getProgress();
      const policy = getRecognitionPolicy(), mt = getTranslationStatus();
      let translation = "关";
      if (mt.enabled) {
        if (mt.configError) translation = "暂停：" + mt.configError;
        else if (mt.inflights?.length) translation = mt.inflights.map((j) => "#" + j.workerId + " " + requestRange(j, t) + " " + j.count + "条/" + seconds(j.elapsedMs) + (j.cancelled ? "（取消中）" : "")).join("；");
        else if (mt.cooldownMs > 0) translation = "限流冷却 " + seconds(mt.cooldownMs);
        else if (getMtPending() > 0) translation = "等待调度/重试";
        else if (mt.last?.kind === "success") translation = "空闲（上次" + mt.last.count + "条/" + seconds(mt.last.ms) + "）";
        else if (mt.last?.kind === "failed") translation = "空闲（最近翻译失败）";
        else if (mt.last?.kind === "cancelled") translation = "已取消旧位置，等待新字幕";
        else translation = "等待未译字幕";
      }
      return {
        time: t,
        buffer: end === null ? "—" : signed(end - t),
        processed: typeof processed === "number" && Number.isFinite(processed) ? signed(processed - t) : "—",
        request: jobs.length ? jobs.map((j) => "#" + j.workerId + " " + requestRange(j, t) + " " + seconds(j.elapsedMs) + (j.cancelled ? "（取消中）" : "")).join("；") : policy.error ? "暂停：" + policy.error : policy.loading ? "等待接口设置" : policy.held || policy.reservedGap >= policy.high ? "暂缓（原文/中文差距充足）" : "等待可用桶",
        pool,
        jobs,
        translated: !mt.enabled ? "关" : typeof progress.translationDisplayEnd === "number" && Number.isFinite(progress.translationDisplayEnd) ? signed(progress.translationDisplayEnd - t) : "—",
        gap: mt.enabled ? Math.round(progress.gap || 0) + "s" : "—",
        reserved: mt.enabled ? Math.round(policy.reservedGap || 0) + "s" : "—",
        translation,
        policy,
        mt,
        mtError: mt.error,
        mtActive: mt.active || 0,
        mtConcurrency: mt.concurrency || 1,
        cues: cueAhead(t)
      };
    }
    const safe = (text2) => redactDiagnosticText(text2);
    const emptyTiming = () => ({ started: 0, success: 0, failed: 0, cancelled: 0, totalMs: 0, successMs: 0, lastSuccessMs: null, lastAttemptMs: null });
    const getTiming = () => hooks.timing?.() || { asr: emptyTiming(), mt: emptyTiming() };
    function timingText(t, waiting) {
      return "最近成功 " + (t.lastSuccessMs === null ? "—" : seconds(t.lastSuccessMs)) + " · 成功平均 " + (t.success ? seconds(t.successMs / t.success) : "—") + "\\n已结束累计 " + seconds(t.totalMs) + " · 正在等待 " + seconds(waiting) + "\\n开始 " + t.started + " · 成功 " + t.success + " · 失败 " + t.failed + " · 取消 " + t.cancelled;
    }
    function timingCard(title, t, waiting) {
      return "<h3>" + title + '</h3><div class="pt-card"><div class="pt-timing">' + [
        ["最近成功", t.lastSuccessMs === null ? "—" : seconds(t.lastSuccessMs)],
        ["成功平均", t.success ? seconds(t.successMs / t.success) : "—"],
        ["已结束累计", seconds(t.totalMs)],
        ["正在等待（在途累计）", seconds(waiting)]
      ].map(([label, value]) => "<div>" + label + "<strong>" + value + "</strong></div>").join("") + '</div><p class="pt-help">开始 ' + t.started + " · 成功 " + t.success + " · 失败 " + t.failed + " · 取消 " + t.cancelled + "</p></div>";
    }
    function recentEvents() {
      return debugLines().slice(-14).map((line) => {
        const label = /识别完成/.test(line.msg) ? "识别完成" : /翻译完成/.test(line.msg) ? "翻译完成" : /seek/.test(line.msg) ? "播放位置改变" : /暂缓/.test(line.msg) ? "原文领先，暂缓识别" : /恢复/.test(line.msg) ? "恢复识别" : /接口/.test(line.msg) ? "接口状态改变" : /绑定|音频源/.test(line.msg) ? "视频绑定改变" : line.kind === "w" ? "警告事件（详情见错误状态）" : "任务状态更新";
        return new Date(line.t).toLocaleTimeString([], { hour12: false }) + " " + label;
      }).join("\\n") || "暂无事件";
    }
    function renderDiag() {
      if (!diagEl) return;
      const m = metrics(), timing = getTiming();
      const asrWaiting = m.jobs.reduce((sum, j) => sum + Math.max(0, j.elapsedMs), 0);
      const mtWaiting = m.mt.inflights.reduce((sum, j) => sum + Math.max(0, j.elapsedMs), 0);
      const progress = "播放 " + m.time.toFixed(1) + "s · 偏移 " + signed(offset) + "\\n缓冲 " + m.buffer + " · 原文 " + m.processed + " · 中文 " + m.translated + "\\nASR 活动 " + m.pool.active + "/" + m.pool.concurrency + " · MT 活动 " + m.mtActive + "/" + m.mtConcurrency + "\\n音频队列 " + getPending() + " · 待译 " + getMtPending() + " · 后续字幕 " + m.cues + "\\n原文/中文差距 " + m.gap + " · 预留 " + m.reserved + "\\n网络模块 " + (bridgeStatus().ready ? bridgeStatus().mode === "direct" ? "直连" : "已连接（页面桥）" : "等待连接");
      const errors = safe([m.policy.error, m.mt.configError, m.mtError?.message, bridgeStatus().error].filter(Boolean).join("\\n") || "无");
      const events = safe(recentEvents());
      const inflight = safe("ASR：" + m.request + "\\nMT：" + m.translation);
      const providers = getProviderStatus();
      const models = safe(providers.config ? "ASR " + providers.config.asr.model + " · MT " + providers.config.mt.model : providers.status);
      diagnosticCopy = safe("预翻译 TS " + VERSION + "\\n进度\\n" + progress + "\\nASR 请求端到端\\n" + timingText(timing.asr, asrWaiting) + "\\nMT 请求端到端\\n" + timingText(timing.mt, mtWaiting) + "\\n本页累计请求时长（并发可叠加，非播放时长）；已结束含失败/取消；正在等待单列。不是模型纯推理时间。\\n错误\\n" + errors + "\\n最近事件\\n" + events);
      diagEl.innerHTML = '<h3>进度</h3><div class="pt-card"><pre>' + esc(safe(progress)) + '</pre></div><p class="pt-help">本页累计请求时长（并发可叠加，非播放时长）。请求端到端耗时，不是模型纯推理时间；已结束含失败、取消，正在等待单列。</p>' + timingCard("ASR 识别耗时", timing.asr, asrWaiting) + timingCard("MT 翻译耗时", timing.mt, mtWaiting) + '<h3>在途列表</h3><div class="pt-card"><pre>' + esc(inflight) + '</pre></div><p class="pt-help">' + esc(models) + " · 桶 " + cfg.bucketSec + 's</p><h3>错误状态</h3><div class="pt-card' + (errors !== "无" ? " pt-error" : "") + '"><pre>' + esc(errors) + '</pre></div><h3>最近事件</h3><div class="pt-card"><pre>' + esc(events) + "</pre></div>";
    }
    function status(s) {
      if (s) lastMsg = safe(s);
      if (!box || !statusEl) return;
      const m = metrics();
      const bridgeError = bridgeStatus().error;
      const error = m.policy.error || m.mt.configError || bridgeError || "";
      const held = m.policy.held || m.policy.reservedGap >= m.policy.high;
      const retrying = !error && (m.mt.cooldownMs > 0 || !m.mtActive && getMtPending() > 0 && m.mt.last?.kind === "failed");
      const state = error ? "需要处理" : m.policy.loading ? "等待设置" : retrying ? "等待重试" : m.pool.active || m.mtActive ? "运行中" : held ? "等待中文追上" : "就绪";
      const pill = box.querySelector(".pt-pill");
      if (pill) pill.dataset.tone = error ? "error" : held || retrying ? "held" : m.policy.loading ? "loading" : "normal";
      const stateEl = box.querySelector(".pt-state");
      if (stateEl) stateEl.textContent = state;
      const lead = box.querySelector(".pt-lead");
      if (lead) lead.textContent = "中文 " + m.translated;
      statusEl.textContent = safe(error || (held ? "原文已领先，暂缓识别；等待中文追上（正常调度）" : lastMsg));
      statusEl.classList.toggle("pt-error", !!error);
      const stats = box.querySelector(".pt-stats");
      if (stats && expanded) stats.innerHTML = [
        ["缓冲", m.buffer],
        ["原文提前", m.processed],
        ["中文提前", m.translated],
        ["ASR 活动", String(m.pool.active)],
        ["MT 活动", String(m.mtActive)],
        ["待译字幕", String(getMtPending())]
      ].map(([label, value]) => "<div>" + label + "<strong>" + esc(value) + "</strong></div>").join("");
    }
    function clearCues() {
      cues = [];
      maxEnd = [];
      if (txtEl) {
        txtEl.innerHTML = "";
        txtEl.dataset.k = "";
      }
      status("已清空当前字幕");
    }
    function applyDisplay() {
      if (!box) return;
      box.style.fontSize = cfg.fontSize + "px";
      box.style.bottom = "max(env(safe-area-inset-bottom,0px)," + clamp(cfg.subtitleBottomVh ?? 9, 4, 40) + "vh)";
      box.style.setProperty("--pt-bg", String(clamp(cfg.subtitleBackgroundOpacity ?? 0.48, 0, 0.8)));
      syncControls();
    }
    function setFont(delta) {
      cfg.fontSize = clamp(cfg.fontSize + delta, 12, 64);
      applyDisplay();
      saveCfg();
    }
    function syncControls() {
      if (!cfgEl) return;
      const values = {
        fontSize: String(cfg.fontSize),
        subtitleBottomVh: String(cfg.subtitleBottomVh ?? 9),
        subtitleBackgroundOpacity: String(cfg.subtitleBackgroundOpacity ?? 0.48),
        offset: offset.toFixed(2),
        mode,
        lang: cfg.lang
      };
      cfgEl.querySelectorAll("[data-setting]").forEach((input) => {
        if (input.dataset.setting === "translate" && input instanceof HTMLInputElement) input.checked = cfg.translate;
        else input.value = values[input.dataset.setting || ""] || "";
      });
      cfgEl.querySelectorAll("[data-output]").forEach((output) => {
        const key = output.dataset.output || "";
        output.value = key === "fontSize" ? cfg.fontSize + "px" : key === "subtitleBottomVh" ? (cfg.subtitleBottomVh ?? 9) + "vh" : Math.round((cfg.subtitleBackgroundOpacity ?? 0.48) * 100) + "%";
      });
      box?.querySelectorAll('[data-a="mode"]').forEach((el) => {
        el.textContent = MODE_LABEL[mode];
      });
      const note = cfgEl.querySelector("[data-refresh-note]");
      if (note) note.hidden = !needsRefresh;
      cfgEl.querySelectorAll("[data-tune]").forEach((el) => el.setAttribute("aria-pressed", String(Number(el.dataset.val) === stagedBucketSec)));
    }
    function refreshVideos() {
      videoChoices = [...document.querySelectorAll("video")];
      const select = cfgEl?.querySelector("[data-video]");
      if (!select) return;
      select.innerHTML = videoChoices.map((v, i) => '<option value="' + i + '">' + (i + 1) + " · " + Math.round(v.clientWidth) + " × " + Math.round(v.clientHeight) + " · " + (Number.isFinite(v.duration) ? Math.round(v.duration) + "s" : "时长未知") + (v === video() ? "（当前）" : "") + "</option>").join("");
      select.value = String(videoChoices.indexOf(video()));
    }
    function setTab(tab) {
      activeTab = tab;
      cfgEl?.querySelectorAll('[role="tab"]').forEach((el) => {
        const selected = el.dataset.tab === tab;
        el.setAttribute("aria-selected", String(selected));
        el.tabIndex = selected ? 0 : -1;
      });
      cfgEl?.querySelectorAll('[role="tabpanel"]').forEach((el) => {
        el.hidden = el.dataset.panel !== tab;
      });
      if (tab === "diagnostics") renderDiag();
    }
    function openDrawer(tab = "display") {
      if (!cfgEl) return;
      if (!drawerOpen) returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      drawerOpen = true;
      cfgEl.hidden = false;
      cfgEl.style.display = "block";
      box?.querySelectorAll('[data-a="cfg"],[data-a="diag"]').forEach((el) => el.setAttribute("aria-expanded", "true"));
      syncControls();
      refreshVideos();
      setTab(tab);
      cfgEl.querySelector('[role="tab"][aria-selected="true"]')?.focus();
    }
    function closeDrawer() {
      if (!cfgEl) return;
      drawerOpen = false;
      cfgEl.hidden = true;
      cfgEl.style.display = "none";
      box?.querySelectorAll('[data-a="cfg"],[data-a="diag"]').forEach((el) => el.setAttribute("aria-expanded", "false"));
      if (returnFocus?.isConnected) returnFocus.focus();
    }
    function setHidden(value) {
      hidden = value;
      if (value) closeDrawer();
      if (box) box.hidden = value;
      if (restoreEl) restoreEl.hidden = !value;
      if (!value) {
        invalidate();
        render();
        box?.querySelector('[data-a="expand"]')?.focus();
      }
    }
    async function copyDiagnostics() {
      renderDiag();
      const feedback = cfgEl?.querySelector("[data-copy-status]");
      const fallback = cfgEl?.querySelector("[data-copy-fallback]");
      try {
        if (!navigator.clipboard?.writeText) throw new Error("clipboard unavailable");
        await navigator.clipboard.writeText(diagnosticCopy);
        if (feedback) feedback.textContent = "已复制脱敏诊断（不含字幕正文、地址或密钥）";
        if (fallback) fallback.hidden = true;
      } catch {
        if (feedback) feedback.textContent = "无法自动复制，请在下方选择并手动复制脱敏文本。";
        if (fallback) {
          fallback.value = diagnosticCopy;
          fallback.hidden = false;
          fallback.focus();
          fallback.select();
        }
      }
    }
    function mount() {
      if (mounted || !document.body || !document.querySelector("video")) return;
      mounted = true;
      box = document.createElement("div");
      box.id = "pretrans-box";
      box.innerHTML = "<style>" + overlayCss + '</style><div class="t" aria-live="off"></div><div class="pt-controls"><div class="pt-pill"><button data-a="expand" aria-expanded="false" aria-controls="pretrans-summary" aria-label="展开运行状态"><i class="pt-dot" aria-hidden="true"></i><span class="pt-state">等待音频</span><span class="pt-lead">中文 —</span></button><button data-a="cfg" aria-expanded="false" aria-controls="pretrans-cfg" aria-label="打开字幕设置">设置</button></div><div class="pt-summary" id="pretrans-summary" hidden><div class="pt-stats"></div><div class="s"></div><div class="pt-actions"><button data-a="mode" aria-label="切换字幕模式">' + MODE_LABEL[mode] + '</button><button data-a="fs-" aria-label="减小字幕字号">A−</button><button data-a="fs+" aria-label="增大字幕字号">A＋</button><button data-a="diag" aria-expanded="false" aria-controls="pretrans-cfg">诊断</button><button data-a="srv">接口</button><button data-a="hide">隐藏</button></div></div></div>';
      document.body.appendChild(box);
      txtEl = box.querySelector(".t");
      statusEl = box.querySelector(".s");
      cfgEl = document.createElement("div");
      cfgEl.id = "pretrans-cfg";
      cfgEl.hidden = true;
      cfgEl.style.display = "none";
      cfgEl.innerHTML = '<div class="pt-backdrop" data-a="close" aria-hidden="true"></div><section class="pt-drawer" role="dialog" aria-modal="true" aria-labelledby="pretrans-settings-title" tabindex="-1"><header class="pt-head"><h2 id="pretrans-settings-title">字幕设置 <small>TS ' + esc(VERSION) + '</small></h2><button data-a="close" aria-label="关闭设置">关闭</button></header><div class="pt-tabs" role="tablist" aria-label="设置分类">' + [["display", "显示"], ["recognition", "识别翻译"], ["advanced", "高级"], ["diagnostics", "诊断"]].map(([id, label]) => '<button role="tab" id="pretrans-tab-' + id + '" data-tab="' + id + '" aria-selected="false" aria-controls="pretrans-panel-' + id + '">' + label + "</button>").join("") + '</div><div class="pt-body"><section role="tabpanel" id="pretrans-panel-display" aria-labelledby="pretrans-tab-display" data-panel="display"><label class="pt-field"><span>字幕模式</span><select data-setting="mode"><option value="both">双语 · 中文大 / 原文小</option><option value="zh">仅中文</option><option value="orig">仅原文</option></select></label><label class="pt-field"><span>字号 <output data-output="fontSize"></output></span><input type="range" data-setting="fontSize" min="12" max="64" step="1"></label><label class="pt-field"><span>字幕距底部 <output data-output="subtitleBottomVh"></output></span><input type="range" data-setting="subtitleBottomVh" min="4" max="40" step="1"></label><label class="pt-field"><span>字幕背景浓度 <output data-output="subtitleBackgroundOpacity"></output></span><input type="range" data-setting="subtitleBackgroundOpacity" min="0" max="0.8" step="0.01"></label><label class="pt-field"><span>字幕时间偏移（秒，正值提前）</span><input type="number" data-setting="offset" min="-120" max="120" step="0.25"></label><p class="pt-help">即时生效并保存。快捷键 Alt + [ / ] 调整时间，Alt + 0 归零。手机安全区始终保留。</p><button data-a="hide">隐藏界面与字幕</button></section><section role="tabpanel" id="pretrans-panel-recognition" aria-labelledby="pretrans-tab-recognition" data-panel="recognition" hidden><label class="pt-field"><span>源语言</span><select data-setting="lang">' + LANGS.map((lang) => '<option value="' + lang + '">' + ({ auto: "自动检测", en: "英语", ja: "日语", ko: "韩语", zh: "中文" }[lang] || lang) + "</option>").join("") + '</select></label><label class="pt-field pt-row"><input type="checkbox" data-setting="translate" style="width:24px;height:24px;min-height:44px"> 启用中文翻译</label><button data-a="srv" class="pt-primary">识别 / 翻译接口设置</button><p class="pt-help">在网络模块的私有面板管理服务、模型、并发与密钥。本界面不读取或保存密钥。</p><label class="pt-field"><span>主视频</span><select data-video aria-label="选择主视频"></select></label><button data-a="video">刷新视频列表</button><p class="pt-help">选择后沿用原有调度行为；暂停不会自动切换视频。</p></section><section role="tabpanel" id="pretrans-panel-advanced" aria-labelledby="pretrans-tab-advanced" data-panel="advanced" hidden><h3>识别桶大小</h3><div class="pt-row">' + [10, 15, 20, 24, 25, 30].map((n) => '<button data-tune="bucketSec" data-val="' + n + '" aria-pressed="false">' + n + "s</button>").join("") + '</div><p class="pt-help">仅修改下次加载配置，不自动刷新、不改变当前调度。</p><div class="pt-card pt-warning" data-refresh-note hidden>设置已保存，需刷新后生效。<br><button data-a="reload" class="pt-primary">现在刷新页面</button></div><h3>维护</h3><div class="pt-row"><button data-a="dbg">调试日志：' + (isDebug() ? "开" : "关") + '</button><button data-a="clear" class="pt-danger">清空当前字幕</button><button data-a="reset">重置播放设置</button></div><p class="pt-help">清空会移除当前字幕并清理翻译状态，不清除接口配置，也不会主动重跑全部音频。</p></section><section role="tabpanel" id="pretrans-panel-diagnostics" aria-labelledby="pretrans-tab-diagnostics" data-panel="diagnostics" hidden><div class="pt-row" style="margin-top:12px"><button data-a="copy">复制脱敏诊断</button><span data-copy-status role="status" class="pt-help"></span></div><label class="pt-field"><textarea data-copy-fallback readonly hidden aria-label="脱敏诊断文本，请手动复制"></textarea></label><div id="pretrans-diag"></div></section></div></section>';
      document.body.appendChild(cfgEl);
      diagEl = cfgEl.querySelector("#pretrans-diag");
      restoreEl = document.createElement("button");
      restoreEl.id = "pretrans-restore";
      restoreEl.textContent = "CC 恢复字幕";
      restoreEl.setAttribute("aria-label", "恢复字幕与控制界面");
      restoreEl.hidden = true;
      restoreEl.onclick = () => setHidden(false);
      document.body.appendChild(restoreEl);
      applyDisplay();
      function action(e) {
        if (!(e.target instanceof Element)) return;
        const target = e.target.closest("[data-a],[data-tab],[data-tune]");
        if (!target) return;
        if (target.dataset.tab) {
          setTab(target.dataset.tab);
          return;
        }
        if (target.dataset.tune === "bucketSec") {
          const value = Number(target.dataset.val);
          if (![10, 15, 20, 24, 25, 30].includes(value)) return;
          setTune({ bucketSec: value });
          cfg.bucketSec = runningBucketSec;
          stagedBucketSec = value;
          needsRefresh = true;
          syncControls();
          return;
        }
        switch (target.dataset.a) {
          case "expand": {
            expanded = !expanded;
            target.setAttribute("aria-expanded", String(expanded));
            target.setAttribute("aria-label", expanded ? "收起运行状态" : "展开运行状态");
            const summary = box?.querySelector(".pt-summary");
            if (summary) summary.hidden = !expanded;
            status();
            break;
          }
          case "fs+":
            setFont(2);
            break;
          case "fs-":
            setFont(-2);
            break;
          case "mode":
            mode = MODES[(MODES.indexOf(mode) + 1) % MODES.length];
            cfg.mode = mode;
            saveCfg();
            syncControls();
            invalidate();
            render();
            break;
          case "cfg":
            openDrawer();
            break;
          case "diag":
            openDrawer("diagnostics");
            break;
          case "close":
            closeDrawer();
            break;
          case "srv":
            closeDrawer();
            onConfigChange("providers");
            break;
          case "video":
            refreshVideos();
            break;
          case "hide":
            setHidden(true);
            restoreEl?.focus();
            break;
          case "copy":
            void copyDiagnostics();
            break;
          case "dbg":
            setDebug(!isDebug());
            target.textContent = "调试日志：" + (isDebug() ? "开" : "关");
            break;
          case "clear":
            if (confirm("清空当前字幕？这会清理当前字幕与翻译状态，不会删除接口配置。")) {
              onClear();
              clearCues();
            }
            break;
          case "reload":
            location.reload();
            break;
          case "reset":
            if (confirm("重置播放设置？接口密钥不受影响，需手动刷新生效。")) {
              clearTune();
              resetCfg();
              needsRefresh = true;
              syncControls();
            }
            break;
        }
      }
      box.addEventListener("click", action);
      cfgEl.addEventListener("click", action);
      cfgEl.addEventListener("input", (event) => {
        const input = event.target;
        if (!(input instanceof HTMLInputElement)) return;
        const setting = input.dataset.setting, value = Number(input.value);
        if (!Number.isFinite(value)) return;
        if (setting === "fontSize") cfg.fontSize = clamp(value, 12, 64);
        else if (setting === "subtitleBottomVh") cfg.subtitleBottomVh = clamp(value, 4, 40);
        else if (setting === "subtitleBackgroundOpacity") cfg.subtitleBackgroundOpacity = clamp(value, 0, 0.8);
        else return;
        applyDisplay();
        saveCfg();
        render();
      });
      cfgEl.addEventListener("change", (event) => {
        const input = event.target;
        if (!(input instanceof HTMLSelectElement || input instanceof HTMLInputElement)) return;
        if (input instanceof HTMLSelectElement && input.hasAttribute("data-video")) {
          const choice = videoChoices[Number(input.value)];
          if (choice?.isConnected) {
            selectVideo(choice);
            onSeek();
            status("已选择主视频");
          }
          return;
        }
        switch (input.dataset.setting) {
          case "offset": {
            const value = Number(input.value);
            if (Number.isFinite(value)) {
              offset = clamp(value, -120, 120);
              cfg.offset = offset;
              invalidate();
              render();
            }
            break;
          }
          case "mode":
            if (MODES.includes(input.value)) {
              mode = input.value;
              cfg.mode = mode;
              invalidate();
              render();
            }
            break;
          case "lang":
            if (LANGS.includes(input.value)) {
              cfg.lang = input.value;
              onConfigChange("lang");
            }
            break;
          case "translate":
            if (input instanceof HTMLInputElement) {
              cfg.translate = input.checked;
              onConfigChange("translate");
            }
            break;
          default:
            return;
        }
        saveCfg();
        syncControls();
        status();
      });
      document.addEventListener("keydown", (event) => {
        if (!drawerOpen || !cfgEl) return;
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          closeDrawer();
          return;
        }
        const target = event.target;
        if (target instanceof HTMLElement && target.getAttribute("role") === "tab" && ["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
          const tabs = [...cfgEl.querySelectorAll('[role="tab"]')];
          const index = tabs.indexOf(target), next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : (index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
          setTab(tabs[next].dataset.tab || "display");
          tabs[next].focus();
          event.preventDefault();
          return;
        }
        if (event.key !== "Tab") return;
        const focusables = [...cfgEl.querySelectorAll('button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea,[tabindex="0"]')].filter((el) => !el.closest("[hidden]") && el.getAttribute("tabindex") !== "-1");
        const first = focusables[0], last = focusables[focusables.length - 1];
        if (event.shiftKey && (document.activeElement === first || !cfgEl.contains(document.activeElement))) {
          last?.focus();
          event.preventDefault();
        } else if (!event.shiftKey && (document.activeElement === last || !cfgEl.contains(document.activeElement))) {
          first?.focus();
          event.preventDefault();
        }
      }, true);
      setInterval(render, 100);
      setInterval(() => {
        if (!hidden) status();
        if (drawerOpen && activeTab === "diagnostics") renderDiag();
      }, 1e3);
      document.addEventListener("seeking", (e) => {
        const v = video();
        if (!v || e.target !== v) return;
        const t = v.currentTime;
        dbg("seek ->", t.toFixed(1));
        if (txtEl) txtEl.dataset.k = "";
        onSeek(t);
      }, true);
      function moveToFullscreen() {
        const root = document.fullscreenElement || document.body;
        for (const el of [box, cfgEl, restoreEl]) if (el && !root.contains(el)) root.appendChild(el);
      }
      document.addEventListener("fullscreenchange", moveToFullscreen);
      moveToFullscreen();
      window.addEventListener("keydown", (e) => {
        if (!e.altKey || drawerOpen || e.target instanceof HTMLElement && (e.target.isContentEditable || /INPUT|TEXTAREA|SELECT/.test(e.target.tagName))) return;
        if (e.key === "[") offset -= 0.25;
        else if (e.key === "]") offset += 0.25;
        else if (e.key === "0") offset = 0;
        else return;
        offset = clamp(offset, -120, 120);
        cfg.offset = offset;
        saveCfg();
        syncControls();
        e.preventDefault();
      });
      status("已就绪");
    }
    const timer = setInterval(() => {
      if (!mounted) mount();
      else clearInterval(timer);
    }, 500);
    return { addCues, replaceByRange, invalidate, status, mount, clearCues, get cues() {
      return cues;
    } };
  }

  // src/rpc-common.ts
  var BRIDGE_VERSION = VERSION;
  function isLocalMessage(event) {
    const origin = window.location.origin;
    if (event.origin !== origin) return false;
    if (event.source == null || event.source === window) return true;
    try {
      if (typeof unsafeWindow !== "undefined" && event.source === unsafeWindow) return true;
    } catch {
    }
    return false;
  }

  // src/rpc-contract.ts
  function isRpcOp(value) {
    return value === "ping" || value === "providers" || value === "asr" || value === "mt";
  }
  function text(value, label, max = 1e3) {
    if (typeof value !== "string" || !value.trim() || value.length > max) throw new TypeError("无效的 " + label);
  }
  function fields(p, allowed) {
    if (Object.keys(p).some((key) => !allowed.includes(key))) throw new TypeError("RPC payload 含未知字段");
  }
  function buffer(value) {
    try {
      const getter = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength")?.get;
      return !!getter && typeof getter.call(value) === "number";
    } catch {
      return false;
    }
  }
  function legacy(value) {
    if (!isRecord(value)) throw new TypeError("无效的旧设置");
    fields(value, ["server", "llmModel"]);
    const out = {};
    if (value.server !== void 0) {
      text(value.server, "旧服务地址", 8192);
      const u = new URL(value.server);
      if (!["http:", "https:"].includes(u.protocol)) throw new TypeError("旧服务仅允许http(s)");
      out.server = value.server;
    }
    if (value.llmModel !== void 0) {
      text(value.llmModel, "旧翻译模型", 160);
      out.llmModel = value.llmModel;
    }
    return out;
  }
  function parseRequest(op, value) {
    if (!isRpcOp(op) || !isRecord(value)) throw new TypeError("不支持的RPC请求");
    if (op === "ping") {
      fields(value, []);
      return { op, payload: {} };
    }
    if (op === "providers") {
      fields(value, ["action", "legacy"]);
      if (value.action !== "get" && value.action !== "open") throw new TypeError("仅允许读取或打开接口设置");
      const payload2 = { action: value.action };
      if (value.legacy !== void 0) payload2.legacy = legacy(value.legacy);
      return { op, payload: payload2 };
    }
    if (typeof value.providerRevision !== "number" || !Number.isSafeInteger(value.providerRevision) || value.providerRevision < 0) throw new TypeError("缺少接口配置版本");
    if (op === "asr") {
      fields(value, ["providerRevision", "lang", "mime", "buf"]);
      const audio = buffer(value.buf) ? value.buf : ArrayBuffer.isView(value.buf) ? new Uint8Array(value.buf.buffer, value.buf.byteOffset, value.buf.byteLength).slice().buffer : null;
      if (!audio || !audio.byteLength || audio.byteLength > 25 * 1048576) throw new TypeError("音频必须为1字节至25MiB的ArrayBuffer或二进制视图");
      const payload2 = { providerRevision: value.providerRevision, buf: audio };
      if (value.lang !== void 0) {
        text(value.lang, "lang");
        payload2.lang = value.lang;
      }
      if (value.mime !== void 0) {
        text(value.mime, "mime");
        payload2.mime = value.mime;
      }
      return { op, payload: payload2 };
    }
    fields(value, ["providerRevision", "target", "texts"]);
    text(value.target, "target", 40);
    if (!Array.isArray(value.texts) || value.texts.length === 0 || value.texts.length > 4) throw new TypeError("texts必须是1–4条字符串数组");
    const texts = Array.from(value.texts, (x) => {
      text(x, "texts", 2e4);
      return x;
    });
    const payload = { providerRevision: value.providerRevision, target: value.target, texts };
    return { op, payload };
  }
  function dispatch(handlers, request, options) {
    switch (request.op) {
      case "ping":
        return Promise.resolve(handlers.ping(request.payload, options));
      case "providers":
        return Promise.resolve(handlers.providers(request.payload, options));
      case "asr":
        return Promise.resolve(handlers.asr(request.payload, options));
      case "mt":
        return Promise.resolve(handlers.mt(request.payload, options));
    }
  }

  // src/rpc-client.ts
  var session = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
  var seq = 0;
  var installed2 = false;
  var ready = false;
  var helloTimer = null;
  var peerVersion = null;
  var readyError = "";
  var directHandlers = null;
  var pending = /* @__PURE__ */ new Map();
  var probeId = session + ":probe";
  function getBridgeStatus() {
    return { ready, version: peerVersion, error: readyError, mode: directHandlers ? "direct" : "bridge" };
  }
  function named(message, name) {
    return Object.assign(new Error(message), { name });
  }
  function post(message, transfer = []) {
    window.postMessage({ ch: CHANNEL, ...message }, "*", transfer);
  }
  function probe() {
    try {
      post({ dir: "hello", op: "ping" });
      post({ dir: "req", id: probeId, op: "ping", payload: {}, deadlineAt: Date.now() + 3e3 });
    } catch {
    }
  }
  function stopHelloIfReady() {
    if (ready && helloTimer) {
      clearInterval(helloTimer);
      helloTimer = null;
    }
  }
  function settle(id, error, data) {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    clearTimeout(p.timer);
    clearTimeout(p.handshakeTimer);
    p.signal?.removeEventListener("abort", p.onAbort);
    stopHelloIfReady();
    if (error) p.reject(error);
    else p.resolve(data);
  }
  function cancel(id, error) {
    if (!pending.has(id)) return;
    try {
      post({ dir: "cancel", id });
    } catch {
    }
    settle(id, error);
  }
  function flush() {
    if (!ready) return;
    for (const [id, p] of pending) {
      if (p.sent) continue;
      if (p.signal?.aborted) {
        cancel(id, named("请求已取消", "AbortError"));
        continue;
      }
      if (Date.now() >= p.deadlineAt) {
        cancel(id, named("请求超时（含网络模块启动）", "TimeoutError"));
        continue;
      }
      try {
        clearTimeout(p.handshakeTimer);
        p.sent = true;
        post({ dir: "req", id, op: p.op, payload: p.payload, deadlineAt: p.deadlineAt }, p.transfer);
        p.payload = null;
        p.transfer = [];
      } catch (error) {
        settle(id, asError(error));
      }
    }
    stopHelloIfReady();
  }
  function waitForReady() {
    if (ready) {
      flush();
      return;
    }
    if (!helloTimer) {
      helloTimer = setInterval(probe, 1e3);
      helloTimer.unref?.();
    }
    probe();
  }
  function peerReady(version) {
    peerVersion = typeof version === "string" ? version : "旧版/未知";
    if (version !== BRIDGE_VERSION) {
      ready = false;
      readyError = "网络模块版本不匹配，请停用其它版本并刷新";
      for (const [id, p] of pending) if (!p.sent) settle(id, named(readyError, "BridgeVersionError"));
      return;
    }
    readyError = "";
    ready = true;
    stopHelloIfReady();
    flush();
  }
  function installClient() {
    if (directHandlers || installed2) return;
    installed2 = true;
    window.addEventListener("message", (event) => {
      if (!isLocalMessage(event)) return;
      const d = event.data;
      if (!isRecord(d) || d.ch !== CHANNEL) return;
      if (d.dir === "ready" && d.data === "pong") {
        peerReady(d.bridgeVersion);
        return;
      }
      if (d.dir === "res" && d.id === probeId && d.ok === true && d.data === "pong") {
        peerReady(d.bridgeVersion);
        return;
      }
      if (d.dir !== "res" || typeof d.id !== "string" || !pending.has(d.id)) return;
      if (d.ok === true) settle(d.id, null, d.data);
      else if (d.ok === false) settle(d.id, named(typeof d.error === "string" ? d.error : "未知错误", typeof d.errorName === "string" ? d.errorName : "Error"));
    });
    waitForReady();
  }
  function rpc(op, payload, transfer = null, timeoutMs, options = {}) {
    if (directHandlers) return directRpc(directHandlers, op, payload, timeoutMs, options);
    installClient();
    return new Promise((resolve, reject) => {
      if (!isRpcOp(op)) {
        reject(new Error("不支持的RPC操作"));
        return;
      }
      const signal = options.signal;
      if (signal?.aborted) {
        reject(named("请求已取消", "AbortError"));
        return;
      }
      const limit = requestTimeout(op, timeoutMs);
      if (!Number.isFinite(limit) || limit <= 0) {
        reject(new TypeError("timeout必须为正数"));
        return;
      }
      const id = session + ":" + ++seq;
      const p = {
        resolve,
        reject,
        op,
        payload,
        transfer: transfer || [],
        signal,
        sent: false,
        deadlineAt: Date.now() + limit,
        onAbort: () => cancel(id, named("请求已取消", "AbortError"))
      };
      pending.set(id, p);
      p.timer = setTimeout(() => cancel(id, named(p.sent ? "服务端响应超时" : "网络模块未就绪", p.sent ? "TimeoutError" : "BridgeNotReadyError")), limit);
      if (!ready) p.handshakeTimer = setTimeout(() => {
        if (!pending.has(id) || p.sent) return;
        readyError = "网络模块未响应，请确认TS脚本为" + BRIDGE_VERSION;
        cancel(id, named(readyError, "BridgeNotReadyError"));
      }, Math.min(limit, 8e3));
      signal?.addEventListener("abort", p.onAbort, { once: true });
      if (signal?.aborted) p.onAbort();
      else waitForReady();
    });
  }
  function requestTimeout(op, requested) {
    const max = op === "mt" ? 3e4 : op === "asr" ? 18e4 : 1e4;
    return Math.min(requested ?? (op === "ping" ? 3e3 : max), max);
  }
  function directRpc(handlers, op, payload, timeoutMs, options) {
    return new Promise((resolve, reject) => {
      const timeout = requestTimeout(op, timeoutMs);
      if (!Number.isFinite(timeout) || timeout <= 0) {
        reject(new TypeError("timeout必须为正数"));
        return;
      }
      const controller2 = new AbortController(), external = options.signal;
      let settled = false, timer;
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        external?.removeEventListener("abort", cancelRequest);
        if (error) reject(error);
        else resolve(value);
      };
      const cancelRequest = () => {
        const error = named("请求已取消", "AbortError");
        controller2.abort(error);
        finish(error);
      };
      if (external?.aborted) {
        cancelRequest();
        return;
      }
      external?.addEventListener("abort", cancelRequest, { once: true });
      const deadlineAt = Date.now() + timeout;
      timer = setTimeout(() => {
        const error = named("服务请求超时（检查跨域授权和服务器）", "TimeoutError");
        controller2.abort(error);
        finish(error);
      }, timeout);
      Promise.resolve().then(() => {
        if (controller2.signal.aborted) throw controller2.signal.reason;
        return dispatch(handlers, parseRequest(op, payload), { signal: controller2.signal, deadlineAt, timeoutMs: timeout, origin: window.location.origin });
      }).then((data) => finish(null, data), (error) => finish(asError(error)));
    });
  }

  // src/cues.ts
  function buildCues(res, base, winLo, winHi, cfg, isFinal) {
    const out = [];
    const words = res.words || [];
    if (words.length) {
      let cur = [];
      const flushLine = () => {
        if (!cur.length) return;
        const text2 = cur.map((w) => w.word).join("").trim();
        if (text2) {
          out.push({
            a: base + cur[0].start,
            b: base + cur[cur.length - 1].end,
            o: text2,
            z: ""
          });
        }
        cur = [];
      };
      for (const w of words) {
        cur.push(w);
        const text2 = cur.map((x) => x.word).join("").trim();
        const dur = cur[cur.length - 1].end - cur[0].start;
        const strong = /[.!?。！？;；]["')\\]]?$/.test(w.word.trim());
        const soft = /[,，、:：]["')\\]]?$/.test(w.word.trim());
        if (strong && text2.length >= 8 || soft && text2.length >= 20 || text2.length >= cfg.maxLineChars || dur >= cfg.maxLineSec) {
          flushLine();
        }
      }
      flushLine();
    } else {
      for (const s of res.segments || []) {
        const t = (s.text || "").trim();
        if (t) out.push({ a: base + s.start, b: base + s.end, o: t, z: "" });
      }
    }
    return out.filter((c) => Number.isFinite(c.a) && Number.isFinite(c.b) && c.b > c.a && c.b > winLo - 0.1 && c.a < winHi + 0.1);
  }

  // src/progress.ts
  var EPS2 = 0.1;
  function mergeRanges(ranges) {
    const out = [];
    for (const [a, b] of ranges.filter(([a2, b2]) => Number.isFinite(a2) && Number.isFinite(b2) && b2 > a2).sort((a2, b2) => a2[0] - b2[0])) {
      const last = out[out.length - 1];
      if (last && a <= last[1] + EPS2) last[1] = Math.max(last[1], b);
      else out.push([a, b]);
    }
    return out;
  }
  function frontier(ranges, anchor) {
    let end = anchor;
    for (const [a, b] of mergeRanges(ranges)) {
      if (b <= end) continue;
      if (a > end + EPS2) break;
      end = b;
    }
    return end;
  }
  function subtract(range, holes) {
    const out = [];
    let cursor = range[0];
    for (const [a, b] of mergeRanges(holes)) {
      if (b <= cursor || a >= range[1]) continue;
      if (a > cursor) out.push([cursor, Math.min(a, range[1])]);
      cursor = Math.max(cursor, b);
      if (cursor >= range[1]) break;
    }
    if (cursor < range[1]) out.push([cursor, range[1]]);
    return out;
  }
  function createProgress() {
    const windows = /* @__PURE__ */ new Map();
    function record(a, b, cues = []) {
      const key = a.toFixed(4) + "|" + b.toFixed(4);
      const previous = windows.get(key);
      const refs = [.../* @__PURE__ */ new Set([...previous?.cues || [], ...cues])];
      windows.set(key, { a, b, cues: refs });
    }
    function snapshot(anchor, translationEnabled = true) {
      const originals = mergeRanges([...windows.values()].map((w) => [w.a, w.b]));
      const blocked = [];
      if (translationEnabled) {
        for (const w of windows.values()) for (const c of w.cues) {
          if (typeof c.z === "string" && c.z.trim()) continue;
          if (c.b <= anchor) continue;
          const a = Math.max(anchor, w.a, c.a), b = Math.min(w.b, c.b);
          if (b > a) blocked.push([a, b]);
        }
      }
      const holes = mergeRanges(blocked);
      const translated = mergeRanges(originals.flatMap((r) => subtract(r, holes)));
      const asrEnd = frontier(originals, anchor);
      const translationEnd = frontier(translated, anchor);
      const firstPending = holes.length ? holes[0][0] : null;
      const budgetRanges = firstPending === null ? [] : originals.map(([a, b]) => [Math.max(anchor, firstPending, a), b]).filter(([a, b]) => b > a);
      const backlog = budgetRanges.reduce((sum, [a, b]) => sum + b - a, 0);
      const hasAsr = originals.some(([a, b]) => a <= anchor + EPS2 && b >= anchor - EPS2);
      const hasTranslation = translated.some(([a, b]) => a <= anchor + EPS2 && b >= anchor - EPS2);
      let pastAsr = null, pastTranslation = null;
      for (const [, b] of originals) if (b <= anchor) pastAsr = b;
      for (const [, b] of translated) if (b <= anchor) pastTranslation = b;
      return {
        asrEnd,
        translationEnd,
        gap: Math.max(0, asrEnd - translationEnd),
        backlog,
        budgetRanges,
        asrDisplayEnd: hasAsr ? asrEnd : pastAsr,
        translationDisplayEnd: hasTranslation ? translationEnd : pastTranslation,
        originals,
        translated
      };
    }
    function projected(snapshot2, jobs, anchor) {
      return mergeRanges([
        ...snapshot2.budgetRanges,
        ...jobs.filter((j) => j.t1 > anchor).map((j) => [Math.max(anchor, j.t0), j.t1])
      ]).reduce((sum, [a, b]) => sum + b - a, 0);
    }
    function prune(anchor, maxWindows = 1600) {
      if (windows.size <= maxWindows) return;
      const oldest = [...windows.entries()].filter(([, w]) => w.b < anchor).sort((a, b) => a[1].a - b[1].a);
      for (const [key] of oldest) {
        if (windows.size <= maxWindows) break;
        windows.delete(key);
      }
    }
    return { record, snapshot, projected, prune, clear: () => windows.clear(), size: () => windows.size };
  }

  // src/translation-pool.ts
  function createTranslationPool({
    getCues,
    getTime,
    getConcurrency = () => 1,
    enabled,
    translate,
    onCommit = () => {
    },
    onError = () => {
    }
  }) {
    const workers = Array.from({ length: 4 }, (_, i) => ({ id: i + 1, running: false, token: null }));
    const reserved = /* @__PURE__ */ new Set();
    const timing = createAttemptTiming();
    let retries = /* @__PURE__ */ new WeakMap();
    let generation = 0, disposed = false, pumping = false;
    let last = null;
    let error = null;
    let cooldownUntil = 0, rateFailures = 0;
    const tokens = () => workers.map((w) => w.token).filter((token) => token !== null);
    const limit = () => Math.max(1, Math.min(4, Math.floor(Number(getConcurrency()) || 1)));
    const time = () => {
      const t = getTime();
      return Number.isFinite(t) ? t : 0;
    };
    function eligible(c, t) {
      const retry = retries.get(c);
      return !c.z && c.b > t && (retry?.count || 0) < 3 && (retry?.at || 0) <= Date.now() && !reserved.has(c);
    }
    function candidates() {
      const t = time();
      return getCues().filter((c) => eligible(c, t)).sort((a, b) => {
        const ac = a.a <= t && a.b > t, bc = b.a <= t && b.b > t;
        if (ac !== bc) return ac ? -1 : 1;
        return ac ? Math.abs((a.a + a.b) / 2 - t) - Math.abs((b.a + b.b) / 2 - t) : a.a - b.a;
      });
    }
    function claim(worker) {
      if (disposed || !enabled() || worker.id > limit() || tokens().length >= limit() || Date.now() < cooldownUntil) return null;
      const batch = candidates().slice(0, 4);
      if (!batch.length) return null;
      const token = {
        batch,
        generation,
        workerId: worker.id,
        startedAt: performance.now(),
        t0: Math.min(...batch.map((c) => c.a)),
        t1: Math.max(...batch.map((c) => c.b)),
        controller: new AbortController()
      };
      for (const c of batch) reserved.add(c);
      worker.token = token;
      return token;
    }
    async function work(worker) {
      try {
        while (!disposed && worker.id <= limit()) {
          const token = claim(worker);
          if (!token) break;
          dbg("翻译开始", "#" + worker.id, token.batch.length + "句", \`[\${token.t0.toFixed(1)},\${token.t1.toFixed(1)}]\`);
          const attempt = timing.start();
          let outcome = "cancelled";
          try {
            const zh = await translate({ batch: token.batch, signal: token.controller.signal, workerId: worker.id });
            if (disposed || token.generation !== generation || token.controller.signal.aborted) continue;
            if (!Array.isArray(zh) || zh.length !== token.batch.length || zh.some((s) => typeof s !== "string" || !s.trim())) {
              throw new Error("译文数量/格式不符");
            }
            outcome = "success";
            token.batch.forEach((c, i) => {
              c.z = zh[i].trim();
              retries.delete(c);
            });
            last = { kind: "success", count: token.batch.length, ms: performance.now() - token.startedAt, at: Date.now() };
            if (Date.now() >= cooldownUntil) rateFailures = 0;
            dbg("翻译完成", "#" + worker.id, token.batch.length + "句", Math.round(last.ms) + "ms");
            onCommit(token.batch);
          } catch (cause) {
            const e = asError(cause);
            if (disposed || token.generation !== generation || token.controller.signal.aborted) continue;
            outcome = "failed";
            if (e.name !== "ProviderChangedError") {
              for (const c of token.batch) {
                const count = (retries.get(c)?.count || 0) + 1;
                retries.set(c, { count, at: Date.now() + count * 1500 });
              }
              if (e?.status === 429 || /HTTP\\s*429\\b|RateLimit|TooManyRequests/i.test(\`\${e?.name} \${e?.message}\`)) {
                cooldownUntil = Math.max(cooldownUntil, Date.now() + Math.min(3e4, 2e3 * 2 ** Math.min(rateFailures++, 4)));
              }
              error = {
                message: e.message || String(e),
                at: Date.now(),
                t0: token.t0,
                t1: token.t1,
                ms: performance.now() - token.startedAt
              };
              last = { kind: "failed", count: token.batch.length, ms: error.ms, at: error.at };
              dbgWarn("翻译失败", "#" + worker.id, error.message, "最多重试2次");
            }
            onError(e);
          } finally {
            attempt.finish(outcome);
            for (const c of token.batch) reserved.delete(c);
            if (worker.token === token) worker.token = null;
            wake();
          }
        }
      } finally {
        worker.running = false;
      }
    }
    function wake() {
      if (disposed || pumping) return;
      pumping = true;
      try {
        for (const worker of workers) {
          if (worker.id > limit() || tokens().length >= limit()) break;
          if (worker.running) continue;
          worker.running = true;
          void work(worker);
        }
      } finally {
        pumping = false;
      }
    }
    function cancelAll() {
      generation++;
      for (const token of tokens()) token.controller.abort();
    }
    function seek(at = time(), nearSec = 24) {
      for (const token of tokens()) {
        if (token.controller.signal.aborted) continue;
        if (token.batch.some((c) => c.b > at && c.a < at + nearSec)) continue;
        token.controller.abort();
        last = {
          kind: "cancelled",
          count: token.batch.length,
          ms: performance.now() - token.startedAt,
          at: Date.now(),
          message: "跳转后取消旧位置翻译"
        };
        dbg("跳转：取消旧翻译", "#" + token.workerId, \`[\${token.t0.toFixed(1)},\${token.t1.toFixed(1)}]\`);
      }
      wake();
    }
    function inflights() {
      return tokens().map((token) => ({
        workerId: token.workerId,
        t0: token.t0,
        t1: token.t1,
        count: token.batch.length,
        elapsedMs: performance.now() - token.startedAt,
        ...token.controller.signal.aborted ? { cancelled: true } : {}
      }));
    }
    function pending2() {
      const t = time();
      return getCues().filter((c) => !c.z && c.b > t && (retries.get(c)?.count || 0) < 3).length;
    }
    function status() {
      const jobs = inflights();
      return {
        active: jobs.length,
        concurrency: limit(),
        inflights: jobs,
        inflight: jobs.find((j) => !j.cancelled) || null,
        pending: pending2(),
        last,
        error,
        cooldownMs: Math.max(0, cooldownUntil - Date.now())
      };
    }
    const timer = setInterval(wake, 500);
    timer.unref?.();
    return {
      wake,
      seek,
      cancelAll,
      status,
      inflights,
      pending: pending2,
      timing: () => timing.snapshot(),
      resetRetries() {
        retries = /* @__PURE__ */ new WeakMap();
        cooldownUntil = 0;
        rateFailures = 0;
      },
      clearHistory() {
        last = null;
        error = null;
      },
      dispose() {
        disposed = true;
        clearInterval(timer);
        cancelAll();
      }
    };
  }

  // src/capture-main.ts
  function bootCapture() {
    if (window.__pretransBooted) {
      return window.__pretransVersion === VERSION && window.__pretransInitialized === true ? { ok: true, already: true, version: VERSION } : { ok: false, error: "存在旧版或未完成启动的脚本，请停用旧①②并刷新页面" };
    }
    window.__pretransBooted = true;
    window.__pretransVersion = VERSION;
    installClient();
    console.info("[pretrans] TypeScript " + VERSION + " 已加载");
    let overlay;
    let epoch = 0;
    let active = null;
    let mtPool;
    const progress = createProgress();
    let recognitionHeld = false;
    let providerConfig = null;
    let providerLoad = null;
    let providerReloadQueued = false;
    let lastProviderFetch = 0;
    let asrConfigError = "";
    let mtConfigError = "";
    let providerStatus = "正在读取接口设置";
    const legacyProviderConfig = { server: CFG.server, llmModel: CFG.llmModel };
    const staged = [];
    let stagedBytes = 0;
    let drainingStaged = false;
    const time = () => {
      const v = pickVideo();
      return v && Number.isFinite(v.currentTime) ? v.currentTime : 0;
    };
    const abortError = () => Object.assign(new Error("视频源已改变"), { name: "AbortError" });
    function liveBindingMatches() {
      const v = pickVideo();
      return !!active && v === active.video && getVideoSourceId(v) === active.sourceId;
    }
    const progressState = () => progress.snapshot(time(), CFG.translate);
    function processedEnd() {
      return progressState().asrDisplayEnd;
    }
    function shouldRecognize({ job, inflight = [] } = {}) {
      if (!providerConfig || asrConfigError) return false;
      if (!CFG.translate) {
        recognitionHeld = false;
        return true;
      }
      const t = time(), state = progress.snapshot(t, true);
      const previous = recognitionHeld;
      const backlog = Math.max(state.gap, state.backlog);
      if (recognitionHeld && backlog <= CFG.asrLeadLowSec) recognitionHeld = false;
      else if (!recognitionHeld && backlog >= CFG.asrLeadHighSec) recognitionHeld = true;
      const reserved = progress.projected(state, inflight, t);
      const projected = job ? progress.projected(state, [...inflight, job], t) : reserved;
      const existingEnd = Math.max(state.asrEnd, ...state.originals.map(([, b]) => b), ...inflight.map((j) => j.t1));
      const repairsGap = job && job.t0 <= state.asrEnd + 0.1 && job.t1 <= existingEnd + 0.1;
      const capacity = projected <= CFG.asrLeadHighSec + 0.1;
      if (previous !== recognitionHeld) dbg(recognitionHeld ? "原文领先中文过多，暂缓领桶" : "中文追上，恢复领桶", backlog.toFixed(1) + "s");
      return !!repairsGap || !recognitionHeld && capacity;
    }
    function mtStatus() {
      return { ...mtPool.status(), enabled: CFG.translate, configError: mtConfigError };
    }
    function cancelUnneededTranslation(t) {
      mtPool.seek(t, CFG.bucketSec);
    }
    function drainMt() {
      mtPool?.wake();
    }
    function resetSession(clearCues = true) {
      epoch++;
      mtPool?.cancelAll();
      batcher.clearAll();
      recognitionHeld = false;
      if (clearCues) {
        progress.clear();
        mtPool?.clearHistory();
        mtPool?.resetRetries();
        overlay?.clearCues();
      }
    }
    const batcher = createBatcher({
      cfg: CFG,
      getTime: time,
      onError: (e) => {
        if (e.name === "ProviderConfigError") {
          asrConfigError = e.message;
          overlay?.status("识别已暂停：" + e.message + "；请打开接口设置");
        } else if (e.name === "ProviderChangedError") void loadProviders(true);
      },
      canSchedule: shouldRecognize,
      onBatch: async (job) => {
        syncBinding();
        if (job.signal.aborted) throw abortError();
        const version = epoch;
        const config = providerConfig;
        if (!config) throw new Error("接口设置尚未加载");
        const stamp = performance.now();
        if (!active || !job.parts.length) throw new Error("没有可识别的音频");
        const sourceId = active.sourceId;
        const trackId = active.trackId;
        if (job.parts.some((p) => p.sourceId !== sourceId || p.trackId !== trackId)) throw new Error("音频源/轨道不一致，未发送");
        const chunks = [];
        const init = job.parts[0].init;
        if (init?.byteLength) chunks.push(init);
        if (/mp4/i.test(job.mime) && !init?.byteLength) throw new Error("缺少音轨初始化段，请刷新视频页面");
        chunks.push(...job.parts.map((p) => p.bytes));
        const size = chunks.reduce((n, p) => n + p.byteLength, 0);
        const buf = new Uint8Array(size);
        let pos = 0;
        for (const p of chunks) {
          buf.set(p, pos);
          pos += p.byteLength;
        }
        const base = job.parts[0].t0;
        overlay.status(getBridgeStatus().ready ? "识别中（若弹出跨域授权请选择允许）" : "等待网络模块，尚未发送音频");
        const res = await rpc("asr", {
          providerRevision: config.revision,
          lang: CFG.lang,
          mime: job.mime,
          buf: buf.buffer
        }, [buf.buffer], 18e4, { signal: job.signal });
        syncBinding();
        if (version !== epoch || job.signal.aborted || !liveBindingMatches()) throw abortError();
        if (!res || typeof res !== "object" || !Array.isArray(res.words) && !Array.isArray(res.segments)) {
          throw new Error("识别结果缺少时间戳，未标记处理成功");
        }
        const records = Array.isArray(res.words) && res.words.length ? res.words : Array.isArray(res.segments) ? res.segments : [];
        if (!records.length && typeof res.text === "string" && res.text.trim()) throw new Error("有识别文本但没有时间戳，未标记处理成功");
        if (records.some((r) => !r || !Number.isFinite(r.start) || !Number.isFinite(r.end) || r.end < r.start || typeof ("word" in r ? r.word : r.text) !== "string")) throw new Error("识别时间戳无效，未标记处理成功");
        const cues = buildCues(res, base, job.t0, job.t1, CFG, job.final);
        const references = overlay.replaceByRange(cues, job.t0, job.t1, job.t1 - job.t0);
        progress.record(job.t0, job.t1, references);
        progress.prune(time());
        dbg(
          "识别完成",
          \`[\${job.t0.toFixed(1)},\${job.t1.toFixed(1)}]\`,
          Math.round(performance.now() - stamp) + "ms",
          cues.length ? cues.length + "句" : "无语音"
        );
        overlay.status(cues.length ? "+" + cues.length + "句" : "无语音（已处理）");
        const jobs = window.__ptJobs = window.__ptJobs || [];
        jobs.push({ t0: job.t0, t1: job.t1, ms: Math.round(performance.now() - stamp), n: cues.length });
        if (jobs.length > 100) jobs.shift();
        void drainMt();
      }
    });
    mtPool = createTranslationPool({
      getCues: () => overlay?.cues || [],
      getTime: time,
      getConcurrency: () => CFG.mtConcurrency,
      enabled: () => CFG.translate && !!providerConfig && !mtConfigError && !!overlay && liveBindingMatches(),
      translate: async ({ batch, signal }) => {
        const version = epoch;
        const config = providerConfig;
        if (!config) throw new Error("接口设置尚未加载");
        const zh = await rpc("mt", {
          providerRevision: config.revision,
          target: CFG.target,
          texts: batch.map((c) => c.o)
        }, null, 3e4, { signal });
        syncBinding();
        if (version !== epoch || signal.aborted || !CFG.translate || !liveBindingMatches()) throw abortError();
        return zh;
      },
      onCommit: () => overlay.invalidate(),
      onError: (e) => {
        if (e.name === "ProviderChangedError") {
          mtConfigError = "接口设置已变更，正在重新加载";
          void loadProviders(true);
          return;
        }
        if (e.name === "ProviderConfigError") mtConfigError = e.message;
        overlay.invalidate();
      }
    });
    async function loadProviders(force = false) {
      if (providerLoad) {
        if (force) providerReloadQueued = true;
        return providerLoad;
      }
      if (!force && Date.now() - lastProviderFetch < 2e3) return;
      lastProviderFetch = Date.now();
      providerLoad = (async () => {
        try {
          const next = await rpc("providers", { action: "get", legacy: legacyProviderConfig }, null, 1e4);
          if (!next || !Number.isSafeInteger(next.revision) || !next.asr?.baseUrl || !next.asr.model || !next.mt?.baseUrl || !next.mt.model) throw new Error("接口设置返回格式无效");
          const firstLoad = !providerConfig;
          const asrChanged = providerConfig && (JSON.stringify(next.asr) !== JSON.stringify(providerConfig.asr) || next.asrConfigVersion !== providerConfig.asrConfigVersion);
          const mtChanged = providerConfig && (JSON.stringify(next.mt) !== JSON.stringify(providerConfig.mt) || next.mtConfigVersion !== providerConfig.mtConfigVersion);
          const accessChanged = providerConfig && (next.accessMode !== providerConfig.accessMode || next.allowedOrigins.includes(window.location.origin) !== providerConfig.allowedOrigins.includes(window.location.origin));
          const changed = !!providerConfig && !!(asrChanged || mtChanged || accessChanged);
          if (changed) {
            epoch++;
            batcher.cancelCurrent();
            mtPool?.cancelAll();
            mtPool.resetRetries();
            dbg("接口设置已更新", "ASR=" + next.asr.model, "翻译=" + next.mt.model);
          }
          providerConfig = next;
          CFG.asrModel = next.asr.model;
          CFG.asrBaseUrl = next.asr.baseUrl;
          CFG.asrConcurrency = next.asr.concurrency || 1;
          CFG.llmModel = next.mt.model;
          CFG.mtBaseUrl = next.mt.baseUrl;
          CFG.mtEngine = "openai";
          CFG.mtConcurrency = next.mt.concurrency || 1;
          if (firstLoad || changed) {
            const authorized = next.accessMode === "all" || next.allowedOrigins.includes(window.location.origin);
            const permissionMessage = "请打开“识别与翻译服务”，选择服务与网站使用范围后应用";
            asrConfigError = authorized ? "" : permissionMessage;
            mtConfigError = authorized ? "" : permissionMessage;
            mtPool.clearHistory();
            providerStatus = authorized ? "OpenAI兼容接口已配置" : permissionMessage;
            overlay?.status(providerStatus);
          } else if (mtConfigError === "接口设置已变更，正在重新加载") {
            mtConfigError = "";
          }
          batcher.reset();
          void drainMt();
        } catch (reason) {
          const e = asError(reason);
          providerStatus = "无法读取接口设置：" + e.message;
          dbgWarn("接口设置", e.message);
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
        await rpc("providers", { action: "open", legacy: legacyProviderConfig }, null, 1e4);
        overlay?.status("已打开识别与翻译服务");
      } catch (e) {
        overlay?.status("无法打开接口设置：" + asError(e).message);
      }
    }
    function configChanged(kind) {
      if (kind === "translate") {
        if (!CFG.translate) mtPool?.cancelAll();
        recognitionHeld = false;
        batcher.reset();
      }
      if (kind === "providers") {
        void openProviders();
        return;
      }
      if (kind === "lang") {
        epoch++;
        batcher.cancelCurrent();
        mtPool?.cancelAll();
        mtPool.resetRetries();
        asrConfigError = "";
        mtConfigError = "";
        overlay.status("设置已变更，后续请求使用新设置");
      }
      void drainMt();
    }
    overlay = createOverlay(CFG, {
      pending: () => batcher.pending(),
      processed: processedEnd,
      inflight: () => getBridgeStatus().ready ? batcher.inflight() : null,
      inflights: () => getBridgeStatus().ready ? batcher.inflights() : [],
      asrPoolStatus: () => batcher.stats(),
      progressState,
      timing: () => ({ asr: batcher.timing(), mt: mtPool.timing() }),
      pendingMt: () => CFG.translate ? mtPool.pending() : 0,
      onSeek: () => {
        syncBinding();
        cancelUnneededTranslation(time());
        batcher.reset();
        void drainMt();
      },
      translationStatus: mtStatus,
      recognitionPolicy: () => ({
        held: recognitionHeld,
        high: CFG.asrLeadHighSec,
        low: CFG.asrLeadLowSec,
        error: asrConfigError,
        loading: !providerConfig,
        reservedGap: progress.projected(progressState(), batcher.inflights().filter((j) => !j.cancelled), time())
      }),
      providerStatus: () => ({ status: providerStatus, config: providerConfig }),
      onConfigChange: configChanged,
      onClear: () => {
        mtPool.cancelAll();
        mtPool.resetRetries();
        mtPool.clearHistory();
        progress.clear();
        recognitionHeld = false;
      },
      sourceLabel: () => active ? active.sourceId + "/" + (active.trackId || "等待音轨") : "等待MSE源",
      bridgeStatus: getBridgeStatus
    });
    function accept(chunk) {
      if (!active || !liveBindingMatches() || chunk.sourceId !== active.sourceId || chunk.trackId !== active.trackId || chunk.mime !== active.mime) return false;
      batcher.push(chunk);
      return true;
    }
    function syncBinding() {
      const v = pickVideo();
      const sourceId = v && getVideoSourceId(v);
      if (!v || !sourceId) {
        if (active && (v !== active.video || (v?.src || v?.currentSrc || "") !== active.url || v?.srcObject !== active.object)) {
          resetSession();
          active = null;
          dbg("主视频正在换源，等待新关联");
        }
        return;
      }
      const info = getSourceInfo(sourceId);
      if (!info) return;
      const tracks = info.tracks || [];
      const audio = tracks.filter((t) => t.kind === "audio" || /^audio\\//i.test(t.mime));
      const pool = audio.length ? audio : tracks;
      const bound = active;
      const prior = bound?.sourceId === sourceId && pool.find((t) => t.trackId === bound.trackId);
      const track = prior || pool[0];
      const changed = active && (active.video !== v || active.sourceId !== sourceId);
      if (changed && active) {
        resetSession();
        dbgWarn("切换主视频", active.sourceId + " → " + sourceId);
      }
      const trackChanged = !changed && active && (active.trackId !== (track?.trackId || null) || active.mime !== (track?.mime || ""));
      if (trackChanged) {
        resetSession(false);
        dbg("切换音轨/编码", track?.trackId || "等待新轨", track?.mime || "");
      }
      if (!active || changed) dbg("绑定主视频", sourceId);
      active = { video: v, sourceId, trackId: track?.trackId || null, mime: track?.mime || "", url: v.src || v.currentSrc || "", object: v.srcObject };
      if (!drainingStaged && active.trackId) {
        drainingStaged = true;
        for (let i = 0; i < staged.length; ) {
          const c = staged[i];
          if (c.sourceId === sourceId) {
            staged.splice(i, 1);
            stagedBytes -= c.bytes.byteLength;
            accept(c);
          } else i++;
        }
        drainingStaged = false;
      }
    }
    installCapture((chunk) => {
      syncBinding();
      if (accept(chunk)) return;
      if (active?.sourceId === chunk.sourceId && active.trackId) return;
      staged.push(chunk);
      stagedBytes += chunk.bytes.byteLength;
      while (staged.length > 64 || stagedBytes > 16 * 1048576) {
        const oldest = staged.shift();
        if (oldest) stagedBytes -= oldest.bytes.byteLength;
      }
    }, () => syncBinding());
    document.addEventListener("ended", (e) => {
      if (e.target === active?.video) batcher.flush();
    }, true);
    let lastBridge = "";
    const timer = setInterval(() => {
      syncBinding();
      void drainMt();
      if (!providerConfig) void loadProviders();
      const bridge = getBridgeStatus();
      const state = bridge.ready ? "ready" : bridge.error || "waiting";
      if (state !== lastBridge) {
        lastBridge = state;
        if (bridge.ready) {
          void loadProviders();
          dbg(bridge.mode === "direct" ? "网络模块直连成功" : "网络模块握手成功", bridge.version);
          overlay.status("网络模块已连接");
        } else overlay.status(bridge.error || "等待网络模块启动，尚未发送音频");
      }
    }, 500);
    timer.unref?.();
    rpc("ping", {}, null, 1e4).then(() => loadProviders(true)).catch((reason) => {
      const e = asError(reason);
      if (getBridgeStatus().ready) return;
      dbgWarn("网络端未就绪", e.message);
      overlay.status("⚠ " + e.message);
    });
    window.addEventListener("message", (event) => {
      const data = event.data;
      if (!isLocalMessage(event) || typeof data !== "object" || data === null || !("ch" in data) || data.ch !== CHANNEL || !("dir" in data) || data.dir !== "providers-changed") return;
      void loadProviders(true);
    });
    window.addEventListener("focus", () => void loadProviders());
    window.__pt = overlay;
    window.__ptb = batcher;
    window.__ptmt = { status: () => mtPool.status() };
    window.__pretransInitialized = true;
    return { ok: true, version: VERSION };
  }

  // src/page-main.ts
  function reportError(error) {
    const message = asError(error).message;
    console.error("[pretrans] 页面捕获端启动失败：" + message);
    const render = () => {
      if (!document.body || !document.querySelector("video")) return false;
      let panel = document.getElementById("__pretrans_single_error");
      if (!panel) {
        panel = document.createElement("div");
        panel.id = "__pretrans_single_error";
        panel.setAttribute("role", "alert");
        panel.style.cssText = "position:fixed!important;left:10px!important;right:10px!important;bottom:16px!important;z-index:2147483647!important;padding:14px!important;border:2px solid #fb7185!important;border-radius:10px!important;background:#30151d!important;color:#fff!important;font:14px/1.6 sans-serif!important;white-space:pre-wrap!important;overflow-wrap:anywhere!important;max-height:55vh!important;overflow:auto!important;";
        document.body.appendChild(panel);
      }
      panel.textContent = "预翻译字幕 TS " + VERSION + "：启动失败\\n" + message + "\\n请停用旧①捕获端和②网络端，仅启用单脚本版，然后刷新网页。";
      return true;
    };
    if (!render()) {
      const observer = new MutationObserver(() => {
        if (render()) observer.disconnect();
      });
      observer.observe(document, { childList: true, subtree: true });
    }
    window.postMessage({ ch: CHANNEL, dir: "page-error", bridgeVersion: VERSION, error: message }, "*");
  }
  (async () => {
    try {
      const result = await bootCapture();
      if (result?.ok !== true) throw new Error(result?.error || "页面捕获端未确认启动");
      window.postMessage({ ch: CHANNEL, dir: "page-boot", bridgeVersion: VERSION }, "*");
    } catch (error) {
      reportError(error);
    }
  })();
})();
`);
    }
    window[SANDBOX_GUARD] = "ready";
    console.info("[pretrans] 单脚本 v" + VERSION + " 已确认启动");
  }
  if (!window[SANDBOX_GUARD]) {
    window[SANDBOX_GUARD] = "starting";
    start().catch((error) => {
      window[SANDBOX_GUARD] = "failed";
      showError(error);
    });
  }
})();
