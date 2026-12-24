import CoreGraphics
import Foundation

/// One passive physical-pointer sample in global top-left display points.
public struct PointerTrailPoint: Codable, Equatable, Sendable {
    public let x: Double
    public let y: Double
    /// Monotonic seconds (`ProcessInfo.processInfo.systemUptime`) when the sample was recorded.
    public let t: TimeInterval

    public init(x: Double, y: Double, t: TimeInterval) {
        self.x = x
        self.y = y
        self.t = t
    }

    public init(point: CGPoint, t: TimeInterval) {
        self.init(x: Double(point.x), y: Double(point.y), t: t)
    }

    public var cgPoint: CGPoint { CGPoint(x: x, y: y) }
}

/// Physical mouse button that produced a click marker.
public enum PointerTrailButton: String, Codable, Equatable, Sendable {
    case left
    case right
    case other
}

/// A physical button-down marker (always kept at full fidelity; never down-sampled).
public struct PointerTrailClick: Equatable, Sendable {
    public let x: Double
    public let y: Double
    public let t: TimeInterval
    public let button: PointerTrailButton

    public init(x: Double, y: Double, t: TimeInterval, button: PointerTrailButton) {
        self.x = x
        self.y = y
        self.t = t
        self.button = button
    }
}

/// A stop anchor: the pointer rested within `dwellRadius` of `(x, y)` for at least
/// `dwellThreshold` seconds, starting at `start`. `end` is the last time the pointer was
/// still inside the anchor radius (`nil` while the pointer is still resting there); never the
/// departure event, so a rest that qualified on departure reports only its definitely-inside
/// interval and may be shorter than `dwellThreshold`.
public struct PointerTrailDwell: Equatable, Sendable {
    public let x: Double
    public let y: Double
    public let start: TimeInterval
    public let end: TimeInterval?

    public init(x: Double, y: Double, start: TimeInterval, end: TimeInterval?) {
        self.x = x
        self.y = y
        self.start = start
        self.end = end
    }

    public func duration(at now: TimeInterval) -> TimeInterval {
        max(0, (end ?? now) - start)
    }
}

/// Bounded window of the passive pointer trail, filtered to a requested span.
public struct PointerTrailSnapshot: Equatable, Sendable {
    /// Oldest → newest.
    public let points: [PointerTrailPoint]
    /// Oldest → newest.
    public let clicks: [PointerTrailClick]
    /// Oldest → newest. Open dwells are closed at `generatedAt`.
    public let dwells: [PointerTrailDwell]
    /// Bounding box of `points` in display points, `nil` when the window holds no points.
    public let bbox: CGRect?
    /// Effective requested span after clamping to `0...configuration.spanSeconds`.
    public let spanSeconds: TimeInterval
    /// Instant the snapshot was taken (monotonic seconds).
    public let generatedAt: TimeInterval

    public init(
        points: [PointerTrailPoint],
        clicks: [PointerTrailClick],
        dwells: [PointerTrailDwell],
        bbox: CGRect?,
        spanSeconds: TimeInterval,
        generatedAt: TimeInterval
    ) {
        self.points = points
        self.clicks = clicks
        self.dwells = dwells
        self.bbox = bbox
        self.spanSeconds = spanSeconds
        self.generatedAt = generatedAt
    }
}

/// Tunables for the passive pointer trail. The span is clamped to `5...30` s; the default
/// is 10 s bounded by a hard cap of 600 points.
public struct PointerTrailConfiguration: Equatable, Sendable {
    public static let minSpanSeconds: TimeInterval = 5
    public static let maxSpanSeconds: TimeInterval = 30
    public static let defaultSpanSeconds: TimeInterval = 10
    public static let defaultPointCap: Int = 600
    /// Append a sample only when the pointer moved at least this many display points…
    public static let defaultMinMoveDistancePoints: CGFloat = 2
    /// …or this much time elapsed since the last stored sample.
    public static let defaultMinSampleIntervalSeconds: TimeInterval = 0.040
    /// A stop of at least this long counts as a dwell anchor.
    public static let defaultDwellThresholdSeconds: TimeInterval = 0.400
    /// The pointer must stay within this radius of the anchor to count as resting.
    public static let defaultDwellRadiusPoints: CGFloat = 3
    public static let defaultClickCap: Int = 64
    public static let defaultDwellCap: Int = 64

