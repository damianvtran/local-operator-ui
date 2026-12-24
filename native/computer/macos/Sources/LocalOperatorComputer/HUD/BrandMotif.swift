import AppKit
import Foundation

/// Native UX §1 & §2 surfaces stay tied to AppKit appearance. Only the accent follows the desktop.
public enum HUDPalette {
    public struct AppearanceTokens {
        public let isDark: Bool
        public let solidGround: NSColor
        public let primaryInk: NSColor
        public let hintInk: NSColor
        let accent: ComputerAccent
        public var liveInk: NSColor { accent.ink }
        public let pillInnerHairline: NSColor
        public let tileWash: NSColor
        public let tilePressedWash: NSColor
        public let buttonHoverWash: NSColor
        public let buttonPressedWash: NSColor
    }

    public static func hex(_ rgb: UInt32, alpha: CGFloat = 1.0) -> NSColor {
        let r = CGFloat((rgb >> 16) & 0xFF) / 255.0
        let g = CGFloat((rgb >> 8) & 0xFF) / 255.0
        let b = CGFloat(rgb & 0xFF) / 255.0
        return NSColor(srgbRed: r, green: g, blue: b, alpha: alpha)
    }

    static let darkGround = hex(0x191B20)
    static let lightGround = hex(0xF4F5F7)

    @MainActor
    public static func tokens(for appearance: NSAppearance?) -> AppearanceTokens {
        let best = appearance?.bestMatch(from: [.darkAqua, .aqua]) ?? .darkAqua
        let isDark = (best == .darkAqua)
        if isDark {
            let primary = hex(0xFFFFFF)
            return AppearanceTokens(
                isDark: true,
                solidGround: darkGround,
                primaryInk: primary,
                hintInk: hex(0xC8CCD5),
                accent: ComputerAccent.dark,
                pillInnerHairline: hex(0xFFFFFF, alpha: 0.18),
                tileWash: primary.withAlphaComponent(0.06),
                tilePressedWash: primary.withAlphaComponent(0.10),
                buttonHoverWash: primary.withAlphaComponent(0.08),
                buttonPressedWash: primary.withAlphaComponent(0.14)
            )
        } else {
            let primary = darkGround
            return AppearanceTokens(
                isDark: false,
                solidGround: lightGround,
                primaryInk: primary,
                hintInk: hex(0x50545F),
                accent: ComputerAccent.light,
                pillInnerHairline: hex(0xFFFFFF, alpha: 0.18),
                tileWash: primary.withAlphaComponent(0.06),
                tilePressedWash: primary.withAlphaComponent(0.10),
                buttonHoverWash: primary.withAlphaComponent(0.08),
                buttonPressedWash: primary.withAlphaComponent(0.14)
            )
        }
    }

    /// Direct Response Card tokens (§2): `#0D0E11` at 90% fill (100% opaque under Reduce Transparency / Increase Contrast),
    /// 1 physical px inner `rgba(255,255,255,0.12)` border, fully opaque `#FFFFFF` text.
    public static func responseCardFill(reduceTransparency: Bool) -> NSColor {
        hex(0x0D0E11, alpha: reduceTransparency ? 1.0 : 0.90)
    }

    public static let responseCardBorder = hex(0xFFFFFF, alpha: 0.12)
    public static let responseCardText = hex(0xFFFFFF, alpha: 1.0)
    public static let responseCardStepText = hex(0xC8CCD5, alpha: 1.0)

    public static var shouldUseSolidSurface: Bool {
        NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency
            || NSWorkspace.shared.accessibilityDisplayShouldIncreaseContrast
    }
}

/// Separate capture state vs task state per Native UX Spec §1.
/// Only an actually open mic gets the live tint; task state never repurposes the mic icon to mean Stop.
public enum MicCaptureState: Equatable, Sendable {
    case off
    /// A routed press is still waiting for main. Capture is not yet live.
    case starting
    /// One-click muted while keeping a warm voice session / running Computer task alive.
    case muted
    case listening
    case speechDetected
}

/// Voice Lock live states that sit between "listening" and "speech" and have no capture meaning
/// of their own: the microphone is on. `.verifying` renders the animated processing waveform motif
/// in the input lane (static center-weighted arch under Reduce Motion), while `.retry` and
/// `.reconnecting` display neutral status hint text using the Pill's existing glyphs and inks.
public enum PillLiveCue: Equatable, Sendable {
    /// The user stopped speaking and the hub is deciding whether it was them.
    case verifying
    /// Neutral retry: never distinguish who spoke or reveal unverified text.
    case retry
    /// The upstream session is reconnecting, so nothing said right now is being checked.
    case reconnecting
}

