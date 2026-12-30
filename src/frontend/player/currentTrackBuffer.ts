// A single, non-persistent listening copy. No storage key, download capability
// or bridge, and no reuse across player selections or authorization changes.
export class CurrentTrackBuffer {
  private readonly stop = new AbortController();
  private readonly worker = navigator.serviceWorker?.controller;
  private timer?: ReturnType<typeof setTimeout>;
  private receiving = false;
  private paused = false;
  private attempts = 0;
  private objectUrl?: string;

  constructor(readonly path: string, private readonly frames: number) {
    navigator.serviceWorker?.addEventListener('message', this.onMessage);
    window.addEventListener('online', this.reconnect);
  }

  get mediaUrl() {
    return this.worker ? this.path + '?listen=1' : this.path;
  }

  get readyUrl() { return this.objectUrl; }

  private readonly onMessage = (event: MessageEvent) => {
    const data = event.data;
    if (!this.worker || event.source !== this.worker || data?.type !== 'mining-buffer' || data.path !== this.path) return;
    if (data.state === 'receiving') {
      this.receiving = true;
      clearTimeout(this.timer);
    } else if (data.state === 'ready' && data.blob instanceof Blob) {
      void this.accept(data.blob).catch(() => this.failed());
    } else if (data.state === 'failed') this.failed();
  };

  private async accept(blob: Blob) {
    if (this.stop.signal.aborted || this.objectUrl) return;
    if (blob.size < 42 || blob.size > this.frames * 6 + 1024 * 1024) throw Error();
    const header = new DataView(await blob.slice(0, 42).arrayBuffer());
    if (header.getUint32(0) !== 0x664c6143 || header.getUint32(22) !== this.frames) throw Error();
    // An interrupted proxy can end a chunked response cleanly. Only trust a
    // complete rendition whose final length was confirmed by the same ticket.
    const check = await fetch(this.path, { method: 'HEAD', credentials: 'same-origin', cache: 'no-store',
      signal: AbortSignal.any([this.stop.signal, AbortSignal.timeout(10000)]) });
    if (!check.ok || Number(check.headers.get('content-length')) !== blob.size) throw Error();
    if (this.stop.signal.aborted || this.objectUrl) return;
    this.objectUrl = URL.createObjectURL(blob);
    this.receiving = false;
    clearTimeout(this.timer);
  }

  private failed() {
    this.receiving = false;
    if (this.paused) this.fillOnPause();
  }

  private readonly reconnect = () => {
    if (!this.paused || this.receiving || this.objectUrl) return;
    this.attempts = 0;
    this.fillOnPause();
  };

  setPaused(paused: boolean, position: number) {
    if (this.paused === paused) return;
    this.paused = paused;
    clearTimeout(this.timer);
    if (this.objectUrl || this.stop.signal.aborted) return;
    const activity = paused ? 'pause' : 'resume';
    void fetch(this.path + '?activity=' + activity + '&ms=' + Math.round(position), {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', signal: this.stop.signal,
    }).catch(() => {});
    if (paused) this.fillOnPause();
  }

  private fillOnPause() {
    if (this.stop.signal.aborted || this.objectUrl || this.receiving || this.attempts >= 3 || !navigator.onLine) return;
    // WebViews without a controlling worker, and finite WAVE decoders, can
    // stop fetching on pause. Keep short taps free of duplicate traffic.
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (this.stop.signal.aborted || this.objectUrl || this.receiving || !navigator.onLine) return;
      this.receiving = true;
      this.attempts++;
      void fetch(this.path, { credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        signal: AbortSignal.any([this.stop.signal, AbortSignal.timeout(180000)]) }).then(async response => {
        if (response.status !== 200 || response.headers.get('content-type') !== 'audio/flac') throw Error();
        await this.accept(await response.blob());
      }).catch(() => this.failed());
    }, [1200, 3000, 9000][this.attempts]);
  }

  dispose() {
    this.stop.abort();
    clearTimeout(this.timer);
    if (this.worker?.state === 'activated') this.worker.postMessage({ type: 'mining-release', path: this.path });
    navigator.serviceWorker?.removeEventListener('message', this.onMessage);
    window.removeEventListener('online', this.reconnect);
    if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
    this.objectUrl = undefined;
  }
}
