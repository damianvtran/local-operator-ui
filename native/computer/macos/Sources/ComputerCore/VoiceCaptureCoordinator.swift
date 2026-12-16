import Foundation

/// Opaque handle representing a live audio input engine owned by `VoiceCaptureCoordinator`.
public protocol VoiceAudioEngineHandle: AnyObject, Sendable {
    func stop()
}

/// Cancellable scheduled timer token returned by `VoiceCaptureClock`.
public protocol VoiceCaptureCancellable: Sendable {
    func cancel()
}

/// Injectable monotonic clock & timer scheduler so `VoiceCaptureCoordinator`
/// watchdog deadlines and auto-cap expiries are 100% deterministic in tests.
public protocol VoiceCaptureClock: Sendable {
    func nowMs() -> Int64
    func scheduleAfter(milliseconds: Int, _ work: @escaping @Sendable () -> Void) -> any VoiceCaptureCancellable
    func dispatchAsync(_ work: @escaping @Sendable () -> Void)
}

/// Hardware/permission abstraction injected by `VoiceCaptureManager` (live AVAudioEngine)
/// or by deterministic unit tests in `ComputerCoreTests`.
public protocol VoiceCaptureBackend: Sendable {
    func microphonePermissionState() -> PermissionState
    func startAudioEngine(onPCM: @escaping @Sendable (UnsafeBufferPointer<Int16>) -> Void) throws -> any VoiceAudioEngineHandle
}

private final class DispatchWorkItemCancellable: VoiceCaptureCancellable, @unchecked Sendable {
    private let item: DispatchWorkItem

    init(_ item: DispatchWorkItem) {
        self.item = item
    }

    func cancel() {
        item.cancel()
    }
}

/// Default production clock backed by `ProcessInfo.systemUptime` and a serial teardown queue.
public final class SystemVoiceCaptureClock: VoiceCaptureClock, @unchecked Sendable {
    private let queue: DispatchQueue

    public init(label: String = "com.local-operator.computer.voice-teardown") {
        self.queue = DispatchQueue(label: label, qos: .userInitiated)
    }

    public func nowMs() -> Int64 {
        Int64((ProcessInfo.processInfo.systemUptime * 1000.0).rounded())
    }

    public func scheduleAfter(milliseconds: Int, _ work: @escaping @Sendable () -> Void) -> any VoiceCaptureCancellable {
        let item = DispatchWorkItem(block: work)
        let delayMs = max(0, milliseconds)
        queue.asyncAfter(deadline: .now() + .milliseconds(delayMs), execute: item)
        return DispatchWorkItemCancellable(item)
    }

    public func dispatchAsync(_ work: @escaping @Sendable () -> Void) {
        queue.async(execute: work)
    }
}

/// Deterministic, AVFoundation-free lifecycle coordinator for Continuous Listening
/// and bounded memory-only calibration sample capture (`POST /voice/sample`).
///
/// Extracted into `ComputerCore` so `VoiceCaptureManager` (live `AVAudioEngine` +
/// `AUVoiceIO`) and `ComputerCoreTests` execute the exact same locking, ownership,
/// watchdog-deadline, stale-cancel, and conflict-rejection state machine.
///
/// Key invariants (R3):
/// 1. **Stale cancel isolation**: `cancelSampleCapture(sampleId: oldId)` when a newer
///    capture `newId` is active is 100% side-effect free — never cancels `newId`'s
///    watchdog timer, stops its engine, or resets VAD.
/// 2. **Strict watchdog & engine binding**: Each calibration capture's watchdog timer
///    is bound to its exact `sampleId` and wall-clock deadline (`startedAt + clampedMs`),
///    force-stopping cleanly even on a stalled audio tap, and generation-gating engine
///    installation so a cancel/disable racing `startAudioEngine` tears down immediately.
/// 3. **Calibration conflict protection**: Calling `enable(bindingId:)` while a
///    calibration sample capture is active rejects cleanly with `409 calibration_in_progress`
///    without discarding the active sample or routing calibration speech to chat.
public final class VoiceCaptureCoordinator: @unchecked Sendable {
    public struct Utterance: Sendable {
        public let bindingId: String
        public let wavData: Data
        public let durationSeconds: Double
        public let peakRMS: Float
        public let metrics: VoiceLatencyMetrics

        public init(
            bindingId: String,
            wavData: Data,
            durationSeconds: Double,
            peakRMS: Float,
            metrics: VoiceLatencyMetrics
        ) {
            self.bindingId = bindingId
            self.wavData = wavData
            self.durationSeconds = durationSeconds
            self.peakRMS = peakRMS
            self.metrics = metrics
        }
    }

