import CoreGraphics
import CoreVideo
import CryptoKit
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// Configuration for opt-in high-frame-rate capture streaming on an active `input`
/// or read-only `stream` lease.
public struct CaptureStreamConfig: Codable, Equatable, Sendable {
    public let enabled: Bool
    public let targetFps: Int
    public let maxEdge: Int
    public let format: String
    public let jpegQuality: Double
    public let ringCapacity: Int
    public let crop: Rect?
    public let displayId: String?

    enum CodingKeys: String, CodingKey {
        case enabled
        case targetFps = "target_fps"
        case maxEdge = "max_edge"
        case format
        case jpegQuality = "jpeg_quality"
        case ringCapacity = "ring_capacity"
        case crop
        case displayId = "display_id"
    }

    public init(
        enabled: Bool = true,
        targetFps: Int = 10,
        maxEdge: Int = 1024,
        format: String = "jpeg",
        jpegQuality: Double = 0.78,
        ringCapacity: Int = 30,
        crop: Rect? = nil,
        displayId: String? = nil
    ) {
        self.enabled = enabled
        self.targetFps = max(1, min(30, targetFps))
        self.maxEdge = max(320, min(1600, maxEdge))
        self.format = (format.lowercased() == "png") ? "png" : "jpeg"
        self.jpegQuality = max(0.5, min(0.95, jpegQuality))
        self.ringCapacity = max(4, min(60, ringCapacity))
        self.crop = crop
        self.displayId = displayId
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let enabled = try c.decodeIfPresent(Bool.self, forKey: .enabled) ?? true
        let fps = try c.decodeIfPresent(Int.self, forKey: .targetFps) ?? 10
        guard (1...30).contains(fps) else {
            throw RequestValidationError.invalidParams("capture_stream.target_fps must be in 1...30.")
        }
        let edge = try c.decodeIfPresent(Int.self, forKey: .maxEdge) ?? 1024
        guard (320...1600).contains(edge) else {
            throw RequestValidationError.invalidParams("capture_stream.max_edge must be in 320...1600.")
        }
        let fmt = (try c.decodeIfPresent(String.self, forKey: .format) ?? "jpeg").lowercased()
        guard fmt == "jpeg" || fmt == "png" else {
            throw RequestValidationError.invalidParams("capture_stream.format must be 'jpeg' or 'png'.")
        }
        let quality = try c.decodeIfPresent(Double.self, forKey: .jpegQuality) ?? 0.78
        guard (0.5...0.95).contains(quality) else {
            throw RequestValidationError.invalidParams("capture_stream.jpeg_quality must be in 0.5...0.95.")
        }
        let cap = try c.decodeIfPresent(Int.self, forKey: .ringCapacity) ?? 30
        guard (4...60).contains(cap) else {
            throw RequestValidationError.invalidParams("capture_stream.ring_capacity must be in 4...60.")
        }
        let crop = try c.decodeIfPresent(Rect.self, forKey: .crop)
        let displayId = try c.decodeIfPresent(String.self, forKey: .displayId)
        self.init(
            enabled: enabled,
            targetFps: fps,
            maxEdge: edge,
            format: fmt,
            jpegQuality: quality,
            ringCapacity: cap,
            crop: crop,
            displayId: displayId
        )
    }
}

/// Telemetry emitted alongside `observe(mode: "stream_frames")` so callers observe exact
/// delivery rate, ring overwrites, Secure Input drops, and lazy encode cost.
public struct StreamTelemetry: Codable, Equatable, Sendable {
    public let deliveredFps: Double
    public let targetFps: Int
    public let latestSeq: UInt64
    public let droppedRingOverwrite: UInt64
    public let droppedSecureInput: UInt64
    public let captureToEncodeMs: Double
    public let ringBytes: Int
    public let paused: Bool

