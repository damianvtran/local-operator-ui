import AppKit
import Carbon
import CoreGraphics
import Darwin
import Foundation
import os
import QuartzCore
import ComputerCore

/// Launch configuration parsed from CLI flags before NSApplication starts.
public struct CompanionLaunchOptions: Sendable {
    public let configDirOverride: String?
    public let controlKeyOverride: String?
    public let controlKeyFileOverride: String?
    public let shortcutOverride: String?
    public let disableHotkey: Bool
    public let afterTCCRestart: Bool
    public let openPermissionsWizard: Bool
    public let managedByHost: Bool
    public let isHeadless: Bool

    public init(
        configDirOverride: String? = nil,
        controlKeyOverride: String? = nil,
        controlKeyFileOverride: String? = nil,
        shortcutOverride: String? = nil,
        disableHotkey: Bool = false,
        afterTCCRestart: Bool = false,
        openPermissionsWizard: Bool = false,
        managedByHost: Bool = false,
        isHeadless: Bool = false
    ) {
        self.configDirOverride = configDirOverride
        self.controlKeyOverride = controlKeyOverride
        self.controlKeyFileOverride = controlKeyFileOverride
        self.shortcutOverride = shortcutOverride
        self.disableHotkey = disableHotkey
        self.afterTCCRestart = afterTCCRestart
        self.openPermissionsWizard = openPermissionsWizard
        self.managedByHost = managedByHost
        self.isHeadless = isHeadless
    }
}

/// Top-level native companion AppDelegate & `ComputerHostHandler`.
///
/// Enforces EVERY locked safety, performance, & UX invariant:
/// - Single HTTP/1.1 Keep-Alive (`TCP_NODELAY`) daemon on `127.0.0.1:0` with atomic `0700`/`0600` `host.json`.
/// - **Lazy UI instantiation (`M2`)**: ZERO `NSWindow`, `CALayer`, `NSTrackingArea`, `PillWindowController`,
///   `ResponseCardController`, or `PermissionCoordinator` allocations at startup until first authorized `direct_ui`
///   request (slashing idle RSS).
/// - **Fast `< 1 ms` `/status` off MainActor (`M1`)**: lock-protected cached displays & frontmost app ID
///   invalidated by system notifications (`didChangeScreenParameters`, `didActivateApplication`).
/// - **Zero `DistributedNotificationCenter` leaks (`U1`/`M7`)**: prompts, voice WAV audio, cancel signals,
///   shortcut deliveries, and restart requests travel exclusively over authenticated `POST /direct/events`
///   and `POST /direct/ack`.
/// - **Strict origin & binding ownership (`U3`)**: `/hud/hide` always closes `VoiceCaptureManager` cleanly;
///   `/hud/display` rejects stale `binding_id` / mismatched `request_id` and never reopens a hidden HUD;
///   `agent_tool` lease interruption never touches unrelated `direct_ui` HUD or mic state.
/// - **Single restart owner (`U4`/`M6`)**: Electron owns restarts by default (`respawn_self == false`);
///   standalone respawn passes the control key via a `0600` one-shot token file, never `/usr/bin/open`.
public final class CompanionAppDelegate: NSObject, NSApplicationDelegate, ComputerHostHandler, @unchecked Sendable {
    private let options: CompanionLaunchOptions
    private let instanceId: String
    private let sessionKey: String
    private let controlKey: String
    private let isManagedByHost: Bool
    private let appVersion: String
    // Advertise only a UI affordance. Never put a repair operation on the RPC surface.
    private let supportsAccessibilityRepair: Task<Bool, Never>

    private let discoveryStore: DiscoveryStore
    @MainActor private var accentMonitor: AccentMonitor?
    private let policyEngine: PolicyEngine
    private let diffEngine: AXDiffEngine
    private let leaseManager: LeaseManager
    private let focusEpoch: FocusEpochTracker
    private let axEngine: AccessibilityEngine
    private let captureEngine: ScreenCaptureEngine
    private let recordingEngine: ScreenRecordingEngine
    private let physicalMonitor: PhysicalInputMonitor
    private let sharedPointer: SharedPointerCoordinator
    private let leaseClients: LeaseClients
    private var cursorOverlay: AgentCursorOverlay { leaseClients.unleased.overlay }
    private let inputEngine: InputEngine
    private let hotkeyManager: HotkeyManager
    private let voiceManager: VoiceCaptureManager
    @MainActor private var voiceStartup: Task<Void, Never>?
    private let directEventQueue: DirectEventQueue
    private let directEventsWaitQueue = DispatchQueue(
        label: "com.local-operator.computer.direct-events-wait",
        qos: .userInteractive,
        attributes: .concurrent
    )

    private var httpServer: ComputerHTTPServer?
    // Lazily instantiated on MainActor ONLY on first authorized direct_ui HUD/wizard request!
    private var pillController: PillWindowController?
    private var cardController: ResponseCardController?
    @MainActor private var hudPassThroughState: HUDPointerPassThroughState?
    private var permissionCoordinator: PermissionCoordinator?
    private var signalSources: [DispatchSourceSignal] = []
    private var workspaceObservers: [NSObjectProtocol] = []

    private let stateLock = NSLock()
    private var ready = false
    private var hudVisible = false
    // A final answer settles the request, not necessarily the binding's background
    // workers. Only a binding that submitted work needs cancellation when idle.
    private var bindingSubmittedWork = false
    private var activeDirectBindingId: String? {
        didSet {
            if oldValue != activeDirectBindingId { bindingSubmittedWork = false }
        }
    }
    private var activeDirectRequestId: String?
    private var pendingSubmitRequestId: String?
    private var pendingSubmitDraft: String?
    private var pendingVoice: (requestId: String, binding: String, capture: VoiceCaptureID?, canReview: Bool)?
    /// In-flight Stage A utterances awaiting `/direct/ack` so back-to-back spoken phrases keep
    /// the processing waveform active until every queued utterance finishes without blocking mic capture.
    private var pendingStageARequestIds: Set<String> = []
    package var pendingStageAUtteranceCountForTesting: Int {
        stateLock.withLock { pendingStageARequestIds.count }
    }
    private var directTaskState: PillTaskState = .idle
    private var currentMicState: MicCaptureState = .off
    private var currentLiveCue: PillLiveCue?
    private var verifyingWatchdogGeneration: UInt64 = 0
    private let verifyingWatchdogTimeoutSeconds: TimeInterval
    @MainActor private var verifyingWatchdogTask: Task<Void, Never>?
    @MainActor package private(set) var lastDirectAckRejectionForTesting: String?
    // Await the exact armed task in headless tests. A guessed delay can race
    // both initial scheduling and cancellation on a loaded AppKit main queue.
    @MainActor package var verifyingWatchdogForTesting: Task<Void, Never>? { verifyingWatchdogTask }
    // Only the operator's direct Computer controls select a mode. A routed enable,
    // live cue, permission grant, HUD show, transient error, or dismissal is not a selection.
    private var prefersDirectVoice = false
    private let persistsVoicePreference: Bool
    package var prefersDirectVoiceForTesting: Bool { stateLock.withLock { prefersDirectVoice } }
    private var voiceMuted = false
    private var hasWarmVoiceSession = false
    /// Monotonic generation bumped on every barge-in, new turn, or dismiss so stale late
    /// deltas and armed 180 ms fallback timers cannot paint over a newer user intent.
    private var hudGeneration: UInt64 = 0
    private var bargeInBlockedRequestId: String?
    private var bargeInPending = false
    /// Saved pre-utterance turn state so Stage A bystander filtering restores an interrupted turn (D7).
    private var previousDirectRequestIdBeforeVoiceUtterance: String?
    private var previousDirectTaskStateBeforeVoiceUtterance: PillTaskState?
    @MainActor private var thinkingFallbackTask: Task<Void, Never>?
    /// Routes a Pill mic press to Electron main while main has declared Voice Lock live mode
    /// available (`host_voice_routing`); otherwise the press enables capture locally as before.
    private let voiceToggleRouter = HostVoiceToggleRouter()
    /// Test hook invoked right after `ensureAppKitBooted()` in `handleCursorState` to exercise
    /// mid-boot lease revocation deterministically without requiring live AppKit startup.
    package var beforeDirectLeaseCursorApplyForTesting: (@Sendable () async -> Void)?

    package func leaseCursorSnapshotForTesting(leaseId: String) -> AgentCursorOverlay.StateSnapshot? {
        leaseClients.client(for: leaseId)?.overlay.snapshot
    }

    package var unleasedCursorSnapshotForTesting: AgentCursorOverlay.StateSnapshot {
        leaseClients.unleased.overlay.snapshot
    }

    // Lock-protected hot snapshot for sub-millisecond off-MainActor `/status`.
    private let statusCacheLock = NSLock()
    private var cachedDisplays: [Display]?
    private var cachedFrontmostAppId: String?
    private var cachedScreenRecordingPerm: PermissionState = .unknown
    private var cachedMicrophonePerm: PermissionState = .unknown
    private var cachedInputPerm: PermissionState = .unknown
    private var cachedDeviceControlPerm: PermissionState = .unknown
    private var permsCachedAt: TimeInterval = 0
    private var permsRefreshInFlight = false
    private let permsCacheTTLSeconds: TimeInterval = 2.0
    private let permsRefreshQueue = DispatchQueue(label: "com.local-operator.computer.perms-refresh", qos: .utility)

    // Lazy AppKit lifecycle state (M2: zero NSApplication/SkyLight/CoreUI RSS while idle!).
    private var daemonServicesStarted = false
    private var appKitStarted = false
    private var appKitTransitionRequested = false
    private var appKitWaiters: [CheckedContinuation<Void, Never>] = []
    private var displayReconfigRegistered = false
    private var supersededByNewerInstance = false
    private var didShutdown = false

    public init(
        options: CompanionLaunchOptions,
        voiceManager: VoiceCaptureManager = VoiceCaptureManager(),
        // Safety net only: self-heal out of `.verifying` when a terminal cue is LOST.
        // Must sit strictly above the daemon's live-turn envelope — its turn deadline is
        // 8 s (`_LIVE_TURN_DEADLINE_S`, which itself emits `status: listening` +
        // `reason: turn_timeout`) and its admission is bounded by a further 20 s
        // (`_LIVE_ADMIT_TIMEOUT_S` = owner ack 15 s + 5 s), so a terminal frame can take
        // up to 28 s. The old 12 s expired mid-admission (live voice 2026-12-25 22:41:58)
        // and reset the Pill to listening before `transcript.admitted` arrived.
        verifyingWatchdogTimeoutSeconds: TimeInterval = 40.0
    ) {
        self.options = options
        self.verifyingWatchdogTimeoutSeconds = verifyingWatchdogTimeoutSeconds
        self.supportsAccessibilityRepair = Task {
            guard !options.isHeadless else { return false }
            return await ComputerIdentity.verified()
        }
        self.instanceId = UUID().uuidString.lowercased()
        self.sessionKey = DiscoveryStore.generateHexKey(byteCount: 32)

        let env = ProcessInfo.processInfo.environment
        // Resolve private direct-control token: one-shot 0600 file -> CLI flag -> private env -> generated.
        // Support both `--managed` CLI flag (used under macOS LaunchServices `/usr/bin/open`
        // where parent env vars may not inherit cleanly) and `LOCAL_OPERATOR_COMPUTER_MANAGED=1`.
        let managedFromLaunch = options.managedByHost || (env["LOCAL_OPERATOR_COMPUTER_MANAGED"] == "1")
        if let tokenPath = options.controlKeyFileOverride,
           let fromFile = DiscoveryStore.consumeOneShotControlToken(atPath: tokenPath)
        {
            self.controlKey = fromFile
            self.isManagedByHost = managedFromLaunch
        } else if let provided = options.controlKeyOverride, !provided.isEmpty {
            self.controlKey = provided
            self.isManagedByHost = true
        } else if let envControl = env["LOCAL_OPERATOR_COMPUTER_CONTROL_KEY"], !envControl.isEmpty {
            self.controlKey = envControl
            self.isManagedByHost = true
        } else {
            self.controlKey = DiscoveryStore.generateHexKey(byteCount: 32)
            self.isManagedByHost = managedFromLaunch
        }

        self.appVersion = (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String)
            ?? ComputerProtocol.defaultAppVersion

        let configURL = DiscoveryStore.defaultConfigDir(overridePath: options.configDirOverride)
        self.discoveryStore = DiscoveryStore(configDir: configURL)
        let persistsVoicePref = !options.isHeadless
            || options.configDirOverride != nil
            || !(env["LOCAL_OPERATOR_CONFIG_DIR"] ?? "").isEmpty
        self.persistsVoicePreference = persistsVoicePref
        self.prefersDirectVoice = persistsVoicePref
            ? (self.discoveryStore.loadVoicePreference()?.prefersDirectVoice ?? false)
            : false
        self.policyEngine = PolicyEngine.load(fromConfigDir: configURL)
        self.diffEngine = AXDiffEngine()
        self.leaseManager = LeaseManager()
        self.focusEpoch = FocusEpochTracker()
        let axEngine = AccessibilityEngine(policy: policyEngine, diffEngine: diffEngine, focusEpoch: focusEpoch)
        self.axEngine = axEngine
        self.captureEngine = ScreenCaptureEngine(
            policy: policyEngine,
            focusEpoch: focusEpoch,
            windowTitleResolver: { [weak axEngine] pid, windowId in
                axEngine?.liveAXWindowTitle(pid: pid, windowId: windowId)
            }
        )
        self.recordingEngine = ScreenRecordingEngine(policy: policyEngine)
        self.physicalMonitor = PhysicalInputMonitor()
        let clients = LeaseClients(headless: options.isHeadless)
        let isHeadless = options.isHeadless
        self.leaseClients = clients
        let sharedPointer = SharedPointerCoordinator(
            physicalMonitor: physicalMonitor,
            driver: isHeadless ? NoOpSharedPointerDriver() : SystemSharedPointerDriver()
        )
        self.sharedPointer = sharedPointer
        self.inputEngine = InputEngine(
            policy: policyEngine,
            leaseManager: leaseManager,
            axEngine: axEngine,
            captureEngine: captureEngine,
            physicalMonitor: physicalMonitor,
            sharedPointer: sharedPointer,
            cursorOverlay: isHeadless ? nil : clients.unleased.overlay,
            cursorForLease: { isHeadless ? nil : clients.client(for: $0.leaseId)?.overlay },
            observations: diffEngine,
            focusEpoch: focusEpoch
        )
        self.hotkeyManager = HotkeyManager(disabledByLaunchFlag: options.disableHotkey)
        self.voiceManager = voiceManager
        self.directEventQueue = DirectEventQueue()

        super.init()
        if !options.isHeadless {
            inputEngine.setHUDPassThroughHook { [weak self] points in
                self?.beginHUDPointerPassThrough(for: points)
            }
        }
        wireVoiceCallbacks()
    }

