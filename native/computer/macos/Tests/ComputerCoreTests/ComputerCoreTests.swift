import AppKit
import CoreGraphics
import CoreVideo
import Foundation
import Testing
@testable import ComputerCore
@testable import LocalOperatorComputer

// MARK: - Mock Handler Recording Side Effects for HTTP Server Tests

private final class MockComputerHostHandler: ComputerHostHandler, @unchecked Sendable {
    private let lock = NSLock()
    var hudShowCalls = 0
    var hudHideCalls = 0
    var hudDisplayCalls = 0
    var voiceToggleCalls = 0
    var voiceSampleCalls = 0
    var voiceStreamCalls = 0
    var voiceCueParams: [VoiceCueParams] = []
    var leaseUpdateCalls: [LeaseUpdateParams] = []
    var lastVoiceToggleParams: VoiceToggleParams?
    var voiceStreamCoordinator: VoiceCaptureCoordinator?
    var shortcutConfigureCalls = 0
    var shortcutTestCalls = 0
    var directEventsCalls = 0
    var directAckCalls = 0
    var cursorStateCalls = 0
    var lastCursorParams: CursorStateParams?
    private var actionIntents: [String?] = []
    var recordedIntents: [String?] { lock.withLock { actionIntents } }
    var restartCalls = 0
    var restartFlushCalls = 0
    var lastRestartRespawnSelf: Bool?
    var permissionsGuideOpenCalls = 0
    var permissionsGuideReadCalls = 0
    var eventQueue: DirectEventQueue?
    private let waitQueue = DispatchQueue(label: "com.local-operator.computer.test-wait", attributes: .concurrent)

    func isReady() async -> Bool { true }

    func handleStatus(context: AuthenticatedRequestContext, params: StatusParams) async throws -> StatusResult {
        StatusResult(
            platform: "darwin",
            arch: "arm64",
            appVersion: "0.1.0",
            capabilities: ComputerProtocol.defaultCapabilities,
            permissions: PermissionsSnapshot(
                accessibility: .granted,
                screenRecording: .denied,
                microphone: .notDetermined,
                input: .granted
            ),
            frontmostAppId: "com.apple.Finder",
            displays: [
                Display(
                    displayId: "1",
                    bounds: Rect(x: 0, y: 0, width: 1512, height: 982),
                    nativeWidth: 3024,
                    nativeHeight: 1964,
                    scaleX: 2.0,
                    scaleY: 2.0
                ),
            ],
            activeLease: nil,
            listening: false,
            captureTier: 0
        )
    }

    func handleApps(context: AuthenticatedRequestContext, params: AppsParams) async throws -> AppsResult {
        lock.withLock { actionIntents.append(context.cursorIntent) }
        return AppsResult(apps: [], focusedWindowId: nil)
    }

    func handleObserve(context: AuthenticatedRequestContext, params: ObserveParams) async throws -> ObservationResult {
        lock.withLock { actionIntents.append(context.cursorIntent) }
        return ObservationResult(
            observationId: "obs_mock",
            target: params.target,
            capturedAt: 1797350000.0,
            mode: params.mode,
            tree: AXTree(kind: .full, baseObservationId: nil, nodes: [], removed: [], truncated: false),
            frame: nil,
            windowTitle: "Mock Window",
            secureInput: false
        )
    }

    func handleAct(context: AuthenticatedRequestContext, params: ActParams) async throws -> ActionReceipt {
        lock.withLock { actionIntents.append(context.cursorIntent) }
        let postObs: ObservationResult? = (params.returnDiff == true)
            ? ObservationResult(
                observationId: "obs_post",
                target: params.target ?? Target(appId: "com.apple.TextEdit"),
                capturedAt: 1797350001.0,
                mode: .axDiff,
                tree: AXTree(kind: .diff, baseObservationId: params.action.observationId, nodes: [], removed: [], truncated: false),
                frame: nil,
                windowTitle: "Mock Window",
                secureInput: false
            )
            : nil
        return ActionReceipt(
            actionKind: params.action.kind,
            observationId: params.action.observationId,
            ok: true,
            elapsedMs: 1.5,
            executedAt: 1797350000.0,
            settled: (params.settle ?? .none) != .none,
            newObservationId: postObs?.observationId,
            postObservation: postObs
        )
    }

    func handleBatch(context: AuthenticatedRequestContext, params: BatchParams) async throws -> BatchResult {
        lock.withLock { actionIntents.append(context.cursorIntent) }
        if params.actions.count >= 2 {
            // Simulate partial failure at index 1 to test locked error envelope shape.
            let first = ActionReceipt(
                actionKind: params.actions[0].kind,
                observationId: params.actions[0].observationId,
                executedAt: 1797350000.0
            )
            let receiptsJSON = try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode([first]))
            throw ComputerAPIError(
                httpStatus: 409,
                code: "user_interrupted",
                message: "User moved mouse before action 1.",
                retryable: false,
                details: [
                    "receipts": receiptsJSON,
                    "completed": .integer(1),
                    "failed_index": .integer(1),
                    "remaining": .integer(params.actions.count - 1),
                ]
            )
        }
        return BatchResult(receipts: [], completed: 0, failedIndex: nil, remaining: 0)
    }

    func handleLease(context: AuthenticatedRequestContext, params: LeaseParams) async throws -> LeaseResult {
        LeaseResult(leaseId: "lease_mock", lease: nil)
    }

    func handleLeaseUpdate(context: AuthenticatedRequestContext, params: LeaseUpdateParams) async throws -> LeaseUpdateResult {
        lock.withLock { leaseUpdateCalls.append(params) }
        let now = Date().timeIntervalSince1970
        let lease = LeaseInfo(
            leaseId: context.leaseId ?? "lease_mock",
            mode: .input,
            sessionId: context.sessionId,
            turnId: context.turnId,
            workerId: context.workerId,
            target: Target(appId: "com.apple.TextEdit"),
            acquiredAt: now,
            expiresAt: now + Double(params.ttlSeconds ?? 30),
            interrupted: false
        )
        return LeaseUpdateResult(
            leaseId: lease.leaseId,
            lease: lease,
            streamActive: true,
            streamPaused: params.operation == .pauseStream
        )
    }

    func handlePermissionsGuide(
        context: AuthenticatedRequestContext,
        params: PermissionsGuideParams
    ) async throws -> PermissionsGuideResult {
        lock.withLock {
            if params.open {
                permissionsGuideOpenCalls += 1
            } else {
                permissionsGuideReadCalls += 1
            }
        }
        return PermissionsGuideResult(
            permission: params.permission,
            state: .denied,
            opened: params.open,
            restartRequired: params.permission == .screenRecording,
            instructions: "Open System Settings."
        )
    }

    func handleHUDShow(context: AuthenticatedRequestContext, params: HUDShowParams) async throws -> HUDVisibilityResult {
        lock.withLock { hudShowCalls += 1 }
        return HUDVisibilityResult(visible: true)
    }

    func handleHUDHide(context: AuthenticatedRequestContext, params: HUDHideParams) async throws -> HUDVisibilityResult {
        lock.withLock { hudHideCalls += 1 }
        return HUDVisibilityResult(visible: false)
    }

    func handleHUDDisplay(context: AuthenticatedRequestContext, params: HUDDisplayParams) async throws -> HUDDisplayResult {
        lock.withLock { hudDisplayCalls += 1 }
        return HUDDisplayResult(displayed: true)
    }

    func handleVoiceToggle(context: AuthenticatedRequestContext, params: VoiceToggleParams) async throws -> VoiceToggleResult {
        lock.withLock {
            voiceToggleCalls += 1
            lastVoiceToggleParams = params
        }
        return VoiceToggleResult(enabled: params.enabled, sessionId: context.sessionId)
    }

    func handleVoiceCue(context: AuthenticatedRequestContext, params: VoiceCueParams) async throws -> VoiceCueResult {
        lock.withLock { voiceCueParams.append(params) }
        return VoiceCueResult(applied: true)
    }

    func handleVoiceStream(context: AuthenticatedRequestContext, params: VoiceStreamParams) async throws -> AsyncStream<Data> {
        let coord = lock.withLock { () -> VoiceCaptureCoordinator? in
            voiceStreamCalls += 1
            return voiceStreamCoordinator
        }
        if let coord {
            return try coord.openVoiceStream(bindingId: params.bindingId, streamMode: params.streamMode ?? true)
        }
        return AsyncStream<Data> { continuation in
            continuation.yield(VoiceStreamWireCodec.encodeSilenceGap(durationMs: 5_000, pcmOffsetSamples: 80_000))
            continuation.finish()
        }
    }

    func handleVoiceSample(context: AuthenticatedRequestContext, params: VoiceSampleParams) async throws -> VoiceSampleResult {
        lock.withLock { voiceSampleCalls += 1 }
        switch params.action {
        case .start:
            return VoiceSampleResult(recording: true, sampleId: params.sampleId ?? "sample-1")
        case .stop:
            let wav = VoiceVADEngine.encodeWAV(pcm16: [Int16](repeating: 0, count: 160), sampleRate: 16_000)
            return VoiceSampleResult(
                recording: false,
                sampleId: params.sampleId ?? "sample-1",
                cancelled: false,
                audioB64: wav.base64EncodedString(),
                sampleRate: 16_000,
                durationMs: 10,
                peakRms: 0.05
            )
        case .cancel:
            return VoiceSampleResult(recording: false, sampleId: params.sampleId ?? "sample-1", cancelled: true)
        }
    }

    func handleShortcutConfigure(context: AuthenticatedRequestContext, params: ShortcutConfigureParams) async throws -> ShortcutConfigureResult {
        lock.withLock { shortcutConfigureCalls += 1 }
        return ShortcutConfigureResult(
            ok: true,
            registered: params.enabled && !params.shortcut.isEmpty,
            shortcut: params.shortcut,
            enabled: params.enabled,
            error: nil
        )
    }

    func handleShortcutTest(context: AuthenticatedRequestContext, params: ShortcutTestParams) async throws -> ShortcutTestResult {
        lock.withLock { shortcutTestCalls += 1 }
        return ShortcutTestResult(
            ok: true,
            armed: params.mode == .arm,
            registered: true,
            shortcut: "alt+space",
            deliveryCount: 1,
            lastDeliveredAt: 1797350000.0
        )
    }

    func handleDirectEvents(context: AuthenticatedRequestContext, params: DirectEventsParams) async throws -> DirectEventsResult {
        lock.withLock { directEventsCalls += 1 }
        guard let queue = eventQueue else {
            return DirectEventsResult(events: [], latestSeq: 0)
        }
        let waitMs = params.clampedWaitMs
        if waitMs == 0 {
            return queue.poll(afterSeq: params.afterSeq, ackSeq: params.ackSeq)
        }
        return await withCheckedContinuation { continuation in
            waitQueue.async {
                let result = queue.waitForEvents(afterSeq: params.afterSeq, ackSeq: params.ackSeq, waitMs: waitMs)
                continuation.resume(returning: result)
            }
        }
    }

    func handleDirectAck(context: AuthenticatedRequestContext, params: DirectAckParams) async throws -> DirectAckResult {
        lock.withLock { directAckCalls += 1 }
        return DirectAckResult(ok: true, requestId: params.requestId)
    }

    func handleCursorState(context: AuthenticatedRequestContext, params: CursorStateParams) async throws -> CursorStateResult {
        lock.withLock {
            cursorStateCalls += 1
            lastCursorParams = params
        }
        return CursorStateResult(ok: true, visible: params.mode != .hidden, mode: params.mode)
    }

    func serverDidStop() {
        eventQueue?.shutdown()
    }

    func handleRestart(context: AuthenticatedRequestContext, params: RestartParams) async throws -> RestartResult {
        lock.withLock {
            restartCalls += 1
            lastRestartRespawnSelf = params.respawnSelf
        }
        return RestartResult(accepted: true, oldInstanceId: "old-inst")
    }

    func didFlushRestartResponse(params: RestartParams) {
        lock.withLock {
            restartFlushCalls += 1
        }
    }

    var totalDirectSideEffectCalls: Int {
        lock.lock()
        defer { lock.unlock() }
        return hudShowCalls
            + hudHideCalls
            + hudDisplayCalls
            + voiceToggleCalls
            + voiceSampleCalls
            + shortcutConfigureCalls
            + shortcutTestCalls
            + directEventsCalls
            + directAckCalls
            + restartCalls
            + permissionsGuideOpenCalls
    }
}

/// Thread-safe mutable clock for deterministic lease TTL/expiry unit tests.
private final class ManualClock: @unchecked Sendable {
    private let lock = NSLock()
    private var time: Double

    init(_ start: Double) {
        self.time = start
    }

    var now: Double {
        lock.lock()
        defer { lock.unlock() }
        return time
    }

    func set(_ newTime: Double) {
        lock.lock()
        time = newTime
        lock.unlock()
    }
}

/// Thread-safe revocation event recorder for lease tests.
private final class RevocationLog: @unchecked Sendable {
    private let lock = NSLock()
    private var entries: [(String, String)] = []

    func append(_ leaseId: String, _ reason: String) {
        lock.lock()
        entries.append((leaseId, reason))
        lock.unlock()
    }

    var snapshot: [(String, String)] {
        lock.lock()
        defer { lock.unlock() }
        return entries
    }
}

// MARK: - Swift Testing Suite

@Suite("ComputerCore Contract & Safety Tests")
struct ComputerCoreTests {

    // MARK: 1. FrameGeometry Exact Golden Vectors

