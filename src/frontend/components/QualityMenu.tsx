import { catalogPlayback } from '../config/site';
import { useBackClose } from '../lib/backstack';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { music, type PlayQualityLevel, type TrackQualityAvailability } from '../api';
import { miningOption, qualityOf, type SoundChoice } from '../config/site';
import { authStore } from '../lib/account';
import { usePresence } from '../lib/motion';
import { getSettings, subscribeSettings, type Settings } from '../lib/settings';
import { useStore } from '../lib/store';
import { audioSource, currentTrack, playerStore, setQuality, setSound } from '../player/player';
import { QualityMark } from './QualityMark';
import { QualityPicker } from './QualityPicker';
import { EqSwitch, SoundStatus } from './SoundControls';
import { soundStore } from '../player/sound/engine';
import { SourceRecovery } from './SourceRecovery';

const optionOf = qualityOf;
/** 面板里选中的是哪一项：Mining 只在请求 hires 时成立 */
export const choiceOf = (s: Settings): SoundChoice => (s.sound === 'mining' && s.quality === 'hires' ? 'mining' : s.quality);
/** 面板里点了一项：Mining / Hi-Res 走 setSound，其他档位走 setQuality */
export function pickChoice(c: SoundChoice) {
  if (c === 'mining') return setSound('mining');
  if (c === 'hires') return setSound('original');
  setQuality(c);
}
const PANEL_W = 368;

/**
 * 播放台上的音质标签 + 弹出的音质面板。
 * 标签显示后端实际给的音质，高音质直接用对应标识。
 * 面板挂到 body 上：播放台本身是毛玻璃，嵌在里面的玻璃只能模糊播放台自己，透不到后面的页面。
 * plate：手机上正在播放页里唱机下面的那枚「铭牌」样式（左边小字「音质」，右边标识）
 */
