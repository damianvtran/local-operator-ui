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

    /// Resolve supported languages once per process so per-frame OCR never repeats
    /// Vision's framework capability enumeration.
    private static let preferredRecognitionLanguages: [String] = {
        let probe = VNRecognizeTextRequest()
        probe.recognitionLevel = .accurate
        if let supported = try? probe.supportedRecognitionLanguages(), supported.contains("en-US") {
            return ["en-US"]
        }
        return []
    }()

    /// Runs `VNRecognizeTextRequest` (accurate, language correction disabled for UI
    /// labels/buttons/identifiers) on `cgImage` and returns reading-order `OCRTextBlock`s
    /// capped at `maxBlocks` along with measured latency in milliseconds.
    public static func recognizeText(
        cgImage: CGImage,
        geometry: FrameGeometry,
        maxBlocks: Int = defaultMaxBlocks
    ) throws -> OCRResult {
        let started = ProcessInfo.processInfo.systemUptime
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = false
        if !preferredRecognitionLanguages.isEmpty {
            request.recognitionLanguages = preferredRecognitionLanguages
        }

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
