import { PlaybackLog } from './PlaybackLog';
import { MemberQueue, QueueTrack } from './MemberQueue';
import { BusinessError, deviceInfo } from '@kit.BasicServicesKit';
import type { NativeAudio } from './NativeAudio';
import { common, wantAgent, WantAgent } from '@kit.AbilityKit';
import { avSession } from '@kit.AVSessionKit';
import { backgroundTaskManager } from '@kit.BackgroundTasksKit';
import { webview } from '@kit.ArkWeb';
import { image } from '@kit.ImageKit';
import { media } from '@kit.MediaKit';
import { fileIo as fs } from '@kit.CoreFileKit';
import { http } from '@kit.NetworkKit';

interface TrackInfo {
  title: string;
  artist: string;
  album: string;
  cover: string;
  lyric: string;
}

interface CardLine { at: number; text: string; }

export class SystemSession {
  private session?: avSession.AVSession;
  private launch?: WantAgent;
  private background: boolean = false;
  private releaseTimer: number = -1;
  private preparingRequest: number = 0;
  private preparingTimer: number = -1;
  private work: Promise<void> = Promise.resolve();
  private context: common.UIAbilityContext;
  private controller?: webview.WebviewController;
  // Keep the active queue with its ability when ArkUI destroys the Web component.
  private static retained: Map<common.UIAbilityContext, SystemSession> = new Map();
  static forSurface(context: common.UIAbilityContext, controller: webview.WebviewController,
    trusted: boolean, packaged: boolean): SystemSession {
    const previous = SystemSession.retained.get(context);
    if (previous && trusted && !packaged && previous.member.active()) {
      previous.controller = controller;
      return previous;
    }
    SystemSession.releaseAbility(context);
    const next = new SystemSession(context, controller, packaged);
    if (trusted && !packaged) SystemSession.retained.set(context, next);
    return next;
  }
  static releaseAbility(context: common.UIAbilityContext): void {
    SystemSession.retained.get(context)?.close();
  }
  detach(controller: webview.WebviewController): void {
    if (controller !== this.controller) return;
    this.controller = undefined;
    this.activePlayer = undefined;
    this.nativePlayback = false;
    if (!this.member.active() || SystemSession.retained.get(this.context) !== this) this.close();
  }
  private track?: TrackInfo;
  private memberTrackId: string = '';
  private cover?: image.PixelMap;
  private duration: number = 0;
  private position: number = 0;
  private lyricSource: string = '';
  private lyricLines: CardLine[] = [];
  private published?: avSession.AVMetadata;
  private generation: number = 0;
  private closed: boolean = false;
  nativePlayback: boolean = false;
  activePlayer?: NativeAudio;
  ownsNativeAudio(): boolean { return this.member.active() || (this.nativePlayback && !!this.activePlayer); }
  private playbackRevision: number = 0;

  member: MemberQueue;
  memberTrack(track: QueueTrack): boolean {
    const previous = this.track;
    const same = (!this.memberTrackId || this.memberTrackId === track.id) && previous?.title === track.title && (!track.artist || previous.artist === track.artist)
      && (!track.album || previous.album === track.album);
    this.memberTrackId = track.id;
    this.applyMetadata({ title: track.title, artist: track.artist || (same ? previous?.artist : '') || '',
      album: track.album || (same ? previous?.album : '') || '',
      cover: track.cover || (same ? previous?.cover : '') || '', lyric: same ? previous?.lyric || '' : '' });
    return !this.track?.lyric;
  }
  memberLyrics(lrc: string): void {
    if (this.closed || !this.track || !this.member.active()) return;
    this.track.lyric = lrc;
    this.enqueue(() => this.publish());
  }
  private packaged: boolean;

  constructor(context: common.UIAbilityContext, controller: webview.WebviewController, packaged: boolean = false) {
    this.member = new MemberQueue(this);
    this.packaged = packaged;
    this.context = context;
    this.controller = controller;
  }

  private enqueue(job: () => Promise<void>): void {
    this.work = this.work.then(job).catch((error: BusinessError) => console.error('更新系统媒体会话失败', error.code));
  }

