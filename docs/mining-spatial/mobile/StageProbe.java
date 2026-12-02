import cn.miningqwq.music.FrozenStage;
import java.io.*;
import java.lang.management.ManagementFactory;
import java.nio.*;
import java.nio.file.*;
import java.util.Arrays;

/** Lab sink, with the same block interface as the Android PCM player. */
class StageProbe {
    public static void main(String[] args) throws Exception {
        ByteBuffer bank = ByteBuffer.wrap(Files.readAllBytes(Path.of(args[0]))).order(ByteOrder.LITTLE_ENDIAN);
        float[][] kernels = new float[3][];
        for (int i = 0; i < kernels.length; i++) {
            kernels[i] = new float[bank.getInt()];
            for (int j = 0; j < kernels[i].length; j++) kernels[i][j] = bank.getFloat();
        }
        FrozenStage dsp = new FrozenStage(kernels);
        float[] block = new float[2 * 384];
        byte[] pcm = new byte[block.length * 2];
        ByteBuffer output = ByteBuffer.allocate(block.length * 4).order(ByteOrder.LITTLE_ENDIAN);
        var thread = ManagementFactory.getThreadMXBean();
        long start = System.nanoTime(), cpu = thread.getCurrentThreadCpuTime();
        long firstBlock = 0, maxBlock = 0;
        int frames = 0, flush = FrozenStage.LATENCY;
        try (var in = new BufferedInputStream(Files.newInputStream(Path.of(args[1])));
             var out = new BufferedOutputStream(Files.newOutputStream(Path.of(args[2])))) {
            // Input is raw stereo s16le, already decoded by the lab.
            while (true) {
                int bytes = in.readNBytes(pcm, 0, pcm.length);
                if ((bytes & 3) != 0) throw new IOException("Incomplete stereo frame");
                int n = bytes / 4;
                if (n == 0) {
                    if (flush == 0) break;
                    n = Math.min(flush, block.length / 2);
                    Arrays.fill(block, 0);
                    flush -= n;
                } else {
                    ByteBuffer samples = ByteBuffer.wrap(pcm).order(ByteOrder.LITTLE_ENDIAN);
                    for (int i = 0; i < 2 * n; i++) block[i] = samples.getShort() / 32768f;
                    frames += n;
                }
                long begin = System.nanoTime();
                dsp.process(block, n);
                long elapsed = System.nanoTime() - begin;
                if (firstBlock == 0) firstBlock = elapsed;
                maxBlock = Math.max(maxBlock, elapsed);
                output.clear();
                for (int i = 0; i < 2 * n; i++) output.putFloat(block[i]);
                out.write(output.array(), 0, output.position());
            }
        }
        System.out.printf(java.util.Locale.ROOT,
                "{\"frames\":%d,\"wallMs\":%.3f,\"threadCpuMs\":%.3f,\"firstBlockMs\":%.3f,\"maxBlockMs\":%.3f}%n",
                frames, (System.nanoTime()-start)/1e6, (thread.getCurrentThreadCpuTime()-cpu)/1e6,
                firstBlock/1e6, maxBlock/1e6);
    }
}
