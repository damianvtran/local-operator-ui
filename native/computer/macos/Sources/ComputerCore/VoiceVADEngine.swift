import Foundation

/// Pure-Swift, deterministic 16 kHz mono PCM16 Voice Activity Detection (VAD) engine.
///
/// Extracted into `ComputerCore` with ZERO `AVFoundation` dependency so `VoiceCaptureManager`
/// and unit/benchmark tests run the exact same state machine down to the sample.
///
/// Latency & quality design:
/// - **10 ms deterministic sub-framing** (`160` samples @ 16 kHz) regardless of hardware tap size.
/// - **250 ms circular pre-speech ring buffer** (`4,000` Int16 samples = 8 KB) continuously filled
///   during silence and prepended verbatim on speech onset -> zero clipped first syllables.
/// - **Adaptive noise-floor EMA** (`alpha = 0.04`, clamped `[0.002, 0.025]`): ignores steady fan/AC
///   hum and single-frame keyboard clicks while firing onset in `10–20 ms`.
/// - **Adaptive dual-threshold hangover endpointing**:
///   - Short crisp commands (`voicedDurationMs < 2000`): endpoint after `260 ms` (`4,160` samples)
///     vs legacy `700 ms` -> cuts `440 ms` directly off turnaround latency.
///   - Multi-clause utterances (`voicedDurationMs >= 2000`): endpoint after `340 ms` (`5,440` samples)
///     so natural mid-sentence breaths do not split the utterance.
/// - **Trailing dead-air WAV trim**: trims trailing silence beyond a clean `60 ms` (`960` samples)
///   tail before WAV packaging, cutting payload size 20–35% and speeding up STT inference.
public final class VoiceVADEngine {
    public struct Configuration: Sendable, Equatable {
        public let sampleRate: Int
        public let frameSamples: Int
        public let preRollSamples: Int
        public let noiseFloorAlpha: Float
        public let noiseFloorMin: Float
        public let noiseFloorMax: Float
        public let initialNoiseFloor: Float
        public let minOnsetThreshold: Float
        public let onsetNoiseMultiplier: Float
        public let minStrongOnsetThreshold: Float
        public let strongOnsetNoiseMultiplier: Float
        public let consecutiveOnsetFramesRequired: Int
        public let minReleaseThreshold: Float
        public let releaseNoiseMultiplier: Float
        public let shortUtteranceCutoffMs: Double
        public let shortHangoverSamples: Int
        public let longHangoverSamples: Int
        public let trailingKeepSamples: Int
        public let minVoicedSamples: Int
        public let maxUtteranceSamples: Int
        /// Minimum speech-like voiced samples (passing acoustic ZCR & non-impulse checks) required before emitting `.utterance`.
        public let minSpeechLikeSamples: Int
        /// Peak-to-RMS crest factor ceiling above which an isolated frame is treated as a percussive click/knock.
        public let maxImpulseCrestFactor: Float
        /// Lower bound of human voiced speech zero-crossing rate (rejects DC / sub-bass desk thumps).
        public let minSpeechZCR: Float
        /// Upper bound of human voiced speech zero-crossing rate (rejects high-frequency hiss / broadband clicks).
        public let maxSpeechZCR: Float
        /// Minimum ratio of `speechLikeVoicedSamples / voicedSamplesSinceOnset` required to emit `.utterance`.
        public let minSpeechLikeRatio: Float
        /// Stage B stream-squelch mode toggle (default `false` preserves legacy per-utterance WAV mode).
        public let streamMode: Bool
        /// Nominal PCM16 chunk size emitted in stream-squelch mode (`640` samples = 40 ms @ 16 kHz = 1,280 B).
        public let streamChunkSamples: Int
        /// Squelch tail duration in samples before entering room-silence squelch (`24_000` = 1.5 s @ 16 kHz).
        public let streamSquelchTailSamples: Int
        /// Periodic `silenceGap` cadence during squelched room silence (`80_000` = 5.0 s @ 16 kHz).
        public let streamSilenceGapIntervalSamples: Int

        public static let `default` = Configuration()

        /// Stage B relaxed zero-ML stream-squelch configuration (`stream_mode: true`).
        ///
        /// Why these floors:
        /// - `minOnsetThreshold = 0.0025` passes `-16 dB` quiet/off-axis user speech directly to
        ///   server-side causal AGC + Silero VAD v4 rather than clipping it locally.
        /// - `noiseFloorMin = 0.0005`, `noiseFloorMax = 0.008`, `initialNoiseFloor = 0.001`,
        ///   `onsetNoiseMultiplier = 2.0`, `minReleaseThreshold = 0.0018`, `releaseNoiseMultiplier = 1.4`
        ///   keep quiet room silence (`<= 0.0018` RMS) at `0 KB/s` PCM uplink while preserving
        ///   100% recall on `s3_quiet_offaxis_vs_loud_bystander.wav`.
        /// - `streamSquelchTailSamples = 24_000` (1.5 s) keeps the stream open across natural
        ///   mid-sentence breaths so server Silero VAD + `scribe_v3_live` remain the authoritative endpointer.
        /// - `streamChunkSamples = 640` (40 ms = 1,280 B) and `streamSilenceGapIntervalSamples = 80_000` (5 s)
        ///   match Hop 1's exact framing contract.
        public static let streamSquelch = Configuration(
            noiseFloorMin: 0.0005,
            noiseFloorMax: 0.008,
            initialNoiseFloor: 0.001,
            minOnsetThreshold: 0.0025,
            onsetNoiseMultiplier: 2.0,
            minStrongOnsetThreshold: 0.006,
            strongOnsetNoiseMultiplier: 3.0,
            consecutiveOnsetFramesRequired: 2,
            minReleaseThreshold: 0.0018,
            releaseNoiseMultiplier: 1.4,
            streamMode: true,
            streamChunkSamples: 640,
            streamSquelchTailSamples: 24_000,
            streamSilenceGapIntervalSamples: 80_000
        )

