import { parseLyric } from "@/src/lib/lyrics";
import type { LyricLine, LyricWord } from "@/src/types/music";

type Stream = { lines: LyricLine[]; credits: LyricLine[] };
const MAX_LINE_DRIFT_MS = 1000;

function offsetOf(raw: string) {
  const match = /^\s*\[offset:\s*([+-]?\d+)\s*\]\s*$/im.exec(raw);
  const ms = Number(match?.[1]);
  return Number.isSafeInteger(ms) ? ms : 0;
}

// NetEase's JSON preamble describes the credits. Its own presentation times
// can overlap the opening vocal; keep it at the head of the readable lyrics.
function creditOf(row: string): LyricLine | undefined {
  try {
    const credit = JSON.parse(row);
    if (!Number.isSafeInteger(credit?.t) || !Array.isArray(credit.c)) return;
    const text = credit.c.map((p: { tx?: unknown } | null) => typeof p?.tx === "string" ? p.tx : "").join("").trim();
    if (text) return { timeMs: 0, text };
  } catch { /* Ignore malformed metadata. */ }
}

function timedLine(row: string, offset: number): LyricLine | undefined {
  const header = /^\[(\d+),(\d+)\]/.exec(row);
  if (!header) return;
  const start = Number(header[1]);
  const end = start + Number(header[2]);
  const body = row.slice(header[0].length);
  const markers = [...body.matchAll(/\((\d+),(\d+),\d+\)/g)];
  if (!Number.isSafeInteger(end) || markers[0]?.index !== 0) return;

  const words: LyricWord[] = [];
  let previousEnd = start;
  for (const [i, marker] of markers.entries()) {
    const from = Number(marker[1]);
    const to = from + Number(marker[2]);
    const text = body.slice(marker.index! + marker[0].length, markers[i + 1]?.index);
    if (from < previousEnd || to > end || !Number.isSafeInteger(to - offset) || /\(\s*-?\d+\s*,/.test(text)) return;
    if (text) words.push({ text, startMs: Math.max(0, from - offset), endMs: Math.max(0, to - offset) });
    previousEnd = to;
  }
  const text = words.map(word => word.text).join("");
  if (text.trim()) return { timeMs: Math.max(0, start - offset), text, words };
}

function parseStream(raw: string, format: "lrc" | "yrc"): Stream {
  const offset = offsetOf(raw);
  const lines: LyricLine[] = [];
  const credits = new Map<string, LyricLine>();
  for (const source of raw.split(/\r?\n/)) {
    const row = source.trim();
    if (row.startsWith("{")) {
      const credit = creditOf(row);
      if (credit) credits.set(credit.text, credit);
    } else if (format === "yrc") {
      const line = timedLine(row, offset);
      if (line) lines.push(line);
    } else {
      const stamps = /^((?:\[\d{2}:\d{2}(?:\.\d{1,3})?\])+)(.*)$/.exec(row);
      // A compressed refrain carries several leading timestamps and one text.
      const expanded = stamps ? stamps[1].match(/\[[^\]]+\]/g)!.map(stamp => stamp + stamps[2]).join("\n") : row;
      for (const line of parseLyric(expanded)) lines.push({ ...line, timeMs: Math.max(0, line.timeMs - offset) });
    }
  }
  return { lines: lines.sort((a, b) => a.timeMs - b.timeMs), credits: [...credits.values()] };
}

function comparableText(text: string) {
  return text.normalize("NFKC").toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/\p{P}/gu, mark => mark === "'" || mark === "-" ? mark : " ")
    .replace(/\s+/g, " ")
    .replace(/(?<=\p{Script=Han}) (?=\p{Script=Han})/gu, "")
    .trim();
}

function groupByText(lines: LyricLine[], key: (text: string) => string) {
  const groups = new Map<string, LyricLine[]>();
  for (const line of lines) {
    const text = key(line.text);
    const group = groups.get(text);
    if (group) group.push(line);
    else groups.set(text, [line]);
  }
  return groups;
}

