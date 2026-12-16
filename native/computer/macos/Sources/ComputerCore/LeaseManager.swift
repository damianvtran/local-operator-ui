import Foundation

public enum LeaseError: Error, Equatable, Sendable {
    case desktopBusy(holder: LeaseInfo, expiresInSeconds: Double)
    case leaseRequired
    case leaseInvalidOrExpired(leaseId: String?)
    case leaseOwnerMismatch(expectedSession: String, actualSession: String)
    case userInterrupted(reason: String)
    case invalidTTL(requested: Int, min: Int, max: Int)
    case missingTarget
}

/// Manages single-writer desktop leases (`input` and Tier 2 `stream`).
///
/// Hard invariants:
/// 1. At most ONE active lease exists at a time so concurrent sessions never fight over the desktop.
/// 2. Stream leases default to 60s TTL and are strictly capped at 300s (zero idle recording).
/// 3. Physical user input (`interruptByUser()`) IMMEDIATELY revokes the active lease, invokes
///    the teardown callback (stopping any Tier 2 `SCStream` and releasing held inputs), records
///    the interruption against that lease ID so in-flight actions receive `user_interrupted`,
///    and NEVER auto-resumes.
public final class LeaseManager: @unchecked Sendable {
    public static let defaultInputTTLSeconds = 30
    public static let defaultStreamTTLSeconds = 60
    public static let minTTLSeconds = 5
    public static let maxTTLSeconds = 300

    public typealias Clock = @Sendable () -> Double
    public typealias RevocationCallback = @Sendable (LeaseInfo, String) -> Void

    private let lock = NSLock()
    private let clock: Clock
    private var active: LeaseInfo?
    private var interruptedLeaseIDs: [String: String] = [:]
    private var interruptedOrder: [String] = []
    private var onRevoke: RevocationCallback?
    private var expiryTimer: DispatchSourceTimer?
    private let timerQueue = DispatchQueue(label: "com.local-operator.computer.lease-timer")

    public init(clock: @escaping Clock = { Date().timeIntervalSince1970 }) {
        self.clock = clock
    }

    deinit {
        lock.lock()
        expiryTimer?.cancel()
        expiryTimer = nil
        lock.unlock()
    }

    /// Registers a synchronous teardown callback invoked whenever a lease expires,
    /// is explicitly released, or is revoked by user interruption.
    public func setRevocationHandler(_ handler: @escaping RevocationCallback) {
        lock.lock()
        self.onRevoke = handler
        lock.unlock()
    }

    /// Returns the currently active non-expired lease, pruning an expired one first.
    public func currentLease() -> LeaseInfo? {
        var revoked: (LeaseInfo, RevocationCallback?)?
        let result: LeaseInfo?
        lock.lock()
        revoked = pruneExpiredLocked()
        result = active
        lock.unlock()
        if let (lease, callback) = revoked {
            callback?(lease, "expired")
        }
        return result
    }

    /// Acquires a new single-writer desktop lease.
    public func acquire(
        sessionId: String,
        turnId: String?,
        workerId: String?,
        mode: LeaseMode,
        target: Target,
        ttlSeconds: Int?
    ) throws -> LeaseInfo {
        let defaultTTL = (mode == .stream) ? Self.defaultStreamTTLSeconds : Self.defaultInputTTLSeconds
        let ttl = ttlSeconds ?? defaultTTL
        guard ttl >= Self.minTTLSeconds, ttl <= Self.maxTTLSeconds else {
            throw LeaseError.invalidTTL(requested: ttl, min: Self.minTTLSeconds, max: Self.maxTTLSeconds)
        }

        var revoked: (LeaseInfo, RevocationCallback?)?
        let created: LeaseInfo

        lock.lock()
        revoked = pruneExpiredLocked()
        let now = clock()

        if let existing = active {
            let remaining = max(0.0, existing.expiresAt - now)
            lock.unlock()
            if let (lease, callback) = revoked {
                callback?(lease, "expired")
            }
            throw LeaseError.desktopBusy(holder: existing, expiresInSeconds: remaining)
        }

        created = LeaseInfo(
            leaseId: UUID().uuidString.lowercased(),
            mode: mode,
            sessionId: sessionId,
            turnId: turnId,
            workerId: workerId,
            target: target,
            acquiredAt: now,
            expiresAt: now + Double(ttl),
            interrupted: false
        )
        active = created
        scheduleExpiryTimerLocked(for: created, now: now)
        lock.unlock()

        if let (lease, callback) = revoked {
            callback?(lease, "expired")
        }
        return created
    }

