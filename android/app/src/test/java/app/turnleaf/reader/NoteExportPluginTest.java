package app.turnleaf.reader;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Intent;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.FilterOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;
import org.junit.Test;

@SuppressLint("NewApi")
public class NoteExportPluginTest {
    @Test
    public void declaresNoteExportPluginWithZeroRuntimePermissions() {
        CapacitorPlugin annotation = NoteExportPlugin.class.getAnnotation(CapacitorPlugin.class);
        assertNotNull(annotation);
        assertEquals("NoteExport", annotation.name());
        assertEquals(0, annotation.permissions().length);
    }

    @Test
    public void buildsCreateDocumentSpecAndSanitizesFileNames() {
        NoteExportPlugin.DocumentIntentSpec spec = NoteExportPlugin.buildCreateDocumentSpec(
            "../books/Turnleaf: Study*Notes?.markdown"
        );
        assertEquals(Intent.ACTION_CREATE_DOCUMENT, spec.action);
        assertEquals(Intent.CATEGORY_OPENABLE, spec.category);
        assertEquals("text/markdown", spec.mimeType);
        assertEquals("Turnleaf- Study-Notes-.md", spec.title);

        assertEquals("notes.md", NoteExportPlugin.sanitizeMarkdownFileName(null));
        assertEquals("notes.md", NoteExportPlugin.sanitizeMarkdownFileName("   "));
        assertEquals("notes.md", NoteExportPlugin.sanitizeMarkdownFileName("...md"));
        assertEquals("chapter-1-notes.md", NoteExportPlugin.sanitizeMarkdownFileName("chapter-1-notes.MD"));

        StringBuilder emojiBuilder = new StringBuilder();
        for (int index = 0; index < 90; index += 1) {
            emojiBuilder.append("\uD83D\uDCD6");
        }
        emojiBuilder.append(".md");
        String truncated = NoteExportPlugin.sanitizeMarkdownFileName(emojiBuilder.toString());
        assertTrue(truncated.endsWith(".md"));
        assertTrue(truncated.length() <= 120);
        String base = truncated.substring(0, truncated.length() - 3);
        assertFalse(Character.isHighSurrogate(base.charAt(base.length() - 1)));
    }

    @Test
    public void resolvesCanceledPickerWithoutOpeningOutputStream() throws Exception {
        AtomicBoolean streamOpened = new AtomicBoolean(false);
        NoteExportPlugin.DocumentTargetAccess<URI> access =
            new NoteExportPlugin.DocumentTargetAccess<URI>() {
                @Override
                public String getScheme(URI target) {
                    return target.getScheme();
                }

                @Override
                public OutputStream openTruncatedOutputStream(URI target) {
                    streamOpened.set(true);
                    return new ByteArrayOutputStream();
                }

                @Override
                public String queryDisplayName(URI target) {
                    return "ignored.md";
                }
            };

        NoteExportPlugin.ExportOutcome outcome = NoteExportPlugin.executeMarkdownExport(
            Activity.RESULT_CANCELED,
            null,
            "turnleaf-notes.md",
            "# Turnleaf Notes\n\n- Highlight 1\n",
            access
        );
        assertFalse(outcome.exported);
        assertNull(outcome.fileName);
        assertFalse(streamOpened.get());
    }

    @Test
    public void streamsUtf8MarkdownInChunksAndResolvesProviderDisplayName() throws Exception {
        StringBuilder builder = new StringBuilder("# Turnleaf Notes — 読書メモ\n\n");
        for (int index = 0; index < 450; index += 1) {
            builder.append("- Passage ").append(index).append(": Café & naïve highlight ✨\n");
        }
        String markdown = builder.toString();
        byte[] expectedBytes = markdown.getBytes(StandardCharsets.UTF_8);
        assertTrue(expectedBytes.length > NoteExportPlugin.CHUNK_SIZE * 2);

        ByteArrayOutputStream sink = new ByteArrayOutputStream();
        List<Integer> chunkLengths = new ArrayList<>();
        AtomicBoolean closed = new AtomicBoolean(false);

        NoteExportPlugin.DocumentTargetAccess<URI> access =
            new NoteExportPlugin.DocumentTargetAccess<URI>() {
                @Override
                public String getScheme(URI target) {
                    return target != null ? target.getScheme() : null;
                }

                @Override
                public OutputStream openTruncatedOutputStream(URI target) {
                    return new FilterOutputStream(sink) {
                        @Override
                        public void write(byte[] b, int off, int len) throws IOException {
                            chunkLengths.add(len);
                            out.write(b, off, len);
                        }

                        @Override
                        public void close() throws IOException {
                            closed.set(true);
                            super.close();
                        }
                    };
                }

                @Override
                public String queryDisplayName(URI target) {
                    return "Turnleaf-notes (1).md";
                }
            };

        NoteExportPlugin.ExportOutcome outcome = NoteExportPlugin.executeMarkdownExport(
            Activity.RESULT_OK,
            URI.create("content://com.android.externalstorage.documents/document/primary%3ADocs%2Fnotes.md"),
            "turnleaf-notes.md",
            markdown,
            access
        );

        assertTrue(outcome.exported);
        assertEquals("Turnleaf-notes (1).md", outcome.fileName);
        assertTrue(closed.get());
        assertArrayEquals(expectedBytes, sink.toByteArray());
        assertTrue(chunkLengths.size() >= 3);
        for (int len : chunkLengths) {
            assertTrue(len > 0 && len <= NoteExportPlugin.CHUNK_SIZE);
        }
    }

