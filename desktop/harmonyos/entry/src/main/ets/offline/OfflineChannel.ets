import { MemberQueue, QueueRequest } from '../player/MemberQueue';
import { util } from '@kit.ArkTS';
import { webview } from '@kit.ArkWeb';
import { OfflineMedia } from './OfflineMedia';
import { OfflineAck, OfflinePayload, OfflineService, publicError } from './OfflineService';
import { OFFLINE_ORIGIN } from './OfflineTransfer';

export const SAVED_ORIGIN: string = 'https://offline.invalid';
export const SAVED_PAGE: string = SAVED_ORIGIN + '/saved.html';

interface Envelope {
  seq: number;
  command: string;
  payload: OfflinePayload;
}

interface Reply {
  seq: number;
  data?: Object;
  error?: string;
}

// Executed only in the current main document. No callable download proxy is registered
// in ArkWeb's frame-global JavaScript proxy namespace. The native port targets one exact origin.
function receiver(label: string, origin: string, cold: boolean): string {
  return `(() => {
    if (self !== top || location.origin !== ${JSON.stringify(origin)}) return;
    const label = ${JSON.stringify(label)};
    const accept = event => {
      if (event.data !== label || event.ports.length !== 1) return;
      window.removeEventListener('message', accept);
      const port = event.ports[0];
      const pending = new Map();
      let sequence = 0;
      port.onmessage = event => {
        let result;
        try { result = JSON.parse(event.data); } catch { return; }
        const task = pending.get(result.seq);
        if (!task) return;
        pending.delete(result.seq);
        clearTimeout(task.timer);
        if (result.error) task.reject(new Error(result.error)); else task.resolve(result.data);
      };
      const request = (command, payload = {}) => new Promise((resolve, reject) => {
        if (pending.size >= 32) return reject(new Error('queue_full'));
        const seq = ++sequence;
        const text = JSON.stringify({seq, command, payload});
        if (text.length > (command === 'member-start' ? 8388608 : 24576)) return reject(new Error('invalid_request'));
        const timer = setTimeout(() => { pending.delete(seq); reject(new Error('timeout')); }, 60000);
        pending.set(seq, {resolve, reject, timer});
        port.postMessage(text);
      });
      request('capabilities').then(caps => {
        if (caps?.version !== 1) return;
        Object.defineProperty(window, 'MiningOffline', {configurable: true, value: Object.freeze({version: 1, request})});
        if (!${cold}) Object.defineProperty(window, 'MiningMemberQueue', {configurable: true, value: Object.freeze({
          version: 1, maxTracks: 2048, shuffle: true, soundOptions: true, wetCache: true, trackMetadata: true, preparedHandoff: true,
          start: data => request('member-start', data), take: () => request('member-take'),
          stop: () => request('member-stop')
        })});
        if (${cold}) Object.defineProperty(window, 'harmonyOfflineSite', {configurable: true,
          value: Object.freeze({reconnect: () => request('return-to-site')})});
        window.dispatchEvent(new Event('mining-offline-ready'));
      }).catch(() => {});
    };
    window.addEventListener('message', accept);
  })()`;
}

export class OfflineChannel {
  private member: MemberQueue;
  private port?: webview.WebMessagePort;
  private generation: number = 0;
  private controller: webview.WebviewController;
  private media: OfflineMedia;
  private service: OfflineService;
  private cold: boolean;
  private reconnect: () => void;

  constructor(controller: webview.WebviewController, service: OfflineService, media: OfflineMedia,
    cold: boolean, reconnect: () => void, member: MemberQueue) {
    this.member = member;
    this.controller = controller;
    this.service = service;
    this.media = media;
    this.cold = cold;
    this.reconnect = reconnect;
  }

  private trusted(): boolean {
    const actual = this.controller.getUrl().split('#')[0];
    return this.cold ? actual === SAVED_PAGE : actual === OFFLINE_ORIGIN || actual.startsWith(OFFLINE_ORIGIN + '/');
  }

  async connect(): Promise<void> {
    if (this.port || !this.trusted()) return;
    const revision = ++this.generation;
    const origin = this.cold ? SAVED_ORIGIN : OFFLINE_ORIGIN;
    const label = 'mining-offline-' + util.generateRandomUUID();
    await this.controller.runJavaScript(receiver(label, origin, this.cold));
    if (revision !== this.generation || !this.trusted()) return;
    const ports = this.controller.createWebMessagePorts();
    const native = ports[0];
    this.port = native;
    let active = 0;
    native.onMessageEvent(async (raw: webview.WebMessage): Promise<void> => {
      if (this.port !== native || revision !== this.generation || !this.trusted() ||
        typeof raw !== 'string' || raw.length > 8388608 || active >= 32) return;
      let message: Envelope;
      try { message = JSON.parse(raw) as Envelope; } catch { return; }
      if (!message || !Number.isSafeInteger(message.seq) || message.seq <= 0 || typeof message.command !== 'string' ||
        (raw.length > 24576 && (this.cold || message.command !== 'member-start'))) return;
      const reply: Reply = { seq: message.seq };
      let returnToSite = false;
      active++;
      try {
        if (!this.cold && message.command === 'member-start') {
          await this.member.start(message.payload as QueueRequest);
          reply.data = new OfflineAck();
        } else if (!this.cold && message.command === 'member-take') {
          reply.data = await this.member.takeForPage();
        } else if (!this.cold && message.command === 'member-stop') {
          this.member.take();
          reply.data = new OfflineAck();
        } else if (this.cold && message.command === 'return-to-site') {
          returnToSite = true;
          reply.data = new OfflineAck();
        } else {
          reply.data = await this.service.dispatch(message.command, message.payload, this.cold, this.media);
        }
      } catch (error) {
        reply.error = publicError(error as Error);
      } finally {
        active--;
      }
      if (this.port !== native || revision !== this.generation) return;
      try { native.postMessageEvent(JSON.stringify(reply)); } catch { return; }
      if (returnToSite) this.reconnect();
    });
    try { this.controller.postMessage(label, [ports[1]], origin); }
    catch {
      ports[1].close();
      this.reset();
    }
  }

  reset(): void {
    this.generation++;
    const old = this.port;
    this.port = undefined;
    if (old) {
      try { old.close(); } catch {}
    }
    this.media.reset();
  }
}
