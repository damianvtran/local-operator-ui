import CoreGraphics
import Darwin
import Foundation

/// Deterministic, thread-safe state machine coordinating Skydive-style non-hijacking shared
/// pointer control across synthetic pointer bursts and independent physical mouse motion.
///
/// Hard invariants:
/// - **Independent physical mouse tracking:** passive physical `.mouseMoved` updates
///   `userPointerLocation` continuously (using absolute location while idle and accumulating
///   real physical `(deltaX, deltaY)` while a synthetic pointer burst is in flight).
/// - **Strictly balanced cursor hide/show:** `shouldHideHardwareCursor` fires ONLY on the
///   `0 -> 1` active-token transition (and only when a finite saved user position exists);
///   `shouldShowHardwareCursor` fires ONLY on the `1 -> 0` transition (and only if hidden).
///   Double-release, re-entrant bursts (`mouse_down` -> `hover` -> `mouse_up`), errors,
///   cancellations, and lease revocations can NEVER leave the OS hardware cursor hidden.
public final class SharedPointerState: @unchecked Sendable {
    public struct BeginResult: Equatable, Sendable {
        public let tokenId: UUID
        public let savedUserPosition: CGPoint?
        public let shouldHideHardwareCursor: Bool
        public let activeDepth: Int

        public init(
            tokenId: UUID,
            savedUserPosition: CGPoint?,
            shouldHideHardwareCursor: Bool,
            activeDepth: Int
        ) {
            self.tokenId = tokenId
            self.savedUserPosition = savedUserPosition
            self.shouldHideHardwareCursor = shouldHideHardwareCursor
            self.activeDepth = activeDepth
        }
    }

    public struct EndResult: Equatable, Sendable {
        public let wasReleased: Bool
        public let restorePosition: CGPoint?
        public let shouldShowHardwareCursor: Bool
        public let activeDepth: Int

        public init(
            wasReleased: Bool,
            restorePosition: CGPoint?,
            shouldShowHardwareCursor: Bool,
            activeDepth: Int
        ) {
            self.wasReleased = wasReleased
            self.restorePosition = restorePosition
            self.shouldShowHardwareCursor = shouldShowHardwareCursor
            self.activeDepth = activeDepth
        }
    }

    public struct PhysicalMoveResult: Equatable, Sendable {
        public let location: CGPoint
        /// True when a synthetic pointer burst is active and the user cursor mirror should
        /// move immediately to track the operator's physical hand without snap-back.
        public let mirrorShouldUpdate: Bool

        public init(location: CGPoint, mirrorShouldUpdate: Bool) {
            self.location = location
            self.mirrorShouldUpdate = mirrorShouldUpdate
        }
    }

    private struct HeldButtonKey: Hashable {
        let leaseId: String
        let button: MouseButton
    }

    /// Short post-restore grace window (50 ms) during which delayed main-runloop `.mouseMoved`
    /// events queued by WindowServer before `CGWarpMouseCursorPosition` completed stay in
    /// delta-only accumulation mode instead of overwriting `userPointerLocation` with agent coords.
    public static let defaultPostRestoreGraceSeconds: TimeInterval = 0.05

    /// Monotonic nanosecond clock matching `CGEvent.timestamp` (`CLOCK_UPTIME_RAW`).
    public static func currentEventTimestampNs() -> UInt64 {
        clock_gettime_nsec_np(CLOCK_UPTIME_RAW)
    }

    private let lock = NSLock()
    private var trackedUserLocation: CGPoint?
    private var activeTokens: [UUID: String] = [:]
    private var heldButtonTokens: [HeldButtonKey: UUID] = [:]
    private var hardwareCursorHidden: Bool = false
    private var pendingClearOnIdle: Bool = false
    private var lastRestoreCompletedUptime: TimeInterval = -1
    private var lastRestoreEventTimestampNs: UInt64 = 0

    public init() {}

    public var userPointerLocation: CGPoint? {
        lock.withLock { trackedUserLocation }
    }

    public var isSyntheticInjectionActive: Bool {
        lock.withLock { !activeTokens.isEmpty }
    }

    public var activeDepth: Int {
        lock.withLock { activeTokens.count }
    }

    public var isHardwareCursorHidden: Bool {
        lock.withLock { hardwareCursorHidden }
    }

    /// Clamps `point` to the nearest valid display in `displayBounds` (preserving exact coordinates
    /// when already inside any active display and supporting arbitrary negative/multi-display layouts).
    public static func clamp(_ point: CGPoint, to displayBounds: [CGRect]) -> CGPoint {
        guard point.x.isFinite, point.y.isFinite else { return .zero }
        let validDisplays = displayBounds.filter { CursorCaretGeometry.isValidElementRect($0) }
        guard !validDisplays.isEmpty else { return point }

        for rect in validDisplays {
            if point.x >= rect.minX && point.x <= rect.maxX
                && point.y >= rect.minY && point.y <= rect.maxY
            {
                return point
            }
        }

        var bestPoint = point
        var bestDistSq = CGFloat.greatestFiniteMagnitude
        for rect in validDisplays {
            let maxX = max(rect.minX, rect.maxX - 1.0)
            let maxY = max(rect.minY, rect.maxY - 1.0)
            let cx = min(max(point.x, rect.minX), maxX)
            let cy = min(max(point.y, rect.minY), maxY)
            let dx = point.x - cx
            let dy = point.y - cy
            let distSq = dx * dx + dy * dy
            if distSq < bestDistSq {
                bestDistSq = distSq
                bestPoint = CGPoint(x: cx, y: cy)
            }
        }
        return bestPoint
    }

