import AppKit
import Foundation
import Testing
import os
@testable import ComputerCore
@testable import LocalOperatorComputer

@Suite("Scoped computer operations")
struct ScopedComputerTests {
    @Test("Distinct clients can hold independent background windows without gaining desktop scope")
    func backgroundWindows() throws {
        let leases = LeaseManager()
        defer { leases.interruptByUser(scope: .global) }
        let first = try leases.acquire(
            sessionId: "a", turnId: nil, workerId: nil, mode: .background,
            target: Target(appId: "org.example.A", windowId: "11"), ttlSeconds: nil,
            cursorScope: .desktop, backgroundPID: 101
        )
        let second = try leases.acquire(
            sessionId: "b", turnId: nil, workerId: nil, mode: .background,
            target: Target(appId: "org.example.B", windowId: "22"), ttlSeconds: nil,
            backgroundPID: 202
        )
        #expect(first.cursorScope == .app)
        #expect(second.cursorScope == .app)
        #expect(try leases.release(leaseId: first.leaseId, sessionId: "a") == first)
        #expect(try leases.validate(leaseId: second.leaseId, sessionId: "b") == second)
    }

    @Test("Two nil windowIds on distinct background leases never falsely collide")
    func nilWindowIdsDoNotCollide() {
        let a = LeaseInfo(
            leaseId: "l1", mode: .background, sessionId: "s1", turnId: nil, workerId: "w1",
            target: Target(appId: "org.example.A", windowId: nil),
            acquiredAt: 0, expiresAt: 30, backgroundPID: 101
        )
        let b = LeaseInfo(
            leaseId: "l2", mode: .background, sessionId: "s2", turnId: nil, workerId: "w2",
            target: Target(appId: "org.example.B", windowId: nil),
            acquiredAt: 0, expiresAt: 30, backgroundPID: 202
        )
        #expect(!a.conflicts(with: b))
        #expect(!b.conflicts(with: a))
    }

    private func acquire(
        _ leases: LeaseManager,
        _ session: String,
        _ app: String,
        _ id: Int32,
        mode: LeaseMode = .background,
        worker: String? = nil
    ) throws -> LeaseInfo {
        try leases.acquire(
            sessionId: session, turnId: "turn", workerId: worker, mode: mode,
            target: Target(appId: app, windowId: String(id)), ttlSeconds: 10,
            cursorScope: .desktop, backgroundPID: id
        )
    }

    private func context(_ lease: LeaseInfo, worker: String? = nil) -> AuthenticatedRequestContext {
        AuthenticatedRequestContext(
            requestId: "synthetic", invocationSource: .agentTool, sessionId: lease.sessionId,
            turnId: lease.turnId, workerId: worker, leaseId: lease.leaseId, hasValidControlKey: false
        )
    }

