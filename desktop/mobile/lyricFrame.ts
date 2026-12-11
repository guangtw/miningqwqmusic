import type { DisplayLine } from '../../src/frontend/lib/lrc';

export interface LyricStyle { size: number; ink: number; two: boolean; plate: boolean }
export interface Frame {
  line?: DisplayLine;
  /** 后面两句。页面在后台会被系统降频，换句由悬浮窗自己的时钟决定。 */
  following?: DisplayLine[];
  title: string; artist: string; status: string; position: number;
  locked: boolean; open: boolean; intro: boolean; above: boolean; style: LyricStyle;
}
export interface Shown {
  key: string;
  line: DisplayLine;
  second: string;
  /** 第二行是译文（跟主句同等重要）还是预告下一句 */
  next: boolean;
  /** 这一句唱到什么时候，没有下一句就不知道 */
  endMs?: number;
}

/** 间奏在歌词源里是一行省略号，悬浮在别的应用上会像坏掉的文字。 */
const readable = (text: string) => /^[.。…·\s]+$/.test(text) ? '♪' : text;

export function shownAt(frame: Frame, timeMs: number): Shown {
  const following = frame.following ?? [];
  let current = frame.line, rest = following;
  while (rest.length && rest[0].timeMs <= timeMs) { current = rest[0]; rest = rest.slice(1); }
  if (!current) return {
    key: 'title:' + frame.title, line: { timeMs: 0, text: frame.title }, second: frame.artist, next: false, endMs: rest[0]?.timeMs,
  };
  const { translation, ...line } = current;
  const text = readable(line.text);
  return {
    key: line.timeMs + ':' + line.text,
    line: text === line.text ? line : { timeMs: line.timeMs, text },
    second: translation || (rest[0] ? readable(rest[0].text) : ''),
    next: !translation,
    endMs: rest[0]?.timeMs,
  };
}

/**
 * 一行放不下时横向走字，返回向左移动的像素。
 * 有逐字时间就让正在唱的字留在中间；只有行时间就在这一句的时长里匀速走完，首尾各停一会儿。
 */
export function lyricShift(
  { overflow, view, sungX }: { overflow: number; view: number; sungX?: number },
  { startMs, endMs }: { startMs: number; endMs?: number },
  timeMs: number,
): number {
  if (overflow <= 0) return 0;
  if (sungX !== undefined) return Math.min(overflow, Math.max(0, sungX - view / 2));
  const span = Math.max(1200, (endMs ?? startMs + 6000) - startMs);
  const hold = span * 0.18;
  const progress = (timeMs - startMs - hold) / (span - hold * 2);
  return overflow * Math.min(1, Math.max(0, progress));
}