    /// Seeds the tracked user pointer position when arming an input lease (only while idle).
    public func seedUserPointerLocation(_ location: CGPoint?, displayBounds: [CGRect] = []) {
        lock.withLock {
            pendingClearOnIdle = false
            guard activeTokens.isEmpty else { return }
            if let location, location.x.isFinite, location.y.isFinite {
                trackedUserLocation = Self.clamp(location, to: displayBounds)
            }
        }
    }

    /// Clears the tracked user pointer position once no synthetic pointer burst is active,
    /// ensuring the next lease starts from a fresh live OS cursor snapshot.
    public func clearUserPointerLocationWhenIdle() {
        lock.withLock {
            if activeTokens.isEmpty {
                trackedUserLocation = nil
                pendingClearOnIdle = false
            } else {
                pendingClearOnIdle = true
            }
        }
    }

    /// Records completion of the hardware cursor restore warp so any already-queued
    /// WindowServer `.mouseMoved` events from before the warp (or within the short settle
    /// grace window) accumulate by HID delta only and never snap `userPointerLocation` to
    /// the agent's coordinates.
    public func markRestoreCompleted(
        nowUptime: TimeInterval = ProcessInfo.processInfo.systemUptime,
        nowEventTimestampNs: UInt64 = SharedPointerState.currentEventTimestampNs()
    ) {
        lock.withLock {
            lastRestoreCompletedUptime = nowUptime
            lastRestoreEventTimestampNs = nowEventTimestampNs
        }
    }

    /// Records a physical (non-synthetic) `.mouseMoved` event.
    ///
    /// - When idle and past the post-restore settle window, records `event.location` clamped to `displayBounds`.
    /// - While a synthetic pointer burst IS active — OR for an in-flight event timestamped before
    ///   restore completed / arriving within `postRestoreGraceSeconds` — accumulates raw HID
    ///   `(deltaX, deltaY)` onto `userPointerLocation` (ignoring the agent-warped `event.location`).
    ///   Sets `mirrorShouldUpdate = true` only while a synthetic burst is actively hiding the cursor.
    public func recordPhysicalMouseMoved(
        location: CGPoint,
        deltaX: Double,
        deltaY: Double,
        displayBounds: [CGRect] = [],
        eventTimestampNs: UInt64? = nil,
        nowUptime: TimeInterval = ProcessInfo.processInfo.systemUptime,
        postRestoreGraceSeconds: TimeInterval = SharedPointerState.defaultPostRestoreGraceSeconds
    ) -> PhysicalMoveResult? {
        lock.withLock {
            let isInjecting = !activeTokens.isEmpty
            let isPreRestoreEvent: Bool = {
                guard let ts = eventTimestampNs, ts > 0, lastRestoreEventTimestampNs > 0 else {
                    return false
                }
                return ts <= lastRestoreEventTimestampNs
            }()
            let inPostRestoreGrace = (lastRestoreCompletedUptime >= 0)
                && ((nowUptime - lastRestoreCompletedUptime) < postRestoreGraceSeconds)
            let useDeltaOnly = isInjecting || isPreRestoreEvent || inPostRestoreGrace

            if !useDeltaOnly {
                guard location.x.isFinite, location.y.isFinite else { return nil }
                let clamped = Self.clamp(location, to: displayBounds)
                trackedUserLocation = clamped
                return PhysicalMoveResult(location: clamped, mirrorShouldUpdate: false)
            }

            let dx = deltaX.isFinite ? CGFloat(deltaX) : 0
            let dy = deltaY.isFinite ? CGFloat(deltaY) : 0
            let rawNext: CGPoint
            if let existing = trackedUserLocation, existing.x.isFinite, existing.y.isFinite {
                rawNext = CGPoint(x: existing.x + dx, y: existing.y + dy)
            } else if location.x.isFinite, location.y.isFinite {
                rawNext = location
            } else {
                return nil
            }
            let clamped = Self.clamp(rawNext, to: displayBounds)
            trackedUserLocation = clamped
            return PhysicalMoveResult(location: clamped, mirrorShouldUpdate: isInjecting)
        }
    }

