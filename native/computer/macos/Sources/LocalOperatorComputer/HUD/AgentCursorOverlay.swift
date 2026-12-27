import AppKit
import CoreGraphics
import Foundation
import QuartzCore
import ComputerCore

/// Borderless, click-through, non-activating `NSPanel` hosting the visible agent cursor overlay.
///
/// Hard invariants:
/// - `ignoresMouseEvents = true`: NEVER intercepts human clicks, scrolls, or drags.
/// - `canBecomeKey = false`, `canBecomeMain = false`: NEVER steals focus or activates the daemon.
/// - `sharingType = .none`: NEVER contaminates Tier 1 / Tier 2 vision screenshots (`SCScreenshotManager` / `SCStream`).
/// - Only an explicit desktop presentation floats. App feedback stays at its target's level.
public final class AgentCursorPanel: NSPanel {
    // Only the MainActor paint path reads these. Weak entries cannot survive
    // destruction of a panel and accidentally hide a reused window number.
    private static let panels = NSHashTable<AgentCursorPanel>.weakObjects()
    static var visibleIDs: Set<String> {
        Set(panels.allObjects.compactMap { $0.isVisible ? String($0.windowNumber) : nil })
            .union(UserCursorMirrorPanel.visibleIDs)
    }

    /// Authoritative teardown: order out every overlay panel this process still has on
    /// screen. AppKit keeps a visible window alive after its owner is gone, so a panel
    /// whose overlay was released without a hide stays imprinted on the desktop for the
    /// life of the process and no overlay can reach it any more. Only a process-wide
    /// sweep removes those, which is what a hide must mean: zero on-screen panels.
    static func orderOutAll() {
        for panel in panels.allObjects where panel.isVisible { panel.orderOut(nil) }
    }

    public override var canBecomeKey: Bool { false }
    public override var canBecomeMain: Bool { false }

    // Click-through cursor overlay must never answer Accessibility hit-testing or shadow
    // underlying Notification Centre banners, Dock strips, or target application controls.
    public override func isAccessibilityElement() -> Bool { false }
    public override func accessibilityHitTest(_ point: NSPoint) -> Any? { nil }

    // The transparent margin deliberately extends off-screen. AppKit's default
    // menu-bar constraint would push the *tip* down from the actual control.
    public override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect {
        frameRect
    }

    public init(contentRect: NSRect) {
        super.init(
            contentRect: contentRect,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        ignoresMouseEvents = true
        Self.panels.add(self)
        level = .normal
        isMovable = false
        animationBehavior = .none // Never add an implicit window fade to an immediate yield.
        hidesOnDeactivate = false
        isReleasedWhenClosed = false
        sharingType = .none
        collectionBehavior = [.fullScreenAuxiliary, .ignoresCycle, .stationary]
    }
}

/// Retina vector glyphs with a light keyline and dark ink. Neither the system
/// pointer nor a sample of the user's screen is needed to pick the contrast.
public final class AgentCursorView: NSView {
    nonisolated public static let canvasSize = NSSize(width: 312, height: 120)
    nonisolated public static let hotspot = CGPoint(x: 48, y: 48)
    private(set) var canvasHotspot = AgentCursorView.hotspot
    private var badge: CGRect?
    private var clip: (exposure: CursorExposure, point: CGPoint)?
    private var statusOnly = false
    private var mirrorX = false
    private var mirrorY = false
    private var secondaryClick = false
    private var rippleCount = 1
    private nonisolated static var font: NSFont { NSFont.systemFont(ofSize: 12, weight: .medium) }

    private nonisolated static func labelInset(_ mode: CursorMode) -> CGFloat {
        // The two 9pt margins and the glyph slot in drawMicroPill.
        18 + (mode == .typing ? 16 : (mode == .thinking || mode == .scroll ? 14 : 10))
    }

    private nonisolated static func textWidth(_ text: String) -> CGFloat {
        ceil((text as NSString).size(withAttributes: [.font: font]).width)
    }

    /// Match the actual status-only badge's cap and font, including the progress glyph.
    /// This is also used for drag samples off main; never create or consult a live view.
    nonisolated static func appScopedIntent(name: String, intent: String) -> String {
        let maxWidth = CursorBadgeLayout.rect(at: nil, in: CGRect(origin: .zero, size: canvasSize), width: canvasSize.width).width
        return CursorFeedback.appScopedIntent(name: name, intent: intent, compose: {
            L10n.f("cursor.app_intent", $0, $1)
        }, fits: { textWidth($0) + labelInset(.thinking) <= maxWidth })
    }
    private var labelWidth: CGFloat = 0

    public override var isFlipped: Bool { true }

    public private(set) var mode: CursorMode = .hidden
    public private(set) var labelText: String?
    /// Normalized animation phase (`0...1`): ripple expansion for click/double_click,
    /// caret breathing phase for typing, rotation phase for thinking.
    public var animationProgress: CGFloat = 0.0 {
        didSet { needsDisplay = true }
    }

    /// Unscaled glyph-space rect of the vertical scroll chevron capsule beside the pointer arrow
    /// (rendered inside the `±0.8x` arrow transform so its bottom stays at ~15.70 pt, leaving
    /// a ~6.30 pt vertical gap clear of the micro-pill at `y = 22..44 pt` in both normal and
    /// `mirrorY == true` orientations).
    nonisolated package static let scrollChevronBadgeRect = CGRect(x: 18.0, y: -2.0, width: 16.0, height: 21.0)
    nonisolated package static let scrollChevronBadgeStrokeWidth: CGFloat = 1.25
    /// Concentric click-ripple phase thresholds (ring 2 & ring 3). Chosen below Reduce Motion's
    /// static progress (`0.36`) so all three rings render clearly on `triple_click` even with
    /// Reduce Motion enabled.
    nonisolated package static let rippleSecondRingThreshold: CGFloat = 0.14
    nonisolated package static let rippleThirdRingThreshold: CGFloat = 0.26

    private static let charcoalFill = NSColor(srgbRed: 0x14 / 255.0, green: 0x15 / 255.0, blue: 0x18 / 255.0, alpha: 1.0)
    private static let charcoalTopSheen = NSColor(srgbRed: 0x22 / 255.0, green: 0x26 / 255.0, blue: 0x30 / 255.0, alpha: 1.0)
    private static let slateContrastRing = NSColor(srgbRed: 15.0 / 255.0, green: 23.0 / 255.0, blue: 42.0 / 255.0, alpha: 1.0)
    // The badge and glyphs always have charcoal grounds, even on a light desktop.
    private static var accent: NSColor { ComputerAccent.dark.ink }
    private static var aura: NSColor { ComputerAccent.dark.raw }
    // Distinct warm amber tint for right-click / secondary-click feedback so users
    // immediately distinguish context-menu clicks from primary clicks.
    private static let secondaryAccent = NSColor(srgbRed: 251.0 / 255.0, green: 191.0 / 255.0, blue: 36.0 / 255.0, alpha: 1.0)
    private static let secondaryAura = NSColor(srgbRed: 245.0 / 255.0, green: 158.0 / 255.0, blue: 11.0 / 255.0, alpha: 1.0)
    private static let whiteBorder = NSColor(srgbRed: 1.0, green: 1.0, blue: 1.0, alpha: 1.0)

    public override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = false
        observeComputerAccent()
        setAccessibilityElement(false)
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        wantsLayer = false
        observeComputerAccent()
        setAccessibilityElement(false)
    }

    public func configure(
        mode: CursorMode,
        label: String?,
        animationProgress: CGFloat? = nil,
        secondaryClick: Bool = false,
        rippleCount: Int = 1
    ) {
        configure(
            mode: mode,
            label: label,
            animationProgress: animationProgress,
            at: Self.hotspot,
            in: bounds,
            exposure: nil,
            secondaryClick: secondaryClick,
            rippleCount: rippleCount
        )
    }

    func configure(
        mode: CursorMode,
        label: String?,
        animationProgress: CGFloat?,
        at point: CGPoint?,
        in screen: CGRect,
        exposure: CursorExposure? = nil,
        secondaryClick: Bool = false,
        rippleCount: Int = 1
    ) {
        self.mode = mode
        self.secondaryClick = secondaryClick
        self.rippleCount = max(1, rippleCount)
        let trimmed = label?.trimmingCharacters(in: .whitespacesAndNewlines)
        let text = trimmed?.isEmpty == false ? trimmed : (mode == .typing ? L10n.t("cursor.type") : nil)
        if labelText != text {
            labelText = text
            labelWidth = Self.textWidth(text ?? "")
        }
        statusOnly = point == nil
        let width = labelWidth + Self.labelInset(mode)
        if let exposure, let point {
            clip = (exposure, point)
            badge = exposure.badge(at: point, width: width)
            (mirrorX, mirrorY) = exposure.arrow(at: point)
        } else {
            clip = nil
            badge = CursorBadgeLayout.rect(at: point, in: screen, width: width)
            mirrorX = point.map { screen.maxX - $0.x < 16 } ?? false
            mirrorY = point.map { screen.maxY - $0.y < 21 } ?? false
        }
        // Move the transparent canvas, not the desktop hotspot, when a long label
        // needs the space to its left. Keep a margin for the shadow in either direction.
        canvasHotspot = CGPoint(x: max(Self.hotspot.x, ceil(8 - (badge?.minX ?? 0))), y: Self.hotspot.y)
        if let animationProgress { self.animationProgress = animationProgress }
        needsDisplay = true
    }

    // AppKit may snap the panel to device pixels. Compensate in the drawing
    // transform so both the tip and the mask stay on the original target.
    func compensateForRounding(requested: CGPoint, actual: CGPoint) {
        canvasHotspot.x += requested.x - actual.x
        canvasHotspot.y += actual.y - requested.y
    }

