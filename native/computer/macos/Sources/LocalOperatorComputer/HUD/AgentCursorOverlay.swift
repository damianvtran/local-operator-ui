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
/// - `level = .screenSaver` + `[.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle, .stationary]`:
///   floats cleanly above regular windows, popups, and full-screen spaces without entering Cmd-Tab/Exposé.
public final class AgentCursorPanel: NSPanel {
    public override var canBecomeKey: Bool { false }
    public override var canBecomeMain: Bool { false }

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
        level = .screenSaver
        isMovable = false
        hidesOnDeactivate = false
        isReleasedWhenClosed = false
        sharingType = .none
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle, .stationary]
    }
}

/// Pure CoreGraphics Retina vector renderer for the Skydive-style Local Operator agent cursor.
///
/// Draws all cursor modes (`pointer`, `hover`, `click`, `double_click`, `typing`,
/// `drag_open`, `drag_closed`, `scroll`, `thinking`) at 2×+ Retina precision with zero
/// bitmap image assets:
/// - Crisp dark charcoal fill (`#141518`) + pure white `1.75 pt` outer border + soft shadow
///   guaranteeing unmistakable contrast on BOTH dark and light macOS surfaces.
/// - Local Operator signature sky-cyan accent (`#38BDF8` / `#85DBFF`) for hover halo,
///   click ripples, typing caret glow, scroll chevrons, and thinking spinner ring.
/// - Supports deterministic `animationProgress` (`0...1`) for offscreen 2× QA snapshot proof.
public final class AgentCursorView: NSView {
    /// Logical canvas size providing generous breathing room for 42 pt click ripples and micro-pill labels.
    nonisolated public static let canvasSize = NSSize(width: 260, height: 120)
    /// Hotspot offset inside the flipped canvas so the pointer tip / I-beam center / ripple center
    /// aligns pixel-for-pixel with the target desktop coordinate.
    nonisolated public static let hotspot = CGPoint(x: 48, y: 48)

    public override var isFlipped: Bool { true }

    public private(set) var mode: CursorMode = .hidden
    public private(set) var labelText: String?
    /// Normalized animation phase (`0...1`): ripple expansion for click/double_click,
    /// caret breathing phase for typing, rotation phase for thinking.
    public var animationProgress: CGFloat = 0.0 {
        didSet { needsDisplay = true }
    }

    private static let charcoalFill = NSColor(srgbRed: 0x14 / 255.0, green: 0x15 / 255.0, blue: 0x18 / 255.0, alpha: 1.0)
    private static let charcoalTopSheen = NSColor(srgbRed: 0x22 / 255.0, green: 0x26 / 255.0, blue: 0x30 / 255.0, alpha: 1.0)
    private static let slateContrastRing = NSColor(srgbRed: 15.0 / 255.0, green: 23.0 / 255.0, blue: 42.0 / 255.0, alpha: 1.0)
    private static let accentCyan = NSColor(srgbRed: 0x38 / 255.0, green: 0xBD / 255.0, blue: 0xF8 / 255.0, alpha: 1.0)
    private static let accentLightCyan = NSColor(srgbRed: 0x85 / 255.0, green: 0xDB / 255.0, blue: 0xFF / 255.0, alpha: 1.0)
    private static let whiteBorder = NSColor(srgbRed: 1.0, green: 1.0, blue: 1.0, alpha: 1.0)

