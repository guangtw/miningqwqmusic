import { useEffect, useState } from 'react';
import { watchClientUpdates, type ClientUpdate } from '../lib/clientUpdates';
import { usePresence } from '../lib/motion';
import { toast } from '../lib/toast';
import { Icon } from './Icon';

export function ClientUpdateNotice() {
  const [update, setUpdate] = useState<ClientUpdate | null>(null);
  const [dismissed, setDismissed] = useState('');
  useEffect(() => {
    try { setDismissed(sessionStorage.getItem('cph.clientUpdate.dismissed') ?? ''); } catch {}
    return watchClientUpdates(setUpdate);
  }, []);
  const key = update ? `${update.platform}/${update.latest}` : '';
  const { mounted, state } = usePresence(!!update && dismissed !== key);
  if (!mounted || !update) return null;
  const android = update.platform === 'android';
  return (
    <div className="invite-card client-update" data-state={state} role="status">
      <Icon name="download" size={22} />
      <div className="invite-text">
        <b>{android ? 'Android' : 'Windows'} 客户端有更新</b>
        <small className="mono">{update.installed ? `v${update.installed} → v${update.latest}` : `新版 v${update.latest}`}</small>
      </div>
      <div className="invite-actions">
        <a className="btn solid sm" href={update.url} download={android ? undefined : update.fileName}
          onClick={event => {
            const bridge = (window as Window & { MiningAndroid?: { postMessage(value: string): void } }).MiningAndroid;
            if (android && bridge) {
              event.preventDefault();
              bridge.postMessage(JSON.stringify({ type: 'download', url: event.currentTarget.href, name: update.fileName,
                mime: 'application/vnd.android.package-archive' }));
              toast('已交给系统下载，可在下载通知中查看。');
            }
          }}>下载更新</a>
        <button className="text-btn" onClick={() => {
          setDismissed(key);
          try { sessionStorage.setItem('cph.clientUpdate.dismissed', key); } catch {}
        }}>稍后</button>
      </div>
    </div>
  );
}
