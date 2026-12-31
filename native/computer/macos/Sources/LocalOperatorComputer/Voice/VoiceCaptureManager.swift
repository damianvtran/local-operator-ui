import AudioToolbox
import AVFoundation
import CoreAudio
import Foundation
import ComputerCore

/// Continuous voice capture manager using a 3-tier input-only CoreAudio pipeline:
/// 1. **Primary (`CoreAudioHALVoiceHandle`)**: direct CoreAudio HAL `AudioDeviceCreateIOProcIDWithBlock`
///    + `AudioDeviceStart` + in-process `AudioConverterNew` (16 kHz mono PCM16, ~68 ms warm reopen,
///    ~175 ms cold start, ~2.6 ms teardown, zero `AudioComponentRegistrar` / `CADefaultDeviceAggregate` /
///    `AUVoiceIO` 4 s stall or 2 s `AQME` teardown linger, resilient to AirPods Bluetooth A2DP -> HFP).
/// 2. **Secondary (`AudioQueueVoiceHandle`)**: `AudioQueueNewInput` (16 kHz mono PCM16) if direct HAL
///    fails on an exotic virtual driver or after a watchdog recovery.
/// 3. **Tertiary (`AVAudioEngineHandle`)**: standard non-VPIO `AVAudioEngine` fallback.
///
/// Paired with `VoiceVADEngine` (250 ms pre-speech ring buffer, adaptive noise-floor EMA,
/// dual-threshold 260/340 ms endpointing, trailing dead-air WAV trim, and early `voice_onset`).
///
/// Lifecycle, locking, watchdog deadlines, stale-cancel isolation, and conflict rejection
/// live in `ComputerCore.VoiceCaptureCoordinator` so the exact production state machine is
/// unit-tested directly without requiring live microphone hardware.
///
/// Hard invariants:
/// 1. **Zero idle mic**: OFF by default — NO HAL IOProc, audio queue, or `AVAudioEngine` is
///    allocated or started until explicitly toggled ON via an authorized direct-UI gesture or
///    control channel call.
/// 2. **Barge-in & early onset**: Detecting speech onset immediately invokes `onSpeechOnset`
///    (and `onBargeIn` when TTS is speaking) so TTS playback cuts cleanly and STT pre-warms
///    without waiting for an utterance boundary.
/// 3. **Realtime-safe capture**: Pre-allocated scratch buffers in `CoreAudioHALCallbackContext`
///    (and pre-allocated 20 ms `AudioQueue` buffers / `AVAudioPCMBuffer` in fallbacks) deliver
///    16 kHz mono Int16 LE with zero steady-state allocations on the realtime audio thread.
/// 4. **Clean teardown**: Toggling OFF immediately removes property listeners, stops and
///    synchronously destroys the HAL IOProc (or stops/disposes fallback queue/engine), closing
///    the macOS orange mic indicator dot with zero callback use-after-free.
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
        onInputFailure: VoiceCaptureCoordinator.InputFailureCallback? = nil,
        onInputChanged: (@Sendable () -> Void)? = nil
    ) {
        coordinator.setCallbacks(
            onSpeechStateChanged: onSpeechStateChanged,
            onSpeechOnset: onSpeechOnset,
            onBargeIn: onBargeIn,
            onUtterance: onUtterance,
            onInputFailure: onInputFailure,
            onInputChanged: onInputChanged
        )
    }

    /// Read-only Microphone permission status (never prompts!).
    public func microphonePermissionState() -> PermissionState {
        coordinator.microphonePermissionState()
    }

    public var isListening: Bool {
        coordinator.isListening
    }

    var inputReady: Bool { coordinator.inputReady }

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
    /// Uses the EXACT same CoreAudio input-only HAL -> AudioQueue -> AVAudioEngine 16 kHz mono
    /// PCM16 pipeline as Continuous Listening.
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

// MARK: - Shared CoreAudio Device Queries & Property Observation

/// Read-only CoreAudio HAL device state queries shared by `CoreAudioHALVoiceHandle` and
/// `AudioQueueVoiceHandle` so both engines validate input availability identically and watch
/// Bluetooth profile/sample-rate/liveness transitions cleanly.
enum CoreAudioDeviceQueries {
    struct DeviceAudioState: Equatable, Sendable {
        let defaultDeviceID: AudioDeviceID
        let isAlive: Bool
        let nominalSampleRate: Double
        let inputChannelCount: Int

        /// Returns `true` only when a material route/format/liveness transition occurred vs the
        /// captured device state, filtering out unrelated CoreAudio property chatter while
        /// immediately catching AirPods A2DP -> HFP rate/channel changes and device hot-swaps.
        func requiresRebuild(comparedTo captured: DeviceAudioState) -> Bool {
            if defaultDeviceID != captured.defaultDeviceID { return true }
            if !isAlive { return true }
            if inputChannelCount != captured.inputChannelCount { return true }
            if abs(nominalSampleRate - captured.nominalSampleRate) > 0.5 { return true }
            return false
        }
    }