export function QualityMenu({ plate = false, className = '' }: { plate?: boolean; className?: string }) {
  const [open, setOpen] = useState(false);
  useBackClose(open, () => setOpen(false));
  const { mounted, state } = usePresence(open, 200);
  const chosen = useSyncExternalStore(subscribeSettings, () => getSettings().quality, () => getSettings().quality);
  const choice = useSyncExternalStore(subscribeSettings, () => choiceOf(getSettings()), () => choiceOf(getSettings()));
  const level = useStore(playerStore, (s) => s.nativeEq === null ? s.level : s.nativeLevel);
  const loading = useStore(playerStore, (s) => s.loading);
  const mining = useStore(playerStore, (s) => s.mining);
  const track = useStore(playerStore, (s) => currentTrack(s));
  const [avail, setAvail] = useState<TrackQualityAvailability | null>(null);
  const [pos, setPos] = useState<{ left: number; top?: number; bottom?: number; width: number; origin: number; maxHeight?: number } | null>(null);
  const chipRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  // 打开时问一次这首歌有哪些音质
  useEffect(() => {
    if (!open || !track || avail?.trackId === track.id) return;
    let alive = true;
    music.qualityOptions(track.id, authStore.get().token).then(
      (r) => alive && setAvail(r),
      () => alive && setAvail(null),
    );
    return () => {
      alive = false;
    };
  }, [open, track, avail]);

  // 面板对准标签的正上方，贴着窗口边时往里收。上方放不下（比如唱机下面那枚铭牌）就往下弹；
  // 上下都放不下（手机上铭牌在屏幕中间、面板又高）就在屏幕里尽量贴着标签往下放，再不够就面板里面滚动
  const place = useCallback(() => {
    const r = chipRef.current?.getBoundingClientRect();
    if (!r) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = Math.min(PANEL_W, vw - 24);
    const cx = r.left + r.width / 2;
    const left = Math.max(12, Math.min(vw - width - 12, cx - width / 2));
    const origin = cx - left;
    const height = panelRef.current?.scrollHeight ?? 420;
    if (height <= r.top - 26) return setPos({ left, bottom: vh - r.top + 14, width, origin });
    const maxHeight = vh - 24;
    const top = Math.max(12, Math.min(r.bottom + 12, vh - Math.min(height, maxHeight) - 12));
    setPos({ left, top, width, origin, maxHeight });
  }, []);
  useLayoutEffect(() => {
    if (open) place();
  }, [open, place]);
  // 面板挂上之后才量得到真实高度，再对一次位
  useLayoutEffect(() => {
    if (open && mounted) place();
  }, [open, mounted, place]);

  // 点外面、按 Esc、换页时收起；窗口变化时重新对位
  useEffect(() => {
    if (!open) return;
    const inside = (n: Node) => chipRef.current?.contains(n) || panelRef.current?.contains(n);
    const onDown = (e: PointerEvent) => !inside(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    const close = () => setOpen(false);
    document.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey);
    window.addEventListener('hashchange', close);
    window.addEventListener('resize', place);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('hashchange', close);
      window.removeEventListener('resize', place);
    };
  }, [open, place]);

  // 实际档位只认后端这次播放响应报的；正在放却没报档位时如实说「未确认」，不拿请求值顶替
  const nativeEq = useStore(playerStore, (s) => s.nativeEq);
  const activeMiningEq = useStore(playerStore, (s) => s.activeMiningEq);
  const localEq = useStore(soundStore, (s) => s.dsp === 'on' && s.eq);
  const ordinaryEq = nativeEq ?? localEq;
  const actual = !!audioSource();
  const miningChosen = choice === 'mining';
  const unconfirmed = activeMiningEq === null && actual && !!track && !loading && !level;
  const waitingLabel = mining === 'unavailable' ? 'Mining 暂不可用' : mining === 'resolving' ? '获取 Mining 音频中' : '已选 Mining';
  const shown = activeMiningEq !== null ? miningOption
    : miningChosen && !actual ? { key: 'mining', label: waitingLabel, mark: undefined }
    : unconfirmed ? { key: chosen, label: '源档未确认', mark: undefined } : optionOf(level ?? chosen);
  const actualLabel = shown.label;
  const forTrack = avail && track && avail.trackId === track.id ? avail : null;
  const downgraded = !miningChosen && !!level && level !== chosen;

  return (
    <div className={`quality ${plate ? 'q-plate' : ''} ${className}`}>
      <button
        ref={chipRef}
        className={`q-chip ${shown.mark ? `has-mark kind-${shown.mark.kind}` : ''} ${open ? 'on' : ''}`}
        onClick={() => setOpen(!open)}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`音质：${actualLabel}${ordinaryEq || activeMiningEq === true ? '，智能均衡' : ''}`}
        title={downgraded ? `已选「${optionOf(chosen).label}」，实际「${actualLabel}」` : '音质'}
      >
        {plate && <span className="q-plate-label mono">音质</span>}
        <span className="swap-icon" key={shown.key}>
          <QualityMark option={shown} withLabel={shown.mark?.kind === 'sq' || shown.mark?.kind === 'spatial'} />
        </span>
        {(ordinaryEq || activeMiningEq === true) && <span className="q-chip-dsp mono">均衡</span>}
      </button>

      {mounted &&
        pos &&
        createPortal(
          <div
            ref={panelRef}
            className={`q-panel ${pos.top != null ? 'q-below' : ''} ${pos.maxHeight ? 'q-fit' : ''}`}
            role="dialog"
            aria-label="音质"
            data-state={state}
            style={{ left: pos.left, top: pos.top, bottom: pos.bottom, width: pos.width, maxHeight: pos.maxHeight, '--origin': `${pos.origin}px` } as React.CSSProperties}
          >
            <header className="q-panel-head">
              <h3>音质</h3>
              {track && (
                <span className="q-now">
                  {!actual ? '当前选择' : '当前音质'} <QualityMark option={shown} />
                </span>
              )}
            </header>
            <QualityPicker
              value={choice}
              onPick={pickChoice}
              available={forTrack?.availableLevels ?? null}
              fallback={forTrack?.fallbackMap ?? null}
              actualLevel={level}
              miningNote={mining === 'unavailable' ? '本曲暂不可用' : null}
            />
            <EqSwitch compact />
            <SoundStatus />
            <SourceRecovery variant="panel" />
            <p className="q-foot">
              {downgraded
                ? `你选的是「${optionOf(chosen).label}」，账号权限或音源不够，这首实际是「${shown.label}」。`
                : unconfirmed
                  ? '这次播放没有报回实际音源档，所以标为「源档未确认」。'
                  : catalogPlayback ? 'Mining 播放已在云端渲染的音频。' : `Mining 在本机处理。当前音源：${level ? optionOf(level).label : '源档未确认'}。`}
            </p>
          </div>,
          document.body,
        )}
    </div>
  );
}
