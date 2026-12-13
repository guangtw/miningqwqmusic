import { PLAY_QUALITY_LEVELS, toPlayQualityLevel } from "@/src/lib/play-quality";
import type { PlayQualityLevel, PlaySource, PlaySourceRequestOptions, TrackQualityAvailability } from "@/src/types/music";

export type ApiQualityLevel = PlayQualityLevel | "vivid";
const immerseTypes = ["c512", "ste2", "aac2", "c51", "ste", "aac"] as const;
export type ApiPlaySourceRequestOptions = Omit<PlaySourceRequestOptions, "level"> & {
  forMining?: true;
  level?: ApiQualityLevel;
  immerseType?: (typeof immerseTypes)[number];
};
export type ApiPlaySource = Omit<PlaySource, "level" | "requestedLevel"> & {
  level?: ApiQualityLevel;
  requestedLevel?: ApiQualityLevel;
};
export type ApiQualityAvailability = Omit<TrackQualityAvailability, "availableLevels" | "fallbackMap"> & {
  availableLevels: ApiQualityLevel[];
  fallbackMap: Partial<Record<ApiQualityLevel, ApiQualityLevel>>;
};

export const API_QUALITY_LEVELS: readonly ApiQualityLevel[] = [
  ...PLAY_QUALITY_LEVELS.filter(level => level !== "jymaster"), "vivid", "jymaster"
];

export function parseApiQualityLevel(value?: string | null): ApiQualityLevel | undefined {
  return value?.trim() === "vivid" ? "vivid" : toPlayQualityLevel(value);
}

export function toImmerseType(value: string | null): ApiPlaySourceRequestOptions["immerseType"] {
  return immerseTypes.find(type => type === value);
}

export function qualityFallback(requested: ApiQualityLevel, available: readonly ApiQualityLevel[]) {
  const supported = API_QUALITY_LEVELS.filter(level => available.includes(level) && (requested === "vivid" || level !== "vivid"));
  return supported.filter(level => API_QUALITY_LEVELS.indexOf(level) <= API_QUALITY_LEVELS.indexOf(requested)).at(-1) ?? supported[0];
}
