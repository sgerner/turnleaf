package app.turnleaf.reader;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.os.Bundle;
import android.provider.OpenableColumns;
import android.system.ErrnoException;
import android.system.Os;
import android.system.OsConstants;
import android.system.StructStat;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.Bridge;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileDescriptor;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InterruptedIOException;
import java.io.OutputStream;
import java.io.UnsupportedEncodingException;
import java.net.HttpURLConnection;
import java.net.MalformedURLException;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.URL;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;
import java.util.concurrent.Executor;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Pattern;

@CapacitorPlugin(name = "AppPrivateTransfer")
public class AppPrivateTransferPlugin extends Plugin {
    static final String CODE_INVALID_PARAMETERS = "OS-PLUG-FLTR-0004";
    static final String CODE_INVALID_URL = "OS-PLUG-FLTR-0005";
    static final String CODE_PERMISSION_DENIED = "OS-PLUG-FLTR-0006";
    static final String CODE_CONNECTION_ERROR = "OS-PLUG-FLTR-0008";
    static final String CODE_HTTP_ERROR = "OS-PLUG-FLTR-0010";
    static final String CODE_GENERIC_ERROR = "OS-PLUG-FLTR-0011";
    static final String CODE_STORAGE_FULL = "OS-PLUG-FLTR-0012";

    static final int DEFAULT_TIMEOUT_MS = 60_000;
    static final long PROGRESS_INTERVAL_MS = 100L;
    static final int STREAM_BUFFER_BYTES = 16 * 1024;
    static final int MAX_REDIRECTS = 5;
    static final long MAX_DOWNLOAD_BYTES = 512L * 1024L * 1024L;
    static final long MAX_CHAPTER_ARCHIVE_BYTES = 2L * 1024L * 1024L * 1024L;
    static final int MAX_MARKDOWN_BYTES = 16 * 1024 * 1024;
    static final int MAX_IMPORT_JSON_BYTES = 5 * 1024 * 1024;
    static final int MARKDOWN_WRITE_CHUNK_BYTES = 8 * 1024;
    static final int MAX_MARKDOWN_FILENAME_CODE_POINTS = 120;
    static final int PRIVATE_FILE_MODE = 0600;
    static final int MAX_PRE_CANCELLED_IDS = 256;
    static final String EXPORT_SPOOL_DIR_NAME = "export-spool";
    static final long EXPORT_SPOOL_MAX_AGE_MS = 24L * 60L * 60L * 1000L;
    static final String STATE_EXPORT_SPOOL_TOKEN = "exportSpoolToken";
    static final String STATE_EXPORT_FILE_NAME = "exportFileName";
    static final String STATE_EXPORT_FORMAT = "exportFormat";
    static final String STATE_IMPORT_JSON_PENDING = "importJsonPending";
    private static final Pattern EXPORT_SPOOL_TOKEN_PATTERN = Pattern.compile(
        "^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$"
    );

    private static final Set<Integer> REDIRECT_STATUSES = Collections.unmodifiableSet(
        new HashSet<>(Arrays.asList(301, 302, 303, 307, 308))
    );

    private static final Set<String> ALLOWED_REQUEST_HEADERS = Collections.unmodifiableSet(
        new HashSet<>(
            Arrays.asList(
                "x-api-key",
                "accept",
                "cache-control",
                "if-none-match",
                "if-modified-since"
            )
        )
    );

    private static final Pattern SENSITIVE_AUTH_QUERY = Pattern.compile(
        "^(?:api[_-]?key|x-api-key|authorization|auth|(?:access|refresh)[_-]?token|token|password|secret)$",
        Pattern.CASE_INSENSITIVE
    );

    static final PosixFileOps ANDROID_POSIX_OPS = new PosixFileOps() {
        @Override
        public boolean isSymbolicLink(String path) throws TransferException {
            try {
                StructStat stat = Os.lstat(path);
                return OsConstants.S_ISLNK(stat.st_mode);
            } catch (ErrnoException error) {
                if (error.errno == OsConstants.ENOENT) {
                    return false;
                }
                throw new TransferException(TransferFailure.PATH_INSPECT_FAILED);
            }
        }

        @Override
        public FileDescriptor openWriteNoFollow(String path, int mode) throws TransferException {
            try {
                return Os.open(
                    path,
                    OsConstants.O_WRONLY |
                        OsConstants.O_CREAT |
                        OsConstants.O_TRUNC |
                        OsConstants.O_NOFOLLOW,
                    mode
                );
            } catch (ErrnoException error) {
                if (isStorageFullErrno(error.errno)) {
                    throw new TransferException(TransferFailure.STORAGE_FULL);
                }
                throw new TransferException(TransferFailure.OPEN_TARGET_FAILED);
            }
        }

        @Override
        public boolean isRegularFile(FileDescriptor fd) throws TransferException {
            try {
                StructStat stat = Os.fstat(fd);
                return OsConstants.S_ISREG(stat.st_mode);
            } catch (ErrnoException error) {
                throw new TransferException(TransferFailure.OPEN_TARGET_FAILED);
            }
        }

        @Override
        public int write(FileDescriptor fd, byte[] buffer, int offset, int byteCount)
            throws IOException {
            while (true) {
                try {
                    return Os.write(fd, buffer, offset, byteCount);
                } catch (ErrnoException error) {
                    if (
                        error.errno == OsConstants.EINTR &&
                        !Thread.currentThread().isInterrupted()
                    ) {
                        continue;
                    }
                    if (isStorageFullErrno(error.errno)) {
                        throw new StorageFullIOException("POSIX write failed: storage full.", error);
                    }
                    throw new IOException("POSIX write failed.", error);
                }
            }
        }

        @Override
        public void close(FileDescriptor fd) throws IOException {
            if (fd != null && fd.valid()) {
                try {
                    Os.close(fd);
                } catch (ErrnoException error) {
                    if (error.errno != OsConstants.EINTR) {
                        if (isStorageFullErrno(error.errno)) {
                            throw new StorageFullIOException(
                                "POSIX close failed: storage full.",
                                error
                            );
                        }
                        throw new IOException("POSIX close failed.", error);
                    }
                }
            }
        }
    };

    private static final AtomicInteger ANONYMOUS_TRANSFER_SEQUENCE = new AtomicInteger(0);

    private volatile boolean pluginDestroyed = false;
    private volatile String pendingExportSpoolToken = null;
    private volatile String pendingExportFileName = null;
    private volatile String pendingExportFormat = null;
    private volatile boolean pendingJsonImport = false;

    private final ConcurrentMap<String, ActiveTransfer> activeTransfers =
        new ConcurrentHashMap<>();

    private final Set<String> preCancelledTransferIds = Collections.newSetFromMap(
        new ConcurrentHashMap<>()
    );

    private final ExecutorService ioExecutor = Executors.newCachedThreadPool(runnable -> {
        Thread thread = new Thread(runnable, "turnleaf-private-transfer");
        thread.setDaemon(true);
        return thread;
    });

    interface ProgressListener {
        void onProgress(String url, long bytes, long contentLength, boolean lengthComputable);
    }

    interface TransportCheck {
        boolean hasLiveTransport();
    }

    interface CancellationCheck {
        boolean isCancelled();
    }

    interface ConnectionObserver {
        void onConnectionChanged(HttpURLConnection connection);
    }

    interface TransferResultSink {
        void onSuccess(File saved);

        void onError(TransferException error);
    }

    static final class ActiveTransfer {
        private static final int STATE_QUEUED = 0;
        private static final int STATE_RUNNING = 1;
        private static final int STATE_CANCELLED_BEFORE_START = 2;

        private final AtomicInteger executionState = new AtomicInteger(STATE_QUEUED);
        private final AtomicBoolean settled = new AtomicBoolean(false);
        private final TransferResultSink sink;
        private final Runnable onFinished;
        private volatile boolean cancelled = false;
        private volatile Future<?> future;
        private volatile HttpURLConnection connection;

        ActiveTransfer(TransferResultSink sink, Runnable onFinished) {
            this.sink = sink;
            this.onFinished = onFinished;
        }

        boolean tryEnterRunning() {
            return executionState.compareAndSet(STATE_QUEUED, STATE_RUNNING) && !cancelled;
        }

        void resolveOnce(File saved) {
            if (settled.compareAndSet(false, true)) {
                onFinished.run();
                sink.onSuccess(saved);
            }
        }

        void rejectOnce(TransferException error) {
            if (settled.compareAndSet(false, true)) {
                onFinished.run();
                sink.onError(error);
            }
        }

        void attachFuture(Future<?> taskFuture) {
            this.future = taskFuture;
            if (cancelled && taskFuture != null) {
                taskFuture.cancel(executionState.get() == STATE_RUNNING);
            }
        }

        void setConnection(HttpURLConnection nextConnection) {
            this.connection = nextConnection;
            if (cancelled && nextConnection != null) {
                nextConnection.disconnect();
            }
        }

        void cancel() {
            cancelled = true;
            boolean cancelledBeforeStart = executionState.compareAndSet(
                STATE_QUEUED,
                STATE_CANCELLED_BEFORE_START
            );
            Future<?> running = future;
            if (running != null) {
                running.cancel(!cancelledBeforeStart);
            }
            HttpURLConnection activeConnection = connection;
            if (activeConnection != null) {
                activeConnection.disconnect();
            }
            if (cancelledBeforeStart) {
                rejectOnce(new TransferException(TransferFailure.TRANSFER_CANCELLED));
            }
        }

        boolean isCancelled() {
            return cancelled || Thread.currentThread().isInterrupted();
        }
    }

    interface StreamSupplier {
        OutputStream open() throws IOException;
    }

    interface InputStreamSupplier {
        InputStream open() throws IOException;
    }

    interface PosixFileOps {
        boolean isSymbolicLink(String path) throws TransferException;

        FileDescriptor openWriteNoFollow(String path, int mode) throws TransferException;

        boolean isRegularFile(FileDescriptor fd) throws TransferException;

        int write(FileDescriptor fd, byte[] buffer, int offset, int byteCount) throws IOException;

        void close(FileDescriptor fd) throws IOException;
    }

