import { Fragment } from 'react';
import { hasId, music, type Playlist, type Track } from '../api';
import { DetailHeader } from '../components/DetailHeader';
import { Icon, type IconName } from '../components/Icon';
import { ErrorState, Loading } from '../components/States';
import { TrackList } from '../components/TrackList';
import { formatDate, formatTime } from '../lib/format';
import { getPreview } from '../lib/motion';
import { href } from '../lib/router';
import { useAsync } from '../lib/useAsync';
import { libraryStore } from '../lib/account';
import { heartStore, startHeartbeat } from '../lib/heartMode';
import { deletePlaylist, kindOf, linkPlaylist } from '../lib/playlists';
import { openShare, sharedAlbum, sharedPlaylist, type ShareTarget } from '../lib/share';
import { useStore } from '../lib/store';
import { toast } from '../lib/toast';
import { playList } from '../player/player';
import { openTrackMenu } from '../player/ui';

export function totalTime(tracks: Track[]) {
  const ms = tracks.reduce((s, t) => s + t.durationMs, 0);
  const min = Math.round(ms / 60000);
  return min >= 60 ? `${Math.floor(min / 60)} 小时 ${min % 60} 分` : formatTime(ms);
}

/** 这个版本有没有心动模式（鸿蒙本机曲库版没有） */
export const heartbeatAvailable = process.env.NEXT_PUBLIC_HARMONY_DEVICE_LIBRARY !== '1';

/**
 * 详情页的两个主按钮：放上唱机 + 心动模式（没有心动模式的版本换成随机）。
 * 心动模式用脉搏线图标，不再借收藏的爱心——爱心只表示「收藏」。
 */
export function PlayActions({ tracks }: { tracks: Track[] }) {
  return (
    <>
      <button className="btn solid" onClick={() => playList(tracks)} disabled={!tracks.length}>
        <Icon name="play" /> 放上唱机
      </button>
      {heartbeatAvailable ? <HeartbeatButton tracks={tracks} /> : <ShuffleButton tracks={tracks} />}
    </>
  );
}

function ShuffleButton({ tracks }: { tracks: Track[] }) {
  return (
    <button className="btn" onClick={() => playList(shuffled(tracks))} disabled={!tracks.length}>
      <Icon name="shuffle" /> 随机播放
    </button>
  );
}

const shuffled = (tracks: Track[]) => [...tracks].sort(() => Math.random() - 0.5);

/** 心动模式：开着时亮起来，脉搏线一下下走 */
export function HeartbeatButton({ tracks, label = '心动模式' }: { tracks: Track[]; label?: string }) {
  const on = useStore(heartStore, (s) => s.phase !== 'off');
  return (
    <button
      className={`btn beat ${on ? 'on' : ''}`}
      onClick={() => startHeartbeat({ context: tracks })}
      disabled={!tracks.length}
      title={on ? '心动模式开着：点一下从这里重新出发' : '从这里的收藏出发，在熟歌之间穿插相似的新歌'}
    >
      <Icon name="pulse" /> {label}
    </button>
  );
}

/** 次要操作：一排带字的小图标（手机上图标在上、字在下，桌面上图标在左）。字一直在，不会认错 */
export function Tool({
  icon,
  label,
  className = '',
  ...rest
}: { icon: IconName; label: string } & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button className={`tool-btn ${className}`} {...rest}>
      <Icon name={icon} />
      <span className="tool-label">{label}</span>
    </button>
  );
}

/** 有心动模式时随机退到次要操作里；没有时它已经是主按钮了 */
export function ShuffleTool({ tracks }: { tracks: Track[] }) {
  if (!heartbeatAvailable) return null;
  return <Tool icon="shuffle" label="随机" onClick={() => playList(shuffled(tracks))} disabled={!tracks.length} />;
}

export function AddTool({ tracks }: { tracks: Track[] }) {
  if (!tracks.length) return null;
  return <Tool icon="listAdd" label="加到歌单" onClick={(e) => openTrackMenu(e, tracks, { addOnly: true })} aria-haspopup="menu" />;
}

/** 分享给好友：卡片上只放展示用的快照，对方打开时按 id 重新取 */
export function ShareTool({ target }: { target: ShareTarget }) {
  return <Tool icon="share" label="分享" onClick={() => openShare(target)} />;
}

/** 网易云歌单：收进唱片架（只存索引，打开时实时拉） */
function KeepTool({ p }: { p: Playlist }) {
  const kept = useStore(libraryStore, (s) => {
    const x = s.importedPlaylists[p.id];
    return !!x && kindOf(x) === 'linked';
  });
  return (
    <Tool
      icon={kept ? 'heartFill' : 'heart'}
      label={kept ? '已收藏' : '收藏'}
      className={kept ? 'on' : ''}
      aria-pressed={kept}
      aria-label={kept ? '已收藏歌单' : '收藏歌单'}
      onClick={() => {
        if (kept) {
          void deletePlaylist(p.id);
          toast('已从唱片架取下这张歌单。');
        } else {
          void linkPlaylist(p);
          toast(`《${p.name}》收进唱片架了。`);
        }
      }}
    />
  );
}

