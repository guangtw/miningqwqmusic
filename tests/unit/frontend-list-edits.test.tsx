import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { codeFrom } from '@/src/frontend/components/OtpInput';
import { ReorderList } from '@/src/frontend/components/ReorderList';
import { keepInPlace } from '@/src/frontend/lib/steadyList';

const row = (id: string) => ({ id });
const ids = (list: { id: string }[]) => list.map((x) => x.id).join('');

describe('keepInPlace', () => {
  const live = [...'abc'].map(row);
  it('keeps a removed row where it was', () => expect(ids(keepInPlace(live, [row('a'), row('c')]))).toBe('abc'));
  it('does not move a row that was removed and added back on top', () => expect(ids(keepInPlace(live, [...'cab'].map(row)))).toBe('abc'));
  it('puts new rows after their neighbour, or first', () => expect(ids(keepInPlace(live, [...'xabyc'].map(row)))).toBe('xabyc'));
  it('starts from nothing', () => expect(ids(keepInPlace([], live))).toBe('abc'));
});

describe('codeFrom', () => {
  it.each([['123 456', '123456'], [' 123456', '123456'], ['012345', '012345'], ['2026 年的验证码：654321，10 分钟内有效', '654321'], ['1234', '1234'], ['1234567', '123456'], ['没有', '']])(
    '%s → %s', (text, code) => expect(codeFrom(text, 6)).toBe(code));
});

describe('ReorderList', () => {
  let root: Root; let box: HTMLElement;
  const onChange = vi.fn();
  const frames = new Map<number, FrameRequestCallback>(); let seq = 0;
  const tracks = ['一', '二', '三'].map((name, i) => ({ id: String(i), name, artists: [], durationMs: 1000 }));
  const fire = (el: Element, type: string, clientY = 0) =>
    el.dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientY }), { pointerId: 1 }));
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    onChange.mockReset(); frames.clear();
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => (frames.set(++seq, cb), seq));
    vi.stubGlobal('cancelAnimationFrame', (id: number) => void frames.delete(id));
    Element.prototype.setPointerCapture = () => {};
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(50);
    box = document.body.appendChild(Object.assign(document.createElement('div'), { className: 'main' }));
    box.getBoundingClientRect = () => ({ top: -500, bottom: 1500 }) as DOMRect;
    root = createRoot(box);
    act(() => root.render(<ReorderList tracks={tracks} onChange={onChange} />));
  });
  afterEach(() => { act(() => root.unmount()); box.remove(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('lets go when released before the first render', () => {
    const grip = box.querySelector('.arrange-grip')!;
    act(() => { fire(grip, 'pointerdown'); fire(grip, 'pointerup'); });
    expect(box.querySelector('.lifted')).toBeNull();
    // 只剩落位动画那一帧，自动滚的循环停了
    act(() => { for (const [id, cb] of [...frames]) { frames.delete(id); cb(0); } });
    expect(frames.size).toBe(0);
    expect(onChange).not.toHaveBeenCalled();
  });
  it('commits a real drop, but not a cancelled one', () => {
    const grip = box.querySelector('.arrange-grip')!;
    act(() => { fire(grip, 'pointerdown', 0); fire(grip, 'pointermove', 100); fire(grip, 'pointercancel', 100); });
    expect(onChange).not.toHaveBeenCalled();
    expect(box.querySelector('.lifted')).toBeNull();
    act(() => { fire(grip, 'pointerdown', 0); fire(grip, 'pointermove', 100); fire(grip, 'pointerup', 100); });
    expect(onChange.mock.calls[0][0].map((t: { name: string }) => t.name)).toEqual(['二', '三', '一']);
  });
});
