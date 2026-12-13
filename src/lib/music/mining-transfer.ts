// A fresh decoder cannot pick up in the middle of an arbitrary FLAC frame.
// Keep feeding the existing decoder, and only splice a byte-identical suffix.
export function resumableRecording(input: Response, signal: AbortSignal,
  reopen: (headers: Record<string, string>, signal: AbortSignal) => Promise<Response>) {
  const size = Number(input.headers.get("content-length"));
  const etag = input.headers.get("etag");
  const identity = (r: Response) => (r.headers.get("content-encoding") ?? "identity") === "identity";
  if (input.status !== 200 || !input.body || !Number.isSafeInteger(size) || size <= 0 ||
      !identity(input) || !etag || !/^"[^"]+"$/.test(etag) || input.headers.get("accept-ranges") !== "bytes") return input;

  let reader = input.body.getReader();
  let offset = 0, retries = 0;
  const stop = new AbortController();
  const active = AbortSignal.any([signal, stop.signal]);
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (offset < size) {
        active.throwIfAborted();
        const timer = setTimeout(() => { void reader.cancel().catch(() => {}); }, 12_000);
        let chunk: Uint8Array | undefined;
        try { chunk = (await reader.read()).value; }
        catch { active.throwIfAborted(); }
        finally { clearTimeout(timer); }
        active.throwIfAborted();
        if (chunk?.length) {
          offset += chunk.length;
          if (offset > size) {
            await reader.cancel();
            throw Error("Invalid recording length");
          }
          controller.enqueue(chunk);
          return;
        }
        if (++retries > 2) throw Error("Recording transfer interrupted");
        const response = await reopen({
          Range: "bytes=" + offset + "-", "If-Range": etag, "Accept-Encoding": "identity"
        }, active);
        if (!response.body || response.status !== 206 || response.headers.get("etag") !== etag ||
            !identity(response) || response.headers.get("content-range") !== `bytes ${offset}-${size - 1}/${size}` ||
            Number(response.headers.get("content-length")) !== size - offset || active.aborted) {
          await response.body?.cancel();
          throw Error("Recording continuation did not match");
        }
        reader = response.body.getReader();
      }
      controller.close();
      await reader.cancel();
    },
    cancel() { stop.abort(); return reader.cancel().catch(() => {}); }
  }, { highWaterMark: 0 });
  return new Response(body, { headers: input.headers });
}
