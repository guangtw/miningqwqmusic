import { webview } from '@kit.ArkWeb';
import { OfflineTransfer, OFFLINE_ORIGIN, validOfflineQuality } from '../offline/OfflineTransfer';
import { LocalEvents } from './LocalEvents';
import { NativeAudio } from './NativeAudio';
import type { SystemSession } from './SystemSession';

export interface QueueTrack { id: string; title: string; }
export interface QueueRequest {
  tracks: QueueTrack[];
  index: number;
  position: number;
  quality: string;
  mode: string;
  volume: number;
  repeat: string;
}
export class QueuePosition {
  id: string = '';
  index: number = -1;
  position: number = 0;
  playing: boolean = false;
}

function memberCookie(): string {
  const cookies = webview.WebCookieManager.fetchCookieSync(OFFLINE_ORIGIN + '/api/music/track/1/play-url');
  return cookies.split(';').map((item: string) => item.trim()).find((item: string) => item.startsWith('mqm_refresh_token=')) ?? '';
}

// This transport owns the decoder, cursor and resolution generation while the page is asleep.
export class MemberQueue {
  private session: SystemSession;
  private request?: QueueRequest;
  private transfer?: OfflineTransfer;
  private player?: NativeAudio;
  private serial: number = 0;
  private cookie: string = '';
  private checkedSessionAt: number = 0;
  private cursor: QueuePosition = new QueuePosition();

  constructor(session: SystemSession) { this.session = session; }
  active(): boolean { return this.request !== undefined; }

  async start(input: QueueRequest): Promise<void> {
    if (!input || !Array.isArray(input.tracks) || !input.tracks.length || input.tracks.length > 200 ||
      !Number.isInteger(input.index) || input.index < 0 || input.index >= input.tracks.length ||
      input.tracks.some((t: QueueTrack) => !t || !/^[1-9][0-9]{0,19}$/.test(t.id) ||
        typeof t.title !== 'string' || t.title.length > 256) || !validOfflineQuality(input.quality) ||
      !['auto', 'force_on', 'force_off'].includes(input.mode) || !['order', 'one', 'loop'].includes(input.repeat) ||
      !Number.isFinite(input.position) || input.position < 0 || !Number.isFinite(input.volume) ||
      input.volume < 0 || input.volume > 1) throw new Error('invalid_request');
    const cookie = memberCookie();
    if (!cookie) throw new Error('unsupported_source');
    this.take();
    this.cookie = cookie;
    this.request = input;
    await this.select(input.index, input.position, true);
  }

  private clearPlayer(): void {
    ++this.serial;
    this.transfer?.cancel();
    this.transfer = undefined;
    this.player?.release();
    this.player = undefined;
  }

  take(): QueuePosition {
    const result = this.active() && this.sessionMatches() ? this.cursor : new QueuePosition();
    if (this.active()) this.session.update(false, result.position, 0);
    this.clearPlayer();
    this.request = undefined;
    this.cookie = '';
    this.cursor = new QueuePosition();
    return result;
  }

  private sessionMatches(): boolean {
    try { return this.cookie !== '' && memberCookie() === this.cookie; }
    catch { return false; }
  }

  private async select(index: number, position: number, initial: boolean = false): Promise<void> {
    const q = this.request;
    if (!q) return;
    this.clearPlayer();
    const token = this.serial;
    const track = q.tracks[index];
    this.cursor.index = index;
    this.cursor.id = track.id;
    this.cursor.position = position;
    this.cursor.playing = true;
    const transfer = new OfflineTransfer(OFFLINE_ORIGIN);
    this.transfer = transfer;
    this.session.update(true, position, 0, true);
    this.session.memberTitle(track.title);
    try { await this.open(transfer, q, track, token); } catch {
      if (token !== this.serial) return;
      this.cursor.playing = false;
      this.session.update(false, this.cursor.position, 0);
      if (initial) { this.take(); throw new Error('unsupported_source'); }
    }
  }

  private async open(transfer: OfflineTransfer, q: QueueRequest, track: QueueTrack, token: number): Promise<void> {
    if (memberCookie() !== this.cookie) throw new Error('interrupted');
    const address = await transfer.resolveMemberPlayback(track.id, q.quality, q.mode);
    if (token !== this.serial) return;
    if (memberCookie() !== this.cookie) throw new Error('interrupted');
    const events = new LocalEvents((event, value) => {
      if (token !== this.serial) return;
      if (Date.now() - this.checkedSessionAt >= 1000) {
        this.checkedSessionAt = Date.now();
        if (!this.sessionMatches()) { this.take(); return; }
      }
      if (event === 'position') this.cursor.position = Math.max(0, Number(value) * 1000);
      if (event === 'error') { this.cursor.playing = false; this.session.update(false, this.cursor.position, 0); }
      if (event === 'playing') this.cursor.playing = value === true;
      if (event === 'ended') this.advance(true);
    });
    this.player = new NativeAudio(events, address, false, (playing, pos, duration, buffering) => {
      if (token === this.serial) this.session.update(playing, pos, duration, buffering);
    }, () => {});
    this.player.setVolume(q.volume);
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
      return;
    }
    this.select(next % q.tracks.length, 0);
  }

  command(action: string, ms: number): void {
    const q = this.request;
    if (!q) return;
    if (!this.sessionMatches()) { this.take(); return; }
    if (action === 'nexttrack') this.advance(false);
    if (action === 'previoustrack') this.select((this.cursor.index + q.tracks.length - 1) % q.tracks.length, 0);
    if (action === 'play') { this.cursor.playing = true; this.player?.play(); }
    if (action === 'pause') { this.cursor.playing = false; this.player?.pause(); }
    if (action === 'seekto' && Number.isFinite(ms)) {
      this.cursor.position = Math.max(0, ms);
      this.player?.seek(this.cursor.position / 1000);
    }
  }
}