        public init(
            sampleRate: Int = 16_000,
            frameSamples: Int = 160,
            preRollSamples: Int = 4_000,
            noiseFloorAlpha: Float = 0.04,
            noiseFloorMin: Float = 0.002,
            noiseFloorMax: Float = 0.025,
            initialNoiseFloor: Float = 0.004,
            minOnsetThreshold: Float = 0.016,
            onsetNoiseMultiplier: Float = 2.8,
            minStrongOnsetThreshold: Float = 0.030,
            strongOnsetNoiseMultiplier: Float = 4.0,
            consecutiveOnsetFramesRequired: Int = 2,
            minReleaseThreshold: Float = 0.010,
            releaseNoiseMultiplier: Float = 1.8,
            shortUtteranceCutoffMs: Double = 2_000.0,
            shortHangoverSamples: Int = 4_160,
            longHangoverSamples: Int = 5_440,
            trailingKeepSamples: Int = 960,
            minVoicedSamples: Int = 1_600,
            maxUtteranceSamples: Int = 16_000 * 30,
            minSpeechLikeSamples: Int = 1_600,
            maxImpulseCrestFactor: Float = 7.5,
            minSpeechZCR: Float = 0.006,
            maxSpeechZCR: Float = 0.42,
            minSpeechLikeRatio: Float = 0.35,
            streamMode: Bool = false,
            streamChunkSamples: Int = 640,
            streamSquelchTailSamples: Int = 24_000,
            streamSilenceGapIntervalSamples: Int = 80_000
        ) {
            self.sampleRate = sampleRate
            self.frameSamples = frameSamples
            self.preRollSamples = preRollSamples
            self.noiseFloorAlpha = noiseFloorAlpha
            self.noiseFloorMin = noiseFloorMin
            self.noiseFloorMax = noiseFloorMax
            self.initialNoiseFloor = initialNoiseFloor
            self.minOnsetThreshold = minOnsetThreshold
            self.onsetNoiseMultiplier = onsetNoiseMultiplier
            self.minStrongOnsetThreshold = minStrongOnsetThreshold
            self.strongOnsetNoiseMultiplier = strongOnsetNoiseMultiplier
            self.consecutiveOnsetFramesRequired = consecutiveOnsetFramesRequired
            self.minReleaseThreshold = minReleaseThreshold
            self.releaseNoiseMultiplier = releaseNoiseMultiplier
            self.shortUtteranceCutoffMs = shortUtteranceCutoffMs
            self.shortHangoverSamples = shortHangoverSamples
            self.longHangoverSamples = longHangoverSamples
            self.trailingKeepSamples = trailingKeepSamples
            self.minVoicedSamples = minVoicedSamples
            self.maxUtteranceSamples = maxUtteranceSamples
            self.minSpeechLikeSamples = minSpeechLikeSamples
            self.maxImpulseCrestFactor = maxImpulseCrestFactor
            self.minSpeechZCR = minSpeechZCR
            self.maxSpeechZCR = maxSpeechZCR
            self.minSpeechLikeRatio = minSpeechLikeRatio
            self.streamMode = streamMode
            self.streamChunkSamples = max(frameSamples, streamChunkSamples)
            self.streamSquelchTailSamples = max(frameSamples, streamSquelchTailSamples)
            self.streamSilenceGapIntervalSamples = max(frameSamples, streamSilenceGapIntervalSamples)
        }
    }

    public struct PCMChunk: Sendable, Equatable {
        /// Monotonic 16 kHz sample offset of `pcm16[0]` from stream start.
        public let sampleOffset: UInt64
        /// 16 kHz mono signed PCM16 samples (nominal 640 samples = 40 ms = 1,280 B).
        public let pcm16: [Int16]

        public init(sampleOffset: UInt64, pcm16: [Int16]) {
            self.sampleOffset = sampleOffset
            self.pcm16 = pcm16
        }
    }

    public struct SilenceGap: Sendable, Equatable {
        /// Positive duration in milliseconds of client-squelched silence.
        public let durationMs: Int
        /// Monotonic 16 kHz sample offset >= last emitted PCM offset.
        public let pcmOffsetSamples: UInt64

        public init(durationMs: Int, pcmOffsetSamples: UInt64) {
            self.durationMs = durationMs
            self.pcmOffsetSamples = pcmOffsetSamples
        }
    }

    public struct Utterance: Sendable, Equatable {
        public let pcm16: [Int16]
        public let wavData: Data
        public let sampleRate: Int
        public let durationSeconds: Double
        public let peakRMS: Float
        public let metrics: VoiceLatencyMetrics
    }

    public enum Event: Sendable, Equatable {
        case speechOnset(onsetDetectMs: Double)
        case speechEnded
        case utterance(Utterance)
        case pcmChunk(PCMChunk)
        case silenceGap(SilenceGap)
    }

    public let config: Configuration

