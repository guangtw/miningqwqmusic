import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const docs = /^(?:[^/]+\.md|docs\/(?:[^/]+\/)*[^/]+\.md)$/;
const stylesheet = /^src\/frontend\/styles\/[^/]+\.css$/;

export const smokePattern = [
  'search, pagination, collection, playback, lyrics, queue and local favorites',
  'play, pause and switching songs fade the audio in and out',
  'search categories, login, cloud sync and logout use the BFF contract',
  'the now-playing page opens with accessible immersive playback controls and lyrics',
  'switching to the classic record player persists and preserves playback',
  'the stage quality menu wakes with the controls and opens by pointer',
  'turns on from the playing song, mixes discoveries and restores the queue on exit',
  'switching pages, opening details and closing the record player leave the dock where it was',
  'mobile navigation stays above the page',
  'Back closes what is on top first',
  'PWA manifest, offline page and application icons are available',
].join('|');

export function browserPlan(paths) {
  if (!paths?.length) return 'full';
  const meaningful = paths.filter(path => !docs.test(path));
  if (!meaningful.length) return 'none';
  if (meaningful.every(path => stylesheet.test(path))) return 'smoke';
  return 'full';
}

function changedFrom(base) {
  if (!/^[a-f0-9]{40}$/.test(base ?? '') || /^0+$/.test(base)) return null;
  try {
    return execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', base, 'HEAD', '--'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).split('\0').filter(Boolean);
  } catch {
    return null;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const output = `coverage=${browserPlan(changedFrom(process.env.CI_BASE_SHA))}\ngrep=${smokePattern}\n`;
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, output);
  else process.stdout.write(output);
}
