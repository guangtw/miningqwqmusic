package cn.miningqwq.music;

import android.app.DownloadManager;
import android.content.Context;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.media.MediaMetadataRetriever;
import android.net.ConnectivityManager;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.os.SystemClock;
import android.webkit.CookieManager;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import javax.net.ssl.HttpsURLConnection;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.SynchronousQueue;
import java.util.concurrent.ThreadPoolExecutor;

/** OS-managed transfers with an app-private, verified offline library. */
final class NativeOfflineAudio {
    static final String MEDIA_PATH = "/__android/audio/";
    static final String SHELL_PATH = "/__android/offline";
    private static final long MIB = 1024L * 1024L;
    private static final long MAX_FILE = 256 * MIB;
    private static final long CACHE_TTL = 7 * 24 * 60 * 60 * 1000L;
    private static final Set<String> LEVELS = new HashSet<>(Arrays.asList("standard", "higher", "exhigh", "lossless", "hires",
            "jyeffect", "sky", "dolby", "jymaster"));
    private static final Set<String> START_FIELDS = new HashSet<>(Arrays.asList(
            "type", "ack", "kind", "quality", "source", "unmeteredOnly", "track", "unblockMode", "miningSession"));
    private static final Set<String> TYPES = new HashSet<>(Arrays.asList("audio/mpeg", "audio/flac", "audio/mp4", "audio/aac", "audio/ogg", "audio/wav"));

    private final Context context;
    private final DownloadManager downloads;
    private final SharedPreferences index;
    private final File directory;
    // Activity and Service share the same serial index worker and rendition owner.
    private static WetTrackCache wetCache;
    private static final Map<Object, String> selections = Collections.synchronizedMap(new java.util.WeakHashMap<>());
    Object selectWet(String id) {
        synchronized (selections) {
            selections.values().removeIf(id::equals);
            Object ticket = new Object();
            selections.put(ticket, id);
            return ticket;
        }
    }
    boolean isWetSelection(String id, Object ticket) { return id.equals(selections.get(ticket)) && cacheEnabled(); }
    void discardWet(String id, Object selection) throws IOException {
        onCacheWorker(() -> {
            if (isWetSelection(id, selection)) wet().invalidate(id);
            return null;
        });
    }
    boolean preparePublication(String id, Object selection) throws IOException {
        return onCacheWorker(() -> {
            if (!isWetSelection(id, selection)) return false;
            invalidateTrackCache(id);
            return isWetSelection(id, selection);
        });
    }
    void ordinaryOutput(String id) {
        selections.values().removeIf(id::equals);
        worker.execute(() -> {
            try { wet().invalidate(id); } catch (IOException ignored) { /* A cache is optional. */ }
        });
    }
    private WetTrackCache wet() throws IOException {
        if (wetCache == null) {
            wetCache = new WetTrackCache(new File(directory, "wet"));
            wetCache.expire(CACHE_TTL);
        }
        return wetCache;
    }
    private interface CacheWork<T> { T run() throws Exception; }
    private static <T> T onCacheWorker(CacheWork<T> operation) throws IOException {
        try { return worker.submit(operation::run).get(); }
        catch (InterruptedException cancelled) { Thread.currentThread().interrupt(); throw new IOException(cancelled); }
        catch (java.util.concurrent.ExecutionException failed) { throw new IOException(failed.getCause()); }
    }

    java.io.RandomAccessFile reopenProcessed(String id, WetTrackCache.Grant grant) throws IOException {
        return onCacheWorker(() -> cacheEnabled() ? wet().reopen(id, grant, CACHE_TTL) : null);
    }

    // Only decode a private original whose bytes matched the freshly reissued descriptor.
    java.io.RandomAccessFile checkedInput(String id, String quality, String md5) throws IOException {
        return onCacheWorker(() -> {
            if (!cacheEnabled() || !unmeteredNetwork()) return null;
            JSONObject selected = find(new JSONObject().put("trackId", id).put("quality", quality).put("md5", md5));
            if (!selected.has("id")) return null;
            return new java.io.RandomAccessFile(file(selected.getString("id")), "r");
        });
    }

    WetTrackCache.Write beginProcessed(String id, long frames, WetTrackCache.Grant grant) throws IOException {
        return onCacheWorker(() -> {
            if (!cacheEnabled() || !unmeteredNetwork() || frames <= 0 || frames > 33554400 || !grant.valid()) return null;
            long bytes = 156 + frames * 8;
            if (bytes > cacheBudget() || directory.getUsableSpace() < bytes + 8 * MIB) return null;
            if (!trimCache(bytes)) return null;
            return wet().begin(id, frames, grant);
        });
    }
    // All queue/index mutations across Activity instances run on the same worker.
    private static final ScheduledExecutorService worker = Executors.newSingleThreadScheduledExecutor();
    private static final ThreadPoolExecutor authorizers = new ThreadPoolExecutor(0, 4, 30, TimeUnit.SECONDS,
            new SynchronousQueue<>());
    private final Resolver resolver;
    // Transient authorization placeholders never contain remote URLs or cookies.
    private static final Map<String, JSONObject> authorizing = new HashMap<>();
    private final Set<JSONObject> ownedGrants = new HashSet<>();
    private final Map<String, Long> checkedFiles = new HashMap<>();
    private boolean observing, stopped, storageReady;
    private ScheduledFuture<?> nextCheck;

    NativeOfflineAudio(Context context) {
        this(context, NativeOfflineAudio::resolveGrant);
    }

