package app.turnleaf.reader;

import android.system.ErrnoException;
import android.system.Os;
import android.system.OsConstants;
import android.system.StructStat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileDescriptor;
import java.io.FileOutputStream;
import java.io.FilterOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.MalformedURLException;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.URL;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

@CapacitorPlugin(name = "TurnleafTransfer")
public class TurnleafTransferPlugin extends Plugin {
    static final String ERROR_INVALID_PARAMETERS = "OS-PLUG-FLTR-0004";
    static final String ERROR_INVALID_URL = "OS-PLUG-FLTR-0005";
    static final String ERROR_CONNECTION = "OS-PLUG-FLTR-0008";
    static final String ERROR_NOT_MODIFIED = "OS-PLUG-FLTR-0009";
    static final String ERROR_HTTP = "OS-PLUG-FLTR-0010";
    static final String ERROR_GENERIC = "OS-PLUG-FLTR-0011";

    static final int CHUNK_SIZE = 8 * 1024;
    static final long MAX_TRANSFER_BYTES = 512L * 1024L * 1024L;
    private static final int DEFAULT_TIMEOUT_MS = 60_000;
    private static final long PROGRESS_INTERVAL_NANOS = TimeUnit.MILLISECONDS.toNanos(100L);
    private static final Set<String> ALLOWED_REQUEST_HEADERS = Set.of("x-api-key", "accept");
    private static final AtomicInteger THREAD_COUNTER = new AtomicInteger(1);

    interface ConnectionFactory {
        HttpURLConnection open(URL url) throws IOException;
    }

    interface FileSystemAccess {
        void assertNoSymlink(File path) throws IOException;

        OutputStream openWriteNoFollow(File target) throws IOException;
    }

    interface ProgressSink {
        void onProgress(long bytes, long contentLength, boolean lengthComputable);
    }

    static final class DownloadRequest {
        final String url;
        final String path;
        final String method;
        final Map<String, String> headers;
        final boolean disableRedirects;
        final boolean progress;
        final int connectTimeoutMs;
        final int readTimeoutMs;
        final long maxBytes;

        DownloadRequest(
            String url,
            String path,
            String method,
            Map<String, String> headers,
            boolean disableRedirects,
            boolean progress,
            int connectTimeoutMs,
            int readTimeoutMs,
            long maxBytes
        ) {
            this.url = url;
            this.path = path;
            this.method = method;
            this.headers = headers;
            this.disableRedirects = disableRedirects;
            this.progress = progress;
            this.connectTimeoutMs = connectTimeoutMs;
            this.readTimeoutMs = readTimeoutMs;
            this.maxBytes = maxBytes;
        }
    }

    static final class TransferFailureException extends Exception {
        final String code;
        final String clientMessage;
        final Integer httpStatus;
        final Map<String, String> headers;

        TransferFailureException(String code, String clientMessage) {
            this(code, clientMessage, null, null, null);
        }

        TransferFailureException(String code, String clientMessage, Throwable cause) {
            this(code, clientMessage, null, null, cause);
        }

        TransferFailureException(
            String code,
            String clientMessage,
            Integer httpStatus,
            Map<String, String> headers,
            Throwable cause
        ) {
            super(clientMessage, cause);
            this.code = code;
            this.clientMessage = clientMessage;
            this.httpStatus = httpStatus;
            this.headers = headers;
        }
    }

    private static final ConnectionFactory DEFAULT_CONNECTION_FACTORY = url ->
        (HttpURLConnection) url.openConnection();