    enum TransferFailure {
        URL_REQUIRED(CODE_INVALID_URL, "URL is required."),
        INVALID_DOWNLOAD_URL(CODE_INVALID_URL, "Invalid download URL."),
        TARGET_PATH_REQUIRED(CODE_INVALID_PARAMETERS, "Target path is required."),
        INVALID_TARGET_PATH(CODE_INVALID_PARAMETERS, "Invalid target path."),
        INVALID_FILE_URI(CODE_INVALID_PARAMETERS, "Invalid file URI."),
        INVALID_FILE_URI_PATH(CODE_INVALID_PARAMETERS, "Invalid file URI path."),
        TARGET_IS_DIRECTORY(CODE_INVALID_PARAMETERS, "Target path refers to a directory."),
        INVALID_SERVER_ORIGIN(CODE_INVALID_PARAMETERS, "Invalid Kavita server origin."),
        INVALID_REQUEST_HEADER(CODE_INVALID_PARAMETERS, "Invalid request header."),
        INVALID_HEADER_CHARS(CODE_INVALID_PARAMETERS, "Invalid request header characters."),
        DISALLOWED_REQUEST_HEADER(CODE_INVALID_PARAMETERS, "Disallowed request header."),
        NON_CONTENT_URI(
            CODE_INVALID_PARAMETERS,
            "Document picker did not return a content URI."
        ),
        MARKDOWN_REQUIRED(CODE_INVALID_PARAMETERS, "Markdown content is required."),
        MARKDOWN_TOO_LARGE(CODE_INVALID_PARAMETERS, "Markdown export exceeds maximum size."),
        JSON_REQUIRED(CODE_INVALID_PARAMETERS, "JSON content is required."),
        JSON_TOO_LARGE(CODE_INVALID_PARAMETERS, "JSON export exceeds maximum size."),
        JSON_IMPORT_TOO_LARGE(
            CODE_INVALID_PARAMETERS,
            "Selected JSON backup exceeds the 5 MiB limit."
        ),
        TEXT_REQUIRED(CODE_INVALID_PARAMETERS, "Text content is required."),
        TEXT_TOO_LARGE(CODE_INVALID_PARAMETERS, "Text export exceeds maximum size."),
        TARGET_MUST_BE_PRIVATE(
            CODE_PERMISSION_DENIED,
            "Target path must use app-private storage."
        ),
        TARGET_ESCAPES_PRIVATE_STORAGE(
            CODE_PERMISSION_DENIED,
            "Target path escapes app-private storage."
        ),
        TARGET_MUST_REFERENCE_FILE(
            CODE_PERMISSION_DENIED,
            "Target path must reference a file inside app-private storage."
        ),
        TARGET_UNSAFE_SEGMENTS(
            CODE_PERMISSION_DENIED,
            "Target path contains unsafe path segments."
        ),
        SYMLINK_FORBIDDEN(
            CODE_PERMISSION_DENIED,
            "Symbolic links are not permitted in app-private transfers."
        ),
        PATH_INSPECT_FAILED(CODE_PERMISSION_DENIED, "Could not inspect target path."),
        PATH_CANONICALIZE_FAILED(CODE_PERMISSION_DENIED, "Could not canonicalize target path."),
        OPEN_TARGET_FAILED(
            CODE_PERMISSION_DENIED,
            "Could not open private target file safely."
        ),
        CONNECT_FAILED(CODE_CONNECTION_ERROR, "Failed to connect to server."),
        STREAM_READ_FAILED(CODE_CONNECTION_ERROR, "Failed to read download stream."),
        STORAGE_FULL(CODE_STORAGE_FULL, "Insufficient storage space on device."),
        HTTP_STATUS(CODE_HTTP_ERROR, "HTTP request failed."),
        CONTEXT_UNAVAILABLE(CODE_GENERIC_ERROR, "Application context is unavailable."),
        TRANSFER_CANCELLED(CODE_GENERIC_ERROR, "The file transfer was cancelled."),
        TRANSFER_FAILED(CODE_GENERIC_ERROR, "The private file transfer failed."),
        PICKER_FAILED(CODE_GENERIC_ERROR, "Document picker failed."),
        OPEN_DOCUMENT_FAILED(CODE_GENERIC_ERROR, "Could not open selected document."),
        READ_JSON_DOCUMENT_FAILED(CODE_GENERIC_ERROR, "Could not read selected JSON document."),
        SPOOL_EXPORT_FAILED(CODE_GENERIC_ERROR, "Could not stage export payload."),
        WRITE_DOCUMENT_FAILED(CODE_GENERIC_ERROR, "Could not write Markdown document."),
        WRITE_JSON_DOCUMENT_FAILED(CODE_GENERIC_ERROR, "Could not write JSON document."),
        WRITE_TEXT_DOCUMENT_FAILED(CODE_GENERIC_ERROR, "Could not write text document."),
        RESOLVE_PRIVATE_STORAGE_FAILED(
            CODE_GENERIC_ERROR,
            "Could not resolve app-private storage."
        ),
        RESOLVE_TARGET_FAILED(CODE_GENERIC_ERROR, "Could not resolve target file."),
        CREATE_DIR_FAILED(CODE_GENERIC_ERROR, "Could not create target directory."),
        DOWNLOAD_TOO_LARGE(
            CODE_GENERIC_ERROR,
            "Downloaded file exceeds maximum allowed size."
        ),
        REDIRECT_UNSUPPORTED_STATUS(
            CODE_GENERIC_ERROR,
            "Kavita returned a redirect type Turnleaf cannot follow."
        ),
        REDIRECT_MISSING_LOCATION(
            CODE_GENERIC_ERROR,
            "Kavita redirected without a destination address."
        ),
        REDIRECT_INVALID_LOCATION(
            CODE_GENERIC_ERROR,
            "Kavita returned an invalid redirect address."
        ),
        REDIRECT_HTTPS_DOWNGRADE(
            CODE_GENERIC_ERROR,
            "Kavita redirected from HTTPS to insecure HTTP. Check the server's proxy configuration."
        ),
        REDIRECT_HTTP_TO_HTTPS(
            CODE_GENERIC_ERROR,
            "Kavita redirected from HTTP to HTTPS. Update the saved address to its final HTTPS address."
        ),
        REDIRECT_DIFFERENT_SERVER(
            CODE_GENERIC_ERROR,
            "Kavita redirected to a different server. Update the saved address to its final address."
        ),
        REDIRECT_TOO_MANY(
            CODE_GENERIC_ERROR,
            "Kavita redirected too many times. Check the saved server address."
        ),
        REDIRECT_LOOP(
            CODE_GENERIC_ERROR,
            "Kavita redirected in a loop. Check the saved server address."
        );

        final String code;
        final String userMessage;

        TransferFailure(String code, String userMessage) {
            this.code = code;
            this.userMessage = userMessage;
        }
    }

    static final class StorageFullIOException extends IOException {
        private static final long serialVersionUID = 1L;

        StorageFullIOException(String message) {
            super(message);
        }

        StorageFullIOException(String message, Throwable cause) {
            super(message, cause);
        }
    }

    static boolean isStorageFullErrno(int errno) {
        if (errno <= 0) {
            return false;
        }
        try {
            return errno == OsConstants.ENOSPC || errno == OsConstants.EDQUOT;
        } catch (RuntimeException ignored) {
            // Host JVM unit tests run against stubbed android.system.OsConstants.
            return false;
        }
    }

    static boolean isStorageFullError(Throwable error) {
        Throwable cursor = error;
        int depth = 0;
        while (cursor != null && depth < 8) {
            if (cursor instanceof StorageFullIOException) {
                return true;
            }
            if (cursor instanceof ErrnoException) {
                ErrnoException errnoError = (ErrnoException) cursor;
                if (isStorageFullErrno(errnoError.errno)) {
                    return true;
                }
            }
            String message = cursor.getMessage();
            if (message != null) {
                String lower = message.toLowerCase(Locale.ROOT);
                if (
                    lower.contains("enospc") ||
                    lower.contains("edquot") ||
                    lower.contains("no space left on device") ||
                    lower.contains("disk quota exceeded")
                ) {
                    return true;
                }
            }
            cursor = cursor.getCause();
            depth += 1;
        }
        return false;
    }

    static final class TransferException extends Exception {
        private static final long serialVersionUID = 1L;

        final TransferFailure failure;
        final String code;
        final Integer httpStatus;
        transient final Map<String, String> headers;

        TransferException(TransferFailure failure) {
            this(failure, null, null);
        }

        TransferException(
            TransferFailure failure,
            Integer httpStatus,
            Map<String, String> headers
        ) {
            super();
            this.failure = failure;
            this.code = failure.code;
            this.httpStatus = httpStatus;
            this.headers = headers;
        }

        String userMessage() {
            return failure.userMessage;
        }
    }

    static final class ExportOutcome {
        final boolean exported;
        final String fileName;

        ExportOutcome(boolean exported, String fileName) {
            this.exported = exported;
            this.fileName = fileName;
        }
    }

    static final class ImportOutcome {
        final boolean imported;
        final String content;
        final String fileName;

        ImportOutcome(boolean imported, String content, String fileName) {
            this.imported = imported;
            this.content = content;
            this.fileName = fileName;
        }
    }

    @Override
    protected Bundle saveInstanceState() {
        Map<String, String> state = exportPendingTransferState();
        if (state.isEmpty()) {
            return null;
        }
        Bundle bundle = new Bundle();
        for (Map.Entry<String, String> entry : state.entrySet()) {
            bundle.putString(entry.getKey(), entry.getValue());
        }
        return bundle;
    }

    @Override
    protected void restoreState(Bundle state) {
        if (state == null) {
            return;
        }
        Map<String, String> restored = new LinkedHashMap<>();
        String spoolToken = state.getString(STATE_EXPORT_SPOOL_TOKEN);
        if (spoolToken != null) {
            restored.put(STATE_EXPORT_SPOOL_TOKEN, spoolToken);
        }
        String fileName = state.getString(STATE_EXPORT_FILE_NAME);
        if (fileName != null) {
            restored.put(STATE_EXPORT_FILE_NAME, fileName);
        }
        String format = state.getString(STATE_EXPORT_FORMAT);
        if (format != null) {
            restored.put(STATE_EXPORT_FORMAT, format);
        }
        String importPending = state.getString(STATE_IMPORT_JSON_PENDING);
        if (importPending != null) {
            restored.put(STATE_IMPORT_JSON_PENDING, importPending);
        }
        restorePendingTransferState(restored);
    }

    Map<String, String> exportPendingTransferState() {
        Map<String, String> state = new LinkedHashMap<>();
        String token = pendingExportSpoolToken;
        if (token != null && EXPORT_SPOOL_TOKEN_PATTERN.matcher(token).matches()) {
            state.put(STATE_EXPORT_SPOOL_TOKEN, token);
            if (pendingExportFileName != null) {
                state.put(STATE_EXPORT_FILE_NAME, pendingExportFileName);
            }
            if (pendingExportFormat != null) {
                state.put(STATE_EXPORT_FORMAT, pendingExportFormat);
            }
        }
        if (pendingJsonImport) {
            state.put(STATE_IMPORT_JSON_PENDING, "true");
        }
        return state;
    }

    void restorePendingTransferState(Map<String, String> state) {
        if (state == null) {
            return;
        }
        String token = state.get(STATE_EXPORT_SPOOL_TOKEN);
        if (token != null && EXPORT_SPOOL_TOKEN_PATTERN.matcher(token).matches()) {
            pendingExportSpoolToken = token;
            pendingExportFileName = state.get(STATE_EXPORT_FILE_NAME);
            pendingExportFormat = state.get(STATE_EXPORT_FORMAT);
        }
        if ("true".equals(state.get(STATE_IMPORT_JSON_PENDING))) {
            pendingJsonImport = true;
        }
    }

    void setPendingExportState(String spoolToken, String fileName, ExportDocumentFormat format) {
        pendingExportSpoolToken = spoolToken;
        pendingExportFileName = fileName;
        pendingExportFormat = format != null ? format.name() : null;
    }

    void clearPendingExportState() {
        pendingExportSpoolToken = null;
        pendingExportFileName = null;
        pendingExportFormat = null;
    }

    void setPendingJsonImport(boolean pending) {
        pendingJsonImport = pending;
    }

    boolean isPendingJsonImport() {
        return pendingJsonImport;
    }

    String getPendingExportSpoolToken() {
        return pendingExportSpoolToken;
    }

    String getPendingExportFileName() {
        return pendingExportFileName;
    }

    ExportDocumentFormat getPendingExportFormat() {
        return parseExportDocumentFormatName(pendingExportFormat);
    }

    private static ExportDocumentFormat parseExportDocumentFormatName(String name) {
        if (name == null) {
            return null;
        }
        for (ExportDocumentFormat format : ExportDocumentFormat.values()) {
            if (format.name().equals(name)) {
                return format;
            }
        }
        return null;
    }

    @Override
    protected void handleOnDestroy() {
        pluginDestroyed = true;
        cancelAllActiveTransfers(activeTransfers, preCancelledTransferIds);
        ioExecutor.shutdownNow();
        super.handleOnDestroy();
    }

    @PluginMethod
    public void cancelTransfer(PluginCall call) {
        requestCancelTransfer(
            call.getString("transferId"),
            activeTransfers,
            preCancelledTransferIds
        );
        call.resolve();
    }

    @PluginMethod
    public void downloadFile(PluginCall call) {
        String url = call.getString("url");
        if (url == null || url.trim().isEmpty()) {
            rejectTransfer(call, new TransferException(TransferFailure.URL_REQUIRED));
            return;
        }
        String filePath = call.getString("path");
        if (filePath == null || filePath.trim().isEmpty()) {
            rejectTransfer(call, new TransferException(TransferFailure.TARGET_PATH_REQUIRED));
            return;
        }

        Context context = getContext();
        if (context == null) {
            rejectTransfer(call, new TransferException(TransferFailure.CONTEXT_UNAVAILABLE));
            return;
        }

        File filesDir = context.getFilesDir();
        String serverOrigin = call.getString("serverOrigin");
        String transferId = call.getString("transferId");
        Boolean progressFlag = call.getBoolean("progress", false);
        boolean emitProgress = progressFlag != null && progressFlag;
        Boolean disableRedirectsFlag = call.getBoolean("disableRedirects", false);
        boolean disableRedirects = disableRedirectsFlag != null && disableRedirectsFlag;
        Integer connectTimeoutOpt = call.getInt("connectTimeout", DEFAULT_TIMEOUT_MS);
        int connectTimeout =
            connectTimeoutOpt != null && connectTimeoutOpt > 0
                ? connectTimeoutOpt
                : DEFAULT_TIMEOUT_MS;
        Integer readTimeoutOpt = call.getInt("readTimeout", DEFAULT_TIMEOUT_MS);
        int readTimeout =
            readTimeoutOpt != null && readTimeoutOpt > 0 ? readTimeoutOpt : DEFAULT_TIMEOUT_MS;
        long maxDownloadBytes = resolveMaxDownloadBytes(call.getData());
        Map<String, String> requestHeaders = extractHeaders(call.getObject("headers"));

        ProgressListener progressListener = emitProgress
            ? (activeUrl, bytes, contentLength, lengthComputable) -> {
                JSObject event = new JSObject();
                event.put("type", "download");
                event.put("url", activeUrl);
                event.put("bytes", bytes);
                event.put("contentLength", contentLength);
                event.put("lengthComputable", lengthComputable);
                notifyListeners("progress", event);
            }
            : null;

        enqueueDownload(
            ioExecutor,
            activeTransfers,
            preCancelledTransferIds,
            () -> pluginDestroyed,
            () -> hasLiveNetworkTransport(context),
            transferId,
            filesDir,
            url,
            filePath,
            serverOrigin,
            requestHeaders,
            connectTimeout,
            readTimeout,
            disableRedirects,
            maxDownloadBytes,
            ANDROID_POSIX_OPS,
            progressListener,
            new TransferResultSink() {
                @Override
                public void onSuccess(File saved) {
                    JSObject response = new JSObject();
                    response.put("path", saved.getAbsolutePath());
                    call.resolve(response);
                }

                @Override
                public void onError(TransferException error) {
                    rejectTransfer(call, error);
                }
            }
        );
    }

