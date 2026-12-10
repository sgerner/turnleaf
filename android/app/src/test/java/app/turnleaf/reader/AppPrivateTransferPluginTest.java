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
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.BufferedReader;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.Closeable;
import java.io.File;
import java.io.FileDescriptor;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.InterruptedIOException;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import javax.xml.XMLConstants;
import javax.xml.parsers.DocumentBuilderFactory;
import org.junit.After;
import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;
import org.w3c.dom.Document;
import org.w3c.dom.Element;
import org.w3c.dom.NodeList;

public class AppPrivateTransferPluginTest {
    @Rule
    public final TemporaryFolder temporaryFolder = new TemporaryFolder();

    private File filesDir;
    private LocalHttpServer primaryServer;
    private LocalHttpServer foreignServer;

    private interface RouteHandler {
        HttpReply handle(String pathAndQuery, Map<String, String> requestHeaders);
    }

    private static final class HttpReply {
        final int status;
        final Map<String, String> headers;
        final byte[] body;
        final boolean omitContentLength;

        HttpReply(
            int status,
            Map<String, String> headers,
            byte[] body,
            boolean omitContentLength
        ) {
            this.status = status;
            this.headers = headers;
            this.body = body;
            this.omitContentLength = omitContentLength;
        }
    }

    private static final class LocalHttpServer implements Closeable {
        private final ServerSocket serverSocket;
        private final ExecutorService executor = Executors.newCachedThreadPool();
        private final Map<String, RouteHandler> routes = new ConcurrentHashMap<>();

        LocalHttpServer() throws IOException {
            serverSocket = new ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"));
            executor.execute(this::acceptLoop);
        }

        void on(String path, RouteHandler handler) {
            routes.put(path, handler);
        }

        int port() {
            return serverSocket.getLocalPort();
        }

        String origin() {
            return "http://127.0.0.1:" + port();
        }

        private void acceptLoop() {
            while (!serverSocket.isClosed()) {
                try {
                    Socket socket = serverSocket.accept();
                    executor.execute(() -> handleSocket(socket));
                } catch (IOException ignored) {
                    return;
                }
            }
        }

        private void handleSocket(Socket socket) {
            try (
                Socket client = socket;
                BufferedReader reader = new BufferedReader(
                    new InputStreamReader(client.getInputStream(), StandardCharsets.US_ASCII)
                );
                OutputStream out = client.getOutputStream()
            ) {
                String requestLine = reader.readLine();
                if (requestLine == null || requestLine.isEmpty()) {
                    return;
                }
                String[] parts = requestLine.split(" ");
                String target = parts.length > 1 ? parts[1] : "/";
                int queryIdx = target.indexOf('?');
                String pathOnly = queryIdx >= 0 ? target.substring(0, queryIdx) : target;

                Map<String, String> headers = new LinkedHashMap<>();
                String line;
                while ((line = reader.readLine()) != null && !line.isEmpty()) {
                    int colon = line.indexOf(':');
                    if (colon > 0) {
                        headers.put(
                            line.substring(0, colon).trim().toLowerCase(Locale.ROOT),
                            line.substring(colon + 1).trim()
                        );
                    }
                }

                RouteHandler handler = routes.get(pathOnly);
                HttpReply reply = handler != null
                    ? handler.handle(target, headers)
                    : new HttpReply(404, Collections.emptyMap(), new byte[0], false);

                StringBuilder head = new StringBuilder();
                head.append("HTTP/1.1 ").append(reply.status).append(" Test\r\n");
                head.append("Connection: close\r\n");
                if (!reply.omitContentLength) {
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
                out.write(head.toString().getBytes(StandardCharsets.US_ASCII));
                if (reply.body.length > 0) {
                    out.write(reply.body);
                }
                out.flush();
            } catch (IOException ignored) {
                // Client disconnected during error test.
            }
        }

        @Override
        public void close() {
            try {
                serverSocket.close();
            } catch (IOException ignored) {
                // Ignore close failure.
            }
            executor.shutdownNow();
        }
    }

    @Before
    public void setUp() throws IOException {
        filesDir = temporaryFolder.newFolder("files");
    }

    @After
    public void tearDown() {
        if (primaryServer != null) {
            primaryServer.close();
            primaryServer = null;
        }
        if (foreignServer != null) {
            foreignServer.close();
            foreignServer = null;
        }
    }

    @SuppressLint("NewApi")
    private static byte[] readBytes(File file) throws IOException {
        return Files.readAllBytes(file.toPath());
    }

    private static String readUtf8(File file) throws IOException {
        return new String(readBytes(file), StandardCharsets.UTF_8);
    }

    @SuppressLint("NewApi")
    private static void writeUtf8(File file, String content) throws IOException {
        Files.write(file.toPath(), content.getBytes(StandardCharsets.UTF_8));
    }

    @SuppressLint("NewApi")
    private static boolean isSymlink(File file) {
        return Files.isSymbolicLink(file.toPath());
    }

    @SuppressLint("NewApi")
    private static void deleteNoFollowIfExists(File file) throws IOException {
        if (Files.exists(file.toPath(), LinkOption.NOFOLLOW_LINKS)) {
            Files.delete(file.toPath());
        }
    }

    @SuppressLint("NewApi")
    private static void createSymlink(File link, File target) throws IOException {
        Files.createSymbolicLink(link.toPath(), target.toPath());
    }

    @SuppressLint("AuthLeak")
    private static String loopbackUserInfoUrl(String user, String password, int port, String path) {
        return "http://" + user + ":" + password + "@127.0.0.1:" + port + path;
    }

    @Test
    public void pluginAnnotationOmitsPermissionsAndManifestDeclaresOnlyInternet() throws Exception {
        CapacitorPlugin pluginAnnotation = AppPrivateTransferPlugin.class.getAnnotation(
            CapacitorPlugin.class
        );
        assertNotNull("Expected @CapacitorPlugin annotation", pluginAnnotation);
        assertEquals("AppPrivateTransfer", pluginAnnotation.name());
        assertEquals(
            "AppPrivateTransferPlugin must not declare runtime storage permissions",
            0,
            pluginAnnotation.permissions().length
        );

        File manifestFile = locateAndroidManifest();
        DocumentBuilderFactory factory = DocumentBuilderFactory.newInstance();
        factory.setFeature(XMLConstants.FEATURE_SECURE_PROCESSING, true);
        factory.setFeature("http://apache.org/xml/features/disallow-doctype-decl", true);
        Document document = factory.newDocumentBuilder().parse(manifestFile);

        List<String> permissions = new ArrayList<>();
        String[] tags = new String[] { "uses-permission", "uses-permission-sdk-23" };
        for (String tag : tags) {
            NodeList nodes = document.getElementsByTagName(tag);
            for (int index = 0; index < nodes.getLength(); index += 1) {
                Element element = (Element) nodes.item(index);
                permissions.add(element.getAttribute("android:name"));
            }
        }
        assertEquals(
            Collections.singletonList("android.permission.INTERNET"),
            permissions
        );

        File mainActivityFile = new File(
            manifestFile.getParentFile(),
            "java/app/turnleaf/reader/MainActivity.java"
        );
        String mainActivitySource = readUtf8(mainActivityFile);
        assertTrue(
            "MainActivity must register AppPrivateTransferPlugin",
            mainActivitySource.contains("registerPlugin(AppPrivateTransferPlugin.class);")
        );
    }

    @Test
    public void streamsDownloadIntoPrivateStorageAndEmitsCompletionProgress() throws Exception {
        StringBuilder repeated = new StringBuilder();
        for (int index = 0; index < 2048; index += 1) {
            repeated.append("turnleaf-private-epub-payload");
        }
        byte[] payload = repeated.toString().getBytes(StandardCharsets.UTF_8);
        AtomicReference<String> receivedApiKey = new AtomicReference<>();

        primaryServer = new LocalHttpServer();
        primaryServer.on(
            "/api/Download/chapter",
            (target, headers) -> {
                receivedApiKey.set(headers.get("x-api-key"));
                return new HttpReply(
                    200,
                    Collections.singletonMap("Content-Type", "application/epub+zip"),
                    payload,
                    false
                );
            }
        );

        String origin = primaryServer.origin();
        String url = origin + "/api/Download/chapter?chapterId=42";
        File target = new File(filesDir, "books/chapter-42.epub.partial");
        List<Long> reportedBytes = new ArrayList<>();
        List<Boolean> computableFlags = new ArrayList<>();

        File saved = AppPrivateTransferPlugin.downloadToPrivateFile(
            filesDir,
            url,
            target.toURI().toString(),
            origin,
            Collections.singletonMap("x-api-key", "secret-token"),
            5_000,
            5_000,
            true,
            AppPrivateTransferPlugin.MAX_DOWNLOAD_BYTES,
            (activeUrl, bytes, contentLength, lengthComputable) -> {
                assertEquals(url, activeUrl);
                assertEquals(payload.length, contentLength);
                reportedBytes.add(bytes);
                computableFlags.add(lengthComputable);
            }
        );

        assertEquals("secret-token", receivedApiKey.get());
        assertTrue(saved.isFile());
        assertArrayEquals(payload, readBytes(saved));
        assertFalse(reportedBytes.isEmpty());
        assertEquals(Long.valueOf(payload.length), reportedBytes.get(reportedBytes.size() - 1));
        assertTrue(computableFlags.get(computableFlags.size() - 1));
    }

    @Test
    public void returnsHttpAndConnectionTransferErrorCodesWithoutLeavingPartialFiles()
        throws Exception {
        primaryServer = new LocalHttpServer();
        primaryServer.on(
            "/error",
            (target, headers) -> new HttpReply(
                503,
                Collections.singletonMap("Retry-After", "2"),
                new byte[0],
                false
            )
        );

        String origin = primaryServer.origin();
        File partial = new File(filesDir, "books/retry.epub.partial");

        try {
            AppPrivateTransferPlugin.downloadToPrivateFile(
                filesDir,
                origin + "/error",
                partial.toURI().toString(),
                origin,
                Collections.singletonMap("x-api-key", "secret"),
                5_000,
                5_000,
                true,
                AppPrivateTransferPlugin.MAX_DOWNLOAD_BYTES,
                null
            );
            fail("Expected HTTP 503 TransferException");
        } catch (AppPrivateTransferPlugin.TransferException error) {
            assertEquals(AppPrivateTransferPlugin.CODE_HTTP_ERROR, error.code);
            assertEquals(Integer.valueOf(503), error.httpStatus);
            assertNotNull(error.headers);
            assertFalse(partial.exists());
        }

        primaryServer.close();
        primaryServer = null;

        try {
            AppPrivateTransferPlugin.downloadToPrivateFile(
                filesDir,
                origin + "/error",
                partial.toURI().toString(),
                origin,
                Collections.singletonMap("x-api-key", "secret"),
                1_000,
                1_000,
                true,
                AppPrivateTransferPlugin.MAX_DOWNLOAD_BYTES,
                null
            );
            fail("Expected connection error when server is closed");
        } catch (AppPrivateTransferPlugin.TransferException error) {
            assertEquals(AppPrivateTransferPlugin.CODE_CONNECTION_ERROR, error.code);
            assertNull(error.httpStatus);
            assertFalse(partial.exists());
        }
    }