function firstAtOrAfter(lines: LyricLine[], timeMs: number) {
  let lo = 0;
  let hi = lines.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (lines[mid].timeMs < timeMs) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function uniqueNear(group: LyricLine[] | undefined, timeMs: number, windowMs: number) {
  if (!group) return;
  const lo = firstAtOrAfter(group, timeMs - windowMs);
  const found = group[lo];
  if (found && found.timeMs <= timeMs + windowMs && !(group[lo + 1]?.timeMs <= timeMs + windowMs)) return found;
}

function findMatchingLine(lines: LyricLine[]) {
  const exact = groupByText(lines, text => text);
  const comparable = groupByText(lines, comparableText);
  return ({ text, timeMs }: LyricLine) => {
    const close = uniqueNear(exact.get(text), timeMs, 350);
    if (close) return close;
    const key = comparableText(text);
    if (!key) return;
    const group = comparable.get(key);
    // Prefer the original window so nearby repeated lines can keep their own timings.
    return uniqueNear(group, timeMs, 350) ?? uniqueNear(group, timeMs, MAX_LINE_DRIFT_MS);
  };
}

// A source YRC phrase can cover several short rows in the plain lyrics.
function splitAtWordBoundaries(timed: LyricLine, legacy: LyricLine[], start: number) {
  const words = timed.words!;
  const fragments: LyricLine[] = [];
  let fragmentStart = 0;
  let text = "";
  for (const [i, word] of words.entries()) {
    const lineIndex = start + fragments.length;
    const target = legacy[lineIndex];
    if (!target || target.words || target.timeMs <= (legacy[lineIndex - 1]?.timeMs ?? -1)
      || target.timeMs >= (legacy[lineIndex + 1]?.timeMs ?? Infinity)) return;
    text += word.text;
    const actual = comparableText(text);
    const expected = comparableText(target.text);
    if (!expected || !expected.startsWith(actual)) return;
    const following = words[i + 1];
    if (actual !== expected || (following && !comparableText(following.text))) continue;

    const timeMs = fragmentStart === 0 ? timed.timeMs : words[fragmentStart].startMs;
    if (Math.abs(timeMs - target.timeMs) > MAX_LINE_DRIFT_MS
      || timeMs <= (fragments.at(-1)?.timeMs ?? -1)) return;
    fragments.push({ timeMs, text: text.trim(), words: words.slice(fragmentStart, i + 1) });
    fragmentStart = i + 1;
    text = "";
  }
  if (fragmentStart === words.length && fragments.length > 1) return fragments;
}

function attachSplitTimings(lines: LyricLine[], timedLines: LyricLine[]) {
  const used = new Set(lines);
  const matches: { start: number; fragments: LyricLine[] }[] = [];
  const claims = new Map<number, number>();
  for (const timed of timedLines) {
    if (!timed.words || used.has(timed)) continue;
    const first = firstAtOrAfter(lines, timed.timeMs - MAX_LINE_DRIFT_MS);
    const candidates = [];
    for (let start = first; start < lines.length && lines[start].timeMs <= timed.timeMs + MAX_LINE_DRIFT_MS; start++) {
      const fragments = splitAtWordBoundaries(timed, lines, start);
      if (fragments) candidates.push({ start, fragments });
    }
    // An ambiguous YRC occurrence cannot claim any rows for another match.
    for (const { start, fragments } of candidates) {
      for (const i of fragments.keys()) claims.set(start + i, (claims.get(start + i) ?? 0) + 1);
    }
    if (candidates.length === 1) matches.push(candidates[0]);
  }
  for (const { start, fragments } of matches) {
    const end = start + fragments.length;
    if (fragments.some((_, i) => claims.get(start + i) !== 1)
      || fragments[0].timeMs <= (lines[start - 1]?.timeMs ?? -1)
      || fragments.at(-1)!.timeMs >= (lines[end]?.timeMs ?? Infinity)) continue;
    lines.splice(start, fragments.length, ...fragments);
  }
}

export function neteaseLyricTimeline(base: string, yrc: string) {
  const legacy = parseStream(base, "lrc");
  const retimed = new Map<number, number>();
  if (!yrc) return { lines: [...legacy.credits, ...legacy.lines], retimed };
  const timed = parseStream(yrc, "yrc");
  const findTimed = findMatchingLine(timed.lines);
  const findLegacy = findMatchingLine(legacy.lines);
  const proposed = legacy.lines.map((line, i, original) => {
    const candidate = findTimed(line);
    // Match in both directions so a repeated refrain cannot reuse a different occurrence.
    if (!candidate || findLegacy(candidate) !== line) return line;
    const prev = original[i - 1]?.timeMs ?? -1;
    const next = original[i + 1]?.timeMs ?? Infinity;
    if (line.timeMs === prev || line.timeMs === next || candidate.timeMs <= prev || candidate.timeMs >= next) return line;
    return candidate;
  });
  const lines = legacy.lines.length ? proposed.map((line, i) => {
    // Check the final neighbouring candidates too: two small independent
    // timestamp corrections could otherwise reverse adjacent lyric rows.
    if (!line.words || line.timeMs <= (proposed[i - 1]?.timeMs ?? -1)
      || line.timeMs >= (proposed[i + 1]?.timeMs ?? Infinity)) return legacy.lines[i];
    return line;
  }) : timed.lines;
  if (legacy.lines.length) {
    attachSplitTimings(lines, timed.lines);
    for (const [i, line] of lines.entries()) {
      if (line.words) retimed.set(legacy.lines[i].timeMs, line.timeMs);
    }
  }
  const credits = [...legacy.credits];
  if (!legacy.lines.length || retimed.size) {
    const existing = new Set([...credits, ...legacy.lines].map(line => line.text));
    credits.push(...timed.credits.filter(credit => !existing.has(credit.text)));
  }
  return { lines: [...credits, ...lines], retimed };
}

/** Legacy companions share LRC timestamps; the ytlrc/yromalrc companions already use the YRC timeline. */
export function companionLyrics(raw: string, retimed?: Map<number, number>): LyricLine[] | undefined {
  if (!raw) return;
  const { lines, credits } = parseStream(raw, "lrc");
  return [...credits, ...lines.map(line => ({ ...line, timeMs: retimed?.get(line.timeMs) ?? line.timeMs }))];
}
