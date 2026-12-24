import CoreGraphics
import Foundation

/// Speech-reactive amplitude normalizer for the floating Pill's listening waveform.
///
/// Calibrated for 16 kHz mono PCM16 captured through CoreAudio `AudioQueueNewInput`
/// (and standard non-VP `AVAudioEngine` fallback), where quiet room tone sits around
/// `0.001–0.002` RMS and quiet-to-normal speech sits around `0.008–0.08` RMS:
/// - Room tone below `noiseFloor` (`0.0035`) gates cleanly to `0.0` so idle noise never jitters.
/// - An adaptive decaying peak reference (`referenceFloor = 0.030`, `referenceDecay = 0.94`)
///   keeps quiet speech clearly visible while preventing loud speech from clipping above `1.0`.
/// - `skippedTicks` ages both the peak reference and the shown envelope as silence so a hidden
///   or suspended view never replays a stale peak when it wakes up.
public struct PillWaveformLevel: Sendable, Equatable {
    public static let ticksPerSecond: Double = 15.0
    public static let noiseFloor: Float = 0.0035
    public static let referenceFloor: Float = 0.030
    public static let referenceDecay: Float = 0.94
    public static let headroom: Float = 1.20
    public static let gamma: Float = 0.58
    public static let releaseFactor: Float = 0.45

    public private(set) var reference: Float = PillWaveformLevel.referenceFloor
    public private(set) var shown: Float = 0.0

    public init() {}

    /// Advances the level meter by one tick (plus `skippedTicks` silent ticks when frames were
    /// suspended or dropped) and returns the normalized display level in `0.0...1.0`.
    public mutating func advance(rawRMS: Float, skippedTicks: Int = 0) -> Float {
        let amplitude: Float = rawRMS.isFinite ? min(1.0, max(0.0, rawRMS)) : 0.0
        let clampedSkipped = max(0, skippedTicks)
        let gated = max(0.0, amplitude - Self.noiseFloor)
        let decayedRef = reference * powf(Self.referenceDecay, Float(clampedSkipped + 1))
        reference = min(1.0, max(gated, max(decayedRef, Self.referenceFloor)))
        let gain = gated / (reference * Self.headroom)
        let curved = min(1.0, powf(max(0.0, gain), Self.gamma))
        let previous = shown * powf(1.0 - Self.releaseFactor, Float(clampedSkipped))
        shown = curved >= previous ? curved : previous + (curved - previous) * Self.releaseFactor
        return shown
    }

    /// Resets the adaptive peak reference and displayed level back to quiet baseline.
    public mutating func reset() {
        reference = Self.referenceFloor
        shown = 0.0
    }
}

/// Pure geometric layout and capsule-height model for the full-width Pill waveform bar.
///
/// Always selects an odd capsule count symmetric around the lane midpoint (`27` capsules across
/// the nominal `232 pt` input lane, `23` capsules across the `192 pt` lane when Stop is shown)
/// with `8 pt` leading/trailing inset and `3...22 pt` vertical capsule heights inside the `32 pt`
/// lane. Opacity remains `1.0` across all capsules so foreground/background contrast never drops
/// below 4.5:1 on light or dark surfaces; spatial tapering is purely geometric.
public struct PillWaveformGeometry: Sendable, Equatable {
    public static let horizontalInset: CGFloat = 8.0
    public static let capsuleWidth: CGFloat = 3.0
    public static let cornerRadius: CGFloat = 1.5
    public static let minBarHeight: CGFloat = 3.0
    public static let maxBarHeight: CGFloat = 22.0

    public let laneWidth: CGFloat
    public let drawableWidth: CGFloat
    public let capsuleCount: Int
    public let pitch: CGFloat

    public init(laneWidth: CGFloat) {
        let safeWidth: CGFloat = laneWidth.isFinite ? max(0.0, laneWidth) : 0.0
        self.laneWidth = safeWidth
        let drawable = max(0.0, safeWidth - 2.0 * Self.horizontalInset)
        self.drawableWidth = drawable
        if drawable < Self.capsuleWidth {
            self.capsuleCount = 0
            self.pitch = 0.0
        } else {
            // Nominal 8 pt pitch (3 pt capsule + 5 pt gap), rounded to nearest integer then forced
            // odd for exact center-bar symmetry: 33 capsules at 272 pt lane, 27 capsules at 232 pt lane.
            let raw = max(1, Int(((drawable + 5.0) / 8.0).rounded()))
            let count = (raw % 2 == 0) ? max(1, raw - 1) : raw
            self.capsuleCount = count
            self.pitch = count > 1 ? (drawable - Self.capsuleWidth) / CGFloat(count - 1) : 0.0
        }
    }

    /// Returns the leading `x` coordinate of the capsule at `index` in `0..<capsuleCount`.
    public func x(at index: Int) -> CGFloat {
        if capsuleCount <= 1 {
            return (laneWidth - Self.capsuleWidth) / 2.0
        }
        return Self.horizontalInset + CGFloat(index) * pitch
    }