    interface Resolver {
        JSONObject resolve(String endpoint, String cookie, JSONObject proposed, String trackId)
                throws IOException, JSONException;
    }

    NativeOfflineAudio(Context context, Resolver resolver) {
        this.resolver = resolver;
        this.context = context.getApplicationContext();
        downloads = context.getSystemService(DownloadManager.class);
        index = context.getSharedPreferences("offline-audio-v1", Context.MODE_PRIVATE);
        directory = new File(context.getFilesDir(), "offline-audio-v1");
    }

    void startObserving() {
        worker.execute(() -> {
            stopped = false;
            observing = true;
            storageReady = false;
            try { mergeLegacyCache(); storageReady = true; }
            catch (IOException | SecurityException | IllegalStateException ignored) { return; }
            // A process exit can land between persisting a smaller budget and trimming files.
            try { applyCacheSettings(); }
            catch (IOException | JSONException | IllegalStateException | SecurityException ignored) {}
            reconcile();
        });
    }

    void stopObserving() {
        worker.execute(() -> {
            stopped = true;
            observing = false;
            authorizing.values().removeIf(ownedGrants::contains);
            ownedGrants.clear();
            if (nextCheck != null) nextCheck.cancel(false);
            nextCheck = null;
        });
    }

    private void checkPendingLater() {
        if (observing && nextCheck == null) {
            nextCheck = worker.schedule(() -> {
                nextCheck = null;
                reconcile();
            }, 5, TimeUnit.SECONDS);
        }
    }

    private void reconcile() {
        for (JSONObject row : rows()) {
            try {
                refresh(row);
                if (expired(row)) erase(row);
                else if (isPending(row)) checkPendingLater();
            } catch (IOException | JSONException | IllegalStateException | SecurityException error) {
                if (isPending(row)) checkPendingLater();
            }
        }
    }

    private void mergeLegacyCache() throws IOException {
        for (JSONObject row : legacyCacheDuplicates(rows())) erase(row);
    }

    static List<JSONObject> legacyCacheDuplicates(List<JSONObject> all) {
        Map<String, JSONObject> newest = new HashMap<>();
        Set<String> ambiguous = new HashSet<>();
        for (JSONObject row : all) {
            if (!"cache".equals(row.optString("kind"))) continue;
            String track = row.optString("trackId");
            JSONObject old = newest.get(track);
            if (old == null || row.optLong("createdAt") > old.optLong("createdAt")) {
                newest.put(track, row);
                ambiguous.remove(track);
            } else if (row.optLong("createdAt") == old.optLong("createdAt")) ambiguous.add(track);
        }
        List<JSONObject> discard = new ArrayList<>();
        for (JSONObject row : all) {
            if ("cache".equals(row.optString("kind")) && (ambiguous.contains(row.optString("trackId")) ||
                    newest.get(row.optString("trackId")) != row)) discard.add(row);
        }
        return discard;
    }

    private static boolean isPending(JSONObject row) {
        String state = row.optString("status");
        return "queued".equals(state) || "transferring".equals(state);
    }

    interface Reply { void send(JSONObject data, String error); }

    void dispatch(JSONObject message, Reply reply) {
        worker.execute(() -> {
            try {
                if (!storageReady) throw new IOException("storage_unavailable");
                if ("offline-start".equals(message.optString("type"))) authorizeStart(message, reply);
                else reply.send(run(message), null);
            } catch (OfflineException error) {
                reply.send(null, error.getMessage());
            } catch (JSONException | IllegalArgumentException error) {
                reply.send(null, "invalid_request");
            } catch (IOException | SecurityException | IllegalStateException error) {
                reply.send(null, "storage_unavailable");
            }
        });
    }

    private JSONObject run(JSONObject request) throws JSONException, IOException {
        switch (request.optString("type")) {
            case "offline-capabilities":
                return settings();
            case "offline-list":
                return list();
            case "offline-find":
                return find(request);
            case "offline-remove":
                String removeId = request.getString("id");
                JSONObject removed = read(removeId);
                cancelRemovedGrants(authorizing, removeId, removed);
                erase(removed);
                return new JSONObject();
            case "offline-set-cache":
                long budget = request.getLong("maxBytes");
                if (budget < 64 * MIB || budget > 1024 * MIB) throw new OfflineException("invalid_request");
                boolean enabled = request.getBoolean("enabled");
                if (!enabled || budget < cacheBudget()) { selections.clear(); wet().clear(); }
                if (!index.edit().putBoolean("enabled", enabled)
                        .putLong("budget", budget).commit()) throw new IOException("settings");
                if (!enabled) cancelCacheGrants(null);
                applyCacheSettings();
                return settings();
            case "offline-clear-cache":
                selections.clear();
                wet().clear();
                cancelCacheGrants(null);
                for (JSONObject row : rows()) if ("cache".equals(row.optString("kind"))) erase(row);
                return new JSONObject();
            case "offline-invalidate":
                String trackId = request.getString("trackId");
                selections.values().removeIf(trackId::equals);
                if (trackId.matches("[1-9][0-9]{0,19}")) wet().invalidate(trackId);
                invalidateTrackCache(trackId);
                return new JSONObject();
            default:
                throw new OfflineException("invalid_request");
        }
    }

    private JSONObject settings() throws JSONException {
        return new JSONObject().put("version", 1).put("cacheEnabled", cacheEnabled())
                .put("maxCacheBytes", cacheBudget()).put("processedAssetDownload", false).put("renderedPlaybackCache", true);
    }

