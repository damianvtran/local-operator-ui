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
    case denied
}

/// Floating nonactivating `NSPanel` (`304 × 244`, radius `16`, padding `16`) docked beside System Settings.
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
        isMovable = false
        hidesOnDeactivate = false
        collectionBehavior = [.fullScreenAuxiliary, .moveToActiveSpace]
    }

    public override func cancelOperation(_ sender: Any?) {
        onEscape?()
    }
}

/// Content stack view for `SystemSettingsAccessoryWindow` matching Native UX Spec §3 verbatim:
/// - Width `304`, height `244` (grows vertically if wrapped text requires more height), padding `16`, inner width `272`:
///   - `y: 16, h: 24`: Full-width 15 semibold title (`Accessibility`, `Screen & System Audio Recording`, `Microphone`)
///   - `y: 48, h: 36`: 13 regular / 18 line height, two lines explaining why
///   - `y: 96, h: 64`: `DraggableApplicationView` (`272 × 64`, radius `12`) or Microphone native request button
///   - `y: 168, h: 16`: 12 regular guidance or checkmark + `Access granted` (or TCC restart message)
///   - `y: 196, h: 32`: Action buttons (`Show in Finder` + `Not now`, or post-grant next action)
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
    public var onDropRejected: (() -> Void)?

    private let titleLabel = NSTextField(labelWithString: "")
    private let bodyLabel = NSTextField(wrappingLabelWithString: "")
    public let dragTile = DraggableApplicationView(frame: NSRect(x: 16, y: 96, width: 272, height: 64))
    private let micRequestButton = NSButton(title: "Allow Microphone", target: nil, action: nil)
    private let statusIconView = NSImageView(frame: .zero)
    private let statusLabel = NSTextField(labelWithString: "")
    private let leadingButton = NSButton(title: "", target: nil, action: nil)
    private let trailingButton = NSButton(title: "", target: nil, action: nil)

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
        titleLabel.font = NSFont.systemFont(ofSize: 15, weight: .semibold)
        titleLabel.lineBreakMode = .byTruncatingTail
        titleLabel.maximumNumberOfLines = 1
        addSubview(titleLabel)

        bodyLabel.font = NSFont.systemFont(ofSize: 13, weight: .regular)
        bodyLabel.maximumNumberOfLines = 3
        bodyLabel.lineBreakMode = .byWordWrapping
        addSubview(bodyLabel)

        dragTile.onDropRejected = { [weak self] in
            self?.onDropRejected?()
        }
        dragTile.onRevealInFinder = { [weak self] in
            self?.onShowInFinder?()
        }
        addSubview(dragTile)

        micRequestButton.bezelStyle = .rounded
        micRequestButton.controlSize = .large
        micRequestButton.target = self
        micRequestButton.action = #selector(handlePrimaryButton)
        micRequestButton.isHidden = true
        addSubview(micRequestButton)

        statusIconView.imageScaling = .scaleProportionallyDown
        statusIconView.isHidden = true
        addSubview(statusIconView)

        statusLabel.font = NSFont.systemFont(ofSize: 12, weight: .regular)
        statusLabel.lineBreakMode = .byWordWrapping
        statusLabel.maximumNumberOfLines = 2
        addSubview(statusLabel)

        leadingButton.bezelStyle = .rounded
        leadingButton.controlSize = .regular
        leadingButton.target = self
        leadingButton.action = #selector(handleLeadingButton)
        addSubview(leadingButton)

        trailingButton.bezelStyle = .rounded
        trailingButton.controlSize = .regular
        trailingButton.target = self
        trailingButton.action = #selector(handleTrailingButton)
        addSubview(trailingButton)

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
                    .announcement: "\(Self.title(for: step)): Access granted",
                    .priority: NSAccessibilityPriorityLevel.high.rawValue,
                ]
            )
        }
        return requiredHeight
    }

    public override func layout() {
        super.layout()
        _ = applyLayoutAndCopy()
    }

    public override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        _ = applyLayoutAndCopy()
    }

    @discardableResult
    private func applyLayoutAndCopy() -> CGFloat {
        let tokens = HUDPalette.tokens(for: effectiveAppearance)

        // 1. Title: y = 16, h = 24, full width 272 (no competing badge).
        titleLabel.stringValue = Self.title(for: currentStep)
        titleLabel.textColor = tokens.primaryInk
        titleLabel.frame = NSRect(x: Self.padding, y: 16, width: Self.contentWidth, height: 24)

        // 2. Body: y = 48, h >= 36 (13 regular / 18 line height).
        let bodyStr = Self.explanation(for: currentStep)
        let para = NSMutableParagraphStyle()
        para.minimumLineHeight = 18
        para.maximumLineHeight = 18
        para.lineBreakMode = .byWordWrapping
        bodyLabel.attributedStringValue = NSAttributedString(
            string: bodyStr,
            attributes: [
                .font: NSFont.systemFont(ofSize: 13, weight: .regular),
                .foregroundColor: tokens.hintInk,
                .paragraphStyle: para,
            ]
        )
        let bodyMeasured = bodyLabel.attributedStringValue.boundingRect(
            with: NSSize(width: Self.contentWidth, height: 72),
            options: [.usesLineFragmentOrigin, .usesFontLeading]
        ).height
        let bodyHeight = max(36, ceil(bodyMeasured))
        bodyLabel.frame = NSRect(x: Self.padding, y: 48, width: Self.contentWidth, height: bodyHeight)

        let extraY = bodyHeight - 36

        // 3. Center interactive slot: y = 96 + extraY, h = 64.
        let slotY = 96 + extraY
        if currentStep == .microphone {
            dragTile.isHidden = true
            micRequestButton.isHidden = false
            micRequestButton.frame = NSRect(x: Self.padding, y: slotY + 14, width: Self.contentWidth, height: 36)
            switch currentState {
            case .granted:
                micRequestButton.title = "Microphone enabled"
                micRequestButton.isEnabled = false
            case .denied:
                micRequestButton.title = "Open Microphone Settings"
                micRequestButton.isEnabled = true
            case .pending, .restartingForTCC:
                micRequestButton.title = "Allow Microphone"
                micRequestButton.isEnabled = true
            }
        } else {
            dragTile.isHidden = false
            micRequestButton.isHidden = true
            dragTile.frame = NSRect(x: Self.padding, y: slotY, width: Self.contentWidth, height: 64)
            dragTile.isEnabled = (currentState != .granted && currentState != .restartingForTCC)
        }

        // 4. Status line: y = 168 + extraY, h >= 16.
        let statusY = 168 + extraY
        var statusHeight: CGFloat = 16
        switch currentState {
        case .granted:
            statusIconView.isHidden = false
            let symCfg = NSImage.SymbolConfiguration(pointSize: 12, weight: .semibold)
            let check = NSImage(systemSymbolName: "checkmark.circle.fill", accessibilityDescription: "Granted")?
                .withSymbolConfiguration(symCfg)
            statusIconView.image = check
            statusIconView.contentTintColor = tokens.liveInk
            statusIconView.frame = NSRect(x: Self.padding, y: statusY + 1, width: 14, height: 14)

            statusLabel.stringValue = "Access granted"
            statusLabel.textColor = tokens.liveInk
            statusLabel.frame = NSRect(x: Self.padding + 18, y: statusY, width: Self.contentWidth - 18, height: 16)

        case .restartingForTCC:
            statusIconView.isHidden = true
            // Exact required copy per Native UX Spec §3:
            statusLabel.stringValue = "Restarting Local Operator Computer only — your main app stays open"
            statusLabel.textColor = tokens.primaryInk
            let h = ceil((statusLabel.stringValue as NSString).boundingRect(
                with: NSSize(width: Self.contentWidth, height: 40),
                options: [.usesLineFragmentOrigin, .usesFontLeading],
                attributes: [.font: NSFont.systemFont(ofSize: 12, weight: .regular)]
            ).height)
            statusHeight = max(16, h)
            statusLabel.frame = NSRect(x: Self.padding, y: statusY, width: Self.contentWidth, height: statusHeight)

        case .denied:
            statusIconView.isHidden = true
            statusLabel.stringValue = currentStep == .microphone
                ? "Microphone access was denied."
                : "Use + below the list to add the app."
            statusLabel.textColor = tokens.hintInk
            statusLabel.frame = NSRect(x: Self.padding, y: statusY, width: Self.contentWidth, height: 16)

        case let .pending(hint):
            statusIconView.isHidden = true
            let defaultHint = currentStep == .microphone
                ? "Voice stays off unless you turn it on."
                : "Then turn on Local Operator Computer."
            statusLabel.stringValue = hint ?? defaultHint
            statusLabel.textColor = tokens.hintInk
            let h = ceil((statusLabel.stringValue as NSString).boundingRect(
                with: NSSize(width: Self.contentWidth, height: 40),
                options: [.usesLineFragmentOrigin, .usesFontLeading],
                attributes: [.font: NSFont.systemFont(ofSize: 12, weight: .regular)]
            ).height)
            statusHeight = max(16, h)
            statusLabel.frame = NSRect(x: Self.padding, y: statusY, width: Self.contentWidth, height: statusHeight)
        }

        // 5. Action row: y = 196 + extraY + max(0, statusHeight - 16), h = 32.
        let actionsY = 196 + extraY + max(0, statusHeight - 16)
        configureActionButtons(y: actionsY)

        return max(Self.nominalHeight, actionsY + 32 + Self.padding)
    }

    private func configureActionButtons(y: CGFloat) {
        let gap: CGFloat = 8
        let halfW = (Self.contentWidth - gap) / 2.0

        switch (currentStep, currentState) {
        case (.accessibility, .granted):
            leadingButton.isHidden = false
            trailingButton.isHidden = false
            leadingButton.title = "Enable screenshots"
            leadingButton.keyEquivalent = ""
            trailingButton.title = "Finish setup"
            trailingButton.keyEquivalent = "\r"
            leadingButton.frame = NSRect(x: Self.padding, y: y, width: 152, height: 32)
            trailingButton.frame = NSRect(x: Self.padding + 160, y: y, width: 112, height: 32)

        case (.screenRecording, .granted), (.microphone, .granted):
            leadingButton.isHidden = true
            trailingButton.isHidden = false
            trailingButton.title = "Finish setup"
            trailingButton.keyEquivalent = "\r"
            trailingButton.frame = NSRect(x: Self.padding, y: y, width: Self.contentWidth, height: 32)

        case (.microphone, .denied):
            leadingButton.isHidden = false
            trailingButton.isHidden = false
            leadingButton.title = "Open Microphone Settings"
            leadingButton.keyEquivalent = ""
            trailingButton.title = "Use typing"
            trailingButton.keyEquivalent = ""
            leadingButton.frame = NSRect(x: Self.padding, y: y, width: 176, height: 32)
            trailingButton.frame = NSRect(x: Self.padding + 184, y: y, width: 88, height: 32)

        case (_, .restartingForTCC):
            leadingButton.isHidden = true
            trailingButton.isHidden = true

        default:
            leadingButton.isHidden = false
            trailingButton.isHidden = false
            leadingButton.title = (currentStep == .microphone) ? "Open Settings" : "Show in Finder"
            leadingButton.keyEquivalent = ""
            trailingButton.title = "Not now"
            trailingButton.keyEquivalent = ""
            leadingButton.frame = NSRect(x: Self.padding, y: y, width: halfW + 16, height: 32)
            trailingButton.frame = NSRect(x: Self.padding + halfW + 16 + gap, y: y, width: halfW - 16, height: 32)
        }
    }

    @objc private func handleLeadingButton() {
        switch (currentStep, currentState) {
        case (.accessibility, .granted):
            onPrimaryAction?()
        case (.microphone, .denied):
            onPrimaryAction?()
        default:
            onShowInFinder?()
        }
    }

    @objc private func handleTrailingButton() {
        onSecondaryAction?()
    }

    @objc private func handlePrimaryButton() {
        onPrimaryAction?()
    }

    public static func title(for step: OnboardingStep) -> String {
        switch step {
        case .accessibility: return "Accessibility"
        case .screenRecording: return "Screen & System Audio Recording"
        case .microphone: return "Microphone"
        }
    }

    public static func explanation(for step: OnboardingStep) -> String {
        switch step {
        case .accessibility:
            return "Control apps without taking screenshots."
        case .screenRecording:
            return "Optional. Allow screenshots when needed. This won’t start a recording."
        case .microphone:
            return "Optional. Enable voice listening only when you turn on the mic."
        }
    }
}
