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
/// claimed within `claimTimeoutMs` is dead: a late claim is refused. A visible Pill can
/// meter a bounded, memory-only prefix while waiting, but the claim and host enable
/// are required before either VAD sees it. Expiry drops it, never silently downgrades
/// Voice Lock to a local utterance. Both the press and claim pass through this lock.
public final class HostVoiceToggleRouter: @unchecked Sendable {
    /// How long main has to claim a request. Its long-poll wakes in under 25 ms, so two seconds
    /// only ever elapses when main is gone or wedged.
    public static let claimTimeoutMs: Double = 2_000
    public enum Decision: Equatable, Sendable {
        case local
        case requested(VoiceCaptureID)
    }

    private struct Pending {
        let id: VoiceCaptureID
        let createdAtMs: Double
        let stageAResume: Bool
        var claimed = false
    }

    private let lock = NSLock()
    private var hostRouted: Bool?
    private var pending: Pending?
    private var active: VoiceCaptureID?
    private var activeIsLivePress = false
    // An ended generation may receive its terminal card or flushed reply, never another start.
    private var ended: VoiceCaptureID?
    // Standalone starts carry a host-generated identity instead of a claim. Forgetting
    // it on dismissal would let a delayed mode change reopen that exact microphone.
    private var withdrawnStandalone: VoiceCaptureID?

    public init() {}

    public static func monotonicNowMs() -> Double {
        ProcessInfo.processInfo.systemUptime * 1_000
    }

    public var isHostRouted: Bool { lock.withLock { hostRouted == true } }
    public var hasHostDeclaration: Bool { lock.withLock { hostRouted != nil } }
    public var hasNoActiveOrPendingCapture: Bool {
        lock.withLock { active == nil && pending == nil && ended == nil }
    }

    /// Pin the route at the press, not at a later poll. This is a hint to recheck
    /// support, never authority to downgrade a failed Voice Lock probe.
    public func requestReason(for id: VoiceCaptureID) -> String? {
        lock.withLock { pending?.id == id && pending?.stageAResume == true ? "stage_a_resume" : nil }
    }

    public func setHostRouting(_ declared: Bool?) {
        guard let declared else { return }
        lock.withLock { hostRouted = declared }
    }

    /// True when `capture` originated from a live-routed mic press (`hostVoiceRouting == true`),
    /// as opposed to a deliberate Stage A resume (`hostVoiceRouting == false`).
    public func isLiveCapture(_ capture: VoiceCaptureID?) -> Bool {
        lock.withLock {
            guard let capture else { return false }
            if let current = pending, current.id == capture { return !current.stageAResume }
            if active == capture { return activeIsLivePress }
            return false
        }
    }

    /// A physical press supersedes any in-flight enable, even on the same HUD binding.
    public func beginEnable(bindingId: String, resuming: Bool = false, nowMs: Double = HostVoiceToggleRouter.monotonicNowMs()) -> Decision {
        lock.withLock {
            pending = nil
            active = nil
            activeIsLivePress = false
            ended = nil
            // Even Stage A needs main to re-arm a muted warm session. Use a claim instead
            // of a standalone unmute that could arrive after the HUD has been dismissed.
            guard hostRouted == true || (resuming && hostRouted != nil) else { return .local }
            let id = VoiceCaptureID(bindingId: bindingId, requestId: UUID().uuidString.lowercased(), generation: UUID().uuidString.lowercased())
            pending = Pending(id: id, createdAtMs: nowMs, stageAResume: hostRouted == false)
            return .requested(id)
        }
    }

