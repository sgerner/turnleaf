package app.turnleaf.reader;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import android.system.ErrnoException;
import android.system.Os;
import android.system.OsConstants;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.Bridge;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileDescriptor;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.UnsupportedEncodingException;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.URL;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Pattern;

@CapacitorPlugin(name = "AppPrivateTransfer")
public class AppPrivateTransferPlugin extends Plugin {
    static final String CODE_INVALID_PARAMETERS = "OS-PLUG-FLTR-0004";
    static final String CODE_INVALID_URL = "OS-PLUG-FLTR-0005";
    static final String CODE_PERMISSION_DENIED = "OS-PLUG-FLTR-0006";
    static final String CODE_CONNECTION_ERROR = "OS-PLUG-FLTR-0008";
    static final String CODE_HTTP_ERROR = "OS-PLUG-FLTR-0010";
    static final String CODE_GENERIC_ERROR = "OS-PLUG-FLTR-0011";

    static final int DEFAULT_TIMEOUT_MS = 60_000;
    static final long PROGRESS_INTERVAL_MS = 100L;
    static final int STREAM_BUFFER_BYTES = 16 * 1024;
    static final int MAX_REDIRECTS = 5;
    static final long MAX_DOWNLOAD_BYTES = 512L * 1024L * 1024L;
    static final int MAX_MARKDOWN_BYTES = 16 * 1024 * 1024;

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

    private final ExecutorService ioExecutor = Executors.newCachedThreadPool(runnable -> {
        Thread thread = new Thread(runnable, "turnleaf-private-transfer");
        thread.setDaemon(true);
        return thread;
    });

    interface ProgressListener {
        void onProgress(String url, long bytes, long contentLength, boolean lengthComputable);
    }

    interface StreamSupplier {
        OutputStream open() throws IOException;
    }

    static final class TransferException extends Exception {
        final String code;
        final Integer httpStatus;
        final Map<String, String> headers;

        TransferException(String code, String message) {
            this(code, message, null, null);
        }