    public override func draw(_ dirtyRect: NSRect) {
        guard mode != .hidden, let ctx = NSGraphicsContext.current?.cgContext else { return }
        ctx.saveGState()
        ctx.setAllowsAntialiasing(true)
        ctx.setShouldAntialias(true)
        ctx.translateBy(x: canvasHotspot.x, y: canvasHotspot.y)
        if let clip { clip.exposure.clip(ctx, relativeTo: clip.point) }
        if !statusOnly {
            ctx.saveGState()
            // Keep the tip pinned near corners and point the body back into the display.
            let arrow = mode != .typing && mode != .dragOpen && mode != .dragClosed
            ctx.scaleBy(x: arrow && mirrorX ? -0.8 : 0.8, y: arrow && mirrorY ? -0.8 : 0.8)
            drawGlyph(in: ctx)
            ctx.restoreGState()
        }
        if let labelText { drawMicroPill(in: ctx, text: labelText) }
        ctx.restoreGState()
    }

    private func drawGlyph(in ctx: CGContext) {
        switch mode {
        case .hidden: break
        case .pointer, .hover, .scroll, .thinking:
            if mode == .hover { drawHoverHalo(in: ctx) }
            drawAngledArrow(in: ctx, scale: 1)
            if mode == .scroll {
                // Always render the compact directional scroll chevron badge beside the cursor
                // even when a text micro-pill label is also shown (clear of the pill in both
                // normal and `mirrorY` orientations).
                drawScrollChevronBadge(in: ctx, origin: Self.scrollChevronBadgeRect.origin)
            } else if labelText == nil && mode == .thinking {
                drawThinkingRing(in: ctx, center: CGPoint(x: 24, y: 23), phase: animationProgress)
            }
        case .click, .doubleClick:
            let p = max(0, min(1, animationProgress))
            let rings = max(rippleCount, mode == .doubleClick ? 2 : 1)
            drawClickRipple(in: ctx, progress: p, ringCount: rings, secondary: secondaryClick)
            drawAngledArrow(in: ctx, scale: rings >= 2 ? doubleClickPressScale(progress: p) : clickPressScale(progress: p))
            if secondaryClick {
                drawSecondaryClickBadge(in: ctx, center: CGPoint(x: 17, y: 4))
            }
        case .typing:
            drawIBeamCursor(in: ctx, caretPulse: 0.5 + 0.5 * sin(animationProgress * .pi * 2))
        case .dragOpen:
            drawOpenHandCursor(in: ctx)
        case .dragClosed:
            drawGrabGlow(in: ctx)
            drawClosedHandCursor(in: ctx)
        }
    }

    // MARK: - Scale Curves

    private func clickPressScale(progress p: CGFloat) -> CGFloat {
        // Brief 0.88x press dip in first 25% of animation, springing back cleanly to 1.0x.
        if p < 0.22 {
            let t = p / 0.22
            return 1.0 - 0.12 * sin(t * .pi * 0.5)
        } else if p < 0.58 {
            let t = (p - 0.22) / 0.36
            let eased = 1.0 - pow(1.0 - t, 3.0)
            return 0.88 + 0.12 * eased
        }
        return 1.0
    }

    private func doubleClickPressScale(progress p: CGFloat) -> CGFloat {
        if p < 0.28 {
            return clickPressScale(progress: p / 0.5)
        } else if p < 0.72 {
            return clickPressScale(progress: (p - 0.28) / 0.5)
        }
        return 1.0
    }

    // MARK: - Vector cursor primitives

    /// The outer keyline remains 1.2 pt at rest; a flat interior keeps the tip sharp.
    private func drawAngledArrow(in ctx: CGContext, scale: CGFloat) {
        ctx.saveGState()
        if abs(scale - 1.0) > 0.001 {
            ctx.scaleBy(x: scale, y: scale)
        }

        let arrow = CGMutablePath()
        arrow.move(to: CGPoint(x: 0.0, y: 0.0))
        arrow.addLine(to: CGPoint(x: 0.5, y: 19.8))
        arrow.addLine(to: CGPoint(x: 5.3, y: 15.3))
        arrow.addLine(to: CGPoint(x: 8.6, y: 22.0))
        arrow.addLine(to: CGPoint(x: 11.4, y: 20.6))
        arrow.addLine(to: CGPoint(x: 8.1, y: 13.9))
        arrow.addLine(to: CGPoint(x: 14.9, y: 13.9))
        arrow.closeSubpath()

        ctx.saveGState()
        ctx.setShadow(offset: CGSize(width: 0, height: -1), blur: 2.5, color: NSColor.black.withAlphaComponent(0.4).cgColor)
        ctx.addPath(arrow)
        ctx.setStrokeColor(Self.whiteBorder.cgColor)
        ctx.setLineWidth(3)
        ctx.setLineJoin(.round)
        ctx.strokePath()
        ctx.restoreGState()

        ctx.addPath(arrow)
        ctx.setFillColor(Self.charcoalFill.cgColor)
        ctx.fillPath()
        ctx.restoreGState()
    }

