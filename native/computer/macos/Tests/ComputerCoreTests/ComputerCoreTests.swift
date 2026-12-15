import Foundation
import Testing
@testable import ComputerCore

// MARK: - Mock Handler Recording Side Effects for HTTP Server Tests

private final class MockComputerHostHandler: ComputerHostHandler, @unchecked Sendable {
    private let lock = NSLock()
    var hudShowCalls = 0
    var hudHideCalls = 0
    var hudDisplayCalls = 0
    var voiceToggleCalls = 0
    var restartCalls = 0
    var permissionsGuideOpenCalls = 0
    var permissionsGuideReadCalls = 0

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
        AppsResult(apps: [], focusedWindowId: nil)
    }

    func handleObserve(context: AuthenticatedRequestContext, params: ObserveParams) async throws -> ObservationResult {
        ObservationResult(
            observationId: "obs_mock",
            target: params.target,
            mode: params.mode,
            capturedAt: 1797350000.0,
            captureTier: 0,
            tree: AXTree(kind: .full, baseObservationId: nil, nodes: [], removed: [], truncated: false),
            frame: nil
        )
    }

    func handleAct(context: AuthenticatedRequestContext, params: ActParams) async throws -> ActionReceipt {
        ActionReceipt(actionKind: params.action.kind, observationId: params.action.observationId, executedAt: 1797350000.0)
    }

    func handleBatch(context: AuthenticatedRequestContext, params: BatchParams) async throws -> BatchResult {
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
        lock.withLock { voiceToggleCalls += 1 }
        return VoiceToggleResult(enabled: params.enabled, sessionId: context.sessionId)
    }

    func handleRestart(context: AuthenticatedRequestContext, params: RestartParams) async throws -> RestartResult {
        lock.withLock { restartCalls += 1 }
        return RestartResult(accepted: true, oldInstanceId: "old-inst")
    }

    var totalDirectSideEffectCalls: Int {
        lock.lock()
        defer { lock.unlock() }
        return hudShowCalls + hudHideCalls + hudDisplayCalls + voiceToggleCalls + restartCalls + permissionsGuideOpenCalls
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

        // System Settings input is ALWAYS denied (agents must never toggle TCC consent switches).
        #expect(policy.evaluateInput(bundleId: "com.apple.systempreferences", windowTitle: "Privacy & Security") != .allow)

        // Default-denied password manager.
        #expect(policy.evaluateInput(bundleId: "com.1password.1password", windowTitle: "Vault") != .allow)

        // Secure Input active refuses keyboard injection.
        #expect(
            policy.evaluateInput(
                bundleId: "com.google.Chrome",
                windowTitle: "Login",
                focusedRole: "AXTextField",
                focusedSubrole: nil,
                secureInputActive: true
            ) != .allow
        )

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

        // Ordinary app is allowed under default config.
        #expect(policy.evaluateInput(bundleId: "com.apple.TextEdit", windowTitle: "Notes.txt") == .allow)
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

        // 9. /batch partial failure carries structured {receipts, completed, failed_index, remaining}.
        let batchPayload = """
        {"proto":1,"request_id":"req-batch","invocation_source":"agent_tool","session_id":"s1","turn_id":null,"worker_id":null,"lease_id":"l1","params":{"actions":[{"kind":"wait","observation_id":"o1","duration_ms":10},{"kind":"wait","observation_id":"o1","duration_ms":10}]}}
        """
        let (batchSt, batchData) = try await post(path: "batch", body: batchPayload)
        #expect(batchSt == 409)
        let batchErr = try JSONDecoder().decode(ErrorEnvelope.self, from: batchData)
        #expect(batchErr.error.code == "user_interrupted")
        #expect(batchErr.error.details["completed"] == .integer(1))
        #expect(batchErr.error.details["failed_index"] == .integer(1))
        #expect(batchErr.error.details["remaining"] == .integer(1))
    }
}
