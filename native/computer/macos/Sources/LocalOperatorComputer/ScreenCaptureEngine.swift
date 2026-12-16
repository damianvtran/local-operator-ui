import AppKit
import CoreGraphics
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
    public let target: Target
    public let geometry: FrameGeometry
    public let captureBounds: Rect
    public let capturedAt: Double
}

/// Strict 3-tier Screen Capture Engine enforcing zero idle recording.
///
/// Hard invariants:
/// - **Tier 0 (`ax`, `ax_diff`)**: NEVER calls any ScreenCaptureKit API.
/// - **Tier 1 (`window_screenshot`, `screenshot`)**: Takes ONE on-demand frame via
///   `SCScreenshotManager.captureImage(contentFilter:configuration:)` while excluding
///   `com.local-operator.computer`'s own windows. Allocates ZERO persistent `SCStream`.
/// - **Tier 2 (`mode: "stream"` lease)**: Explicit opt-in TTL-bounded `SCStream`
///   (default 60s, max 300s). Torn down synchronously BEFORE acknowledging lease
///   release, expiry, or user interruption.
public final class ScreenCaptureEngine: NSObject, @unchecked Sendable, SCStreamOutput, SCStreamDelegate {
    private let policy: PolicyEngine
    private let lock = NSLock()

    /// Active Tier 2 stream (MUST be `nil` whenever no active stream lease exists).
    private var activeStream: SCStream?
    private var activeStreamLeaseId: String?
    private var activeStreamTarget: Target?
    private var latestStreamImage: CGImage?
    private var latestStreamBounds: Rect?
    private let streamSampleQueue = DispatchQueue(label: "com.local-operator.computer.scstream.samples")

    /// Bounded LRU of recent captured frames so pointer actions resolve exact coordinates.
    private var frameCache: [String: RecordedFrameMetadata] = [:]
    private var frameCacheOrder: [String] = []
    private let maxCachedFrames = 32

    /// Lazily-allocated reused CoreImage context for Tier 2 SCStream frames (zero idle RAM at rest,
    /// avoids per-frame Metal/CIContext allocation churn under streaming).
    private var sharedStreamCIContext: CIContext?

    public struct CaptureOutput: Sendable {
        public let frame: CapturedFrame
        public let windowTitle: String?
        public let windowBounds: Rect
    }

