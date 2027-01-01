import AppKit
import Carbon
import CoreGraphics
import CoreVideo
import CryptoKit
import Foundation
import ImageIO
@preconcurrency import ScreenCaptureKit
import UniformTypeIdentifiers
import ComputerCore

/// Cached frame metadata retained in memory so subsequent pointer actions
/// referencing `(observation_id, frame_id)` map coordinates against the exact
/// geometry and desktop bounds captured for that frame.
public struct RecordedFrameMetadata: Sendable {
    public let observationId: String
    public let frameId: String
    public let target: Target?
    public let geometry: FrameGeometry
    public let captureBounds: Rect
    public let capturedAt: Double
    var clickEvidence: WindowClickEvidence? = nil
}

/// Only OCR-bearing window observations supply a local appearance check. Keep
/// two bits per sample (at most 1 KiB per label) in the existing bounded
/// frame cache; never retain the image, its text, or the provider's backing data.
package struct WindowClickEvidence: Sendable {
    let window: CursorWindow
    let geometry: FrameGeometry
    let labels: [Label]

    static func stale() -> ComputerAPIError {
        ComputerAPIError(httpStatus: 409, code: "stale_observation",
                         message: "The observed window or label changed. Observe it again before clicking.",
                         retryable: true)
    }

    struct Label: Sendable {
        let desktop: CGRect
        let pixels: Rect
        private struct Strokes: Sendable {
            var dark: UInt64 = 0
            var light: UInt64 = 0
        }
        private let mask: [Strokes]

        init(block: OCRTextBlock, image: CGImage) {
            desktop = block.desktopBounds?.cgRect ?? .null
            // Keep the hit region exact. Sample a glyph-height of context at
            // either end of this line too: OCR's old ink box alone cannot see
            // a new prefix/suffix, including one separated by a word space.
            let line = block.bounds.cgRect
            let left = max(0, line.minX - line.height)
            let right = min(CGFloat(image.width), line.maxX + line.height)
            pixels = Rect(x: left, y: line.minY, width: right - left, height: line.height)
            mask = Self.shape(image, pixels)
        }

        // The outer thirds of local contrast carry stroke and background.
        // Ignore the anti-aliased middle: selecting text can invert polarity
        // and change glyph smoothing without moving or replacing the label.
        private static func shape(_ image: CGImage, _ pixels: Rect) -> [Strokes] {
            let samples = HFRFrameRingBuffer.sampleLumaGrid(cgImage: image, region: pixels)
            guard let low = samples.min(), let high = samples.max(), high > low else { return [] }
            let third = (high - low) / 3
            var bits = [Strokes](repeating: Strokes(), count: (samples.count + 63) / 64)
            for i in samples.indices {
                let bit = UInt64(1) << (i % 64)
                if samples[i] <= low + third { bits[i / 64].dark |= bit }
                if samples[i] >= high - third { bits[i / 64].light |= bit }
            }
            return bits
        }

        func matches(_ image: CGImage) -> Bool {
            let other = Self.shape(image, pixels)
            guard !mask.isEmpty, mask.count == other.count else { return false }
            var changed = 0, inverted = 0, light = 0, dark = 0
            for (a, b) in zip(mask, other) {
                changed += ((a.dark & b.light) | (a.light & b.dark)).nonzeroBitCount
                inverted += ((a.light & b.light) | (a.dark & b.dark)).nonzeroBitCount
                light += a.light.nonzeroBitCount
                dark += a.dark.nonzeroBitCount
            }
            // Bound residual edge noise by the smaller population, not by
            // whitespace. Don't let a long label hide a changed final digit.
            return min(changed, inverted) <= min(3, min(light, dark) / 50)
        }
    }
}

/// Strict 3-tier Screen Capture Engine enforcing zero idle recording, bounded on-demand
/// capture and policy fail-closed denials; read-only capture is never Secure-Event-Input gated.
///
/// Hard invariants:
/// - **Read-only capture is never Secure-Event-Input gated**: macOS itself redacts secure content
///   from screen capture, and `PolicyEngine.evaluateInput` is the only place Secure Event Input
///   refuses anything (input injection). Screenshots, OCR and stream frames keep working while a
///   password field is focused.
/// - **Tier 0 (`ax`, `ax_diff`)**: NEVER calls any ScreenCaptureKit API.
/// - **Tier 1 (`window_screenshot`, `screenshot`)**: Takes ONE on-demand GPU-scaled frame via
///   `SCScreenshotManager.captureImage(contentFilter:configuration:)` while excluding
///   `com.local-operator.computer`'s own windows and hard-denied apps. Allocates ZERO persistent `SCStream`.
/// - **Tier 2 (`mode: "stream"` read-only lease OR opt-in `capture_stream` on `mode: "input"` lease)**:
///   Explicit opt-in TTL-bounded `SCStream` (1–30 fps, `queueDepth = 4`, ≤64 MB zero-copy `CVPixelBuffer`
///   ring buffer, lazy JPEG/PNG encode ONLY on `observe(mode: "stream_frames")` read).
///   Torn down synchronously BEFORE acknowledging lease release, expiry, or user interruption.
public final class ScreenCaptureEngine: NSObject, @unchecked Sendable, SCStreamOutput, SCStreamDelegate {
    private struct CachedContentFilter {
        let appId: String?
        let windowId: String?
        let windowScoped: Bool
        let displayId: String?
        let epoch: UInt64
        let createdAt: Double
        let filter: SCContentFilter
        let window: CursorWindow?
        let logicalBounds: Rect
        let backingScale: Double
        let windowTitle: String?
    }

    private let policy: PolicyEngine
    private let focusEpoch: FocusEpochTracker
    private let windowTitleResolver: (@Sendable (pid_t, String?) -> String?)?
    private let systemSettingsOnScreenProbe: @Sendable () -> Bool
    private let lock = NSLock()

    /// Active Tier 2 stream (MUST be `nil` whenever no active stream/input+capture_stream lease exists).
    private var activeStream: SCStream?
    private var activeStreamLeaseId: String?
    private var activeStreamTarget: Target?
    private var activeStreamConfig: CaptureStreamConfig?
    private var activeStreamBounds: Rect?
    private var activeStreamCropRect: Rect?
    private var activeStreamNativeWidth: Int = 1
    private var activeStreamNativeHeight: Int = 1
    private var activeStreamWindowTitle: String?
    private var activeStreamPaused: Bool = false
    private let streamSampleQueue = DispatchQueue(label: "com.local-operator.computer.scstream.samples")

    /// Bounded ≤64 MB zero-copy `CVPixelBuffer` ring buffer for HFR watch-and-act video.
    public let ringBuffer: HFRFrameRingBuffer

