const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { transformSync } = require('esbuild');

function create(supported) {
  const log = [], values = new Map(), replies = [];
  let active = false;
  const manager = { isAudioSessionActivated: () => active,
    async activateAudioSession(strategy) { active = true; log.push('mix:' + strategy.concurrencyMode); },
    async deactivateAudioSession() { active = false; log.push('release'); } };
  const dependencies = {
    '@kit.AudioKit': { audio: { getAudioManager: () => ({ getSessionManager: () => manager }),
      AudioConcurrencyMode: { CONCURRENCY_MIX_WITH_OTHERS: 1 } } },
    '@kit.ArkData': { preferences: { getPreferencesSync: () => ({
      getSync: (k, def) => values.get(k) ?? def, putSync: (k, v) => values.set(k, v), flush: async () => {},
    }) } },
    './desktopLyric': { supportsDesktopLyrics: async () => supported,
      enableLyrics: async (_, value) => log.push('enable:' + value),
      lockLyrics: async (_, value) => log.push('lock:' + value),
      showLyrics: async (_, value) => log.push('show:' + value), lyricsLocked: async () => true },
  };
  const ctx = { module: { exports: {} }, require: key => dependencies[key] };
  const source = fs.readFileSync(path.join(__dirname, '../entry/src/main/ets/player/MobilePlayback.ets'), 'utf8');
  vm.runInNewContext(transformSync(source, { loader: 'ts', format: 'cjs' }).code, ctx);
  const Mobile = ctx.module.exports.MobilePlayback;
  const owner = new Mobile({}, { runJavaScript: async script => replies.push(script) });
  return { owner, Mobile, log, values, replies };
}

test('mix is acquired before playback and released on idle; desktop lyrics follow the owning session', async () => {
  const { owner, Mobile, log } = create(true);
  owner.option('mix', true); await owner.work;
  assert.deepEqual(log, []);
  await owner.prepare(); await owner.prepare();
  assert.deepEqual(log, ['mix:1']);
  owner.idle(); await Mobile.audioWork;
  owner.option('lyrics', true); owner.option('locked', true);
  await owner.work;
  owner.attach({}); await owner.work;
  Mobile.background(true); await owner.work;
  Mobile.background(false); await owner.work;
  owner.option('lyrics', false); await owner.work;
  assert.deepEqual(log, ['mix:1', 'release', 'enable:true', 'lock:true', 'show:false', 'show:true', 'show:false', 'enable:false']);
  owner.close(); await Mobile.audioWork;
});

test('older devices retain mixed playback and never invoke desktop lyric controls', async () => {
  const { owner, log, values, replies } = create(false);
  owner.attach({}); owner.option('lyrics', true); owner.option('read', false); await owner.work;
  assert.deepEqual(log, []);
  assert.equal(values.has('lyrics'), false);
  assert.match(replies.at(-1), /"supported":false/);
});