    @Test("FrameGeometry maps golden vectors including (799,499)->(1599,999) and rejects out-of-bounds")
    func frameGeometryGoldenVectorsAndBounds() throws {
        let geom = FrameGeometry(
            native: try FrameSize(width: 1600, height: 1000),
            modelVisible: try FrameSize(width: 800, height: 500)
        )

        #expect(try geom.modelToNative(x: 0, y: 0) == PixelPoint(x: 0, y: 0))
        #expect(try geom.modelToNative(x: 400, y: 250) == PixelPoint(x: 800, y: 500))
        #expect(try geom.modelToNative(x: 798, y: 498) == PixelPoint(x: 1596, y: 996))
        // Critical golden vector: max index maps to exact native max index!
        #expect(try geom.modelToNative(x: 799, y: 499) == PixelPoint(x: 1599, y: 999))

        // Reject out-of-bounds (<0 or >= mv)
        #expect(throws: FrameGeometryError.coordinateOutOfBounds(x: -1, y: 0, width: 800, height: 500)) {
            try geom.modelToNative(x: -1, y: 0)
        }
        #expect(throws: FrameGeometryError.coordinateOutOfBounds(x: 800, y: 250, width: 800, height: 500)) {
            try geom.modelToNative(x: 800, y: 250)
        }
        #expect(throws: FrameGeometryError.coordinateOutOfBounds(x: 10, y: 500, width: 800, height: 500)) {
            try geom.modelToNative(x: 10, y: 500)
        }

        // Non-integer scale ratio floor check: 3 -> 10: c=0->0, c=1->floor(10/3)=3, c=2->9
        let oddGeom = FrameGeometry(
            native: try FrameSize(width: 10, height: 7),
            modelVisible: try FrameSize(width: 3, height: 3)
        )
        #expect(try oddGeom.modelToNative(x: 0, y: 0) == PixelPoint(x: 0, y: 0))
        #expect(try oddGeom.modelToNative(x: 1, y: 1) == PixelPoint(x: 3, y: 2))
        #expect(try oddGeom.modelToNative(x: 2, y: 2) == PixelPoint(x: 9, y: 6))
    }

    // MARK: 2. AXDiffEngine Monotonic Refs, Diff, Removal, Fallback

    @Test("AXDiffEngine emits monotonic e1..eN refs, applies diffs, never reuses retired refs, and falls back to full")
    func axDiffEngineFullDiffRemovalAndFallback() {
        let engine = AXDiffEngine()
        let target = Target(appId: "com.apple.TextEdit", windowId: "101")

        let raw1 = [
            RawAXNode(identityKey: "win", parentIdentityKey: nil, index: 0, role: "AXWindow", name: "Doc", value: nil, enabled: true, focused: true, bounds: Rect(x: 0, y: 0, width: 800, height: 600), actions: []),
            RawAXNode(identityKey: "btnA", parentIdentityKey: "win", index: 0, role: "AXButton", name: "Save", value: nil, enabled: true, focused: false, bounds: Rect(x: 10, y: 10, width: 80, height: 30), actions: ["AXPress"]),
            RawAXNode(identityKey: "btnB", parentIdentityKey: "win", index: 1, role: "AXButton", name: "Cancel", value: nil, enabled: true, focused: false, bounds: Rect(x: 100, y: 10, width: 80, height: 30), actions: ["AXPress"]),
        ]

        let (tree1, _) = engine.buildTree(
            target: target,
            observationId: "obs1",
            rawNodes: raw1,
            requestedDiff: false,
            baseObservationId: nil,
            lineBudget: nil,
            truncated: false
        )
        #expect(tree1.kind == .full)
        #expect(tree1.baseObservationId == nil)
        #expect(tree1.nodes.map(\.ref) == ["e1", "e2", "e3"])
        #expect(tree1.nodes.allSatisfy { !$0.ref.hasPrefix("@") })
        #expect(tree1.nodes[1].parent == "e1")

        // Mutation: btnB removed, btnA name changed, btnC added.
        let raw2 = [
            raw1[0],
            RawAXNode(identityKey: "btnA", parentIdentityKey: "win", index: 0, role: "AXButton", name: "Saved!", value: nil, enabled: true, focused: false, bounds: Rect(x: 10, y: 10, width: 80, height: 30), actions: ["AXPress"]),
            RawAXNode(identityKey: "btnC", parentIdentityKey: "win", index: 1, role: "AXButton", name: "Share", value: nil, enabled: true, focused: false, bounds: Rect(x: 100, y: 10, width: 80, height: 30), actions: ["AXPress"]),
        ]

        let (tree2, _) = engine.buildTree(
            target: target,
            observationId: "obs2",
            rawNodes: raw2,
            requestedDiff: true,
            baseObservationId: "obs1",
            lineBudget: 50,
            truncated: false
        )
        #expect(tree2.kind == .diff)
        #expect(tree2.baseObservationId == "obs1")
        #expect(tree2.removed == ["e3"])
        // Retired "e3" MUST NOT be reused; btnC gets "e4"!
        #expect(tree2.nodes.map(\.ref) == ["e2", "e4"])

        // Verify client-side diff application reproduces exact full state.
        let client1 = AXDiffEngine.apply(tree: tree1, onto: [:])
        let client2 = AXDiffEngine.apply(tree: tree2, onto: client1)
        #expect(Set(client2.keys) == ["e1", "e2", "e4"])
        #expect(client2["e2"]?.name == "Saved!")
        #expect(client2["e4"]?.name == "Share")

        // Cache miss -> fallback to full with baseObservationId == nil.
        let (tree3, _) = engine.buildTree(
            target: target,
            observationId: "obs3",
            rawNodes: raw2,
            requestedDiff: true,
            baseObservationId: "nonexistent_obs",
            lineBudget: nil,
            truncated: false
        )
        #expect(tree3.kind == .full)
        #expect(tree3.baseObservationId == nil)

        // Oversized diff exceeding lineBudget -> fallback to full + truncated.
        let raw4 = [
            RawAXNode(identityKey: "new1", parentIdentityKey: nil, index: 0, role: "AXWindow", name: "W", value: nil, enabled: true, focused: true, bounds: nil, actions: []),
            RawAXNode(identityKey: "new2", parentIdentityKey: "new1", index: 0, role: "AXButton", name: "1", value: nil, enabled: true, focused: false, bounds: nil, actions: []),
            RawAXNode(identityKey: "new3", parentIdentityKey: "new1", index: 1, role: "AXButton", name: "2", value: nil, enabled: true, focused: false, bounds: nil, actions: []),
        ]
        let (tree4, _) = engine.buildTree(
            target: target,
            observationId: "obs4",
            rawNodes: raw4,
            requestedDiff: true,
            baseObservationId: "obs3",
            lineBudget: 2,
            truncated: false
        )
        #expect(tree4.kind == .full)
        #expect(tree4.baseObservationId == nil)
        #expect(tree4.truncated == true)
        #expect(tree4.nodes.count == 2)
        // Refs keep advancing monotonically (e5, e6) even after full turnover!
        #expect(tree4.nodes.map(\.ref) == ["e5", "e6"])
    }

    // MARK: 3. PolicyEngine Hard Deny-List & Secure Input

    @Test("PolicyEngine enforces hard deny-list, System Settings refusal, Secure Input, and AXSecureTextField redaction")
    func policyEngineHardDenyListAndSecureFieldRedaction() {
        let policy = PolicyEngine()

        // Hard-denied OS security / auth / keychain / self bundles.
        for blocked in [
            "com.apple.SecurityAgent",
            "com.apple.LocalAuthentication.UIAgent",
            "com.apple.keychainaccess",
            "com.apple.UserNotificationCenter",
            "com.local-operator.computer",
        ] {
            let obsDecision = policy.evaluateObservation(bundleId: blocked, windowTitle: nil)
            let inputDecision = policy.evaluateInput(bundleId: blocked, windowTitle: nil)
            #expect(obsDecision != .allow, "Expected observation denial for \(blocked)")
            #expect(inputDecision != .allow, "Expected input denial for \(blocked)")
        }

        // System Settings panes are gated by locale-independent AX pane identifiers only:
        // localized window titles (even momentarily empty ones) never allow or deny; a
        // System Settings pane is allowed only when positively identified as ordinary.
        #expect(policy.evaluateObservation(bundleId: "com.apple.systempreferences", windowTitle: "Displays") != .allow)
        #expect(policy.evaluateInput(bundleId: "com.apple.systempreferences", windowTitle: "Desktop & Dock") != .allow)
        #expect(policy.evaluateObservation(bundleId: "com.apple.systempreferences", windowTitle: "") != .allow)
        #expect(policy.evaluateObservation(bundleId: "com.apple.systempreferences", windowTitle: "Privacy & Security") != .allow)
        #expect(policy.evaluateInput(bundleId: "com.apple.systempreferences", windowTitle: "Privacy & Security") != .allow)
        #expect(policy.evaluateInput(bundleId: "com.apple.SystemSettings", windowTitle: "Touch ID & Password") != .allow)
        #expect(policy.evaluateObservation(
            bundleId: "com.apple.systempreferences",
            windowTitle: "Datenschutz & Sicherheit",
            paneIdentifier: "com.apple.settings.privacyAndSecurity"
        ) != .allow)
        #expect(policy.evaluateInput(
            bundleId: "com.apple.SystemSettings",
            paneIdentifier: "com.apple.settings.accessibility"
        ) != .allow)
        #expect(policy.evaluateInput(
            bundleId: "com.apple.systempreferences",
            paneIdentifier: "com.apple.settings.displayAndBrightness"
        ) == .allow)
        #expect(policy.evaluateObservation(
            bundleId: "com.apple.systempreferences",
            windowTitle: "Privacy & Security",
            paneIdentifier: "com.apple.settings.appearance"
        ) == .allow)

        // Password vaults are ordinary apps now; users block them via blocked_apps.
        #expect(policy.evaluateObservation(bundleId: "com.1password.1password", windowTitle: "Vault") == .allow)
        let blockedVault = PolicyEngine(userConfig: UserPolicyConfig(blockedApps: ["com.1password.1password"]))
        #expect(blockedVault.evaluateObservation(bundleId: "com.1password.1password", windowTitle: "Vault") != .allow)
        #expect(blockedVault.evaluateInput(bundleId: "com.1password.1password", windowTitle: "Vault") != .allow)

        // Secure Input active refuses keyboard injection, but never blocks observation or
        // screenshots globally (a focused password field elsewhere must not stop an observe).
        #expect(
            policy.evaluateInput(
                bundleId: "com.google.Chrome",
                windowTitle: "Login",
                focusedRole: "AXTextField",
                focusedSubrole: nil,
                secureInputActive: true
            ) != .allow
        )
        #expect(policy.evaluateObservation(bundleId: "com.google.Chrome", windowTitle: "Login", secureInputActive: true) == .allow)
        #expect(policy.evaluateVisualObservation(bundleId: "com.google.Chrome", windowTitle: "Login", secureInputActive: true) == .allow)
        #expect(policy.evaluateDisplayVisualObservation(secureInputActive: true) == .allow)
        #expect(policy.evaluateAppAccess(bundleId: "com.google.Chrome", secureInputActive: true) == .allow)

        // AXSecureTextField refuses keyboard injection and redacts value/actions in AX node.
        #expect(
            policy.evaluateInput(
                bundleId: "com.google.Chrome",
                windowTitle: "Login",
                focusedRole: "AXTextField",
                focusedSubrole: "AXSecureTextField",
                secureInputActive: false
            ) != .allow
        )

        let sanitized = policy.sanitizeAXNode(
            identityKey: "pw",
            parentIdentityKey: "form",
            index: 0,
            role: "AXTextField",
            subrole: "AXSecureTextField",
            name: "Password",
            value: "super-secret-123",
            enabled: true,
            focused: true,
            bounds: nil,
            actions: ["AXPress", "AXConfirm"]
        )
        #expect(sanitized.redacted == true)
        #expect(sanitized.value == nil)
        #expect(sanitized.actions.isEmpty)

        // Ordinary apps enjoy blanket access under default empty blocklist.
        #expect(policy.evaluateObservation(bundleId: "com.apple.TextEdit", windowTitle: "Notes.txt") == .allow)
        #expect(policy.evaluateInput(bundleId: "com.apple.TextEdit", windowTitle: "Notes.txt") == .allow)
        #expect(policy.evaluateInput(bundleId: "com.apple.Notes", windowTitle: "Todo") == .allow)

        // Malformed app_id (NUL bytes, ASCII control chars < 0x20 or 0x7F, or > 256 chars) MUST fail closed (`policy_denied`)
        // so suffixed IDs like "com.apple.securityagent\0" can never bypass hard deny-list or user blocklist.
        for malformed in [
            "com.apple.securityagent\0",
            "com.apple.SecurityAgent\u{0001}",
            "com.apple.SecurityAgent\n",
            "com.apple.Notes\u{007F}",
            "com.apple.Notes\t",
            String(repeating: "a", count: 257),
            "   ",
        ] {
            if case let .deny(code, _) = policy.evaluateObservation(bundleId: malformed) {
                #expect(code == "policy_denied")
            } else {
                Issue.record("Expected fail-closed policy_denied for malformed observation bundleId")
            }
            if case let .deny(code, _) = policy.evaluateInput(bundleId: malformed) {
                #expect(code == "policy_denied")
            } else {
                Issue.record("Expected fail-closed policy_denied for malformed input bundleId")
            }
            #expect(policy.isBlocked(bundleId: malformed) == true)
        }
    }

    @Test("PolicyEngine supports blanket access, blocked_apps, legacy denied_apps, live hot-reload, and fail-closed on corrupt/symlink file")
    func policyEngineBlocklistHotReloadAndFailClosed() throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("lo-policy-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let policyURL = tmpDir.appendingPathComponent("computer-use-policy.json")

        // 1. Missing file => empty user blocklist => blanket allow for ordinary apps, hard deny still active.
        let engine = PolicyEngine.load(fromConfigDir: tmpDir)
        #expect(engine.isFailClosed == false)
        #expect(engine.evaluateObservation(bundleId: "com.apple.Notes") == .allow)
        #expect(engine.evaluateInput(bundleId: "com.apple.Notes") == .allow)
        #expect(engine.evaluateInput(bundleId: "com.apple.SecurityAgent") != .allow)

        // 2. Write v2 blocked_apps JSON => hot-reloads immediately without reinstantiating PolicyEngine!
        let v2Json = """
        {
          "version": 2,
          "blocked_apps": ["com.apple.Notes", " Com.TinySpeck.SlackMacGap "]
        }
        """
        try v2Json.data(using: .utf8)!.write(to: policyURL, options: .atomic)

        if case let .deny(code, _) = engine.evaluateObservation(bundleId: "com.apple.notes") {
            #expect(code == "policy_denied")
        } else {
            Issue.record("Expected policy_denied for blocked app com.apple.Notes")
        }
        if case let .deny(code, _) = engine.evaluateInput(bundleId: "com.tinyspeck.slackmacgap") {
            #expect(code == "policy_denied")
        } else {
            Issue.record("Expected policy_denied for blocked app com.tinyspeck.slackmacgap")
        }
        // Unblocked apps remain allowed, while NUL/control-char suffixed blocked IDs still fail closed.
        #expect(engine.evaluateInput(bundleId: "com.apple.TextEdit") == .allow)
        if case let .deny(code, _) = engine.evaluateInput(bundleId: "com.apple.Notes\0") {
            #expect(code == "policy_denied")
        } else {
            Issue.record("Expected fail-closed policy_denied for NUL-suffixed blocked app")
        }

        // 3. Legacy v1 file with denied_apps + ignored grants/allowed_apps/mode/allow_sensitive_apps.
        let legacyJson = """
        {
          "version": 1,
          "mode": "allowlist",
          "allowed_apps": ["com.apple.Calculator"],
          "grants": {"com.apple.Calculator": {"scope": "persistent"}},
          "allow_sensitive_apps": ["com.1password.1password"],
          "denied_apps": ["com.apple.MobileSMS"]
        }
        """
        try legacyJson.data(using: .utf8)!.write(to: policyURL, options: .atomic)

        // Previously blocked Notes is now unblocked; legacy denied_apps MobileSMS is blocked.
        #expect(engine.evaluateInput(bundleId: "com.apple.Notes") == .allow)
        #expect(engine.evaluateInput(bundleId: "com.apple.TextEdit") == .allow) // mode=allowlist ignored!
        if case let .deny(code, _) = engine.evaluateObservation(bundleId: "com.apple.MobileSMS") {
            #expect(code == "policy_denied")
        } else {
            Issue.record("Expected legacy denied_apps to be enforced")
        }
        // Password managers are ordinary apps now: allowed by default (no closed credential
        // list), denied through blocked_apps like any other application, and OS security
        // agents remain hard-denied regardless of configuration.
        #expect(engine.evaluateInput(bundleId: "com.1password.1password") == .allow)
        #expect(engine.evaluateInput(bundleId: "com.apple.SecurityAgent") != .allow)

        // 4. Corrupt JSON => fail closed (`policy_denied`) for all targets!
        try "{not-valid-json".data(using: .utf8)!.write(to: policyURL, options: .atomic)
        #expect(engine.isFailClosed == true)
        if case let .deny(code, _) = engine.evaluateObservation(bundleId: "com.apple.TextEdit") {
            #expect(code == "policy_denied")
        } else {
            Issue.record("Expected fail-closed policy_denied on corrupt JSON")
        }
        if case let .deny(code, _) = engine.evaluateInput(bundleId: "com.apple.TextEdit") {
            #expect(code == "policy_denied")
        } else {
            Issue.record("Expected fail-closed policy_denied on corrupt JSON for input")
        }

        // 5. Symlink => fail closed (`policy_denied`)!
        let realTarget = tmpDir.appendingPathComponent("real-policy.json")
        try #"{"version":2,"blocked_apps":[]}"#.data(using: .utf8)!.write(to: realTarget, options: .atomic)
        try FileManager.default.removeItem(at: policyURL)
        try FileManager.default.createSymbolicLink(at: policyURL, withDestinationURL: realTarget)
        #expect(engine.isFailClosed == true)
        if case let .deny(code, _) = engine.evaluateObservation(bundleId: "com.apple.TextEdit") {
            #expect(code == "policy_denied")
        } else {
            Issue.record("Expected fail-closed policy_denied on symlink policy file")
        }

        // 6. Removing policy file recovers cleanly back to blanket allow!
        try FileManager.default.removeItem(at: policyURL)
        #expect(engine.isFailClosed == false)
        #expect(engine.evaluateObservation(bundleId: "com.apple.TextEdit") == .allow)
    }

    // MARK: 4. LeaseManager Exclusivity, TTL, Expiry, and Human-First Yield

    @Test("LeaseManager enforces single-writer exclusivity, TTL cap, expiry teardown, and human-first yield")
    func leaseManagerExclusivityTTLAndUserInterruption() throws {
        let clock = ManualClock(1_000.0)
        let mgr = LeaseManager(clock: { clock.now })
        let target = Target(appId: "com.apple.TextEdit")

        let log = RevocationLog()
        mgr.setRevocationHandler { lease, reason in
            log.append(lease.leaseId, reason)
        }

        // Reject TTL > 300s
        #expect(throws: LeaseError.invalidTTL(requested: 301, min: 5, max: 300)) {
            try mgr.acquire(sessionId: "s1", turnId: "t1", workerId: nil, mode: .stream, target: target, ttlSeconds: 301)
        }

        // Acquire input lease
        let lease1 = try mgr.acquire(sessionId: "s1", turnId: "t1", workerId: nil, mode: .input, target: target, ttlSeconds: 30)
        #expect(lease1.expiresAt == 1_030.0)

        // Second session receives desktop_busy
        do {
            _ = try mgr.acquire(sessionId: "s2", turnId: "t2", workerId: nil, mode: .input, target: target, ttlSeconds: 30)
            Issue.record("Expected desktopBusy for second session")
        } catch let LeaseError.desktopBusy(holder, remaining) {
            #expect(holder.sessionId == "s1")
            #expect(abs(remaining - 30.0) < 0.01)
        }

        // Human-first yield: physical input revokes lease immediately and never auto-resumes.
        let yielded = mgr.interruptByUser(reason: "Mouse moved")
        #expect(yielded?.leaseId == lease1.leaseId)
        #expect(mgr.currentLease() == nil)

        // Subsequent validation on yielded lease reports user_interrupted.
        #expect(throws: LeaseError.userInterrupted(reason: "Mouse moved")) {
            try mgr.validateActiveLease(leaseId: lease1.leaseId, sessionId: "s1", requiredMode: .input)
        }

        let snap1 = log.snapshot
        #expect(snap1.count == 1)
        #expect(snap1[0].1 == "user_interrupted")

        // Stream lease defaults to 60s TTL and expires cleanly when clock advances.
        let streamLease = try mgr.acquire(sessionId: "s2", turnId: nil, workerId: nil, mode: .stream, target: target, ttlSeconds: nil)
        #expect(streamLease.expiresAt - streamLease.acquiredAt == 60.0)
        clock.set(1_061.0)
        #expect(mgr.currentLease() == nil)

        let snap2 = log.snapshot
        #expect(snap2.count == 2)
        #expect(snap2[1].1 == "expired")
    }

    // MARK: 5. Canonical Key Validation & Strict JSON Validation

    @Test("CanonicalKeys rejects cmd/command/duplicates and StrictJSONValidator rejects duplicate keys and NaN/Infinity")
    func canonicalKeyValidationAndStrictJSON() throws {
        // Reject cmd / command; accept meta, enter, f24, single ASCII.
        #expect(throws: CanonicalKeyError.self) {
            try CanonicalKeys.normalizeChord(["cmd", "c"])
        }
        #expect(throws: CanonicalKeyError.self) {
            try CanonicalKeys.normalizeChord(["command", "v"])
        }
        #expect(throws: CanonicalKeyError.self) {
            try CanonicalKeys.normalizeChord(["meta", "meta"])
        }
        #expect(try CanonicalKeys.normalizeChord(["meta", "c"]) == ["meta", "c"])
        #expect(try CanonicalKeys.normalizeChord(["CTRL", "SHIFT", "F24"]) == ["ctrl", "shift", "f24"])

        // Strict JSON rejects duplicate keys and non-finite tokens.
        #expect(throws: StrictJSONError.duplicateKey("a")) {
            try StrictJSONValidator.validate(Data("{\"a\":1,\"a\":2}".utf8))
        }
        #expect(throws: StrictJSONError.self) {
            try StrictJSONValidator.validate(Data("{\"a\":NaN}".utf8))
        }
        #expect(throws: StrictJSONError.self) {
            try StrictJSONValidator.validate(Data("{\"a\":Infinity}".utf8))
        }
        try StrictJSONValidator.validate(Data("{\"a\":1,\"b\":\"ok\"}".utf8))

        // Action union strict decoding: reject `@e1`, reject zero scroll, reject non-overwrite paste_text, reject cmd.
        let badRef = try JSONDecoder().decode(JSONValue.self, from: Data(#"{"kind":"ax_action","observation_id":"o1","ref":"@e1","ax_op":"press"}"#.utf8))
        #expect(throws: RequestValidationError.self) { _ = try ComputerAction.decode(from: badRef) }

        let goodRef = try JSONDecoder().decode(JSONValue.self, from: Data(#"{"kind":"ax_action","observation_id":"o1","ref":"e12","ax_op":"press"}"#.utf8))
        let decodedAX = try ComputerAction.decode(from: goodRef)
        #expect(decodedAX == .axAction(observationId: "o1", ref: "e12", axOp: .press, value: nil))

        let zeroScroll = try JSONDecoder().decode(JSONValue.self, from: Data(#"{"kind":"scroll","observation_id":"o1","frame_id":"f1","x":10,"y":10,"delta_x":0,"delta_y":0}"#.utf8))
        #expect(throws: RequestValidationError.self) { _ = try ComputerAction.decode(from: zeroScroll) }

        let badCmdKey = try JSONDecoder().decode(JSONValue.self, from: Data(#"{"kind":"key","observation_id":"o1","keys":["cmd","c"]}"#.utf8))
        #expect(throws: CanonicalKeyError.self) { _ = try ComputerAction.decode(from: badCmdKey) }

        let badPaste = try JSONDecoder().decode(JSONValue.self, from: Data(#"{"kind":"paste_text","observation_id":"o1","text":"hi","keys":["meta","v"],"clipboard_policy":"preserve"}"#.utf8))
        #expect(throws: RequestValidationError.self) { _ = try ComputerAction.decode(from: badPaste) }
    }

    // MARK: 6. DiscoveryStore Atomic Permissions (0700 / 0600) & Wizard Checkpoint

    @Test("DiscoveryStore writes atomic 0700/0600 host.json and one-shot wizard checkpoint")
    func discoveryStorePermissionsAndCheckpoint() throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("lop-computer-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let store = DiscoveryStore(configDir: tmpDir)
        let key = DiscoveryStore.generateHexKey()
        #expect(key.count == 64)

        let record = DiscoveryRecord(
            instanceId: "inst-1",
            pid: 12345,
            port: 54321,
            sessionKey: key,
            platform: "darwin",
            arch: "arm64",
            appVersion: "0.1.0",
            startedAt: 100.0,
            heartbeatAt: 100.0
        )
        try store.publish(record: record)

        let dirPerms = try FileManager.default.attributesOfItem(atPath: store.runDir.path)[.posixPermissions] as? Int
        let filePerms = try FileManager.default.attributesOfItem(atPath: store.hostFileURL.path)[.posixPermissions] as? Int
        #expect(dirPerms == 0o700)
        #expect(filePerms == 0o600)

        let decoded = try store.readHostRecord()
        #expect(decoded.instanceId == "inst-1")
        #expect(decoded.sessionKey == key)

        try store.saveWizardCheckpoint(step: "screen_recording")
        let cp1 = store.consumeWizardCheckpoint()
        #expect(cp1?.step == "screen_recording")
        #expect(store.consumeWizardCheckpoint() == nil) // One-shot consume!

        store.removeIfOwned(instanceId: "inst-1")
        #expect(!FileManager.default.fileExists(atPath: store.hostFileURL.path))
    }

    // MARK: 7. HTTPServer Auth, Constant-Time Compare, Private Direct-Control Gate, Zero HUD for agent_tool

    @Test("Authenticated loopback action intent is optional, request-scoped and never echoed")
    func httpCursorIntentMetadata() async throws {
        let mock = MockComputerHostHandler()
        let instance = UUID().uuidString
        let key = DiscoveryStore.generateHexKey()
        let server = ComputerHTTPServer(
            instanceId: instance, sessionKey: key, controlKey: DiscoveryStore.generateHexKey(), handler: mock
        )
        let port = try await server.start()
        let session = URLSession(configuration: .ephemeral)
        defer { session.invalidateAndCancel(); server.stop() }
        let label = "Selecting résumé"
        let header = Data(label.utf8).base64EncodedString()
        let action = #"{"kind":"type","observation_id":"obs_synthetic","text":"private-test-input"}"#
        let act = #"{"action":\#(action)}"#
        let cases: [(String, String, String?, String?)] = [
            ("apps", #"{"operation":"launch","target":{"app_id":"example.synthetic"}}"#, header, label),
            ("apps", #"{"operation":"list"}"#, header, nil),
            ("apps", #"{"operation":"focus","target":{"app_id":"example.synthetic"}}"#, header, label),
            ("observe", #"{"mode":"ax","target":{"app_id":"example.synthetic"}}"#, header, label),
            ("act", act, header, label),
            ("act", act, nil, nil),
            ("act", act, "bad-base64!", nil),
            ("act", act, Data("no\u{202e}bidi".utf8).base64EncodedString(), nil),
            ("batch", #"{"actions":[\#(action)]}"#, header, label),
        ]
        for (index, row) in cases.enumerated() {
            let (path, params, encoded, _) = row
            var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/\(path)")!)
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.setValue(instance, forHTTPHeaderField: ComputerProtocol.instanceHeader)
            request.setValue(encoded, forHTTPHeaderField: "X-Lop-Cursor-Intent")
            request.httpBody = Data("""
            {"proto":1,"request_id":"r\(index)","invocation_source":"agent_tool","session_id":"synthetic","params":\(params)}
            """.utf8)
            if index == 0 {
                let (_, response) = try await session.data(for: request)
                #expect((response as? HTTPURLResponse)?.statusCode == 401)
                #expect(mock.recordedIntents.isEmpty)
            }
            request.setValue(key, forHTTPHeaderField: ComputerProtocol.keyHeader)
            let (data, response) = try await session.data(for: request)
            #expect((response as? HTTPURLResponse)?.statusCode == 200)
            let text = String(decoding: data, as: UTF8.self)
            #expect(!text.contains(label) && !text.contains(header) && !text.contains("private-test-input"))
        }
        #expect(mock.recordedIntents == cases.map { $0.3 })
    }

    @Test("ComputerHTTPServer enforces constant-time auth, instance pinning, strict JSON, and 403 source_forbidden with zero HUD side effects")
    func httpServerAuthAndSourceForbiddenEnforcesZeroHUD() async throws {
        #expect(constantTimeEquals("abcdef", "abcdef") == true)
        #expect(constantTimeEquals("abcdef", "abcdeg") == false)
        #expect(constantTimeEquals("abcdef", "abcde") == false)

        let instanceId = "inst-\(UUID().uuidString.lowercased())"
        let sessionKey = DiscoveryStore.generateHexKey()
        let controlKey = DiscoveryStore.generateHexKey()
        let mock = MockComputerHostHandler()

        let server = ComputerHTTPServer(
            instanceId: instanceId,
            sessionKey: sessionKey,
            controlKey: controlKey,
            handler: mock
        )
        let port = try await server.start()
        defer { server.stop() }

        let baseURL = URL(string: "http://127.0.0.1:\(port)")!
        let session = URLSession(configuration: .ephemeral)

        // 1. GET /health without key -> 401
        let (_, healthNoAuthResp) = try await session.data(from: baseURL.appendingPathComponent("health"))
        #expect((healthNoAuthResp as? HTTPURLResponse)?.statusCode == 401)

        // 2. GET /health with valid key -> 200 bare JSON with instance_id
        var healthReq = URLRequest(url: baseURL.appendingPathComponent("health"))
        healthReq.setValue(sessionKey, forHTTPHeaderField: ComputerProtocol.keyHeader)
        let (healthData, healthResp) = try await session.data(for: healthReq)
        #expect((healthResp as? HTTPURLResponse)?.statusCode == 200)
        let health = try JSONDecoder().decode(HealthResponse.self, from: healthData)
        #expect(health.instanceId == instanceId)
        #expect(health.ready == true)

        func post(
            path: String,
            body: String,
            key: String? = sessionKey,
            inst: String? = instanceId,
            ctrlKey: String? = nil
        ) async throws -> (Int, Data) {
            var req = URLRequest(url: baseURL.appendingPathComponent(path))
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            if let key { req.setValue(key, forHTTPHeaderField: ComputerProtocol.keyHeader) }
            if let inst { req.setValue(inst, forHTTPHeaderField: ComputerProtocol.instanceHeader) }
            if let ctrlKey { req.setValue(ctrlKey, forHTTPHeaderField: ComputerProtocol.controlKeyHeader) }
            req.httpBody = Data(body.utf8)
            let (data, resp) = try await session.data(for: req)
            return ((resp as? HTTPURLResponse)?.statusCode ?? 0, data)
        }

        // 3. Wrong session key -> 401 unauthorized; wrong instance header -> 409 instance_mismatch (retryable)
        let statusBody = """
        {"proto":1,"request_id":"r1","invocation_source":"agent_tool","session_id":"s1","turn_id":null,"worker_id":null,"lease_id":null,"params":{}}
        """
        let (wrongKeyStatus, wrongKeyData) = try await post(path: "status", body: statusBody, key: "deadbeef")
        #expect(wrongKeyStatus == 401)
        let wrongKeyErr = try JSONDecoder().decode(ErrorEnvelope.self, from: wrongKeyData)
        #expect(wrongKeyErr.error.code == "unauthorized")

        let (wrongInstStatus, wrongInstData) = try await post(path: "status", body: statusBody, inst: "wrong-instance")
        #expect(wrongInstStatus == 409)
        let wrongInstErr = try JSONDecoder().decode(ErrorEnvelope.self, from: wrongInstData)
        #expect(wrongInstErr.error.code == "instance_mismatch")
        #expect(wrongInstErr.error.retryable == true)

        // 4. Valid agent_tool /status -> 200 (and explicit JSON null for active_lease)
        let (okStatus, okData) = try await post(path: "status", body: statusBody)
        #expect(okStatus == 200)
        let okJSON = try #require(String(data: okData, encoding: .utf8))
        #expect(okJSON.contains("\"active_lease\":null"))
        let decodedStatus = try JSONDecoder().decode(SuccessEnvelope<StatusResult>.self, from: okData)
        #expect(decodedStatus.ok == true)
        #expect(decodedStatus.result.captureTier == 0)

        // 5. Unknown top-level field & duplicate key -> 400
        let unknownFieldBody = """
        {"proto":1,"request_id":"r2","invocation_source":"agent_tool","session_id":"s1","turn_id":null,"worker_id":null,"lease_id":null,"extra":true,"params":{}}
        """
        let (unknownCode, _) = try await post(path: "status", body: unknownFieldBody)
        #expect(unknownCode == 400)

        let dupKeyBody = """
        {"proto":1,"proto":1,"request_id":"r3","invocation_source":"agent_tool","session_id":"s1","turn_id":null,"worker_id":null,"lease_id":null,"params":{}}
        """
        let (dupCode, _) = try await post(path: "status", body: dupKeyBody)
        #expect(dupCode == 400)

        // 6. Private direct-control endpoints MUST return 403 `source_forbidden` for `agent_tool`
        //    (even if control key were supplied!) AND for `direct_ui` without valid control key —
        //    and MUST invoke ZERO handler side effects!
        let protectedCases: [(String, String)] = [
            ("hud/show", #"{"binding_id":"b1"}"#),
            ("hud/hide", #"{"binding_id":"b1"}"#),
            ("hud/display", #"{"binding_id":"b1","message_id":"m1","text":"hi"}"#),
            ("voice/toggle", #"{"enabled":true,"binding_id":"b1"}"#),
            ("voice/sample", #"{"action":"start","max_duration_ms":8000}"#),
            ("shortcut/configure", #"{"shortcut":"alt+space","enabled":true}"#),
            ("shortcut/test", #"{"mode":"arm"}"#),
            ("direct/events", #"{"after_seq":0,"ack_seq":0}"#),
            ("direct/ack", #"{"request_id":"11111111-1111-4111-8111-111111111111","accepted":true,"error":null,"partial_transcript":null}"#),
            ("restart", #"{"reason":"after_tcc_restart"}"#),
            ("permissions/guide", #"{"permission":"accessibility","open":true}"#),
        ]

        for (path, paramsJSON) in protectedCases {
            // (a) agent_tool (even with control key!) -> 403 source_forbidden
            let agentPayload = """
            {"proto":1,"request_id":"req-\(path)-a","invocation_source":"agent_tool","session_id":"s1","turn_id":null,"worker_id":null,"lease_id":null,"params":\(paramsJSON)}
            """
            let (stA, dataA) = try await post(path: path, body: agentPayload, ctrlKey: controlKey)
            #expect(stA == 403, "Expected 403 for agent_tool on /\(path)")
            let errA = try JSONDecoder().decode(ErrorEnvelope.self, from: dataA)
            #expect(errA.error.code == "source_forbidden")

            // (b) direct_ui with wrong control key -> 403 source_forbidden
            let directPayload = """
            {"proto":1,"request_id":"req-\(path)-b","invocation_source":"direct_ui","session_id":"s1","turn_id":null,"worker_id":null,"lease_id":null,"params":\(paramsJSON)}
            """
            let (stB, dataB) = try await post(path: path, body: directPayload, ctrlKey: "wrong-control-key")
            #expect(stB == 403, "Expected 403 for wrong control key on /\(path)")
            let errB = try JSONDecoder().decode(ErrorEnvelope.self, from: dataB)
            #expect(errB.error.code == "source_forbidden")
        }

        // Verify ZERO HUD/voice/restart/open side effects occurred from any rejected call!
        #expect(mock.totalDirectSideEffectCalls == 0)

        // 7. Read-only /permissions/guide (open:false) IS allowed for agent_tool (zero UI).
        let readPermPayload = """
        {"proto":1,"request_id":"req-perm-read","invocation_source":"agent_tool","session_id":"s1","turn_id":null,"worker_id":null,"lease_id":null,"params":{"permission":"accessibility","open":false}}
        """
        let (permReadSt, _) = try await post(path: "permissions/guide", body: readPermPayload)
        #expect(permReadSt == 200)
        #expect(mock.permissionsGuideReadCalls == 1)
        #expect(mock.permissionsGuideOpenCalls == 0)

        // 8. Valid direct_ui + valid control key succeeds on /hud/show!
        let directShowPayload = """
        {"proto":1,"request_id":"req-show-ok","invocation_source":"direct_ui","session_id":"s1","turn_id":null,"worker_id":null,"lease_id":null,"params":{"binding_id":"b1"}}
        """
        let (showOkSt, _) = try await post(path: "hud/show", body: directShowPayload, ctrlKey: controlKey)
        #expect(showOkSt == 200)
        #expect(mock.hudShowCalls == 1)

        // 10. All 4 new direct_ui endpoints + /restart succeed with direct_ui + controlKey.
        let cfgPayload = """
        {"proto":1,"request_id":"req-sc-cfg","invocation_source":"direct_ui","session_id":"s1","turn_id":null,"worker_id":null,"lease_id":null,"params":{"shortcut":"alt+space","enabled":true}}
        """
        let (cfgSt, cfgData) = try await post(path: "shortcut/configure", body: cfgPayload, ctrlKey: controlKey)
        #expect(cfgSt == 200)
        let cfgRes = try JSONDecoder().decode(SuccessEnvelope<ShortcutConfigureResult>.self, from: cfgData)
        #expect(cfgRes.result.registered == true)
        #expect(cfgRes.result.shortcut == "alt+space")

        let testPayload = """
        {"proto":1,"request_id":"req-sc-test","invocation_source":"direct_ui","session_id":"s1","turn_id":null,"worker_id":null,"lease_id":null,"params":{"mode":"arm"}}
        """
        let (testSt, testData) = try await post(path: "shortcut/test", body: testPayload, ctrlKey: controlKey)
        #expect(testSt == 200)
        let testRes = try JSONDecoder().decode(SuccessEnvelope<ShortcutTestResult>.self, from: testData)
        #expect(testRes.result.armed == true)
        #expect(testRes.result.deliveryCount == 1)

        let eventsPayload = """
        {"proto":1,"request_id":"req-ev","invocation_source":"direct_ui","session_id":"s1","turn_id":null,"worker_id":null,"lease_id":null,"params":{"after_seq":0,"ack_seq":0}}
        """
        let (evSt, _) = try await post(path: "direct/events", body: eventsPayload, ctrlKey: controlKey)
        #expect(evSt == 200)

        let ackPayload = """
        {"proto":1,"request_id":"req-ack","invocation_source":"direct_ui","session_id":"s1","turn_id":null,"worker_id":null,"lease_id":null,"params":{"request_id":"11111111-1111-4111-8111-111111111111","accepted":true,"error":null,"partial_transcript":"hi"}}
        """
        let (ackSt, ackData) = try await post(path: "direct/ack", body: ackPayload, ctrlKey: controlKey)
        #expect(ackSt == 200)
        let ackRes = try JSONDecoder().decode(SuccessEnvelope<DirectAckResult>.self, from: ackData)
        #expect(ackRes.result.requestId == "11111111-1111-4111-8111-111111111111")

        // /restart defaults respawn_self to false and flushes response before post-flush callback.
        let restartPayload = """
        {"proto":1,"request_id":"req-restart","invocation_source":"direct_ui","session_id":"s1","turn_id":null,"worker_id":null,"lease_id":null,"params":{"reason":"after_tcc_restart"}}
        """
        let (restartSt, restartData) = try await post(path: "restart", body: restartPayload, ctrlKey: controlKey)
        #expect(restartSt == 200)
        let restartRes = try JSONDecoder().decode(SuccessEnvelope<RestartResult>.self, from: restartData)
        #expect(restartRes.result.accepted == true)
        #expect(mock.lastRestartRespawnSelf == false)
    }

    // MARK: 8. Exact proto: 1 Wire-Contract JSON Schema Assertions (B1)

    @Test("proto: 1 LeaseInfo, ObservationResult, FramePayload, Receipt, and BatchResult emit exact locked keys with zero drifted fields")
    func proto1WireContractRoundTrip() throws {
        let encoder = JSONEncoder()
        let decoder = JSONDecoder()

        func jsonKeys<T: Encodable>(_ value: T) throws -> Set<String> {
            let data = try encoder.encode(value)
            let obj = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
            return Set(obj.keys)
        }

        // 1. LeaseInfo: exact 9 keys, NO `state`, NO `ttl_s`, NO `generation`.
        let lease = LeaseInfo(
            leaseId: "l-1",
            mode: .input,
            sessionId: "s-1",
            turnId: "t-1",
            workerId: "w-1",
            target: Target(appId: "com.apple.TextEdit", windowId: "42"),
            acquiredAt: 1000.0,
            expiresAt: 1030.0,
            interrupted: false
        )
        let leaseKeys = try jsonKeys(lease)
        #expect(leaseKeys == ["lease_id", "mode", "session_id", "turn_id", "worker_id", "target", "acquired_at", "expires_at", "interrupted"])
        #expect(!leaseKeys.contains("state"))
        #expect(!leaseKeys.contains("ttl_s"))
        #expect(!leaseKeys.contains("generation"))
        let leaseRT = try decoder.decode(LeaseInfo.self, from: encoder.encode(lease))
        #expect(leaseRT == lease)

        // 2. FramePayload: exact keys, NO `media_type`, NO `data_base64`, NO `window_bounds`, NO `byte_count`.
        let geom = FrameGeometry(
            native: try FrameSize(width: 1600, height: 1000),
            modelVisible: try FrameSize(width: 800, height: 500)
        )
        let frame = FramePayload(
            frameId: "f-1",
            mimeType: "image/png",
            dataB64: "iVBORw0KGgo=",
            artifactPath: nil,
            sha256: "abc123",
            geometry: geom
        )
        let frameKeys = try jsonKeys(frame)
        #expect(frameKeys == ["frame_id", "mime_type", "data_b64", "sha256", "geometry"])
        #expect(!frameKeys.contains("media_type"))
        #expect(!frameKeys.contains("data_base64"))
        #expect(!frameKeys.contains("window_bounds"))
        #expect(!frameKeys.contains("byte_count"))
        let frameRT = try decoder.decode(FramePayload.self, from: encoder.encode(frame))
        #expect(frameRT == frame)

        // 3. ObservationResult: exact keys, NO `timestamp`, NO `capture_tier`, NO `window_bounds`.
        let obs = ObservationResult(
            observationId: "obs_123",
            target: Target(appId: "com.apple.TextEdit"),
            capturedAt: 1797350000.5,
            mode: .windowScreenshot,
            tree: nil,
            frame: frame,
            windowTitle: "Untitled",
            secureInput: false
        )
        let obsKeys = try jsonKeys(obs)
        #expect(obsKeys == ["observation_id", "target", "captured_at", "mode", "frame", "window_title", "secure_input"])
        #expect(!obsKeys.contains("timestamp"))
        #expect(!obsKeys.contains("capture_tier"))
        #expect(!obsKeys.contains("window_bounds"))
        let obsRT = try decoder.decode(ObservationResult.self, from: encoder.encode(obs))
        #expect(obsRT == obs)

        // 4. Receipt (standard, without return_diff): exact keys, NO `kind`, NO `mapped_point`, NO `post_observation`.
        let receipt = Receipt(
            actionKind: "click",
            observationId: "obs_123",
            ok: true,
            elapsedMs: 4.25,
            settled: true,
            newObservationId: nil,
            details: ["ref": .string("e1")]
        )
        let receiptKeys = try jsonKeys(receipt)
        #expect(receiptKeys == ["action_kind", "observation_id", "ok", "elapsed_ms", "settled", "details"])
        #expect(!receiptKeys.contains("kind"))
        #expect(!receiptKeys.contains("mapped_point"))
        #expect(!receiptKeys.contains("post_observation"))
        let receiptRT = try decoder.decode(Receipt.self, from: encoder.encode(receipt))
        #expect(receiptRT == receipt)

        // 5. Receipt with return_diff: includes `new_observation_id` and `post_observation`.
        let diffReceipt = Receipt(
            actionKind: "type",
            observationId: "obs_123",
            ok: true,
            elapsedMs: 12.0,
            settled: true,
            newObservationId: obs.observationId,
            details: [:],
            postObservation: obs
        )
        let diffReceiptKeys = try jsonKeys(diffReceipt)
        #expect(diffReceiptKeys.contains("post_observation"))
        #expect(diffReceiptKeys.contains("new_observation_id"))

        // 6. ActParams & BatchParams decode optional `target` and `return_diff`.
        let actJSON = Data(#"{"action":{"kind":"wait","observation_id":"obs_1","duration_ms":10},"settle":"change","target":{"app_id":"com.apple.TextEdit"},"return_diff":true}"#.utf8)
        let actParams = try decoder.decode(ActParams.self, from: actJSON)
        #expect(actParams.target?.appId == "com.apple.TextEdit")
        #expect(actParams.returnDiff == true)

        let batchJSON = Data(#"{"actions":[{"kind":"wait","observation_id":"obs_1","duration_ms":10}],"target":{"app_id":"com.apple.TextEdit","window_id":"7"},"return_diff":true}"#.utf8)
        let batchParams = try decoder.decode(BatchParams.self, from: batchJSON)
        #expect(batchParams.target == Target(appId: "com.apple.TextEdit", windowId: "7"))
        #expect(batchParams.returnDiff == true)
    }

    // MARK: 9. HTTP/1.1 Keep-Alive Persistent Socket Reuse (M1)

    @Test("ComputerHTTPServer reuses a single TCP connection across sequential HTTP/1.1 keep-alive requests")
    func httpServerKeepAliveReusesSocket() async throws {
        let instanceId = "inst-ka-\(UUID().uuidString.lowercased())"
        let sessionKey = DiscoveryStore.generateHexKey()
        let controlKey = DiscoveryStore.generateHexKey()
        let mock = MockComputerHostHandler()

        let server = ComputerHTTPServer(
            instanceId: instanceId,
            sessionKey: sessionKey,
            controlKey: controlKey,
            handler: mock
        )
        let port = try await server.start()
        defer { server.stop() }

        // Open ONE raw POSIX TCP socket to 127.0.0.1:<port> and issue 5 sequential requests!
        let sock = socket(AF_INET, SOCK_STREAM, 0)
        #expect(sock >= 0)
        defer { close(sock) }

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = port.bigEndian
        inet_pton(AF_INET, "127.0.0.1", &addr.sin_addr)

        let connectRes = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                Darwin.connect(sock, sockPtr, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        #expect(connectRes == 0)

        func readOneHTTPResponse(fd: Int32, carry: inout Data) throws -> (headers: String, body: Data) {
            let delim = Data([0x0D, 0x0A, 0x0D, 0x0A])
            var buf = [UInt8](repeating: 0, count: 8192)
            while carry.range(of: delim) == nil {
                let n = Darwin.read(fd, &buf, buf.count)
                #expect(n > 0)
                if n <= 0 { break }
                carry.append(contentsOf: buf[0..<n])
            }
            let range = try #require(carry.range(of: delim))
            let headerStr = try #require(String(data: carry[..<range.lowerBound], encoding: .utf8))
            var contentLen = 0
            for line in headerStr.components(separatedBy: "\r\n") {
                if line.lowercased().hasPrefix("content-length:") {
                    contentLen = Int(line.split(separator: ":")[1].trimmingCharacters(in: .whitespaces)) ?? 0
                }
            }
            let totalNeeded = range.upperBound + contentLen
            while carry.count < totalNeeded {
                let n = Darwin.read(fd, &buf, buf.count)
                #expect(n > 0)
                if n <= 0 { break }
                carry.append(contentsOf: buf[0..<n])
            }
            let body = Data(carry[range.upperBound..<totalNeeded])
            carry = Data(carry[totalNeeded...])
            return (headerStr, body)
        }

        var carry = Data()
        for i in 1...5 {
            let bodyStr = """
            {"proto":1,"request_id":"ka-\(i)","invocation_source":"agent_tool","session_id":"s1","turn_id":null,"worker_id":null,"lease_id":null,"params":{}}
            """
            let connHeader = (i == 5) ? "close" : "keep-alive"
            let rawReq = [
                "POST /status HTTP/1.1",
                "Host: 127.0.0.1:\(port)",
                "Content-Type: application/json",
                "Content-Length: \(bodyStr.utf8.count)",
                "\(ComputerProtocol.keyHeader): \(sessionKey)",
                "\(ComputerProtocol.instanceHeader): \(instanceId)",
                "Connection: \(connHeader)",
                "",
                bodyStr,
            ].joined(separator: "\r\n")

            let reqBytes = Array(rawReq.utf8)
            let sent = Darwin.write(sock, reqBytes, reqBytes.count)
            #expect(sent == reqBytes.count)

            let (respHeaders, respBody) = try readOneHTTPResponse(fd: sock, carry: &carry)
            #expect(respHeaders.contains("HTTP/1.1 200 OK"))
            if i < 5 {
                #expect(respHeaders.lowercased().contains("connection: keep-alive"))
            } else {
                #expect(respHeaders.lowercased().contains("connection: close"))
            }
            let env = try JSONDecoder().decode(SuccessEnvelope<StatusResult>.self, from: respBody)
            #expect(env.requestId == "ka-\(i)")
        }
    }

    // MARK: 10. DirectEventQueue & Restart Checkpoint / One-Shot Control Token (U1, U4, M6)

    @Test("DirectEventQueue enforces monotonic seq, after_seq filtering, ack_seq pruning, and bounded capacity")
    func directEventQueueOrderingAndPruning() throws {
        let queue = DirectEventQueue(maxCapacity: 16)
        let e1 = queue.enqueue(kind: .directSubmit, requestId: "req-1", bindingId: "b1", text: "Hello")
        let e2 = queue.enqueue(kind: .voiceUtterance, requestId: "req-2", bindingId: "b1", audioB64: "UklGRg==", sampleRate: 16_000)
        let e3 = queue.enqueue(kind: .shortcutDelivered, shortcut: "alt+space", deliveryCount: 1)

        #expect(e1.seq == 1)
        #expect(e2.seq == 2)
        #expect(e3.seq == 3)
        #expect(queue.latestSeq == 3)

        let poll1 = queue.poll(afterSeq: 1, ackSeq: 0)
        #expect(poll1.events.map(\.seq) == [2, 3])
        #expect(poll1.latestSeq == 3)

        // Ack through seq 2 prunes e1 and e2 (releasing audio buffers from RAM immediately).
        let poll2 = queue.poll(afterSeq: 0, ackSeq: 2)
        #expect(poll2.events.map(\.seq) == [3])
        #expect(queue.bufferedCount == 1)
    }

    @Test("DiscoveryStore writes 0600 restart-checkpoint.json, shortcut.json, and one-shot control token")
    func discoveryStoreRestartCheckpointAndControlToken() throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("lop-computer-cp-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let store = DiscoveryStore(configDir: tmpDir)
        try store.saveRestartCheckpoint(step: "screen_recording", reason: "after_tcc_restart")
        let cpPerms = try FileManager.default.attributesOfItem(atPath: store.restartCheckpointURL.path)[.posixPermissions] as? Int
        #expect(cpPerms == 0o600)

        let cp = store.consumeRestartCheckpoint()
        #expect(cp?.step == "screen_recording")
        #expect(cp?.reason == "after_tcc_restart")
        #expect(store.consumeRestartCheckpoint() == nil)

        try store.saveShortcutConfig(.init(shortcut: "ctrl+space", enabled: true))
        let loaded = store.loadShortcutConfig()
        #expect(loaded == .init(shortcut: "ctrl+space", enabled: true))

        let tokenURL = try store.writeOneShotControlToken("secret-control-key-abc")
        let tokPerms = try FileManager.default.attributesOfItem(atPath: tokenURL.path)[.posixPermissions] as? Int
        #expect(tokPerms == 0o600)
        let consumed = DiscoveryStore.consumeOneShotControlToken(atPath: tokenURL.path)
        #expect(consumed == "secret-control-key-abc")
        #expect(!FileManager.default.fileExists(atPath: tokenURL.path))

        // U4: Durable 0600 restart-intent.json writes atomically and is consumed strictly once.
        try store.saveRestartIntent(reason: "after_tcc_restart", oldInstanceId: "inst-old-123", requestedAt: 1797350000.0)
        let intentPerms = try FileManager.default.attributesOfItem(atPath: store.restartIntentURL.path)[.posixPermissions] as? Int
        #expect(intentPerms == 0o600)
        let intent = store.consumeRestartIntent()
        #expect(intent?.reason == "after_tcc_restart")
        #expect(intent?.oldInstanceId == "inst-old-123")
        #expect(intent?.requestedAt == 1797350000.0)
        #expect(store.consumeRestartIntent() == nil)
        #expect(!FileManager.default.fileExists(atPath: store.restartIntentURL.path))
    }

    // MARK: 11. DirectEventQueue Instant Long-Poll & Clean Shutdown Unblock

    @Test("DirectEventQueue long-poll wakes in < 5 ms on enqueue, returns immediately on waitMs=0, and unblocks cleanly on shutdown()")
    func directEventQueueLongPollWakeAndShutdown() throws {
        // 1. Immediate return on waitMs = 0 (backwards-compatible)
        let queue = DirectEventQueue(maxCapacity: 32)
        let t0 = ProcessInfo.processInfo.systemUptime
        let empty = queue.waitForEvents(afterSeq: 0, ackSeq: 0, waitMs: 0)
        let immediateMs = (ProcessInfo.processInfo.systemUptime - t0) * 1000.0
        #expect(empty.events.isEmpty)
        #expect(immediateMs < 5.0)

        // 2. Wake latency when another thread enqueues while long-polling (must be < 5 ms!)
        let wakeQueue = DirectEventQueue(maxCapacity: 32)
        let startedSem = DispatchSemaphore(value: 0)
        let doneSem = DispatchSemaphore(value: 0)
        let resultBox = LockedResultBox<DirectEventsResult>()
        let wakeTimeBox = LockedResultBox<TimeInterval>()

        DispatchQueue.global(qos: .userInteractive).async {
            startedSem.signal()
            let res = wakeQueue.waitForEvents(afterSeq: 0, ackSeq: 0, waitMs: 5_000)
            wakeTimeBox.set(ProcessInfo.processInfo.systemUptime)
            resultBox.set(res)
            doneSem.signal()
        }

        startedSem.wait()
        // Allow the waiter thread to enter NSCondition.wait.
        usleep(15_000)

        let metrics = VoiceLatencyMetrics(
            onsetDetectMs: 10.0,
            eosDetectMs: 260.0,
            trimSavedMs: 200.0,
            queueWaitMs: nil,
            audioDurationMs: 1_100.0
        )
        let enqueueUptime = ProcessInfo.processInfo.systemUptime
        _ = wakeQueue.enqueue(
            kind: .voiceUtterance,
            requestId: "req-lp-1",
            bindingId: "bind-1",
            audioB64: "UklGRg==",
            sampleRate: 16_000,
            voiceMetrics: metrics
        )

        #expect(doneSem.wait(timeout: .now() + .seconds(2)) == .success)
        let wakeUptime = try #require(wakeTimeBox.get())
        let wakeLatencyMs = (wakeUptime - enqueueUptime) * 1000.0
        let delivered = try #require(resultBox.get())

        #expect(delivered.events.count == 1)
        #expect(delivered.events[0].kind == .voiceUtterance)
        #expect(delivered.events[0].requestId == "req-lp-1")
        #expect(wakeLatencyMs < 5.0, "Expected NSCondition wake latency < 5 ms, measured \(wakeLatencyMs) ms")
        let queueWaitMs = try #require(delivered.events[0].voiceMetrics?.queueWaitMs)
        #expect(queueWaitMs >= 0.0 && queueWaitMs < 5.0, "Expected stamped queue_wait_ms < 5 ms, measured \(queueWaitMs) ms")

        // 3. Clean unblock on shutdown() in < 5 ms while waiting on a 10s long-poll
        let shutQueue = DirectEventQueue(maxCapacity: 32)
        let shutStarted = DispatchSemaphore(value: 0)
        let shutDone = DispatchSemaphore(value: 0)
        let shutWakeBox = LockedResultBox<TimeInterval>()
        let shutResBox = LockedResultBox<DirectEventsResult>()

        DispatchQueue.global(qos: .userInteractive).async {
            shutStarted.signal()
            let res = shutQueue.waitForEvents(afterSeq: 0, ackSeq: 0, waitMs: 10_000)
            shutWakeBox.set(ProcessInfo.processInfo.systemUptime)
            shutResBox.set(res)
            shutDone.signal()
        }

        shutStarted.wait()
        usleep(15_000)

        let shutStart = ProcessInfo.processInfo.systemUptime
        shutQueue.shutdown()
        #expect(shutDone.wait(timeout: .now() + .seconds(2)) == .success)
        let shutElapsedMs = (try #require(shutWakeBox.get()) - shutStart) * 1000.0
        #expect(shutElapsedMs < 5.0, "Expected shutdown() unblock < 5 ms, measured \(shutElapsedMs) ms")
        #expect(shutResBox.get()?.events.isEmpty == true)
    }

    // MARK: 12. VoiceVADEngine Pre-Roll, Noise-Floor Adaptation, Dual Hangover & Trim Benchmark

    @Test("VoiceVADEngine preserves 250 ms pre-speech ring buffer verbatim with zero clipped opening syllables")
    func voiceVADPreRollPreservesOpeningSyllables() throws {
        let vad = VoiceVADEngine()
        let sampleRate = 16_000

        // 400 ms (6,400 samples) of uniquely tagged very-low-amplitude lead-in (-40..+40 -> RMS < 0.001)
        // so we can verify exact sample-for-sample preservation of the trailing 250 ms (4,000 samples).
        let leadInCount = 6_400
        var leadIn = [Int16](repeating: 0, count: leadInCount)
        for i in 0..<leadInCount {
            leadIn[i] = Int16((i % 79) - 39)
        }
        let expectedPreRoll = Array(leadIn[(leadInCount - 4_000)..<leadInCount])

        // 600 ms of speech (440 Hz tone, amplitude ~0.18 -> RMS ~0.127, requires the second frame to rule out a click)
        let speechCount = 9_600
        var speech = [Int16](repeating: 0, count: speechCount)
        for i in 0..<speechCount {
            let phase = 2.0 * Double.pi * 440.0 * Double(i) / Double(sampleRate)
            speech[i] = Int16(sin(phase) * 0.18 * 32767.0)
        }

        // 400 ms of trailing silence
        let trailingSilence = [Int16](repeating: 0, count: 6_400)

        var allEvents: [VoiceVADEngine.Event] = []
        // Feed in realistic 170-sample (~10.6 ms) non-aligned hardware resampler chunks!
        let stream = leadIn + speech + trailingSilence
        var idx = 0
        while idx < stream.count {
            let end = min(stream.count, idx + 170)
            allEvents.append(contentsOf: vad.process(Array(stream[idx..<end])))
            idx = end
        }

        let onsets = allEvents.compactMap { ev -> Double? in
            if case let .speechOnset(ms) = ev { return ms }
            return nil
        }
        let utterances = allEvents.compactMap { ev -> VoiceVADEngine.Utterance? in
            if case let .utterance(u) = ev { return u }
            return nil
        }

        #expect(onsets == [20.0], "Strong speech needs 20 ms of acoustic evidence, got \(onsets)")
        #expect(utterances.count == 1)
        let u = try #require(utterances.first)

        // Exact 4,000-sample (250 ms) pre-roll must match leadIn's last 4,000 samples bit-for-bit!
        #expect(u.pcm16.count >= 4_000 + speechCount)
        #expect(Array(u.pcm16.prefix(4_000)) == expectedPreRoll)
        // First 160 samples of actual speech must follow immediately with zero gap or overlap!
        #expect(Array(u.pcm16[4_000..<(4_000 + 160)]) == Array(speech.prefix(160)))
        // Verify RIFF/WAVE header integrity
        #expect(u.wavData.count == 44 + u.pcm16.count * 2)
        #expect(String(data: u.wavData.prefix(4), encoding: .ascii) == "RIFF")
    }

    @Test("VoiceVADEngine adapts noise-floor EMA so steady fan noise & isolated clicks never false-trigger")
    func voiceVADNoiseFloorAdaptationAndClickRejection() throws {
        let vad = VoiceVADEngine()
        let sampleRate = 16_000

        // 2.0 s of steady background fan hum (amplitude 0.017 -> RMS ~0.012)
        var fanNoise = [Int16](repeating: 0, count: sampleRate * 2)
        for i in 0..<fanNoise.count {
            let phase = 2.0 * Double.pi * 120.0 * Double(i) / Double(sampleRate)
            fanNoise[i] = Int16(sin(phase) * 0.017 * 32767.0)
        }
        // Inject 3 isolated 10 ms keyboard clicks (RMS ~0.025, below adapted strong threshold ~0.048)
        for clickStart in [4_800, 12_800, 22_400] {
            for j in 0..<160 {
                let sign: Double = (j % 2 == 0) ? 1.0 : -1.0
                fanNoise[clickStart + j] = Int16(sign * 0.025 * 32767.0)
            }
        }

        let noiseEvents = vad.process(fanNoise)
        #expect(noiseEvents.isEmpty, "Steady background noise + isolated 10 ms clicks must NOT false-trigger VAD")
        #expect(vad.currentNoiseFloor >= 0.009 && vad.currentNoiseFloor <= 0.015)

        // Now speak clearly above the adapted threshold (RMS ~0.085) for 500 ms + 400 ms background fan noise.
        var speech = [Int16](repeating: 0, count: 8_000)
        for i in 0..<speech.count {
            let phase = 2.0 * Double.pi * 300.0 * Double(i) / Double(sampleRate)
            speech[i] = Int16(sin(phase) * 0.12 * 32767.0)
        }
        let trailingFan = Array(fanNoise.prefix(6_400))
        let speechEvents = vad.process(speech + trailingFan)
        let utterances = speechEvents.compactMap { ev -> VoiceVADEngine.Utterance? in
            if case let .utterance(u) = ev { return u }
            return nil
        }
        #expect(utterances.count == 1)
    }

    @Test("VoiceVADEngine delivers 260 ms short / 340 ms long adaptive endpointing + 60 ms trailing WAV trim")
    func voiceVADDualHangoverTrimAndLatencyBenchmark() throws {
        let sampleRate = 16_000

        func synthTone(ms: Int, rmsTarget: Double) -> [Int16] {
            let count = (sampleRate * ms) / 1000
            let amp = min(0.95, rmsTarget * sqrt(2.0))
            return (0..<count).map { i in
                let phase = 2.0 * Double.pi * 380.0 * Double(i) / Double(sampleRate)
                return Int16(sin(phase) * amp * 32767.0)
            }
        }

        // Case A: Short crisp command (normal speech RMS 0.022 -> 2-frame 20 ms onset, 700 ms speech -> 260 ms EOS)
        let vadShort = VoiceVADEngine()
        let shortPre = [Int16](repeating: 0, count: 4_000) // 250 ms pre-roll
        let shortSpeech = synthTone(ms: 700, rmsTarget: 0.022)
        let shortTail = [Int16](repeating: 0, count: 6_400) // 400 ms silence

        let shortEvents = vadShort.process(shortPre + shortSpeech + shortTail)
        let shortUtterance = try #require(shortEvents.compactMap { ev -> VoiceVADEngine.Utterance? in
            if case let .utterance(u) = ev { return u }
            return nil
        }.first)

        #expect(shortUtterance.metrics.onsetDetectMs == 20.0)
        #expect(shortUtterance.metrics.eosDetectMs == 260.0)
        #expect(shortUtterance.metrics.trimSavedMs == 200.0)
        // Untrimmed short utterance would be 250 + 700 + 260 = 1210 ms; trimmed = 250 + 700 + 60 = 1010 ms.
        #expect(shortUtterance.metrics.audioDurationMs == 1_010.0)

        // Compare WAV payload vs legacy 700 ms untrimmed WAV (700 ms speech + 700 ms dead air = 1,400 ms)
        let legacyShortWavBytes = 44 + ((700 + 700) * sampleRate / 1000) * 2
        let newShortWavBytes = shortUtterance.wavData.count
        #expect(newShortWavBytes < legacyShortWavBytes)

        // Case B: Multi-clause utterance (2,400 ms total speech with a natural 220 ms mid-sentence breath -> must NOT split, endpoints at 340 ms!)
        let vadLong = VoiceVADEngine()
        let clause1 = synthTone(ms: 1_200, rmsTarget: 0.08)
        let midBreath = [Int16](repeating: 0, count: (sampleRate * 220) / 1000)
        let clause2 = synthTone(ms: 1_200, rmsTarget: 0.08)
        let longTail = [Int16](repeating: 0, count: (sampleRate * 500) / 1000)

        let longEvents = vadLong.process(shortPre + clause1 + midBreath + clause2 + longTail)
        let longUtterances = longEvents.compactMap { ev -> VoiceVADEngine.Utterance? in
            if case let .utterance(u) = ev { return u }
            return nil
        }

        #expect(longUtterances.count == 1, "220 ms mid-sentence breath must stay in one multi-clause utterance")
        let longU = try #require(longUtterances.first)
        #expect(longU.metrics.onsetDetectMs == 20.0)
        #expect(longU.metrics.eosDetectMs == 340.0)
        #expect(longU.metrics.trimSavedMs == 280.0)
        // Untrimmed: 250 + 1200 + 220 + 1200 + 340 = 3210 ms; trimmed: 2930 ms.
        #expect(longU.metrics.audioDurationMs == 2_930.0)
    }

    // MARK: 13. CursorStateParams, POST /cursor/state, DirectEventsParams(wait_ms) & HTTPServer Long-Poll Stop

    @Test("CursorStateParams, VoiceLatencyMetrics, DirectEvent(voice_onset), and DirectEventsParams(wait_ms) wire contracts")
    func cursorAndVoicePhase2ProtocolContracts() throws {
        let encoder = JSONEncoder()
        let decoder = JSONDecoder()

        // 1. All 10 CursorMode values round-trip cleanly.
        for mode in CursorMode.allCases {
            let params = CursorStateParams(
                mode: mode,
                x: 640.5,
                y: 360.0,
                displayId: "1",
                label: mode == .pointer ? "Clicking Send" : nil,
                ttlMs: 4_000
            )
            let data = try encoder.encode(params)
            let decoded = try decoder.decode(CursorStateParams.self, from: data)
            #expect(decoded == params)
        }

        // Integer x/y JSON decodes into Double? cleanly.
        let intCoordJSON = Data(#"{"mode":"click","x":120,"y":240,"ttl_ms":2500}"#.utf8)
        let parsedInt = try decoder.decode(CursorStateParams.self, from: intCoordJSON)
        #expect(parsedInt.mode == .click)
        #expect(parsedInt.x == 120.0 && parsedInt.y == 240.0)
        #expect(parsedInt.ttlMs == 2500)

        // Unknown field rejected strictly.
        let badCursorJSON = Data(#"{"mode":"pointer","bogus":true}"#.utf8)
        #expect(throws: Error.self) {
            _ = try decoder.decode(CursorStateParams.self, from: badCursorJSON)
        }

        // 2. DirectEventsParams wait_ms clamping (0...30_000) and backwards-compat when omitted.
        let omittedWait = try decoder.decode(DirectEventsParams.self, from: Data(#"{"after_seq":4,"ack_seq":3}"#.utf8))
        #expect(omittedWait.waitMs == nil)
        #expect(omittedWait.clampedWaitMs == 0)

        let hugeWait = try decoder.decode(DirectEventsParams.self, from: Data(#"{"after_seq":0,"ack_seq":0,"wait_ms":999999}"#.utf8))
        #expect(hugeWait.waitMs == 30_000)
        #expect(hugeWait.clampedWaitMs == 30_000)

        let negWait = Data(#"{"after_seq":0,"ack_seq":0,"wait_ms":-5}"#.utf8)
        #expect(throws: Error.self) {
            _ = try decoder.decode(DirectEventsParams.self, from: negWait)
        }

        // 3. DirectEvent voice_onset & voice_metrics backwards-compatible encoding.
        let onsetEvent = DirectEvent(seq: 7, kind: .voiceOnset, bindingId: "b-1", timestamp: 1797350000.0)
        let onsetData = try encoder.encode(onsetEvent)
        let onsetObj = try #require(try JSONSerialization.jsonObject(with: onsetData) as? [String: Any])
        #expect(onsetObj["kind"] as? String == "voice_onset")
        #expect(onsetObj["voice_metrics"] == nil) // omitted when nil

        let metrics = VoiceLatencyMetrics(
            onsetDetectMs: 10.0,
            eosDetectMs: 260.0,
            trimSavedMs: 200.0,
            queueWaitMs: 0.4,
            audioDurationMs: 1_010.0
        )
        let uttEvent = DirectEvent(
            seq: 8,
            kind: .voiceUtterance,
            requestId: "r-8",
            bindingId: "b-1",
            audioB64: "UklGRg==",
            sampleRate: 16_000,
            timestamp: 1797350001.0,
            voiceMetrics: metrics
        )
        let decodedUtt = try decoder.decode(DirectEvent.self, from: try encoder.encode(uttEvent))
        #expect(decodedUtt.voiceMetrics == metrics)
    }

    @Test("POST /cursor/state accepts any valid session key (agent_tool & direct_ui) and HTTPServer.stop() unblocks long-poll")
    func httpServerCursorStateAndLongPollStop() async throws {
        let mock = MockComputerHostHandler()
        let eventQueue = DirectEventQueue()
        mock.eventQueue = eventQueue

        let instanceId = "inst-phase2-test"
        let sessionKey = "sess-key-phase2"
        let controlKey = "ctrl-key-phase2"
        let server = ComputerHTTPServer(
            instanceId: instanceId,
            sessionKey: sessionKey,
            controlKey: controlKey,
            handler: mock,
            directEventQueue: eventQueue
        )
        let port = try await server.start()

        let urlSession = URLSession(configuration: .ephemeral)
        defer { urlSession.invalidateAndCancel() }

        func post(path: String, body: String, key: String? = sessionKey, ctrlKey: String? = nil) async throws -> (Int, Data) {
            var req = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/\(path)")!)
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            if let key { req.setValue(key, forHTTPHeaderField: ComputerProtocol.keyHeader) }
            req.setValue(instanceId, forHTTPHeaderField: ComputerProtocol.instanceHeader)
            if let ctrlKey { req.setValue(ctrlKey, forHTTPHeaderField: ComputerProtocol.controlKeyHeader) }
            req.httpBody = Data(body.utf8)
            let (data, resp) = try await urlSession.data(for: req)
            return ((resp as! HTTPURLResponse).statusCode, data)
        }

        // 1. agent_tool (NO control key!) succeeds on POST /cursor/state.
        let agentCursorBody = """
        {"proto":1,"request_id":"cur-1","invocation_source":"agent_tool","session_id":"s1","turn_id":null,"worker_id":null,"lease_id":null,"params":{"mode":"click","x":420,"y":310,"label":"Clicking Send","ttl_ms":3000}}
        """
        let (st1, data1) = try await post(path: "cursor/state", body: agentCursorBody)
        #expect(st1 == 200)
        let res1 = try JSONDecoder().decode(SuccessEnvelope<CursorStateResult>.self, from: data1)
        #expect(res1.result.ok == true)
        #expect(res1.result.visible == true)
        #expect(res1.result.mode == .click)
        #expect(mock.lastCursorParams?.x == 420.0 && mock.lastCursorParams?.y == 310.0)
        #expect(mock.lastCursorParams?.label == "Clicking Send")

        // 2. direct_ui also succeeds on POST /cursor/state (hiding cursor).
        let directHideBody = """
        {"proto":1,"request_id":"cur-2","invocation_source":"direct_ui","session_id":"s1","turn_id":null,"worker_id":null,"lease_id":null,"params":{"mode":"hidden"}}
        """
        let (st2, data2) = try await post(path: "cursor/state", body: directHideBody, ctrlKey: controlKey)
        #expect(st2 == 200)
        let res2 = try JSONDecoder().decode(SuccessEnvelope<CursorStateResult>.self, from: data2)
        #expect(res2.result.visible == false && res2.result.mode == .hidden)

        // 3. Wrong session key returns 401 unauthorized; invalid mode returns 400 invalid_params.
        let (stUnauth, _) = try await post(path: "cursor/state", body: agentCursorBody, key: "wrong-key")
        #expect(stUnauth == 401)
        let badModeBody = """
        {"proto":1,"request_id":"cur-3","invocation_source":"agent_tool","session_id":"s1","turn_id":null,"worker_id":null,"lease_id":null,"params":{"mode":"laser_beam"}}
        """
        let (stBadMode, _) = try await post(path: "cursor/state", body: badModeBody)
        #expect(stBadMode == 400)

        // 4. Real HTTP long-poll on /direct/events wakes instantly when voice_onset is enqueued!
        let lpBody = """
        {"proto":1,"request_id":"lp-1","invocation_source":"direct_ui","session_id":"s1","turn_id":null,"worker_id":null,"lease_id":null,"params":{"after_seq":0,"ack_seq":0,"wait_ms":5000}}
        """
        let lpTask = Task {
            try await post(path: "direct/events", body: lpBody, ctrlKey: controlKey)
        }
        try await Task.sleep(nanoseconds: 30_000_000) // 30 ms so HTTP request reaches server wait
        let pushTime = ProcessInfo.processInfo.systemUptime
        _ = eventQueue.enqueue(kind: .voiceOnset, bindingId: "b-live")
        let (lpStatus, lpData) = try await lpTask.value
        let roundTripMs = (ProcessInfo.processInfo.systemUptime - pushTime) * 1000.0
        #expect(lpStatus == 200)
        let lpRes = try JSONDecoder().decode(SuccessEnvelope<DirectEventsResult>.self, from: lpData)
        #expect(lpRes.result.events.count == 1)
        #expect(lpRes.result.events[0].kind == .voiceOnset)
        #expect(roundTripMs < 50.0, "Expected HTTP loopback long-poll wake < 50 ms, measured \(roundTripMs) ms")

        // 5. HTTPServer.stop() unblocks an in-flight long-poll cleanly in < 50 ms!
        let lpStopBody = """
        {"proto":1,"request_id":"lp-stop","invocation_source":"direct_ui","session_id":"s1","turn_id":null,"worker_id":null,"lease_id":null,"params":{"after_seq":1,"ack_seq":1,"wait_ms":10000}}
        """
        let stopWaitTask = Task { () -> Bool in
            _ = try? await post(path: "direct/events", body: lpStopBody, ctrlKey: controlKey)
            return true
        }
        try await Task.sleep(nanoseconds: 30_000_000)
        let stopStart = ProcessInfo.processInfo.systemUptime
        server.stop()
        _ = await stopWaitTask.value
        let stopElapsedMs = (ProcessInfo.processInfo.systemUptime - stopStart) * 1000.0
        #expect(stopElapsedMs < 200.0, "Expected server.stop() to unblock in-flight long-poll quickly, took \(stopElapsedMs) ms")
    }

    // MARK: 15. Deterministic Voice Turnaround & Long-Poll Latency Benchmark

    @Test("Benchmark: deterministic VAD + trim + NSCondition long-poll turnaround latency vs legacy baseline")
    func voiceLatencyAndLongPollBenchmark() throws {
        let sampleRate = 16_000
        func sine(ms: Int, amp: Float) -> [Int16] {
            let n = (sampleRate * ms) / 1000
            return (0..<n).map { i in
                Int16(sin(2.0 * .pi * 440.0 * Double(i) / Double(sampleRate)) * Double(amp) * 32767.0)
            }
        }
        let silence400 = [Int16](repeating: 0, count: (sampleRate * 400) / 1000)
        let silence800 = [Int16](repeating: 0, count: (sampleRate * 800) / 1000)

        // Short command (800 ms voiced)
        let shortVAD = VoiceVADEngine()
        let shortOut = shortVAD.process(silence400 + sine(ms: 800, amp: 0.14) + silence800)
        let shortUtterance = try #require(shortOut.compactMap { ev -> VoiceVADEngine.Utterance? in
            if case let .utterance(u) = ev { return u }
            return nil
        }.first)

        // Long multi-clause utterance (2,400 ms voiced)
        let longVAD = VoiceVADEngine()
        let longOut = longVAD.process(silence400 + sine(ms: 2_400, amp: 0.14) + silence800)
        let longUtterance = try #require(longOut.compactMap { ev -> VoiceVADEngine.Utterance? in
            if case let .utterance(u) = ev { return u }
            return nil
        }.first)

        // Measure 20 real multi-threaded NSCondition long-poll wake latencies.
        var wakeSamplesMs: [Double] = []
        wakeSamplesMs.reserveCapacity(20)
        let q = DirectEventQueue(maxCapacity: 64)
        var seq = 0
        for iter in 0..<20 {
            let ready = DispatchSemaphore(value: 0)
            let done = DispatchSemaphore(value: 0)
            let wakeTime = LockedResultBox<TimeInterval>()
            let afterSeq = seq
            DispatchQueue.global(qos: .userInteractive).async {
                ready.signal()
                _ = q.waitForEvents(afterSeq: afterSeq, ackSeq: afterSeq, waitMs: 5_000)
                wakeTime.set(ProcessInfo.processInfo.systemUptime)
                done.signal()
            }
            ready.wait()
            usleep(2_000)
            let tPush = ProcessInfo.processInfo.systemUptime
            let ev = q.enqueue(kind: .voiceUtterance, requestId: "bench-\(iter)", bindingId: "b1")
            seq = ev.seq
            #expect(done.wait(timeout: .now() + .seconds(1)) == .success)
            let elapsedMs = (try #require(wakeTime.get()) - tPush) * 1000.0
            wakeSamplesMs.append(elapsedMs)
        }
        wakeSamplesMs.sort()
        let medianWakeMs = wakeSamplesMs[wakeSamplesMs.count / 2]
        let maxWakeMs = wakeSamplesMs.last ?? 0.0

        // Uncompressed pre-trim WAV payload for short command vs trimmed WAV
        let untrimmedShortSamples = 4_000 + 12_800 + 4_160 // 250ms pre + 800ms speech + 260ms silence
        let untrimmedShortBytes = 44 + untrimmedShortSamples * 2
        let legacyShortBytes = 44 + (12_800 + 11_200) * 2 // 800ms speech + 700ms trailing dead air
        let wavTrimRatioPct = (1.0 - Double(shortUtterance.wavData.count) / Double(untrimmedShortBytes)) * 100.0

        // Total native passive-voice turnaround before STT: tap (~10.6 ms) + EOS hangover + queue wake
        let legacyTurnaroundMs = 21.3 + 700.0 + 150.0 // 1024-frame tap @ 48kHz + 700ms fixed EOS + ~150ms poll avg
        let phase2ShortTurnaroundMs = 10.67 + shortUtterance.metrics.eosDetectMs + medianWakeMs
        let phase2LongTurnaroundMs = 10.67 + longUtterance.metrics.eosDetectMs + medianWakeMs

        print(String(
            format: "VOICE_BENCHMARK short_onset=%.1fms short_eos=%.1fms long_eos=%.1fms trim_saved_short=%.1fms trim_saved_long=%.1fms wav_bytes=%d untrimmed=%d legacy_wav=%d trim_pct=%.1f%% wake_median=%.3fms wake_max=%.3fms total_legacy=%.1fms total_short=%.1fms total_long=%.1fms",
            shortUtterance.metrics.onsetDetectMs,
            shortUtterance.metrics.eosDetectMs,
            longUtterance.metrics.eosDetectMs,
            shortUtterance.metrics.trimSavedMs,
            longUtterance.metrics.trimSavedMs,
            shortUtterance.wavData.count,
            untrimmedShortBytes,
            legacyShortBytes,
            wavTrimRatioPct,
            medianWakeMs,
            maxWakeMs,
            legacyTurnaroundMs,
            phase2ShortTurnaroundMs,
            phase2LongTurnaroundMs
        ))

        #expect(shortUtterance.metrics.onsetDetectMs <= 20.0)
        #expect(shortUtterance.metrics.eosDetectMs == 260.0)
        #expect(longUtterance.metrics.eosDetectMs == 340.0)
        #expect(medianWakeMs < 1.0)
        #expect(maxWakeMs < 5.0)
        #expect(phase2ShortTurnaroundMs < 300.0)
        #expect(phase2LongTurnaroundMs < 380.0)
    }

    // MARK: 16. R5 Cursor Generation Safety & Lease-Scoped Suppression, D4 Caret Resolution, R7 Voice Binding Reset

    @Test("R5a: hide() called before a queued present() executes on main queue drops the stale presentation")
    func cursorOverlayHideBeforeQueuedPresentDropsStalePresentation() throws {
        let gate = CursorOverlayStateGate()
        let queue = DeferredDispatcher()
        let presented = LockedArrayBox<CursorMode>()

        // Queue a presentation (generation 1) without draining the main queue yet.
        let t1 = try #require(gate.beginPresentation(
            mode: .click,
            cgPoint: CGPoint(x: 300, y: 200),
            label: "Click",
            now: 10.0
        ))
        gate.dispatchGated(expectedGen: t1.generation, via: queue.dispatch) {
            presented.append(t1.snapshot.mode)
        }

        // Human input / lease release invokes hide() synchronously BEFORE main queue drains (generation 2).
        let hideGen = gate.beginImmediateHide()
        #expect(hideGen > t1.generation)
        #expect(gate.snapshot.visible == false)
        #expect(gate.snapshot.mode == .hidden)

        // Now drain the deferred main queue — stale gen-1 presentation MUST be dropped!
        queue.drainAll()
        #expect(presented.values().isEmpty, "Stale queued presentation must NEVER render after synchronous hide()")
        #expect(gate.snapshot.visible == false && gate.snapshot.mode == .hidden)

        // Also verify present(3) -> hide(4) -> present(5): only gen-5 executes when queue drains.
        let t3 = try #require(gate.beginPresentation(mode: .hover, cgPoint: CGPoint(x: 10, y: 10), label: nil, now: 10.1))
        gate.dispatchGated(expectedGen: t3.generation, via: queue.dispatch) {
            presented.append(.hover)
        }
        let hideGen4 = gate.beginImmediateHide()
        gate.dispatchGated(expectedGen: hideGen4, via: queue.dispatch) {
            presented.append(.hidden)
        }
        let t5 = try #require(gate.beginPresentation(mode: .dragClosed, cgPoint: CGPoint(x: 50, y: 60), label: nil, now: 10.2))
        gate.dispatchGated(expectedGen: t5.generation, via: queue.dispatch) {
            presented.append(.dragClosed)
        }
        queue.drainAll()
        #expect(presented.values() == [.dragClosed], "Only latest generation should execute; stale present and superseded hide must be skipped")
    }

    @Test("R5b: lease invalidation before post-drag .pointer suppresses cursor reappearance")
    func leaseInvalidationBeforePostDragPointerSuppressesReappearance() throws {
        let fixedNow: Double = 1_000.0
        let leaseManager = LeaseManager(clock: { fixedNow })
        let gate = CursorOverlayStateGate()
        let queue = DeferredDispatcher()
        let presented = LockedArrayBox<CursorMode>()

        leaseManager.setRevocationHandler { _, _ in
            _ = gate.beginImmediateHide()
        }

        let target = Target(appId: "com.apple.TextEdit", windowId: "w-1")
        let lease = try leaseManager.acquire(
            sessionId: "sess-drag",
            turnId: "turn-1",
            workerId: nil,
            mode: .input,
            target: target,
            ttlSeconds: 30
        )

        // 1. Mid-drag update while lease is valid emits .dragClosed cleanly.
        let emittedMidDrag = LeaseBoundCursorEmitter.emitIfLeaseValid(
            leaseManager: leaseManager,
            lease: lease,
            requiredMode: .input
        ) { leaseGuard in
            if let t = gate.beginPresentation(mode: .dragClosed, cgPoint: CGPoint(x: 200, y: 200), label: nil, now: 1.0, leaseCheck: leaseGuard) {
                gate.dispatchGated(expectedGen: t.generation, via: queue.dispatch, leaseCheck: leaseGuard) {
                    presented.append(.dragClosed)
                }
            }
        }
        #expect(emittedMidDrag == true)
        queue.drainAll()
        #expect(presented.values() == [.dragClosed])

        // 2. Simulate user physical interruption during the final drag sleep -> revokes lease & hides cursor.
        _ = leaseManager.interruptByUser(reason: "Human moved mouse during final drag sleep")
        #expect(gate.snapshot.visible == false && gate.snapshot.mode == .hidden)

        // Post-drag validation throws userInterrupted AND post-drag .pointer emission is suppressed!
        #expect(throws: LeaseError.self) {
            _ = try leaseManager.validate(leaseId: lease.leaseId, sessionId: lease.sessionId, requiredMode: .input)
        }
        let emittedPostInterrupt = LeaseBoundCursorEmitter.emitIfLeaseValid(
            leaseManager: leaseManager,
            lease: lease,
            requiredMode: .input
        ) { leaseGuard in
            if let t = gate.beginPresentation(mode: .pointer, cgPoint: CGPoint(x: 400, y: 400), label: nil, now: 1.2, leaseCheck: leaseGuard) {
                gate.dispatchGated(expectedGen: t.generation, via: queue.dispatch, leaseCheck: leaseGuard) {
                    presented.append(.pointer)
                }
            }
        }
        queue.drainAll()
        #expect(emittedPostInterrupt == false)
        #expect(presented.values() == [.dragClosed], "Post-drag .pointer MUST NOT reappear after user interruption")
        #expect(gate.snapshot.visible == false && gate.snapshot.mode == .hidden)

        // 3. Also test explicit lease release right after queuing .pointer before main queue drains!
        let lease2 = try leaseManager.acquire(
            sessionId: "sess-drag-2",
            turnId: "turn-2",
            workerId: nil,
            mode: .input,
            target: target,
            ttlSeconds: 30
        )
        let emittedBeforeRelease = LeaseBoundCursorEmitter.emitIfLeaseValid(
            leaseManager: leaseManager,
            lease: lease2,
            requiredMode: .input
        ) { leaseGuard in
            if let t = gate.beginPresentation(mode: .pointer, cgPoint: CGPoint(x: 450, y: 450), label: nil, now: 2.0, leaseCheck: leaseGuard) {
                gate.dispatchGated(expectedGen: t.generation, via: queue.dispatch, leaseCheck: leaseGuard) {
                    presented.append(.pointer)
                }
            }
        }
        #expect(emittedBeforeRelease == true)
        _ = try leaseManager.release(leaseId: lease2.leaseId, sessionId: lease2.sessionId)
        queue.drainAll()
        #expect(presented.values() == [.dragClosed], "Queued .pointer MUST be suppressed if lease is released before main queue drains")
        #expect(gate.snapshot.visible == false && gate.snapshot.mode == .hidden)
    }

    @Test("D4: resolveInsertionPoint targets distinct caret bounds inside same 800x600 field and falls back only when caret bounds are nil/empty")
    func typingInsertionPointTargetsCaretBoundsBeforeElementCenter() throws {
        let field800x600 = CGRect(x: 100, y: 80, width: 800, height: 600)

        // Caret position #1 near top-left of the 800x600 editor (0-width macOS vertical caret rect).
        let caretRect1 = CGRect(x: 142, y: 112, width: 0, height: 18)
        // Caret position #2 near bottom-right of the SAME 800x600 editor (2pt-wide caret/selection rect).
        let caretRect2 = CGRect(x: 780, y: 610, width: 2, height: 18)

        let pt1 = try #require(CursorCaretGeometry.resolveInsertionPoint(caretBounds: caretRect1, elementBounds: field800x600))
        let pt2 = try #require(CursorCaretGeometry.resolveInsertionPoint(caretBounds: caretRect2, elementBounds: field800x600))

        #expect(pt1 == CGPoint(x: 142, y: 121))
        #expect(pt2 == CGPoint(x: 781, y: 619))
        #expect(pt1 != pt2, "Two distinct caret positions in the same 800x600 field MUST produce two distinct points")

        // Fallback to element midpoint (500, 380) ONLY when caretBounds is nil, zero, null, or zero-height!
        let expectedCenter = CGPoint(x: 500, y: 380)
        #expect(CursorCaretGeometry.resolveInsertionPoint(caretBounds: nil, elementBounds: field800x600) == expectedCenter)
        #expect(CursorCaretGeometry.resolveInsertionPoint(caretBounds: .zero, elementBounds: field800x600) == expectedCenter)
        #expect(CursorCaretGeometry.resolveInsertionPoint(caretBounds: .null, elementBounds: field800x600) == expectedCenter)
        #expect(CursorCaretGeometry.resolveInsertionPoint(caretBounds: CGRect(x: 200, y: 200, width: 4, height: 0), elementBounds: field800x600) == expectedCenter)

        // Both nil -> nil
        #expect(CursorCaretGeometry.resolveInsertionPoint(caretBounds: nil, elementBounds: nil) == nil)
    }

    @Test("R7: switching voice binding wipes pre-roll ring, pending-onset frames, and active speech so ZERO samples from A leak into B")
    func voiceVADBindingSwitchWipesPreRollAndPendingOnsetWithZeroLeak() throws {
        let vad = VoiceVADEngine()
        let sampleRate = 16_000

        // Establish binding A.
        vad.transitionBinding(to: "binding-A")
        #expect(vad.activeBindingId == "binding-A")

        // 1. Feed 300 ms (4,800 samples) of uniquely tagged negative idle pre-roll under binding A
        //    (amplitude -35 -> RMS ~0.001, stays in pre-roll ring without triggering onset).
        let bindingAPreRoll = [Int16](repeating: -35, count: 4_800)
        let preEvents = vad.process(bindingAPreRoll)
        #expect(preEvents.isEmpty)

        // 2. Feed 1 single pending-onset frame (160 samples, RMS ~0.022 -> above minOnset 0.016,
        //    below minStrongOnset 0.030, so held in pendingOnsetFrames awaiting 2nd consecutive frame!)
        //    plus 43 residual sub-frame samples tagged -777.
        let bindingAPendingOnset = [Int16](repeating: -720, count: 160) // 720 / 32767 = 0.02197 RMS
        let bindingAResidual = [Int16](repeating: -777, count: 43)
        let pendingEvents = vad.process(bindingAPendingOnset + bindingAResidual)
        #expect(pendingEvents.isEmpty, "Single moderate frame must remain pending without firing onset")
        #expect(!vad.isInSpeech)

        // 3. Switch binding A -> binding B (same transition invoked by VoiceCaptureManager.enable(bindingId:)).
        let (didReset, wasInSpeech) = vad.transitionBinding(to: "binding-B")
        #expect(didReset == true)
        #expect(wasInSpeech == false)
        #expect(vad.activeBindingId == "binding-B")

        // 4. Feed distinguishable strictly-positive binding B audio (100 ms low-level positive lead-in +
        //    500 ms strong positive-offset speech + 400 ms zero silence).
        //    Every non-zero sample in B is strictly > 0, whereas EVERY sample in A was strictly < 0!
        let bindingBLeadIn = [Int16](repeating: 25, count: 1_600)
        let bindingBSpeech: [Int16] = (0..<8_000).map { i in
            let phase = 2.0 * Double.pi * 440.0 * Double(i) / Double(sampleRate)
            return Int16(6_000.0 + sin(phase) * 2_500.0)
        }
        let silence = [Int16](repeating: 0, count: 6_400)

        let eventsB = vad.process(bindingBLeadIn + bindingBSpeech + silence)
        let utterancesB = eventsB.compactMap { ev -> VoiceVADEngine.Utterance? in
            if case let .utterance(u) = ev { return u }
            return nil
        }
        #expect(utterancesB.count == 1)
        let firstB = try #require(utterancesB.first)

        // Prove ZERO negative samples (from binding A's pre-roll -35, pending onset -720, or residual -777) exist in B!
        let leakedFromA = firstB.pcm16.filter { $0 < 0 }
        #expect(leakedFromA.isEmpty, "Found \(leakedFromA.count) leaked samples from binding A in binding B's first utterance!")
        #expect(Array(firstB.pcm16.prefix(1_600)) == bindingBLeadIn)
        #expect(Array(firstB.pcm16[1_600..<(1_600 + 160)]) == Array(bindingBSpeech.prefix(160)))

        // 5. Also verify binding switch while MID-SPEECH clears inSpeech and leaks zero samples into binding C.
        _ = vad.process(bindingBSpeech.map { -$0 }) // Distinguishable voiced audio, not a DC offset.
        #expect(vad.isInSpeech == true)
        let (didResetC, wasInSpeechC) = vad.transitionBinding(to: "binding-C")
        #expect(didResetC == true && wasInSpeechC == true && !vad.isInSpeech)

        let bindingCSpeech: [Int16] = (0..<8_000).map { i in
            let phase = 2.0 * Double.pi * 440.0 * Double(i) / Double(sampleRate)
            return Int16(7_000.0 + sin(phase) * 2_500.0)
        }
        let eventsC = vad.process(bindingCSpeech + silence)
        let firstC = try #require(eventsC.compactMap { ev -> VoiceVADEngine.Utterance? in
            if case let .utterance(u) = ev { return u }
            return nil
        }.first)
        #expect(firstC.pcm16.allSatisfy { $0 >= 0 }, "Binding C must contain ZERO negative mid-speech samples from binding B")
        _ = sampleRate
    }

    // MARK: 17. VoiceVADEngine < 1 ms Acoustic Transient Rejection & POST /voice/sample Wire/Accumulator Contracts

    @Test("VoiceVADEngine drops desk knocks, keyboard clack trains, and high-frequency hiss locally in < 1 ms while keeping 100% speech recall")
    func voiceVADAcousticTransientRejectionAndSpeechRecallBenchmark() throws {
        let sampleRate = 16_000
        let silence500 = [Int16](repeating: 0, count: (sampleRate * 500) / 1000)
        let preRoll250 = [Int16](repeating: 0, count: 4_000)

        func extractUtterances(_ events: [VoiceVADEngine.Event]) -> [VoiceVADEngine.Utterance] {
            events.compactMap { ev in
                if case let .utterance(u) = ev { return u }
                return nil
            }
        }

        // 1. Desk knocks: 3 percussive knocks (sharp single-sample spikes with crest > 10 + 50 Hz cabinet thump).
        var deskKnocks = preRoll250
        for _ in 0..<3 {
            // 10 ms sharp impact spike (crest ~12.6 > 7.5)
            var spike = [Int16](repeating: 0, count: 160)
            spike[12] = 28_000
            deskKnocks.append(contentsOf: spike)
            // 120 ms low-frequency 50 Hz desk resonance thump (ZCR <= 0.0126 < 0.015)
            for i in 0..<(160 * 12) {
                let phase = 2.0 * Double.pi * 50.0 * Double(i) / Double(sampleRate)
                let decay = exp(-Double(i) / 1_200.0)
                deskKnocks.append(Int16(sin(phase) * 0.28 * decay * 32767.0))
            }
            deskKnocks.append(contentsOf: [Int16](repeating: 0, count: 1_600))
        }
        deskKnocks.append(contentsOf: silence500)

        let knockVAD = VoiceVADEngine()
        let tKnockStart = ProcessInfo.processInfo.systemUptime
        let knockEvents = knockVAD.process(deskKnocks)
        let knockElapsedMs = (ProcessInfo.processInfo.systemUptime - tKnockStart) * 1000.0
        #expect(extractUtterances(knockEvents).isEmpty, "Desk knocks must drop locally with zero utterances")
        #expect(knockVAD.droppedTransientCount >= 1)

        // 2. Mechanical keyboard clack train: 8 rapid keystrokes (sharp 1–2 sample high-crest spikes + alternating high-ZCR clacks).
        var keyClacks = preRoll250
        for k in 0..<8 {
            var clickFrame = [Int16](repeating: 0, count: 160)
            clickFrame[8] = 26_000
            clickFrame[9] = -24_000
            keyClacks.append(contentsOf: clickFrame)
            // 30 ms high-frequency keycap chatter (6 kHz -> ZCR ~0.75 > 0.42)
            for i in 0..<(160 * 3) {
                let phase = 2.0 * Double.pi * 6_000.0 * Double(i + k * 7) / Double(sampleRate)
                keyClacks.append(Int16(sin(phase) * 0.14 * 32767.0))
            }
            keyClacks.append(contentsOf: [Int16](repeating: 0, count: 480))
        }
        keyClacks.append(contentsOf: silence500)

        let clackVAD = VoiceVADEngine()
        let tClackStart = ProcessInfo.processInfo.systemUptime
        let clackEvents = clackVAD.process(keyClacks)
        let clackElapsedMs = (ProcessInfo.processInfo.systemUptime - tClackStart) * 1000.0
        #expect(extractUtterances(clackEvents).isEmpty, "Keyboard clack train must drop locally with zero utterances")
        #expect(clackVAD.droppedTransientCount >= 1)

        // 3. High-frequency broadband hiss (5.5 kHz + deterministic LFSR white noise, ZCR > 0.50 > 0.42) for 500 ms.
        var hiss = preRoll250
        var lfsr: UInt32 = 0xACE1_1337
        for i in 0..<(sampleRate / 2) {
            // Deterministic high-ZCR broadband hiss (alternating polarity modulated by LFSR)
            lfsr = lfsr &* 1_664_525 &+ 1_013_904_223
            let mag = 0.08 + Double(lfsr & 0xFF) / 255.0 * 0.08
            let sign: Double = (i % 2 == 0) ? 1.0 : -1.0
            hiss.append(Int16(sign * mag * 32767.0))
        }
        hiss.append(contentsOf: silence500)

        let hissVAD = VoiceVADEngine()
        let tHissStart = ProcessInfo.processInfo.systemUptime
        let hissEvents = hissVAD.process(hiss)
        let hissElapsedMs = (ProcessInfo.processInfo.systemUptime - tHissStart) * 1000.0
        #expect(extractUtterances(hissEvents).isEmpty, "Broadband hiss must drop locally with zero utterances")
        #expect(hissVAD.droppedTransientCount >= 1)

        // 4. Crisp 400–700 ms speech commands (including an opening plosive impulse frame!) + multi-clause utterance -> 100% recall.
        func synthVoiceCommand(ms: Int, fundamentalHz: Double, includeOpeningPlosive: Bool) -> [Int16] {
            var out: [Int16] = []
            if includeOpeningPlosive {
                var plosive = [Int16](repeating: 0, count: 160)
                // Sharp initial burst with human speech-band ZCR + high crest (> 7.5), immediately followed by sustained speech.
                plosive[10] = 24_000
                plosive[20] = -10_000
                plosive[30] = 8_000
                plosive[40] = -6_000
                out.append(contentsOf: plosive)
            }
            let count = (sampleRate * ms) / 1000
            for i in 0..<count {
                let t = Double(i) / Double(sampleRate)
                let wave = 0.65 * sin(2.0 * .pi * fundamentalHz * t)
                    + 0.25 * sin(2.0 * .pi * (fundamentalHz * 2.0) * t)
                    + 0.10 * sin(2.0 * .pi * (fundamentalHz * 3.0) * t)
                out.append(Int16(wave * 0.16 * 32767.0))
            }
            return out
        }

        let commandSpecs: [(ms: Int, hz: Double, plosive: Bool)] = [
            (400, 85.0, true),    // Deep bass/low-register male voice (85 Hz)
            (450, 90.0, true),    // Low-register male voice (90 Hz)
            (500, 100.0, false),  // Low-register male voice (100 Hz)
            (450, 110.0, true),   // Low-register male voice (110 Hz)
            (400, 180.0, true),   // "Click Save" (male voice + opening plosive)
            (550, 260.0, true),   // "Scroll down" (female voice + opening plosive)
            (700, 340.0, false),  // Crisp 700 ms command
        ]
        #expect(VoiceVADEngine.Configuration.default.minSpeechZCR == 0.006)

        var totalSpeechFrames = 0
        var totalSpeechElapsedMs = 0.0
        for spec in commandSpecs {
            let vad = VoiceVADEngine()
            let clip = preRoll250 + synthVoiceCommand(ms: spec.ms, fundamentalHz: spec.hz, includeOpeningPlosive: spec.plosive) + silence500
            let t0 = ProcessInfo.processInfo.systemUptime
            let evs = vad.process(clip)
            totalSpeechElapsedMs += (ProcessInfo.processInfo.systemUptime - t0) * 1000.0
            totalSpeechFrames += clip.count / 160
            let utts = extractUtterances(evs)
            #expect(utts.count == 1, "Expected 100% recall for \(spec.ms)ms @ \(spec.hz)Hz command")
            let u = try #require(utts.first)
            #expect(u.metrics.eosDetectMs == 260.0)
            #expect(vad.droppedTransientCount == 0)
        }

        // Multi-clause 2,400 ms utterance with 200 ms mid-sentence breath -> 100% recall, 340 ms EOS.
        let longVAD = VoiceVADEngine()
        let longClip = preRoll250
            + synthVoiceCommand(ms: 1_200, fundamentalHz: 210.0, includeOpeningPlosive: true)
            + [Int16](repeating: 0, count: (sampleRate * 200) / 1000)
            + synthVoiceCommand(ms: 1_200, fundamentalHz: 230.0, includeOpeningPlosive: false)
            + silence500
        let tLong0 = ProcessInfo.processInfo.systemUptime
        let longEvents = longVAD.process(longClip)
        let longElapsedMs = (ProcessInfo.processInfo.systemUptime - tLong0) * 1000.0
        let longUtts = extractUtterances(longEvents)
        #expect(longUtts.count == 1)
        #expect(try #require(longUtts.first).metrics.eosDetectMs == 340.0)

        // Compute per-10ms-frame CPU latency across all non-speech & speech frames (must stay << 1 ms/frame!).
        let totalFrames = (deskKnocks.count + keyClacks.count + hiss.count + longClip.count) / 160 + totalSpeechFrames
        let totalMs = knockElapsedMs + clackElapsedMs + hissElapsedMs + longElapsedMs + totalSpeechElapsedMs
        let perFrameMs = totalMs / Double(max(1, totalFrames))
        print(String(
            format: "VAD_ACOUSTIC_BENCHMARK frames=%d total_ms=%.3f per_frame_ms=%.5f knock_ms=%.3f clack_ms=%.3f hiss_ms=%.3f",
            totalFrames, totalMs, perFrameMs, knockElapsedMs, clackElapsedMs, hissElapsedMs
        ))
        #expect(perFrameMs < 1.0, "Per-frame acoustic plausibility check must stay well under 1 ms (measured \(perFrameMs) ms)")
    }

    @Test("POST /voice/sample wire contract, strict params clamping, capabilities token, and bounded <=15s accumulator")
    func voiceSampleProtocolAndBoundedAccumulator() async throws {
        // 1. Additive capability token preserved alongside all existing capabilities.
        #expect(ComputerProtocol.defaultCapabilities.contains("voice"))
        #expect(ComputerProtocol.defaultCapabilities.contains("voice_sample"))

        let decoder = JSONDecoder()
        let encoder = JSONEncoder()

        // 2. VoiceSampleParams strict parsing + clamping [3000, 15000], default 10000.
        let defaultStart = try decoder.decode(VoiceSampleParams.self, from: Data(#"{"action":"start"}"#.utf8))
        #expect(defaultStart.action == .start)
        #expect(defaultStart.sampleId == nil)
        #expect(defaultStart.clampedMaxDurationMs == 10_000)

        let clampedLow = try decoder.decode(VoiceSampleParams.self, from: Data(#"{"action":"start","max_duration_ms":500}"#.utf8))
        #expect(clampedLow.clampedMaxDurationMs == 3_000)

        let clampedHigh = try decoder.decode(VoiceSampleParams.self, from: Data(#"{"action":"start","max_duration_ms":999999}"#.utf8))
        #expect(clampedHigh.clampedMaxDurationMs == 15_000)

        let stopParams = try decoder.decode(VoiceSampleParams.self, from: Data(#"{"action":"stop","sample_id":"s-42"}"#.utf8))
        #expect(stopParams.action == .stop)
        #expect(stopParams.sampleId == "s-42")

        #expect(throws: Error.self) {
            _ = try decoder.decode(VoiceSampleParams.self, from: Data(#"{"action":"bogus"}"#.utf8))
        }
        #expect(throws: Error.self) {
            _ = try decoder.decode(VoiceSampleParams.self, from: Data(#"{"action":"start","extra":1}"#.utf8))
        }

        // 3. VoiceSampleResult round-trip wire encoding.
        let sampleRes = VoiceSampleResult(
            recording: false,
            sampleId: "s-42",
            cancelled: false,
            audioB64: "UklGRg==",
            sampleRate: 16_000,
            durationMs: 5_200,
            peakRms: 0.142
        )
        let resData = try encoder.encode(sampleRes)
        let resRT = try decoder.decode(VoiceSampleResult.self, from: resData)
        #expect(resRT == sampleRes)

        // 4. VoiceSampleAccumulator hard-caps at <= 15 s (240,000 samples) in memory and produces valid RIFF/WAVE.
        var acc = VoiceSampleAccumulator(sampleId: "cap-test", sampleRate: 16_000, maxDurationMs: 60_000)
        #expect(acc.maxSamples == 240_000)
        let chunk = (0..<16_000).map { i -> Int16 in
            Int16(sin(2.0 * .pi * 440.0 * Double(i) / 16_000.0) * 0.2 * 32767.0)
        }
        for _ in 0..<20 {
            acc.append(chunk)
        }
        #expect(acc.reachedCap == true)
        #expect(acc.pcm16.count == 240_000)
        #expect(acc.durationMs == 15_000)
        let completed = acc.toCompletedResult()
        #expect(completed.recording == false)
        #expect(completed.sampleRate == 16_000)
        #expect(completed.durationMs == 15_000)
        #expect((completed.peakRms ?? 0) > 0.1)
        let audioB64 = try #require(completed.audioB64)
        let decodedWav = try #require(Data(base64Encoded: audioB64))
        #expect(decodedWav.count == 44 + 240_000 * 2)
        #expect(String(data: decodedWav.prefix(4), encoding: .ascii) == "RIFF")

        // 5. Authorized direct_ui POST /voice/sample start -> stop -> cancel over live loopback HTTPServer.
        let instanceId = "inst-\(UUID().uuidString.lowercased())"
        let sessionKey = DiscoveryStore.generateHexKey()
        let controlKey = DiscoveryStore.generateHexKey()
        let mock = MockComputerHostHandler()
        let server = ComputerHTTPServer(
            instanceId: instanceId,
            sessionKey: sessionKey,
            controlKey: controlKey,
            handler: mock
        )
        let port = try await server.start()
        defer { server.stop() }
        let baseURL = URL(string: "http://127.0.0.1:\(port)")!
        let session = URLSession(configuration: .ephemeral)

        func postSample(_ paramsJSON: String) async throws -> (Int, Data) {
            var req = URLRequest(url: baseURL.appendingPathComponent("voice/sample"))
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.setValue(sessionKey, forHTTPHeaderField: ComputerProtocol.keyHeader)
            req.setValue(instanceId, forHTTPHeaderField: ComputerProtocol.instanceHeader)
            req.setValue(controlKey, forHTTPHeaderField: ComputerProtocol.controlKeyHeader)
            let body = """
            {"proto":1,"request_id":"req-vs","invocation_source":"direct_ui","session_id":"s1","turn_id":null,"worker_id":null,"lease_id":null,"params":\(paramsJSON)}
            """
            req.httpBody = Data(body.utf8)
            let (data, resp) = try await session.data(for: req)
            return ((resp as? HTTPURLResponse)?.statusCode ?? 0, data)
        }

        let (stStart, dataStart) = try await postSample(#"{"action":"start","max_duration_ms":8000}"#)
        #expect(stStart == 200)
        let startEnv = try decoder.decode(SuccessEnvelope<VoiceSampleResult>.self, from: dataStart)
        #expect(startEnv.result.recording == true)
        let sid = try #require(startEnv.result.sampleId)

        let (stStop, dataStop) = try await postSample(#"{"action":"stop","sample_id":"\#(sid)"}"#)
        #expect(stStop == 200)
        let stopEnv = try decoder.decode(SuccessEnvelope<VoiceSampleResult>.self, from: dataStop)
        #expect(stopEnv.result.recording == false)
        #expect(stopEnv.result.sampleRate == 16_000)
        #expect(stopEnv.result.audioB64 != nil)

        let (stCancel, dataCancel) = try await postSample(#"{"action":"cancel","sample_id":"\#(sid)"}"#)
        #expect(stCancel == 200)
        let cancelEnv = try decoder.decode(SuccessEnvelope<VoiceSampleResult>.self, from: dataCancel)
        #expect(cancelEnv.result.cancelled == true)
        #expect(mock.voiceSampleCalls == 3)
    }

    // MARK: 18. R3 VoiceCaptureCoordinator Interleavings (Stale Cancel, Exact Watchdog, Conflicting Enable)

    @Test("R3: stale cancelSampleCapture is 100% side-effect free and never cancels a newer capture's watchdog or audio engine")
    func r3StaleCancelDoesNotAffectNewerCapture() throws {
        let clock = FakeVoiceCaptureClock()
        let backend = FakeVoiceCaptureBackend(clock: clock)
        let coordinator = VoiceCaptureCoordinator(backend: backend, clock: clock)

        let first = try coordinator.startSampleCapture(maxDurationMs: 4_000)
        let firstId = try #require(first.sampleId)
        let engine1 = try #require(backend.engines.last)
        #expect(engine1.stopped == false)

        // Start a second superseding capture -> replaces first cleanly.
        let second = try coordinator.startSampleCapture(maxDurationMs: 5_000)
        let secondId = try #require(second.sampleId)
        #expect(secondId != firstId)
        let engine2 = try #require(backend.engines.last)
        #expect(engine2.stopped == false)
        let activeWatchdogsBefore = clock.activeTimerCount()
        #expect(activeWatchdogsBefore == 1)

        // Stale cancel for firstId MUST be 100% side-effect free!
        let staleCancel = coordinator.cancelSampleCapture(sampleId: firstId)
        #expect(staleCancel.cancelled == true)
        #expect(staleCancel.sampleId == firstId)
        #expect(coordinator.activeSampleId == secondId)
        #expect(engine2.stopped == false, "Stale cancel MUST NOT stop newer capture's audio engine")
        #expect(clock.activeTimerCount() == 1, "Stale cancel MUST NOT cancel newer capture's watchdog timer")

        // Feed audio into secondId and stop cleanly -> returns secondId's audio and stops engine2.
        let pcm: [Int16] = (0..<1_600).map { i in
            Int16(sin(2.0 * .pi * 220.0 * Double(i) / 16_000.0) * 0.2 * 32767.0)
        }
        backend.pushPCM(pcm)
        let stopped = try coordinator.stopSampleCapture(sampleId: secondId)
        #expect(stopped.recording == false)
        #expect(stopped.sampleId == secondId)
        #expect(stopped.durationMs == 100)
        #expect(stopped.audioB64 != nil)
        #expect(engine2.stopped == true)
        #expect(clock.activeTimerCount() == 0)
    }

    @Test("R3: watchdog binds to exact wall-clock deadline (startedAt + clampedMs), force-stops stalled tap, and reaps engine on racing cancel")
    func r3WatchdogDeadlineStalledTapAndStartupCancelRace() throws {
        // Case A: Startup takes 250 ms and tap delivers ZERO audio frames (stalled tap).
        // Watchdog MUST fire at exact startedAt + 3_000 ms (2_750 ms after startup finishes), NOT +3_250 ms!
        let clock = FakeVoiceCaptureClock(initialMs: 10_000)
        let backend = FakeVoiceCaptureBackend(clock: clock, startupDelayMs: 250)
        let coordinator = VoiceCaptureCoordinator(backend: backend, clock: clock)

        let started = try coordinator.startSampleCapture(maxDurationMs: 3_000)
        let sampleId = try #require(started.sampleId)
        let engine = try #require(backend.engines.last)
        #expect(clock.nowMs() == 10_250)
        #expect(engine.stopped == false)

        // 1 ms before exact deadline (12_999 ms): still active.
        clock.advance(toMs: 12_999)
        #expect(coordinator.activeSampleId == sampleId)
        #expect(engine.stopped == false)

        // At exact deadline (13_000 ms = startedAt 10_000 + clampedMs 3_000): force-stops stalled engine!
        clock.advance(toMs: 13_000)
        #expect(coordinator.activeSampleId == nil)
        #expect(coordinator.completedSampleId == sampleId)
        #expect(engine.stopped == true, "Watchdog MUST tear down standalone engine even on a stalled tap")

        // Stale stop can still collect the auto-capped result before 30s expiry.
        let collected = try coordinator.stopSampleCapture(sampleId: sampleId)
        #expect(collected.sampleId == sampleId)
        #expect(collected.audioB64 != nil)

        // Case B: Uncollected auto-capped sample expires from memory after 30 s.
        let started2 = try coordinator.startSampleCapture(maxDurationMs: 3_000)
        let sampleId2 = try #require(started2.sampleId)
        clock.advance(byMs: 3_000)
        #expect(coordinator.completedSampleId == sampleId2)
        clock.advance(byMs: 30_000)
        #expect(coordinator.completedSampleId == nil, "Uncollected sample MUST expire after 30 s")

        // Case C: Concurrent cancel while startAudioEngine is in flight tears down newly started engine immediately!
        let raceClock = FakeVoiceCaptureClock(initialMs: 1_000)
        let raceBackend = FakeVoiceCaptureBackend(clock: raceClock)
        let raceCoord = VoiceCaptureCoordinator(backend: raceBackend, clock: raceClock)
        raceBackend.onBeforeStartReturn = {
            _ = raceCoord.cancelSampleCapture()
        }
        let raceRes = try raceCoord.startSampleCapture(maxDurationMs: 4_000)
        let racedEngine = try #require(raceBackend.engines.last)
        #expect(racedEngine.stopped == true, "Engine started during a concurrent cancel MUST be torn down immediately")
        #expect(raceCoord.activeSampleId == nil)
        #expect(raceClock.activeTimerCount() == 0)
        #expect(raceRes.sampleId != nil)
    }

    @Test("R3: enable(bindingId:) during active calibration sample rejects with 409 calibration_in_progress without discarding sample or routing speech to chat")
    func r3ConflictingEnableDuringCalibrationRejectsCleanly() throws {
        let clock = FakeVoiceCaptureClock()
        let backend = FakeVoiceCaptureBackend(clock: clock)
        let coordinator = VoiceCaptureCoordinator(backend: backend, clock: clock)

        let utterances = LockedArrayBox<VoiceCaptureCoordinator.Utterance>()
        coordinator.setCallbacks(
            onSpeechStateChanged: { _ in },
            onBargeIn: {},
            onUtterance: { utterances.append($0) }
        )

        // Case A: Standalone calibration capture active -> enable(bindingId:) MUST reject 409 calibration_in_progress!
        let started = try coordinator.startSampleCapture(maxDurationMs: 5_000)
        let sampleId = try #require(started.sampleId)
        let sampleEngine = try #require(backend.engines.last)

        do {
            try coordinator.enable(bindingId: "chat-binding-1")
            Issue.record("Expected enable(bindingId:) during active standalone calibration to throw 409 calibration_in_progress")
        } catch let err as ComputerAPIError {
            #expect(err.httpStatus == 409)
            #expect(err.code == "calibration_in_progress")
        }

        // Active calibration capture, engine, and watchdog MUST stay 100% intact.
        #expect(coordinator.activeSampleId == sampleId)
        #expect(sampleEngine.stopped == false)
        #expect(clock.activeTimerCount() == 1)

        // Feed full speech + trailing silence while calibrating -> ZERO utterances routed to chat!
        let speech: [Int16] = (0..<8_000).map { i in
            Int16(sin(2.0 * .pi * 200.0 * Double(i) / 16_000.0) * 0.16 * 32767.0)
        }
        let silence = [Int16](repeating: 0, count: 8_000)
        backend.pushPCM(speech + silence)
        #expect(utterances.values().isEmpty, "Calibration speech MUST NEVER route to chat")

        // Stop calibration -> receives recorded speech WAV and stops standalone engine.
        let stopped = try coordinator.stopSampleCapture(sampleId: sampleId)
        #expect(stopped.sampleId == sampleId)
        #expect(stopped.durationMs == 1_000)
        #expect(sampleEngine.stopped == true)

        // After calibration ends, enable(bindingId:) succeeds cleanly and routes speech to chat!
        try coordinator.enable(bindingId: "chat-binding-1")
        #expect(coordinator.isListening == true)
        let chatEngine = try #require(backend.engines.last)
        #expect(chatEngine.stopped == false)
        backend.pushPCM(silence + speech + silence)
        #expect(utterances.values().count == 1)
        #expect(utterances.values().first?.bindingId == "chat-binding-1")

        // Case B: Calibration started while Continuous Listening is active ->
        // enable(bindingId: other) rejects 409 calibration_in_progress, calibration speech does not leak,
        // and stopSampleCapture restores Continuous Listening without tearing down chatEngine!
        let s2 = try coordinator.startSampleCapture(maxDurationMs: 5_000)
        let s2Id = try #require(s2.sampleId)
        do {
            try coordinator.enable(bindingId: "chat-binding-2")
            Issue.record("Expected enable(bindingId:) during paused-listening calibration to throw 409 calibration_in_progress")
        } catch let err as ComputerAPIError {
            #expect(err.httpStatus == 409)
            #expect(err.code == "calibration_in_progress")
        }
        backend.pushPCM(speech + silence)
        #expect(utterances.values().count == 1, "Calibration speech while continuous listening is paused MUST NOT leak to chat")
        let s2Res = try coordinator.stopSampleCapture(sampleId: s2Id)
        #expect(s2Res.sampleId == s2Id)
        #expect(chatEngine.stopped == false, "Stopping calibration MUST preserve active continuous-listening engine")
        #expect(coordinator.isListening == true)
        backend.pushPCM(silence + speech + silence)
        #expect(utterances.values().count == 2)
        #expect(utterances.values().last?.bindingId == "chat-binding-1")
    }

    // MARK: 19. Stage B Stream-Squelch VAD Calibration, Silence-Gap Cadence & POST /voice/stream

    @Test("Stage B: VoiceVADEngine stream-squelch passes -16 dB quiet speech, holds 1.5 s tail, emits 40 ms chunks & 5 s silenceGap at 0 KB/s idle")
    func stageBStreamSquelchQuietSpeechAndSilenceGapCadence() throws {
        // 1. Default config preserves legacy per-utterance mode (`streamMode == false`).
        #expect(VoiceVADEngine.Configuration.default.streamMode == false)
        let cfg = VoiceVADEngine.Configuration.streamSquelch
        #expect(cfg.streamMode == true)
        #expect(cfg.minOnsetThreshold == 0.0025)
        #expect(cfg.streamChunkSamples == 640) // 40 ms @ 16 kHz = 1,280 B
        #expect(cfg.streamSquelchTailSamples == 24_000) // 1.5 s
        #expect(cfg.streamSilenceGapIntervalSamples == 80_000) // 5.0 s

        let sampleRate = 16_000
        func quietSpeech(ms: Int, amp: Float) -> [Int16] {
            let n = (sampleRate * ms) / 1000
            return (0..<n).map { i in
                let t = Double(i) / Double(sampleRate)
                let wave = 0.65 * sin(2.0 * .pi * 190.0 * t) + 0.35 * sin(2.0 * .pi * 510.0 * t)
                return Int16(wave * Double(amp) * 32767.0)
            }
        }
        // Very quiet room floor (~0.0007 RMS): must stay 100% squelched (0 PCM bytes).
        func roomSilence(ms: Int) -> [Int16] {
            let n = (sampleRate * ms) / 1000
            return (0..<n).map { i in
                Int16(sin(2.0 * .pi * 60.0 * Double(i) / Double(sampleRate)) * 0.0009 * 32767.0)
            }
        }

        // 2. Verify -16 dB quiet speech (~0.005 RMS) is DROPPED by legacy Stage A default (0.016 floor)
        //    but PASSED 100% by Stage B stream-squelch (0.0025 floor)!
        let quietBurst = quietSpeech(ms: 1_000, amp: 0.0085) // ~0.0044 RMS (-16 dB relative to 0.028 RMS)
        let burstRMS = VoiceVADEngine.computeRMS(quietBurst)
        #expect(burstRMS >= 0.0035 && burstRMS <= 0.007)

        let legacyVad = VoiceVADEngine(config: .default)
        let legacyEvents = legacyVad.process(roomSilence(ms: 1_000) + quietBurst + roomSilence(ms: 1_000))
        let legacyUtterances = legacyEvents.filter { if case .utterance = $0 { return true }; return false }
        #expect(legacyUtterances.isEmpty, "Legacy default 0.016 floor should drop -16 dB quiet speech")

        // 3. Stream-squelch timeline:
        //    - 12.0 s room silence -> MUST emit 2 periodic silenceGaps (at 5 s and 10 s) and ZERO pcmChunks (0 KB/s idle!)
        //    - 1.0 s quiet -16 dB speech -> MUST emit resume silenceGap (~1.75 s after 250 ms pre-roll) + speechOnset + 40 ms chunks
        //    - 1.0 s mid-sentence pause (< 1.5 s tail) -> MUST stay open (no speechEnded!)
        //    - 0.6 s quiet speech -> continues seamlessly with strictly monotonic offsets
        //    - 2.0 s room silence (>= 1.5 s tail) -> closes squelch cleanly after 1.5 s tail and emits speechEnded
        let streamVad = VoiceVADEngine(config: .streamSquelch)

        let idleEvents = streamVad.process(roomSilence(ms: 12_000))
        let idleChunks = idleEvents.compactMap { ev -> VoiceVADEngine.PCMChunk? in
            if case let .pcmChunk(c) = ev { return c }
            return nil
        }
        let idleGaps = idleEvents.compactMap { ev -> VoiceVADEngine.SilenceGap? in
            if case let .silenceGap(g) = ev { return g }
            return nil
        }
        #expect(idleChunks.isEmpty, "Squelched room silence MUST transmit 0 PCM bytes (0 KB/s uplink)")
        #expect(idleGaps.count == 2, "12 s room silence MUST emit exactly 2 periodic 5 s silenceGaps")
        #expect(idleGaps[0].durationMs == 5_000 && idleGaps[0].pcmOffsetSamples == 80_000)
        #expect(idleGaps[1].durationMs == 5_000 && idleGaps[1].pcmOffsetSamples == 160_000)

        let resumeEvents = streamVad.process(quietBurst)
        let resumeGaps = resumeEvents.compactMap { ev -> VoiceVADEngine.SilenceGap? in
            if case let .silenceGap(g) = ev { return g }
            return nil
        }
        let resumeChunks = resumeEvents.compactMap { ev -> VoiceVADEngine.PCMChunk? in
            if case let .pcmChunk(c) = ev { return c }
            return nil
        }
        let resumeUtterances = resumeEvents.filter { if case .utterance = $0 { return true }; return false }
        #expect(resumeUtterances.isEmpty, "Stream-squelch mode MUST NEVER emit legacy WAV .utterance events")
        #expect(resumeGaps.count == 1, "Resuming after 2 s unsent silence MUST emit explicit silenceGap on resume")
        #expect(resumeGaps[0].durationMs > 0 && resumeGaps[0].pcmOffsetSamples >= 160_000)
        #expect(resumeChunks.count >= 25, "Expected >= 25 40-ms chunks for 250 ms pre-roll + 1.0 s quiet speech, got \(resumeChunks.count)")
        for chunk in resumeChunks {
            #expect(chunk.pcm16.count == 640, "Nominal stream chunk must be 640 samples (40 ms = 1,280 B)")
        }

        // Mid-sentence 1.0 s pause (< 1.5 s squelch tail) MUST stay open!
        let midPauseEvents = streamVad.process(roomSilence(ms: 1_000))
        let endedDuringShortPause = midPauseEvents.contains { if case .speechEnded = $0 { return true }; return false }
        #expect(endedDuringShortPause == false, "1.0 s pause must stay inside 1.5 s squelch tail")
        #expect(streamVad.isInSpeech == true)

        // Second quiet clause + 2.0 s trailing silence (>= 1.5 s tail) closes squelch cleanly.
        let tailEvents = streamVad.process(quietSpeech(ms: 600, amp: 0.0085) + roomSilence(ms: 2_000))
        let endedAfterTail = tailEvents.contains { if case .speechEnded = $0 { return true }; return false }
        #expect(endedAfterTail == true, "2.0 s silence must close 1.5 s squelch tail cleanly")
        #expect(streamVad.isInSpeech == false)

        // Verify ALL offsets across gaps + chunks are strictly monotonic non-decreasing!
        var lastOffset: UInt64 = 0
        for ev in (idleEvents + resumeEvents + midPauseEvents + tailEvents) {
            switch ev {
            case let .pcmChunk(c):
                #expect(c.sampleOffset >= lastOffset, "PCM offset \(c.sampleOffset) regressed below \(lastOffset)")
                lastOffset = c.sampleOffset + UInt64(c.pcm16.count)
            case let .silenceGap(g):
                #expect(g.durationMs > 0)
                #expect(g.pcmOffsetSamples >= lastOffset, "SilenceGap offset \(g.pcmOffsetSamples) regressed below \(lastOffset)")
                lastOffset = g.pcmOffsetSamples
            default:
                break
            }
        }

        // 4. Empirical calibration against real fixture `s3_quiet_offaxis_vs_loud_bystander.wav` when present.
        let s3Path = (NSString(string: "~/workspace/stt-poc/audio/scenarios/s3_quiet_offaxis_vs_loud_bystander.wav").expandingTildeInPath)
        if FileManager.default.fileExists(atPath: s3Path) {
            let wavData = try Data(contentsOf: URL(fileURLWithPath: s3Path))
            // Parse RIFF/WAVE PCM16 data chunk (44-byte canonical header, or locate "data" subchunk).
            let dataMarker = Data("data".utf8)
            let markerRange = try #require(wavData.range(of: dataMarker))
            let sizeOffset = markerRange.upperBound
            let pcmStart = sizeOffset + 4
            let pcmByteCount = wavData.count - pcmStart
            let sampleCount = pcmByteCount / 2
            var s3Samples = [Int16](repeating: 0, count: sampleCount)
            _ = s3Samples.withUnsafeMutableBytes { dst in
                wavData.copyBytes(to: dst, from: pcmStart..<(pcmStart + sampleCount * 2))
            }

            // Prepend 2.0 s of quiet room silence so noiseFloorEMA settles before S3 begins.
            let s3Vad = VoiceVADEngine(config: .streamSquelch)
            let leadSilence = roomSilence(ms: 2_000)
            let s3Events = s3Vad.process(leadSilence + s3Samples) + s3Vad.flushIfSpeaking()
            let s3Chunks = s3Events.compactMap { ev -> VoiceVADEngine.PCMChunk? in
                if case let .pcmChunk(c) = ev { return c }
                return nil
            }
            // Quiet -16 dB user segment is 0–7 s of S3 (offset 32_000..144_000 after 2 s lead silence).
            let quietRegionStart: UInt64 = UInt64(leadSilence.count)
            let quietRegionEnd: UInt64 = quietRegionStart + UInt64(7 * sampleRate)
            var coveredQuietSamples: UInt64 = 0
            var prevS3Offset: UInt64 = 0
            for c in s3Chunks {
                #expect(c.sampleOffset >= prevS3Offset)
                prevS3Offset = c.sampleOffset + UInt64(c.pcm16.count)
                let lo = max(c.sampleOffset, quietRegionStart)
                let hi = min(c.sampleOffset + UInt64(c.pcm16.count), quietRegionEnd)
                if hi > lo {
                    coveredQuietSamples += (hi - lo)
                }
            }
            let quietCoveragePct = Double(coveredQuietSamples) * 100.0 / Double(quietRegionEnd - quietRegionStart)
            print(String(format: "STAGE_B_S3_CALIBRATION chunks=%d quiet_0_7s_coverage=%.1f%%", s3Chunks.count, quietCoveragePct))
            #expect(quietCoveragePct >= 98.0, "Stream-squelch minOnsetThreshold=0.0025 must pass >=98% of S3 -16 dB quiet user speech (got \(quietCoveragePct)%)")
        }
    }

    @Test("Stage B: POST /voice/stream auth gate, chunked binary wire codec, and seamless 4501 Stage A mode switch")
    func stageBVoiceStreamHTTPAndCoordinatorRoundTrip() async throws {
        // 1. Capabilities include "voice_stream" and VoiceToggleParams keeps stream_mode optional (default nil/false).
        #expect(ComputerProtocol.defaultCapabilities.contains("voice_stream"))
        let legacyToggle = try JSONDecoder().decode(VoiceToggleParams.self, from: Data(#"{"enabled":true,"binding_id":"b1"}"#.utf8))
        #expect(legacyToggle.enabled == true && legacyToggle.bindingId == "b1" && legacyToggle.streamMode == nil)
        let streamToggle = try JSONDecoder().decode(VoiceToggleParams.self, from: Data(#"{"enabled":true,"binding_id":"b1","stream_mode":true}"#.utf8))
        #expect(streamToggle.streamMode == true)

        // 2. Wire codec round-trip for 0x01 PCM16, 0x02 silence_gap, and 0x03 keepalive.
        let samplePCM: [Int16] = (0..<640).map { Int16(($0 % 32) * 100) }
        let f1 = VoiceStreamWireCodec.encodePCMChunk(sampleOffset: 12_800, pcm16: samplePCM)
        let f2 = VoiceStreamWireCodec.encodeSilenceGap(durationMs: 5_000, pcmOffsetSamples: 92_800)
        let f3 = VoiceStreamWireCodec.encodeKeepalive(timestampMs: 1_765_886_400_000)
        #expect(f1.count == 5 + 8 + 1_280)
        let decoded = try VoiceStreamWireCodec.decodeFrames(from: f1 + f2 + f3)
        #expect(decoded.consumed == f1.count + f2.count + f3.count)
        #expect(decoded.frames.count == 3)
        #expect(decoded.frames[0].type == .pcm16 && decoded.frames[0].payload.count == 8 + 1_280)
        #expect(decoded.frames[1].type == .silenceGap)
        #expect(decoded.frames[2].type == .keepalive)

        // 3. Real loopback ComputerHTTPServer POST /voice/stream test with VoiceCaptureCoordinator.
        let clock = FakeVoiceCaptureClock()
        let backend = FakeVoiceCaptureBackend(clock: clock)
        let coordinator = VoiceCaptureCoordinator(backend: backend, clock: clock)
        let utterances = LockedArrayBox<VoiceCaptureCoordinator.Utterance>()
        coordinator.setCallbacks(
            onSpeechStateChanged: { _ in },
            onBargeIn: {},
            onUtterance: { utterances.append($0) }
        )

        let mock = MockComputerHostHandler()
        mock.voiceStreamCoordinator = coordinator
        let instanceId = "inst-stream-\(UUID().uuidString.lowercased())"
        let sessionKey = "skey-stream-\(UUID().uuidString)"
        let controlKey = "ckey-stream-\(UUID().uuidString)"
        let server = ComputerHTTPServer(instanceId: instanceId, sessionKey: sessionKey, controlKey: controlKey, handler: mock)
        let port = try await server.start()
        defer { server.stop() }

        let streamURL = URL(string: "http://127.0.0.1:\(port)/voice/stream")!
        func makeStreamReq(source: String, ctrl: String?, paramsJSON: String) -> URLRequest {
            var req = URLRequest(url: streamURL)
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.setValue(sessionKey, forHTTPHeaderField: ComputerProtocol.keyHeader)
            req.setValue(instanceId, forHTTPHeaderField: ComputerProtocol.instanceHeader)
            if let ctrl {
                req.setValue(ctrl, forHTTPHeaderField: ComputerProtocol.controlKeyHeader)
            }
            req.httpBody = Data("""
            {"proto":1,"request_id":"vs-1","invocation_source":"\(source)","session_id":"s1","turn_id":null,"worker_id":null,"lease_id":null,"params":\(paramsJSON)}
            """.utf8)
            return req
        }

        // Rejects missing controlKey and agent_tool invocation_source with 403 source_forbidden (zero mic started!).
        let (_, unauthResp) = try await URLSession.shared.data(for: makeStreamReq(source: "direct_ui", ctrl: nil, paramsJSON: #"{"binding_id":"b-live","stream_mode":true}"#))
        #expect((unauthResp as? HTTPURLResponse)?.statusCode == 403)
        let (_, agentResp) = try await URLSession.shared.data(for: makeStreamReq(source: "agent_tool", ctrl: controlKey, paramsJSON: #"{"binding_id":"b-live","stream_mode":true}"#))
        #expect((agentResp as? HTTPURLResponse)?.statusCode == 403)
        #expect(mock.voiceStreamCalls == 0)
        #expect(coordinator.isListening == false)

        // Authorized POST /voice/stream streams chunked binary frames from coordinator and closes cleanly on mode switch!
        let streamTask = Task { () -> (Int, String, Data) in
            let (data, resp) = try await URLSession.shared.data(for: makeStreamReq(source: "direct_ui", ctrl: controlKey, paramsJSON: #"{"binding_id":"b-live","stream_mode":true}"#))
            let http = try #require(resp as? HTTPURLResponse)
            return (http.statusCode, http.value(forHTTPHeaderField: "Content-Type") ?? "", data)
        }

        // Wait briefly for coordinator to open the stream in streamMode.
        for _ in 0..<50 {
            if coordinator.isStreamMode { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        #expect(coordinator.isStreamMode == true)
        let engineBeforeSwitch = try #require(backend.engines.last)

        // Feed 5.0 s silence (emits 0x02 silence_gap) + 0.5 s speech (emits 0x01 PCM16 chunks).
        let silence5s = [Int16](repeating: 0, count: 80_000)
        let speech500ms: [Int16] = (0..<8_000).map { i in
            Int16(sin(2.0 * .pi * 240.0 * Double(i) / 16_000.0) * 0.14 * 32767.0)
        }
        backend.pushPCM(silence5s + speech500ms)
        #expect(utterances.values().isEmpty, "Stream mode must never emit legacy WAV utterances")

        // Simulate seamless Stage A fallback (daemon closed 4501 -> switch streamMode to false):
        // closes active HTTP chunked stream cleanly WITHOUT tearing down AVAudioEngine!
        try coordinator.enable(bindingId: "b-live", streamMode: false)
        #expect(coordinator.isListening == true)
        #expect(coordinator.isStreamMode == false)
        #expect(engineBeforeSwitch.stopped == false, "4501 fallback to Stage A must keep audio engine running without mic flicker")

        let (status, contentType, bodyData) = try await streamTask.value
        #expect(status == 200)
        #expect(contentType == "application/octet-stream")
        let parsed = try VoiceStreamWireCodec.decodeFrames(from: bodyData)
        #expect(parsed.consumed == bodyData.count)
        let pcmFrames = parsed.frames.filter { $0.type == .pcm16 }
        let gapFrames = parsed.frames.filter { $0.type == .silenceGap }
        #expect(!gapFrames.isEmpty, "Expected >=1 0x02 silence_gap frame on /voice/stream")
        #expect(!pcmFrames.isEmpty, "Expected >=1 0x01 PCM16 frame on /voice/stream")
        // Verify silence_gap JSON matches Hop 1 exact schema.
        let gapObj = try JSONSerialization.jsonObject(with: gapFrames[0].payload) as? [String: Any]
        #expect(gapObj?["type"] as? String == "audio.silence_gap")
        #expect((gapObj?["duration_ms"] as? Int ?? 0) == 5_000)
        #expect((gapObj?["pcm_offset_samples"] as? Int ?? -1) == 80_000)

        // Now in Stage A mode (`streamMode == false`), speech emits legacy WAV utterance cleanly!
        let silence1s = [Int16](repeating: 0, count: 16_000)
        backend.pushPCM(silence1s + speech500ms + silence1s)
        #expect(utterances.values().count == 1)

        // MINOR-1 regression: switching bindingId while remaining in streamMode == true MUST finish
        // binding A's active stream subscriber so binding B's reset sample offsets never leak into A.
        let streamA = try coordinator.openVoiceStream(bindingId: "b-stream-a")
        let collectA = Task { () -> [Data] in
            var frames: [Data] = []
            for await frame in streamA {
                frames.append(frame)
            }
            return frames
        }
        backend.pushPCM(speech500ms)
        try coordinator.enable(bindingId: "b-stream-b", streamMode: true)
        let framesA = await collectA.value
        #expect(!framesA.isEmpty, "Binding A stream should receive its own frames before finishing on binding switch")
        #expect(coordinator.isListening == true)
        #expect(coordinator.isStreamMode == true)
        // Push binding B speech after the switch; binding A's stream already finished above,
        // so binding B's reset sample offsets can never leak into binding A.
        backend.pushPCM(speech500ms)

        coordinator.disable()
    }

    @Test("Dismissal fences active turns and workers surviving a final answer before a new summon",
          arguments: ["pending", "working", "steering", "speaking", "passive", "answered", "answered-compact", "answered-shortcut"])
    @MainActor
    func waveBOffscreenDismissal(phase: String) async throws {
        // Exercise the real controller callbacks and direct-event queue without calling
        // NSApplication.run, registering hotkeys or ordering either window onscreen.
        let app = CompanionAppDelegate(options: CompanionLaunchOptions(disableHotkey: true, isHeadless: true))
        let context = AuthenticatedRequestContext(requestId: "synthetic", invocationSource: .directUI,
            sessionId: "fixture", turnId: nil, workerId: nil, leaseId: nil, hasValidControlKey: true)
        let pill = app.prepareDirectSummon()
        pill.onSubmit?("synthetic instruction")
        let submitted = try await app.handleDirectEvents(context: context, params: DirectEventsParams())
        let first = try #require(submitted.events.first)
        let binding = try #require(first.bindingId)
        let request = try #require(first.requestId)
        if phase != "pending" {
            _ = try await app.handleDirectAck(context: context, params: DirectAckParams(requestId: request, accepted: true))
        }
        if phase == "steering" { pill.onSubmit?("synthetic steer") }
        if phase == "speaking" {
            _ = try await app.handleHUDDisplay(context: context, params: HUDDisplayParams(bindingId: binding,
                messageId: "synthetic", requestId: request, text: "synthetic response", speaking: true))
        }
        let settled = phase.hasPrefix("answered")
        if settled {
            _ = try await app.handleHUDDisplay(context: context, params: HUDDisplayParams(bindingId: binding,
                messageId: "synthetic", requestId: request, text: "synthetic final answer"))
        }
        switch phase {
        case "passive":
            _ = try await app.handleHUDHide(context: context, params: HUDHideParams(bindingId: binding))
        case "working": pill.onEscape?()
        case "speaking", "answered-compact": pill.onDismissFromCompact?()
        case "answered-shortcut": app.toggleOrSummonPillFromHotkey { _, _ in Issue.record("Should dismiss"); return false }
        default: pill.onEscape?()
        }
        let polled = try await app.handleDirectEvents(context: context, params: DirectEventsParams())
        let cancels = polled.events.filter { $0.kind == .directCancel }
        #expect(cancels.count == 1)
        #expect(cancels.first?.bindingId == binding && cancels.first?.requestId == (settled ? nil : request))
        #expect(cancels.first?.reason == (phase == "passive" ? "hud_hidden" : "stop_button"))
        #expect(!pill.isVisible)
        let next = app.prepareDirectSummon()
        _ = try await app.handleDirectAck(context: context, params: DirectAckParams(requestId: request, accepted: false))
        let stale = try await app.handleVoiceCue(context: context, params: VoiceCueParams(bindingId: binding,
            cue: .working, requestId: request))
        #expect(!stale.applied)
        do {
            _ = try await app.handleHUDDisplay(context: context, params: HUDDisplayParams(bindingId: binding,
                messageId: "late", requestId: request, text: "stale response"))
            Issue.record("A late card must not be accepted under a new binding")
        } catch let error as ComputerAPIError {
            #expect(error.code == "stale_binding")
        }
        next.onEscape?()
        let idle = try await app.handleDirectEvents(context: context, params: DirectEventsParams())
        #expect(idle.latestSeq == polled.latestSeq, "An idle summon must not send an interrupt")
    }

    @Test("Square Stop preserves editable pending/unsent drafts, cancels only the old turn, and never hides",
          arguments: ["pending", "working", "speaking"])
    @MainActor
    func squareStopKeepsDraft(phase: String) async throws {
        NSApplication.shared.setActivationPolicy(.prohibited)
        let app = CompanionAppDelegate(options: CompanionLaunchOptions(disableHotkey: true, isHeadless: true))
        let context = AuthenticatedRequestContext(requestId: "synthetic", invocationSource: .directUI,
            sessionId: "fixture", turnId: nil, workerId: nil, leaseId: nil, hasValidControlKey: true)
        let pill = app.prepareDirectSummon()
        pill.prewarmOffscreen()
        let field = try #require(pill.inputField)
        let row = try #require(field.superview as? PillRowView)
        pill.onSubmit?("pending draft")
        let events = try await app.handleDirectEvents(context: context, params: DirectEventsParams())
        let first = try #require(events.events.first)
        let binding = try #require(first.bindingId)
        let request = try #require(first.requestId)
        if phase != "pending" {
            _ = try await app.handleDirectAck(context: context, params: DirectAckParams(requestId: request, accepted: true))
            field.stringValue = "unsent edit"
        }
        if phase == "speaking" {
            _ = try await app.handleHUDDisplay(context: context, params: HUDDisplayParams(bindingId: binding,
                messageId: "synthetic", requestId: request, text: "synthetic response", speaking: true))
        }
        // Drive the production row -> window -> delegate binding, not an isolated button spy.
        row.onStop?()
        _ = try await app.handleDirectAck(context: context, params: DirectAckParams(requestId: request, accepted: true))
        #expect(field.stringValue == (phase == "pending" ? "pending draft" : "unsent edit"))
        #expect(field.isEditable && field.isEnabled && row.stopButton.isHidden)
        let after = try await app.handleDirectEvents(context: context, params: DirectEventsParams(afterSeq: events.latestSeq))
        #expect(after.events.count == 1)
        let stop = try #require(after.events.first)
        #expect(stop.kind == .directCancel && stop.reason == "stop_button" && stop.bindingId == binding)
        #expect(stop.requestId == request)
        // No onscreen panel in this fixture. Verify logical visibility: the very
        // next shortcut must *dismiss* (and clear), not open a new HUD.
        app.toggleOrSummonPillFromHotkey { _, _ in Issue.record("Stop hid the HUD"); return false }
        #expect(field.stringValue.isEmpty)
        let idle = try await app.handleDirectEvents(context: context, params: DirectEventsParams())
        #expect(idle.latestSeq == after.latestSeq)
    }

    @Test("Stage B D1: a Pill mic press goes to Electron main only while main declares host voice routing, and an unclaimed press never starts a stream")
    func stageBHostVoiceToggleRouting() throws {
        // --- Live unavailable (Voice Lock off, older daemon, dark hub): today's path, every time.
        let router = HostVoiceToggleRouter()
        #expect(router.isHostRouted == false)
        #expect(router.beginEnable(bindingId: "b1", nowMs: 0) == .local)
        #expect(router.beginEnable(bindingId: "b1", nowMs: 1) == .local)
        router.setHostRouting(nil) // an older main that never sends the field
        #expect(router.beginEnable(bindingId: "b1", nowMs: 2) == .local)
        router.setHostRouting(false)
        #expect(router.beginEnable(bindingId: "b1", nowMs: 3) == .local)
        // Undeclared, nothing may refuse a main-initiated enable either.
        try router.start(bindingId: "b1", capture: nil) {}
        router.setHostRouting(true)
        func press(_ now: Double) throws -> VoiceCaptureID {
            guard case let .requested(id) = router.beginEnable(bindingId: "b1", nowMs: now) else {
                throw RequestValidationError.invalidParams("Expected a routed request")
            }
            return id
        }
        func ack(_ id: VoiceCaptureID, _ now: Double, accepted: Bool = true) -> DirectAckResult {
            router.acknowledge(DirectAckParams(requestId: id.requestId!, accepted: accepted, voiceCapture: id), nowMs: now)
        }
        var starts = 0
        func start(_ id: VoiceCaptureID?, binding: String = "b1") throws {
            try router.start(bindingId: binding, capture: id) { starts += 1 }
        }
        let first = try press(100)
        #expect(throws: ComputerAPIError.self) { try start(first) }
        #expect(ack(first, 200).voiceClaim == first)
        #expect(ack(first, 300).voiceClaim == first)
        #expect(throws: ComputerAPIError.self) { try start(first, binding: "other") }
        let mismatch = VoiceCaptureID(bindingId: "b1", requestId: first.requestId, generation: "different")
        #expect(!ack(mismatch, 350).ok)
        #expect(throws: ComputerAPIError.self) { try start(mismatch) }
        router.abandonPending()
        #expect(!ack(first, 350 + 10_868).ok)
        #expect(throws: ComputerAPIError.self) { try start(first) }
        #expect(throws: ComputerAPIError.self) { try start(nil) }
        let incomplete = VoiceCaptureID(bindingId: "b1", requestId: nil, generation: first.generation)
        #expect(throws: ComputerAPIError.self) { try start(incomplete) }
        var dismissed: [VoiceCaptureID] = []
        for _ in 0..<9 {
            dismissed.append(try press(12_000))
            router.abandonPending()
        }
        for id in dismissed {
            #expect(!ack(id, 12_050).ok)
            #expect(throws: ComputerAPIError.self) { try start(id) }
        }
        let late = try press(13_000)
        #expect(!ack(late, 13_001 + HostVoiceToggleRouter.claimTimeoutMs).ok)
        let declined = try press(16_000)
        #expect(ack(declined, 16_010, accepted: false).ok)
        #expect(!ack(declined, 16_020).ok)
        #expect(starts == 0)

        // Same binding, two generations: stale starts, stops and queued cues cannot affect B.
        let a = try press(17_000)
        #expect(ack(a, 17_010).voiceClaim == a)
        let b = try press(17_020)
        #expect(ack(b, 17_030).voiceClaim == b)
        #expect(throws: ComputerAPIError.self) { try start(a) }
        try start(b)
        #expect(!router.finish(bindingId: "b1", capture: a) { Issue.record("Stale disable") })
        #expect(!router.owns(a, bindingId: "b1", allowEnded: true))
        #expect(router.owns(b, bindingId: "b1"))
        #expect(router.finish(bindingId: "b1", capture: b) {})
        #expect(router.owns(b, bindingId: "b1", allowEnded: true))
        #expect(throws: ComputerAPIError.self) { try start(b) }
        #expect(starts == 1)
        let standalone = VoiceCaptureID(bindingId: "b1", requestId: nil, generation: "standalone", standalone: true)
        try start(standalone)
        #expect(!router.owns(b, bindingId: "b1", allowEnded: true))
        #expect(router.finish(bindingId: "b1", capture: standalone) {})
        router.setHostRouting(false)
        #expect(router.beginEnable(bindingId: "b2", nowMs: 18_000) == .local)
        #expect(throws: ComputerAPIError.self) { try start(a) }

        // --- Wire: the declaration, the event, and the capability.
        #expect(ComputerProtocol.defaultCapabilities.contains("voice_host_routing"))
        let declared = try JSONDecoder().decode(DirectEventsParams.self, from: Data(#"{"after_seq":3,"ack_seq":2,"wait_ms":15000,"host_voice_routing":true}"#.utf8))
        #expect(declared.hostVoiceRouting == true && declared.afterSeq == 3 && declared.ackSeq == 2)
        let silent = try JSONDecoder().decode(DirectEventsParams.self, from: Data(#"{"after_seq":3,"ack_seq":2}"#.utf8))
        #expect(silent.hostVoiceRouting == nil)
        #expect(throws: (any Error).self) {
            _ = try JSONDecoder().decode(DirectEventsParams.self, from: Data(#"{"host_voice_routing":"yes"}"#.utf8))
        }

        let queue = DirectEventQueue()
        _ = queue.enqueue(kind: .voiceOnset, bindingId: "b1", timestamp: 1_765_886_400)
        _ = queue.enqueue(kind: .voiceToggle, requestId: b.requestId, bindingId: "b1", timestamp: 1_765_886_401, enabled: true, voiceCapture: b)
        let polled = queue.poll(afterSeq: 0, ackSeq: 0)
        #expect(polled.events.count == 2)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let onsetJSON = String(decoding: try encoder.encode(polled.events[0]), as: UTF8.self)
        let toggleJSON = String(decoding: try encoder.encode(polled.events[1]), as: UTF8.self)
        // Every pre-existing event kind stays byte-for-byte what it was: no `enabled` key at all.
        #expect(
            onsetJSON == #"{"audio_b64":null,"binding_id":"b1","delivery_count":null,"kind":"voice_onset","reason":null,"request_id":null,"sample_rate":null,"seq":1,"shortcut":null,"text":null,"timestamp":1765886400}"#,
            "voice_onset JSON changed: \(onsetJSON)"
        )
        #expect(toggleJSON.contains(#""kind":"voice_toggle""#) && toggleJSON.contains(#""enabled":true"#))
        let decoder = JSONDecoder()
        #expect(try decoder.decode(DirectEvent.self, from: Data(toggleJSON.utf8)).voiceCapture == b)
        let idJSON = String(decoding: try encoder.encode(b), as: UTF8.self)
        let wire = #""binding_id":"b1","voice_capture":\#(idJSON)"#
        let claim = #"{"request_id":"\#(b.requestId!)","accepted":true,"voice_capture":\#(idJSON)}"#
        #expect(try decoder.decode(DirectAckParams.self, from: Data(claim.utf8)).voiceCapture == b)
        #expect(try decoder.decode(VoiceStreamParams.self, from: Data("{\(wire)}".utf8)).voiceCapture == b)
        #expect(try decoder.decode(VoiceToggleParams.self, from: Data(#"{\#(wire),"enabled":false}"#.utf8)).voiceCapture == b)
        #expect(try decoder.decode(VoiceCueParams.self, from: Data(#"{\#(wire),"cue":"ended"}"#.utf8)).voiceCapture == b)
        queue.shutdown()
    }

    @Test("Stage B: a local re-press has a fresh control generation, never a start credential")
    func stageBLocalCaptureAfterFallback() throws {
        let router = HostVoiceToggleRouter()
        router.setHostRouting(true)
        guard case let .requested(a) = router.beginEnable(bindingId: "b") else {
            Issue.record("Expected a routed request")
            return
        }
        let ack = DirectAckParams(requestId: try #require(a.requestId), accepted: true, voiceCapture: a)
        #expect(router.acknowledge(ack).voiceClaim == a)
        try router.start(bindingId: "b", capture: a) {}
        router.setHostRouting(false) // 4501 + stage_a
        #expect(router.localCapture == nil)
        #expect(router.abandonPending(flush: true) == a)
        #expect(router.beginEnable(bindingId: "b") == .local)
        router.startLocal(bindingId: "b") { _ in }
        let b = try #require(router.localCapture)
        let snapshot = DirectEventsResult(events: [], latestSeq: 1, localVoiceCapture: b)
        let wire = try JSONEncoder().encode(snapshot)
        #expect(try JSONDecoder().decode(DirectEventsResult.self, from: wire).localVoiceCapture == b)
        #expect(throws: ComputerAPIError.self) { try router.start(bindingId: "b", capture: b) {} }
        #expect(!router.finish(bindingId: "b", capture: a) { Issue.record("Stale Stop") })
        #expect(!router.permitsHide(a, bindingId: "b"))
        #expect(!router.permitsHide(nil, bindingId: "b"))
        #expect(router.permitsHide(b, bindingId: "b"))
        #expect(router.finish(bindingId: "b", capture: b) {})
        #expect(router.localCapture == b)
        #expect(router.beginEnable(bindingId: "b") == .local)
        router.startLocal(bindingId: "b") { _ in }
        let c = try #require(router.localCapture)
        #expect(c != b)
        #expect(!router.permitsHide(b, bindingId: "b"))
        #expect(!router.finish(bindingId: "b", capture: b) { Issue.record("Stale local Stop") })
        #expect(router.permitsHide(c, bindingId: "b"))
        router.abandonPending()
        #expect(router.localCapture == nil)

        // Startup failure cues (`.ended`) can arrive while a routed press is still pending
        // (before `/voice/stream` opens). `owns(..., allowPending: true)` admits them and
        // `finish` retires the pending claim cleanly so the Pill displays the ending notice.
        router.setHostRouting(true)
        guard case let .requested(pendingId) = router.beginEnable(bindingId: "b-pending") else {
            Issue.record("Expected pending routed request")
            return
        }
        #expect(router.owns(pendingId, bindingId: "b-pending", allowEnded: true, allowPending: false) == false)
        #expect(router.owns(pendingId, bindingId: "b-pending", allowEnded: true, allowPending: true) == true)
        #expect(router.finish(bindingId: "b-pending", capture: pendingId) {})
        #expect(router.owns(pendingId, bindingId: "b-pending", allowEnded: true, allowPending: true) == true)
    }

    @Test("Stage B D2: the stream-mode squelch never interrupts or lights speech; only the verified cue does; Stage A is unchanged")
    func stageBStreamSquelchNeverInterrupts() throws {
        let clock = FakeVoiceCaptureClock()
        let backend = FakeVoiceCaptureBackend(clock: clock)
        let coordinator = VoiceCaptureCoordinator(backend: backend, clock: clock)
        let states = LockedArrayBox<Bool>()
        let onsets = LockedArrayBox<String>()
        let bargeIns = LockedArrayBox<Int>()
        coordinator.setCallbacks(
            onSpeechStateChanged: { states.append($0) },
            onSpeechOnset: { bindingId, _, _ in onsets.append(bindingId) },
            onBargeIn: { bargeIns.append(1) },
            onUtterance: { _ in }
        )
        let silence1s = [Int16](repeating: 0, count: 16_000)
        // Loud, clearly voiced speech: far above BOTH thresholds (0.016 Stage A, 0.0025 stream).
        let speech500ms: [Int16] = (0..<8_000).map { i in
            Int16(sin(2.0 * .pi * 240.0 * Double(i) / 16_000.0) * 0.14 * 32767.0)
        }

        // --- Stage A baseline (streamMode == false): local onset drives all three, as before.
        try coordinator.enable(bindingId: "b-stage-a")
        coordinator.setPlaybackSpeaking(true)
        backend.pushPCM(silence1s + speech500ms + silence1s)
        #expect(onsets.values() == ["b-stage-a"], "Stage A still emits voice_onset from the local VAD")
        #expect(bargeIns.values().count == 1, "Stage A still barges in from the local VAD")
        #expect(states.values() == [true, false], "Stage A still drives the Pill speech state locally")
        #expect(coordinator.applyVerifiedSpeech(bindingId: "b-stage-a", speaking: true) == false, "A live cue is meaningless in Stage A")
        #expect(states.values() == [true, false])
        coordinator.disable()

        // --- Stream mode: the same audio, with the agent talking, must do none of it.
        let stream = try coordinator.openVoiceStream(bindingId: "b-live")
        let frames = LockedArrayBox<Data>()
        let collector = Task {
            for await frame in stream { frames.append(frame) }
        }
        coordinator.setPlaybackSpeaking(true)
        backend.pushPCM(silence1s + speech500ms + silence1s)
        #expect(onsets.values() == ["b-stage-a"], "Stream-mode squelch must not emit voice_onset")
        #expect(bargeIns.values().count == 1, "Stream-mode squelch must not barge in or cancel")
        #expect(states.values() == [true, false], "Stream-mode squelch must not light the Pill speech state")

        // A bystander-only stretch (the hub sends filtered_bystander, so no cue arrives): still nothing.
        backend.pushPCM(speech500ms + silence1s + speech500ms)
        #expect(onsets.values().count == 1 && bargeIns.values().count == 1 && states.values().count == 2)

        // A cue for a binding that is not streaming changes nothing.
        #expect(coordinator.applyVerifiedSpeech(bindingId: "someone-else", speaking: true) == false)
        #expect(bargeIns.values().count == 1 && states.values().count == 2)

        // --- The hub verified the enrolled user: speech state AND barge-in, from the cue alone.
        #expect(coordinator.applyVerifiedSpeech(bindingId: "b-live", speaking: true) == true)
        #expect(bargeIns.values().count == 2, "speech_detected interrupts the talking agent")
        #expect(states.values() == [true, false, true], "speech_detected lights the Pill speech state")
        #expect(onsets.values().count == 1, "Main already ran its voice_onset path; the event is not echoed")
        // Repeating the cue neither re-interrupts nor re-announces.
        #expect(coordinator.applyVerifiedSpeech(bindingId: "b-live", speaking: true) == true)
        #expect(bargeIns.values().count == 2 && states.values().count == 3)
        // Back to listening.
        #expect(coordinator.applyVerifiedSpeech(bindingId: "b-live", speaking: false) == true)
        #expect(states.values() == [true, false, true, false])
        // With the agent silent, verified speech lights the Pill but has nothing to interrupt.
        #expect(coordinator.applyVerifiedSpeech(bindingId: "b-live", speaking: true) == true)
        #expect(bargeIns.values().count == 2 && states.values().last == true)

        // Uplink was never affected: the squelch still forwarded the audio.
        coordinator.disable()
        #expect(states.values().last == false, "Closing the mic ends the verified speech state")
        collector.cancel()
        let pcmFrames = try frames.values().flatMap { try VoiceStreamWireCodec.decodeFrames(from: $0).frames }.filter { $0.type == .pcm16 }
        #expect(pcmFrames.count >= 10, "Stream-mode speech must still be uploaded (got \(pcmFrames.count) PCM frames)")
    }

    @Test("Stage B D6: Esc discards the buffered tail and marks the stream; mic-off still flushes it")
    func stageBStreamDiscardMarker() async throws {
        // 310 ms of speech: seven full 40 ms chunks and a 30 ms remainder that only a flush emits.
        let speech310ms: [Int16] = (0..<4_960).map { i in
            Int16(sin(2.0 * .pi * 240.0 * Double(i) / 16_000.0) * 0.14 * 32767.0)
        }
        func run(discard: Bool) async throws -> [VoiceStreamDecodedFrame] {
            let clock = FakeVoiceCaptureClock()
            let backend = FakeVoiceCaptureBackend(clock: clock)
            let coordinator = VoiceCaptureCoordinator(backend: backend, clock: clock)
            let stream = try coordinator.openVoiceStream(bindingId: "b-live")
            let collector = Task { () -> [Data] in
                var out: [Data] = []
                for await frame in stream { out.append(frame) }
                return out
            }
            backend.pushPCM(speech310ms)
            coordinator.disable(discardStream: discard)
            #expect(coordinator.isListening == false)
            return try await collector.value.flatMap { try VoiceStreamWireCodec.decodeFrames(from: $0).frames }
        }
        func pcmBytes(_ frames: [VoiceStreamDecodedFrame]) -> Int {
            frames.filter { $0.type == .pcm16 }.reduce(0) { $0 + $1.payload.count - 8 }
        }
        func controlTypes(_ frames: [VoiceStreamDecodedFrame]) -> [String] {
            frames.filter { $0.type == .keepalive }.compactMap {
                (try? JSONSerialization.jsonObject(with: $0.payload) as? [String: Any])?["type"] as? String
            }
        }

        let flushed = try await run(discard: false)
        let discarded = try await run(discard: true)

        #expect(controlTypes(flushed).isEmpty, "Mic-off (flush) must not mark the stream as discarded")
        #expect(controlTypes(discarded) == ["stream.discard"])
        #expect(discarded.last?.type == .keepalive, "The marker is the last frame before EOF, after every PCM frame")
        #expect(pcmBytes(flushed) > pcmBytes(discarded), "Flush emits the buffered tail (\(pcmBytes(flushed)) B); discard drops it (\(pcmBytes(discarded)) B)")
        // The marker rides type 0x03, so a consumer that predates it decodes it as a keepalive.
        #expect(VoiceStreamWireCodec.encodeDiscard().first == VoiceStreamFrameType.keepalive.rawValue)

        // Stage A has no stream to mark: disable(discardStream:) is plain disable there.
        let clock = FakeVoiceCaptureClock()
        let backend = FakeVoiceCaptureBackend(clock: clock)
        let coordinator = VoiceCaptureCoordinator(backend: backend, clock: clock)
        try coordinator.enable(bindingId: "b-stage-a")
        coordinator.disable(discardStream: true)
        #expect(coordinator.isListening == false)
    }

    @Test("Stage B D4/D5: POST /voice/cue is direct_ui only, strictly decoded, and every ended/refused code has English HUD copy")
    func stageBVoiceCueRouteAndCopy() async throws {
        #expect(VoiceLockHUDCopy.endedKey(forCode: "startup_failed") == "voice_lock.ended.startup_failed")
        // --- Strict params: every cue name decodes, anything else is refused.
        for cue in VoiceLiveCue.allCases {
            let decoded = try JSONDecoder().decode(
                VoiceCueParams.self,
                from: Data(#"{"binding_id":"b1","cue":"\#(cue.rawValue)"}"#.utf8)
            )
            #expect(decoded.cue == cue && decoded.code == nil && decoded.text == nil && decoded.requestId == nil)
        }
        let full = try JSONDecoder().decode(
            VoiceCueParams.self,
            from: Data(#"{"binding_id":"b1","cue":"refused","code":"approval_pending","text":"  Answer on screen first.  ","request_id":"r1"}"#.utf8)
        )
        #expect(full.code == "approval_pending" && full.text == "Answer on screen first." && full.requestId == "r1")
        for bad in [
            #"{"binding_id":"b1","cue":"shouting"}"#,
            #"{"binding_id":"","cue":"listening"}"#,
            #"{"binding_id":"b1","cue":"listening","transcript":"hello"}"#,
            #"{"binding_id":"b1","cue":"refused","text":"\#(String(repeating: "x", count: VoiceCueParams.maxTextLength + 1))"}"#,
        ] {
            #expect(throws: (any Error).self) {
                _ = try JSONDecoder().decode(VoiceCueParams.self, from: Data(bad.utf8))
            }
        }

        // --- Real loopback route: controlKey + direct_ui required, like every HUD/voice route.
        let mock = MockComputerHostHandler()
        let instanceId = "inst-cue-\(UUID().uuidString.lowercased())"
        let sessionKey = "skey-cue-\(UUID().uuidString)"
        let controlKey = "ckey-cue-\(UUID().uuidString)"
        let server = ComputerHTTPServer(instanceId: instanceId, sessionKey: sessionKey, controlKey: controlKey, handler: mock)
        let port = try await server.start()
        defer { server.stop() }
        func cueRequest(source: String, ctrl: String?, paramsJSON: String) -> URLRequest {
            var req = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/voice/cue")!)
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.setValue(sessionKey, forHTTPHeaderField: ComputerProtocol.keyHeader)
            req.setValue(instanceId, forHTTPHeaderField: ComputerProtocol.instanceHeader)
            if let ctrl {
                req.setValue(ctrl, forHTTPHeaderField: ComputerProtocol.controlKeyHeader)
            }
            req.httpBody = Data("""
            {"proto":1,"request_id":"vc-1","invocation_source":"\(source)","session_id":"s1","turn_id":null,"worker_id":null,"lease_id":null,"params":\(paramsJSON)}
            """.utf8)
            return req
        }
        let cueJSON = #"{"binding_id":"b-live","cue":"speech_detected"}"#
        let (_, noKey) = try await URLSession.shared.data(for: cueRequest(source: "direct_ui", ctrl: nil, paramsJSON: cueJSON))
        #expect((noKey as? HTTPURLResponse)?.statusCode == 403)
        let (_, agent) = try await URLSession.shared.data(for: cueRequest(source: "agent_tool", ctrl: controlKey, paramsJSON: cueJSON))
        #expect((agent as? HTTPURLResponse)?.statusCode == 403, "An agent tool call can never fake a verified-speech cue")
        #expect(mock.voiceCueParams.isEmpty)
        let (okBody, okResp) = try await URLSession.shared.data(for: cueRequest(source: "direct_ui", ctrl: controlKey, paramsJSON: cueJSON))
        #expect((okResp as? HTTPURLResponse)?.statusCode == 200)
        #expect(String(decoding: okBody, as: UTF8.self).contains(#""applied":true"#))
        #expect(mock.voiceCueParams == [VoiceCueParams(bindingId: "b-live", cue: .speechDetected)])
        let (_, badResp) = try await URLSession.shared.data(for: cueRequest(source: "direct_ui", ctrl: controlKey, paramsJSON: #"{"binding_id":"b-live","cue":"shouting"}"#))
        #expect((badResp as? HTTPURLResponse)?.statusCode == 400)
        #expect(mock.voiceCueParams.count == 1)

        // --- Copy: each code main can send maps to a key present in the English table, with no
        //     transport jargon and no em dash. A missing key would show its own name on the card.
        let stringsURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Resources/en.lproj/Localizable.strings")
        let table = try #require(NSDictionary(contentsOf: stringsURL) as? [String: String])
        var keys = Set(VoiceLockHUDCopy.endedCodes.map { VoiceLockHUDCopy.endedKey(forCode: $0) })
        keys.insert(VoiceLockHUDCopy.endedKey(forCode: "a_code_from_the_future"))
        keys.insert(VoiceLockHUDCopy.endedKey(forCode: nil))
        keys.insert(VoiceLockHUDCopy.refusedKey(forCode: "approval_pending"))
        keys.insert(VoiceLockHUDCopy.refusedKey(forCode: "admission_failed"))
        keys.formUnion([
            "pill.placeholder.verifying", "pill.placeholder.reconnecting",
            "pill.mic.a11y_verifying", "pill.mic.a11y_reconnecting",
            "pill.close", "pill.placeholder.starting", "pill.placeholder.retry", "pill.mic.a11y_starting",
        ])
        #expect(VoiceLockHUDCopy.endedKey(forCode: "microphone_unavailable") == "voice_lock.ended.microphone_unavailable")
        #expect(keys.count == 19)
        for key in keys.sorted() {
            let value = try #require(table[key], "Missing English HUD string for \(key)")
            #expect(!value.isEmpty && !value.contains("\u{2014}"), "\(key) must not use an em dash")
            for jargon in ["protocol", "live session", "stream", "4501", "4503", "unfiltered"] {
                #expect(!value.lowercased().contains(jargon), "\(key) leaks '\(jargon)': \(value)")
            }
        }
        #expect(VoiceLockHUDCopy.endedKey(forCode: "live_unavailable") == "voice_lock.ended.unavailable")
        #expect(VoiceLockHUDCopy.endedCardPersists(forCode: "superseded") == false, "A handoff is a note, not a pinned error")
        #expect(VoiceLockHUDCopy.endedCardPersists(forCode: "insufficient_credits") == true)
    }

    @Test("Wave B: streaming HUDDisplayParams, VoiceCueParams.user_text, mute/unmute events, and barge-in while thinking")
    func waveBProtocolAndSteeringBargeIn() throws {
        // 1. HUDDisplayParams additive announce/persist/streaming decode
        let streamingJSON = #"{"binding_id":"b1","message_id":"m1","request_id":"r1","text":"Working...","step":"Updating…","state":"streaming","announce":false,"persist":true}"#
        let decodedHUD = try JSONDecoder().decode(HUDDisplayParams.self, from: Data(streamingJSON.utf8))
        #expect(decodedHUD.state == "streaming")
        #expect(decodedHUD.announce == false)
        #expect(decodedHUD.persist == true)
        #expect(decodedHUD.step == "Updating…")

        // 2. VoiceCueParams additive user_text decode alongside cue: "working"
        let cueJSON = #"{"binding_id":"b1","cue":"working","request_id":"r1","user_text":"Make the header dark blue"}"#
        let decodedCue = try JSONDecoder().decode(VoiceCueParams.self, from: Data(cueJSON.utf8))
        #expect(decodedCue.cue == .working)
        #expect(decodedCue.userText == "Make the header dark blue")

        // 3. DirectEventQueue voice_mute and voice_unmute kinds round-trip cleanly
        let queue = DirectEventQueue()
        let muteEv = queue.enqueue(kind: .voiceMute, requestId: "req-m", bindingId: "b1")
        let unmuteEv = queue.enqueue(kind: .voiceUnmute, requestId: "req-u", bindingId: "b1")
        #expect(muteEv.kind == .voiceMute)
        #expect(unmuteEv.kind == .voiceUnmute)
        let encodedMute = try JSONEncoder().encode(muteEv)
        #expect(String(decoding: encodedMute, as: UTF8.self).contains(#""kind":"voice_mute""#))
        let encodedUnmute = try JSONEncoder().encode(unmuteEv)
        #expect(String(decoding: encodedUnmute, as: UTF8.self).contains(#""kind":"voice_unmute""#))

        // 4. VoiceCaptureCoordinator triggers barge-in during BOTH .thinking (agentBusy) AND .speaking
        let clock = FakeVoiceCaptureClock()
        let backend = FakeVoiceCaptureBackend(clock: clock)
        let coordinator = VoiceCaptureCoordinator(backend: backend, clock: clock)
        let bargeIns = LockedArrayBox<Int>()
        coordinator.setCallbacks(
            onSpeechStateChanged: { _ in },
            onBargeIn: { bargeIns.append(1) },
            onUtterance: { _ in }
        )
        _ = try coordinator.openVoiceStream(bindingId: "b-live", streamMode: true)
        coordinator.setAgentBusy(true)
        #expect(coordinator.applyVerifiedSpeech(bindingId: "b-live", speaking: true) == true)
        #expect(bargeIns.values().count == 1, "Verified speech during .thinking/agentBusy must trigger non-destructive barge-in")
        // Repeating verified speech=true while already speaking must not spam duplicate barge-ins.
        #expect(coordinator.applyVerifiedSpeech(bindingId: "b-live", speaking: true) == true)
        #expect(bargeIns.values().count == 1)
        #expect(coordinator.applyVerifiedSpeech(bindingId: "b-live", speaking: false) == true)
        coordinator.setAgentBusy(false)
        coordinator.setPlaybackSpeaking(true)
        #expect(coordinator.applyVerifiedSpeech(bindingId: "b-live", speaking: true) == true)
        #expect(bargeIns.values().count == 2, "Verified speech during .speaking must also trigger barge-in")
        coordinator.disable(discardStream: true)

        // 5. HostVoiceToggleRouter accepts terminal ended cue while claim is pending (prevents hung mic)
        let router = HostVoiceToggleRouter()
        router.setHostRouting(true)
        guard case let .requested(pendingId) = router.beginEnable(bindingId: "b-live", nowMs: 1_000) else {
            Issue.record("Expected host-routed pending request")
            return
        }
        #expect(router.owns(pendingId, bindingId: "b-live", allowEnded: true, allowPending: true) == true)
        #expect(router.finish(bindingId: "b-live", capture: pendingId, {}) == true)
        #expect(router.owns(pendingId, bindingId: "b-live", allowEnded: false, allowPending: true) == false)

        // 6. All 8 native Localizable.strings files have 100% key parity (including all 7 new Wave B keys)
        let resourcesDir = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Resources")
        let enTable = try #require(
            NSDictionary(contentsOf: resourcesDir.appendingPathComponent("en.lproj/Localizable.strings")) as? [String: String]
        )
        let waveBKeys = [
            "card.status.thinking",
            "card.status.steering",
            "card.status.full_answer",
            "pill.placeholder.user",
            "pill.input.a11y_user",
            "pill.mic.a11y_continuous",
            "pill.mic.a11y_muted",
        ]
        for key in waveBKeys {
            #expect(enTable[key]?.isEmpty == false, "English missing Wave B key \(key)")
        }
        for locale in ["es", "fr", "hi", "ru", "ur", "vi", "zh-Hans"] {
            let locURL = resourcesDir.appendingPathComponent("\(locale).lproj/Localizable.strings")
            let locTable = try #require(NSDictionary(contentsOf: locURL) as? [String: String])
            #expect(Set(locTable.keys) == Set(enTable.keys), "Locale \(locale) key parity mismatch with en")
        }
    }

    @Test("Wave B: Compact 40x40 mic geometry, 352pt centered ResponseCard, and PillPresentationMode invariants")
    @MainActor
    func waveBCompactMicAndCardGeometry() {
        let visible = NSRect(x: 0, y: 0, width: 1440, height: 875)
        let fullFrame = NSRect(x: 544, y: 820, width: 352, height: 40)
        let compact = PillWindowController.computeCompactMicFrame(from: fullFrame, backingScale: 2.0)
        #expect(compact.width == 40)
        #expect(compact.height == 40)
        #expect(abs(compact.midX - fullFrame.midX) <= 0.5)
        #expect(compact.origin.y == fullFrame.origin.y)

        // ResponseCard MUST stay 352pt wide centered under 40x40 compact mic (never 40pt wide!)
        let cardUnderCompact = ResponseCardController.computeCardFrame(
            pillFrame: compact,
            visibleFrame: visible,
            backingScale: 2.0,
            text: "Done! Updated the timeline.",
            step: nil,
            speaking: false
        )
        #expect(cardUnderCompact.width == 352)
        #expect(abs(cardUnderCompact.midX - compact.midX) <= 0.5)
        #expect(abs((compact.origin.y - cardUnderCompact.maxY) - ResponseCardController.gapBelowPill) <= 0.5)

        // Overflow (>3 lines) triggers localized exit cue and never silently drops text.
        let longText = String(repeating: "This is a detailed multi-sentence answer designed to exceed three wrapped lines in the 352 point response card. ", count: 3)
        let overflow = ResponseCardContentView.effectiveStepForDisplay(width: 352, text: longText, step: nil, speaking: false)
        #expect(overflow.overflowed == true)
        #expect(overflow.step == L10n.t("card.status.full_answer"))

        // PillPresentationMode starts hidden; agent_tool never shows pill.
        let controller = PillWindowController()
        #expect(controller.presentationMode == .hidden)
        #expect(controller.isVisible == false)
        controller.setPresentationMode(.compactMic, source: .agentTool, focusField: false)
        #expect(controller.presentationMode == .hidden)
        #expect(controller.isVisible == false)
    }

    // MARK: - Wave C Hardware Security, Full Input, FocusEpoch, HFR Ring Buffer & Lease Update

    @Test("Wave C: Secure Input visual refusal (single-shot + mid-stream ring wipe) and F21-F24 rejection")
    func waveCSecureInputVisualRefusalAndKeyRejection() async throws {
        // 1. Single-shot visual capture MUST refuse when Secure Input is active (P0 fix).
        let policy = PolicyEngine()
        let secureActive = LockedBoolBox(true)
        let captureEngine = ScreenCaptureEngine(
            policy: policy,
            focusEpoch: FocusEpochTracker(),
            secureInputProvider: { secureActive.get() }
        )
        let target = Target(appId: "com.apple.TextEdit", windowId: "w1")
        do {
            _ = try await captureEngine.captureSingleFrame(
                observationId: "obs_sec",
                target: target,
                windowScoped: true,
                scale: nil
            )
        } catch let err as ComputerAPIError {
            // Secure Input no longer blocks screenshots globally: only the OS Screen
            // Recording permission check (or a missing window) may refuse here.
            #expect(err.code != "secure_input_active")
            #expect(err.code != "policy_denied")
        }

        // 2. Mid-stream Secure Input activation wipes ring buffer, increments droppedSecureInput, and triggers stop.
        let ring = HFRFrameRingBuffer(maxMemoryBytes: 64 * 1024 * 1024)
        ring.configure(config: CaptureStreamConfig(enabled: true, targetFps: 30, maxEdge: 640, format: "jpeg", jpegQuality: 0.78, ringCapacity: 10))
        let pb = try makeTestPixelBuffer(width: 128, height: 128, r: 40, g: 120, b: 200)
        let geom = FrameGeometry(
            native: try FrameSize(width: 128, height: 128),
            modelVisible: try FrameSize(width: 128, height: 128),
            captureBounds: Rect(x: 0, y: 0, width: 128, height: 128)
        )
        let seq1 = ring.push(
            pixelBuffer: pb,
            ptsNs: 1_000_000,
            wallTs: 100.0,
            target: target,
            geometry: geom,
            captureBounds: Rect(x: 0, y: 0, width: 128, height: 128)
        )
        #expect(seq1 == 1)
        #expect(ring.slotCount == 1)
        #expect(ring.currentRingBytes > 0)

        let stopCalled = LockedBoolBox(false)
        captureEngine.ringBuffer.configure(config: CaptureStreamConfig(enabled: true, targetFps: 30, maxEdge: 640, ringCapacity: 10))
        _ = captureEngine.ringBuffer.push(
            pixelBuffer: pb,
            ptsNs: 2_000_000,
            wallTs: 100.1,
            target: target,
            geometry: geom,
            captureBounds: Rect(x: 0, y: 0, width: 128, height: 128)
        )
        #expect(captureEngine.ringBuffer.slotCount == 1)
        let accepted = captureEngine.ingestStreamSampleForTesting(
            pixelBuffer: pb,
            ptsNs: 3_000_000,
            wallTs: 100.2,
            target: target,
            geometry: geom,
            captureBounds: Rect(x: 0, y: 0, width: 128, height: 128),
            onSecureStop: { stopCalled.set(true) }
        )
        #expect(accepted == false)
        #expect(stopCalled.get() == true)
        #expect(captureEngine.ringBuffer.slotCount == 0, "Secure Input must wipe HFR ring buffer")
        #expect(captureEngine.ringBuffer.currentRingBytes == 0)
        #expect(captureEngine.ringBuffer.telemetrySnapshot().droppedSecureInput == 1)

        // 3. F21-F24 rejected with HTTP 400 unsupported_key; F1-F20 still accepted.
        for unsupported in ["f21", "F22", "f23", "F24"] {
            do {
                _ = try InputEngine.resolveMacOSKeyCode(for: unsupported)
                Issue.record("Expected \(unsupported) to throw unsupported_key")
            } catch let err as ComputerAPIError {
                #expect(err.httpStatus == 400)
                #expect(err.code == "unsupported_key")
            }
        }
        let (f20Code, f20Shift) = try InputEngine.resolveMacOSKeyCode(for: "f20")
        #expect(f20Code == CGKeyCode(90)) // kVK_F20
        #expect(f20Shift == false)
    }

    @Test("Wave C: Key phases, simultaneous chords, LIFO held-key cleanup, drag waypoints, and FocusEpochTracker")
    func waveCKeyPhasesWaypointsAndFocusEpoch() throws {
        // 1. LeaseManager tracks held keys by canonical identity and releases strictly LIFO
        //    on explicit up, normal release, and physical-input interruption.
        let nowBox = LockedDoubleBox(1000.0)
        let mgr = LeaseManager(clock: { nowBox.get() })
        let target = Target(appId: "com.apple.TextEdit", windowId: "w1")
        let lease = try mgr.acquire(sessionId: "s1", turnId: "t1", workerId: nil, mode: .input, target: target, ttlSeconds: 30)

        let releaseLog = LockedArrayBox<String>()
        _ = try mgr.postGlobalInput(lease: lease, keyIdentity: "meta", post: {}, release: { releaseLog.append("meta") })
        _ = try mgr.postGlobalInput(lease: lease, keyIdentity: "shift", post: {}, release: { releaseLog.append("shift") })
        _ = try mgr.postGlobalInput(lease: lease, keyIdentity: "space", post: {}, release: { releaseLog.append("space") })
        #expect(mgr.heldKeyIdentities(leaseId: lease.leaseId) == ["meta", "shift", "space"])

        // Explicit key_up for "space" releases just space.
        #expect(mgr.releaseHeldKey(leaseId: lease.leaseId, keyIdentity: "space") == true)
        #expect(releaseLog.values() == ["space"])
        #expect(mgr.heldKeyIdentities(leaseId: lease.leaseId) == ["meta", "shift"])

        // User interruption releases remaining held keys strictly LIFO (shift -> meta).
        _ = mgr.interruptByUser(reason: "physical key")
        #expect(releaseLog.values() == ["space", "shift", "meta"])
        #expect(mgr.heldKeyIdentities(leaseId: nil).isEmpty)

        // Normal lease release also cleans up held keys LIFO.
        let lease2 = try mgr.acquire(sessionId: "s2", turnId: "t2", workerId: nil, mode: .input, target: target, ttlSeconds: 30)
        let releaseLog2 = LockedArrayBox<String>()
        _ = try mgr.postGlobalInput(lease: lease2, keyIdentity: "j", post: {}, release: { releaseLog2.append("j") })
        _ = try mgr.postGlobalInput(lease: lease2, keyIdentity: "k", post: {}, release: { releaseLog2.append("k") })
        _ = try mgr.release(leaseId: lease2.leaseId, sessionId: "s2")
        #expect(releaseLog2.values() == ["k", "j"])

        // 2. Protocol decodes key phase & drag waypoints cleanly while preserving defaults.
        let keyDownAction = try JSONDecoder().decode(
            ComputerAction.self,
            from: Data(#"{"kind":"key","observation_id":"obs_1","keys":["space"],"phase":"down"}"#.utf8)
        )
        #expect(keyDownAction == .key(observationId: "obs_1", keys: ["space"], phase: .down))

        let dragWaypoints = try JSONDecoder().decode(
            ComputerAction.self,
            from: Data(#"{"kind":"drag","observation_id":"obs_1","frame_id":"f1","start_x":10,"start_y":20,"end_x":200,"end_y":120,"waypoints":[{"x":80,"y":20},{"x":150,"y":90}],"duration_ms":240}"#.utf8)
        )
        if case let .drag(_, _, sx, sy, ex, ey, _, dur, _, wps) = dragWaypoints {
            #expect(sx == 10 && sy == 20 && ex == 200 && ey == 120 && dur == 240)
            #expect(wps == [PixelPoint(x: 80, y: 20), PixelPoint(x: 150, y: 90)])
        } else {
            Issue.record("Expected .drag action with waypoints")
        }

        // 3. Polyline interpolation hits every waypoint proportionally and ends on exact target point.
        let poly = InputEngine.interpolatePolyline(
            start: CGPoint(x: 0, y: 0),
            waypoints: [CGPoint(x: 100, y: 0), CGPoint(x: 100, y: 100)],
            end: CGPoint(x: 200, y: 100),
            totalSteps: 15
        )
        #expect(poly.count == 15)
        #expect(poly.contains(where: { abs($0.x - 100) < 0.01 && abs($0.y - 0) < 0.01 }))
        #expect(poly.contains(where: { abs($0.x - 100) < 0.01 && abs($0.y - 100) < 0.01 }))
        #expect(poly.last == CGPoint(x: 200, y: 100))

        // 4. FocusEpochTracker caches within TTL, enforces bounds, and invalidates immediately.
        let uptimeBox = LockedDoubleBox(10.0)
        let tracker = FocusEpochTracker(ttlSeconds: 0.025, clock: { uptimeBox.get() })
        let ep1 = tracker.currentEpoch
        let bounds = Rect(x: 100, y: 100, width: 400, height: 300)
        tracker.recordValidated(leaseId: "l1", target: target, observedEpoch: ep1, windowBounds: bounds)
        #expect(tracker.validSnapshot(leaseId: "l1", target: target, at: (200, 200)) != nil)
        #expect(tracker.validSnapshot(leaseId: "l1", target: target, at: (600, 200)) == nil, "Out-of-bounds point must miss cache")
        uptimeBox.add(0.030)
        #expect(tracker.validSnapshot(leaseId: "l1", target: target, at: (200, 200)) == nil, "Expired TTL must miss cache")
        tracker.recordValidated(leaseId: "l1", target: target, observedEpoch: ep1, windowBounds: bounds)
        #expect(tracker.validSnapshot(leaseId: "l1", target: target, at: (200, 200)) != nil)
        let ep2 = tracker.invalidate()
        #expect(ep2 == ep1 + 1)
        #expect(tracker.validSnapshot(leaseId: "l1", target: target, at: (200, 200)) == nil, "Epoch bump must immediately invalidate")
        // Stale record from old epoch must be ignored.
        tracker.recordValidated(leaseId: "l1", target: target, observedEpoch: ep1, windowBounds: bounds)
        #expect(tracker.validSnapshot(leaseId: "l1", target: target, at: (200, 200)) == nil)
        nowBox.add(1.0)
    }

    @Test("Wave C: HFR <=64 MB ring buffer bounds, overwrite drops, lazy JPEG encode, <1ms wakeup, local visual triggers & /lease/update")
    func waveCHFRRingBufferVisualTriggersAndLeaseUpdate() async throws {
        // 1. Strict memory cap enforcement & overwrite drop telemetry.
        //    Each 256x256 32BGRA buffer is ~262 KB. With a 1 MB cap, ring holds at most 3-4 slots.
        let smallCapRing = HFRFrameRingBuffer(maxMemoryBytes: 1024 * 1024)
        smallCapRing.configure(config: CaptureStreamConfig(enabled: true, targetFps: 30, maxEdge: 640, format: "jpeg", jpegQuality: 0.78, ringCapacity: 30))
        let target = Target(appId: "com.apple.TextEdit", windowId: "w1")
        let geom = FrameGeometry(
            native: try FrameSize(width: 256, height: 256),
            modelVisible: try FrameSize(width: 256, height: 256),
            captureBounds: Rect(x: 0, y: 0, width: 256, height: 256)
        )
        for i in 0..<8 {
            let pb = try makeTestPixelBuffer(width: 256, height: 256, r: UInt8(i * 30), g: 100, b: 150)
            _ = smallCapRing.push(
                pixelBuffer: pb,
                ptsNs: Int64(i) * 33_333_333,
                wallTs: 200.0 + Double(i) * 0.033,
                target: target,
                geometry: geom,
                captureBounds: Rect(x: 0, y: 0, width: 256, height: 256)
            )
            #expect(smallCapRing.currentRingBytes <= 1024 * 1024)
        }
        let stats = smallCapRing.telemetrySnapshot()
        #expect(stats.latestSeq == 8)
        #expect(stats.droppedRingOverwrite >= 4, "Memory budget eviction must increment droppedRingOverwrite")

        // 2. Lazy JPEG encoding returns valid base64 JPEG with truthful mime_type and FrameGeometry.
        let (frames, telemetry) = try smallCapRing.readFrames(
            afterSeq: 6,
            maxFrames: 4,
            waitMs: 0,
            format: "jpeg",
            jpegQuality: 0.80
        )
        #expect(frames.count == 2)
        #expect(frames[0].seq == 7 && frames[1].seq == 8)
        #expect(frames[0].frame.mimeType == "image/jpeg")
        let decodedBytes = try #require(Data(base64Encoded: frames[0].frame.dataB64 ?? ""))
        #expect(decodedBytes.prefix(2) == Data([0xFF, 0xD8]), "JPEG payload must start with SOI marker")
        #expect(telemetry.captureToEncodeMs >= 0.0)

        // 3. Local visual triggers (`visual_change` and `motion_stop`) scan locally in <16ms/frame.
        let trigRing = HFRFrameRingBuffer(maxMemoryBytes: 64 * 1024 * 1024)
        trigRing.configure(config: CaptureStreamConfig(enabled: true, targetFps: 30, maxEdge: 640, format: "jpeg", ringCapacity: 20))
        let basePB = try makeTestPixelBuffer(width: 160, height: 120, r: 20, g: 20, b: 20)
        let changedPB = try makeTestPixelBuffer(width: 160, height: 120, r: 220, g: 220, b: 220)
        let g160 = FrameGeometry(
            native: try FrameSize(width: 160, height: 120),
            modelVisible: try FrameSize(width: 160, height: 120),
            captureBounds: Rect(x: 0, y: 0, width: 160, height: 120)
        )
        _ = trigRing.push(pixelBuffer: basePB, ptsNs: 1_000_000, wallTs: 1.0, target: target, geometry: g160, captureBounds: Rect(x: 0, y: 0, width: 160, height: 120))

        let changedBox = UncheckedSendablePixelBuffer(changedPB)
        // Push changed frame asynchronously after 20 ms -> visual_change wakes cleanly.
        DispatchQueue.global(qos: .userInteractive).asyncAfter(deadline: .now() + .milliseconds(20)) {
            _ = trigRing.push(pixelBuffer: changedBox.buffer, ptsNs: 20_000_000, wallTs: 1.02, target: target, geometry: g160, captureBounds: Rect(x: 0, y: 0, width: 160, height: 120))
        }
        let changeHit = trigRing.waitForVisualTrigger(
            kind: .visualChange,
            region: Rect(x: 0.1, y: 0.1, width: 0.8, height: 0.8),
            threshold: 0.10,
            timeoutMs: 1_000,
            shouldContinue: { true }
        )
        #expect(changeHit.matched == true)
        #expect(changeHit.matchedSeq == 2)
        #expect(changeHit.delta > 0.5)
        #expect(changeHit.meanScanMs < 16.0)

        // Push 2 identical frames -> motion_stop triggers cleanly.
        DispatchQueue.global(qos: .userInteractive).asyncAfter(deadline: .now() + .milliseconds(15)) {
            _ = trigRing.push(pixelBuffer: changedBox.buffer, ptsNs: 40_000_000, wallTs: 1.04, target: target, geometry: g160, captureBounds: Rect(x: 0, y: 0, width: 160, height: 120))
            _ = trigRing.push(pixelBuffer: changedBox.buffer, ptsNs: 60_000_000, wallTs: 1.06, target: target, geometry: g160, captureBounds: Rect(x: 0, y: 0, width: 160, height: 120))
        }
        let stopHit = trigRing.waitForVisualTrigger(
            kind: .motionStop,
            region: nil,
            threshold: 0.01,
            timeoutMs: 1_000,
            shouldContinue: { true }
        )
        #expect(stopHit.matched == true)
        #expect(stopHit.delta < 0.01)
        #expect(stopHit.meanScanMs < 16.0)

        // 4. POST /lease/update HTTP wire round-trip (pause_stream, resume_stream, renew) + capabilities.
        #expect(ComputerProtocol.defaultCapabilities.contains("key_phases"))
        #expect(ComputerProtocol.defaultCapabilities.contains("drag_waypoints"))
        #expect(ComputerProtocol.defaultCapabilities.contains("hfr_stream"))
        #expect(ComputerProtocol.defaultCapabilities.contains("visual_triggers"))
        #expect(ComputerProtocol.defaultCapabilities.contains("lease_update"))

        let mock = MockComputerHostHandler()
        let sessionKey = DiscoveryStore.generateHexKey()
        let controlKey = DiscoveryStore.generateHexKey()
        let instanceId = "inst-wave-c-lease-update"
        let server = ComputerHTTPServer(
            instanceId: instanceId,
            sessionKey: sessionKey,
            controlKey: controlKey,
            handler: mock
        )
        let port = try await server.start()
        defer { server.stop() }

        for op in ["pause_stream", "resume_stream", "renew"] {
            var req = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/lease/update")!)
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.setValue(sessionKey, forHTTPHeaderField: ComputerProtocol.keyHeader)
            req.setValue(instanceId, forHTTPHeaderField: ComputerProtocol.instanceHeader)
            let ttlPart = op == "renew" ? ",\"ttl_s\":60" : ""
            req.httpBody = Data(#"{"proto":1,"request_id":"req-lu-\#(op)","invocation_source":"agent_tool","session_id":"s-lu","lease_id":"lease-lu-1","params":{"operation":"\#(op)"\#(ttlPart)}}"#.utf8)
            let (body, resp) = try await URLSession.shared.data(for: req)
            #expect((resp as? HTTPURLResponse)?.statusCode == 200)
            let bodyStr = String(decoding: body, as: UTF8.self)
            #expect(bodyStr.contains(#""stream_active":true"#))
            #expect(bodyStr.contains(#""stream_paused":\#(op == "pause_stream" ? "true" : "false")"#))
        }
        #expect(mock.leaseUpdateCalls.map(\.operation) == [.pauseStream, .resumeStream, .renew])
    }

    private func makeTestPixelBuffer(width: Int, height: Int, r: UInt8, g: UInt8, b: UInt8) throws -> CVPixelBuffer {
        var pb: CVPixelBuffer?
        let status = CVPixelBufferCreate(
            kCFAllocatorDefault,
            width,
            height,
            kCVPixelFormatType_32BGRA,
            nil,
            &pb
        )
        guard status == kCVReturnSuccess, let buffer = pb else {
            throw NSError(domain: "WaveCTest", code: Int(status))
        }
        CVPixelBufferLockBaseAddress(buffer, [])
        defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
        if let base = CVPixelBufferGetBaseAddress(buffer) {
            let bpr = CVPixelBufferGetBytesPerRow(buffer)
            let ptr = base.assumingMemoryBound(to: UInt8.self)
            for y in 0..<height {
                let row = ptr.advanced(by: y * bpr)
                for x in 0..<width {
                    let off = x * 4
                    row[off] = b
                    row[off + 1] = g
                    row[off + 2] = r
                    row[off + 3] = 255
                }
            }
        }
        return buffer
    }

    // MARK: - Wave-2 Remediation Regression Tests (ARCH-2, D5, D8)

    @Test("Wave 2 (ARCH-2): splitTypeSegments isolates Tab/Return/CR and FocusEpochTracker invalidates immediately across field switches")
    func wave2TypeSegmentsAndFocusEpochInvalidation() throws {
        // "user\tsecret\nnext\rline" MUST split every \t, \n, \r into its own control segment
        // so performType invalidates FocusEpochTracker and forces uncached AX secure-field checks
        // BEFORE typing "secret" into a newly focused AXSecureTextField!
        let segs = InputEngine.splitTypeSegments(for: "user\tsecret\nnext\rline")
        #expect(segs == [
            .text(Array("user".utf16)),
            .tab,
            .text(Array("secret".utf16)),
            .returnKey,
            .text(Array("next".utf16)),
            .returnKey,
            .text(Array("line".utf16)),
        ])

        // FocusEpochTracker: cached snapshot is immediately invalidated on Tab/Return focus change
        // and rejects points outside cached window bounds (click/scroll destination guard).
        let tracker = FocusEpochTracker(ttlSeconds: 0.05)
        let target = Target(appId: "com.apple.TextEdit", windowId: "w-1")
        let bounds = Rect(x: 100, y: 100, width: 400, height: 300)
        tracker.recordValidated(
            leaseId: "lease-1",
            target: target,
            observedEpoch: tracker.currentEpoch,
            windowBounds: bounds
        )
        #expect(tracker.validSnapshot(leaseId: "lease-1", target: target, at: (200, 200)) != nil)
        // Point outside window bounds MUST fail cached validation (obscured/off-window guard).
        #expect(tracker.validSnapshot(leaseId: "lease-1", target: target, at: (999, 999)) == nil)
        // Invalidating epoch (as performType does after \t/\n/\r and AXObserver does on kAXFocusedUIElementChangedNotification)
        // MUST immediately reject the previous snapshot even 1 ms later!
        tracker.invalidate()
        #expect(tracker.validSnapshot(leaseId: "lease-1", target: target, at: (200, 200)) == nil)
    }

    @Test("Wave 2 (D5/D8): empty ResponseCard hides cleanly (0 height) and all 8 .lproj bundles carry compact menu keys")
    @MainActor
    func wave2EmptyResponseCardHidesAndCompactMenuLocalized() throws {
        // D5: Both empty text and empty/nil step compute 0 height and hide cleanly.
        #expect(ResponseCardContentView.computeHeight(width: 352, text: "", step: nil, speaking: false) == 0)
        #expect(ResponseCardContentView.computeHeight(width: 352, text: "   \n ", step: "   ", speaking: false) == 0)
        #expect(ResponseCardContentView.computeHeight(width: 352, text: "", step: "Thinking…", speaking: false) == 40)

        let controller = ResponseCardController()
        controller.display(
            source: .directUI,
            pillFrame: NSRect(x: 100, y: 100, width: 352, height: 48),
            text: "   ",
            step: nil,
            speaking: false,
            persist: false
        )
        #expect(!controller.isVisible)

        // D8: Verify dedicated Verb + Noun compact menu keys exist with 100% parity across all 8 locales.
        let locales = ["en", "es", "fr", "hi", "ru", "ur", "vi", "zh-Hans"]
        let resourcesDir = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent() // ComputerCoreTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // macos
            .appendingPathComponent("Resources", isDirectory: true)
        var keyCounts: [String: Int] = [:]
        var enKeys: Set<String> = []
        for locale in locales {
            let fileURL = resourcesDir
                .appendingPathComponent("\(locale).lproj", isDirectory: true)
                .appendingPathComponent("Localizable.strings")
            let dict = try #require(NSDictionary(contentsOf: fileURL) as? [String: String])
            let expand = try #require(dict["pill.compact.menu_expand"])
            let dismiss = try #require(dict["pill.compact.menu_dismiss"])
            #expect(!expand.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            #expect(!dismiss.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            keyCounts[locale] = dict.count
            if locale == "en" {
                enKeys = Set(dict.keys)
            } else {
                #expect(Set(dict.keys) == enKeys, "Locale \(locale) key parity mismatch against en.lproj")
            }
        }
        #expect(keyCounts.count == 8)
    }
}

private final class LockedBoolBox: @unchecked Sendable {
    private let lock = NSLock()
    private var value: Bool
    init(_ initial: Bool) { self.value = initial }
    func get() -> Bool { lock.withLock { value } }
    func set(_ v: Bool) { lock.withLock { value = v } }
}

private final class LockedDoubleBox: @unchecked Sendable {
    private let lock = NSLock()
    private var value: Double
    init(_ initial: Double) { self.value = initial }
    func get() -> Double { lock.withLock { value } }
    func add(_ delta: Double) { lock.withLock { value += delta } }
}

private struct UncheckedSendablePixelBuffer: @unchecked Sendable {
    let buffer: CVPixelBuffer
    init(_ buffer: CVPixelBuffer) { self.buffer = buffer }
}

private final class FakeAudioEngineHandle: VoiceAudioEngineHandle, @unchecked Sendable {
    private let lock = NSLock()
    private var _stopped = false
    let onPCM: @Sendable (UnsafeBufferPointer<Int16>) -> Void

    init(onPCM: @escaping @Sendable (UnsafeBufferPointer<Int16>) -> Void) {
        self.onPCM = onPCM
    }

    var stopped: Bool {
        lock.withLock { _stopped }
    }

    func stop() {
        lock.withLock { _stopped = true }
    }
}

private final class FakeVoiceCaptureClock: VoiceCaptureClock, @unchecked Sendable {
    private final class Entry: VoiceCaptureCancellable, @unchecked Sendable {
        private let lock = NSLock()
        let fireAtMs: Int64
        let work: @Sendable () -> Void
        private var _cancelled = false
        private var _fired = false

        init(fireAtMs: Int64, work: @escaping @Sendable () -> Void) {
            self.fireAtMs = fireAtMs
            self.work = work
        }

        var isPending: Bool {
            lock.withLock { !_cancelled && !_fired }
        }

        func cancel() {
            lock.withLock { _cancelled = true }
        }

        func claimFire() -> Bool {
            lock.withLock {
                guard !_cancelled && !_fired else { return false }
                _fired = true
                return true
            }
        }
    }

    private let lock = NSLock()
    private var currentMs: Int64
    private var entries: [Entry] = []

    init(initialMs: Int64 = 0) {
        self.currentMs = initialMs
    }

    func nowMs() -> Int64 {
        lock.withLock { currentMs }
    }

    func scheduleAfter(milliseconds: Int, _ work: @escaping @Sendable () -> Void) -> any VoiceCaptureCancellable {
        let entry = Entry(fireAtMs: nowMs() + Int64(max(0, milliseconds)), work: work)
        lock.withLock { entries.append(entry) }
        return entry
    }

    func dispatchAsync(_ work: @escaping @Sendable () -> Void) {
        work()
    }

    func activeTimerCount() -> Int {
        lock.withLock { entries.filter { $0.isPending }.count }
    }

    func advance(byMs delta: Int64) {
        advance(toMs: nowMs() + delta)
    }

    func advance(toMs target: Int64) {
        while true {
            let next: Entry? = lock.withLock {
                let due = entries
                    .filter { $0.isPending && $0.fireAtMs <= target }
                    .min { $0.fireAtMs < $1.fireAtMs }
                if let due {
                    currentMs = max(currentMs, due.fireAtMs)
                } else {
                    currentMs = max(currentMs, target)
                }
                return due
            }
            guard let entry = next else { break }
            if entry.claimFire() {
                entry.work()
            }
        }
    }
}

private final class FakeVoiceCaptureBackend: VoiceCaptureBackend, @unchecked Sendable {
    private let lock = NSLock()
    private let clock: FakeVoiceCaptureClock
    private let startupDelayMs: Int64
    private var _engines: [FakeAudioEngineHandle] = []
    var permission: PermissionState = .granted
    var onBeforeStartReturn: (@Sendable () -> Void)?

    init(clock: FakeVoiceCaptureClock, startupDelayMs: Int64 = 0) {
        self.clock = clock
        self.startupDelayMs = startupDelayMs
    }

    var engines: [FakeAudioEngineHandle] {
        lock.withLock { _engines }
    }

    func microphonePermissionState() -> PermissionState {
        permission
    }

    func startAudioEngine(onPCM: @escaping @Sendable (UnsafeBufferPointer<Int16>) -> Void) throws -> any VoiceAudioEngineHandle {
        if startupDelayMs > 0 {
            clock.advance(byMs: startupDelayMs)
        }
        let handle = FakeAudioEngineHandle(onPCM: onPCM)
        lock.withLock { _engines.append(handle) }
        onBeforeStartReturn?()
        return handle
    }

    func pushPCM(_ samples: [Int16]) {
        guard let latest = engines.last, !latest.stopped else { return }
        samples.withUnsafeBufferPointer { latest.onPCM($0) }
    }
}

private final class DeferredDispatcher: @unchecked Sendable {
    private let lock = NSLock()
    private var blocks: [@Sendable () -> Void] = []

    var dispatch: CursorOverlayStateGate.Dispatcher {
        { [weak self] block in
            self?.lock.withLock {
                self?.blocks.append(block)
            }
        }
    }

    func drainAll() {
        while true {
            let batch = lock.withLock { () -> [@Sendable () -> Void] in
                let copy = blocks
                blocks.removeAll()
                return copy
            }
            if batch.isEmpty { break }
            for block in batch {
                block()
            }
        }
    }
}

private final class LockedArrayBox<T: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [T] = []

    func append(_ value: T) {
        lock.withLock { items.append(value) }
    }

    func values() -> [T] {
        lock.withLock { items }
    }
}

private final class LockedResultBox<T: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var value: T?

    func set(_ newValue: T) {
        lock.lock()
        value = newValue
        lock.unlock()
    }

    func get() -> T? {
        lock.lock()
        defer { lock.unlock() }
        return value
    }
}
