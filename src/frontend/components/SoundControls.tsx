import { useSyncExternalStore } from 'react';
import { getSettings, subscribeSettings } from '../lib/settings';
import { describeSound } from '../lib/soundStatus';
import { useStore } from '../lib/store';
import { playerStore, retrySound, setEq } from '../player/player';

export function EqSwitch({ compact = false }: { compact?: boolean }) {
  const on = useSyncExternalStore(subscribeSettings, () => getSettings().eq, () => getSettings().eq);
  return (
    <div className={`q-eq ${compact ? 'compact' : ''}`}>
      <span>
        <b>智能均衡</b>
        <small>{compact ? '选用已在云端均衡的 Mining 音频' : '选用已在云端均衡的 Mining 音频。普通音质播放原声。'}</small>
      </span>
      <button type="button" role="switch" aria-checked={on} aria-label="智能均衡" className={`switch ${on ? 'on' : ''}`} onClick={() => setEq(!on)}>
        <i />
      </button>
    </div>
  );
}

export function SoundStatus() {
  const settings = useSyncExternalStore(subscribeSettings, getSettings, getSettings);
  const mining = useStore(playerStore, (s) => s.mining);
  const d = describeSound(settings.sound === 'mining' && settings.quality === 'hires', settings.eq, mining);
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
