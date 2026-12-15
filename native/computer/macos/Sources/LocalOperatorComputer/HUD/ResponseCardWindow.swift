import AppKit
import Foundation
import ComputerCore

/// Non-key, non-main Direct Response Card `NSPanel` per Native UX Spec §2.
///
/// Exact measurements & treatment:
/// - Centered **8 pt below** the pill, same width `W` (default `352`), corner radius `12`.
/// - `#0D0E11` at **90% fill only** (opaque `#0D0E11` under Reduce Transparency / Increase Contrast),
///   1 physical px (`1/backingScaleFactor` pt) inner `rgba(255,255,255,0.12)` border.
/// - Fully opaque `#FFFFFF` text, inset 16 horizontal, 12 vertical.
/// - System 14 regular / 20 pt line height, leading aligned.
/// - 1 to 3 lines: **44 / 64 / 84** pt high (step-only while running: **40** pt).
/// - 8 s auto-dismiss after final text/playback ends, suspended on hover / focus / interaction.
/// - Errors persist until dismissed.
/// - **Hard `agent_tool` gate**: `invocation_source != .directUI` NEVER creates or orders this window!
public final class ResponseCardPanel: NSPanel {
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
        hasShadow = true
        level = .floating
        isMovable = false
        hidesOnDeactivate = false
        collectionBehavior = [.fullScreenAuxiliary, .moveToActiveSpace]
    }
}

/// Renders the `#0D0E11` @ 90% rounded card with 1 physical px `rgba(255,255,255,0.12)` inner border,
/// fully opaque `#FFFFFF` text (max 3 lines, 14pt/20pt), optional `speaker.wave.2` indicator,
/// and optional 12pt medium/16pt step line below a 4pt gap.
public final class ResponseCardContentView: NSView {
    public static let cornerRadius: CGFloat = 12
    public static let horizontalInset: CGFloat = 16
    public static let verticalInset: CGFloat = 12
    public static let bodyLineHeight: CGFloat = 20
    public static let stepLineHeight: CGFloat = 16
    public static let stepGap: CGFloat = 4

    public override var isFlipped: Bool { true }

    public var onHoverChanged: ((Bool) -> Void)?

    private var bodyText: String = ""
    private var stepText: String?
    private var isSpeaking: Bool = false
    private var forceOpaque: Bool?
    private var trackingAreaRef: NSTrackingArea?

    public init(frame frameRect: NSRect, forceOpaque: Bool? = nil) {
        self.forceOpaque = forceOpaque
        super.init(frame: frameRect)
        wantsLayer = true
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        wantsLayer = true
    }

    public func configure(text: String, step: String?, speaking: Bool, forceOpaque: Bool? = nil) {
        self.bodyText = text
        self.stepText = step
        self.isSpeaking = speaking
        if let forceOpaque {
            self.forceOpaque = forceOpaque
        }
        needsDisplay = true
    }

    /// Computes exact card height matching Native UX Spec §2:
    /// - 1 / 2 / 3 body lines (no step): `44 / 64 / 84`
    /// - Step only (no body): `40`
    /// - Body (1–2 lines) + 4pt gap + step (16pt): `64` or `84`
    public static func computeHeight(
        width: CGFloat,
        text: String,
        step: String?,
        speaking: Bool
    ) -> CGFloat {
        let trimmedBody = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedStep = step?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let hasStep = !trimmedStep.isEmpty

        if trimmedBody.isEmpty && hasStep {
            return verticalInset * 2 + stepLineHeight // 12 + 16 + 12 = 40
        }

        let maxBodyLines = hasStep ? 2 : 3
        let iconReserve: CGFloat = speaking ? 22 : 0
        let availableWidth = max(40, width - horizontalInset * 2 - iconReserve)
        let measuredLines = Self.countWrappedLines(
            text: trimmedBody,
            width: availableWidth,
            font: NSFont.systemFont(ofSize: 14, weight: .regular),
            maxLines: maxBodyLines
        )
        let bodyHeight = CGFloat(max(1, measuredLines)) * bodyLineHeight
        if hasStep {
            return verticalInset * 2 + bodyHeight + stepGap + stepLineHeight // 64 or 84
        }
        return verticalInset * 2 + bodyHeight // 44, 64, or 84
    }

    public override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let existing = trackingAreaRef {
            removeTrackingArea(existing)
        }
        let area = NSTrackingArea(
            rect: bounds,
            options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(area)
        trackingAreaRef = area
    }

