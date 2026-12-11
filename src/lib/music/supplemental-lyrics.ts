import { sourceWords } from '../lyrics';
import { inflateSync } from 'node:zlib';
import type { LyricLine, Track, TrackLyric } from '@/src/types/music';
import { neteaseLyricTimeline } from './netease-lyrics';
import { MusicRequestCoordinator } from './request-coordinator';
import { requestContext } from './request-context';

const cache = new MusicRequestCoordinator();
const keyOf = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{Z}\s]/gu, '');
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const MAX_BYTES = 512 * 1024;

// External lookups contain only public catalog information. Keep account request headers on their original host.
async function read(url: URL, signal: AbortSignal) {
  const response = await fetch(url, { signal, redirect: 'error', cache: 'no-store' });
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > MAX_BYTES) {
    await response.body?.cancel();
    return '';
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_BYTES) { await reader.cancel(); return ''; }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function decodeKaraoke(content: string): LyricLine[] {
  const bytes = Buffer.from(content, 'base64');
  if (bytes.toString('ascii', 0, 4) !== 'krc1') return [];
  const key = [0x40, 0x47, 0x61, 0x77, 0x5e, 0x32, 0x74, 0x47, 0x51, 0x36, 0x31, 0x2d, 0xce, 0xd2, 0x6e, 0x69];
  const compressed = bytes.subarray(4);
  for (let i = 0; i < compressed.length; i++) compressed[i] ^= key[i % key.length];
  const rows = inflateSync(compressed, { maxOutputLength: MAX_BYTES }).toString('utf8').split(/\r?\n/);
  const result: LyricLine[] = [];
  for (const row of rows) {
    const header = /^\[(\d+),(\d+)\]/.exec(row);
    if (!header) continue;
    const timeMs = Number(header[1]);
    const words = Array.from(row.slice(header[0].length).matchAll(/<(\d+),(\d+),\d+>([^<]*)/g), match => ({
      text: match[3], startMs: timeMs + Number(match[1]), endMs: timeMs + Number(match[1]) + Number(match[2]),
    }));
    if (!words.length || words.some((word, i) => word.endMs > timeMs + Number(header[2]) + 100 ||
      (i > 0 && word.startMs < words[i - 1].startMs))) continue;
    result.push({ timeMs, text: words.map(word => word.text).join(''), words });
  }
  return result;
}

// Match on the continuous sung text: providers often split one phrase into two rows
// or join short lines. Only accept matches beginning and ending on real timed words.
export function mergeWordTimings(original: LyricLine[], timed: LyricLine[]): LyricLine[] {
  if (original.length > 4000 || timed.length > 4000) return original;
  const words = timed.flatMap(line => line.words ?? []).filter(word => keyOf(word.text));
  if (!words.length || words.length > 25000) return original;
  const starts = new Map<number, number>();
  let sung = '';
  for (const [index, word] of words.entries()) {
    starts.set(sung.length, index);
    sung += keyOf(word.text);
  }
  starts.set(sung.length, words.length);
  const phrases = original.map(line => {
    const key = keyOf(line.text);
    const found: { first: number; end: number; delta: number }[] = [];
    if (!key || line.timeMs <= 0) return found;
    for (let pos = sung.indexOf(key); pos >= 0; pos = sung.indexOf(key, pos + key.length)) {
      const first = starts.get(pos), end = starts.get(pos + key.length);
      if (first === undefined || end === undefined) continue;
      const delta = line.timeMs - words[first].startMs;
      if (Math.abs(delta) <= 3500) found.push({ first, end, delta });
    }
    return found;
  });
  const anchors = phrases.flatMap((hits, i) => hits.length === 1 && keyOf(original[i].text).length >= 3 ? [hits[0].delta] : []);
  if (anchors.length < 3) return original;
  const shift = median(anchors);
  if (Math.abs(shift) > 3000 || anchors.filter(delta => Math.abs(delta - shift) <= 600).length < Math.max(3, anchors.length * 0.65)) return original;
  const matches = phrases.map(hits => hits.filter(hit => Math.abs(hit.delta - shift) <= 850));
  const uses = new Uint16Array(words.length);
  for (const hits of matches) if (hits.length === 1) for (let i = hits[0].first; i < hits[0].end; i++) uses[i]++;
  return original.map((line, i) => {
    if (sourceWords(line) || matches[i].length !== 1) return line;
    const { first, end } = matches[i][0];
    if (uses.subarray(first, end).some(count => count > 1)) return line;
    const matched = words.slice(first, end);
    if (matched[0].startMs + shift < line.timeMs - 600 ||
      matched.at(-1)!.endMs + shift > (original[i + 1]?.timeMs ?? Infinity) + 600 ||
      matched.some((word, n) => n > 0 && word.startMs < matched[n - 1].startMs)) return line;
    // Preserve catalog spacing, punctuation and line breaks in the shared renderer.
    const pieces = [...line.text];
    let cursor = 0;
    const aligned = matched.map((word, index) => {
      const start = cursor;
      let length = 0;
      while (cursor < pieces.length && length < keyOf(word.text).length) length += keyOf(pieces[cursor++]).length;
      if (index === matched.length - 1) cursor = pieces.length;
      return { text: pieces.slice(start, cursor).join(''), startMs: Math.max(0, word.startMs + shift), endMs: Math.max(0, word.endMs + shift) };
    });
    return { ...line, words: aligned };
  });
}

