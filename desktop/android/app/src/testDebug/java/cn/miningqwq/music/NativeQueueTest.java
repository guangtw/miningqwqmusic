package cn.miningqwq.music;

import org.junit.Test;
import java.util.Arrays;
import java.util.Collections;
import static org.junit.Assert.*;

public class NativeQueueTest {
    private NativeQueue.Track track(String id) { return new NativeQueue.Track(id, "sample", 10000); }
    @Test public void largeShuffleQueueMaintainsAbsoluteIndexAndHistory() {
        java.util.ArrayList<NativeQueue.Track> tracks = new java.util.ArrayList<>();
        for (int i = 1; i <= 754; ++i) tracks.add(track(Integer.toString(i)));
        NativeQueue q = new NativeQueue();
        q.replace(tracks, 610);
        assertTrue(q.shuffle());
        assertNotEquals(610, q.index());
        assertTrue(q.shufflePrevious());
        assertEquals("611", q.current().id);
    }
    @Test public void replacementAndStopInvalidateOldCallbacks() {
        NativeQueue q = new NativeQueue();
        long first = q.replace(Collections.singletonList(track("1")), 0);
        long second = q.replace(Collections.singletonList(track("2")), 0);
        assertFalse(q.accepts(first)); assertTrue(q.accepts(second));
        q.stop(); assertFalse(q.accepts(second)); assertNull(q.current());
    }
    @Test public void nextPreviousAndSeekHaveNewGenerations() {
        NativeQueue q = new NativeQueue(); long token = q.replace(Arrays.asList(track("1"), track("2")), 0);
        assertTrue(q.next()); assertFalse(q.accepts(token)); assertEquals("2", q.current().id);
        token = q.generation(); assertFalse(q.next()); assertTrue(q.accepts(token));
        assertTrue(q.previous()); token = q.generation(); q.seek(); assertFalse(q.accepts(token));
        q.pause(true); assertTrue(q.paused()); q.pause(false); assertFalse(q.paused());
    }
    @Test public void invalidReplacementCannotReplacePlayingQueue() {
        NativeQueue q = new NativeQueue(); long token = q.replace(Collections.singletonList(track("1")), 0);
        assertThrows(IllegalArgumentException.class, () -> q.replace(Collections.emptyList(), 0));
        assertThrows(IllegalArgumentException.class, () -> new NativeQueue.Track("https://example.test/x", "x", 1));
        assertTrue(q.accepts(token)); assertEquals("1", q.current().id);
    }
}
