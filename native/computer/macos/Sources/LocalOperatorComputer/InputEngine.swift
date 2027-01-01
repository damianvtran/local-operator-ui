import AppKit
import Carbon
import CoreGraphics
import Foundation
import ComputerCore

/// Lock-protected PID box for the active Secure Input keyboard destination.
final class LockedPID: @unchecked Sendable {
    private let lock = NSLock()
    private var value: pid_t?

    init(_ value: pid_t? = nil) { self.value = value }

    var current: pid_t? {
        get { lock.withLock { value } }
        set { lock.withLock { value = newValue } }
    }
}

/// Synthesizes low-level desktop mouse and keyboard input via CoreGraphics (`CGEventPost`,
/// `CGEventPostToPid`, `CGEventKeyboardSetUnicodeString`) while enforcing:
/// - Active `input` or semantic-only `background` lease (verified before EVERY action)
/// - Fail-closed `PolicyEngine` target & frontmost-app check
/// - Secure Event Input: typing/key/paste borrow keyboard focus through `SecureInputFocus`
///   (held key → payload → release) instead of refusing; failure is an immediate structured
///   `secure_input_active` error. Read-only observation and capture are never SEI-gated.
/// - Cooperative shared control via `PhysicalInputMonitor` + `SharedPointerCoordinator`
///   (all synthetic events carry `PhysicalInputMonitor.syntheticEventTag`; explicit `⌘.`,
///   HUD Stop/Esc, or `/interrupt` revokes leases immediately)
/// - Clean release of any held modifiers/buttons on error or cancellation
///
/// Event synthesis intentionally stays on CoreGraphics (`CGEventPost` / `CGEventPostToPid`):
/// the reference desktop app only reaches for IOHIDSystem (`IOHIDPostEvent`) when granted,
/// and falls back to exactly this CGEvent path otherwise, so no HID-level path is required here.
public final class InputEngine: @unchecked Sendable {
    private let policy: PolicyEngine
    private let leaseManager: LeaseManager
    private let axEngine: AccessibilityEngine
    private let observations: AXDiffEngine?
    private let captureEngine: ScreenCaptureEngine
    private let physicalMonitor: PhysicalInputMonitor
    private let sharedPointer: SharedPointerCoordinator
    private let cursorOverlay: AgentCursorOverlay?
    private let cursorForLease: @Sendable (LeaseInfo) -> AgentCursorOverlay?
    private let focusEpoch: FocusEpochTracker
    private let destinationDiagnoser: (@Sendable (InputDestination, CGPoint?) -> AccessibilityEngine.InputDestinationResolution)?
    private let eventPoster: @Sendable (CGEvent) -> Void
    /// Secure input focus borrow used for keyboard-class actions while SEI is active.
    private let secureInputFocus: SecureInputFocus
    /// Destination PID of the active Secure Input borrow: keyboard payload events go straight
    /// to that process (`CGEventPostToPid`) while the held key keeps it in the secure context.
    private let borrowedKeyboardDestination: LockedPID
    /// Token-optimal inline post-action screenshot encoding defaults (`1024` px longest edge,
    /// aligned 1:1 with Core's `IMAGE_INGEST_MAX_EDGE = 1024`, JPEG quality `0.78`), keeping
    /// model-visible pixel coordinates exact across inline shots without Core PIL downscaling
    /// or JPEG->PNG bloat while `FrameGeometry` maps coordinates back to full Retina scale.
    public static let inlineScreenshotMaxEdge: Int = 1_024
    public static let inlineScreenshotJpegQuality: Double = 0.78

    /// Protect the Quartz targets before hit-testing and until the synthetic
    /// burst has been posted. The owner handles asynchronous event delivery;
    /// each cleanup is balanced even on stale destinations and cancellation.
    public typealias HUDPassThroughHook = @Sendable ([CGPoint]) throws -> (@Sendable () -> Void)?

    let hudClearance = HUDPointerClearance()
    private let cursorMemoryLock = NSLock()
    private var lastCursorPointByLease: [String: (point: CGPoint, anchor: CursorAnchor?)] = [:]
    private var hudPassThroughHook: HUDPassThroughHook?
    private let screenshotDeduplicator = InlineScreenshotDeduplicator()

    /// Canonical key -> macOS virtual key code table.
    /// Explicitly rejects `cmd`/`command` (callers must use `meta`) and F21–F24
    /// (macOS only defines native ANSI virtual key codes for F1–F20).
    private static let canonicalKeyCodeMap: [String: CGKeyCode] = [
        "meta": CGKeyCode(kVK_Command),
        "ctrl": CGKeyCode(kVK_Control),
        "alt": CGKeyCode(kVK_Option),
        "shift": CGKeyCode(kVK_Shift),
        "enter": CGKeyCode(kVK_Return),
        "esc": CGKeyCode(kVK_Escape),
        "tab": CGKeyCode(kVK_Tab),
        "space": CGKeyCode(kVK_Space),
        "backspace": CGKeyCode(kVK_Delete),
        "delete": CGKeyCode(kVK_ForwardDelete),
        "up": CGKeyCode(kVK_UpArrow),
        "down": CGKeyCode(kVK_DownArrow),
        "left": CGKeyCode(kVK_LeftArrow),
        "right": CGKeyCode(kVK_RightArrow),
        "home": CGKeyCode(kVK_Home),
        "end": CGKeyCode(kVK_End),
        "pageup": CGKeyCode(kVK_PageUp),
        "pagedown": CGKeyCode(kVK_PageDown),
        "insert": CGKeyCode(kVK_Help),
        "capslock": CGKeyCode(kVK_CapsLock),
        "f1": CGKeyCode(kVK_F1),
        "f2": CGKeyCode(kVK_F2),
        "f3": CGKeyCode(kVK_F3),
        "f4": CGKeyCode(kVK_F4),
        "f5": CGKeyCode(kVK_F5),
        "f6": CGKeyCode(kVK_F6),
        "f7": CGKeyCode(kVK_F7),
        "f8": CGKeyCode(kVK_F8),
        "f9": CGKeyCode(kVK_F9),
        "f10": CGKeyCode(kVK_F10),
        "f11": CGKeyCode(kVK_F11),
        "f12": CGKeyCode(kVK_F12),
        "f13": CGKeyCode(kVK_F13),
        "f14": CGKeyCode(kVK_F14),
        "f15": CGKeyCode(kVK_F15),
        "f16": CGKeyCode(kVK_F16),
        "f17": CGKeyCode(kVK_F17),
        "f18": CGKeyCode(kVK_F18),
        "f19": CGKeyCode(kVK_F19),
        "f20": CGKeyCode(kVK_F20),
        // ANSI single-character keys (lowercase canonical lookup)
        "a": CGKeyCode(kVK_ANSI_A), "b": CGKeyCode(kVK_ANSI_B), "c": CGKeyCode(kVK_ANSI_C),
        "d": CGKeyCode(kVK_ANSI_D), "e": CGKeyCode(kVK_ANSI_E), "f": CGKeyCode(kVK_ANSI_F),
        "g": CGKeyCode(kVK_ANSI_G), "h": CGKeyCode(kVK_ANSI_H), "i": CGKeyCode(kVK_ANSI_I),
        "j": CGKeyCode(kVK_ANSI_J), "k": CGKeyCode(kVK_ANSI_K), "l": CGKeyCode(kVK_ANSI_L),
        "m": CGKeyCode(kVK_ANSI_M), "n": CGKeyCode(kVK_ANSI_N), "o": CGKeyCode(kVK_ANSI_O),
        "p": CGKeyCode(kVK_ANSI_P), "q": CGKeyCode(kVK_ANSI_Q), "r": CGKeyCode(kVK_ANSI_R),
        "s": CGKeyCode(kVK_ANSI_S), "t": CGKeyCode(kVK_ANSI_T), "u": CGKeyCode(kVK_ANSI_U),
        "v": CGKeyCode(kVK_ANSI_V), "w": CGKeyCode(kVK_ANSI_W), "x": CGKeyCode(kVK_ANSI_X),
        "y": CGKeyCode(kVK_ANSI_Y), "z": CGKeyCode(kVK_ANSI_Z),
        "0": CGKeyCode(kVK_ANSI_0), "1": CGKeyCode(kVK_ANSI_1), "2": CGKeyCode(kVK_ANSI_2),
        "3": CGKeyCode(kVK_ANSI_3), "4": CGKeyCode(kVK_ANSI_4), "5": CGKeyCode(kVK_ANSI_5),
        "6": CGKeyCode(kVK_ANSI_6), "7": CGKeyCode(kVK_ANSI_7), "8": CGKeyCode(kVK_ANSI_8),
        "9": CGKeyCode(kVK_ANSI_9),
        "-": CGKeyCode(kVK_ANSI_Minus), "=": CGKeyCode(kVK_ANSI_Equal),
        "[": CGKeyCode(kVK_ANSI_LeftBracket), "]": CGKeyCode(kVK_ANSI_RightBracket),
        "\\": CGKeyCode(kVK_ANSI_Backslash), ";": CGKeyCode(kVK_ANSI_Semicolon),
        "'": CGKeyCode(kVK_ANSI_Quote), ",": CGKeyCode(kVK_ANSI_Comma),
        ".": CGKeyCode(kVK_ANSI_Period), "/": CGKeyCode(kVK_ANSI_Slash),
        "`": CGKeyCode(kVK_ANSI_Grave),
    ]

    private static let modifierFlagMap: [String: CGEventFlags] = [
        "meta": .maskCommand,
        "ctrl": .maskControl,
        "alt": .maskAlternate,
        "shift": .maskShift,
    ]

    public init(
        policy: PolicyEngine,
        leaseManager: LeaseManager,
        axEngine: AccessibilityEngine,
        captureEngine: ScreenCaptureEngine,
        physicalMonitor: PhysicalInputMonitor,
        sharedPointer: SharedPointerCoordinator? = nil,
        cursorOverlay: AgentCursorOverlay? = nil,
        cursorForLease: (@Sendable (LeaseInfo) -> AgentCursorOverlay?)? = nil,
        observations: AXDiffEngine? = nil,
        focusEpoch: FocusEpochTracker = FocusEpochTracker(),
        secureInputProvider: @escaping @Sendable () -> Bool = { IsSecureEventInputEnabled() },
        hudPassThrough: HUDPassThroughHook? = nil
    ) {
        self.policy = policy
        self.leaseManager = leaseManager
        self.axEngine = axEngine
        self.observations = observations
        self.captureEngine = captureEngine
        self.physicalMonitor = physicalMonitor
        self.sharedPointer = sharedPointer ?? SharedPointerCoordinator(
            physicalMonitor: physicalMonitor,
            driver: NoOpSharedPointerDriver()
        )
        self.cursorOverlay = cursorOverlay
        self.cursorForLease = cursorForLease ?? { _ in cursorOverlay }
        self.focusEpoch = focusEpoch
        self.destinationDiagnoser = nil
        self.secureInputFocus = SecureInputFocus(dependencies: .init(isActive: secureInputProvider))
        let destination = LockedPID()
        self.borrowedKeyboardDestination = destination
        self.eventPoster = { event in Self.tagAndPost(event, destination: destination.current) }
        self.hudPassThroughHook = hudPassThrough
    }

    package init(
        policy: PolicyEngine,
        leaseManager: LeaseManager,
        axEngine: AccessibilityEngine,
        captureEngine: ScreenCaptureEngine,
        physicalMonitor: PhysicalInputMonitor,
        sharedPointer: SharedPointerCoordinator? = nil,
        cursorOverlay: AgentCursorOverlay? = nil,
        cursorForLease: (@Sendable (LeaseInfo) -> AgentCursorOverlay?)? = nil,
        observations: AXDiffEngine? = nil,
        focusEpoch: FocusEpochTracker = FocusEpochTracker(),
        destinationDiagnoser: (@Sendable (InputDestination, CGPoint?) -> AccessibilityEngine.InputDestinationResolution)?,
        eventPoster: @escaping @Sendable (CGEvent) -> Void,
        secureInputFocus: SecureInputFocus? = nil,
        hudPassThrough: HUDPassThroughHook? = nil
    ) {
        self.policy = policy
        self.leaseManager = leaseManager
        self.axEngine = axEngine
        self.observations = observations
        self.captureEngine = captureEngine
        self.physicalMonitor = physicalMonitor
        self.sharedPointer = sharedPointer ?? SharedPointerCoordinator(
            physicalMonitor: physicalMonitor,
            driver: NoOpSharedPointerDriver()
        )
        self.cursorOverlay = cursorOverlay
        self.cursorForLease = cursorForLease ?? { _ in cursorOverlay }
        self.focusEpoch = focusEpoch
        self.destinationDiagnoser = destinationDiagnoser
        self.eventPoster = eventPoster
        self.secureInputFocus = secureInputFocus ?? SecureInputFocus()
        self.borrowedKeyboardDestination = LockedPID()
        self.hudPassThroughHook = hudPassThrough
    }

    package func setHUDPassThroughHook(_ hook: HUDPassThroughHook?) {
        cursorMemoryLock.withLock {
            hudPassThroughHook = hook
        }
    }

    private func acquireHUDPassThrough(for points: [CGPoint], lease: LeaseInfo) throws -> (@Sendable () -> Void)? {
        guard let hook = cursorMemoryLock.withLock({ hudPassThroughHook }) else { return nil }
        // Reject a revoked request before changing the operator's controls.
        // validateDestination still re-checks both the lease and the real target
        // after the handoff to AppKit, with no locks held across that handoff.
        try Task.checkCancellation()
        _ = try leaseManager.validate(leaseId: lease.leaseId, sessionId: lease.sessionId, requiredMode: .input)
        return try hook(points)
    }

    deinit {
        sharedPointer.releaseAll(forLease: nil)
    }

    /// Creates a CoreGraphics synthetic event source with zero local event suppression
    /// (`localEventsSuppressionInterval = 0.0`) so synthetic pointer/keyboard events never
    /// freeze or stall the operator's physical mouse or keyboard (Skydive parity).
    package static func makeSyntheticEventSource() -> CGEventSource? {
        let source = CGEventSource(stateID: .hidSystemState)
        source?.localEventsSuppressionInterval = 0.0
        return source
    }

    /// Maps a desktop-input preflight block to the actionable API error. Without the
    /// `CGPreflightPostEventAccess()` check a denial used to surface as a generic event failure.
    /// Pane names are version-aware: macOS 27 renamed Accessibility to "Device Control and
    /// Data Access", so naming the old pane would send users to a label that no longer exists.
    static func desktopInputError(
        for block: DesktopInputPolicy.DesktopInputBlock,
        version: OperatingSystemVersion = ProcessInfo.processInfo.operatingSystemVersion
    ) -> ComputerAPIError {
        let pane = DesktopInputPolicy.controlPaneName(version)
        switch block {
        case .accessibilityRequired:
            return ComputerAPIError(
                httpStatus: 403,
                code: "permission_denied",
                message: "\(pane) permission is required to send desktop input.",
                details: ["permission": .string("accessibility")]
            )
        case .deviceControlRequired:
            return ComputerAPIError(
                httpStatus: 403,
                code: "permission_denied",
                message: "\(pane) permission is required to send desktop input. Turn on Local Operator Computer in System Settings → Privacy & Security → \(pane), then try again.",
                details: ["permission": .string("device_control")]
            )
        case .postEventBlocked:
            return ComputerAPIError(
                httpStatus: 403,
                code: "permission_denied",
                message: "macOS is blocking keyboard and mouse events. Allow Local Operator Computer in System Settings → Privacy & Security → \(pane), then try again.",
                details: ["permission": .string("accessibility"), "reason": .string("post_event_blocked")]
            )
        }
    }

