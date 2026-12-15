import AppKit
import ApplicationServices
import AVFoundation
import CoreGraphics
import Foundation
import ComputerCore

/// Coordinates the progressive, just-in-time macOS permission onboarding flow (`LopPermissions`):
/// 1. Opens System Settings deep links ONLY on deliberate user setup (`Privacy_Accessibility`,
///    `Privacy_ScreenCapture`, `Privacy_Microphone`).
/// 2. Docks `SystemSettingsAccessoryWindow` (`304×244`) + `PermissionGuideArrowWindow` (`16×16`)
///    beside `com.apple.systempreferences` via `SystemSettingsObserver` (bounds metadata only).
/// 3. Polls read-only preflight APIs (`AXIsProcessTrusted`, `CGPreflightScreenCaptureAccess`,
///    `AVCaptureDevice.authorizationStatus(for: .audio)`) every 250 ms while visible.
/// 4. Survives macOS Screen Recording TCC quit-and-reopen cleanly by saving ONLY the wizard step
///    checkpoint and relaunching ONLY `Local Operator Computer.app` (`--after-tcc-restart`) while
///    leaving the main Local Operator Electron app untouched!
@MainActor
public final class PermissionCoordinator {
    public static let preflightPollIntervalSeconds: TimeInterval = 0.250

    private let discoveryStore: DiscoveryStore
    private let configDirOverride: String?
    private let settingsObserver = SystemSettingsObserver()
    private let arrowController = PermissionGuideArrowController()

    private var accessoryPanel: SystemSettingsAccessoryPanel?
    private var glassSurface: NativeGlassSurfaceView?
    private var contentView: SystemSettingsAccessoryContentView?
    nonisolated(unsafe) private var pollTimer: Timer?

    private var currentStep: OnboardingStep = .accessibility
    private var currentState: OnboardingStepDisplayState = .pending(statusHint: nil)
    private var isOpen = false
    private var isRelaunchingForTCC = false

    public var onDismissed: (() -> Void)?

    public init(discoveryStore: DiscoveryStore, configDirOverride: String? = nil) {
        self.discoveryStore = discoveryStore
        self.configDirOverride = configDirOverride

        settingsObserver.onPlacementChanged = { [weak self] placement in
            self?.applyDockPlacement(placement)
        }
    }

    deinit {
        pollTimer?.invalidate()
    }

    // MARK: - Read-Only Preflight Status

    public nonisolated static func permissionState(for kind: PermissionKind) -> PermissionState {
        switch kind {
        case .accessibility, .input:
            return AXIsProcessTrusted() ? .granted : .denied
        case .screenRecording:
            return CGPreflightScreenCaptureAccess() ? .granted : .denied
        case .microphone:
            switch AVCaptureDevice.authorizationStatus(for: .audio) {
            case .authorized: return .granted
            case .denied: return .denied
            case .restricted: return .restricted
            case .notDetermined: return .notDetermined
            @unknown default: return .unknown
            }
        }
    }

    public nonisolated static func deepLinkURL(for kind: PermissionKind) -> URL? {
        switch kind {
        case .accessibility, .input:
            return URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")
        case .screenRecording:
            return URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")
        case .microphone:
            return URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone")
        }
    }

    public nonisolated static func instructions(for kind: PermissionKind, state: PermissionState) -> String {
        if state == .granted {
            return "Access granted."
        }
        switch kind {
        case .accessibility, .input:
            return "Open System Settings → Privacy & Security → Accessibility, drag Local Operator Computer into the list (or use +), and turn it on."
        case .screenRecording:
            return "Open System Settings → Privacy & Security → Screen & System Audio Recording, drag Local Operator Computer into the list, turn it on, and allow only Local Operator Computer to restart."
        case .microphone:
            return "Allow Microphone access when prompted, or enable Local Operator Computer in System Settings → Privacy & Security → Microphone."
        }
    }

    // MARK: - Public Onboarding Flow

    /// Starts onboarding for a specific permission (only called from deliberate direct UI setup!).
    /// Returns whether System Settings was opened.
    @discardableResult
    public func openOnboarding(for kind: PermissionKind, openSystemSettings: Bool = true) -> Bool {
        let step: OnboardingStep
        switch kind {
        case .accessibility, .input: step = .accessibility
        case .screenRecording: step = .screenRecording
        case .microphone: step = .microphone
        }
        currentStep = step

        let state = Self.permissionState(for: kind)
        var opened = false
        if openSystemSettings {
            if kind == .microphone && state == .notDetermined {
                // Microphone step uses native request first, deep link only if previously denied.
                opened = false
            } else if let url = Self.deepLinkURL(for: kind) {
                opened = NSWorkspace.shared.open(url)
            }
        }

        let initialHint: String?
        if openSystemSettings && !opened && kind != .microphone {
            initialHint = "Open Privacy & Security → \(SystemSettingsAccessoryContentView.title(for: step))."
        } else {
            initialHint = nil
        }

        presentStep(step, initialHint: initialHint)
        return opened
    }