type Candidate = { id: string; accesskey: string; song: string; singer: string; duration: number };
async function karaoke(track: Track, signal: AbortSignal) {
  if (!track.artists.length || !track.durationMs) return [];
  const artist = track.artists[0].name;
  const aliases = artist.split(/[()（）]/u).map(name => name.trim()).filter(Boolean);
  const url = new URL('https://lyrics.kugou.com/search');
  url.search = new URLSearchParams({ ver: '1', man: 'yes', client: 'pc', keyword: aliases.at(-1) + ' - ' + track.name, duration: String(track.durationMs) }).toString();
  const data = JSON.parse(await read(url, signal));
  const candidates: Candidate[] = Array.isArray(data.candidates) ? data.candidates : [];
  const match = candidates.filter(row => typeof row.song === 'string' && typeof row.singer === 'string' &&
    keyOf(row.song) === keyOf(track.name) && [artist, ...aliases].some(name => keyOf(row.singer) === keyOf(name)) &&
    Math.abs(Number(row.duration) - track.durationMs) <= 1200 && /^\d+$/.test(row.id) && typeof row.accesskey === 'string'
  ).sort((a, b) => Math.abs(a.duration - track.durationMs) - Math.abs(b.duration - track.durationMs))[0];
  if (!match) return [];
  const download = new URL('https://lyrics.kugou.com/download');
  download.search = new URLSearchParams({ ver: '1', client: 'pc', id: match.id, accesskey: match.accesskey, fmt: 'krc', charset: 'utf8' }).toString();
  const file = JSON.parse(await read(download, signal));
  return typeof file.content === 'string' ? decodeKaraoke(file.content) : [];
}

export async function supplementLyrics(lyric: TrackLyric, detail: () => Promise<Track>): Promise<TrackLyric> {
  const need = lyric.lines.filter(line => line.timeMs > 0 && !sourceWords(line) && !/[:：]/.test(line.text));
  if (need.length < 3 || !/^\d{1,20}$/.test(lyric.trackId)) return lyric;
  const rows = await cache.share('lyric:' + lyric.trackId, async () => {
    const timeout = AbortSignal.timeout(4500);
    const parent = requestContext()?.signal;
    const signal = parent ? AbortSignal.any([parent, timeout]) : timeout;
    // AMLL indexes hand-timed lyrics by the exact NetEase recording ID.
    const community = read(new URL('https://raw.githubusercontent.com/amll-dev/amll-ttml-db/main/ncm-lyrics/' + lyric.trackId + '.yrc'), signal)
      .then(raw => neteaseLyricTimeline('', raw).lines).catch(() => []);
    const alternative = detail().then(track => track.id === lyric.trackId ? karaoke(track, signal) : []).catch(() => []);
    // A delayed catalog lookup must not hold the original lyrics past the optional lookup deadline.
    let expire: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([Promise.all([community, alternative]),
        new Promise<LyricLine[][]>(resolve => { expire = setTimeout(() => resolve([]), 4700); })]);
    } finally { clearTimeout(expire); }
  }, 900000).catch(() => []);
  let lines = lyric.lines;
  for (const row of rows) if (row.length) lines = mergeWordTimings(lines, row);
  return { ...lyric, lines };
}
