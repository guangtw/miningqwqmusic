import { useStore } from '../lib/store';
import { currentTrack, playerStore } from '../player/player';
import { Cover } from './Cover';
import { Equalizer } from './Equalizer';
import { Icon } from './Icon';

interface Props {
  id: string;
  title: string;
  sub?: string;
  coverUrl?: string;
  index: number;
  onPlay: () => void;
}

/** 首页上的一首歌：小封面 + 歌名、歌手，点一下就放。正在放的那首封面上换成跳动的小柱 */
export function MiniTrack({ id, title, sub, coverUrl, index, onPlay }: Props) {
  const current = useStore(playerStore, (s) => currentTrack(s)?.id === id);
  const playing = useStore(playerStore, (s) => s.playing);
  return (
    <button type="button" className={`mini-track reveal ${current ? 'current' : ''}`} style={{ '--i': index } as React.CSSProperties} onClick={onPlay}>
      <span className="mini-track-art">
        <Cover src={coverUrl} alt="" size={120} />
        <span className="mini-track-hint" aria-hidden="true">
          {current ? <Equalizer playing={playing} /> : <Icon name="play" />}
        </span>
      </span>
      <span className="mini-track-text">
        <b>{title}</b>
        {sub && <span>{sub}</span>}
      </span>
    </button>
  );
}
