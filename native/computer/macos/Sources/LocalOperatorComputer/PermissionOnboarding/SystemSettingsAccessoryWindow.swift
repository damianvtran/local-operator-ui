import AppKit
import ComputerCore
import Foundation

/// Onboarding step modeled in `SystemSettingsAccessoryWindow`.
public enum OnboardingStep: String, Codable, Equatable, Sendable {
    case accessibility
    case screenRecording = "screen_recording"
    case microphone
    /// macOS 27.3+ "Device Control and Data Access" (autonomous control).
    case deviceControl = "device_control"
    /// Input Monitoring (`Privacy_ListenEvent`) for listen-only event taps.
    case input
}

public enum OnboardingStepDisplayState: Equatable, Sendable {
    case pending(statusHint: String?)
    case granted
    case restartingForTCC
    case stillOffAfterRestart
    case denied
}

/// Draw both gradient stops ourselves: the native highlight can erode title contrast.
/// The accent palette holds at least 5.5:1 in all three enabled states.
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
        observeComputerAccent()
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
            let (start, end) = tokens.accent.buttonGradient(hovered: isHovered, pressed: isPressedState)
            if !isEnabled {
                tokens.liveInk.withAlphaComponent(0.14).setFill()
                path.fill()
            } else if let gradient = NSGradient(starting: start, ending: end) {
                gradient.draw(in: path, angle: 90)
            } else {
                start.setFill()
                path.fill()
            }
            HUDPalette.hex(0xFFFFFF, alpha: 0.14).setStroke()
            path.lineWidth = 0.5
            path.stroke()
            textColor = isEnabled ? tokens.accent.onFill : tokens.primaryInk.withAlphaComponent(0.55)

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
            // The ring is inset, so it must contrast with the fill, not the panel.
            (visualStyle == .primary && isEnabled ? tokens.accent.onFill : tokens.liveInk).setStroke()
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

/// Floating nonactivating `NSPanel` (`304` wide, content-sized height) docked beside System Settings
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

/// The confirmation is its own native sheet, not a toggle on the setup card. Return
/// always cancels; only an explicit second-button response authorizes the operation.
@MainActor
enum RepairConfirmation {
    static func makeAlert() -> NSAlert {
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.icon = ComputerAppIcon.image
        alert.messageText = L10n.t("perm.repair.title")
        alert.informativeText = L10n.t("perm.repair.body")
        let cancel = alert.addButton(withTitle: L10n.t("perm.repair.cancel"))
        cancel.keyEquivalent = "\r"
        cancel.bezelColor = ComputerAccent.light.fill
        cancel.observeComputerAccent(#selector(NSButton.refreshRepairAccent))
        let confirm = alert.addButton(withTitle: L10n.t("perm.repair.confirm"))
        // The destructive tint is low contrast on the Mac's inactive dark sheet.
        // Keep a warning alert with an explicit action label and no shortcut.
        confirm.keyEquivalent = ""
        return alert
    }
}

private extension NSButton {
    // AppKit may ignore bezelColor on NSAlert buttons. Where supported, choose
    // the shade for the active white title; otherwise retain the system rendering.
    // Never retint or replace the destructive action, or change the sheet's focus.
    @objc func refreshRepairAccent(_ note: Notification) {
        bezelColor = ComputerAccent.light.fill
        needsDisplay = true
    }
}

/// Content stack view for `SystemSettingsAccessoryWindow`,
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
    var onRepair: (() -> Void)?
    var onShowConsentPane: (() -> Void)?
    var repairPhase: AccessibilityRepair.Phase?
    let repairButton = OnboardingActionButton(frame: .zero)

    private let titleLabel = NSTextField(wrappingLabelWithString: "")
    private let bodyLabel = NSTextField(wrappingLabelWithString: "")
    public let dragTile = DraggableApplicationView(frame: .zero)
    private let micRequestButton = OnboardingActionButton(frame: .zero)
    private let statusIconView = NSImageView(frame: .zero)
    private let statusLabel = NSTextField(wrappingLabelWithString: "")
    public let leadingButton = OnboardingActionButton(frame: .zero)
    public let trailingButton = OnboardingActionButton(frame: .zero)

