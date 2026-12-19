import Foundation

/// Top-left-origin integer pixel dimensions for a captured or model-visible frame.
public struct FrameSize: Codable, Equatable, Hashable, Sendable {
    public let width: Int
    public let height: Int
    public let origin: String
    public let unit: String

    public init(width: Int, height: Int, origin: String = "top_left", unit: String = "pixel") throws {
        guard width >= 1, width <= 1_000_000, height >= 1, height <= 1_000_000 else {
            throw FrameGeometryError.invalidDimensions(width: width, height: height)
        }
        guard origin == "top_left" else {
            throw FrameGeometryError.invalidOrigin(origin)
        }
        guard unit == "pixel" else {
            throw FrameGeometryError.invalidUnit(unit)
        }
        self.width = width
        self.height = height
        self.origin = origin
        self.unit = unit
    }
}

/// An integer pixel coordinate in top-left pixel space.
public struct PixelPoint: Codable, Equatable, Hashable, Sendable {
    public let x: Int
    public let y: Int

    public init(x: Int, y: Int) {
        self.x = x
        self.y = y
    }
}

public enum FrameGeometryError: Error, Equatable, Sendable, LocalizedError {
    case invalidDimensions(width: Int, height: Int)
    case invalidOrigin(String)
    case invalidUnit(String)
    case coordinateOutOfBounds(x: Int, y: Int, width: Int, height: Int)

    public var errorDescription: String? {
        switch self {
        case let .invalidDimensions(width, height):
            return "Invalid frame dimensions \(width)x\(height); width and height must be in 1...1_000_000."
        case let .invalidOrigin(origin):
            return "Unsupported frame origin '\(origin)'; expected 'top_left'."
        case let .invalidUnit(unit):
            return "Unsupported frame unit '\(unit)'; expected 'pixel'."
        case let .coordinateOutOfBounds(x, y, width, height):
            return "Coordinate (\(x), \(y)) is outside model-visible frame \(width)x\(height)."
        }
    }
}

/// Native capture geometry and the exact resized frame shown to the model.
///
/// Exact coordinate mapping matches `local_operator/evaluation/protocol.py`:
/// for axis length `mv` -> `nat` and integer coordinate `c` in `0..<mv`:
/// - `c == 0` -> `0`
/// - `c == mv - 1` -> `nat - 1`
/// - else -> `floor(c * nat / mv)` (exact integer division `(c * nat) / mv`)
/// Out-of-bounds coordinates (`< 0` or `>= mv`) are strictly rejected rather than clamped.
public struct FrameGeometry: Codable, Equatable, Hashable, Sendable {
    public let native: FrameSize
    public let modelVisible: FrameSize
    public let captureBounds: Rect?
    public let cropRect: Rect?

    enum CodingKeys: String, CodingKey {
        case native
        case modelVisible = "model_visible"
        case captureBounds = "capture_bounds"
        case cropRect = "crop_rect"
    }

    public init(
        native: FrameSize,
        modelVisible: FrameSize,
        captureBounds: Rect? = nil,
        cropRect: Rect? = nil
    ) {
        self.native = native
        self.modelVisible = modelVisible
        self.captureBounds = captureBounds
        self.cropRect = cropRect
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(native, forKey: .native)
        try c.encode(modelVisible, forKey: .modelVisible)
        try c.encodeIfPresent(captureBounds, forKey: .captureBounds)
        try c.encodeIfPresent(cropRect, forKey: .cropRect)
    }

    /// Maps a model-visible integer pixel into the native captured frame's integer pixel space.
    /// Rejects any coordinate outside `0..<modelVisible.width` × `0..<modelVisible.height`.
    public func modelToNative(x: Int, y: Int) throws -> PixelPoint {
        guard x >= 0, x < modelVisible.width, y >= 0, y < modelVisible.height else {
            throw FrameGeometryError.coordinateOutOfBounds(
                x: x,
                y: y,
                width: modelVisible.width,
                height: modelVisible.height
            )
        }
        return PixelPoint(
            x: Self.scaleAxis(x, sourceLength: modelVisible.width, destinationLength: native.width),
            y: Self.scaleAxis(y, sourceLength: modelVisible.height, destinationLength: native.height)
        )
    }

    /// Maps a native integer pixel into the model-visible frame's integer pixel space.
    public func nativeToModel(x: Int, y: Int) throws -> PixelPoint {
        guard x >= 0, x < native.width, y >= 0, y < native.height else {
            throw FrameGeometryError.coordinateOutOfBounds(
                x: x,
                y: y,
                width: native.width,
                height: native.height
            )
        }
        return PixelPoint(
            x: Self.scaleAxis(x, sourceLength: native.width, destinationLength: modelVisible.width),
            y: Self.scaleAxis(y, sourceLength: native.height, destinationLength: modelVisible.height)
        )
    }

    /// Maps a model-visible pixel directly into top-left desktop logical coordinates
    /// using the logical window/display bounds captured alongside the frame.
    public func modelToDesktopLogical(x: Int, y: Int, captureBounds: Rect) throws -> (x: Double, y: Double) {
        let nativePt = try modelToNative(x: x, y: y)
        let normX: Double
        if native.width <= 1 {
            normX = 0.0
        } else {
            normX = Double(nativePt.x) / Double(native.width)
        }
        let normY: Double
        if native.height <= 1 {
            normY = 0.0
        } else {
            normY = Double(nativePt.y) / Double(native.height)
        }
        let lx = captureBounds.x + normX * captureBounds.width
        let ly = captureBounds.y + normY * captureBounds.height
        return (x: lx, y: ly)
    }

    @inline(__always)
    static func scaleAxis(_ c: Int, sourceLength src: Int, destinationLength dst: Int) -> Int {
        if c == 0 {
            return 0
        }
        if c == src - 1 {
            return dst - 1
        }
        // Use Int64 to guarantee overflow-free exact integer division up to MAX_DIMENSION^2 (10^12).
        let scaled = (Int64(c) * Int64(dst)) / Int64(src)
        return Int(scaled)
    }
}
