import AudioToolbox
import AVFoundation
import CoreAudio
import Foundation
import ComputerCore

/// Continuous voice capture manager using CoreAudio `AudioQueueNewInput` (16 kHz mono PCM16,
/// ~34 ms warm restart, zero 9-channel `AUVoiceIO` cold-start stall or audio ducking) with
/// automatic `AVAudioEngine` fallback and `VoiceVADEngine` (250 ms pre-speech ring buffer,
/// adaptive noise-floor EMA, dual-threshold 260/340 ms endpointing, trailing dead-air WAV
/// trim, and early `voice_onset`).
///
/// Lifecycle, locking, watchdog deadlines, stale-cancel isolation, and conflict rejection
/// live in `ComputerCore.VoiceCaptureCoordinator` so the exact production state machine is
/// unit-tested directly without requiring live microphone hardware.
///
/// Hard invariants:
/// 1. **Zero idle mic**: OFF by default — NO audio input queue or `AVAudioEngine` is allocated
///    or started until explicitly toggled ON via an authorized direct-UI gesture or control
///    channel call.
/// 2. **Barge-in & early onset**: Detecting speech onset immediately invokes `onSpeechOnset`
///    (and `onBargeIn` when TTS is speaking) so TTS playback cuts cleanly and STT pre-warms
///    without waiting for an utterance boundary.
/// 3. **Realtime-safe capture**: 20 ms (`320`-sample / `640`-byte) pre-allocated `AudioQueue`
///    buffers deliver 16 kHz mono Int16 LE directly from CoreAudio with zero per-callback
///    allocations; fallback `AVAudioEngine` reuses a pre-allocated output `AVAudioPCMBuffer`.
/// 4. **Clean teardown**: Toggling OFF immediately stops and synchronously disposes the active
///    `AudioQueue` (or stops/resets fallback `AVAudioEngine`), closing the macOS orange mic
///    indicator dot with zero callback use-after-free.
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
    /// Uses the EXACT same CoreAudio `AudioQueueNewInput` 16 kHz mono PCM16 pipeline as
    /// Continuous Listening.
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

// MARK: - Live CoreAudio AudioQueue (Primary) + AVFoundation Fallback Backend

/// Realtime-safe bridge owned across CoreAudio's `AudioQueueInputCallback` C function pointer.
///
/// Memory-safety invariant:
/// `AudioQueueVoiceHandle` retains one `Unmanaged` reference before `AudioQueueNewInput` and
/// releases it STRICTLY AFTER `AudioQueueStop(queue, true)` + `AudioQueueDispose(queue, true)`
/// return synchronously, guaranteeing CoreAudio's internal callback thread has exited cleanly
/// with zero possibility of use-after-free.
final class AudioQueueCallbackContext: @unchecked Sendable {
    private let lock = NSLock()
    private var stopped = false
    let onPCM: @Sendable (UnsafeBufferPointer<Int16>) -> Void

    init(onPCM: @escaping @Sendable (UnsafeBufferPointer<Int16>) -> Void) {
        self.onPCM = onPCM
    }

    var isStopped: Bool {
        lock.withLock { stopped }
    }

    func markStopped() {
        lock.withLock { stopped = true }
    }

    func handleSamples(
        _ samples: UnsafeBufferPointer<Int16>,
        reenqueue: () -> Void
    ) {
        guard !lock.withLock({ stopped }) else { return }
        if !samples.isEmpty {
            onPCM(samples)
        }
        // Re-check after onPCM so a concurrent stop() never needlessly re-enqueues onto a stopping queue.
        guard !lock.withLock({ stopped }) else { return }
        reenqueue()
    }

    func handleBuffer(queue: AudioQueueRef, buffer: AudioQueueBufferRef) {
        let byteCount = Int(buffer.pointee.mAudioDataByteSize)
        let sampleCount = byteCount / MemoryLayout<Int16>.size
        if sampleCount > 0 {
            let ptr = buffer.pointee.mAudioData.bindMemory(to: Int16.self, capacity: sampleCount)
            handleSamples(UnsafeBufferPointer(start: ptr, count: sampleCount)) {
                AudioQueueEnqueueBuffer(queue, buffer, 0, nil)
            }
        } else {
            // CoreAudio may deliver a 0-byte buffer during startup or route transitions;
            // re-enqueue while still active so the ring of 6 buffers stays full.
            handleSamples(UnsafeBufferPointer(start: nil, count: 0)) {
                AudioQueueEnqueueBuffer(queue, buffer, 0, nil)
            }
        }
    }
}

private let audioQueueInputCallback: AudioQueueInputCallback = {
    inUserData, inAQ, inBuffer, _, _, _ in
    guard let inUserData else { return }
    let context = Unmanaged<AudioQueueCallbackContext>.fromOpaque(inUserData).takeUnretainedValue()
    context.handleBuffer(queue: inAQ, buffer: inBuffer)
}

