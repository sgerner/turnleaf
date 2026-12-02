package app.turnleaf.reader;

import android.content.Context;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.IOException;

@CapacitorPlugin(name = "SqliteReset")
public class SqliteResetPlugin extends Plugin {
    static final String DATABASE_FILE = "turnleafSQLite.db";
    static final String STAGED_SUFFIX = ".reset-staged";
    static final String RESET_PENDING_MARKER = "turnleafSQLite.reset-pending";

    private static final String[] SIDECAR_FILES = {
        DATABASE_FILE + "-shm",
        DATABASE_FILE + "-journal",
        DATABASE_FILE + "-wal",
    };

    private static final String[] ALLOWED_FILES = {
        DATABASE_FILE,
        DATABASE_FILE + "-wal",
        DATABASE_FILE + "-shm",
        DATABASE_FILE + "-journal",
    };

    interface FileOperations {
        boolean exists(File file);
        boolean mkdirs(File file);
        boolean createNewFile(File file);
        boolean rename(File source, File destination);
        boolean delete(File file);
    }

    static final FileOperations DEFAULT_FILE_OPS = new FileOperations() {
        @Override
        public boolean exists(File file) {
            return file != null && file.exists();
        }

        @Override
        public boolean mkdirs(File file) {
            return file != null && file.mkdirs();
        }

        @Override
        public boolean createNewFile(File file) {
            if (file == null) {
                return false;
            }
            try {
                return file.createNewFile();
            } catch (IOException ignored) {
                return false;
            }
        }

        @Override
        public boolean rename(File source, File destination) {
            return source != null && destination != null && source.renameTo(destination);
        }

        @Override
        public boolean delete(File file) {
            return file != null && file.delete();
        }
    };

    static boolean isSupportedDatabaseName(String requested) {
        return requested == null || requested.equals("turnleaf") || requested.equals(DATABASE_FILE);
    }

    static String ensureResetPendingMarker(File databaseDirectory, FileOperations ops) {
        if (databaseDirectory == null) {
            return "Android database directory is unavailable.";
        }
        if (!ops.exists(databaseDirectory) && !ops.mkdirs(databaseDirectory) && !ops.exists(databaseDirectory)) {
            return "Could not create Android database directory.";
        }
        File marker = new File(databaseDirectory, RESET_PENDING_MARKER);
        if (!ops.exists(marker)) {
            boolean created = ops.createNewFile(marker);
            if (!created && !ops.exists(marker)) {
                return "Could not record pending SQLite reset.";
            }
        }
        return null;
    }

    static boolean isResetPending(File databaseDirectory, FileOperations ops) {
        if (databaseDirectory == null) {
            return false;
        }
        if (ops.exists(new File(databaseDirectory, RESET_PENDING_MARKER))) {
            return true;
        }
        for (String fileName : ALLOWED_FILES) {
            if (ops.exists(new File(databaseDirectory, fileName + STAGED_SUFFIX))) {
                return true;
            }
        }
        return false;
    }

    static void rollbackStagedFiles(File databaseDirectory, FileOperations ops) {
        if (databaseDirectory == null) {
            return;
        }
        for (String fileName : ALLOWED_FILES) {
            File live = new File(databaseDirectory, fileName);
            File staged = new File(databaseDirectory, fileName + STAGED_SUFFIX);
            if (ops.exists(staged) && !ops.exists(live)) {
                ops.rename(staged, live);
            }
        }
    }

