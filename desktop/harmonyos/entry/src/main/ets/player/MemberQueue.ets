import { fileIo as fs } from '@kit.CoreFileKit';
import type { MemberRender } from './MemberRender';
import type { PreparedWet } from '../offline/OfflineStore';
import { webview } from '@kit.ArkWeb';
import { OfflineTransfer, OFFLINE_ORIGIN, validOfflineQuality } from '../offline/OfflineTransfer';
import { LocalEvents } from './LocalEvents';
import { LiveMemberAudio, QueueAudio } from './LiveMemberAudio';
import { NativeAudio } from './NativeAudio';
import type { SystemSession } from './SystemSession';

export interface QueueTrack { id: string; title: string; artist?: string; album?: string; cover?: string; durationMs?: number; }
export interface QueueRequest {
  tracks: QueueTrack[];
  index: number;
  position: number;
  quality: string;
  mode: string;
  volume: number;
  repeat: string;
  mining?: boolean;
  eq?: boolean;
  handoff?: number;
  history?: number[];
}
export class QueuePosition {
  id: string = '';
  index: number = -1;
  position: number = 0;
  playing: boolean = false;
  route: string = 'pending';
  history?: number[];
}

function memberCookie(): string {
  const cookies = webview.WebCookieManager.fetchCookieSync(OFFLINE_ORIGIN + '/api/music/track/1/play-url');
  return cookies.split(';').map((item: string) => item.trim()).find((item: string) => item.startsWith('mqm_refresh_token=')) ?? '';
}

// This transport owns the decoder, cursor and resolution generation while the page is asleep.
export class MemberQueue {
  renderer?: MemberRender;
  private wet?: PreparedWet;
  private ordinaryOnly: boolean = false;
  private outputRevision: number = 0;
  private session: SystemSession;
  private request?: QueueRequest;
  private transfer?: OfflineTransfer;
  private lyrics?: OfflineTransfer;
  private player?: QueueAudio;
  private serial: number = 0;
  private cookie: string = '';
  private pendingHandoff?: number;
  private grant?: Promise<string>;
  private checking?: Promise<boolean>;
  private checkedSessionAt: number = 0;
  private history: number[] = [];
  private cursor: QueuePosition = new QueuePosition();

  constructor(session: SystemSession) { this.session = session; }
  active(): boolean { return this.request !== undefined; }

  async start(input: QueueRequest): Promise<void> {
    if (!input || !Array.isArray(input.tracks) || !input.tracks.length || input.tracks.length > 2048 ||
      !Number.isInteger(input.index) || input.index < 0 || input.index >= input.tracks.length ||
      input.tracks.some((t: QueueTrack) => !t || !/^[1-9][0-9]{0,19}$/.test(t.id) ||
        typeof t.title !== 'string' || t.title.length > 256 ||
        (t.artist !== undefined && (typeof t.artist !== 'string' || t.artist.length > 192)) ||
        (t.album !== undefined && (typeof t.album !== 'string' || t.album.length > 192)) ||
        (t.cover !== undefined && (typeof t.cover !== 'string' || t.cover.length > 1024))) || !validOfflineQuality(input.quality) ||
      !['auto', 'force_on', 'force_off'].includes(input.mode) || !['order', 'one', 'loop', 'shuffle'].includes(input.repeat) ||
      (input.history !== undefined && (!Array.isArray(input.history) || input.history.length > 2048 ||
        input.history.some((i: number) => !Number.isInteger(i) || i < 0 || i >= input.tracks.length))) ||
      (input.eq !== undefined && typeof input.eq !== 'boolean') ||
      (input.mining !== undefined && typeof input.mining !== 'boolean') ||
      !Number.isFinite(input.position) || input.position < 0 || input.position > 86400000 || !Number.isFinite(input.volume) ||
      input.volume < 0 || input.volume > 1) throw new Error('invalid_request');
    const cookie = memberCookie();
    if (!cookie) throw new Error('unsupported_source');
    this.take();
    this.cookie = cookie;
    this.grant = new OfflineTransfer(OFFLINE_ORIGIN).playbackGrant(cookie).catch(() => '');
    this.request = input;
    this.pendingHandoff = input.handoff;
    this.history = input.history?.slice() ?? [];
    await this.select(input.index, input.position, true);
  }

  private async finishHandoff(): Promise<number> {
    const request = this.pendingHandoff;
    this.pendingHandoff = undefined;
    return request ? this.session.finishHandoff(request) : -1;
  }

