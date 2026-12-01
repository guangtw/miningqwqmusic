import { useSyncExternalStore } from 'react';
import { getSettings, subscribeSettings } from '../lib/settings';
import { describeSound } from '../lib/soundStatus';
import { useStore } from '../lib/store';
import { currentTrack, playerStore, retrySound, setEq, soundTargets } from '../player/player';
import { dspSupported, soundStore } from '../player/sound/engine';

/** 智能均衡开关。独立偏好：切音源档、切 Mining 都不改它，切它也不重取音源 */
export function EqSwitch({ compact = false }: { compact?: boolean }) {
  const on = useSyncExternalStore(subscribeSettings, () => getSettings().eq, () => getSettings().eq);
  return (
    <div className={`q-eq ${compact ? 'compact' : ''}`}>
      <span>
        <b>智能均衡</b>
        <small>{compact ? '跟着歌实时微调人声、低频与空气感' : '跟着歌实时微调人声清晰度、低频和高频空气感。独立开关，换音质不受影响。'}</small>
      </span>
      <button type="button" role="switch" aria-checked={on} aria-label="智能均衡" className={`switch ${on ? 'on' : ''}`} onClick={() => setEq(!on)}>
        <i />
      </button>
    </div>
  );
}

/** 本机处理现在的状态一句话；需要时给个重试 */
export function SoundStatus() {
  useSyncExternalStore(subscribeSettings, () => getSettings(), () => getSettings());
  const state = useStore(soundStore, (s) => s);
  const loaded = useStore(playerStore, (s) => !!currentTrack(s));
  const d = describeSound(soundTargets(), state, { loaded, supported: dspSupported() });
  return (
    <p className={`q-sound tone-${d.tone}`} role="status">
      <i aria-hidden="true" />
      <span>{d.text}</span>
      {d.retry && (
        <button type="button" className="link" onClick={retrySound}>
          重试
        </button>
      )}
    </p>
  );
}
