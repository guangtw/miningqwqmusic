export type MiningStatus = 'idle' | 'resolving' | 'ready' | 'unavailable';
export type SoundTone = 'plain' | 'on' | 'warn';

export function describeSound(mining: boolean, eq: boolean, state: MiningStatus): {
  text: string; tone: SoundTone; retry: boolean;
} {
  if (!mining) return { text: '原声按音源原样播放。', tone: 'plain', retry: false };
  if (state === 'unavailable') return { text: '本曲的 Mining 云端音频暂不可用。', tone: 'warn', retry: true };
  if (state === 'resolving') return { text: '正在获取本曲的 Mining 云端音频…', tone: 'plain', retry: false };
  if (state === 'ready') {
    const name = eq ? 'Mining 声场 + 智能均衡' : 'Mining 声场';
    return { text: `${name}已在云端渲染。`, tone: 'on', retry: false };
  }
  return { text: '播放时将获取本曲的 Mining 云端音频。', tone: 'plain', retry: false };
}
