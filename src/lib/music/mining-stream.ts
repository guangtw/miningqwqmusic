import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { addAbortSignal, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const ffmpeg = process.env.MINING_FFMPEG || (existsSync("/usr/local/libexec/mining-cloud/ffmpeg")
  ? "/usr/local/libexec/mining-cloud/ffmpeg" : "ffmpeg");
const dir = path.resolve("ops/mining-stream");
const MAX_INPUT = 256 * 1024 ** 2;

// Only the native build that compared a partial render with the full PCM
// can opt in to a shorter history. Older and public builds retain 24 s.
function readSeekHistory() {
  try {
    const proof = readFileSync(path.join(dir, "seek-history.bin"));
    if (proof.length === 4 && proof.readUInt32LE() === 8 * 48000) return 8 * 48000;
  } catch { /* No verified history for this build. */ }
  return 24 * 48000;
}
export const seekHistoryFrames = readSeekHistory();

export function streamGeometry(durationMs: number) {
  if (!Number.isFinite(durationMs) || durationMs < 1000 || durationMs > 1199_000) throw Error("Invalid recording duration");
  const frames = Math.round(durationMs * 48);
  return { frames, maxBytes: frames * 6 + 1024 * 1024 };
}

type Acquire = (renderedFrames: number) => Promise<() => void>;
type PcmSource = (signal: AbortSignal) => AsyncIterable<Buffer>;

type GainSink = (bytes: Buffer) => void;
function launch(bin: string, args: string[], signal: AbortSignal, gains?: GainSink) {
  const child = spawn(bin, args, { signal, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    env: { NODE_ENV: process.env.NODE_ENV, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      ...(gains && { MQ_STAGE_GAINS: "1" }) } });
  if (gains) child.stderr.on("data", gains);
  else child.stderr?.resume();
  const closed = new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.once("close", code => code === 0 ? resolve() : reject(Error("Audio worker failed")));
  });
  return { child, closed };
}

export async function renderSeekPcm(source: PcmSource, frames: number, signal: AbortSignal, acquire: Acquire,
  save: (bytes: Buffer) => Promise<void>, gains?: GainSink) {
  const controller = new AbortController();
  const stop = AbortSignal.any([signal, controller.signal]);
  stop.throwIfAborted();
  // A seek may already be gone. Acquire its iterator before starting a worker.
  const pcm = Readable.from(source(stop));
  const stage = launch(path.join(dir, "stage"), [path.join(dir, "kernels.bin"), String(frames)], stop, gains);
  let rendered = 0;
  const tasks = [stage.closed, pipeline(pcm, async function* (chunks) {
    for await (const chunk of chunks) {
      const release = await acquire(Math.floor(rendered / 6));
      try { yield chunk; } finally { release(); }
    }
  }, stage.child.stdin, { signal: stop }), (async () => {
    for await (const bytes of stage.child.stdout) { await save(bytes); rendered += bytes.length; }
  })()];
  try { await Promise.all(tasks); }
  finally { controller.abort(); await Promise.allSettled(tasks); }
}

export type DecodedSpool = { write(bytes: Buffer): Promise<void>; finish(): void; read: PcmSource };

