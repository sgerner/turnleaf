package app.turnleaf.reader;

interface ReaderWindowController {
    ReaderWindowState getReaderWindowState();

    void applyReaderChrome(boolean enabled);

    default void applyReaderChrome(boolean enabled, Runnable onComplete) {
        applyReaderChrome(enabled);
        if (onComplete != null) {
            onComplete.run();
        }
    }

    void applyKeepAwake(boolean enabled);
}