    private static final FileSystemAccess ANDROID_FILE_SYSTEM = new FileSystemAccess() {
        @Override
        public void assertNoSymlink(File path) throws IOException {
            try {
                StructStat stat = Os.lstat(path.getPath());
                if (OsConstants.S_ISLNK(stat.st_mode)) {
                    throw new IOException("Symbolic links are not allowed in transfer paths.");
                }
            } catch (ErrnoException error) {
                if (error.errno != OsConstants.ENOENT) {
                    throw new IOException("Could not inspect transfer path.", error);
                }
            }
        }

        @Override
        public OutputStream openWriteNoFollow(File target) throws IOException {
            final FileDescriptor fd;
            try {
                fd = Os.open(
                    target.getPath(),
                    OsConstants.O_WRONLY |
                        OsConstants.O_CREAT |
                        OsConstants.O_TRUNC |
                        OsConstants.O_NOFOLLOW,
                    0600
                );
            } catch (ErrnoException error) {
                throw new IOException("Could not open partial transfer file safely.", error);
            }
            return new FilterOutputStream(new FileOutputStream(fd)) {
                private boolean closed = false;

                @Override
                public void write(byte[] buffer, int offset, int length) throws IOException {
                    out.write(buffer, offset, length);
                }

                @Override
                public void close() throws IOException {
                    if (closed) {
                        return;
                    }
                    closed = true;
                    IOException closeFailure = null;
                    try {
                        out.flush();
                    } catch (IOException error) {
                        closeFailure = error;
                    }
                    try {
                        Os.close(fd);
                    } catch (ErrnoException error) {
                        if (closeFailure == null) {
                            closeFailure = new IOException(
                                "Could not close transfer descriptor.",
                                error
                            );
                        }
                    }
                    if (closeFailure != null) {
                        throw closeFailure;
                    }
                }
            };
        }
    };

    private ExecutorService executor;

    @Override
    public void load() {
        super.load();
        ThreadPoolExecutor pool = new ThreadPoolExecutor(
            0,
            8,
            30L,
            TimeUnit.SECONDS,
            new LinkedBlockingQueue<>(),
            runnable -> {
                Thread worker = new Thread(
                    runnable,
                    "TurnleafTransfer-" + THREAD_COUNTER.getAndIncrement()
                );
                worker.setDaemon(true);
                return worker;
            }
        );
        executor = pool;
    }

    @Override
    protected void handleOnDestroy() {
        if (executor != null) {
            executor.shutdownNow();
        }
        super.handleOnDestroy();
    }

    @PluginMethod
    public void downloadFile(PluginCall call) {
        final DownloadRequest request;
        try {
            request = parseDownloadRequest(call);
        } catch (TransferFailureException failure) {
            rejectTransfer(call, failure);
            return;
        }

        final File filesDir = getContext() != null ? getContext().getFilesDir() : null;
        if (filesDir == null || executor == null) {
            rejectTransfer(
                call,
                new TransferFailureException(ERROR_GENERIC, "Transfer service is unavailable.")
            );
            return;
        }

        try {
            executor.execute(() -> {
                try {
                    File written = executeDownload(
                        request,
                        filesDir,
                        DEFAULT_CONNECTION_FACTORY,
                        ANDROID_FILE_SYSTEM,
                        (bytes, contentLength, lengthComputable) ->
                            emitProgress(request.url, bytes, contentLength, lengthComputable)
                    );
                    JSObject response = new JSObject();
                    response.put("path", written.getAbsolutePath());
                    call.resolve(response);
                } catch (TransferFailureException failure) {
                    rejectTransfer(call, failure);
                }
            });
        } catch (RejectedExecutionException rejected) {
            rejectTransfer(
                call,
                new TransferFailureException(
                    ERROR_GENERIC,
                    "Transfer service is shutting down.",
                    rejected
                )
            );
        }
    }

    private void emitProgress(
        String url,
        long bytes,
        long contentLength,
        boolean lengthComputable
    ) {
        JSObject event = new JSObject();
        event.put("type", "download");
        event.put("url", url);
        event.put("bytes", bytes);
        event.put("contentLength", contentLength);
        event.put("lengthComputable", lengthComputable);
        notifyListeners("progress", event);
    }

