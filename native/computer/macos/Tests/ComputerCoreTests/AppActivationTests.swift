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
        // OS consent agent sheets MUST refuse activation, while normal apps viewing documents
        // titled "Enter your password" and localized System Settings window titles are NOT
        // falsely blocked (sensitive panes are gated by AX pane identifiers, not titles).
        try activation.authorize(title: "Enter your password", secureInput: false)
        // System Settings fails closed without a positively identified ordinary pane;
        // localized titles never allow or deny on their own.
        let settingsActivation = AccessibilityEngine.Activation(
            target: Target(appId: "com.apple.systempreferences"),
            policy: PolicyEngine(),
            checkLease: {}
        )
        #expect(throws: ComputerAPIError.self) {
            try settingsActivation.authorize(title: "Privacy & Security", secureInput: false)
        }
        let ordinarySettingsActivation = AccessibilityEngine.Activation(
            target: Target(appId: "com.apple.systempreferences"),
            policy: PolicyEngine(),
            checkLease: {},
            paneIdentifier: { "com.apple.settings.appearance" }
        )
        try ordinarySettingsActivation.authorize(title: "Privacy & Security", secureInput: false)
        let sensitiveSettingsActivation = AccessibilityEngine.Activation(
            target: Target(appId: "com.apple.systempreferences"),
            policy: PolicyEngine(),
            checkLease: {},
            paneIdentifier: { "com.apple.settings.privacyAndSecurity" }
        )
        #expect(throws: ComputerAPIError.self) {
            try sensitiveSettingsActivation.authorize(title: "Appearance", secureInput: false)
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
        // System Settings as the source surface fails closed without a verified pane; consent agents still deny.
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
            _ = manager.interruptByUser(reason: "yield", scope: .global)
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

    @Test("System Settings activation fails closed unless the pane is positively identified as ordinary")
    func systemSettingsUntitledExistingWindowIsAllowed() throws {
        // No pane identifier: denied for every localized/empty title (fail closed).
        let unverified = AccessibilityEngine.Activation(
            target: Target(appId: "com.apple.systempreferences"),
            policy: PolicyEngine(),
            checkLease: {}
        )
        for title in [nil, "", "   ", "Displays", "Privacy & Security", "Sicherheit & Datenschutz"] as [String?] {
            #expect(throws: ComputerAPIError.self) {
                try unverified.authorize(title: title, allowPendingWindow: false, secureInput: false)
            }
        }

        // Positively identified ordinary pane: localized/empty titles never gate, with or
        // without pending-window state.
        let ordinary = AccessibilityEngine.Activation(
            target: Target(appId: "com.apple.systempreferences"),
            policy: PolicyEngine(),
            checkLease: {},
            paneIdentifier: { "com.apple.settings.appearance" }
        )
        for title in [nil, "", "   ", "Privacy & Security", "Sicherheit & Datenschutz"] as [String?] {
            try ordinary.authorize(title: title, allowPendingWindow: true, secureInput: false)
            try ordinary.authorize(title: title, allowPendingWindow: false, secureInput: false)
        }

        // Sensitive or unverified pane identifiers deny regardless of title.
        let sensitive = AccessibilityEngine.Activation(
            target: Target(appId: "com.apple.systempreferences"),
            policy: PolicyEngine(),
            checkLease: {},
            paneIdentifier: { "com.apple.settings.privacyAndSecurity" }
        )
        #expect(throws: ComputerAPIError.self) { try sensitive.authorize(title: "Appearance", secureInput: false) }
        let genericWindowId = AccessibilityEngine.Activation(
            target: Target(appId: "com.apple.systempreferences"),
            policy: PolicyEngine(),
            checkLease: {},
            paneIdentifier: { "Main" }
        )
        #expect(throws: ComputerAPIError.self) { try genericWindowId.authorize(title: "Displays", secureInput: false) }

        // The real boundaries still hold: user blocklist and Secure Input refuse activation.
        let blocked = AccessibilityEngine.Activation(
            target: Target(appId: "com.apple.systempreferences"),
            policy: PolicyEngine(userConfig: UserPolicyConfig(blockedApps: ["com.apple.systempreferences"])),
            checkLease: {},
            paneIdentifier: { "com.apple.settings.appearance" }
        )
        #expect(throws: ComputerAPIError.self) { try blocked.authorize(title: "Displays", secureInput: false) }
        #expect(throws: ComputerAPIError.self) { try ordinary.authorize(title: "Displays", secureInput: true) }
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

    @Test("Same-vendor child helpers (Steam) and CrossOver/Wine handoffs match strictly while rejecting spoofs")
    func childHelperAndCrossOverHandoffMatching() {
        typealias Act = AccessibilityEngine.Activation

        // Exact + same-vendor dot-separated child helper matching (Steam).
        #expect(Act.matchesTargetOrChildHelper(candidateBundleId: "com.valvesoftware.steam", targetAppId: "com.valvesoftware.steam"))
        #expect(Act.matchesTargetOrChildHelper(candidateBundleId: "com.valvesoftware.steam.helper", targetAppId: "com.valvesoftware.steam"))
        #expect(Act.matchesTargetOrChildHelper(candidateBundleId: "com.valvesoftware.steam.helper.renderer", targetAppId: "com.valvesoftware.steam"))
        #expect(Act.isChildHelper(candidateBundleId: "com.valvesoftware.steam.helper", targetAppId: "com.valvesoftware.steam"))
        #expect(!Act.isChildHelper(candidateBundleId: "com.valvesoftware.steam", targetAppId: "com.valvesoftware.steam"))

        // Reject sibling prefixes without a dot, case mismatches, malformed dots, and unrelated apps.
        #expect(!Act.matchesTargetOrChildHelper(candidateBundleId: "com.valvesoftware.steam2", targetAppId: "com.valvesoftware.steam"))
        #expect(!Act.matchesTargetOrChildHelper(candidateBundleId: "com.valvesoftware.STEAM.helper", targetAppId: "com.valvesoftware.steam"))
        #expect(!Act.matchesTargetOrChildHelper(candidateBundleId: "com.valvesoftware.steam.", targetAppId: "com.valvesoftware.steam"))
        #expect(!Act.matchesTargetOrChildHelper(candidateBundleId: "com.valvesoftware.steam..helper", targetAppId: "com.valvesoftware.steam"))
        #expect(!Act.matchesTargetOrChildHelper(candidateBundleId: "com.valvesoftware.steam.helper.", targetAppId: "com.valvesoftware.steam"))
        #expect(!Act.matchesTargetOrChildHelper(candidateBundleId: "com.apple.Safari", targetAppId: "com.valvesoftware.steam"))
        #expect(!Act.matchesTargetOrChildHelper(candidateBundleId: "unbundled.wineloader", targetAppId: "com.valvesoftware.steam"))

        // CrossOver bottle stub -> CrossOver / Wine / unbundled.wine* handoff.
        let bottleStub = "com.codeweavers.CrossOverHelper.Steam.a1b2c3d4"
        #expect(Act.matchesTargetOrChildHelper(candidateBundleId: "unbundled.wineloader", targetAppId: bottleStub))
        #expect(Act.matchesTargetOrChildHelper(candidateBundleId: "unbundled.wine64-preloader", targetAppId: bottleStub))
        #expect(Act.matchesTargetOrChildHelper(candidateBundleId: "unbundled.wine-preloader", targetAppId: bottleStub))
        #expect(Act.matchesTargetOrChildHelper(candidateBundleId: "org.winehq.wine", targetAppId: bottleStub))
        #expect(Act.matchesTargetOrChildHelper(candidateBundleId: "com.codeweavers.CrossOver", targetAppId: bottleStub))
        #expect(Act.matchesTargetOrChildHelper(candidateBundleId: "unbundled.wineloader", targetAppId: "com.codeweavers.CrossOver"))
        #expect(Act.isChildHelper(candidateBundleId: "unbundled.wineloader", targetAppId: bottleStub))

        // CrossOver stub MUST reject unrelated apps and non-Wine unbundled processes.
        #expect(!Act.matchesTargetOrChildHelper(candidateBundleId: "com.apple.Safari", targetAppId: bottleStub))
        #expect(!Act.matchesTargetOrChildHelper(candidateBundleId: "unbundled.othergame", targetAppId: bottleStub))
        #expect(!Act.matchesTargetOrChildHelper(candidateBundleId: "com.apple.keychainaccess", targetAppId: bottleStub))
    }

    @Test("Child-helper and CrossOver receipts verify unpinned helpers and fail closed on policy denials or pinned targets")
    func childHelperReceiptAndPolicyFailClosed() throws {
        let steamTarget = Target(appId: "com.valvesoftware.steam")
        let helperWindow = WindowInfo(
            windowId: "510",
            title: "Steam",
            bounds: Rect(x: 100, y: 100, width: 1280, height: 800),
            focused: true,
            minimized: false
        )
        let helperApp = AppInfo(
            appId: "com.valvesoftware.steam.helper",
            name: "Steam Helper",
            pid: 12338,
            frontmost: true,
            windows: [helperWindow]
        )
        let helperSnapshot = AppsResult(apps: [helperApp], focusedWindowId: "510")

        // Unpinned launch accepts verified same-vendor helper and returns its live window receipt.
        let allowed = AccessibilityEngine.Activation(target: steamTarget, policy: PolicyEngine(), checkLease: {})
        let receipt = try allowed.receipt(helperSnapshot, pid: 12338, allowChildHelper: true, secureInput: false)
        #expect(receipt == AppsResult(apps: [helperApp], focusedWindowId: "510"))

        // Without allowChildHelper, helper bundle mismatch fails with 409 stale_observation.
        #expect {
            _ = try allowed.receipt(helperSnapshot, pid: 12338, allowChildHelper: false, secureInput: false)
        } throws: { err in
            (err as? ComputerAPIError)?.httpStatus == 409
        }

        // Pinned window target NEVER accepts a child helper even if allowChildHelper is true.
        let pinned = AccessibilityEngine.Activation(
            target: Target(appId: "com.valvesoftware.steam", windowId: "510"),
            policy: PolicyEngine(),
            checkLease: {}
        )
        #expect {
            _ = try pinned.receipt(helperSnapshot, pid: 12338, allowChildHelper: true, secureInput: false)
        } throws: { err in
            (err as? ComputerAPIError)?.httpStatus == 409
        }

        // User-blocked helper bundle MUST fail closed with 403 policy_denied.
        let blockedHelperPolicy = PolicyEngine(userConfig: UserPolicyConfig(blockedApps: ["com.valvesoftware.steam.helper"]))
        let blockedActivation = AccessibilityEngine.Activation(target: steamTarget, policy: blockedHelperPolicy, checkLease: {})
        #expect {
            _ = try blockedActivation.receipt(helperSnapshot, pid: 12338, allowChildHelper: true, secureInput: false)
        } throws: { err in
            (err as? ComputerAPIError)?.httpStatus == 403
        }

        // Secure Input active MUST fail closed with 403 even on an allowed child helper.
        #expect {
            _ = try allowed.receipt(helperSnapshot, pid: 12338, allowChildHelper: true, secureInput: true)
        } throws: { err in
            (err as? ComputerAPIError)?.httpStatus == 403
        }

        // Hard-denied child helper prefix (e.g. parent com.apple -> child com.apple.keychainaccess) fails closed with 403.
        let keychainApp = AppInfo(
            appId: "com.apple.keychainaccess",
            name: "Keychain Access",
            pid: 9991,
            frontmost: true,
            windows: [WindowInfo(windowId: "700", title: "Keychain Access", bounds: Rect(x: 0, y: 0, width: 640, height: 480), focused: true, minimized: false)]
        )
        let keychainSnapshot = AppsResult(apps: [keychainApp], focusedWindowId: "700")
        let appleParent = AccessibilityEngine.Activation(target: Target(appId: "com.apple"), policy: PolicyEngine(), checkLease: {})
        #expect {
            _ = try appleParent.receipt(keychainSnapshot, pid: 9991, allowChildHelper: true, secureInput: false)
        } throws: { err in
            (err as? ComputerAPIError)?.httpStatus == 403
        }

        // CrossOver bottle stub -> unbundled.wineloader receipt succeeds when allowed and fails closed when blocked.
        let crossOverTarget = Target(appId: "com.codeweavers.CrossOverHelper.Steam.abc123")
        let wineApp = AppInfo(
            appId: "unbundled.wineloader",
            name: "Median XL",
            pid: 22440,
            frontmost: true,
            windows: [WindowInfo(windowId: "812", title: "Diablo II", bounds: Rect(x: 50, y: 50, width: 1024, height: 768), focused: true, minimized: false)]
        )
        let wineSnapshot = AppsResult(apps: [wineApp], focusedWindowId: "812")
        let crossOverAllowed = AccessibilityEngine.Activation(target: crossOverTarget, policy: PolicyEngine(), checkLease: {})
        #expect(try crossOverAllowed.receipt(wineSnapshot, pid: 22440, allowChildHelper: true, secureInput: false) == wineSnapshot)

        let blockedWinePolicy = PolicyEngine(userConfig: UserPolicyConfig(blockedApps: ["unbundled.wineloader"]))
        let crossOverBlocked = AccessibilityEngine.Activation(target: crossOverTarget, policy: blockedWinePolicy, checkLease: {})
        #expect {
            _ = try crossOverBlocked.receipt(wineSnapshot, pid: 22440, allowChildHelper: true, secureInput: false)
        } throws: { err in
            (err as? ComputerAPIError)?.httpStatus == 403
        }
    }

    @Test("Sentinel window bounds filter excludes Steam-style 1x1 off-screen sentinels while preserving real windows")
    func sentinelWindowBoundsFiltering() {
        typealias Act = AccessibilityEngine.Activation
        #expect(Act.isSentinelWindowBounds(CGRect(x: -15000, y: 16116, width: 1, height: 1)) == true)
        #expect(Act.isSentinelWindowBounds(CGRect(x: 0, y: 0, width: 2, height: 2)) == true)
        #expect(Act.isSentinelWindowBounds(CGRect(x: 0, y: 0, width: 0, height: 400)) == true)
        #expect(Act.isSentinelWindowBounds(CGRect(x: CGFloat.nan, y: 0, width: 800, height: 600)) == true)
        #expect(Act.isSentinelWindowBounds(CGRect(x: 100, y: 100, width: 1280, height: 800)) == false)
        #expect(Act.isSentinelWindowBounds(CGRect(x: 10, y: 10, width: 120, height: 40)) == false)
    }

    @Test("Inner-bundle reopen retry fails closed on nil foreground and never swallows policy, lease, or cancellation errors")
    func innerBundleReopenRetryFailClosedAndErrorPropagation() throws {
        typealias Act = AccessibilityEngine.Activation
        let steamTarget = Target(appId: "com.valvesoftware.steam")
        let activation = Act(target: steamTarget, policy: PolicyEngine(), checkLease: {})

        // Nil foreground (e.g. denied unbundled SecurityAgent/coreautha took focus) MUST fail closed with 409 stale_observation.
        #expect {
            try activation.authorizeRetryDispatch(
                current: nil,
                sourceTitle: nil,
                targetTitle: nil,
                focusedSecure: false,
                secureInput: false
            )
        } throws: { err in
            (err as? ComputerAPIError)?.httpStatus == 409 && (err as? ComputerAPIError)?.code == "stale_observation"
        }

        let benignForeground = Act.Foreground(pid: 55, bundleId: "com.apple.Finder")
        // Focused secure field MUST fail closed with 403 secure_input_active.
        #expect {
            try activation.authorizeRetryDispatch(
                current: benignForeground,
                sourceTitle: "Desktop",
                targetTitle: nil,
                focusedSecure: true,
                secureInput: false
            )
        } throws: { err in
            (err as? ComputerAPIError)?.httpStatus == 403 && (err as? ComputerAPIError)?.code == "secure_input_active"
        }

        // Global Secure Input MUST fail closed with 403 secure_input_active.
        #expect {
            try activation.authorizeRetryDispatch(
                current: benignForeground,
                sourceTitle: "Desktop",
                targetTitle: nil,
                focusedSecure: false,
                secureInput: true
            )
        } throws: { err in
            (err as? ComputerAPIError)?.httpStatus == 403 && (err as? ComputerAPIError)?.code == "secure_input_active"
        }

        // Hard-denied security prompt foreground MUST fail closed with 403 policy_denied.
        #expect {
            try activation.authorizeRetryDispatch(
                current: Act.Foreground(pid: 99, bundleId: "com.apple.SecurityAgent"),
                sourceTitle: "Authenticate",
                targetTitle: nil,
                focusedSecure: false,
                secureInput: false
            )
        } throws: { err in
            (err as? ComputerAPIError)?.httpStatus == 403 && (err as? ComputerAPIError)?.code == "policy_denied"
        }

        // Ordinary foreground with no secure input authorizes cleanly.
        try activation.authorizeRetryDispatch(
            current: benignForeground,
            sourceTitle: "Desktop",
            targetTitle: nil,
            focusedSecure: false,
            secureInput: false
        )

        // Error fallback classifier: ONLY benign 409 stale_observation may fall back to directResult;
        // CancellationError, 403 policy/secure-input denials, lease revocations, and unexpected errors MUST rethrow.
        #expect(Act.shouldFallbackToDirectResultAfterReopenError(Act.stale) == true)
        #expect(Act.shouldFallbackToDirectResultAfterReopenError(CancellationError()) == false)
        #expect(
            Act.shouldFallbackToDirectResultAfterReopenError(
                ComputerAPIError(httpStatus: 403, code: "policy_denied", message: "blocked")
            ) == false
        )
        #expect(
            Act.shouldFallbackToDirectResultAfterReopenError(
                ComputerAPIError(httpStatus: 403, code: "secure_input_active", message: "secure")
            ) == false
        )
        #expect(
            Act.shouldFallbackToDirectResultAfterReopenError(
                ComputerAPIError(httpStatus: 409, code: "lease_revoked", message: "revoked")
            ) == false
        )
        #expect(
            Act.shouldFallbackToDirectResultAfterReopenError(
                ComputerAPIError(httpStatus: 500, code: "action_failed", message: "failed")
            ) == false
        )
        #expect(
            Act.shouldFallbackToDirectResultAfterReopenError(
                NSError(domain: NSCocoaErrorDomain, code: -1)
            ) == false
        )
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
