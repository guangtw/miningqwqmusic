import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { libraryStore, toggleFavorite } from '../lib/account';
import { dropLayer, hasLayer, popLayer, pushLayer } from '../lib/backstack';
import { activeLineIndex, displayLines, isUnsynced, splitCredits } from '../lib/lrc';
import { updateSettings } from '../lib/settings';
import { useStore } from '../lib/store';
import { currentTrack, next, playerStore, prev, toggle } from '../player/player';
import { uiStore } from '../player/ui';
import { HeartButton } from './HeartButton';
import { Icon } from './Icon';
import { toggleNowPlaying } from './PlayerBar';
import { SeekBar } from './SeekBar';

/** 沉浸播放的临时内容，沿用正在播放页和播放器的入口。 */
export function Immersive({ open }: { open: boolean }) {
  const track = useStore(playerStore, currentTrack);
  const playing = useStore(playerStore, (s) => s.playing);
  const lyric = useStore(playerStore, (s) => s.lyric);
  const liked = useStore(libraryStore, (s) => !!track && track.id in s.favorites);
  const { lines } = useMemo(() => splitCredits(displayLines(lyric)), [lyric]);
  const unsynced = isUnsynced(lines);
  const active = useStore(playerStore, (s) => open && !unsynced ? activeLineIndex(lines, s.position + 220) : -1);
  const first = Math.max(active, 0);

  const [fullscreen, setFullscreen] = useState(false);
  const layer = useRef<number | null>(null);
  const nativeFullscreen = useRef(false);
  const leaveFullscreen = useCallback(() => {
    layer.current = null;
    setFullscreen(false);
    if (nativeFullscreen.current && document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    nativeFullscreen.current = false;
  }, []);
  const exitFullscreen = useCallback(() => {
    if (layer.current != null && hasLayer(layer.current)) popLayer(layer.current);
  }, []);
  const enterFullscreen = useCallback(() => {
    if (layer.current != null) return;
    const id = pushLayer(leaveFullscreen);
    layer.current = id;
    setFullscreen(true);
    const root = document.documentElement;
    if (!root.requestFullscreen || document.fullscreenElement) return;
    void root.requestFullscreen({ navigationUI: 'hide' }).then(() => {
      if (layer.current === id) nativeFullscreen.current = true;
      else if (document.fullscreenElement === root) void document.exitFullscreen().catch(() => {});
    }).catch(() => {
      // WebView 可能不支持原生全屏，仍可通过返回栈退出页内全屏。
    });
  }, [leaveFullscreen]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && layer.current != null) {
        event.preventDefault();
        event.stopImmediatePropagation();
        exitFullscreen();
        return;
      }
      if (event.key.toLowerCase() !== 'f' || event.repeat || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.target instanceof Element && event.target.closest('input, textarea, [contenteditable="true"]')) return;
      event.preventDefault();
      if (layer.current == null) enterFullscreen();
      else exitFullscreen();
    };
    const onFullscreenChange = () => {
      if (nativeFullscreen.current && !document.fullscreenElement) exitFullscreen();
    };
    window.addEventListener('keydown', onKey, true);
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      if (layer.current == null) return;
      dropLayer(layer.current);
      leaveFullscreen();
    };
  }, [open, enterFullscreen, exitFullscreen, leaveFullscreen]);

  if (!track) return null;
  return (
    <section className="immersive" aria-label="沉浸播放">
      <header className="immersive-header">
        {fullscreen ? (
          <button className="btn ghost" onClick={exitFullscreen}>退出全屏</button>
        ) : (
          <>
            <button className="btn ghost" onClick={() => toggleNowPlaying(false)}>收起 <Icon name="down" /></button>
            <div className="immersive-actions">
              <button className="btn ghost" onClick={enterFullscreen} aria-label="全屏" title="全屏（F）"><Icon name="expand" /></button>
              <button className="btn ghost" onClick={() => updateSettings({ npMode: 'classic' })} title="切换到普通唱机页">
                <Icon name="disc" /> 普通
              </button>
            </div>
          </>
        )}
      </header>

      <div className="immersive-content">
        <h2>{track.name}</h2>
        <p className="immersive-artists">{track.artists.map((artist) => artist.name).join(' / ')}</p>
        <section className="immersive-lyrics" aria-label="歌词">
          {lines.length === 0 ? (
            <p>{lyric ? '暂无歌词' : '正在找歌词…'}</p>
          ) : unsynced ? (
            lines.map((line, index) => <p key={index}>{line.text}</p>)
          ) : (
            lines.slice(first, first + 2).map((line, index) => (
              <p key={first + index} aria-current={first + index === active ? 'true' : undefined}>
                {line.text}
                {line.translation && <small>{line.translation}</small>}
              </p>
            ))
          )}
        </section>
      </div>

      {!fullscreen && (
        <footer className="immersive-controls">
          <SeekBar />
          <div className="immersive-actions">
            <HeartButton liked={liked} onToggle={() => toggleFavorite(track)} />
            <button className="icon-btn" onClick={prev} aria-label="上一首"><Icon name="prev" /></button>
            <button className="icon-btn" onClick={toggle} aria-label={playing ? '暂停' : '播放'}><Icon name={playing ? 'pause' : 'play'} /></button>
            <button className="icon-btn" onClick={() => next()} aria-label="下一首"><Icon name="next" /></button>
            <button className="icon-btn" onClick={() => uiStore.set({ queue: true, listen: false })} aria-label="播放队列"><Icon name="queue" /></button>
          </div>
        </footer>
      )}
    </section>
  );
}
