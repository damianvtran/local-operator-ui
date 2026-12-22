import Foundation
#if canImport(Darwin)
import Darwin
#elseif canImport(Glibc)
import Glibc
#endif

/// Policy evaluation result for an observation or input request.
public enum PolicyDecision: Equatable, Sendable {
    case allow
    case deny(code: String, message: String)
}

/// Optional user-configured computer-use blocklist stored in
/// `<config_dir>/computer-use-policy.json` (mode 0600).
///
/// Blanket access model: once the human grants Local Operator Computer OS
/// permissions, all non-hard-denied apps are accessible by default unless
/// explicitly listed in `blocked_apps` (or legacy `denied_apps`, merged on
/// decode). Legacy `grants`, `allowed_apps`, `allow_sensitive_apps`, and `mode`
/// keys are intentionally ignored.
public struct UserPolicyConfig: Codable, Equatable, Sendable {
    public static let currentVersion = 2

    public let version: Int?
    public let blockedApps: [String]

    enum CodingKeys: String, CodingKey {
        case version
        case blockedApps = "blocked_apps"
        case deniedApps = "denied_apps"
    }

    public init(
        version: Int? = UserPolicyConfig.currentVersion,
        blockedApps: [String] = []
    ) {
        self.version = version
        self.blockedApps = Self.normalizeAppList(blockedApps)
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.version = try container.decodeIfPresent(Int.self, forKey: .version)
        let blocked = try container.decodeIfPresent([String].self, forKey: .blockedApps) ?? []
        let legacyDenied = try container.decodeIfPresent([String].self, forKey: .deniedApps) ?? []
        for raw in blocked + legacyDenied {
            if PolicyEngine.containsForbiddenControlChars(raw)
                || raw.count > PolicyEngine.maxAppIdLength
            {
                throw DecodingError.dataCorrupted(
                    DecodingError.Context(
                        codingPath: container.codingPath,
                        debugDescription: "computer-use policy entry contains control characters or exceeds \(PolicyEngine.maxAppIdLength) characters"
                    )
                )
            }
        }
        self.blockedApps = Self.normalizeAppList(blocked + legacyDenied)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(version ?? Self.currentVersion, forKey: .version)
        try container.encode(blockedApps, forKey: .blockedApps)
    }

    /// Lowercased, trimmed, deduplicated set of user-blocked bundle/app IDs.
    public var normalizedBlockedSet: Set<String> {
        Set(blockedApps.map { $0.lowercased() })
    }

    private static func normalizeAppList(_ apps: [String]) -> [String] {
        var seen = Set<String>()
        var result: [String] = []
        for raw in apps {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { continue }
            let key = trimmed.lowercased()
            if seen.insert(key).inserted {
                result.append(trimmed)
            }
        }
        return result
    }
}

/// Fail-closed policy and sensitive-surface gate enforced inside the native daemon.
///
/// Hard invariants:
/// 1. Hard-blocked OS security/auth/TCC/consent surfaces, credential/password
///    managers, and the companion's own bundle (`com.local-operator.computer`)
///    can NEVER be observed or controlled by automation, regardless of user
///    policy configuration.
/// 2. Ordinary System Settings panes (Displays, Desktop & Dock, Sound, Wi-Fi,
///    Appearance, etc.) are permitted for observation and input, while sensitive
///    security/TCC/credential panes (Privacy & Security, Accessibility, Screen
///    Recording, Input Monitoring, Full Disk Access, Touch ID & Password,
///    Passwords, FileVault, Lock Screen, Login Password, Users & Groups) and
///    system permission/consent sheets are unconditionally blocked.
/// 3. Password / secure text fields (`AXSecureTextField`, `AXSubrole == AXSecureTextField`,
///    or `IsSecureEventInputEnabled()`) are strictly redacted during AX observation
///    and refused for all keyboard injection.
/// 4. Blanket access with user blocklist: missing `computer-use-policy.json`
///    means an empty user blocklist (all non-hard-denied apps allowed, and
///    `com.apple.systempreferences` remains user-blockable via `blocked_apps`). An
///    existing policy file is hot-reloaded on mtime/inode/size changes; if the
///    file is a symlink, non-regular file, unreadable, or corrupt JSON, the
///    engine fails closed (`policy_denied`) so file corruption can never bypass
///    a user's blocklist.
public final class PolicyEngine: @unchecked Sendable {
    /// Maximum allowed length for an application / bundle identifier.
    public static let maxAppIdLength = 256

