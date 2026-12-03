package cn.miningqwq.music;

import org.junit.Test;
import org.junit.Rule;
import org.junit.rules.TemporaryFolder;
import java.io.*;
import java.nio.file.Files;
import static org.junit.Assert.*;

public class WetTrackCacheTest {
    @Rule public TemporaryFolder tmp = new TemporaryFolder();
    private static class Grant implements WetTrackCache.Grant {
        boolean enabled = true;
        public String identity() { return "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"; }
        public boolean valid() { return enabled; }
    }
    @Test public void restartVerifiesEntireStereoFileAndRejectsCorruption() throws Exception {
        File root = tmp.newFolder(); Grant grant = new Grant();
        WetTrackCache store = new WetTrackCache(root);
        try (WetTrackCache.Write w = store.begin("201", 2, grant)) {
            w.append(new float[]{0.2f,0.3f,0.4f,0.5f},4); w.finish();
        }
        store = new WetTrackCache(root);
        try (RandomAccessFile audio = store.open("201",2,grant)) {
            assertNotNull(audio); assertEquals(0x52494646,audio.readInt());
        }
        try (RandomAccessFile damaged = new RandomAccessFile(new File(root,"201.wav"),"rw")) {
            damaged.seek(117); damaged.write(99);
        }
        assertNull(store.open("201",2,grant));
    }
    @Test public void shortLateOrRevokedWriterCannotCommitOrDeleteDownloads() throws Exception {
        File root = tmp.newFolder(); File download = new File(root,"201-download.wav");
        Files.write(download.toPath(),new byte[]{7}); Grant grant = new Grant();
        WetTrackCache store = new WetTrackCache(root);
        try (WetTrackCache.Write old = store.begin("201",2,grant);
             WetTrackCache.Write latest = store.begin("201",1,grant)) {
            assertThrows(IOException.class,old::finish);
            assertThrows(IOException.class,latest::finish);
            latest.append(new float[]{0.1f,0.2f},2); grant.enabled=false;
            assertThrows(IOException.class,latest::finish);
        }
        assertNull(store.open("201",1,grant)); assertTrue(download.exists());
    }

    @Test public void outputWorkerSnapshotsPcmAndRechecksBeforePublishing() throws Exception {
        File root = tmp.newFolder();
        WetTrackCache cache = new WetTrackCache(root);
        Grant grant = new Grant();
        PlayedPcmCapture capture = new PlayedPcmCapture(cache.begin("41", 1, grant), () -> true);
        float[] reusable = {.25f, -.25f};
        capture.append(reusable, reusable.length);
        reusable[0] = 0;
        capture.finish();
        capture.abort(); // decoder teardown after successful EOS
        capture.writer.join(3000);
        assertFalse(capture.writer.isAlive());
        try (RandomAccessFile file = new WetTrackCache(root).reopen("41", grant, 60000)) {
            assertNotNull(file);
            file.seek(116);
            assertEquals(.25f, Float.intBitsToFloat(Integer.reverseBytes(file.readInt())), 0);
        }
        PlayedPcmCapture revoked = new PlayedPcmCapture(cache.begin("41", 1, grant), () -> false);
        revoked.append(reusable, 2);
        revoked.finish();
        revoked.writer.join(3000);
        assertFalse(revoked.writer.isAlive());
        assertNull(cache.reopen("41", grant, 60000));
        assertEquals(0, root.list().length);
    }
}
