import Foundation

/// Policy evaluation result for an observation or input request.
public enum PolicyDecision: Equatable, Sendable {
    case allow
    case deny(code: String, message: String)
}

/// Optional user-configured per-app policy stored in `<config_dir>/computer-use-policy.json` (0600).
public struct UserPolicyConfig: Codable, Equatable, Sendable {
    public enum ScopeMode: String, Codable, Equatable, Sendable {
        case askPerApp = "ask_per_app"
        case allowlist
        case fullDesktop = "full_desktop"
    }

    public let mode: ScopeMode
    public let allowedApps: [String]
    public let deniedApps: [String]
    public let allowSensitiveApps: [String]

    enum CodingKeys: String, CodingKey {
        case mode
        case allowedApps = "allowed_apps"
        case deniedApps = "denied_apps"
        case allowSensitiveApps = "allow_sensitive_apps"
    }

    public init(
        mode: ScopeMode = .fullDesktop,
        allowedApps: [String] = [],
        deniedApps: [String] = [],
        allowSensitiveApps: [String] = []
    ) {
        self.mode = mode
        self.allowedApps = allowedApps
        self.deniedApps = deniedApps
        self.allowSensitiveApps = allowSensitiveApps
    }
}

/// Fail-closed policy and sensitive-surface gate enforced inside the native daemon.
///
/// Hard invariants:
/// 1. Hard-blocked OS security/auth/TCC/consent surfaces and the companion's own
///    bundle (`com.local-operator.computer`) can NEVER be observed or controlled
///    by automation, regardless of user policy overrides.
/// 2. System Settings privacy/security consent sheets are blocked from input so
///    agents can never click TCC permission toggles on behalf of the human user.
/// 3. Password / secure text fields (`AXSecureTextField`, `AXSubrole == AXSecureTextField`,
///    or `IsSecureEventInputEnabled()`) are strictly redacted during AX observation
///    and refused for all keyboard injection.
public struct PolicyEngine: Sendable {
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

    /// Default-denied sensitive credential/authenticator apps unless explicitly opted in.
    public static let defaultDeniedSensitivePrefixes: [String] = [
        "com.1password.",
        "com.agilebits.onepassword",
        "com.bitwarden.",
        "org.keepassxc.",
        "com.lastpass.",
        "com.dashlane.",
        "com.authy.",
        "com.yubico.",
    ]

    /// System Settings bundle IDs where Privacy & Security / TCC consent controls live.
    public static let systemSettingsBundleIDs: Set<String> = [
        "com.apple.systempreferences",
        "com.apple.SystemSettings",
    ]