    public let spanSeconds: TimeInterval
    public let pointCap: Int
    public let minMoveDistancePoints: CGFloat
    public let minSampleIntervalSeconds: TimeInterval
    public let dwellThresholdSeconds: TimeInterval
    public let dwellRadiusPoints: CGFloat
    public let clickCap: Int
    public let dwellCap: Int

    public init(
        spanSeconds: TimeInterval = PointerTrailConfiguration.defaultSpanSeconds,
        pointCap: Int = PointerTrailConfiguration.defaultPointCap,
        minMoveDistancePoints: CGFloat = PointerTrailConfiguration.defaultMinMoveDistancePoints,
        minSampleIntervalSeconds: TimeInterval = PointerTrailConfiguration.defaultMinSampleIntervalSeconds,
        dwellThresholdSeconds: TimeInterval = PointerTrailConfiguration.defaultDwellThresholdSeconds,
        dwellRadiusPoints: CGFloat = PointerTrailConfiguration.defaultDwellRadiusPoints,
        clickCap: Int = PointerTrailConfiguration.defaultClickCap,
        dwellCap: Int = PointerTrailConfiguration.defaultDwellCap
    ) {
        let finiteSpan = spanSeconds.isFinite ? spanSeconds : Self.defaultSpanSeconds
        self.spanSeconds = min(max(finiteSpan, Self.minSpanSeconds), Self.maxSpanSeconds)
        self.pointCap = max(1, pointCap)
        self.minMoveDistancePoints = max(0, minMoveDistancePoints)
        self.minSampleIntervalSeconds = max(0, minSampleIntervalSeconds)
        self.dwellThresholdSeconds = max(0, dwellThresholdSeconds)
        self.dwellRadiusPoints = max(0, dwellRadiusPoints)
        self.clickCap = max(1, clickCap)
        self.dwellCap = max(1, dwellCap)
    }

    public static let `default` = PointerTrailConfiguration()
}

/// Memory-only, bounded, event-driven ring buffer of the user's **physical** pointer motion.
///
/// - Fed from the passive `CGEventTap` in `PhysicalInputMonitor` (never polled, zero idle
///   cost, synthetic agent events are filtered before they reach this type).
/// - Down-sampled: a move sample is appended only when the pointer moved ≥ 2 pt or ≥ 40 ms
///   elapsed since the last stored sample, so a slow hand does not flood the buffer.
/// - Bounded twice: by time (default 10 s, configurable 5–30 s) and by a hard point cap
///   (~600 points, oldest evicted first).
/// - Never persisted; `clear()` is invoked when the monitor stops and when the companion hides.
/// - Thread-safe: the event-tap callback records while HTTP handlers snapshot concurrently.
public final class PointerTrail: @unchecked Sendable {
    public let configuration: PointerTrailConfiguration

    private struct StoredDwell {
        let id: UInt64
        let x: Double
        let y: Double
        let start: TimeInterval
        var end: TimeInterval?
    }

    private struct Anchor {
        let x: Double
        let y: Double
        let start: TimeInterval
        /// Last timestamp the pointer was observed inside the anchor radius. A dwell closes here,
        /// never at the departure event, so a rest is never overstated.
        var lastInside: TimeInterval
        var dwellId: UInt64?
    }

    private let lock = NSLock()
    private var points: [PointerTrailPoint] = []
    private var clicks: [PointerTrailClick] = []
    private var dwells: [StoredDwell] = []
    private var anchor: Anchor?
    private var nextDwellId: UInt64 = 0

    public init(configuration: PointerTrailConfiguration = .default) {
        self.configuration = configuration
        points.reserveCapacity(min(configuration.pointCap, 256))
    }

    // MARK: - Queries

