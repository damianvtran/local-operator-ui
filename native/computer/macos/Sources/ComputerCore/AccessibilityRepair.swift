import Foundation
import Security

/// Capability checks are separate from permission checks: a denied AX grant is not
/// evidence that this is the signed Mac app to which that decision belongs.
package enum ComputerIdentity {
    // Match the running code, not a path that may have been replaced by an update.
    // Both certificate markers are required for Developer ID Application signing.
    static let requirement = """
        anchor apple generic and identifier "\(ComputerProtocol.bundleID)" and \
        certificate 1[field.1.2.840.113635.100.6.2.6] exists and \
        certificate leaf[field.1.2.840.113635.100.6.1.13] exists and \
        certificate leaf[subject.OU] = "SHA2U6KT7V"
        """

    package static func verified() async -> Bool {
        #if DEBUG
        return false
        #else
        return await Task.detached(priority: .userInitiated) {
            guard geteuid() != 0, geteuid() == getuid(),
                  Bundle.main.bundleIdentifier == ComputerProtocol.bundleID,
                  Bundle.main.bundleURL.pathExtension == "app" else { return false }
            var code: SecCode?
            var rule: SecRequirement?
            let flags = SecCSFlags(rawValue: 0)
            guard SecCodeCopySelf(flags, &code) == errSecSuccess, let code,
                  SecRequirementCreateWithString(requirement as CFString, flags, &rule) == errSecSuccess,
                  let rule else { return false }
            // Dynamic identity alone doesn't seal the icon or localized warning
            // the user is relying on. Validate the signed resources as well.
            var bundle: SecStaticCode?
            guard SecCodeCheckValidity(code, flags, rule) == errSecSuccess,
                  SecCodeCopyStaticCode(code, flags, &bundle) == errSecSuccess,
                  let bundle else { return false }
            return SecStaticCodeCheckValidity(bundle, flags, rule) == errSecSuccess
        }.value
        #endif
    }
}

/// One native button press, one sheet and at most one narrowly scoped operation.
/// This type has no default actions (in particular no way to run a process or grant
/// permission). Only the AppKit setup panel supplies real effects.
@MainActor
package final class AccessibilityRepair {
    package struct Command: Equatable, Sendable {
        package let executable = URL(fileURLWithPath: "/usr/bin/tccutil")
        package let arguments = ["reset", "Accessibility", ComputerProtocol.bundleID]
        fileprivate init() {}
    }

    package enum Phase: Equatable, Sendable {
        case ready, checking, confirming, refreshing, waiting, granted, busy, unavailable, failed

        package var canBegin: Bool { self == .ready || self == .failed || self == .busy }
    }

    private let permission: () -> PermissionState
    private let isIdle: () -> Bool
    private let isCurrent: () -> Bool
    private let verify: @MainActor () async -> Bool
    private let confirm: @MainActor () async -> Bool
    private let execute: @MainActor (Command) async -> Bool
    private let requestConsent: () -> Void
    private let changed: (Phase) -> Void
    private var generation = UUID()
    private var running = false
    package private(set) var phase: Phase = .ready

    package init(
        permission: @escaping () -> PermissionState,
        isIdle: @escaping () -> Bool,
        isCurrent: @escaping () -> Bool,
        verify: @escaping @MainActor () async -> Bool,
        confirm: @escaping @MainActor () async -> Bool,
        execute: @escaping @MainActor (Command) async -> Bool,
        requestConsent: @escaping () -> Void,
        changed: @escaping (Phase) -> Void
    ) {
        self.permission = permission
        self.isIdle = isIdle
        self.isCurrent = isCurrent
        self.verify = verify
        self.confirm = confirm
        self.execute = execute
        self.requestConsent = requestConsent
        self.changed = changed
    }

    /// A dismissed, suspended or replaced panel cannot spend an old confirmation,
    /// even if the replacement is another instance of the very same setup step.
    package func invalidate() {
        generation = UUID()
        phase = .ready
    }

    package func observedGrant() {
        generation = UUID()
        if phase != .granted { transition(.granted) }
    }

    @discardableResult
    package func begin() -> Task<Void, Never>? {
        guard !running, phase.canBegin, isCurrent() else { return nil }
        running = true
        let attempt = generation
        transition(.checking)
        return Task { @MainActor in
            defer { running = false }
            guard await eligible(attempt) else { return }
            transition(.confirming)
            guard valid(attempt) else { return }
            let accepted = await confirm()
            guard valid(attempt) else { return }
            guard accepted else { return transition(.ready) }
            transition(.refreshing)
            // Signing and user decisions can both change while the sheet is open.
            // After the final synchronous live check, spawn without another actor hop.
            guard await eligible(attempt) else { return }
            let succeeded = await execute(Command())
            guard valid(attempt) else { return }
            guard succeeded else { return transition(.failed) }
            guard await eligible(attempt, afterRefresh: true) else { return }
            requestConsent()
            // The system prompt may itself take focus. Never turn that into a
            // second reset opportunity when the setup panel reappears.
            guard generation == attempt else { return }
            if permission() == .granted { observedGrant() }
            else { transition(.waiting) }
        }
    }

    private func valid(_ attempt: UUID) -> Bool {
        guard attempt == generation else { return false }
        guard !Task.isCancelled, isCurrent() else {
            transition(.ready)
            return false
        }
        return true
    }

    private func eligible(_ attempt: UUID, afterRefresh: Bool = false) async -> Bool {
        guard valid(attempt) else { return false }
        let signed = await verify()
        guard valid(attempt) else { return false }
        guard signed else { transition(.unavailable); return false }
        guard isIdle() else { transition(afterRefresh ? .waiting : .busy); return false }
        switch permission() {
        case .denied: return true
        case .granted: observedGrant()
        case .restricted, .notDetermined, .unsupported, .unknown: transition(.unavailable)
        }
        return false
    }

    private func transition(_ next: Phase) {
        phase = next
        changed(next)
    }
}