    private func drawHoverHalo(in ctx: CGContext) {
        ctx.saveGState()
        let radius: CGFloat = 17.0
        let colors = [
            Self.aura.withAlphaComponent(0.38).cgColor,
            Self.accent.withAlphaComponent(0.16).cgColor,
            Self.aura.withAlphaComponent(0.0).cgColor,
        ] as CFArray
        if let grad = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: colors, locations: [0.0, 0.55, 1.0]) {
            ctx.drawRadialGradient(
                grad,
                startCenter: .zero,
                startRadius: 0,
                endCenter: .zero,
                endRadius: radius,
                options: []
            )
        }
        ctx.restoreGState()
    }

    /// Expanding translucent accent ripple (12–42 vector units; 2 concentric rings on
    /// `double_click`, 3 on `triple_click`, warm amber tint on right-click) centered strictly
    /// on the click hotspot `(0, 0)`.
    ///
    /// Uses a crisp dark slate under-stroke (`rgba(15, 23, 42, 0.62 * fade)`) flanking the accent ring
    /// with a smooth quadratic ease-out fade (`1 - phase^2`) so light-backdrop contrast clears
    /// WCAG >= 3.0:1 throughout the readable animation phase while fading cleanly to 0 at completion.
    private func drawClickRipple(in ctx: CGContext, progress p: CGFloat, ringCount: Int, secondary: Bool) {
        let ringAura = secondary ? Self.secondaryAura : Self.aura
        let ringAccent = secondary ? Self.secondaryAccent : Self.accent

        func drawSingleRing(phase: CGFloat, minDiameter: CGFloat, maxDiameter: CGFloat, strokeWidth: CGFloat) {
            guard phase >= 0.0 && phase <= 1.0 else { return }
            let eased = 1.0 - pow(1.0 - phase, 2.4)
            let diameter = minDiameter + (maxDiameter - minDiameter) * eased
            let radius = diameter * 0.5
            let fade = max(0.0, 1.0 - phase * phase)

            ctx.saveGState()
            let rect = CGRect(x: -radius, y: -radius, width: diameter, height: diameter)
            // Soft translucent interior wash
            ctx.setFillColor(ringAura.withAlphaComponent(0.16 * fade).cgColor)
            ctx.fillEllipse(in: rect)

            // Crisp dark slate contrasting under-stroke (>= 3.0:1 vs pure white at readable phases)
            ctx.setStrokeColor(Self.slateContrastRing.withAlphaComponent(0.62 * fade).cgColor)
            ctx.setLineWidth(strokeWidth + 2.4)
            ctx.strokeEllipse(in: rect)

            // Vibrant accent ring (brand accent for primary, warm amber for right-click)
            ctx.setStrokeColor(ringAccent.withAlphaComponent(0.94 * fade).cgColor)
            ctx.setLineWidth(strokeWidth)
            ctx.strokeEllipse(in: rect)
            ctx.restoreGState()
        }

        drawSingleRing(phase: p, minDiameter: 12.0, maxDiameter: 42.0, strokeWidth: 2.2)

        if ringCount >= 2 && p >= Self.rippleSecondRingThreshold {
            let secondPhase = max(0.0, min(1.0, (p - Self.rippleSecondRingThreshold) / (1.0 - Self.rippleSecondRingThreshold)))
            drawSingleRing(phase: secondPhase, minDiameter: 10.0, maxDiameter: 30.0, strokeWidth: 1.8)
        }
        if ringCount >= 3 && p >= Self.rippleThirdRingThreshold {
            let thirdPhase = max(0.0, min(1.0, (p - Self.rippleThirdRingThreshold) / (1.0 - Self.rippleThirdRingThreshold)))
            drawSingleRing(phase: thirdPhase, minDiameter: 8.0, maxDiameter: 22.0, strokeWidth: 1.5)
        }
    }

    private func drawSecondaryClickBadge(in ctx: CGContext, center: CGPoint) {
        ctx.saveGState()
        let rect = CGRect(x: center.x - 4.5, y: center.y - 4.5, width: 9.0, height: 9.0)
        ctx.setFillColor(Self.charcoalFill.cgColor)
        ctx.fillEllipse(in: rect)
        ctx.setStrokeColor(Self.whiteBorder.cgColor)
        ctx.setLineWidth(1.2)
        ctx.strokeEllipse(in: rect)
        ctx.setFillColor(Self.secondaryAccent.cgColor)
        ctx.fillEllipse(in: rect.insetBy(dx: 2.2, dy: 2.2))
        ctx.restoreGState()
    }

    /// Crisp vector I-beam cursor centered at `(0, 0)` with pure white outer halo + dark ink
    /// so it stays razor-sharp on BOTH dark code editors and white documents, plus pulsing accent caret glow.
    private func drawIBeamCursor(in ctx: CGContext, caretPulse: CGFloat) {
        ctx.saveGState()

        // Subtle pulsing accent caret aura along the vertical stem.
        let glowAlpha = 0.20 + 0.42 * caretPulse
        let glowRect = CGRect(x: -3.5, y: -11.5, width: 7.0, height: 23.0)
        let glowPath = CGPath(roundedRect: glowRect, cornerWidth: 3.5, cornerHeight: 3.5, transform: nil)
        ctx.addPath(glowPath)
        ctx.setFillColor(Self.aura.withAlphaComponent(glowAlpha).cgColor)
        ctx.fillPath()

        // Classic sculpted I-beam path (top serif + vertical bar + bottom serif).
        let ibeam = CGMutablePath()
        // Vertical stem
        ibeam.move(to: CGPoint(x: 0, y: -10.5))
        ibeam.addLine(to: CGPoint(x: 0, y: 10.5))
        // Top curved serif
        ibeam.move(to: CGPoint(x: -4.8, y: -11.2))
        ibeam.addQuadCurve(to: CGPoint(x: 0, y: -9.8), control: CGPoint(x: -1.8, y: -11.2))
        ibeam.addQuadCurve(to: CGPoint(x: 4.8, y: -11.2), control: CGPoint(x: 1.8, y: -11.2))
        // Bottom curved serif
        ibeam.move(to: CGPoint(x: -4.8, y: 11.2))
        ibeam.addQuadCurve(to: CGPoint(x: 0, y: 9.8), control: CGPoint(x: -1.8, y: 11.2))
        ibeam.addQuadCurve(to: CGPoint(x: 4.8, y: 11.2), control: CGPoint(x: 1.8, y: 11.2))

        // 1. White outer halo + drop shadow
        ctx.saveGState()
        ctx.setShadow(
            offset: CGSize(width: 0, height: -1.5),
            blur: 3.5,
            color: NSColor.black.withAlphaComponent(0.32).cgColor
        )
        ctx.addPath(ibeam)
        ctx.setStrokeColor(Self.whiteBorder.cgColor)
        ctx.setLineWidth(5.0)
        ctx.setLineCap(.round)
        ctx.setLineJoin(.round)
        ctx.strokePath()
        ctx.restoreGState()

        // 2. Dark charcoal I-beam core
        ctx.addPath(ibeam)
        ctx.setStrokeColor(Self.charcoalFill.cgColor)
        ctx.setLineWidth(2.0)
        ctx.setLineCap(.round)
        ctx.setLineJoin(.round)
        ctx.strokePath()

        // 3. Crisp accent center dot pulsing on the caret axis
        let dotAlpha = 0.45 + 0.50 * caretPulse
        ctx.setFillColor(Self.accent.withAlphaComponent(dotAlpha).cgColor)
        ctx.fillEllipse(in: CGRect(x: -1.2, y: -5.0, width: 2.4, height: 10.0))

        ctx.restoreGState()
    }

    /// Crisp vector open-hand cursor (`drag_open`) with 5 articulated fingers, dark fill + white outline.
    private func drawOpenHandCursor(in ctx: CGContext) {
        ctx.saveGState()
        // Center palm around hotspot `(0, 0)`
        ctx.translateBy(x: -10.5, y: -11.0)

        let hand = CGMutablePath()
        // Start at left wrist base, trace thumb -> index -> middle -> ring -> pinky -> right wrist.
        hand.move(to: CGPoint(x: 6.5, y: 21.5))
        hand.addLine(to: CGPoint(x: 4.5, y: 16.5))
        // Thumb (angled out left)
        hand.addLine(to: CGPoint(x: 1.0, y: 12.2))
        hand.addQuadCurve(to: CGPoint(x: 3.2, y: 9.8), control: CGPoint(x: 0.4, y: 10.2))
        hand.addLine(to: CGPoint(x: 6.0, y: 12.0))
        // Index finger
        hand.addLine(to: CGPoint(x: 5.8, y: 3.2))
        hand.addQuadCurve(to: CGPoint(x: 8.8, y: 3.2), control: CGPoint(x: 7.3, y: 1.0))
        hand.addLine(to: CGPoint(x: 9.0, y: 9.6))
        // Middle finger (tallest)
        hand.addLine(to: CGPoint(x: 9.6, y: 1.8))
        hand.addQuadCurve(to: CGPoint(x: 12.6, y: 1.8), control: CGPoint(x: 11.1, y: -0.2))
        hand.addLine(to: CGPoint(x: 12.6, y: 9.6))
        // Ring finger
        hand.addLine(to: CGPoint(x: 13.4, y: 3.2))
        hand.addQuadCurve(to: CGPoint(x: 16.2, y: 3.5), control: CGPoint(x: 14.9, y: 1.3))
        hand.addLine(to: CGPoint(x: 15.8, y: 10.4))
        // Pinky finger
        hand.addLine(to: CGPoint(x: 16.8, y: 6.2))
        hand.addQuadCurve(to: CGPoint(x: 19.3, y: 6.8), control: CGPoint(x: 18.2, y: 4.7))
        hand.addLine(to: CGPoint(x: 18.4, y: 15.2))
        hand.addQuadCurve(to: CGPoint(x: 15.4, y: 21.5), control: CGPoint(x: 18.0, y: 19.4))
        hand.closeSubpath()

        strokeAndFillHand(hand, in: ctx)

        // Subtle finger crease highlights
        ctx.setStrokeColor(Self.whiteBorder.withAlphaComponent(0.28).cgColor)
        ctx.setLineWidth(0.85)
        ctx.setLineCap(.round)
        for x in [9.0, 12.6, 15.8] as [CGFloat] {
            ctx.move(to: CGPoint(x: x, y: 10.2))
            ctx.addLine(to: CGPoint(x: x, y: 12.8))
        }
        ctx.strokePath()
        ctx.restoreGState()
    }

    private func drawGrabGlow(in ctx: CGContext) {
        ctx.saveGState()
        let colors = [
            Self.aura.withAlphaComponent(0.32).cgColor,
            Self.aura.withAlphaComponent(0.0).cgColor,
        ] as CFArray
        if let grad = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: colors, locations: [0.0, 1.0]) {
            ctx.drawRadialGradient(
                grad,
                startCenter: .zero,
                startRadius: 2,
                endCenter: .zero,
                endRadius: 17,
                options: []
            )
        }
        ctx.restoreGState()
    }

    /// Crisp vector closed grabbing hand (`drag_closed`) — curled knuckles + tucked thumb.
    private func drawClosedHandCursor(in ctx: CGContext) {
        ctx.saveGState()
        ctx.translateBy(x: -9.5, y: -9.5)

        let fist = CGMutablePath()
        fist.move(to: CGPoint(x: 5.5, y: 18.5))
        fist.addQuadCurve(to: CGPoint(x: 2.2, y: 12.5), control: CGPoint(x: 2.4, y: 16.5))
        // Tucked thumb bump
        fist.addQuadCurve(to: CGPoint(x: 3.4, y: 7.4), control: CGPoint(x: 1.4, y: 9.2))
        fist.addQuadCurve(to: CGPoint(x: 6.0, y: 7.8), control: CGPoint(x: 5.0, y: 6.2))
        // Curled knuckles (4 rounded domes)
        fist.addQuadCurve(to: CGPoint(x: 9.2, y: 5.6), control: CGPoint(x: 6.6, y: 4.4))
        fist.addQuadCurve(to: CGPoint(x: 12.6, y: 5.8), control: CGPoint(x: 10.9, y: 3.8))
        fist.addQuadCurve(to: CGPoint(x: 15.8, y: 6.6), control: CGPoint(x: 14.3, y: 4.6))
        fist.addQuadCurve(to: CGPoint(x: 18.2, y: 9.8), control: CGPoint(x: 18.0, y: 6.6))
        // Right palm down to wrist
        fist.addQuadCurve(to: CGPoint(x: 15.2, y: 18.5), control: CGPoint(x: 18.4, y: 15.4))
        fist.closeSubpath()

        strokeAndFillHand(fist, in: ctx)

        // Knuckle separation ticks for unmistakable grabbing-hand read at small sizes.
        ctx.setStrokeColor(Self.whiteBorder.withAlphaComponent(0.38).cgColor)
        ctx.setLineWidth(1.0)
        ctx.setLineCap(.round)
        for (x, topY) in [(6.4, 8.0), (9.5, 6.2), (12.8, 6.4), (15.6, 7.6)] as [(CGFloat, CGFloat)] {
            ctx.move(to: CGPoint(x: x, y: topY))
            ctx.addLine(to: CGPoint(x: x, y: topY + 3.4))
        }
        ctx.strokePath()
        ctx.restoreGState()
    }

    private func strokeAndFillHand(_ path: CGPath, in ctx: CGContext) {
        ctx.saveGState()
        ctx.setShadow(
            offset: CGSize(width: 0.0, height: -2.0),
            blur: 4.0,
            color: NSColor.black.withAlphaComponent(0.36).cgColor
        )
        ctx.addPath(path)
        ctx.setStrokeColor(Self.whiteBorder.cgColor)
        ctx.setLineWidth(3.5)
        ctx.setLineJoin(.round)
        ctx.setLineCap(.round)
        ctx.strokePath()
        ctx.restoreGState()

        ctx.addPath(path)
        ctx.setFillColor(Self.charcoalFill.cgColor)
        ctx.fillPath()
    }

    /// Compact dark capsule badge beside the arrow displaying crisp vertical `↑↓` scroll chevrons.
    /// Sized to `16 × 21` at `(18, -2)` so under the `±0.8x` arrow transform its outer stroke ends
    /// at `15.70 pt`, keeping a clean `6.30 pt` vertical gap from the micro-pill (`22..44 pt`).
    private func drawScrollChevronBadge(in ctx: CGContext, origin: CGPoint) {
        ctx.saveGState()
        let rect = CGRect(
            x: origin.x,
            y: origin.y,
            width: Self.scrollChevronBadgeRect.width,
            height: Self.scrollChevronBadgeRect.height
        )
        let pill = CGPath(roundedRect: rect, cornerWidth: 8.0, cornerHeight: 8.0, transform: nil)

        ctx.saveGState()
        ctx.setShadow(offset: CGSize(width: 0, height: -1.5), blur: 3.5, color: NSColor.black.withAlphaComponent(0.34).cgColor)
        ctx.addPath(pill)
        ctx.setFillColor(Self.charcoalFill.withAlphaComponent(0.90).cgColor)
        ctx.fillPath()
        ctx.restoreGState()

        ctx.addPath(pill)
        ctx.setStrokeColor(Self.whiteBorder.withAlphaComponent(0.85).cgColor)
        ctx.setLineWidth(Self.scrollChevronBadgeStrokeWidth)
        ctx.strokePath()

        let midX = rect.midX
        // Up chevron (`↑`)
        ctx.setStrokeColor(Self.accent.cgColor)
        ctx.setLineWidth(1.55)
        ctx.setLineCap(.round)
        ctx.setLineJoin(.round)

        ctx.move(to: CGPoint(x: midX - 3.0, y: rect.minY + 7.6))
        ctx.addLine(to: CGPoint(x: midX, y: rect.minY + 4.6))
        ctx.addLine(to: CGPoint(x: midX + 3.0, y: rect.minY + 7.6))
        ctx.strokePath()

        // Center divider dot
        ctx.setFillColor(Self.whiteBorder.withAlphaComponent(0.45).cgColor)
        ctx.fillEllipse(in: CGRect(x: midX - 0.9, y: rect.midY - 0.9, width: 1.8, height: 1.8))

        // Down chevron (`↓`)
        ctx.setStrokeColor(Self.accent.cgColor)
        ctx.move(to: CGPoint(x: midX - 3.0, y: rect.maxY - 7.6))
        ctx.addLine(to: CGPoint(x: midX, y: rect.maxY - 4.6))
        ctx.addLine(to: CGPoint(x: midX + 3.0, y: rect.maxY - 7.6))
        ctx.strokePath()

        ctx.restoreGState()
    }

    /// Gentle breathing / rotating Local Operator accent ring positioned beside the cursor tail.
    private func drawThinkingRing(in ctx: CGContext, center: CGPoint, phase: CGFloat) {
        ctx.saveGState()
        let radius: CGFloat = 7.5
        let breath = 0.72 + 0.28 * sin(phase * .pi * 2.0)

        // Subtle dark circular backing disk so the spinning accent ring reads cleanly over light AND dark screens.
        let diskRect = CGRect(x: center.x - 10.5, y: center.y - 10.5, width: 21.0, height: 21.0)
        ctx.saveGState()
        ctx.setShadow(offset: CGSize(width: 0, height: -1.5), blur: 3.5, color: NSColor.black.withAlphaComponent(0.32).cgColor)
        ctx.setFillColor(Self.charcoalFill.withAlphaComponent(0.86).cgColor)
        ctx.fillEllipse(in: diskRect)
        ctx.restoreGState()

        ctx.setStrokeColor(Self.whiteBorder.withAlphaComponent(0.75).cgColor)
        ctx.setLineWidth(1.1)
        ctx.strokeEllipse(in: diskRect)

        // Faint full track
        ctx.setStrokeColor(Self.accent.withAlphaComponent(0.22).cgColor)
        ctx.setLineWidth(2.1)
        ctx.strokeEllipse(in: CGRect(x: center.x - radius, y: center.y - radius, width: radius * 2, height: radius * 2))

        // Rotating 230° luminous accent arc
        let startAngle = phase * .pi * 2.0 - .pi * 0.5
        let endAngle = startAngle + (.pi * 1.28)
        ctx.addArc(center: center, radius: radius, startAngle: startAngle, endAngle: endAngle, clockwise: false)
        ctx.setStrokeColor(Self.accent.withAlphaComponent(breath).cgColor)
        ctx.setLineWidth(2.2)
        ctx.setLineCap(.round)
        ctx.strokePath()

        ctx.restoreGState()
    }

    /// Keep one quiet line, truncated by measured glyph width rather than a character
    /// count (a short CJK intent can be wider than a long Latin one). The keyboard,
    /// progress and scroll indicators share its leading slot, clear of the hotspot.
    private func drawMicroPill(in ctx: CGContext, text: String) {
        guard let rect = badge else { return }
        let path = CGPath(roundedRect: rect, cornerWidth: 11, cornerHeight: 11, transform: nil)
        ctx.saveGState()
        ctx.setShadow(offset: CGSize(width: 0, height: -1), blur: 4, color: NSColor.black.withAlphaComponent(0.35).cgColor)
        ctx.addPath(path)
        ctx.setFillColor(Self.charcoalTopSheen.withAlphaComponent(0.97).cgColor)
        ctx.fillPath()
        ctx.restoreGState()

        ctx.saveGState()
        var x = rect.minX + 9
        let y = rect.midY
        switch mode {
        case .typing:
            drawMiniKeyboardGlyph(in: ctx, origin: CGPoint(x: x, y: y - 4))
            x += 16
        case .thinking:
            let start = animationProgress * 2 * .pi - .pi / 2
            ctx.addArc(center: CGPoint(x: x + 4, y: y), radius: 4, startAngle: start, endAngle: start + 1.5 * .pi, clockwise: false)
            ctx.setStrokeColor(Self.accent.cgColor)
            ctx.setLineWidth(1.6)
            ctx.setLineCap(.round)
            ctx.strokePath()
            x += 14
        case .scroll:
            ctx.setStrokeColor(Self.accent.cgColor)
            ctx.setLineWidth(1.5)
            ctx.setLineCap(.round)
            ctx.setLineJoin(.round)
            for sign in [-1, 1] as [CGFloat] {
                ctx.move(to: CGPoint(x: x + 1, y: y + sign * 2))
                ctx.addLine(to: CGPoint(x: x + 4, y: y + sign * 5))
                ctx.addLine(to: CGPoint(x: x + 7, y: y + sign * 2))
                ctx.strokePath()
            }
            x += 14
        default:
            ctx.setFillColor((secondaryClick ? Self.secondaryAccent : Self.accent).cgColor)
            ctx.fillEllipse(in: CGRect(x: x, y: y - 2.5, width: 5, height: 5))
            x += 10
        }
        let style = NSMutableParagraphStyle()
        style.lineBreakMode = .byTruncatingTail
        let attrs: [NSAttributedString.Key: Any] = [.font: Self.font, .foregroundColor: NSColor.white, .paragraphStyle: style]
        let height = ceil(Self.font.ascender - Self.font.descender + Self.font.leading)
        let textRect = CGRect(x: x, y: y - height / 2, width: max(0, rect.maxX - x - 9), height: height + 2)
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(cgContext: ctx, flipped: true)
        (text as NSString).draw(in: textRect, withAttributes: attrs)
        NSGraphicsContext.restoreGraphicsState()
        ctx.restoreGState()
    }

    private func drawMiniKeyboardGlyph(in ctx: CGContext, origin: CGPoint) {
        let kbRect = CGRect(x: origin.x, y: origin.y, width: 11.5, height: 8.0)
        let kbPath = CGPath(roundedRect: kbRect, cornerWidth: 1.8, cornerHeight: 1.8, transform: nil)
        ctx.addPath(kbPath)
        ctx.setStrokeColor(Self.accent.cgColor)
        ctx.setLineWidth(1.05)
        ctx.strokePath()

        // Mini keycap dots + spacebar
        ctx.setFillColor(Self.accent.cgColor)
        for col in 0..<3 {
            ctx.fill(CGRect(x: origin.x + 2.0 + CGFloat(col) * 2.9, y: origin.y + 2.1, width: 1.6, height: 1.4))
        }
        ctx.fill(CGRect(x: origin.x + 3.0, y: origin.y + 4.8, width: 5.5, height: 1.3))
    }
}

