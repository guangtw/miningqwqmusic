import { useEffect, useRef, useState } from 'react';
import { rememberUpgrade, updateCheck, watchClientUpdates, type ClientUpdate, type UpdateState } from '../lib/clientUpdates';
import { formatBytes } from '../lib/clientDownloads';
import { useStore } from '../lib/store';
import { usePresence } from '../lib/motion';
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
  useEffect(() => {
    try { setDismissed(sessionStorage.getItem('cph.clientUpdate.dismissed') ?? ''); } catch {}
    return watchClientUpdates((value, manual) => {
      setUpdate(value);
      if (manual) {
        setDismissed('');
        try { sessionStorage.removeItem('cph.clientUpdate.dismissed'); } catch {}
      }
    });
  }, []);
  if (!update) return null;
  const key = update.platform + '/' + update.latest;
  return <UpdateCard key={key} update={update} visible={dismissed !== key} dismiss={() => {
    setDismissed(key);
    try { sessionStorage.setItem('cph.clientUpdate.dismissed', key); } catch {}
  }} />;
}

function UpdateCard({ update, visible, dismiss }: { update: ClientUpdate; visible: boolean; dismiss: () => void }) {
  const android = update.platform === 'android';
  const [native, setNative] = useState(!!window.MiningClientUpdater);
  const [progress, setProgress] = useState<UpdateState>();
  const [handoff, setHandoff] = useState(false);
  const [file, setFile] = useState('');
  const [failure, setFailure] = useState('');
  const transfer = useRef<AbortController>();
  const blobUrl = useRef('');
  const attemptedInstall = useRef(false);
  const installWhenReady = useRef(false);
  const acknowledgement = useRef<number>();
  const { mounted, state } = usePresence(visible);

  useEffect(() => {
    const ready = () => {
      setNative(!!window.MiningClientUpdater);
      window.MiningClientUpdater?.command('status');
    };
    const receive = (event: Event) => {
      const next = (event as CustomEvent<UpdateState>).detail;
      if (next?.version !== update.latest) return;
      clearTimeout(acknowledgement.current);
      if (next.phase === 'error' || next.phase === 'idle') installWhenReady.current = false;
      if (installWhenReady.current && next.phase === 'ready') {
        installWhenReady.current = false;
        window.MiningClientUpdater?.command('install', update.latest);
      }
      if (attemptedInstall.current && next.phase === 'ready' && android) setHandoff(true);
      setProgress(next);
    };
    window.addEventListener('mining-client-update', receive);
    window.addEventListener('mining-updater-ready', ready);
    ready();
    return () => {
      window.removeEventListener('mining-client-update', receive);
      window.removeEventListener('mining-updater-ready', ready);
      transfer.current?.abort();
      clearTimeout(acknowledgement.current);
      if (blobUrl.current) URL.revokeObjectURL(blobUrl.current);
    };
  }, [update.latest, android]);

  const phase = progress?.phase ?? 'idle';
  const percent = progress?.percent ?? 0;
  const downloading = phase === 'downloading';
  const waiting = phase === 'installing' || phase === 'permission' || phase === 'verifying';
  function report(phase: UpdateState['phase'], percent = 0) {
    setProgress({ phase, version: update.latest, percent });
  }
  async function downloadWindows() {
    if (transfer.current) return;
    const controller = new AbortController();
    transfer.current = controller;
    setFailure('');
    report('downloading');
    try {
      const { fetchVerifiedInstaller } = await import('../lib/verifiedInstaller');
      let lastPercent = -1;
      const blob = await fetchVerifiedInstaller(update, controller.signal, bytes => {
        const value = Math.floor(bytes * 100 / update.size);
        if (value !== lastPercent) report(value === 100 ? 'verifying' : 'downloading', value);
        lastPercent = value;
      });
      controller.signal.throwIfAborted();
      blobUrl.current = URL.createObjectURL(blob);
      setFile(blobUrl.current);
      report('ready', 100);
    } catch (error) {
      if (controller.signal.aborted) report('idle');
      else {
        setFailure(error instanceof Error && /[\u3400-\u9fff]/.test(error.message) ? error.message : '');
        report('error');
      }
    } finally { transfer.current = undefined; }
  }

  if (!mounted) return null;
  const version = update.installed ? `v${update.installed} → v${update.latest}` : `新版 v${update.latest}`;
  const platform = android ? 'Android' : 'Windows';
  const windowsUpdate = !android && native;
  const status = {
    idle: windowsUpdate ? '下载时可以继续听歌。校验通过后会安装并重新打开唱片行。' :
      handoff ? '在系统下载通知中查看进度，完成后点 APK 安装。' : (native ? '下载完成后，由你确认安装。' : android ? '下载完成后，从系统通知打开安装包。' : '校验通过后即可保存并打开安装包。'),
    downloading: `正在下载 · ${percent}%`,
    verifying: '正在校验安装包…',
    ready: file ? (handoff ? '保存后，双击所选位置的安装包，按向导完成安装。' : '安装包已校验，可以保存到电脑。') :
      (handoff && android ? '完成系统确认后重新打开唱片行。需要时可再次安装。' : '安装包已校验，可以安装。'),
    permission: '请在系统设置中允许安装，然后返回唱片行。',
    installing: windowsUpdate ? '正在交给安装程序，完成后会重新打开唱片行。' : '请在系统安装窗口中确认。',
    error: failure || '更新失败，请检查网络后重试。',
  }[phase];
  const label = downloading ? '取消下载' : phase === 'error' ? '重试' : phase === 'ready' ? '安装更新' : waiting ? '等待确认' : windowsUpdate ? '更新并重启' : '下载更新';
  function act() {
    if (native) {
      if (windowsUpdate && (phase === 'idle' || phase === 'error')) {
        rememberUpgrade(update);
        const bridge = window.MiningClientUpdater!;
        installWhenReady.current = !bridge.automaticRestart;
        report('downloading');
        acknowledgement.current = window.setTimeout(() => {
          installWhenReady.current = false;
          setFailure('客户端没有响应，请重试。');
          report('error');
        }, 6000);
        bridge.command(bridge.automaticRestart ? 'upgrade' : 'download', update.latest);
        return;
      }
      if (downloading) installWhenReady.current = false;
      if (phase === 'ready') {
        attemptedInstall.current = true;
        rememberUpgrade(update);
      }
      window.MiningClientUpdater?.command(downloading ? 'cancel' : phase === 'ready' ? 'install' : 'download', update.latest);
    } else if (downloading) transfer.current?.abort();
    else void downloadWindows();
  }

  return <section className="invite-card client-update" data-state={state} aria-label="客户端更新">
    <div className="update-heading">
      <span className="update-icon"><Icon name={phase === 'ready' ? 'check' : 'download'} size={22} /></span>
      <div className="invite-text"><b>{platform} 客户端有更新</b>
        <small className="mono">{version} · {formatBytes(update.size)}</small>
      </div>
    </div>
    <div className="update-status" role="status" aria-live="polite">{status}</div>
    {(downloading || phase === 'verifying') && <progress aria-label="安装包下载进度" max={100} value={percent} />}
    <div className="invite-actions">
      {phase === 'error' && !android && <a className="text-btn update-mirror" target="_blank" rel="noopener noreferrer"
        href={`https://github.com/guangtw/miningqwqmusic/releases/download/windows-v${update.latest}/${update.fileName}`}
        onClick={() => rememberUpgrade(update)}>备用下载</a>}
      <button className="text-btn" onClick={dismiss}>{downloading || waiting ? '收起' : '稍后'}</button>
      {file ? <a className="btn solid sm" href={file} download={update.fileName} onClick={() => {
        rememberUpgrade(update);
        setHandoff(true);
      }}>{handoff ? '重新保存' : '保存安装包'}</a> : android && !native ?
        <a className="btn solid sm" href={update.url} onClick={event => {
          const bridge = (window as Window & { MiningAndroid?: { postMessage(value: string): void } }).MiningAndroid;
          if (bridge) {
            event.preventDefault();
            bridge.postMessage(JSON.stringify({ type: 'download', url: event.currentTarget.href, name: update.fileName,
              mime: 'application/vnd.android.package-archive' }));
          }
          rememberUpgrade(update);
          setHandoff(true);
        }}>{handoff ? '重新下载' : '下载更新'}</a> :
        <button className="btn solid sm" disabled={waiting} onClick={act}>{phase === 'verifying' ? '正在校验' : label}</button>}
    </div>
  </section>;
}
