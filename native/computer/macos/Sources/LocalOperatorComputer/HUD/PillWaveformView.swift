import AppKit
import ComputerCore
import Foundation
import QuartzCore

/// High-performance, speech-reactive full-width waveform bar rendered inside the floating
/// Pill's input lane whenever the mic is actively listening without overlaid text or cues.
///
/// Key invariants:
/// - **0% idle CPU**: `CADisplayLink` is strictly invalidated & nilled whenever inactive, hidden,
///   detached from a visible window, or rendering a deterministic QA preview.
/// - **WCAG AA contrast**: uses `HUDPalette.tokens(for: effectiveAppearance)` (`liveInk` when
///   `verifiedSpeech`, `hintInk` while listening) at full `1.0` opacity with geometric tapering
///   only — zero alpha fade, zero gradients, zero shadows, zero hardcoded hex.
/// - **Reduce Motion**: drops to 8 fps stepped updates with zero idle breathing or traveling ripple.
/// - **Accessibility**: non-accessible visual meter (`setAccessibilityElement(false)`) so VoiceOver
///   never receives animation spam while `inputField` and `micButton` carry truthful labels.
@MainActor
public final class PillWaveformView: NSView {
    @MainActor
    private final class DisplayLinkProxy: NSObject {
        weak var owner: PillWaveformView?

        init(owner: PillWaveformView) {
            self.owner = owner
        }

        @objc func handleTick(_ link: CADisplayLink) {
            guard let owner else {
                link.invalidate()
                return
            }
            owner.handleDisplayLinkTick(link)
        }
    }

    public override var isFlipped: Bool { true }

    /// Pulls the latest live input RMS (`0.0...1.0`) from `VoiceCaptureManager`.
    public var levelProvider: (() -> Float)?

    public private(set) var isActive: Bool = false
    public private(set) var isVerifiedSpeech: Bool = false
    public private(set) var isProcessing: Bool = false

    public var isDisplayLinkActive: Bool {
        displayLink != nil
    }

    public var currentCapsuleCount: Int {
        PillWaveformGeometry(laneWidth: bounds.width).capsuleCount
    }

    public var currentFillColor: NSColor? {
        let tokens = HUDPalette.tokens(for: effectiveAppearance)
        return isVerifiedSpeech ? tokens.liveInk : tokens.hintInk
    }

    private var displayLink: CADisplayLink?
    private var levelEngine = PillWaveformLevel()
    private var displayedLevel: CGFloat = 0.0
    private var targetLevel: CGFloat = 0.0
    private var phaseSeconds: CGFloat = 0.0
    private var processingStartTime: CFTimeInterval?
    private var processingPhaseSeconds: Double = 0.0
    private var tickAccumulator: Double = 0.0
    private var lastTimestamp: CFTimeInterval?
    private var reducedMotion: Bool = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion

    // Deterministic preview overrides used by `--render-qa-snapshots` and headless tests.
    private var previewLevel: CGFloat?
    private var previewPhase: Double?
    private var previewReducedMotion: Bool?
    private var previewProcessing: Bool?