    public typealias SpeechStateCallback = @Sendable (_ speechDetected: Bool) -> Void
    public typealias SpeechOnsetCallback = @Sendable (_ bindingId: String, _ onsetDetectMs: Double) -> Void
    public typealias BargeInCallback = @Sendable () -> Void
    public typealias UtteranceCallback = @Sendable (Utterance) -> Void

    public static let completedSampleExpiryMs: Int = 30_000

    private let backend: any VoiceCaptureBackend
    private let clock: any VoiceCaptureClock
    private let targetSampleRate: Int
    private let vadEngine: VoiceVADEngine

    private let lock = NSLock()
    private var engineHandle: (any VoiceAudioEngineHandle)?
    private var engineGeneration: UInt64 = 0
    private var enabled = false
    private var activeBindingId: String?
    private var isSpeakingPlayback = false

    // Bounded memory-only single-clip calibration sample state (`POST /voice/sample`).
    private var activeSample: VoiceSampleAccumulator?
    private var activeSampleDeadlineMs: Int64 = 0
    private var activeSampleWatchdog: (sampleId: String, handle: any VoiceCaptureCancellable)?
    private var completedSample: VoiceSampleAccumulator?
    private var completedSampleExpiry: (sampleId: String, handle: any VoiceCaptureCancellable)?

    private var onSpeechStateChanged: SpeechStateCallback?
    private var onSpeechOnset: SpeechOnsetCallback?
    private var onBargeIn: BargeInCallback?
    private var onUtterance: UtteranceCallback?

    public init(
        backend: any VoiceCaptureBackend,
        clock: any VoiceCaptureClock = SystemVoiceCaptureClock(),
        targetSampleRate: Int = 16_000,
        vadEngine: VoiceVADEngine = VoiceVADEngine()
    ) {
        self.backend = backend
        self.clock = clock
        self.targetSampleRate = targetSampleRate
        self.vadEngine = vadEngine
    }

    deinit {
        disable()
    }

    public func setCallbacks(
        onSpeechStateChanged: @escaping SpeechStateCallback,
        onSpeechOnset: SpeechOnsetCallback? = nil,
        onBargeIn: @escaping BargeInCallback,
        onUtterance: @escaping UtteranceCallback
    ) {
        lock.lock()
        self.onSpeechStateChanged = onSpeechStateChanged
        self.onSpeechOnset = onSpeechOnset
        self.onBargeIn = onBargeIn
        self.onUtterance = onUtterance
        lock.unlock()
    }

    public func microphonePermissionState() -> PermissionState {
        backend.microphonePermissionState()
    }

    public var isListening: Bool {
        lock.lock()
        defer { lock.unlock() }
        return enabled && engineHandle != nil
    }

    public var activeSampleId: String? {
        lock.lock()
        defer { lock.unlock() }
        return activeSample?.sampleId
    }

    public var completedSampleId: String? {
        lock.lock()
        defer { lock.unlock() }
        return completedSample?.sampleId
    }

    public var hasRunningEngine: Bool {
        lock.lock()
        defer { lock.unlock() }
        return engineHandle != nil
    }

    public func setPlaybackSpeaking(_ speaking: Bool) {
        lock.lock()
        isSpeakingPlayback = speaking
        lock.unlock()
    }

    /// Enables continuous listening for `bindingId`.
    /// Rejects cleanly with `409 calibration_in_progress` if a calibration sample capture is active.
    public func enable(bindingId: String) throws {
        try requireMicrophonePermission("Microphone permission is required before enabling continuous listening.")

        let startGen: UInt64
        lock.lock()
        if activeSample != nil {
            lock.unlock()
            throw ComputerAPIError(
                httpStatus: 409,
                code: "calibration_in_progress",
                message: "Cannot enable continuous listening while a calibration sample capture is in progress."
            )
        }
        if enabled, engineHandle != nil {
            var wasInSpeech = false
            var stateCb: SpeechStateCallback?
            if activeBindingId != bindingId {
                let (_, previousInSpeech) = vadEngine.transitionBinding(to: bindingId)
                wasInSpeech = previousInSpeech
                stateCb = onSpeechStateChanged
                activeBindingId = bindingId
            }
            lock.unlock()
            if wasInSpeech {
                stateCb?(false)
            }
            return
        }
        engineGeneration &+= 1
        startGen = engineGeneration
        lock.unlock()

        let handle = try backend.startAudioEngine { [weak self] pcm in
            self?.ingestPCM(pcm)
        }

        lock.lock()
        if activeSample != nil {
            lock.unlock()
            handle.stop()
            throw ComputerAPIError(
                httpStatus: 409,
                code: "calibration_in_progress",
                message: "Cannot enable continuous listening while a calibration sample capture is in progress."
            )
        }
        if engineGeneration != startGen {
            // Disabled or superseded while engine was starting — tear down immediately so mic never leaks.
            lock.unlock()
            handle.stop()
            return
        }
        vadEngine.reset()
        vadEngine.transitionBinding(to: bindingId)
        engineHandle = handle
        enabled = true
        activeBindingId = bindingId
        lock.unlock()
    }