    /// Acquires a re-entrant synthetic pointer injection token for `leaseId`.
    public func beginInjection(
        leaseId: String,
        currentCursorLocation: () -> CGPoint?,
        displayBounds: [CGRect] = []
    ) -> BeginResult {
        let tokenId = UUID()
        return lock.withLock {
            let wasIdle = activeTokens.isEmpty
            if wasIdle {
                if let existing = trackedUserLocation, existing.x.isFinite, existing.y.isFinite {
                    trackedUserLocation = Self.clamp(existing, to: displayBounds)
                } else if let live = currentCursorLocation(), live.x.isFinite, live.y.isFinite {
                    trackedUserLocation = Self.clamp(live, to: displayBounds)
                }
            }
            activeTokens[tokenId] = leaseId
            let saved = trackedUserLocation
            let shouldHide = wasIdle && (saved != nil)
            if shouldHide {
                hardwareCursorHidden = true
            }
            return BeginResult(
                tokenId: tokenId,
                savedUserPosition: saved,
                shouldHideHardwareCursor: shouldHide,
                activeDepth: activeTokens.count
            )
        }
    }

    /// Releases a previously acquired synthetic pointer injection token (idempotent on duplicate calls).
    public func endInjection(tokenId: UUID) -> EndResult {
        lock.withLock {
            endInjectionLocked(tokenId: tokenId)
        }
    }

    /// Associates an active injection token with a held mouse button (`performMouseDown`) so the
    /// injection stays parked until `performMouseUp` or lease teardown. Ignores already-ended or
    /// revoked tokens so a concurrent interrupt can never insert a dead UUID, and releases any
    /// superseded held token for the same `(leaseId, button)` cleanly.
    @discardableResult
    public func storeHeldButtonToken(
        _ tokenId: UUID,
        forLease leaseId: String,
        button: MouseButton
    ) -> EndResult {
        lock.withLock {
            guard activeTokens[tokenId] == leaseId else {
                return EndResult(
                    wasReleased: false,
                    restorePosition: nil,
                    shouldShowHardwareCursor: false,
                    activeDepth: activeTokens.count
                )
            }
            let key = HeldButtonKey(leaseId: leaseId, button: button)
            let previous = heldButtonTokens.updateValue(tokenId, forKey: key)
            if let previous, previous != tokenId {
                return endInjectionLocked(tokenId: previous)
            }
            return EndResult(
                wasReleased: false,
                restorePosition: nil,
                shouldShowHardwareCursor: false,
                activeDepth: activeTokens.count
            )
        }
    }

    /// Releases the held injection token previously stored for `(leaseId, button)`, if any.
    @discardableResult
    public func releaseHeldButtonToken(forLease leaseId: String, button: MouseButton) -> EndResult {
        lock.withLock {
            let key = HeldButtonKey(leaseId: leaseId, button: button)
            guard let tokenId = heldButtonTokens.removeValue(forKey: key) else {
                return EndResult(
                    wasReleased: false,
                    restorePosition: nil,
                    shouldShowHardwareCursor: false,
                    activeDepth: activeTokens.count
                )
            }
            return endInjectionLocked(tokenId: tokenId)
        }
    }

    /// Releases all active and held injection tokens belonging to `leaseId` (or all leases when `nil`).
    @discardableResult
    public func releaseAllTokens(forLease leaseId: String? = nil) -> EndResult {
        lock.withLock {
            let matchingTokenIDs: [UUID]
            if let leaseId {
                matchingTokenIDs = activeTokens.compactMap { $0.value == leaseId ? $0.key : nil }
                heldButtonTokens = heldButtonTokens.filter { $0.key.leaseId != leaseId }
            } else {
                matchingTokenIDs = Array(activeTokens.keys)
                heldButtonTokens.removeAll()
            }
            guard !matchingTokenIDs.isEmpty else {
                return EndResult(
                    wasReleased: false,
                    restorePosition: nil,
                    shouldShowHardwareCursor: false,
                    activeDepth: activeTokens.count
                )
            }
            for id in matchingTokenIDs {
                activeTokens.removeValue(forKey: id)
            }
            return finalizeIfIdleLocked()
        }
    }

    private func endInjectionLocked(tokenId: UUID) -> EndResult {
        guard activeTokens.removeValue(forKey: tokenId) != nil else {
            return EndResult(
                wasReleased: false,
                restorePosition: nil,
                shouldShowHardwareCursor: false,
                activeDepth: activeTokens.count
            )
        }
        heldButtonTokens = heldButtonTokens.filter { $0.value != tokenId }
        return finalizeIfIdleLocked()
    }

    private func finalizeIfIdleLocked() -> EndResult {
        guard activeTokens.isEmpty else {
            return EndResult(
                wasReleased: true,
                restorePosition: nil,
                shouldShowHardwareCursor: false,
                activeDepth: activeTokens.count
            )
        }
        let shouldShow = hardwareCursorHidden
        hardwareCursorHidden = false
        let restore = trackedUserLocation
        lastRestoreCompletedUptime = ProcessInfo.processInfo.systemUptime
        lastRestoreEventTimestampNs = Self.currentEventTimestampNs()
        if pendingClearOnIdle {
            trackedUserLocation = nil
            pendingClearOnIdle = false
        }
        return EndResult(
            wasReleased: true,
            restorePosition: restore,
            shouldShowHardwareCursor: shouldShow,
            activeDepth: 0
        )
    }
}