    @Test
    public void enforcesSameOriginRedirectsAndBlocksCrossOriginLeakageOfApiKey() throws Exception {
        AtomicInteger foreignHits = new AtomicInteger(0);
        AtomicInteger foreignAuthHeaders = new AtomicInteger(0);
        foreignServer = new LocalHttpServer();
        foreignServer.on(
            "/steal",
            (target, headers) -> {
                foreignHits.incrementAndGet();
                if (headers.get("x-api-key") != null) {
                    foreignAuthHeaders.incrementAndGet();
                }
                return new HttpReply(200, Collections.emptyMap(), new byte[] { 1, 2 }, false);
            }
        );
        String foreignOrigin = foreignServer.origin();

        primaryServer = new LocalHttpServer();
        primaryServer.on(
            "/same-origin-start",
            (target, headers) -> new HttpReply(
                302,
                Collections.singletonMap("Location", "/same-origin-final"),
                new byte[0],
                false
            )
        );
        primaryServer.on(
            "/same-origin-final",
            (target, headers) -> {
                assertEquals("secret-key", headers.get("x-api-key"));
                return new HttpReply(
                    200,
                    Collections.emptyMap(),
                    "ok-cover".getBytes(StandardCharsets.UTF_8),
                    false
                );
            }
        );
        primaryServer.on(
            "/cross-origin-redirect",
            (target, headers) -> new HttpReply(
                302,
                Collections.singletonMap("Location", foreignOrigin + "/steal"),
                new byte[0],
                false
            )
        );
        String origin = primaryServer.origin();

        // With disableRedirects=true, returns OS-PLUG-FLTR-0010 + Location for JS hop validation.
        try {
            AppPrivateTransferPlugin.downloadToPrivateFile(
                filesDir,
                origin + "/same-origin-start",
                "covers/default/1.img.partial",
                origin,
                Collections.singletonMap("x-api-key", "secret-key"),
                5_000,
                5_000,
                true,
                AppPrivateTransferPlugin.MAX_DOWNLOAD_BYTES,
                null
            );
            fail("Expected 302 HTTP error when disableRedirects is true");
        } catch (AppPrivateTransferPlugin.TransferException error) {
            assertEquals(AppPrivateTransferPlugin.CODE_HTTP_ERROR, error.code);
            assertEquals(Integer.valueOf(302), error.httpStatus);
        }

        // With disableRedirects=false, follows validated same-origin redirect.
        File followed = AppPrivateTransferPlugin.downloadToPrivateFile(
            filesDir,
            origin + "/same-origin-start",
            "covers/default/1.img.partial",
            origin,
            Collections.singletonMap("x-api-key", "secret-key"),
            5_000,
            5_000,
            false,
            AppPrivateTransferPlugin.MAX_DOWNLOAD_BYTES,
            null
        );
        assertEquals("ok-cover", readUtf8(followed));

        // Cross-origin redirect is blocked before sending any request or x-api-key to foreign host.
        try {
            AppPrivateTransferPlugin.downloadToPrivateFile(
                filesDir,
                origin + "/cross-origin-redirect",
                "covers/default/2.img.partial",
                origin,
                Collections.singletonMap("x-api-key", "secret-key"),
                5_000,
                5_000,
                false,
                AppPrivateTransferPlugin.MAX_DOWNLOAD_BYTES,
                null
            );
            fail("Expected cross-origin redirect to be rejected");
        } catch (AppPrivateTransferPlugin.TransferException error) {
            assertNull(error.getMessage());
            assertTrue(error.userMessage().contains("redirected to a different server"));
        }

        assertEquals(0, foreignHits.get());
        assertEquals(0, foreignAuthHeaders.get());

        // HTTPS-to-HTTP downgrade, HTTP-to-HTTPS switch, credentials, backslash authorities, and sensitive query parameters are rejected.
        AppPrivateTransferPlugin.ValidatedHttpUrl httpsStart =
            AppPrivateTransferPlugin.validateTransferUri(
                "https://books.example.com/download",
                "https://books.example.com"
            );
        try {
            AppPrivateTransferPlugin.resolveRedirectUri(
                httpsStart,
                "https://books.example.com:443",
                302,
                "http://books.example.com/download"
            );
            fail("Expected HTTPS downgrade rejection");
        } catch (AppPrivateTransferPlugin.TransferException error) {
            assertNull(error.getMessage());
            assertTrue(error.userMessage().contains("HTTPS to insecure HTTP"));
        }

        AppPrivateTransferPlugin.ValidatedHttpUrl httpStart =
            AppPrivateTransferPlugin.validateTransferUri(
                "http://books.example.com/download",
                "http://books.example.com"
            );
        try {
            AppPrivateTransferPlugin.resolveRedirectUri(
                httpStart,
                "http://books.example.com:80",
                302,
                "https://books.example.com/download"
            );
            fail("Expected HTTP-to-HTTPS switch rejection");
        } catch (AppPrivateTransferPlugin.TransferException error) {
            assertNull(error.getMessage());
            assertTrue(error.userMessage().contains("HTTP to HTTPS"));
        }

        try {
            AppPrivateTransferPlugin.resolveRedirectUri(
                httpsStart,
                "https://books.example.com:443",
                302,
                "/download?api_key=leaked"
            );
            fail("Expected sensitive query parameter rejection");
        } catch (AppPrivateTransferPlugin.TransferException error) {
            assertNull(error.getMessage());
            assertTrue(error.userMessage().contains("different server"));
        }
    }

    @Test
    public void acceptsLanUnderscoreDigitTldAndIpv6HostsAndPreservesBracketedTwoHopRedirects()
        throws Exception {
        String[][] validHosts = new String[][] {
            { "http://kavita_server:5000", "http://kavita_server:5000" },
            { "http://my_nas.local:5000", "http://my_nas.local:5000" },
            { "https://books_home.example.com", "https://books_home.example.com:443" },
            { "http://kavita.5g:5000", "http://kavita.5g:5000" },
            { "http://192.168.1.42:5000", "http://192.168.1.42:5000" },
            { "http://[::1]:5000", "http://[::1]:5000" },
            { "https://[2001:db8::1]", "https://[2001:db8::1]:443" },
        };
        for (String[] entry : validHosts) {
            String baseOrigin = entry[0];
            String expectedOriginKey = entry[1];
            AppPrivateTransferPlugin.ValidatedHttpUrl initial =
                AppPrivateTransferPlugin.validateTransferUri(
                    baseOrigin + "/api/Download/chapter?chapterId=7",
                    baseOrigin
                );
            assertEquals(expectedOriginKey, initial.originKey);

            AppPrivateTransferPlugin.ValidatedHttpUrl hopTwo =
                AppPrivateTransferPlugin.resolveRedirectUri(
                    initial,
                    initial.originKey,
                    302,
                    "/cdn/Book%20[Vol.1].epub?edition={abc-123}&filter=a|b^c"
                );
            assertEquals(expectedOriginKey, hopTwo.originKey);
            assertEquals("/cdn/Book%20[Vol.1].epub", hopTwo.rawPath);
            assertEquals("edition={abc-123}&filter=a|b^c", hopTwo.rawQuery);
            assertEquals(
                baseOrigin + "/cdn/Book%20[Vol.1].epub?edition={abc-123}&filter=a|b^c",
                hopTwo.urlString
            );

            AppPrivateTransferPlugin.ValidatedHttpUrl authorHop =
                AppPrivateTransferPlugin.resolveRedirectUri(
                    initial,
                    initial.originKey,
                    307,
                    "/cdn/[Author]%20Title.epub?edition={abc-123}"
                );
            assertEquals("/cdn/[Author]%20Title.epub", authorHop.rawPath);
            assertEquals("edition={abc-123}", authorHop.rawQuery);
        }

        // Real two-hop socket transfers preserve exact bracket, brace, pipe, and caret bytes.
        List<String> observedTargets = Collections.synchronizedList(new ArrayList<>());
        primaryServer = new LocalHttpServer();
        primaryServer.on(
            "/api/Download/chapter",
            (target, headers) -> {
                observedTargets.add(target);
                assertEquals("secret-key", headers.get("x-api-key"));
                String location = target.contains("author=1")
                    ? "/cdn/[Author]%20Title.epub?tag=a|b^c&edition={abc-123}"
                    : "/cdn/Book%20[Vol.1].epub?edition={abc-123}";
                return new HttpReply(
                    302,
                    Collections.singletonMap("Location", location),
                    new byte[0],
                    false
                );
            }
        );
        primaryServer.on(
            "/cdn/Book%20[Vol.1].epub",
            (target, headers) -> {
                observedTargets.add(target);
                assertEquals("secret-key", headers.get("x-api-key"));
                assertEquals("/cdn/Book%20[Vol.1].epub?edition={abc-123}", target);
                return new HttpReply(
                    200,
                    Collections.singletonMap("Content-Type", "application/epub+zip"),
                    "vol-1-epub".getBytes(StandardCharsets.UTF_8),
                    false
                );
            }
        );
        primaryServer.on(
            "/cdn/[Author]%20Title.epub",
            (target, headers) -> {
                observedTargets.add(target);
                assertEquals("secret-key", headers.get("x-api-key"));
                assertEquals("/cdn/[Author]%20Title.epub?tag=a|b^c&edition={abc-123}", target);
                return new HttpReply(
                    200,
                    Collections.singletonMap("Content-Type", "application/epub+zip"),
                    "author-title-epub".getBytes(StandardCharsets.UTF_8),
                    false
                );
            }
        );
        String origin = primaryServer.origin();

        // 1) Native redirect follow (disableRedirects=false) for [Vol.1].epub?edition={abc-123}
        File volSaved = AppPrivateTransferPlugin.downloadToPrivateFile(
            filesDir,
            origin + "/api/Download/chapter?chapterId=1",
            "books/vol1.epub.partial",
            origin,
            Collections.singletonMap("x-api-key", "secret-key"),
            5_000,
            5_000,
            false,
            AppPrivateTransferPlugin.MAX_DOWNLOAD_BYTES,
            null
        );
        assertEquals("vol-1-epub", readUtf8(volSaved));

        // 2) Hop-by-hop JS redirect flow (disableRedirects=true on hop 1, WHATWG-serialized hop 2)
        String redirectedLocation = null;
        try {
            AppPrivateTransferPlugin.downloadToPrivateFile(
                filesDir,
                origin + "/api/Download/chapter?chapterId=2&author=1",
                "books/author.epub.partial",
                origin,
                Collections.singletonMap("x-api-key", "secret-key"),
                5_000,
                5_000,
                true,
                AppPrivateTransferPlugin.MAX_DOWNLOAD_BYTES,
                null
            );
            fail("Expected 302 HTTP status on hop 1 with disableRedirects=true");
        } catch (AppPrivateTransferPlugin.TransferException hopOneRedirect) {
            assertEquals(AppPrivateTransferPlugin.CODE_HTTP_ERROR, hopOneRedirect.code);
            assertEquals(Integer.valueOf(302), hopOneRedirect.httpStatus);
            redirectedLocation = hopOneRedirect.headers.get("Location");
            if (redirectedLocation == null) {
                redirectedLocation = hopOneRedirect.headers.get("location");
            }
        }
        assertEquals("/cdn/[Author]%20Title.epub?tag=a|b^c&edition={abc-123}", redirectedLocation);

        File authorSaved = AppPrivateTransferPlugin.downloadToPrivateFile(
            filesDir,
            origin + redirectedLocation,
            "books/author.epub.partial",
            origin,
            Collections.singletonMap("x-api-key", "secret-key"),
            5_000,
            5_000,
            true,
            AppPrivateTransferPlugin.MAX_DOWNLOAD_BYTES,
            null
        );
        assertEquals("author-title-epub", readUtf8(authorSaved));
        assertEquals(4, observedTargets.size());
    }

