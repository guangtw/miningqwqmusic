import { common } from '@kit.AbilityKit';
import { fileIo as fs, fileUri, picker } from '@kit.CoreFileKit';
import { webview } from '@kit.ArkWeb';
import { NativeAudio } from './NativeAudio';
import { SystemSession } from './SystemSession';

import { LocalEvents, Notify } from './LocalEvents';

export class LocalLibrary {
  private context: common.UIAbilityContext;
  private directory: string;
  private names: string[] = [];
  private player?: NativeAudio;
  private session: SystemSession;
  private notify: Notify;
  private requestedVolume: number = 1;
  private saveAddress: (address: string) => void;
  private importing: boolean = false;
  private closed: boolean = false;

  constructor(context: common.UIAbilityContext, controller: webview.WebviewController, session: SystemSession, saveAddress: (address: string) => void) {
    this.saveAddress = saveAddress;
    this.context = context;
    this.directory = context.filesDir + '/library';
    this.session = session;
    this.notify = (event, value, selection) => {
      if (this.closed) return;
      const args = JSON.stringify(event) + ',' + JSON.stringify(value) +
        (selection === undefined ? '' : ',' + JSON.stringify(selection));
      controller.runJavaScript('window.libraryEvent?.(' + args + ')')
        .catch(() => console.warn('曲库页面已关闭'));
    };
  }

  async refresh(): Promise<void> {
    try {
      if (!fs.accessSync(this.directory)) await fs.mkdir(this.directory, true);
      this.names = (await fs.listFile(this.directory)).filter(name => !name.startsWith('.')).sort();
      this.notify('tracks', JSON.stringify(this.names));
    } catch {
      this.notify('message', '无法读取设备曲库');
    }
  }

  async importFiles(): Promise<void> {
    if (this.importing || this.closed) return;
    this.importing = true;
    try {
      const files = await new picker.AudioViewPicker(this.context).select({ maxSelectNumber: 50 });
      for (const uri of files) {
        if (this.closed) break;
        const name = new fileUri.FileUri(uri).name;
        if (!name || name.startsWith('.') || /[\\/]/.test(name)) continue;
        const path = this.directory + '/' + name;
        if (fs.accessSync(path)) continue;
        const input = await fs.open(uri, fs.OpenMode.READ_ONLY);
        const partial = this.directory + '/.import-' + Date.now();
        try {
          await fs.copyFile(input.fd, partial);
          await fs.rename(partial, path);
        } finally {
          await fs.close(input);
          if (fs.accessSync(partial)) await fs.unlink(partial);
        }
      }
    } catch (err) {
      this.notify('message', '未导入更多音乐');
    } finally {
      this.importing = false;
      await this.refresh();
    }
  }

  select(name: string, selection?: number): void {
    if (this.closed) return;
    const report: Notify = (event, value) => this.notify(event, value, selection);
    if (!this.names.includes(name)) { report('error', '找不到这首本地音乐'); return; }
    this.player?.release();
    this.session.selectLocal(this.directory + '/' + name, name);
    this.player = new NativeAudio(new LocalEvents(report), this.directory + '/' + name, false,
      (playing, position, duration, buffering) => this.session.update(playing, position, duration, buffering),
      () => this.session.update(false, 0, 0));
    this.player.setVolume(this.requestedVolume);
    this.play();
  }

  configure(address: string): void { this.saveAddress(address); }
  setVolume(volume: number): void {
    if (!Number.isFinite(volume)) return;
    this.requestedVolume = Math.max(0, Math.min(1, volume));
    this.player?.setVolume(this.requestedVolume);
  }
  private playRevision: number = 0;
  play(): void {
    const player = this.player;
    const revision = ++this.playRevision;
    const mobile = this.session.mobile;
    if (!mobile) { player?.play(); return; }
    mobile.prepare().then(() => {
      if (!this.closed && player === this.player && revision === this.playRevision) player?.play();
    });
  }
  pause(): void { this.playRevision++; this.player?.pause(); }
  seek(seconds: number): void {
    if (Number.isFinite(seconds) && seconds >= 0) this.player?.seek(seconds);
  }
  close(): void {
    this.closed = true;
    this.player?.release();
  }
}