    /// Resumes onboarding cleanly ONCE after `--after-tcc-restart`, rechecking Screen Recording
    /// preflight before showing granted. Never restores listening or leases!
    public func resumeAfterTCCRestart() {
        guard let checkpoint = discoveryStore.consumeWizardCheckpoint() else { return }
        let step = OnboardingStep(rawValue: checkpoint.step) ?? .screenRecording
        currentStep = step
        let granted = (step == .screenRecording)
            ? CGPreflightScreenCaptureAccess()
            : AXIsProcessTrusted()
        let hint = granted ? nil : "Still off in System Settings. Reopen Settings or finish AX-only."
        presentStep(step, initialHint: hint)
    }

    /// Closes the onboarding panel cleanly without revoking any existing permission grants.
    public func close() {
        isOpen = false
        pollTimer?.invalidate()
        pollTimer = nil
        settingsObserver.stop()
        arrowController.hide()
        accessoryPanel?.orderOut(nil)
        onDismissed?()
    }

    /// Invoked by `AppDelegate.applicationShouldTerminate` or `/restart` when TCC requests
    /// a quit-and-reopen for Screen Recording. Checkpoints ONLY the wizard step and launches
    /// ONLY `Local Operator Computer.app --after-tcc-restart`.
    public func prepareAndRelaunchCompanionOnlyForTCC() {
        guard !isRelaunchingForTCC else { return }
        isRelaunchingForTCC = true

        // Update visible status with exact required copy before exiting.
        currentState = .restartingForTCC
        if let cv = contentView {
            let h = cv.configure(step: currentStep, state: .restartingForTCC)
            settingsObserver.updatePanelHeight(h)
        }
        arrowController.hide()

        // Save ONLY wizard step (NEVER listening or lease state).
        try? discoveryStore.saveWizardCheckpoint(step: currentStep.rawValue)

        let bundleURL = Bundle.main.bundleURL
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
        var args = ["-g", "-n", "-a", bundleURL.path, "--args", "--after-tcc-restart"]
        if let cfg = configDirOverride, !cfg.isEmpty {
            args.append(contentsOf: ["--config-dir", cfg])
        }
        proc.arguments = args
        try? proc.run()
    }

    /// Returns whether onboarding is currently active on the Screen Recording step
    /// (so `applicationShouldTerminate` knows whether to checkpoint for TCC quit-and-reopen).
    public var shouldCheckpointOnTermination: Bool {
        isOpen && currentStep == .screenRecording && !CGPreflightScreenCaptureAccess()
    }

    // MARK: - Internal Presentation & 250 ms Read-Only Polling

    private func presentStep(_ step: OnboardingStep, initialHint: String?) {
        currentStep = step
        let preflight = currentStepPermissionState()
        switch preflight {
        case .granted:
            currentState = .granted
        case .denied where step == .microphone:
            currentState = .denied
        default:
            currentState = .pending(statusHint: initialHint)
        }

        ensurePanelBuilt()
        let requiredHeight = contentView?.configure(step: step, state: currentState)
            ?? SystemSettingsAccessoryContentView.nominalHeight

        isOpen = true
        settingsObserver.start(panelHeight: requiredHeight)
        startPreflightPolling()
    }

    private func ensurePanelBuilt() {
        guard accessoryPanel == nil else { return }
        let frame = NSRect(
            x: 0,
            y: 0,
            width: SystemSettingsAccessoryContentView.nominalWidth,
            height: SystemSettingsAccessoryContentView.nominalHeight
        )
        let panel = SystemSettingsAccessoryPanel(contentRect: frame)
        panel.onEscape = { [weak self] in
            self?.close()
        }

        let surface = NativeGlassSurfaceView(
            frame: NSRect(origin: .zero, size: frame.size),
            cornerRadius: SystemSettingsAccessoryContentView.cornerRadius
        )
        surface.autoresizingMask = [.width, .height]

        let cv = SystemSettingsAccessoryContentView(frame: NSRect(origin: .zero, size: frame.size))
        cv.autoresizingMask = [.width, .height]
        cv.onShowInFinder = { [weak self] in
            self?.revealAppInFinderOrOpenSettings()
        }
        cv.onDropRejected = { [weak self] in
            guard let self else { return }
            self.currentState = .pending(statusHint: "Use + below the list to add the app.")
            let h = self.contentView?.configure(step: self.currentStep, state: self.currentState)
                ?? SystemSettingsAccessoryContentView.nominalHeight
            self.settingsObserver.updatePanelHeight(h)
        }
        cv.onPrimaryAction = { [weak self] in
            self?.handlePrimaryAction()
        }
        cv.onSecondaryAction = { [weak self] in
            self?.close()
        }

        surface.contentHostView.addSubview(cv)
        panel.contentView = surface

        self.accessoryPanel = panel
        self.glassSurface = surface
        self.contentView = cv
    }

