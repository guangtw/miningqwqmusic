package cn.miningqwq.music;

import java.io.File;
import java.io.RandomAccessFile;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.file.Files;
import java.nio.file.Path;

// Runs in a separate JVM for each cold read/write. The bank is the shipped 48 kHz asset.
public class WetCacheFixture {
    public static void main(String[] args) throws Exception {
        Path root = Path.of(args[1]);
        WetTrackCache cache = new WetTrackCache(root.toFile());
        WetTrackCache.Grant grant = new WetTrackCache.Grant() {
            public String identity() { return "a".repeat(64); }
            public boolean valid() { return true; }
        };
        int frames = 6144;
        if (args[0].equals("write")) {
            float[][] kernels = {new float[1825], new float[1825], new float[2546]};
            ByteBuffer bank = ByteBuffer.wrap(Files.readAllBytes(Path.of(args[2]))).order(ByteOrder.LITTLE_ENDIAN);
            for (float[] kernel : kernels) for (int i = 0; i < kernel.length; i++) kernel[i] = bank.getFloat();
            FrozenStage stage = new FrozenStage(kernels);
            float[] pcm = new float[frames * 2];
            for (int i = 0; i < frames; i++) {
                pcm[i*2] = (float)(0.15 * Math.sin(i * 0.08));
                pcm[i*2+1] = (float)(0.20 * Math.cos(i * 0.11));
            }
            stage.process(pcm, frames);
            ByteBuffer expected = ByteBuffer.allocate(frames * 8).order(ByteOrder.LITTLE_ENDIAN);
            expected.asFloatBuffer().put(pcm);
            Files.write(Path.of(args[3]), expected.array());
            try (WetTrackCache.Write write = cache.begin("101", frames, grant)) {
                write.append(pcm, pcm.length);
                write.finish();
            }
        } else {
            try (RandomAccessFile verified = cache.open("102", frames, grant)) {
                if (verified == null) throw new AssertionError("cold read rejected");
                verified.seek(116);
                byte[] pcm = new byte[frames * 8];
                verified.readFully(pcm);
                if (!java.util.Arrays.equals(pcm, Files.readAllBytes(Path.of(args[3]))))
                    throw new AssertionError("PCM changed");
            }
        }
    }
}
