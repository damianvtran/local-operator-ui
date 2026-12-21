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
    @MainActor private var mirrorController: UserCursorMirrorController?

    public init() {}

    deinit {
        shutdown()
    }

    public func currentCursorLocation() -> CGPoint? {
        CGEvent(source: nil)?.location
    }

    public func activeDisplayBounds() -> [CGRect] {
        AccessibilityEngine.activeDisplayBounds()
    }

    public func hideHardwareCursorAndShowMirror(at point: CGPoint) {
        _ = Self.backgroundCursorControlEnabled
        let gen: UInt64 = lock.withLock {
            mirrorGeneration &+= 1
            nativeHideBalance += 1
            return mirrorGeneration
        }
        CGDisplayHideCursor(CGMainDisplayID())
        runOnMain { [weak self] in
            guard let self, self.isCurrentGeneration(gen) else { return }
            self.ensureMirrorOnMain().show(at: point)
        }
    }

    public func updateUserCursorMirror(to point: CGPoint) {
        let gen: UInt64? = lock.withLock {
            guard nativeHideBalance > 0 else { return nil }
            return mirrorGeneration
        }
        guard let gen else { return }
        runOnMain { [weak self] in
            guard let self, self.isCurrentGeneration(gen) else { return }
            self.mirrorController?.move(to: point)
        }
    }

    public func restoreHardwareCursor(to point: CGPoint?, showHardwareCursor: Bool) {
        if let point, point.x.isFinite, point.y.isFinite {
            CGWarpMouseCursorPosition(point)
            CGAssociateMouseAndMouseCursorPosition(boolean_t(1))
        }
        let shouldShow: Bool = lock.withLock {
            mirrorGeneration &+= 1
            if showHardwareCursor && nativeHideBalance > 0 {
                nativeHideBalance -= 1
                return true
            }
            return false
        }
        if shouldShow {
            CGDisplayShowCursor(CGMainDisplayID())
        }
        runOnMain { [weak self] in
            self?.mirrorController?.hide()
        }
    }

    public func shutdown() {
        let remainingHides: Int = lock.withLock {
            mirrorGeneration &+= 1
            let n = nativeHideBalance
            nativeHideBalance = 0
            return n
        }
        if remainingHides > 0 {
            CGAssociateMouseAndMouseCursorPosition(boolean_t(1))
            for _ in 0..<remainingHides {
                CGDisplayShowCursor(CGMainDisplayID())
            }
        }
        runOnMain { [weak self] in
            self?.mirrorController?.close()
            self?.mirrorController = nil
        }
    }

    private func isCurrentGeneration(_ expected: UInt64) -> Bool {
        lock.withLock { mirrorGeneration == expected }
    }

    @MainActor
    private func ensureMirrorOnMain() -> UserCursorMirrorController {
        if let existing = mirrorController {
            return existing
        }
        let created = UserCursorMirrorController()
        mirrorController = created
        return created
    }

    private func runOnMain(_ work: @escaping @MainActor @Sendable () -> Void) {
        if Thread.isMainThread {
            MainActor.assumeIsolated { work() }
        } else {
            DispatchQueue.main.async {
                MainActor.assumeIsolated { work() }
            }
        }
    }
}

/// Coordinates parked-user-cursor protection around synthetic pointer bursts in `InputEngine`.
///
/// Wraps every pointer-synthesizing operation (`hover`, `click`, `scroll`, `drag`, `mouse_down`,
/// `mouse_up`, `pressMenu`) so the operator's physical mouse cursor is NEVER hijacked or snapped
/// to the agent's target coordinates and continues tracking the operator's physical hand live.
public final class SharedPointerCoordinator: @unchecked Sendable {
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
        releaseAll(forLease: nil)
        driver.shutdown()
    }

    public var isInjectionActive: Bool {
        physicalMonitor.isSyntheticInjectionActive
    }

    public var activeDepth: Int {
        physicalMonitor.pointerState.activeDepth
    }

    public func beginInjection(forLease leaseId: String) -> UUID {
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

    public func endInjection(_ tokenId: UUID) {
        let res = physicalMonitor.endSyntheticPointerBurst(tokenId: tokenId)
        applyEndResult(res)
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
        let res = physicalMonitor.pointerState.storeHeldButtonToken(tokenId, forLease: leaseId, button: button)
        applyEndResult(res)
    }

    public func releaseHeldButtonToken(forLease leaseId: String, button: MouseButton) {
        let res = physicalMonitor.pointerState.releaseHeldButtonToken(forLease: leaseId, button: button)
        applyEndResult(res)
    }

    public func releaseAll(forLease leaseId: String? = nil) {
        let res = physicalMonitor.pointerState.releaseAllTokens(forLease: leaseId)
        applyEndResult(res)
    }

    private func applyEndResult(_ res: SharedPointerState.EndResult) {
        guard res.wasReleased else { return }
        if res.restorePosition != nil || res.shouldShowHardwareCursor {
            driver.restoreHardwareCursor(to: res.restorePosition, showHardwareCursor: res.shouldShowHardwareCursor)
        }
    }
}
