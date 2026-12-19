import CoreGraphics
import Foundation

/// Pure coordinate-conversion and reading-order helpers bridging macOS Vision
/// (`VNRecognizedTextObservation`, bottom-left normalized `[0..1]`) to the
/// top-left `OCRTextBlock` wire contract shared with Local Operator Core.
public enum OCRGeometry {
    /// Converts a Vision bottom-left normalized bounding box into top-left
    /// normalized `[0..1]`, `model_visible` pixel bounds, and optional top-left
    /// logical desktop bounds (`FrameGeometry.captureBounds`).
    public static func convertVisionBoundingBox(
        _ visionRect: CGRect,
        geometry: FrameGeometry
    ) -> (bounds: Rect, normalizedBounds: Rect, desktopBounds: Rect?) {
        let clampedX = clampUnit(Double(visionRect.origin.x))
        let clampedW = max(0.0, min(1.0 - clampedX, Double(visionRect.size.width)))
        let clampedBottomY = clampUnit(Double(visionRect.origin.y))
        let clampedH = max(0.0, min(1.0 - clampedBottomY, Double(visionRect.size.height)))
        // Vision origin is bottom-left; flip vertically once to top-left origin.
        let topLeftY = clampUnit(1.0 - clampedBottomY - clampedH)

        let normalized = Rect(x: clampedX, y: topLeftY, width: clampedW, height: clampedH)
        let mvW = Double(geometry.modelVisible.width)
        let mvH = Double(geometry.modelVisible.height)
        let pixelBounds = Rect(
            x: normalized.x * mvW,
            y: normalized.y * mvH,
            width: normalized.width * mvW,
            height: normalized.height * mvH
        )
        let desktopBounds: Rect? = geometry.captureBounds.map { cb in
            Rect(
                x: cb.x + normalized.x * cb.width,
                y: cb.y + normalized.y * cb.height,
                width: normalized.width * cb.width,
                height: normalized.height * cb.height
            )
        }
        return (pixelBounds, normalized, desktopBounds)
    }

    public static func makeBlock(
        text: String,
        confidence: Double,
        visionBoundingBox: CGRect,
        geometry: FrameGeometry
    ) -> OCRTextBlock {
        let converted = convertVisionBoundingBox(visionBoundingBox, geometry: geometry)
        let clampedConfidence = clampUnit(confidence)
        return OCRTextBlock(
            text: text,
            confidence: clampedConfidence,
            bounds: converted.bounds,
            normalizedBounds: converted.normalizedBounds,
            desktopBounds: converted.desktopBounds
        )
    }

    /// Sorts OCR blocks in deterministic visual reading order (top-to-bottom, left-to-right).
    ///
    /// Uses a two-pass strict-weak-ordering sort followed by visual-line grouping so
    /// slightly misaligned tokens on the same horizontal row (e.g. button labels with
    /// ascenders vs lowercase text) stay ordered left-to-right without ever violating
    /// Swift `sorted(by:)` transitivity.
    public static func sortReadingOrder(_ blocks: [OCRTextBlock]) -> [OCRTextBlock] {
        guard blocks.count > 1 else { return blocks }
        let byTop = blocks.sorted { lhs, rhs in
            if lhs.bounds.y != rhs.bounds.y { return lhs.bounds.y < rhs.bounds.y }
            if lhs.bounds.x != rhs.bounds.x { return lhs.bounds.x < rhs.bounds.x }
            return lhs.text < rhs.text
        }

        var lines: [[OCRTextBlock]] = []
        var lineMidYs: [Double] = []
        var lineMinHeights: [Double] = []

        for block in byTop {
            let midY = block.bounds.y + block.bounds.height * 0.5
            let h = max(1.0, block.bounds.height)
            if let lastMid = lineMidYs.last, let lastMinH = lineMinHeights.last,
               abs(midY - lastMid) <= min(h, lastMinH) * 0.5
            {
                let idx = lines.count - 1
                lines[idx].append(block)
                let count = Double(lines[idx].count)
                lineMidYs[idx] = ((lastMid * (count - 1.0)) + midY) / count
                lineMinHeights[idx] = min(lastMinH, h)
            } else {
                lines.append([block])
                lineMidYs.append(midY)
                lineMinHeights.append(h)
            }
        }

        var result: [OCRTextBlock] = []
        result.reserveCapacity(blocks.count)
        for line in lines {
            let sortedLine = line.sorted { lhs, rhs in
                if lhs.bounds.x != rhs.bounds.x { return lhs.bounds.x < rhs.bounds.x }
                if lhs.bounds.y != rhs.bounds.y { return lhs.bounds.y < rhs.bounds.y }
                return lhs.text < rhs.text
            }
            result.append(contentsOf: sortedLine)
        }
        return result
    }

    @inline(__always)
    private static func clampUnit(_ v: Double) -> Double {
        guard v.isFinite else { return 0.0 }
        return max(0.0, min(1.0, v))
    }
}
