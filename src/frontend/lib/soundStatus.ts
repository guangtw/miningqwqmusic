export type MiningStatus = 'idle' | 'resolving' | 'ready' | 'unavailable';
export type SoundTone = 'plain' | 'on' | 'warn';

export function describeSound(mining: boolean, eq: boolean, state: MiningStatus, actual?: {
  detail?: string | null; loaded: boolean; miningEq: boolean | null;
}): {
  text: string; tone: SoundTone; retry: boolean;
} {
  if (!mining || (state === 'idle' && actual?.loaded)) {
    return { text: '原声按音源原样播放。', tone: 'plain', retry: false };
  }
  const retained = actual?.loaded ? '保留当前播放。' : '';
  if (state === 'unavailable') return { text: `${actual?.detail ?? '本曲所选的 Mining 云端音频暂不可用。'}${retained}`, tone: 'warn', retry: true };
  if (state === 'resolving') return { text: `正准备 Mining 云端音频，最多等待 45 秒。${retained}`, tone: 'plain', retry: false };
  if (state === 'ready') {
    const name = 'Mining 声场 + 智能均衡';
    return { text: `${name}已在云端渲染。`, tone: 'on', retry: false };
  }
  return { text: '播放时将获取本曲的 Mining 云端音频。', tone: 'plain', retry: false };
}
