import { createServer } from 'node:http';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { devices, expect, test, type Page } from '@playwright/test';
import { captureOutput, graphEvidence, installProbe, mediaState, systemAction, visibility } from './mining-output';
import { installMobilePcmProbe } from './mobile-pcm-probe';

const tracks = ['201', '202'].map((id, i) => ({
  id, name: ['第一段标记', '第二段标记'][i], artists: [{ id: 'a1', name: '测试' }],
  album: { id: 'b1', name: '合成音频' }, durationMs: 10000,
}));
test.use({ serviceWorkers: 'block' });
const fixture = process.env.PLAYWRIGHT_MINING_FIXTURE === '1';
const lab = process.env.NEXT_PUBLIC_MINING_LAB === '1' && process.env.PLAYWRIGHT_PRODUCTION !== '1';
const liveBuild = (mobile: boolean) => process.env.NEXT_PUBLIC_MINING_LIVE_DSP === '1' ||
  (mobile && process.env.NEXT_PUBLIC_MINING_LIVE_DSP !== '0');
const asset = /\/mining\/[01]-[0-9a-f]{64}\.wav$/;

function probeWav(webAudio: boolean, clockMarkers = false, baseHz = 400, seconds = 10) {
  const rate = webAudio ? 48000 : 8000;
  const samples = Buffer.alloc(44 + rate * 2 * seconds);
  samples.write('RIFF');
  samples.writeUInt32LE(samples.length - 8, 4);
  samples.write('WAVEfmt ', 8);
  samples.writeUInt32LE(16, 16);
  samples.writeUInt16LE(1, 20);
  samples.writeUInt16LE(1, 22);
  samples.writeUInt32LE(rate, 24);
  samples.writeUInt32LE(rate * 2, 28);
  samples.writeUInt16LE(2, 32);
  samples.writeUInt16LE(16, 34);
  samples.write('data', 36);
  samples.writeUInt32LE(samples.length - 44, 40);
  for (let i = 0; i < rate * seconds; i++) {
    const angle = 2 * Math.PI * i / rate;
    const probe = webAudio && !clockMarkers ? 7000 * Math.sin(7200 * angle) + 2200 * Math.sin(1900 * angle) : 0;
    const hz = clockMarkers ? baseHz + 100 * Math.floor(i / rate) : 440;
    samples.writeInt16LE(Math.round(5000 * Math.sin(hz * angle) + probe), 44 + i * 2);
  }
  return samples;
}

test('three simultaneous playlist picks measure mobile PCM @mobile-lab', async ({ browser }, info) => {
  const dir = process.env.MOBILE_PROBE_DIR, mode = process.env.MOBILE_PROBE_MODE;
  test.skip(!dir || !['original', 'A', 'B'].includes(mode ?? ''));
  test.setTimeout(120000);
  const run = await mkdtemp(join(dir!, 'web-' + mode + '-'));
  const jobs = new Map<string, { startMs?: number; readyMs?: number; hash?: string; error?: string }>();
  let serial = Promise.resolve();
  let firstRequest = 0;
  async function range(route: import('@playwright/test').Route, path: string) {
    const data = await readFile(path);
    const r = route.request().headers().range?.match(/^bytes=(\d+)-(\d*)$/);
    const lo = Number(r?.[1] ?? 0), hi = Math.min(data.length - 1, Number(r?.[2] || data.length - 1));
    return route.fulfill({ status: r ? 206 : 200, contentType: path.endsWith('flac') ? 'audio/flac' : 'audio/wav',
      headers: { 'Accept-Ranges': 'bytes', ...(r ? { 'Content-Range': `bytes ${lo}-${hi}/${data.length}` } : {}) },
      body: data.subarray(lo, hi + 1) });
  }
  const ids = ['201', '202', '203'];
  const contexts = await Promise.all(ids.map(() => browser.newContext({ ...devices['Pixel 7'],
    baseURL: String(info.project.use.baseURL), serviceWorkers: 'block' })));
  try {
    const clients = await Promise.all(ids.map(async (id, i) => {
      const page = await contexts[i].newPage();
      const log = await prepare(page, { sound: mode === 'original' ? 'original' : 'mining', eq: false },
        { trackId: id, webAudio: true });
      await installMobilePcmProbe(page);
      await page.route('**/play-url?**', route => route.fulfill({ json: { code: 0, data: { trackId: id,
        url: '/lab/' + id + '.flac', preview: false, access: 'free', level: 'lossless', ttlSeconds: 600,
        resolvedVia: 'primary', authorizationScope: 'authorized' } } }));
      await page.route('**/lab/*.flac', route => range(route, join(dir!, id + '.flac')));
      await page.route('**/mining/0-*.wav', route => range(route, join(run, id + '.wav')));
      await page.route('**/mining?**', async route => {
        if (mode !== 'A') return route.abort();
        if (!jobs.has(id)) {
          const entry: NonNullable<ReturnType<typeof jobs.get>> = {};
          firstRequest ||= performance.now();
          jobs.set(id, entry);
          serial = serial.then(async () => {
            entry.startMs = performance.now() - firstRequest;
            const child = spawn(process.execPath, ['ops/scripts/render-mining.mjs', '--input', join(dir!, id + '.wav'),
              '--eq', 'off', '--output', join(run, id + '.wav')], { env: { ...process.env, MINING_RENDER_LOCK_DIR: run }, windowsHide: true });
            let result = '', error = '';
            child.stdout.on('data', s => { result += s; });
            child.stderr.on('data', s => { error += s; });
            const code = await new Promise<number | null>((ok, fail) => { child.on('error', fail); child.on('close', ok); });
            if (code !== 0) throw new Error(error);
            entry.hash = JSON.parse(result).sha256;
            entry.readyMs = performance.now() - firstRequest;
          }).catch(error => { entry.error = String(error); });
        }
        const job = jobs.get(id)!;
        if (job.error) return route.fulfill({status: 503, body: job.error});
        const frames = 480073;
        const data = job.hash ? { trackId: id, eq: false, preview: false, frames, durationMs: frames / 48, sampleRate: 48000,
          renderVersion: 'mining-b-48k-v1', audience: 'playback-authorized', url: '/api/music/track/' + id + '/mining/0-' + job.hash + '.wav' }
          : { state: 'preparing', retryAfterMs: 1000 };
        return route.fulfill({ status: job.hash ? 200 : 202, json: { code: 0, data } });
      });
      await page.goto('/#/playlist/p1');
      const start = page.getByRole('button', { name: '放上唱机' }).first();
      await start.evaluate(el => el.addEventListener('click', () => Reflect.set(window, 'clickAt', performance.now()), { capture: true, once: true }));
      return { page, log, start };
    }));
    await Promise.all(clients.map(client => client.start.click()));
    const results = await Promise.all(clients.map(async ({ page, log }, i) => {
      await page.waitForFunction(key => Number.isFinite(Reflect.get(window, 'pcm')[key]),
        mode === 'original' ? 'dryMs' : 'wetMs', { timeout: 35000 });
      return { id: ids[i], ...await page.evaluate(() => Reflect.get(window, 'pcm')),
        ...(await mediaState(page)), ordinaryRequests: log.original.length, miningRequests: log.resolver.length };
    }));
    const session = await browser.newBrowserCDPSession();
    const cpu = async () => new Map((await session.send('SystemInfo.getProcessInfo')).processInfo.map(p => [p.id, p.cpuTime]));
    const before = await cpu(), began = performance.now();
    await Promise.all(clients.map(({page}, i) => page.waitForFunction(t =>
      Reflect.get(window, 'playedMedia')?.currentTime >= t, (results[i].time ?? 0) + 3)));
    const after = await cpu();
    const browserCpuSeconds = [...after].reduce((sum, [pid, seconds]) => sum + Math.max(0, seconds - (before.get(pid) ?? 0)), 0);
    const evidence = { mode, engine: browser.version(), results, jobs: Object.fromEntries(jobs),
      playbackWindowMs: performance.now() - began, browserCpuSeconds };
    await writeFile(join(run, 'receipt.json'), JSON.stringify(evidence, null, 2));
    console.log(JSON.stringify(evidence));
    if (mode === 'B') {
      expect(jobs.size).toBe(0);
      for (const result of results) {
        expect(result.dryMs).toBeGreaterThan(0);
        expect(result.wetMs).toBeGreaterThan(result.dryMs);
        expect(result.miningRequests).toBe(0);
      }
    }
  } finally {
    await Promise.all(contexts.map(context => context.close()));
    await serial;
  }
});

