import { useEffect, useState } from 'react';
import { useStore } from '../lib/store';
import { dismissToast, holdToast, toastStore } from '../lib/toast';

/**
 * 提示条：新消息从下方弹上来，消失时淡出下沉。
 * 外面那层一直在：读屏软件只播报「已经在页面上的区域」里新出现的字，跟着提示一起冒出来的区域常常被漏掉
 */
export function Toast() {
  const current = useStore(toastStore, (s) => s.current);
  const [shown, setShown] = useState(current);

  useEffect(() => {
    if (current) return setShown(current);
    const t = setTimeout(() => setShown(null), 240);
    return () => clearTimeout(t);
  }, [current]);

  const action = shown?.action;
  return (
    <div className="toast-region" role="status" aria-live="polite">
      {shown && (
        <div
          className={`toast ${action ? 'has-action' : ''}`}
          key={shown.key}
          data-state={current ? 'open' : 'closing'}
          onPointerEnter={(e) => e.pointerType === 'mouse' && holdToast(true)}
          onPointerLeave={(e) => e.pointerType === 'mouse' && holdToast(false)}
        >
          {shown.text}
          {action && (
            <button
              className="toast-action"
              onFocus={() => holdToast(true)}
              onBlur={() => holdToast(false)}
              onClick={() => {
                dismissToast();
                action.run();
              }}
            >
              {action.label}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
