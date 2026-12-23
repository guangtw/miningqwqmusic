// @vitest-environment node
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { renderSeekPcm, renderStream } from "@/src/lib/music/mining-stream";

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn }));

// Model pipe workers on Linux. FFmpeg may catch SIGTERM while another thread
// waits for PCM. Node's 'error' and .killed do not imply process exit.
class Worker extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  killed = false;
  closed = false;
  signals: string[] = [];
  constructor(signal: AbortSignal, readonly encoder: boolean, readonly stuck: boolean) {
    super();
    signal.addEventListener("abort", () => {
      if (this.closed) return;
      this.kill("SIGTERM");
      this.emit("error", new Error("cancelled"));
    }, { once: true });
    if (encoder && !stuck) this.stdin.once("close", () => { if (!this.stdin.writableFinished) this.finish(1); });
  }
  kill(name: string) {
    this.killed = true;
    this.signals.push(name);
    if (!this.encoder || name === "SIGKILL") this.finish(1);
    return true;
  }
  finish(code: number) {
    if (this.closed) return;
    this.closed = true;
    this.stdin.destroy();
    this.stdout.end();
    this.emit("close", code);
  }
}

let workers: Worker[] = [];
afterEach(() => {
  for (const worker of workers) worker.finish(1);
  workers = [];
  spawn.mockReset();
});
function mockWorkers(stuck: boolean) {
  spawn.mockImplementation((_command: string, args: string[], options: { signal: AbortSignal }) => {
    const worker = new Worker(options.signal, args.includes("-compression_level"), stuck);
    workers.push(worker);
    return worker;
  });
}

function start(stuck: boolean) {
  mockWorkers(stuck);
  const stop = new AbortController();
  const output: Buffer[] = [];
  const render = renderStream(new Response("audio"), 48000, stop.signal,
    async chunk => { output.push(chunk); }, async () => () => {});
  void render.catch(() => {});
  const [decoder, encoder, stage] = workers;
  return { stop, render, encoder, stage, decoder, output };
}

it("rejects an already locked input before starting any processes", async () => {
  mockWorkers(false);
  const response = new Response("audio");
  const reader = response.body!.getReader();
  try {
    await expect(renderStream(response, 48000, new AbortController().signal, async () => {},
      async () => () => {})).rejects.toThrow();
    expect(workers).toHaveLength(0);
  } finally {
    reader.releaseLock();
  }
});

it("cleans up the PCM worker when the input factory throws immediately", async () => {
  mockWorkers(false);
  await expect(renderSeekPcm(() => { throw Error("PCM already gone"); }, 48000,
    new AbortController().signal, async () => () => {}, async () => {})).rejects.toThrow("PCM already gone");
  expect(workers).toHaveLength(0);
});

it("closes the manually fed encoder input on cancellation", async () => {
  const { stop, encoder, render } = start(false);
  stop.abort();
  await vi.waitFor(() => expect(encoder.stdin.destroyed).toBe(true), { timeout: 350 });
  await expect(render).rejects.toThrow();
  expect(encoder.closed).toBe(true);
  expect(encoder.signals).toEqual(["SIGTERM"]);
});

it("reaps an encoder still alive after its abort error", async () => {
  const { stop, encoder, render } = start(true);
  stop.abort();
  expect(encoder.killed).toBe(true);
  await vi.waitFor(() => expect(encoder.closed).toBe(true), { timeout: 2600 });
  expect(encoder.signals).toEqual(["SIGTERM", "SIGKILL"]);
  await expect(render).rejects.toThrow();
});

it("closes encoder input on stage failure even without a client abort", async () => {
  const { stage, encoder, render } = start(false);
  stage.finish(1);
  await vi.waitFor(() => expect(encoder.closed).toBe(true), { timeout: 350 });
  await expect(render).rejects.toThrow();
});

it("leaves a fully written FLAC alone", async () => {
  const { decoder, encoder, stage, output, render } = start(false);
  const info = Buffer.alloc(42);
  info.write("fLaC");
  info.writeUIntBE(34, 5, 3);
  decoder.stdin.once("finish", () => { decoder.stdout.write(Buffer.alloc(16)); decoder.finish(0); });
  stage.stdin.once("finish", () => { stage.stdout.write(Buffer.alloc(12)); stage.finish(0); });
  encoder.stdin.once("finish", () => { encoder.stdout.write(info); encoder.finish(0); });
  await expect(render).resolves.toMatch(/^[\da-f]{32}$/);
  expect(encoder.signals).toEqual([]);
  expect(output[0].readUInt32BE(22)).toBe(48000);
});
