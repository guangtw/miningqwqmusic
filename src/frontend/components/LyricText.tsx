import type { ReactNode } from 'react';
import { wordProgress, type DisplayLine } from '../lib/lrc';

function lyricText(text: string, words: DisplayLine['words']) {
  return words?.length ? words.map((word, i) => <span key={i}>{word.text}</span>) : text;
}

export function LyricText({ line, children }: { line: DisplayLine; children?: ReactNode }) {
  return <>
    {lyricText(line.text, line.words)}
    {children}
    {line.translation && <small>{lyricText(line.translation, line.translationWords)}</small>}
  </>;
}

function paintWords(row: Element, words: NonNullable<DisplayLine['words']>, timeMs: number) {
  for (let i = 0; i < words.length; i++) {
    const word = row.children[i] as HTMLElement | undefined;
    if (!word) return;
    const fill = (wordProgress(words[i], timeMs) * 100).toFixed(1) + '%';
    if (word.style.getPropertyValue('--p') !== fill) word.style.setProperty('--p', fill);
  }
}

export function paintLyricProgress(row: Element | null | undefined, line: DisplayLine | undefined, timeMs: number) {
  if (!row || !line) return;
  if (line.words?.length) paintWords(row, line.words, timeMs);
  if (line.translationWords?.length) {
    const translation = row.querySelector('small');
    if (translation) paintWords(translation, line.translationWords, timeMs);
  }
}
