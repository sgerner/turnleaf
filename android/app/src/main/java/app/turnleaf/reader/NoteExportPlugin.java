package app.turnleaf.reader;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

@CapacitorPlugin(name = "NoteExport")
public class NoteExportPlugin extends Plugin {
    static final String ERROR_INVALID_PARAMETERS = "INVALID_PARAMETERS";
    static final String ERROR_UNAVAILABLE = "UNAVAILABLE";
    static final String ERROR_EXPORT_FAILED = "EXPORT_FAILED";

    static final String MARKDOWN_MIME_TYPE = "text/markdown";
    static final int MAX_MARKDOWN_BYTES = 16 * 1024 * 1024;
    static final int CHUNK_SIZE = 8 * 1024;
    private static final int MAX_FILENAME_CHARS = 120;
    private static final String DEFAULT_BASENAME = "notes";
    private static final AtomicInteger THREAD_COUNTER = new AtomicInteger(1);

    interface DocumentTargetAccess<T> {
        String getScheme(T target);

        OutputStream openTruncatedOutputStream(T target) throws IOException;

        String queryDisplayName(T target);
    }

    static final class DocumentIntentSpec {
        final String action;
        final String category;
        final String mimeType;
        final String title;

        DocumentIntentSpec(String action, String category, String mimeType, String title) {
            this.action = action;
            this.category = category;
            this.mimeType = mimeType;
            this.title = title;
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

    static final class ExportFailureException extends Exception {
        final String code;
        final String clientMessage;

        ExportFailureException(String code, String clientMessage) {
            this(code, clientMessage, null);
        }

        ExportFailureException(String code, String clientMessage, Throwable cause) {
            super(clientMessage, cause);
            this.code = code;
            this.clientMessage = clientMessage;
        }
    }

    private ExecutorService executor;

    @Override
    public void load() {
        super.load();
        executor = new ThreadPoolExecutor(
            0,
            2,
            30L,
            TimeUnit.SECONDS,
            new LinkedBlockingQueue<>(),
            runnable -> {
                Thread worker = new Thread(
                    runnable,
                    "NoteExport-" + THREAD_COUNTER.getAndIncrement()
                );
                worker.setDaemon(true);
                return worker;
            }
        );
    }

    @Override
    protected void handleOnDestroy() {
        if (executor != null) {
            executor.shutdownNow();
        }
        super.handleOnDestroy();
    }

    @PluginMethod
    public void exportMarkdown(PluginCall call) {
        try {
            encodeAndValidateMarkdown(call.getString("content"));
        } catch (ExportFailureException failure) {
            rejectExport(call, failure);
            return;
        }

        if (getActivity() == null || executor == null) {
            rejectExport(
                call,
                new ExportFailureException(
                    ERROR_UNAVAILABLE,
                    "Document export is unavailable right now."
                )
            );
            return;
        }

        DocumentIntentSpec spec = buildCreateDocumentSpec(call.getString("fileName"));
        Intent intent = toAndroidIntent(spec);
        try {
            startActivityForResult(call, intent, "handleExportMarkdownResult");
        } catch (ActivityNotFoundException unavailable) {
            if (bridge != null) {
                bridge.releaseCall(call);
            }
            rejectExport(
                call,
                new ExportFailureException(
                    ERROR_UNAVAILABLE,
                    "No document picker is available on this device.",
                    unavailable
                )
            );
        } catch (RuntimeException launchError) {
            if (bridge != null) {
                bridge.releaseCall(call);
            }
            rejectExport(
                call,
                new ExportFailureException(
                    ERROR_EXPORT_FAILED,
                    "Could not open the document picker.",
                    launchError
                )
            );
        }
    }

    @ActivityCallback
    void handleExportMarkdownResult(PluginCall call, ActivityResult result) {
        if (call == null) {
            return;
        }
        if (result == null || result.getResultCode() == Activity.RESULT_CANCELED) {
            resolveOutcome(call, new ExportOutcome(false, null));
            return;
        }

        final Context context = getContext();
        final ContentResolver resolver = context != null ? context.getContentResolver() : null;
        if (resolver == null || executor == null) {
            rejectExport(
                call,
                new ExportFailureException(
                    ERROR_UNAVAILABLE,
                    "Document export is unavailable right now."
                )
            );
            return;
        }

        final int resultCode = result.getResultCode();
        final Intent resultData = result.getData();
        final Uri targetUri = resultData != null ? resultData.getData() : null;
        final String requestedFileName = call.getString("fileName");
        final String markdownContent = call.getString("content");

        try {
            executor.execute(() -> {
                try {
                    ExportOutcome outcome = executeMarkdownExport(
                        resultCode,
                        targetUri,
                        requestedFileName,
                        markdownContent,
                        createContentResolverAccess(resolver)
                    );
                    resolveOutcome(call, outcome);
                } catch (ExportFailureException failure) {
                    rejectExport(call, failure);
                }
            });
        } catch (RejectedExecutionException rejected) {
            rejectExport(
                call,
                new ExportFailureException(
                    ERROR_UNAVAILABLE,
                    "Document export service is shutting down.",
                    rejected
                )
            );
        }
    }

    private static DocumentTargetAccess<Uri> createContentResolverAccess(
        ContentResolver resolver
    ) {
        return new DocumentTargetAccess<Uri>() {
            @Override
            public String getScheme(Uri target) {
                return target != null ? target.getScheme() : null;
            }

            @Override
            public OutputStream openTruncatedOutputStream(Uri target) throws IOException {
                try {
                    return resolver.openOutputStream(target, "wt");
                } catch (IllegalArgumentException | UnsupportedOperationException fallback) {
                    return resolver.openOutputStream(target);
                }
            }

            @Override
            public String queryDisplayName(Uri target) {
                try (
                    Cursor cursor = resolver.query(
                        target,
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
                    return null;
                }
                return null;
            }
        };
    }

    static DocumentIntentSpec buildCreateDocumentSpec(String rawFileName) {
        return new DocumentIntentSpec(
            Intent.ACTION_CREATE_DOCUMENT,
            Intent.CATEGORY_OPENABLE,
            MARKDOWN_MIME_TYPE,
            sanitizeMarkdownFileName(rawFileName)
        );
    }

    private static Intent toAndroidIntent(DocumentIntentSpec spec) {
        Intent intent = new Intent(spec.action);
        intent.addCategory(spec.category);
        intent.setType(spec.mimeType);
        intent.putExtra(Intent.EXTRA_TITLE, spec.title);
        return intent;
    }

    static byte[] encodeAndValidateMarkdown(String content) throws ExportFailureException {
        if (content == null) {
            throw new ExportFailureException(
                ERROR_INVALID_PARAMETERS,
                "Markdown content is required."
            );
        }
        byte[] encoded = content.getBytes(StandardCharsets.UTF_8);
        if (encoded.length > MAX_MARKDOWN_BYTES) {
            throw new ExportFailureException(
                ERROR_INVALID_PARAMETERS,
                "Markdown export exceeds the maximum supported size."
            );
        }
        return encoded;
    }

    static <T> ExportOutcome executeMarkdownExport(
        int resultCode,
        T target,
        String requestedFileName,
        String markdownContent,
        DocumentTargetAccess<T> targetAccess
    ) throws ExportFailureException {
        if (resultCode == Activity.RESULT_CANCELED) {
            return new ExportOutcome(false, null);
        }
        byte[] encoded = encodeAndValidateMarkdown(markdownContent);
        if (resultCode != Activity.RESULT_OK) {
            throw new ExportFailureException(
                ERROR_EXPORT_FAILED,
                "Document creation was not completed."
            );
        }
        if (target == null || targetAccess == null) {
            throw new ExportFailureException(
                ERROR_EXPORT_FAILED,
                "Selected document URI is missing."
            );
        }
        String scheme = targetAccess.getScheme(target);
        if (!"content".equalsIgnoreCase(scheme)) {
            throw new ExportFailureException(
                ERROR_EXPORT_FAILED,
                "Selected document URI must use a content provider."
            );
        }

        try (OutputStream output = targetAccess.openTruncatedOutputStream(target)) {
            if (output == null) {
                throw new ExportFailureException(
                    ERROR_EXPORT_FAILED,
                    "Could not open selected document for writing."
                );
            }
            int offset = 0;
            while (offset < encoded.length) {
                if (Thread.currentThread().isInterrupted()) {
                    throw new ExportFailureException(
                        ERROR_EXPORT_FAILED,
                        "Markdown export was interrupted."
                    );
                }
                int length = Math.min(CHUNK_SIZE, encoded.length - offset);
                output.write(encoded, offset, length);
                offset += length;
            }
            output.flush();
        } catch (IOException | SecurityException writeError) {
            throw new ExportFailureException(
                ERROR_EXPORT_FAILED,
                "Failed to write Markdown document.",
                writeError
            );
        }

        String providerName = sanitizeDisplayName(targetAccess.queryDisplayName(target));
        String resolvedName = providerName != null
            ? providerName
            : sanitizeMarkdownFileName(requestedFileName);
        return new ExportOutcome(true, resolvedName);
    }

    static String sanitizeMarkdownFileName(String rawFileName) {
        String leaf = extractLeafName(rawFileName);
        String cleaned = cleanFileNameCharacters(leaf);
        String lower = cleaned.toLowerCase(Locale.ROOT);
        if (lower.endsWith(".markdown")) {
            cleaned = cleaned.substring(0, cleaned.length() - ".markdown".length());
        } else if (lower.endsWith(".md")) {
            cleaned = cleaned.substring(0, cleaned.length() - ".md".length());
        }
        cleaned = trimDotsAndSpaces(cleaned);
        int maxBaseChars = MAX_FILENAME_CHARS - 3;
        cleaned = truncateCodePointsSafe(cleaned, maxBaseChars);
        cleaned = trimDotsAndSpaces(cleaned);
        if (cleaned.isEmpty()) {
            cleaned = DEFAULT_BASENAME;
        }
        return cleaned + ".md";
    }

    private static String sanitizeDisplayName(String rawDisplayName) {
        if (rawDisplayName == null) {
            return null;
        }
        String leaf = extractLeafName(rawDisplayName);
        String cleaned = trimDotsAndSpaces(cleanFileNameCharacters(leaf));
        cleaned = trimDotsAndSpaces(truncateCodePointsSafe(cleaned, MAX_FILENAME_CHARS));
        return cleaned.isEmpty() ? null : cleaned;
    }

    private static String extractLeafName(String value) {
        if (value == null) {
            return "";
        }
        int slash = Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\'));
        return slash >= 0 ? value.substring(slash + 1) : value;
    }

    private static String cleanFileNameCharacters(String value) {
        StringBuilder builder = new StringBuilder(value.length());
        boolean previousSpace = false;
        for (int index = 0; index < value.length(); index += 1) {
            char ch = value.charAt(index);
            if (ch < 0x20 || ch == 0x7f || isReservedFileCharacter(ch)) {
                builder.append('-');
                previousSpace = false;
            } else if (Character.isWhitespace(ch)) {
                if (!previousSpace) {
                    builder.append(' ');
                    previousSpace = true;
                }
            } else {
                builder.append(ch);
                previousSpace = false;
            }
        }
        return builder.toString();
    }

    private static boolean isReservedFileCharacter(char ch) {
        return (
            ch == '<' ||
            ch == '>' ||
            ch == ':' ||
            ch == '"' ||
            ch == '/' ||
            ch == '\\' ||
            ch == '|' ||
            ch == '?' ||
            ch == '*'
        );
    }

    private static String trimDotsAndSpaces(String value) {
        int start = 0;
        int end = value.length();
        while (start < end && (value.charAt(start) == ' ' || value.charAt(start) == '.')) {
            start += 1;
        }
        while (end > start && (value.charAt(end - 1) == ' ' || value.charAt(end - 1) == '.')) {
            end -= 1;
        }
        return value.substring(start, end);
    }

    private static String truncateCodePointsSafe(String value, int maxChars) {
        if (value.length() <= maxChars) {
            return value;
        }
        int cut = maxChars;
        if (cut > 0 && Character.isHighSurrogate(value.charAt(cut - 1))) {
            cut -= 1;
        }
        return value.substring(0, cut);
    }

    private static void resolveOutcome(PluginCall call, ExportOutcome outcome) {
        JSObject response = new JSObject();
        response.put("exported", outcome.exported);
        if (outcome.fileName != null) {
            response.put("fileName", outcome.fileName);
        }
        call.resolve(response);
    }

    private static void rejectExport(PluginCall call, ExportFailureException failure) {
        JSObject data = new JSObject();
        data.put("code", failure.code);
        data.put("message", failure.clientMessage);
        call.reject(failure.clientMessage, failure.code, data);
    }
}
