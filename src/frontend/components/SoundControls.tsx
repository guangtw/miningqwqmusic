import { useSyncExternalStore } from 'react';
import { getSettings, subscribeSettings } from '../lib/settings';
import { miningAvailable, catalogPlayback } from '../config/site';
import { describeSound } from '../lib/soundStatus';
import { useStore } from '../lib/store';
import { soundStore } from '../player/sound/engine';
import { audioSource, playerStore, retrySound, setEq } from '../player/player';

export function EqSwitch({ compact = false }: { compact?: boolean }) {
  const on = useSyncExternalStore(subscribeSettings, () => getSettings().eq, () => getSettings().eq);
  return (
    <div className={`q-eq ${compact ? 'compact' : ''}`}>
      <span>
        <b>智能均衡</b>
        <small>{!miningAvailable ? '在前台播放时均衡当前音源。' : catalogPlayback ? '普通音质在本机均衡，Mining 使用云端均衡版本。' : '可单独开启，也可与 Mining 声场一起使用。'}</small>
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
  const detail = useStore(playerStore, (s) => s.miningDetail);
  const nativeEq = useStore(playerStore, (s) => s.nativeEq);
  const activeMiningEq = useStore(playerStore, (s) => s.activeMiningEq);
  const dsp = useStore(soundStore, (s) => s);
  const d = describeSound(settings.sound === 'mining' && settings.quality === 'hires', settings.eq, mining, {
    detail, loaded: !!audioSource(), miningEq: activeMiningEq, ordinaryEq: nativeEq ?? (dsp.dsp === 'on' && dsp.eq), eqFailure: dsp.failure,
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
