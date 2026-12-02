// @vitest-environment node
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const cli = path.resolve("ops/scripts/register-mining-master.mjs");
const frames = 2400;
const trackId = "401";

function localTone(hz: number) {
  const wave = Buffer.alloc(44 + frames * 4);
  wave.write("RIFF");
  wave.writeUInt32LE(wave.length - 8, 4);
  wave.write("WAVEfmt ", 8);
  wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(1, 20);
  wave.writeUInt16LE(2, 22);
  wave.writeUInt32LE(48000, 24);
  wave.writeUInt32LE(192000, 28);
  wave.writeUInt16LE(4, 32);
  wave.writeUInt16LE(16, 34);
  wave.write("data", 36);
  wave.writeUInt32LE(wave.length - 44, 40);
  for (let i = 0; i < frames; i++) {
    const sample = Math.round(6000 * Math.sin(i * 2 * Math.PI * hz / 48000));
    wave.writeInt16LE(sample, 44 + i * 4);
    wave.writeInt16LE(sample, 46 + i * 4);
  }
  return wave;
}

describe.skipIf(process.platform !== "linux")("offline Mining master registration", { timeout: 30_000 }, () => {
  const input = localTone(440);
  const digest = createHash("sha256").update(input).digest("hex");
  const grantName = trackId + ".json";
  const waveName = digest + ".wav";
  let root: string;
  let catalog: string;
  let source: string;
  let expires: string;
  let guard: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "mining-registration-"));
    catalog = path.join(root, "masters");
    mkdirSync(catalog, { mode: 0o700 });
    mkdirSync(path.join(root, "cache"), { mode: 0o700 });
    source = path.join(root, "synthetic.wav");
    writeFileSync(source, input);
    expires = new Date(Date.now() + 86400_000).toISOString();
    guard = path.join(root, "offline.cjs");
    writeFileSync(guard, `
      const forbidden = () => { console.error('Registration attempted network I/O or a child process'); process.exit(91); };
      globalThis.fetch = forbidden;
      require('node:net').Socket.prototype.connect = forbidden;
      const cp = require('node:child_process');
      const spawnSync = cp.spawnSync;
      cp.spawnSync = (command, ...args) => command === 'flock' ? spawnSync(command, ...args) : forbidden();
      cp.ChildProcess.prototype.spawn = forbidden;
      require('node:module').syncBuiltinESMExports();
    `);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  async function register(directory = catalog, audio = source, audience = "playback-authorized") {
    const args = ["--require", guard, cli,
      "--dir", directory, "--input", audio, "--track", trackId, "--rights", "synthetic",
      "--audience", audience, "--license-ref", "synthetic-fixture-401", "--valid-until", expires, "--cache-seconds", "3600",
    ];
    const result = await new Promise<{ status: number; stdout: string; stderr: string }>((resolve, reject) => {
      execFile(process.execPath, args, {
        cwd: root, encoding: "utf8", timeout: 15_000,
        env: { NODE_ENV: "test", PATH: process.env.PATH, MINING_RENDER_CACHE_DIR: path.join(root, "cache") },
      }, (error, stdout, stderr) => {
        if (error && (typeof error.code !== "number" || error.signal)) reject(error);
        else resolve({ status: Number(error?.code ?? 0), stdout, stderr });
      });
    });
    expect(result.status, result.stderr).not.toBe(91);
    return result;
  }

  it("registers the exact local master idempotently without starting a render", async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const done = await register();
      expect(done.status, done.stderr).toBe(0);
      expect(JSON.parse(done.stdout)).toMatchObject({ trackId, sourceSha256: digest, frames });
    }
    const manifest = path.join(catalog, grantName);
    expect(JSON.parse(readFileSync(manifest, "utf8"))).toEqual({
      version: 1, trackId, sourceSha256: digest, frames, rights: "synthetic", licenseRef: "synthetic-fixture-401",
      audience: "playback-authorized", permissions: { render: true, deliver: true, cacheSeconds: 3600 }, validUntil: expires,
    });
    expect(statSync(manifest).mode & 0o077).toBe(0);
    const inputStat = statSync(source);
    expect(statSync(path.join(catalog, waveName))).toMatchObject({ dev: inputStat.dev, ino: inputStat.ino, size: input.length });
    expect(readdirSync(catalog).sort()).toEqual([grantName, waveName].sort());
    expect(readdirSync(path.join(root, "cache"))).toEqual([]);
  });

  it("rejects a different recording or a broader grant for the same track without changing it", async () => {
    const done = await register();
    expect(done.status, done.stderr).toBe(0);
    const manifestPath = path.join(catalog, grantName);
    const firstGrant = readFileSync(manifestPath, "utf8");
    const other = path.join(root, "different-tone.wav");
    writeFileSync(other, localTone(880));
    expect((await register(catalog, other)).status).toBe(1);
    expect((await register(catalog, source, "public")).status).toBe(1);
    expect(readFileSync(manifestPath, "utf8")).toBe(firstGrant);
    expect(readdirSync(catalog).sort()).toEqual([grantName, waveName].sort());
    expect(readdirSync(path.join(root, "cache"))).toEqual([]);
  });

  it("publishes one of two concurrent recordings for the same track and leaves no losing blob", async () => {
    const other = path.join(root, "alternative.wav");
    const secondTone = localTone(880);
    writeFileSync(other, secondTone);
    const results = await Promise.all([register(), register(catalog, other)]);
    expect(results.map(r => r.status).sort()).toEqual([0, 1]);
    const winner = results[0].status === 0 ? source : other;
    const loser = winner === source ? other : source;
    const expected = winner === source ? digest : createHash("sha256").update(secondTone).digest("hex");
    const grant = JSON.parse(readFileSync(path.join(catalog, grantName), "utf8"));
    expect(grant.sourceSha256).toBe(expected);
    expect(readdirSync(catalog).sort()).toEqual([grantName, expected + ".wav"].sort());
    expect(statSync(path.join(catalog, expected + ".wav")).ino).toBe(statSync(winner).ino);
    expect(statSync(loser).nlink).toBe(1);
  });

  it("refuses web-accessible output directories and aliases that resolve into them", async () => {
    const publicDir = path.join(root, "public");
    mkdirSync(publicDir);
    const staticDir = path.join(root, ".next", "static");
    mkdirSync(staticDir, { recursive: true });
    const alias = path.join(root, "looks-private");
    symlinkSync(publicDir, alias);
    for (const directory of [publicDir, staticDir, alias]) {
      const denied = await register(directory);
      expect(denied.status).toBe(1);
      expect(denied.stderr).toContain("private master directory");
    }
    expect(readdirSync(publicDir)).toEqual([]);
    expect(readdirSync(staticDir)).toEqual([]);
  });

  it("does not follow a symbolic link in place of the input master or the track grant", async () => {
    const alias = path.join(root, "linked.wav");
    symlinkSync(source, alias);
    expect((await register(catalog, alias)).status).toBe(1);
    expect(readdirSync(catalog)).toEqual([]);
    const untouched = path.join(root, "existing.json");
    writeFileSync(untouched, "{}");
    symlinkSync(untouched, path.join(catalog, grantName));
    expect((await register()).status).toBe(1);
    expect(readFileSync(untouched, "utf8")).toBe("{}");
    expect(readdirSync(catalog)).toEqual([grantName]);
  });
});