    static let defaultInputAddress = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDefaultInputDevice,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )

    static let nominalSampleRateAddress = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyNominalSampleRate,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )

    static let inputStreamConfigurationAddress = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyStreamConfiguration,
        mScope: kAudioDevicePropertyScopeInput,
        mElement: kAudioObjectPropertyElementMain
    )

    static let deviceIsAliveAddress = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyDeviceIsAlive,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )

    static func defaultInputDeviceID() -> AudioDeviceID? {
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
        guard status == noErr, deviceID != AudioDeviceID(kAudioObjectUnknown) else { return nil }
        return deviceID
    }

    static func isDeviceAlive(_ deviceID: AudioDeviceID) -> Bool {
        var alive: UInt32 = 0
        var dataSize = UInt32(MemoryLayout<UInt32>.size)
        var address = deviceIsAliveAddress
        let status = AudioObjectGetPropertyData(deviceID, &address, 0, nil, &dataSize, &alive)
        return status == noErr && alive != 0
    }

    static func nominalSampleRate(_ deviceID: AudioDeviceID) -> Double {
        var rate: Float64 = 0.0
        var dataSize = UInt32(MemoryLayout<Float64>.size)
        var address = nominalSampleRateAddress
        let status = AudioObjectGetPropertyData(deviceID, &address, 0, nil, &dataSize, &rate)
        return status == noErr ? rate : 0.0
    }

    static func inputChannelCount(_ deviceID: AudioDeviceID) -> Int {
        var address = inputStreamConfigurationAddress
        var byteSize: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(deviceID, &address, 0, nil, &byteSize) == noErr,
              byteSize >= UInt32(MemoryLayout<AudioBufferList>.size) else {
            return 0
        }
        let raw = UnsafeMutableRawPointer.allocate(
            byteCount: Int(byteSize),
            alignment: MemoryLayout<AudioBufferList>.alignment
        )
        defer { raw.deallocate() }
        var size = byteSize
        guard AudioObjectGetPropertyData(deviceID, &address, 0, nil, &size, raw) == noErr else {
            return 0
        }
        let abl = UnsafeMutableAudioBufferListPointer(raw.assumingMemoryBound(to: AudioBufferList.self))
        return abl.reduce(0) { $0 + Int($1.mNumberChannels) }
    }

    static func queryHardwareInputFormat(_ deviceID: AudioDeviceID) -> AudioStreamBasicDescription? {
        var format = AudioStreamBasicDescription()
        var found = false

        // 1. Try device-level input stream format first (`'sfmt'` / kAudioDevicePropertyStreamFormat).
        var streamFmtAddress = AudioObjectPropertyAddress(
            mSelector: AudioObjectPropertySelector(0x73666D74), // kAudioDevicePropertyStreamFormat
            mScope: kAudioDevicePropertyScopeInput,
            mElement: kAudioObjectPropertyElementMain
        )
        var formatSize = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        if AudioObjectGetPropertyData(deviceID, &streamFmtAddress, 0, nil, &formatSize, &format) == noErr,
           format.mSampleRate > 0,
           format.mChannelsPerFrame > 0 {
            found = true
        }

        // 2. Fall back to inspecting the first input AudioStreamID's virtual format + nominal rate.
        if !found {
            var streamsAddress = AudioObjectPropertyAddress(
                mSelector: kAudioDevicePropertyStreams,
                mScope: kAudioDevicePropertyScopeInput,
                mElement: kAudioObjectPropertyElementMain
            )
            var streamsSize: UInt32 = 0
            if AudioObjectGetPropertyDataSize(deviceID, &streamsAddress, 0, nil, &streamsSize) == noErr,
               streamsSize >= UInt32(MemoryLayout<AudioStreamID>.size) {
                let count = Int(streamsSize) / MemoryLayout<AudioStreamID>.size
                var streamIDs = [AudioStreamID](repeating: AudioStreamID(kAudioObjectUnknown), count: count)
                var fetchedSize = streamsSize
                let status = streamIDs.withUnsafeMutableBytes { raw -> OSStatus in
                    guard let base = raw.baseAddress else { return kAudioHardwareUnspecifiedError }
                    return AudioObjectGetPropertyData(deviceID, &streamsAddress, 0, nil, &fetchedSize, base)
                }
                if status == noErr, let firstStream = streamIDs.first(where: { $0 != AudioStreamID(kAudioObjectUnknown) }) {
                    var virtualFmtAddress = AudioObjectPropertyAddress(
                        mSelector: kAudioStreamPropertyVirtualFormat,
                        mScope: kAudioObjectPropertyScopeGlobal,
                        mElement: kAudioObjectPropertyElementMain
                    )
                    var virtualFmt = AudioStreamBasicDescription()
                    var virtualSize = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
                    if AudioObjectGetPropertyData(firstStream, &virtualFmtAddress, 0, nil, &virtualSize, &virtualFmt) == noErr {
                        format = virtualFmt
                        found = true
                    }
                }
            }
        }

        guard found else { return nil }
        if format.mSampleRate <= 0 {
            format.mSampleRate = nominalSampleRate(deviceID)
        }
        guard format.mFormatID == kAudioFormatLinearPCM,
              format.mSampleRate > 0,
              format.mChannelsPerFrame > 0 else {
            return nil
        }
        if format.mBytesPerFrame == 0, format.mBitsPerChannel > 0 {
            let bytesPerSample = (format.mBitsPerChannel + 7) / 8
            let nonInterleaved = (format.mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0
            format.mBytesPerFrame = nonInterleaved ? bytesPerSample : bytesPerSample * format.mChannelsPerFrame
            format.mFramesPerPacket = max(1, format.mFramesPerPacket)
            format.mBytesPerPacket = format.mBytesPerFrame * format.mFramesPerPacket
        }
        guard format.mBytesPerFrame > 0 else { return nil }
        return format
    }

    static func resolveDeviceSampleRate(
        nominalRate: Double,
        formatSampleRate: () -> Double?
    ) -> Double {
        if nominalRate > 0 { return nominalRate }
        if let fallback = formatSampleRate(), fallback > 0 { return fallback }
        return 0.0
    }

    static func queryDeviceState(for capturedDeviceID: AudioDeviceID) -> DeviceAudioState {
        let currentDefault = defaultInputDeviceID() ?? AudioDeviceID(kAudioObjectUnknown)
        let alive = isDeviceAlive(capturedDeviceID)
        let rate: Double
        if alive {
            // Fall back to the hardware stream format rate when a driver omits the global
            // nominal sample rate property so we never trigger an infinite rebuild loop.
            rate = resolveDeviceSampleRate(nominalRate: nominalSampleRate(capturedDeviceID)) {
                queryHardwareInputFormat(capturedDeviceID)?.mSampleRate
            }
        } else {
            rate = 0.0
        }
        let channels = alive ? inputChannelCount(capturedDeviceID) : 0
        return DeviceAudioState(
            defaultDeviceID: currentDefault,
            isAlive: alive,
            nominalSampleRate: rate,
            inputChannelCount: channels
        )
    }

    static func makeTargetPCM16Format(sampleRate: Double = 16_000.0) -> AudioStreamBasicDescription {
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

    static func makeMonoFloat32Format(sampleRate: Double) -> AudioStreamBasicDescription {
        let bytesPerSample = UInt32(MemoryLayout<Float>.size)
        return AudioStreamBasicDescription(
            mSampleRate: sampleRate,
            mFormatID: kAudioFormatLinearPCM,
            mFormatFlags: kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked,
            mBytesPerPacket: bytesPerSample,
            mFramesPerPacket: 1,
            mBytesPerFrame: bytesPerSample,
            mChannelsPerFrame: 1,
            mBitsPerChannel: bytesPerSample * 8,
            mReserved: 0
        )
    }
}

private struct CoreAudioRegisteredListener {
    let objectID: AudioObjectID
    let address: AudioObjectPropertyAddress
    let block: AudioObjectPropertyListenerBlock
}

/// Evaluates current device state against the state captured at `start()` and invokes `notify`
/// only when a material drift occurred while the handle is still active.
@discardableResult
func evaluateCoreAudioDeviceDrift(
    capturedState: CoreAudioDeviceQueries.DeviceAudioState,
    queryState: () -> CoreAudioDeviceQueries.DeviceAudioState,
    isStopped: () -> Bool,
    notify: () -> Void
) -> Bool {
    guard !isStopped() else { return false }
    let current = queryState()
    guard current.requiresRebuild(comparedTo: capturedState) else { return false }
    notify()
    return true
}

/// Dispatches a one-shot state check on `queue` immediately after registering edge-triggered
/// CoreAudio property listeners so a Bluetooth A2DP -> HFP transition that landed during
/// `AudioDeviceStart` (before listener registration) triggers recovery without waiting for
/// the 1.2 s stall watchdog.
func schedulePostRegistrationDriftCheck(
    capturedState: CoreAudioDeviceQueries.DeviceAudioState,
    queue: DispatchQueue,
    queryState: @escaping @Sendable () -> CoreAudioDeviceQueries.DeviceAudioState,
    isStopped: @escaping @Sendable () -> Bool,
    notify: @escaping @Sendable () -> Void
) {
    queue.async {
        evaluateCoreAudioDeviceDrift(
            capturedState: capturedState,
            queryState: queryState,
            isStopped: isStopped,
            notify: notify
        )
    }
}

private func registerCoreAudioDeviceListeners(
    deviceID: AudioDeviceID,
    capturedState: CoreAudioDeviceQueries.DeviceAudioState,
    queue: DispatchQueue,
    isStopped: @escaping @Sendable () -> Bool,
    notify: @escaping @Sendable () -> Void
) -> [CoreAudioRegisteredListener] {
    let queryCurrent: @Sendable () -> CoreAudioDeviceQueries.DeviceAudioState = {
        CoreAudioDeviceQueries.queryDeviceState(for: deviceID)
    }
    let block: AudioObjectPropertyListenerBlock = { _, _ in
        evaluateCoreAudioDeviceDrift(
            capturedState: capturedState,
            queryState: queryCurrent,
            isStopped: isStopped,
            notify: notify
        )
    }
    let targets: [(AudioObjectID, AudioObjectPropertyAddress)] = [
        (AudioObjectID(kAudioObjectSystemObject), CoreAudioDeviceQueries.defaultInputAddress),
        (deviceID, CoreAudioDeviceQueries.nominalSampleRateAddress),
        (deviceID, CoreAudioDeviceQueries.inputStreamConfigurationAddress),
        (deviceID, CoreAudioDeviceQueries.deviceIsAliveAddress),
    ]
    var registered: [CoreAudioRegisteredListener] = []
    for (objectID, address) in targets {
        var mutableAddress = address
        if AudioObjectAddPropertyListenerBlock(objectID, &mutableAddress, queue, block) == noErr {
            registered.append(CoreAudioRegisteredListener(objectID: objectID, address: address, block: block))
        }
    }
    if registered.isEmpty {
        fputs("[voice] input_observer_unavailable\n", stderr)
    }
    schedulePostRegistrationDriftCheck(
        capturedState: capturedState,
        queue: queue,
        queryState: queryCurrent,
        isStopped: isStopped,
        notify: notify
    )
    return registered
}

private func removeCoreAudioDeviceListeners(_ listeners: [CoreAudioRegisteredListener], queue: DispatchQueue) {
    for entry in listeners {
        var mutableAddress = entry.address
        AudioObjectRemovePropertyListenerBlock(entry.objectID, &mutableAddress, queue, entry.block)
    }
}

// MARK: - Direct CoreAudio Input-Only HAL Capture (Primary Backend)

/// Custom non-zero sentinel status per Apple Technical Q&A QA1317: tells
/// `AudioConverterFillComplexBuffer` that the current IOProc callback slice has been fully
/// consumed without signalling permanent EOF, keeping resampler filter state phase-continuous.
private let kHALConverterNoMoreData: OSStatus = 0x6E646174 // 'ndat'

private struct HALConverterFeed {
    enum Source {
        case singleBuffer(ptr: UnsafeMutableRawPointer, bytesPerFrame: UInt32, channels: UInt32)
        case bufferList(list: UnsafePointer<AudioBufferList>, bytesPerFrame: UInt32)
    }

    var source: Source
    var totalFrames: UInt32
    var offsetFrames: UInt32 = 0
}

private let halConverterInputDataProc: AudioConverterComplexInputDataProc = {
    _, ioNumberDataPackets, ioData, _, inUserData in
    guard let inUserData else {
        ioNumberDataPackets.pointee = 0
        return kHALConverterNoMoreData
    }
    let feed = inUserData.assumingMemoryBound(to: HALConverterFeed.self)
    let dstList = UnsafeMutableAudioBufferListPointer(ioData)
    guard feed.pointee.offsetFrames < feed.pointee.totalFrames else {
        ioNumberDataPackets.pointee = 0
        for idx in 0..<dstList.count {
            dstList[idx].mData = nil
            dstList[idx].mDataByteSize = 0
        }
        return kHALConverterNoMoreData
    }
    let remaining = feed.pointee.totalFrames - feed.pointee.offsetFrames
    let requested = ioNumberDataPackets.pointee
    // Respect AudioConverter's requested packet window per pull so large HAL bursts are
    // sliced incrementally without overflowing CoreAudio's internal resampler buffer (~4096 frames).
    let toSupply = requested > 0 ? min(remaining, requested) : remaining
    let startFrame = feed.pointee.offsetFrames
    feed.pointee.offsetFrames = startFrame + toSupply

    switch feed.pointee.source {
    case let .singleBuffer(ptr, bytesPerFrame, channels):
        guard dstList.count >= 1, toSupply > 0, bytesPerFrame > 0 else {
            ioNumberDataPackets.pointee = 0
            return kHALConverterNoMoreData
        }
        let byteOffset = Int(startFrame) * Int(bytesPerFrame)
        ioNumberDataPackets.pointee = toSupply
        dstList[0].mNumberChannels = channels
        dstList[0].mDataByteSize = toSupply * bytesPerFrame
        dstList[0].mData = ptr.advanced(by: byteOffset)
        return noErr
    case let .bufferList(listPtr, bytesPerFrame):
        let srcList = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: listPtr))
        let count = min(dstList.count, srcList.count)
        guard count > 0, toSupply > 0, bytesPerFrame > 0 else {
            ioNumberDataPackets.pointee = 0
            return kHALConverterNoMoreData
        }
        let byteOffset = Int(startFrame) * Int(bytesPerFrame)
        let supplyBytes = toSupply * bytesPerFrame
        ioNumberDataPackets.pointee = toSupply
        for idx in 0..<count {
            dstList[idx].mNumberChannels = srcList[idx].mNumberChannels
            if let srcData = srcList[idx].mData,
               byteOffset + Int(supplyBytes) <= Int(srcList[idx].mDataByteSize) {
                dstList[idx].mDataByteSize = supplyBytes
                dstList[idx].mData = srcData.advanced(by: byteOffset)
            } else {
                dstList[idx].mDataByteSize = 0
                dstList[idx].mData = nil
            }
        }
        return noErr
    }
}

