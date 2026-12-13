import { useEffect, useState } from 'react';

interface Options { mix: boolean; lyrics: boolean; supported: boolean; locked: boolean; floating?: boolean; backgroundRestricted?: boolean; error?: string }
export function mobileOption(action: string, enabled = false) {
  window.dispatchEvent(new CustomEvent('mining-mobile-option', { detail: { action, enabled } }));
}
export function MobilePlaybackSettings() {
  const [options, setOptions] = useState<Options | null>(null);
  useEffect(() => {
    const receive = (event: Event) => setOptions((event as CustomEvent<Options>).detail);
    window.addEventListener('mining-mobile-options', receive);
    mobileOption('read');
    return () => window.removeEventListener('mining-mobile-options', receive);
  }, []);
  return <div data-mobile-playback-settings="" style={{ display: 'contents' }}>{options && <>
    {([
      ['mix', '与其他应用同时播放', '玩游戏、刷视频时继续播放当前歌曲。'],
      ['lyrics', '桌面歌词', options.supported ? (options.floating ? '切到其他应用时显示歌词。按住可拖动，点一下打开播放和样式。' : '切到桌面时显示歌词。') : '当前系统暂不支持桌面歌词。'],
      ...(options.lyrics ? [['locked', '锁定歌词位置', options.floating ? '锁定后触摸会穿过歌词。在这里或通知栏都能解锁。' : '锁定后可回到这里解锁，再拖动歌词。']] : [])
    ]).map(([key, label, help]) => {
      const on = options[key as 'mix' | 'lyrics' | 'locked'];
      return <div key={key} className="field"><span className="label">{label}</span><div className="madmin-switch pref-switch">
        <span><small>{help}</small></span>
        <button type="button" role="switch" aria-label={label} aria-checked={on} disabled={key === 'lyrics' && !options.supported}
          className={on ? 'switch on' : 'switch'} onClick={() => mobileOption(key, !on)}><i /></button>
      </div></div>;
    })}
    {options.error && <p className="help" role="status">{options.error}</p>}
    {options.backgroundRestricted && (options.mix || options.lyrics) && <div className="field">
      <span className="help">系统已限制后台运行，息屏后音乐可能中断。</span>
      <div><button type="button" className="btn" onClick={() => mobileOption('appSettings')}>打开系统应用设置</button></div>
    </div>}
  </>}</div>;
}
