package cn.miningqwq.music;

/** Where the floating lyric and its control card go. Plain arithmetic, so it can be tested without a device. */
final class LyricPlacement {
    /** Matches the type sizes and line heights in desktop/mobile/overlay.tsx and overlay.html. */
    static final int[] SIZES = {16, 18, 20, 23, 27};
    private LyricPlacement() {}

    static int clamp(int value, int min, int max) { return Math.max(min, Math.min(value, Math.max(min, max))); }

    static float lyricHeightDp(int size, boolean twoLines) {
        return 16 + SIZES[clamp(size, 0, SIZES.length - 1)] * 1.4f * (twoLines ? 1.66f : 1);
    }

    /** Dragging near the middle of the screen settles on it. */
    static int snapToCentre(int x, int width, int screen, int threshold) {
        int centre = (screen - width) / 2;
        return Math.abs(x - centre) <= threshold ? centre : x;
    }

    /** The lyric never moves for its controls: they open below it, or above when it sits low on the screen. */
    static boolean opensAbove(int lyricY, int lyricHeight, int panelHeight, int bottom) {
        return lyricY + lyricHeight + panelHeight > bottom;
    }

    static int panelY(int lyricY, int lyricHeight, int panelHeight, int top, int bottom) {
        int y = opensAbove(lyricY, lyricHeight, panelHeight, bottom) ? lyricY - panelHeight : lyricY + lyricHeight;
        return clamp(y, top, bottom - panelHeight);
    }

    /** Centred on the lyric, held inside the screen edges. */
    static int panelX(int lyricX, int lyricWidth, int panelWidth, int screen) {
        return clamp(lyricX + (lyricWidth - panelWidth) / 2, 0, screen - panelWidth);
    }
}
