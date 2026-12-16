import AppKit
import Foundation

/// Onboarding step modeled in `SystemSettingsAccessoryWindow`.
public enum OnboardingStep: String, Codable, Equatable, Sendable {
    case accessibility
    case screenRecording = "screen_recording"
    case microphone
}

public enum OnboardingStepDisplayState: Equatable, Sendable {
    case pending(statusHint: String?)
    case granted
    case restartingForTCC
    case stillOffAfterRestart
    case denied
}

/// High-contrast primary button whose darkened teal gradient (`#00526B` → `#003E52`)
/// guarantees `>= 8.5:1` white-text contrast even at the top edge (far above WCAG AA `4.5:1`
/// and the `>= 5.5:1` remediation target), avoiding AppKit's bright accent upper highlight.
public final class OnboardingActionButton: NSButton {
    public enum Style {
        case primary
        case secondary
    }

    public var visualStyle: Style = .secondary {
        didSet { needsDisplay = true }
    }

    private var isHovered = false
    private var isPressedState = false
    private var trackingAreaRef: NSTrackingArea?

    public override var isFlipped: Bool { true }
    public override var focusRingType: NSFocusRingType {
        get { .none }
        set {}
    }

    public override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        commonInit()
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        commonInit()
    }

    private func commonInit() {
        isBordered = false
        bezelStyle = .regularSquare
        wantsLayer = true
        font = NSFont.systemFont(ofSize: 13, weight: .medium)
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
        guard isEnabled else { return }
        isPressedState = true
        needsDisplay = true
        super.mouseDown(with: event)
        isPressedState = false
        needsDisplay = true
    }

    public override func draw(_ dirtyRect: NSRect) {
        guard NSGraphicsContext.current != nil else { return }
        let tokens = HUDPalette.tokens(for: effectiveAppearance)
        let radius: CGFloat = 8
        let rect = bounds.insetBy(dx: 0.5, dy: 0.5)
        let path = NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius)

        let textColor: NSColor
        switch visualStyle {
        case .primary:
            // Darkened upper/lower gradient: `#00526B` (top) -> `#003E52` (bottom).
            // Luminance of `#00526B` is ~0.071 -> white text contrast ratio ~8.6:1 (>= 5.5:1).
            let topHex: UInt32
            let botHex: UInt32
            if !isEnabled {
                topHex = 0x2A3D45
                botHex = 0x22323A
            } else if isPressedState {
                topHex = 0x004156
                botHex = 0x003040
            } else if isHovered {
                topHex = 0x005C78
                botHex = 0x00465C
            } else {
                topHex = 0x00526B
                botHex = 0x003E52
            }
            if let gradient = NSGradient(starting: HUDPalette.hex(topHex), ending: HUDPalette.hex(botHex)) {
                gradient.draw(in: path, angle: 90)
            } else {
                HUDPalette.hex(topHex).setFill()
                path.fill()
            }
            HUDPalette.hex(0xFFFFFF, alpha: 0.14).setStroke()
            path.lineWidth = 0.5
            path.stroke()
            textColor = HUDPalette.hex(0xFFFFFF, alpha: isEnabled ? 1.0 : 0.65)

        case .secondary:
            let fill: NSColor
            if !isEnabled {
                fill = tokens.primaryInk.withAlphaComponent(0.05)
            } else if isPressedState {
                fill = tokens.primaryInk.withAlphaComponent(0.16)
            } else if isHovered {
                fill = tokens.primaryInk.withAlphaComponent(0.12)
            } else {
                fill = tokens.primaryInk.withAlphaComponent(0.08)
            }
            fill.setFill()
            path.fill()
            tokens.primaryInk.withAlphaComponent(tokens.isDark ? 0.14 : 0.12).setStroke()
            path.lineWidth = 0.5
            path.stroke()
            textColor = tokens.primaryInk.withAlphaComponent(isEnabled ? 1.0 : 0.55)
        }

        // Focus ring when focused via keyboard Tab.
        if window?.firstResponder === self {
            let ring = NSBezierPath(roundedRect: bounds.insetBy(dx: 1.5, dy: 1.5), xRadius: radius, yRadius: radius)
            ring.lineWidth = 2.0
            tokens.liveInk.setStroke()
            ring.stroke()
        }

        let para = NSMutableParagraphStyle()
        para.alignment = .center
        para.lineBreakMode = .byTruncatingTail
        let labelFont = NSFont.systemFont(ofSize: 13, weight: visualStyle == .primary ? .semibold : .medium)
        let attrs: [NSAttributedString.Key: Any] = [
            .font: labelFont,
            .foregroundColor: textColor,
            .paragraphStyle: para,
        ]
        let textH: CGFloat = 17
        let drawRect = NSRect(
            x: 8,
            y: round((bounds.height - textH) / 2.0),
            width: max(20, bounds.width - 16),
            height: textH
        )
        (title as NSString).draw(in: drawRect, withAttributes: attrs)
    }
}

