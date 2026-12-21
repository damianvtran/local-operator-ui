import AVFoundation
import CoreAudio
import Foundation
import ComputerCore

/// Continuous voice capture manager using `AVAudioEngine` with VoiceProcessingIO AEC
/// and `VoiceVADEngine` (250 ms pre-speech ring buffer, adaptive noise-floor EMA,
/// dual-threshold 260/340 ms endpointing, trailing dead-air WAV trim, and early `voice_onset`).
///
/// Lifecycle, locking, watchdog deadlines, stale-cancel isolation, and conflict rejection
/// live in `ComputerCore.VoiceCaptureCoordinator` so the exact production state machine is
/// unit-tested directly without requiring live microphone hardware.
///
/// Hard invariants:
/// 1. **Zero idle mic**: OFF by default — NO `AVAudioEngine` is allocated or started until
///    explicitly toggled ON via an authorized direct-UI gesture or control channel call.
/// 2. **Barge-in & early onset**: Detecting speech onset immediately invokes `onSpeechOnset`
///    (and `onBargeIn` when TTS is speaking) so TTS playback cuts cleanly and STT pre-warms
///    without waiting for an utterance boundary.
/// 3. **Realtime-safe tap**: 512-frame tap (~10.6 ms at 48 kHz) reusing a pre-allocated
///    output `AVAudioPCMBuffer` to avoid per-callback audio-thread allocations.
/// 4. **Clean teardown**: Toggling OFF immediately removes the input tap, stops and
///    deallocates `AVAudioEngine`, closing the macOS orange mic indicator dot.
/// 5. **V7 invariant**: Spoken utterances are routed ONLY as text/audio drafts to the bound
///    session; voice NEVER approves guardrails or destructive actions.
public final class VoiceCaptureManager: @unchecked Sendable {
    public typealias Utterance = VoiceCaptureCoordinator.Utterance
    public typealias SpeechStateCallback = VoiceCaptureCoordinator.SpeechStateCallback
    public typealias SpeechOnsetCallback = VoiceCaptureCoordinator.SpeechOnsetCallback
    public typealias BargeInCallback = VoiceCaptureCoordinator.BargeInCallback
    public typealias UtteranceCallback = VoiceCaptureCoordinator.UtteranceCallback

    private let coordinator: VoiceCaptureCoordinator
    // Serialize successive clicks so a cancelled, slow AUVoiceIO start unwinds
    // before its replacement allocates hardware. This queue never pre-warms it.
    private let inputQueue = DispatchQueue(label: "com.local-operator.computer.input-start", qos: .userInitiated)

    public init() {
        let backend = AVFoundationVoiceBackend(targetSampleRate: 16_000.0, tapBufferSize: 512)
        self.coordinator = VoiceCaptureCoordinator(
            backend: backend,
            clock: SystemVoiceCaptureClock(),
            targetSampleRate: 16_000,
            vadEngine: VoiceVADEngine()
        )
    }

    init(coordinator: VoiceCaptureCoordinator) { self.coordinator = coordinator }

    deinit {
        disable()
    }

    public func setCallbacks(
        onSpeechStateChanged: @escaping SpeechStateCallback,
        onSpeechOnset: SpeechOnsetCallback? = nil,
        onBargeIn: @escaping BargeInCallback,
        onUtterance: @escaping UtteranceCallback,
        onInputFailure: VoiceCaptureCoordinator.InputFailureCallback? = nil
    ) {
        coordinator.setCallbacks(
            onSpeechStateChanged: onSpeechStateChanged,
            onSpeechOnset: onSpeechOnset,
            onBargeIn: onBargeIn,
            onUtterance: onUtterance,
            onInputFailure: onInputFailure
        )
    }

    /// Read-only Microphone permission status (never prompts!).
    public func microphonePermissionState() -> PermissionState {
        coordinator.microphonePermissionState()
    }

    public var isListening: Bool {
        coordinator.isListening
    }

    var listeningRequested: Bool { coordinator.listeningRequested }

    func isCurrentCapture(_ capture: VoiceCaptureID?) -> Bool { coordinator.isCurrentCapture(capture) }

