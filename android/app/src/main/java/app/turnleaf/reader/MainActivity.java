package app.turnleaf.reader;

import com.getcapacitor.BridgeActivity;
import android.annotation.SuppressLint;
import android.content.pm.ActivityInfo;
import android.os.Build;
import android.os.Bundle;
import android.view.KeyEvent;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import androidx.annotation.RequiresApi;
import androidx.core.splashscreen.SplashScreen;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import java.util.ArrayList;
import java.util.List;

public class MainActivity extends BridgeActivity {
    private static final int MAX_CHROME_LAYOUT_ATTEMPTS = 45;
    private static final long CHROME_LAYOUT_POLL_MS = 16L;

    private int chromeTransitionId = 0;
    private boolean hasPendingChromeTarget = false;
    private boolean pendingChromeEnabled = false;
    private boolean pendingStatusBarVisible = false;
    private final List<Runnable> pendingChromeCallbacks = new ArrayList<>();

    @Override
    public void onCreate(Bundle savedInstanceState) {
        SplashScreen.installSplashScreen(this);
        resetReaderSessionState();
        registerPlugin(ReaderChromePlugin.class);
        registerPlugin(VolumeButtonsPlugin.class);
        registerPlugin(KeepAwakePlugin.class);
        registerPlugin(AppPrivateTransferPlugin.class);
        super.onCreate(savedInstanceState);
        Window window = getWindow();
        if (window != null) {
            WindowCompat.setDecorFitsSystemWindows(window, false);
        }
    }

    static void resetReaderSessionState() {
        ReaderChromePlugin.updateEnabled(false);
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

    @Override
    public void onDestroy() {
        chromeTransitionId++;
        flushPendingChromeCallbacks();
        super.onDestroy();
    }

    void applyReaderChrome(boolean enabled) {
        applyReaderChrome(enabled, null);
    }

    void applyReaderChrome(boolean enabled, Runnable onComplete) {
        runOnUiThread(
            () -> {
                boolean statusBarVisible = enabled && ReaderChromePlugin.statusBarVisible;
                Window window = getWindow();
                View decorView = window != null ? window.getDecorView() : null;
                if (window == null || decorView == null) {
                    chromeTransitionId++;
                    flushPendingChromeCallbacks();
                    if (onComplete != null) {
                        onComplete.run();
                    }
                    return;
                }

                WindowCompat.setDecorFitsSystemWindows(window, false);
                applyRequestedOrientation(
                    requestedOrientationForReader(enabled, ReaderChromePlugin.orientation)
                );
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    applyDisplayCutoutMode(window, enabled);
                }
                WindowInsetsControllerCompat controller =
                    WindowCompat.getInsetsController(window, decorView);
                if (controller != null) {
                    controller.setSystemBarsBehavior(systemBarsBehaviorForReaderChrome(enabled));
                    if (enabled) {
                        controller.hide(WindowInsetsCompat.Type.navigationBars());
                        if (statusBarVisible) {
                            controller.show(WindowInsetsCompat.Type.statusBars());
                        } else {
                            controller.hide(WindowInsetsCompat.Type.statusBars());
                        }
                    } else {
                        controller.show(WindowInsetsCompat.Type.systemBars());
                    }
                }
                ViewCompat.requestApplyInsets(decorView);

                if (
                    hasPendingChromeTarget
                        && pendingChromeEnabled == enabled
                        && pendingStatusBarVisible == statusBarVisible
                        && !pendingChromeCallbacks.isEmpty()
                ) {
                    if (onComplete != null) {
                        pendingChromeCallbacks.add(onComplete);
                    }
                    return;
                }

                if (onComplete != null) {
                    pendingChromeCallbacks.add(onComplete);
                }
                if (pendingChromeCallbacks.isEmpty()) return;

                final int transitionId = ++chromeTransitionId;
                hasPendingChromeTarget = true;
                pendingChromeEnabled = enabled;
                pendingStatusBarVisible = statusBarVisible;

                View targetView = getBridge() != null && getBridge().getWebView() != null
                    ? getBridge().getWebView()
                    : decorView;
                waitForReaderChromeLayout(
                    decorView,
                    targetView,
                    enabled,
                    statusBarVisible,
                    transitionId,
                    0
                );
            }
        );
    }

