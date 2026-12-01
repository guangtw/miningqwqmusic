import type { Page } from '@playwright/test';

// This probe copies PCM from Chromium's native decoder. It never creates an
// AudioContext, changes the element's src/playbackRate, or substitutes a clock.
type Block = {
  numberOfFrames: number; sampleRate: number;
  copyTo(destination: Float32Array, options: { planeIndex: number; format: string }): void;
  close(): void;
};
interface ProbeWindow extends Window {
  playedMedia?: HTMLMediaElement;
  clickAt?: number;
  firstPlayingMs?: number;
  systemActions: Map<MediaSessionAction, MediaSessionActionHandler>;
}

export function installProbe(page: Page) {
  return page.addInitScript(() => {
    for (const key of ['AudioContext', 'webkitAudioContext', 'AudioWorkletNode', 'OfflineAudioContext']) {
      Object.defineProperty(window, key, { configurable: true, value: undefined });
    }
    const state = window as unknown as ProbeWindow;
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      state.playedMedia = this;
      if (state.clickAt != null && state.firstPlayingMs == null) {
        this.addEventListener('playing', () => {
          state.firstPlayingMs ??= performance.now() - state.clickAt!;
        }, { once: true });
      }
      return play.call(this);
    };
    state.systemActions = new Map();
    if ('mediaSession' in navigator) {
      const register = navigator.mediaSession.setActionHandler.bind(navigator.mediaSession);
      navigator.mediaSession.setActionHandler = (action, handler) => {
        if (handler) state.systemActions.set(action, handler);
        else state.systemActions.delete(action);
        register(action, handler);
      };
    }
  });
}

export function mediaState(page: Page) {
  return page.evaluate(() => {
    const el = (window as unknown as ProbeWindow).playedMedia;
    return el ? { url: el.currentSrc, time: el.currentTime, duration: el.duration, paused: el.paused, rate: el.playbackRate, firstPlayingMs: (window as unknown as ProbeWindow).firstPlayingMs } : null;
  });
}

export function systemAction(page: Page, action: MediaSessionAction) {
  return page.evaluate((action) => {
    const handler = (window as unknown as ProbeWindow).systemActions.get(action);
    if (!handler) throw new Error(`Missing Media Session action ${action}`);
    handler({ action });
  }, action);
}

export function visibility(page: Page, hidden: boolean) {
  // A synthetic lifecycle signal is reproducible in headless desktop/mobile
  // contexts. It does not simulate physical screen lock or audio focus.
  return page.evaluate((hidden) => {
    Object.defineProperties(document, {
      hidden: { configurable: true, value: hidden },
      visibilityState: { configurable: true, value: hidden ? 'hidden' : 'visible' },
    });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

export function captureOutput(page: Page, seconds: number) {
  return page.evaluate(async (seconds) => {
    const el = (window as unknown as ProbeWindow).playedMedia as HTMLMediaElement & { captureStream(): MediaStream };
    const [track] = el.captureStream().getAudioTracks();
    if (!track) throw new Error('The playing element has no decoded audio track');
    const Processor = Reflect.get(window, 'MediaStreamTrackProcessor') as new (init: { track: MediaStreamTrack; maxBufferSize: number }) => { readable: ReadableStream<Block> };
    // Bound the analysis tap's queue. A one-block queue loses decoded frames
    // when the browser main thread paints the mobile transport.
    const reader = new Processor({ track, maxBufferSize: 128 }).readable.getReader();
    const markers: { mediaTime: number; hz: number; rms: number; peak: number; maxStep: number }[] = [];
    const start = { wall: performance.now(), media: el.currentTime };
    let outputSeconds = 0;
    let previous: number | undefined;
    let crossings = 0;
    let squared = 0;
    let peak = 0;
    let maxStep = 0;
    let samples = 0;
    try {
      while (outputSeconds < seconds) {
        const { value, done } = await reader.read();
        if (done || !value) throw new Error('Decoder output ended before all markers were observed');
        try {
          const pcm = new Float32Array(value.numberOfFrames);
          value.copyTo(pcm, { format: 'f32-planar', planeIndex: 0 });
          for (const amplitude of pcm) {
            // The first captured sample has no predecessor: the stream can be
            // tapped in the middle of a non-zero waveform after a seek.
            if (previous !== undefined) {
              if (previous <= 0 && amplitude > 0) crossings++;
              maxStep = Math.max(maxStep, Math.abs(amplitude - previous));
            }
            peak = Math.max(peak, Math.abs(amplitude));
            previous = amplitude;
            squared += amplitude * amplitude;
          }
          samples += pcm.length;
          outputSeconds += pcm.length / value.sampleRate;
          if (samples >= value.sampleRate * 0.1) {
            markers.push({ mediaTime: el.currentTime, hz: crossings * value.sampleRate / samples, rms: Math.sqrt(squared / samples), peak, maxStep });
            samples = crossings = squared = peak = maxStep = 0;
          }
        } finally {
          value.close();
        }
      }
    } finally {
      await reader.cancel();
      track.stop();
    }
    return { markers, outputSeconds, wallSeconds: (performance.now() - start.wall) / 1000, mediaSeconds: el.currentTime - start.media };
  }, seconds);
}