    static long resolveMaxDownloadBytes(JSObject data) {
        if (data == null || !data.has("maxDownloadBytes") || data.isNull("maxDownloadBytes")) {
            return MAX_DOWNLOAD_BYTES;
        }
        return parseMaxDownloadBytes(data.opt("maxDownloadBytes"));
    }

    static long parseMaxDownloadBytes(Object raw) {
        if (!(raw instanceof Number)) {
            return MAX_DOWNLOAD_BYTES;
        }
        if (raw instanceof Double || raw instanceof Float) {
            double value = ((Number) raw).doubleValue();
            if (Double.isNaN(value) || Double.isInfinite(value) || value < 1.0d) {
                return MAX_DOWNLOAD_BYTES;
            }
            if (value >= (double) MAX_CHAPTER_ARCHIVE_BYTES) {
                return MAX_CHAPTER_ARCHIVE_BYTES;
            }
            return (long) Math.floor(value);
        }
        long requested = ((Number) raw).longValue();
        if (requested <= 0L) {
            return MAX_DOWNLOAD_BYTES;
        }
        return Math.min(requested, MAX_CHAPTER_ARCHIVE_BYTES);
    }

    static boolean hasLiveNetworkTransport(Context context) {
        if (context == null) {
            return false;
        }
        try {
            Object service = context.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (!(service instanceof ConnectivityManager)) {
                return false;
            }
            ConnectivityManager connectivityManager = (ConnectivityManager) service;
            Network activeNetwork = connectivityManager.getActiveNetwork();
            if (activeNetwork == null) {
                return false;
            }
            NetworkCapabilities capabilities = connectivityManager.getNetworkCapabilities(
                activeNetwork
            );
            return capabilities != null;
        } catch (RuntimeException error) {
            return false;
        }
    }

    static void requestCancelTransfer(
        String rawTransferId,
        ConcurrentMap<String, ActiveTransfer> transfers,
        Set<String> preCancelledIds
    ) {
        if (rawTransferId == null || rawTransferId.trim().isEmpty()) {
            return;
        }
        String normalizedId = rawTransferId.trim();
        ActiveTransfer active = transfers.remove(normalizedId);
        if (active != null) {
            active.cancel();
            return;
        }
        if (preCancelledIds.size() >= MAX_PRE_CANCELLED_IDS) {
            preCancelledIds.clear();
        }
        preCancelledIds.add(normalizedId);
    }

    static void cancelAllActiveTransfers(
        ConcurrentMap<String, ActiveTransfer> transfers,
        Set<String> preCancelledIds
    ) {
        for (ActiveTransfer transfer : transfers.values()) {
            transfer.cancel();
        }
        transfers.clear();
        preCancelledIds.clear();
    }

    static void enqueueDownload(
        ExecutorService executor,
        ConcurrentMap<String, ActiveTransfer> transfers,
        Set<String> preCancelledIds,
        CancellationCheck pluginDestroyedCheck,
        TransportCheck transportCheck,
        String rawTransferId,
        File filesDir,
        String url,
        String filePath,
        String serverOrigin,
        Map<String, String> requestHeaders,
        int connectTimeout,
        int readTimeout,
        boolean disableRedirects,
        long maxDownloadBytes,
        PosixFileOps posixOps,
        ProgressListener progressListener,
        TransferResultSink sink
    ) {
        String normalizedId =
            rawTransferId != null && !rawTransferId.trim().isEmpty() ? rawTransferId.trim() : null;
        if (isCancelled(pluginDestroyedCheck) || executor.isShutdown()) {
            sink.onError(new TransferException(TransferFailure.TRANSFER_CANCELLED));
            return;
        }
        if (normalizedId != null && preCancelledIds.remove(normalizedId)) {
            sink.onError(new TransferException(TransferFailure.TRANSFER_CANCELLED));
            return;
        }
        if (transportCheck != null && !transportCheck.hasLiveTransport()) {
            sink.onError(new TransferException(TransferFailure.CONNECT_FAILED));
            return;
        }

        String trackingId = normalizedId != null
            ? normalizedId
            : "__anon_" + ANONYMOUS_TRANSFER_SEQUENCE.incrementAndGet();
        final ActiveTransfer[] holder = new ActiveTransfer[1];
        ActiveTransfer activeTransfer = new ActiveTransfer(
            sink,
            () -> {
                if (holder[0] != null) {
                    transfers.remove(trackingId, holder[0]);
                }
            }
        );
        holder[0] = activeTransfer;
        ActiveTransfer previous = transfers.put(trackingId, activeTransfer);
        if (previous != null) {
            previous.cancel();
        }
        if (normalizedId != null && preCancelledIds.remove(normalizedId)) {
            activeTransfer.cancel();
            activeTransfer.rejectOnce(new TransferException(TransferFailure.TRANSFER_CANCELLED));
            return;
        }

        CancellationCheck combinedCancel = () ->
            isCancelled(pluginDestroyedCheck) || activeTransfer.isCancelled();
        ProgressListener guardedProgress = progressListener != null
            ? (activeUrl, bytes, contentLength, lengthComputable) -> {
                if (!combinedCancel.isCancelled()) {
                    progressListener.onProgress(activeUrl, bytes, contentLength, lengthComputable);
                }
            }
            : null;

        try {
            Future<?> future = executor.submit(() -> {
                if (!activeTransfer.tryEnterRunning()) {
                    activeTransfer.rejectOnce(
                        new TransferException(TransferFailure.TRANSFER_CANCELLED)
                    );
                    Thread.interrupted();
                    return;
                }
                try {
                    File saved = downloadToPrivateFile(
                        filesDir,
                        url,
                        filePath,
                        serverOrigin,
                        requestHeaders,
                        connectTimeout,
                        readTimeout,
                        disableRedirects,
                        maxDownloadBytes,
                        posixOps,
                        transportCheck,
                        combinedCancel,
                        activeTransfer::setConnection,
                        guardedProgress
                    );
                    if (combinedCancel.isCancelled()) {
                        deleteQuietly(saved);
                        activeTransfer.rejectOnce(
                            new TransferException(TransferFailure.TRANSFER_CANCELLED)
                        );
                        return;
                    }
                    activeTransfer.resolveOnce(saved);
                } catch (TransferException error) {
                    activeTransfer.rejectOnce(error);
                } catch (RuntimeException error) {
                    if (combinedCancel.isCancelled()) {
                        activeTransfer.rejectOnce(
                            new TransferException(TransferFailure.TRANSFER_CANCELLED)
                        );
                    } else {
                        activeTransfer.rejectOnce(
                            new TransferException(TransferFailure.TRANSFER_FAILED)
                        );
                    }
                } finally {
                    activeTransfer.setConnection(null);
                    Thread.interrupted();
                }
            });
            activeTransfer.attachFuture(future);
        } catch (RejectedExecutionException error) {
            activeTransfer.rejectOnce(new TransferException(TransferFailure.TRANSFER_CANCELLED));
        }
    }

    enum ExportDocumentFormat {
        MARKDOWN("text/markdown", ".md", "notes", new String[] { ".markdown", ".md" }),
        JSON("application/json", ".json", "turnleaf-notes-backup", new String[] { ".json" }),
        TEXT("text/plain", ".txt", "diagnostics", new String[] { ".text", ".txt" });

        final String mimeType;
        final String extension;
        final String defaultStem;
        final String[] recognizedExtensions;

        ExportDocumentFormat(
            String mimeType,
            String extension,
            String defaultStem,
            String[] recognizedExtensions
        ) {
            this.mimeType = mimeType;
            this.extension = extension;
            this.defaultStem = defaultStem;
            this.recognizedExtensions = recognizedExtensions;
        }
    }

    @PluginMethod
    public void exportMarkdown(PluginCall call) {
        startDocumentExport(
            call,
            ExportDocumentFormat.MARKDOWN,
            "Markdown content is required.",
            "Markdown export exceeds maximum size.",
            "handleExportMarkdownResult"
        );
    }

    @PluginMethod
    public void exportDocument(PluginCall call) {
        ExportDocumentFormat format = resolveExportDocumentFormat(
            call.getString("mimeType"),
            call.getString("fileName")
        );
        startDocumentExport(
            call,
            format,
            "Export content is required.",
            "Export content exceeds maximum size.",
            "handleExportDocumentResult"
        );
    }

    @PluginMethod
    public void exportText(PluginCall call) {
        startDocumentExport(
            call,
            ExportDocumentFormat.TEXT,
            "Text content is required.",
            "Text export exceeds maximum size.",
            "handleExportTextResult"
        );
    }

    @PluginMethod
    public void importJsonDocument(PluginCall call) {
        Activity activity = getActivity();
        if (activity == null) {
            call.reject("Activity is unavailable.", "UNAVAILABLE");
            return;
        }

        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("*/*");
        setPendingJsonImport(true);

        try {
            startActivityForResult(call, intent, "handleImportJsonDocumentResult");
        } catch (ActivityNotFoundException error) {
            setPendingJsonImport(false);
            releaseSavedCall(call);
            call.reject("No document picker is available on this device.", "UNAVAILABLE");
        } catch (RuntimeException error) {
            setPendingJsonImport(false);
            releaseSavedCall(call);
            call.reject("Could not launch the document picker.", CODE_GENERIC_ERROR);
        }
    }

    private void startDocumentExport(
        PluginCall call,
        ExportDocumentFormat format,
        String requiredMessage,
        String maxSizeMessage,
        String callbackMethodName
    ) {
        String content = call.getString("content");
        if (content == null) {
            call.reject(requiredMessage, CODE_INVALID_PARAMETERS);
            return;
        }
        byte[] utf8 = content.getBytes(StandardCharsets.UTF_8);
        if (utf8.length > MAX_MARKDOWN_BYTES) {
            call.reject(maxSizeMessage, CODE_INVALID_PARAMETERS);
            return;
        }
        Activity activity = getActivity();
        if (activity == null) {
            call.reject("Activity is unavailable.", "UNAVAILABLE");
            return;
        }
        Context context = getContext();
        if (context == null || context.getCacheDir() == null) {
            call.reject("Application context is unavailable.", CODE_GENERIC_ERROR);
            return;
        }

        File cacheDir = context.getCacheDir();
        String safeFileName = sanitizeExportFileName(call.getString("fileName"), format);
        pruneStaleExportSpools(cacheDir, System.currentTimeMillis(), ANDROID_POSIX_OPS);

        final String spoolToken;
        try {
            spoolToken = stageExportSpool(cacheDir, utf8, ANDROID_POSIX_OPS);
        } catch (TransferException error) {
            call.reject(error.userMessage(), error.code);
            return;
        }

        String previousSpoolToken = pendingExportSpoolToken;
        if (previousSpoolToken != null && !previousSpoolToken.equals(spoolToken)) {
            deleteExportSpoolQuietly(cacheDir, previousSpoolToken);
        }

        JSObject callData = call.getData();
        if (callData != null) {
            callData.remove("content");
        }
        setPendingExportState(spoolToken, safeFileName, format);

        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType(format.mimeType);
        intent.putExtra(Intent.EXTRA_TITLE, safeFileName);

        try {
            startActivityForResult(call, intent, callbackMethodName);
        } catch (ActivityNotFoundException error) {
            clearPendingExportState();
            deleteExportSpoolQuietly(cacheDir, spoolToken);
            releaseSavedCall(call);
            call.reject("No document picker is available on this device.", "UNAVAILABLE");
        } catch (RuntimeException error) {
            clearPendingExportState();
            deleteExportSpoolQuietly(cacheDir, spoolToken);
            releaseSavedCall(call);
            call.reject("Could not launch the document picker.", CODE_GENERIC_ERROR);
        }
    }