/// Floating nonactivating `NSPanel` (`304 × 244`, radius `16`, padding `16`) docked beside System Settings
/// or shown as a movable standalone/detached setup card (`isMovableByWindowBackground = true` when detached).
public final class SystemSettingsAccessoryPanel: NSPanel {
    public override var canBecomeKey: Bool { true }
    public override var canBecomeMain: Bool { false }

    public var onEscape: (() -> Void)?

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
        isMovable = true
        isMovableByWindowBackground = true
        hidesOnDeactivate = false
        collectionBehavior = [.fullScreenAuxiliary, .moveToActiveSpace]
    }

    public func setDetachedMovable(_ movable: Bool) {
        isMovable = movable
        isMovableByWindowBackground = movable
    }

    public override func cancelOperation(_ sender: Any?) {
        onEscape?()
    }
}

/// Content stack view for `SystemSettingsAccessoryWindow` matching Native UX Spec §3 verbatim,
/// built with Auto Layout (`leadingAnchor`/`trailingAnchor`) for full RTL (`ur`) mirroring,
/// localized strings (`L10n`), and WCAG AA/AAA high-contrast primary button (`OnboardingActionButton`).
public final class SystemSettingsAccessoryContentView: NSView {
    public static let nominalWidth: CGFloat = 304
    public static let nominalHeight: CGFloat = 244
    public static let cornerRadius: CGFloat = 16
    public static let padding: CGFloat = 16
    public static let contentWidth: CGFloat = 272

    public override var isFlipped: Bool { true }

    public var onShowInFinder: (() -> Void)?
    public var onSecondaryAction: (() -> Void)?
    public var onPrimaryAction: (() -> Void)?
    public var onRestartCompanion: (() -> Void)?
    public var onReopenSettings: (() -> Void)?
    public var onFinishAccessibilityOnly: (() -> Void)?
    public var onDropRejected: (() -> Void)?

    private let titleLabel = NSTextField(labelWithString: "")
    private let bodyLabel = NSTextField(wrappingLabelWithString: "")
    public let dragTile = DraggableApplicationView(frame: .zero)
    private let micRequestButton = OnboardingActionButton(frame: .zero)
    private let statusIconView = NSImageView(frame: .zero)
    private let statusLabel = NSTextField(wrappingLabelWithString: "")
    public let leadingButton = OnboardingActionButton(frame: .zero)
    public let trailingButton = OnboardingActionButton(frame: .zero)

    private var bodyHeightConstraint: NSLayoutConstraint?
    private var statusHeightConstraint: NSLayoutConstraint?
    private var statusLabelLeadingWithIcon: NSLayoutConstraint?
    private var statusLabelLeadingNoIcon: NSLayoutConstraint?
    private var trailingFullWidthLeading: NSLayoutConstraint?
    private var trailingSplitLeading: NSLayoutConstraint?
    private var leadingWidthConstraint: NSLayoutConstraint?

    private var currentStep: OnboardingStep = .accessibility
    private var currentState: OnboardingStepDisplayState = .pending(statusHint: nil)
    private var hasAnnouncedGrant = false