/// Realtime-safe AudioConverter & pre-allocated scratch bridge for direct CoreAudio HAL IOProcs.
///
/// Memory-safety & realtime invariants:
/// - Output Int16 scratch and optional mono Float32 downmix scratch are allocated upfront BEFORE
///   `AudioDeviceStart`, so steady-state HAL IOProc callbacks perform zero heap allocations.
/// - Handles mono Float32/Int16 (zero-copy direct path), multi-channel Float32/Int16 (both
///   interleaved and non-interleaved, 2..N channels including multi-stream aggregate devices),
///   and generic Linear PCM passthrough.
/// - `CoreAudioHALVoiceHandle.stop()` calls `markStopped()`, then synchronously calls
///   `AudioDeviceStop` + `AudioDeviceDestroyIOProcID`, and ONLY THEN calls `dispose()` to tear
///   down `AudioConverterRef` and free scratch buffers after CoreAudio's IO thread has exited.
final class CoreAudioHALCallbackContext: @unchecked Sendable {
    enum InputMode: Equatable {
        case directMonoFloat32
        case directMonoInt16
        case downmixFloat32
        case downmixInt16
        case genericPCM(bytesPerFrame: Int)
    }

    private let lock = NSLock()
    private var stopped = false
    private var converter: AudioConverterRef?
    let inputMode: InputMode
    let hardwareFormat: AudioStreamBasicDescription
    let targetSampleRate: Double
    private let sampleRateRatio: Double
    private var outputScratch: UnsafeMutableBufferPointer<Int16>
    private var monoFloatScratch: UnsafeMutableBufferPointer<Float>
    private let onPCM: @Sendable (UnsafeBufferPointer<Int16>) -> Void

