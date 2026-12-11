package cn.miningqwq.music;

import static org.junit.Assert.*;

import org.junit.Test;

public class LyricPlacementTest {
    @Test public void cardOpensBelowUntilTheLyricSitsTooLow() {
        assertFalse(LyricPlacement.opensAbove(300, 180, 380, 2200));
        assertEquals(480, LyricPlacement.panelY(300, 180, 380, 80, 2200));
        assertTrue(LyricPlacement.opensAbove(1900, 180, 380, 2200));
        assertEquals(1520, LyricPlacement.panelY(1900, 180, 380, 80, 2200));
    }

    @Test public void cardStaysOnShortLandscapeScreens() {
        int y = LyricPlacement.panelY(300, 180, 380, 60, 700);
        assertTrue(y >= 60 && y + 380 <= 700);
    }

    @Test public void cardFollowsTheLyricSidewaysWithinTheScreen() {
        assertEquals(700, LyricPlacement.panelX(600, 1200, 1000, 2400));
        assertEquals(0, LyricPlacement.panelX(0, 800, 1000, 2400));
        assertEquals(1400, LyricPlacement.panelX(1600, 800, 1000, 2400));
    }

    @Test public void draggingSettlesOnTheCentreOnly() {
        assertEquals(500, LyricPlacement.snapToCentre(520, 1000, 2000, 36));
        assertEquals(540, LyricPlacement.snapToCentre(540, 1000, 2000, 36));
    }

    @Test public void sizesOutsideTheListFallBackToItsEnds() {
        assertEquals(LyricPlacement.lyricHeightDp(0, true), LyricPlacement.lyricHeightDp(-4, true), 0);
        assertEquals(LyricPlacement.lyricHeightDp(4, false), LyricPlacement.lyricHeightDp(9, false), 0);
        assertTrue(LyricPlacement.lyricHeightDp(2, true) > LyricPlacement.lyricHeightDp(2, false));
    }
}
