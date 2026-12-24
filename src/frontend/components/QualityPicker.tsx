import type { PlayQualityLevel } from '../api';
import { miningAvailable, miningOption, qualities, qualityOf, qualityTiers, type QualityOption, type SoundChoice } from '../config/site';
import { QualityMark } from './QualityMark';
import { uiStore } from '../player/ui';
import { Icon } from './Icon';

interface Props {
  /** 当前选择：一档音源，或 Mining */
  value: SoundChoice;
  onPick: (choice: SoundChoice) => void;
  onInspect?: () => void;
  /** 这首歌有哪些音质；null = 不知道（没在放歌或还没查到），全部按可选显示 */
  available?: PlayQualityLevel[] | null;
  /** 选了这首没有的音质时，后端实际会给哪一档 */
  fallback?: Partial<Record<PlayQualityLevel, PlayQualityLevel>> | null;
  /** 当前播放响应的档位，优先于曲库对所选档位的回退预估。 */
  actualLevel?: PlayQualityLevel | null;
  /** 本曲的 Mining 云端音频状态 */
  miningNote?: string | null;
}

const labelOf = (k: PlayQualityLevel) => qualityOf(k).label;
export function QualityPicker({ value, onPick, onInspect, available = null, fallback = null, actualLevel = null, miningNote = null }: Props) {
  const missing = (c: SoundChoice) => c !== 'mining' && !!available && !available.includes(c);
  const note = (c: SoundChoice) => {
    if (c === 'mining') return miningNote;
    const level = c;
    if (c === value && actualLevel) return actualLevel === level ? null : `本曲按「${labelOf(actualLevel)}」`;
    if (!missing(c)) return null;
    const f = fallback?.[level];
    return f ? `本曲按「${labelOf(f)}」` : '本曲没有';
  };
  const items = (tier: string): (QualityOption | typeof miningOption)[] =>
    tier === 'local' ? [miningOption] : qualities.filter((q) => q.tier === tier);

  return (
    <div className="qp" role="radiogroup" aria-label="音质">
      {qualityTiers.filter(tier => tier.key !== 'local' || miningAvailable).map((tier, ti) => (
        <section key={tier.key} className={`qp-sec qp-${tier.key}`} style={{ '--i': ti } as React.CSSProperties}>
          <div className="qp-tier mono">
            {tier.label}
            <span>{tier.note}</span>
            {tier.key === 'local' && (
              <button type="button" className="mining-link" aria-haspopup="dialog" onClick={() => {
                onInspect?.();
                uiStore.set({ miningInfo: true });
              }}>
                {value === 'mining' ? '实时频谱' : '了解 Mining'} <Icon name="right" size={13} />
              </button>
            )}
          </div>
          <div className="qp-items">
            {items(tier.key).map((q) => {
              const spec = note(q.key) ?? q.spec;
              return (
                <button
                  key={q.key}
                  role="radio"
                  aria-checked={q.key === value}
                  className={`qp-item ${q.key === value ? 'on' : ''} ${missing(q.key) ? 'missing' : ''} ${q.mark ? `kind-${q.mark.kind}` : ''}`}
                  onClick={() => onPick(q.key)}
                  title={spec !== q.spec ? spec : undefined}
                >
                  {tier.key !== 'standard' && <QualityMark option={q} />}
                  <span className="qp-name">{q.label}</span>
                  <span className="qp-spec mono">{spec}</span>
                </button>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
}