    static func selectInputMode(
        hardwareFormat: AudioStreamBasicDescription,
        totalInputChannels: Int
    ) -> (mode: InputMode, converterInputFormat: AudioStreamBasicDescription) {
        let flags = hardwareFormat.mFormatFlags
        let isBigEndian = (flags & kAudioFormatFlagIsBigEndian) != 0
        let isPacked = (flags & kAudioFormatFlagIsPacked) != 0
        let isFloat = (flags & kAudioFormatFlagIsFloat) != 0
        let isSignedInt = (flags & kAudioFormatFlagIsSignedInteger) != 0
        let effectiveChannels = max(Int(hardwareFormat.mChannelsPerFrame), max(1, totalInputChannels))

        if !isBigEndian, isPacked, isFloat, hardwareFormat.mBitsPerChannel == 32 {
            let monoFloatFmt = CoreAudioDeviceQueries.makeMonoFloat32Format(sampleRate: hardwareFormat.mSampleRate)
            if effectiveChannels == 1 {
                return (.directMonoFloat32, monoFloatFmt)
            }
            return (.downmixFloat32, monoFloatFmt)
        }
        if !isBigEndian, isPacked, isSignedInt, hardwareFormat.mBitsPerChannel == 16 {
            if effectiveChannels == 1 {
                return (.directMonoInt16, CoreAudioDeviceQueries.makeTargetPCM16Format(sampleRate: hardwareFormat.mSampleRate))
            }
            return (.downmixInt16, CoreAudioDeviceQueries.makeMonoFloat32Format(sampleRate: hardwareFormat.mSampleRate))
        }
        return (.genericPCM(bytesPerFrame: max(1, Int(hardwareFormat.mBytesPerFrame))), hardwareFormat)
    }

    init(
        hardwareFormat: AudioStreamBasicDescription,
        totalInputChannels: Int,
        targetSampleRate: Double = 16_000.0,
        initialInputFrameCapacity: Int = 4_096,
        onPCM: @escaping @Sendable (UnsafeBufferPointer<Int16>) -> Void
    ) throws {
        guard hardwareFormat.mFormatID == kAudioFormatLinearPCM,
              hardwareFormat.mSampleRate > 0,
              hardwareFormat.mChannelsPerFrame > 0,
              hardwareFormat.mBytesPerFrame > 0 else {
            throw ComputerAPIError(
                httpStatus: 500,
                code: "audio_init_failed",
                message: "Unsupported CoreAudio hardware input format."
            )
        }

        let (mode, sourceFmtInitial) = Self.selectInputMode(
            hardwareFormat: hardwareFormat,
            totalInputChannels: totalInputChannels
        )
        var sourceFmt = sourceFmtInitial
        var targetFmt = CoreAudioDeviceQueries.makeTargetPCM16Format(sampleRate: targetSampleRate)
        var rawConverter: AudioConverterRef?
        let status = AudioConverterNew(&sourceFmt, &targetFmt, &rawConverter)
        guard status == noErr, let createdConverter = rawConverter else {
            throw ComputerAPIError(
                httpStatus: 500,
                code: "audio_init_failed",
                message: "AudioConverterNew failed (status \(status))."
            )
        }

        let ratio = targetSampleRate / max(1.0, hardwareFormat.mSampleRate)
        let initialInCap = max(512, initialInputFrameCapacity)
        let initialOutCap = max(1_024, Int(ceil(Double(initialInCap) * ratio)) + 256)

        self.converter = createdConverter
        self.inputMode = mode
        self.hardwareFormat = hardwareFormat
        self.targetSampleRate = targetSampleRate
        self.sampleRateRatio = ratio
        self.outputScratch = UnsafeMutableBufferPointer<Int16>.allocate(capacity: initialOutCap)
        // Always pre-allocate monoFloatScratch for Float32/Int16 modes so even if a driver
        // unexpectedly delivers multi-channel buffers in steady state, zero allocation occurs.
        let needsFloatScratch: Bool
        switch mode {
        case .directMonoFloat32, .downmixFloat32, .downmixInt16:
            needsFloatScratch = true
        case .directMonoInt16, .genericPCM:
            needsFloatScratch = false
        }
        self.monoFloatScratch = needsFloatScratch
            ? UnsafeMutableBufferPointer<Float>.allocate(capacity: initialInCap)
            : UnsafeMutableBufferPointer<Float>(start: nil, count: 0)
        self.onPCM = onPCM
    }