    @ActivityCallback
    private void handleExportMarkdownResult(PluginCall call, ActivityResult result) {
        handleDocumentExportResult(call, result, ExportDocumentFormat.MARKDOWN);
    }

    @ActivityCallback
    private void handleExportTextResult(PluginCall call, ActivityResult result) {
        handleDocumentExportResult(call, result, ExportDocumentFormat.TEXT);
    }

    @ActivityCallback
    private void handleExportDocumentResult(PluginCall call, ActivityResult result) {
        ExportDocumentFormat format = getPendingExportFormat();
        if (format == null) {
            format = resolveExportDocumentFormat(
                call != null ? call.getString("mimeType") : null,
                call != null ? call.getString("fileName") : null
            );
        }
        handleDocumentExportResult(call, result, format);
    }

    interface DisplayNameSupplier {
        String get();
    }

    interface CallSettlementSink {
        void resolve(Map<String, Object> payload);
        void reject(String message, String code);
    }

    private static CallSettlementSink sinkFor(PluginCall call) {
        if (call == null) {
            return null;
        }
        return new CallSettlementSink() {
            @Override
            public void resolve(Map<String, Object> payload) {
                JSObject resolved = new JSObject();
                for (Map.Entry<String, Object> entry : payload.entrySet()) {
                    resolved.put(entry.getKey(), entry.getValue());
                }
                call.resolve(resolved);
            }

            @Override
            public void reject(String message, String code) {
                call.reject(message, code);
            }
        };
    }

    private void handleDocumentExportResult(
        PluginCall call,
        ActivityResult result,
        ExportDocumentFormat format
    ) {
        Context context = getContext();
        File cacheDir = context != null ? context.getCacheDir() : null;
        int resultCode = result != null ? result.getResultCode() : Activity.RESULT_CANCELED;
        Intent data = result != null ? result.getData() : null;
        Uri uri = data != null ? data.getData() : null;
        String scheme = uri != null ? uri.getScheme() : null;
        ContentResolver resolver = context != null ? context.getContentResolver() : null;
        String callFileName = call != null ? call.getString("fileName") : null;

        StreamSupplier opener = () -> {
            if (uri == null || resolver == null) {
                return null;
            }
            try {
                return resolver.openOutputStream(uri, "wt");
            } catch (IllegalArgumentException | UnsupportedOperationException fallback) {
                return resolver.openOutputStream(uri);
            }
        };
        DisplayNameSupplier displayNameSupplier = () ->
            uri != null && resolver != null ? queryDisplayName(resolver, uri) : null;

        settleDocumentExportResult(
            sinkFor(call),
            callFileName,
            resultCode,
            scheme,
            cacheDir,
            format,
            ANDROID_POSIX_OPS,
            opener,
            displayNameSupplier,
            ioExecutor
        );
    }

    void settleDocumentExportResult(
        CallSettlementSink sink,
        String callFileName,
        int resultCode,
        String scheme,
        File cacheDir,
        ExportDocumentFormat format,
        PosixFileOps posixOps,
        StreamSupplier opener,
        DisplayNameSupplier displayNameSupplier,
        Executor executor
    ) {
        String spoolToken = pendingExportSpoolToken;
        String pendingFileName = pendingExportFileName;
        ExportDocumentFormat pendingFormat = getPendingExportFormat();
        clearPendingExportState();

        if (sink == null) {
            deleteExportSpoolQuietly(cacheDir, spoolToken);
            return;
        }
        if (resultCode == Activity.RESULT_CANCELED) {
            deleteExportSpoolQuietly(cacheDir, spoolToken);
            Map<String, Object> canceled = new LinkedHashMap<>();
            canceled.put("exported", Boolean.FALSE);
            sink.resolve(canceled);
            return;
        }

        String requestedName = pendingFileName != null ? pendingFileName : callFileName;
        ExportDocumentFormat targetFormat =
            pendingFormat != null
                ? pendingFormat
                : (format != null ? format : ExportDocumentFormat.MARKDOWN);

        if (cacheDir == null) {
            deleteExportSpoolQuietly(null, spoolToken);
            sink.reject("Application context is unavailable.", CODE_GENERIC_ERROR);
            return;
        }

        try {
            executor.execute(() -> {
                try {
                    ExportOutcome outcome = completeSpoolDocumentExport(
                        resultCode,
                        scheme,
                        cacheDir,
                        spoolToken,
                        requestedName,
                        targetFormat,
                        posixOps,
                        opener
                    );
                    Map<String, Object> resolved = new LinkedHashMap<>();
                    resolved.put("exported", Boolean.valueOf(outcome.exported));
                    if (outcome.exported) {
                        String displayName =
                            displayNameSupplier != null ? displayNameSupplier.get() : null;
                        resolved.put(
                            "fileName",
                            displayName != null && !displayName.trim().isEmpty()
                                ? sanitizeExportFileName(displayName, targetFormat)
                                : outcome.fileName
                        );
                    }
                    sink.resolve(resolved);
                } catch (TransferException error) {
                    sink.reject(error.userMessage(), error.code);
                } catch (RuntimeException error) {
                    String fallbackMessage = "Could not export document.";
                    if (targetFormat == ExportDocumentFormat.MARKDOWN) {
                        fallbackMessage = "Could not export Markdown notes.";
                    } else if (targetFormat == ExportDocumentFormat.TEXT) {
                        fallbackMessage = "Could not export text file.";
                    }
                    sink.reject(fallbackMessage, CODE_GENERIC_ERROR);
                }
            });
        } catch (RejectedExecutionException error) {
            deleteExportSpoolQuietly(cacheDir, spoolToken);
            sink.reject("Could not export document.", CODE_GENERIC_ERROR);
        }
    }

    @ActivityCallback
    private void handleImportJsonDocumentResult(PluginCall call, ActivityResult result) {
        int resultCode = result != null ? result.getResultCode() : Activity.RESULT_CANCELED;
        Intent data = result != null ? result.getData() : null;
        Uri uri = data != null ? data.getData() : null;
        String scheme = uri != null ? uri.getScheme() : null;
        Context context = getContext();
        ContentResolver resolver = context != null ? context.getContentResolver() : null;

        InputStreamSupplier opener = () ->
            uri != null && resolver != null ? resolver.openInputStream(uri) : null;
        DisplayNameSupplier displayNameSupplier = () ->
            uri != null && resolver != null ? queryDisplayName(resolver, uri) : null;

        settleImportJsonDocumentResult(
            sinkFor(call),
            resultCode,
            scheme,
            context != null,
            opener,
            displayNameSupplier,
            ioExecutor
        );
    }

    void settleImportJsonDocumentResult(
        CallSettlementSink sink,
        int resultCode,
        String scheme,
        boolean hasContext,
        InputStreamSupplier opener,
        DisplayNameSupplier displayNameSupplier,
        Executor executor
    ) {
        setPendingJsonImport(false);
        if (sink == null) {
            return;
        }
        if (resultCode == Activity.RESULT_CANCELED) {
            Map<String, Object> canceled = new LinkedHashMap<>();
            canceled.put("imported", Boolean.FALSE);
            sink.resolve(canceled);
            return;
        }

        if (!hasContext) {
            sink.reject("Application context is unavailable.", CODE_GENERIC_ERROR);
            return;
        }

        try {
            executor.execute(() -> {
                try {
                    ImportOutcome outcome = completeJsonDocumentImport(
                        resultCode,
                        scheme,
                        opener,
                        MAX_IMPORT_JSON_BYTES
                    );
                    Map<String, Object> resolved = new LinkedHashMap<>();
                    resolved.put("imported", Boolean.valueOf(outcome.imported));
                    if (outcome.imported) {
                        resolved.put("content", outcome.content);
                        String displayName =
                            displayNameSupplier != null ? displayNameSupplier.get() : null;
                        if (displayName != null && !displayName.trim().isEmpty()) {
                            resolved.put("fileName", displayName.trim());
                        }
                    }
                    sink.resolve(resolved);
                } catch (TransferException error) {
                    sink.reject(error.userMessage(), error.code);
                } catch (RuntimeException error) {
                    sink.reject("Could not read selected JSON document.", CODE_GENERIC_ERROR);
                }
            });
        } catch (RejectedExecutionException error) {
            sink.reject("Could not read selected JSON document.", CODE_GENERIC_ERROR);
        }
    }

    private void releaseSavedCall(PluginCall call) {
        Bridge currentBridge = getBridge();
        if (currentBridge != null) {
            currentBridge.releaseCall(call);
        }
    }

    private static Map<String, String> extractHeaders(JSObject headersObject) {
        if (headersObject == null) {
            return Collections.emptyMap();
        }
        Map<String, String> headers = new LinkedHashMap<>();
        Iterator<String> keys = headersObject.keys();
        while (keys.hasNext()) {
            String key = keys.next();
            if (key != null) {
                String value = headersObject.getString(key);
                headers.put(key, value != null ? value : "");
            }
        }
        return headers;
    }

    private static void rejectTransfer(PluginCall call, TransferException error) {
        String message = error.userMessage();
        JSObject data = new JSObject();
        data.put("code", error.code);
        data.put("message", message);
        if (error.httpStatus != null) {
            data.put("httpStatus", error.httpStatus);
        }
        if (error.headers != null) {
            JSObject headersObject = new JSObject();
            for (Map.Entry<String, String> entry : error.headers.entrySet()) {
                if (entry.getKey() != null && entry.getValue() != null) {
                    headersObject.put(entry.getKey(), entry.getValue());
                }
            }
            data.put("headers", headersObject);
        }
        call.reject(message, error.code, data);
    }

    private static String queryDisplayName(ContentResolver resolver, Uri uri) {
        try (
            Cursor cursor = resolver.query(
                uri,
                new String[] { OpenableColumns.DISPLAY_NAME },
                null,
                null,
                null
            )
        ) {
            if (cursor != null && cursor.moveToFirst()) {
                int index = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (index >= 0 && !cursor.isNull(index)) {
                    return cursor.getString(index);
                }
            }
        } catch (RuntimeException ignored) {
            // Fall back to the requested filename when the provider omits OpenableColumns.
        }
        return null;
    }

    static ExportDocumentFormat resolveExportDocumentFormat(String mimeType, String rawFileName) {
        if (mimeType != null) {
            String normalizedMime = mimeType.trim().toLowerCase(Locale.ROOT);
            if ("application/json".equals(normalizedMime) || normalizedMime.endsWith("+json")) {
                return ExportDocumentFormat.JSON;
            }
            if ("text/plain".equals(normalizedMime)) {
                return ExportDocumentFormat.TEXT;
            }
            if ("text/markdown".equals(normalizedMime) || "text/x-markdown".equals(normalizedMime)) {
                return ExportDocumentFormat.MARKDOWN;
            }
        }
        if (rawFileName != null) {
            String lowerName = rawFileName.trim().toLowerCase(Locale.ROOT);
            if (lowerName.endsWith(".json")) {
                return ExportDocumentFormat.JSON;
            }
            if (lowerName.endsWith(".txt") || lowerName.endsWith(".text")) {
                return ExportDocumentFormat.TEXT;
            }
        }
        return ExportDocumentFormat.MARKDOWN;
    }

    static String sanitizeMarkdownFileName(String rawFileName) {
        return sanitizeExportFileName(rawFileName, ExportDocumentFormat.MARKDOWN);
    }

    static String sanitizeTextFileName(String rawFileName) {
        return sanitizeExportFileName(rawFileName, ExportDocumentFormat.TEXT);
    }

    static String sanitizeExportFileName(String rawFileName, ExportDocumentFormat format) {
        ExportDocumentFormat targetFormat =
            format != null ? format : ExportDocumentFormat.MARKDOWN;
        String cleaned = rawFileName == null ? "" : rawFileName.trim();
        StringBuilder builder = new StringBuilder(cleaned.length());
        for (int index = 0; index < cleaned.length(); index += 1) {
            char ch = cleaned.charAt(index);
            if (ch == '/' || ch == '\\' || ch < 0x20 || ch == 0x7f) {
                builder.append('-');
            } else {
                builder.append(ch);
            }
        }
        String candidate = builder.toString().trim();
        while (candidate.startsWith(".")) {
            candidate = candidate.substring(1).trim();
        }
        while (candidate.endsWith(".")) {
            candidate = candidate.substring(0, candidate.length() - 1).trim();
        }
        String lower = candidate.toLowerCase(Locale.ROOT);
        for (String ext : targetFormat.recognizedExtensions) {
            if (lower.endsWith(ext)) {
                candidate = candidate.substring(0, candidate.length() - ext.length());
                break;
            }
        }
        candidate = trimFileNameDotsAndSpaces(candidate);
        candidate = truncateCodePointsSafe(
            candidate,
            MAX_MARKDOWN_FILENAME_CODE_POINTS - targetFormat.extension.length()
        );
        candidate = trimFileNameDotsAndSpaces(candidate);
        if (candidate.isEmpty()) candidate = targetFormat.defaultStem;
        return candidate + targetFormat.extension;
    }

