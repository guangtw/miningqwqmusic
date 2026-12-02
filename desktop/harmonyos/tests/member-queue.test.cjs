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
  class Transfer {
    async resolveMemberPlayback(id) {
      resolutions.push(id);
      if (delay) await new Promise(ok => pending.push(ok));
      return 'https://fixture.invalid/' + id;
    }
    cancel() {}
  }
  const deps = {
    '@kit.ArkWeb': {webview: {WebCookieManager:{fetchCookieSync: () => cookie}}},
    '../offline/OfflineTransfer': { OfflineTransfer: Transfer, validOfflineQuality: v => v === 'exhigh', OFFLINE_ORIGIN: 'https://fixture.invalid' },
    './LocalEvents': {LocalEvents: class {constructor(call){this.call=call;}}},
    './NativeAudio': {NativeAudio: class {
      constructor(events,url){this.events=events; this.url=url; players.push(this);}
      play(){this.playing=true;} pause(){this.playing=false;} seek(seconds){this.position=seconds;} release(){this.released=true;} setVolume(v){this.volume=v;}
    }}
  };
  const ctx={module:{exports:{}},require:k=>deps[k] || assert.fail(k)};
  const src=fs.readFileSync(path.join(__dirname,'../entry/src/main/ets/player/MemberQueue.ets'),'utf8');
  vm.runInNewContext(transformSync(src,{format:'cjs',loader:'ts'}).code,ctx);
  const queue=new ctx.module.exports.MemberQueue({update(){},memberTitle(){}});
  const start=()=>queue.start({tracks:[{id:'11',title:'A'},{id:'12',title:'B'}],index:0,position:1200,quality:'exhigh',mode:'auto',volume:0.4,repeat:'order'});
  return {queue,players,start,resolutions,pending,delay(){delay=true;},revoke(){cookie='';}};
}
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