    /// Starts a bounded, memory-only 16 kHz mono PCM16 calibration capture (`POST /voice/sample`).
    public func startSampleCapture(
        maxDurationMs: Int = VoiceSampleParams.defaultMaxDurationMs,
        sampleId overrideSampleId: String? = nil
    ) throws -> VoiceSampleResult {
        try requireMicrophonePermission("Microphone permission is required before capturing a calibration sample.")

        let clampedMs = max(VoiceSampleParams.minMaxDurationMs, min(VoiceSampleParams.maxMaxDurationMs, maxDurationMs))
        let sampleId = overrideSampleId ?? UUID().uuidString.lowercased()
        let startedAtMs = clock.nowMs()
        let deadlineMs = startedAtMs + Int64(clampedMs)
        let accumulator = VoiceSampleAccumulator(
            sampleId: sampleId,
            sampleRate: targetSampleRate,
            maxDurationMs: clampedMs
        )

        var wasInSpeech = false
        var stateCb: SpeechStateCallback?
        var needsEngineStart = false
        var startGen: UInt64 = 0

        lock.lock()
        // Replace any stale sample capture so a crashed renderer can never wedge the mic.
        activeSampleWatchdog?.handle.cancel()
        activeSampleWatchdog = nil
        completedSampleExpiry?.handle.cancel()
        completedSampleExpiry = nil
        completedSample = nil
        activeSample = accumulator
        activeSampleDeadlineMs = deadlineMs

        if enabled, engineHandle != nil {
            // Pause continuous-listening VAD dispatch and flush partial speech so zero calibration audio leaks.
            wasInSpeech = vadEngine.isInSpeech
            vadEngine.reset(resetNoiseFloor: false)
            stateCb = onSpeechStateChanged
            needsEngineStart = false
        } else if engineHandle == nil {
            needsEngineStart = true
            engineGeneration &+= 1
            startGen = engineGeneration
        }
        lock.unlock()

        if wasInSpeech {
            stateCb?(false)
        }

        if needsEngineStart {
            let newHandle: any VoiceAudioEngineHandle
            do {
                newHandle = try backend.startAudioEngine { [weak self] pcm in
                    self?.ingestPCM(pcm)
                }
            } catch {
                lock.lock()
                if activeSample?.sampleId == sampleId {
                    activeSample = nil
                    if activeSampleWatchdog?.sampleId == sampleId {
                        activeSampleWatchdog?.handle.cancel()
                        activeSampleWatchdog = nil
                    }
                }
                lock.unlock()
                throw error
            }

            lock.lock()
            guard activeSample?.sampleId == sampleId, engineGeneration == startGen else {
                // Cancelled, disabled, or superseded during startup — stop immediately so mic never leaks.
                lock.unlock()
                newHandle.stop()
                return VoiceSampleResult(recording: false, sampleId: sampleId, cancelled: true)
            }
            engineHandle = newHandle
            lock.unlock()
        }

        // Bind safety watchdog strictly to this capture's sampleId and exact wall-clock deadline (`startedAt + clampedMs`).
        let remainingMs = Int(max(0, deadlineMs - clock.nowMs()))
        var autoCapImmediately = false
        lock.lock()
        if activeSample?.sampleId == sampleId {
            if remainingMs == 0 {
                autoCapImmediately = true
            } else {
                let watchdog = clock.scheduleAfter(milliseconds: remainingMs) { [weak self] in
                    self?.finishSampleOnAutoCap(sampleId: sampleId)
                }
                activeSampleWatchdog = (sampleId: sampleId, handle: watchdog)
            }
        }
        lock.unlock()

        if autoCapImmediately {
            finishSampleOnAutoCap(sampleId: sampleId)
        }

        return VoiceSampleResult(recording: true, sampleId: sampleId)
    }

