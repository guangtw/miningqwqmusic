const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { transformSync } = require('esbuild');
function rig() {
  let cookie = 'mqm_refresh_token=synthetic';
  const players = [], resolutions = [], pending = [];
  let delay = false;
  let scope = '17:1';
  class Transfer {
    async playbackGrant() { return scope; }
    async resolveMemberPlayback(id) {
      resolutions.push(id);
      if (delay) await new Promise(ok => pending.push(ok));
      return 'https://fixture.invalid/' + id;
    }
    cancel() {}
  }
  const deps = {
    '@kit.CoreFileKit': { fileIo: require('node:fs') },
    '@kit.ArkWeb': {webview: {WebCookieManager:{fetchCookieSync: () => cookie}}},
    '../offline/OfflineTransfer': { OfflineTransfer: Transfer, validOfflineQuality: v => v === 'exhigh', OFFLINE_ORIGIN: 'https://fixture.invalid' },
    './LocalEvents': {LocalEvents: class {constructor(call){this.call=call;}}},
    './NativeAudio': {NativeAudio: class {
      constructor(events,url){this.events=events; this.url=url; players.push(this);}
      positionMs(fallback){return this.measuredMs ?? fallback;}
      play(){this.playing=true;} pause(){this.playing=false;} seek(seconds){this.position=seconds;} release(){this.released=true;} setVolume(v){this.volume=v;}
    }}
  };
  const ctx={module:{exports:{}},require:k=>deps[k] || assert.fail(k)};
  const src=fs.readFileSync(path.join(__dirname,'../entry/src/main/ets/player/MemberQueue.ets'),'utf8');
  vm.runInNewContext(transformSync(src,{format:'cjs',loader:'ts'}).code,ctx);
  const metadata = [];
  const queue=new ctx.module.exports.MemberQueue({update(){},memberTrack(track){metadata.push(track);}});
  const start=(extra={})=>queue.start({tracks:[{id:'11',title:'A'},{id:'12',title:'B'}],index:0,position:1200,quality:'exhigh',mode:'auto',volume:0.4,repeat:'order',...extra});
  return {queue,players,start,resolutions,pending,metadata,delay(){delay=true;},revoke(){cookie='';},
    rotate(nextScope) { cookie += 'x'; scope = nextScope; }};
}
test('a rotated cookie resumes the same decoder only after matching the server membership and grant version', async () => {
  const h = rig();
  await h.start();
  const player = h.players[0];
  h.rotate('17:1');
  player.events.call('position', 2.5);
  assert.equal(player.playing, false);
  await new Promise(setImmediate);
  assert.equal(player.playing, true);
  assert.equal(player.released, undefined);
  player.measuredMs = 178000;
  h.rotate('17:1');
  assert.equal((await h.queue.takeForPage()).position, 178000);
  for (const invalid of ['18:1', '17:2', '']) {
    const other = rig();
    await other.start();
    other.rotate(invalid);
    assert.equal((await other.queue.takeForPage()).id, '');
    assert.equal(other.players[0].released, true);
  }
});
test('the system card follows native queue metadata and the foreground receives the decoder clock', async () => {
  const h = rig();
  const tracks = ['11', '12'].map(id => ({id, title:'Title ' + id, artist:'Artist ' + id, album:'Album', cover:'https://fixture.invalid/' + id}));
  await h.start({tracks});
  h.queue.command('nexttrack', 0);
  await new Promise(setImmediate);
  assert.deepEqual(h.metadata, tracks);
  const decoder = h.players.at(-1);
  decoder.events.call('position', 0);
  decoder.measuredMs = 106059;
  const cursor = h.queue.take();
  assert.equal(cursor.id, '12');
  assert.equal(cursor.position, 106059);
});
test('native queue resolves and advances without a page, system controls and returning cursor',async()=>{
  const h=rig();await h.start();
  assert.equal(h.players[0].position,1.2);
  h.players[0].events.call('ended',true);await new Promise(setImmediate);
  assert.deepEqual(h.resolutions,['11','12']);assert.ok(h.players[0].released);
  h.queue.command('previoustrack',0);await new Promise(setImmediate);
  h.queue.command('nexttrack',0);await new Promise(setImmediate);
  h.queue.command('seekto',4200);h.queue.command('pause',0);
  const state=h.queue.take();
  assert.deepEqual([state.id,state.position,state.playing],['12',4200,false]);
  assert.ok(h.players.every(p=>p.released));
});
test('late resolution and revoked account cannot reopen output',async()=>{
  const h=rig();h.delay();const first=h.start();h.queue.command('nexttrack',0);
  h.pending[1]();await new Promise(setImmediate);h.pending[0]();await first;
  assert.deepEqual(h.players.map(p=>p.url),['https://fixture.invalid/12']);
  h.revoke();h.queue.command('play',0);assert.equal(h.queue.active(),false);
  assert.ok(h.players[0].released);
});