    /// Only release keys/buttons actually held by this lease. A semantic-only
    /// session (including an ordinary input lease that used AX) has none.
    public func releaseAllHeldInputs(leaseId: String? = nil) {
        leaseManager.releaseHeldInputs(leaseId: leaseId)
        sharedPointer.releaseAll(forLease: leaseId)
        clearCursorMemory(for: leaseId)
    }

    public func clearCursorMemory(for leaseId: String? = nil) {
        cursorMemoryLock.withLock {
            if let leaseId {
                lastCursorPointByLease.removeValue(forKey: leaseId)
            } else {
                lastCursorPointByLease.removeAll()
            }
        }
        screenshotDeduplicator.clear(leaseId: leaseId)
    }

    private func recordCursorLocation(leaseId: String, point: CGPoint, anchor: CursorAnchor?) {
        cursorMemoryLock.withLock {
            // Keep bounded while allowing many concurrent background app leases.
            if lastCursorPointByLease.count > 32 {
                lastCursorPointByLease.removeAll(keepingCapacity: true)
            }
            lastCursorPointByLease[leaseId] = (point, anchor)
        }
    }

    public func lastCursorPoint(for leaseId: String) -> CGPoint? {
        cursorMemoryLock.withLock { lastCursorPointByLease[leaseId]?.point }
    }

    /// Action-specific AX-change settle budget under `settle == .change`.
    ///
    /// Native AppKit/SwiftUI controls still exit in `<5 ms` via `AXObserver` when the AX tree
    /// mutates; non-AX GPU/canvas apps (e.g. CapCut) cap at 180 ms instead of burning 1,000 ms
    /// on every click/drag/scroll. Passive/split pointer events (`hover`, `mouse_down`, `mouse_up`)
    /// and explicit waits settle immediately (0 ms).
    public static func settleChangeTimeoutSeconds(for action: ComputerAction) -> TimeInterval {
        switch action {
        case .hover, .mouseDown, .mouseUp, .wait, .waitUntil:
            return 0.0
        case .axAction:
            return 0.40
        case .click, .doubleClick, .tripleClick, .drag, .scroll, .type, .key, .pasteText:
            return 0.18
        case let .normalizedPointer(base, _):
            return settleChangeTimeoutSeconds(for: base)
        }
    }

    package struct InputDestination: Sendable {
        package let lease: LeaseInfo
        package let target: Target
        package let allowDisplayWideDispatch: Bool
        let clickEvidence: WindowClickEvidence?

        package init(lease: LeaseInfo, target: Target, allowDisplayWideDispatch: Bool = false,
                     clickEvidence: WindowClickEvidence? = nil) {
            self.lease = lease
            // An app-only observation still photographed one specific window.
            self.target = clickEvidence.map { Target(appId: target.appId, windowId: $0.window.id) } ?? target
            self.allowDisplayWideDispatch = allowDisplayWideDispatch
            self.clickEvidence = clickEvidence
        }
    }

    /// Preserves display-frame state across non-pointer batch steps (`.type`, `.key`, `.pasteText`,
    /// `.wait`, `.axAction`, `.waitUntil`) so `click → type` never clobbers `lastUsedDisplayFrame`.
    package static func nextUsedDisplayFrame(
        current: Bool,
        action: ComputerAction,
        stepUsedDisplayFrame: Bool
    ) -> Bool {
        if stepUsedDisplayFrame { return true }
        switch action {
        case .click, .doubleClick, .tripleClick, .hover, .mouseDown, .mouseUp, .drag, .scroll, .normalizedPointer:
            return false
        case .type, .key, .pasteText, .wait, .axAction, .waitUntil:
            return current
        }
    }

    /// Keeps capture scope, cached `meta.target`, and SHA-256 dedup `scopeKey` strictly consistent:
    /// full-display `.desktop` inline captures (`windowScoped == false`) always capture with
    /// `target: nil` and `scopeKey: "display:<displayId|main>"`.
    package static func inlineScreenshotScope(
        lease: LeaseInfo,
        target: Target,
        displayId: String? = nil
    ) -> (windowScoped: Bool, captureTarget: Target?, scopeKey: String) {
        let windowScoped = (lease.cursorScope == .app)
        if windowScoped {
            return (true, target, "\(target.appId)::\(target.windowId ?? "")")
        }
        let trimmed = displayId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let displayKey = (trimmed?.isEmpty == false) ? trimmed! : "main"
        return (false, nil, "display:\(displayKey)")
    }

    /// Computes drag step count and per-step sleep duration using overflow-safe `UInt64` arithmetic
    /// so arbitrarily large `duration_ms` values never trap on signed `Int` multiplication.
    package static func computeDragSchedule(durationMs: Int, waypointCount: Int) -> (steps: Int, stepNs: UInt64) {
        if durationMs <= 0 {
            return (max(1, waypointCount + 1), 0)
        }
        let durationU64 = UInt64(durationMs)
        let stepsFromDuration = Int(min(durationU64 / 16, 1_000))
        let steps = max(8, min(1_000, max(waypointCount + 1, stepsFromDuration)))
        let stepsU64 = UInt64(max(1, steps))
        let (product, overflow) = durationU64.multipliedReportingOverflow(by: 1_000_000)
        let rawStepNs: UInt64
        if overflow {
            let q = durationU64 / stepsU64
            let r = durationU64 % stepsU64
            let (qNs, qOver) = q.multipliedReportingOverflow(by: 1_000_000)
            if qOver {
                rawStepNs = UInt64.max
            } else {
                let (rProd, rOver) = r.multipliedReportingOverflow(by: 1_000_000)
                let rNs = (rOver ? UInt64.max : rProd) / stepsU64
                let (sum, sumOver) = qNs.addingReportingOverflow(rNs)
                rawStepNs = sumOver ? UInt64.max : sum
            }
        } else {
            rawStepNs = product / stepsU64
        }
        return (steps, max(2_000_000, rawStepNs))
    }

    // MARK: - Single Action & Batch Execution

    public func execute(
        context: AuthenticatedRequestContext,
        action: ComputerAction,
        settle: SettleMode,
        requestedTarget: Target? = nil,
        returnDiff: Bool = false,
        returnScreenshot: Bool = false
    ) async throws -> ActionReceipt {
        let lease = try validateLeaseAndSafety(context: context, action: action, requestedTarget: requestedTarget)
        return try await executeSingleValidated(
            context: context,
            lease: lease,
            action: action,
            settle: settle,
            requestedTarget: requestedTarget,
            returnDiff: returnDiff,
            returnScreenshot: returnScreenshot
        ).receipt
    }

    /// Executes an ordered batch, stopping immediately on the first error and re-checking
    /// lease validity, focus/policy and `PhysicalInputMonitor`
    /// before EVERY action.
    public func executeBatch(
        context: AuthenticatedRequestContext,
        actions: [ComputerAction],
        settle: SettleMode,
        requestedTarget: Target? = nil,
        returnDiff: Bool = false,
        returnScreenshot: Bool = false,
        onActionCompleted: (@Sendable (ComputerAction, ActionReceipt, TimeInterval) -> Void)? = nil
    ) async throws -> BatchResult {
        let batchLease = try leaseManager.validateRequest(context)
        try batchLease.validateActions(actions, observations: observations, requestedTarget: requestedTarget)

        var receipts: [ActionReceipt] = []
        receipts.reserveCapacity(actions.count)
        var lastLease: LeaseInfo?
        var lastPresentation: TimeInterval?
        var lastUsedDisplayFrame = false

        for (index, action) in actions.enumerated() {
            do {
                // Only pace adjacent visible steps. Never delay an individual action, a drag
                // sample, or a headless call. All input/lease gates run *after* any suspension.
                if let lastPresentation, let lastLease, cursorForLease(lastLease)?.snapshot.visible == true {
                    let pause = CursorFeedback.batchPause(
                        elapsed: ProcessInfo.processInfo.systemUptime - lastPresentation,
                        leaseRemaining: lastLease.expiresAt - Date().timeIntervalSince1970,
                        remaining: actions[index...]
                    )
                    if pause > 0 {
                        try await sleepCheckingLease(lease: lastLease, durationMs: Int(pause * 1000))
                    }
                }
                try Task.checkCancellation()
                let lease = try validateLeaseAndSafety(
                    context: context,
                    action: action,
                    requestedTarget: requestedTarget
                )
                lastLease = lease
                let isLast = (index == actions.count - 1)
                let stepSettle: SettleMode = isLast ? settle : .none
                let result = try await executeSingleValidated(
                    context: context,
                    lease: lease,
                    action: action,
                    settle: stepSettle,
                    requestedTarget: requestedTarget,
                    returnDiff: false,
                    returnScreenshot: false
                )
                receipts.append(result.receipt)
                lastPresentation = result.presentedAt
                lastUsedDisplayFrame = Self.nextUsedDisplayFrame(
                    current: lastUsedDisplayFrame,
                    action: action,
                    stepUsedDisplayFrame: result.usedDisplayFrame
                )
                onActionCompleted?(action, result.receipt, ProcessInfo.processInfo.systemUptime)
            } catch let apiErr as ComputerAPIError {
                throw Self.wrapBatchFailure(
                    httpStatus: apiErr.httpStatus,
                    code: apiErr.code,
                    message: apiErr.message,
                    retryable: apiErr.retryable,
                    extraDetails: apiErr.details,
                    receipts: receipts,
                    failedIndex: index,
                    total: actions.count
                )
            } catch let leaseErr as LeaseError {
                let (status, code, msg, retryable) = mapLeaseError(leaseErr)
                throw Self.wrapBatchFailure(
                    httpStatus: status,
                    code: code,
                    message: msg,
                    retryable: retryable,
                    receipts: receipts,
                    failedIndex: index,
                    total: actions.count
                )
            } catch {
                throw Self.wrapBatchFailure(
                    httpStatus: 500,
                    code: "action_failed",
                    message: error.localizedDescription,
                    retryable: false,
                    receipts: receipts,
                    failedIndex: index,
                    total: actions.count
                )
            }
        }

        let postObs: ObservationResult?
        let postShot: InlineScreenshot?
        if let lease = lastLease, let lastAction = actions.last, canContinue(lease) {
            let resolvedTarget = try lease.dispatchTarget(requestedTarget)
            postObs = returnDiff
                ? await buildPostDiffObservation(
                    target: resolvedTarget,
                    baseObservationId: lastAction.observationId,
                    includeMenus: lease.mode == .input && lease.cursorScope == .desktop
                )
                : nil
            postShot = returnScreenshot
                ? await captureInlineScreenshot(
                    lease: lease,
                    target: resolvedTarget,
                    usedDisplayFrame: lastUsedDisplayFrame,
                    preferredObservationId: postObs?.observationId
                )
                : nil
        } else {
            postObs = nil
            postShot = nil
        }

        return BatchResult(
            receipts: receipts,
            completed: receipts.count,
            failedIndex: nil,
            remaining: 0,
            postObservation: postObs,
            observationId: postObs?.observationId ?? postShot?.observationId,
            screenshot: postShot?.wireFrame,
            frameId: postShot?.frameId,
            screenshotUnchanged: postShot.map { $0.unchanged == true }
        )
    }

    // MARK: - Pre-Action Lease & Safety Verification

    private func validateLeaseAndSafety(
        context: AuthenticatedRequestContext,
        action: ComputerAction,
        requestedTarget: Target?
    ) throws -> LeaseInfo {
        let lease = try leaseManager.validateRequest(context)
        let target = try lease.dispatchTarget(requestedTarget)
        try lease.validateActions([action], observations: observations, requestedTarget: requestedTarget)

        // Preflight only what this action class needs: synthesis actions must satisfy the
        // grants macOS enforces for `CGEventPost` (Accessibility trust incl. the macOS 27.3+
        // all-applications "Device Control and Data Access" grant, plus post-event access);
        // AX-only actions need Accessibility trust; observation-only waits need nothing.
        // `postEventAccess` is a non-blocking cached probe (it round-trips tccd).
        let requirement = DesktopInputPolicy.inputRequirement(for: action)
        if requirement != .none {
            let version = ProcessInfo.processInfo.operatingSystemVersion
            let trust = SystemPermissionProbe.accessibilityTrust()
            if let block = DesktopInputPolicy.desktopInputBlock(
                trust: trust,
                postEventAccess: requirement == .desktopInput ? SystemPermissionProbe.postEventAccess.value() : nil,
                version: version,
                requirement: requirement
            ) {
                throw Self.desktopInputError(for: block, version: version)
            }
        }

        if action.isDirectPointerAction, lease.cursorScope != .desktop {
            // Frame-less pointer actions address top-left screen coordinates, which escape
            // the pinned-window isolation of an app-scoped lease.
            throw ComputerAPIError(
                httpStatus: 409,
                code: "stale_observation",
                message: "Frame-less pointer actions use screen coordinates and require a desktop-scoped input lease.",
                retryable: false
            )
        }
        let isDisplayFramePointer: Bool = {
            if action.isDirectPointerAction { return lease.cursorScope == .desktop }
            guard let frameId = action.pointerFrameId, let observationId = action.observationId,
                  let meta = captureEngine.lookupFrame(observationId: observationId, frameId: frameId)
            else { return false }
            return lease.cursorScope == .desktop && meta.target == nil
        }()

        let metadata = axEngine.findWindowMetadata(target: target)
        if lease.mode == .background {
            try lease.validateBackgroundOwner(pid: axEngine.runningAppPID(target: target), window: metadata?.windowId)
        } else if !isDisplayFramePointer, let pinnedWindowId = target.windowId, metadata?.windowId != pinnedWindowId {
            if axEngine.windowPresence(target: target) == .offSpace {
                throw ScreenCaptureErrorClassifier.makeWindowOffSpaceError(
                    appId: target.appId,
                    windowId: pinnedWindowId,
                    reason: "window_off_space"
                )
            }
            switch axEngine.diagnoseInputDestination(target: target, at: nil, scope: lease.cursorScope) {
            case let .policyDenied(code, message):
                throw ComputerAPIError(httpStatus: 403, code: code, message: message)
            case let .stale(message, details):
                var enriched = details
                enriched["app_id"] = .string(target.appId)
                if enriched["target_window_id"] == nil {
                    enriched["target_window_id"] = .string(pinnedWindowId)
                }
                throw ComputerAPIError(
                    httpStatus: 409,
                    code: "stale_observation",
                    message: message,
                    retryable: true,
                    details: enriched
                )
            case .valid:
                var details: [String: JSONValue] = [
                    "reason": .string("target_window_unavailable"),
                    "app_id": .string(target.appId),
                    "target_window_id": .string(pinnedWindowId),
                ]
                if let targetPID = axEngine.runningAppPID(target: target) {
                    details["target_pid"] = .int(Int64(targetPID))
                }
                if let frontPID = NSWorkspace.shared.frontmostApplication?.processIdentifier {
                    details["frontmost_pid"] = .int(Int64(frontPID))
                }
                throw ComputerAPIError(
                    httpStatus: 409,
                    code: "stale_observation",
                    message: "Leased window '\(pinnedWindowId)' is unavailable.",
                    retryable: true,
                    details: details
                )
            }
        }
        // Check both lease target and current frontmost app (including its live window title
        // so sensitive System Settings panes are blocked even if opened mid-lease) against
        // PolicyEngine. Secure Event Input is not a policy refusal here: keyboard-class
        // actions borrow secure-input keyboard focus in `performKeyboardAction` instead.
        let targetDecision = policy.evaluateInput(
            bundleId: target.appId,
            windowTitle: metadata?.title,
            paneIdentifier: axEngine.systemSettingsPaneIdentifier(target: target)
        )
        if case let .deny(code, message) = targetDecision {
            throw ComputerAPIError(httpStatus: 403, code: code, message: message)
        }

        if !isDisplayFramePointer, let frontmost = axEngine.frontmostAppId() {
            let frontTitle: String? = (frontmost == target.appId && target.windowId == nil)
                ? metadata?.title
                : axEngine.findWindowMetadata(target: Target(appId: frontmost))?.title
            let frontDecision = policy.evaluateInput(
                bundleId: frontmost,
                windowTitle: frontTitle,
                paneIdentifier: axEngine.systemSettingsPaneIdentifier(target: Target(appId: frontmost))
            )
            if case let .deny(code, message) = frontDecision {
                throw ComputerAPIError(httpStatus: 403, code: code, message: message)
            }
        }

        // AX and policy reads can outlive a lease. Recheck immediately before
        // returning to the semantic dispatch callback, even when headless.
        return try leaseManager.validateRequest(context)
    }

