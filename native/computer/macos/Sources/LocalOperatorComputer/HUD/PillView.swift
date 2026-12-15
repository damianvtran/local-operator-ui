import AppKit
import Foundation

/// Plain 32×32 icon button matching Native UX Spec §1:
/// - 16 pt SF Symbol
/// - Hover: primary ink at 8% behind glyph
/// - Pressed: primary ink at 14%
/// - Keyboard Tab focus: 2 pt inset focus ring in live color
public final class PillIconButton: NSButton {
    private var isHovered = false
    private var isPressedState = false
    private var trackingAreaRef: NSTrackingArea?
    private var symbolName: String = "mic.slash"
    private var symbolTint: NSColor = .white
    private var hoverColor: NSColor = NSColor.white.withAlphaComponent(0.08)
    private var pressedColor: NSColor = NSColor.white.withAlphaComponent(0.14)
    private var focusRingColor: NSColor = HUDPalette.hex(0x85DBFF)

    public override var isFlipped: Bool { true }
    public override var focusRingType: NSFocusRingType {
        get { .none } // Draw our exact 2 pt inset live-color ring below.
        set {}
    }

    public override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        isBordered = false
        title = ""
        bezelStyle = .regularSquare
        wantsLayer = true
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        isBordered = false
        wantsLayer = true
    }

    public func configure(
        symbol: String,
        tint: NSColor,
        tokens: HUDPalette.AppearanceTokens,
        accessibilityLabel: String,
        accessibilityValue: String? = nil
    ) {
        self.symbolName = symbol
        self.symbolTint = tint
        self.hoverColor = tokens.buttonHoverWash
        self.pressedColor = tokens.buttonPressedWash
        self.focusRingColor = tokens.liveInk
        setAccessibilityLabel(accessibilityLabel)
        if let accessibilityValue {
            setAccessibilityValue(accessibilityValue)
        }
        needsDisplay = true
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
        isHovered = true
        needsDisplay = true
    }

    public override func mouseExited(with event: NSEvent) {
        isHovered = false
        isPressedState = false
        needsDisplay = true
    }

    public override func mouseDown(with event: NSEvent) {
        isPressedState = true
        needsDisplay = true
        super.mouseDown(with: event)
        isPressedState = false
        needsDisplay = true
    }

    public override func keyDown(with event: NSEvent) {
        // Space toggles the focused mic / triggers button cleanly per spec §1.
        if event.keyCode == 49 { // Space
            performClick(self)
            return
        }
        super.keyDown(with: event)
    }

    public override func draw(_ dirtyRect: NSRect) {
        guard NSGraphicsContext.current != nil else { return }

        // Hover / pressed circular pill wash behind the 16pt glyph.
        if isPressedState || isHovered {
            let washRect = bounds.insetBy(dx: 2, dy: 2)
            let path = NSBezierPath(ovalIn: washRect)
            (isPressedState ? pressedColor : hoverColor).setFill()
            path.fill()
        }

        // 2 pt inset focus ring in live color when focused via Tab.
        if window?.firstResponder === self {
            let ringRect = bounds.insetBy(dx: 2, dy: 2)
            let ring = NSBezierPath(ovalIn: ringRect)
            ring.lineWidth = 2.0
            focusRingColor.setStroke()
            ring.stroke()
        }

        // Centered 16 pt SF Symbol with native palette tinting (no sourceAtop over opaque ground).
        let config = NSImage.SymbolConfiguration(pointSize: 16, weight: .regular)
            .applying(NSImage.SymbolConfiguration(paletteColors: [symbolTint]))
        if let img = NSImage(systemSymbolName: symbolName, accessibilityDescription: accessibilityLabel())?
            .withSymbolConfiguration(config)
        {
            let sz = img.size
            let drawRect = NSRect(
                x: round((bounds.width - sz.width) / 2.0),
                y: round((bounds.height - sz.height) / 2.0),
                width: sz.width,
                height: sz.height
            )
            img.draw(
                in: drawRect,
                from: .zero,
                operation: .sourceOver,
                fraction: 1.0,
                respectFlipped: true,
                hints: nil
            )
        }
    }
}