  private clearPlayer(): void {
    ++this.serial;
    ++this.outputRevision;
    this.renderer?.cancel();
    this.wet?.cancel();
    this.wet = undefined;
    this.transfer?.cancel();
    this.transfer = undefined;
    this.lyrics?.cancel();
    this.lyrics = undefined;
    this.player?.release();
    this.player = undefined;
  }

  take(): QueuePosition {
    const result = this.active() && this.sessionMatches() ? this.cursor : new QueuePosition();
    if (result.id && this.request?.repeat === 'shuffle') result.history = this.history;
    if (result.id && this.player) result.position = this.player.positionMs(result.position);
    if (this.active()) this.session.update(false, result.position, 0);
    this.clearPlayer();
    this.request = undefined;
    this.pendingHandoff = undefined;
    this.history = [];
    this.cookie = '';
    this.grant = undefined;
    this.checking = undefined;
    this.cursor = new QueuePosition();
    return result;
  }

  private sessionMatches(): boolean {
    try { return this.cookie !== '' && memberCookie() === this.cookie; }
    catch { return false; }
  }

  async takeForPage(): Promise<QueuePosition> {
    const owner = this.request;
    if (owner && !this.sessionMatches()) await this.verifyRotation();
    return this.request === owner ? this.take() : new QueuePosition();
  }

  private verifyRotation(): Promise<boolean> {
    if (this.checking) return this.checking;
    const owner = this.request;
    let next = '';
    try { next = memberCookie(); } catch { /* No credential to verify. */ }
    if (!owner || !next || !this.grant) { this.take(); return Promise.resolve(false); }
    const token = this.serial;
    const playing = this.cursor.playing;
    const player = this.player;
    // A rotated credential can belong to another account. Silence the decoder
    // until the server confirms the same unique member number and grant version.
    const verification = Promise.all([this.grant,
      new OfflineTransfer(OFFLINE_ORIGIN).playbackGrant(next).catch(() => '')]).then(async (scopes: string[]) => {
      if (this.request !== owner || this.serial !== token) return false;
      if (!scopes[0] || scopes[0] !== scopes[1] || memberCookie() !== next) { this.take(); return false; }
      this.cookie = next;
      this.checking = undefined;
      this.cursor.playing = playing;
      if (this.wet) await this.resumeOrdinary(owner, token);
      else if (playing && player === this.player) player?.play();
      return this.request === owner && this.serial === token;
    }).catch(() => {
      if (this.request === owner && this.serial === token) this.take();
      return false;
    });
    this.checking = verification;
    player?.pause();
    return verification;
  }

  private async select(index: number, position: number, initial: boolean = false): Promise<void> {
    const q = this.request;
    if (!q) return;
    this.clearPlayer();
    this.ordinaryOnly = q.mining !== true;
    const token = this.serial;
    const track = q.tracks[index];
    this.cursor.route = 'pending';
    this.cursor.index = index;
    this.cursor.id = track.id;
    this.cursor.position = position;
    this.cursor.playing = true;
    const transfer = new OfflineTransfer(OFFLINE_ORIGIN);
    this.transfer = transfer;
    const needsLyrics = this.session.memberTrack(track);
    this.session.update(true, position, track.durationMs && Number.isFinite(track.durationMs) ? Math.max(0, track.durationMs) : 0, true);
    try {
      await this.open(transfer, q, track, token);
      if (needsLyrics && token === this.serial) {
        this.lyrics = new OfflineTransfer(OFFLINE_ORIGIN);
        this.lyrics.memberLyrics(track.id).then((lrc: string) => {
          if (lrc && token === this.serial && this.sessionMatches()) this.session.memberLyrics(lrc);
        }).catch(() => {});
      }
    } catch {
      if (token !== this.serial) return;
      this.cursor.playing = false;
      this.session.update(false, this.cursor.position, 0);
      if (initial) { this.take(); throw new Error('unsupported_source'); }
    }
  }

  private output(route: string): void {
    if (route === this.cursor.route) return;
    this.cursor.route = route;
    const handoff = this.request?.handoff;
    if (handoff) this.session.reportOutput(handoff, route, this.transfer?.memberLevel ?? '');
  }