    /// Renews an existing active lease held by the same session.
    public func renew(
        leaseId: String?,
        sessionId: String,
        ttlSeconds: Int?
    ) throws -> LeaseInfo {
        var revoked: (LeaseInfo, RevocationCallback?)?
        lock.lock()
        revoked = pruneExpiredLocked()
        let now = clock()

        guard let leaseId, !leaseId.isEmpty else {
            lock.unlock()
            if let (lease, callback) = revoked { callback?(lease, "expired") }
            throw LeaseError.leaseRequired
        }
        if let reason = interruptedLeaseIDs[leaseId] {
            lock.unlock()
            if let (lease, callback) = revoked { callback?(lease, "expired") }
            throw LeaseError.userInterrupted(reason: reason)
        }
        guard let existing = active, existing.leaseId == leaseId else {
            lock.unlock()
            if let (lease, callback) = revoked { callback?(lease, "expired") }
            throw LeaseError.leaseInvalidOrExpired(leaseId: leaseId)
        }
        guard existing.sessionId == sessionId else {
            lock.unlock()
            if let (lease, callback) = revoked { callback?(lease, "expired") }
            throw LeaseError.leaseOwnerMismatch(expectedSession: existing.sessionId, actualSession: sessionId)
        }

        let defaultTTL = (existing.mode == .stream) ? Self.defaultStreamTTLSeconds : Self.defaultInputTTLSeconds
        let ttl = ttlSeconds ?? defaultTTL
        guard ttl >= Self.minTTLSeconds, ttl <= Self.maxTTLSeconds else {
            lock.unlock()
            if let (lease, callback) = revoked { callback?(lease, "expired") }
            throw LeaseError.invalidTTL(requested: ttl, min: Self.minTTLSeconds, max: Self.maxTTLSeconds)
        }

        let renewed = LeaseInfo(
            leaseId: existing.leaseId,
            mode: existing.mode,
            sessionId: existing.sessionId,
            turnId: existing.turnId,
            workerId: existing.workerId,
            target: existing.target,
            acquiredAt: existing.acquiredAt,
            expiresAt: now + Double(ttl),
            interrupted: false
        )
        active = renewed
        scheduleExpiryTimerLocked(for: renewed, now: now)
        lock.unlock()

        if let (lease, callback) = revoked { callback?(lease, "expired") }
        return renewed
    }

    /// Releases an active lease cleanly and invokes the teardown callback before returning.
    @discardableResult
    public func release(leaseId: String?, sessionId: String) throws -> LeaseInfo {
        var expiredRevoked: (LeaseInfo, RevocationCallback?)?
        var releasedRevoked: (LeaseInfo, RevocationCallback?)?

        lock.lock()
        expiredRevoked = pruneExpiredLocked()
        guard let leaseId, !leaseId.isEmpty else {
            lock.unlock()
            if let (lease, cb) = expiredRevoked { cb?(lease, "expired") }
            throw LeaseError.leaseRequired
        }
        guard let existing = active, existing.leaseId == leaseId else {
            lock.unlock()
            if let (lease, cb) = expiredRevoked { cb?(lease, "expired") }
            throw LeaseError.leaseInvalidOrExpired(leaseId: leaseId)
        }
        guard existing.sessionId == sessionId else {
            lock.unlock()
            if let (lease, cb) = expiredRevoked { cb?(lease, "expired") }
            throw LeaseError.leaseOwnerMismatch(expectedSession: existing.sessionId, actualSession: sessionId)
        }
        active = nil
        expiryTimer?.cancel()
        expiryTimer = nil
        releasedRevoked = (existing, onRevoke)
        lock.unlock()

        if let (lease, cb) = expiredRevoked { cb?(lease, "expired") }
        // Invoke teardown synchronously BEFORE acknowledging release so Tier 2 SCStream is dead.
        if let (lease, cb) = releasedRevoked { cb?(lease, "released") }
        return existing
    }

    /// Verifies that a caller holds a valid, unexpired, non-interrupted lease.
    public func validate(
        leaseId: String?,
        sessionId: String,
        requiredMode: LeaseMode? = nil
    ) throws -> LeaseInfo {
        var expiredRevoked: (LeaseInfo, RevocationCallback?)?
        lock.lock()
        expiredRevoked = pruneExpiredLocked()

        guard let leaseId, !leaseId.isEmpty else {
            lock.unlock()
            if let (lease, cb) = expiredRevoked { cb?(lease, "expired") }
            throw LeaseError.leaseRequired
        }
        if let reason = interruptedLeaseIDs[leaseId] {
            lock.unlock()
            if let (lease, cb) = expiredRevoked { cb?(lease, "expired") }
            throw LeaseError.userInterrupted(reason: reason)
        }
        guard let existing = active, existing.leaseId == leaseId else {
            lock.unlock()
            if let (lease, cb) = expiredRevoked { cb?(lease, "expired") }
            throw LeaseError.leaseInvalidOrExpired(leaseId: leaseId)
        }
        guard existing.sessionId == sessionId else {
            lock.unlock()
            if let (lease, cb) = expiredRevoked { cb?(lease, "expired") }
            throw LeaseError.leaseOwnerMismatch(expectedSession: existing.sessionId, actualSession: sessionId)
        }
        if let requiredMode, existing.mode != requiredMode {
            lock.unlock()
            if let (lease, cb) = expiredRevoked { cb?(lease, "expired") }
            throw LeaseError.leaseInvalidOrExpired(leaseId: leaseId)
        }
        lock.unlock()

        if let (lease, cb) = expiredRevoked { cb?(lease, "expired") }
        return existing
    }

