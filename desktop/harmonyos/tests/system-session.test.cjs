const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { transformSync } = require('esbuild');

test('the audio task survives decoder handoff and releases on a settled pause', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../entry/src/main/ets/player/SystemSession.ets'), 'utf8');
  const timers = new Map();
  let timerId = 0, starts = 0, stops = 0;
  const states = [];
  const dependencies = {
    '@kit.AVSessionKit': { avSession: { PlaybackState: {
      PLAYBACK_STATE_PAUSE: 'paused', PLAYBACK_STATE_PLAY: 'playing', PLAYBACK_STATE_BUFFERING: 'buffering',
    } } },
    '@kit.BackgroundTasksKit': { backgroundTaskManager: {
      BackgroundMode: { AUDIO_PLAYBACK: 'audio' },
      async startBackgroundRunning() { starts++; },
      async stopBackgroundRunning() { stops++; },
    } },
  };
  const ctx = { module: { exports: {} }, require: k => dependencies[k] || { PlaybackLog: { event() {}, progress() {} } },
    setTimeout(fn) { timers.set(++timerId, fn); return timerId; }, clearTimeout(id) { timers.delete(id); } };
  vm.runInNewContext(transformSync(source, {format: 'cjs', loader: 'ts'}).code, ctx);
  const session = new ctx.module.exports.SystemSession({}, {}, false);
  session.session = { async setAVPlaybackState(s) {
    assert.ok(s.speed > 0, 'AVSession requires a positive playback rate, including during pause and buffering');
    states.push(s.state);
  } };
  session.launch = {};
  session.update(true, 8000, 20000);
  await session.work;
  session.webPlayback(false, 8000, 20000);
  await session.work;
  session.update(true, 8000, 20000, true);
  await session.work;
  for (const fn of timers.values()) fn();
  await session.work;
  assert.equal(starts, 1);
  assert.equal(stops, 0);
  session.update(false, 8100, 20000);
  await session.work;
  for (const fn of timers.values()) fn();
  await session.work;
  assert.equal(stops, 1);
  assert.deepEqual(states, ['playing', 'paused', 'buffering', 'paused']);
  // The system may revoke a task while the WebView is buffering.
  session.context = { abilityInfo: { name: 'EntryAbility' } };
  dependencies['@kit.BackgroundTasksKit'].backgroundTaskManager.getAllContinuousTasks = async () => [];
  session.update(true, 8100, 20000, true);
  await session.work;
  const beforeRecovery = starts;
  session.update(true, 8200, 20000);
  await session.work;
  assert.equal(starts, beforeRecovery + 1);
  const beforeColdSeek = stops;
  session.update(false, 20000, 20000);
  session.beginPreparation(1);
  session.update(false, 0, 0); // ArkWeb releases the finished AVPlayer.
  session.beginPreparation(2);
  session.finishPreparation(1); // A superseded request can complete late.
  await session.work;
  assert.equal(states.at(-1), 'buffering');
  assert.equal(stops, beforeColdSeek);
  session.update(true, 280, 30000);
  await session.work;
  session.finishPreparation(2);
  await session.work;
  assert.equal(states.at(-1), 'playing');
  session.beginPreparation(3);
  session.finishPreparation(3);
  await session.work;
  for (const fn of [...timers.values()]) fn();
  await session.work;
  assert.equal(stops, beforeColdSeek + 1);
});