    /// Stops an active (or auto-capped) calibration capture, returning base64 16 kHz PCM16 WAV
    /// from memory and restoring the exact prior listening/engine state.
    public func stopSampleCapture(sampleId: String? = nil) throws -> VoiceSampleResult {
        var finished: VoiceSampleAccumulator?
        var engineToStop: (any VoiceAudioEngineHandle)?

        lock.lock()
        if let active = activeSample {
            if let requested = sampleId, requested != active.sampleId {
                lock.unlock()
                throw ComputerAPIError(
                    httpStatus: 409,
                    code: "sample_id_mismatch",
                    message: "Requested sample_id does not match the active calibration capture."
                )
            }
            finished = active
            activeSample = nil
            if activeSampleWatchdog?.sampleId == active.sampleId {
                activeSampleWatchdog?.handle.cancel()
                activeSampleWatchdog = nil
            }
            if enabled {
                vadEngine.reset(resetNoiseFloor: false)
            } else {
                engineGeneration &+= 1
                engineToStop = engineHandle
                engineHandle = nil
            }
        } else if let completed = completedSample {
            if let requested = sampleId, requested != completed.sampleId {
                lock.unlock()
                throw ComputerAPIError(
                    httpStatus: 409,
                    code: "sample_id_mismatch",
                    message: "Requested sample_id does not match the completed calibration capture."
                )
            }
            finished = completed
            completedSample = nil
            if completedSampleExpiry?.sampleId == completed.sampleId {
                completedSampleExpiry?.handle.cancel()
                completedSampleExpiry = nil
            }
        } else {
            lock.unlock()
            throw ComputerAPIError(
                httpStatus: 409,
                code: "no_active_sample",
                message: "No calibration sample capture is currently active."
            )
        }
        lock.unlock()

        engineToStop?.stop()

        guard let clip = finished else {
            throw ComputerAPIError(httpStatus: 409, code: "no_active_sample", message: "Calibration sample clip was empty.")
        }
        return clip.toCompletedResult()
    }

    /// Cancels an active or completed calibration capture matching `sampleId` (or any capture when `sampleId == nil`).
    ///
    /// A stale `sampleId` that does not match the active capture is strictly side-effect free:
    /// it never cancels the active capture's watchdog timer, audio engine, or VAD state.
    public func cancelSampleCapture(sampleId: String? = nil) -> VoiceSampleResult {
        var cancelledId = sampleId
        var engineToStop: (any VoiceAudioEngineHandle)?

        lock.lock()
        let matchesActive = activeSample != nil && (sampleId == nil || sampleId == activeSample?.sampleId)
        let matchesCompleted = completedSample != nil && (sampleId == nil || sampleId == completedSample?.sampleId)

        guard matchesActive || matchesCompleted else {
            lock.unlock()
            return VoiceSampleResult(recording: false, sampleId: sampleId, cancelled: true)
        }

        if matchesCompleted, let completed = completedSample {
            cancelledId = cancelledId ?? completed.sampleId
            completedSample = nil
            if completedSampleExpiry?.sampleId == completed.sampleId {
                completedSampleExpiry?.handle.cancel()
                completedSampleExpiry = nil
            }
        }

        if matchesActive, let active = activeSample {
            cancelledId = active.sampleId
            activeSample = nil
            if activeSampleWatchdog?.sampleId == active.sampleId {
                activeSampleWatchdog?.handle.cancel()
                activeSampleWatchdog = nil
            }
            if enabled {
                vadEngine.reset(resetNoiseFloor: false)
            } else {
                engineGeneration &+= 1
                engineToStop = engineHandle
                engineHandle = nil
            }
        }
        lock.unlock()

        engineToStop?.stop()

        return VoiceSampleResult(recording: false, sampleId: cancelledId, cancelled: true)
    }

    /// Immediately stops audio capture, cancels any active/completed sample and watchdogs,
    /// and tears down the audio engine.
    public func disable() {
        lock.lock()
        engineGeneration &+= 1
        let handle = engineHandle
        engineHandle = nil
        let wasInSpeech = vadEngine.isInSpeech
        enabled = false
        activeBindingId = nil
        activeSample = nil
        completedSample = nil
        activeSampleWatchdog?.handle.cancel()
        activeSampleWatchdog = nil
        completedSampleExpiry?.handle.cancel()
        completedSampleExpiry = nil
        vadEngine.reset()
        vadEngine.clearBinding()
        let stateCb = onSpeechStateChanged
        lock.unlock()

        handle?.stop()
        if wasInSpeech {
            stateCb?(false)
        }
    }