/** 歌单和榜单结构一样，只是取数接口不同 */
export function PlaylistView({ id, source }: { id: string; source: 'playlist' | 'toplist' }) {
  const heroKey = `${source}:${id}`;
  const { data: p, error, loading, reload } = useAsync(() => (source === 'toplist' ? music.toplist(id) : music.playlist(id)), [id, source], heroKey);
  const preview = getPreview(heroKey);
  const kind = source === 'toplist' ? '榜单' : '歌单';

  return (
    <div className="page">
      {/* 预览和正式数据共用同一个头部，数据回来时只补内容，不重新挂载（否则封面和标题会闪一下） */}
      {(p || (loading && preview)) && (
        <DetailHeader
          heroKey={heroKey}
          kind={kind}
          title={p?.name ?? preview!.title}
          coverUrl={p?.coverUrl ?? preview?.coverUrl}
          description={p?.description}
          meta={p && [`${p.tracks.length} 首`, p.tracks.length > 0 && totalTime(p.tracks)]}
          actions={p && <PlayActions tracks={p.tracks} />}
          tools={
            p && (
              <>
                {source === 'playlist' && <KeepTool p={p} />}
                <ShuffleTool tracks={p.tracks} />
                <AddTool tracks={p.tracks} />
                {source === 'playlist' && (
                  <ShareTool target={{ kind: 'playlist', playlist: sharedPlaylist({ ...p, trackCount: p.tracks.length }) }} />
                )}
              </>
            )
          }
          pending={!p}
        />
      )}
      {loading && <Loading />}
      {error && <ErrorState error={error} onRetry={reload} />}
      {p && <TrackList tracks={p.tracks} covers />}
    </div>
  );
}

export function AlbumView({ id }: { id: string }) {
  const heroKey = `album:${id}`;
  const { data: a, error, loading, reload } = useAsync(() => music.album(id), [id], heroKey);
  const preview = getPreview(heroKey);
  return (
    <div className="page">
      {(a || (loading && preview)) && (
        <DetailHeader
          heroKey={heroKey}
          kind={a ? `专辑${a.publishTime ? ` · ${formatDate(a.publishTime)}` : ''}` : '专辑'}
          title={a?.name ?? preview!.title}
          coverUrl={a?.coverUrl ?? preview?.coverUrl}
          byline={a?.artists.map((r, i) => (
            <Fragment key={`${r.id}-${i}`}>
              {i > 0 && ' / '}
              {hasId(r.id) ? <a href={href.artist(r.id)}>{r.name}</a> : r.name}
            </Fragment>
          ))}
          description={a?.description}
          meta={a && [`${a.tracks.length} 首`, a.tracks.length > 0 && totalTime(a.tracks)]}
          actions={a && <PlayActions tracks={a.tracks} />}
          tools={
            a && (
              <>
                <ShuffleTool tracks={a.tracks} />
                <AddTool tracks={a.tracks} />
                <ShareTool target={{ kind: 'album', album: sharedAlbum({ ...a, trackCount: a.tracks.length }) }} />
              </>
            )
          }
          pending={!a}
        />
      )}
      {loading && <Loading />}
      {error && <ErrorState error={error} onRetry={reload} />}
      {a && <TrackList tracks={a.tracks} sides showAlbum={false} />}
    </div>
  );
}

export function ArtistView({ id }: { id: string }) {
  const heroKey = `artist:${id}`;
  const { data: a, error, loading, reload } = useAsync(() => music.artist(id), [id], heroKey);
  const preview = getPreview(heroKey);
  return (
    <div className="page">
      {(a || (loading && preview)) && (
        <DetailHeader
          heroKey={heroKey}
          kind="艺人"
          title={a?.name ?? preview!.title}
          coverUrl={a?.coverUrl ?? preview?.coverUrl}
          description={a?.briefDesc}
          meta={a && [`热门 ${a.topTracks.length} 首`]}
          actions={a && <PlayActions tracks={a.topTracks} />}
          tools={
            a && (
              <>
                <ShuffleTool tracks={a.topTracks} />
                <AddTool tracks={a.topTracks} />
              </>
            )
          }
          round
          pending={!a}
        />
      )}
      {loading && <Loading />}
      {error && <ErrorState error={error} onRetry={reload} />}
      {a && <TrackList tracks={a.topTracks} covers />}
    </div>
  );
}
