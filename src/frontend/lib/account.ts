import { ApiError, coverOf, type AccountUser, type AuthPayload, type AuthTokenData, type LibraryRevisionResult, type LibrarySnapshot, type Track } from '../api';
import type { PlaybackAuthorization } from '@/src/types/account';
import type { OtpChallengeResponse } from '@/src/types/membership';
import { readLibrary, persistLibrary, type LibraryState } from './libraryStorage';
import { path, request, type RequestInitEx } from '../api/http';
import { api } from '../config/site';
import { writeJSON } from './storage';
import { createStore } from './store';
import { mergeCloudPlaylists } from './playlists';
import { toast } from './toast';

const p = api.paths;

// ================= 登录态 =================

type AuthStatus = 'checking' | 'unavailable' | 'guest' | 'authenticated';

interface AuthState {
  status: AuthStatus;
  user: AccountUser | null;
  /** access token 只放内存；刷新靠 BFF 下发的 httpOnly cookie */
  token: string | null;
  playbackAuthorization: PlaybackAuthorization | null;
}

export const authStore = createStore<AuthState>({ status: 'checking', user: null, token: null, playbackAuthorization: null });

const isInvalidSession = (e: unknown) =>
  e instanceof ApiError && e.status === 401 && (api.codes.invalidSession as readonly number[]).includes(e.code);
const isDisabled = (e: unknown) => e instanceof ApiError && e.code === api.codes.accountDisabled;

let authGeneration = 0;
let refreshError: unknown = null;
let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
let recoveryWatching = false;
let recoveryDelay = 1000;
const AUTH_EVENT = 'cph.auth.event';

async function sessionLock<T>(run: () => Promise<T>): Promise<T> {
  // Shared across tabs: the browser applies Set-Cookie before releasing this lock.
  return navigator.locks ? await navigator.locks.request('mqm-session-cookie', run) : await run();
}

function expiresSoon(token: string | null): boolean {
  const expiry = tokenExpiry(token);
  return expiry != null && expiry <= Date.now() + 30_000;
}

