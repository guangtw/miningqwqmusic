'use strict';
const { createRequire } = require('node:module');
const fs = require('node:fs');
const path = require('node:path');
const { AsyncLocalStorage } = require('node:async_hooks');
const quality = new AsyncLocalStorage();
const losslessLevels = new Set(['lossless', 'hires', 'jyeffect', 'sky', 'dolby', 'vivid', 'jymaster']);
let nativeFlac = false;

function withPlaybackQuality(requestUrl, signal, task) {
  const [pathname, query] = requestUrl.split('?', 2);
  if (pathname !== '/song/url/match' && pathname !== '/song/url/v1') return task();
  const params = new URLSearchParams(query);
  const matched = pathname === '/song/url/match' || params.get('unblock') === 'true';
  const level = params.get('level');
  if (matched && (losslessLevels.has(level) || ['standard', 'higher', 'exhigh'].includes(level))) {
    return quality.run({ level, signal }, task);
  }
  return task();
}

// UNM identifies FLAC from the file signature and reports it as 999000.
// Keep its native URL and CDN checks. A slower lossless offer gets a short
// opportunity to beat a playable MP3 without waiting on a stalled provider.
function preferLossless(attempts) {
  let best;
  let timer;
  let settled = false;
  let release;
  const grace = new Promise(resolve => { release = resolve; });
  const offers = attempts.map(attempt => attempt.then(song => {
    if (!song?.url) throw Error('Empty audio offer');
    if (!best || song.br > best.br) best = song;
    if (song.br === 999000) return song;
    if (!settled) timer ??= setTimeout(() => release(best), 650);
    throw Error('Lossy audio offer');
  }));
  return Promise.race([Promise.any(offers).catch(() => best), grace]).finally(() => {
    settled = true;
    clearTimeout(timer);
  });
}

async function flacDuration(url, signal) {
  const timeout = AbortSignal.timeout(1500);
  const probeSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let reader;
  try {
    const response = await fetch(url, { headers: { Range: 'bytes=0-41' }, signal: probeSignal });
    reader = response.body?.getReader();
    if (!reader || !response.ok) return;
    const prefix = Buffer.alloc(42);
    let offset = 0;
    while (offset < prefix.length) {
      const { value, done } = await reader.read();
      if (done) return;
      const part = value.subarray(0, prefix.length - offset);
      prefix.set(part, offset);
      offset += part.length;
    }
    if (prefix.toString('ascii', 0, 4) !== 'fLaC' || (prefix[4] & 127) !== 0 || prefix.readUIntBE(5, 3) !== 34) return;
    const rate = prefix.readUIntBE(18, 3) >>> 4;
    const samples = (prefix[21] & 15) * 0x100000000 + prefix.readUInt32BE(22);
    if (rate && samples) return 1000 * samples / rate;
  } catch { signal?.throwIfAborted(); }
  finally { await reader?.cancel().catch(() => {}); }
}

async function fullSize(song, durationMs, signal) {
  if (song?.br === 999000 && durationMs > 0) {
    const measured = await flacDuration(song.url, signal);
    if (measured !== undefined) {
      const tolerance = Math.max(2000, Math.min(5000, durationMs * 0.02));
      if (Math.abs(measured - durationMs) > tolerance) throw Error('FLAC duration mismatch');
    }
  }
  // UNM uses 999000 as a FLAC marker. It is not a measured bitrate.
  if (durationMs > 0 && song?.size > 0) {
    const floor = song.br === 999000 ? 48000 : Math.max(48000, (song.br || 0) * 0.4);
    if (song.size < (durationMs / 1000) * floor / 8) throw Error('Incomplete audio offer');
  }
  return song;
}

function matchWithQuality(match, find) {
  return async (id, sources, data) => {
    const request = quality.getStore();
    if (!losslessLevels.has(request?.level) || !sources?.length) return match(id, sources, data);
    request.signal?.throwIfAborted();
    const info = await find(id, data);
    // Supplying the catalog data avoids concurrent detail reads and prevents a
    // direct-ID provider's cached low-tier URL from winning a high-tier request.
    const best = await preferLossless(sources.map(source =>
      match(id, [source], info).then(song => fullSize(song, info.duration, request.signal))));
    request.signal?.throwIfAborted();
    if (best) return best;
    // Some providers have full MP3 audio only. Retry the existing native race
    // with its normal format preference and already-resolved catalog metadata.
    return quality.run(undefined, () => match(id, sources, info).then(song => fullSize(song, info.duration, request.signal)));
  };
}

