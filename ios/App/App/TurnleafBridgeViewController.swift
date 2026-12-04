import AVFoundation
import Capacitor
import MediaPlayer
import UIKit

@objc(TurnleafBridgeViewController)
final class TurnleafBridgeViewController: CAPBridgeViewController {
    override func viewDidLoad() {
        TurnleafReaderChromeController.shared.setEnabled(false)
        TurnleafVolumeButtonsController.shared.setEnabled(false)
        super.viewDidLoad()
        if bridge?.plugin(withName: "VolumeButtons") == nil {
            bridge?.registerPluginInstance(TurnleafVolumeButtonsPlugin())
        }
        if bridge?.plugin(withName: "ReaderChrome") == nil {
            bridge?.registerPluginInstance(TurnleafReaderChromePlugin())
        }
        if bridge?.plugin(withName: "KeepAwake") == nil {
            bridge?.registerPluginInstance(TurnleafKeepAwakePlugin())
        }
        if bridge?.plugin(withName: "SqliteReset") == nil {
            bridge?.registerPluginInstance(TurnleafSqliteResetPlugin())
        }
    }

    override var preferredScreenEdgesDeferringSystemGestures: UIRectEdge {
        TurnleafReaderChromeController.shared.enabled ? [.bottom] : []
    }
}

@objc(TurnleafVolumeButtonsPlugin)
public final class TurnleafVolumeButtonsPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "TurnleafVolumeButtonsPlugin"
    public let jsName = "VolumeButtons"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "setEnabled", returnType: CAPPluginReturnPromise),
    ]

    override public func load() {
        TurnleafVolumeButtonsController.shared.attach(to: bridge)
    }

    @objc func setEnabled(_ call: CAPPluginCall) {
        let enabled = call.getBool("enabled", false)
        DispatchQueue.main.async { [weak self] in
            TurnleafVolumeButtonsController.shared.attach(to: self?.bridge)
            TurnleafVolumeButtonsController.shared.setEnabled(enabled)
            call.resolve()
        }
    }
}

@objc(TurnleafReaderChromePlugin)
public final class TurnleafReaderChromePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "TurnleafReaderChromePlugin"
    public let jsName = "ReaderChrome"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "setEnabled", returnType: CAPPluginReturnPromise),
    ]

    override public func load() {
        TurnleafReaderChromeController.shared.attach(to: bridge)
    }

    @objc func setEnabled(_ call: CAPPluginCall) {
        let enabled = call.getBool("enabled", false)
        DispatchQueue.main.async { [weak self] in
            TurnleafReaderChromeController.shared.attach(to: self?.bridge)
            TurnleafReaderChromeController.shared.setEnabled(enabled)
            call.resolve()
        }
    }
}

final class TurnleafVolumeButtonsController {
    static let shared = TurnleafVolumeButtonsController()

    private weak var bridge: CAPBridgeProtocol?
    private weak var volumeView: MPVolumeView?
    private var volumeObservation: NSKeyValueObservation?
    private var lastVolume: Float = AVAudioSession.sharedInstance().outputVolume
    fileprivate var enabled = false
    private var suppressing = false

    func attach(to bridge: CAPBridgeProtocol?) {
        self.bridge = bridge
        if enabled {
            startObserving()
        }
    }

    func setEnabled(_ enabled: Bool) {
        self.enabled = enabled
        if enabled {
            startObserving()
        } else {
            stopObserving()
        }
    }

    private func startObserving() {
        guard volumeObservation == nil, let bridge else { return }
        configureAudioSession()
        installHiddenVolumeView(in: bridge)
        lastVolume = AVAudioSession.sharedInstance().outputVolume
        volumeObservation = AVAudioSession.sharedInstance().observe(\.outputVolume, options: [.new]) { [weak self] _, change in
            guard let self, let newVolume = change.newValue else { return }
            self.handleVolumeChange(to: newVolume)
        }
    }

    private func stopObserving() {
        volumeObservation?.invalidate()
        volumeObservation = nil
        volumeView?.removeFromSuperview()
        volumeView = nil
        suppressing = false
    }

