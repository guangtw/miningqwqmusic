import { catalogPlayback } from '../config/site';

export type MiningStatus = 'idle' | 'resolving' | 'ready' | 'unavailable';
export type SoundTone = 'plain' | 'on' | 'warn';

export function describeSound(mining: boolean, eq: boolean, state: MiningStatus, actual?: {
  detail?: string | null; loaded: boolean; miningEq: boolean | null; ordinaryEq: boolean; eqFailure: string | null;
}): {
  text: string; tone: SoundTone; retry: boolean;
} {
  if (!mining || (state === 'idle' && actual?.loaded)) {
    if (actual?.ordinaryEq) return { text: '智能均衡正在本机处理。', tone: 'on', retry: false };
    if (eq && actual?.eqFailure) return {
      text: '本机智能均衡暂不可用，当前播放原声。', tone: 'warn',
      retry: actual.eqFailure !== 'unsupported' && actual.eqFailure !== 'cors',
    };
    return { text: eq ? '播放时将启用智能均衡。' : '原声按音源原样播放。', tone: 'plain', retry: false };
  }
  if (!catalogPlayback) {
    if (state === 'ready') return { text: (actual?.miningEq ?? eq) ? 'Mining 声场和智能均衡已启用。' : 'Mining 声场已启用。', tone: 'on', retry: false };
    if (state === 'unavailable') {
      if (actual?.detail) return { text: actual.detail + '保留当前普通音质。', tone: 'warn', retry: false };
      const causes: Record<string, string> = { cors: '音源未能跨域解码', kernel: '声场卷积核不可用', unsupported: '设备不支持音频处理', suspended: '音频处理已挂起', worklet: '音频处理模块不可用' };
      const cause = causes[actual?.eqFailure ?? ''] ?? '本机处理未能启动';
      return { text: `${cause}，Mining 未生效。${actual?.loaded ? '保留当前普通音质。' : ''}`, tone: 'warn', retry: true };
    }
    return { text: state === 'resolving' ? '等待本机声场开始播放。' : '播放时将启用本机声场。', tone: 'plain', retry: false };
  }
  const retained = !actual?.loaded ? '' : actual.miningEq === null
    ? (actual.ordinaryEq ? '保留当前音质和本机智能均衡。' : '保留当前普通音质。')
    : (actual.miningEq ? '保留当前带智能均衡的 Mining 音频。' : '保留当前未加智能均衡的 Mining 音频。');
  if (state === 'unavailable') return { text: `${actual?.detail ?? '本曲所选的 Mining 云端音频暂不可用。'}${retained}`, tone: 'warn', retry: true };
  if (state === 'resolving') return { text: `正准备 Mining 云端音频，最多等待 45 秒。${retained}`, tone: 'plain', retry: false };
  if (state === 'ready') {
    const name = eq ? 'Mining 声场 + 智能均衡' : 'Mining 声场';
    return { text: `${name}已在云端渲染。`, tone: 'on', retry: false };
  }
  return { text: '播放时将获取本曲的 Mining 云端音频。', tone: 'plain', retry: false };
}
