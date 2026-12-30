import { devices, expect, test, type Page, type Route } from '@playwright/test';
import fs from 'node:fs/promises';
import path from 'node:path';

const cover = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400"><rect width="400" height="400" fill="#c34c2b"/><circle cx="200" cy="200" r="130" fill="#efc779"/><circle cx="200" cy="200" r="55" fill="#222"/></svg>');
const tracks = [101, 102].map((id, i) => ({ id: String(id), name: ['晨光唱片', '夜间列车'][i], artists: [{ id: 'a1', name: '测试艺人' }], album: { id: 'b1', name: '测试专辑', coverUrl: cover }, durationMs: 30000, coverUrl: cover }));
const playlist = { id: 'p1', name: '本期精选', coverUrl: cover, description: '来自后端的精选歌单', tracks };
const assist = { defaultKeyword: '晨光', hotKeywords: ['晨光', '夜间'], suggestions: ['晨光唱片'] };
const discover = { blocks: [
  { id: 'discover-personalized', title: '为你挑选', items: [
    { id: 'p1', targetId: 'p1', title: playlist.name, subtitle: '放一张唱片，听一段时光', type: 'playlist', coverUrl: cover },
    { id: 'p2', targetId: 'p2', title: '午后漫游', type: 'playlist', coverUrl: cover },
  ] },
  { id: 'discover-toplist', title: '本周榜单', items: [{ id: 't1', targetId: 't1', title: '飙升榜', type: 'toplist', coverUrl: cover }] },
], searchAssist: assist };
const user = { id: 'u1', email: 'listener@example.com', nickname: '唱片听众' };
const friend = { id: 'u2', email: 'friend@example.com', nickname: '同桌' };
const listenRoom = { id: 'room1', inviteCode: 'ABC123', hostUserId: 'u1', status: 'open', version: 1, playbackState: { queue: tracks, currentIndex: 0, currentTimeMs: 0, isPlaying: false, mode: 'sequence', updatedAt: new Date().toISOString() }, members: [{ user, role: 'host', joinedAt: '', lastSeenAt: '', online: true }, { user: friend, role: 'member', joinedAt: '', lastSeenAt: '', online: true }], lastActor: user, expiresAt: '', createdAt: '', updatedAt: '' };

const artifact = (platform: string, variant: string, fileName: string, size: number, sha256: string) => ({ variant, fileName, size, sha256, contentType: 'application/octet-stream', url: `/downloads/clients/${fileName}`, downloadUrl: `/api/downloads/${platform}?variant=${variant}` });
const clientDownloads = { schemaVersion: 1, platforms: [
  { platform: 'windows', name: 'Windows', version: '1.2.0', architecture: 'x64', releaseTag: 'windows-v1.2.0', publishedAt: '2026-11-01T13:30:25Z', downloadUrl: '/api/downloads/windows',
    artifacts: [artifact('windows', 'installer', 'MiningQwQMusic-Windows-1.2.0-x64-Setup.exe', 88154103, 'a'.repeat(56) + '87dbd92b')] },
  { platform: 'android', name: 'Android', version: '1.0.9', architecture: 'universal', releaseTag: 'android-v1.0.9', publishedAt: '2026-11-02T03:58:19Z', downloadUrl: '/api/downloads/android',
    artifacts: [artifact('android', 'apk', 'MiningQwQMusic-android-v1.0.9.apk', 1028139, 'b'.repeat(64))] },
] };

/** 打开正在播放页：点播放台上那张小唱片。手机底栏平时把播放台缩成一颗圆，只剩它；宽屏和展开时也都在 */
const openNowPlaying = (page: Page) => page.locator('.player').getByRole('button', { name: '打开正在播放' }).click();

/** 点主导航。手机底栏换到播放台那边时，页面胶囊缩成了左边一颗圆，先点它展开 */
async function goNav(page: Page, name: string) {
  const folded = page.locator('html[data-dock="min"]');
  if (await folded.count()) {
    // 收起时左边那颗圆钮就是当前页那一项；胶囊的盒子是整行宽，点盒子中间会点到播放台上
    await page.locator('.dock-pill a.cur').click();
    await expect(folded).toHaveCount(0);
  }
  await page.getByRole('link', { name, exact: true }).click();
}

function wav(seconds = 30, frequency = 0) {
  const length = 8000 * seconds * 2;
  const out = Buffer.alloc(44 + length);
  out.write('RIFF'); out.writeUInt32LE(length + 36, 4); out.write('WAVEfmt ', 8);
  out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22);
  out.writeUInt32LE(8000, 24); out.writeUInt32LE(16000, 28); out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34); out.write('data', 36); out.writeUInt32LE(length, 40);
  if (frequency) {
    for (let sample = 0; sample < length / 2; sample++) {
      out.writeInt16LE(Math.round(8000 * Math.sin(sample * 2 * Math.PI * frequency / 8000)), 44 + sample * 2);
    }
  }
  return out;
}

async function backend(page: Page, options: { disabled?: boolean; failedHome?: boolean; actualQuality?: string; unblocked?: boolean; qualityUpgrade?: boolean; losslessFallback?: boolean } = {}) {
  const calls: { path: string; method: string; authorization?: string; body: unknown }[] = [];
  let signedIn = false;
  let failHome = options.failedHome;
  let favorites: Record<string, typeof tracks[number]> = {};
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/test-audio.wav', (route) => {
    const body = wav();
    const range = route.request().headers().range?.match(/^bytes=(\d+)-(\d*)$/);
    const start = range ? Number(range[1]) : 0;
    const end = range?.[2] ? Number(range[2]) : body.length - 1;
    return route.fulfill({ status: range ? 206 : 200, contentType: 'audio/wav',
      headers: { 'Accept-Ranges': 'bytes', ...(range ? { 'Content-Range': `bytes ${start}-${end}/${body.length}` } : {}) },
      body: body.subarray(start, end + 1),
    });
  });
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const p = url.pathname;
    if (!p.startsWith('/api/')) return route.continue();
    calls.push({ path: p + url.search, method: request.method(), authorization: request.headers().authorization, body: request.postDataJSON() });
    const ok = (data: unknown) => route.fulfill({ json: { code: 0, data, message: 'ok', traceId: 'e2e' } });
    if (p.endsWith('/auth/refresh')) {
      if (signedIn) return ok({ accessToken: 'fresh-token', user });
      return route.fulfill({ status: options.disabled ? 503 : 401, json: { code: options.disabled ? 5401 : 5203, message: '会话已过期', traceId: 'e2e', retryable: false } });
    }
    if (p.endsWith('/auth/login') || p.endsWith('/auth/register')) { signedIn = true; return ok({ accessToken: 'login-token', user }); }
    if (p.endsWith('/auth/me')) return ok({ user });
    if (p.endsWith('/auth/logout')) { signedIn = false; return ok({}); }
    if (p === '/api/account/presence') return ok({ ok: true });
    if (p.endsWith('/library/snapshot')) return ok({ revision: 1, favorites, recent: [], importedPlaylists: {}, updatedAt: new Date().toISOString() });
    if (p.endsWith('/library/favorites')) {
      const track = request.postDataJSON().track;
      favorites[track.id] = track;
      return ok({ revision: 2 });
    }
    if (p.includes('/library/favorites/')) { delete favorites[p.split('/').pop()!]; return ok({ revision: 3 }); }
    if (p.endsWith('/library/recent')) return ok({ revision: 4 });
    if (p.endsWith('/discover/home')) {
      if (failHome) return route.fulfill({ status: 503, json: { code: 2003, message: '上游繁忙', retryable: true, traceId: 'e2e' } });
      return ok(discover);
    }
    if (p.endsWith('/search-assist')) return ok(assist);
    if (p === '/api/downloads') return ok(clientDownloads);
    const update = clientDownloads.platforms.find(release => p === release.downloadUrl + '/latest');
    if (update) return ok(update);
    if (p.endsWith('/search/artists')) return ok({ items: [{ id: 'a1', name: '测试艺人', coverUrl: cover }], page: 1, pageSize: 30, total: 1 });
    if (p.endsWith('/search/playlists')) return ok({ items: [playlist], page: 1, pageSize: 30, total: 1 });
    if (p.endsWith('/search')) return ok({ items: url.searchParams.get('page') === '2' ? [tracks[1]] : tracks, page: Number(url.searchParams.get('page')), pageSize: 30, total: 31 });
    if (p.endsWith('/scene/sport')) {
      // 每个步频一首，奇数档和偶数档各给一首，拼出来是两首
      const id = Number(url.searchParams.get('bpm')) % 4 ? '102' : '101';
      return ok({ tags: [], resources: [{ id, title: '场景歌', trackId: id, coverUrl: cover }] });
    }
    if (p.endsWith('/scene/sati')) {
      const tag = url.searchParams.get('tag') ?? 'sleep';
      return ok({ tags: [{ id: 'sleep', name: '助眠' }, { id: 'rain', name: '雨声' }], resources: [{ id: `r-${tag}`, title: tag === 'rain' ? '窗外的雨' : '向晚', trackId: tag === 'rain' ? '102' : '101', coverUrl: cover, tag }] });
    }
    if (p.endsWith('/account/friends')) return ok([{ user: friend, since: '2026-10-01T00:00:00.000Z' }]);
    if (p.endsWith('/friends/requests')) return ok({ incoming: [], outgoing: [] });
    if (p.endsWith('/listen/invites')) return ok([]);
    if (p.endsWith('/listen/rooms') && request.method() === 'POST') return ok(listenRoom);
    if (p.endsWith(`/listen/rooms/${listenRoom.id}/stream`)) {
      // 房间里的另一个人切到了第二首，停在 0:05
      const event = { version: 2, type: 'playback', actor: friend, createdAt: new Date().toISOString(), payload: { queue: tracks, currentIndex: 1, currentTimeMs: 5000, isPlaying: false, mode: 'sequence', updatedAt: new Date().toISOString() } };
      return route.fulfill({ status: 200, contentType: 'text/event-stream', body: `event: ready\ndata: {}\n\nevent: state\ndata: ${JSON.stringify(event)}\n\n` });
    }
    if (p.endsWith(`/listen/rooms/${listenRoom.id}/invites`)) return ok({ id: 'inv1', status: 'pending' });
    if (p.includes(`/listen/rooms/${listenRoom.id}`)) return ok(listenRoom);
    if (p.endsWith('/insight')) return ok({ trackId: '101', creators: [{ name: '某人', role: '作词' }], wikiSummary: '流行-华语流行', chorusStartMs: 12000, alternatives: [] });
    if (p.endsWith('/toplist')) return ok([{ id: 't1', name: '飙升榜', coverUrl: cover, tracksPreview: tracks }]);
    if (p.includes('/playlist/') || p.includes('/toplist/')) return ok(playlist);
    if (p.includes('/album/')) return ok({ id: 'b1', name: '测试专辑', coverUrl: cover, artists: tracks[0].artists, tracks });
    if (p.includes('/artist/')) return ok({ id: 'a1', name: '测试艺人', coverUrl: cover, topTracks: tracks });
    if (p.endsWith('/quality-options')) return ok({ trackId: p.split('/')[4], availableLevels: options.losslessFallback ? ['standard', 'higher', 'exhigh', 'lossless'] : ['standard', 'higher', 'exhigh'], fallbackMap: options.losslessFallback ? { hires: 'lossless' } : { hires: 'exhigh' } });
    if (p.endsWith('/play-url')) {
      const unblocked = options.qualityUpgrade ? url.searchParams.get('unblockMode') === 'force_on' : options.unblocked;
      const level = options.qualityUpgrade ? unblocked ? url.searchParams.get('level') : 'exhigh' : options.actualQuality;
      return ok({ trackId: p.split('/')[4], url: '/test-audio.wav', preview: false, ttlSeconds: 60, level,
        requestedLevel: url.searchParams.get('level'), resolvedVia: unblocked ? 'unblock' : 'primary', access: 'free' });
    }
    if (p.endsWith('/lyric')) return ok({ trackId: p.split('/')[4], lines: [{ timeMs: 0, text: '第一句歌词' }, { timeMs: 12000, text: '第二句歌词' }] });
    if (p.includes('/track/')) return ok(tracks[0]);
    return route.fulfill({ status: 404, json: { code: 404, message: '未匹配的测试接口', traceId: 'e2e' } });
  });
  return { calls, errors, recoverHome: () => { failHome = false; } };
}

