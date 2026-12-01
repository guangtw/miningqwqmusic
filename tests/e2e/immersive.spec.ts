// 沉浸舞台：正在播放页的默认样子（components/Immersive.tsx + lib/stage.ts + lib/beats.ts）
import { expect, test, type Page } from '@playwright/test';

const cover = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><rect width="200" height="200" fill="#1d3f73"/><rect y="120" width="200" height="80" fill="#e9a23b"/></svg>');
const tracks = [101, 102].map((id, i) => ({ id: String(id), name: ['夜间列车', '晨光唱片'][i], artists: [{ id: 'a1', name: '测试艺人' }], album: { id: 'b1', name: '城市夜曲', coverUrl: cover }, durationMs: 30000, coverUrl: cover }));
const playlist = { id: 'p1', name: '本期精选', coverUrl: cover, description: '精选', tracks };
const lines = ['夜车穿过沉睡的城', '窗外的灯一盏一盏地后退', '我把耳机调到最大声', '好像这样就能听见你'].map((text, i) => ({ timeMs: 300 + i * 2500, text }));

/** 30 秒 120 BPM 的底鼓 */
function wav() {
  const rate = 8000;
  const n = rate * 30;
  const out = Buffer.alloc(44 + n * 2);
  out.write('RIFF'); out.writeUInt32LE(36 + n * 2, 4); out.write('WAVEfmt ', 8);
  out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22);
  out.writeUInt32LE(rate, 24); out.writeUInt32LE(rate * 2, 28); out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34); out.write('data', 36); out.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const tb = (i / rate) % 0.5;
    const v = Math.sin(2 * Math.PI * (45 + 70 * Math.exp(-tb * 30)) * tb) * Math.exp(-tb * 9) * 0.8;
    out.writeInt16LE(Math.round(v * 30000), 44 + i * 2);
  }
  return out;
}

type Beats = Record<string, unknown> | null;
async function backend(page: Page, { cors = true, beats = null as Beats } = {}) {
  const body = wav();
  await page.route('**/test-audio.wav', (route) => {
    // 节拍分析那一份是 fetch（CORS）；cors=false 时模拟 CDN 不给跨域
    if (!cors && route.request().resourceType() === 'fetch') return route.abort();
    const range = route.request().headers().range?.match(/^bytes=(\d+)-(\d*)$/);
    const start = range ? Number(range[1]) : 0;
    const end = range?.[2] ? Number(range[2]) : body.length - 1;
    return route.fulfill({ status: range ? 206 : 200, contentType: 'audio/wav',
      headers: { 'Accept-Ranges': 'bytes', 'Access-Control-Allow-Origin': '*', ...(range ? { 'Content-Range': `bytes ${start}-${end}/${body.length}` } : {}) },
      body: body.subarray(start, end + 1) });
  });
  await page.route('**/api/**', (route) => {
    const p = new URL(route.request().url()).pathname;
    const ok = (data: unknown) => route.fulfill({ json: { code: 0, data, message: 'ok', traceId: 'e2e' } });
    if (p.endsWith('/auth/refresh')) return route.fulfill({ status: 401, json: { code: 5203, message: '会话已过期', traceId: 'e2e', retryable: false } });
    if (p.endsWith('/discover/home')) return ok({ blocks: [], searchAssist: { defaultKeyword: '夜', hotKeywords: [], suggestions: [] } });
    if (p.endsWith('/search-assist')) return ok({ defaultKeyword: '夜', hotKeywords: [], suggestions: [] });
    if (p.includes('/playlist/')) return ok(playlist);
    if (p.endsWith('/quality-options')) return ok({ trackId: p.split('/')[4], availableLevels: ['standard', 'exhigh'], fallbackMap: {} });
    if (p.endsWith('/play-url')) return ok({ trackId: p.split('/')[4], url: '/test-audio.wav', preview: false, ttlSeconds: 600, access: 'free' });
    if (p.endsWith('/lyric')) return ok({ trackId: p.split('/')[4], lines });
    // 节拍表接口（docs/beat-map-contract.md）：默认像还没部署那样回 Next 的 HTML 404
    if (p.endsWith('/beats')) return beats ? ok({ trackId: p.split('/')[4], ...beats }) : route.fulfill({ status: 404, contentType: 'text/html', body: '<!doctype html><h1>404</h1>' });
    if (p.endsWith('/insight')) return ok({ trackId: p.split('/')[4], creators: [], alternatives: [] });
    if (p.includes('/track/')) return ok(tracks[0]);
    if (p.includes('/scene/')) return ok({ tags: [], resources: [] });
    return route.fulfill({ status: 404, json: { code: 404, message: '未匹配的测试接口', traceId: 'e2e' } });
  });
}