    enum CodingKeys: String, CodingKey {
        case deliveredFps = "delivered_fps"
        case targetFps = "target_fps"
        case latestSeq = "latest_seq"
        case droppedRingOverwrite = "dropped_ring_overwrite"
        case droppedSecureInput = "dropped_secure_input"
        case captureToEncodeMs = "capture_to_encode_ms"
        case ringBytes = "ring_bytes"
        case paused
    }

    public init(
        deliveredFps: Double,
        targetFps: Int,
        latestSeq: UInt64,
        droppedRingOverwrite: UInt64,
        droppedSecureInput: UInt64,
        captureToEncodeMs: Double,
        ringBytes: Int,
        paused: Bool
    ) {
        self.deliveredFps = deliveredFps
        self.targetFps = targetFps
        self.latestSeq = latestSeq
        self.droppedRingOverwrite = droppedRingOverwrite
        self.droppedSecureInput = droppedSecureInput
        self.captureToEncodeMs = captureToEncodeMs
        self.ringBytes = ringBytes
        self.paused = paused
    }
}

/// One lazily-encoded frame delivered by `observe(mode: "stream_frames")`.
public struct StreamFrameItem: Codable, Equatable, Sendable {
    public let seq: UInt64
    public let ptsNs: Int64
    public let capturedAt: Double
    public let frame: FramePayload

    enum CodingKeys: String, CodingKey {
        case seq
        case ptsNs = "pts_ns"
        case capturedAt = "captured_at"
        case frame
    }

    public init(seq: UInt64, ptsNs: Int64, capturedAt: Double, frame: FramePayload) {
        self.seq = seq
        self.ptsNs = ptsNs
        self.capturedAt = capturedAt
        self.frame = frame
    }
}

/// Outcome of a local visual trigger scan (`visual_change` or `motion_stop`) over the HFR ring.
public struct VisualTriggerOutcome: Equatable, Sendable {
    public let matched: Bool
    public let triggeredSeq: UInt64
    public let frameId: String?
    public let deltaScore: Double
    public let framesScanned: Int
    public let meanScanMs: Double

    public init(
        matched: Bool,
        triggeredSeq: UInt64,
        frameId: String?,
        deltaScore: Double,
        framesScanned: Int,
        meanScanMs: Double
    ) {
        self.matched = matched
        self.triggeredSeq = triggeredSeq
        self.frameId = frameId
        self.deltaScore = deltaScore
        self.framesScanned = framesScanned
        self.meanScanMs = meanScanMs
    }

    public var matchedSeq: UInt64 { triggeredSeq }
    public var delta: Double { deltaScore }
    public var elapsedMs: Double { meanScanMs * Double(max(1, framesScanned)) }
}

/// Bounded ≤64 MB zero-copy `CVPixelBuffer` ring buffer for HFR video observation
/// and `<16ms` local visual triggers (`visual_change` / `motion_stop`).
///
/// Design invariants:
/// - **Zero-copy ingest:** `push(...)` retains the `CVPixelBuffer` directly without
///   CPU resizing or JPEG/PNG encoding on the capture queue.
/// - **Hard 64 MB ceiling:** Before inserting a slot, oldest slots are evicted until
///   `totalBytes + slotBytes <= maxMemoryBytes` AND `slots.count < maxSlots`, incrementing
///   `droppedRingOverwrite` for each overwrite.
/// - **Lazy hardware encode on read:** JPEG/PNG encoding via ImageIO occurs ONLY for
///   frames requested by `readEncodedFrames(...)`.
/// - **Sub-millisecond wakeups:** `NSCondition` broadcasts immediately on push, wipe,
///   pause, or stop so `after_seq`/`wait_ms` and visual trigger waiters wake in `<1ms`.
/// - **Fail-closed Secure Input:** `recordSecureInputDropAndWipe()` zeroes the ring,
///   increments `droppedSecureInput`, and wakes waiters immediately.
public final class HFRFrameRingBuffer: @unchecked Sendable {
    public static let maxMemoryBudgetBytes: Int = 64 * 1024 * 1024

