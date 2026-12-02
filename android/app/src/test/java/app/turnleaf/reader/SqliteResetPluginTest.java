package app.turnleaf.reader;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class SqliteResetPluginTest {
    @Rule
    public TemporaryFolder temporaryFolder = new TemporaryFolder();

    private static void writeText(File file, String content) throws IOException {
        File parent = file.getParentFile();
        if (parent != null && !parent.exists()) {
            assertTrue(parent.mkdirs());
        }
        try (FileOutputStream stream = new FileOutputStream(file)) {
            stream.write(content.getBytes(StandardCharsets.UTF_8));
        }
    }

    @Test
    public void validatesSupportedDatabaseNames() {
        assertTrue(SqliteResetPlugin.isSupportedDatabaseName(null));
        assertTrue(SqliteResetPlugin.isSupportedDatabaseName("turnleaf"));
        assertTrue(SqliteResetPlugin.isSupportedDatabaseName("turnleafSQLite.db"));
        assertFalse(SqliteResetPlugin.isSupportedDatabaseName("../other"));
        assertFalse(SqliteResetPlugin.isSupportedDatabaseName("other"));
    }

    @Test
    public void deletesMainDatabaseSidecarsAndPendingMarkerWhilePreservingOtherFiles()
        throws IOException {
        File dbDir = temporaryFolder.newFolder("databases");
        File filesDir = temporaryFolder.newFolder("files");
        File epubFile = new File(new File(filesDir, "books"), "primary-1-10.epub");
        writeText(epubFile, "epub-payload");

        File mainDb = new File(dbDir, "turnleafSQLite.db");
        File walFile = new File(dbDir, "turnleafSQLite.db-wal");
        File shmFile = new File(dbDir, "turnleafSQLite.db-shm");
        File journalFile = new File(dbDir, "turnleafSQLite.db-journal");
        writeText(mainDb, "sqlite-main");
        writeText(walFile, "sqlite-wal");
        writeText(shmFile, "sqlite-shm");
        writeText(journalFile, "sqlite-journal");

        assertNull(
            SqliteResetPlugin.ensureResetPendingMarker(dbDir, SqliteResetPlugin.DEFAULT_FILE_OPS)
        );
        assertTrue(SqliteResetPlugin.isResetPending(dbDir, SqliteResetPlugin.DEFAULT_FILE_OPS));

        assertNull(
            SqliteResetPlugin.deleteDatabaseFilesAtomically(
                dbDir,
                SqliteResetPlugin.DEFAULT_FILE_OPS
            )
        );

        assertFalse(mainDb.exists());
        assertFalse(walFile.exists());
        assertFalse(shmFile.exists());
        assertFalse(journalFile.exists());
        assertFalse(SqliteResetPlugin.isResetPending(dbDir, SqliteResetPlugin.DEFAULT_FILE_OPS));
        assertTrue(epubFile.exists());
    }

    @Test
    public void rollsBackStagedDatabaseAndSidecarsAndKeepsResetPendingWhenWalDeleteFails()
        throws IOException {
        File dbDir = temporaryFolder.newFolder("databases");
        File mainDb = new File(dbDir, "turnleafSQLite.db");
        File walFile = new File(dbDir, "turnleafSQLite.db-wal");
        File shmFile = new File(dbDir, "turnleafSQLite.db-shm");
        writeText(mainDb, "sqlite-main");
        writeText(walFile, "sqlite-wal");
        writeText(shmFile, "sqlite-shm");

        SqliteResetPlugin.FileOperations failingWalDeleteOps =
            new SqliteResetPlugin.FileOperations() {
                @Override
                public boolean exists(File file) {
                    return SqliteResetPlugin.DEFAULT_FILE_OPS.exists(file);
                }

                @Override
                public boolean mkdirs(File file) {
                    return SqliteResetPlugin.DEFAULT_FILE_OPS.mkdirs(file);
                }

                @Override
                public boolean createNewFile(File file) {
                    return SqliteResetPlugin.DEFAULT_FILE_OPS.createNewFile(file);
                }

                @Override
                public boolean rename(File source, File destination) {
                    return SqliteResetPlugin.DEFAULT_FILE_OPS.rename(source, destination);
                }

                @Override
                public boolean delete(File file) {
                    if (
                        file != null &&
                        file.getName().equals("turnleafSQLite.db-wal.reset-staged")
                    ) {
                        return false;
                    }
                    return SqliteResetPlugin.DEFAULT_FILE_OPS.delete(file);
                }
            };

        assertEquals(
            "Could not delete turnleafSQLite.db-wal.",
            SqliteResetPlugin.deleteDatabaseFilesAtomically(dbDir, failingWalDeleteOps)
        );

        // Main DB and WAL sidecar must remain preserved at live paths (no partial main-only delete),
        // and reset-pending must stay set until a clean retry completes.
        assertTrue(mainDb.exists());
        assertTrue(walFile.exists());
        assertTrue(SqliteResetPlugin.isResetPending(dbDir, SqliteResetPlugin.DEFAULT_FILE_OPS));

        // Relaunch / retry with healthy filesystem operations completes deletion and clears pending.
        assertNull(
            SqliteResetPlugin.deleteDatabaseFilesAtomically(
                dbDir,
                SqliteResetPlugin.DEFAULT_FILE_OPS
            )
        );
        assertFalse(mainDb.exists());
        assertFalse(walFile.exists());
        assertFalse(shmFile.exists());
        assertFalse(SqliteResetPlugin.isResetPending(dbDir, SqliteResetPlugin.DEFAULT_FILE_OPS));
    }
}
