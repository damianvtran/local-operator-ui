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

    public override func sendEvent(_ event: NSEvent) {
        guard !HUDPointerPassThrough.isAgentPointer(event) else { return }
        super.sendEvent(event)
    }

    public override func accessibilityHitTest(_ point: NSPoint) -> Any? {
        // A system-wide AX probe can re-enter this method off-main if
        // WindowServer still sees a panel that has just become transparent.
        guard Thread.isMainThread, !MainActor.assumeIsolated({ ignoresMouseEvents }) else { return nil }
        return super.accessibilityHitTest(point)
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
        // Also exclude the interactive HUD on legacy capture paths. ScreenCaptureKit
        // uses the companion process exclusion in ScreenCaptureEngine.
        sharingType = .none
        hasShadow = true
        level = .floating
        isMovable = false
        hidesOnDeactivate = false
        // Same every-Space policy as the Pill: the card must also survive a Space swipe
        // while it is already visible, not only show when ordered after the switch.
        collectionBehavior = PillPanel.overlayCollectionBehavior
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
    public var onAccessibilityFocusChanged: ((Bool) -> Void)?

    private var bodyText: String = ""
    private var stepText: String?
    private var isSpeaking: Bool = false
    private var forceOpaque: Bool?
    private var trackingAreaRef: NSTrackingArea?
    private var accessibilityTextChild: NSAccessibilityElement?
    private var accessibilityFocusedState: Bool = false

    public init(frame frameRect: NSRect, forceOpaque: Bool? = nil) {
        self.forceOpaque = forceOpaque
        super.init(frame: frameRect)
        wantsLayer = true
        configureAccessibilityDefaults()
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        wantsLayer = true
        configureAccessibilityDefaults()
    }

    private func configureAccessibilityDefaults() {
        setAccessibilityElement(true)
        setAccessibilityRole(.group)
        setAccessibilityLabel(L10n.t("card.a11y_label"))
    }

    public func configure(text: String, step: String?, speaking: Bool, forceOpaque: Bool? = nil) {
        self.bodyText = text
        self.stepText = step
        self.isSpeaking = speaking
        if let forceOpaque {
            self.forceOpaque = forceOpaque
        }
        // Keep full untruncated answer available in tooltip as well as VoiceOver semantics.
        let trimmedBody = text.trimmingCharacters(in: .whitespacesAndNewlines)
        self.toolTip = trimmedBody.isEmpty ? nil : trimmedBody
        updateAccessibilitySemantics()
        needsDisplay = true
    }

    private func updateAccessibilitySemantics() {
        let trimmedBody = bodyText.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedStep = stepText?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let combined: String
        if !trimmedBody.isEmpty && !trimmedStep.isEmpty {
            combined = "\(trimmedBody). \(trimmedStep)"
        } else if !trimmedBody.isEmpty {
            combined = trimmedBody
        } else {
            combined = trimmedStep
        }

        setAccessibilityElement(true)
        setAccessibilityRole(.group)
        setAccessibilityLabel(L10n.t("card.a11y_label"))
        setAccessibilityValue(combined)

        let textEl = accessibilityTextChild ?? NSAccessibilityElement()
        textEl.setAccessibilityRole(.staticText)
        textEl.setAccessibilityParent(self)
        textEl.setAccessibilityLabel(trimmedStep.isEmpty ? L10n.t("card.a11y_label") : trimmedStep)
        textEl.setAccessibilityValue(combined)
        textEl.setAccessibilityFrameInParentSpace(bounds)
        accessibilityTextChild = textEl
    }

    public override func layout() {
        super.layout()
        accessibilityTextChild?.setAccessibilityFrameInParentSpace(bounds)
    }

    public override func accessibilityChildren() -> [Any]? {
        if let child = accessibilityTextChild {
            child.setAccessibilityFrameInParentSpace(bounds)
            return [child]
        }
        return nil
    }

    public override func isAccessibilityFocused() -> Bool {
        accessibilityFocusedState || super.isAccessibilityFocused()
    }

    public override func setAccessibilityFocused(_ focused: Bool) {
        accessibilityFocusedState = focused
        super.setAccessibilityFocused(focused)
        onAccessibilityFocusChanged?(focused)
    }

    /// Resolves whether `text` exceeds the 3-line card ceiling and, when no explicit `step` is
    /// already present, supplies the localized overflow exit cue (`"Open Local Operator to read the full answer."`).
    public static func effectiveStepForDisplay(
        width: CGFloat,
        text: String,
        step: String?,
        speaking: Bool
    ) -> (step: String?, overflowed: Bool) {
        let trimmedBody = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedStep = step?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !trimmedStep.isEmpty {
            return (trimmedStep, false)
        }
        guard !trimmedBody.isEmpty else {
            return (nil, false)
        }
        let iconReserve: CGFloat = speaking ? 22 : 0
        let availableWidth = max(40, width - horizontalInset * 2 - iconReserve)
        let unclamped = countUnclampedWrappedLines(
            text: trimmedBody,
            width: availableWidth,
            font: NSFont.systemFont(ofSize: 14, weight: .regular)
        )
        if unclamped > 3 {
            return (L10n.t("card.status.full_answer"), true)
        }
        return (nil, false)
    }

    /// Computes exact card height matching Native UX Spec §2:
    /// - 1 / 2 / 3 body lines (no step): `44 / 64 / 84`
    /// - Step only (no body): `40`
    /// - Body (1–2 lines) + 4pt gap + step (16pt): `64` or `84`
    /// - Overflow (>3 body lines, no explicit step): 2 body lines + 4pt gap + overflow exit cue (`84`)
    public static func computeHeight(
        width: CGFloat,
        text: String,
        step: String?,
        speaking: Bool
    ) -> CGFloat {
        let trimmedBody = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolved = effectiveStepForDisplay(width: width, text: text, step: step, speaking: speaking)
        let trimmedStep = resolved.step ?? ""
        let hasStep = !trimmedStep.isEmpty

        if trimmedBody.isEmpty && !hasStep {
            return 0
        }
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
        let resolved = Self.effectiveStepForDisplay(
            width: bounds.width,
            text: trimmedBody,
            step: stepText,
            speaking: isSpeaking
        )
        let trimmedStep = resolved.step ?? ""
        let hasStep = !trimmedStep.isEmpty

        var yCursor = Self.verticalInset
        let contentX = Self.horizontalInset
        let fullTextWidth = max(40, bounds.width - Self.horizontalInset * 2)

        if !trimmedBody.isEmpty {
            let maxBodyLines = hasStep ? 2 : 3
            let isRTL = (userInterfaceLayoutDirection == .rightToLeft)
            var textX = contentX
            var textWidth = fullTextWidth

            if isSpeaking {
                let config = NSImage.SymbolConfiguration(pointSize: 13, weight: .regular)
                    .applying(NSImage.SymbolConfiguration(paletteColors: [HUDPalette.responseCardText]))
                if let icon = NSImage(systemSymbolName: "speaker.wave.2", accessibilityDescription: L10n.t("card.a11y_speaking"))?
                    .withSymbolConfiguration(config)
                {
                    let sz = icon.size
                    let iconX = isRTL ? (bounds.width - Self.horizontalInset - sz.width) : contentX
                    let iconRect = NSRect(
                        x: iconX,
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
                    if !isRTL {
                        textX += 22
                    }
                    textWidth = max(40, textWidth - 22)
                }
            }

            let style = NSMutableParagraphStyle()
            style.minimumLineHeight = Self.bodyLineHeight
            style.maximumLineHeight = Self.bodyLineHeight
            // Use .byWordWrapping together with .truncatesLastVisibleLine so 2-3 lines wrap
            // cleanly and ONLY the last line ellipsizes if it overflows.
            style.lineBreakMode = .byWordWrapping
            style.baseWritingDirection = isRTL ? .rightToLeft : .natural
            style.alignment = isRTL ? .right : .left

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
            let isRTL = (userInterfaceLayoutDirection == .rightToLeft)
            let stepStyle = NSMutableParagraphStyle()
            stepStyle.minimumLineHeight = Self.stepLineHeight
            stepStyle.maximumLineHeight = Self.stepLineHeight
            stepStyle.lineBreakMode = .byTruncatingTail
            stepStyle.baseWritingDirection = isRTL ? .rightToLeft : .natural
            stepStyle.alignment = isRTL ? .right : .left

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

    public static func countUnclampedWrappedLines(
        text: String,
        width: CGFloat,
        font: NSFont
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
            with: NSSize(width: width, height: .greatestFiniteMagnitude),
            options: [.usesLineFragmentOrigin, .usesFontLeading],
            attributes: attrs
        )
        return max(1, Int(ceil(rect.height / bodyLineHeight)))
    }

    private static func countWrappedLines(
        text: String,
        width: CGFloat,
        font: NSFont,
        maxLines: Int
    ) -> Int {
        guard !text.isEmpty else { return 0 }
        let unclamped = countUnclampedWrappedLines(text: text, width: width, font: font)
        return max(1, min(maxLines, unclamped))
    }
}

/// Manages lifecycle, exact positioning (`8 pt` below pill), and 8 s auto-dismiss
/// (suspended during hover/focus, persistent on errors/running/speaking) for `ResponseCardPanel`.
@MainActor
public final class ResponseCardController {
    public static let gapBelowPill: CGFloat = 8
    public static let autoDismissDelaySeconds: TimeInterval = 8.0

    private var panel: ResponseCardPanel?
    var onPanelLayout: ((NSPanel) -> Void)?
    private var contentView: ResponseCardContentView?
    nonisolated(unsafe) private var dismissTimer: Timer?
    private var isHovered = false
    private var isAccessibilityFocused = false
    private var pendingAutoDismiss = false
    private var voiceNotice = false

    /// A retry retires its own guidance, not a newer answer or a pending approval.
    public func clearVoiceNotice() {
        if voiceNotice { hide(source: .directUI) }
    }
    private var lastText: String = ""
    private var lastStep: String?
    private var lastSpeaking: Bool = false

    public var isVisible: Bool {
        panel?.isVisible ?? false
    }

    public var currentFrame: NSRect? {
        panel?.frame
    }

    package var panelForPassThrough: NSPanel? {
        panel
    }

    public init() {}

    deinit {
        dismissTimer?.invalidate()
    }

    /// Displays or updates the Direct Response Card ONLY for `source == .directUI`.
    /// Any `agent_tool` call returns immediately with ZERO windows created and ZERO focus changes.
    ///
    /// - Parameter announce: When `false` (streaming deltas, `"Thinking…"`), VoiceOver does not
    ///   re-announce every incremental chunk; the final answer posts one clean announcement.
    public func display(
        source: InvocationSource,
        pillFrame: NSRect,
        text: String,
        step: String? = nil,
        speaking: Bool = false,
        persist: Bool = false,
        announce: Bool = true,
        voiceNotice: Bool = false
    ) {
        guard source == .directUI else { return }

        // D5: Never display an empty blank 352×44 pt card when both text and step are blank.
        let trimmedText = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedStep = step?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if trimmedText.isEmpty && trimmedStep.isEmpty {
            hide(source: source)
            return
        }

        self.voiceNotice = voiceNotice
        lastText = text
        lastStep = step
        lastSpeaking = speaking

        let cardFrame = Self.computeCardFrame(
            pillFrame: pillFrame,
            text: text,
            step: step,
            speaking: speaking
        )
        let resolvedStep = ResponseCardContentView.effectiveStepForDisplay(
            width: cardFrame.width,
            text: text,
            step: step,
            speaking: speaking
        )
        let effectivePersist = persist || resolvedStep.overflowed

        if panel == nil {
            let p = ResponseCardPanel(contentRect: cardFrame)
            p.setAccessibilityLabel(L10n.t("card.a11y_label"))
            let cv = ResponseCardContentView(frame: NSRect(origin: .zero, size: cardFrame.size))
            cv.autoresizingMask = [.width, .height]
            cv.onHoverChanged = { [weak self] hovering in
                self?.handleHoverChanged(hovering)
            }
            cv.onAccessibilityFocusChanged = { [weak self] focused in
                self?.handleAccessibilityFocusChanged(focused)
            }
            p.contentView = cv
            panel = p
            contentView = cv
        } else if panel?.frame != cardFrame {
            // Skip redundant WindowServer `setFrame` during in-place streaming updates of identical size.
            panel?.setFrame(cardFrame, display: true)
        }

        contentView?.configure(text: text, step: resolvedStep.step, speaking: speaking)
        if let panel { onPanelLayout?(panel) }
        // Non-key, non-main: NEVER steal focus on progress or completion!
        if panel?.isVisible != true {
            panel?.orderFrontRegardless()
        }

        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if announce, !trimmed.isEmpty, let cv = contentView {
            NSAccessibility.post(
                element: cv,
                notification: .announcementRequested,
                userInfo: [
                    .announcement: trimmed,
                    .priority: NSAccessibilityPriorityLevel.medium.rawValue,
                ]
            )
        }

        dismissTimer?.invalidate()
        dismissTimer = nil
        pendingAutoDismiss = !effectivePersist && !speaking && (resolvedStep.step?.isEmpty ?? true)
        if pendingAutoDismiss && !isDismissSuspended {
            scheduleDismissTimer()
        }
    }

    /// Repositions a visible card atomically beneath `pillFrame` (e.g. on display/work-area change
    /// or collapsing between `.full` 352×40 and `.compactMic` 40×40).
    public func reposition(relativeTo pillFrame: NSRect) {
        guard let panel, panel.isVisible else { return }
        let updated = Self.computeCardFrame(
            pillFrame: pillFrame,
            text: lastText,
            step: lastStep,
            speaking: lastSpeaking
        )
        if panel.frame != updated {
            panel.setFrame(updated, display: true)
            onPanelLayout?(panel)
        }
    }

    public func hide(source: InvocationSource) {
        guard source == .directUI else { return }
        dismissTimer?.invalidate()
        dismissTimer = nil
        pendingAutoDismiss = false
        voiceNotice = false
        panel?.orderOut(nil)
    }

    public static func computeCardFrame(
        pillFrame: NSRect,
        text: String,
        step: String?,
        speaking: Bool
    ) -> NSRect {
        let screen = NSScreen.screens.first(where: { $0.frame.intersects(pillFrame) }) ?? NSScreen.main
        let visibleFrame = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let scale = max(1.0, screen?.backingScaleFactor ?? 2.0)
        return computeCardFrame(
            pillFrame: pillFrame,
            visibleFrame: visibleFrame,
            backingScale: scale,
            text: text,
            step: step,
            speaking: speaking
        )
    }

    /// Pure geometry helper computing the Response Card frame centered 8 pt below EITHER the full
    /// `352×40` pill OR the `40×40` compact mic pill. Never collapses to `pillFrame.width`!
    public static func computeCardFrame(
        pillFrame: NSRect,
        visibleFrame: NSRect,
        backingScale: CGFloat,
        text: String,
        step: String?,
        speaking: Bool
    ) -> NSRect {
        let width = min(PillWindowController.nominalWidth, max(200, visibleFrame.width - 24))
        let height = ResponseCardContentView.computeHeight(
            width: width,
            text: text,
            step: step,
            speaking: speaking
        )
        let scale = max(1.0, backingScale)
        let rawX = pillFrame.midX - (width / 2.0)
        let minX = visibleFrame.minX + 12
        let maxX = max(minX, visibleFrame.maxX - 12 - width)
        let clampedX = min(max(rawX, minX), maxX)
        let alignedX = round(clampedX * scale) / scale

        var cardY = pillFrame.origin.y - Self.gapBelowPill - height
        let safeMinY = visibleFrame.minY + 8
        if cardY < safeMinY {
            cardY = safeMinY
        }
        let alignedY = round(cardY * scale) / scale
        return NSRect(
            x: alignedX,
            y: alignedY,
            width: width,
            height: height
        )
    }

    private var isDismissSuspended: Bool {
        isHovered
            || isAccessibilityFocused
            || (contentView?.isAccessibilityFocused() == true)
            || (panel?.isAccessibilityFocused() == true)
    }

    private func handleHoverChanged(_ hovering: Bool) {
        isHovered = hovering
        updateDismissSuspension()
    }

    private func handleAccessibilityFocusChanged(_ focused: Bool) {
        isAccessibilityFocused = focused
        updateDismissSuspension()
    }

    private func updateDismissSuspension() {
        if isDismissSuspended {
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
                guard let self else { return }
                if self.isDismissSuspended {
                    return
                }
                self.panel?.orderOut(nil)
                self.pendingAutoDismiss = false
            }
        }
    }
}
