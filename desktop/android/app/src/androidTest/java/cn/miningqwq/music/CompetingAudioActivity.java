package cn.miningqwq.music;

import android.app.Activity;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioTrack;
import android.os.Bundle;
import android.widget.TextView;

/** A second installed package with its own UID, media focus and output clock. */
public final class CompetingAudioActivity extends Activity {
    private AudioTrack track;
    private AudioFocusRequest focus;
    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        AudioAttributes attrs = new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC).build();
        focus = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN).setAudioAttributes(attrs).build();
        TextView clock = new TextView(this);
        setContentView(clock);
        if (getSystemService(AudioManager.class).requestAudioFocus(focus) != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) return;
        short[] samples = new short[16000];
        for (int i = 0; i < samples.length; i++) samples[i] = (short)(2500 * Math.sin(i * Math.PI * 2 * 330 / 16000));
        track = new AudioTrack.Builder().setAudioAttributes(attrs).setAudioFormat(new AudioFormat.Builder().setSampleRate(16000)
                .setEncoding(AudioFormat.ENCODING_PCM_16BIT).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
                .setBufferSizeInBytes(samples.length * 2).setTransferMode(AudioTrack.MODE_STATIC).build();
        track.write(samples, 0, samples.length);
        track.setLoopPoints(0, samples.length, -1);
        track.play();
        clock.post(new Runnable() { public void run() {
            if (track == null) return;
            if (track.getPlaybackHeadPosition() > 1600) clock.setText("Other app is playing");
            clock.postDelayed(this, 100);
        } });
    }
    @Override public void onStop() { super.onStop(); finish(); }
    @Override public void onDestroy() {
        if (track != null) { track.release(); track = null; }
        if (focus != null) getSystemService(AudioManager.class).abandonAudioFocusRequest(focus);
        super.onDestroy();
    }
}