/// CADisplayLink retains its target. The run loop owns the link, the link owns the proxy
/// and the proxy owns the overlay for exactly as long as the animation runs — the same
/// contract the frame Timer has through its block. A released lease's overlay is otherwise
/// held only weakly (by `LeaseClients.tails`), so a weakly-seeing proxy let it deallocate
/// on the very frame its tail began: the fade never painted and the panel, still ordered
/// front, outlived its owner as a frozen copy. `stopFrameLink()` clears the owner with the
/// link, so the cycle ends with the animation.
@MainActor
private final class CursorFrameLinkProxy: NSObject {
    var owner: AgentCursorOverlay?

    init(owner: AgentCursorOverlay) {
        self.owner = owner
    }

    @objc func handleTick(_ link: CADisplayLink) {
        guard let owner else {
            link.invalidate()
            return
        }
        owner.frameLinkTick(link)
    }
}

/// Manages the lifecycle, smooth multi-monitor positioning, animations, TTL auto-hide,
/// and human-first instant dismissal of the visible on-screen agent cursor overlay.
///
/// Hard invariants:
/// - **Zero idle RAM / window cost**: No `NSPanel` is allocated until the first visible cursor state.
/// - **Strict headless guard**: When `isHeadless == true` (or `NSApp == nil`), state updates remain
///   pure in-memory data with ZERO `NSPanel` creation or AppKit calls.
/// - **Human-first instant vanish**: interruption, expiry and revocation bypass the normal
///   release tail. The timer only ever paints; it owns no lease, action or input callback.
public final class AgentCursorOverlay: @unchecked Sendable {
    public static let defaultTTLMs: Int = 4_000
    /// Generous thinking TTL while an active lease is running (30 s, continuously refreshed
    /// by Core's lease heartbeat) so the visible agent cursor never vanishes during periods of
    /// LLM inactivity while actively controlling an app. Still bounded by lease expiry and
    /// immediately cleared on lease release or physical user interruption.
    public static let activeLeaseThinkingTTLMs: Int = 30_000
    @available(*, deprecated, message: "All anchored distances now glide")
    public static let snapDistanceThresholdPt: CGFloat = 1_200.0