    /// Returns true if `value` contains a NUL byte or any ASCII control character (`< 0x20` or `0x7F`).
    public static func containsForbiddenControlChars(_ value: String) -> Bool {
        value.unicodeScalars.contains { $0.value < 0x20 || $0.value == 0x7F }
    }

    /// Bundle IDs unconditionally refused for both observation and input.
    public static let hardDeniedBundleIDs: Set<String> = [
        "com.apple.SecurityAgent",
        "com.apple.LocalAuthentication.UIAgent",
        "com.apple.LocalAuthenticationRemoteService",
        "com.apple.CoreAuthUI",
        "com.apple.UserNotificationCenter",
        "com.apple.keychainaccess",
        "com.apple.Passwords",
        "com.apple.authorizationhost",
        "com.apple.ctkahp",
        "com.apple.TCC",
        ComputerProtocol.bundleID, // Companion's own windows/permission controls
        "com.local-operator.computer.hotkey-helper",
    ]

    /// Bundle ID prefixes unconditionally refused for automation.
    public static let hardDeniedBundlePrefixes: [String] = [
        "com.apple.SecurityAgent.",
        "com.apple.LocalAuthentication.",
        "com.apple.CoreAuthUI.",
    ]

    /// Unconditionally denied credential/password manager and authenticator apps.
    public static let defaultDeniedSensitivePrefixes: [String] = [
        "com.1password.",
        "com.agilebits.onepassword",
        "com.bitwarden.",
        "org.keepassxc.",
        "com.lastpass.",
        "com.dashlane.",
        "com.authy.",
        "com.yubico.",
        "com.nordpass.",
        "me.proton.pass.",
        "ch.protonmail.pass.",
        "ch.proton.pass.",
    ]

    /// System Settings bundle IDs where ordinary panes are allowed while sensitive
    /// security/TCC/credential panes are blocked at the pane/window-title boundary.
    public static let systemSettingsBundleIDs: Set<String> = [
        "com.apple.systempreferences",
        "com.apple.SystemSettings",
    ]

    /// Sensitive System Settings panes containing TCC, credential, encryption, or account-lock
    /// controls that automation must never observe or manipulate.
    public static let sensitiveSystemSettingsPaneKeywords: [String] = [
        "privacy & security",
        "privacy and security",
        "security & privacy",
        "accessibility",
        "screen & system audio recording",
        "screen recording",
        "input monitoring",
        "full disk access",
        "touch id & password",
        "touch id",
        "passwords",
        "filevault",
        "lock screen",
        "login password",
        "users & groups",
        "users and groups",
    ]

    /// macOS system dialog / consent agent bundle IDs eligible for consent-sheet title matching.
    /// Normal user-facing Apple apps (Safari, Notes, Mail, Preview, Finder, Xcode) are deliberately
    /// NOT in this set so viewing documents or web pages about "Accessibility" or "Authentication"
    /// is never falsely blocked.
    public static let systemConsentProcessBundleIDs: Set<String> = [
        "com.apple.systempreferences",
        "com.apple.systemsettings",
        "com.apple.coreautha",
        "com.apple.coreservices.uiagent",
        "com.apple.coreservicesuiagent",
        "com.apple.systemuiserver",
        "com.apple.usernotificationcenter",
        "com.apple.tcc",
        "com.apple.loginwindow",
        "com.apple.osascript",
    ]

    /// Bundle ID prefixes for macOS security/TCC/auth daemon processes eligible for consent-sheet
    /// window title detection.
    public static let systemConsentProcessPrefixes: [String] = [
        "com.apple.security",
        "com.apple.tcc.",
        "com.apple.coreauth",
        "com.apple.localauthentication.",
    ]

    /// Window title keywords indicating TCC / consent / password / keychain sheets when owned by
    /// a macOS system consent process.
    public static let sensitiveSheetKeywords: [String] = [
        "privacy & security",
        "privacy and security",
        "accessibility",
        "screen & system audio recording",
        "screen recording",
        "input monitoring",
        "would like to control",
        "would like to record",
        "would like to access",
        "keychain",
        "touch id",
        "enter your password",
        "administrator",
        "authentication",
    ]