/// Vertically centered single-line NSTextFieldCell so 14 pt regular / 20 pt line height
/// sits cleanly centered inside the 32 pt input frame without any separate field background.
private final class CenteredPillTextFieldCell: NSTextFieldCell {
    override func drawingRect(forBounds rect: NSRect) -> NSRect {
        let base = super.drawingRect(forBounds: rect)
        let textHeight: CGFloat = 20.0
        let yOffset = max(0, floor((rect.height - textHeight) / 2.0))
        return NSRect(x: base.origin.x, y: rect.origin.y + yOffset, width: base.width, height: textHeight)
    }

    override func edit(
        withFrame rect: NSRect,
        in controlView: NSView,
        editor textObj: NSText,
        delegate: Any?,
        event: NSEvent?
    ) {
        super.edit(withFrame: drawingRect(forBounds: rect), in: controlView, editor: textObj, delegate: delegate, event: event)
    }

    override func select(
        withFrame rect: NSRect,
        in controlView: NSView,
        editor textObj: NSText,
        delegate: Any?,
        start selStart: Int,
        length selLength: Int
    ) {
        super.select(
            withFrame: drawingRect(forBounds: rect),
            in: controlView,
            editor: textObj,
            delegate: delegate,
            start: selStart,
            length: selLength
        )
    }
}

/// Exact `352 × 40` pill content row per Native UX Spec §1:
/// - Figure: `(12, 12) 16×16`
/// - Input: `(36, 4) 272×32` (contracts to `232×32` when Stop is visible; mark & mic never move)
/// - Stop (only during work/playback): `(276, 4) 32×32`
/// - Mic: `(316, 4) 32×32`
public final class PillRowView: NSView, NSTextFieldDelegate {
    public override var isFlipped: Bool { true }

    public var onSubmit: ((String) -> Void)?
    public var onToggleMic: (() -> Void)?
    public var onStop: (() -> Void)?
    public var onEscape: (() -> Void)?

    private let brandView = BrandMotifView(frame: .zero)
    public let inputField = NSTextField(frame: .zero)
    public let stopButton = PillIconButton(frame: .zero)
    public let micButton = PillIconButton(frame: .zero)

    private var micState: MicCaptureState = .off
    private var taskState: PillTaskState = .idle
    private var partialSpeechText: String?