    deinit {
        dispose()
    }

    var isStopped: Bool {
        lock.withLock { stopped }
    }

    func markStopped() {
        lock.withLock { stopped = true }
    }

    /// Disposes `AudioConverterRef` and frees pre-allocated scratch buffers.
    /// Must only be called AFTER `AudioDeviceDestroyIOProcID` has synchronously returned
    /// (or on failed startup before `AudioDeviceStart` / in `deinit`).
    func dispose() {
        let (activeConverter, outBase, floatBase): (
            AudioConverterRef?, UnsafeMutablePointer<Int16>?, UnsafeMutablePointer<Float>?
        ) = lock.withLock {
            stopped = true
            let c = converter
            converter = nil
            let ob = outputScratch.baseAddress
            outputScratch = UnsafeMutableBufferPointer<Int16>(start: nil, count: 0)
            let fb = monoFloatScratch.baseAddress
            monoFloatScratch = UnsafeMutableBufferPointer<Float>(start: nil, count: 0)
            return (c, ob, fb)
        }
        if let activeConverter {
            AudioConverterDispose(activeConverter)
        }
        if let outBase {
            outBase.deallocate()
        }
        if let floatBase {
            floatBase.deallocate()
        }
    }

    func processInputBufferList(_ inInputData: UnsafePointer<AudioBufferList>) {
        guard let activeConverter: AudioConverterRef = lock.withLock({ stopped ? nil : converter }) else { return }
        guard inInputData.pointee.mNumberBuffers > 0 else { return }
        let abl = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inInputData))

        switch inputMode {
        case .directMonoFloat32:
            guard abl.count >= 1, let data0 = abl[0].mData, abl[0].mDataByteSize >= UInt32(MemoryLayout<Float>.size) else {
                return
            }
            if abl.count == 1, abl[0].mNumberChannels <= 1 {
                let frames = Int(abl[0].mDataByteSize) / MemoryLayout<Float>.size
                guard frames > 0 else { return }
                convertAndForward(
                    converter: activeConverter,
                    feedSource: .singleBuffer(
                        ptr: data0,
                        bytesPerFrame: UInt32(MemoryLayout<Float>.size),
                        channels: 1
                    ),
                    inputFrames: frames
                )
            } else {
                // Defensive: driver reported mono format but delivered multi-buffer/multi-channel Float32.
                downmixFloat32AndConvert(converter: activeConverter, abl: abl)
            }

        case .directMonoInt16:
            guard abl.count >= 1, let data0 = abl[0].mData, abl[0].mDataByteSize >= UInt32(MemoryLayout<Int16>.size) else {
                return
            }
            let channels = max(1, Int(abl[0].mNumberChannels))
            guard channels == 1 else { return }
            let frames = Int(abl[0].mDataByteSize) / MemoryLayout<Int16>.size
            guard frames > 0 else { return }
            convertAndForward(
                converter: activeConverter,
                feedSource: .singleBuffer(
                    ptr: data0,
                    bytesPerFrame: UInt32(MemoryLayout<Int16>.size),
                    channels: 1
                ),
                inputFrames: frames
            )

        case .downmixFloat32:
            downmixFloat32AndConvert(converter: activeConverter, abl: abl)

        case .downmixInt16:
            downmixInt16AndConvert(converter: activeConverter, abl: abl)

        case let .genericPCM(bytesPerFrame):
            guard bytesPerFrame > 0 else { return }
            var minFrames = Int.max
            var validCount = 0
            for idx in 0..<abl.count {
                let buf = abl[idx]
                guard buf.mData != nil, buf.mDataByteSize >= UInt32(bytesPerFrame) else { continue }
                let bufFrames = Int(buf.mDataByteSize) / bytesPerFrame
                if bufFrames > 0 {
                    minFrames = min(minFrames, bufFrames)
                    validCount += 1
                }
            }
            guard validCount > 0, minFrames > 0, minFrames != Int.max else { return }
            convertAndForward(
                converter: activeConverter,
                feedSource: .bufferList(list: inInputData, bytesPerFrame: UInt32(bytesPerFrame)),
                inputFrames: minFrames
            )
        }
    }

    private func ensureMonoFloatCapacity(_ neededFrames: Int) {
        guard neededFrames > monoFloatScratch.count else { return }
        let newCapacity = max(neededFrames, monoFloatScratch.count * 2)
        if let oldBase = monoFloatScratch.baseAddress {
            oldBase.deallocate()
        }
        monoFloatScratch = UnsafeMutableBufferPointer<Float>.allocate(capacity: newCapacity)
    }

    private func ensureOutputCapacity(_ neededFrames: Int) {
        guard neededFrames > outputScratch.count else { return }
        let newCapacity = max(neededFrames, outputScratch.count * 2)
        if let oldBase = outputScratch.baseAddress {
            oldBase.deallocate()
        }
        outputScratch = UnsafeMutableBufferPointer<Int16>.allocate(capacity: newCapacity)
    }

    private func downmixFloat32AndConvert(
        converter: AudioConverterRef,
        abl: UnsafeMutableAudioBufferListPointer
    ) {
        let floatSize = MemoryLayout<Float>.size
        var frameCount = Int.max
        var totalChannels = 0
        for idx in 0..<abl.count {
            let buf = abl[idx]
            guard buf.mData != nil, buf.mDataByteSize >= UInt32(floatSize) else { continue }
            let ch = max(1, Int(buf.mNumberChannels))
            let bufFrames = Int(buf.mDataByteSize) / (ch * floatSize)
            guard bufFrames > 0 else { continue }
            frameCount = min(frameCount, bufFrames)
            totalChannels += ch
        }
        guard totalChannels > 0, frameCount > 0, frameCount != Int.max else { return }

        ensureMonoFloatCapacity(frameCount)
        guard let dst = monoFloatScratch.baseAddress else { return }
        dst.initialize(repeating: 0.0, count: frameCount)

        for idx in 0..<abl.count {
            let buf = abl[idx]
            guard let rawData = buf.mData, buf.mDataByteSize >= UInt32(floatSize) else { continue }
            let ch = max(1, Int(buf.mNumberChannels))
            let bufFrames = Int(buf.mDataByteSize) / (ch * floatSize)
            guard bufFrames >= frameCount else { continue }
            let src = rawData.assumingMemoryBound(to: Float.self)
            if ch == 1 {
                for frame in 0..<frameCount {
                    dst[frame] += src[frame]
                }
            } else {
                for frame in 0..<frameCount {
                    var sum: Float = 0.0
                    let base = frame * ch
                    for c in 0..<ch {
                        sum += src[base + c]
                    }
                    dst[frame] += sum
                }
            }
        }
        if totalChannels > 1 {
            let invChannels = 1.0 / Float(totalChannels)
            for frame in 0..<frameCount {
                dst[frame] *= invChannels
            }
        }

        convertAndForward(
            converter: converter,
            feedSource: .singleBuffer(
                ptr: UnsafeMutableRawPointer(dst),
                bytesPerFrame: UInt32(floatSize),
                channels: 1
            ),
            inputFrames: frameCount
        )
    }

    private func downmixInt16AndConvert(
        converter: AudioConverterRef,
        abl: UnsafeMutableAudioBufferListPointer
    ) {
        let int16Size = MemoryLayout<Int16>.size
        var frameCount = Int.max
        var totalChannels = 0
        for idx in 0..<abl.count {
            let buf = abl[idx]
            guard buf.mData != nil, buf.mDataByteSize >= UInt32(int16Size) else { continue }
            let ch = max(1, Int(buf.mNumberChannels))
            let bufFrames = Int(buf.mDataByteSize) / (ch * int16Size)
            guard bufFrames > 0 else { continue }
            frameCount = min(frameCount, bufFrames)
            totalChannels += ch
        }
        guard totalChannels > 0, frameCount > 0, frameCount != Int.max else { return }

        ensureMonoFloatCapacity(frameCount)
        guard let dst = monoFloatScratch.baseAddress else { return }
        dst.initialize(repeating: 0.0, count: frameCount)

        let int16Scale: Float = 1.0 / 32_768.0
        for idx in 0..<abl.count {
            let buf = abl[idx]
            guard let rawData = buf.mData, buf.mDataByteSize >= UInt32(int16Size) else { continue }
            let ch = max(1, Int(buf.mNumberChannels))
            let bufFrames = Int(buf.mDataByteSize) / (ch * int16Size)
            guard bufFrames >= frameCount else { continue }
            let src = rawData.assumingMemoryBound(to: Int16.self)
            if ch == 1 {
                for frame in 0..<frameCount {
                    dst[frame] += Float(src[frame]) * int16Scale
                }
            } else {
                for frame in 0..<frameCount {
                    var sum: Float = 0.0
                    let base = frame * ch
                    for c in 0..<ch {
                        sum += Float(src[base + c]) * int16Scale
                    }
                    dst[frame] += sum
                }
            }
        }
        if totalChannels > 1 {
            let invChannels = 1.0 / Float(totalChannels)
            for frame in 0..<frameCount {
                dst[frame] *= invChannels
            }
        }

        convertAndForward(
            converter: converter,
            feedSource: .singleBuffer(
                ptr: UnsafeMutableRawPointer(dst),
                bytesPerFrame: UInt32(MemoryLayout<Float>.size),
                channels: 1
            ),
            inputFrames: frameCount
        )
    }

    private func convertAndForward(
        converter: AudioConverterRef,
        feedSource: HALConverterFeed.Source,
        inputFrames: Int
    ) {
        let neededOutFrames = max(512, Int(ceil(Double(inputFrames) * sampleRateRatio)) + 128)
        ensureOutputCapacity(neededOutFrames)
        guard let outBase = outputScratch.baseAddress else { return }

        var feed = HALConverterFeed(source: feedSource, totalFrames: UInt32(inputFrames))
        let maxIterations = max(16, (neededOutFrames / 512) + 4)
        for _ in 0..<maxIterations {
            guard !isStopped else { return }
            var outPacketCount = UInt32(outputScratch.count)
            var outBufferList = AudioBufferList(
                mNumberBuffers: 1,
                mBuffers: AudioBuffer(
                    mNumberChannels: 1,
                    mDataByteSize: outPacketCount * UInt32(MemoryLayout<Int16>.size),
                    mData: UnsafeMutableRawPointer(outBase)
                )
            )
            let status = withUnsafeMutablePointer(to: &feed) { feedPtr in
                AudioConverterFillComplexBuffer(
                    converter,
                    halConverterInputDataProc,
                    UnsafeMutableRawPointer(feedPtr),
                    &outPacketCount,
                    &outBufferList,
                    nil
                )
            }
            if (status == noErr || status == kHALConverterNoMoreData), outPacketCount > 0 {
                guard !isStopped else { return }
                onPCM(UnsafeBufferPointer(start: outBase, count: Int(outPacketCount)))
            }
            if status == kHALConverterNoMoreData || status != noErr || outPacketCount == 0 {
                break
            }
        }
    }
}