    private var titleHeightConstraint: NSLayoutConstraint?
    private var leadingTopConstraint: NSLayoutConstraint?
    private var trailingTopConstraint: NSLayoutConstraint?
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
        observeComputerAccent(#selector(refreshGrantAccent))
        titleLabel.translatesAutoresizingMaskIntoConstraints = false
        titleLabel.font = NSFont.systemFont(ofSize: 15, weight: .semibold)
        titleLabel.lineBreakMode = .byWordWrapping
        titleLabel.maximumNumberOfLines = 0
        titleLabel.alignment = .natural
        addSubview(titleLabel)

        bodyLabel.translatesAutoresizingMaskIntoConstraints = false
        bodyLabel.font = NSFont.systemFont(ofSize: 13, weight: .regular)
        bodyLabel.maximumNumberOfLines = 0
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
        statusLabel.maximumNumberOfLines = 0
        statusLabel.alignment = .natural
        addSubview(statusLabel)

        repairButton.translatesAutoresizingMaskIntoConstraints = false
        repairButton.target = self
        repairButton.action = #selector(handleRepairButton)
        addSubview(repairButton)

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

        let titleH = titleLabel.heightAnchor.constraint(equalToConstant: 24)
        let leadingTop = leadingButton.topAnchor.constraint(equalTo: statusLabel.bottomAnchor, constant: 12)
        let trailingTop = trailingButton.topAnchor.constraint(equalTo: statusLabel.bottomAnchor, constant: 12)
        titleHeightConstraint = titleH
        leadingTopConstraint = leadingTop
        trailingTopConstraint = trailingTop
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
            // The localized Settings pane name may need more than one line.
            titleLabel.leadingAnchor.constraint(equalTo: leadingAnchor, constant: Self.padding),
            titleLabel.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -Self.padding),
            titleLabel.topAnchor.constraint(equalTo: topAnchor, constant: 16),
            titleH,

            // 2. Body: 8 pt below title, h >= 36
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

