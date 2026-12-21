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

extension LeaseInfo {
    /// An app-wide grant may be narrowed to a window. Omitting a pinned window
    /// never redirects an input operation to the app's current/default window.
    package func dispatchTarget(_ requested: Target?) throws -> Target {
        guard let requested else { return target }
        guard requested.appId == target.appId,
              target.windowId == nil || requested.windowId == target.windowId
                || (mode != .background && requested.windowId == nil) else {
            throw ComputerAPIError(httpStatus: 409, code: "stale_observation",
                                   message: "Requested target differs from the leased application or window.")
        }
        return target.windowId == nil ? requested : target
    }

    /// Validates whether a targetless display observation is permitted under this lease.
    /// Permitted ONLY when non-background AND (`mode == .stream` or `cursorScope == .desktop`).
    package func validateTargetlessObserve(mode observeMode: ObserveMode, displayId: String?) throws {
        let hasDisplayId = !(displayId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        let isDisplayScoped = (observeMode == .screenshot) || (observeMode == .ocr && hasDisplayId)
        guard isDisplayScoped,
              mode != .background,
              mode == .stream || cursorScope == .desktop
        else {
            throw ComputerAPIError(
                httpStatus: 409,
                code: "stale_observation",
                message: "Observation must stay within the leased target."
            )
        }
    }

    /// A relaunch may recycle window IDs. No mutation or renewal may silently
    /// transfer a semantic lease to another process, even for the same bundle.
    package func validateBackgroundOwner(pid: Int32?, window: String?) throws {
        guard mode == .background else { return }
        guard let pid, pid > 0, pid == backgroundPID, let window, window == target.windowId else {
            throw ComputerAPIError(httpStatus: 409, code: "stale_observation", message: "Background window owner changed.")
        }
    }

    /// Validate the full operation list before a batch's first mutation. An unsupported
    /// step never falls through to foreground synthesis, even on a foreground window.
    package func validateActions(_ actions: [ComputerAction], observations: AXDiffEngine?) throws {
        switch mode {
        case .input: return
        case .stream: throw LeaseError.leaseInvalidOrExpired(leaseId: leaseId)
        case .background: break
        }
        for (index, action) in actions.enumerated() {
            let details: [String: JSONValue] = [
                "receipts": .array([]), "completed": .integer(0), "failed_index": .integer(index),
                "remaining": .integer(actions.count),
            ]
            guard let snapshot = observations?.backgroundSnapshot(target: target, observationId: action.observationId) else {
                throw ComputerAPIError(httpStatus: 409, code: "stale_observation",
                                       message: "Observe the leased window with AX first.", details: details)
            }
            switch action {
            case .wait, .waitUntil: continue
            case let .axAction(_, ref, operation, value) where operation == .press || (operation == .setValue && value != nil):
                guard let node = snapshot.observed[ref], let live = snapshot.current[ref] else {
                    throw ComputerAPIError(httpStatus: 409, code: "stale_ref",
                                           message: "Control is absent from the window observation.", details: details)
                }
                guard !node.redacted, !live.redacted else {
                    throw ComputerAPIError(httpStatus: 403, code: "secure_input_blocked",
                                           message: "Refusing background input on a secure field.", details: details)
                }
                // A structural diff can upsert a new label under the same ref.
                // A previous request did not authorize the new control's purpose.
                guard node.role == live.role, node.name == live.name,
                      operation != .press || node.name != nil || node.value == live.value else {
                    throw ComputerAPIError(httpStatus: 409, code: "stale_ref",
                                           message: "Observed control changed; re-observe the leased window.", details: details)
                }
                // AXValue is a settable attribute, not an AX action name. The
                // engine checks writability against the actual handle at dispatch.
                guard node.enabled, live.enabled, operation != .press ||
                        (node.actions.contains("AXPress") && live.actions.contains("AXPress")) else {
                    throw ComputerAPIError(httpStatus: 403, code: "unsupported",
                                           message: "Control does not support background input.", details: details)
                }
            default:
                throw ComputerAPIError(httpStatus: 403, code: "unsupported",
                                       message: "Background leases allow only AX press, set_value and waits.", details: details)
            }
        }
    }
}

/// Manages single-writer desktop leases (`input`, semantic `background` and Tier 2 `stream`).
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
    // Only paired synthetic downs create a release obligation. Serialize the final
    // validity check, post and registration against revoke; both ordinary defer and
    // emergency cleanup consume the same entry exactly once, in reverse order.
    private var held: [(id: UUID, leaseID: String, keyIdentity: String?, release: () -> Void)] = []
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
            releaseHeldInputs(leaseId: lease.leaseId)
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
        ttlSeconds: Int?,
        cursorScope: CursorScope = .app,
        backgroundPID: Int32? = nil
    ) throws -> LeaseInfo {
        if mode == .background {
            guard !target.appId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  let window = target.windowId, !window.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            else { throw LeaseError.missingTarget }
        }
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
            interrupted: false,
            cursorScope: cursorScope,
            backgroundPID: backgroundPID
        )
        active = created
        scheduleExpiryTimerLocked(for: created, now: now)
        lock.unlock()

        if let (lease, callback) = revoked {
            releaseHeldInputs(leaseId: lease.leaseId)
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
            interrupted: false,
            cursorScope: existing.cursorScope,
            backgroundPID: existing.backgroundPID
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

        if let (lease, cb) = expiredRevoked {
            releaseHeldInputs(leaseId: lease.leaseId)
            cb?(lease, "expired")
        }
        // Invoke teardown synchronously BEFORE acknowledging release so Tier 2 SCStream & held keys are dead.
        if let (lease, cb) = releasedRevoked {
            releaseHeldInputs(leaseId: lease.leaseId)
            cb?(lease, "released")
        }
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

    /// Transport boundary. The daemon can recheck a lease by immutable ID, but an
    /// external request must also match the worker (including nil for direct calls).
    package func validateRequest(_ context: AuthenticatedRequestContext, params: LeaseParams? = nil) throws -> LeaseInfo {
        let lease = try validate(leaseId: context.leaseId, sessionId: context.sessionId)
        guard lease.workerId == context.workerId else {
            throw ComputerAPIError(httpStatus: 403, code: "lease_owner_mismatch", message: "Lease belongs to another worker.")
        }
        if let params, (params.mode != nil && params.mode != lease.mode) || (params.target != nil && params.target != lease.target) {
            throw ComputerAPIError(httpStatus: 409, code: "invalid_params", message: "Lease mode and target are immutable.")
        }
        return lease
    }

    /// Provider success is the commit point. A subsequent yield can cancel
    /// presentation, settling and post-observation, never undo that mutation.
    /// Waits have no committed side effect, so their interruption still throws.
    package func finishAction(
        context: AuthenticatedRequestContext, action: ComputerAction, started: Date,
        resolvedPoint: PixelPoint?, targetRef: String?, settle: SettleMode,
        extraDetails: [String: JSONValue] = [:],
        feedback: () async -> TimeInterval?, settleAction: () async throws -> Bool,
        postObservation: () async -> ObservationResult?,
        postScreenshot: () async -> InlineScreenshot? = { nil }
    ) async throws -> (receipt: ActionReceipt, presentedAt: TimeInterval?) {
        func check() throws {
            _ = try validateRequest(context)
            try Task.checkCancellation()
        }
        var presentedAt: TimeInterval?
        var settled = false
        var post: ObservationResult?
        var shot: InlineScreenshot?
        do {
            try check()
            presentedAt = await feedback()
            try check()
            if settle != .none {
                settled = try await settleAction()
                try check()
            }
            post = await postObservation()
            shot = await postScreenshot()
        } catch {
            guard error is LeaseError || error is CancellationError else { throw error }
            switch action {
            case .wait, .waitUntil: throw error
            default: break // Acknowledge the effect; the next step must validate its own lease.
            }
        }
        let receipt = ActionReceipt(
            actionKind: action.kind, observationId: action.observationId,
            elapsedMs: max(0, Date().timeIntervalSince(started) * 1000),
            resolvedPoint: resolvedPoint, targetRef: targetRef, settled: settled,
            settleMode: settle.rawValue,
            newObservationId: post?.observationId ?? shot?.observationId,
            postObservation: post,
            screenshot: shot,
            screenshotUnchanged: shot?.unchanged == true ? true : nil,
            extraDetails: extraDetails
        )
        return (receipt, presentedAt)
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

    /// The closures must only post prepared events, never query AX or reenter this manager.
    /// When `discardKeyIdentity` is non-nil, the matching held-input emergency release is removed
    /// atomically AFTER `post()` succeeds while still holding `lock` — so a failed or refused
    /// `postGlobalInput` NEVER drops a stuck button's emergency release, and a successful release
    /// cannot race an interrupt to double-fire.
    @discardableResult
    public func postGlobalInput(
        lease: LeaseInfo,
        keyIdentity: String? = nil,
        discardKeyIdentity: String? = nil,
        post: () -> Void,
        release: (() -> Void)? = nil
    ) throws -> UUID? {
        lock.lock()
        defer { lock.unlock() }
        if let reason = interruptedLeaseIDs[lease.leaseId] { throw LeaseError.userInterrupted(reason: reason) }
        guard let active, active.mode == .input, active.leaseId == lease.leaseId,
              active.sessionId == lease.sessionId, active.workerId == lease.workerId, clock() < active.expiresAt
        else { throw LeaseError.leaseInvalidOrExpired(leaseId: lease.leaseId) }
        post()
        if let discardKeyIdentity {
            let canonical = discardKeyIdentity.lowercased()
            if let index = held.lastIndex(where: { $0.leaseID == active.leaseId && $0.keyIdentity == canonical }) {
                held.remove(at: index)
            }
        }
        guard let release else { return nil }
        let id = UUID()
        held.append((id, active.leaseId, keyIdentity?.lowercased(), release))
        return id
    }

    public func finishInput(_ id: UUID?) {
        lock.lock()
        defer { lock.unlock() }
        if let id, let index = held.lastIndex(where: { $0.id == id }) {
            held.remove(at: index).release()
        }
    }

    /// Releases the most recent held key matching `keyIdentity` on `leaseId` in LIFO order.
    @discardableResult
    public func releaseHeldKey(leaseId: String, keyIdentity: String) -> Bool {
        let canonical = keyIdentity.lowercased()
        lock.lock()
        defer { lock.unlock() }
        guard let index = held.lastIndex(where: { $0.leaseID == leaseId && $0.keyIdentity == canonical }) else {
            return false
        }
        held.remove(at: index).release()
        return true
    }

    /// Removes the most recent held-input entry matching `keyIdentity` on `leaseId` WITHOUT
    /// invoking its fallback release closure (used when `mouse_up` explicitly posts a fresh
    /// release event at its own target coordinates).
    @discardableResult
    public func discardHeldKey(leaseId: String, keyIdentity: String) -> Bool {
        let canonical = keyIdentity.lowercased()
        lock.lock()
        defer { lock.unlock() }
        guard let index = held.lastIndex(where: { $0.leaseID == leaseId && $0.keyIdentity == canonical }) else {
            return false
        }
        held.remove(at: index)
        return true
    }

    /// Inspects canonical identities of currently held keys for deterministic tests & diagnostics.
    public func heldKeyIdentities(leaseId: String? = nil) -> [String] {
        lock.lock()
        defer { lock.unlock() }
        return held.compactMap { entry in
            guard leaseId == nil || entry.leaseID == leaseId else { return nil }
            return entry.keyIdentity
        }
    }

    public func releaseHeldInputs(leaseId: String?) {
        lock.lock()
        defer { lock.unlock() }
        for index in held.indices.reversed() where leaseId == nil || held[index].leaseID == leaseId {
            held.remove(at: index).release()
        }
    }

    /// Immediately yields desktop control upon physical user mouse/keyboard input or emergency stop.
    /// Revokes the active lease, invokes teardown synchronously, and never auto-resumes.
    @discardableResult
    public func interruptByUser(
        reason: String = "Physical user input detected; desktop control yielded.",
        matchingLeaseId: String? = nil
    ) -> LeaseInfo? {
        var revoked: (LeaseInfo, RevocationCallback?)?
        lock.lock()
        // A HUD close is scoped: it must not interrupt another lease acquired after the
        // direct-UI ownership check. Global emergency stop still interrupts unconditionally.
        if let existing = active, matchingLeaseId == nil || existing.leaseId == matchingLeaseId {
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
                interrupted: true,
                cursorScope: existing.cursorScope,
                backgroundPID: existing.backgroundPID
            )
            revoked = (interruptedLease, onRevoke)
        }
        lock.unlock()

        if let (lease, callback) = revoked {
            releaseHeldInputs(leaseId: lease.leaseId)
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
                self.releaseHeldInputs(leaseId: expiredLease.leaseId)
                callback?(expiredLease, "expired")
            }
        }
        timer.resume()
        expiryTimer = timer
    }
}