    // MARK: - Concrete Action Dispatch

    private func executeSingleValidated(
        context: AuthenticatedRequestContext,
        lease: LeaseInfo,
        action: ComputerAction,
        settle: SettleMode,
        requestedTarget: Target?,
        returnDiff: Bool,
        returnScreenshot: Bool = false
    ) async throws -> (receipt: ActionReceipt, presentedAt: TimeInterval?, usedDisplayFrame: Bool) {
        let startTime = Date()
        let target = try lease.dispatchTarget(requestedTarget)
        let scope = lease.cursorScope
        let includeMenus = (lease.mode == .input && scope == .desktop)
        let settleTimeoutSec = Self.settleChangeTimeoutSeconds(for: action)
        // Only a change predicate with a positive settle budget needs an AX baseline probe.
        let needsChangeBaseline = (settle == .change && settleTimeoutSec > 0)
        let beforeSig = needsChangeBaseline ? axEngine.currentTreeSignature(for: target, includeMenus: includeMenus) : nil
        let beforeMutationSeq = needsChangeBaseline ? axEngine.currentAXMutationSeq() : 0
        if needsChangeBaseline { _ = try leaseManager.validateRequest(context) }

        var resolvedPoint: PixelPoint?
        var targetRef: String?
        var axAnchor: CursorAnchor?
        var presentedAt: TimeInterval?
        var extraDetails: [String: JSONValue] = [:]
        var usedDisplayFrame = false
        let feedback = CursorFeedback(action)
        let label = context.cursorIntent ?? L10n.t(feedback.labelKey)

        func show(_ anchor: CursorAnchor?, point: CGPoint? = nil, revalidateGeometry: Bool = true) async -> TimeInterval? {
            guard cursorForLease(lease) != nil else { return nil }
            let effectivePoint = point ?? anchor?.point
            if let effectivePoint {
                recordCursorLocation(leaseId: lease.leaseId, point: effectivePoint, anchor: anchor)
            }
            return await showCursor(
                mode: feedback.mode,
                anchor: anchor,
                point: effectivePoint,
                label: label,
                target: target,
                lease: lease,
                secondaryClick: feedback.isSecondaryClick,
                rippleCount: feedback.rippleCount,
                revalidateGeometry: revalidateGeometry
            )
        }

        // Glides the visible agent cursor to `point` BEFORE firing the OS input event so the
        // user literally sees the cursor arrive at the target and then click/scroll/press.
        func glideBeforeEvent(to point: CGPoint, anchor: CursorAnchor?, mode: CursorMode = .pointer) async throws {
            guard let overlay = cursorForLease(lease) else { return }
            recordCursorLocation(leaseId: lease.leaseId, point: point, anchor: anchor)
            _ = await showCursor(
                mode: mode,
                anchor: anchor,
                point: point,
                label: label,
                target: target,
                lease: lease,
                secondaryClick: false,
                rippleCount: 1,
                revalidateGeometry: false
            )
            // The overlay glides from its last painted point, or snaps; wait the travel it
            // actually committed rather than a path re-derived from last-known state.
            try await waitForGlideArrival(overlay: overlay, lease: lease)
        }

        // Resolving an AX anchor or waiting a pre-action glide can span a user interruption
        // or a secure-input transition. Always revalidate right before OS event dispatch.
        func revalidate() throws {
            try Task.checkCancellation()
            _ = try validateLeaseAndSafety(context: context, action: action, requestedTarget: requestedTarget)
        }

        func resolvePreAnchor(desktopPt: CGPoint, isDisplayFrame: Bool) -> CursorAnchor? {
            guard cursorForLease(lease) != nil else { return nil }
            if isDisplayFrame {
                if case let .valid(anchor, _) = axEngine.diagnoseDisplayPointDestination(at: desktopPt) {
                    return anchor
                }
                return nil
            }
            return axEngine.cursorAnchor(target: target, point: desktopPt, scope: scope, allowInteractiveOverlays: true)
        }

        // A normalized pointer action carries the identical legacy integer action (its
        // integer coordinates stay untouched for receipts) plus float `(u, v)` targets
        // that take precedence when mapping into desktop logical coordinates.
        let dispatchAction: ComputerAction
        let normalizedTargets: NormalizedPointerTargets?
        if case let .normalizedPointer(base, targets) = action {
            dispatchAction = base
            normalizedTargets = targets
        } else {
            dispatchAction = action
            normalizedTargets = nil
        }

        /// Resolves a single-point pointer target through the fraction path when a
        /// normalized target is present (else the legacy integer path) and records the
        /// fraction-derived desktop point alongside the existing receipt fields.
        func resolvePointerPoint(
            observationId: String?,
            frameId: String?,
            x: Int,
            y: Int,
            normalized: NormalizedPoint?
        ) throws -> (nativePoint: PixelPoint, desktopPoint: CGPoint, isDisplayFrame: Bool, clickEvidence: WindowClickEvidence?) {
            let resolved = try resolveDesktopPoint(
                observationId: observationId,
                frameId: frameId,
                x: x,
                y: y,
                normalized: normalized,
                expectedTarget: target,
                lease: lease
            )
            if let normalized {
                extraDetails["normalized_point"] = Self.normalizedReceiptPoint(normalized, desktop: resolved.desktopPoint)
            }
            return resolved
        }

        switch dispatchAction {
        case let .click(observationId, frameId, x, y, button, modifiers):
            let (nativePt, desktopPt, isDisplayFrame, evidence) = try resolvePointerPoint(
                observationId: observationId,
                frameId: frameId,
                x: x,
                y: y,
                normalized: normalizedTargets?.point
            )
            usedDisplayFrame = isDisplayFrame
            resolvedPoint = nativePt
            let input = InputDestination(lease: lease, target: target, allowDisplayWideDispatch: isDisplayFrame,
                                         clickEvidence: evidence)
            let anchor = resolvePreAnchor(desktopPt: desktopPt, isDisplayFrame: isDisplayFrame)
            try await glideBeforeEvent(to: desktopPt, anchor: anchor)
            try revalidate()
            try await performClick(input: input, at: desktopPt, button: button, clickCount: 1, modifiers: modifiers)
            presentedAt = await show(anchor, point: desktopPt)

        case let .doubleClick(observationId, frameId, x, y, button, modifiers):
            let (nativePt, desktopPt, isDisplayFrame, evidence) = try resolvePointerPoint(
                observationId: observationId,
                frameId: frameId,
                x: x,
                y: y,
                normalized: normalizedTargets?.point
            )
            usedDisplayFrame = isDisplayFrame
            resolvedPoint = nativePt
            let input = InputDestination(lease: lease, target: target, allowDisplayWideDispatch: isDisplayFrame,
                                         clickEvidence: evidence)
            let anchor = resolvePreAnchor(desktopPt: desktopPt, isDisplayFrame: isDisplayFrame)
            try await glideBeforeEvent(to: desktopPt, anchor: anchor)
            try revalidate()
            try await performClick(input: input, at: desktopPt, button: button, clickCount: 2, modifiers: modifiers)
            presentedAt = await show(anchor, point: desktopPt)

        case let .tripleClick(observationId, frameId, x, y, button, modifiers):
            let (nativePt, desktopPt, isDisplayFrame, evidence) = try resolvePointerPoint(
                observationId: observationId,
                frameId: frameId,
                x: x,
                y: y,
                normalized: normalizedTargets?.point
            )
            usedDisplayFrame = isDisplayFrame
            resolvedPoint = nativePt
            let input = InputDestination(lease: lease, target: target, allowDisplayWideDispatch: isDisplayFrame,
                                         clickEvidence: evidence)
            let anchor = resolvePreAnchor(desktopPt: desktopPt, isDisplayFrame: isDisplayFrame)
            try await glideBeforeEvent(to: desktopPt, anchor: anchor)
            try revalidate()
            try await performClick(input: input, at: desktopPt, button: button, clickCount: 3, modifiers: modifiers)
            presentedAt = await show(anchor, point: desktopPt)

        case let .hover(observationId, frameId, x, y):
            let (nativePt, desktopPt, isDisplayFrame, _) = try resolvePointerPoint(
                observationId: observationId,
                frameId: frameId,
                x: x,
                y: y,
                normalized: normalizedTargets?.point
            )
            usedDisplayFrame = isDisplayFrame
            resolvedPoint = nativePt
            let input = InputDestination(lease: lease, target: target, allowDisplayWideDispatch: isDisplayFrame)
            let anchor = resolvePreAnchor(desktopPt: desktopPt, isDisplayFrame: isDisplayFrame)
            try await glideBeforeEvent(to: desktopPt, anchor: anchor, mode: .hover)
            try revalidate()
            try performHover(input: input, at: desktopPt)
            presentedAt = await show(anchor, point: desktopPt)

        case let .mouseDown(observationId, frameId, x, y, button, modifiers):
            let (nativePt, desktopPt, isDisplayFrame, _) = try resolvePointerPoint(
                observationId: observationId,
                frameId: frameId,
                x: x,
                y: y,
                normalized: normalizedTargets?.point
            )
            usedDisplayFrame = isDisplayFrame
            resolvedPoint = nativePt
            let input = InputDestination(lease: lease, target: target, allowDisplayWideDispatch: isDisplayFrame)
            let anchor = resolvePreAnchor(desktopPt: desktopPt, isDisplayFrame: isDisplayFrame)
            try await glideBeforeEvent(to: desktopPt, anchor: anchor, mode: .dragOpen)
            try revalidate()
            try performMouseDown(input: input, at: desktopPt, button: button, modifiers: modifiers)
            presentedAt = await show(anchor, point: desktopPt)

        case let .mouseUp(observationId, frameId, x, y, button, modifiers):
            let (nativePt, desktopPt, isDisplayFrame, _) = try resolvePointerPoint(
                observationId: observationId,
                frameId: frameId,
                x: x,
                y: y,
                normalized: normalizedTargets?.point
            )
            usedDisplayFrame = isDisplayFrame
            resolvedPoint = nativePt
            let input = InputDestination(lease: lease, target: target, allowDisplayWideDispatch: isDisplayFrame)
            let anchor = resolvePreAnchor(desktopPt: desktopPt, isDisplayFrame: isDisplayFrame)
            try await glideBeforeEvent(to: desktopPt, anchor: anchor, mode: .dragClosed)
            try revalidate()
            try performMouseUp(input: input, at: desktopPt, button: button, modifiers: modifiers)
            presentedAt = await show(anchor, point: desktopPt)

        case let .drag(observationId, frameId, startX, startY, endX, endY, button, durationMs, modifiers, waypoints):
            let (startNative, startDesktop, isDisplayFrame, _) = try resolveDesktopPoint(
                observationId: observationId,
                frameId: frameId,
                x: startX,
                y: startY,
                normalized: normalizedTargets?.start,
                expectedTarget: target,
                lease: lease
            )
            usedDisplayFrame = isDisplayFrame
            var waypointDesktops: [CGPoint] = []
            waypointDesktops.reserveCapacity(waypoints.count)
            var normalizedWaypoints: [NormalizedReceiptPoint] = []
            let waypointTargets = normalizedTargets?.waypoints ?? []
            for (index, wp) in waypoints.enumerated() {
                let wpNormalized = waypointTargets.indices.contains(index) ? waypointTargets[index] : nil
                let (_, wpDesktop, _, _) = try resolveDesktopPoint(
                    observationId: observationId,
                    frameId: frameId,
                    x: wp.x,
                    y: wp.y,
                    normalized: wpNormalized,
                    expectedTarget: target,
                    lease: lease
                )
                waypointDesktops.append(wpDesktop)
                if let wpNormalized {
                    normalizedWaypoints.append(NormalizedReceiptPoint(wpNormalized, desktop: wpDesktop))
                }
            }
            let (endNative, endDesktop, _, _) = try resolveDesktopPoint(
                observationId: observationId,
                frameId: frameId,
                x: endX,
                y: endY,
                normalized: normalizedTargets?.end,
                expectedTarget: target,
                lease: lease
            )
            resolvedPoint = endNative
            let input = InputDestination(lease: lease, target: target, allowDisplayWideDispatch: isDisplayFrame)
            let stepsExecuted = try await performDrag(
                input: input,
                label: label,
                from: startDesktop,
                waypoints: waypointDesktops,
                to: endDesktop,
                button: button,
                durationMs: durationMs,
                modifiers: modifiers
            )
            extraDetails["drag_path_receipt"] = Self.dragPathReceipt(
                start: startNative,
                end: endNative,
                waypointCount: waypoints.count,
                stepsExecuted: stepsExecuted,
                normalizedStart: normalizedTargets?.start.map { NormalizedReceiptPoint($0, desktop: startDesktop) },
                normalizedEnd: normalizedTargets?.end.map { NormalizedReceiptPoint($0, desktop: endDesktop) },
                normalizedWaypoints: normalizedWaypoints
            )
            // Commit the final frame only *after* the held mouse and modifiers are up. We
            // never await rendering while dragging, or leave a queued last sample at release.
            if cursorForLease(lease) != nil {
                let endAnchor = resolvePreAnchor(desktopPt: endDesktop, isDisplayFrame: isDisplayFrame)
                recordCursorLocation(leaseId: lease.leaseId, point: endDesktop, anchor: endAnchor)
                presentedAt = await showCursor(
                    mode: .pointer,
                    anchor: endAnchor,
                    point: endDesktop,
                    label: label,
                    target: target,
                    lease: lease
                )
            }

        case let .scroll(observationId, frameId, x, y, deltaX, deltaY, modifiers):
            let (nativePt, desktopPt, isDisplayFrame, _) = try resolvePointerPoint(
                observationId: observationId,
                frameId: frameId,
                x: x,
                y: y,
                normalized: normalizedTargets?.point
            )
            usedDisplayFrame = isDisplayFrame
            resolvedPoint = nativePt
            let input = InputDestination(lease: lease, target: target, allowDisplayWideDispatch: isDisplayFrame)
            let anchor = resolvePreAnchor(desktopPt: desktopPt, isDisplayFrame: isDisplayFrame)
            try await glideBeforeEvent(to: desktopPt, anchor: anchor)
            try revalidate()
            try performScroll(input: input, at: desktopPt, deltaX: deltaX, deltaY: deltaY, modifiers: modifiers)
            presentedAt = await show(anchor, point: desktopPt)

        case .normalizedPointer:
            // Unwrapped above; decode never nests a normalized wrapper inside another.
            throw ComputerAPIError(
                httpStatus: 400,
                code: "invalid_params",
                message: "Nested normalized pointer targets are not supported."
            )

        case .type, .key, .pasteText:
            let input = InputDestination(lease: lease, target: target)
            try validateDestination(input, at: nil, allowEpochCache: false)
            // Never vanish on non-AX typing (CapCut, canvas apps, games, custom UIs):
            // 1. Prefer exact AX insertion caret when exposed.
            // 2. Fall back to the last known action point inside the target window.
            // 3. Fall back to the target window center.
            let typingAnchor: CursorAnchor? = cursorForLease(lease).flatMap { _ in
                if let focused = axEngine.focusedCursorAnchor(target: target, scope: scope) {
                    return focused
                }
                if let lastPt = lastCursorPoint(for: lease.leaseId),
                   let lastAnchored = axEngine.cursorAnchor(
                       target: target,
                       point: lastPt,
                       scope: scope,
                       allowInteractiveOverlays: true
                   )
                {
                    return lastAnchored
                }
                return axEngine.cursorAnchor(target: target, point: nil, scope: scope, allowInteractiveOverlays: true)
            }
            let typingPoint = typingAnchor?.point ?? (scope == .desktop ? lastCursorPoint(for: lease.leaseId) : nil)
            presentedAt = await show(typingAnchor, point: typingPoint, revalidateGeometry: false)
            try revalidate()
            try await performKeyboardAction(input: input, action: action)

        case let .wait(_, durationMs):
            let waitAnchor = cursorForLease(lease).flatMap { _ in
                if let lastPt = lastCursorPoint(for: lease.leaseId),
                   let anchored = axEngine.cursorAnchor(target: target, point: lastPt, scope: scope, allowInteractiveOverlays: true)
                {
                    return anchored
                }
                return axEngine.cursorAnchor(target: target, scope: scope, allowInteractiveOverlays: true)
            }
            let waitPoint = waitAnchor?.point ?? (scope == .desktop ? lastCursorPoint(for: lease.leaseId) : nil)
            presentedAt = await show(waitAnchor, point: waitPoint, revalidateGeometry: false)
            try await sleepCheckingLease(lease: lease, durationMs: durationMs)

        case let .axAction(observationId, ref, axOp, value):
            targetRef = ref
            if axOp == .press,
               observations?.menuControl(target: target, observationId: observationId, ref: ref) != nil
            {
                let menuInput = InputDestination(lease: lease, target: target)
                let menuHUDHook = cursorMemoryLock.withLock { hudPassThroughHook }
                axAnchor = try await Self.pressMenu(
                    lease: lease,
                    manager: leaseManager,
                    sharedPointer: sharedPointer,
                    hudPassThrough: menuHUDHook,
                    resolve: {
                        try revalidate()
                        // Still validate the focused document; only a proven menu can
                        // supply the separate on-screen click destination.
                        try validateDestination(menuInput, at: nil, allowEpochCache: false)
                        return try axEngine.menuAnchor(target: target, observationId: observationId, ref: ref)
                    },
                    hover: { anchor in
                        try await glideBeforeEvent(to: anchor.point, anchor: anchor, mode: .pointer)
                        try hudClearance.validate()
                    },
                    post: { [physicalMonitor] event in
                        if event.type != .leftMouseUp { physicalMonitor.noteSyntheticPointerTarget(event.location) }
                        event.post(tap: .cghidEventTap)
                    }
                )
                if let axAnchor {
                    recordCursorLocation(leaseId: lease.leaseId, point: axAnchor.point, anchor: axAnchor)
                }
            } else {
                if cursorForLease(lease) != nil,
                   let preAXAnchor = axEngine.axElementCursorAnchor(target: target, ref: ref, scope: lease.mode == .background ? .app : scope)
                {
                    try await glideBeforeEvent(to: preAXAnchor.point, anchor: preAXAnchor)
                }
                axAnchor = try axEngine.performAXAction(
                    target: target, ref: ref, operation: axOp, value: value,
                    captureAnchor: cursorForLease(lease) != nil, beforeDispatch: revalidate,
                    checkLease: {
                        try Task.checkCancellation()
                        _ = try leaseManager.validateRequest(context)
                    },
                    backgroundPID: lease.backgroundPID, background: lease.mode == .background, scope: scope
                )
                if let axAnchor {
                    recordCursorLocation(leaseId: lease.leaseId, point: axAnchor.point, anchor: axAnchor)
                }
            }

        case let .waitUntil(_, until, match, timeoutMs, region, threshold):
            let waitAnchor = cursorForLease(lease).flatMap { _ in
                if let lastPt = lastCursorPoint(for: lease.leaseId),
                   let anchored = axEngine.cursorAnchor(target: target, point: lastPt, scope: scope, allowInteractiveOverlays: true)
                {
                    return anchored
                }
                return axEngine.cursorAnchor(target: target, scope: scope, allowInteractiveOverlays: true)
            }
            let waitPoint = waitAnchor?.point ?? (scope == .desktop ? lastCursorPoint(for: lease.leaseId) : nil)
            presentedAt = await show(waitAnchor, point: waitPoint, revalidateGeometry: false)
            if let trigger = try await performWaitUntil(
                lease: lease,
                target: target,
                until: until,
                match: match,
                timeoutMs: timeoutMs,
                region: region,
                threshold: threshold,
                includeMenus: includeMenus
            ) {
                extraDetails["visual_trigger"] = .object([
                    "kind": .string(until.rawValue),
                    "matched_seq": .integer(Int(trigger.matchedSeq)),
                    "delta": .double(trigger.delta),
                    "frames_scanned": .integer(trigger.framesScanned),
                    "elapsed_ms": .double(trigger.elapsedMs),
                ])
            }
        }

        let finishRes = try await leaseManager.finishAction(
            context: context, action: action, started: startTime, resolvedPoint: resolvedPoint,
            targetRef: targetRef, settle: settle, extraDetails: extraDetails,
            feedback: { targetRef == nil ? presentedAt : await show(axAnchor, point: axAnchor?.point) },
            settleAction: {
                try await settleAfterAction(
                    lease: lease,
                    target: target,
                    mode: settle,
                    priorSignature: beforeSig,
                    priorMutationSeq: beforeMutationSeq,
                    changeTimeoutSeconds: settleTimeoutSec,
                    includeMenus: includeMenus
                )
            },
            postObservation: {
                returnDiff
                    ? await buildPostDiffObservation(target: target, baseObservationId: action.observationId, includeMenus: includeMenus)
                    : nil
            },
            postScreenshot: { preferredObsId in
                returnScreenshot
                    ? await captureInlineScreenshot(
                        lease: lease,
                        target: target,
                        usedDisplayFrame: usedDisplayFrame,
                        preferredObservationId: preferredObsId
                    )
                    : nil
            }
        )
        return (finishRes.receipt, finishRes.presentedAt, usedDisplayFrame)
    }