// 下面的用例量的是普通唱机页；沉浸舞台（正在播放页的默认样子）另有用例。
// 单个用例自己写 settings 时也带上 npMode: 'classic'
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    if (!localStorage.getItem('cph.settings.v2')) localStorage.setItem('cph.settings.v2', JSON.stringify({ npMode: 'classic' }));
  });
});

test('search, pagination, collection, playback, lyrics, queue and local favorites', async ({ page }, info) => {
  const state = await backend(page);
  await page.goto('/');
  await expect(page).toHaveTitle('Mining唱片行');
  await expect(page.getByRole('heading', { name: '本期精选' })).toBeVisible();
  await goNav(page, '搜索');
  await page.getByRole('combobox').fill('晨光');
  await page.getByRole('combobox').press('Enter');
  // 默认是综合页：最佳匹配 + 单曲 + 艺人 + 歌单
  await expect(page.locator('.best-name')).toHaveText('晨光唱片');
  await expect(page.locator('.search-songs .track')).toHaveCount(2);
  await expect(page.locator('.s-section .card-title')).toHaveText(['测试艺人', '本期精选']);
  await page.getByRole('tab', { name: '单曲', exact: true }).click();
  await expect(page.locator('.tracks .track')).toHaveCount(2);
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  await expect(page.locator('.tracks .track')).toHaveCount(1);
  expect(state.calls.some((c) => c.path.includes('page=2'))).toBe(true);
  await page.getByRole('button', { name: '上一页', exact: true }).click();
  await expect(page.locator('.tracks .track')).toHaveCount(2);
  await page.locator('.track').first().getByRole('button', { name: '收藏', exact: true }).click();
  await page.locator('.track .t').first().click();
  await expect(page.getByRole('contentinfo', { name: '播放控制' }).getByRole('button', { name: '暂停', exact: true })).toBeVisible();
  expect(state.calls.some((c) => c.path === '/api/music/track/101/play-url?level=exhigh&unblockMode=auto')).toBe(true);
  await openNowPlaying(page);
  await expect(page.locator('.nowplaying')).toHaveClass(/open/);
  await expect(page.getByText('第一句歌词', { exact: true })).toBeVisible();
  // 手机上歌词平时只露两行，点一下进全屏歌词
  if (info.project.name.includes('mobile')) {
    await page.locator('.lyric-line').first().click();
    await expect(page.locator('.nowplaying')).toHaveClass(/np-focus/);
  }
  // 点没唱到的一句：先亮出句尾的播放键，点它才跳过去
  await page.locator('.lyric-line', { hasText: '第二句歌词' }).click();
  await expect(page.locator('.lyric-go')).toBeVisible();
  await page.locator('.lyric-go').click();
  await expect(page.locator('.lyric-go')).toHaveCount(0);
  if (info.project.name.includes('mobile')) {
    // 全屏歌词也占一条历史记录：返回先退回唱机
    await page.evaluate(() => ((window as Window & { __alive?: number }).__alive = 1));
    await page.evaluate(() => history.back());
    await expect(page.locator('.nowplaying')).not.toHaveClass(/np-focus/);
    await expect(page.locator('.nowplaying')).toHaveClass(/open/);
    // 没有整页刷新（外层 Next.js 路由不该接手这条记录）
    expect(await page.evaluate(() => (window as Window & { __alive?: number }).__alive)).toBe(1);
  }
  // 系统返回先收起正在播放页，不离开当前页面；再打开后用「收起」关
  const before = page.url();
  await page.evaluate(() => history.back());
  await expect(page.locator('.nowplaying')).not.toHaveClass(/open/);
  expect(page.url()).toBe(before);
  await openNowPlaying(page);
  await expect(page.locator('.nowplaying')).toHaveClass(/open/);
  await page.getByRole('button', { name: '收起', exact: true }).click();
  // 手机上播放台要等面板收起后才缩回去，队列键随之藏起来
  await expect(page.locator('.player')).not.toHaveClass(/np-open/);
  if (await page.getByRole('button', { name: '播放队列', exact: true }).isVisible()) {
    await page.getByRole('button', { name: '播放队列', exact: true }).click();
    await expect(page.locator('.drawer .q-item')).toHaveCount(2);
    await page.locator('.drawer').getByRole('button', { name: '关闭', exact: true }).click();
  }
  await goNav(page, '唱片架');
  await expect(page.getByRole('heading', { name: '我的唱片架' })).toBeVisible();
  await expect(page.locator('.track .t')).toHaveCount(1);
  await expect(page.locator('.track .t')).toHaveText('晨光唱片');
  await page.reload();
  await expect(page.locator('.track .t')).toHaveText('晨光唱片');
  await goNav(page, '榜单');
  await page.locator('a[href="#/toplist/t1"]').first().click();
  await expect(page.locator('.detail-title')).toHaveText('本期精选');
  await page.goto('/#/album/b1');
  await expect(page.locator('.detail-title')).toHaveText('测试专辑');
  await page.locator('.byline a').first().click();
  await expect(page.locator('.detail-title')).toHaveText('测试艺人');
  expect(state.errors).toEqual([]);
});

test('actual downgraded quality is visible before opening its menu', async ({ page }, info) => {
  const state = await backend(page, { actualQuality: 'exhigh' });
  await page.addInitScript(() => localStorage.setItem('cph.settings.v2', JSON.stringify({ quality: 'hires', npMode: 'classic' })));
  await page.goto('/#/playlist/p1');
  await expect(page.locator('.detail-title')).toHaveText('本期精选');
  await page.locator('.track .t').first().click();
  if (info.project.name.includes('mobile')) await openNowPlaying(page);
  const chip = page.getByRole('button', { name: '音质：极高', exact: true });
  await expect(chip).toBeVisible();
  await expect(chip).toHaveAttribute('title', '已选「Hi-Res」，实际「极高」');
  await expect(page.locator('.q-panel')).toHaveCount(0);
  await expect(page.getByText('本曲实际以「极高」音质播放。', { exact: true })).toBeVisible();
  expect(state.calls.some(c => c.path.includes('quality-options'))).toBe(false);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('cph.settings.v2')!).quality)).toBe('hires');
  expect(state.errors).toEqual([]);
});

test('an unblock quality report is displayed immediately without an unknown tier', async ({ page }, info) => {
  const state = await backend(page, { actualQuality: 'hires', unblocked: true });
  await page.addInitScript(() => localStorage.setItem('cph.settings.v2', JSON.stringify({ quality: 'hires', npMode: 'classic' })));
  await page.goto('/#/playlist/p1');
  await page.locator('.track .t').first().click();
  if (info.project.name.includes('mobile')) await openNowPlaying(page);
  await expect(page.getByRole('button', { name: '音质：Hi-Res', exact: true })).toBeVisible();
  await expect(page.getByText('音质未知', { exact: true })).toHaveCount(0);
  await expect(page.locator('.q-panel')).toHaveCount(0);
  expect(state.calls.some(c => c.path.includes('quality-options'))).toBe(false);
  expect(state.errors).toEqual([]);
});