    /// Explicit OS consent sheet prompt phrases matched for unknown/unbundled system sheets.
    public static let explicitUnbundledConsentPhrases: [String] = [
        "would like to control",
        "would like to record",
        "would like to access",
        "enter your password to allow",
    ]

    /// AX roles / subroles that represent password or secret text entry fields.
    public static let secureAXRoles: Set<String> = [
        "AXSecureTextField",
        "AXPasswordField",
    ]

    private struct FileFingerprint: Equatable {
        let dev: dev_t
        let ino: ino_t
        let size: off_t
        let mtimeSec: Int
        let mtimeNsec: Int
        let ctimeSec: Int
        let ctimeNsec: Int
    }

    private enum PolicyLoadState {
        case loaded(config: UserPolicyConfig, blockedSet: Set<String>)
        case failClosed(reason: String)
    }

    private let policyFileURL: URL?
    private let lock = NSLock()
    private var cachedMissing: Bool = false
    private var cachedFingerprint: FileFingerprint?
    private var cachedState: PolicyLoadState

    /// In-memory static policy (used by unit tests and callers without disk backing).
    public init(userConfig: UserPolicyConfig = UserPolicyConfig()) {
        self.policyFileURL = nil
        self.cachedState = .loaded(
            config: userConfig,
            blockedSet: userConfig.normalizedBlockedSet
        )
    }

    /// Disk-backed policy with thread-safe mtime/inode-checked live hot-reload.
    public init(configDir: URL) {
        let url = configDir.appendingPathComponent("computer-use-policy.json")
        self.policyFileURL = url
        self.cachedState = .loaded(config: UserPolicyConfig(), blockedSet: [])
        _ = reloadIfNeededLocked()
    }

    public static func load(fromConfigDir configDir: URL) -> PolicyEngine {
        PolicyEngine(configDir: configDir)
    }

    /// Current effective user policy snapshot (reloads from disk if file changed).
    public var userConfig: UserPolicyConfig {
        switch currentLoadState() {
        case let .loaded(config, _):
            return config
        case .failClosed:
            return UserPolicyConfig()
        }
    }

    /// Returns true when the disk-backed policy file is corrupt, a symlink, or unreadable.
    public var isFailClosed: Bool {
        if case .failClosed = currentLoadState() {
            return true
        }
        return false
    }

    /// Returns true if a bundle ID is blocked by either the hard deny-list or the live user blocklist,
    /// or fails closed on malformed identifiers (control chars, empty, or > 256 chars).
    public func isBlocked(bundleId: String) -> Bool {
        if validateBundleId(bundleId) != nil {
            return true
        }
        let normalized = normalizeBundleId(bundleId)
        if isHardDenied(bundleId: normalized) || isSensitiveCredentialApp(normalized: normalized) {
            return true
        }
        switch currentLoadState() {
        case .failClosed:
            return true
        case let .loaded(_, blockedSet):
            return blockedSet.contains(normalized.lowercased())
        }
    }

    /// Evaluates whether a target application/window may be observed.
    public func evaluateObservation(
        bundleId: String,
        windowTitle: String? = nil,
        secureInputActive: Bool = false
    ) -> PolicyDecision {
        if let invalid = validateBundleId(bundleId) {
            return invalid
        }
        let normalized = normalizeBundleId(bundleId)
        if isHardDenied(bundleId: normalized) {
            return .deny(
                code: "policy_denied",
                message: "Observation of protected security surface '\(bundleId)' is prohibited."
            )
        }
        if isSensitiveSystemSettingsPane(bundleId: normalized, windowTitle: windowTitle) {
            return .deny(
                code: "policy_denied",
                message: "Observation of sensitive or unverified System Settings security, privacy, or credential panes is prohibited."
            )
        }
        if isSensitiveConsentWindow(bundleId: normalized, windowTitle: windowTitle) {
            return .deny(
                code: "policy_denied",
                message: "Observation of system permission or consent dialogs is prohibited."
            )
        }
        if secureInputActive {
            // Note: AX observation redacts individual secure fields, but if macOS Secure Event Input
            // is globally active on a protected password dialog we refuse full-screen visual capture
            // when called via evaluateVisualObservation. For AX observation we still allow non-secret nodes
            // unless the bundle itself is denied.
        }
        if let denial = checkUserAndSensitivePolicy(normalized: normalized, original: bundleId) {
            return denial
        }
        return .allow
    }