    /// Computes the capsule height in `minBarHeight...maxBarHeight` (`3...22 pt`) for `index`
    /// at normalized `level` (`0...1`) and animation `phaseSeconds`. Under `reducedMotion`,
    /// the traveling ripple and idle breathing wave are disabled (`ripple = 1`, `breath = 0`).
    public func barHeight(
        at index: Int,
        level: CGFloat,
        phaseSeconds t: CGFloat,
        reducedMotion: Bool
    ) -> CGFloat {
        guard capsuleCount > 0 else { return Self.minBarHeight }
        let center = CGFloat(capsuleCount - 1) / 2.0
        let d: CGFloat = center > 0 ? abs(CGFloat(index) - center) / center : 0.0
        // Symmetric bell-curve taper: center 1.0, outer edge ~0.454.
        let w: CGFloat = 0.42 + 0.58 * exp(-0.5 * pow(d / 0.42, 2.0))
        let safeT: CGFloat = t.isFinite ? t : 0.0
        let ripple: CGFloat = reducedMotion
            ? 1.0
            : (0.82 + 0.18 * sin(2.0 * .pi * 1.1 * safeT - d * 4.5))
        let breath: CGFloat = reducedMotion
            ? 0.0
            : (0.9 * w * (0.5 - 0.5 * cos(2.0 * .pi * safeT / 4.2)))
        let clampedLevel: CGFloat = level.isFinite ? min(1.0, max(0.0, level)) : 0.0
        let rawH = Self.minBarHeight + max(
            breath,
            (Self.maxBarHeight - Self.minBarHeight) * clampedLevel * w * ripple
        )
        return min(Self.maxBarHeight, max(Self.minBarHeight, rawH))
    }

    /// Computes capsule height while speech is being processed/verified, delegating to
    /// `PillWaveformEngine` with this lane's exact `capsuleCount`.
    public func processingBarHeight(
        at index: Int,
        level: Float,
        phaseSeconds: Double,
        reducedMotion: Bool,
        isRTL: Bool = false
    ) -> CGFloat {
        PillWaveformEngine.processingBarHeight(
            at: index,
            level: level,
            phaseSeconds: phaseSeconds,
            reducedMotion: reducedMotion,
            isRTL: isRTL,
            barCount: capsuleCount
        )
    }

    /// Computes the sRGB accent blend factor (`0...1`, `hintInk` -> `liveInk`) for a capsule
    /// while speech is being processed/verified, using this lane's exact `capsuleCount`.
    public func processingAccentBlend(
        at index: Int,
        level: Float,
        phaseSeconds: Double,
        reducedMotion: Bool,
        isRTL: Bool = false
    ) -> CGFloat {
        PillWaveformEngine.processingAccentBlend(
            at: index,
            level: level,
            phaseSeconds: phaseSeconds,
            reducedMotion: reducedMotion,
            isRTL: isRTL,
            barCount: capsuleCount
        )
    }
}

/// Pure, deterministic waveform synthesis for the Pill's non-blocking speech-processing motif.
///
/// Replaces literal `"Checking your voice…"` placeholder text with a calm traveling Gaussian crest
/// across the same full-width rounded-capsule array used for listening, eliminating layout jumps
/// while clearly distinguishing active verification from quiet idle dots. Speaking a follow-up
/// phrase while an earlier utterance is processing blends live speech amplitude and accent ink
/// immediately (`max(processing, live)`) so parallel speech feels responsive from the first syllable.
public enum PillWaveformEngine {
    public static let defaultBarCount: Int = 27
    public static let processingPeriodSeconds: Double = 1.15
    /// Slightly elevated above idle `minBarHeight` (3 pt) so processing reads as active at any instant.
    public static let processingBaselineHeight: CGFloat = 4.0
    /// Crest height stays well within the 32 pt lane (max 22 pt) so live follow-up speech still towers above it.
    public static let processingPeakHeight: CGFloat = 13.0
    public static let processingSigma: Double = 0.16
    public static let processingBaseAccent: CGFloat = 0.18

    private static func smoothstep(_ edge0: Double, _ edge1: Double, _ x: Double) -> Double {
        let t = min(1.0, max(0.0, (x - edge0) / (edge1 - edge0)))
        return t * t * (3.0 - 2.0 * t)
    }

    private static func normalizedCoordinates(
        at index: Int,
        barCount: Int,
        isRTL: Bool
    ) -> (u: Double, centerDist: Double) {
        let clampedIndex = min(barCount - 1, max(0, index))
        let rawU = barCount > 1 ? Double(clampedIndex) / Double(barCount - 1) : 0.5
        let u = isRTL ? (1.0 - rawU) : rawU
        let center = Double(barCount - 1) / 2.0
        let d = center > 0 ? abs(Double(clampedIndex) - center) / center : 0.0
        return (u, d)
    }