    /// Cached `SCContentFilter` for the active leased window/display, invalidated immediately
    /// on `focusEpoch` changes or after 500 ms so repeated screenshots skip `SCShareableContent` enumeration.
    private var cachedFilter: CachedContentFilter?
    private static let filterCacheTTLSeconds: Double = 0.50

    /// Bounded LRU of recent captured frames (single-shot + HFR stream frames) so pointer
    /// actions resolve exact coordinates immediately without re-capturing.
    private var frameCache: [String: RecordedFrameMetadata] = [:]
    private var frameCacheOrder: [String] = []
    private let maxCachedFrames = 64

    public struct CaptureOutput: Sendable {
        public let frame: CapturedFrame
        public let windowTitle: String?
        public let windowBounds: Rect
        public let cgImage: CGImage?
        public let window: CursorWindow?

        public init(
            frame: CapturedFrame,
            windowTitle: String?,
            windowBounds: Rect,
            cgImage: CGImage? = nil,
            window: CursorWindow? = nil
        ) {
            self.frame = frame
            self.windowTitle = windowTitle
            self.windowBounds = windowBounds
            self.cgImage = cgImage
            self.window = window
        }
    }

    public struct StreamFramesOutput: Sendable {
        public let frames: [StreamFrameItem]
        public let telemetry: StreamTelemetry
        public let windowTitle: String?
        public let windowBounds: Rect?
    }

    public init(
        policy: PolicyEngine,
        focusEpoch: FocusEpochTracker = FocusEpochTracker(),
        windowTitleResolver: (@Sendable (pid_t, String?) -> String?)? = nil,
        systemSettingsOnScreenProbe: (@Sendable () -> Bool)? = nil
    ) {
        self.policy = policy
        self.focusEpoch = focusEpoch
        self.windowTitleResolver = windowTitleResolver
        self.systemSettingsOnScreenProbe = systemSettingsOnScreenProbe ?? Self.defaultIsSystemSettingsOnScreen
        self.ringBuffer = HFRFrameRingBuffer()
        super.init()
    }

