let activityOrder = 0;

// A single, non-persistent listening copy. No storage key, download capability
// or bridge, and no reuse across player selections or authorization changes.
export class CurrentTrackBuffer {
  private readonly stop = new AbortController();
  private readonly worker = navigator.serviceWorker?.controller;
  private timer?: ReturnType<typeof setTimeout>;
  private lastBlock?: number;
  private busy = false;
  private blocks: Blob[] = [];
  private bytes = 0;
  private paused = false;
  private attempts = 0;
  private objectUrl?: string;

  constructor(readonly path: string, private readonly frames: number, private readonly deadline = Infinity) {
    navigator.serviceWorker?.addEventListener('message', this.onMessage);
    window.addEventListener('online', this.reconnect);
  }

  get mediaUrl() {
    return this.worker ? this.path + '?listen=1' : this.path;
  }

  get readyUrl() { return Date.now() < this.deadline ? this.objectUrl : undefined; }

  private append(block: Blob) {
    if (block.size && this.bytes + block.size <= this.frames * 6 + 1024 * 1024) {
      this.blocks.push(block);
      this.bytes += block.size;
    } else if (block.size) {
      this.reset();
      throw Error();
    }
  }

  private reset() {
    this.blocks = [];
    this.bytes = 0;
  }

  private readonly onMessage = (event: MessageEvent) => {
    const data = event.data;
    if (!this.worker || event.source !== this.worker || data?.type !== 'mining-buffer' || data.path !== this.path) return;
    if (this.busy || this.objectUrl || this.stop.signal.aborted || this.attempts) return;
    if (data.blob instanceof Blob) {
      if (data.offset !== this.bytes) return;
      try { this.append(data.blob); } catch { return; }
    }
    this.lastBlock = data.state === 'receiving' ? performance.now() : undefined;
    if (data.state === 'ready') void this.finish(true);
    else this.fillOnPause();
  };

  private async accept() {
    if (this.stop.signal.aborted || this.objectUrl || this.bytes < 42) return;
    const blob = new Blob(this.blocks, { type: 'audio/flac' });
    const header = new DataView(await blob.slice(0, 42).arrayBuffer());
    if (header.getUint32(0) !== 0x664c6143 || header.getUint32(22) !== this.frames) {
      this.reset();
      return;
    }
    // An interrupted proxy can end a chunked response cleanly. Only trust a
    // complete rendition whose final length was confirmed by the same ticket.
    const check = await fetch(this.path, { method: 'HEAD', credentials: 'same-origin', cache: 'no-store',
      signal: AbortSignal.any([this.stop.signal, AbortSignal.timeout(10000)]) });
    if (!check.ok || Number(check.headers.get('content-length')) !== blob.size) return;
    if (this.stop.signal.aborted || this.objectUrl || Date.now() >= this.deadline) return;
    this.objectUrl = URL.createObjectURL(blob);
    this.reset();
    clearTimeout(this.timer);
  }

  // WebViews without a worker can also lose a connection halfway through
  // the fallback GET. Keep its contiguous prefix instead of restarting it.
  private async readBody(response: Response, end?: number) {
    const reader = response.body?.getReader();
    if (!reader) return false;
    const start = response.status === 200 ? 0 : this.bytes;
    let size = 0, chunks: BlobPart[] = [];
    const flush = () => {
      if (!size || this.stop.signal.aborted) return;
      const block = new Blob(chunks);
      chunks = [];
      size = 0;
      this.append(block);
    };
    try {
      let first = true;
      while (!this.stop.signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value.byteLength) continue;
        if (first && response.status === 200) this.reset();
        first = false;
        if (end !== undefined && this.bytes + size + value.byteLength > end) {
          await reader.cancel();
          return false;
        }
        chunks.push(value);
        size += value.byteLength;
        if (size >= 512 * 1024) flush();
      }
    } catch (error) {
      flush();
      throw error;
    } finally {
      reader.releaseLock();
    }
    flush();
    return this.bytes > start && (end === undefined || this.bytes === end);
  }

  private async finish(fromWorker: boolean) {
    if (this.busy || this.objectUrl || this.stop.signal.aborted) return;
    this.busy = true;
    clearTimeout(this.timer);
    try {
      if (fromWorker) return await this.accept();
      this.attempts++;
      do {
        const start = this.bytes;
        const response = await fetch(this.path, { credentials: 'same-origin', cache: 'no-store', redirect: 'error',
          ...(start && { headers: { Range: 'bytes=' + start + '-' } }),
          signal: AbortSignal.any([this.stop.signal, AbortSignal.timeout(180000)]) });
        const range = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(response.headers.get('content-range') ?? '');
        // A previous final HEAD may itself have been interrupted.
        if (response.status === 416 && response.headers.get('content-range') === 'bytes */' + start) break;
        if (response.headers.get('content-type') !== 'audio/flac' ||
            !(response.status === 200 || (response.status === 206 && range && Number(range[1]) === start))) {
          await response.body?.cancel();
          return;
        }
        const end = response.status === 206 ? Number(range![2]) + 1 : undefined;
        if (!await this.readBody(response, end) || this.stop.signal.aborted) return;
        if (response.status === 200 || range?.[3] === String(this.bytes)) break;
      } while (!this.stop.signal.aborted && Date.now() < this.deadline);
      await this.accept();
    } catch {
      // Keep verified offsets across reconnects, never expose a partial Blob.
    } finally {
      this.busy = false;
      this.fillOnPause();
    }
  }

  private readonly reconnect = () => {
    if (!this.paused || this.objectUrl) return;
    this.attempts = 0;
    this.fillOnPause();
  };

  setPaused(paused: boolean, position: number) {
    if (this.paused === paused) return;
    this.paused = paused;
    clearTimeout(this.timer);
    if (this.objectUrl || this.stop.signal.aborted) return;
    const activity = paused ? 'pause' : 'resume';
    void fetch(this.path + '?activity=' + activity + '&ms=' + Math.round(position) + '&order=' + ++activityOrder, {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', signal: this.stop.signal,
    }).catch(() => {});
    if (paused) this.fillOnPause();
  }

  private fillOnPause() {
    if (!this.paused || this.stop.signal.aborted || this.objectUrl || this.busy ||
        this.attempts >= 3 || !navigator.onLine || Date.now() >= this.deadline) return;
    // WebViews without a controlling worker, and finite WAVE decoders, can
    // stop fetching on pause. Keep short taps free of duplicate traffic.
    clearTimeout(this.timer);
    // A suspended worker may never send a terminal message. Fresh blocks
    // extend the wait. A stuck transfer resumes at the last saved offset.
    const grace = this.lastBlock === undefined ? 0 : this.lastBlock + 15000 - performance.now();
    this.timer = setTimeout(() => {
      if (!this.paused || !navigator.onLine) return;
      this.lastBlock = undefined;
      void this.finish(false);
    }, Math.max(grace, [1200, 3000, 9000][this.attempts]));
  }

  dispose() {
    this.stop.abort();
    clearTimeout(this.timer);
    if (this.worker?.state === 'activated') this.worker.postMessage({ type: 'mining-release', path: this.path });
    navigator.serviceWorker?.removeEventListener('message', this.onMessage);
    window.removeEventListener('online', this.reconnect);
    if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
    this.objectUrl = undefined;
    this.reset();
  }
}