    /// Convenience overload accepting a `Target`.
    public func evaluateObservation(
        target: Target,
        windowTitle: String? = nil,
        secureInputActive: Bool = false
    ) -> PolicyDecision {
        evaluateObservation(bundleId: target.appId, windowTitle: windowTitle, secureInputActive: secureInputActive)
    }

    /// Convenience overload accepting a `Target` and explicit secure-input flag.
    public func evaluateInput(
        target: Target,
        windowTitle: String? = nil,
        focusedRole: String? = nil,
        focusedSubrole: String? = nil,
        isSecureEventInputEnabled: Bool = false
    ) -> PolicyDecision {
        evaluateInput(
            bundleId: target.appId,
            windowTitle: windowTitle,
            focusedRole: focusedRole,
            focusedSubrole: focusedSubrole,
            secureInputActive: isSecureEventInputEnabled
        )
    }

    /// Convenience overload accepting `isSecureInputEnabled` / `isFocusedFieldSecure` booleans.
    public func evaluateInput(
        bundleId: String,
        windowTitle: String? = nil,
        isSecureInputEnabled: Bool,
        isFocusedFieldSecure: Bool = false
    ) -> PolicyDecision {
        evaluateInput(
            bundleId: bundleId,
            windowTitle: windowTitle,
            focusedRole: isFocusedFieldSecure ? "AXSecureTextField" : nil,
            focusedSubrole: nil,
            secureInputActive: isSecureInputEnabled
        )
    }

    /// Evaluates whether a visual screenshot/stream may be taken of a target.
    public func evaluateVisualObservation(
        bundleId: String,
        windowTitle: String? = nil,
        secureInputActive: Bool = false
    ) -> PolicyDecision {
        let base = evaluateObservation(
            bundleId: bundleId,
            windowTitle: windowTitle,
            secureInputActive: secureInputActive
        )
        if case .deny = base {
            return base
        }
        if secureInputActive {
            return .deny(
                code: "secure_input_active",
                message: "Visual capture refused while macOS Secure Event Input (password entry) is active."
            )
        }
        return .allow
    }

    /// Evaluates whether a targetless display-scoped visual screenshot/OCR may be taken.
    /// Fails closed if the disk-backed policy file is corrupt/unreadable or if macOS Secure Event Input is active.
    public func evaluateDisplayVisualObservation(
        secureInputActive: Bool = false
    ) -> PolicyDecision {
        if case let .failClosed(reason) = currentLoadState() {
            return .deny(
                code: "policy_denied",
                message: "Computer-use policy failed closed: \(reason)"
            )
        }
        if secureInputActive {
            return .deny(
                code: "secure_input_active",
                message: "Visual capture refused while macOS Secure Event Input (password entry) is active."
            )
        }
        return .allow
    }

    /// Returns true if an application or specific window title must be excluded from a
    /// display-scoped visual capture (hard-denied, sensitive System Settings panes,
    /// credential apps, user-blocked apps, fail-closed policy, or system consent sheets).
    public func shouldExcludeFromDisplayCapture(
        bundleId: String,
        windowTitle: String? = nil
    ) -> Bool {
        if isBlocked(bundleId: bundleId) {
            return true
        }
        if case .deny = evaluateObservation(bundleId: bundleId, windowTitle: windowTitle) {
            return true
        }
        return false
    }

    /// Evaluates bundle-level eligibility before a specific window exists or has been enumerated
    /// (e.g., `/lease acquire`, `apps(launch)` when not yet running, or preflight checks
    /// immediately followed by per-window title verification).
    ///
    /// Enforces malformed bundle ID validation, hard-denied bundles, credential/password managers,
    /// user blocklist, fail-closed policy state, and Secure Input; defers only per-pane System
    /// Settings title enforcement to window-level `evaluateObservation` / `evaluateInput`.
    public func evaluateAppAccess(
        bundleId: String,
        secureInputActive: Bool = false
    ) -> PolicyDecision {
        if let invalid = validateBundleId(bundleId) {
            return invalid
        }
        let normalized = normalizeBundleId(bundleId)
        if isHardDenied(bundleId: normalized) {
            return .deny(
                code: "policy_denied",
                message: "Access to protected security surface '\(bundleId)' is prohibited."
            )
        }
        if secureInputActive {
            return .deny(
                code: "secure_input_active",
                message: "Action refused because macOS Secure Event Input is active (password or secure field focused)."
            )
        }
        if let denial = checkUserAndSensitivePolicy(normalized: normalized, original: bundleId) {
            return denial
        }
        return .allow
    }