    /// A local press needs a teardown identity too, but never a claim or a main-initiated
    /// start. Leave legacy hosts (no routing declaration) on their unscoped protocol.
    public func startLocal(bindingId: String, _ enable: (VoiceCaptureID?) throws -> Void) rethrows {
        try lock.withLock {
            // Darwin libuv hrtime and MONOTONIC_RAW both use mach_continuous_time. A host
            // command issued before this press must not adopt it via a delayed snapshot.
            let generation = String(clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW))
            let id = hostRouted == nil ? nil : VoiceCaptureID(bindingId: bindingId, requestId: nil, generation: generation)
            do {
                try enable(id)
                active = id
            } catch {
                ended = id
                throw error
            }
        }
    }

    /// Include a flushed generation so Hide can still dismiss a locally stopped Pill.
    public var localCapture: VoiceCaptureID? {
        lock.withLock {
            guard let id = active ?? ended, id.requestId == nil, id.standalone == nil else { return nil }
            return id
        }
    }

    /// Local-only preroll is revocable under the same lock as a claimed enable.
    /// No host access, stream subscription or VAD is allowed here.
    public func prepare(_ capture: VoiceCaptureID, input: () throws -> Void) rethrows {
        try lock.withLock {
            guard pending?.id == capture else { return }
            try input()
        }
    }

    public func isPending(_ capture: VoiceCaptureID) -> Bool {
        lock.withLock { pending?.id == capture }
    }

    /// Only a lost long-poll expires here. A successful claim keeps the same
    /// private prefix through host setup, up to the startup FIFO's budget.
    public func expireUnclaimed(_ id: VoiceCaptureID, nowMs: Double = HostVoiceToggleRouter.monotonicNowMs()) -> Bool {
        lock.withLock {
            guard let current = pending, current.id == id, !current.claimed,
                  nowMs - current.createdAtMs >= Self.claimTimeoutMs else { return false }
            pending = nil
            return true
        }
    }

    /// Revoke only the unadopted claim. A late deadline or failed start must not
    /// retire an adopted engine, a replacement press, or a different binding.
    public func retirePendingClaim(_ id: VoiceCaptureID) -> Bool {
        lock.withLock {
            guard pending?.id == id, pending?.claimed == true else { return false }
            pending = nil
            return true
        }
    }

    /// A typed ack is never a voice claim. Echo the complete identity only for this press.
    public func acknowledge(_ params: DirectAckParams, nowMs: Double = HostVoiceToggleRouter.monotonicNowMs()) -> DirectAckResult {
        lock.withLock {
            guard let id = params.voiceCapture, id.requestId == params.requestId, let current = pending, current.id == id else {
                return DirectAckResult(ok: false, requestId: params.requestId)
            }
            if !params.accepted || (!current.claimed && nowMs - current.createdAtMs > Self.claimTimeoutMs) {
                pending = nil
                return DirectAckResult(ok: !params.accepted, requestId: params.requestId)
            }
            pending?.claimed = true
            return DirectAckResult(requestId: params.requestId, voiceClaim: id)
        }
    }

    @discardableResult
    public func abandonPending(flush: Bool = false) -> VoiceCaptureID? {
        lock.withLock {
            let id = pending?.id ?? active
            if let retired = id ?? ended, retired.standalone == true { withdrawnStandalone = retired }
            pending = nil
            active = nil
            activeIsLivePress = false
            ended = flush ? id : nil
            return id
        }
    }

    /// Check and start in one critical section *after* AppKit boot. No dismissal may slip
    /// between a successful check and starting the audio engine. A claimed stream can also
    /// transition to Stage A on the same generation when the server explicitly requests it.
    public func start<T>(bindingId: String, capture: VoiceCaptureID?, _ enable: () throws -> T) throws -> T {
        try lock.withLock {
            let authorized: Bool
            if let capture {
                if capture.requestId != nil {
                    authorized = active == capture || (pending?.claimed == true && pending?.id == capture)
                } else {
                    // Explicit standalone main start; never consume a pending Pill request.
                    authorized = capture.standalone == true && pending == nil && active?.requestId == nil
                        && capture != ended && capture != withdrawnStandalone
                }
            } else {
                authorized = hostRouted != true && pending == nil && active == nil
            }
            guard authorized, capture == nil || capture?.bindingId == bindingId else {
                throw ComputerAPIError(
                    httpStatus: 409,
                    code: "stale_binding",
                    message: "Listening was cancelled for binding '\(bindingId)' before it started."
                )
            }
            let result = try enable()
            let wasPendingLive = pending?.id == capture && pending?.stageAResume == false
            if active != capture {
                activeIsLivePress = wasPendingLive
            } else if wasPendingLive {
                activeIsLivePress = true
            }
            pending = nil
            active = capture
            ended = nil
            return result
        }
    }

    /// The native input ended before the host could send its terminal cue. Keep only
    /// teardown ownership, not permission for a delayed mode change to restart capture.
    @discardableResult
    public func retireFailedInput(bindingId: String) -> VoiceCaptureID? {
        lock.withLock {
            guard let id = active ?? pending?.id ?? ended, id.bindingId == bindingId else { return nil }
            ended = id
            pending = nil
            active = nil
            activeIsLivePress = false
            return id
        }
    }

    /// A delayed HTTP disable cannot turn off a different capture, including on the same HUD.
    public func finish(bindingId: String, capture: VoiceCaptureID?, _ disable: () -> Void) -> Bool {
        lock.withLock {
            if let capture {
                guard capture.bindingId == bindingId,
                      active == capture || pending?.id == capture else { return false }
            } else if active != nil || pending != nil { return false }
            pending = nil
            active = nil
            activeIsLivePress = false
            ended = capture
            disable()
            return true
        }
    }

    /// An unscoped Hide sent while idle cannot dismiss a press that arrived in transit.
    public func permitsHide(_ capture: VoiceCaptureID?, bindingId: String) -> Bool {
        guard let capture else { return lock.withLock { active == nil && pending == nil } }
        return owns(capture, bindingId: bindingId, allowEnded: true, allowPending: true)
    }

    public func owns(_ capture: VoiceCaptureID?, bindingId: String, allowEnded: Bool = false, allowPending: Bool = false) -> Bool {
        lock.withLock {
            guard let capture else { return active == nil && pending == nil && ended == nil && hostRouted != true }
            return capture.bindingId == bindingId && (active == capture || (allowEnded && ended == capture) || (allowPending && pending?.id == capture))
        }
    }
}