    private func resolveInlineDisplayId(lease: LeaseInfo, target: Target) -> String? {
        let probePoint: CGPoint?
        if let last = lastCursorPoint(for: lease.leaseId) {
            probePoint = last
        } else if let bounds = axEngine.findWindowMetadata(target: target)?.bounds {
            probePoint = CGPoint(x: bounds.x + bounds.width * 0.5, y: bounds.y + bounds.height * 0.5)
        } else {
            probePoint = nil
        }
        guard let probePoint else { return nil }
        var count: UInt32 = 0
        guard CGGetActiveDisplayList(0, nil, &count) == .success, count > 0 else { return nil }
        var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
        guard CGGetActiveDisplayList(count, &ids, &count) == .success else { return nil }
        let mainId = CGMainDisplayID()
        if let matched = ids.prefix(Int(count)).first(where: { CGDisplayBounds($0).contains(probePoint) }),
           matched != mainId
        {
            return String(matched)
        }
        return nil
    }

    private func captureInlineScreenshot(
        lease: LeaseInfo,
        target: Target,
        usedDisplayFrame: Bool,
        preferredObservationId: String? = nil
    ) async -> InlineScreenshot? {
        guard lease.mode != .background, canContinue(lease) else { return nil }
        let obsId = preferredObservationId
            ?? "obs_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(16).lowercased())"
        let resolvedDisplayId: String? = (lease.cursorScope == .app)
            ? nil
            : resolveInlineDisplayId(lease: lease, target: target)
        let scopeSpec = Self.inlineScreenshotScope(
            lease: lease,
            target: target,
            displayId: resolvedDisplayId
        )
        guard let captured = try? await captureEngine.captureSingleFrame(
            observationId: obsId,
            target: scopeSpec.captureTarget,
            windowScoped: scopeSpec.windowScoped,
            displayId: resolvedDisplayId,
            maxEdge: Self.inlineScreenshotMaxEdge,
            format: "jpeg",
            jpegQuality: Self.inlineScreenshotJpegQuality,
            includeImageData: true
        ), let b64 = captured.frame.dataB64 else {
            return nil
        }
        let rawShot = InlineScreenshot(
            observationId: obsId,
            frameId: captured.frame.frameId,
            mimeType: captured.frame.mimeType,
            imageBase64: b64,
            width: captured.frame.geometry.modelVisible.width,
            height: captured.frame.geometry.modelVisible.height,
            geometry: captured.frame.geometry,
            windowTitle: captured.windowTitle,
            sha256: captured.frame.sha256
        )
        return resolveInlineScreenshot(
            lease: lease,
            scopeKey: scopeSpec.scopeKey,
            captured: rawShot,
            preferredObservationId: preferredObservationId
        )
    }

    /// Deduplicates an inline screenshot and, when `preferredObservationId` comes from a combined
    /// `return_diff=True` + `return_screenshot=True` call, aliases the cached frame under
    /// `(preferredObservationId, frameId)` so pointer actions referencing the receipt's
    /// `new_observation_id` / `observation_id` never fail with `409 stale_observation` (M3).
    package func resolveInlineScreenshot(
        lease: LeaseInfo,
        scopeKey: String,
        captured rawShot: InlineScreenshot,
        preferredObservationId: String? = nil
    ) -> InlineScreenshot {
        let resolved = screenshotDeduplicator.resolve(
            leaseId: lease.leaseId,
            scopeKey: scopeKey,
            captured: rawShot,
            isFrameStillCached: { prevObs, prevFrame in
                self.captureEngine.lookupFrame(observationId: prevObs, frameId: prevFrame) != nil
            }
        )
        if resolved.unchanged,
           let preferredObsId = preferredObservationId,
           resolved.screenshot.observationId != preferredObsId
        {
            if captureEngine.aliasCachedFrame(
                fromObservationId: resolved.screenshot.observationId,
                frameId: resolved.screenshot.frameId,
                toObservationId: preferredObsId
            ) {
                return InlineScreenshot(
                    observationId: preferredObsId,
                    frameId: resolved.screenshot.frameId,
                    mimeType: resolved.screenshot.mimeType,
                    imageBase64: nil,
                    width: resolved.screenshot.width,
                    height: resolved.screenshot.height,
                    geometry: resolved.screenshot.geometry,
                    windowTitle: resolved.screenshot.windowTitle,
                    sha256: resolved.screenshot.sha256,
                    unchanged: true
                )
            }
            // Prior cached frame was evicted concurrently; fall back to the freshly captured frame
            // already cached under `(rawShot.observationId, rawShot.frameId)`.
            return rawShot
        }
        return resolved.screenshot
    }

    private func canContinue(_ lease: LeaseInfo) -> Bool {
        !Task.isCancelled && leaseManager.isLeaseCurrentlyValid(
            leaseId: lease.leaseId, sessionId: lease.sessionId, requiredMode: lease.mode
        )
    }

    private func buildPostDiffObservation(target: Target, baseObservationId: String?, includeMenus: Bool = false) async -> ObservationResult? {
        let obsId = "obs_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(16).lowercased())"
        // A frame-less action has no base observation to diff against: return a full AX tree
        // so `return_diff` callers still get a fresh observation.
        let mode: ObserveMode = baseObservationId == nil ? .ax : .axDiff
        guard let axRes = try? await axEngine.observeAX(
            target: target,
            observationId: obsId,
            mode: mode,
            baseObservationId: baseObservationId,
            maxDepth: 10,
            lineBudget: 400,
            includeMenus: includeMenus
        ) else {
            return nil
        }
        return ObservationResult(
            observationId: obsId,
            target: target,
            capturedAt: Date().timeIntervalSince1970,
            mode: mode,
            tree: axRes.tree,
            frame: nil,
            windowTitle: axRes.windowTitle,
            secureInput: IsSecureEventInputEnabled()
        )
    }

    // MARK: - Coordinate Resolution

    /// Resolves `(x, y)` in a cached observation frame to native & global desktop logical points.
    /// Accepts full-display `mode="screenshot"` frames (`meta.target == nil`) when
    /// `lease.cursorScope == .desktop`; callers must enforce `PolicyEngine` on the resolved
    /// desktop point before dispatching input.
    ///
    /// When `normalized` is present the fraction path wins: `(u, v)` maps straight into the
    /// captured span's logical `capture_bounds` as a `Double` (no integer rounding, no native
    /// pixel round trip) and the integer `x`/`y` are ignored for resolution but stay on the
    /// action for receipts. Without it, the integer path below is byte-identical to before.
    package func resolveDesktopPoint(
        observationId: String?,
        frameId: String?,
        x: Int,
        y: Int,
        normalized: NormalizedPoint? = nil,
        expectedTarget: Target,
        lease: LeaseInfo
    ) throws -> (nativePoint: PixelPoint, desktopPoint: CGPoint, isDisplayFrame: Bool, clickEvidence: WindowClickEvidence?) {
        guard let frameId else {
            // Direct screen coordinates: top-left display points, no observation/frame needed.
            guard lease.cursorScope == .desktop else {
                throw ComputerAPIError(
                    httpStatus: 409,
                    code: "stale_observation",
                    message: "Frame-less pointer actions use screen coordinates and require a desktop-scoped input lease.",
                    retryable: false
                )
            }
            if let normalized {
                throw ComputerAPIError(
                    httpStatus: 400,
                    code: "invalid_params",
                    message: "Normalized coordinates (\(normalized.u), \(normalized.v)) require a captured frame with logical capture bounds; direct screen actions have none."
                )
            }
            guard let resolved = Self.directScreenPoint(x: x, y: y) else {
                throw ComputerAPIError(
                    httpStatus: 400,
                    code: "out_of_bounds",
                    message: "Screen coordinate (\(x), \(y)) lies outside active displays."
                )
            }
            return (resolved.native, resolved.desktop, true, nil)
        }
        guard let observationId else {
            throw ComputerAPIError(
                httpStatus: 400,
                code: "invalid_params",
                message: "Pointer action with 'frame_id' requires 'observation_id'."
            )
        }
        guard let meta = captureEngine.lookupFrame(observationId: observationId, frameId: frameId) else {
            throw ComputerAPIError(
                httpStatus: 409,
                code: "stale_observation",
                message: "Frame '\(frameId)' for observation '\(observationId)' was not found; capture a fresh observation first.",
                retryable: true
            )
        }
        let isDisplayFrame: Bool
        if let metaTarget = meta.target {
            if metaTarget != expectedTarget {
                throw ComputerAPIError(
                    httpStatus: 409,
                    code: "stale_observation",
                    message: "Frame belongs to a different application or window.",
                    retryable: false
                )
            }
            isDisplayFrame = false
        } else {
            guard lease.cursorScope == .desktop else {
                throw ComputerAPIError(
                    httpStatus: 409,
                    code: "stale_observation",
                    message: "Display-wide screenshot frames require a desktop-scoped lease for pointer actions.",
                    retryable: false
                )
            }
            isDisplayFrame = true
        }
        do {
            if let normalized {
                let desktop = try meta.geometry.modelToDesktopFraction(
                    u: normalized.u,
                    v: normalized.v,
                    captureBounds: meta.captureBounds
                )
                // The integer native pixel is derived only for the compatibility receipt
                // field; the dispatched desktop point keeps the full float precision.
                let nativePt = meta.geometry.normalizedToNativePixel(u: normalized.u, v: normalized.v)
                return (nativePt, CGPoint(x: desktop.x, y: desktop.y), isDisplayFrame, meta.clickEvidence)
            }
            let nativePt = try meta.geometry.modelToNative(x: x, y: y)
            let desktop = try meta.geometry.modelToDesktopLogical(x: x, y: y, captureBounds: meta.captureBounds)
            return (nativePt, CGPoint(x: desktop.x, y: desktop.y), isDisplayFrame, meta.clickEvidence)
        } catch let geoErr as FrameGeometryError {
            let code: String
            if case .invalidNormalizedCoordinate = geoErr {
                code = "invalid_params"
            } else {
                code = "out_of_bounds"
            }
            throw ComputerAPIError(
                httpStatus: 400,
                code: code,
                message: geoErr.localizedDescription
            )
        }
    }