    /// Temporarily passes synthetic pointer injection bursts through visible `PillPanel` and
    /// `ResponseCardPanel` windows when one or more Quartz target coordinates land underneath them.
    ///
    /// Fast path: skips CoreGraphics window enumeration and any Main Thread hop unless AppKit is
    /// running AND the floating HUD (`hudVisible`) is actually displayed, avoiding unnecessary
    /// main-thread hops on every `agent_tool` or off-HUD click where only `AgentCursorPanel` sits
    /// under the pointer.
    /// Deadlock invariant: invoked by `InputEngine` strictly outside all locks (`LeaseManager.lock`,
    /// `SharedPointerCoordinator.coordinatorLock`, `stateLock`, `cursorMemoryLock`).
    private func beginHUDPointerPassThrough(for points: [CGPoint]) -> (@Sendable () -> Void)? {
        guard !points.isEmpty else { return nil }
        let hasVisibleHUD = stateLock.withLock { appKitStarted && hudVisible }
        guard hasVisibleHUD, AccessibilityEngine.anyPointOverlapsOwnVisibleWindow(points) else {
            return nil
        }
        let acquireOnMain: () -> [ObjectIdentifier] = {
            MainActor.assumeIsolated {
                var panels: [NSPanel] = []
                if let pillPanel = self.pillController?.panelForPassThrough {
                    panels.append(pillPanel)
                }
                if let cardPanel = self.cardController?.panelForPassThrough {
                    panels.append(cardPanel)
                }
                guard !panels.isEmpty else { return [] }
                let state = self.hudPassThroughState ?? {
                    let created = HUDPointerPassThroughState()
                    self.hudPassThroughState = created
                    return created
                }()
                let primaryHeight = NSScreen.screens.first?.frame.height
                    ?? CGDisplayBounds(CGMainDisplayID()).height
                let ids = state.begin(
                    forQuartzPoints: points,
                    panels: panels,
                    primaryDisplayHeight: primaryHeight
                )
                if !ids.isEmpty {
                    CATransaction.flush()
                }
                return ids
            }
        }
        let acquired = Thread.isMainThread ? acquireOnMain() : DispatchQueue.main.sync(execute: acquireOnMain)
        guard !acquired.isEmpty else { return nil }
        let restored = OSAllocatedUnfairLock(initialState: false)
        return { [weak self] in
            let shouldRestore = restored.withLock { alreadyRestored -> Bool in
                guard !alreadyRestored else { return false }
                alreadyRestored = true
                return true
            }
            guard shouldRestore, let self else { return }
            // `CGEvent.post(tap: .cghidEventTap)` delivers asynchronously through WindowServer;
            // hold pass-through briefly (25 ms) so the trailing mouseUp/scroll event finishes
            // routing to the target app before re-enabling hit-testing on the floating HUD.
            // `HUDPointerPassThroughState` reference-counts overlapping bursts safely.
            DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(25)) { [weak self] in
                MainActor.assumeIsolated {
                    self?.hudPassThroughState?.end(ids: acquired)
                }
            }
        }
    }

    // MARK: - Lazy AppKit Daemon Lifecycle (M2)

    /// Returns true only when startup flags or persisted enabled shortcuts require AppKit immediately.
    public var needsImmediateAppKit: Bool {
        if options.afterTCCRestart || options.openPermissionsWizard {
            return true
        }
        if !options.disableHotkey {
            if let flag = options.shortcutOverride, !flag.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return true
            }
            if let saved = discoveryStore.loadShortcutConfig(),
               saved.enabled,
               !saved.shortcut.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            {
                return true
            }
        }
        return false
    }

    public var shouldTransitionToAppKit: Bool {
        stateLock.withLock { appKitTransitionRequested && !supersededByNewerInstance }
    }

    /// Starts HTTP RPC, discovery, signal handlers, and status caches WITHOUT initializing
    /// `NSApplication.shared` so idle/agent_tool daemons stay < 20 MB RSS (vs ~56 MB with AppKit).
    public func startDaemonServicesIfNeeded() {
        let shouldStart = stateLock.withLock { () -> Bool in
            if daemonServicesStarted { return false }
            daemonServicesStarted = true
            return true
        }
        guard shouldStart else { return }

        // Displace any stale same-configDir companion BEFORE binding hotkeys or publishing host.json
        // so an old daemon can never steal hotkeys, hijack host.json, or leave CoreAudio muted.
        displaceStaleCompanionIfNeeded()

        installSignalHandlers()
        installStatusCacheObservers()
        wireSafetyCallbacks()
        Task {
            await self.startRPCServer()
        }
        // Pre-warm on-device Vision OCR off the startup path so the first `observe(mode: .ocr)`
        // does not pay the cold-start model compile inside the request (12.8 s in the live app
        // session, 106.5 s in a headless daemon on a busy host; sub-second once warm). Both
        // launch paths — the LSUIElement app via applicationDidFinishLaunching and the headless
        // `agent_tool` daemon via main.swift — reach this once; warmUp is once-per-process.
        Task.detached(priority: .utility) {
            await VisionOCREngine.warmUp()
        }
    }

    /// Boots `NSApplication.shared` on the main thread when the first authorized UI/hotkey/wizard
    /// request arrives (or when startup flags explicitly request UI).
    @MainActor
    public func bootAppKitAndRun(headless: Bool) {
        let app = NSApplication.shared
        app.setActivationPolicy(headless ? .prohibited : .accessory)
        // Keep the RPC-only daemon lazy. Install before launch can resume the wizard
        // or unblock a pending HUD; discovery normally already owns this directory.
        if !FileManager.default.fileExists(atPath: discoveryStore.runDir.path) {
            try? discoveryStore.ensureRunDirectory()
        }
        accentMonitor = AccentMonitor(runDirectory: discoveryStore.runDir)
        app.delegate = self
        app.run()
    }

    /// Transitions the main thread from pure `CFRunLoopRun()` into `NSApplication.shared.run()`
    /// if AppKit has not been initialized yet. Zero cost once AppKit is running.
    private func ensureAppKitBooted() async {
        if options.isHeadless { return }
        let alreadyRunning = stateLock.withLock { appKitStarted }
        if alreadyRunning { return }

        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            let needsStop: Bool = stateLock.withLock {
                if appKitStarted {
                    return false
                }
                appKitWaiters.append(continuation)
                if !appKitTransitionRequested {
                    appKitTransitionRequested = true
                    return true
                }
                return false
            }
            if stateLock.withLock({ appKitStarted }) {
                let waiters = stateLock.withLock { () -> [CheckedContinuation<Void, Never>] in
                    let w = appKitWaiters
                    appKitWaiters.removeAll()
                    return w
                }
                for w in waiters { w.resume() }
                return
            }
            if needsStop {
                DispatchQueue.main.async {
                    CFRunLoopStop(CFRunLoopGetMain())
                }
            }
        }
    }

    // MARK: - NSApplicationDelegate

    public func applicationDidFinishLaunching(_ notification: Notification) {
        startDaemonServicesIfNeeded()

        let waiters = stateLock.withLock { () -> [CheckedContinuation<Void, Never>] in
            appKitStarted = true
            let w = appKitWaiters
            appKitWaiters.removeAll()
            return w
        }
        for waiter in waiters {
            waiter.resume()
        }

        Task { @MainActor [weak self] in
            guard let self else { return }
            self.restorePersistedShortcutIfEnabled()

            if self.options.afterTCCRestart {
                // Resume ONLY the saved onboarding wizard step (never listening or lease).
                self.ensurePermissionCoordinator().resumeAfterTCCRestart()
            } else if self.options.openPermissionsWizard {
                self.ensurePermissionCoordinator().openOnboarding(for: .accessibility)
            }

            // When hotkey is enabled, pre-warm L10n, BrandMotif CGImage, and offscreen PillPanel
            // ~300 ms after boot so even the very first hotkey summon opens in <15 ms.
            // Pure `agent_tool` headless daemons never enter AppKit and keep zero UI allocations.
            if !self.options.isHeadless && (self.needsImmediateAppKit || self.hotkeyManager.currentSummonChord() != nil) {
                Task { [weak self] in
                    try? await Task.sleep(nanoseconds: 300_000_000)
                    await MainActor.run {
                        self?.prewarmHUDIfAppropriate()
                    }
                }
            }
        }
    }

    public func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        // Check if TCC Screen Recording is requesting quit-and-reopen during onboarding.
        // U4: Atomically persist durable 0600 `restart-intent.json` BEFORE closing HTTP or exiting
        // so Electron's owned-child exit handler reliably respawns once with preserved controlKey.
        MainActor.assumeIsolated {
            let wasSuperseded = self.stateLock.withLock { self.supersededByNewerInstance }
            if !wasSuperseded && self.permissionCoordinator?.shouldCheckpointOnTermination == true {
                try? self.discoveryStore.saveRestartIntent(
                    reason: "after_tcc_restart",
                    oldInstanceId: self.instanceId
                )
                self.permissionCoordinator?.requestSingleOwnerTCCRestart()
            }
        }
        shutdownCleanly()
        return .terminateNow
    }

    public func applicationWillTerminate(_ notification: Notification) {
        shutdownCleanly()
    }

    // MARK: - Fast Off-MainActor Status Cache (Pure CoreGraphics + NSWorkspace + TTL TCC Cache)

    private static let displayReconfigCallback: CGDisplayReconfigurationCallBack = { _, flags, userInfo in
        guard let userInfo else { return }
        if flags.contains(.beginConfigurationFlag) { return }
        let delegate = Unmanaged<CompanionAppDelegate>.fromOpaque(userInfo).takeUnretainedValue()
        let updated = CompanionAppDelegate.queryDisplaysViaCoreGraphics()
        delegate.focusEpoch.invalidate()
        delegate.captureEngine.invalidateFilterCache()
        delegate.physicalMonitor.invalidateDisplayBoundsCache()
        delegate.statusCacheLock.withLock {
            delegate.cachedDisplays = updated
        }
    }

    private func installStatusCacheObservers() {
        let initialFrontmost = NSWorkspace.shared.frontmostApplication.flatMap(AccessibilityEngine.effectiveBundleId(for:))
        let initialDisplays = Self.queryDisplaysViaCoreGraphics()
        statusCacheLock.withLock {
            cachedFrontmostAppId = initialFrontmost
            cachedDisplays = initialDisplays
        }

        // Prime TCC screenRecording/microphone cache asynchronously off the critical path
        // so `/status` serves warm snapshots in < 0.5 ms without blocking on `tccd` XPC.
        triggerAsyncPermissionsRefresh(force: true)

        let activateToken = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification,
            object: nil,
            queue: nil
        ) { [weak self] note in
            let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
            let bundleId = app.flatMap(AccessibilityEngine.effectiveBundleId(for:))
            self?.focusEpoch.invalidate()
            self?.captureEngine.invalidateFilterCache()
            self?.statusCacheLock.withLock {
                self?.cachedFrontmostAppId = bundleId
            }
        }
        workspaceObservers.append(activateToken)

        let selfPtr = Unmanaged.passUnretained(self).toOpaque()
        if CGDisplayRegisterReconfigurationCallback(Self.displayReconfigCallback, selfPtr) == .success {
            displayReconfigRegistered = true
        }
    }

    private func triggerAsyncPermissionsRefresh(force: Bool = false) {
        let now = ProcessInfo.processInfo.systemUptime
        let shouldRun = statusCacheLock.withLock { () -> Bool in
            if permsRefreshInFlight { return false }
            if !force && permsCachedAt > 0 && (now - permsCachedAt) < permsCacheTTLSeconds {
                return false
            }
            permsRefreshInFlight = true
            return true
        }
        guard shouldRun else { return }

        permsRefreshQueue.async { [weak self] in
            guard let self else { return }
            // Prime the non-blocking post-event probe here so the first synthesising action
            // already sees a cached value instead of skipping the post-event gate.
            _ = SystemPermissionProbe.postEventAccess.value()
            let sr = PermissionCoordinator.permissionState(for: .screenRecording)
            let mic = PermissionCoordinator.permissionState(for: .microphone)
            let input = PermissionCoordinator.permissionState(for: .input)
            let deviceControl = PermissionCoordinator.permissionState(for: .deviceControl)
            let ts = ProcessInfo.processInfo.systemUptime
            self.statusCacheLock.withLock {
                self.cachedScreenRecordingPerm = sr
                self.cachedMicrophonePerm = mic
                self.cachedInputPerm = input
                self.cachedDeviceControlPerm = deviceControl
                self.permsCachedAt = ts
                self.permsRefreshInFlight = false
            }
        }
    }

    private func fastPermissionsSnapshot() -> PermissionsSnapshot {
        // AXIsProcessTrusted() takes ~0.001 ms (live every call!).
        let axState: PermissionState = AXIsProcessTrusted() ? .granted : .denied
        let now = ProcessInfo.processInfo.systemUptime
        let (sr, mic, input, deviceControl, stale, neverPopulated) = statusCacheLock.withLock { () -> (PermissionState, PermissionState, PermissionState, PermissionState, Bool, Bool) in
            let never = (permsCachedAt == 0)
            let isStale = never || ((now - permsCachedAt) >= permsCacheTTLSeconds)
            return (cachedScreenRecordingPerm, cachedMicrophonePerm, cachedInputPerm, cachedDeviceControlPerm, isStale, never)
        }
        if neverPopulated {
            // Only on a cold race before startup prime finishes: populate once synchronously.
            let liveSR = PermissionCoordinator.permissionState(for: .screenRecording)
            let liveMic = PermissionCoordinator.permissionState(for: .microphone)
            let liveInput = PermissionCoordinator.permissionState(for: .input)
            let liveDeviceControl = PermissionCoordinator.permissionState(for: .deviceControl)
            let ts = ProcessInfo.processInfo.systemUptime
            statusCacheLock.withLock {
                cachedScreenRecordingPerm = liveSR
                cachedMicrophonePerm = liveMic
                cachedInputPerm = liveInput
                cachedDeviceControlPerm = liveDeviceControl
                permsCachedAt = ts
            }
            return PermissionsSnapshot(
                accessibility: axState,
                screenRecording: liveSR,
                microphone: liveMic,
                input: liveInput,
                deviceControl: liveDeviceControl
            )
        }
        if stale {
            triggerAsyncPermissionsRefresh(force: false)
        }
        return PermissionsSnapshot(
            accessibility: axState,
            screenRecording: sr,
            microphone: mic,
            input: input,
            deviceControl: deviceControl
        )
    }

    private func updateCachedPermission(kind: PermissionKind, state: PermissionState) {
        statusCacheLock.withLock {
            switch kind {
            case .screenRecording:
                cachedScreenRecordingPerm = state
                if permsCachedAt == 0 { permsCachedAt = ProcessInfo.processInfo.systemUptime }
            case .microphone:
                cachedMicrophonePerm = state
                if permsCachedAt == 0 { permsCachedAt = ProcessInfo.processInfo.systemUptime }
            case .input:
                cachedInputPerm = state
                if permsCachedAt == 0 { permsCachedAt = ProcessInfo.processInfo.systemUptime }
            case .deviceControl:
                cachedDeviceControlPerm = state
                if permsCachedAt == 0 { permsCachedAt = ProcessInfo.processInfo.systemUptime }
            case .accessibility:
                break
            }
        }
    }

    /// Thread-safe pure CoreGraphics display enumeration (zero AppKit / MainActor hop!).
    private static func queryDisplaysViaCoreGraphics() -> [Display] {
        var displayCount: UInt32 = 0
        guard CGGetActiveDisplayList(0, nil, &displayCount) == .success, displayCount > 0 else {
            return []
        }
        var ids = [CGDirectDisplayID](repeating: 0, count: Int(displayCount))
        guard CGGetActiveDisplayList(displayCount, &ids, &displayCount) == .success else {
            return []
        }
        var result: [Display] = []
        result.reserveCapacity(Int(displayCount))
        for i in 0..<Int(displayCount) {
            let displayID = ids[i]
            let cgBounds = CGDisplayBounds(displayID)
            let mode = CGDisplayCopyDisplayMode(displayID)
            let nativeW = max(1, mode?.pixelWidth ?? Int(cgBounds.width))
            let nativeH = max(1, mode?.pixelHeight ?? Int(cgBounds.height))
            let scaleX = cgBounds.width > 0 ? Double(nativeW) / Double(cgBounds.width) : 1.0
            let scaleY = cgBounds.height > 0 ? Double(nativeH) / Double(cgBounds.height) : 1.0
            result.append(Display(
                displayId: String(displayID),
                bounds: Rect(
                    x: Double(cgBounds.origin.x),
                    y: Double(cgBounds.origin.y),
                    width: Double(cgBounds.size.width),
                    height: Double(cgBounds.size.height)
                ),
                nativeWidth: nativeW,
                nativeHeight: nativeH,
                scaleX: scaleX,
                scaleY: scaleY
            ))
        }
        return result
    }

    // MARK: - Lazy MainActor UI Controllers (Zero Idle Allocations)

    @MainActor
    private func prewarmHUDIfAppropriate() {
        guard !options.isHeadless else { return }
        ensurePillController().prewarmOffscreen()
    }

    @MainActor
    private func cancelThinkingFallbackTimer() {
        thinkingFallbackTask?.cancel()
        thinkingFallbackTask = nil
    }

    /// Computes the live cue shown on the Pill from both Stage B (`currentLiveCue`) and in-flight
    /// Stage A utterances (`pendingStageARequestIds`). Caller holds `stateLock`.
    private func effectiveLiveCueLocked() -> PillLiveCue? {
        if directTaskState.isWorking { return nil }
        switch currentMicState {
        case .off, .muted, .starting:
            return nil
        case .listening, .speechDetected:
            if let cue = currentLiveCue {
                return cue
            }
            return pendingStageARequestIds.isEmpty ? nil : .verifying
        }
    }

    /// Safety net so Swift self-heals out of `.verifying` if Electron drops a cue or restarts mid-utterance.
    @MainActor
    private func armVerifyingWatchdog() {
        let (gen, timeout) = stateLock.withLock { () -> (UInt64, TimeInterval) in
            verifyingWatchdogGeneration &+= 1
            return (verifyingWatchdogGeneration, verifyingWatchdogTimeoutSeconds)
        }
        verifyingWatchdogTask?.cancel()
        guard timeout > 0 else {
            verifyingWatchdogTask = nil
            return
        }
        let nanos = UInt64(max(1.0, timeout * 1_000_000_000.0))
        verifyingWatchdogTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: nanos)
            guard !Task.isCancelled, let self else { return }
            self.handleVerifyingWatchdogExpired(generation: gen)
        }
    }

    @MainActor
    private func cancelVerifyingWatchdog() {
        stateLock.withLock { verifyingWatchdogGeneration &+= 1 }
        verifyingWatchdogTask?.cancel()
        verifyingWatchdogTask = nil
    }

    /// Reconciles watchdog liveness whenever `effectiveLiveCueLocked()` transitions (including
    /// when a working turn settles back to `.idle` while a queued Stage A utterance is still pending).
    @MainActor
    private func syncVerifyingWatchdog(for cue: PillLiveCue?) {
        if cue == .verifying {
            if verifyingWatchdogTask == nil {
                armVerifyingWatchdog()
            }
        } else {
            cancelVerifyingWatchdog()
        }
    }

    @MainActor
    private func handleVerifyingWatchdogExpired(generation: UInt64) {
        let recovered = stateLock.withLock { () -> (MicCaptureState, PillTaskState)? in
            guard verifyingWatchdogGeneration == generation else { return nil }
            guard currentLiveCue == .verifying || !pendingStageARequestIds.isEmpty else { return nil }
            currentLiveCue = nil
            pendingStageARequestIds.removeAll()
            bargeInPending = false
            bargeInBlockedRequestId = nil
            guard hudVisible else { return nil }
            return (currentMicState, directTaskState)
        }
        verifyingWatchdogTask = nil
        guard let (mic, task) = recovered else { return }
        fputs("[voice] verifying_watchdog_expired: clearing stuck verifying cue\n", stderr)
        pillController?.setLiveCue(source: .directUI, nil)
        pillController?.updateState(source: .directUI, micState: mic, taskState: task)
    }

    /// Arms a 180 ms fallback showing the 40 pt `"Thinking…"` / `"Updating…"` step card if neither
    /// a streaming text delta nor an `AgentCursorOverlay` public intent has arrived yet.
    @MainActor
    private func scheduleThinkingCardFallback(generation: UInt64, isSteer: Bool) {
        cancelThinkingFallbackTimer()
        thinkingFallbackTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 180_000_000)
            guard !Task.isCancelled, let self else { return }
            let stillCurrent = self.stateLock.withLock { () -> Bool in
                guard self.hudVisible, self.hudGeneration == generation else { return false }
                if case .thinking = self.directTaskState {
                    return true
                }
                return false
            }
            guard stillCurrent else { return }
            // Avoid duplicate step-only card when AgentCursorOverlay already displays a public intent.
            if self.leaseClients.directIntentVisible { return }
            guard let pill = self.pillController, pill.isVisible, let frame = pill.currentFrame else { return }
            self.ensureCardController().display(
                source: .directUI,
                pillFrame: frame,
                text: "",
                step: L10n.t(isSteer ? "card.status.steering" : "card.status.thinking"),
                speaking: false,
                persist: true,
                announce: false
            )
        }
    }

    @MainActor
    private func ensureCardController() -> ResponseCardController {
        if let existing = cardController {
            return existing
        }
        let card = ResponseCardController()
        cardController = card
        return card
    }

    @MainActor
    private func ensurePillController() -> PillWindowController {
        if let existing = pillController {
            return existing
        }
        let pill = PillWindowController()
        pill.setLevelProvider { [weak self] in
            self?.voiceManager.latestInputRMS ?? 0.0
        }

        // Keep ResponseCard locked 8 pt below Pill across display changes & re-summons (D3).
        pill.onFrameChanged = { [weak self] newFrame in
            self?.cardController?.reposition(relativeTo: newFrame)
        }

        pill.onDraftEdited = { [weak self] in self?.selectTypingMode() }
        // Preserve user draft until `/direct/ack` returns `accepted: true` (U2).
        pill.onSubmit = { [weak self] text in
            guard let self else { return }
            self.selectTypingMode()
            let requestId = UUID().uuidString.lowercased()
            let (binding, mic, gen, wasBusy) = self.stateLock.withLock { () -> (String, MicCaptureState, UInt64, Bool) in
                let b = self.activeDirectBindingId ?? "direct-\(UUID().uuidString.lowercased())"
                let busy = (self.directTaskState != .idle) || self.bargeInPending
                self.activeDirectBindingId = b
                self.bindingSubmittedWork = true
                self.pendingSubmitRequestId = requestId
                self.pendingSubmitDraft = text
                self.bargeInBlockedRequestId = nil
                self.bargeInPending = false
                self.currentLiveCue = nil
                self.hudGeneration &+= 1
                self.directTaskState = .thinking(step: L10n.t(busy ? "card.status.steering" : "card.status.sending"))
                return (b, self.currentMicState, self.hudGeneration, busy)
            }

            self.cancelVerifyingWatchdog()
            self.voiceManager.setAgentBusy(true)
            pill.setSendingDraft(true)
            pill.setFinalizedUserLine(source: .directUI, nil)
            pill.setLiveCue(source: .directUI, nil)
            pill.updateState(
                source: .directUI,
                micState: mic,
                taskState: .thinking(step: L10n.t(wasBusy ? "card.status.steering" : "card.status.sending"))
            )
            self.scheduleThinkingCardFallback(generation: gen, isSteer: wasBusy)

            // Enqueue privately on authenticated `/direct/events` (ZERO DistributedNotificationCenter!).
            self.directEventQueue.enqueue(
                kind: .directSubmit,
                requestId: requestId,
                bindingId: binding,
                text: text
            )
        }

        pill.onToggleMic = { [weak self] in
            self?.toggleDirectVoiceFromUI()
        }

        // Stop and Close share cancellation, not presentation: the square is a chance
        // to revise the draft, including a submission still awaiting its first ACK.
        let close: () -> Void = { [weak self] in self?.stopDirectHUD(userInitiated: true) }
        pill.onStop = { [weak self] in self?.stopDirectHUD(userInitiated: true, keepEditing: true) }
        pill.onEscape = close
        pill.onDismissFromCompact = close
        pill.onExpandFromCompact = { [weak self] in
            self?.pillController?.setPresentationMode(.full, source: .directUI, focusField: true)
        }

        pillController = pill
        return pill
    }

    @MainActor
    private func ensurePermissionCoordinator() -> PermissionCoordinator {
        if let existing = permissionCoordinator {
            return existing
        }
        let perms = PermissionCoordinator(
            discoveryStore: discoveryStore,
            configDirOverride: options.configDirOverride,
            isManagedByHost: isManagedByHost,
            controlKey: controlKey
        )
        perms.isIdleForRepair = { [weak self] in
            guard let self, self.leaseManager.currentLease() == nil,
                  self.captureEngine.currentCaptureTier == 0,
                  !self.voiceManager.hasActiveCapture else { return false }
            return self.stateLock.withLock {
                self.ready && self.currentMicState == .off && self.directTaskState == .idle
                    && self.activeDirectRequestId == nil && self.pendingSubmitRequestId == nil
            }
        }
        Task { [weak perms, supportsAccessibilityRepair] in
            if await supportsAccessibilityRepair.value { perms?.showRepairOption() }
        }
        perms.onPermissionGranted = { [weak self] step in
            guard let self else { return }
            self.statusCacheLock.withLock {
                switch step {
                case .microphone:
                    self.cachedMicrophonePerm = .granted
                case .screenRecording:
                    self.cachedScreenRecordingPerm = .granted
                case .accessibility, .deviceControl, .input:
                    break
                }
                self.permsCachedAt = ProcessInfo.processInfo.systemUptime
            }
            self.triggerAsyncPermissionsRefresh(force: true)
        }
        perms.onRequestManagedRestart = { [weak self] reason in
            guard let self else { return }
            // U4: Persist durable 0600 `restart-intent.json` BEFORE enqueuing / exiting so
            // OS-triggered TCC quit is never lost when the loopback HTTP server closes.
            try? self.discoveryStore.saveRestartIntent(
                reason: reason,
                oldInstanceId: self.instanceId
            )
            self.directEventQueue.enqueue(
                kind: .restartRequested,
                reason: reason
            )
        }
        permissionCoordinator = perms
        return perms
    }

    // MARK: - Startup Shortcut Restoration

    private func restorePersistedShortcutIfEnabled() {
        guard !options.disableHotkey else { return }
        if let cliShortcut = options.shortcutOverride, !cliShortcut.isEmpty {
            if case let .success(chord) = HotkeyChord.parse(cliShortcut) {
                _ = hotkeyManager.registerSummonChord(chord)
            }
            return
        }
        if let saved = discoveryStore.loadShortcutConfig(), saved.enabled, !saved.shortcut.isEmpty {
            if case let .success(chord) = HotkeyChord.parse(saved.shortcut) {
                _ = hotkeyManager.registerSummonChord(chord)
            }
        }
    }

    // MARK: - Safety Callbacks

    private func wireSafetyCallbacks() {
        // 1. Synchronous lease revocation teardown (Tier 2 stream stop + held input release + disarm monitors).
        leaseManager.setRevocationHandler { [weak self] lease, reason in
            guard let self else { return }
            let origin = self.leaseClients.revoke(lease, reason: reason) {
                self.physicalMonitor.setLeaseActive(false)
                self.hotkeyManager.setEmergencyStopActive(false)
            }
            // Semantic grants own no held keys, focus cache or HFR stream. A
            // late expiry must never tear down a different client's resources.
            if lease.mode != .background {
                self.focusEpoch.invalidate()
                self.captureEngine.invalidateFilterCache()
                if self.captureEngine.isStreamActiveForLease(lease.leaseId) {
                    self.captureEngine.stopTier2StreamSync()
                }
            }
            if lease.mode == .input {
                self.inputEngine.releaseAllHeldInputs(leaseId: lease.leaseId)
            } else {
                self.inputEngine.clearCursorMemory(for: lease.leaseId)
            }

            // U3 isolation invariant: ONLY pause the direct HUD if the interrupted lease
            // actually belonged to `direct_ui`. An `agent_tool` lease interruption MUST NEVER
            // display a paused card on an unrelated direct user task or alter mic state!
            if reason == "user_interrupted", origin == .directUI, self.stateLock.withLock({ self.ready }) {
                self.handleDirectUIPausedIfActive(stopVoice: false)
            }
        }

        // 2. Cooperative shared control: `physicalMonitor` passively tracks the operator's
        //    independent hardware pointer (`SharedPointerState` / `UserCursorMirrorPanel`)
        //    and NEVER interrupts active leases on physical mouse motion, clicks, drags,
        //    scrolls, or typing. Explicit stops stay wired through `HotkeyManager` (`⌘.`),
        //    the floating HUD Stop/Esc button, and `leaseManager.interruptByUser`.

        // 3. Carbon HotkeyManager: toggle/summon pill directly on MainActor without extra Task hop,
        //    record delivery, and wire ⌘. emergency stop.
        hotkeyManager.setHandlers(
            onSummon: { [weak self] in
                if Thread.isMainThread {
                    MainActor.assumeIsolated {
                        self?.toggleOrSummonPillFromHotkey()
                    }
                } else {
                    DispatchQueue.main.async {
                        MainActor.assumeIsolated {
                            self?.toggleOrSummonPillFromHotkey()
                        }
                    }
                }
            },
            onEmergencyStop: { [weak self] in
                self?.performDirectCancelOrEmergencyStop(reason: "emergency_stop")
            },
            onDelivered: { [weak self] shortcut, deliveryCount in
                self?.directEventQueue.enqueue(
                    kind: .shortcutDelivered,
                    shortcut: shortcut,
                    deliveryCount: deliveryCount
                )
            }
        )
    }

    // Keep audio wiring independent of registering global shortcuts and monitors.
    private func wireVoiceCallbacks() {
        voiceManager.setCallbacks(
            onSpeechStateChanged: { [weak self] detected in
                guard let self else { return }
                self.stateLock.withLock {
                    // A local command can already be in the engine's startup FIFO.
                    guard self.hudVisible, !self.voiceMuted else { return }
                    if self.voiceManager.inputReady {
                        if detected { self.currentLiveCue = nil }
                        self.currentMicState = detected ? .speechDetected : .listening
                    } else if self.voiceManager.listeningRequested {
                        self.currentMicState = .starting
                    } else {
                        self.currentMicState = self.voiceMuted ? .muted : .off
                    }
                }
                self.scheduleVoicePillUpdate()
            },
            onSpeechOnset: { [weak self] bindingId, _, capture in
                guard let self else { return }
                self.stateLock.withLock {
                    // Only the current capture may cut playback or pre-warm STT.
                    guard self.hudVisible, self.activeDirectBindingId == bindingId,
                          self.voiceManager.isCurrentCapture(capture) else { return }
                    self.directEventQueue.enqueue(kind: .voiceOnset, bindingId: bindingId, voiceCapture: capture)
                }
            },
            onBargeIn: { [weak self] in
                guard let self else { return }
                // Non-destructive barge-in during BOTH .thinking and .speaking:
                // 1. Cut TTS only (`direct_cancel(reason: "barge_in")`, Electron never calls POST /interrupt).
                // 2. Synchronously bump hudGeneration & block superseded requestId so stale late deltas drop immediately.
                // 3. Show .speechDetected waveform while keeping mic listening (and task visible if thinking, fixing D5!).
                let barge = self.stateLock.withLock { () -> (String?, String, UInt64)? in
                    guard self.hudVisible, self.voiceManager.listeningRequested, let binding = self.activeDirectBindingId else { return nil }
                    self.hudGeneration &+= 1
                    self.bargeInPending = true
                    let superseded = self.activeDirectRequestId ?? self.pendingSubmitRequestId
                    self.bargeInBlockedRequestId = superseded
                    if case .speaking = self.directTaskState {
                        self.directTaskState = .idle
                    }
                    if self.voiceManager.inputReady {
                        self.currentMicState = .speechDetected
                    }
                    return (superseded, binding, self.hudGeneration)
                }
                guard let (reqId, bindingId, generation) = barge else { return }
                self.voiceManager.setPlaybackSpeaking(false)
                self.directEventQueue.enqueue(
                    kind: .directCancel,
                    requestId: reqId,
                    bindingId: bindingId,
                    reason: "barge_in"
                )
                Task { @MainActor in
                    guard self.stateLock.withLock({ self.hudGeneration == generation }) else { return }
                    self.cancelThinkingFallbackTimer()
                    let (mic, task, visible) = self.stateLock.withLock { (self.currentMicState, self.directTaskState, self.hudVisible) }
                    guard visible else { return }
                    self.pillController?.updateState(source: .directUI, micState: mic, taskState: task)
                }
            },
            onUtterance: { [weak self] utterance in
                guard let self else { return }
                let requestId = UUID().uuidString.lowercased()
                let audio = utterance.wavData.base64EncodedString()
                // Gate and publish together: a tap completing after X cannot enqueue a new
                // instruction behind direct_cancel, even if the operator has re-summoned.
                let emitted = self.stateLock.withLock { () -> Bool in
                    guard self.hudVisible, !self.voiceMuted, self.activeDirectBindingId == utterance.bindingId,
                          self.voiceManager.isCurrentCapture(utterance.voiceCapture) else { return false }
                    // A local candidate is not a submitted turn. Keep listening (or
                    // preserve existing work) until the host admits actual words, and track
                    // each in-flight Stage A utterance so the Pill shows the non-blocking
                    // processing waveform while mic capture stays open for phrase #2.
                    if self.pendingVoice == nil {
                        self.previousDirectRequestIdBeforeVoiceUtterance = self.activeDirectRequestId
                        self.previousDirectTaskStateBeforeVoiceUtterance = self.directTaskState
                    }
                    self.hudGeneration &+= 1
                    self.bargeInBlockedRequestId = nil
                    self.bargeInPending = false
                    // Keep an active working turn's `activeDirectRequestId` intact while a follow-up
                    // Stage A utterance is still unadmitted so the working turn can stream and settle
                    // cleanly; `handleDirectAck` adopts `requestId` once admitted.
                    if !self.directTaskState.isWorking {
                        self.activeDirectRequestId = requestId
                    }
                    self.pendingVoice = (requestId, utterance.bindingId, utterance.voiceCapture, true)
                    self.pendingStageARequestIds.insert(requestId)
                    self.currentMicState = self.voiceManager.inputReady ? .listening : .starting
                    self.currentLiveCue = nil
                    self.directEventQueue.enqueue(
                        kind: .voiceUtterance, requestId: requestId, bindingId: utterance.bindingId,
                        audioB64: audio, sampleRate: 16_000, voiceMetrics: utterance.metrics,
                        voiceCapture: utterance.voiceCapture
                    )
                    return true
                }
                if emitted {
                    let applyStageAProcessing: @MainActor () -> Void = { [weak self] in
                        guard let self else { return }
                        let (mic, task, cue, visible) = self.stateLock.withLock {
                            (self.currentMicState, self.directTaskState, self.effectiveLiveCueLocked(), self.hudVisible)
                        }
                        guard visible else { return }
                        // Apply mic/task state before liveCue so PillWindow does not drop `.verifying`
                        // while transitioning out of `.starting` or a working turn.
                        self.pillController?.updateState(source: .directUI, micState: mic, taskState: task)
                        self.pillController?.setLiveCue(source: .directUI, cue)
                        if cue == .verifying {
                            self.armVerifyingWatchdog()
                        }
                    }
                    if Thread.isMainThread {
                        MainActor.assumeIsolated { applyStageAProcessing() }
                    } else {
                        Task { @MainActor in applyStageAProcessing() }
                    }
                }
            },
            onInputFailure: { [weak self] binding, generation in
                Task { @MainActor in
                    guard let self, self.voiceManager.isCurrentInputFailure(generation),
                          self.stateLock.withLock({ self.hudVisible && self.activeDirectBindingId == binding
                              && !self.voiceMuted }) else { return }
                    self.reportFailedInput(binding: binding)
                }
            },
            onInputChanged: { [weak self] in
                // No UI work on the tap or while the coordinator holds its lock.
                DispatchQueue.main.async { [weak self] in self?.refreshInputReadiness() }
            }
        )
    }

    /// Device startup and the host claim race each other. Read the current tap
    /// at delivery instead of applying a queued "ready" from a retired press.
    /// The same path handles a route rebuild while the Pill is already open.
    @MainActor
    private func refreshInputReadiness() {
        let state = stateLock.withLock { () -> (MicCaptureState, PillTaskState, PillLiveCue?)? in
            guard hudVisible, !voiceMuted, voiceManager.listeningRequested else { return nil }
            // A route can disappear during speech. Hide the old waveform until
            // the replacement signals, but never demote speech already detected
            // in that first buffer before this main-queue update ran.
            switch (currentMicState, voiceManager.inputReady) {
            case (.starting, true): currentMicState = .listening
            case (.listening, false), (.speechDetected, false): currentMicState = .starting
            default: return nil
            }
            return (currentMicState, directTaskState, effectiveLiveCueLocked())
        }
        guard let (mic, task, cue) = state else { return }
        // A delayed verification can arrive while the replacement is starting.
        // Its watchdog belongs to the visible cue, including this reveal.
        syncVerifyingWatchdog(for: cue)
        pillController?.updateState(source: .directUI, micState: mic, taskState: task)
        pillController?.setLiveCue(source: .directUI, cue)
    }

    // A card can finish between an audio callback and its main-actor hop. Render current
    // state at delivery so the callback cannot put a completed request back into thinking.
    private func scheduleVoicePillUpdate() {
        DispatchQueue.main.async {
            let (mic, task, cue, visible) = self.stateLock.withLock {
                (self.currentMicState, self.directTaskState, self.effectiveLiveCueLocked(), self.hudVisible)
            }
            guard visible else { return }
            // A speech callback can update currentMicState before the readiness
            // callback runs. Whichever path first paints the cue must arm it.
            self.syncVerifyingWatchdog(for: cue)
            self.pillController?.updateState(source: .directUI, micState: mic, taskState: task)
            self.pillController?.setLiveCue(source: .directUI, cue)
        }
    }

    private func startRPCServer() async {
        let server = ComputerHTTPServer(
            instanceId: instanceId,
            sessionKey: sessionKey,
            controlKey: controlKey,
            handler: self,
            directEventQueue: directEventQueue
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
            try discoveryStore.publish(record: record) { [weak self] in
                self?.handleHostSuperseded()
            }

            stateLock.withLock {
                ready = true
            }
        } catch {
            fputs("LocalOperatorComputer fatal: failed to start HTTP server: \(error)\n", stderr)
            exit(1)
        }
    }

    private static func executableBasename(forPID pid: Int32) -> String? {
        guard pid > 0 else { return nil }
        var buffer = [CChar](repeating: 0, count: Int(MAXPATHLEN) * 4)
        let len = proc_pidpath(pid, &buffer, UInt32(buffer.count))
        guard len > 0 else { return nil }
        let bytes = buffer.prefix(Int(len)).map { UInt8(bitPattern: $0) }
        let path = String(decoding: bytes, as: UTF8.self)
        return URL(fileURLWithPath: path).lastPathComponent
    }

    /// Displaces a stale companion sharing THIS exact `configDir`'s `host.json` when we are
    /// launched `--managed` by Desktop or running a newer version. Strictly verifies the target
    /// PID's executable basename via `proc_pidpath` so a recycled or unrelated PID is never signaled.
    private func displaceStaleCompanionIfNeeded() {
        guard let existing = try? discoveryStore.readHostRecord() else { return }
        let selfPid = getpid()
        let oldPid = existing.pid
        guard oldPid > 0, oldPid != selfPid else { return }
        guard isManagedByHost || existing.appVersion != appVersion else { return }
        guard Self.executableBasename(forPID: oldPid) == "LocalOperatorComputer" else { return }

        fputs(
            "[computer] displacing stale companion pid=\(oldPid) version=\(existing.appVersion) (self=\(selfPid) version=\(appVersion) managed=\(isManagedByHost))\n",
            stderr
        )
        _ = kill(oldPid, SIGTERM)

        let termDeadline = Date().timeIntervalSinceReferenceDate + 1.5
        while Date().timeIntervalSinceReferenceDate < termDeadline {
            if !DiscoveryStore.defaultIsPidAlive(oldPid) {
                return
            }
            usleep(50_000)
        }

        if DiscoveryStore.defaultIsPidAlive(oldPid),
           Self.executableBasename(forPID: oldPid) == "LocalOperatorComputer"
        {
            _ = kill(oldPid, SIGKILL)
            let killDeadline = Date().timeIntervalSinceReferenceDate + 0.3
            while Date().timeIntervalSinceReferenceDate < killDeadline {
                if !DiscoveryStore.defaultIsPidAlive(oldPid) {
                    return
                }
                usleep(25_000)
            }
        }
    }

    private func handleHostSuperseded() {
        fputs("[computer] host.json superseded by newer companion; shutting down cleanly\n", stderr)
        stateLock.withLock {
            supersededByNewerInstance = true
            appKitTransitionRequested = false
        }
        // Dispatch cleanup onto the main thread because Carbon `hotkeyManager.unregisterAll()`
        // and `workspaceObservers` mutations are main-thread affine; the 0.5 s fallback ensures
        // prompt exit if the main run loop is stalled.
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            let hasAppKit = self.stateLock.withLock { self.appKitStarted }
            self.shutdownCleanly()
            if hasAppKit {
                NSApplication.shared.terminate(nil)
            } else {
                CFRunLoopStop(CFRunLoopGetMain())
                exit(0)
            }
        }
        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 0.5) {
            exit(0)
        }
    }

    private func shutdownCleanly() {
        let shouldRun = stateLock.withLock { () -> Bool in
            ready = false
            if didShutdown { return false }
            didShutdown = true
            return true
        }
        guard shouldRun else { return }

        if displayReconfigRegistered {
            displayReconfigRegistered = false
            let selfPtr = Unmanaged.passUnretained(self).toOpaque()
            CGDisplayRemoveReconfigurationCallback(Self.displayReconfigCallback, selfPtr)
        }

        for token in workspaceObservers {
            NSWorkspace.shared.notificationCenter.removeObserver(token)
            NotificationCenter.default.removeObserver(token)
        }
        workspaceObservers.removeAll()

        // Invalidate outstanding input guards before removing the last visual. A queued
        // drag or slow launch must not repopulate the panel during shutdown.
        leaseManager.interruptByUser(reason: "Computer service shutting down.", scope: .global)
        inputEngine.releaseAllHeldInputs(leaseId: nil)
        sharedPointer.shutdown()
        leaseClients.hidePassiveCues()
        directEventQueue.shutdown()
        voiceToggleRouter.abandonPending()
        voiceManager.disable()
        captureEngine.stopTier2StreamSync()
        recordingEngine.stopRecordingSync()
        physicalMonitor.stop()
        hotkeyManager.unregisterAll()
        httpServer?.stop()
        httpServer = nil
        discoveryStore.removeIfOwned(instanceId: instanceId)
    }

    public func serverDidStop() {
        directEventQueue.shutdown()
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
    func toggleOrSummonPillFromHotkey(present: (PillWindowController, Bool) -> Bool = { pill, typing in
        pill.presentFromShortcut(typing: typing)
    }) {
        guard !stateLock.withLock({ hudVisible }) else {
            stopDirectHUD(userInitiated: true)
            return
        }
        // Resume direct voice whenever the user prefers voice and macOS microphone
        // permission is already granted (never prompting on hotkey). Works immediately
        // after restarts and updates even before host voice routing is declared.
        let resume = stateLock.withLock { prefersDirectVoice }
            && voiceManager.microphonePermissionState() == .granted
        guard present(prepareDirectSummon(), !resume) else {
            stopDirectHUD(userInitiated: false)
            return
        }
        if resume { toggleDirectVoiceFromUI(automatic: true) }
    }

    private func persistVoicePreferenceIfEnabled(_ prefers: Bool) {
        guard persistsVoicePreference else { return }
        try? discoveryStore.saveVoicePreference(prefers)
    }

    /// Mint the new binding before presentation. Separate the state transition from
    /// ordering the panel front so no callback can adopt the previous turn's identity.
    @MainActor
    func prepareDirectSummon() -> PillWindowController {
        cancelVerifyingWatchdog()
        stateLock.withLock {
            hudVisible = true
            activeDirectBindingId = "direct-\(UUID().uuidString.lowercased())"
            currentLiveCue = nil
            pendingStageARequestIds.removeAll()
        }
        return ensurePillController()
    }

    @MainActor
    private func selectTypingMode(recordPreference: Bool = true) {
        if recordPreference {
            stateLock.withLock { prefersDirectVoice = false }
            persistVoicePreferenceIfEnabled(false)
        }
        if stateLock.withLock({ currentMicState == .starting }) || voiceManager.listeningRequested {
            toggleDirectVoiceFromUI(typing: true, recordPreference: recordPreference)
        }
    }

    @MainActor
    private func toggleDirectVoiceFromUI(automatic: Bool = false, typing: Bool = false, recordPreference: Bool = true) {
        guard stateLock.withLock({ hudVisible }) else { return }
        // This includes an unclaimed/claimed enable and the gap between watchdog engines.
        // A second press withdraws the first, rather than requesting another microphone.
        let starting = stateLock.withLock { currentMicState == .starting }
        if starting || voiceManager.listeningRequested {
            guard !automatic else { return }
            let midSpeech = stateLock.withLock {
                if recordPreference { prefersDirectVoice = false }
                return !typing && (currentMicState == .speechDetected || currentLiveCue == .verifying)
            }
            let capture = voiceToggleRouter.abandonPending(flush: midSpeech)
            fputs("[voice] input_muted\n", stderr)
            if voiceManager.listeningRequested { voiceManager.disable(discardStream: !midSpeech) }
            let (binding, task) = stateLock.withLock { () -> (String?, PillTaskState) in
                voiceMuted = true
                // Legacy local presses can both have a nil capture id. A later
                // unmute must never restore an earlier press's review eligibility.
                pendingVoice?.canReview = false
                pendingStageARequestIds.removeAll()
                hasWarmVoiceSession = true
                currentMicState = .muted
                currentLiveCue = nil
                return (activeDirectBindingId, directTaskState)
            }
            cancelVerifyingWatchdog()
            directEventQueue.enqueue(
                kind: .voiceMute,
                requestId: UUID().uuidString.lowercased(),
                bindingId: binding,
                voiceCapture: capture
            )
            pillController?.setLiveCue(source: .directUI, nil)
            pillController?.updateState(source: .directUI, micState: .muted, taskState: task)
            if recordPreference { persistVoicePreferenceIfEnabled(false) }
            return
        }

        guard !typing else { return }
        let micPerm = voiceManager.microphonePermissionState()
        if micPerm != .granted {
            guard !automatic else { return }
            // Deliberate voice enable opens standalone Microphone onboarding step.
            ensurePermissionCoordinator().openOnboarding(for: .microphone, openSystemSettings: micPerm == .denied)
            return
        }

        // Preference writes include an fsync. Start the authorized input and
        // send the host claim first, then persist in press order on MainActor.
        defer {
            if !automatic && recordPreference { persistVoicePreferenceIfEnabled(true) }
        }

        // A warm unmute must be as revocable as the first press. In particular, do not
        // emit a standalone voice_unmute that could open capture after a subsequent X.
        let (binding, resuming) = stateLock.withLock { () -> (String, Bool) in
            let b = activeDirectBindingId ?? "direct-\(UUID().uuidString.lowercased())"
            activeDirectBindingId = b
            hudVisible = true
            hasWarmVoiceSession = true
            let muted = voiceMuted
            if !automatic && recordPreference { prefersDirectVoice = true }
            voiceMuted = false
            currentLiveCue = nil
            return (b, muted || automatic)
        }
        let task = stateLock.withLock {
            currentMicState = .starting
            return directTaskState
        }
        // Start hardware as soon as the authorized press has an owner. Never wait
        // for CoreAudio on AppKit or make the host wait to claim the press.
        let decision = voiceToggleRouter.beginEnable(bindingId: binding, resuming: resuming)
        do {
            switch decision {
            case .local:
                try voiceToggleRouter.startLocal(bindingId: binding) { capture in
                    try beginVoiceStartup(binding: binding, capture: capture)
                }
            case let .requested(id):
                try voiceToggleRouter.prepare(id) { try beginVoiceStartup(binding: binding, capture: id) }
            }
        } catch {
            reportFailedInput(binding: binding)
            return
        }
        if case let .requested(id) = decision {
            let pressed = ContinuousClock.now
            Task { @MainActor [weak self] in
                // Claim and adoption are separate deadlines. A slow socket must not
                // turn a valid claim into a new, silent engine at the two-second mark.
                try? await Task.sleep(until: pressed + .milliseconds(HostVoiceToggleRouter.claimTimeoutMs))
                guard self?.checkVoiceClaim(id) == true else { return }
                try? await Task.sleep(until: pressed + .milliseconds(VoiceCaptureCoordinator.prerollBudgetMs))
                self?.failPendingClaim(id)
            }
            directEventQueue.enqueue(
                kind: .voiceToggle,
                requestId: id.requestId,
                bindingId: binding,
                reason: voiceToggleRouter.requestReason(for: id),
                enabled: true,
                voiceCapture: id
            )
        }
        statusCacheLock.withLock {
            cachedMicrophonePerm = .granted
            permsCachedAt = ProcessInfo.processInfo.systemUptime
        }
        permissionCoordinator?.closeIfCompletedMicrophoneStep()
        cardController?.clearVoiceNotice()
        pillController?.resignEmptyInputFocusForVoice()
        pillController?.setLiveCue(source: .directUI, nil)
        pillController?.updateState(source: .directUI, micState: .starting, taskState: task)
    }

    @MainActor
    private func beginVoiceStartup(binding: String, capture: VoiceCaptureID?) throws {
        let start = try voiceManager.beginInput(bindingId: binding, capture: capture)
        voiceStartup?.cancel()
        voiceStartup = Task { @MainActor [weak self] in
            let result = await start.result
            guard let self, !Task.isCancelled,
                  self.stateLock.withLock({ self.hudVisible && !self.voiceMuted && self.activeDirectBindingId == binding }),
                  (capture == nil
                      ? self.voiceToggleRouter.hasNoActiveOrPendingCapture
                      : self.voiceToggleRouter.owns(capture, bindingId: binding, allowPending: true)) else { return }
            if case .failure = result {
                self.reportFailedInput(binding: binding)
                return
            }
            guard self.voiceManager.isCurrentCapture(capture) else { return }
            self.refreshInputReadiness()
        }
    }

    /// Only adoption waits; /direct/ack, mute, typing and dismissal stay live.
    /// startHostVoice rechecks the exact owner after the suspension.
    @MainActor
    func waitForVoiceStartup() async { await voiceStartup?.value }

    /// Return true only while the host still needs time to adopt the prepared tap.
    @MainActor
    func checkVoiceClaim(_ id: VoiceCaptureID, nowMs: Double = HostVoiceToggleRouter.monotonicNowMs()) -> Bool {
        guard voiceToggleRouter.expireUnclaimed(id, nowMs: nowMs) else { return voiceToggleRouter.isPending(id) }
        voiceManager.discardPreparedInput(for: id)
        if stateLock.withLock({ hudVisible && activeDirectBindingId == id.bindingId }) { finishFailedVoicePress() }
        return false
    }

    @MainActor
    func failPendingClaim(_ id: VoiceCaptureID) {
        guard voiceToggleRouter.retirePendingClaim(id) else { return }
        voiceManager.discardPreparedInput(for: id)
        directEventQueue.enqueue(kind: .voiceMute, requestId: UUID().uuidString.lowercased(),
                                 bindingId: id.bindingId, reason: "input_failed", voiceCapture: id)
        if stateLock.withLock({ hudVisible && activeDirectBindingId == id.bindingId }) { finishFailedVoicePress() }
    }

    @MainActor
    private func reportFailedInput(binding: String) {
        // Stage A has no stream.discard. The same scoped notice is idempotent
        // when a stream has already terminated or the engine retired first.
        if let id = voiceToggleRouter.retireFailedInput(bindingId: binding) {
            directEventQueue.enqueue(kind: .voiceMute, requestId: UUID().uuidString.lowercased(),
                                     bindingId: binding, reason: "input_failed", voiceCapture: id)
        }
        finishFailedVoicePress(inputFailed: true)
    }

    @MainActor
    private func finishFailedVoicePress(inputFailed: Bool = false) {
        cancelVerifyingWatchdog()
        let task = stateLock.withLock {
            currentMicState = .off
            hasWarmVoiceSession = false
            currentLiveCue = nil
            pendingStageARequestIds.removeAll()
            return directTaskState
        }
        guard let pill = pillController else { return }
        // Clear the cached row even when the panel isn't currently ordered front.
        pill.setLiveCue(source: .directUI, nil)
        pill.updateState(source: .directUI, micState: .off, taskState: task)
        // Only surface a HUD error card for genuine microphone hardware failures;
        // Voice Lock / startup failures fail silently without popping an error card.
        if inputFailed, pill.isVisible, let frame = pill.currentFrame, !task.isWorking {
            ensureCardController().display(
                source: .directUI, pillFrame: frame, text: L10n.t("voice_lock.ended.microphone_unavailable"),
                step: nil, speaking: false, persist: true, voiceNotice: true
            )
        }
    }

    private func performDirectCancelOrEmergencyStop(reason: String) {
        // 1. Always stop mic & playback first so UI never claims "off" while mic is open.
        //    Stop means "drop it": a half-spoken sentence must not be committed as a new turn.
        let capture = voiceToggleRouter.abandonPending()
        voiceManager.disable(discardStream: true)
        voiceManager.setPlaybackSpeaking(false)
        voiceManager.setAgentBusy(false)

        // 2. Yield any active desktop lease & tear down capture/held inputs + agent cursor.
        // Revoke before touching presentation. The scoped callbacks disarm the
        // last client; a later acquisition must keep its own stop hotkey. The explicit
        // command-period emergency stop is the one global stop; HUD/Esc and lease-scoped
        // stops go through `stopDirectHUD` / `matchingLeaseId` so peer background leases survive.
        leaseManager.interruptByUser(reason: reason, scope: .global)
        leaseClients.hidePassiveCues()

        // 3. Emit direct_cancel for active/pending request so Electron stops the turn cleanly.
        let (reqId, bindingId, draftToRestore) = stateLock.withLock { () -> (String?, String?, String?) in
            let r = activeDirectRequestId ?? pendingSubmitRequestId
            let b = activeDirectBindingId
            let d = pendingSubmitDraft
            pendingSubmitRequestId = nil
            pendingSubmitDraft = nil
            pendingVoice = nil
            pendingStageARequestIds.removeAll()
            activeDirectRequestId = nil
            bargeInBlockedRequestId = nil
            bargeInPending = false
            hudGeneration &+= 1
            voiceMuted = false
            currentMicState = .off
            currentLiveCue = nil
            return (r, b, d)
        }
        let generation = stateLock.withLock { hudGeneration }
        Task { @MainActor in
            guard self.stateLock.withLock({ self.hudGeneration == generation }) else { return }
            self.cancelThinkingFallbackTimer()
            self.cancelVerifyingWatchdog()
            self.pillController?.setLiveCue(source: .directUI, nil)
            self.pillController?.setFinalizedUserLine(source: .directUI, nil)
        }
        if reqId != nil || bindingId != nil {
            directEventQueue.enqueue(
                kind: .directCancel,
                requestId: reqId,
                bindingId: bindingId,
                reason: reason,
                voiceCapture: capture
            )
        }

        handleDirectUIPausedIfActive(stopVoice: true, restoredDraft: draftToRestore)
    }

    private func handleDirectUIPausedIfActive(stopVoice: Bool, restoredDraft: String? = nil) {
        if stopVoice {
            voiceManager.disable(discardStream: true)
        }
        let (hasDirect, mic, generation) = stateLock.withLock { () -> (Bool, MicCaptureState, UInt64) in
            let active = (activeDirectBindingId != nil && hudVisible)
            if active {
                directTaskState = .paused
                if stopVoice {
                    currentMicState = .off
                } else {
                    currentMicState = voiceManager.isListening ? currentMicState : .off
                }
            }
            return (active, currentMicState, hudGeneration)
        }

        guard hasDirect else { return }
        Task { @MainActor in
            guard self.stateLock.withLock({ self.hudGeneration == generation && self.hudVisible && self.directTaskState == .paused }),
                  let pill = self.pillController, pill.isVisible else { return }
            pill.setSendingDraft(false)
            if let restoredDraft, !restoredDraft.isEmpty {
                pill.restoreDraft(restoredDraft, focusField: true)
            }
            pill.updateState(source: .directUI, micState: mic, taskState: .paused)
            if let frame = pill.currentFrame {
                self.ensureCardController().display(
                    source: .directUI,
                    pillFrame: frame,
                    text: L10n.t("card.status.paused"),
                    step: nil,
                    speaking: false,
                    persist: true
                )
            }
        }
    }

    @MainActor
    private func stopDirectHUD(userInitiated: Bool, keepEditing: Bool = false) {
        // Invalidate the press and the UI before teardown. Neither an audio callback nor a
        // synchronous lease-revocation callback may schedule a fresh turn or Paused card.
        cancelThinkingFallbackTimer()
        cancelVerifyingWatchdog()
        let capture = voiceToggleRouter.abandonPending()
        let listening = voiceManager.listeningRequested
        let (request, binding, stop, draft) = stateLock.withLock {
            let request = activeDirectRequestId ?? pendingSubmitRequestId ?? pendingVoice?.requestId
            let binding = activeDirectBindingId
            let stop = request != nil || capture != nil || listening || voiceMuted || hasWarmVoiceSession
                || directTaskState != .idle || bargeInPending || bindingSubmittedWork || !pendingStageARequestIds.isEmpty
            let draft = pendingSubmitDraft
            hudVisible = keepEditing
            hudGeneration &+= 1
            // Even an unscoped late Hide or card for the stopped turn must not clear
            // an edit made after Stop. Keep the panel, never the old binding.
            activeDirectBindingId = keepEditing ? "direct-\(UUID().uuidString.lowercased())" : nil
            activeDirectRequestId = nil
            pendingSubmitRequestId = nil
            pendingSubmitDraft = nil
            pendingVoice = nil
            pendingStageARequestIds.removeAll()
            previousDirectRequestIdBeforeVoiceUtterance = nil
            previousDirectTaskStateBeforeVoiceUtterance = nil
            bargeInBlockedRequestId = nil
            bargeInPending = false
            voiceMuted = false
            hasWarmVoiceSession = false
            currentMicState = .off
            currentLiveCue = nil
            directTaskState = .idle
            return (request, binding, stop, draft)
        }
        // Leave an unrelated calibration alone. Discard on the audio channel before EOF,
        // independently of when the host receives direct_cancel on its long poll.
        if listening { voiceManager.disable(discardStream: true) }
        voiceManager.setPlaybackSpeaking(false)
        voiceManager.setAgentBusy(false)
        cardController?.hide(source: .directUI)
        if keepEditing {
            pillController?.setFinalizedUserLine(source: .directUI, nil)
            pillController?.updateState(source: .directUI, micState: .off, taskState: .idle)
            // restoreDraft never replaces a newer edit already in the field.
            pillController?.restoreDraft(draft ?? "", focusField: true)
        } else {
            pillController?.hide(source: .directUI)
        }
        // Companion hide: drop the passive pointer trail unless an active lease still owns it.
        if !keepEditing {
            physicalMonitor.clearPointerTrailIfIdle()
            // Dismissing the widget (host `/hud/hide`, a failed summon, the hotkey toggle)
            // ends the visible turn, so it is an authoritative cursor hide: every agent
            // cursor overlay the companion owns leaves the screen with the widget. A hide
            // that only ran on `userInitiated` left the turn's cursor imprinted on the
            // desktop after the widget was gone, and the retired lease overlays were no
            // longer reachable from any later hide.
            leaseClients.hideAll()
        }

        guard stop else { return }
        if userInitiated {
            for id in leaseClients.directIDs {
                leaseManager.interruptByUser(reason: "stop_button", matchingLeaseId: id)
            }
            if leaseManager.currentLease() == nil {
                leaseClients.unleased.invalidateReads()
                cursorOverlay.hideImmediately()
            }
        }
        directEventQueue.enqueue(
            kind: .directCancel,
            requestId: request,
            bindingId: binding,
            reason: userInitiated ? "stop_button" : "hud_hidden",
            voiceCapture: capture
        )
    }

    // MARK: - ComputerHostHandler

    public func isReady() async -> Bool {
        stateLock.withLock { ready }
    }

    /// Runs 100% off the MainActor using cached displays & frontmost app ID (< 1 ms!).
    public func handleStatus(context: AuthenticatedRequestContext, params: StatusParams) async throws -> StatusResult {
        #if arch(arm64)
        let arch = "arm64"
        #else
        let arch = "x64"
        #endif

        let perms = fastPermissionsSnapshot()

        let (frontmost, displaysSnapshot) = statusCacheLock.withLock { () -> (String?, [Display]?) in
            (cachedFrontmostAppId, cachedDisplays)
        }
        let displays: [Display]
        if let displaysSnapshot {
            displays = displaysSnapshot
        } else {
            let queried = Self.queryDisplaysViaCoreGraphics()
            statusCacheLock.withLock { cachedDisplays = queried }
            displays = queried
        }

        var capabilities = ComputerProtocol.defaultCapabilities
        if context.invocationSource == .directUI, await supportsAccessibilityRepair.value {
            capabilities.append("accessibility_repair")
        }
        // Passive user pointer context: physical pointer position (independent of synthetic
        // injection), the display it is on, and the AX element under it (bounded hit-test,
        // cached briefly so frequent status polls do not repeat AX IPC).
        let pointerPoint = physicalMonitor.userPointerLocation ?? CGEvent(source: nil)?.location
        let pointerElement: UserPointerElement? = if let pointerPoint {
            await UserPointerProbe.elementUnderPointer(at: pointerPoint)
        } else {
            nil
        }
        let userPointer = UserPointerComposer.context(
            point: pointerPoint,
            displays: displays,
            element: pointerElement
        )
        return StatusResult(
            platform: "darwin",
            arch: arch,
            appVersion: appVersion,
            capabilities: capabilities,
            permissions: perms,
            frontmostAppId: frontmost,
            secureInput: IsSecureEventInputEnabled(),
            displays: displays,
            activeLease: leaseManager.statusLease(for: context),
            listening: voiceManager.isListening,
            captureTier: captureEngine.currentCaptureTier,
            userPointer: userPointer
        )
    }

    public func handleApps(context: AuthenticatedRequestContext, params: AppsParams) async throws -> AppsResult {
        if params.operation == .list {
            return await axEngine.listAppsAsync()
        }
        guard let requested = params.target else {
            throw ComputerAPIError(httpStatus: 400, code: "invalid_params", message: "apps \(params.operation.rawValue) requires a target.")
        }
        let lease = try leaseManager.validateRequest(context)
        if params.operation.isWindowManagement {
            guard lease.mode == .input || lease.mode == .background else {
                throw ComputerAPIError(httpStatus: 403, code: "unsupported", message: "Window management requires an active input or background lease.")
            }
            let target = try lease.dispatchTarget(requested)
            let metadata = axEngine.findWindowMetadata(target: target)
            if lease.mode == .background {
                try lease.validateBackgroundOwner(pid: axEngine.runningAppPID(target: target), window: metadata?.windowId)
            }
            if case let .deny(code, message) = policyEngine.evaluateControlAccess(
                target: target,
                windowTitle: metadata?.title,
                paneIdentifier: axEngine.systemSettingsPaneIdentifier(target: target)
            ) {
                throw ComputerAPIError(httpStatus: 403, code: code, message: message)
            }
            let checkLease: @Sendable () throws -> Void = { [leaseManager] in
                _ = try leaseManager.validate(leaseId: lease.leaseId, sessionId: lease.sessionId, requiredMode: lease.mode)
            }
            defer {
                focusEpoch.invalidate()
                captureEngine.invalidateFilterCache()
            }
            return try await axEngine.manageWindow(
                target: target,
                operation: params.operation,
                x: params.x,
                y: params.y,
                width: params.width,
                height: params.height,
                checkLease: checkLease
            )
        }
        guard lease.mode == .input else {
            throw ComputerAPIError(httpStatus: 403, code: "unsupported", message: "App activation requires a foreground input lease.")
        }
        let target = try lease.dispatchTarget(requested)
        if target.windowId != nil {
            // launchApp activates an entire application and cannot honor a window pin.
            guard params.operation == .focus else {
                throw ComputerAPIError(httpStatus: 409, code: "stale_observation",
                                       message: "Cannot activate the specified window.")
            }
            // Do NOT reject off-Space windows before attempting Space-switching activation;
            // only nonexistent windows fail fast with 404 window_not_found.
            if axEngine.windowPresence(target: target) == .notFound {
                throw ComputerAPIError(
                    httpStatus: 404,
                    code: "window_not_found",
                    message: "Window '\(target.windowId ?? "")' not found in '\(target.appId)'."
                )
            }
        }
        // Workspace notifications can trail the RPC. Refresh on the action path, not on
        // every /status, and never assume the requested app won a concurrent focus change.
        defer {
            let frontmost = axEngine.frontmostAppBundleID()
            statusCacheLock.withLock { cachedFrontmostAppId = frontmost }
        }
        let checkLease: @Sendable () throws -> Void = { [leaseManager] in
            _ = try leaseManager.validate(leaseId: lease.leaseId, sessionId: lease.sessionId, requiredMode: .input)
        }
        let label = context.cursorIntent ?? L10n.t(params.operation == .focus ? "cursor.focus" : "cursor.launch")
        let onStarting: @Sendable () async -> (@Sendable () -> Void)? = { [self] in
            guard !options.isHeadless, lease.cursorScope == .desktop else { return nil }
            await ensureAppKitBooted()
            return await MainActor.run {
                let screens = NSScreen.screens
                let primaryHeight = screens.first?.frame.height ?? CGDisplayBounds(CGMainDisplayID()).height
                let visiblePillFrame = pillController.flatMap { $0.isVisible ? $0.currentFrame : nil }
                let targetScreen = visiblePillFrame.flatMap { pillRect in
                    screens.first { $0.frame.intersects(pillRect) }
                } ?? NSScreen.main ?? screens.first
                guard let screen = targetScreen else { return nil }
                let frame = visiblePillFrame ?? PillWindowController.computePillFrame(for: screen)
                let screenRight = screen.frame.maxX - 24
                let cgX = min(screenRight, frame.maxX + PillWindowController.topMargin)
                let cgY = primaryHeight - frame.midY
                let point = CGPoint(x: cgX, y: cgY)
                return leaseClients.client(for: lease.leaseId)?.overlay.showActivationIntent(
                    lease: lease, manager: leaseManager, origin: point, label: label
                )
            }
        }
        let onActivated: @Sendable (CursorAnchor?) async -> Void = { [self] anchor in
            guard !options.isHeadless else { return }
            await ensureAppKitBooted()
            // Revalidate the original exposed point, not a new window chosen by bundle ID.
            // A windowless foreground app can only receive an unanchored receipt.
            await inputEngine.showCursor(mode: .hover, anchor: anchor, label: label, target: target, lease: lease)
        }
        if params.operation == .focus {
            return try await axEngine.focusApp(target: target, scope: lease.cursorScope, onStarting: onStarting,
                                               checkLease: checkLease, onActivated: onActivated)
        }
        return try await axEngine.launchApp(target: target, scope: lease.cursorScope, onStarting: onStarting,
                                            checkLease: checkLease, onActivated: onActivated)
    }

    /// Observe is ordinarily lease-free. A slow capture or delayed read must never resurface
    /// after a stop, supersede a newer action, or take over another lease's cursor.
    private func showReadingCue(
        context: AuthenticatedRequestContext, target: Target, bounds: Rect?, ticket: CursorReadTicket
    ) async {
        let active = leaseManager.statusLease(for: context)
        guard !options.isHeadless, !Task.isCancelled, ticket.permits(active: active),
              let client = leaseClients.client(for: context.leaseId),
              axEngine.runningAppPID(target: target) != nil else { return }
        let scope = active?.cursorScope ?? context.presentationScope
        await ensureAppKitBooted()
        let label = context.cursorIntent ?? L10n.t("cursor.observe")
        await MainActor.run {
            // Check before replacing the slot too: a slower, older capture can
            // finish after the latest eligible read is already waiting there.
            guard !Task.isCancelled, ticket.isCurrent(epoch: client.readEpoch,
                                                      generation: client.overlay.stateGeneration) else { return }
            client.overlay.afterReceipt { [weak self, weak client] in
                guard let self, let client, !Task.isCancelled,
                      ticket.isCurrent(epoch: client.readEpoch, generation: client.overlay.stateGeneration),
                      ticket.permits(active: self.leaseManager.statusLease(for: context)),
                      self.axEngine.runningAppPID(target: target) != nil else { return }
                // Reading must not move the agent cursor: keep it at its current / last known
                // point when that still anchors inside the target window, instead of falling
                // back to the point-less anchor (the window centre). Only a first show, or a
                // previous point that no longer anchors, lands on the window centre.
                let anchor = CursorReadAnchor.resolve(
                    previousPoint: client.overlay.snapshot.cgPoint,
                    anchorAt: {
                        self.axEngine.cursorAnchor(
                            target: target, point: $0, windowBounds: bounds?.cgRect, scope: scope
                        )
                    },
                    fallback: {
                        self.axEngine.cursorAnchor(target: target, windowBounds: bounds?.cgRect, scope: scope)
                    }
                )
                let text = anchor == nil && scope == .desktop ? self.axEngine.appScopedIntent(target: target, label: label) : label
                client.overlay.showReading(at: anchor?.point, label: text, ticket: ticket,
                                           scope: scope, target: target, anchor: anchor) { [weak self, weak client] in
                    guard let self, let client, client.readEpoch == ticket.epoch else { return false }
                    return self.stateLock.withLock { self.ready }
                }
            }
        }
    }

    public func handleObserve(context: AuthenticatedRequestContext, params: ObserveParams) async throws -> ObservationResult {
        let result = try await observeCore(context: context, params: params)
        return await attachingPointerContext(to: result, params: params)
    }

    /// Captures `user_pointer` (and, when `pointer_history_s > 0`, the bounded passive
    /// `pointer_trail`) at response time and attaches it to the observation. Bounded: the AX
    /// element hit-test gives up after its budget and `nil` is returned for missing pieces.
    private func attachingPointerContext(
        to result: ObservationResult,
        params: ObserveParams
    ) async -> ObservationResult {
        let requestedHistory = params.pointerHistoryS ?? 0
        let point = physicalMonitor.userPointerLocation ?? CGEvent(source: nil)?.location
        let element: UserPointerElement? = if let point {
            await UserPointerProbe.elementUnderPointer(at: point)
        } else {
            nil
        }
        let displays: [Display]
        if let cached = statusCacheLock.withLock({ cachedDisplays }) {
            displays = cached
        } else {
            let queried = Self.queryDisplaysViaCoreGraphics()
            statusCacheLock.withLock { cachedDisplays = queried }
            displays = queried
        }
        let userPointer = UserPointerComposer.context(point: point, displays: displays, element: element)
        guard requestedHistory > 0 else {
            return result.withPointerContext(userPointer: userPointer, pointerTrail: nil)
        }
        let now = ProcessInfo.processInfo.systemUptime
        let snapshot = physicalMonitor.pointerTrail.snapshot(spanSeconds: requestedHistory, now: now)
        let trail = UserPointerComposer.trailPayload(from: snapshot, spanSeconds: requestedHistory)
        return result.withPointerContext(userPointer: userPointer, pointerTrail: trail)
    }

    private func observeCore(context: AuthenticatedRequestContext, params: ObserveParams) async throws -> ObservationResult {
        try params.validateTargetRequirement()
        try params.validatePointerHistory()
        let trimmedDisplayId = params.displayId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedDisplayId = (trimmedDisplayId?.isEmpty == false) ? trimmedDisplayId : nil

        let started = ProcessInfo.processInfo.systemUptime
        // One WindowServer scan per request: pid resolution, window metadata, AX window
        // matching and lease owner checks all share this snapshot.
        let windowCache = AccessibilityEngine.WindowListCache()
        // A lease-free desktop observation may precede input acquisition. Once
        // leased, the bound scope wins over any later request header.
        var includeMenus = context.cursorScope == .desktop
        if context.leaseId != nil {
            let lease = try leaseManager.validateRequest(context)
            includeMenus = lease.mode == .input && lease.cursorScope == .desktop
            let isDisplayScopedCapture = (params.mode == .screenshot) || (params.mode == .ocr && normalizedDisplayId != nil)
            if lease.mode == .background && isDisplayScopedCapture {
                throw ComputerAPIError(httpStatus: 409, code: "stale_observation",
                                       message: "Observation must stay within the leased target.")
            }
            if let reqTarget = params.target {
                guard try lease.dispatchTarget(reqTarget) == reqTarget else {
                    throw ComputerAPIError(httpStatus: 409, code: "stale_observation",
                                           message: "Observation must stay within the leased target.")
                }
                if lease.mode == .background {
                    try lease.validateBackgroundOwner(pid: axEngine.runningAppPID(target: reqTarget, windowCache: windowCache),
                                                      window: axEngine.findWindowMetadata(target: reqTarget, cache: windowCache)?.windowId)
                }
            } else {
                // Targetless display capture under an active lease is permitted ONLY when the lease
                // is non-background and either stream-mode or desktop-scoped.
                try lease.validateTargetlessObserve(mode: params.mode, displayId: normalizedDisplayId)
            }
        }
        // Only an authorized request may supersede an older deferred cue. An
        // actual read is announced only after capture and policy checks succeed.
        guard let client = leaseClients.client(for: context.leaseId) else {
            throw LeaseError.leaseInvalidOrExpired(leaseId: context.leaseId)
        }
        let ticket = CursorReadTicket(
            context: context,
            epoch: client.invalidateReads(),
            generation: client.overlay.stateGeneration,
            started: started
        )
        let obsId = "obs_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(16).lowercased())"
        let now = Date().timeIntervalSince1970
        let secureActive = IsSecureEventInputEnabled()

        switch params.mode {
        case .ax, .axDiff:
            guard let target = params.target else {
                throw ComputerAPIError(
                    httpStatus: 400,
                    code: "invalid_params",
                    message: "Observation mode '\(params.mode.rawValue)' requires 'target'."
                )
            }
            // Strict Tier 0: NEVER calls ScreenCaptureKit!
            let axRes = try await axEngine.observeAX(
                target: target,
                observationId: obsId,
                mode: params.mode,
                baseObservationId: params.baseObservationId,
                maxDepth: params.maxDepth,
                lineBudget: params.lineBudget,
                includeMenus: includeMenus,
                maxNodes: params.maxNodes,
                windowCache: windowCache
            )
            await showReadingCue(context: context, target: target, bounds: axRes.windowBounds, ticket: ticket)
            return ObservationResult(
                observationId: obsId,
                target: target,
                capturedAt: now,
                mode: params.mode,
                tree: axRes.tree,
                frame: nil,
                windowTitle: axRes.windowTitle,
                secureInput: secureActive
            )

        case .windowScreenshot, .screenshot:
            let windowScoped = (params.mode == .windowScreenshot)
            if windowScoped, params.target == nil {
                throw ComputerAPIError(
                    httpStatus: 400,
                    code: "invalid_params",
                    message: "Observation mode '\(params.mode.rawValue)' requires 'target'."
                )
            }
            // Reject a vanished or replaced window even when capture spanned a move,
            // surfacing off-Space windows as structured 409 `window_off_space`.
            let pinnedTarget: Target? = if windowScoped, let t = params.target, t.windowId != nil { t } else { nil }
            if let pinned = pinnedTarget, axEngine.findWindowMetadata(target: pinned, cache: windowCache) == nil {
                if axEngine.windowPresence(target: pinned) == .offSpace {
                    throw ScreenCaptureErrorClassifier.makeWindowOffSpaceError(
                        appId: pinned.appId,
                        windowId: pinned.windowId,
                        reason: "window_off_space"
                    )
                }
                throw ComputerAPIError(httpStatus: 409, code: "stale_observation", message: "Window is unavailable.")
            }
            let captured = try await captureEngine.captureSingleFrame(
                observationId: obsId,
                target: params.target,
                windowScoped: windowScoped,
                scale: params.scale,
                displayId: normalizedDisplayId,
                crop: params.crop,
                maxEdge: params.maxEdge,
                format: params.format,
                jpegQuality: params.jpegQuality,
                includeImageData: true
            )
            if let pinned = pinnedTarget, params.crop == nil,
               axEngine.findWindowMetadata(target: pinned, cache: windowCache)?.bounds?.cgRect.integral != captured.windowBounds.cgRect.integral
            {
                throw ComputerAPIError(httpStatus: 409, code: "stale_observation", message: "Window changed during capture.")
            }

            var ocrBlocks: [OCRTextBlock]?
            var ocrLatencyMs: Double?
            if params.includeOcr == true, let cgImage = captured.cgImage {
                let ocrOut = try await runVisionOCR(cgImage: cgImage, geometry: captured.frame.geometry)
                ocrBlocks = ocrOut.blocks
                ocrLatencyMs = ocrOut.latencyMs
            }

            // Emit only after the frame is packaged. A display capture's bounds describe
            // the display, not the target window, so never aim at the display midpoint,
            // and skip the reading cue when no app target anchors it.
            if let target = params.target {
                await showReadingCue(
                    context: context, target: target,
                    bounds: windowScoped ? captured.windowBounds : nil, ticket: ticket
                )
            }
            return ObservationResult(
                observationId: obsId,
                target: params.target,
                capturedAt: now,
                mode: params.mode,
                tree: nil,
                frame: captured.frame,
                windowTitle: captured.windowTitle,
                secureInput: IsSecureEventInputEnabled(),
                ocrBlocks: ocrBlocks,
                ocrLatencyMs: ocrLatencyMs
            )

        case .ocr:
            let windowScoped = (normalizedDisplayId == nil)
            if windowScoped, params.target == nil {
                throw ComputerAPIError(
                    httpStatus: 400,
                    code: "invalid_params",
                    message: "Observation mode '\(params.mode.rawValue)' requires 'target'."
                )
            }
            let pinnedTarget: Target? = if windowScoped, let t = params.target, t.windowId != nil { t } else { nil }
            if let pinned = pinnedTarget, axEngine.findWindowMetadata(target: pinned, cache: windowCache) == nil {
                if axEngine.windowPresence(target: pinned) == .offSpace {
                    throw ScreenCaptureErrorClassifier.makeWindowOffSpaceError(
                        appId: pinned.appId,
                        windowId: pinned.windowId,
                        reason: "window_off_space"
                    )
                }
                throw ComputerAPIError(httpStatus: 409, code: "stale_observation", message: "Window is unavailable.")
            }
            // Capture frame with full policy + Secure Input fences and cache `frame_id` for
            // immediate pointer clicks, while omitting `data_b64` so OCR responses stay tiny.
            let captured = try await captureEngine.captureSingleFrame(
                observationId: obsId,
                target: params.target,
                windowScoped: windowScoped,
                scale: params.scale,
                displayId: normalizedDisplayId,
                crop: params.crop,
                maxEdge: params.maxEdge,
                format: params.format,
                jpegQuality: params.jpegQuality,
                includeImageData: false
            )
            if let pinned = pinnedTarget, params.crop == nil,
               axEngine.findWindowMetadata(target: pinned, cache: windowCache)?.bounds?.cgRect.integral != captured.windowBounds.cgRect.integral
            {
                throw ComputerAPIError(httpStatus: 409, code: "stale_observation", message: "Window changed during capture.")
            }
            guard let cgImage = captured.cgImage else {
                throw ComputerAPIError(
                    httpStatus: 500,
                    code: "ocr_failed",
                    message: "Captured frame image was unavailable for Vision OCR.",
                    retryable: true
                )
            }
            let ocrOut = try await runVisionOCR(cgImage: cgImage, geometry: captured.frame.geometry)
            if let target = params.target {
                await showReadingCue(
                    context: context, target: target,
                    bounds: windowScoped ? captured.windowBounds : nil, ticket: ticket
                )
            }
            return ObservationResult(
                observationId: obsId,
                target: params.target,
                capturedAt: now,
                mode: .ocr,
                tree: nil,
                frame: captured.frame,
                windowTitle: captured.windowTitle,
                secureInput: false,
                ocrBlocks: ocrOut.blocks,
                ocrLatencyMs: ocrOut.latencyMs
            )

        case .streamFrames:
            // Reading HFR stream frames requires an active lease owning the running capture stream.
            let lease = try leaseManager.validateRequest(context)
            guard captureEngine.isStreamActiveForLease(lease.leaseId) else {
                throw ComputerAPIError(
                    httpStatus: 409,
                    code: "stream_not_active",
                    message: "No active HFR capture stream for this lease. Acquire a stream lease or an input lease with capture_stream.enabled=true."
                )
            }
            let streamOut = try captureEngine.readStreamFrames(
                observationId: obsId,
                afterSeq: params.afterSeq ?? 0,
                maxFrames: params.maxFrames ?? 4,
                waitMs: params.waitMs ?? 0,
                format: params.format,
                jpegQuality: params.jpegQuality
            )
            return ObservationResult(
                observationId: obsId,
                target: params.target,
                capturedAt: now,
                mode: .streamFrames,
                tree: nil,
                frame: streamOut.frames.last?.frame,
                windowTitle: streamOut.windowTitle,
                secureInput: secureActive,
                frames: streamOut.frames,
                streamTelemetry: streamOut.telemetry
            )
        }
    }

    /// Vision OCR over a captured frame. OCR is read-only observation of pixels the
    /// capture path already allowed, so macOS Secure Event Input does not gate it:
    /// secure fields stay redacted in AX output and are refused for AX value reads.
    private func runVisionOCR(
        cgImage: CGImage,
        geometry: FrameGeometry
    ) async throws -> VisionOCREngine.OCRResult {
        do {
            return try await VisionOCREngine.recognizeText(cgImage: cgImage, geometry: geometry)
        } catch {
            throw ComputerAPIError(
                httpStatus: 500,
                code: "ocr_failed",
                message: "Vision OCR recognition failed: \(error.localizedDescription)",
                retryable: true
            )
        }
    }

    public func handleAct(context: AuthenticatedRequestContext, params: ActParams) async throws -> ActionReceipt {
        if !options.isHeadless {
            await ensureAppKitBooted()
        }
        let receipt = try await inputEngine.execute(
            context: context,
            action: params.action,
            settle: params.settle ?? .none,
            requestedTarget: params.target,
            returnDiff: params.returnDiff ?? false,
            returnScreenshot: params.returnScreenshot ?? false
        )
        if recordingEngine.isRecording {
            emitRecordingTelemetry(
                for: params.action,
                context: context,
                requestedTarget: params.target,
                executedUptime: ProcessInfo.processInfo.systemUptime
            )
        }
        return receipt
    }

    public func handleBatch(context: AuthenticatedRequestContext, params: BatchParams) async throws -> BatchResult {
        if !options.isHeadless {
            await ensureAppKitBooted()
        }
        let requestedTarget = params.target
        let result = try await inputEngine.executeBatch(
            context: context,
            actions: params.actions,
            settle: params.settle ?? .none,
            requestedTarget: requestedTarget,
            returnDiff: params.returnDiff ?? false,
            returnScreenshot: params.returnScreenshot ?? false,
            onActionCompleted: { [weak self] action, _, completedUptime in
                guard let self, self.recordingEngine.isRecording else { return }
                self.emitRecordingTelemetry(
                    for: action,
                    context: context,
                    requestedTarget: requestedTarget,
                    executedUptime: completedUptime
                )
            }
        )
        return result
    }

    private func emitRecordingTelemetry(
        for action: ComputerAction,
        context: AuthenticatedRequestContext,
        requestedTarget: Target?,
        executedUptime: TimeInterval
    ) {
        let fallbackTarget = requestedTarget ?? (try? leaseManager.validateRequest(context))?.target
        var resolvedAppId = fallbackTarget?.appId
        var resolvedWindowId = fallbackTarget?.windowId
        var desktopPoint: CGPoint?

        switch action {
        case let .click(obsId, frameId, x, y, _, _),
             let .doubleClick(obsId, frameId, x, y, _, _),
             let .tripleClick(obsId, frameId, x, y, _, _),
             let .hover(obsId, frameId, x, y),
             let .mouseDown(obsId, frameId, x, y, _, _),
             let .mouseUp(obsId, frameId, x, y, _, _),
             let .scroll(obsId, frameId, x, y, _, _, _):
            if let frameId, let obsId, let meta = captureEngine.lookupFrame(observationId: obsId, frameId: frameId) {
                resolvedAppId = resolvedAppId ?? meta.target?.appId
                resolvedWindowId = resolvedWindowId ?? meta.target?.windowId
                if let pt = try? meta.geometry.modelToDesktopLogical(x: x, y: y, captureBounds: meta.captureBounds) {
                    desktopPoint = CGPoint(x: pt.x, y: pt.y)
                }
            } else if frameId == nil {
                desktopPoint = CGPoint(x: x, y: y)
            }
        case let .drag(obsId, frameId, _, _, endX, endY, _, _, _, _):
            if let frameId, let obsId, let meta = captureEngine.lookupFrame(observationId: obsId, frameId: frameId) {
                resolvedAppId = resolvedAppId ?? meta.target?.appId
                resolvedWindowId = resolvedWindowId ?? meta.target?.windowId
                if let pt = try? meta.geometry.modelToDesktopLogical(x: endX, y: endY, captureBounds: meta.captureBounds) {
                    desktopPoint = CGPoint(x: pt.x, y: pt.y)
                }
            } else if frameId == nil {
                desktopPoint = CGPoint(x: endX, y: endY)
            }
        case let .normalizedPointer(base, targets):
            // Same telemetry as the wrapped integer action, with the recorded desktop
            // point taken from the fraction-derived target when one is present.
            switch base {
            case let .click(obsId, frameId, x, y, _, _),
                 let .doubleClick(obsId, frameId, x, y, _, _),
                 let .tripleClick(obsId, frameId, x, y, _, _),
                 let .hover(obsId, frameId, x, y),
                 let .mouseDown(obsId, frameId, x, y, _, _),
                 let .mouseUp(obsId, frameId, x, y, _, _),
                 let .scroll(obsId, frameId, x, y, _, _, _):
                if let frameId, let obsId, let meta = captureEngine.lookupFrame(observationId: obsId, frameId: frameId) {
                    resolvedAppId = resolvedAppId ?? meta.target?.appId
                    resolvedWindowId = resolvedWindowId ?? meta.target?.windowId
                    desktopPoint = Self.telemetryDesktopPoint(
                        targets.point, x: x, y: y, geometry: meta.geometry, captureBounds: meta.captureBounds
                    )
                } else if frameId == nil {
                    desktopPoint = CGPoint(x: x, y: y)
                }
            case let .drag(obsId, frameId, _, _, endX, endY, _, _, _, _):
                if let frameId, let obsId, let meta = captureEngine.lookupFrame(observationId: obsId, frameId: frameId) {
                    resolvedAppId = resolvedAppId ?? meta.target?.appId
                    resolvedWindowId = resolvedWindowId ?? meta.target?.windowId
                    desktopPoint = Self.telemetryDesktopPoint(
                        targets.end, x: endX, y: endY, geometry: meta.geometry, captureBounds: meta.captureBounds
                    )
                } else if frameId == nil {
                    desktopPoint = CGPoint(x: endX, y: endY)
                }
            default:
                break
            }
        default:
            break
        }

        recordingEngine.recordActionEvent(
            action: action,
            appId: resolvedAppId,
            windowId: resolvedWindowId,
            desktopPoint: desktopPoint,
            atUptime: executedUptime
        )
    }

    /// The desktop point recorded for a pointer action: fraction-derived when the client
    /// supplied normalized coordinates, else the legacy integer map.
    private static func telemetryDesktopPoint(
        _ normalized: NormalizedPoint?,
        x: Int,
        y: Int,
        geometry: FrameGeometry,
        captureBounds: Rect
    ) -> CGPoint? {
        if let normalized,
           let pt = try? geometry.modelToDesktopFraction(u: normalized.u, v: normalized.v, captureBounds: captureBounds) {
            return CGPoint(x: pt.x, y: pt.y)
        }
        if let pt = try? geometry.modelToDesktopLogical(x: x, y: y, captureBounds: captureBounds) {
            return CGPoint(x: pt.x, y: pt.y)
        }
        return nil
    }

    public func handleRecordStart(
        context: AuthenticatedRequestContext,
        params: RecordStartParams
    ) async throws -> RecordStartResult {
        try await recordingEngine.startRecording(params: params)
    }

    public func handleRecordStop(
        context: AuthenticatedRequestContext,
        params: RecordStopParams
    ) async throws -> RecordStopResult {
        try await recordingEngine.stopRecording(params: params)
    }

    public func handleRecordStatus(
        context: AuthenticatedRequestContext,
        params: RecordStatusParams
    ) async throws -> RecordStatusResult {
        recordingEngine.status()
    }

    public func handleCursorState(context: AuthenticatedRequestContext, params: CursorStateParams) async throws -> CursorStateResult {
        let hidden = CursorStateResult(ok: true, visible: false, mode: .hidden)
        if context.invocationSource == .agentTool {
            // Resolve ONLY the caller's own active lease and per-lease overlay client so
            // concurrent clients can never read, overwrite, or hide another lease's cursor.
            let lease: LeaseInfo
            if context.leaseId != nil {
                lease = try leaseManager.validateRequest(context)
            } else if let own = leaseManager.activeLease(for: context) {
                lease = own
            } else {
                return hidden
            }
            guard let leaseOverlay = leaseClients.client(for: lease.leaseId)?.overlay else {
                return hidden
            }

            if params.mode == .hidden {
                let snap = leaseOverlay.apply(params: params)
                return CursorStateResult(ok: true, visible: snap.visible, mode: snap.mode)
            }

            // Lease-authenticated agent cursor updates (e.g. `.thinking` heartbeat across LLM rounds).
            // Strictly validates allowlisted `label_key` (never arbitrary untrusted free-form text).
            let resolvedLabel: String?
            if let key = params.labelKey {
                guard CursorStateParams.allowedAgentLabelKeys.contains(key) else {
                    throw ComputerAPIError(
                        httpStatus: 400,
                        code: "invalid_params",
                        message: "Unsupported agent cursor 'label_key': '\(key)'."
                    )
                }
                resolvedLabel = L10n.t(key)
            } else if params.mode == .thinking {
                resolvedLabel = L10n.t("cursor.thinking")
            } else {
                resolvedLabel = nil
            }

            if !options.isHeadless {
                await ensureAppKitBooted()
            }

            let explicitPoint: CGPoint? = if let x = params.x, let y = params.y { CGPoint(x: x, y: y) } else { nil }
            let anchorPoint = explicitPoint ?? inputEngine.lastCursorPoint(for: lease.leaseId)
            let anchor = axEngine.cursorAnchor(
                target: lease.target,
                point: anchorPoint,
                scope: lease.cursorScope,
                allowInteractiveOverlays: true
            )
            let remainingMs = Int(max(200, (lease.expiresAt - Date().timeIntervalSince1970) * 1000.0))
            let requestedTTL = params.ttlMs ?? AgentCursorOverlay.activeLeaseThinkingTTLMs
            let effectiveTTL = min(AgentCursorOverlay.activeLeaseThinkingTTLMs, min(requestedTTL, remainingMs))

            var resultSnap = leaseOverlay.snapshot
            LeaseBoundCursorEmitter.emitIfLeaseValid(
                leaseManager: leaseManager,
                lease: lease,
                requiredMode: lease.mode
            ) { leaseGuard in
                resultSnap = leaseOverlay.showLeaseState(
                    mode: params.mode,
                    at: explicitPoint ?? anchor?.point ?? anchorPoint,
                    label: resolvedLabel,
                    ttlMs: effectiveTTL,
                    scope: lease.cursorScope,
                    target: lease.target,
                    anchor: anchor,
                    leaseGuard: leaseGuard
                )
            }
            return CursorStateResult(ok: true, visible: resultSnap.visible, mode: resultSnap.mode)
        }

        // Direct UI callers with an explicit leaseId update ONLY their own lease overlay.
        if context.leaseId != nil {
            let lease = try leaseManager.validateRequest(context)
            // Never promote a window-bound (`.app`-scoped) direct_ui lease to `.desktop` level.
            guard params.mode == .hidden || lease.cursorScope != .app else {
                return hidden
            }
            guard leaseClients.client(for: lease.leaseId) != nil else {
                return hidden
            }
            if !options.isHeadless && params.mode != .hidden {
                guard context.invocationSource == .directUI, context.hasValidControlKey else { return hidden }
                await ensureAppKitBooted()
            }
            if let hook = beforeDirectLeaseCursorApplyForTesting {
                await hook()
            }
            // Revalidate lease ownership & client registration AFTER any AppKit boot hop so
            // a lease revoked mid-boot can never paint onto a stale overlay.
            guard let liveLease = try? leaseManager.validateRequest(context),
                  liveLease.leaseId == lease.leaseId,
                  let liveOverlay = leaseClients.client(for: liveLease.leaseId)?.overlay
            else {
                return hidden
            }
            if params.mode == .hidden {
                let snap = liveOverlay.apply(params: params)
                return CursorStateResult(ok: true, visible: snap.visible, mode: snap.mode)
            }
            var resultSnap = AgentCursorOverlay.StateSnapshot(visible: false, mode: .hidden, cgPoint: nil, label: nil)
            let emitted = LeaseBoundCursorEmitter.emitIfLeaseValid(
                leaseManager: leaseManager,
                lease: liveLease,
                requiredMode: liveLease.mode
            ) { leaseGuard in
                resultSnap = liveOverlay.apply(params: params, leaseGuard: leaseGuard)
            }
            guard emitted else { return hidden }
            return CursorStateResult(ok: true, visible: resultSnap.visible, mode: resultSnap.mode)
        }

        // Legacy unleased manual endpoint has no target. It may never create a second
        // desktop pointer or hide a client-owned window receipt while any lease is active.
        if params.mode == .hidden {
            // A hide is authoritative and never silently dropped: with no lease in flight
            // every companion overlay goes (including a release tail a retired lease left
            // behind); with a lease active only the passive cues go, because the lease owns
            // its own cursor and clears it when it ends.
            if leaseManager.currentLease() == nil {
                leaseClients.hideAll()
            } else {
                leaseClients.hidePassiveCues()
            }
            let snap = cursorOverlay.snapshot
            return CursorStateResult(ok: true, visible: snap.visible, mode: snap.mode)
        }
        guard leaseManager.currentLease() == nil else { return hidden }
        if !options.isHeadless {
            guard context.invocationSource == .directUI, context.hasValidControlKey else { return hidden }
            await ensureAppKitBooted()
            guard leaseManager.currentLease() == nil else { return hidden }
        }
        let snap = cursorOverlay.apply(params: params)
        return CursorStateResult(ok: true, visible: snap.visible, mode: snap.mode)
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
            // Bundle-level gate on lease acquire allows acquiring a lease to launch/navigate
            // System Settings while still refusing hard-denied, credential, and user-blocked apps;
            // every actual observation/input/window-management/background-lease check enforces the
            // live per-pane title boundary fail-closed.
            let decision = policyEngine.evaluateAppAccess(bundleId: target.appId)
            if case let .deny(code, message) = decision {
                throw ComputerAPIError(httpStatus: 403, code: code, message: message)
            }

            var backgroundPID: Int32?
            if mode == .background {
                // No probing by activation, and no implicit "frontmost" fallback.
                guard let id = target.windowId, !id.isEmpty else { throw LeaseError.missingTarget }
                guard let pid = axEngine.runningAppPID(target: target), pid > 0,
                      let window = axEngine.findWindowMetadata(target: target), window.windowId == id,
                      axEngine.runningAppPID(target: target) == pid else {
                    throw ComputerAPIError(httpStatus: 409, code: "stale_observation",
                                           message: "A running application and exact window are required for background control.")
                }
                backgroundPID = pid
                // A background lease is semantic-only (AX, no synthetic events): Secure
                // Event Input does not gate it, only the protected-surface rules do.
                if case let .deny(code, message) = policyEngine.evaluateControlAccess(
                    target: target, windowTitle: window.title,
                    paneIdentifier: axEngine.systemSettingsPaneIdentifier(target: target)
                ) {
                    throw ComputerAPIError(httpStatus: 403, code: code, message: message)
                }
            }
            let lease = try leaseManager.acquire(
                sessionId: context.sessionId,
                turnId: context.turnId,
                workerId: context.workerId,
                mode: mode,
                target: target,
                ttlSeconds: params.ttlSeconds,
                cursorScope: context.presentationScope,
                backgroundPID: backgroundPID
            )
            do {
                try leaseClients.register(lease, origin: context.invocationSource, manager: leaseManager) {
                    physicalMonitor.setLeaseActive(true)
                    if !options.disableHotkey {
                        // Emergency-stop (Cmd-.) registration is best-effort, never an acquire
                        // gate: Carbon may refuse the chord (eventHotKeyExistsErr) while the
                        // HUD stop button, Esc and lease-scoped interrupt remain available.
                        hotkeyManager.armEmergencyStopBestEffort()
                    }
                }
                // An explicit stop (`⌘.` / Stop button) can arrive while ScreenCaptureKit starts.
                try Task.checkCancellation()
                _ = try leaseManager.validate(leaseId: lease.leaseId, sessionId: context.sessionId, requiredMode: mode)
                if mode == .stream || (mode == .input && params.captureStream?.enabled == true) {
                    try await captureEngine.startTier2Stream(
                        leaseId: lease.leaseId,
                        target: target,
                        config: params.captureStream ?? CaptureStreamConfig(enabled: true)
                    )
                    try Task.checkCancellation()
                    _ = try leaseManager.validate(leaseId: lease.leaseId, sessionId: context.sessionId, requiredMode: mode)
                }
            } catch {
                if captureEngine.isStreamActiveForLease(lease.leaseId) { captureEngine.stopTier2StreamSync() }
                _ = try? leaseManager.release(leaseId: lease.leaseId, sessionId: context.sessionId)
                throw error
            }
            if mode == .input {
                // Show the visible agent cursor immediately at t=0 on lease acquisition (both
                // `.desktop` and `.app` scopes) instead of waiting until after the first click
                // finishes or staying invisible during initial LLM thinking.
                if !options.isHeadless {
                    await ensureAppKitBooted()
                }
                let initialAnchor = axEngine.cursorAnchor(
                    target: target,
                    scope: lease.cursorScope,
                    allowInteractiveOverlays: true
                )
                let fallbackPoint: CGPoint?
                if initialAnchor == nil && lease.cursorScope == .desktop {
                    // Fallback order when the target isn't frontmost yet:
                    // 1. Visible target window center (if running & unoccluded in background)
                    // 2. Beside the visible Pill HUD
                    // 3. Active display center
                    if let visibleTargetPoint = axEngine.cursorAnchor(
                        target: target,
                        scope: .app,
                        allowInteractiveOverlays: true
                    )?.point {
                        fallbackPoint = visibleTargetPoint
                    } else if !options.isHeadless {
                        fallbackPoint = await MainActor.run {
                            let screens = NSScreen.screens
                            let primaryHeight = screens.first?.frame.height ?? CGDisplayBounds(CGMainDisplayID()).height
                            if let pillFrame = pillController.flatMap({ $0.isVisible ? $0.currentFrame : nil }),
                               let screen = screens.first(where: { $0.frame.intersects(pillFrame) }) ?? NSScreen.main ?? screens.first
                            {
                                return CGPoint(
                                    x: min(screen.frame.maxX - 24, pillFrame.maxX + PillWindowController.topMargin),
                                    y: primaryHeight - pillFrame.midY
                                )
                            }
                            let screen = NSScreen.main ?? screens.first
                            if let frame = screen?.visibleFrame {
                                return CGPoint(x: frame.midX, y: primaryHeight - frame.midY)
                            }
                            let mainBounds = CGDisplayBounds(CGMainDisplayID())
                            return CGPoint(x: mainBounds.midX, y: mainBounds.midY)
                        }
                    } else {
                        let mainBounds = CGDisplayBounds(CGMainDisplayID())
                        fallbackPoint = CGPoint(x: mainBounds.midX, y: mainBounds.midY)
                    }
                } else {
                    fallbackPoint = nil
                }
                let startPoint = initialAnchor?.point ?? fallbackPoint
                let remainingMs = Int(max(200, (lease.expiresAt - Date().timeIntervalSince1970) * 1000.0))
                let thinkingTTL = min(AgentCursorOverlay.activeLeaseThinkingTTLMs, remainingMs)
                if let leaseOverlay = leaseClients.client(for: lease.leaseId)?.overlay {
                    LeaseBoundCursorEmitter.emitIfLeaseValid(
                        leaseManager: leaseManager,
                        lease: lease,
                        requiredMode: .input
                    ) { leaseGuard in
                        _ = leaseOverlay.showLeaseState(
                            mode: .thinking,
                            at: startPoint,
                            label: context.cursorIntent ?? L10n.t("cursor.thinking"),
                            ttlMs: thinkingTTL,
                            scope: lease.cursorScope,
                            target: target,
                            anchor: initialAnchor,
                            leaseGuard: leaseGuard
                        )
                    }
                }
            }
            return LeaseResult(leaseId: lease.leaseId, lease: lease)

        case .renew:
            let active = try leaseManager.validateRequest(context, params: params)
            if active.mode == .background {
                try active.validateBackgroundOwner(pid: axEngine.runningAppPID(target: active.target),
                                                   window: axEngine.findWindowMetadata(target: active.target)?.windowId)
            }
            let lease = try leaseManager.renew(
                leaseId: context.leaseId,
                sessionId: context.sessionId,
                ttlSeconds: params.ttlSeconds
            )
            return LeaseResult(leaseId: lease.leaseId, lease: lease)

        case .release:
            _ = try leaseManager.validateRequest(context, params: params)
            let released = try leaseManager.release(
                leaseId: context.leaseId,
                sessionId: context.sessionId
            )
            return LeaseResult(leaseId: released.leaseId, lease: nil)
        }
    }

    public func handleLeaseUpdate(
        context: AuthenticatedRequestContext,
        params: LeaseUpdateParams
    ) async throws -> LeaseUpdateResult {
        let active = try leaseManager.validateRequest(context)
        switch params.operation {
        case .renew:
            if active.mode == .background {
                try active.validateBackgroundOwner(
                    pid: axEngine.runningAppPID(bundleId: active.target.appId),
                    window: axEngine.findWindowMetadata(target: active.target)?.windowId
                )
            }
            let renewed = try leaseManager.renew(
                leaseId: active.leaseId,
                sessionId: context.sessionId,
                ttlSeconds: params.ttlSeconds
            )
            return LeaseUpdateResult(
                leaseId: renewed.leaseId,
                lease: renewed,
                streamActive: captureEngine.isStreamActiveForLease(renewed.leaseId),
                streamPaused: captureEngine.isStreamPaused
            )

        case .pauseStream:
            guard captureEngine.isStreamActiveForLease(active.leaseId) else {
                throw ComputerAPIError(
                    httpStatus: 409,
                    code: "stream_not_active",
                    message: "No active capture stream to pause on this lease."
                )
            }
            captureEngine.pauseStream()
            return LeaseUpdateResult(
                leaseId: active.leaseId,
                lease: active,
                streamActive: true,
                streamPaused: true
            )

        case .resumeStream:
            guard captureEngine.isStreamActiveForLease(active.leaseId) else {
                throw ComputerAPIError(
                    httpStatus: 409,
                    code: "stream_not_active",
                    message: "No active capture stream to resume on this lease."
                )
            }
            // Re-verify visual policy (including live window title) before resuming stream frames.
            let liveTitle = axEngine.findWindowMetadata(target: active.target)?.title
            let decision = policyEngine.evaluateVisualObservation(
                bundleId: active.target.appId,
                windowTitle: liveTitle
            )
            if case let .deny(code, message) = decision {
                throw ComputerAPIError(httpStatus: 403, code: code, message: message)
            }
            captureEngine.resumeStream()
            return LeaseUpdateResult(
                leaseId: active.leaseId,
                lease: active,
                streamActive: true,
                streamPaused: false
            )
        }
    }

    public func handlePermissionsGuide(
        context: AuthenticatedRequestContext,
        params: PermissionsGuideParams
    ) async throws -> PermissionsGuideResult {
        let state = PermissionCoordinator.permissionState(for: params.permission)
        updateCachedPermission(kind: params.permission, state: state)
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

        await ensureAppKitBooted()
        let opened = await MainActor.run {
            self.ensurePermissionCoordinator().openOnboarding(for: params.permission)
        }

        return PermissionsGuideResult(
            permission: params.permission,
            state: state,
            opened: opened,
            restartRequired: restartRequired,
            instructions: instructions
        )
    }

    @MainActor
    public func handleHUDShow(context: AuthenticatedRequestContext, params: HUDShowParams) async throws -> HUDVisibilityResult {
        guard context.invocationSource == .directUI, context.hasValidControlKey else {
            throw ComputerAPIError(httpStatus: 403, code: "source_forbidden", message: "HUD requires direct_ui authorization.")
        }
        let generation = stateLock.withLock { hudGeneration }
        await ensureAppKitBooted()
        let current = stateLock.withLock {
            guard generation == hudGeneration else { return false }
            hudVisible = true
            activeDirectBindingId = params.bindingId
            return true
        }
        if current { ensurePillController().show(source: context.invocationSource, focusField: true) }
        return HUDVisibilityResult(visible: stateLock.withLock { hudVisible })
    }

    @MainActor
    public func handleHUDHide(context: AuthenticatedRequestContext, params: HUDHideParams) async throws -> HUDVisibilityResult {
        guard context.invocationSource == .directUI, context.hasValidControlKey else {
            throw ComputerAPIError(httpStatus: 403, code: "source_forbidden", message: "HUD requires direct_ui authorization.")
        }

        if !voiceToggleRouter.permitsHide(params.voiceCapture, bindingId: params.bindingId) {
            return HUDVisibilityResult(visible: stateLock.withLock { hudVisible })
        }
        let currentBinding = stateLock.withLock { activeDirectBindingId }
        if let currentBinding, !currentBinding.isEmpty, currentBinding != params.bindingId {
            throw ComputerAPIError(
                httpStatus: 409,
                code: "stale_binding",
                message: "Refusing /hud/hide for stale binding '\(params.bindingId)'; active binding is '\(currentBinding)'."
            )
        }

        self.stopDirectHUD(userInitiated: false)
        return HUDVisibilityResult(visible: false)
    }

    // A mic re-press does not cancel an admitted turn. Unlike live mic cues, its answer
    // and settlement belong only to the still-visible working request. Caller holds stateLock.
    private func ownsWorkingTurn(bindingId: String, requestId: String?) -> Bool {
        guard case .thinking = directTaskState, let requestId else { return false }
        return hudVisible && activeDirectBindingId == bindingId && pendingSubmitRequestId == nil && activeDirectRequestId == requestId
    }

    @MainActor
    public func handleHUDDisplay(context: AuthenticatedRequestContext, params: HUDDisplayParams) async throws -> HUDDisplayResult {
        guard context.invocationSource == .directUI, context.hasValidControlKey else {
            throw ComputerAPIError(httpStatus: 403, code: "source_forbidden", message: "HUD requires direct_ui authorization.")
        }

        if let id = params.voiceCapture, params.requestId == nil,
           !voiceToggleRouter.owns(id, bindingId: params.bindingId, allowEnded: true) {
            return HUDDisplayResult(displayed: false)
        }
        // U3 strict ownership: reject stale binding_id / mismatched request_id and NEVER reopen a hidden HUD!
        try stateLock.withLock {
            guard hudVisible else {
                throw ComputerAPIError(
                    httpStatus: 409,
                    code: "stale_binding",
                    message: "HUD is hidden; refusing to reopen from stale /hud/display."
                )
            }
            if let activeBinding = activeDirectBindingId, activeBinding != params.bindingId {
                throw ComputerAPIError(
                    httpStatus: 409,
                    code: "stale_binding",
                    message: "Stale binding_id '\(params.bindingId)' does not match active binding '\(activeBinding)'."
                )
            }
            if let reqId = params.requestId,
               let activeReq = activeDirectRequestId,
               reqId != activeReq,
               reqId != pendingSubmitRequestId
            {
                throw ComputerAPIError(
                    httpStatus: 409,
                    code: "stale_request",
                    message: "Stale request_id '\(reqId)' does not match active request '\(activeReq)'."
                )
            }
        }

        // Drop late deltas from a turn superseded by user speech barge-in.
        let droppedForBargeIn = stateLock.withLock { () -> Bool in
            if let blocked = bargeInBlockedRequestId, let reqId = params.requestId, blocked == reqId {
                return true
            }
            return false
        }
        if droppedForBargeIn {
            return HUDDisplayResult(displayed: false)
        }

        let taskState: PillTaskState
        let defaultPersist: Bool
        let isStreamingState = (params.state == "streaming")
        if params.speaking == true {
            taskState = .speaking
            defaultPersist = true
        } else if isStreamingState {
            taskState = .thinking(step: params.step)
            defaultPersist = true
        } else if let step = params.step, !step.isEmpty {
            taskState = .thinking(step: step)
            defaultPersist = true
        } else if params.state == "paused" {
            taskState = .paused
            defaultPersist = true
        } else if params.state == "error" {
            taskState = .idle
            defaultPersist = true
        } else {
            taskState = .idle
            defaultPersist = false
        }
        let persist = params.persist ?? defaultPersist
        let announce = params.announce ?? (!isStreamingState)

        let (update, effectiveCue) = stateLock.withLock { () -> (MicCaptureState?, PillLiveCue?) in
            if let id = params.voiceCapture, let requestId = params.requestId {
                guard id.bindingId == params.bindingId, ownsWorkingTurn(bindingId: params.bindingId, requestId: requestId) else { return (nil, nil) }
            }
            directTaskState = taskState
            if taskState == .idle {
                activeDirectRequestId = nil
                bargeInPending = false
                bargeInBlockedRequestId = nil
                currentLiveCue = nil
            }
            let mic: MicCaptureState = (currentMicState == .starting || voiceManager.isListening)
                ? currentMicState
                : (voiceMuted ? .muted : .off)
            return (mic, effectiveLiveCueLocked())
        }

        guard let mic = update else { return HUDDisplayResult(displayed: false) }
        cancelThinkingFallbackTimer()
        syncVerifyingWatchdog(for: effectiveCue)
        let isBusy: Bool
        switch taskState {
        case .thinking, .speaking: isBusy = true
        case .idle, .paused: isBusy = false
        }
        voiceManager.setPlaybackSpeaking(params.speaking == true)
        voiceManager.setAgentBusy(isBusy)
        guard let pill = self.pillController, pill.isVisible else { return HUDDisplayResult(displayed: false) }
        if taskState == .idle {
            pill.setFinalizedUserLine(source: context.invocationSource, nil)
        }
        pill.updateState(source: context.invocationSource, micState: mic, taskState: taskState)
        if taskState == .idle {
            // Apply liveCue AFTER leaving working taskState so PillWindow preserves `.verifying`
            // for any queued Stage A utterance still awaiting admission.
            pill.setLiveCue(source: context.invocationSource, effectiveCue)
        }

        // D5: Hide the card cleanly when both trimmed text and step are empty (e.g. `mode: "clear"`),
        // never presenting a blank 352×44 pt rectangle for 8 seconds!
        let trimmedText = params.text.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedStep = params.step?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if trimmedText.isEmpty && trimmedStep.isEmpty {
            self.cardController?.hide(source: context.invocationSource)
            return HUDDisplayResult(displayed: true)
        }

        // Suppress duplicate step-only card when AgentCursorOverlay already displays a public intent.
        if trimmedText.isEmpty, !trimmedStep.isEmpty {
            if leaseClients.directIntentVisible {
                return HUDDisplayResult(displayed: true)
            }
        }

        if let pillFrame = pill.currentFrame {
            self.ensureCardController().display(
                source: context.invocationSource,
                pillFrame: pillFrame,
                text: params.text,
                step: params.step,
                speaking: params.speaking ?? false,
                persist: persist,
                announce: announce
            )
        }
        return HUDDisplayResult(displayed: true)
    }

    /// A failed adoption (e.g. permission revoked after preparation) can have
    /// discarded the prefix. Never let the same claim start a fresh engine.
    @MainActor
    func startHostVoice<T>(bindingId: String, capture: VoiceCaptureID?, _ enable: () throws -> T) throws -> T {
        do {
            return try voiceToggleRouter.start(bindingId: bindingId, capture: capture, enable)
        } catch {
            if let capture, capture.bindingId == bindingId { failPendingClaim(capture) }
            throw error
        }
    }

    @MainActor
    func enableHostVoice(params: VoiceToggleParams) throws {
        let streamMode = params.streamMode ?? false
        let discardPrefix = (params.discardLivePrefix ?? false)
            || (!streamMode && voiceToggleRouter.isLiveCapture(params.voiceCapture))
        try startHostVoice(bindingId: params.bindingId, capture: params.voiceCapture) {
            try voiceManager.enable(
                bindingId: params.bindingId,
                streamMode: streamMode,
                capture: params.voiceCapture,
                discardLivePrefix: discardPrefix
            )
        }
    }

    /// Both transport paths can finish adoption while CoreAudio is still
    /// producing startup zeros. Never wait for samples to open the stream.
    @MainActor
    private func showVoiceInput(binding: String) {
        let (mic, task) = stateLock.withLock { () -> (MicCaptureState, PillTaskState) in
            hudVisible = true
            activeDirectBindingId = binding
            voiceMuted = false
            hasWarmVoiceSession = true
            currentMicState = voiceManager.inputReady ? .listening : .starting
            currentLiveCue = nil
            pendingStageARequestIds.removeAll()
            return (currentMicState, directTaskState)
        }
        cancelVerifyingWatchdog()
        let pill = self.ensurePillController()
        if !options.isHeadless && pill.presentationMode == .hidden {
            pill.show(source: .directUI, focusField: false)
        }
        pill.resignEmptyInputFocusForVoice()
        cardController?.clearVoiceNotice()
        pill.setLiveCue(source: .directUI, nil)
        pill.updateState(source: .directUI, micState: mic, taskState: task)
    }

    @MainActor
    public func handleVoiceToggle(context: AuthenticatedRequestContext, params: VoiceToggleParams) async throws -> VoiceToggleResult {
        guard context.invocationSource == .directUI, context.hasValidControlKey else {
            throw ComputerAPIError(httpStatus: 403, code: "source_forbidden", message: "Voice requires direct_ui authorization.")
        }

        if params.enabled {
            await ensureAppKitBooted()
            if let id = params.voiceCapture, voiceToggleRouter.isPending(id) { await waitForVoiceStartup() }
            try enableHostVoice(params: params)
            showVoiceInput(binding: params.bindingId)
            return VoiceToggleResult(enabled: true, sessionId: context.sessionId)
        } else {
            guard voiceToggleRouter.finish(bindingId: params.bindingId, capture: params.voiceCapture, {
                if voiceManager.listeningRequested { voiceManager.disable() }
            }) else { return VoiceToggleResult(enabled: voiceManager.isListening, sessionId: context.sessionId) }
            let (task, visible, nextMic) = stateLock.withLock { () -> (PillTaskState, Bool, MicCaptureState) in
                let next: MicCaptureState = voiceMuted ? .muted : .off
                currentMicState = next
                currentLiveCue = nil
                pendingStageARequestIds.removeAll()
                return (directTaskState, hudVisible, next)
            }

            cancelVerifyingWatchdog()
            if visible {
                self.pillController?.setLiveCue(source: context.invocationSource, nil)
                self.pillController?.updateState(source: context.invocationSource, micState: nextMic, taskState: task)
            }
            return VoiceToggleResult(enabled: false, sessionId: context.sessionId)
        }
    }

    @MainActor
    public func handleVoiceStream(context: AuthenticatedRequestContext, params: VoiceStreamParams) async throws -> AsyncStream<Data> {
        guard context.invocationSource == .directUI, context.hasValidControlKey else {
            throw ComputerAPIError(
                httpStatus: 403,
                code: "source_forbidden",
                message: "/voice/stream requires direct_ui authorization."
            )
        }
        await ensureAppKitBooted()
        if let id = params.voiceCapture, voiceToggleRouter.isPending(id) { await waitForVoiceStartup() }
        let stream = try startHostVoice(bindingId: params.bindingId, capture: params.voiceCapture) {
            try voiceManager.openVoiceStream(bindingId: params.bindingId, streamMode: params.streamMode ?? true, capture: params.voiceCapture)
        }
        showVoiceInput(binding: params.bindingId)
        return stream
    }

    /// Applies one server-verified Voice Lock live state relayed by Electron main.
    ///
    /// Everything the Pill shows about live listening beyond "mic on / mic off" arrives here,
    /// because the local squelch cannot tell the user from the room (see
    /// `VoiceCaptureCoordinator.applyVerifiedSpeech`).
    @MainActor
    public func handleVoiceCue(context: AuthenticatedRequestContext, params: VoiceCueParams) async throws -> VoiceCueResult {
        guard context.invocationSource == .directUI, context.hasValidControlKey else {
            throw ComputerAPIError(httpStatus: 403, code: "source_forbidden", message: "/voice/cue requires direct_ui authorization.")
        }
        // A cue describes a session the user is looking at: it never reopens a hidden HUD and
        // never speaks for a binding the user has already left. Allow `.ended` cues for a still-
        // pending routed press too (`allowPending: true`) so startup / voice-slot failures
        // (before `/voice/stream` opens) surface cleanly instead of hanging the mic button.
        let isCurrent = stateLock.withLock { hudVisible && activeDirectBindingId == params.bindingId }
        let terminal = params.cue == .ended || params.cue == .working
        let allowPending = params.cue == .ended
        guard isCurrent,
              params.cue == .settled
                  || voiceToggleRouter.owns(
                      params.voiceCapture,
                      bindingId: params.bindingId,
                      allowEnded: terminal,
                      allowPending: allowPending
                  )
        else {
            return VoiceCueResult(applied: false)
        }

        switch params.cue {
        case .speechDetected:
            // Runs the Stage A onset callbacks from a verified signal: Pill speech state, and
            // `onBargeIn` (-> non-destructive `direct_cancel(reason: "barge_in")`) during thinking/speaking.
            let effectiveCue = stateLock.withLock { () -> PillLiveCue? in
                currentLiveCue = nil
                return effectiveLiveCueLocked()
            }
            syncVerifyingWatchdog(for: effectiveCue)
            pillController?.setLiveCue(source: .directUI, effectiveCue)
            let applied = voiceManager.applyVerifiedSpeech(bindingId: params.bindingId, speaking: true)
            return VoiceCueResult(applied: applied)

        case .listening:
            let applied = voiceManager.applyVerifiedSpeech(bindingId: params.bindingId, speaking: false)
            // Always clear stale Stage B verifying/reconnecting cues and barge-in holds even when
            // `applyVerifiedSpeech` returns false (e.g. capture raced during fallback/reconnect),
            // preventing Swift from ever stranding in `.verifying`.
            let effectiveCue = stateLock.withLock { () -> PillLiveCue? in
                bargeInPending = false
                bargeInBlockedRequestId = nil
                currentLiveCue = nil
                return effectiveLiveCueLocked()
            }
            syncVerifyingWatchdog(for: effectiveCue)
            self.pillController?.setLiveCue(source: .directUI, effectiveCue)
            return VoiceCueResult(applied: applied)

        case .verifying, .reconnecting:
            guard voiceManager.applyVerifiedSpeech(bindingId: params.bindingId, speaking: false) else {
                return VoiceCueResult(applied: false)
            }
            let liveCue = stateLock.withLock { () -> PillLiveCue? in
                // A second check must not obscure work in progress or survive its answer.
                // Neither a passive filter nor a match is display text.
                switch directTaskState {
                case .thinking, .speaking: currentLiveCue = nil
                case .idle, .paused:
                    currentLiveCue = (params.cue == .verifying) ? .verifying : .reconnecting
                }
                return effectiveLiveCueLocked()
            }
            if liveCue == .verifying {
                armVerifyingWatchdog()
            } else {
                cancelVerifyingWatchdog()
            }
            self.pillController?.setLiveCue(source: .directUI, liveCue)
            return VoiceCueResult(applied: true)

        case .working:
            cancelVerifyingWatchdog()
            pillController?.setLiveCue(source: .directUI, nil)
            _ = voiceManager.applyVerifiedSpeech(bindingId: params.bindingId, speaking: false)
            // Same working state a typed submit gets, so an admitted request is visibly different
            // from one that was ignored, and Stop is there for the whole turn.
            let (mic, task, gen, isSteer) = stateLock.withLock { () -> (MicCaptureState, PillTaskState, UInt64, Bool) in
                let steer = (directTaskState != .idle) || bargeInPending
                bargeInBlockedRequestId = nil
                bargeInPending = false
                hudGeneration &+= 1
                currentLiveCue = nil
                directTaskState = .thinking(step: L10n.t(steer ? "card.status.steering" : "card.status.thinking"))
                bindingSubmittedWork = true
                if let requestId = params.requestId {
                    activeDirectRequestId = requestId
                }
                let m: MicCaptureState = voiceManager.isListening ? currentMicState : (voiceMuted ? .muted : .off)
                return (m, directTaskState, hudGeneration, steer)
            }
            voiceManager.setAgentBusy(true)
            if let userText = params.userText {
                self.pillController?.setFinalizedUserLine(source: .directUI, userText)
            }
            self.pillController?.updateState(source: .directUI, micState: mic, taskState: task)
            self.scheduleThinkingCardFallback(generation: gen, isSteer: isSteer)
            return VoiceCueResult(applied: true)

        case .settled:
            // The turn ended with nothing to show (cancelled, timed out). An answer card clears
            // the working state by itself through `/hud/display`; this covers the other endings.
            // Explicitly clear `currentLiveCue` so returning `directTaskState` to `.idle` can never
            // re-expose a stale `.verifying` cue.
            let (update, effectiveCue) = stateLock.withLock { () -> (MicCaptureState?, PillLiveCue?) in
                guard ownsWorkingTurn(bindingId: params.bindingId, requestId: params.requestId),
                      params.voiceCapture == nil || params.voiceCapture?.bindingId == params.bindingId else { return (nil, nil) }
                directTaskState = .idle
                activeDirectRequestId = nil
                bargeInPending = false
                bargeInBlockedRequestId = nil
                currentLiveCue = nil
                return (currentMicState, effectiveLiveCueLocked())
            }
            guard let mic = update else { return VoiceCueResult(applied: false) }
            cancelThinkingFallbackTimer()
            syncVerifyingWatchdog(for: effectiveCue)
            cardController?.hide(source: .directUI)
            voiceManager.setAgentBusy(false)
            self.pillController?.setFinalizedUserLine(source: .directUI, nil)
            self.pillController?.updateState(source: .directUI, micState: mic, taskState: .idle)
            self.pillController?.setLiveCue(source: .directUI, effectiveCue)
            return VoiceCueResult(applied: true)

        case .refused:
            // One request was not accepted but listening continues, so this is a note, not an
            // error: it dismisses itself. `approval_pending` is the exception and keeps its
            // existing behaviour (paused Pill, card stays) because the user has to act first.
            _ = voiceManager.applyVerifiedSpeech(bindingId: params.bindingId, speaking: false)
            let waitsOnUser = params.code == "approval_pending"
            let text = params.text ?? L10n.t(VoiceLockHUDCopy.refusedKey(forCode: params.code))
            let (mic, task, effectiveCue) = stateLock.withLock { () -> (MicCaptureState, PillTaskState, PillLiveCue?) in
                currentLiveCue = nil
                if waitsOnUser {
                    directTaskState = .paused
                } else {
                    // D7: Refused non-blocking utterance releases temporary barge-in hold.
                    bargeInPending = false
                    bargeInBlockedRequestId = nil
                }
                return (
                    voiceManager.isListening ? currentMicState : (voiceMuted ? .muted : .off),
                    directTaskState,
                    effectiveLiveCueLocked()
                )
            }
            syncVerifyingWatchdog(for: effectiveCue)
            guard let pill = self.pillController, pill.isVisible else {
                self.pillController?.setLiveCue(source: .directUI, effectiveCue)
                return VoiceCueResult(applied: false)
            }
            pill.updateState(source: .directUI, micState: mic, taskState: task)
            pill.setLiveCue(source: .directUI, effectiveCue)
            if let frame = pill.currentFrame {
                self.ensureCardController().display(
                    source: .directUI,
                    pillFrame: frame,
                    text: text,
                    step: nil,
                    speaking: false,
                    persist: waitsOnUser
                )
            }
            return VoiceCueResult(applied: true)

        case .ended:
            // Older hosts collapse setup failures into live_unavailable. Before
            // adoption there has been no voice verification to blame.
            let pending = params.voiceCapture.map { voiceToggleRouter.isPending($0) } ?? false
            let startup = pending && (params.code == nil || params.code == "live_unavailable")
            // Main posts `/voice/toggle false` as well. Closing capture AND clearing any pending
            // voice claim here means the mic can never outlive the session and a failed/refused
            // voice-slot enable never hangs the mic button in pending.
            if voiceManager.listeningRequested {
                guard voiceToggleRouter.finish(bindingId: params.bindingId, capture: params.voiceCapture, {
                    self.voiceManager.disable(discardStream: true)
                }) else { return VoiceCueResult(applied: false) }
            } else {
                _ = voiceToggleRouter.finish(bindingId: params.bindingId, capture: params.voiceCapture) {}
            }
            let task = stateLock.withLock { () -> PillTaskState in
                voiceMuted = false
                hasWarmVoiceSession = false
                currentMicState = .off
                currentLiveCue = nil
                pendingStageARequestIds.removeAll()
                return directTaskState
            }
            cancelVerifyingWatchdog()
            pillController?.setLiveCue(source: .directUI, nil)
            let effectiveCode = startup ? "startup_failed" : params.code
            let suppressNotice = VoiceLockHUDCopy.shouldSuppressEndedNotice(forCode: effectiveCode)
            guard let pill = self.pillController, pill.isVisible else { return VoiceCueResult(applied: false) }
            pill.updateState(source: .directUI, micState: .off, taskState: task)
            if !suppressNotice, let frame = pill.currentFrame, !task.isWorking {
                let text = L10n.t(VoiceLockHUDCopy.endedKey(forCode: effectiveCode))
                let persist = VoiceLockHUDCopy.endedCardPersists(forCode: effectiveCode)
                self.ensureCardController().display(
                    source: .directUI,
                    pillFrame: frame,
                    text: text,
                    step: nil,
                    speaking: false,
                    persist: persist,
                    voiceNotice: true
                )
            }
            return VoiceCueResult(applied: true)
        }
    }

    public func handleVoiceSample(context: AuthenticatedRequestContext, params: VoiceSampleParams) async throws -> VoiceSampleResult {
        guard context.invocationSource == .directUI, context.hasValidControlKey else {
            throw ComputerAPIError(
                httpStatus: 403,
                code: "source_forbidden",
                message: "/voice/sample requires direct_ui authorization."
            )
        }
        switch params.action {
        case .start:
            return try voiceManager.startSampleCapture(maxDurationMs: params.clampedMaxDurationMs)
        case .stop:
            return try voiceManager.stopSampleCapture(sampleId: params.sampleId)
        case .cancel:
            return voiceManager.cancelSampleCapture(sampleId: params.sampleId)
        }
    }

    // MARK: - Locked New direct_ui Endpoints (/shortcut/*, /direct/*, /restart)

    public func handleShortcutConfigure(
        context: AuthenticatedRequestContext,
        params: ShortcutConfigureParams
    ) async throws -> ShortcutConfigureResult {
        guard context.invocationSource == .directUI, context.hasValidControlKey else {
            throw ComputerAPIError(httpStatus: 403, code: "source_forbidden", message: "/shortcut/configure requires direct_ui authorization.")
        }

        if !params.enabled || params.shortcut.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            _ = hotkeyManager.registerSummonChord(nil)
            try? discoveryStore.saveShortcutConfig(.init(shortcut: params.shortcut, enabled: false))
            return ShortcutConfigureResult(
                ok: true,
                registered: false,
                shortcut: params.shortcut,
                enabled: false,
                error: nil
            )
        }

        switch HotkeyChord.parse(params.shortcut) {
        case let .failure(validationErr):
            return ShortcutConfigureResult(
                ok: true,
                registered: false,
                shortcut: params.shortcut,
                enabled: params.enabled,
                error: validationErr.message
            )
        case let .success(chord):
            if !options.disableHotkey {
                await ensureAppKitBooted()
                // U2 fail-closed: verify emergency-stop (⌘.) can be registered without leaving it
                // intercepted at rest; refuse summon registration if ⌘. cannot be registered.
                let emergencyProbe = hotkeyManager.probeEmergencyStopAvailability()
                if emergencyProbe.status != .registered {
                    return ShortcutConfigureResult(
                        ok: false,
                        registered: false,
                        shortcut: chord.canonicalString,
                        enabled: false,
                        error: emergencyProbe.message
                    )
                }
            }
            let outcome = hotkeyManager.registerSummonChord(chord)
            let registered = (outcome.status == .registered)
            if registered {
                try? discoveryStore.saveShortcutConfig(.init(shortcut: chord.canonicalString, enabled: true))
                if !options.isHeadless {
                    Task { @MainActor in
                        self.prewarmHUDIfAppropriate()
                    }
                }
            }
            return ShortcutConfigureResult(
                ok: registered || outcome.status == .taken,
                registered: registered,
                shortcut: chord.canonicalString,
                enabled: registered ? params.enabled : false,
                error: registered ? nil : outcome.message
            )
        }
    }

    public func handleShortcutTest(
        context: AuthenticatedRequestContext,
        params: ShortcutTestParams
    ) async throws -> ShortcutTestResult {
        guard context.invocationSource == .directUI, context.hasValidControlKey else {
            throw ComputerAPIError(httpStatus: 403, code: "source_forbidden", message: "/shortcut/test requires direct_ui authorization.")
        }

        let snap: HotkeyTestSnapshot
        switch params.mode {
        case .arm:
            snap = hotkeyManager.beginLiveTest(onConfirmed: nil)
        case .status:
            snap = hotkeyManager.testSnapshot()
        case .cancel:
            snap = hotkeyManager.cancelLiveTest()
        }

        return ShortcutTestResult(
            ok: true,
            armed: snap.armed,
            registered: snap.registered,
            shortcut: snap.shortcut,
            deliveryCount: snap.deliveryCount,
            lastDeliveredAt: snap.lastDeliveredAt
        )
    }

    public func handleDirectEvents(
        context: AuthenticatedRequestContext,
        params: DirectEventsParams
    ) async throws -> DirectEventsResult {
        guard context.invocationSource == .directUI, context.hasValidControlKey else {
            throw ComputerAPIError(httpStatus: 403, code: "source_forbidden", message: "/direct/events requires direct_ui authorization.")
        }
        // Main restates on every poll whether it routes Pill mic presses (Voice Lock live available).
        voiceToggleRouter.setHostRouting(params.hostVoiceRouting)
        let waitMs = params.clampedWaitMs
        if waitMs == 0 {
            let snapshot = directEventQueue.poll(afterSeq: params.afterSeq, ackSeq: params.ackSeq)
            return DirectEventsResult(events: snapshot.events, latestSeq: snapshot.latestSeq, localVoiceCapture: voiceToggleRouter.localCapture)
        }
        // Run blocking NSCondition wait on a dedicated GCD worker thread so Swift's cooperative pool never starves.
        let queue = directEventQueue
        return await withCheckedContinuation { continuation in
            directEventsWaitQueue.async {
                let result = queue.waitForEvents(afterSeq: params.afterSeq, ackSeq: params.ackSeq, waitMs: waitMs)
                continuation.resume(returning: result)
            }
        }
    }

    @MainActor
    public func handleDirectAck(
        context: AuthenticatedRequestContext,
        params: DirectAckParams
    ) async throws -> DirectAckResult {
        guard context.invocationSource == .directUI, context.hasValidControlKey else {
            throw ComputerAPIError(httpStatus: 403, code: "source_forbidden", message: "/direct/ack requires direct_ui authorization.")
        }

        // A review is never a claim, typed receipt or partial transcript. Reject
        // mixed direct calls too, before they can change the input's placeholder.
        if let draft = params.reviewDraft {
            guard params.accepted, params.voiceCapture == nil, params.error == nil, params.partialTranscript == nil,
                  !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  draft.count <= ComputerProtocol.maxTextLength else {
                return DirectAckResult(ok: false, requestId: params.requestId)
            }
        }
        if let capture = params.voiceCapture {
            let matched = voiceToggleRouter.isPending(capture)
            let result = voiceToggleRouter.acknowledge(params)
            if matched, result.voiceClaim == nil, !voiceToggleRouter.isPending(capture),
               stateLock.withLock({ hudVisible && activeDirectBindingId == capture.bindingId }) {
                voiceManager.discardPreparedInput(for: capture)
                finishFailedVoicePress()
            }
            return result
        }

        // A cancel ack and even a late rejection/partial for a dismissed request are
        // transport receipts, not permission to repaint the next summon.
        let receipt = DirectAckResult(ok: true, requestId: params.requestId)
        guard stateLock.withLock({
            hudVisible && (pendingSubmitRequestId == params.requestId
                || pendingVoice?.requestId == params.requestId
                || pendingStageARequestIds.contains(params.requestId)
                || activeDirectRequestId == params.requestId)
        }) else { return receipt }
        if let partial = params.partialTranscript, !partial.isEmpty {
            let (mic, task) = stateLock.withLock { (currentMicState, directTaskState) }
            pillController?.updateState(source: .directUI, micState: mic, taskState: task, partialSpeech: partial)
        }

        enum AckOutcome {
            case acceptedPending
            case acceptedVoiceUtterance(userText: String, isSteer: Bool, generation: UInt64)
            case filteredVoiceUtterance
            case queuedStageADrained
            case rejectedPending(draft: String, errorMsg: String)
            case rejectedOther(errorMsg: String)
            case noPendingMatch
        }

        let emptyField = pillController?.inputField?.stringValue.isEmpty == true
        let outcome: AckOutcome = stateLock.withLock {
            if params.reviewDraft != nil {
                guard let owner = pendingVoice, owner.canReview, owner.requestId == params.requestId,
                      owner.binding == activeDirectBindingId, activeDirectRequestId == owner.requestId,
                      hudVisible, pendingSubmitRequestId == nil, !voiceMuted, emptyField,
                      voiceManager.isCurrentCapture(owner.capture), !voiceManager.isStreamMode else {
                    pendingStageARequestIds.remove(params.requestId)
                    return .noPendingMatch
                }
                // Close the tap callback's publish gate before releasing the lock.
                // Actual teardown below must run outside it (disable can call back).
                voiceMuted = true
            }
            if pendingSubmitRequestId == params.requestId {
                let draft = pendingSubmitDraft ?? ""
                pendingSubmitRequestId = nil
                pendingSubmitDraft = nil
                if params.accepted {
                    activeDirectRequestId = params.requestId
                    return .acceptedPending
                } else {
                    directTaskState = .idle
                    let msg = params.error ?? L10n.t("card.error.send_failed")
                    return .rejectedPending(draft: draft, errorMsg: msg)
                }
            }
            let wasQueuedStageA = pendingStageARequestIds.remove(params.requestId) != nil
            let isLatestVoice = pendingVoice?.requestId == params.requestId
            if isLatestVoice || wasQueuedStageA {
                if isLatestVoice {
                    pendingVoice = nil
                }
                let transcript = params.partialTranscript?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                if params.accepted && !transcript.isEmpty && pendingSubmitRequestId == nil {
                    let busy = (previousDirectRequestIdBeforeVoiceUtterance != nil) || directTaskState.isWorking
                    if isLatestVoice {
                        previousDirectRequestIdBeforeVoiceUtterance = nil
                        previousDirectTaskStateBeforeVoiceUtterance = nil
                    }
                    activeDirectRequestId = params.requestId
                    bindingSubmittedWork = true
                    directTaskState = .thinking(step: L10n.t(busy ? "card.status.steering" : "card.status.thinking"))
                    return .acceptedVoiceUtterance(userText: transcript, isSteer: busy, generation: hudGeneration)
                }
                if isLatestVoice {
                    defer {
                        previousDirectRequestIdBeforeVoiceUtterance = nil
                        previousDirectTaskStateBeforeVoiceUtterance = nil
                    }
                    guard activeDirectRequestId == params.requestId, pendingSubmitRequestId == nil else {
                        // If an earlier parallel phrase already settled to idle (`activeDirectRequestId == nil`),
                        // surface a rejection for this queued phrase rather than silently swallowing it.
                        if !params.accepted && pendingSubmitRequestId == nil
                            && (activeDirectRequestId == nil || activeDirectRequestId == params.requestId)
                        {
                            directTaskState = .idle
                            bargeInPending = false
                            bargeInBlockedRequestId = nil
                            return .rejectedOther(errorMsg: params.error ?? L10n.t("card.error.send_failed"))
                        }
                        return .queuedStageADrained
                    }
                    activeDirectRequestId = previousDirectRequestIdBeforeVoiceUtterance
                    directTaskState = previousDirectTaskStateBeforeVoiceUtterance ?? .idle
                    bargeInPending = false
                    bargeInBlockedRequestId = nil
                    if params.accepted { return .filteredVoiceUtterance }
                    return .rejectedOther(errorMsg: params.error ?? L10n.t("card.error.send_failed"))
                }
                // An earlier parallel Stage A utterance settled while another turn may still be active:
                // preserve any active request, but surface a rejection if the HUD is idle.
                if !params.accepted && pendingSubmitRequestId == nil
                    && (activeDirectRequestId == nil || activeDirectRequestId == params.requestId)
                {
                    directTaskState = .idle
                    bargeInPending = false
                    bargeInBlockedRequestId = nil
                    return .rejectedOther(errorMsg: params.error ?? L10n.t("card.error.send_failed"))
                }
                return .queuedStageADrained
            }
            if !params.accepted {
                if activeDirectRequestId == params.requestId {
                    activeDirectRequestId = nil
                    directTaskState = .idle
                }
                let msg = params.error ?? L10n.t("card.error.send_failed")
                return .rejectedOther(errorMsg: msg)
            }
            return .noPendingMatch
        }

        let (mic, task, effectiveCue) = stateLock.withLock {
            (currentMicState, directTaskState, effectiveLiveCueLocked())
        }
        syncVerifyingWatchdog(for: effectiveCue)
        let pill = pillController
        switch outcome {
        case .acceptedPending:
            pill?.setSendingDraft(false)
            pill?.clearDraft()
            pill?.updateState(source: .directUI, micState: mic, taskState: task)
            pill?.setLiveCue(source: .directUI, effectiveCue)
        case let .acceptedVoiceUtterance(userText, isSteer, generation):
            voiceManager.setAgentBusy(true)
            scheduleThinkingCardFallback(generation: generation, isSteer: isSteer)
            pill?.setFinalizedUserLine(source: .directUI, userText)
            pill?.updateState(source: .directUI, micState: mic, taskState: task)
            pill?.setLiveCue(source: .directUI, effectiveCue)
        case .filteredVoiceUtterance:
            let busy = task != .idle && task != .paused
            voiceManager.setAgentBusy(busy)
            cancelThinkingFallbackTimer()
            if !busy {
                cardController?.hide(source: .directUI)
                pill?.setFinalizedUserLine(source: .directUI, nil)
            }
            if let draft = params.reviewDraft {
                selectTypingMode(recordPreference: false)
                pill?.restoreDraft(draft, focusField: false)
            } else {
                pill?.updateState(source: .directUI, micState: mic, taskState: task)
                if !busy {
                    pill?.setLiveCue(source: .directUI, effectiveCue)
                }
            }
        case .queuedStageADrained:
            pill?.updateState(source: .directUI, micState: mic, taskState: task)
            pill?.setLiveCue(source: .directUI, effectiveCue)
        case let .rejectedPending(_, message), let .rejectedOther(message):
            lastDirectAckRejectionForTesting = message
            voiceManager.setAgentBusy(task != .idle && task != .paused)
            cancelThinkingFallbackTimer()
            if case let .rejectedPending(draft, _) = outcome {
                pill?.setSendingDraft(false)
                pill?.restoreDraft(draft, focusField: true)
            } else {
                pill?.setFinalizedUserLine(source: .directUI, nil)
            }
            pill?.updateState(source: .directUI, micState: mic, taskState: task)
            pill?.setLiveCue(source: .directUI, effectiveCue)
            guard let pill, pill.isVisible else { return receipt }
            if let frame = pill.currentFrame {
                ensureCardController().display(
                    source: .directUI, pillFrame: frame, text: message, step: nil, speaking: false, persist: true
                )
            }
        case .noPendingMatch:
            pill?.setLiveCue(source: .directUI, effectiveCue)
        }
        return receipt
    }

    public func handleRestart(context: AuthenticatedRequestContext, params: RestartParams) async throws -> RestartResult {
        guard context.invocationSource == .directUI, context.hasValidControlKey else {
            throw ComputerAPIError(httpStatus: 403, code: "source_forbidden", message: "Restart requires direct_ui authorization.")
        }

        // Checkpoint onboarding state atomically to `<config_dir>/run/computer-use/restart-checkpoint.json` (0600).
        let stepName = await MainActor.run {
            self.permissionCoordinator?.activeOnboardingStep.rawValue ?? OnboardingStep.screenRecording.rawValue
        }
        try? discoveryStore.saveRestartCheckpoint(step: stepName, reason: params.reason)
        return RestartResult(accepted: true, oldInstanceId: instanceId)
    }

    /// Invoked by `ComputerHTTPServer` strictly AFTER the `/restart` JSON response is flushed to the socket.
    public func didFlushRestartResponse(params: RestartParams) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            let hasAppKit = self.stateLock.withLock { self.appKitStarted }
            self.shutdownCleanly()

            // Single restart owner (U4/M6): ONLY self-respawn when explicitly requested
            // (`respawn_self == true`, standalone non-Electron mode). When `respawn_self == false`
            // (default), Electron `ComputerHostManager` respawns us with its preserved `controlKey`.
            if params.respawnSelf {
                self.spawnStandaloneSelfRespawn()
            }

            if hasAppKit {
                NSApplication.shared.terminate(nil)
            } else {
                CFRunLoopStop(CFRunLoopGetMain())
            }
            exit(0)
        }
    }

    private func spawnStandaloneSelfRespawn() {
        guard let execURL = Bundle.main.executableURL else { return }
        let proc = Process()
        proc.executableURL = execURL
        var args = ["--after-tcc-restart"]
        if let cfg = options.configDirOverride, !cfg.isEmpty {
            args.append(contentsOf: ["--config-dir", cfg])
        }
        if let tokenURL = try? discoveryStore.writeOneShotControlToken(controlKey) {
            args.append(contentsOf: ["--control-key-file", tokenURL.path])
        }
        proc.arguments = args
        try? proc.run()
    }
}
