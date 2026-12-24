import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ComputerCore

/// Snapshot-time `user_pointer` probe: the AX element under a physical screen point.
///
/// - **Bounded:** the system-wide `AXUIElementCopyElementAtPosition` hit-test runs with a short
///   `0.2 s` messaging timeout. `elementUnderPointer` never blocks its caller longer than
///   `budget` (default `0.3 s`) even if AX or the Main Thread stalls; a late result is dropped.
/// - **Main-thread safe:** uses `AccessibilityEngine.systemWideAXElement(at:timeout:)`, which
///   routes own-window overlaps (the pointer over our pill/overlay) synchronously onto
///   `@MainActor` so `NSView.accessibilityHitTest:` is never invoked off-main.
/// - **Cheap on repetition:** results (including `nil`) are cached for `250 ms` per 0.5 pt-rounded
///   point so frequent `/status` polls do not re-run AX IPC while the pointer rests.
enum UserPointerProbe {
    /// AX messaging timeout for the hit-test itself (seconds).
    static let defaultMessagingTimeout: Float = 0.2
    /// Caller-visible budget for `elementUnderPointer` (seconds).
    static let defaultBudget: TimeInterval = 0.3
    static let cacheTTLSeconds: TimeInterval = 0.25

    /// Reader of the element under a point: `(point, messagingTimeout) -> element`.
    typealias ElementReader = @Sendable (CGPoint, Float) -> UserPointerElement?

    private struct CacheEntry {
        let point: CGPoint
        let at: TimeInterval
        let element: UserPointerElement?
    }

    private static let cacheLock = NSLock()
    nonisolated(unsafe) private static var lastCacheEntry: CacheEntry?

    /// Synchronous system-wide hit-test: returns the AX element under `point` with
    /// `app_id` (bundle identifier, or `pid:<n>` when the process has none), `role` and `name`
    /// (title, falling back to description). `nil` when Accessibility is not trusted, the
    /// point is not finite, or AX fails/times out.
    static func readElement(
        at point: CGPoint,
        messagingTimeout: Float = UserPointerProbe.defaultMessagingTimeout
    ) -> UserPointerElement? {
        guard AXIsProcessTrusted(), point.x.isFinite, point.y.isFinite else { return nil }
        guard let element = AccessibilityEngine.systemWideAXElement(at: point, timeout: messagingTimeout) else {
            return nil
        }
        var pid: pid_t = 0
        guard AXUIElementGetPid(element, &pid) == .success, pid > 0 else { return nil }
        let bundleId = NSRunningApplication(processIdentifier: pid)
            .flatMap(AccessibilityEngine.effectiveBundleId(for:))
        return UserPointerElement(
            appId: bundleId ?? "pid:\(pid)",
            role: copyString(element, attribute: kAXRoleAttribute as CFString),
            name: elementName(element)
        )
    }

    /// Bounded, non-blocking hit-test. Returns the cached element when the same point was read
    /// within `cacheTTLSeconds`; otherwise runs `reader` off the cooperative pool and gives up
    /// after `budget`, returning `nil` while the late read finishes silently.
    static func elementUnderPointer(
        at point: CGPoint,
        budget: TimeInterval = UserPointerProbe.defaultBudget,
        messagingTimeout: Float = UserPointerProbe.defaultMessagingTimeout,
        now: TimeInterval = ProcessInfo.processInfo.systemUptime,
        reader: @escaping ElementReader = { UserPointerProbe.readElement(at: $0, messagingTimeout: $1) }
    ) async -> UserPointerElement? {
        guard point.x.isFinite, point.y.isFinite else { return nil }
        if let cached = cachedElement(for: point, now: now) {
            return cached.element
        }
        let boundedBudget = max(0.01, budget)
        let element: UserPointerElement? = await withCheckedContinuation { continuation in
            let gate = ResumeGate()
            DispatchQueue.global(qos: .userInitiated).async {
                gate.resume(continuation, with: reader(point, messagingTimeout))
            }
            DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + boundedBudget) {
                gate.resume(continuation, with: nil)
            }
        }
        storeCache(point: point, at: now, element: element)
        return element
    }

    /// Drops the hit-test cache (used by tests and on stop paths).
    static func resetCache() {
        cacheLock.withLock { lastCacheEntry = nil }
    }

    // MARK: - Cache

    private static func cacheKey(_ point: CGPoint) -> CGPoint {
        CGPoint(x: (Double(point.x) * 2).rounded() / 2, y: (Double(point.y) * 2).rounded() / 2)
    }

    private static func cachedElement(for point: CGPoint, now: TimeInterval) -> CacheEntry? {
        let key = cacheKey(point)
        return cacheLock.withLock {
            guard let entry = lastCacheEntry,
                  entry.point == key,
                  abs(now - entry.at) < cacheTTLSeconds
            else { return nil }
            return entry
        }
    }

    private static func storeCache(point: CGPoint, at now: TimeInterval, element: UserPointerElement?) {
        let entry = CacheEntry(point: cacheKey(point), at: now, element: element)
        cacheLock.withLock { lastCacheEntry = entry }
    }

    // MARK: - AX attribute reads

    private static func copyString(_ element: AXUIElement, attribute: CFString) -> String? {
        var ref: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute, &ref) == .success,
              let value = ref as? String,
              !value.isEmpty
        else { return nil }
        return value
    }

    private static func elementName(_ element: AXUIElement) -> String? {
        if let title = copyString(element, attribute: kAXTitleAttribute as CFString) {
            return title
        }
        return copyString(element, attribute: kAXDescriptionAttribute as CFString)
    }
}

/// Resumes a continuation at most once so the hit-test race (real read vs. budget timer)
/// can never double-resume.
private final class ResumeGate: @unchecked Sendable {
    private let lock = NSLock()
    private var resumed = false

    func resume(_ continuation: CheckedContinuation<UserPointerElement?, Never>, with value: UserPointerElement?) {
        let shouldResume: Bool = lock.withLock {
            guard !resumed else { return false }
            resumed = true
            return true
        }
        if shouldResume {
            continuation.resume(returning: value)
        }
    }
}
