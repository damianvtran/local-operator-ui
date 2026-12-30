import CoreGraphics
import Foundation
import Testing
@testable import ComputerCore
@testable import LocalOperatorComputer

/// Locks + records the held Secure Input key so tests can simulate the system key state.
private final class HeldKeySimulator: @unchecked Sendable {
    private let lock = NSLock()
    private var log: [String] = []
    private var down = false
    private var keyDowns = 0
    private var keyUps = 0
    private var accepted: Bool
    private var released: Bool

    init(acceptsHold: Bool = true, acceptsRelease: Bool = true) {
        self.accepted = acceptsHold
        self.released = acceptsRelease
    }

    var isDown: Bool { lock.withLock { down } }
    var keyDownCount: Int { lock.withLock { keyDowns } }
    var keyUpCount: Int { lock.withLock { keyUps } }
    var entries: [String] { lock.withLock { log } }

    func hold(_ event: CGEvent) {
        let isDown = event.type == .flagsChanged && event.flags.contains(.maskShift)
        lock.withLock {
            if isDown {
                keyDowns += 1
                log.append("held-down")
                if accepted { down = true }
            } else {
                keyUps += 1
                log.append("held-up")
                if released { down = false }
            }
        }
    }

    func note(_ entry: String) {
        lock.withLock { log.append(entry) }
    }
}

private final class EventLog: @unchecked Sendable {
    private let lock = NSLock()
    private var events: [CGEvent] = []

    var count: Int { lock.withLock { events.count } }
    func append(_ event: CGEvent) { lock.withLock { events.append(event) } }
}

@Suite("Secure Event Input: activation, observation and keyboard borrow")
struct SecureInputTests {
    private let slack = Target(appId: "com.tinyspeck.slackmacgap")
    private let textEdit = Target(appId: "com.apple.TextEdit", windowId: "w1")

    private func denyCode(_ decision: PolicyDecision) -> String? {
        if case let .deny(code, _) = decision { return code }
        return nil
    }

    // MARK: - Policy

