package app.turnleaf.reader;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import android.annotation.SuppressLint;
import android.content.pm.ActivityInfo;
import android.view.KeyEvent;
import android.view.WindowManager;
import androidx.core.view.WindowInsetsControllerCompat;
import java.util.ArrayList;
import java.util.List;
import org.junit.Test;

public class MainActivityTest {
    private static final class RecordedEvent {
        final String name;
        final String data;

        RecordedEvent(String name, String data) {
            this.name = name;
            this.data = data;
        }
    }

    @Test
    public void preservesVolumeButtonGatingRepeatAndActionUpSemantics() {
        List<RecordedEvent> events = new ArrayList<>();
        MainActivity.WindowJsEventSink sink =
            (name, data) -> events.add(new RecordedEvent(name, data));

        // Disabled VolumeButtonsPlugin leaves volume keys to Android system handling.
        assertFalse(
            MainActivity.dispatchReaderKey(
                KeyEvent.KEYCODE_VOLUME_UP,
                KeyEvent.ACTION_DOWN,
                0,
                true,
                false,
                true,
                true,
                sink
            )
        );
        assertFalse(
            MainActivity.dispatchReaderKey(
                KeyEvent.KEYCODE_VOLUME_DOWN,
                KeyEvent.ACTION_UP,
                0,
                true,
                false,
                true,
                true,
                sink
            )
        );
        assertTrue(events.isEmpty());

        // Enabled VolumeButtonsPlugin emits once on initial ACTION_DOWN and consumes repeats/ACTION_UP.
        assertTrue(
            MainActivity.dispatchReaderKey(
                KeyEvent.KEYCODE_VOLUME_UP,
                KeyEvent.ACTION_DOWN,
                0,
                true,
                true,
                false,
                false,
                sink
            )
        );
        assertTrue(
            MainActivity.dispatchReaderKey(
                KeyEvent.KEYCODE_VOLUME_UP,
                KeyEvent.ACTION_DOWN,
                1,
                true,
                true,
                false,
                false,
                sink
            )
        );
        assertTrue(
            MainActivity.dispatchReaderKey(
                KeyEvent.KEYCODE_VOLUME_UP,
                KeyEvent.ACTION_UP,
                0,
                true,
                true,
                false,
                false,
                sink
            )
        );
        assertEquals(1, events.size());
        assertEquals("turnleafVolumeButton", events.get(0).name);
        assertEquals("{\"direction\":\"previous\"}", events.get(0).data);

        assertTrue(
            MainActivity.dispatchReaderKey(
                KeyEvent.KEYCODE_VOLUME_DOWN,
                KeyEvent.ACTION_DOWN,
                0,
                true,
                true,
                true,
                false,
                sink
            )
        );
        assertEquals(2, events.size());
        assertEquals("turnleafVolumeButton", events.get(1).name);
        assertEquals("{\"direction\":\"next\"}", events.get(1).data);
    }