    @Test
    public void fallsBackToRequestedFileNameAndRejectsInvalidUrisPayloadsAndWriteErrors()
        throws Exception {
        ByteArrayOutputStream fallbackSink = new ByteArrayOutputStream();
        NoteExportPlugin.DocumentTargetAccess<URI> noDisplayNameAccess =
            new NoteExportPlugin.DocumentTargetAccess<URI>() {
                @Override
                public String getScheme(URI target) {
                    return target != null ? target.getScheme() : null;
                }

                @Override
                public OutputStream openTruncatedOutputStream(URI target) {
                    return fallbackSink;
                }

                @Override
                public String queryDisplayName(URI target) {
                    return null;
                }
            };

        NoteExportPlugin.ExportOutcome fallbackOutcome = NoteExportPlugin.executeMarkdownExport(
            Activity.RESULT_OK,
            URI.create("content://media/external/file/42"),
            "../My Book: Notes",
            "# Notes\n",
            noDisplayNameAccess
        );
        assertTrue(fallbackOutcome.exported);
        assertEquals("My Book- Notes.md", fallbackOutcome.fileName);

        // Reject file:// URIs even if RESULT_OK is returned
        try {
            NoteExportPlugin.executeMarkdownExport(
                Activity.RESULT_OK,
                URI.create("file:///sdcard/Download/notes.md"),
                "notes.md",
                "# Notes\n",
                noDisplayNameAccess
            );
            fail("Expected non-content URI to be rejected");
        } catch (NoteExportPlugin.ExportFailureException expected) {
            assertEquals(NoteExportPlugin.ERROR_EXPORT_FAILED, expected.code);
        }

        // Reject missing content
        try {
            NoteExportPlugin.encodeAndValidateMarkdown(null);
            fail("Expected null Markdown content to be rejected");
        } catch (NoteExportPlugin.ExportFailureException expected) {
            assertEquals(NoteExportPlugin.ERROR_INVALID_PARAMETERS, expected.code);
        }

        // Reject > 16 MiB content
        char[] oversizedChars = new char[NoteExportPlugin.MAX_MARKDOWN_BYTES + 1];
        Arrays.fill(oversizedChars, 'a');
        try {
            NoteExportPlugin.encodeAndValidateMarkdown(new String(oversizedChars));
            fail("Expected oversized Markdown content to be rejected");
        } catch (NoteExportPlugin.ExportFailureException expected) {
            assertEquals(NoteExportPlugin.ERROR_INVALID_PARAMETERS, expected.code);
        }

        // Do not expose internal IOException detail in clientMessage
        NoteExportPlugin.DocumentTargetAccess<URI> failingAccess =
            new NoteExportPlugin.DocumentTargetAccess<URI>() {
                @Override
                public String getScheme(URI target) {
                    return "content";
                }

                @Override
                public OutputStream openTruncatedOutputStream(URI target) throws IOException {
                    throw new IOException("/data/user/0/secret/internal-stack-path");
                }

                @Override
                public String queryDisplayName(URI target) {
                    return null;
                }
            };
        try {
            NoteExportPlugin.executeMarkdownExport(
                Activity.RESULT_OK,
                URI.create("content://provider/doc/1"),
                "notes.md",
                "# Notes\n",
                failingAccess
            );
            fail("Expected stream IOException to reject export");
        } catch (NoteExportPlugin.ExportFailureException expected) {
            assertEquals(NoteExportPlugin.ERROR_EXPORT_FAILED, expected.code);
            assertFalse(expected.clientMessage.contains("/data/user/0"));
        }
    }
}