async function prepare(page: Page, settings: Record<string, unknown>, options: { reportedLevel?: string | null; levelInferred?: boolean; trackId?: string; webAudio?: boolean; clockMarkers?: boolean; queueLength?: number; seconds?: number } = {}) {
  const { reportedLevel = 'hires', levelInferred = false, trackId, webAudio = false } = options;
  const catalog = options.queueLength ? Array.from({ length: options.queueLength }, (_, i) => ({
    ...tracks[i % 2], id: String(201 + i), durationMs: (options.seconds ?? 10) * 1000,
  })) : trackId ? [{ ...tracks[0], id: trackId }] : tracks;
  const playlist = { id: 'p1', name: '声场', tracks: catalog };
  const log = { resolver: [] as string[], original: [] as string[], localDSP: [] as string[] };
  await page.context().route('**/*', route => {
    const url = new URL(route.request().url());
    return url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)
      ? route.continue() : route.abort('blockedbyclient');
  });
  await installProbe(page, webAudio);
  await page.addInitScript(s => localStorage.setItem('cph.settings.v2', JSON.stringify({ quality: 'hires', npMode: 'classic', ...s })), settings);
  page.on('request', request => {
    const { pathname, search } = new URL(request.url());
    if (pathname.endsWith('/mining')) log.resolver.push(pathname + search);
    if (pathname.endsWith('/play-url')) log.original.push(pathname);
    if (/\/audio\/mining-(dsp|kernels)/.test(pathname)) log.localDSP.push(pathname);
  });

  // All ordinary catalog/provider traffic is stubbed. Mining descriptors and
  // immutable assets are actually served by the application's Next routes.
  const firstClip = probeWav(webAudio, options.clockMarkers, 400, options.seconds);
  const nextClip = options.clockMarkers ? probeWav(webAudio, true, 1800) : firstClip;
  let ordinaryUrl = '/ordinary-synthetic.wav';
  const sampleRange = (url: string, range?: string) => {
    const samples = url.includes('/track-202/') ? nextClip : firstClip;
    const r = range?.match(/^bytes=(\d+)-(\d*)$/);
    const start = r ? Number(r[1]) : 0;
    const end = r?.[2] ? Math.min(Number(r[2]), samples.length - 1) : samples.length - 1;
    return {
      status: r ? 206 : 200,
      headers: { 'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes', 'Content-Length': String(end - start + 1),
        'Access-Control-Allow-Origin': '*', ...(r ? { 'Content-Range': `bytes ${start}-${end}/${samples.length}` } : {}) },
      body: samples.subarray(start, end + 1),
    };
  };
  if (page.context().browser()?.browserType().name() === 'webkit') {
    // WebKit on Windows reads media in a separate process that can bypass page.route.
    const server = createServer((req, res) => {
      if (!/^\/(?:track-20[12]\/)?ordinary-synthetic\.wav$/.test(req.url ?? '')) { res.writeHead(404).end(); return; }
      const { status, headers, body } = sampleRange(req.url!, req.headers.range);
      res.writeHead(status, headers).end(body);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    ordinaryUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + ordinaryUrl;
    page.once('close', () => { server.close(); server.closeAllConnections(); });
  } else {
    await page.route('**/ordinary-synthetic.wav', route =>
      route.fulfill(sampleRange(route.request().url(), route.request().headers().range)));
  }
  await page.route('**/api/**', route => {
    const p = new URL(route.request().url()).pathname;
    const id = p.split('/')[4];
    const ok = (data: unknown) => route.fulfill({ json: { code: 0, data, message: 'ok', traceId: 'e2e' } });
    if (p.endsWith('/mining') || asset.test(p)) return route.fallback();
    if (p.endsWith('/auth/refresh')) return route.fulfill({ status: 401, json: { code: 5203, message: '会话已过期', traceId: 'e2e', retryable: false } });
    if (p.endsWith('/discover/home')) return ok({ blocks: [], searchAssist: { defaultKeyword: '夜', hotKeywords: [], suggestions: [] } });
    if (p.endsWith('/search-assist')) return ok({ defaultKeyword: '夜', hotKeywords: [], suggestions: [] });
    if (p.includes('/playlist/')) return ok(playlist);
    if (p.endsWith('/quality-options')) return ok({ trackId: id, availableLevels: ['standard', 'exhigh', 'lossless', 'hires'], fallbackMap: {} });
    if (p.endsWith('/play-url')) {
      const url = options.clockMarkers ? ordinaryUrl.replace('/ordinary-synthetic', '/track-' + id + '/ordinary-synthetic') : ordinaryUrl;
      return ok({ trackId: id, url, preview: false, ttlSeconds: 600, access: 'free', resolvedVia: 'primary', authorizationScope: 'authorized', ...(reportedLevel ? { level: reportedLevel, levelInferred } : {}) });
    }
    if (p.endsWith('/lyric')) return ok({ trackId: id, lines: [{ timeMs: 0, text: '起点' }, { timeMs: 5000, text: '中点' }] });
    if (p.endsWith('/insight')) return ok({ trackId: id, creators: [], alternatives: [] });
    if (p.includes('/scene/')) return ok({ tags: [], resources: [] });
    if (p.endsWith('/' + id)) return ok(catalog.find(track => track.id === id));
    return route.fulfill({ status: 404, json: { code: 404, message: '未匹配的测试接口', traceId: 'e2e' } });
  });
  return { ...log, ordinaryUrl };
}

async function play(page: Page, trace = false) {
  await page.goto(trace ? '/?playbackTrace=1#/playlist/p1' : '/#/playlist/p1');
  const start = page.getByRole('button', { name: '放上唱机' }).first();
  await start.evaluate(el => el.addEventListener('click', () => Reflect.set(window, 'clickAt', performance.now()), { once: true, capture: true }));
  await start.click();
}
const quality = (page: Page, mobile: boolean) => page.locator(mobile ? '.np-quality .q-chip' : 'footer.player .q-chip').first();
const transport = (page: Page) => page.locator('footer.player .play-btn');
const panel = (page: Page) => page.getByRole('dialog', { name: '音质' });
const slider = (page: Page) => page.locator('footer.player').getByRole('slider', { name: '播放进度' });

async function controls(page: Page, mobile: boolean) {
  if (mobile) await page.getByRole('button', { name: '打开正在播放' }).first().click();
}
async function expectPlaying(page: Page, pattern: RegExp) {
  await expect.poll(async () => {
    const state = await mediaState(page);
    return state && !state.paused && pattern.test(state.url) && state.time > 0;
  }, { timeout: 15000 }).toBe(true);
}

for (const denied of ['guest', 'preview', 'restricted']) {
  test(`local Mining retains the ordinary decoder for ${denied} @mobile-gate`, async ({ page, isMobile }) => {
    test.skip(!lab || !liveBuild(isMobile));
    const log = await prepare(page, { sound: 'mining', eq: false }, { webAudio: true });
    await page.route('**/play-url?**', route => route.fulfill({ json: { code: 0, data: { trackId: '201',
      url: log.ordinaryUrl, preview: denied === 'preview', level: 'exhigh', access: 'free',
      restrictionReason: denied === 'restricted' ? 'restricted' : undefined,
      resolvedVia: 'primary', authorizationScope: denied === 'guest' ? 'guest' : 'authorized' } } }));
    await play(page);
    await expectPlaying(page, /ordinary-synthetic.wav$/);
    await controls(page, isMobile);
    await quality(page, isMobile).click();
    await expect(panel(page).locator('.q-sound')).toContainText('保留当前普通音质');
    expect((await graphEvidence(page)).activeBound).toBe(false);
    expect(log.localDSP).toEqual([]);
  });
}

test('cold ordinary playback survives throttled fade timers @mobile-dry-clock', async ({ page, isMobile }, info) => {
  test.skip(!isMobile);
  const log = await prepare(page, { quality: 'exhigh', sound: 'original', eq: false }, { webAudio: true, clockMarkers: true });
  await page.addInitScript(() => {
    const schedule = window.setTimeout.bind(window);
    const play = HTMLMediaElement.prototype.play;
    let armed = false;
    const hide = () => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      document.dispatchEvent(new Event('visibilitychange'));
    };
    HTMLMediaElement.prototype.play = function () {
      if (!armed) { armed = true; schedule(hide, 650); }
      return play.call(this);
    };
    Reflect.set(window, 'setTimeout', (fn: TimerHandler, ms?: number, ...args: unknown[]) => {
      if (armed && ms === 16 && typeof fn === 'function' && fn.name === 'tick') {
        hide();
        return schedule(fn, 60000, ...args);
      }
      return schedule(fn, ms, ...args);
    });
  });
  await play(page, true);
  await expectPlaying(page, /ordinary-synthetic.wav$/);
  await expect.poll(async () => (await mediaState(page))!.time).toBeGreaterThan(1);
  const volume = await page.evaluate(() => Reflect.get(window, 'playedMedia').volume);
  expect(volume).toBeCloseTo(.8, 2);
  expect((await graphEvidence(page)).contexts).toBe(0);
  const first = await mediaState(page);
  const wall = performance.now();
  const pcm = await captureOutput(page, 3.2);
  expect(pcm.markers.every(m => m.rms > .01)).toBe(true);
  // Each second has a unique tone. Exclude windows straddling a tone change.
  const interior = pcm.markers.filter(m => m.mediaTime % 1 > .3 && m.mediaTime % 1 < .8);
  const seconds = [...new Set(interior.map(m => Math.floor(m.mediaTime)))];
  expect(seconds.length).toBeGreaterThanOrEqual(3);
  expect(seconds).toEqual(seconds.map((_, i) => seconds[0] + i));
  for (const m of interior) expect(Math.abs(m.hz - (400 + 100 * Math.floor(m.mediaTime)))).toBeLessThan(20);
  expect(Math.abs(pcm.wallSeconds - pcm.outputSeconds)).toBeLessThan(.35);
  await page.waitForTimeout(700);
  const last = await mediaState(page);
  const wallMs = performance.now() - wall;
  const mediaMs = (last!.time - first!.time) * 1000;
  expect(Math.abs(mediaMs - wallMs)).toBeLessThan(350);
  await expect.poll(() => log.original.length, { timeout: 14000 }).toBe(2);
  await expectPlaying(page, /track-202\/ordinary-synthetic.wav$/);
  await expect.poll(async () => (await mediaState(page))!.time).toBeLessThan(3);
  const nextPcm = await captureOutput(page, .4);
  expect(nextPcm.markers.every(m => m.rms > .01 && m.hz > 1750)).toBe(true);
  await visibility(page, false);
  expect((await mediaState(page))!.paused).toBe(false);
  const snapshot = await page.evaluate(() => Reflect.get(window, 'miningPlaybackTrace')());
  const rows = JSON.parse(snapshot).rows as { event: string; queueIndex: number; mediaMs: number }[];
  expect(rows.filter(row => row.event === 'source-selected').map(row => row.queueIndex)).toEqual([0, 1]);
  expect(rows.filter(row => row.event === 'ended')).toHaveLength(1);
  expect(rows.some(row => row.event === 'natural-next')).toBe(true);
  expect(rows.some(row => ['error', 'seek-request', 'unavailable-auto-skip'].includes(row.event))).toBe(false);
  expect(snapshot).not.toContain('ordinary-synthetic');
  await info.attach('ordinary-timeline', { contentType: 'application/json',
    body: JSON.stringify({ environment: 'desktop Chromium, emulated visibility', rows,
      wallMs: Math.round(wallMs), mediaMs: Math.round(mediaMs), pcm: pcm.markers, nextPcm: nextPcm.markers }) });
});

