package app.turnleaf.reader;

import com.getcapacitor.BridgeActivity;
import android.os.Build;
import android.os.Bundle;
import android.view.KeyEvent;
import android.view.Window;
import android.view.WindowManager;
import androidx.annotation.RequiresApi;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        resetReaderSessionState();
        registerPlugin(ReaderChromePlugin.class);
        registerPlugin(VolumeButtonsPlugin.class);
        registerPlugin(KeepAwakePlugin.class);
        super.onCreate(savedInstanceState);
        Window window = getWindow();
        if (window != null) {
            WindowCompat.setDecorFitsSystemWindows(window, false);
        }
    }

    static void resetReaderSessionState() {
        ReaderChromePlugin.enabled = false;
        VolumeButtonsPlugin.enabled = false;
    }

    @Override
    public void onResume() {
        super.onResume();
        if (ReaderChromePlugin.enabled) {
            applyReaderChrome(true);
        }
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus && ReaderChromePlugin.enabled) {
            applyReaderChrome(true);
        }
    }

    void applyReaderChrome(boolean enabled) {
        applyReaderChrome(enabled, null);
    }

    void applyReaderChrome(boolean enabled, Runnable onComplete) {
        runOnUiThread(
            () -> {
                try {
                    Window window = getWindow();
                    if (window == null) {
                        return;
                    }
                    WindowCompat.setDecorFitsSystemWindows(window, false);
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                        applyDisplayCutoutMode(window, enabled);
                    }
                    WindowInsetsControllerCompat controller =
                        WindowCompat.getInsetsController(window, window.getDecorView());
                    if (controller != null) {
                        controller.setSystemBarsBehavior(systemBarsBehaviorForReaderChrome(enabled));
                        if (enabled) {
                            controller.hide(WindowInsetsCompat.Type.systemBars());
                        } else {
                            controller.show(WindowInsetsCompat.Type.systemBars());
                        }
                    }
                    ViewCompat.requestApplyInsets(window.getDecorView());
                } finally {
                    if (onComplete != null) {
                        onComplete.run();
                    }
                }
            }
        );
    }

    static int systemBarsBehaviorForReaderChrome(boolean enabled) {
        return enabled
            ? WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            : WindowInsetsControllerCompat.BEHAVIOR_DEFAULT;
    }

    @RequiresApi(Build.VERSION_CODES.P)
    static int displayCutoutModeForReaderChrome(boolean enabled) {
        return enabled
            ? WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
            : WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_DEFAULT;
    }

    @RequiresApi(Build.VERSION_CODES.P)
    static void applyDisplayCutoutMode(Window window, boolean enabled) {
        WindowManager.LayoutParams attributes = window.getAttributes();
        if (attributes == null) {
            return;
        }
        int cutoutMode = displayCutoutModeForReaderChrome(enabled);
        if (attributes.layoutInDisplayCutoutMode != cutoutMode) {
            attributes.layoutInDisplayCutoutMode = cutoutMode;
            window.setAttributes(attributes);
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
