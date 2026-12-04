import { useSyncExternalStore } from 'react';
import { getSettings, subscribeSettings } from '../lib/settings';
import { useStore } from '../lib/store';
import { uiStore } from '../player/ui';
import { Icon } from './Icon';
import { setNowPlayingMode } from './PlayerBar';

/**
 * 正在播放页的两种样子：普通唱机、沉浸舞台。平级的一对，两边放在同一个位置、长得一样，
 * 一块滑块停在当前那一边。「沉浸」前面的小圆是这首歌的封面，用细点阵画出来——就是舞台上那片细沙的样子。
 */
export function ModeSwitch({ cover, className = '' }: { cover?: string; className?: string }) {
  const saved = useSyncExternalStore(subscribeSettings, () => getSettings().npMode, () => 'classic' as const);
  // 舞台还在后面搭的时候滑块先滑过去：点下去立刻有回应，不等那几百毫秒
  const prep = useStore(uiStore, (s) => s.npPrep);
  const mode = prep ? 'immersive' : saved;
  return (
    <div className={`mode-switch ${className}`} role="group" aria-label="正在播放页样式" data-mode={mode}>
      <span className="ms-thumb" aria-hidden="true" />
      <button type="button" aria-pressed={mode === 'classic'} onClick={() => setNowPlayingMode('classic')} title="普通唱机">
        <Icon name="disc" size={15} />
        普通
      </button>
      <button type="button" aria-pressed={mode === 'immersive'} onClick={() => setNowPlayingMode('immersive')} title="沉浸舞台">
        <span className="ms-sand" aria-hidden="true" style={cover ? { backgroundImage: `url("${cover}")` } : undefined} />
        沉浸
      </button>
    </div>
  );
}
