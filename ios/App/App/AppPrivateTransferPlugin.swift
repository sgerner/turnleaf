import Capacitor
import Darwin
import Foundation

@objc(AppPrivateTransferPlugin)
public final class AppPrivateTransferPlugin: CAPPlugin, CAPBridgedPlugin {
    private static let maxChapterArchiveBytes: Int64 = 2 * 1024 * 1024 * 1024
    private static let allowedHeaders: Set<String> = [
        "x-api-key",
        "accept",
        "cache-control",
        "if-none-match",
        "if-modified-since",
    ]

    public let identifier = "AppPrivateTransferPlugin"
    public let jsName = "AppPrivateTransfer"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "downloadFile", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancelTransfer", returnType: CAPPluginReturnPromise),
    ]

    private let transferLock = NSLock()
    private var transfers: [String: BoundedPrivateDownload] = [:]

    @objc func downloadFile(_ call: CAPPluginCall) {
        guard let rawURL = call.getString("url"),
              let url = URL(string: rawURL),
              let scheme = url.scheme?.lowercased(),
              ["http", "https"].contains(scheme),
              url.host != nil
        else {
            call.reject("Invalid download URL.", "OS-PLUG-FLTR-0005")
            return
        }

        guard let rawPath = call.getString("path"),
              let targetURL = privateTargetURL(rawPath)
        else {
            call.reject("Target path must use app-private storage.", "OS-PLUG-FLTR-0006")
            return
        }

        var headers: [String: String] = [:]
        for (key, value) in call.getObject("headers") ?? [:] {
            guard Self.allowedHeaders.contains(key.lowercased()), let value = value as? String else {
                call.reject("Invalid request header.", "OS-PLUG-FLTR-0004")
                return
            }
            headers[key] = value
        }

        let requestedMaximum = call.getInt("maxDownloadBytes")
        let maxBytes = requestedMaximum.flatMap { $0 > 0 ? Int64($0) : nil }
            .map { min($0, Self.maxChapterArchiveBytes) } ?? Self.maxChapterArchiveBytes
        let readTimeout = max(1, call.getInt("readTimeout", 60_000))
        let transferID = call.getString("transferId") ?? call.callbackId ?? UUID().uuidString
        let operation = BoundedPrivateDownload(
            call: call,
            url: url,
            targetURL: targetURL,
            headers: headers,
            maxBytes: maxBytes,
            timeout: TimeInterval(readTimeout) / 1_000,
            onFinish: { [weak self] finished in
                self?.removeTransfer(transferID, matching: finished)
            },
            onProgress: { [weak self] event in
                self?.notifyListeners("progress", data: event)
            }
        )

        transferLock.lock()
        let previous = transfers.updateValue(operation, forKey: transferID)
        transferLock.unlock()
        previous?.cancel()
        operation.start()
    }

    @objc func cancelTransfer(_ call: CAPPluginCall) {
        let transferID = call.getString("transferId") ?? ""
        transferLock.lock()
        let operation = transfers[transferID]
        transferLock.unlock()
        operation?.cancel()
        call.resolve()
    }

    private func removeTransfer(_ transferID: String, matching operation: BoundedPrivateDownload) {
        transferLock.lock()
        if transfers[transferID] === operation {
            transfers.removeValue(forKey: transferID)
        }
        transferLock.unlock()
    }

    private func privateTargetURL(_ rawPath: String) -> URL? {
        guard let target = URL(string: rawPath), target.isFileURL,
              let documentRoot = FileManager.default.urls(
                for: .documentDirectory,
                in: .userDomainMask
              ).first?.standardizedFileURL
        else {
            return nil
        }

        let rootPath = documentRoot.resolvingSymlinksInPath().standardizedFileURL.path
        let standardizedTarget = target.standardizedFileURL
        let canonicalTarget = standardizedTarget.resolvingSymlinksInPath().standardizedFileURL
        let canonicalParent = standardizedTarget.deletingLastPathComponent()
            .resolvingSymlinksInPath().standardizedFileURL
        guard canonicalTarget.path.hasPrefix(rootPath + "/"),
              canonicalParent.path == rootPath || canonicalParent.path.hasPrefix(rootPath + "/")
        else {
            return nil
        }
        return standardizedTarget
    }
}

