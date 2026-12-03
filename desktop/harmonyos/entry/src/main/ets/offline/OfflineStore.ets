import { WetTrackCache, WetGrant, WetWrite } from './WetTrackCache';
import { fileIo as fs, hash, statfs } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { media } from '@kit.MediaKit';
import { OfflineIdentity } from './OfflineTransfer';

const MIB = 1024 * 1024;
const TTL = 7 * 24 * 60 * 60 * 1000;
const TYPES: string[] = ['audio/mpeg', 'audio/flac', 'audio/mp4', 'audio/aac', 'audio/ogg', 'audio/wav'];
const LEVELS: string[] = ['standard', 'higher', 'exhigh', 'lossless', 'hires', 'jyeffect', 'sky', 'dolby', 'jymaster'];
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const NEW_FILE = fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC;

interface AudioInfo {
  kind: string;
  trackId: string;
  name: string;
  artist: string;
  rendition?: string;
  quality: string;
  level: string;
  mime: string;
  bytes: number;
  durationMs: number;
}

export interface OfflineSpec extends AudioInfo, OfflineIdentity {}

// Native-only resume metadata. A new authenticated resolver response must match this identity
// before its URL can be used. No transport address or session material is persisted.
export interface OfflinePendingDownload extends OfflineIdentity {
  id: string;
  trackId: string;
  quality: string;
  unmeteredOnly: boolean;
}

export interface OfflineEntry extends AudioInfo {
  id: string;
  status: string;
  writtenBytes: number;
  createdAt: number;
  lastUsedAt: number;
  error?: string;
  // Assigned only to a detached find result, as a document-scoped media grant.
  url?: string;
}

interface CacheSettings {
  version: number;
  cacheEnabled: boolean;
  maxCacheBytes: number;
}

export interface OfflineCapabilities extends CacheSettings {
  processedAssetDownload: boolean;
  renderedPlaybackCache: boolean;
}

export interface OfflineLibrary extends OfflineCapabilities {
  entries: OfflineEntry[];
}

// Native media consumer takes ownership of this descriptor. Never serialize it to ArkWeb.
export interface OfflineFile {
  file: fs.File;
  bytes: number;
  mime: string;
}

interface Stored {
  entry: OfflineEntry;
  md5: string;
  verifiedAt: number;
  fileMtime: number;
  unmeteredOnly?: boolean;
}

interface Index extends CacheSettings {
  rows: Stored[];
}

interface Writer {
  file: fs.File;
  digest: hash.HashStream;
}

function validAudio(info: AudioInfo): boolean {
  return (info.kind === 'cache' || info.kind === 'download') &&
    /^[0-9]{1,24}$/.test(info.trackId) && LEVELS.includes(info.quality) && LEVELS.includes(info.level) &&
    TYPES.includes(info.mime) && Number.isSafeInteger(info.bytes) && info.bytes > 0 && info.bytes <= 256 * MIB &&
    Number.isSafeInteger(info.durationMs) && info.durationMs > 0 &&
    typeof info.name === 'string' && typeof info.artist === 'string';
}

// Construct an allowlisted DTO even when reopening an index written by another build.
function snapshot(entry: OfflineEntry): OfflineEntry {
  return {
    id: entry.id, kind: entry.kind, trackId: entry.trackId, name: entry.name, artist: entry.artist,
    rendition: entry.rendition, quality: entry.quality, level: entry.level, mime: entry.mime, bytes: entry.bytes, durationMs: entry.durationMs,
    status: entry.status, writtenBytes: entry.writtenBytes, createdAt: entry.createdAt,
    lastUsedAt: entry.lastUsedAt, error: entry.error
  };
}

function active(entry: OfflineEntry): boolean {
  return entry.status === 'queued' || entry.status === 'transferring';
}

function expired(row: Stored): boolean {
  return row.entry.kind === 'cache' && row.entry.status === 'ready' && Date.now() - row.verifiedAt >= TTL;
}