        TransferException(
            String code,
            String message,
            Integer httpStatus,
            Map<String, String> headers
        ) {
            super(message);
            this.code = code;
            this.httpStatus = httpStatus;
            this.headers = headers;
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

    @Override
    protected void handleOnDestroy() {
        super.handleOnDestroy();
        ioExecutor.shutdownNow();
    }

    @PluginMethod
    public void downloadFile(PluginCall call) {
        String url = call.getString("url");
        if (url == null || url.trim().isEmpty()) {
            rejectTransfer(call, new TransferException(CODE_INVALID_URL, "URL is required."));
            return;
        }
        String filePath = call.getString("path");
        if (filePath == null || filePath.trim().isEmpty()) {
            rejectTransfer(
                call,
                new TransferException(CODE_INVALID_PARAMETERS, "Target path is required.")
            );
            return;
        }

        Context context = getContext();
        if (context == null) {
            rejectTransfer(
                call,
                new TransferException(CODE_GENERIC_ERROR, "Application context is unavailable.")
            );
            return;
        }

        File filesDir = context.getFilesDir();
        String serverOrigin = call.getString("serverOrigin");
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
        Map<String, String> requestHeaders = extractHeaders(call.getObject("headers"));

        ioExecutor.execute(() -> {
            try {
                ProgressListener listener = emitProgress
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

                File saved = downloadToPrivateFile(
                    filesDir,
                    url,
                    filePath,
                    serverOrigin,
                    requestHeaders,
                    connectTimeout,
                    readTimeout,
                    disableRedirects,
                    MAX_DOWNLOAD_BYTES,
                    true,
                    listener
                );

                JSObject response = new JSObject();
                response.put("path", saved.getAbsolutePath());
                call.resolve(response);
            } catch (TransferException error) {
                rejectTransfer(call, error);
            } catch (RuntimeException error) {
                rejectTransfer(
                    call,
                    new TransferException(CODE_GENERIC_ERROR, "The private file transfer failed.")
                );
            }
        });
    }

    @PluginMethod
    public void exportMarkdown(PluginCall call) {
        String content = call.getString("content");
        if (content == null) {
            call.reject("Markdown content is required.", CODE_INVALID_PARAMETERS);
            return;
        }
        if (content.getBytes(StandardCharsets.UTF_8).length > MAX_MARKDOWN_BYTES) {
            call.reject("Markdown export exceeds maximum size.", CODE_INVALID_PARAMETERS);
            return;
        }
        Activity activity = getActivity();
        if (activity == null) {
            call.reject("Activity is unavailable.", "UNAVAILABLE");
            return;
        }

        String requestedName = call.getString("fileName");
        String safeFileName = sanitizeMarkdownFileName(requestedName);

        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("text/markdown");
        intent.putExtra(Intent.EXTRA_TITLE, safeFileName);

        try {
            startActivityForResult(call, intent, "handleExportMarkdownResult");
        } catch (ActivityNotFoundException error) {
            releaseSavedCall(call);
            call.reject("No document picker is available on this device.", "UNAVAILABLE");
        } catch (RuntimeException error) {
            releaseSavedCall(call);
            call.reject("Could not launch the document picker.", CODE_GENERIC_ERROR);
        }
    }

    @ActivityCallback
    private void handleExportMarkdownResult(PluginCall call, ActivityResult result) {
        if (call == null) {
            return;
        }
        if (result == null || result.getResultCode() == Activity.RESULT_CANCELED) {
            JSObject canceled = new JSObject();
            canceled.put("exported", false);
            call.resolve(canceled);
            return;
        }

        int resultCode = result.getResultCode();
        Intent data = result.getData();
        Uri uri = data != null ? data.getData() : null;
        String scheme = uri != null ? uri.getScheme() : null;
        String content = call.getString("content");
        String requestedName = call.getString("fileName");
        Context context = getContext();

        if (context == null) {
            call.reject("Application context is unavailable.", CODE_GENERIC_ERROR);
            return;
        }

        ContentResolver resolver = context.getContentResolver();
        ioExecutor.execute(() -> {
            try {
                ExportOutcome outcome = completeMarkdownExport(
                    resultCode,
                    scheme,
                    requestedName,
                    content,
                    () -> uri != null ? resolver.openOutputStream(uri) : null
                );
                JSObject resolved = new JSObject();
                resolved.put("exported", outcome.exported);
                if (outcome.exported) {
                    String displayName = uri != null ? queryDisplayName(resolver, uri) : null;
                    resolved.put(
                        "fileName",
                        displayName != null && !displayName.trim().isEmpty()
                            ? sanitizeMarkdownFileName(displayName)
                            : outcome.fileName
                    );
                }
                call.resolve(resolved);
            } catch (TransferException error) {
                call.reject(error.getMessage(), error.code);
            } catch (RuntimeException error) {
                call.reject("Could not export Markdown notes.", CODE_GENERIC_ERROR);
            }
        });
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
        JSObject data = new JSObject();
        data.put("code", error.code);
        data.put("message", error.getMessage());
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
        call.reject(error.getMessage(), error.code, data);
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

    static String sanitizeMarkdownFileName(String rawFileName) {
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
        if (candidate.isEmpty()) {
            return "notes.md";
        }
        if (!candidate.toLowerCase(Locale.ROOT).endsWith(".md")) {
            candidate = candidate + ".md";
        }
        return candidate;
    }

    static ExportOutcome completeMarkdownExport(
        int resultCode,
        String uriScheme,
        String requestedFileName,
        String content,
        StreamSupplier outputOpener
    ) throws TransferException {
        if (resultCode == Activity.RESULT_CANCELED) {
            return new ExportOutcome(false, null);
        }
        if (resultCode != Activity.RESULT_OK) {
            throw new TransferException(CODE_GENERIC_ERROR, "Document picker failed.");
        }
        if (uriScheme == null || !"content".equalsIgnoreCase(uriScheme)) {
            throw new TransferException(
                CODE_INVALID_PARAMETERS,
                "Document picker did not return a content URI."
            );
        }
        if (content == null) {
            throw new TransferException(CODE_INVALID_PARAMETERS, "Markdown content is required.");
        }
        byte[] utf8 = content.getBytes(StandardCharsets.UTF_8);
        if (utf8.length > MAX_MARKDOWN_BYTES) {
            throw new TransferException(
                CODE_INVALID_PARAMETERS,
                "Markdown export exceeds maximum size."
            );
        }
        if (outputOpener == null) {
            throw new TransferException(CODE_GENERIC_ERROR, "Could not open selected document.");
        }
        try (OutputStream stream = outputOpener.open()) {
            if (stream == null) {
                throw new TransferException(
                    CODE_GENERIC_ERROR,
                    "Could not open selected document."
                );
            }
            stream.write(utf8);
            stream.flush();
        } catch (IOException error) {
            throw new TransferException(CODE_GENERIC_ERROR, "Could not write Markdown document.");
        }
        return new ExportOutcome(true, sanitizeMarkdownFileName(requestedFileName));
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
                throw new TransferException(
                    CODE_INVALID_PARAMETERS,
                    "Invalid request header."
                );
            }
            if (containsHeaderControlChars(key) || containsHeaderControlChars(value)) {
                throw new TransferException(
                    CODE_INVALID_PARAMETERS,
                    "Invalid request header characters."
                );
            }
            String normalizedKey = key.trim().toLowerCase(Locale.ROOT);
            if (!ALLOWED_REQUEST_HEADERS.contains(normalizedKey)) {
                throw new TransferException(
                    CODE_INVALID_PARAMETERS,
                    "Disallowed request header."
                );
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
        return resolvePrivateTargetFile(filesDir, rawPath, false);
    }

    static File resolvePrivateTargetFile(
        File filesDir,
        String rawPath,
        boolean usePosixNoFollow
    ) throws TransferException {
        if (filesDir == null || rawPath == null || rawPath.trim().isEmpty()) {
            throw new TransferException(CODE_INVALID_PARAMETERS, "Target path is required.");
        }
        if (rawPath.indexOf('\0') >= 0 || rawPath.indexOf('\\') >= 0) {
            throw new TransferException(CODE_INVALID_PARAMETERS, "Invalid target path.");
        }

        final File canonicalFilesDir;
        try {
            canonicalFilesDir = filesDir.getCanonicalFile();
        } catch (IOException error) {
            throw new TransferException(
                CODE_GENERIC_ERROR,
                "Could not resolve app-private storage."
            );
        }
        File absoluteFilesDir = filesDir.getAbsoluteFile();

        String pathText;
        String trimmed = rawPath.trim();
        if (trimmed.regionMatches(true, 0, "file:", 0, 5)) {
            URI fileUri;
            try {
                fileUri = new URI(trimmed);
            } catch (URISyntaxException error) {
                throw new TransferException(CODE_INVALID_PARAMETERS, "Invalid file URI.");
            }
            if (
                !"file".equalsIgnoreCase(fileUri.getScheme()) ||
                (fileUri.getAuthority() != null && !fileUri.getAuthority().isEmpty()) ||
                fileUri.getRawQuery() != null ||
                fileUri.getRawFragment() != null ||
                fileUri.getPath() == null ||
                fileUri.getPath().isEmpty()
            ) {
                throw new TransferException(CODE_INVALID_PARAMETERS, "Invalid file URI.");
            }
            pathText = fileUri.getPath();
            if (pathText.indexOf('\0') >= 0 || pathText.indexOf('\\') >= 0) {
                throw new TransferException(CODE_INVALID_PARAMETERS, "Invalid file URI path.");
            }
        } else if (trimmed.contains("://") || trimmed.regionMatches(true, 0, "content:", 0, 8)) {
            throw new TransferException(
                CODE_PERMISSION_DENIED,
                "Target path must use app-private storage."
            );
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
                throw new TransferException(
                    CODE_PERMISSION_DENIED,
                    "Target path escapes app-private storage."
                );
            }
        } else {
            relativeSubpath = pathText;
        }

        if (relativeSubpath.isEmpty()) {
            throw new TransferException(
                CODE_PERMISSION_DENIED,
                "Target path must reference a file inside app-private storage."
            );
        }

        String[] segments = relativeSubpath.split("/", -1);
        File current = canonicalFilesDir;
        for (String segment : segments) {
            if (segment.isEmpty() || ".".equals(segment) || "..".equals(segment)) {
                throw new TransferException(
                    CODE_PERMISSION_DENIED,
                    "Target path contains unsafe path segments."
                );
            }
            current = new File(current, segment);
            assertNotSymbolicLink(current, usePosixNoFollow);
        }

        final String canonicalBasePrefix = withTrailingSeparator(canonicalFilesDir.getPath());
        final String canonicalTargetPath;
        try {
            canonicalTargetPath = current.getCanonicalPath();
        } catch (IOException error) {
            throw new TransferException(CODE_GENERIC_ERROR, "Could not resolve target file.");
        }
        if (!canonicalTargetPath.startsWith(canonicalBasePrefix)) {
            throw new TransferException(
                CODE_PERMISSION_DENIED,
                "Target path escapes app-private storage."
            );
        }
        File resolved = new File(canonicalTargetPath);
        if (resolved.exists() && resolved.isDirectory()) {
            throw new TransferException(
                CODE_INVALID_PARAMETERS,
                "Target path refers to a directory."
            );
        }
        return resolved;
    }

    private static String withTrailingSeparator(String path) {
        return path.endsWith(File.separator) ? path : path + File.separator;
    }

    private static void assertNotSymbolicLink(File file, boolean usePosixNoFollow)
        throws TransferException {
        if (usePosixNoFollow) {
            try {
                if (OsConstants.S_ISLNK(Os.lstat(file.getPath()).st_mode)) {
                    throw new TransferException(
                        CODE_PERMISSION_DENIED,
                        "Symbolic links are not permitted in app-private transfers."
                    );
                }
            } catch (ErrnoException error) {
                if (error.errno != OsConstants.ENOENT) {
                    throw new TransferException(
                        CODE_PERMISSION_DENIED,
                        "Could not inspect target path."
                    );
                }
            }
        }
        try {
            if (!file.getCanonicalFile().equals(file.getAbsoluteFile())) {
                throw new TransferException(
                    CODE_PERMISSION_DENIED,
                    "Symbolic links are not permitted in app-private transfers."
                );
            }
        } catch (IOException error) {
            throw new TransferException(
                CODE_PERMISSION_DENIED,
                "Could not canonicalize target path."
            );
        }
    }

    static URI validateTransferUri(String rawUrl, String expectedServerOrigin)
        throws TransferException {
        if (rawUrl == null || rawUrl.trim().isEmpty()) {
            throw new TransferException(CODE_INVALID_URL, "URL is required.");
        }
        URI uri = parseHttpUri(rawUrl, CODE_INVALID_URL, "Invalid download URL.");
        String expectedOriginKey = null;
        String expectedScheme = null;
        if (expectedServerOrigin != null && !expectedServerOrigin.trim().isEmpty()) {
            URI serverUri = parseHttpUri(
                expectedServerOrigin,
                CODE_INVALID_PARAMETERS,
                "Invalid Kavita server origin."
            );
            expectedOriginKey = originKey(serverUri);
            expectedScheme = serverUri.getScheme().toLowerCase(Locale.ROOT);
        }

        String resolvedOriginKey = expectedOriginKey != null ? expectedOriginKey : originKey(uri);
        String scheme = uri.getScheme().toLowerCase(Locale.ROOT);
        if (
            !originKey(uri).equals(resolvedOriginKey) ||
            uri.getRawUserInfo() != null ||
            hasSensitiveAuthQuery(uri)
        ) {
            String message = "https".equals(expectedScheme) && "http".equals(scheme)
                ? "Kavita redirected from HTTPS to insecure HTTP. Check the server's proxy configuration."
                : "Kavita redirected to a different server. Update the saved address to its final address.";
            throw new TransferException(CODE_GENERIC_ERROR, message);
        }
        return uri;
    }

    static URI resolveRedirectUri(
        URI currentUri,
        String expectedOriginKey,
        int status,
        String location
    ) throws TransferException {
        if (!REDIRECT_STATUSES.contains(status)) {
            throw new TransferException(
                CODE_GENERIC_ERROR,
                "Kavita returned a redirect type Turnleaf cannot follow.",
                status,
                null
            );
        }
        if (location == null || location.trim().isEmpty()) {
            throw new TransferException(
                CODE_GENERIC_ERROR,
                "Kavita redirected without a destination address.",
                status,
                null
            );
        }

        URI destination;
        try {
            URL resolvedUrl = new URL(currentUri.toURL(), location);
            destination = resolvedUrl.toURI();
        } catch (IOException | URISyntaxException | IllegalArgumentException error) {
            throw new TransferException(
                CODE_GENERIC_ERROR,
                "Kavita returned an invalid redirect address.",
                status,
                null
            );
        }

        String currentScheme = currentUri.getScheme().toLowerCase(Locale.ROOT);
        String destScheme =
            destination.getScheme() != null
                ? destination.getScheme().toLowerCase(Locale.ROOT)
                : "";
        if ((!"http".equals(destScheme) && !"https".equals(destScheme)) || destination.getHost() == null) {
            throw new TransferException(
                CODE_GENERIC_ERROR,
                "Kavita redirected to a different server. Update the saved address to its final address.",
                status,
                null
            );
        }
        if ("https".equals(currentScheme) && "http".equals(destScheme)) {
            throw new TransferException(
                CODE_GENERIC_ERROR,
                "Kavita redirected from HTTPS to insecure HTTP. Check the server's proxy configuration.",
                status,
                null
            );
        }
        if (
            !originKey(destination).equals(expectedOriginKey) ||
            destination.getRawUserInfo() != null ||
            hasSensitiveAuthQuery(destination)
        ) {
            String message = "http".equals(currentScheme) && "https".equals(destScheme)
                ? "Kavita redirected from HTTP to HTTPS. Update the saved address to its final HTTPS address."
                : "Kavita redirected to a different server. Update the saved address to its final address.";
            throw new TransferException(CODE_GENERIC_ERROR, message, status, null);
        }
        return destination;
    }

    private static URI parseHttpUri(String rawUrl, String errorCode, String errorMessage)
        throws TransferException {
        URI uri;
        try {
            uri = new URI(rawUrl.trim());
        } catch (URISyntaxException error) {
            throw new TransferException(errorCode, errorMessage);
        }
        String scheme = uri.getScheme() != null ? uri.getScheme().toLowerCase(Locale.ROOT) : "";
        if ((!"http".equals(scheme) && !"https".equals(scheme)) || uri.getHost() == null || uri.getHost().isEmpty()) {
            throw new TransferException(errorCode, errorMessage);
        }
        return uri;
    }

    static String originKey(URI uri) {
        String scheme = uri.getScheme().toLowerCase(Locale.ROOT);
        String host = uri.getHost().toLowerCase(Locale.ROOT);
        int port = uri.getPort();
        int effectivePort = port != -1 ? port : ("https".equals(scheme) ? 443 : 80);
        return scheme + "://" + host + ":" + effectivePort;
    }

    static boolean hasSensitiveAuthQuery(URI uri) {
        String rawQuery = uri.getRawQuery();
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

    private static String normalizeVisitedKey(URI uri) {
        String scheme = uri.getScheme().toLowerCase(Locale.ROOT);
        String host = uri.getHost().toLowerCase(Locale.ROOT);
        int port = uri.getPort();
        boolean defaultPort =
            port == -1 ||
            ("http".equals(scheme) && port == 80) ||
            ("https".equals(scheme) && port == 443);
        String path = uri.getRawPath();
        if (path == null || path.isEmpty()) {
            path = "/";
        }
        StringBuilder normalized = new StringBuilder();
        normalized.append(scheme).append("://").append(host);
        if (!defaultPort) {
            normalized.append(':').append(port);
        }
        normalized.append(path);
        if (uri.getRawQuery() != null) {
            normalized.append('?').append(uri.getRawQuery());
        }
        return normalized.toString();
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
            false,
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
        boolean usePosixNoFollow,
        ProgressListener progressListener
    ) throws TransferException {
        File targetFile = resolvePrivateTargetFile(filesDir, rawPath, usePosixNoFollow);
        Map<String, String> headers = validateHeaders(rawHeaders);
        URI currentUri = validateTransferUri(rawUrl, serverOrigin);
        String expectedOrigin = originKey(currentUri);
        String currentUrlString = rawUrl.trim();

        Set<String> visited = new HashSet<>();
        visited.add(normalizeVisitedKey(currentUri));
        int redirectCount = 0;

        while (true) {
            HttpURLConnection connection = null;
            try {
                URL url = currentUri.toURL();
                connection = (HttpURLConnection) url.openConnection();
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
                    throw new TransferException(
                        CODE_CONNECTION_ERROR,
                        "Failed to connect to server."
                    );
                }

                Map<String, String> responseHeaders = readResponseHeaders(connection);
                if (status >= 300 && status < 400) {
                    if (disableRedirects) {
                        throw new TransferException(
                            CODE_HTTP_ERROR,
                            "HTTP " + status,
                            status,
                            responseHeaders
                        );
                    }
                    String location = findHeaderCaseInsensitive(responseHeaders, "Location");
                    URI nextUri = resolveRedirectUri(currentUri, expectedOrigin, status, location);
                    redirectCount += 1;
                    if (redirectCount > MAX_REDIRECTS) {
                        throw new TransferException(
                            CODE_GENERIC_ERROR,
                            "Kavita redirected too many times. Check the saved server address.",
                            status,
                            null
                        );
                    }
                    String visitedKey = normalizeVisitedKey(nextUri);
                    if (!visited.add(visitedKey)) {
                        throw new TransferException(
                            CODE_GENERIC_ERROR,
                            "Kavita redirected in a loop. Check the saved server address.",
                            status,
                            null
                        );
                    }
                    currentUri = nextUri;
                    currentUrlString = nextUri.toASCIIString();
                    continue;
                }

                if (status < 200 || status >= 300) {
                    throw new TransferException(
                        CODE_HTTP_ERROR,
                        "HTTP " + status,
                        status,
                        responseHeaders
                    );
                }

                long contentLength = connection.getContentLengthLong();
                if (contentLength > maxDownloadBytes) {
                    throw new TransferException(
                        CODE_GENERIC_ERROR,
                        "Downloaded file exceeds maximum allowed size."
                    );
                }

                ensureParentDirectories(filesDir.getCanonicalFile(), targetFile, usePosixNoFollow);
                streamResponseToFile(
                    connection,
                    targetFile,
                    currentUrlString,
                    contentLength,
                    maxDownloadBytes,
                    usePosixNoFollow,
                    progressListener
                );
                return targetFile;
            } catch (IOException error) {
                deleteQuietly(targetFile);
                throw new TransferException(CODE_CONNECTION_ERROR, "Failed to connect to server.");
            } finally {
                if (connection != null) {
                    connection.disconnect();
                }
            }
        }
    }

    private static void ensureParentDirectories(
        File canonicalFilesDir,
        File targetFile,
        boolean usePosixNoFollow
    ) throws TransferException {
        File parent = targetFile.getParentFile();
        if (parent == null || parent.equals(canonicalFilesDir)) {
            return;
        }
        if (!parent.exists() && !parent.mkdirs() && !parent.isDirectory()) {
            throw new TransferException(
                CODE_GENERIC_ERROR,
                "Could not create target directory."
            );
        }
        assertNotSymbolicLink(parent, usePosixNoFollow);
    }

    private static void streamResponseToFile(
        HttpURLConnection connection,
        File targetFile,
        String activeUrl,
        long contentLength,
        long maxDownloadBytes,
        boolean usePosixNoFollow,
        ProgressListener progressListener
    ) throws TransferException {
        boolean succeeded = false;
        long totalBytes = 0L;
        long lastProgressUpdate = 0L;
        boolean lengthComputable = contentLength > 0L;

        try (InputStream input = connection.getInputStream()) {
            if (usePosixNoFollow) {
                FileDescriptor fd;
                try {
                    fd = Os.open(
                        targetFile.getPath(),
                        OsConstants.O_WRONLY |
                            OsConstants.O_CREAT |
                            OsConstants.O_TRUNC |
                            OsConstants.O_NOFOLLOW,
                        0600
                    );
                } catch (ErrnoException error) {
                    throw new TransferException(
                        CODE_PERMISSION_DENIED,
                        "Could not open private target file safely."
                    );
                }
                try (OutputStream output = new FileOutputStream(fd)) {
                    totalBytes = copyBounded(
                        input,
                        output,
                        activeUrl,
                        contentLength,
                        lengthComputable,
                        maxDownloadBytes,
                        progressListener,
                        lastProgressUpdate
                    );
                    output.flush();
                } finally {
                    if (fd.valid()) {
                        try {
                            Os.close(fd);
                        } catch (ErrnoException ignored) {
                            // Stream close already closed the descriptor.
                        }
                    }
                }
            } else {
                assertNotSymbolicLink(targetFile, false);
                try (OutputStream output = new FileOutputStream(targetFile, false)) {
                    totalBytes = copyBounded(
                        input,
                        output,
                        activeUrl,
                        contentLength,
                        lengthComputable,
                        maxDownloadBytes,
                        progressListener,
                        lastProgressUpdate
                    );
                    output.flush();
                }
            }
            if (progressListener != null) {
                progressListener.onProgress(activeUrl, totalBytes, totalBytes, true);
            }
            succeeded = true;
        } catch (IOException error) {
            throw new TransferException(CODE_CONNECTION_ERROR, "Failed to read download stream.");
        } finally {
            if (!succeeded) {
                deleteQuietly(targetFile);
            }
        }
    }

    private static long copyBounded(
        InputStream input,
        OutputStream output,
        String activeUrl,
        long contentLength,
        boolean lengthComputable,
        long maxDownloadBytes,
        ProgressListener progressListener,
        long initialLastProgressUpdate
    ) throws IOException, TransferException {
        byte[] buffer = new byte[STREAM_BUFFER_BYTES];
        long totalBytes = 0L;
        long lastProgressUpdate = initialLastProgressUpdate;
        int read;
        while ((read = input.read(buffer)) != -1) {
            totalBytes += read;
            if (totalBytes > maxDownloadBytes) {
                throw new TransferException(
                    CODE_GENERIC_ERROR,
                    "Downloaded file exceeds maximum allowed size."
                );
            }
            output.write(buffer, 0, read);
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