test('installed Harmony hands the ordinary member queue to native playback and resumes the selected song', async ({ page, isMobile }) => {
  test.skip(!isMobile);
  const log = await prepare(page, { quality: 'exhigh', sound: 'original', eq: false }, { webAudio: true, clockMarkers: true, reportedLevel: 'exhigh' });
  await page.addInitScript(() => {
    Reflect.set(window, 'MiningMemberQueue', { version: 1,
      async start(data: { tracks: { id: string }[] }) { Reflect.set(window, 'handedTracks', data.tracks.map(t => t.id)); },
      async take() { return { index: 1, id: '202', position: 3000, playing: true }; },
      async stop() {} });
  });
  await play(page);
  await expectPlaying(page, /track-201\/ordinary-synthetic.wav$/);
  await visibility(page, true);
  expect(await page.evaluate(() => Reflect.get(window, 'handedTracks'))).toEqual(['201', '202']);
  expect((await mediaState(page))?.paused).toBe(true);
  await visibility(page, false);
  await expectPlaying(page, /track-202\/ordinary-synthetic.wav$/);
  expect((await mediaState(page))!.time).toBeGreaterThanOrEqual(3);
  expect(log.resolver).toEqual([]);
});

test('background before the play promise settles keeps the ordinary decoder audible', async ({ page, isMobile }) => {
  test.skip(!isMobile);
  await prepare(page, { quality: 'exhigh', sound: 'original', eq: false }, { webAudio: true });
  await page.addInitScript(() => {
    const original = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      const playing = original.call(this);
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      document.dispatchEvent(new Event('visibilitychange'));
      // Delay only the page callback. The browser continues decoding the real fixture.
      return playing.then(() => new Promise<void>(resolve => {
        Reflect.set(window, 'releasePlayCallback', resolve);
      }));
    };
  });
  await play(page);
  await expectPlaying(page, /ordinary-synthetic.wav$/);
  const volume = await page.evaluate(() => Reflect.get(window, 'playedMedia').volume);
  expect(volume).toBeCloseTo(.8, 2);
  expect((await captureOutput(page, .5)).markers.every(m => m.rms > .01)).toBe(true);
  await page.evaluate(() => Reflect.get(window, 'releasePlayCallback')());
});

test('processed playlist survives pause, seek, page visibility and natural next @mobile-lifecycle', async ({ page, isMobile }, info) => {
  test.skip(!lab || !liveBuild(isMobile));
  const log = await prepare(page, { sound: 'mining', eq: true }, { webAudio: true });
  // Distinct URLs prove the next track actually replaced the first one.
  await page.route('**/play-url?**', route => {
    const id = new URL(route.request().url()).pathname.split('/')[4];
    return route.fulfill({ json: { code: 0, data: { trackId: id, url: log.ordinaryUrl.replace('/ordinary-synthetic', '/track-' + id + '/ordinary-synthetic'),
      preview: false, level: 'lossless', access: 'free', resolvedVia: 'primary', authorizationScope: 'authorized' } } });
  });
  const wet = async (id: string) => {
    await expectPlaying(page, new RegExp(id + '/ordinary-synthetic.wav$'));
    await expect.poll(async () => {
      const graph = await graphEvidence(page);
      return graph.activeBound && graph.wetMix === 1 && graph.rms > .001;
    }).toBe(true);
  };
  await play(page);
  await wet('201');
  await systemAction(page, 'pause');
  await expect.poll(async () => (await mediaState(page))?.paused).toBe(true);
  await systemAction(page, 'play');
  await wet('201');
  // Exercise the ordinary player's own seek path through the system media session.
  await page.evaluate(() => Reflect.get(window, 'systemActions').get('seekto')({action: 'seekto', seekTime: 0}));
  await visibility(page, true);
  await expect.poll(async () => (await graphEvidence(page)).activeBound).toBe(false);
  await expectPlaying(page, /201\/ordinary-synthetic.wav$/);
  const start = await mediaState(page);
  const wall = performance.now();
  for (const hidden of [false, true, false, true]) {
    await visibility(page, hidden);
    await page.waitForTimeout(300);
    const now = await mediaState(page);
    expect(now?.rate).toBe(1);
    expect(now?.paused).toBe(false);
    expect(Math.abs(now!.time - start!.time - (performance.now() - wall) / 1000)).toBeLessThan(.35);
    expect((await graphEvidence(page)).activeBound).toBe(false);
  }
  await expect.poll(async () => (await mediaState(page))?.time ?? 0, { timeout: 13000 }).toBeGreaterThan(8.5);
  await expectPlaying(page, /202\/ordinary-synthetic.wav$/);
  await visibility(page, false);
  expect((await graphEvidence(page)).activeBound).toBe(false);
  expect(log.original).toHaveLength(2);
  expect(log.resolver).toEqual([]);
  await info.attach('end-and-next', { contentType: 'application/json', body: JSON.stringify({ log, last: await mediaState(page) }) });
});

