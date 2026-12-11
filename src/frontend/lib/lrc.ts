import { sourceWords } from '../../lib/lyrics';
import type { LyricLine, PlaySource, TrackLyric } from '../api/types';

export interface DisplayLine extends LyricLine {
  translation?: string;
  translationWords?: LyricLine['words'];
}

/** 原文和译文各自使用来源提供的时间轴。 */
export function displayLines(lyric: TrackLyric | null, allowWords = true): DisplayLine[] {
  if (!lyric) return [];
  const translations = new Map((lyric.translatedLines ?? []).map(line => [line.timeMs, line]));
  return lyric.lines.filter(line => line.text.trim()).map(line => {
    const translation = translations.get(line.timeMs);
    const result: DisplayLine = { timeMs: line.timeMs, text: line.text };
    const words = allowWords ? sourceWords(line) : undefined;
    if (words) result.words = words;
    if (translation && translation.text !== line.text) {
      result.translation = translation.text;
      const timed = allowWords ? sourceWords(translation) : undefined;
      if (timed) result.translationWords = timed;
    }
    return result;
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

/** 源文件里的一个词段已唱过多少。零时长标点在标记时刻亮起。 */
export function wordProgress(word: NonNullable<LyricLine['words']>[number], timeMs: number): number {
  if (timeMs < word.startMs) return 0;
  if (timeMs >= word.endMs) return 1;
  return (timeMs - word.startMs) / (word.endMs - word.startMs);
}
