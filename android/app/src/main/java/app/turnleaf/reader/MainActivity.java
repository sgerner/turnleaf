package app.turnleaf.reader;

import com.getcapacitor.BridgeActivity;
import android.os.Build;
import android.os.Bundle;
import android.view.KeyEvent;
import android.view.Window;
import android.view.WindowManager;
import androidx.annotation.RequiresApi;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

public class MainActivity extends BridgeActivity {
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
        runOnUiThread(
            () -> {
                Window window = getWindow();
                if (window == null) {
                    return;
                }
                WindowCompat.setDecorFitsSystemWindows(window, !enabled);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    applyDisplayCutoutMode(window, enabled);
                }
                WindowInsetsControllerCompat controller =
                    WindowCompat.getInsetsController(window, window.getDecorView());
                if (controller == null) {
                    return;
                }

                if (enabled) {
                    controller.hide(WindowInsetsCompat.Type.systemBars());
                    controller.setSystemBarsBehavior(
                        WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                    );
                } else {
                    controller.show(WindowInsetsCompat.Type.systemBars());
                }
            }
        );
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

    interface WindowJsEventSink {
        void trigger(String eventName, String data);
    }

    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        ReaderChromePlugin.State chromeState = ReaderChromePlugin.snapshot();
        if (
            getBridge() != null &&
            dispatchReaderKey(
                event.getKeyCode(),
                event.getAction(),
                event.getRepeatCount(),
                event.hasNoModifiers(),
                VolumeButtonsPlugin.enabled,
                chromeState.enabled,
                chromeState.pageButtonsEnabled,
                (eventName, data) -> getBridge().triggerWindowJSEvent(eventName, data)
            )
        ) {
            return true;
        }

        return super.dispatchKeyEvent(event);
    }

    static boolean dispatchReaderKey(
        int keyCode,
        int action,
        int repeatCount,
        boolean hasNoModifiers,
        boolean volumeButtonsEnabled,
        boolean readerChromeEnabled,
        boolean pageButtonsEnabled,
        WindowJsEventSink sink
    ) {
        if (keyCode == KeyEvent.KEYCODE_VOLUME_UP || keyCode == KeyEvent.KEYCODE_VOLUME_DOWN) {
            if (!volumeButtonsEnabled) {
                return false;
            }
            if (action == KeyEvent.ACTION_DOWN && repeatCount == 0) {
                String direction = keyCode == KeyEvent.KEYCODE_VOLUME_UP ? "previous" : "next";
                sink.trigger(
                    "turnleafVolumeButton",
                    "{\"direction\":\"" + direction + "\"}"
                );
            }
            return true;
        }

        if (keyCode == KeyEvent.KEYCODE_PAGE_UP || keyCode == KeyEvent.KEYCODE_PAGE_DOWN) {
            if (!readerChromeEnabled || !pageButtonsEnabled || !hasNoModifiers) {
                return false;
            }
            if (action == KeyEvent.ACTION_DOWN && repeatCount == 0) {
                String direction = keyCode == KeyEvent.KEYCODE_PAGE_UP ? "previous" : "next";
                sink.trigger(
                    "turnleafPageButton",
                    "{\"direction\":\"" + direction + "\"}"
                );
            }
            return true;
        }

        return false;
    }
}