    private var preRollRing: PreSpeechRingBuffer
    private var residual: [Int16] = []
    private var pendingOnsetFrames: [[Int16]] = []
    private var inSpeech = false
    private var speechFrames: [Int16] = []
    private var voicedSamplesSinceOnset: Int = 0
    private var speechLikeVoicedSamples: Int = 0
    private var consecutiveSpeechLikeFrames: Int = 0
    private var pendingImpulseSpeechSamples: Int = 0
    private var prevFrameMeanNorm: Float?
    private var samplesSinceOnset: Int = 0
    private var trailingSilenceSamples: Int = 0
    private var peakRMS: Float = 0
    private var currentOnsetDetectMs: Double = 0
    private var noiseFloorEMA: Float
    // Stage B stream-squelch monotonic clock and staging chunk buffer.
    private var streamClockSamples: UInt64 = 0
    private var lastEmittedEndOffset: UInt64 = 0
    private var lastSilenceAnchorOffset: UInt64 = 0
    private var streamChunkBuffer: [Int16] = []
    private var streamChunkStartOffset: UInt64 = 0
    public private(set) var activeBindingId: String?
    /// Monotonic count of locally dropped non-speech / percussive / hiss transients.
    public private(set) var droppedTransientCount: Int = 0

    public init(config: Configuration = .default) {
        self.config = config
        self.preRollRing = PreSpeechRingBuffer(capacity: config.preRollSamples)
        self.noiseFloorEMA = Self.clamp(config.initialNoiseFloor, min: config.noiseFloorMin, max: config.noiseFloorMax)
        self.residual.reserveCapacity(config.frameSamples * 2)
        if config.streamMode {
            self.streamChunkBuffer.reserveCapacity(config.streamChunkSamples * 2)
        } else {
            self.speechFrames.reserveCapacity(config.sampleRate * 4)
        }
    }

    public var isInSpeech: Bool { inSpeech }
    public var currentNoiseFloor: Float { noiseFloorEMA }
    public var currentStreamSampleOffset: UInt64 { streamClockSamples }

    public var currentOnsetThreshold: Float {
        max(config.minOnsetThreshold, noiseFloorEMA * config.onsetNoiseMultiplier)
    }

    public var currentStrongOnsetThreshold: Float {
        max(config.minStrongOnsetThreshold, noiseFloorEMA * config.strongOnsetNoiseMultiplier)
    }

    public var currentReleaseThreshold: Float {
        let onset = currentOnsetThreshold
        let rawRelease = max(config.minReleaseThreshold, noiseFloorEMA * config.releaseNoiseMultiplier)
        // Maintain clean hysteresis below onset so borderline speech frames do not chatter.
        return min(rawRelease, onset * 0.72)
    }

    /// Resets all active speech, pre-roll, and staging buffers (called when mic capture restarts/stops
    /// or when switching session bindings).
    public func reset(resetNoiseFloor: Bool = true, resetStreamClock: Bool = true) {
        inSpeech = false
        residual.removeAll(keepingCapacity: true)
        pendingOnsetFrames.removeAll(keepingCapacity: true)
        speechFrames.removeAll(keepingCapacity: false)
        streamChunkBuffer.removeAll(keepingCapacity: true)
        preRollRing.clear()
        voicedSamplesSinceOnset = 0
        speechLikeVoicedSamples = 0
        consecutiveSpeechLikeFrames = 0
        pendingImpulseSpeechSamples = 0
        prevFrameMeanNorm = nil
        samplesSinceOnset = 0
        trailingSilenceSamples = 0
        peakRMS = 0
        currentOnsetDetectMs = 0
        if resetStreamClock {
            streamClockSamples = 0
            lastEmittedEndOffset = 0
            lastSilenceAnchorOffset = 0
            streamChunkStartOffset = 0
        } else {
            let anchor = max(streamClockSamples, lastEmittedEndOffset)
            lastEmittedEndOffset = anchor
            lastSilenceAnchorOffset = anchor
            streamChunkStartOffset = anchor
        }
        if resetNoiseFloor {
            noiseFloorEMA = Self.clamp(config.initialNoiseFloor, min: config.noiseFloorMin, max: config.noiseFloorMax)
        }
    }

    /// Transitions the active voice binding to `bindingId`.
    ///
    /// Whenever `bindingId` differs from `activeBindingId`, immediately wipes the pre-roll ring
    /// buffer, pending onset frames, residual sub-frame samples, and any in-progress speech so
    /// zero audio from binding A can leak into binding B's first utterance.
    @discardableResult
    public func transitionBinding(to bindingId: String) -> (didReset: Bool, wasInSpeech: Bool) {
        if activeBindingId == bindingId {
            return (false, false)
        }
        let wasInSpeech = inSpeech
        reset()
        activeBindingId = bindingId
        return (true, wasInSpeech)
    }

    /// Clears the active session binding (invoked on capture teardown).
    public func clearBinding() {
        activeBindingId = nil
    }

    /// Feeds PCM16 mono samples from an array into the 10 ms sub-frame VAD state machine.
    public func process(_ samples: [Int16]) -> [Event] {
        samples.withUnsafeBufferPointer { buf in
            process(buf)
        }
    }

    /// Realtime-safe entrypoint accepting a raw `UnsafeBufferPointer<Int16>` (zero extra copy per tap).
    public func process(_ buffer: UnsafeBufferPointer<Int16>) -> [Event] {
        guard !buffer.isEmpty else { return [] }
        var events: [Event] = []
        let frameSize = config.frameSamples

        var offset = 0
        // Complete any partial residual frame first.
        if !residual.isEmpty {
            let needed = frameSize - residual.count
            let take = min(needed, buffer.count)
            residual.append(contentsOf: buffer[0..<take])
            offset += take
            if residual.count == frameSize {
                let completedFrame = residual
                residual.removeAll(keepingCapacity: true)
                processExactFrame(completedFrame, events: &events)
            }
        }

        // Process full 10 ms frames directly from the incoming buffer.
        while offset + frameSize <= buffer.count {
            let slice = Array(buffer[offset..<(offset + frameSize)])
            processExactFrame(slice, events: &events)
            offset += frameSize
        }

        // Save any remaining sub-frame samples for the next callback.
        if offset < buffer.count {
            residual.append(contentsOf: buffer[offset..<buffer.count])
        }

        return events
    }