    public var count: Int {
        lock.withLock { points.count }
    }

    public var isEmpty: Bool {
        lock.withLock { points.isEmpty }
    }

    /// Most recent stored sample, or `nil` when the trail holds no points.
    public var latest: PointerTrailPoint? {
        lock.withLock { points.last }
    }

    /// Current pointer position from the trail: the newest sample while it is still inside the
    /// configured span, otherwise `nil` (stale or cleared).
    public func currentPosition(now: TimeInterval = ProcessInfo.processInfo.systemUptime) -> CGPoint? {
        lock.withLock {
            guard let last = points.last, now - last.t <= configuration.spanSeconds else { return nil }
            return last.cgPoint
        }
    }

    /// Drops every sample, click and dwell anchor. Memory-only state; nothing to persist.
    public func clear() {
        lock.withLock {
            points.removeAll(keepingCapacity: true)
            clicks.removeAll(keepingCapacity: true)
            dwells.removeAll(keepingCapacity: true)
            anchor = nil
        }
    }

    // MARK: - Recording

    /// Records a physical pointer move or drag at `point` (top-left display points) at
    /// monotonic time `t` (seconds). Applies the down-sample filter.
    public func recordPointer(at point: CGPoint, t: TimeInterval) {
        guard point.x.isFinite, point.y.isFinite, t.isFinite else { return }
        lock.withLock { recordLocked(point: point, t: t, button: nil) }
    }

    /// Records a physical button-down marker. Click markers are never down-sampled and always
    /// accompany their location with a stored point.
    public func recordClick(at point: CGPoint, t: TimeInterval, button: PointerTrailButton) {
        guard point.x.isFinite, point.y.isFinite, t.isFinite else { return }
        lock.withLock { recordLocked(point: point, t: t, button: button) }
    }

    /// Filters the buffer to `[now - spanSeconds, now]`.
    ///
    /// `spanSeconds` is clamped to `0...configuration.spanSeconds`; a non-positive span returns
    /// an empty snapshot. Points are returned oldest → newest.
    public func snapshot(
        spanSeconds: TimeInterval,
        now: TimeInterval = ProcessInfo.processInfo.systemUptime
    ) -> PointerTrailSnapshot {
        let requested = spanSeconds.isFinite ? spanSeconds : 0
        let clampedSpan = min(max(requested, 0), configuration.spanSeconds)
        guard clampedSpan > 0 else {
            return PointerTrailSnapshot(
                points: [], clicks: [], dwells: [], bbox: nil,
                spanSeconds: 0, generatedAt: now
            )
        }
        return lock.withLock {
            let cutoff = now - clampedSpan
            let windowPoints = points.filter { $0.t >= cutoff && $0.t <= now }
            let windowClicks = clicks.filter { $0.t >= cutoff && $0.t <= now }
            let windowDwells = dwells
                .filter { $0.start <= now && max($0.start, $0.end ?? now) >= cutoff }
                .map { PointerTrailDwell(x: $0.x, y: $0.y, start: $0.start, end: $0.end ?? now) }
            return PointerTrailSnapshot(
                points: windowPoints,
                clicks: windowClicks,
                dwells: windowDwells,
                bbox: Self.boundingBox(of: windowPoints),
                spanSeconds: clampedSpan,
                generatedAt: now
            )
        }
    }

    // MARK: - Internals (caller holds `lock`)

    private func recordLocked(point: CGPoint, t: TimeInterval, button: PointerTrailButton?) {
        if let last = points.last, t < last.t {
            // Non-monotonic timestamp: never reorder the trail.
            return
        }
        let px = Double(point.x)
        let py = Double(point.y)
        var shouldSample: Bool
        if let last = points.last {
            let moved = hypot(px - last.x, py - last.y)
            let elapsed = t - last.t
            shouldSample = moved >= Double(configuration.minMoveDistancePoints)
                || elapsed >= configuration.minSampleIntervalSeconds
        } else {
            shouldSample = true
        }
        // A click marker always carries its own point, even below the down-sample threshold.
        if button != nil { shouldSample = true }
        if shouldSample {
            appendPointLocked(x: px, y: py, t: t)
        }
        if let button {
            clicks.append(PointerTrailClick(x: px, y: py, t: t, button: button))
            if clicks.count > configuration.clickCap {
                clicks.removeFirst(clicks.count - configuration.clickCap)
            }
        }
        updateDwellLocked(x: px, y: py, t: t)
    }

