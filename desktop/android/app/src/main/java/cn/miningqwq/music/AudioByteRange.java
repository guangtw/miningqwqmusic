package cn.miningqwq.music;

import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;

/** Inclusive bounds for one HTTP audio range. Multiple ranges are intentionally unsupported. */
final class AudioByteRange {
    private AudioByteRange() {}

    static long[] bounds(String range, long length) {
        if (length < 1) return null;
        if (range == null) return new long[]{0, length - 1};
        if (!range.matches("bytes=[0-9]*-[0-9]*")) return null;
        int separator = range.indexOf('-', 6);
        String from = range.substring(6, separator);
        String to = range.substring(separator + 1);
        try {
            if (from.isEmpty()) {
                long suffix = Long.parseLong(to);
                return suffix > 0 ? new long[]{Math.max(0, length - suffix), length - 1} : null;
            }
            long start = Long.parseLong(from);
            long end = to.isEmpty() ? length - 1 : Math.min(Long.parseLong(to), length - 1);
            return start <= end ? new long[]{start, end} : null;
        } catch (NumberFormatException error) {
            return null;
        }
    }

    static InputStream open(File file, long size, long first, long last) throws IOException {
        return new WebViewRangeStream(file, size, first, last);
    }

    /**
     * Chromium's intercept loader can call available() to compute bounds on the complete
     * representation and then skip(first) on the Java stream. Direct readers of a 206
     * response instead immediately read its body. Position at first on that first read
     * if the loader hasn't sought there, and terminate both paths at last.
     */
    private static final class WebViewRangeStream extends InputStream {
        private final FileInputStream file;
        private final long size, first, end;
        private long position;
        private boolean started;

        WebViewRangeStream(File source, long size, long first, long last) throws IOException {
            file = new FileInputStream(source);
            this.size = size;
            this.first = first;
            end = last + 1;
        }

        private void beginRead() throws IOException {
            if (started) return;
            if (position < first) {
                file.getChannel().position(first);
                position = first;
            }
            started = true;
        }

        @Override public int read() throws IOException {
            beginRead();
            if (position >= end) return -1;
            int result = file.read();
            if (result >= 0) position++;
            return result;
        }

        @Override public int read(byte[] bytes, int offset, int length) throws IOException {
            if (length == 0) return 0;
            beginRead();
            if (position >= end) return -1;
            int count = file.read(bytes, offset, (int) Math.min(length, end - position));
            if (count > 0) position += count;
            return count;
        }

        @Override public long skip(long count) throws IOException {
            if (count <= 0) return 0;
            long delta = Math.min(count, end - position);
            file.getChannel().position(position + delta);
            position += delta;
            if (position >= first) started = true;
            return delta;
        }

        @Override public int available() {
            // WebView's first size probe must also resolve suffix and open-ended requests.
            return (int) (started ? end - position : size);
        }

        @Override public void close() throws IOException { file.close(); }
    }
}
