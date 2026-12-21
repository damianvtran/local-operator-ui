import AppKit
import Foundation
import Testing
@testable import ComputerCore
@testable import LocalOperatorComputer

@Suite("Foreground application activation")
struct AppActivationTests {
    private let target = Target(appId: "com.example.Spreadsheet")

    @Test("Explicit opens reuse the exact installation, without opening a document or substituting another copy")
    func openConfiguration() throws {
        // A metadata-only fixture: never register, activate, or even resolve a user application.
        let fm = FileManager.default
        let url = fm.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).app", isDirectory: true)
        let contents = url.appendingPathComponent("Contents", isDirectory: true)
        try fm.createDirectory(at: contents, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: url) }
        let plist = try PropertyListSerialization.data(fromPropertyList: ["CFBundleIdentifier": target.appId],
                                                       format: .xml, options: 0)
        try plist.write(to: contents.appendingPathComponent("Info.plist"))
        let activation = AccessibilityEngine.Activation(target: target, policy: PolicyEngine(), checkLease: {})
        let config = try activation.launchConfiguration(at: url)
        #expect(config.activates)
        #expect(!config.createsNewApplicationInstance)
        #expect(!config.allowsRunningApplicationSubstitution)
        #expect(!config.promptsUserIfNeeded)
        #expect(config.appleEvent == nil)
        for invalid in [Target(appId: target.appId.lowercased()), Target(appId: target.appId, windowId: "41")] {
            let request = AccessibilityEngine.Activation(target: invalid, policy: PolicyEngine(), checkLease: {})
            #expect(throws: ComputerAPIError.self) { try request.launchConfiguration(at: url) }
        }
    }

    @Test("Foreground alone is not a visible receipt: wait for exposure, then return the first real anchor")
    func firstExposedFrame() async throws {
        let bounds = CGRect(x: 30, y: 50, width: 600, height: 400)
        let window = CursorWindow(pid: 17, id: "41", bounds: bounds)
        let cover = CursorWindow(pid: 18, id: "42", bounds: bounds)
        var samples = 0
        let result = try await AccessibilityEngine.settleActivation {
            samples += 1
            if samples == 1 { return .pending }
            let windows = samples == 2 ? [] : (samples == 3 ? [cover, window] : [window])
            let anchor = CursorAnchor.resolve(pid: 17, frontmostPID: 17, windowID: nil, windowBounds: nil,
                                              point: nil, windows: windows, onDisplay: { _ in true })
            return .foreground(anchor)
        }
        #expect(samples == 4)
        guard case let .foreground(anchor?) = result else {
            Issue.record("Expected an exposed frame")
            return
        }
        #expect(anchor.window == window)
    }

    @Test("A windowless app never fabricates a pointer, and interrupted activation cannot resume")
    func windowlessAndInterrupted() async throws {
        let windowless = try await AccessibilityEngine.settleActivation { .foreground(nil) }
        #expect(windowless == .foreground(nil))
        let leases = LeaseManager()
        let lease = try leases.acquire(sessionId: "activation-test", turnId: nil, workerId: nil, mode: .input,
                                       target: target, ttlSeconds: nil)
        let activation = AccessibilityEngine.Activation(target: target, policy: PolicyEngine()) {
            _ = try leases.validate(leaseId: lease.leaseId, sessionId: lease.sessionId, requiredMode: .input)
        }
        try activation.authorize(secureInput: false)
        _ = leases.interruptByUser(reason: "yield")
        #expect(throws: LeaseError.userInterrupted(reason: "yield")) { try activation.authorize(secureInput: false) }
    }

    @Test("Dispatch refuses live Secure Input, consent sheets and forbidden apps before activation")
    func dispatchPolicy() async throws {
        let activation = AccessibilityEngine.Activation(target: target, policy: PolicyEngine(), checkLease: {})
        try activation.authorize(secureInput: false)
        do {
            try activation.authorize(secureInput: true)
            Issue.record("Secure Input must be sampled again at dispatch")
        } catch let error as ComputerAPIError {
            #expect(error.code == "secure_input_active")
        }
        // Sensitive System Settings panes and OS consent agent sheets MUST refuse activation,
        // while normal apps viewing documents titled "Enter your password" are NOT falsely blocked.
        try activation.authorize(title: "Enter your password", secureInput: false)
        let settingsActivation = AccessibilityEngine.Activation(
            target: Target(appId: "com.apple.systempreferences"),
            policy: PolicyEngine(),
            checkLease: {}
        )
        #expect(throws: ComputerAPIError.self) {
            try settingsActivation.authorize(title: "Privacy & Security", secureInput: false)
        }
        let consentAgentActivation = AccessibilityEngine.Activation(
            target: Target(appId: "com.apple.coreservices.uiagent"),
            policy: PolicyEngine(),
            checkLease: {}
        )
        #expect(throws: ComputerAPIError.self) {
            try consentAgentActivation.authorize(title: "Enter your password", secureInput: false)
        }
        let engine = AccessibilityEngine(policy: PolicyEngine(), diffEngine: AXDiffEngine())
        let denied = Target(appId: ComputerProtocol.bundleID)
        for operation in [AppsOperation.focus, .launch] {
            do {
                if operation == .launch { _ = try await engine.launchApp(target: denied) }
                else { _ = try await engine.focusApp(target: denied) }
                Issue.record("Expected protected target denial")
            } catch let error as ComputerAPIError {
                #expect(error.code == "policy_denied")
            }
        }
    }

    @Test("Launch rechecks both the foreground process and secure input immediately before dispatch")
    func renewedForegroundPolicy() throws {
        typealias Source = AccessibilityEngine.Activation.Foreground
        let from = Source(pid: 11, bundleId: "com.example.Editor")
        let action = AccessibilityEngine.Activation(target: target, policy: PolicyEngine(), checkLease: {})
        func authorize(_ source: Source, _ current: Source?, title: String? = nil,
                       secure: Bool = false, focused: Bool = false) throws {
            try action.authorizeDispatch(from: source, current: current, sourceTitle: title,
                                         targetTitle: nil, focusedSecure: focused, secureInput: secure)
        }
        try authorize(from, from)
        let protected = Source(pid: 12, bundleId: ComputerProtocol.bundleID)
        #expect(throws: ComputerAPIError.self) { try authorize(from, nil) }
        #expect(throws: ComputerAPIError.self) { try authorize(from, Source(pid: 13, bundleId: from.bundleId)) }
        #expect(throws: ComputerAPIError.self) { try authorize(from, protected) }
        #expect(throws: ComputerAPIError.self) { try authorize(protected, protected) }
        let consentAgent = Source(pid: 14, bundleId: "com.apple.coreservices.uiagent")
        let sensitiveSettings = Source(pid: 15, bundleId: "com.apple.systempreferences")
        #expect(throws: ComputerAPIError.self) { try authorize(consentAgent, consentAgent, title: "Enter your password") }
        #expect(throws: ComputerAPIError.self) { try authorize(sensitiveSettings, sensitiveSettings, title: "Privacy & Security") }
        #expect(throws: ComputerAPIError.self) { try authorize(from, from, secure: true) }
        #expect(throws: ComputerAPIError.self) { try authorize(from, from, focused: true) }
    }

    @Test("Only desktop input leases may show an immediate pointer; failed and interrupted intents yield")
    @MainActor
    func desktopActivationIntent() throws {
        let overlay = AgentCursorOverlay(isHeadless: true)
        let manager = LeaseManager()
        manager.setRevocationHandler { _, _ in overlay.hideImmediately() }
        let origin = CGPoint(x: 940, y: 64)
        func start(_ mode: LeaseMode, _ scope: CursorScope) throws -> LeaseInfo {
            try manager.acquire(sessionId: "fixture", turnId: nil, workerId: nil, mode: mode,
                target: mode == .background ? Target(appId: target.appId, windowId: "41") : target,
                ttlSeconds: nil, cursorScope: scope, backgroundPID: mode == .background ? 42 : nil)
        }
        func show(_ lease: LeaseInfo) -> (@Sendable () -> Void)? {
            overlay.showActivationIntent(lease: lease, manager: manager, origin: origin, label: "Open spreadsheet")
        }
        for (mode, scope) in [(LeaseMode.input, CursorScope.app), (.background, .desktop), (.stream, .desktop)] {
            let lease = try start(mode, scope)
            #expect(show(lease) == nil && !overlay.snapshot.visible)
            _ = manager.interruptByUser(reason: "yield")
        }
        let lease = try start(.input, .desktop)
        let failed = try #require(show(lease))
        #expect(overlay.snapshot.mode == .pointer && overlay.snapshot.cgPoint == origin)
        #expect(overlay.snapshot.visible && overlay.snapshot.label == "Open spreadsheet")
        failed()
        #expect(!overlay.snapshot.visible)
        let finished = try #require(show(lease))
        let window = CursorWindow(pid: 17, id: "41", bounds: CGRect(x: 30, y: 50, width: 600, height: 400))
        let anchor = try #require(CursorAnchor.resolve(pid: 17, frontmostPID: 17, windowID: nil,
            windowBounds: nil, point: nil, windows: [window], onDisplay: { _ in true }))
        overlay.showAction(mode: .hover, at: anchor.point, label: "Open spreadsheet", scope: .desktop,
                           target: target, anchor: anchor)
        finished()
        #expect(overlay.snapshot.mode == .hover && overlay.snapshot.cgPoint == anchor.point)
        _ = manager.interruptByUser(reason: "yield")
        #expect(!overlay.snapshot.visible && show(lease) == nil)
    }

    @Test("Launch and pinned focus return only the foreground owner; other instances and wrong pins fail")
    func targetedReceipts() throws {
        let window = WindowInfo(windowId: "41", title: "", bounds: Rect(x: 0, y: 0, width: 640, height: 480),
                                focused: true, minimized: false)
        let sibling = AppInfo(appId: target.appId, name: "Other", pid: 18, frontmost: false, windows: [])
        let owner = AppInfo(appId: target.appId, name: "Sheet", pid: 17, frontmost: true, windows: [window])
        let snapshot = AppsResult(apps: [sibling, owner], focusedWindowId: window.windowId)
        let expected = AppsResult(apps: [owner], focusedWindowId: window.windowId)
        for request in [target, Target(appId: target.appId, windowId: "41")] {
            let action = AccessibilityEngine.Activation(target: request, policy: PolicyEngine(), checkLease: {})
            #expect(try action.receipt(snapshot, pid: 17) == expected)
            #expect(throws: ComputerAPIError.self) { try action.receipt(snapshot, pid: 18) }
        }
        for invalid in [Target(appId: "com.example.Other"), Target(appId: target.appId, windowId: "42")] {
            let action = AccessibilityEngine.Activation(target: invalid, policy: PolicyEngine(), checkLease: {})
            #expect(throws: ComputerAPIError.self) { try action.receipt(snapshot, pid: 17) }
        }
    }

    @Test("Status reports Secure Input as a Boolean; legacy missing keys still round-trip")
    func statusCompatibility() throws {
        for value in [nil, true, false] as [Bool?] {
            let result = StatusResult(permissions: PermissionsStatus(accessibility: .unknown, screenRecording: .unknown,
                                                                      microphone: .unknown, input: .unknown),
                                      frontmostAppId: target.appId, secureInput: value, displays: [],
                                      activeLease: nil, listening: false, captureTier: 0)
            let data = try JSONEncoder().encode(result)
            let fields = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
            #expect(fields.keys.contains("secure_input") == (value != nil))
            #expect(fields["secure_input"] as? Bool == value)
            #expect(try JSONDecoder().decode(StatusResult.self, from: data) == result)
        }
    }
}
