const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');
const script = readFileSync(require('node:path').join(__dirname, '../src/MiningQwQMusic/Assets/desktop-bridge.js'), 'utf8');
function fixture(origin, isTop = true) {
  const events = {}, messages = [], clicks = [], styles = [];
  const window = { chrome: { webview: { postMessage: value => messages.push(value), addEventListener: (type, action) => events[type] = action } } };
  window.top = isTop ? window : {};
  window.innerWidth = 1200;
  const properties = {};
  const context = { window, location: { origin, hash: '#/' }, requestAnimationFrame() {}, MutationObserver: class { observe() {} }, getComputedStyle: () => ({colorScheme:'light',getPropertyValue:()=> '#f3f2ee'}), setInterval() {}, addEventListener: (type, action) => events[type] = action,
    document: { body:{}, documentElement: { dataset: {}, style:{setProperty:(key,value)=>properties[key]=value} }, head: { append(style) { styles.push(style.textContent); } }, createElement: () => ({}), querySelectorAll:()=>[], querySelector: selector => selector.includes('np-title') ? { textContent: 'Test Song' } : selector.includes('np-artist') ? { textContent: 'Artist' } : { click: () => clicks.push(selector) } } };
  vm.runInNewContext(script, context);
  return { events, messages, clicks, styles, properties, document:context.document, window };
}
test('bridge is absent on untrusted origins and child frames', () => {
  assert.equal(Object.keys(fixture('https://evil.test').events).length, 0);
  assert.equal(Object.keys(fixture('https://echo.miningqwq.cn', false).events).length, 0);
});
test('window geometry updates the local caption safe area and clears the clip in full screen', () => {
  const f = fixture('https://echo.miningqwq.cn');
  f.events.DOMContentLoaded();
  f.events.message({data:{type:'window',fullScreen:false,cornerRadiusPx:24}});
  assert.equal(f.properties['--window-clip'], 'inset(0 round 25px)');
  assert.match(f.styles[0], /scrollbar-gutter: auto/);
  f.events.message({data:{type:'window',fullScreen:true,captionInsetPx:0,captionHeightPx:0}});
  assert.equal(f.properties['--window-clip'], 'none');
  assert.equal(f.document.documentElement.dataset.desktopFullscreen, 'true');
  assert.equal(f.properties['--caption-inset'], '0px');
  assert.equal(f.messages[0].palette.bg, '#f3f2ee');
});
test('native commands use website controls and unknown commands do nothing', () => {
  const f = fixture('https://echo.miningqwq.cn');
  for (const command of ['play', 'previous', 'next', 'unknown', '__proto__', 'constructor']) f.events.message({ data: { type: 'command', command } });
  assert.equal(f.clicks.length, 3);
  f.events.DOMContentLoaded();
  assert.equal(f.messages[0].title, 'Test Song');
  assert.equal(f.messages[0].artist, 'Artist');
});
test('concentric insets are measured in native pixels even with different web and desktop scaling', () => {
  const f = fixture('https://echo.miningqwq.cn');
  f.events.DOMContentLoaded();
  for (const [radius, ratio] of [[40,1],[50,1.3],[60,1.5],[80,2]]) {
    f.window.devicePixelRatio = ratio;
    f.events.message({data:{type:'window',cornerRadiusPx:radius,concentric:true}});
    assert.equal(f.document.documentElement.dataset.concentric, 'true');
    const pixels = key => Math.round(parseFloat(f.properties[key]) * ratio);
    assert.equal(pixels('--window-gap'), radius * 0.3);
    assert.equal(pixels('--window-radius') - pixels('--window-gap'), radius * 0.7);
  }
  f.events.message({data:{type:'window',cornerRadiusPx:0}});
  assert.equal(f.document.documentElement.dataset.concentric, 'false');
  assert.equal(f.properties['--window-clip'], 'none');
});
test('caption input is exclusive to system buttons and respects resized bounds, fullscreen and keyboard', () => {
  const f = fixture('https://echo.miningqwq.cn');
  const update = (fullScreen, captionInsetPx, captionHeightPx) => f.events.message({data:{type:'window', fullScreen, captionInsetPx, captionHeightPx}});
  function captured(type, x, y, detail = 1) {
    let prevented = false, stopped = false;
    f.events[type]({type, clientX:x, clientY:y, detail, preventDefault(){prevented=true;}, stopImmediatePropagation(){stopped=true;}});
    assert.equal(prevented,stopped);
    return stopped;
  }
  update(false, 141, 31);
  for (const x of [1060, 1125, 1199]) for (const type of ['pointerdown','pointerup','mousedown','mouseup','click','dblclick'])
    assert.equal(captured(type, x, 15),true);
  assert.equal(captured('click',1058,15),false);
  assert.equal(captured('click',1199,31),false);
  assert.equal(captured('click',1199,15,0),false);
  update(true, 0, 0);
  assert.equal(captured('click',1199,15),false);
});