// The Enhanced byfuns plugin uses the NetEase ID but hardcodes "lossless".
// Its same endpoint also accepts higher tiers. Keep the plugin's original
// full lossless lookup when a requested tier is unavailable.
function nativeCdnLocation(response) {
  const location = response.headers?.location ?? response.data?.url ?? response.data;
  if (typeof location !== 'string' || !/^https?:\/\//i.test(location.trim())) return;
  const url = new URL(location.trim());
  if (url.hostname.endsWith('.music.126.net')) return url.href;
}

function byfunsWithQuality(original, http) {
  return async id => {
    const request = quality.getStore();
    // byfuns explicitly accepts only standard/higher/exhigh/lossless/hires.
    // The BFF has already asked the native API for spatial and master editions.
    const level = ['jyeffect', 'sky', 'dolby', 'vivid', 'jymaster'].includes(request?.level) ? 'hires' : request?.level;
    if (level && level !== 'lossless' && process.env.DISABLE_FLAC !== 'true') {
      try {
        const response = await http.get('https://api.byfuns.top/1/', {
          params: { id, level }, maxRedirects: 0, timeout: 2000,
          signal: request.signal, validateStatus: status => status >= 200 && status < 400
        });
        const url = nativeCdnLocation(response);
        if (url) return url;
      } catch { request.signal?.throwIfAborted(); }
    }
    return original(id);
  };
}

function qijieyaWithQuality(original, http) {
  return async id => {
    const request = quality.getStore();
    if (losslessLevels.has(request?.level) && process.env.DISABLE_FLAC !== 'true') {
      try {
        const response = await http.get('https://api.qijieya.cn/meting/', {
          params: { type: 'url', id, br: 2000 }, maxRedirects: 0, timeout: 2000,
          signal: request.signal, validateStatus: status => status >= 200 && status < 400
        });
        const url = nativeCdnLocation(response);
        if (url) return url;
      } catch { request.signal?.throwIfAborted(); }
    }
    return original(id);
  };
}

// Keep version words (Live, 伴奏, DJ, 3D环绕版...) when comparing titles.
function text(value) {
  return typeof value === 'string' ? value.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ') : '';
}

function credits(song) {
  return (song.artists ?? []).map(artist => text(artist.name)).sort();
}

function sameArtists(expected, actual, sameAlbum) {
  if (!expected.length || expected.length !== actual.length || expected.includes('')) return false;
  if (expected.every((name, i) => name === actual[i])) return true;
  // Kuwo can put a stage name and real name in ONE artist field, e.g.
  // 隔壁老樊_樊凯杰. Only accept that weaker credit with corroborating album.
  return sameAlbum && expected.length === 1 && actual[0].split('_').map(text).includes(expected[0]);
}

// Catalogs sometimes put the edition on the album and leave the song title bare.
const alternateAlbum = /演唱会|现场版|现场录音|伴奏版|混音版|重制版|环绕版|\b(?:live|remix|instrumental|remaster(?:ed)?|karaoke)\b/u;

function selectRecording(list, info) {
  const title = text(info.name);
  if (!title || !(info.duration > 0)) return;
  const artists = credits(info);
  const album = text(info.album?.name);
  const tolerance = Math.max(2000, Math.min(5000, info.duration * 0.02));
  let best;
  let bestAlbum = false;
  let bestDelta = Infinity;
  for (const song of list) {
    if (text(song.name) !== title || !(song.duration > 0)) continue;
    const delta = Math.abs(song.duration - info.duration);
    const candidateAlbum = text(song.album?.name);
    const sameAlbum = Boolean(album && candidateAlbum === album);
    if (album && candidateAlbum && !sameAlbum && (alternateAlbum.test(album) || alternateAlbum.test(candidateAlbum))) continue;
    if (delta > tolerance || !sameArtists(artists, credits(song), sameAlbum)) continue;
    if (!best || (sameAlbum && !bestAlbum) || (sameAlbum === bestAlbum && delta < bestDelta)) {
      best = song;
      bestAlbum = sameAlbum;
      bestDelta = delta;
    }
  }
  return best;
}

// Install before Enhanced loads its provider modules. Direct-ID providers only
// use the native FLAC flag. All search providers share the selector export.
function install(root = process.cwd()) {
  const entry = path.join(root, 'module', 'song_url_v1.js');
  if (!fs.existsSync(entry)) return false; // NODE_OPTIONS can also reach the PM2 CLI.
  const api = createRequire(entry);
  api('dotenv').config({ quiet: true });
  const utils = createRequire(api.resolve('@neteasecloudmusicapienhanced/unblockmusic-utils'));
  const matchFile = utils.resolve('@unblockneteasemusic/server');
  const unm = createRequire(matchFile);
  const selectFile = unm.resolve('./select');
  const nativeSelect = require(selectFile);
  if (nativeSelect === selectRecording) return true;
  if (require.cache[matchFile]) throw Error('UNM was loaded before the recording selector');
  nativeFlac = nativeSelect.ENABLE_FLAC;
  require.cache[selectFile].exports = selectRecording;
  const byfunsFile = utils.resolve('./modules/byfuns');
  const provider = require(byfunsFile);
  if (typeof provider.byfuns !== 'function') throw Error('Unsupported byfuns module');
  provider.byfuns = byfunsWithQuality(provider.byfuns, createRequire(byfunsFile)('axios'));
  const qijieyaFile = utils.resolve('./modules/qijieya');
  const qijieyaProvider = require(qijieyaFile);
  if (typeof qijieyaProvider.qijieya !== 'function') throw Error('Unsupported qijieya module');
  qijieyaProvider.qijieya = qijieyaWithQuality(qijieyaProvider.qijieya, createRequire(qijieyaFile)('axios'));
  const match = require(matchFile);
  require.cache[matchFile].exports = matchWithQuality(match, unm('./find'));
  return true;
}

Object.defineProperty(selectRecording, 'ENABLE_FLAC', { get: () => losslessLevels.has(quality.getStore()?.level) || nativeFlac });
module.exports = Object.assign(selectRecording, { install, withPlaybackQuality, matchWithQuality, byfunsWithQuality, qijieyaWithQuality });

if (require.main === module && !install()) throw Error('Enhanced API root unavailable');