test('unverified clients restore a saved Mining choice as ordinary audio', async ({ page, isMobile }) => {
  test.skip(lab);
  const log = await prepare(page, { quality: 'hires', sound: 'mining', eq: false }, { webAudio: true });
  await page.addInitScript(() => { Reflect.set(window, 'miningArkPcm', true); });
  await play(page);
  await expectPlaying(page, /ordinary-synthetic.wav$/);
  await page.evaluate(() => Reflect.set(window, 'recordStoreMedia', {}));
  await controls(page, isMobile);
  await quality(page, isMobile).click();
  await expect(panel(page).getByRole('radio', { name: /Mining 声场/ })).toHaveCount(0);
  await expect(panel(page).getByRole('radio', { name: /^Hi-Res/ })).toHaveAttribute('aria-checked', 'true');
  expect(log.resolver).toEqual([]);
  expect((await graphEvidence(page)).contexts).toBe(0);
});

test('retired preference resolves to ordinary Hi-Res and the Mining option remains accessible', async ({ page, isMobile }) => {
  const log = await prepare(page, { quality: 'jymaster' });
  await play(page);
  await controls(page, isMobile);
  await quality(page, isMobile).click();
  await expect(panel(page).getByRole('radio', { name: /^Hi-Res/ })).toHaveAttribute('aria-checked', 'true');
  await expect(panel(page).getByRole('radio', { name: /Mining 声场/ })).toHaveCount(lab ? 1 : 0);
  for (const gone of ['杜比全景声', '沉浸环绕声', '高清环绕声', '超清母带']) await expect(panel(page).getByText(gone)).toHaveCount(0);
  expect(log.original).toHaveLength(1);
  expect(log.resolver).toHaveLength(0);
  await expect(panel(page).getByRole('switch', { name: '智能均衡' })).toHaveAttribute('aria-checked', 'false');
});

for (const inferred of [false, true]) {
  test(`ordinary playback labels ${inferred ? 'inferred' : 'missing'} source level as unconfirmed`, async ({ page, isMobile }) => {
    await prepare(page, {}, { reportedLevel: inferred ? 'hires' : null, levelInferred: inferred });
    await play(page);
    await controls(page, isMobile);
    await expect(quality(page, isMobile)).toHaveAttribute('aria-label', /源档未确认/);
  });
}

test('unavailable cloud Mining keeps ordinary playback audible', async ({ page, isMobile }) => {
  test.skip(!lab || liveBuild(isMobile), 'Catalog-specific playback policy');
  // Track 203 has no Mining grant even in the opt-in catalog.
  const log = await prepare(page, { sound: 'mining' }, { trackId: '203' });
  await play(page);
  await controls(page, isMobile);
  await quality(page, isMobile).click();
  const mining = panel(page).getByRole('radio', { name: /Mining 声场/ });
  await expect(mining).toHaveAttribute('aria-checked', 'true');
  await expect(panel(page).locator('.q-sound')).toContainText(/不可用|未准备/);
  await expectPlaying(page, /ordinary-synthetic.wav$/);
  expect(log.original).toHaveLength(1);
  await panel(page).getByRole('radio', { name: /^Hi-Res/ }).click();
  await expect.poll(() => log.original.length).toBe(1);
  expect(log.localDSP).toEqual([]);
});

test('ordinary EQ changes the measured frequency balance and remains audible if Mining is unavailable', async ({ page, isMobile }, info) => {
  const log = await prepare(page, {}, { trackId: '203', webAudio: true });
  await play(page);
  await expectPlaying(page, /ordinary-synthetic.wav$/);
  await controls(page, isMobile);
  await quality(page, isMobile).click();
  const eq = panel(page).getByRole('switch', { name: '智能均衡' });
  await eq.click();
  await expect(panel(page).locator('.q-sound')).toContainText(/本机/);
  // A uniform master/volume change cancels in this two-band ratio.
  await expect.poll(async () => (await graphEvidence(page)).eqDb ?? 0).toBeLessThan(-0.45);
  const measured = await graphEvidence(page);
  expect(measured.activeBound).toBe(true);
  expect(measured.processors).toContain('chorus-eq-compare');
  await eq.click();
  await expect(eq).toHaveAttribute('aria-checked', 'false');
  await expect.poll(async () => {
    const graph = await graphEvidence(page);
    return !graph.activeBound || (graph.eqDb != null && Math.abs(graph.eqDb) < 0.2);
  }).toBe(true);
  const bypassed = await graphEvidence(page);
  await eq.click();
  await expect.poll(async () => (await graphEvidence(page)).eqDb ?? 0).toBeLessThan(-0.45);
  if (!lab) {
    await expect(panel(page).getByRole('radio', { name: /Mining 声场/ })).toHaveCount(0);
    if (isMobile) {
      await visibility(page, true);
      await expect.poll(async () => (await graphEvidence(page)).activeBound).toBe(false);
      await expectPlaying(page, /ordinary-synthetic.wav$/);
    }
    return;
  }
  await panel(page).getByRole('radio', { name: /Mining 声场/ }).click();
  const live = liveBuild(isMobile);
  await expect(panel(page).locator('.q-sound')).toContainText(live ? /Mining 声场和智能均衡已启用/ : /不可用/);
  await expectPlaying(page, /ordinary-synthetic.wav$/);
  await expect(quality(page, isMobile)).toHaveAttribute('aria-label', live ? /Mining/ : /Hi-Res/);
  expect((await graphEvidence(page)).activeBound).toBe(true);
  if (isMobile) {
    await eq.click();
    await panel(page).getByRole('radio', { name: /^Hi-Res/ }).click();
    await expect.poll(async () => (await graphEvidence(page)).activeBound).toBe(false);
    await visibility(page, true);
    await expectPlaying(page, /ordinary-synthetic.wav$/);
    await visibility(page, false);
  }
  expect(log.original).toHaveLength(1);
  await info.attach('ordinary-eq-response', { contentType: 'application/json', body: JSON.stringify({ measured, bypassed }) });
});

