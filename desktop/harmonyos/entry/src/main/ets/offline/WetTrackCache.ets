import { fileIo as fs, hash } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';

export interface WetGrant { identity: string; valid: () => boolean; }
const HEAD: number = 116;
const TAIL: number = 40;
function text(view: DataView, at: number, s: string): void {
  for (let i = 0; i < s.length; ++i) view.setUint8(at + i, s.charCodeAt(i));
}
function header(frames: number, id: string): ArrayBuffer {
  if (!Number.isSafeInteger(frames) || frames < 1 || frames > 33554400 ||
    typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id)) throw new Error('invalid_request');
  const bytes = frames * 8;
  const data = new ArrayBuffer(HEAD);
  const v = new DataView(data);
  text(v, 0, 'RIFF'); v.setUint32(4, HEAD + bytes + TAIL - 8, true);
  text(v, 8, 'WAVEfmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 3, true); v.setUint16(22, 2, true);
  v.setUint32(24, 48000, true); v.setUint32(28, 384000, true);
  v.setUint16(32, 8, true); v.setUint16(34, 32, true);
  text(v, 36, 'mqid'); v.setUint32(40, 64, true); text(v, 44, id);
  text(v, 108, 'data'); v.setUint32(112, bytes, true);
  return data;
}
function trailer(hex: string): ArrayBuffer {
  const v = new DataView(new ArrayBuffer(TAIL));
  text(v, 0, 'sha2'); v.setUint32(4, 32, true);
  for (let i = 0; i < 32; i++) v.setUint8(i + 8, parseInt(hex.substring(i*2, i*2 + 2), 16));
  return v.buffer as ArrayBuffer;
}
function same(a: ArrayBuffer, b: ArrayBuffer): boolean {
  const x = new Uint8Array(a), y = new Uint8Array(b);
  return x.length === y.length && x.every((v: number, i: number) => v === y[i]);
}
function write(fd: number, b: ArrayBuffer): void {
  if (fs.writeSync(fd, b) !== b.byteLength) throw new Error('storage_unavailable');
}
function erase(path: string): void { if (fs.accessSync(path)) fs.unlinkSync(path); }

export class WetWrite {
  file?: fs.File;
  framesWritten: number = 0;
  sealing: boolean = false;
  checked: boolean = false;
  digest: hash.HashStream = hash.createHash('sha256');
  readonly track: string;
  readonly frames: number;
  readonly grant: WetGrant;
  readonly partial: string;
  constructor(track: string, frames: number, grant: WetGrant, partial: string, prefix: ArrayBuffer) {
    this.track = track;
    this.frames = frames;
    this.grant = grant;
    this.partial = partial;
    this.file = fs.openSync(partial, fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC);
    try { write(this.file.fd, prefix); this.digest.update(prefix); }
    catch (e) { this.close(); erase(partial); throw e as Error; }
  }
  close(): void {
    const f = this.file;
    this.file = undefined;
    if (f) fs.closeSync(f);
  }
}