private final class BoundedPrivateDownload: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private static let storageFullErrorCode = "OS-PLUG-FLTR-0012"
    private static let storageFullErrorMessage = "Insufficient storage space on device."

    private static func isStorageFullErrno(_ code: Int32) -> Bool {
        code == ENOSPC || code == EDQUOT
    }

    private static func isStorageFullError(_ error: Error) -> Bool {
        var cursor: Error? = error
        var depth = 0
        while let current = cursor, depth < 8 {
            if let posix = current as? POSIXError,
               posix.code == .ENOSPC || posix.code == .EDQUOT
            {
                return true
            }
            if let cocoa = current as? CocoaError,
               cocoa.code == .fileWriteOutOfSpace
            {
                return true
            }
            let nsError = current as NSError
            if nsError.domain == NSPOSIXErrorDomain,
               let posixErrno = Int32(exactly: nsError.code),
               isStorageFullErrno(posixErrno)
            {
                return true
            }
            if nsError.domain == NSCocoaErrorDomain,
               nsError.code == CocoaError.Code.fileWriteOutOfSpace.rawValue
            {
                return true
            }
            cursor = nsError.userInfo[NSUnderlyingErrorKey] as? Error
            depth += 1
        }
        return false
    }

    private let call: CAPPluginCall
    private let url: URL
    private let targetURL: URL
    private let headers: [String: String]
    private let maxBytes: Int64
    private let timeout: TimeInterval
    private let onFinish: (BoundedPrivateDownload) -> Void
    private let onProgress: (JSObject) -> Void
    // Start, cancellation, and URLSession callbacks share this serial queue.
    private let delegateQueue = OperationQueue()
    private var session: URLSession?
    private var task: URLSessionDataTask?
    private var file: FileHandle?
    private var createdTarget = false
    private var bytesWritten: Int64 = 0
    private var contentLength: Int64 = -1
    private var lastProgressReport = Date.distantPast
    private var completed = false

    init(
        call: CAPPluginCall,
        url: URL,
        targetURL: URL,
        headers: [String: String],
        maxBytes: Int64,
        timeout: TimeInterval,
        onFinish: @escaping (BoundedPrivateDownload) -> Void,
        onProgress: @escaping (JSObject) -> Void
    ) {
        self.call = call
        self.url = url
        self.targetURL = targetURL
        self.headers = headers
        self.maxBytes = maxBytes
        self.timeout = timeout
        self.onFinish = onFinish
        self.onProgress = onProgress
        super.init()
        delegateQueue.maxConcurrentOperationCount = 1
    }

    func start() {
        delegateQueue.addOperation { self.startRequest() }
    }

    private func startRequest() {
        guard !completed else { return }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        request.httpMethod = "GET"
        headers.forEach { request.setValue($0.value, forHTTPHeaderField: $0.key) }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = timeout
        let session = URLSession(configuration: configuration, delegate: self, delegateQueue: delegateQueue)
        self.session = session
        let task = session.dataTask(with: request)
        self.task = task
        task.resume()
    }

    func cancel() {
        delegateQueue.addOperation {
            if let task = self.task {
                task.cancel()
            } else {
                self.finish(message: "Download cancelled.", code: "OS-PLUG-FLTR-0011")
            }
        }
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }

    func urlSession(
        _ session: URLSession,
        dataTask: URLSessionDataTask,
        didReceive response: URLResponse,
        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
    ) {
        guard !completed, let response = response as? HTTPURLResponse else {
            completionHandler(.cancel)
            finish(message: "The server returned an invalid response.", code: "OS-PLUG-FLTR-0011")
            return
        }
        guard (200..<300).contains(response.statusCode) else {
            completionHandler(.cancel)
            let responseHeaders = response.allHeaderFields.reduce(into: [String: String]()) { result, entry in
                guard let key = entry.key as? String else { return }
                result[key] = String(describing: entry.value)
            }
            finish(
                message: "HTTP request failed.",
                code: "OS-PLUG-FLTR-0010",
                data: ["httpStatus": response.statusCode, "headers": responseHeaders]
            )
            return
        }

        let expectedLength = response.expectedContentLength
        if expectedLength > maxBytes {
            completionHandler(.cancel)
            finish(message: "Downloaded file exceeds maximum allowed size.", code: "OS-PLUG-FLTR-0011")
            return
        }

        do {
            let descriptor = Darwin.open(
                targetURL.path,
                O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW,
                mode_t(0o600)
            )
            guard descriptor >= 0 else {
                let openErrno = errno
                if Self.isStorageFullErrno(openErrno) {
                    throw NSError(domain: NSPOSIXErrorDomain, code: Int(openErrno))
                }
                throw CocoaError(.fileWriteUnknown)
            }
            file = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
            createdTarget = true
            contentLength = expectedLength
            completionHandler(.allow)
        } catch {
            completionHandler(.cancel)
            if Self.isStorageFullError(error) {
                finish(message: Self.storageFullErrorMessage, code: Self.storageFullErrorCode)
            } else {
                finish(message: "Could not open private target file safely.", code: "OS-PLUG-FLTR-0006")
            }
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard !completed else { return }
        let chunkLength = Int64(data.count)
        guard chunkLength <= maxBytes - bytesWritten else {
            finish(message: "Downloaded file exceeds maximum allowed size.", code: "OS-PLUG-FLTR-0011")
            task?.cancel()
            return
        }

        do {
            try file?.write(contentsOf: data)
            bytesWritten += chunkLength
            reportProgress(url: dataTask.originalRequest?.url?.absoluteString ?? url.absoluteString)
        } catch {
            if Self.isStorageFullError(error) {
                finish(message: Self.storageFullErrorMessage, code: Self.storageFullErrorCode)
            } else {
                finish(message: "Could not write private target file.", code: "OS-PLUG-FLTR-0011")
            }
            task?.cancel()
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard !completed else { return }
        if let error {
            let code = (error as? URLError)?.code == .cancelled
                ? "OS-PLUG-FLTR-0011"
                : "OS-PLUG-FLTR-0008"
            finish(message: "Failed to connect to server.", code: code)
            return
        }

        do {
            try file?.synchronize()
            try file?.close()
            file = nil
            completed = true
            call.resolve(["path": targetURL.absoluteString])
            onFinish(self)
            session.finishTasksAndInvalidate()
        } catch {
            if Self.isStorageFullError(error) {
                finish(message: Self.storageFullErrorMessage, code: Self.storageFullErrorCode)
            } else {
                finish(message: "Could not write private target file.", code: "OS-PLUG-FLTR-0011")
            }
        }
    }

    private func reportProgress(url: String) {
        let now = Date()
        guard now.timeIntervalSince(lastProgressReport) >= 0.1 else { return }
        lastProgressReport = now
        if call.getBool("progress", false) {
            notifyProgress(url: url)
        }
    }

    private func notifyProgress(url: String) {
        let event: JSObject = [
            "type": "download",
            "url": url,
            "bytes": Int(bytesWritten),
            "contentLength": Int(contentLength),
            "lengthComputable": contentLength > 0,
        ]
        onProgress(event)
    }

    private func finish(message: String, code: String, data: [String: Any] = [:]) {
        guard !completed else { return }
        completed = true
        try? file?.close()
        file = nil
        if createdTarget {
            try? FileManager.default.removeItem(at: targetURL)
            createdTarget = false
        }
        var errorData = data
        errorData["code"] = code
        errorData["message"] = message
        call.reject(message, code, nil, errorData)
        onFinish(self)
        session?.finishTasksAndInvalidate()
    }
}
