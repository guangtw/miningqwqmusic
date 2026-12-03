import type { preferences } from '@kit.ArkData';

// Only fixed event labels, OS codes and the playback clock enter this local ring.
export class PlaybackLog {
  private static lines: string[] = [];
  private static store?: preferences.Preferences;
  private static pending: boolean = false;
  private static dirty: boolean = false;
  private static hidden: boolean = false;
  private static nextSample: number = 0;
  static visibility(hidden: boolean): void {
    PlaybackLog.hidden = hidden;
    PlaybackLog.nextSample = 0;
    PlaybackLog.event(hidden ? 'background' : 'foreground');
  }
  static progress(ms: number): void {
    const now = Date.now();
    if (!PlaybackLog.hidden || now < PlaybackLog.nextSample) return;
    PlaybackLog.nextSample = now + 30000;
    PlaybackLog.event('decoder-progress', ms);
  }

  static attach(store: preferences.Preferences): void {
    if (PlaybackLog.store) return;
    const previous = store.getSync('playbackEvents', '') as string;
    PlaybackLog.lines = previous.split('\n').filter((s: string) => s.length > 0).concat(PlaybackLog.lines).slice(-120);
    PlaybackLog.store = store;
    PlaybackLog.event('ability-start');
  }

  static event(name: string, ms: number = -1): void {
    const row = new Date().toISOString() + ' ' + name + (ms >= 0 ? ' at=' + Math.round(ms) + 'ms' : '');
    PlaybackLog.lines.push(row);
    if (PlaybackLog.lines.length > 120) PlaybackLog.lines.shift();
    PlaybackLog.dirty = true;
    PlaybackLog.flush();
  }

  private static async flush(): Promise<void> {
    const store = PlaybackLog.store;
    if (PlaybackLog.pending || !store) return;
    PlaybackLog.pending = true;
    try {
      while (PlaybackLog.dirty) {
        PlaybackLog.dirty = false;
        await store.put('playbackEvents', PlaybackLog.lines.join('\n'));
        await store.flush();
      }
    } catch { /* The current process still has its history. */ }
    finally { PlaybackLog.pending = false; }
  }

  static report(): string {
    return 'Mining HarmonyOS playback / UTC\n' + PlaybackLog.lines.join('\n');
  }
}