// Owned by a single native service; URLs, cookies and playback-only credentials are never file identities.
export class WetTrackCache {
  private pending: Map<string, WetWrite> = new Map();
  private revision: Map<string, number> = new Map();
  private dir: string;
  constructor(dir: string) {
    this.dir = dir;
    if (!fs.accessSync(dir)) fs.mkdirSync(dir, true);
    for (const name of fs.listFileSync(dir)) {
      if (/^[1-9][0-9]{0,19}-wet-[0-9a-f-]+\.(partial|scratch)$/.test(name)) erase(dir + '/' + name);
      if (/^[1-9][0-9]{0,19}\.wav$/.test(name)) {
        const age = Date.now() - fs.statSync(dir + '/' + name).mtime * 1000;
        if (age < -1000 || age >= 7 * 86400000) erase(dir + '/' + name);
      }
    }
  }
  cancelWrites(): void {
    this.pending.forEach((w: WetWrite) => this.abort(w));
  }
  clear(): void {
    this.cancelWrites();
    for (const name of fs.listFileSync(this.dir)) {
      if (/^[1-9][0-9]{0,19}\.wav$/.test(name)) this.invalidate(name.slice(0, -4));
    }
  }
  private slot(track: string): string {
    if (!/^[1-9][0-9]{0,19}$/.test(track)) throw new Error('invalid_request');
    return this.dir + '/' + track + '.wav';
  }
  abort(w: WetWrite): void {
    if (this.pending.get(w.track) === w) this.pending.delete(w.track);
    w.close(); erase(w.partial);
  }
  invalidate(track: string): void {
    const dest = this.slot(track);
    this.revision.set(track, (this.revision.get(track) ?? 0) + 1);
    const old = this.pending.get(track);
    if (old) this.abort(old);
    erase(dest);
  }
  begin(track: string, frames: number, grant: WetGrant): WetWrite {
    const prefix = header(frames, grant.identity);
    if (!grant.valid()) throw new Error('unsupported_source');
    this.invalidate(track);
    const w = new WetWrite(track, frames, grant, this.dir + '/' + track + '-wet-' + util.generateRandomUUID() + '.partial', prefix);
    this.pending.set(track, w);
    return w;
  }
  append(w: WetWrite, pcm: Float32Array): void {
    if (!w.file || this.pending.get(w.track) !== w || w.sealing || !w.grant.valid() ||
      pcm.length > 65536 || pcm.length % 2 || w.framesWritten + pcm.length / 2 > w.frames)
      throw new Error('interrupted');
    const data = new ArrayBuffer(pcm.length * 4);
    const view = new DataView(data);
    for (let i = 0; i < pcm.length; i++) {
      if (!Number.isFinite(pcm[i])) throw new Error('integrity_failed');
      view.setFloat32(i * 4, pcm[i], true);
    }
    write(w.file.fd, data); w.digest.update(data); w.framesWritten += pcm.length / 2;
  }
  private async verify(path: string, frames: number, grant: WetGrant, current: () => boolean): Promise<fs.File | undefined> {
    const prefix = header(frames, grant.identity);
    if (!fs.accessSync(path)) return undefined;
    const f = fs.openSync(path, fs.OpenMode.READ_ONLY);
    let keep = false;
    try {
      if (fs.statSync(f.fd).size !== HEAD + frames * 8 + TAIL) return undefined;
      const actual = new ArrayBuffer(HEAD);
      if (fs.readSync(f.fd, actual, { offset: 0 }) !== HEAD || !same(actual, prefix)) return undefined;
      const digest = hash.createHash('sha256'); digest.update(actual);
      let at = HEAD;
      while (at < HEAD + frames * 8) {
        if (!current() || !grant.valid()) return undefined;
        const part = new ArrayBuffer(Math.min(262144, HEAD + frames * 8 - at));
        if (await fs.read(f.fd, part, { offset: at }) !== part.byteLength) return undefined;
        digest.update(part); at += part.byteLength;
      }
      const tail = new ArrayBuffer(TAIL);
      if (fs.readSync(f.fd, tail, { offset: at }) !== TAIL || !same(tail, trailer(digest.digest())) ||
        !current() || !grant.valid()) return undefined;
      keep = true; return f;
    } finally { if (!keep) fs.closeSync(f); }
  }
  async seal(w: WetWrite): Promise<fs.File> {
    if (!w.file || w.sealing || w.framesWritten !== w.frames || this.pending.get(w.track) !== w || !w.grant.valid())
      throw new Error('interrupted');
    w.sealing = true;
    write(w.file.fd, trailer(w.digest.digest())); fs.fsyncSync(w.file.fd); w.close();
    const checked = await this.verify(w.partial, w.frames, w.grant, () => this.pending.get(w.track) === w);
    if (!checked) throw new Error('integrity_failed');
    w.checked = true;
    return checked;
  }
  publish(w: WetWrite): void {
    if (!w.checked || this.pending.get(w.track) !== w || !w.grant.valid()) throw new Error('interrupted');
    fs.renameSync(w.partial, this.slot(w.track));
    this.pending.delete(w.track);
  }
  async finish(w: WetWrite): Promise<void> {
    try {
      const checked = await this.seal(w);
      fs.closeSync(checked);
      this.publish(w);
    } finally { this.abort(w); }
  }
  async reopen(track: string, grant: WetGrant): Promise<fs.File | undefined> {
    const path = this.slot(track);
    if (!fs.accessSync(path)) return undefined;
    const stat = fs.statSync(path);
    const age = Date.now() - stat.mtime * 1000;
    if (age < -1000 || age >= 7 * 86400000) { this.invalidate(track); return undefined; }
    const frames = (stat.size - HEAD - TAIL) / 8;
    if (!Number.isSafeInteger(frames) || frames < 1 || frames > 33554400) return undefined;
    return this.open(track, frames, grant);
  }
  reservedBytes(): number {
    let total = 0;
    for (const name of fs.listFileSync(this.dir)) {
      if (/^[1-9][0-9]{0,19}\.wav$/.test(name)) total += fs.statSync(this.dir + '/' + name).size;
    }
    this.pending.forEach((w: WetWrite) => { total += HEAD + w.frames * 8 + TAIL; });
    return total;
  }
  async open(track: string, frames: number, grant: WetGrant): Promise<fs.File | undefined> {
    const slot = this.slot(track);
    if (!grant.valid()) { this.invalidate(track); return undefined; }
    const revision = this.revision.get(track);
    return this.verify(slot, frames, grant, () => this.revision.get(track) === revision);
  }
}
