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

/// A resolution-independent point inside a captured span.
///
/// `u` runs left to right and `v` top to bottom, both as fractions of the span's
/// logical `capture_bounds` (see `FrameGeometry.modelToDesktopFraction`). The
/// integer `PixelPoint` stays authoritative when a client does not send one.
public struct NormalizedPoint: Codable, Equatable, Hashable, Sendable {
    public let u: Double
    public let v: Double

    public init(u: Double, v: Double) {
        self.u = u
        self.v = v
    }
}

/// Normalized `(u, v)` targets carried by a pointer action, alongside its untouched
/// integer pixel coordinates. Single-point actions use `point`; `drag` uses
/// `start`/`end` for its endpoints and `waypoints` aligned one-to-one with the
/// integer waypoint array (`nil` entries keep that waypoint on the integer path).
public struct NormalizedPointerTargets: Codable, Equatable, Sendable {
    public let point: NormalizedPoint?
    public let start: NormalizedPoint?
    public let end: NormalizedPoint?
    public let waypoints: [NormalizedPoint?]

    public init(
        point: NormalizedPoint? = nil,
        start: NormalizedPoint? = nil,
        end: NormalizedPoint? = nil,
        waypoints: [NormalizedPoint?] = []
    ) {
        self.point = point
        self.start = start
        self.end = end
        self.waypoints = waypoints
    }
}

public enum FrameGeometryError: Error, Equatable, Sendable, LocalizedError {
    case invalidDimensions(width: Int, height: Int)
    case invalidOrigin(String)
    case invalidUnit(String)
    case coordinateOutOfBounds(x: Int, y: Int, width: Int, height: Int)
    case invalidNormalizedCoordinate(u: Double, v: Double)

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
        case let .invalidNormalizedCoordinate(u, v):
            return "Normalized coordinate (\(u), \(v)) must be finite unit fractions in [0, 1]."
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

    /// Maps a resolution-independent normalized point `(u, v) ∈ [0, 1]²` straight into
    /// top-left desktop logical coordinates: `captureBounds.origin + (u · width, v · height)`.
    ///
    /// The interior is strictly linear in `Double` — no integer rounding and no native-pixel
    /// round trip — so sub-point targets (a one-device-pixel drag at any display scale) stay
    /// exact. Each axis fraction is clamped to `[0.5 / native, 1 − 0.5 / native]`: `u = 0`
    /// lands on the centre of the first native device pixel, `u = 1` on the centre of the
    /// last, and every value maps inside the captured span.
    public func modelToDesktopFraction(u: Double, v: Double, captureBounds: Rect) throws -> (x: Double, y: Double) {
        guard u.isFinite, v.isFinite, u >= 0, u <= 1, v >= 0, v <= 1 else {
            throw FrameGeometryError.invalidNormalizedCoordinate(u: u, v: v)
        }
        let cu = Self.clampNormalizedFraction(u, nativeLength: native.width)
        let cv = Self.clampNormalizedFraction(v, nativeLength: native.height)
        return (
            x: captureBounds.x + cu * captureBounds.width,
            y: captureBounds.y + cv * captureBounds.height
        )
    }

    /// Clamps a unit fraction to the centre-to-centre device-pixel range
    /// `[0.5 / nativeLength, 1 − 0.5 / nativeLength]`, keeping the first and last
    /// device-pixel centres reachable and every accepted value inside the span.
    @inline(__always)
    public static func clampNormalizedFraction(_ t: Double, nativeLength: Int) -> Double {
        let n = Double(max(nativeLength, 1))
        let lo = 0.5 / n
        let hi = 1.0 - lo
        return min(max(t, lo), hi)
    }

    /// The native device-pixel index containing the normalized point, derived from the
    /// same clamped fraction the desktop mapping posts. Used for the compatibility
    /// `mapped_point` receipt field; the fraction itself is never quantised for dispatch.
    public func normalizedToNativePixel(u: Double, v: Double) -> PixelPoint {
        let cu = Self.clampNormalizedFraction(u, nativeLength: native.width)
        let cv = Self.clampNormalizedFraction(v, nativeLength: native.height)
        let nx = min(native.width - 1, max(0, Int((cu * Double(native.width)).rounded(.down))))
        let ny = min(native.height - 1, max(0, Int((cv * Double(native.height)).rounded(.down))))
        return PixelPoint(x: nx, y: ny)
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
