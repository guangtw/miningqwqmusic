import { useEffect, useState } from 'react';
import { updateCheck, watchClientUpdates, type ClientUpdate, type UpdateState } from '../lib/clientUpdates';
import { useStore } from '../lib/store';
import { usePresence } from '../lib/motion';
import { toast } from '../lib/toast';
import { Icon } from './Icon';

export function ClientUpdateSetting() {
  const check = useStore(updateCheck, s => s);
  if (!check.client) return null;
  return <div className="field">
    <span className="label">客户端更新</span>
    <div className="field-inline">
      <button className="btn" disabled={check.checking} onClick={check.manual}>{check.checking ? '正在检查…' : '检查更新'}</button>
      {check.client.version && <span className="mono faint small">v{check.client.version}</span>}
    </div>
  </div>;
}

export function ClientUpdateNotice() {
  const [update, setUpdate] = useState<ClientUpdate | null>(null);
  const [dismissed, setDismissed] = useState('');
  const [native, setNative] = useState(false);
  const [progress, setProgress] = useState<UpdateState>();
  useEffect(() => {
    try { setDismissed(sessionStorage.getItem('cph.clientUpdate.dismissed') ?? ''); } catch {}
    const ready = () => {
      setNative(!!window.MiningClientUpdater);
      window.MiningClientUpdater?.command('status');
    };
    const receive = (event: Event) => setProgress((event as CustomEvent<UpdateState>).detail);
    window.addEventListener('mining-client-update', receive);
    window.addEventListener('mining-updater-ready', ready);
    ready();
    const stop = watchClientUpdates((value, manual) => {
      setUpdate(value);
      if (manual) {
        setDismissed('');
        try { sessionStorage.removeItem('cph.clientUpdate.dismissed'); } catch {}
      }
    });
    return () => {
      stop();
      window.removeEventListener('mining-client-update', receive);
      window.removeEventListener('mining-updater-ready', ready);
    };
  }, []);
  const key = update ? `${update.platform}/${update.latest}` : '';
  const { mounted, state } = usePresence(!!update && dismissed !== key);
  if (!mounted || !update) return null;
  const android = update.platform === 'android';
  const phase = progress?.version === update.latest ? progress.phase : 'idle';
  const busy = phase === 'downloading' || phase === 'verifying';
  const version = update.installed ? `v${update.installed} → v${update.latest}` : `新版 v${update.latest}`;
  const status = { idle: version, downloading: `正在下载 · ${progress?.percent ?? 0}%`, verifying: '正在校验安装包…',
    ready: `v${update.latest} · 已校验`, installing: '等待安装确认…', permission: '请在系统设置中允许安装', error: '更新失败，可重新下载' }[phase];
  return (
    <div className="invite-card client-update" data-state={state} role="status">
      <Icon name="download" size={22} />
      <div className="invite-text">
        <b>{android ? 'Android' : 'Windows'} 客户端有更新</b>
        <small className="mono">{status}</small>
      </div>
      <div className="invite-actions">
        {native ? <button className="btn solid sm" disabled={phase === 'installing' || phase === 'permission'}
          onClick={() => window.MiningClientUpdater?.command(busy ? 'cancel' : phase === 'ready' ? 'install' : 'download', update.latest)}>
          {busy ? '取消下载' : phase === 'ready' ? '安装更新' : phase === 'error' ? '重试' : phase === 'installing' || phase === 'permission' ? '等待确认' : '下载更新'}
        </button> : <a className="btn solid sm" href={update.url} download={android ? undefined : update.fileName}
          onClick={event => {
            const bridge = (window as Window & { MiningAndroid?: { postMessage(value: string): void } }).MiningAndroid;
            if (android && bridge) {
              event.preventDefault();
              bridge.postMessage(JSON.stringify({ type: 'download', url: event.currentTarget.href, name: update.fileName,
                mime: 'application/vnd.android.package-archive' }));
              toast('已交给系统下载，可在下载通知中查看。');
            }
          }}>下载更新</a>}
        <button className="text-btn" onClick={() => {
          setDismissed(key);
          try { sessionStorage.setItem('cph.clientUpdate.dismissed', key); } catch {}
        }}>稍后</button>
      </div>
    </div>
  );
}