function matchesStat(row: Stored, stat: fs.Stat): boolean {
  return stat.isFile() && stat.size === row.entry.bytes && stat.mtime === row.fileMtime;
}

function discardFile(path: string): void {
  // The index already revoked access. Recovery retries orphan cleanup on the next launch.
  try { if (fs.accessSync(path)) fs.unlinkSync(path); } catch {}
}

async function validDuration(path: string, expected: number, bytes: number): Promise<boolean> {
  const file = fs.openSync(path, fs.OpenMode.READ_ONLY);
  try {
    const reader = await media.createAVMetadataExtractor();
    try {
      reader.fdSrc = { fd: file.fd, offset: 0, length: bytes };
      const metadata = await reader.fetchMetadata();
      const duration = Number(metadata.duration);
      const hasAudio = metadata.hasAudio === 'yes' || metadata.hasAudio === '1' ||
        metadata.hasAudio === 'true' || Number(metadata.sampleRate) > 0;
      return hasAudio && duration > 0 && Math.abs(duration - expected) <= Math.max(4000, Math.min(10000, expected / 30));
    } finally {
      await reader.release();
    }
  } finally {
    fs.closeSync(file);
  }
}

export interface PreparedWet {
  file: fs.File;
  confirm: () => void;
  cancel: () => void;
  recheck?: () => Promise<boolean>;
}
export type RenderToFile = (input: number, size: number, out: number, limit: number) => Promise<number>;
export class OfflineStore {
  // An ability can be recreated before the old surface receives aboutToDisappear.
  // Only the latest owner of this filesDir may write the index or partials.
  private static owners: Map<string, OfflineStore> = new Map<string, OfflineStore>();
  private root: string;
  private wet: WetTrackCache;
  private preparing: Map<string, number> = new Map();
  private renderSequence: number = 0;
  private indexFile: string;
  private index: Index = { version: 1, cacheEnabled: false, maxCacheBytes: 512 * MIB, rows: [] };
  private committed: string = '';
  private closed: boolean = false;
  private nextAttempt: number = 0;
  private attempts: Map<string, number> = new Map<string, number>();
  private writers: Map<string, Writer> = new Map<string, Writer>();
  private verified: Set<string> = new Set<string>();
  private checks: Map<string, Promise<boolean>> = new Map<string, Promise<boolean>>();
  onCancel?: (id: string) => void;

  constructor(filesDir: string) {
    this.root = filesDir + '/offline-v1';
    this.indexFile = this.root + '/index.json';
    OfflineStore.owners.get(this.root)?.close();
    this.wet = new WetTrackCache(this.root + '/wet');
    try {
      for (const kind of ['cache', 'download']) {
        const directory = this.root + '/' + kind;
        if (!fs.accessSync(directory)) fs.mkdirSync(directory, true);
      }
      if (fs.accessSync(this.indexFile)) {
        this.committed = fs.readTextSync(this.indexFile);
        this.index = JSON.parse(this.committed) as Index;
        this.validateIndex();
      } else {
        this.save();
      }
      this.recover();
      OfflineStore.owners.set(this.root, this);
    } catch {
      throw new Error('storage_unavailable');
    }
  }

  private validateIndex(): void {
    const data = this.index;
    const seen = new Set<string>();
    if (data.version !== 1 || typeof data.cacheEnabled !== 'boolean' || !Array.isArray(data.rows) ||
      !Number.isSafeInteger(data.maxCacheBytes) || data.maxCacheBytes < 64 * MIB ||
      data.maxCacheBytes > 1024 * MIB) throw new Error('storage_unavailable');
    for (const row of data.rows) {
      const entry = row.entry;
      if (!validAudio(entry) || !UUID.test(entry.id) || seen.has(entry.id) || !/^[a-f0-9]{32}$/.test(row.md5) ||
        !['queued', 'transferring', 'ready', 'failed'].includes(entry.status)) throw new Error('storage_unavailable');
      seen.add(entry.id);
    }
  }

  private path(row: Stored, partial: boolean = false): string {
    return this.root + '/' + row.entry.kind + '/' + row.entry.id + (partial ? '.part' : '.audio');
  }

