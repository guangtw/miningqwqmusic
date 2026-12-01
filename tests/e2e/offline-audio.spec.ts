import { readFile } from 'node:fs/promises';
import { expect, test, type Route } from '@playwright/test';
import { downloadFromMenu, nativeBridge, offlineShelf, offlineSite, ok, source } from './offline-audio-fixture';
import { wav } from './playback-fixture';

test.use({ serviceWorkers: 'block' });

for (const platform of ['android', 'harmonyos', 'windows'] as const) {
  test(platform + ' 合成桥：歌曲菜单下载、播放后缓存、单独清缓存与断网播放和定位', async ({ page, baseURL, context }) => {
    test.slow();
    const downloads = await offlineSite(page);
    const shell = await nativeBridge(page, platform, baseURL!);
    const playRequests: URL[] = [];
    await page.route(source.url, route => route.fulfill({ contentType: source.mime, body: wav(),
      headers: { 'Access-Control-Allow-Origin': '*' } }));
    await page.route('**/api/music/track/*/play-url*', route => {
      const url = new URL(route.request().url());
      playRequests.push(url);
      return ok(route, { trackId: url.pathname.split('/')[4], url: source.url, access: 'free', resolvedVia: 'primary',
        preview: false, level: source.level, requestedLevel: 'lossless', ttlSeconds: 300, offline: source });
    });

    await page.goto('/#/settings');
    await page.getByRole('heading', { name: '唱机调校', exact: true }).waitFor();
    const enabled = page.getByRole('switch', { name: '自动缓存' });
    await expect(enabled).toBeVisible();
    await enabled.click();
    await expect(enabled).toBeChecked();
    await page.getByRole('spinbutton', { name: '缓存上限（MiB）' }).fill('256');
    await page.getByRole('button', { name: '保存上限' }).click();
    await expect.poll(() => shell.settings.maxCacheBytes).toBe(256 * 1024 ** 2);

    await page.goto('/#/playlist/p1');
    await downloadFromMenu(page);
    await expect.poll(() => shell.starts.filter(start => start.kind === 'download').length).toBe(1);
    const manual = [...shell.entries.values()].find(e => e.kind === 'download')!;
    expect(downloads[0].searchParams.has('offline')).toBe(true);
    expect(shell.starts[0]).toMatchObject({ track: { id: '101' }, quality: 'lossless', source, unmeteredOnly: true });
    Object.assign(manual, { status: 'ready', writtenBytes: source.bytes });

    await page.getByRole('listitem').filter({ hasText: '晨光唱片' }).locator('.t').click();
    await expect.poll(() => shell.starts.filter(start => start.kind === 'cache').length).toBe(1);
    expect(playRequests).toHaveLength(1);
    expect(playRequests[0].searchParams.has('offline')).toBe(true);
    const cached = [...shell.entries.values()].find(e => e.kind === 'cache')!;
    expect(cached).toMatchObject({ trackId: '102', quality: 'lossless', level: 'exhigh' });
    Object.assign(cached, { status: 'ready', writtenBytes: source.bytes });

    await offlineShelf(page);
    const row = page.getByRole('listitem', { name: '夜间列车' });
    await expect(row).toContainText('极高');
    await expect(row).toContainText('无损');
    await page.getByRole('tab', { name: '播放缓存' }).click();
    await expect(page.getByRole('listitem', { name: '晨光唱片' })).toBeVisible();
    await page.goto('/#/settings');
    await page.getByRole('button', { name: '清空缓存', exact: true }).click();
    await page.getByRole('button', { name: '确认清空', exact: true }).click();
    await expect.poll(() => [...shell.entries.keys()]).toEqual([manual.id]);
    expect(shell.settings).toMatchObject({ cacheEnabled: true, maxCacheBytes: 256 * 1024 ** 2 });

    await offlineShelf(page);
    await page.getByRole('tab', { name: '已下载' }).click();
    const blockedPlayRequests: string[] = [];
    const disconnect = (route: Route) => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith('/play-url')) blockedPlayRequests.push(url.pathname);
      return route.abort('internetdisconnected');
    };
    // Intercepted API fixtures would otherwise continue to answer in Playwright offline mode.
    await page.route('**/api/**', disconnect);
    await page.route(source.url, disconnect);
    await context.setOffline(true);
    expect(await page.evaluate(() => navigator.onLine)).toBe(false);
    await row.getByRole('button', { name: '播放 夜间列车' }).click();
    await expect.poll(() => shell.mediaReads.some(range => !!range?.startsWith('bytes='))).toBe(true);
    await expect(page.locator('.player .np-title')).toHaveText('夜间列车');
    // On narrow screens the footer controls expand inside the now-playing view.
    const slider = page.getByRole('slider', { name: '播放进度' }).first();
    if (!await slider.isVisible()) await page.locator('.player').getByRole('button', { name: '打开正在播放' }).click();
    await expect(slider).toBeVisible();
    await expect(page.getByRole('button', { name: '音质：极高', exact: true }).first()).toBeAttached();
    const position = () => slider.evaluate(el => Number(el.getAttribute('aria-valuenow')));
    await expect.poll(position).toBeGreaterThan(500);
    await slider.press('ArrowRight');
    await expect.poll(position).toBeGreaterThan(5000);
    const sought = await position();
    await expect.poll(position).toBeGreaterThan(sought + 500);
    expect(blockedPlayRequests).toEqual([]);
    await context.setOffline(false);
    await page.unroute('**/api/**', disconnect);
    await page.unroute(source.url, disconnect);
    if (await page.getByRole('region', { name: '正在播放' }).isVisible()) await page.keyboard.press('Escape');
    await page.goto('/#/library');
    await page.getByRole('tab', { name: /^离线/ }).click();
    await row.getByRole('button', { name: '删除 夜间列车' }).click();
    await expect(row).toHaveCount(0);
    expect(shell.commands).toEqual(expect.arrayContaining(['capabilities', 'list', 'start', 'set-cache', 'clear-cache', 'find', 'remove']));
  });
}