test('an ordinary Hi-Res preference whose source falls back to lossless shows the real tier before and after opening the menu', async ({ page }, info) => {
  await page.context().route(url => !['127.0.0.1', 'localhost'].includes(url.hostname), route => route.abort('blockedbyclient'));
  const state = await backend(page, { actualQuality: 'lossless', unblocked: true, losslessFallback: true });
  await page.addInitScript(() => localStorage.setItem('cph.settings.v2', JSON.stringify({ quality: 'hires', sound: 'original', preferUnblock: true, npMode: 'classic' })));
  await page.goto('/#/playlist/p1');
  await page.locator('.track .t').first().click();
  if (info.project.name.includes('mobile')) await openNowPlaying(page);
  const chip = page.getByRole('button', { name: /^音质：无损/ });
  await expect(chip).toBeVisible();
  await expect(chip).toHaveAttribute('title', '已选「Hi-Res」，实际「无损」');
  await expect(page.locator('.q-panel')).toHaveCount(0);
  await chip.click();
  await expect(page.locator('.q-panel .q-now')).toContainText('SQ');
  await expect(page.getByRole('radio', { name: /^Hi-Res/ })).toHaveText(/本曲按「无损」/);
  await expect(page.getByRole('button', { name: /^音质：Hi-Res/ })).toHaveCount(0);
  await chip.click();
  await expect(chip).toBeVisible();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('cph.settings.v2')!))).toMatchObject({ quality: 'hires', sound: 'original' });
  expect(state.errors).toEqual([]);
});

test('a manual upgrade remembers forced matching and inline recovery preserves that preference across reloads', async ({ page }, info) => {
  const state = await backend(page, { qualityUpgrade: true });
  await page.goto('/#/playlist/p1');
  await page.locator('.track .t').first().click();
  if (info.project.name.includes('mobile')) await openNowPlaying(page);
  await page.getByRole('button', { name: '音质：极高', exact: true }).click();
  await page.getByRole('radio', { name: /^Hi-Res/ }).click();
  await expect(page.getByRole('button', { name: '音质：Hi-Res', exact: true })).toBeVisible();
  await expect.poll(() => state.calls.some(c => c.path === '/api/music/track/101/play-url?level=hires&unblockMode=force_on')).toBe(true);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('cph.settings.v2')!).preferUnblock)).toBe(true);
  const recovery = page.locator('.q-panel').getByRole('button', { name: '放的歌不对？点我暂时切换回稳定音源', exact: true });
  await expect(recovery).toBeVisible();
  await recovery.click();
  await expect.poll(() => state.calls.some(c => c.path === '/api/music/track/101/play-url?level=hires&unblockMode=force_off')).toBe(true);
  await expect(page.getByRole('button', { name: '音质：极高', exact: true })).toBeVisible();
  await expect(page.locator('.q-panel').getByRole('button', { name: '本曲已切回稳定音源，下一首照常', exact: true })).toBeVisible();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('cph.settings.v2')!).preferUnblock)).toBe(true);
  await page.reload();
  await page.locator('.track .t').nth(1).click();
  await expect.poll(() => state.calls.some(c => c.path === '/api/music/track/102/play-url?level=hires&unblockMode=force_on')).toBe(true);
  await expect(page.locator('.toast').filter({ hasText: '放的歌不对' })).toHaveCount(0);
  expect(state.errors).toEqual([]);
});

test('play, pause and switching songs fade the audio in and out', async ({ page, isMobile }) => {
  const defaultVolume = isMobile ? 1 : 0.8;
  await backend(page);
  // 播放器的 <audio> 不挂在页面上：记下被播放的那个，好读它的音量
  await page.addInitScript(() => {
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () { (window as unknown as { __audio: HTMLMediaElement }).__audio = this; return play.call(this); };
  });
  await page.goto('/#/search?q=晨光&type=song');
  const bar = page.getByRole('contentinfo', { name: '播放控制' });
  const volume = () => page.evaluate(() => (window as unknown as { __audio: HTMLMediaElement }).__audio.volume);
  const paused = () => page.evaluate(() => (window as unknown as { __audio: HTMLMediaElement }).__audio.paused);
  await page.locator('.track .t').first().click();
  await expect(bar.getByRole('button', { name: '暂停', exact: true })).toBeVisible();
  await expect.poll(volume).toBeCloseTo(defaultVolume);
  // 暂停：按钮立刻翻过来，声音淡完才真正停
  await bar.getByRole('button', { name: '暂停', exact: true }).click();
  await expect(bar.getByRole('button', { name: '播放', exact: true })).toBeVisible();
  const fading = await page.evaluate(() => new Promise<number[]>((resolve) => {
    const a = (window as unknown as { __audio: HTMLMediaElement }).__audio;
    const seen: number[] = [];
    const tick = () => { seen.push(a.paused ? -1 : a.volume); if (a.paused) resolve(seen); else requestAnimationFrame(tick); };
    tick();
  }));
  expect(fading.length).toBeGreaterThan(3);
  expect(fading.some((v) => v > 0.05 && v < 0.75)).toBe(true);
  expect(await volume()).toBe(0);
  // 继续播放从静音淡回来
  await bar.getByRole('button', { name: '播放', exact: true }).click();
  await expect.poll(paused).toBe(false);
  await expect.poll(volume).toBeCloseTo(defaultVolume);
  // 换下一首：先淡出再换源，新歌再淡入
  await bar.getByRole('button', { name: '下一首', exact: true }).click();
  await expect.poll(volume, { intervals: [10] }).toBeLessThan(0.3);
  await expect.poll(volume).toBeCloseTo(defaultVolume);
  await expect(bar.getByRole('button', { name: '暂停', exact: true })).toBeVisible();
});

test.describe('Android APK', () => {
  test.use({ userAgent: devices['Pixel 7'].userAgent + ' MiningQwQMusicAndroid/1.0.5' });

  test('fades up in the foreground and starts at user volume on hidden natural queue advance', async ({ page }) => {
    await backend(page);
    for (const [i, track] of tracks.entries()) {
      const url = '/tone-' + track.id + '.wav';
      const body = wav(i === 0 ? 3 : 12, i === 0 ? 440 : 880);
      await page.route('**' + url, route => route.fulfill({ contentType: 'audio/wav', body }));
      await page.route('**/track/' + track.id + '/play-url*', route =>
        route.fulfill({ json: { code: 0, data: { url, preview: false } } }));
    }
    await page.addInitScript(() => {
      const play = HTMLMediaElement.prototype.play;
      let analyser: AnalyserNode;
      const volumes: number[] = [];
      HTMLMediaElement.prototype.play = function () {
        if (!analyser) {
          const context = new AudioContext();
          analyser = context.createAnalyser();
          context.createMediaElementSource(this).connect(analyser).connect(context.destination);
          void context.resume();
          // The page is hidden when the first track finishes. Keep the real
          // decoder, ended event, URL resolution and audio output graph.
          this.addEventListener('ended', () => Object.defineProperty(document, 'hidden', { value: true }), { once: true, capture: true });
          Object.assign(window, { readTone: () => {
            const bins = new Uint8Array(analyser.frequencyBinCount);
            analyser.getByteFrequencyData(bins);
            const level = Math.max(...bins);
            return { hz: bins.indexOf(level) * context.sampleRate / analyser.fftSize, level, volumes, volume: this.volume };
          } });
        }
        volumes.push(this.volume);
        return play.call(this);
      };
    });
    await page.goto('/#/search?q=晨光&type=song');
    await page.locator('.track .t').first().click();
    const signal = () => page.evaluate(() => (window as unknown as {
      readTone(): { hz: number; level: number; volumes: number[]; volume: number }
    }).readTone());
    for (const frequency of [440, 880]) {
      await expect.poll(async () => {
        const { hz, level, volume } = await signal();
        return volume === 1 && level > 80 && Math.abs(hz - frequency) < 35;
      }, { timeout: 12000, intervals: [60] }).toBe(true);
    }
    expect((await signal()).volumes).toEqual([0, 1]);
    await expect(page.locator('.player .np-title')).toHaveText(tracks[1].name);
  });
});