    /// Maps top-left screen coordinates in display points to the containing display's
    /// native pixel space (display scale applied) for receipts and bounds checks.
    static func directScreenPoint(x: Int, y: Int) -> (desktop: CGPoint, native: PixelPoint)? {
        let desktop = CGPoint(x: CGFloat(x), y: CGFloat(y))
        var count: UInt32 = 0
        guard CGGetActiveDisplayList(0, nil, &count) == .success, count > 0 else { return nil }
        var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
        guard CGGetActiveDisplayList(count, &ids, &count) == .success else { return nil }
        for id in ids.prefix(Int(count)) {
            let bounds = CGDisplayBounds(id)
            guard bounds.width > 0, bounds.height > 0, bounds.contains(desktop) else { continue }
            let pxW = max(1, CGDisplayPixelsWide(id))
            let pxH = max(1, CGDisplayPixelsHigh(id))
            let sx = Double(pxW) / Double(bounds.width)
            let sy = Double(pxH) / Double(bounds.height)
            let nx = Int(((Double(x) - Double(bounds.minX)) * sx).rounded())
            let ny = Int(((Double(y) - Double(bounds.minY)) * sy).rounded())
            return (desktop, PixelPoint(x: nx, y: ny))
        }
        return nil
    }

    // MARK: - Normalized Receipt Details

    /// One fraction-resolved target: the `(u, v)` a client addressed and the desktop
    /// logical point it mapped to on the fraction path (full `Double` precision).
    package struct NormalizedReceiptPoint: Sendable {
        package let point: NormalizedPoint
        package let desktop: CGPoint

        package init(_ point: NormalizedPoint, desktop: CGPoint) {
            self.point = point
            self.desktop = desktop
        }
    }

    /// Receipt detail for a single-point action addressed by normalized coordinates:
    /// the raw `(u, v)` plus the fraction-derived desktop logical point `CGEvent` got.
    /// The legacy `mapped_point` integer field is untouched alongside it.
    package static func normalizedReceiptPoint(_ point: NormalizedPoint, desktop: CGPoint) -> JSONValue {
        normalizedReceiptJSON(NormalizedReceiptPoint(point, desktop: desktop))
    }

    private static func normalizedReceiptJSON(_ target: NormalizedReceiptPoint) -> JSONValue {
        .object([
            "u": .double(target.point.u),
            "v": .double(target.point.v),
            "desktop_point": .object([
                "x": .double(Double(target.desktop.x)),
                "y": .double(Double(target.desktop.y)),
            ]),
        ])
    }

    /// Builds `drag_path_receipt`: the legacy integer `start`/`end`/`waypoint_count`/
    /// `steps_executed`/`released` fields exactly as before, plus — only for slots
    /// addressed by normalized coordinates — the fraction-derived desktop points.
    package static func dragPathReceipt(
        start: PixelPoint,
        end: PixelPoint,
        waypointCount: Int,
        stepsExecuted: Int,
        normalizedStart: NormalizedReceiptPoint? = nil,
        normalizedEnd: NormalizedReceiptPoint? = nil,
        normalizedWaypoints: [NormalizedReceiptPoint] = []
    ) -> JSONValue {
        var receipt: [String: JSONValue] = [
            "start": .object(["x": .integer(start.x), "y": .integer(start.y)]),
            "end": .object(["x": .integer(end.x), "y": .integer(end.y)]),
            "waypoint_count": .integer(waypointCount),
            "steps_executed": .integer(stepsExecuted),
            "released": .bool(true),
        ]
        if let normalizedStart {
            receipt["normalized_start"] = normalizedReceiptJSON(normalizedStart)
        }
        if let normalizedEnd {
            receipt["normalized_end"] = normalizedReceiptJSON(normalizedEnd)
        }
        if !normalizedWaypoints.isEmpty {
            receipt["normalized_waypoints"] = .array(normalizedWaypoints.map(normalizedReceiptJSON))
        }
        return .object(receipt)
    }

    // MARK: - Pointer Primitives

    /// Physical menu clicks have no caller-supplied coordinate or AX press fallback.
    /// Pointer motion can switch or dismiss an open menu; revalidate the exact same
    /// observed menu item *again* after hover and before committing mouse down.
    static func pressMenu(
        lease: LeaseInfo,
        manager: LeaseManager,
        sharedPointer: SharedPointerCoordinator? = nil,
        hudPassThrough: HUDPassThroughHook? = nil,
        isolation: isolated (any Actor)? = #isolation,
        resolve: () throws -> CursorAnchor,
        hover: (CursorAnchor) async throws -> Void,
        post: @escaping (CGEvent) -> Void
    ) async throws -> CursorAnchor {
        guard lease.mode == .input, lease.cursorScope == .desktop else {
            throw ComputerAPIError(
                httpStatus: 409,
                code: "menu_requires_foreground_input",
                message: "Application menu clicks require a foreground desktop input lease.",
                retryable: true
            )
        }
        let source = Self.makeSyntheticEventSource()
        let anchor = try resolve()
        guard anchor.menuSurface != nil else {
            throw ComputerAPIError(httpStatus: 409, code: "stale_ref", message: "No visible application menu.", retryable: true)
        }
        func event(_ type: CGEventType) throws -> CGEvent {
            guard let ev = CGEvent(
                mouseEventSource: source,
                mouseType: type,
                mouseCursorPosition: anchor.point,
                mouseButton: .left
            ) else {
                throw ComputerAPIError(httpStatus: 500, code: "event_failed", message: "Failed to synthesize mouse event.")
            }
            ev.flags = []
            ev.setIntegerValueField(.eventSourceUserData, value: PhysicalInputMonitor.syntheticEventTag)
            if type != .mouseMoved { ev.setIntegerValueField(.mouseEventClickState, value: 1) }
            return ev
        }
        let move = try event(.mouseMoved)
        let down = try event(.leftMouseDown)
        let up = try event(.leftMouseUp)
        try Task.checkCancellation()
        let restoreHUD = try hudPassThrough?([anchor.point])
        defer { restoreHUD?() }
        let injectionToken = sharedPointer?.beginInjection(forLease: lease.leaseId)
        defer {
            if let injectionToken {
                sharedPointer?.endInjection(injectionToken)
            }
        }
        try manager.postGlobalInput(lease: lease, post: { post(move) })
        try await hover(anchor)
        guard try resolve() == anchor else {
            throw ComputerAPIError(httpStatus: 409, code: "stale_ref", message: "Menu changed during hover.", retryable: true)
        }
        try Task.checkCancellation()
        let held = try manager.postGlobalInput(lease: lease, post: { post(down) }, release: { post(up) })
        defer { manager.finishInput(held) }
        // Match the ordinary click dwell. Revocation drains held inputs under
        // the same lock; cancellation after down cannot strand the button.
        try? await Task.sleep(nanoseconds: 12_000_000)
        return anchor
    }

