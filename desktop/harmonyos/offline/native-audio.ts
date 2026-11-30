import { deviceLibrary } from 'record-store/lib/deviceLibrary';
import { toast } from 'record-store/lib/toast';

// AVPlayer owns the audio. The shared player still owns queue order, transitions, fades and controls.
class DeviceAudio extends EventTarget {
  private source = '';
  private selected = '';
  private selection = 0;
  private position = 0;
  private positionAt = 0;
  private gain = 1;
  private silent = false;
  duration = NaN;
  paused = true;
  get src() { return this.source; }
  set src(value: string) {
    if (this.source === value) return;
    this.source = value;
    this.position = 0;
    this.paused = true;
    this.duration = NaN;
  }
  get volume() { return this.gain; }
  set volume(value: number) { this.gain = value; this.applyVolume(); }
  get muted() { return this.silent; }
  set muted(value: boolean) { this.silent = value; this.applyVolume(); }
  private applyVolume() { deviceLibrary()?.setVolume(this.silent ? 0 : this.gain); }
  get currentTime() {
    const elapsed = this.paused ? 0 : (performance.now() - this.positionAt) / 1000;
    return Math.min(this.duration || Infinity, this.position + elapsed);
  }
  set currentTime(value: number) {
    this.position = value;
    this.positionAt = performance.now();
    if (this.selected && this.selected === this.src) deviceLibrary().seek(value);
  }
  async play() {
    if (!this.src) return;
    if (this.selected !== this.src) {
      this.selected = this.src;
      const startAt = this.position;
      this.positionAt = performance.now();
      this.duration = NaN;
      deviceLibrary().select(this.src, ++this.selection);
      if (startAt > 0) deviceLibrary().seek(startAt);
    } else deviceLibrary().play();
  }
  pause() { if (this.selected) deviceLibrary().pause(); }
  getAttribute() { return this.src; }
  removeAttribute() { this.src = ''; }
  load() {
    this.selected = '';
    this.position = 0;
    this.paused = true;
    this.duration = NaN;
  }
  receive(event: string, value: string | boolean | number, selection?: number) {
    if (selection !== undefined && (selection !== this.selection || !this.selected)) return;
    if (event === 'error' && !this.selected) { toast(String(value)); return; }
    if (!this.selected || this.selected !== this.src) return;
    if (event === 'playing') {
      this.position = this.currentTime;
      this.positionAt = performance.now();
      this.paused = !value;
      this.dispatchEvent(new Event(value ? 'play' : 'pause'));
      if (value) this.dispatchEvent(new Event('playing'));
    } else if (event === 'position') {
      this.position = Number(value);
      this.positionAt = performance.now();
      this.dispatchEvent(new Event('timeupdate'));
    } else if (event === 'duration') {
      this.duration = Number(value);
      this.dispatchEvent(new Event('durationchange'));
    } else if (event === 'ended' || event === 'error') {
      this.paused = true;
      if (event === 'ended') this.position = this.duration || 0;
      if (event === 'error') this.selected = '';
      this.dispatchEvent(new Event(event));
    }
  }
}
export const audio = new DeviceAudio();
export const createAudio = () => audio;