    public struct StateSnapshot: Equatable, Sendable {
        public let visible: Bool
        public let mode: CursorMode
        public let cgPoint: CGPoint?
        public let label: String?
    }

    private let isHeadless: Bool
    public var isHeadlessMode: Bool { isHeadless }
    private let stateGate = CursorOverlayStateGate()
    private let mainDispatcher: CursorOverlayStateGate.Dispatcher
    private let presentationSinkForTesting: (@Sendable (CursorMode, CGPoint?) -> Void)?
    private let menuVisibilityChecker: @Sendable (CursorAnchor) -> Bool
    private let onDeinitForTesting: (@Sendable (Bool) -> Void)?

    // MainActor-only AppKit resources (lazily allocated ONLY when first visible & non-headless).
    @MainActor private var panel: AgentCursorPanel?
    @MainActor private var cursorView: AgentCursorView?
    @MainActor private var ttlTimer: Timer?
    // The main run loop retains the animation through its last visible frame,
    // even after its lease is removed. The overlay must not own a timer cycle.
    @MainActor private weak var animTimer: Timer?
    // A moving cursor is driven by the display's own vsync (CADisplayLink) so every painted
    // origin lands on a refresh boundary. The timer above only covers slow resting rechecks
    // and views that are not yet in a visible window.
    @MainActor private var frameLink: CADisplayLink?
    @MainActor private var frameLinkProxy: CursorFrameLinkProxy?
    private enum Purpose: Sendable {
        case explicit
        case action(CursorClickTarget?)
        case read(passiveSince: TimeInterval?)
    }
    package struct Playback {
        var generation: UInt64
        var mount: CursorMount
        var motion: CursorMotion
        var label: String?
        let reducedMotion: Bool
        var secondaryClick: Bool = false
        var rippleCount: Int = 1
        var receipt: CursorReceipt?
        var click: CursorClickTarget?
        var passiveSince: TimeInterval?
        var tail: CursorVisualTail?
    }
    @MainActor private var playback: Playback?
    @MainActor private var lastPainted: (point: CGPoint, time: TimeInterval, window: CursorWindow?)?
    @MainActor private var lastDesktopOrderedGeneration: UInt64 = 0

    public init(
        isHeadless: Bool = false,
        mainDispatcher: @escaping CursorOverlayStateGate.Dispatcher = { block in
            DispatchQueue.main.async(execute: block)
        },
        presentationSinkForTesting: (@Sendable (CursorMode, CGPoint?) -> Void)? = nil
    ) {
        self.isHeadless = isHeadless
        self.mainDispatcher = mainDispatcher
        self.presentationSinkForTesting = presentationSinkForTesting
        self.menuVisibilityChecker = { AccessibilityEngine.isCursorAnchorVisible($0) }
        self.onDeinitForTesting = nil
    }

    package init(
        isHeadless: Bool = false,
        mainDispatcher: @escaping CursorOverlayStateGate.Dispatcher = { block in
            DispatchQueue.main.async(execute: block)
        },
        presentationSinkForTesting: (@Sendable (CursorMode, CGPoint?) -> Void)? = nil,
        menuVisibilityChecker: @escaping @Sendable (CursorAnchor) -> Bool = { AccessibilityEngine.isCursorAnchorVisible($0) },
        onDeinitForTesting: (@Sendable (Bool) -> Void)? = nil
    ) {
        self.isHeadless = isHeadless
        self.mainDispatcher = mainDispatcher
        self.presentationSinkForTesting = presentationSinkForTesting
        self.menuVisibilityChecker = menuVisibilityChecker
        self.onDeinitForTesting = onDeinitForTesting
    }

    deinit {
        onDeinitForTesting?(Thread.isMainThread)
    }

    public var stateGeneration: UInt64 {
        stateGate.generation
    }

    public var snapshot: StateSnapshot {
        let s = stateGate.snapshot
        return StateSnapshot(visible: s.visible, mode: s.mode, cgPoint: s.cgPoint, label: s.label)
    }

    /// Uptime at which the glide the newest presentation committed lands, or nil when the
    /// panel drew a snap (no painted point in this window to glide from, a path the window
    /// plane rejects, Reduce Motion, headless or unmounted). Read by the input path on any
    /// thread to pace the event that announces the glide.
    package var committedGlideLanding: TimeInterval? {
        stateGate.committedGlideLanding
    }

    /// Keep only the latest eligible read with the receipt it would replace.
    /// Superseding or hiding playback discards it without a delayed callback.
    @MainActor
    func afterReceipt(_ show: @escaping CursorReceipt.ReadCue) {
        let now = ProcessInfo.processInfo.systemUptime
        if playback?.receipt?.deferRead(show, at: now) == true {
            // A static glyph (including Reduce Motion) may have stopped ticking.
            if animTimer == nil && frameLink == nil { updateAnimationOnMain(now: now) }
        } else {
            show()
        }
    }

    @MainActor
    func showReading(at point: CGPoint?, label: String, ticket: CursorReadTicket,
                     scope: CursorScope = .app, target: Target? = nil, anchor: CursorAnchor? = nil,
                     valid: @escaping @Sendable () -> Bool) {
        if let since = ticket.passiveSince,
           CursorVisualTail.interrupted(since: since, at: ProcessInfo.processInfo.systemUptime, idle: Self.hidIdle()) { return }
        _ = publish(mode: .thinking, cgPoint: point, label: label, ttlMs: Self.defaultTTLMs,
                    leaseGuard: valid, unanchored: point == nil, expectedGeneration: ticket.generation,
                    purpose: .read(passiveSince: ticket.passiveSince),
                    mount: CursorMount(scope: scope, target: target, anchor: anchor, point: point))
    }

    @MainActor
    public var hasCreatedPanel: Bool {
        panel != nil
    }

    /// Window number of this overlay's own panel while it is ordered front — the exact
    /// window a leak leaves on screen. Lets the teardown tests scope their on-screen
    /// assertion to the panels they created instead of every panel the test process has.
    @MainActor
    package var visiblePanelNumberForTesting: String? {
        guard let panel, panel.isVisible else { return nil }
        return String(panel.windowNumber)
    }

    /// Pure multi-monitor coordinate conversion from top-left Quartz/CG global coordinates
    /// to AppKit bottom-left `NSWindow.frame.origin` so the cursor hotspot lands exactly on `cgPoint`.
    public static func panelOrigin(
        forCGPoint cgPoint: CGPoint,
        primaryDisplayHeight: CGFloat,
        panelSize: NSSize = AgentCursorView.canvasSize,
        hotspot: CGPoint = AgentCursorView.hotspot
    ) -> CGPoint {
        let appKitX = cgPoint.x
        let appKitY = primaryDisplayHeight - cgPoint.y
        return CGPoint(
            x: appKitX - hotspot.x,
            y: appKitY + hotspot.y - panelSize.height
        )
    }

    /// Pure multi-display unanchored receipt placement helper in global top-left Quartz
    /// coordinates. Keeps unanchored receipts on the target window's or last painted point's
    /// display instead of jumping back to Display 0.
    public static func unanchoredReceiptPoint(
        lastPoint: CGPoint?,
        targetWindowBounds: CGRect?,
        screenFramesCG: [CGRect],
        visibleFramesCG: [CGRect],
        preferredScreenIndex: Int? = nil,
        primaryBounds: CGRect
    ) -> CGPoint {
        let count = min(screenFramesCG.count, visibleFramesCG.count)
        var chosenIndex: Int?
        if let lastPoint, count > 0 {
            chosenIndex = (0..<count).first { screenFramesCG[$0].contains(lastPoint) }
        }
        if chosenIndex == nil, let winBounds = targetWindowBounds, count > 0 {
            var bestArea: CGFloat = 0
            for idx in 0..<count {
                let inter = screenFramesCG[idx].intersection(winBounds)
                let area = inter.isNull ? 0 : inter.width * inter.height
                if area > bestArea {
                    bestArea = area
                    chosenIndex = idx
                }
            }
        }
        if chosenIndex == nil, let pref = preferredScreenIndex, pref >= 0, pref < count {
            chosenIndex = pref
        }
        if chosenIndex == nil, count > 0 {
            chosenIndex = 0
        }
        if let idx = chosenIndex {
            let vis = visibleFramesCG[idx]
            return CGPoint(x: vis.midX, y: vis.minY + 12)
        }
        return CGPoint(x: primaryBounds.midX, y: primaryBounds.minY + 12)
    }

    /// Apply explicit desktop state on main, hopping asynchronously from background callers.
    @discardableResult
    public func apply(
        params: CursorStateParams,
        leaseGuard: (@Sendable () -> Bool)? = nil
    ) -> StateSnapshot {
        let resolvedPoint = resolvePoint(x: params.x, y: params.y, displayId: params.displayId)
        let ttlMs = params.ttlMs ?? Self.defaultTTLMs
        return present(mode: params.mode, cgPoint: resolvedPoint, label: params.label, ttlMs: ttlMs, leaseGuard: leaseGuard)
    }