test('wet preparation keeps original playing; only an advancing wet player can confirm the file', async () => {
  const h = rig();
  let finish, confirmed = 0, cancelled = 0;
  h.queue.renderer = {cancel() {}, async prepare() {
    await new Promise(resolve => { finish = resolve; });
    return {file:{fd:-1}, confirm(){confirmed++;}, cancel(){cancelled++;}, async recheck(){return true;}};
  }};
  await h.start({mining:true});
  assert.equal(h.players.length, 1);
  h.players[0].events.call('position', 2);
  finish();
  await new Promise(setImmediate);
  assert.ok(h.players[0].released);
  assert.equal(h.players[1].position, 2);
  h.players[0].events.call('ended', true);
  assert.equal(h.resolutions.length, 1);
  h.players[1].events.call('playing', true);
  h.players[1].events.call('position', 2.2);
  await new Promise(setImmediate);
  assert.equal(confirmed, 1);
  h.queue.take();
  assert.equal(cancelled, 1);
});

test('a denied cache recheck releases wet output and resolves ordinary playback afresh', async () => {
  const h = rig();
  h.queue.renderer = { ordinaryOutput(){}, cancel(){}, async prepare() {
    return { file:{fd:-1}, cancel(){}, confirm(){assert.fail('revoked output was published');},
      async recheck(){return false;} };
  }};
  await h.start({mining:true});
  await new Promise(setImmediate);
  h.players[1].events.call('playing', true);
  h.players[1].events.call('position', 2);
  await new Promise(setImmediate);
  assert.ok(h.players[1].released);
  assert.deepEqual(h.resolutions, ['11', '11']);
  assert.ok(h.players[2].playing);
  h.queue.take();
});

test('removing and recreating the trusted web surface retains the native session until ability teardown', () => {
  const source = fs.readFileSync(path.join(__dirname, '../entry/src/main/ets/player/SystemSession.ets'), 'utf8');
  let stops = 0;
  const commands = [];
  class Member { active(){return true;} command(action){commands.push(action);} take(){stops++;} }
  const ctx = {module:{exports:{}}, require:k => k === './MemberQueue' ? {MemberQueue:Member} : {}};
  vm.runInNewContext(transformSync(source, {format:'cjs', loader:'ts'}).code, ctx);
  const { SystemSession } = ctx.module.exports;
  const ability = {}, old = {}, next = {};
  const session = SystemSession.forSurface(ability, old, true, false);
  session.detach(old);
  session.command('nexttrack', 0);
  assert.deepEqual(commands, ['nexttrack']);
  assert.equal(stops, 0);
  assert.equal(SystemSession.forSurface(ability, next, true, false), session);
  session.detach(old);
  assert.equal(stops, 0);
  SystemSession.releaseAbility(ability);
  assert.equal(stops, 1);
});

test('the audio task survives decoder handoff and releases on a settled pause', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../entry/src/main/ets/player/SystemSession.ets'), 'utf8');
  const timers = new Map();
  let timerId = 0, starts = 0, stops = 0;
  const states = [];
  const dependencies = {
    './MemberQueue': { MemberQueue: class { active() { return false; } } },
    '@kit.AVSessionKit': { avSession: { PlaybackState: {
      PLAYBACK_STATE_PAUSE: 'paused', PLAYBACK_STATE_PLAY: 'playing', PLAYBACK_STATE_BUFFERING: 'buffering',
    } } },
    '@kit.BackgroundTasksKit': { backgroundTaskManager: {
      BackgroundMode: { AUDIO_PLAYBACK: 'audio' },
      async startBackgroundRunning() { starts++; },
      async stopBackgroundRunning() { stops++; },
    } },
  };
  const ctx = { module: { exports: {} }, require: k => dependencies[k] || {},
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
  session.member.active = () => true;
  session.context = { abilityInfo: { name: 'EntryAbility' } };
  dependencies['@kit.BackgroundTasksKit'].backgroundTaskManager.getAllContinuousTasks = async () => [];
  session.update(true, 8100, 20000, true);
  await session.work;
  const beforeRecovery = starts;
  session.update(true, 8200, 20000);
  await session.work;
  assert.equal(starts, beforeRecovery + 1);
});
