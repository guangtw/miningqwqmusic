import { OfflineEntry, OfflinePendingDownload, OfflineSpec, OfflineStore } from './OfflineStore';
import { OfflineMedia } from './OfflineMedia';
import { OfflineIdentity, OfflineSource, OfflineTransfer, OFFLINE_ORIGIN, networkAllowed, validOfflineQuality,
  validateOfflineSource } from './OfflineTransfer';

// Commands without a result serialize as an empty JSON object.
export class OfflineAck {}

interface TrackLabel {
  id: string;
  name: string;
  artist: string;
}

export interface OfflinePayload {
  id?: string;
  trackId?: string;
  quality?: string;
  md5?: string;
  anyQuality?: boolean;
  enabled?: boolean;
  maxBytes?: number;
  kind?: string;
  track?: TrackLabel;
  source?: OfflineSource;
  unmeteredOnly?: boolean;
  unblockMode?: string;
  miningSession?: string;
}

export function publicError(error: Error): string {
  const known = ['unsupported_client', 'unsupported_source', 'space_low', 'queue_full', 'integrity_failed',
    'transfer_failed', 'interrupted', 'file_missing', 'storage_unavailable', 'invalid_request', 'network_unavailable'];
  return known.includes(error.message) ? error.message : 'storage_unavailable';
}

function validTrackId(id?: string): boolean {
  return typeof id === 'string' && /^[0-9]{1,24}$/.test(id);
}

interface TransferJob {
  id: string;
  transfer: OfflineTransfer;
  expected: OfflineIdentity;
  cacheSource?: OfflineSource;
  kind: string;
  trackId: string;
  quality: string;
  mode: string;
  unmetered: boolean;
  running: boolean;
  miningSession?: string;
}

// Shared by the online and packaged documents, so returning to the site preserves queued downloads.
export class OfflineService {
  private store: OfflineStore;
  private site: string;
  private jobs: Map<string, TransferJob> = new Map();
  private retries: Map<string, OfflineTransfer> = new Map();
  private timer: number = -1;
  private closed: boolean = false;

  constructor(store: OfflineStore, site: string) {
    if (site !== OFFLINE_ORIGIN) throw new Error('unsupported_client');
    this.store = store;
    this.site = site;
    this.store.onCancel = (id: string): void => {
      const job = this.jobs.get(id);
      this.jobs.delete(id);
      job?.transfer.cancel();
      this.retries.get(id)?.cancel();
      this.retries.delete(id);
    };
    this.store.pendingDownloads().forEach((row: OfflinePendingDownload): void => {
      this.addJob(row.id, 'download', row.trackId, row.quality, row, row.unmeteredOnly, 'auto');
    });
    this.drain();
  }

  private addJob(id: string, kind: string, trackId: string, quality: string, expected: OfflineIdentity,
    unmetered: boolean, mode: string, cacheSource?: OfflineSource, miningSession?: string): void {
    const job: TransferJob = { id: id, transfer: new OfflineTransfer(this.site), expected: expected,
      cacheSource: cacheSource, miningSession: miningSession, kind: kind, trackId: trackId, quality: quality, mode: mode,
      unmetered: unmetered, running: false };
    this.jobs.set(id, job);
  }

  private drain(): void {
    if (this.timer >= 0) clearTimeout(this.timer);
    this.timer = -1;
    let waiting = false;
    this.jobs.forEach((job: TransferJob): void => {
      if (job.running) return;
      if (!networkAllowed(job.unmetered)) { waiting = true; return; }
      job.running = true;
      this.run(job).catch(() => console.warn('无法保存离线任务状态'));
    });
    if (waiting && !this.closed) this.timer = setTimeout(() => this.drain(), 2000);
  }

  private async run(job: TransferJob): Promise<void> {
    let attempt: number | undefined = undefined;
    try {
      const source = job.kind === 'download'
        ? await job.transfer.resolveDownloadIdentity(job.trackId, job.quality, job.expected)
        : job.miningSession && job.cacheSource ? await job.transfer.resolveRendered(job.trackId, job.miningSession, job.cacheSource)
        : await job.transfer.resolve('cache', job.trackId, job.quality, job.cacheSource, job.mode);
      if (this.jobs.get(job.id) !== job || this.closed) return;
      attempt = this.store.begin(job.id);
      await job.transfer.run(source, (chunk: ArrayBuffer): void => {
        this.store.write(job.id, chunk, attempt);
      }, job.unmetered);
      if (this.jobs.get(job.id) === job && !this.closed) await this.store.finish(job.id, attempt);
    } catch (error) {
      if (this.jobs.get(job.id) !== job || this.closed) return;
      const code = publicError(error as Error);
      if (job.kind === 'download' && (code === 'transfer_failed' || code === 'interrupted') &&
        !networkAllowed(job.unmetered)) {
        this.store.requeue(job.id);
        this.addJob(job.id, job.kind, job.trackId, job.quality, job.expected, job.unmetered, job.mode);
        this.drain();
      } else {
        this.store.fail(job.id, code, attempt);
      }
    } finally {
      if (this.jobs.get(job.id) === job) this.jobs.delete(job.id);
    }
  }

