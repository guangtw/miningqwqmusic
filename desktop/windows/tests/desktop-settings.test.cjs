const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {readFileSync} = require('node:fs');
const path = require('node:path');
const script = readFileSync(path.join(__dirname, '../src/MiningQwQMusic/Assets/desktop-settings.js'), 'utf8');
class Node {
  constructor(tag='div') { this.tag=tag; this.children=[]; this.dataset={}; this.attrs={}; this.events={}; this.textContent=''; this.className=''; this.parentElement=null; this.classList={toggle:(name,on)=>this.className=on?name:''}; }
  append(...nodes) { for(const node of nodes) { node.remove(); node.parentElement=this; this.children.push(node); } }
  remove() { if(this.parentElement) this.parentElement.children=this.parentElement.children.filter(node=>node!==this); this.parentElement=null; }
  setAttribute(key,value) {this.attrs[key]=value;}
  getAttribute(key) {return this.attrs[key];}
  addEventListener(key,fn) {this.events[key]=fn;}
  querySelector(selector) {return selector === '#offline-cache-limit' && this.offlineCacheLimit || null;}
}
function fixture({native=true,origin='https://echo.miningqwq.cn'}={}) {
  const events={}, messages=[], frames=[], form=new Node();
  form.append(new Node()); // Existing React-owned settings row.
  const window={}; window.top=window;
  if(native) window.chrome={webview:{postMessage:value=>messages.push(value),addEventListener:(type,fn)=>events['host-'+type]=fn}};
  const location={origin,hash:'#/settings'};
  const saved = new Map();
  const context={window,location,sessionStorage:{setItem:(key,value)=>saved.set(key,value)},requestAnimationFrame:fn=>frames.push(fn),MutationObserver:class{observe(){}},addEventListener:(type,fn)=>events[type]=fn,
    document:{body:{},createElement:tag=>new Node(tag),querySelector:()=>form}};
  vm.runInNewContext(script,context);
  const flush=()=>{for(let i=0;frames.length;i++){if(i>20)throw Error('Render loop');frames.shift()();}};
  return {events,messages,form,location,window,saved,flush};
}
test('ordinary browser and foreign origin receive no injected settings',()=>{
  assert.equal(Object.keys(fixture({native:false}).events).length,0);
  assert.equal(Object.keys(fixture({origin:'https://example.test'}).events).length,0);
});
test('settings require native acknowledgement and update without duplicate rows',()=>{
  const f=fixture(); f.events.DOMContentLoaded(); f.flush();
  assert.equal(f.form.children.length,1);
  assert.equal(f.messages[0].type,'desktop-ready');
  f.events['host-message']({data:{type:'desktop-settings',protocol:1,closeToTray:true,fullScreen:false}}); f.flush();
  assert.equal(f.form.children.length,5);
  const group=f.form.children[1].children[1].children[0];
  assert.equal(group.children[0].getAttribute('aria-checked'),'true');
  group.children[1].events.click();
  assert.equal(f.messages.at(-1).action,'closeToTray');
  assert.equal(f.messages.at(-1).value,false);
  f.events['host-message']({data:{type:'desktop-settings',protocol:1,closeToTray:false,fullScreen:false}}); f.flush();
  assert.equal(f.form.children.length,5);
  assert.equal(group.children[1].getAttribute('aria-checked'),'true');
  f.location.hash='#/account';f.events.hashchange();f.flush();
  assert.equal(f.form.children.length,1);
  f.location.hash='#/account?tab=settings';f.events.hashchange();f.flush();
  assert.equal(f.form.children.length,5);
});
test('desktop lyric switch and lock stay in sync with the shell, lock disabled while hidden',()=>{
  const f=fixture(); f.events.DOMContentLoaded(); f.flush();
  f.events['host-message']({data:{type:'desktop-settings',protocol:1,closeToTray:true,fullScreen:false,desktopLyrics:false,lyricsLocked:true}}); f.flush();
  const [show,lock]=f.form.children[2].children[1].children[0].children;
  assert.equal(show.getAttribute('aria-label'),'桌面歌词');
  assert.equal(show.children[1].getAttribute('aria-checked'),'true');
  assert.equal(lock.children[1].getAttribute('aria-checked'),'true');
  assert.equal(lock.children[0].disabled,true);
  show.children[0].events.click();
  assert.deepEqual({...f.messages.at(-1)},{type:'desktop-action',action:'desktopLyrics',value:true});
  f.events['host-message']({data:{type:'desktop-settings',protocol:1,closeToTray:true,fullScreen:false,desktopLyrics:true,lyricsLocked:true}}); f.flush();
  assert.equal(f.form.children.length,5);
  assert.equal(show.children[0].getAttribute('aria-checked'),'true');
  assert.equal(lock.children[0].disabled,false);
  lock.children[0].events.click();
  assert.deepEqual({...f.messages.at(-1)},{type:'desktop-action',action:'lyricsLocked',value:false});
});

test('corner preference is opt-in and changes selection only after native acknowledgement', () => {
  const f = fixture();
  f.events.DOMContentLoaded();
  const update = windowRadius => {
    f.events['host-message']({data:{type:'desktop-settings',protocol:1,closeToTray:true,fullScreen:false,windowRadius}});
    f.flush();
  };
  update(0);
  const group = f.form.children[2].children[1].children[0];
  assert.equal(group.getAttribute('aria-label'), '窗口圆角');
  assert.equal(group.children[0].getAttribute('aria-checked'), 'true');
  group.children[1].events.click();
  assert.equal(f.messages.at(-1).action, 'concentricCorners');
  assert.equal(f.messages.at(-1).value, true);
  assert.equal(group.children[1].getAttribute('aria-checked'), 'false');
  update(40);
  assert.equal(group.children[1].getAttribute('aria-checked'), 'true');
  group.children[0].events.click();
  assert.equal(f.messages.at(-1).value, false);
});

test('查看下载 opens the shared offline shelf only when both the supported site and acknowledged bridge are present', () => {
  for (const bridgeFirst of [true, false]) {
    const f = fixture();
    f.events.DOMContentLoaded();
    f.events['host-message']({ data: { type: 'desktop-settings', protocol: 1, closeToTray: true, fullScreen: false } });
    const signal = () => { f.events['mining-offline-ready'](); f.flush(); };
    const actions = () => f.form.children.at(-1).children[1].children[0].children;
    const labels = () => actions().map(button => button.textContent);
    if (bridgeFirst) f.window.MiningOffline = { version: 1 };
    else f.form.offlineCacheLimit = new Node('input');
    signal();
    assert.deepEqual(labels(), ['查看下载', '重新加载', '退出唱片行']);
    actions()[0].events.click();
    assert.equal(f.messages.at(-1).action, 'downloads');
    assert.equal(f.location.hash, '#/settings');
    assert.equal(f.saved.size, 0);

    f.window.MiningOffline = { version: 1 };
    f.form.offlineCacheLimit = new Node('input');
    signal();
    assert.deepEqual(labels(), ['查看下载', '导出记录', '重新加载', '退出唱片行']);
    actions()[1].events.click();
    assert.equal(f.messages.at(-1).action, 'downloads');
    const before = f.messages.length;
    actions()[0].events.click();
    assert.equal(f.saved.get('cph.library.tab'), 'offline');
    assert.equal(f.location.hash, '#/library');
    assert.equal(f.messages.length, before);
  }
});
