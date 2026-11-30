// A local filename is an opaque AVPlayer selection, never a URL for ArkWeb to fetch.
export const music = {
  playUrl: async (id: string) => ({ url: id, preview: false }),
  lyric: async (trackId: string) => ({ trackId, lines: [] }),
};
