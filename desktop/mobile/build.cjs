const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');
const root = path.resolve(__dirname, '../..');
const android = process.argv[2] === 'android';
const assets = android ? path.join(root, 'desktop/android/app/build/generated/mobile') : path.resolve(process.argv[3]);
fs.mkdirSync(assets, { recursive: true });
function bundle(entry) {
  return esbuild.buildSync({ entryPoints: [path.join(__dirname, entry)], bundle: true, write: false,
    target: ['chrome89'], jsx: 'automatic', minify: true, charset: 'utf8', legalComments: 'none',
    define: { 'process.env.NODE_ENV': '"production"' } }).outputFiles[0].text;
}
fs.writeFileSync(path.join(assets, 'mobile-settings.js'), bundle('settings.tsx'));
if (android) {
  const tokens = fs.readFileSync(path.join(root, 'src/frontend/styles/tokens.css'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, 'overlay.html'), 'utf8')
    .replace('/* shared styles */', () => tokens).replace('/* shared player */', () => bundle('overlay.tsx').replace(/<\/script/gi, '<\\/script'));
  fs.writeFileSync(path.join(assets, 'lyric-window.html'), html);
}
