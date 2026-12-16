import CoreGraphics
import Foundation

/// Pure, AppKit-free insertion-caret geometry resolver shared between `AccessibilityEngine`
/// and `ComputerCoreTests`.
///
/// Prefers exact insertion-caret bounds (`kAXBoundsForRangeParameterizedAttribute` for
/// `kAXSelectedTextRangeAttribute`) over the enclosing element rect so the typing I-beam
/// lands at the true text caret even inside large multi-line editors (e.g. 800×600).
public enum CursorCaretGeometry {
    /// Resolves the screen-space midpoint `(midX, midY)` for the typing I-beam cursor.
    ///
    /// - Uses `caretBounds` whenever it is valid, finite, non-null, non-negative width, and
    ///   strictly positive height (`width >= 0 && height > 0`, which accepts macOS's standard
    ///   0-width vertical insertion caret rects as well as non-zero selection rects).
    /// - Falls back to `elementBounds` midpoint ONLY when `caretBounds` is `nil` or empty/invalid.
    public static func resolveInsertionPoint(caretBounds: CGRect?, elementBounds: CGRect?) -> CGPoint? {
        if let caret = caretBounds, isValidCaretRect(caret) {
            return CGPoint(x: caret.midX, y: caret.midY)
        }
        if let element = elementBounds, isValidElementRect(element) {
            return CGPoint(x: element.midX, y: element.midY)
        }
        return nil
    }

    public static func isValidCaretRect(_ rect: CGRect) -> Bool {
        guard !rect.isNull, !rect.isInfinite else { return false }
        guard rect.origin.x.isFinite, rect.origin.y.isFinite,
              rect.size.width.isFinite, rect.size.height.isFinite
        else { return false }
        // Native macOS insertion carets commonly report width == 0 (vertical hairline) with height > 0.
        return rect.size.width >= 0 && rect.size.height > 0
    }

    public static func isValidElementRect(_ rect: CGRect) -> Bool {
        guard !rect.isNull, !rect.isInfinite else { return false }
        guard rect.origin.x.isFinite, rect.origin.y.isFinite,
              rect.size.width.isFinite, rect.size.height.isFinite
        else { return false }
        return rect.size.width > 0 && rect.size.height > 0
    }
}

/// Thread-safe generation-gated state coordinator for `AgentCursorOverlay`.
///
/// Why this lives in `ComputerCore`:
/// `hide()` / `hideImmediately()` can fire synchronously from `PhysicalInputMonitor` or
/// `LeaseManager` revocation while an earlier `present(...)` closure is still queued on
/// `DispatchQueue.main`. Incrementing `stateGeneration` synchronously under lock inside BOTH
/// `beginPresentation(...)` and `beginImmediateHide()` — and checking `expectedGen == stateGeneration`
/// when the dispatched block executes — guarantees a stale queued presentation NEVER resurrects
/// the cursor after human yield or lease release.
public final class CursorOverlayStateGate: @unchecked Sendable {
    public struct Snapshot: Equatable, Sendable {
        public let visible: Bool
        public let mode: CursorMode
        public let cgPoint: CGPoint?
        public let label: String?

        public init(visible: Bool, mode: CursorMode, cgPoint: CGPoint?, label: String?) {
            self.visible = visible
            self.mode = mode
            self.cgPoint = cgPoint
            self.label = label
        }
    }

    public struct PresentationTransition: Sendable {
        public let snapshot: Snapshot
        public let generation: UInt64
        public let wasVisible: Bool
        public let previousPoint: CGPoint?
        public let effectivePoint: CGPoint?
        public let rapidStreamUpdate: Bool
    }

    public typealias Dispatcher = @Sendable (@escaping @Sendable () -> Void) -> Void

    private let lock = NSLock()
    private var stateGeneration: UInt64 = 0
    private var currentMode: CursorMode = .hidden
    private var currentVisible: Bool = false
    private var currentCGPoint: CGPoint?
    private var currentLabel: String?
    private var lastUpdateUptime: TimeInterval = 0

    public init() {}

    public var generation: UInt64 {
        lock.withLock { stateGeneration }
    }

    public var snapshot: Snapshot {
        lock.withLock {
            Snapshot(
                visible: currentVisible,
                mode: currentMode,
                cgPoint: currentCGPoint,
                label: currentLabel
            )
        }
    }

    public var lastPoint: CGPoint? {
        lock.withLock { currentCGPoint }
    }

    public func isCurrentGeneration(_ expectedGen: UInt64) -> Bool {
        lock.withLock { stateGeneration == expectedGen }
    }