    func isCurrentInputFailure(_ generation: UInt64) -> Bool {
        coordinator.isCurrentInputFailure(generation)
    }

    // Calibration holds the microphone too, even when listening is off.
    var hasActiveCapture: Bool {
        coordinator.listeningRequested || coordinator.activeSampleId != nil
    }

    public var isStreamMode: Bool {
        coordinator.isStreamMode
    }

    /// Latest live input RMS (`0.0...1.0`) from the active listening PCM tap.
    public var latestInputRMS: Float {
        coordinator.latestInputRMS
    }

    public func setPlaybackSpeaking(_ speaking: Bool) {
        coordinator.setPlaybackSpeaking(speaking)
    }

    public func setAgentBusy(_ busy: Bool) {
        coordinator.setAgentBusy(busy)
    }

    /// Enables continuous listening for the given `bindingId`.
    /// Requires prior Microphone permission grant and rejects cleanly with
    /// `409 calibration_in_progress` if a calibration sample capture is active.
    public func enable(
        bindingId: String,
        streamMode: Bool = false,
        capture: VoiceCaptureID? = nil,
        discardLivePrefix: Bool = false
    ) throws {
        try coordinator.enable(
            bindingId: bindingId,
            streamMode: streamMode,
            capture: capture,
            discardLivePrefix: discardLivePrefix
        )
    }

    func beginInput(bindingId: String, capture: VoiceCaptureID?) throws -> Task<Void, Error> {
        try coordinator.beginInput(bindingId: bindingId, capture: capture, queue: inputQueue)
    }
    func discardPreparedInput(for id: VoiceCaptureID) { coordinator.discardPreparedInput(for: id) }

    /// Applies the hub's verified speech state in stream mode (speech state plus barge-in); see
    /// `VoiceCaptureCoordinator.applyVerifiedSpeech`.
    @discardableResult
    public func applyVerifiedSpeech(bindingId: String, speaking: Bool) -> Bool {
        coordinator.applyVerifiedSpeech(bindingId: bindingId, speaking: speaking)
    }

    /// Opens the Stage B chunked binary loopback stream (`POST /voice/stream`) for `bindingId`.
    public func openVoiceStream(bindingId: String, streamMode: Bool = true, capture: VoiceCaptureID? = nil) throws -> AsyncStream<Data> {
        try coordinator.openVoiceStream(bindingId: bindingId, streamMode: streamMode, capture: capture)
    }

    /// Starts a bounded, memory-only 16 kHz mono PCM16 calibration capture (`POST /voice/sample`).
    ///
    /// Uses the EXACT same `AVAudioEngine` + `AUVoiceIO` (`setVoiceProcessingEnabled(true)`)
    /// pipeline as Continuous Listening.
    public func startSampleCapture(maxDurationMs: Int = VoiceSampleParams.defaultMaxDurationMs) throws -> VoiceSampleResult {
        try coordinator.startSampleCapture(maxDurationMs: maxDurationMs)
    }

    /// Stops an active (or auto-capped) calibration capture, returning base64 16 kHz PCM16 WAV
    /// from memory and restoring the exact prior listening/engine state.
    public func stopSampleCapture(sampleId: String? = nil) throws -> VoiceSampleResult {
        try coordinator.stopSampleCapture(sampleId: sampleId)
    }

    /// Cancels an active or pending calibration capture, wiping memory and restoring prior mic state.
    public func cancelSampleCapture(sampleId: String? = nil) -> VoiceSampleResult {
        coordinator.cancelSampleCapture(sampleId: sampleId)
    }

    /// Immediately stops audio capture, removes the tap, and deallocates `AVAudioEngine`.
    /// `discardStream: true` drops a half-spoken utterance instead of committing it (Esc, Stop,
    /// HUD dismissed); see `VoiceCaptureCoordinator.disable(discardStream:)`.
    public func disable(discardStream: Bool = false) {
        coordinator.disable(discardStream: discardStream)
    }

    /// Encodes 16-bit signed mono little-endian PCM samples into a RIFF/WAVE container.
    public static func encodeWAV(pcm16: [Int16], sampleRate: Int) -> Data {
        VoiceVADEngine.encodeWAV(pcm16: pcm16, sampleRate: sampleRate)
    }
}

