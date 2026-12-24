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
}
