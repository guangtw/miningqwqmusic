package cn.miningqwq.music;

import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

public class MediaArtworkTest {
    @Test public void usesBoundedPublicCdnThumbnail() throws Exception {
        assertEquals("https://p1.music.126.net/path/cover.jpg?param=256y256",
                MediaArtwork.thumbnail("https://p1.music.126.net/path/cover.jpg?param=1000y1000").toString());
    }

    @Test public void rejectsOtherOriginsAndPorts() throws Exception {
        assertNull(MediaArtwork.thumbnail("https://p1.music.126.net.example.test/cover.jpg"));
        assertNull(MediaArtwork.thumbnail("https://example.test@p1.music.126.net/cover.jpg"));
        assertNull(MediaArtwork.thumbnail("https://p1.music.126.net:8443/cover.jpg"));
        assertNull(MediaArtwork.thumbnail("http://p1.music.126.net/cover.jpg"));
    }
}
