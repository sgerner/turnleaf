import AVFoundation
import Capacitor
import MediaPlayer
import UIKit
import WebKit

@objc(TurnleafBridgeViewController)
final class TurnleafBridgeViewController: CAPBridgeViewController {
    private var contentSizeObserver: NSObjectProtocol?

    override func webViewConfiguration(
        for instanceConfiguration: InstanceConfiguration
    ) -> WKWebViewConfiguration {
        let configuration = super.webViewConfiguration(for: instanceConfiguration)
        let script = WKUserScript(
            source: Self.dynamicTypeScript(for: resolvedContentSizeCategory()),
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        configuration.userContentController.addUserScript(script)
        return configuration
    }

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
        if bridge?.plugin(withName: "IOSNoteExport") == nil {
            bridge?.registerPluginInstance(TurnleafIOSNoteExportPlugin())
        }
        if bridge?.plugin(withName: "AppPrivateTransfer") == nil {
            bridge?.registerPluginInstance(AppPrivateTransferPlugin())
        }
        contentSizeObserver = NotificationCenter.default.addObserver(
            forName: UIContentSizeCategory.didChangeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.applyDynamicTypeScale()
        }
        applyDynamicTypeScale()
    }

    deinit {
        if let contentSizeObserver {
            NotificationCenter.default.removeObserver(contentSizeObserver)
        }
    }

    private func resolvedContentSizeCategory() -> UIContentSizeCategory {
        let category = traitCollection.preferredContentSizeCategory
        if category != .unspecified {
            return category
        }
        return UIApplication.shared.preferredContentSizeCategory
    }

    private static func dynamicTypeScale(for category: UIContentSizeCategory) -> CGFloat {
        let resolved = category == .unspecified ? .large : category
        let basePoints: CGFloat = 17
        let scaledPoints = UIFontMetrics(forTextStyle: .body).scaledValue(
            for: basePoints,
            compatibleWith: UITraitCollection(preferredContentSizeCategory: resolved)
        )
        return min(2, max(0.85, scaledPoints / basePoints))
    }

    private static func dynamicTypeScript(for category: UIContentSizeCategory) -> String {
        let resolved = category == .unspecified ? .large : category
        let scale = String(Double(dynamicTypeScale(for: resolved)))
        return """
        (() => {
          const applyScale = () =>
            document.documentElement?.style.setProperty('--turnleaf-text-scale', '\(scale)');
          if (document.documentElement) applyScale();
          else document.addEventListener('DOMContentLoaded', applyScale, { once: true });
        })();
        """
    }

