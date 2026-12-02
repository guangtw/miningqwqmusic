package cn.miningqwq.music;

import java.io.Closeable;
import java.io.File;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Arrays;
import java.util.HashMap;
import java.util.Map;

/** Worker-thread storage for a complete, authorized 48 kHz stereo float rendition. */
final class WetTrackCache {
    interface Grant {
        // Opaque SHA-256 identity binds the account, input recording, effective DSP and variant.
        String identity();
        boolean valid();
    }
    private static final int HEADER = 116;
    private static final int TRAILER = 40;
    private final File directory;
    private final Map<String, Write> pending = new HashMap<>();
    WetTrackCache(File directory) throws IOException {
        this.directory = directory;
        Files.createDirectories(directory.toPath());
        // One store owns this app-private directory for the lifetime of the playback service.
        File[] abandoned = directory.listFiles((dir, name) -> name.matches("[1-9][0-9]{0,19}-wet-[0-9]+\\.partial"));
        if (abandoned == null) throw new IOException("Unreadable cache directory");
        for (File part : abandoned) Files.deleteIfExists(part.toPath());
    }

    private File slot(String track) throws IOException {
        if (track == null || !track.matches("[1-9][0-9]{0,19}")) throw new IOException("Invalid track");
        return new File(directory, track + ".wav");
    }
    private static MessageDigest sha() {
        try { return MessageDigest.getInstance("SHA-256"); }
        catch (NoSuchAlgorithmException impossible) { throw new AssertionError(impossible); }
    }
    private static byte[] header(String identity, long frames) throws IOException {
        if (identity == null || !identity.matches("[0-9a-f]{64}") || frames <= 0 || frames > 33554400)
            throw new IOException("Invalid rendition");
        int bytes = (int)(frames * 8);
        ByteBuffer b = ByteBuffer.allocate(HEADER).order(ByteOrder.LITTLE_ENDIAN);
        b.putInt(0x46464952).putInt(HEADER + bytes + TRAILER - 8).putInt(0x45564157);
        b.putInt(0x20746d66).putInt(16).putShort((short)3).putShort((short)2).putInt(48000)
                .putInt(384000).putShort((short)8).putShort((short)32);
        b.putInt(0x6469716d).putInt(64).put(identity.getBytes(StandardCharsets.US_ASCII));
        b.putInt(0x61746164).putInt(bytes);
        return b.array();
    }
    synchronized void invalidate(String track) throws IOException {
        File file = slot(track);
        Write old = pending.remove(track);
        if (old != null) old.close();
        Files.deleteIfExists(file.toPath());
    }
    synchronized Write begin(String track, long frames, Grant grant) throws IOException {
        byte[] prefix = header(grant.identity(), frames);
        if (!grant.valid()) throw new IOException("Grant expired");
        invalidate(track);
        Write w = new Write(track, frames * 8, prefix, grant);
        pending.put(track, w);
        return w;
    }

    synchronized RandomAccessFile open(String track, long frames, Grant grant) throws IOException {
        File file = slot(track);
        if (!grant.valid()) { invalidate(track); return null; }
        return verified(file, frames, grant);
    }

    private RandomAccessFile verified(File file, long frames, Grant grant) throws IOException {
        if (!file.isFile()) return null;
        byte[] prefix = header(grant.identity(), frames);
        RandomAccessFile in = new RandomAccessFile(file, "r");
        boolean keep = false;
        try {
            long payload = frames * 8;
            if (in.length() != HEADER + payload + TRAILER) return null;
            byte[] actual = new byte[HEADER];
            in.readFully(actual);
            if (!Arrays.equals(actual, prefix)) return null;
            MessageDigest digest = sha();
            digest.update(actual);
            byte[] block = new byte[65536];
            while (payload > 0) {
                int n = (int)Math.min(payload, block.length);
                in.readFully(block, 0, n);
                digest.update(block, 0, n);
                payload -= n;
            }
            if (in.readInt() != 0x73686132 || in.readInt() != 0x20000000) return null;
            byte[] expected = new byte[32];
            in.readFully(expected);
            if (!MessageDigest.isEqual(expected, digest.digest()) || !grant.valid()) return null;
            in.seek(0);
            keep = true;
            return in;
        } finally { if (!keep) in.close(); }
    }

    final class Write implements Closeable {
        private final String track;
        private final Grant grant;
        private final File partial;
        private final MessageDigest digest = sha();
        private final RandomAccessFile out;
        private long remaining;
        private final long frames;
        private boolean closed;
        private Write(String track, long remaining, byte[] prefix, Grant grant) throws IOException {
            this.track = track; this.remaining = remaining; this.grant = grant;
            this.frames = remaining / 8;
            partial = File.createTempFile(track + "-wet-", ".partial", directory);
            out = new RandomAccessFile(partial, "rw");
            try { out.write(prefix); digest.update(prefix); }
            catch (IOException failure) { out.close(); Files.deleteIfExists(partial.toPath()); throw failure; }
        }
        void append(float[] pcm, int count) throws IOException {
            synchronized (WetTrackCache.this) {
                if (closed || !grant.valid() || count < 0 || count > pcm.length || (count & 1) != 0 ||
                        count * 4L > remaining || count > 65536) throw new IOException("Invalid PCM block");
                ByteBuffer bytes = ByteBuffer.allocate(count * 4).order(ByteOrder.LITTLE_ENDIAN);
                for (int i = 0; i < count; i++) {
                    if (!Float.isFinite(pcm[i])) throw new IOException("Nonfinite PCM");
                    bytes.putFloat(pcm[i]);
                }
                out.write(bytes.array());
                digest.update(bytes.array());
                remaining -= bytes.capacity();
            }
        }
        void finish() throws IOException {
            synchronized (WetTrackCache.this) {
                if (closed || remaining != 0 || pending.get(track) != this || !grant.valid())
                    throw new IOException("Incomplete or obsolete rendition");
                try {
                    out.writeInt(0x73686132); out.writeInt(0x20000000); out.write(digest.digest());
                    out.getFD().sync(); out.close();
                    try (RandomAccessFile checked = verified(partial, frames, grant)) {
                        if (checked == null) throw new IOException("Written rendition failed verification");
                    }
                    if (!grant.valid()) throw new IOException("Grant expired");
                    Files.move(partial.toPath(), slot(track).toPath(), StandardCopyOption.ATOMIC_MOVE,
                            StandardCopyOption.REPLACE_EXISTING);
                } finally { close(); }
            }
        }
        @Override public void close() throws IOException {
            synchronized (WetTrackCache.this) {
                if (!closed) {
                    closed = true;
                    pending.remove(track, this);
                    try { out.close(); } finally { Files.deleteIfExists(partial.toPath()); }
                }
            }
        }
    }
}