  private command(action: string, time: number = 0): void {
    if (action === 'pause') this.finishPreparation(this.preparingRequest);
    // System play, pause and seek must reach the output even while ArkWeb sleeps.
    PlaybackLog.event('system-' + action, this.position);
    if (this.member.active()) { this.member.command(action, time); return; }
    const player = this.activePlayer;
    if (player && this.nativePlayback) {
      if (action === 'play') { player.play(); return; }
      if (action === 'pause') { player.pause(); return; }
      if (action === 'seekto') { player.seek(time / 1000); return; }
    }
    this.controller?.runJavaScript(`window.echoMusicCommand?.('${action}', ${time / 1000})`)
      .catch(() => console.warn('网页暂时无法接收播控操作'));
  }

  private async connect(): Promise<avSession.AVSession> {
    if (this.session) return this.session;
    this.launch = await wantAgent.getWantAgent({
      wants: [{ bundleName: this.context.abilityInfo.bundleName, abilityName: this.context.abilityInfo.name }],
      actionType: wantAgent.OperationType.START_ABILITY,
      requestCode: 1,
      actionFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG]
    });
    const session = await avSession.createAVSession(this.context, 'Mining 唱片行', 'audio');
    try {
      session.on('play', () => this.command('play'));
      session.on('pause', () => this.command('pause'));
      session.on('playNext', () => this.command('nexttrack'));
      session.on('playPrevious', () => this.command('previoustrack'));
      session.on('seek', (time: number) => this.command('seekto', time));
      await session.setLaunchAbility(this.launch);
      await session.activate();
      this.session = session;
      return session;
    } catch (err) {
      await session.destroy();
      throw new Error('系统媒体会话初始化失败');
    }
  }

  reportOutput(request: number, route: string, level: string): void {
    if (!this.controller || !Number.isSafeInteger(request)) return;
    this.controller.runJavaScript('window.miningNativeOutput?.(' + request + ',' + JSON.stringify(route) + ',' + JSON.stringify(level) + ')')
      .catch(() => {});
  }

  async finishHandoff(revision: number): Promise<number> {
    if (!this.controller || !Number.isSafeInteger(revision) || revision <= 0) return -1;
    // ArkWeb may already be asleep. Native playback must be able to start independently.
    let timer = -1;
    try {
      const result = await Promise.race<string>([
        this.controller.runJavaScript('window.miningFinishHandoff?.(' + revision + ') ?? -1'),
        new Promise<string>((resolve) => { timer = setTimeout(() => resolve('-1'), 200); })
      ]);
      return Number(result);
    } catch { return -1; }
    finally { if (timer >= 0) clearTimeout(timer); }
  }

  private async stopBackground(): Promise<void> {
    if (!this.background) return;
    try { await backgroundTaskManager.stopBackgroundRunning(this.context); }
    finally { this.background = false; PlaybackLog.event('task-stop', this.position); }
  }

  private currentLyric(lrc: string): string {
    if (lrc !== this.lyricSource) {
      this.lyricSource = lrc;
      const lines: CardLine[] = [];
      const offset = Number(/^\s*\[offset:([+-]?\d+)\]\s*$/im.exec(lrc)?.[1] ?? 0);
      for (const row of lrc.split(/\r?\n/)) {
        const matched = /^((?:\[\d+:\d{2}(?:\.\d{1,3})?\])+)(.+)$/.exec(row.trim());
        if (!matched) continue;
        const text = matched[2].trim();
        if (!text) continue;
        const stamps = /\[(\d+):(\d{2})(?:\.(\d{1,3}))?\]/g;
        let stamp = stamps.exec(matched[1]);
        while (stamp) {
          const at = (Number(stamp[1]) * 60 + Number(stamp[2])) * 1000 + Number((stamp[3] ?? '').padEnd(3, '0')) - offset;
          lines.push({ at: Math.max(0, at), text });
          stamp = stamps.exec(matched[1]);
        }
      }
      lines.sort((a: CardLine, b: CardLine) => a.at - b.at);
      this.lyricLines = lines.length > 1 && lines[lines.length - 1].at === 0 ? [] : lines;
    }
    let lo = 0;
    let hi = this.lyricLines.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.lyricLines[mid].at <= this.position) lo = mid + 1;
      else hi = mid;
    }
    return lo > 0 ? this.lyricLines[lo - 1].text : '';
  }

  private async publish(): Promise<void> {
    const t = this.track;
    if (!t || !this.session || this.closed) return;
    const data: avSession.AVMetadata = {
      assetId: JSON.stringify([t.title, t.artist, t.album]), title: t.title, artist: t.artist,
      album: t.album, duration: this.duration, lyric: t.lyric
    };
    if (deviceInfo.sdkApiVersion >= 17) data.singleLyricText = this.currentLyric(t.lyric);
    if (this.cover) data.mediaImage = this.cover;
    const last = this.published;
    if (last && last.assetId === data.assetId && last.duration === data.duration && last.lyric === data.lyric &&
      last.singleLyricText === data.singleLyricText && last.mediaImage === data.mediaImage) return;
    await this.session.setAVMetadata(data);
    this.published = data;
  }

  private replaceCover(next?: image.PixelMap): void {
    const previous = this.cover;
    this.cover = next;
    if (previous) this.enqueue(async () => { await previous.release(); });
  }

  metadataChanged(json: string): void {
    if (this.closed || this.member.active() || typeof json !== 'string' || json.length > 32000) return;
    let next: TrackInfo;
    try { next = JSON.parse(json) as TrackInfo; } catch { return; }
    if (!next || typeof next.title !== 'string' || !next.title || typeof next.cover !== 'string' ||
      typeof next.artist !== 'string' || typeof next.album !== 'string' || typeof next.lyric !== 'string') return;
    this.memberTrackId = '';
    this.applyMetadata(next);
  }

  private applyMetadata(next: TrackInfo): void {
    if (this.packaged) next.cover = '';
    const old = this.track;
    const changed = !old || next.title !== old.title || next.album !== old.album ||
      next.artist !== old.artist || next.cover !== old.cover;
    if (!changed && next.lyric === old?.lyric) return;
    this.track = next;
    if (changed) {
      const generation = ++this.generation;
      this.replaceCover();
      if (next.cover.startsWith('https://')) this.loadCover(next.cover, generation).catch(() => console.warn('封面不可用'));
    }
    this.enqueue(() => this.publish());
  }

  private async loadCover(address: string, generation: number): Promise<void> {
    const request = http.createHttp();
    try {
      const response = await request.request(address, { expectDataType: http.HttpDataType.ARRAY_BUFFER,
        maxLimit: 6 * 1024 * 1024, connectTimeout: 5000, readTimeout: 7000 });
      if (response.responseCode !== 200 || generation !== this.generation) return;
      const source = image.createImageSource(response.result as ArrayBuffer);
      try {
        const cover = await source.createPixelMap({ desiredSize: { width: 384, height: 384 } });
        if (generation !== this.generation) { await cover.release(); return; }
        this.replaceCover(cover);
        this.enqueue(() => this.publish());
      } finally { await source.release(); }
    } finally { request.destroy(); }
  }

  selectLocal(path: string, filename: string): void {
    this.memberTrackId = '';
    const generation = ++this.generation;
    this.replaceCover();
    this.track = { title: filename.replace(/\.[^.]+$/, ''), artist: '', album: '', cover: '', lyric: '' };
    this.enqueue(() => this.publish());
    this.readLocal(path, generation).catch(() => console.warn('本地音频标签不可用'));
  }

  private async readLocal(path: string, generation: number): Promise<void> {
    const reader = await media.createAVMetadataExtractor();
    try {
      const file = fs.openSync(path, fs.OpenMode.READ_ONLY);
      try {
        reader.fdSrc = { fd: file.fd };
        const tags = await reader.fetchMetadata();
        if (generation !== this.generation || !this.track) return;
        this.track.title = tags.title || this.track.title;
        this.track.artist = tags.artist || tags.albumArtist || '';
        this.track.album = tags.album || '';
        const customs = tags.customInfo;
        const lyrics = customs?.['LYRICS'] || customs?.['lyrics'] || customs?.['USLT'] || '';
        if (/\[\d+:\d+/.test(lyrics)) this.track.lyric = lyrics.slice(0, 10000);
        this.enqueue(() => this.publish());
        const cover = await reader.fetchAlbumCover();
        if (generation !== this.generation) { await cover.release(); return; }
        this.replaceCover(cover);
        this.enqueue(() => this.publish());
      } finally { fs.closeSync(file); }
    } finally { await reader.release(); }
  }

  webPlayback(playing: boolean, position: number, duration: number): void {
    if (this.member.active() || this.nativePlayback || typeof playing !== 'boolean' || !Number.isFinite(position) || !Number.isFinite(duration)) return;
    this.update(playing, position, duration);
  }

  // The old decoder ends before ArkWeb obtains the next song's playback URL.
  // Retain the existing task while that request is outstanding, including decoder startup.
  beginPreparation(request: number): void {
    if (!this.background || this.closed || this.packaged || this.member.active() ||
      !Number.isSafeInteger(request) || request <= 0) return;
    this.clearPreparation();
    this.preparingRequest = request;
    this.preparingTimer = setTimeout(() => this.finishPreparation(request), 60000);
    this.update(true, this.position, this.duration, true);
  }

  private clearPreparation(): void {
    if (this.preparingTimer >= 0) clearTimeout(this.preparingTimer);
    this.preparingTimer = -1;
    this.preparingRequest = 0;
  }

  finishPreparation(request: number): void {
    if (!request || this.preparingRequest !== request) return;
    this.clearPreparation();
    this.update(false, this.position, this.duration);
  }

  update(playing: boolean, position: number, duration: number, buffering: boolean = false): void {
    if (this.closed) return;
    if (this.preparingRequest) {
      if (!playing) return;
      if (!buffering) this.clearPreparation();
    }
    const revision = ++this.playbackRevision;
    const measuredAt = Date.now();
    this.position = Math.max(0, Math.round(position));
    // A decoder handoff emits pause before the successor announces buffering. Keep the
    // existing audio task across that transition, including the first seek on the new player.
    if (this.releaseTimer >= 0) clearTimeout(this.releaseTimer);
    this.releaseTimer = -1;
    if (!playing) {
      this.releaseTimer = setTimeout(() => {
        this.releaseTimer = -1;
        this.enqueue(async () => {
          if (!this.closed && revision === this.playbackRevision) await this.stopBackground();
        });
      }, 1000);
    }
    this.enqueue(async () => {
      if (revision !== this.playbackRevision || this.closed) return;
      if (!playing && !this.session) return;
      const session = await this.connect();
      if (revision !== this.playbackRevision || this.closed) return;
      await session.setAVPlaybackState({
        state: !playing ? avSession.PlaybackState.PLAYBACK_STATE_PAUSE :
          (buffering ? avSession.PlaybackState.PLAYBACK_STATE_BUFFERING : avSession.PlaybackState.PLAYBACK_STATE_PLAY),
        speed: 1, position: { elapsedTime: Math.max(0, Math.round(position)), updateTime: measuredAt }
      }).catch((err: BusinessError) => console.warn('更新媒体播放状态失败', err.code));
      if (playing && !buffering && this.background && (this.nativePlayback || this.member.active()) && backgroundTaskManager.getAllContinuousTasks) {
        // The OS can remove the old decoder's task during a silent seek.
        try {
          const tasks = await backgroundTaskManager.getAllContinuousTasks(this.context);
          this.background = tasks.some(task => !task.isFromWebView && task.abilityName === this.context.abilityInfo.name &&
            task.backgroundModes.includes('audioPlayback'));
          if (!this.background) PlaybackLog.event('task-missing', this.position);
        } catch { /* Older releases can still use the tracked task. */ }
      }
      if (revision !== this.playbackRevision || this.closed) return;
      if (playing && !this.background && this.launch) {
        try {
          await backgroundTaskManager.startBackgroundRunning(this.context,
            backgroundTaskManager.BackgroundMode.AUDIO_PLAYBACK, this.launch);
          this.background = true;
          PlaybackLog.event('task-start', this.position);
        } catch (err) {
          PlaybackLog.event('task-error code=' + (err as BusinessError).code, this.position);
          console.warn('系统未授予本次后台播放任务', (err as BusinessError).code);
        }
      }
      if (revision !== this.playbackRevision || this.closed) return;
      this.duration = Math.max(0, duration);
      await this.publish().catch(() => console.warn('更新媒体卡片失败'));
    });
  }

  close(): void {
    if (this.closed) return;
    this.clearPreparation();
    if (SystemSession.retained.get(this.context) === this) SystemSession.retained.delete(this.context);
    this.controller = undefined;
    this.member.take();
    this.closed = true;
    if (this.releaseTimer >= 0) clearTimeout(this.releaseTimer);
    this.generation++;
    this.replaceCover();
    this.enqueue(async () => {
      try {
        await this.stopBackground();
      } finally {
        await this.session?.destroy();
        this.session = undefined;
      }
    });
  }
}