    /// Synchronously advances `stateGeneration` and records a presentation (or graceful hide) transition.
    ///
    /// If `leaseCheck` is provided and returns `false` under lock, the update is discarded without
    /// modifying visible state or advancing the generation past an already-executed hide.
    public func beginPresentation(
        mode: CursorMode,
        cgPoint: CGPoint?,
        label: String?,
        now: TimeInterval = ProcessInfo.processInfo.systemUptime,
        leaseCheck: (@Sendable () -> Bool)? = nil
    ) -> PresentationTransition? {
        lock.withLock {
            if mode != .hidden, let leaseCheck, !leaseCheck() {
                return nil
            }
            stateGeneration &+= 1
            let gen = stateGeneration
            let prevVis = currentVisible
            let prevPt = currentCGPoint
            let dt = now - lastUpdateUptime
            lastUpdateUptime = now

            if mode == .hidden {
                currentMode = .hidden
                currentVisible = false
                currentLabel = nil
                let snap = Snapshot(visible: false, mode: .hidden, cgPoint: prevPt, label: nil)
                return PresentationTransition(
                    snapshot: snap,
                    generation: gen,
                    wasVisible: prevVis,
                    previousPoint: prevPt,
                    effectivePoint: prevPt,
                    rapidStreamUpdate: false
                )
            }

            let resolved = cgPoint ?? prevPt
            currentMode = mode
            currentVisible = true
            currentCGPoint = resolved
            currentLabel = label
            let snap = Snapshot(visible: true, mode: mode, cgPoint: resolved, label: label)
            return PresentationTransition(
                snapshot: snap,
                generation: gen,
                wasVisible: prevVis,
                previousPoint: prevPt,
                effectivePoint: resolved,
                rapidStreamUpdate: dt < 0.035
            )
        }
    }

    /// Synchronously advances `stateGeneration` and clears visible state so any earlier queued
    /// presentation is discarded before touching AppKit.
    @discardableResult
    public func beginImmediateHide() -> UInt64 {
        lock.withLock {
            stateGeneration &+= 1
            currentMode = .hidden
            currentVisible = false
            currentLabel = nil
            return stateGeneration
        }
    }

    /// Expires the cursor state ONLY if `expectedGen` is still the latest generation.
    /// Returns the newly bumped hide generation if expiry took effect, or `nil` if superseded.
    public func expireIfCurrentGeneration(_ expectedGen: UInt64) -> UInt64? {
        lock.withLock {
            guard stateGeneration == expectedGen, currentMode != .hidden else {
                return nil
            }
            stateGeneration &+= 1
            currentMode = .hidden
            currentVisible = false
            currentLabel = nil
            return stateGeneration
        }
    }

    /// Returns the existing point ONLY when the cursor is currently visible (never pops up when hidden).
    public func visiblePointForThinking() -> CGPoint? {
        lock.withLock {
            guard currentVisible, currentMode != .hidden else { return nil }
            return currentCGPoint
        }
    }

    /// Dispatches `work` via `dispatcher` and executes it ONLY if `expectedGen` is STILL current
    /// (and `leaseCheck`, if supplied, still holds) at execution time.
    public func dispatchGated(
        expectedGen: UInt64,
        via dispatcher: Dispatcher,
        leaseCheck: (@Sendable () -> Bool)? = nil,
        work: @escaping @Sendable () -> Void
    ) {
        dispatcher { [weak self] in
            guard let self else { return }
            guard self.isCurrentGeneration(expectedGen) else { return }
            if let leaseCheck, !leaseCheck() { return }
            work()
        }
    }
}

/// Enforces lease-bound cursor emission so actions (including post-drag `.pointer` completion)
/// NEVER resurrect the agent cursor after the owning lease is interrupted, expired, or released.
public enum LeaseBoundCursorEmitter {
    /// Validates `lease` against `leaseManager` right before emitting a cursor update and supplies
    /// a side-effect-free `leaseGuard` closure for re-checking on the main presentation queue.
    @discardableResult
    public static func emitIfLeaseValid(
        leaseManager: LeaseManager,
        lease: LeaseInfo,
        requiredMode: LeaseMode = .input,
        emit: (_ leaseGuard: @escaping @Sendable () -> Bool) -> Void
    ) -> Bool {
        guard (try? leaseManager.validate(
            leaseId: lease.leaseId,
            sessionId: lease.sessionId,
            requiredMode: requiredMode
        )) != nil else {
            return false
        }
        let leaseId = lease.leaseId
        let sessionId = lease.sessionId
        emit {
            leaseManager.isLeaseCurrentlyValid(
                leaseId: leaseId,
                sessionId: sessionId,
                requiredMode: requiredMode
            )
        }
        return true
    }
}
