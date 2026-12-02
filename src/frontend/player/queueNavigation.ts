import type { Track } from '../api/types';

export type PlayMode = 'order' | 'loop' | 'one' | 'shuffle';

/** Explicitly queued tracks retain their position in shuffle mode. */
export function nextQueueIndex(queue: Track[], from: number, mode: PlayMode, upNext: ReadonlySet<string>) {
  const following = from + 1;
  if (queue[following] && upNext.has(queue[following].id)) return following;
  if (mode !== 'shuffle' || queue.length < 2) return following % queue.length;
  if (!queue[from]) return Math.floor(Math.random() * queue.length);
  // Sample uniformly from every index except the current one.
  const choice = Math.floor(Math.random() * (queue.length - 1));
  return choice < from ? choice : choice + 1;
}
