import CoreGraphics
import CoreText
import Foundation
import Vision
import ComputerCore

/// Fast on-device macOS Vision OCR (`VNRecognizeTextRequest`) engine converting
/// recognized text observations into top-left `OCRTextBlock` coordinates aligned
/// directly with `FrameGeometry` (`model_visible` pixels, `[0..1]` normalized,
/// and top-left logical desktop bounds).
public enum VisionOCREngine {
    public static let defaultMaxBlocks: Int = 500

    public struct OCRResult: Sendable {
        public let blocks: [OCRTextBlock]
        public let latencyMs: Double

        public init(blocks: [OCRTextBlock], latencyMs: Double) {
            self.blocks = blocks
            self.latencyMs = latencyMs
        }
    }

    /// Dedicated GCD queue for synchronous Vision `VNImageRequestHandler.perform` work.
    /// Apple's TextRecognition calls `Task.unsafeSynchronous` internally (blocking on a
    /// semaphore while another Swift Task compiles ANE models), which can starve or deadlock
    /// Swift Concurrency's cooperative thread pool if executed directly on a Task thread.
    private static let ocrQueue = DispatchQueue(
        label: "com.local-operator.computer.vision-ocr",
        qos: .userInitiated
    )

    private static let warmUpLock = NSLock()
    nonisolated(unsafe) private static var warmUpStarted = false

    /// The one Vision text-recognition configuration shared by real OCR requests and the
    /// warm-up. Vision compiles its on-device model against the request configuration, so a
    /// warm-up built with different flags would compile a different model than the first
    /// real `observe(ocr)` uses. Never fork these settings between the two call sites.
    private static func makeTextRequest() -> VNRecognizeTextRequest {
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = false
        request.automaticallyDetectsLanguage = true
        return request
    }

    /// Pre-warms on-device Vision text recognition once per process so the first real
    /// `recognizeText` call does not pay the cold-start model compile. Measured in the
    /// headless companion on a busy host: the first `observe(mode: .ocr)` cost 106.5 s of
    /// `ocr_latency_ms` without this call and 2.4 s with it (next call 0.6 s); the live app
    /// session measured 12.8 s cold vs 0.5 s warm.
    ///
    /// Best effort and idempotent: the first caller runs one tiny synthetic recognition,
    /// later callers return immediately, and no error escapes. Callers must not await it on
    /// a latency-sensitive path.
    ///
    /// The work runs on `ocrQueue` at `.userInitiated`, not on a low-priority queue: the same
    /// warm-up on a `.utility` queue was still unfinished after 240 s (8.9 s CPU) because the
    /// ANE compile is throttled on efficiency cores, while these runs took 55.5 s and 2.2 s.
    /// Sharing the one serial OCR queue also keeps the warm-up `perform` from racing a real
    /// request's first `perform`; a request that arrives mid-warm-up waits on the same
    /// compile it would otherwise have paid itself.
    public static func warmUp() async {
        let shouldWarm = warmUpLock.withLock { () -> Bool in
            if warmUpStarted { return false }
            warmUpStarted = true
            return true
        }
        guard shouldWarm else { return }
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            ocrQueue.async {
                // Swallow every failure: a warm-up is an optimization, never a requirement.
                _ = try? warmUpSync()
                continuation.resume()
            }
        }
    }

    private static func warmUpSync() throws {
        guard let image = makeWarmUpImage() else { return }
        let request = makeTextRequest()
        let handler = VNImageRequestHandler(cgImage: image, orientation: .up, options: [:])
        try handler.perform([request])
    }

    /// Builds the throwaway 200x60 white image with one short dark word used only to drive
    /// the model compile. Recognition output is discarded; the image needs no UI fidelity.
    static func makeWarmUpImage() -> CGImage? {
        let width = 200
        let height = 60
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        let bitmapInfo = CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.premultipliedFirst.rawValue
        guard let ctx = CGContext(
            data: nil,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: width * 4,
            space: colorSpace,
            bitmapInfo: bitmapInfo
        ) else { return nil }

        ctx.setFillColor(CGColor(red: 1.0, green: 1.0, blue: 1.0, alpha: 1.0))
        ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))

        let font = CTFontCreateWithName("Helvetica-Bold" as CFString, 28.0, nil)
        let attrs: [CFString: Any] = [
            kCTFontAttributeName: font,
            kCTForegroundColorAttributeName: CGColor(red: 0.05, green: 0.05, blue: 0.05, alpha: 1.0),
        ]
        guard let attributed = CFAttributedStringCreate(nil, "warm" as CFString, attrs as CFDictionary) else {
            return nil
        }
        let line = CTLineCreateWithAttributedString(attributed)
        ctx.textMatrix = .identity
        ctx.textPosition = CGPoint(x: 16, y: 18)
        CTLineDraw(line, ctx)
        return ctx.makeImage()
    }

    /// Runs `VNRecognizeTextRequest` (accurate, language correction disabled for UI
    /// labels/buttons/identifiers, automatic multilingual detection enabled) on a dedicated
    /// GCD queue off Swift's cooperative pool, returning reading-order `OCRTextBlock`s
    /// capped at `maxBlocks` along with measured latency in milliseconds.
    public static func recognizeText(
        cgImage: CGImage,
        geometry: FrameGeometry,
        maxBlocks: Int = defaultMaxBlocks
    ) async throws -> OCRResult {
        try await withCheckedThrowingContinuation { continuation in
            ocrQueue.async {
                do {
                    let result = try recognizeTextSync(
                        cgImage: cgImage,
                        geometry: geometry,
                        maxBlocks: maxBlocks
                    )
                    continuation.resume(returning: result)
                } catch {
                    continuation.resume(throwing: error)
                }
            }
        }
    }

    private static func recognizeTextSync(
        cgImage: CGImage,
        geometry: FrameGeometry,
        maxBlocks: Int
    ) throws -> OCRResult {
        let started = ProcessInfo.processInfo.systemUptime
        let request = makeTextRequest()

        let handler = VNImageRequestHandler(cgImage: cgImage, orientation: .up, options: [:])
        try handler.perform([request])

        let observations = request.results ?? []
        var blocks: [OCRTextBlock] = []
        blocks.reserveCapacity(observations.count)
        for obs in observations {
            guard let candidate = obs.topCandidates(1).first else { continue }
            let trimmed = candidate.string.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { continue }
            blocks.append(
                OCRGeometry.makeBlock(
                    text: trimmed,
                    confidence: Double(candidate.confidence),
                    visionBoundingBox: obs.boundingBox,
                    geometry: geometry
                )
            )
        }

        let sorted = OCRGeometry.sortReadingOrder(blocks)
        let cap = max(1, maxBlocks)
        let capped = sorted.count > cap ? Array(sorted.prefix(cap)) : sorted
        let latencyMs = max(0.0, (ProcessInfo.processInfo.systemUptime - started) * 1000.0)
        return OCRResult(blocks: capped, latencyMs: latencyMs)
    }
}