/// Low-latency CoreAudio `AudioQueueNewInput` capture handle.
///
/// Why AudioQueue instead of `AVAudioEngine` + `AUVoiceIO` (`setVoiceProcessingEnabled(true)`):
/// Live hardware benchmarks on macOS show `AUVoiceIO` stalls for ~4.0 seconds on cold start
/// (and ~4.9 s to first non-zero sample) while exposing a 9-channel aggregate bus that ducks
/// system audio and clips the user's entire first utterance after `Option+Space`.
/// `AudioQueueNewInput` at 16 kHz mono Int16 LE packed starts in ~34 ms on every reopen
/// (~98 ms to first non-zero sample — 50× faster), delivers crisp 1-channel PCM16 directly
/// from CoreAudio with zero downmix attenuation, and never ducks system audio.
final class AudioQueueVoiceHandle: VoiceAudioEngineHandle, @unchecked Sendable {
    static let defaultBufferCount: Int = 6
    static let defaultBufferDurationSeconds: Double = 0.020 // 20 ms -> 320 samples / 640 bytes @ 16 kHz

    private static let defaultInputAddress = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDefaultInputDevice,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )

    private let lock = NSLock()
    private var queue: AudioQueueRef?
    private var callbackContext: AudioQueueCallbackContext?
    private var retainedContextPtr: UnsafeMutableRawPointer?
    private var defaultInputListener: AudioObjectPropertyListenerBlock?
    private let listenerQueue = DispatchQueue(label: "com.local-operator.computer.audio-queue-route")

    static func makeInputFormat(sampleRate: Double = 16_000.0) -> AudioStreamBasicDescription {
        let bytesPerSample = UInt32(MemoryLayout<Int16>.size)
        return AudioStreamBasicDescription(
            mSampleRate: sampleRate,
            mFormatID: kAudioFormatLinearPCM,
            mFormatFlags: kLinearPCMFormatFlagIsSignedInteger | kLinearPCMFormatFlagIsPacked,
            mBytesPerPacket: bytesPerSample,
            mFramesPerPacket: 1,
            mBytesPerFrame: bytesPerSample,
            mChannelsPerFrame: 1,
            mBitsPerChannel: bytesPerSample * 8,
            mReserved: 0
        )
    }

    static func samplesPerBuffer(sampleRate: Double = 16_000.0) -> Int {
        max(160, Int((sampleRate * defaultBufferDurationSeconds).rounded()))
    }

    static func bytesPerBuffer(sampleRate: Double = 16_000.0) -> UInt32 {
        UInt32(samplesPerBuffer(sampleRate: sampleRate) * MemoryLayout<Int16>.size)
    }

    private static func hasDefaultInputDevice() -> Bool {
        var deviceID = AudioDeviceID(kAudioObjectUnknown)
        var dataSize = UInt32(MemoryLayout<AudioDeviceID>.size)
        var address = defaultInputAddress
        let status = AudioObjectGetPropertyData(
            AudioObjectID(kAudioObjectSystemObject),
            &address,
            0,
            nil,
            &dataSize,
            &deviceID
        )
        return status == noErr && deviceID != AudioDeviceID(kAudioObjectUnknown)
    }

    static func start(
        sampleRate: Double = 16_000.0,
        onPCM: @escaping @Sendable (UnsafeBufferPointer<Int16>) -> Void
    ) throws -> AudioQueueVoiceHandle {
        guard hasDefaultInputDevice() else {
            throw ComputerAPIError(
                httpStatus: 503,
                code: "microphone_unavailable",
                message: "No active audio input device available."
            )
        }

        var format = makeInputFormat(sampleRate: sampleRate)
        let context = AudioQueueCallbackContext(onPCM: onPCM)
        let contextPtr = Unmanaged.passRetained(context).toOpaque()

        var rawQueue: AudioQueueRef?
        let createStatus = AudioQueueNewInput(
            &format,
            audioQueueInputCallback,
            contextPtr,
            nil, // CoreAudio internal audio queue thread (realtime-safe, no RunLoop dependency)
            nil,
            0,
            &rawQueue
        )
        guard createStatus == noErr, let queue = rawQueue else {
            context.markStopped()
            Unmanaged<AudioQueueCallbackContext>.fromOpaque(contextPtr).release()
            throw ComputerAPIError(
                httpStatus: 500,
                code: "audio_init_failed",
                message: "AudioQueueNewInput failed (status \(createStatus))."
            )
        }

        func cleanupFailedStart() {
            context.markStopped()
            AudioQueueStop(queue, true)
            AudioQueueDispose(queue, true)
            Unmanaged<AudioQueueCallbackContext>.fromOpaque(contextPtr).release()
        }

        let bufferBytes = bytesPerBuffer(sampleRate: sampleRate)
        for _ in 0..<defaultBufferCount {
            var buffer: AudioQueueBufferRef?
            let allocStatus = AudioQueueAllocateBuffer(queue, bufferBytes, &buffer)
            guard allocStatus == noErr, let allocated = buffer else {
                cleanupFailedStart()
                throw ComputerAPIError(
                    httpStatus: 500,
                    code: "audio_init_failed",
                    message: "AudioQueueAllocateBuffer failed (status \(allocStatus))."
                )
            }
            let enqueueStatus = AudioQueueEnqueueBuffer(queue, allocated, 0, nil)
            guard enqueueStatus == noErr else {
                cleanupFailedStart()
                throw ComputerAPIError(
                    httpStatus: 500,
                    code: "audio_init_failed",
                    message: "AudioQueueEnqueueBuffer failed (status \(enqueueStatus))."
                )
            }
        }

        let startStatus = AudioQueueStart(queue, nil)
        guard startStatus == noErr else {
            cleanupFailedStart()
            throw ComputerAPIError(
                httpStatus: 500,
                code: "audio_start_failed",
                message: "AudioQueueStart failed (status \(startStatus))."
            )
        }

        return AudioQueueVoiceHandle(queue: queue, callbackContext: context, retainedContextPtr: contextPtr)
    }

    private init(
        queue: AudioQueueRef,
        callbackContext: AudioQueueCallbackContext,
        retainedContextPtr: UnsafeMutableRawPointer
    ) {
        self.queue = queue
        self.callbackContext = callbackContext
        self.retainedContextPtr = retainedContextPtr
    }

    deinit {
        stop()
    }

    func observeInputChanges(_ notify: @escaping @Sendable () -> Void) {
        lock.withLock {
            guard queue != nil, defaultInputListener == nil, let context = callbackContext else { return }
            let listener: AudioObjectPropertyListenerBlock = { _, _ in
                guard !context.isStopped else { return }
                notify()
            }
            var address = Self.defaultInputAddress
            if AudioObjectAddPropertyListenerBlock(
                AudioObjectID(kAudioObjectSystemObject),
                &address,
                listenerQueue,
                listener
            ) == noErr {
                defaultInputListener = listener
            } else {
                fputs("[voice] input_observer_unavailable\n", stderr)
            }
        }
    }

    func stop() {
        let (activeQueue, activeContext, activePtr, activeListener): (
            AudioQueueRef?, AudioQueueCallbackContext?, UnsafeMutableRawPointer?, AudioObjectPropertyListenerBlock?
        ) = lock.withLock {
            let q = queue
            let ctx = callbackContext
            let ptr = retainedContextPtr
            let listener = defaultInputListener
            queue = nil
            callbackContext = nil
            retainedContextPtr = nil
            defaultInputListener = nil
            return (q, ctx, ptr, listener)
        }
        if let activeListener {
            var address = Self.defaultInputAddress
            AudioObjectRemovePropertyListenerBlock(
                AudioObjectID(kAudioObjectSystemObject),
                &address,
                listenerQueue,
                activeListener
            )
        }
        // Mark stopped BEFORE synchronous AudioQueueStop so any callback flushed during stop
        // exits immediately without forwarding stale audio or re-enqueuing buffers.
        activeContext?.markStopped()
        if let activeQueue {
            AudioQueueStop(activeQueue, true)
            AudioQueueDispose(activeQueue, true)
        }
        // Release the retained callback context STRICTLY AFTER AudioQueueDispose(queue, true)
        // has synchronously returned so CoreAudio's callback thread can never touch freed memory.
        if let activePtr {
            Unmanaged<AudioQueueCallbackContext>.fromOpaque(activePtr).release()
        }
    }
}