    /// Shows or refreshes a lease-authenticated agent cursor state (e.g. `.thinking` heartbeat
    /// between model rounds or immediate visibility on `lease_acquire`), keeping the cursor
    /// anchored at its existing/target point without ever tracking the human's physical mouse.
    @discardableResult
    func showLeaseState(
        mode: CursorMode,
        at cgPoint: CGPoint?,
        label: String?,
        ttlMs: Int = activeLeaseThinkingTTLMs,
        scope: CursorScope,
        target: Target?,
        anchor: CursorAnchor?,
        leaseGuard: @escaping @Sendable () -> Bool
    ) -> StateSnapshot {
        let effectivePoint = cgPoint ?? stateGate.lastPoint ?? anchor?.point
        let clampedTTL = max(200, min(Self.activeLeaseThinkingTTLMs, ttlMs))
        let mount = CursorMount(
            scope: scope,
            target: target,
            anchor: anchor,
            point: effectivePoint,
            allowDesktopFreePoint: scope == .desktop
        )
        return publish(
            mode: mode,
            cgPoint: effectivePoint,
            label: label,
            ttlMs: clampedTTL,
            leaseGuard: leaseGuard,
            unanchored: effectivePoint == nil,
            purpose: .explicit,
            mount: mount
        )
    }

    /// A launch is in progress, not a click or evidence of a destination. Begin
    /// beside the Computer HUD (not on the user's mouse or an unverified app).
    /// A verified receipt supersedes this generation; a failure removes only it.
    @MainActor
    func showActivationIntent(lease: LeaseInfo, manager: LeaseManager, origin: CGPoint,
                              label: String) -> (@Sendable () -> Void)? {
        guard lease.mode == .input, lease.cursorScope == .desktop, !Task.isCancelled else { return nil }
        var started: UInt64?
        LeaseBoundCursorEmitter.emitIfLeaseValid(leaseManager: manager, lease: lease) { valid in
            _ = publish(mode: .pointer, cgPoint: origin, label: label, ttlMs: Self.activeLeaseThinkingTTLMs,
                        leaseGuard: valid, onPublished: { started = $0 })
        }
        guard let generation = started else { return nil }
        return { [weak self] in
            guard let self, let hidden = self.stateGate.expireIfCurrentGeneration(generation), !self.isHeadless else { return }
            self.onMain(generation: hidden) { $0.hidePanelImmediatelyOnMain() }
        }
    }

    /// A resolved action on the main actor must get its first frame before a short
    /// lease can finish. Top-level `.desktop` actions stay reliably visible across menus,
    /// sheets, popovers, file pickers, and display-frame clicks.
    func showAction(
        mode: CursorMode,
        at cgPoint: CGPoint?,
        label: String? = nil,
        ttlMs: Int = activeLeaseThinkingTTLMs,
        click: CursorClickTarget? = nil,
        scope: CursorScope = .app,
        target: Target? = nil,
        anchor: CursorAnchor? = nil,
        secondaryClick: Bool = false,
        rippleCount: Int = 1,
        leaseGuard: (@Sendable () -> Bool)? = nil
    ) {
        let mount = CursorMount(
            scope: scope,
            target: target,
            anchor: anchor,
            point: cgPoint,
            allowDesktopFreePoint: scope == .desktop
        )
        _ = publish(
            mode: mode,
            cgPoint: cgPoint,
            label: label,
            ttlMs: ttlMs,
            leaseGuard: leaseGuard,
            unanchored: cgPoint == nil,
            purpose: .action(click),
            mount: mount,
            secondaryClick: secondaryClick,
            rippleCount: rippleCount
        )
    }

    public func transitionToThinkingIfVisible(ttlMs: Int = activeLeaseThinkingTTLMs) {
        _ = publish(mode: .thinking, cgPoint: nil, label: nil, ttlMs: ttlMs, onlyIfVisible: true)
    }

    /// Normal explicit release drops logical state synchronously. Only a frame
    /// *already on screen* may finish. Never authorize a queued presentation anew.
    public func finishNormally() {
        let now = ProcessInfo.processInfo.systemUptime
        guard !isHeadless else {
            _ = stateGate.finishNormally()
            return
        }
        guard let finish = stateGate.finishNormally() else {
            // Even when already logically hidden, ensure any previously allocated AppKit
            // panel/view is torn down and deallocated strictly on the main thread.
            disposeOnMain()
            return
        }
        onMain(generation: finish.generation) { overlay in
            // Count from the same painted frame as the read slot. Using the
            // earlier enqueue time can cut it off a tick early in Reduce Motion.
            let submitted = overlay.playback?.receipt?.submitted ?? finish.submitted
            overlay.finishOnMain(generation: finish.generation,
                                 tail: CursorVisualTail(submitted: submitted, released: now))
        }
    }

    public func hide() { hideImmediately() }

    /// Sweep every agent-cursor panel still ordered front in this process, including one
    /// an already-released overlay left behind. The per-overlay hides are asynchronous
    /// when they come from an HTTP worker thread; this runs after them on main, so an
    /// authoritative hide leaves zero on-screen companion overlay windows.
    public static func orderOutEveryVisiblePanel() {
        let sweep: @MainActor @Sendable () -> Void = { AgentCursorPanel.orderOutAll() }
        if Thread.isMainThread {
            MainActor.assumeIsolated { sweep() }
        } else {
            DispatchQueue.main.async { MainActor.assumeIsolated { sweep() } }
        }
    }

    public func hideImmediately() {
        let generation = stateGate.beginImmediateHide()
        guard !isHeadless else { return }
        onMain(generation: generation) { $0.hidePanelImmediatelyOnMain() }
    }

    /// Retains `self` across a main-queue hop so any lazily created AppKit `NSPanel` /
    /// `NSView` / `Timer` state is closed and finally deallocated on the main thread,
    /// even when a lease is revoked or released off-main while logically hidden.
    func disposeOnMain() {
        guard !isHeadless else { return }
        let cleanup: @MainActor @Sendable () -> Void = {
            guard !self.stateGate.snapshot.visible, self.playback?.tail == nil else { return }
            self.hidePanelImmediatelyOnMain()
            self.panel?.close()
            self.panel = nil
            self.cursorView = nil
        }
        if Thread.isMainThread {
            MainActor.assumeIsolated { cleanup() }
        } else {
            mainDispatcher {
                MainActor.assumeIsolated { cleanup() }
            }
        }
    }

    private func onMain(generation: UInt64, _ work: @escaping @MainActor @Sendable (AgentCursorOverlay) -> Void) {
        // A released client's registry entry has already gone away. Keep its
        // panel alive until main performs the generation-checked teardown.
        let apply: @MainActor @Sendable () -> Void = {
            guard self.stateGate.isCurrentGeneration(generation) else { return }
            work(self)
        }
        if Thread.isMainThread {
            MainActor.assumeIsolated { apply() }
        } else {
            mainDispatcher {
                MainActor.assumeIsolated { apply() }
            }
        }
    }

    // MARK: - Internal State & MainActor Rendering

    private func resolvePoint(x: Double?, y: Double?, displayId: String?) -> CGPoint? {
        if let x, let y {
            return CGPoint(x: x, y: y)
        }
        if let displayId, let rawId = UInt32(displayId) {
            let bounds = CGDisplayBounds(CGDirectDisplayID(rawId))
            if bounds.width > 0 && bounds.height > 0 {
                return CGPoint(x: bounds.midX, y: bounds.midY)
            }
        }
        if let existing = stateGate.snapshot.cgPoint {
            return existing
        }
        if let mouse = CGEvent(source: nil)?.location {
            return mouse
        }
        let mainBounds = CGDisplayBounds(CGMainDisplayID())
        return CGPoint(x: mainBounds.midX, y: mainBounds.midY)
    }

    @discardableResult
    public func present(
        mode: CursorMode,
        cgPoint: CGPoint?,
        label: String?,
        ttlMs: Int,
        leaseGuard: (@Sendable () -> Bool)? = nil
    ) -> StateSnapshot {
        publish(mode: mode, cgPoint: cgPoint, label: label, ttlMs: ttlMs, leaseGuard: leaseGuard)
    }

