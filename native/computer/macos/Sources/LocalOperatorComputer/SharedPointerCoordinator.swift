import AppKit
import CoreGraphics
import Darwin
import Foundation
import ComputerCore

/// Platform driver abstraction for `SharedPointerCoordinator`.
///
/// Production non-headless runs use `SystemSharedPointerDriver`; headless mode and unit tests
/// use `NoOpSharedPointerDriver` or a mock driver so tests NEVER touch the real OS cursor.
public protocol SharedPointerDriver: Sendable {
    func currentCursorLocation() -> CGPoint?
    func activeDisplayBounds() -> [CGRect]
    func hideHardwareCursorAndShowMirror(at point: CGPoint)
    func updateUserCursorMirror(to point: CGPoint)
    func restoreHardwareCursor(to point: CGPoint?, showHardwareCursor: Bool)
    func shutdown()
}

/// Safe no-op driver for headless mode and tests (zero CoreGraphics/AppKit cursor mutation).
public final class NoOpSharedPointerDriver: SharedPointerDriver {
    public init() {}
    public func currentCursorLocation() -> CGPoint? { nil }
    public func activeDisplayBounds() -> [CGRect] { [] }
    public func hideHardwareCursorAndShowMirror(at point: CGPoint) {}
    public func updateUserCursorMirror(to point: CGPoint) {}
    public func restoreHardwareCursor(to point: CGPoint?, showHardwareCursor: Bool) {}
    public func shutdown() {}
}

/// `@unchecked Sendable` wrapper holding a `@MainActor` mirror controller so `shutdown()` /
/// `deinit` can atomically extract and strongly hand the controller off to the main queue without
/// capturing `[weak self]` or dropping `NSPanel`/`NSView` references on a background thread.
private final class MirrorControllerBox: @unchecked Sendable {
    let controller: any UserCursorMirrorManaging

    @MainActor
    init(_ controller: any UserCursorMirrorManaging) {
        self.controller = controller
    }

    @MainActor
    func closeOnMain() {
        controller.close()
    }
}

/// Production macOS shared-control cursor driver.
///
/// Uses CoreGraphics background cursor permission (`SetsCursorInBackground` via safe optional
/// `dlsym`), strictly reference-counted `CGDisplayHideCursor`/`CGDisplayShowCursor`, a
/// click-through `UserCursorMirrorPanel` tracking live physical user deltas during bursts, and
/// immediate `CGWarpMouseCursorPosition` + `CGAssociateMouseAndMouseCursorPosition(boolean_t(1))` restore.
public final class SystemSharedPointerDriver: SharedPointerDriver, @unchecked Sendable {
    private typealias CGSMainConnectionIDFn = @convention(c) () -> Int32
    private typealias CGSSetConnectionPropertyFn = @convention(c) (Int32, Int32, CFString, CFTypeRef) -> CGError