  private async open(transfer: OfflineTransfer, q: QueueRequest, track: QueueTrack, token: number): Promise<void> {
    if (!this.sessionMatches() && !await this.verifyRotation()) throw new Error('interrupted');
    const address = await transfer.resolveMemberPlayback(track.id, q.quality, q.mode, q.mining === true && !!this.renderer);
    if (token !== this.serial) return;
    if (!this.sessionMatches() && !await this.verifyRotation()) throw new Error('interrupted');
    if (token !== this.serial) return;
    if (this.renderer && typeof q.eq === 'boolean' && (q.mining || q.eq)) {
      try {
        const bank = q.mining ? await this.renderer.kernelBank() : new ArrayBuffer(0);
        if (token !== this.serial) return;
        if (!this.sessionMatches() && !await this.verifyRotation()) throw new Error('interrupted');
        if (token !== this.serial) return;
        this.playLive(address, track, token, q, bank);
        // Only the separately authorized cache path may write or publish a file.
        // An EQ-on stream never opens the EQ-off cache.
        if (q.eq || !transfer.memberCache) return;
      } catch {
        if (token !== this.serial) return;
        if (!this.sessionMatches() && !await this.verifyRotation()) throw new Error('interrupted');
        if (token !== this.serial) return;
        this.playSource(address, token, q);
      }
    } else this.playSource(address, token, q);
    if (!this.renderer || q.eq || q.mining !== true) return;
    const originalCookie = this.cookie;
    const valid = (): boolean => token === this.serial && originalCookie === this.cookie && this.sessionMatches();
    this.prepareWet(address, track, q, transfer, token, valid).catch(() => {});
  }

  private playLive(address: string, track: QueueTrack, token: number, q: QueueRequest, bank: ArrayBuffer): void {
    const revision = ++this.outputRevision;
    const start = this.cursor.position;
    const current = (): boolean => this.serial === token && this.outputRevision === revision;
    let lastPublished = -Infinity;
    const finish = async (): Promise<number> => {
      if (!current() || !this.sessionMatches()) return -1;
      return this.finishHandoff();
    };
    this.player = new LiveMemberAudio(address, bank, q.mining === true, q.eq === true, q.volume, start, (event, value) => {
      if (!current() || this.checking) return;
      if (!this.sessionMatches()) { this.verifyRotation(); return; }
      if (event === 'position') {
        this.cursor.position = Number(value) * 1000;
        if (this.cursor.position >= lastPublished + 500 || this.cursor.position < lastPublished) {
          lastPublished = this.cursor.position;
          this.session.update(this.cursor.playing, this.cursor.position, track.durationMs ?? 0, this.cursor.route === 'pending');
        }
      } else if (event === 'output') {
        this.output(q.mining ? 'mining' : 'eq');
      } else if (event === 'playing') {
        this.cursor.playing = value === true;
        this.session.update(this.cursor.playing, this.cursor.position, track.durationMs ?? 0);
      } else if (event === 'ended') this.advance(true);
      else if (event === 'error') {
        this.cursor.position = this.player?.positionMs(this.cursor.position) ?? this.cursor.position;
        this.ordinaryOnly = true;
        this.playSource(address, token, q);
      }
    }, finish);
    if (this.cursor.playing) this.player.play();
  }

  private async prepareWet(address: string, track: QueueTrack, q: QueueRequest, transfer: OfflineTransfer,
    token: number, valid: () => boolean): Promise<void> {
    if (!this.renderer) return;
    const wet = await this.renderer.prepare(track.id, transfer, this.cookie, q.quality, q.mode, valid).catch(() => undefined);
    if (!wet) { if (token === this.serial) this.ordinaryOnly = true; return; }
    if (!valid() || !this.cursor.playing || q.volume <= 0) { fs.closeSync(wet.file); wet.cancel(); return; }
    this.cursor.position = this.player?.positionMs(this.cursor.position) ?? this.cursor.position;
    this.wet = wet;
    this.playSource(address, token, q, wet);
  }

  private async resumeOrdinary(q: QueueRequest, token: number): Promise<void> {
    if (token !== this.serial) return;
    this.ordinaryOnly = true;
    const revision = ++this.outputRevision;
    this.cursor.position = this.player?.positionMs(this.cursor.position) ?? this.cursor.position;
    this.wet?.cancel();
    this.wet = undefined;
    this.player?.release();
    this.player = undefined;
    if (!this.sessionMatches() && !await this.verifyRotation()) return;
    if (token !== this.serial || revision !== this.outputRevision) return;
    const fresh = new OfflineTransfer(OFFLINE_ORIGIN);
    this.transfer = fresh;
    try {
      const address = await fresh.resolveMemberPlayback(this.cursor.id, q.quality, q.mode);
      if (token !== this.serial || revision !== this.outputRevision) return;
      if (!this.sessionMatches() && !await this.verifyRotation()) return;
      if (token !== this.serial || revision !== this.outputRevision) return;
      this.playSource(address, token, q);
    } catch {
      if (token === this.serial && revision === this.outputRevision) this.take();
    }
  }

