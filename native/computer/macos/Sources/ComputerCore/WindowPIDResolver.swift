import Foundation

/// Pure, AppKit-free target PID resolver and app-enumeration filter shared between
/// `AccessibilityEngine` and `ComputerCoreTests`.
///
/// Multi-instance safety invariant:
/// When multiple processes share the same `bundleIdentifier` (for example, a live
/// `com.local-operator` instance alongside an isolated `--window-mode=inactive`
/// Electron instance), any target carrying an explicit `windowId` MUST resolve
/// strictly to the process that owns that window — never silently falling back to
/// `.first` PID or targeting a window owned by a different bundle.
public enum WindowPIDResolver {
    /// Companion bundle IDs always excluded from automation discovery in `listApps()`.
    public static let excludedBundleIDs: Set<String> = [
        ComputerProtocol.bundleID,
        "com.local-operator.computer.hotkey-helper",
    ]

    /// Lightweight representation of a running application for pure `listApps()` filtering.
    public struct ListedAppCandidate: Equatable, Sendable {
        public let pid: pid_t
        public let bundleId: String?
        public let isRegularActivationPolicy: Bool
        public let isTerminated: Bool

        public init(
            pid: pid_t,
            bundleId: String?,
            isRegularActivationPolicy: Bool,
            isTerminated: Bool = false
        ) {
            self.pid = pid
            self.bundleId = bundleId
            self.isRegularActivationPolicy = isRegularActivationPolicy
            self.isTerminated = isTerminated
        }
    }

    /// Determines whether a running application should be included in `listApps()`.
    ///
    /// - Excludes terminated processes, processes without a bundle ID, and the companion's
    ///   own bundle/hotkey-helper IDs.
    /// - Always includes `.regular` applications (even when they have zero on-screen windows).
    /// - Includes non-regular applications (such as `.accessory` Electron `--window-mode=inactive`
    ///   instances or utility panels) ONLY when they own at least one visible Layer 0..3 window,
    ///   so windowless background daemons stay out of discovery.
    public static func shouldListApp(
        bundleId: String?,
        isRegularActivationPolicy: Bool,
        hasVisibleWindows: Bool,
        isTerminated: Bool = false
    ) -> Bool {
        guard !isTerminated, let bundleId, !bundleId.isEmpty else { return false }
        guard !excludedBundleIDs.contains(bundleId) else { return false }
        return isRegularActivationPolicy || hasVisibleWindows
    }

    /// Filters running application candidates for `listApps()` against the set of PIDs
    /// owning at least one visible Layer 0..3 window.
    public static func filterListedApps(
        _ candidates: [ListedAppCandidate],
        visibleWindowPIDs: Set<pid_t>
    ) -> [ListedAppCandidate] {
        candidates.filter { candidate in
            shouldListApp(
                bundleId: candidate.bundleId,
                isRegularActivationPolicy: candidate.isRegularActivationPolicy,
                hasVisibleWindows: visibleWindowPIDs.contains(candidate.pid),
                isTerminated: candidate.isTerminated
            )
        }
    }

    /// Resolves the target process PID for `(bundleId, windowId)`.
    ///
    /// Rules:
    /// 1. Only live candidates with `pid > 0` and matching `bundleId` are eligible.
    /// 2. When `windowId` is non-empty, look up `ownerPID = windowOwners[windowId]`.
    ///    - Return `ownerPID` ONLY when `ownerPID` belongs to a matching `bundleId` candidate.
    ///    - Fail closed (`nil`) if `windowId` is owned by a different bundle (anti-spoofing),
    ///      owned by an unlisted/exited PID, or not present in `windowOwners` — never silently
    ///      fall back to another PID when an explicit `windowId` was specified.
    /// 3. When `windowId` is `nil` or empty, prefer the active/frontmost matching candidate
    ///    if any; otherwise return the first matching candidate.
    public static func resolveTargetPID(
        bundleId: String,
        windowId: String?,
        runningCandidates: [(pid: pid_t, bundleId: String, isActive: Bool)],
        windowOwners: [String: pid_t]
    ) -> pid_t? {
        guard !bundleId.isEmpty else { return nil }
        let matching = runningCandidates.filter { $0.pid > 0 && $0.bundleId == bundleId }
        guard !matching.isEmpty else { return nil }

        if let windowId, !windowId.isEmpty {
            guard let ownerPID = windowOwners[windowId],
                  matching.contains(where: { $0.pid == ownerPID })
            else {
                return nil
            }
            return ownerPID
        }

        if let active = matching.first(where: { $0.isActive }) {
            return active.pid
        }
        return matching.first?.pid
    }
}
