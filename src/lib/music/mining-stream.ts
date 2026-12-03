import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const ffmpeg = process.env.MINING_FFMPEG || (existsSync("/usr/local/libexec/mining-cloud/ffmpeg")
  ? "/usr/local/libexec/mining-cloud/ffmpeg" : "ffmpeg");
const dir = path.resolve("ops/mining-stream");
const MAX_INPUT = 256 * 1024 ** 2;

export function streamGeometry(durationMs: number) {
  if (!Number.isFinite(durationMs) || durationMs < 1000 || durationMs > 1199_000) throw Error("Invalid recording duration");
  const frames = Math.round(durationMs * 48);
  return { frames, maxBytes: frames * 6 + 1024 * 1024 };
}

export async function renderStream(input: Response, frames: number, signal: AbortSignal, append: (bytes: Buffer) => Promise<void>,
  acquire: (processedFrames: number) => Promise<() => void>) {
  const controller = new AbortController();
  const stop = AbortSignal.any([signal, controller.signal]);
  stop.throwIfAborted();
  if (!input.ok || input.status !== 200 || !input.body || Number(input.headers.get("Content-Length")) > MAX_INPUT) {
    await input.body?.cancel();
    throw Error("Recording unavailable");
  }
  // No URL, cookies or authorization headers reach any codec. Only audio demuxers can read stdin.
  const launch = (bin: string, args: string[]) => {
    const child = spawn(bin, args, { signal: stop, windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
      env: { NODE_ENV: process.env.NODE_ENV, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } });
    const closed = new Promise<void>((resolve, reject) => {
      child.on("error", reject);
      child.once("close", code => code === 0 ? resolve() : reject(Error("Audio worker failed")));
    });
    return { child, closed };
  };
  const opts = ["-nostdin", "-v", "error", "-threads", "1", "-filter_threads", "1"];
  const decoder = launch(ffmpeg, [...opts, "-protocol_whitelist", "pipe", "-format_whitelist", "mp3,flac,wav,mov,aac,ogg",
    "-probesize", "131072", "-analyzeduration", "100000", "-i", "pipe:0", "-map", "0:a:0", "-ac", "2", "-ar", "48000", "-f", "f32le", "pipe:1"]);
  const stage = launch(path.join(dir, "stage"), [path.join(dir, "kernels.bin"), String(frames)]);
  const encoder = launch(ffmpeg, [...opts, "-f", "s24le", "-ar", "48000", "-ac", "2", "-i", "pipe:0",
    "-map_metadata", "-1", "-compression_level", "3", "-metadata_header_padding", "0", "-flush_packets", "1", "-f", "flac", "pipe:1"]);
  const source = Readable.fromWeb(input.body as Parameters<typeof Readable.fromWeb>[0]);
  let inputBytes = 0;
  const tasks = [decoder.closed, stage.closed, encoder.closed,
    pipeline(source, async function* (chunks) {
      for await (const chunk of chunks) {
        inputBytes += chunk.length;
        if (inputBytes > MAX_INPUT) throw Error("Recording too large");
        yield chunk;
      }
    }, decoder.child.stdin, { signal: stop }),
    pipeline(decoder.child.stdout, async function* (chunks) {
      let processed = 0, next = 0;
      let release: (() => void) | undefined;
      try {
        for await (const chunk of chunks) {
          if (processed >= next) {
            release?.(); release = undefined;
            release = await acquire(processed / 8);
            next = processed + 48000 * 8 * (processed ? 5 : 1);
          }
          yield chunk;
          processed += chunk.length;
        }
      } finally { release?.(); }
    }, stage.child.stdin, { signal: stop }),
    pipeline(stage.child.stdout, encoder.child.stdin, { signal: stop }),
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
  try { await Promise.all(tasks); }
  finally { controller.abort(); await Promise.allSettled(tasks); }
}
