import CoreGraphics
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
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = false
        request.automaticallyDetectsLanguage = true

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
