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
    public var currentSymbolName: String { symbolName }
    private var symbolTint: NSColor = .white
    private var hoverColor: NSColor = NSColor.white.withAlphaComponent(0.08)
    private var pressedColor: NSColor = NSColor.white.withAlphaComponent(0.14)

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

    // The HUD is intentionally nonactivating. The very first click while another
    // application is frontmost must operate the control, not just focus its panel.
    public override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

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
            HUDPalette.tokens(for: effectiveAppearance).liveInk.setStroke()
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

/// Editable, selectable single-line text field for the floating nonactivating pill.
/// Handles standard Edit key equivalents (`⌘C`, `⌘V`, `⌘X`, `⌘A`, `⌘Z`, `⇧⌘Z`) directly
/// so paste/copy/select-all work reliably inside an `LSUIElement` `.accessory` daemon
/// even without a visible menu bar.
public final class PillTextField: NSTextField {
    /// Fires immediately when the field attaches/detaches its field editor (including click focus
    /// before the first character is typed) so `PillRowView` can hide/restore the live waveform.
    public var onFocusStateChanged: (() -> Void)?
    /// Transiently `true` during synchronous `becomeFirstResponder` / `cell.select` / `cell.edit`
    /// notifications that run just before AppKit finishes assigning `window.firstResponder` to the
    /// field editor (when `currentEditor()` is still briefly `nil`).
    private var isActivatingEditor = false

    public var isEditingOrActivating: Bool {
        currentEditor() != nil || isActivatingEditor
    }

    fileprivate func notifyEditorActivating() {
        isActivatingEditor = true
        onFocusStateChanged?()
        isActivatingEditor = false
    }

    public override var acceptsFirstResponder: Bool {
        isEnabled && isEditable
    }

    public override func becomeFirstResponder() -> Bool {
        let accepted = super.becomeFirstResponder()
        if accepted {
            notifyEditorActivating()
        }
        return accepted
    }

    public override func textDidEndEditing(_ notification: Notification) {
        super.textDidEndEditing(notification)
        onFocusStateChanged?()
    }

    // Recolour the existing field editor, never resign it or reassign its string:
    // both the selected range and an in-progress IME composition belong to AppKit.
    fileprivate func tintEditor(_ editor: NSText?) {
        guard let editor = editor as? NSTextView else { return }
        let accent = HUDPalette.tokens(for: effectiveAppearance).accent
        editor.insertionPointColor = accent.ink
        var selection = editor.selectedTextAttributes
        selection[.backgroundColor] = accent.fill
        selection[.foregroundColor] = accent.onFill
        editor.selectedTextAttributes = selection
    }