    @discardableResult
    private func publish(
        mode: CursorMode, cgPoint: CGPoint?, label: String?, ttlMs: Int,
        leaseGuard: (@Sendable () -> Bool)? = nil, onlyIfVisible: Bool = false, unanchored: Bool = false,
        expectedGeneration: UInt64? = nil, purpose: Purpose = .explicit, mount: CursorMount? = .desktop,
        secondaryClick: Bool = false, rippleCount: Int = 1,
        onPublished: ((UInt64) -> Void)? = nil
    ) -> StateSnapshot {
        let effectiveLeaseGuard: (@Sendable () -> Bool)? = mode == .hidden ? nil : leaseGuard
        guard let transition = stateGate.beginPresentation(
            mode: unanchored && mode != .hidden ? .thinking : mode,
            cgPoint: cgPoint, label: label, onlyIfVisible: onlyIfVisible, unanchored: unanchored,
            expectedGeneration: expectedGeneration, suppress: mount == nil, leaseCheck: effectiveLeaseGuard
        ) else { return snapshot }
        let expectedGen = transition.generation
        onPublished?(expectedGen)
        guard let mount else {
            // A missing app anchor supersedes an earlier receipt but must
            // never create a desktop status chip (including in headless state).
            if !isHeadless { onMain(generation: expectedGen) { $0.hidePanelImmediatelyOnMain() } }
            return snapshot
        }
        let snap = StateSnapshot(
            visible: transition.snapshot.visible,
            mode: transition.snapshot.mode,
            cgPoint: transition.snapshot.cgPoint,
            label: transition.snapshot.label
        )

        if let sink = presentationSinkForTesting {
            stateGate.dispatchGated(
                expectedGen: expectedGen,
                via: mainDispatcher,
                leaseCheck: effectiveLeaseGuard
            ) {
                sink(snap.mode, transition.effectivePoint)
            }
            return snap
        }

        guard !isHeadless else { return snap }
        onMain(generation: expectedGen) { overlay in
            guard NSApp != nil else { return }
            if snap.mode == .hidden {
                overlay.finishOnMain(generation: expectedGen, tail: CursorVisualTail(released: ProcessInfo.processInfo.systemUptime))
            } else if effectiveLeaseGuard?() != false {
                let surface = onlyIfVisible ? overlay.playback?.mount : mount
                guard let surface else { overlay.hidePanelImmediatelyOnMain(); return }
                overlay.presentOnMain(
                    transition,
                    ttlMs: ttlMs,
                    purpose: purpose,
                    mount: surface,
                    secondaryClick: secondaryClick,
                    rippleCount: rippleCount
                )
            } else if overlay.stateGate.expireIfCurrentGeneration(expectedGen) != nil {
                overlay.hidePanelImmediatelyOnMain()
            }
        }
        return snap
    }

    @MainActor
    private func ensurePanel(at origin: CGPoint) -> (AgentCursorPanel, AgentCursorView) {
        if let panel, let cursorView {
            return (panel, cursorView)
        }
        let frame = NSRect(origin: origin, size: AgentCursorView.canvasSize)
        let newPanel = AgentCursorPanel(contentRect: frame)
        let view = AgentCursorView(frame: NSRect(origin: .zero, size: AgentCursorView.canvasSize))
        newPanel.contentView = view
        self.panel = newPanel
        self.cursorView = view
        return (newPanel, view)
    }

    @MainActor
    private func presentOnMain(
        _ transition: CursorOverlayStateGate.PresentationTransition,
        ttlMs: Int,
        purpose: Purpose,
        mount: CursorMount,
        secondaryClick: Bool = false,
        rippleCount: Int = 1
    ) {
        guard stateGate.isCurrentGeneration(transition.generation) else { return }
        let now = ProcessInfo.processInfo.systemUptime
        let snap = transition.snapshot
        let reduced = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        // Preserve the last drawn coordinate across steps (and across desktop overlay switches)
        // so the cursor glides smoothly from its previous visible position to the next target.
        let isDesktopMount = (mount.window == nil)
        let recentPoint = lastPainted.flatMap { painted in
            (isDesktopMount || painted.window == mount.window) && transition.previousPoint != nil &&
                (panel?.isVisible == true || now - painted.time < Double(Self.activeLeaseThinkingTTLMs) / 1000)
                ? painted.point : nil
        }
        // Only hide transiently when switching between distinct app-scoped window planes.
        if !isDesktopMount && panel?.isVisible == true && playback?.mount.window != mount.window {
            panel?.orderOut(nil)
        }
        let tracking = recentPoint != nil && transition.rapidStreamUpdate && cursorView?.mode == .dragClosed && snap.mode == .dragClosed
        // Drag samples can arrive faster than the display refresh. Advance the old
        // segment to this instant rather than continually restarting from one point.
        // Any other target arriving mid-glide retargets from the current interpolated point
        // and velocity: a fast loop of actions bends the remaining path instead of cutting
        // it and restarting the ease from rest at every step.
        let motion: CursorMotion
        if recentPoint != nil, let previous = playback?.motion {
            motion = previous.retargeted(to: snap.cgPoint, mode: snap.mode, at: now,
                                         reducedMotion: reduced, trackingDrag: tracking)
        } else {
            motion = CursorMotion(from: recentPoint, to: snap.cgPoint, mode: snap.mode, at: now,
                                  reducedMotion: reduced, trackingDrag: tracking)
        }
        playback = Playback(
            generation: transition.generation,
            mount: mount,
            motion: motion,
            label: snap.label,
            reducedMotion: reduced,
            secondaryClick: secondaryClick,
            rippleCount: rippleCount
        )
        switch purpose {
        case let .action(click):
            playback?.receipt = CursorReceipt(at: now)
            playback?.click = click
        case let .read(since): playback?.passiveSince = since
        case .explicit:
            if snap.mode == .click || snap.mode == .doubleClick { playback?.receipt = CursorReceipt(at: now) }
        }
        scheduleTTLTimerOnMain(ttlMs: ttlMs, expectedGen: transition.generation)
        updateAnimationOnMain(now: now)
    }

    @MainActor
    private func finishOnMain(generation: UInt64, tail: CursorVisualTail) {
        ttlTimer?.invalidate()
        ttlTimer = nil
        guard playback?.generation == generation &- 1, panel?.isVisible == true else {
            hidePanelImmediatelyOnMain()
            return
        }
        playback?.generation = generation
        playback?.tail = tail
        updateAnimationOnMain(now: ProcessInfo.processInfo.systemUptime)
    }

    @MainActor
    private func updateAnimationOnMain(now: TimeInterval) {
        // At the deadline a reduced-motion tail can disappear on this very tick.
        // Paint (including HID cancellation) before attempting the guarded handoff.
        let read = playback?.receipt?.takeRead(at: now)
        defer { read?() }
        let animate = paintOnMain(now: now)
        if !animate {
            stopFrameClock()
        } else {
            // Only visible motion, passive input monitoring and release tails
            // need a frame clock. Recheck static/covered app planes within one
            // fade instead, and stop altogether at TTL or interruption.
            let resting = playback?.mount != .desktop && playback?.tail == nil && playback?.passiveSince == nil
                && (panel?.isVisible != true || playback?.motion.frame(at: now).animating == false)
            if resting {
                startFrameTimer(interval: CursorVisualTail.fadeDuration)
            } else {
                startFrameLink()
            }
        }
    }

    /// A moving cursor is painted from the display's own vsync so each window-origin update
    /// lands on a refresh boundary. A free-running 60 Hz `Timer` drifts in phase against the
    /// display and is coalesced with whatever else the main thread is doing, so commits bunch
    /// into doubled or skipped frames that read as stutter even when the path is smooth.
    @MainActor
    private func startFrameLink() {
        guard let view = cursorView, view.window?.isVisible == true else {
            // No visible window to sync to (headless snapshots, or a covered app plane):
            // fall back to the timer for this state.
            startFrameTimer(interval: 1.0 / 60)
            return
        }
        animTimer?.invalidate()
        animTimer = nil
        guard frameLink == nil else { return }
        let proxy = CursorFrameLinkProxy(owner: self)
        let link = view.displayLink(target: proxy, selector: #selector(CursorFrameLinkProxy.handleTick(_:)))
        link.preferredFrameRateRange = CAFrameRateRange(minimum: 30, maximum: 60, preferred: 60)
        link.add(to: .main, forMode: .common)
        frameLink = link
        frameLinkProxy = proxy
    }

    @MainActor
    func frameLinkTick(_ link: CADisplayLink) {
        // CADisplayLink timestamps are in the mach_absolute_time time base, the same domain as
        // ProcessInfo.systemUptime (verified: CACurrentMediaTime() - systemUptime == 0). Paint
        // for the vsync this commit lands on, not the instant the run loop woke from it.
        updateAnimationOnMain(now: link.targetTimestamp)
    }

    @MainActor
    private func startFrameTimer(interval: TimeInterval) {
        stopFrameLink()
        guard animTimer?.timeInterval != interval else { return }
        animTimer?.invalidate()
        let timer = Timer(timeInterval: interval, repeats: true) { _ in
            MainActor.assumeIsolated {
                self.updateAnimationOnMain(now: ProcessInfo.processInfo.systemUptime)
            }
        }
        RunLoop.main.add(timer, forMode: .common)
        animTimer = timer
    }

    @MainActor
    private func stopFrameLink() {
        frameLink?.invalidate()
        frameLink = nil
        frameLinkProxy?.owner = nil
        frameLinkProxy = nil
    }

    @MainActor
    private func stopFrameClock() {
        animTimer?.invalidate()
        animTimer = nil
        stopFrameLink()
    }

    // Only idle durations, never input contents or an event tap.
    private static func hidIdle() -> TimeInterval {
        CursorVisualTail.idleDuration { CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: $0) }
    }

