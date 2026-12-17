import Foundation
import Security
import Testing
@testable import ComputerCore

/// No app, process launcher, System Settings or permission APIs in this fixture.
/// Mutations at each suspension point reproduce changes while a sheet is open,
/// while signing is being checked and while the utility is running.
@MainActor
private final class FakeSetup {
    var permission = PermissionState.denied
    var signed = true
    var idle = true
    var visible = true
    var accepted = false
    var succeeds = true
    var commands: [AccessibilityRepair.Command] = []
    var confirmations = 0
    var verifications = 0
    var prompts = 0
    var changes: [AccessibilityRepair.Phase] = []
    var onVerify: (FakeSetup) -> Void = { _ in }
    var onConfirm: (FakeSetup) -> Void = { _ in }
    var onExecute: (FakeSetup) -> Void = { _ in }

    lazy var flow = makeFlow()

    private func makeFlow() -> AccessibilityRepair {
        AccessibilityRepair(
            permission: { [unowned self] in permission },
            isIdle: { [unowned self] in idle },
            isCurrent: { [unowned self] in visible },
            verify: { [unowned self] in
                verifications += 1
                onVerify(self)
                return signed
            },
            confirm: { [unowned self] in
                confirmations += 1
                onConfirm(self)
                return accepted
            },
            execute: { [unowned self] command in
                commands.append(command)
                onExecute(self)
                return succeeds
            },
            requestConsent: { [unowned self] in prompts += 1 },
            changed: { [unowned self] in changes.append($0) }
        )
    }
}

@MainActor
@Suite("Human-confirmed Accessibility repair")
struct AccessibilityRepairTests {
    @Test("Developer ID rule compiles, excludes the test process and does not alter protocol defaults")
    func signedAppOnly() async {
        var rule: SecRequirement?
        #expect(SecRequirementCreateWithString(ComputerIdentity.requirement as CFString, SecCSFlags(rawValue: 0), &rule) == errSecSuccess)
        #expect(ComputerIdentity.requirement.contains("SHA2U6KT7V"))
        #expect(ComputerIdentity.requirement.contains("identifier \"com.local-operator.computer\""))
        #expect(await ComputerIdentity.verified() == false)
        #expect(!ComputerProtocol.defaultCapabilities.contains("accessibility_repair"))
    }

    @Test("Only explicit denial is eligible", arguments: [PermissionState.granted, .restricted, .unknown, .unsupported, .notDetermined])
    func noConsentForOtherStates(_ permission: PermissionState) async {
        let setup = FakeSetup()
        setup.permission = permission
        setup.accepted = true
        await setup.flow.begin()?.value
        #expect(setup.confirmations == 0 && setup.commands.isEmpty && setup.prompts == 0)
        #expect(setup.flow.phase == (permission == .granted ? .granted : .unavailable))
    }

    @Test("Busy or mismatched helpers never show confirmation")
    func notEligible() async {
        for busy in [true, false] {
            let setup = FakeSetup()
            setup.idle = !busy
            setup.signed = busy
            setup.accepted = true
            await setup.flow.begin()?.value
            #expect(setup.flow.phase == (busy ? .busy : .unavailable))
            #expect(setup.confirmations == 0 && setup.commands.isEmpty && setup.prompts == 0)
        }
    }

    @Test("Cancel and duplicate clicks cannot spend a confirmation")
    func cancel() async {
        let setup = FakeSetup()
        #expect(setup.commands.isEmpty && setup.prompts == 0 && setup.confirmations == 0)
        setup.onConfirm = { current in
            #expect(current.flow.begin() == nil)
            #expect(current.commands.isEmpty && current.prompts == 0)
        }
        let first = setup.flow.begin()
        #expect(setup.flow.begin() == nil)
        await first?.value
        #expect(setup.confirmations == 1 && setup.commands.isEmpty && setup.prompts == 0)
        #expect(setup.flow.phase == .ready)
    }

    @Test("A stale, closed, busy, restricted or re-signed panel invalidates a positive response")
    func stale() async {
        let changes: [(FakeSetup) -> Void] = [
            { $0.flow.invalidate() }, { $0.visible = false }, { $0.idle = false },
            { $0.permission = .restricted }, { $0.signed = false },
        ]
        for change in changes {
            let setup = FakeSetup()
            setup.accepted = true
            setup.onConfirm = change
            await setup.flow.begin()?.value
            #expect(setup.confirmations == 1 && setup.commands.isEmpty && setup.prompts == 0)
        }
    }

    @Test("Grant arriving during the final signature check prevents execution")
    func newGrant() async {
        let setup = FakeSetup()
        setup.accepted = true
        setup.onVerify = { if $0.verifications == 2 { $0.permission = .granted } }
        await setup.flow.begin()?.value
        #expect(setup.confirmations == 1 && setup.commands.isEmpty && setup.prompts == 0)
        #expect(setup.flow.phase == .granted)
    }

    @Test("Failure never prompts or loops; retry requires another confirmation")
    func failure() async {
        let setup = FakeSetup()
        setup.accepted = true
        setup.succeeds = false
        await setup.flow.begin()?.value
        #expect(setup.flow.phase == .failed && setup.prompts == 0 && setup.commands.count == 1)
        setup.accepted = false
        await setup.flow.begin()?.value
        #expect(setup.confirmations == 2 && setup.commands.count == 1 && setup.prompts == 0)
        setup.accepted = true
        setup.succeeds = true
        await setup.flow.begin()?.value
        #expect(setup.confirmations == 3 && setup.commands.count == 2 && setup.prompts == 1)
    }

    @Test("A completed operation cannot prompt into another flow, a busy helper or a new grant")
    func noLatePrompt() async {
        let changes: [(FakeSetup) -> Void] = [
            { $0.flow.invalidate() }, { $0.idle = false }, { $0.signed = false },
            { $0.permission = .granted }, { $0.permission = .restricted },
        ]
        for change in changes {
            let setup = FakeSetup()
            setup.accepted = true
            setup.onExecute = change
            await setup.flow.begin()?.value
            #expect(setup.commands.count == 1 && setup.prompts == 0)
        }
    }

    @Test("A busy helper after a successful refresh cannot immediately reset again")
    func busyAfterRefresh() async {
        let setup = FakeSetup()
        setup.accepted = true
        setup.onExecute = { $0.idle = false }
        await setup.flow.begin()?.value
        #expect(setup.prompts == 0 && setup.flow.phase == .waiting)
        setup.idle = true
        #expect(setup.flow.begin() == nil && setup.commands.count == 1)
    }

    @Test("One exact command, one consent request, waiting until live preflight grants")
    func oneShot() async throws {
        let setup = FakeSetup()
        setup.accepted = true
        setup.onExecute = { current in
            #expect(current.confirmations == 1 && current.prompts == 0)
            #expect(current.flow.begin() == nil)
        }
        await setup.flow.begin()?.value
        let command = try #require(setup.commands.first)
        #expect(command.executable.path == "/usr/bin/tccutil")
        #expect(command.arguments == ["reset", "Accessibility", "com.local-operator.computer"])
        #expect(setup.commands.count == 1 && setup.prompts == 1)
        #expect(setup.changes == [.checking, .confirming, .refreshing, .waiting])
        #expect(setup.flow.begin() == nil)
        setup.permission = .granted
        setup.flow.observedGrant()
        #expect(setup.flow.phase == .granted && setup.flow.begin() == nil)
        #expect(setup.commands.count == 1 && setup.prompts == 1)
    }
}
