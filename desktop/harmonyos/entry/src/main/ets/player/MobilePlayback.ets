import { audio } from '@kit.AudioKit';
import { common } from '@kit.AbilityKit';
import { preferences } from '@kit.ArkData';
import { avSession } from '@kit.AVSessionKit';
import { webview } from '@kit.ArkWeb';
import { supportsDesktopLyrics, enableLyrics, showLyrics, lockLyrics, lyricsLocked } from './desktopLyric';

interface Options { mix: boolean; lyrics: boolean; supported: boolean; locked: boolean; error: string }

export class MobilePlayback {
  private store: preferences.Preferences;
  private controller: webview.WebviewController;
  private session?: avSession.AVSession;
  private enabled: boolean = false;
  private hidden: boolean = false;
  private closed: boolean = false;
  private work: Promise<void> = Promise.resolve();
  private support: Promise<boolean>;
  private mixActive: boolean = false;
  private playing: boolean = false;
  private static audioWork: Promise<void> = Promise.resolve();
  private static audioOwner?: MobilePlayback;
  private static current?: MobilePlayback;

  constructor(context: common.UIAbilityContext, controller: webview.WebviewController) {
    this.controller = controller;
    this.store = preferences.getPreferencesSync(context, { name: 'mobile-playback' });
    this.support = supportsDesktopLyrics().catch(() => false);
    MobilePlayback.current = this;
  }

  static background(hidden: boolean): void {
    const owner = MobilePlayback.current;
    if (owner) {
      owner.hidden = hidden;
      owner.enqueue(async () => { if (owner.enabled && owner.session) await showLyrics(owner.session, hidden); });
    }
  }

  private enqueue(task: () => Promise<void>): void {
    this.work = this.work.then(async () => { if (!this.closed) await task(); })
      .catch(() => this.report('系统未能更新播放设置，请稍后重试。'));
  }
  private get(key: string): boolean { return this.store.getSync(key, false) === true; }
  private async report(error: string = ''): Promise<void> {
    const supported: boolean = await this.support;
    if (this.closed) return;
    const state: Options = { mix: this.get('mix'), supported, lyrics: supported && this.get('lyrics'),
      locked: this.get('locked'), error };
    this.controller.runJavaScript("window.dispatchEvent(new CustomEvent('mining-mobile-options',{detail:" +
      JSON.stringify(state) + "}))").catch(() => {});
  }

  option(action: string, value: boolean): void {
    this.enqueue(async () => {
      if (action === 'read') {
        if (this.session && this.enabled) this.store.putSync('locked', await lyricsLocked(this.session));
      } else if (action === 'mix') {
        await this.applyAudio(value && this.playing);
        this.store.putSync('mix', value);
      } else if ((action === 'lyrics' || action === 'locked') && await this.support) {
        if (this.session) {
          if (action === 'locked' && this.enabled) await lockLyrics(this.session, value);
          if (action === 'lyrics') await this.applyLyrics(value);
        }
        this.store.putSync(action, value);
      }
      if (action !== 'read') await this.store.flush();
      await this.report();
    });
  }

  private async applyLyrics(value: boolean): Promise<void> {
    if (!this.session) return;
    await enableLyrics(this.session, value);
    this.enabled = value;
    if (value) {
      await lockLyrics(this.session, this.get('locked'));
      await showLyrics(this.session, this.hidden);
    }
  }
  attach(session: avSession.AVSession): void {
    if (this.session === session) return;
    this.session = session;
    this.enqueue(async () => { if (this.get('lyrics') && await this.support) await this.applyLyrics(true); });
  }

  private applyAudio(active: boolean): Promise<void> {
    const task = MobilePlayback.audioWork.then(async () => {
      const manager = audio.getAudioManager().getSessionManager();
      if (active && !this.closed) {
        if (MobilePlayback.audioOwner !== this || !manager.isAudioSessionActivated()) {
          await manager.activateAudioSession({ concurrencyMode: audio.AudioConcurrencyMode.CONCURRENCY_MIX_WITH_OTHERS });
        }
        MobilePlayback.audioOwner = this;
        this.mixActive = true;
      } else if (MobilePlayback.audioOwner === this) {
        if (manager.isAudioSessionActivated()) await manager.deactivateAudioSession();
        MobilePlayback.audioOwner = undefined;
        this.mixActive = false;
      }
    });
    MobilePlayback.audioWork = task.catch(() => {});
    return task;
  }
  playback(playing: boolean): void { this.playing = playing; }
  async prepare(): Promise<void> {
    if (!this.closed && this.get('mix')) await this.applyAudio(true).catch(() => this.report('系统未能开启同时播放。'));
  }
  idle(): void { if (this.mixActive) this.applyAudio(false).catch(() => {}); }
  close(): void {
    this.closed = true;
    if (MobilePlayback.current === this) MobilePlayback.current = undefined;
    this.applyAudio(false).catch(() => {});
  }
}