    private static String trimFileNameDotsAndSpaces(String value) {
        int start = 0;
        int end = value.length();
        while (start < end && (value.charAt(start) == '.' || Character.isWhitespace(value.charAt(start)))) {
            start += 1;
        }
        while (end > start && (value.charAt(end - 1) == '.' || Character.isWhitespace(value.charAt(end - 1)))) {
            end -= 1;
        }
        return value.substring(start, end);
    }

    private static String truncateCodePointsSafe(String value, int maxCodePoints) {
        if (value.codePointCount(0, value.length()) <= maxCodePoints) return value;
        return value.substring(0, value.offsetByCodePoints(0, maxCodePoints));
    }

    static ExportOutcome completeMarkdownExport(
        int resultCode,
        String uriScheme,
        String requestedFileName,
        String content,
        StreamSupplier outputOpener
    ) throws TransferException {
        return completeDocumentExport(
            resultCode,
            uriScheme,
            requestedFileName,
            ExportDocumentFormat.MARKDOWN,
            content,
            outputOpener
        );
    }

    static ExportOutcome completeTextExport(
        int resultCode,
        String uriScheme,
        String requestedFileName,
        String content,
        StreamSupplier outputOpener
    ) throws TransferException {
        return completeDocumentExport(
            resultCode,
            uriScheme,
            requestedFileName,
            ExportDocumentFormat.TEXT,
            content,
            outputOpener
        );
    }

    static ExportOutcome completeDocumentExport(
        int resultCode,
        String uriScheme,
        String requestedFileName,
        ExportDocumentFormat format,
        String content,
        StreamSupplier outputOpener
    ) throws TransferException {
        ExportDocumentFormat targetFormat =
            format != null ? format : ExportDocumentFormat.MARKDOWN;
        TransferFailure requiredFailure = TransferFailure.MARKDOWN_REQUIRED;
        TransferFailure tooLargeFailure = TransferFailure.MARKDOWN_TOO_LARGE;
        TransferFailure writeFailure = TransferFailure.WRITE_DOCUMENT_FAILED;
        if (targetFormat == ExportDocumentFormat.JSON) {
            requiredFailure = TransferFailure.JSON_REQUIRED;
            tooLargeFailure = TransferFailure.JSON_TOO_LARGE;
            writeFailure = TransferFailure.WRITE_JSON_DOCUMENT_FAILED;
        } else if (targetFormat == ExportDocumentFormat.TEXT) {
            requiredFailure = TransferFailure.TEXT_REQUIRED;
            tooLargeFailure = TransferFailure.TEXT_TOO_LARGE;
            writeFailure = TransferFailure.WRITE_TEXT_DOCUMENT_FAILED;
        }
        if (resultCode == Activity.RESULT_CANCELED) {
            return new ExportOutcome(false, null);
        }
        if (resultCode != Activity.RESULT_OK) {
            throw new TransferException(TransferFailure.PICKER_FAILED);
        }
        if (uriScheme == null || !"content".equalsIgnoreCase(uriScheme)) {
            throw new TransferException(TransferFailure.NON_CONTENT_URI);
        }
        if (content == null) {
            throw new TransferException(requiredFailure);
        }
        byte[] utf8 = content.getBytes(StandardCharsets.UTF_8);
        if (utf8.length > MAX_MARKDOWN_BYTES) {
            throw new TransferException(tooLargeFailure);
        }
        if (outputOpener == null) {
            throw new TransferException(TransferFailure.OPEN_DOCUMENT_FAILED);
        }
        try (OutputStream stream = outputOpener.open()) {
            if (stream == null) {
                throw new TransferException(TransferFailure.OPEN_DOCUMENT_FAILED);
            }
            for (int offset = 0; offset < utf8.length; offset += MARKDOWN_WRITE_CHUNK_BYTES) {
                int length = Math.min(MARKDOWN_WRITE_CHUNK_BYTES, utf8.length - offset);
                stream.write(utf8, offset, length);
            }
            stream.flush();
        } catch (IOException error) {
            if (isStorageFullError(error)) {
                throw new TransferException(TransferFailure.STORAGE_FULL);
            }
            throw new TransferException(writeFailure);
        }
        return new ExportOutcome(true, sanitizeExportFileName(requestedFileName, targetFormat));
    }

    static void pruneStaleExportSpools(File cacheDir, long nowMs, PosixFileOps posixOps) {
        if (cacheDir == null) {
            return;
        }
        File spoolDir = new File(cacheDir, EXPORT_SPOOL_DIR_NAME);
        if (!spoolDir.exists()) {
            return;
        }
        try {
            assertNotSymbolicLink(cacheDir, posixOps);
            assertNotSymbolicLink(spoolDir, posixOps);
        } catch (TransferException error) {
            return;
        }
        File[] entries = spoolDir.listFiles();
        if (entries == null) {
            return;
        }
        for (File entry : entries) {
            if (entry == null) {
                continue;
            }
            boolean isSymlink = false;
            try {
                isSymlink = posixOps != null && posixOps.isSymbolicLink(entry.getAbsolutePath());
            } catch (TransferException ignored) {
                continue;
            }
            if (isSymlink || nowMs - entry.lastModified() >= EXPORT_SPOOL_MAX_AGE_MS) {
                deleteQuietly(entry);
            }
        }
    }

    static String stageExportSpool(File cacheDir, byte[] utf8, PosixFileOps posixOps)
        throws TransferException {
        if (cacheDir == null) {
            throw new TransferException(TransferFailure.CONTEXT_UNAVAILABLE);
        }
        if (utf8 == null) {
            throw new TransferException(TransferFailure.SPOOL_EXPORT_FAILED);
        }
        if (utf8.length > MAX_MARKDOWN_BYTES) {
            throw new TransferException(TransferFailure.MARKDOWN_TOO_LARGE);
        }
        assertNotSymbolicLink(cacheDir, posixOps);
        File spoolDir = new File(cacheDir, EXPORT_SPOOL_DIR_NAME);
        assertNotSymbolicLink(spoolDir, posixOps);
        if (!spoolDir.exists() && !spoolDir.mkdirs() && !spoolDir.isDirectory()) {
            throw new TransferException(TransferFailure.CREATE_DIR_FAILED);
        }
        assertNotSymbolicLink(spoolDir, posixOps);

        String token = UUID.randomUUID().toString().toLowerCase(Locale.ROOT);
        File spoolFile = new File(spoolDir, token + ".spool");
        assertNotSymbolicLink(spoolFile, posixOps);

        if (posixOps != null) {
            FileDescriptor fd = posixOps.openWriteNoFollow(
                spoolFile.getAbsolutePath(),
                PRIVATE_FILE_MODE
            );
            boolean succeeded = false;
            try {
                Throwable primaryError = null;
                try {
                    if (!posixOps.isRegularFile(fd)) {
                        throw new TransferException(TransferFailure.OPEN_TARGET_FAILED);
                    }
                    for (int offset = 0; offset < utf8.length; offset += MARKDOWN_WRITE_CHUNK_BYTES) {
                        int length = Math.min(MARKDOWN_WRITE_CHUNK_BYTES, utf8.length - offset);
                        byte[] chunk =
                            offset == 0 && length == utf8.length
                                ? utf8
                                : Arrays.copyOfRange(utf8, offset, offset + length);
                        writeAllPosix(posixOps, fd, chunk, length, null);
                    }
                } catch (Throwable error) {
                    primaryError = error;
                    throw error;
                } finally {
                    try {
                        posixOps.close(fd);
                    } catch (IOException closeError) {
                        if (primaryError == null) {
                            throw closeError;
                        }
                    }
                }
                succeeded = true;
            } catch (IOException error) {
                if (isStorageFullError(error)) {
                    throw new TransferException(TransferFailure.STORAGE_FULL);
                }
                throw new TransferException(TransferFailure.SPOOL_EXPORT_FAILED);
            } finally {
                if (!succeeded) {
                    deleteQuietly(spoolFile);
                }
            }
        } else {
            boolean succeeded = false;
            try (FileOutputStream output = new FileOutputStream(spoolFile)) {
                for (int offset = 0; offset < utf8.length; offset += MARKDOWN_WRITE_CHUNK_BYTES) {
                    int length = Math.min(MARKDOWN_WRITE_CHUNK_BYTES, utf8.length - offset);
                    output.write(utf8, offset, length);
                }
                output.flush();
                succeeded = true;
            } catch (IOException error) {
                if (isStorageFullError(error)) {
                    throw new TransferException(TransferFailure.STORAGE_FULL);
                }
                throw new TransferException(TransferFailure.SPOOL_EXPORT_FAILED);
            } finally {
                if (!succeeded) {
                    deleteQuietly(spoolFile);
                }
            }
        }
        return token;
    }

    static File resolveExportSpoolFile(File cacheDir, String spoolToken, PosixFileOps posixOps)
        throws TransferException {
        if (
            cacheDir == null ||
            spoolToken == null ||
            !EXPORT_SPOOL_TOKEN_PATTERN.matcher(spoolToken).matches()
        ) {
            throw new TransferException(TransferFailure.SPOOL_EXPORT_FAILED);
        }
        assertNotSymbolicLink(cacheDir, posixOps);
        File spoolDir = new File(cacheDir, EXPORT_SPOOL_DIR_NAME);
        assertNotSymbolicLink(spoolDir, posixOps);
        File spoolFile = new File(spoolDir, spoolToken + ".spool");
        assertNotSymbolicLink(spoolFile, posixOps);
        if (!spoolFile.isFile()) {
            throw new TransferException(TransferFailure.SPOOL_EXPORT_FAILED);
        }
        return spoolFile;
    }

    static void deleteExportSpoolQuietly(File cacheDir, String spoolToken) {
        if (
            cacheDir == null ||
            spoolToken == null ||
            !EXPORT_SPOOL_TOKEN_PATTERN.matcher(spoolToken).matches()
        ) {
            return;
        }
        File spoolDir = new File(cacheDir, EXPORT_SPOOL_DIR_NAME);
        deleteQuietly(new File(spoolDir, spoolToken + ".spool"));
    }

    static ExportOutcome completeSpoolDocumentExport(
        int resultCode,
        String uriScheme,
        File cacheDir,
        String spoolToken,
        String requestedFileName,
        ExportDocumentFormat format,
        PosixFileOps posixOps,
        StreamSupplier outputOpener
    ) throws TransferException {
        ExportDocumentFormat targetFormat =
            format != null ? format : ExportDocumentFormat.MARKDOWN;
        TransferFailure tooLargeFailure = TransferFailure.MARKDOWN_TOO_LARGE;
        TransferFailure writeFailure = TransferFailure.WRITE_DOCUMENT_FAILED;
        if (targetFormat == ExportDocumentFormat.JSON) {
            tooLargeFailure = TransferFailure.JSON_TOO_LARGE;
            writeFailure = TransferFailure.WRITE_JSON_DOCUMENT_FAILED;
        } else if (targetFormat == ExportDocumentFormat.TEXT) {
            tooLargeFailure = TransferFailure.TEXT_TOO_LARGE;
            writeFailure = TransferFailure.WRITE_TEXT_DOCUMENT_FAILED;
        }
        try {
            if (resultCode == Activity.RESULT_CANCELED) {
                return new ExportOutcome(false, null);
            }
            if (resultCode != Activity.RESULT_OK) {
                throw new TransferException(TransferFailure.PICKER_FAILED);
            }
            if (uriScheme == null || !"content".equalsIgnoreCase(uriScheme)) {
                throw new TransferException(TransferFailure.NON_CONTENT_URI);
            }
            File spoolFile = resolveExportSpoolFile(cacheDir, spoolToken, posixOps);
            if (spoolFile.length() > MAX_MARKDOWN_BYTES) {
                throw new TransferException(tooLargeFailure);
            }
            if (outputOpener == null) {
                throw new TransferException(TransferFailure.OPEN_DOCUMENT_FAILED);
            }
            try (
                InputStream input = new FileInputStream(spoolFile);
                OutputStream output = outputOpener.open()
            ) {
                if (output == null) {
                    throw new TransferException(TransferFailure.OPEN_DOCUMENT_FAILED);
                }
                byte[] buffer = new byte[MARKDOWN_WRITE_CHUNK_BYTES];
                long totalBytes = 0L;
                int read;
                while ((read = input.read(buffer)) != -1) {
                    totalBytes += read;
                    if (totalBytes > MAX_MARKDOWN_BYTES) {
                        throw new TransferException(tooLargeFailure);
                    }
                    output.write(buffer, 0, read);
                }
                output.flush();
            } catch (IOException error) {
                if (isStorageFullError(error)) {
                    throw new TransferException(TransferFailure.STORAGE_FULL);
                }
                throw new TransferException(writeFailure);
            }
            return new ExportOutcome(true, sanitizeExportFileName(requestedFileName, targetFormat));
        } finally {
            deleteExportSpoolQuietly(cacheDir, spoolToken);
        }
    }