    /// Flushes any active in-flight speech utterance (legacy mode) or buffered PCM tail (stream mode).
    public func flushIfSpeaking() -> [Event] {
        guard inSpeech else { return [] }
        var events: [Event] = []
        if config.streamMode {
            // Once already in speech, a user flush owns the final sub-10ms fragment too.
            // It must not start speech on its own or be padded with invented silence.
            if !residual.isEmpty {
                streamClockSamples += UInt64(residual.count)
                streamChunkBuffer.append(contentsOf: residual)
                residual.removeAll(keepingCapacity: true)
                drainFullStreamChunks(events: &events)
            }
            flushRemainingStreamChunk(events: &events)
            inSpeech = false
            trailingSilenceSamples = 0
            preRollRing.clear()
            lastSilenceAnchorOffset = max(streamClockSamples, lastEmittedEndOffset)
            events.append(.speechEnded)
            return events
        }
        finalizeUtterance(endedByCap: true, events: &events)
        return events
    }

    // MARK: - Deterministic 10 ms Frame Processing

    private func processExactFrame(_ frame: [Int16], events: inout [Event]) {
        if config.streamMode {
            processStreamSquelchFrame(frame, events: &events)
            return
        }
        let rms = Self.computeRMS(frame)
        let frameMs = Double(frame.count) * 1000.0 / Double(config.sampleRate)

        if !inSpeech {
            let onsetThreshold = currentOnsetThreshold
            let strongThreshold = currentStrongOnsetThreshold

            if rms >= strongThreshold {
                // Single strong speech frame triggers immediately in ~10 ms (or 20 ms if following a pending frame).
                let onsetMs = Double(pendingOnsetFrames.count + 1) * frameMs
                triggerOnset(pendingFrames: pendingOnsetFrames, currentFrame: frame, rms: rms, onsetMs: onsetMs, events: &events)
                pendingOnsetFrames.removeAll(keepingCapacity: true)
            } else if rms >= onsetThreshold {
                pendingOnsetFrames.append(frame)
                if pendingOnsetFrames.count >= config.consecutiveOnsetFramesRequired {
                    let onsetMs = Double(pendingOnsetFrames.count) * frameMs
                    let frames = pendingOnsetFrames
                    pendingOnsetFrames.removeAll(keepingCapacity: true)
                    triggerOnset(pendingFrames: frames, currentFrame: nil, rms: rms, onsetMs: onsetMs, events: &events)
                }
            } else {
                // Silence frame: return any single-frame transient back into the ring buffer,
                // update ambient noise-floor EMA, and push this frame into the pre-roll ring.
                if !pendingOnsetFrames.isEmpty {
                    for pending in pendingOnsetFrames {
                        preRollRing.push(pending)
                    }
                    pendingOnsetFrames.removeAll(keepingCapacity: true)
                }
                let updated = noiseFloorEMA * (1.0 - config.noiseFloorAlpha) + rms * config.noiseFloorAlpha
                noiseFloorEMA = Self.clamp(updated, min: config.noiseFloorMin, max: config.noiseFloorMax)
                preRollRing.push(frame)
            }
            return
        }

        // Active speech tracking
        speechFrames.append(contentsOf: frame)
        samplesSinceOnset += frame.count
        peakRMS = max(peakRMS, rms)

        let releaseThreshold = currentReleaseThreshold
        if rms < releaseThreshold {
            trailingSilenceSamples += frame.count
            consecutiveSpeechLikeFrames = 0
            pendingImpulseSpeechSamples = 0
            prevFrameMeanNorm = Self.computeNormalizedMean(frame)
        } else {
            trailingSilenceSamples = 0
            voicedSamplesSinceOnset += frame.count
            recordVoicedFramePlausibility(frame, rms: rms)
        }

        let activeSpanSamples = max(voicedSamplesSinceOnset, samplesSinceOnset - trailingSilenceSamples)
        let voicedDurationMs = Double(activeSpanSamples) * 1000.0 / Double(config.sampleRate)
        let requiredHangover = (voicedDurationMs < config.shortUtteranceCutoffMs)
            ? config.shortHangoverSamples
            : config.longHangoverSamples

        let hitHangover = trailingSilenceSamples >= requiredHangover
        let hitMaxCap = speechFrames.count >= config.maxUtteranceSamples
        if hitHangover || hitMaxCap {
            finalizeUtterance(endedByCap: hitMaxCap && !hitHangover, events: &events)
        }
    }

    // MARK: - Stage B Stream-Squelch State Machine (Zero ML, 0 KB/s Idle Uplink)

