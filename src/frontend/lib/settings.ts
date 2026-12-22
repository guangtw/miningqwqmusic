import type { PlayQualityLevel } from '../api/types';
import { defaultQuality, miningAvailable } from '../config/site';
import { readJSON, writeJSON } from './storage';

export type Theme = 'paper' | 'night' | 'auto';

export type SoundMode = 'original' | 'mining';

export interface Settings {
  /** 普通音源档。保留既有的 hires + mining 偏好表示 Mining 云端音质 */
  quality: PlayQualityLevel;
  /** 原声，或云端 Mining 声场（只在 quality = hires 时生效） */
  sound: SoundMode;
  /** 兼容旧存储。均衡现在随 Mining 云端声场启用 */
  eq: boolean;
  /** 用户主动从完整官方极高切换到更高音质后，跨歌曲保留解灰偏好。 */
  preferUnblock: boolean;
  theme: Theme;
  /** 尊重系统「减少动态效果」之外，用户也可以手动关掉大部分动画 */
  motion: 'full' | 'reduced';
  /** 正在播放页：普通唱机页（默认）或沉浸播放 */
  npMode: 'immersive' | 'classic';
  /** 电脑端侧栏：展开，或收成一列图标。只由用户点按钮切换 */
  side: 'open' | 'folded';
}

const KEY = 'cph.settings.v2';

const defaults: Settings = { quality: defaultQuality, sound: 'original', eq: false, preferUnblock: false, theme: 'auto', motion: 'full', npMode: 'classic', side: 'open' };

/** 环绕声、母带这几档前端不再提供：旧偏好恢复为 Hi-Res 原声，EQ 偏好照旧 */
export const RETIRED_QUALITIES: readonly PlayQualityLevel[] = ['jyeffect', 'sky', 'dolby', 'jymaster'];

export function migrateSettings(raw: Partial<Settings>): Settings {
  const s: Settings = { ...defaults, ...raw };
  if (RETIRED_QUALITIES.includes(s.quality)) s.quality = 'hires';
  if (s.sound !== 'mining' && s.sound !== 'original') s.sound = 'original';
  if (s.sound === 'mining' && s.quality !== 'hires') s.sound = 'original';
  if (!miningAvailable) s.sound = 'original';
  s.eq = s.sound === 'mining';
  return s;
}

let current = migrateSettings(readJSON<Partial<Settings>>(KEY, {}));
const listeners = new Set<() => void>();

export function getSettings(): Settings {
  return current;
}

export function updateSettings(patch: Partial<Settings>) {
  current = { ...current, ...patch };
  current.eq = current.sound === 'mining';
  writeJSON(KEY, current);
  listeners.forEach((fn) => fn());
}

export function subscribeSettings(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** 是否该播放动画：用户设置 + 系统偏好 */
export function motionEnabled(): boolean {
  if (current.motion === 'reduced') return false;
  return !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
}