    private func applyDynamicTypeScale() {
        let category = resolvedContentSizeCategory()
        webView?.evaluateJavaScript(Self.dynamicTypeScript(for: category)) { [weak self] _, error in
            if error == nil {
                self?.bridge?.triggerWindowJSEvent(eventName: "turnleafDynamicType")
            }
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

    private static let minActiveVolume: Float = 0.0625
    private static let maxActiveVolume: Float = 0.9375
    private static let deltaThreshold: Float = 0.01

    private weak var bridge: CAPBridgeProtocol?
    private weak var volumeView: MPVolumeView?
    private var volumeObservation: NSKeyValueObservation?
    private var didBecomeActiveObserver: NSObjectProtocol?
    private var lastVolume: Float = AVAudioSession.sharedInstance().outputVolume
    private var savedUserVolume: Float?
    fileprivate var enabled = false
    private var suppressing = false
    private var suppressionToken = 0

    deinit {
        if let didBecomeActiveObserver {
            NotificationCenter.default.removeObserver(didBecomeActiveObserver)
        }
    }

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

    private static func clampedVolume(_ value: Float) -> Float {
        min(maxActiveVolume, max(minActiveVolume, value))
    }

    private func startObserving() {
        guard volumeObservation == nil, let bridge else { return }
        configureAudioSession()
        installHiddenVolumeView(in: bridge)
        let currentVolume = AVAudioSession.sharedInstance().outputVolume
        savedUserVolume = currentVolume
        let targetVolume = Self.clampedVolume(currentVolume)
        lastVolume = targetVolume
        volumeObservation = AVAudioSession.sharedInstance().observe(\.outputVolume, options: [.new]) { [weak self] _, change in
            guard let self, let newVolume = change.newValue else { return }
            if Thread.isMainThread {
                self.handleVolumeChange(to: newVolume)
            } else {
                DispatchQueue.main.async { [weak self] in
                    self?.handleVolumeChange(to: newVolume)
                }
            }
        }
        if didBecomeActiveObserver == nil {
            didBecomeActiveObserver = NotificationCenter.default.addObserver(
                forName: UIApplication.didBecomeActiveNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                self?.handleDidBecomeActive()
            }
        }
        if abs(targetVolume - currentVolume) > 0.001 {
            restoreVolume(to: targetVolume)
        }
    }

    private func handleDidBecomeActive() {
        guard enabled, volumeObservation != nil else { return }
        configureAudioSession()
        let currentVolume = AVAudioSession.sharedInstance().outputVolume
        if savedUserVolume == nil || abs(currentVolume - lastVolume) > Self.deltaThreshold {
            savedUserVolume = currentVolume
        }
        let targetVolume = Self.clampedVolume(currentVolume)
        lastVolume = targetVolume
        if abs(targetVolume - currentVolume) > 0.001 {
            restoreVolume(to: targetVolume)
        }
    }

    private func stopObserving() {
        volumeObservation?.invalidate()
        volumeObservation = nil
        if let didBecomeActiveObserver {
            NotificationCenter.default.removeObserver(didBecomeActiveObserver)
            self.didBecomeActiveObserver = nil
        }
        suppressionToken += 1
        suppressing = false

        let volumeToRestore = savedUserVolume
        savedUserVolume = nil
        let existingView = volumeView
        volumeView = nil

        if let volumeToRestore,
           abs(volumeToRestore - AVAudioSession.sharedInstance().outputVolume) > 0.001,
           let slider = existingView?.subviews.compactMap({ $0 as? UISlider }).first {
            let clampedRestore = max(0, min(1, volumeToRestore))
            slider.setValue(clampedRestore, animated: false)
            slider.sendActions(for: .valueChanged)
            lastVolume = clampedRestore
            DispatchQueue.main.async {
                existingView?.removeFromSuperview()
            }
        } else {
            existingView?.removeFromSuperview()
        }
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
            return
        }
        guard UIApplication.shared.applicationState == .active else {
            savedUserVolume = newVolume
            lastVolume = newVolume
            return
        }

        let previousVolume = Self.clampedVolume(lastVolume)
        let delta = newVolume - lastVolume
        guard abs(delta) > Self.deltaThreshold else {
            lastVolume = newVolume
            return
        }

        let direction = delta > 0 ? "previous" : "next"
        emit(direction: direction)
        lastVolume = previousVolume
        restoreVolume(to: previousVolume)
    }

    private func emit(direction: String) {
        guard let bridge else { return }
        bridge.triggerWindowJSEvent(
            eventName: "turnleafVolumeButton",
            data: #"{"direction":"\#(direction)"}"#
        )
    }

    private func restoreVolume(to target: Float) {
        let clampedTarget = max(0, min(1, target))
        suppressionToken += 1
        let token = suppressionToken
        suppressing = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            guard let slider = self.volumeSlider else {
                if self.suppressionToken == token {
                    self.suppressing = false
                }
                return
            }
            slider.setValue(clampedTarget, animated: false)
            slider.sendActions(for: .valueChanged)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { [weak self] in
                guard let self, self.suppressionToken == token else { return }
                self.suppressing = false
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

@objc(TurnleafIOSNoteExportPlugin)
public final class TurnleafIOSNoteExportPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "TurnleafIOSNoteExportPlugin"
    public let jsName = "IOSNoteExport"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "exportMarkdown", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "exportDocument", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "exportText", returnType: CAPPluginReturnPromise),
    ]

    private enum ExportFormat {
        case markdown
        case json

        var fileExtension: String {
            switch self {
            case .markdown: return ".md"
            case .json: return ".json"
            }
        }

        var defaultStem: String {
            switch self {
            case .markdown: return "book-notes"
            case .json: return "turnleaf-notes-backup"
            }
        }
    }

    private static let maxExportBytes = 10 * 1_024 * 1_024
    private static let noteStagingFolder = "turnleaf-note-export"
    private static let textStagingFolder = "turnleaf-text-export"
    private var exportInFlight = false
    private var activeExport: IOSDocumentExportCoordinator?

    override public func load() {
        Self.cleanupStagedExports()
    }

    @objc func exportMarkdown(_ call: CAPPluginCall) {
        performExport(call, fallbackFormat: .markdown)
    }

    @objc func exportDocument(_ call: CAPPluginCall) {
        performExport(call, fallbackFormat: .markdown)
    }

    private func performExport(_ call: CAPPluginCall, fallbackFormat: ExportFormat) {
        guard let content = call.getString("content") ?? call.getString("markdown") else {
            call.reject("Export content is required.")
            return
        }

        let data = Data(content.utf8)
        guard data.count <= Self.maxExportBytes else {
            call.reject("Export content exceeds maximum export size.")
            return
        }

        let rawFilename = call.getString("filename") ?? call.getString("fileName")
        let format = Self.resolveFormat(
            mimeType: call.getString("mimeType"),
            rawFilename: rawFilename,
            fallback: fallbackFormat
        )
        let filename = Self.sanitizeFilename(
            rawFilename ?? (format.defaultStem + format.fileExtension),
            format: format
        )
        presentDocumentExport(
            data: data,
            filename: filename,
            stagingFolder: Self.noteStagingFolder,
            unavailableMessage: "Note export is unavailable.",
            stageFailureMessage: format == .json
                ? "Could not stage JSON backup."
                : "Could not stage Markdown notes.",
            call: call
        )
    }

    @objc func exportText(_ call: CAPPluginCall) {
        guard let content = call.getString("content") else {
            call.reject("Text content is required.")
            return
        }

        let data = Data(content.utf8)
        guard data.count <= Self.maxExportBytes else {
            call.reject("Text export exceeds maximum export size.")
            return
        }

        let requestedName = call.getString("filename") ?? call.getString("fileName") ?? "turnleaf-diagnostics.txt"
        let filename = Self.sanitizeTextFilename(requestedName)
        presentDocumentExport(
            data: data,
            filename: filename,
            stagingFolder: Self.textStagingFolder,
            unavailableMessage: "Text export is unavailable.",
            stageFailureMessage: "Could not stage text file.",
            call: call
        )
    }

    private func presentDocumentExport(
        data: Data,
        filename: String,
        stagingFolder: String,
        unavailableMessage: String,
        stageFailureMessage: String,
        call: CAPPluginCall
    ) {
        DispatchQueue.main.async { [weak self] in
            guard
                let self,
                !self.exportInFlight,
                let viewController = self.bridge?.viewController,
                viewController.viewIfLoaded?.window != nil,
                viewController.presentedViewController == nil
            else {
                call.reject(unavailableMessage)
                return
            }

            self.exportInFlight = true
            do {
                let stagedFile = try Self.stageDocument(
                    data,
                    filename: filename,
                    stagingFolder: stagingFolder
                )
                let coordinator = IOSDocumentExportCoordinator(
                    stagedFile: stagedFile,
                    filename: filename,
                    call: call
                ) { [weak self] in
                    self?.activeExport = nil
                    self?.exportInFlight = false
                }
                self.activeExport = coordinator

                let picker = UIDocumentPickerViewController(forExporting: [stagedFile], asCopy: true)
                picker.delegate = coordinator
                viewController.present(picker, animated: true) {
                    picker.presentationController?.delegate = coordinator
                }
            } catch {
                self.exportInFlight = false
                call.reject(stageFailureMessage)
            }
        }
    }

    private static func resolveFormat(
        mimeType: String?,
        rawFilename: String?,
        fallback: ExportFormat
    ) -> ExportFormat {
        if let normalizedMime = mimeType?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
            if normalizedMime == "application/json" || normalizedMime.hasSuffix("+json") {
                return .json
            }
            if normalizedMime == "text/markdown" || normalizedMime == "text/x-markdown" {
                return .markdown
            }
        }
        if let trimmedName = rawFilename?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           trimmedName.hasSuffix(".json") {
            return .json
        }
        return fallback
    }

