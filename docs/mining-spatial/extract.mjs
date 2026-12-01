import { createHash } from 'node:crypto';
import { readFileSync, mkdirSync, writeFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export const pageSha = '1aa3e2455c1caff526c3f727f1782321801555ed36dd1b24c1409a0b23bb1e0d';

export function extract(path) {
  const bytes = readFileSync(path);
  if (sha256(bytes) !== pageSha) throw Error('This is not the frozen Live-Room-Bass-AB.html');
  const page = bytes.toString('utf8').replaceAll('\r\n', '\n');
  const take = (start, end) => {
    const a = page.indexOf(start);
    const b = page.indexOf(end, a + start.length);
    if (a < 0 || b < 0) throw Error('Missing frozen source boundaries');
    return page.slice(a, b);
  };
  const bank = take('const bank=', 'function kWeight').trim();
  const bankData = JSON.parse(bank.slice('const bank='.length).replace(/;$/, ''));
  const encoded = take('const detectorText=', 'const curves=').trim();
  const worklet = JSON.parse(encoded.slice('const detectorText='.length).replace(/;$/, ''));
  const mixerAt = worklet.indexOf('class AlignedComparison');
  const contourAt = worklet.indexOf('class BassContour');
  const files = {
    'stage-and-contour.js': take('function buildRoomContour', 'const audio='),
    'smart-eq.js': take('const curves=', 'function buildRoomContour'),
    'comparison.js': take('function kWeight', 'const detectorText='),
    'smart-eq.worklet.js': worklet.slice(0, mixerAt),
    'comparison.worklet.js': worklet.slice(mixerAt, contourAt),
    'contour.worklet.js': worklet.slice(contourAt),
  };
  const hashes = Object.fromEntries(Object.entries(files).map(([k,v])=>[k,sha256(v)]));
  hashes['kernel-bank'] = sha256(JSON.stringify(bankData));
  return { bank, worklet, files, hashes };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [path, out] = process.argv.slice(2);
  if (!path) throw Error('Pass the local reference HTML path');
  const { files, hashes } = extract(path);
  if (out) {
    mkdirSync(out, { recursive: true });
    for (const [name, source] of Object.entries(files)) writeFileSync(resolve(realpathSync(out), name), source);
  }
  console.log(JSON.stringify({ pageSha, hashes }, null, 2));
}