    public override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        setupViews()
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        wantsLayer = true
        setupViews()
    }

    private func setupViews() {
        titleLabel.translatesAutoresizingMaskIntoConstraints = false
        titleLabel.font = NSFont.systemFont(ofSize: 15, weight: .semibold)
        titleLabel.lineBreakMode = .byTruncatingTail
        titleLabel.maximumNumberOfLines = 1
        titleLabel.alignment = .natural
        addSubview(titleLabel)

        bodyLabel.translatesAutoresizingMaskIntoConstraints = false
        bodyLabel.font = NSFont.systemFont(ofSize: 13, weight: .regular)
        bodyLabel.maximumNumberOfLines = 3
        bodyLabel.lineBreakMode = .byWordWrapping
        bodyLabel.alignment = .natural
        addSubview(bodyLabel)

        dragTile.translatesAutoresizingMaskIntoConstraints = false
        dragTile.onDropRejected = { [weak self] in
            self?.onDropRejected?()
        }
        dragTile.onRevealInFinder = { [weak self] in
            self?.onShowInFinder?()
        }
        addSubview(dragTile)

        micRequestButton.translatesAutoresizingMaskIntoConstraints = false
        micRequestButton.visualStyle = .primary
        micRequestButton.target = self
        micRequestButton.action = #selector(handlePrimaryButton)
        micRequestButton.isHidden = true
        addSubview(micRequestButton)

        statusIconView.translatesAutoresizingMaskIntoConstraints = false
        statusIconView.imageScaling = .scaleProportionallyDown
        statusIconView.isHidden = true
        addSubview(statusIconView)

        statusLabel.translatesAutoresizingMaskIntoConstraints = false
        statusLabel.font = NSFont.systemFont(ofSize: 12, weight: .regular)
        statusLabel.lineBreakMode = .byWordWrapping
        statusLabel.maximumNumberOfLines = 2
        statusLabel.alignment = .natural
        addSubview(statusLabel)

        leadingButton.translatesAutoresizingMaskIntoConstraints = false
        leadingButton.visualStyle = .secondary
        leadingButton.target = self
        leadingButton.action = #selector(handleLeadingButton)
        addSubview(leadingButton)

        trailingButton.translatesAutoresizingMaskIntoConstraints = false
        trailingButton.visualStyle = .secondary
        trailingButton.target = self
        trailingButton.action = #selector(handleTrailingButton)
        addSubview(trailingButton)

        let bodyH = bodyLabel.heightAnchor.constraint(equalToConstant: 36)
        let statusH = statusLabel.heightAnchor.constraint(equalToConstant: 16)
        let statusWithIcon = statusLabel.leadingAnchor.constraint(equalTo: statusIconView.trailingAnchor, constant: 4)
        let statusNoIcon = statusLabel.leadingAnchor.constraint(equalTo: leadingAnchor, constant: Self.padding)
        let trailingFull = trailingButton.leadingAnchor.constraint(equalTo: leadingAnchor, constant: Self.padding)
        let trailingSplit = trailingButton.leadingAnchor.constraint(equalTo: leadingButton.trailingAnchor, constant: 8)
        let leadingW = leadingButton.widthAnchor.constraint(equalToConstant: 148)

        bodyHeightConstraint = bodyH
        statusHeightConstraint = statusH
        statusLabelLeadingWithIcon = statusWithIcon
        statusLabelLeadingNoIcon = statusNoIcon
        trailingFullWidthLeading = trailingFull
        trailingSplitLeading = trailingSplit
        leadingWidthConstraint = leadingW

        NSLayoutConstraint.activate([
            // 1. Title: y = 16, h = 24
            titleLabel.leadingAnchor.constraint(equalTo: leadingAnchor, constant: Self.padding),
            titleLabel.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -Self.padding),
            titleLabel.topAnchor.constraint(equalTo: topAnchor, constant: 16),
            titleLabel.heightAnchor.constraint(equalToConstant: 24),

            // 2. Body: y = 48 (8 pt below title), h >= 36
            bodyLabel.leadingAnchor.constraint(equalTo: leadingAnchor, constant: Self.padding),
            bodyLabel.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -Self.padding),
            bodyLabel.topAnchor.constraint(equalTo: titleLabel.bottomAnchor, constant: 8),
            bodyH,

            // 3. Center interactive slot: 12 pt below body, h = 64
            dragTile.leadingAnchor.constraint(equalTo: leadingAnchor, constant: Self.padding),
            dragTile.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -Self.padding),
            dragTile.topAnchor.constraint(equalTo: bodyLabel.bottomAnchor, constant: 12),
            dragTile.heightAnchor.constraint(equalToConstant: 64),

            micRequestButton.leadingAnchor.constraint(equalTo: leadingAnchor, constant: Self.padding),
            micRequestButton.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -Self.padding),
            micRequestButton.centerYAnchor.constraint(equalTo: dragTile.centerYAnchor),
            micRequestButton.heightAnchor.constraint(equalToConstant: 36),

            // 4. Status row: 8 pt below dragTile, h >= 16
            statusIconView.leadingAnchor.constraint(equalTo: leadingAnchor, constant: Self.padding),
            statusIconView.topAnchor.constraint(equalTo: dragTile.bottomAnchor, constant: 9),
            statusIconView.widthAnchor.constraint(equalToConstant: 14),
            statusIconView.heightAnchor.constraint(equalToConstant: 14),

            statusLabel.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -Self.padding),
            statusLabel.topAnchor.constraint(equalTo: dragTile.bottomAnchor, constant: 8),
            statusH,
            statusNoIcon,

            // 5. Action row: 12 pt below status row, h = 32
            leadingButton.leadingAnchor.constraint(equalTo: leadingAnchor, constant: Self.padding),
            leadingButton.topAnchor.constraint(equalTo: statusLabel.bottomAnchor, constant: 12),
            leadingButton.heightAnchor.constraint(equalToConstant: 32),
            leadingW,

            trailingButton.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -Self.padding),
            trailingButton.topAnchor.constraint(equalTo: statusLabel.bottomAnchor, constant: 12),
            trailingButton.heightAnchor.constraint(equalToConstant: 32),
            trailingSplit,
        ])

        applyLayoutAndCopy()
    }

    /// Updates copy, tile mode, and actions for the current onboarding step and state.
    /// Returns the required panel height (`>= 244`) so the controller can re-clamp if text wraps.
    @discardableResult
    public func configure(step: OnboardingStep, state: OnboardingStepDisplayState) -> CGFloat {
        let wasGranted = (currentState == .granted && currentStep == step)
        if currentStep != step {
            hasAnnouncedGrant = false
        }
        currentStep = step
        currentState = state
        let requiredHeight = applyLayoutAndCopy()

        if state == .granted && !wasGranted && !hasAnnouncedGrant {
            hasAnnouncedGrant = true
            NSAccessibility.post(
                element: self,
                notification: .announcementRequested,
                userInfo: [
                    .announcement: L10n.f("perm.status.granted_announcement", Self.title(for: step)),
                    .priority: NSAccessibilityPriorityLevel.high.rawValue,
                ]
            )
        }
        return requiredHeight
    }

    public override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        _ = applyLayoutAndCopy()
    }

    @discardableResult
    private func applyLayoutAndCopy() -> CGFloat {
        let tokens = HUDPalette.tokens(for: effectiveAppearance)
        let isRTL = (userInterfaceLayoutDirection == .rightToLeft)
        let textAlignment: NSTextAlignment = isRTL ? .right : .left

        // 1. Title: y = 16, h = 24
        titleLabel.stringValue = Self.title(for: currentStep)
        titleLabel.textColor = tokens.primaryInk
        titleLabel.alignment = textAlignment

        // 2. Body: y = 48, h >= 36
        let bodyStr = Self.explanation(for: currentStep)
        let para = NSMutableParagraphStyle()
        para.minimumLineHeight = 18
        para.maximumLineHeight = 18
        para.lineBreakMode = .byWordWrapping
        para.alignment = textAlignment
        para.baseWritingDirection = isRTL ? .rightToLeft : .leftToRight
        bodyLabel.attributedStringValue = NSAttributedString(
            string: bodyStr,
            attributes: [
                .font: NSFont.systemFont(ofSize: 13, weight: .regular),
                .foregroundColor: tokens.hintInk,
                .paragraphStyle: para,
            ]
        )
        statusLabel.alignment = textAlignment
        let bodyMeasured = bodyLabel.attributedStringValue.boundingRect(
            with: NSSize(width: Self.contentWidth, height: 72),
            options: [.usesLineFragmentOrigin, .usesFontLeading]
        ).height
        let bodyHeight = max(36, ceil(bodyMeasured))
        bodyHeightConstraint?.constant = bodyHeight

        // 3. Center interactive slot
        if currentStep == .microphone {
            dragTile.isHidden = true
            micRequestButton.isHidden = false
            switch currentState {
            case .granted:
                micRequestButton.title = L10n.t("perm.btn.mic_enabled")
                micRequestButton.visualStyle = .secondary
                micRequestButton.isEnabled = false
            case .denied:
                micRequestButton.title = L10n.t("perm.btn.open_mic_settings")
                micRequestButton.visualStyle = .primary
                micRequestButton.isEnabled = true
            case .pending, .restartingForTCC, .stillOffAfterRestart:
                micRequestButton.title = L10n.t("perm.btn.allow_mic")
                micRequestButton.visualStyle = .primary
                micRequestButton.isEnabled = true
            }
        } else {
            dragTile.isHidden = false
            micRequestButton.isHidden = true
            dragTile.isEnabled = (currentState != .granted && currentState != .restartingForTCC)
        }

        // 4. Status line
        var statusHeight: CGFloat = 16
        switch currentState {
        case .granted:
            statusIconView.isHidden = false
            let symCfg = NSImage.SymbolConfiguration(pointSize: 12, weight: .semibold)
            let check = NSImage(systemSymbolName: "checkmark.circle.fill", accessibilityDescription: L10n.t("perm.status.a11y_granted"))?
                .withSymbolConfiguration(symCfg)
            statusIconView.image = check
            statusIconView.contentTintColor = tokens.liveInk
            statusLabelLeadingNoIcon?.isActive = false
            statusLabelLeadingWithIcon?.isActive = true

            statusLabel.stringValue = L10n.t("perm.status.granted")
            statusLabel.textColor = tokens.liveInk

        case .restartingForTCC:
            statusIconView.isHidden = true
            statusLabelLeadingWithIcon?.isActive = false
            statusLabelLeadingNoIcon?.isActive = true
            statusLabel.stringValue = L10n.t("perm.status.restarting_tcc")
            statusLabel.textColor = tokens.primaryInk
            statusHeight = measureStatusHeight(statusLabel.stringValue)

        case .stillOffAfterRestart:
            statusIconView.isHidden = true
            statusLabelLeadingWithIcon?.isActive = false
            statusLabelLeadingNoIcon?.isActive = true
            statusLabel.stringValue = L10n.t("perm.status.still_off_after_restart")
            statusLabel.textColor = tokens.hintInk
            statusHeight = measureStatusHeight(statusLabel.stringValue)

        case .denied:
            statusIconView.isHidden = true
            statusLabelLeadingWithIcon?.isActive = false
            statusLabelLeadingNoIcon?.isActive = true
            statusLabel.stringValue = currentStep == .microphone
                ? L10n.t("perm.status.denied_mic")
                : L10n.t("perm.status.drop_rejected")
            statusLabel.textColor = tokens.hintInk
            statusHeight = measureStatusHeight(statusLabel.stringValue)

        case let .pending(hint):
            statusIconView.isHidden = true
            statusLabelLeadingWithIcon?.isActive = false
            statusLabelLeadingNoIcon?.isActive = true
            let defaultHint = currentStep == .microphone
                ? L10n.t("perm.status.pending_mic")
                : L10n.t("perm.status.pending_app")
            statusLabel.stringValue = hint ?? defaultHint
            statusLabel.textColor = tokens.hintInk
            statusHeight = measureStatusHeight(statusLabel.stringValue)
        }
        statusHeightConstraint?.constant = statusHeight

        // 5. Action row
        configureActionButtons()

        // 16 top + 24 title + 8 gap + bodyHeight + 12 gap + 64 slot + 8 gap + statusHeight + 12 gap + 32 buttons + 16 bottom
        let total = 16 + 24 + 8 + bodyHeight + 12 + 64 + 8 + statusHeight + 12 + 32 + 16
        return max(Self.nominalHeight, total)
    }

    private func measureStatusHeight(_ text: String) -> CGFloat {
        let h = ceil((text as NSString).boundingRect(
            with: NSSize(width: Self.contentWidth, height: 40),
            options: [.usesLineFragmentOrigin, .usesFontLeading],
            attributes: [.font: NSFont.systemFont(ofSize: 12, weight: .regular)]
        ).height)
        return max(16, h)
    }

    private func configureActionButtons() {
        switch (currentStep, currentState) {
        case (.accessibility, .granted):
            leadingButton.isHidden = false
            trailingButton.isHidden = false
            leadingButton.title = L10n.t("perm.btn.enable_screenshots")
            leadingButton.visualStyle = .secondary
            leadingButton.keyEquivalent = ""
            trailingButton.title = L10n.t("perm.btn.finish_setup")
            trailingButton.visualStyle = .primary
            trailingButton.keyEquivalent = "\r"
            leadingWidthConstraint?.constant = 152
            trailingFullWidthLeading?.isActive = false
            trailingSplitLeading?.isActive = true

        case (.screenRecording, .granted), (.microphone, .granted):
            leadingButton.isHidden = true
            trailingButton.isHidden = false
            trailingButton.title = L10n.t("perm.btn.finish_setup")
            trailingButton.visualStyle = .primary
            trailingButton.keyEquivalent = "\r"
            trailingSplitLeading?.isActive = false
            trailingFullWidthLeading?.isActive = true

        case (.microphone, .denied):
            // Single primary CTA lives in `micRequestButton` ("Open Microphone Settings");
            // bottom row offers ONLY the secondary "Use typing" action (no duplicate Settings button!).
            leadingButton.isHidden = true
            trailingButton.isHidden = false
            trailingButton.title = L10n.t("perm.btn.use_typing")
            trailingButton.visualStyle = .secondary
            trailingButton.keyEquivalent = ""
            trailingSplitLeading?.isActive = false
            trailingFullWidthLeading?.isActive = true

        case (.microphone, .pending):
            // Primary "Allow Microphone" button lives in the center slot; bottom row offers ONLY "Not now".
            leadingButton.isHidden = true
            trailingButton.isHidden = false
            trailingButton.title = L10n.t("perm.btn.not_now")
            trailingButton.visualStyle = .secondary
            trailingButton.keyEquivalent = ""
            trailingSplitLeading?.isActive = false
            trailingFullWidthLeading?.isActive = true

        case (_, .restartingForTCC):
            leadingButton.isHidden = true
            trailingButton.isHidden = true

        case (_, .stillOffAfterRestart):
            // U4: Wire BOTH promised recovery actions ("Open System Settings" + "Finish setup" AX-only).
            leadingButton.isHidden = false
            trailingButton.isHidden = false
            leadingButton.title = L10n.t("perm.btn.open_system_settings")
            leadingButton.visualStyle = .primary
            leadingButton.keyEquivalent = "\r"
            trailingButton.title = L10n.t("perm.btn.finish_setup")
            trailingButton.visualStyle = .secondary
            trailingButton.keyEquivalent = ""
            leadingWidthConstraint?.constant = 160
            trailingFullWidthLeading?.isActive = false
            trailingSplitLeading?.isActive = true

        default:
            leadingButton.isHidden = false
            trailingButton.isHidden = false
            leadingButton.title = L10n.t("perm.btn.show_in_finder")
            leadingButton.visualStyle = .secondary
            leadingButton.keyEquivalent = ""
            trailingButton.title = L10n.t("perm.btn.not_now")
            trailingButton.visualStyle = .secondary
            trailingButton.keyEquivalent = ""
            leadingWidthConstraint?.constant = 148
            trailingFullWidthLeading?.isActive = false
            trailingSplitLeading?.isActive = true
        }
    }

    @objc private func handleLeadingButton() {
        switch (currentStep, currentState) {
        case (.accessibility, .granted):
            onPrimaryAction?()
        case (_, .stillOffAfterRestart):
            onReopenSettings?()
        default:
            onShowInFinder?()
        }
    }

    @objc private func handleTrailingButton() {
        switch (currentStep, currentState) {
        case (_, .stillOffAfterRestart):
            onFinishAccessibilityOnly?()
        default:
            onSecondaryAction?()
        }
    }

    @objc private func handlePrimaryButton() {
        onPrimaryAction?()
    }

    public static func title(for step: OnboardingStep) -> String {
        switch step {
        case .accessibility: return L10n.t("perm.title.accessibility")
        case .screenRecording: return L10n.t("perm.title.screen_recording")
        case .microphone: return L10n.t("perm.title.microphone")
        }
    }

    public static func explanation(for step: OnboardingStep) -> String {
        switch step {
        case .accessibility: return L10n.t("perm.body.accessibility")
        case .screenRecording: return L10n.t("perm.body.screen_recording")
        case .microphone: return L10n.t("perm.body.microphone")
        }
    }
}
