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
    /// Background leases conflict only on the same application, the same pinned window,
    /// or the same resolved process. One session/worker may hold several background leases
    /// on distinct targets, and app-level leases on distinct apps coexist.
    /// Never treat two `nil` window IDs as a collision across distinct apps.
    package func conflicts(with other: LeaseInfo) -> Bool {
        mode != .background || other.mode != .background ||
        other.target.appId.caseInsensitiveCompare(target.appId) == .orderedSame ||
        (target.windowId != nil && other.target.windowId == target.windowId) ||
        (backgroundPID != nil && other.backgroundPID == backgroundPID)
    }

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
    package func validateActions(
        _ actions: [ComputerAction],
        observations: AXDiffEngine?,
        requestedTarget: Target? = nil
    ) throws {
        if mode == .stream { throw LeaseError.leaseInvalidOrExpired(leaseId: leaseId) }
        let destination = try dispatchTarget(requestedTarget)
        for (index, action) in actions.enumerated() {
            let details: [String: JSONValue] = [
                "receipts": .array([]), "completed": .integer(0), "failed_index": .integer(index),
                "remaining": .integer(actions.count),
            ]
            if mode == .input {
                guard case let .axAction(id, ref, operation, value) = action else { continue }
                if observations?.control(target: destination, ref: ref)?.menu != nil {
                    guard operation == .press else {
                        throw ComputerAPIError(
                            httpStatus: 403,
                            code: "unsupported",
                            message: "Visible application menus only support 'press'.",
                            details: details
                        )
                    }
                    guard value == nil else {
                        throw ComputerAPIError(
                            httpStatus: 400,
                            code: "invalid_params",
                            message: "Menu press does not accept a 'value'.",
                            details: details
                        )
                    }
                    // A request header cannot widen an existing app-scoped grant.
                    guard cursorScope == .desktop else {
                        throw ComputerAPIError(
                            httpStatus: 409,
                            code: "menu_requires_foreground_input",
                            message: "Application menu clicks require a foreground desktop input lease.",
                            retryable: true,
                            details: details
                        )
                    }
                    guard observations?.menuControl(target: destination, observationId: id, ref: ref) != nil else {
                        throw ComputerAPIError(
                            httpStatus: 409,
                            code: "stale_ref",
                            message: "Observe the visible menu again.",
                            retryable: true,
                            details: details
                        )
                    }
                }
                continue
            }
            if case let .axAction(_, ref, _, _) = action,
               observations?.control(target: destination, ref: ref)?.menu != nil
            {
                throw ComputerAPIError(
                    httpStatus: 409,
                    code: "menu_requires_foreground_input",
                    message: "Application menu clicks require a foreground desktop input lease.",
                    retryable: true,
                    details: details
                )
            }
            guard let observationId = action.observationId,
                  let snapshot = observations?.backgroundSnapshot(target: target, observationId: observationId) else {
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

/// Foreground input and stream own the desktop exclusively. Semantic AX (`background`)
/// may run in parallel only on distinct, pinned applications. All mutations linearize
/// under one lock; synchronous teardown runs after unlocking so callbacks can inspect
/// surviving leases.
public final class LeaseManager: @unchecked Sendable {
    public static let defaultInputTTLSeconds = 30
    public static let defaultStreamTTLSeconds = 60
    public static let minTTLSeconds = 5
    public static let maxTTLSeconds = 300

    public typealias Clock = @Sendable () -> Double
    public typealias RevocationCallback = @Sendable (LeaseInfo, String) -> Void

    private let lock = NSLock()
    private let clock: Clock
    private var active: [String: LeaseInfo] = [:]
    private var interruptedLeaseIDs: [String: String] = [:]
    private var interruptedOrder: [String] = []
    private var onRevoke: RevocationCallback?
    // Only paired synthetic downs create a release obligation. Serialize the final
    // validity check, post and registration against revoke; both ordinary defer and
    // emergency cleanup consume the same entry exactly once, in reverse order.
    private var held: [(id: UUID, leaseID: String, keyIdentity: String?, release: () -> Void)] = []
    private var timers: [String: DispatchSourceTimer] = [:]
    private let timerQueue = DispatchQueue(label: "com.local-operator.computer.lease-timer")

    public init(clock: @escaping Clock = { Date().timeIntervalSince1970 }) {
        self.clock = clock
    }

    deinit {
        lock.lock()
        for timer in timers.values { timer.cancel() }
        timers.removeAll()
        lock.unlock()
    }

    /// Registers a synchronous teardown callback invoked whenever a lease expires,
    /// is explicitly released, or is revoked by user interruption.
    public func setRevocationHandler(_ handler: @escaping RevocationCallback) {
        lock.lock()
        self.onRevoke = handler
        lock.unlock()
    }

    /// Expiry is checked on every request, not just when the timer queue runs.
    /// Even a rejected request must perform all pending teardown before returning.
    private func withLiveLeases<T>(_ body: (Double) throws -> T) rethrows -> T {
        lock.lock()
        let now = clock()
        let expired = active.values.filter { now >= $0.expiresAt }
        let callback = onRevoke
        for lease in expired { removeLocked(lease) }
        defer {
            lock.unlock()
            for lease in expired { callback?(lease, "expired") }
        }
        return try body(now)
    }

    private func removeLocked(_ lease: LeaseInfo) {
        active.removeValue(forKey: lease.leaseId)
        timers.removeValue(forKey: lease.leaseId)?.cancel()
        // A new writer must never inherit held inputs, even briefly.
        for index in held.indices.reversed() where held[index].leaseID == lease.leaseId {
            held.remove(at: index).release()
        }
    }

    /// Unscoped queries are only an occupancy signal, not an authorization check.
    public func currentLease() -> LeaseInfo? {
        withLiveLeases { _ in active.values.first }
    }

    /// Returns the caller's own active lease (matching session + worker) without ever
    /// exposing another client's lease or returning a synthetic busy placeholder.
    package func activeLease(for context: AuthenticatedRequestContext) -> LeaseInfo? {
        withLiveLeases { _ in
            active.values.first(where: { $0.sessionId == context.sessionId && $0.workerId == context.workerId })
        }
    }

    /// `proto:1` status has a single nullable slot. Preserve the busy signal for
    /// older clients without leaking another client's session or lease identity.
    package func statusLease(for context: AuthenticatedRequestContext) -> LeaseInfo? {
        withLiveLeases { _ in
            if let own = active.values.first(where: { $0.sessionId == context.sessionId && $0.workerId == context.workerId }) {
                return own
            }
            guard let other = active.values.first else { return nil }
            return LeaseInfo(
                leaseId: "busy",
                mode: other.mode,
                sessionId: "busy",
                turnId: nil,
                workerId: nil,
                target: Target(appId: "busy"),
                acquiredAt: other.acquiredAt,
                expiresAt: other.expiresAt
            )
        }
    }

    /// Acquires a desktop or pinned concurrent background lease.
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

        return try withLiveLeases { now in
            let created = LeaseInfo(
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
            if let conflict = active.values.first(where: created.conflicts) {
                throw LeaseError.desktopBusy(holder: conflict, expiresInSeconds: max(0.0, conflict.expiresAt - now))
            }
            installLocked(created, now: now)
            return created
        }
    }

    private func lookupLocked(
        _ leaseId: String?,
        sessionId: String,
        requiredMode: LeaseMode? = nil
    ) throws -> LeaseInfo {
        guard let leaseId, !leaseId.isEmpty else { throw LeaseError.leaseRequired }
        if let reason = interruptedLeaseIDs[leaseId] { throw LeaseError.userInterrupted(reason: reason) }
        guard let existing = active[leaseId], requiredMode == nil || existing.mode == requiredMode else {
            throw LeaseError.leaseInvalidOrExpired(leaseId: leaseId)
        }
        guard existing.sessionId == sessionId else {
            throw LeaseError.leaseOwnerMismatch(expectedSession: existing.sessionId, actualSession: sessionId)
        }
        return existing
    }

    /// Renews an existing active lease held by the same session.
    public func renew(
        leaseId: String?,
        sessionId: String,
        ttlSeconds: Int?
    ) throws -> LeaseInfo {
        try withLiveLeases { now in
            let existing = try lookupLocked(leaseId, sessionId: sessionId)
            let defaultTTL = (existing.mode == .stream) ? Self.defaultStreamTTLSeconds : Self.defaultInputTTLSeconds
            let ttl = ttlSeconds ?? defaultTTL
            guard ttl >= Self.minTTLSeconds, ttl <= Self.maxTTLSeconds else {
                throw LeaseError.invalidTTL(requested: ttl, min: Self.minTTLSeconds, max: Self.maxTTLSeconds)
            }
            let renewed = LeaseInfo(
                leaseId: existing.leaseId,
                mode: existing.mode,
                sessionId: sessionId,
                turnId: existing.turnId,
                workerId: existing.workerId,
                target: existing.target,
                acquiredAt: existing.acquiredAt,
                expiresAt: now + Double(ttl),
                interrupted: false,
                cursorScope: existing.cursorScope,
                backgroundPID: existing.backgroundPID
            )
            installLocked(renewed, now: now)
            return renewed
        }
    }

    /// Releases an active lease cleanly and invokes the teardown callback before returning.
    @discardableResult
    public func release(leaseId: String?, sessionId: String) throws -> LeaseInfo {
        let (lease, callback) = try withLiveLeases { _ in
            let lease = try lookupLocked(leaseId, sessionId: sessionId)
            removeLocked(lease)
            return (lease, onRevoke)
        }
        callback?(lease, "released")
        return lease
    }

    /// Verifies that a caller holds a valid, unexpired, non-interrupted lease.
    public func validate(
        leaseId: String?,
        sessionId: String,
        requiredMode: LeaseMode? = nil
    ) throws -> LeaseInfo {
        try withLiveLeases { _ in try lookupLocked(leaseId, sessionId: sessionId, requiredMode: requiredMode) }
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
        postScreenshot: (String?) async -> InlineScreenshot? = { _ in nil }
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
            shot = await postScreenshot(post?.observationId)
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
            screenshot: shot?.wireFrame,
            frameId: shot?.frameId,
            screenshotUnchanged: shot.map { $0.unchanged == true },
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
        guard let existing = active[leaseId],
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
        guard let active = active[lease.leaseId], active.mode == .input,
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

    /// Which leases a user stop revokes.
    ///
    /// Only `.global` - the explicit command-period emergency hotkey and service shutdown -
    /// may revoke every session's leases. A default stop yields foreground desktop ownership
    /// (`.foreground`) or one session's / one lease's grants; another session's background
    /// semantic lease is neither revoked nor recorded as interrupted, so its lease id stays usable.
    public enum InterruptScope: Sendable, Equatable {
        case global
        case session(String)
        case lease(String)
        case foreground
    }

    /// Immediately yields desktop control for the stop's scope and drains held inputs under
    /// lock before firing teardown callbacks. Scope resolution: explicit `scope`, else the
    /// `matchingLeaseId`, else the caller's `sessionId`, else foreground-only (input/stream)
    /// so a bare default stop never touches another session's background lease.
    @discardableResult
    public func interruptByUser(
        reason: String = "Physical user input detected; desktop control yielded.",
        matchingLeaseId: String? = nil,
        sessionId: String? = nil,
        scope: InterruptScope? = nil
    ) -> LeaseInfo? {
        let resolvedScope: InterruptScope = scope ?? {
            if let matchingLeaseId { return .lease(matchingLeaseId) }
            if let sessionId { return .session(sessionId) }
            return .foreground
        }()
        lock.lock()
        // Remove every matching grant and release its held inputs before the first
        // callback: a user stop is a single barrier even if stream teardown takes time.
        let callback = onRevoke
        let matches = active.values.filter { existing in
            switch resolvedScope {
            case .global: return true
            case .lease(let id): return existing.leaseId == id
            case .session(let session): return existing.sessionId == session
            case .foreground: return existing.mode != .background
            }
        }
        let revoked = matches.map { existing in
            removeLocked(existing)
            interruptedLeaseIDs[existing.leaseId] = reason
            interruptedOrder.append(existing.leaseId)
            while interruptedOrder.count > 128 {
                let oldest = interruptedOrder.removeFirst()
                interruptedLeaseIDs.removeValue(forKey: oldest)
            }
            return LeaseInfo(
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
        }
        lock.unlock()

        for lease in revoked {
            callback?(lease, "user_interrupted")
        }
        return revoked.first
    }

    /// Checks whether a specific lease was previously yielded due to physical user interruption.
    public func interruptionReason(for leaseId: String) -> String? {
        lock.lock()
        defer { lock.unlock() }
        return interruptedLeaseIDs[leaseId]
    }

    private func installLocked(_ lease: LeaseInfo, now: Double) {
        active[lease.leaseId] = lease
        let delay = max(0.05, lease.expiresAt - now)
        let timer = DispatchSource.makeTimerSource(queue: timerQueue)
        timer.schedule(deadline: .now() + delay)
        timer.setEventHandler { [weak self] in
            // A queued callback from a replaced timer cannot revoke a renewal.
            self?.withLiveLeases { _ in () }
        }
        timers.updateValue(timer, forKey: lease.leaseId)?.cancel()
        timer.resume()
    }
}