    @Test("Control access ignores Secure Event Input while every protected-surface rule still denies")
    func controlAccessPolicy() {
        let policy = PolicyEngine()

        // Ordinary apps are allowed for non-typing control (activation, window management).
        #expect(policy.evaluateControlAccess(bundleId: "com.tinyspeck.slackmacgap") == .allow)
        #expect(policy.evaluateControlAccess(target: slack) == .allow)

        // Hard deny-list still denies.
        #expect(denyCode(policy.evaluateControlAccess(bundleId: "com.apple.SecurityAgent")) == "policy_denied")

        // User blocklist still denies.
        let blocked = PolicyEngine(userConfig: UserPolicyConfig(blockedApps: ["com.tinyspeck.slackmacgap"]))
        #expect(denyCode(blocked.evaluateControlAccess(target: slack)) == "policy_denied")

        // Sensitive or unverified System Settings panes still deny; an ordinary verified pane allows.
        #expect(denyCode(policy.evaluateControlAccess(bundleId: "com.apple.systempreferences", windowTitle: "Privacy & Security")) == "policy_denied")
        #expect(policy.evaluateControlAccess(
            bundleId: "com.apple.systempreferences",
            windowTitle: "Privacy & Security",
            paneIdentifier: "com.apple.settings.appearance"
        ) == .allow)
        #expect(denyCode(policy.evaluateControlAccess(
            bundleId: "com.apple.systempreferences",
            windowTitle: "Appearance",
            paneIdentifier: "com.apple.settings.privacyAndSecurity"
        )) == "policy_denied")

        // OS consent sheets still deny.
        #expect(denyCode(policy.evaluateControlAccess(bundleId: "com.apple.coreservices.uiagent", windowTitle: "Enter your password")) == "policy_denied")
    }

    @Test("Observation is never Secure-Event-Input gated while the input policy primitive still fails closed")
    func observationNotSecureInputGated() {
        let policy = PolicyEngine()
        #expect(policy.evaluateVisualObservation(bundleId: "com.apple.Safari", secureInputActive: true) == .allow)
        #expect(policy.evaluateDisplayVisualObservation(secureInputActive: true) == .allow)
        #expect(policy.evaluateAppAccess(bundleId: "com.apple.Safari", secureInputActive: true) == .allow)

        // Protected surfaces stay denied for observation too.
        #expect(denyCode(policy.evaluateVisualObservation(bundleId: "com.apple.SecurityAgent", secureInputActive: true)) == "policy_denied")

        // The input primitive keeps its fail-closed Secure Event Input denial for callers that ask.
        #expect(denyCode(policy.evaluateInput(bundleId: "com.apple.TextEdit", secureInputActive: true)) == "secure_input_active")
    }

    @Test("App activation policy ignores Secure Event Input, allows ordinary apps and denies blocked apps")
    func activationIgnoresSecureInput() throws {
        let activation = AccessibilityEngine.Activation(target: slack, policy: PolicyEngine(), checkLease: {})
        // No Secure Event Input input to the activation gate at all: activation always authorizes
        // when the protected-surface rules allow the target.
        try activation.authorize()
        try activation.authorize(title: "Enter your password")

        let blocked = AccessibilityEngine.Activation(
            target: slack,
            policy: PolicyEngine(userConfig: UserPolicyConfig(blockedApps: ["com.tinyspeck.slackmacgap"])),
            checkLease: {}
        )
        do {
            try blocked.authorize()
            Issue.record("Expected a user-blocked app to stay denied")
        } catch let error as ComputerAPIError {
            #expect(error.httpStatus == 403)
            #expect(error.code == "policy_denied")
        }

        let hardDenied = AccessibilityEngine.Activation(
            target: Target(appId: "com.apple.SecurityAgent"),
            policy: PolicyEngine(),
            checkLease: {}
        )
        do {
            try hardDenied.authorize()
            Issue.record("Expected a hard-denied surface to stay denied")
        } catch let error as ComputerAPIError {
            #expect(error.httpStatus == 403)
            #expect(error.code == "policy_denied")
        }

        // A protected foreground surface (consent agent) still refuses the dispatch; an
        // ordinary foreground authorizes regardless of Secure Event Input.
        let from = AccessibilityEngine.Activation.Foreground(pid: 11, bundleId: "com.example.Editor")
        try activation.authorizeDispatch(from: from, current: from, sourceTitle: "Draft", targetTitle: nil)
        let consent = AccessibilityEngine.Activation.Foreground(pid: 14, bundleId: "com.apple.coreservices.uiagent")
        do {
            try activation.authorizeDispatch(from: consent, current: consent, sourceTitle: "Enter your password", targetTitle: nil)
            Issue.record("Expected a consent sheet foreground to stay denied")
        } catch let error as ComputerAPIError {
            #expect(error.httpStatus == 403)
            #expect(error.code == "policy_denied")
        }
    }

    // MARK: - SecureInputFocus borrow primitive

    private func makeFocus(_ sim: HeldKeySimulator, active: @escaping @Sendable () -> Bool = { true },
                           source: @escaping @Sendable () -> CGEventSource? = { CGEventSource(stateID: .combinedSessionState) },
                           destination: @escaping @Sendable () -> pid_t? = { 4242 }) -> SecureInputFocus {
        SecureInputFocus(dependencies: .init(
            isActive: active,
            destinationPID: destination,
            makeEventSource: source,
            postHeldKey: { sim.hold($0) },
            heldKeyIsDown: { sim.isDown },
            settleNanoseconds: 0
        ))
    }

    @Test("Secure Input off returns a no-op handle and posts nothing")
    func borrowNoOpWhenSecureInputOff() async throws {
        let sim = HeldKeySimulator()
        let focus = makeFocus(sim, active: { false })
        let held = try await focus.acquire()
        #expect(held.destinationPID == nil)
        #expect(sim.entries.isEmpty)
        try held.release()
        #expect(sim.entries.isEmpty)
    }

    @Test("Secure Input on holds the neutral key, exposes the destination and releases it")
    func borrowHoldsAndReleasesKey() async throws {
        let sim = HeldKeySimulator()
        let held = try await makeFocus(sim).acquire()
        #expect(held.destinationPID == 4242)
        #expect(sim.isDown)
        #expect(sim.keyDownCount == 1)
        #expect(sim.entries == ["held-down"])

        try held.release()
        #expect(!sim.isDown)
        #expect(sim.keyUpCount == 1)
        #expect(sim.entries == ["held-down", "held-up"])
    }

    @Test("Borrow failures are immediate structured secure_input_active errors")
    func borrowFailuresAreImmediateAndStructured() async throws {
        // Held key never registers in the secure input context.
        let unregistered = HeldKeySimulator(acceptsHold: false)
        await #expect {
            _ = try await makeFocus(unregistered).acquire()
        } throws: { error in
            let err = error as? ComputerAPIError
            return err?.httpStatus == 403
                && err?.code == "secure_input_active"
                && err?.message.contains("Could not acquire keyboard focus for Secure Input") == true
        }
        // A best-effort key-up is posted so nothing is left stuck.
        #expect(unregistered.keyUpCount == 1)

        // No keyboard destination could be identified.
        let sim = HeldKeySimulator()
        await #expect {
            _ = try await makeFocus(sim, destination: { nil }).acquire()
        } throws: { error in
            (error as? ComputerAPIError)?.code == "secure_input_active"
                && (error as? ComputerAPIError)?.message.contains("Could not identify the keyboard destination for Secure Input") == true
        }

        // No event source could be created.
        await #expect {
            _ = try await makeFocus(sim, source: { nil }).acquire()
        } throws: { error in
            (error as? ComputerAPIError)?.code == "secure_input_active"
                && (error as? ComputerAPIError)?.message.contains("Could not create a keyboard event source for Secure Input") == true
        }

        // The held key cannot be released.
        let stuck = HeldKeySimulator(acceptsRelease: false)
        let held = try await makeFocus(stuck).acquire()
        #expect(throws: ComputerAPIError.self) { try held.release() }
    }

    // MARK: - InputEngine keyboard path

    private func makeInput(
        sim: HeldKeySimulator,
        payload: EventLog,
        focus: SecureInputFocus
    ) throws -> (InputEngine, InputEngine.InputDestination, LeaseInfo) {
        let policy = PolicyEngine()
        let leaseManager = LeaseManager()
        let focusEpoch = FocusEpochTracker()
        let lease = try leaseManager.acquire(
            sessionId: "sess_sei",
            turnId: "turn_1",
            workerId: nil,
            mode: .input,
            target: textEdit,
            ttlSeconds: 30,
            cursorScope: .app
        )
        let input = InputEngine(
            policy: policy,
            leaseManager: leaseManager,
            axEngine: AccessibilityEngine(policy: policy, diffEngine: AXDiffEngine(), focusEpoch: focusEpoch),
            captureEngine: ScreenCaptureEngine(policy: policy, focusEpoch: focusEpoch),
            physicalMonitor: PhysicalInputMonitor(),
            focusEpoch: focusEpoch,
            destinationDiagnoser: { _, _ in .valid(anchor: nil, windowBounds: Rect(x: 0, y: 0, width: 1440, height: 900)) },
            eventPoster: { event in
                sim.note("payload")
                payload.append(event)
            },
            secureInputFocus: focus
        )
        return (input, InputEngine.InputDestination(lease: lease, target: textEdit), lease)
    }

    @Test("Typing under Secure Input borrows keyboard focus, posts the payload, then releases")
    func typingUnderSecureInputBorrowsFocus() async throws {
        let sim = HeldKeySimulator()
        let payload = EventLog()
        let (input, dest, _) = try makeInput(sim: sim, payload: payload, focus: makeFocus(sim))
        try await input.performKeyboardAction(input: dest, action: .type(observationId: nil, text: "hi"))

        #expect(sim.keyDownCount == 1)
        #expect(sim.keyUpCount == 1)
        #expect(!sim.isDown)
        #expect(payload.count >= 2, "Unicode key-down and key-up must be posted under the borrow")
        let entries = sim.entries
        #expect(entries.first == "held-down")
        #expect(entries.last == "held-up")
        #expect(entries.filter { $0 == "payload" }.count == payload.count)
    }

    @Test("Typing under Secure Input fails fast with no payload when the borrow cannot be acquired")
    func typingUnderSecureInputFailsFastWhenBorrowFails() async throws {
        let sim = HeldKeySimulator(acceptsHold: false)
        let payload = EventLog()
        let (input, dest, _) = try makeInput(sim: sim, payload: payload, focus: makeFocus(sim))
        do {
            try await input.performKeyboardAction(input: dest, action: .type(observationId: nil, text: "hunter2"))
            Issue.record("Expected an immediate secure_input_active error")
        } catch let error as ComputerAPIError {
            #expect(error.httpStatus == 403)
            #expect(error.code == "secure_input_active")
            #expect(error.message.contains("Could not acquire keyboard focus for Secure Input"))
        }
        #expect(payload.count == 0, "No keystroke may be posted when focus could not be borrowed")
        #expect(sim.keyDownCount == 1)
        #expect(sim.keyUpCount == 1)
        #expect(!sim.isDown)
    }

    @Test("Key presses under Secure Input use the same borrow")
    func keyPressUnderSecureInputBorrowsFocus() async throws {
        let sim = HeldKeySimulator()
        let payload = EventLog()
        let (input, dest, _) = try makeInput(sim: sim, payload: payload, focus: makeFocus(sim))
        try await input.performKeyboardAction(input: dest, action: .key(observationId: nil, keys: ["a"], phase: .press))
        #expect(sim.keyDownCount == 1)
        #expect(sim.keyUpCount == 1)
        #expect(payload.count >= 2)
        #expect(sim.entries.first == "held-down")
        #expect(sim.entries.last == "held-up")
    }
}
