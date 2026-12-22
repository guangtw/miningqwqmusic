import { music, type Track } from '../api';
import { playList } from '../player/player';
import { toast } from './toast';

export type QuickPlayType = 'playlist' | 'toplist' | 'album' | 'artist';

const load: Record<QuickPlayType, (id: string) => Promise<Track[]>> = {
  playlist: async (id) => (await music.playlist(id)).tracks,
  toplist: async (id) => (await music.toplist(id)).tracks,
  album: async (id) => (await music.album(id)).tracks,
  artist: async (id) => (await music.artist(id)).topTracks,
};

/** 不进详情页，直接把一张歌单、榜单、专辑或一位艺人的热门歌放上唱机 */
export async function quickPlay(type: QuickPlayType, id: string) {
  try {
    const tracks = await load[type](id);
    if (tracks.length) playList(tracks);
    else toast('这里面暂时没有能放的歌。');
  } catch (e) {
    toast((e as Error).message, { tone: 'error' });
  }
}
