import { forwardRef, useEffect, useRef } from 'react';
import { motionEnabled } from '../lib/settings';
import { Spring } from '../lib/motion';
import { sized } from './Cover';

/** 33⅓ 转：一圈 1.8 秒 */
const REV_MS = 1800;

/**
 * 让元素像唱片一样转：转速用弹簧逼近目标，
 * 开始播放时慢慢转起来，暂停时带着惯性慢慢停下。
 */
export function useSpin(ref: React.RefObject<HTMLElement>, spinning?: boolean, suspended = false) {
  const anim = useRef<Animation | null>(null);
  const spring = useRef(new Spring(0, 14, 7));
  const raf = useRef(0);
  // Decorative records never rotate independently of their sleeves.
  const canSpin = spinning !== undefined;

  useEffect(() => {
    const el = ref.current;
    if (!canSpin || !el?.animate) return;
    anim.current = el.animate([{ transform: 'rotate(0turn)' }, { transform: 'rotate(1turn)' }], {
      duration: REV_MS,
      iterations: Infinity,
    });
    // 停着就真的暂停：以 0 倍速「运行」的动画合成器接不了，只能在主线程上每帧更新
    anim.current.pause();
    return () => {
      cancelAnimationFrame(raf.current);
      anim.current?.cancel();
      anim.current = null;
    };
  }, [ref, canSpin]);

  useEffect(() => {
    const a = anim.current;
    if (!a) return;
    const s = spring.current;
    cancelAnimationFrame(raf.current);
    // 收起唱机就停在当前角度并清空余速。用户按暂停时仍走下面的弹簧减速。
    if (suspended) {
      s.snap(0);
      a.pause();
      return;
    }
    s.target = spinning ? 1 : 0;
    if (!motionEnabled() || (s.value === s.target && !s.velocity)) {
      s.snap(s.target);
      if (s.value) a.play();
      else a.pause();
      return;
    }
    // Edge 上逐帧改 playbackRate 有时会让刚恢复的动画一直停在起点。
    // 加减速时按前后两帧的平均转速推进角度；匀速后再交回合成器。
    a.pause();
    let time = Number(a.currentTime);
    let last = performance.now();
    const tick = (now: number) => {
      const ms = Math.max(0, Math.min(now - last, 1000 / 30));
      last = now;
      const before = s.value;
      const moving = s.step(ms / 1000);
      time += ms * Math.max(0, (before + s.value) / 2);
      a.currentTime = time;
      if (moving) raf.current = requestAnimationFrame(tick);
      else if (s.target) a.play();
    };
    raf.current = requestAnimationFrame(tick);
  }, [spinning, suspended]);
}

interface VinylProps {
  cover?: string;
  spinning?: boolean;
  suspended?: boolean;
  className?: string;
  /** 标签图的尺寸（像素），决定取多大的缩略图 */
  labelPx?: number;
}

/**
 * 一张黑胶：纹路 + 封面做中心标签。反光层不随唱片转，
 * 所以转起来时能看到光在纹路上「流」。
 */
export const Vinyl = forwardRef<HTMLDivElement, VinylProps>(function Vinyl(
  { cover, spinning, suspended, className = '', labelPx = 160 },
  outerRef,
) {
  const discRef = useRef<HTMLDivElement>(null);
  useSpin(discRef, spinning, suspended);
  const label = sized(cover, labelPx);
  return (
    <div ref={outerRef} className={`vinyl ${className}`}>
      <div ref={discRef} className="vinyl-disc" data-can-spin={spinning === undefined || suspended ? undefined : ''}>
        <div className="vinyl-label">{label && <img src={label} alt="" decoding="async" />}</div>
      </div>
      <div className="vinyl-sheen" aria-hidden="true" />
      <div className="vinyl-hole" aria-hidden="true" />
    </div>
  );
});