  private lookup(id: string): Stored | undefined {
    return this.index.rows.find((r: Stored) => r.entry.id === id);
  }

  private save(): void {
    if (this.closed) throw new Error('interrupted');
    const data = JSON.stringify(this.index);
    const temp = this.indexFile + '.new';
    try {
      const file = fs.openSync(temp, NEW_FILE);
      try {
        fs.writeSync(file.fd, data);
        fs.fsyncSync(file.fd);
      } finally {
        fs.closeSync(file);
      }
      if (fs.readTextSync(temp) !== data) throw new Error('storage_unavailable');
      fs.renameSync(temp, this.indexFile);
      this.committed = data;
    } catch {
      if (this.committed) this.index = JSON.parse(this.committed) as Index;
      discardFile(temp);
      throw new Error('storage_unavailable');
    }
  }

  private recover(): void {
    const previous = this.index.rows;
    this.index.rows = previous.filter((r: Stored) => !expired(r));
    let changed = previous.length !== this.index.rows.length;
    // Legacy versions kept a row per quality. The newest request is the only
    // possible current slot; if it did not finish, none of the older files is
    // safe to expose. Downloads have their own independent lifetime.
    const latest = new Map<string, Stored>();
    const ambiguous = new Set<string>();
    for (const row of this.index.rows) {
      if (row.entry.kind !== 'cache') continue;
      const old = latest.get(row.entry.trackId);
      if (!old || row.entry.createdAt > old.entry.createdAt) {
        latest.set(row.entry.trackId, row);
        ambiguous.delete(row.entry.trackId);
      } else if (row.entry.createdAt === old.entry.createdAt) ambiguous.add(row.entry.trackId);
    }
    const beforeMerge = this.index.rows.length;
    this.index.rows = this.index.rows.filter((row: Stored) => row.entry.kind !== 'cache' ||
      (latest.get(row.entry.trackId) === row && !ambiguous.has(row.entry.trackId)));
    changed = changed || beforeMerge !== this.index.rows.length;
    for (const row of this.index.rows) {
      const entry = row.entry;
      if (active(entry)) {
        // Manual intent survives a restart. The native scheduler re-resolves its authorization
        // and verifies the same file identity before restarting the transfer from byte zero.
        const download = entry.kind === 'download';
        entry.status = download ? 'queued' : 'failed';
        entry.error = download ? undefined : 'interrupted';
        entry.writtenBytes = 0;
        changed = true;
      } else if (entry.status === 'ready') {
        let valid = false;
        try { valid = matchesStat(row, fs.statSync(this.path(row))); } catch {}
        if (!valid) {
          entry.status = 'failed';
          entry.error = 'file_missing';
          entry.writtenBytes = 0;
          changed = true;
        }
      }
    }
    if (changed) this.save();
    for (const kind of ['cache', 'download']) {
      const directory = this.root + '/' + kind;
      const keep = new Set<string>();
      this.index.rows.forEach((row: Stored) => {
        if (row.entry.kind === kind && row.entry.status === 'ready') keep.add(row.entry.id + '.audio');
      });
      for (const name of fs.listFileSync(directory)) {
        if (!keep.has(name) && /^[a-f0-9-]+\.(audio|part)$/.test(name)) discardFile(directory + '/' + name);
      }
    }
    discardFile(this.indexFile + '.new');
  }

  capabilities(): OfflineCapabilities {
    return {
      version: 1, cacheEnabled: this.index.cacheEnabled, maxCacheBytes: this.index.maxCacheBytes, renderedPlaybackCache: true, processedAssetDownload: false
    };
  }

  list(): OfflineLibrary {
    this.updateRows(this.index.rows.filter(expired));
    return {
      version: 1, cacheEnabled: this.index.cacheEnabled, maxCacheBytes: this.index.maxCacheBytes, renderedPlaybackCache: true, processedAssetDownload: false,
      entries: this.index.rows.map((row: Stored) => snapshot(row.entry)).sort((a: OfflineEntry, b: OfflineEntry) => b.createdAt - a.createdAt)
    };
  }