    private boolean cacheEnabled() { return index.getBoolean("enabled", false); }
    private long cacheBudget() { return index.getLong("budget", 512 * MIB); }

    private void cancelCacheGrants(String trackId) {
        cancelCacheGrants(authorizing, trackId);
    }

    private void invalidateTrackCache(String trackId) throws IOException {
        cancelCacheGrants(trackId);
        for (JSONObject row : rows()) {
            if (trackId.equals(row.optString("trackId")) && "cache".equals(row.optString("kind"))) erase(row);
        }
    }

    // The service can reach wet output while the Activity and its WebView are asleep.
    void renderedInService(String trackId) {
        worker.execute(() -> {
            try { invalidateTrackCache(trackId); }
            catch (IOException | RuntimeException failure) {
                android.util.Log.w("MiningPlayback", "Could not invalidate previous playback cache");
            }
        });
    }

    static void cancelCacheGrants(Map<String, JSONObject> grants, String trackId) {
        grants.values().removeIf(row -> "cache".equals(row.optString("kind"))
                && (trackId == null || trackId.equals(row.optString("trackId"))));
    }

    static String grantEndpoint(String trackId, String kind, String quality, String mode) throws IOException {
        validateSelection(trackId, quality, mode);
        boolean cache = "cache".equals(kind);
        if (!cache && !"download".equals(kind)) throw new OfflineException("unsupported_source");
        return NavigationPolicy.ORIGIN + "/api/music/track/" + trackId + (cache ? "/play-url" : "/download-url")
                + "?level=" + quality + "&offline=v1" + (cache ? "&unblockMode=" + mode : "");
    }

    static String playbackEndpoint(String trackId, String quality, String mode) throws IOException {
        validateSelection(trackId, quality, mode);
        return NavigationPolicy.ORIGIN + "/api/music/track/" + trackId + "/play-url?level=" + quality + "&unblockMode=" + mode;
    }

    private static void validateSelection(String trackId, String quality, String mode) throws IOException {
        if (trackId == null || !trackId.matches("[1-9][0-9]{0,19}") || !LEVELS.contains(quality)
                || !("auto".equals(mode) || "force_on".equals(mode) || "force_off".equals(mode))) {
            throw new OfflineException("unsupported_source");
        }
    }

    // This is the session cookie used by the existing site's /auth/session permission probe.
    static String sessionCookie(String header) throws IOException {
        if (header == null) return "";
        String result = "";
        for (String raw : header.split(";")) {
            String cookie = raw.trim();
            if (!cookie.startsWith("mqm_refresh_token=")) continue;
            if (!result.isEmpty() || !cookie.matches("mqm_refresh_token=[!-~]{1,8192}")) {
                throw new OfflineException("account_changed");
            }
            result = cookie;
        }
        return result;
    }

    private static String currentSession(String endpoint) throws IOException {
        return sessionCookie(CookieManager.getInstance().getCookie(endpoint));
    }

    private void authorizeStart(JSONObject request, Reply reply) throws IOException, JSONException {
        if (stopped) throw new OfflineException("interrupted");
        JSONObject track = request.getJSONObject("track");
        String trackId = track.getString("id");
        String quality = request.getString("quality");
        String kind = request.getString("kind");
        String ordinaryEndpoint = grantEndpoint(trackId, kind, quality, request.optString("unblockMode", "auto"));
        boolean rendered = request.has("miningSession");
        String key = request.optString("miningSession");
        if (rendered && (!"cache".equals(kind) || !"hires".equals(quality) || !key.matches("[a-f0-9]{64}"))) {
            throw new OfflineException("unsupported_source");
        }
        String endpoint = rendered ? NavigationPolicy.ORIGIN + "/api/music/track/" + trackId + "/mining/session-" + key + ".flac?cache=manifest" : ordinaryEndpoint;
        JSONObject proposed = request.getJSONObject("source");
        validateDescriptor(proposed, rendered ? trackId : null);
        java.util.Iterator<String> fields = request.keys();
        while (fields.hasNext()) {
            if (!START_FIELDS.contains(fields.next())) throw new OfflineException("unsupported_source");
        }
        if ("cache".equals(kind) && (!cacheEnabled() || !unmeteredNetwork())) {
            reply.send(new JSONObject(), null);
            return;
        }
        // Authorization is asynchronous. A newer played version supersedes all
        // earlier cache grants for this track, irrespective of requested quality.
        if ("cache".equals(kind)) {
            selections.values().removeIf(trackId::equals);
            wet().invalidate(trackId);
            cancelCacheGrants(trackId);
        }
        if (authorizing.size() >= 4) throw new OfflineException("queue_full");
        for (JSONObject row : authorizing.values()) {
            if (matchesRequest(row, trackId, kind, quality)) throw new OfflineException("queue_full");
        }
        final String localId = authorizationId(rows(), trackId, kind, quality);
        long now = System.currentTimeMillis();
        JSONObject pending = new JSONObject(proposed, new String[]{"level", "bytes", "mime", "durationMs"})
                .put("id", localId).put("trackId", trackId).put("kind", kind).put("quality", quality)
                .put("name", limited(track.optString("name", trackId))).put("artist", limited(track.optString("artist")))
                .put("status", "queued").put("writtenBytes", 0).put("createdAt", now).put("lastUsedAt", now);
        String session = currentSession(endpoint);
        long deadline = SystemClock.elapsedRealtime() + 30_000;
        authorizing.put(localId, pending);
        ownedGrants.add(pending);
        try {
            authorizers.execute(() -> {
                JSONObject grant = null;
                String error = null;
                try { grant = resolver.resolve(endpoint, session, proposed, trackId); }
                catch (OfflineException e) { error = e.getMessage(); }
                catch (JSONException e) { error = "unsupported_source"; }
                catch (IOException | RuntimeException e) { error = "transfer_failed"; }
                final JSONObject approved = grant;
                final String failure = error;
                worker.execute(() -> {
                    try {
                        ownedGrants.remove(pending);
                        if (authorizing.get(localId) != pending) throw new OfflineException("interrupted");
                        authorizing.remove(localId);
                        if (failure != null) throw new OfflineException(failure);
                        verifySession(endpoint, session, deadline);
                        // Only the descriptor issued by the native request supplies the transfer URL.
                        reply.send(start(request, approved, localId, endpoint, session, deadline), null);
                    } catch (OfflineException e) { reply.send(null, e.getMessage()); }
                    catch (JSONException e) { reply.send(null, "invalid_request"); }
                    catch (IOException | RuntimeException e) { reply.send(null, "storage_unavailable"); }
                });
            });
        } catch (RejectedExecutionException busy) {
            authorizing.remove(localId);
            ownedGrants.remove(pending);
            throw new OfflineException("queue_full");
        }
    }

