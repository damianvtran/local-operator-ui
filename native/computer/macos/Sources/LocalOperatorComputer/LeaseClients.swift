import ComputerCore
import Foundation

/// Every lease owns its own presentation, including its pending read slot and
/// `AgentCursorOverlay`. A callback or teardown from a prior lease for the same
/// application can never hide or mutate its replacement or a concurrent peer.
final class LeaseClients: @unchecked Sendable {
    final class Client: @unchecked Sendable {
        let overlay: AgentCursorOverlay
        let origin: InvocationSource
        let lease: LeaseInfo?
        private let lock = NSLock()
        private var epoch: UInt64 = 0

        init(headless: Bool, origin: InvocationSource, lease: LeaseInfo? = nil) {
            self.lease = lease
            self.overlay = AgentCursorOverlay(isHeadless: headless)
            self.origin = origin
        }

        @discardableResult
        func invalidateReads() -> UInt64 { lock.withLock { epoch &+= 1; return epoch } }
        var readEpoch: UInt64 { lock.withLock { epoch } }
    }

    private let lock = NSLock()
    private let headless: Bool
    private var clients: [String: Client] = [:]
    // The main run loop owns a painted receipt until its release fade completes.
    // Keep only a weak handle so a new writer can supersede it cleanly.
    private struct Tail {
        let lease: LeaseInfo
        weak var overlay: AgentCursorOverlay?
    }
    private var tails: [Tail] = []
    let unleased: Client

    init(headless: Bool) {
        self.headless = headless
        self.unleased = Client(headless: headless, origin: .directUI)
    }

    /// Arm and disarm are serialized with client membership, not with the entire RPC.
    /// Re-arming on every concurrent app would reset the monitor's physical pointer baseline.
    func register(
        _ lease: LeaseInfo,
        origin: InvocationSource,
        manager: LeaseManager,
        arm: () throws -> Void
    ) throws {
        let replaced = try lock.withLock { () -> [AgentCursorOverlay] in
            func live(_ grant: LeaseInfo) -> Bool {
                manager.isLeaseCurrentlyValid(leaseId: grant.leaseId, sessionId: grant.sessionId)
            }
            guard live(lease) else {
                if let reason = manager.interruptionReason(for: lease.leaseId) {
                    throw LeaseError.userInterrupted(reason: reason)
                }
                throw LeaseError.leaseInvalidOrExpired(leaseId: lease.leaseId)
            }
            // A monitor trips before its revocation callbacks run. A stale client still in
            // teardown must not prevent a newly acquired grant from re-arming monitors.
            let previous = clients.values.compactMap(\.lease)
            if !previous.contains(where: live) { try arm() }
            clients[lease.leaseId] = Client(headless: headless, origin: origin, lease: lease)
            var replaced: [AgentCursorOverlay] = []
            tails.removeAll { tail in
                guard let overlay = tail.overlay else { return true }
                guard lease.conflicts(with: tail.lease) else { return false }
                replaced.append(overlay)
                return true
            }
            return replaced
        }
        for overlay in replaced { overlay.hideImmediately() }
        unleased.invalidateReads()
        unleased.overlay.hideImmediately()
    }

    func hidePassiveCues() {
        let visible = lock.withLock {
            defer { tails.removeAll() }
            return tails.compactMap(\.overlay)
        }
        for overlay in visible { overlay.hideImmediately() }
        unleased.invalidateReads()
        unleased.overlay.hideImmediately()
    }

    @discardableResult
    func revoke(_ lease: LeaseInfo, reason: String, disarm: () -> Void) -> InvocationSource? {
        var finish = false
        let retired = lock.withLock { () -> Client? in
            guard let client = clients.removeValue(forKey: lease.leaseId) else { return nil }
            if clients.isEmpty { disarm() }
            if reason == "released", lease.mode.controlsInput,
               !clients.values.compactMap(\.lease).contains(where: lease.conflicts)
            {
                tails.append(Tail(lease: lease, overlay: client.overlay))
                finish = true
            }
            return client
        }
        guard let retired else { return nil }
        // A lease-free read that started while writers were active must not
        // become eligible merely because the last writer has just disappeared.
        unleased.invalidateReads()
        retired.invalidateReads()
        if finish {
            retired.overlay.finishNormally()
        } else {
            retired.overlay.hideImmediately()
        }
        return retired.origin
    }

    func client(for leaseID: String?) -> Client? {
        guard let leaseID else { return unleased }
        return lock.withLock { clients[leaseID] }
    }

    var directIDs: [String] {
        lock.withLock { clients.compactMap { $0.value.origin == .directUI ? $0.key : nil } }
    }

    var directIntentVisible: Bool {
        let direct = lock.withLock { clients.values.filter { $0.origin == .directUI } }
        return (direct + [unleased]).contains {
            let snapshot = $0.overlay.snapshot
            return snapshot.visible && snapshot.label?.isEmpty == false
        }
    }
}