    /// Enables `SetsCursorInBackground = true` once per process so background/accessory apps can
    /// legally balance `CGDisplayHideCursor`/`CGDisplayShowCursor` without stealing activation.
    /// Gracefully returns `false` if private SkyLight symbols are absent.
    private static let backgroundCursorControlEnabled: Bool = {
        guard let mainConnSym = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "CGSMainConnectionID"),
              let setPropSym = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "CGSSetConnectionProperty")
        else {
            return false
        }
        let mainConn = unsafeBitCast(mainConnSym, to: CGSMainConnectionIDFn.self)
        let setProp = unsafeBitCast(setPropSym, to: CGSSetConnectionPropertyFn.self)
        let cid = mainConn()
        guard cid != 0 else { return false }
        return setProp(cid, cid, "SetsCursorInBackground" as CFString, kCFBooleanTrue) == .success
    }()

    private let lock = NSLock()
    private var nativeHideBalance: Int = 0
    private var mirrorGeneration: UInt64 = 0
    private var latestMirrorPoint: CGPoint?
    private var isShutdown: Bool = false
    private var mirrorBox: MirrorControllerBox?

    private let enableBackgroundCursorFn: @Sendable () -> Void
    private let hideCursorFn: @Sendable () -> Void
    private let showCursorFn: @Sendable () -> Void
    private let warpCursorFn: @Sendable (CGPoint) -> Void
    private let associateCursorFn: @Sendable () -> Void
    private let currentPointerFn: @Sendable () -> CGPoint?
    private let displayBoundsFn: @Sendable () -> [CGRect]
    private let mirrorFactory: @MainActor @Sendable () -> any UserCursorMirrorManaging
    private let mainDispatcher: @Sendable (@escaping @MainActor @Sendable () -> Void) -> Void

    public init() {
        self.enableBackgroundCursorFn = { _ = Self.backgroundCursorControlEnabled }
        self.hideCursorFn = { CGDisplayHideCursor(CGMainDisplayID()) }
        self.showCursorFn = { CGDisplayShowCursor(CGMainDisplayID()) }
        self.warpCursorFn = { CGWarpMouseCursorPosition($0) }
        self.associateCursorFn = { CGAssociateMouseAndMouseCursorPosition(boolean_t(1)) }
        self.currentPointerFn = { CGEvent(source: nil)?.location }
        self.displayBoundsFn = { AccessibilityEngine.activeDisplayBounds() }
        self.mirrorFactory = { UserCursorMirrorController() }
        self.mainDispatcher = { work in
            if Thread.isMainThread {
                MainActor.assumeIsolated { work() }
            } else {
                DispatchQueue.main.async {
                    MainActor.assumeIsolated { work() }
                }
            }
        }
    }

    package init(
        enableBackgroundCursorFn: @escaping @Sendable () -> Void = {},
        hideCursorFn: @escaping @Sendable () -> Void,
        showCursorFn: @escaping @Sendable () -> Void,
        warpCursorFn: @escaping @Sendable (CGPoint) -> Void,
        associateCursorFn: @escaping @Sendable () -> Void = {},
        currentPointerFn: @escaping @Sendable () -> CGPoint?,
        displayBoundsFn: @escaping @Sendable () -> [CGRect] = { [] },
        mirrorFactory: @escaping @MainActor @Sendable () -> any UserCursorMirrorManaging,
        mainDispatcher: @escaping @Sendable (@escaping @MainActor @Sendable () -> Void) -> Void = { work in
            if Thread.isMainThread {
                MainActor.assumeIsolated { work() }
            } else {
                DispatchQueue.main.async {
                    MainActor.assumeIsolated { work() }
                }
            }
        }
    ) {
        self.enableBackgroundCursorFn = enableBackgroundCursorFn
        self.hideCursorFn = hideCursorFn
        self.showCursorFn = showCursorFn
        self.warpCursorFn = warpCursorFn
        self.associateCursorFn = associateCursorFn
        self.currentPointerFn = currentPointerFn
        self.displayBoundsFn = displayBoundsFn
        self.mirrorFactory = mirrorFactory
        self.mainDispatcher = mainDispatcher
    }

    deinit {
        shutdown()
    }

    public func currentCursorLocation() -> CGPoint? {
        currentPointerFn()
    }

    public func activeDisplayBounds() -> [CGRect] {
        displayBoundsFn()
    }

    public func hideHardwareCursorAndShowMirror(at point: CGPoint) {
        enableBackgroundCursorFn()
        let gen: UInt64? = lock.withLock {
            guard !isShutdown else { return nil }
            mirrorGeneration &+= 1
            nativeHideBalance += 1
            latestMirrorPoint = point
            return mirrorGeneration
        }
        guard let gen else { return }
        hideCursorFn()
        mainDispatcher { [weak self] in
            // Read the freshest live mirror point under lock (D2) so physical hand motion
            // arriving before main executes `show()` never renders a stale initial frame.
            guard let self, let livePoint = self.currentMirrorPoint(forGeneration: gen) else { return }
            self.ensureMirrorOnMain()?.show(at: livePoint)
        }
    }

    public func updateUserCursorMirror(to point: CGPoint) {
        let gen: UInt64? = lock.withLock {
            guard !isShutdown, nativeHideBalance > 0 else { return nil }
            latestMirrorPoint = point
            return mirrorGeneration
        }
        guard let gen else { return }
        mainDispatcher { [weak self] in
            guard let self, let livePoint = self.currentMirrorPoint(forGeneration: gen) else { return }
            self.mirrorControllerOnMain()?.move(to: livePoint)
        }
    }

    public func restoreHardwareCursor(to point: CGPoint?, showHardwareCursor: Bool) {
        if let point, point.x.isFinite, point.y.isFinite {
            warpCursorFn(point)
            associateCursorFn()
        }
        let (gen, shouldShow): (UInt64, Bool) = lock.withLock {
            mirrorGeneration &+= 1
            latestMirrorPoint = nil
            let show = showHardwareCursor && nativeHideBalance > 0
            if show {
                nativeHideBalance -= 1
            }
            return (mirrorGeneration, show)
        }
        if shouldShow {
            showCursorFn()
        }
        // Guard `hide()` by `isCurrentGeneration(gen)` (D1) so a delayed hide from a prior burst
        // can never blink or hide a newer burst's mirror panel.
        mainDispatcher { [weak self] in
            guard let self, self.isCurrentGeneration(gen) else { return }
            self.mirrorControllerOnMain()?.hide()
        }
    }

    public func shutdown() {
        let (remainingHides, extractedBox): (Int, MirrorControllerBox?) = lock.withLock {
            isShutdown = true
            mirrorGeneration &+= 1
            latestMirrorPoint = nil
            let n = nativeHideBalance
            nativeHideBalance = 0
            let box = mirrorBox
            mirrorBox = nil
            return (n, box)
        }
        if remainingHides > 0 {
            associateCursorFn()
            for _ in 0..<remainingHides {
                showCursorFn()
            }
        }
        if let extractedBox {
            // Capture `extractedBox` STRONGLY (never `[weak self]`) so `close()` and final
            // `NSPanel`/`NSView` deallocation ALWAYS execute on the main thread, even when
            // invoked from an off-main `deinit` (B2 + D3).
            mainDispatcher {
                extractedBox.closeOnMain()
            }
        }
    }

    private func isCurrentGeneration(_ expected: UInt64) -> Bool {
        lock.withLock { !isShutdown && mirrorGeneration == expected }
    }

    private func currentMirrorPoint(forGeneration expected: UInt64) -> CGPoint? {
        lock.withLock {
            guard !isShutdown, mirrorGeneration == expected else { return nil }
            return latestMirrorPoint
        }
    }

    @MainActor
    private func mirrorControllerOnMain() -> (any UserCursorMirrorManaging)? {
        lock.withLock { mirrorBox?.controller }
    }

    @MainActor
    private func ensureMirrorOnMain() -> (any UserCursorMirrorManaging)? {
        if let existing = lock.withLock({ mirrorBox?.controller }) {
            return existing
        }
        let stillOpen = lock.withLock { !isShutdown }
        guard stillOpen else { return nil }
        let created = mirrorFactory()
        let box = MirrorControllerBox(created)
        let stored: Bool = lock.withLock {
            guard !isShutdown else { return false }
            if mirrorBox == nil {
                mirrorBox = box
            }
            return true
        }
        if !stored {
            created.close()
            return nil
        }
        return lock.withLock { mirrorBox?.controller }
    }
}

