import { parseLyric } from "@/src/lib/lyrics";
import type { LyricLine, LyricWord } from "@/src/types/music";

type Stream = { lines: LyricLine[]; credits: LyricLine[] };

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
    .trim() || text;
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

function uniqueNear(group: LyricLine[] | undefined, timeMs: number, windowMs: number) {
  if (!group) return;
  let lo = 0;
  let hi = group.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (group[mid].timeMs < timeMs - windowMs) lo = mid + 1;
    else hi = mid;
  }
  const found = group[lo];
  if (found && found.timeMs <= timeMs + windowMs && !(group[lo + 1]?.timeMs <= timeMs + windowMs)) return found;
}

function findMatchingLine(lines: LyricLine[]) {
  const exact = groupByText(lines, text => text);
  const comparable = groupByText(lines, comparableText);
  return ({ text, timeMs }: LyricLine) => {
    const close = uniqueNear(exact.get(text), timeMs, 350);
    if (close) return close;
    const group = comparable.get(comparableText(text));
    // Prefer the original window so nearby repeated lines can keep their own timings.
    return uniqueNear(group, timeMs, 350) ?? uniqueNear(group, timeMs, 1000);
  };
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
    retimed.set(legacy.lines[i].timeMs, line.timeMs);
    return line;
  }) : timed.lines;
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
