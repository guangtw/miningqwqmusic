import { useBackClose } from '../lib/backstack';
import { useLayoutEffect, useRef } from 'react';
import { coverOf } from '../api';
import { artistNames, formatTime } from '../lib/format';
import { useDialogFocus } from '../lib/dialogFocus';
import { usePresence } from '../lib/motion';
import { useStore } from '../lib/store';
import { toast } from '../lib/toast';
import { clearQueue, jumpTo, playerStore, removeAt, restoreQueue, toggle } from '../player/player';
import { uiStore } from '../player/ui';
import { Cover } from './Cover';
import { Equalizer } from './Equalizer';
import { Icon } from './Icon';
import { HeartNote } from './HeartNote';
import { heartStore, stopHeartbeat } from '../lib/heartMode';

/** 「清空」一点就没了，给一次反悔的机会：歌、放到哪、是不是正在放都接回去 */
function emptyQueue() {
  const undo = restoreQueue();
  clearQueue();
  toast('队列清空了。', { action: { label: '撤销', run: undo } });
}

export function QueueDrawer() {
  const open = useStore(uiStore, (s) => s.queue);
  const { mounted, state } = usePresence(open, 320);
  const queue = useStore(playerStore, (s) => s.queue);
  const index = useStore(playerStore, (s) => s.index);
  const playing = useStore(playerStore, (s) => s.playing);
  const heart = useStore(heartStore, (s) => s);
  const listRef = useRef<HTMLDivElement>(null);
  const close = () => uiStore.set({ queue: false });
  useBackClose(open, close, 'drawer');
  const boxRef = useRef<HTMLElement>(null);
  useDialogFocus(open && mounted, boxRef);

  // 打开时把正在放的那首摆到中间。抽屉要到 mounted 那一帧才画出来，等它在了再滚
  useLayoutEffect(() => {
    const list = listRef.current;
    const row = list?.children[index];
    if (!open || !mounted || !list || !row) return;
    const box = list.getBoundingClientRect();
    const r = row.getBoundingClientRect();
    list.scrollTop += r.top - box.top - (box.height - r.height) / 2;
  }, [open, mounted]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!mounted) return null;
  return (
    <>
      <div className="scrim" data-state={state} onClick={close} />
      <aside ref={boxRef} className="drawer" data-state={state} aria-label="播放队列">
        <div className="drawer-head">
          <h2>接下来</h2>
          <span className="mono faint">{queue.length} 首</span>
          {queue.length > 0 && (
            <button className="btn ghost sm" onClick={emptyQueue}>
              清空
            </button>
          )}
          <button className="icon-btn" onClick={close} aria-label="关闭">
            <Icon name="close" />
          </button>
        </div>
        {heart.phase !== 'off' && (
          <div className="hb-bar">
            <Icon name="pulse" size={16} />
            <span className="hb-bar-t">
              心动模式 · 从<b>《{heart.startName}》</b>出发{heart.filling ? ' · 正在找歌…' : heart.phase === 'drained' ? ' · 这一轮快听完了' : ''}
            </span>
            <button className="btn ghost sm" onClick={() => stopHeartbeat()}>退出</button>
          </div>
        )}
        <div className="drawer-list" ref={listRef}>
          {queue.length === 0 && <p className="empty-note">队列是空的，去挑几张唱片吧。</p>}
          {queue.map((t, i) => (
            <div
              key={`${t.id}-${i}`}
              className={`q-item reveal ${i === index ? 'current' : ''}`}
              style={{ '--i': Math.min(i, 14) } as React.CSSProperties}
              onClick={() => (i === index ? toggle() : jumpTo(i))}
            >
              <Cover src={coverOf(t)} alt="" size={80} className="q-cover" />
              <span style={{ minWidth: 0 }}>
                <div className="t">{t.name}</div>
                <div className="a">{artistNames(t.artists)}</div>
                {heart.phase !== 'off' && i > index && <HeartNote id={t.id} />}
              </span>
              <span className="mono faint">{i === index ? <Equalizer playing={playing} /> : formatTime(t.durationMs)}</span>
              <button
                className="icon-btn sm"
                aria-label="移出队列"
                onClick={(e) => {
                  e.stopPropagation();
                  removeAt(i);
                }}
              >
                <Icon name="close" size={16} />
              </button>
            </div>
          ))}
        </div>
      </aside>
    </>
  );
}
