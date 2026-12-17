import Foundation

/// Decides, for one press of the Pill microphone button, whether the companion enables capture
/// itself (Stage A, the pre-Stage-B behaviour) or asks Electron main to start listening.
///
/// Why this exists: only main can open the Voice Lock live session (it holds the daemon token and
/// the live socket), and only main knows whether live mode is available. Before this router the
/// Pill always enabled capture locally with `streamMode: false`, so the one mic button users have
/// could never reach live mode. Main now declares `host_voice_routing` on its `/direct/events`
/// long-poll; while that declaration stands, a press becomes a `voice_toggle` request that main
/// must claim through `/direct/ack` before it starts anything.
///
/// The claim is what makes "never start an unintended mode" enforceable. A request main has not
/// claimed within `claimTimeoutMs` is dead: a late claim is answered `expired` and main starts
/// nothing, so the microphone cannot come on seconds after the user saw it stay off. The companion
/// is the single arbiter because both the press and the claim pass through this lock.
///
/// It deliberately does not fall back to local capture on timeout: with Voice Lock on, local
/// capture is a different mode from the one the user asked for.
public final class HostVoiceToggleRouter: @unchecked Sendable {
    /// How long main has to claim a request. Its long-poll wakes in under 25 ms, so two seconds
    /// only ever elapses when main is gone or wedged.
    public static let claimTimeoutMs: Double = 2_000
    /// How long a claimed request (or an abandoned binding) stays remembered. Covers main's
    /// 3 s daemon probe plus its 5 s socket-open bound; after it, a new press starts a new request.
    public static let startTimeoutMs: Double = 10_000

    public enum Decision: Equatable, Sendable {
        /// Main has not declared host routing: enable capture locally, exactly as before.
        case local
        /// Send main a `voice_toggle` event with this id; the microphone stays off until main enables it.
        case requested(requestId: String)
        /// An earlier press is still in flight; this press changes nothing.
        case alreadyPending
    }

    public enum Claim: Equatable, Sendable {
        case claimed
        case expired
        /// Not a voice toggle request at all (a typed-submit ack, for instance).
        case unknown
    }

    private struct Pending {
        let requestId: String
        let bindingId: String
        let createdAtMs: Double
        var claimedAtMs: Double?
    }

    private let lock = NSLock()
    private var hostRouted = false
    private var pending: Pending?
    private var expiredRequestIds: [String] = []
    private var abandonedBindings: [(bindingId: String, atMs: Double)] = []

    public init() {}

    public static func monotonicNowMs() -> Double {
        ProcessInfo.processInfo.systemUptime * 1_000
    }

    public var isHostRouted: Bool {
        lock.lock()
        defer { lock.unlock() }
        return hostRouted
    }

    /// Applies main's declaration from one `/direct/events` request. `nil` (an older main that does
    /// not send the field) leaves the last declaration in place.
    public func setHostRouting(_ declared: Bool?) {
        guard let declared else { return }
        lock.lock()
        hostRouted = declared
        lock.unlock()
    }

    /// Called when the user presses the mic to start listening.
    public func beginEnable(bindingId: String, nowMs: Double = HostVoiceToggleRouter.monotonicNowMs()) -> Decision {
        lock.lock()
        defer { lock.unlock() }
        guard hostRouted else {
            // Undeclared: nothing here may interfere with the local path.
            pending = nil
            return .local
        }
        if let current = pending {
            let age = nowMs - (current.claimedAtMs ?? current.createdAtMs)
            let bound = current.claimedAtMs == nil ? Self.claimTimeoutMs : Self.startTimeoutMs
            if age <= bound {
                return .alreadyPending
            }
            rememberExpired(current.requestId)
        }
        // A fresh press on this binding supersedes any earlier abandonment of it.
        abandonedBindings.removeAll { $0.bindingId == bindingId }
        let requestId = UUID().uuidString.lowercased()
        pending = Pending(requestId: requestId, bindingId: bindingId, createdAtMs: nowMs, claimedAtMs: nil)
        return .requested(requestId: requestId)
    }

    /// Called from `/direct/ack`. Main may start listening only on `.claimed`.
    public func claim(requestId: String, nowMs: Double = HostVoiceToggleRouter.monotonicNowMs()) -> Claim {
        lock.lock()
        defer { lock.unlock() }
        if let current = pending, current.requestId == requestId {
            if current.claimedAtMs != nil {
                return .claimed
            }
            if nowMs - current.createdAtMs > Self.claimTimeoutMs {
                pending = nil
                rememberExpired(requestId)
                return .expired
            }
            pending?.claimedAtMs = nowMs
            return .claimed
        }
        return expiredRequestIds.contains(requestId) ? .expired : .unknown
    }

    /// Main answered that it will not start anything for this request (no backend, for example).
    /// Returns `true` when the id named a voice toggle request.
    public func release(requestId: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if pending?.requestId == requestId {
            pending = nil
            return true
        }
        return expiredRequestIds.contains(requestId)
    }

    /// The user dismissed the HUD or pressed Esc/Stop while a request was in flight. Main may
    /// already have claimed it, so the binding is remembered and its late enable is refused.
    public func abandonPending(nowMs: Double = HostVoiceToggleRouter.monotonicNowMs()) {
        lock.lock()
        defer { lock.unlock() }
        guard let current = pending else { return }
        pending = nil
        rememberExpired(current.requestId)
        abandonedBindings.append((bindingId: current.bindingId, atMs: nowMs))
        if abandonedBindings.count > 8 {
            abandonedBindings.removeFirst(abandonedBindings.count - 8)
        }
    }

    /// Called when main asks the companion to start capture (`/voice/toggle` enable or
    /// `/voice/stream`). Returns `false` for a binding the user abandoned moments ago.
    public func admitHostEnable(bindingId: String, nowMs: Double = HostVoiceToggleRouter.monotonicNowMs()) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        abandonedBindings.removeAll { nowMs - $0.atMs > Self.startTimeoutMs }
        if abandonedBindings.contains(where: { $0.bindingId == bindingId }) {
            return false
        }
        if pending?.bindingId == bindingId {
            pending = nil
        }
        return true
    }

    private func rememberExpired(_ requestId: String) {
        expiredRequestIds.append(requestId)
        if expiredRequestIds.count > 8 {
            expiredRequestIds.removeFirst(expiredRequestIds.count - 8)
        }
    }
}
