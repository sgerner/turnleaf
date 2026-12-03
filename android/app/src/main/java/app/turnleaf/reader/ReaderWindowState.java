package app.turnleaf.reader;

import android.view.KeyEvent;

final class ReaderWindowState {
    static final class VolumeKeyResult {
        static final VolumeKeyResult NOT_CONSUMED = new VolumeKeyResult(false, null);
        static final VolumeKeyResult CONSUMED_NOOP = new VolumeKeyResult(true, null);
        static final VolumeKeyResult PREVIOUS = new VolumeKeyResult(true, "previous");
        static final VolumeKeyResult NEXT = new VolumeKeyResult(true, "next");

        final boolean consumed;
        final String direction;

        private VolumeKeyResult(boolean consumed, String direction) {
            this.consumed = consumed;
            this.direction = direction;
        }
    }

    static final class ChromeSnapshot {
        final boolean enabled;
        final boolean pageButtonsEnabled;

        ChromeSnapshot(boolean enabled, boolean pageButtonsEnabled) {
            this.enabled = enabled;
            this.pageButtonsEnabled = pageButtonsEnabled;
        }
    }

    private volatile boolean readerChromeEnabled = false;
    private volatile boolean pageButtonsEnabled = false;
    private volatile boolean volumeButtonsEnabled = false;
    private volatile boolean keepAwakeEnabled = false;

    synchronized boolean isReaderChromeEnabled() {
        return readerChromeEnabled;
    }

    synchronized boolean isPageButtonsEnabled() {
        return pageButtonsEnabled;
    }

    synchronized void setReaderChromeEnabled(boolean enabled) {
        updateReaderChromeEnabled(enabled, null);
    }

    synchronized void updateReaderChromeEnabled(boolean nextEnabled, Boolean nextPageButtons) {
        readerChromeEnabled = nextEnabled;
        if (!nextEnabled) {
            pageButtonsEnabled = false;
        } else if (nextPageButtons != null) {
            pageButtonsEnabled = nextPageButtons;
        }
    }

    synchronized void setPageButtonsEnabled(boolean enabled) {
        this.pageButtonsEnabled = enabled;
    }

    synchronized ChromeSnapshot snapshotReaderChrome() {
        return new ChromeSnapshot(readerChromeEnabled, pageButtonsEnabled);
    }

    boolean isVolumeButtonsEnabled() {
        return volumeButtonsEnabled;
    }

    void setVolumeButtonsEnabled(boolean enabled) {
        this.volumeButtonsEnabled = enabled;
    }

    boolean isKeepAwakeEnabled() {
        return keepAwakeEnabled;
    }

    void setKeepAwakeEnabled(boolean enabled) {
        this.keepAwakeEnabled = enabled;
    }

    synchronized void reset() {
        readerChromeEnabled = false;
        pageButtonsEnabled = false;
        volumeButtonsEnabled = false;
        keepAwakeEnabled = false;
    }

    VolumeKeyResult onVolumeKey(int keyCode, boolean down, int repeatCount, boolean bridgeAvailable) {
        if (!volumeButtonsEnabled || !bridgeAvailable) {
            return VolumeKeyResult.NOT_CONSUMED;
        }
        if (keyCode != KeyEvent.KEYCODE_VOLUME_UP && keyCode != KeyEvent.KEYCODE_VOLUME_DOWN) {
            return VolumeKeyResult.NOT_CONSUMED;
        }
        if (!down || repeatCount != 0) {
            return VolumeKeyResult.CONSUMED_NOOP;
        }
        return keyCode == KeyEvent.KEYCODE_VOLUME_UP
            ? VolumeKeyResult.PREVIOUS
            : VolumeKeyResult.NEXT;
    }
}
