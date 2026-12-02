package cn.miningqwq.music;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;
import android.widget.Button;
import android.widget.LinearLayout;

/** Packaged only as a launcher in the opt-in experiment. No URL or entitlement inputs. */
public final class ProbeActivity extends Activity {
    @Override public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        LinearLayout controls = new LinearLayout(this);
        controls.setOrientation(LinearLayout.VERTICAL);
        String[] labels = {"播放三段测试录音", "暂停或继续", "跳到第 5 秒", "下一首", "停止"};
        String[] actions = {"play", "pause", "seek", "next", "stop"};
        for (int i = 0; i < labels.length; i++) {
            Button button = new Button(this);
            button.setText(labels[i]);
            String command = actions[i];
            button.setOnClickListener(v -> startForegroundService(new Intent(this, ProbePlaybackService.class).setAction(command)));
            controls.addView(button);
        }
        setContentView(controls);
    }
}