// MARK: - Live AVFoundation / AUVoiceIO Backend

private final class AVAudioEngineHandle: VoiceAudioEngineHandle, @unchecked Sendable {
    private let lock = NSLock()
    private var engine: AVAudioEngine?
    private var configObserver: NSObjectProtocol?
    private var defaultInputListener: AudioObjectPropertyListenerBlock?
    private let listenerQueue = DispatchQueue(label: "com.local-operator.computer.input-route")
    private var inputAddress = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDefaultInputDevice,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )

    init(_ engine: AVAudioEngine) {
        self.engine = engine
    }

    func observeInputChanges(_ notify: @escaping @Sendable () -> Void) {
        lock.withLock {
            guard let engine, configObserver == nil else { return }
            // Neither notification carries device information to the coordinator. A new
            // engine resolves the current default input, sample rate and channel layout.
            configObserver = NotificationCenter.default.addObserver(
                forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil
            ) { _ in notify() }
            let listener: AudioObjectPropertyListenerBlock = { _, _ in notify() }
            if AudioObjectAddPropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &inputAddress, listenerQueue, listener) == noErr {
                defaultInputListener = listener
            } else {
                fputs("[voice] input_observer_unavailable\n", stderr)
            }
        }
    }

    func stop() {
        lock.lock()
        let active = engine
        engine = nil
        let observer = configObserver
        configObserver = nil
        let listener = defaultInputListener
        defaultInputListener = nil
        lock.unlock()
        guard let active else { return }
        if let observer { NotificationCenter.default.removeObserver(observer) }
        if let listener {
            AudioObjectRemovePropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &inputAddress, listenerQueue, listener)
        }
        active.inputNode.removeTap(onBus: 0)
        active.stop()
        active.reset()
    }
}

private final class TapConversionState: @unchecked Sendable {
    private let lock = NSLock()
    private var reusableOutputBuffer: AVAudioPCMBuffer?
    private var fallbackInt16Scratch: [Int16] = []

    init(initialOutputBuffer: AVAudioPCMBuffer?, initialCapacity: Int) {
        self.reusableOutputBuffer = initialOutputBuffer
        self.fallbackInt16Scratch.reserveCapacity(initialCapacity)
    }

    func convertAndForward(
        _ buffer: AVAudioPCMBuffer,
        converter: AVAudioConverter?,
        targetFormat: AVAudioFormat,
        onPCM: @Sendable (UnsafeBufferPointer<Int16>) -> Void
    ) {
        lock.lock()
        defer { lock.unlock() }

        if let converter {
            let ratio = targetFormat.sampleRate / max(1.0, buffer.format.sampleRate)
            let neededCapacity = AVAudioFrameCount(max(1, Int(ceil(Double(buffer.frameLength) * ratio)) + 32))
            if reusableOutputBuffer == nil || (reusableOutputBuffer?.frameCapacity ?? 0) < neededCapacity {
                reusableOutputBuffer = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: neededCapacity)
            }
            guard let outBuf = reusableOutputBuffer else { return }
            outBuf.frameLength = outBuf.frameCapacity
            var provided = false
            var err: NSError?
            let status = converter.convert(to: outBuf, error: &err) { _, outStatus in
                if provided {
                    outStatus.pointee = .noDataNow
                    return nil
                }
                provided = true
                outStatus.pointee = .haveData
                return buffer
            }
            guard status != .error, let ptr = outBuf.int16ChannelData else { return }
            let count = Int(outBuf.frameLength)
            guard count > 0 else { return }
            onPCM(UnsafeBufferPointer(start: ptr[0], count: count))
        } else if let floatPtr = buffer.floatChannelData {
            let count = Int(buffer.frameLength)
            guard count > 0 else { return }
            fallbackInt16Scratch.removeAll(keepingCapacity: true)
            if fallbackInt16Scratch.capacity < count {
                fallbackInt16Scratch.reserveCapacity(count)
            }
            let buf = UnsafeBufferPointer(start: floatPtr[0], count: count)
            for sample in buf {
                fallbackInt16Scratch.append(Int16(max(-1.0, min(1.0, sample)) * 32767.0))
            }
            fallbackInt16Scratch.withUnsafeBufferPointer { onPCM($0) }
        }
    }
}

