package cn.miningqwq.music;

import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.File;
import java.nio.file.Files;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class NativeOfflineReadbackTest {
    @Rule public TemporaryFolder storage = new TemporaryFolder();

    @Test public void detectsMissingTruncatedAndModifiedPrivateCopies() throws Exception {
        File audio = new File(storage.getRoot(), "track.audio");
        String md5 = "900150983cd24fb0d6963f7d28e17f72"; // MD5 of abc
        assertFalse(NativeOfflineAudio.matchesFile(audio, 3, md5));

        Files.write(audio.toPath(), new byte[]{'a', 'b', 'c'});
        assertTrue(NativeOfflineAudio.matchesFile(audio, 3, md5));
        Files.write(audio.toPath(), new byte[]{'a', 'b', 'd'});
        assertFalse(NativeOfflineAudio.matchesFile(audio, 3, md5));
        Files.write(audio.toPath(), new byte[]{'a', 'b'});
        assertFalse(NativeOfflineAudio.matchesFile(audio, 3, md5));
    }
}