    package func performHover(input: InputDestination, at point: CGPoint) throws {
        let restoreHUD = try acquireHUDPassThrough(for: [point], lease: input.lease)
        defer { restoreHUD?() }
        try validateDestination(input, at: point, allowEpochCache: false)
        let source = Self.makeSyntheticEventSource()
        guard let moveEv = CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left) else {
            throw ComputerAPIError(httpStatus: 500, code: "event_failed", message: "Failed to synthesize hover event.")
        }
        try sharedPointer.withInjection(forLease: input.lease.leaseId) {
            try post(moveEv, input: input, at: point, allowEpochCache: true)
        }
    }

    package func performMouseDown(
        input: InputDestination,
        at point: CGPoint,
        button: MouseButton,
        modifiers: [String]
    ) throws {
        let restoreHUD = try acquireHUDPassThrough(for: [point], lease: input.lease)
        defer { restoreHUD?() }
        try validateDestination(input, at: point, allowEpochCache: false)
        let source = Self.makeSyntheticEventSource()
        let modFlags = try modifierFlags(for: modifiers)
        let (downType, upType, cgBtn) = mouseEventTypes(for: button)
        let modEntries = try modifiers.map { ($0, try keyCode(for: $0)) }
        var pushedMods: [UUID] = []
        let injectionToken = sharedPointer.beginInjection(forLease: input.lease.leaseId)
        var transferredToHeld = false
        defer {
            if !transferredToHeld {
                sharedPointer.endInjection(injectionToken)
            }
        }
        do {
            for mod in modEntries {
                guard let down = CGEvent(keyboardEventSource: source, virtualKey: mod.1, keyDown: true),
                      let up = CGEvent(keyboardEventSource: source, virtualKey: mod.1, keyDown: false)
                else {
                    throw ComputerAPIError(httpStatus: 500, code: "event_failed", message: "Failed to synthesize modifier.")
                }
                down.flags = modFlags
                if let id = try post(down, input: input, at: point, keyIdentity: mod.0, release: up, allowEpochCache: true) {
                    pushedMods.append(id)
                }
            }
            if let moveEv = CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: cgBtn) {
                moveEv.flags = modFlags
                try post(moveEv, input: input, at: point, allowEpochCache: true)
            }
            guard let down = CGEvent(mouseEventSource: source, mouseType: downType, mouseCursorPosition: point, mouseButton: cgBtn),
                  let emergencyUp = CGEvent(mouseEventSource: source, mouseType: upType, mouseCursorPosition: point, mouseButton: cgBtn)
            else {
                throw ComputerAPIError(httpStatus: 500, code: "event_failed", message: "Failed to synthesize mouse_down event.")
            }
            down.flags = modFlags
            emergencyUp.flags = modFlags
            let coordinator = sharedPointer
            let leaseId = input.lease.leaseId
            // Register paired mouseUp on LeaseManager capturing `injectionToken` directly (M2)
            // so a concurrent interrupt between `post(down)` and `storeHeldButtonToken` still
            // releases the exact token and balances hide/show cleanly.
            _ = try post(
                down,
                input: input,
                at: point,
                keyIdentity: "mouse:\(button.rawValue)",
                release: emergencyUp,
                onRelease: {
                    coordinator.endInjection(injectionToken)
                },
                allowEpochCache: true
            )
            sharedPointer.storeHeldButtonToken(injectionToken, forLease: leaseId, button: button)
            transferredToHeld = true
        } catch {
            // Roll back any modifiers pushed before `moveEv` or `down` failed.
            pushedMods.reversed().forEach { leaseManager.finishInput($0) }
            throw error
        }
    }

    package func performMouseUp(
        input: InputDestination,
        at point: CGPoint,
        button: MouseButton,
        modifiers: [String]
    ) throws {
        let restoreHUD = try acquireHUDPassThrough(for: [point], lease: input.lease)
        defer { restoreHUD?() }
        try validateDestination(input, at: point, allowEpochCache: false)
        let source = Self.makeSyntheticEventSource()
        let modFlags = try modifierFlags(for: modifiers)
        let (_, upType, cgBtn) = mouseEventTypes(for: button)
        try sharedPointer.withInjection(forLease: input.lease.leaseId) {
            if let moveEv = CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: cgBtn) {
                moveEv.flags = modFlags
                try post(moveEv, input: input, at: point, allowEpochCache: true)
            }
            guard let up = CGEvent(mouseEventSource: source, mouseType: upType, mouseCursorPosition: point, mouseButton: cgBtn) else {
                throw ComputerAPIError(httpStatus: 500, code: "event_failed", message: "Failed to synthesize mouse_up event.")
            }
            up.flags = modFlags
            // Atomically discard the emergency release ONLY after `post(up)` succeeds inside LeaseManager,
            // so a failed or refused `mouse_up` never leaves a held button without emergency release.
            _ = try post(
                up,
                input: input,
                at: point,
                discardKeyIdentity: "mouse:\(button.rawValue)",
                allowEpochCache: true
            )
            for mod in modifiers.reversed() {
                if !leaseManager.releaseHeldKey(leaseId: input.lease.leaseId, keyIdentity: mod) {
                    if let code = try? keyCode(for: mod),
                       let modUp = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false)
                    {
                        _ = try? post(modUp, input: input, at: point, allowEpochCache: true)
                    }
                }
            }
            sharedPointer.releaseHeldButtonToken(forLease: input.lease.leaseId, button: button)
        }
    }

    package func performClick(
        input: InputDestination,
        at point: CGPoint,
        button: MouseButton,
        clickCount: Int,
        modifiers: [String],
        sampleWindow: ((Target) async throws -> CGImage)? = nil
    ) async throws {
        // After the glide a lagging AX tree may still describe the previous
        // row. Only resample an OCR-bearing window when clicking its text.
        // Always run the fresh hit test and lease checks *after* this await.
        if let evidence = input.clickEvidence {
            let labels = evidence.labels.filter { $0.desktop.contains(point) }
            if !labels.isEmpty {
                let image: CGImage
                if let sampleWindow { image = try await sampleWindow(input.target) }
                else { image = try await captureEngine.sampleClickWindow(target: input.target, evidence: evidence) }
                guard labels.allSatisfy({ $0.matches(image) }) else { throw WindowClickEvidence.stale() }
            }
        }
        // ARCH-2: Always run fresh frontmost point hit-testing BEFORE click synthesis
        // (matching `performDrag`), so obscured points never skip destination validation.
        let restoreHUD = try acquireHUDPassThrough(for: [point], lease: input.lease)
        defer { restoreHUD?() }
        try validateDestination(input, at: point, allowEpochCache: false)
        let source = Self.makeSyntheticEventSource()
        let modFlags = try modifierFlags(for: modifiers)
        let (downType, upType, cgBtn) = mouseEventTypes(for: button)
        let modEntries = try modifiers.map { ($0, try keyCode(for: $0)) }

        try await sharedPointer.withInjection(forLease: input.lease.leaseId) {
            let held = try pressModifiers(modEntries, source: source, input: input, at: point)
            defer { held.reversed().forEach { leaseManager.finishInput($0) } }
            if let moveEv = CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: cgBtn) {
                moveEv.flags = modFlags
                try post(moveEv, input: input, at: point, allowEpochCache: true)
            }
            for step in 1...clickCount {
                guard let down = CGEvent(mouseEventSource: source, mouseType: downType, mouseCursorPosition: point, mouseButton: cgBtn),
                      let up = CGEvent(mouseEventSource: source, mouseType: upType, mouseCursorPosition: point, mouseButton: cgBtn)
                else {
                    throw ComputerAPIError(httpStatus: 500, code: "event_failed", message: "Failed to synthesize mouse event.")
                }
                down.setIntegerValueField(.mouseEventClickState, value: Int64(step))
                up.setIntegerValueField(.mouseEventClickState, value: Int64(step))
                down.flags = modFlags
                up.flags = modFlags
                let press = try post(down, input: input, at: point, release: up, allowEpochCache: true)
                do {
                    // Async cooperative sleep instead of blocking POSIX usleep so Swift's pool is never stalled.
                    try await Task.sleep(nanoseconds: 12_000_000)
                } catch {
                    leaseManager.finishInput(press)
                    throw error
                }
                leaseManager.finishInput(press)
                if step < clickCount {
                    try await Task.sleep(nanoseconds: 40_000_000)
                }
            }
        }
    }

    /// Generates smooth evenly-spaced polyline points across `[start, ...waypoints, end]` with
    /// proportional step allocation per segment, always terminating at exact `end`.
    public static func interpolatePolyline(
        start: CGPoint,
        waypoints: [CGPoint],
        end: CGPoint,
        totalSteps: Int
    ) -> [CGPoint] {
        let vertices = [start] + waypoints + [end]
        guard vertices.count >= 2 else { return [end] }
        let clampedSteps = max(vertices.count - 1, totalSteps)

        var segLengths: [Double] = []
        segLengths.reserveCapacity(vertices.count - 1)
        var totalLength = 0.0
        for i in 0..<(vertices.count - 1) {
            let dx = Double(vertices[i + 1].x - vertices[i].x)
            let dy = Double(vertices[i + 1].y - vertices[i].y)
            let len = hypot(dx, dy)
            segLengths.append(len)
            totalLength += len
        }

        // Allocate proportional steps per segment (at least 1 per segment so every waypoint is visited).
        let segCount = vertices.count - 1
        var segSteps = Array(repeating: 1, count: segCount)
        let remaining = max(0, clampedSteps - segCount)
        if remaining > 0 {
            if totalLength > 0.001 {
                for i in 0..<segCount {
                    let extra = Int((Double(remaining) * (segLengths[i] / totalLength)).rounded(.down))
                    segSteps[i] += extra
                }
            } else {
                let per = remaining / segCount
                for i in 0..<segCount { segSteps[i] += per }
            }
            let assigned = segSteps.reduce(0, +)
            var leftover = clampedSteps - assigned
            var idx = 0
            while leftover > 0 {
                segSteps[idx % segCount] += 1
                leftover -= 1
                idx += 1
            }
        }

        var points: [CGPoint] = []
        points.reserveCapacity(clampedSteps)
        for seg in 0..<segCount {
            let a = vertices[seg]
            let b = vertices[seg + 1]
            let count = segSteps[seg]
            for step in 1...count {
                let t = CGFloat(step) / CGFloat(count)
                points.append(CGPoint(
                    x: a.x + (b.x - a.x) * t,
                    y: a.y + (b.y - a.y) * t
                ))
            }
        }
        if points.last != end {
            points.append(end)
        }
        return points
    }

    @discardableResult
    package func performDrag(
        input: InputDestination,
        label: String,
        from start: CGPoint,
        waypoints: [CGPoint],
        to end: CGPoint,
        button: MouseButton,
        durationMs: Int,
        modifiers: [String]
    ) async throws -> Int {
        let source = Self.makeSyntheticEventSource()
        let modFlags = try modifierFlags(for: modifiers)
        let modEntries = try modifiers.map { ($0, try keyCode(for: $0)) }
        let (downType, upType, cgBtn) = mouseEventTypes(for: button)
        let lease = input.lease
        let target = input.target
        let scope = lease.cursorScope
        let dragType: CGEventType
        switch button {
        case .left: dragType = .leftMouseDragged
        case .right: dragType = .rightMouseDragged
        case .middle: dragType = .otherMouseDragged
        }

        let (requestedSteps, stepNs) = Self.computeDragSchedule(
            durationMs: durationMs,
            waypointCount: waypoints.count
        )
        let samples = Self.interpolatePolyline(start: start, waypoints: waypoints, end: end, totalSteps: requestedSteps)

        // Reserve the complete path once. The same unobstructed, interactive
        // Pill position must survive the whole gesture, including long drags.
        let restoreHUD = try acquireHUDPassThrough(for: [start] + samples, lease: lease)
        defer { restoreHUD?() }

        // Pre-validate start, every waypoint, and end with `allowEpochCache: false` BEFORE
        // pressing the mouse button down so display-wide or fast/instant drags into a denied or
        // occluded window are rejected cleanly before any pointer event fires.
        try validateDestination(input, at: start, allowEpochCache: false)
        for wp in waypoints {
            try validateDestination(input, at: wp, allowEpochCache: false)
        }
        try validateDestination(input, at: end, allowEpochCache: false)
        let leaseOverlay = cursorForLease(lease)
        let initialAnchor: CursorAnchor? = leaseOverlay.flatMap { _ in
            if input.allowDisplayWideDispatch {
                if case let .valid(anchor, _) = axEngine.diagnoseDisplayPointDestination(at: start) {
                    return anchor
                }
                return nil
            }
            return axEngine.cursorAnchor(target: target, point: start, scope: scope, allowInteractiveOverlays: true)
        }
        if let overlay = leaseOverlay {
            // Same pacing as `glideBeforeEvent`: the overlay glides from its last painted
            // point, or snaps, and the wait is the travel it actually committed.
            recordCursorLocation(leaseId: lease.leaseId, point: start, anchor: initialAnchor)
            await showCursor(
                mode: .dragOpen,
                anchor: initialAnchor,
                point: start,
                label: label,
                target: target,
                lease: lease,
                revalidateGeometry: false
            )
            try await waitForGlideArrival(overlay: overlay, lease: lease)
        }
        try Task.checkCancellation()
        _ = try leaseManager.validate(leaseId: lease.leaseId, sessionId: lease.sessionId, requiredMode: .input)

        return try await sharedPointer.withInjection(forLease: lease.leaseId) {
            let held = try pressModifiers(modEntries, source: source, input: input, at: start)
            defer { held.reversed().forEach { leaseManager.finishInput($0) } }
            if let move = CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: start, mouseButton: cgBtn) {
                move.flags = modFlags
                try post(move, input: input, at: start, allowEpochCache: true)
            }
            guard let down = CGEvent(mouseEventSource: source, mouseType: downType, mouseCursorPosition: start, mouseButton: cgBtn),
                  let up = CGEvent(mouseEventSource: source, mouseType: upType, mouseCursorPosition: start, mouseButton: cgBtn) else {
                throw ComputerAPIError(httpStatus: 500, code: "event_failed", message: "Failed to synthesize drag events.")
            }
            down.flags = modFlags
            let press = try post(down, input: input, at: start, release: up, allowEpochCache: true)
            defer { leaseManager.finishInput(press) }

            // While the button is down, sample the actual path without waiting for rendering,
            // throttling cursor updates to <=60 Hz and reusing the epoch-validated window anchor.
            var lastCursorEmitUptime: Double = 0
            func showDrag(at point: CGPoint, force: Bool = false) {
                guard cursorForLease(lease) != nil else { return }
                let now = ProcessInfo.processInfo.systemUptime
                if !force && (now - lastCursorEmitUptime) < (1.0 / 60.0) { return }
                lastCursorEmitUptime = now
                recordCursorLocation(leaseId: lease.leaseId, point: point, anchor: initialAnchor)
                let visible: CursorAnchor?
                if input.allowDisplayWideDispatch {
                    visible = initialAnchor.map { CursorAnchor(point: point, window: $0.window) }
                } else if let base = initialAnchor,
                          focusEpoch.validSnapshot(leaseId: lease.leaseId, target: target, at: (Double(point.x), Double(point.y))) != nil
                {
                    visible = axEngine.cursorAnchor(target: target, point: point, windowBounds: base.window.bounds, scope: scope, allowInteractiveOverlays: true)
                } else {
                    visible = axEngine.cursorAnchor(target: target, point: point, scope: scope, allowInteractiveOverlays: true)
                }
                emitCursor(mode: .dragClosed, anchor: visible, point: point, label: label, target: target, lease: lease)
            }
            showDrag(at: start, force: true)

            var stepsExecuted = 0
            for pt in samples {
                // Re-check cancellation and lease on EVERY drag sample so long drags
                // yield immediately on user interrupt or stop!
                try Task.checkCancellation()
                _ = try leaseManager.validate(leaseId: lease.leaseId, sessionId: lease.sessionId, requiredMode: .input)
                if let dragEv = CGEvent(mouseEventSource: source, mouseType: dragType, mouseCursorPosition: pt, mouseButton: cgBtn) {
                    dragEv.flags = modFlags
                    // Update the paired up under the same lock as the sample; an
                    // interruption must release at the last accepted position.
                    // Never skip destination validation via epoch cache on display-wide or 0ms drags.
                    try post(
                        dragEv,
                        input: input,
                        at: pt,
                        dragRelease: up,
                        allowEpochCache: !input.allowDisplayWideDispatch && durationMs > 0
                    )
                    stepsExecuted += 1
                    showDrag(at: pt)
                }
                if stepNs > 100_000_000 {
                    // Slice long per-step drag sleeps through `sleepCheckingLease` so physical user
                    // interrupts or lease revocations abort within <= 100 ms.
                    try await sleepCheckingLease(lease: lease, durationNs: stepNs)
                } else if stepNs > 0 {
                    try await Task.sleep(nanoseconds: stepNs)
                }
            }
            // Re-validate lease AFTER the final drag sleep so interrupting or releasing the lease
            // during the last step NEVER resurrects the cursor with `.pointer`!
            _ = try leaseManager.validate(leaseId: lease.leaseId, sessionId: lease.sessionId, requiredMode: .input)
            return stepsExecuted
        }
    }

    // MARK: - Agent Cursor Overlay

    /// When a menu click receipt's `menuSurface` has already closed (`anchor?.menuSurface != nil`
    /// and `visibleAnchor == nil`), drop the coordinate to `nil` so the overlay falls back cleanly
    /// to an unanchored status chip rather than painting a ghost click ripple over underlying
    /// content behind the closed menu. Non-menu desktop actions retain `fallbackPoint`.
    package static func resolvedMenuReceiptPoint(
        anchor: CursorAnchor?,
        visibleAnchor: CursorAnchor?,
        fallbackPoint: CGPoint?
    ) -> CGPoint? {
        if anchor?.menuSurface != nil && visibleAnchor == nil {
            return nil
        }
        return fallbackPoint ?? visibleAnchor?.point
    }

    /// Enter the renderer on main before acknowledging the action. Otherwise an immediate
    /// explicit release (or the next batch step) can invalidate a still-queued presentation.
    @MainActor
    @discardableResult
    func showCursor(
        mode: CursorMode,
        anchor: CursorAnchor?,
        point: CGPoint? = nil,
        label: String,
        target: Target,
        lease: LeaseInfo,
        secondaryClick: Bool = false,
        rippleCount: Int = 1,
        revalidateGeometry: Bool = true
    ) -> TimeInterval? {
        guard cursorForLease(lease) != nil, canContinue(lease) else { return nil }
        let scope = lease.cursorScope
        let effectivePoint = point ?? anchor?.point
        // Post-action revalidation: NEVER discard cursor visibility merely because a click
        // opened a sheet/popover/context menu or moved/resized the target window. Only suppress
        // if the lease was interrupted/revoked (checked above) or the target app terminated
        // (for non-display-wide app-scoped actions).
        let visibleAnchor: CursorAnchor?
        if revalidateGeometry {
            if let candidate = anchor, candidate.menuSurface != nil {
                visibleAnchor = (lease.mode == .input && scope == .desktop && AccessibilityEngine.isCursorAnchorVisible(candidate))
                    ? candidate
                    : nil
            } else if scope == .desktop {
                if let pt = effectivePoint {
                    visibleAnchor = axEngine.cursorAnchor(
                        target: target,
                        point: pt,
                        scope: .desktop,
                        allowInteractiveOverlays: true
                    ) ?? anchor
                } else {
                    visibleAnchor = anchor
                }
            } else {
                guard axEngine.runningAppPID(target: target) != nil else { return nil }
                if let candidate = anchor {
                    visibleAnchor = axEngine.cursorAnchor(
                        target: target,
                        point: candidate.point,
                        scope: .app,
                        allowInteractiveOverlays: true
                    ) ?? candidate
                } else {
                    visibleAnchor = nil
                }
            }
        } else {
            visibleAnchor = anchor
        }
        let emitPoint = Self.resolvedMenuReceiptPoint(
            anchor: anchor,
            visibleAnchor: visibleAnchor,
            fallbackPoint: effectivePoint
        )
        return emitCursor(
            mode: mode,
            anchor: visibleAnchor,
            point: emitPoint,
            label: label,
            target: target,
            lease: lease,
            secondaryClick: secondaryClick,
            rippleCount: rippleCount
        )
    }

    @discardableResult
    private func emitCursor(
        mode: CursorMode,
        anchor: CursorAnchor?,
        point: CGPoint? = nil,
        label: String,
        target: Target,
        lease: LeaseInfo,
        secondaryClick: Bool = false,
        rippleCount: Int = 1
    ) -> TimeInterval? {
        guard let cursorOverlay = cursorForLease(lease), canContinue(lease) else { return nil }
        let isClick = mode == .click || mode == .doubleClick
        let scope = lease.cursorScope
        let effectivePoint = point ?? anchor?.point
        // Prepare the public fallback once, never resolve app names in the frame loop.
        let status = scope == .desktop && (effectivePoint == nil || isClick) ? axEngine.appScopedIntent(target: target, label: label) : label
        let click = isClick ? anchor.map { CursorClickTarget(anchor: $0, status: status) } : nil
        let remainingMs = max(
            AgentCursorOverlay.defaultTTLMs,
            min(AgentCursorOverlay.activeLeaseThinkingTTLMs, Int((lease.expiresAt - Date().timeIntervalSince1970) * 1000))
        )
        let emitted = LeaseBoundCursorEmitter.emitIfLeaseValid(
            leaseManager: leaseManager, lease: lease, requiredMode: lease.mode
        ) { leaseGuard in
            cursorOverlay.showAction(
                mode: mode,
                at: effectivePoint,
                label: effectivePoint == nil ? status : label,
                ttlMs: remainingMs,
                click: click,
                scope: scope,
                target: target,
                anchor: anchor,
                secondaryClick: secondaryClick,
                rippleCount: rippleCount,
                leaseGuard: leaseGuard
            )
        }
        return emitted ? ProcessInfo.processInfo.systemUptime : nil
    }

    package func performScroll(
        input: InputDestination,
        at point: CGPoint,
        deltaX: Int,
        deltaY: Int,
        modifiers: [String]
    ) throws {
        // ARCH-2: Always run fresh frontmost point hit-testing BEFORE scroll synthesis
        // (matching `performDrag`), so obscured points never skip destination validation.
        let restoreHUD = try acquireHUDPassThrough(for: [point], lease: input.lease)
        defer { restoreHUD?() }
        try validateDestination(input, at: point, allowEpochCache: false)
        let source = Self.makeSyntheticEventSource()
        let modFlags = try modifierFlags(for: modifiers)
        let modEntries = try modifiers.map { ($0, try keyCode(for: $0)) }
        try sharedPointer.withInjection(forLease: input.lease.leaseId) {
            let held = try pressModifiers(modEntries, source: source, input: input, at: point)
            defer { held.reversed().forEach { leaseManager.finishInput($0) } }
            if let move = CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left) {
                move.flags = modFlags
                try post(move, input: input, at: point, allowEpochCache: true)
            }
            // Contract: delta_y > 0 scrolls UP, delta_x > 0 scrolls RIGHT.
            // CGEventCreateScrollWheelEvent2 with .line units uses positive wheel1 = up,
            // and negative wheel2 = right (positive wheel2 = left on macOS Quartz).
            guard let scroll = CGEvent(
                scrollWheelEvent2Source: source,
                units: .line,
                wheelCount: 2,
                wheel1: Int32(deltaY),
                wheel2: Int32(-deltaX),
                wheel3: 0
            ) else {
                throw ComputerAPIError(httpStatus: 500, code: "event_failed", message: "Failed to create scroll wheel event.")
            }
            scroll.location = point
            scroll.flags = modFlags
            try post(scroll, input: input, at: point, allowEpochCache: true)
        }
    }

    // MARK: - Keyboard Primitives

    /// Splits a typed string into ordered segments isolating focus-changing control keys
    /// (`\t`, `\n`, `\r`) so `performType` can invalidate `focusEpoch` and force an
    /// uncached destination/policy revalidation before any subsequent
    /// characters (e.g. `"user\tsecret"` moving focus into an `AXSecureTextField`).
    public enum TypeSegment: Equatable, Sendable {
        case text([UniChar])
        case tab
        case returnKey
    }

    /// PeriodSubstitutionGuard: keeps consecutive ASCII spaces (`0x0020`, e.g. `"  "`)
    /// together inside one atomic Unicode `CGEvent` chunk (up to macOS's 20-UTF-16 limit)
    /// so macOS `NSAutomaticPeriodSubstitutionEnabled` never mangles double spaces into `". "`
    /// across chunk boundaries while preserving fast Unicode typing and surrogate pairs.
    public static func splitTypeSegments(for text: String) -> [TypeSegment] {
        let utf16 = Array(text.utf16)
        var segments: [TypeSegment] = []
        var idx = 0
        let normalChunkLimit = 8
        let atomicSpaceRunLimit = 20
        while idx < utf16.count {
            let unit = utf16[idx]
            if unit == 0x000A || unit == 0x000D {
                segments.append(.returnKey)
                idx += 1
            } else if unit == 0x0009 {
                segments.append(.tab)
                idx += 1
            } else if unit == 0x0020, idx + 1 < utf16.count, utf16[idx + 1] == 0x0020 {
                // Consecutive space run: emit atomically so macOS never treats two back-to-back
                // separate space events as a double-space period substitution.
                var spaces: [UniChar] = []
                while idx < utf16.count && utf16[idx] == 0x0020 && spaces.count < atomicSpaceRunLimit {
                    spaces.append(0x0020)
                    idx += 1
                }
                segments.append(.text(spaces))
            } else {
                var chunk: [UniChar] = []
                chunk.reserveCapacity(normalChunkLimit)
                while idx < utf16.count && chunk.count < normalChunkLimit {
                    let u = utf16[idx]
                    if u == 0x000A || u == 0x000D || u == 0x0009 { break }
                    // Do not split a run of consecutive spaces across two separate CGEvent chunks.
                    if u == 0x0020, idx + 1 < utf16.count, utf16[idx + 1] == 0x0020 {
                        if !chunk.isEmpty { break }
                    }
                    if (0xD800...0xDBFF).contains(u), idx + 1 < utf16.count {
                        // Never split a surrogate pair across chunks.
                        if chunk.count + 2 > normalChunkLimit && !chunk.isEmpty { break }
                        chunk.append(u)
                        chunk.append(utf16[idx + 1])
                        idx += 2
                    } else {
                        chunk.append(u)
                        idx += 1
                    }
                }
                if !chunk.isEmpty {
                    segments.append(.text(chunk))
                }
            }
        }
        return segments
    }

    // MARK: - Secure Input Borrow

    /// Runs one keyboard-class action (`type`, `key`, `paste_text`) behind a Secure Input focus
    /// borrow. While `IsSecureEventInputEnabled()` is true the held key takes keyboard focus in
    /// the secure-input context and payload events are posted straight to that destination PID;
    /// the key is always released, and any failure surfaces immediately as `secure_input_active`.
    private func withSecureInputFocus<T>(_ body: () async throws -> T) async throws -> T {
        let held = try await secureInputFocus.acquire()
        let previous = borrowedKeyboardDestination.current
        borrowedKeyboardDestination.current = held.destinationPID
        defer {
            borrowedKeyboardDestination.current = previous
            try? held.release()
        }
        return try await body()
    }

    /// Dispatches a keyboard-class action with the Secure Input borrow; other actions are ignored.
    package func performKeyboardAction(input: InputDestination, action: ComputerAction) async throws {
        switch action {
        case let .type(_, text):
            try await withSecureInputFocus { try await performType(input: input, text: text) }
        case let .key(_, keys, phase):
            try await withSecureInputFocus { try await performKey(input: input, keys: keys, phase: phase) }
        case let .pasteText(_, text, keys, _):
            try await withSecureInputFocus { try await performPasteText(input: input, text: text, keys: keys) }
        default:
            break
        }
    }

    private func performType(input: InputDestination, text: String) async throws {
        let source = Self.makeSyntheticEventSource()
        let segments = Self.splitTypeSegments(for: text)

        // Batch safe Unicode BMP/surrogate runs (up to 8 UTF-16 code units per CGEvent) while
        // re-verifying leaseManager.validate + focusEpoch on EVERY event,
        // refreshing full AX secure-field checks every 16 characters, and IMMEDIATELY invalidating
        // `focusEpoch` + forcing `allowEpochCache: false` after every `\t`, `\n`, or `\r` (ARCH-2)!
        var charsProcessed = 0
        var charsSinceFullCheck = 0
        var forceNextFullCheck = false
        for segment in segments {
            let forceFullCheck = forceNextFullCheck || (charsSinceFullCheck >= 16)
            if forceFullCheck {
                charsSinceFullCheck = 0
                forceNextFullCheck = false
            }

            switch segment {
            case .returnKey:
                try await postKeyPress(
                    input: input,
                    keyCode: CGKeyCode(kVK_Return),
                    keyIdentity: "enter",
                    flags: [],
                    source: source,
                    allowEpochCache: !forceFullCheck
                )
                focusEpoch.invalidate()
                forceNextFullCheck = true
                charsSinceFullCheck = 0
                charsProcessed += 1
            case .tab:
                try await postKeyPress(
                    input: input,
                    keyCode: CGKeyCode(kVK_Tab),
                    keyIdentity: "tab",
                    flags: [],
                    source: source,
                    allowEpochCache: !forceFullCheck
                )
                focusEpoch.invalidate()
                forceNextFullCheck = true
                charsSinceFullCheck = 0
                charsProcessed += 1
            case let .text(chunk):
                guard let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true),
                      let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false)
                else {
                    throw ComputerAPIError(httpStatus: 500, code: "event_failed", message: "Failed to create Unicode keyboard event.")
                }
                chunk.withUnsafeBufferPointer { buf in
                    if let ptr = buf.baseAddress {
                        down.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: ptr)
                        up.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: ptr)
                    }
                }
                let press = try post(down, input: input, release: up, allowEpochCache: !forceFullCheck)
                leaseManager.finishInput(press)
                charsSinceFullCheck += chunk.count
                charsProcessed += chunk.count
            }
            if charsProcessed > 0 && (charsProcessed % 32 == 0) {
                try await Task.sleep(nanoseconds: 2_000_000)
            }
        }
    }

    private func performKey(input: InputDestination, keys: [String], phase: KeyPhase) async throws {
        let source = Self.makeSyntheticEventSource()
        var modEntries: [(identity: String, code: CGKeyCode)] = []
        var nonModEntries: [(identity: String, code: CGKeyCode, needsShift: Bool)] = []
        var flags: CGEventFlags = []

        for raw in keys {
            let lower = raw.lowercased()
            if let flag = Self.modifierFlagMap[lower], let code = Self.canonicalKeyCodeMap[lower] {
                flags.insert(flag)
                modEntries.append((lower, code))
            } else {
                let (code, needsShift) = try Self.resolveMacOSKeyCode(for: raw)
                if needsShift { flags.insert(.maskShift) }
                nonModEntries.append((lower, code, needsShift))
            }
        }

        switch phase {
        case .press:
            // Simultaneous chord: press all modifiers, press ALL non-modifiers down in order,
            // hold briefly asynchronously, then release non-modifiers LIFO and modifiers LIFO.
            let heldMods = try pressModifiers(modEntries, flags: flags, source: source, input: input)
            defer { heldMods.reversed().forEach { leaseManager.finishInput($0) } }

            var heldNonMods: [UUID] = []
            defer { heldNonMods.reversed().forEach { leaseManager.finishInput($0) } }

            for item in nonModEntries {
                guard let down = CGEvent(keyboardEventSource: source, virtualKey: item.code, keyDown: true),
                      let up = CGEvent(keyboardEventSource: source, virtualKey: item.code, keyDown: false)
                else {
                    throw ComputerAPIError(httpStatus: 500, code: "event_failed", message: "Failed to synthesize keyboard event.")
                }
                down.flags = flags
                up.flags = flags
                if let id = try post(down, input: input, keyIdentity: item.identity, release: up, allowEpochCache: true) {
                    heldNonMods.append(id)
                }
            }
            if !nonModEntries.isEmpty || !modEntries.isEmpty {
                try await Task.sleep(nanoseconds: 4_000_000)
            }

        case .down:
            // Register each held key by canonical identity on LeaseManager so lease release,
            // expiry, cancel, physical-input yield, or error releases all held keys in LIFO order.
            for mod in modEntries {
                guard let down = CGEvent(keyboardEventSource: source, virtualKey: mod.code, keyDown: true),
                      let up = CGEvent(keyboardEventSource: source, virtualKey: mod.code, keyDown: false)
                else {
                    throw ComputerAPIError(httpStatus: 500, code: "event_failed", message: "Failed to synthesize modifier down.")
                }
                down.flags = flags
                _ = try post(down, input: input, keyIdentity: mod.identity, release: up, allowEpochCache: true)
            }
            for item in nonModEntries {
                guard let down = CGEvent(keyboardEventSource: source, virtualKey: item.code, keyDown: true),
                      let up = CGEvent(keyboardEventSource: source, virtualKey: item.code, keyDown: false)
                else {
                    throw ComputerAPIError(httpStatus: 500, code: "event_failed", message: "Failed to synthesize key down.")
                }
                down.flags = flags
                up.flags = flags
                _ = try post(down, input: input, keyIdentity: item.identity, release: up, allowEpochCache: true)
            }

        case .up:
            // Release in reverse order (non-modifiers first, then modifiers) using tracked LIFO
            // entries on LeaseManager when present, falling back to a safe tagged keyUp.
            for item in nonModEntries.reversed() {
                if !leaseManager.releaseHeldKey(leaseId: input.lease.leaseId, keyIdentity: item.identity) {
                    if let up = CGEvent(keyboardEventSource: source, virtualKey: item.code, keyDown: false) {
                        up.flags = flags
                        _ = try post(up, input: input, allowEpochCache: true)
                    }
                }
            }
            for mod in modEntries.reversed() {
                if !leaseManager.releaseHeldKey(leaseId: input.lease.leaseId, keyIdentity: mod.identity) {
                    if let up = CGEvent(keyboardEventSource: source, virtualKey: mod.code, keyDown: false) {
                        _ = try post(up, input: input, allowEpochCache: true)
                    }
                }
            }
        }
    }

    /// Lossless snapshot of an `NSPasteboard`'s items/types so `paste_text` restores the
    /// operator's original clipboard after the target app reads the pasted text (unless
    /// another process modified the pasteboard in the meantime).
    public struct PasteboardSnapshot: Sendable {
        public let items: [[(typeRawValue: String, data: Data)]]

        @MainActor
        public static func capture(from pasteboard: NSPasteboard) -> PasteboardSnapshot {
            let captured: [[(String, Data)]] = (pasteboard.pasteboardItems ?? []).compactMap { item in
                let pairs: [(String, Data)] = item.types.compactMap { type in
                    guard let data = item.data(forType: type) else { return nil }
                    return (type.rawValue, data)
                }
                return pairs.isEmpty ? nil : pairs
            }
            return PasteboardSnapshot(items: captured)
        }

        @MainActor
        @discardableResult
        public func restore(to pasteboard: NSPasteboard, expectedChangeCount: Int) -> Bool {
            guard pasteboard.changeCount == expectedChangeCount else {
                return false
            }
            pasteboard.clearContents()
            guard !items.isEmpty else { return true }
            let restoredItems: [NSPasteboardItem] = items.map { pairs in
                let pbItem = NSPasteboardItem()
                for (rawType, data) in pairs {
                    pbItem.setData(data, forType: NSPasteboard.PasteboardType(rawType))
                }
                return pbItem
            }
            return pasteboard.writeObjects(restoredItems)
        }
    }

    /// Grace window after dispatching Cmd+V before restoring the user's prior clipboard,
    /// giving heavy apps under CPU load plenty of time to read the pasteboard asynchronously.
    package static let pasteboardRestoreGraceMs: Int = 200

    private func performPasteText(input: InputDestination, text: String, keys: [String]) async throws {
        // Snapshot the user's current clipboard, write text, dispatch Cmd+V, wait briefly
        // for the target app to read the pasteboard, then restore the user's original
        // clipboard contents if nothing else overwrote it in the meantime.
        let (snapshot, writtenChangeCount): (PasteboardSnapshot, Int) = try await MainActor.run {
            try validateDestination(input, at: nil, allowEpochCache: false)
            let pb = NSPasteboard.general
            let snap = PasteboardSnapshot.capture(from: pb)
            pb.clearContents()
            pb.setString(text, forType: .string)
            return (snap, pb.changeCount)
        }
        do {
            try await performKey(input: input, keys: keys, phase: .press)
            try? await Task.sleep(nanoseconds: UInt64(Self.pasteboardRestoreGraceMs) * 1_000_000)
            await MainActor.run {
                _ = snapshot.restore(to: NSPasteboard.general, expectedChangeCount: writtenChangeCount)
            }
        } catch {
            await MainActor.run {
                _ = snapshot.restore(to: NSPasteboard.general, expectedChangeCount: writtenChangeCount)
            }
            throw error
        }
    }

    // MARK: - Wait & WaitUntil & Settle

    /// Milliseconds an input event waits for the visible glide that announces it: the time
    /// left until the landing the overlay actually committed, one display frame short of
    /// arrival, so the OS event lands as the cursor reaches its target and the arrival
    /// receipt (which starts on arrival) follows immediately. A snap commits no landing
    /// (no painted point in this window, a path its plane rejects, Reduce Motion, headless)
    /// and waits nothing; a mid-flight retarget waits its own remaining travel.
    package static func preEventGlideWaitMs(
        until landing: TimeInterval?,
        now: TimeInterval = ProcessInfo.processInfo.systemUptime
    ) -> Int {
        guard let landing else { return 0 }
        let wait = CursorMotion.preEventWait(forTravel: landing - now)
        guard wait > 0 else { return 0 }
        return Int((wait * 1000).rounded(.up))
    }

    /// Holds the OS input event until the glide the overlay just committed has (nearly)
    /// landed: the overlay reports the landing of the motion it actually paints (its last
    /// painted point to the target, carried velocity included, or nil when it snapped), so
    /// the wait can never be charged for a glide that never happens.
    private func waitForGlideArrival(overlay: AgentCursorOverlay, lease: LeaseInfo) async throws {
        let waitMs = Self.preEventGlideWaitMs(until: overlay.committedGlideLanding)
        guard waitMs > 0 else { return }
        try await sleepCheckingLease(lease: lease, durationMs: waitMs)
    }

    private func sleepCheckingLease(lease: LeaseInfo, durationMs: Int) async throws {
        guard durationMs > 0 else { return }
        let (ns, overflow) = UInt64(durationMs).multipliedReportingOverflow(by: 1_000_000)
        try await sleepCheckingLease(lease: lease, durationNs: overflow ? UInt64.max : ns)
    }

    package func sleepCheckingLease(
        lease: LeaseInfo,
        durationNs: UInt64
    ) async throws {
        let maxSliceNs: UInt64 = 100_000_000 // 100 ms interruptibility cap
        var remainingNs = durationNs
        while remainingNs > 0 {
            try Task.checkCancellation()
            _ = try leaseManager.validateLease(leaseId: lease.leaseId, sessionId: lease.sessionId, requiredMode: lease.mode)
            let slice = min(remainingNs, maxSliceNs)
            try await Task.sleep(nanoseconds: slice)
            remainingNs &-= slice
        }
    }

    private func performWaitUntil(
        lease: LeaseInfo,
        target: Target,
        until: WaitUntilCondition,
        match: String?,
        timeoutMs: Int,
        region: Rect?,
        threshold: Double?,
        includeMenus: Bool = false
    ) async throws -> VisualTriggerOutcome? {
        _ = try leaseManager.validateLease(leaseId: lease.leaseId, sessionId: lease.sessionId, requiredMode: lease.mode)

        if until == .visualChange || until == .motionStop {
            let outcome = try await captureEngine.waitForVisualTrigger(
                kind: until,
                target: target,
                region: region,
                threshold: threshold,
                timeoutMs: timeoutMs,
                shouldContinue: { [weak self] in
                    guard let self else { return false }
                    return self.canContinue(lease)
                }
            )
            _ = try leaseManager.validateLease(leaseId: lease.leaseId, sessionId: lease.sessionId, requiredMode: lease.mode)
            guard outcome.matched else {
                throw ComputerAPIError(
                    httpStatus: 408,
                    code: "wait_timeout",
                    message: "Visual condition '\(until.rawValue)' did not trigger within \(timeoutMs)ms.",
                    retryable: true
                )
            }
            return outcome
        }

        let deadline = Date().addingTimeInterval(Double(timeoutMs) / 1000.0)
        let baselineSig = until == .axChange ? axEngine.currentTreeSignature(for: target, includeMenus: includeMenus) : nil

        while Date() < deadline {
            _ = try leaseManager.validateLease(leaseId: lease.leaseId, sessionId: lease.sessionId, requiredMode: lease.mode)
            if axEngine.checkWaitCondition(
                target: target,
                until: until,
                match: match,
                baselineSignature: baselineSig,
                includeMenus: includeMenus
            ) {
                return nil
            }
            try await Task.sleep(nanoseconds: 50_000_000)
        }

        throw ComputerAPIError(
            httpStatus: 408,
            code: "wait_timeout",
            message: "Condition '\(until.rawValue)' did not become true within \(timeoutMs)ms.",
            retryable: true
        )
    }

    private func settleAfterAction(
        lease: LeaseInfo,
        target: Target,
        mode: SettleMode,
        priorSignature: String?,
        priorMutationSeq: UInt64,
        changeTimeoutSeconds: TimeInterval = 0.18,
        includeMenus: Bool = false
    ) async throws -> Bool {
        switch mode {
        case .none:
            return false
        case .change:
            guard changeTimeoutSeconds > 0, let priorSignature else { return false }
            let deadline = Date().addingTimeInterval(changeTimeoutSeconds)
            var lastSeenSeq = priorMutationSeq
            while Date() < deadline {
                _ = try leaseManager.validate(leaseId: lease.leaseId, sessionId: lease.sessionId, requiredMode: lease.mode)
                let current = axEngine.currentTreeSignature(for: target, includeMenus: includeMenus)
                if let current, current != priorSignature { return true }
                guard Date() < deadline else { break }
                let remainingMs = max(1, Int(deadline.timeIntervalSinceNow * 1000.0))
                let sliceMs = min(50, remainingMs)
                // Wake in <5 ms when AXObserver notifies a tree mutation on the target app,
                // instead of sleeping a full 50 ms every iteration.
                let expectedSeq = lastSeenSeq
                let mutated = await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
                    DispatchQueue.global(qos: .userInteractive).async { [axEngine] in
                        let hit = axEngine.waitForAXMutation(afterSeq: expectedSeq, timeoutMs: sliceMs)
                        continuation.resume(returning: hit)
                    }
                }
                if mutated {
                    lastSeenSeq = axEngine.currentAXMutationSeq()
                }
            }
            return false
        case .idle:
            // Wait up to 1.5s until two consecutive 120ms samples have identical AX tree signatures.
            let deadline = Date().addingTimeInterval(1.5)
            var last = axEngine.currentTreeSignature(for: target, includeMenus: includeMenus)
            while Date() < deadline {
                try await Task.sleep(nanoseconds: 120_000_000)
                _ = try leaseManager.validate(leaseId: lease.leaseId, sessionId: lease.sessionId, requiredMode: lease.mode)
                let current = axEngine.currentTreeSignature(for: target, includeMenus: includeMenus)
                if let current, current == last { return true }
                last = current
            }
            return false
        }
    }

    // MARK: - Helpers

    private func postKeyPress(
        input: InputDestination,
        keyCode: CGKeyCode,
        keyIdentity: String,
        flags: CGEventFlags,
        source: CGEventSource?,
        allowEpochCache: Bool = true
    ) async throws {
        guard let down = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: true),
              let up = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: false)
        else {
            throw ComputerAPIError(httpStatus: 500, code: "event_failed", message: "Failed to synthesize keyboard event.")
        }
        down.flags = flags
        up.flags = flags
        let press = try post(down, input: input, keyIdentity: keyIdentity, release: up, allowEpochCache: allowEpochCache)
        // Async cooperative sleep instead of blocking usleep.
        try await Task.sleep(nanoseconds: 4_000_000)
        leaseManager.finishInput(press)
    }

    /// A visible cursor is never proof of focus. Check the target again after every
    /// suspension and for every key, drag sample and click, even without an overlay.
    ///
    /// When `allowEpochCache` is true and `focusEpoch` has not advanced within 25 ms,
    /// verifies `leaseManager.validate` + `focusEpoch` (+ window-rect containment for pointer
    /// points) in `<1 µs` without repeating synchronous AX / `CGWindowListCopyWindowInfo`
    /// Mach IPCs. Secure Event Input is never checked here: keyboard-class actions borrow
    /// secure-input focus in `performKeyboardAction` instead of failing closed.
    private func validateDestination(
        _ input: InputDestination,
        at point: CGPoint?,
        allowEpochCache: Bool = true
    ) throws {
        let target = input.target
        let lease = input.lease
        try Task.checkCancellation()
        _ = try leaseManager.validate(leaseId: lease.leaseId, sessionId: lease.sessionId, requiredMode: .input)
        let ptTuple = point.map { (Double($0.x), Double($0.y)) }
        // Never use `FocusEpochTracker` to bypass `diagnoseDisplayPointDestination` on
        // display-wide pointer dispatch — moving across display points can cross into a
        // different or denied window that sits inside or overlaps the cached bounds.
        if allowEpochCache,
           !input.allowDisplayWideDispatch,
           focusEpoch.validSnapshot(leaseId: lease.leaseId, target: target, at: ptTuple) != nil
        {
            return
        }

        let observedEpoch = focusEpoch.currentEpoch
        let windowBounds: Rect?
        let resolution: AccessibilityEngine.InputDestinationResolution
        if let diagnoser = destinationDiagnoser {
            resolution = diagnoser(input, point)
        } else if input.allowDisplayWideDispatch, let point {
            resolution = axEngine.diagnoseDisplayPointDestination(at: point)
        } else {
            resolution = axEngine.diagnoseInputDestination(target: target, at: point, scope: lease.cursorScope)
        }
        switch resolution {
        case let .valid(anchor, bounds):
            if let expected = input.clickEvidence?.window, anchor?.window != expected {
                throw WindowClickEvidence.stale()
            }
            windowBounds = bounds
        case let .policyDenied(code, message):
            throw ComputerAPIError(httpStatus: 403, code: code, message: message)
        case let .stale(message, details):
            throw ComputerAPIError(
                httpStatus: 409,
                code: "stale_observation",
                message: message,
                retryable: true,
                details: details
            )
        }
        focusEpoch.recordValidated(
            leaseId: lease.leaseId,
            target: target,
            observedEpoch: observedEpoch,
            windowBounds: windowBounds
        )
        // A pasteboard write is also an effect, but unlike synthesized events
        // has no later postGlobalInput gate after these potentially slow AX calls.
        _ = try leaseManager.validate(leaseId: lease.leaseId, sessionId: lease.sessionId, requiredMode: .input)
    }

    @discardableResult
    private func post(
        _ event: CGEvent,
        input: InputDestination,
        at point: CGPoint? = nil,
        keyIdentity: String? = nil,
        discardKeyIdentity: String? = nil,
        release: CGEvent? = nil,
        onRelease: (@Sendable () -> Void)? = nil,
        dragRelease: CGEvent? = nil,
        allowEpochCache: Bool = true
    ) throws -> UUID? {
        try validateDestination(input, at: point, allowEpochCache: allowEpochCache)
        // The HUD can appear during verification, even with a valid focus
        // epoch. Never suppress the paired emergency release of a held input.
        if point != nil { try hudClearance.validate() }
        let poster = eventPoster
        return try leaseManager.postGlobalInput(
            lease: input.lease,
            keyIdentity: keyIdentity,
            discardKeyIdentity: discardKeyIdentity,
            post: {
                if let point {
                    physicalMonitor.noteSyntheticPointerTarget(point)
                    dragRelease?.location = point
                }
                poster(event)
            },
            release: release.map { up in
                {
                    poster(up)
                    onRelease?()
                }
            }
        )
    }

    private static func tagAndPost(_ event: CGEvent, destination: pid_t? = nil) {
        event.setIntegerValueField(.eventSourceUserData, value: PhysicalInputMonitor.syntheticEventTag)
        if let destination {
            // Secure Input borrow: the held key owns the secure context, so payload events go
            // straight to that destination process instead of the filtered HID tap.
            event.postToPid(destination)
        } else {
            event.post(tap: .cghidEventTap)
        }
    }

    private func pressModifiers(
        _ mods: [(identity: String, code: CGKeyCode)],
        flags: CGEventFlags = [],
        source: CGEventSource?,
        input: InputDestination,
        at point: CGPoint? = nil
    ) throws -> [UUID] {
        var held: [UUID] = []
        do {
            for mod in mods {
                guard let down = CGEvent(keyboardEventSource: source, virtualKey: mod.code, keyDown: true),
                      let up = CGEvent(keyboardEventSource: source, virtualKey: mod.code, keyDown: false) else {
                    throw ComputerAPIError(httpStatus: 500, code: "event_failed", message: "Failed to synthesize modifier.")
                }
                down.flags = flags
                if let id = try post(down, input: input, at: point, keyIdentity: mod.identity, release: up, allowEpochCache: true) {
                    held.append(id)
                }
            }
            return held
        } catch {
            held.reversed().forEach { leaseManager.finishInput($0) }
            throw error
        }
    }

    private func modifierFlags(for modifiers: [String]) throws -> CGEventFlags {
        var flags: CGEventFlags = []
        for mod in modifiers {
            let lower = mod.lowercased()
            guard let f = Self.modifierFlagMap[lower] else {
                throw ComputerAPIError(httpStatus: 400, code: "invalid_key", message: "Unsupported modifier '\(mod)'.")
            }
            flags.insert(f)
        }
        return flags
    }

    private func keyCode(for canonical: String) throws -> CGKeyCode {
        let lower = canonical.lowercased()
        if lower == "f21" || lower == "f22" || lower == "f23" || lower == "f24" {
            throw ComputerAPIError(
                httpStatus: 400,
                code: "unsupported_key",
                message: "macOS only supports virtual function keys F1–F20; '\(canonical)' is unsupported."
            )
        }
        guard let code = Self.canonicalKeyCodeMap[lower] else {
            throw ComputerAPIError(httpStatus: 400, code: "invalid_key", message: "Unmapped canonical key '\(canonical)'.")
        }
        return code
    }

    public static func resolveMacOSKeyCode(for raw: String) throws -> (CGKeyCode, Bool) {
        let lower = raw.lowercased()
        if lower == "f21" || lower == "f22" || lower == "f23" || lower == "f24" {
            throw ComputerAPIError(
                httpStatus: 400,
                code: "unsupported_key",
                message: "macOS only supports virtual function keys F1–F20; '\(raw)' is unsupported."
            )
        }
        if let direct = Self.canonicalKeyCodeMap[lower] {
            let isUpperLetter = raw.count == 1 && raw.first!.isUppercase
            return (direct, isUpperLetter)
        }
        // Shifted US-ANSI punctuation map
        let shiftedPunct: [String: CGKeyCode] = [
            "!": CGKeyCode(kVK_ANSI_1), "@": CGKeyCode(kVK_ANSI_2), "#": CGKeyCode(kVK_ANSI_3),
            "$": CGKeyCode(kVK_ANSI_4), "%": CGKeyCode(kVK_ANSI_5), "^": CGKeyCode(kVK_ANSI_6),
            "&": CGKeyCode(kVK_ANSI_7), "*": CGKeyCode(kVK_ANSI_8), "(": CGKeyCode(kVK_ANSI_9),
            ")": CGKeyCode(kVK_ANSI_0), "_": CGKeyCode(kVK_ANSI_Minus), "+": CGKeyCode(kVK_ANSI_Equal),
            "{": CGKeyCode(kVK_ANSI_LeftBracket), "}": CGKeyCode(kVK_ANSI_RightBracket),
            "|": CGKeyCode(kVK_ANSI_Backslash), ":": CGKeyCode(kVK_ANSI_Semicolon),
            "\"": CGKeyCode(kVK_ANSI_Quote), "<": CGKeyCode(kVK_ANSI_Comma),
            ">": CGKeyCode(kVK_ANSI_Period), "?": CGKeyCode(kVK_ANSI_Slash),
            "~": CGKeyCode(kVK_ANSI_Grave),
        ]
        if let code = shiftedPunct[raw] {
            return (code, true)
        }
        throw ComputerAPIError(httpStatus: 400, code: "invalid_key", message: "Unsupported key '\(raw)'.")
    }

    private func mouseEventTypes(for button: MouseButton) -> (CGEventType, CGEventType, CGMouseButton) {
        switch button {
        case .left: return (.leftMouseDown, .leftMouseUp, .left)
        case .right: return (.rightMouseDown, .rightMouseUp, .right)
        case .middle: return (.otherMouseDown, .otherMouseUp, .center)
        }
    }

    package static func wrapBatchFailure(
        httpStatus: Int,
        code: String,
        message: String,
        retryable: Bool,
        extraDetails: [String: JSONValue] = [:],
        receipts: [ActionReceipt],
        failedIndex: Int,
        total: Int
    ) -> ComputerAPIError {
        let receiptsJSON: JSONValue
        if let encoded = try? JSONEncoder().encode(receipts),
           let decoded = try? JSONDecoder().decode(JSONValue.self, from: encoded)
        {
            receiptsJSON = decoded
        } else {
            receiptsJSON = .array([])
        }
        // Preserve structured diagnostics from the failing action (e.g. stale_observation
        // reason/occluder_* or window_off_space metadata) while keeping batch progress keys authoritative.
        var mergedDetails = extraDetails
        mergedDetails["receipts"] = receiptsJSON
        mergedDetails["completed"] = .integer(receipts.count)
        mergedDetails["failed_index"] = .integer(failedIndex)
        mergedDetails["remaining"] = .integer(max(0, total - receipts.count))
        return ComputerAPIError(
            httpStatus: httpStatus,
            code: code,
            message: message,
            // Retrying the request would also replay its committed prefix.
            retryable: retryable && receipts.isEmpty,
            details: mergedDetails
        )
    }

    private func mapLeaseError(_ error: LeaseError) -> (Int, String, String, Bool) {
        switch error {
        case .desktopBusy:
            return (409, "desktop_busy", "Another session holds the desktop lease.", true)
        case .leaseRequired:
            return (409, "lease_required", "An active input lease is required.", false)
        case .leaseInvalidOrExpired:
            return (409, "lease_expired", "Desktop lease is invalid or expired.", true)
        case .leaseOwnerMismatch:
            return (403, "lease_owner_mismatch", "Lease belongs to another session.", false)
        case let .userInterrupted(reason):
            return (409, "user_interrupted", reason, false)
        case .invalidTTL:
            return (400, "invalid_params", "Invalid lease TTL.", false)
        case .missingTarget:
            return (400, "invalid_params", "Missing lease target.", false)
        }
    }
}