function tokenExpiry(token: string | null): number | null {
  try {
    const payload = JSON.parse(atob(token!.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    return typeof payload.exp === 'number' && Number.isFinite(payload.exp) ? payload.exp * 1000 : null;
  } catch { return null; }
}

function scheduleRecovery(delay: number) {
  clearTimeout(recoveryTimer);
  if (recoveryWatching) recoveryTimer = setTimeout(() => void restoreSession(), delay);
}

function publishAuth(type: 'login' | 'logout') {
  writeJSON(AUTH_EVENT, { type, at: Date.now(), nonce: Math.random() });
}

/** 清掉这个标签页的登录态；要带上其他标签页时另外 publishAuth('logout') */
function clearSession() {
  ++authGeneration;
  refreshError = null;
  clearTimeout(recoveryTimer);
  authStore.set({ status: 'guest', user: null, token: null, playbackAuthorization: null });
  lastPull = 0;
}

function apply(data: AuthTokenData | AuthPayload) {
  authStore.set((s) => ({
    token: data.accessToken ?? s.token,
    user: data.user ?? s.user,
    status: 'authenticated',
    playbackAuthorization: data.playbackAuthorization ?? s.playbackAuthorization,
  }));
  refreshError = null;
  recoveryDelay = 1000;
  const expiry = tokenExpiry(authStore.get().token);
  if (expiry != null) scheduleRecovery(Math.max(1000, expiry - Date.now() - 30_000));
}

let refreshing: Promise<boolean> | null = null;

async function refresh(): Promise<boolean> {
  // 并发请求同时 401 时只刷新一次
  const generation = authGeneration;
  refreshing ??= sessionLock(async () => {
    if (generation !== authGeneration) return false;
    return request<AuthTokenData>(p.authRefresh, { method: 'POST' })
    .then((d) => {
      if (generation !== authGeneration) return false;
      apply(d);
      return true;
    })
    .catch((e) => {
      if (generation !== authGeneration) return false;
      refreshError = e;
      if (isDisabled(e)) {
        refreshError = null;
        clearTimeout(recoveryTimer);
        authStore.set({ status: 'unavailable', user: null, token: null, playbackAuthorization: null });
      } else if (isInvalidSession(e) || (e instanceof ApiError && e.status === 401)) {
        refreshError = null;
        clearTimeout(recoveryTimer);
        authStore.set({ status: 'guest', user: null, token: null, playbackAuthorization: null });
      } else {
        // Network/429/5xx do not prove that the session expired.
        scheduleRecovery(recoveryDelay);
        recoveryDelay = Math.min(30_000, recoveryDelay * 2);
      }
      return false;
    });
  })
    .finally(() => {
      refreshing = null;
    });
  return refreshing;
}

/**
 * 给自己发请求的地方（一起听的推送流）用：拿一个还没过期的 token。
 * force 为 true 表示刚收到 401，强制换一次。
 */
export async function accessToken(force = false): Promise<string | null> {
  const s = authStore.get();
  if (force || s.status === 'checking' || expiresSoon(s.token)) await refresh();
  return authStore.get().token;
}

/** 带登录态的请求：401 时刷新一次 token 再重试 */
export async function authed<T>(urlPath: string, init: RequestInitEx = {}): Promise<T> {
  init.signal?.throwIfAborted();
  const generation = authGeneration;
  const owner = authStore.get().user?.id;
  const changed = () => generation !== authGeneration || (owner != null && owner !== authStore.get().user?.id);
  if (authStore.get().status === 'checking' || expiresSoon(authStore.get().token)) await refresh();
  if (changed()) throw new Error('账号已切换。');
  const sentToken = authStore.get().token;
  init.signal?.throwIfAborted();
  try {
    return await request<T>(urlPath, { ...init, token: sentToken });
  } catch (e) {
    if (!(e instanceof ApiError) || e.status !== 401) throw e;
    if (changed()) throw e;
    // A late 401 from the old token must not rotate an already renewed cookie.
    if (sentToken === authStore.get().token && !(await refresh())) throw refreshError ?? e;
    if (changed()) throw e;
    return request<T>(urlPath, { ...init, token: authStore.get().token });
  }
}

/** 启动时恢复会话；账户服务没开就进入 unavailable，界面会隐藏登录入口 */
export async function restoreSession() {
  const generation = authGeneration;
  const ok = await refresh();
  if (!ok || generation !== authGeneration) {
    return;
  }
  try {
    const data = await authed<AuthPayload>(p.authMe);
    if (generation !== authGeneration) return;
    apply(data);
  } catch {
    // me 失败不影响已拿到的 token
  }
  if (generation === authGeneration) void pullLibrary({ force: true });
}

async function interactiveLogin(url: string, body: unknown) {
  const generation = ++authGeneration;
  await sessionLock(async () => {
    if (generation !== authGeneration) return;
    const data = await request<AuthPayload>(url, { method: 'POST', body });
    if (generation !== authGeneration) return;
    const guest = !libraryOwner ? (storageWarning ? libraryStore.get() : readLibrary()) : null;
    apply(data);
    if (guest && libraryOwner) importGuestEdits(guest);
    publishAuth('login');
  });
  if (generation === authGeneration) void pullLibrary({ force: true });
}

export async function login(email: string, password: string) {
  await interactiveLogin(p.authLogin, { email, password });
}

export async function register(email: string, password: string, nickname?: string) {
  await interactiveLogin(p.authRegister, { email, password, nickname: nickname || undefined });
}

// ---------------- 邮箱辅助登录 ----------------
// 只给已有账号发验证码，不注册、不改密码。未注册的邮箱返回一样的结果，界面上也不能区分。

export interface EmailLoginStatus {
  enabled: boolean;
  /** 邮件服务和后台任务都正常；不可用时只留密码登录 */
  available: boolean;
  codeLength: number;
  expiresInSeconds: number;
  resendAfterSeconds: number;
}

export const emailLoginStatus = () => request<EmailLoginStatus>(p.authEmail);

/** 每次重发都会让旧验证码作废，记住最新的 challengeId */
export const requestLoginCode = (email: string) => request<OtpChallengeResponse>(p.authEmailRequest, { method: 'POST', body: { email } });

/** 验证成功和密码登录走同一个收尾；失败不动现有会话 */
export async function loginWithCode(challengeId: string, code: string) {
  await interactiveLogin(p.authEmailVerify, { challengeId, code });
}

export async function logout() {
  const token = authStore.get().token;
  clearSession();
  await sessionLock(() => request(p.authLogout, { method: 'POST', token })).catch(() => undefined);
  publishAuth('logout');
}

/** 退出所有设备：撤销这个账号的全部会话（包括这台），其他标签页跟着退出 */
export async function logoutAll() {
  await endSessionRequest(p.authLogoutAll);
}

/**
 * 改密码。账户服务改完会撤销全部会话（包括这台），
 * 所以接着用新密码重新登录一次，这台设备不用掉线。
 */
export async function changePassword(oldPassword: string, newPassword: string): Promise<'relogged' | 'signed-out'> {
  const email = authStore.get().user?.email;
  await authed(p.authChangePassword, { method: 'POST', body: { oldPassword, newPassword } });
  // 重新登录会广播 login，其他标签页随之用新 Cookie 恢复会话
  if (email) {
    try {
      await login(email, newPassword);
      return 'relogged';
    } catch {
      /* 重新登录失败就当退出了 */
    }
  }
  clearSession();
  publishAuth('logout');
  return 'signed-out';
}

/** 验证码只发到当前账号的邮箱，接口只收空对象。每次重发都会让旧验证码作废 */
export const requestPasswordCode = () => authed<OtpChallengeResponse>(p.authEmailPasswordRequest, { method: 'POST', body: {} });

/**
 * 用邮箱验证码改密码。账户服务改完会清掉刷新 Cookie，这台也要重新登录，所以不像 changePassword 那样自动登录。
 * 确认和清状态放在同一把锁里，排在后面的刷新看到 authGeneration 变了就不会再写回登录态。
 * 锁里不能用 authed：它可能要刷新 token，而刷新要等这把锁，所以 token 在锁外备好，401 时也出锁刷新后再试。
 */
export async function changePasswordWithCode(challengeId: string, code: string, newPassword: string) {
  return endSessionRequest(p.authEmailPasswordConfirm, { challengeId, code, newPassword });
}

async function endSessionRequest(url: string, body?: unknown) {
  const generation = authGeneration;
  const owner = authStore.get().user?.id;
  const send = (token: string | null) =>
    sessionLock(async () => {
      if (generation !== authGeneration || owner !== authStore.get().user?.id) throw new Error('账号已切换。');
      await request(url, { method: 'POST', body, token });
      if (generation !== authGeneration) return;
      clearSession();
      publishAuth('logout');
    });
  const sent = await accessToken();
  try {
    await send(sent);
  } catch (e) {
    if (!(e instanceof ApiError) || e.status !== 401) throw e;
    if (sent === authStore.get().token && !(await refresh())) throw refreshError ?? e;
    await send(authStore.get().token);
  }
}

/** 资料改动（昵称、头像）后，用账户服务返回的新资料替换当前用户 */
export function setUser(user: AccountUser) {
  if (authStore.get().user?.id === user.id) authStore.set({ user });
}

/** Retry after connectivity/foreground recovery; coordinate login/logout across tabs. */
export function watchSessionRecovery() {
  recoveryWatching = true;
  const recover = () => {
    if (document.visibilityState !== 'hidden' && (refreshError || authStore.get().status === 'checking' || expiresSoon(authStore.get().token)))
      void restoreSession();
  };
  const storage = (event: StorageEvent) => {
    if (event.key !== AUTH_EVENT || !event.newValue) return;
    try {
      const { type } = JSON.parse(event.newValue);
      if (type === 'logout') {
        clearSession();
      } else if (type === 'login') {
        clearSession();
        authStore.set({ status: 'checking' });
        const pending = refreshing;
        void (pending ?? Promise.resolve()).then(() => restoreSession());
      }
    } catch { /* Ignore malformed device events. */ }
  };
  window.addEventListener('online', recover);
  document.addEventListener('visibilitychange', recover);
  window.addEventListener('storage', storage);
  return () => {
    recoveryWatching = false;
    clearTimeout(recoveryTimer);
    window.removeEventListener('online', recover);
    document.removeEventListener('visibilitychange', recover);
    window.removeEventListener('storage', storage);
  };
}

export const displayName = (u: AccountUser) => u.nickname || u.email.split('@')[0];

// ================= 唱片架（收藏 / 最近播放） =================

let libraryOwner: string | undefined;
let persisted = readLibrary();
export const libraryStore = createStore(persisted);
let storageWarning = false;
libraryStore.subscribe(() => {
  const next = libraryStore.get();
  try {
    persistLibrary(libraryOwner, persisted, next);
    persisted = next;
    storageWarning = false;
  } catch {
    if (!storageWarning) toast('设备存储不可用，尚未同步的修改可能在关闭页面后丢失。');
    storageWarning = true;
  }
});

authStore.subscribe(() => {
  const auth = authStore.get();
  const owner = auth.status === 'authenticated' ? auth.user?.id : undefined;
  if (owner === libraryOwner) return;
  libraryOwner = owner;
  lastPull = 0;
  persisted = readLibrary(owner);
  libraryStore.set(persisted);
});

// Only guest edits explicitly made since migration accompany an interactive login.
function importGuestEdits(guest: LibraryState, includeLegacy = false) {
  const state = libraryStore.get();
  const next = { ...state, favorites: { ...state.favorites }, favoriteOrder: [...state.favoriteOrder],
    importedPlaylists: { ...state.importedPlaylists }, pendingFavorites: { ...state.pendingFavorites },
    pendingPlaylists: { ...state.pendingPlaylists } };
  const remaining = { ...guest, pendingFavorites: { ...guest.pendingFavorites }, pendingPlaylists: { ...guest.pendingPlaylists },
    favorites: { ...guest.favorites }, importedPlaylists: { ...guest.importedPlaylists } };
  const added: string[] = [];
  for (const id of guest.favoriteOrder) {
    if ((!includeLegacy && !guest.pendingFavorites[id]) || !guest.favorites[id]) continue;
    next.favorites[id] = guest.favorites[id];
    next.pendingFavorites[id] = true;
    added.push(id);
    delete remaining.favorites[id];
    delete remaining.pendingFavorites[id];
  }
  next.favoriteOrder = [...new Set([...added, ...next.favoriteOrder])];
  for (const id of Object.keys(guest.importedPlaylists)) {
    if (!includeLegacy && !guest.pendingPlaylists[id]) continue;
    if (state.importedPlaylists[id] || state.pendingPlaylists[id] === 'delete') continue;
    next.importedPlaylists[id] = guest.importedPlaylists[id];
    next.pendingPlaylists[id] = 'upsert';
    delete remaining.importedPlaylists[id];
    delete remaining.pendingPlaylists[id];
  }
  libraryStore.set(next);
  remaining.favoriteOrder = guest.favoriteOrder.filter(id => id in remaining.favorites);
  if (!storageWarning) {
    try { persistLibrary(undefined, guest, remaining); } catch { toast('本机游客记录未能清理。'); }
  }
}

export function hasDeviceLibrary() {
  const guest = readLibrary();
  return guest.favoriteOrder.length > 0 || Object.keys(guest.importedPlaylists).length > 0;
}

export async function importDeviceLibrary() {
  const owner = libraryOwner;
  if (!owner) return;
  // Fetch first so a legacy playlist cannot replace a newer cloud copy of the same ID.
  const snap = await authed<LibrarySnapshot>(p.librarySnapshot);
  if (owner !== libraryOwner) return;
  const guest = readLibrary();
  for (const id of Object.keys(snap.importedPlaylists ?? {})) delete guest.importedPlaylists[id];
  importGuestEdits(guest, true);
  await pullLibrary({ force: true });
}

/** 云端只存精简后的曲目，避免把大字段带上去 */
const slim = (t: Track): Track => ({
  id: t.id,
  name: t.name,
  artists: t.artists.map((a) => ({ id: a.id, name: a.name })),
  album: t.album ? { id: t.album.id, name: t.album.name, coverUrl: t.album.coverUrl } : undefined,
  durationMs: t.durationMs,
  coverUrl: coverOf(t),
});

const signedIn = () => !!libraryOwner && authStore.get().status === 'authenticated';

export const isFavorite = (id: string) => id in libraryStore.get().favorites;

export async function toggleFavorite(track: Track) {
  const { favorites, favoriteOrder } = libraryStore.get();
  const was = track.id in favorites;
  const nextFav = { ...favorites };
  if (was) delete nextFav[track.id];
  else nextFav[track.id] = slim(track);
  libraryStore.set({
    favorites: nextFav,
    favoriteOrder: was ? favoriteOrder.filter((id) => id !== track.id) : [track.id, ...favoriteOrder],
    pendingFavorites: { ...libraryStore.get().pendingFavorites, [track.id]: !was },
  });
  toast(was ? '已从唱片架取下。' : `《${track.name}》放上唱片架了。`);

  await syncFavorite(track.id);
}

const favoriteWrites = new Map<string, Promise<void>>();
function syncFavorite(id: string, quiet = false) {
  const owner = libraryOwner;
  if (!owner) return Promise.resolve();
  const key = JSON.stringify([owner, id]);
  const generation = authGeneration;
  const send = async () => {
    if (libraryOwner !== owner || generation !== authGeneration) return;
    const { pendingFavorites, favorites } = libraryStore.get();
    const liked = pendingFavorites[id];
    if (liked === undefined) return;
    try {
      const result = liked
        ? await authed<LibraryRevisionResult>(p.libraryFavorites, { method: 'POST', body: { track: favorites[id] } })
        : await authed<LibraryRevisionResult>(path(p.libraryFavorite, { id }), { method: 'DELETE' });
      if (libraryOwner !== owner || generation !== authGeneration) return;
      const current = libraryStore.get();
      const remaining = { ...current.pendingFavorites };
      if (remaining[id] === liked && current.favorites[id] === favorites[id]) delete remaining[id];
      libraryStore.set({ revision: Math.max(current.revision, result.revision ?? 0), pendingFavorites: remaining });
    } catch (error) {
      if (!quiet && libraryOwner === owner) toast(`云端同步失败：${(error as Error).message}`);
    }
  };
  const next = (favoriteWrites.get(key) ?? Promise.resolve()).then(send);
  favoriteWrites.set(key, next);
  return next.finally(() => { if (favoriteWrites.get(key) === next) favoriteWrites.delete(key); });
}

export function pushRecent(track: Track) {
  const recent = [slim(track), ...libraryStore.get().recent.filter((t) => t.id !== track.id)].slice(0, api.recentLimit);
  libraryStore.set({ recent });
  if (signedIn()) void authed(p.libraryRecent, { method: 'POST', body: { track: slim(track) } }).catch(() => undefined);
}

let lastPull = 0;

/** 用云端快照刷新唱片架，并重放本账号仍待确认的操作。 */
export async function pullLibrary(opts: { force?: boolean } = {}) {
  if (!signedIn() || !libraryOwner) return;
  if (!opts.force && Date.now() - lastPull < api.libraryPullIntervalMs) return;
  try {
    const userId = authStore.get().user?.id;
    const generation = authGeneration;
    const snap = await authed<LibrarySnapshot>(p.librarySnapshot);
    if (!signedIn() || authStore.get().user?.id !== userId) return;
    if (generation !== authGeneration || snap.revision < libraryStore.get().revision) return;
    lastPull = Date.now();
    const local = libraryStore.get();
    const localOnly = local.favoriteOrder.filter((id) => local.pendingFavorites[id] === true);

    const favorites = { ...snap.favorites };
    for (const id of localOnly) favorites[id] = local.favorites[id];
    for (const [id, liked] of Object.entries(local.pendingFavorites)) if (!liked) delete favorites[id];
    const cloudOrder = Object.keys(snap.favorites);
    const order = [...localOnly, ...local.favoriteOrder.filter((id) => id in snap.favorites), ...cloudOrder];

    const seen = new Set<string>();
    const recent = snap.recent
      .filter((t) => !seen.has(t.id) && !!seen.add(t.id))
      .slice(0, api.recentLimit);

    libraryStore.set({ favorites, favoriteOrder: [...new Set(order)].filter((id) => id in favorites), recent, revision: snap.revision });
    await mergeCloudPlaylists(snap.importedPlaylists ?? {});

    for (const id of Object.keys(local.pendingFavorites)) {
      if (libraryOwner !== userId || generation !== authGeneration) return;
      await syncFavorite(id, true);
    }
  } catch {
    // 拉取失败保留本地数据，下次再试
  }
}