    public struct Slot: @unchecked Sendable {
        public let seq: UInt64
        public let frameId: String
        public let ptsNs: Int64
        public let wallTs: Double
        public let pixelBuffer: CVPixelBuffer
        public let geometry: FrameGeometry
        public let captureBounds: Rect
        public let target: Target
        public let byteSize: Int
    }

    private let condition = NSCondition()
    private let maxMemoryBytes: Int
    private var maxSlots: Int
    private var targetFps: Int
    private var defaultFormat: String
    private var defaultJpegQuality: Double
    private var paused: Bool = false
    private var closed: Bool = false

    private var slots: [Slot] = []
    private var totalBytes: Int = 0
    private var latestSeq: UInt64 = 0
    private var droppedRingOverwrite: UInt64 = 0
    private var droppedSecureInput: UInt64 = 0
    private var lastCaptureToEncodeMs: Double = 0.0
    private var recentFrameTimes: [Double] = []

    public init(
        maxSlots: Int = 30,
        targetFps: Int = 10,
        maxMemoryBytes: Int = HFRFrameRingBuffer.maxMemoryBudgetBytes,
        defaultFormat: String = "jpeg",
        defaultJpegQuality: Double = 0.78
    ) {
        self.maxSlots = max(1, min(60, maxSlots))
        self.targetFps = max(1, min(30, targetFps))
        self.maxMemoryBytes = max(1024 * 1024, min(Self.maxMemoryBudgetBytes, maxMemoryBytes))
        self.defaultFormat = (defaultFormat.lowercased() == "png") ? "png" : "jpeg"
        self.defaultJpegQuality = max(0.5, min(0.95, defaultJpegQuality))
    }

    public func configure(
        maxSlots: Int,
        targetFps: Int,
        defaultFormat: String,
        defaultJpegQuality: Double
    ) {
        condition.lock()
        self.maxSlots = max(1, min(60, maxSlots))
        self.targetFps = max(1, min(30, targetFps))
        self.defaultFormat = (defaultFormat.lowercased() == "png") ? "png" : "jpeg"
        self.defaultJpegQuality = max(0.5, min(0.95, defaultJpegQuality))
        self.paused = false
        self.closed = false
        self.slots.removeAll(keepingCapacity: false)
        self.totalBytes = 0
        self.recentFrameTimes.removeAll(keepingCapacity: false)
        condition.broadcast()
        condition.unlock()
    }

    public func configure(config: CaptureStreamConfig) {
        configure(
            maxSlots: config.ringCapacity,
            targetFps: config.targetFps,
            defaultFormat: config.format,
            defaultJpegQuality: config.jpegQuality
        )
    }

    public var slotCount: Int {
        condition.lock()
        defer { condition.unlock() }
        return slots.count
    }

    public var currentRingBytes: Int {
        condition.lock()
        defer { condition.unlock() }
        return totalBytes
    }

    public func clear() {
        wipe(markClosed: false)
    }

    public func handleSecureInputActivation() {
        recordSecureInputDropAndWipe()
    }

    public func telemetrySnapshot() -> StreamTelemetry {
        telemetry()
    }

    public func readFrames(
        afterSeq: UInt64 = 0,
        maxFrames: Int = 4,
        waitMs: Int = 0,
        format: String? = nil,
        jpegQuality: Double? = nil,
        onFrameMaterialized: ((Slot) -> Void)? = nil
    ) throws -> (frames: [StreamFrameItem], telemetry: StreamTelemetry) {
        try readEncodedFrames(
            afterSeq: afterSeq,
            maxFrames: maxFrames,
            waitMs: waitMs,
            format: format,
            jpegQuality: jpegQuality,
            onFrameMaterialized: onFrameMaterialized
        )
    }