    /// Evaluates whether synthetic input or AX actions may be sent to a target.
    public func evaluateInput(
        bundleId: String,
        windowTitle: String? = nil,
        focusedRole: String? = nil,
        focusedSubrole: String? = nil,
        secureInputActive: Bool = false
    ) -> PolicyDecision {
        if let invalid = validateBundleId(bundleId) {
            return invalid
        }
        let normalized = normalizeBundleId(bundleId)
        if isHardDenied(bundleId: normalized) {
            return .deny(
                code: "policy_denied",
                message: "Input to protected security surface '\(bundleId)' is prohibited."
            )
        }
        // Sensitive System Settings panes (Privacy & Security, TCC, Touch ID, Passwords,
        // FileVault, Lock Screen, Users & Groups) are blocked from automated input while
        // ordinary preference panes (Displays, Sound, Desktop & Dock, etc.) remain accessible.
        if isSensitiveSystemSettingsPane(bundleId: normalized, windowTitle: windowTitle) {
            return .deny(
                code: "policy_denied",
                message: "Automated input to sensitive or unverified System Settings security, privacy, or credential panes is prohibited."
            )
        }
        if isSensitiveConsentWindow(bundleId: normalized, windowTitle: windowTitle) {
            return .deny(
                code: "policy_denied",
                message: "Automated input to permission, authentication, or keychain dialogs is prohibited."
            )
        }
        if secureInputActive {
            return .deny(
                code: "secure_input_active",
                message: "Input refused because macOS Secure Event Input is active (password or secure field focused)."
            )
        }
        if isSecureAXField(role: focusedRole, subrole: focusedSubrole) {
            return .deny(
                code: "secure_input_active",
                message: "Input to password/secure text fields (AXSecureTextField) is prohibited."
            )
        }
        if let denial = checkUserAndSensitivePolicy(normalized: normalized, original: bundleId) {
            return denial
        }
        return .allow
    }

    /// Returns true if an AX node represents a password or secret input whose value must be redacted.
    public func isSecureAXField(role: String?, subrole: String?) -> Bool {
        if let role, Self.secureAXRoles.contains(role) {
            return true
        }
        if let subrole, Self.secureAXRoles.contains(subrole) {
            return true
        }
        return false
    }

    /// Returns true if a bundle ID is unconditionally denied regardless of policy configuration,
    /// failing closed on identifiers with control characters or length > 256.
    public func isHardDenied(bundleId: String) -> Bool {
        if Self.containsForbiddenControlChars(bundleId) || bundleId.count > Self.maxAppIdLength {
            return true
        }
        let normalized = normalizeBundleId(bundleId)
        let lower = normalized.lowercased()
        if Self.hardDeniedBundleIDs.contains(normalized) {
            return true
        }
        for prefix in Self.hardDeniedBundlePrefixes {
            if lower.hasPrefix(prefix.lowercased()) || bundleId.hasPrefix(prefix) {
                return true
            }
        }
        for denied in Self.hardDeniedBundleIDs {
            if denied.lowercased() == lower {
                return true
            }
        }
        // Fail closed on synthetic `unbundled.<exec>` targets matching protected macOS
        // security, TCC, credential-manager, or companion binaries (or empty suffix).
        if lower.hasPrefix("unbundled.") {
            let suffix = String(lower.dropFirst("unbundled.".count))
            if suffix.isEmpty || WindowPIDResolver.isDeniedUnbundledExecutable(suffix) {
                return true
            }
        }
        return false
    }

    /// Returns true when `bundleId` is System Settings AND either `windowTitle` is missing/empty
    /// (fail closed: active pane could not be verified when `kCGWindowName` is unavailable and live
    /// AX title could not be read) OR `windowTitle` matches a sensitive security, TCC, credential,
    /// encryption, or account-lock pane.
    public func isSensitiveSystemSettingsPane(bundleId: String, windowTitle: String?) -> Bool {
        let normalized = normalizeBundleId(bundleId)
        guard isSystemSettings(bundleId: normalized) else { return false }
        guard let title = windowTitle?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty else {
            return true
        }
        let lower = title.lowercased()
        return Self.sensitiveSystemSettingsPaneKeywords.contains { lower.contains($0) }
    }