async function openStage(page: Page) {
  await page.goto('/#/playlist/p1');
  await page.getByRole('button', { name: '放上唱机' }).first().click();
  await page.getByRole('button', { name: '打开正在播放' }).first().click();
  const stage = page.locator('.nowplaying.open .immersive');
  await expect(stage).toBeVisible();
  return stage;
}

/** 叫出控件：桌面动一下鼠标，触屏点一下空白处 */
async function wake(page: Page, touch: boolean) {
  if (touch) {
    if (!(await page.locator('.immersive.ui').count())) await page.locator('.im-hit').tap();
  } else await page.mouse.move(300 + Math.random() * 400, 400);
  await expect(page.locator('.immersive.ui')).toHaveCount(1);
}

test('the now-playing page opens as the immersive stage, with lyrics, beat-driven motion and its own controls', async ({ page }, info) => {
  const touch = info.project.name === 'chromium-mobile';
  await backend(page);
  const stage = await openStage(page);
  await expect(page.locator('html')).toHaveAttribute('data-immersive', '');
  // 普通唱机页的内容不挂；播放台和底栏让开
  await expect(page.locator('.nowplaying .np-body')).toHaveCount(0);
  await expect(page.locator('.player')).toHaveCSS('pointer-events', 'none');
  // 画布在，或者 WebGL 不可用时退回到虚化封面
  await expect(stage.locator('canvas.im-gl')).toHaveCount(1);
  if (await stage.evaluate((el) => el.classList.contains('no-gl'))) await expect(stage.locator('.im-fallback')).toHaveCount(1);
  // 歌词跟着唱：当前句逐字点亮，下一句在下面
  await expect(stage.locator('.im-l.cur .im-text')).toHaveText(/夜车穿过沉睡的城|窗外的灯一盏一盏地后退/, { timeout: 8000 });
  await expect(stage.locator('.im-l.future').first()).toBeVisible();
  await expect.poll(() => stage.locator('.im-l.cur').evaluate((el) => parseFloat(el.style.getPropertyValue('--p')) || 0)).toBeGreaterThan(0);
  // 逐字：唱到的字 --l 是 1，没唱到的是 0
  await expect.poll(() => stage.locator('.im-l.cur .c').first().evaluate((el) => parseFloat(el.style.getPropertyValue('--l')) || 0)).toBeGreaterThan(0.9);
  // 换句：整列往上滑，上一句留在上面变淡
  await expect(stage.locator('.im-l.past').first()).toHaveText(/夜车穿过沉睡的城/, { timeout: 6000 });
  // 能跨域取到整曲：按底鼓起伏
  await expect(page.locator('html')).toHaveAttribute('data-beat', 'kick', { timeout: 10000 });

  // 控件闲置后隐去，再唤醒；触屏上点空白处能叫出来（以前按下时先唤醒、抬手又藏回去）
  await expect(page.locator('.immersive.ui')).toHaveCount(0, { timeout: 6000 });
  await wake(page, touch);
  await stage.getByRole('button', { name: '暂停' }).click();
  await expect(stage.getByRole('button', { name: '播放', exact: true })).toBeVisible();
  // 暂停时控件常驻
  await page.waitForTimeout(3500);
  await expect(page.locator('.immersive.ui')).toHaveCount(1);
});

