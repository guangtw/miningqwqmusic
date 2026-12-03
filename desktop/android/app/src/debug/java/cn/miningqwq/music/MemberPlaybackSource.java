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
    private final String quality;
    private final NativeOfflineAudio cache;
    private WetTrackCache.Grant grant;
    private boolean replay, checkedInput;
    private String sourceMd5, sourceLevel;
    private String playbackLevel = "";
    String playbackLevel() { return playbackLevel; }
    private long authorizationVersion;
    private Object selection;
    private final String mode;
    private long sourceBytes, durationMs;
    private Ranges stream;
    boolean inputComplete() { return checkedInput || (stream != null && stream.verified()); }

    boolean isReplay() { return replay; }
    boolean authorizedNow() { return grant != null && grant.valid(); }
    WetTrackCache.Write beginCapture(long frames) throws IOException {
        return (checkedInput || stream != null) && Math.abs((frames - FrozenStage.LATENCY) / 48.0 - durationMs) <= 100 && authorizedNow() ? cache.beginProcessed(id, frames, grant) : null;
    }

    MemberPlaybackSource(String trackId, String quality, String mode) throws IOException {
        this(trackId, quality, mode, null);
    }
    MemberPlaybackSource(String trackId, String quality, String mode, NativeOfflineAudio cache) throws IOException {
        id = trackId;
        this.quality = quality;
        this.cache = cache;
        this.mode = mode;
        endpoint = NativeOfflineAudio.playbackEndpoint(trackId, quality, mode);
    }

    @Override public void open(MediaExtractor extractor) throws IOException {
        String cookie = NativeOfflineAudio.sessionCookie(CookieManager.getInstance().getCookie(endpoint));
        if (cookie.isEmpty()) throw new IOException("Membership session unavailable");
        selection = cache == null ? null : cache.selectWet(id);
        grant = null;
        sourceMd5 = null; stream = null;
        checkedInput = replay = false;
        HttpsURLConnection resolver = connect(cache == null ? endpoint : endpoint + "&offline=v1");
        try {
            resolver.setRequestProperty("Cookie", cookie);
            resolver.setRequestProperty("Accept", "application/json");
            if (resolver.getResponseCode() != 200) throw new IOException("Playback lookup failed");
            try (InputStream input = resolver.getInputStream()) {
                JSONObject response = new JSONObject(readJson(input, 128 * 1024));
                String media = verify(response, id);
                JSONObject data = response.getJSONObject("data");
                playbackLevel = data.optBoolean("levelInferred") ? "" : data.optString("level", "");
                if (cache != null && openCached(extractor, response, cookie)) return;
                // MediaExtractor owns a bounded random-access reader; no credentials reach the CDN.
                stream = new Ranges(media, sourceMd5, sourceBytes);
                extractor.setDataSource(stream);
            } catch (JSONException e) { throw new IOException("Invalid playback response", e); }
        } finally { resolver.disconnect(); }
    }

    private boolean openCached(MediaExtractor extractor, JSONObject response, String cookie) {
        try {
            JSONObject data = response.getJSONObject("data");
            JSONObject descriptor = NativeOfflineAudio.verifiedDescriptor(response, data.getJSONObject("offline"), id, true);
            String md5 = descriptor.getString("md5");
            sourceMd5 = md5;
            sourceLevel = descriptor.getString("level");
            authorizationVersion = data.getLong("authorizationVersion");
            sourceBytes = descriptor.getLong("bytes");
            durationMs = descriptor.getLong("durationMs");
            String fields = cookie + "\n" + id + "\n" + descriptor.getString("level") + "\n" +
                    md5 + "\n" + data.getLong("authorizationVersion") + "\nfrozen-b-48k-eq-off-v1";
            byte[] digest = java.security.MessageDigest.getInstance("SHA-256").digest(fields.getBytes(StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder(64);
            for (byte b : digest) hex.append(Character.forDigit((b & 255) >>> 4, 16)).append(Character.forDigit(b & 15, 16));
            final String identity = hex.toString();
            final Object ticket = selection;
            grant = new WetTrackCache.Grant() {
                public String identity() { return identity; }
                public boolean valid() {
                    try { return cache.isWetSelection(id, ticket) && cookie.equals(NativeOfflineAudio.sessionCookie(CookieManager.getInstance().getCookie(endpoint))); }
                    catch (IOException | RuntimeException e) { return false; }
                }
            };
            try (java.io.RandomAccessFile wet = cache.reopenProcessed(id, grant)) {
                if (wet != null && grant.valid()) {
                    extractor.setDataSource(wet.getFD(), 0, wet.length());
                    replay = true;
                    return true;
                }
            }
            try (java.io.RandomAccessFile original = cache.checkedInput(id, quality, md5)) {
                if (original != null && grant.valid()) {
                    extractor.setDataSource(original.getFD(), 0, original.length());
                    checkedInput = true;
                    return true;
                }
            }
        } catch (Exception unavailable) {
            // Optional cache miss or ineligible rendition. The normal authorized stream remains usable.
            grant = null;
            try { cache.discardWet(id, selection); } catch (IOException ignored) {}
        }
        return false;
    }

    MemberPlaybackSource streamFallback() throws IOException {
        return new MemberPlaybackSource(id, quality, mode);
    }
    boolean mayPublish() {
        if (!authorizedNow()) return false;
        try {
            String cookie = NativeOfflineAudio.sessionCookie(CookieManager.getInstance().getCookie(endpoint));
            HttpsURLConnection lookup = connect(endpoint + "&offline=v1");
            try {
                lookup.setRequestProperty("Cookie", cookie);
                if (lookup.getResponseCode() != 200) return false;
                try (InputStream in = lookup.getInputStream()) {
                    JSONObject response = new JSONObject(readJson(in, 128 * 1024));
                    verify(response, id);
                    JSONObject data = response.getJSONObject("data");
                    JSONObject fresh = NativeOfflineAudio.verifiedDescriptor(response, data.getJSONObject("offline"), id, true);
                    return data.getLong("authorizationVersion") == authorizationVersion &&
                        sourceLevel.equals(fresh.getString("level")) && sourceBytes == fresh.getLong("bytes") &&
                        sourceMd5.equals(fresh.getString("md5")) && authorizedNow() && cache.preparePublication(id, selection);
                }
            } finally { lookup.disconnect(); }
        } catch (IOException | JSONException | RuntimeException unavailable) { return false; }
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

    static NativeLyricTimeline loadLyrics(String id) throws IOException, JSONException {
        // Queue entries have already passed playbackEndpoint's track ID validation.
        String url = NavigationPolicy.ORIGIN + "/api/music/track/" + id + "/lyric";
        HttpsURLConnection request = connect(url);
        try {
            request.setRequestProperty("Accept", "application/json");
            if (request.getResponseCode() != 200) return NativeLyricTimeline.EMPTY;
            try (InputStream in = request.getInputStream()) {
                return NativeLyricTimeline.fromResponse(new JSONObject(readJson(in, 1024 * 1024)), id);
            }
        } finally { request.disconnect(); }
    }

    private static HttpsURLConnection connect(String address) throws IOException {
        HttpsURLConnection c = (HttpsURLConnection) new URL(address).openConnection();
        c.setUseCaches(false);
        c.setInstanceFollowRedirects(false);
        c.setConnectTimeout(7000);
        c.setReadTimeout(10000);
        return c;
    }
    private static String readJson(InputStream input, int limit) throws IOException {
        ByteArrayOutputStream output = new ByteArrayOutputStream();
        byte[] block = new byte[4096];
        for (int n; (n = input.read(block)) != -1;) {
            if (output.size() + n > limit) throw new IOException("Playback response too large");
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
        private final String expectedMd5;
        private final long expectedBytes;
        private java.security.MessageDigest digest;
        private long hashed;
        Ranges(String address, String md5, long bytes) {
            this.address = address;
            expectedMd5 = md5;
            expectedBytes = bytes;
            if (md5 != null) {
                try { digest = java.security.MessageDigest.getInstance("MD5"); }
                catch (java.security.NoSuchAlgorithmException unsupported) { digest = null; }
            }
        }
        synchronized boolean verified() {
            if (digest == null || hashed != expectedBytes || length != expectedBytes) return false;
            byte[] value = digest.digest();
            digest = null;
            for (int i = 0; i < value.length; i++) {
                if ((value[i] & 255) != Integer.parseInt(expectedMd5.substring(i * 2, i * 2 + 2), 16)) return false;
            }
            return true;
        }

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
                if (digest != null) {
                    // Discontinuous or repeated remote reads cannot prove a single full recording.
                    if (pos != hashed || total != expectedBytes) digest = null;
                    else { digest.update(block, 0, size); hashed += size; }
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