  private closeWriter(id: string): void {
    const writer = this.writers.get(id);
    if (writer) {
      this.writers.delete(id);
      fs.closeSync(writer.file);
    }
  }

  private updateRows(removed: Stored[], added?: Stored, saveSettings: boolean = false): void {
    if (removed.length === 0 && !added && !saveSettings) return;
    const previous = this.index.rows;
    const excluded = new Set<Stored>(removed);
    this.index.rows = previous.filter((row: Stored) => !excluded.has(row));
    if (added) this.index.rows.push(added);
    try {
      this.save();
    } catch {
      // Writers still own their files. Keep their live byte counters as well as the committed rows.
      this.index.rows = previous;
      throw new Error('storage_unavailable');
    }
    for (const row of removed) {
      this.attempts.delete(row.entry.id);
      this.verified.delete(row.entry.id);
      try { this.closeWriter(row.entry.id); } catch {}
      try { this.onCancel?.(row.entry.id); } catch {}
      discardFile(this.path(row, true));
      discardFile(this.path(row));
    }
  }

  private cacheEvictions(rows: Stored[], extraBytes: number, disabling: boolean): Stored[] {
    const cache = rows.filter((row: Stored) => row.entry.kind === 'cache');
    const discard: Stored[] = [];
    let total = extraBytes + this.wet.reservedBytes();
    const ordered = cache.sort((a: Stored, b: Stored) => a.entry.lastUsedAt - b.entry.lastUsedAt);
    for (const row of ordered) {
      if (expired(row) || row.entry.status === 'failed' || (disabling && active(row.entry))) discard.push(row);
      else total += row.entry.bytes;
    }
    for (const row of ordered) {
      if (total <= this.index.maxCacheBytes) break;
      if (!discard.includes(row)) {
        discard.push(row);
        total -= row.entry.bytes;
      }
    }
    return discard;
  }

  private reclaimable(row: Stored): number {
    // These files are written sequentially. Read the current file length, never
    // the promised source size of a queued or partially written item.
    try {
      const stat = fs.statSync(this.path(row, row.entry.status !== 'ready'));
      return stat.isFile() ? stat.size : 0;
    } catch {
      return 0;
    }
  }

  setCache(enabled: boolean, maxBytes: number): OfflineCapabilities {
    if (typeof enabled !== 'boolean' || !Number.isSafeInteger(maxBytes) ||
      maxBytes < 64 * MIB || maxBytes > 1024 * MIB) throw new Error('invalid_request');
    if (!enabled || maxBytes < this.index.maxCacheBytes) { this.preparing.clear(); this.wet.clear(); }
    this.index.cacheEnabled = enabled;
    this.index.maxCacheBytes = maxBytes;
    this.updateRows(this.cacheEvictions(this.index.rows, 0, !enabled), undefined, true);
    return this.capabilities();
  }

  clearCache(): void { this.preparing.clear(); this.wet.clear(); this.updateRows(this.index.rows.filter((r: Stored) => r.entry.kind === 'cache')); }

  ordinaryOutput(trackId: string): void {
    if (this.closed) return;
    this.preparing.delete(trackId);
    if (/^[1-9][0-9]{0,19}$/.test(trackId)) this.wet.invalidate(trackId);
  }
  invalidate(trackId: string): void {
    this.ordinaryOutput(trackId);
    this.updateRows(this.index.rows.filter((r: Stored) => r.entry.trackId === trackId && r.entry.kind === 'cache'));
  }

