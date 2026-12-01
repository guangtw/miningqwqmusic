import type { SoundState } from '../player/sound/engine';

export type SoundTone = 'plain' | 'on' | 'warn';

/** 本机处理现在是什么状态，给音质面板、设置页用的一句话 */
export function describeSound(
  targets: { mining: boolean; eq: boolean },
  state: SoundState,
  ctx: { loaded: boolean; supported: boolean },
): { text: string; tone: SoundTone; retry: boolean } {
  const wanted = targets.mining || targets.eq;
  const kernelDown = ['missing', 'mismatch', 'unverifiable', 'error'].includes(state.kernels);
  if (!wanted) return { text: '原声：不经本机处理，按音源原样播放。', tone: 'plain', retry: false };
  if (!ctx.supported) return { text: '这个浏览器不支持本机音效，按原声播放。', tone: 'warn', retry: false };
  if (state.dsp === 'starting') return { text: '正在启动本机音效…', tone: 'plain', retry: false };
  if (state.dsp === 'on') {
    if (targets.mining && !state.mining) {
      return { text: targets.eq ? 'Mining 声场暂不可用，现在是原声 + 智能均衡。' : 'Mining 声场暂不可用，现在按原声播放。', tone: 'warn', retry: false };
    }
    const parts = [state.mining && 'Mining 声场', state.eq && '智能均衡'].filter(Boolean);
    return { text: `${parts.join(' + ')}：正在这台设备上处理。`, tone: 'on', retry: false };
  }
  switch (state.failure) {
    case 'cors': return { text: '这首的音源不允许本机处理，按原声播放。', tone: 'warn', retry: false };
    case 'suspended': return { text: '浏览器没让本机音效启动，先按原声播放。', tone: 'warn', retry: true };
    case 'unsupported': return { text: '这个浏览器不支持本机音效，按原声播放。', tone: 'warn', retry: false };
    case 'worklet':
    case 'error': return { text: '本机音效没能启动，先按原声播放。', tone: 'warn', retry: true };
    default:
      if (targets.mining && kernelDown) return { text: 'Mining 声场在这台设备上暂不可用。', tone: 'warn', retry: false };
      return { text: ctx.loaded ? '开始播放后在这台设备上处理。' : '播放时在这台设备上处理。', tone: 'plain', retry: false };
  }
}

/** Mining 卡片上的说明：用不了的时候替换规格行 */
export function miningUnavailable(state: SoundState, supported: boolean): string | null {
  if (!supported) return '这个浏览器用不了';
  if (['missing', 'mismatch', 'unverifiable', 'error'].includes(state.kernels)) return '这台设备暂不可用';
  return null;
}
