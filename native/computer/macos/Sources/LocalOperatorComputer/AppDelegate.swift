import AppKit
import Foundation
import ComputerCore

/// Launch configuration parsed from CLI flags before NSApplication starts.
public struct CompanionLaunchOptions: Sendable {
    public let configDirOverride: String?
    public let controlKeyOverride: String?
    public let afterTCCRestart: Bool
    public let openPermissionsWizard: Bool

    public init(
        configDirOverride: String? = nil,
        controlKeyOverride: String? = nil,
        afterTCCRestart: Bool = false,
        openPermissionsWizard: Bool = false
    ) {
        self.configDirOverride = configDirOverride
        self.controlKeyOverride = controlKeyOverride
        self.afterTCCRestart = afterTCCRestart
        self.openPermissionsWizard = openPermissionsWizard
    }
}

/// Top-level native companion AppDelegate & `ComputerHostHandler`.
///
/// Enforces EVERY locked safety & UX invariant:
/// - Single HTTP/1.1 daemon on `127.0.0.1:0` with atomic `0700`/`0600` `host.json` discovery.
/// - Strict `agent_tool` silence: `invocation_source == .agentTool` NEVER spawns any window,
///   focus change, cursor highlight, speech, or onboarding sheet.
/// - Zero idle capture & zero idle mic (`SCStream` and `AVAudioEngine` remain nil/closed until opted in).
/// - Human-first yield: physical input or `⌘.` emergency stop immediately revokes any active lease,
///   tears down Tier 2 stream, releases held inputs, stops mic/playback, and never auto-resumes.
public final class CompanionAppDelegate: NSObject, NSApplicationDelegate, ComputerHostHandler, @unchecked Sendable {
    private let options: CompanionLaunchOptions
    private let instanceId: String
    private let sessionKey: String
    private let controlKey: String
    private let appVersion: String

    private let discoveryStore: DiscoveryStore
    private let policyEngine: PolicyEngine
    private let diffEngine: AXDiffEngine
    private let leaseManager: LeaseManager
    private let axEngine: AccessibilityEngine
    private let captureEngine: ScreenCaptureEngine
    private let physicalMonitor: PhysicalInputMonitor
    private let inputEngine: InputEngine
    private let hotkeyManager: HotkeyManager
    private let voiceManager: VoiceCaptureManager

    private var httpServer: ComputerHTTPServer?
    private var pillController: PillWindowController?
    private var cardController: ResponseCardController?
    private var permissionCoordinator: PermissionCoordinator?
    private var signalSources: [DispatchSourceSignal] = []

    private let stateLock = NSLock()
    private var ready = false
    private var activeDirectBindingId: String?
    private var directTaskState: PillTaskState = .idle
    private var currentMicState: MicCaptureState = .off

    public init(options: CompanionLaunchOptions) {
        self.options = options
        self.instanceId = UUID().uuidString.lowercased()
        self.sessionKey = DiscoveryStore.generateHexKey(byteCount: 32)
        // Private direct-control token: passed via private env/flag at launch, else generated in-process.
        if let provided = options.controlKeyOverride, !provided.isEmpty {
            self.controlKey = provided
        } else if let envControl = ProcessInfo.processInfo.environment["LOCAL_OPERATOR_COMPUTER_CONTROL_KEY"],
                  !envControl.isEmpty
        {
            self.controlKey = envControl
        } else {
            self.controlKey = DiscoveryStore.generateHexKey(byteCount: 32)
        }
        self.appVersion = (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String)
            ?? ComputerProtocol.defaultAppVersion

        let configURL = DiscoveryStore.defaultConfigDir(overridePath: options.configDirOverride)
        self.discoveryStore = DiscoveryStore(configDir: configURL)
        self.policyEngine = Self.loadPolicyEngine(configDir: configURL)
        self.diffEngine = AXDiffEngine()
        self.leaseManager = LeaseManager()
        self.axEngine = AccessibilityEngine(policy: policyEngine, diffEngine: diffEngine)
        self.captureEngine = ScreenCaptureEngine(policy: policyEngine)
        self.physicalMonitor = PhysicalInputMonitor()
        self.inputEngine = InputEngine(
            policy: policyEngine,
            leaseManager: leaseManager,
            axEngine: axEngine,
            captureEngine: captureEngine,
            physicalMonitor: physicalMonitor
        )
        self.hotkeyManager = HotkeyManager()
        self.voiceManager = VoiceCaptureManager()

        super.init()
    }