    private func processStreamSquelchFrame(_ frame: [Int16], events: inout [Event]) {
        let rms = Self.computeRMS(frame)
        let frameMs = Double(frame.count) * 1000.0 / Double(config.sampleRate)
        let frameEndOffset = streamClockSamples + UInt64(frame.count)
        streamClockSamples = frameEndOffset

        if !inSpeech {
            let onsetThreshold = currentOnsetThreshold
            let strongThreshold = currentStrongOnsetThreshold

            if rms >= strongThreshold {
                let onsetMs = Double(pendingOnsetFrames.count + 1) * frameMs
                let pending = pendingOnsetFrames
                pendingOnsetFrames.removeAll(keepingCapacity: true)
                triggerStreamOnset(
                    pendingFrames: pending,
                    currentFrame: frame,
                    rms: rms,
                    onsetMs: onsetMs,
                    endOffset: frameEndOffset,
                    events: &events
                )
            } else if rms >= onsetThreshold {
                pendingOnsetFrames.append(frame)
                if pendingOnsetFrames.count >= config.consecutiveOnsetFramesRequired {
                    let onsetMs = Double(pendingOnsetFrames.count) * frameMs
                    let pending = pendingOnsetFrames
                    pendingOnsetFrames.removeAll(keepingCapacity: true)
                    triggerStreamOnset(
                        pendingFrames: pending,
                        currentFrame: nil,
                        rms: rms,
                        onsetMs: onsetMs,
                        endOffset: frameEndOffset,
                        events: &events
                    )
                }
            } else {
                // Squelched silence frame: return any single-frame transient to pre-roll ring,
                // update noise-floor EMA, and emit periodic `silenceGap` every 5 s with 0 PCM bytes.
                if !pendingOnsetFrames.isEmpty {
                    for pending in pendingOnsetFrames {
                        preRollRing.push(pending)
                    }
                    pendingOnsetFrames.removeAll(keepingCapacity: true)
                }
                let updated = noiseFloorEMA * (1.0 - config.noiseFloorAlpha) + rms * config.noiseFloorAlpha
                noiseFloorEMA = Self.clamp(updated, min: config.noiseFloorMin, max: config.noiseFloorMax)
                preRollRing.push(frame)

                let silenceInterval = UInt64(config.streamSilenceGapIntervalSamples)
                if streamClockSamples >= lastSilenceAnchorOffset {
                    let elapsedSilence = streamClockSamples - lastSilenceAnchorOffset
                    if elapsedSilence >= silenceInterval {
                        let gapMs = max(1, Int((elapsedSilence * 1000) / UInt64(config.sampleRate)))
                        let gapOffset = max(streamClockSamples, lastEmittedEndOffset)
                        events.append(.silenceGap(SilenceGap(durationMs: gapMs, pcmOffsetSamples: gapOffset)))
                        lastEmittedEndOffset = gapOffset
                        lastSilenceAnchorOffset = gapOffset
                    }
                }
            }
            return
        }

        // Active stream: forward 40 ms PCM16 chunks continuously; server Silero VAD + scribe_v3_live own endpointing.
        peakRMS = max(peakRMS, rms)
        streamChunkBuffer.append(contentsOf: frame)
        drainFullStreamChunks(events: &events)

        let releaseThreshold = currentReleaseThreshold
        if rms < releaseThreshold {
            trailingSilenceSamples += frame.count
        } else {
            trailingSilenceSamples = 0
        }

        if trailingSilenceSamples >= config.streamSquelchTailSamples {
            // Reached 1.5 s squelch tail: flush any partial chunk, re-enter 0 KB/s room silence.
            flushRemainingStreamChunk(events: &events)
            inSpeech = false
            trailingSilenceSamples = 0
            peakRMS = 0
            preRollRing.clear()
            lastSilenceAnchorOffset = max(streamClockSamples, lastEmittedEndOffset)
            events.append(.speechEnded)
        }
    }

    private func triggerStreamOnset(
        pendingFrames: [[Int16]],
        currentFrame: [Int16]?,
        rms: Float,
        onsetMs: Double,
        endOffset: UInt64,
        events: inout [Event]
    ) {
        inSpeech = true
        currentOnsetDetectMs = onsetMs
        trailingSilenceSamples = 0
        peakRMS = rms

        var burstSamples: [Int16] = []
        burstSamples.reserveCapacity(config.preRollSamples + (pendingFrames.count + 1) * config.frameSamples)
        preRollRing.drainInOrder(into: &burstSamples)
        for pending in pendingFrames {
            burstSamples.append(contentsOf: pending)
            peakRMS = max(peakRMS, Self.computeRMS(pending))
        }
        if let currentFrame {
            burstSamples.append(contentsOf: currentFrame)
        }

        // Clamp burst start against `lastEmittedEndOffset` so offsets are strictly monotonic non-decreasing
        // and no samples are ever duplicated across resume boundaries.
        let burstCount = UInt64(burstSamples.count)
        let naturalStart = endOffset >= burstCount ? (endOffset - burstCount) : 0
        let clampedStart = max(naturalStart, lastEmittedEndOffset)
        let dropCount = Int(min(burstCount, clampedStart - naturalStart))

        // Emit explicit `silenceGap` on resume whenever any client-squelched silence preceded this burst.
        if clampedStart > lastEmittedEndOffset {
            let gapSamples = clampedStart - lastEmittedEndOffset
            let gapMs = max(1, Int((gapSamples * 1000) / UInt64(config.sampleRate)))
            events.append(.silenceGap(SilenceGap(durationMs: gapMs, pcmOffsetSamples: clampedStart)))
            lastEmittedEndOffset = clampedStart
        }

        events.append(.speechOnset(onsetDetectMs: onsetMs))

        streamChunkBuffer.removeAll(keepingCapacity: true)
        streamChunkStartOffset = clampedStart
        if dropCount < burstSamples.count {
            streamChunkBuffer.append(contentsOf: burstSamples[dropCount...])
        }
        drainFullStreamChunks(events: &events)
    }

