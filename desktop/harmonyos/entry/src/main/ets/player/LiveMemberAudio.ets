import nativePcm, { StreamResult } from 'libmining_pcm.so';
import { Notify } from './LocalEvents';

let nextStream: number = 0;

export interface QueueAudio {
  play(): void;
  pause(): void;
  release(): void;
  seek(seconds: number): void;
  positionMs(fallback: number): number;
}

// The demuxer, DSP and audio callback run outside ArkWeb. Pause/seek discard
// the old ring and reopen the authorized stream at its measured output head.
export class LiveMemberAudio implements QueueAudio {
  private id: number = 0;
  private timer: number = -1;
  private position: number;
  private active: boolean = false;
  private startOutput: boolean = false;
  private confirmedOutput: boolean = false;
  private released: boolean = false;
  private address: string;
  private bank: ArrayBuffer;
  private mining: boolean;
  private eq: boolean;
  private volume: number;
  private notify: Notify;
  private handoff?: () => Promise<number>;

  constructor(address: string, bank: ArrayBuffer, mining: boolean, eq: boolean, volume: number,
    position: number, notify: Notify, handoff?: () => Promise<number>) {
    this.address = address;
    this.bank = bank;
    this.mining = mining;
    this.eq = eq;
    this.volume = volume;
    this.position = position;
    this.notify = notify;
    this.handoff = handoff;
  }

  positionMs(fallback: number): number {
    const measured = this.id ? nativePcm.streamControl(this.id, 0) : -1;
    return measured >= 0 ? measured : this.position;
  }

  private stop(): void {
    clearInterval(this.timer);
    if (this.id) {
      this.position = this.positionMs(this.position);
      nativePcm.streamControl(this.id, 2);
    }
    this.id = 0;
    this.active = false;
    this.startOutput = false;
    this.confirmedOutput = false;
  }

  pause(): void { this.stop(); }
  release(): void { this.stop(); this.released = true; }
  seek(seconds: number): void {
    const play = this.active;
    this.stop();
    this.position = Math.max(0, Math.round(seconds * 1000));
    if (play) this.play();
  }

  private async tick(id: number): Promise<void> {
    if (this.id !== id) return;
    const measured = nativePcm.streamControl(id, 0);
    this.notify('check', true);
    if (measured < 0 || id !== this.id) return;
    if (!this.startOutput) {
      this.startOutput = true;
      const finish = this.handoff;
      this.handoff = undefined;
      let resume = measured;
      if (finish) {
        const position = await finish();
        if (id !== this.id) return;
        if (Number.isFinite(position) && position >= 0 && position < measured - 100) {
          this.seek(position / 1000);
          return;
        }
        if (Number.isFinite(position)) resume = Math.max(measured, position);
      }
      nativePcm.streamControl(id, 1, resume);
    }
    if (id !== this.id) return;
    this.position = measured;
    this.notify('position', measured / 1000);
    if (!this.confirmedOutput && nativePcm.streamControl(id, 3) >= 350) {
      this.confirmedOutput = true;
      this.notify('output', true);
    }
  }

  play(): void {
    if (this.active || this.released) return;
    this.active = true;
    const id = ++nextStream;
    this.id = id;
    const completed = nativePcm.stream(id, this.address, this.position, this.volume, this.bank, this.mining, this.eq);
    this.timer = setInterval(() => { this.tick(id).catch(() => {
      if (id === this.id) this.notify('error', 'handoff');
    }); }, 80);
    completed.then((result: StreamResult) => {
      if (id !== this.id) return;
      this.stop();
      this.position = result.position;
      this.notify('position', this.position / 1000);
      if (result.state === 'paused') this.notify('playing', false);
      else this.notify(result.state === 'ended' ? 'ended' : 'error', result.state);
    }).catch(() => { if (id === this.id) this.notify('error', 'decode'); });
  }
}
