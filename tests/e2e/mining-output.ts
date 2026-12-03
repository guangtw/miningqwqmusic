import type { Page } from '@playwright/test';

// Copy PCM from Chromium's native decoder. The optional EQ probe taps the
// application's existing nodes without creating a context or rerouting output.
type Block = {
  numberOfFrames: number; sampleRate: number;
  copyTo(destination: Float32Array, options: { planeIndex: number; format: string }): void;
  close(): void;
};
interface ProbeWindow extends Window {
  playedMedia?: HTMLMediaElement;
  graph: {
    contexts: number; processors: string[]; sources: HTMLMediaElement[];
    input?: AnalyserNode; output?: AnalyserNode; mixer?: AudioWorkletNode;
  };
  clickAt?: number;
  firstPlayingMs?: number;
  systemActions: Map<MediaSessionAction, MediaSessionActionHandler>;
}

export function installProbe(page: Page, webAudio = false) {
  return page.addInitScript((webAudio) => {
    const state = window as unknown as ProbeWindow;
    const graph: ProbeWindow['graph'] = { contexts: 0, processors: [], sources: [] };
    state.graph = graph;
    if (webAudio && typeof AudioContext !== 'undefined' && typeof AudioWorkletNode !== 'undefined') {
      window.AudioContext = new Proxy(window.AudioContext, {
        construct(target, args) {
          graph.contexts++;
          return Reflect.construct(target, args);
        },
      });
      window.AudioWorkletNode = new Proxy(window.AudioWorkletNode, {
        construct(target, args) {
          graph.processors.push(args[1]);
          const node = Reflect.construct(target, args) as AudioWorkletNode;
          if (args[1] === 'aligned-comparison') graph.mixer = node;
          return node;
        },
      });
      const connect = AudioNode.prototype.connect;
      function tap(node: AudioNode) {
        const analyser = node.context.createAnalyser();
        analyser.fftSize = 4096;
        analyser.smoothingTimeConstant = 0;
        Reflect.apply(connect, node, [analyser]);
        return analyser;
      }
      AudioNode.prototype.connect = function (...args: unknown[]) {
        if (args[0] === this.context.destination) graph.output = tap(this);
        return Reflect.apply(connect, this, args);
      };
      const createSource = AudioContext.prototype.createMediaElementSource;
      AudioContext.prototype.createMediaElementSource = function (element) {
        const source = createSource.call(this, element);
        graph.sources.push(element);
        graph.input = tap(source);
        return source;
      };
    } else if (!webAudio) {
      for (const key of ['AudioContext', 'webkitAudioContext', 'AudioWorkletNode', 'OfflineAudioContext']) {
        Object.defineProperty(window, key, { configurable: true, value: undefined });
      }
    }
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
  }, webAudio);
}

export function graphEvidence(page: Page) {
  return page.evaluate(() => {
    const { graph, playedMedia } = window as unknown as ProbeWindow;
    // 440 Hz is a reference. The dense 7200 Hz band triggers the adaptive
    // high-mid filter. Comparing their ratio cancels volume and master gain.
    function balance(node?: AnalyserNode) {
      if (!node) return null;
      const bins = new Float32Array(node.frequencyBinCount);
      node.getFloatFrequencyData(bins);
      const peak = (hz: number) => {
        const at = Math.round(hz * node.fftSize / node.context.sampleRate);
        return Math.max(bins[at - 1], bins[at], bins[at + 1]);
      };
      const reference = peak(440), high = peak(7200);
      return reference > -75 && high > -75 ? high - reference : null;
    }
    const input = balance(graph.input), output = balance(graph.output);
    const samples = new Float32Array(512);
    graph.output?.getFloatTimeDomainData(samples);
    return {
      contexts: graph.contexts, processors: graph.processors,
      wetMix: graph.mixer?.parameters.get('blend')?.value,
      rms: Math.sqrt(samples.reduce((sum, v) => sum + v*v, 0) / samples.length),
      activeBound: !!playedMedia && graph.sources.includes(playedMedia),
      eqDb: input != null && output != null ? output - input : null,
    };
  });
}

export function mediaState(page: Page) {
  return page.evaluate(() => {
    const el = (window as unknown as ProbeWindow).playedMedia;
    return el ? { url: el.currentSrc, time: el.currentTime, duration: el.duration, paused: el.paused, rate: el.playbackRate, firstPlayingMs: (window as unknown as ProbeWindow).firstPlayingMs } : null;
  });
}

export function systemAction(page: Page, action: MediaSessionAction, seekTime?: number) {
  return page.evaluate(({ action, seekTime }) => {
    const handler = (window as unknown as ProbeWindow).systemActions.get(action);
    if (!handler) throw new Error(`Missing Media Session action ${action}`);
    handler({ action, seekTime });
  }, { action, seekTime });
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
