const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const app = path.resolve(__dirname, '..');
const repository = path.resolve(app, '../..');
const web = path.resolve(process.env.ECHO_WEB_REPO ||
  (fs.existsSync(path.join(repository, 'src/frontend')) ? repository : path.resolve(app, '../MiningQwQMusic')));
const requireWeb = createRequire(path.join(web, 'package.json'));
const frontend = path.join(web, 'src/frontend');
const esbuild = requireWeb('esbuild');

async function bundlePage(entry, styles, mediaSource) {
  const replacements = new Map(Object.entries({
    'player/createAudio': 'native-audio.ts',
    'api/music': 'device-music.ts',
    'config/site': 'device-config.ts',
    'lib/artwork': 'device-artwork.ts',
  }).map(([source, target]) => [path.join(frontend, source), path.join(__dirname, target)]));
  if (entry === 'SavedPlayer.tsx') {
    replacements.set(path.join(frontend, 'player/player'), path.join(__dirname, 'saved-playback.ts'));
  }
  const bundle = await esbuild.build({
    entryPoints: [path.join(__dirname, entry)], bundle: true, write: false,
    jsx: 'automatic', minify: true, legalComments: 'none', charset: 'utf8',
    alias: { 'record-store': frontend, '@': web }, nodePaths: [path.join(web, 'node_modules')],
    define: { 'process.env.NODE_ENV': '"production"', 'process.env.NEXT_PUBLIC_HARMONY_DEVICE_LIBRARY': '"1"', 'process.env': '{}' },
    plugins: [{ name: 'device-media', setup(build) {
      build.onResolve({ filter: /^\./ }, args => {
        const target = replacements.get(path.resolve(args.resolveDir, args.path));
        if (target) return { path: target };
        // The local build removes the only render path into the online comments panel.
        if (path.resolve(args.resolveDir, args.path) === path.join(frontend, 'components/Comments')) {
          return { path: path.join(frontend, 'components/Comments.tsx'), sideEffects: false };
        }
      });
    } }],
  });
  const { minify } = requireWeb('next/dist/compiled/terser');
  const { code } = await minify(bundle.outputFiles[0].text, { compress: { passes: 3 }, mangle: true, format: { comments: false } });
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>Mining 唱片行</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; font-src data:; img-src data:; media-src ${mediaSource}; connect-src 'none'; base-uri 'none'; form-action 'none'">
<style>${styles}</style></head><body><div id="root"></div><script>${code.replace(/<\/script/gi, '<\\/script')}</script></body></html>`;
  const visible = html.replace(/\\u([a-f0-9]{4})/gi, (_, code) => String.fromCharCode(parseInt(code, 16))).replace(/\\\./g, '.');
  const hosts = [...visible.matchAll(/https?:\/\/([a-z0-9.-]+)/gi)].map(match => match[1].toLowerCase());
  const allowed = new Set(['www.w3.org', 'reactjs.org', 'react.dev']);
  if (entry === 'SavedPlayer.tsx') allowed.add(new URL(mediaSource).hostname);
  if (hosts.some(host => !allowed.has(host)) || /网易|netease|music\.163|126\.net|\/api\/(music|account)\//i.test(visible)) {
    throw Error('Offline frontend contains an unexpected service reference');
  }
  const filename = entry === 'LocalPlayer.tsx' ? 'local.html' : 'saved.html';
  const output = path.join(app, 'entry/src/main/resources/rawfile', filename);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, html);
}
async function build() {
  const bank = JSON.parse(fs.readFileSync(path.join(web, 'public/audio/mining-kernels.json'), 'utf8'))['48000'];
  const raw = path.join(app, 'entry/src/main/resources/rawfile');
  fs.mkdirSync(raw, { recursive: true });
  fs.copyFileSync(path.join(web, 'public/audio/mining-kernels.NOTICE.txt'), path.join(raw, 'mining_kernels_notice.txt'));
  fs.writeFileSync(path.join(raw, 'mining_kernels.bin'), Buffer.concat(bank.map(value => Buffer.from(value, 'base64'))));
  const layout = fs.readFileSync(path.join(web, 'app/layout.tsx'), 'utf8');
  const styles = [...layout.matchAll(/^import "(@fontsource[^"]+|@\/src\/frontend\/styles\/[^"]+)";/gm)]
    .map(([, name]) => name)
    // The device library uses the classic turntable and its own sidebar navigation.
    .filter(name => !name.endsWith('/refresh.css') && !name.endsWith('/immersive.css'))
    .map(name => '@import ' + JSON.stringify(name) + ';').join('\n');
  const css = await esbuild.build({
    stdin: { contents: styles, resolveDir: web, loader: 'css' }, alias: { '@': web },
    loader: { '.woff': 'dataurl', '.woff2': 'dataurl' }, bundle: true, minify: true,
    write: false, legalComments: 'none', logOverride: { 'css-syntax-error': 'warning' },
  });
  if (!styles.includes('motion.css')) throw Error('Missing shared animation styles');
  const sharedStyles = css.outputFiles[0].text;
  await bundlePage('LocalPlayer.tsx', sharedStyles, "'none'");
  await bundlePage('SavedPlayer.tsx', sharedStyles, 'https://echo.miningqwq.cn/__mining_offline_media/');
}
build().catch(error => { console.error(error); process.exitCode = 1; });