/// Direct CoreAudio input-only HAL capture handle (`AudioDeviceCreateIOProcIDWithBlock` +
/// `AudioDeviceStart` + in-process `AudioConverterNew`).
///
/// Why direct HAL instead of `AudioQueueNewInput` or `AVAudioEngine`/`AUVoiceIO`:
/// Live macOS forensics on AirPods Bluetooth HFP revealed that `AudioQueueNewInput`'s
/// `HALC_ProxyIOContext` permanently aborted its IO workloop during BTAudio's 130 ms A2DP -> HFP
/// switch (zero callbacks) and left `AQME` lingering on the BT input device for 2.1 s after dispose,
/// while `AVAudioEngine` created a coupled `CADefaultDeviceAggregate` + loaded
/// `AudioComponentRegistrar` (~1.5-4.4 s), colliding with AirPods' HFP->A2DP revert for 7.0 s of
/// dead mic. Direct input-only HAL opens in ~68 ms warm / ~175 ms cold, tears down in ~2.6 ms with
/// zero lingering `AQME` or `CADefaultDeviceAggregate`, and observes device-level rate/stream/alive
/// transitions directly.
final class CoreAudioHALVoiceHandle: VoiceAudioEngineHandle, @unchecked Sendable {
    private let lock = NSLock()
    private var deviceID: AudioDeviceID?
    private var procID: AudioDeviceIOProcID?
    private var callbackContext: CoreAudioHALCallbackContext?
    private let capturedState: CoreAudioDeviceQueries.DeviceAudioState
    private var registeredListeners: [CoreAudioRegisteredListener] = []
    private let listenerQueue = DispatchQueue(label: "com.local-operator.computer.hal-audio-route")