    /// Alias used by daemon/input callers to verify an active lease.
    public func validateActiveLease(
        leaseId: String?,
        sessionId: String,
        requiredMode: LeaseMode? = nil
    ) throws -> LeaseInfo {
        try validate(leaseId: leaseId, sessionId: sessionId, requiredMode: requiredMode)
    }

    /// Alias used by InputEngine to verify an active lease.
    public func validateLease(
        leaseId: String?,
        sessionId: String,
        requiredMode: LeaseMode? = nil
    ) throws -> LeaseInfo {
        try validate(leaseId: leaseId, sessionId: sessionId, requiredMode: requiredMode)
    }

    /// Side-effect-free active lease check safe to invoke from cursor presentation gates
    /// without ever triggering revocation callbacks or re-entering overlay locks.
    public func isLeaseCurrentlyValid(
        leaseId: String,
        sessionId: String,
        requiredMode: LeaseMode? = nil
    ) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard interruptedLeaseIDs[leaseId] == nil else { return false }
        guard let existing = active,
              existing.leaseId == leaseId,
              existing.sessionId == sessionId,
              clock() < existing.expiresAt
        else {
            return false
        }
        if let requiredMode, existing.mode != requiredMode {
            return false
        }
        return true
    }

    /// Immediately yields desktop control upon physical user mouse/keyboard input or emergency stop.
    /// Revokes the active lease, invokes teardown synchronously, and never auto-resumes.
    @discardableResult
    public func interruptByUser(reason: String = "Physical user input detected; desktop control yielded.") -> LeaseInfo? {
        var revoked: (LeaseInfo, RevocationCallback?)?
        lock.lock()
        if let existing = active {
            active = nil
            expiryTimer?.cancel()
            expiryTimer = nil
            interruptedLeaseIDs[existing.leaseId] = reason
            interruptedOrder.append(existing.leaseId)
            while interruptedOrder.count > 128 {
                let oldest = interruptedOrder.removeFirst()
                interruptedLeaseIDs.removeValue(forKey: oldest)
            }
            let interruptedLease = LeaseInfo(
                leaseId: existing.leaseId,
                mode: existing.mode,
                sessionId: existing.sessionId,
                turnId: existing.turnId,
                workerId: existing.workerId,
                target: existing.target,
                acquiredAt: existing.acquiredAt,
                expiresAt: existing.expiresAt,
                interrupted: true
            )
            revoked = (interruptedLease, onRevoke)
        }
        lock.unlock()

        if let (lease, callback) = revoked {
            callback?(lease, "user_interrupted")
            return lease
        }
        return nil
    }

    /// Checks whether a specific lease was previously yielded due to physical user interruption.
    public func interruptionReason(for leaseId: String) -> String? {
        lock.lock()
        defer { lock.unlock() }
        return interruptedLeaseIDs[leaseId]
    }

    private func pruneExpiredLocked() -> (LeaseInfo, RevocationCallback?)? {
        guard let existing = active else { return nil }
        if clock() >= existing.expiresAt {
            active = nil
            expiryTimer?.cancel()
            expiryTimer = nil
            return (existing, onRevoke)
        }
        return nil
    }

    private func scheduleExpiryTimerLocked(for lease: LeaseInfo, now: Double) {
        expiryTimer?.cancel()
        let delay = max(0.05, lease.expiresAt - now)
        let timer = DispatchSource.makeTimerSource(queue: timerQueue)
        timer.schedule(deadline: .now() + delay)
        let expectedLeaseId = lease.leaseId
        timer.setEventHandler { [weak self] in
            guard let self else { return }
            var expired: (LeaseInfo, RevocationCallback?)?
            self.lock.lock()
            if let current = self.active, current.leaseId == expectedLeaseId, self.clock() >= current.expiresAt {
                self.active = nil
                self.expiryTimer?.cancel()
                self.expiryTimer = nil
                expired = (current, self.onRevoke)
            }
            self.lock.unlock()
            if let (expiredLease, callback) = expired {
                callback?(expiredLease, "expired")
            }
        }
        timer.resume()
        expiryTimer = timer
    }
}