    /// Ingests converted 16 kHz mono PCM16 samples from the audio tap (or test harness).
    public func ingestPCM(_ samples: [Int16]) {
        samples.withUnsafeBufferPointer { ingestPCM($0) }
    }

    public func ingestPCM(_ buffer: UnsafeBufferPointer<Int16>) {
        guard !buffer.isEmpty else { return }

        var triggerBargeIn = false
        var onsetEvents: [(bindingId: String, onsetDetectMs: Double)] = []
        var speechTransitions: [Bool] = []
        var completedUtterances: [Utterance] = []
        var stateCb: SpeechStateCallback?
        var onsetCb: SpeechOnsetCallback?
        var bargeInCb: BargeInCallback?
        var utteranceCb: UtteranceCallback?
        var autoCapSampleId: String?

        lock.lock()
        if activeSample != nil {
            let hitCap = activeSample?.append(buffer) ?? false
            if hitCap {
                autoCapSampleId = activeSample?.sampleId
            }
            lock.unlock()
            if let cappedId = autoCapSampleId {
                clock.dispatchAsync { [weak self] in
                    self?.finishSampleOnAutoCap(sampleId: cappedId)
                }
            }
            return
        }

        guard enabled, let activeBinding = activeBindingId else {
            lock.unlock()
            return
        }
        stateCb = onSpeechStateChanged
        onsetCb = onSpeechOnset
        bargeInCb = onBargeIn
        utteranceCb = onUtterance

        let vadEvents = vadEngine.process(buffer)
        for ev in vadEvents {
            switch ev {
            case let .speechOnset(onsetDetectMs):
                speechTransitions.append(true)
                onsetEvents.append((bindingId: activeBinding, onsetDetectMs: onsetDetectMs))
                if isSpeakingPlayback {
                    isSpeakingPlayback = false
                    triggerBargeIn = true
                }
            case .speechEnded:
                speechTransitions.append(false)
            case let .utterance(u):
                completedUtterances.append(
                    Utterance(
                        bindingId: activeBinding,
                        wavData: u.wavData,
                        durationSeconds: u.durationSeconds,
                        peakRMS: u.peakRMS,
                        metrics: u.metrics
                    )
                )
            }
        }
        lock.unlock()

        if triggerBargeIn {
            bargeInCb?()
        }
        for onset in onsetEvents {
            onsetCb?(onset.bindingId, onset.onsetDetectMs)
        }
        for transition in speechTransitions {
            stateCb?(transition)
        }
        for utterance in completedUtterances {
            utteranceCb?(utterance)
        }
    }

    private func finishSampleOnAutoCap(sampleId: String) {
        var engineToStop: (any VoiceAudioEngineHandle)?

        lock.lock()
        guard let active = activeSample, active.sampleId == sampleId else {
            lock.unlock()
            return
        }
        activeSample = nil
        completedSample = active
        if activeSampleWatchdog?.sampleId == sampleId {
            activeSampleWatchdog?.handle.cancel()
            activeSampleWatchdog = nil
        }

        if enabled {
            // Immediately resume Continuous Listening cleanly once calibration sample hits cap.
            vadEngine.reset(resetNoiseFloor: false)
        } else {
            // Immediately tear down standalone engine so the macOS orange mic indicator closes.
            engineGeneration &+= 1
            engineToStop = engineHandle
            engineHandle = nil
        }

        // Expire uncollected auto-capped audio from memory after 30 s so memory never lingers.
        completedSampleExpiry?.handle.cancel()
        let expiry = clock.scheduleAfter(milliseconds: Self.completedSampleExpiryMs) { [weak self] in
            guard let self else { return }
            self.lock.lock()
            if self.completedSample?.sampleId == sampleId {
                self.completedSample = nil
            }
            if self.completedSampleExpiry?.sampleId == sampleId {
                self.completedSampleExpiry = nil
            }
            self.lock.unlock()
        }
        completedSampleExpiry = (sampleId: sampleId, handle: expiry)
        lock.unlock()

        engineToStop?.stop()
    }

    private func requireMicrophonePermission(_ message: String) throws {
        let state = backend.microphonePermissionState()
        guard state == .granted else {
            throw ComputerAPIError(
                httpStatus: 403,
                code: "permission_denied",
                message: message,
                details: [
                    "permission": .string("microphone"),
                    "state": .string(state.rawValue),
                ]
            )
        }
    }
}
