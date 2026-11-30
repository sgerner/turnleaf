package app.turnleaf.reader;

import android.app.Activity;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "ReaderChrome")
public class ReaderChromePlugin extends Plugin {
    static volatile boolean enabled = false;
    static volatile boolean pageButtonsEnabled = false;

    @PluginMethod
    public void setEnabled(PluginCall call) {
        Boolean value = call.getBoolean("enabled", false);
        updateEnabled(value != null && value);
        apply();
        call.resolve();
    }

    @PluginMethod
    public void setPageButtons(PluginCall call) {
        Boolean value = call.getBoolean("enabled", false);
        updatePageButtonsEnabled(value != null && value);
        call.resolve();
    }

    static void updateEnabled(boolean nextEnabled) {
        enabled = nextEnabled;
        if (!nextEnabled) {
            pageButtonsEnabled = false;
        }
    }

    static void updatePageButtonsEnabled(boolean nextEnabled) {
        pageButtonsEnabled = nextEnabled;
    }

    static void applyTo(Activity activity, boolean enabled) {
        if (activity instanceof MainActivity) {
            ((MainActivity) activity).applyReaderChrome(enabled);
        }
    }

    private void apply() {
        applyTo(getActivity(), enabled);
    }
}
