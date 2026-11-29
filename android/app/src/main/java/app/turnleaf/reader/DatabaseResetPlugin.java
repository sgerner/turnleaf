package app.turnleaf.reader;

import android.content.Context;
import android.system.ErrnoException;
import android.system.Os;
import android.system.OsConstants;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.util.regex.Pattern;

@CapacitorPlugin(name = "DatabaseReset")
public class DatabaseResetPlugin extends Plugin {
    private static final Pattern SAFE_DATABASE_NAME = Pattern.compile("^[A-Za-z0-9_-]+$");
    private static final String[] SIDECAR_SUFFIXES = {"", "-wal", "-shm", "-journal"};

    @PluginMethod
    public void deleteDatabaseFiles(PluginCall call) {
        String requested = call.getString("database", "turnleaf");
        String database = requested == null || requested.isEmpty() ? "turnleaf" : requested;
        if (!SAFE_DATABASE_NAME.matcher(database).matches()) {
            call.reject("Invalid database name.");
            return;
        }

        Context context = getContext();
        if (context == null) {
            call.reject("Android application context is unavailable.");
            return;
        }

        String dbFileName = database + "SQLite.db";
        context.deleteDatabase(dbFileName);

        for (String suffix : SIDECAR_SUFFIXES) {
            File target = context.getDatabasePath(dbFileName + suffix);
            try {
                Os.remove(target.getAbsolutePath());
            } catch (ErrnoException error) {
                if (error.errno != OsConstants.ENOENT) {
                    call.reject("Could not unlink " + target.getName() + ": " + error.getMessage(), error);
                    return;
                }
            }
        }

        call.resolve();
    }
}