    /// Checks whether a window title indicates an OS consent/TCC/auth sheet.
    ///
    /// Scoped strictly to actual macOS system dialog/agent processes (and unknown/unbundled
    /// system sheets matching explicit OS consent phrases) so normal user apps (Safari, Chrome,
    /// Arc, Notes, Mail, Preview, Finder, Xcode, CapCut) are NEVER blocked by web page or
    /// document titles containing words like "Accessibility", "Authentication", or "Keychain".
    public func isSensitiveConsentWindow(bundleId: String, windowTitle: String?) -> Bool {
        guard let title = windowTitle?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty else {
            return false
        }
        let normalized = normalizeBundleId(bundleId)
        let lowerTitle = title.lowercased()
        let lowerBundle = normalized.lowercased()

        if isSensitiveSystemSettingsPane(bundleId: normalized, windowTitle: title) {
            return true
        }
        if isSystemConsentProcess(lowerBundleId: lowerBundle) {
            return Self.sensitiveSheetKeywords.contains { lowerTitle.contains($0) }
        }
        // Unbundled / unknown system sheets (no reverse-DNS bundle identifier, or our
        // synthetic `unbundled.<exec>` namespace) still catch explicit macOS consent prompt titles.
        if !lowerBundle.contains(".") || lowerBundle.hasPrefix("unbundled.") {
            return Self.explicitUnbundledConsentPhrases.contains { lowerTitle.contains($0) }
        }
        return false
    }

    /// Redacts sensitive value/name fields of a RawAXNode if it is a secure field.
    public func sanitizeAXNode(
        identityKey: String,
        parentIdentityKey: String?,
        index: Int,
        role: String,
        subrole: String?,
        name: String?,
        value: String?,
        enabled: Bool,
        focused: Bool,
        bounds: Rect?,
        actions: [String]
    ) -> RawAXNode {
        let secure = isSecureAXField(role: role, subrole: subrole)
        return RawAXNode(
            identityKey: identityKey,
            parentIdentityKey: parentIdentityKey,
            index: index,
            role: role,
            name: name,
            value: secure ? nil : value,
            enabled: enabled,
            focused: focused,
            bounds: bounds.flatMap { $0.isFinite ? $0 : nil },
            actions: secure ? [] : actions,
            redacted: secure
        )
    }

    /// Fail closed (`policy_denied`) if an application identifier contains NUL bytes
    /// or ASCII control characters (`< 0x20` or `0x7F`), is empty, or exceeds 256 chars,
    /// preventing suffixed IDs such as `"com.apple.securityagent\0"` from bypassing
    /// the hard deny-list or user blocklist.
    private func validateBundleId(_ raw: String) -> PolicyDecision? {
        if Self.containsForbiddenControlChars(raw) {
            return .deny(
                code: "policy_denied",
                message: "Application identifier contains forbidden control characters."
            )
        }
        let normalized = normalizeBundleId(raw)
        if normalized.isEmpty || raw.count > Self.maxAppIdLength || normalized.count > Self.maxAppIdLength {
            return .deny(
                code: "policy_denied",
                message: "Application identifier is empty or exceeds \(Self.maxAppIdLength) characters."
            )
        }
        return nil
    }

