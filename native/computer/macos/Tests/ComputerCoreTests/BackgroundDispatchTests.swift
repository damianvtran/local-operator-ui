import Foundation
import Testing
@testable import ComputerCore

@Suite("Window-bound computer dispatch")
struct BackgroundDispatchTests {
    private let target = Target(appId: "test.example.Editor", windowId: "42")

    private func request(_ lease: LeaseInfo, worker: String? = nil, scope: CursorScope = .app) -> AuthenticatedRequestContext {
        AuthenticatedRequestContext(requestId: "request", invocationSource: .agentTool, sessionId: lease.sessionId,
                                    turnId: nil, workerId: worker, leaseId: lease.leaseId,
                                    hasValidControlKey: false, cursorScope: scope)
    }

    @Test("Desktop metadata is exact, route-specific and presentation-only")
    func metadata() {
        func scope(_ value: String?, _ path: String, _ fields: [String: JSONValue] = [:]) -> CursorScope {
            CursorScopeHeader.decode(value, path: path, params: .object(fields))
        }
        for route in ["/act", "/batch", "/observe"] {
            #expect(scope("desktop", route) == .desktop)
            for invalid in [nil, "", "Desktop", "desktop, desktop", "app", "all"] {
                #expect(scope(invalid, route) == .app)
            }
        }
        for operation in ["focus", "launch"] {
            #expect(scope("desktop", "/apps", ["operation": .string(operation)]) == .desktop)
        }
        #expect(scope("desktop", "/apps", ["operation": .string("list")]) == .app)
        #expect(scope("desktop", "/lease", ["operation": .string("acquire"), "mode": .string("input")]) == .desktop)
        #expect(scope("desktop", "/lease", ["operation": .string("acquire"), "mode": .string("background")]) == .app)
        #expect(scope("desktop", "/lease", ["operation": .string("renew"), "mode": .string("input")]) == .app)
        #expect(scope("desktop", "/status") == .app)
        for authenticated in [false, true] {
            let direct = AuthenticatedRequestContext(requestId: "r", invocationSource: .directUI,
                                                     sessionId: "s", turnId: nil, workerId: nil, leaseId: nil,
                                                     hasValidControlKey: authenticated)
            #expect(direct.cursorScope == .app)
            #expect(direct.presentationScope == (authenticated ? .desktop : .app))
        }
    }