test('the stage stays dark under the light theme, and the lyrics form a depth stack around the current line', async ({ page }) => {
  await backend(page);
  await page.addInitScript(() => {
    const s = JSON.parse(localStorage.getItem('cph.settings.v2') || '{}');
    localStorage.setItem('cph.settings.v2', JSON.stringify({ ...s, theme: 'paper' }));
  });
  const stage = await openStage(page);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'paper');
  // 浅色主题下打开也是暗场：舞台底色是深的，没有浅色版
  const bg = await page.locator('.nowplaying.np-immersive').evaluate((el) => getComputedStyle(el).backgroundColor);
  const [r, g, b] = bg.match(/\d+/g)!.map(Number);
  expect(r + g + b).toBeLessThan(60);
  await expect(stage).not.toHaveClass(/\blight\b/);
  // 歌词是一叠有深度的句子：当前句在最前，别的句子往后退（translateZ < 0）、更淡
  await expect(stage.locator('.im-l.future').first()).toBeVisible({ timeout: 8000 });
  const depth = (sel: string) =>
    stage.locator(sel).first().evaluate((el) => {
      const m = (el as HTMLElement).style.transform.match(/translate3d\([^,]+,[^,]+,\s*(-?[\d.]+)px\)/);
      return { z: m ? Number(m[1]) : NaN, a: Number(getComputedStyle(el.querySelector('.im-bob')!).getPropertyValue('--a')) };
    });
  await expect.poll(async () => (await depth('.im-l.future')).z).toBeLessThan(-50);
  // 当前句和下一句在同一次读取里比（分两次读，中间正好换句的话会读串）
  const pair = () =>
    stage.evaluate((root) => {
      const read = (el: Element | null) => {
        if (!el) return { z: NaN, a: NaN };
        const m = (el as HTMLElement).style.transform.match(/translate3d\([^,]+,[^,]+,\s*(-?[\d.]+)px\)/);
        return { z: m ? Number(m[1]) : NaN, a: Number(getComputedStyle(el.querySelector('.im-bob')!).getPropertyValue('--a')) };
      };
      const cur = read(root.querySelector('.im-l.cur'));
      const next = read(root.querySelector('.im-l.future'));
      return cur.z === 0 && next.z < -50 && next.a < cur.a;
    });
  await expect.poll(pair).toBe(true);
});

test('without CORS on the audio CDN, lyric changes drive the stage instead', async ({ page }) => {
  await backend(page, { cors: false });
  await openStage(page);
  await expect(page.locator('html')).toHaveAttribute('data-beat', 'lyric', { timeout: 10000 });
});

test('switching to the classic record player is remembered, and the stage is one tap away', async ({ page }, info) => {
  const touch = info.project.name === 'chromium-mobile';
  await backend(page);
  const stage = await openStage(page);
  await wake(page, touch);
  await stage.locator('.im-mode').click();
  await expect(page.locator('.nowplaying .np-head')).toBeVisible();
  await expect(page.locator('.immersive')).toHaveCount(0);
  await expect(page.locator('html')).not.toHaveAttribute('data-immersive', '');
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('cph.settings.v2')!).npMode)).toBe('classic');

  await page.reload();
  await page.getByRole('button', { name: '放上唱机' }).first().click();
  await page.getByRole('button', { name: '打开正在播放' }).first().click();
  await expect(page.locator('.nowplaying.open .np-head')).toBeVisible();
  await page.locator('.np-to-stage').click();
  await expect(page.locator('.nowplaying.open .immersive')).toBeVisible();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('cph.settings.v2')!).npMode)).toBe('immersive');
});

test('the beat map comes from the backend when it has one, without fetching the audio again', async ({ page }) => {
  const t = Array.from({ length: 60 }, (_, i) => i * 500);
  await backend(page, { beats: { status: 'ready', version: 1, durationMs: 30000, bpm: 120, beats: { t, s: t.map((_, i) => (i % 4 ? 0.5 : 1)), down: t.map((_, i) => (i % 4 ? 0 : 1)) } } });
  const refetch: string[] = [];
  page.on('request', (r) => {
    if (r.url().includes('test-audio.wav') && r.resourceType() === 'fetch') refetch.push(r.url());
  });
  await openStage(page);
  await expect(page.locator('html')).toHaveAttribute('data-beat', 'kick', { timeout: 10000 });
  await page.waitForTimeout(500);
  expect(refetch).toEqual([]);
});