    public override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = false
        setAccessibilityElement(false)
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        wantsLayer = false
        setAccessibilityElement(false)
    }

    public func configure(mode: CursorMode, label: String?, animationProgress: CGFloat? = nil) {
        self.mode = mode
        let trimmed = label?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.labelText = (trimmed?.isEmpty == false) ? trimmed : nil
        if let animationProgress {
            self.animationProgress = animationProgress
        }
        needsDisplay = true
    }

    public override func draw(_ dirtyRect: NSRect) {
        guard mode != .hidden, let ctx = NSGraphicsContext.current?.cgContext else { return }

        ctx.saveGState()
        ctx.setAllowsAntialiasing(true)
        ctx.setShouldAntialias(true)
        ctx.translateBy(x: Self.hotspot.x, y: Self.hotspot.y)

        switch mode {
        case .hidden:
            break

        case .pointer:
            drawAngledArrow(in: ctx, scale: 1.0)
            if let labelText {
                drawMicroPill(in: ctx, text: labelText, origin: CGPoint(x: 17, y: 22), showKeyboardGlyph: false, accentDot: false)
            }

        case .hover:
            drawHoverHalo(in: ctx)
            drawAngledArrow(in: ctx, scale: 1.0)
            if let labelText {
                drawMicroPill(in: ctx, text: labelText, origin: CGPoint(x: 17, y: 22), showKeyboardGlyph: false, accentDot: true)
            }

        case .click:
            let p = max(0.0, min(1.0, animationProgress))
            drawClickRipple(in: ctx, progress: p, doubleRipple: false)
            let pressScale = clickPressScale(progress: p)
            drawAngledArrow(in: ctx, scale: pressScale)
            if let labelText {
                drawMicroPill(in: ctx, text: labelText, origin: CGPoint(x: 17, y: 22), showKeyboardGlyph: false, accentDot: true)
            }

        case .doubleClick:
            let p = max(0.0, min(1.0, animationProgress))
            drawClickRipple(in: ctx, progress: p, doubleRipple: true)
            let pressScale = doubleClickPressScale(progress: p)
            drawAngledArrow(in: ctx, scale: pressScale)
            if let labelText {
                drawMicroPill(in: ctx, text: labelText, origin: CGPoint(x: 17, y: 22), showKeyboardGlyph: false, accentDot: true)
            }

        case .typing:
            let pulse = 0.5 + 0.5 * sin(animationProgress * .pi * 2.0)
            drawIBeamCursor(in: ctx, caretPulse: pulse)
            drawMicroPill(
                in: ctx,
                text: labelText ?? "Typing",
                origin: CGPoint(x: 12, y: 12),
                showKeyboardGlyph: true,
                accentDot: false
            )

        case .dragOpen:
            drawOpenHandCursor(in: ctx)
            if let labelText {
                drawMicroPill(in: ctx, text: labelText, origin: CGPoint(x: 18, y: 18), showKeyboardGlyph: false, accentDot: false)
            }

        case .dragClosed:
            drawGrabGlow(in: ctx)
            drawClosedHandCursor(in: ctx)
            if let labelText {
                drawMicroPill(in: ctx, text: labelText, origin: CGPoint(x: 17, y: 17), showKeyboardGlyph: false, accentDot: true)
            }

        case .scroll:
            drawAngledArrow(in: ctx, scale: 1.0)
            drawScrollChevronBadge(in: ctx, origin: CGPoint(x: 17, y: 4))
            if let labelText {
                drawMicroPill(in: ctx, text: labelText, origin: CGPoint(x: 39, y: 8), showKeyboardGlyph: false, accentDot: false)
            }

        case .thinking:
            drawAngledArrow(in: ctx, scale: 1.0)
            drawThinkingRing(in: ctx, center: CGPoint(x: 20, y: 23), phase: animationProgress)
            if let labelText {
                drawMicroPill(in: ctx, text: labelText, origin: CGPoint(x: 34, y: 14), showKeyboardGlyph: false, accentDot: true)
            }
        }

        ctx.restoreGState()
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

    // MARK: - Skydive-Style Vector Cursor Primitives

    /// Crisp angled dark charcoal arrow (`#141518`) with `1.75 pt` pure white outer outline
    /// and subtle drop shadow. Hotspot sits exactly at `(0, 0)`.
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

        // 1. Soft drop shadow + crisp 1.75pt outer white halo (3.5pt stroke under fill = 1.75pt visible edge).
        ctx.saveGState()
        ctx.setShadow(
            offset: CGSize(width: 0.0, height: -2.0),
            blur: 4.5,
            color: NSColor.black.withAlphaComponent(0.36).cgColor
        )
        ctx.addPath(arrow)
        ctx.setStrokeColor(Self.whiteBorder.cgColor)
        ctx.setLineWidth(3.5)
        ctx.setLineJoin(.round)
        ctx.setLineCap(.round)
        ctx.strokePath()
        ctx.restoreGState()

        // 2. Dark charcoal interior with subtle top-to-bottom depth gradient.
        ctx.saveGState()
        ctx.addPath(arrow)
        ctx.clip()
        let colors = [Self.charcoalTopSheen.cgColor, Self.charcoalFill.cgColor] as CFArray
        if let grad = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: colors, locations: [0.0, 1.0]) {
            ctx.drawLinearGradient(
                grad,
                start: CGPoint(x: 0, y: 0),
                end: CGPoint(x: 12, y: 22),
                options: []
            )
        } else {
            ctx.setFillColor(Self.charcoalFill.cgColor)
            ctx.fill(CGRect(x: -2, y: -2, width: 20, height: 26))
        }

        // 3. Subtle Local Operator cyan rim glisten along the leading diagonal spine.
        ctx.move(to: CGPoint(x: 1.4, y: 2.2))
        ctx.addLine(to: CGPoint(x: 12.2, y: 12.6))
        ctx.setStrokeColor(Self.accentLightCyan.withAlphaComponent(0.30).cgColor)
        ctx.setLineWidth(0.9)
        ctx.setLineCap(.round)
        ctx.strokePath()
        ctx.restoreGState()

        ctx.restoreGState()
    }

    private func drawHoverHalo(in ctx: CGContext) {
        ctx.saveGState()
        let radius: CGFloat = 17.0
        let colors = [
            Self.accentCyan.withAlphaComponent(0.38).cgColor,
            Self.accentLightCyan.withAlphaComponent(0.16).cgColor,
            Self.accentCyan.withAlphaComponent(0.0).cgColor,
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

    /// Expanding translucent cyan accent ripple (`12 pt -> 42 pt` diameter, double concentric on `double_click`)
    /// centered strictly on the click hotspot `(0, 0)`.
    ///
    /// Uses a crisp dark slate under-stroke (`rgba(15, 23, 42, 0.62 * fade)`) flanking the cyan ring
    /// with a smooth quadratic ease-out fade (`1 - phase^2`) so light-backdrop contrast clears
    /// WCAG >= 3.0:1 throughout the readable animation phase while fading cleanly to 0 at completion.
    private func drawClickRipple(in ctx: CGContext, progress p: CGFloat, doubleRipple: Bool) {
        func drawSingleRing(phase: CGFloat, minDiameter: CGFloat, maxDiameter: CGFloat, strokeWidth: CGFloat) {
            guard phase >= 0.0 && phase <= 1.0 else { return }
            let eased = 1.0 - pow(1.0 - phase, 2.4)
            let diameter = minDiameter + (maxDiameter - minDiameter) * eased
            let radius = diameter * 0.5
            let fade = max(0.0, 1.0 - phase * phase)

            ctx.saveGState()
            let rect = CGRect(x: -radius, y: -radius, width: diameter, height: diameter)
            // Soft translucent interior wash
            ctx.setFillColor(Self.accentCyan.withAlphaComponent(0.16 * fade).cgColor)
            ctx.fillEllipse(in: rect)

            // Crisp dark slate contrasting under-stroke (>= 3.0:1 vs pure white at readable phases)
            ctx.setStrokeColor(Self.slateContrastRing.withAlphaComponent(0.62 * fade).cgColor)
            ctx.setLineWidth(strokeWidth + 2.4)
            ctx.strokeEllipse(in: rect)

            // Vibrant Local Operator cyan ring
            ctx.setStrokeColor(Self.accentCyan.withAlphaComponent(0.94 * fade).cgColor)
            ctx.setLineWidth(strokeWidth)
            ctx.strokeEllipse(in: rect)
            ctx.restoreGState()
        }

        drawSingleRing(phase: p, minDiameter: 12.0, maxDiameter: 42.0, strokeWidth: 2.2)

        if doubleRipple {
            // Second staggered concentric ripple ring for clear visual distinction of double_click.
            let secondPhase = max(0.0, min(1.0, (p - 0.18) / 0.82))
            if p >= 0.18 {
                drawSingleRing(phase: secondPhase, minDiameter: 10.0, maxDiameter: 30.0, strokeWidth: 1.8)
            }
        }
    }

    /// Crisp vector I-beam cursor centered at `(0, 0)` with pure white outer halo + dark ink
    /// so it stays razor-sharp on BOTH dark code editors and white documents, plus pulsing cyan caret glow.
    private func drawIBeamCursor(in ctx: CGContext, caretPulse: CGFloat) {
        ctx.saveGState()

        // Subtle pulsing cyan caret aura along the vertical stem.
        let glowAlpha = 0.20 + 0.42 * caretPulse
        let glowRect = CGRect(x: -3.5, y: -11.5, width: 7.0, height: 23.0)
        let glowPath = CGPath(roundedRect: glowRect, cornerWidth: 3.5, cornerHeight: 3.5, transform: nil)
        ctx.addPath(glowPath)
        ctx.setFillColor(Self.accentCyan.withAlphaComponent(glowAlpha).cgColor)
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

        // 3. Crisp cyan center dot pulsing on the caret axis
        let dotAlpha = 0.45 + 0.50 * caretPulse
        ctx.setFillColor(Self.accentLightCyan.withAlphaComponent(dotAlpha).cgColor)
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
            Self.accentCyan.withAlphaComponent(0.32).cgColor,
            Self.accentCyan.withAlphaComponent(0.0).cgColor,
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
    private func drawScrollChevronBadge(in ctx: CGContext, origin: CGPoint) {
        ctx.saveGState()
        let rect = CGRect(x: origin.x, y: origin.y, width: 18.0, height: 26.0)
        let pill = CGPath(roundedRect: rect, cornerWidth: 9.0, cornerHeight: 9.0, transform: nil)

        ctx.saveGState()
        ctx.setShadow(offset: CGSize(width: 0, height: -1.5), blur: 4.0, color: NSColor.black.withAlphaComponent(0.34).cgColor)
        ctx.addPath(pill)
        ctx.setFillColor(Self.charcoalFill.withAlphaComponent(0.90).cgColor)
        ctx.fillPath()
        ctx.restoreGState()

        ctx.addPath(pill)
        ctx.setStrokeColor(Self.whiteBorder.withAlphaComponent(0.85).cgColor)
        ctx.setLineWidth(1.25)
        ctx.strokePath()

        let midX = rect.midX
        // Up chevron (`↑`)
        ctx.setStrokeColor(Self.accentLightCyan.cgColor)
        ctx.setLineWidth(1.7)
        ctx.setLineCap(.round)
        ctx.setLineJoin(.round)

        ctx.move(to: CGPoint(x: midX - 3.6, y: rect.minY + 9.2))
        ctx.addLine(to: CGPoint(x: midX, y: rect.minY + 5.6))
        ctx.addLine(to: CGPoint(x: midX + 3.6, y: rect.minY + 9.2))
        ctx.strokePath()

        // Center divider dot
        ctx.setFillColor(Self.whiteBorder.withAlphaComponent(0.45).cgColor)
        ctx.fillEllipse(in: CGRect(x: midX - 1.0, y: rect.midY - 1.0, width: 2.0, height: 2.0))

        // Down chevron (`↓`)
        ctx.setStrokeColor(Self.accentLightCyan.cgColor)
        ctx.move(to: CGPoint(x: midX - 3.6, y: rect.maxY - 9.2))
        ctx.addLine(to: CGPoint(x: midX, y: rect.maxY - 5.6))
        ctx.addLine(to: CGPoint(x: midX + 3.6, y: rect.maxY - 9.2))
        ctx.strokePath()

        ctx.restoreGState()
    }

    /// Gentle breathing / rotating Local Operator cyan ring positioned beside the cursor tail.
    private func drawThinkingRing(in ctx: CGContext, center: CGPoint, phase: CGFloat) {
        ctx.saveGState()
        let radius: CGFloat = 7.5
        let breath = 0.72 + 0.28 * sin(phase * .pi * 2.0)

        // Subtle dark circular backing disk so the spinning cyan ring reads cleanly over light AND dark screens.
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
        ctx.setStrokeColor(Self.accentLightCyan.withAlphaComponent(0.22).cgColor)
        ctx.setLineWidth(2.1)
        ctx.strokeEllipse(in: CGRect(x: center.x - radius, y: center.y - radius, width: radius * 2, height: radius * 2))

        // Rotating 230° luminous cyan arc
        let startAngle = phase * .pi * 2.0 - .pi * 0.5
        let endAngle = startAngle + (.pi * 1.28)
        ctx.addArc(center: center, radius: radius, startAngle: startAngle, endAngle: endAngle, clockwise: false)
        ctx.setStrokeColor(Self.accentCyan.withAlphaComponent(breath).cgColor)
        ctx.setLineWidth(2.2)
        ctx.setLineCap(.round)
        ctx.strokePath()

        ctx.restoreGState()
    }

    /// Super-compact dark translucent micro-pill (`10.5 pt` semibold white text) offset cleanly
    /// to the bottom-right of the cursor with optional vector keyboard glyph or accent indicator.
    private func drawMicroPill(
        in ctx: CGContext,
        text: String,
        origin: CGPoint,
        showKeyboardGlyph: Bool,
        accentDot: Bool
    ) {
        let displayText = text.count > 26 ? String(text.prefix(25)) + "…" : text
        let font = NSFont.systemFont(ofSize: 10.5, weight: .semibold)
        let attrs: [NSAttributedString.Key: Any] = [
            .font: font,
            .foregroundColor: NSColor.white,
        ]
        let textSize = (displayText as NSString).size(withAttributes: attrs)
        let leadingExtra: CGFloat = showKeyboardGlyph ? 16.0 : (accentDot ? 10.0 : 0.0)
        let padH: CGFloat = 8.0
        let height: CGFloat = 20.0
        let maxW = max(48.0, Self.canvasSize.width - Self.hotspot.x - origin.x - 8.0)
        let width = min(maxW, ceil(textSize.width) + padH * 2.0 + leadingExtra)
        let rect = CGRect(x: origin.x, y: origin.y, width: width, height: height)
        let path = CGPath(roundedRect: rect, cornerWidth: height * 0.5, cornerHeight: height * 0.5, transform: nil)

        ctx.saveGState()
        ctx.setShadow(
            offset: CGSize(width: 0, height: -2.0),
            blur: 5.0,
            color: NSColor.black.withAlphaComponent(0.36).cgColor
        )
        ctx.addPath(path)
        ctx.setFillColor(Self.charcoalFill.withAlphaComponent(0.88).cgColor)
        ctx.fillPath()
        ctx.restoreGState()

        ctx.saveGState()
        ctx.addPath(path)
        ctx.setStrokeColor(Self.whiteBorder.withAlphaComponent(0.32).cgColor)
        ctx.setLineWidth(0.85)
        ctx.strokePath()

        var contentX = rect.minX + padH
        if showKeyboardGlyph {
            drawMiniKeyboardGlyph(in: ctx, origin: CGPoint(x: contentX, y: rect.midY - 4.0))
            contentX += 15.0
        } else if accentDot {
            ctx.setFillColor(Self.accentCyan.cgColor)
            ctx.fillEllipse(in: CGRect(x: contentX, y: rect.midY - 2.5, width: 5.0, height: 5.0))
            contentX += 9.5
        }

        let textRect = CGRect(
            x: contentX,
            y: rect.midY - textSize.height * 0.5 - 0.5,
            width: max(0, rect.maxX - contentX - padH + 2),
            height: textSize.height + 2
        )
        NSGraphicsContext.saveGraphicsState()
        let nsCtx = NSGraphicsContext(cgContext: ctx, flipped: true)
        NSGraphicsContext.current = nsCtx
        (displayText as NSString).draw(in: textRect, withAttributes: attrs)
        NSGraphicsContext.restoreGraphicsState()

        ctx.restoreGState()
    }

    private func drawMiniKeyboardGlyph(in ctx: CGContext, origin: CGPoint) {
        let kbRect = CGRect(x: origin.x, y: origin.y, width: 11.5, height: 8.0)
        let kbPath = CGPath(roundedRect: kbRect, cornerWidth: 1.8, cornerHeight: 1.8, transform: nil)
        ctx.addPath(kbPath)
        ctx.setStrokeColor(Self.accentLightCyan.cgColor)
        ctx.setLineWidth(1.05)
        ctx.strokePath()

        // Mini keycap dots + spacebar
        ctx.setFillColor(Self.accentLightCyan.cgColor)
        for col in 0..<3 {
            ctx.fill(CGRect(x: origin.x + 2.0 + CGFloat(col) * 2.9, y: origin.y + 2.1, width: 1.6, height: 1.4))
        }
        ctx.fill(CGRect(x: origin.x + 3.0, y: origin.y + 4.8, width: 5.5, height: 1.3))
    }
}

/// Manages the lifecycle, smooth multi-monitor positioning, animations, TTL auto-hide,
/// and human-first instant dismissal of the visible on-screen agent cursor overlay.
///
/// Hard invariants:
/// - **Zero idle RAM / window cost**: No `NSPanel` is allocated until the first visible cursor state.
/// - **Strict headless guard**: When `isHeadless == true` (or `NSApp == nil`), state updates remain
///   pure in-memory data with ZERO `NSPanel` creation or AppKit calls.
/// - **Human-first instant vanish**: `hideImmediately()` orders out synchronously with zero fade lag
///   the millisecond `PhysicalInputMonitor` detects human input or a lease is released/expired.
public final class AgentCursorOverlay: @unchecked Sendable {
    public static let defaultTTLMs: Int = 4_000
    public static let snapDistanceThresholdPt: CGFloat = 1_200.0

    public struct StateSnapshot: Equatable, Sendable {
        public let visible: Bool
        public let mode: CursorMode
        public let cgPoint: CGPoint?
        public let label: String?
    }

    private let isHeadless: Bool
    private let stateGate = CursorOverlayStateGate()
    private let mainDispatcher: CursorOverlayStateGate.Dispatcher
    private let presentationSinkForTesting: (@Sendable (CursorMode, CGPoint?) -> Void)?

    // MainActor-only AppKit resources (lazily allocated ONLY when first visible & non-headless).
    @MainActor private var panel: AgentCursorPanel?
    @MainActor private var cursorView: AgentCursorView?
    @MainActor private var ttlTimer: Timer?
    @MainActor private var animTimer: Timer?
    @MainActor private var animStartUptime: TimeInterval = 0
    @MainActor private var animDuration: TimeInterval = 0
    @MainActor private var animLoops: Bool = false
    @MainActor private var hideGeneration: UInt64 = 0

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
    }

    public var stateGeneration: UInt64 {
        stateGate.generation
    }

    public var snapshot: StateSnapshot {
        let s = stateGate.snapshot
        return StateSnapshot(visible: s.visible, mode: s.mode, cgPoint: s.cgPoint, label: s.label)
    }

    @MainActor
    public var hasCreatedPanel: Bool {
        panel != nil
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

    /// Applies an explicit `POST /cursor/state` update asynchronously on the main thread (never stalls caller).
    @discardableResult
    public func apply(params: CursorStateParams) -> StateSnapshot {
        let resolvedPoint = resolvePoint(x: params.x, y: params.y, displayId: params.displayId)
        let ttlMs = params.ttlMs ?? Self.defaultTTLMs
        return present(mode: params.mode, cgPoint: resolvedPoint, label: params.label, ttlMs: ttlMs)
    }

    /// Non-blocking action feedback update driven automatically by `InputEngine`.
    /// When `leaseGuard` is provided, presentation is suppressed both synchronously and on the
    /// main queue if the owning lease has been revoked, expired, or interrupted.
    public func showAction(
        mode: CursorMode,
        at cgPoint: CGPoint?,
        label: String? = nil,
        ttlMs: Int = defaultTTLMs,
        leaseGuard: (@Sendable () -> Bool)? = nil
    ) {
        _ = present(mode: mode, cgPoint: cgPoint, label: label, ttlMs: ttlMs, leaseGuard: leaseGuard)
    }

    /// Subtly transitions an already-visible cursor to `.thinking` during `observe` when a lease is active.
    /// Never pops up unrequested if the cursor is currently hidden!
    public func transitionToThinkingIfVisible(ttlMs: Int = defaultTTLMs) {
        guard let existingPoint = stateGate.visiblePointForThinking() else { return }
        _ = present(mode: .thinking, cgPoint: existingPoint, label: nil, ttlMs: ttlMs)
    }

    /// Alias for immediate generation-safe cursor dismissal.
    public func hide() {
        hideImmediately()
    }

    /// Immediately vanishes the agent cursor with ZERO fade delay on `user_interrupted` or lease release.
    /// Synchronously increments `stateGeneration` so any earlier queued `present(...)` block on
    /// `DispatchQueue.main` is discarded before it can resurrect the overlay.
    public func hideImmediately() {
        let expectedGen = stateGate.beginImmediateHide()
        guard !isHeadless else { return }
        let work: @MainActor @Sendable () -> Void = { [weak self] in
            guard let self, self.stateGate.isCurrentGeneration(expectedGen) else { return }
            self.hidePanelImmediatelyOnMain()
        }
        if Thread.isMainThread && presentationSinkForTesting == nil {
            MainActor.assumeIsolated {
                work()
            }
        } else {
            stateGate.dispatchGated(expectedGen: expectedGen, via: mainDispatcher) {
                if Thread.isMainThread {
                    MainActor.assumeIsolated {
                        work()
                    }
                } else {
                    DispatchQueue.main.async {
                        MainActor.assumeIsolated {
                            work()
                        }
                    }
                }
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
        let now = ProcessInfo.processInfo.systemUptime
        let effectiveLeaseGuard: (@Sendable () -> Bool)? = (mode == .hidden) ? nil : leaseGuard
        guard let transition = stateGate.beginPresentation(
            mode: mode,
            cgPoint: cgPoint,
            label: label,
            now: now,
            leaseCheck: effectiveLeaseGuard
        ) else {
            return snapshot
        }
        let expectedGen = transition.generation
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
                sink(mode, transition.effectivePoint)
            }
            return snap
        }

        guard !isHeadless else {
            return snap
        }

        stateGate.dispatchGated(
            expectedGen: expectedGen,
            via: mainDispatcher,
            leaseCheck: effectiveLeaseGuard
        ) { [weak self] in
            MainActor.assumeIsolated {
                guard let self else { return }
                guard self.stateGate.isCurrentGeneration(expectedGen) else { return }
                // Guard against NSApp not yet initialized (e.g. headless unit harness or pure CFRunLoop).
                guard NSApp != nil else { return }
                if mode == .hidden {
                    self.fadeOutAndHideOnMain()
                } else {
                    if let leaseGuard, !leaseGuard() { return }
                    let targetPt = transition.effectivePoint ?? self.fallbackCenterPoint()
                    self.presentOnMain(
                        mode: mode,
                        cgPoint: targetPt,
                        previousPoint: transition.previousPoint,
                        wasVisible: transition.wasVisible,
                        rapidStreamUpdate: transition.rapidStreamUpdate,
                        label: label,
                        ttlMs: ttlMs,
                        expectedGen: expectedGen
                    )
                }
            }
        }

        return snap
    }

    private func fallbackCenterPoint() -> CGPoint {
        if let loc = CGEvent(source: nil)?.location {
            return loc
        }
        let mainBounds = CGDisplayBounds(CGMainDisplayID())
        return CGPoint(x: mainBounds.midX, y: mainBounds.midY)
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
        mode: CursorMode,
        cgPoint: CGPoint,
        previousPoint: CGPoint?,
        wasVisible: Bool,
        rapidStreamUpdate: Bool,
        label: String?,
        ttlMs: Int,
        expectedGen: UInt64
    ) {
        guard stateGate.isCurrentGeneration(expectedGen) else { return }
        // Invalidate any pending hide fade completion.
        hideGeneration &+= 1
        let primaryHeight = CGDisplayBounds(CGMainDisplayID()).height
        let targetOrigin = Self.panelOrigin(forCGPoint: cgPoint, primaryDisplayHeight: primaryHeight)

        let (panel, view) = ensurePanel(at: targetOrigin)

        let dist: CGFloat
        if let previousPoint {
            dist = hypot(cgPoint.x - previousPoint.x, cgPoint.y - previousPoint.y)
        } else {
            dist = .greatestFiniteMagnitude
        }

        let panelAlreadyShown = wasVisible && panel.isVisible && panel.alphaValue > 0.05

        if !panelAlreadyShown || dist > Self.snapDistanceThresholdPt || dist < 1.0 {
            panel.setFrameOrigin(targetOrigin)
            panel.alphaValue = 1.0
            panel.orderFrontRegardless()
        } else if rapidStreamUpdate && dist < 48.0 {
            // Track 60 Hz drag streams directly without queuing overlapping NSAnimationContexts.
            panel.setFrameOrigin(targetOrigin)
            panel.alphaValue = 1.0
            panel.orderFrontRegardless()
        } else {
            // Smooth cubic ease-out glide scaled by pixel distance (65 ms .. 130 ms).
            let duration = 0.065 + min(1.0, Double(dist) / 600.0) * 0.065
            panel.orderFrontRegardless()
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = duration
                ctx.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1.0, 0.36, 1.0)
                panel.animator().alphaValue = 1.0
                panel.animator().setFrameOrigin(targetOrigin)
            }
        }

        view.configure(mode: mode, label: label, animationProgress: 0.0)
        configureAnimationTimerOnMain(for: mode)
        scheduleTTLTimerOnMain(ttlMs: ttlMs, expectedGen: expectedGen)
    }

    @MainActor
    private func configureAnimationTimerOnMain(for mode: CursorMode) {
        animTimer?.invalidate()
        animTimer = nil

        switch mode {
        case .click:
            startAnimTimerOnMain(duration: 0.34, loops: false)
        case .doubleClick:
            startAnimTimerOnMain(duration: 0.46, loops: false)
        case .typing:
            startAnimTimerOnMain(duration: 1.05, loops: true)
        case .thinking:
            startAnimTimerOnMain(duration: 1.15, loops: true)
        case .hidden, .pointer, .hover, .dragOpen, .dragClosed, .scroll:
            break
        }
    }

    @MainActor
    private func startAnimTimerOnMain(duration: TimeInterval, loops: Bool) {
        animStartUptime = ProcessInfo.processInfo.systemUptime
        animDuration = max(0.05, duration)
        animLoops = loops

        let timer = Timer(timeInterval: 1.0 / 30.0, repeats: true) { [weak self] t in
            let shouldStop = MainActor.assumeIsolated { () -> Bool in
                guard let self, let view = self.cursorView, self.panel?.isVisible == true else {
                    return true
                }
                let elapsed = ProcessInfo.processInfo.systemUptime - self.animStartUptime
                if self.animLoops {
                    let phase = (elapsed.truncatingRemainder(dividingBy: self.animDuration)) / self.animDuration
                    view.animationProgress = CGFloat(max(0.0, min(1.0, phase)))
                    return false
                } else {
                    let phase = elapsed / self.animDuration
                    if phase >= 1.0 {
                        view.animationProgress = 1.0
                        self.animTimer = nil
                        return true
                    } else {
                        view.animationProgress = CGFloat(max(0.0, phase))
                        return false
                    }
                }
            }
            if shouldStop {
                t.invalidate()
            }
        }
        RunLoop.main.add(timer, forMode: .common)
        animTimer = timer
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
                guard self.stateGate.expireIfCurrentGeneration(expectedGen) != nil else {
                    return
                }
                self.fadeOutAndHideOnMain()
            }
        }
        RunLoop.main.add(timer, forMode: .common)
        ttlTimer = timer
    }

    @MainActor
    private func fadeOutAndHideOnMain() {
        ttlTimer?.invalidate()
        ttlTimer = nil
        animTimer?.invalidate()
        animTimer = nil

        guard let panel, panel.isVisible else { return }
        hideGeneration &+= 1
        let gen = hideGeneration

        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = 0.12
            ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
            panel.animator().alphaValue = 0.0
        }, completionHandler: { [weak self] in
            MainActor.assumeIsolated {
                guard let self, self.hideGeneration == gen else { return }
                self.panel?.orderOut(nil)
                self.panel?.alphaValue = 1.0
                self.cursorView?.configure(mode: .hidden, label: nil, animationProgress: 0.0)
            }
        })
    }

    @MainActor
    private func hidePanelImmediatelyOnMain() {
        hideGeneration &+= 1
        ttlTimer?.invalidate()
        ttlTimer = nil
        animTimer?.invalidate()
        animTimer = nil
        panel?.orderOut(nil)
        panel?.alphaValue = 1.0
        cursorView?.configure(mode: .hidden, label: nil, animationProgress: 0.0)
    }
}