/// Coordinates parked-user-cursor protection around synthetic pointer bursts in `InputEngine`.
///
/// Wraps every pointer-synthesizing operation (`hover`, `click`, `scroll`, `drag`, `mouse_down`,
/// `mouse_up`, `pressMenu`) so the operator's physical mouse cursor is NEVER hijacked or snapped
/// to the agent's target coordinates and continues tracking the operator's physical hand live.
///
/// Lock discipline (B1): every `SharedPointerState` transition and paired `SharedPointerDriver`
/// hide/restore call executes atomically under `coordinatorLock` (never held across `body()` or
/// `await`), preserving acyclic lock order:
/// `LeaseManager.lock -> SharedPointerCoordinator.coordinatorLock -> SharedPointerState.lock / driver.lock`.
public final class SharedPointerCoordinator: @unchecked Sendable {
    private let coordinatorLock = NSLock()
    private let physicalMonitor: PhysicalInputMonitor
    private let driver: any SharedPointerDriver

    public init(
        physicalMonitor: PhysicalInputMonitor,
        driver: any SharedPointerDriver = NoOpSharedPointerDriver()
    ) {
        self.physicalMonitor = physicalMonitor
        self.driver = driver
        physicalMonitor.setUserPointerUpdateHandler { [weak self] updatedPoint in
            self?.driver.updateUserCursorMirror(to: updatedPoint)
        }
    }