public enum PillTaskState: Equatable, Sendable {
    case idle
    case thinking(step: String?)
    case speaking
    case paused

    var isWorking: Bool {
        switch self {
        case .thinking, .speaking: return true
        case .idle, .paused: return false
        }
    }
}

/// Renders the standalone waving person motif from bundled `brand-mark.png` (`96×96`)
/// as a pure template mask at `(12, 12) 16×16`, aspect fit, hidden from accessibility.
/// No disk, outline, shadow, extra crop, or tap action.
public final class BrandMotifView: NSView {
    /// Decoded `brand-mark.png` CGImage cached once globally so cold/warm pill builds never
    /// repeat up to 11 `FileManager.fileExists` + PNG decode passes on MainActor.
    private static let cachedBrandMarkCGImage: CGImage? = {
        guard let img = loadBrandMarkImage() else { return nil }
        return img.cgImage(forProposedRect: nil, context: nil, hints: nil)
    }()

    /// Pre-warms the decoded brand mark CGImage off the hotkey critical path.
    public static func prewarm() {
        _ = cachedBrandMarkCGImage
    }

    private var tintColor: NSColor = .white
    private var motifOpacity: CGFloat = 0.24

    public override var isFlipped: Bool { true }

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

    public func configure(color: NSColor, opacity: CGFloat) {
        self.tintColor = color
        self.motifOpacity = opacity
        needsDisplay = true
    }

    public override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        guard let ctx = NSGraphicsContext.current?.cgContext else { return }

        if let cgImg = Self.cachedBrandMarkCGImage {
            // Aspect-fit inside our 16×16 bounds with flipped-coordinate correction for CGContext.clip(to:mask:).
            let srcW = CGFloat(cgImg.width)
            let srcH = CGFloat(cgImg.height)
            let scale = min(bounds.width / max(1, srcW), bounds.height / max(1, srcH))
            let drawW = srcW * scale
            let drawH = srcH * scale
            let drawRect = CGRect(
                x: (bounds.width - drawW) / 2.0,
                y: (bounds.height - drawH) / 2.0,
                width: drawW,
                height: drawH
            )

            ctx.saveGState()
            // Flip locally so CGImage mask draws right-side up in our flipped NSView.
            ctx.translateBy(x: 0, y: bounds.height)
            ctx.scaleBy(x: 1, y: -1)
            let flippedRect = CGRect(
                x: drawRect.origin.x,
                y: bounds.height - drawRect.origin.y - drawRect.height,
                width: drawRect.width,
                height: drawRect.height
            )
            ctx.clip(to: flippedRect, mask: cgImg)
            ctx.setFillColor(tintColor.withAlphaComponent(motifOpacity).cgColor)
            ctx.fill(flippedRect)
            ctx.restoreGState()
        } else {
            // Minimal geometric fallback only if brand-mark.png cannot be found in a bare dev harness.
            let symbol = NSImage(systemSymbolName: "figure.wave", accessibilityDescription: nil)
            symbol?.isTemplate = true
            ctx.saveGState()
            tintColor.withAlphaComponent(motifOpacity).setFill()
            symbol?.draw(in: bounds, from: .zero, operation: .sourceOver, fraction: motifOpacity)
            ctx.restoreGState()
        }
    }

    /// Loads `brand-mark.png` from the `.app` Resources directory or repo dev asset path.
    public static func loadBrandMarkImage() -> NSImage? {
        var candidates: [URL] = []
        if let resURL = Bundle.main.resourceURL {
            candidates.append(resURL.appendingPathComponent("brand-mark.png"))
        }
        // Fallback for `swift run` / development launches inside the worktree.
        let execURL = Bundle.main.executableURL ?? URL(fileURLWithPath: CommandLine.arguments[0])
        var probe = execURL.deletingLastPathComponent()
        for _ in 0..<8 {
            candidates.append(
                probe
                    .appendingPathComponent("src/renderer/src/assets/brand-mark.png")
            )
            probe.deleteLastPathComponent()
        }
        let cwd = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
        candidates.append(cwd.appendingPathComponent("src/renderer/src/assets/brand-mark.png"))
        candidates.append(cwd.appendingPathComponent("../../../src/renderer/src/assets/brand-mark.png").standardizedFileURL)

        for url in candidates {
            if FileManager.default.fileExists(atPath: url.path),
               let img = NSImage(contentsOf: url)
            {
                img.isTemplate = true
                return img
            }
        }
        return nil
    }
}

