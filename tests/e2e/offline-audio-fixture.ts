import { createHash, randomUUID } from 'node:crypto';
import { expect, type Page, type Route } from '@playwright/test';
import type { OfflineEntry } from '../../src/frontend/lib/offlineAudio';
import { stubPlayback, wav } from './playback-fixture';

export type Shell = 'android' | 'harmonyos' | 'windows';
const mediaPath: Record<Shell, string> = {
  android: '/__android/audio/', harmonyos: '/__mining_offline_media/', windows: '/__mining_offline__/media/',
};
const bytes = wav();
export const source = {
  url: 'https://m7.music.126.net/fixture.wav', mime: 'audio/wav', durationMs: 30000,
  bytes: bytes.length, md5: createHash('md5').update(bytes).digest('hex'), level: 'exhigh' as const,
};

export const ok = (route: Route, data: unknown) => route.fulfill({ json: { code: 0, data } });

export async function offlineSite(page: Page) {
  await page.route(/^https?:\/\/(?!127\.0\.0\.1[:/]|localhost[:/])/, route => route.abort());
  await stubPlayback(page);
  await page.addInitScript(() => {
    localStorage.setItem('cph.settings.v2', JSON.stringify({ quality: 'lossless', sound: 'original', npMode: 'classic', motion: 'reduced' }));
  });
  const requests: URL[] = [];
  await page.route('**/api/music/track/*/download-url*', route => {
    const url = new URL(route.request().url());
    requests.push(url);
    return ok(route, { trackId: url.pathname.split('/')[4], url: '/test-audio.wav', format: 'wav', size: bytes.length,
      ...(url.searchParams.has('offline') ? { offline: source } : {}) });
  });
  return requests;
}

type StartPayload = {
  track: { id: string; name: string; artist: string };
  kind: OfflineEntry['kind']; quality: OfflineEntry['quality']; source: typeof source; unmeteredOnly: boolean;
};
type CommandData = Partial<StartPayload> & { id?: string; trackId?: string; md5?: string; enabled?: boolean; maxBytes?: number };

/** The shell owns transfers and storage. Tests explicitly advance the synthetic shell's jobs. */
export async function nativeBridge(page: Page, platform: Shell, baseURL: string, rejectHandshake = false) {
  const entries = new Map<string, OfflineEntry>();
  const starts: StartPayload[] = [];
  const commands: string[] = [];
  const mediaReads: (string | undefined)[] = [];
  const settings = { version: 1, platform, cacheEnabled: false, maxCacheBytes: 512 * 1024 ** 2 };
  await page.exposeFunction('offlineFixtureRequest', async (command: string, data: CommandData = {}) => {
    commands.push(command);
    switch (command) {
      case 'capabilities':
        if (rejectHandshake) throw Error('unsupported_client');
        return settings;
      case 'list':
        return { ...settings, entries: [...entries.values()] };
      case 'set-cache':
        settings.cacheEnabled = data.enabled!;
        settings.maxCacheBytes = data.maxBytes!;
        return settings;
      case 'remove':
        entries.delete(data.id!);
        return {};
      case 'clear-cache':
      case 'invalidate':
        for (const entry of entries.values()) {
          if (entry.kind === 'cache' && (command === 'clear-cache' || entry.trackId === data.trackId)) entries.delete(entry.id);
        }
        return {};
      case 'start': {
        const payload = data as StartPayload;
        starts.push(payload);
        if (payload.kind === 'cache' && !settings.cacheEnabled) throw Error('cache_disabled');
        const entry: OfflineEntry = {
          id: platform === 'windows' ? randomUUID().replaceAll('-', '') : randomUUID(), kind: payload.kind, trackId: payload.track.id, name: payload.track.name,
          artist: payload.track.artist, quality: payload.quality, level: payload.source.level, mime: payload.source.mime,
          durationMs: payload.source.durationMs, bytes: payload.source.bytes, writtenBytes: 0,
          status: 'queued', createdAt: Date.now(), lastUsedAt: Date.now(),
        };
        for (const previous of entries.values()) {
          if (previous.trackId === entry.trackId && previous.quality === entry.quality && previous.kind === entry.kind) {
            if (previous.status !== 'failed') return previous;
            entries.delete(previous.id);
          }
        }
        entries.set(entry.id, entry);
        return entry;
      }
      case 'find': {
        const entry = [...entries.values()].find(row => row.status === 'ready' && row.trackId === data.trackId
          && (!data.id || row.id === data.id) && (!data.md5 || data.md5 === source.md5));
        return entry ? { ...entry, url: new URL(mediaPath[platform] + entry.id, baseURL).href } : {};
      }
      default: throw Error('unsupported_command');
    }
  });
  await page.addInitScript(() => {
    Object.defineProperty(window, 'MiningOffline', {
      value: { version: 1, request: (window as Window & { offlineFixtureRequest?: unknown }).offlineFixtureRequest },
    });
  });
  await page.route('**' + mediaPath[platform] + '*', async route => {
    const id = new URL(route.request().url()).pathname.slice(mediaPath[platform].length);
    if (entries.get(id)?.status !== 'ready') return route.fulfill({ status: 404 });
    const header = route.request().headers().range;
    mediaReads.push(header);
    const match = header?.match(/^bytes=(\d+)-(\d*)$/);
    const start = match ? Number(match[1]) : 0;
    const end = match?.[2] ? Math.min(Number(match[2]), bytes.length - 1) : bytes.length - 1;
    if (start > end) return route.fulfill({ status: 416 });
    return route.fulfill({ status: match ? 206 : 200, contentType: source.mime,
      headers: { 'Accept-Ranges': 'bytes', ...(match ? { 'Content-Range': 'bytes ' + start + '-' + end + '/' + bytes.length } : {}) },
      body: bytes.subarray(start, end + 1) });
  });
  return { entries, settings, starts, commands, mediaReads };
}

export async function downloadFromMenu(page: Page, index = 0, allowMetered = false) {
  const row = page.locator('.tracks .track').nth(index);
  await row.hover();
  await row.getByRole('button', { name: '更多操作' }).click();
  await page.getByRole('menuitem', { name: allowMetered ? '允许本次使用计量网络下载' : '下载', exact: true }).click();
}

export async function offlineShelf(page: Page) {
  await page.goto('/#/library');
  const tab = page.getByRole('tab', { name: /^离线/ });
  await expect(tab).toBeVisible();
  await tab.click();
}