    static func start(
        sampleRate: Double = 16_000.0,
        onPCM: @escaping @Sendable (UnsafeBufferPointer<Int16>) -> Void
    ) throws -> CoreAudioHALVoiceHandle {
        guard let deviceID = CoreAudioDeviceQueries.defaultInputDeviceID(),
              CoreAudioDeviceQueries.isDeviceAlive(deviceID) else {
            throw ComputerAPIError(
                httpStatus: 503,
                code: "microphone_unavailable",
                message: "No active audio input device available."
            )
        }
        let inputChannels = CoreAudioDeviceQueries.inputChannelCount(deviceID)
        guard inputChannels > 0 else {
            throw ComputerAPIError(
                httpStatus: 503,
                code: "microphone_unavailable",
                message: "No active audio input device available."
            )
        }
        guard let hwFormat = CoreAudioDeviceQueries.queryHardwareInputFormat(deviceID) else {
            throw ComputerAPIError(
                httpStatus: 500,
                code: "audio_init_failed",
                message: "Failed to query hardware input stream format for device \(deviceID)."
            )
        }

        let context = try CoreAudioHALCallbackContext(
            hardwareFormat: hwFormat,
            totalInputChannels: inputChannels,
            targetSampleRate: sampleRate,
            onPCM: onPCM
        )

        var rawProcID: AudioDeviceIOProcID?
        let createStatus = AudioDeviceCreateIOProcIDWithBlock(
            &rawProcID,
            deviceID,
            nil // Run directly on CoreAudio's realtime HAL IO thread for lowest latency & sync teardown.
        ) { _, inInputData, _, _, _ in
            context.processInputBufferList(inInputData)
        }
        guard createStatus == noErr, let procID = rawProcID else {
            context.dispose()
            throw ComputerAPIError(
                httpStatus: 500,
                code: "audio_init_failed",
                message: "AudioDeviceCreateIOProcIDWithBlock failed (status \(createStatus))."
            )
        }

        let startStatus = AudioDeviceStart(deviceID, procID)
        guard startStatus == noErr else {
            context.markStopped()
            AudioDeviceDestroyIOProcID(deviceID, procID)
            context.dispose()
            throw ComputerAPIError(
                httpStatus: 500,
                code: "audio_start_failed",
                message: "AudioDeviceStart failed (status \(startStatus))."
            )
        }

        let capturedState = CoreAudioDeviceQueries.DeviceAudioState(
            defaultDeviceID: deviceID,
            isAlive: true,
            nominalSampleRate: hwFormat.mSampleRate,
            inputChannelCount: inputChannels
        )
        return CoreAudioHALVoiceHandle(
            deviceID: deviceID,
            procID: procID,
            callbackContext: context,
            capturedState: capturedState
        )
    }

    private init(
        deviceID: AudioDeviceID,
        procID: AudioDeviceIOProcID,
        callbackContext: CoreAudioHALCallbackContext,
        capturedState: CoreAudioDeviceQueries.DeviceAudioState
    ) {
        self.deviceID = deviceID
        self.procID = procID
        self.callbackContext = callbackContext
        self.capturedState = capturedState
    }

    deinit {
        stop()
    }

    func observeInputChanges(_ notify: @escaping @Sendable () -> Void) {
        lock.withLock {
            guard let activeDeviceID = deviceID,
                  registeredListeners.isEmpty,
                  let context = callbackContext else {
                return
            }
            registeredListeners = registerCoreAudioDeviceListeners(
                deviceID: activeDeviceID,
                capturedState: capturedState,
                queue: listenerQueue,
                isStopped: { context.isStopped },
                notify: notify
            )
        }
    }

    func stop() {
        let (activeDeviceID, activeProcID, activeContext, listeners): (
            AudioDeviceID?, AudioDeviceIOProcID?, CoreAudioHALCallbackContext?, [CoreAudioRegisteredListener]
        ) = lock.withLock {
            let d = deviceID
            let p = procID
            let c = callbackContext
            let l = registeredListeners
            deviceID = nil
            procID = nil
            callbackContext = nil
            registeredListeners = []
            return (d, p, c, l)
        }
        // 1. Remove ALL CoreAudio property listeners first.
        removeCoreAudioDeviceListeners(listeners, queue: listenerQueue)
        // 2. Mark callback context stopped under lock BEFORE stopping the HAL device.
        activeContext?.markStopped()
        // 3. Synchronously stop & destroy IOProc so CoreAudio guarantees the IO thread has exited.
        if let activeDeviceID, let activeProcID {
            AudioDeviceStop(activeDeviceID, activeProcID)
            AudioDeviceDestroyIOProcID(activeDeviceID, activeProcID)
        }
        // 4. ONLY AFTER AudioDeviceDestroyIOProcID returns, dispose AudioConverter & scratch buffers.
        activeContext?.dispose()
    }
}

