import AVFoundation
import Foundation
import ComputerCore

/// Continuous voice capture manager using `AVAudioEngine` with VoiceProcessingIO AEC
/// and `VoiceVADEngine` (250 ms pre-speech ring buffer, adaptive noise-floor EMA,
/// dual-threshold 260/340 ms endpointing, trailing dead-air WAV trim, and early `voice_onset`).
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
    public struct Utterance: Sendable {
        public let bindingId: String
        public let wavData: Data
        public let durationSeconds: Double
        public let peakRMS: Float
        public let metrics: VoiceLatencyMetrics
    }

    public typealias SpeechStateCallback = @Sendable (_ speechDetected: Bool) -> Void
    public typealias SpeechOnsetCallback = @Sendable (_ bindingId: String, _ onsetDetectMs: Double) -> Void
    public typealias BargeInCallback = @Sendable () -> Void
    public typealias UtteranceCallback = @Sendable (Utterance) -> Void

    private let lock = NSLock()
    private var audioEngine: AVAudioEngine?
    private var enabled = false
    private var activeBindingId: String?
    private var isSpeakingPlayback = false

    // Bounded memory-only single-clip calibration sample state (`POST /voice/sample`).
    // Never writes temp files to disk (RFC §6.1) and cleanly pauses/restores continuous listening.
    private var activeSample: VoiceSampleAccumulator?
    private var completedSample: VoiceSampleAccumulator?
    private var sampleAutoCapTimer: DispatchWorkItem?
    private let teardownQueue = DispatchQueue(label: "com.local-operator.computer.voice-teardown", qos: .userInitiated)

    private let targetSampleRate: Double = 16_000.0
    private let tapBufferSize: AVAudioFrameCount = 512 // ~10.6 ms at 48 kHz
    private let vadEngine = VoiceVADEngine()
    // Pre-allocated output buffer reused across audio tap callbacks (guarded by audio tap thread / lock).
    private var reusableOutputBuffer: AVAudioPCMBuffer?
    private var fallbackInt16Scratch: [Int16] = []

    private var onSpeechStateChanged: SpeechStateCallback?
    private var onSpeechOnset: SpeechOnsetCallback?
    private var onBargeIn: BargeInCallback?
    private var onUtterance: UtteranceCallback?

    public init() {}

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

    /// Read-only Microphone permission status (never prompts!).
    public func microphonePermissionState() -> PermissionState {
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized: return .granted
        case .denied: return .denied
        case .restricted: return .restricted
        case .notDetermined: return .notDetermined
        @unknown default: return .unknown
        }
    }

    public var isListening: Bool {
        lock.lock()
        defer { lock.unlock() }
        return enabled && audioEngine != nil
    }

    public func setPlaybackSpeaking(_ speaking: Bool) {
        lock.lock()
        isSpeakingPlayback = speaking
        lock.unlock()
    }

    /// Enables continuous listening for the given `bindingId`.
    /// Requires prior Microphone permission grant — never silently triggers capture without it.
    public func enable(bindingId: String) throws {
        try requireMicrophonePermission("Microphone permission is required before enabling continuous listening.")

        lock.lock()
        // If an unattached calibration sample owned the engine, cancel it so continuous listening starts cleanly.
        if !enabled, activeSample != nil {
            activeSample = nil
            completedSample = nil
            sampleAutoCapTimer?.cancel()
            sampleAutoCapTimer = nil
            let staleEngine = audioEngine
            audioEngine = nil
            reusableOutputBuffer = nil
            lock.unlock()
            teardownEngine(staleEngine)
            lock.lock()
        }
        if enabled, audioEngine != nil {
            var wasInSpeech = false
            var stateCb: SpeechStateCallback?
            if activeBindingId != bindingId {
                // Wipe pre-roll ring buffer, pending onset frames, residual samples, and active
                // speech state under lock before switching sessions so zero audio from the prior
                // binding can leak into the new binding's first utterance.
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
        lock.unlock()

        try startAudioEngine(forContinuousListeningBinding: bindingId)
    }

    /// Starts a bounded, memory-only 16 kHz mono PCM16 calibration capture (`POST /voice/sample`).
    ///
    /// Uses the EXACT same `AVAudioEngine` + `AUVoiceIO` (`setVoiceProcessingEnabled(true)`)
    /// pipeline as Continuous Listening:
    /// - Requires prior macOS Microphone permission (`403 permission_denied`; never prompts).
    /// - If Continuous Listening is active, cleanly pauses VAD dispatch so calibration speech
    ///   never leaks into the active chat session, and restores listening on stop/cancel/auto-cap.
    /// - If Continuous Listening is OFF, starts a temporary engine and tears it down immediately
    ///   on stop/cancel/auto-cap so the macOS orange mic indicator dot closes immediately.
    public func startSampleCapture(maxDurationMs: Int = VoiceSampleParams.defaultMaxDurationMs) throws -> VoiceSampleResult {
        try requireMicrophonePermission("Microphone permission is required before capturing a calibration sample.")

        let clampedMs = max(VoiceSampleParams.minMaxDurationMs, min(VoiceSampleParams.maxMaxDurationMs, maxDurationMs))
        let sampleId = UUID().uuidString.lowercased()
        let accumulator = VoiceSampleAccumulator(
            sampleId: sampleId,
            sampleRate: Int(targetSampleRate),
            maxDurationMs: clampedMs
        )

        var wasInSpeech = false
        var stateCb: SpeechStateCallback?
        var needsEngineStart = false

        lock.lock()
        // Abort any stale sample capture so a crashed renderer can never wedge the mic.
        sampleAutoCapTimer?.cancel()
        sampleAutoCapTimer = nil
        completedSample = nil
        activeSample = accumulator

        if enabled, audioEngine != nil {
            // Pause continuous-listening VAD dispatch and flush partial speech so zero calibration audio leaks.
            wasInSpeech = vadEngine.isInSpeech
            vadEngine.reset(resetNoiseFloor: false)
            stateCb = onSpeechStateChanged
            needsEngineStart = false
        } else if audioEngine == nil {
            needsEngineStart = true
        }
        lock.unlock()

        if wasInSpeech {
            stateCb?(false)
        }

        if needsEngineStart {
            do {
                try startAudioEngine(forContinuousListeningBinding: nil)
            } catch {
                lock.lock()
                if activeSample?.sampleId == sampleId {
                    activeSample = nil
                }
                lock.unlock()
                throw error
            }
        }

        // Wall-clock safety cap slightly beyond sample count cap (in case hardware delivers silence/stalls).
        let capWork = DispatchWorkItem { [weak self] in
            self?.finishSampleOnAutoCap(sampleId: sampleId)
        }
        lock.lock()
        if activeSample?.sampleId == sampleId {
            sampleAutoCapTimer = capWork
            teardownQueue.asyncAfter(deadline: .now() + .milliseconds(clampedMs + 250), execute: capWork)
        }
        lock.unlock()

        return VoiceSampleResult(recording: true, sampleId: sampleId)
    }

    /// Stops an active (or auto-capped) calibration capture, returning base64 16 kHz PCM16 WAV
    /// from memory and restoring the exact prior listening/engine state.
    public func stopSampleCapture(sampleId: String? = nil) throws -> VoiceSampleResult {
        var finished: VoiceSampleAccumulator?
        var engineToStop: AVAudioEngine?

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
        } else {
            lock.unlock()
            throw ComputerAPIError(
                httpStatus: 409,
                code: "no_active_sample",
                message: "No calibration sample capture is currently active."
            )
        }

        sampleAutoCapTimer?.cancel()
        sampleAutoCapTimer = nil

        if enabled {
            // Restore Continuous Listening cleanly with zero residual calibration audio in VAD.
            vadEngine.reset(resetNoiseFloor: false)
        } else {
            engineToStop = audioEngine
            audioEngine = nil
            reusableOutputBuffer = nil
            fallbackInt16Scratch.removeAll(keepingCapacity: false)
        }
        lock.unlock()

        teardownEngine(engineToStop)

        guard let clip = finished else {
            throw ComputerAPIError(httpStatus: 409, code: "no_active_sample", message: "Calibration sample clip was empty.")
        }
        return clip.toCompletedResult()
    }

    /// Cancels an active or pending calibration capture, wiping memory and restoring prior mic state.
    public func cancelSampleCapture(sampleId: String? = nil) -> VoiceSampleResult {
        var cancelledId = sampleId
        var engineToStop: AVAudioEngine?

        lock.lock()
        if let active = activeSample, sampleId == nil || sampleId == active.sampleId {
            cancelledId = active.sampleId
            activeSample = nil
        }
        if let completed = completedSample, sampleId == nil || sampleId == completed.sampleId {
            cancelledId = cancelledId ?? completed.sampleId
            completedSample = nil
        }
        sampleAutoCapTimer?.cancel()
        sampleAutoCapTimer = nil

        if enabled {
            vadEngine.reset(resetNoiseFloor: false)
        } else if activeSample == nil {
            engineToStop = audioEngine
            audioEngine = nil
            reusableOutputBuffer = nil
            fallbackInt16Scratch.removeAll(keepingCapacity: false)
        }
        lock.unlock()

        teardownEngine(engineToStop)

        return VoiceSampleResult(recording: false, sampleId: cancelledId, cancelled: true)
    }

    private func finishSampleOnAutoCap(sampleId: String) {
        var engineToStop: AVAudioEngine?
        lock.lock()
        guard let active = activeSample, active.sampleId == sampleId else {
            lock.unlock()
            return
        }
        activeSample = nil
        completedSample = active
        sampleAutoCapTimer?.cancel()
        sampleAutoCapTimer = nil

        if enabled {
            // Immediately resume Continuous Listening cleanly once calibration sample hits cap.
            vadEngine.reset(resetNoiseFloor: false)
        } else {
            // Immediately tear down AVAudioEngine so the macOS orange mic indicator closes.
            engineToStop = audioEngine
            audioEngine = nil
            reusableOutputBuffer = nil
            fallbackInt16Scratch.removeAll(keepingCapacity: false)
        }
        // Expire uncollected auto-capped audio from memory after 30 s so memory never lingers.
        teardownQueue.asyncAfter(deadline: .now() + .seconds(30)) { [weak self] in
            guard let self else { return }
            self.lock.lock()
            if self.completedSample?.sampleId == sampleId {
                self.completedSample = nil
            }
            self.lock.unlock()
        }
        lock.unlock()

        teardownEngine(engineToStop)
    }

    private func requireMicrophonePermission(_ message: String) throws {
        let status = AVCaptureDevice.authorizationStatus(for: .audio)
        guard status == .authorized else {
            throw ComputerAPIError(
                httpStatus: 403,
                code: "permission_denied",
                message: message,
                details: [
                    "permission": .string("microphone"),
                    "state": .string(microphonePermissionState().rawValue),
                ]
            )
        }
    }

    private func startAudioEngine(forContinuousListeningBinding bindingId: String?) throws {
        let engine = AVAudioEngine()
        let inputNode = engine.inputNode

        // Enable Apple VoiceProcessingIO AEC when supported so TTS playback doesn't re-trigger VAD
        // and calibration samples use the exact same AUVoiceIO acoustic path as Continuous Listening.
        try? inputNode.setVoiceProcessingEnabled(true)

        let hardwareFormat = inputNode.outputFormat(forBus: 0)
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

        lock.lock()
        reusableOutputBuffer = preallocatedOut
        fallbackInt16Scratch.removeAll(keepingCapacity: true)
        fallbackInt16Scratch.reserveCapacity(Int(initialOutCapacity))
        if let bindingId {
            vadEngine.reset()
            vadEngine.transitionBinding(to: bindingId)
        }
        lock.unlock()

        inputNode.installTap(onBus: 0, bufferSize: tapBufferSize, format: hardwareFormat) { [weak self] buffer, _ in
            self?.processAudioBuffer(buffer, converter: converter, targetFormat: targetFormat)
        }

        engine.prepare()
        do {
            try engine.start()
        } catch {
            inputNode.removeTap(onBus: 0)
            lock.lock()
            reusableOutputBuffer = nil
            lock.unlock()
            throw ComputerAPIError(
                httpStatus: 500,
                code: "audio_start_failed",
                message: "Failed to start AVAudioEngine: \(error.localizedDescription)"
            )
        }

        lock.lock()
        audioEngine = engine
        if let bindingId {
            enabled = true
            activeBindingId = bindingId
        }
        lock.unlock()
    }

    private func teardownEngine(_ engine: AVAudioEngine?) {
        guard let engine else { return }
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
        engine.reset()
    }

    /// Immediately stops audio capture, removes the tap, and deallocates `AVAudioEngine`.
    public func disable() {
        lock.lock()
        let engine = audioEngine
        audioEngine = nil
        let wasInSpeech = vadEngine.isInSpeech
        enabled = false
        activeBindingId = nil
        activeSample = nil
        completedSample = nil
        sampleAutoCapTimer?.cancel()
        sampleAutoCapTimer = nil
        vadEngine.reset()
        vadEngine.clearBinding()
        reusableOutputBuffer = nil
        fallbackInt16Scratch.removeAll(keepingCapacity: false)
        let stateCb = onSpeechStateChanged
        lock.unlock()

        teardownEngine(engine)
        if wasInSpeech {
            stateCb?(false)
        }
    }

    // MARK: - Realtime-Safe Audio Tap -> VoiceVADEngine

    private func processAudioBuffer(
        _ buffer: AVAudioPCMBuffer,
        converter: AVAudioConverter?,
        targetFormat: AVAudioFormat
    ) {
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
        let capturingSample = activeSample != nil
        guard capturingSample || (enabled && activeBindingId != nil) else {
            lock.unlock()
            return
        }
        let bindingId = activeBindingId
        stateCb = onSpeechStateChanged
        onsetCb = onSpeechOnset
        bargeInCb = onBargeIn
        utteranceCb = onUtterance

        var convertedPtr: UnsafeBufferPointer<Int16>?
        if let converter {
            let ratio = targetFormat.sampleRate / max(1.0, buffer.format.sampleRate)
            let neededCapacity = AVAudioFrameCount(max(1, Int(ceil(Double(buffer.frameLength) * ratio)) + 32))
            if reusableOutputBuffer == nil || (reusableOutputBuffer?.frameCapacity ?? 0) < neededCapacity {
                reusableOutputBuffer = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: neededCapacity)
            }
            guard let outBuf = reusableOutputBuffer else {
                lock.unlock()
                return
            }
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
            guard status != .error, let ptr = outBuf.int16ChannelData else {
                lock.unlock()
                return
            }
            let count = Int(outBuf.frameLength)
            guard count > 0 else {
                lock.unlock()
                return
            }
            convertedPtr = UnsafeBufferPointer(start: ptr[0], count: count)
        } else if let floatPtr = buffer.floatChannelData {
            let count = Int(buffer.frameLength)
            guard count > 0 else {
                lock.unlock()
                return
            }
            fallbackInt16Scratch.removeAll(keepingCapacity: true)
            if fallbackInt16Scratch.capacity < count {
                fallbackInt16Scratch.reserveCapacity(count)
            }
            let buf = UnsafeBufferPointer(start: floatPtr[0], count: count)
            for sample in buf {
                fallbackInt16Scratch.append(Int16(max(-1.0, min(1.0, sample)) * 32767.0))
            }
        } else {
            lock.unlock()
            return
        }

        // While capturing a calibration sample, route converted 16 kHz PCM exclusively into the
        // bounded in-memory accumulator — never dispatching utterances or onsets to chat sessions.
        if capturingSample {
            let hitCap: Bool
            if let ptr = convertedPtr {
                hitCap = activeSample?.append(ptr) ?? false
            } else {
                hitCap = activeSample?.append(fallbackInt16Scratch) ?? false
            }
            if hitCap {
                autoCapSampleId = activeSample?.sampleId
            }
            lock.unlock()
            if let cappedId = autoCapSampleId {
                teardownQueue.async { [weak self] in
                    self?.finishSampleOnAutoCap(sampleId: cappedId)
                }
            }
            return
        }

        guard let activeBinding = bindingId else {
            lock.unlock()
            return
        }
        let vadEvents: [VoiceVADEngine.Event]
        if let ptr = convertedPtr {
            vadEvents = vadEngine.process(ptr)
        } else {
            vadEvents = vadEngine.process(fallbackInt16Scratch)
        }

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

    /// Encodes 16-bit signed mono little-endian PCM samples into a RIFF/WAVE container.
    public static func encodeWAV(pcm16: [Int16], sampleRate: Int) -> Data {
        VoiceVADEngine.encodeWAV(pcm16: pcm16, sampleRate: sampleRate)
    }
}