    public init(policy: PolicyEngine) {
        self.policy = policy
        super.init()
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

    public func lookupFrame(observationId: String, frameId: String) -> RecordedFrameMetadata? {
        lock.lock()
        defer { lock.unlock() }
        return frameCache["\(observationId)::\(frameId)"]
    }

    // MARK: - Tier 1 Single-Shot Screenshot (Zero Persistent SCStream)

    /// Captures a single on-demand frame (`window_screenshot` or display `screenshot`)
    /// using `SCScreenshotManager.captureImage(contentFilter:configuration:)`, excluding
    /// Local Operator Computer's own windows.
    public func captureSingleFrame(
        observationId: String,
        target: Target,
        windowScoped: Bool,
        scale: Double?
    ) async throws -> CaptureOutput {
        let decision = policy.evaluateObservation(bundleId: target.appId, windowTitle: nil)
        if case let .deny(code, message) = decision {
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

        let shareable = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        let ownPID = ProcessInfo.processInfo.processIdentifier
        let ownWindows = shareable.windows.filter {
            $0.owningApplication?.bundleIdentifier == ComputerProtocol.bundleID
                || $0.owningApplication?.processID == ownPID
        }

        let filter: SCContentFilter
        let logicalBounds: Rect
        let backingScale: Double
        let resolvedTitle: String?

        if windowScoped {
            guard let matchedWindow = findSCWindow(in: shareable, target: target) else {
                throw ComputerAPIError(
                    httpStatus: 404,
                    code: "target_not_found",
                    message: "No on-screen window found for app '\(target.appId)' (window_id: \(target.windowId ?? "frontmost"))."
                )
            }
            // Enforce consent-sheet / sensitive-title block before capturing pixels.
            let winDecision = policy.evaluateObservation(bundleId: target.appId, windowTitle: matchedWindow.title)
            if case let .deny(code, message) = winDecision {
                throw ComputerAPIError(httpStatus: 403, code: code, message: message)
            }
            filter = SCContentFilter(desktopIndependentWindow: matchedWindow)
            let frame = matchedWindow.frame
            logicalBounds = Rect(
                x: Double(frame.origin.x),
                y: Double(frame.origin.y),
                width: Double(frame.size.width),
                height: Double(frame.size.height)
            )
            backingScale = backingScaleForRect(frame)
            resolvedTitle = matchedWindow.title
        } else {
            // Display-level capture excluding Local Operator Computer's own windows and hard-denied apps.
            let targetWindow = findSCWindow(in: shareable, target: target)
            let display: SCDisplay
            if let win = targetWindow,
               let best = bestDisplay(for: win.frame, in: shareable.displays)
            {
                display = best
            } else if let first = shareable.displays.first {
                display = first
            } else {
                throw ComputerAPIError(httpStatus: 500, code: "no_display", message: "No active display available for screenshot.")
            }

            let blockedApps = shareable.applications.filter { app in
                app.bundleIdentifier == ComputerProtocol.bundleID
                    || policy.isHardDenied(bundleId: app.bundleIdentifier)
            }
            filter = SCContentFilter(
                display: display,
                excludingApplications: blockedApps,
                exceptingWindows: []
            )
            _ = ownWindows // already excluded via blockedApps
            logicalBounds = Rect(
                x: Double(display.frame.origin.x),
                y: Double(display.frame.origin.y),
                width: Double(display.frame.size.width),
                height: Double(display.frame.size.height)
            )
            backingScale = backingScaleForRect(display.frame)
            resolvedTitle = targetWindow?.title
        }

        let nativeWidth = max(1, Int((logicalBounds.width * backingScale).rounded()))
        let nativeHeight = max(1, Int((logicalBounds.height * backingScale).rounded()))

        let config = SCStreamConfiguration()
        config.width = nativeWidth
        config.height = nativeHeight
        config.showsCursor = false
        config.scalesToFit = true
        config.pixelFormat = kCVPixelFormatType_32BGRA

        let cgImage: CGImage
        do {
            cgImage = try await SCScreenshotManager.captureImage(
                contentFilter: filter,
                configuration: config
            )
        } catch {
            throw ComputerAPIError(
                httpStatus: 500,
                code: "capture_failed",
                message: "ScreenCaptureKit single-shot capture failed: \(error.localizedDescription)",
                retryable: true
            )
        }

        let framePayload = try packageCapturedImage(
            cgImage,
            observationId: observationId,
            target: target,
            logicalBounds: logicalBounds,
            scale: scale
        )
        return CaptureOutput(frame: framePayload, windowTitle: resolvedTitle, windowBounds: logicalBounds)
    }

    // MARK: - Tier 2 Explicit TTL-Bounded Stream Lease

    /// Starts a Tier 2 `SCStream` ONLY when an authorized `mode: "stream"` lease is acquired.
    public func startTier2Stream(leaseId: String, target: Target) async throws {
        let decision = policy.evaluateObservation(bundleId: target.appId, windowTitle: nil)
        if case let .deny(code, message) = decision {
            throw ComputerAPIError(httpStatus: 403, code: code, message: message)
        }
        guard CGPreflightScreenCaptureAccess() else {
            throw ComputerAPIError(
                httpStatus: 403,
                code: "permission_denied",
                message: "Screen Recording permission is required to acquire a stream lease.",
                details: ["permission": .string("screen_recording")]
            )
        }

        // Ensure any stale stream is cleanly stopped first.
        await stopTier2Stream()

        let shareable = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        guard let matchedWindow = findSCWindow(in: shareable, target: target) else {
            throw ComputerAPIError(
                httpStatus: 404,
                code: "target_not_found",
                message: "No on-screen window found for stream target '\(target.appId)'."
            )
        }

        let filter = SCContentFilter(desktopIndependentWindow: matchedWindow)
        let bounds = Rect(
            x: Double(matchedWindow.frame.origin.x),
            y: Double(matchedWindow.frame.origin.y),
            width: Double(matchedWindow.frame.size.width),
            height: Double(matchedWindow.frame.size.height)
        )
        let scale = backingScaleForRect(matchedWindow.frame)
        let config = SCStreamConfiguration()
        config.width = max(1, Int((bounds.width * scale).rounded()))
        config.height = max(1, Int((bounds.height * scale).rounded()))
        config.minimumFrameInterval = CMTime(value: 1, timescale: 2) // 2 fps cap
        config.showsCursor = false
        config.queueDepth = 2
        config.pixelFormat = kCVPixelFormatType_32BGRA

        let stream = SCStream(filter: filter, configuration: config, delegate: self)
        try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: streamSampleQueue)
        try await stream.startCapture()

        lock.withLock {
            activeStream = stream
            activeStreamLeaseId = leaseId
            activeStreamTarget = target
            latestStreamBounds = bounds
            latestStreamImage = nil
        }
    }

    /// Asynchronously stops and destroys the active Tier 2 `SCStream`.
    public func stopTier2Stream() async {
        let stream: SCStream? = lock.withLock {
            let existing = activeStream
            activeStream = nil
            activeStreamLeaseId = nil
            activeStreamTarget = nil
            latestStreamImage = nil
            latestStreamBounds = nil
            return existing
        }

        if let stream {
            try? await stream.stopCapture()
        }
    }

    /// Synchronous teardown invoked from `LeaseManager` revocation callbacks so `SCStream`
    /// is guaranteed stopped before lease revocation / interruption returns.
    public func stopTier2StreamSync() {
        lock.lock()
        let stream = activeStream
        activeStream = nil
        activeStreamLeaseId = nil
        activeStreamTarget = nil
        latestStreamImage = nil
        latestStreamBounds = nil
        lock.unlock()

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
        let ciImage = CIImage(cvImageBuffer: imageBuffer)
        // Reuse one lazily-allocated CIContext on the serial streamSampleQueue across Tier 2 frames.
        let ctx: CIContext
        if let existing = sharedStreamCIContext {
            ctx = existing
        } else {
            let created = CIContext(options: [.cacheIntermediates: false])
            sharedStreamCIContext = created
            ctx = created
        }
        guard let cg = ctx.createCGImage(ciImage, from: ciImage.extent) else { return }
        lock.lock()
        if activeStream === stream {
            latestStreamImage = cg
        }
        lock.unlock()
    }

    public func stream(_ stream: SCStream, didStopWithError error: Error) {
        lock.lock()
        if activeStream === stream {
            activeStream = nil
            activeStreamLeaseId = nil
            activeStreamTarget = nil
            latestStreamImage = nil
            latestStreamBounds = nil
        }
        lock.unlock()
    }

    // MARK: - Frame Packaging & Rescaling

    private func packageCapturedImage(
        _ nativeImage: CGImage,
        observationId: String,
        target: Target,
        logicalBounds: Rect,
        scale: Double?
    ) throws -> CapturedFrame {
        let nativeW = nativeImage.width
        let nativeH = nativeImage.height

        let clampedScale: Double
        if let scale, scale > 0.0, scale <= 1.0 {
            clampedScale = scale
        } else {
            // Default: keep native up to 1600px on long edge; downscale cleanly if larger.
            let maxEdge = max(nativeW, nativeH)
            clampedScale = maxEdge > 1600 ? (1600.0 / Double(maxEdge)) : 1.0
        }

        let modelW = max(1, Int((Double(nativeW) * clampedScale).rounded()))
        let modelH = max(1, Int((Double(nativeH) * clampedScale).rounded()))

        let outputImage: CGImage
        if modelW == nativeW && modelH == nativeH {
            outputImage = nativeImage
        } else {
            outputImage = try resizeCGImage(nativeImage, width: modelW, height: modelH)
        }

        let pngData = try encodePNG(outputImage)
        let digest = SHA256.hash(data: pngData)
        let sha256Hex = digest.map { String(format: "%02x", $0) }.joined()

        let geometry = try FrameGeometry(
            native: FrameSize(width: nativeW, height: nativeH),
            modelVisible: FrameSize(width: modelW, height: modelH)
        )
        let frameId = "f-\(UUID().uuidString.lowercased())"

        let meta = RecordedFrameMetadata(
            observationId: observationId,
            frameId: frameId,
            target: target,
            geometry: geometry,
            captureBounds: logicalBounds,
            capturedAt: Date().timeIntervalSince1970
        )
        cacheFrame(meta)

        return CapturedFrame(
            frameId: frameId,
            mimeType: "image/png",
            dataB64: pngData.base64EncodedString(),
            artifactPath: nil,
            sha256: sha256Hex,
            geometry: geometry
        )
    }

    private func cacheFrame(_ meta: RecordedFrameMetadata) {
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

    private func resizeCGImage(_ image: CGImage, width: Int, height: Int) throws -> CGImage {
        let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
            data: nil,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else {
            throw ComputerAPIError(httpStatus: 500, code: "encode_failed", message: "Failed to allocate resize context.")
        }
        ctx.interpolationQuality = .high
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        guard let scaled = ctx.makeImage() else {
            throw ComputerAPIError(httpStatus: 500, code: "encode_failed", message: "Failed to produce resized CGImage.")
        }
        return scaled
    }

    private func encodePNG(_ image: CGImage) throws -> Data {
        let mutable = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(
            mutable as CFMutableData,
            UTType.png.identifier as CFString,
            1,
            nil
        ) else {
            throw ComputerAPIError(httpStatus: 500, code: "encode_failed", message: "Failed to initialize PNG encoder.")
        }
        CGImageDestinationAddImage(dest, image, nil)
        guard CGImageDestinationFinalize(dest) else {
            throw ComputerAPIError(httpStatus: 500, code: "encode_failed", message: "Failed to finalize PNG encoding.")
        }
        return mutable as Data
    }

    // MARK: - Window & Display Resolution

    private func findSCWindow(in content: SCShareableContent, target: Target) -> SCWindow? {
        let appWindows = content.windows.filter { win in
            win.owningApplication?.bundleIdentifier == target.appId
                && win.windowLayer == 0
                && win.frame.width >= 10
                && win.frame.height >= 10
        }
        if let widStr = target.windowId, let wid = UInt32(widStr) {
            if let exact = appWindows.first(where: { $0.windowID == wid }) {
                return exact
            }
        }
        return appWindows.first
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
