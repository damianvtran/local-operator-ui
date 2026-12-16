import AVFoundation
import Foundation
import ComputerCore

/// Continuous voice capture manager using `AVAudioEngine` with VoiceProcessingIO AEC
/// and a lightweight RMS energy speech-envelope VAD.
///
/// Hard invariants:
/// 1. **Zero idle mic**: OFF by default — NO `AVAudioEngine` is allocated or started until
///    explicitly toggled ON via an authorized direct-UI gesture or control channel call.
/// 2. **Barge-in**: Detecting speech onset while speaking immediately invokes `onBargeIn`
///    so TTS playback cuts cleanly without waiting for an utterance boundary.
/// 3. **Clean teardown**: Toggling OFF immediately removes the input tap, stops and
///    deallocates `AVAudioEngine`, closing the macOS orange mic indicator dot.
/// 4. **V7 invariant**: Spoken utterances are routed ONLY as text/audio drafts to the bound
///    session; voice NEVER approves guardrails or destructive actions.
public final class VoiceCaptureManager: @unchecked Sendable {
    public struct Utterance: Sendable {
        public let bindingId: String
        public let wavData: Data
        public let durationSeconds: Double
        public let peakRMS: Float
    }

    public typealias SpeechStateCallback = @Sendable (_ speechDetected: Bool) -> Void
    public typealias BargeInCallback = @Sendable () -> Void
    public typealias UtteranceCallback = @Sendable (Utterance) -> Void

    private let lock = NSLock()
    private var audioEngine: AVAudioEngine?
    private var enabled = false
    private var activeBindingId: String?
    private var isSpeakingPlayback = false

    // Lightweight RMS speech-envelope VAD state (16 kHz mono PCM)
    private var inSpeech = false
    private var speechFrames: [Int16] = []
    private var silenceFrameCount: Int = 0
    private var peakRMS: Float = 0
    private let targetSampleRate: Double = 16_000.0
    private let speechOnsetRMSThreshold: Float = 0.018
    private let speechReleaseRMSThreshold: Float = 0.010
    private let trailingSilenceSamples: Int = 11_200 // 700 ms at 16 kHz
    private let minUtteranceSamples: Int = 4_000 // 250 ms minimum
    private let maxUtteranceSamples: Int = 16_000 * 30 // 30 s cap

    private var onSpeechStateChanged: SpeechStateCallback?
    private var onBargeIn: BargeInCallback?
    private var onUtterance: UtteranceCallback?

    public init() {}

    deinit {
        disable()
    }