    public func setPaused(_ isPaused: Bool) {
        condition.lock()
        paused = isPaused
        condition.broadcast()
        condition.unlock()
    }

    public var isPaused: Bool {
        condition.lock()
        defer { condition.unlock() }
        return paused
    }

    /// Wipes all retained `CVPixelBuffer`s immediately and unblocks waiting readers.
    public func wipe(markClosed: Bool = false) {
        condition.lock()
        slots.removeAll(keepingCapacity: false)
        totalBytes = 0
        if markClosed { closed = true }
        condition.broadcast()
        condition.unlock()
    }

    /// Records a Secure Input violation, immediately wipes every pixel buffer from RAM,
    /// increments `droppedSecureInput`, and wakes any waiting callers.
    public func recordSecureInputDropAndWipe() {
        condition.lock()
        droppedSecureInput &+= 1
        slots.removeAll(keepingCapacity: false)
        totalBytes = 0
        closed = true
        condition.broadcast()
        condition.unlock()
    }

    /// Zero-copy push of a captured `CVPixelBuffer` into the bounded ring.
    /// Returns the assigned monotonic sequence number, or `nil` if paused/oversized.
    @discardableResult
    public func push(
        pixelBuffer: CVPixelBuffer,
        ptsNs: Int64,
        wallTs: Double = Date().timeIntervalSince1970,
        target: Target,
        geometry: FrameGeometry,
        captureBounds: Rect
    ) -> UInt64? {
        let byteSize = Self.pixelBufferByteSize(pixelBuffer)
        guard byteSize > 0, byteSize <= maxMemoryBytes else {
            return nil
        }

        condition.lock()
        if paused || closed {
            condition.unlock()
            return nil
        }

        // Enforce both slot count and hard ≤64 MB byte budget before inserting.
        while !slots.isEmpty && (slots.count >= maxSlots || (totalBytes + byteSize) > maxMemoryBytes) {
            let evicted = slots.removeFirst()
            totalBytes = max(0, totalBytes - evicted.byteSize)
            droppedRingOverwrite &+= 1
        }

        latestSeq &+= 1
        let seq = latestSeq
        let slot = Slot(
            seq: seq,
            frameId: "f-\(UUID().uuidString.lowercased())",
            ptsNs: ptsNs,
            wallTs: wallTs,
            pixelBuffer: pixelBuffer,
            geometry: geometry,
            captureBounds: captureBounds,
            target: target,
            byteSize: byteSize
        )
        slots.append(slot)
        totalBytes += byteSize

        recentFrameTimes.append(wallTs)
        let cutoff = wallTs - 2.0
        while let first = recentFrameTimes.first, first < cutoff {
            recentFrameTimes.removeFirst()
        }

        condition.broadcast()
        condition.unlock()
        return seq
    }

    public func telemetry() -> StreamTelemetry {
        condition.lock()
        defer { condition.unlock() }
        return telemetryLocked()
    }

