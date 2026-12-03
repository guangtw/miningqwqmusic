package cn.miningqwq.music;

import android.content.res.AssetManager;
import android.util.Base64;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

final class StageAssets {
    static FrozenStage load(AssetManager assets) throws IOException, JSONException {
        try (InputStream stream = assets.open("mining-kernels.json")) {
            ByteArrayOutputStream bytes = new ByteArrayOutputStream();
            byte[] block = new byte[8192];
            for (int n; (n = stream.read(block)) != -1;) bytes.write(block, 0, n);
            JSONArray bank = new JSONObject(bytes.toString(StandardCharsets.UTF_8.name())).getJSONArray("48000");
            float[][] kernels = new float[3][];
            for (int i = 0; i < kernels.length; i++) {
                byte[] raw = Base64.decode(bank.getString(i), Base64.DEFAULT);
                int count = i == 2 ? 2546 : 1825;
                if (raw.length != count * Float.BYTES) throw new IOException("Invalid frozen kernel");
                kernels[i] = new float[count];
                ByteBuffer.wrap(raw).order(ByteOrder.LITTLE_ENDIAN).asFloatBuffer().get(kernels[i]);
            }
            return new FrozenStage(kernels);
        }
    }
    private StageAssets() {}
}
