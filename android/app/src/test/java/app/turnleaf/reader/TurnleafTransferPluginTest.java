package app.turnleaf.reader;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import android.annotation.SuppressLint;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.BufferedReader;
import java.io.File;
import java.io.FilterOutputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.stream.Stream;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

@SuppressLint("NewApi")
public class TurnleafTransferPluginTest {
    private static final byte[] REDIRECT_HTML_162 = (
        "<!doctype html>\n" +
        "<html><head><title>302 Found</title></head>" +
        "<body><center><h1>302 Found</h1></center>" +
        "<hr><center>kavita-reverse-proxy/1.0.0</center></body></html>\n"
    ).getBytes(StandardCharsets.UTF_8);

    private Path sandboxRoot;
    private File filesDir;
    private MiniHttpServer server;
    private String baseOrigin;

    private static final TurnleafTransferPlugin.ConnectionFactory CONNECTION_FACTORY = url ->
        (HttpURLConnection) url.openConnection();

    private final List<Integer> writeChunkSizes = Collections.synchronizedList(new ArrayList<>());

    private final TurnleafTransferPlugin.FileSystemAccess nioFileSystem =
        new TurnleafTransferPlugin.FileSystemAccess() {
            @Override
            public void assertNoSymlink(File path) throws IOException {
                if (Files.isSymbolicLink(path.toPath())) {
                    throw new IOException("Symbolic links are not allowed.");
                }
            }

            @Override
            public OutputStream openWriteNoFollow(File target) throws IOException {
                OutputStream raw = Files.newOutputStream(
                    target.toPath(),
                    StandardOpenOption.WRITE,
                    StandardOpenOption.CREATE,
                    StandardOpenOption.TRUNCATE_EXISTING,
                    LinkOption.NOFOLLOW_LINKS
                );
                return new FilterOutputStream(raw) {
                    @Override
                    public void write(byte[] buffer, int offset, int length) throws IOException {
                        writeChunkSizes.add(length);
                        out.write(buffer, offset, length);
                    }
                };
            }
        };

    @Before
    public void setUp() throws IOException {
        assertEquals(162, REDIRECT_HTML_162.length);
        sandboxRoot = Files.createTempDirectory("turnleaf-transfer-test-");
        filesDir = sandboxRoot.resolve("files").toFile();
        assertTrue(new File(filesDir, "books").mkdirs());
        assertTrue(new File(filesDir, "covers/server-1").mkdirs());

        server = new MiniHttpServer();
        baseOrigin = "http://127.0.0.1:" + server.getPort();
    }

    @After
    public void tearDown() throws IOException {
        if (server != null) {
            server.close();
        }
        if (sandboxRoot != null && Files.exists(sandboxRoot)) {
            try (Stream<Path> walk = Files.walk(sandboxRoot)) {
                walk
                    .sorted(Comparator.reverseOrder())
                    .forEach(path -> {
                        try {
                            Files.deleteIfExists(path);
                        } catch (IOException ignored) {}
                    });
            }
        }
    }

    @Test
    public void non2xxStatusesRejectWithStatusAndHeadersWithoutWritingDiskBytes() {
        int[] statuses = new int[] { 301, 302, 303, 304, 307, 308, 403, 503 };
        for (int status : statuses) {
            String route = "/status-" + status;
            server.register(route, reqHeaders -> {
                assertEquals("secret-key", reqHeaders.get("x-api-key"));
                Map<String, String> headers = new LinkedHashMap<>();
                headers.put("Location", "/redirected-" + status);
                byte[] body = status == 304 ? new byte[0] : REDIRECT_HTML_162;
                return new HttpReply(status, headers, body);
            });

            File target = new File(filesDir, "covers/server-1/" + status + ".img.partial");
            TurnleafTransferPlugin.DownloadRequest request =
                new TurnleafTransferPlugin.DownloadRequest(
                    baseOrigin + route,
                    target.toURI().toString(),
                    "GET",
                    Collections.singletonMap("x-api-key", "secret-key"),
                    true,
                    false,
                    5_000,
                    5_000,
                    TurnleafTransferPlugin.MAX_TRANSFER_BYTES
                );

            try {
                TurnleafTransferPlugin.executeDownload(
                    request,
                    filesDir,
                    CONNECTION_FACTORY,
                    nioFileSystem,
                    null
                );
                fail("Expected HTTP " + status + " to reject.");
            } catch (TurnleafTransferPlugin.TransferFailureException failure) {
                String expectedCode = status == 304
                    ? TurnleafTransferPlugin.ERROR_NOT_MODIFIED
                    : TurnleafTransferPlugin.ERROR_HTTP;
                assertEquals(expectedCode, failure.code);
                assertEquals(Integer.valueOf(status), failure.httpStatus);
                assertNotNull(failure.headers);
                String location = failure.headers.containsKey("Location")
                    ? failure.headers.get("Location")
                    : failure.headers.get("location");
                assertEquals("/redirected-" + status, location);
                assertFalse("No partial file may be created for HTTP " + status, target.exists());
            }
        }
    }