  // This entry is native-only. The caller supplies a fresh member lookup and the matching local source identity.
  async prepareWet(track: string, source: OfflineIdentity, grant: WetGrant, render: RenderToFile, fetchInput?: (write: (chunk: ArrayBuffer) => void) => Promise<void>): Promise<PreparedWet | undefined> {
    if (this.closed || !this.index.cacheEnabled || !grant.valid()) return undefined;
    const token = ++this.renderSequence;
    this.preparing.set(track, token);
    const valid = (): boolean => this.preparing.get(track) === token && !this.closed && this.index.cacheEnabled && grant.valid();
    const lease: WetGrant = { identity: grant.identity, valid: valid };
    let w: WetWrite | undefined;
    let opened: fs.File | undefined;
    let handed = false;
    const cancel = (): void => {
      if (this.preparing.get(track) === token) this.preparing.delete(track);
      if (w) this.wet.abort(w);
    };
    try {
      opened = await this.wet.reopen(track, lease);
      if (!opened) {
        const row = this.find(track, source.level, undefined, source.md5);
        let input: OfflineFile | undefined;
        if (row && row.bytes === source.bytes && await this.verifyReady(row.id)) input = this.openReady(row.id);
        if (!valid()) { if (input) fs.closeSync(input.file); return undefined; }
        const limit = Math.min(33554400, Math.ceil((source.durationMs + 100) * 48) + 912);
        const scratch = this.root + '/wet/' + track + '-wet-' + util.generateRandomUUID() + '.scratch';
        const sourcePath = this.root + '/wet/' + track + '-wet-' + util.generateRandomUUID() + '.scratch';
        let raw: fs.File | undefined;
        try {
          const bytes = limit * 8 + 156;
          if (bytes > this.index.maxCacheBytes || statfs.getFreeSizeSync(this.root) < bytes * 2 + (input ? 0 : source.bytes) + 8 * MIB) return undefined;
          if (!input) {
            if (!fetchInput) return undefined;
            const temp = fs.openSync(sourcePath, fs.OpenMode.CREATE | fs.OpenMode.TRUNC | fs.OpenMode.READ_WRITE);
            input = { file: temp, bytes: source.bytes, mime: source.mime };
            let written = 0;
            const md5 = hash.createHash('md5');
            await fetchInput((chunk: ArrayBuffer) => {
              if (!valid() || written + chunk.byteLength > source.bytes || fs.writeSync(temp.fd, chunk) !== chunk.byteLength)
                throw new Error('interrupted');
              md5.update(chunk);
              written += chunk.byteLength;
            });
            if (!valid() || written !== source.bytes || md5.digest() !== source.md5 ||
              await hash.hash(sourcePath, 'md5') !== source.md5 || !valid()) return undefined;
          }
          raw = fs.openSync(scratch, fs.OpenMode.CREATE | fs.OpenMode.TRUNC | fs.OpenMode.READ_WRITE);
          const frames = await render(input.file.fd, input.bytes, raw.fd, limit);
          if (!valid() || !Number.isSafeInteger(frames) || frames <= 15840 + 912 || frames > limit ||
            Math.abs((frames - 912) / 48 - source.durationMs) > 100 || fs.statSync(raw.fd).size !== frames * 8) return undefined;
          const remaining = this.index.rows.filter((r: Stored) => r.entry.kind === 'cache' && r.entry.trackId !== track);
          const reserved = remaining.reduce((sum: number, r: Stored) => sum + r.entry.bytes, this.wet.reservedBytes());
          if (reserved + frames * 8 + 156 > this.index.maxCacheBytes) return undefined;
          w = this.wet.begin(track, frames, lease);
          for (let at = 0; at < frames * 8; ) {
            const buf = new ArrayBuffer(Math.min(262144, frames * 8 - at));
            if (!valid() || await fs.read(raw.fd, buf, { offset: at }) !== buf.byteLength) throw new Error('interrupted');
            this.wet.append(w, new Float32Array(buf));
            at += buf.byteLength;
          }
          opened = await this.wet.seal(w);
        } finally {
          if (input) fs.closeSync(input.file);
          discardFile(sourcePath);
          if (raw) fs.closeSync(raw);
          discardFile(scratch);
        }
      }
      if (!opened || !valid()) return undefined;
      const confirm = (): void => {
        if (!valid()) throw new Error('interrupted');
        this.updateRows(this.index.rows.filter((r: Stored) => r.entry.kind === 'cache' && r.entry.trackId === track));
        if (w) { this.wet.publish(w); w = undefined; }
      };
      handed = true;
      const prepared: PreparedWet = { file: opened, confirm: confirm, cancel: cancel };
      return prepared;
    } finally {
      if (!handed) { if (opened) fs.closeSync(opened); cancel(); }
    }
  }