    /** Orientation lock chosen in the reader; released (unspecified) outside the reader. */
    static int requestedOrientationForReader(boolean readerEnabled, String orientation) {
        if (!readerEnabled) {
            return ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED;
        }
        switch (ReaderChromePlugin.normalizeOrientation(orientation)) {
            case ReaderChromePlugin.ORIENTATION_PORTRAIT:
                return ActivityInfo.SCREEN_ORIENTATION_SENSOR_PORTRAIT;
            case ReaderChromePlugin.ORIENTATION_LANDSCAPE:
                return ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE;
            default:
                return ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED;
        }
    }

    void applyReaderOrientation(Runnable onComplete) {
        runOnUiThread(
            () -> {
                try {
                    applyRequestedOrientation(
                        requestedOrientationForReader(
                            ReaderChromePlugin.enabled,
                            ReaderChromePlugin.orientation
                        )
                    );
                } finally {
                    if (onComplete != null) {
                        onComplete.run();
                    }
                }
            }
        );
    }

    // The reader applies an orientation the user picked in its settings.
    @SuppressLint("SourceLockedOrientationActivity")
    private void applyRequestedOrientation(int requested) {
        if (getRequestedOrientation() != requested) {
            setRequestedOrientation(requested);
        }
    }

    static int systemBarsBehaviorForReaderChrome(boolean enabled) {
        return enabled
            ? WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            : WindowInsetsControllerCompat.BEHAVIOR_DEFAULT;
    }

    private void flushPendingChromeCallbacks() {
        hasPendingChromeTarget = false;
        if (pendingChromeCallbacks.isEmpty()) {
            return;
        }
        List<Runnable> callbacks = new ArrayList<>(pendingChromeCallbacks);
        pendingChromeCallbacks.clear();
        for (Runnable callback : callbacks) {
            callback.run();
        }
    }

    private void completeChromeTransition(int transitionId) {
        if (transitionId != chromeTransitionId) {
            return;
        }
        flushPendingChromeCallbacks();
    }

    static boolean readerChromeInsetsSettled(
        boolean enabled,
        boolean statusBarVisible,
        boolean insetsAvailable,
        boolean statusBarsShown,
        boolean navigationBarsShown
    ) {
        if (!enabled) {
            return !insetsAvailable || statusBarsShown;
        }
        return insetsAvailable && statusBarsShown == statusBarVisible && !navigationBarsShown;
    }

    private void waitForReaderChromeLayout(
        View decorView,
        View targetView,
        boolean enabled,
        boolean statusBarVisible,
        int transitionId,
        int attempt
    ) {
        if (transitionId != chromeTransitionId) {
            return;
        }
        if (isFinishing() || isDestroyed()) {
            completeChromeTransition(transitionId);
            return;
        }
        WindowInsetsCompat insets = ViewCompat.getRootWindowInsets(decorView);
        boolean settled = readerChromeInsetsSettled(
            enabled,
            statusBarVisible,
            insets != null,
            insets != null && insets.isVisible(WindowInsetsCompat.Type.statusBars()),
            insets != null && insets.isVisible(WindowInsetsCompat.Type.navigationBars())
        );
        if ((settled && !targetView.isLayoutRequested()) || attempt >= MAX_CHROME_LAYOUT_ATTEMPTS) {
            if (
                !targetView.post(
                    () -> {
                        if (!targetView.post(() -> completeChromeTransition(transitionId))) {
                            completeChromeTransition(transitionId);
                        }
                    }
                )
            ) {
                completeChromeTransition(transitionId);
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
                        statusBarVisible,
                        transitionId,
                        attempt + 1
                    ),
                CHROME_LAYOUT_POLL_MS
            )
        ) {
            completeChromeTransition(transitionId);
        }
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
