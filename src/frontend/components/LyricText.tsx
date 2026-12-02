import type { ReactNode } from 'react';
import { wordProgress, type DisplayLine } from '../lib/lrc';

export function LyricText({ line, nextMs, children }: { line: DisplayLine; nextMs?: number; children?: ReactNode }) {
  const words = line.words;
  return (
    <>
      {words?.length ? words.map((word, i) => <span key={i}>{word.text}</span>) : <span key="line">{line.text}</span>}
      {!words?.length && nextMs !== undefined && nextMs > line.timeMs && <i className="lyric-time" aria-hidden="true" />}
      {children}
      {line.translation && <small>{words?.length ? <span>{line.translation}</span> : line.translation}</small>}
    </>
  );
}

const glyphCounts = new WeakMap<NonNullable<DisplayLine['words']>, number[]>();

function setFill(element: HTMLElement, fraction: number) {
  const fill = (fraction * 100).toFixed(1) + '%';
  if (element.style.getPropertyValue('--p') !== fill) element.style.setProperty('--p', fill);
}

/** 原文按词时间点亮，译文按原文已唱过的字数等比点亮。只改当前行的文字。 */
export function paintLyricProgress(row: Element | null | undefined, line: DisplayLine | undefined, nextMs: number | undefined, timeMs: number) {
  if (!row || !line) return;
  if (!line.words?.length) {
    const marker = row.querySelector<HTMLElement>('.lyric-time');
    if (marker && nextMs !== undefined && nextMs > line.timeMs) {
      setFill(marker, Math.min(1, Math.max(0, (timeMs - line.timeMs) / (nextMs - line.timeMs))));
    }
    return;
  }
  const words = line.words;
  let counts = glyphCounts.get(words);
  if (!counts) {
    counts = words.map(word => [...word.text].length);
    glyphCounts.set(words, counts);
  }
  let sung = 0;
  let total = 0;
  for (let i = 0; i < words.length; i++) {
    const progress = wordProgress(words[i], timeMs);
    const word = row.children[i] as HTMLElement | undefined;
    if (!word) return;
    setFill(word, progress);
    sung += counts[i] * progress;
    total += counts[i];
  }
  const translation = line.translation && row.querySelector<HTMLElement>('small > span');
  if (translation && total) setFill(translation, sung / total);
}
