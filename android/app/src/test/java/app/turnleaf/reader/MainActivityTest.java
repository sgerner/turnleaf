package app.turnleaf.reader;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;

import android.view.WindowManager;
import androidx.core.view.WindowInsetsControllerCompat;
import org.junit.Test;

public class MainActivityTest {
    @Test
    public void displayCutoutModeUsesShortEdgesOnlyWhileReaderChromeIsEnabled() {
        assertEquals(
            WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES,
            MainActivity.displayCutoutModeForReaderChrome(true)
        );
        assertEquals(
            WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_DEFAULT,
            MainActivity.displayCutoutModeForReaderChrome(false)
        );
    }

    @Test
    public void systemBarsBehaviorUsesTransientSwipeOnlyWhileReaderChromeIsEnabled() {
        assertEquals(
            WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE,
            MainActivity.systemBarsBehaviorForReaderChrome(true)
        );
        assertEquals(
            WindowInsetsControllerCompat.BEHAVIOR_DEFAULT,
            MainActivity.systemBarsBehaviorForReaderChrome(false)
        );
    }

    @Test
    public void resetReaderSessionStateClearsStaticPluginFlags() {
        ReaderChromePlugin.enabled = true;
        VolumeButtonsPlugin.enabled = true;

        MainActivity.resetReaderSessionState();

        assertFalse(ReaderChromePlugin.enabled);
        assertFalse(VolumeButtonsPlugin.enabled);
    }
}