for (const allow of [true, false]) {
  test(`live Mining follows a redirect and ${allow ? 'uses the processed decoder' : 'restores native playback when CORS is denied'}`, async ({ page, isMobile }) => {
    test.skip(!lab || !liveBuild(isMobile));
    await prepare(page, { sound: 'mining', eq: false }, { webAudio: true });
    const data = probeWav(true);
    const server = createServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { 'Access-Control-Allow-Origin': '*', Location: `http://localhost:${(server.address() as AddressInfo).port}/song.wav` });
        return res.end();
      }
      const start = Number(req.headers.range?.match(/^bytes=(\d+)-/)?.[1] ?? 0);
      res.writeHead(req.headers.range ? 206 : 200, { 'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes',
        ...(allow ? { 'Access-Control-Allow-Origin': '*' } : {}),
        ...(req.headers.range ? { 'Content-Range': `bytes ${start}-${data.length-1}/${data.length}` } : {}) });
      res.end(data.subarray(start));
    });
    await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/redirect`;
      await page.route('**/play-url?**', route => route.fulfill({ json: { code: 0, data: {
        url, trackId: '201', preview: false, access: 'free', level: 'exhigh', ttlSeconds: 600, resolvedVia: 'primary', authorizationScope: 'authorized',
      } } }));
      await play(page);
      await controls(page, isMobile);
      await quality(page, isMobile).click();
      await expect(panel(page).locator('.q-sound')).toContainText(allow ? 'Mining 声场已启用' : '保留当前普通音质');
      await expect.poll(async () => (await mediaState(page))?.time ?? 0).toBeGreaterThan(0.5);
      expect((await graphEvidence(page)).activeBound).toBe(allow);
      if (!allow) expect(await quality(page, isMobile).getAttribute('aria-label')).toContain('极高');
    } finally {
      server.closeAllConnections();
      await new Promise<void>(ok => server.close(() => ok()));
    }
  });
}

test('a pending full recording preserves the ordinary lyric and cursor on handover', async ({ page }) => {
  test.skip(process.env.PLAYWRIGHT_MINING_FULL_TRACK !== '1');
  await prepare(page, { sound: 'mining' }, { trackId: '201' });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/201/mining?eq=0', async route => { await gate; await route.fallback(); });
  try {
    await play(page);
    await expectPlaying(page, /ordinary-synthetic.wav$/);
    await page.getByRole('button', { name: '打开正在播放' }).first().click();
    const lyric = page.locator('.nowplaying .lyric-line.active');
    await expect(lyric).toContainText('起点');
    await slider(page).press('ArrowRight');
    await expect(lyric).toContainText('中点');
    const position = (await mediaState(page))!.time;
    release();
    await expectPlaying(page, /\/201\/mining\/0-/);
    expect((await mediaState(page))!.time).toBeGreaterThanOrEqual(position - 0.1);
    await expect(lyric).toContainText('中点');
    await transport(page).click();
    await expect.poll(async () => (await mediaState(page))!.paused).toBe(true);
  } finally {
    release();
  }
});

// Uses the independently rendered 276-second stereo fixture from the resource benchmark.
test('full rendered recording supports suffix ranges, seeks and uninterrupted native playback', async ({ page, isMobile }, info) => {
  test.skip(process.env.PLAYWRIGHT_MINING_FULL_TRACK !== '1');
  test.setTimeout(355000);
  const log = await prepare(page, { sound: 'mining' }, { trackId: '201' });
  await play(page);
  await expectPlaying(page, /\/201\/mining\/0-/);
  const initial = (await mediaState(page))!;
  expect(initial.duration).toBe(276);
  const tail = await page.request.get(initial.url, { headers: { Range: 'bytes=-288000' } });
  expect(tail.status()).toBe(206);
  expect(tail.headers()['content-range']).toBe('bytes 79200044-79488043/79488044');
  expect((await tail.body()).length).toBe(288000);
  await controls(page, isMobile);
  const bar = slider(page);
  const rect = (await bar.boundingBox())!;
  await transport(page).click();
  await bar.click({ position: { x: rect.width * 0.993, y: rect.height / 2 } });
  await expect.poll(async () => (await mediaState(page))!.time).toBeGreaterThan(270);
  await expect.poll(async () => (await mediaState(page))!.paused).toBe(true);
  await bar.click({ position: { x: 0, y: rect.height / 2 } });
  await expect.poll(async () => (await mediaState(page))!.time).toBeLessThan(1);
  await transport(page).click();
  const read = () => captureOutput(page, 0.25);
  const head = await read();
  await visibility(page, true);
  await expect.poll(async () => (await mediaState(page))!.time, { timeout: 155000, intervals: [1000] }).toBeGreaterThan(137);
  const middle = await read();
  await visibility(page, false);
  await expect.poll(async () => (await mediaState(page))!.time, { timeout: 155000, intervals: [1000] }).toBeGreaterThan(273);
  const end = await read();
  for (const sample of [head, middle, end]) expect(sample.markers[0].rms).toBeGreaterThan(0.01);
  await expect.poll(async () => (await mediaState(page))!.paused, { timeout: 8000 }).toBe(true);
  expect((await mediaState(page))!.time).toBeCloseTo(276, 1);
  expect(log.original).toHaveLength(0);
  expect(log.resolver).toHaveLength(1);
  await info.attach('full-recording', { contentType: 'application/json', body: JSON.stringify({ head, middle, end }) });
});

test.describe('rendered catalog', () => {
  test.skip(!fixture, 'Run node tests/e2e/with-mining-assets.mjs to build and serve the isolated synthetic catalog');
  test.setTimeout(60000);

  test('quality menu selects the rendered EQ variant with no Web Audio or original fallback', async ({ page, isMobile }, info) => {
    const log = await prepare(page, {});
    await play(page);
    await expectPlaying(page, /ordinary-synthetic.wav$/);
    await controls(page, isMobile);
    await quality(page, isMobile).click();
    const descriptorTimes: { status: number; elapsedMs: number }[] = [];
    let started = 0;
    page.on('request', request => {
      if (!started && request.url().endsWith('/201/mining?eq=0')) started = performance.now();
    });
    page.on('response', response => {
      if (started && response.url().endsWith('/201/mining?eq=0')) {
        descriptorTimes.push({ status: response.status(), elapsedMs: Math.round(performance.now() - started) });
      }
    });
    await panel(page).getByRole('radio', { name: /Mining 声场/ }).click();
    await expectPlaying(page, /\/201\/mining\/0-/);
    await expect(panel(page).locator('.q-sound')).toContainText(/云端/);
    const first = await mediaState(page);
    await panel(page).getByRole('switch', { name: '智能均衡' }).click();
    await expectPlaying(page, /\/201\/mining\/1-/);
    expect((await mediaState(page))!.url).not.toBe(first!.url);
    expect(log.original).toHaveLength(1);
    expect([...new Set(log.resolver)]).toEqual(['/api/music/track/201/mining?eq=0', '/api/music/track/201/mining?eq=1']);
    expect(log.localDSP).toEqual([]);
    await info.attach('first-selection-descriptors', { contentType: 'application/json', body: JSON.stringify(descriptorTimes) });
  });

  test('cold Mining keeps the ordinary decoder audible and obeys pause and zero seek during preparation', async ({ page, isMobile }, info) => {
    const id = isMobile ? '205' : '204';
    const log = await prepare(page, {}, { trackId: id, webAudio: true });
    const resolver = `**/api/music/track/${id}/mining?eq=0`;
    let release!: () => void;
    const pausedPreparation = new Promise<void>(resolve => { release = resolve; });
    let polls = 0;
    await page.route(resolver, async route => {
      // Permit the product's cold start and real 202 response. Hold the next
      // descriptor until the user's transport actions have completed.
      if (++polls > 1) await pausedPreparation;
      await route.fallback();
    });
    await play(page);
    await expectPlaying(page, /ordinary-synthetic.wav$/);
    await controls(page, isMobile);
    await quality(page, isMobile).click();
    const preparing = page.waitForResponse(r => r.url().includes(`/track/${id}/mining?`) && r.status() === 202);
    await panel(page).getByRole('radio', { name: /Mining 声场/ }).click();
    try {
      const response = await preparing;
      expect((await response.json()).data.state).toBe('preparing');
      await expect(panel(page).locator('.q-sound')).toContainText(/准备|等待/);
      await expect(quality(page, isMobile)).toHaveAttribute('aria-label', /Hi-Res/);
      const before = (await mediaState(page))!;
      expect(before.url).toMatch(/ordinary-synthetic.wav$/);
      const ordinaryOutput = await captureOutput(page, 0.35);
      expect(ordinaryOutput.markers.length).toBeGreaterThanOrEqual(3);
      expect(ordinaryOutput.markers.every(m => m.rms > 0.01 && m.hz > 1000)).toBe(true);
      expect((await mediaState(page))!.time).toBeGreaterThan(before.time + 0.2);
      await quality(page, isMobile).click();
      await transport(page).click();
      await expect.poll(async () => (await mediaState(page))!.paused).toBe(true);
      const seek = slider(page);
      await seek.press('ArrowLeft');
      await expect.poll(async () => (await mediaState(page))!.time).toBe(0);
    } finally {
      release();
    }
    await expect(quality(page, isMobile)).toHaveAttribute('aria-label', /Mining/, { timeout: 25000 });
    await expect(transport(page)).toHaveAccessibleName('播放');
    await expect(slider(page)).toHaveAttribute('aria-valuenow', '0');
    await transport(page).click();
    await expectPlaying(page, new RegExp(`/${id}/mining/0-`));
    const active = await mediaState(page);
    expect(active!.duration).toBe(10);
    const miningOutput = await captureOutput(page, 0.45);
    const inside = miningOutput.markers.find(m => m.mediaTime % 1 > 0.25 && m.mediaTime % 1 < 0.85);
    expect(inside).toBeDefined();
    const baseHz = isMobile ? 650 : 560;
    expect(Math.abs(inside!.hz - (baseHz + 80 * Math.floor(inside!.mediaTime)))).toBeLessThan(22);
    const graph = await graphEvidence(page);
    expect(graph).toMatchObject({ contexts: 0, processors: [], activeBound: false });
    expect(log.original).toHaveLength(1);
    expect(log.localDSP).toEqual([]);
    await info.attach('cold-render-handoff', { contentType: 'application/json', body: JSON.stringify({ id, polls, graph, active, marker: inside }) });
  });

  test('cancelling an in-flight quality switch leaves the existing ordinary EQ audible', async ({ page, isMobile }) => {
    const log = await prepare(page, { eq: true }, { webAudio: true });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const resolver = '**/api/music/track/201/mining?eq=1';
    await page.route(resolver, async route => {
      await gate;
      await route.fallback();
    });
    await play(page);
    await expectPlaying(page, /ordinary-synthetic.wav$/);
    await controls(page, isMobile);
    await quality(page, isMobile).click();
    await expect.poll(async () => (await graphEvidence(page)).eqDb ?? 0).toBeLessThan(-0.45);
    const requested = page.waitForRequest(resolver);
    await panel(page).getByRole('radio', { name: /Mining 声场/ }).click();
    try {
      await requested;
      await expect(panel(page).locator('.q-sound')).toContainText(/保留.*智能均衡/);
      await panel(page).getByRole('radio', { name: /^Hi-Res/ }).click();
    } finally {
      release();
    }
    await expect(panel(page).locator('.q-sound')).toContainText(/智能均衡.*本机/);
    const cursor = (await mediaState(page))!.time;
    await expect.poll(async () => (await mediaState(page))!.time).toBeGreaterThan(cursor + 0.3);
    await expectPlaying(page, /ordinary-synthetic.wav$/);
    expect((await graphEvidence(page)).activeBound).toBe(true);
    expect(log.original).toHaveLength(1);
    expect(log.resolver).toHaveLength(1);
  });

  test('decoded time markers survive pause, zero seek, visibility changes, and background next', async ({ page, isMobile }, info) => {
    const log = await prepare(page, { sound: 'mining', eq: false });
    await play(page);
    await expectPlaying(page, /\/201\/mining\/0-/);
    await controls(page, isMobile);
    const first = (await mediaState(page))!;
    const readyRequestCount = log.resolver.length;
    expect(new URL(first.url).origin).toBe(new URL(page.url()).origin);
    expect(first.duration).toBe(10);
    expect(first.rate).toBe(1);
    const partial = await page.request.get(first.url, { headers: { Range: 'bytes=48000-48015' } });
    expect(partial.status()).toBe(206);
    expect(partial.headers()['content-range']).toBe('bytes 48000-48015/2880044');
    expect((await partial.body()).length).toBe(16);
    const seekBar = slider(page);
    await expect(seekBar).toHaveAttribute('aria-valuemax', '10000');
    await transport(page).click();
    await expect.poll(async () => (await mediaState(page))?.paused).toBe(true);
    await seekBar.press('ArrowRight');
    await expect.poll(async () => (await mediaState(page))!.time).toBeGreaterThanOrEqual(5);
    const rect = (await seekBar.boundingBox())!;
    await seekBar.click({ position: { x: 0, y: rect.height / 2 } });
    await expect.poll(async () => (await mediaState(page))!.time).toBe(0);
    await visibility(page, true);
    await page.waitForTimeout(350);
    expect(await mediaState(page)).toMatchObject({ paused: true, time: 0, url: first.url });
    await systemAction(page, 'play');
    await expectPlaying(page, /\/201\/mining\/0-/);
    const firstOutput = await captureOutput(page, 3.3);
    assertTimingAndMarkers(firstOutput, 320);
    await visibility(page, false);
    expect((await mediaState(page))!.url).toBe(first.url);
    await visibility(page, true);
    expect(log.resolver.length).toBe(readyRequestCount);
    await systemAction(page, 'nexttrack');
    await expectPlaying(page, /\/202\/mining\/0-/);
    const secondOutput = await captureOutput(page, 2.3);
    assertTimingAndMarkers(secondOutput, 1520);
    await visibility(page, false);
    await transport(page).click();
    await expect.poll(async () => (await mediaState(page))?.paused).toBe(true);
    expect([...new Set(log.resolver)]).toEqual(['/api/music/track/201/mining?eq=0', '/api/music/track/202/mining?eq=0']);
    expect(log.original).toEqual([]);
    expect(log.localDSP).toEqual([]);
    await info.attach('decoded-output', { contentType: 'application/json', body: JSON.stringify({ firstPlayingMs: first.firstPlayingMs, firstOutput, secondOutput }) });
  });

  test('a seek lands on the matching lyric and decoded tone, then the native end advances the queue', async ({ page }, info) => {
    const log = await prepare(page, { sound: 'mining', eq: false });
    await play(page);
    await expectPlaying(page, /\/201\/mining\/0-/);
    await page.getByRole('button', { name: '打开正在播放' }).first().click();
    const line = page.locator('.nowplaying .lyric-line.active');
    const bar = slider(page);
    await transport(page).click();
    await expect.poll(async () => (await mediaState(page))?.paused).toBe(true);
    await bar.press('ArrowRight');
    await expect.poll(async () => (await mediaState(page))!.time).toBeGreaterThanOrEqual(5);
    await expect(line).toContainText('中点');
    await transport(page).click();
    const middle = await captureOutput(page, 2.3);
    assertTimingAndMarkers(middle, 320);
    expect(middle.markers[0].mediaTime).toBeGreaterThan(5);
    await expectPlaying(page, /\/202\/mining\/0-/);
    await expect(line).toContainText('起点');
    expect((await mediaState(page))!.time).toBeLessThan(1.5);
    expect([...new Set(log.resolver)]).toEqual(['/api/music/track/201/mining?eq=0', '/api/music/track/202/mining?eq=0']);
    expect(log.original).toEqual([]);
    await info.attach('decoded-seek', { contentType: 'application/json', body: JSON.stringify(middle) });
  });
});

test('fresh iPhone tab starts audible Mining after a single tap and cold preparation @webkit-cold', async ({ browserName, browser, baseURL, page }, info) => {
  test.skip(browserName !== 'webkit' || !fixture, 'Run node tests/e2e/with-mining-assets.mjs --webkit-cold');
  test.setTimeout(60000);
  // A separate untouched context must explicitly reject audible autoplay.
  // All media operations originate in the document (Playwright evaluation
  // may itself confer user activation on some engines).
  const control = await browser.newContext({ baseURL, ...devices['iPhone 13'], serviceWorkers: 'block' });
  try {
    const other = await control.newPage();
    const { ordinaryUrl } = await prepare(other, {});
    let withoutGesture = '';
    other.on('console', message => {
      if (message.text().startsWith('mining-policy:')) withoutGesture = message.text().slice('mining-policy:'.length);
    });
    await other.route('**/webkit-policy-check', route => route.fulfill({ contentType: 'text/html', body: `
      <script>window.onload = () => setTimeout(() => {
        const media = new Audio(${JSON.stringify(ordinaryUrl)});
        media.play().then(() => console.info('mining-policy:fulfilled'), e => console.info('mining-policy:' + e.name));
      }, 100);</script>` }));
    await other.goto('/webkit-policy-check');
    await expect.poll(() => withoutGesture).toBe('NotAllowedError');
  } finally {
    await control.close();
  }

  type Evidence = { type: string; url?: string; result?: string; time?: number; muted?: boolean; volume?: number; at: number; activation?: boolean };
  const observed: Evidence[] = [];
  const responses: number[] = [];
  await prepare(page, { sound: 'mining', eq: false }, { trackId: '206', webAudio: true });
  // Console events need no callback into the page. In WebKit, resolving an
  // exposed Playwright binding can itself transiently activate the document.
  page.on('console', message => {
    const prefix = 'mining-cold:';
    if (message.text().startsWith(prefix)) observed.push(JSON.parse(message.text().slice(prefix.length)));
  });
  await page.addInitScript(() => {
    const emit = (event: Omit<Evidence, 'at'>) => console.info('mining-cold:' + JSON.stringify({
      ...event, at: performance.now(), activation: navigator.userActivation?.isActive,
    }));
    document.addEventListener('click', e => { if (e.isTrusted) emit({ type: 'tap' }); }, true);
    const original = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      const url = this.currentSrc || this.src;
      emit({ type: 'play', url });
      const result = original.call(this);
      result.then(() => emit({ type: 'promise', result: 'fulfilled', url }), e => emit({ type: 'promise', result: e.name, url }));
      this.addEventListener('timeupdate', () => {
        if (!this.paused && this.currentTime > 0) {
          emit({ type: 'advancing', url: this.currentSrc, time: this.currentTime, muted: this.muted, volume: this.volume });
        }
      });
      return result;
    };
  });
  const endpoint = '/api/music/track/206/mining?eq=0';
  page.on('response', r => { if (r.url().endsWith(endpoint)) responses.push(r.status()); });
  let count = 0;
  await page.route('**' + endpoint, async route => {
    // Simulate a longer song's cold preparation without letting an unrelated
    // operation re-activate this document in the interval after the tap.
    if (++count === 2) await new Promise(resolve => setTimeout(resolve, 7000));
    await route.fallback();
  });
  await page.goto('/#/playlist/p1');
  const button = page.getByRole('button', { name: '放上唱机' }).first();
  await expect(button).toBeVisible();
  expect(observed).toEqual([]);
  await button.tap();
  try {
    await expect.poll(() => {
      const ticks = observed.filter(e => e.type === 'advancing' && e.url?.includes('/206/mining/0-') && !e.muted && e.volume! > 0);
      return ticks.length > 1 && ticks[ticks.length - 1].time! - ticks[0].time! > 0.45;
    }, { timeout: 35000 }).toBe(true);
  } finally {
    await info.attach('webkit-cold-tap', { contentType: 'application/json', body: JSON.stringify({ responses, observed }) });
  }
  expect(responses[0]).toBe(202);
  expect(responses.at(-1)).toBe(200);
  expect(observed.filter(e => e.type === 'tap')).toHaveLength(1);
  const tap = observed.find(e => e.type === 'tap')!;
  const delivered = observed.find(e => e.type === 'promise' && e.result === 'fulfilled' && e.url?.includes('/206/mining/0-'));
  expect(delivered).toBeDefined();
  expect(delivered!.at - tap.at).toBeGreaterThan(6000);
  expect(delivered!.activation).toBe(false);
  const invocation = observed.find(e => e.type === 'play' && e.url === delivered!.url);
  expect(invocation?.activation).toBe(false);
  expect(observed.some(e => e.type === 'advancing' && e.url?.includes('ordinary-synthetic.wav') && !e.muted && e.volume! > 0)).toBe(true);
  // Only inspect the graph after collecting the autonomous playback evidence.
  expect(await graphEvidence(page)).toMatchObject({ contexts: 0, processors: [], activeBound: false });
});

function assertTimingAndMarkers(capture: Awaited<ReturnType<typeof captureOutput>>, firstHz: number) {
  expect(Math.abs(capture.mediaSeconds - capture.outputSeconds)).toBeLessThan(0.35);
  expect(Math.abs(capture.wallSeconds - capture.outputSeconds)).toBeLessThan(0.4);
  // Ignore 200ms either side of transitions (100ms analysis window + decoder
  // buffering). The sequence and spacing are measured on actual decoded PCM.
  const markers = capture.markers.filter(({ mediaTime }) => mediaTime % 1 > 0.25 && mediaTime % 1 < 0.8);
  expect(markers.length).toBeGreaterThanOrEqual(9);
  expect(new Set(markers.map(({ mediaTime }) => Math.floor(mediaTime))).size).toBeGreaterThanOrEqual(2);
  for (const { mediaTime, hz, rms, peak, maxStep } of markers) {
    expect(rms).toBeGreaterThan(0.005);
    expect(peak).toBeLessThan(0.9);
    // For a pure sine the maximum adjacent sample difference is bounded by
    // 2πf/sampleRate times its peak. Allow resampling and EQ transients.
    expect(maxStep).toBeLessThan(peak * (2 * Math.PI * hz / 44100 + 0.08));
    expect(Math.abs(hz - (firstHz + Math.floor(mediaTime) * 80))).toBeLessThan(22);
  }
}
test('member queue keeps its native song and cursor across overlapping resume notifications', async ({ page, isMobile }) => {
  test.skip(!isMobile);
  await prepare(page, { quality: 'hires', sound: 'original', eq: false },
    { clockMarkers: true, reportedLevel: 'exhigh', levelInferred: true });
  await page.addInitScript(() => {
    let active = false;
    Reflect.set(window, 'MiningMemberQueue', { version: 1,
      async start(data: { quality: string }) { active = true; Reflect.set(window, 'nativeQuality', data.quality); },
      async take() {
        if (!active) return { id: '' };
        active = false;
        await new Promise<void>(done => Reflect.set(window, 'releaseTake', done));
        return { id: '202', index: 1, position: 3750, playing: false };
      },
      async stop() {},
    });
  });
  await play(page);
  await expectPlaying(page, /track-201\/ordinary-synthetic.wav$/);
  await visibility(page, true);
  expect(await page.evaluate(() => Reflect.get(window, 'nativeQuality'))).toBe('hires');
  await visibility(page, false);
  await page.evaluate(() => {
    window.dispatchEvent(new Event('mining-offline-ready'));
    Reflect.get(window, 'releaseTake')();
  });
  await expect.poll(() => page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('cph.player.v2')!);
    return saved.queue[saved.index].id;
  })).toBe('202');
  await expect(page.locator('footer.player [role="slider"][aria-label="播放进度"]')).toHaveAttribute('aria-valuenow', '3750');
});

test('Harmony keeps playing until the replacement is ready and resumes the same decoder at the native cursor', async ({ page, isMobile }) => {
  test.skip(!isMobile);
  await prepare(page, { quality: 'hires', sound: 'original', eq: false }, { clockMarkers: true });
  await page.addInitScript(() => {
    Reflect.set(window, 'MiningMemberQueue', { version: 1, trackMetadata: true, preparedHandoff: true,
      async start(data: object) { Reflect.set(window, 'deviceRequest', data); },
      async take() {
        return Reflect.get(window, 'deviceRequest') ? { id: '201', index: 0, position: 5500, playing: true } : { id: '' };
      }, async stop() {} });
  });
  await play(page);
  await expectPlaying(page, /track-201\/ordinary-synthetic.wav$/);
  await visibility(page, true);
  expect((await mediaState(page))?.paused).toBe(false);
  const handoff = await page.evaluate(() => {
    const request = Reflect.get(window, 'deviceRequest');
    return { track: request.tracks[0], position: Reflect.get(window, 'miningFinishHandoff')(request.handoff) };
  });
  expect(handoff.track).toMatchObject({ title: '第一段标记', artist: '测试', album: '合成音频' });
  expect(handoff.position).toBeGreaterThan(0);
  expect((await mediaState(page))?.paused).toBe(true);
  await visibility(page, false);
  await expect.poll(async () => { const state = await mediaState(page); return state && !state.paused && state.time >= 5.5; }).toBe(true);
});

async function serveTrustedCandidate(page: Page, baseURL: string | undefined) {
  // Run the local candidate under the trusted document origin, with every API fixture intercepted.
  await page.context().route('https://echo.miningqwq.cn/**', async route => {
    const url = new URL(route.request().url());
    await route.fulfill({ response: await route.fetch({ url: new URL(url.pathname + url.search, baseURL).href }) });
  });
}

test('released Harmony online bridge reveals Mining and restores its preference after the handshake', async ({ page, baseURL, isMobile }) => {
  test.skip(lab || !isMobile);
  await prepare(page, { quality: 'hires', sound: 'mining', eq: false }, { webAudio: true, seconds: 30 });
  await serveTrustedCandidate(page, baseURL);
  await page.addInitScript(() => {
    Reflect.set(window, 'miningArkPcm', true);
    Reflect.set(window, 'recordStoreMedia', { ownsNativeAudio: () => false });
  });
  await page.goto('https://echo.miningqwq.cn/#/settings');
  const mining = page.getByRole('radio', { name: /Mining 声场/ });
  await expect(page.getByRole('radio', { name: /^Hi-Res/ })).toBeVisible();
  await expect(mining).toHaveCount(0);
  await page.evaluate(() => {
    Reflect.set(window, 'MiningMemberQueue', { version: 1, wetCache: true,
      async start(data: { mining?: boolean }) { Reflect.set(window, 'requestedMiningQueue', data.mining === true); },
      async take() { return { id: '' }; }, async stop() {} });
    window.dispatchEvent(new Event('mining-offline-ready'));
  });
  await expect(mining).toBeVisible();
  await expect(mining).toHaveAttribute('aria-checked', 'true');
  await page.getByRole('radio', { name: /^Hi-Res/ }).click();
  await expect(mining).toHaveAttribute('aria-checked', 'false');
  await mining.click();
  await expect(mining).toHaveAttribute('aria-checked', 'true');
  await page.evaluate(() => { location.hash = '/playlist/p1'; });
  await page.getByRole('button', { name: '放上唱机' }).first().click();
  await expect.poll(async () => {
    const { activeBound, wetMix, rms } = await graphEvidence(page);
    return activeBound && wetMix === 1 && rms > .001;
  }, { timeout: 15000 }).toBe(true);
  await visibility(page, true);
  expect(await page.evaluate(() => Reflect.get(window, 'requestedMiningQueue'))).toBe(true);
  expect((await mediaState(page))?.paused).toBe(true);
});

for (const shell of ['Harmony', 'Android'] as const) {
  test(
    shell + ' Home at 1:56 keeps all 754 songs, the actual output badge and the decoder cursor',
    async ({ page, baseURL, isMobile }) => {
      test.skip(!isMobile);
      test.setTimeout(60000);
      await prepare(
        page,
        { quality: 'hires', sound: 'mining', eq: true },
        { webAudio: true, queueLength: 754, seconds: 130 },
      );
      await serveTrustedCandidate(page, baseURL);
      // Keep the public cue times around 1:56 in 水星记, with synthetic text and PCM.
      const lyricLines = [
        ...Array.from({ length: 28 }, (_, i) => ({ timeMs: 3200 * i, text: '前段 ' + i })),
        { timeMs: 115880, text: '甲乙丙', words: [
          { text: '甲', startMs: 115880, endMs: 116570 },
          { text: '乙', startMs: 116570, endMs: 117150 },
          { text: '丙', startMs: 117150, endMs: 118520 },
        ] },
        { timeMs: 119800, text: '归来', words: [
          { text: '归', startMs: 119800, endMs: 125000 }, { text: '来', startMs: 125000, endMs: 128000 },
        ] },
        { timeMs: 129000, text: '尾声' },
      ];
      await page.route('**/api/music/track/201/lyric', route => route.fulfill({
        json: { code: 0, data: { trackId: '201', lines: lyricLines } },
      }));
      if (shell === 'Android') {
        // Exercise the shipped shell bridge, including its capability handshake and route notifications.
        await page.addInitScript({
          content:
            `
      window.MiningAndroid = { postMessage(text) {
        const message = JSON.parse(text);
        let data;
        if (message.type === 'native-playback-capabilities') {
          data = {version:1, nativePlayback:true, eq:true, mining:true, backgroundQueue:true};
        } else if (message.action === 'member-start') {
          window.deviceRequest = message;
        } else if (message.action === 'member-take') {
          data = window.deviceRequest ? {id:'201',index:0,route:'dry',position:120113,playing:true} : {id:''};
        }
        if (message.ack) queueMicrotask(() => this.onmessage({data:JSON.stringify({
          ack:message.ack, ok: !message.type.startsWith('offline-'), data
        })}));
      }};
    ` + (await readFile('desktop/android/app/src/main/assets/android-shell.js', 'utf8')),
        });
      } else
        await page.addInitScript(() => {
          Reflect.set(window, 'miningArkPcm', true);
          Reflect.set(window, 'recordStoreMedia', { ownsNativeAudio: () => false });
          Reflect.set(window, 'MiningMemberQueue', {
            version: 1,
            maxTracks: 2048,
            preparedHandoff: true,
            soundOptions: true,
            wetCache: true,
            async start(request: object) {
              Reflect.set(window, 'deviceRequest', request);
            },
            async take() {
              return Reflect.get(window, 'deviceRequest')
                ? { id: '201', index: 0, route: 'dry', position: 120113, playing: true }
                : { id: '' };
            },
            async stop() {},
          });
        });
      await page.goto('https://echo.miningqwq.cn/#/playlist/p1');
      await page.getByRole('button', { name: '放上唱机' }).first().click();
      await controls(page, true);
      const chip = quality(page, true);
      await expect(chip).toHaveAttribute('aria-label', /Mining/, { timeout: 15000 });
      await page.evaluate(() => Reflect.get(window, 'systemActions').get('seekto')({ seekTime: 116 }));
      await expect.poll(async () => (await mediaState(page))?.time).toBeGreaterThanOrEqual(116);
      const currentLine = page.locator('.nowplaying .lyric-line.active');
      await expect(currentLine).toHaveText('甲乙丙');
      await visibility(page, true);
      const request = await page.evaluate(() => Reflect.get(window, 'deviceRequest'));
      expect(request).toMatchObject({ index: 0, mining: true, eq: true });
      expect(request.tracks.map((t: { id: string }) => t.id)).toEqual(
        Array.from({ length: 754 }, (_, i) => String(201 + i)),
      );
      expect(request.position).toBeGreaterThanOrEqual(116000);
      await page.evaluate(
        ({ id, shell }) => {
          if (shell === 'Harmony') {
            Reflect.get(window, 'miningFinishHandoff')(id);
            Reflect.get(window, 'miningNativeOutput')(id, 'dry', 'hires');
          } else {
            Reflect.get(window, 'MiningAndroid').onmessage({
              data: JSON.stringify({ type: 'native-output', request: id, route: 'dry', level: 'hires' }),
            });
          }
        },
        { id: request.handoff, shell },
      );
      await expect(chip).toHaveAttribute('aria-label', '音质：Hi-Res');
      await page.evaluate((id) => Reflect.get(window, 'miningNativeOutput')(id, 'eq', 'lossless'), request.handoff);
      await expect(chip).toHaveAttribute('aria-label', '音质：无损，智能均衡');
      await page.evaluate((id) => Reflect.get(window, 'miningNativeOutput')(id, 'dry', ''), request.handoff);
      await expect(chip).toHaveAttribute('aria-label', '音质：源档未确认');
      await visibility(page, false);
      await expect.poll(async () => (await mediaState(page))?.time).toBeGreaterThanOrEqual(120.113);
      await expect(chip).toHaveAttribute('aria-label', /Mining/);
      await expect(currentLine).toHaveText('归来');
      await expect(currentLine.locator(':scope > span').first()).toBeInViewport();
      await expect.poll(() => currentLine.locator(':scope > span').first().evaluate(el =>
        parseFloat((el as HTMLElement).style.getPropertyValue('--p')))).toBeGreaterThan(1);
      if (shell === 'Android') {
        expect(request.cardLyrics?.trackId).toBe('201');
        expect(request.cardLyrics.lines).toEqual(lyricLines.map(({ timeMs, text }) => ({ timeMs, text })));
      }
      expect((await graphEvidence(page)).activeBound).toBe(true);
    },
  );
}

test('Harmony legacy fallback seeks the prepared replacement and restores Mining on return', async ({
  page,
  baseURL,
  isMobile,
}) => {
  test.skip(!isMobile);
  test.setTimeout(60000);
  await prepare(
    page,
    { quality: 'hires', sound: 'mining', eq: true },
    { webAudio: true, queueLength: 754, seconds: 130 },
  );
  await serveTrustedCandidate(page, baseURL);
  await page.addInitScript(() => {
    const time = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime')!;
    Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', {
      ...time,
      set(value: number) {
        // A fresh ArkWeb decoder drops writes made before metadata arrives.
        if (this.readyState >= 1) time.set!.call(this, value);
      },
    });
    Reflect.set(window, 'miningArkPcm', true);
    Reflect.set(window, 'recordStoreMedia', { ownsNativeAudio: () => false });
    Reflect.set(window, 'MiningMemberQueue', {
      version: 1,
      wetCache: true,
      async start() {
        throw Error('legacy queue');
      },
      async take() {
        return { id: '' };
      },
      async stop() {},
    });
  });
  await page.goto('https://echo.miningqwq.cn/#/playlist/p1');
  await page.getByRole('button', { name: '放上唱机' }).first().click();
  await controls(page, true);
  const chip = quality(page, true);
  await expect(chip).toHaveAttribute('aria-label', /Mining/, { timeout: 15000 });
  await page.evaluate(() => Reflect.get(window, 'systemActions').get('seekto')({ seekTime: 116 }));
  await expect.poll(async () => (await mediaState(page))?.time).toBeGreaterThanOrEqual(116);
  await visibility(page, true);
  await expect(chip).toHaveAttribute('aria-label', /Hi-Res/);
  await expect
    .poll(async () => {
      const state = await mediaState(page);
      return !!state && !state.paused && state.time >= 116 && !(await graphEvidence(page)).activeBound;
    })
    .toBe(true);
  await visibility(page, false);
  await expect(chip).toHaveAttribute('aria-label', /Mining/, { timeout: 15000 });
  expect((await mediaState(page))?.time).toBeGreaterThanOrEqual(116);
});