private final class AVAudioEngineHandle: VoiceAudioEngineHandle, @unchecked Sendable {
    private static let defaultInputAddress = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDefaultInputDevice,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )

    private let lock = NSLock()
    private var engine: AVAudioEngine?
    private var configObserver: NSObjectProtocol?
    private var defaultInputListener: AudioObjectPropertyListenerBlock?
    private let listenerQueue = DispatchQueue(label: "com.local-operator.computer.input-route")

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
            var address = Self.defaultInputAddress
            if AudioObjectAddPropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &address, listenerQueue, listener) == noErr {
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
            var address = Self.defaultInputAddress
            AudioObjectRemovePropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &address, listenerQueue, listener)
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
        // Primary path (`voiceProcessing: true`): start CoreAudio AudioQueueNewInput directly
        // at 16 kHz mono Int16 LE (~34 ms warm restart, no AUVoiceIO 4 s cold-start stall or
        // 9-channel aggregate bus). If AudioQueue fails on an exotic audio route, fall back
        // immediately to standard non-VPIO AVAudioEngine.
        // Watchdog recovery path (`voiceProcessing: false`): bypass AudioQueue and start
        // standard non-VPIO AVAudioEngine directly.
        if voiceProcessing {
            do {
                return try AudioQueueVoiceHandle.start(sampleRate: targetSampleRate, onPCM: onPCM)
            } catch let apiError as ComputerAPIError where apiError.code == "microphone_unavailable" {
                throw apiError
            } catch {
                fputs("[voice] audio_queue_fallback\n", stderr)
            }
        }
        return try startStandardAVAudioEngine(onPCM: onPCM)
    }

    private func startStandardAVAudioEngine(
        onPCM: @escaping @Sendable (UnsafeBufferPointer<Int16>) -> Void
    ) throws -> any VoiceAudioEngineHandle {
        let engine = AVAudioEngine()
        let inputNode = engine.inputNode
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
