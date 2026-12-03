import { useSyncExternalStore } from 'react';
import { getSettings, subscribeSettings } from '../lib/settings';
import { describeSound } from '../lib/soundStatus';
import { useStore } from '../lib/store';
import { audioSource, playerStore, retrySound } from '../player/player';

export function SoundStatus() {
  const settings = useSyncExternalStore(subscribeSettings, getSettings, getSettings);
  const mining = useStore(playerStore, (s) => s.mining);
  const detail = useStore(playerStore, (s) => s.miningDetail);
  const activeMiningEq = useStore(playerStore, (s) => s.activeMiningEq);
  const d = describeSound(settings.sound === 'mining' && settings.quality === 'hires', settings.eq, mining, {
    detail, loaded: !!audioSource(), miningEq: activeMiningEq,
  });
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
