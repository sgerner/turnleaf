package app.turnleaf.reader;

import android.app.Activity;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "ReaderChrome")
public class ReaderChromePlugin extends Plugin {
    static final class State {
        final boolean enabled;
        final boolean pageButtonsEnabled;
        final boolean statusBarVisible;

        State(boolean enabled, boolean pageButtonsEnabled, boolean statusBarVisible) {
            this.enabled = enabled;
            this.pageButtonsEnabled = pageButtonsEnabled;
            this.statusBarVisible = statusBarVisible;
        }
    }

    static volatile boolean enabled = false;
    static volatile boolean pageButtonsEnabled = false;
    /** Reader controls are open: show the status bar while the navigation bar stays hidden. */
    static volatile boolean statusBarVisible = false;

    @PluginMethod
    public void setEnabled(PluginCall call) {
        Boolean value = call.getBoolean("enabled", false);
        Boolean pageButtons = call.getBoolean("pageButtons");
        updateEnabled(value != null && value, pageButtons);
        apply(call::resolve);
    }

    @PluginMethod
    public void setPageButtons(PluginCall call) {
        Boolean value = call.getBoolean("enabled", false);
        updatePageButtonsEnabled(value != null && value);
        call.resolve();
    }

    @PluginMethod
    public void setStatusBar(PluginCall call) {
        Boolean value = call.getBoolean("visible", false);
        if (!updateStatusBarVisible(value != null && value)) {
            call.resolve();
            return;
        }
        apply(call::resolve);
    }

    static synchronized void updateEnabled(boolean nextEnabled) {
        updateEnabled(nextEnabled, null);
    }

    static synchronized void updateEnabled(boolean nextEnabled, Boolean nextPageButtons) {
        enabled = nextEnabled;
        if (!nextEnabled) {
            pageButtonsEnabled = false;
            statusBarVisible = false;
        } else if (nextPageButtons != null) {
            pageButtonsEnabled = nextPageButtons;
        }
    }

    static synchronized void updatePageButtonsEnabled(boolean nextEnabled) {
        pageButtonsEnabled = nextEnabled;
    }

    /** Returns true when reader chrome is enabled and the window must re-apply its bars. */
    static synchronized boolean updateStatusBarVisible(boolean nextVisible) {
        statusBarVisible = enabled && nextVisible;
        return enabled;
    }

    static synchronized State snapshot() {
        return new State(enabled, pageButtonsEnabled, statusBarVisible);
    }

    static void applyTo(Activity activity, boolean enabled) {
        applyTo(activity, enabled, null);
    }

    static void applyTo(Activity activity, boolean enabled, Runnable onComplete) {
        if (activity instanceof MainActivity) {
            ((MainActivity) activity).applyReaderChrome(enabled, onComplete);
        } else if (onComplete != null) {
            onComplete.run();
        }
    }

    private void apply(Runnable onComplete) {
        applyTo(getActivity(), enabled, onComplete);
    }
}