    public override func mouseEntered(with event: NSEvent) {
        onHoverChanged?(true)
    }

    public override func mouseExited(with event: NSEvent) {
        onHoverChanged?(false)
    }

    public override func draw(_ dirtyRect: NSRect) {
        guard NSGraphicsContext.current != nil else { return }
        let scale = window?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2.0
        let strokePt = 1.0 / max(1.0, scale)

        // 1. Fill `#0D0E11` @ 90% (or 100% opaque under Reduce Transparency / Increase Contrast).
        let useOpaque = forceOpaque ?? HUDPalette.shouldUseSolidSurface
        let bgPath = NSBezierPath(roundedRect: bounds, xRadius: Self.cornerRadius, yRadius: Self.cornerRadius)
        HUDPalette.responseCardFill(reduceTransparency: useOpaque).setFill()
        bgPath.fill()

        // 2. 1 physical px inner `rgba(255,255,255,0.12)` border.
        let inset = strokePt / 2.0
        let borderRect = bounds.insetBy(dx: inset, dy: inset)
        let borderPath = NSBezierPath(
            roundedRect: borderRect,
            xRadius: max(0, Self.cornerRadius - inset),
            yRadius: max(0, Self.cornerRadius - inset)
        )
        borderPath.lineWidth = strokePt
        HUDPalette.responseCardBorder.setStroke()
        borderPath.stroke()

        // 3. Draw text (opaque #FFFFFF, 14pt regular / 20pt line height, leading aligned).
        let trimmedBody = bodyText.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedStep = stepText?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let hasStep = !trimmedStep.isEmpty

        var yCursor = Self.verticalInset
        let contentX = Self.horizontalInset
        let fullTextWidth = max(40, bounds.width - Self.horizontalInset * 2)

        if !trimmedBody.isEmpty {
            let maxBodyLines = hasStep ? 2 : 3
            var textX = contentX
            var textWidth = fullTextWidth

            if isSpeaking {
                let config = NSImage.SymbolConfiguration(pointSize: 13, weight: .regular)
                    .applying(NSImage.SymbolConfiguration(paletteColors: [HUDPalette.responseCardText]))
                if let icon = NSImage(systemSymbolName: "speaker.wave.2", accessibilityDescription: "Speaking")?
                    .withSymbolConfiguration(config)
                {
                    let sz = icon.size
                    let iconRect = NSRect(
                        x: contentX,
                        y: yCursor + round((Self.bodyLineHeight - sz.height) / 2.0),
                        width: sz.width,
                        height: sz.height
                    )
                    icon.draw(
                        in: iconRect,
                        from: .zero,
                        operation: .sourceOver,
                        fraction: 1.0,
                        respectFlipped: true,
                        hints: nil
                    )
                    textX += 22
                    textWidth = max(40, textWidth - 22)
                }
            }

            let style = NSMutableParagraphStyle()
            style.minimumLineHeight = Self.bodyLineHeight
            style.maximumLineHeight = Self.bodyLineHeight
            // Use .byWordWrapping together with .truncatesLastVisibleLine so 2-3 lines wrap
            // cleanly and ONLY the last line ellipsizes if it overflows.
            style.lineBreakMode = .byWordWrapping
            style.alignment = .natural

            let attrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.systemFont(ofSize: 14, weight: .regular),
                .foregroundColor: HUDPalette.responseCardText,
                .paragraphStyle: style,
            ]
            let lines = Self.countWrappedLines(
                text: trimmedBody,
                width: textWidth,
                font: NSFont.systemFont(ofSize: 14, weight: .regular),
                maxLines: maxBodyLines
            )
            let bodyHeight = CGFloat(max(1, lines)) * Self.bodyLineHeight
            let drawRect = NSRect(x: textX, y: yCursor, width: textWidth, height: bodyHeight)
            (trimmedBody as NSString).draw(
                with: drawRect,
                options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine],
                attributes: attrs
            )
            yCursor += bodyHeight
            if hasStep {
                yCursor += Self.stepGap
            }
        }

        if hasStep {
            let stepStyle = NSMutableParagraphStyle()
            stepStyle.minimumLineHeight = Self.stepLineHeight
            stepStyle.maximumLineHeight = Self.stepLineHeight
            stepStyle.lineBreakMode = .byTruncatingTail
            stepStyle.alignment = .natural

            let stepAttrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.systemFont(ofSize: 12, weight: .medium),
                .foregroundColor: HUDPalette.responseCardStepText,
                .paragraphStyle: stepStyle,
            ]
            let stepRect = NSRect(x: contentX, y: yCursor, width: fullTextWidth, height: Self.stepLineHeight)
            (trimmedStep as NSString).draw(
                with: stepRect,
                options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine],
                attributes: stepAttrs
            )
        }
    }

    private static func countWrappedLines(
        text: String,
        width: CGFloat,
        font: NSFont,
        maxLines: Int
    ) -> Int {
        guard !text.isEmpty else { return 0 }
        let style = NSMutableParagraphStyle()
        style.minimumLineHeight = bodyLineHeight
        style.maximumLineHeight = bodyLineHeight
        style.lineBreakMode = .byWordWrapping
        let attrs: [NSAttributedString.Key: Any] = [
            .font: font,
            .paragraphStyle: style,
        ]
        let rect = (text as NSString).boundingRect(
            with: NSSize(width: width, height: CGFloat(maxLines) * bodyLineHeight + 2),
            options: [.usesLineFragmentOrigin, .usesFontLeading],
            attributes: attrs
        )
        let count = Int(ceil(rect.height / bodyLineHeight))
        return max(1, min(maxLines, count))
    }
}