  private async retrySource(trackId: string, quality: string, unmetered: boolean): Promise<OfflineSource> {
    const failed = this.store.list().entries.find((row: OfflineEntry) => row.trackId === trackId &&
      row.quality === quality && row.kind === 'download' && row.status === 'failed');
    if (!failed) throw new Error('invalid_request');
    if (!networkAllowed(unmetered)) throw new Error('network_unavailable');
    if (this.retries.has(failed.id)) throw new Error('queue_full');
    const transfer = new OfflineTransfer(this.site);
    this.retries.set(failed.id, transfer);
    try {
      const source = await transfer.resolve('download', trackId, quality);
      if (this.closed || this.retries.get(failed.id) !== transfer) throw new Error('interrupted');
      return source;
    } finally {
      if (this.retries.get(failed.id) === transfer) this.retries.delete(failed.id);
      transfer.cancel();
    }
  }

  private async start(data: OfflinePayload, cold: boolean): Promise<Object> {
    const fields: string[] = ['kind', 'track', 'quality', 'source', 'unmeteredOnly', 'unblockMode', 'miningSession'];
    if (Object.keys(data).some((key: string): boolean => !fields.includes(key))) throw new Error('unsupported_source');
    const track = data.track;
    const quality = data.quality ?? '';
    const kind = data.kind ?? '';
    const mode = data.unblockMode ?? 'auto';
    if (!track || !validTrackId(track.id) || typeof track.name !== 'string' || typeof track.artist !== 'string' ||
      (kind !== 'cache' && kind !== 'download') || !validOfflineQuality(quality) ||
      !['auto', 'force_on', 'force_off'].includes(mode) ||
      (data.unmeteredOnly !== undefined && typeof data.unmeteredOnly !== 'boolean')) {
      throw new Error('invalid_request');
    }
    const unmetered = kind === 'cache' || data.unmeteredOnly !== false;
    let source = data.source;
    if (cold && (kind !== 'download' || source)) throw new Error('invalid_request');
    if (!source) {
      if (kind !== 'download') throw new Error('unsupported_source');
      source = await this.retrySource(track.id, quality, unmetered);
    }
    const rendered = data.miningSession !== undefined;
    if (rendered && (cold || kind !== 'cache' || quality !== 'hires' || !/^[a-f0-9]{64}$/.test(data.miningSession ?? ''))) throw new Error('unsupported_source');
    validateOfflineSource(source, rendered ? track.id : undefined);
    if (this.closed) throw new Error('interrupted');
    if (kind === 'cache' && (!this.store.capabilities().cacheEnabled || !networkAllowed(true))) return new OfflineAck();
    const spec: OfflineSpec = { kind: kind, trackId: track.id, quality: quality,
      rendition: rendered ? 'mining' : undefined, name: track.name.slice(0, 256), artist: track.artist.slice(0, 256), mime: source.mime,
      bytes: source.bytes, durationMs: source.durationMs, level: source.level, md5: source.md5 };
    const row = this.store.enqueue(spec, unmetered);
    if (!row) return new OfflineAck();
    if (row.status === 'queued' && !this.jobs.has(row.id)) {
      this.addJob(row.id, kind, track.id, quality, spec, unmetered, mode, kind === 'cache' ? source : undefined, data.miningSession);
      this.drain();
    }
    return row;
  }

  async dispatch(command: string, data: OfflinePayload, cold: boolean, media: OfflineMedia): Promise<Object> {
    if (this.closed) throw new Error('unsupported_client');
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('invalid_request');
    switch (command) {
      case 'capabilities':
        return this.store.capabilities();
      case 'list':
        return this.store.list();
      case 'start':
        return await this.start(data, cold);
      case 'find': {
        const track = data.trackId ?? '';
        const quality = data.quality ?? '';
        if (!validTrackId(track) || !validOfflineQuality(quality) ||
          (data.md5 !== undefined && (typeof data.md5 !== 'string' || !/^[a-f0-9]{32}$/.test(data.md5))) ||
          (data.id !== undefined && typeof data.id !== 'string') ||
          (data.anyQuality !== undefined && typeof data.anyQuality !== 'boolean')) throw new Error('invalid_request');
        const revision = media.revision;
        const row = this.store.find(track, quality, data.id, data.md5, data.anyQuality);
        if (!row || !(await this.store.verifyReady(row.id)) || this.closed || media.revision !== revision) return new OfflineAck();
        row.url = media.issue(row.id);
        return row;
      }
      case 'set-cache':
        if (typeof data.enabled !== 'boolean' || typeof data.maxBytes !== 'number' ||
          !Number.isSafeInteger(data.maxBytes)) throw new Error('invalid_request');
        this.store.setCache(data.enabled, data.maxBytes);
        return this.store.capabilities();
      case 'remove':
        if (typeof data.id !== 'string' || data.id.length > 128) throw new Error('invalid_request');
        this.store.remove(data.id);
        return new OfflineAck();
      case 'clear-cache':
        this.store.clearCache();
        return new OfflineAck();
      case 'invalidate':
        if (!validTrackId(data.trackId)) throw new Error('invalid_request');
        this.store.invalidate(data.trackId ?? '');
        return new OfflineAck();
      default:
        throw new Error('invalid_request');
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.timer >= 0) clearTimeout(this.timer);
    this.retries.forEach((task: OfflineTransfer): void => task.cancel());
    this.retries.clear();
    this.jobs.forEach((job: TransferJob): void => {
      try {
        job.transfer.cancel();
        if (job.kind === 'download') this.store.requeue(job.id);
        else this.store.fail(job.id, 'interrupted');
      } catch { console.warn('离线任务将在下次启动时恢复'); }
    });
    this.jobs.clear();
    this.store.close();
  }
}