    @Test
    public void streams200PayloadIn8KiBChunksAndThrottlesProgressEvents() throws Exception {
        byte[] payload = new byte[TurnleafTransferPlugin.CHUNK_SIZE * 4 + 321];
        for (int index = 0; index < payload.length; index += 1) {
            payload[index] = (byte) ((index * 31) & 0xff);
        }

        server.register("/epub", reqHeaders -> {
            assertEquals("secret-key", reqHeaders.get("x-api-key"));
            Map<String, String> headers = new LinkedHashMap<>();
            headers.put("Content-Type", "application/epub+zip");
            return new HttpReply(200, headers, payload);
        });

        File target = new File(filesDir, "books/book-1.epub.partial");
        List<Long> progressBytes = new ArrayList<>();
        TurnleafTransferPlugin.DownloadRequest request = new TurnleafTransferPlugin.DownloadRequest(
            baseOrigin + "/epub",
            target.toURI().toString(),
            "GET",
            Collections.singletonMap("x-api-key", "secret-key"),
            true,
            true,
            5_000,
            5_000,
            TurnleafTransferPlugin.MAX_TRANSFER_BYTES
        );

        File written = TurnleafTransferPlugin.executeDownload(
            request,
            filesDir,
            CONNECTION_FACTORY,
            nioFileSystem,
            (bytes, contentLength, lengthComputable) -> {
                assertTrue(lengthComputable);
                assertEquals(payload.length, contentLength);
                progressBytes.add(bytes);
            }
        );

        assertEquals(target.getCanonicalFile(), written);
        assertArrayEquals(payload, Files.readAllBytes(written.toPath()));
        assertTrue(
            writeChunkSizes.stream().allMatch(size -> size <= TurnleafTransferPlugin.CHUNK_SIZE)
        );
        assertFalse(progressBytes.isEmpty());
        assertEquals(Long.valueOf(payload.length), progressBytes.get(progressBytes.size() - 1));
    }