    private func configureAudioSession() {
        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(.ambient, mode: .default, options: [.mixWithOthers])
        try? session.setActive(true)
    }

    private func installHiddenVolumeView(in bridge: CAPBridgeProtocol) {
        guard volumeView == nil else { return }
        guard let view = bridge.viewController?.view else { return }

        let volumeView = MPVolumeView(frame: CGRect(x: -1_000, y: -1_000, width: 1, height: 1))
        volumeView.alpha = 0.01
        volumeView.isUserInteractionEnabled = false
        volumeView.showsVolumeSlider = true
        view.addSubview(volumeView)
        self.volumeView = volumeView
    }

    private func handleVolumeChange(to newVolume: Float) {
        guard enabled, !suppressing else {
            lastVolume = newVolume
            return
        }

        let previousVolume = lastVolume
        let delta = newVolume - lastVolume
        guard abs(delta) > 0.01 else {
            lastVolume = newVolume
            return
        }

        let direction = delta > 0 ? "previous" : "next"
        emit(direction: direction)
        lastVolume = previousVolume
        restoreVolume(to: max(0, min(1, previousVolume)))
    }

    private func emit(direction: String) {
        guard let bridge else { return }
        bridge.triggerWindowJSEvent(
            eventName: "turnleafVolumeButton",
            data: #"{"direction":"\#(direction)"}"#
        )
    }

    private func restoreVolume(to target: Float) {
        guard let slider = volumeSlider else { return }
        suppressing = true
        DispatchQueue.main.async { [weak self] in
            slider.setValue(target, animated: false)
            slider.sendActions(for: .valueChanged)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) {
                self?.suppressing = false
            }
        }
    }

    private var volumeSlider: UISlider? {
        volumeView?.subviews.compactMap { $0 as? UISlider }.first
    }
}

@objc(TurnleafKeepAwakePlugin)
public final class TurnleafKeepAwakePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "TurnleafKeepAwakePlugin"
    public let jsName = "KeepAwake"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "setEnabled", returnType: CAPPluginReturnPromise),
    ]

    @objc func setEnabled(_ call: CAPPluginCall) {
        let enabled = call.getBool("enabled", false)
        DispatchQueue.main.async {
            UIApplication.shared.isIdleTimerDisabled = enabled
            call.resolve()
        }
    }
}

@objc(TurnleafSqliteResetPlugin)
public final class TurnleafSqliteResetPlugin: CAPPlugin, CAPBridgedPlugin {
    private static let databaseFile = "turnleafSQLite.db"
    private static let stagedSuffix = ".reset-staged"
    private static let resetPendingMarker = "turnleafSQLite.reset-pending"
    private static let sidecarFiles = [
        "\(databaseFile)-shm",
        "\(databaseFile)-journal",
        "\(databaseFile)-wal",
    ]
    private static let allowedFiles = [
        databaseFile,
        "\(databaseFile)-wal",
        "\(databaseFile)-shm",
        "\(databaseFile)-journal",
    ]