    /// Waits on `NSCondition` (`<1ms` wakeup) until frames with `seq > afterSeq` exist or
    /// `waitMs` elapses, then lazily encodes ONLY the requested frames to JPEG or PNG.
    public func readEncodedFrames(
        afterSeq: UInt64 = 0,
        maxFrames: Int = 4,
        waitMs: Int = 0,
        format: String? = nil,
        jpegQuality: Double? = nil,
        onFrameMaterialized: ((Slot) -> Void)? = nil
    ) throws -> (frames: [StreamFrameItem], telemetry: StreamTelemetry) {
        let limit = max(1, min(16, maxFrames))
        let clampedWaitMs = max(0, min(5_000, waitMs))
        let deadline = Date(timeIntervalSinceNow: Double(clampedWaitMs) / 1000.0)

        condition.lock()
        while !closed && !slots.contains(where: { $0.seq > afterSeq }) {
            if clampedWaitMs == 0 || Date() >= deadline {
                break
            }
            if !condition.wait(until: deadline) {
                break
            }
        }
        let matching = slots.filter { $0.seq > afterSeq }
        let selected: [Slot]
        if matching.count > limit {
            selected = Array(matching.suffix(limit))
        } else {
            selected = matching
        }
        let resolvedFormat = (format?.lowercased() == "png" || format?.lowercased() == "jpeg")
            ? format!.lowercased()
            : defaultFormat
        let resolvedQuality = jpegQuality.map { max(0.5, min(0.95, $0)) } ?? defaultJpegQuality
        condition.unlock()

        var items: [StreamFrameItem] = []
        items.reserveCapacity(selected.count)
        let encodeStart = ProcessInfo.processInfo.systemUptime
        for slot in selected {
            let encoded = try Self.encodePixelBuffer(
                slot.pixelBuffer,
                format: resolvedFormat,
                jpegQuality: resolvedQuality
            )
            let digest = SHA256.hash(data: encoded.data)
            let sha256Hex = digest.map { String(format: "%02x", $0) }.joined()
            let payload = FramePayload(
                frameId: slot.frameId,
                mimeType: encoded.mimeType,
                dataB64: encoded.data.base64EncodedString(),
                artifactPath: nil,
                sha256: sha256Hex,
                geometry: slot.geometry
            )
            onFrameMaterialized?(slot)
            items.append(StreamFrameItem(
                seq: slot.seq,
                ptsNs: slot.ptsNs,
                capturedAt: slot.wallTs,
                frame: payload
            ))
        }
        let encodeMs = selected.isEmpty ? 0.0 : (ProcessInfo.processInfo.systemUptime - encodeStart) * 1000.0

        condition.lock()
        if !selected.isEmpty {
            lastCaptureToEncodeMs = encodeMs
        }
        let snap = telemetryLocked()
        condition.unlock()
        return (items, snap)
    }