    @MainActor
    private func paintOnMain(now: TimeInterval) -> Bool {
        guard var playback, stateGate.isCurrentGeneration(playback.generation) else { return false }
        var opacity: CGFloat = 1
        if let since = playback.passiveSince ?? playback.tail?.released {
            let idle = Self.hidIdle()
            if CursorVisualTail.interrupted(since: since, at: now, idle: idle) {
                if stateGate.interrupt(ifCurrent: playback.generation) { hidePanelImmediatelyOnMain() }
                return false
            }
            if let tail = playback.tail {
                opacity = tail.opacity(at: now, idle: idle, reducedMotion: playback.reducedMotion)
                if opacity <= 0 {
                    hidePanelImmediatelyOnMain(keepPoint: true)
                    return false
                }
            }
        }
        let primary = CGDisplayBounds(CGMainDisplayID())
        let screens = NSScreen.screens
        let primaryHeight = screens.first?.frame.height ?? primary.height
        let screenFramesCG: [CGRect] = screens.map { s in
            let f = s.frame
            return CGRect(x: f.minX, y: primaryHeight - f.maxY, width: f.width, height: f.height)
        }
        let visibleScreens: [CGRect] = screens.map { s in
            let v = s.visibleFrame
            return CGRect(x: v.minX, y: primaryHeight - v.maxY, width: v.width, height: v.height)
        }
        let mainScreenIndex = NSScreen.main.flatMap { main in
            screens.firstIndex { $0 === main }
        }
        var frame = playback.motion.frame(at: now)
        // For menu-anchored desktop receipts ONLY, if the popup menu surface closes mid-ripple,
        // drop the stale point and fall back cleanly to the unanchored status chip rather than
        // painting a ghost click ripple over underlying content. Non-menu desktop cursors stay
        // unconditionally visible until lease end or user interruption (PR #2631 invariant).
        _ = dropLostMenuSurfaceIfNeededOnMain(playback: &playback, frame: &frame, now: now)
        var anchor = frame.point ?? Self.unanchoredReceiptPoint(
            lastPoint: lastPainted?.point,
            targetWindowBounds: playback.mount.window?.bounds,
            screenFramesCG: screenFramesCG,
            visibleFramesCG: visibleScreens,
            preferredScreenIndex: mainScreenIndex,
            primaryBounds: primary
        )
        let target: CGPoint
        if case let .window(binding) = playback.mount { target = binding.point } else { target = anchor }
        let matchedIndex = screenFramesCG.firstIndex { $0.contains(target) }
        let screen: CGRect
        let visibleScreen: CGRect?
        if let matchedIndex {
            screen = screenFramesCG[matchedIndex]
            visibleScreen = visibleScreens[matchedIndex]
        } else {
            screen = primary
            visibleScreen = nil
        }
        var exposure: CursorExposure?
        var relativeTo: CGWindowID?
        var ordered = false
        if case let .window(binding) = playback.mount {
            // App-scoped (parallel background) cursors stay confined to their own window plane.
            // `CursorExposure` is purely visual; passing `visibleScreen` masks Dock/menubar cleanly.
            guard let id = CGWindowID(binding.window.id), id != kCGNullWindowID,
                  let stack = AccessibilityEngine.cursorWindows(aboveAndIncluding: id, includeOverlay: true),
                  let plane = CursorExposure(anchor: binding, windows: stack, screen: screen,
                                             visibleScreen: visibleScreen,
                                             ignoringPanel: panel.flatMap { CGWindowID(exactly: $0.windowNumber) },
                                             cursorPanels: AgentCursorPanel.visibleIDs,
                                             displayBounds: AccessibilityEngine.activeDisplayBounds()) else {
                // Only end playback if the lease already finished (tail active). During an
                // active lease, transiently pause visibility while occluded so a 1-frame menu
                // or sheet transition never permanently kills the app-scoped cursor.
                if playback.tail != nil {
                    if stateGate.interrupt(ifCurrent: playback.generation) { hidePanelImmediatelyOnMain() }
                    return false
                }
                panel?.orderOut(nil)
                return true
            }
            if frame.point != binding.point {
                playback.motion.confine(to: plane)
                self.playback = playback
                frame = playback.motion.frame(at: now)
                guard let point = frame.point, plane.contains(point) else { panel?.orderOut(nil); return true }
                anchor = point
            }
            exposure = plane
            relativeTo = id
            ordered = plane.panelOrdered
        }
        let (panel, view) = ensurePanel(at: .zero)
        view.configure(
            mode: frame.mode,
            label: playback.label,
            animationProgress: frame.progress,
            at: frame.point,
            in: screen,
            exposure: exposure,
            secondaryClick: playback.secondaryClick,
            rippleCount: playback.rippleCount
        )
        let origin = Self.panelOrigin(forCGPoint: anchor, primaryDisplayHeight: primaryHeight, hotspot: view.canvasHotspot)
        guard stateGate.isCurrentGeneration(playback.generation) else { return false }
        let behavior: NSWindow.CollectionBehavior = relativeTo == nil
            ? [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle, .stationary]
            : [.fullScreenAuxiliary, .ignoresCycle]
        let desktopOverlayLevel = NSWindow.Level(
            rawValue: max(Int(CGWindowLevelForKey(.popUpMenuWindow)) + 10, NSWindow.Level.screenSaver.rawValue)
        )
        let level = playback.mount.window.map { NSWindow.Level(rawValue: $0.layer) } ?? desktopOverlayLevel
        let behaviorChanged = panel.collectionBehavior != behavior
        let levelChanged = panel.level != level
        let wasVisible = panel.isVisible
        if behaviorChanged { panel.collectionBehavior = behavior }
        if levelChanged { panel.level = level }
        if panel.frame.origin != origin { panel.setFrameOrigin(origin) }
        view.compensateForRounding(requested: origin, actual: panel.frame.origin)
        panel.alphaValue = opacity
        if let relativeTo {
            // A focus flip can strand the panel *below* the window even if
            // its frame never moved. Reattach without raising that window.
            lastDesktopOrderedGeneration = 0
            if !wasVisible || !ordered { panel.order(.above, relativeTo: Int(relativeTo)) }
        } else {
            // Order the top-level desktop cursor front when newly shown or on mount/level/
            // presentation transitions, avoiding redundant 60 Hz WindowServer z-order IPCs
            // across animated frames.
            if !wasVisible || levelChanged || behaviorChanged || lastDesktopOrderedGeneration != playback.generation {
                panel.orderFrontRegardless()
                lastDesktopOrderedGeneration = playback.generation
            }
        }
        if frame.point != nil {
            let drawn = CGPoint(x: panel.frame.minX + view.canvasHotspot.x,
                                y: primaryHeight - panel.frame.maxY + view.canvasHotspot.y)
            lastPainted = (drawn, now, playback.mount.window)
        } else {
            lastPainted = nil
        }
        // The glide this paint commits to, after exposure confinement: the motion's own
        // landing (nil for a snap), so the event that announced it waits exactly what the
        // panel animates instead of re-deriving a path from snapshot state.
        stateGate.recordGlideLanding(playback.motion.landing, generation: playback.generation)
        // Static reads still yield to input; don't let Reduce Motion disable that check.
        return playback.mount != .desktop || frame.animating || playback.tail != nil || playback.passiveSince != nil
            || playback.receipt?.hasPendingRead == true
    }

    @MainActor
    private func scheduleTTLTimerOnMain(ttlMs: Int, expectedGen: UInt64) {
        ttlTimer?.invalidate()
        ttlTimer = nil
        guard ttlMs > 0 else { return }

        let clampedMs = max(200, min(30_000, ttlMs))
        let timer = Timer(timeInterval: Double(clampedMs) / 1000.0, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                guard let generation = self.stateGate.expireIfCurrentGeneration(expectedGen) else { return }
                self.finishOnMain(generation: generation, tail: CursorVisualTail(released: ProcessInfo.processInfo.systemUptime))
            }
        }
        RunLoop.main.add(timer, forMode: .common)
        ttlTimer = timer
    }

    @MainActor
    private func hidePanelImmediatelyOnMain(keepPoint: Bool = false) {
        playback = nil
        lastDesktopOrderedGeneration = 0
        if !keepPoint { lastPainted = nil }
        ttlTimer?.invalidate()
        ttlTimer = nil
        stopFrameClock()
        panel?.orderOut(nil)
        panel?.alphaValue = 1.0
        cursorView?.configure(mode: .hidden, label: nil, animationProgress: 0.0)
    }

    @MainActor
    @discardableResult
    package func dropLostMenuSurfaceIfNeededOnMain(
        playback: inout Playback,
        frame: inout CursorMotion.Frame,
        now: TimeInterval
    ) -> Bool {
        guard playback.mount.hasMenuSurface,
              playback.mount.lostDesktopPoint(at: frame, click: playback.click, isVisible: menuVisibilityChecker)
        else {
            return false
        }
        let fallbackLabel = playback.click?.status ?? playback.label ?? L10n.t("cursor.click")
        _ = stateGate.dropAnchor(ifCurrent: playback.generation, status: fallbackLabel)
        playback.mount = .desktop
        playback.click = nil
        playback.label = fallbackLabel
        playback.motion = CursorMotion(
            from: nil,
            to: nil,
            mode: .thinking,
            at: now,
            reducedMotion: playback.reducedMotion
        )
        self.playback = playback
        frame = playback.motion.frame(at: now)
        return true
    }

    @MainActor
    package func evaluateMenuDropForTesting(now: TimeInterval) -> Bool {
        guard var current = playback else { return false }
        var frame = current.motion.frame(at: now)
        return dropLostMenuSurfaceIfNeededOnMain(playback: &current, frame: &frame, now: now)
    }

    @MainActor
    package func seedPlaybackForTesting(
        mount: CursorMount,
        mode: CursorMode,
        point: CGPoint?,
        label: String,
        click: CursorClickTarget? = nil,
        at now: TimeInterval = 1.0
    ) {
        let snap = showActionForTesting(mode: mode, at: point, label: label, mount: mount)
        let motion = CursorMotion(from: point, to: point, mode: mode, at: now, reducedMotion: false)
        playback = Playback(
            generation: snap.generation,
            mount: mount,
            motion: motion,
            label: label,
            reducedMotion: false,
            click: click
        )
    }

    private func showActionForTesting(mode: CursorMode, at point: CGPoint?, label: String, mount: CursorMount) -> (generation: UInt64, visible: Bool) {
        guard let t = stateGate.beginPresentation(
            mode: mode, cgPoint: point, label: label, unanchored: point == nil
        ) else {
            return (stateGate.generation, stateGate.snapshot.visible)
        }
        return (t.generation, t.snapshot.visible)
    }
}