private final class AVFoundationVoiceBackend: VoiceCaptureBackend, @unchecked Sendable {
    private let targetSampleRate: Double
    private let tapBufferSize: AVAudioFrameCount

    init(targetSampleRate: Double, tapBufferSize: AVAudioFrameCount) {
        self.targetSampleRate = targetSampleRate
        self.tapBufferSize = tapBufferSize
    }

    func microphonePermissionState() -> PermissionState {
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized: return .granted
        case .denied: return .denied
        case .restricted: return .restricted
        case .notDetermined: return .notDetermined
        @unknown default: return .unknown
        }
    }

    var supportsVoiceProcessingFallback: Bool { true }

    func startAudioEngine(onPCM: @escaping @Sendable (UnsafeBufferPointer<Int16>) -> Void) throws -> any VoiceAudioEngineHandle {
        try startAudioEngine(voiceProcessing: true, onPCM: onPCM)
    }

    func startAudioEngine(
        voiceProcessing: Bool,
        onPCM: @escaping @Sendable (UnsafeBufferPointer<Int16>) -> Void
    ) throws -> any VoiceAudioEngineHandle {
        var engine = AVAudioEngine()
        var inputNode = engine.inputNode

        // Enable Apple VoiceProcessingIO AEC when requested so TTS playback doesn't re-trigger VAD
        // and calibration samples use the exact same AUVoiceIO acoustic path as Continuous Listening.
        if voiceProcessing {
            try? inputNode.setVoiceProcessingEnabled(true)
        }

        var hardwareFormat = inputNode.outputFormat(forBus: 0)
        // Right after a fresh macOS Microphone TCC grant (or on some aggregate/Bluetooth routes),
        // VoiceProcessingIO can briefly report a 0 Hz / 0 ch hardware format. Fall back cleanly
        // to a standard input engine without VoiceProcessingIO before reporting unavailable.
        if voiceProcessing && (hardwareFormat.sampleRate <= 0 || hardwareFormat.channelCount == 0) {
            engine.stop()
            engine.reset()
            engine = AVAudioEngine()
            inputNode = engine.inputNode
            hardwareFormat = inputNode.outputFormat(forBus: 0)
        }
        guard hardwareFormat.sampleRate > 0, hardwareFormat.channelCount > 0 else {
            throw ComputerAPIError(
                httpStatus: 503,
                code: "microphone_unavailable",
                message: "No active audio input device available."
            )
        }

        guard let targetFormat = AVAudioFormat(
            commonFormat: .pcmFormatInt16,
            sampleRate: targetSampleRate,
            channels: 1,
            interleaved: true
        ) else {
            throw ComputerAPIError(httpStatus: 500, code: "audio_init_failed", message: "Failed to create 16kHz PCM format.")
        }

        let converter = AVAudioConverter(from: hardwareFormat, to: targetFormat)
        let ratio = targetFormat.sampleRate / max(1.0, hardwareFormat.sampleRate)
        // Generous 4× headroom avoids reallocations even when CoreAudio delivers coalesced tap buffers.
        let initialOutCapacity = AVAudioFrameCount(max(512, Int(ceil(Double(tapBufferSize) * ratio * 4.0)) + 64))
        let preallocatedOut = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: initialOutCapacity)
        let conversionState = TapConversionState(
            initialOutputBuffer: preallocatedOut,
            initialCapacity: Int(initialOutCapacity)
        )

        inputNode.installTap(onBus: 0, bufferSize: tapBufferSize, format: hardwareFormat) { buffer, _ in
            conversionState.convertAndForward(buffer, converter: converter, targetFormat: targetFormat, onPCM: onPCM)
        }

        engine.prepare()
        do {
            try engine.start()
        } catch {
            inputNode.removeTap(onBus: 0)
            throw ComputerAPIError(
                httpStatus: 500,
                code: "audio_start_failed",
                message: "Failed to start audio input."
            )
        }

        return AVAudioEngineHandle(engine)
    }
}