    private func appendPointLocked(x: Double, y: Double, t: TimeInterval) {
        points.append(PointerTrailPoint(x: x, y: y, t: t))
        let cutoff = t - configuration.spanSeconds
        // Time eviction relative to the newest sample (event-driven: no timer, no polling).
        if let firstLive = points.firstIndex(where: { $0.t >= cutoff }) {
            if firstLive > 0 { points.removeFirst(firstLive) }
        } else {
            points.removeAll(keepingCapacity: true)
        }
        // Hard point cap: oldest evicted first.
        if points.count > configuration.pointCap {
            points.removeFirst(points.count - configuration.pointCap)
        }
        if let firstLive = clicks.firstIndex(where: { $0.t >= cutoff }) {
            if firstLive > 0 { clicks.removeFirst(firstLive) }
        } else {
            clicks.removeAll(keepingCapacity: true)
        }
        if let firstLive = dwells.firstIndex(where: { ($0.end ?? .infinity) >= cutoff }) {
            if firstLive > 0 { dwells.removeFirst(firstLive) }
        } else {
            dwells.removeAll(keepingCapacity: true)
        }
    }

    /// Turns stops into dwell anchors: an anchor opens when the pointer arrives somewhere new
    /// and closes when it leaves the anchor radius. No timer is needed — a real mouse at rest
    /// emits nothing, so a qualifying rest is detected two ways: an event that is still inside
    /// the radius after the threshold, or the first event that leaves the radius after it. Both
    /// paths close the dwell at the last timestamp observed inside the radius.
    private func updateDwellLocked(x: Double, y: Double, t: TimeInterval) {
        guard var current = anchor else {
            anchor = Anchor(x: x, y: y, start: t, lastInside: t, dwellId: nil)
            return
        }
        let distance = hypot(x - current.x, y - current.y)
        if distance <= Double(configuration.dwellRadiusPoints) {
            current.lastInside = t
            if let id = current.dwellId {
                if let index = dwells.firstIndex(where: { $0.id == id }) {
                    dwells[index].end = t
                }
            } else if t - current.start >= configuration.dwellThresholdSeconds {
                current.dwellId = appendDwellLocked(
                    x: current.x, y: current.y, start: current.start, end: t
                )
            }
            anchor = current
            return
        }
        // Departure: the rest qualified even though no later event ever landed inside the radius.
        if current.dwellId == nil, t - current.start >= configuration.dwellThresholdSeconds {
            appendDwellLocked(
                x: current.x, y: current.y, start: current.start, end: current.lastInside
            )
        }
        anchor = Anchor(x: x, y: y, start: t, lastInside: t, dwellId: nil)
    }

    @discardableResult
    private func appendDwellLocked(x: Double, y: Double, start: TimeInterval, end: TimeInterval) -> UInt64 {
        nextDwellId &+= 1
        dwells.append(StoredDwell(id: nextDwellId, x: x, y: y, start: start, end: end))
        if dwells.count > configuration.dwellCap {
            dwells.removeFirst(dwells.count - configuration.dwellCap)
        }
        return nextDwellId
    }

    private static func boundingBox(of points: [PointerTrailPoint]) -> CGRect? {
        guard let first = points.first else { return nil }
        var minX = first.x
        var maxX = first.x
        var minY = first.y
        var maxY = first.y
        for point in points.dropFirst() {
            minX = min(minX, point.x)
            maxX = max(maxX, point.x)
            minY = min(minY, point.y)
            maxY = max(maxY, point.y)
        }
        return CGRect(x: minX, y: minY, width: maxX - minX, height: maxY - minY)
    }
}
