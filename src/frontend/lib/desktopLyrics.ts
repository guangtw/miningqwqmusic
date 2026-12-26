import { audioTime, currentTrack, playerStore, type PlayerState } from '../player/player';
import { artistNames } from './format';
import { activeLineIndex, canUseWordTiming, displayLines, isUnsynced, splitCredits, type DisplayLine } from './lrc';
import { motionEnabled, subscribeSettings } from './settings';

type Bridge = {
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  postMessage(data: object): void;
};

function timing(words: DisplayLine['words']) {
  if (!words?.length || words.length > 120 || words.some(w => !w.text || w.startMs < 0)) return;
  const text = words.map(w => w.text).join('');
  if (text.length <= 200) return { text, words: words.map(({ text, startMs, endMs }) => ({ text, startMs, endMs })) };
}

/** Same recording checks, translations and credit handling as NowPlaying. Never fetch a second lyric. */
export function lyricFeed() {
  let previous: PlayerState['lyric'] = null;
  let timed = false;
  let lines: DisplayLine[] = [];
  let unsynced = false;
  return (state: PlayerState, position: number) => {
    const track = currentTrack(state);
    const lyric = track && state.lyric?.trackId === track.id ? state.lyric : null;
    const allow = canUseWordTiming(state, track?.durationMs ?? 0);
    if (previous !== lyric || timed !== allow) {
      previous = lyric;
      timed = allow;
      lines = splitCredits(displayLines(lyric, allow)).lines;
      unsynced = isUnsynced(lines);
    }
    const index = unsynced ? -1 : activeLineIndex(lines, position);
    const line = lines[index];
    const next = lines[index + 1];
    const title = track?.name.slice(0, 120) ?? '';
    const artist = track ? artistNames(track.artists).slice(0, 100) : '';
    const words = timing(line?.words);
    const translation = timing(line?.translationWords);
    const primary = words?.text || line?.text || title || '唱机空着';
    const secondary = !track ? '选一首歌，歌词会在这里出现'
      : unsynced ? '暂无逐行歌词'
      : !lyric ? '正在找歌词…'
      : !lines.length ? artist
      : translation?.text || line?.translation || next?.text || '';
    return {
      type: 'desktop-lyric', title, artist, primary: primary.slice(0, 200), secondary: secondary.slice(0, 200),
      start: line?.timeMs ?? null, end: line ? next?.timeMs ?? Math.max(line.timeMs, state.duration) : null,
      position, playing: state.playing && !state.loading, reduced: !motionEnabled(),
      words: words?.words, translationWords: translation?.words,
    };
  };
}

export function installDesktopLyrics() {
  const bridge = (window as Window & { chrome?: { webview?: Bridge } }).chrome?.webview;
  if (window.top !== window || !bridge?.postMessage || !bridge.addEventListener || !bridge.removeEventListener) return;
  let stop: (() => void) | undefined;
  const receive = ({ data }: MessageEvent) => {
    if (data?.type !== 'desktop-settings' || data.protocol !== 1 || data.lyricProtocol !== 2) return;
    if (!data.desktopLyrics) { stop?.(); stop = undefined; return; }
    if (stop) return;
    const build = lyricFeed();
    const publish = () => {
      const state = playerStore.get();
      const time = state.playing && !state.loading ? audioTime() : state.position;
      bridge.postMessage(build(state, Math.max(0, Math.round(time))));
    };
    const player = playerStore.subscribe(publish);
    const settings = subscribeSettings(publish);
    stop = () => { player(); settings(); };
    publish();
  };
  bridge.addEventListener('message', receive);
  bridge.postMessage({ type: 'desktop-ready' });
  return () => { stop?.(); bridge.removeEventListener('message', receive); };
}