    public func setCallbacks(
        onSpeechStateChanged: @escaping SpeechStateCallback,
        onBargeIn: @escaping BargeInCallback,
        onUtterance: @escaping UtteranceCallback
    ) {
        lock.lock()
        self.onSpeechStateChanged = onSpeechStateChanged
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
            activeBindingId = bindingId
            lock.unlock()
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
        let bufferSize: AVAudioFrameCount = 1024

        inputNode.installTap(onBus: 0, bufferSize: bufferSize, format: hardwareFormat) { [weak self] buffer, _ in
            self?.processAudioBuffer(buffer, converter: converter, targetFormat: targetFormat)
        }

        engine.prepare()
        do {
            try engine.start()
        } catch {
            inputNode.removeTap(onBus: 0)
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
        inSpeech = false
        speechFrames.removeAll(keepingCapacity: false)
        silenceFrameCount = 0
        peakRMS = 0
        lock.unlock()
    }

    /// Immediately stops audio capture, removes the tap, and deallocates `AVAudioEngine`.
    public func disable() {
        lock.lock()
        let engine = audioEngine
        audioEngine = nil
        let wasInSpeech = inSpeech
        enabled = false
        activeBindingId = nil
        inSpeech = false
        speechFrames.removeAll(keepingCapacity: false)
        silenceFrameCount = 0
        peakRMS = 0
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

    // MARK: - RMS Energy VAD & WAV Packaging

    private func processAudioBuffer(
        _ buffer: AVAudioPCMBuffer,
        converter: AVAudioConverter?,
        targetFormat: AVAudioFormat
    ) {
        let samples: [Int16]
        if let converter {
            let ratio = targetFormat.sampleRate / buffer.format.sampleRate
            let outCapacity = AVAudioFrameCount(max(1, Int(Double(buffer.frameLength) * ratio) + 16))
            guard let outBuf = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: outCapacity) else { return }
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
            samples = Array(UnsafeBufferPointer(start: ptr[0], count: count))
        } else if let floatPtr = buffer.floatChannelData {
            let count = Int(buffer.frameLength)
            let buf = UnsafeBufferPointer(start: floatPtr[0], count: count)
            samples = buf.map { Int16(max(-1.0, min(1.0, $0)) * 32767.0) }
        } else {
            return
        }

        guard !samples.isEmpty else { return }

        // Compute normalized RMS envelope in [0, 1].
        var sumSq: Double = 0
        for s in samples {
            let norm = Double(s) / 32768.0
            sumSq += norm * norm
        }
        let rms = Float(sqrt(sumSq / Double(samples.count)))

        var triggerBargeIn = false
        var speechTransition: Bool?
        var completedUtterance: Utterance?
        var stateCb: SpeechStateCallback?
        var bargeInCb: BargeInCallback?
        var utteranceCb: UtteranceCallback?

        lock.lock()
        guard enabled, let bindingId = activeBindingId else {
            lock.unlock()
            return
        }
        stateCb = onSpeechStateChanged
        bargeInCb = onBargeIn
        utteranceCb = onUtterance

        if !inSpeech {
            if rms >= speechOnsetRMSThreshold {
                inSpeech = true
                speechTransition = true
                silenceFrameCount = 0
                peakRMS = rms
                speechFrames.removeAll(keepingCapacity: true)
                speechFrames.append(contentsOf: samples)
                if isSpeakingPlayback {
                    isSpeakingPlayback = false
                    triggerBargeIn = true
                }
            }
        } else {
            speechFrames.append(contentsOf: samples)
            peakRMS = max(peakRMS, rms)
            if rms < speechReleaseRMSThreshold {
                silenceFrameCount += samples.count
            } else {
                silenceFrameCount = 0
            }

            if silenceFrameCount >= trailingSilenceSamples || speechFrames.count >= maxUtteranceSamples {
                inSpeech = false
                speechTransition = false
                if speechFrames.count >= minUtteranceSamples {
                    let wav = Self.encodeWAV(pcm16: speechFrames, sampleRate: Int(targetSampleRate))
                    let duration = Double(speechFrames.count) / targetSampleRate
                    completedUtterance = Utterance(
                        bindingId: bindingId,
                        wavData: wav,
                        durationSeconds: duration,
                        peakRMS: peakRMS
                    )
                }
                speechFrames.removeAll(keepingCapacity: false)
                silenceFrameCount = 0
                peakRMS = 0
            }
        }
        lock.unlock()

        if triggerBargeIn {
            bargeInCb?()
        }
        if let speechTransition {
            stateCb?(speechTransition)
        }
        if let completedUtterance {
            utteranceCb?(completedUtterance)
        }
    }

    /// Encodes 16-bit signed mono little-endian PCM samples into a RIFF/WAVE container.
    public static func encodeWAV(pcm16: [Int16], sampleRate: Int) -> Data {
        let numChannels: UInt16 = 1
        let bitsPerSample: UInt16 = 16
        let byteRate = UInt32(sampleRate) * UInt32(numChannels) * UInt32(bitsPerSample / 8)
        let blockAlign = numChannels * (bitsPerSample / 8)
        let dataSize = UInt32(pcm16.count * MemoryLayout<Int16>.size)
        let riffSize = UInt32(36) + dataSize

        var data = Data(capacity: Int(44 + dataSize))
        data.append(contentsOf: "RIFF".utf8)
        appendLE(&data, riffSize)
        data.append(contentsOf: "WAVE".utf8)
        data.append(contentsOf: "fmt ".utf8)
        appendLE(&data, UInt32(16)) // PCM chunk size
        appendLE(&data, UInt16(1))  // PCM format
        appendLE(&data, numChannels)
        appendLE(&data, UInt32(sampleRate))
        appendLE(&data, byteRate)
        appendLE(&data, blockAlign)
        appendLE(&data, bitsPerSample)
        data.append(contentsOf: "data".utf8)
        appendLE(&data, dataSize)

        pcm16.withUnsafeBufferPointer { buf in
            if let base = buf.baseAddress {
                let raw = UnsafeRawBufferPointer(start: base, count: Int(dataSize))
                data.append(contentsOf: raw)
            }
        }
        return data
    }

    private static func appendLE<T: FixedWidthInteger>(_ data: inout Data, _ value: T) {
        var le = value.littleEndian
        withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
    }
}