    @Test("Strict mode and lease echo exclude local presentation state")
    func wire() throws {
        #expect(ComputerProtocol.defaultCapabilities.contains("background_ax"))
        let manager = LeaseManager()
        for mode in [LeaseMode.input, .background, .stream] {
            let decoded = try JSONDecoder().decode(LeaseParams.self, from: Data("""
                {"operation":"acquire","mode":"\(mode.rawValue)","target":{"app_id":"test.example.Editor","window_id":"42"}}
                """.utf8))
            #expect(decoded.mode == mode && decoded.target == target)
            let lease = try manager.acquire(sessionId: "s", turnId: "t", workerId: "worker", mode: mode,
                                            target: target, ttlSeconds: nil, cursorScope: .desktop, backgroundPID: 23)
            defer { _ = try? manager.release(leaseId: lease.leaseId, sessionId: "s") }
            let renewed = try manager.renew(leaseId: lease.leaseId, sessionId: "s", ttlSeconds: 30)
            for current in [lease, renewed] {
                let response = LeaseResult(leaseId: current.leaseId, lease: current)
                let data = try JSONEncoder().encode(response)
                let wire = try JSONDecoder().decode(LeaseResult.self, from: data)
                let echo = try #require(wire.lease)
                #expect(wire.leaseId == lease.leaseId && echo.leaseId == lease.leaseId)
                #expect(echo.mode == mode && echo.target == target)
                #expect(echo.workerId == "worker" && echo.sessionId == "s")
                #expect(current.cursorScope == (mode == .input ? .desktop : .app))
                #expect(echo.backgroundPID == nil)
                if mode == .background {
                    try current.validateBackgroundOwner(pid: 23, window: "42")
                    #expect(throws: ComputerAPIError.self) { try current.validateBackgroundOwner(pid: 24, window: "42") }
                    #expect(throws: ComputerAPIError.self) { try current.validateBackgroundOwner(pid: 23, window: "43") }
                    #expect(throws: ComputerAPIError.self) { try current.validateBackgroundOwner(pid: nil, window: nil) }
                }
                #expect(!String(decoding: data, as: UTF8.self).contains("cursor"))
            }
        }
        for mode in ["Background", "background_ax", "", "foreground"] {
            #expect(throws: DecodingError.self) {
                try JSONDecoder().decode(LeaseParams.self, from: Data("{\"operation\":\"acquire\",\"mode\":\"\(mode)\"}".utf8))
            }
        }
    }

    @Test("One worker, app and window; renewal and action headers cannot switch the grant")
    func binding() throws {
        let manager = LeaseManager()
        for window in [nil, "", "  "] {
            #expect(throws: LeaseError.missingTarget) {
                try manager.acquire(sessionId: "s", turnId: nil, workerId: nil, mode: .background,
                                    target: Target(appId: target.appId, windowId: window), ttlSeconds: nil)
            }
        }
        for mode in [LeaseMode.background, .input] {
            let lease = try manager.acquire(sessionId: "s", turnId: nil, workerId: "owner", mode: mode,
                                            target: target, ttlSeconds: nil)
            defer { _ = try? manager.release(leaseId: lease.leaseId, sessionId: "s") }
            let owner = request(lease, worker: "owner", scope: .desktop)
            let active = try manager.validateRequest(owner)
            #expect(active.cursorScope == .app)
            #expect(try active.dispatchTarget(nil) == target)
            #expect(try active.dispatchTarget(target) == target)
            for worker in [nil, "other"] {
                #expect(throws: ComputerAPIError.self) { try manager.validateRequest(request(lease, worker: worker)) }
            }
            for wrong in [Target(appId: target.appId, windowId: "43"), Target(appId: "test.other", windowId: "42")] {
                #expect(throws: ComputerAPIError.self) { try active.dispatchTarget(wrong) }
                #expect(throws: ComputerAPIError.self) { try manager.validateRequest(owner, params: .init(operation: .renew, target: wrong)) }
            }
            if mode == .background {
                #expect(throws: ComputerAPIError.self) { try active.dispatchTarget(Target(appId: target.appId)) }
                #expect(throws: ComputerAPIError.self) { try manager.validateRequest(owner, params: .init(operation: .renew, mode: .input)) }
            } else {
                #expect(try active.dispatchTarget(Target(appId: target.appId)) == target)
            }
        }
    }

    @Test("An unsafe final step fails the entire background batch before its first action")
    func preflight() throws {
        let manager = LeaseManager()
        let lease = try manager.acquire(sessionId: "s", turnId: nil, workerId: nil, mode: .background,
                                        target: target, ttlSeconds: nil, cursorScope: .desktop)
        defer { _ = try? manager.release(leaseId: lease.leaseId, sessionId: "s") }
        let safe: [ComputerAction] = [
            .axAction(observationId: "o", ref: "e1", axOp: .press, value: nil),
            .axAction(observationId: "o", ref: "e2", axOp: .setValue, value: "fixture"),
            .wait(observationId: "o", durationMs: 1),
            .waitUntil(observationId: "o", until: .axChange, match: nil, timeoutMs: 1),
        ]
        let observations = AXDiffEngine()
        func node(_ index: Int, enabled: Bool = true, redacted: Bool = false) -> RawAXNode {
            RawAXNode(identityKey: "node-\(index)", parentIdentityKey: nil, index: index, role: "AXButton",
                      name: nil, value: nil, enabled: enabled, focused: false, bounds: nil,
                      actions: index == 0 ? ["AXPress"] : [], redacted: redacted)
        }
        let nodes = [node(0), node(1), node(2, enabled: false), node(3, redacted: true)]
        _ = observations.buildTree(target: target, observationId: "o", rawNodes: nodes,
                                   requestedDiff: false, baseObservationId: nil)
        _ = observations.buildTree(target: Target(appId: target.appId, windowId: "43"), observationId: "other",
                                   rawNodes: nodes, requestedDiff: false, baseObservationId: nil)
        try lease.validateActions(safe, observations: observations)
        let unsafe: [ComputerAction] = [
            .axAction(observationId: "other", ref: "e1", axOp: .press, value: nil),
            .axAction(observationId: "o", ref: "e2", axOp: .press, value: nil),
            .axAction(observationId: "o", ref: "e3", axOp: .setValue, value: "disabled"),
            .axAction(observationId: "o", ref: "e4", axOp: .setValue, value: "secure"),
            .axAction(observationId: "o", ref: "e5", axOp: .press, value: nil),
            .wait(observationId: "unknown", durationMs: 1),
            .key(observationId: "o", keys: ["a"]), .type(observationId: "o", text: "fixture"),
            .pasteText(observationId: "o", text: "fixture", keys: ["meta", "v"], clipboardPolicy: "overwrite"),
            .click(observationId: "o", frameId: "f", x: 1, y: 1, button: .left, modifiers: []),
            .doubleClick(observationId: "o", frameId: "f", x: 1, y: 1, button: .left, modifiers: []),
            .scroll(observationId: "o", frameId: "f", x: 1, y: 1, deltaX: 0, deltaY: 1, modifiers: []),
            .drag(observationId: "o", frameId: "f", startX: 1, startY: 1, endX: 2, endY: 2, button: .left, durationMs: 1, modifiers: []),
        ] + [AXOperation.focus, .raise, .showMenu, .setValue].map {
            .axAction(observationId: "o", ref: "e1", axOp: $0, value: nil)
        }
        for action in unsafe {
            do {
                try lease.validateActions(safe + [action], observations: observations)
                Issue.record("Unsafe batch accepted")
            } catch let error as ComputerAPIError {
                #expect(error.details["completed"] == .integer(0))
                #expect(error.details["failed_index"] == .integer(safe.count))
                #expect(error.details["remaining"] == .integer(safe.count + 1))
            }
        }
        _ = observations.buildTree(target: target, observationId: "new", rawNodes: [node(1)],
                                   requestedDiff: true, baseObservationId: "o")
        #expect(throws: ComputerAPIError.self) { try lease.validateActions(safe, observations: observations) }
        observations.invalidate(target: target)
        #expect(throws: ComputerAPIError.self) { try lease.validateActions([safe[2]], observations: observations) }
        #expect(throws: LeaseError.self) { try manager.validate(leaseId: lease.leaseId, sessionId: "s", requiredMode: .input) }
    }

    @Test("Physical yield cancels pending work; cleanup pairs only real synthetic downs once")
    func interruptionAndTeardown() throws {
        let manager = LeaseManager()
        manager.setRevocationHandler { [weak manager] lease, _ in manager?.releaseHeldInputs(leaseId: lease.leaseId) }
        var events: [String] = []
        for mode in [LeaseMode.background, .stream, .input] {
            let lease = try manager.acquire(sessionId: "s", turnId: nil, workerId: nil, mode: mode,
                                            target: target, ttlSeconds: nil)
            if mode != .input {
                #expect(throws: LeaseError.self) {
                    try manager.postGlobalInput(lease: lease, post: { events.append("down") }, release: { events.append("up") })
                }
            }
            manager.interruptByUser(reason: "stop")
            #expect(throws: LeaseError.userInterrupted(reason: "stop")) { try manager.validateRequest(request(lease)) }
            #expect(throws: LeaseError.userInterrupted(reason: "stop")) { try manager.renew(leaseId: lease.leaseId, sessionId: "s", ttlSeconds: nil) }
            #expect(events.isEmpty)
        }
        let foreground = try manager.acquire(sessionId: "s", turnId: nil, workerId: nil, mode: .input, target: target, ttlSeconds: nil)
        let modifier = try manager.postGlobalInput(lease: foreground, post: { events.append("shift") }, release: { events.append("shift-up") })
        let button = try manager.postGlobalInput(lease: foreground, post: { events.append("mouse") }, release: { events.append("mouse-up") })
        manager.interruptByUser(reason: "stop")
        manager.finishInput(button)
        manager.finishInput(modifier)
        #expect(events == ["shift", "mouse", "mouse-up", "shift-up"])
    }
}
