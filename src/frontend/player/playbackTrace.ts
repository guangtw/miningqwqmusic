import { androidNativeCapabilities } from './androidNative';

/**
 * Local, opt-in evidence for device runs. Only the player supplies samples.
 * No microphone, Web Audio graph, timers, network requests or signed URLs.
 */
interface Sample {
  queueIndex: number;
  load: number;
  uiMs: number;
  source: string | null;
  quality: string | null;
  processing: string;
}

export function createPlaybackTrace(active: () => HTMLMediaElement, sample: () => Sample) {
  if (process.env.NEXT_PUBLIC_HARMONY_DEVICE_LIBRARY === '1') return;
  if (typeof window === 'undefined' || !new URLSearchParams(window.location.search).has('playbackTrace')) return;
  const rows: object[] = [];
  const started = Date.now();
  const storageKey = 'mining.playbackTrace.v1';
  let lastSample = -Infinity;
  let lastUrl = '';
  let sourceNumber = 0;
  let discarded = 0;
  let android: Awaited<ReturnType<typeof androidNativeCapabilities>> | null = null;
  const hasAndroidBridge = 'MiningNativePlayback' in window;
  if (hasAndroidBridge) void androidNativeCapabilities().then(value => { android = value; });
  const harmony = (window as unknown as { recordStoreMedia?: { ownsNativeAudio?(): boolean } }).recordStoreMedia;
  function record(event: string, targetMs?: number) {
    const wall = Date.now();
    if (event === 'timeupdate' && wall >= lastSample && wall - lastSample < 1000) return;
    if (event === 'timeupdate') lastSample = wall;
    const media = active();
    const url = media.currentSrc || media.getAttribute('src') || '';
    if (url !== lastUrl) { lastUrl = url; ++sourceNumber; }
    if (rows.length >= 1200) { rows.shift(); discarded++; }
    // Some shell revisions have no ownership query. Keep that distinct from a confirmed web decoder.
    let harmonyOwnsAudio: boolean | null = null;
    if (harmony && event === 'playing') {
      try { harmonyOwnsAudio = harmony.ownsNativeAudio?.() ?? null; } catch { /* Older shell. */ }
    }
    rows.push({ event, elapsedWallMs: wall - started, monotonicMs: Math.round(performance.now()),
      mediaMs: Math.round(media.currentTime * 1000), rate: media.playbackRate,
      volume: media.volume, muted: media.muted, paused: media.paused, ended: media.ended,
      ready: media.readyState, error: media.error?.code ?? null, hidden: document.hidden,
      sourceNumber, targetMs, harmonyOwnsAudio, ...sample() });
  }
  function snapshot() { return JSON.stringify({ version: 1, started, discarded, hasAndroidBridge, android, rows }); }
  function checkpoint(event: string) {
    record(event);
    try { sessionStorage.setItem(storageKey, snapshot()); } catch { /* Live snapshot is still available. */ }
  }
  document.addEventListener('visibilitychange', () => checkpoint('visibilitychange'));
  window.addEventListener('pagehide', () => checkpoint('pagehide'));
  window.addEventListener('pageshow', () => record('pageshow'));
  Object.defineProperty(window, 'miningPlaybackTrace', { configurable: true, value: snapshot });
  return record;
}