    private static DownloadRequest parseDownloadRequest(PluginCall call)
        throws TransferFailureException {
        String url = call.getString("url");
        String path = call.getString("path");
        String method = call.getString("method", "GET");
        Boolean disableRedirectsValue = call.getBoolean("disableRedirects", true);
        boolean disableRedirects = disableRedirectsValue == null || disableRedirectsValue;
        Boolean progressValue = call.getBoolean("progress", false);
        boolean progress = progressValue != null && progressValue;
        Integer connectTimeoutValue = call.getInt("connectTimeout", DEFAULT_TIMEOUT_MS);
        Integer readTimeoutValue = call.getInt("readTimeout", DEFAULT_TIMEOUT_MS);
        int connectTimeout = connectTimeoutValue != null
            ? connectTimeoutValue
            : DEFAULT_TIMEOUT_MS;
        int readTimeout = readTimeoutValue != null ? readTimeoutValue : DEFAULT_TIMEOUT_MS;

        Map<String, String> headers = new LinkedHashMap<>();
        JSObject rawHeaders = call.getObject("headers");
        if (rawHeaders != null) {
            Iterator<String> keys = rawHeaders.keys();
            while (keys.hasNext()) {
                String key = keys.next();
                Object rawValue = rawHeaders.opt(key);
                if (!(rawValue instanceof String)) {
                    throw new TransferFailureException(
                        ERROR_INVALID_PARAMETERS,
                        "Transfer header values must be strings."
                    );
                }
                headers.put(key, (String) rawValue);
            }
        }

        return new DownloadRequest(
            url,
            path,
            method,
            headers,
            disableRedirects,
            progress,
            connectTimeout,
            readTimeout,
            MAX_TRANSFER_BYTES
        );
    }

    static File executeDownload(
        DownloadRequest request,
        File filesDir,
        ConnectionFactory connectionFactory,
        FileSystemAccess fsAccess,
        ProgressSink progressSink
    ) throws TransferFailureException {
        URL parsedUrl = validateUrl(request.url);
        if (request.method == null || !"GET".equals(request.method.toUpperCase(Locale.ROOT))) {
            throw new TransferFailureException(
                ERROR_INVALID_PARAMETERS,
                "Only GET transfers are supported."
            );
        }
        if (!request.disableRedirects) {
            throw new TransferFailureException(
                ERROR_INVALID_PARAMETERS,
                "Automatic redirects must remain disabled."
            );
        }
        if (request.connectTimeoutMs <= 0 || request.readTimeoutMs <= 0 || request.maxBytes <= 0) {
            throw new TransferFailureException(
                ERROR_INVALID_PARAMETERS,
                "Transfer timeouts and limits must be positive."
            );
        }
        Map<String, String> validatedHeaders = validateHeaders(request.headers);
        File targetFile = resolveSafeTargetFile(request.path, filesDir, fsAccess);

        HttpURLConnection connection = null;
        try {
            final int statusCode;
            final Map<String, List<String>> rawHeaderFields;
            try {
                connection = connectionFactory.open(parsedUrl);
                connection.setRequestMethod("GET");
                connection.setInstanceFollowRedirects(false);
                connection.setAllowUserInteraction(false);
                connection.setUseCaches(false);
                connection.setConnectTimeout(request.connectTimeoutMs);
                connection.setReadTimeout(request.readTimeoutMs);
                for (Map.Entry<String, String> header : validatedHeaders.entrySet()) {
                    connection.setRequestProperty(header.getKey(), header.getValue());
                }
                statusCode = connection.getResponseCode();
                rawHeaderFields = connection.getHeaderFields();
            } catch (IOException networkError) {
                throw new TransferFailureException(
                    ERROR_CONNECTION,
                    "Failed to connect to server.",
                    networkError
                );
            }

            if (statusCode < 200 || statusCode >= 300) {
                Map<String, String> responseHeaders = normalizeResponseHeaders(rawHeaderFields);
                String errorCode = statusCode == HttpURLConnection.HTTP_NOT_MODIFIED
                    ? ERROR_NOT_MODIFIED
                    : ERROR_HTTP;
                throw new TransferFailureException(
                    errorCode,
                    "HTTP " + statusCode,
                    statusCode,
                    responseHeaders,
                    null
                );
            }

            long contentLength = connection.getContentLengthLong();
            if (contentLength > request.maxBytes) {
                throw new TransferFailureException(
                    ERROR_GENERIC,
                    "Transfer response exceeds the maximum supported file size."
                );
            }
            boolean lengthComputable = contentLength > 0L;

            streamResponseToFile(
                connection,
                targetFile,
                request,
                fsAccess,
                progressSink,
                contentLength,
                lengthComputable
            );
            return targetFile;
        } finally {
            if (connection != null) {
                connection.disconnect();
            }
        }
    }