    @Test
    public void blocksCrossOriginUnderscoreHostsCredentialsBackslashesFragmentsAndAuthQueriesWithZeroForeignHits()
        throws Exception {
        AtomicInteger foreignHits = new AtomicInteger(0);
        AtomicInteger foreignAuthHeaders = new AtomicInteger(0);
        foreignServer = new LocalHttpServer();
        foreignServer.on(
            "/steal",
            (target, headers) -> {
                foreignHits.incrementAndGet();
                if (headers.get("x-api-key") != null) {
                    foreignAuthHeaders.incrementAndGet();
                }
                return new HttpReply(200, Collections.emptyMap(), new byte[] { 9 }, false);
            }
        );
        int foreignPort = foreignServer.port();

        primaryServer = new LocalHttpServer();
        String origin = primaryServer.origin();
        Map<String, String> redirectVectors = new LinkedHashMap<>();
        redirectVectors.put("/redir-underscore", "http://foreign_nas:" + foreignPort + "/steal");
        redirectVectors.put("/redir-https-switch", "https://127.0.0.1:" + foreignPort + "/steal");
        redirectVectors.put(
            "/redir-userinfo",
            loopbackUserInfoUrl("reader", "secret", foreignPort, "/steal")
        );
        redirectVectors.put(
            "/redir-backslash-authority",
            origin + "\\@127.0.0.1:" + foreignPort + "/steal"
        );
        redirectVectors.put("/redir-backslash-relative", "/\\127.0.0.1:" + foreignPort + "/steal");
        redirectVectors.put("/redir-auth-query", "/steal?x-api-key=leaked");
        redirectVectors.put("/redir-encoded-auth-query", "/steal?access%5Ftoken=leaked");
        redirectVectors.put("/redir-fragment", "/same#fragment");
        for (Map.Entry<String, String> vector : redirectVectors.entrySet()) {
            final String location = vector.getValue();
            primaryServer.on(
                vector.getKey(),
                (target, headers) -> new HttpReply(
                    302,
                    Collections.singletonMap("Location", location),
                    new byte[0],
                    false
                )
            );
        }

        for (String route : redirectVectors.keySet()) {
            File target = new File(filesDir, "books/blocked.epub.partial");
            try {
                AppPrivateTransferPlugin.downloadToPrivateFile(
                    filesDir,
                    origin + route,
                    target.toURI().toString(),
                    origin,
                    Collections.singletonMap("x-api-key", "secret-key"),
                    5_000,
                    5_000,
                    false,
                    AppPrivateTransferPlugin.MAX_DOWNLOAD_BYTES,
                    null
                );
                fail("Expected redirect vector to be blocked: " + route);
            } catch (AppPrivateTransferPlugin.TransferException error) {
                assertEquals(AppPrivateTransferPlugin.CODE_GENERIC_ERROR, error.code);
                assertFalse(target.exists());
            }
        }

        // Direct malformed/hostile URLs fail validation with OS-PLUG-FLTR-0005 before any socket hit.
        String[] invalidUrls = new String[] {
            loopbackUserInfoUrl("user", "pass", foreignPort, "/steal"),
            "http://@127.0.0.1:" + foreignPort + "/steal",
            "http://127.0.0.1:" + primaryServer.port() + "\\@127.0.0.1:" + foreignPort + "/steal",
            "http://127.0.0.1:" + foreignPort + "/steal#fragment",
            "http://127.0.0.1:" + foreignPort + "/steal with-space",
            "http://127.0.0.1:" + foreignPort + "/steal\r\ninjected",
            "http://[fe80::1%25wlan0]:5000/api/Download/chapter",
            "http://[fe80::1%wlan0]:5000/api/Download/chapter",
            "http://kavita_server:0/api/Download/chapter",
            "http://kavita_server:65536/api/Download/chapter",
            "http://kavita_server:/api/Download/chapter",
            "http://kavita_server:080/api/Download/chapter",
            "http://0177.0.0.1:5000/api/Download/chapter",
            "http:/kavita_server/api/Download/chapter",
        };
        for (String invalidUrl : invalidUrls) {
            try {
                AppPrivateTransferPlugin.downloadToPrivateFile(
                    filesDir,
                    invalidUrl,
                    "books/invalid.epub.partial",
                    null,
                    Collections.singletonMap("x-api-key", "secret-key"),
                    5_000,
                    5_000,
                    true,
                    AppPrivateTransferPlugin.MAX_DOWNLOAD_BYTES,
                    null
                );
                fail("Expected OS-PLUG-FLTR-0005 rejection for: " + invalidUrl);
            } catch (AppPrivateTransferPlugin.TransferException error) {
                assertEquals(AppPrivateTransferPlugin.CODE_INVALID_URL, error.code);
            }
        }

        // Direct cross-origin underscore hosts, HTTPS downgrades, HTTP-to-HTTPS switches, and auth queries fail before socket connect.
        try {
            AppPrivateTransferPlugin.validateTransferUri(
                "http://kavita_two:5000/api/Download/chapter",
                "http://kavita_one:5000"
            );
            fail("Expected cross-origin underscore host rejection");
        } catch (AppPrivateTransferPlugin.TransferException error) {
            assertTrue(error.userMessage().contains("different server"));
        }

        try {
            AppPrivateTransferPlugin.validateTransferUri(
                "http://kavita_server:5000/api/Download/chapter",
                "https://kavita_server:5000"
            );
            fail("Expected HTTPS downgrade rejection");
        } catch (AppPrivateTransferPlugin.TransferException error) {
            assertTrue(error.userMessage().contains("HTTPS to insecure HTTP"));
        }

        try {
            AppPrivateTransferPlugin.validateTransferUri(
                "https://kavita_server:5000/api/Download/chapter",
                "http://kavita_server:5000"
            );
            fail("Expected HTTP-to-HTTPS switch rejection");
        } catch (AppPrivateTransferPlugin.TransferException error) {
            assertTrue(error.userMessage().contains("HTTP to HTTPS"));
        }

        String[] authKeys = new String[] {
            "api_key",
            "apiKey",
            "x-api-key",
            "authorization",
            "auth",
            "access_token",
            "refresh-token",
            "token",
            "password",
            "secret",
        };
        for (String authKey : authKeys) {
            try {
                AppPrivateTransferPlugin.validateTransferUri(
                    "http://kavita_server:5000/api/Download/chapter?" + authKey + "=leaked",
                    "http://kavita_server:5000"
                );
                fail("Expected sensitive auth query rejection for: " + authKey);
            } catch (AppPrivateTransferPlugin.TransferException error) {
                assertTrue(error.userMessage().contains("different server"));
            }
        }

        assertEquals(0, foreignHits.get());
        assertEquals(0, foreignAuthHeaders.get());
    }

    @Test
    public void streamsThroughPosixNoFollowOpsWithShortWritesInterruptsAndSingleClose()
        throws Exception {
        StringBuilder repeated = new StringBuilder();
        for (int index = 0; index < 1500; index += 1) {
            repeated.append("posix-nofollow-segment-").append(index).append(';');
        }
        byte[] payload = repeated.toString().getBytes(StandardCharsets.UTF_8);

        primaryServer = new LocalHttpServer();
        primaryServer.on(
            "/api/Image/series-cover",
            (target, headers) -> new HttpReply(
                200,
                Collections.singletonMap("Content-Type", "image/png"),
                payload,
                false
            )
        );
        primaryServer.on(
            "/api/Image/oversized-cover",
            (target, headers) -> new HttpReply(
                200,
                Collections.singletonMap("Content-Type", "image/png"),
                payload,
                true
            )
        );
        String origin = primaryServer.origin();

        final class TrackedPosixOps implements AppPrivateTransferPlugin.PosixFileOps {
            final Map<FileDescriptor, RandomAccessFile> openFiles = new ConcurrentHashMap<>();
            final AtomicInteger openCount = new AtomicInteger(0);
            final AtomicInteger closeCount = new AtomicInteger(0);
            final AtomicInteger writeCalls = new AtomicInteger(0);
            volatile boolean regularFile = true;
            volatile boolean failAfterFirstWrite = false;

            @Override
            public boolean isSymbolicLink(String path) {
                return isSymlink(new File(path));
            }

            @Override
            public FileDescriptor openWriteNoFollow(String path, int mode)
                throws AppPrivateTransferPlugin.TransferException {
                assertEquals(AppPrivateTransferPlugin.PRIVATE_FILE_MODE, mode);
                File target = new File(path);
                if (isSymlink(target)) {
                    throw new AppPrivateTransferPlugin.TransferException(
                        AppPrivateTransferPlugin.TransferFailure.OPEN_TARGET_FAILED
                    );
                }
                try {
                    deleteNoFollowIfExists(target);
                    RandomAccessFile raf = new RandomAccessFile(target, "rw");
                    FileDescriptor fd = new FileDescriptor();
                    openFiles.put(fd, raf);
                    openCount.incrementAndGet();
                    return fd;
                } catch (IOException error) {
                    throw new AppPrivateTransferPlugin.TransferException(
                        AppPrivateTransferPlugin.TransferFailure.OPEN_TARGET_FAILED
                    );
                }
            }

            @Override
            public boolean isRegularFile(FileDescriptor fd) {
                assertTrue("Expected open descriptor during fstat check", openFiles.containsKey(fd));
                return regularFile;
            }

            @Override
            public int write(FileDescriptor fd, byte[] buffer, int offset, int byteCount)
                throws IOException {
                RandomAccessFile raf = openFiles.get(fd);
                assertNotNull("Write attempted on closed or unknown FileDescriptor", raf);
                int callNumber = writeCalls.incrementAndGet();
                if (failAfterFirstWrite && callNumber > 1) {
                    throw new IOException("Simulated mid-stream disk full");
                }
                int chunk = Math.min(byteCount, 1021);
                if (callNumber % 3 == 0) {
                    int partial = Math.max(1, chunk / 2);
                    raf.write(buffer, offset, partial);
                    InterruptedIOException interrupted = new InterruptedIOException(
                        "Simulated EINTR after partial write"
                    );
                    interrupted.bytesTransferred = partial;
                    throw interrupted;
                }
                raf.write(buffer, offset, chunk);
                return chunk;
            }

            @Override
            public void close(FileDescriptor fd) throws IOException {
                RandomAccessFile raf = openFiles.remove(fd);
                if (raf == null) {
                    fail("PosixFileOps.close called more than once on the same FileDescriptor (fdsan violation)");
                }
                closeCount.incrementAndGet();
                raf.close();
            }
        }

        TrackedPosixOps posixOps = new TrackedPosixOps();
        String coverUrl = origin + "/api/Image/series-cover?seriesId=1";
        File target = new File(filesDir, "covers/primary/1.img.partial");
        List<Long> reportedBytes = new ArrayList<>();
        List<Boolean> computableFlags = new ArrayList<>();
        File saved = AppPrivateTransferPlugin.downloadToPrivateFile(
            filesDir,
            coverUrl,
            target.toURI().toString(),
            origin,
            Collections.singletonMap("x-api-key", "secret"),
            5_000,
            5_000,
            true,
            AppPrivateTransferPlugin.MAX_DOWNLOAD_BYTES,
            posixOps,
            (activeUrl, bytes, contentLength, lengthComputable) -> {
                assertEquals(coverUrl, activeUrl);
                assertEquals(payload.length, contentLength);
                reportedBytes.add(bytes);
                computableFlags.add(lengthComputable);
            }
        );

        assertEquals(1, posixOps.openCount.get());
        assertEquals(1, posixOps.closeCount.get());
        assertTrue(posixOps.openFiles.isEmpty());
        assertTrue(posixOps.writeCalls.get() > 4);
        assertArrayEquals(payload, readBytes(saved));
        assertTrue(reportedBytes.size() >= 2);
        assertTrue(reportedBytes.get(0) > 0L && reportedBytes.get(0) < payload.length);
        assertEquals(Long.valueOf(payload.length), reportedBytes.get(reportedBytes.size() - 1));
        assertFalse(computableFlags.contains(Boolean.FALSE));

        // Symlink inside parent chain or leaf is rejected via PosixFileOps.isSymbolicLink.
        File outside = new File(temporaryFolder.newFolder("outside-posix"), "target.bin");
        writeUtf8(outside, "outside");
        File symlinkLeaf = new File(filesDir, "covers/primary/symlink.img.partial");
        createSymlink(symlinkLeaf, outside);
        try {
            AppPrivateTransferPlugin.downloadToPrivateFile(
                filesDir,
                origin + "/api/Image/series-cover?seriesId=1",
                symlinkLeaf.toURI().toString(),
                origin,
                Collections.singletonMap("x-api-key", "secret"),
                5_000,
                5_000,
                true,
                AppPrivateTransferPlugin.MAX_DOWNLOAD_BYTES,
                posixOps,
                null
            );
            fail("Expected symlink leaf rejection under PosixFileOps");
        } catch (AppPrivateTransferPlugin.TransferException error) {
            assertEquals(AppPrivateTransferPlugin.CODE_PERMISSION_DENIED, error.code);
            assertEquals(1, posixOps.openCount.get());
        }

        // Non-regular file descriptor closes once and removes partial file.
        posixOps.regularFile = false;
        File nonRegularTarget = new File(filesDir, "covers/primary/fifo.img.partial");
        try {
            AppPrivateTransferPlugin.downloadToPrivateFile(
                filesDir,
                origin + "/api/Image/series-cover?seriesId=1",
                nonRegularTarget.toURI().toString(),
                origin,
                Collections.singletonMap("x-api-key", "secret"),
                5_000,
                5_000,
                true,
                AppPrivateTransferPlugin.MAX_DOWNLOAD_BYTES,
                posixOps,
                null
            );
            fail("Expected non-regular file rejection");
        } catch (AppPrivateTransferPlugin.TransferException error) {
            assertEquals(AppPrivateTransferPlugin.CODE_PERMISSION_DENIED, error.code);
            assertEquals(2, posixOps.openCount.get());
            assertEquals(2, posixOps.closeCount.get());
            assertTrue(posixOps.openFiles.isEmpty());
            assertFalse(nonRegularTarget.exists());
        }

        // Mid-stream write failure closes descriptor once and deletes incomplete partial file.
        posixOps.regularFile = true;
        posixOps.failAfterFirstWrite = true;
        posixOps.writeCalls.set(0);
        File failedWriteTarget = new File(filesDir, "covers/primary/interrupted.img.partial");
        try {
            AppPrivateTransferPlugin.downloadToPrivateFile(
                filesDir,
                origin + "/api/Image/series-cover?seriesId=1",
                failedWriteTarget.toURI().toString(),
                origin,
                Collections.singletonMap("x-api-key", "secret"),
                5_000,
                5_000,
                true,
                AppPrivateTransferPlugin.MAX_DOWNLOAD_BYTES,
                posixOps,
                null
            );
            fail("Expected mid-stream write failure");
        } catch (AppPrivateTransferPlugin.TransferException error) {
            assertEquals(AppPrivateTransferPlugin.CODE_CONNECTION_ERROR, error.code);
            assertEquals(3, posixOps.openCount.get());
            assertEquals(3, posixOps.closeCount.get());
            assertTrue(posixOps.openFiles.isEmpty());
            assertFalse(failedWriteTarget.exists());
        }

        // Mid-stream maxDownloadBytes overflow closes descriptor once and deletes partial file.
        posixOps.failAfterFirstWrite = false;
        posixOps.writeCalls.set(0);
        List<Long> overflowProgressBytes = new ArrayList<>();
        List<Boolean> overflowComputableFlags = new ArrayList<>();
        long posixCeiling = AppPrivateTransferPlugin.STREAM_BUFFER_BYTES + 512L;
        File oversizedTarget = new File(filesDir, "covers/primary/oversized.img.partial");
        try {
            AppPrivateTransferPlugin.downloadToPrivateFile(
                filesDir,
                origin + "/api/Image/oversized-cover",
                oversizedTarget.toURI().toString(),
                origin,
                Collections.singletonMap("x-api-key", "secret"),
                5_000,
                5_000,
                true,
                posixCeiling,
                posixOps,
                (activeUrl, bytes, contentLength, lengthComputable) -> {
                    assertEquals(-1L, contentLength);
                    overflowProgressBytes.add(bytes);
                    overflowComputableFlags.add(lengthComputable);
                }
            );
            fail("Expected mid-stream download ceiling enforcement under PosixFileOps");
        } catch (AppPrivateTransferPlugin.TransferException error) {
            assertEquals(
                AppPrivateTransferPlugin.TransferFailure.DOWNLOAD_TOO_LARGE,
                error.failure
            );
            assertEquals(AppPrivateTransferPlugin.CODE_GENERIC_ERROR, error.code);
            assertEquals(4, posixOps.openCount.get());
            assertEquals(4, posixOps.closeCount.get());
            assertTrue(posixOps.openFiles.isEmpty());
            assertTrue(posixOps.writeCalls.get() > 0);
            assertFalse(oversizedTarget.exists());
            assertFalse(overflowProgressBytes.isEmpty());
            assertTrue(
                overflowProgressBytes.get(overflowProgressBytes.size() - 1) <= posixCeiling
            );
            assertFalse(overflowComputableFlags.contains(Boolean.TRUE));
        }
    }