test.describe('iPhone', () => {
  test.use({ userAgent: devices['iPhone 13'].userAgent });

  test('long playlists render in batches after the page transition, and the record player opens without a snapshot', async ({ page }) => {
    await backend(page);
    const many = Array.from({ length: 300 }, (_, i) => ({ ...tracks[i % 2], id: String(1000 + i), name: `长歌单 ${i}` }));
    await page.route('**/api/music/playlist/**', (route) => route.fulfill({ json: { code: 0, data: { ...playlist, tracks: many }, message: 'ok', traceId: 'e2e' } }));
    await page.addInitScript(() => {
      const w = window as unknown as { __vt: string[] };
      w.__vt = [];
      const doc = document as Document & { startViewTransition?: (cb: () => void) => unknown };
      const start = doc.startViewTransition?.bind(doc);
      if (start) doc.startViewTransition = (cb) => { w.__vt.push(document.documentElement.dataset.vt ?? ''); return start(cb); };
    });
    const transitions = () => page.evaluate(() => (window as unknown as { __vt: string[] }).__vt);
    await page.goto('/');
    await expect(page.locator('html')).toHaveAttribute('data-device', 'iphone');
    await page.locator('.card .sleeve').first().click();
    await expect(page.locator('.detail-title')).toHaveText('本期精选');
    // 换页照旧是视图过渡（封面飞到头图）
    expect(await transitions()).toEqual(['page']);
    // 先画一屏，过渡播完再分批补齐
    const first = await page.locator('.track').count();
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThan(300);
    await expect(page.locator('.track')).toHaveCount(300);
    // 滚到深处、去别的页再返回，位置还在
    await page.locator('.main').evaluate((m) => { m.scrollTop = 12000; });
    const y = await page.locator('.main').evaluate((m) => m.scrollTop);
    await page.evaluate(() => { location.hash = '#/album/b1'; });
    await expect(page.locator('.detail-title')).toHaveText('测试专辑');
    await page.goBack();
    await expect(page.locator('.detail-title')).toHaveText('本期精选');
    await expect.poll(() => page.locator('.main').evaluate((m) => m.scrollTop)).toBe(y);
    // 开合唱机不拍快照：唱片复制一份飞过去，落地后收掉
    await page.locator('.track .t').first().click();
    const before = (await transitions()).length;
    await openNowPlaying(page);
    await expect(page.locator('.nowplaying')).toHaveClass(/open/);
    await expect(page.locator('.disc-flight')).toHaveCount(1);
    await expect(page.locator('.disc-flight')).toHaveCount(0);
    await expect(page.locator('html')).not.toHaveAttribute('data-deck-anim');
    await page.locator('.np-head').getByRole('button', { name: /收起/ }).click();
    await expect(page.locator('.nowplaying')).not.toHaveClass(/open/);
    await expect(page.locator('.disc-flight')).toHaveCount(0);
    expect((await transitions()).length).toBe(before);
  });
});

test('daily epigraph starts the selected song at its lyric timestamp', async ({ page }) => {
  const state = await backend(page);
  await page.route('**/api/music/track/*/lyric', (route) => route.fulfill({ json: {
    code: 0, data: { trackId: '101', lines: [{ timeMs: 12000, text: '今天的音乐陪我们继续向前' }] },
    message: 'ok', traceId: 'epigraph-e2e',
  } }));
  await page.goto('/');
  const start = page.getByRole('button', { name: /从 0:12 开始播放/ });
  await expect(start).toBeEnabled();
  await start.click();
  await expect(page.getByRole('contentinfo', { name: '播放控制' }).getByRole('button', { name: '暂停', exact: true })).toBeVisible();
  // The desktop seek bar remains in the DOM when the mobile layout hides it.
  await expect.poll(async () => Number(await page.locator('.player [aria-label="播放进度"]').getAttribute('aria-valuenow'))).toBeGreaterThanOrEqual(11200);
  expect(state.calls.some((call) => call.path.includes('/play-url'))).toBe(true);
  expect(state.errors).toEqual([]);
});

test('a single playback timeout allows an immediate manual switch and lyrics do not prefetch insight', async ({ page }) => {
  const state = await backend(page);
  let attempts = 0;
  await page.route('**/api/music/track/*/play-url*', async route => {
    if (++attempts === 1) return route.fulfill({ status: 504, json: { code: 2004, message: 'slow', retryable: true, traceId: 'timeout' } });
    return route.fulfill({ json: { code: 0, data: { trackId: '102', url: '/test-audio.wav', preview: false, ttlSeconds: 60 }, traceId: 'healthy' } });
  });
  await page.goto('/#/search?q=晨光&tab=track');
  await page.getByRole('tab', { name: '单曲', exact: true }).click();
  await expect(page.locator('.track .t')).toHaveCount(2);
  await page.locator('.track .t').first().click();
  await expect.poll(() => attempts).toBe(1);
  await expect(page.locator('.toast')).toContainText('响应太慢');
  await page.locator('.track .t').nth(1).click();
  await expect(page.getByRole('contentinfo', { name: '播放控制' }).getByRole('button', { name: '暂停', exact: true })).toBeVisible();
  expect(attempts).toBe(2);
  await openNowPlaying(page);
  await expect(page.getByText('第一句歌词', { exact: true })).toBeVisible();
  expect(state.calls.some(call => call.path.endsWith('/102/lyric'))).toBe(true);
  expect(state.calls.filter(call => call.path.endsWith('/insight'))).toHaveLength(0);
  expect(state.errors).toEqual([]);
});