    private func handlePrimaryAction() {
        switch (currentStep, currentState) {
        case (.accessibility, .granted):
            // Explicit user click on "Enable screenshots" — never auto-open another pane without click!
            _ = openOnboarding(for: .screenRecording, openSystemSettings: true)

        case (.microphone, .pending):
            let status = AVCaptureDevice.authorizationStatus(for: .audio)
            if status == .notDetermined {
                AVCaptureDevice.requestAccess(for: .audio) { [weak self] granted in
                    Task { @MainActor in
                        guard let self else { return }
                        self.currentState = granted ? .granted : .denied
                        let h = self.contentView?.configure(step: .microphone, state: self.currentState)
                            ?? SystemSettingsAccessoryContentView.nominalHeight
                        self.settingsObserver.updatePanelHeight(h)
                    }
                }
            } else if status == .denied, let url = Self.deepLinkURL(for: .microphone) {
                NSWorkspace.shared.open(url)
            }

        case (.microphone, .denied):
            if let url = Self.deepLinkURL(for: .microphone) {
                NSWorkspace.shared.open(url)
            }

        default:
            break
        }
    }

    private func revealAppInFinderOrOpenSettings() {
        if currentStep == .microphone {
            if let url = Self.deepLinkURL(for: .microphone) {
                NSWorkspace.shared.open(url)
            }
            return
        }
        NSWorkspace.shared.activateFileViewerSelecting([Bundle.main.bundleURL])
    }

    private func startPreflightPolling() {
        pollTimer?.invalidate()
        pollTimer = Timer.scheduledTimer(withTimeInterval: Self.preflightPollIntervalSeconds, repeats: true) { [weak self] _ in
            Task { @MainActor in
                self?.pollPermissionOnce()
            }
        }
    }

    private func pollPermissionOnce() {
        guard isOpen, currentState != .restartingForTCC else { return }
        let state = currentStepPermissionState()
        if state == .granted && currentState != .granted {
            currentState = .granted
            let h = contentView?.configure(step: currentStep, state: .granted)
                ?? SystemSettingsAccessoryContentView.nominalHeight
            settingsObserver.updatePanelHeight(h)
            arrowController.hide()
        } else if currentStep == .microphone && state == .denied && currentState != .denied {
            currentState = .denied
            let h = contentView?.configure(step: .microphone, state: .denied)
                ?? SystemSettingsAccessoryContentView.nominalHeight
            settingsObserver.updatePanelHeight(h)
            arrowController.hide()
        }
    }

    private func currentStepPermissionState() -> PermissionState {
        switch currentStep {
        case .accessibility: return Self.permissionState(for: .accessibility)
        case .screenRecording: return Self.permissionState(for: .screenRecording)
        case .microphone: return Self.permissionState(for: .microphone)
        }
    }

    private func applyDockPlacement(_ placement: DockPlacement) {
        guard isOpen, let panel = accessoryPanel else { return }
        let showArrow = (currentStep != .microphone && currentState != .granted && currentState != .restartingForTCC)

        switch placement {
        case .suspended:
            panel.orderOut(nil)
            arrowController.hide()

        case let .right(panelFrame, arrowFrame):
            panel.setFrame(panelFrame, display: true)
            panel.orderFrontRegardless()
            if showArrow {
                arrowController.show(frame: arrowFrame, direction: .left)
            } else {
                arrowController.hide()
            }

        case let .left(panelFrame, arrowFrame):
            panel.setFrame(panelFrame, display: true)
            panel.orderFrontRegardless()
            if showArrow {
                arrowController.show(frame: arrowFrame, direction: .right)
            } else {
                arrowController.hide()
            }

        case let .below(panelFrame, arrowFrame):
            panel.setFrame(panelFrame, display: true)
            panel.orderFrontRegardless()
            if showArrow {
                arrowController.show(frame: arrowFrame, direction: .up)
            } else {
                arrowController.hide()
            }

        case let .above(panelFrame, arrowFrame):
            panel.setFrame(panelFrame, display: true)
            panel.orderFrontRegardless()
            if showArrow {
                arrowController.show(frame: arrowFrame, direction: .down)
            } else {
                arrowController.hide()
            }

        case let .detached(panelFrame):
            panel.setFrame(panelFrame, display: true)
            panel.orderFrontRegardless()
            arrowController.hide()
        }
    }
}