    @Test
    public void rejectsPathsOutsidePrivateStorageAndSymlinks() throws Exception {
        File cacheDir = temporaryFolder.newFolder("cache");
        File outsideFile = new File(cacheDir, "outside.epub");
        writeUtf8(outsideFile, "outside");

        File insideResolved = AppPrivateTransferPlugin.resolvePrivateTargetFile(
            filesDir,
            new File(filesDir, "books/valid.epub.partial").toURI().toString()
        );
        assertTrue(
            insideResolved.getCanonicalPath().startsWith(filesDir.getCanonicalPath() + File.separator)
        );

        String[] invalidPaths = new String[] {
            "../cache/outside.epub",
            "books/../../cache/outside.epub",
            filesDir.getAbsolutePath(),
            filesDir.toURI().toString(),
            outsideFile.getAbsolutePath(),
            outsideFile.toURI().toString(),
            "content://com.android.externalstorage.documents/document/primary%3ADownload%2Fbook.epub",
            "books\\windows.epub",
        };
        for (String invalidPath : invalidPaths) {
            try {
                AppPrivateTransferPlugin.resolvePrivateTargetFile(filesDir, invalidPath);
                fail("Expected path confinement rejection for: " + invalidPath);
            } catch (AppPrivateTransferPlugin.TransferException expected) {
                // Expected rejection.
            }
        }

        File booksDir = new File(filesDir, "books");
        assertTrue(booksDir.mkdirs());
        File symlinkPath = new File(booksDir, "symlink.epub.partial");
        createSymlink(symlinkPath, outsideFile);

        try {
            AppPrivateTransferPlugin.resolvePrivateTargetFile(
                filesDir,
                symlinkPath.toURI().toString()
            );
            fail("Expected symbolic link inside filesDir to be rejected");
        } catch (AppPrivateTransferPlugin.TransferException error) {
            assertEquals(AppPrivateTransferPlugin.CODE_PERMISSION_DENIED, error.code);
        }
    }

    @Test
    public void enforcesHeaderAllowlistAndDownloadCeiling() throws Exception {
        Map<String, String> badHeader = new LinkedHashMap<>();
        badHeader.put("Cookie", "session=bad");
        try {
            AppPrivateTransferPlugin.validateHeaders(badHeader);
            fail("Expected disallowed header rejection");
        } catch (AppPrivateTransferPlugin.TransferException error) {
            assertEquals(AppPrivateTransferPlugin.CODE_INVALID_PARAMETERS, error.code);
        }

        Map<String, String> crlfHeader = new LinkedHashMap<>();
        crlfHeader.put("x-api-key", "secret\r\nX-Injected: 1");
        try {
            AppPrivateTransferPlugin.validateHeaders(crlfHeader);
            fail("Expected CRLF header rejection");
        } catch (AppPrivateTransferPlugin.TransferException error) {
            assertEquals(AppPrivateTransferPlugin.CODE_INVALID_PARAMETERS, error.code);
        }

        primaryServer = new LocalHttpServer();
        primaryServer.on(
            "/oversized",
            (target, headers) -> new HttpReply(200, Collections.emptyMap(), new byte[2048], true)
        );
        String origin = primaryServer.origin();
        File partial = new File(filesDir, "books/oversized.epub.partial");

        try {
            AppPrivateTransferPlugin.downloadToPrivateFile(
                filesDir,
                origin + "/oversized",
                partial.toURI().toString(),
                origin,
                Collections.emptyMap(),
                5_000,
                5_000,
                true,
                512L,
                null
            );
            fail("Expected download ceiling enforcement");
        } catch (AppPrivateTransferPlugin.TransferException error) {
            assertEquals(AppPrivateTransferPlugin.CODE_GENERIC_ERROR, error.code);
            assertFalse(partial.exists());
        }
    }

    @Test
    public void handlesSafMarkdownExportAndIgnoresPickerCancellation() throws Exception {
        File cacheDir = temporaryFolder.newFolder("cache-markdown").getCanonicalFile();
        AtomicInteger streamOpens = new AtomicInteger(0);
        String cancelToken = AppPrivateTransferPlugin.stageExportSpool(
            cacheDir,
            "# Notes".getBytes(StandardCharsets.UTF_8),
            null
        );
        File cancelSpool = AppPrivateTransferPlugin.resolveExportSpoolFile(
            cacheDir,
            cancelToken,
            null
        );
        assertTrue(cancelSpool.exists());
        AppPrivateTransferPlugin.ExportOutcome canceled =
            AppPrivateTransferPlugin.completeSpoolDocumentExport(
                Activity.RESULT_CANCELED,
                null,
                cacheDir,
                cancelToken,
                "book-notes.md",
                AppPrivateTransferPlugin.ExportDocumentFormat.MARKDOWN,
                null,
                () -> {
                    streamOpens.incrementAndGet();
                    return new ByteArrayOutputStream();
                }
            );
        assertFalse(canceled.exported);
        assertNull(canceled.fileName);
        assertEquals(0, streamOpens.get());
        assertFalse(cancelSpool.exists());

        String markdown = "# Notes for Turnleaf\n\n> “A UTF-8 passage — chapter 1”\n";
        byte[] markdownBytes = markdown.getBytes(StandardCharsets.UTF_8);
        String exportToken = AppPrivateTransferPlugin.stageExportSpool(
            cacheDir,
            markdownBytes,
            null
        );
        File exportSpool = AppPrivateTransferPlugin.resolveExportSpoolFile(
            cacheDir,
            exportToken,
            null
        );
        assertTrue(exportSpool.exists());
        ByteArrayOutputStream written = new ByteArrayOutputStream();
        AppPrivateTransferPlugin.ExportOutcome exported =
            AppPrivateTransferPlugin.completeSpoolDocumentExport(
                Activity.RESULT_OK,
                "content",
                cacheDir,
                exportToken,
                "../turnleaf-notes",
                AppPrivateTransferPlugin.ExportDocumentFormat.MARKDOWN,
                null,
                () -> written
            );
        assertTrue(exported.exported);
        assertEquals("-turnleaf-notes.md", exported.fileName);
        assertEquals(markdown, new String(written.toByteArray(), StandardCharsets.UTF_8));
        assertFalse(exportSpool.exists());
        assertEquals(
            "notes.md",
            AppPrivateTransferPlugin.sanitizeExportFileName(
                "notes.markdown",
                AppPrivateTransferPlugin.ExportDocumentFormat.MARKDOWN
            )
        );
        assertEquals(
            120,
            AppPrivateTransferPlugin.sanitizeExportFileName(
                "a".repeat(140) + ".md",
                AppPrivateTransferPlugin.ExportDocumentFormat.MARKDOWN
            ).length()
        );

        String rejectedToken = AppPrivateTransferPlugin.stageExportSpool(
            cacheDir,
            markdownBytes,
            null
        );
        File rejectedSpool = AppPrivateTransferPlugin.resolveExportSpoolFile(
            cacheDir,
            rejectedToken,
            null
        );
        assertTrue(rejectedSpool.exists());
        try {
            AppPrivateTransferPlugin.completeSpoolDocumentExport(
                Activity.RESULT_OK,
                "file",
                cacheDir,
                rejectedToken,
                "notes.md",
                AppPrivateTransferPlugin.ExportDocumentFormat.MARKDOWN,
                null,
                () -> new ByteArrayOutputStream()
            );
            fail("Expected file:// URI scheme to be rejected for SAF export");
        } catch (AppPrivateTransferPlugin.TransferException error) {
            assertEquals(AppPrivateTransferPlugin.CODE_INVALID_PARAMETERS, error.code);
            assertFalse(rejectedSpool.exists());
        }
    }

    @Test
    public void handlesSafJsonAndMarkdownDocumentExportAndSanitizesExtensions() throws Exception {
        File cacheDir = temporaryFolder.newFolder("cache-json").getCanonicalFile();
        assertEquals(
            AppPrivateTransferPlugin.ExportDocumentFormat.JSON,
            AppPrivateTransferPlugin.resolveExportDocumentFormat(
                "application/json",
                "turnleaf-reading-notes-2026-12-06.json"
            )
        );
        assertEquals(
            AppPrivateTransferPlugin.ExportDocumentFormat.JSON,
            AppPrivateTransferPlugin.resolveExportDocumentFormat(
                null,
                "turnleaf-reading-notes-2026-12-06.json"
            )
        );
        assertEquals(
            AppPrivateTransferPlugin.ExportDocumentFormat.MARKDOWN,
            AppPrivateTransferPlugin.resolveExportDocumentFormat("text/markdown", "notes.md")
        );

        assertEquals(
            "-backup.json",
            AppPrivateTransferPlugin.sanitizeExportFileName(
                "../backup",
                AppPrivateTransferPlugin.ExportDocumentFormat.JSON
            )
        );
        assertEquals(
            120,
            AppPrivateTransferPlugin.sanitizeExportFileName(
                "b".repeat(140) + ".json",
                AppPrivateTransferPlugin.ExportDocumentFormat.JSON
            ).length()
        );

        String jsonPayload = "{\"format\":\"turnleaf-reading-notes\",\"version\":3,\"books\":[]}\n";
        String jsonToken = AppPrivateTransferPlugin.stageExportSpool(
            cacheDir,
            jsonPayload.getBytes(StandardCharsets.UTF_8),
            null
        );
        File jsonSpool = AppPrivateTransferPlugin.resolveExportSpoolFile(
            cacheDir,
            jsonToken,
            null
        );
        assertTrue(jsonSpool.exists());
        ByteArrayOutputStream writtenJson = new ByteArrayOutputStream();
        AppPrivateTransferPlugin.ExportOutcome exportedJson =
            AppPrivateTransferPlugin.completeSpoolDocumentExport(
                Activity.RESULT_OK,
                "content",
                cacheDir,
                jsonToken,
                "../turnleaf-reading-notes",
                AppPrivateTransferPlugin.ExportDocumentFormat.JSON,
                null,
                () -> writtenJson
            );
        assertTrue(exportedJson.exported);
        assertEquals("-turnleaf-reading-notes.json", exportedJson.fileName);
        assertEquals("application/json", AppPrivateTransferPlugin.ExportDocumentFormat.JSON.mimeType);
        assertEquals(jsonPayload, new String(writtenJson.toByteArray(), StandardCharsets.UTF_8));
        assertFalse(jsonSpool.exists());
    }

