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
        defer { leases.interruptByUser() }
        let first = try leases.acquire(sessionId: "a", turnId: nil, workerId: nil, mode: .background,
                                       target: Target(appId: "org.example.A", windowId: "11"), ttlSeconds: nil,
                                       cursorScope: .desktop, backgroundPID: 101)
        let second = try leases.acquire(sessionId: "b", turnId: nil, workerId: nil, mode: .background,
                                        target: Target(appId: "org.example.B", windowId: "22"), ttlSeconds: nil,
                                        backgroundPID: 202)
        #expect(first.cursorScope == .app)
        #expect(try leases.release(leaseId: first.leaseId, sessionId: "a") == first)
        #expect(try leases.validate(leaseId: second.leaseId, sessionId: "b") == second)
    }

    private func acquire(_ leases: LeaseManager, _ session: String, _ app: String, _ id: Int32,
                         mode: LeaseMode = .background, worker: String? = nil) throws -> LeaseInfo {
        try leases.acquire(sessionId: session, turnId: "turn", workerId: worker, mode: mode,
                           target: Target(appId: app, windowId: String(id)), ttlSeconds: 10,
                           cursorScope: .desktop, backgroundPID: id)
    }

    private func context(_ lease: LeaseInfo, worker: String? = nil) -> AuthenticatedRequestContext {
        AuthenticatedRequestContext(requestId: "synthetic", invocationSource: .agentTool, sessionId: lease.sessionId,
                                    turnId: lease.turnId, workerId: worker, leaseId: lease.leaseId, hasValidControlKey: false)
    }

    @Test("App, window, client and global conflicts are symmetric; status never leaks another holder")
    func conflictsAndStatus() throws {
        let leases = LeaseManager()
        defer { leases.interruptByUser() }
        let a = try acquire(leases, "one", "test.one", 11, worker: "a")
        let b = try acquire(leases, "one", "test.two", 22, worker: "b")
        #expect(throws: LeaseError.self) { try acquire(leases, "three", "TEST.ONE", 33) }
        #expect(throws: LeaseError.self) { try acquire(leases, "three", "test.three", 22) }
        #expect(throws: LeaseError.self) { try acquire(leases, "one", "test.three", 33, worker: "a") }
        #expect(throws: ComputerAPIError.self) { try leases.validateRequest(context(b, worker: "a")) }
        #expect(try leases.validateRequest(context(a, worker: "a")) == a)
        #expect(leases.statusLease(for: context(b, worker: "b")) == b)
        let busy = try #require(leases.statusLease(for: context(a)))
        #expect(busy.workerId == nil && busy.turnId == nil && busy.sessionId != a.sessionId)
        #expect(busy.leaseId != a.leaseId && busy.leaseId != b.leaseId && busy.target.windowId == nil)
        let wire = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(busy)) as? [String: Any])
        #expect(Set(wire.keys) == ["lease_id", "mode", "session_id", "turn_id", "worker_id", "target", "acquired_at", "expires_at", "interrupted"])
        for mode in [LeaseMode.stream, .input] {
            #expect(throws: LeaseError.self) { try acquire(leases, "three", "test.three", 33, mode: mode) }
        }
        leases.interruptByUser(reason: "physical")
        for lease in [a, b] {
            #expect(throws: LeaseError.userInterrupted(reason: "physical")) {
                try leases.validate(leaseId: lease.leaseId, sessionId: lease.sessionId)
            }
        }
        for mode in [LeaseMode.stream, .input] {
            _ = try acquire(leases, "three", "test.three", 33, mode: mode)
            #expect(throws: LeaseError.self) { try acquire(leases, "one", "test.one", 11) }
            leases.interruptByUser()
        }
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
        defer { manager.interruptByUser() }
        func create(_ id: Int32, _ origin: InvocationSource) throws -> LeaseInfo {
            let lease = try acquire(manager, "s\(id)", "test.app\(id)", id)
            try clients.register(lease, origin: origin, manager: manager) { changes.withLock { $0.append(true) } }
            return lease
        }
        let first = try create(11, .agentTool)
        let second = try create(22, .directUI)
        let peer = try #require(clients.client(for: second.leaseId))
        let ticket = CursorReadTicket(context: context(second), epoch: peer.invalidateReads(),
                                      generation: peer.overlay.stateGeneration)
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
        manager.interruptByUser(reason: "physical")
        #expect(clients.client(for: third.leaseId) == nil)
        #expect(changes.withLock { $0 } == [true, false])
    }

    @Test("A new desktop writer supersedes a released receipt and must arm even while a prior stop drains")
    func reentry() throws {
        let manager = LeaseManager()
        defer { manager.interruptByUser() }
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

    @Test("Racing clients admit one writer per app and a physical stop revokes all before teardown")
    func parallelAcquire() async throws {
        let leases = LeaseManager()
        defer { leases.interruptByUser() }
        // Deliberately race two different sessions and windows per application.
        let grants = await withTaskGroup(of: LeaseInfo?.self, returning: [LeaseInfo].self) { group in
            for (index, app) in ["one", "two", "one", "two"].enumerated() {
                group.addTask {
                    try? leases.acquire(sessionId: "session-\(index)", turnId: nil, workerId: nil, mode: .background,
                                        target: Target(appId: app, windowId: String(index + 1)), ttlSeconds: nil)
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
        leases.interruptByUser(reason: "physical")
        #expect(revoked.withLock { $0.sorted() } == grants.map(\.leaseId).sorted())
        let clients = LeaseClients(headless: true)
        for lease in grants {
            #expect(throws: LeaseError.userInterrupted(reason: "physical")) {
                try clients.register(lease, origin: .agentTool, manager: leases) { Issue.record("Armed a stale grant") }
            }
        }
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
        defer { manager.interruptByUser() }
        var cursors: [AgentCursorOverlay] = []
        for id: Int32 in [11, 22] {
            let lease = try acquire(manager, "s\(id)", "test.app\(id)", id)
            try clients.register(lease, origin: .agentTool, manager: manager) {}
            let overlay = try #require(clients.client(for: lease.leaseId)?.overlay)
            let bounds = CGRect(x: CGFloat(id) * 40, y: 0, width: 300, height: 300)
            let window = CursorWindow(pid: id, id: String(id), bounds: bounds)
            let anchor = CursorAnchor(point: CGPoint(x: bounds.midX, y: bounds.midY), window: window)
            overlay.showAction(mode: .click, at: anchor.point, label: "intent-\(id)", scope: lease.cursorScope,
                               target: lease.target, anchor: anchor)
            #expect(!overlay.hasCreatedPanel)
            cursors.append(overlay)
        }
        #expect(cursors[0].snapshot.label == "intent-11" && cursors[1].snapshot.label == "intent-22")
        #expect(cursors[0].snapshot.cgPoint != cursors[1].snapshot.cgPoint)
        #expect(!clients.directIntentVisible)
        cursors[0].showAction(mode: .click, at: nil, scope: .app, target: Target(appId: "test.app11"))
        #expect(!cursors[0].snapshot.visible && cursors[1].snapshot.visible)
        manager.interruptByUser()
        #expect(!cursors[1].snapshot.visible)
    }
}