    static ImportOutcome completeJsonDocumentImport(
        int resultCode,
        String uriScheme,
        InputStreamSupplier inputOpener,
        int maxBytes
    ) throws TransferException {
        if (resultCode == Activity.RESULT_CANCELED) {
            return new ImportOutcome(false, null, null);
        }
        if (resultCode != Activity.RESULT_OK) {
            throw new TransferException(TransferFailure.PICKER_FAILED);
        }
        if (uriScheme == null || !"content".equalsIgnoreCase(uriScheme)) {
            throw new TransferException(TransferFailure.NON_CONTENT_URI);
        }
        if (inputOpener == null) {
            throw new TransferException(TransferFailure.OPEN_DOCUMENT_FAILED);
        }
        int effectiveLimit = maxBytes > 0 ? maxBytes : MAX_IMPORT_JSON_BYTES;
        try (InputStream input = inputOpener.open()) {
            if (input == null) {
                throw new TransferException(TransferFailure.OPEN_DOCUMENT_FAILED);
            }
            ByteArrayOutputStream output = new ByteArrayOutputStream();
            byte[] buffer = new byte[MARKDOWN_WRITE_CHUNK_BYTES];
            int totalBytes = 0;
            int read;
            while ((read = input.read(buffer)) != -1) {
                totalBytes += read;
                if (totalBytes > effectiveLimit) {
                    throw new TransferException(TransferFailure.JSON_IMPORT_TOO_LARGE);
                }
                output.write(buffer, 0, read);
            }
            String content = new String(output.toByteArray(), StandardCharsets.UTF_8);
            return new ImportOutcome(true, content, null);
        } catch (IOException error) {
            throw new TransferException(TransferFailure.READ_JSON_DOCUMENT_FAILED);
        }
    }

    static Map<String, String> validateHeaders(Map<String, String> rawHeaders)
        throws TransferException {
        if (rawHeaders == null || rawHeaders.isEmpty()) {
            return Collections.emptyMap();
        }
        Map<String, String> validated = new LinkedHashMap<>();
        for (Map.Entry<String, String> entry : rawHeaders.entrySet()) {
            String key = entry.getKey();
            String value = entry.getValue();
            if (key == null || key.trim().isEmpty() || value == null) {
                throw new TransferException(TransferFailure.INVALID_REQUEST_HEADER);
            }
            if (containsHeaderControlChars(key) || containsHeaderControlChars(value)) {
                throw new TransferException(TransferFailure.INVALID_HEADER_CHARS);
            }
            String normalizedKey = key.trim().toLowerCase(Locale.ROOT);
            if (!ALLOWED_REQUEST_HEADERS.contains(normalizedKey)) {
                throw new TransferException(TransferFailure.DISALLOWED_REQUEST_HEADER);
            }
            validated.put(key.trim(), value);
        }
        return validated;
    }

    private static boolean containsHeaderControlChars(String value) {
        for (int index = 0; index < value.length(); index += 1) {
            char ch = value.charAt(index);
            if (ch == '\r' || ch == '\n' || ch == '\0') {
                return true;
            }
        }
        return false;
    }

    static File resolvePrivateTargetFile(File filesDir, String rawPath) throws TransferException {
        return resolvePrivateTargetFile(filesDir, rawPath, null);
    }

    static File resolvePrivateTargetFile(
        File filesDir,
        String rawPath,
        PosixFileOps posixOps
    ) throws TransferException {
        if (filesDir == null || rawPath == null || rawPath.trim().isEmpty()) {
            throw new TransferException(TransferFailure.TARGET_PATH_REQUIRED);
        }
        if (rawPath.indexOf('\0') >= 0 || rawPath.indexOf('\\') >= 0) {
            throw new TransferException(TransferFailure.INVALID_TARGET_PATH);
        }

        final File canonicalFilesDir;
        try {
            canonicalFilesDir = filesDir.getCanonicalFile();
        } catch (IOException error) {
            throw new TransferException(TransferFailure.RESOLVE_PRIVATE_STORAGE_FAILED);
        }
        File absoluteFilesDir = filesDir.getAbsoluteFile();

        String pathText;
        String trimmed = rawPath.trim();
        if (trimmed.regionMatches(true, 0, "file:", 0, 5)) {
            URI fileUri;
            try {
                fileUri = new URI(trimmed);
            } catch (URISyntaxException error) {
                throw new TransferException(TransferFailure.INVALID_FILE_URI);
            }
            if (
                !"file".equalsIgnoreCase(fileUri.getScheme()) ||
                (fileUri.getAuthority() != null && !fileUri.getAuthority().isEmpty()) ||
                fileUri.getRawQuery() != null ||
                fileUri.getRawFragment() != null ||
                fileUri.getPath() == null ||
                fileUri.getPath().isEmpty()
            ) {
                throw new TransferException(TransferFailure.INVALID_FILE_URI);
            }
            pathText = fileUri.getPath();
            if (pathText.indexOf('\0') >= 0 || pathText.indexOf('\\') >= 0) {
                throw new TransferException(TransferFailure.INVALID_FILE_URI_PATH);
            }
        } else if (trimmed.contains("://") || trimmed.regionMatches(true, 0, "content:", 0, 8)) {
            throw new TransferException(TransferFailure.TARGET_MUST_BE_PRIVATE);
        } else {
            pathText = trimmed;
        }

        String relativeSubpath;
        File rawCandidate = new File(pathText);
        if (rawCandidate.isAbsolute()) {
            String canonicalPrefix = withTrailingSeparator(canonicalFilesDir.getPath());
            String absolutePrefix = withTrailingSeparator(absoluteFilesDir.getPath());
            if (pathText.startsWith(canonicalPrefix)) {
                relativeSubpath = pathText.substring(canonicalPrefix.length());
            } else if (pathText.startsWith(absolutePrefix)) {
                relativeSubpath = pathText.substring(absolutePrefix.length());
            } else {
                throw new TransferException(TransferFailure.TARGET_ESCAPES_PRIVATE_STORAGE);
            }
        } else {
            relativeSubpath = pathText;
        }

        if (relativeSubpath.isEmpty()) {
            throw new TransferException(TransferFailure.TARGET_MUST_REFERENCE_FILE);
        }

        String[] segments = relativeSubpath.split("/", -1);
        File current = canonicalFilesDir;
        for (String segment : segments) {
            if (segment.isEmpty() || ".".equals(segment) || "..".equals(segment)) {
                throw new TransferException(TransferFailure.TARGET_UNSAFE_SEGMENTS);
            }
            current = new File(current, segment);
            assertNotSymbolicLink(current, posixOps);
        }

        final String canonicalBasePrefix = withTrailingSeparator(canonicalFilesDir.getPath());
        final String canonicalTargetPath;
        try {
            canonicalTargetPath = current.getCanonicalPath();
        } catch (IOException error) {
            throw new TransferException(TransferFailure.RESOLVE_TARGET_FAILED);
        }
        if (!canonicalTargetPath.startsWith(canonicalBasePrefix)) {
            throw new TransferException(TransferFailure.TARGET_ESCAPES_PRIVATE_STORAGE);
        }
        File resolved = new File(canonicalTargetPath);
        if (resolved.exists() && resolved.isDirectory()) {
            throw new TransferException(TransferFailure.TARGET_IS_DIRECTORY);
        }
        return resolved;
    }

    private static String withTrailingSeparator(String path) {
        return path.endsWith(File.separator) ? path : path + File.separator;
    }

    private static void assertNotSymbolicLink(File file, PosixFileOps posixOps)
        throws TransferException {
        if (posixOps != null) {
            if (posixOps.isSymbolicLink(file.getPath())) {
                throw new TransferException(TransferFailure.SYMLINK_FORBIDDEN);
            }
            return;
        }
        try {
            if (!file.getCanonicalFile().equals(file.getAbsoluteFile())) {
                throw new TransferException(TransferFailure.SYMLINK_FORBIDDEN);
            }
        } catch (IOException error) {
            throw new TransferException(TransferFailure.PATH_CANONICALIZE_FAILED);
        }
    }

    static final class ValidatedHttpUrl {
        final URL url;
        final String urlString;
        final String scheme;
        final String host;
        final int port;
        final String rawPath;
        final String rawQuery;
        final String originKey;
        final String visitedKey;

        private ValidatedHttpUrl(
            URL url,
            String urlString,
            String scheme,
            String host,
            int port,
            String rawPath,
            String rawQuery,
            String originKey,
            String visitedKey
        ) {
            this.url = url;
            this.urlString = urlString;
            this.scheme = scheme;
            this.host = host;
            this.port = port;
            this.rawPath = rawPath;
            this.rawQuery = rawQuery;
            this.originKey = originKey;
            this.visitedKey = visitedKey;
        }

        static ValidatedHttpUrl parse(
            String rawUrl,
            TransferFailure failure,
            Integer status
        ) throws TransferException {
            if (rawUrl == null || rawUrl.isEmpty() || hasDisallowedUrlCharacters(rawUrl)) {
                throw new TransferException(failure, status, null);
            }
            int schemePrefixLength = httpSchemePrefixLength(rawUrl);
            if (schemePrefixLength < 0) {
                throw new TransferException(failure, status, null);
            }
            URL parsed;
            try {
                parsed = new URL(rawUrl);
            } catch (MalformedURLException | IllegalArgumentException error) {
                throw new TransferException(failure, status, null);
            }
            return fromUrl(parsed, rawUrl, schemePrefixLength, failure, status);
        }

        static ValidatedHttpUrl fromResolvedUrl(
            URL resolvedUrl,
            TransferFailure failure,
            Integer status
        ) throws TransferException {
            String serialized = resolvedUrl.toExternalForm();
            if (
                serialized == null ||
                serialized.isEmpty() ||
                hasDisallowedUrlCharacters(serialized)
            ) {
                throw new TransferException(failure, status, null);
            }
            int schemePrefixLength = httpSchemePrefixLength(serialized);
            if (schemePrefixLength < 0) {
                throw new TransferException(failure, status, null);
            }
            return fromUrl(resolvedUrl, serialized, schemePrefixLength, failure, status);
        }

        private static ValidatedHttpUrl fromUrl(
            URL url,
            String urlString,
            int schemePrefixLength,
            TransferFailure failure,
            Integer status
        ) throws TransferException {
            String protocol = url.getProtocol();
            String scheme = protocol != null ? protocol.toLowerCase(Locale.ROOT) : "";
            if (!"http".equals(scheme) && !"https".equals(scheme)) {
                throw new TransferException(failure, status, null);
            }
            if (url.getRef() != null || url.getUserInfo() != null) {
                throw new TransferException(failure, status, null);
            }

            String authority = url.getAuthority();
            String rawAuthority = extractRawAuthority(urlString, schemePrefixLength);
            if (
                authority == null ||
                authority.isEmpty() ||
                authority.indexOf('@') >= 0 ||
                !authority.equals(rawAuthority)
            ) {
                throw new TransferException(failure, status, null);
            }

            String rawHost = url.getHost();
            if (rawHost == null || rawHost.isEmpty() || !isValidHost(rawHost)) {
                throw new TransferException(failure, status, null);
            }

            int port = url.getPort();
            if (port == -1) {
                if (!authority.equals(rawHost)) {
                    throw new TransferException(failure, status, null);
                }
            } else {
                if (port < 1 || port > 65535 || !authority.equals(rawHost + ":" + port)) {
                    throw new TransferException(failure, status, null);
                }
            }

            String lowerHost = rawHost.toLowerCase(Locale.ROOT);
            int effectivePort = port != -1 ? port : ("https".equals(scheme) ? 443 : 80);
            String originKey = scheme + "://" + lowerHost + ":" + effectivePort;

            String rawPath = url.getPath() != null ? url.getPath() : "";
            String rawQuery = url.getQuery();
            boolean defaultPort =
                port == -1 ||
                ("http".equals(scheme) && port == 80) ||
                ("https".equals(scheme) && port == 443);
            String normalizedPath = rawPath.isEmpty() ? "/" : rawPath;
            StringBuilder visited = new StringBuilder();
            visited.append(scheme).append("://").append(lowerHost);
            if (!defaultPort) {
                visited.append(':').append(port);
            }
            visited.append(normalizedPath);
            if (rawQuery != null) {
                visited.append('?').append(rawQuery);
            }

            return new ValidatedHttpUrl(
                url,
                urlString,
                scheme,
                lowerHost,
                port,
                rawPath,
                rawQuery,
                originKey,
                visited.toString()
            );
        }
    }