    /// Scans the HFR ring buffer locally in `<16ms` per frame (typically `<1ms`) to detect
    /// `visual_change` (delta vs baseline > threshold) or `motion_stop` (2 consecutive quiet frames).
    public func waitForVisualTrigger(
        kind: WaitUntilCondition,
        region: Rect? = nil,
        threshold: Double? = nil,
        timeoutMs: Int,
        shouldContinue: () -> Bool = { true }
    ) -> VisualTriggerOutcome {
        let clampedTimeoutMs = max(1, min(60_000, timeoutMs))
        let deadline = Date(timeIntervalSinceNow: Double(clampedTimeoutMs) / 1000.0)
        let resolvedThreshold = threshold ?? (kind == .motionStop ? 0.008 : 0.02)

        var baselineLuma: [UInt8]?
        var previousLuma: [UInt8]?
        var lastScannedSeq: UInt64 = 0
        var quietStreak = 0
        var framesScanned = 0
        var totalScanMs = 0.0
        var lastDelta = 0.0

        // Seed baseline from the latest frame already present in the ring (if any).
        condition.lock()
        let initialSlot = slots.last
        condition.unlock()
        if let initialSlot {
            let t0 = ProcessInfo.processInfo.systemUptime
            let sample = Self.sampleLumaGrid(pixelBuffer: initialSlot.pixelBuffer, region: region)
            totalScanMs += (ProcessInfo.processInfo.systemUptime - t0) * 1000.0
            baselineLuma = sample
            previousLuma = sample
            lastScannedSeq = initialSlot.seq
            framesScanned += 1
        }

        while shouldContinue() && Date() < deadline {
            condition.lock()
            while !closed && !slots.contains(where: { $0.seq > lastScannedSeq }) {
                if !shouldContinue() || Date() >= deadline {
                    break
                }
                let wakeLimit = min(deadline, Date(timeIntervalSinceNow: 0.05))
                _ = condition.wait(until: wakeLimit)
            }
            let nextSlots = slots.filter { $0.seq > lastScannedSeq }
            let isClosed = closed
            condition.unlock()

            if isClosed || !shouldContinue() { break }

            for slot in nextSlots {
                lastScannedSeq = slot.seq
                let t0 = ProcessInfo.processInfo.systemUptime
                let current = Self.sampleLumaGrid(pixelBuffer: slot.pixelBuffer, region: region)
                if baselineLuma == nil {
                    baselineLuma = current
                    previousLuma = current
                    totalScanMs += (ProcessInfo.processInfo.systemUptime - t0) * 1000.0
                    framesScanned += 1
                    continue
                }

                let reference = (kind == .visualChange) ? baselineLuma! : previousLuma!
                let delta = Self.meanNormalizedDelta(reference, current)
                totalScanMs += (ProcessInfo.processInfo.systemUptime - t0) * 1000.0
                framesScanned += 1
                lastDelta = delta
                previousLuma = current

                switch kind {
                case .visualChange:
                    if delta >= resolvedThreshold {
                        return VisualTriggerOutcome(
                            matched: true,
                            triggeredSeq: slot.seq,
                            frameId: slot.frameId,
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
                                triggeredSeq: slot.seq,
                                frameId: slot.frameId,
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
        }

        return VisualTriggerOutcome(
            matched: false,
            triggeredSeq: lastScannedSeq,
            frameId: nil,
            deltaScore: lastDelta,
            framesScanned: framesScanned,
            meanScanMs: totalScanMs / Double(max(1, framesScanned))
        )
    }

    // MARK: - Private Helpers

    private func telemetryLocked() -> StreamTelemetry {
        let fps: Double
        if recentFrameTimes.count >= 2,
           let first = recentFrameTimes.first,
           let last = recentFrameTimes.last,
           last > first
        {
            fps = Double(recentFrameTimes.count - 1) / (last - first)
        } else {
            fps = 0.0
        }
        return StreamTelemetry(
            deliveredFps: (fps * 10.0).rounded() / 10.0,
            targetFps: targetFps,
            latestSeq: latestSeq,
            droppedRingOverwrite: droppedRingOverwrite,
            droppedSecureInput: droppedSecureInput,
            captureToEncodeMs: (lastCaptureToEncodeMs * 100.0).rounded() / 100.0,
            ringBytes: totalBytes,
            paused: paused
        )
    }

    public static func pixelBufferByteSize(_ pb: CVPixelBuffer) -> Int {
        let reported = CVPixelBufferGetDataSize(pb)
        if reported > 0 { return reported }
        return CVPixelBufferGetBytesPerRow(pb) * CVPixelBufferGetHeight(pb)
    }

    /// Hardware-accelerated ImageIO encode directly from a BGRA `CVPixelBuffer` (via zero-copy
    /// `CGDataProvider` view over locked pixel memory) with zero intermediate resize buffer.
    public static func encodePixelBuffer(
        _ pixelBuffer: CVPixelBuffer,
        format: String,
        jpegQuality: Double
    ) throws -> (data: Data, mimeType: String) {
        CVPixelBufferLockBaseAddress(pixelBuffer, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly) }

        guard let base = CVPixelBufferGetBaseAddress(pixelBuffer) else {
            throw ComputerAPIError(httpStatus: 500, code: "encode_failed", message: "Pixel buffer base address unavailable.")
        }
        let width = CVPixelBufferGetWidth(pixelBuffer)
        let height = CVPixelBufferGetHeight(pixelBuffer)
        let bytesPerRow = CVPixelBufferGetBytesPerRow(pixelBuffer)
        let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
        let bitmapInfo = CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.premultipliedFirst.rawValue

        guard let ctx = CGContext(
            data: base,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: bytesPerRow,
            space: colorSpace,
            bitmapInfo: bitmapInfo
        ), let cgImage = ctx.makeImage() else {
            throw ComputerAPIError(httpStatus: 500, code: "encode_failed", message: "Failed to create CGImage from CVPixelBuffer.")
        }

        return try encodeCGImage(cgImage, format: format, jpegQuality: jpegQuality)
    }

    /// Encodes a `CGImage` via ImageIO to either `"jpeg"` (`image/jpeg`) or `"png"` (`image/png`).
    public static func encodeCGImage(
        _ image: CGImage,
        format: String,
        jpegQuality: Double = 0.80
    ) throws -> (data: Data, mimeType: String) {
        let isJPEG = format.lowercased() == "jpeg" || format.lowercased() == "jpg"
        let uti = (isJPEG ? UTType.jpeg : UTType.png).identifier as CFString
        let mime = isJPEG ? "image/jpeg" : "image/png"

        let mutable = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(mutable as CFMutableData, uti, 1, nil) else {
            throw ComputerAPIError(httpStatus: 500, code: "encode_failed", message: "Failed to initialize \(format) encoder.")
        }
        if isJPEG {
            let quality = max(0.5, min(0.95, jpegQuality))
            let options: [CFString: Any] = [
                kCGImageDestinationLossyCompressionQuality: quality,
            ]
            CGImageDestinationAddImage(dest, image, options as CFDictionary)
        } else {
            CGImageDestinationAddImage(dest, image, nil)
        }
        guard CGImageDestinationFinalize(dest) else {
            throw ComputerAPIError(httpStatus: 500, code: "encode_failed", message: "Failed to finalize \(format) encoding.")
        }
        return (mutable as Data, mime)
    }

    /// Subsamples a `CVPixelBuffer` (32BGRA) directly in memory into a compact luma grid
    /// (≤64×64 samples = 4,096 bytes) so per-frame visual change / motion-stop checks run in `<0.5 ms`.
    public static func sampleLumaGrid(pixelBuffer: CVPixelBuffer, region: Rect?) -> [UInt8] {
        CVPixelBufferLockBaseAddress(pixelBuffer, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly) }

        guard let base = CVPixelBufferGetBaseAddress(pixelBuffer) else { return [] }
        let width = CVPixelBufferGetWidth(pixelBuffer)
        let height = CVPixelBufferGetHeight(pixelBuffer)
        let bytesPerRow = CVPixelBufferGetBytesPerRow(pixelBuffer)
        guard width > 0, height > 0 else { return [] }

        let minX: Int
        let minY: Int
        let maxX: Int
        let maxY: Int
        if let region, region.width > 0, region.height > 0 {
            if region.x >= 0, region.y >= 0, region.width <= 1.0, region.height <= 1.0,
               (region.x + region.width) <= 1.001, (region.y + region.height) <= 1.001
            {
                // Normalized [0..1] ROI
                minX = max(0, min(width - 1, Int((region.x * Double(width)).rounded(.down))))
                minY = max(0, min(height - 1, Int((region.y * Double(height)).rounded(.down))))
                maxX = max(minX + 1, min(width, Int(((region.x + region.width) * Double(width)).rounded(.up))))
                maxY = max(minY + 1, min(height, Int(((region.y + region.height) * Double(height)).rounded(.up))))
            } else {
                // Pixel-space ROI clamped to frame bounds
                minX = max(0, min(width - 1, Int(region.x.rounded(.down))))
                minY = max(0, min(height - 1, Int(region.y.rounded(.down))))
                maxX = max(minX + 1, min(width, Int((region.x + region.width).rounded(.up))))
                maxY = max(minY + 1, min(height, Int((region.y + region.height).rounded(.up))))
            }
        } else {
            minX = 0
            minY = 0
            maxX = width
            maxY = height
        }

        let spanW = max(1, maxX - minX)
        let spanH = max(1, maxY - minY)
        let cols = min(64, spanW)
        let rows = min(64, spanH)
        let stepX = max(1, spanW / cols)
        let stepY = max(1, spanH / rows)

        let ptr = base.assumingMemoryBound(to: UInt8.self)
        var grid: [UInt8] = []
        grid.reserveCapacity(cols * rows)

        var y = minY
        while y < maxY {
            let rowPtr = ptr.advanced(by: y * bytesPerRow)
            var x = minX
            while x < maxX {
                let offset = x * 4
                let b = Int(rowPtr[offset])
                let g = Int(rowPtr[offset + 1])
                let r = Int(rowPtr[offset + 2])
                // Fast integer Rec.601 luma approximation: (77*R + 150*G + 29*B) >> 8
                let luma = UInt8((77 * r + 150 * g + 29 * b) >> 8)
                grid.append(luma)
                x += stepX
            }
            y += stepY
        }
        return grid
    }

    public static func meanNormalizedDelta(_ a: [UInt8], _ b: [UInt8]) -> Double {
        let count = min(a.count, b.count)
        guard count > 0 else { return 0.0 }
        var sum = 0
        for i in 0..<count {
            let diff = Int(a[i]) - Int(b[i])
            sum += diff >= 0 ? diff : -diff
        }
        return Double(sum) / (Double(count) * 255.0)
    }

    /// Subsamples a `CGImage` directly into a compact grayscale luma grid (<=64x64 bytes)
    /// matching `sampleLumaGrid(pixelBuffer:region:)` so single-shot `wait_until(visual_change)`
    /// and `motion_stop` polling works without an active HFR `SCStream`.
    public static func sampleLumaGrid(cgImage: CGImage, region: Rect?) -> [UInt8] {
        let width = cgImage.width
        let height = cgImage.height
        guard width > 0, height > 0 else { return [] }

        let sourceImage: CGImage
        if let region, region.width > 0, region.height > 0 {
            let cropRect: CGRect
            if region.x >= 0, region.y >= 0, region.width <= 1.0, region.height <= 1.0,
               (region.x + region.width) <= 1.001, (region.y + region.height) <= 1.001
            {
                let rx = max(0, min(width - 1, Int((region.x * Double(width)).rounded(.down))))
                let ry = max(0, min(height - 1, Int((region.y * Double(height)).rounded(.down))))
                let rw = max(1, min(width - rx, Int((region.width * Double(width)).rounded(.up))))
                let rh = max(1, min(height - ry, Int((region.height * Double(height)).rounded(.up))))
                cropRect = CGRect(x: rx, y: ry, width: rw, height: rh)
            } else {
                let rx = max(0, min(width - 1, Int(region.x.rounded(.down))))
                let ry = max(0, min(height - 1, Int(region.y.rounded(.down))))
                let rw = max(1, min(width - rx, Int(region.width.rounded(.up))))
                let rh = max(1, min(height - ry, Int(region.height.rounded(.up))))
                cropRect = CGRect(x: rx, y: ry, width: rw, height: rh)
            }
            sourceImage = cgImage.cropping(to: cropRect) ?? cgImage
        } else {
            sourceImage = cgImage
        }

        let cols = max(1, min(64, sourceImage.width))
        let rows = max(1, min(64, sourceImage.height))
        var pixels = [UInt8](repeating: 0, count: cols * rows)
        let colorSpace = CGColorSpaceCreateDeviceGray()
        let ok = pixels.withUnsafeMutableBytes { buf -> Bool in
            guard let ptr = buf.baseAddress,
                  let ctx = CGContext(
                      data: ptr,
                      width: cols,
                      height: rows,
                      bitsPerComponent: 8,
                      bytesPerRow: cols,
                      space: colorSpace,
                      bitmapInfo: CGImageAlphaInfo.none.rawValue
                  )
            else { return false }
            ctx.interpolationQuality = .low
            ctx.draw(sourceImage, in: CGRect(x: 0, y: 0, width: cols, height: rows))
            return true
        }
        return ok ? pixels : []
    }
}