test('login explains a lock, prevents duplicate submits and counts down before retrying', async ({ page }) => {
  const state = await backend(page);
  let attempts = 0;
  await page.route('**/api/account/auth/login', async route => {
    attempts++;
    if (attempts === 1) return route.fulfill({ status: 429, headers: { 'retry-after': '3' }, json: { code: 5206, message: 'Too many failed login attempts', retryable: true } });
    return route.fallback();
  });
  await page.goto('/#/account');
  await page.locator('.main').getByRole('button', { name: '登录同步', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('input[type="email"]').fill('123456789@qq.com');
  await dialog.locator('input[type="password"]').fill('test-password');
  await dialog.getByRole('button', { name: '登录', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('密码连续输错');
  await expect(page.locator('.toast')).toContainText('密码连续输错');
  await expect(dialog.locator('button[type="submit"], .btn.solid')).toBeDisabled();
  await dialog.locator('form').evaluate(form => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  expect(attempts).toBe(1);
  await expect(dialog.getByRole('button', { name: '登录', exact: true })).toBeEnabled({ timeout: 6000 });
  await expect(dialog.locator('input[type="email"]')).toHaveValue('123456789@qq.com');
  await dialog.getByRole('button', { name: '登录', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(attempts).toBe(2);
  expect(state.errors).toEqual([]);
});

test('search categories, login, cloud sync and logout use the BFF contract', async ({ page }) => {
  const state = await backend(page);
  await page.goto('/#/search?q=晨光');
  // 换分页时上一页的卡片会多留一瞬（还在取数据），按「最后只剩一张」来等
  await page.getByRole('tab', { name: '艺人', exact: true }).click();
  await expect(page.locator('.card-title')).toHaveCount(1);
  await expect(page.locator('.card-title')).toHaveText('测试艺人');
  await page.getByRole('tab', { name: '歌单', exact: true }).click();
  await expect(page.locator('.card-title')).toHaveText(['本期精选']);
  await page.getByRole('tab', { name: '单曲', exact: true }).click();
  await page.locator('.track').first().getByRole('button', { name: '收藏', exact: true }).click();
  await page.goto('/#/account');
  await page.locator('.main').getByRole('button', { name: '登录同步', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('input[type="email"]').fill(user.email);
  await dialog.locator('input[type="password"]').fill('test-password');
  await dialog.getByRole('button', { name: '登录', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => state.calls.some((c) => c.path === '/api/account/library/favorites' && c.authorization === 'Bearer login-token')).toBe(true);
  await page.goto('/#/search?q=晨光');
  await page.locator('.track .t').first().click();
  await expect.poll(() => state.calls.some((c) => c.path.includes('/play-url') && c.authorization === 'Bearer login-token')).toBe(true);
  const storage = await page.evaluate(() => JSON.stringify(localStorage));
  expect(storage).not.toContain('login-token');
  expect(storage).not.toContain('test-password');
  await page.goto('/#/account');
  await page.getByRole('button', { name: '退出登录', exact: true }).click();
  await expect(page.locator('.main').getByRole('button', { name: '登录同步' })).toBeVisible();
  expect(state.errors).toEqual([]);
});

test('disabled account, retry, theme persistence and old device data migration', async ({ page }) => {
  const state = await backend(page, { disabled: true, failedHome: true });
  await page.addInitScript((track) => localStorage.setItem('qwq-music-store-v1', JSON.stringify({ state: { favorites: { [track.id]: track }, recent: [track], queue: [track], currentIndex: 0, volume: 0.4 } })), tracks[0]);
  await page.goto('/');
  await expect(page.getByText('音乐服务有点忙，过一会儿再试。')).toBeVisible();
  state.recoverHome();
  await page.getByRole('button', { name: /重试/ }).click();
  await expect(page.getByRole('heading', { name: '本期精选' })).toBeVisible();
  await expect(page.getByRole('button', { name: '登录同步' })).toHaveCount(0);
  await goNav(page, '唱片架');
  await expect(page.locator('.track .t')).toHaveText('晨光唱片');
  await page.goto('/#/settings');
  await page.getByRole('radio', { name: '夜间', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'night');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'night');
  await expect(page.getByText('后端未启用账户服务，收藏只保存在本机。')).toBeVisible();
  expect(state.errors).toEqual([]);
});

test('radio picks songs by pace, sati tags switch and liner notes show credits', async ({ page }) => {
  const state = await backend(page);
  await page.goto('/#/radio');
  await page.getByRole('radio', { name: /跑步/ }).click();
  await page.getByRole('button', { name: '按 160 步频开跑' }).click();
  await expect(page.locator('.sport-mix .track')).toHaveCount(2);
  await expect(page.getByRole('contentinfo', { name: '播放控制' }).getByRole('button', { name: '暂停', exact: true })).toBeVisible();
  await page.getByRole('tab', { name: '雨声', exact: true }).click();
  await expect(page.locator('.sound-title')).toHaveText('窗外的雨');
  await openNowPlaying(page);
  // The responsive chip reads “唱片 内页” on desktop and “内页” on mobile.
  await page.getByRole('region', { name: '正在播放', exact: true }).getByRole('button', { name: /^(?:唱片\s*)?内页$/ }).click();
  await expect(page.locator('.notes-credits')).toContainText('某人');
  await expect(page.locator('.notes-tag')).toHaveText(['流行', '华语流行']);
  expect(state.calls.filter((c) => c.path.includes('/scene/sport')).length).toBe(11);
  expect(state.errors).toEqual([]);
});

test('listen together: open a room and follow what a friend plays', async ({ page }) => {
  const state = await backend(page);
  await page.goto('/#/search?q=晨光&type=track');
  await page.locator('.track .t').first().click();
  await page.goto('/#/account');
  await page.locator('.main').getByRole('button', { name: '登录同步', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('input[type="email"]').fill(user.email);
  await dialog.locator('input[type="password"]').fill('test-password');
  await dialog.getByRole('button', { name: '登录', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  // 一起听在播放台中间那排的最左边；手机上平时收着，打开正在播放页后才展开
  await openNowPlaying(page);
  await page.locator('.player .t-left').getByRole('button', { name: '一起听' }).click();
  await page.getByRole('button', { name: /开一个房间/ }).click();
  await expect(page.locator('.listen-code-big')).toContainText('ABC123'.split('').join(''));
  await expect(page.locator('.listen-room .person-text b')).toHaveText(['唱片听众（我）', '同桌']);
  // 推送流里同桌切到了第二首
  await expect(page.locator('.player .np-text')).toContainText('夜间列车');
  await expect(page.locator('.listen-last')).toContainText('同桌');
  const created = state.calls.find((c) => c.path === '/api/account/listen/rooms' && c.method === 'POST');
  expect((created?.body as { playbackState: { queue: unknown[] } }).playbackState.queue).toHaveLength(2);
  expect(state.calls.some((c) => c.path.startsWith('/api/account/listen/rooms/room1/stream') && c.authorization === 'Bearer login-token')).toBe(true);
  expect(state.errors).toEqual([]);
});

test('friend activity appears in the friend list, private chat and listen invitations', async ({ page }) => {
  const state = await backend(page);
  const friendSince = '2026-10-01T00:00:00.000Z';
  const outside = { id: 'u3', email: 'outside@example.test', nickname: '窗边的听众' };
  let listening = true;
  let online = true;
  const fulfill = (route: Route, data: unknown) =>
    route.fulfill({ json: { code: 0, data, traceId: 'e2e' } });
  await page.route('**/api/account/friends', (route) => fulfill(route, [
    { user: friend, since: friendSince, presence: { online: false, listening: false } },
    { user: outside, since: friendSince, presence: { online, listening } },
  ]));
  await page.route('**/api/account/messages/conversations*', (route) => fulfill(route, { items: [], nextCursor: null }));
  await page.route('**/api/account/messages/users/u3/messages*', (route) =>
    fulfill(route, { items: [], hasMore: false, nextBefore: null, nextAfter: null }));
  await page.route('**/api/account/events?*', (route) => fulfill(route, { items: [], nextCursor: '0', hasMore: false }));
  await page.route('**/api/account/events/stream?*', (route) =>
    route.fulfill({ contentType: 'text/event-stream', body: 'event: ready\ndata: {}\n\n' }));
  await page.route('**/api/account/messages/users/u3', (route) => fulfill(route, {
    id: null,
    peer: { ...outside, avatarUrl: null, avatarFallbackText: '窗', avatarFallbackBg: '#9a663e' },
    lastMessage: null, unreadCount: 0, lastReadSequence: 0, peerLastReadSequence: 0,
    sendPolicy: { relationship: 'friend', hasMutualMessages: false, canSend: true, remainingBeforeReply: null, reason: null },
  }));
  await page.goto('/#/account');
  await page.locator('.main').getByRole('button', { name: '登录同步', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('input[type="email"]').fill(user.email);
  await dialog.locator('input[type="password"]').fill('test-password');
  await dialog.getByRole('button', { name: '登录', exact: true }).click();
  await expect(dialog).toHaveCount(0);

  await page.goto('/#/playlist/p1');
  await page.locator('.track .t').first().click();
  await expect(page.locator('.player .np-text')).toContainText(tracks[0].name);
  await page.goto('/#/friends');
  const friendRow = page.locator('.person').filter({ hasText: outside.nickname });
  await expect(friendRow.getByText('在线听歌', { exact: true })).toBeVisible();
  await expect(page.locator('.person').filter({ hasText: friend.nickname }).getByText('离线', { exact: true })).toBeVisible();
  await friendRow.getByRole('link', { name: '私信' }).click();
  const header = page.locator('.chat-head');
  await expect(header.getByText('在线听歌', { exact: true })).toBeVisible();
  await expect(header.getByRole('button', { name: '邀请一起听' })).toBeEnabled();
  await expect(page.getByRole('log')).toContainText(`给 ${outside.nickname} 写第一句话`);

  listening = false;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(header.getByText('在线', { exact: true })).toBeVisible();
  online = false;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(header.getByText('离线', { exact: true })).toBeVisible();

  await openNowPlaying(page);
  await page.locator('.player .t-left').getByRole('button', { name: '一起听' }).click();
  await page.getByRole('button', { name: /开一个房间/ }).click();
  const inviteRow = page.locator('.listen-room .person').filter({ hasText: outside.nickname });
  await expect(inviteRow.getByText('离线', { exact: true })).toBeVisible();
  await expect(inviteRow.getByRole('button', { name: '邀请', exact: true })).toBeEnabled();
  online = true;
  listening = true;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(inviteRow.getByText('在线听歌', { exact: true })).toBeVisible();
  expect(state.errors).toEqual([]);
});

test('upstream desktop/mobile visual fidelity', async ({ page, browser }, info) => {
  test.skip(!process.env.REFERENCE_BASE_URL, 'Set REFERENCE_BASE_URL to compare with the untouched upstream SPA');
  await backend(page, { disabled: true });
  await page.goto('/');
  const reference = await browser.newPage({ viewport: page.viewportSize(), isMobile: !!info.project.use.isMobile, deviceScaleFactor: info.project.use.deviceScaleFactor, hasTouch: !!info.project.use.hasTouch });
  await backend(reference, { disabled: true });
  await reference.goto(process.env.REFERENCE_BASE_URL!);
  for (const target of [page, reference]) {
    await expect(target.getByRole('heading', { name: '本期精选' })).toBeVisible();
    await target.evaluate(() => document.fonts.ready);
    await expect(target.locator('.feature-art .cover')).toHaveClass(/ready/);
    await expect(target.locator('.epigraph')).not.toHaveClass(/is-loading/);
  }
  // Browser screenshot assertions disable finite animations, but continuously spinning
  // records need a deterministic frame on both otherwise unchanged pages.
  const freeze = '*,:before,:after{animation:none!important;transition:none!important}';
  for (const target of [page, reference]) await target.addStyleTag({ content: freeze });
  const actual = await page.screenshot({ animations: 'disabled' });
  const expected = await reference.screenshot({ animations: 'disabled' });
  const dir = process.env.PW_EVIDENCE_DIR || path.join(process.env.TEMP!, 'qwq-opus-qa');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `${info.project.name}-integrated.png`), actual);
  await fs.writeFile(path.join(dir, `${info.project.name}-upstream.png`), expected);
  expect(actual.equals(expected), 'Upstream and integrated screenshots should be pixel identical').toBe(true);
  await reference.close();
});

test('client downloads: browser versions come from the API and the link downloads in place', async ({ page }) => {
  const state = await backend(page);
  await page.route('**/api/downloads/windows', (route) => route.fulfill({ body: 'MZ', headers: { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="MiningQwQMusic-Windows-1.2.0-x64-Setup.exe"' } }));
  await page.goto('/#/settings');
  await page.getByRole('link', { name: /下载客户端/ }).click();
  await expect(page).toHaveURL(/#\/download$/);
  const windows = page.locator('.dl-card[data-platform="windows"]');
  await expect(windows.locator('.dl-meta')).toContainText('v1.2.0');
  await expect(windows.locator('.dl-meta')).toContainText('84.1 MB');
  await expect(page.locator('.dl-card[data-platform="android"] .dl-meta')).toContainText('1.0 MB');
  await expect(windows.locator('.dl-go')).toHaveAttribute('href', '/api/downloads/windows');
  await windows.getByRole('button', { name: /^a{8}…87dbd92b$/ }).click();
  await expect(windows.locator('.dl-hash-v')).toHaveText('a'.repeat(56) + '87dbd92b');

  const download = page.waitForEvent('download');
  await windows.locator('.dl-go').click();
  // 「已交给浏览器下载」只停几秒，先看它再等下载事件
  await expect(windows.locator('.dl-go')).toContainText('已交给浏览器下载');
  expect((await download).suggestedFilename()).toBe('MiningQwQMusic-Windows-1.2.0-x64-Setup.exe');
  await expect(windows.getByRole('link', { name: '用 v1.2.0 的直链再试一次' })).toHaveAttribute('href', '/downloads/clients/MiningQwQMusic-Windows-1.2.0-x64-Setup.exe');
  await expect(page).toHaveURL(/#\/download$/);
  expect(state.errors).toEqual([]);

});

test('the updater handles cancel, retry, verification and installation inside the existing notice', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgent', { value: 'Android MiningQwQMusicAndroid/1.0.8' });
    const report = (phase: string, percent: number) => window.dispatchEvent(new CustomEvent('mining-client-update', {
      detail: { version: '1.0.9', phase, percent },
    }));
    let attempts = 0;
    window.MiningClientUpdater = { command(action) {
      if (action === 'download') {
        attempts++;
        report(attempts === 1 ? 'downloading' : attempts === 2 ? 'error' : 'ready', attempts === 1 ? 42 : 100);
      } else if (action === 'cancel') report('idle', 0);
      else if (action === 'install') report('permission', 100);
    } };
  });
  await backend(page);
  await page.goto('/#/settings');
  const notice = page.locator('.client-update');
  await notice.getByRole('button', { name: '稍后' }).click();
  await expect(notice).toHaveCount(0);
  await page.getByRole('button', { name: '检查更新' }).click();
  await notice.getByRole('button', { name: '下载更新' }).click();
  await expect(notice).toContainText('42%');
  await notice.getByRole('button', { name: '取消下载' }).click();
  await notice.getByRole('button', { name: '下载更新' }).click();
  await expect(notice).toContainText('更新失败');
  await notice.getByRole('button', { name: '重试' }).click();
  await expect(notice).toContainText('已校验');
  await notice.getByRole('button', { name: '安装更新' }).click();
  await expect(notice).toContainText('请在系统设置中允许安装');
});

test('Windows starts the chosen update and restart action once on both updater generations', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgent', { value: 'Windows NT 10.0' });
    const events = new EventTarget();
    Object.defineProperty(window, 'chrome', { configurable: true, value: { webview: Object.assign(events, {
      postMessage: () => events.dispatchEvent(new MessageEvent('message', { data: {
        type: 'desktop-settings', protocol: 1, closeToTray: true, fullScreen: false, clientVersion: '1.0.5',
      } })),
    }) } });
    window.MiningClientUpdater = {
      automaticRestart: sessionStorage.getItem('automatic') === 'true',
      command(action) {
        if (action === 'status') return;
        sessionStorage.setItem('commands', (sessionStorage.getItem('commands') ?? '') + action + ' ');
        if (action === 'download') window.dispatchEvent(new CustomEvent('mining-client-update', {
          detail: { version: '1.2.0', phase: 'ready', percent: 100 },
        }));
      },
    };
  });
  await backend(page);
  await page.goto('/#/settings');
  await page.getByRole('button', { name: '更新并重启' }).click();
  expect(await page.evaluate(() => sessionStorage.getItem('commands'))).toBe('download install ');
  await page.evaluate(() => { sessionStorage.setItem('automatic', 'true'); sessionStorage.removeItem('commands'); });
  await page.reload();
  await page.getByRole('button', { name: '更新并重启' }).click();
  expect(await page.evaluate(() => sessionStorage.getItem('commands'))).toBe('upgrade ');
});

test('native Windows and Android clients hide installer entries and get only their own update', async ({ browser }) => {
  for (const platform of ['windows', 'android']) {
    const shell = await browser.newContext(platform === 'android'
      ? { ...devices['Pixel 7'], userAgent: `${devices['Pixel 7'].userAgent} MiningQwQMusicAndroid/1.0.3` }
      : { ...devices['Desktop Chrome'] });
    try {
      if (platform === 'windows') await shell.addInitScript(() => {
        const events = new EventTarget();
        const webview = Object.assign(events, {
          postMessage(message: { type: string }) {
            if (message.type === 'desktop-ready') events.dispatchEvent(new MessageEvent('message', {
              data: { type: 'desktop-settings', protocol: 1, closeToTray: true, fullScreen: false },
            }));
          },
        });
        Object.defineProperty(window, 'chrome', { configurable: true, value: { webview } });
      });
      if (platform === 'android') await shell.addInitScript(() => {
        Object.assign(window, { MiningAndroid: { postMessage: (data: string) => sessionStorage.setItem('test-download', data) } });
      });
      const page = await shell.newPage();
      const state = await backend(page);
      await page.goto('/#/settings');
      await expect(page.getByRole('heading', { name: '唱机调校', exact: true })).toBeVisible();
      await expect(page.locator('a[href^="#/download"]')).toHaveCount(0);
      await expect(page.getByRole('link', { name: /下载客户端/ })).toHaveCount(0);
      const notice = page.locator('.client-update');
      const release = clientDownloads.platforms.find(item => item.platform === platform)!;
      const asset = release.artifacts[0];
      await expect(notice).toContainText(release.name + ' 客户端有更新');
      await expect(notice.locator('svg')).toHaveCSS('width', '22px');
      await expect(notice.locator('svg')).toHaveCSS('height', '22px');
      await expect(notice).toContainText(platform === 'windows' ? '新版 v1.2.0' : 'v1.0.3 → v1.0.9');
      if (platform === 'android') {
        const action = notice.getByRole('link', { name: '下载更新' });
        await expect(action).toHaveAttribute('href', asset.url);
        await action.click();
        await expect(notice).toContainText('在系统下载通知中查看进度');
        const message = await page.evaluate(() => JSON.parse(sessionStorage.getItem('test-download')!));
        expect(message).toMatchObject({ type: 'download', name: asset.fileName, mime: 'application/vnd.android.package-archive' });
        expect(new URL(message.url).pathname).toBe(asset.url);
      } else {
        const { createHash } = await import('node:crypto');
        const body = Buffer.from('MZ installer fixture');
        const metadata = { ...release, artifacts: [{ ...asset, size: body.length, sha256: createHash('sha256').update(body).digest('hex') }] };
        await page.route('**' + release.downloadUrl + '/latest', route => route.fulfill({ json: { code: 0, data: metadata } }));
        await page.getByRole('button', { name: '检查更新' }).click();
        let damaged = true;
        let resumed = false;
        await page.route('**' + asset.url, route => {
          if (damaged) return route.fulfill({ body: Buffer.alloc(body.length) });
          if (route.request().headers().range === 'bytes=5-') {
            resumed = true;
            return route.fulfill({ status: 206, headers: { 'Content-Range': `bytes 5-${body.length - 1}/${body.length}` }, body: body.subarray(5) });
          }
          return route.fulfill({ body: body.subarray(0, 5) });
        });
        await notice.getByRole('button', { name: '下载更新' }).click();
        await expect(notice).toContainText('校验失败');
        await expect(notice.getByRole('link', { name: '保存安装包' })).toHaveCount(0);
        damaged = false;
        await notice.getByRole('button', { name: '重试' }).click();
        await expect(notice).toContainText('安装包已校验');
        expect(resumed).toBe(true);
        const download = page.waitForEvent('download');
        await notice.getByRole('link', { name: '保存安装包' }).click();
        await expect(notice).toContainText('双击所选位置的安装包');
        expect((await download).suggestedFilename()).toBe(asset.fileName);
      }
      await notice.getByRole('button', { name: '稍后' }).click();
      await expect(notice).toHaveCount(0);
      await page.goto('/#/download');
      await expect(page).toHaveURL(/#\/settings$/);
      await expect(page.locator('.dl-card')).toHaveCount(0);
      await page.reload();
      await expect(page.getByRole('heading', { name: '唱机调校', exact: true })).toBeVisible();
      await expect(notice).toHaveCount(0);
      expect(state.calls.filter(call => call.path.endsWith('/latest')).map(call => call.path))
        .toEqual(expect.arrayContaining([release.downloadUrl + '/latest']));
      expect(state.calls.some(call => call.path.endsWith('/latest') && call.path !== release.downloadUrl + '/latest')).toBe(false);
      expect(state.calls.some(call => call.path === '/api/downloads')).toBe(false);
      expect(state.errors).toEqual([]);
    } finally { await shell.close(); }
  }
});

test('phone liner notes and comments open full screen, and back returns to the turntable', async ({ page }, info) => {
  test.skip(!info.project.name.includes('mobile'), '宽屏上内页在右栏，不进全屏');
  const state = await backend(page);
  await page.goto('/#/album/b1');
  await page.locator('.track .t').first().click();
  await openNowPlaying(page);
  // 收起时面板带 aria-hidden，按角色就找不到了
  const panel = page.locator('.nowplaying');
  const deck = panel.locator('.deck');
  await expect(deck).toBeInViewport();
  const size = await deck.evaluate((el) => el.clientWidth);
  await panel.getByRole('button', { name: /^(?:唱片\s*)?内页$/ }).click();
  await expect(panel).toHaveClass(/np-focus/);
  await expect(panel.locator('.notes-credits')).toContainText('某人');
  // 左上角只留一条回去的路，不和「普通 / 沉浸」「收起」挤在一起
  await expect(panel.getByRole('button', { name: '返回唱机' })).toBeVisible();
  await expect(panel.locator('.np-head-tools')).toBeHidden();
  await page.evaluate(() => history.back());
  await expect(panel).not.toHaveClass(/np-focus/);
  await expect(panel).toHaveClass(/open/);
  await expect(panel.locator('.notes')).toHaveCount(0);
  await expect.poll(() => deck.evaluate((el) => el.clientWidth)).toBe(size);
  // 在评论里直接收起，下次打开从唱机开始
  await panel.getByRole('button', { name: /评论/ }).click();
  await expect(panel.locator('.comments')).toBeVisible();
  await page.evaluate(() => history.go(-2));
  await expect(panel).not.toHaveClass(/open/);
  await openNowPlaying(page);
  await expect(panel.locator('.comments')).toHaveCount(0);
  await expect(deck).toBeInViewport();
  expect(state.errors).toEqual([]);
});

test('"play next" on an empty turntable starts the song, and the queue opens at the current row', async ({ page }) => {
  const state = await backend(page);
  await page.goto('/#/album/b1');
  await page.locator('.track').first().hover();
  await page.locator('.track').first().getByRole('button', { name: '更多操作' }).click();
  await page.getByRole('menuitem', { name: /下一首播放/ }).click();
  await expect(page.locator('.player .np-text')).toContainText('晨光唱片');
  await expect(page.locator('.player').getByRole('button', { name: '暂停', exact: true })).toBeAttached();
  // 换一条长队列，停在第 141 首
  await page.evaluate((base) => {
    const queue = Array.from({ length: 200 }, (_, i) => ({ ...base, id: String(5000 + i), name: `排队 ${i}` }));
    window.addEventListener('pagehide', () => localStorage.setItem('cph.player.v2', JSON.stringify({ queue, index: 140, volume: 0.8, mode: 'order' })));
  }, tracks[0]);
  await page.reload();
  await openNowPlaying(page);
  await page.getByRole('button', { name: '播放队列', exact: true }).click();
  await expect(page.locator('.q-item.current')).toBeInViewport();
  await expect(page.locator('.q-item.current .t')).toHaveText('排队 140');
  expect(state.errors).toEqual([]);
});

test('switching between own playlists drops the armed delete', async ({ page }) => {
  const state = await backend(page);
  await page.addInitScript((track) => {
    const pl = (id: string, name: string) => ({ id, name, sourceUrl: `local://playlist/${id}`, tracks: [track], createdAt: 1, updatedAt: 1 });
    localStorage.setItem('cph.library', JSON.stringify({ favorites: {}, favoriteOrder: [], recent: [], importedPlaylists: { A: pl('A', '甲歌单'), B: pl('B', '乙歌单') } }));
  }, tracks[0]);
  await page.goto('/#/mine/A');
  await expect(page.locator('.detail-title')).toHaveText('甲歌单');
  await page.getByRole('button', { name: '删除', exact: true }).click();
  await expect(page.getByRole('button', { name: '确认删除' })).toBeVisible();
  await page.evaluate(() => { location.hash = '#/mine/B'; });
  await expect(page.locator('.detail-title')).toHaveText('乙歌单');
  expect(await page.getByRole('button', { name: '确认删除' }).count()).toBe(0);
  expect(state.errors).toEqual([]);
});

test('unfavoriting in the library keeps the row but not the count, and later favorites show up', async ({ page }) => {
  const state = await backend(page);
  await page.addInitScript((list) => {
    if (localStorage.getItem('cph.library')) return;
    localStorage.setItem('cph.library', JSON.stringify({ favorites: Object.fromEntries(list.map((t) => [t.id, t])), favoriteOrder: list.map((t) => t.id), recent: [], importedPlaylists: {} }));
  }, tracks);
  await page.goto('/#/library');
  await expect(page.locator('.track .t')).toHaveText(['晨光唱片', '夜间列车']);
  await page.locator('.track').first().getByRole('button', { name: /收藏/ }).click();
  await expect(page.locator('.shelf-bar .mono')).toContainText('1 首');
  await expect(page.locator('.track .t')).toHaveText(['晨光唱片', '夜间列车']);
  await page.getByRole('button', { name: '全部播放' }).click();
  await expect(page.locator('.player .np-text')).toContainText('夜间列车');
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('cph.player.v2')!).queue.length)).toBe(1);
  // 再点回来，还在原位
  await page.locator('.track').first().getByRole('button', { name: /收藏/ }).click();
  await expect(page.locator('.shelf-bar .mono')).toContainText('2 首');
  await expect(page.locator('.track .t')).toHaveText(['晨光唱片', '夜间列车']);
  expect(state.errors).toEqual([]);
});

test('clearing the search box keeps suggestions working', async ({ page }) => {
  const state = await backend(page);
  await page.goto('/#/search');
  const box = page.getByRole('combobox');
  await box.fill('晨');
  await expect(page.locator('.suggest')).toBeVisible();
  await page.getByRole('button', { name: '清空' }).click();
  await expect(box).toBeFocused();
  // 旧的失焦定时器是 120ms，等它过去
  await page.waitForTimeout(250);
  await expect(page.locator('.search-box')).toHaveClass(/focus/);
  await box.pressSequentially('晨光');
  await expect(page.locator('.suggest')).toBeVisible();
  expect(state.errors).toEqual([]);
});

test('tracks play from the keyboard and the row menu is reachable by touch on a tablet', async ({ page, browser, baseURL }) => {
  const state = await backend(page);
  await page.goto('/#/album/b1');
  const play = page.getByRole('button', { name: '播放 夜间列车', exact: true });
  await play.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.player .np-text')).toContainText('夜间列车');
  await expect(page.getByRole('button', { name: '暂停 夜间列车', exact: true })).toBeVisible();
  expect(state.errors).toEqual([]);
  const tablet = await browser.newContext({ baseURL, viewport: { width: 1024, height: 768 }, hasTouch: true, isMobile: true });
  const other = await tablet.newPage();
  await backend(other);
  await other.goto('/#/album/b1');
  const more = other.locator('.track').first().getByRole('button', { name: '更多操作' });
  await expect(more).toHaveCSS('opacity', '1');
  await more.tap();
  await expect(more).toHaveAttribute('aria-expanded', 'true');
  await expect(other.getByRole('menuitem', { name: /下一首播放/ })).toBeVisible();
  await tablet.close();
});

test('the register dialog scrolls inside a short screen', async ({ page }) => {
  const state = await backend(page);
  await page.setViewportSize({ width: 320, height: 480 });
  await page.goto('/#/library');
  await page.getByRole('button', { name: '登录后同步' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('tab', { name: /注册/ }).click();
  await expect.poll(() => dialog.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return r.top >= 0 && r.bottom <= innerHeight;
  })).toBe(true);
  await dialog.getByRole('button', { name: '注册并登录' }).scrollIntoViewIfNeeded();
  await expect(dialog.getByRole('button', { name: '注册并登录' })).toBeInViewport();
  expect(state.errors).toEqual([]);
});

/** 模拟刘海、状态栏和底部横条占掉的边 */
async function safeArea(page: Page, insets: { top?: number; right?: number; bottom?: number; left?: number }) {
  const session = await page.context().newCDPSession(page);
  await session.send('Emulation.setSafeAreaInsetsOverride' as never, { insets: { top: 0, right: 0, bottom: 0, left: 0, ...insets } } as never);
}

test('Escape closes one layer at a time, and focus goes back to what opened it', async ({ page }) => {
  test.skip(test.info().project.name !== 'chromium-desktop', '键盘操作只验宽屏');
  const state = await backend(page);
  await page.goto('/#/playlist/p1');
  await page.locator('.track').first().click();
  await openNowPlaying(page);
  const panel = page.locator('.nowplaying');
  const queueButton = page.locator('.player').getByRole('button', { name: '播放队列' });
  await queueButton.focus();
  await page.keyboard.press('Enter');
  const drawer = page.locator('.drawer');
  await expect(drawer).toHaveAttribute('data-state', 'open');
  await expect.poll(() => drawer.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  // Tab 走一圈也不跑到背后的页面
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press('Tab');
    expect(await drawer.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  }
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);
  await expect(panel).toHaveClass(/open/);
  await expect(queueButton).toBeFocused();
  // 连按两下也只收起正在播放页，不会把歌单页也退掉
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await expect(panel).not.toHaveClass(/open/);
  await page.waitForTimeout(300);
  expect(new URL(page.url()).hash).toBe('#/playlist/p1');
  expect(state.errors).toEqual([]);
});

test('shortcuts stay out of the way of dialogs and menus', async ({ page }) => {
  test.skip(test.info().project.name !== 'chromium-desktop', '键盘操作只验宽屏');
  const state = await backend(page);
  await page.goto('/#/library');
  await page.getByRole('button', { name: '登录后同步' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('textbox', { name: '邮箱' })).toBeFocused();
  const tab = dialog.getByRole('tab').first();
  await tab.focus();
  await page.keyboard.press('ArrowRight');
  await expect(dialog.getByRole('tab').nth(1)).toBeFocused();
  await page.keyboard.press('/');
  await page.keyboard.press('l');
  expect(new URL(page.url()).hash).toBe('#/library');
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);

  await page.goto('/#/playlist/p1');
  const more = page.locator('.track').first().getByRole('button', { name: '更多操作' });
  await more.focus();
  await page.keyboard.press('Enter');
  const items = page.getByRole('menu').getByRole('menuitem');
  await expect(items.first()).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(items.nth(1)).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(more).toBeFocused();

  // 没有东西盖着时照常
  await page.keyboard.press('m');
  await expect(page.getByRole('button', { name: '取消静音' })).toBeVisible();
  await page.keyboard.press('/');
  await expect(page).toHaveURL(/#\/search/);
  expect(state.errors).toEqual([]);
});

test('clearing the queue can be undone', async ({ page }) => {
  const state = await backend(page);
  await page.goto('/#/playlist/p1');
  await page.locator('.track').nth(1).click();
  await openNowPlaying(page);
  await page.locator('.player').getByRole('button', { name: '播放队列' }).click();
  await page.locator('.drawer').getByRole('button', { name: '清空' }).click();
  await expect(page.locator('.drawer')).toContainText('队列是空的');
  await page.locator('.toast').getByRole('button', { name: '撤销' }).click();
  await expect(page.locator('.drawer .q-item')).toHaveCount(2);
  await expect(page.locator('.drawer .q-item.current')).toContainText('夜间列车');
  expect(state.errors).toEqual([]);
});

test('phone pages run up to the status bar with no fixed bar on top, and nothing sits under the notch', async ({ page }) => {
  test.skip(test.info().project.name !== 'chromium-mobile', '只有手机有刘海');
  const state = await backend(page);
  await safeArea(page, { top: 59, bottom: 34 });
  await page.goto('/#/playlist/p1');
  const main = page.locator('.main');
  const brand = page.locator('.brand');
  const top = (l: ReturnType<Page['locator']>) => l.evaluate((el) => el.getBoundingClientRect().top);
  expect(await top(main)).toBe(0);
  await expect.poll(() => top(brand)).toBeGreaterThanOrEqual(59);
  await main.evaluate((el) => {
    el.firstElementChild!.nextElementSibling!.setAttribute('style', 'min-height: 2000px');
    el.scrollTo(0, 300);
  });
  await expect(brand).not.toBeInViewport();
  await expect(page.locator('.app')).toHaveAttribute('data-scrolled', '');
  await main.evaluate((el) => el.scrollTo(0, 0));
  await expect(brand).toBeInViewport();

  await page.locator('.track').first().click();
  await openNowPlaying(page);
  const player = page.locator('.player');
  await expect.poll(() => top(page.locator('.np-head'))).toBeGreaterThanOrEqual(59);
  await expect.poll(() => player.evaluate((el) => innerHeight - el.getBoundingClientRect().bottom)).toBeGreaterThanOrEqual(34);
  await player.getByRole('button', { name: '播放队列' }).click();
  await expect.poll(() => page.locator('.drawer').evaluate((el) => {
    const r = el.getBoundingClientRect();
    return r.top >= 59 && r.bottom <= document.querySelector('.player')!.getBoundingClientRect().top;
  })).toBe(true);
  expect(state.errors).toEqual([]);
});

test('the Android client is not pushed in twice, since its shell already clears the system bars', async ({ browser, baseURL }) => {
  test.skip(test.info().project.name !== 'chromium-mobile', '安卓客户端');
  const context = await browser.newContext({ ...devices['Pixel 7'], userAgent: `${devices['Pixel 7'].userAgent} MiningQwQMusicAndroid/1.0.15`, baseURL });
  const page = await context.newPage();
  await backend(page);
  await safeArea(page, { top: 40, bottom: 24 });
  await page.goto('/#/playlist/p1');
  await expect(page.locator('.track').first()).toBeVisible();
  expect(await page.locator('.brand').evaluate((el) => el.getBoundingClientRect().top)).toBeLessThan(30);
  expect(await page.locator('.dock').evaluate((el) => innerHeight - el.getBoundingClientRect().bottom)).toBe(12);
  await context.close();
});

test('corner cards stack instead of covering or hiding each other, and drawers go on top', async ({ browser, baseURL }) => {
  const context = await browser.newContext({ ...devices['Pixel 7'], userAgent: `${devices['Pixel 7'].userAgent} MiningQwQMusicAndroid/1.0.3`, baseURL });
  const page = await context.newPage();
  const state = await backend(page);
  await page.route('**/auth/refresh', (route) => route.fulfill({ json: { code: 0, message: 'ok', data: { accessToken: 'token', user } } }));
  await page.route('**/listen/invites', (route) => route.fulfill({ json: { code: 0, message: 'ok', data: [{ id: 'i1', roomId: 'room9', inviter: friend, memberCount: 2, status: 'pending', createdAt: '', expiresAt: '' }] } }));
  await page.goto('/#/playlist/p1');
  const invite = page.locator('.invite-card').filter({ hasText: '邀请你一起听' });
  const update = page.locator('.client-update');
  await expect(invite).toBeVisible();
  await expect(update).toBeVisible();
  await expect.poll(async () => {
    const [a, b] = [await invite.boundingBox(), await update.boundingBox()];
    return !!a && !!b && (b.y + b.height <= a.y || a.y + a.height <= b.y);
  }).toBe(true);
  await page.locator('.track').first().click();
  await openNowPlaying(page);
  await page.locator('.player').getByRole('button', { name: '播放队列' }).click();
  await expect(page.locator('.drawer')).toHaveAttribute('data-state', 'open');
  await expect.poll(() => page.evaluate(() => {
    const card = document.querySelector('.invite-card')!.getBoundingClientRect();
    const hit = document.elementFromPoint(card.left + card.width / 2, card.top + card.height / 2);
    return !!hit?.closest('.drawer, .scrim');
  })).toBe(true);
  expect(state.errors).toEqual([]);
  await context.close();
});

test('the browser bar takes the colour of the screen in front', async ({ page }) => {
  await backend(page);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/#/playlist/p1');
  const colour = () => page.locator('meta[name="theme-color"]').evaluateAll((all) => [...new Set(all.map((m) => (m as HTMLMetaElement).content))].join());
  // 手机上屏幕最顶上是封面透出来的光，状态栏跟它同色；电脑上就是页面底色
  const phone = test.info().project.name === 'chromium-mobile';
  const room = () => page.evaluate(() => document.documentElement.style.getPropertyValue('--room-top'));
  const matchesRoom = async (bg: string) => {
    if (!phone) await expect.poll(colour).toBe(bg);
    await expect.poll(async () => (await colour()) === (await room())).toBe(true);
  };
  await matchesRoom('#0d0d0e');
  const night = await colour();
  await page.emulateMedia({ colorScheme: 'light' });
  await expect.poll(colour).not.toBe(night);
  await matchesRoom('#f6f6f4');
  await page.locator('.track').first().click();
  await openNowPlaying(page);
  await page.locator('.nowplaying').getByRole('button', { name: '沉浸', exact: true }).click();
  await expect.poll(colour).toBe('#050404');
  await page.keyboard.press('Escape');
  await matchesRoom('#f6f6f4');
});

test('the desktop sidebar folds to icons only when asked, and remembers it', async ({ page }) => {
  test.skip(test.info().project.name === 'chromium-mobile', '手机上没有侧栏');
  const state = await backend(page);
  await page.goto('/#/');
  const side = page.locator('.side');
  const width = () => side.evaluate((el) => Math.round(el.getBoundingClientRect().width));
  const icon = page.locator('.side .nav a[data-key="charts"] svg');
  await expect.poll(width).toBe(232);
  const x = (await icon.boundingBox())!.x;
  await page.getByRole('button', { name: '收起侧栏' }).click();
  await expect.poll(width).toBe(88);
  await expect(page.locator('.side .nav-label').first()).toHaveCSS('opacity', '0');
  expect((await icon.boundingBox())!.x).toBeCloseTo(x, 0);
  // 鼠标路过不会自己弹开，图标照样能点
  await icon.hover();
  await page.waitForTimeout(400);
  expect(await width()).toBe(88);
  await page.locator('.side').getByRole('link', { name: '榜单' }).click();
  await expect(page).toHaveURL(/#\/charts/);
  await page.reload();
  await expect.poll(width).toBe(88);
  await page.getByRole('button', { name: '展开侧栏' }).click();
  await expect.poll(width).toBe(232);
  expect(state.errors).toEqual([]);
});

test('the desktop player bar stays centred and lines up with the page at every window width', async ({ page }) => {
  test.skip(test.info().project.name === 'chromium-mobile', '手机上是底栏，不是这一条');
  const state = await backend(page);
  await page.goto('/#/playlist/p1');
  await page.getByRole('button', { name: '放上唱机' }).first().click();
  // deck-in 从中心缩放，动画中点已对齐但左右边缘尚未到位。按最终布局测量。
  await page.locator('.player').evaluate(async bar => {
    const entrance = bar.getAnimations().find(a => a instanceof CSSAnimation && a.animationName === 'deck-in');
    if (entrance) await entrance.finished;
  });
  // 播放键离底栏正中多远，底栏正中离正文正中多远，左右两边比正文各宽出多少
  const measure = (np: boolean) =>
    page.evaluate((np) => {
      const box = (s: string) => document.querySelector(s)!.getBoundingClientRect();
      const bar = box('.player');
      const play = box('.player .play-btn');
      const body = document.querySelector(np ? '.np-body' : '.main .page')!;
      const pad = getComputedStyle(body);
      const left = body.getBoundingClientRect().left + parseFloat(pad.paddingLeft);
      const right = body.getBoundingClientRect().right - parseFloat(pad.paddingRight);
      return { play: (play.left + play.right - bar.left - bar.right) / 2, centre: (bar.left + bar.right - left - right) / 2, over: left - bar.left, width: bar.width };
    }, np);
  const near = async (np: boolean, wide: boolean) => {
    await expect.poll(async () => Math.abs((await measure(np)).centre)).toBeLessThanOrEqual(1);
    const at = await measure(np);
    expect(Math.abs(at.play)).toBeLessThanOrEqual(1);
    expect(at.over).toBeGreaterThanOrEqual(-1);
    expect(at.over).toBeLessThanOrEqual(wide ? 1 : 33);
    return at.width;
  };
  const height = 900;
  for (const width of [880, 1000, 1180, 1182, 1440, 1920]) {
    await page.setViewportSize({ width, height });
    await near(false, width >= 1180);
  }
  // 窗口差两像素，底栏也只差两像素，不会一下子窄一截
  await page.setViewportSize({ width: 1180, height });
  const a = await near(false, true);
  await page.setViewportSize({ width: 1182, height });
  expect(Math.abs((await near(false, true)) - a)).toBeLessThanOrEqual(3);

  await page.locator('.player').getByRole('button', { name: '打开正在播放' }).first().click();
  await expect(page.locator('.nowplaying.open')).toBeVisible();
  for (const width of [880, 1180, 1600, 2240]) {
    await page.setViewportSize({ width, height });
    await near(true, true);
  }
  expect(state.errors).toEqual([]);
});