    @Test
    public void gatesPageButtonsOnReaderChromePageButtonsModifiersRepeatAndActionUpIndependentOfVolumeButtons() {
        List<RecordedEvent> events = new ArrayList<>();
        MainActivity.WindowJsEventSink sink =
            (name, data) -> events.add(new RecordedEvent(name, data));

        // Outside active reading (ReaderChrome disabled), page keys pass through to WebView DOM.
        assertFalse(
            MainActivity.dispatchReaderKey(
                KeyEvent.KEYCODE_PAGE_DOWN,
                KeyEvent.ACTION_DOWN,
                0,
                true,
                true,
                false,
                true,
                sink
            )
        );
        assertFalse(
            MainActivity.dispatchReaderKey(
                KeyEvent.KEYCODE_PAGE_UP,
                KeyEvent.ACTION_UP,
                0,
                true,
                false,
                false,
                true,
                sink
            )
        );

        // When a reader dialog is open or an interactive control holds focus in WebView
        // (readerChromeEnabled == true, pageButtonsEnabled == false), page keys pass through
        // to super.dispatchKeyEvent(event) so WebView handles Page Up/Down natively.
        assertFalse(
            MainActivity.dispatchReaderKey(
                KeyEvent.KEYCODE_PAGE_DOWN,
                KeyEvent.ACTION_DOWN,
                0,
                true,
                true,
                true,
                false,
                sink
            )
        );
        assertFalse(
            MainActivity.dispatchReaderKey(
                KeyEvent.KEYCODE_PAGE_DOWN,
                KeyEvent.ACTION_DOWN,
                2,
                true,
                false,
                true,
                false,
                sink
            )
        );
        assertFalse(
            MainActivity.dispatchReaderKey(
                KeyEvent.KEYCODE_PAGE_UP,
                KeyEvent.ACTION_UP,
                0,
                true,
                false,
                true,
                false,
                sink
            )
        );

        // Modified page keys (hasNoModifiers == false) pass through untouched.
        assertFalse(
            MainActivity.dispatchReaderKey(
                KeyEvent.KEYCODE_PAGE_DOWN,
                KeyEvent.ACTION_DOWN,
                0,
                false,
                false,
                true,
                true,
                sink
            )
        );
        assertTrue(events.isEmpty());

        // During active reading without open dialogs or interactive focus
        // (readerChromeEnabled && pageButtonsEnabled), page keys emit once on initial ACTION_DOWN
        // even when VolumeButtonsPlugin is disabled, and consume repeats and ACTION_UP.
        assertTrue(
            MainActivity.dispatchReaderKey(
                KeyEvent.KEYCODE_PAGE_UP,
                KeyEvent.ACTION_DOWN,
                0,
                true,
                false,
                true,
                true,
                sink
            )
        );
        assertTrue(
            MainActivity.dispatchReaderKey(
                KeyEvent.KEYCODE_PAGE_UP,
                KeyEvent.ACTION_DOWN,
                2,
                true,
                false,
                true,
                true,
                sink
            )
        );
        assertTrue(
            MainActivity.dispatchReaderKey(
                KeyEvent.KEYCODE_PAGE_UP,
                KeyEvent.ACTION_UP,
                0,
                true,
                false,
                true,
                true,
                sink
            )
        );
        assertEquals(1, events.size());
        assertEquals("turnleafPageButton", events.get(0).name);
        assertEquals("{\"direction\":\"previous\"}", events.get(0).data);

        assertTrue(
            MainActivity.dispatchReaderKey(
                KeyEvent.KEYCODE_PAGE_DOWN,
                KeyEvent.ACTION_DOWN,
                0,
                true,
                false,
                true,
                true,
                sink
            )
        );
        assertTrue(
            MainActivity.dispatchReaderKey(
                KeyEvent.KEYCODE_PAGE_DOWN,
                KeyEvent.ACTION_UP,
                0,
                true,
                false,
                true,
                true,
                sink
            )
        );
        assertEquals(2, events.size());
        assertEquals("turnleafPageButton", events.get(1).name);
        assertEquals("{\"direction\":\"next\"}", events.get(1).data);

        // D-pad keys stay on the WebView DOM path for spatial focus navigation.
        assertFalse(
            MainActivity.dispatchReaderKey(
                KeyEvent.KEYCODE_DPAD_UP,
                KeyEvent.ACTION_DOWN,
                0,
                true,
                true,
                true,
                true,
                sink
            )
        );
        assertFalse(
            MainActivity.dispatchReaderKey(
                KeyEvent.KEYCODE_DPAD_DOWN,
                KeyEvent.ACTION_DOWN,
                0,
                true,
                true,
                true,
                true,
                sink
            )
        );
    }

    @Test
    public void readerChromeStateResetsPageButtonsWhenReaderChromeDisables() {
        ReaderChromePlugin.updateEnabled(false);
        assertFalse(ReaderChromePlugin.enabled);
        assertFalse(ReaderChromePlugin.pageButtonsEnabled);

        // Pre-enable pageButtons state before setEnabled(true) stays preserved once chrome enables,
        // while MainActivity still requires readerChromeEnabled && pageButtonsEnabled.
        ReaderChromePlugin.updatePageButtonsEnabled(true);
        assertTrue(ReaderChromePlugin.pageButtonsEnabled);
        ReaderChromePlugin.updateEnabled(true);
        assertTrue(ReaderChromePlugin.enabled);
        assertTrue(ReaderChromePlugin.pageButtonsEnabled);

        ReaderChromePlugin.updatePageButtonsEnabled(false);
        assertFalse(ReaderChromePlugin.pageButtonsEnabled);

        // Disabling reader chrome resets pageButtonsEnabled so stale state cannot leak across sessions.
        ReaderChromePlugin.updatePageButtonsEnabled(true);
        ReaderChromePlugin.updateEnabled(false);
        assertFalse(ReaderChromePlugin.enabled);
        assertFalse(ReaderChromePlugin.pageButtonsEnabled);

        // Atomic enable with initial pageButtons sets both flags together in a single synchronized snapshot.
        ReaderChromePlugin.updateEnabled(true, false);
        ReaderChromePlugin.State dialogOpenSnapshot = ReaderChromePlugin.snapshot();
        assertTrue(dialogOpenSnapshot.enabled);
        assertFalse(dialogOpenSnapshot.pageButtonsEnabled);

        ReaderChromePlugin.updateEnabled(true, true);
        ReaderChromePlugin.State activeReadingSnapshot = ReaderChromePlugin.snapshot();
        assertTrue(activeReadingSnapshot.enabled);
        assertTrue(activeReadingSnapshot.pageButtonsEnabled);

        ReaderChromePlugin.updateEnabled(false, true);
        ReaderChromePlugin.State disabledSnapshot = ReaderChromePlugin.snapshot();
        assertFalse(disabledSnapshot.enabled);
        assertFalse(disabledSnapshot.pageButtonsEnabled);
    }

