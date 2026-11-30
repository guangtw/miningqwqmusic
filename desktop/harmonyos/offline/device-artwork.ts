// The offline disc only accepts embedded artwork.
export const sized = (source?: string) => source?.startsWith('data:image/') ? source : undefined;
export const imageKey = (source: string) => source;