  remove(id: string): void {
    const row = this.lookup(id);
    if (row) this.updateRows([row]);
  }

  isPending(id: string): boolean {
    const row = this.lookup(id);
    return !this.closed && row !== undefined && active(row.entry);
  }

  pendingDownloads(): OfflinePendingDownload[] {
    if (this.closed) return [];
    return this.index.rows.filter((row: Stored) => row.entry.kind === 'download' && row.entry.status === 'queued')
      .map((row: Stored): OfflinePendingDownload => {
        const entry = row.entry;
        return { id: entry.id, trackId: entry.trackId, quality: entry.quality, unmeteredOnly: row.unmeteredOnly !== false,
          md5: row.md5, bytes: entry.bytes, durationMs: entry.durationMs, level: entry.level, mime: entry.mime };
      });
  }

  enqueue(spec: OfflineSpec, unmeteredOnly: boolean = true): OfflineEntry | undefined {
    if (this.closed) throw new Error('interrupted');
    if (!validAudio(spec) || !/^[a-f0-9]{32}$/.test(spec.md5)) throw new Error('unsupported_source');
    const cache = spec.kind === 'cache';
    if (cache && (!this.index.cacheEnabled || spec.bytes > this.index.maxCacheBytes)) return undefined;
    if (cache && /^[1-9][0-9]{0,19}$/.test(spec.trackId)) {
      this.preparing.delete(spec.trackId);
      this.wet.invalidate(spec.trackId);
    }
    const previous = this.index.rows.find((r: Stored) => r.entry.kind === spec.kind &&
      r.entry.trackId === spec.trackId && r.entry.quality === spec.quality);
    const sameTrackCache = cache ? this.index.rows.filter((r: Stored) => r.entry.kind === 'cache' &&
      r.entry.trackId === spec.trackId) : [];
    // Keep manually saved copies until explicit deletion. Only cache follows a new current source.
    if (previous && !expired(previous) && previous.entry.status !== 'failed' &&
      (!cache || (previous.md5 === spec.md5 && sameTrackCache.length === 1))) return snapshot(previous.entry);
    const others = this.index.rows.filter((row: Stored) => cache ? !sameTrackCache.includes(row) : row !== previous);
    const pending = others.filter((row: Stored) => row.entry.kind === spec.kind && active(row.entry));
    if (pending.length >= (cache ? 1 : 3)) throw new Error('queue_full');
    const removed = cache ? this.cacheEvictions(others, spec.bytes, false) : others.filter(expired);
    if (cache) removed.push(...sameTrackCache);
    else if (previous) removed.push(previous);
    const excluded = new Set<Stored>(removed);
    const reserved = others.reduce((n: number, row: Stored) => n +
      (!excluded.has(row) && active(row.entry) ? Math.max(0, row.entry.bytes - row.entry.writtenBytes) : 0), 0);
    const available = removed.reduce((n: number, row: Stored) => n + this.reclaimable(row), statfs.getFreeSizeSync(this.root));
    if (available < reserved + Math.max(16 * MIB, spec.bytes) + 8 * MIB) throw new Error('space_low');
    const now = Date.now();
    const entry: OfflineEntry = {
      id: util.generateRandomUUID(true).toLowerCase(), kind: spec.kind, trackId: spec.trackId,
      name: spec.name.slice(0, 180), artist: spec.artist.slice(0, 180), quality: spec.quality,
      rendition: spec.rendition, level: spec.level, mime: spec.mime, bytes: spec.bytes, durationMs: spec.durationMs,
      createdAt: now, lastUsedAt: now, status: 'queued', writtenBytes: 0
    };
    const stored: Stored = { entry: entry, md5: spec.md5, verifiedAt: 0, fileMtime: 0 };
    if (!cache) stored.unmeteredOnly = unmeteredOnly !== false;
    this.updateRows(removed, stored);
    return snapshot(entry);
  }

