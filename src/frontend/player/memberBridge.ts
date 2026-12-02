export interface MemberCursor { id: string; index: number; position: number; playing: boolean; route?: string; history?: number[] }
interface MemberBridge {
  version: number;
  maxTracks?: number;
  soundOptions?: boolean;
  shuffle?: boolean;
  wetCache?: boolean;
  trackMetadata?: boolean;
  preparedHandoff?: boolean;
  start(data: object): Promise<void>;
  take(): Promise<MemberCursor>;
  stop(): Promise<void>;
}
export function memberBridge() {
  const bridge = (window as Window & { MiningMemberQueue?: MemberBridge }).MiningMemberQueue;
  return bridge?.version === 1 && typeof bridge.start === 'function' && typeof bridge.take === 'function'
    && typeof bridge.stop === 'function' ? bridge : undefined;
}
