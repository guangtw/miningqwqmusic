#!/usr/bin/env node
// Publish one publicly distributable recording to the private, write-once catalog.
// Point --receipt at JSON stdout from render-mining.mjs. HTTP never invokes this.
import { constants, createReadStream } from 'node:fs';
import { copyFile, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: Object.fromEntries(['dir', 'track', 'rights', 'audience', 'wav', 'receipt'].map(k => [k, { type: 'string' }]))
});

async function digest(filename) {
  const hash = createHash('sha256');
  for await (const block of createReadStream(filename)) hash.update(block);
  return hash.digest('hex');
}

async function existing(file) {
  try { return await lstat(file); } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

async function publish() {
  const { dir, track, rights, audience, wav, receipt } = values;
  if (!dir || !path.isAbsolute(dir) || !/^[0-9]{1,20}$/.test(track ?? '') ||
      !['owned', 'synthetic'].includes(rights) || audience !== 'public' || !wav || !receipt) {
    throw new Error('Required: --dir /private/catalog --track <numeric-id> --rights owned|synthetic --audience public --wav <file> --receipt <render-json>');
  }
  const root = await realpath(dir);
  for (const name of ['public', '.next/static']) {
    if (root === path.resolve(name) || root.startsWith(path.resolve(name) + path.sep)) throw new Error('Use a non-public catalog directory');
  }
  const receiptStat = await lstat(receipt);
  if (!receiptStat.isFile() || receiptStat.size > 16384) throw new Error('Invalid local render receipt');
  const { version, eq, frames, bytes, sha256, sourceSha256 } = JSON.parse(await readFile(receipt, 'utf8'));
  const source = await lstat(wav);
  if (version !== 'mining-b-48k-v1' || typeof eq !== 'boolean' ||
      ![sha256, sourceSha256].every(value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)) ||
      !Number.isSafeInteger(frames) || frames < 1 || frames > 48000 * 480 ||
      bytes !== 44 + frames * 6 || !source.isFile() || source.size !== bytes) {
    throw new Error('Unrecognized render receipt or WAV size');
  }
  const grant = { version, trackId: track, eq, rights, audience, frames, sha256, sourceSha256 };
  const descriptor = path.join(root, track + '-' + Number(eq) + '.json');
  const blob = path.join(root, sha256 + '.wav');
  const lock = path.join(root, '.publish-lock');
  await mkdir(lock, { mode: 0o700 }); // A second writer fails fast, including after an unclean shutdown.
  let tmp;
  try {
    const sibling = path.join(root, track + '-' + Number(!eq) + '.json');
    const alternate = await existing(sibling);
    if (alternate) {
      if (!alternate.isFile() || alternate.size > 4096) throw new Error('Invalid alternate EQ grant');
      const other = JSON.parse(await readFile(sibling, 'utf8'));
      if (other.trackId !== track || other.eq !== !eq || other.sourceSha256 !== sourceSha256 || other.frames !== frames) {
        throw new Error('Both EQ variants must use the same source recording and timeline');
      }
    }
    const prior = await existing(descriptor);
    if (prior) {
      if (!prior.isFile() || prior.size > 4096) throw new Error('Invalid existing grant');
      const stored = JSON.parse(await readFile(descriptor, 'utf8'));
      if (!Object.entries(grant).every(([k, v]) => stored[k] === v)) throw new Error('Track/EQ already published with a different grant; withdraw it explicitly before replacing');
    }
    const present = await existing(blob);
    let used = 0, count = 0;
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (/^[0-9a-f]{64}\.wav$/.test(entry.name)) used += (await lstat(path.join(root, entry.name))).size;
      if (/^[0-9]{1,20}-[01]\.json$/.test(entry.name)) count++;
    }
    if (used + (present ? 0 : bytes) > 4 * 1024 ** 3 || count + (prior ? 0 : 1) > 256) throw new Error('Catalog capacity exceeded');
    tmp = await mkdtemp(path.join(root, '.publish-'));
    if (present) {
      if (!present.isFile() || present.size !== bytes || await digest(blob) !== sha256) throw new Error('Existing catalog WAV fails verification');
    } else {
      const stage = path.join(tmp, 'render.wav');
      await copyFile(wav, stage, constants.COPYFILE_EXCL);
      if (await digest(stage) !== sha256) throw new Error('Rendered WAV digest does not match receipt');
      await link(stage, blob);
    }
    if (!prior) {
      const pending = path.join(tmp, 'grant.json');
      await writeFile(pending, JSON.stringify(grant) + '\n', { flag: 'wx', mode: 0o600 });
      await link(pending, descriptor);
    }
    console.log(JSON.stringify(grant));
  } finally {
    try {
      if (tmp) await rm(tmp, { recursive: true, force: true });
    } finally {
      await rm(lock, { recursive: true });
    }
  }
}

publish().catch(error => { console.error(error.message); process.exitCode = 1; });
