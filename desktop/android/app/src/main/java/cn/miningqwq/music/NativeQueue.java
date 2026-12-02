package cn.miningqwq.music;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/** Main-thread queue state. Media and credentials are never accepted here. */
final class NativeQueue {
    static final int MAX_TRACKS = 2048;
    static final class Track {
        final String id, title, artist, album, cover;
        final long durationMs;
        Track(String id, String title, long durationMs) {
            this(id, title, durationMs, "", "", "");
        }
        Track(String id, String title, long durationMs, String artist, String album, String cover) {
            if (id == null || !id.matches("[1-9][0-9]{0,19}") || title == null || title.length() > 256
                    || artist.length() > 192 || album.length() > 192 || cover.length() > 1024
                    || durationMs < 0 || durationMs > 86_400_000) throw new IllegalArgumentException("Invalid track");
            this.artist = artist; this.album = album; this.cover = cover;
            this.id = id; this.title = title; this.durationMs = durationMs;
        }
    }
    private List<Track> tracks = Collections.emptyList();
    private int index = -1;
    private long generation;
    private boolean paused;
    long replace(List<Track> input, int selected) {
        if (input == null || input.isEmpty() || input.size() > MAX_TRACKS || selected < 0 || selected >= input.size()
                || input.contains(null)) throw new IllegalArgumentException("Invalid queue");
        tracks = Collections.unmodifiableList(new ArrayList<>(input));
        history.clear();
        index = selected; paused = false; return ++generation;
    }
    long stop() { tracks = Collections.emptyList(); index = -1; paused = false; return ++generation; }
    long seek() { if (index < 0) throw new IllegalStateException("No track"); return ++generation; }
    boolean next() { return move(index + 1); }
    private final ArrayList<Integer> history = new ArrayList<>();
    List<Integer> shuffleHistory() { return new ArrayList<>(history); }
    void restoreHistory(List<Integer> saved) { history.clear(); history.addAll(saved); }
    boolean shuffle() {
        if (index < 0 || tracks.size() < 2) return index >= 0;
        if (history.size() >= MAX_TRACKS) history.remove(0);
        history.add(index);
        int offset = java.util.concurrent.ThreadLocalRandom.current().nextInt(1, tracks.size());
        return move((index + offset) % tracks.size());
    }
    boolean shufflePrevious() {
        return history.isEmpty() ? previous() : move(history.remove(history.size() - 1));
    }
    boolean first() { return move(0); }
    boolean previous() { return move(index - 1); }
    private boolean move(int selected) {
        if (index < 0 || selected < 0 || selected >= tracks.size()) return false;
        index = selected; ++generation; return true;
    }
    void pause(boolean value) { if (index >= 0) paused = value; }
    boolean paused() { return paused; }
    boolean accepts(long token) { return index >= 0 && generation == token; }
    long generation() { return generation; }
    int index() { return index; }
    Track current() { return index < 0 ? null : tracks.get(index); }
}