/// Manages lifecycle, exact positioning (`8 pt` below pill), and 8 s auto-dismiss
/// (suspended during hover/focus, persistent on errors/running/speaking) for `ResponseCardPanel`.
@MainActor
public final class ResponseCardController {
    public static let gapBelowPill: CGFloat = 8
    public static let autoDismissDelaySeconds: TimeInterval = 8.0

    private var panel: ResponseCardPanel?
    private var contentView: ResponseCardContentView?
    nonisolated(unsafe) private var dismissTimer: Timer?
    private var isHovered = false
    private var pendingAutoDismiss = false

    public var isVisible: Bool {
        panel?.isVisible ?? false
    }

    public init() {}

    deinit {
        dismissTimer?.invalidate()
    }

    /// Displays or updates the Direct Response Card ONLY for `source == .directUI`.
    /// Any `agent_tool` call returns immediately with ZERO windows created and ZERO focus changes.
    public func display(
        source: InvocationSource,
        pillFrame: NSRect,
        text: String,
        step: String? = nil,
        speaking: Bool = false,
        persist: Bool = false
    ) {
        guard source == .directUI else { return }

        let width = pillFrame.width
        let height = ResponseCardContentView.computeHeight(
            width: width,
            text: text,
            step: step,
            speaking: speaking
        )
        let cardFrame = NSRect(
            x: pillFrame.origin.x,
            y: pillFrame.origin.y - Self.gapBelowPill - height,
            width: width,
            height: height
        )

        if panel == nil {
            let p = ResponseCardPanel(contentRect: cardFrame)
            let cv = ResponseCardContentView(frame: NSRect(origin: .zero, size: cardFrame.size))
            cv.autoresizingMask = [.width, .height]
            cv.onHoverChanged = { [weak self] hovering in
                self?.handleHoverChanged(hovering)
            }
            p.contentView = cv
            panel = p
            contentView = cv
        } else {
            panel?.setFrame(cardFrame, display: true)
        }

        contentView?.configure(text: text, step: step, speaking: speaking)
        // Non-key, non-main: NEVER steal focus on progress or completion!
        panel?.orderFrontRegardless()

        dismissTimer?.invalidate()
        dismissTimer = nil
        pendingAutoDismiss = !persist && !speaking && (step?.isEmpty ?? true)
        if pendingAutoDismiss && !isHovered {
            scheduleDismissTimer()
        }
    }

    public func hide(source: InvocationSource) {
        guard source == .directUI else { return }
        dismissTimer?.invalidate()
        dismissTimer = nil
        pendingAutoDismiss = false
        panel?.orderOut(nil)
    }

    private func handleHoverChanged(_ hovering: Bool) {
        isHovered = hovering
        if hovering {
            dismissTimer?.invalidate()
            dismissTimer = nil
        } else if pendingAutoDismiss {
            scheduleDismissTimer()
        }
    }

    private func scheduleDismissTimer() {
        dismissTimer?.invalidate()
        dismissTimer = Timer.scheduledTimer(withTimeInterval: Self.autoDismissDelaySeconds, repeats: false) { [weak self] _ in
            Task { @MainActor in
                guard let self, !self.isHovered else { return }
                self.panel?.orderOut(nil)
                self.pendingAutoDismiss = false
            }
        }
    }
}