export async function renderStream(input: Response, frames: number, signal: AbortSignal, append: (bytes: Buffer) => Promise<void>,
  acquire: Acquire, savePcm?: (bytes: Buffer) => Promise<void>, decoded?: DecodedSpool, gains?: GainSink) {
  const controller = new AbortController();
  const stop = AbortSignal.any([signal, controller.signal]);
  stop.throwIfAborted();
  if (!input.ok || input.status !== 200 || !input.body || Number(input.headers.get("Content-Length")) > MAX_INPUT) {
    await input.body?.cancel();
    throw Error("Recording unavailable");
  }
  // fromWeb can throw synchronously for an already locked response body.
  const source = Readable.fromWeb(input.body as Parameters<typeof Readable.fromWeb>[0]);
  // The codec only sees the response body from the authorized resolver.
  const opts = ["-nostdin", "-v", "error", "-threads", "1", "-filter_threads", "1"];
  const decoder = launch(ffmpeg, [...opts, "-protocol_whitelist", "pipe", "-format_whitelist", "mp3,flac,wav,mov,aac,ogg",
    "-probesize", "131072", "-analyzeduration", "100000", "-i", "pipe:0", "-map", "0:a:0", "-ac", "2", "-ar", "48000", "-f", "f32le", "pipe:1"], stop);
  // The stage always emits stereo PCM24 at 48 kHz. Limit input probing so the
  // first FLAC frame can leave while subsequent PCM is still being rendered.
  const encoder = launch(ffmpeg, [...opts, "-f", "s24le", "-ar", "48000", "-ac", "2",
    "-probesize", "32", "-analyzeduration", "1", "-i", "pipe:0",
    "-map_metadata", "-1", "-threads", "1", "-compression_level", "8", "-max_prediction_order", "12", "-lpc_type", "cholesky", "-lpc_passes", "1",
    "-metadata_header_padding", "0", "-flush_packets", "1", "-f", "flac", "pipe:1"], stop);
  encoder.child.stdin.on("error", () => {}); // The child completion and pending writes report codec failures.
  // This input is written by hand, unlike the decoder's abortable pipeline.
  // FFmpeg can remain blocked reading PCM after catching SIGTERM. Only 'close'
  // confirms exit; ChildProcess.killed means a signal was sent.
  let reap: NodeJS.Timeout | undefined;
  const stopEncoder = () => {
    encoder.child.stdin.destroy();
    reap = setTimeout(() => encoder.child.kill("SIGKILL"), 1500);
    reap.unref();
  };
  encoder.child.once("close", () => {
    stop.removeEventListener("abort", stopEncoder);
    clearTimeout(reap);
  });
  if (stop.aborted) stopEncoder();
  else stop.addEventListener("abort", stopEncoder, { once: true });
  let inputBytes = 0;

  const inputDigest = createHash("md5");
  const tasks = [decoder.closed, encoder.closed,
    pipeline(source, async function* (chunks) {
      for await (const chunk of chunks) {
        inputBytes += chunk.length;
        if (inputBytes > MAX_INPUT) throw Error("Recording too large");
        inputDigest.update(chunk);
        yield chunk;
      }
    }, decoder.child.stdin, { signal: stop }),
    ...(decoded ? [(async () => {
      for await (const chunk of decoder.child.stdout) await decoded.write(chunk);
      decoded.finish();
    })()] : []),
    // An upstream read may be waiting when the PCM stage itself fails.
    renderSeekPcm(decoded ? decoded.read : active => addAbortSignal(active, decoder.child.stdout), frames, stop, acquire, async bytes => {
      if (savePcm) await savePcm(bytes);
      await new Promise<void>((resolve, reject) =>
        encoder.child.stdin.write(bytes, error => error ? reject(error) : resolve()));
    }, gains).then(() => { encoder.child.stdin.end(); }),
    (async () => {
      let prefix = Buffer.alloc(0);
      let headerWritten = false;
      for await (const chunk of encoder.child.stdout) {
        if (headerWritten) { await append(chunk); continue; }
        prefix = Buffer.concat([prefix, chunk]);
        if (prefix.length < 42) continue;
        if (prefix.toString("ascii", 0, 4) !== "fLaC" || (prefix[4] & 127) !== 0 ||
            prefix.readUIntBE(5, 3) !== 34) throw Error("Invalid FLAC STREAMINFO");
        // A pipe encoder cannot seek back. Supply the exact length known by the PCM stage.
        prefix.writeUInt32BE(frames, 22);
        await append(prefix);
        headerWritten = true;
      }
    })()];
  try { await Promise.all(tasks); return inputDigest.digest("hex"); }
  finally { controller.abort(); await Promise.allSettled(tasks); }
}


export function waveHeader(frames: number) {
  const header = Buffer.alloc(44);
  header.write("RIFF"); header.writeUInt32LE(36 + frames * 6, 4); header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(2, 22);
  header.writeUInt32LE(48000, 24); header.writeUInt32LE(288000, 28);
  header.writeUInt16LE(6, 32); header.writeUInt16LE(24, 34);
  header.write("data", 36); header.writeUInt32LE(frames * 6, 40);
  return header;
}

// A growing FLAC has no final byte offsets. For an immediate native seek, expose
// its already-rendered samples as PCM24 with a finite WAVE header. This decoder
// reads the shared FLAC, so it never runs the soundstage or EQ a second time.
export function seekableWave(frames: number, signal: AbortSignal,
  encoded: (signal: AbortSignal) => AsyncIterable<Buffer>) {
  const header = waveHeader(frames);
  let samples: AsyncIterator<Buffer> | undefined;
  let pending: Buffer = Buffer.alloc(0);
  async function* decode(sample: number) {
    const stop = new AbortController();
    const workerSignal = AbortSignal.any([stop.signal, signal]);
    const child = spawn(ffmpeg, ["-nostdin", "-v", "error", "-threads", "1", "-filter_threads", "1",
      "-probesize", "32768", "-analyzeduration", "0", "-f", "flac", "-i", "pipe:0", "-af", "atrim=start_sample=" + sample, "-f", "s24le", "pipe:1"],
      { signal: workerSignal, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    const closed = new Promise<number | null>((ok, fail) => { child.on("error", fail); child.once("close", ok); });
    const feed = pipeline(Readable.from(encoded(workerSignal)), child.stdin!, { signal: workerSignal });
    // Register handlers immediately, including when a consumer cancels between pulls.
    void feed.catch(() => {}); void closed.catch(() => {});
    try {
      for await (const chunk of child.stdout!) yield chunk as Buffer;
      if (await closed !== 0) throw Error("Lossless seek decoder failed");
      await feed;
    } finally { stop.abort(); await Promise.allSettled([closed, feed]); }
  }
  return { size: 44 + frames * 6, file: {
    async read(buffer: Buffer, offset: number, length: number, position: number) {
      signal.throwIfAborted();
      if (position < 44) return { bytesRead: header.copy(buffer, offset, position, Math.min(44, position + length)) };
      if (!samples) {
        const sample = Math.floor((position - 44) / 6);
        samples = decode(sample);
        const first = await samples.next();
        if (!first.done) pending = first.value.subarray((position - 44) % 6);
      } else if (!pending.length) {
        const next = await samples.next();
        if (!next.done) pending = next.value;
      }
      const bytesRead = pending.copy(buffer, offset, 0, Math.min(length, pending.length));
      pending = pending.subarray(bytesRead);
      return { bytesRead };
    },
  }, close: () => samples?.return?.() };
}
