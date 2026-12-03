import { PlaybackLog } from './PlaybackLog';
import type { BusinessError } from '@kit.BasicServicesKit';
import { deviceInfo } from '@kit.BasicServicesKit';
import type { QueueAudio } from './LiveMemberAudio';
import { webview } from '@kit.ArkWeb';
import { audio } from '@kit.AudioKit';
import { media } from '@kit.MediaKit';
import { fileIo as fs } from '@kit.CoreFileKit';

export type PlaybackUpdate = (playing: boolean, position: number, duration: number, buffering?: boolean) => void;

export class NativeAudio implements webview.NativeMediaPlayerBridge, QueueAudio {
  private player?: media.AVPlayer;
  private localFile?: fs.File;
  private released: boolean = false;
  private wantsPlay: boolean = false;
  private focusPaused: boolean = false;
  private nextSessionUpdate: number = 0;
  private lastPosition: number = 0;
  private pendingSeek: number = -1;
  private seekingMs: number = -1;
  private seekRevision: number = 0;
  private seekRetried: boolean = false;
  private handoffPosition?: () => Promise<number>;
  private primingSeek: boolean = false;
  private requestedVolume: number = 1;
  private muted: boolean;
  private speed: number = 1;
  private buffering: boolean = false;
  private handler: webview.NativeMediaPlayerHandler;
  private update: PlaybackUpdate;
  private onRelease: () => void;

  constructor(handler: webview.NativeMediaPlayerHandler, source: string, muted: boolean,
    update: PlaybackUpdate, onRelease: () => void, headers: Record<string, string> = {}, localFile?: fs.File,
    handoffPosition?: () => Promise<number>) {
    this.handoffPosition = handoffPosition;
    this.localFile = localFile;
    this.handler = handler;
    this.muted = muted;
    this.update = update;
    this.onRelease = onRelease;
    this.open(source, headers).catch(() => {
      if (!this.player) this.closeFile();
      this.fail();
    });
  }

  private fail(): void {
    if (this.released) return;
    this.update(false, this.pendingSeek >= 0 ? this.pendingSeek * 1000 : this.lastPosition, this.player?.duration ?? 0);
    this.handler.handleError(webview.MediaError.NETWORK_ERROR, '无法播放此音源');
  }