    private static func gaussianWave(u: Double, phaseSeconds: Double) -> Double {
        let period = processingPeriodSeconds
        let frac = ((phaseSeconds.truncatingRemainder(dividingBy: period)) + period)
            .truncatingRemainder(dividingBy: period) / period
        // Sweep center across -0.22...+1.22 with C1-continuous fade-in/out outside [0.12, 0.88]
        // so the crest enters and exits softly with zero pop on cycle wrap.
        let crestCenter = -0.22 + 1.44 * frac
        let envelope = smoothstep(0.0, 0.12, frac) * smoothstep(0.0, 0.12, 1.0 - frac)
        let dist = (u - crestCenter) / processingSigma
        return exp(-0.5 * dist * dist) * envelope
    }

    private static func reducedMotionArchWeight(centerDist d: Double) -> Double {
        // Symmetric static bell arch: 1.0 at center, ~0.157 at outer edges (height ~4.02 pt > 3 pt idle).
        exp(-0.5 * pow(d / 0.52, 2.0))
    }

    private static func liveSpeechHeight(
        centerDist d: Double,
        clampedLevel: Float,
        phaseSeconds: Double,
        reducedMotion: Bool
    ) -> CGFloat {
        let w = 0.42 + 0.58 * exp(-0.5 * pow(d / 0.42, 2.0))
        let ripple = reducedMotion
            ? 1.0
            : (0.82 + 0.18 * sin(2.0 * .pi * 1.1 * phaseSeconds - d * 4.5))
        return PillWaveformGeometry.minBarHeight
            + (PillWaveformGeometry.maxBarHeight - PillWaveformGeometry.minBarHeight)
            * CGFloat(clampedLevel) * CGFloat(w * ripple)
    }

    /// Computes the capsule height in `minBarHeight...maxBarHeight` while speech is processing.
    /// Blends live speech amplitude (`max(processingHeight, liveSpeechHeight)`) so follow-up speech
    /// animates immediately without waiting for the previous utterance to finish verifying.
    public static func processingBarHeight(
        at index: Int,
        level: Float,
        phaseSeconds: Double,
        reducedMotion: Bool,
        isRTL: Bool = false,
        barCount: Int = defaultBarCount
    ) -> CGFloat {
        guard barCount > 0 else { return PillWaveformGeometry.minBarHeight }
        let clampedLevel: Float = level.isFinite ? min(1.0, max(0.0, level)) : 0.0
        let safePhase: Double = phaseSeconds.isFinite ? phaseSeconds : 0.0
        let (u, d) = normalizedCoordinates(at: index, barCount: barCount, isRTL: isRTL)

        let processingHeight: CGFloat
        if reducedMotion {
            let arch = reducedMotionArchWeight(centerDist: d)
            processingHeight = PillWaveformGeometry.minBarHeight + 6.5 * CGFloat(arch)
        } else {
            let crest = gaussianWave(u: u, phaseSeconds: safePhase)
            processingHeight = processingBaselineHeight
                + (processingPeakHeight - processingBaselineHeight) * CGFloat(crest)
        }

        let liveHeight = liveSpeechHeight(
            centerDist: d,
            clampedLevel: clampedLevel,
            phaseSeconds: safePhase,
            reducedMotion: reducedMotion
        )
        return min(
            PillWaveformGeometry.maxBarHeight,
            max(PillWaveformGeometry.minBarHeight, max(processingHeight, liveHeight))
        )
    }

    /// Computes the per-capsule sRGB color blend factor in `0.0...1.0` (`hintInk` -> `liveInk`)
    /// at full 1.0 opacity so WCAG AA contrast holds across both dark and light appearances.
    public static func processingAccentBlend(
        at index: Int,
        level: Float,
        phaseSeconds: Double,
        reducedMotion: Bool,
        isRTL: Bool = false,
        barCount: Int = defaultBarCount
    ) -> CGFloat {
        guard barCount > 0 else { return 0.0 }
        let clampedLevel: Float = level.isFinite ? min(1.0, max(0.0, level)) : 0.0
        let safePhase: Double = phaseSeconds.isFinite ? phaseSeconds : 0.0
        let (u, d) = normalizedCoordinates(at: index, barCount: barCount, isRTL: isRTL)

        let speechAccent = min(1.0, CGFloat(clampedLevel) * 1.15)
        if reducedMotion {
            let arch = reducedMotionArchWeight(centerDist: d)
            return min(1.0, max(0.55 * CGFloat(arch), max(CGFloat(clampedLevel), speechAccent)))
        }
        let crest = gaussianWave(u: u, phaseSeconds: safePhase)
        let waveAccent = processingBaseAccent + (1.0 - processingBaseAccent) * CGFloat(crest)
        return min(1.0, max(waveAccent, speechAccent))
    }
}
