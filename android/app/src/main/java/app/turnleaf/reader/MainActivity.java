package app.turnleaf.reader;

import com.getcapacitor.BridgeActivity;
import android.os.Bundle;
import android.view.KeyEvent;
import android.view.View;
import android.view.Window;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

public class MainActivity extends BridgeActivity {
    private int chromeTransitionId = 0;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(ReaderChromePlugin.class);
        registerPlugin(VolumeButtonsPlugin.class);
        registerPlugin(KeepAwakePlugin.class);
        super.onCreate(savedInstanceState);
    }

    @Override
    public void onResume() {
        super.onResume();
        applyReaderChrome(ReaderChromePlugin.enabled);
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) {
            applyReaderChrome(ReaderChromePlugin.enabled);
        }
    }

    void applyReaderChrome(boolean enabled) {
        applyReaderChrome(enabled, null);
    }

    void applyReaderChrome(boolean enabled, Runnable onComplete) {
        runOnUiThread(
            () -> {
                final int transitionId = ++chromeTransitionId;
                Window window = getWindow();
                View decorView = window != null ? window.getDecorView() : null;
                if (window == null || decorView == null) {
                    if (onComplete != null) {
                        onComplete.run();
                    }
                    return;
                }

                WindowCompat.setDecorFitsSystemWindows(window, !enabled);
                WindowInsetsControllerCompat controller =
                    WindowCompat.getInsetsController(window, decorView);
                if (controller != null) {
                    if (enabled) {
                        controller.hide(WindowInsetsCompat.Type.systemBars());
                        controller.setSystemBarsBehavior(
                            WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                        );
                    } else {
                        controller.show(WindowInsetsCompat.Type.systemBars());
                    }
                }
                decorView.requestApplyInsets();

                if (onComplete == null) {
                    return;
                }

                View targetView = getBridge() != null && getBridge().getWebView() != null
                    ? getBridge().getWebView()
                    : decorView;
                waitForReaderChromeLayout(
                    decorView,
                    targetView,
                    enabled,
                    transitionId,
                    0,
                    onComplete
                );
            }
        );
    }

    private void waitForReaderChromeLayout(
        View decorView,
        View targetView,
        boolean enabled,
        int transitionId,
        int attempt,
        Runnable onComplete
    ) {
        if (transitionId != chromeTransitionId || isFinishing() || isDestroyed()) {
            onComplete.run();
            return;
        }
        WindowInsetsCompat insets = ViewCompat.getRootWindowInsets(decorView);
        boolean barsVisible = insets == null
            || insets.isVisible(WindowInsetsCompat.Type.statusBars())
            || insets.isVisible(WindowInsetsCompat.Type.navigationBars());
        boolean settled = enabled ? !barsVisible : barsVisible;
        if (settled || attempt >= 16) {
            if (!targetView.post(onComplete)) {
                onComplete.run();
            }
            return;
        }
        if (
            !decorView.postDelayed(
                () ->
                    waitForReaderChromeLayout(
                        decorView,
                        targetView,
                        enabled,
                        transitionId,
                        attempt + 1,
                        onComplete
                    ),
                16L
            )
        ) {
            onComplete.run();
        }
    }

    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        if (handleVolumeKey(event.getKeyCode(), event, event.getAction() == KeyEvent.ACTION_DOWN)) {
            return true;
        }

        return super.dispatchKeyEvent(event);
    }

    private boolean handleVolumeKey(int keyCode, KeyEvent event, boolean down) {
        if (!VolumeButtonsPlugin.enabled || getBridge() == null) {
            return false;
        }

        if (keyCode != KeyEvent.KEYCODE_VOLUME_UP && keyCode != KeyEvent.KEYCODE_VOLUME_DOWN) {
            return false;
        }

        if (!down) {
            return true;
        }

        if (event.getRepeatCount() != 0) {
            return true;
        }

        String direction = keyCode == KeyEvent.KEYCODE_VOLUME_UP ? "previous" : "next";
        getBridge().triggerWindowJSEvent(
            "turnleafVolumeButton",
            "{\"direction\":\"" + direction + "\"}"
        );
        return true;
    }
}