    private static void streamResponseToFile(
        HttpURLConnection connection,
        File targetFile,
        DownloadRequest request,
        FileSystemAccess fsAccess,
        ProgressSink progressSink,
        long contentLength,
        boolean lengthComputable
    ) throws TransferFailureException {
        boolean completed = false;
        long bytesWritten = 0L;
        long lastProgressNanos = 0L;
        boolean emittedInitialProgress = false;

        try (InputStream input = openResponseStream(connection)) {
            fsAccess.assertNoSymlink(targetFile);
            try (OutputStream output = openTargetStream(targetFile, fsAccess)) {
                byte[] buffer = new byte[CHUNK_SIZE];
                while (true) {
                    if (Thread.currentThread().isInterrupted()) {
                        throw new TransferFailureException(
                            ERROR_CONNECTION,
                            "Transfer was interrupted."
                        );
                    }
                    final int read;
                    try {
                        read = input.read(buffer);
                    } catch (IOException readError) {
                        throw new TransferFailureException(
                            ERROR_CONNECTION,
                            "Connection failed while reading transfer stream.",
                            readError
                        );
                    }
                    if (read == -1) {
                        break;
                    }
                    if (read == 0) {
                        continue;
                    }

                    bytesWritten += read;
                    if (bytesWritten > request.maxBytes) {
                        throw new TransferFailureException(
                            ERROR_GENERIC,
                            "Transfer exceeded maximum allowed size."
                        );
                    }

                    try {
                        output.write(buffer, 0, read);
                    } catch (IOException writeError) {
                        throw new TransferFailureException(
                            ERROR_GENERIC,
                            "Failed to write transfer chunk.",
                            writeError
                        );
                    }

                    if (request.progress && progressSink != null) {
                        long now = System.nanoTime();
                        if (
                            !emittedInitialProgress ||
                            now - lastProgressNanos >= PROGRESS_INTERVAL_NANOS
                        ) {
                            emittedInitialProgress = true;
                            lastProgressNanos = now;
                            progressSink.onProgress(
                                bytesWritten,
                                contentLength,
                                lengthComputable
                            );
                        }
                    }
                }

                if (lengthComputable && bytesWritten < contentLength) {
                    throw new TransferFailureException(
                        ERROR_CONNECTION,
                        "Server closed connection before completing transfer."
                    );
                }
            } catch (IOException closeError) {
                throw new TransferFailureException(
                    ERROR_GENERIC,
                    "Failed to finalize transfer file.",
                    closeError
                );
            }
            completed = true;
        } catch (IOException streamOpenError) {
            throw new TransferFailureException(
                ERROR_CONNECTION,
                "Failed to read response stream.",
                streamOpenError
            );
        } finally {
            if (!completed) {
                // Ensure non-complete or failed transfers leave zero partial bytes behind.
                //noinspection ResultOfMethodCallIgnored
                targetFile.delete();
            }
        }

        if (request.progress && progressSink != null) {
            long finalContentLength = lengthComputable ? contentLength : bytesWritten;
            progressSink.onProgress(
                bytesWritten,
                finalContentLength,
                lengthComputable || bytesWritten > 0L
            );
        }
    }

    private static InputStream openResponseStream(HttpURLConnection connection)
        throws TransferFailureException {
        try {
            InputStream stream = connection.getInputStream();
            if (stream == null) {
                throw new TransferFailureException(ERROR_CONNECTION, "Empty response stream.");
            }
            return stream;
        } catch (IOException error) {
            throw new TransferFailureException(
                ERROR_CONNECTION,
                "Failed to open response stream.",
                error
            );
        }
    }

    private static OutputStream openTargetStream(File targetFile, FileSystemAccess fsAccess)
        throws TransferFailureException {
        try {
            return fsAccess.openWriteNoFollow(targetFile);
        } catch (IOException error) {
            throw new TransferFailureException(
                ERROR_GENERIC,
                "Failed to open partial destination file.",
                error
            );
        }
    }

