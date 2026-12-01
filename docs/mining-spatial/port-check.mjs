// 产品图与冻结源码的逐样本对照。
//
// 冻结核不在仓库里，所以这里用合成核：两边用同一份核，比的是「移植有没有改变处理」，
// 不是「听感是不是那个 B」。真核到位后用 bench.mjs 和本地冻结页做基准验收。
//
//   node docs/mining-spatial/port-check.mjs            # 用 Playwright 自带 Chromium
//   SPATIAL_BROWSER=msedge node docs/mining-spatial/port-check.mjs
//   SPATIAL_EXECUTABLE=/path/to/chrome node docs/mining-spatial/port-check.mjs
//
// 覆盖四种状态（Hi-Res/Mining × 均衡开/关），以及播放中切均衡、切 Mining 的缓变。
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const root = resolve(here, '../..');
const require = createRequire(resolve(root, 'package.json'));
const { chromium } = require('@playwright/test');
const esbuild = require('esbuild');

const frozen = (name) => readFileSync(resolve(here, 'frozen', name), 'utf8').replaceAll('\r\n', '\n');
const worklet = readFileSync(resolve(root, 'public/audio/mining-dsp.worklet.js'), 'utf8');

// 合成核：中置是带一点尾巴的冲激，交叉项和侧向是衰减噪声。长度取奇数，固有延时是整样本。
function synthBank() {
  let seed = 7;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  const kernel = (len, peak, tail) => {
    const h = new Float32Array(len), c = (len - 1) / 2;
    for (let i = 0; i < len; i++) h[i] = tail * rand() * Math.exp(-Math.abs(i - c) / (len / 10));
    h[c] += peak;
    return Buffer.from(h.buffer).toString('base64');
  };
  const set = (len) => [kernel(len, 0.92, 0.02), kernel(len, 0.04, 0.015), kernel(len, 0.3, 0.05)];
  return { 44100: set(513), 48000: set(557) };
}
const bank = synthBank();

const product = (await esbuild.build({
  entryPoints: [resolve(root, 'src/frontend/player/sound/graph.ts')],
  bundle: true, write: false, format: 'iife', globalName: 'Product', target: 'es2020',
})).outputFiles[0].text;

const eqSwitch = (source, before, after) => {
  assert.equal(source.split(before).length, 2, before);
  return source.replace(before, after);
};
// 和 bench.mjs 同一个测试补丁：均衡关 = 检测器不接滤波器增益
const tonal = eqSwitch(frozen('smart-eq.js'), 'filters.forEach((b,i)=>detector.connect(b.gain,i));',
  'if(eqOn)filters.forEach((b,i)=>detector.connect(b.gain,i));');
const graph = eqSwitch(frozen('stage-and-contour.js'), 'detector.connect(bass.gain,0);detector.connect(presence.gain,1);',
  'if(eqOn){detector.connect(bass.gain,0);detector.connect(presence.gain,1);}');
const page = [
  'let eqOn=true; const audio={paused:false};',
  'const bank=' + JSON.stringify(bank) + ';',
  'const detectorText=' + JSON.stringify(worklet) + ';',
  frozen('comparison.js'), tonal, graph, product,
].join('\n');