            // Keep the optional repair action distinct from Finder and dismissal.
            repairButton.leadingAnchor.constraint(equalTo: leadingAnchor, constant: Self.padding),
            repairButton.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -Self.padding),
            repairButton.topAnchor.constraint(equalTo: statusLabel.bottomAnchor, constant: 12),
            repairButton.heightAnchor.constraint(equalToConstant: 32),

            leadingButton.leadingAnchor.constraint(equalTo: leadingAnchor, constant: Self.padding),
            leadingTop,
            leadingButton.heightAnchor.constraint(equalToConstant: 32),
            leadingW,

            trailingButton.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -Self.padding),
            trailingTop,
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

    @objc private func refreshGrantAccent(_ note: Notification) {
        guard currentState == .granted else { return }
        applyGrantAccent(HUDPalette.tokens(for: effectiveAppearance))
    }

    private func applyGrantAccent(_ tokens: HUDPalette.AppearanceTokens) {
        statusIconView.contentTintColor = tokens.liveInk
        statusLabel.textColor = tokens.liveInk
    }

    @discardableResult
    private func applyLayoutAndCopy() -> CGFloat {
        let tokens = HUDPalette.tokens(for: effectiveAppearance)
        let isRTL = (userInterfaceLayoutDirection == .rightToLeft)
        let textAlignment: NSTextAlignment = isRTL ? .right : .left

        titleLabel.stringValue = Self.title(for: currentStep)
        let titleHeight = max(24, wrappedHeight(titleLabel))
        titleHeightConstraint?.constant = titleHeight
        titleLabel.textColor = tokens.primaryInk
        titleLabel.alignment = textAlignment

        // 2. Body: h >= 36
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
        let bodyHeight = max(36, wrappedHeight(bodyLabel))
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
        repairButton.isHidden = true
        leadingButton.isEnabled = true
        var statusHeight: CGFloat = 16
        switch currentState {
        case .granted:
            statusIconView.isHidden = false
            let symCfg = NSImage.SymbolConfiguration(pointSize: 12, weight: .semibold)
            let check = NSImage(systemSymbolName: "checkmark.circle.fill", accessibilityDescription: L10n.t("perm.status.a11y_granted"))?
                .withSymbolConfiguration(symCfg)
            statusIconView.image = check
            statusLabelLeadingNoIcon?.isActive = false
            statusLabelLeadingWithIcon?.isActive = true

            statusLabel.stringValue = L10n.t("perm.status.granted")
            applyGrantAccent(tokens)

        case .restartingForTCC:
            statusIconView.isHidden = true
            statusLabelLeadingWithIcon?.isActive = false
            statusLabelLeadingNoIcon?.isActive = true
            statusLabel.stringValue = L10n.t("perm.status.restarting_tcc")
            statusLabel.textColor = tokens.primaryInk
            statusHeight = max(16, wrappedHeight(statusLabel))

        case .stillOffAfterRestart:
            statusIconView.isHidden = true
            statusLabelLeadingWithIcon?.isActive = false
            statusLabelLeadingNoIcon?.isActive = true
            statusLabel.stringValue = L10n.t("perm.status.still_off_after_restart")
            statusLabel.textColor = tokens.hintInk
            statusHeight = max(16, wrappedHeight(statusLabel))

        case .denied:
            statusIconView.isHidden = true
            statusLabelLeadingWithIcon?.isActive = false
            statusLabelLeadingNoIcon?.isActive = true
            statusLabel.stringValue = currentStep == .microphone
                ? L10n.t("perm.status.denied_mic")
                : L10n.t("perm.status.drop_rejected")
            statusLabel.textColor = tokens.hintInk
            statusHeight = max(16, wrappedHeight(statusLabel))

        case let .pending(hint):
            statusIconView.isHidden = true
            statusLabelLeadingWithIcon?.isActive = false
            statusLabelLeadingNoIcon?.isActive = true
            let defaultHint = currentStep == .microphone
                ? L10n.t("perm.status.pending_mic")
                : L10n.t("perm.status.pending_app")
            if currentStep == .accessibility, let repairPhase {
                statusLabel.stringValue = configureRepair(repairPhase, hint: hint)
            } else {
                statusLabel.stringValue = hint ?? defaultHint
            }
            statusLabel.textColor = tokens.hintInk
            statusHeight = max(16, wrappedHeight(statusLabel))
        }
        statusHeightConstraint?.constant = statusHeight

        // 5. Action row
        configureActionButtons()

        let actionsHeight = sizeActionRows()
        let total = 16 + titleHeight + 8 + bodyHeight + 12 + 64 + 8 + statusHeight + 12 + actionsHeight + 16
        return max(Self.nominalHeight, total)
    }

    private func wrappedHeight(_ label: NSTextField) -> CGFloat {
        let available = NSRect(x: 0, y: 0, width: Self.contentWidth, height: .greatestFiniteMagnitude)
        return ceil(label.cell?.cellSize(forBounds: available).height ?? label.intrinsicContentSize.height)
    }

    private func configureRepair(_ phase: AccessibilityRepair.Phase, hint: String?) -> String {
        repairButton.isHidden = phase == .unavailable || phase == .granted
        repairButton.title = phase == .waiting ? L10n.t("perm.btn.open_system_settings") : L10n.t("perm.repair.action")
        repairButton.isEnabled = phase.canBegin || phase == .waiting
        if phase == .checking || phase == .confirming || phase == .refreshing {
            dragTile.isEnabled = false
            leadingButton.isEnabled = false
        }
        switch phase {
        case .refreshing: return L10n.t("perm.repair.progress")
        case .busy: return L10n.t("perm.repair.busy")
        case .unavailable: return L10n.t("perm.repair.unavailable")
        case .failed: return L10n.t("perm.repair.failed")
        case .waiting: return L10n.t("perm.repair.waiting")
        case .ready, .checking, .confirming, .granted: return hint ?? L10n.t("perm.repair.hint")
        }
    }

    private func sizeActionRows() -> CGFloat {
        // Stack instead of truncating when a translation no longer fits two columns.
        let repairHeight: CGFloat = repairButton.isHidden ? 0 : 40
        leadingTopConstraint?.constant = 12 + repairHeight
        trailingTopConstraint?.constant = 12 + repairHeight
        guard !leadingButton.isHidden else { return 32 + repairHeight }
        func requiredWidth(_ button: OnboardingActionButton) -> CGFloat {
            let font = NSFont.systemFont(ofSize: 13, weight: button.visualStyle == .primary ? .semibold : .medium)
            return ceil((button.title as NSString).size(withAttributes: [.font: font]).width) + 20
        }
        let minimum = requiredWidth(leadingButton)
        let maximum = Self.contentWidth - 8 - requiredWidth(trailingButton)
        if minimum > maximum {
            trailingSplitLeading?.isActive = false
            trailingFullWidthLeading?.isActive = true
            leadingWidthConstraint?.constant = Self.contentWidth
            trailingTopConstraint?.constant = 12 + repairHeight + 40
            return 72 + repairHeight
        }
        leadingWidthConstraint?.constant = min(max(minimum, leadingWidthConstraint?.constant ?? minimum), maximum)
        return 32 + repairHeight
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

        case (.screenRecording, .granted), (.microphone, .granted),
             (.deviceControl, .granted), (.input, .granted):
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

    @objc private func handleRepairButton() {
        guard currentStep == .accessibility, case .pending = currentState,
              !repairButton.isHidden, repairButton.isEnabled, let repairPhase else { return }
        if repairPhase == .waiting { onShowConsentPane?() }
        else if repairPhase.canBegin { onRepair?() }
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
        case .accessibility: return Self.controlPaneTitle()
        case .screenRecording: return L10n.t("perm.title.screen_recording")
        case .microphone: return L10n.t("perm.title.microphone")
        case .deviceControl: return L10n.t("perm.title.device_control")
        case .input: return L10n.t("perm.title.input")
        }
    }

    nonisolated static func controlPaneTitle(majorVersion: Int = ProcessInfo.processInfo.operatingSystemVersion.majorVersion) -> String {
        majorVersion >= 27 ? L10n.t("perm.title.device_control") : L10n.t("perm.title.accessibility")
    }

    public static func explanation(for step: OnboardingStep) -> String {
        switch step {
        case .accessibility: return L10n.t("perm.body.accessibility")
        case .screenRecording: return L10n.t("perm.body.screen_recording")
        case .microphone: return L10n.t("perm.body.microphone")
        case .deviceControl: return L10n.t("perm.body.device_control")
        case .input: return L10n.t("perm.body.input")
        }
    }
}