    private static func stageDocument(
        _ data: Data,
        filename: String,
        stagingFolder: String
    ) throws -> URL {
        let stagingRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent(stagingFolder, isDirectory: true)
        try FileManager.default.createDirectory(at: stagingRoot, withIntermediateDirectories: true)

        let requestDirectory = stagingRoot.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: requestDirectory, withIntermediateDirectories: true)
        let stagedFile = requestDirectory.appendingPathComponent(filename, isDirectory: false)
        try data.write(to: stagedFile, options: .atomic)
        return stagedFile
    }

    private static func cleanupStagedExports() {
        for folder in [noteStagingFolder, textStagingFolder] {
            let stagingRoot = FileManager.default.temporaryDirectory
                .appendingPathComponent(folder, isDirectory: true)
            try? FileManager.default.removeItem(at: stagingRoot)
        }
    }

    private static func sanitizeFilename(_ raw: String, format: ExportFormat) -> String {
        switch format {
        case .json:
            return sanitizeExportFilename(
                raw,
                recognizedSuffixes: [".json"],
                extensionSuffix: format.fileExtension,
                fallbackStem: format.defaultStem
            )
        case .markdown:
            return sanitizeExportFilename(
                raw,
                recognizedSuffixes: [".markdown", ".md"],
                extensionSuffix: format.fileExtension,
                fallbackStem: format.defaultStem
            )
        }
    }

    private static func sanitizeTextFilename(_ raw: String) -> String {
        sanitizeExportFilename(
            raw,
            recognizedSuffixes: [".text", ".txt"],
            extensionSuffix: ".txt",
            fallbackStem: "turnleaf-diagnostics"
        )
    }

    private static func sanitizeExportFilename(
        _ raw: String,
        recognizedSuffixes: [String],
        extensionSuffix: String,
        fallbackStem: String
    ) -> String {
        var stem = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = stem.lowercased()
        for suffix in recognizedSuffixes where lower.hasSuffix(suffix) {
            stem.removeLast(suffix.count)
            break
        }

        var safeStem = ""
        var previousSeparator = false
        for character in stem {
            if character.isLetter || character.isNumber || character == "-" || character == "_" {
                safeStem.append(character)
                previousSeparator = false
            } else if !safeStem.isEmpty && !previousSeparator {
                safeStem.append("-")
                previousSeparator = true
            }
        }
        safeStem = String(safeStem.trimmingCharacters(in: CharacterSet(charactersIn: "-_")).prefix(80))
        return (safeStem.isEmpty ? fallbackStem : safeStem) + extensionSuffix
    }
}

private final class IOSDocumentExportCoordinator: NSObject, UIDocumentPickerDelegate,
    UIAdaptivePresentationControllerDelegate {
    private let stagedFile: URL
    private let filename: String
    private let call: CAPPluginCall
    private let onFinish: () -> Void
    private var completed = false

    init(
        stagedFile: URL,
        filename: String,
        call: CAPPluginCall,
        onFinish: @escaping () -> Void
    ) {
        self.stagedFile = stagedFile
        self.filename = filename
        self.call = call
        self.onFinish = onFinish
    }

    func documentPicker(
        _ controller: UIDocumentPickerViewController,
        didPickDocumentsAt urls: [URL]
    ) {
        finish(exported: !urls.isEmpty)
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        finish(exported: false)
    }

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        finish(exported: false)
    }

    private func finish(exported: Bool) {
        guard !completed else { return }
        completed = true
        try? FileManager.default.removeItem(at: stagedFile.deletingLastPathComponent())
        onFinish()
        if exported {
            call.resolve(["exported": true, "fileName": filename])
        } else {
            call.resolve(["exported": false])
        }
    }
}