/// Helper that builds a native Liquid Glass surface (`NSGlassEffectView` on macOS 26+),
/// falling back to `NSVisualEffectView(.hudWindow)` on macOS 14–15, or solid ground
/// when Reduce Transparency / Increase Contrast is enabled (or explicitly requested for QA).
public final class NativeGlassSurfaceView: NSView {
    private let cornerRadius: CGFloat
    private let contentContainer = NSView()
    private var glassEffectView: NSView?
    private var visualEffectView: NSVisualEffectView?
    private var hairlineLayer = CAShapeLayer()
    private var forcedSolidGround: Bool?

    public var contentHostView: NSView { contentContainer }

    public init(frame frameRect: NSRect, cornerRadius: CGFloat, forceSolid: Bool? = nil) {
        self.cornerRadius = cornerRadius
        self.forcedSolidGround = forceSolid
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.masksToBounds = true
        layer?.cornerRadius = cornerRadius
        rebuildSurface()
    }

    required init?(coder: NSCoder) {
        self.cornerRadius = 20
        super.init(coder: coder)
        wantsLayer = true
        rebuildSurface()
    }

    public func setForceSolid(_ forceSolid: Bool?) {
        self.forcedSolidGround = forceSolid
        rebuildSurface()
    }

    public func refreshMaterial() {
        rebuildSurface()
    }

    public override func layout() {
        super.layout()
        glassEffectView?.frame = bounds
        visualEffectView?.frame = bounds
        contentContainer.frame = bounds
        updateHairlinePath()
    }

    public override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        updateColorsForCurrentSurface()
    }

    private func rebuildSurface() {
        glassEffectView?.removeFromSuperview()
        visualEffectView?.removeFromSuperview()
        contentContainer.removeFromSuperview()
        hairlineLayer.removeFromSuperlayer()
        glassEffectView = nil
        visualEffectView = nil

        let useSolid = forcedSolidGround ?? HUDPalette.shouldUseSolidSurface
        if useSolid {
            let tokens = HUDPalette.tokens(for: effectiveAppearance)
            layer?.backgroundColor = tokens.solidGround.cgColor
            layer?.cornerRadius = cornerRadius
            layer?.masksToBounds = true
            contentContainer.frame = bounds
            contentContainer.autoresizingMask = [.width, .height]
            addSubview(contentContainer)
            attachHairline(tokens: tokens)
            return
        }

        layer?.backgroundColor = NSColor.clear.cgColor
        if #available(macOS 26.0, *) {
            // One NSGlassEffectView, style = .regular, cornerRadius = cornerRadius, tintColor = nil,
            // embedding the content view directly as `contentView` per Native UX Spec §1.
            let glass = NSGlassEffectView(frame: bounds)
            glass.style = .regular
            glass.cornerRadius = cornerRadius
            glass.tintColor = nil
            glass.autoresizingMask = [.width, .height]
            contentContainer.frame = bounds
            contentContainer.autoresizingMask = [.width, .height]
            glass.contentView = contentContainer
            addSubview(glass)
            glassEffectView = glass
        } else {
            let vev = NSVisualEffectView(frame: bounds)
            vev.material = .hudWindow
            vev.blendingMode = .behindWindow
            vev.state = .active
            vev.wantsLayer = true
            vev.layer?.cornerRadius = cornerRadius
            vev.layer?.masksToBounds = true
            vev.autoresizingMask = [.width, .height]
            contentContainer.frame = bounds
            contentContainer.autoresizingMask = [.width, .height]
            vev.addSubview(contentContainer)
            addSubview(vev)
            visualEffectView = vev
            attachHairline(tokens: HUDPalette.tokens(for: effectiveAppearance))
        }
    }

    private func updateColorsForCurrentSurface() {
        let useSolid = forcedSolidGround ?? HUDPalette.shouldUseSolidSurface
        let tokens = HUDPalette.tokens(for: effectiveAppearance)
        if useSolid {
            layer?.backgroundColor = tokens.solidGround.cgColor
        }
        hairlineLayer.strokeColor = tokens.pillInnerHairline.cgColor
    }

    private func attachHairline(tokens: HUDPalette.AppearanceTokens) {
        hairlineLayer.fillColor = NSColor.clear.cgColor
        hairlineLayer.strokeColor = tokens.pillInnerHairline.cgColor
        layer?.addSublayer(hairlineLayer)
        updateHairlinePath()
    }

    private func updateHairlinePath() {
        guard hairlineLayer.superlayer != nil else { return }
        let scale = window?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2.0
        let strokePt = 1.0 / max(1.0, scale)
        hairlineLayer.lineWidth = strokePt
        let inset = strokePt / 2.0
        let rect = bounds.insetBy(dx: inset, dy: inset)
        hairlineLayer.path = CGPath(
            roundedRect: rect,
            cornerWidth: max(0, cornerRadius - inset),
            cornerHeight: max(0, cornerRadius - inset),
            transform: nil
        )
        hairlineLayer.frame = bounds
    }
}