    public override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        commonInit()
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        commonInit()
    }

    private func commonInit() {
        wantsLayer = true
        setAccessibilityElement(false)
    }

    public func configure(active: Bool, verifiedSpeech: Bool, processing: Bool = false) {
        let wasProcessing = isProcessing
        let changed = (isActive != active) || (isVerifiedSpeech != verifiedSpeech) || (isProcessing != processing)
        isActive = active
        isVerifiedSpeech = verifiedSpeech
        isProcessing = processing
        if processing && !wasProcessing {
            // Start each processing sweep cleanly at the leading edge using monotonic wall time.
            processingStartTime = CACurrentMediaTime()
            processingPhaseSeconds = 0.0
        } else if !processing && wasProcessing {
            processingStartTime = nil
            processingPhaseSeconds = 0.0
        }
        if !active {
            stopDisplayLink(resetLevel: true)
        } else {
            syncDisplayLinkState()
        }
        if changed {
            needsDisplay = true
        }
    }

    /// Injects deterministic offscreen preview state for QA snapshots, immediately stopping any
    /// running `CADisplayLink` so snapshot captures remain strictly frame-accurate and zero-CPU.
    public func setPreview(
        level: CGFloat?,
        phase: CGFloat? = nil,
        reducedMotion: Bool? = nil,
        processing: Bool? = nil,
        phaseSeconds: Double? = nil
    ) {
        previewLevel = level
        previewPhase = phaseSeconds ?? phase.map { Double($0) }
        previewProcessing = processing
        let hasOverride = previewLevel != nil || previewPhase != nil || previewProcessing != nil
        previewReducedMotion = hasOverride ? (reducedMotion ?? false) : nil
        if hasOverride {
            stopDisplayLink(resetLevel: false)
        } else {
            syncDisplayLinkState()
        }
        needsDisplay = true
    }

    /// Re-reads macOS Reduce Motion preference and adjusts frame-rate cadence immediately.
    public func refreshAccessibilityMotion() {
        let next = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        guard reducedMotion != next else { return }
        reducedMotion = next
        if let link = displayLink {
            link.preferredFrameRateRange = frameRateRange(reducedMotion: next)
        }
        needsDisplay = true
    }

    /// Reconciles `CADisplayLink` liveness after window visibility or presentation transitions.
    public func syncDisplayLinkState() {
        if shouldRunDisplayLink {
            startDisplayLinkIfNeeded()
        } else {
            stopDisplayLink(resetLevel: !hasPreviewOverride)
        }
    }

    public override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        syncDisplayLinkState()
    }

    public override func viewDidHide() {
        super.viewDidHide()
        stopDisplayLink(resetLevel: true)
    }

    public override func viewDidUnhide() {
        super.viewDidUnhide()
        syncDisplayLinkState()
    }

    public override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    public override func draw(_ dirtyRect: NSRect) {
        guard let ctx = NSGraphicsContext.current?.cgContext else { return }
        let geometry = PillWaveformGeometry(laneWidth: bounds.width)
        guard geometry.capsuleCount > 0 else { return }

        let tokens = HUDPalette.tokens(for: effectiveAppearance)
        let effectiveLevel = previewLevel ?? displayedLevel
        let effectiveReducedMotion = previewReducedMotion ?? reducedMotion
        let effectiveProcessing = previewProcessing ?? isProcessing
        let centerY = bounds.height / 2.0

        if effectiveProcessing {
            let effectiveProcessingPhase = previewPhase ?? processingPhaseSeconds
            let isRTL = (userInterfaceLayoutDirection == .rightToLeft)
                || (superview?.userInterfaceLayoutDirection == .rightToLeft)
            let hintRGB = Self.sRGBComponents(of: tokens.hintInk)
            let liveRGB = Self.sRGBComponents(of: tokens.liveInk)

            ctx.saveGState()
            for idx in 0..<geometry.capsuleCount {
                let h = geometry.processingBarHeight(
                    at: idx,
                    level: Float(effectiveLevel),
                    phaseSeconds: effectiveProcessingPhase,
                    reducedMotion: effectiveReducedMotion,
                    isRTL: isRTL
                )
                let blend = geometry.processingAccentBlend(
                    at: idx,
                    level: Float(effectiveLevel),
                    phaseSeconds: effectiveProcessingPhase,
                    reducedMotion: effectiveReducedMotion,
                    isRTL: isRTL
                )
                let x = geometry.x(at: idx)
                let y = centerY - h / 2.0
                let rect = CGRect(
                    x: x,
                    y: y,
                    width: PillWaveformGeometry.capsuleWidth,
                    height: h
                )
                let radius = min(PillWaveformGeometry.cornerRadius, h / 2.0)
                let capsulePath = CGPath(roundedRect: rect, cornerWidth: radius, cornerHeight: radius, transform: nil)
                let color = Self.interpolateSRGB(from: hintRGB, to: liveRGB, t: blend)
                ctx.setFillColor(color.cgColor)
                ctx.addPath(capsulePath)
                ctx.fillPath()
            }
            ctx.restoreGState()
            return
        }

        let fillColor = isVerifiedSpeech ? tokens.liveInk : tokens.hintInk
        let effectivePhase = previewPhase.map { CGFloat($0) } ?? phaseSeconds

        let path = CGMutablePath()
        for idx in 0..<geometry.capsuleCount {
            let h = geometry.barHeight(
                at: idx,
                level: effectiveLevel,
                phaseSeconds: effectivePhase,
                reducedMotion: effectiveReducedMotion
            )
            let x = geometry.x(at: idx)
            let y = centerY - h / 2.0
            let rect = CGRect(
                x: x,
                y: y,
                width: PillWaveformGeometry.capsuleWidth,
                height: h
            )
            let radius = min(PillWaveformGeometry.cornerRadius, h / 2.0)
            path.addRoundedRect(in: rect, cornerWidth: radius, cornerHeight: radius)
        }

        ctx.saveGState()
        ctx.setFillColor(fillColor.cgColor)
        ctx.addPath(path)
        ctx.fillPath()
        ctx.restoreGState()
    }

    private static func sRGBComponents(of color: NSColor) -> (r: CGFloat, g: CGFloat, b: CGFloat) {
        if let converted = color.usingColorSpace(.sRGB) {
            return (converted.redComponent, converted.greenComponent, converted.blueComponent)
        }
        if let converted = color.usingColorSpace(.deviceRGB) {
            return (converted.redComponent, converted.greenComponent, converted.blueComponent)
        }
        return (0.5, 0.5, 0.5)
    }

    private static func interpolateSRGB(
        from a: (r: CGFloat, g: CGFloat, b: CGFloat),
        to b: (r: CGFloat, g: CGFloat, b: CGFloat),
        t: CGFloat
    ) -> NSColor {
        let clamped = min(1.0, max(0.0, t))
        return NSColor(
            srgbRed: a.r + (b.r - a.r) * clamped,
            green: a.g + (b.g - a.g) * clamped,
            blue: a.b + (b.b - a.b) * clamped,
            alpha: 1.0
        )
    }

    // MARK: - Display Link Management

    private var hasPreviewOverride: Bool {
        previewLevel != nil || previewPhase != nil || previewProcessing != nil
    }

    private var shouldRunDisplayLink: Bool {
        isActive
            && !isHiddenOrHasHiddenAncestor
            && window != nil
            && (window?.isVisible == true)
            && !hasPreviewOverride
    }

    private func frameRateRange(reducedMotion: Bool) -> CAFrameRateRange {
        if reducedMotion {
            return CAFrameRateRange(minimum: 5, maximum: 8, preferred: 8)
        }
        return CAFrameRateRange(minimum: 15, maximum: 60, preferred: 30)
    }

    private func startDisplayLinkIfNeeded() {
        guard displayLink == nil else { return }
        let proxy = DisplayLinkProxy(owner: self)
        let link = displayLink(target: proxy, selector: #selector(DisplayLinkProxy.handleTick(_:)))
        link.preferredFrameRateRange = frameRateRange(reducedMotion: reducedMotion)
        lastTimestamp = nil
        tickAccumulator = 0.0
        link.add(to: .main, forMode: .common)
        displayLink = link
    }

    private func stopDisplayLink(resetLevel: Bool) {
        if let link = displayLink {
            link.invalidate()
            displayLink = nil
        }
        lastTimestamp = nil
        tickAccumulator = 0.0
        if resetLevel {
            levelEngine.reset()
            displayedLevel = 0.0
            targetLevel = 0.0
            phaseSeconds = 0.0
            processingStartTime = nil
            processingPhaseSeconds = 0.0
        }
    }

    private func handleDisplayLinkTick(_ link: CADisplayLink) {
        guard shouldRunDisplayLink else {
            stopDisplayLink(resetLevel: true)
            return
        }

        let now = link.timestamp
        let dt: Double
        if let last = lastTimestamp, now > last {
            dt = now - last
        } else {
            dt = 1.0 / 30.0
        }
        lastTimestamp = now

        let effectiveReducedMotion = previewReducedMotion ?? reducedMotion
        if !effectiveReducedMotion {
            phaseSeconds += CGFloat(min(dt, 0.25))
            if phaseSeconds > 10_000 {
                phaseSeconds = phaseSeconds.truncatingRemainder(dividingBy: 42.0)
            }
            if isProcessing {
                let wallNow = CACurrentMediaTime()
                let start = processingStartTime ?? wallNow
                if processingStartTime == nil {
                    processingStartTime = start
                }
                processingPhaseSeconds = max(0.0, wallNow - start)
            }
        }

        let tickInterval = 1.0 / PillWaveformLevel.ticksPerSecond
        tickAccumulator += dt
        var stepped = false
        if tickAccumulator >= tickInterval {
            let totalTicks = Int(floor(tickAccumulator / tickInterval))
            tickAccumulator -= Double(totalTicks) * tickInterval
            let skipped = max(0, totalTicks - 1)
            let rawRMS = levelProvider?() ?? 0.0
            targetLevel = CGFloat(levelEngine.advance(rawRMS: rawRMS, skippedTicks: skipped))
            stepped = true
        }

        let prevDisplayed = displayedLevel
        if effectiveReducedMotion {
            if stepped {
                displayedLevel = targetLevel
            }
        } else if targetLevel >= displayedLevel {
            displayedLevel = targetLevel
        } else {
            let alpha = CGFloat(1.0 - exp(-min(dt, 0.25) / 0.05))
            displayedLevel = displayedLevel + (targetLevel - displayedLevel) * alpha
            if displayedLevel < 0.001 && targetLevel < 0.001 {
                displayedLevel = 0.0
            }
        }

        if !effectiveReducedMotion || abs(displayedLevel - prevDisplayed) > 0.0005 {
            needsDisplay = true
        }
    }
}