  private async open(source: string, headers: Record<string, string>): Promise<void> {
    const player = await media.createAVPlayer();
    if (this.released) {
      await player.release();
      return;
    }
    this.player = player;
    PlaybackLog.event(source.includes('/mining/') ? 'decoder-mining' : 'decoder-ordinary');
    player.on('error', (err: BusinessError) => {
      if (!this.released) PlaybackLog.event('decoder-error code=' + err.code, this.lastPosition);
      this.fail();
    });
    player.on('bufferingUpdate', (kind: media.BufferingInfoType) => {
      if (this.released) return;
      if (kind === media.BufferingInfoType.BUFFERING_START) this.buffering = true;
      else if (kind === media.BufferingInfoType.BUFFERING_END) this.buffering = false;
      else return;
      PlaybackLog.event(this.buffering ? 'buffer-start' : 'buffer-end', this.lastPosition);
      if (this.wantsPlay && player.state === 'playing')
        this.update(true, player.currentTime, player.duration, this.buffering);
    });
    player.on('timeUpdate', (ms: number) => {
      if (!this.released && this.seekingMs < 0 && this.pendingSeek < 0 && Number.isFinite(ms) && ms >= 0) {
        this.lastPosition = ms;
        this.handler.handleTimeUpdate(ms / 1000);
        if (this.wantsPlay && !this.focusPaused && player.state === 'playing' && Date.now() >= this.nextSessionUpdate) {
          this.nextSessionUpdate = Date.now() + 5000;
          PlaybackLog.progress(ms);
          this.update(true, ms, player.duration, this.buffering);
        }
      }
    });
    player.on('seekDone', (ms: number) => {
      if (this.released) return;
      const expected = this.seekingMs;
      this.seekingMs = -1;
      if (this.pendingSeek >= 0) { this.seek(this.pendingSeek); return; }
      if (expected >= 0 && (!Number.isFinite(ms) || Math.abs(ms - expected) > 500)) {
        // A decoder can acknowledge a cold seek with its old (often zero)
        // clock. Do not release playback or publish that clock as the cursor.
        if (this.seekRetried) {
          this.pendingSeek = expected / 1000;
          this.wantsPlay = false;
          this.fail();
          return;
        }
        this.seek(expected / 1000);
        this.seekRetried = true;
        return;
      }
      if (this.primingSeek) {
        this.primingSeek = false;
        this.startPrepared(ms).catch(() => this.fail());
        return;
      }
      this.lastPosition = ms;
      this.handler.handleTimeUpdate(ms / 1000);
      this.handler.handleSeekFinished();
      const starting = this.wantsPlay && (player.state === 'prepared' || player.state === 'paused');
      this.update(player.state === 'playing' || starting, ms, player.duration, this.buffering || starting);
      if (starting) this.play();
    });
    player.on('audioInterrupt', (event: audio.InterruptEvent) => {
      if (this.released) return;
      PlaybackLog.event('focus hint=' + event.hintType + ' force=' + event.forceType + ' type=' + event.eventType, this.lastPosition);
      if (event.hintType === audio.InterruptHint.INTERRUPT_HINT_STOP) this.pause();
      else if (event.hintType === audio.InterruptHint.INTERRUPT_HINT_PAUSE && this.wantsPlay) {
        this.focusPaused = true;
        if (player.state === 'playing') player.pause().catch(() => this.fail());
      } else if (event.hintType === audio.InterruptHint.INTERRUPT_HINT_RESUME && this.focusPaused) {
        this.focusPaused = false;
        if (this.wantsPlay) this.play();
      }
    });
    player.on('stateChange', async (state: media.AVPlayerState) => {
      if (this.released) return;
      PlaybackLog.event('state-' + state, this.lastPosition);
      if (state === 'initialized') {
        player.audioRendererInfo = { usage: audio.StreamUsage.STREAM_USAGE_MUSIC, rendererFlags: 0 };
        player.prepare().catch(() => this.fail());
      } else if (state === 'prepared') {
        this.handler.handleDurationChanged(player.duration / 1000);
        this.handler.handleNetworkStateChanged(webview.NetworkState.IDLE);
        this.handler.handleReadyStateChanged(webview.ReadyState.HAVE_ENOUGH_DATA);
        this.applyVolume();
        if (this.handoffPosition && this.pendingSeek > 0) {
          // First fetch the range around the current verse. ArkWeb keeps
          // outputting during the cold network seek.
          this.primingSeek = true;
          this.seek(this.pendingSeek);
        } else await this.startPrepared(-1);
      } else if (state === 'playing' || state === 'paused') {
        const playing = state === 'playing';
        this.handler.handleStatusChanged(playing ? webview.PlaybackStatus.PLAYING : webview.PlaybackStatus.PAUSED);
        this.update(playing, player.currentTime, player.duration, this.buffering);
        if (playing && (!this.wantsPlay || this.focusPaused)) player.pause().catch(() => this.fail());
        if (!playing && this.wantsPlay && !this.focusPaused) this.play();
      } else if (state === 'completed') {
        this.wantsPlay = false;
        this.update(false, player.duration, player.duration);
        this.handler.handleEnded();
      }
    });
    this.handler.handleNetworkStateChanged(webview.NetworkState.LOADING);
    if (this.localFile || source.startsWith('/')) {
      if (!this.localFile) this.localFile = fs.openSync(source, fs.OpenMode.READ_ONLY);
      player.fdSrc = { fd: this.localFile.fd };
    } else if (Object.keys(headers).length > 0 || source.includes('/mining/session-')) {
      const sourceWithHeaders = media.createMediaSourceWithUrl(source, headers);
      if (!sourceWithHeaders) {
        this.fail();
        return;
      }
      if (source.includes('/mining/session-') && deviceInfo.sdkApiVersion >= 18) {
        await player.setMediaSource(sourceWithHeaders, { preferredBufferDurationForPlaying: 3 });
      } else await player.setMediaSource(sourceWithHeaders);
    } else {
      player.url = source;
    }
  }

