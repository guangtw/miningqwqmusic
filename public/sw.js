const CACHE_NAME = "qwq-music-shell-v8";
const OFFLINE_URL = "/offline";

const ASSET_CACHE = [
  "/offline",
  "/manifest.webmanifest",
  "/icons/icon-192.svg",
  "/icons/icon-512.svg",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/icon-maskable-192.png",
  "/icons/icon-maskable-512.png"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(ASSET_CACHE))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith("qwq-music-shell-") && key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

// One in-flight transfer per page. The completed Blob belongs to that page,
// never to CacheStorage, the shell's offline library or another tab.
const transfers = new Map();
self.addEventListener("message", ({ source, data }) => {
  if (data?.type !== "mining-release" || !source) return;
  const current = transfers.get(source.id);
  if (current && current.path === data.path) current.stop.abort();
});

function listen(event, path) {
  const id = event.clientId;
  const previous = transfers.get(id);
  if (previous?.path === path) return; // a second decoder probe goes straight to the network
  previous?.stop.abort();
  const stop = new AbortController();
  const transfer = { stop, path };
  transfers.set(id, transfer);
  const notify = async (state, blob, offset = 0) => {
    const client = await self.clients.get(id);
    if (client && transfers.get(id) === transfer && !stop.signal.aborted)
      client.postMessage({ type: "mining-buffer", state, path, blob, offset });
    else stop.abort();
  };
  // Do not inherit the decoder's cancellation signal. It may suspend its
  // preload during a pause. A track change explicitly cancels both branches.
  const response = fetch(path, {
    mode: "same-origin", credentials: "same-origin", redirect: "error", cache: "no-store", signal: stop.signal
  });
  event.waitUntil(response.then(async result => {
    if (result.status !== 200 || result.headers.get("Content-Type") !== "audio/flac" || !result.body) throw Error();
    const reader = result.clone().body.getReader();
    await notify("receiving");
    // Hand over bounded blocks. If the radio drops or the worker is stopped,
    // the page can finish the same ticket from its last confirmed byte.
    let offset = 0, size = 0, chunks = [], sent = Date.now();
    while (!stop.signal.aborted) {
      let packet;
      try {
        packet = await reader.read();
      } catch {
        if (!stop.signal.aborted) await notify("failed", new Blob(chunks), offset);
        break;
      }
      const { done, value } = packet;
      if (value) { chunks.push(value); size += value.byteLength; }
      if (!done && size < (offset ? 512 : 128) * 1024 && Date.now() - sent < 2000) continue;
      await notify(done ? "ready" : "receiving", new Blob(chunks), offset);
      if (done) break;
      offset += size;
      size = 0;
      chunks = [];
      sent = Date.now();
    }
  }).catch(() => notify("failed")).finally(() => {
    if (transfers.get(id) === transfer) transfers.delete(id);
  }));
  event.respondWith(response);
}

self.addEventListener("fetch", (event) => {
  const request = event.request;

  if (request.method !== "GET") {
    return;
  }

  const url = new URL(request.url);
  const isSameOrigin = url.origin === self.location.origin;

  if (isSameOrigin && event.clientId && request.destination === "audio" &&
      url.search === "?listen=1" && /^\/api\/music\/track\/\d+\/mining\/session-[a-f0-9]{64}\.flac$/.test(url.pathname) &&
      (!request.headers.has("Range") || request.headers.get("Range") === "bytes=0-")) {
    listen(event, url.pathname);
    return;
  }

  /*
   * 不缓存 API 和 Next.js 构建文件。
   *
   * /_next/static 的文件本身已经包含内容哈希，
   * 交给浏览器和 Next.js 管理，避免 Service Worker
   * 长期返回旧 CSS 或旧 JavaScript。
   */
  if (
    isSameOrigin &&
    (
      url.pathname.startsWith("/api/") ||
      // 由壳在本机响应，包括飞行模式下的首屏导航与媒体 Range 请求。
      url.pathname.startsWith("/__android/") ||
      url.pathname.startsWith("/__mining_offline__/") ||
      url.pathname.startsWith("/__mining_offline_media/") ||
      url.pathname.startsWith("/_next/")
    )
  ) {
    return;
  }

  // 页面请求使用网络优先，离线时才显示离线页面。
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request).catch(() => caches.match(OFFLINE_URL))
    );

    return;
  }

  // 只缓存固定的 PWA 图标和清单。
  const isPwaAsset =
    isSameOrigin &&
    (
      url.pathname.startsWith("/icons/") ||
      url.pathname === "/manifest.webmanifest"
    );

  if (!isPwaAsset) {
    return;
  }

  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) {
        return cached;
      }

      return fetch(request).then((response) => {
        if (response.ok) {
          const responseCopy = response.clone();

          void caches
            .open(CACHE_NAME)
            .then((cache) => cache.put(request, responseCopy));
        }

        return response;
      });
    })
  );
});
