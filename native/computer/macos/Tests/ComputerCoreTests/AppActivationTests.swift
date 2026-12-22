import AppKit
import Foundation
import os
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

        // Direct-activation fallback also allows the exact target PID already becoming frontmost,
        // while still rejecting unrelated processes, sibling PIDs, and Secure Input.
        let targetFg = Source(pid: 99, bundleId: target.appId)
        try action.authorizeDispatch(from: from, current: targetFg, sourceTitle: nil, targetTitle: nil,
                                     allowPendingTargetWindow: true, allowTargetForeground: targetFg,
                                     focusedSecure: false, secureInput: false)
        #expect(throws: ComputerAPIError.self) {
            try action.authorizeDispatch(from: from, current: Source(pid: 100, bundleId: target.appId),
                                         sourceTitle: nil, targetTitle: nil, allowPendingTargetWindow: true,
                                         allowTargetForeground: targetFg, focusedSecure: false, secureInput: false)
        }
        #expect(throws: ComputerAPIError.self) {
            try action.authorizeDispatch(from: from, current: targetFg, sourceTitle: nil, targetTitle: nil,
                                         allowPendingTargetWindow: true, allowTargetForeground: targetFg,
                                         focusedSecure: true, secureInput: false)
        }
        #expect(throws: ComputerAPIError.self) {
            try action.authorizeDispatch(from: from, current: targetFg, sourceTitle: nil, targetTitle: nil,
                                         allowPendingTargetWindow: true, allowTargetForeground: targetFg,
                                         focusedSecure: false, secureInput: true)
        }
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

    @Test("Launch URL resolution skips non-.app inner bundles (e.g. Steam.AppBundle/Steam) and verifies exact bundle ID")
    func resolveLaunchBundleURLForInnerBundles() {
        let steamId = "com.valvesoftware.steam"
        let innerBundle = URL(fileURLWithPath: "/Users/example/Library/Application Support/Steam/Steam.AppBundle/Steam")
        let installedApp = URL(fileURLWithPath: "/Applications/Steam.app")
        let wrongCaseApp = URL(fileURLWithPath: "/Applications/Other.app")

        // Inner running binary without `.app` suffix must fall back to installed `.app` URL.
        let resolved = AccessibilityEngine.Activation.resolveLaunchBundleURL(
            targetAppId: steamId,
            existingBundleURL: innerBundle,
            installedBundleURL: installedApp,
            bundleIdentifierOf: { url in
                if url == innerBundle || url == installedApp { return steamId }
                if url == wrongCaseApp { return "com.valvesoftware.STEAM" }
                return nil
            }
        )
        #expect(resolved == installedApp)

        // When existing IS a `.app` bundle with exact matching bundle ID, prefer existing.
        let customCopy = URL(fileURLWithPath: "/Users/example/Applications/Steam.app")
        let preferExisting = AccessibilityEngine.Activation.resolveLaunchBundleURL(
            targetAppId: steamId,
            existingBundleURL: customCopy,
            installedBundleURL: installedApp,
            bundleIdentifierOf: { _ in steamId }
        )
        #expect(preferExisting == customCopy)

        // Case-mismatched or wrong-bundle `.app` URLs are strictly rejected.
        let rejected = AccessibilityEngine.Activation.resolveLaunchBundleURL(
            targetAppId: steamId,
            existingBundleURL: innerBundle,
            installedBundleURL: wrongCaseApp,
            bundleIdentifierOf: { url in url == wrongCaseApp ? "com.valvesoftware.STEAM" : nil }
        )
        #expect(rejected == nil)
    }

    @Test("Cold launch follows same-bundle bootstrapper PID handoff and strictly refuses wrong-bundle or pinned handoffs")
    func sameBundleBootstrapperHandoff() {
        typealias Candidate = AccessibilityEngine.Activation.ProcessCandidate
        let steamTarget = Target(appId: "com.valvesoftware.steam")
        let activation = AccessibilityEngine.Activation(target: steamTarget, policy: PolicyEngine(), checkLease: {})

        let bootstrapper = Candidate(pid: 100, bundleId: "com.valvesoftware.steam", isTerminated: false)
        let exitedBootstrapper = Candidate(pid: 100, bundleId: "com.valvesoftware.steam", isTerminated: true)
        let innerSteam = Candidate(pid: 200, bundleId: "com.valvesoftware.steam", isTerminated: false)
        let wrongCase = Candidate(pid: 201, bundleId: "com.valvesoftware.STEAM", isTerminated: false)
        let otherApp = Candidate(pid: 202, bundleId: "com.apple.Finder", isTerminated: false)

        // 1. Spawned inner process with exact same bundle ID becomes frontmost -> hand off to PID 200.
        #expect(activation.evaluateHandoff(
            current: bootstrapper,
            frontmost: innerSteam,
            runningMatch: nil,
            allowSameBundleHandoff: true
        ) == .handoff(pid: 200))

        // 2. Bootstrapper exits after spawning inner Steam -> hand off to runningMatch PID 200.
        #expect(activation.evaluateHandoff(
            current: exitedBootstrapper,
            frontmost: otherApp,
            runningMatch: innerSteam,
            allowSameBundleHandoff: true
        ) == .handoff(pid: 200))

        // 3. Bootstrapper just exited and child hasn't registered yet -> wait within cold-launch settle window.
        #expect(activation.evaluateHandoff(
            current: exitedBootstrapper,
            frontmost: otherApp,
            runningMatch: nil,
            allowSameBundleHandoff: true
        ) == .waitForReplacement)

        // 4. Different or case-mismatched bundle ID NEVER qualifies for handoff.
        #expect(activation.evaluateHandoff(
            current: bootstrapper,
            frontmost: wrongCase,
            runningMatch: wrongCase,
            allowSameBundleHandoff: true
        ) == .keepCurrent)
        #expect(activation.evaluateHandoff(
            current: exitedBootstrapper,
            frontmost: wrongCase,
            runningMatch: wrongCase,
            allowSameBundleHandoff: true
        ) == .waitForReplacement)

        // 5. Disabled handoff (focus / existing app) or pinned window NEVER hands off.
        #expect(activation.evaluateHandoff(
            current: exitedBootstrapper,
            frontmost: innerSteam,
            runningMatch: innerSteam,
            allowSameBundleHandoff: false
        ) == .stale)
        let pinnedActivation = AccessibilityEngine.Activation(
            target: Target(appId: "com.valvesoftware.steam", windowId: "99"),
            policy: PolicyEngine(),
            checkLease: {}
        )
        #expect(pinnedActivation.evaluateHandoff(
            current: bootstrapper,
            frontmost: innerSteam,
            runningMatch: innerSteam,
            allowSameBundleHandoff: true
        ) == .keepCurrent)
        #expect(pinnedActivation.evaluateHandoff(
            current: exitedBootstrapper,
            frontmost: innerSteam,
            runningMatch: innerSteam,
            allowSameBundleHandoff: true
        ) == .stale)
    }

    @Test("Cold-launch settle budget allows 1.5s while exiting immediately on the first exposed frame")
    func coldLaunchSettleExitsImmediatelyOnExposedFrame() async throws {
        #expect(AccessibilityEngine.coldLaunchSettleTimeout == .milliseconds(1_500))
        let bounds = CGRect(x: 40, y: 60, width: 800, height: 600)
        let win = CursorWindow(pid: 42, id: "100", bounds: bounds)
        var calls = 0
        let start = ContinuousClock.now
        let frame = try await AccessibilityEngine.settleActivation(timeout: AccessibilityEngine.coldLaunchSettleTimeout) {
            calls += 1
            if calls < 2 { return .pending }
            let anchor = CursorAnchor.resolve(pid: 42, frontmostPID: 42, windowID: nil, windowBounds: nil,
                                              point: nil, windows: [win], onDisplay: { _ in true })
            return .foreground(anchor)
        }
        let elapsed = ContinuousClock.now - start
        #expect(calls == 2)
        #expect(elapsed < .milliseconds(500))
        guard case .foreground(.some) = frame else {
            Issue.record("Expected exposed anchor")
            return
        }
    }

    @Test("HTTPServer maps unexpected OS NSError to 500 internal_error and DecodingError to 400 invalid_params")
    func httpServerClassifiesRuntimeVsDecodingErrors() async throws {
        let urlSession = URLSession(configuration: .ephemeral)
        defer { urlSession.invalidateAndCancel() }

        func invokeApps(throwing error: any Error) async throws -> (Int, String) {
            let server = ComputerHTTPServer(
                instanceId: "inst-err-cls",
                sessionKey: "k-err-cls",
                controlKey: "c-err-cls",
                handler: MockActivationErrorHandler(errorToThrow: error)
            )
            let port = try await server.start()
            defer { server.stop() }
            var req = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/apps")!)
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.setValue("k-err-cls", forHTTPHeaderField: ComputerProtocol.keyHeader)
            req.setValue("inst-err-cls", forHTTPHeaderField: ComputerProtocol.instanceHeader)
            req.httpBody = Data("""
            {"proto":1,"request_id":"req-err-1","invocation_source":"agent_tool","session_id":"s1","turn_id":null,"worker_id":null,"lease_id":null,"params":{"operation":"list"}}
            """.utf8)
            let (data, resp) = try await urlSession.data(for: req)
            let decoded = try JSONDecoder().decode(ErrorEnvelope.self, from: data)
            return ((resp as! HTTPURLResponse).statusCode, decoded.error.code)
        }

        let lsError = NSError(
            domain: NSOSStatusErrorDomain,
            code: -10810,
            userInfo: [NSLocalizedDescriptionKey: "LaunchServices openApplication failed"]
        )
        let (osStatus, osCode) = try await invokeApps(throwing: lsError)
        #expect(osStatus == 500)
        #expect(osCode == "internal_error")

        let decodeError = DecodingError.dataCorrupted(
            DecodingError.Context(codingPath: [], debugDescription: "Malformed field")
        )
        let (decStatus, decCode) = try await invokeApps(throwing: decodeError)
        #expect(decStatus == 400)
        #expect(decCode == "invalid_params")
    }

    @Test("System Settings existing untitled window (meta != nil, title == nil/empty) and AX window with nil title fail closed with policy_denied")
    func systemSettingsUntitledExistingWindowFailsClosed() throws {
        let settingsActivation = AccessibilityEngine.Activation(
            target: Target(appId: "com.apple.systempreferences"),
            policy: PolicyEngine(),
            checkLease: {}
        )

        // 1. Existing untitled window (`meta != nil`, so `allowPendingWindow == false`) MUST fail closed
        //    with `policy_denied` for both `nil` and empty `""` titles (never bypassing pane guard).
        for untitled in [nil, "", "   "] as [String?] {
            do {
                try settingsActivation.authorize(title: untitled, allowPendingWindow: false, secureInput: false)
                Issue.record("Expected System Settings existing untitled window (\(String(describing: untitled))) to fail closed")
            } catch let err as ComputerAPIError {
                #expect(err.code == "policy_denied")
                #expect(err.httpStatus == 403)
            }
        }

        // 2. Existing AXUIElement window mutation (`try activation.authorize(title: winTitle)`, default
        //    `allowPendingWindow == false`) with `winTitle == nil` MUST fail closed with `policy_denied`.
        do {
            try settingsActivation.authorize(title: nil, secureInput: false)
            Issue.record("Expected existing AX window with nil title to fail closed for System Settings")
        } catch let err as ComputerAPIError {
            #expect(err.code == "policy_denied")
            #expect(err.httpStatus == 403)
        }

        // 3. Genuine windowless state (`meta == nil`, so `allowPendingWindow == true` and `title == nil`)
        //    permits bundle-level access, while non-empty sensitive pane titles still fail closed even when
        //    `allowPendingWindow == true`.
        try settingsActivation.authorize(title: nil, allowPendingWindow: true, secureInput: false)
        do {
            try settingsActivation.authorize(title: "Privacy & Security", allowPendingWindow: true, secureInput: false)
            Issue.record("Expected sensitive System Settings pane title to fail closed even with allowPendingWindow=true")
        } catch let err as ComputerAPIError {
            #expect(err.code == "policy_denied")
            #expect(err.httpStatus == 403)
        }
    }

    @Test("HTTPServer delivers X-Lop-Cursor-Intent on POST /lease ONLY for acquire + input and strips it otherwise")
    func httpServerDeliversCursorIntentOnlyOnLeaseAcquireInput() async throws {
        let recorder = LeaseIntentRecorderHandler()
        let server = ComputerHTTPServer(
            instanceId: "inst-lease-intent",
            sessionKey: "k-lease-intent",
            controlKey: "c-lease-intent",
            handler: recorder
        )
        let port = try await server.start()
        defer { server.stop() }

        let urlSession = URLSession(configuration: .ephemeral)
        defer { urlSession.invalidateAndCancel() }

        let encodedIntent = Data("Opening Steam".utf8).base64EncodedString()

        func postLease(paramsJSON: String) async throws -> String? {
            recorder.reset()
            var req = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/lease")!)
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.setValue("k-lease-intent", forHTTPHeaderField: ComputerProtocol.keyHeader)
            req.setValue("inst-lease-intent", forHTTPHeaderField: ComputerProtocol.instanceHeader)
            req.setValue(encodedIntent, forHTTPHeaderField: "X-Lop-Cursor-Intent")
            req.httpBody = Data("""
            {"proto":1,"request_id":"req-intent-1","invocation_source":"agent_tool","session_id":"s1","turn_id":null,"worker_id":null,"lease_id":"lease-1","params":\(paramsJSON)}
            """.utf8)
            let (_, resp) = try await urlSession.data(for: req)
            #expect((resp as! HTTPURLResponse).statusCode == 200)
            return recorder.lastCursorIntent
        }

        // 1. acquire + input -> intent delivered cleanly.
        let inputIntent = try await postLease(
            paramsJSON: #"{"operation":"acquire","mode":"input","target":{"app_id":"com.valvesoftware.steam"}}"#
        )
        #expect(inputIntent == "Opening Steam")

        // 2. acquire + background -> stripped (nil).
        let bgIntent = try await postLease(
            paramsJSON: #"{"operation":"acquire","mode":"background","target":{"app_id":"com.valvesoftware.steam","window_id":"42"}}"#
        )
        #expect(bgIntent == nil)

        // 3. acquire + stream -> stripped (nil).
        let streamIntent = try await postLease(
            paramsJSON: #"{"operation":"acquire","mode":"stream","target":{"app_id":"com.valvesoftware.steam"}}"#
        )
        #expect(streamIntent == nil)

        // 4. renew -> stripped (nil).
        let renewIntent = try await postLease(paramsJSON: #"{"operation":"renew","ttl_s":30}"#)
        #expect(renewIntent == nil)

        // 5. release -> stripped (nil).
        let releaseIntent = try await postLease(paramsJSON: #"{"operation":"release"}"#)
        #expect(releaseIntent == nil)
    }
}

private final class LeaseIntentRecorderHandler: ComputerHostHandler, @unchecked Sendable {
    private let captured = OSAllocatedUnfairLock<String?>(initialState: nil)
    var lastCursorIntent: String? { captured.withLock { $0 } }
    func reset() { captured.withLock { $0 = nil } }

    func isReady() async -> Bool { true }
    func handleStatus(context: AuthenticatedRequestContext, params: StatusParams) async throws -> StatusResult { fatalError("unused") }
    func handleApps(context: AuthenticatedRequestContext, params: AppsParams) async throws -> AppsResult { fatalError("unused") }
    func handleObserve(context: AuthenticatedRequestContext, params: ObserveParams) async throws -> ObservationResult { fatalError("unused") }
    func handleAct(context: AuthenticatedRequestContext, params: ActParams) async throws -> ActionReceipt { fatalError("unused") }
    func handleBatch(context: AuthenticatedRequestContext, params: BatchParams) async throws -> BatchResult { fatalError("unused") }
    func handleLease(context: AuthenticatedRequestContext, params: LeaseParams) async throws -> LeaseResult {
        captured.withLock { $0 = context.cursorIntent }
        return LeaseResult(leaseId: context.leaseId ?? "lease-rec", lease: nil)
    }
    func handlePermissionsGuide(context: AuthenticatedRequestContext, params: PermissionsGuideParams) async throws -> PermissionsGuideResult { fatalError("unused") }
    func handleHUDShow(context: AuthenticatedRequestContext, params: HUDShowParams) async throws -> HUDVisibilityResult { fatalError("unused") }
    func handleHUDHide(context: AuthenticatedRequestContext, params: HUDHideParams) async throws -> HUDVisibilityResult { fatalError("unused") }
    func handleHUDDisplay(context: AuthenticatedRequestContext, params: HUDDisplayParams) async throws -> HUDDisplayResult { fatalError("unused") }
    func handleVoiceToggle(context: AuthenticatedRequestContext, params: VoiceToggleParams) async throws -> VoiceToggleResult { fatalError("unused") }
    func handleShortcutConfigure(context: AuthenticatedRequestContext, params: ShortcutConfigureParams) async throws -> ShortcutConfigureResult { fatalError("unused") }
    func handleShortcutTest(context: AuthenticatedRequestContext, params: ShortcutTestParams) async throws -> ShortcutTestResult { fatalError("unused") }
    func handleDirectEvents(context: AuthenticatedRequestContext, params: DirectEventsParams) async throws -> DirectEventsResult { fatalError("unused") }
    func handleDirectAck(context: AuthenticatedRequestContext, params: DirectAckParams) async throws -> DirectAckResult { fatalError("unused") }
    func handleRestart(context: AuthenticatedRequestContext, params: RestartParams) async throws -> RestartResult { fatalError("unused") }
}

private final class MockActivationErrorHandler: ComputerHostHandler, @unchecked Sendable {
    let errorToThrow: any Error
    init(errorToThrow: any Error) { self.errorToThrow = errorToThrow }
    func isReady() async -> Bool { true }
    func handleStatus(context: AuthenticatedRequestContext, params: StatusParams) async throws -> StatusResult { throw errorToThrow }
    func handleApps(context: AuthenticatedRequestContext, params: AppsParams) async throws -> AppsResult { throw errorToThrow }
    func handleObserve(context: AuthenticatedRequestContext, params: ObserveParams) async throws -> ObservationResult { throw errorToThrow }
    func handleAct(context: AuthenticatedRequestContext, params: ActParams) async throws -> ActionReceipt { throw errorToThrow }
    func handleBatch(context: AuthenticatedRequestContext, params: BatchParams) async throws -> BatchResult { throw errorToThrow }
    func handleLease(context: AuthenticatedRequestContext, params: LeaseParams) async throws -> LeaseResult { throw errorToThrow }
    func handlePermissionsGuide(context: AuthenticatedRequestContext, params: PermissionsGuideParams) async throws -> PermissionsGuideResult { throw errorToThrow }
    func handleHUDShow(context: AuthenticatedRequestContext, params: HUDShowParams) async throws -> HUDVisibilityResult { throw errorToThrow }
    func handleHUDHide(context: AuthenticatedRequestContext, params: HUDHideParams) async throws -> HUDVisibilityResult { throw errorToThrow }
    func handleHUDDisplay(context: AuthenticatedRequestContext, params: HUDDisplayParams) async throws -> HUDDisplayResult { throw errorToThrow }
    func handleVoiceToggle(context: AuthenticatedRequestContext, params: VoiceToggleParams) async throws -> VoiceToggleResult { throw errorToThrow }
    func handleShortcutConfigure(context: AuthenticatedRequestContext, params: ShortcutConfigureParams) async throws -> ShortcutConfigureResult { throw errorToThrow }
    func handleShortcutTest(context: AuthenticatedRequestContext, params: ShortcutTestParams) async throws -> ShortcutTestResult { throw errorToThrow }
    func handleDirectEvents(context: AuthenticatedRequestContext, params: DirectEventsParams) async throws -> DirectEventsResult { throw errorToThrow }
    func handleDirectAck(context: AuthenticatedRequestContext, params: DirectAckParams) async throws -> DirectAckResult { throw errorToThrow }
    func handleRestart(context: AuthenticatedRequestContext, params: RestartParams) async throws -> RestartResult { throw errorToThrow }
}
