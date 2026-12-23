import { isPlayQualityLevel } from '@/src/lib/play-quality';
import type { PlayQualityLevel } from '@/src/types/music';

// The DSP revision is independent of the session transport protocol.
export const MINING_PROFILE = 'inear-v5';

export type MiningInput = { inputLevel?: PlayQualityLevel; inputBitrate?: number };

// The resolver can return the requested tier as a fallback. It is not
// evidence of the recording's quality, even for a 24-bit FLAC rendition.
export function miningInput(source: { level?: unknown; levelInferred?: boolean; bitrate?: unknown }): MiningInput {
  const { level, bitrate } = source;
  const input: MiningInput = {};
  if (!source.levelInferred && typeof level === 'string' && isPlayQualityLevel(level)) input.inputLevel = level;
  if (typeof bitrate === 'number' && Number.isSafeInteger(bitrate) && bitrate >= 1000 && bitrate <= 100000000) {
    input.inputBitrate = bitrate;
  }
  return input;
}
