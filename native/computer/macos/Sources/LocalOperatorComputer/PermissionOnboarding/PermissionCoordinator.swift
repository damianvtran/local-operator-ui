import AppKit
// HIServices exports kAXTrustedCheckOptionPrompt as a writable C global. Read
// Apple's dictionary key (never mutate it) only in the MainActor consent path.
@preconcurrency import ApplicationServices
import AVFoundation
import CoreGraphics
import Foundation
import ComputerCore

/// Coordinates the progressive, just-in-time macOS permission onboarding flow (`LopPermissions`):
/// 1. Opens System Settings deep links ONLY on deliberate user setup (`Privacy_Accessibility`,
///    `Privacy_ScreenCapture`, `Privacy_Microphone`).
/// 2. Separates standalone permission UI (initial Microphone native prompt & standalone status)
///    from System Settings docking so first-run Microphone setup is never suspended when System
///    Settings happens to be open in the background.
/// 3. Polls read-only preflight APIs every 250 ms while visible and handles BOTH grants AND live
///    revocations immediately (never stuck showing granted after revocation).
/// 4. Enforces single restart ownership on Screen Recording TCC restart: if managed by Electron,
///    enqueues a `restart_requested` event on `/direct/events`; if standalone, performs one
///    deduplicated direct executable respawn (with `0600` one-shot control token file, never `/usr/bin/open`).
@MainActor
public final class PermissionCoordinator {
    public static let preflightPollIntervalSeconds: TimeInterval = 0.250

    private let discoveryStore: DiscoveryStore
    private let configDirOverride: String?
    private let isManagedByHost: Bool
    private let controlKey: String
    private let settingsObserver = SystemSettingsObserver()
    private let arrowController = PermissionGuideArrowController()

    private var accessoryPanel: SystemSettingsAccessoryPanel?
    private var glassSurface: NativeGlassSurfaceView?
    private var contentView: SystemSettingsAccessoryContentView?
    nonisolated(unsafe) private var pollTimer: Timer?
    nonisolated(unsafe) private var windowMoveObserver: NSObjectProtocol?

    private var currentStep: OnboardingStep = .accessibility
    private var currentState: OnboardingStepDisplayState = .pending(statusHint: nil)
    private var isOpen = false
    private var isStandaloneMode = false
    private var isDetachedPlacement = false
    private var userDraggedDetachedFrame = false
    private var isApplyingProgrammaticFrame = false
    private var isRelaunchingForTCC = false
    private var repairAvailable = false
    private var confirmation: NSAlert?
    var isIdleForRepair: () -> Bool = { false }
    private lazy var repair = makeRepair()

    private func makeRepair() -> AccessibilityRepair {
        AccessibilityRepair(
            permission: { Self.permissionState(for: .accessibility) },
            isIdle: { [weak self] in self?.isIdleForRepair() == true },
            isCurrent: { [weak self] in self?.canRepairCurrentStep == true },
            verify: { await ComputerIdentity.verified() },
            confirm: { [weak self] in await self?.confirmRepair() == true },
            execute: { command in await Self.refreshDecision(command) },
            requestConsent: { [weak self] in self?.requestFreshConsent() },
            changed: { [weak self] phase in self?.refreshRepairUI(phase) }
        )
    }

    public var onDismissed: (() -> Void)?
    public var onRequestManagedRestart: ((String) -> Void)?
    public var onPermissionGranted: ((OnboardingStep) -> Void)?

    public init(
        discoveryStore: DiscoveryStore,
        configDirOverride: String? = nil,
        isManagedByHost: Bool = false,
        controlKey: String = ""
    ) {
        self.discoveryStore = discoveryStore
        self.configDirOverride = configDirOverride
        self.isManagedByHost = isManagedByHost
        self.controlKey = controlKey

        settingsObserver.onPlacementChanged = { [weak self] placement in
            self?.applyDockPlacement(placement)
        }
        settingsObserver.onScreenParametersChanged = { [weak self] in
            self?.handleScreenParametersChanged()
        }
    }

    deinit {
        pollTimer?.invalidate()
        if let token = windowMoveObserver {
            NotificationCenter.default.removeObserver(token)
        }
    }

    public var activeOnboardingStep: OnboardingStep {
        currentStep
    }

    // MARK: - Read-Only Preflight Status

