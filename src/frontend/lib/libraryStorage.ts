import type { Track, ImportedPlaylist } from '../api/types';
import { readJSON } from './storage';

export type PlaylistOperation = 'upsert' | 'delete' | 'reorder';
export interface LibraryState {
  favorites: Record<string, Track>;
  favoriteOrder: string[];
  recent: Track[];
  revision: number;
  pendingFavorites: Record<string, boolean>;
  importedPlaylists: Record<string, ImportedPlaylist>;
  pendingPlaylists: Record<string, PlaylistOperation>;
  cloudParts: Record<string, string[]>;
  cloudSigs: Record<string, string>;
}

function emptyLibrary(): LibraryState {
  return { favorites: {}, favoriteOrder: [], recent: [], revision: 0, pendingFavorites: {},
    importedPlaylists: {}, pendingPlaylists: {}, cloudParts: {}, cloudSigs: {} };
}

const prefix = (owner?: string) => 'cph.library.v3.' + (owner ? 'user.' + encodeURIComponent(owner) : 'guest') + '/';

// Unscoped records from earlier versions remain a read-only guest baseline. An
// overlay also works when the device lacks space for a second whole-library copy.
const legacy = readJSON<Partial<LibraryState>>('cph.library', {});

// A record and its pending mutation are published in one localStorage write.
// Cloud signatures are disposable and reconstructed by the next snapshot.
export function persistLibrary(owner: string | undefined, previous: LibraryState, next: LibraryState) {
  const base = prefix(owner);
  function writeRows<T, P>(kind: string, before: Record<string, T>, after: Record<string, T>,
    oldPending: Record<string, P>, pending: Record<string, P>, baseline?: Record<string, T>) {
    if (before === after && oldPending === pending) return;
    for (const id of new Set([...Object.keys(before), ...Object.keys(after), ...Object.keys(oldPending), ...Object.keys(pending)])) {
      if (before[id] === after[id] && oldPending[id] === pending[id]) continue;
      const key = base + kind + '/' + id;
      if (after[id] === undefined && pending[id] === undefined && (owner || !baseline?.[id])) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify({ value: after[id], pending: pending[id] }));
    }
  }
  writeRows('favorite', previous.favorites, next.favorites, previous.pendingFavorites, next.pendingFavorites, legacy.favorites);
  writeRows('playlist', previous.importedPlaylists, next.importedPlaylists, previous.pendingPlaylists, next.pendingPlaylists, legacy.importedPlaylists);
  if (previous.cloudParts !== next.cloudParts) {
    for (const id of new Set([...Object.keys(previous.cloudParts), ...Object.keys(next.cloudParts)])) {
      if (previous.cloudParts[id] === next.cloudParts[id]) continue;
      if (next.cloudParts[id]) localStorage.setItem(base + 'parts/' + id, JSON.stringify(next.cloudParts[id]));
      else localStorage.removeItem(base + 'parts/' + id);
    }
  }
  for (const key of ['favoriteOrder', 'recent', 'revision'] as const) {
    if (previous[key] !== next[key]) localStorage.setItem(base + key, JSON.stringify(next[key]));
  }
}

export function readLibrary(owner?: string): LibraryState {
  const state = emptyLibrary();
  const base = prefix(owner);
  try {
    if (!owner) {
      state.favorites = { ...legacy.favorites };
      state.favoriteOrder = legacy.favoriteOrder ?? [];
      state.recent = legacy.recent ?? [];
      state.importedPlaylists = { ...legacy.importedPlaylists };
    }
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(base)) continue;
      const name = key.slice(base.length);
      if (name.startsWith('parts/')) {
        state.cloudParts[name.slice(6)] = readJSON<string[]>(key, []);
      } else if (name.startsWith('favorite/')) {
        const row = readJSON<{ value?: Track; pending?: boolean }>(key, {});
        const id = name.slice(9);
        if (row.value) state.favorites[id] = row.value;
        else delete state.favorites[id];
        if (typeof row.pending === 'boolean') state.pendingFavorites[id] = row.pending;
      } else if (name.startsWith('playlist/')) {
        const row = readJSON<{ value?: ImportedPlaylist; pending?: PlaylistOperation }>(key, {});
        const id = name.slice(9);
        if (row.value) state.importedPlaylists[id] = row.value;
        else delete state.importedPlaylists[id];
        if (row.pending) state.pendingPlaylists[id] = row.pending;
      }
    }
    const order = readJSON<string[]>(base + 'favoriteOrder', state.favoriteOrder);
    state.favoriteOrder = [...new Set([...order, ...Object.keys(state.favorites)])].filter(id => id in state.favorites);
    state.recent = readJSON(base + 'recent', state.recent);
    state.revision = readJSON(base + 'revision', 0);
  } catch { /* Storage may be unavailable in private browsing. */ }
  return state;
}