    static URL validateUrl(String rawUrl) throws TransferFailureException {
        if (rawUrl == null || rawUrl.trim().isEmpty()) {
            throw new TransferFailureException(ERROR_INVALID_URL, "Transfer URL is required.");
        }
        if (containsControlCharacters(rawUrl)) {
            throw new TransferFailureException(ERROR_INVALID_URL, "Transfer URL is invalid.");
        }
        final URL parsed;
        try {
            URI uri = new URI(rawUrl);
            String scheme = uri.getScheme();
            if (
                scheme == null ||
                (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme)) ||
                uri.getHost() == null ||
                uri.getHost().isEmpty() ||
                uri.getRawUserInfo() != null
            ) {
                throw new TransferFailureException(ERROR_INVALID_URL, "Transfer URL is invalid.");
            }
            parsed = uri.toURL();
        } catch (URISyntaxException | MalformedURLException | IllegalArgumentException error) {
            throw new TransferFailureException(
                ERROR_INVALID_URL,
                "Transfer URL is invalid.",
                error
            );
        }
        if (parsed.getUserInfo() != null) {
            throw new TransferFailureException(ERROR_INVALID_URL, "Transfer URL is invalid.");
        }
        return parsed;
    }

    static Map<String, String> validateHeaders(Map<String, String> headers)
        throws TransferFailureException {
        if (headers == null || headers.isEmpty()) {
            return Collections.emptyMap();
        }
        Map<String, String> validated = new LinkedHashMap<>();
        for (Map.Entry<String, String> entry : headers.entrySet()) {
            String name = entry.getKey();
            String value = entry.getValue();
            if (
                name == null ||
                value == null ||
                name.isEmpty() ||
                containsControlCharacters(name) ||
                containsControlCharacters(value)
            ) {
                throw new TransferFailureException(
                    ERROR_INVALID_PARAMETERS,
                    "Invalid transfer header."
                );
            }
            String normalized = name.toLowerCase(Locale.ROOT);
            if (!ALLOWED_REQUEST_HEADERS.contains(normalized)) {
                throw new TransferFailureException(
                    ERROR_INVALID_PARAMETERS,
                    "Disallowed transfer header."
                );
            }
            validated.put(name, value);
        }
        return validated;
    }

    static File resolveSafeTargetFile(
        String rawPath,
        File filesDir,
        FileSystemAccess fsAccess
    ) throws TransferFailureException {
        if (rawPath == null || rawPath.isEmpty() || rawPath.indexOf('\0') >= 0) {
            throw new TransferFailureException(
                ERROR_INVALID_PARAMETERS,
                "Destination path is required."
            );
        }
        if (filesDir == null) {
            throw new TransferFailureException(
                ERROR_GENERIC,
                "App-private storage is unavailable."
            );
        }

        final File rawTarget;
        if (rawPath.startsWith("file:")) {
            try {
                URI uri = new URI(rawPath);
                if (
                    !"file".equalsIgnoreCase(uri.getScheme()) ||
                    (uri.getAuthority() != null && !uri.getAuthority().isEmpty()) ||
                    uri.getRawQuery() != null ||
                    uri.getRawFragment() != null ||
                    uri.getPath() == null ||
                    !uri.getPath().startsWith("/")
                ) {
                    throw new TransferFailureException(
                        ERROR_INVALID_PARAMETERS,
                        "Invalid destination file URI."
                    );
                }
                rawTarget = new File(uri);
            } catch (URISyntaxException | IllegalArgumentException error) {
                throw new TransferFailureException(
                    ERROR_INVALID_PARAMETERS,
                    "Invalid destination file URI.",
                    error
                );
            }
        } else if (rawPath.startsWith("/")) {
            rawTarget = new File(rawPath);
        } else {
            throw new TransferFailureException(
                ERROR_INVALID_PARAMETERS,
                "Destination path must be an absolute app-private path."
            );
        }

        try {
            File absoluteFilesDir = filesDir.getAbsoluteFile();
            File canonicalFilesDir = filesDir.getCanonicalFile();

            List<File> chainBelowFilesDir = new ArrayList<>();
            File cursor = rawTarget.getAbsoluteFile();
            boolean anchoredToFilesDir = false;
            while (cursor != null) {
                if (cursor.equals(absoluteFilesDir) || cursor.equals(canonicalFilesDir)) {
                    anchoredToFilesDir = true;
                    break;
                }
                if (".".equals(cursor.getName()) || "..".equals(cursor.getName())) {
                    throw new TransferFailureException(
                        ERROR_INVALID_PARAMETERS,
                        "Path traversal segments are not allowed."
                    );
                }
                chainBelowFilesDir.add(cursor);
                cursor = cursor.getParentFile();
            }
            if (!anchoredToFilesDir || chainBelowFilesDir.isEmpty()) {
                throw new TransferFailureException(
                    ERROR_INVALID_PARAMETERS,
                    "Destination must reside inside app-private files storage."
                );
            }

            for (int index = chainBelowFilesDir.size() - 1; index >= 0; index -= 1) {
                fsAccess.assertNoSymlink(chainBelowFilesDir.get(index));
            }

            File canonicalTarget = rawTarget.getCanonicalFile();
            String basePrefix = canonicalFilesDir.getPath().endsWith(File.separator)
                ? canonicalFilesDir.getPath()
                : canonicalFilesDir.getPath() + File.separator;
            String targetPath = canonicalTarget.getPath();
            if (!targetPath.startsWith(basePrefix)) {
                throw new TransferFailureException(
                    ERROR_INVALID_PARAMETERS,
                    "Destination resolved outside app-private files storage."
                );
            }

            String relative = targetPath.substring(basePrefix.length());
            String[] segments = relative.split(java.util.regex.Pattern.quote(File.separator));
            if (!isAllowedPartialLayout(segments)) {
                throw new TransferFailureException(
                    ERROR_INVALID_PARAMETERS,
                    "Destination must be an app-private .partial book or cover path."
                );
            }

            File parent = canonicalTarget.getParentFile();
            if (parent == null || !parent.isDirectory()) {
                throw new TransferFailureException(
                    ERROR_GENERIC,
                    "Destination directory does not exist."
                );
            }
            fsAccess.assertNoSymlink(canonicalTarget);
            return canonicalTarget;
        } catch (IOException error) {
            throw new TransferFailureException(
                ERROR_INVALID_PARAMETERS,
                "Unsafe destination path.",
                error
            );
        }
    }

    private static boolean isAllowedPartialLayout(String[] segments) {
        if (segments.length == 2 && "books".equals(segments[0])) {
            String fileName = segments[1];
            return (
                fileName.endsWith(".epub.partial") &&
                fileName.length() > ".epub.partial".length()
            );
        }
        if (segments.length == 3 && "covers".equals(segments[0])) {
            String namespace = segments[1];
            String fileName = segments[2];
            return (
                !namespace.isEmpty() &&
                fileName.endsWith(".img.partial") &&
                fileName.length() > ".img.partial".length()
            );
        }
        return false;
    }

    private static Map<String, String> normalizeResponseHeaders(
        Map<String, List<String>> headerFields
    ) {
        if (headerFields == null || headerFields.isEmpty()) {
            return Collections.emptyMap();
        }
        Map<String, String> normalized = new LinkedHashMap<>();
        for (Map.Entry<String, List<String>> entry : headerFields.entrySet()) {
            String key = entry.getKey();
            List<String> values = entry.getValue();
            if (key == null || key.isEmpty() || values == null || values.isEmpty()) {
                continue;
            }
            String first = values.get(0);
            normalized.put(key, first != null ? first : "");
        }
        return normalized;
    }

    private static boolean containsControlCharacters(String value) {
        for (int index = 0; index < value.length(); index += 1) {
            char ch = value.charAt(index);
            if (ch < 0x20 || ch == 0x7f) {
                return true;
            }
        }
        return false;
    }

    private static void rejectTransfer(PluginCall call, TransferFailureException failure) {
        JSObject data = new JSObject();
        data.put("code", failure.code);
        data.put("message", failure.clientMessage);
        if (failure.httpStatus != null) {
            data.put("httpStatus", failure.httpStatus);
        }
        if (failure.headers != null) {
            JSObject headersObj = new JSObject();
            for (Map.Entry<String, String> entry : failure.headers.entrySet()) {
                headersObj.put(entry.getKey(), entry.getValue());
            }
            data.put("headers", headersObj);
        }
        call.reject(failure.clientMessage, failure.code, data);
    }
}