  requeue(id: string): void {
    const row = this.lookup(id);
    if (this.closed || !row || row.entry.kind !== 'download' || !active(row.entry)) return;
    this.attempts.delete(id);
    this.closeWriter(id);
    discardFile(this.path(row, true));
    row.entry.status = 'queued';
    row.entry.writtenBytes = 0;
    row.entry.error = undefined;
    this.save();
  }

  // The old service may still be awaiting native I/O after its page has been destroyed.
  // Requeue pending manual intent before calling close. Late completions become inert.
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.preparing.clear();
    this.wet.cancelWrites();
    if (OfflineStore.owners.get(this.root) === this) OfflineStore.owners.delete(this.root);
    this.attempts.clear();
    this.writers.forEach((writer: Writer) => { try { fs.closeSync(writer.file); } catch {} });
    this.writers.clear();
    this.onCancel = undefined;
  }

  begin(id: string): number {
    const row = this.lookup(id);
    if (this.closed || !row || row.entry.status !== 'queued') throw new Error('interrupted');
    const digest = hash.createHash('sha256');
    const file = fs.openSync(this.path(row, true), NEW_FILE);
    try {
      row.entry.status = 'transferring';
      this.save();
      this.writers.set(id, { file: file, digest: digest });
      const attempt = ++this.nextAttempt;
      this.attempts.set(id, attempt);
      return attempt;
    } catch {
      fs.closeSync(file);
      discardFile(this.path(row, true));
      throw new Error('storage_unavailable');
    }
  }

  write(id: string, data: ArrayBuffer, attempt?: number): void {
    const writer = this.writers.get(id);
    const row = this.lookup(id);
    if (this.closed || !writer || !row || row.entry.status !== 'transferring' ||
      (attempt !== undefined && this.attempts.get(id) !== attempt)) throw new Error('interrupted');
    if (data.byteLength > row.entry.bytes - row.entry.writtenBytes) throw new Error('integrity_failed');
    if (data.byteLength === 0) return;
    if (fs.writeSync(writer.file.fd, data) !== data.byteLength) throw new Error('storage_unavailable');
    writer.digest.update(data);
    // Progress is live in memory. Restarted manual transfers start at byte zero.
    row.entry.writtenBytes += data.byteLength;
  }

  async finish(id: string, attempt?: number): Promise<void> {
    const writer = this.writers.get(id);
    const row = this.lookup(id);
    if (this.closed || !writer || !row || row.entry.status !== 'transferring' ||
      (attempt !== undefined && this.attempts.get(id) !== attempt)) throw new Error('interrupted');
    const verifying = this.attempts.get(id);
    if (row.entry.writtenBytes !== row.entry.bytes) throw new Error('integrity_failed');
    const partial = this.path(row, true);
    fs.fsyncSync(writer.file.fd);
    this.closeWriter(id);
    const incoming = writer.digest.digest().toLowerCase();
    try {
      if (fs.statSync(partial).size !== row.entry.bytes || (await hash.hash(partial, 'md5')).toLowerCase() !== row.md5 ||
        (await hash.hash(partial, 'sha256')).toLowerCase() !== incoming ||
        !(await validDuration(partial, row.entry.durationMs, row.entry.bytes))) throw new Error('integrity_failed');
    } catch {
      throw new Error(this.attempts.get(id) === verifying && !this.closed ? 'integrity_failed' : 'interrupted');
    }
    // clear/remove/retry can run while hashing or extracting metadata. Old callbacks never publish a cancelled file.
    const current = this.lookup(id);
    if (this.closed || !current || current.entry.status !== 'transferring' ||
      this.attempts.get(id) !== verifying) throw new Error('interrupted');
    const dest = this.path(current);
    fs.renameSync(partial, dest);
    current.fileMtime = fs.statSync(dest).mtime;
    current.verifiedAt = Date.now();
    current.entry.lastUsedAt = current.verifiedAt;
    current.entry.status = 'ready';
    this.save();
    this.attempts.delete(id);
    this.verified.add(id);
  }

  fail(id: string, code: string, attempt?: number): void {
    const row = this.lookup(id);
    if (this.closed || !row || !active(row.entry) || (attempt !== undefined && this.attempts.get(id) !== attempt)) return;
    this.attempts.delete(id);
    this.closeWriter(id);
    row.entry.status = 'failed';
    row.entry.error = ['unsupported_source', 'space_low', 'interrupted', 'integrity_failed', 'storage_unavailable', 'file_missing'].includes(code)
      ? code : 'transfer_failed';
    row.entry.writtenBytes = 0;
    this.save();
    discardFile(this.path(row, true));
    discardFile(this.path(row));
  }

  find(trackId: string, quality: string, id?: string, md5?: string, anyQuality: boolean = false): OfflineEntry | undefined {
    const discard: Stored[] = [];
    let best: Stored | undefined;
    let rank = -1;
    for (const row of this.index.rows) {
      const entry = row.entry;
      if (entry.trackId !== trackId || (id && id !== entry.id)) continue;
      const requested = quality === entry.quality;
      const actual = quality === entry.level;
      if (expired(row) || (md5 && md5 !== row.md5 && requested && entry.kind === 'cache' && !entry.rendition)) {
        discard.push(row);
        continue;
      }
      if ((!requested && !actual && !anyQuality) || (md5 && md5 !== row.md5) || entry.status !== 'ready') continue;
      const score = (anyQuality && entry.kind === 'cache' ? 8 : 0) + (requested ? 4 : actual ? 2 : 0) + (entry.kind === 'download' ? 1 : 0);
      if (score > rank) { rank = score; best = row; }
    }
    this.updateRows(discard);
    if (best) {
      best.entry.lastUsedAt = Date.now();
      this.save();
    }
    return best ? snapshot(best.entry) : undefined;
  }

  // The first playback after a cold launch also checks the saved file against the
  // authenticated upstream digest. Multiple simultaneous finds share one native disk read.
  async verifyReady(id: string): Promise<boolean> {
    const row = this.lookup(id);
    if (this.closed || !row || row.entry.status !== 'ready' || expired(row)) return false;
    if (this.verified.has(id)) return true;
    const pending = this.checks.get(id);
    if (pending) return pending;
    const check = this.checkSaved(row);
    this.checks.set(id, check);
    try {
      return await check;
    } finally {
      this.checks.delete(id);
    }
  }

  private async checkSaved(row: Stored): Promise<boolean> {
    let valid = false;
    try {
      valid = (await hash.hash(this.path(row), 'md5')).toLowerCase() === row.md5;
    } catch {}
    const current = this.lookup(row.entry.id);
    if (this.closed || !current || current.entry.status !== 'ready') return false;
    if (!valid) { this.rejectFile(current, 'integrity_failed'); return false; }
    this.verified.add(current.entry.id);
    return true;
  }

  private rejectFile(row: Stored, code: string): void {
    this.verified.delete(row.entry.id);
    if (row.entry.kind === 'cache') { this.updateRows([row]); return; }
    row.entry.status = 'failed';
    row.entry.error = code;
    row.entry.writtenBytes = 0;
    this.save();
    discardFile(this.path(row));
  }

  openReady(id: string): OfflineFile | undefined {
    const row = this.lookup(id);
    if (this.closed || !row || row.entry.status !== 'ready') return undefined;
    if (expired(row)) { this.updateRows([row]); return undefined; }
    let file: fs.File | undefined;
    try {
      file = fs.openSync(this.path(row), fs.OpenMode.READ_ONLY);
      if (matchesStat(row, fs.statSync(file.fd))) return { file: file, bytes: row.entry.bytes, mime: row.entry.mime };
    } catch {}
    if (file) fs.closeSync(file);
    this.rejectFile(row, 'file_missing');
    return undefined;
  }
}
