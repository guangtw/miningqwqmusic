package cn.miningqwq.music;

import java.io.*;
import java.nio.*;
import java.nio.file.*;

public final class AndroidMemberPcm {
    public static void main(String[] args) throws Exception {
        ByteBuffer asset =
                ByteBuffer.wrap(Files.readAllBytes(Paths.get(args[0])))
                        .order(ByteOrder.LITTLE_ENDIAN);
        float[][] kernels = {new float[1825], new float[1825], new float[2546]};
        for (float[] band : kernels)
            for (int i = 0; i < band.length; ++i) band[i] = asset.getFloat();
        int rate = Integer.parseInt(args[1]);
        Stereo48k converter = rate == 48000 ? null : new Stereo48k(rate);
        FrozenStage stage = args[2].equals("mining") ? new FrozenStage(kernels) : null;
        StreamEq eq = args[3].equals("on") ? new StreamEq(48000) : null;
        ByteBuffer input = ByteBuffer.wrap(System.in.readAllBytes()).order(ByteOrder.LITTLE_ENDIAN);
        float[] decoded = new float[766];
        float[] output =
                converter == null ? decoded : new float[converter.maxSamples(decoded.length / 2)];
        ByteBuffer bytes = ByteBuffer.allocate(output.length * 4).order(ByteOrder.LITTLE_ENDIAN);
        while (input.hasRemaining()) {
            int samples = Math.min(input.remaining() / 4, decoded.length);
            for (int i = 0; i < samples; ++i) decoded[i] = input.getFloat();
            if (converter != null) samples = converter.convert(decoded, samples, output);
            if (stage != null) stage.process(output, samples / 2, eq);
            else if (eq != null) eq.process(output, samples / 2);
            bytes.clear();
            for (int i = 0; i < samples; ++i) bytes.putFloat(output[i]);
            System.out.write(bytes.array(), 0, bytes.position());
        }
    }
}