    public let identifier = "TurnleafSqliteResetPlugin"
    public let jsName = "SqliteReset"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "deleteDatabase", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getResetStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "markResetPending", returnType: CAPPluginReturnPromise),
    ]

    private func resolveValidatedDatabaseDirectory(_ call: CAPPluginCall) throws -> URL? {
        let requested = call.getString("database") ?? "turnleaf"
        guard requested == "turnleaf" || requested == Self.databaseFile else {
            call.reject("Unsupported database name.")
            return nil
        }

        let configuredLocation =
            bridge?.config.getPluginConfig("CapacitorSQLite").getString("iosDatabaseLocation")
            ?? "Documents"
        return try Self.resolveDatabaseDirectory(location: configuredLocation)
    }

    @objc func markResetPending(_ call: CAPPluginCall) {
        do {
            guard let directoryURL = try resolveValidatedDatabaseDirectory(call) else {
                return
            }
            try Self.ensureResetPendingMarker(in: directoryURL, fileManager: .default)
            call.resolve()
        } catch {
            call.reject("Could not record pending SQLite reset.")
        }
    }

    @objc func getResetStatus(_ call: CAPPluginCall) {
        do {
            guard let directoryURL = try resolveValidatedDatabaseDirectory(call) else {
                return
            }
            call.resolve([
                "pending": Self.isResetPending(in: directoryURL, fileManager: .default),
            ])
        } catch {
            call.reject("Could not inspect SQLite reset status.")
        }
    }

    @objc func deleteDatabase(_ call: CAPPluginCall) {
        do {
            guard let directoryURL = try resolveValidatedDatabaseDirectory(call) else {
                return
            }
            let fileManager = FileManager.default
            try Self.ensureResetPendingMarker(in: directoryURL, fileManager: fileManager)

            for fileName in Self.allowedFiles {
                let liveURL = directoryURL.appendingPathComponent(fileName)
                let stagedURL = directoryURL.appendingPathComponent(fileName + Self.stagedSuffix)
                guard fileManager.fileExists(atPath: liveURL.path) else {
                    continue
                }
                do {
                    try Self.removeIfPresent(at: stagedURL, fileManager: fileManager)
                    try fileManager.moveItem(at: liveURL, to: stagedURL)
                } catch {
                    Self.rollbackStagedFiles(in: directoryURL, fileManager: fileManager)
                    throw error
                }
            }

            var committedDataDeleted = false
            for fileName in Self.sidecarFiles + [Self.databaseFile] {
                let stagedURL = directoryURL.appendingPathComponent(fileName + Self.stagedSuffix)
                guard fileManager.fileExists(atPath: stagedURL.path) else {
                    continue
                }
                do {
                    try Self.removeIfPresent(at: stagedURL, fileManager: fileManager)
                    if fileName.hasSuffix("-wal") || fileName.hasSuffix("-journal") {
                        committedDataDeleted = true
                    }
                } catch {
                    if !committedDataDeleted {
                        Self.rollbackStagedFiles(in: directoryURL, fileManager: fileManager)
                    }
                    throw error
                }
            }

            for fileName in Self.allowedFiles {
                let liveURL = directoryURL.appendingPathComponent(fileName)
                let stagedURL = directoryURL.appendingPathComponent(fileName + Self.stagedSuffix)
                if fileManager.fileExists(atPath: liveURL.path)
                    || fileManager.fileExists(atPath: stagedURL.path)
                {
                    if !committedDataDeleted {
                        Self.rollbackStagedFiles(in: directoryURL, fileManager: fileManager)
                    }
                    throw NSError(
                        domain: "TurnleafSqliteResetPlugin",
                        code: 5,
                        userInfo: [
                            NSLocalizedDescriptionKey:
                                "Database reset left residual file for \(fileName).",
                        ]
                    )
                }
            }

            let markerURL = directoryURL.appendingPathComponent(Self.resetPendingMarker)
            try Self.removeIfPresent(at: markerURL, fileManager: fileManager)
            call.resolve()
        } catch {
            call.reject("Could not delete local SQLite files.")
        }
    }

    private static func ensureResetPendingMarker(in directoryURL: URL, fileManager: FileManager) throws {
        try fileManager.createDirectory(at: directoryURL, withIntermediateDirectories: true)
        let markerURL = directoryURL.appendingPathComponent(resetPendingMarker)
        if !fileManager.fileExists(atPath: markerURL.path) {
            try Data("pending\n".utf8).write(to: markerURL, options: .atomic)
        }
    }

    private static func isResetPending(in directoryURL: URL, fileManager: FileManager) -> Bool {
        let markerURL = directoryURL.appendingPathComponent(resetPendingMarker)
        if fileManager.fileExists(atPath: markerURL.path) {
            return true
        }
        for fileName in allowedFiles {
            let stagedURL = directoryURL.appendingPathComponent(fileName + stagedSuffix)
            if fileManager.fileExists(atPath: stagedURL.path) {
                return true
            }
        }
        return false
    }

    private static func rollbackStagedFiles(in directoryURL: URL, fileManager: FileManager) {
        for fileName in allowedFiles {
            let liveURL = directoryURL.appendingPathComponent(fileName)
            let stagedURL = directoryURL.appendingPathComponent(fileName + stagedSuffix)
            if fileManager.fileExists(atPath: stagedURL.path),
                !fileManager.fileExists(atPath: liveURL.path)
            {
                try? fileManager.moveItem(at: stagedURL, to: liveURL)
            }
        }
    }

    private static func removeIfPresent(at url: URL, fileManager: FileManager) throws {
        guard fileManager.fileExists(atPath: url.path) else {
            return
        }
        do {
            try fileManager.removeItem(at: url)
        } catch let error as NSError where error.domain == NSCocoaErrorDomain
            && error.code == NSFileNoSuchFileError
        {
            return
        }
    }

    private static func resolveDatabaseDirectory(location: String) throws -> URL {
        let parts = location.split(separator: "/", maxSplits: 1, omittingEmptySubsequences: false)
        guard let rootPart = parts.first, !rootPart.isEmpty else {
            throw NSError(
                domain: "TurnleafSqliteResetPlugin",
                code: 1,
                userInfo: [NSLocalizedDescriptionKey: "Invalid database location."]
            )
        }

        let root = String(rootPart)
        let fileManager = FileManager.default
        let baseURL: URL
        if root == "Documents" || root == "default" {
            guard let url = fileManager.urls(for: .documentDirectory, in: .userDomainMask).first else {
                throw NSError(
                    domain: "TurnleafSqliteResetPlugin",
                    code: 2,
                    userInfo: [NSLocalizedDescriptionKey: "Documents directory is unavailable."]
                )
            }
            baseURL = url
        } else if root == "Library" {
            guard let url = fileManager.urls(for: .libraryDirectory, in: .userDomainMask).first else {
                throw NSError(
                    domain: "TurnleafSqliteResetPlugin",
                    code: 2,
                    userInfo: [NSLocalizedDescriptionKey: "Library directory is unavailable."]
                )
            }
            baseURL = url
        } else if root == "Applications" {
            guard let url = fileManager.urls(for: .applicationDirectory, in: .userDomainMask).first else {
                throw NSError(
                    domain: "TurnleafSqliteResetPlugin",
                    code: 2,
                    userInfo: [NSLocalizedDescriptionKey: "Application directory is unavailable."]
                )
            }
            baseURL = url
        } else if root == "tmp" {
            baseURL = fileManager.temporaryDirectory
        } else if root.caseInsensitiveCompare("cache") == .orderedSame {
            guard let url = fileManager.urls(for: .cachesDirectory, in: .userDomainMask).first else {
                throw NSError(
                    domain: "TurnleafSqliteResetPlugin",
                    code: 2,
                    userInfo: [NSLocalizedDescriptionKey: "Caches directory is unavailable."]
                )
            }
            baseURL = url
        } else {
            throw NSError(
                domain: "TurnleafSqliteResetPlugin",
                code: 3,
                userInfo: [NSLocalizedDescriptionKey: "Unsupported database location."]
            )
        }

        guard parts.count > 1 else {
            return baseURL
        }

        let subsegments = parts[1].split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        if subsegments.contains(where: { $0.isEmpty || $0 == "." || $0 == ".." }) {
            throw NSError(
                domain: "TurnleafSqliteResetPlugin",
                code: 4,
                userInfo: [NSLocalizedDescriptionKey: "Invalid database subpath."]
            )
        }

        return subsegments.reduce(baseURL) { $0.appendingPathComponent($1) }
    }
}

final class TurnleafReaderChromeController {
    static let shared = TurnleafReaderChromeController()

    private weak var bridge: CAPBridgeProtocol?
    fileprivate var enabled = false

    func attach(to bridge: CAPBridgeProtocol?) {
        self.bridge = bridge
        refresh()
    }

    func setEnabled(_ enabled: Bool) {
        self.enabled = enabled
        refresh()
    }

    private func refresh() {
        let apply = { [weak self] in
            guard let self, let bridge = self.bridge, let viewController = bridge.viewController else {
                return
            }
            viewController.setNeedsUpdateOfScreenEdgesDeferringSystemGestures()
        }
        if Thread.isMainThread {
            apply()
        } else {
            DispatchQueue.main.async(execute: apply)
        }
    }
}