    @Test
    public void readerChromeStatusBarRevealOnlyAppliesWhileReaderChromeIsEnabled() {
        ReaderChromePlugin.updateEnabled(false);
        assertFalse(ReaderChromePlugin.updateStatusBarVisible(true));
        assertFalse(ReaderChromePlugin.snapshot().statusBarVisible);

        ReaderChromePlugin.updateEnabled(true);
        assertTrue(ReaderChromePlugin.updateStatusBarVisible(true));
        assertTrue(ReaderChromePlugin.snapshot().statusBarVisible);

        // Leaving the reader always drops the reveal so the next reader starts immersive.
        ReaderChromePlugin.updateEnabled(false);
        assertFalse(ReaderChromePlugin.snapshot().statusBarVisible);
        ReaderChromePlugin.updateEnabled(true);
        assertFalse(ReaderChromePlugin.snapshot().statusBarVisible);
        ReaderChromePlugin.updateEnabled(false);
    }

    @Test
    public void readerOrientationLocksOnlyWhileReaderChromeIsEnabled() {
        assertEquals(
            ActivityInfo.SCREEN_ORIENTATION_SENSOR_PORTRAIT,
            MainActivity.requestedOrientationForReader(true, "portrait")
        );
        assertEquals(
            ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE,
            MainActivity.requestedOrientationForReader(true, "landscape")
        );
        assertEquals(
            ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED,
            MainActivity.requestedOrientationForReader(true, "auto")
        );
        assertEquals(
            ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED,
            MainActivity.requestedOrientationForReader(true, "sideways")
        );
        assertEquals(
            ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED,
            MainActivity.requestedOrientationForReader(false, "portrait")
        );

        ReaderChromePlugin.updateEnabled(false);
        assertFalse(ReaderChromePlugin.updateOrientation("landscape"));
        assertEquals("auto", ReaderChromePlugin.orientation);
        ReaderChromePlugin.updateEnabled(true);
        assertTrue(ReaderChromePlugin.updateOrientation("landscape"));
        assertEquals("landscape", ReaderChromePlugin.orientation);
        // Leaving the reader releases the lock.
        ReaderChromePlugin.updateEnabled(false);
        assertEquals("auto", ReaderChromePlugin.orientation);
    }

    @Test
    public void readerChromeInsetsSettleOnRequestedStatusBarVisibility() {
        // Immersive reading: both bars hidden.
        assertTrue(MainActivity.readerChromeInsetsSettled(true, false, true, false, false));
        assertFalse(MainActivity.readerChromeInsetsSettled(true, false, true, true, false));
        // Controls open: status bar shown, navigation bar still hidden.
        assertTrue(MainActivity.readerChromeInsetsSettled(true, true, true, true, false));
        assertFalse(MainActivity.readerChromeInsetsSettled(true, true, true, false, false));
        assertFalse(MainActivity.readerChromeInsetsSettled(true, true, true, true, true));
        assertFalse(MainActivity.readerChromeInsetsSettled(true, false, false, false, false));
        // Outside the reader the status bar must be back.
        assertTrue(MainActivity.readerChromeInsetsSettled(false, false, false, false, false));
        assertTrue(MainActivity.readerChromeInsetsSettled(false, false, true, true, true));
        assertFalse(MainActivity.readerChromeInsetsSettled(false, false, true, false, true));
    }

    @Test
    @SuppressLint({"NewApi", "InlinedApi"})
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
        ReaderChromePlugin.updateEnabled(true, true);
        VolumeButtonsPlugin.enabled = true;

        MainActivity.resetReaderSessionState();

        assertFalse(ReaderChromePlugin.enabled);
        assertFalse(ReaderChromePlugin.pageButtonsEnabled);
        assertFalse(VolumeButtonsPlugin.enabled);
    }
}
