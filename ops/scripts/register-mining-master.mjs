// Register one authorized recording. This operator-only command uses no network,
// does not render, and does not make another copy of the audio data.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, open, realpath, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { readMiningMaster } from './render-mining.mjs';

const { values } = parseArgs({
  options: Object.fromEntries(['dir', 'input', 'track', 'rights', 'audience', 'license-ref', 'valid-until', 'cache-seconds']
    .map(name => [name, { type: 'string' }]))
});

async function matchesGrant(manifest, json) {
  let handle;
  try {
    handle = await open(manifest, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 4096 || (await handle.readFile('utf8')) !== json) {
      throw new Error('The track already has a different grant. Review and revoke it before registering a replacement.');
    }
    return true;
  } finally { await handle.close(); }
}

async function register() {
  if (process.platform !== 'linux') throw new Error('Register on the Linux master host');
  const { dir, input, track, rights, audience } = values;
  const licenseRef = values['license-ref']?.trim();
  const validUntil = values['valid-until'];
  const cacheSeconds = Number(values['cache-seconds']);
  if (!dir || !path.isAbsolute(dir) || !input || !/^[0-9]{1,20}$/.test(track ?? '') ||
      !['owned', 'licensed', 'synthetic'].includes(rights) || !['public', 'playback-authorized'].includes(audience) ||
      !licenseRef || licenseRef.length > 512 || !validUntil || !/(Z|[+-]\d\d:\d\d)$/.test(validUntil) ||
      !(Date.parse(validUntil) > Date.now()) || !Number.isSafeInteger(cacheSeconds) || cacheSeconds < 1 || cacheSeconds > 86400) {
    throw new Error('Supply --dir /private/master-dir --input local.wav --track <id> --rights owned|licensed|synthetic ' +
      '--audience public|playback-authorized --license-ref <rights record> --valid-until <ISO timestamp with zone> --cache-seconds <1..86400>.');
  }
  const root = await realpath(dir);
  const siteRoot = fileURLToPath(new URL('../../', import.meta.url));
  const inside = (base, location) => location === base || location.startsWith(base + path.sep);
  for (const base of new Set([siteRoot, process.cwd()])) {
    for (const name of ['public', '.next']) {
      const exposed = path.resolve(base, name);
      const exposedReal = await realpath(exposed).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return exposed;
      });
      if (inside(exposed, path.resolve(dir)) || inside(exposed, root) || inside(exposedReal, root)) {
        throw new Error('Use a private master directory');
      }
    }
  }
  const { frames, sourceSha256 } = await readMiningMaster(input);
  const grant = { version: 1, trackId: track, sourceSha256, frames, rights, licenseRef, audience,
    permissions: { render: true, deliver: true, cacheSeconds }, validUntil: new Date(validUntil).toISOString() };
  const lock = await open(root, constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const acquired = spawnSync('flock', ['-xw', '5', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', lock.fd], timeout: 6000
    });
    if (acquired.status !== 0) throw new Error('Could not acquire the master registration lock');
    await publish(root, input, grant);
  } finally { await lock.close(); }
  console.log(JSON.stringify({ trackId: track, sourceSha256, frames, audience, validUntil: grant.validUntil }));
}

async function publish(root, input, grant) {
  const { trackId, sourceSha256 } = grant;
  const manifest = path.join(root, trackId + '.json');
  const json = JSON.stringify(grant) + '\n';
  // Detect an existing, conflicting recording before linking its source.
  await matchesGrant(manifest, json);
  const blob = path.join(root, sourceSha256 + '.wav');
  let added = false;
  try {
    await link(input, blob);
    added = true;
  } catch (error) {
    if (error.code === 'EXDEV') throw new Error('Use a master directory on the same filesystem as the authorized recording for zero-copy registration.');
    if (error.code !== 'EEXIST') throw error;
  }
  try {
    const info = await lstat(blob);
    if (!info.isFile()) throw new Error('Expected a regular audio file');
    const existing = await readMiningMaster(blob);
    if (existing.sourceSha256 !== sourceSha256) throw new Error('The master changed during registration');

    const staging = path.join(root, '.' + randomUUID() + '.json');
    try {
      await writeFile(staging, json, { flag: 'wx', mode: 0o600 });
      try {
        await link(staging, manifest);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (!await matchesGrant(manifest, json)) throw error;
      }
    } finally { await unlink(staging).catch(e => { if (e.code !== 'ENOENT') throw e; }); }
  } catch (error) {
    if (added) await unlink(blob);
    throw error;
  }
}

register().catch(error => { console.error(error.message); process.exitCode = 1; });