    private static void verifySession(String endpoint, String session, long deadline) throws IOException {
        if (SystemClock.elapsedRealtime() > deadline) throw new OfflineException("transfer_failed");
        if (!session.equals(currentSession(endpoint))) throw new OfflineException("account_changed");
    }

    static String authorizationId(Iterable<JSONObject> entries, String trackId, String kind, String quality) {
        // Failed retries retain their published id. A live file/job retains its own list row
        // and media capability while reauthorization or a replacement is in progress.
        for (JSONObject row : entries) {
            if ("failed".equals(row.optString("status")) && matchesRequest(row, trackId, kind, quality)) {
                return row.optString("id");
            }
        }
        return UUID.randomUUID().toString();
    }

    static void cancelRemovedGrants(Map<String, JSONObject> pending, String id, JSONObject stored) {
        pending.remove(id);
        if (stored != null) {
            pending.values().removeIf(row -> matchesRequest(row, stored.optString("trackId"),
                    stored.optString("kind"), stored.optString("quality")));
        }
    }

    private static boolean matchesRequest(JSONObject row, String trackId, String kind, String quality) {
        return trackId.equals(row.optString("trackId")) && kind.equals(row.optString("kind"))
                && quality.equals(row.optString("quality"));
    }

    private static JSONObject resolveGrant(String endpoint, String session, JSONObject proposed, String trackId)
            throws IOException, JSONException {
        HttpsURLConnection connection = (HttpsURLConnection) new URL(endpoint).openConnection();
        try {
            connection.setInstanceFollowRedirects(false);
            connection.setUseCaches(false);
            connection.setRequestProperty("Cache-Control", "no-store");
            connection.setRequestProperty("Accept", "application/json");
            connection.setConnectTimeout(7_000);
            connection.setReadTimeout(10_000);
            if (!session.isEmpty()) connection.setRequestProperty("Cookie", session);
            int status = connection.getResponseCode();
            if (status != 200) throw new OfflineException(status >= 500 ? "transfer_failed" : "unsupported_source");
            int limit = 128 * 1024;
            if (connection.getContentLengthLong() > limit) throw new OfflineException("unsupported_source");
            long deadline = SystemClock.elapsedRealtime() + 10_000;
            try (InputStream input = connection.getInputStream()) {
                ByteArrayOutputStream body = new ByteArrayOutputStream();
                byte[] buffer = new byte[4096];
                int count;
                while ((count = input.read(buffer)) != -1) {
                    if (body.size() + count > limit || SystemClock.elapsedRealtime() > deadline) {
                        throw new OfflineException("unsupported_source");
                    }
                    body.write(buffer, 0, count);
                }
                JSONObject response = new JSONObject(body.toString(StandardCharsets.UTF_8.name()));
                return verifiedDescriptor(response, proposed, trackId, endpoint.contains("/play-url?"), endpoint.endsWith("?cache=manifest"));
            }
        } finally { connection.disconnect(); }
    }

    static JSONObject verifiedDescriptor(JSONObject response, JSONObject proposed, String trackId, boolean cache)
            throws IOException, JSONException {
        return verifiedDescriptor(response, proposed, trackId, cache, false);
    }

    private static JSONObject verifiedDescriptor(JSONObject response, JSONObject proposed, String trackId, boolean cache, boolean rendered)
            throws IOException, JSONException {
        JSONObject data = response.getJSONObject("data");
        if (rendered && (!"mining".equals(data.optString("rendition")) || !Boolean.FALSE.equals(data.opt("preview"))
                || !"free".equals(data.optString("access")))) throw new OfflineException("unsupported_source");
        if (cache && (!Boolean.FALSE.equals(data.opt("preview")) || !"free".equals(data.optString("access"))
                || !("primary".equals(data.optString("resolvedVia")) || "unblock".equals(data.optString("resolvedVia"))))) {
            throw new OfflineException("unsupported_source");
        }
        if (!Integer.valueOf(0).equals(response.opt("code")) || !trackId.equals(data.optString("trackId"))
                || (data.has("sourceTrackId") && !trackId.equals(data.optString("sourceTrackId")))
                || (data.has("preview") && !Boolean.FALSE.equals(data.opt("preview")))
                || (data.has("access") && !"free".equals(data.optString("access")))
                || (!data.isNull("restrictionReason") && !data.optString("restrictionReason").isEmpty())) {
            throw new OfflineException("unsupported_source");
        }
        JSONObject approved = data.getJSONObject("offline");
        validateDescriptor(approved, rendered ? trackId : null);
        for (String field : new String[]{"level", "bytes", "durationMs", "md5", "mime"}) {
            if (!approved.get(field).toString().equals(proposed.get(field).toString())) throw new OfflineException("unsupported_source");
        }
        String raw = data.optString("url", "");
        if (raw.startsWith("http://")) raw = "https://" + raw.substring(7);
        if (!approved.getString("url").equals(raw)) throw new OfflineException("unsupported_source");
        return approved;
    }

