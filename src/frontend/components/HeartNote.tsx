import { heartStore, type HeartOrigin } from '../lib/heartMode';
import { useStore } from '../lib/store';
import { Icon } from './Icon';

export function originText(o: HeartOrigin | undefined): string | null {
  if (!o) return null;
  if (o.kind === 'start') return '心动起点';
  if (o.kind === 'favorite') return '来自收藏';
  return o.seedName ? `和《${o.seedName}》相似` : '心动推荐';
}

/** 心动模式里这首歌的来历：起点、唱片架上的熟歌，或因为哪首歌发现的 */
export function HeartNote({ id, className = '' }: { id: string; className?: string }) {
  const origin = useStore(heartStore, (s) => (s.phase === 'off' ? undefined : s.origins[id]));
  const text = originText(origin);
  if (!text) return null;
  return (
    <span className={`heart-note ${origin?.kind === 'discovery' ? 'is-new' : ''} ${className}`} key={id}>
      {/* 只有「来自收藏」用爱心（那首确实是收藏）；起点和新发现用心动的脉搏线 */}
      <Icon name={origin?.kind === 'favorite' ? 'heartFill' : 'pulse'} size={12} />
      <span className="heart-note-t">{text}</span>
    </span>
  );
}