    private static func loadPolicyEngine(configDir: URL) -> PolicyEngine {
        let policyURL = configDir.appendingPathComponent("computer-use-policy.json")
        if let data = try? Data(contentsOf: policyURL),
           let cfg = try? JSONDecoder().decode(UserPolicyConfig.self, from: data)
        {
            return PolicyEngine(userConfig: cfg)
        }
        return PolicyEngine()
    }

    // MARK: - NSApplicationDelegate

    public func applicationDidFinishLaunching(_ notification: Notification) {
        installSignalHandlers()

        Task { @MainActor in
            self.setupMainActorControllers()
            self.wireSafetyCallbacks()
            await self.startRPCServer()

            if self.options.afterTCCRestart {
                // Resume ONLY the saved onboarding wizard step (never listening or lease).
                self.permissionCoordinator?.resumeAfterTCCRestart()
            } else if self.options.openPermissionsWizard {
                self.permissionCoordinator?.openOnboarding(for: .accessibility)
            }
        }
    }

    public func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        // Check if TCC Screen Recording is requesting quit-and-reopen during onboarding.
        MainActor.assumeIsolated {
            if self.permissionCoordinator?.shouldCheckpointOnTermination == true {
                self.permissionCoordinator?.prepareAndRelaunchCompanionOnlyForTCC()
            }
        }
        shutdownCleanly()
        return .terminateNow
    }

    public func applicationWillTerminate(_ notification: Notification) {
        shutdownCleanly()
    }

    @MainActor
    private func setupMainActorControllers() {
        let pill = PillWindowController()
        let card = ResponseCardController()
        let perms = PermissionCoordinator(
            discoveryStore: discoveryStore,
            configDirOverride: options.configDirOverride
        )

        pill.onSubmit = { [weak self] text in
            guard let self else { return }
            self.stateLock.lock()
            let binding = self.activeDirectBindingId ?? "direct-local"
            self.activeDirectBindingId = binding
            self.directTaskState = .thinking(step: "Sending instruction…")
            let mic = self.currentMicState
            self.stateLock.unlock()

            pill.updateState(source: .directUI, micState: mic, taskState: .thinking(step: "Sending instruction…"))
            pill.clearDraft()
            if let pillFrame = pill.currentFrame {
                card.display(
                    source: .directUI,
                    pillFrame: pillFrame,
                    text: "",
                    step: "Sending instruction…",
                    speaking: false,
                    persist: true
                )
            }
            // Emit notification to parent host bridge if listening.
            DistributedNotificationCenter.default().postNotificationName(
                Notification.Name("com.local-operator.computer.direct.submit"),
                object: nil,
                userInfo: ["binding_id": binding, "text": text],
                deliverImmediately: true
            )
        }

        pill.onToggleMic = { [weak self] in
            guard let self else { return }
            self.toggleDirectVoiceFromUI()
        }

        pill.onStop = { [weak self] in
            self?.performEmergencyStop(reason: "Stopped by user from pill.")
        }

        pill.onEscape = { [weak self] in
            self?.handlePillEscape()
        }

        self.pillController = pill
        self.cardController = card
        self.permissionCoordinator = perms
    }

    private func wireSafetyCallbacks() {
        // 1. Synchronous lease revocation teardown (Tier 2 stream stop + held input release + disarm monitors).
        leaseManager.setRevocationHandler { [weak self] lease, reason in
            guard let self else { return }
            if lease.mode == .stream {
                self.captureEngine.stopTier2StreamSync()
            }
            self.inputEngine.releaseAllHeldInputs()
            self.physicalMonitor.setLeaseActive(false)
            self.hotkeyManager.setEmergencyStopActive(false)

            if reason == "user_interrupted" {
                self.handleDirectUIPausedIfActive()
            }
        }

        // 2. Physical user input monitor -> instant yield (`user_interrupted`), never auto-resume.
        physicalMonitor.setInterruptHandler { [weak self] reason in
            self?.leaseManager.interruptByUser(reason: reason)
        }

        // 3. Carbon HotkeyManager: summon pill directly (native user gesture) and ⌘. emergency stop.
        hotkeyManager.setHandlers(
            onSummon: { [weak self] in
                Task { @MainActor in
                    self?.pillController?.show(source: .directUI, focusField: true)
                }
            },
            onEmergencyStop: { [weak self] in
                self?.performEmergencyStop(reason: "Emergency stop (⌘.) pressed by user.")
            }
        )

        // 4. VoiceCaptureManager callbacks: speech envelope + instant barge-in + utterance dispatch.
        voiceManager.setCallbacks(
            onSpeechStateChanged: { [weak self] detected in
                guard let self else { return }
                self.stateLock.lock()
                self.currentMicState = detected ? .speechDetected : (self.voiceManager.isListening ? .listening : .off)
                let mic = self.currentMicState
                let task = self.directTaskState
                self.stateLock.unlock()

                Task { @MainActor in
                    self.pillController?.updateState(source: .directUI, micState: mic, taskState: task)
                }
            },
            onBargeIn: { [weak self] in
                guard let self else { return }
                // Speech onset while speaking cuts playback immediately!
                self.stateLock.lock()
                if case .speaking = self.directTaskState {
                    self.directTaskState = .idle
                }
                let mic = self.currentMicState
                let task = self.directTaskState
                self.stateLock.unlock()
                DistributedNotificationCenter.default().postNotificationName(
                    Notification.Name("com.local-operator.computer.voice.barge_in"),
                    object: nil,
                    userInfo: nil,
                    deliverImmediately: true
                )
                Task { @MainActor in
                    self.pillController?.updateState(source: .directUI, micState: mic, taskState: task)
                }
            },
            onUtterance: { utterance in
                // Emit completed utterance WAV (base64) to bound Electron/backend bridge.
                DistributedNotificationCenter.default().postNotificationName(
                    Notification.Name("com.local-operator.computer.voice.utterance"),
                    object: nil,
                    userInfo: [
                        "binding_id": utterance.bindingId,
                        "duration_s": utterance.durationSeconds,
                        "wav_base64": utterance.wavData.base64EncodedString(),
                    ],
                    deliverImmediately: true
                )
            }
        )
    }

    private func startRPCServer() async {
        let server = ComputerHTTPServer(
            instanceId: instanceId,
            sessionKey: sessionKey,
            controlKey: controlKey,
            handler: self
        )
        do {
            let port = try await server.start()
            self.httpServer = server

            let now = Date().timeIntervalSince1970
            #if arch(arm64)
            let arch = "arm64"
            #else
            let arch = "x64"
            #endif

            let record = DiscoveryRecord(
                instanceId: instanceId,
                pid: ProcessInfo.processInfo.processIdentifier,
                port: port,
                sessionKey: sessionKey,
                platform: "darwin",
                arch: arch,
                appVersion: appVersion,
                bundleId: ComputerProtocol.bundleID,
                startedAt: now,
                heartbeatAt: now,
                capabilities: ComputerProtocol.defaultCapabilities
            )
            try discoveryStore.publish(record: record)

            stateLock.withLock {
                ready = true
            }
        } catch {
            fputs("LocalOperatorComputer fatal: failed to start HTTP server: \(error)\n", stderr)
            await MainActor.run {
                NSApplication.shared.terminate(nil)
            }
        }
    }

    private func shutdownCleanly() {
        stateLock.lock()
        ready = false
        stateLock.unlock()

        voiceManager.disable()
        captureEngine.stopTier2StreamSync()
        inputEngine.releaseAllHeldInputs()
        physicalMonitor.stop()
        hotkeyManager.unregisterAll()
        httpServer?.stop()
        httpServer = nil
        discoveryStore.removeIfOwned(instanceId: instanceId)
    }

    private func installSignalHandlers() {
        for sig in [SIGTERM, SIGINT] {
            signal(sig, SIG_IGN)
            let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
            src.setEventHandler { [weak self] in
                self?.shutdownCleanly()
                exit(0)
            }
            src.resume()
            signalSources.append(src)
        }
    }

    // MARK: - Direct UI Control Actions

    @MainActor
    private func toggleDirectVoiceFromUI() {
        if voiceManager.isListening {
            voiceManager.disable()
            stateLock.lock()
            currentMicState = .off
            let task = directTaskState
            stateLock.unlock()
            pillController?.updateState(source: .directUI, micState: .off, taskState: task)
            return
        }

        let micPerm = PermissionCoordinator.permissionState(for: .microphone)
        if micPerm != .granted {
            // Deliberate voice enable opens Microphone onboarding step.
            permissionCoordinator?.openOnboarding(for: .microphone)
            return
        }

        stateLock.withLock {
            let binding = activeDirectBindingId ?? "direct-local"
            activeDirectBindingId = binding
        }
        let binding = stateLock.withLock { activeDirectBindingId ?? "direct-local" }

        do {
            try voiceManager.enable(bindingId: binding)
            let task = stateLock.withLock { () -> PillTaskState in
                currentMicState = .listening
                return directTaskState
            }
            pillController?.updateState(source: .directUI, micState: .listening, taskState: task)
        } catch {
            permissionCoordinator?.openOnboarding(for: .microphone)
        }
    }

    private func performEmergencyStop(reason: String) {
        // Cancel work, release held inputs & lease, stop capture, mic, and playback.
        _ = leaseManager.interruptByUser(reason: reason)
        captureEngine.stopTier2StreamSync()
        inputEngine.releaseAllHeldInputs()
        voiceManager.disable()
        hotkeyManager.setEmergencyStopActive(false)
        handleDirectUIPausedIfActive()
    }

    private func handleDirectUIPausedIfActive() {
        stateLock.lock()
        let hasDirect = activeDirectBindingId != nil
        if hasDirect {
            directTaskState = .paused
            currentMicState = .off
        }
        stateLock.unlock()

        guard hasDirect else { return }
        Task { @MainActor in
            guard let pill = self.pillController, pill.isVisible else { return }
            pill.updateState(source: .directUI, micState: .off, taskState: .paused)
            if let frame = pill.currentFrame {
                self.cardController?.display(
                    source: .directUI,
                    pillFrame: frame,
                    text: "Paused. Enter a new instruction to resume.",
                    step: nil,
                    speaking: false,
                    persist: true
                )
            }
        }
    }

    @MainActor
    private func handlePillEscape() {
        stateLock.lock()
        let task = directTaskState
        let listening = voiceManager.isListening
        stateLock.unlock()

        switch task {
        case .thinking:
            // Esc during work interrupts and yields desktop control.
            performEmergencyStop(reason: "Interrupted via Esc.")
        case .speaking:
            // Esc during playback stops audio and disarms listening.
            voiceManager.disable()
            stateLock.lock()
            directTaskState = .idle
            currentMicState = .off
            stateLock.unlock()
            pillController?.updateState(source: .directUI, micState: .off, taskState: .idle)
        case .idle, .paused:
            if listening {
                voiceManager.disable()
                stateLock.lock()
                currentMicState = .off
                stateLock.unlock()
                pillController?.updateState(source: .directUI, micState: .off, taskState: .idle)
            } else {
                // At rest: dismiss both windows; never leave hidden listening.
                cardController?.hide(source: .directUI)
                pillController?.hide(source: .directUI)
                stateLock.lock()
                activeDirectBindingId = nil
                directTaskState = .idle
                stateLock.unlock()
            }
        }
    }

    // MARK: - ComputerHostHandler

    public func isReady() async -> Bool {
        stateLock.withLock { ready }
    }

    public func handleStatus(context: AuthenticatedRequestContext, params: StatusParams) async throws -> StatusResult {
        #if arch(arm64)
        let arch = "arm64"
        #else
        let arch = "x64"
        #endif

        let perms = PermissionsSnapshot(
            accessibility: PermissionCoordinator.permissionState(for: .accessibility),
            screenRecording: PermissionCoordinator.permissionState(for: .screenRecording),
            microphone: PermissionCoordinator.permissionState(for: .microphone),
            input: PermissionCoordinator.permissionState(for: .input)
        )
        let frontmost = await MainActor.run {
            NSWorkspace.shared.frontmostApplication?.bundleIdentifier
        }
        let displays = await MainActor.run {
            axEngine.listDisplays()
        }

        return StatusResult(
            platform: "darwin",
            arch: arch,
            appVersion: appVersion,
            capabilities: ComputerProtocol.defaultCapabilities,
            permissions: perms,
            frontmostAppId: frontmost,
            displays: displays,
            activeLease: leaseManager.currentLease(),
            listening: voiceManager.isListening,
            captureTier: captureEngine.currentCaptureTier
        )
    }

    public func handleApps(context: AuthenticatedRequestContext, params: AppsParams) async throws -> AppsResult {
        switch params.operation {
        case .list:
            return await MainActor.run { axEngine.listApps() }

        case .focus:
            guard let target = params.target else {
                throw ComputerAPIError(httpStatus: 400, code: "invalid_params", message: "apps focus requires a target.")
            }
            _ = try leaseManager.validateActiveLease(leaseId: context.leaseId, sessionId: context.sessionId, requiredMode: .input)
            return try await MainActor.run { try axEngine.focusApp(target: target) }

        case .launch:
            guard let target = params.target else {
                throw ComputerAPIError(httpStatus: 400, code: "invalid_params", message: "apps launch requires a target.")
            }
            _ = try leaseManager.validateActiveLease(leaseId: context.leaseId, sessionId: context.sessionId, requiredMode: .input)
            return try await axEngine.launchApp(target: target)
        }
    }

    public func handleObserve(context: AuthenticatedRequestContext, params: ObserveParams) async throws -> ObservationResult {
        let obsId = "obs_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(16).lowercased())"
        let now = Date().timeIntervalSince1970

        switch params.mode {
        case .ax, .axDiff:
            // Strict Tier 0: NEVER calls ScreenCaptureKit!
            let axRes = try axEngine.observeAX(
                target: params.target,
                observationId: obsId,
                mode: params.mode,
                baseObservationId: params.baseObservationId,
                maxDepth: params.maxDepth,
                lineBudget: params.lineBudget
            )
            return ObservationResult(
                observationId: obsId,
                target: params.target,
                mode: params.mode,
                capturedAt: now,
                captureTier: 0,
                windowBounds: axRes.windowBounds,
                tree: axRes.tree,
                frame: nil
            )

        case .windowScreenshot, .screenshot:
            // Strict Tier 1: Single-shot SCScreenshotManager frame (zero persistent SCStream).
            let frame = try await captureEngine.captureSingleFrame(
                observationId: obsId,
                target: params.target,
                windowScoped: (params.mode == .windowScreenshot),
                scale: params.scale
            )
            return ObservationResult(
                observationId: obsId,
                target: params.target,
                mode: params.mode,
                capturedAt: now,
                captureTier: 1,
                windowBounds: frame.windowBounds,
                tree: nil,
                frame: frame
            )
        }
    }

    public func handleAct(context: AuthenticatedRequestContext, params: ActParams) async throws -> ActionReceipt {
        try await inputEngine.execute(
            context: context,
            action: params.action,
            settle: params.settle ?? .none
        )
    }

    public func handleBatch(context: AuthenticatedRequestContext, params: BatchParams) async throws -> BatchResult {
        try await inputEngine.executeBatch(
            context: context,
            actions: params.actions,
            settle: params.settle ?? .none
        )
    }

    public func handleLease(context: AuthenticatedRequestContext, params: LeaseParams) async throws -> LeaseResult {
        switch params.operation {
        case .acquire:
            guard let mode = params.mode, let target = params.target else {
                throw ComputerAPIError(
                    httpStatus: 400,
                    code: "invalid_params",
                    message: "lease acquire requires 'mode' and 'target'."
                )
            }
            let decision = (mode == .input)
                ? policyEngine.evaluateInput(bundleId: target.appId, windowTitle: nil)
                : policyEngine.evaluateObservation(bundleId: target.appId, windowTitle: nil)
            if case let .deny(code, message) = decision {
                throw ComputerAPIError(httpStatus: 403, code: code, message: message)
            }

            let lease = try leaseManager.acquire(
                sessionId: context.sessionId,
                turnId: context.turnId,
                workerId: context.workerId,
                mode: mode,
                target: target,
                ttlSeconds: params.ttlSeconds
            )

            if mode == .input {
                physicalMonitor.setLeaseActive(true)
                hotkeyManager.setEmergencyStopActive(true)
            } else if mode == .stream {
                do {
                    try await captureEngine.startTier2Stream(leaseId: lease.leaseId, target: target)
                } catch {
                    // Roll back lease cleanly if Tier 2 SCStream fails to start.
                    _ = try? leaseManager.release(leaseId: lease.leaseId, sessionId: context.sessionId)
                    throw error
                }
            }
            return LeaseResult(leaseId: lease.leaseId, lease: lease)

        case .renew:
            let lease = try leaseManager.renew(
                leaseId: context.leaseId,
                sessionId: context.sessionId,
                ttlSeconds: params.ttlSeconds
            )
            return LeaseResult(leaseId: lease.leaseId, lease: lease)

        case .release:
            let released = try leaseManager.release(
                leaseId: context.leaseId,
                sessionId: context.sessionId
            )
            return LeaseResult(leaseId: released.leaseId, lease: nil)
        }
    }

    public func handlePermissionsGuide(
        context: AuthenticatedRequestContext,
        params: PermissionsGuideParams
    ) async throws -> PermissionsGuideResult {
        let state = PermissionCoordinator.permissionState(for: params.permission)
        let instructions = PermissionCoordinator.instructions(for: params.permission, state: state)
        let restartRequired = (params.permission == .screenRecording && state != .granted)

        if !params.open {
            // Read-only status query (allowed for both agent_tool and direct_ui; creates ZERO UI).
            return PermissionsGuideResult(
                permission: params.permission,
                state: state,
                opened: false,
                restartRequired: restartRequired,
                instructions: instructions
            )
        }

        // Defense-in-depth gate: never open System Settings or onboarding UI for agent_tool.
        guard context.invocationSource == .directUI, context.hasValidControlKey else {
            throw ComputerAPIError(
                httpStatus: 403,
                code: "source_forbidden",
                message: "Opening permissions UI requires direct_ui authorization."
            )
        }

        let opened = await MainActor.run {
            self.permissionCoordinator?.openOnboarding(for: params.permission) ?? false
        }

        return PermissionsGuideResult(
            permission: params.permission,
            state: state,
            opened: opened,
            restartRequired: restartRequired,
            instructions: instructions
        )
    }

    public func handleHUDShow(context: AuthenticatedRequestContext, params: HUDShowParams) async throws -> HUDVisibilityResult {
        // Hard defense-in-depth gate: agent_tool MUST create zero windows and zero focus changes.
        guard context.invocationSource == .directUI, context.hasValidControlKey else {
            throw ComputerAPIError(httpStatus: 403, code: "source_forbidden", message: "HUD requires direct_ui authorization.")
        }
        stateLock.withLock {
            activeDirectBindingId = params.bindingId
        }

        await MainActor.run {
            self.pillController?.show(source: context.invocationSource, focusField: true)
        }
        return HUDVisibilityResult(visible: true)
    }

    public func handleHUDHide(context: AuthenticatedRequestContext, params: HUDHideParams) async throws -> HUDVisibilityResult {
        guard context.invocationSource == .directUI, context.hasValidControlKey else {
            throw ComputerAPIError(httpStatus: 403, code: "source_forbidden", message: "HUD requires direct_ui authorization.")
        }
        await MainActor.run {
            self.cardController?.hide(source: context.invocationSource)
            self.pillController?.hide(source: context.invocationSource)
        }
        stateLock.withLock {
            if activeDirectBindingId == params.bindingId {
                activeDirectBindingId = nil
            }
        }
        return HUDVisibilityResult(visible: false)
    }

    public func handleHUDDisplay(context: AuthenticatedRequestContext, params: HUDDisplayParams) async throws -> HUDDisplayResult {
        guard context.invocationSource == .directUI, context.hasValidControlKey else {
            throw ComputerAPIError(httpStatus: 403, code: "source_forbidden", message: "HUD requires direct_ui authorization.")
        }

        let taskState: PillTaskState
        let persist: Bool
        if params.speaking == true {
            taskState = .speaking
            persist = true
        } else if let step = params.step, !step.isEmpty {
            taskState = .thinking(step: step)
            persist = true
        } else if params.state == "paused" {
            taskState = .paused
            persist = true
        } else if params.state == "error" {
            taskState = .idle
            persist = true
        } else {
            taskState = .idle
            persist = false
        }

        voiceManager.setPlaybackSpeaking(params.speaking == true)

        let mic = stateLock.withLock { () -> MicCaptureState in
            activeDirectBindingId = params.bindingId
            directTaskState = taskState
            return currentMicState
        }

        await MainActor.run {
            guard let pill = self.pillController else { return }
            if !pill.isVisible {
                // Show pill without stealing focus on progress/answer updates!
                pill.show(source: context.invocationSource, focusField: false)
            }
            pill.updateState(source: context.invocationSource, micState: mic, taskState: taskState)
            if let pillFrame = pill.currentFrame {
                self.cardController?.display(
                    source: context.invocationSource,
                    pillFrame: pillFrame,
                    text: params.text,
                    step: params.step,
                    speaking: params.speaking ?? false,
                    persist: persist
                )
            }
        }
        return HUDDisplayResult(displayed: true)
    }

    public func handleVoiceToggle(context: AuthenticatedRequestContext, params: VoiceToggleParams) async throws -> VoiceToggleResult {
        guard context.invocationSource == .directUI, context.hasValidControlKey else {
            throw ComputerAPIError(httpStatus: 403, code: "source_forbidden", message: "Voice requires direct_ui authorization.")
        }

        if params.enabled {
            try voiceManager.enable(bindingId: params.bindingId)
            let task = stateLock.withLock { () -> PillTaskState in
                activeDirectBindingId = params.bindingId
                currentMicState = .listening
                return directTaskState
            }

            await MainActor.run {
                self.pillController?.show(source: context.invocationSource, focusField: false)
                self.pillController?.updateState(source: context.invocationSource, micState: .listening, taskState: task)
            }
            return VoiceToggleResult(enabled: true, sessionId: context.sessionId)
        } else {
            voiceManager.disable()
            let task = stateLock.withLock { () -> PillTaskState in
                currentMicState = .off
                return directTaskState
            }

            await MainActor.run {
                self.pillController?.updateState(source: context.invocationSource, micState: .off, taskState: task)
            }
            return VoiceToggleResult(enabled: false, sessionId: context.sessionId)
        }
    }

    public func handleRestart(context: AuthenticatedRequestContext, params: RestartParams) async throws -> RestartResult {
        guard context.invocationSource == .directUI, context.hasValidControlKey else {
            throw ComputerAPIError(httpStatus: 403, code: "source_forbidden", message: "Restart requires direct_ui authorization.")
        }
        let oldId = instanceId
        if params.reason == "after_tcc_restart" {
            await MainActor.run {
                self.permissionCoordinator?.prepareAndRelaunchCompanionOnlyForTCC()
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { [weak self] in
                self?.shutdownCleanly()
                NSApplication.shared.terminate(nil)
            }
        } else {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { [weak self] in
                self?.shutdownCleanly()
                NSApplication.shared.terminate(nil)
            }
        }
        return RestartResult(accepted: true, oldInstanceId: oldId)
    }
}