    @Test
    public void handlesSafPlainTextExportAndIgnoresPickerCancellation() throws Exception {
        File cacheDir = temporaryFolder.newFolder("cache-text").getCanonicalFile();
        AtomicInteger streamOpens = new AtomicInteger(0);
        String cancelToken = AppPrivateTransferPlugin.stageExportSpool(
            cacheDir,
            "Turnleaf diagnostics\n".getBytes(StandardCharsets.UTF_8),
            null
        );
        File cancelSpool = AppPrivateTransferPlugin.resolveExportSpoolFile(
            cacheDir,
            cancelToken,
            null
        );
        assertTrue(cancelSpool.exists());
        AppPrivateTransferPlugin.ExportOutcome canceled =
            AppPrivateTransferPlugin.completeSpoolDocumentExport(
                Activity.RESULT_CANCELED,
                null,
                cacheDir,
                cancelToken,
                "turnleaf-diagnostics.txt",
                AppPrivateTransferPlugin.ExportDocumentFormat.TEXT,
                null,
                () -> {
                    streamOpens.incrementAndGet();
                    return new ByteArrayOutputStream();
                }
            );
        assertFalse(canceled.exported);
        assertNull(canceled.fileName);
        assertEquals(0, streamOpens.get());
        assertFalse(cancelSpool.exists());

        String diagnostics =
            "Turnleaf diagnostics\nPlatform: android\n\n2026-12-06T00:00:00.000Z startup endpoint=local/filesystem detail=namespace-file-cleanup-failed\n";
        byte[] diagnosticsBytes = diagnostics.getBytes(StandardCharsets.UTF_8);
        String exportToken = AppPrivateTransferPlugin.stageExportSpool(
            cacheDir,
            diagnosticsBytes,
            null
        );
        File exportSpool = AppPrivateTransferPlugin.resolveExportSpoolFile(
            cacheDir,
            exportToken,
            null
        );
        assertTrue(exportSpool.exists());
        ByteArrayOutputStream written = new ByteArrayOutputStream();
        AppPrivateTransferPlugin.ExportOutcome exported =
            AppPrivateTransferPlugin.completeSpoolDocumentExport(
                Activity.RESULT_OK,
                "content",
                cacheDir,
                exportToken,
                "../turnleaf-diagnostics",
                AppPrivateTransferPlugin.ExportDocumentFormat.TEXT,
                null,
                () -> written
            );
        assertTrue(exported.exported);
        assertEquals("-turnleaf-diagnostics.txt", exported.fileName);
        assertEquals(diagnostics, new String(written.toByteArray(), StandardCharsets.UTF_8));
        assertFalse(exportSpool.exists());
        assertEquals(
            "diagnostics.txt",
            AppPrivateTransferPlugin.sanitizeExportFileName(
                "diagnostics.text",
                AppPrivateTransferPlugin.ExportDocumentFormat.TEXT
            )
        );
        assertEquals(
            "diagnostics.txt",
            AppPrivateTransferPlugin.sanitizeExportFileName(
                "   ...   ",
                AppPrivateTransferPlugin.ExportDocumentFormat.TEXT
            )
        );
        assertEquals(
            120,
            AppPrivateTransferPlugin.sanitizeExportFileName(
                "a".repeat(140) + ".txt",
                AppPrivateTransferPlugin.ExportDocumentFormat.TEXT
            ).length()
        );

        String rejectedToken = AppPrivateTransferPlugin.stageExportSpool(
            cacheDir,
            diagnosticsBytes,
            null
        );
        File rejectedSpool = AppPrivateTransferPlugin.resolveExportSpoolFile(
            cacheDir,
            rejectedToken,
            null
        );
        assertTrue(rejectedSpool.exists());
        try {
            AppPrivateTransferPlugin.completeSpoolDocumentExport(
                Activity.RESULT_OK,
                "file",
                cacheDir,
                rejectedToken,
                "turnleaf-diagnostics.txt",
                AppPrivateTransferPlugin.ExportDocumentFormat.TEXT,
                null,
                () -> new ByteArrayOutputStream()
            );
            fail("Expected file:// URI scheme to be rejected for SAF text export");
        } catch (AppPrivateTransferPlugin.TransferException error) {
            assertEquals(AppPrivateTransferPlugin.CODE_INVALID_PARAMETERS, error.code);
            assertFalse(rejectedSpool.exists());
        }
    }

    @Test
    public void stagesLargeExportsInCacheSpoolWithTinySavedStateAndCleansUp() throws Exception {
        File cacheDir = temporaryFolder.newFolder("cache");
        AtomicInteger recordedMode = new AtomicInteger(-1);
        AppPrivateTransferPlugin.PosixFileOps recordingOps = new AppPrivateTransferPlugin.PosixFileOps() {
            @Override
            public boolean isSymbolicLink(String path) {
                return false;
            }

            @Override
            public FileDescriptor openWriteNoFollow(String path, int mode)
                throws AppPrivateTransferPlugin.TransferException {
                recordedMode.set(mode);
                try {
                    return new RandomAccessFile(new File(path), "rw").getFD();
                } catch (IOException error) {
                    throw new AppPrivateTransferPlugin.TransferException(
                        AppPrivateTransferPlugin.TransferFailure.OPEN_TARGET_FAILED
                    );
                }
            }

            @Override
            public boolean isRegularFile(FileDescriptor fd) {
                return fd != null && fd.valid();
            }

            @Override
            public int write(FileDescriptor fd, byte[] buffer, int offset, int byteCount)
                throws IOException {
                new java.io.FileOutputStream(fd).write(buffer, offset, byteCount);
                return byteCount;
            }

            @Override
            public void close(FileDescriptor fd) {
                // RandomAccessFile FD is closed when GC'd; host JVM test stub.
            }
        };

        // Test 244 KiB (32-book), 5 MiB JSON, and 16 MiB Markdown payload budgets.
        int[] payloadSizes = new int[] { 244 * 1024, 5 * 1024 * 1024, 16 * 1024 * 1024 };
        for (int size : payloadSizes) {
            byte[] payload = new byte[size];
            java.util.Arrays.fill(payload, (byte) 'a');

            String token = AppPrivateTransferPlugin.stageExportSpool(cacheDir, payload, recordingOps);
            assertEquals(AppPrivateTransferPlugin.PRIVATE_FILE_MODE, recordedMode.get());

            File spoolFile = AppPrivateTransferPlugin.resolveExportSpoolFile(
                cacheDir,
                token,
                recordingOps
            );
            assertTrue(spoolFile.isFile());
            assertEquals(size, spoolFile.length());

            AppPrivateTransferPlugin plugin = new AppPrivateTransferPlugin();
            AppPrivateTransferPlugin.ExportDocumentFormat format =
                size == 16 * 1024 * 1024
                    ? AppPrivateTransferPlugin.ExportDocumentFormat.MARKDOWN
                    : AppPrivateTransferPlugin.ExportDocumentFormat.JSON;
            String fileName =
                format == AppPrivateTransferPlugin.ExportDocumentFormat.MARKDOWN
                    ? "turnleaf-notes.md"
                    : "turnleaf-notes-backup.json";
            plugin.setPendingExportState(token, fileName, format);

            Map<String, String> savedState = plugin.exportPendingTransferState();
            int utf16Bytes = 0;
            for (Map.Entry<String, String> entry : savedState.entrySet()) {
                utf16Bytes += (entry.getKey().length() + entry.getValue().length()) * 2;
            }
            assertTrue(
                "Saved state UTF-16 bytes must remain under 4 KiB, got " + utf16Bytes,
                utf16Bytes < 4096
            );

            // Simulate MainActivity recreation restoring only the tiny saved state.
            AppPrivateTransferPlugin recreated = new AppPrivateTransferPlugin();
            recreated.restorePendingTransferState(savedState);
            assertEquals(token, recreated.getPendingExportSpoolToken());
            assertEquals(fileName, recreated.getPendingExportFileName());
            assertEquals(format, recreated.getPendingExportFormat());

            ByteArrayOutputStream written = new ByteArrayOutputStream(size);
            AppPrivateTransferPlugin.ExportOutcome outcome =
                AppPrivateTransferPlugin.completeSpoolDocumentExport(
                    Activity.RESULT_OK,
                    "content",
                    cacheDir,
                    recreated.getPendingExportSpoolToken(),
                    recreated.getPendingExportFileName(),
                    recreated.getPendingExportFormat(),
                    recordingOps,
                    () -> written
                );
            assertTrue(outcome.exported);
            assertEquals(fileName, outcome.fileName);
            assertEquals(size, written.size());
            assertFalse("Spool file must be deleted after export", spoolFile.exists());
        }

        // Canceling an export deletes the spool file immediately without opening an output stream.
        byte[] cancelPayload = "{\"version\":3}".getBytes(StandardCharsets.UTF_8);
        String cancelToken = AppPrivateTransferPlugin.stageExportSpool(
            cacheDir,
            cancelPayload,
            recordingOps
        );
        File cancelSpool = AppPrivateTransferPlugin.resolveExportSpoolFile(
            cacheDir,
            cancelToken,
            recordingOps
        );
        assertTrue(cancelSpool.exists());
        AtomicInteger streamOpens = new AtomicInteger(0);
        AppPrivateTransferPlugin.ExportOutcome canceled =
            AppPrivateTransferPlugin.completeSpoolDocumentExport(
                Activity.RESULT_CANCELED,
                null,
                cacheDir,
                cancelToken,
                "backup.json",
                AppPrivateTransferPlugin.ExportDocumentFormat.JSON,
                recordingOps,
                () -> {
                    streamOpens.incrementAndGet();
                    return new ByteArrayOutputStream();
                }
            );
        assertFalse(canceled.exported);
        assertEquals(0, streamOpens.get());
        assertFalse("Spool file must be deleted on cancel", cancelSpool.exists());

        // Stale spools older than 24 hours are pruned while fresh spools remain.
        String staleToken = AppPrivateTransferPlugin.stageExportSpool(
            cacheDir,
            cancelPayload,
            recordingOps
        );
        String freshToken = AppPrivateTransferPlugin.stageExportSpool(
            cacheDir,
            cancelPayload,
            recordingOps
        );
        File staleFile = AppPrivateTransferPlugin.resolveExportSpoolFile(
            cacheDir,
            staleToken,
            recordingOps
        );
        File freshFile = AppPrivateTransferPlugin.resolveExportSpoolFile(
            cacheDir,
            freshToken,
            recordingOps
        );
        long now = System.currentTimeMillis();
        assertTrue(staleFile.setLastModified(now - AppPrivateTransferPlugin.EXPORT_SPOOL_MAX_AGE_MS - 1_000L));
        AppPrivateTransferPlugin.pruneStaleExportSpools(cacheDir, now, recordingOps);
        assertFalse("Stale spool older than 24h must be pruned", staleFile.exists());
        assertTrue("Fresh spool must be preserved", freshFile.exists());
        AppPrivateTransferPlugin.deleteExportSpoolQuietly(cacheDir, freshToken);
        assertFalse(freshFile.exists());
    }

    @Test
    public void handlesSafJsonDocumentImportLimitsAndActivityRecreationState() throws Exception {
        AppPrivateTransferPlugin plugin = new AppPrivateTransferPlugin();
        plugin.setPendingJsonImport(true);
        Map<String, String> savedState = plugin.exportPendingTransferState();
        assertEquals("true", savedState.get(AppPrivateTransferPlugin.STATE_IMPORT_JSON_PENDING));

        AppPrivateTransferPlugin recreated = new AppPrivateTransferPlugin();
        recreated.restorePendingTransferState(savedState);
        assertTrue(recreated.isPendingJsonImport());

        AppPrivateTransferPlugin.ImportOutcome canceled =
            AppPrivateTransferPlugin.completeJsonDocumentImport(
                Activity.RESULT_CANCELED,
                null,
                () -> new ByteArrayInputStream(new byte[0]),
                AppPrivateTransferPlugin.MAX_IMPORT_JSON_BYTES
            );
        assertFalse(canceled.imported);
        assertNull(canceled.content);

        String validJson = "{\"format\":\"turnleaf-reading-notes\",\"version\":3,\"books\":[]}";
        AppPrivateTransferPlugin.ImportOutcome imported =
            AppPrivateTransferPlugin.completeJsonDocumentImport(
                Activity.RESULT_OK,
                "content",
                () -> new ByteArrayInputStream(validJson.getBytes(StandardCharsets.UTF_8)),
                AppPrivateTransferPlugin.MAX_IMPORT_JSON_BYTES
            );
        assertTrue(imported.imported);
        assertEquals(validJson, imported.content);

        try {
            AppPrivateTransferPlugin.completeJsonDocumentImport(
                Activity.RESULT_OK,
                "file",
                () -> new ByteArrayInputStream(validJson.getBytes(StandardCharsets.UTF_8)),
                AppPrivateTransferPlugin.MAX_IMPORT_JSON_BYTES
            );
            fail("Expected file:// URI scheme to be rejected for SAF JSON import");
        } catch (AppPrivateTransferPlugin.TransferException error) {
            assertEquals(AppPrivateTransferPlugin.CODE_INVALID_PARAMETERS, error.code);
        }

        byte[] oversized = new byte[AppPrivateTransferPlugin.MAX_IMPORT_JSON_BYTES + 1];
        java.util.Arrays.fill(oversized, (byte) ' ');
        try {
            AppPrivateTransferPlugin.completeJsonDocumentImport(
                Activity.RESULT_OK,
                "content",
                () -> new ByteArrayInputStream(oversized),
                AppPrivateTransferPlugin.MAX_IMPORT_JSON_BYTES
            );
            fail("Expected 5 MiB JSON import limit to be enforced");
        } catch (AppPrivateTransferPlugin.TransferException error) {
            assertEquals(AppPrivateTransferPlugin.CODE_INVALID_PARAMETERS, error.code);
            assertEquals(AppPrivateTransferPlugin.TransferFailure.JSON_IMPORT_TOO_LARGE, error.failure);
        }
    }

    private static final class RecordingCallSink implements AppPrivateTransferPlugin.CallSettlementSink {
        Map<String, Object> resolvedData;
        String rejectedMessage;
        String rejectedCode;

