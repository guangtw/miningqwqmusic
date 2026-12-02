import { deviceLibrary, deviceTracks } from '../lib/deviceLibrary';
import { useEffect, useMemo, useState } from 'react';
import type { Track } from '../api';
import { Avatar } from '../components/Avatar';
import { Card } from '../components/Cards';
import { Cover } from '../components/Cover';
import { Icon } from '../components/Icon';
import { Empty, ErrorState } from '../components/States';
import { OfflineShelf } from '../components/OfflineShelf';
import { useOfflineLibrary } from '../lib/useOfflineLibrary';
import { TrackList } from '../components/TrackList';
import { Vinyl } from '../components/Vinyl';
import { authStore, displayName, hasDeviceLibrary, importDeviceLibrary, libraryStore, pullLibrary } from '../lib/account';
import { tintVars, useTint } from '../lib/palette';
import { heartStore, startHeartbeat } from '../lib/heartMode';
import { kindOf, playlistCover } from '../lib/playlists';
import { href } from '../lib/router';
import { useStore } from '../lib/store';
import { currentTrack, playerStore, playList } from '../player/player';
import { uiStore } from '../player/ui';

type Tab = 'device' | 'favorites' | 'playlists' | 'recent' | 'offline';

/** 歌单一栏：开头两张「空封套」是新建和导入，后面是自建歌单和收藏的网易云歌单 */
function Playlists() {
  const all = useStore(libraryStore, (s) => s.importedPlaylists);
  const list = useMemo(() => Object.values(all).sort((a, b) => b.updatedAt - a.updatedAt), [all]);
  return (
    <div className="grid-cards pl-grid">
      <button className="card pl-blank reveal" style={{ '--i': 0 } as React.CSSProperties} onClick={() => uiStore.set({ playlist: { mode: 'create', open: true } })}>
        <span className="pl-blank-sleeve">
          <Icon name="plus" size={30} />
        </span>
        <span className="card-text">
          <span className="card-meta mono">新建</span>
          <span className="card-title">压一张新唱片</span>
          <span className="card-desc">自己挑歌、排序，登录后多端同步</span>
        </span>
      </button>
      <button className="card pl-blank reveal" style={{ '--i': 1 } as React.CSSProperties} onClick={() => uiStore.set({ importing: true })}>
        <span className="pl-blank-sleeve">
          <Icon name="link" size={30} />
        </span>
        <span className="card-text">
          <span className="card-meta mono">导入</span>
          <span className="card-title">粘贴歌单链接</span>
          <span className="card-desc">网易云链接、分享文案或短链接</span>
        </span>
      </button>
      {list.map((p, i) => {
        const mine = kindOf(p) === 'mine';
        return (
          <Card
            key={p.id}
            index={i + 2}
            title={p.name}
            subtitle={p.description}
            meta={mine ? `我的 · ${p.tracks.length} 首` : '网易云歌单'}
            coverUrl={playlistCover(p)}
            heroKey={mine ? `mine:${p.id}` : `playlist:${p.id}`}
            to={mine ? href.mine(p.id) : href.playlist(p.id)}
          />
        );
      })}
    </div>
  );
}

/** 页头角上的唱片箱：最新收藏的一张在最前，唱片从封套里探出来，正在放它就转；后面斜靠着几张 */
function Crate({ tracks }: { tracks: Track[] }) {
  const front = tracks[0];
  const spinning = useStore(playerStore, (s) => !!front && s.playing && currentTrack(s)?.id === front.id);
  const cover = (t?: Track) => t?.coverUrl ?? t?.album?.coverUrl;
  return (
    <div className={`crate ${front ? '' : 'empty'}`} aria-hidden="true">
      {[3, 2, 1].map((k) => (
        <span key={k} className="crate-back" style={{ '--k': k } as React.CSSProperties}>
          {tracks[k] && <Cover src={cover(tracks[k])} alt="" size={200} />}
        </span>
      ))}
      {front && <Vinyl cover={cover(front)} spinning={spinning} className="crate-vinyl" labelPx={120} />}
      <span className="crate-front">{front && <Cover src={cover(front)} alt="" size={300} />}</span>
    </div>
  );
}

