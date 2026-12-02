import type { PlayQualityLevel } from '../api/types';
import { defaultQuality, miningAvailable, subscribeMiningAvailability } from '../config/site';
import { readJSON, writeJSON } from './storage';

export type Theme = 'paper' | 'night' | 'auto';

export type SoundMode = 'original' | 'mining';

export interface Settings {
  /** 普通音源档。保留既有的 hires + mining 偏好表示 Mining 云端音质 */
  quality: PlayQualityLevel;
  /** 原声，或云端 Mining 声场（只在 quality = hires 时生效） */
  sound: SoundMode;
  /** 智能均衡独立开关，普通音频使用本机均衡，Mining 使用云端版本 */
  eq: boolean;
  /** 用户主动从完整官方极高切换到更高音质后，跨歌曲保留解灰偏好。 */
  preferUnblock: boolean;
  theme: Theme;
  /** 尊重系统「减少动态效果」之外，用户也可以手动关掉大部分动画 */
  motion: 'full' | 'reduced';
  /** 正在播放页：普通唱机页（默认）或沉浸播放 */
  npMode: 'immersive' | 'classic';
}

const KEY = 'cph.settings.v2';

const defaults: Settings = { quality: defaultQuality, sound: 'original', eq: false, preferUnblock: false, theme: 'auto', motion: 'full', npMode: 'classic' };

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

let preference = migrateSettings(readJSON<Partial<Settings>>(KEY, {}));
const effectiveSettings = (): Settings => preference.sound === 'mining' && !miningAvailable
  ? { ...preference, sound: 'original' } : preference;
let current = effectiveSettings();
const listeners = new Set<() => void>();

subscribeMiningAvailability(() => {
  if (current === preference) return;
  current = effectiveSettings();
  listeners.forEach(fn => fn());
});

export function getSettings(): Settings {
  return current;
}

export function updateSettings(patch: Partial<Settings>) {
  preference = { ...preference, ...patch };
  current = effectiveSettings();
  writeJSON(KEY, preference);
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