test('fullscreen leaves only the stage: F or double-click toggles it, Esc leaves', async ({ page }, info) => {
  test.skip(info.project.name === 'chromium-mobile', '触屏走双击，下一例');
  await backend(page);
  const stage = await openStage(page);
  await page.mouse.move(700, 400);
  await expect(stage.getByRole('button', { name: '全屏' })).toBeVisible();
  await page.keyboard.press('f');
  await expect(stage).toHaveClass(/\bbare\b/);
  await expect(page.locator('html')).toHaveAttribute('data-stage-bare', '');
  // 不留任何控件：顶栏、底栏都看不见、点不到
  await expect(stage.locator('.im-bottom')).toBeHidden();
  await expect(stage.locator('.im-top')).toBeHidden();
  await page.mouse.move(800, 300);
  await expect(stage.locator('.im-bottom')).toBeHidden();
  // 鼠标不动一会儿光标也藏起来
  await expect(stage).toHaveClass(/cursor-off/, { timeout: 4000 });
  await page.keyboard.press('Escape');
  await expect(stage).not.toHaveClass(/\bbare\b/);
  // Esc 只退全屏，正在播放页还开着
  await expect(page.locator('.nowplaying.open .immersive')).toBeVisible();
  await expect(stage.locator('.im-bottom')).toBeVisible();
  // 双击空白处也能进出
  await stage.locator('.im-hit').dblclick({ position: { x: 1100, y: 160 } });
  await expect(stage).toHaveClass(/\bbare\b/);
  await stage.locator('.im-hit').dblclick({ position: { x: 1100, y: 160 } });
  await expect(stage).not.toHaveClass(/\bbare\b/);
});

test('double-tap toggles fullscreen on touch screens', async ({ page }, info) => {
  test.skip(info.project.name !== 'chromium-mobile', '只在触屏上');
  await backend(page);
  const stage = await openStage(page);
  // 左下角空白处（不在唱片、歌词、控件上）
  const tap = () => page.touchscreen.tap(30, 600);
  // 双击：两下得在 320ms 内。这台机器软件渲染 + 并行跑测试时 CDP 两次点按之间可能超过这个间隔，所以在页面里一口气发两组触摸指针事件
  const doubleTap = () =>
    stage.locator('.im-hit').evaluate((el) => {
      for (let i = 0; i < 2; i++)
        for (const type of ['pointerdown', 'pointerup'])
          el.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: 'touch', isPrimary: true, clientX: 30, clientY: 600, button: 0 }));
    });
  await doubleTap();
  await expect(stage).toHaveClass(/\bbare\b/);
  await expect(stage.locator('.im-bottom')).toBeHidden();
  // 单点不再叫出控件
  await page.waitForTimeout(500);
  await tap();
  await page.waitForTimeout(500);
  await expect(stage.locator('.im-bottom')).toBeHidden();
  await doubleTap();
  await expect(stage).not.toHaveClass(/\bbare\b/);
});

test('the record can be grabbed and tilted, and springs back when let go', async ({ page }, info) => {
  test.skip(info.project.name === 'chromium-mobile', '桌面指针');
  await backend(page);
  const stage = await openStage(page);
  test.skip(await stage.evaluate((el) => el.classList.contains('no-gl')), '没有 WebGL');
  await page.waitForTimeout(2500);
  // 漂浮歌词层和唱片共用舞台的倾角，正式构建里也能从 DOM 观察到回弹。
  const yawDegrees = () => stage.locator('.im-float').evaluate((el) => {
    const angle = (el as HTMLElement).style.transform.match(/rotateY\(([-\d.]+)deg\)/);
    return Math.abs(Number(angle?.[1]));
  });
  // 唱片在左边三分之一处
  await page.mouse.move(440, 380);
  await expect(stage).toHaveAttribute('data-over', 'disc');
  await page.mouse.down();
  await page.mouse.move(640, 380, { steps: 10 });
  await expect(stage).toHaveAttribute('data-over', 'drag');
  await expect.poll(yawDegrees).toBeGreaterThan(1.4);
  await page.mouse.up();
  await expect.poll(yawDegrees, { timeout: 4000 }).toBeLessThan(0.8);
});