    @Test
    public void rejectsSymlinksTraversalDisallowedHeadersAndSizeOverflowFailClosed()
        throws Exception {
        AtomicInteger hits = new AtomicInteger(0);
        server.register("/oversized", reqHeaders -> {
            hits.incrementAndGet();
            byte[] data = new byte[TurnleafTransferPlugin.CHUNK_SIZE * 3];
            return new HttpReply(200, Collections.emptyMap(), data);
        });

        // 1. Symlink directory under covers/
        Path outsideDir = sandboxRoot.resolve("outside");
        Files.createDirectories(outsideDir);
        Path symlinkNamespace = filesDir.toPath().resolve("covers/evil-link");
        Files.createSymbolicLink(symlinkNamespace, outsideDir);
        assertRejected(
            new TurnleafTransferPlugin.DownloadRequest(
                baseOrigin + "/oversized",
                symlinkNamespace.resolve("1.img.partial").toUri().toString(),
                "GET",
                Collections.singletonMap("x-api-key", "secret"),
                true,
                false,
                5_000,
                5_000,
                TurnleafTransferPlugin.MAX_TRANSFER_BYTES
            ),
            TurnleafTransferPlugin.ERROR_INVALID_PARAMETERS
        );

        // 2. Symlink leaf .partial file under books/
        Path outsideFile = outsideDir.resolve("target.bin");
        Files.write(outsideFile, "keep-intact".getBytes(StandardCharsets.UTF_8));
        Path symlinkLeaf = filesDir.toPath().resolve("books/evil.epub.partial");
        Files.createSymbolicLink(symlinkLeaf, outsideFile);
        assertRejected(
            new TurnleafTransferPlugin.DownloadRequest(
                baseOrigin + "/oversized",
                symlinkLeaf.toUri().toString(),
                "GET",
                Collections.singletonMap("x-api-key", "secret"),
                true,
                false,
                5_000,
                5_000,
                TurnleafTransferPlugin.MAX_TRANSFER_BYTES
            ),
            TurnleafTransferPlugin.ERROR_INVALID_PARAMETERS
        );
        assertEquals(
            "keep-intact",
            new String(Files.readAllBytes(outsideFile), StandardCharsets.UTF_8)
        );

        // 3. Non-.partial destination inside books/
        assertRejected(
            new TurnleafTransferPlugin.DownloadRequest(
                baseOrigin + "/oversized",
                new File(filesDir, "books/final.epub").toURI().toString(),
                "GET",
                Collections.singletonMap("x-api-key", "secret"),
                true,
                false,
                5_000,
                5_000,
                TurnleafTransferPlugin.MAX_TRANSFER_BYTES
            ),
            TurnleafTransferPlugin.ERROR_INVALID_PARAMETERS
        );

        // 4. Disallowed header & automatic redirects enabled
        File validPartial = new File(filesDir, "books/valid.epub.partial");
        assertRejected(
            new TurnleafTransferPlugin.DownloadRequest(
                baseOrigin + "/oversized",
                validPartial.toURI().toString(),
                "GET",
                Collections.singletonMap("Authorization", "Bearer nope"),
                true,
                false,
                5_000,
                5_000,
                TurnleafTransferPlugin.MAX_TRANSFER_BYTES
            ),
            TurnleafTransferPlugin.ERROR_INVALID_PARAMETERS
        );
        assertRejected(
            new TurnleafTransferPlugin.DownloadRequest(
                baseOrigin + "/oversized",
                validPartial.toURI().toString(),
                "GET",
                Collections.singletonMap("x-api-key", "secret"),
                false,
                false,
                5_000,
                5_000,
                TurnleafTransferPlugin.MAX_TRANSFER_BYTES
            ),
            TurnleafTransferPlugin.ERROR_INVALID_PARAMETERS
        );
        assertEquals(
            "Security checks must fail before opening network connections",
            0,
            hits.get()
        );

        // 5. Size ceiling overflow cleans up partial file
        assertRejected(
            new TurnleafTransferPlugin.DownloadRequest(
                baseOrigin + "/oversized",
                validPartial.toURI().toString(),
                "GET",
                Collections.singletonMap("x-api-key", "secret"),
                true,
                false,
                5_000,
                5_000,
                TurnleafTransferPlugin.CHUNK_SIZE * 2L
            ),
            TurnleafTransferPlugin.ERROR_GENERIC
        );
        assertFalse(validPartial.exists());
    }

    @Test
    public void declaresPermissionlessSingleTransferBackend() throws IOException {
        CapacitorPlugin transferAnnotation = TurnleafTransferPlugin.class.getAnnotation(
            CapacitorPlugin.class
        );
        assertNotNull(transferAnnotation);
        assertEquals("TurnleafTransfer", transferAnnotation.name());
        assertEquals(0, transferAnnotation.permissions().length);

        Path manifestPath = new File("src/main/AndroidManifest.xml").toPath();
        if (Files.exists(manifestPath)) {
            String manifest = new String(Files.readAllBytes(manifestPath), StandardCharsets.UTF_8);
            assertTrue(manifest.contains("android.permission.INTERNET"));
            assertFalse(manifest.contains("READ_EXTERNAL_STORAGE"));
            assertFalse(manifest.contains("WRITE_EXTERNAL_STORAGE"));
            assertFalse(manifest.contains("MANAGE_EXTERNAL_STORAGE"));
        }

        Path activityPath = new File("src/main/java/app/turnleaf/reader/MainActivity.java")
            .toPath();
        if (Files.exists(activityPath)) {
            String mainActivity = new String(
                Files.readAllBytes(activityPath),
                StandardCharsets.UTF_8
            );
            assertTrue(mainActivity.contains("registerPlugin(TurnleafTransferPlugin.class);"));
            assertTrue(mainActivity.contains("registerPlugin(NoteExportPlugin.class);"));
            assertFalse(mainActivity.contains("AppPrivateTransferPlugin"));
        }
    }