    deinit {
        shutdown()
    }

    public var isInjectionActive: Bool {
        physicalMonitor.isSyntheticInjectionActive
    }

    public var activeDepth: Int {
        physicalMonitor.pointerState.activeDepth
    }

    public func beginInjection(forLease leaseId: String) -> UUID {
        coordinatorLock.withLock {
            let res = physicalMonitor.beginSyntheticPointerBurst(
                leaseId: leaseId,
                currentCursorLocation: { driver.currentCursorLocation() },
                displayBounds: driver.activeDisplayBounds()
            )
            if res.shouldHideHardwareCursor, let saved = res.savedUserPosition {
                driver.hideHardwareCursorAndShowMirror(at: saved)
            }
            return res.tokenId
        }
    }

    public func endInjection(_ tokenId: UUID) {
        coordinatorLock.withLock {
            let res = physicalMonitor.endSyntheticPointerBurst(tokenId: tokenId)
            applyEndResultLocked(res)
        }
    }

    @discardableResult
    public func withInjection<T>(forLease leaseId: String, _ body: () throws -> T) rethrows -> T {
        let token = beginInjection(forLease: leaseId)
        defer { endInjection(token) }
        return try body()
    }

    @discardableResult
    public func withInjection<T>(forLease leaseId: String, _ body: () async throws -> T) async rethrows -> T {
        let token = beginInjection(forLease: leaseId)
        defer { endInjection(token) }
        return try await body()
    }

    public func storeHeldButtonToken(_ tokenId: UUID, forLease leaseId: String, button: MouseButton) {
        coordinatorLock.withLock {
            let res = physicalMonitor.pointerState.storeHeldButtonToken(tokenId, forLease: leaseId, button: button)
            applyEndResultLocked(res)
        }
    }

    public func releaseHeldButtonToken(forLease leaseId: String, button: MouseButton) {
        coordinatorLock.withLock {
            let res = physicalMonitor.pointerState.releaseHeldButtonToken(forLease: leaseId, button: button)
            applyEndResultLocked(res)
        }
    }

    public func releaseAll(forLease leaseId: String? = nil) {
        coordinatorLock.withLock {
            let res = physicalMonitor.pointerState.releaseAllTokens(forLease: leaseId)
            applyEndResultLocked(res)
        }
    }

    /// Releases all outstanding injection tokens, restores the hardware cursor, and closes
    /// any mirror panel cleanly on the main thread (invoked from `AppDelegate.shutdownCleanly()`).
    public func shutdown() {
        coordinatorLock.withLock {
            let res = physicalMonitor.pointerState.releaseAllTokens(forLease: nil)
            applyEndResultLocked(res)
            driver.shutdown()
        }
    }

    private func applyEndResultLocked(_ res: SharedPointerState.EndResult) {
        guard res.wasReleased else { return }
        if res.restorePosition != nil || res.shouldShowHardwareCursor {
            driver.restoreHardwareCursor(to: res.restorePosition, showHardwareCursor: res.shouldShowHardwareCursor)
            // Refresh the post-warp grace timestamp AFTER `CGWarpMouseCursorPosition` completes
            // so in-flight main-runloop `.mouseMoved` events from before the warp stay in
            // delta-only accumulation mode (M1).
            physicalMonitor.pointerState.markRestoreCompleted()
        }
    }
}