    public override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        setupSubviews()
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        setupSubviews()
    }

    private func setupSubviews() {
        wantsLayer = true
        addSubview(brandView)

        inputField.cell = CenteredPillTextFieldCell(textCell: "")
        inputField.isBordered = false
        inputField.isBezeled = false
        inputField.drawsBackground = false
        inputField.focusRingType = .none
        inputField.font = NSFont.systemFont(ofSize: 14, weight: .regular)
        inputField.usesSingleLineMode = true
        inputField.lineBreakMode = .byClipping
        inputField.cell?.isScrollable = true
        inputField.cell?.wraps = false
        inputField.delegate = self
        inputField.setAccessibilityLabel("Instruction input")
        addSubview(inputField)

        stopButton.target = self
        stopButton.action = #selector(handleStopClick)
        stopButton.isHidden = true
        addSubview(stopButton)

        micButton.target = self
        micButton.action = #selector(handleMicClick)
        addSubview(micButton)

        // Tab order: field -> Stop (if visible) -> mic
        inputField.nextKeyView = micButton
        stopButton.nextKeyView = micButton
        micButton.nextKeyView = inputField

        applyState()
    }

    public override func layout() {
        super.layout()
        let w = bounds.width
        let showStop = !stopButton.isHidden
        // Exact local coordinates at W=352:
        // Figure: (12, 12) 16x16
        // Mic: (W-36, 4) = (316, 4) 32x32
        // Stop: (W-76, 4) = (276, 4) 32x32
        // Input: (36, 4) width = W - 80 (272) or W - 120 (232) when Stop is shown
        brandView.frame = NSRect(x: 12, y: 12, width: 16, height: 16)
        micButton.frame = NSRect(x: w - 36, y: 4, width: 32, height: 32)
        stopButton.frame = NSRect(x: w - 76, y: 4, width: 32, height: 32)
        let inputWidth = max(60, w - (showStop ? 120 : 80))
        inputField.frame = NSRect(x: 36, y: 4, width: inputWidth, height: 32)
    }

    public override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        applyState()
    }

    public func update(micState: MicCaptureState, taskState: PillTaskState, partialSpeech: String? = nil) {
        self.micState = micState
        self.taskState = taskState
        self.partialSpeechText = partialSpeech
        applyState()
    }

    public func clearDraftAfterAcceptance() {
        inputField.stringValue = ""
    }

    public func currentDraft() -> String {
        inputField.stringValue
    }

    public func applyState() {
        let tokens = HUDPalette.tokens(for: effectiveAppearance)

        // Determine Stop visibility and Tab chain.
        let showStop: Bool
        let stopLabel: String
        switch taskState {
        case .thinking:
            showStop = true
            stopLabel = "Stop task"
        case .speaking:
            showStop = true
            stopLabel = "Stop speaking"
        case .idle, .paused:
            showStop = false
            stopLabel = "Stop task"
        }
        stopButton.isHidden = !showStop
        inputField.nextKeyView = showStop ? stopButton : micButton

        // Figure opacity & tint per state table (§1):
        // Idle/off: primary 24%; Listening: live 36%; Speech detected: live 44%;
        // Thinking/acting: primary 38%; Speaking: primary 38%; Paused/interrupted: primary 24%.
        let figureColor: NSColor
        let figureOpacity: CGFloat
        switch micState {
        case .speechDetected:
            figureColor = tokens.liveInk
            figureOpacity = 0.44
        case .listening:
            switch taskState {
            case .thinking, .speaking:
                figureColor = tokens.primaryInk
                figureOpacity = 0.38
            case .idle, .paused:
                figureColor = tokens.liveInk
                figureOpacity = 0.36
            }
        case .off:
            switch taskState {
            case .thinking, .speaking:
                figureColor = tokens.primaryInk
                figureOpacity = 0.38
            case .idle, .paused:
                figureColor = tokens.primaryInk
                figureOpacity = 0.24
            }
        }
        brandView.configure(color: figureColor, opacity: figureOpacity)

        // Mic icon ALWAYS reflects truthful capture state (never repurposed to mean Stop).
        let micSymbol: String
        let micTint: NSColor
        let micAccessValue: String
        switch micState {
        case .off:
            micSymbol = "mic.slash"
            micTint = tokens.hintInk
            micAccessValue = "off"
        case .listening:
            micSymbol = "mic.fill"
            micTint = tokens.liveInk
            micAccessValue = "on, listening"
        case .speechDetected:
            micSymbol = "waveform"
            micTint = tokens.liveInk
            micAccessValue = "on, speech detected"
        }
        micButton.configure(
            symbol: micSymbol,
            tint: micTint,
            tokens: tokens,
            accessibilityLabel: "Continuous listening",
            accessibilityValue: micAccessValue
        )

        stopButton.configure(
            symbol: "stop.fill",
            tint: tokens.primaryInk,
            tokens: tokens,
            accessibilityLabel: stopLabel
        )

        // Input placeholder & text color (live partial shown ONLY in empty field, never replacing typed draft).
        inputField.textColor = tokens.primaryInk
        let placeholderText: String
        let placeholderColor: NSColor
        if case .speechDetected = micState, let partial = partialSpeechText, !partial.isEmpty {
            placeholderText = partial
            placeholderColor = tokens.primaryInk.withAlphaComponent(0.85)
        } else if case .thinking = taskState {
            placeholderText = "Steer this task…"
            placeholderColor = tokens.hintInk
        } else if case .speaking = taskState {
            placeholderText = "Steer this task…"
            placeholderColor = tokens.hintInk
        } else if case .listening = micState {
            placeholderText = "Listening…"
            placeholderColor = tokens.hintInk
        } else {
            placeholderText = "Ask or give an instruction…"
            placeholderColor = tokens.hintInk
        }

        inputField.placeholderAttributedString = NSAttributedString(
            string: placeholderText,
            attributes: [
                .font: NSFont.systemFont(ofSize: 14, weight: .regular),
                .foregroundColor: placeholderColor,
            ]
        )

        needsLayout = true
    }

    // MARK: - NSTextFieldDelegate (Enter / Esc respecting IME composition)

    public func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
        if commandSelector == #selector(NSResponder.insertNewline(_:)) {
            // Respect active IME composition; do not submit while composing CJK/dead-key text.
            if textView.hasMarkedText() {
                return false
            }
            let trimmed = inputField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                onSubmit?(trimmed)
            }
            return true
        }
        if commandSelector == #selector(NSResponder.cancelOperation(_:)) {
            onEscape?()
            return true
        }
        return false
    }

    @objc private func handleMicClick() {
        onToggleMic?()
    }

    @objc private func handleStopClick() {
        onStop?()
    }
}
