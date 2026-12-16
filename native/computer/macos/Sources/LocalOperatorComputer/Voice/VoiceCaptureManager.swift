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
        let status = AVCaptureDevice.authorizationStatus(for: .audio)
        guard status == .authorized else {
            throw ComputerAPIError(
                httpStatus: 403,
                code: "permission_denied",
                message: "Microphone permission is required before enabling continuous listening.",
                details: [
                    "permission": .string("microphone"),
                    "state": .string(microphonePermissionState().rawValue),
                ]
            )
        }

        lock.lock()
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

        let engine = AVAudioEngine()
        let inputNode = engine.inputNode

        // Enable Apple VoiceProcessingIO AEC when supported so TTS playback doesn't re-trigger VAD.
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
        vadEngine.reset()
        vadEngine.transitionBinding(to: bindingId)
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
        enabled = true
        activeBindingId = bindingId
        lock.unlock()
    }

    /// Immediately stops audio capture, removes the tap, and deallocates `AVAudioEngine`.
    public func disable() {
        lock.lock()
        let engine = audioEngine
        audioEngine = nil
        let wasInSpeech = vadEngine.isInSpeech
        enabled = false
        activeBindingId = nil
        vadEngine.reset()
        vadEngine.clearBinding()
        reusableOutputBuffer = nil
        fallbackInt16Scratch.removeAll(keepingCapacity: false)
        let stateCb = onSpeechStateChanged
        lock.unlock()

        if let engine {
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
            engine.reset()
        }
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

        lock.lock()
        guard enabled, let bindingId = activeBindingId else {
            lock.unlock()
            return
        }
        stateCb = onSpeechStateChanged
        onsetCb = onSpeechOnset
        bargeInCb = onBargeIn
        utteranceCb = onUtterance

        let vadEvents: [VoiceVADEngine.Event]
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
            vadEvents = vadEngine.process(UnsafeBufferPointer(start: ptr[0], count: count))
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
            vadEvents = vadEngine.process(fallbackInt16Scratch)
        } else {
            lock.unlock()
            return
        }

        for ev in vadEvents {
            switch ev {
            case let .speechOnset(onsetDetectMs):
                speechTransitions.append(true)
                onsetEvents.append((bindingId: bindingId, onsetDetectMs: onsetDetectMs))
                if isSpeakingPlayback {
                    isSpeakingPlayback = false
                    triggerBargeIn = true
                }
            case .speechEnded:
                speechTransitions.append(false)
            case let .utterance(u):
                completedUtterances.append(
                    Utterance(
                        bindingId: bindingId,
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
