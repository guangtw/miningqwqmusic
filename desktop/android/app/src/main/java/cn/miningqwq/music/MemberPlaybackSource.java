package cn.miningqwq.music;

import android.media.MediaDataSource;
import android.media.MediaExtractor;
import android.webkit.CookieManager;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONException;
import org.json.JSONObject;

/** Resolves a track ID using the site's existing playback session. Never accepts a page-supplied media URL. */
final class MemberPlaybackSource implements NativePcmPlayer.Source {
    private final String id;
    private final String endpoint;

    MemberPlaybackSource(String trackId, String quality, String mode) throws IOException {
        id = trackId;
        endpoint = NativeOfflineAudio.playbackEndpoint(trackId, quality, mode);
    }

    @Override public void open(MediaExtractor extractor) throws IOException {
        String cookie = NativeOfflineAudio.sessionCookie(CookieManager.getInstance().getCookie(endpoint));
        if (cookie.isEmpty()) throw new IOException("Membership session unavailable");
        HttpsURLConnection resolver = connect(endpoint);
        try {
            resolver.setRequestProperty("Cookie", cookie);
            resolver.setRequestProperty("Accept", "application/json");
            if (resolver.getResponseCode() != 200) throw new IOException("Playback lookup failed");
            try (InputStream input = resolver.getInputStream()) {
                String media = verify(new JSONObject(readJson(input)), id);
                // MediaExtractor owns a bounded random-access reader; no credentials reach the CDN.
                extractor.setDataSource(new Ranges(media));
            } catch (JSONException e) { throw new IOException("Invalid playback response", e); }
        } finally { resolver.disconnect(); }
    }

    static String verify(JSONObject response, String id) throws IOException, JSONException {
        JSONObject data = response.getJSONObject("data");
        String via = data.optString("resolvedVia");
        if (!Integer.valueOf(0).equals(response.opt("code")) || !id.equals(data.optString("trackId"))
                || (!data.isNull("sourceTrackId") && !id.equals(data.optString("sourceTrackId")))
                || !"authorized".equals(data.optString("authorizationScope")) || !Boolean.FALSE.equals(data.opt("preview"))
                || (!"free".equals(data.optString("access")) && !"vip".equals(data.optString("access")))
                || (!data.isNull("restrictionReason") && !data.optString("restrictionReason").isEmpty())
                || (!"primary".equals(via) && !"unblock".equals(via))) throw new IOException("Full member source unavailable");
        String address = data.getString("url");
        if (address.startsWith("http://")) address = "https://" + address.substring(7);
        if (!NativeOfflineAudio.trustedSource(address) || address.contains("#")) throw new IOException("Unsupported media origin");
        return address;
    }

    private static HttpsURLConnection connect(String address) throws IOException {
        HttpsURLConnection c = (HttpsURLConnection) new URL(address).openConnection();
        c.setUseCaches(false);
        c.setInstanceFollowRedirects(false);
        c.setConnectTimeout(7000);
        c.setReadTimeout(10000);
        return c;
    }
    private static String readJson(InputStream input) throws IOException {
        ByteArrayOutputStream output = new ByteArrayOutputStream();
        byte[] block = new byte[4096];
        for (int n; (n = input.read(block)) != -1;) {
            if (output.size() + n > 128 * 1024) throw new IOException("Playback response too large");
            output.write(block, 0, n);
        }
        return output.toString(StandardCharsets.UTF_8.name());
    }

    private static final class Ranges extends MediaDataSource {
        private static final Pattern RANGE = Pattern.compile("bytes (\\d+)-(\\d+)/(\\d+)");
        private final String address;
        private final byte[] block = new byte[256 * 1024];
        private long begin, length = -1;
        private int count;
        private boolean closed;
        Ranges(String address) { this.address = address; }

        private void load(long pos) throws IOException {
            if (pos > Long.MAX_VALUE - block.length) throw new IOException("Invalid media offset");
            long end = pos + block.length - 1;
            if (length >= 0) end = Math.min(end, length - 1);
            HttpsURLConnection c = connect(address);
            count = 0;
            try {
                c.setRequestProperty("Range", "bytes=" + pos + "-" + end);
                c.setRequestProperty("Accept-Encoding", "identity");
                if (c.getResponseCode() != 206) throw new IOException("Range unavailable");
                Matcher r = RANGE.matcher(String.valueOf(c.getHeaderField("Content-Range")));
                if (!r.matches()) throw new IOException("Invalid media range");
                long last = Long.parseLong(r.group(2)), total = Long.parseLong(r.group(3));
                if (Long.parseLong(r.group(1)) != pos || last != Math.min(total-1,end) || last < pos
                        || (length >= 0 && length != total)) throw new IOException("Media range changed");
                int size = (int)(last-pos+1);
                try (InputStream in = c.getInputStream()) {
                    for (int n = 0; n < size;) {
                        int read = in.read(block, n, size-n);
                        if (read <= 0) throw new IOException("Truncated media range");
                        n += read;
                    }
                }
                length = total;
                begin = pos;
                count = size;
            } catch (NumberFormatException e) { throw new IOException("Invalid media range", e); }
            finally { c.disconnect(); }
        }
        @Override public synchronized int readAt(long pos, byte[] out, int offset, int size) throws IOException {
            if (closed || pos < 0 || offset < 0 || size < 0 || size > out.length-offset) throw new IOException("Invalid media read");
            if (size == 0) return 0;
            if (length >= 0 && pos >= length) return -1;
            if (pos < begin || pos-begin >= count) load(pos);
            int from = (int)(pos-begin);
            int n = Math.min(size, count-from);
            System.arraycopy(block, from, out, offset, n);
            return n;
        }
        @Override public synchronized long getSize() throws IOException {
            if (closed) throw new IOException("Source closed");
            if (length < 0) load(0);
            return length;
        }
        @Override public synchronized void close() { closed = true; count = 0; }
    }
}
