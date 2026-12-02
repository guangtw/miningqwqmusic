import nativePcm from 'libmining_pcm.so';
import { common } from '@kit.AbilityKit';
import { util } from '@kit.ArkTS';
import { hash } from '@kit.CoreFileKit';
import { OfflineStore, PreparedWet } from '../offline/OfflineStore';
import { OfflineTransfer, OFFLINE_ORIGIN, networkAllowed } from '../offline/OfflineTransfer';
import { WetGrant } from '../offline/WetTrackCache';

export class MemberRender {
  private context: common.UIAbilityContext;
  private store: OfflineStore;
  private bank?: ArrayBuffer;
  private rendering: boolean = false;

  constructor(context: common.UIAbilityContext, store: OfflineStore) {
    this.context = context;
    this.store = store;
  }
  ordinaryOutput(track: string): void { this.store.ordinaryOutput(track); }
  cancel(): void { if (this.rendering) nativePcm.cancel(); }

  async kernelBank(): Promise<ArrayBuffer> {
    if (!this.bank) {
      const data = await this.context.resourceManager.getRawFileContent('mining_kernels.bin');
      this.bank = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
    }
    return this.bank;
  }

  async prepare(track: string, transfer: OfflineTransfer, account: string, quality: string, mode: string, valid: () => boolean): Promise<PreparedWet | undefined> {
    const src = transfer.memberCache;
    if (!src || !account || !valid()) return undefined;
    const digest = hash.createHash('sha256');
    const key = [account, track, src.level, src.md5, String(transfer.authorizationVersion), 'harmony-frozen-b-48k-eq-off-v1'].join('\n');
    const bytes = new util.TextEncoder().encodeInto(key);
    digest.update(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    const lease: WetGrant = { identity: digest.digest(), valid: valid };
    const prepared = await this.store.prepareWet(track, src, lease, async (input, size, output, limit): Promise<number> => {
      if (!valid() || !networkAllowed(true) || this.rendering) return 0;
      const bank = await this.kernelBank();
      if (!valid() || this.rendering) return 0;
      this.rendering = true;
      try { return await nativePcm.render(input, size, output, limit, bank); }
      finally { this.rendering = false; }
    }, async (write): Promise<void> => {
      if (!valid() || !networkAllowed(true)) throw new Error('interrupted');
      const approved = await transfer.resolve('cache', track, quality, src, mode);
      if (!valid()) throw new Error('interrupted');
      await transfer.run(approved, write, true);
    });
    if (prepared) prepared.recheck = async (): Promise<boolean> => {
      if (!valid()) return false;
      const fresh = new OfflineTransfer(OFFLINE_ORIGIN);
      try {
        await fresh.resolveMemberPlayback(track, quality, mode, true);
        return valid() && fresh.authorizationVersion === transfer.authorizationVersion &&
          fresh.memberCache?.level === src.level && fresh.memberCache?.md5 === src.md5 && fresh.memberCache?.bytes === src.bytes;
      } catch { return false; } finally { fresh.cancel(); }
    };
    return prepared;
  }
}
