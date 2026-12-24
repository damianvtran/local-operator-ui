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

    /// Maximum length of the sanitized executable suffix in `"unbundled.<suffix>"`.
    public static let maxUnbundledSuffixLength = 64

    /// Exact (lowercased or compact alphanumeric) executable names that MUST fail closed
    /// when a process has no macOS bundle identifier. Covers OS authentication prompts,
    /// TCC/credential/password managers, and our own companion binaries — aligned with
    /// `PolicyEngine.hardDeniedBundleIDs` (unbundled security/credential binaries fail closed).
    private static let deniedUnbundledExactNames: Set<String> = [
        "securityagent",
        "coreautha",
        "coreauthui",
        "usernotificationcenter",
        "loginwindow",
        "localoperatorcomputer",
        "localoperatorhotkeyhelper",
        "keychain",
        "passwords",
        "tccd",
        "ctkahp",
        "1password",
        "onepassword",
        "bitwarden",
        "keepassxc",
        "keepass",
        "lastpass",
        "dashlane",
        "authy",
        "yubico",
        "nordpass",
        "protonpass",
        "authd",
        "securityd",
        "secd",
        "authorizationhost",
        "localauthentication",
        "localauthenticationui",
        "universalaccessauthwarn",
        "screensaverengine",
        "lockscreen",
    ]

    /// Lowercased compact-alphanumeric executable prefixes that MUST fail closed when a
    /// process has no macOS bundle identifier (e.g. `Keychain Access`, `1Password 7`,
    /// `CoreAuthUI`, `LocalAuthenticationUIAgent`, `Proton Pass`, `Yubico Authenticator`).
    private static let deniedUnbundledPrefixes: [String] = [
        "securityagent",
        "coreautha",
        "coreauthui",
        "usernotificationcenter",
        "loginwindow",
        "localoperatorcomputer",
        "localoperatorhotkeyhelper",
        "keychain",
        "passwords",
        "tccd",
        "ctkahp",
        "1password",
        "onepassword",
        "bitwarden",
        "keepassxc",
        "keepass",
        "lastpass",
        "dashlane",
        "authy",
        "yubico",
        "nordpass",
        "protonpass",
        "localauthentication",
        "authorizationhost",
        "universalaccessauthwarn",
        "screensaverengine",
        "lockscreen",
    ]

    /// Returns `true` when an unbundled process's executable name matches the fail-closed
    /// security, credential-manager, or companion binary denylist.
    public static func isDeniedUnbundledExecutable(_ executableName: String?) -> Bool {
        guard let raw = executableName?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else { return false }
        let base = (raw as NSString).lastPathComponent
        let lower = base.lowercased()
        let compact = String(lower.unicodeScalars.filter {
            ($0.value >= 97 && $0.value <= 122) || ($0.value >= 48 && $0.value <= 57)
        })
        if deniedUnbundledExactNames.contains(lower) || deniedUnbundledExactNames.contains(compact) {
            return true
        }
        return deniedUnbundledPrefixes.contains { compact.hasPrefix($0) }
    }

    /// Resolves a deterministic, safe application identifier for both bundled macOS apps
    /// and unbundled visible GUI processes (such as Wine/CrossOver `wineloader` or
    /// `wine64-preloader` and raw SDL/game binaries).
    ///
    /// - Returns `bundleId` unchanged whenever `bundleId` is non-empty.
    /// - Otherwise, fails closed (`nil`) if `executableName` is absent, empty after
    ///   sanitization, or matches the protected security/credential/companion denylist.
    /// - Sanitizes allowed unbundled executable basenames to lowercase ASCII `[a-z0-9._-]`
    ///   (max 64 characters) and prefixes with `"unbundled."`.
    public static func effectiveBundleId(
        bundleId: String?,
        executableName: String?
    ) -> String? {
        if let bundleId, !bundleId.isEmpty {
            return bundleId
        }
        guard let raw = executableName?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty,
              !isDeniedUnbundledExecutable(raw)
        else {
            return nil
        }

        let base = (raw as NSString).lastPathComponent.lowercased()
        var sanitized = ""
        sanitized.reserveCapacity(min(base.count, maxUnbundledSuffixLength))
        var pendingDash = false
        var lastWasDot = false
        for scalar in base.unicodeScalars {
            let v = scalar.value
            let isAlnum = (v >= 97 && v <= 122) || (v >= 48 && v <= 57)
            let isDot = v == 46
            let isUnderscore = v == 95
            let isDash = v == 45
            if isAlnum || isUnderscore {
                if pendingDash && !sanitized.isEmpty && !lastWasDot {
                    sanitized.append("-")
                }
                pendingDash = false
                lastWasDot = false
                sanitized.unicodeScalars.append(scalar)
            } else if isDot {
                if !sanitized.isEmpty && !lastWasDot {
                    pendingDash = false
                    lastWasDot = true
                    sanitized.append(".")
                }
            } else if isDash {
                if !sanitized.isEmpty && !lastWasDot {
                    pendingDash = true
                }
            } else {
                if !sanitized.isEmpty && !lastWasDot {
                    pendingDash = true
                }
            }
        }
        let trimSet = CharacterSet(charactersIn: ".-_")
        var trimmed = sanitized.trimmingCharacters(in: trimSet)
        if trimmed.count > maxUnbundledSuffixLength {
            trimmed = String(trimmed.prefix(maxUnbundledSuffixLength))
                .trimmingCharacters(in: trimSet)
        }
        guard !trimmed.isEmpty, !isDeniedUnbundledExecutable(trimmed) else {
            return nil
        }
        return "unbundled.\(trimmed)"
    }

    /// Lightweight representation of a running application for pure `listApps()` filtering.
    public struct ListedAppCandidate: Equatable, Sendable {
        public let pid: pid_t
        public let bundleId: String?
        public let executableName: String?
        public let isRegularActivationPolicy: Bool
        public let isTerminated: Bool

        public init(
            pid: pid_t,
            bundleId: String?,
            executableName: String? = nil,
            isRegularActivationPolicy: Bool,
            isTerminated: Bool = false
        ) {
            self.pid = pid
            self.bundleId = bundleId
            self.executableName = executableName
            self.isRegularActivationPolicy = isRegularActivationPolicy
            self.isTerminated = isTerminated
        }
    }

    /// Determines whether a running application should be included in `listApps()`.
    ///
    /// - Excludes terminated processes, protected/excluded unbundled security or companion
    ///   binaries, and the companion's own bundle/hotkey-helper IDs.
    /// - Always includes `.regular` applications (even when they have zero on-screen windows).
    /// - Includes non-regular applications (such as `.accessory` Electron `--window-mode=inactive`
    ///   instances, utility panels, or unbundled Wine/CrossOver GUI processes) ONLY when they
    ///   own at least one visible Layer 0..3 window, so windowless background daemons stay out
    ///   of discovery.
    public static func shouldListApp(
        bundleId: String?,
        executableName: String? = nil,
        isRegularActivationPolicy: Bool,
        hasVisibleWindows: Bool,
        isTerminated: Bool = false
    ) -> Bool {
        guard !isTerminated,
              let resolvedBundleId = effectiveBundleId(bundleId: bundleId, executableName: executableName)
        else { return false }
        guard !excludedBundleIDs.contains(resolvedBundleId) else { return false }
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
                executableName: candidate.executableName,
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

    /// Distinguishes an on-screen window from one living on another macOS Space
    /// (present in `.optionAll` but absent from `.optionOnScreenOnly`) vs nonexistent.
    public enum WindowPresence: Equatable, Sendable {
        case onScreen
        case offSpace
        case notFound
    }

    /// Classifies window presence for `targetPID` and optional `windowId` using
    /// on-screen vs all-Space window ID sets.
    public static func classifyWindowPresence(
        windowId: String?,
        targetPID: pid_t,
        onScreenWindowIDsByPID: [pid_t: Set<String>],
        allWindowIDsByPID: [pid_t: Set<String>]
    ) -> WindowPresence {
        let onScreen = onScreenWindowIDsByPID[targetPID] ?? []
        let all = allWindowIDsByPID[targetPID] ?? []
        if let windowId, !windowId.isEmpty {
            if onScreen.contains(windowId) { return .onScreen }
            if all.contains(windowId) { return .offSpace }
            return .notFound
        }
        if !onScreen.isEmpty { return .onScreen }
        if !all.isEmpty { return .offSpace }
        return .notFound
    }

    /// Minimal Quartz window descriptor used to classify whether a ScreenCaptureKit-eligible
    /// window (`layer == 0`, non-host, >= 10×10) lives on another macOS Space (present in
    /// `.optionAll` and absent from `.optionOnScreenOnly`).
    public struct CaptureWindowCandidate: Equatable, Sendable {
        public let pid: pid_t
        public let bundleId: String?
        public let windowId: String
        public let layer: Int
        public let width: Double
        public let height: Double

        public init(
            pid: pid_t,
            bundleId: String?,
            windowId: String,
            layer: Int,
            width: Double,
            height: Double
        ) {
            self.pid = pid
            self.bundleId = bundleId
            self.windowId = windowId
            self.layer = layer
            self.width = width
            self.height = height
        }
    }

    /// Returns `true` ONLY when a capture-eligible window matching `(appId, windowId)`
    /// (`layer == 0`, non-host application, `width >= 10 && height >= 10`) exists in
    /// `allSpaceWindows` AND is absent from `onScreenWindows`.
    ///
    /// Keeps off-Space classification aligned with `findSCWindow`'s `windowLayer == 0`
    /// eligibility so on-screen Layer 1..3 panels or host windows are NEVER misclassified
    /// as `409 window_off_space`.
    public static func isCaptureEligibleWindowOffSpace(
        appId: String?,
        windowId: String?,
        onScreenWindows: [CaptureWindowCandidate],
        allSpaceWindows: [CaptureWindowCandidate],
        ownPID: pid_t = getpid()
    ) -> Bool {
        func matchesEligibleTarget(_ win: CaptureWindowCandidate) -> Bool {
            guard win.layer == 0, win.width >= 10.0, win.height >= 10.0 else { return false }
            let bundle = win.bundleId ?? ""
            guard !CursorFeedback.isHostApplication(pid: win.pid, bundleID: bundle, ownPID: ownPID) else {
                return false
            }
            if let appId, !appId.isEmpty, win.bundleId != appId {
                return false
            }
            if let windowId, !windowId.isEmpty, win.windowId != windowId {
                return false
            }
            return true
        }

        // If any matching eligible window is already on-screen, it is NOT off-Space.
        if onScreenWindows.contains(where: matchesEligibleTarget) {
            return false
        }
        // If a specific pinned windowId is currently on-screen at ANY layer (e.g. an
        // on-screen Layer 1..3 floating panel), never misclassify it as off-Space.
        if let windowId, !windowId.isEmpty,
           onScreenWindows.contains(where: { $0.windowId == windowId })
        {
            return false
        }
        return allSpaceWindows.contains(where: matchesEligibleTarget)
    }

    /// Filters out empty Layer 0 non-AX structural child overlays (e.g. Electron near-full-window
    /// inset overlays or tiny helper windows) when the same PID owns at least one real `AXWindow`,
    /// preserving Layer 1..3 floating panels and sub-window sheets/popovers, then sorts
    /// deterministically so index 0 is always the real primary window:
    /// `focused` first → `isMain == true` → `hasAxWindow == true` → largest area descending.
    public static func filterAndSortWindows(_ windows: [WindowInfo]) -> [WindowInfo] {
        let realAXWindows = windows.filter { $0.hasAxWindow == true }
        let filtered: [WindowInfo]
        if realAXWindows.isEmpty {
            filtered = windows
        } else {
            filtered = windows.filter { win in
                guard win.hasAxWindow == false else { return true }
                let trimmedTitle = win.title.trimmingCharacters(in: .whitespacesAndNewlines)
                guard trimmedTitle.isEmpty else { return true }
                // Never strip Layer 1..3 floating panels/popovers/sheets from apps(list).
                guard (win.layer ?? 0) == 0 else { return true }
                // Filter tiny empty Layer 0 non-AX helper windows when a real AXWindow exists.
                if win.bounds.width < 50.0 && win.bounds.height < 50.0 {
                    return false
                }
                // Filter ONLY Layer 0 empty non-AX near-full-window inset overlays (>= 85% width
                // and height, contained within 2pt tolerance) of a real AXWindow of this PID.
                let isInsetOverlay = realAXWindows.contains { axWin in
                    axWin.bounds.width > 0
                        && axWin.bounds.height > 0
                        && rectContains(outer: axWin.bounds, inner: win.bounds, tolerance: 2.0)
                        && win.bounds.width >= axWin.bounds.width * 0.85
                        && win.bounds.height >= axWin.bounds.height * 0.85
                }
                return !isInsetOverlay
            }
        }

        return filtered.sorted { lhs, rhs in
            if lhs.focused != rhs.focused { return lhs.focused }
            let lhsMain = lhs.isMain == true
            let rhsMain = rhs.isMain == true
            if lhsMain != rhsMain { return lhsMain }
            let lhsAX = lhs.hasAxWindow == true
            let rhsAX = rhs.hasAxWindow == true
            if lhsAX != rhsAX { return lhsAX }
            let lhsArea = lhs.bounds.width * lhs.bounds.height
            let rhsArea = rhs.bounds.width * rhs.bounds.height
            if lhsArea != rhsArea { return lhsArea > rhsArea }
            return lhs.windowId < rhs.windowId
        }
    }

    private static func rectContains(outer: Rect, inner: Rect, tolerance: Double) -> Bool {
        inner.x >= outer.x - tolerance
            && inner.y >= outer.y - tolerance
            && (inner.x + inner.width) <= (outer.x + outer.width) + tolerance
            && (inner.y + inner.height) <= (outer.y + outer.height) + tolerance
    }
}
