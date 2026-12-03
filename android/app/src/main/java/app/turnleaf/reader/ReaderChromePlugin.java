package app.turnleaf.reader;

import android.app.Activity;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "ReaderChrome")
public class ReaderChromePlugin extends Plugin {
    private final ReaderWindowController testController;

    public ReaderChromePlugin() {
        this.testController = null;
    }

    ReaderChromePlugin(ReaderWindowController testController) {
        this.testController = testController;
    }

    @PluginMethod
    public void setEnabled(PluginCall call) {
        Boolean value = call.getBoolean("enabled", false);
        Boolean pageButtons = call.getBoolean("pageButtons");
        setEnabled(value != null && value, pageButtons, call::resolve);
    }

    @PluginMethod
    public void setPageButtons(PluginCall call) {
        Boolean value = call.getBoolean("enabled", false);
        setPageButtons(value != null && value);
        call.resolve();
    }

    @Override
    protected void handleOnDestroy() {
        super.handleOnDestroy();
        setEnabled(false, null, null);
    }

    void setEnabled(boolean enabled) {
        setEnabled(enabled, null, null);
    }

    void setEnabled(boolean enabled, Runnable onComplete) {
        setEnabled(enabled, null, onComplete);
    }

    void setEnabled(boolean enabled, Boolean pageButtons) {
        setEnabled(enabled, pageButtons, null);
    }

    void setEnabled(boolean enabled, Boolean pageButtons, Runnable onComplete) {
        ReaderWindowController controller = resolveController();
        if (controller == null) {
            if (onComplete != null) {
                onComplete.run();
            }
            return;
        }
        controller.getReaderWindowState().updateReaderChromeEnabled(enabled, pageButtons);
        controller.applyReaderChrome(enabled, onComplete);
    }

    void setPageButtons(boolean enabled) {
        ReaderWindowController controller = resolveController();
        if (controller != null) {
            controller.getReaderWindowState().setPageButtonsEnabled(enabled);
        }
    }

    static void applyTo(Activity activity, boolean enabled) {
        applyTo(activity, enabled, null);
    }

    static void applyTo(Activity activity, boolean enabled, Runnable onComplete) {
        if (activity instanceof ReaderWindowController) {
            ReaderWindowController controller = (ReaderWindowController) activity;
            controller.getReaderWindowState().updateReaderChromeEnabled(enabled, null);
            controller.applyReaderChrome(enabled, onComplete);
        } else if (onComplete != null) {
            onComplete.run();
        }
    }

    private ReaderWindowController resolveController() {
        if (testController != null) {
            return testController;
        }
        if (getBridge() == null) {
            return null;
        }
        Activity activity = getActivity();
        return activity instanceof ReaderWindowController ? (ReaderWindowController) activity : null;
    }
}