test('下载列表按阶段筛选，允许取消进行中的任务、重试失败项并显示校验中的 100%', async ({ page, baseURL }) => {
  const requests = await offlineSite(page);
  const shell = await nativeBridge(page, 'android', baseURL!);
  await page.goto('/#/playlist/p1');
  await downloadFromMenu(page);
  await downloadFromMenu(page, 1, true);
  await expect.poll(() => shell.entries.size).toBe(2);
  expect(shell.starts.map(start => start.unmeteredOnly)).toEqual([true, false]);
  const [first, second] = [...shell.entries.values()];
  await offlineShelf(page);
  await page.getByRole('tab', { name: '进行中' }).click();
  const row = page.getByRole('listitem', { name: first.name });
  await expect(row).toContainText('排队中');
  Object.assign(first, { status: 'transferring', writtenBytes: first.bytes / 2 });
  await expect(row.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '50');
  Object.assign(first, { writtenBytes: first.bytes });
  await expect(row).toContainText('校验中');
  await expect(row.getByRole('button', { name: '播放 ' + first.name })).toHaveCount(0);
  await page.getByRole('button', { name: '取消 ' + second.name }).click();
  await expect.poll(() => shell.entries.has(second.id)).toBe(false);
  Object.assign(first, { status: 'failed', error: 'integrity_failed' });
  await page.getByRole('tab', { name: '失败' }).click();
  await expect(row).toContainText('校验');
  await row.getByRole('button', { name: '重试 ' + first.name }).click();
  await expect.poll(() => shell.starts.length).toBe(3);
  expect(requests).toHaveLength(3);
  expect(shell.starts[2]).toMatchObject({ kind: 'download', quality: 'lossless', unmeteredOnly: true, track: { id: first.trackId } });
  await page.getByRole('tab', { name: '进行中' }).click();
  await expect(row).toContainText('排队中');
});

for (const rejected of [false, true]) {
  test((rejected ? '握手失败' : '普通网页') + ' 使用现有浏览器下载并隐藏离线管理', async ({ page, baseURL }) => {
    const requests = await offlineSite(page);
    const shell = rejected ? await nativeBridge(page, 'windows', baseURL!, true) : undefined;
    await page.goto('/#/settings');
    await expect(page.getByRole('heading', { name: '唱机调校' })).toBeVisible();
    if (shell) await expect.poll(() => shell.commands.includes('capabilities')).toBe(true);
    await expect(page.getByRole('switch', { name: '自动缓存' })).toHaveCount(0);
    await page.goto('/#/library');
    await expect(page.getByRole('tab', { name: /收藏/ })).toBeVisible();
    await expect(page.getByRole('tab', { name: /^离线/ })).toHaveCount(0);
    await page.goto('/#/playlist/p1');
    const download = page.waitForEvent('download');
    await downloadFromMenu(page);
    const saved = await download;
    expect(saved.suggestedFilename()).toBe('测试艺人 - 夜间列车.wav');
    expect((await readFile((await saved.path())!)).equals(wav())).toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0].searchParams.has('offline')).toBe(false);
    expect(shell?.starts ?? []).toHaveLength(0);
  });
}

test('切换账号后已发起的下载解析不会入队', async ({ page, baseURL }) => {
  await offlineSite(page);
  const shell = await nativeBridge(page, 'windows', baseURL!);
  const a = { id: 'a', email: 'a@example.test', nickname: '合成账户甲' };
  const b = { id: 'b', email: 'b@example.test', nickname: '合成账户乙' };
  let signedIn: typeof a | undefined = a;
  await page.route('**/api/account/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/auth/logout')) { signedIn = undefined; return ok(route, {}); }
    if (path.endsWith('/auth/login')) signedIn = b;
    if (path.includes('/auth/')) return signedIn ? ok(route, { user: signedIn, accessToken: 'fixture-' + signedIn.id })
      : route.fulfill({ status: 401, json: { code: 5203, message: '会话已过期' } });
    if (path.includes('/library/')) return ok(route, { revision: 1, favorites: {}, recent: [], importedPlaylists: {} });
    return ok(route, {});
  });
  let pending: Route | undefined;
  await page.route('**/api/music/track/*/download-url*', route => { pending = route; });
  await page.goto('/#/account');
  await expect(page.locator('.who-name')).toHaveText(a.nickname);
  await page.goto('/#/playlist/p1');
  await downloadFromMenu(page);
  await expect.poll(() => !!pending).toBe(true);
  await page.goto('/#/account');
  await page.getByRole('button', { name: '退出登录', exact: true }).click();
  await page.locator('.main').getByRole('button', { name: '登录同步', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('input[type=email]').fill(b.email);
  await dialog.locator('input[type=password]').fill('fixture-password');
  await dialog.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.locator('.who-name')).toHaveText(b.nickname);
  await ok(pending!, { trackId: '101', url: source.url, format: 'wav', size: source.bytes, offline: source });
  await expect(page.getByRole('status').filter({ hasText: /账号|账户/ }).first()).toBeVisible();
  expect(shell.starts).toHaveLength(0);
});
