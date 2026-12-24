import { useEffect } from 'react';
import { RecordStoreShell } from './RecordStoreShell';
import { DmNotice } from './components/DmNotice';
import { ClientUpdateNotice } from './components/ClientUpdateNotice';
import { ShareDialog } from './components/ShareDialog';
import { ListenDrawer, ListenInviteCard } from './components/ListenDrawer';
import { LoginDialog } from './components/LoginDialog';
import { MiningDialog } from './components/MiningDialog';
import { ImportDialog, PlaylistDialog } from './components/PlaylistDialogs';
import { Empty } from './components/States';
import { TrackMenu } from './components/TrackMenu';
import { restoreSession, watchSessionRecovery } from './lib/account';
import { watchAccountEvents } from './lib/events';
import { watchSocial } from './lib/friends';
import { watchListen } from './lib/listen';
import { watchPresence } from './lib/presence';
import { href, useRoute, type Route } from './lib/router';
import { Charts } from './views/Charts';
import { AlbumView, ArtistView, PlaylistView } from './views/Collection';
import { Home } from './views/Home';
import { AccountView } from './views/AccountView';
import { AdminView } from './views/Admin';
import { Library } from './views/Library';
import { ChatView } from './views/Chat';
import { FriendsView } from './views/Friends';
import { MyPlaylistView } from './views/MyPlaylist';
import { RadioView } from './views/Radio';
import { SearchView } from './views/SearchView';
import { SettingsView } from './views/SettingsView';
import { HelpView } from './views/HelpView';
import { DownloadView } from './views/DownloadView';
import { isNativeClient } from './lib/clientDownloads';
import { SharedPlaylistView } from './views/SharedPlaylist';

function ClientDownloadRoute({ topic }: { topic: string }) {
  const native = isNativeClient();
  useEffect(() => {
    if (native) location.replace(href.settings());
  }, [native]);
  return native ? <SettingsView /> : <DownloadView topic={topic} />;
}

function View({ route }: { route: Route }) {
  const [section, id] = route.parts;
  // 详情页都按 id 给 key：从歌单 A 直接换到 B 时整页重来，A 上的「再点一次删除」、没提交的顺序不会带到 B
  switch (section) {
    case undefined:
      return <Home />;
    case 'playlist':
      return <PlaylistView key={`playlist:${id}`} id={id} source="playlist" />;
    case 'mine':
      return <MyPlaylistView key={id} id={id} />;
    case 'toplist':
      return <PlaylistView key={`toplist:${id}`} id={id} source="toplist" />;
    case 'album':
      return <AlbumView key={id} id={id} />;
    case 'artist':
      return <ArtistView key={id} id={id} />;
    case 'search':
      return <SearchView q={route.query.get('q') ?? ''} type={route.query.get('type') ?? ''} />;
    case 'charts':
      return <Charts />;
    case 'radio':
      return <RadioView />;
    case 'library':
      return <Library />;
    case 'settings':
      return <SettingsView />;
    case 'help':
      return <HelpView topic={route.query.get('q') ?? ''} />;
    case 'download':
      return <ClientDownloadRoute topic={route.query.get('q') ?? ''} />;
    case 'admin':
      return <AdminView />;
    case 'account':
      return <AccountView />;
    case 'friends':
      return <FriendsView />;
    case 'chat':
      if (route.parts[2] === 'shared' && route.parts[3]) return <SharedPlaylistView key={route.parts[3]} peerId={id} messageId={route.parts[3]} />;
      return <ChatView key={id} peerId={id} />;
    default:
      return (
        <div className="page">
          <Empty title="这一面没有刻纹">
            <a className="btn" href={href.home()} style={{ marginTop: 18 }}>
              回到首页
            </a>
          </Empty>
        </div>
      );
  }
}

export function App() {
  const route = useRoute();

  useEffect(() => {
    const stop = watchSessionRecovery();
    void restoreSession();
    watchSocial();
    const stopListen = watchListen();
    const stopEvents = watchAccountEvents();
    const stopPresence = watchPresence();
    return () => { stopPresence(); stopEvents?.(); stopListen?.(); stop(); };
  }, []);

  return (
    <RecordStoreShell overlays={
      <>
        <ListenDrawer />
        <div className="notice-stack">
          <ListenInviteCard />
          <DmNotice />
          <ClientUpdateNotice />
        </div>
        <LoginDialog />
        <MiningDialog />
        <PlaylistDialog />
        <ImportDialog />
        <TrackMenu />
        <ShareDialog />
      </>
    }>
      <View route={route} />
    </RecordStoreShell>
  );
}