    public nonisolated static func permissionState(for kind: PermissionKind) -> PermissionState {
        switch kind {
        case .accessibility:
            return AXIsProcessTrusted() ? .granted : .denied
        case .deviceControl:
            return deviceControlState()
        case .input:
            // Input Monitoring: what the listen-only event tap in `PhysicalInputMonitor` needs.
            return SystemPermissionProbe.listenEventAccess() ? .granted : .denied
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

    /// macOS 27.3+: "Device Control and Data Access" — the all-applications Accessibility grant
    /// that gates synthetic desktop input. Earlier systems share the ordinary Accessibility grant.
    public nonisolated static func deviceControlState(
        version: OperatingSystemVersion = ProcessInfo.processInfo.operatingSystemVersion
    ) -> PermissionState {
        let trust = SystemPermissionProbe.accessibilityTrust()
        return DesktopInputPolicy.deviceControlGranted(trust, version: version) ? .granted : .denied
    }

    public nonisolated static func deepLinkURL(for kind: PermissionKind) -> URL? {
        switch kind {
        case .accessibility, .deviceControl:
            return DesktopInputPolicy.controlPaneURL(ProcessInfo.processInfo.operatingSystemVersion)
        case .screenRecording:
            return URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")
        case .microphone:
            return URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone")
        case .input:
            return URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent")
        }
    }

    public nonisolated static func instructions(for kind: PermissionKind, state: PermissionState) -> String {
        if state == .granted {
            return L10n.t("perm.guide.granted")
        }
        switch kind {
        case .accessibility, .deviceControl:
            return L10n.f("perm.guide.accessibility", SystemSettingsAccessoryContentView.controlPaneTitle())
        case .screenRecording:
            return L10n.t("perm.guide.screen_recording")
        case .microphone:
            return L10n.t("perm.guide.microphone")
        case .input:
            return L10n.t("perm.guide.input")
        }
    }

    // MARK: - Native-only Accessibility repair

    func showRepairOption() {
        repairAvailable = true
        if isOpen && currentStep == .accessibility { refreshRepairUI(repair.phase) }
    }

    private var canRepairCurrentStep: Bool {
        guard repairAvailable, isOpen, !isRelaunchingForTCC, currentStep == .accessibility,
              case .pending = currentState, accessoryPanel?.isVisible == true else { return false }
        return true
    }

    private func refreshRepairUI(_ phase: AccessibilityRepair.Phase) {
        guard isOpen, currentStep == .accessibility else { return }
        contentView?.repairPhase = phase
        if phase == .granted {
            dismissConfirmation()
            currentState = .granted
            arrowController.hide()
        }
        updateCurrentPanelHeight()
    }

    private func confirmRepair() async -> Bool {
        guard canRepairCurrentStep, let panel = accessoryPanel,
              panel.attachedSheet == nil, confirmation == nil else { return false }
        let alert = RepairConfirmation.makeAlert()
        confirmation = alert
        let response = await alert.beginSheetModal(for: panel)
        guard confirmation === alert else { return false }
        confirmation = nil
        return response == .alertSecondButtonReturn
    }

    private func dismissConfirmation() {
        guard let alert = confirmation else { return }
        confirmation = nil
        if let parent = alert.window.sheetParent {
            parent.endSheet(alert.window, returnCode: .cancel)
        }
    }

    private func invalidateRepair() {
        repair.invalidate()
        dismissConfirmation()
        contentView?.repairPhase = repairAvailable ? .ready : nil
    }

    private static func refreshDecision(_ command: AccessibilityRepair.Command) async -> Bool {
        #if DEBUG
        return false
        #else
        // Spawn immediately after the final live check on the UI actor. Only the
        // termination callback resumes us; never wait for the utility on that actor.
        let process = Process()
        process.executableURL = command.executable
        process.arguments = command.arguments
        process.environment = [:]
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        return await withCheckedContinuation { continuation in
            process.terminationHandler = { completed in
                continuation.resume(returning: completed.terminationReason == .exit && completed.terminationStatus == 0)
            }
            do { try process.run() }
            catch { continuation.resume(returning: false) }
        }
        #endif
    }

    private func requestFreshConsent() {
        #if !DEBUG
        // AX prompts asynchronously; neither this return nor exit 0 is a grant.
        let prompt = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
        _ = AXIsProcessTrustedWithOptions([prompt: true] as CFDictionary)
        showConsentPane()
        #endif
    }

    private func showConsentPane() {
        guard canRepairCurrentStep, let url = Self.deepLinkURL(for: .accessibility) else { return }
        // Don't re-enter openOnboarding: the same attempt must stay in waiting
        // until live AX preflight changes, even if Settings is opened repeatedly.
        var opened = NSWorkspace.shared.open(url)
        if !opened, url != DesktopInputPolicy.legacyAccessibilityURL {
            // The macOS 27.3 pane anchor may not resolve on every build; fall back to the
            // legacy Accessibility anchor, which still lands on the renamed pane.
            opened = NSWorkspace.shared.open(DesktopInputPolicy.legacyAccessibilityURL)
        }
        if opened, isStandaloneMode {
            isStandaloneMode = false
            settingsObserver.start(panelHeight: accessoryPanel?.frame.height ?? SystemSettingsAccessoryContentView.nominalHeight)
        }
    }

    // MARK: - Public Onboarding Flow

    /// Starts onboarding for a specific permission (only called from deliberate direct UI setup!).
    /// Returns whether System Settings was opened.
    @discardableResult
    public func openOnboarding(for kind: PermissionKind, openSystemSettings: Bool = true) -> Bool {
        let step: OnboardingStep
        switch kind {
        case .accessibility: step = .accessibility
        case .deviceControl: step = .deviceControl
        case .screenRecording: step = .screenRecording
        case .microphone: step = .microphone
        case .input: step = .input
        }
        currentStep = step

        let state = Self.permissionState(for: kind)
        if kind == .screenRecording && state != .granted && openSystemSettings {
            // Explicit, deliberate-setup request: surfaces the macOS Screen Recording prompt
            // backed by `NSScreenCaptureUsageDescription` (previously only the first
            // ScreenCaptureKit call prompted implicitly). macOS never re-prompts a denial.
            SystemPermissionProbe.requestScreenCaptureAccess()
        }
        var opened = false
        var useStandalone = false

        if kind == .microphone && (state == .notDetermined || state == .granted || !openSystemSettings) {
            // Standalone Microphone prompt / status view: NEVER suspend just because System Settings
            // happens to be open in the background!
            useStandalone = true
            opened = false
        } else if openSystemSettings, let url = Self.deepLinkURL(for: kind) {
            opened = NSWorkspace.shared.open(url)
            if !opened, kind == .accessibility || kind == .deviceControl,
               url != DesktopInputPolicy.legacyAccessibilityURL
            {
                opened = NSWorkspace.shared.open(DesktopInputPolicy.legacyAccessibilityURL)
            }
        } else if !openSystemSettings {
            useStandalone = true
        }

        let initialHint: String?
        if openSystemSettings && !opened && kind != .microphone {
            initialHint = L10n.f("perm.status.open_pane_hint", SystemSettingsAccessoryContentView.title(for: step))
        } else {
            initialHint = nil
        }

        presentStep(step, initialHint: initialHint, standalone: useStandalone)
        return opened
    }

    /// Resumes onboarding cleanly ONCE after `--after-tcc-restart`, rechecking live preflight
    /// before showing granted. Never restores listening or leases!
    public func resumeAfterTCCRestart() {
        guard let checkpoint = discoveryStore.consumeRestartCheckpoint() else { return }
        let step = OnboardingStep(rawValue: checkpoint.step) ?? .screenRecording
        currentStep = step
        let granted = Self.permissionState(for: Self.permissionKind(for: step)) == .granted
        presentStep(
            step,
            initialHint: nil,
            standalone: true,
            forcedState: granted ? .granted : .stillOffAfterRestart
        )
    }

    /// The permission kind a given onboarding step probes and guides.
    nonisolated static func permissionKind(for step: OnboardingStep) -> PermissionKind {
        switch step {
        case .accessibility: return .accessibility
        case .deviceControl: return .deviceControl
        case .screenRecording: return .screenRecording
        case .microphone: return .microphone
        case .input: return .input
        }
    }

    /// Closes the onboarding panel if it is currently showing a completed Microphone step,
    /// so a user who clicked "Allow" in macOS's prompt and immediately clicks the Pill mic
    /// does not leave a stale permission card open.
    public func closeIfCompletedMicrophoneStep() {
        guard isOpen, currentStep == .microphone, Self.permissionState(for: .microphone) == .granted else { return }
        close()
    }

    /// Closes the onboarding panel cleanly without revoking any existing permission grants.
    public func close() {
        isOpen = false
        invalidateRepair()
        isStandaloneMode = false
        isDetachedPlacement = false
        userDraggedDetachedFrame = false
        pollTimer?.invalidate()
        pollTimer = nil
        settingsObserver.stop()
        arrowController.hide()
        accessoryPanel?.orderOut(nil)
        onDismissed?()
    }

    /// Persists `restart-checkpoint.json` (`0600`) for `/restart` or TCC termination.
    public func checkpointForRestart(reason: String = "after_tcc_restart") {
        invalidateRepair()
        currentState = .restartingForTCC
        if let cv = contentView {
            let h = cv.configure(step: currentStep, state: .restartingForTCC)
            if isStandaloneMode {
                repositionStandalone(height: h)
            } else {
                settingsObserver.updatePanelHeight(h)
            }
        }
        arrowController.hide()
        try? discoveryStore.saveRestartCheckpoint(step: currentStep.rawValue, reason: reason)
    }

    /// Single restart owner path for TCC Screen Recording restart:
    /// - Managed by Electron (`isManagedByHost == true`): checkpoints and emits `restart_requested`
    ///   over `/direct/events` so Electron `ComputerHostManager` performs the single restart cleanly.
    /// - Standalone (`isManagedByHost == false`): checkpoints and performs ONE deduplicated direct
    ///   executable respawn with a `0600` one-shot control token file (NEVER `/usr/bin/open`).
    public func requestSingleOwnerTCCRestart(reason: String = "after_tcc_restart") {
        guard !isRelaunchingForTCC else { return }
        isRelaunchingForTCC = true
        checkpointForRestart(reason: reason)

        if isManagedByHost {
            onRequestManagedRestart?(reason)
        } else {
            respawnStandaloneSelf(reason: reason)
        }
    }

    /// Directly respawns the companion binary with preserved control key via a `0600` one-shot
    /// token file (ONLY used when `respawn_self == true` or standalone non-Electron mode).
    public func respawnStandaloneSelf(reason: String = "after_tcc_restart") {
        guard let execURL = Bundle.main.executableURL else { return }
        let proc = Process()
        proc.executableURL = execURL
        var args: [String] = []
        if reason == "after_tcc_restart" {
            args.append("--after-tcc-restart")
        }
        if let cfg = configDirOverride, !cfg.isEmpty {
            args.append(contentsOf: ["--config-dir", cfg])
        }
        if !controlKey.isEmpty,
           let tokenURL = try? discoveryStore.writeOneShotControlToken(controlKey)
        {
            args.append(contentsOf: ["--control-key-file", tokenURL.path])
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

    private func presentStep(
        _ step: OnboardingStep,
        initialHint: String?,
        standalone: Bool,
        forcedState: OnboardingStepDisplayState? = nil
    ) {
        currentStep = step
        isStandaloneMode = standalone
        userDraggedDetachedFrame = false
        if let forcedState {
            currentState = forcedState
        } else {
            let preflight = currentStepPermissionState()
            switch preflight {
            case .granted:
                currentState = .granted
            case .denied where step == .microphone:
                currentState = .denied
            default:
                currentState = .pending(statusHint: initialHint)
            }
        }

        ensurePanelBuilt()
        invalidateRepair()
        let requiredHeight = contentView?.configure(step: step, state: currentState)
            ?? SystemSettingsAccessoryContentView.nominalHeight

        isOpen = true
        if isStandaloneMode {
            settingsObserver.stop()
            arrowController.hide()
            isDetachedPlacement = true
            accessoryPanel?.setDetachedMovable(true)
            repositionStandalone(height: requiredHeight)
            accessoryPanel?.orderFrontRegardless()
        } else {
            settingsObserver.start(panelHeight: requiredHeight)
        }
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

        windowMoveObserver = NotificationCenter.default.addObserver(
            forName: NSWindow.didMoveNotification,
            object: panel,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                guard let self, !self.isApplyingProgrammaticFrame, self.isDetachedPlacement else { return }
                self.userDraggedDetachedFrame = true
            }
        }

        let surface = NativeGlassSurfaceView(
            frame: NSRect(origin: .zero, size: frame.size),
            cornerRadius: SystemSettingsAccessoryContentView.cornerRadius
        )
        surface.autoresizingMask = [.width, .height]

        let cv = SystemSettingsAccessoryContentView(frame: NSRect(origin: .zero, size: frame.size))
        cv.autoresizingMask = [.width, .height]
        cv.onRepair = { [weak self] in
            guard let self, self.canRepairCurrentStep else { return }
            self.repair.begin()
        }
        cv.onShowConsentPane = { [weak self] in self?.showConsentPane() }
        cv.onShowInFinder = { [weak self] in
            self?.revealAppInFinderOrOpenSettings()
        }
        cv.onDropRejected = { [weak self] in
            // A drag can end after the live poll has already observed a grant.
            // Never let delayed drag feedback replace a newer permission state.
            guard let self, self.isOpen, self.currentStep != .microphone,
                  case .pending = self.currentState else { return }
            self.currentState = .pending(statusHint: L10n.t("perm.status.drop_rejected"))
            self.updateCurrentPanelHeight()
        }
        cv.onPrimaryAction = { [weak self] in
            self?.handlePrimaryAction()
        }
        cv.onSecondaryAction = { [weak self] in
            self?.close()
        }
        cv.onRestartCompanion = { [weak self] in
            self?.requestSingleOwnerTCCRestart(reason: "after_tcc_restart")
        }
        cv.onReopenSettings = { [weak self] in
            self?.reopenSettingsForCurrentStep()
        }
        cv.onFinishAccessibilityOnly = { [weak self] in
            self?.finishAccessibilityOnly()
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
                        if granted {
                            self.onPermissionGranted?(.microphone)
                        }
                        guard self.isOpen, self.currentStep == .microphone else { return }
                        self.currentState = granted ? .granted : .denied
                        self.updateCurrentPanelHeight()
                    }
                }
            } else if status == .denied {
                openMicrophoneSystemSettingsAndDock()
            }

        case (.microphone, .denied):
            openMicrophoneSystemSettingsAndDock()

        default:
            break
        }
    }