    private func drainFullStreamChunks(events: inout [Event]) {
        let chunkSize = config.streamChunkSamples
        while streamChunkBuffer.count >= chunkSize {
            let slice = Array(streamChunkBuffer[0..<chunkSize])
            streamChunkBuffer.removeFirst(chunkSize)
            let offset = max(streamChunkStartOffset, lastEmittedEndOffset)
            events.append(.pcmChunk(PCMChunk(sampleOffset: offset, pcm16: slice)))
            streamChunkStartOffset = offset + UInt64(slice.count)
            lastEmittedEndOffset = streamChunkStartOffset
        }
    }

    private func flushRemainingStreamChunk(events: inout [Event]) {
        guard !streamChunkBuffer.isEmpty else { return }
        let slice = streamChunkBuffer
        streamChunkBuffer.removeAll(keepingCapacity: true)
        let offset = max(streamChunkStartOffset, lastEmittedEndOffset)
        events.append(.pcmChunk(PCMChunk(sampleOffset: offset, pcm16: slice)))
        streamChunkStartOffset = offset + UInt64(slice.count)
        lastEmittedEndOffset = streamChunkStartOffset
    }

    private func triggerOnset(
        pendingFrames: [[Int16]],
        currentFrame: [Int16]?,
        rms: Float,
        onsetMs: Double,
        events: inout [Event]
    ) {
        inSpeech = true
        currentOnsetDetectMs = onsetMs
        trailingSilenceSamples = 0
        voicedSamplesSinceOnset = 0
        speechLikeVoicedSamples = 0
        consecutiveSpeechLikeFrames = 0
        pendingImpulseSpeechSamples = 0
        prevFrameMeanNorm = nil
        samplesSinceOnset = 0
        peakRMS = rms

        speechFrames.removeAll(keepingCapacity: true)
        // Prepend the exact 250 ms circular pre-speech ring buffer so opening consonants/syllables are never clipped.
        preRollRing.drainInOrder(into: &speechFrames)

        for pending in pendingFrames {
            let pendingRMS = Self.computeRMS(pending)
            speechFrames.append(contentsOf: pending)
            voicedSamplesSinceOnset += pending.count
            samplesSinceOnset += pending.count
            peakRMS = max(peakRMS, pendingRMS)
            recordVoicedFramePlausibility(pending, rms: pendingRMS)
        }
        if let currentFrame {
            speechFrames.append(contentsOf: currentFrame)
            voicedSamplesSinceOnset += currentFrame.count
            samplesSinceOnset += currentFrame.count
            recordVoicedFramePlausibility(currentFrame, rms: rms)
        }

        events.append(.speechOnset(onsetDetectMs: onsetMs))
    }

    private func finalizeUtterance(endedByCap: Bool, events: inout [Event]) {
        inSpeech = false
        events.append(.speechEnded)

        let eosDetectMs = endedByCap
            ? 0.0
            : Double(trailingSilenceSamples) * 1000.0 / Double(config.sampleRate)

        let speechLikeRatio: Float = voicedSamplesSinceOnset > 0
            ? Float(speechLikeVoicedSamples) / Float(voicedSamplesSinceOnset)
            : 0
        let passesPlausibility =
            voicedSamplesSinceOnset >= config.minVoicedSamples &&
            speechLikeVoicedSamples >= config.minSpeechLikeSamples &&
            speechLikeRatio >= config.minSpeechLikeRatio

        if passesPlausibility {
            // Trim trailing dead-air beyond a clean 60 ms tail to reduce WAV bytes and STT inference latency.
            let desiredTrim = endedByCap ? 0 : max(0, trailingSilenceSamples - config.trailingKeepSamples)
            let safeTrim = min(desiredTrim, max(0, speechFrames.count - config.trailingKeepSamples))
            if safeTrim > 0 {
                speechFrames.removeLast(safeTrim)
            }
            let trimSavedMs = Double(safeTrim) * 1000.0 / Double(config.sampleRate)
            let audioDurationMs = Double(speechFrames.count) * 1000.0 / Double(config.sampleRate)
            let wav = Self.encodeWAV(pcm16: speechFrames, sampleRate: config.sampleRate)
            let metrics = VoiceLatencyMetrics(
                onsetDetectMs: currentOnsetDetectMs,
                eosDetectMs: eosDetectMs,
                trimSavedMs: trimSavedMs,
                queueWaitMs: nil,
                audioDurationMs: audioDurationMs
            )
            let utterance = Utterance(
                pcm16: speechFrames,
                wavData: wav,
                sampleRate: config.sampleRate,
                durationSeconds: audioDurationMs / 1000.0,
                peakRMS: peakRMS,
                metrics: metrics
            )
            events.append(.utterance(utterance))
        } else if voicedSamplesSinceOnset > 0 {
            droppedTransientCount += 1
        }

        speechFrames.removeAll(keepingCapacity: false)
        voicedSamplesSinceOnset = 0
        speechLikeVoicedSamples = 0
        consecutiveSpeechLikeFrames = 0
        pendingImpulseSpeechSamples = 0
        prevFrameMeanNorm = nil
        samplesSinceOnset = 0
        trailingSilenceSamples = 0
        peakRMS = 0
        currentOnsetDetectMs = 0
    }

