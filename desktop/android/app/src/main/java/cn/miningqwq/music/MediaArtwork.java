package cn.miningqwq.music;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.URL;

import javax.net.ssl.HttpsURLConnection;

/** Reads the same public thumbnail when a NetEase CDN node denies WebView canvas access. */
final class MediaArtwork {
    private static final int MAX_BYTES = 256 * 1024;
    private static final int TIMEOUT_MS = 4000;

    private MediaArtwork() {}

    static URL thumbnail(String cover) throws IOException, URISyntaxException {
        URI uri = new URI(cover);
        String host = uri.getHost();
        if (!"https".equalsIgnoreCase(uri.getScheme()) || host == null || !host.matches("(?i)p\\d+\\.music\\.126\\.net")
                || uri.getRawUserInfo() != null || (uri.getPort() != -1 && uri.getPort() != 443)) return null;
        return new URI("https", null, host, -1, uri.getPath(), "param=256y256", null).toURL();
    }

    static Bitmap fetch(String cover) {
        try {
            URL url = thumbnail(cover);
            if (url == null) return null;
            HttpsURLConnection connection = (HttpsURLConnection) url.openConnection();
            try {
                connection.setInstanceFollowRedirects(false);
                connection.setConnectTimeout(TIMEOUT_MS);
                connection.setReadTimeout(TIMEOUT_MS);
                if (connection.getResponseCode() != 200 || connection.getContentLength() > MAX_BYTES) return null;

                try (InputStream input = connection.getInputStream()) {
                    ByteArrayOutputStream output = new ByteArrayOutputStream();
                    byte[] buffer = new byte[8192];
                    int read;
                    while ((read = input.read(buffer)) != -1) {
                        if (output.size() + read > MAX_BYTES || Thread.currentThread().isInterrupted()) return null;
                        output.write(buffer, 0, read);
                    }
                    byte[] bytes = output.toByteArray();
                    BitmapFactory.Options size = new BitmapFactory.Options();
                    size.inJustDecodeBounds = true;
                    BitmapFactory.decodeByteArray(bytes, 0, bytes.length, size);
                    if (size.outWidth < 1 || size.outHeight < 1 || size.outWidth > 512 || size.outHeight > 512) return null;
                    return BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
                }
            } finally {
                connection.disconnect();
            }
        } catch (IOException | URISyntaxException ignored) {
            return null;
        }
    }
}