        @Override
        public void resolve(Map<String, Object> payload) {
            this.resolvedData = new LinkedHashMap<>(payload);
        }

        @Override
        public void reject(String message, String code) {
            this.rejectedMessage = message;
            this.rejectedCode = code;
        }
    }

    @Test
    public void settlesRestoredPluginCallsForSafImportAndExportCallbacks() throws Exception {
        File cacheDir = temporaryFolder.newFolder("saf-restored-call-cache");
        AppPrivateTransferPlugin.PosixFileOps hostOps = new AppPrivateTransferPlugin.PosixFileOps() {
            @Override
            public boolean isSymbolicLink(String path) {
                return false;
            }

            @Override
            public FileDescriptor openWriteNoFollow(String path, int mode)
                throws AppPrivateTransferPlugin.TransferException {
                try {
                    return new RandomAccessFile(new File(path), "rw").getFD();
                } catch (IOException error) {
                    throw new AppPrivateTransferPlugin.TransferException(
                        AppPrivateTransferPlugin.TransferFailure.OPEN_TARGET_FAILED
                    );
                }
            }

            @Override
            public boolean isRegularFile(FileDescriptor fd) {
                return fd != null && fd.valid();
            }

            @Override
            public int write(FileDescriptor fd, byte[] buffer, int offset, int byteCount)
                throws IOException {
                new java.io.FileOutputStream(fd).write(buffer, offset, byteCount);
                return byteCount;
            }

            @Override
            public void close(FileDescriptor fd) {
                // RandomAccessFile FD is closed when GC'd; host JVM test stub.
            }
        };

        // 1. Restored importJsonDocument success resolves { imported: true, content, fileName }.
        AppPrivateTransferPlugin importPlugin = new AppPrivateTransferPlugin();
        importPlugin.setPendingJsonImport(true);
        String backupJson = "{\"format\":\"turnleaf-reading-notes\",\"version\":3,\"books\":[]}";
        RecordingCallSink importOkCall = new RecordingCallSink();
        importPlugin.settleImportJsonDocumentResult(
            importOkCall,
            Activity.RESULT_OK,
            "content",
            true,
            () -> new ByteArrayInputStream(backupJson.getBytes(StandardCharsets.UTF_8)),
            () -> " restored-backup.json ",
            Runnable::run
        );
        assertFalse(importPlugin.isPendingJsonImport());
        assertNull(importOkCall.rejectedCode);
        assertNotNull(importOkCall.resolvedData);
        assertEquals(Boolean.TRUE, importOkCall.resolvedData.get("imported"));
        assertEquals(backupJson, importOkCall.resolvedData.get("content"));
        assertEquals("restored-backup.json", importOkCall.resolvedData.get("fileName"));

        // 2. Restored importJsonDocument cancellation resolves { imported: false }.
        importPlugin.setPendingJsonImport(true);
        RecordingCallSink importCancelCall = new RecordingCallSink();
        importPlugin.settleImportJsonDocumentResult(
            importCancelCall,
            Activity.RESULT_CANCELED,
            null,
            true,
            () -> new ByteArrayInputStream(new byte[0]),
            () -> null,
            Runnable::run
        );
        assertFalse(importPlugin.isPendingJsonImport());
        assertNull(importCancelCall.rejectedCode);
        assertNotNull(importCancelCall.resolvedData);
        assertEquals(Boolean.FALSE, importCancelCall.resolvedData.get("imported"));

        // 3. Restored importJsonDocument rejects oversized (>5 MiB) and non-content:// URIs.
        byte[] oversized = new byte[AppPrivateTransferPlugin.MAX_IMPORT_JSON_BYTES + 1];
        java.util.Arrays.fill(oversized, (byte) ' ');
        RecordingCallSink importTooLargeCall = new RecordingCallSink();
        importPlugin.settleImportJsonDocumentResult(
            importTooLargeCall,
            Activity.RESULT_OK,
            "content",
            true,
            () -> new ByteArrayInputStream(oversized),
            () -> "huge.json",
            Runnable::run
        );
        assertNull(importTooLargeCall.resolvedData);
        assertEquals(AppPrivateTransferPlugin.CODE_INVALID_PARAMETERS, importTooLargeCall.rejectedCode);
        assertNotNull(importTooLargeCall.rejectedMessage);

        RecordingCallSink importBadSchemeCall = new RecordingCallSink();
        importPlugin.settleImportJsonDocumentResult(
            importBadSchemeCall,
            Activity.RESULT_OK,
            "file",
            true,
            () -> new ByteArrayInputStream(backupJson.getBytes(StandardCharsets.UTF_8)),
            () -> "local.json",
            Runnable::run
        );
        assertNull(importBadSchemeCall.resolvedData);
        assertEquals(AppPrivateTransferPlugin.CODE_INVALID_PARAMETERS, importBadSchemeCall.rejectedCode);

        // 4. Restored exportDocument success writes spool, clears state, and resolves { exported: true, fileName }.
        byte[] exportBytes = "{\"version\":3}".getBytes(StandardCharsets.UTF_8);
        String token = AppPrivateTransferPlugin.stageExportSpool(cacheDir, exportBytes, hostOps);
        AppPrivateTransferPlugin exportPlugin = new AppPrivateTransferPlugin();
        exportPlugin.setPendingExportState(
            token,
            "turnleaf-notes-backup.json",
            AppPrivateTransferPlugin.ExportDocumentFormat.JSON
        );
        Map<String, String> savedExportState = exportPlugin.exportPendingTransferState();
        AppPrivateTransferPlugin recreatedExportPlugin = new AppPrivateTransferPlugin();
        recreatedExportPlugin.restorePendingTransferState(savedExportState);

        ByteArrayOutputStream exportOut = new ByteArrayOutputStream();
        RecordingCallSink exportOkCall = new RecordingCallSink();
        recreatedExportPlugin.settleDocumentExportResult(
            exportOkCall,
            "fallback.json",
            Activity.RESULT_OK,
            "content",
            cacheDir,
            AppPrivateTransferPlugin.ExportDocumentFormat.JSON,
            hostOps,
            () -> exportOut,
            () -> "saved-backup.json",
            Runnable::run
        );
        assertNull(recreatedExportPlugin.getPendingExportSpoolToken());
        assertNull(exportOkCall.rejectedCode);
        assertNotNull(exportOkCall.resolvedData);
        assertEquals(Boolean.TRUE, exportOkCall.resolvedData.get("exported"));
        assertEquals("saved-backup.json", exportOkCall.resolvedData.get("fileName"));
        assertArrayEquals(exportBytes, exportOut.toByteArray());

        // 5. Restored exportDocument cancellation resolves { exported: false } and deletes spool.
        String cancelToken = AppPrivateTransferPlugin.stageExportSpool(cacheDir, exportBytes, hostOps);
        File cancelSpool = AppPrivateTransferPlugin.resolveExportSpoolFile(cacheDir, cancelToken, hostOps);
        recreatedExportPlugin.setPendingExportState(
            cancelToken,
            "cancel.json",
            AppPrivateTransferPlugin.ExportDocumentFormat.JSON
        );
        RecordingCallSink exportCancelCall = new RecordingCallSink();
        recreatedExportPlugin.settleDocumentExportResult(
            exportCancelCall,
            "cancel.json",
            Activity.RESULT_CANCELED,
            null,
            cacheDir,
            AppPrivateTransferPlugin.ExportDocumentFormat.JSON,
            hostOps,
            ByteArrayOutputStream::new,
            () -> null,
            Runnable::run
        );
        assertFalse(cancelSpool.exists());
        assertNull(exportCancelCall.rejectedCode);
        assertEquals(Boolean.FALSE, exportCancelCall.resolvedData.get("exported"));

        // 6. Restored exportText failure rejects restored PluginCall cleanly.
        String failToken = AppPrivateTransferPlugin.stageExportSpool(cacheDir, exportBytes, hostOps);
        recreatedExportPlugin.setPendingExportState(
            failToken,
            "turnleaf-diagnostics.txt",
            AppPrivateTransferPlugin.ExportDocumentFormat.TEXT
        );
        RecordingCallSink exportFailCall = new RecordingCallSink();
        recreatedExportPlugin.settleDocumentExportResult(
            exportFailCall,
            "turnleaf-diagnostics.txt",
            Activity.RESULT_OK,
            "content",
            cacheDir,
            AppPrivateTransferPlugin.ExportDocumentFormat.TEXT,
            hostOps,
            () -> {
                throw new IOException("Disk full");
            },
            () -> "turnleaf-diagnostics.txt",
            Runnable::run
        );
        assertNull(exportFailCall.resolvedData);
        assertNotNull(exportFailCall.rejectedCode);
        assertNotNull(exportFailCall.rejectedMessage);
    }

    @Test
    public void blocksAuthenticatedQueueAndDispatchWhenOfflineOrDisconnectedBeforeExecutionOrHop()
        throws Exception {
        AtomicInteger serverHits = new AtomicInteger(0);
        AtomicInteger hopTwoHits = new AtomicInteger(0);
        AtomicBoolean transportOnline = new AtomicBoolean(false);

        primaryServer = new LocalHttpServer();
        primaryServer.on(
            "/api/Download/chapter",
            (target, headers) -> {
                serverHits.incrementAndGet();
                return new HttpReply(
                    200,
                    Collections.emptyMap(),
                    "epub-bytes".getBytes(StandardCharsets.UTF_8),
                    false
                );
            }
        );
        primaryServer.on(
            "/hop-start",
            (target, headers) -> {
                serverHits.incrementAndGet();
                transportOnline.set(false);
                return new HttpReply(
                    302,
                    Collections.singletonMap("Location", "/hop-two"),
                    new byte[0],
                    false
                );
            }
        );
        primaryServer.on(
            "/hop-two",
            (target, headers) -> {
                hopTwoHits.incrementAndGet();
                return new HttpReply(
                    200,
                    Collections.emptyMap(),
                    "hop-bytes".getBytes(StandardCharsets.UTF_8),
                    false
                );
            }
        );
        String origin = primaryServer.origin();

        ExecutorService singleWorker = Executors.newSingleThreadExecutor();
        ConcurrentMap<String, AppPrivateTransferPlugin.ActiveTransfer> transfers =
            new ConcurrentHashMap<>();
        Set<String> preCancelled = Collections.newSetFromMap(new ConcurrentHashMap<>());
        try {
            // 1. Offline before queueing onto ioExecutor: rejected immediately, 0 tasks queued or sent.
            AtomicReference<AppPrivateTransferPlugin.TransferException> preQueueError =
                new AtomicReference<>();
            AppPrivateTransferPlugin.enqueueDownload(
                singleWorker,
                transfers,
                preCancelled,
                () -> false,
                transportOnline::get,
                "tx-offline-prequeue",
                filesDir,
                origin + "/api/Download/chapter?chapterId=1",
                "books/offline-prequeue.epub.partial",
                origin,
                Collections.singletonMap("x-api-key", "secret-key"),
                5_000,
                5_000,
                true,
                AppPrivateTransferPlugin.MAX_DOWNLOAD_BYTES,
                null,
                null,
                new AppPrivateTransferPlugin.TransferResultSink() {
                    @Override
                    public void onSuccess(File saved) {
                        fail("Offline pre-queue transfer must not succeed");
                    }

                    @Override
                    public void onError(AppPrivateTransferPlugin.TransferException error) {
                        preQueueError.set(error);
                    }
                }
            );
            assertNotNull(preQueueError.get());
            assertEquals(AppPrivateTransferPlugin.CODE_CONNECTION_ERROR, preQueueError.get().code);
            assertEquals(0, serverHits.get());
            assertTrue(transfers.isEmpty());

            // 2. Online when queued, then disconnected before queued worker dispatches HttpURLConnection.
            transportOnline.set(true);
            CountDownLatch workerBlocked = new CountDownLatch(1);
            CountDownLatch releaseWorker = new CountDownLatch(1);
            singleWorker.submit(() -> {
                workerBlocked.countDown();
                try {
                    releaseWorker.await(5, TimeUnit.SECONDS);
                } catch (InterruptedException ignored) {
                    Thread.currentThread().interrupt();
                }
            });
            assertTrue(workerBlocked.await(5, TimeUnit.SECONDS));

            CountDownLatch queuedDone = new CountDownLatch(1);
            AtomicReference<AppPrivateTransferPlugin.TransferException> queuedDropError =
                new AtomicReference<>();
            File queuedTarget = new File(filesDir, "books/offline-queued.epub.partial");
            AppPrivateTransferPlugin.enqueueDownload(
                singleWorker,
                transfers,
                preCancelled,
                () -> false,
                transportOnline::get,
                "tx-offline-queued",
                filesDir,
                origin + "/api/Download/chapter?chapterId=2",
                queuedTarget.toURI().toString(),
                origin,
                Collections.singletonMap("x-api-key", "secret-key"),
                5_000,
                5_000,
                true,
                AppPrivateTransferPlugin.MAX_DOWNLOAD_BYTES,
                null,
                null,
                new AppPrivateTransferPlugin.TransferResultSink() {
                    @Override
                    public void onSuccess(File saved) {
                        queuedDone.countDown();
                    }

                    @Override
                    public void onError(AppPrivateTransferPlugin.TransferException error) {
                        queuedDropError.set(error);
                        queuedDone.countDown();
                    }
                }
            );

            transportOnline.set(false);
            releaseWorker.countDown();
            assertTrue(queuedDone.await(5, TimeUnit.SECONDS));
            assertNotNull(queuedDropError.get());
            assertEquals(
                AppPrivateTransferPlugin.CODE_CONNECTION_ERROR,
                queuedDropError.get().code
            );
            assertEquals(0, serverHits.get());
            assertFalse(queuedTarget.exists());
            assertTrue(transfers.isEmpty());

            // 3. Disconnect between a 302 redirect hop and the next hop stops before sending hop 2.
            transportOnline.set(true);
            File hopTarget = new File(filesDir, "books/offline-hop.epub.partial");
            try {
                AppPrivateTransferPlugin.downloadToPrivateFile(
                    filesDir,
                    origin + "/hop-start",
                    hopTarget.toURI().toString(),
                    origin,
                    Collections.singletonMap("x-api-key", "secret-key"),
                    5_000,
                    5_000,
                    false,
                    AppPrivateTransferPlugin.MAX_DOWNLOAD_BYTES,
                    null,
                    transportOnline::get,
                    null,
                    null,
                    null
                );
                fail("Expected redirect hop to fail when transport disconnects");
            } catch (AppPrivateTransferPlugin.TransferException error) {
                assertEquals(AppPrivateTransferPlugin.CODE_CONNECTION_ERROR, error.code);
            }
            assertEquals(1, serverHits.get());
            assertEquals(0, hopTwoHits.get());
            assertFalse(hopTarget.exists());
        } finally {
            singleWorker.shutdownNow();
        }
    }

