#!/usr/bin/env node
// Release committed source only; never package the developer's .env or SQLite files.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import retention from './release-retention.cjs';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
const flags = new Set();
let resumePath;
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '--resume' && !resumePath && args[i + 1] && !args[i + 1].startsWith('--')) resumePath = path.resolve(args[++i]);
  else if (['--push', '--prepare-only', '--check-only', '--full', '--reuse-local-deps'].includes(arg)) flags.add(arg);
  else throw Error('Unknown or incomplete option: ' + arg);
}
const prepareOnly = flags.has('--prepare-only');
const checkOnly = flags.has('--check-only');
if ((prepareOnly && checkOnly) || (resumePath && (prepareOnly || checkOnly || flags.has('--full') || flags.has('--reuse-local-deps'))) ||
    ((prepareOnly || checkOnly) && flags.has('--push'))) throw Error('Incompatible release options');
const loginRoot = path.resolve(process.env.ECHO_LOGIN_REPO || path.join(root, '../MiningQwQLogin'));
const host = 'aliyun-ai';
const origin = 'https://echo.miningqwq.cn';
const run = (bin, args, cwd = root, options = {}) => execFileSync(bin, args, { cwd, stdio: 'inherit', ...options });
const read = (bin, args, cwd = root) => execFileSync(bin, args, { cwd, encoding: 'utf8' }).trim();
const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const lockHash = file => crypto.createHash('sha256').update(fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')).digest('hex');
const available = (base, names) => names.filter(name => fs.existsSync(path.join(base, name)));
const configs = ['package.json', 'package-lock.json', 'next.config.mjs', 'next-env.d.ts', 'tsconfig.json', 'postcss.config.mjs', '.eslintrc.json'];
const runtime = ['app', 'src', 'public', ...configs];
// Only the music server launches the renderer, on an entitled cache miss.
const musicRuntime = [...runtime, 'instrumentation.ts', 'ops/mining-stream', 'ops/scripts/render-mining.mjs', 'ops/scripts/register-mining-master.mjs'];
const loginRuntime = [...runtime, 'prisma/schema.prisma', 'prisma/migrations', 'scripts'];
const checkFiles = ['tests', 'vitest.config.ts', 'vitest.setup.ts', 'playwright.config.ts'];
const musicTestFixtures = [
  '.gitignore', 'docs/mining-spatial/sha256.json', 'docs/mining-spatial/frozen',
  'desktop/mobile/lyricFrame.ts',
  'desktop/android/app/src/main/assets/android-shell.js',
  'desktop/harmonyos/entry/src/main/ets/pages/WebLayout.ets',
  'desktop/harmonyos/entry/src/main/ets/pages/PlayerBack.ets',
  'desktop/harmonyos/entry/src/main/ets/pages/PlayerMotion.ets',
  'desktop/harmonyos/entry/src/main/ets/player/SiteControls.ets',
  // Keep the legacy public-grant fixture for compatibility tests.
  'ops/scripts/publish-mining-asset.mjs',
];
const releaseIdPattern = /^echo-[0-9]{14}-[a-f0-9]{8}$/;
const commitPattern = /^[a-f0-9]{40}$/;
const shaPattern = /^[a-f0-9]{64}$/;
const styleSmokeTests = [
  'search, pagination, collection, playback, lyrics, queue and local favorites',
  'the now-playing page opens with accessible immersive playback controls and lyrics',
  'the bottom dock is one capsule of pages',
  'mobile navigation stays above the page',
  'Back closes what is on top first',
  'PWA manifest, offline page and application icons are available'
].join('|');

function committedPaths(repo, names) {
  const tracked = read('git', ['ls-tree', '-r', '--name-only', 'HEAD'], repo).split('\n');
  return names.filter(name => tracked.some(file => file === name || file.startsWith(name + '/')));
}
function exportCommit(repo, prefix, names, stage) {
  const archive = path.join(stage, prefix + '.tar');
  run('git', ['-c', 'core.autocrlf=false', 'archive', '--format=tar', '--prefix=' + prefix + '/', '--output=' + archive, 'HEAD', ...committedPaths(repo, names), ':(exclude)public/uploads'], repo);
  run('tar', ['-xf', archive, '-C', stage]);
}
function copyPaths(from, to, names) {
  fs.mkdirSync(to, { recursive: true });
  for (const name of available(from, names)) fs.cpSync(path.join(from, name), path.join(to, name), { recursive: true });
}
function fileHashes(base, prefix = '') {
  const out = {};
  for (const entry of fs.readdirSync(path.join(base, prefix), { withFileTypes: true })) {
    const relative = (prefix ? prefix + '/' : '') + entry.name;
    if (entry.isSymbolicLink()) throw Error('Release source must not contain symlinks: ' + relative);
    if (entry.isDirectory()) Object.assign(out, fileHashes(base, relative));
    else {
      if (/(^|\/)\.env|\.db(?:-|$)|\.pem$|(^|\/)uploads\//.test(relative)) throw Error('Sensitive file in release: ' + relative);
      out[relative] = hash(path.join(base, relative));
    }
  }
  return out;
}
function checkRepo(repo) {
  run('git', ['fetch', 'origin'], repo);
  run('git', ['merge-base', '--is-ancestor', 'origin/main', 'HEAD'], repo);
  const commit = read('git', ['rev-parse', 'HEAD'], repo);
  if (!commitPattern.test(commit)) throw Error('Invalid commit');
  return commit;
}
function npm(stage, args) {
  const cli = process.env.npm_execpath || path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
  if (!fs.existsSync(cli)) throw Error('Run this script with npm run deploy:echo');
  // Keep serial release checks by default. Playwright's config validates
  // the opt-in worker count (1–4) without changing the test selection.
  run(process.execPath, [cli, ...args], stage, { env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1', PLAYWRIGHT_PORT: '3047', PLAYWRIGHT_BASE_URL: 'http://127.0.0.1:3047', PLAYWRIGHT_ISOLATED: '1', PLAYWRIGHT_PRODUCTION: '1', PLAYWRIGHT_WORKERS: process.env.ECHO_PLAYWRIGHT_WORKERS || '1', REFERENCE_BASE_URL: '' } });
}
function dependencies(repo, exported) {
  if (flags.has('--reuse-local-deps')) {
    if (lockHash(path.join(repo, 'package-lock.json')) !== lockHash(path.join(exported, 'package-lock.json'))) throw Error('Local dependencies do not match the committed lockfile');
    if (!fs.existsSync(path.join(repo, 'node_modules'))) throw Error('Local dependencies are missing');
    fs.symlinkSync(path.join(repo, 'node_modules'), path.join(exported, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  } else npm(exported, ['ci']);
}

async function publicReceipt(id = 'current') {
  const response = await fetch(origin + '/__deployment.json?check=' + id, { cache: 'no-store', signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw Error('Public deployment receipt unavailable: HTTP ' + response.status);
  const current = await response.json();
  if (!releaseIdPattern.test(current.id) || !commitPattern.test(current.musicCommit) || !commitPattern.test(current.loginCommit)) {
    throw Error('Invalid public deployment receipt');
  }
  return current;
}

function sameRelease(a, b) {
  return Boolean(a && b && a.id === b.id && a.musicCommit === b.musicCommit && a.loginCommit === b.loginCommit);
}

function newManifest(musicCommit, loginCommit) {
  const createdAt = new Date().toISOString();
  const id = 'echo-' + createdAt.replace(/[-:TZ.]/g, '').slice(0, 14) + '-' + musicCommit.slice(0, 8);
  return { schema: 1, id, musicCommit, loginCommit, createdAt };
}

function testPlan(musicCommit, loginCommit, base) {
  if (flags.has('--full') || base?.loginCommit !== loginCommit) return { account: true, browser: 'full' };
  let changed = [];
  try {
    changed = read('git', ['diff', '--name-only', '--no-renames', '-z', base.musicCommit, musicCommit, '--']).split('\0').filter(Boolean);
  } catch { /* An unknown production source keeps the complete browser suite. */ }
  const stylesOnly = changed.length > 0 && changed.every(file => /^src\/frontend\/styles\/[^/]+\.css$/.test(file));
  // Recheck both browser download flows for a catalog-only version bump.
  // Any change to serving code or an unknown base keeps the full suite.
  const clientCatalog = 'src/lib/client-downloads/catalog.json';
  const catalogOnly = changed.includes(clientCatalog) &&
    changed.every(file => file === clientCatalog || file === 'ops/scripts/publish-echo.mjs');
  return { account: false, browser: catalogOnly ? 'catalog' : stylesOnly ? 'styles' : 'full' };
}

function writePackage(stage, manifest, base, tested, plan) {
  const pack = path.join(stage, 'release');
  fs.writeFileSync(path.join(pack, 'release.json'), JSON.stringify({ ...manifest, base }, null, 2));
  const archive = path.join(stage, manifest.id + '.tar.gz');
  run('tar', ['-czf', archive, '-C', pack, 'music', 'login', 'ops', 'release.json']);
  const { id, musicCommit, loginCommit, createdAt } = manifest;
  const receipt = { schema: 2, id, musicCommit, loginCommit, createdAt, archive, sha256: hash(archive), base, tested, plan };
  const receiptPath = path.join(stage, 'receipt.json');
  fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2));
  if (tested) console.log('TESTED_RELEASE_RECEIPT', receiptPath);
  else console.log('PACKAGE_VERIFIED', archive, receipt.sha256);
  return receipt;
}

function prepareRelease(musicCommit, loginCommit, base) {
  const manifest = newManifest(musicCommit, loginCommit);
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'echo-publish-'));
  console.log('Release:', manifest.id, '\nExact source:', musicCommit, loginCommit, '\nWork directory:', stage);
  const helpers = ['deploy-echo.cjs', 'release-retention.cjs', 'release-mail-check.cjs', 'account-migrations.cjs', 'music-source-config.cjs', 'music-egress.cjs', 'recording-match.cjs', 'verify-music-egress.cjs', 'verify-login-protection.cjs', 'verify-account-session.cjs', 'verify-mining-streams.cjs', 'verify-listen-session.cjs', 'verify-membership-session.cjs', 'verify-social-playlist-session.cjs', 'install-client-downloads.cjs', 'sync-client-downloads.mjs', 'verify-client-downloads.cjs', 'run-echo-release.sh'];
  exportCommit(root, 'music', [...musicRuntime, ...checkFiles, ...musicTestFixtures, ...helpers.map(name => 'ops/scripts/' + name)], stage);
  const plan = testPlan(musicCommit, loginCommit, base);
  exportCommit(loginRoot, 'login', [...loginRuntime, ...(plan.account ? checkFiles : [])], stage);
  const pack = path.join(stage, 'release');
  copyPaths(path.join(stage, 'music'), path.join(pack, 'music'), musicRuntime);
  copyPaths(path.join(stage, 'login'), path.join(pack, 'login'), loginRuntime);
  fs.mkdirSync(path.join(pack, 'ops'));
  for (const name of helpers) fs.copyFileSync(path.join(stage, 'music/ops/scripts', name), path.join(pack, 'ops', name));
  manifest.files = fileHashes(pack);
  if (!prepareOnly) {
    phase = 'tests';
    dependencies(root, path.join(stage, 'music'));
    if (plan.account) {
      dependencies(loginRoot, path.join(stage, 'login'));
      // Generate from the exported schema without loading the developer's .env/DB.
      npm(path.join(stage, 'login'), ['exec', '--', 'prisma', 'generate']);
      npm(path.join(stage, 'login'), ['run', 'test:run', '--', '--fileParallelism=false']);
    } else console.log('ACCOUNT_TESTS_REUSED', loginCommit, base.id);
    npm(path.join(stage, 'music'), ['exec', '--', 'tsc', '--noEmit']);
    npm(path.join(stage, 'music'), ['run', 'test:run', '--', '--fileParallelism=false']);
    // Browser timing and chunk loading must exercise a fixed production build, not dev compilation/HMR.
    npm(path.join(stage, 'music'), ['run', 'build']);
    console.log('BROWSER_TEST_PLAN', plan.browser);
    npm(path.join(stage, 'music'), ['run', 'test:e2e', ...(plan.browser === 'styles' ? ['--', '--grep', styleSmokeTests] : plan.browser === 'catalog' ? ['--', '--grep', 'client downloads:|native Windows and Android clients hide installer entries'] : [])]);
  }
  phase = 'package';
  return writePackage(stage, manifest, base, !prepareOnly, plan);
}

function loadReceipt(file) {
  const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (receipt.schema !== 2 || receipt.tested !== true || !releaseIdPattern.test(receipt.id) ||
      !commitPattern.test(receipt.musicCommit) || !commitPattern.test(receipt.loginCommit) || !shaPattern.test(receipt.sha256)) {
    throw Error('Expected a tested release receipt from --check-only or a normal release');
  }
  receipt.archive = path.join(path.dirname(file), receipt.id + '.tar.gz');
  if (hash(receipt.archive) !== receipt.sha256) throw Error('Tested release package checksum mismatch');
  const manifest = JSON.parse(read('tar', ['-xOf', receipt.archive, 'release.json']));
  if (manifest.schema !== 1 || !sameRelease(receipt, manifest) || receipt.createdAt !== manifest.createdAt) {
    throw Error('Tested release manifest differs from receipt');
  }
  receipt.base = manifest.base;
  return receipt;
}

function retryPackage(receipt) {
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'echo-publish-'));
  const pack = path.join(stage, 'release');
  fs.mkdirSync(pack);
  run('tar', ['-xf', receipt.archive, '-C', pack]);
  const previous = JSON.parse(fs.readFileSync(path.join(pack, 'release.json'), 'utf8'));
  const manifest = { ...newManifest(receipt.musicCommit, receipt.loginCommit), files: previous.files };
  if (manifest.id === receipt.id) throw Error('Release ID is still in use; resume in a second');
  console.log('RETRY_TESTED_RELEASE', receipt.id, '=>', manifest.id);
  return writePackage(stage, manifest, receipt.base, true, receipt.plan);
}

const remotePath = id => '/home/aiops/releases/' + id;
function ssh(args, capture = false) {
  const command = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', host, args];
  return capture ? read('ssh', command) : run('ssh', command);
}

function remoteState(id) {
  const remote = remotePath(id);
  const state = ssh('if test -f ' + remote + '/result.json; then sudo -n cat ' + remote +
    '/result.json; elif test -d ' + remote + '/launch || test -f ' + remote +
    '/job.log; then printf running; else printf pending; fi', true);
  if (state === 'pending' || state === 'running') return { status: state };
  const result = JSON.parse(state);
  if (result.id !== id || !['success', 'failed'].includes(result.status)) throw Error('Invalid server release result');
  return result;
}

function launchRelease(receipt) {
  const remote = remotePath(receipt.id);
  const upload = 'upload-' + crypto.randomBytes(8).toString('hex') + '.tar.gz';
  ssh('mkdir -p ' + remote);
  run('scp', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', receipt.archive, host + ':' + remote + '/' + upload]);

  // Claim the release ID before extracting it. Concurrent resumes cannot overwrite the running job.
  ssh('cd ' + remote + ' && echo "' + receipt.sha256 + '  ' + upload + '" | sha256sum -c - && ' +
    'test ! -e result.json && test ! -e job.log && mkdir launch && ' +
    'if mv ' + upload + ' release.tar.gz && tar -xzf release.tar.gz && /bin/bash -n ops/run-echo-release.sh && ' +
    '(for file in ops/*.cjs; do /usr/bin/node --check "$file" || exit 1; done); then ' +
    'umask 077; nohup /bin/bash ' + remote + '/ops/run-echo-release.sh > job.log 2>&1 < /dev/null & echo DEPLOY_PID=$!; ' +
    'else rmdir launch; exit 1; fi');
}

async function waitForServer(id, state) {
  const deadline = Date.now() + 15 * 60 * 1000;
  while (state.status === 'running' && Date.now() < deadline) {
    console.log('SERVER_DEPLOYMENT_RUNNING', id);
    await new Promise(resolve => setTimeout(resolve, 5000));
    try {
      state = remoteState(id);
    } catch {
      console.log('Cannot read server status; continuing to wait for the detached job.');
    }
  }
  if (state.status === 'failed') throw Error('Server release failed. Log: ' + remotePath(id) + '/job.log');
  if (state.status !== 'success') throw Error('Server outcome is unknown; resume the same receipt: ' + remotePath(id));
  if (state.mailStatus === 'auth-warning') console.warn('SMTP_AUTH_WARNING: provider rejected previously verified credentials; mail delivery may be affected.');
}

function checkBase(receipt, current) {
  if (receipt.base && !sameRelease(receipt.base, current)) {
    throw Object.assign(new Error('Production changed since local verification; start a fresh release'), { code: 'BASE_CHANGED' });
  }
}

function releaseOnGitHub(id) {
  try {
    return JSON.parse(read('gh', ['api', 'repos/guangtw/miningqwqmusic/releases/tags/' + id]));
  } catch (error) {
    if (/\(HTTP 404\)/.test(String(error.stderr))) return null;
    throw error;
  }
}

function publishGitHub(receipt) {
  const { id, archive, musicCommit, loginCommit, createdAt, sha256 } = receipt;
  for (const [repo, commit] of [[loginRoot, loginCommit], [root, musicCommit]]) {
    const remoteCommit = () => read('git', ['ls-remote', 'origin', 'refs/heads/main'], repo).split(/\s/)[0];
    if (remoteCommit() !== commit) {
      run('git', ['push', 'origin', commit + ':refs/heads/main'], repo);
      if (remoteCommit() !== commit) throw Error('GitHub branch verification failed');
    }
  }
  let release = releaseOnGitHub(id);
  if (!release) {
    const notes = path.join(path.dirname(archive), 'release-notes.md');
    const date = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date(createdAt));
    fs.writeFileSync(notes, [
      '网站版本已通过候选与正式环境验收。',
      '',
      '[打开唱片行](' + origin + ') · [客户端下载](' + origin + '/#/download)',
      '',
      '附件包含网站与账户服务源码。客户端安装包见下载页。',
      '',
      '- 发布编号 ' + id,
      '- [音乐与前端 ' + musicCommit.slice(0, 7) + '](https://github.com/guangtw/miningqwqmusic/commit/' + musicCommit + ')',
      '- [账户服务 ' + loginCommit.slice(0, 7) + '](https://github.com/guangtw/miningqwqlogin/commit/' + loginCommit + ')',
      '- 发布包 SHA-256 ' + sha256,
    ].join('\n'));
    run('gh', ['release', 'create', id, '--repo', 'guangtw/miningqwqmusic', '--target', musicCommit,
      '--title', 'Mining唱片行 · 网站更新 ' + date, '--notes-file', notes, archive]);
    release = releaseOnGitHub(id);
  }
  const tag = read('git', ['ls-remote', 'origin', 'refs/tags/' + id, 'refs/tags/' + id + '^{}']);
  if (!release || release.draft || tag.split('\n').at(-1).split(/\s/)[0] !== musicCommit) throw Error('GitHub release tag verification failed');
  const releaseAsset = item => item?.assets.find(asset => asset.name === path.basename(archive));
  if (!releaseAsset(release)) {
    run('gh', ['release', 'upload', id, archive, '--repo', 'guangtw/miningqwqmusic']);
    release = releaseOnGitHub(id);
  }
  const asset = releaseAsset(release);
  if (asset?.state !== 'uploaded' || asset.digest !== 'sha256:' + sha256) throw Error('GitHub release asset checksum mismatch');
  console.log('GITHUB_AND_PRODUCTION_VERIFIED');
}

let phase = 'source';
let receipt;
try {
  if (resumePath) receipt = loadReceipt(resumePath);
  if (!prepareOnly && !checkOnly && !receipt?.verified) {
    phase = 'transport';
    ssh('sudo -n true && echo DEPLOY_TRANSPORT_OK');
  }
  phase = 'source';
  const musicCommit = checkRepo(root);
  const loginCommit = checkRepo(loginRoot);
  if (receipt && (receipt.musicCommit !== musicCommit || receipt.loginCommit !== loginCommit)) {
    throw Error('Checked-out music and account commits differ from the tested receipt');
  }
  if (!receipt) {
    const base = prepareOnly ? null : await publicReceipt().catch(() => null);
    receipt = prepareRelease(musicCommit, loginCommit, base);
  }

  if (!prepareOnly && !checkOnly) {
    if (!receipt.verified) {
      phase = 'server';
      let state = remoteState(receipt.id);
      if (state.status === 'failed' && resumePath) {
        if (!receipt.base) throw Error('Original production version was unavailable; check rollback before a fresh release');
        checkBase(receipt, await publicReceipt());
        const log = remotePath(receipt.id) + '/job.log';
        const rollback = ssh('if sudo -n grep -q ROLLBACK_REQUIRES_ATTENTION ' + log +
          '; then printf unsafe; elif test "$?" = 1; then printf safe; else exit 1; fi', true);
        if (rollback !== 'safe') throw Error('Rollback requires attention. Log: ' + log);
        receipt = retryPackage(receipt);
        state = remoteState(receipt.id);
      }
      if (state.status === 'pending') {
        if (receipt.base) checkBase(receipt, await publicReceipt());
        phase = 'upload';
        launchRelease(receipt);
        state = { status: 'running' };
      }
      phase = 'server';
      await waitForServer(receipt.id, state);
    }
    phase = 'verify';
    if (!sameRelease(receipt, await publicReceipt(receipt.id))) throw Error('Public deployment receipt does not match the requested release');
    receipt.verified = true;
    const file = path.join(path.dirname(receipt.archive), 'receipt.json');
    const temporary = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(receipt, null, 2));
    fs.renameSync(temporary, file);
    console.log('PRODUCTION_VERIFIED', origin, receipt.id);
    if (flags.has('--push')) {
      phase = 'github';
      publishGitHub(receipt);
      receipt.githubVerified = true;
      fs.writeFileSync(temporary, JSON.stringify(receipt, null, 2));
      fs.renameSync(temporary, file);
    }
    try {
      const verifyHistoricalArchive = flags.has('--push') ? old => {
        const release = releaseOnGitHub(old.id);
        return release && !release.draft && release.assets.some(asset =>
          asset.name === path.basename(old.archive) && asset.state === 'uploaded' && asset.digest === 'sha256:' + old.sha256);
      } : undefined;
      console.log('LOCAL_RELEASE_CLEANUP', JSON.stringify(retention.cleanupLocal(os.tmpdir(), receipt.id, verifyHistoricalArchive)));
    } catch (error) { console.warn('LOCAL_CLEANUP_REQUIRES_ATTENTION', error.message); }
  }
} catch (error) {
  console.error('RELEASE_FAILED [' + phase + ']:', error.message);
  if (phase === 'transport') console.error('Check the server /32 route and authorized SSH source range.');
  if (receipt?.tested && phase !== 'source' && error.code !== 'BASE_CHANGED') {
    const file = path.join(path.dirname(receipt.archive), 'receipt.json');
    console.error('Resume the same tested release with: npm run deploy:echo -- --push --resume "' + file + '"');
  }
  process.exitCode = 1;
}
