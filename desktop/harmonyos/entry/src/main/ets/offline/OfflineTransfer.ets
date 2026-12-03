import { util } from '@kit.ArkTS';
import { webview } from '@kit.ArkWeb';
import { connection } from '@kit.NetworkKit';
import { rcp } from '@kit.RemoteCommunicationKit';

export const OFFLINE_ORIGIN: string = 'https://echo.miningqwq.cn';
const MAX_FILE: number = 256 * 1024 * 1024;
const METADATA_LIMIT: number = 64 * 1024;
const LEVELS: string[] = ['standard', 'higher', 'exhigh', 'lossless', 'hires', 'jyeffect', 'sky', 'dolby', 'jymaster'];
const TYPES: string[] = ['audio/mpeg', 'audio/flac', 'audio/mp4', 'audio/aac', 'audio/ogg', 'audio/wav'];

export interface OfflineIdentity {
  mime: string;
  bytes: number;
  md5: string;
  durationMs: number;
  level: string;
}

export interface OfflineSource extends OfflineIdentity {
  url: string;
}

interface ResolverData {
  trackId: string;
  level?: string;
  levelInferred?: boolean;
  url?: string;
  authorizationScope?: string;
  authorizationVersion?: number;
  sourceTrackId?: string;
  access?: string;
  preview?: boolean;
  resolvedVia?: string;
  restrictionReason?: string;
  offline?: OfflineSource;
  rendition?: string;
}

interface ResolverReply {
  code: number;
  data?: ResolverData;
}

interface PlaybackGrant { enabled: boolean; memberNumber: number; version: number; }
interface SessionData { playbackAuthorization?: PlaybackGrant; }
interface SessionReply {
  code: number;
  data?: SessionData;
}

export function validOfflineQuality(value: string): boolean {
  return LEVELS.includes(value);
}

function validateIdentity(source: OfflineIdentity): void {
  if (!source || typeof source.md5 !== 'string' || !/^[a-f0-9]{32}$/.test(source.md5) ||
    !Number.isSafeInteger(source.bytes) || source.bytes <= 0 || source.bytes > MAX_FILE ||
    !Number.isSafeInteger(source.durationMs) || source.durationMs <= 0 ||
    !validOfflineQuality(source.level) || !TYPES.includes(source.mime)) {
    throw new Error('unsupported_source');
  }
}

export function validateOfflineSource(source: OfflineSource, renderedTrack?: string): void {
  validateIdentity(source);
  if (renderedTrack !== undefined) {
    const prefix = OFFLINE_ORIGIN + '/api/music/track/' + renderedTrack + '/mining/cache-';
    if (!source.url.startsWith(prefix) || !/^[a-f0-9]{64}\.flac$/.test(source.url.slice(prefix.length))) throw new Error('unsupported_source');
  } else validateMediaAddress(source.url);
}