test('switching tracks morphs the same record in place (only ever one record on screen); the title comes from the side of the next track', async ({ page }, info) => {
  const touch = info.project.name === 'chromium-mobile';
  await backend(page);
  const stage = await openStage(page);
  await page.waitForTimeout(1500);
  await expect(stage).toHaveAttribute('data-dir', '1');
  // Arm before waking the controls: start the frame window on the actual Next press.
  await stage.evaluate((el) => {
    const stage = el as HTMLElement & { morphWatch?: Promise<{ min: number; max: number; morphed: boolean }> };
    const canvas = stage.querySelector<HTMLCanvasElement>('canvas.im-gl')!;
    stage.morphWatch = new Promise((done) => {
      const arm = (event: PointerEvent) => {
        if (!(event.target as Element).closest('.im-skip:last-child')) return;
        stage.removeEventListener('pointerdown', arm, true);
        const result = { min: 9, max: 0, morphed: false };
        const t0 = performance.now();
        const tick = () => {
          const n = Number(canvas.dataset.discs ?? 0);
          result.min = Math.min(result.min, n);
          result.max = Math.max(result.max, n);
          result.morphed ||= canvas.dataset.morph === 'on';
          if (performance.now() - t0 < 1400) requestAnimationFrame(tick);
          else done(result);
        };
        requestAnimationFrame(tick);
      };
      stage.addEventListener('pointerdown', arm, true);
    });
  });

  // The mobile controls really go away after idle. Refresh their visible window
  // just before touching the button instead of assuming a prior wake is recent.
  const touchTransport = async (which: 'next' | 'prev') => {
    const transport = stage.locator('.im-transport');
    const control = transport.locator(which === 'next' ? '.im-skip:last-child' : '.im-skip:first-child');
    const wakeArea = stage.locator('.im-hit');
    const actualTap = async (target: typeof control, xRatio = .5, yRatio = .5) => {
      const box = await target.boundingBox();
      if (!box) throw Error('Missing stage control bounds');
      await page.touchscreen.tap(box.x + box.width * xRatio, box.y + box.height * yRatio);
    };
    if (await stage.evaluate(el => el.classList.contains('ui'))) {
      await actualTap(wakeArea, .035, .22);
      await expect(stage).not.toHaveClass(/\bui\b/);
    }
    await actualTap(wakeArea, .035, .38);
    await expect(stage).toHaveClass(/\bui\b/);
    if (which === 'prev') {
      // Prev has a separate restart-current-track branch after four seconds.
      // Seek near the start through the actual slider so CPU load is irrelevant.
      await actualTap(stage.getByRole('slider'), .015);
    }
    await actualTap(control);
  };

  if (touch) await touchTransport('next');
  else {
    await wake(page, false);
    await stage.locator('.im-transport .im-skip:last-child').click();
  }
  await expect(stage.locator('.im-meta .im-name')).toHaveText('晨光唱片');
  await expect(stage).toHaveAttribute('data-dir', '1');
  if (!(await stage.evaluate((el) => el.classList.contains('no-gl')))) {
    const result = await stage.evaluate((el) => (el as HTMLElement & { morphWatch?: Promise<unknown> }).morphWatch);
    expect(result).toEqual({ min: 1, max: 1, morphed: true });
  }
  if (touch) await touchTransport('prev');
  else {
    await wake(page, false);
    await stage.getByRole('slider').press('ArrowLeft');
    await stage.locator('.im-transport .im-skip:first-child').click();
  }
  await expect(stage.locator('.im-meta .im-name')).toHaveText('夜间列车');
  await expect(stage).toHaveAttribute('data-dir', '-1');
});

