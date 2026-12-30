// Limit CPU work, not the number of listeners who may receive their first block.
// The decoder and all filters live across quanta. Backpressure stops upstream reads.
type Waiter = { lead: () => number; start: () => void };

// Keep the measured deficit in the cloud spool. A browser may suspend its
// own preload after only a few seconds, even while rendering continues.
export class MiningBuffer {
  private first?: { at: number; frames: number };
  private lastProgress = Date.now();
  private rendered = 0;

  progress(frames: number, now: number) {
    if (frames <= this.rendered) return;
    this.first ??= { at: now, frames };
    this.lastProgress = now;
    this.rendered = frames;
  }

  stalled(now: number) {
    return now - this.lastProgress > 60_000;
  }

  ready(total: number, now: number) {
    if (this.rendered >= total) return true;
    if (!this.first || this.rendered < 2.5 * 48000) return false;
    const elapsed = Math.max(250, now - this.first.at);
    // Reserve 15% for jitter. Compare the remaining work with the full
    // playback time, not with the amount the decoder happened to preload.
    const rate = (this.rendered - this.first.frames) / (48 * elapsed);
    return total - this.rendered <= total * rate * 0.85;
  }
}

// A native decoder requests contiguous byte ranges well ahead of the speaker.
// Only a jump beyond previously supplied PCM advances our playback estimate.
export class MiningPlaybackDemand {
  startedAt = 0;
  waveEnd = 0;
  paused = false;
  private order = 0;

  update(positionMs: number, paused: boolean, now: number, order: number) {
    if (order <= this.order) return; // account checks and mobile retries can reorder requests
    this.order = order;
    this.paused = paused;
    this.startedAt = now - positionMs;
  }

  openRange(position: number, now: number) {
    if (position > this.waveEnd + 288000) this.startedAt = now - (position - 44) / 288;
  }
}

export function renderPriority(frames: number, cursorSeconds: number) {
  if (frames < 48000) return -Infinity;
  // Over 25 seconds ahead, jobs share spare capacity in arrival order.
  return Math.max(-2, Math.min(25, frames / 48000 - cursorSeconds));
}
export class MiningScheduler {
  private running = 0;
  private pending = new Set<Waiter>();
  constructor(private readonly slots = 3) {}

  acquire(lead: () => number, signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const abort = () => { this.pending.delete(waiter); reject(signal.reason); };
      const waiter = { lead, start: () => {
        signal.removeEventListener("abort", abort);
        this.running++;
        resolve(() => { this.running--; this.dispatch(); });
      } };
      this.pending.add(waiter);
      signal.addEventListener("abort", abort, { once: true });
      this.dispatch();
    });
  }

  private dispatch() {
    while (this.running < this.slots && this.pending.size) {
      let next: Waiter | undefined;
      for (const item of this.pending) if (!next || item.lead() < next.lead()) next = item;
      this.pending.delete(next!);
      next!.start();
    }
  }
}