    private void assertRejected(
        TurnleafTransferPlugin.DownloadRequest request,
        String expectedErrorCode
    ) {
        try {
            TurnleafTransferPlugin.executeDownload(
                request,
                filesDir,
                CONNECTION_FACTORY,
                nioFileSystem,
                null
            );
            fail("Expected request to fail with " + expectedErrorCode);
        } catch (TurnleafTransferPlugin.TransferFailureException failure) {
            assertEquals(expectedErrorCode, failure.code);
        }
    }

    private interface RouteHandler {
        HttpReply handle(Map<String, String> headers);
    }

    private static final class HttpReply {
        final int status;
        final Map<String, String> headers;
        final byte[] body;

        HttpReply(int status, Map<String, String> headers, byte[] body) {
            this.status = status;
            this.headers = headers;
            this.body = body;
        }
    }

    private static final class MiniHttpServer {
        private final ServerSocket serverSocket;
        private final ExecutorService executor = Executors.newCachedThreadPool();
        private final Map<String, RouteHandler> routes = new ConcurrentHashMap<>();

        MiniHttpServer() throws IOException {
            serverSocket = new ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"));
            executor.execute(this::acceptLoop);
        }

        int getPort() {
            return serverSocket.getLocalPort();
        }

        void register(String path, RouteHandler handler) {
            routes.put(path, handler);
        }

        private void acceptLoop() {
            while (!serverSocket.isClosed()) {
                try {
                    Socket socket = serverSocket.accept();
                    executor.execute(() -> serve(socket));
                } catch (IOException ignored) {
                    return;
                }
            }
        }

        private void serve(Socket socket) {
            try (Socket client = socket) {
                BufferedReader reader = new BufferedReader(
                    new InputStreamReader(client.getInputStream(), StandardCharsets.ISO_8859_1)
                );
                String requestLine = reader.readLine();
                if (requestLine == null) return;
                String[] parts = requestLine.split(" ");
                String path = parts.length > 1 ? parts[1] : "/";
                Map<String, String> reqHeaders = new HashMap<>();
                String line;
                while ((line = reader.readLine()) != null && !line.isEmpty()) {
                    int colon = line.indexOf(':');
                    if (colon > 0) {
                        reqHeaders.put(
                            line.substring(0, colon).trim().toLowerCase(Locale.ROOT),
                            line.substring(colon + 1).trim()
                        );
                    }
                }
                RouteHandler handler = routes.get(path);
                HttpReply reply = handler != null
                    ? handler.handle(reqHeaders)
                    : new HttpReply(404, Collections.emptyMap(), new byte[0]);
                OutputStream out = client.getOutputStream();
                StringBuilder head = new StringBuilder();
                head.append("HTTP/1.1 ").append(reply.status).append(" Status\r\n");
                head.append("Connection: close\r\n");
                if (reply.status != 304) {
                    head.append("Content-Length: ").append(reply.body.length).append("\r\n");
                }
                for (Map.Entry<String, String> entry : reply.headers.entrySet()) {
                    head
                        .append(entry.getKey())
                        .append(": ")
                        .append(entry.getValue())
                        .append("\r\n");
                }
                head.append("\r\n");
                out.write(head.toString().getBytes(StandardCharsets.ISO_8859_1));
                if (reply.status != 304 && reply.body.length > 0) {
                    out.write(reply.body);
                }
                out.flush();
            } catch (IOException ignored) {}
        }

        void close() throws IOException {
            serverSocket.close();
            executor.shutdownNow();
        }
    }
}
