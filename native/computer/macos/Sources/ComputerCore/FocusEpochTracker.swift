import Foundation

/// Event-invalidated monotonic epoch tracking desktop focus, window, display, and
/// physical-input transitions.
///
/// WHY THIS EXISTS:
/// Without a focus epoch, `performType` (100 chars) and `performDrag` (60 steps)
/// repeatedly invoked `AXUIElementCopyAttributeValue` and `CGWindowListCopyWindowInfo`
/// on every single character/sample (60–120 synchronous Mach IPCs per action).
///
/// Safety invariants:
/// - Every `NSWorkspace.didActivateApplicationNotification`, `AXObserver` window/focus
///   invalidation, `PhysicalInputMonitor` interruption, and display reconfiguration
///   atomically bumps `epoch` BEFORE returning.
/// - `IsSecureEventInputEnabled()` and `leaseManager.validate(...)` are NEVER cached
///   here — they remain checked on every single `CGEventPost`.
/// - Cached validated snapshots expire automatically after `ttlSeconds` (default 25 ms)
///   AND immediately on any `epoch` change.
public final class FocusEpochTracker: @unchecked Sendable {
    public struct ValidatedSnapshot: Equatable, Sendable {
        public let leaseId: String
        public let target: Target
        public let epoch: UInt64
        public let validatedAt: Double
        public let windowBounds: Rect?

        public init(
            leaseId: String,
            target: Target,
            epoch: UInt64,
            validatedAt: Double,
            windowBounds: Rect?
        ) {
            self.leaseId = leaseId
            self.target = target
            self.epoch = epoch
            self.validatedAt = validatedAt
            self.windowBounds = windowBounds
        }
    }

    public static let defaultTTLSeconds: Double = 0.025

    private let lock = NSLock()
    private let clock: @Sendable () -> Double
    private let ttlSeconds: Double
    private var epoch: UInt64 = 1
    private var snapshot: ValidatedSnapshot?

    public init(
        ttlSeconds: Double = FocusEpochTracker.defaultTTLSeconds,
        clock: @escaping @Sendable () -> Double = { ProcessInfo.processInfo.systemUptime }
    ) {
        self.ttlSeconds = max(0.001, ttlSeconds)
        self.clock = clock
    }

    public var currentEpoch: UInt64 {
        lock.lock()
        defer { lock.unlock() }
        return epoch
    }

    /// Atomically bumps the epoch and clears any cached validated focus snapshot.
    /// Must be called on app activation, AX window/focus invalidation, physical input
    /// interruption, display reconfiguration, or lease release.
    @discardableResult
    public func invalidate() -> UInt64 {
        lock.lock()
        epoch &+= 1
        snapshot = nil
        let next = epoch
        lock.unlock()
        return next
    }

    /// Records a freshly verified destination snapshot bound to the current epoch.
    /// If the epoch already moved since `observedEpoch`, the write is ignored so a
    /// stale background validation can never overwrite a newer invalidation.
    public func recordValidated(
        leaseId: String,
        target: Target,
        observedEpoch: UInt64,
        windowBounds: Rect?
    ) {
        let now = clock()
        lock.lock()
        defer { lock.unlock() }
        guard observedEpoch == epoch else { return }
        snapshot = ValidatedSnapshot(
            leaseId: leaseId,
            target: target,
            epoch: observedEpoch,
            validatedAt: now,
            windowBounds: windowBounds
        )
    }

    /// Returns the cached snapshot ONLY when lease, target, epoch, and TTL all still match.
    /// If `point` is provided and `windowBounds` is known, also verifies the point still
    /// lies within the validated window bounds.
    public func validSnapshot(
        leaseId: String,
        target: Target,
        at point: (x: Double, y: Double)? = nil
    ) -> ValidatedSnapshot? {
        let now = clock()
        lock.lock()
        defer { lock.unlock() }
        guard let snap = snapshot,
              snap.epoch == epoch,
              snap.leaseId == leaseId,
              snap.target == target,
              (now - snap.validatedAt) <= ttlSeconds
        else {
            return nil
        }
        if let point {
            guard let bounds = snap.windowBounds else { return nil }
            let insideX = point.x >= bounds.x && point.x <= (bounds.x + bounds.width)
            let insideY = point.y >= bounds.y && point.y <= (bounds.y + bounds.height)
            guard insideX && insideY else { return nil }
        }
        return snap
    }
}