function validateMediaAddress(address: string): void {
  // Match the complete authority before the first slash. No alternate port, credentials,
  // escaped host, URL fragment or WHATWG/backslash normalization is accepted.
  if (typeof address !== 'string' || address.length > 8192 ||
    /[\s\\#\u0000-\u001f\u007f]/.test(address) ||
    !/^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+music\.126\.net\//i.test(address)) {
    throw new Error('unsupported_source');
  }
}

export function networkAllowed(unmeteredOnly: boolean): boolean {
  try {
    const net = connection.getDefaultNetSync();
    if (net.netId <= 0) return false;
    const caps = connection.getNetCapabilitiesSync(net).networkCap;
    return !!caps && caps.includes(connection.NetCap.NET_CAPABILITY_VALIDATED) &&
      (!unmeteredOnly || caps.includes(connection.NetCap.NET_CAPABILITY_NOT_METERED));
  } catch {
    return false;
  }
}

function sameFile(actual: OfflineSource, expected: OfflineIdentity): boolean {
  // The server may refresh a signed URL while the selected file remains identical.
  return actual.md5 === expected.md5 && actual.bytes === expected.bytes &&
    actual.durationMs === expected.durationMs && actual.mime === expected.mime && actual.level === expected.level;
}

function sourceFromReply(text: string, kind: string, trackId: string, expected?: OfflineIdentity): OfflineSource {
  let reply: ResolverReply;
  try {
    reply = JSON.parse(text) as ResolverReply;
  } catch {
    throw new Error('unsupported_source');
  }
  const data = reply?.data;
  const source = data?.offline;
  if (reply?.code !== 0 || !data || !source || data.trackId !== trackId ||
    (data.sourceTrackId !== undefined && data.sourceTrackId !== trackId) ||
    data.preview || data.restrictionReason || (data.access !== undefined && data.access !== 'free') ||
    (kind === 'cache' && (data.preview !== false || data.access !== 'free' ||
      (data.resolvedVia !== 'primary' && data.resolvedVia !== 'unblock')))) {
    throw new Error('unsupported_source');
  }
  validateOfflineSource(source);
  if (expected && !sameFile(source, expected)) throw new Error('unsupported_source');
  return source;
}

interface LyricLine { timeMs: number; text: string; }
interface LyricData { trackId: string; lines: LyricLine[]; }
interface LyricReply { data?: LyricData; }

// One instance owns one job. Only the fresh server-resolved URL can reach the media
// transport. Its isolated session never receives account cookies or web headers.
export class OfflineTransfer {
  memberCache?: OfflineSource;
  memberLevel: string = '';
  authorizationVersion: number = -1;
  private cancelled: boolean = false;
  private active?: rcp.Session;
  private authorized?: OfflineSource;
  private renderedTrack?: string;

  constructor(site: string) {
    if (site !== OFFLINE_ORIGIN) throw new Error('unsupported_client');
  }

  cancel(): void {
    this.cancelled = true;
    this.authorized = undefined;
    try { this.active?.cancel(); } catch { /* Session may already have finished. */ }
  }

  private checkActive(): void {
    if (this.cancelled) throw new Error('interrupted');
  }

  private async receive(address: string, headers: rcp.RequestHeaders, limit: number,
    onChunk: (data: ArrayBuffer) => void, metadata: boolean, unmeteredOnly: boolean = false): Promise<void> {
    this.checkActive();
    const session = rcp.createSession({ requestConfiguration: {
      transfer: { autoRedirect: false, timeout: {
        connectMs: 12000, transferMs: metadata ? 30000 : 600000, inactivityMs: 30000
      } }
    } });
    this.active = session;
    let received = 0;
    let callbackErrorCode: string = '';
    try {
      const request = new rcp.Request(address, 'GET', headers);
      request.destination = (chunk: ArrayBuffer): void => {
        if (callbackErrorCode) throw new Error(callbackErrorCode);
        try {
          this.checkActive();
          received += chunk.byteLength;
          if (received > limit) throw new Error(metadata ? 'unsupported_source' : 'integrity_failed');
          onChunk(chunk);
        } catch (error) {
          callbackErrorCode = (error as Error).message || 'transfer_failed';
          session.cancel(request);
          throw new Error(callbackErrorCode);
        }
      };
      const response = await session.fetch(request);
      this.checkActive();
      if (callbackErrorCode) throw new Error(callbackErrorCode);
      if (response.statusCode !== 200) {
        if (metadata && [400, 401, 403, 404].includes(response.statusCode)) throw new Error('unsupported_source');
        throw new Error('transfer_failed');
      }
      if (!metadata && !networkAllowed(unmeteredOnly)) throw new Error('interrupted');
      if (!metadata && received !== limit) throw new Error('integrity_failed');
    } catch (error) {
      this.checkActive();
      if (callbackErrorCode) throw new Error(callbackErrorCode);
      const code = (error as Error).message;
      if (code === 'unsupported_source' || code === 'integrity_failed' || code === 'interrupted') throw new Error(code);
      // Loss of the active network may reject fetch before another chunk arrives.
      if (!metadata && !networkAllowed(unmeteredOnly)) throw new Error('interrupted');
      throw new Error('transfer_failed');
    } finally {
      this.active = undefined;
      try { session.close(); } catch { /* A terminated session has no active transport. */ }
    }
  }

  async resolve(kind: string, trackId: string, quality: string, source?: OfflineSource,
    unblockMode: string = 'auto'): Promise<OfflineSource> {
    this.authorized = undefined;
    if (source) validateOfflineSource(source);
    return this.resolveAuthorized(kind, trackId, quality, unblockMode, source);
  }

  async resolveRendered(trackId: string, key: string, proposed: OfflineSource): Promise<OfflineSource> {
    if (!/^[1-9][0-9]{0,19}$/.test(trackId) || !/^[a-f0-9]{64}$/.test(key)) throw new Error('unsupported_source');
    validateOfflineSource(proposed, trackId);
    const address = OFFLINE_ORIGIN + '/api/music/track/' + trackId + '/mining/session-' + key + '.flac?cache=manifest';
    const reply = JSON.parse(await this.metadata(address)) as ResolverReply;
    const data = reply.data;
    const source = data?.offline;
    if (reply.code !== 0 || !source || data?.rendition !== 'mining' || data.trackId !== trackId ||
      data.preview !== false || data.access !== 'free' || data.url !== source.url || !sameFile(source, proposed)) throw new Error('unsupported_source');
    validateOfflineSource(source, trackId);
    this.checkActive();
    this.renderedTrack = trackId;
    this.authorized = source;
    return source;
  }

  async resolveDownloadIdentity(trackId: string, quality: string, expected: OfflineIdentity): Promise<OfflineSource> {
    this.authorized = undefined;
    validateIdentity(expected);
    // Restart with the current account and a new official download resolution.
    // No URL or credential from the persisted row is consulted.
    return this.resolveAuthorized('download', trackId, quality, 'auto', expected);
  }

  private async resolveAuthorized(kind: string, trackId: string, quality: string, unblockMode: string,
    expected?: OfflineIdentity): Promise<OfflineSource> {
    this.checkActive();
    if ((kind !== 'cache' && kind !== 'download') || typeof trackId !== 'string' ||
      !/^[0-9]{1,24}$/.test(trackId) || !validOfflineQuality(quality) ||
      !['auto', 'force_on', 'force_off'].includes(unblockMode) || (kind === 'cache' && !expected)) {
      throw new Error('unsupported_source');
    }
    const endpoint = kind === 'download' ? 'download-url' : 'play-url';
    const path = '/api/music/track/' + trackId + '/' + endpoint + '?level=' + quality + '&offline=harmonyos';
    const address = OFFLINE_ORIGIN + path + (kind === 'cache' ? '&unblockMode=' + unblockMode : '');
    const decoded = await this.metadata(address);
    const offline = sourceFromReply(decoded, kind, trackId, expected);
    this.checkActive();
    this.authorized = offline;
    return offline;
  }

  // Streaming grants are transient. A successful member lookup never grants a cache or download.
  async resolveMemberPlayback(trackId: string, quality: string, mode: string, forCache: boolean = false): Promise<string> {
    this.checkActive();
    if (!/^[1-9][0-9]{0,19}$/.test(trackId) || !validOfflineQuality(quality) ||
      !['auto', 'force_on', 'force_off'].includes(mode)) throw new Error('unsupported_source');
    const address = OFFLINE_ORIGIN + '/api/music/track/' + trackId + '/play-url?level=' + quality + '&unblockMode=' + mode + (forCache ? '&offline=v1' : '');
    const text = await this.metadata(address);
    this.checkActive();
    let reply: ResolverReply;
    try { reply = JSON.parse(text) as ResolverReply; } catch { throw new Error('unsupported_source'); }
    const data = reply?.data;
    if (reply?.code !== 0 || !data || data.trackId !== trackId ||
      (data.sourceTrackId !== undefined && data.sourceTrackId !== null && data.sourceTrackId !== trackId) ||
      data.authorizationScope !== 'authorized' || data.preview !== false || data.restrictionReason ||
      (data.access !== 'free' && data.access !== 'vip') ||
      (data.resolvedVia !== 'primary' && data.resolvedVia !== 'unblock') || typeof data.url !== 'string') {
      throw new Error('unsupported_source');
    }
    const mediaUrl = data.url.replace(/^http:\/\//, 'https://');
    validateMediaAddress(mediaUrl);
    this.memberLevel = !data.levelInferred && data.level && validOfflineQuality(data.level) ? data.level : '';
    if (forCache && Number.isSafeInteger(data.authorizationVersion) && data.authorizationVersion !== undefined) {
      try {
        const descriptor = sourceFromReply(text, 'cache', trackId);
        if (descriptor.url === mediaUrl) { this.memberCache = descriptor; this.authorizationVersion = data.authorizationVersion; }
      } catch { /* Only the streaming permission was granted. */ }
    }
    return mediaUrl;
  }

  async memberLyrics(trackId: string): Promise<string> {
    if (!/^[1-9][0-9]{0,19}$/.test(trackId)) return '';
    const json = await this.metadata(OFFLINE_ORIGIN + '/api/music/track/' + trackId + '/lyric');
    const reply = JSON.parse(json) as LyricReply;
    if (reply?.data?.trackId !== trackId || !Array.isArray(reply.data.lines)) return '';
    let lrc = '';
    for (const line of reply.data.lines) {
      if (!line || !Number.isFinite(line.timeMs) || line.timeMs < 0 || typeof line.text !== 'string') continue;
      const time = Math.floor(line.timeMs / 10);
      const stamp = [Math.floor(time / 6000), Math.floor(time / 100) % 60, time % 100]
        .map((part: number) => String(part).padStart(2, '0'));
      const row = '[' + stamp[0] + ':' + stamp[1] + '.' + stamp[2] + ']' + line.text.trim() + '\n';
      if (lrc.length + row.length > 10000) break;
      lrc += row;
    }
    return lrc;
  }

  async playbackGrant(cookie: string): Promise<string> {
    if (!cookie) return '';
    const raw = await this.metadata(OFFLINE_ORIGIN + '/api/account/auth/session', cookie);
    const reply = JSON.parse(raw) as SessionReply;
    const grant = reply?.data?.playbackAuthorization;
    if (reply?.code !== 0 || grant?.enabled !== true || !Number.isSafeInteger(grant.memberNumber) ||
      grant.memberNumber <= 0 || !Number.isSafeInteger(grant.version) || grant.version < 0) return '';
    return String(grant.memberNumber) + ':' + String(grant.version);
  }

  private async metadata(address: string, capturedCookie?: string): Promise<string> {
    let cookie = capturedCookie ?? '';
    if (capturedCookie === undefined) {
      try { cookie = webview.WebCookieManager.fetchCookieSync(address); }
      catch { /* A guest may have no cookies. The server decides access. */ }
    }
    const headers: rcp.RequestHeaders = { 'accept': 'application/json', 'cache-control': 'no-store' };
    if (cookie) headers['cookie'] = cookie;
    const body = new Uint8Array(METADATA_LIMIT);
    let offset = 0;
    await this.receive(address, headers, METADATA_LIMIT, (chunk: ArrayBuffer): void => {
      body.set(new Uint8Array(chunk), offset);
      offset += chunk.byteLength;
    }, true);
    return util.TextDecoder.create('utf-8').decodeToString(body.subarray(0, offset));
  }

  async run(source: OfflineSource, onChunk: (data: ArrayBuffer) => void, unmeteredOnly: boolean): Promise<void> {
    this.checkActive();
    if (!this.authorized || this.authorized !== source) throw new Error('unsupported_source');
    this.authorized = undefined;
    validateOfflineSource(source, this.renderedTrack);
    if (!networkAllowed(unmeteredOnly)) throw new Error('interrupted');
    const headers: rcp.RequestHeaders = { 'accept-encoding': 'identity' };
    await this.receive(source.url, headers, source.bytes, (chunk: ArrayBuffer): void => {
      if (!networkAllowed(unmeteredOnly)) throw new Error('interrupted');
      onChunk(chunk);
    }, false, unmeteredOnly);
  }
}