  private playSource(address: string, token: number, q: QueueRequest, wet?: PreparedWet): void {
    const revision = ++this.outputRevision;
    this.cursor.route = 'pending';
    this.player?.release();
    let confirmed = false;
    let started = false;
    const switchPosition = this.cursor.position;
    const events = new LocalEvents((event, value) => {
      if (token !== this.serial || revision !== this.outputRevision) return;
      if (this.checking) return;
      if (Date.now() - this.checkedSessionAt >= 1000) {
        this.checkedSessionAt = Date.now();
        if (!this.sessionMatches()) { this.verifyRotation(); return; }
      }
      if (event === 'position') {
        const position = Math.max(0, Number(value) * 1000);
        if (started && position > switchPosition + 50) this.output(wet ? 'mining' : 'dry');
        if (!wet && started && !confirmed && this.ordinaryOnly && q.volume > 0 && position > switchPosition + 50) {
          this.renderer?.ordinaryOutput(this.cursor.id);
          confirmed = true;
        }
        if (wet && started && !confirmed && this.cursor.playing && q.volume > 0 && position > Math.max(switchPosition + 50, 350)) {
          confirmed = true;
          const finalize = async (): Promise<void> => {
            if (wet.recheck && !await wet.recheck()) throw new Error('unsupported_source');
            if (token === this.serial && revision === this.outputRevision) wet.confirm();
          };
          finalize().catch(() => {
            if (token === this.serial && revision === this.outputRevision) {
              this.renderer?.ordinaryOutput(this.cursor.id);
              this.resumeOrdinary(q, token);
            }
          });
        }
        this.cursor.position = position;
      }
      if (event === 'error' && wet) {
        this.resumeOrdinary(q, token); return;
      }
      if (event === 'error') { this.cursor.playing = false; this.session.update(false, this.cursor.position, 0); }
      if (event === 'playing') { this.cursor.playing = value === true; started = value === true; }
      if (event === 'ended') this.advance(true);
    });
    const player = new NativeAudio(events, address, false, (playing, pos, duration, buffering) => {
      if (token === this.serial && revision === this.outputRevision) this.session.update(playing, pos, duration, buffering);
    }, () => {}, {}, wet?.file, this.pendingHandoff ? () => this.finishHandoff() : undefined);
    player.setVolume(q.volume);
    this.player = player;
    if (this.cursor.position > 0) this.player.seek(this.cursor.position / 1000);
    if (this.cursor.playing) this.player.play();
  }

  private advance(natural: boolean): void {
    const q = this.request;
    if (!q) return;
    let next = this.cursor.index + 1;
    if (natural && q.repeat === 'one') next = this.cursor.index;
    if (natural && next >= q.tracks.length && q.repeat === 'order') {
      this.cursor.playing = false;
      this.session.update(false, this.cursor.position, q.tracks[this.cursor.index].durationMs ?? 0);
      return;
    }
    if (q.repeat === 'shuffle' && q.tracks.length > 1) {
      if (this.history.length >= 2048) this.history.shift();
      this.history.push(this.cursor.index);
      next = this.cursor.index + 1 + Math.floor(Math.random() * (q.tracks.length - 1));
    }
    this.select(next % q.tracks.length, 0);
  }

  command(action: string, ms: number): void {
    const q = this.request;
    if (!q) return;
    if (!this.sessionMatches()) {
      this.verifyRotation().then((ok: boolean) => { if (ok && this.request === q) this.command(action, ms); });
      return;
    }
    // A transport command can arrive while the first URL or seek is pending.
    // Stop the outgoing page once. Its old verse cannot seek the new selection.
    if (this.pendingHandoff && ['nexttrack', 'previoustrack', 'seekto', 'pause'].includes(action)) {
      const token = this.serial;
      this.finishHandoff().then((position: number) => {
        if (action === 'pause' && this.serial === token && !this.cursor.playing && position >= 0) {
          this.command('seekto', position);
        }
      });
    }
    if (action === 'nexttrack') this.advance(false);
    if (action === 'previoustrack') this.select((q.repeat === 'shuffle' ? this.history.pop() : undefined) ??
      (this.cursor.index + q.tracks.length - 1) % q.tracks.length, 0);
    if (action === 'play') { this.cursor.playing = true; this.player?.play(); }
    if (action === 'pause') {
      this.cursor.playing = false;
      this.player?.pause();
      this.cursor.position = this.player?.positionMs(this.cursor.position) ?? this.cursor.position;
      this.session.update(false, this.cursor.position, q.tracks[this.cursor.index].durationMs ?? 0);
    }
    if (action === 'seekto' && Number.isFinite(ms)) {
      this.cursor.position = Math.max(0, ms);
      this.player?.seek(this.cursor.position / 1000);
    }
  }
}