  private ready(): boolean {
    const state = this.player?.state;
    return state === 'prepared' || state === 'playing' || state === 'paused' || state === 'completed';
  }

  private async startPrepared(primedMs: number): Promise<void> {
    if (this.handoffPosition) {
      const revision = this.seekRevision;
      const position = await this.handoffPosition();
      if (this.released) return;
      this.handoffPosition = undefined;
      if (revision === this.seekRevision && Number.isFinite(position) && position >= 0 && Math.abs(position - primedMs) > 50)
        this.pendingSeek = position / 1000;
    }
    if (this.pendingSeek >= 0) this.seek(this.pendingSeek);
    if (this.speed !== 1) this.setPlaybackRate(this.speed);
    if (this.wantsPlay) this.play();
  }

  play(): void {
    this.wantsPlay = true;
    if (this.released || this.focusPaused || this.handoffPosition || this.pendingSeek >= 0 || this.seekingMs >= 0) return;
    if (this.ready() && this.player?.state !== 'playing') this.player?.play().catch(() => this.fail());
  }

  pause(): void {
    if (this.wantsPlay) PlaybackLog.event('pause-request', this.lastPosition);
    this.focusPaused = false;
    this.wantsPlay = false;
    if (this.player?.state === 'playing') this.player.pause().catch(() => this.fail());
  }

  seek(seconds: number): void {
    if (!Number.isFinite(seconds) || seconds < 0) return;
    this.seekRevision++;
    this.pendingSeek = seconds;
    if (!this.ready() || this.seekingMs >= 0) return;
    this.pendingSeek = -1;
    this.seekRetried = false;
    this.handler.handleSeeking();
    const ms = Math.round(seconds * 1000);
    const duration = this.player?.duration ?? 0;
    this.seekingMs = duration > 0 ? Math.min(duration, ms) : ms;
    this.player?.seek(this.seekingMs, media.SeekMode.SEEK_CLOSEST);
  }

  positionMs(fallback: number): number {
    if (this.pendingSeek >= 0) return this.pendingSeek * 1000;
    if (this.seekingMs >= 0) return this.seekingMs;
    const position = this.player?.currentTime;
    return this.ready() && position !== undefined && Number.isFinite(position) && position >= 0 ? position : fallback;
  }

  private applyVolume(): void {
    if (this.ready()) this.player?.setVolume(this.muted ? 0 : this.requestedVolume);
  }

  setVolume(volume: number): void {
    this.requestedVolume = volume;
    this.applyVolume();
    this.handler.handleVolumeChanged(volume);
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    this.applyVolume();
    this.handler.handleMutedChanged(muted);
  }

  setPlaybackRate(rate: number): void {
    let mode = media.PlaybackSpeed.SPEED_FORWARD_1_00_X;
    if (rate === 0.75) mode = media.PlaybackSpeed.SPEED_FORWARD_0_75_X;
    else if (rate === 1.25) mode = media.PlaybackSpeed.SPEED_FORWARD_1_25_X;
    else if (rate === 1.5) mode = media.PlaybackSpeed.SPEED_FORWARD_1_50_X;
    else if (rate === 1.75) mode = media.PlaybackSpeed.SPEED_FORWARD_1_75_X;
    else if (rate === 2) mode = media.PlaybackSpeed.SPEED_FORWARD_2_00_X;
    const actual = mode === media.PlaybackSpeed.SPEED_FORWARD_1_00_X ? 1 : rate;
    this.speed = actual;
    if (this.ready()) this.player?.setSpeed(mode);
    this.handler.handlePlaybackRateChanged(actual);
  }

  release(): void {
    if (this.released) return;
    this.released = true;
    PlaybackLog.event('decoder-release', this.lastPosition);
    if (this.player) {
      this.player.release().catch(() => console.warn('音频释放失败')).finally(() => this.closeFile());
    } else {
      this.closeFile();
    }
    this.onRelease();
  }

  private closeFile(): void {
    const file = this.localFile;
    this.localFile = undefined;
    if (file) fs.closeSync(file);
  }

  // The music player has no video surface.
  updateRect(x: number, y: number, width: number, height: number): void {}
  enterFullscreen(): void {}
  exitFullscreen(): void {}
}