    /// Window title keywords indicating TCC / consent / password / keychain sheets.
    public static let sensitiveSheetKeywords: [String] = [
        "privacy & security",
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

    /// AX roles / subroles that represent password or secret text entry fields.
    public static let secureAXRoles: Set<String> = [
        "AXSecureTextField",
        "AXPasswordField",
    ]

    public let userConfig: UserPolicyConfig

    public init(userConfig: UserPolicyConfig = UserPolicyConfig()) {
        self.userConfig = userConfig
    }

    public static func load(fromConfigDir configDir: URL) -> PolicyEngine {
        let policyURL = configDir.appendingPathComponent("computer-use-policy.json")
        guard let data = try? Data(contentsOf: policyURL),
              let config = try? JSONDecoder().decode(UserPolicyConfig.self, from: data)
        else {
            return PolicyEngine()
        }
        return PolicyEngine(userConfig: config)
    }

    /// Evaluates whether a target application/window may be observed.
    public func evaluateObservation(
        bundleId: String,
        windowTitle: String? = nil,
        secureInputActive: Bool = false
    ) -> PolicyDecision {
        let normalized = normalizeBundleId(bundleId)
        if isHardDenied(bundleId: normalized) {
            return .deny(
                code: "policy_denied",
                message: "Observation of protected security surface '\(bundleId)' is prohibited."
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
        if let sensitiveDenial = checkUserAndSensitivePolicy(normalized: normalized, original: bundleId) {
            return sensitiveDenial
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

    /// Evaluates whether synthetic input or AX actions may be sent to a target.
    public func evaluateInput(
        bundleId: String,
        windowTitle: String? = nil,
        focusedRole: String? = nil,
        focusedSubrole: String? = nil,
        secureInputActive: Bool = false
    ) -> PolicyDecision {
        let normalized = normalizeBundleId(bundleId)
        if isHardDenied(bundleId: normalized) {
            return .deny(
                code: "policy_denied",
                message: "Input to protected security surface '\(bundleId)' is prohibited."
            )
        }
        // System Settings is hard-blocked from synthetic input so agents can never
        // toggle Privacy & Security / TCC switches or click permission approvals.
        if Self.systemSettingsBundleIDs.contains(normalized) {
            return .deny(
                code: "policy_denied",
                message: "Automated input to System Settings is prohibited; human interaction is required for system preferences and TCC permissions."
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
        if let sensitiveDenial = checkUserAndSensitivePolicy(normalized: normalized, original: bundleId) {
            return sensitiveDenial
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

    /// Returns true if a bundle ID is unconditionally denied regardless of policy configuration.
    public func isHardDenied(bundleId: String) -> Bool {
        let normalized = normalizeBundleId(bundleId)
        if Self.hardDeniedBundleIDs.contains(normalized) {
            return true
        }
        for prefix in Self.hardDeniedBundlePrefixes {
            if normalized.hasPrefix(prefix.lowercased()) || bundleId.hasPrefix(prefix) {
                return true
            }
        }
        // Case-insensitive match against hardDeniedBundleIDs
        for denied in Self.hardDeniedBundleIDs {
            if denied.lowercased() == normalized {
                return true
            }
        }
        return false
    }

    /// Checks whether a window title indicates an OS consent/TCC/auth sheet.
    public func isSensitiveConsentWindow(bundleId: String, windowTitle: String?) -> Bool {
        guard let title = windowTitle?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty else {
            return false
        }
        let lower = title.lowercased()
        if Self.systemSettingsBundleIDs.contains(normalizeBundleId(bundleId)) {
            return true
        }
        for keyword in Self.sensitiveSheetKeywords {
            if lower.contains(keyword) {
                // Only treat generic words like "accessibility" as consent sheets when in System Settings
                // or Apple system daemons, whereas explicit prompt strings ("would like to control", etc.)
                // are always blocked.
                if keyword.hasPrefix("would like to")
                    || keyword == "touch id"
                    || keyword == "enter your password"
                    || keyword == "keychain"
                {
                    return true
                }
                if bundleId.lowercased().hasPrefix("com.apple.") {
                    return true
                }
            }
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
            bounds: bounds,
            actions: secure ? [] : actions,
            redacted: secure
        )
    }

    private func normalizeBundleId(_ id: String) -> String {
        id.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func checkUserAndSensitivePolicy(normalized: String, original: String) -> PolicyDecision? {
        let lower = normalized.lowercased()
        let allowedSensitive = Set(userConfig.allowSensitiveApps.map { $0.lowercased() })
        for prefix in Self.defaultDeniedSensitivePrefixes {
            if lower.hasPrefix(prefix.lowercased()) && !allowedSensitive.contains(lower) {
                return .deny(
                    code: "policy_denied",
                    message: "Target '\(original)' is a default-denied credential/authenticator app."
                )
            }
        }
        let deniedSet = Set(userConfig.deniedApps.map { $0.lowercased() })
        if deniedSet.contains(lower) {
            return .deny(
                code: "policy_denied",
                message: "Target '\(original)' is blocked by computer-use policy."
            )
        }
        if userConfig.mode == .allowlist {
            let allowedSet = Set(userConfig.allowedApps.map { $0.lowercased() })
            if !allowedSet.contains(lower) {
                return .deny(
                    code: "policy_denied",
                    message: "Target '\(original)' is not in the configured allowlist."
                )
            }
        }
        return nil
    }
}