    static String deleteDatabaseFilesAtomically(File databaseDirectory, FileOperations ops) {
        String markerFailure = ensureResetPendingMarker(databaseDirectory, ops);
        if (markerFailure != null) {
            return markerFailure;
        }

        for (String fileName : ALLOWED_FILES) {
            File live = new File(databaseDirectory, fileName);
            File staged = new File(databaseDirectory, fileName + STAGED_SUFFIX);
            if (ops.exists(live)) {
                if (ops.exists(staged) && !ops.delete(staged) && ops.exists(staged)) {
                    rollbackStagedFiles(databaseDirectory, ops);
                    return "Could not clear staged file for " + fileName + ".";
                }
                if (!ops.rename(live, staged) || ops.exists(live) || !ops.exists(staged)) {
                    rollbackStagedFiles(databaseDirectory, ops);
                    return "Could not stage " + fileName + " for reset.";
                }
            }
        }

        boolean committedDataDeleted = false;
        for (String sidecar : SIDECAR_FILES) {
            File stagedSidecar = new File(databaseDirectory, sidecar + STAGED_SUFFIX);
            if (ops.exists(stagedSidecar)) {
                if (!ops.delete(stagedSidecar) && ops.exists(stagedSidecar)) {
                    if (!committedDataDeleted) {
                        rollbackStagedFiles(databaseDirectory, ops);
                    }
                    return "Could not delete " + sidecar + ".";
                }
                if (sidecar.endsWith("-wal") || sidecar.endsWith("-journal")) {
                    committedDataDeleted = true;
                }
            }
        }

        File stagedMain = new File(databaseDirectory, DATABASE_FILE + STAGED_SUFFIX);
        if (ops.exists(stagedMain) && !ops.delete(stagedMain) && ops.exists(stagedMain)) {
            if (!committedDataDeleted) {
                rollbackStagedFiles(databaseDirectory, ops);
            }
            return "Could not delete " + DATABASE_FILE + ".";
        }

        for (String fileName : ALLOWED_FILES) {
            if (
                ops.exists(new File(databaseDirectory, fileName)) ||
                ops.exists(new File(databaseDirectory, fileName + STAGED_SUFFIX))
            ) {
                if (!committedDataDeleted) {
                    rollbackStagedFiles(databaseDirectory, ops);
                }
                return "Database reset left residual file for " + fileName + ".";
            }
        }

        File marker = new File(databaseDirectory, RESET_PENDING_MARKER);
        if (ops.exists(marker) && !ops.delete(marker) && ops.exists(marker)) {
            return "Could not clear pending SQLite reset marker.";
        }
        return null;
    }

    private File resolveDatabaseDirectory(PluginCall call) {
        String requested = call.getString("database", "turnleaf");
        if (!isSupportedDatabaseName(requested)) {
            call.reject("Unsupported database name.");
            return null;
        }

        Context context = getContext();
        if (context == null) {
            call.reject("Android context is unavailable.");
            return null;
        }

        File dbFile = context.getDatabasePath(DATABASE_FILE);
        File directory = dbFile != null ? dbFile.getParentFile() : null;
        if (directory == null) {
            call.reject("Android database directory is unavailable.");
            return null;
        }
        return directory;
    }

    @PluginMethod
    public void markResetPending(PluginCall call) {
        File databaseDirectory = resolveDatabaseDirectory(call);
        if (databaseDirectory == null) {
            return;
        }
        String failureMessage = ensureResetPendingMarker(databaseDirectory, DEFAULT_FILE_OPS);
        if (failureMessage != null) {
            call.reject(failureMessage);
            return;
        }
        call.resolve();
    }

    @PluginMethod
    public void getResetStatus(PluginCall call) {
        File databaseDirectory = resolveDatabaseDirectory(call);
        if (databaseDirectory == null) {
            return;
        }
        JSObject result = new JSObject();
        result.put("pending", isResetPending(databaseDirectory, DEFAULT_FILE_OPS));
        call.resolve(result);
    }

    @PluginMethod
    public void deleteDatabase(PluginCall call) {
        File databaseDirectory = resolveDatabaseDirectory(call);
        if (databaseDirectory == null) {
            return;
        }
        String failureMessage = deleteDatabaseFilesAtomically(databaseDirectory, DEFAULT_FILE_OPS);
        if (failureMessage != null) {
            call.reject(failureMessage);
            return;
        }
        call.resolve();
    }
}