    private static int httpSchemePrefixLength(String value) {
        if (value.regionMatches(true, 0, "https://", 0, 8)) {
            return 8;
        }
        if (value.regionMatches(true, 0, "http://", 0, 7)) {
            return 7;
        }
        return -1;
    }

    private static String extractRawAuthority(String value, int schemePrefixLength) {
        int end = value.length();
        for (int index = schemePrefixLength; index < value.length(); index += 1) {
            char ch = value.charAt(index);
            if (ch == '/' || ch == '?') {
                end = index;
                break;
            }
        }
        return value.substring(schemePrefixLength, end);
    }

    private static boolean hasDisallowedUrlCharacters(String value) {
        int queryIndex = value.indexOf('?');
        int beforeQueryEnd = queryIndex >= 0 ? queryIndex : value.length();
        for (int index = 0; index < value.length(); index += 1) {
            char ch = value.charAt(index);
            if (
                ch <= 0x20 ||
                ch == 0x7F ||
                Character.isWhitespace(ch) ||
                Character.isSpaceChar(ch)
            ) {
                return true;
            }
            if (ch == '#') {
                return true;
            }
            if (ch == '\\' && index < beforeQueryEnd) {
                return true;
            }
        }
        return false;
    }

    private static String extractSchemeBeforeDelimiter(String location) {
        for (int index = 0; index < location.length(); index += 1) {
            char ch = location.charAt(index);
            if (ch == ':') {
                return index > 0 ? location.substring(0, index) : null;
            }
            if (index == 0) {
                if (!isAsciiLetter(ch)) {
                    return null;
                }
            } else if (
                !isAsciiLetter(ch) &&
                !isAsciiDigit(ch) &&
                ch != '+' &&
                ch != '-' &&
                ch != '.'
            ) {
                return null;
            }
        }
        return null;
    }

    private static boolean isValidHost(String host) {
        if (host.indexOf('[') >= 0 || host.indexOf(']') >= 0) {
            return isValidBracketedIpv6(host);
        }
        String[] labels = host.split("\\.", -1);
        for (String label : labels) {
            if (label.isEmpty()) {
                return false;
            }
        }
        String lastLabel = labels[labels.length - 1];
        if (endsInWhatwgNumber(lastLabel)) {
            return isCanonicalIpv4(labels);
        }
        for (String label : labels) {
            for (int index = 0; index < label.length(); index += 1) {
                char ch = label.charAt(index);
                if (!isAsciiLetter(ch) && !isAsciiDigit(ch) && ch != '-' && ch != '_') {
                    return false;
                }
            }
        }
        return true;
    }

    private static boolean endsInWhatwgNumber(String label) {
        if (label.length() >= 2 && label.charAt(0) == '0' && (label.charAt(1) == 'x' || label.charAt(1) == 'X')) {
            for (int index = 2; index < label.length(); index += 1) {
                if (!isAsciiHexDigit(label.charAt(index))) {
                    return false;
                }
            }
            return true;
        }
        for (int index = 0; index < label.length(); index += 1) {
            if (!isAsciiDigit(label.charAt(index))) {
                return false;
            }
        }
        return true;
    }

    private static boolean isCanonicalIpv4(String[] labels) {
        if (labels.length != 4) {
            return false;
        }
        for (String label : labels) {
            if (label.isEmpty() || label.length() > 3) {
                return false;
            }
            if (label.length() > 1 && label.charAt(0) == '0') {
                return false;
            }
            int value = 0;
            for (int index = 0; index < label.length(); index += 1) {
                char ch = label.charAt(index);
                if (!isAsciiDigit(ch)) {
                    return false;
                }
                value = value * 10 + (ch - '0');
            }
            if (value > 255) {
                return false;
            }
        }
        return true;
    }

    private static boolean isValidBracketedIpv6(String bracketedHost) {
        if (
            bracketedHost.length() < 4 ||
            bracketedHost.charAt(0) != '[' ||
            bracketedHost.charAt(bracketedHost.length() - 1) != ']'
        ) {
            return false;
        }
        String inner = bracketedHost.substring(1, bracketedHost.length() - 1);
        if (inner.indexOf('%') >= 0 || inner.indexOf('[') >= 0 || inner.indexOf(']') >= 0) {
            return false;
        }
        if ("::".equals(inner)) {
            return true;
        }
        if (
            (inner.startsWith(":") && !inner.startsWith("::")) ||
            (inner.endsWith(":") && !inner.endsWith("::"))
        ) {
            return false;
        }

        int doubleColon = inner.indexOf("::");
        if (doubleColon >= 0 && inner.indexOf("::", doubleColon + 2) >= 0) {
            return false;
        }

        String[] leftGroups = doubleColon == 0
            ? new String[0]
            : (doubleColon > 0
                ? inner.substring(0, doubleColon).split(":", -1)
                : inner.split(":", -1));
        String[] rightGroups = (doubleColon < 0 || doubleColon + 2 == inner.length())
            ? new String[0]
            : inner.substring(doubleColon + 2).split(":", -1);

        int groupCount = 0;
        for (int index = 0; index < leftGroups.length; index += 1) {
            String group = leftGroups[index];
            boolean canBeIpv4 = doubleColon < 0 && index == leftGroups.length - 1;
            if (canBeIpv4 && group.indexOf('.') >= 0) {
                if (!isCanonicalIpv4(group.split("\\.", -1))) {
                    return false;
                }
                groupCount += 2;
            } else {
                if (!isValidIpv6HexGroup(group)) {
                    return false;
                }
                groupCount += 1;
            }
        }
        for (int index = 0; index < rightGroups.length; index += 1) {
            String group = rightGroups[index];
            boolean canBeIpv4 = index == rightGroups.length - 1;
            if (canBeIpv4 && group.indexOf('.') >= 0) {
                if (!isCanonicalIpv4(group.split("\\.", -1))) {
                    return false;
                }
                groupCount += 2;
            } else {
                if (!isValidIpv6HexGroup(group)) {
                    return false;
                }
                groupCount += 1;
            }
        }

        return doubleColon >= 0 ? groupCount <= 7 : groupCount == 8;
    }

    private static boolean isValidIpv6HexGroup(String group) {
        if (group.isEmpty() || group.length() > 4) {
            return false;
        }
        for (int index = 0; index < group.length(); index += 1) {
            if (!isAsciiHexDigit(group.charAt(index))) {
                return false;
            }
        }
        return true;
    }

    private static boolean isAsciiLetter(char ch) {
        return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');
    }

    private static boolean isAsciiDigit(char ch) {
        return ch >= '0' && ch <= '9';
    }

    private static boolean isAsciiHexDigit(char ch) {
        return isAsciiDigit(ch) || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F');
    }

    static ValidatedHttpUrl validateTransferUri(String rawUrl, String expectedServerOrigin)
        throws TransferException {
        if (rawUrl == null || rawUrl.trim().isEmpty()) {
            throw new TransferException(TransferFailure.URL_REQUIRED);
        }
        ValidatedHttpUrl validated = ValidatedHttpUrl.parse(
            rawUrl,
            TransferFailure.INVALID_DOWNLOAD_URL,
            null
        );
        String expectedOriginKey = null;
        String expectedScheme = null;
        if (expectedServerOrigin != null && !expectedServerOrigin.trim().isEmpty()) {
            ValidatedHttpUrl serverUrl = ValidatedHttpUrl.parse(
                expectedServerOrigin,
                TransferFailure.INVALID_SERVER_ORIGIN,
                null
            );
            expectedOriginKey = serverUrl.originKey;
            expectedScheme = serverUrl.scheme;
        }

        String resolvedOriginKey = expectedOriginKey != null
            ? expectedOriginKey
            : validated.originKey;
        if (!validated.originKey.equals(resolvedOriginKey) || hasSensitiveAuthQuery(validated)) {
            TransferFailure failure = "https".equals(expectedScheme) &&
                "http".equals(validated.scheme)
                ? TransferFailure.REDIRECT_HTTPS_DOWNGRADE
                : "http".equals(expectedScheme) && "https".equals(validated.scheme)
                    ? TransferFailure.REDIRECT_HTTP_TO_HTTPS
                    : TransferFailure.REDIRECT_DIFFERENT_SERVER;
            throw new TransferException(failure);
        }
        return validated;
    }

    static ValidatedHttpUrl resolveRedirectUri(
        ValidatedHttpUrl currentUrl,
        String expectedOriginKey,
        int status,
        String location
    ) throws TransferException {
        if (!REDIRECT_STATUSES.contains(status)) {
            throw new TransferException(TransferFailure.REDIRECT_UNSUPPORTED_STATUS, status, null);
        }
        if (location == null || location.trim().isEmpty()) {
            throw new TransferException(TransferFailure.REDIRECT_MISSING_LOCATION, status, null);
        }
        if (hasDisallowedUrlCharacters(location)) {
            throw new TransferException(TransferFailure.REDIRECT_INVALID_LOCATION, status, null);
        }

        String explicitScheme = extractSchemeBeforeDelimiter(location);
        if (explicitScheme != null) {
            String lowerScheme = explicitScheme.toLowerCase(Locale.ROOT);
            if (!"http".equals(lowerScheme) && !"https".equals(lowerScheme)) {
                throw new TransferException(
                    TransferFailure.REDIRECT_DIFFERENT_SERVER,
                    status,
                    null
                );
            }
            if (httpSchemePrefixLength(location) < 0) {
                throw new TransferException(
                    TransferFailure.REDIRECT_INVALID_LOCATION,
                    status,
                    null
                );
            }
        }

        URL resolvedUrl;
        try {
            resolvedUrl = new URL(currentUrl.url, location);
        } catch (MalformedURLException | IllegalArgumentException error) {
            throw new TransferException(TransferFailure.REDIRECT_INVALID_LOCATION, status, null);
        }

        String destProtocol = resolvedUrl.getProtocol();
        String destScheme = destProtocol != null ? destProtocol.toLowerCase(Locale.ROOT) : "";
        if (!"http".equals(destScheme) && !"https".equals(destScheme)) {
            throw new TransferException(TransferFailure.REDIRECT_DIFFERENT_SERVER, status, null);
        }

        ValidatedHttpUrl destination = ValidatedHttpUrl.fromResolvedUrl(
            resolvedUrl,
            TransferFailure.REDIRECT_INVALID_LOCATION,
            status
        );

        if ("https".equals(currentUrl.scheme) && "http".equals(destination.scheme)) {
            throw new TransferException(TransferFailure.REDIRECT_HTTPS_DOWNGRADE, status, null);
        }
        if (
            !destination.originKey.equals(expectedOriginKey) ||
            hasSensitiveAuthQuery(destination)
        ) {
            TransferFailure failure = "http".equals(currentUrl.scheme) &&
                "https".equals(destination.scheme)
                ? TransferFailure.REDIRECT_HTTP_TO_HTTPS
                : TransferFailure.REDIRECT_DIFFERENT_SERVER;
            throw new TransferException(failure, status, null);
        }
        return destination;
    }

    static String originKey(ValidatedHttpUrl url) {
        return url.originKey;
    }

    static boolean hasSensitiveAuthQuery(ValidatedHttpUrl url) {
        String rawQuery = url.rawQuery;
        if (rawQuery == null || rawQuery.isEmpty()) {
            return false;
        }
        String[] pairs = rawQuery.split("&");
        for (String pair : pairs) {
            if (pair.isEmpty()) {
                continue;
            }
            int eqIndex = pair.indexOf('=');
            String rawKey = eqIndex >= 0 ? pair.substring(0, eqIndex) : pair;
            String decodedKey;
            try {
                decodedKey = URLDecoder.decode(rawKey, "UTF-8");
            } catch (UnsupportedEncodingException | IllegalArgumentException error) {
                decodedKey = rawKey;
            }
            if (SENSITIVE_AUTH_QUERY.matcher(decodedKey).matches()) {
                return true;
            }
        }
        return false;
    }

    private static boolean isCancelled(CancellationCheck cancellationCheck) {
        return (
            Thread.currentThread().isInterrupted() ||
            (cancellationCheck != null && cancellationCheck.isCancelled())
        );
    }

    private static void assertNotCancelled(CancellationCheck cancellationCheck)
        throws TransferException {
        if (isCancelled(cancellationCheck)) {
            throw new TransferException(TransferFailure.TRANSFER_CANCELLED);
        }
    }