    private static void validateDescriptor(JSONObject source, String renderedTrack) throws IOException, JSONException {
        if (source.length() != 6 || !LEVELS.contains(source.getString("level")) || !TYPES.contains(source.getString("mime"))
                || !source.getString("md5").matches("[a-f0-9]{32}") || !(renderedTrack == null ? trustedSource(source.getString("url")) : renderedAddress(source.getString("url"), renderedTrack))
                || !validInteger(source.opt("bytes"), MAX_FILE) || !validInteger(source.opt("durationMs"), 9_007_199_254_740_991L)) {
            throw new OfflineException("unsupported_source");
        }
    }

    static boolean renderedAddress(String address, String track) {
        String prefix = NavigationPolicy.ORIGIN + "/api/music/track/" + track + "/mining/cache-";
        return address.startsWith(prefix) && address.substring(prefix.length()).matches("[a-f0-9]{64}\\.flac");
    }

    private static boolean validInteger(Object value, long limit) {
        return (value instanceof Long || value instanceof Integer) && ((Number) value).longValue() > 0
                && ((Number) value).longValue() <= limit;
    }

    private JSONObject start(JSONObject request, JSONObject source, String localId, String endpoint,
                             String session, long deadline) throws JSONException, IOException {
        String kind = request.getString("kind");
        boolean cache = "cache".equals(kind);
        if (!cache && !"download".equals(kind)) throw new OfflineException("invalid_request");
        JSONObject track = request.getJSONObject("track");
        String trackId = track.getString("id");
        String quality = request.getString("quality");
        String actualQuality = source.getString("level");
        String md5 = source.getString("md5");
        String mime = source.getString("mime");
        long bytes = source.getLong("bytes");
        long duration = source.getLong("durationMs");
        String url = source.getString("url");
        if (cache && (!cacheEnabled() || !unmeteredNetwork())) return new JSONObject();

        if (cache) {
            JSONObject reusable = null;
            for (JSONObject row : rows()) {
                if (!"cache".equals(row.optString("kind")) || !trackId.equals(row.optString("trackId"))) continue;
                refresh(row);
                if (reusable == null && quality.equals(row.optString("quality")) &&
                        md5.equals(row.optString("md5")) && !"failed".equals(row.optString("status")) && !expired(row)) {
                    reusable = row;
                } else erase(row);
            }
            if (reusable != null) return publicRow(reusable);
        }

        int pending = 0;
        JSONObject retry = null;
        for (JSONObject row : rows()) {
            if (!kind.equals(row.optString("kind"))) continue;
            refresh(row);
            if (expired(row)) { erase(row); continue; }
            String status = row.getString("status");
            if ("queued".equals(status) || "transferring".equals(status)) pending++;
            if (!trackId.equals(row.optString("trackId")) || !quality.equals(row.optString("quality"))) continue;
            if (!"failed".equals(status) && (!cache || md5.equals(row.optString("md5")))) return publicRow(row);
            if ("failed".equals(status)) {
                retry = row;
            } else {
                if (isPending(row)) pending--;
                erase(row);
            }
        }
        if (pending >= (cache ? 1 : 3)) throw new OfflineException("queue_full");
        if (cache && (bytes > cacheBudget() || !trimCache(bytes))) return new JSONObject();
        if (!directory.isDirectory() && !directory.mkdirs()) throw new IOException("directory");
        if (directory.getUsableSpace() < Math.max(16 * MIB, bytes) + 8 * MIB) throw new OfflineException("space_low");

        long now = System.currentTimeMillis();
        // An existing system job may have failed while the new grant was in flight.
        // Retrying it keeps the old queue id and atomically replaces that failure row.
        String id = retry == null ? localId : retry.getString("id");
        JSONObject row = new JSONObject().put("id", id).put("kind", kind).put("trackId", trackId)
                .put("name", limited(track.optString("name", trackId))).put("artist", limited(track.optString("artist")))
                .put("durationMs", duration).put("quality", quality).put("level", actualQuality)
                .put("mime", mime).put("bytes", bytes).put("md5", md5).put("writtenBytes", 0)
                .put("status", "queued").put("createdAt", now).put("lastUsedAt", now);
        if (request.has("miningSession")) row.put("rendition", "mining");
        DownloadManager.Request transfer = new DownloadManager.Request(Uri.parse(url));
        boolean unmeteredOnly = cache || request.optBoolean("unmeteredOnly", true);
        row.put("unmeteredOnly", unmeteredOnly);
        transfer.setDestinationInExternalFilesDir(context, "offline-transfers", id + ".part");
        transfer.setAllowedOverMetered(!unmeteredOnly).setAllowedOverRoaming(!unmeteredOnly);
        transfer.setTitle(row.getString("name")).setMimeType(mime)
                .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE);
        verifySession(endpoint, session, deadline);
        write(row);
        long job = 0;
        try {
            job = downloads.enqueue(transfer);
            row.put("job", job);
            write(row);
        } catch (IOException | IllegalArgumentException | SecurityException | IllegalStateException error) {
            if (job > 0) downloads.remove(job);
            if (retry != null) write(retry);
            else erase(row);
            throw error;
        }
        checkPendingLater();
        return publicRow(row);
    }

    private JSONObject list() throws IOException, JSONException {
        JSONArray entries = new JSONArray();
        List<JSONObject> rows = rows();
        rows.sort(Comparator.comparingLong((JSONObject row) -> row.optLong("createdAt")).reversed());
        for (JSONObject row : rows) {
            refresh(row);
            if (expired(row)) erase(row);
            else if (!authorizing.containsKey(row.optString("id"))) entries.put(publicRow(row));
        }
        for (JSONObject pending : authorizing.values()) entries.put(publicRow(pending));
        return settings().put("entries", entries);
    }

    private JSONObject find(JSONObject request) throws IOException, JSONException {
        String trackId = request.getString("trackId");
        String quality = request.getString("quality");
        String md5 = request.optString("md5");
        String entryId = request.optString("id");
        boolean anyQuality = request.optBoolean("anyQuality");
        JSONObject best = null;
        int rank = -1;
        for (JSONObject row : rows()) {
            if (!trackId.equals(row.optString("trackId")) || (!entryId.isEmpty() && !entryId.equals(row.optString("id")))) continue;
            boolean requestedQuality = quality.equals(row.optString("quality"));
            boolean actualQuality = quality.equals(row.optString("level"));
            if (!anyQuality && !requestedQuality && !actualQuality) continue;
            if (!md5.isEmpty() && !md5.equals(row.optString("md5"))) {
                // An accepted online source now identifies different content for this track and quality.
                if (requestedQuality && "cache".equals(row.optString("kind")) && !row.has("rendition")) erase(row);
                continue;
            }
            refresh(row);
            if (expired(row)) { erase(row); continue; }
            if (!"ready".equals(row.optString("status")) || !readableForPlayback(row)) continue;
            int candidate = (requestedQuality ? 4 : actualQuality ? 2 : 0) + ("download".equals(row.optString("kind")) ? 1 : 0);
            if (anyQuality && "cache".equals(row.optString("kind"))) candidate += 8;
            if (candidate > rank) { best = row; rank = candidate; }
        }
        if (best == null) return new JSONObject();
        best.put("lastUsedAt", System.currentTimeMillis());
        write(best);
        return publicRow(best).put("url", NavigationPolicy.ORIGIN + MEDIA_PATH + best.getString("id"));
    }

    private boolean readableForPlayback(JSONObject row) throws JSONException, IOException {
        String id = row.getString("id");
        File audio = file(id);
        long modified = audio.lastModified();
        if (Long.valueOf(modified).equals(checkedFiles.get(id))) return true;
        if (!matchesFile(audio, row.getLong("bytes"), row.getString("md5"))) {
            fail(row, "integrity_failed");
            return false;
        }
        checkedFiles.put(id, modified);
        return true;
    }

    // The row is committed before enqueue. If the process dies after enqueue but before
    // recording the OS id, recover only the job targeting this row's app-owned staging file.
    private long recoverJob(String id) throws IOException {
        File root = context.getExternalFilesDir("offline-transfers");
        if (root == null) throw new IOException("external storage unavailable");
        File expected = new File(root, id + ".part");
        try (Cursor jobs = downloads.query(new DownloadManager.Query())) {
            if (jobs == null) throw new IOException("download provider unavailable");
            int local = jobs.getColumnIndexOrThrow(DownloadManager.COLUMN_LOCAL_URI);
            int jobId = jobs.getColumnIndexOrThrow(DownloadManager.COLUMN_ID);
            while (jobs.moveToNext()) {
                String destination = jobs.getString(local);
                if (destination == null) continue;
                Uri uri = Uri.parse(destination);
                if ("file".equals(uri.getScheme()) && expected.getAbsolutePath().equals(uri.getPath())) {
                    return jobs.getLong(jobId);
                }
            }
        }
        return 0;
    }

    private void refresh(JSONObject row) throws IOException, JSONException {
        String status = row.getString("status");
        if ("ready".equals(status)) {
            File saved = file(row.getString("id"));
            if (!saved.isFile()) fail(row, "file_missing");
            else if (saved.length() != row.getLong("bytes")) fail(row, "integrity_failed");
            else releaseCompletedJob(row);
            return;
        }
        if ("failed".equals(status)) return;
        // The verified file was atomically renamed, but the ready row may not yet have
        // been committed when the process exited. Recheck it before consulting the OS.
        File promoted = file(row.getString("id"));
        if (promoted.isFile()) {
            if (matchesFile(promoted, row.getLong("bytes"), row.getString("md5"))
                    && validDuration(promoted, row.getLong("durationMs"))) {
                markReady(row, promoted);
                releaseCompletedJob(row);
                return;
            }
            deleteIfPresent(promoted);
        }
        long job = row.optLong("job");
        if (job <= 0) {
            job = recoverJob(row.getString("id"));
            if (job <= 0) { fail(row, "interrupted"); return; }
            row.put("job", job);
            write(row);
        }
        try (Cursor cursor = downloads.query(new DownloadManager.Query().setFilterById(job))) {
            if (cursor == null) throw new IOException("download provider unavailable");
            if (!cursor.moveToFirst()) { fail(row, "interrupted"); return; }
            int state = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS));
            long written = cursor.getLong(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_BYTES_DOWNLOADED_SO_FAR));
            long expected = row.optLong("bytes");
            if (written > MAX_FILE || (expected > 0 && written > expected)) { fail(row, "integrity_failed"); return; }
            row.put("writtenBytes", Math.max(0, written));
            if (state == DownloadManager.STATUS_SUCCESSFUL) {
                verify(row, job);
            } else if (state == DownloadManager.STATUS_FAILED) {
                int reason = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_REASON));
                fail(row, reason == DownloadManager.ERROR_INSUFFICIENT_SPACE ? "space_low" : "transfer_failed");
            } else {
                row.put("status", state == DownloadManager.STATUS_RUNNING ? "transferring" : "queued");
                // Progress is read from the system. Only transitions requiring persistence write to disk.
            }
        }
    }

    private void verify(JSONObject row, long job) throws IOException, JSONException {
        String id = row.getString("id");
        File staging = new File(directory, id + ".part");
        File destination = file(id);
        try {
            long expected = row.optLong("bytes");
            try (InputStream input = new ParcelFileDescriptor.AutoCloseInputStream(downloads.openDownloadedFile(job));
                 FileOutputStream output = new FileOutputStream(staging)) {
                if (!copyVerified(input, output, expected, row.getString("md5"))) throw new OfflineException("integrity_failed");
                output.getFD().sync();
            }
            if (!matchesFile(staging, expected, row.getString("md5")) || !validDuration(staging, row.getLong("durationMs"))) {
                throw new OfflineException("integrity_failed");
            }
            if (!staging.renameTo(destination)) throw new IOException("rename");
            markReady(row, destination);
        } catch (OfflineException error) {
            fail(row, error.getMessage());
        } catch (IOException | NoSuchAlgorithmException error) {
            fail(row, "storage_unavailable");
        } finally {
            staging.delete();
        }
        if ("ready".equals(row.optString("status"))) releaseCompletedJob(row);
    }

    private void markReady(JSONObject row, File audio) throws IOException, JSONException {
        row.put("status", "ready").put("writtenBytes", row.getLong("bytes"))
                .put("verifiedAt", System.currentTimeMillis());
        write(row);
        checkedFiles.put(row.getString("id"), audio.lastModified());
    }

    // Keep the job id until the ready row is durable; an interrupted cleanup is idempotent.
    private void releaseCompletedJob(JSONObject row) throws JSONException, IOException {
        long job = row.optLong("job");
        if (job <= 0) return;
        downloads.remove(job);
        row.remove("job");
        write(row);
    }

    static boolean matchesFile(File saved, long expected, String md5) throws IOException {
        if (!saved.isFile() || saved.length() != expected) return false;
        try (InputStream input = new FileInputStream(saved)) {
            return copyVerified(input, null, expected, md5);
        } catch (NoSuchAlgorithmException unavailable) {
            throw new IOException("digest unavailable", unavailable);
        }
    }

    static boolean copyVerified(InputStream input, OutputStream output, long expected, String md5)
            throws IOException, NoSuchAlgorithmException {
        if (expected <= 0 || expected > MAX_FILE) return false;
        MessageDigest digest = MessageDigest.getInstance("MD5");
        byte[] buffer = new byte[64 * 1024];
        long length = 0;
        int count;
        while ((count = input.read(buffer)) != -1) {
            length += count;
            if (length > expected) return false;
            digest.update(buffer, 0, count);
            if (output != null) output.write(buffer, 0, count);
        }
        StringBuilder hex = new StringBuilder(32);
        for (byte value : digest.digest()) hex.append(String.format(Locale.ROOT, "%02x", value & 0xff));
        return length == expected && md5.contentEquals(hex);
    }

    private static boolean validDuration(File file, long expected) {
        MediaMetadataRetriever retriever = new MediaMetadataRetriever();
        try {
            retriever.setDataSource(file.getAbsolutePath());
            long duration = Long.parseLong(retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION));
            long tolerance = Math.max(4000, Math.min(10_000, expected / 30));
            return duration > 0 && Math.abs(duration - expected) <= tolerance;
        } catch (RuntimeException error) {
            return false;
        } finally {
            try { retriever.release(); } catch (IOException | RuntimeException ignored) {}
        }
    }

    private void applyCacheSettings() throws JSONException, IOException {
        if (!cacheEnabled()) {
            for (JSONObject row : rows()) {
                if ("cache".equals(row.optString("kind")) && !"ready".equals(row.optString("status"))) erase(row);
            }
        }
        trimCache(0);
    }

    private boolean trimCache(long additional) throws JSONException, IOException {
        List<JSONObject> cache = new ArrayList<>();
        long total = additional + wet().reservedBytes();
        for (JSONObject row : rows()) {
            if (!"cache".equals(row.optString("kind"))) continue;
            refresh(row);
            if (expired(row) || "failed".equals(row.optString("status"))) { erase(row); continue; }
            cache.add(row);
            total += row.optLong("bytes");
        }
        cache.sort(Comparator.comparingLong((JSONObject row) -> row.optLong("lastUsedAt")));
        for (JSONObject row : cache) {
            if (total <= cacheBudget()) break;
            erase(row);
            total -= row.optLong("bytes");
        }
        return total <= cacheBudget();
    }

    private boolean expired(JSONObject row) {
        return "cache".equals(row.optString("kind")) && "ready".equals(row.optString("status"))
                && System.currentTimeMillis() - row.optLong("verifiedAt") >= CACHE_TTL;
    }

    private void fail(JSONObject row, String code) throws IOException, JSONException {
        long job = row.optLong("job");
        if (job > 0) downloads.remove(job);
        String id = row.getString("id");
        checkedFiles.remove(id);
        deleteIfPresent(file(id));
        deleteIfPresent(new File(directory, id + ".part"));
        row.put("status", "failed").put("error", code);
        row.remove("job");
        write(row);
    }

    private void erase(JSONObject row) throws IOException {
        if (row == null) return;
        String id = row.optString("id");
        long job = row.optLong("job");
        if (job <= 0 && isPending(row)) job = recoverJob(id);
        if (job > 0) downloads.remove(job);
        checkedFiles.remove(id);
        deleteIfPresent(file(id));
        deleteIfPresent(new File(directory, id + ".part"));
        if (!index.edit().remove("entry:" + id).commit()) throw new IOException("index");
    }

    private static void deleteIfPresent(File file) throws IOException {
        if (!file.delete() && file.exists()) throw new IOException("cleanup");
    }

    private File file(String id) { return new File(directory, id + ".audio"); }

    private void write(JSONObject row) throws IOException, JSONException {
        if (!index.edit().putString("entry:" + row.getString("id"), row.toString()).commit()) throw new IOException("index");
    }

    private JSONObject read(String id) {
        if (!id.matches("[a-f0-9-]{36}")) return null;
        String value = index.getString("entry:" + id, null);
        if (value == null) return null;
        try {
            JSONObject row = new JSONObject(value);
            return id.equals(row.optString("id")) ? row : null;
        } catch (JSONException error) { return null; }
    }

    private List<JSONObject> rows() {
        List<JSONObject> rows = new ArrayList<>();
        for (String key : index.getAll().keySet()) {
            if (!key.startsWith("entry:")) continue;
            JSONObject row = read(key.substring(6));
            if (row != null) rows.add(row);
        }
        return rows;
    }

    private static JSONObject publicRow(JSONObject row) throws JSONException {
        return new JSONObject(row, new String[] {
                "id", "kind", "trackId", "name", "artist", "durationMs", "quality", "level", "rendition", "mime",
                "bytes", "writtenBytes", "status", "error", "createdAt", "lastUsedAt", "verifiedAt", "unmeteredOnly"
        });
    }

    private boolean unmeteredNetwork() {
        ConnectivityManager manager = context.getSystemService(ConnectivityManager.class);
        NetworkCapabilities network = manager.getNetworkCapabilities(manager.getActiveNetwork());
        return network != null && network.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
                && network.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED);
    }

    private static String limited(String text) { return text.substring(0, Math.min(text.length(), 256)); }

    static boolean trustedSource(String value) {
        try {
            URI url = URI.create(value);
            return "https".equalsIgnoreCase(url.getScheme()) && url.getPort() == -1 && url.getRawUserInfo() == null
                    && url.getHost() != null && url.getHost().toLowerCase(Locale.ROOT).endsWith(".music.126.net");
        } catch (IllegalArgumentException error) { return false; }
    }

    File readyMediaFile(String path) {
        if (path == null || !path.startsWith(MEDIA_PATH)) return null;
        JSONObject row = read(path.substring(MEDIA_PATH.length()));
        if (row == null || !"ready".equals(row.optString("status")) || expired(row)) return null;
        File media = file(row.optString("id"));
        return media.length() > 0 && media.length() == row.optLong("bytes") ? media : null;
    }

    WebResourceResponse serveAudio(WebResourceRequest request) {
        String path = request.getUrl().getPath();
        if (path == null || !path.startsWith(MEDIA_PATH)) return null;
        File file = readyMediaFile(path);
        if (request.isForMainFrame() || !"GET".equals(request.getMethod()) || file == null) return empty(404, "Not Found", Collections.emptyMap());
        JSONObject row = read(path.substring(MEDIA_PATH.length()));
        if (row == null) return empty(404, "Not Found", Collections.emptyMap());
        long size = file.length();
        if (size <= 0 || size != row.optLong("bytes")) return empty(404, "Not Found", Collections.emptyMap());
        String range = null;
        for (Map.Entry<String, String> header : request.getRequestHeaders().entrySet()) {
            if ("range".equalsIgnoreCase(header.getKey())) range = header.getValue();
        }
        long[] bounds = AudioByteRange.bounds(range, size);
        if (bounds == null) {
            return empty(416, "Range Not Satisfiable", Collections.singletonMap("Content-Range", "bytes */" + size));
        }
        long length = bounds[1] - bounds[0] + 1;
        Map<String, String> headers = new HashMap<>();
        headers.put("Accept-Ranges", "bytes");
        headers.put("Content-Length", String.valueOf(length));
        headers.put("Cache-Control", "no-store");
        if (range != null) {
            headers.put("Content-Range", "bytes " + bounds[0] + "-" + bounds[1] + "/" + size);
        }
        try {
            return new WebResourceResponse(row.optString("mime"), null, range == null ? 200 : 206,
                    range == null ? "OK" : "Partial Content", headers,
                    AudioByteRange.open(file, size, bounds[0], bounds[1]));
        } catch (IOException error) { return empty(404, "Not Found", Collections.emptyMap()); }
    }

    private static WebResourceResponse empty(int code, String message, Map<String, String> headers) {
        return new WebResourceResponse("text/plain", "UTF-8", code, message, headers, null);
    }

    private static final class OfflineException extends IOException {
        OfflineException(String code) { super(code); }
    }
}