    public override func performKeyEquivalent(with event: NSEvent) -> Bool {
        guard event.type == .keyDown else { return super.performKeyEquivalent(with: event) }
        let mods = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        guard mods == .command || mods == [.command, .shift] else {
            return super.performKeyEquivalent(with: event)
        }
        let key = event.charactersIgnoringModifiers?.lowercased() ?? ""
        switch (mods, key) {
        case (.command, "v"):
            return NSApp.sendAction(#selector(NSText.paste(_:)), to: nil, from: self)
        case (.command, "c"):
            return NSApp.sendAction(#selector(NSText.copy(_:)), to: nil, from: self)
        case (.command, "x"):
            return NSApp.sendAction(#selector(NSText.cut(_:)), to: nil, from: self)
        case (.command, "a"):
            return NSApp.sendAction(#selector(NSResponder.selectAll(_:)), to: nil, from: self)
        case (.command, "z"):
            return NSApp.sendAction(Selector(("undo:")), to: nil, from: self)
        case ([.command, .shift], "z"):
            return NSApp.sendAction(Selector(("redo:")), to: nil, from: self)
        default:
            return super.performKeyEquivalent(with: event)
        }
    }
}

/// Vertically centered single-line NSTextFieldCell so 14 pt regular / 20 pt line height
/// sits cleanly centered inside the 32 pt input frame without any separate field background.
///
/// NOTE: `NSTextFieldCell(textCell:)` defaults to label flags (`isEditable = false`,
/// `isSelectable = false`). We explicitly enable editing, selection, scrolling, and
/// first-responder field-editor attachment here so typing, paste, and IME work reliably.
private final class CenteredPillTextFieldCell: NSTextFieldCell {
    override init(textCell string: String) {
        super.init(textCell: string)
        configureEditableDefaults()
    }

    required init(coder: NSCoder) {
        super.init(coder: coder)
        configureEditableDefaults()
    }

    private func configureEditableDefaults() {
        isEditable = true
        isSelectable = true
        isEnabled = true
        isBordered = false
        isBezeled = false
        drawsBackground = false
        isScrollable = true
        wraps = false
        usesSingleLineMode = true
        lineBreakMode = .byClipping
        focusRingType = .none
    }

    private func centeredRect(forBounds rect: NSRect) -> NSRect {
        let base = super.drawingRect(forBounds: rect)
        let textHeight: CGFloat = 20.0
        let yOffset = max(0, floor((rect.height - textHeight) / 2.0))
        return NSRect(x: base.origin.x, y: rect.origin.y + yOffset, width: base.width, height: textHeight)
    }

    override func drawingRect(forBounds rect: NSRect) -> NSRect {
        centeredRect(forBounds: rect)
    }

    override func titleRect(forBounds rect: NSRect) -> NSRect {
        centeredRect(forBounds: rect)
    }

    /// D6: Draw empty-field placeholderAttributedString directly inside `drawingRect(forBounds:)`
    /// with `.truncatesLastVisibleLine` + `.byTruncatingTail` so long `"You: %@"` user lines
    /// always end with a crisp `…` ellipsis instead of hard mid-glyph clipping!
    override func drawInterior(withFrame cellFrame: NSRect, in controlView: NSView) {
        let isEditing = (controlView as? NSTextField)?.currentEditor() != nil
            && controlView.window?.firstResponder === (controlView as? NSTextField)?.currentEditor()
        if stringValue.isEmpty, !isEditing, let placeholder = placeholderAttributedString, placeholder.length > 0 {
            let drawRect = drawingRect(forBounds: cellFrame)
            let mutable = NSMutableAttributedString(attributedString: placeholder)
            let fullRange = NSRange(location: 0, length: mutable.length)
            let existingPara = (mutable.attribute(.paragraphStyle, at: 0, effectiveRange: nil) as? NSParagraphStyle)
                .map { $0.mutableCopy() as! NSMutableParagraphStyle }
                ?? NSMutableParagraphStyle()
            existingPara.lineBreakMode = .byTruncatingTail
            mutable.addAttribute(.paragraphStyle, value: existingPara, range: fullRange)
            mutable.draw(with: drawRect, options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine])
            return
        }
        super.drawInterior(withFrame: cellFrame, in: controlView)
    }

    override func edit(
        withFrame rect: NSRect,
        in controlView: NSView,
        editor textObj: NSText,
        delegate: Any?,
        event: NSEvent?
    ) {
        super.edit(withFrame: centeredRect(forBounds: rect), in: controlView, editor: textObj, delegate: delegate, event: event)
        if let pillField = controlView as? PillTextField {
            pillField.tintEditor(textObj)
            pillField.notifyEditorActivating()
        }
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
            withFrame: centeredRect(forBounds: rect),
            in: controlView,
            editor: textObj,
            delegate: delegate,
            start: selStart,
            length: selLength
        )
        if let pillField = controlView as? PillTextField {
            pillField.tintEditor(textObj)
            pillField.notifyEditorActivating()
        }
    }
}

/// Exact `352 × 40` pill content row per Native UX Spec §1 (Auto Layout leading/trailing for RTL):
/// - Figure: `(12, 12) 16×16`
/// - Input: `(36, 4) 232×32` (contracts to `192×32` during work/playback).
/// - Stop, mic and close: 32 pt targets at x = 236, 276 and 316, mirrored for RTL.
public final class PillRowView: NSView, NSTextFieldDelegate {
    public override var isFlipped: Bool { true }

    public var onSubmit: ((String) -> Void)?
    public var onDraftEdited: (() -> Void)?
    public var onToggleMic: (() -> Void)?
    public var onStop: (() -> Void)?
    public var onEscape: (() -> Void)?
    public var onExpandFromCompact: (() -> Void)?
    public var onDismissFromCompact: (() -> Void)?

    private let brandView = BrandMotifView(frame: .zero)
    public let waveformView = PillWaveformView(frame: .zero)
    public let inputField = PillTextField(frame: .zero)
    public let stopButton = PillIconButton(frame: .zero)
    public let micButton = PillIconButton(frame: .zero)
    public let closeButton = PillIconButton(frame: .zero)
    private var micTrailing: NSLayoutConstraint?

    private var fullModeConstraints: [NSLayoutConstraint] = []
    private var inputTrailingToMic: NSLayoutConstraint?
    private var inputTrailingToStop: NSLayoutConstraint?

    private var isCompactMicMode: Bool = false
    private var micState: MicCaptureState = .off
    private var taskState: PillTaskState = .idle
    private var partialSpeechText: String?
    /// Distinct finalized user instruction shown solely in the empty input field as `"You: %@"`
    /// (typed drafts always take precedence; never clobbered by generic `update()` pushes).
    private var finalizedUserLine: String?
    private var liveCue: PillLiveCue?
    package var currentLiveCueForTesting: PillLiveCue? { liveCue }
    private var isSendingDraft: Bool = false

    public override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        setupSubviews()
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        setupSubviews()
    }

    private func setupSubviews() {
        observeComputerAccent(#selector(refreshAccent))
        wantsLayer = true

        brandView.translatesAutoresizingMaskIntoConstraints = false
        addSubview(brandView)

        let editableCell = CenteredPillTextFieldCell(textCell: "")
        inputField.cell = editableCell
        inputField.isEditable = true
        inputField.isSelectable = true
        inputField.isEnabled = true
        inputField.isBordered = false
        inputField.isBezeled = false
        inputField.drawsBackground = false
        inputField.focusRingType = .none
        inputField.alignment = .natural
        inputField.font = NSFont.systemFont(ofSize: 14, weight: .regular)
        inputField.usesSingleLineMode = true
        inputField.lineBreakMode = .byClipping
        inputField.cell?.isScrollable = true
        inputField.cell?.wraps = false
        inputField.delegate = self
        inputField.onFocusStateChanged = { [weak self] in
            self?.applyState()
        }
        inputField.translatesAutoresizingMaskIntoConstraints = false
        inputField.setAccessibilityLabel(L10n.t("pill.input.a11y_label"))
        addSubview(inputField)

        // Placed below transparent `inputField` so clicking anywhere on the waveform lane
        // naturally hits `inputField` and focuses it for typing.
        waveformView.translatesAutoresizingMaskIntoConstraints = false
        waveformView.isHidden = true
        addSubview(waveformView, positioned: .below, relativeTo: inputField)

        stopButton.target = self
        stopButton.action = #selector(handleStopClick)
        stopButton.isHidden = true
        stopButton.translatesAutoresizingMaskIntoConstraints = false
        addSubview(stopButton)

        micButton.target = self
        micButton.action = #selector(handleMicClick)
        micButton.translatesAutoresizingMaskIntoConstraints = false
        addSubview(micButton)

        closeButton.target = self
        closeButton.action = #selector(handleCloseClick)
        closeButton.translatesAutoresizingMaskIntoConstraints = false
        addSubview(closeButton)

        // Leading/trailing Auto Layout constraints preserve exact 352×40 LTR pixel coordinates
        // while mirroring automatically under RTL locales (e.g. Urdu).
        // In 40×40 compact mic mode, only `micButton`'s 4pt inset constraints remain active so
        // `micButton` sits at exact `(4, 4) 32×32` with zero Auto Layout conflicts.
        let toMic = inputField.trailingAnchor.constraint(equalTo: micButton.leadingAnchor, constant: -8)
        let toStop = inputField.trailingAnchor.constraint(equalTo: stopButton.leadingAnchor, constant: -8)
        self.inputTrailingToMic = toMic
        self.inputTrailingToStop = toStop

        let fullConstraints: [NSLayoutConstraint] = [
            closeButton.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -4),
            closeButton.topAnchor.constraint(equalTo: topAnchor, constant: 4),
            closeButton.widthAnchor.constraint(equalToConstant: 32),
            closeButton.heightAnchor.constraint(equalToConstant: 32),

            brandView.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 12),
            brandView.topAnchor.constraint(equalTo: topAnchor, constant: 12),
            brandView.widthAnchor.constraint(equalToConstant: 16),
            brandView.heightAnchor.constraint(equalToConstant: 16),

            stopButton.trailingAnchor.constraint(equalTo: micButton.leadingAnchor, constant: -8),
            stopButton.topAnchor.constraint(equalTo: topAnchor, constant: 4),
            stopButton.widthAnchor.constraint(equalToConstant: 32),
            stopButton.heightAnchor.constraint(equalToConstant: 32),

            inputField.leadingAnchor.constraint(equalTo: brandView.trailingAnchor, constant: 8),
            inputField.topAnchor.constraint(equalTo: topAnchor, constant: 4),
            inputField.heightAnchor.constraint(equalToConstant: 32),

            waveformView.leadingAnchor.constraint(equalTo: inputField.leadingAnchor),
            waveformView.trailingAnchor.constraint(equalTo: inputField.trailingAnchor),
            waveformView.topAnchor.constraint(equalTo: inputField.topAnchor),
            waveformView.bottomAnchor.constraint(equalTo: inputField.bottomAnchor),
        ]
        self.fullModeConstraints = fullConstraints

        let trailing = micButton.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -44)
        micTrailing = trailing
        NSLayoutConstraint.activate([
            trailing,
            micButton.topAnchor.constraint(equalTo: topAnchor, constant: 4),
            micButton.widthAnchor.constraint(equalToConstant: 32),
            micButton.heightAnchor.constraint(equalToConstant: 32),
        ] + fullConstraints + [toMic])