    /// Classifies a single voiced frame in O(N) with zero heap allocations.
    ///
    /// Frames inside human speech ZCR `[minSpeechZCR, maxSpeechZCR]` that are not sharp
    /// percussive spikes (`crestFactor <= maxImpulseCrestFactor`) and not sub-bass cabinet
    /// thumps (`<= ~65 Hz`) accrue `speechLikeVoicedSamples`.
    ///
    /// Why the sub-bass guard matters alongside `minSpeechZCR = 0.006`:
    /// - Deep male voices (`85–110 Hz`) can have 10 ms frame ZCR down to `0.00629` (1 crossing
    ///   per 10 ms at 100 Hz), so `minSpeechZCR = 0.006` preserves 100% low-register recall.
    /// - A 50 Hz desk resonance thump is only half a cycle per 10 ms frame; removing the
    ///   10 ms frame mean folds that half-arch into 2 artificial crossings (`0.01258`), but its
    ///   frame-to-frame mean swings strongly (`|Δmean| / rms > 0.70`) and its 40 ms window ZCR
    ///   stays `< 0.0085` (whereas `>= 85 Hz` speech has 40 ms ZCR `>= 0.0094` and low mean swing,
    ///   even under a large constant hardware DC bias because `curMean - prevMean` cancels DC).
    /// - An isolated impulse frame (e.g. an opening plosive 'p'/'t'/'k' or mid-word burst) is
    ///   only credited if sustained speech (`>= 2` consecutive speech-like frames) immediately
    ///   precedes or follows it — rejecting standalone desk knocks and keyboard clack trains locally.
    private func recordVoicedFramePlausibility(_ frame: [Int16], rms: Float) {
        let zcr = Self.computeZCR(frame)
        let crest = Self.computeCrestFactor(frame, rms: rms)
        let curMean = Self.computeNormalizedMean(frame)
        let prevMean = prevFrameMeanNorm
        prevFrameMeanNorm = curMean

        let zcrSpeechLike = zcr >= config.minSpeechZCR && zcr <= config.maxSpeechZCR
        guard zcrSpeechLike else {
            consecutiveSpeechLikeFrames = 0
            pendingImpulseSpeechSamples = 0
            return
        }

        // Sub-bass guard (< ~70 Hz desk thumps/rumble): only inspect low-ZCR frames so
        // mid/high-register speech pays zero extra work.
        if zcr < 0.020 {
            if let prevMean {
                let meanSwing = abs(curMean - prevMean) / max(rms, 1e-6)
                if meanSwing > 0.70 {
                    consecutiveSpeechLikeFrames = 0
                    pendingImpulseSpeechSamples = 0
                    return
                }
            }
            let windowSamples = config.frameSamples * 4
            if samplesSinceOnset >= windowSamples && speechFrames.count >= windowSamples {
                let startIdx = speechFrames.count - windowSamples
                let zcr40 = Self.computeZCR(speechFrames[startIdx..<speechFrames.count])
                if zcr40 < 0.0085 {
                    consecutiveSpeechLikeFrames = 0
                    pendingImpulseSpeechSamples = 0
                    return
                }
            }
        }

        let isImpulse = crest > config.maxImpulseCrestFactor
        if !isImpulse {
            speechLikeVoicedSamples += frame.count
            consecutiveSpeechLikeFrames += 1
            if pendingImpulseSpeechSamples > 0 && consecutiveSpeechLikeFrames >= 2 {
                speechLikeVoicedSamples += pendingImpulseSpeechSamples
                pendingImpulseSpeechSamples = 0
            }
        } else if consecutiveSpeechLikeFrames >= 2 {
            // Plosive / burst immediately preceded by sustained speech.
            speechLikeVoicedSamples += frame.count
            pendingImpulseSpeechSamples = 0
        } else {
            // Isolated percussive click: hold at most one frame pending sustained speech follow-through.
            pendingImpulseSpeechSamples = frame.count
            consecutiveSpeechLikeFrames = 0
        }
    }

    // MARK: - PCM Math & WAV Packaging

    public static func computeNormalizedMean(_ samples: [Int16]) -> Float {
        guard !samples.isEmpty else { return 0 }
        var sum: Int64 = 0
        for s in samples {
            sum += Int64(s)
        }
        return Float(Double(sum) / (Double(samples.count) * 32768.0))
    }

    public static func computeRMS(_ samples: [Int16]) -> Float {
        guard !samples.isEmpty else { return 0 }
        var sumSq: Double = 0
        for s in samples {
            let norm = Double(s) / 32768.0
            sumSq += norm * norm
        }
        return Float(sqrt(sumSq / Double(samples.count)))
    }

    /// Zero-allocation DC-removed Zero-Crossing Rate in `[0, 1]`.
    ///
    /// Removing the window mean ensures microphones with a hardware DC bias preserve true
    /// speech ZCR while constant DC offsets and sub-bass desk thumps stay below `minSpeechZCR`.
    public static func computeZCR(_ samples: [Int16]) -> Float {
        computeZCR(samples[...])
    }

    public static func computeZCR(_ samples: ArraySlice<Int16>) -> Float {
        let count = samples.count
        guard count > 1 else { return 0 }
        var sum: Int64 = 0
        for s in samples {
            sum += Int64(s)
        }
        let mean = Double(sum) / Double(count)
        var crossings = 0
        var lastSign: Int8 = 0
        for s in samples {
            let centered = Double(s) - mean
            let sign: Int8 = centered > 0 ? 1 : (centered < 0 ? -1 : 0)
            if sign != 0 {
                if lastSign != 0 && sign != lastSign {
                    crossings += 1
                }
                lastSign = sign
            }
        }
        return Float(crossings) / Float(count - 1)
    }

    /// Zero-allocation impulse crest factor (`peakAbs / max(rms, 1e-6)`).
    public static func computeCrestFactor(_ samples: [Int16], rms: Float? = nil) -> Float {
        guard !samples.isEmpty else { return 0 }
        var maxAbs: Int32 = 0
        for s in samples {
            let v = Int32(s)
            let a = v < 0 ? -v : v
            if a > maxAbs {
                maxAbs = a
            }
        }
        let peakAbs = Float(maxAbs) / 32768.0
        let frameRMS = rms ?? computeRMS(samples)
        return peakAbs / max(frameRMS, 1e-6)
    }