/** 随机播放：洗一遍牌再从头放，不改播放器的播放模式 */
function shuffled<T>(list: T[]) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const minutes = (tracks: Track[]) => Math.round(tracks.reduce((n, t) => n + (t.durationMs || 0), 0) / 60000);

const TAB_KEY = 'cph.library.tab';

export function Library() {
  const owner = useStore(authStore, s => s.user?.id);
  return <LibraryPage key={owner ?? 'guest'} />;
}

function LibraryPage() {
  const localOnly = process.env.NEXT_PUBLIC_HARMONY_DEVICE_LIBRARY === '1';
  const files = useStore(deviceTracks, s => s.tracks);
  const status = useStore(authStore, (s) => s.status);
  const user = useStore(authStore, (s) => s.user);
  const [deviceImport, setDeviceImport] = useState(() => !localOnly && user && hasDeviceLibrary() ? 'available' : 'hidden');
  const [importError, setImportError] = useState('');
  const pending = useStore(libraryStore, s => Object.keys(s.pendingFavorites).length + Object.keys(s.pendingPlaylists).length);
  const favorites = useStore(libraryStore, (s) => s.favorites);
  const order = useStore(libraryStore, (s) => s.favoriteOrder);
  const recent = useStore(libraryStore, (s) => s.recent);
  const playlistCount = useStore(libraryStore, (s) => Object.keys(s.importedPlaylists).length);
  const heart = useStore(heartStore, (s) => s.phase !== 'off');
  // 记住上次看的是哪一栏：从歌单返回时还停在歌单
  const [wantedTab, setTab] = useState<Tab>(() => {
    try {
      const saved = sessionStorage.getItem(TAB_KEY);
      if (saved === 'recent' || saved === 'favorites' || saved === 'offline') return saved;
      return localOnly ? 'device' : saved === 'playlists' ? 'playlists' : 'favorites';
    } catch {
      return localOnly ? 'device' : 'favorites';
    }
  });
  const offline = useOfflineLibrary(wantedTab === 'offline');
  const tab = wantedTab === 'offline' && !offline.supported ? (localOnly ? 'device' : 'favorites') : wantedTab;
  useEffect(() => {
    try {
      sessionStorage.setItem(TAB_KEY, wantedTab);
    } catch {
      /* 存不了就每次回到默认栏 */
    }
  }, [wantedTab]);

  useEffect(() => {
    if (localOnly) deviceLibrary().refresh();
    else void pullLibrary();
  }, [localOnly]);

  const favList = useMemo(() => order.map(id => favorites[id]).filter(Boolean), [order, favorites]);
  const list = tab === 'device' ? files : tab === 'favorites' ? favList : recent;

  const shelf = localOnly ? files : favList.length ? favList : recent;
  const tint = useTint(shelf[0]?.coverUrl ?? shelf[0]?.album?.coverUrl);
  const tabs: { key: Tab; label: string; n: number }[] = [
    ...(localOnly ? [{ key: 'device' as const, label: '本地音乐', n: files.length }] : []),
    { key: 'favorites', label: '收藏', n: order.length },
    ...(!localOnly ? [{ key: 'playlists' as const, label: '歌单', n: playlistCount }] : []),
    { key: 'recent', label: '最近播放', n: recent.length },
    ...(offline.supported ? [{ key: 'offline' as const, label: '离线', n: offline.library?.entries.length ?? 0 }] : []),
  ];
  const at = tabs.findIndex((t) => t.key === tab);

  return (
    <div className="page">
      <header className={`page-head shelf-head reveal ${tint ? 'tinted' : ''}`} style={tintVars(tint)}>
        <div className="detail-band" aria-hidden="true" />
        <div className="shelf-intro">
          <div className="kicker">唱片架 · Shelf</div>
          <h1 className="page-title">{user ? displayName(user) : '我的唱片架'}</h1>
        </div>
        <Crate tracks={shelf.slice(0, 4)} />
        {localOnly ? (
          <div className="account-line">
            <button className="btn" onClick={() => deviceLibrary().importFiles()}><Icon name="plus" size={16} /> 导入音乐</button>
          </div>
        ) : status === 'authenticated' && user ? (
          <div className="account-line">
            <Avatar user={user} size={28} />
            <span className="muted small account-mail">{user.email}{pending ? ` · ${pending} 项待同步` : ''}</span>
            {deviceImport !== 'hidden' && <button className="text-btn" disabled={deviceImport === 'busy'} onClick={async () => {
              setDeviceImport('busy');
              setImportError('');
              try {
                await importDeviceLibrary();
                setDeviceImport('hidden');
              } catch (error) {
                setImportError((error as Error).message);
                setDeviceImport('available');
              }
            }}>将本机收藏和歌单导入此账号</button>}
            {importError && <span role="alert">{importError}</span>}
            <a className="text-btn" href={href.account()}>
              个人中心
            </a>
          </div>
        ) : status === 'guest' ? (
          <div className="account-line">
            <span className="muted small">收藏只存在这台设备上。</span>
            <button className="text-btn" onClick={() => uiStore.set({ login: true })}>
              登录后同步
            </button>
          </div>
        ) : null}
      </header>

      <div className="shelf-tabs" role="tablist" style={{ '--at': at, '--n': tabs.length } as React.CSSProperties}>
        {tabs.map((t) => (
          <button key={t.key} role="tab" aria-label={`${t.label} ${t.n}`} aria-selected={tab === t.key} className={tab === t.key ? 'on' : ''} onClick={() => setTab(t.key)}>
            <span className="shelf-n">{String(t.n).padStart(2, '0')}</span>
            <span className="shelf-l">{t.label}</span>
          </button>
        ))}
      </div>

      {tab !== 'offline' && (tab === 'playlists' || list.length > 0) && (
        <div className="shelf-bar">
          <span className="mono faint">
            {tab === 'playlists' ? `${playlistCount} 张歌单` : `${list.length} 首${localOnly ? '' : ` · ${minutes(list)} 分钟`}`}
          </span>
          {tab !== 'playlists' && list.length > 0 && (
            <span className="shelf-actions">
              <button className="btn solid" onClick={() => playList(list)}>
                <Icon name="play" size={14} /> 全部播放
              </button>
              <button className="btn shelf-shuffle" onClick={() => playList(shuffled(list))} aria-label="随机播放" title="随机播放">
                <Icon name="shuffle" size={16} />
                <span>随机</span>
              </button>
              {!localOnly && (
                <button
                  className={`btn shelf-heart ${heart ? 'on' : ''}`}
                  onClick={() => startHeartbeat({ context: list })}
                  title="从正在听的或第一首收藏出发，在熟歌之间穿插相似的新歌"
                >
                  <Icon name={heart ? 'heartFill' : 'heart'} size={16} />
                  <span>心动模式</span>
                </button>
              )}
            </span>
          )}
        </div>
      )}

      {tab === 'offline' ? (
        offline.error ? <ErrorState error={offline.error} onRetry={offline.refresh} /> : (
          <OfflineShelf key={offline.generation} entries={offline.library?.entries ?? []} generation={offline.generation} />
        )
      ) : !localOnly && tab === 'playlists' ? (
        <Playlists />
      ) : list.length === 0 ? (
        <Empty title={tab === 'device' ? '唱片架还是空的' : tab === 'favorites' ? '还没有收藏' : '还没听过歌'}>
          <p className="muted">{tab === 'device' ? '从设备导入音乐，放上第一张唱片。' : tab === 'favorites' ? '在任意曲目旁点一下心形，它就会摆到这里。' : '放一首歌，这里就会记下来。'}</p>
        </Empty>
      ) : (
        <TrackList key={tab} tracks={list} showAlbum={!localOnly} covers />
      )}
    </div>
  );
}