    @Test
    public void cancelsPreCancelledQueuedAndMidStreamTransfersCleanly() throws Exception {
        StringBuilder repeated = new StringBuilder();
        for (int index = 0; index < 4096; index += 1) {
            repeated.append("cancellable-private-stream-chunk-");
        }
        byte[] payload = repeated.toString().getBytes(StandardCharsets.UTF_8);
        AtomicInteger serverHits = new AtomicInteger(0);

        primaryServer = new LocalHttpServer();
        primaryServer.on(
            "/stream",
            (target, headers) -> {
                serverHits.incrementAndGet();
                return new HttpReply(
                    200,
                    Collections.singletonMap("Content-Type", "application/epub+zip"),
                    payload,
                    false
                );
            }
        );
        String origin = primaryServer.origin();

        ExecutorService executor = Executors.newSingleThreadExecutor();
        ConcurrentMap<String, AppPrivateTransferPlugin.ActiveTransfer> transfers =
            new ConcurrentHashMap<>();
        Set<String> preCancelled = Collections.newSetFromMap(new ConcurrentHashMap<>());
        try {
            // 1. Pre-cancelled transferId before enqueueDownload never queues or hits server.
            AppPrivateTransferPlugin.requestCancelTransfer("tx-precancel", transfers, preCancelled);
            AtomicReference<AppPrivateTransferPlugin.TransferException> preCancelError =
                new AtomicReference<>();
            AppPrivateTransferPlugin.enqueueDownload(
                executor,
                transfers,
                preCancelled,
                () -> false,
                () -> true,
                "tx-precancel",
                filesDir,
                origin + "/stream",
                "books/precancel.epub.partial",
                origin,
                Collections.singletonMap("x-api-key", "secret"),
                5_000,
                5_000,
                true,
                AppPrivateTransferPlugin.MAX_DOWNLOAD_BYTES,
                null,
                null,
                new AppPrivateTransferPlugin.TransferResultSink() {
                    @Override
                    public void onSuccess(File saved) {
                        fail("Pre-cancelled transfer must not succeed");
                    }

                    @Override
                    public void onError(AppPrivateTransferPlugin.TransferException error) {
                        preCancelError.set(error);
                    }
                }
            );
            assertNotNull(preCancelError.get());
            assertEquals(
                AppPrivateTransferPlugin.TransferFailure.TRANSFER_CANCELLED,
                preCancelError.get().failure
            );
            assertNull(preCancelError.get().getMessage());
            assertEquals(0, serverHits.get());

            // 2. Cancelled while queued on executor before dispatch never hits server.
            CountDownLatch blockerStarted = new CountDownLatch(1);
            CountDownLatch releaseBlocker = new CountDownLatch(1);
            executor.submit(() -> {
                blockerStarted.countDown();
                try {
                    releaseBlocker.await(5, TimeUnit.SECONDS);
                } catch (InterruptedException ignored) {
                    Thread.currentThread().interrupt();
                }
            });
            assertTrue(blockerStarted.await(5, TimeUnit.SECONDS));

            CountDownLatch queuedCancelDone = new CountDownLatch(1);
            AtomicReference<AppPrivateTransferPlugin.TransferException> queuedCancelError =
                new AtomicReference<>();
            AppPrivateTransferPlugin.enqueueDownload(
                executor,
                transfers,
                preCancelled,
                () -> false,
                () -> true,
                "tx-queued-cancel",
                filesDir,
                origin + "/stream",
                "books/queued-cancel.epub.partial",
                origin,
                Collections.singletonMap("x-api-key", "secret"),
                5_000,
                5_000,
                true,
                AppPrivateTransferPlugin.MAX_DOWNLOAD_BYTES,
                null,
                null,
                new AppPrivateTransferPlugin.TransferResultSink() {
                    @Override
                    public void onSuccess(File saved) {
                        queuedCancelDone.countDown();
                    }

                    @Override
                    public void onError(AppPrivateTransferPlugin.TransferException error) {
                        queuedCancelError.set(error);
                        queuedCancelDone.countDown();
                    }
                }
            );

            AppPrivateTransferPlugin.requestCancelTransfer(
                "tx-queued-cancel",
                transfers,
                preCancelled
            );
            releaseBlocker.countDown();
            assertTrue(queuedCancelDone.await(5, TimeUnit.SECONDS));
            assertNotNull(queuedCancelError.get());
            assertEquals(
                AppPrivateTransferPlugin.TransferFailure.TRANSFER_CANCELLED,
                queuedCancelError.get().failure
            );
            assertEquals(0, serverHits.get());
            assertTrue(transfers.isEmpty());

            // 3. Cancelled mid-stream closes POSIX descriptor once and deletes partial file.
            AtomicInteger openCount = new AtomicInteger(0);
            AtomicInteger closeCount = new AtomicInteger(0);
            List<Long> progressEvents = Collections.synchronizedList(new ArrayList<>());
            CountDownLatch midStreamDone = new CountDownLatch(1);
            AtomicReference<AppPrivateTransferPlugin.TransferException> midStreamError =
                new AtomicReference<>();
            File partialTarget = new File(filesDir, "books/midstream-cancel.epub.partial");

            AppPrivateTransferPlugin.PosixFileOps cancellingPosixOps =
                new AppPrivateTransferPlugin.PosixFileOps() {
                    final Map<FileDescriptor, RandomAccessFile> fds = new ConcurrentHashMap<>();

                    @Override
                    public boolean isSymbolicLink(String path) {
                        return isSymlink(new File(path));
                    }

                    @Override
                    public FileDescriptor openWriteNoFollow(String path, int mode)
                        throws AppPrivateTransferPlugin.TransferException {
                        try {
                            RandomAccessFile raf = new RandomAccessFile(new File(path), "rw");
                            FileDescriptor fd = new FileDescriptor();
                            fds.put(fd, raf);
                            openCount.incrementAndGet();
                            return fd;
                        } catch (IOException error) {
                            throw new AppPrivateTransferPlugin.TransferException(
                                AppPrivateTransferPlugin.TransferFailure.OPEN_TARGET_FAILED
                            );
                        }
                    }

                    @Override
                    public boolean isRegularFile(FileDescriptor fd) {
                        return fds.containsKey(fd);
                    }

                    @Override
                    public int write(FileDescriptor fd, byte[] buffer, int offset, int byteCount)
                        throws IOException {
                        RandomAccessFile raf = fds.get(fd);
                        assertNotNull(raf);
                        int written = Math.min(byteCount, 512);
                        raf.write(buffer, offset, written);
                        AppPrivateTransferPlugin.requestCancelTransfer(
                            "tx-midstream",
                            transfers,
                            preCancelled
                        );
                        return written;
                    }

                    @Override
                    public void close(FileDescriptor fd) throws IOException {
                        RandomAccessFile raf = fds.remove(fd);
                        assertNotNull("Expected single close on mid-stream cancel", raf);
                        closeCount.incrementAndGet();
                        raf.close();
                    }
                };

            AppPrivateTransferPlugin.enqueueDownload(
                executor,
                transfers,
                preCancelled,
                () -> false,
                () -> true,
                "tx-midstream",
                filesDir,
                origin + "/stream",
                partialTarget.toURI().toString(),
                origin,
                Collections.singletonMap("x-api-key", "secret"),
                5_000,
                5_000,
                true,
                AppPrivateTransferPlugin.MAX_DOWNLOAD_BYTES,
                cancellingPosixOps,
                (activeUrl, bytes, contentLength, lengthComputable) -> progressEvents.add(bytes),
                new AppPrivateTransferPlugin.TransferResultSink() {
                    @Override
                    public void onSuccess(File saved) {
                        midStreamDone.countDown();
                    }

                    @Override
                    public void onError(AppPrivateTransferPlugin.TransferException error) {
                        midStreamError.set(error);
                        midStreamDone.countDown();
                    }
                }
            );

            assertTrue(midStreamDone.await(5, TimeUnit.SECONDS));
            assertNotNull(midStreamError.get());
            assertEquals(
                AppPrivateTransferPlugin.TransferFailure.TRANSFER_CANCELLED,
                midStreamError.get().failure
            );
            assertEquals(1, serverHits.get());
            assertEquals(1, openCount.get());
            assertEquals(1, closeCount.get());
            assertFalse(partialTarget.exists());
            assertFalse(progressEvents.contains(Long.valueOf(payload.length)));
            assertTrue(transfers.isEmpty());
        } finally {
            executor.shutdownNow();
        }
    }

