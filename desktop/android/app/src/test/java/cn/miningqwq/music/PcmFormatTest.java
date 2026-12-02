package cn.miningqwq.music;

import org.junit.Test;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import static org.junit.Assert.*;

public class PcmFormatTest {
    @Test public void formatGateSupportsFrozenBankRatesAndKeepsMonoDry() {
        assertTrue(new PcmFormat(48000, 2, PcmFormat.PCM_16).supportsMining());
        assertTrue(new PcmFormat(48000, 2, PcmFormat.PCM_FLOAT).supportsMining());
        assertTrue(new PcmFormat(44100, 2, PcmFormat.PCM_16).supportsMining());
        assertFalse(new PcmFormat(48000, 1, PcmFormat.PCM_16).supportsMining());
        assertThrows(IllegalArgumentException.class, () -> new PcmFormat(48000, 6, PcmFormat.PCM_16));
        assertThrows(IllegalArgumentException.class, () -> new PcmFormat(48000, 2, 99));
    }
    @Test public void decodesPcm16AndFloatAndRespectsWholeFrames() {
        PcmFormat stereo = new PcmFormat(48000, 2, PcmFormat.PCM_16);
        ByteBuffer samples = ByteBuffer.allocate(8).order(ByteOrder.nativeOrder());
        samples.putShort(Short.MIN_VALUE).putShort((short)16384).putShort((short)100).flip();
        float[] out = new float[4];
        assertEquals(2, stereo.readFloats(samples, out));
        assertEquals(-1f, out[0], 0); assertEquals(.5f, out[1], 0);
        assertEquals(2, samples.remaining());
        PcmFormat mono = new PcmFormat(44100, 1, PcmFormat.PCM_FLOAT);
        samples = ByteBuffer.allocate(8).order(ByteOrder.nativeOrder()).putFloat(.25f).putFloat(-.75f);
        samples.flip(); assertEquals(2, mono.readFloats(samples, out));
        assertEquals(.25f, out[0], 0); assertEquals(-.75f, out[1], 0);
    }
    @Test public void packedFlacOutputPreservesSign() {
        ByteBuffer input = ByteBuffer.wrap(new byte[]{0,0,-128,0,0,64});
        float[] out = new float[2];
        assertEquals(2, new PcmFormat(44100, 2, PcmFormat.PCM_24).readFloats(input,out));
        assertArrayEquals(new float[]{-1,.5f},out,0);
    }
    @Test public void firstPlayClockIncludesSeekOffsetAndDoesNotAdvanceWhileFrozen() {
        PcmFormat output = new PcmFormat(48000, 2, PcmFormat.PCM_FLOAT);
        assertEquals(116062,output.positionMs(116000,2976,8192));
        assertEquals(120113,output.positionMs(116000,197424,208000));
        assertEquals(120113,output.positionMs(116000,197424,215000));
    }
    @Test public void seekRoundsUpAndLimitsToDecoderBuffer() {
        PcmFormat pcm = new PcmFormat(48000, 2, PcmFormat.PCM_16);
        assertEquals(48, pcm.skipFrames(1_001_000, 1_000_000, 100));
        assertEquals(1, pcm.skipFrames(1_000_001, 1_000_000, 100));
        assertEquals(10, pcm.skipFrames(2_000_000, 1_000_000, 10));
        assertEquals(0, pcm.skipFrames(1_000, 2_000, 10));
    }
    @Test public void clockUsesRenderedHeadAndNeverQueuedFrames() {
        PcmFormat pcm = new PcmFormat(48000, 2, PcmFormat.PCM_16);
        assertEquals(1500, pcm.positionMs(1000, 24000, 48000));
        assertEquals(2000, pcm.positionMs(1000, 96000, 48000));
    }
    @Test public void partialWritesAdvanceOnlyByAcceptedWholeFrames() throws Exception {
        PcmWriteCursor cursor = new PcmWriteCursor(8, 2);
        assertEquals(1, cursor.accept(2)); assertEquals(2, cursor.offset());
        assertEquals(0, cursor.accept(0)); assertEquals(6, cursor.remaining());
        assertThrows(java.io.IOException.class, () -> cursor.accept(3));
        assertThrows(java.io.IOException.class, () -> cursor.accept(-1));
        assertThrows(java.io.IOException.class, () -> cursor.accept(8));
        assertEquals(3, cursor.accept(6)); assertTrue(cursor.done());
    }
    @Test public void miningBecomesCurrentOnlyWhenThePlaybackHeadPassesItsFirstFullFrame() {
        PcmFormat.HeadCounter head = new PcmFormat.HeadCounter();
        assertFalse(head.reachedMining(4096));
        head.expectMining(6689);
        assertFalse(head.reachedMining(6688));
        assertTrue(head.reachedMining(6690));
        assertFalse(head.reachedMining(7000));
    }
    @Test public void playbackHeadWrapsWithoutJumpingBackwards() {
        PcmFormat.HeadCounter counter = new PcmFormat.HeadCounter();
        assertEquals(0xfffffff0L, counter.update(0xfffffff0));
        assertEquals(0x100000010L, counter.update(0x10));
        assertEquals(0x100000020L, counter.update(0x20));
    }
    @Test public void frozenStageIsStreamingAcrossBuffers() {
        float[][] kernels = {new float[1825], new float[1825], new float[2546]};
        kernels[0][0] = 1; kernels[1][0] = .2f; kernels[2][0] = .1f;
        float[] full = new float[4000], split = new float[4000];
        for (int i = 0; i < full.length; i++) full[i] = split[i] = (float)Math.sin(i * .017);
        new FrozenStage(kernels).process(full, 2000);
        FrozenStage stage = new FrozenStage(kernels);
        float[] part = new float[2000];
        System.arraycopy(split, 0, part, 0, 2000); stage.process(part, 1000); System.arraycopy(part, 0, split, 0, 2000);
        System.arraycopy(split, 2000, part, 0, 2000); stage.process(part, 1000); System.arraycopy(part, 0, split, 2000, 2000);
        assertArrayEquals(full, split, 0);
    }
}
