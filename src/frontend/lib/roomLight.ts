import { useEffect } from 'react';
import { createStore } from './store';

/**
 * 房间里的光：这一页翻开的是哪张唱片，光就从哪张封面里来（components/Backdrop.tsx 画在整个窗口后面）。
 * 设置、搜索这些没有自己封面的页面不管它，留着上一张的光，来回切页时不会忽明忽暗。
 */
export const roomLight = createStore<{ cover?: string }>({});

export function useRoomLight(cover?: string) {
  useEffect(() => {
    if (cover && roomLight.get().cover !== cover) roomLight.set({ cover });
  }, [cover]);
}