    @Test
    public void rejectsEnospcAndEdquotWriteFailuresWithStorageFullCodeAndDeletesPartial()
        throws Exception {
        byte[] payload = new byte[48 * 1024];
        for (int index = 0; index < payload.length; index += 1) {
            payload[index] = (byte) ((index * 19 + 7) & 0xff);
        }
        primaryServer = new LocalHttpServer();
        primaryServer.on(
            "/api/Download/chapter",
            (target, headers) -> new HttpReply(
                200,
                Collections.singletonMap("Content-Type", "application/epub+zip"),
                payload,
                true
            )
        );
        String origin = primaryServer.origin();

        final class StorageFailPosixOps implements AppPrivateTransferPlugin.PosixFileOps {
            final Map<FileDescriptor, RandomAccessFile> openFiles = new ConcurrentHashMap<>();
            final AtomicInteger openCount = new AtomicInteger(0);
            final AtomicInteger closeCount = new AtomicInteger(0);
            final AtomicInteger writeCalls = new AtomicInteger(0);
            final IOException writeFailure;
            final IOException closeFailure;

            StorageFailPosixOps(IOException writeFailure, IOException closeFailure) {
                this.writeFailure = writeFailure;
                this.closeFailure = closeFailure;
            }

            @Override
            public boolean isSymbolicLink(String path) {
                return isSymlink(new File(path));
            }

            @Override
            public FileDescriptor openWriteNoFollow(String path, int mode)
                throws AppPrivateTransferPlugin.TransferException {
                File target = new File(path);
                try {
                    deleteNoFollowIfExists(target);
                    RandomAccessFile raf = new RandomAccessFile(target, "rw");
                    FileDescriptor fd = new FileDescriptor();
                    openFiles.put(fd, raf);
                    openCount.incrementAndGet();
                    return fd;
                } catch (IOException error) {
                    throw new AppPrivateTransferPlugin.TransferException(
                        AppPrivateTransferPlugin.TransferFailure.OPEN_TARGET_FAILED
                    );
                }
            }

            @Override
            public boolean isRegularFile(FileDescriptor fd) {
                return openFiles.containsKey(fd);
            }

            @Override
            public int write(FileDescriptor fd, byte[] buffer, int offset, int byteCount)
                throws IOException {
                RandomAccessFile raf = openFiles.get(fd);
                assertNotNull(raf);
                int callNumber = writeCalls.incrementAndGet();
                if (writeFailure != null && callNumber > 1) {
                    throw writeFailure;
                }
                int chunk = Math.min(byteCount, 4096);
                raf.write(buffer, offset, chunk);
                return chunk;
            }

            @Override
            public void close(FileDescriptor fd) throws IOException {
                RandomAccessFile raf = openFiles.remove(fd);
                assertNotNull(raf);
                closeCount.incrementAndGet();
                raf.close();
                if (closeFailure != null) {
                    throw closeFailure;
                }
            }
        }

        // 1. Simulated ENOSPC mid-stream write failure.
        StorageFailPosixOps enospcOps = new StorageFailPosixOps(
            new AppPrivateTransferPlugin.StorageFullIOException(
                "POSIX write failed: ENOSPC (No space left on device)"
            ),
            null
        );
        File enospcPartial = new File(filesDir, "books/enospc.epub.partial");
        try {
            AppPrivateTransferPlugin.downloadToPrivateFile(
                filesDir,
                origin + "/api/Download/chapter?chapterId=1",
                enospcPartial.toURI().toString(),
                origin,
                Collections.singletonMap("x-api-key", "secret"),
                5_000,
                5_000,
                true,
                AppPrivateTransferPlugin.MAX_DOWNLOAD_BYTES,
                enospcOps,
                null
            );
            fail("Expected ENOSPC write failure");
        } catch (AppPrivateTransferPlugin.TransferException error) {
            assertEquals(AppPrivateTransferPlugin.CODE_STORAGE_FULL, error.code);
            assertEquals("OS-PLUG-FLTR-0012", error.code);
            assertEquals(AppPrivateTransferPlugin.TransferFailure.STORAGE_FULL, error.failure);
            assertEquals(1, enospcOps.openCount.get());
            assertEquals(1, enospcOps.closeCount.get());
            assertTrue(enospcOps.openFiles.isEmpty());
            assertFalse(enospcPartial.exists());
        }

        // 2. Simulated EDQUOT mid-stream write failure.
        StorageFailPosixOps edquotOps = new StorageFailPosixOps(
            new IOException("write failed: EDQUOT (Disk quota exceeded)"),
            null
        );
        File edquotPartial = new File(filesDir, "books/edquot.epub.partial");
        try {
            AppPrivateTransferPlugin.downloadToPrivateFile(
                filesDir,
                origin + "/api/Download/chapter?chapterId=2",
                edquotPartial.toURI().toString(),
                origin,
                Collections.singletonMap("x-api-key", "secret"),
                5_000,
                5_000,
                true,
                AppPrivateTransferPlugin.MAX_DOWNLOAD_BYTES,
                edquotOps,
                null
            );
            fail("Expected EDQUOT write failure");
        } catch (AppPrivateTransferPlugin.TransferException error) {
            assertEquals(AppPrivateTransferPlugin.CODE_STORAGE_FULL, error.code);
            assertEquals("OS-PLUG-FLTR-0012", error.code);
            assertEquals(AppPrivateTransferPlugin.TransferFailure.STORAGE_FULL, error.failure);
            assertEquals(1, edquotOps.openCount.get());
            assertEquals(1, edquotOps.closeCount.get());
            assertTrue(edquotOps.openFiles.isEmpty());
            assertFalse(edquotPartial.exists());
        }

        // 3. Simulated ENOSPC flush-on-close failure.
        StorageFailPosixOps closeEnospcOps = new StorageFailPosixOps(
            null,
            new AppPrivateTransferPlugin.StorageFullIOException(
                "POSIX close failed: ENOSPC (No space left on device)"
            )
        );
        File closePartial = new File(filesDir, "books/close-enospc.epub.partial");
        try {
            AppPrivateTransferPlugin.downloadToPrivateFile(
                filesDir,
                origin + "/api/Download/chapter?chapterId=3",
                closePartial.toURI().toString(),
                origin,
                Collections.singletonMap("x-api-key", "secret"),
                5_000,
                5_000,
                true,
                AppPrivateTransferPlugin.MAX_DOWNLOAD_BYTES,
                closeEnospcOps,
                null
            );
            fail("Expected ENOSPC close failure");
        } catch (AppPrivateTransferPlugin.TransferException error) {
            assertEquals(AppPrivateTransferPlugin.CODE_STORAGE_FULL, error.code);
            assertEquals(AppPrivateTransferPlugin.TransferFailure.STORAGE_FULL, error.failure);
            assertEquals(1, closeEnospcOps.openCount.get());
            assertEquals(1, closeEnospcOps.closeCount.get());
            assertTrue(closeEnospcOps.openFiles.isEmpty());
            assertFalse(closePartial.exists());
        }

        // 4. Simulated ENOSPC during cache export spool staging deletes partial spool and surfaces STORAGE_FULL.
        File cacheDir = temporaryFolder.newFolder("cache-enospc");
        StorageFailPosixOps spoolEnospcOps = new StorageFailPosixOps(
            new AppPrivateTransferPlugin.StorageFullIOException(
                "POSIX write failed: ENOSPC (No space left on device)"
            ),
            null
        );
        try {
            AppPrivateTransferPlugin.stageExportSpool(cacheDir, payload, spoolEnospcOps);
            fail("Expected ENOSPC spool staging failure");
        } catch (AppPrivateTransferPlugin.TransferException error) {
            assertEquals(AppPrivateTransferPlugin.CODE_STORAGE_FULL, error.code);
            assertEquals(AppPrivateTransferPlugin.TransferFailure.STORAGE_FULL, error.failure);
            assertEquals(1, spoolEnospcOps.openCount.get());
            assertEquals(1, spoolEnospcOps.closeCount.get());
            assertTrue(spoolEnospcOps.openFiles.isEmpty());
            File spoolDir = new File(cacheDir, AppPrivateTransferPlugin.EXPORT_SPOOL_DIR_NAME);
            File[] remaining = spoolDir.listFiles();
            assertTrue(remaining == null || remaining.length == 0);
        }
    }

    @Test
    public void resolves64BitMaxDownloadBytesUpTo2GiBAndToleratesPreHeaderZippingDelay()
        throws Exception {
        long twoGiB = 2L * 1024L * 1024L * 1024L;
        assertEquals(twoGiB, AppPrivateTransferPlugin.MAX_CHAPTER_ARCHIVE_BYTES);
        assertEquals(60_000, AppPrivateTransferPlugin.DEFAULT_TIMEOUT_MS);

        // 1. resolveMaxDownloadBytes / parseMaxDownloadBytes defaults, bounds, and 64-bit values above Integer.MAX_VALUE
        assertEquals(
            AppPrivateTransferPlugin.MAX_DOWNLOAD_BYTES,
            AppPrivateTransferPlugin.resolveMaxDownloadBytes(null)
        );
        assertEquals(
            AppPrivateTransferPlugin.MAX_DOWNLOAD_BYTES,
            AppPrivateTransferPlugin.parseMaxDownloadBytes(null)
        );
        assertEquals(
            AppPrivateTransferPlugin.MAX_DOWNLOAD_BYTES,
            AppPrivateTransferPlugin.parseMaxDownloadBytes(-1L)
        );
        assertEquals(
            AppPrivateTransferPlugin.MAX_DOWNLOAD_BYTES,
            AppPrivateTransferPlugin.parseMaxDownloadBytes(0)
        );
        assertEquals(
            AppPrivateTransferPlugin.MAX_DOWNLOAD_BYTES,
            AppPrivateTransferPlugin.parseMaxDownloadBytes("not-a-number")
        );
        assertEquals(
            AppPrivateTransferPlugin.MAX_DOWNLOAD_BYTES,
            AppPrivateTransferPlugin.parseMaxDownloadBytes(Double.NaN)
        );
        assertEquals(
            AppPrivateTransferPlugin.MAX_DOWNLOAD_BYTES,
            AppPrivateTransferPlugin.parseMaxDownloadBytes(Double.POSITIVE_INFINITY)
        );
        assertEquals(twoGiB, AppPrivateTransferPlugin.parseMaxDownloadBytes(twoGiB));
        assertEquals(twoGiB, AppPrivateTransferPlugin.parseMaxDownloadBytes((double) twoGiB));
        assertEquals(
            twoGiB,
            AppPrivateTransferPlugin.parseMaxDownloadBytes(4L * 1024L * 1024L * 1024L)
        );

        // 2. Content-Length cap enforcement (512 MiB default vs 2 GiB chapter archive cap)
        byte[] zipSample = "PK\u0003\u0004chapter-bundle".getBytes(StandardCharsets.US_ASCII);
        primaryServer = new LocalHttpServer();
        primaryServer.on(
            "/over-512m",
            (target, headers) -> new HttpReply(
                200,
                Collections.singletonMap(
                    "Content-Length",
                    Long.toString(AppPrivateTransferPlugin.MAX_DOWNLOAD_BYTES + 1L)
                ),
                new byte[0],
                true
            )
        );
        primaryServer.on(
            "/over-2g",
            (target, headers) -> new HttpReply(
                200,
                Collections.singletonMap("Content-Length", Long.toString(twoGiB + 1L)),
                new byte[0],
                true
            )
        );
        primaryServer.on(
            "/delayed-cbz",
            (target, headers) -> {
                try {
                    Thread.sleep(220L);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                }
                return new HttpReply(
                    200,
                    Collections.singletonMap("Content-Type", "application/vnd.comicbook+zip"),
                    zipSample,
                    false
                );
            }
        );

        String origin = primaryServer.origin();
        File over512Target = new File(filesDir, "books/over512.epub.partial");
        try {
            AppPrivateTransferPlugin.downloadToPrivateFile(
                filesDir,
                origin + "/over-512m",
                over512Target.toURI().toString(),
                origin,
                Collections.singletonMap("x-api-key", "secret"),
                5_000,
                AppPrivateTransferPlugin.DEFAULT_TIMEOUT_MS,
                true,
                AppPrivateTransferPlugin.MAX_DOWNLOAD_BYTES,
                null
            );
            fail("Expected DOWNLOAD_TOO_LARGE above 512 MiB under default cap");
        } catch (AppPrivateTransferPlugin.TransferException error) {
            assertEquals(
                AppPrivateTransferPlugin.TransferFailure.DOWNLOAD_TOO_LARGE,
                error.failure
            );
            assertFalse(over512Target.exists());
        }

        File over2gTarget = new File(filesDir, "books/over2g.epub.partial");
        try {
            AppPrivateTransferPlugin.downloadToPrivateFile(
                filesDir,
                origin + "/over-2g",
                over2gTarget.toURI().toString(),
                origin,
                Collections.singletonMap("x-api-key", "secret"),
                5_000,
                AppPrivateTransferPlugin.DEFAULT_TIMEOUT_MS,
                true,
                AppPrivateTransferPlugin.MAX_CHAPTER_ARCHIVE_BYTES,
                null
            );
            fail("Expected DOWNLOAD_TOO_LARGE above 2 GiB chapter archive cap");
        } catch (AppPrivateTransferPlugin.TransferException error) {
            assertEquals(
                AppPrivateTransferPlugin.TransferFailure.DOWNLOAD_TOO_LARGE,
                error.failure
            );
            assertFalse(over2gTarget.exists());
        }

        // 3. Pre-header synchronous zipping delay times out when readTimeout is too short,
        // and succeeds when readTimeout matches DEFAULT_TIMEOUT_MS (60,000 ms).
        File shortReadTarget = new File(filesDir, "books/short-read.epub.partial");
        try {
            AppPrivateTransferPlugin.downloadToPrivateFile(
                filesDir,
                origin + "/delayed-cbz",
                shortReadTarget.toURI().toString(),
                origin,
                Collections.singletonMap("x-api-key", "secret"),
                10_000,
                80,
                true,
                AppPrivateTransferPlugin.MAX_CHAPTER_ARCHIVE_BYTES,
                null
            );
            fail("Expected pre-header read timeout when readTimeoutMs is shorter than zipping delay");
        } catch (AppPrivateTransferPlugin.TransferException error) {
            assertEquals(AppPrivateTransferPlugin.CODE_CONNECTION_ERROR, error.code);
            assertFalse(shortReadTarget.exists());
        }

        File fullReadTarget = new File(filesDir, "books/full-read.epub.partial");
        File savedDelayed = AppPrivateTransferPlugin.downloadToPrivateFile(
            filesDir,
            origin + "/delayed-cbz",
            fullReadTarget.toURI().toString(),
            origin,
            Collections.singletonMap("x-api-key", "secret"),
            10_000,
            AppPrivateTransferPlugin.DEFAULT_TIMEOUT_MS,
            true,
            AppPrivateTransferPlugin.MAX_CHAPTER_ARCHIVE_BYTES,
            null
        );
        assertTrue(savedDelayed.isFile());
        assertArrayEquals(zipSample, readBytes(savedDelayed));
    }

    private static File locateAndroidManifest() {
        File[] candidates = new File[] {
            new File("src/main/AndroidManifest.xml"),
            new File("app/src/main/AndroidManifest.xml"),
            new File("android/app/src/main/AndroidManifest.xml"),
        };
        for (File candidate : candidates) {
            if (candidate.isFile()) {
                return candidate;
            }
        }
        throw new IllegalStateException(
            "Could not locate AndroidManifest.xml from " + new File(".").getAbsolutePath()
        );
    }
}
