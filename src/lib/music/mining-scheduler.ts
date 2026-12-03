// Limit CPU work, not the number of listeners who may receive their first block.
// The decoder and all filters live across quanta. Backpressure stops upstream reads.
type Waiter = { lead: () => number; start: () => void };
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