    private func normalizeBundleId(_ id: String) -> String {
        id.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// Returns true when `bundleId` identifies macOS System Settings / System Preferences.
    public func isSystemSettings(bundleId: String) -> Bool {
        let lower = normalizeBundleId(bundleId).lowercased()
        return Self.systemSettingsBundleIDs.contains { $0.lowercased() == lower }
    }

    private func isSystemConsentProcess(lowerBundleId: String) -> Bool {
        if Self.systemConsentProcessBundleIDs.contains(lowerBundleId) {
            return true
        }
        return Self.systemConsentProcessPrefixes.contains { lowerBundleId.hasPrefix($0) }
    }

    private func isSensitiveCredentialApp(normalized: String) -> Bool {
        let lower = normalized.lowercased()
        return Self.defaultDeniedSensitivePrefixes.contains { prefix in
            let lowerPrefix = prefix.lowercased()
            return lower.hasPrefix(lowerPrefix) || lower == lowerPrefix.trimmingCharacters(in: CharacterSet(charactersIn: "."))
        }
    }

    private func checkUserAndSensitivePolicy(normalized: String, original: String) -> PolicyDecision? {
        if isSensitiveCredentialApp(normalized: normalized) {
            return .deny(
                code: "policy_denied",
                message: "Target '\(original)' is a protected credential/authenticator app."
            )
        }
        switch currentLoadState() {
        case let .failClosed(reason):
            return .deny(
                code: "policy_denied",
                message: "Computer-use policy failed closed: \(reason)"
            )
        case let .loaded(_, blockedSet):
            let lower = normalized.lowercased()
            if blockedSet.contains(lower) {
                return .deny(
                    code: "policy_denied",
                    message: "Target '\(original)' is blocked by computer-use policy."
                )
            }
            return nil
        }
    }

    private func currentLoadState() -> PolicyLoadState {
        guard policyFileURL != nil else {
            return cachedState
        }
        lock.lock()
        defer { lock.unlock() }
        return reloadIfNeededLocked()
    }

    private func reloadIfNeededLocked() -> PolicyLoadState {
        guard let url = policyFileURL else {
            return cachedState
        }
        let path = url.path
        var st = stat()
        if lstat(path, &st) != 0 {
            let err = errno
            if err == ENOENT {
                if !cachedMissing {
                    cachedMissing = true
                    cachedFingerprint = nil
                    cachedState = .loaded(config: UserPolicyConfig(), blockedSet: [])
                }
                return cachedState
            }
            cachedMissing = false
            cachedFingerprint = nil
            cachedState = .failClosed(reason: "Unable to stat computer-use-policy.json (errno \(err)).")
            return cachedState
        }

        let fileType = st.st_mode & S_IFMT
        if fileType == S_IFLNK {
            cachedMissing = false
            cachedFingerprint = nil
            cachedState = .failClosed(reason: "computer-use-policy.json must not be a symbolic link.")
            return cachedState
        }
        if fileType != S_IFREG {
            cachedMissing = false
            cachedFingerprint = nil
            cachedState = .failClosed(reason: "computer-use-policy.json must be a regular file.")
            return cachedState
        }

        let fingerprint = FileFingerprint(
            dev: st.st_dev,
            ino: st.st_ino,
            size: st.st_size,
            mtimeSec: st.st_mtimespec.tv_sec,
            mtimeNsec: st.st_mtimespec.tv_nsec,
            ctimeSec: st.st_ctimespec.tv_sec,
            ctimeNsec: st.st_ctimespec.tv_nsec
        )

        if !cachedMissing, cachedFingerprint == fingerprint {
            return cachedState
        }

        // Open with O_NOFOLLOW to prevent TOCTOU symlink swaps between lstat and read.
        let fd = open(path, O_RDONLY | O_NOFOLLOW)
        if fd < 0 {
            let err = errno
            cachedMissing = false
            cachedFingerprint = nil
            cachedState = .failClosed(reason: "Unable to open computer-use-policy.json (errno \(err)).")
            return cachedState
        }
        defer { close(fd) }

        var fdStat = stat()
        if fstat(fd, &fdStat) != 0 || (fdStat.st_mode & S_IFMT) != S_IFREG {
            cachedMissing = false
            cachedFingerprint = nil
            cachedState = .failClosed(reason: "computer-use-policy.json is not a regular file.")
            return cachedState
        }

        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: false)
        let data: Data
        do {
            data = try handle.readToEnd() ?? Data()
        } catch {
            cachedMissing = false
            cachedFingerprint = nil
            cachedState = .failClosed(reason: "Failed reading computer-use-policy.json.")
            return cachedState
        }

        // Require a JSON object root (reject arrays, primitives, empty files) and strict typing.
        guard !data.isEmpty,
              let jsonObject = try? JSONSerialization.jsonObject(with: data, options: []),
              jsonObject is [String: Any],
              let config = try? JSONDecoder().decode(UserPolicyConfig.self, from: data)
        else {
            cachedMissing = false
            cachedFingerprint = fingerprint
            cachedState = .failClosed(reason: "computer-use-policy.json is corrupt or invalid JSON.")
            return cachedState
        }

        cachedMissing = false
        cachedFingerprint = fingerprint
        cachedState = .loaded(config: config, blockedSet: config.normalizedBlockedSet)
        return cachedState
    }
}
