const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { transformSync } = require('esbuild');
function rig(live = {}) {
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
    './LiveMemberAudio': live,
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
  const routes = [], handoffs = [];
  const queue=new ctx.module.exports.MemberQueue({update(){},memberTrack(track){metadata.push(track);},
    async finishHandoff(id){handoffs.push(id); return 116000;}, reportOutput(id, route){routes.push(route);}});

  const start=(extra={})=>queue.start({tracks:[{id:'11',title:'A'},{id:'12',title:'B'}],index:0,position:1200,quality:'exhigh',mode:'auto',volume:0.4,repeat:'order',...extra});
  return {queue,players,start,resolutions,pending,metadata,routes,handoffs,delay(){delay=true;},revoke(){cookie='';},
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
  const ctx = {module:{exports:{}}, require:k => k === './MemberQueue' ? {MemberQueue:Member} : { PlaybackLog: { event() {} } }};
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
  const ctx = { module: { exports: {} }, require: k => dependencies[k] || { PlaybackLog: { event() {} } },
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
  // The cloud player owns an AVPlayer directly; there is no member queue.
  session.nativePlayback = true;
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

test('Home at 1:56 in a 754-track queue keeps the absolute index and advances across the old limit', async () => {
  const h = rig();
  const tracks = Array.from({ length: 754 }, (_, i) => ({ id: String(i + 1), title: 'track ' + i }));
  await h.start({ tracks, index: 611, position: 116000, mining: true });
  assert.equal(h.players[0].position, 116);
  assert.deepEqual(h.metadata, [tracks[611]]);
  h.players[0].events.call('ended', true);
  await new Promise(setImmediate);
  h.players[1].measuredMs = 4113;
  const cursor = h.queue.take();
  assert.deepEqual([cursor.id, cursor.index, cursor.position], [tracks[612].id, 612, 4113]);
});

function streamRig() {
  const jobs = [],
    ticks = new Map();
  let timer = 0;
  const nativePcm = {
    stream(id, address, position, volume, bank, mining, eq) {
      let finish;
      const done = new Promise((resolve) => {
        finish = resolve;
      });
      jobs.push({
        id,
        address,
        position,
        start: position,
        volume,
        bank,
        mining,
        eq,
        finish(state) {
          finish({ state, position: this.position });
        },
      });
      return done;
    },
    streamControl(id, action, resume) {
      const job = jobs.find((j) => j.id === id);
      if (action === 1) {
        assert.ok(job.ready);
        job.enabled = true;
        job.start = resume;
      }
      if (action === 2) job.cancelled = true;
      if (action === 3) return job.enabled ? job.position - job.start : -1;
      return job.ready ? job.position : -1;
    },
  };
  const ctx = {
    module: { exports: {} },
    require: () => nativePcm,
    setInterval(fn) {
      ticks.set(++timer, fn);
      return timer;
    },
    clearInterval(id) {
      ticks.delete(id);
    },
  };
  const file = path.join(__dirname, '../entry/src/main/ets/player/LiveMemberAudio.ets');
  vm.runInNewContext(transformSync(fs.readFileSync(file, 'utf8'), { format: 'cjs', loader: 'ts' }).code, ctx);
  const h = rig(ctx.module.exports);
  h.queue.renderer = {
    cancel() {},
    async kernelBank() {
      return new ArrayBuffer(8);
    },
    async prepare() {
      assert.fail('stream-only authorization must not write files');
    },
    ordinaryOutput() {},
  };
  return {
    ...h,
    jobs,
    async tick() {
      for (const timer of ticks.values()) timer();
      await new Promise(setImmediate);
    },
  };
}

for (const eq of [false, true]) {
  test('cold 754-track Mining stream keeps the verse, EQ=' + eq + ', and advances without the page', async () => {
    const h = streamRig();
    const tracks = Array.from({ length: 754 }, (_, i) => ({ id: String(i + 1), title: 'T' + i }));
    await h.start({ tracks, index: 610, position: 116000, mining: true, eq, handoff: 7 });
    const j = h.jobs[0];
    assert.deepEqual([j.address, j.position, j.mining, j.eq], ['https://fixture.invalid/611', 116000, true, eq]);
    assert.equal(h.players.length, 0);
    await h.tick();
    assert.equal(j.enabled, undefined);
    j.ready = true;
    await h.tick();
    assert.ok(j.enabled);
    // At Home+0.7s and Home+4.8s the device reported only the new
    // decoder's elapsed 62/4113ms. The output head is absolute in the song.
    for (const elapsed of [62, 4113]) {
      j.position = 116000 + elapsed;
      await h.tick();
      assert.equal(h.queue.cursor.position, j.position);
    }
    assert.deepEqual(h.routes, ['mining']);
    j.finish('ended');
    await new Promise(setImmediate);
    const next = h.jobs[1];
    assert.deepEqual([next.address, next.position, next.eq], ['https://fixture.invalid/612', 0, eq]);
    next.ready = true;
    await h.tick();
    next.position = 1840;
    await h.tick();
    const cursor = await h.queue.takeForPage();
    assert.deepEqual([cursor.index, cursor.id, cursor.position, cursor.route], [611, '612', 1840, 'mining']);
  });
}

test('a frozen output head at system mute stays still until take; the app volume stays at the requested level', async () => {
  const h = streamRig();
  await h.start({ position: 116000, mining: true, eq: false });
  const job = h.jobs[0];
  job.ready = true;
  job.position = 116062;
  await h.tick();
  // No system output progresses between this observation and foreground return.
  for (let i = 0; i < 6; i++) await h.tick();
  const cursor = h.queue.take();
  assert.equal(cursor.position, 116062);
  assert.equal(job.volume, 0.4);
});

test('a failed live decoder falls back at its measured head and reports dry output', async () => {
  const h = streamRig();
  await h.start({ position: 116000, mining: true, eq: true, handoff: 1 });
  const job = h.jobs[0];
  job.ready = true;
  await h.tick();
  job.position = 120113;
  await h.tick();
  job.finish('error');
  await new Promise(setImmediate);
  const ordinary = h.players[0];
  assert.equal(ordinary.position, 120.113);
  ordinary.events.call('playing', true);
  ordinary.events.call('position', 120.5);
  assert.deepEqual(h.routes, ['mining', 'dry']);
  assert.equal(h.queue.take().route, 'dry');
});

test('system next during cold authorization retires the page without seeking the next song to its verse', async () => {
  const h = streamRig();
  h.delay();
  const opening = h.start({ position: 116000, mining: true, eq: true, handoff: 7 });
  h.queue.command('nexttrack', 0);
  h.pending[1]();
  await new Promise(setImmediate);
  h.pending[0]();
  await opening;
  const next = h.jobs[0];
  next.ready = true;
  await h.tick();
  assert.deepEqual(h.handoffs, [7]);
  assert.equal(next.start, 0);
  assert.equal(h.queue.take().id, '12');
});

test('the advancing original-output head crosses tracks in the 190-second control trace', async () => {
  const h = rig();
  const tracks = [
    { id: '11', title: '水星记', durationMs: 260000 },
    { id: '12', title: '起风了', durationMs: 300000 },
  ];
  await h.start({ tracks, position: 116000, mining: false, eq: false, handoff: 7 });
  const original = h.players[0];
  original.events.call('playing', true);
  original.events.call('position', 260);
  original.events.call('ended', true);
  await new Promise(setImmediate);
  const next = h.players[1];
  next.events.call('playing', true);
  // 144 seconds on the first track and a further 46 on the second.
  next.measuredMs = 46000;
  next.events.call('position', 46);
  const cursor = h.queue.take();
  assert.deepEqual([cursor.id, cursor.index, cursor.position, cursor.route], ['12', 1, 46000, 'dry']);
  assert.equal(next.volume, .4); // App gain is independent of the handset volume step.
});

test('independent EQ on an ordinary track opens the EQ-only stream and reports its heard output', async () => {
  const h = streamRig();
  await h.start({ mining: false, eq: true, handoff: 1 });
  const job = h.jobs[0];
  assert.equal(job.mining, false);
  assert.equal(job.eq, true);
  job.ready = true;
  await h.tick();
  job.position = job.start + 500;
  await h.tick();
  assert.deepEqual(h.routes, ['eq']);
  h.queue.take();
});

test('Harmony system lyrics follow the measured cursor, pause, backward seek and next track', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../entry/src/main/ets/player/SystemSession.ets'), 'utf8');
  const deviceInfo = { sdkApiVersion: 21 };
  const kits = {
    './MemberQueue': { MemberQueue: class { active() { return true; } } },
    '@kit.BasicServicesKit': { deviceInfo },
    '@kit.AVSessionKit': { avSession: { PlaybackState: {} } },
  };
  const ctx = { module: { exports: {} }, require: k => kits[k] || { PlaybackLog: { event() {} } }, setTimeout, clearTimeout };
  vm.runInNewContext(transformSync(source, { format: 'cjs', loader: 'ts' }).code, ctx);
  const session = new ctx.module.exports.SystemSession({}, {});
  const card = [];
  session.session = { async setAVPlaybackState() {}, async setAVMetadata(data) { card.push(data); } };
  session.memberTrack({ id: '1', title: 'A', artist: 'Artist' });
  const lrc = '[01:52.45]Earlier\n[01:55.88]Chorus\n[01:59.80]Later';
  session.memberLyrics(lrc);
  const at = async (ms, playing = true) => { session.update(playing, ms, 325266); await session.work; };
  await at(116000);
  assert.equal(card.at(-1).lyric, lrc);
  assert.equal(card.at(-1).singleLyricText, 'Chorus');
  const count = card.length;
  await at(116100, false);
  assert.equal(card.length, count, 'pausing within the same line keeps the displayed metadata');
  await at(120113);
  assert.equal(card.at(-1).singleLyricText, 'Later');
  await at(112451);
  assert.equal(card.at(-1).singleLyricText, 'Earlier');
  session.memberTrack({ id: '2', title: 'A', artist: 'Artist' }); // Same display name, different recording.
  await at(4100);
  assert.equal(card.at(-1).singleLyricText, '');
  deviceInfo.sdkApiVersion = 12;
  session.memberLyrics('[00:03.00]New track');
  await at(4300);
  assert.equal(card.at(-1).lyric, '[00:03.00]New track');
  assert.equal(card.at(-1).singleLyricText, undefined);
});
