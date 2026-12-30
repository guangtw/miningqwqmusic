const { createHash, randomBytes, randomInt } = require('node:crypto');
const { readFileSync, existsSync } = require('node:fs');
const { spawn } = require('node:child_process');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const [origin, loginRoot] = process.argv.slice(2);
if (!/^https:\/\/echo\.miningqwq\.cn$|^http:\/\/127\.0\.0\.1:\d+$/.test(origin) ||
    !loginRoot?.startsWith('/www/wwwroot/miningqwqlogin-releases/')) throw Error('Explicit QA target required');
const database = readFileSync(loginRoot + '/.env', 'utf8').match(/^DATABASE_URL=(.*)$/m)?.[1];
if (!database) throw Error('QA database unavailable');
process.env.DATABASE_URL = database.trim().replace(/^['"]|['"]$/g, '');
const { PrismaClient } = require(loginRoot + '/node_modules/@prisma/client');
const db = new PrismaClient();
const users = [];
const limit = AbortSignal.timeout(50_000);
const seekSecond = 28;

async function listener(id) {
  const token = randomBytes(48).toString('base64url');
  const expiresAt = new Date(Date.now() + 180000);
  const email = 'mining-stream-' + randomBytes(10).toString('hex') + '@example.test';
  const user = await db.user.create({ data: { email, passwordHash: 'unusable-test-password',
    sessions: { create: { refreshTokenHash: createHash('sha256').update(token).digest('hex'), expiresAt } },
    playbackAuthorization: { create: { source: 'manual', status: 'active', membershipKind: 'timed',
      memberNumber: 1000000000 + randomInt(100000000), expiresAt } } }, select: { id: true, email: true } });
  users.push(user);
  return { id, cookie: 'mqm_refresh_token=' + token };
}

async function coldSeek(url, headers, durationMs) {
  const second = Math.floor(durationMs * .65 / 1000);
  const frame = Math.min(Math.round(durationMs * 48), (second + 1) * 48000);
  const start = performance.now();
  let response;
  do {
    response = await fetch(url + '?seekFrame=' + frame, { method: 'HEAD', headers, signal: limit });
  } while (response.status === 202);
  if (response.status !== 204) throw Error('Cold seek preparation failed');
  const pos = 44 + second * 288000;
  const audio = await fetch(url.replace(/\.flac$/, '.wav'), {
    headers: { ...headers, range: 'bytes=' + pos + '-' + (pos + 287999) }, signal: limit
  });
  const pcm = Buffer.from(await audio.arrayBuffer());
  if (audio.status !== 206 || pcm.length !== 288000 ||
      !audio.headers.get('content-range')?.startsWith('bytes ' + pos + '-')) throw Error('Missing cold seek range');
  return { second, seekMs: Math.round(performance.now() - start) };
}

async function listen({ id, cookie }, start) {
  const headers = { cookie };
  const descriptor = await fetch(origin + '/api/music/track/' + id + '/mining?eq=1', { headers, signal: limit });
  const { data } = await descriptor.json();
  if (!descriptor.ok || data?.renderVersion !== 'mining-session-flac-v1' || !data.eq || data.trackId !== id ||
      data.transientBuffer !== true || !(data.playbackUntil > Date.now()))
    throw Error('Cloud selection failed for ' + id + ' (' + descriptor.status + ')');
  const readyMs = Math.round(performance.now() - start);
  const url = origin + data.url;
  const stop = new AbortController();
  const signal = AbortSignal.any([limit, stop.signal]);
  const media = await fetch(url, { headers: { ...headers, range: 'bytes=0-' }, signal });
  if (!media.ok || media.headers.get('content-type') !== 'audio/flac') throw Error('Missing FLAC response');
  const codec = existsSync('/usr/local/libexec/mining-cloud/ffmpeg') ? '/usr/local/libexec/mining-cloud/ffmpeg' : 'ffmpeg';
  const decoder = spawn(codec, ['-v', 'error', '-threads', '1', '-probesize', '32768', '-analyzeduration', '0',
    '-f', 'flac', '-i', 'pipe:0', '-t', '30', '-f', 's24le', '-ar', '48000', '-ac', '2', 'pipe:1'], { stdio: ['pipe', 'pipe', 'ignore'] });
  const finished = new Promise((resolve, reject) => { decoder.on('error', reject); decoder.on('close', c => c === 0 ? resolve() : reject(Error('Decoder failed'))); });
  // Capture a small slice at a real early-disconnect offset. A resumed read
  // must be byte-identical and cannot wait for the remainder of the track.
  const offset = 306770, sample = Buffer.alloc(8192);
  let delivered = 0, resume;
  async function verifyResume() {
    const then = performance.now();
    const retry = await fetch(url, { headers: { ...headers, range: 'bytes=' + offset + '-' + (offset + sample.length - 1) },
      signal: AbortSignal.any([limit, AbortSignal.timeout(5000)]) });
    if (retry.status !== 206 || !sample.equals(Buffer.from(await retry.arrayBuffer())))
      throw Error('Interrupted FLAC did not resume at its original byte offset');
    console.log('MINING_FLAC_RESUME_VERIFIED', id, Math.round(performance.now() - then), 'ms');
  }
  const feeding = pipeline(Readable.fromWeb(media.body), async function* capture(chunks) {
    for await (const chunk of chunks) {
      const from = Math.max(offset, delivered), until = Math.min(offset + sample.length, delivered + chunk.length);
      if (until > from) sample.set(chunk.subarray(from - delivered, until - delivered), from - offset);
      delivered += chunk.length;
      if (!resume && delivered >= offset + sample.length) {
        resume = verifyResume();
        void resume.catch(() => {});
      }
      yield chunk;
    }
  }, decoder.stdin).catch(() => {});
  const cancel = () => decoder.kill();
  limit.addEventListener('abort', cancel, { once: true });
  let audibleMs = null, bytes = 0, seek;
  const probeAt = seekSecond * 288000;
  const probe = Buffer.alloc(9600);
  try {
    for await (const pcm of decoder.stdout) {
      const from = Math.max(bytes, probeAt);
      const to = Math.min(bytes + pcm.length, probeAt + probe.length);
      if (to > from) pcm.copy(probe, from - probeAt, from - bytes, to - bytes);
      bytes += pcm.length;
      for (let i = 0; audibleMs === null && i + 2 < pcm.length; i += 3) {
        if (Math.abs(pcm.readIntLE(i, 3)) >= 2048) audibleMs = Math.round(performance.now() - start);
      }
      if (audibleMs !== null && !seek) {
        seek = coldSeek(url, headers, data.durationMs);
        void seek.catch(() => {});
      }
    }
    await finished;
  } finally { stop.abort(); decoder.kill(); await feeding; limit.removeEventListener('abort', cancel); }
  if (audibleMs === null || bytes !== 30 * 288000) throw Error('Missing thirty decoded seconds for ' + id);
  const decoded30Ms = Math.round(performance.now() - start);
  const deep = await seek;
  if (!deep) throw Error("Cold seek was not exercised");
  if (!resume) throw Error('Missing early FLAC resume sample');
  await resume;
  return { id, ...deep, readyMs, audibleMs, decoded30Ms, decodedSeconds: bytes / 288000, probe, url, cookie };
}

(async () => {
  try {
    const group = [];
    for (const id of ['1926623288', '108485', '1365221826']) group.push(await listener(id));
    const start = performance.now();
    const results = await Promise.allSettled(group.map(user => listen(user, start)));
    for (const result of results) {
      if (result.status === 'fulfilled') {
        const { id, readyMs, audibleMs, decoded30Ms, decodedSeconds, second, seekMs } = result.value;
        console.log('MINING_FIRST_AUDIO', JSON.stringify({ id, readyMs, audibleMs, decoded30Ms, decodedSeconds, second, seekMs }));
      }
    }
    for (const result of results) if (result.status === 'rejected') throw result.reason;
    const first = results[0].value;
    const wave = first.url.replace(/\.flac$/, '.wav');
    const probe = await fetch(wave, { headers: { cookie: first.cookie, range: 'bytes=0-1' }, signal: limit });
    if (probe.status !== 206 || !/^bytes 0-1\/[1-9]\d+$/.test(probe.headers.get('content-range')) ||
        Buffer.from(await probe.arrayBuffer()).toString('ascii') !== 'RI') throw Error('Invalid iOS two-byte Mining probe');
    console.log('MINING_IOS_RANGE_VERIFIED');
    const targetFrame = seekSecond * 48000;
    const readinessUrl = first.url + '?seekFrame=' + targetFrame;
    const readiness = await fetch(readinessUrl, { method: 'HEAD', headers: { cookie: first.cookie }, signal: limit });
    const frames = Number(readiness.headers.get('X-Mining-Rendered-Frames'));
    if (readiness.status !== 204 || !Number.isSafeInteger(frames) || frames < targetFrame) {
      throw Error('Already decoded seek position was not available');
    }
    const at = 44 + seekSecond * 288000;
    const slice = await fetch(wave, { headers: { cookie: first.cookie, range: 'bytes=' + at + '-' + (at + first.probe.length - 1) }, signal: limit });
    if (slice.status !== 206 || !first.probe.equals(Buffer.from(await slice.arrayBuffer()))) throw Error('Lossless seek differs from continuous output');
    for (const url of [first.url, wave, readinessUrl]) for (const headers of [{}, { cookie: group[1].cookie }]) {
      const denied = await fetch(url, { method: 'HEAD', headers, signal: limit });
      if (denied.status !== 404) throw Error('Audio crossed session boundary');
    }
    // Opening a second web tab refreshes the same browser session. A new
    // range must work with its replacement cookie, not the revoked one.
    const refresh = await fetch(origin + '/api/account/auth/refresh', {
      method: 'POST', headers: { cookie: first.cookie }, signal: limit
    });
    const replacement = refresh.headers.getSetCookie().find(line => line.startsWith('mqm_refresh_token='))?.split(';')[0];
    if (!refresh.ok || (await refresh.json()).code !== 0 || !replacement || replacement === first.cookie) throw Error('Mining QA refresh failed');
    const stale = await fetch(first.url, { method: 'HEAD', headers: { cookie: first.cookie }, signal: limit });
    first.cookie = replacement;
    const resumed = await fetch(wave, { headers: { cookie: replacement, range: 'bytes=' + at + '-' + (at + first.probe.length - 1) }, signal: limit });
    if (stale.status !== 404 || resumed.status !== 206 || !first.probe.equals(Buffer.from(await resumed.arrayBuffer()))) {
      throw Error('Mining session did not survive browser renewal safely');
    }
    console.log('MINING_WEB_RENEWAL_VERIFIED');
    for (const { value } of results) await fetch(value.url, { method: 'DELETE', headers: { cookie: value.cookie }, signal: limit });
    if (results.some(r => r.value.audibleMs > 8000)) throw Error('Three-listener cold start exceeded eight seconds');
  } finally {
    for (const { id, email } of users) await db.user.deleteMany({ where: { id, email } });
    await db.$disconnect();
  }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
