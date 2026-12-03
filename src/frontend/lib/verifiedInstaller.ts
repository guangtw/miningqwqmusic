import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import type { ClientUpdate } from './clientUpdates';

// Older WebView2 clients can save a Blob but cannot report a URL download back to the page.
// Stream into a browser-managed Blob and only expose its save link after verifying the manifest.
export async function fetchVerifiedInstaller(update: ClientUpdate, signal: AbortSignal, progress: (received: number) => void) {
  const { size, sha256: expected } = update;
  if (!Number.isSafeInteger(size) || size <= 0 || size > 256 * 1024 * 1024 || !/^[0-9a-f]{64}$/.test(expected)) {
    throw Error('安装包信息不完整，请重新检查更新。');
  }
  const digest = sha256.create();
  let received = 0;
  let complete = false;
  const stream = new TransformStream<Uint8Array, Uint8Array>();
  const writer = stream.writable.getWriter();
  const blob = new Response(stream.readable, { headers: { 'Content-Type': 'application/octet-stream' } }).blob();
  try {
    // Allow repeated interruptions while the transfer still makes forward progress.
    for (let stalled = 0, requests = 0; stalled < 3 && requests < 128; requests++) {
      const start = received;
      signal.throwIfAborted();
      const transfer = new AbortController();
      const abort = () => transfer.abort();
      signal.addEventListener('abort', abort, { once: true });
      let timer = window.setTimeout(abort, 45000);
      try {
        const response = await fetch(update.url, {
          credentials: 'omit', redirect: 'error', cache: 'no-store', signal: transfer.signal,
          headers: received ? { Range: `bytes=${received}-` } : {},
        });
        if (!response.body || (received ? response.status !== 206 ||
            response.headers.get('Content-Range') !== `bytes ${received}-${size - 1}/${size}` : response.status !== 200)) {
          throw Error();
        }
        const reader = response.body.getReader();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (received + value.length > size) throw Error();
          clearTimeout(timer);
          timer = window.setTimeout(abort, 45000);
          digest.update(value);
          received += value.length;
          await writer.write(value);
          progress(received);
        }
        if (received === size) { complete = true; break; }
      } catch {
        signal.throwIfAborted();
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        transfer.abort();
      }
      stalled = received - start >= 64 * 1024 ? 0 : stalled + 1;
    }
    signal.throwIfAborted();
    if (!complete) throw Error('下载中断，安装包未保存。请重试。');
    if (bytesToHex(digest.digest()) !== expected) throw Error('安装包校验失败，请重新下载。');
    await writer.close();
    return await blob;
  } catch (error) {
    await writer.abort(error);
    await blob.catch(() => {});
    throw error;
  } finally { digest.destroy(); }
}