    @Test("App, window, PID, client and global conflicts are symmetric; status never leaks another holder")
    func conflictsAndStatus() throws {
        let leases = LeaseManager()
        defer { leases.interruptByUser(scope: .global) }
        let a = try acquire(leases, "one", "test.one", 11, worker: "a")
        let b = try acquire(leases, "one", "test.two", 22, worker: "b")
        // Same app (case-insensitive)
        #expect(throws: LeaseError.self) { try acquire(leases, "three", "TEST.ONE", 33) }
        // Same window ID / background PID
        #expect(throws: LeaseError.self) { try acquire(leases, "three", "test.three", 22) }
        // Same backgroundPID even with different windowId & appId
        #expect(throws: LeaseError.self) {
            try leases.acquire(
                sessionId: "four", turnId: nil, workerId: nil, mode: .background,
                target: Target(appId: "test.alias", windowId: "99"), ttlSeconds: 10,
                backgroundPID: 11
            )
        }
        // The same session/worker may hold background leases on distinct targets, while
        // the same application still conflicts.
        let extra = try acquire(leases, "one", "test.three", 33, worker: "a")
        #expect(extra.target.appId == "test.three")
        #expect(throws: LeaseError.self) { try acquire(leases, "one", "TEST.TWO", 44, worker: "a") }
        _ = try leases.release(leaseId: extra.leaseId, sessionId: "one")
        #expect(throws: ComputerAPIError.self) { try leases.validateRequest(context(b, worker: "a")) }
        #expect(try leases.validateRequest(context(a, worker: "a")) == a)
        #expect(leases.statusLease(for: context(b, worker: "b")) == b)
        let busy = try #require(leases.statusLease(for: context(a)))
        #expect(busy.workerId == nil && busy.turnId == nil && busy.sessionId != a.sessionId)
        #expect(busy.leaseId == "busy" && busy.sessionId == "busy" && busy.target.appId == "busy")
        #expect(busy.leaseId != a.leaseId && busy.leaseId != b.leaseId && busy.target.windowId == nil)
        let wire = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(busy)) as? [String: Any])
        #expect(Set(wire.keys) == ["lease_id", "mode", "session_id", "turn_id", "worker_id", "target", "acquired_at", "expires_at", "interrupted"])
        // Foreground modes conflict with active background leases
        for mode in [LeaseMode.stream, .input] {
            #expect(throws: LeaseError.self) { try acquire(leases, "three", "test.three", 33, mode: mode) }
        }
        leases.interruptByUser(reason: "physical", scope: .global)
        for lease in [a, b] {
            #expect(throws: LeaseError.userInterrupted(reason: "physical")) {
                try leases.validate(leaseId: lease.leaseId, sessionId: lease.sessionId)
            }
        }
        // Background lease conflicts with active foreground modes
        for mode in [LeaseMode.stream, .input] {
            _ = try acquire(leases, "three", "test.three", 33, mode: mode)
            #expect(throws: LeaseError.self) { try acquire(leases, "one", "test.one", 11) }
            leases.interruptByUser()  // bare stop still yields foreground ownership
        }
    }

    @Test("HTTPServer anonymizes desktop_busy and lease_owner_mismatch responses")
    func anonymizedHTTPLeaseErrors() async throws {
        let holder = LeaseInfo(
            leaseId: "secret-lease-xyz", mode: .input, sessionId: "secret-session-123",
            turnId: "t1", workerId: "w1", target: Target(appId: "com.apple.Safari"),
            acquiredAt: 100, expiresAt: 130
        )
        let urlSession = URLSession(configuration: .ephemeral)
        defer { urlSession.invalidateAndCancel() }

        func sendLease(errorToThrow: LeaseError) async throws -> (Int, [String: Any]) {
            let server = ComputerHTTPServer(
                instanceId: "inst-anon",
                sessionKey: "k-anon",
                controlKey: "c-anon",
                handler: MockAnonymizeHandler(errorToThrow: errorToThrow)
            )
            let port = try await server.start()
            defer { server.stop() }
            var req = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/lease")!)
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.setValue("k-anon", forHTTPHeaderField: ComputerProtocol.keyHeader)
            req.setValue("inst-anon", forHTTPHeaderField: ComputerProtocol.instanceHeader)
            req.httpBody = Data("""
            {"proto":1,"request_id":"req-anon-1","invocation_source":"agent_tool","session_id":"caller-456","turn_id":null,"worker_id":null,"lease_id":null,"params":{"operation":"acquire","mode":"input","target":{"app_id":"com.apple.Notes"}}}
            """.utf8)
            let (data, resp) = try await urlSession.data(for: req)
            let json = (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
            return ((resp as! HTTPURLResponse).statusCode, json)
        }

        let (busyStatus, busyBody) = try await sendLease(errorToThrow: .desktopBusy(holder: holder, expiresInSeconds: 12.5))
        #expect(busyStatus == 409)
        let busyErr = try #require(busyBody["error"] as? [String: Any])
        #expect(busyErr["code"] as? String == "desktop_busy")
        #expect((busyErr["message"] as? String)?.contains("secret-session-123") == false)
        let busyDetails = try #require(busyErr["details"] as? [String: Any])
        #expect(busyDetails["holder_session_id"] == nil)
        #expect(busyDetails["holder_lease_id"] == nil)
        #expect(busyDetails["expires_in_s"] as? Double == 12.5)

        let (ownerStatus, ownerBody) = try await sendLease(
            errorToThrow: .leaseOwnerMismatch(expectedSession: "secret-session-123", actualSession: "caller-456")
        )
        #expect(ownerStatus == 409)
        let ownerErr = try #require(ownerBody["error"] as? [String: Any])
        #expect(ownerErr["code"] as? String == "lease_owner_mismatch")
        #expect((ownerErr["message"] as? String)?.contains("secret-session-123") == false)
        #expect((ownerErr["message"] as? String)?.contains("caller-456") == false)
    }

    @Test("Renewal, expiry, HUD stop and physical stop preserve the other client until the last release")
    func monitorLifetime() throws {
        let clock = OSAllocatedUnfairLock(initialState: 0.0)
        let manager = LeaseManager { clock.withLock { $0 } }
        let clients = LeaseClients(headless: true)
        let changes = OSAllocatedUnfairLock(initialState: [Bool]())
        manager.setRevocationHandler { lease, reason in
            clients.revoke(lease, reason: reason) { changes.withLock { $0.append(false) } }
        }
        defer { manager.interruptByUser(scope: .global) }
        func create(_ id: Int32, _ origin: InvocationSource) throws -> LeaseInfo {
            let lease = try acquire(manager, "s\(id)", "test.app\(id)", id)
            try clients.register(lease, origin: origin, manager: manager) { changes.withLock { $0.append(true) } }
            return lease
        }
        let first = try create(11, .agentTool)
        let second = try create(22, .directUI)
        let peer = try #require(clients.client(for: second.leaseId))
        let ticket = CursorReadTicket(
            context: context(second), epoch: peer.invalidateReads(),
            generation: peer.overlay.stateGeneration
        )
        _ = try manager.renew(leaseId: second.leaseId, sessionId: second.sessionId, ttlSeconds: 30)
        clock.withLock { $0 = 11 }
        #expect(manager.currentLease()?.leaseId == second.leaseId)
        #expect(clients.client(for: first.leaseId) == nil)
        #expect(ticket.isCurrent(epoch: peer.readEpoch, generation: peer.overlay.stateGeneration))
        let third = try create(33, .agentTool)
        #expect(clients.directIDs == [second.leaseId])
        manager.interruptByUser(reason: "stop", matchingLeaseId: second.leaseId)
        #expect(!ticket.isCurrent(epoch: peer.readEpoch, generation: peer.overlay.stateGeneration))
        #expect(clients.client(for: third.leaseId) != nil)
        #expect(changes.withLock { $0 } == [true])
        manager.interruptByUser(reason: "physical", scope: .global)
        #expect(clients.client(for: third.leaseId) == nil)
        #expect(changes.withLock { $0 } == [true, false])
    }

    @Test("A new desktop writer supersedes a released receipt and must arm even while a prior stop drains")
    func reentry() throws {
        let manager = LeaseManager()
        defer { manager.interruptByUser(scope: .global) }
        let clients = LeaseClients(headless: true)
        var arms = 0
        let old = try acquire(manager, "old", "test.old", 11)
        try clients.register(old, origin: .agentTool, manager: manager) { arms += 1 }
        let previous = try #require(clients.client(for: old.leaseId)?.overlay)
        previous.showAction(mode: .hover, at: nil, label: "old", scope: .desktop, target: old.target)
        let slowRead = clients.unleased.invalidateReads()
        try manager.release(leaseId: old.leaseId, sessionId: old.sessionId)
        clients.revoke(old, reason: "released") {}
        #expect(clients.unleased.readEpoch != slowRead)
        let releasedGeneration = previous.stateGeneration
        let next = try acquire(manager, "next", "test.new", 22, mode: .input)
        try clients.register(next, origin: .agentTool, manager: manager) { arms += 1 }
        #expect(previous.stateGeneration != releasedGeneration)
        // The physical monitor disarms itself before invoking the stop callback.
        // Simulate a new RPC registering before that callback reaches its client.
        manager.interruptByUser()
        let latest = try acquire(manager, "latest", "test.latest", 33)
        try clients.register(latest, origin: .agentTool, manager: manager) { arms += 1 }
        clients.revoke(next, reason: "user_interrupted") { Issue.record("New monitor was disarmed") }
        #expect(arms == 3)
        clients.revoke(latest, reason: "user_interrupted") {}
    }

    @Test("Racing clients admit one writer per app and physical stop revokes all & drains held inputs in LIFO order")
    func parallelAcquireAndHeldInputDrain() async throws {
        let leases = LeaseManager()
        defer { leases.interruptByUser(scope: .global) }
        // Deliberately race two different sessions and windows per application.
        let grants = await withTaskGroup(of: LeaseInfo?.self, returning: [LeaseInfo].self) { group in
            for (index, app) in ["one", "two", "one", "two"].enumerated() {
                group.addTask {
                    try? leases.acquire(
                        sessionId: "session-\(index)", turnId: nil, workerId: nil, mode: .background,
                        target: Target(appId: app, windowId: String(index + 1)), ttlSeconds: nil
                    )
                }
            }
            var results: [LeaseInfo] = []
            for await result in group { if let result { results.append(result) } }
            return results
        }
        #expect(grants.count == 2 && Set(grants.map(\.target.appId)) == ["one", "two"])
        let revoked = OSAllocatedUnfairLock(initialState: [String]())
        leases.setRevocationHandler { [weak leases] lease, reason in
            #expect(leases?.currentLease() == nil)
            #expect(reason == "user_interrupted" && lease.interrupted)
            revoked.withLock { $0.append(lease.leaseId) }
        }
        leases.interruptByUser(reason: "physical", scope: .global)
        #expect(revoked.withLock { $0.sorted() } == grants.map(\.leaseId).sorted())
        let clients = LeaseClients(headless: true)
        for lease in grants {
            #expect(throws: LeaseError.userInterrupted(reason: "physical")) {
                try clients.register(lease, origin: .agentTool, manager: leases) { Issue.record("Armed a stale grant") }
            }
        }

        // Verify LIFO held-input drain happens BEFORE revocation callback fires on foreground input lease.
        let order = OSAllocatedUnfairLock(initialState: [String]())
        leases.setRevocationHandler { _, reason in
            order.withLock { $0.append("callback:\(reason)") }
        }
        let fg = try leases.acquire(
            sessionId: "fg", turnId: nil, workerId: nil, mode: .input,
            target: Target(appId: "com.apple.TextEdit"), ttlSeconds: 30
        )
        _ = try leases.postGlobalInput(lease: fg, keyIdentity: "shift", post: {}, release: { order.withLock { $0.append("up:shift") } })
        _ = try leases.postGlobalInput(lease: fg, keyIdentity: "mouse:left", post: {}, release: { order.withLock { $0.append("up:mouse") } })
        leases.interruptByUser(reason: "esc")
        #expect(order.withLock { $0 } == ["up:mouse", "up:shift", "callback:user_interrupted"])
    }

    @Test("A transparent peer cursor canvas never hides an exposed pointer, but a real app still does")
    func peerOcclusion() throws {
        let screen = CGRect(x: 0, y: 0, width: 400, height: 200)
        let own = CursorWindow(pid: 1, id: "10", bounds: screen)
        let peer = CursorWindow(pid: 1, id: "11", bounds: screen)
        let app = CursorWindow(pid: 2, id: "20", bounds: screen)
        let anchor = CursorAnchor(point: CGPoint(x: 140, y: 90), window: app)
        func plane(_ stack: [CursorWindow]) -> CursorExposure? {
            CursorExposure(anchor: anchor, windows: stack, screen: screen, ignoringPanel: 10, cursorPanels: ["10", "11"])
        }
        #expect(plane([peer, own, app])?.panelOrdered == true)
        #expect(plane([peer, own, CursorWindow(pid: 1, id: "12", bounds: screen), app]) == nil)
        #expect(plane([peer, own]) == nil)
    }

    @Test("Each app has an independent public pointer; an obscured app or expired receipt cannot hide a peer")
    @MainActor func independentPresentation() throws {
        let manager = LeaseManager()
        let clients = LeaseClients(headless: true)
        manager.setRevocationHandler { lease, reason in clients.revoke(lease, reason: reason) {} }
        defer { manager.interruptByUser(scope: .global) }
        var cursors: [AgentCursorOverlay] = []
        for id: Int32 in [11, 22] {
            let lease = try acquire(manager, "s\(id)", "test.app\(id)", id)
            try clients.register(lease, origin: .agentTool, manager: manager) {}
            let overlay = try #require(clients.client(for: lease.leaseId)?.overlay)
            let bounds = CGRect(x: CGFloat(id) * 40, y: 0, width: 300, height: 300)
            let window = CursorWindow(pid: id, id: String(id), bounds: bounds)
            let anchor = CursorAnchor(point: CGPoint(x: bounds.midX, y: bounds.midY), window: window)
            overlay.showAction(
                mode: .click, at: anchor.point, label: "intent-\(id)", scope: lease.cursorScope,
                target: lease.target, anchor: anchor
            )
            #expect(!overlay.hasCreatedPanel)
            cursors.append(overlay)
        }
        #expect(cursors[0].snapshot.label == "intent-11" && cursors[1].snapshot.label == "intent-22")
        #expect(cursors[0].snapshot.cgPoint != cursors[1].snapshot.cgPoint)
        #expect(!clients.directIntentVisible)
        cursors[0].showAction(mode: .click, at: nil, scope: .app, target: Target(appId: "test.app11"))
        #expect(!cursors[0].snapshot.visible && cursors[1].snapshot.visible)
        manager.interruptByUser(scope: .global)
        #expect(!cursors[1].snapshot.visible)
    }

    @Test("R1: Read-only .stream leases never arm or disarm input monitors, while .input/.background arm once until last release")
    func streamLeaseNeverArmsOrDisarmsMonitors() throws {
        let manager = LeaseManager()
        let clients = LeaseClients(headless: true)
        let events = OSAllocatedUnfairLock(initialState: [String]())
        manager.setRevocationHandler { lease, reason in
            clients.revoke(lease, reason: reason) { events.withLock { $0.append("disarm") } }
        }
        defer { manager.interruptByUser(scope: .global) }

        // 1. Read-only .stream lease MUST NOT call arm (would throw 503 if invoked) or disarm.
        let streamLease = try manager.acquire(
            sessionId: "s-stream", turnId: nil, workerId: nil, mode: .stream,
            target: Target(appId: "com.apple.Safari"), ttlSeconds: 60
        )
        try clients.register(streamLease, origin: .agentTool, manager: manager) {
            events.withLock { $0.append("arm-unexpected") }
            throw ComputerAPIError(httpStatus: 503, code: "emergency_stop_unavailable", message: "hotkey blocked")
        }
        _ = try manager.release(leaseId: streamLease.leaseId, sessionId: "s-stream")
        #expect(events.withLock { $0 }.isEmpty)

        // 2. Concurrent .background leases arm once on first and disarm only when the last ends.
        let bg1 = try acquire(manager, "s1", "test.app1", 11, mode: .background)
        try clients.register(bg1, origin: .agentTool, manager: manager) { events.withLock { $0.append("arm") } }
        let bg2 = try acquire(manager, "s2", "test.app2", 22, mode: .background)
        try clients.register(bg2, origin: .agentTool, manager: manager) { events.withLock { $0.append("arm") } }
        #expect(events.withLock { $0 } == ["arm"])
        _ = try manager.release(leaseId: bg1.leaseId, sessionId: "s1")
        #expect(events.withLock { $0 } == ["arm"])
        _ = try manager.release(leaseId: bg2.leaseId, sessionId: "s2")
        #expect(events.withLock { $0 } == ["arm", "disarm"])

        // 3. Foreground .input lease arms once and disarms on release.
        let fg = try acquire(manager, "s3", "test.app3", 33, mode: .input)
        try clients.register(fg, origin: .agentTool, manager: manager) { events.withLock { $0.append("arm") } }
        _ = try manager.release(leaseId: fg.leaseId, sessionId: "s3")
        #expect(events.withLock { $0 } == ["arm", "disarm", "arm", "disarm"])
    }

    @Test("R2: Off-main lease release and interruption deallocate non-headless AgentCursorOverlay strictly on main thread")
    func offMainReleaseDeallocatesOverlayOnMainThread() async throws {
        let deinitOnMain = OSAllocatedUnfairLock(initialState: [Bool]())
        let manager = LeaseManager()
        let clients = LeaseClients(headless: false) { headless in
            AgentCursorOverlay(
                isHeadless: headless,
                onDeinitForTesting: { isMain in
                    deinitOnMain.withLock { $0.append(isMain) }
                }
            )
        }
        manager.setRevocationHandler { lease, reason in
            clients.revoke(lease, reason: reason) {}
        }
        defer { manager.interruptByUser(scope: .global) }

        // Acquire + explicitly release (finish == true while logically hidden) from a background queue.
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            DispatchQueue.global(qos: .userInitiated).async {
                do {
                    #expect(!Thread.isMainThread)
                    let l1 = try manager.acquire(
                        sessionId: "bg-offmain-1", turnId: nil, workerId: nil, mode: .background,
                        target: Target(appId: "test.offmain.A", windowId: "101"), ttlSeconds: 30, backgroundPID: 101
                    )
                    try clients.register(l1, origin: .agentTool, manager: manager) {}
                    _ = try manager.release(leaseId: l1.leaseId, sessionId: "bg-offmain-1")

                    // Also exercise immediate interruption (finish == false) from a background queue.
                    let l2 = try manager.acquire(
                        sessionId: "bg-offmain-2", turnId: nil, workerId: nil, mode: .background,
                        target: Target(appId: "test.offmain.B", windowId: "102"), ttlSeconds: 30, backgroundPID: 102
                    )
                    try clients.register(l2, origin: .agentTool, manager: manager) {}
                    _ = manager.interruptByUser(reason: "physical", matchingLeaseId: l2.leaseId)
                    cont.resume()
                } catch {
                    cont.resume(throwing: error)
                }
            }
        }

        // Wait for queued main-thread teardown closures to run and release both retired overlays.
        let deadline = Date().addingTimeInterval(2.0)
        while deinitOnMain.withLock({ $0.count }) < 2 && Date() < deadline {
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        let observed = deinitOnMain.withLock { $0 }
        #expect(observed.count == 2)
        #expect(observed.allSatisfy { $0 == true })
    }

    @Test("R3+D2: direct_ui /cursor/state refuses to promote .app-scoped lease and drops paint when lease revokes mid-boot")
    func directUICursorStateRespectsAppScopeAndMidBootRevocation() async throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("lop-r3-d2-\(UUID().uuidString.lowercased())")
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let delegate = CompanionAppDelegate(
            options: CompanionLaunchOptions(
                configDirOverride: tmpDir.path,
                controlKeyOverride: "ctrl-r3-d2",
                disableHotkey: true,
                isHeadless: true
            )
        )

        // 1. Acquire an `.app`-scoped input lease and verify `direct_ui` POST /cursor/state
        //    cannot promote it to `.desktop` level.
        let appAcquireCtx = AuthenticatedRequestContext(
            requestId: "req-app-acq",
            invocationSource: .agentTool,
            sessionId: "sess-r3",
            turnId: nil,
            workerId: nil,
            leaseId: nil,
            hasValidControlKey: false,
            cursorScope: .app
        )
        let appLease = try #require(try await delegate.handleLease(
            context: appAcquireCtx,
            params: LeaseParams(operation: .acquire, mode: .input, target: Target(appId: "com.apple.Notes"), ttlSeconds: 30)
        ).lease)
        #expect(appLease.cursorScope == .app)

        let directOnAppCtx = AuthenticatedRequestContext(
            requestId: "req-app-cur",
            invocationSource: .directUI,
            sessionId: "sess-r3",
            turnId: nil,
            workerId: nil,
            leaseId: appLease.leaseId,
            hasValidControlKey: true,
            cursorScope: .desktop
        )
        let blockedRes = try await delegate.handleCursorState(
            context: directOnAppCtx,
            params: CursorStateParams(mode: .click, x: 100, y: 120, label: "Should not paint")
        )
        #expect(blockedRes.visible == false && blockedRes.mode == .hidden)
        _ = try await delegate.handleLease(
            context: AuthenticatedRequestContext(
                requestId: "req-app-rel", invocationSource: .agentTool, sessionId: "sess-r3",
                turnId: nil, workerId: nil, leaseId: appLease.leaseId, hasValidControlKey: false
            ),
            params: LeaseParams(operation: .release)
        )

        // 2. Acquire a `.desktop`-scoped direct_ui lease and revoke it mid-boot via test hook;
        //    verify handleCursorState drops the stale presentation cleanly.
        let desktopAcquireCtx = AuthenticatedRequestContext(
            requestId: "req-desk-acq",
            invocationSource: .directUI,
            sessionId: "sess-d2",
            turnId: nil,
            workerId: nil,
            leaseId: nil,
            hasValidControlKey: true,
            cursorScope: .desktop
        )
        let desktopLease = try #require(try await delegate.handleLease(
            context: desktopAcquireCtx,
            params: LeaseParams(operation: .acquire, mode: .input, target: Target(appId: "com.apple.Notes"), ttlSeconds: 30)
        ).lease)
        #expect(desktopLease.cursorScope == .desktop)

        let directOnDeskCtx = AuthenticatedRequestContext(
            requestId: "req-desk-cur",
            invocationSource: .directUI,
            sessionId: "sess-d2",
            turnId: nil,
            workerId: nil,
            leaseId: desktopLease.leaseId,
            hasValidControlKey: true,
            cursorScope: .desktop
        )
        delegate.beforeDirectLeaseCursorApplyForTesting = {
            _ = try? await delegate.handleLease(
                context: directOnDeskCtx,
                params: LeaseParams(operation: .release)
            )
        }
        let revokedMidBootRes = try await delegate.handleCursorState(
            context: directOnDeskCtx,
            params: CursorStateParams(mode: .click, x: 200, y: 240, label: "Mid-boot revoked")
        )
        #expect(revokedMidBootRes.visible == false && revokedMidBootRes.mode == .hidden)

        // 3. Without mid-boot revocation, a valid `.desktop`-scoped direct_ui lease succeeds.
        delegate.beforeDirectLeaseCursorApplyForTesting = nil
        let liveLease = try #require(try await delegate.handleLease(
            context: desktopAcquireCtx,
            params: LeaseParams(operation: .acquire, mode: .input, target: Target(appId: "com.apple.Notes"), ttlSeconds: 30)
        ).lease)
        let liveCtx = AuthenticatedRequestContext(
            requestId: "req-desk-live",
            invocationSource: .directUI,
            sessionId: "sess-d2",
            turnId: nil,
            workerId: nil,
            leaseId: liveLease.leaseId,
            hasValidControlKey: true,
            cursorScope: .desktop
        )
        let okRes = try await delegate.handleCursorState(
            context: liveCtx,
            params: CursorStateParams(mode: .click, x: 200, y: 240, label: "Desktop ok")
        )
        #expect(okRes.visible == true && okRes.mode == .click)
        _ = try await delegate.handleLease(context: liveCtx, params: LeaseParams(operation: .release))
    }
}

private final class MockAnonymizeHandler: ComputerHostHandler, @unchecked Sendable {
    let errorToThrow: LeaseError
    init(errorToThrow: LeaseError) { self.errorToThrow = errorToThrow }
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
