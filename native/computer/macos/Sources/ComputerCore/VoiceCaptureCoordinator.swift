import Foundation

/// Opaque handle representing a live audio input engine owned by `VoiceCaptureCoordinator`.
public protocol VoiceAudioEngineHandle: AnyObject, Sendable {
    func stop()
    func observeInputChanges(_ notify: @escaping @Sendable () -> Void)
}

public extension VoiceAudioEngineHandle {
    func observeInputChanges(_ notify: @escaping @Sendable () -> Void) {}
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
    func startAudioEngine(
        voiceProcessing: Bool,
        onPCM: @escaping @Sendable (UnsafeBufferPointer<Int16>) -> Void
    ) throws -> any VoiceAudioEngineHandle
    var supportsVoiceProcessingFallback: Bool { get }
}

public extension VoiceCaptureBackend {
    func startAudioEngine(
        voiceProcessing: Bool,
        onPCM: @escaping @Sendable (UnsafeBufferPointer<Int16>) -> Void
    ) throws -> any VoiceAudioEngineHandle {
        try startAudioEngine(onPCM: onPCM)
    }

    var supportsVoiceProcessingFallback: Bool { false }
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
        public let voiceCapture: VoiceCaptureID?
        public let wavData: Data
        public let durationSeconds: Double
        public let peakRMS: Float
        public let metrics: VoiceLatencyMetrics

