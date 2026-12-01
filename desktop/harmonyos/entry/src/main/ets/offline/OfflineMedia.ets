import { util } from '@kit.ArkTS';
import { fileIo as fs } from '@kit.CoreFileKit';
import { OfflineFile, OfflineStore } from './OfflineStore';

interface MediaGrant {
  id: string;
  address: string;
}

interface ByteRange {
  first: number;
  last: number;
}

// WebResourceResponse accepts a file descriptor for a complete body and an
// ArrayBuffer for a slice. Keep a seek request bounded even for a 256 MiB file.
const MAX_SLICE = 1024 * 1024;
const MAX_GRANTS = 64;
const MEDIA_PATH = '/__mining_offline_media/';

function bounds(value: string, size: number): ByteRange | undefined {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value.trim());
  if (!match || (!match[1] && !match[2]) || size <= 0) return undefined;
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return undefined;
  const first = match[1] ? start : Math.max(0, size - end);
  const last = match[1] && match[2] ? Math.min(end, size - 1) : size - 1;
  if (first >= size || first > last) return undefined;
  return { first: first, last: last };
}

function response(code: number, reason: string, mime: string, size: number,
  contentRange: string = ''): WebResourceResponse {
  const result = new WebResourceResponse();
  const headers: Header[] = [
    { headerKey: 'Accept-Ranges', headerValue: 'bytes' },
    { headerKey: 'Content-Length', headerValue: String(size) },
    { headerKey: 'Cache-Control', headerValue: 'private, no-store' },
    { headerKey: 'X-Content-Type-Options', headerValue: 'nosniff' },
    { headerKey: 'Referrer-Policy', headerValue: 'no-referrer' }
  ];
  if (contentRange) headers.push({ headerKey: 'Content-Range', headerValue: contentRange });
  result.setResponseHeader(headers);
  result.setResponseCode(code);
  result.setReasonMessage(reason);
  result.setResponseEncoding('');
  result.setResponseMimeType(mime);
  return result;
}

function empty(code: number, reason: string, contentRange: string = ''): WebResourceResponse {
  const result = response(code, reason, 'text/plain', 0, contentRange);
  result.setResponseData('');
  return result;
}

export class OfflineMedia {
  private prefix: string;
  private store: OfflineStore;
  private grants: MediaGrant[] = [];
  revision: number = 0;

  constructor(site: string, store: OfflineStore) {
    this.prefix = site + MEDIA_PATH;
    this.store = store;
  }

  // Only the trusted document's successful find command calls issue.
  issue(id: string): string {
    const previous = this.grants.find(grant => grant.id === id);
    if (previous) return previous.address;
    const address = this.prefix + util.generateRandomUUID();
    if (this.grants.length >= MAX_GRANTS) this.grants.shift();
    this.grants.push({ id: id, address: address });
    return address;
  }

  reset(): void { this.revision++; this.grants = []; }

  isReserved(address: string): boolean { return address.startsWith(this.prefix); }

  open(address: string): OfflineFile | undefined {
    const grant = this.grants.find(candidate => candidate.address === address);
    if (!grant) return undefined;
    try { return this.store.openReady(grant.id); }
    catch { return undefined; }
  }

  intercept(request: WebResourceRequest): WebResourceResponse | null {
    const address = request.getRequestUrl();
    if (!this.isReserved(address)) return null;
    if (request.isMainFrame()) return empty(404, 'Not Found');
    const method = request.getRequestMethod();
    if (method !== 'GET' && method !== 'HEAD') return empty(405, 'Method Not Allowed');
    const opened = this.open(address);
    if (!opened) return empty(404, 'Not Found');

    let handedToWeb = false;
    try {
      const ranges = request.getRequestHeader().filter(h => h.headerKey.toLowerCase() === 'range');
      const range = ranges.length === 1 ? bounds(ranges[0].headerValue, opened.bytes) : undefined;
      if (ranges.length > 0 && !range) return empty(416, 'Range Not Satisfiable', 'bytes */' + opened.bytes);
      const first = range?.first ?? 0;
      let last = range?.last ?? (opened.bytes - 1);
      const completeBody = first === 0 && last === opened.bytes - 1;
      if (!completeBody && method !== 'HEAD') last = Math.min(last, first + MAX_SLICE - 1);
      const length = last - first + 1;
      const result = response(range ? 206 : 200, range ? 'Partial Content' : 'OK', opened.mime, length,
        range ? 'bytes ' + first + '-' + last + '/' + opened.bytes : '');
      if (method === 'HEAD') {
        result.setResponseData('');
      } else if (completeBody) {
        // ArkWeb takes ownership of the descriptor passed to setResponseData.
        result.setResponseData(opened.file.fd);
        handedToWeb = true;
      } else {
        const data = new ArrayBuffer(length);
        if (fs.readSync(opened.file.fd, data, { offset: first, length: length }) !== length) {
          return empty(404, 'Not Found');
        }
        result.setResponseData(data);
      }
      return result;
    } catch {
      return empty(404, 'Not Found');
    } finally {
      if (!handedToWeb) fs.closeSync(opened.file);
    }
  }
}