// MARK: - CoreAudio AudioQueue (Secondary Fallback) + AVFoundation (Tertiary Fallback) Backend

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

    private let lock = NSLock()
    private var queue: AudioQueueRef?
    private var callbackContext: AudioQueueCallbackContext?
    private var retainedContextPtr: UnsafeMutableRawPointer?
    private let observedDeviceID: AudioDeviceID
    private let capturedState: CoreAudioDeviceQueries.DeviceAudioState
    private var registeredListeners: [CoreAudioRegisteredListener] = []
    private let listenerQueue = DispatchQueue(label: "com.local-operator.computer.audio-queue-route")

    static func makeInputFormat(sampleRate: Double = 16_000.0) -> AudioStreamBasicDescription {
        CoreAudioDeviceQueries.makeTargetPCM16Format(sampleRate: sampleRate)
    }

    static func samplesPerBuffer(sampleRate: Double = 16_000.0) -> Int {
        max(160, Int((sampleRate * defaultBufferDurationSeconds).rounded()))
    }

    static func bytesPerBuffer(sampleRate: Double = 16_000.0) -> UInt32 {
        UInt32(samplesPerBuffer(sampleRate: sampleRate) * MemoryLayout<Int16>.size)
    }

    static func start(
        sampleRate: Double = 16_000.0,
        onPCM: @escaping @Sendable (UnsafeBufferPointer<Int16>) -> Void
    ) throws -> AudioQueueVoiceHandle {
        guard let deviceID = CoreAudioDeviceQueries.defaultInputDeviceID(),
              CoreAudioDeviceQueries.isDeviceAlive(deviceID),
              CoreAudioDeviceQueries.inputChannelCount(deviceID) > 0 else {
            throw ComputerAPIError(
                httpStatus: 503,
                code: "microphone_unavailable",
                message: "No active audio input device available."
            )
        }
        let capturedState = CoreAudioDeviceQueries.queryDeviceState(for: deviceID)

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

        return AudioQueueVoiceHandle(
            queue: queue,
            callbackContext: context,
            retainedContextPtr: contextPtr,
            observedDeviceID: deviceID,
            capturedState: capturedState
        )
    }

    private init(
        queue: AudioQueueRef,
        callbackContext: AudioQueueCallbackContext,
        retainedContextPtr: UnsafeMutableRawPointer,
        observedDeviceID: AudioDeviceID,
        capturedState: CoreAudioDeviceQueries.DeviceAudioState
    ) {
        self.queue = queue
        self.callbackContext = callbackContext
        self.retainedContextPtr = retainedContextPtr
        self.observedDeviceID = observedDeviceID
        self.capturedState = capturedState
    }

    deinit {
        stop()
    }

    func observeInputChanges(_ notify: @escaping @Sendable () -> Void) {
        lock.withLock {
            guard queue != nil, registeredListeners.isEmpty, let context = callbackContext else { return }
            registeredListeners = registerCoreAudioDeviceListeners(
                deviceID: observedDeviceID,
                capturedState: capturedState,
                queue: listenerQueue,
                isStopped: { context.isStopped },
                notify: notify
            )
        }
    }

    func stop() {
        let (activeQueue, activeContext, activePtr, activeListeners): (
            AudioQueueRef?, AudioQueueCallbackContext?, UnsafeMutableRawPointer?, [CoreAudioRegisteredListener]
        ) = lock.withLock {
            let q = queue
            let ctx = callbackContext
            let ptr = retainedContextPtr
            let listeners = registeredListeners
            queue = nil
            callbackContext = nil
            retainedContextPtr = nil
            registeredListeners = []
            return (q, ctx, ptr, listeners)
        }
        removeCoreAudioDeviceListeners(activeListeners, queue: listenerQueue)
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

final class AVFoundationVoiceBackend: VoiceCaptureBackend, @unchecked Sendable {
    typealias EngineStarter = @Sendable (@escaping @Sendable (UnsafeBufferPointer<Int16>) -> Void) throws -> any VoiceAudioEngineHandle

    private let targetSampleRate: Double
    private let tapBufferSize: AVAudioFrameCount
    private let lock = NSLock()
    /// Tracks whether the most recent primary (`voiceProcessing: true`) start already fell back
    /// at init time from Tier 1 (Direct HAL) to Tier 2 (AudioQueue), so a subsequent watchdog
    /// recovery (`voiceProcessing: false`) advances straight to Tier 3 (AVAudioEngine) instead
    /// of repeating the same Tier 2 backend.
    private var primaryFellBackToAudioQueue = false
    private let halStarter: EngineStarter?
    private let audioQueueStarter: EngineStarter?
    private let avAudioEngineStarter: EngineStarter?

    init(
        targetSampleRate: Double,
        tapBufferSize: AVAudioFrameCount,
        halStarter: EngineStarter? = nil,
        audioQueueStarter: EngineStarter? = nil,
        avAudioEngineStarter: EngineStarter? = nil
    ) {
        self.targetSampleRate = targetSampleRate
        self.tapBufferSize = tapBufferSize
        self.halStarter = halStarter
        self.audioQueueStarter = audioQueueStarter
        self.avAudioEngineStarter = avAudioEngineStarter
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
        // 3-tier capture chain:
        // Primary (`voiceProcessing: true`): Direct CoreAudio input-only HAL IOProc + AudioConverter
        // (~68 ms warm / ~175 ms cold, ~2.6 ms teardown, no AQME linger or CADefaultDeviceAggregate).
        // Secondary (`voiceProcessing: false` watchdog recovery, or HAL init fallback): AudioQueueNewInput.
        // Tertiary: standard non-VPIO AVAudioEngine (also chosen directly on watchdog recovery when
        // primary already fell back to AudioQueue at init time).
        if voiceProcessing {
            lock.withLock { primaryFellBackToAudioQueue = false }
            do {
                if let halStarter {
                    return try halStarter(onPCM)
                }
                return try CoreAudioHALVoiceHandle.start(sampleRate: targetSampleRate, onPCM: onPCM)
            } catch let apiError as ComputerAPIError where apiError.code == "microphone_unavailable" {
                throw apiError
            } catch {
                fputs("[voice] hal_audio_fallback\n", stderr)
            }
            do {
                let handle: any VoiceAudioEngineHandle
                if let audioQueueStarter {
                    handle = try audioQueueStarter(onPCM)
                } else {
                    handle = try AudioQueueVoiceHandle.start(sampleRate: targetSampleRate, onPCM: onPCM)
                }
                lock.withLock { primaryFellBackToAudioQueue = true }
                return handle
            } catch let apiError as ComputerAPIError where apiError.code == "microphone_unavailable" {
                throw apiError
            } catch {
                fputs("[voice] audio_queue_fallback\n", stderr)
            }
            if let avAudioEngineStarter {
                return try avAudioEngineStarter(onPCM)
            }
            return try startStandardAVAudioEngine(onPCM: onPCM)
        }

        let skipAudioQueue = lock.withLock { () -> Bool in
            let alreadyOnAudioQueue = primaryFellBackToAudioQueue
            primaryFellBackToAudioQueue = false
            return alreadyOnAudioQueue
        }
        if !skipAudioQueue {
            do {
                if let audioQueueStarter {
                    return try audioQueueStarter(onPCM)
                }
                return try AudioQueueVoiceHandle.start(sampleRate: targetSampleRate, onPCM: onPCM)
            } catch let apiError as ComputerAPIError where apiError.code == "microphone_unavailable" {
                throw apiError
            } catch {
                fputs("[voice] audio_queue_fallback\n", stderr)
            }
        }
        if let avAudioEngineStarter {
            return try avAudioEngineStarter(onPCM)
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