    private static void assertReadyForDispatch(
        TransportCheck transportCheck,
        CancellationCheck cancellationCheck
    ) throws TransferException {
        assertNotCancelled(cancellationCheck);
        if (transportCheck != null && !transportCheck.hasLiveTransport()) {
            throw new TransferException(TransferFailure.CONNECT_FAILED);
        }
        assertNotCancelled(cancellationCheck);
    }

    static File downloadToPrivateFile(
        File filesDir,
        String rawUrl,
        String rawPath,
        String serverOrigin,
        Map<String, String> rawHeaders,
        int connectTimeoutMs,
        int readTimeoutMs,
        boolean disableRedirects,
        long maxDownloadBytes,
        ProgressListener progressListener
    ) throws TransferException {
        return downloadToPrivateFile(
            filesDir,
            rawUrl,
            rawPath,
            serverOrigin,
            rawHeaders,
            connectTimeoutMs,
            readTimeoutMs,
            disableRedirects,
            maxDownloadBytes,
            null,
            null,
            null,
            null,
            progressListener
        );
    }

    static File downloadToPrivateFile(
        File filesDir,
        String rawUrl,
        String rawPath,
        String serverOrigin,
        Map<String, String> rawHeaders,
        int connectTimeoutMs,
        int readTimeoutMs,
        boolean disableRedirects,
        long maxDownloadBytes,
        PosixFileOps posixOps,
        ProgressListener progressListener
    ) throws TransferException {
        return downloadToPrivateFile(
            filesDir,
            rawUrl,
            rawPath,
            serverOrigin,
            rawHeaders,
            connectTimeoutMs,
            readTimeoutMs,
            disableRedirects,
            maxDownloadBytes,
            posixOps,
            null,
            null,
            null,
            progressListener
        );
    }

    static File downloadToPrivateFile(
        File filesDir,
        String rawUrl,
        String rawPath,
        String serverOrigin,
        Map<String, String> rawHeaders,
        int connectTimeoutMs,
        int readTimeoutMs,
        boolean disableRedirects,
        long maxDownloadBytes,
        PosixFileOps posixOps,
        TransportCheck transportCheck,
        CancellationCheck cancellationCheck,
        ConnectionObserver connectionObserver,
        ProgressListener progressListener
    ) throws TransferException {
        assertReadyForDispatch(transportCheck, cancellationCheck);
        File targetFile = resolvePrivateTargetFile(filesDir, rawPath, posixOps);
        Map<String, String> headers = validateHeaders(rawHeaders);
        ValidatedHttpUrl currentUrl = validateTransferUri(rawUrl, serverOrigin);
        String expectedOrigin = currentUrl.originKey;
        String currentUrlString = currentUrl.urlString;

        Set<String> visited = new HashSet<>();
        visited.add(currentUrl.visitedKey);
        int redirectCount = 0;

        while (true) {
            assertReadyForDispatch(transportCheck, cancellationCheck);
            HttpURLConnection connection = null;
            try {
                URL url = currentUrl.url;
                connection = (HttpURLConnection) url.openConnection();
                if (connectionObserver != null) {
                    connectionObserver.onConnectionChanged(connection);
                }
                assertNotCancelled(cancellationCheck);
                connection.setInstanceFollowRedirects(false);
                connection.setRequestMethod("GET");
                connection.setUseCaches(false);
                connection.setConnectTimeout(connectTimeoutMs);
                connection.setReadTimeout(readTimeoutMs);
                for (Map.Entry<String, String> header : headers.entrySet()) {
                    connection.setRequestProperty(header.getKey(), header.getValue());
                }

                int status;
                try {
                    status = connection.getResponseCode();
                } catch (IOException error) {
                    assertNotCancelled(cancellationCheck);
                    throw new TransferException(TransferFailure.CONNECT_FAILED);
                }
                assertNotCancelled(cancellationCheck);

                Map<String, String> responseHeaders = readResponseHeaders(connection);
                if (status >= 300 && status < 400) {
                    if (disableRedirects) {
                        throw new TransferException(
                            TransferFailure.HTTP_STATUS,
                            status,
                            responseHeaders
                        );
                    }
                    String location = findHeaderCaseInsensitive(responseHeaders, "Location");
                    ValidatedHttpUrl nextUrl = resolveRedirectUri(
                        currentUrl,
                        expectedOrigin,
                        status,
                        location
                    );
                    redirectCount += 1;
                    if (redirectCount > MAX_REDIRECTS) {
                        throw new TransferException(
                            TransferFailure.REDIRECT_TOO_MANY,
                            status,
                            null
                        );
                    }
                    if (!visited.add(nextUrl.visitedKey)) {
                        throw new TransferException(TransferFailure.REDIRECT_LOOP, status, null);
                    }
                    currentUrl = nextUrl;
                    currentUrlString = nextUrl.urlString;
                    continue;
                }

                if (status < 200 || status >= 300) {
                    throw new TransferException(
                        TransferFailure.HTTP_STATUS,
                        status,
                        responseHeaders
                    );
                }

                long contentLength = connection.getContentLengthLong();
                if (contentLength > maxDownloadBytes) {
                    throw new TransferException(TransferFailure.DOWNLOAD_TOO_LARGE);
                }

                ensureParentDirectories(filesDir.getCanonicalFile(), targetFile, posixOps);
                streamResponseToFile(
                    connection,
                    targetFile,
                    currentUrlString,
                    contentLength,
                    maxDownloadBytes,
                    posixOps,
                    cancellationCheck,
                    progressListener
                );
                return targetFile;
            } catch (IOException error) {
                deleteQuietly(targetFile);
                assertNotCancelled(cancellationCheck);
                throw new TransferException(TransferFailure.CONNECT_FAILED);
            } finally {
                if (connectionObserver != null) {
                    connectionObserver.onConnectionChanged(null);
                }
                if (connection != null) {
                    connection.disconnect();
                }
            }
        }
    }

    private static void ensureParentDirectories(
        File canonicalFilesDir,
        File targetFile,
        PosixFileOps posixOps
    ) throws TransferException {
        File parent = targetFile.getParentFile();
        if (parent == null || parent.equals(canonicalFilesDir)) {
            return;
        }
        List<File> chain = new ArrayList<>();
        File cursor = parent;
        while (cursor != null && !cursor.equals(canonicalFilesDir)) {
            chain.add(cursor);
            cursor = cursor.getParentFile();
        }
        for (int index = chain.size() - 1; index >= 0; index -= 1) {
            File dir = chain.get(index);
            assertNotSymbolicLink(dir, posixOps);
            if (!dir.exists() && !dir.mkdir() && !dir.isDirectory()) {
                throw new TransferException(TransferFailure.CREATE_DIR_FAILED);
            }
            assertNotSymbolicLink(dir, posixOps);
        }
    }

    private static void streamResponseToFile(
        HttpURLConnection connection,
        File targetFile,
        String activeUrl,
        long contentLength,
        long maxDownloadBytes,
        PosixFileOps posixOps,
        CancellationCheck cancellationCheck,
        ProgressListener progressListener
    ) throws TransferException {
        boolean succeeded = false;
        long totalBytes = 0L;
        long lastProgressUpdate = 0L;
        boolean lengthComputable = contentLength > 0L;

        try (InputStream input = connection.getInputStream()) {
            assertNotCancelled(cancellationCheck);
            if (posixOps != null) {
                FileDescriptor fd = posixOps.openWriteNoFollow(
                    targetFile.getPath(),
                    PRIVATE_FILE_MODE
                );
                Throwable primaryError = null;
                try {
                    if (!posixOps.isRegularFile(fd)) {
                        throw new TransferException(TransferFailure.OPEN_TARGET_FAILED);
                    }
                    totalBytes = copyBounded(
                        input,
                        (buffer, length) ->
                            writeAllPosix(posixOps, fd, buffer, length, cancellationCheck),
                        activeUrl,
                        contentLength,
                        lengthComputable,
                        maxDownloadBytes,
                        cancellationCheck,
                        progressListener,
                        lastProgressUpdate
                    );
                } catch (Throwable error) {
                    primaryError = error;
                    throw error;
                } finally {
                    boolean interrupted = Thread.interrupted();
                    try {
                        posixOps.close(fd);
                    } catch (IOException closeError) {
                        if (primaryError == null) {
                            throw closeError;
                        }
                    } finally {
                        if (interrupted) {
                            Thread.currentThread().interrupt();
                        }
                    }
                }
            } else {
                assertNotSymbolicLink(targetFile, null);
                try (OutputStream output = new FileOutputStream(targetFile, false)) {
                    totalBytes = copyBounded(
                        input,
                        (buffer, length) -> output.write(buffer, 0, length),
                        activeUrl,
                        contentLength,
                        lengthComputable,
                        maxDownloadBytes,
                        cancellationCheck,
                        progressListener,
                        lastProgressUpdate
                    );
                    output.flush();
                }
            }
            assertNotCancelled(cancellationCheck);
            if (progressListener != null) {
                progressListener.onProgress(activeUrl, totalBytes, totalBytes, true);
            }
            succeeded = true;
        } catch (IOException error) {
            assertNotCancelled(cancellationCheck);
            if (isStorageFullError(error)) {
                throw new TransferException(TransferFailure.STORAGE_FULL);
            }
            throw new TransferException(TransferFailure.STREAM_READ_FAILED);
        } finally {
            if (!succeeded) {
                deleteQuietly(targetFile);
            }
        }
    }

    @FunctionalInterface
    private interface ChunkWriter {
        void write(byte[] buffer, int length) throws IOException, TransferException;
    }

    private static void writeAllPosix(
        PosixFileOps posixOps,
        FileDescriptor fd,
        byte[] buffer,
        int length,
        CancellationCheck cancellationCheck
    ) throws IOException, TransferException {
        int offset = 0;
        while (offset < length) {
            assertNotCancelled(cancellationCheck);
            try {
                int written = posixOps.write(fd, buffer, offset, length - offset);
                if (written <= 0) {
                    throw new IOException("POSIX write made no progress.");
                }
                offset += written;
            } catch (InterruptedIOException interrupted) {
                if (interrupted.bytesTransferred > 0) {
                    offset += interrupted.bytesTransferred;
                }
                assertNotCancelled(cancellationCheck);
                if (Thread.currentThread().isInterrupted()) {
                    throw interrupted;
                }
            }
        }
    }

    private static long copyBounded(
        InputStream input,
        ChunkWriter writer,
        String activeUrl,
        long contentLength,
        boolean lengthComputable,
        long maxDownloadBytes,
        CancellationCheck cancellationCheck,
        ProgressListener progressListener,
        long initialLastProgressUpdate
    ) throws IOException, TransferException {
        byte[] buffer = new byte[STREAM_BUFFER_BYTES];
        long totalBytes = 0L;
        long lastProgressUpdate = initialLastProgressUpdate;
        int read;
        while ((read = input.read(buffer)) != -1) {
            assertNotCancelled(cancellationCheck);
            totalBytes += read;
            if (totalBytes > maxDownloadBytes) {
                throw new TransferException(TransferFailure.DOWNLOAD_TOO_LARGE);
            }
            writer.write(buffer, read);
            assertNotCancelled(cancellationCheck);
            if (progressListener != null) {
                long now = System.currentTimeMillis();
                if (now - lastProgressUpdate >= PROGRESS_INTERVAL_MS) {
                    progressListener.onProgress(
                        activeUrl,
                        totalBytes,
                        lengthComputable ? contentLength : -1L,
                        lengthComputable
                    );
                    lastProgressUpdate = now;
                }
            }
        }
        assertNotCancelled(cancellationCheck);
        return totalBytes;
    }

    private static Map<String, String> readResponseHeaders(HttpURLConnection connection) {
        Map<String, List<String>> headerFields = connection.getHeaderFields();
        if (headerFields == null || headerFields.isEmpty()) {
            return Collections.emptyMap();
        }
        Map<String, String> flattened = new LinkedHashMap<>();
        for (Map.Entry<String, List<String>> entry : headerFields.entrySet()) {
            String key = entry.getKey();
            List<String> values = entry.getValue();
            if (key != null && values != null && !values.isEmpty() && values.get(0) != null) {
                flattened.put(key, values.get(0));
            }
        }
        return flattened;
    }

    private static String findHeaderCaseInsensitive(Map<String, String> headers, String targetKey) {
        for (Map.Entry<String, String> entry : headers.entrySet()) {
            if (entry.getKey() != null && entry.getKey().equalsIgnoreCase(targetKey)) {
                return entry.getValue();
            }
        }
        return null;
    }

    private static void deleteQuietly(File file) {
        if (file != null && file.exists()) {
            // Best-effort cleanup of incomplete partial transfers.
            //noinspection ResultOfMethodCallIgnored
            file.delete();
        }
    }
}
