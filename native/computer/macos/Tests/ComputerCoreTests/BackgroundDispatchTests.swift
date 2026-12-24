import ApplicationServices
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

    @Test("Background preflight refuses recycled button and field paths before a forbidden sentinel")
    func recycledPaths() throws {
        let manager = LeaseManager()
        let lease = try manager.acquire(sessionId: "s", turnId: nil, workerId: nil, mode: .background,
                                        target: target, ttlSeconds: nil)
        defer { _ = try? manager.release(leaseId: lease.leaseId, sessionId: "s") }
        let observations = AXDiffEngine()
        func observe(_ id: String, _ button: String, _ field: String) {
            let nodes = [button, field].enumerated().map { index, name in
                let role = index == 0 ? "AXButton" : "AXTextField"
                return RawAXNode(identityKey: "0.\(index)#\(role)#", parentIdentityKey: nil, index: index,
                                 role: role, name: name, value: nil, enabled: true, focused: false, bounds: nil,
                                 actions: index == 0 ? ["AXPress"] : [])
            }
            _ = observations.buildTree(target: target, observationId: id, rawNodes: nodes,
                                       requestedDiff: false, baseObservationId: nil)
        }
        let actions: [ComputerAction] = [
            .axAction(observationId: "first", ref: "e1", axOp: .press, value: nil),
            .axAction(observationId: "first", ref: "e2", axOp: .setValue, value: "fixture"),
        ]
        let sentinel = ComputerAction.pasteText(observationId: "first", text: "fixture", keys: ["meta", "v"],
                                              clipboardPolicy: "overwrite")
        observe("first", "Next", "Subject")
        observe("same", "Next", "Subject")
        try lease.validateActions(actions, observations: observations)
        observe("recycled", "Delete", "Address")
        for action in actions {
            do {
                try lease.validateActions([action, sentinel], observations: observations)
                Issue.record("A replacement control passed background validation")
            } catch let error as ComputerAPIError {
                #expect(error.code == "stale_ref")
                #expect(error.details["failed_index"] == .integer(0))
                #expect(error.details["completed"] == .integer(0))
            }
        }
    }

    // AXUIElementCreateApplication makes only a local reference. These PIDs
    // cannot resolve to a process; the tests never read or act on an OS app.
    private func binding(_ pid: Int32, purpose: String = "next") -> AXControl {
        AXControl(element: AXUIElementCreateApplication(pid), role: "AXButton", subrole: nil,
                  title: "Next", description: nil, identifier: purpose, placeholder: nil)
    }

    @Test("Same-window handle replacement and same-handle repurposing retire the old ref permanently")
    func boundIdentity() throws {
        let observations = AXDiffEngine()
        let original = binding(.max)
        func unnamedButton(_ label: String) -> AXControl {
            AXControl(element: original.element, role: "AXButton", subrole: nil, title: nil, description: nil,
                      identifier: nil, placeholder: nil, buttonLabel: label)
        }
        #expect(unnamedButton("Next") != unnamedButton("Delete"))
        let path = "0.0#AXButton#"
        let node = RawAXNode(identityKey: path, parentIdentityKey: nil, index: 0, role: "AXButton",
                             name: "Next", value: nil, enabled: true, focused: false, bounds: nil, actions: ["AXPress"])
        func publish(_ id: String, _ control: AXControl) -> String? {
            observations.buildTree(target: target, observationId: id, rawNodes: [node], requestedDiff: false,
                                   baseObservationId: nil, controls: [path: control]).tree.nodes.first?.ref
        }
        #expect(publish("a", original) == "e1")
        #expect(publish("b", binding(.max)) == "e1")
        #expect(observations.control(target: target, ref: "e1") == original)
        let replacement = binding(.max - 1)
        #expect(!observations.probe(target: target, match: "e1") { _ in ([node], [path: replacement]) }.found)
        #expect(publish("c", replacement) == "e2")
        #expect(observations.control(target: target, ref: "e1") == nil)
        #expect(publish("d", binding(.max - 1, purpose: "delete")) == "e3")
        #expect(observations.control(target: target, ref: "e2") == nil)
        #expect(publish("e", original) == "e4")
        observations.invalidate(target: target)
        #expect(observations.control(target: target, ref: "e4") == nil)
    }

    @Test("Private probes leave public history and deep refs intact, and compare like depths")
    func privateProbes() throws {
        let manager = LeaseManager()
        let lease = try manager.acquire(sessionId: "s", turnId: nil, workerId: nil, mode: .background,
                                        target: target, ttlSeconds: nil)
        defer { _ = try? manager.release(leaseId: lease.leaseId, sessionId: "s") }
        let observations = AXDiffEngine()
        let nodes = (0..<276).map { index in
            RawAXNode(identityKey: "button-\(index)", parentIdentityKey: nil, index: index, role: "AXButton",
                      name: "Item \(index)", value: nil, enabled: true, focused: false, bounds: nil, actions: ["AXPress"])
        }
        let control = binding(.max)
        let controls = ["button-1": control, "button-275": control]
        let actions: [ComputerAction] = [
            .waitUntil(observationId: "first", until: .elementPresent, match: "e2", timeoutMs: 6000),
            .axAction(observationId: "first", ref: "e276", axOp: .press, value: nil),
        ]
        _ = observations.buildTree(target: target, observationId: "first", rawNodes: nodes, requestedDiff: false,
                                   baseObservationId: nil, controls: controls)
        // Model a depth-12 tree with shallow siblings and a deeper final branch.
        func read(_ depth: Int) -> ([RawAXNode], [String: AXControl]) {
            (Array(nodes.prefix(264 + depth)), controls)
        }
        let baseline = try #require(observations.probe(target: target, read: read).signature)
        for _ in 0..<32 {
            #expect(observations.probe(target: target, match: "e2", read: read).found)
        }
        #expect(observations.probe(target: target, read: read).signature == baseline)
        #expect(observations.probe(target: target) { _ in (Array(nodes.prefix(1)), controls) }.signature != baseline)
        try lease.validateActions(actions, observations: observations)
        #expect(observations.control(target: target, ref: "e276") == control)
        _ = observations.buildTree(target: target, observationId: "removed", rawNodes: Array(nodes.dropLast()),
                                   requestedDiff: true, baseObservationId: "first", controls: controls)
        #expect(throws: ComputerAPIError.self) { try lease.validateActions(actions, observations: observations) }
    }

    @Test("Expiry or takeover after provider success preserves the effect and stops feedback and further work")
    func committedStep() async throws {
        final class Clock: @unchecked Sendable {
            private let lock = NSLock()
            private var time = 0.0
            func read() -> Double { lock.withLock { time } }
            func expire() { lock.withLock { time = 6 } }
        }
        for takeover in [false, true] {
            for duringFeedback in [false, true] {
                let clock = Clock()
                let manager = LeaseManager(clock: { clock.read() })
                let lease = try manager.acquire(sessionId: "s", turnId: nil, workerId: nil, mode: .background,
                                                target: target, ttlSeconds: 5)
                let context = request(lease)
                func stop() {
                    if takeover { manager.interruptByUser(reason: "operator", scope: .global) } else { clock.expire() }
                }
                let action = ComputerAction.axAction(observationId: "o", ref: "e1", axOp: .press, value: nil)
                var events: [String] = []
                var receipts: [ActionReceipt] = []
                do {
                    for _ in 0..<2 {
                        _ = try manager.validateRequest(context)
                        events.append("AXPress")
                        if !duringFeedback { stop() }
                        let result = try await manager.finishAction(
                            context: context, action: action, started: Date(), resolvedPoint: nil, targetRef: "e1",
                            settle: duringFeedback ? .change : .none,
                            feedback: { events.append("feedback"); stop(); return nil },
                            settleAction: { events.append("settle"); return true },
                            postObservation: { events.append("diff"); return nil }
                        )
                        receipts.append(result.receipt)
                    }
                    Issue.record("Second press was not stopped")
                } catch let error as LeaseError {
                    let expected: LeaseError = takeover ? .userInterrupted(reason: "operator")
                        : .leaseInvalidOrExpired(leaseId: lease.leaseId)
                    #expect(error == expected)
                }
                #expect(events == (duringFeedback ? ["AXPress", "feedback"] : ["AXPress"]))
                #expect(receipts.count == 1)
                let committed = try #require(receipts.first)
                #expect(committed.ok && !committed.settled && committed.postObservation == nil)
                #expect(committed.details["ref"] == .string("e1"))
            }
        }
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
            manager.interruptByUser(reason: "stop", scope: .global)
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
