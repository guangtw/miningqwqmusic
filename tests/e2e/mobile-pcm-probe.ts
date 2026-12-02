import type { Page } from '@playwright/test';

// This probe observes decoded digital output. It cannot measure acoustic latency.
export function installMobilePcmProbe(page: Page) {
  return page.addInitScript(() => {
    type Packet = { numberOfFrames: number; close(): void; copyTo(out: Float32Array, opts: object): void };
    const Processor = Reflect.get(window, 'MediaStreamTrackProcessor') as
      new (options: { track: MediaStreamTrack }) => { readable: ReadableStream<Packet> };
    const host = window as unknown as {
      clickAt: number; pcm: { dryMs?: number; wetMs?: number; position?: number; sampleRate?: number };
      graph: { sources: HTMLMediaElement[]; output?: AnalyserNode };
    };
    host.pcm = {};
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      const el = this as HTMLMediaElement & { captureStream(): MediaStream };
      el.addEventListener('playing', async () => {
        if (!el.captureStream || !Processor || host.graph.sources.includes(el)) return;
        const [track] = el.captureStream().getAudioTracks();
        if (!track) return;
        const reader = new Processor({ track }).readable.getReader();
        try {
          while (!el.paused) {
            const { value, done } = await reader.read();
            if (done) break;
            try {
              const samples = new Float32Array(value.numberOfFrames);
              value.copyTo(samples, { planeIndex: 0, format: 'f32-planar' });
              const rms = Math.sqrt(samples.reduce((sum, x) => sum + x * x, 0) / samples.length);
              if (!el.muted && el.volume > 0 && rms > .001) {
                const at = performance.now() - host.clickAt;
                if (el.currentSrc.includes('/mining/')) host.pcm.wetMs ??= at;
                else host.pcm.dryMs ??= at;
                break;
              }
            } finally { value.close(); }
          }
        } finally { await reader.cancel(); track.stop(); }
      }, { once: true });
      return play.call(el);
    };
    const samples = new Float32Array(4096);
    const timer = setInterval(() => {
      const meter = host.graph?.output;
      const el = host.graph?.sources.find(node => !node.paused && !node.muted && node.volume > 0);
      if (!el || !meter || meter.context.state !== 'running') return;
      meter.getFloatTimeDomainData(samples);
      const rms = Math.sqrt(samples.reduce((sum, x) => sum + x * x, 0) / samples.length);
      if (rms > .001) {
        host.pcm.wetMs ??= performance.now() - host.clickAt;
        host.pcm.position = el.currentTime;
        host.pcm.sampleRate = meter.context.sampleRate;
        clearInterval(timer);
      }
    }, 5);
  });
}
