const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { transformSync } = require('esbuild');

const hints = { INTERRUPT_HINT_PAUSE: 1, INTERRUPT_HINT_RESUME: 2, INTERRUPT_HINT_STOP: 3 };

async function fixture(sourceUrl = 'https://fixture.invalid/music.wav', sdkApiVersion = 20) {
  const clock = { now: () => now };
  let now = 10000;
  const updates = [];
  const trace = [];
  const av = Object.assign(new EventEmitter(), {
    state: 'prepared', currentTime: 25000, duration: 180000, starts: 0,
    async play() { this.starts++; this.state = 'playing'; this.emit('stateChange', this.state); },
    async pause() { this.state = 'paused'; this.emit('stateChange', this.state); },
    async release() {}
  });
  const deps = {
    '@kit.BasicServicesKit': { deviceInfo: { sdkApiVersion } },
    './PlaybackLog': { PlaybackLog: { event: name => trace.push(name), progress() {} } },
    '@kit.ArkWeb': { webview: { PlaybackStatus: { PLAYING: 1, PAUSED: 0 } } },
    '@kit.MediaKit': { media: { createAVPlayer: async () => av, createMediaSourceWithUrl: (url, headers) => ({ url, headers }) } },
    '@kit.AudioKit': { audio: { InterruptHint: hints } }, '@kit.CoreFileKit': {}
  };
  const source = fs.readFileSync(path.join(__dirname, '../entry/src/main/ets/player/NativeAudio.ets'), 'utf8');
  const ctx = { module: { exports: {} }, require: k => deps[k], Date: clock };
  vm.runInNewContext(transformSync(source, { loader: 'ts', format: 'cjs' }).code, ctx);
  const handler = new Proxy({}, { get: () => () => {} });
  deps['@kit.ArkWeb'].webview.NetworkState = { LOADING: 1 };
  av.setMediaSource = async (src, strategy) => { av.url = src.url; av.strategy = strategy; };
  const bridge = new ctx.module.exports.NativeAudio(handler, sourceUrl, false,
    (...args) => updates.push(args), () => {});
  await new Promise(setImmediate);
  bridge.play();
  return { bridge, av, updates, trace, tick: ms => { now += ms; av.currentTime += ms; av.emit('timeUpdate', av.currentTime); },
    interrupt: hintType => av.emit('audioInterrupt', { hintType, forceType: 0, eventType: 1 }) };
}

test('resumes the same decoder after temporary focus loss and honors a manual pause or permanent stop', async () => {
  const { av, bridge, interrupt, trace } = await fixture();
  interrupt(hints.INTERRUPT_HINT_PAUSE);
  assert.equal(av.state, 'paused');
  interrupt(hints.INTERRUPT_HINT_RESUME);
  assert.equal(av.state, 'playing');
  assert.equal(av.currentTime, 25000);
  assert.ok(trace.includes('focus hint=1 force=0 type=1'));
  assert.ok(trace.includes('focus hint=2 force=0 type=1'));
  interrupt(hints.INTERRUPT_HINT_RESUME);
  assert.equal(av.starts, 2);
  interrupt(hints.INTERRUPT_HINT_PAUSE);
  bridge.pause();
  interrupt(hints.INTERRUPT_HINT_RESUME);
  assert.equal(av.state, 'paused');
  bridge.play();
  interrupt(hints.INTERRUPT_HINT_STOP);
  interrupt(hints.INTERRUPT_HINT_RESUME);
  assert.equal(av.state, 'paused');
});

test('a playing decoder refreshes the background session from its native clock while the web page sleeps', async () => {
  const { bridge, tick, updates } = await fixture();
  updates.length = 0;
  tick(200);
  tick(200);
  tick(5000);
  assert.deepEqual(updates.map(row => row.slice(0, 2)), [[true, 25200], [true, 30400]]);
  bridge.pause();
  const count = updates.length;
  tick(6000);
  assert.equal(updates.length, count);
});

test('requests a native startup buffer for cloud media on supported systems', async () => {
  const url = 'https://fixture.invalid/mining/session-example.wav';
  assert.equal((await fixture(url, 18)).av.strategy.preferredBufferDurationForPlaying, 3);
  assert.equal((await fixture(url, 17)).av.strategy, undefined);
  assert.equal((await fixture()).av.strategy, undefined);
});

test('background diagnostics preserve recent events across a process restart and bound clock samples', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../entry/src/main/ets/player/PlaybackLog.ets'), 'utf8');
  const js = transformSync(source, { loader: 'ts', format: 'cjs' }).code;
  let now = 100000;
  class Time extends Date { static now() { return now; } }
  const open = () => {
    const ctx = { module: { exports: {} }, Date: Time };
    vm.runInNewContext(js, ctx);
    return ctx.module.exports.PlaybackLog;
  };
  let saved = '';
  const store = { getSync: () => saved, async put(_key, value) { saved = value; }, async flush() {} };
  const log = open();
  log.attach(store);
  for (let i = 0; i < 150; i++) log.event('state-playing', i);
  log.visibility(true);
  log.progress(5000);
  now += 5000; log.progress(10000);
  now += 30000; log.progress(40000);
  log.event('buffer-start', 40000);
  await new Promise(setImmediate);
  const restored = open();
  restored.attach(store);
  const report = restored.report();
  assert.ok(report.includes('buffer-start at=40000ms'));
  assert.equal(report.match(/decoder-progress/g).length, 2);
  assert.equal(report.split('\n').length, 121);
});

test('records OS task removal and suspension reasons on supported systems and removes its listeners', () => {
  const source = fs.readFileSync(path.join(__dirname, '../entry/src/main/ets/entryability/EntryAbility.ets'), 'utf8');
  const js = transformSync(source, { loader: 'ts', format: 'cjs' }).code;
  for (const sdkApiVersion of [12, 15, 20]) {
    const bus = new EventEmitter(), log = [];
    const deps = {
      '@kit.AbilityKit': { UIAbility: class {} }, '@kit.BasicServicesKit': { deviceInfo: { sdkApiVersion } },
      '@kit.BackgroundTasksKit': { backgroundTaskManager: bus },
      '../player/PlaybackLog': { PlaybackLog: { event: event => log.push(event) } },
      '../player/SystemSession': { SystemSession: { releaseAbility() {} } }
    };
    const ctx = { module: { exports: {} }, require: name => deps[name] };
    vm.runInNewContext(js, ctx);
    const ability = new ctx.module.exports.default();
    ability.onCreate();
    bus.emit('continuousTaskCancel', { reason: 2 });
    bus.emit('continuousTaskSuspend', { suspendState: true, suspendReason: 5 });
    assert.equal(log.includes('os-task-cancel reason=2'), sdkApiVersion >= 15);
    assert.equal(log.includes('os-task-suspend state=true reason=5'), sdkApiVersion >= 20);
    ability.onDestroy();
    assert.equal(bus.eventNames().length, 0);
  }
});