    private static func defaultIsSystemSettingsOnScreen() -> Bool {
        let settingsPIDs = Set(
            PolicyEngine.systemSettingsBundleIDs.flatMap { bid in
                NSRunningApplication.runningApplications(withBundleIdentifier: bid)
                    .filter { !$0.isTerminated }
                    .map(\.processIdentifier)
            }
        )
        guard !settingsPIDs.isEmpty else { return false }
        guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
            return true
        }
        return list.contains { dict in
            guard let pid = (dict[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
                  settingsPIDs.contains(pid),
                  let layer = (dict[kCGWindowLayer as String] as? NSNumber)?.intValue,
                  layer >= 0 && layer <= 8
            else { return false }
            let alpha = (dict[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
            return alpha > 0
        }
    }

    /// Returns true when the 500 ms `SCContentFilter` cache MUST be bypassed because System Settings
    /// is targeted or currently visible on screen (preventing stale filters from leaking sensitive
    /// Security/Privacy/Touch ID/Passwords panes after an in-window pane switch).
    package func shouldBypassFilterCache(target: Target?) -> Bool {
        if let target, policy.isSystemSettings(bundleId: target.appId) {
            return true
        }
        return systemSettingsOnScreenProbe()
    }

    /// Ensures cached frame metadata matches actual capture scope: full-display captures
    /// (`windowScoped == false`) always cache with `target: nil`.
    package static func cachedFrameTarget(requestedTarget: Target?, windowScoped: Bool) -> Target? {
        windowScoped ? requestedTarget : nil
    }

    deinit {
        stopTier2StreamSync()
    }

    // MARK: - Read-Only Permission Preflight & Tier Reporting

    /// Strictly read-only Screen Recording preflight (NEVER triggers a TCC prompt).
    public func screenRecordingPermissionState() -> PermissionState {
        CGPreflightScreenCaptureAccess() ? .granted : .denied
    }

    /// Reports the active capture tier: 2 if a Tier 2 `SCStream` is running, else 0.
    /// (Tier 1 is transient single-shot and never leaves an active stream.)
    public var currentCaptureTier: Int {
        lock.lock()
        defer { lock.unlock() }
        return activeStream != nil ? 2 : 0
    }

    public var isStreamActive: Bool {
        lock.lock()
        defer { lock.unlock() }
        return activeStream != nil
    }

    public func isStreamActiveForLease(_ leaseId: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return activeStream != nil && activeStreamLeaseId == leaseId
    }

    public var isStreamPaused: Bool {
        lock.lock()
        defer { lock.unlock() }
        return activeStreamPaused
    }

    public func activeStreamOwnerLeaseId() -> String? {
        lock.lock()
        defer { lock.unlock() }
        return activeStreamLeaseId
    }

    public func invalidateFilterCache() {
        lock.lock()
        cachedFilter = nil
        lock.unlock()
    }

    public func lookupFrame(observationId: String, frameId: String) -> RecordedFrameMetadata? {
        lock.lock()
        defer { lock.unlock() }
        return frameCache["\(observationId)::\(frameId)"]
    }

    /// Looks up a cached frame by `frameId` alone when an agent acts directly on a streamed
    /// video frame whose `observation_id` matches the `stream_frames` batch observation.
    public func lookupFrameById(_ frameId: String) -> RecordedFrameMetadata? {
        lock.lock()
        defer { lock.unlock() }
        for (key, meta) in frameCache where key.hasSuffix("::\(frameId)") {
            return meta
        }
        return nil
    }

    // MARK: - Dimension & Crop Math (GPU Scaling Before Capture)

    /// Computes exact `(nativeW, nativeH, modelW, modelH, effectiveBounds, sourceRect)` BEFORE
    /// invoking ScreenCaptureKit so scaling and cropping happen on the GPU (zero CPU resize).
    public static func computeCaptureGeometry(
        logicalBounds: Rect,
        backingScale: Double,
        crop: Rect?,
        scale: Double?,
        maxEdge: Int?
    ) throws -> (
        nativeWidth: Int,
        nativeHeight: Int,
        modelWidth: Int,
        modelHeight: Int,
        effectiveBounds: Rect,
        sourceRect: CGRect?,
        cropRect: Rect?
    ) {
        let effectiveBounds: Rect
        let sourceRect: CGRect?
        let normalizedCrop: Rect?

        if let crop {
            guard crop.width > 0, crop.height > 0 else {
                throw ComputerAPIError(
                    httpStatus: 400,
                    code: "invalid_params",
                    message: "Screenshot 'crop' width and height must be positive."
                )
            }
            // Interpret `crop` as relative to the target window/display top-left origin, clamped
            // strictly inside the captured logical surface.
            let cx = max(0.0, min(crop.x, logicalBounds.width - 1.0))
            let cy = max(0.0, min(crop.y, logicalBounds.height - 1.0))
            let cw = max(1.0, min(crop.width, logicalBounds.width - cx))
            let ch = max(1.0, min(crop.height, logicalBounds.height - cy))
            normalizedCrop = Rect(x: cx, y: cy, width: cw, height: ch)
            sourceRect = CGRect(x: cx, y: cy, width: cw, height: ch)
            effectiveBounds = Rect(
                x: logicalBounds.x + cx,
                y: logicalBounds.y + cy,
                width: cw,
                height: ch
            )
        } else {
            normalizedCrop = nil
            sourceRect = nil
            effectiveBounds = logicalBounds
        }

        let nativeW = max(1, Int((effectiveBounds.width * backingScale).rounded()))
        let nativeH = max(1, Int((effectiveBounds.height * backingScale).rounded()))

        let resolvedScale: Double
        if let maxEdge, maxEdge >= 64 {
            let cap = min(4096, maxEdge)
            let longEdge = max(nativeW, nativeH)
            resolvedScale = longEdge > cap ? (Double(cap) / Double(longEdge)) : 1.0
        } else if let scale, scale > 0.0, scale <= 1.0 {
            resolvedScale = scale
        } else {
            let longEdge = max(nativeW, nativeH)
            resolvedScale = longEdge > 1600 ? (1600.0 / Double(longEdge)) : 1.0
        }

        let modelW = max(1, Int((Double(nativeW) * resolvedScale).rounded()))
        let modelH = max(1, Int((Double(nativeH) * resolvedScale).rounded()))

        return (nativeW, nativeH, modelW, modelH, effectiveBounds, sourceRect, normalizedCrop)
    }

    // MARK: - Tier 1 Single-Shot GPU-Scaled Screenshot (Zero Persistent SCStream)

    /// Shared policy-gated path for the initial observation and its last-mile
    /// window check. The latter never encodes, caches, or publishes a new frame.
    private func captureImage(
        target: Target?, windowScoped: Bool, scale: Double? = nil, displayId: String? = nil,
        crop: Rect?, maxEdge: Int? = nil, matching: WindowClickEvidence? = nil
    ) async throws -> (CGImage, CachedContentFilter, FrameGeometry) {
        if windowScoped, target == nil {
            throw ComputerAPIError(
                httpStatus: 400,
                code: "invalid_params",
                message: "Window-scoped visual capture requires 'target'."
            )
        }
        // Refuse visual capture immediately if bundle-level policy denies it.
        // Per-pane System Settings title verification runs immediately after window matching below.
        let preflightDecision: PolicyDecision
        if let target {
            preflightDecision = policy.evaluateAppAccess(bundleId: target.appId)
        } else {
            preflightDecision = policy.evaluateDisplayVisualObservation()
        }
        if case let .deny(code, message) = preflightDecision {
            throw ComputerAPIError(httpStatus: 403, code: code, message: message)
        }
        guard CGPreflightScreenCaptureAccess() else {
            throw ComputerAPIError(
                httpStatus: 403,
                code: "permission_denied",
                message: "Screen Recording permission is required for visual screenshots. Use mode='ax' for zero-recording semantic observation, or grant Screen Recording in System Settings.",
                details: ["permission": .string("screen_recording")]
            )
        }

        let resolvedFilter = try await resolveOrCacheFilter(
            target: target,
            windowScoped: windowScoped,
            displayId: displayId
        )

        // Post-window-match policy check with the exact matched window title.
        let postMatchDecision: PolicyDecision
        if let target {
            postMatchDecision = policy.evaluateVisualObservation(
                bundleId: target.appId,
                windowTitle: resolvedFilter.windowTitle
            )
        } else {
            postMatchDecision = policy.evaluateDisplayVisualObservation()
        }
        if case let .deny(code, message) = postMatchDecision {
            throw ComputerAPIError(httpStatus: 403, code: code, message: message)
        }

        let geo = try Self.computeCaptureGeometry(
            logicalBounds: resolvedFilter.logicalBounds,
            backingScale: resolvedFilter.backingScale,
            crop: crop,
            scale: scale,
            maxEdge: maxEdge
        )

        if let matching, resolvedFilter.window != matching.window { throw WindowClickEvidence.stale() }

        // GPU downscaling & cropping directly in ScreenCaptureKit (eliminates CPU resizeCGImage).
        let config = SCStreamConfiguration()
        config.width = matching?.geometry.modelVisible.width ?? geo.modelWidth
        config.height = matching?.geometry.modelVisible.height ?? geo.modelHeight
        config.showsCursor = false
        config.scalesToFit = true
        config.pixelFormat = kCVPixelFormatType_32BGRA
        if let srcRect = geo.sourceRect {
            config.sourceRect = srcRect
        }

        let cgImage: CGImage
        do {
            cgImage = try await SCScreenshotManager.captureImage(
                contentFilter: resolvedFilter.filter,
                configuration: config
            )
        } catch {
            invalidateFilterCache()
            if let scCode = ScreenCaptureErrorClassifier.offSpaceSCErrorCode(from: error) {
                throw ScreenCaptureErrorClassifier.makeWindowOffSpaceError(
                    appId: target?.appId,
                    windowId: target?.windowId,
                    scErrorCode: scCode,
                    reason: "sc_stream_error_off_space"
                )
            }
            throw ComputerAPIError(
                httpStatus: 500,
                code: "capture_failed",
                message: "ScreenCaptureKit single-shot capture failed: \(error.localizedDescription)",
                retryable: true
            )
        }

        let geometry = try FrameGeometry(
            native: FrameSize(width: geo.nativeWidth, height: geo.nativeHeight),
            modelVisible: FrameSize(width: cgImage.width, height: cgImage.height),
            captureBounds: geo.effectiveBounds,
            cropRect: geo.cropRect
        )
        if let matching, geometry != matching.geometry { throw WindowClickEvidence.stale() }
        return (cgImage, resolvedFilter, geometry)
    }

    func sampleClickWindow(target: Target, evidence: WindowClickEvidence) async throws -> CGImage {
        try await captureImage(target: target, windowScoped: true, crop: evidence.geometry.cropRect,
                               matching: evidence).0
    }

    /// Both `ocr` and `window_screenshot` with OCR publish clickable frames.
    /// Bind the provider result to the actual capture, not the requested app:
    /// a display capture may carry that same app as a policy target.
    func observationOCR(
        observationId: String, params: ObserveParams, captured: CaptureOutput,
        recognize: (CGImage, FrameGeometry) async throws -> VisionOCREngine.OCRResult = { image, geometry in
            try await VisionOCREngine.recognizeText(cgImage: image, geometry: geometry)
        }
    ) async throws -> VisionOCREngine.OCRResult? {
        guard params.mode == .ocr || params.includeOcr == true else { return nil }
        guard let image = captured.cgImage else {
            throw ComputerAPIError(httpStatus: 500, code: "ocr_failed",
                                   message: "Captured frame image was unavailable for Vision OCR.", retryable: true)
        }
        let result: VisionOCREngine.OCRResult
        do {
            result = try await recognize(image, captured.frame.geometry)
        } catch {
            throw ComputerAPIError(httpStatus: 500, code: "ocr_failed",
                                   message: "Vision OCR recognition failed: \(error.localizedDescription)", retryable: true)
        }
        if let window = captured.window {
            bindWindowOCR(observationId: observationId, frameId: captured.frame.frameId,
                          window: window, image: image, blocks: result.blocks)
        } else if lookupFrame(observationId: observationId, frameId: captured.frame.frameId)?.target != nil {
            throw WindowClickEvidence.stale()
        }
        return result
    }

    func bindWindowOCR(observationId: String, frameId: String, window: CursorWindow,
                       image: CGImage, blocks: [OCRTextBlock]) {
        // OCR runs outside the cache lock. If its frame aged out, do not
        // resurrect it or attach evidence to any other observation.
        let labels = blocks.map { WindowClickEvidence.Label(block: $0, image: image) }
        let key = "\(observationId)::\(frameId)"
        lock.withLock {
            guard let frame = frameCache[key], frame.target != nil else { return }
            frameCache[key]?.clickEvidence = WindowClickEvidence(window: window, geometry: frame.geometry, labels: labels)
        }
    }

    /// Captures a single on-demand GPU-scaled frame (`window_screenshot` or display `screenshot`)
    /// using `SCScreenshotManager.captureImage(contentFilter:configuration:)`, enforcing
    /// `PolicyEngine.evaluateVisualObservation` pre-flights
    /// and post-window-match.
    public func captureSingleFrame(
        observationId: String,
        target: Target?,
        windowScoped: Bool,
        scale: Double? = nil,
        displayId: String? = nil,
        crop: Rect? = nil,
        maxEdge: Int? = nil,
        format: String? = nil,
        jpegQuality: Double? = nil,
        includeImageData: Bool = true
    ) async throws -> CaptureOutput {
        let outputFormat = (format ?? "png").lowercased()
        guard outputFormat == "png" || outputFormat == "jpeg" else {
            throw ComputerAPIError(
                httpStatus: 400,
                code: "invalid_params",
                message: "Screenshot 'format' must be 'png' or 'jpeg'."
            )
        }
        let resolvedQuality = max(0.5, min(0.95, jpegQuality ?? 0.80))
        let (cgImage, resolvedFilter, geometry) = try await captureImage(
            target: target, windowScoped: windowScoped, scale: scale, displayId: displayId, crop: crop, maxEdge: maxEdge
        )
        let mimeType: String
        let dataB64: String?
        let sha256Hex: String
        if includeImageData {
            let (encodedData, encodedMime) = try HFRFrameRingBuffer.encodeCGImage(
                cgImage,
                format: outputFormat,
                jpegQuality: resolvedQuality
            )
            let digest = SHA256.hash(data: encodedData)
            sha256Hex = digest.map { String(format: "%02x", $0) }.joined()
            mimeType = encodedMime
            dataB64 = encodedData.base64EncodedString()
        } else {
            // For `mode="ocr"` we omit base64 image bytes to keep payloads tiny while
            // still emitting a deterministic pixel-content SHA-256 and caching `frame_id`.
            mimeType = (outputFormat == "jpeg") ? "image/jpeg" : "image/png"
            dataB64 = nil
            if let cfData = cgImage.dataProvider?.data as Data?, !cfData.isEmpty {
                let digest = SHA256.hash(data: cfData)
                sha256Hex = digest.map { String(format: "%02x", $0) }.joined()
            } else {
                let fallback = Data("\(cgImage.width)x\(cgImage.height):\(observationId)".utf8)
                let digest = SHA256.hash(data: fallback)
                sha256Hex = digest.map { String(format: "%02x", $0) }.joined()
            }
        }

        let frameId = "f-\(UUID().uuidString.lowercased())"

        let meta = RecordedFrameMetadata(
            observationId: observationId,
            frameId: frameId,
            target: Self.cachedFrameTarget(requestedTarget: target, windowScoped: windowScoped),
            geometry: geometry,
            captureBounds: geometry.captureBounds ?? resolvedFilter.logicalBounds,
            capturedAt: Date().timeIntervalSince1970
        )
        cacheFrame(meta)

        let payload = CapturedFrame(
            frameId: frameId,
            mimeType: mimeType,
            dataB64: dataB64,
            artifactPath: nil,
            sha256: sha256Hex,
            geometry: geometry
        )
        return CaptureOutput(
            frame: payload,
            windowTitle: resolvedFilter.windowTitle,
            windowBounds: resolvedFilter.logicalBounds,
            cgImage: cgImage,
            window: resolvedFilter.window
        )
    }

    // MARK: - Tier 2 Explicit TTL-Bounded HFR Stream (Read-Only Stream OR Opt-In Input Capture Stream)

    /// Starts a Tier 2 GPU-scaled `SCStream` feeding the ≤64 MB zero-copy `HFRFrameRingBuffer`.
    /// Permitted ONLY on an authorized `mode: "stream"` lease OR an `input` lease with explicit
    /// `capture_stream.enabled == true`.
    public func startTier2Stream(
        leaseId: String,
        target: Target,
        config streamConfig: CaptureStreamConfig = CaptureStreamConfig()
    ) async throws {
        // Enforce bundle-level policy before starting capture.
        // Per-pane System Settings verification runs immediately after window matching below.
        let decision = policy.evaluateAppAccess(
            bundleId: target.appId
        )
        if case let .deny(code, message) = decision {
            throw ComputerAPIError(httpStatus: 403, code: code, message: message)
        }
        guard CGPreflightScreenCaptureAccess() else {
            throw ComputerAPIError(
                httpStatus: 403,
                code: "permission_denied",
                message: "Screen Recording permission is required to acquire a stream lease or capture stream.",
                details: ["permission": .string("screen_recording")]
            )
        }

        // Ensure any stale stream is cleanly stopped first.
        await stopTier2Stream()

        let resolvedFilter = try await resolveOrCacheFilter(
            target: target,
            windowScoped: streamConfig.displayId == nil,
            displayId: streamConfig.displayId
        )

        let postMatchDecision = policy.evaluateVisualObservation(
            bundleId: target.appId,
            windowTitle: resolvedFilter.windowTitle
        )
        if case let .deny(code, message) = postMatchDecision {
            throw ComputerAPIError(httpStatus: 403, code: code, message: message)
        }

        let geo = try Self.computeCaptureGeometry(
            logicalBounds: resolvedFilter.logicalBounds,
            backingScale: resolvedFilter.backingScale,
            crop: streamConfig.crop,
            scale: nil,
            maxEdge: streamConfig.maxEdge
        )

        let scConfig = SCStreamConfiguration()
        scConfig.width = geo.modelWidth
        scConfig.height = geo.modelHeight
        scConfig.minimumFrameInterval = CMTime(value: 1, timescale: Int32(streamConfig.targetFps))
        scConfig.showsCursor = false
        scConfig.scalesToFit = true
        scConfig.queueDepth = 4
        scConfig.pixelFormat = kCVPixelFormatType_32BGRA
        if let srcRect = geo.sourceRect {
            scConfig.sourceRect = srcRect
        }

        ringBuffer.configure(config: streamConfig)

        let stream = SCStream(filter: resolvedFilter.filter, configuration: scConfig, delegate: self)
        do {
            try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: streamSampleQueue)
            try await stream.startCapture()
        } catch {
            invalidateFilterCache()
            if let scCode = ScreenCaptureErrorClassifier.offSpaceSCErrorCode(from: error) {
                throw ScreenCaptureErrorClassifier.makeWindowOffSpaceError(
                    appId: target.appId,
                    windowId: target.windowId,
                    scErrorCode: scCode,
                    reason: "sc_stream_error_off_space"
                )
            }
            throw error
        }

        lock.withLock {
            activeStream = stream
            activeStreamLeaseId = leaseId
            activeStreamTarget = target
            activeStreamConfig = streamConfig
            activeStreamBounds = geo.effectiveBounds
            activeStreamCropRect = geo.cropRect
            activeStreamNativeWidth = geo.nativeWidth
            activeStreamNativeHeight = geo.nativeHeight
            activeStreamWindowTitle = resolvedFilter.windowTitle
            activeStreamPaused = false
        }
    }

    /// Pauses frame ingestion into the ring buffer without releasing the underlying lease.
    public func pauseStream() {
        lock.withLock {
            activeStreamPaused = true
        }
        ringBuffer.setPaused(true)
    }

    /// Resumes frame ingestion into the ring buffer.
    public func resumeStream() {
        lock.withLock {
            activeStreamPaused = false
        }
        ringBuffer.setPaused(false)
    }

    /// Lazily encodes and returns sequenced frames from the zero-copy ring buffer, caching
    /// every returned `frame_id` in the LRU so subsequent `click`/`drag` actions work immediately.
    public func readStreamFrames(
        observationId: String,
        afterSeq: UInt64 = 0,
        maxFrames: Int = 8,
        waitMs: Int = 0,
        format: String? = nil,
        jpegQuality: Double? = nil
    ) throws -> StreamFramesOutput {
        let (cfg, target, title, bounds) = lock.withLock {
            (activeStreamConfig, activeStreamTarget, activeStreamWindowTitle, activeStreamBounds)
        }
        let resolvedFormat = (format ?? cfg?.format ?? "jpeg").lowercased()
        let resolvedQuality = jpegQuality ?? cfg?.jpegQuality ?? 0.78

        let (items, telemetry) = try ringBuffer.readFrames(
            afterSeq: afterSeq,
            maxFrames: maxFrames,
            waitMs: waitMs,
            format: resolvedFormat,
            jpegQuality: resolvedQuality
        )

        if let target {
            for item in items {
                let frameBounds = item.frame.geometry.captureBounds ?? bounds ?? Rect(x: 0, y: 0, width: 1, height: 1)
                cacheFrame(RecordedFrameMetadata(
                    observationId: observationId,
                    frameId: item.frame.frameId,
                    target: target,
                    geometry: item.frame.geometry,
                    captureBounds: frameBounds,
                    capturedAt: item.capturedAt
                ))
            }
        }

        return StreamFramesOutput(
            frames: items,
            telemetry: telemetry,
            windowTitle: title,
            windowBounds: bounds
        )
    }

    /// Evaluates a native local visual trigger (`visual_change` | `motion_stop`).
    ///
    /// Fast path: when a Tier 2 HFR stream is active (or ring buffer has frames), scans the
    /// zero-copy `CVPixelBuffer` ring buffer directly (`<1 ms` per frame).
    /// Fallback path: when no HFR stream is active, polls lightweight single-shot screenshots
    /// at ~150 ms intervals up to `timeoutMs` (respecting `shouldContinue` before every sample)
    /// so `wait_until(visual_change)` / `motion_stop` works out of the box
    /// without starting an HFR stream.
    public func waitForVisualTrigger(
        kind: WaitUntilCondition,
        target: Target? = nil,
        region: Rect?,
        threshold: Double?,
        timeoutMs: Int,
        pollIntervalMs: Int = 150,
        singleShotSampler: (@Sendable () async throws -> CGImage)? = nil,
        shouldContinue: @escaping @Sendable () -> Bool
    ) async throws -> VisualTriggerOutcome {
        if isStreamActive || ringBuffer.telemetrySnapshot().latestSeq > 0 {
            return ringBuffer.waitForVisualTrigger(
                kind: kind,
                region: region,
                threshold: threshold,
                timeoutMs: timeoutMs,
                shouldContinue: shouldContinue
            )
        }

        // Single-shot fallback polling when no Tier 2 HFR stream is active.
        // Honor caller timeout bounded by `shouldContinue()` / lease cancellation (no artificial 60 s cap).
        let effectiveTimeoutMs = max(1, timeoutMs)
        let clampedPollMs = max(10, min(1_000, pollIntervalMs))
        let deadline = Date(timeIntervalSinceNow: Double(effectiveTimeoutMs) / 1000.0)
        let resolvedThreshold = threshold ?? (kind == .motionStop ? 0.008 : 0.02)

        func captureOneImage(sampleIndex: UInt64) async throws -> CGImage {
            if let singleShotSampler {
                return try await singleShotSampler()
            }
            let out = try await captureSingleFrame(
                observationId: "obs_viswait_\(sampleIndex)",
                target: target,
                windowScoped: target != nil,
                maxEdge: 640,
                includeImageData: false
            )
            guard let img = out.cgImage else {
                throw ComputerAPIError(
                    httpStatus: 500,
                    code: "capture_failed",
                    message: "Single-shot visual wait failed to obtain CGImage."
                )
            }
            return img
        }

        var baselineLuma: [UInt8]?
        var previousLuma: [UInt8]?
        var quietStreak = 0
        var framesScanned = 0
        var totalScanMs = 0.0
        var lastDelta = 0.0
        var sampleSeq: UInt64 = 0

        while shouldContinue() && !Task.isCancelled {
            sampleSeq += 1
            let t0 = ProcessInfo.processInfo.systemUptime
            let image = try await captureOneImage(sampleIndex: sampleSeq)
            let current = HFRFrameRingBuffer.sampleLumaGrid(cgImage: image, region: region)
            let sampleMs = (ProcessInfo.processInfo.systemUptime - t0) * 1000.0
            totalScanMs += sampleMs
            framesScanned += 1

            if baselineLuma == nil {
                baselineLuma = current
                previousLuma = current
            } else {
                let reference = (kind == .visualChange) ? baselineLuma! : previousLuma!
                let delta = HFRFrameRingBuffer.meanNormalizedDelta(reference, current)
                lastDelta = delta
                previousLuma = current

                switch kind {
                case .visualChange:
                    if delta >= resolvedThreshold {
                        return VisualTriggerOutcome(
                            matched: true,
                            triggeredSeq: sampleSeq,
                            frameId: "single_shot_\(sampleSeq)",
                            deltaScore: delta,
                            framesScanned: framesScanned,
                            meanScanMs: totalScanMs / Double(max(1, framesScanned))
                        )
                    }
                case .motionStop:
                    if delta <= resolvedThreshold {
                        quietStreak += 1
                        if quietStreak >= 2 {
                            return VisualTriggerOutcome(
                                matched: true,
                                triggeredSeq: sampleSeq,
                                frameId: "single_shot_\(sampleSeq)",
                                deltaScore: delta,
                                framesScanned: framesScanned,
                                meanScanMs: totalScanMs / Double(max(1, framesScanned))
                            )
                        }
                    } else {
                        quietStreak = 0
                    }
                default:
                    break
                }
            }

            let remainingSec = deadline.timeIntervalSinceNow
            if remainingSec <= 0 || !shouldContinue() || Task.isCancelled {
                break
            }
            let sleepSec = min(remainingSec, Double(clampedPollMs) / 1000.0)
            try await Task.sleep(nanoseconds: UInt64(max(1_000_000, sleepSec * 1_000_000_000)))
        }

        return VisualTriggerOutcome(
            matched: false,
            triggeredSeq: sampleSeq,
            frameId: nil,
            deltaScore: lastDelta,
            framesScanned: framesScanned,
            meanScanMs: totalScanMs / Double(max(1, framesScanned))
        )
    }

    /// Asynchronously stops and destroys the active Tier 2 `SCStream` and wipes the ring buffer.
    public func stopTier2Stream() async {
        let stream: SCStream? = lock.withLock {
            let existing = activeStream
            activeStream = nil
            activeStreamLeaseId = nil
            activeStreamTarget = nil
            activeStreamConfig = nil
            activeStreamBounds = nil
            activeStreamCropRect = nil
            activeStreamWindowTitle = nil
            activeStreamPaused = false
            return existing
        }
        ringBuffer.clear()

        if let stream {
            try? await stream.stopCapture()
        }
    }

    /// Synchronous teardown invoked from `LeaseManager` revocation callbacks so `SCStream`
    /// is guaranteed stopped and ring buffer zeroed before lease revocation returns.
    public func stopTier2StreamSync() {
        lock.lock()
        let stream = activeStream
        activeStream = nil
        activeStreamLeaseId = nil
        activeStreamTarget = nil
        activeStreamConfig = nil
        activeStreamBounds = nil
        activeStreamCropRect = nil
        activeStreamWindowTitle = nil
        activeStreamPaused = false
        lock.unlock()

        ringBuffer.clear()

        guard let stream else { return }
        let sem = DispatchSemaphore(value: 0)
        Task.detached {
            try? await stream.stopCapture()
            sem.signal()
        }
        _ = sem.wait(timeout: .now() + 2.0)
    }

    // MARK: - SCStreamOutput / SCStreamDelegate

    public func stream(
        _ stream: SCStream,
        didOutputSampleBuffer sampleBuffer: CMSampleBuffer,
        of type: SCStreamOutputType
    ) {
        guard type == .screen,
              let imageBuffer = CMSampleBufferGetImageBuffer(sampleBuffer)
        else { return }

        let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
        let ptsNs: Int64
        if pts.isValid && pts.timescale > 0 {
            ptsNs = Int64((Double(pts.value) / Double(pts.timescale)) * 1_000_000_000.0)
        } else {
            ptsNs = Int64(ProcessInfo.processInfo.systemUptime * 1_000_000_000.0)
        }

        ingestStreamPixelBuffer(imageBuffer, ptsNs: ptsNs, forStream: stream)
    }

    /// Shared zero-copy ingestion core invoked by `SCStreamOutput` AND directly testable in
    /// unit tests without live Screen Recording TCC!
    public func ingestStreamPixelBuffer(
        _ pixelBuffer: CVPixelBuffer,
        ptsNs: Int64,
        forStream stream: SCStream? = nil
    ) {
        let (matches, paused, target, bounds, cropRect, nativeW, nativeH) = lock.withLock {
            let ok = (stream == nil) || (activeStream === stream)
            return (
                ok,
                activeStreamPaused,
                activeStreamTarget ?? Target(appId: "unknown"),
                activeStreamBounds ?? Rect(x: 0, y: 0, width: Double(CVPixelBufferGetWidth(pixelBuffer)), height: Double(CVPixelBufferGetHeight(pixelBuffer))),
                activeStreamCropRect,
                activeStreamNativeWidth > 1 ? activeStreamNativeWidth : CVPixelBufferGetWidth(pixelBuffer),
                activeStreamNativeHeight > 1 ? activeStreamNativeHeight : CVPixelBufferGetHeight(pixelBuffer)
            )
        }
        guard matches, !paused else { return }

        let modelW = CVPixelBufferGetWidth(pixelBuffer)
        let modelH = CVPixelBufferGetHeight(pixelBuffer)
        guard modelW > 0, modelH > 0,
              let nativeSize = try? FrameSize(width: max(1, nativeW), height: max(1, nativeH)),
              let modelSize = try? FrameSize(width: modelW, height: modelH)
        else { return }

        let geometry = FrameGeometry(
            native: nativeSize,
            modelVisible: modelSize,
            captureBounds: bounds,
            cropRect: cropRect
        )
        _ = ringBuffer.push(
            pixelBuffer: pixelBuffer,
            ptsNs: ptsNs,
            wallTs: Date().timeIntervalSince1970,
            target: target,
            geometry: geometry,
            captureBounds: bounds
        )
    }

    public func stream(_ stream: SCStream, didStopWithError error: Error) {
        lock.lock()
        if activeStream === stream {
            activeStream = nil
            activeStreamLeaseId = nil
            activeStreamTarget = nil
            activeStreamConfig = nil
            activeStreamBounds = nil
            activeStreamCropRect = nil
            activeStreamWindowTitle = nil
            activeStreamPaused = false
        }
        lock.unlock()
        ringBuffer.clear()
    }

    // MARK: - Filter Caching & Frame Cache

    private func resolveOrCacheFilter(
        target: Target?,
        windowScoped: Bool,
        displayId: String?
    ) async throws -> CachedContentFilter {
        let currentEpoch = focusEpoch.currentEpoch
        let now = ProcessInfo.processInfo.systemUptime
        let bypassCache = shouldBypassFilterCache(target: target)
        if bypassCache {
            invalidateFilterCache()
        } else if let hit = lock.withLock({ () -> CachedContentFilter? in
            guard let c = cachedFilter,
                  c.appId == target?.appId,
                  c.windowId == target?.windowId,
                  c.windowScoped == windowScoped,
                  c.displayId == displayId,
                  c.epoch == currentEpoch,
                  (now - c.createdAt) <= Self.filterCacheTTLSeconds
            else { return nil }
            return c
        }) {
            return hit
        }

        let shareable = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        let filter: SCContentFilter
        let logicalBounds: Rect
        let backingScale: Double
        let resolvedTitle: String?
        let hasSystemSettingsOnScreen = shareable.windows.contains { win in
            win.owningApplication.map { policy.isSystemSettings(bundleId: $0.bundleIdentifier) } == true
        }
        var shouldCacheFilter = !bypassCache && !hasSystemSettingsOnScreen

        func resolvedWindowTitle(for win: SCWindow) -> String? {
            if let owner = win.owningApplication, policy.isSystemSettings(bundleId: owner.bundleIdentifier),
               let resolver = windowTitleResolver,
               let axTitle = AccessibilityEngine.nonEmptyTitle(resolver(owner.processID, String(win.windowID)))
                   ?? AccessibilityEngine.nonEmptyTitle(resolver(owner.processID, nil))
            {
                return axTitle
            }
            return AccessibilityEngine.nonEmptyTitle(win.title)
        }

        let targetWindow = target.flatMap { findSCWindow(in: shareable, target: $0) }
        if let target {
            guard targetWindow != nil || (!windowScoped && target.windowId == nil) else {
                if Self.windowExistsInAllSpaces(appId: target.appId, windowId: target.windowId) {
                    throw ScreenCaptureErrorClassifier.makeWindowOffSpaceError(
                        appId: target.appId,
                        windowId: target.windowId,
                        reason: "window_off_space"
                    )
                }
                throw ComputerAPIError(
                    httpStatus: 404,
                    code: "target_not_found",
                    message: "No on-screen window found for app '\(target.appId)' (window_id: \(target.windowId ?? "frontmost"))."
                )
            }
        } else if windowScoped {
            throw ComputerAPIError(
                httpStatus: 400,
                code: "invalid_params",
                message: "Window-scoped visual capture requires 'target'."
            )
        }

        if windowScoped, let matchedWindow = targetWindow {
            filter = SCContentFilter(desktopIndependentWindow: matchedWindow)
            let frame = matchedWindow.frame
            logicalBounds = Rect(
                x: Double(frame.origin.x),
                y: Double(frame.origin.y),
                width: Double(frame.size.width),
                height: Double(frame.size.height)
            )
            backingScale = backingScaleForRect(frame)
            resolvedTitle = resolvedWindowTitle(for: matchedWindow)
        } else {
            let display: SCDisplay
            if let displayId, !displayId.isEmpty {
                guard let matchedDisplay = shareable.displays.first(where: {
                    String($0.displayID) == displayId || "display-\($0.displayID)" == displayId
                }) else {
                    throw ComputerAPIError(
                        httpStatus: 404,
                        code: "display_not_found",
                        message: "Display '\(displayId)' was not found among active displays."
                    )
                }
                display = matchedDisplay
            } else if let win = targetWindow,
                      let best = bestDisplay(for: win.frame, in: shareable.displays)
            {
                display = best
            } else if let main = shareable.displays.first(where: { $0.displayID == CGMainDisplayID() }) {
                display = main
            } else if let first = shareable.displays.first {
                display = first
            } else {
                throw ComputerAPIError(httpStatus: 500, code: "no_display", message: "No active display available for screenshot.")
            }

            // Exclude host companion windows, hard-denied/credential apps, and user-blocked apps
            // at the compositor level. System Settings is evaluated per-window with its live title
            // (so ordinary panes remain visible while sensitive OR unreadable panes are excluded
            // fail-closed, and filter caching is always bypassed while System Settings is on screen).
            let blockedApps = shareable.applications.filter { app in
                let effectiveId = Self.effectiveBundleId(for: app)
                let policyBundleId = effectiveId ?? app.bundleIdentifier
                if CursorFeedback.isHostApplication(pid: app.processID, bundleID: policyBundleId) {
                    return true
                }
                if app.bundleIdentifier.isEmpty,
                   WindowPIDResolver.isDeniedUnbundledExecutable(Self.executableName(for: app))
                {
                    return true
                }
                if policy.isSystemSettings(bundleId: policyBundleId) {
                    return policy.isBlocked(bundleId: policyBundleId)
                }
                return policy.shouldExcludeFromDisplayCapture(bundleId: policyBundleId)
            }
            let blockedAppPIDs = Set(blockedApps.map(\.processID))
            let hasSensitiveTitledWindow = shareable.windows.contains { win in
                guard let owner = win.owningApplication, !blockedAppPIDs.contains(owner.processID) else {
                    return false
                }
                let ownerBundleId = Self.effectiveBundleId(for: owner) ?? owner.bundleIdentifier
                return policy.shouldExcludeFromDisplayCapture(
                    bundleId: ownerBundleId,
                    windowTitle: resolvedWindowTitle(for: win)
                )
            }
            if hasSensitiveTitledWindow {
                let excludedWindows = shareable.windows.filter { win in
                    guard let owner = win.owningApplication else { return false }
                    if blockedAppPIDs.contains(owner.processID) {
                        return true
                    }
                    let ownerBundleId = Self.effectiveBundleId(for: owner) ?? owner.bundleIdentifier
                    return policy.shouldExcludeFromDisplayCapture(
                        bundleId: ownerBundleId,
                        windowTitle: resolvedWindowTitle(for: win)
                    )
                }
                filter = SCContentFilter(
                    display: display,
                    excludingWindows: excludedWindows
                )
                // Do not cache window-list snapshots across calls when sensitive sheets are present.
                shouldCacheFilter = false
            } else {
                filter = SCContentFilter(
                    display: display,
                    excludingApplications: blockedApps,
                    exceptingWindows: []
                )
            }
            logicalBounds = Rect(
                x: Double(display.frame.origin.x),
                y: Double(display.frame.origin.y),
                width: Double(display.frame.size.width),
                height: Double(display.frame.size.height)
            )
            backingScale = backingScaleForRect(display.frame)
            resolvedTitle = targetWindow.flatMap(resolvedWindowTitle(for:))
        }

        let entry = CachedContentFilter(
            appId: target?.appId,
            windowId: target?.windowId,
            windowScoped: windowScoped,
            displayId: displayId,
            epoch: focusEpoch.currentEpoch,
            createdAt: ProcessInfo.processInfo.systemUptime,
            filter: filter,
            window: windowScoped ? targetWindow.flatMap { win in
                win.owningApplication.map { CursorWindow(pid: $0.processID, id: String(win.windowID), bounds: win.frame) }
            } : nil,
            logicalBounds: logicalBounds,
            backingScale: backingScale,
            windowTitle: resolvedTitle
        )
        if shouldCacheFilter {
            lock.withLock {
                cachedFilter = entry
            }
        }
        return entry
    }

    public func cacheFrame(_ meta: RecordedFrameMetadata) {
        let key = "\(meta.observationId)::\(meta.frameId)"
        lock.lock()
        frameCache[key] = meta
        frameCacheOrder.append(key)
        while frameCacheOrder.count > maxCachedFrames {
            let oldest = frameCacheOrder.removeFirst()
            frameCache.removeValue(forKey: oldest)
        }
        lock.unlock()
    }

    /// Registers an additional `(targetObservationId, frameId)` alias pointing to an already-cached
    /// frame's geometry/target metadata so combined `return_diff=True` + `return_screenshot=True`
    /// unchanged-dedup responses remain directly clickable via their emitted `new_observation_id`.
    @discardableResult
    public func aliasCachedFrame(
        fromObservationId sourceObservationId: String,
        frameId: String,
        toObservationId targetObservationId: String
    ) -> Bool {
        if sourceObservationId == targetObservationId {
            return lookupFrame(observationId: sourceObservationId, frameId: frameId) != nil
        }
        guard let existing = lookupFrame(observationId: sourceObservationId, frameId: frameId) else {
            return false
        }
        cacheFrame(RecordedFrameMetadata(
            observationId: targetObservationId,
            frameId: existing.frameId,
            target: existing.target,
            geometry: existing.geometry,
            captureBounds: existing.captureBounds,
            capturedAt: existing.capturedAt,
            clickEvidence: existing.clickEvidence
        ))
        return true
    }

    // MARK: - Window & Display Resolution

    static func executableName(for app: SCRunningApplication) -> String? {
        if let running = NSRunningApplication(processIdentifier: app.processID),
           let execName = AccessibilityEngine.executableName(for: running)
        {
            return execName
        }
        return app.applicationName.isEmpty ? nil : app.applicationName
    }

    static func effectiveBundleId(for app: SCRunningApplication) -> String? {
        if !app.bundleIdentifier.isEmpty {
            return app.bundleIdentifier
        }
        return WindowPIDResolver.effectiveBundleId(
            bundleId: nil,
            executableName: executableName(for: app)
        )
    }

    private func findSCWindow(in content: SCShareableContent, target: Target) -> SCWindow? {
        let appWindows = content.windows.filter { win in
            guard let app = win.owningApplication,
                  let effectiveId = Self.effectiveBundleId(for: app) else { return false }
            return effectiveId == target.appId
                && !CursorFeedback.isHostApplication(pid: app.processID, bundleID: effectiveId)
                && win.windowLayer == 0
                && win.frame.width >= 10
                && win.frame.height >= 10
        }
        return CursorWindow.select(appWindows, id: target.windowId) { $0.windowID }
    }

    /// Checks whether a ScreenCaptureKit-eligible window (`layer == 0`, non-host, >= 10×10)
    /// for `(appId, windowId)` exists on another macOS Space (`.optionAll` AND absent from
    /// `.optionOnScreenOnly`) so off-Space windows produce `409 window_off_space` without
    /// misclassifying on-screen Layer 1..3 panels or host windows.
    static func windowExistsInAllSpaces(appId: String?, windowId: String?) -> Bool {
        let runningApps = NSWorkspace.shared.runningApplications
        var bundleByPID: [pid_t: String] = [:]
        var hasMatchingApp = (appId == nil || appId?.isEmpty == true)
        for app in runningApps where !app.isTerminated {
            if let bid = AccessibilityEngine.effectiveBundleId(for: app), !bid.isEmpty {
                bundleByPID[app.processIdentifier] = bid
                if let appId, !appId.isEmpty, bid == appId {
                    hasMatchingApp = true
                }
            }
        }
        guard hasMatchingApp else { return false }

        func parseCandidates(options: CGWindowListOption) -> [WindowPIDResolver.CaptureWindowCandidate] {
            guard let list = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
                return []
            }
            var result: [WindowPIDResolver.CaptureWindowCandidate] = []
            result.reserveCapacity(list.count)
            for dict in list {
                guard let pidNum = dict[kCGWindowOwnerPID as String] as? NSNumber,
                      let winNum = dict[kCGWindowNumber as String] as? NSNumber,
                      let boundsDict = dict[kCGWindowBounds as String] as? NSDictionary
                else { continue }
                var cgRect = CGRect.zero
                guard CGRectMakeWithDictionaryRepresentation(boundsDict, &cgRect) else { continue }
                let pid = pid_t(pidNum.int32Value)
                let layer = (dict[kCGWindowLayer as String] as? NSNumber)?.intValue ?? -1
                result.append(
                    WindowPIDResolver.CaptureWindowCandidate(
                        pid: pid,
                        bundleId: bundleByPID[pid],
                        windowId: String(winNum.uint32Value),
                        layer: layer,
                        width: Double(cgRect.size.width),
                        height: Double(cgRect.size.height)
                    )
                )
            }
            return result
        }

        let onScreen = parseCandidates(options: [.optionOnScreenOnly, .excludeDesktopElements])
        let allSpaces = parseCandidates(options: [.optionAll, .excludeDesktopElements])
        return WindowPIDResolver.isCaptureEligibleWindowOffSpace(
            appId: appId,
            windowId: windowId,
            onScreenWindows: onScreen,
            allSpaceWindows: allSpaces
        )
    }

    private func bestDisplay(for rect: CGRect, in displays: [SCDisplay]) -> SCDisplay? {
        var best: SCDisplay?
        var bestArea: CGFloat = -1
        for display in displays {
            let inter = display.frame.intersection(rect)
            let area = inter.isNull ? 0 : (inter.width * inter.height)
            if area > bestArea {
                bestArea = area
                best = display
            }
        }
        return best ?? displays.first
    }

    private func backingScaleForRect(_ cgRect: CGRect) -> Double {
        let mainHeight = CGDisplayBounds(CGMainDisplayID()).height
        // Convert top-left Quartz rect to AppKit bottom-left for NSScreen intersection.
        let appKitY = mainHeight - cgRect.origin.y - cgRect.size.height
        let appKitRect = CGRect(x: cgRect.origin.x, y: appKitY, width: cgRect.width, height: cgRect.height)

        var bestScreen: NSScreen?
        var bestArea: CGFloat = -1
        for screen in NSScreen.screens {
            let inter = screen.frame.intersection(appKitRect)
            let area = inter.isNull ? 0 : (inter.width * inter.height)
            if area > bestArea {
                bestArea = area
                bestScreen = screen
            }
        }
        return Double((bestScreen ?? NSScreen.main)?.backingScaleFactor ?? 2.0)
    }
}