        // Tab order: field -> Stop (if visible) -> mic -> close
        inputField.nextKeyView = micButton
        stopButton.nextKeyView = micButton
        micButton.nextKeyView = closeButton
        closeButton.nextKeyView = inputField

        applyState()
    }

    public override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        applyState()
        waveformView.needsDisplay = true
        inputField.tintEditor(inputField.currentEditor())
    }

    /// True whenever the full-width listening waveform owns the input lane instead of placeholder copy.
    /// `.verifying` keeps the waveform mounted in processing mode rather than swapping to literal status text.
    public var showsWaveform: Bool {
        guard !isCompactMicMode else { return false }
        guard micState == .listening || micState == .speechDetected else { return false }
        guard liveCue == nil || liveCue == .verifying else { return false }
        guard taskState == .idle || taskState == .paused else { return false }
        guard !isSendingDraft else { return false }
        guard (partialSpeechText ?? "").isEmpty else { return false }
        guard (finalizedUserLine ?? "").isEmpty else { return false }
        guard inputField.stringValue.isEmpty else { return false }
        guard !inputField.isEditingOrActivating else { return false }
        return true
    }

    /// Resigns `inputField`'s field editor when entering voice listening with an empty draft so
    /// clicking the mic button after summoning via `⌥Space` immediately reveals the live waveform.
    public func resignEmptyInputFocusForVoice() {
        guard inputField.stringValue.isEmpty else { return }
        if inputField.currentEditor() != nil {
            window?.makeFirstResponder(nil)
        }
        applyState()
    }

    public func stopWaveformAnimation() {
        waveformView.configure(active: false, verifiedSpeech: false, processing: false)
    }

    public func refreshAccessibilityMotion() {
        waveformView.refreshAccessibilityMotion()
        applyState()
    }

    public func update(
        micState: MicCaptureState,
        taskState: PillTaskState,
        partialSpeech: String? = nil,
        liveCue: PillLiveCue? = nil
    ) {
        self.micState = micState
        self.taskState = taskState
        self.partialSpeechText = partialSpeech
        // A live cue describes an open microphone; with the mic off/muted it would be a lie.
        // Preserve `.verifying` across `.speechDetected` so parallel follow-up speech blends
        // live amplitude on top of the processing waveform motif, while `.retry`/`.reconnecting`
        // still clear immediately when new speech begins.
        let micOpen = (micState == .listening || micState == .speechDetected)
        let allowsCue = !taskState.isWorking && (liveCue == .verifying ? micOpen : micState == .listening)
        self.liveCue = allowsCue ? liveCue : nil
        applyState()
    }

    /// Sets or clears the finalized spoken user line shown ONLY when the input field is empty.
    /// Generic `update(...)` pushes never overwrite this value; callers clear it on settle/new turn.
    public func setFinalizedUserLine(_ line: String?) {
        let trimmed = line?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.finalizedUserLine = (trimmed?.isEmpty == false) ? trimmed : nil
        applyState()
    }

    /// Switches between full `352×40` pill row and `40×40` compact mic pill (reusing `micButton` at `(4, 4)`).
    public func setCompactMicMode(_ compact: Bool) {
        guard isCompactMicMode != compact else {
            applyState()
            return
        }
        isCompactMicMode = compact
        applyState()
    }

    public var isCompactMode: Bool { isCompactMicMode }

    public override func menu(for event: NSEvent) -> NSMenu? {
        guard isCompactMicMode else { return super.menu(for: event) }
        return buildCompactContextMenu()
    }

    private func buildCompactContextMenu() -> NSMenu {
        let menu = NSMenu()
        let expandItem = NSMenuItem(
            title: L10n.t("pill.compact.menu_expand"),
            action: #selector(handleExpandFromCompactMenu),
            keyEquivalent: ""
        )
        expandItem.target = self
        menu.addItem(expandItem)
        let dismissItem = NSMenuItem(
            title: L10n.t("pill.compact.menu_dismiss"),
            action: #selector(handleDismissFromCompactMenu),
            keyEquivalent: ""
        )
        dismissItem.target = self
        menu.addItem(dismissItem)
        return menu
    }

    @objc private func handleExpandFromCompactMenu() {
        onExpandFromCompact?()
    }

    @objc private func handleDismissFromCompactMenu() {
        onDismissFromCompact?()
    }

    /// Marks draft as in-flight awaiting `/direct/ack` without wiping user text.
    public func setSendingDraft(_ sending: Bool) {
        self.isSendingDraft = sending
        inputField.alphaValue = sending ? 0.72 : 1.0
        applyState()
    }

    public func clearDraftAfterAcceptance() {
        isSendingDraft = false
        inputField.alphaValue = 1.0
        inputField.stringValue = ""
        applyState()
    }

    /// Restores an editable draft when `/direct/ack` reports `accepted: false`.
    public func restoreDraftAfterRejection(_ draft: String) {
        isSendingDraft = false
        inputField.alphaValue = 1.0
        if inputField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            inputField.stringValue = draft
        }
        inputField.isEditable = true
        inputField.isSelectable = true
        inputField.isEnabled = true
        applyState()
    }

    public func currentDraft() -> String {
        inputField.stringValue
    }

    public func applyState() {
        let tokens = HUDPalette.tokens(for: effectiveAppearance)

        closeButton.isHidden = isCompactMicMode
        micTrailing?.constant = isCompactMicMode ? -4 : -44
        if isCompactMicMode {
            // 40×40 compact mic: hide brand/input/stop and deactivate full-row constraints so
            // `micButton` sits at exact `(4, 4) 32×32` without Auto Layout constraint tension.
            inputTrailingToMic?.isActive = false
            inputTrailingToStop?.isActive = false
            NSLayoutConstraint.deactivate(fullModeConstraints)
            brandView.isHidden = true
            inputField.isHidden = true
            waveformView.configure(active: false, verifiedSpeech: false, processing: false)
            waveformView.isHidden = true
            stopButton.isHidden = true
            micButton.menu = buildCompactContextMenu()
        } else {
            micButton.menu = nil
            brandView.isHidden = false
            inputField.isHidden = false
            NSLayoutConstraint.activate(fullModeConstraints)

            // Determine Stop visibility and Tab chain.
            let showStop = taskState.isWorking
            stopButton.isHidden = !showStop
            let inactive = showStop ? inputTrailingToMic : inputTrailingToStop
            let active = showStop ? inputTrailingToStop : inputTrailingToMic
            inactive?.isActive = false
            active?.isActive = true
            inputField.nextKeyView = showStop ? stopButton : micButton
        }

        updateIcons(tokens)
        updateInput(tokens)
        needsLayout = true
    }

    @objc private func refreshAccent(_ note: Notification) {
        updateIcons(HUDPalette.tokens(for: effectiveAppearance))
        waveformView.needsDisplay = true
        inputField.tintEditor(inputField.currentEditor())
    }

    private func updateIcons(_ tokens: HUDPalette.AppearanceTokens) {
        // Figure opacity & tint per state table (§1):
        // Idle/off: primary 24%; Listening: live 36%; Speech detected: live 44%;
        // Thinking/acting: primary 38%; Speaking: primary 38%; Paused/interrupted: primary 24%.
        let figureColor: NSColor
        let figureOpacity: CGFloat
        switch micState {
        case .speechDetected:
            figureColor = tokens.liveInk
            figureOpacity = 0.44
        case .listening where liveCue == .reconnecting:
            // Not live while upstream is reconnecting: drop to the resting ink so the Pill does
            // not claim it is hearing the user (thinking/speaking keep their own 38%).
            figureColor = tokens.primaryInk
            switch taskState {
            case .thinking, .speaking: figureOpacity = 0.38
            case .idle, .paused: figureOpacity = 0.24
            }
        case .listening:
            switch taskState {
            case .thinking, .speaking:
                figureColor = tokens.primaryInk
                figureOpacity = 0.38
            case .idle, .paused:
                figureColor = tokens.liveInk
                figureOpacity = 0.36
            }
        case .off, .muted, .starting:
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
        case .starting:
            micSymbol = "mic.slash"
            micTint = tokens.hintInk
            micAccessValue = L10n.t("pill.mic.a11y_starting")
        case .off:
            micSymbol = "mic.slash"
            micTint = tokens.hintInk
            micAccessValue = L10n.t("pill.mic.a11y_off")
        case .muted:
            micSymbol = "mic.slash"
            micTint = tokens.hintInk
            micAccessValue = L10n.t("pill.mic.a11y_muted")
        case .listening where liveCue == .reconnecting:
            // Still `mic.fill` because the microphone really is open; only the live colour goes.
            micSymbol = "mic.fill"
            micTint = tokens.hintInk
            micAccessValue = L10n.t("pill.mic.a11y_reconnecting")
        case .listening where liveCue == .verifying:
            micSymbol = "mic.fill"
            micTint = tokens.liveInk
            micAccessValue = L10n.t("pill.mic.a11y_verifying")
        case .listening:
            micSymbol = "mic.fill"
            micTint = tokens.liveInk
            micAccessValue = isCompactMicMode
                ? L10n.t("pill.mic.a11y_continuous")
                : L10n.t("pill.mic.a11y_listening")
        case .speechDetected:
            // Keep `mic.fill` on the right button so it never duplicates the live full-width waveform bar.
            micSymbol = "mic.fill"
            micTint = tokens.liveInk
            micAccessValue = L10n.t("pill.mic.a11y_speech")
        }
        micButton.configure(
            symbol: micSymbol,
            tint: micTint,
            tokens: tokens,
            accessibilityLabel: L10n.t("pill.mic.a11y_label"),
            accessibilityValue: micAccessValue
        )

        closeButton.configure(
            symbol: "xmark", tint: tokens.hintInk, tokens: tokens,
            accessibilityLabel: L10n.t("pill.close")
        )
        closeButton.toolTip = L10n.t("pill.close")
        stopButton.configure(
            symbol: "stop.fill",
            tint: tokens.primaryInk,
            tokens: tokens,
            accessibilityLabel: taskState == .speaking ? L10n.t("pill.stop.speaking") : L10n.t("pill.stop.task")
        )
    }

    private func updateInput(_ tokens: HUDPalette.AppearanceTokens) {
        // Input placeholder & text color (live partial shown ONLY in empty field, never replacing typed draft).
        inputField.textColor = tokens.primaryInk

        let isRTL = (userInterfaceLayoutDirection == .rightToLeft)
        inputField.alignment = isRTL ? .right : .left
        waveformView.userInterfaceLayoutDirection = userInterfaceLayoutDirection

        if showsWaveform {
            waveformView.isHidden = false
            waveformView.configure(
                active: true,
                verifiedSpeech: micState == .speechDetected,
                processing: liveCue == .verifying
            )
            inputField.placeholderAttributedString = nil
            inputField.setAccessibilityLabel(L10n.t("pill.input.a11y_label"))
            return
        }

        waveformView.configure(active: false, verifiedSpeech: false, processing: false)
        waveformView.isHidden = true

        let placeholderText: String
        let placeholderColor: NSColor
        if let partial = partialSpeechText, !partial.isEmpty,
           (micState == .speechDetected || micState == .listening)
        {
            placeholderText = partial
            placeholderColor = tokens.primaryInk.withAlphaComponent(0.85)
            inputField.setAccessibilityLabel(L10n.t("pill.input.a11y_label"))
        } else if let userLine = finalizedUserLine, !userLine.isEmpty {
            // Finalized admitted spoken words rendered ONLY in the empty field (typed drafts always win!).
            placeholderText = L10n.f("pill.placeholder.user", userLine)
            placeholderColor = tokens.primaryInk.withAlphaComponent(0.82)
            inputField.setAccessibilityLabel(L10n.f("pill.input.a11y_user", userLine))
        } else if isSendingDraft {
            placeholderText = L10n.t("pill.placeholder.sending")
            placeholderColor = tokens.hintInk
            inputField.setAccessibilityLabel(L10n.t("pill.input.a11y_label"))
        } else if case .thinking = taskState {
            placeholderText = L10n.t("pill.placeholder.steer")
            placeholderColor = tokens.hintInk
            inputField.setAccessibilityLabel(L10n.t("pill.input.a11y_label"))
        } else if case .speaking = taskState {
            placeholderText = L10n.t("pill.placeholder.steer")
            placeholderColor = tokens.hintInk
            inputField.setAccessibilityLabel(L10n.t("pill.input.a11y_label"))
        } else if micState == .starting {
            placeholderText = L10n.t("pill.placeholder.starting")
            placeholderColor = tokens.hintInk
            inputField.setAccessibilityLabel(L10n.t("pill.input.a11y_label"))
        } else if micState == .listening, liveCue == .retry {
            placeholderText = L10n.t("pill.placeholder.retry")
            placeholderColor = tokens.hintInk
            inputField.setAccessibilityLabel(placeholderText)
        } else if micState == .listening, liveCue == .reconnecting {
            placeholderText = L10n.t("pill.placeholder.reconnecting")
            placeholderColor = tokens.hintInk
            inputField.setAccessibilityLabel(L10n.t("pill.input.a11y_label"))
        } else if micState == .listening || micState == .speechDetected {
            // Speech with no partial text is the normal case in Voice Lock live mode, which never
            // shows unverified words. `.verifying` renders the processing waveform motif instead of
            // literal "Checking your voice…" text, so when the input field is focused for typing it
            // stays on the calm listening hint.
            placeholderText = L10n.t("pill.placeholder.listening")
            placeholderColor = tokens.hintInk
            inputField.setAccessibilityLabel(L10n.t("pill.input.a11y_label"))
        } else {
            placeholderText = L10n.t("pill.placeholder.idle")
            placeholderColor = tokens.hintInk
            inputField.setAccessibilityLabel(L10n.t("pill.input.a11y_label"))
        }

        let para = NSMutableParagraphStyle()
        para.alignment = isRTL ? .right : .left
        para.baseWritingDirection = isRTL ? .rightToLeft : .leftToRight
        para.lineBreakMode = .byTruncatingTail
        inputField.placeholderAttributedString = NSAttributedString(
            string: placeholderText,
            attributes: [
                .font: NSFont.systemFont(ofSize: 14, weight: .regular),
                .foregroundColor: placeholderColor,
                .paragraphStyle: para,
            ]
        )
    }

    // MARK: - NSTextFieldDelegate (Enter / Esc respecting IME composition & waveform focus sync)

    public func controlTextDidBeginEditing(_ obj: Notification) {
        applyState()
    }

    public func controlTextDidChange(_ obj: Notification) {
        // Focus alone is not a mode selection: the shortcut focuses an empty field.
        onDraftEdited?()
        applyState()
    }

    public func controlTextDidEndEditing(_ obj: Notification) {
        applyState()
    }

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
        if micState == .off || micState == .muted {
            resignEmptyInputFocusForVoice()
        }
        onToggleMic?()
    }

    @objc private func handleCloseClick() {
        onEscape?()
    }

    @objc private func handleStopClick() {
        onStop?()
    }
}