        public init(
            bindingId: String,
            wavData: Data,
            durationSeconds: Double,
            peakRMS: Float,
            metrics: VoiceLatencyMetrics,
            voiceCapture: VoiceCaptureID? = nil
        ) {
            self.bindingId = bindingId
            self.voiceCapture = voiceCapture
            self.wavData = wavData
            self.durationSeconds = durationSeconds
            self.peakRMS = peakRMS
            self.metrics = metrics
        }
    }

    public typealias SpeechStateCallback = @Sendable (_ speechDetected: Bool) -> Void
    public typealias SpeechOnsetCallback = @Sendable (_ bindingId: String, _ onsetDetectMs: Double, _ capture: VoiceCaptureID?) -> Void
    public typealias BargeInCallback = @Sendable () -> Void
    public typealias UtteranceCallback = @Sendable (Utterance) -> Void
    public typealias InputFailureCallback = @Sendable (_ bindingId: String, _ generation: UInt64) -> Void
    public typealias PCMChunkCallback = @Sendable (_ bindingId: String, _ chunk: VoiceVADEngine.PCMChunk) -> Void
    public typealias SilenceGapCallback = @Sendable (_ bindingId: String, _ gap: VoiceVADEngine.SilenceGap) -> Void

    public static let completedSampleExpiryMs: Int = 30_000
    /// If the primary audio capture backend delivers 1.2 s of pure digital zeros (all samples == 0
    /// or a stalled tap after a Bluetooth profile switch / aggregate route glitch), restart once
    /// with the secondary capture backend while keeping the listening session and stream alive.
    public static let voiceProcessingSilenceFallbackMs: Int = 1_200
    /// Trailing debounce window for CoreAudio input-route / format-change bursts (for example
    /// AirPods A2DP -> HFP transitions emit 2–4 notifications over ~100 ms). Coalescing waits
    /// until CoreAudio finishes settling so capture rebuilds once instead of thrashing mid-switch.
    public static let routeChangeDebounceMs: Int = 120

    private let backend: any VoiceCaptureBackend
    private let clock: any VoiceCaptureClock
    private let targetSampleRate: Int
    private let vadEngine: VoiceVADEngine
    private let streamVadEngine: VoiceVADEngine

    private let lock = NSLock()
    private var engineHandle: (any VoiceAudioEngineHandle)?
    private var engineGeneration: UInt64 = 0
    private var enabled = false
    private var activeStreamMode = false
    private var activeBindingId: String?
    private var activeCapture: VoiceCaptureID?
    private var isSpeakingPlayback = false
    /// `true` while an agent turn is actively thinking/working so verified speech onset
    /// triggers non-destructive barge-in / steering during BOTH `.thinking` and `.speaking`.
    private var isAgentBusy = false
    /// Stream mode only: `true` between a server-verified `speech_detected` cue and the cue that
    /// ends it. The local squelch never sets this (see `ingestPCM`).
    private var verifiedSpeechActive = false
    /// Latest live input RMS (`0.0...1.0`) computed with zero heap allocations from the active
    /// listening PCM tap so the Pill waveform can meter speech reactively.
    private var _latestInputRMS: Float = 0.0
    // Device health, not speech detection: even a single nonzero sample counts. Never
    // infer a speaker, inspect words or change Voice Lock thresholds from this signal.
    private enum TapState: String { case absent, zeros, signal }
    private var tapState = TapState.absent
    // Unlike tapState (a watchdog interval), readiness belongs to one physical
    // input. A successful start or replay of the previous device's FIFO is not
    // evidence that the new device is producing usable samples.
    private var receivedSignal = false
    private var onInputChanged: (@Sendable () -> Void)?
    private var hasFallenBackFromVoiceProcessing = false
    private var inputWatchdog: (any VoiceCaptureCancellable)?
    private var routeChangeDebounce: (any VoiceCaptureCancellable)?
    private var inputFailure: InputFailureCallback?

    // Active Stage B `/voice/stream` subscriber (single owner at a time; bounded FIFO prevents tap blocking).
    private typealias Subscriber = (id: UInt64, continuation: AsyncStream<Data>.Continuation)
    private var activeStreamSubscriber: Subscriber?
    private static let streamBufferFrames = 512
    // A claimed host can spend several seconds acquiring a voice slot and opening
    // its socket. Even if it dies or the tap stalls, never wait longer than the
    // audio we can actually retain in the existing bounded startup FIFO.
    public static let prerollBudgetMs: Double = {
        let config = VoiceVADEngine.Configuration.streamSquelch
        return 1_000 * Double(streamBufferFrames * config.streamChunkSamples) / Double(config.sampleRate)
    }()
    // AVAudioEngine may call the tap before start() returns. Keep that prefix private until
    // startup succeeds and the matching subscriber is installed. Never publish provisional PCM.
    private var startupPCM: [Int16]?
    // A visible, explicitly selected voice summon may open the local tap immediately.
    // Until an authenticated enable for this exact generation, startupPCM is the only
    // destination. No VAD, stream, turn, speaker inference, or calibration may read it.
    private var preroll: VoiceCaptureID?
    // Once a capture downgrades from live Voice Lock to Stage A (`discardLivePrefix`),
    // it cannot be flipped back to stream mode by a late `/voice/stream` request.
    private var stageAFallbackLocked = false
    private var nextStreamSubscriberId: UInt64 = 0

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
    private var onPCMChunk: PCMChunkCallback?
    private var onSilenceGap: SilenceGapCallback?

    public init(
        backend: any VoiceCaptureBackend,
        clock: any VoiceCaptureClock = SystemVoiceCaptureClock(),
        targetSampleRate: Int = 16_000,
        vadEngine: VoiceVADEngine = VoiceVADEngine(),
        streamVadEngine: VoiceVADEngine = VoiceVADEngine(config: .streamSquelch)
    ) {
        self.backend = backend
        self.clock = clock
        self.targetSampleRate = targetSampleRate
        self.vadEngine = vadEngine
        self.streamVadEngine = streamVadEngine
    }

    deinit {
        disable()
    }

    public func setCallbacks(
        onSpeechStateChanged: @escaping SpeechStateCallback,
        onSpeechOnset: SpeechOnsetCallback? = nil,
        onBargeIn: @escaping BargeInCallback,
        onUtterance: @escaping UtteranceCallback,
        onPCMChunk: PCMChunkCallback? = nil,
        onSilenceGap: SilenceGapCallback? = nil,
        onInputFailure: InputFailureCallback? = nil,
        onInputChanged: (@Sendable () -> Void)? = nil
    ) {
        lock.lock()
        self.onSpeechStateChanged = onSpeechStateChanged
        self.onSpeechOnset = onSpeechOnset
        self.onBargeIn = onBargeIn
        self.onUtterance = onUtterance
        self.inputFailure = onInputFailure
        self.onInputChanged = onInputChanged
        self.onPCMChunk = onPCMChunk
        self.onSilenceGap = onSilenceGap
        lock.unlock()
    }

    public func setStreamCallbacks(
        onPCMChunk: PCMChunkCallback?,
        onSilenceGap: SilenceGapCallback?
    ) {
        lock.lock()
        self.onPCMChunk = onPCMChunk
        self.onSilenceGap = onSilenceGap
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

    /// Engine ownership controls teardown and host adoption even before audio
    /// is available. The Pill separately needs evidence the tap actually works.
    public var inputReady: Bool {
        lock.withLock { enabled && engineHandle != nil && receivedSignal && activeSample == nil }
    }

    /// Include a reserved cold start and the watchdog's handoff between engines:
    /// dismiss must revoke ownership even before a handle has been installed.
    public var listeningRequested: Bool { lock.withLock { enabled || startupPCM != nil } }

    /// A callback can outlive mute and a new press on the very same binding.
    public func isCurrentCapture(_ capture: VoiceCaptureID?) -> Bool {
        lock.withLock { enabled && activeCapture == capture }
    }

    public var isStreamMode: Bool {
        lock.lock()
        defer { lock.unlock() }
        return enabled && engineHandle != nil && activeStreamMode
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

    public var latestInputRMS: Float {
        lock.lock()
        defer { lock.unlock() }
        return _latestInputRMS
    }

    public func setPlaybackSpeaking(_ speaking: Bool) {
        lock.lock()
        isSpeakingPlayback = speaking
        lock.unlock()
    }

    public func setAgentBusy(_ busy: Bool) {
        lock.lock()
        isAgentBusy = busy
        lock.unlock()
    }

    /// Reserve synchronously under the press router, but never hold it (or the main
    /// thread) across CoreAudio initialization. A cancelled queued start cannot
    /// touch the device; a cancelled in-flight start cannot install or publish.
    public func beginInput(bindingId: String, capture: VoiceCaptureID?, queue: DispatchQueue) throws -> Task<Void, Error> {
        let preparing = capture?.requestId != nil
        let generation = try lock.withLock {
            guard !enabled, startupPCM == nil, activeSample == nil else {
                throw ComputerAPIError(httpStatus: 409, code: "stale_binding", message: "Microphone already in use.")
            }
            return reserveInputLocked(preroll: preparing ? capture : nil)
        }
        return Task(priority: .userInitiated) {
            try await withCheckedThrowingContinuation { continuation in
                queue.async {
                    continuation.resume(with: Result {
                        try self.startInput(generation, bindingId: bindingId, streamMode: false, subscriber: nil,
                                            capture: capture, preparing: preparing, recheckPermission: true)
                    })
                }
            }
        }
    }

    public func prepareInput(for id: VoiceCaptureID) throws {
        try enable(bindingId: id.bindingId, streamMode: false, subscriber: nil, capture: id, preparing: true)
    }

    public func discardPreparedInput(for id: VoiceCaptureID) {
        disable(discardStream: true, failedGeneration: nil, onlyPreroll: id)
    }

    public func enable(
        bindingId: String,
        streamMode: Bool = false,
        capture: VoiceCaptureID? = nil,
        discardLivePrefix: Bool = false
    ) throws {
        try enable(
            bindingId: bindingId,
            streamMode: streamMode,
            subscriber: nil,
            capture: capture,
            discardLivePrefix: discardLivePrefix
        )
    }

    private func enable(
        bindingId: String,
        streamMode: Bool,
        subscriber: Subscriber?,
        capture: VoiceCaptureID?,
        preparing: Bool = false,
        discardLivePrefix: Bool = false
    ) throws {
        if discardLivePrefix && streamMode {
            throw ComputerAPIError(
                httpStatus: 400,
                code: "invalid_voice_request",
                message: "discard_live_prefix cannot be combined with stream_mode."
            )
        }
        do {
            try requireMicrophonePermission("Microphone permission is required before enabling continuous listening.")
        } catch {
            if let capture { discardPreparedInput(for: capture) }
            throw error
        }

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
        if (!enabled && startupPCM != nil) || (preparing && (enabled || capture?.requestId == nil)) {
            lock.unlock()
            throw ComputerAPIError(httpStatus: 409, code: "stale_binding", message: "Cannot replace an active microphone.")
        }
        if let id = preroll {
            guard id == capture, bindingId == id.bindingId else {
                lock.unlock()
                throw ComputerAPIError(httpStatus: 409, code: "stale_binding", message: "Voice press no longer matches.")
            }
            let generation = engineGeneration
            let hasActiveHandle = (engineHandle != nil)
            preroll = nil
            activeStreamMode = streamMode
            activeStreamSubscriber = subscriber
            if discardLivePrefix {
                // Cold live -> Stage A fallback: discard all pre-fallback PCM instead of
                // draining it into local batch VAD, and fence late `/voice/stream` adoption.
                startupPCM = nil
                vadEngine.reset()
                vadEngine.transitionBinding(to: bindingId)
                streamVadEngine.reset()
                streamVadEngine.transitionBinding(to: bindingId)
                _latestInputRMS = 0.0
                stageAFallbackLocked = true
            }
            if hasActiveHandle {
                armInputWatchdogLocked()
            }
            lock.unlock()
            // `observeInput` is already attached during `startInput` / `recoverInput`.
            // If a route/watchdog rebuild is mid-swap (`!hasActiveHandle`), `recoverInput`
            // will arm the watchdog and drain `startupPCM` once the replacement installs.
            if hasActiveHandle, !discardLivePrefix {
                drainStartupPCM(generation: generation)
            }
            return
        }
        if enabled, engineHandle != nil {
            if streamMode, stageAFallbackLocked, activeBindingId == bindingId, activeCapture == capture {
                lock.unlock()
                throw ComputerAPIError(
                    httpStatus: 409,
                    code: "stale_binding",
                    message: "Voice capture already fell back to Stage A."
                )
            }
            var wasInSpeech = false
            var stateCb: SpeechStateCallback?
            var streamToFinish: AsyncStream<Data>.Continuation?
            if activeBindingId != bindingId || activeCapture != capture {
                stageAFallbackLocked = false
            }
            if activeBindingId != bindingId || activeStreamMode != streamMode || activeCapture != capture {
                // In stream mode the squelch is not a speech signal, so only a verified cue
                // can have put the HUD into its speech state.
                wasInSpeech = activeStreamMode ? verifiedSpeechActive : vadEngine.isInSpeech
                verifiedSpeechActive = false
                stateCb = onSpeechStateChanged
                if activeStreamMode && (!streamMode || activeBindingId != bindingId) {
                    // Finish any active stream subscriber when leaving stream mode (e.g.
                    // daemon 4501 Stage A fallback) OR switching bindingId while staying in
                    // stream mode so binding B's reset sample offsets can never leak into
                    // binding A's open /voice/stream HTTP response.
                    streamToFinish = activeStreamSubscriber?.continuation
                    activeStreamSubscriber = nil
                }
                vadEngine.reset()
                vadEngine.transitionBinding(to: bindingId)
                streamVadEngine.reset()
                streamVadEngine.transitionBinding(to: bindingId)
                _latestInputRMS = 0.0
                activeBindingId = bindingId
                activeCapture = capture
                activeStreamMode = streamMode
            }
            if discardLivePrefix {
                startupPCM = nil
                stageAFallbackLocked = true
            }
            if let subscriber {
                streamToFinish = streamToFinish ?? activeStreamSubscriber?.continuation
                activeStreamSubscriber = subscriber
            }
            lock.unlock()
            streamToFinish?.finish()
            if wasInSpeech {
                stateCb?(false)
            }
            return
        }
        startGen = reserveInputLocked(preroll: preparing ? capture : nil)
        if discardLivePrefix {
            stageAFallbackLocked = true
        }
        lock.unlock()
        try startInput(
            startGen,
            bindingId: bindingId,
            streamMode: streamMode,
            subscriber: subscriber,
            capture: capture,
            preparing: preparing,
            recheckPermission: false,
            discardLivePrefix: discardLivePrefix
        )
    }

    private func reserveInputLocked(preroll: VoiceCaptureID?) -> UInt64 {
        engineGeneration &+= 1
        // A tap can fire synchronously inside startAudioEngine. Never reset the
        // meter or discard that first callback when start returns.
        startupPCM = []
        self.preroll = preroll
        stageAFallbackLocked = false
        _latestInputRMS = 0.0
        tapState = .absent
        receivedSignal = false
        return engineGeneration
    }

    private func startInput(
        _ startGen: UInt64,
        bindingId: String,
        streamMode: Bool,
        subscriber: Subscriber?,
        capture: VoiceCaptureID?,
        preparing: Bool,
        recheckPermission: Bool,
        discardLivePrefix: Bool = false
    ) throws {
        let handle: any VoiceAudioEngineHandle
        do {
            if recheckPermission {
                try requireMicrophonePermission("Microphone unavailable.")
                guard lock.withLock({ engineGeneration == startGen }) else { throw CancellationError() }
            }
            handle = try backend.startAudioEngine(voiceProcessing: true) { [weak self] pcm in
                self?.ingestPCM(pcm, generation: startGen)
            }
        } catch {
            lock.withLock {
                if engineGeneration == startGen {
                    engineGeneration &+= 1
                    startupPCM = nil
                    preroll = nil
                    _latestInputRMS = 0.0
                }
            }
            throw error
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
            throw ComputerAPIError(httpStatus: 409, code: "stale_binding", message: "Listening was cancelled during startup.")
        }
        let previous = activeStreamSubscriber?.continuation
        activeStreamSubscriber = subscriber
        vadEngine.reset()
        vadEngine.transitionBinding(to: bindingId)
        streamVadEngine.reset()
        streamVadEngine.transitionBinding(to: bindingId)
        engineHandle = handle
        enabled = true
        activeStreamMode = streamMode
        activeBindingId = bindingId
        activeCapture = capture
        hasFallenBackFromVoiceProcessing = false
        if preparing {
            // Arm the watchdog and route observer immediately during preroll so a stalled
            // Bluetooth HFP switch or wedged tap recovers BEFORE `/voice/stream` arrives,
            // while preserving any non-zero signal already delivered synchronously in start().
            armInputWatchdogLocked(resetTapState: false)
        } else {
            if discardLivePrefix {
                startupPCM = nil
            }
            armInputWatchdogLocked()
        }
        lock.unlock()
        previous?.finish()
        observeInput(handle, generation: startGen)
        if preparing { return }
        if !discardLivePrefix {
            drainStartupPCM(generation: startGen)
        }
    }

    // Keep collecting callbacks during replay: switching to live dispatch before the prefix
    // drains could invert the first two buffers. Never hold the state lock across callbacks.
    private func drainStartupPCM(generation: UInt64) {
        while let prefix = lock.withLock({ () -> [Int16]? in
            guard engineGeneration == generation else { return nil }
            guard let pcm = startupPCM, !pcm.isEmpty else {
                startupPCM = nil
                return nil
            }
            startupPCM = []
            return pcm
        }) {
            prefix.withUnsafeBufferPointer { ingestPCM($0, generation: generation, replay: true) }
        }
    }

    /// Opens the single-owner framed loopback audio stream for `POST /voice/stream`.
    ///
    /// Automatically enables continuous listening in stream-squelch mode (`streamMode = true` by default)
    /// and yields encoded `[1-byte type][4-byte uint32 BE len][payload]` frames from `ingestPCM`.
    /// Any prior subscriber is cleanly finished so at most one consumer streams at a time.
    public func openVoiceStream(bindingId: String, streamMode: Bool = true, capture: VoiceCaptureID? = nil) throws -> AsyncStream<Data> {
        let (stream, continuation) = AsyncStream<Data>.makeStream(bufferingPolicy: .bufferingNewest(Self.streamBufferFrames))
        let id = lock.withLock {
            nextStreamSubscriberId &+= 1
            return nextStreamSubscriberId
        }
        continuation.onTermination = { [weak self] _ in
            guard let self else { return }
            self.lock.withLock {
                if self.activeStreamSubscriber?.id == id { self.activeStreamSubscriber = nil }
            }
        }
        do {
            try enable(bindingId: bindingId, streamMode: streamMode, subscriber: (id, continuation), capture: capture)
        } catch {
            continuation.finish()
            throw error
        }
        return stream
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
        guard preroll == nil, enabled || startupPCM == nil else {
            lock.unlock()
            throw ComputerAPIError(httpStatus: 409, code: "stale_binding", message: "Listening is starting.")
        }
        // Replace any stale sample capture so a crashed renderer can never wedge the mic.
        activeSampleWatchdog?.handle.cancel()
        activeSampleWatchdog = nil
        completedSampleExpiry?.handle.cancel()
        completedSampleExpiry = nil
        completedSample = nil
        activeSample = accumulator
        // Calibration audio is private. On resumption, wait for a fresh
        // listening sample even if this handle was already active.
        receivedSignal = false
        activeSampleDeadlineMs = deadlineMs
        _latestInputRMS = 0.0
        inputWatchdog?.cancel()
        inputWatchdog = nil
        routeChangeDebounce?.cancel()
        routeChangeDebounce = nil

        if enabled, engineHandle != nil {
            // Pause continuous-listening VAD dispatch and flush partial speech so zero calibration audio leaks.
            wasInSpeech = activeStreamMode ? verifiedSpeechActive : vadEngine.isInSpeech
            verifiedSpeechActive = false
            vadEngine.reset(resetNoiseFloor: false)
            streamVadEngine.reset(resetNoiseFloor: false, resetStreamClock: false)
            stateCb = onSpeechStateChanged
            needsEngineStart = false
        } else if engineHandle == nil {
            needsEngineStart = true
            startupPCM = nil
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
                newHandle = try backend.startAudioEngine { [weak self, startGen] pcm in
                    self?.ingestPCM(pcm, generation: startGen)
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
                armInputWatchdogLocked()
                vadEngine.reset(resetNoiseFloor: false)
                streamVadEngine.reset(resetNoiseFloor: false, resetStreamClock: false)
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
                armInputWatchdogLocked()
                vadEngine.reset(resetNoiseFloor: false)
                streamVadEngine.reset(resetNoiseFloor: false, resetStreamClock: false)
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

    /// Immediately stops audio capture, flushes any final stream PCM tail, finishes active stream subscribers,
    /// cancels any active/completed sample and watchdogs, and tears down the audio engine.
    ///
    /// - Parameter discardStream: `true` when the user abandoned what they were saying (Esc, Stop,
    ///   HUD dismissed). The buffered tail is dropped instead of flushed and a `stream.discard`
    ///   marker precedes the EOF, so Electron main closes the live session without committing a
    ///   half sentence as a new turn. `false` (mic button off) keeps the flush: the user finished
    ///   speaking and expects their last words to count.
    public func disable(discardStream: Bool = false) {
        disable(discardStream: discardStream, failedGeneration: nil)
    }

    public func isCurrentInputFailure(_ generation: UInt64) -> Bool {
        lock.withLock { !enabled && engineGeneration == generation }
    }

    private func disable(discardStream: Bool, failedGeneration: UInt64?, onlyPreroll: VoiceCaptureID? = nil) {
        var flushedFrames: [Data] = []
        lock.lock()
        if let onlyPreroll, preroll != onlyPreroll {
            lock.unlock()
            return
        }
        if let failedGeneration, engineGeneration != failedGeneration || !enabled || activeSample != nil {
            lock.unlock()
            return
        }
        let failedBinding = failedGeneration == nil ? nil : activeBindingId
        let reportFailure = inputFailure
        engineGeneration &+= 1
        let stoppedGeneration = engineGeneration
        preroll = nil
        startupPCM = nil
        stageAFallbackLocked = false
        let handle = engineHandle
        engineHandle = nil
        let wasStream = activeStreamMode
        let wasInSpeech = wasStream ? verifiedSpeechActive : vadEngine.isInSpeech
        verifiedSpeechActive = false
        if wasStream, discardStream {
            if activeStreamSubscriber != nil {
                flushedFrames.append(VoiceStreamWireCodec.encodeDiscard(inputFailed: failedGeneration != nil))
            }
        } else if wasStream {
            let tailEvents = streamVadEngine.flushIfSpeaking()
            for ev in tailEvents {
                if case let .pcmChunk(chunk) = ev {
                    flushedFrames.append(
                        VoiceStreamWireCodec.encodePCMChunk(
                            sampleOffset: chunk.sampleOffset,
                            pcm16: chunk.pcm16
                        )
                    )
                }
            }
        }
        let streamCont = activeStreamSubscriber?.continuation
        activeStreamSubscriber = nil
        enabled = false
        activeStreamMode = false
        activeBindingId = nil
        activeCapture = nil
        _latestInputRMS = 0.0
        tapState = .absent
        hasFallenBackFromVoiceProcessing = false
        inputWatchdog?.cancel()
        inputWatchdog = nil
        routeChangeDebounce?.cancel()
        routeChangeDebounce = nil
        activeSample = nil
        completedSample = nil
        activeSampleWatchdog?.handle.cancel()
        activeSampleWatchdog = nil
        completedSampleExpiry?.handle.cancel()
        completedSampleExpiry = nil
        vadEngine.reset()
        vadEngine.clearBinding()
        streamVadEngine.reset()
        streamVadEngine.clearBinding()
        let stateCb = onSpeechStateChanged
        lock.unlock()

        for frame in flushedFrames {
            streamCont?.yield(frame)
        }
        streamCont?.finish()
        handle?.stop()
        if wasInSpeech { stateCb?(false) }
        if let failedBinding {
            fputs("[voice] input_failed\n", stderr)
            reportFailure?(failedBinding, stoppedGeneration)
        }
    }

    /// Applies the hub's verdict on who is speaking while streaming (`POST /voice/cue`).
    ///
    /// `speaking == true` means the voiceprint pre-gate matched the enrolled user, so this is the
    /// stream-mode equivalent of Stage A's local speech onset: the HUD enters its speech state and,
    /// if the agent is talking, it is interrupted (the same `onBargeIn` callback Stage A fires).
    /// `speaking == false` returns the HUD to listening.
    ///
    /// Deliberate trade-off: the hub needs about 0.8 s of voiced audio to verify the speaker, so in
    /// live mode the interruption lands roughly 0.8 to 1.0 s after the user starts talking, where
    /// Stage A's local onset takes about 20 ms. That delay is the price of a bystander never being
    /// able to interrupt; do not "fix" it by wiring the local squelch back in.
    ///
    /// `onSpeechOnset` is intentionally not fired: Electron main already ran its `voice_onset`
    /// path when it received the cue, and echoing the event back would only repeat it.
    ///
    /// - Returns: `false` when capture is not streaming for `bindingId` (stale cue; nothing changes).
    @discardableResult
    public func applyVerifiedSpeech(bindingId: String, speaking: Bool) -> Bool {
        var triggerBargeIn = false
        lock.lock()
        guard enabled, engineHandle != nil, activeStreamMode, activeBindingId == bindingId else {
            lock.unlock()
            return false
        }
        let changed = verifiedSpeechActive != speaking
        verifiedSpeechActive = speaking
        if speaking, (isSpeakingPlayback || (changed && isAgentBusy)) {
            isSpeakingPlayback = false
            triggerBargeIn = true
        }
        let stateCb = onSpeechStateChanged
        let bargeInCb = onBargeIn
        lock.unlock()

        if triggerBargeIn {
            bargeInCb?()
        }
        if changed {
            stateCb?(speaking)
        }
        return true
    }

    /// Ingests converted 16 kHz mono PCM16 samples from the audio tap (or test harness).
    public func ingestPCM(_ samples: [Int16]) {
        samples.withUnsafeBufferPointer { ingestPCM($0) }
    }

    public func ingestPCM(_ buffer: UnsafeBufferPointer<Int16>) {
        ingestPCM(buffer, generation: nil)
    }

    private func ingestPCM(_ buffer: UnsafeBufferPointer<Int16>, generation: UInt64?, replay: Bool = false) {
        guard !buffer.isEmpty else { return }

        // Zero-allocation buffer RMS and non-zero sample probe before acquiring the lock.
        var sumSq: Double = 0.0
        var hasNonZero = false
        for sample in buffer {
            if sample != 0 {
                hasNonZero = true
                let s = Double(sample)
                sumSq += s * s
            }
        }
        let bufferRMS: Float = hasNonZero
            ? min(1.0, max(0.0, Float(sqrt(sumSq / Double(buffer.count))) / 32768.0))
            : 0.0

        var triggerBargeIn = false
        var onsetEvents: [(bindingId: String, onsetDetectMs: Double)] = []
        var speechTransitions: [Bool] = []
        var completedUtterances: [Utterance] = []
        var streamChunks: [(bindingId: String, chunk: VoiceVADEngine.PCMChunk)] = []
        var streamGaps: [(bindingId: String, gap: VoiceVADEngine.SilenceGap)] = []
        var encodedStreamFrames: [Data] = []
        var streamContinuation: AsyncStream<Data>.Continuation?
        var stateCb: SpeechStateCallback?
        var onsetCb: SpeechOnsetCallback?
        var bargeInCb: BargeInCallback?
        var utteranceCb: UtteranceCallback?
        var pcmChunkCb: PCMChunkCallback?
        var silenceGapCb: SilenceGapCallback?
        var autoCapSampleId: String?

        lock.lock()
        // A retired tap may still deliver a buffer after mute, calibration or a new press.
        if let generation, generation != engineGeneration {
            lock.unlock()
            return
        }
        // A tap can fire before the engine returns, during private preroll, or
        // only after the host has adopted the stream. Record the edge once in
        // all three cases. Startup completion rechecks synchronous first input.
        let firstSignal = !receivedSignal && hasNonZero && !replay && activeSample == nil
            && (enabled || startupPCM != nil)
        if firstSignal { receivedSignal = true }
        let notify = firstSignal && engineHandle != nil ? onInputChanged : nil
        if !replay, let count = startupPCM?.count {
            // Use the stream's existing FIFO budget even if a backend stalls in start().
            let capacity = Self.streamBufferFrames * streamVadEngine.config.streamChunkSamples
            startupPCM?.append(contentsOf: buffer.prefix(max(0, capacity - count)))
            if preroll != nil {
                _latestInputRMS = bufferRMS
                if hasNonZero {
                    tapState = .signal
                } else if tapState == .absent {
                    tapState = .zeros
                }
            }
            lock.unlock()
            if firstSignal {
                notify?()
                clock.dispatchAsync { fputs("[voice] tap_signal\n", stderr) }
            }
            return
        }
        if activeSample != nil {
            _latestInputRMS = 0.0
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
        _latestInputRMS = bufferRMS
        if hasNonZero {
            tapState = .signal
        } else if tapState == .absent {
            tapState = .zeros
        }
        stateCb = onSpeechStateChanged
        onsetCb = onSpeechOnset
        bargeInCb = onBargeIn
        utteranceCb = onUtterance
        pcmChunkCb = onPCMChunk
        silenceGapCb = onSilenceGap
        streamContinuation = activeStreamSubscriber?.continuation

        // Snapshot under the audio lock, not from the router during publication:
        // startup replay can synchronously call us while the router is locked.
        let capture = activeCapture
        let streamMode = activeStreamMode
        let activeVad = streamMode ? streamVadEngine : vadEngine
        let vadEvents = activeVad.process(buffer)
        for ev in vadEvents {
            switch ev {
            case let .speechOnset(onsetDetectMs):
                // Stream mode: the squelch opens at 0.0025 RMS only to decide what is worth
                // uploading, which a bystander, a television or a closing door also crosses. It
                // says nothing about WHO is speaking, so it must not cut the agent off, cancel
                // its turn, or light the Pill's speech state. Those are driven by the hub's
                // verified `speech_detected` cue instead (`applyVerifiedSpeech`).
                guard !streamMode else { continue }
                speechTransitions.append(true)
                onsetEvents.append((bindingId: activeBinding, onsetDetectMs: onsetDetectMs))
                if isSpeakingPlayback || isAgentBusy {
                    isSpeakingPlayback = false
                    triggerBargeIn = true
                }
            case .speechEnded:
                guard !streamMode else { continue }
                speechTransitions.append(false)
            case let .utterance(u):
                completedUtterances.append(
                    Utterance(
                        bindingId: activeBinding,
                        wavData: u.wavData,
                        durationSeconds: u.durationSeconds,
                        peakRMS: u.peakRMS,
                        metrics: u.metrics,
                        voiceCapture: capture
                    )
                )
            case let .pcmChunk(chunk):
                streamChunks.append((bindingId: activeBinding, chunk: chunk))
                if streamContinuation != nil {
                    encodedStreamFrames.append(
                        VoiceStreamWireCodec.encodePCMChunk(
                            sampleOffset: chunk.sampleOffset,
                            pcm16: chunk.pcm16
                        )
                    )
                }
            case let .silenceGap(gap):
                streamGaps.append((bindingId: activeBinding, gap: gap))
                if streamContinuation != nil {
                    encodedStreamFrames.append(
                        VoiceStreamWireCodec.encodeSilenceGap(
                            durationMs: gap.durationMs,
                            pcmOffsetSamples: gap.pcmOffsetSamples
                        )
                    )
                }
            }
        }
        lock.unlock()

        if firstSignal {
            notify?()
            // Keep diagnostic I/O off the audio thread. No device IDs or audio values.
            clock.dispatchAsync { fputs("[voice] tap_signal\n", stderr) }
        }
        if let cont = streamContinuation {
            for frame in encodedStreamFrames {
                cont.yield(frame)
            }
        }
        if triggerBargeIn {
            bargeInCb?()
        }
        for onset in onsetEvents {
            onsetCb?(onset.bindingId, onset.onsetDetectMs, capture)
        }
        for transition in speechTransitions {
            stateCb?(transition)
        }
        for item in streamChunks {
            pcmChunkCb?(item.bindingId, item.chunk)
        }
        for item in streamGaps {
            silenceGapCb?(item.bindingId, item.gap)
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
            armInputWatchdogLocked()
            // Immediately resume Continuous Listening cleanly once calibration sample hits cap.
            vadEngine.reset(resetNoiseFloor: false)
            streamVadEngine.reset(resetNoiseFloor: false, resetStreamClock: false)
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

    // Continue checking after the first healthy buffer. A disconnected input can stall
    // later; check the fallback at the same interval rather than listening forever.
    private func armInputWatchdogLocked(resetTapState: Bool = true) {
        inputWatchdog?.cancel()
        guard backend.supportsVoiceProcessingFallback else { return }
        if resetTapState {
            tapState = .absent
        }
        let generation = engineGeneration
        inputWatchdog = clock.scheduleAfter(milliseconds: Self.voiceProcessingSilenceFallbackMs) { [weak self] in
            self?.recoverInput(generation: generation, routeChanged: false)
        }
    }

    private func observeInput(_ handle: any VoiceAudioEngineHandle, generation: UInt64) {
        handle.observeInputChanges { [weak self] in
            // CoreAudio / AVAudioEngine property callbacks can run on internal dispatch
            // queues and emit bursts over ~100 ms during Bluetooth A2DP -> HFP transitions.
            // Coalesce rapid notifications with a trailing debounce so hardware rebuilds
            // once after CoreAudio settles, never synchronously on the listener queue.
            self?.scheduleRouteRecovery(generation: generation)
        }
    }

    private func scheduleRouteRecovery(generation: UInt64) {
        lock.lock()
        guard enabled, activeSample == nil, engineGeneration == generation, engineHandle != nil else {
            lock.unlock()
            return
        }
        routeChangeDebounce?.cancel()
        routeChangeDebounce = clock.scheduleAfter(milliseconds: Self.routeChangeDebounceMs) { [weak self] in
            self?.recoverInput(generation: generation, routeChanged: true)
        }
        lock.unlock()
    }

    private func recoverInput(generation: UInt64, routeChanged: Bool) {
        lock.lock()
        guard enabled, activeSample == nil, engineGeneration == generation, let oldHandle = engineHandle else {
            lock.unlock()
            return
        }
        let state = tapState
        if !routeChanged && state == .signal {
            armInputWatchdogLocked()
            lock.unlock()
            return
        }
        if !routeChanged && hasFallenBackFromVoiceProcessing {
            lock.unlock()
            fputs("[voice] tap_\(state.rawValue) fallback_failed\n", stderr)
            disable(discardStream: true, failedGeneration: generation)
            return
        }
        if !routeChanged { hasFallenBackFromVoiceProcessing = true }
        let voiceProcessing = !hasFallenBackFromVoiceProcessing
        inputWatchdog?.cancel()
        inputWatchdog = nil
        routeChangeDebounce?.cancel()
        routeChangeDebounce = nil
        engineGeneration &+= 1
        let next = engineGeneration
        // Preserve any non-nil undrained `startupPCM` across a route change (whether still
        // prerolling OR adopted by `enable()` just before `drainStartupPCM()` completes), while
        // clearing dead/silent buffers when recovering from a stalled/zero watchdog timeout.
        if !routeChanged || startupPCM == nil {
            startupPCM = []
        }
        engineHandle = nil
        _latestInputRMS = 0
        tapState = .absent
        receivedSignal = false
        let notify = onInputChanged
        lock.unlock()
        notify?()

        fputs(routeChanged ? "[voice] input_route_changed\n" : "[voice] tap_\(state.rawValue) fallback\n", stderr)
        oldHandle.stop()
        guard lock.withLock({ engineGeneration == next && enabled && activeSample == nil }) else { return }
        let replacement: any VoiceAudioEngineHandle
        do {
            try requireMicrophonePermission("Microphone unavailable.")
            replacement = try backend.startAudioEngine(voiceProcessing: voiceProcessing) { [weak self] pcm in
                self?.ingestPCM(pcm, generation: next)
            }
        } catch {
            disable(discardStream: true, failedGeneration: next)
            return
        }
        lock.lock()
        guard engineGeneration == next, enabled, activeSample == nil else {
            lock.unlock()
            replacement.stop()
            return
        }
        engineHandle = replacement
        let stillPrerolling = (preroll != nil)
        armInputWatchdogLocked(resetTapState: !stillPrerolling)
        let ready = receivedSignal
        lock.unlock()
        if ready { notify?() }
        observeInput(replacement, generation: next)
        if !stillPrerolling {
            drainStartupPCM(generation: next)
        }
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