const server = createServer((req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end('<!doctype html><script>' + page + '</script>');
});
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
let browser;
try {
  browser = await chromium.launch({
    headless: true,
    ...(process.env.SPATIAL_BROWSER ? { channel: process.env.SPATIAL_BROWSER } : {}),
    ...(process.env.SPATIAL_EXECUTABLE ? { executablePath: process.env.SPATIAL_EXECUTABLE } : {}),
  });
  const tab = await browser.newPage();
  await tab.goto('http://127.0.0.1:' + server.address().port);
  const stats = await tab.evaluate(async () => {
    const seconds = 3;
    const music = (t) => {
      // 有低频、有人声频段、有齿音、左右不对称：每个检测器都有事干
      const kick = Math.sin(2 * Math.PI * 62 * t) * Math.exp(-((t % 0.5) * 9)) * 0.35;
      const voice = 0.14 * Math.sin(2 * Math.PI * 1860 * t) * (0.6 + 0.4 * Math.sin(2 * Math.PI * 3 * t));
      const hiss = 0.03 * Math.sin(2 * Math.PI * 7400 * t);
      const wide = 0.08 * Math.sin(2 * Math.PI * 520 * t + 1.1);
      return [kick + voice + hiss + wide, kick + voice + hiss - 0.6 * wide];
    };
    const source = (ctx) => {
      const n = ctx.length, b = ctx.createBuffer(2, n, ctx.sampleRate);
      const l = b.getChannelData(0), r = b.getChannelData(1);
      for (let i = 0; i < n; i++) { const [x, y] = music(i / ctx.sampleRate); l[i] = x; r[i] = y; }
      const src = ctx.createBufferSource(); src.buffer = b; return src;
    };
    const load = async (ctx) => {
      const url = URL.createObjectURL(new Blob([detectorText], { type: 'text/javascript' }));
      await ctx.audioWorklet.addModule(url); URL.revokeObjectURL(url);
    };

    async function renderFrozen(rate, eq) {
      eqOn = eq;
      const ctx = new OfflineAudioContext(2, rate * seconds, rate), src = source(ctx);
      ctx.createMediaElementSource = () => src;
      const g = buildGraph(ctx, () => {});
      g.comparison.select(1);
      await g.comparison.ready;
      src.start();
      return ctx.startRendering();
    }
    async function renderProduct(rate, route, eq, script) {
      const ctx = new OfflineAudioContext(2, rate * seconds, rate), src = source(ctx);
      await load(ctx);
      const g = Product.buildSoundGraph(ctx, bank, { route, eq });
      const master = ctx.createGain(); master.gain.value = 0.70;
      src.connect(g.input); g.output.connect(master); master.connect(ctx.destination);
      for (const [at, fn] of script ?? []) {
        ctx.suspend(at).then(() => {
          // 离线渲染时 state 不是 running，冻结的淡变会直接跳；这里按播放中的状态走
          Object.defineProperty(ctx, 'state', { value: 'running', configurable: true });
          fn(g); delete ctx.state; ctx.resume();
        });
      }
      src.start();
      return { wave: await ctx.startRendering(), latency: g.latency, mining: g.mining };
    }
    async function renderInput(rate) {
      const ctx = new OfflineAudioContext(2, rate * seconds, rate), src = source(ctx);
      src.connect(ctx.destination); src.start();
      return ctx.startRendering();
    }
    const diff = (a, b, shift = 0) => {
      let m = 0;
      for (let c = 0; c < 2; c++) {
        const x = a.getChannelData(c), y = b.getChannelData(c);
        for (let i = shift; i < x.length; i++) m = Math.max(m, Math.abs(x[i] - y[i - shift]));
      }
      return m;
    };
    const peak = (w) => { let m = 0; for (let c = 0; c < 2; c++) for (const v of w.getChannelData(c)) m = Math.max(m, Math.abs(v)); return m; };
    const maxStep = (w, from, to) => {
      let m = 0;
      for (let c = 0; c < 2; c++) { const x = w.getChannelData(c); for (let i = from + 1; i < to; i++) m = Math.max(m, Math.abs(x[i] - x[i - 1])); }
      return m;
    };

    const rows = [];
    for (const rate of [44100, 48000, 96000]) {
      const frozenOn = await renderFrozen(rate, true), frozenOff = await renderFrozen(rate, false);
      const miningOn = await renderProduct(rate, 1, 1), miningOff = await renderProduct(rate, 1, 0);
      const rawOff = await renderProduct(rate, 0, 0), rawOn = await renderProduct(rate, 0, 1);
      const input = await renderInput(rate);
      const shift = Math.round(miningOn.latency * rate);
      // 原声 + 均衡：同一套冻结滤波器，只接原始 M/S（bench.mjs 的 eqOnly 支路），这里再自己搭一遍作参照
      eqOn = true;
      const refCtx = new OfflineAudioContext(2, rate * seconds, rate), refSrc = source(refCtx);
      await load(refCtx);
      // 参照也在入口加同样的对齐延时：检测器按固定帧窗分析，输入挪了位置窗口也得跟着挪
      const split = refCtx.createChannelSplitter(2), m = refCtx.createGain(), s = refCtx.createGain();
      const align = refCtx.createDelay(0.1); align.delayTime.value = miningOn.latency;
      refSrc.connect(align); align.connect(split);
      for (const [target, ch, v] of [[m, 0, .5], [m, 1, .5], [s, 0, .5], [s, 1, -.5]]) {
        const amp = refCtx.createGain(); amp.gain.value = v; split.connect(amp, ch); amp.connect(target);
      }
      refCtx.audioWorklet.addModule = () => Promise.resolve();
      const eq = buildTonalStage(refCtx, m, s); eq.select(1);
      const contour = buildRoomContour(refCtx, eq, m, s, s);
      await contour.ready;
      contour.ambience.gain.value = 0;
      const refMaster = refCtx.createGain(); refMaster.gain.value = 0.70;
      contour.join.connect(refMaster); refMaster.connect(refCtx.destination);
      refSrc.start();
      const rawRef = await refCtx.startRendering();

      // 播放中切换：1.0 s 关均衡、1.6 s 开回来、2.0 s Mining→原声、2.016 s 又切回 Mining（快速反切）
      const live = await renderProduct(rate, 1, 1, [
        [1.0, (g) => g.eq(0)], [1.6, (g) => g.eq(1)], [2.0, (g) => g.route(0)], [2.016, (g) => g.route(1)],
      ]);
      const around = (t) => [Math.round((t - 0.05) * rate), Math.round((t + 0.08) * rate)];
      const steady = maxStep(miningOn.wave, ...around(1.0));
      const switchSteps = [1.0, 1.6, 2.0].map((t) => maxStep(live.wave, ...around(t)));
      rows.push({
        rate, latencyFrames: shift, mining: miningOn.mining,
        miningEqOn: diff(miningOn.wave, frozenOn),
        miningEqOff: diff(miningOff.wave, frozenOff),
        rawEqOn: diff(rawOn.wave, rawRef),
        rawEqOff: (() => { let m = 0; for (let c = 0; c < 2; c++) { const x = rawOff.wave.getChannelData(c), y = input.getChannelData(c); for (let i = shift; i < x.length; i++) m = Math.max(m, Math.abs(x[i] / 0.70 - y[i - shift])); } return m; })(),
        eqAudible: diff(miningOn.wave, miningOff.wave),
        rawEqAudible: diff(rawOn.wave, rawOff.wave),
        peak: peak(miningOn.wave),
        steadyStep: steady, switchSteps,
        liveAfter: diff(live.wave, miningOn.wave, 0) && (() => {
          // 切回之后（2.5 s 起）应该回到和一直开着的那一份一样
          const from = Math.round(2.5 * rate); let m = 0;
          for (let c = 0; c < 2; c++) { const x = live.wave.getChannelData(c), y = miningOn.wave.getChannelData(c); for (let i = from; i < x.length; i++) m = Math.max(m, Math.abs(x[i] - y[i])); }
          return m;
        })(),
      });
    }
    // 没核：只有原声支路，Mining 请求退回原声
    const ctx = new OfflineAudioContext(2, 48000, 48000);
    await load(ctx);
    const bare = Product.buildSoundGraph(ctx, null, { route: 1, eq: 0 });
    return { rows, noKernel: { mining: bare.mining, latency: bare.latency } };
  });
  for (const r of stats.rows) {
    const row = JSON.stringify(r);
    assert(r.mining && r.latencyFrames > 0, row);
    assert(r.miningEqOn < 1e-6, 'Mining + 均衡 应与冻结 B 逐样本一致 ' + row);
    assert(r.miningEqOff < 1e-6, 'Mining 均衡关 应与冻结 B 去掉均衡控制一致 ' + row);
    assert(r.rawEqOn < 1e-6, '原声 + 均衡 应与冻结滤波器接原始 M/S 一致 ' + row);
    assert(r.rawEqOff < 1e-6, '原声 均衡关 应是延时后的输入 ' + row);
    assert(r.eqAudible > 1e-3 && r.rawEqAudible > 1e-3, '均衡开关要有实际波形变化 ' + row);
    assert(r.switchSteps.every((s) => s < r.steadyStep * 1.6 + 0.01), '切换处不该有比正常音乐更大的跳变 ' + row);
    assert(r.liveAfter < 1e-3, '切回来之后应回到常开状态 ' + row);
  }
  assert.deepEqual(stats.noKernel, { mining: false, latency: 0 });
  console.log(JSON.stringify({ engine: browser.version(), ...stats }, null, 2));
} finally {
  await browser?.close();
  server.close();
}
