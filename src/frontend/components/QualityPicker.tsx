import type { PlayQualityLevel } from '../api';
import { miningOption, qualities, qualityOf, qualityTiers, type QualityOption, type SoundChoice } from '../config/site';
import { QualityMark } from './QualityMark';

interface Props {
  /** 当前选择：一档音源，或 Mining */
  value: SoundChoice;
  onPick: (choice: SoundChoice) => void;
  /** 这首歌有哪些音质；null = 不知道（没在放歌或还没查到），全部按可选显示 */
  available?: PlayQualityLevel[] | null;
  /** 选了这首没有的音质时，后端实际会给哪一档 */
  fallback?: Partial<Record<PlayQualityLevel, PlayQualityLevel>> | null;
  /** 当前播放响应的档位，优先于曲库对所选档位的回退预估。 */
  actualLevel?: PlayQualityLevel | null;
  /** Mining 在这台设备上用不了时的说明（没有核、浏览器不支持） */
  miningNote?: string | null;
}

const labelOf = (k: PlayQualityLevel) => qualityOf(k).label;
/** Mining 请求的音源就是 hires */
const sourceOf = (c: SoundChoice): PlayQualityLevel => (c === 'mining' ? 'hires' : c);

/**
 * 音质按三档排：常规是一排分段按钮，无损是两行卡片，本机声场是一张 Mining 卡。
 * Hi-Res 与 Mining 请求同一档音源，区别只在本机是否做声场处理。
 * 这首歌没有的音质仍可选（作为以后的偏好），但会注明这首实际按哪档放。
 */
export function QualityPicker({ value, onPick, available = null, fallback = null, actualLevel = null, miningNote = null }: Props) {
  const missing = (c: SoundChoice) => !!available && !available.includes(sourceOf(c));
  const note = (c: SoundChoice) => {
    const level = sourceOf(c);
    if (c === value && actualLevel) return actualLevel === level ? null : `本曲按「${labelOf(actualLevel)}」`;
    if (!missing(c)) return null;
    const f = fallback?.[level];
    return f ? `本曲按「${labelOf(f)}」` : '本曲没有';
  };
  const items = (tier: string): (QualityOption | typeof miningOption)[] =>
    tier === 'local' ? [miningOption] : qualities.filter((q) => q.tier === tier);

  return (
    <div className="qp" role="radiogroup" aria-label="音质">
      {qualityTiers.map((tier, ti) => (
        <section key={tier.key} className={`qp-sec qp-${tier.key}`} style={{ '--i': ti } as React.CSSProperties}>
          <div className="qp-tier mono">
            {tier.label}
            <span>{tier.note}</span>
          </div>
          <div className="qp-items">
            {items(tier.key).map((q) => {
              const spec = note(q.key) ?? (q.key === 'mining' ? miningNote : null) ?? q.spec;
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