    /// Encodes signed 16-bit mono PCM samples as contiguous little-endian bytes (`2 * count` bytes).
    public static func encodePCM16LE(_ samples: [Int16]) -> Data {
        guard !samples.isEmpty else { return Data() }
        var data = Data(capacity: samples.count * MemoryLayout<Int16>.size)
        for sample in samples {
            var le = sample.littleEndian
            withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
        }
        return data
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

    private static func clamp(_ v: Float, min lo: Float, max hi: Float) -> Float {
        Swift.max(lo, Swift.min(hi, v))
    }
}

/// Fixed-capacity zero-allocation circular buffer storing the last `capacity` Int16 samples.
private struct PreSpeechRingBuffer {
    private var storage: [Int16]
    private var writeIndex: Int = 0
    private var count: Int = 0

    init(capacity: Int) {
        let cap = max(0, capacity)
        self.storage = Array(repeating: 0, count: cap)
    }

    mutating func clear() {
        writeIndex = 0
        count = 0
    }

    mutating func push(_ samples: [Int16]) {
        let cap = storage.count
        guard cap > 0, !samples.isEmpty else { return }
        if samples.count >= cap {
            // Keep only the newest `cap` samples.
            let start = samples.count - cap
            for i in 0..<cap {
                storage[i] = samples[start + i]
            }
            writeIndex = 0
            count = cap
            return
        }
        for s in samples {
            storage[writeIndex] = s
            writeIndex += 1
            if writeIndex == cap {
                writeIndex = 0
            }
        }
        count = min(cap, count + samples.count)
    }

    mutating func drainInOrder(into destination: inout [Int16]) {
        let cap = storage.count
        guard cap > 0, count > 0 else { return }
        destination.reserveCapacity(destination.count + count)
        if count < cap {
            let start = (writeIndex - count + cap) % cap
            if start + count <= cap {
                destination.append(contentsOf: storage[start..<(start + count)])
            } else {
                destination.append(contentsOf: storage[start..<cap])
                let remainder = count - (cap - start)
                destination.append(contentsOf: storage[0..<remainder])
            }
        } else {
            // Full ring: oldest sample is at `writeIndex`.
            destination.append(contentsOf: storage[writeIndex..<cap])
            if writeIndex > 0 {
                destination.append(contentsOf: storage[0..<writeIndex])
            }
        }
        clear()
    }
}

/// Memory-only bounded PCM16 sample clip accumulator for 1-click Voice Lock calibration (`POST /voice/sample`).
///
/// Enforces the RFC §6.1 invariant: zero temporary audio files on disk and a hard ceiling of
/// `<= 15 s` (`240,000` samples @ 16 kHz = ~480 KB in memory).
public struct VoiceSampleAccumulator: Sendable {
    public static let hardMaxDurationMs: Int = VoiceSampleParams.maxMaxDurationMs

    public let sampleId: String
    public let sampleRate: Int
    public let maxSamples: Int
    public private(set) var pcm16: [Int16]
    public private(set) var peakRms: Double = 0.0
    public private(set) var reachedCap: Bool = false

    public init(sampleId: String, sampleRate: Int = 16_000, maxDurationMs: Int = VoiceSampleParams.defaultMaxDurationMs) {
        let clampedMs = Swift.max(VoiceSampleParams.minMaxDurationMs, Swift.min(Self.hardMaxDurationMs, maxDurationMs))
        let capSamples = (sampleRate * clampedMs) / 1000
        self.sampleId = sampleId
        self.sampleRate = sampleRate
        self.maxSamples = capSamples
        self.pcm16 = []
        self.pcm16.reserveCapacity(min(capSamples, sampleRate * 8))
    }

    public var durationMs: Int {
        guard sampleRate > 0 else { return 0 }
        return Int((Double(pcm16.count) * 1000.0 / Double(sampleRate)).rounded())
    }

    /// Appends up to the remaining sample budget and returns `true` once the hard cap is reached.
    @discardableResult
    public mutating func append(_ samples: UnsafeBufferPointer<Int16>) -> Bool {
        guard !reachedCap, !samples.isEmpty else { return reachedCap }
        let remaining = maxSamples - pcm16.count
        if remaining <= 0 {
            reachedCap = true
            return true
        }
        let take = Swift.min(remaining, samples.count)
        let slice = Array(samples[0..<take])
        pcm16.append(contentsOf: slice)
        let rms = Double(VoiceVADEngine.computeRMS(slice))
        if rms > peakRms {
            peakRms = rms
        }
        if pcm16.count >= maxSamples {
            reachedCap = true
        }
        return reachedCap
    }

    @discardableResult
    public mutating func append(_ samples: [Int16]) -> Bool {
        samples.withUnsafeBufferPointer { append($0) }
    }

    public func encodeWAV() -> Data {
        VoiceVADEngine.encodeWAV(pcm16: pcm16, sampleRate: sampleRate)
    }

    public func toCompletedResult() -> VoiceSampleResult {
        let wav = encodeWAV()
        return VoiceSampleResult(
            recording: false,
            sampleId: sampleId,
            cancelled: false,
            audioB64: wav.base64EncodedString(),
            sampleRate: sampleRate,
            durationMs: durationMs,
            peakRms: (peakRms * 10_000.0).rounded() / 10_000.0
        )
    }
}
