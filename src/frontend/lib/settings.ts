import type { PlayQualityLevel } from '../api/types';
import { defaultQuality } from '../config/site';
import { readJSON, writeJSON } from './storage';

export type Theme = 'paper' | 'night' | 'auto';

export type SoundMode = 'original' | 'mining';

export interface Settings {
  /** 向后端请求的音源档。Mining 也是请求 hires，它是本机处理，不是一档音源 */
  quality: PlayQualityLevel;
  /** 本机声场：原声，或 Mining（只在 quality = hires 时生效） */
  sound: SoundMode;
  /** 智能均衡：独立的音效偏好，切音源档、切 Mining 都不改它 */
  eq: boolean;
  /** 用户主动从完整官方极高切换到更高音质后，跨歌曲保留解灰偏好。 */
  preferUnblock: boolean;
  theme: Theme;
  /** 尊重系统「减少动态效果」之外，用户也可以手动关掉大部分动画 */
  motion: 'full' | 'reduced';
  /** 正在播放页：沉浸播放（默认）或普通唱机页 */
  npMode: 'immersive' | 'classic';
}

const KEY = 'cph.settings.v2';

const defaults: Settings = { quality: defaultQuality, sound: 'original', eq: false, preferUnblock: false, theme: 'auto', motion: 'full', npMode: 'immersive' };

/** 环绕声、母带这几档前端不再提供：旧偏好恢复为 Hi-Res 原声，EQ 偏好照旧 */
export const RETIRED_QUALITIES: readonly PlayQualityLevel[] = ['jyeffect', 'sky', 'dolby', 'jymaster'];

export function migrateSettings(raw: Partial<Settings>): Settings {
  const s: Settings = { ...defaults, ...raw };
  if (RETIRED_QUALITIES.includes(s.quality)) s.quality = 'hires';
  if (s.sound !== 'mining' && s.sound !== 'original') s.sound = 'original';
  if (s.sound === 'mining' && s.quality !== 'hires') s.sound = 'original';
  s.eq = s.eq === true;
  return s;
}

let current: Settings = migrateSettings(readJSON<Partial<Settings>>(KEY, {}));
const listeners = new Set<() => void>();

export function getSettings(): Settings {
  return current;
}

export function updateSettings(patch: Partial<Settings>) {
  current = { ...current, ...patch };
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