    private func openMicrophoneSystemSettingsAndDock() {
        if let url = Self.deepLinkURL(for: .microphone) {
            _ = NSWorkspace.shared.open(url)
        }
        isStandaloneMode = false
        userDraggedDetachedFrame = false
        let h = contentView?.configure(step: .microphone, state: currentState)
            ?? SystemSettingsAccessoryContentView.nominalHeight
        settingsObserver.start(panelHeight: h)
    }

    private func reopenSettingsForCurrentStep() {
        _ = openOnboarding(for: Self.permissionKind(for: currentStep), openSystemSettings: true)
    }

    private func finishAccessibilityOnly() {
        close()
    }

    private func revealAppInFinderOrOpenSettings() {
        if currentStep == .microphone {
            openMicrophoneSystemSettingsAndDock()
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

    /// Re-evaluates live TCC state on EVERY poll tick so both newly granted permissions
    /// AND live revocations update immediately (never stuck showing granted!).
    public func pollPermissionOnce() {
        guard isOpen, currentState != .restartingForTCC else { return }
        let liveState = currentStepPermissionState()
        let nextDisplayState: OnboardingStepDisplayState?

        switch liveState {
        case .granted:
            nextDisplayState = (currentState != .granted) ? .granted : nil
        case .denied, .restricted:
            if currentStep == .microphone {
                nextDisplayState = (currentState != .denied) ? .denied : nil
            } else if currentState == .granted {
                // Revoked Accessibility or Screen Recording immediately leaves granted state!
                nextDisplayState = .pending(statusHint: nil)
            } else {
                nextDisplayState = nil
            }
        case .notDetermined, .unsupported, .unknown:
            if currentState == .granted || currentState == .denied {
                nextDisplayState = .pending(statusHint: nil)
            } else {
                nextDisplayState = nil
            }
        }

        if let nextDisplayState {
            if currentStep == .accessibility, repairAvailable {
                if nextDisplayState == .granted {
                    repair.observedGrant()
                    return
                }
                invalidateRepair()
            }
            currentState = nextDisplayState
            updateCurrentPanelHeight()
            if nextDisplayState == .granted {
                arrowController.hide()
                onPermissionGranted?(currentStep)
            } else if !isStandaloneMode {
                settingsObserver.pollOnce()
            }
        }
    }

    private func updateCurrentPanelHeight() {
        let h = contentView?.configure(step: currentStep, state: currentState)
            ?? SystemSettingsAccessoryContentView.nominalHeight
        if isStandaloneMode {
            repositionStandalone(height: h)
        } else {
            settingsObserver.updatePanelHeight(h)
        }
    }

    private func handleScreenParametersChanged() {
        guard isOpen else { return }
        userDraggedDetachedFrame = false
        if isStandaloneMode {
            let h = contentView?.configure(step: currentStep, state: currentState)
                ?? SystemSettingsAccessoryContentView.nominalHeight
            repositionStandalone(height: h)
        }
    }

    private func repositionStandalone(height: CGFloat) {
        guard let panel = accessoryPanel else { return }
        if userDraggedDetachedFrame {
            // Preserve user-dragged position while adjusting height cleanly.
            var f = panel.frame
            let topY = f.maxY
            f.size.height = height
            f.origin.y = topY - height
            setPanelFrameProgrammatically(panel, frame: f)
            return
        }
        let targetFrame = SystemSettingsObserver.computeStandalonePlacement(panelHeight: height)
        setPanelFrameProgrammatically(panel, frame: targetFrame)
    }

    private func setPanelFrameProgrammatically(_ panel: SystemSettingsAccessoryPanel, frame: NSRect) {
        isApplyingProgrammaticFrame = true
        panel.setFrame(frame, display: true)
        isApplyingProgrammaticFrame = false
    }

    private func currentStepPermissionState() -> PermissionState {
        Self.permissionState(for: Self.permissionKind(for: currentStep))
    }

    private func applyDockPlacement(_ placement: DockPlacement) {
        guard isOpen, !isStandaloneMode, let panel = accessoryPanel else { return }
        let showArrow = (currentStep != .microphone && currentState != .granted && currentState != .restartingForTCC)

        switch placement {
        case .suspended:
            // A hidden sheet must not leave a confirmation queued for later.
            if repair.phase == .checking || repair.phase == .confirming || repair.phase == .refreshing {
                invalidateRepair()
                updateCurrentPanelHeight()
            }
            isDetachedPlacement = false
            panel.orderOut(nil)
            arrowController.hide()

        case let .right(panelFrame, arrowFrame):
            isDetachedPlacement = false
            userDraggedDetachedFrame = false
            panel.setDetachedMovable(false)
            setPanelFrameProgrammatically(panel, frame: panelFrame)
            panel.orderFrontRegardless()
            if showArrow {
                arrowController.show(frame: arrowFrame, direction: .left)
            } else {
                arrowController.hide()
            }

        case let .left(panelFrame, arrowFrame):
            isDetachedPlacement = false
            userDraggedDetachedFrame = false
            panel.setDetachedMovable(false)
            setPanelFrameProgrammatically(panel, frame: panelFrame)
            panel.orderFrontRegardless()
            if showArrow {
                arrowController.show(frame: arrowFrame, direction: .right)
            } else {
                arrowController.hide()
            }

        case let .below(panelFrame, arrowFrame):
            isDetachedPlacement = false
            userDraggedDetachedFrame = false
            panel.setDetachedMovable(false)
            setPanelFrameProgrammatically(panel, frame: panelFrame)
            panel.orderFrontRegardless()
            if showArrow {
                arrowController.show(frame: arrowFrame, direction: .up)
            } else {
                arrowController.hide()
            }

        case let .above(panelFrame, arrowFrame):
            isDetachedPlacement = false
            userDraggedDetachedFrame = false
            panel.setDetachedMovable(false)
            setPanelFrameProgrammatically(panel, frame: panelFrame)
            panel.orderFrontRegardless()
            if showArrow {
                arrowController.show(frame: arrowFrame, direction: .down)
            } else {
                arrowController.hide()
            }

        case let .detached(panelFrame):
            isDetachedPlacement = true
            panel.setDetachedMovable(true)
            if !userDraggedDetachedFrame {
                setPanelFrameProgrammatically(panel, frame: panelFrame)
            } else {
                // Keep user's dragged position, only resizing height if needed.
                var f = panel.frame
                let topY = f.maxY
                f.size.height = panelFrame.height
                f.origin.y = topY - panelFrame.height
                setPanelFrameProgrammatically(panel, frame: f)
            }
            panel.orderFrontRegardless()
            arrowController.hide()
        }
    }
}
