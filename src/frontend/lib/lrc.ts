import type { LyricLine, PlaySource, TrackLyric } from '../api/types';

export interface DisplayLine extends LyricLine {
  translation?: string;
  estimated?: boolean;
}

/** 把 BFF 返回的原文和译文按时间对齐成一行一组，空行去掉 */
export function displayLines(lyric: TrackLyric | null, allowWords = true): DisplayLine[] {
  if (!lyric) return [];
  const tr = new Map((lyric.translatedLines ?? []).map((l) => [l.timeMs, l.text]));
  return lyric.lines
    .filter((l) => l.text.trim())
    .map((l) => {
      const line = l.words && !allowWords ? { timeMs: l.timeMs, text: l.text } : l;
      const translation = tr.get(line.timeMs);
      return translation && translation !== line.text ? { ...line, translation } : line;
    });
}

/** 没有时间轴（全为 0）时当作纯文本歌词 */
export const isUnsynced = (lines: LyricLine[]) => lines.length > 1 && lines.every((l) => l.timeMs === 0);

/** 当前时间对应的歌词行下标 */
export function activeLineIndex(lines: LyricLine[], timeMs: number): number {
  let lo = 0;
  let hi = lines.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].timeMs <= timeMs) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}

/** 歌词开头的署名行：「作词：某人」「Composer: xxx」 */
const CREDIT = /^\s*(作词|作曲|编曲|制作人?|监制|混音|母带|录音|和声|吉他|贝斯|鼓|键盘|弦乐|出品|发行|统筹|策划|OP|SP|Lyrics?|Lyricist|Composer|Composed by|Arranger|Arranged by|Producer|Produced by|Mix(?:ing)?|Master(?:ing)?)\s*[:：]\s*(.+)$/i;

export interface Credit {
  role: string;
  name: string;
}

/**
 * 把开头连着的署名行拆出来单独排（歌名下面一行小字），不占歌词的位置、不跟着高亮。
 * 只拆开头那一段：唱到一半出现的「xx：」可能就是歌词本身
 */
export function splitCredits(lines: DisplayLine[]): { credits: Credit[]; lines: DisplayLine[] } {
  const credits: Credit[] = [];
  let i = 0;
  for (; i < lines.length; i++) {
    const m = CREDIT.exec(lines[i].text);
    if (!m) break;
    credits.push({ role: m[1], name: m[2].trim() });
  }
  // 整首都像署名（极少见）就当没拆
  if (i === lines.length) return { credits: [], lines };
  return { credits, lines: credits.length ? lines.slice(i) : lines };
}

/** 替代录音、试听片段和明显的时长差异都不能保证与目录歌词共用逐词时间轴。 */
export function canUseWordTiming(
  source: { resolvedVia: PlaySource['resolvedVia'] | null; catalogFileMatch?: boolean; preview: boolean; duration: number },
  catalogMs: number,
): boolean {
  const sameRecording = source.resolvedVia === 'primary' || (source.resolvedVia === 'unblock' && source.catalogFileMatch === true);
  if (!sameRecording || source.preview || !(catalogMs > 0 && source.duration > 0)) return false;
  const tolerance = Math.max(2000, Math.min(5000, catalogMs * 0.02));
  return Math.abs(source.duration - catalogMs) <= tolerance;
}

/**
 * 当前这句唱到哪儿了（0~1），给逐字点亮用。只有整句的时间，按字数估一个演唱时长：
 * 一句唱完通常比到下一句的间隔短（句尾拖音、间奏），所以取两者较小的那个
 */
export function lineProgress(lines: LyricLine[], i: number, timeMs: number): number {
  const line = lines[i];
  if (!line) return 0;
  const next = lines[i + 1]?.timeMs ?? line.timeMs + 6000;
  const sung = [...line.text].length * 290 + 500;
  const span = Math.max(400, Math.min(next - line.timeMs, sung));
  return Math.min(1, Math.max(0, (timeMs - line.timeMs) / span));
}

// Estimate untimed lines using the surrounding sung-unit rate. Leave the API's source words intact.
export function fillUntimedLines(lines: DisplayLine[]): DisplayLine[] {
  if (isUnsynced(lines)) return lines;
  const units = lines.map(line => line.text.match(/[\p{Script=Latin}\p{M}\d]+(?:['’][\p{Script=Latin}\p{M}]+)*|[^\s\p{P}\p{S}]|[\s\p{P}\p{S}]+/gu) ?? []);
  const weights = units.map(parts => parts.map(part => {
    if (/^[\s\p{P}\p{S}]+$/u.test(part)) return 0;
    if (/^\p{Script=Latin}/u.test(part)) return Math.max(1, part.match(/[aeiouy]+/gi)?.length ?? 1);
    return 1;
  }));
  const counts = weights.map(row => row.reduce((a, b) => a + b, 0));
  return lines.map((line, index) => {
    if (line.words?.length || !counts[index] || (index > 0 && line.timeMs <= lines[index - 1].timeMs)) return line;
    const rates: number[] = [];
    for (let i = Math.max(0, index - 4); i < Math.min(index + 5, lines.length - 1); i++) {
      const rate = (lines[i + 1].timeMs - lines[i].timeMs) / counts[i];
      if (rate >= 90 && rate <= 750) rates.push(rate);
    }
    rates.sort((a, b) => a - b);
    const beat = rates[Math.floor(rates.length / 2)] ?? 300;
    const next = lines[index + 1]?.timeMs ?? Infinity;
    if (next <= line.timeMs) return line;
    const span = Math.min(next - line.timeMs, Math.max(400, beat * counts[index] * 1.25));
    let weight = 0;
    const words = units[index].map((text, i) => {
      const startMs = line.timeMs + Math.round(span * weight / counts[index]);
      weight += weights[index][i];
      return { text, startMs, endMs: line.timeMs + Math.round(span * weight / counts[index]) };
    });
    return { ...line, estimated: true, words };
  });
}

/** 源文件里的一个词段已唱过多少。零时长标点在标记时刻亮起。 */
export function wordProgress(word: NonNullable<LyricLine['words']>[number], timeMs: number): number {
  if (timeMs < word.startMs) return 0;
  if (timeMs >= word.endMs) return 1;
  return (timeMs - word.startMs) / (word.endMs - word.startMs);
}
