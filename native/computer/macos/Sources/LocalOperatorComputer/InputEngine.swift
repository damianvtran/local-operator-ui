import AppKit
import Carbon
import CoreGraphics
import Foundation
import ComputerCore

/// Synthesizes low-level desktop mouse and keyboard input via CoreGraphics (`CGEventPost`,
/// `CGEventPostToPid`, `CGEventKeyboardSetUnicodeString`) while enforcing:
/// - Active `input` or semantic-only `background` lease (verified before EVERY action)
/// - Fail-closed `PolicyEngine` target & frontmost-app check
/// - `IsSecureEventInputEnabled()` & `AXSecureTextField` refusal before any typing/key/paste
/// - Instant yield on `PhysicalInputMonitor` interruption (all synthetic events carry
///   `PhysicalInputMonitor.syntheticEventTag`)
/// - Clean release of any held modifiers/buttons on error or cancellation
public final class InputEngine: @unchecked Sendable {
    private let policy: PolicyEngine
    private let leaseManager: LeaseManager
    private let axEngine: AccessibilityEngine
    private let observations: AXDiffEngine?
    private let captureEngine: ScreenCaptureEngine
    private let physicalMonitor: PhysicalInputMonitor
    private let cursorOverlay: AgentCursorOverlay?
    private let cursorForLease: @Sendable (LeaseInfo) -> AgentCursorOverlay?
    private let focusEpoch: FocusEpochTracker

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
        cursorOverlay: AgentCursorOverlay? = nil,
        cursorForLease: (@Sendable (LeaseInfo) -> AgentCursorOverlay?)? = nil,
        observations: AXDiffEngine? = nil,
        focusEpoch: FocusEpochTracker = FocusEpochTracker()
    ) {
        self.policy = policy
        self.leaseManager = leaseManager
        self.axEngine = axEngine
        self.observations = observations
        self.captureEngine = captureEngine
        self.physicalMonitor = physicalMonitor
        self.cursorOverlay = cursorOverlay
        self.cursorForLease = cursorForLease ?? { _ in cursorOverlay }
        self.focusEpoch = focusEpoch
    }

    /// Read-only Input / Accessibility synthesis capability check.
    public func inputPermissionState() -> PermissionState {
        // On macOS, CGEventPost requires Accessibility trust (`AXIsProcessTrusted()`).
        AXIsProcessTrusted() ? .granted : .denied
    }

    /// Only release keys/buttons actually held by this lease. A semantic-only
    /// session (including an ordinary input lease that used AX) has none.
    public func releaseAllHeldInputs(leaseId: String? = nil) {
        leaseManager.releaseHeldInputs(leaseId: leaseId)
    }

    private struct InputDestination {
        let lease: LeaseInfo
        let target: Target
    }

    // MARK: - Single Action & Batch Execution

    public func execute(
        context: AuthenticatedRequestContext,
        action: ComputerAction,
        settle: SettleMode,
        requestedTarget: Target? = nil,
        returnDiff: Bool = false
    ) async throws -> ActionReceipt {
        let lease = try validateLeaseAndSafety(context: context, action: action, requestedTarget: requestedTarget)
        return try await executeSingleValidated(
            context: context,
            lease: lease,
            action: action,
            settle: settle,
            requestedTarget: requestedTarget,
            returnDiff: returnDiff
        ).receipt
    }

    /// Executes an ordered batch, stopping immediately on the first error and re-checking
    /// lease validity, focus/policy, `PhysicalInputMonitor`, and `IsSecureEventInputEnabled()`
    /// before EVERY action.
    public func executeBatch(
        context: AuthenticatedRequestContext,
        actions: [ComputerAction],
        settle: SettleMode,
        requestedTarget: Target? = nil,
        returnDiff: Bool = false,
        onActionCompleted: (@Sendable (ComputerAction, ActionReceipt, TimeInterval) -> Void)? = nil
    ) async throws -> BatchResult {
        let batchLease = try leaseManager.validateRequest(context)
        try batchLease.validateActions(actions, observations: observations, requestedTarget: requestedTarget)

        var receipts: [ActionReceipt] = []
        receipts.reserveCapacity(actions.count)
        var lastLease: LeaseInfo?
        var lastPresentation: TimeInterval?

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
                    returnDiff: false
                )
                receipts.append(result.receipt)
                lastPresentation = result.presentedAt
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
        if returnDiff, let lease = lastLease, let lastAction = actions.last, canContinue(lease) {
            postObs = await buildPostDiffObservation(target: try lease.dispatchTarget(requestedTarget), baseObservationId: lastAction.observationId, scope: lease.cursorScope)
        } else {
            postObs = nil
        }

        return BatchResult(
            receipts: receipts,
            completed: receipts.count,
            failedIndex: nil,
            remaining: 0,
            postObservation: postObs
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

        guard AXIsProcessTrusted() else {
            throw ComputerAPIError(
                httpStatus: 403,
                code: "permission_denied",
                message: "Accessibility permission is required to send desktop input.",
                details: ["permission": .string("accessibility")]
            )
        }

        let metadata = axEngine.findWindowMetadata(target: target)
        if lease.mode == .background {
            try lease.validateBackgroundOwner(pid: axEngine.runningAppPID(target: target), window: metadata?.windowId)
        } else if let pinnedWindowId = target.windowId, metadata?.windowId != pinnedWindowId {
            if axEngine.windowPresence(target: target) == .offSpace {
                throw ScreenCaptureErrorClassifier.makeWindowOffSpaceError(
                    appId: target.appId,
                    windowId: pinnedWindowId,
                    reason: "window_off_space"
                )
            }
            switch axEngine.diagnoseInputDestination(target: target, at: nil) {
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
        let isKeyboardAction: Bool
        switch action {
        case .type, .key, .pasteText, .axAction(_, _, .setValue, _), .axAction(_, _, .pointerPress, _):
            isKeyboardAction = true
        default:
            isKeyboardAction = false
        }

        // Check both lease target and current frontmost app against PolicyEngine + Secure Input.
        let checkSecure = isKeyboardAction || lease.mode == .background
        let secureEnabled = IsSecureEventInputEnabled()
        let focusedSecure = checkSecure && axEngine.isFocusedElementSecure(target: target)

        let targetDecision = policy.evaluateInput(
            bundleId: target.appId,
            windowTitle: metadata?.title,
            isSecureInputEnabled: checkSecure && secureEnabled,
            isFocusedFieldSecure: focusedSecure
        )
        if case let .deny(code, message) = targetDecision {
            throw ComputerAPIError(httpStatus: 403, code: code, message: message)
        }

        if let frontmost = axEngine.frontmostAppId() {
            let frontDecision = policy.evaluateInput(
                bundleId: frontmost,
                windowTitle: nil,
                isSecureInputEnabled: checkSecure && secureEnabled,
                isFocusedFieldSecure: focusedSecure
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
        returnDiff: Bool
    ) async throws -> (receipt: ActionReceipt, presentedAt: TimeInterval?) {
        let startTime = Date()
        let target = try lease.dispatchTarget(requestedTarget)
        let scope = lease.cursorScope
        let input = InputDestination(lease: lease, target: target)
        // Only a change predicate needs a baseline. Both samples are private
        // probes of identical depth, independent of the published observation.
        let beforeSig = settle == .change ? axEngine.currentTreeSignature(for: target, includeMenus: lease.cursorScope == .desktop) : nil
        let beforeMutationSeq = settle == .change ? axEngine.currentAXMutationSeq() : 0
        if settle == .change { _ = try leaseManager.validateRequest(context) }

        var resolvedPoint: PixelPoint?
        var targetRef: String?
        var axAnchor: CursorAnchor?
        var presentedAt: TimeInterval?
        var extraDetails: [String: JSONValue] = [:]
        let feedback = CursorFeedback(action)
        let label = context.cursorIntent ?? L10n.t(feedback.labelKey)

        func show(_ anchor: CursorAnchor?) async -> TimeInterval? {
            guard cursorOverlay != nil else { return nil }
            return await showCursor(mode: feedback.mode, anchor: anchor, label: label, target: target, lease: lease)
        }

        // Resolving an AX anchor can span a user interruption or a secure-input transition.
        // Don't let this otherwise passive display feature widen the input race window.
        func revalidate() throws {
            try Task.checkCancellation()
            _ = try validateLeaseAndSafety(context: context, action: action, requestedTarget: requestedTarget)
        }

        switch action {
        case let .click(observationId, frameId, x, y, button, modifiers):
            let (nativePt, desktopPt) = try resolveDesktopPoint(
                observationId: observationId,
                frameId: frameId,
                x: x,
                y: y,
                expectedTarget: target
            )
            resolvedPoint = nativePt
            let anchor = cursorOverlay.flatMap { _ in axEngine.cursorAnchor(target: target, point: desktopPt, scope: scope) }
            try revalidate()
            try await performClick(input: input, at: desktopPt, button: button, clickCount: 1, modifiers: modifiers)
            presentedAt = await show(anchor)

        case let .doubleClick(observationId, frameId, x, y, button, modifiers):
            let (nativePt, desktopPt) = try resolveDesktopPoint(
                observationId: observationId,
                frameId: frameId,
                x: x,
                y: y,
                expectedTarget: target
            )
            resolvedPoint = nativePt
            let anchor = cursorOverlay.flatMap { _ in axEngine.cursorAnchor(target: target, point: desktopPt, scope: scope) }
            try revalidate()
            try await performClick(input: input, at: desktopPt, button: button, clickCount: 2, modifiers: modifiers)
            presentedAt = await show(anchor)

        case let .drag(observationId, frameId, startX, startY, endX, endY, button, durationMs, modifiers, waypoints):
            let (startNative, startDesktop) = try resolveDesktopPoint(
                observationId: observationId,
                frameId: frameId,
                x: startX,
                y: startY,
                expectedTarget: target
            )
            var waypointDesktops: [CGPoint] = []
            waypointDesktops.reserveCapacity(waypoints.count)
            for wp in waypoints {
                let (_, wpDesktop) = try resolveDesktopPoint(
                    observationId: observationId,
                    frameId: frameId,
                    x: wp.x,
                    y: wp.y,
                    expectedTarget: target
                )
                waypointDesktops.append(wpDesktop)
            }
            let (endNative, endDesktop) = try resolveDesktopPoint(
                observationId: observationId,
                frameId: frameId,
                x: endX,
                y: endY,
                expectedTarget: target
            )
            resolvedPoint = endNative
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
            extraDetails["drag_path_receipt"] = .object([
                "start": .object(["x": .integer(startNative.x), "y": .integer(startNative.y)]),
                "end": .object(["x": .integer(endNative.x), "y": .integer(endNative.y)]),
                "waypoint_count": .integer(waypoints.count),
                "steps_executed": .integer(stepsExecuted),
                "released": .bool(true),
            ])
            // Commit the final frame only *after* the held mouse and modifiers are up. We
            // never await rendering while dragging, or leave a queued last sample at release.
            if cursorOverlay != nil {
                let anchor = axEngine.cursorAnchor(target: target, point: endDesktop, scope: scope)
                await showCursor(mode: .pointer, anchor: anchor, label: label, target: target, lease: lease)
            }

        case let .scroll(observationId, frameId, x, y, deltaX, deltaY, modifiers):
            let (nativePt, desktopPt) = try resolveDesktopPoint(
                observationId: observationId,
                frameId: frameId,
                x: x,
                y: y,
                expectedTarget: target
            )
            resolvedPoint = nativePt
            let anchor = cursorOverlay.flatMap { _ in axEngine.cursorAnchor(target: target, point: desktopPt, scope: scope) }
            try revalidate()
            try performScroll(input: input, at: desktopPt, deltaX: deltaX, deltaY: deltaY, modifiers: modifiers)
            presentedAt = await show(anchor)

        case .type, .key, .pasteText:
            try validateDestination(input, at: nil, allowEpochCache: false)
            presentedAt = await show(cursorOverlay.flatMap { _ in axEngine.focusedCursorAnchor(target: target, scope: scope) })
            try revalidate()
            switch action {
            case let .type(_, text): try await performType(input: input, text: text)
            case let .key(_, keys, phase): try await performKey(input: input, keys: keys, phase: phase)
            case let .pasteText(_, text, keys, _): try await performPasteText(input: input, text: text, keys: keys)
            default: break
            }

        case let .wait(_, durationMs):
            presentedAt = await show(cursorOverlay.flatMap { _ in axEngine.cursorAnchor(target: target, scope: scope) })
            try await sleepCheckingLease(lease: lease, durationMs: durationMs)

        case let .axAction(observationId, ref, .pointerPress, _):
            targetRef = ref
            axAnchor = try await Self.pressMenu(lease: lease, manager: leaseManager, resolve: {
                try revalidate()
                // Still validate the focused document; only a proven menu can
                // supply the separate on-screen click destination.
                try validateDestination(input, at: nil, allowEpochCache: false)
                return try axEngine.menuAnchor(target: target, observationId: observationId, ref: ref)
            }, hover: { anchor in
                await showCursor(mode: .pointer, anchor: anchor, label: label, target: target, lease: lease)
            }, post: { [physicalMonitor] event in
                if event.type != .leftMouseUp { physicalMonitor.noteSyntheticPointerTarget(event.location) }
                event.post(tap: .cghidEventTap)
            })

        case let .axAction(_, ref, axOp, value):
            targetRef = ref
            axAnchor = try axEngine.performAXAction(
                target: target, ref: ref, operation: axOp, value: value,
                captureAnchor: cursorOverlay != nil, beforeDispatch: revalidate,
                checkLease: {
                    try Task.checkCancellation()
                    _ = try leaseManager.validateRequest(context)
                },
                backgroundPID: lease.backgroundPID, background: lease.mode == .background, scope: scope
            )

        case let .waitUntil(_, until, match, timeoutMs, region, threshold):
            presentedAt = await show(cursorOverlay.flatMap { _ in axEngine.cursorAnchor(target: target, scope: scope) })
            if let trigger = try await performWaitUntil(
                lease: lease,
                target: target,
                until: until,
                match: match,
                timeoutMs: timeoutMs,
                region: region,
                threshold: threshold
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

        return try await leaseManager.finishAction(
            context: context, action: action, started: startTime, resolvedPoint: resolvedPoint,
            targetRef: targetRef, settle: settle, extraDetails: extraDetails,
            feedback: { targetRef == nil ? presentedAt : await show(axAnchor) },
            settleAction: {
                try await settleAfterAction(
                    lease: lease,
                    target: target,
                    mode: settle,
                    priorSignature: beforeSig,
                    priorMutationSeq: beforeMutationSeq
                )
            },
            postObservation: {
                returnDiff ? await buildPostDiffObservation(target: target, baseObservationId: action.observationId, scope: scope) : nil
            }
        )
    }

    private func canContinue(_ lease: LeaseInfo) -> Bool {
        !Task.isCancelled && leaseManager.isLeaseCurrentlyValid(
            leaseId: lease.leaseId, sessionId: lease.sessionId, requiredMode: lease.mode
        )
    }

    private func buildPostDiffObservation(target: Target, baseObservationId: String, scope: CursorScope) async -> ObservationResult? {
        let obsId = "obs_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(16).lowercased())"
        guard let axRes = try? await axEngine.observeAX(
            target: target,
            observationId: obsId,
            mode: .axDiff,
            baseObservationId: baseObservationId,
            maxDepth: 10,
            lineBudget: 400,
            includeMenus: scope == .desktop
        ) else {
            return nil
        }
        return ObservationResult(
            observationId: obsId,
            target: target,
            capturedAt: Date().timeIntervalSince1970,
            mode: .axDiff,
            tree: axRes.tree,
            frame: nil,
            windowTitle: axRes.windowTitle,
            secureInput: IsSecureEventInputEnabled()
        )
    }

    // MARK: - Coordinate Resolution

    private func resolveDesktopPoint(
        observationId: String,
        frameId: String,
        x: Int,
        y: Int,
        expectedTarget: Target
    ) throws -> (PixelPoint, CGPoint) {
        guard let meta = captureEngine.lookupFrame(observationId: observationId, frameId: frameId) else {
            throw ComputerAPIError(
                httpStatus: 409,
                code: "stale_observation",
                message: "Frame '\(frameId)' for observation '\(observationId)' was not found; capture a fresh observation first.",
                retryable: true
            )
        }
        if meta.target != expectedTarget {
            throw ComputerAPIError(
                httpStatus: 409,
                code: "stale_observation",
                message: "Frame belongs to a different application or window.",
                retryable: false
            )
        }
        do {
            let nativePt = try meta.geometry.modelToNative(x: x, y: y)
            let desktop = try meta.geometry.modelToDesktopLogical(x: x, y: y, captureBounds: meta.captureBounds)
            return (nativePt, CGPoint(x: desktop.x, y: desktop.y))
        } catch let geoErr as FrameGeometryError {
            throw ComputerAPIError(
                httpStatus: 400,
                code: "out_of_bounds",
                message: geoErr.localizedDescription
            )
        }
    }

    // MARK: - Pointer Primitives

    /// Physical menu clicks have no caller-supplied coordinate or AX action
    /// fallback. Movement can switch an open menu; validate the exact same
    /// observed handle *again* after hover and before committing the down.
    static func pressMenu(lease: LeaseInfo, manager: LeaseManager,
                          isolation: isolated (any Actor)? = #isolation,
                          resolve: () throws -> CursorAnchor, hover: (CursorAnchor) async -> Void,
                          post: @escaping (CGEvent) -> Void) async throws -> CursorAnchor {
        guard lease.mode == .input, lease.cursorScope == .desktop else {
            throw ComputerAPIError(httpStatus: 403, code: "unsupported", message: "Menu clicks require desktop input.")
        }
        let source = CGEventSource(stateID: .hidSystemState)
        let anchor = try resolve()
        guard anchor.menuSurface != nil else {
            throw ComputerAPIError(httpStatus: 409, code: "stale_ref", message: "No visible application menu.")
        }
        func event(_ type: CGEventType) throws -> CGEvent {
            guard let event = CGEvent(mouseEventSource: source, mouseType: type,
                                      mouseCursorPosition: anchor.point, mouseButton: .left) else {
                throw ComputerAPIError(httpStatus: 500, code: "event_failed", message: "Failed to synthesize mouse event.")
            }
            event.flags = []
            event.setIntegerValueField(.eventSourceUserData, value: PhysicalInputMonitor.syntheticEventTag)
            if type != .mouseMoved { event.setIntegerValueField(.mouseEventClickState, value: 1) }
            return event
        }
        let move = try event(.mouseMoved), down = try event(.leftMouseDown), up = try event(.leftMouseUp)
        try Task.checkCancellation()
        try manager.postGlobalInput(lease: lease, post: { post(move) })
        await hover(anchor)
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

    private func performClick(
        input: InputDestination,
        at point: CGPoint,
        button: MouseButton,
        clickCount: Int,
        modifiers: [String]
    ) async throws {
        // ARCH-2: Always run fresh frontmost point hit-testing BEFORE click synthesis
        // (matching `performDrag`), so obscured points never skip destination validation.
        try validateDestination(input, at: point, allowEpochCache: false)
        let source = CGEventSource(stateID: .hidSystemState)
        let modFlags = try modifierFlags(for: modifiers)
        let (downType, upType, cgBtn) = mouseEventTypes(for: button)

        let held = try pressModifiers(modifiers.map { ($0, try keyCode(for: $0)) }, source: source, input: input, at: point)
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
            // Async cooperative sleep instead of blocking POSIX usleep so Swift's pool is never stalled.
            try await Task.sleep(nanoseconds: 12_000_000)
            leaseManager.finishInput(press)
            if step < clickCount {
                try await Task.sleep(nanoseconds: 40_000_000)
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
    private func performDrag(
        input: InputDestination,
        label: String,
        from start: CGPoint,
        waypoints: [CGPoint],
        to end: CGPoint,
        button: MouseButton,
        durationMs: Int,
        modifiers: [String]
    ) async throws -> Int {
        let source = CGEventSource(stateID: .hidSystemState)
        let modFlags = try modifierFlags(for: modifiers)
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

        let requestedSteps = max(8, min(120, durationMs / 16))
        let samples = Self.interpolatePolyline(start: start, waypoints: waypoints, end: end, totalSteps: requestedSteps)
        let stepNs = UInt64(max(4_000_000, (durationMs * 1_000_000) / max(1, samples.count)))

        try validateDestination(input, at: start, allowEpochCache: false)
        let initialAnchor = cursorOverlay.flatMap { _ in axEngine.cursorAnchor(target: target, point: start, scope: scope) }
        if cursorOverlay != nil {
            await showCursor(mode: .dragOpen, anchor: initialAnchor, label: label, target: target, lease: lease)
        }
        try Task.checkCancellation()
        _ = try leaseManager.validate(leaseId: lease.leaseId, sessionId: lease.sessionId, requiredMode: .input)
        let held = try pressModifiers(modifiers.map { ($0, try keyCode(for: $0)) }, source: source, input: input, at: start)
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
            guard cursorOverlay != nil else { return }
            let now = ProcessInfo.processInfo.systemUptime
            if !force && (now - lastCursorEmitUptime) < (1.0 / 60.0) { return }
            lastCursorEmitUptime = now
            let visible: CursorAnchor?
            if let base = initialAnchor,
               focusEpoch.validSnapshot(leaseId: lease.leaseId, target: target, at: (Double(point.x), Double(point.y))) != nil
            {
                visible = axEngine.cursorAnchor(target: target, point: point, windowBounds: base.window.bounds, scope: scope)
            } else {
                visible = axEngine.cursorAnchor(target: target, point: point, scope: scope)
            }
            emitCursor(mode: .dragClosed, anchor: visible, label: label, target: target, lease: lease)
        }
        showDrag(at: start, force: true)

        var stepsExecuted = 0
        for pt in samples {
            // Re-check lease, Secure Input, and focusEpoch mid-drag!
            _ = try leaseManager.validate(leaseId: lease.leaseId, sessionId: lease.sessionId, requiredMode: .input)
            if IsSecureEventInputEnabled() {
                throw ComputerAPIError(httpStatus: 403, code: "secure_input_active", message: "Secure input activated mid-drag.")
            }
            if let dragEv = CGEvent(mouseEventSource: source, mouseType: dragType, mouseCursorPosition: pt, mouseButton: cgBtn) {
                dragEv.flags = modFlags
                // Update the paired up under the same lock as the sample; an
                // interruption must release at the last accepted position.
                try post(dragEv, input: input, at: pt, dragRelease: up, allowEpochCache: true)
                stepsExecuted += 1
                showDrag(at: pt)
            }
            try await Task.sleep(nanoseconds: stepNs)
        }
        // Re-validate lease AFTER the final drag sleep so interrupting or releasing the lease
        // during the last step NEVER resurrects the cursor with `.pointer`!
        _ = try leaseManager.validate(leaseId: lease.leaseId, sessionId: lease.sessionId, requiredMode: .input)
        return stepsExecuted
    }

    // MARK: - Agent Cursor Overlay

    /// Enter the renderer on main before acknowledging the action. Otherwise an immediate
    /// explicit release (or the next batch step) can invalidate a still-queued presentation.
    @MainActor
    @discardableResult
    func showCursor(mode: CursorMode, anchor: CursorAnchor?, label: String, target: Target, lease: LeaseInfo) -> TimeInterval? {
        guard cursorOverlay != nil, canContinue(lease) else { return nil }
        // Re-check the same window after synthesis and the hop to main. A moved window or
        // a newly obscured point must not leave a click on the app now occupying that spot.
        let visible = anchor.flatMap { candidate -> CursorAnchor? in
            if candidate.menuSurface != nil {
                guard lease.mode == .input, lease.cursorScope == .desktop,
                      AccessibilityEngine.isCursorAnchorVisible(candidate) else { return nil }
                return candidate
            }
            let current = axEngine.cursorAnchor(target: target, point: candidate.point, windowBounds: candidate.window.bounds,
                                                scope: lease.cursorScope)
            return current == candidate ? candidate : nil
        }
        return emitCursor(mode: mode, anchor: visible, label: label, target: target, lease: lease)
    }

    @discardableResult
    private func emitCursor(mode: CursorMode, anchor: CursorAnchor?, label: String, target: Target, lease: LeaseInfo) -> TimeInterval? {
        guard let cursorOverlay = cursorForLease(lease), canContinue(lease) else { return nil }
        let isClick = mode == .click || mode == .doubleClick
        // Prepare the public fallback once, never resolve app names in the frame loop.
        let scope = lease.cursorScope
        let status = scope == .desktop && (anchor == nil || isClick) ? axEngine.appScopedIntent(target: target, label: label) : label
        let click = isClick ? anchor.map { CursorClickTarget(anchor: $0, status: status) } : nil
        let emitted = LeaseBoundCursorEmitter.emitIfLeaseValid(
            leaseManager: leaseManager, lease: lease, requiredMode: lease.mode
        ) { leaseGuard in
            // A nil point is an explicitly unanchored app receipt, never the last point or
            // the physical pointer. It must not display a pointer, caret, or click ripple.
            cursorOverlay.showAction(mode: mode, at: anchor?.point, label: anchor == nil ? status : label,
                                     click: click, scope: scope, target: target, anchor: anchor, leaseGuard: leaseGuard)
        }
        return emitted ? ProcessInfo.processInfo.systemUptime : nil
    }

    private func performScroll(
        input: InputDestination,
        at point: CGPoint,
        deltaX: Int,
        deltaY: Int,
        modifiers: [String]
    ) throws {
        // ARCH-2: Always run fresh frontmost point hit-testing BEFORE scroll synthesis
        // (matching `performDrag`), so obscured points never skip destination validation.
        try validateDestination(input, at: point, allowEpochCache: false)
        let source = CGEventSource(stateID: .hidSystemState)
        let modFlags = try modifierFlags(for: modifiers)
        let held = try pressModifiers(modifiers.map { ($0, try keyCode(for: $0)) }, source: source, input: input, at: point)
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

    // MARK: - Keyboard Primitives

    /// Splits a typed string into ordered segments isolating focus-changing control keys
    /// (`\t`, `\n`, `\r`) so `performType` can invalidate `focusEpoch` and force an
    /// uncached `axEngine.isFocusedElementSecure(target:)` check before any subsequent
    /// characters (e.g. `"user\tsecret"` moving focus into an `AXSecureTextField`).
    public enum TypeSegment: Equatable, Sendable {
        case text([UniChar])
        case tab
        case returnKey
    }

    public static func splitTypeSegments(for text: String) -> [TypeSegment] {
        let utf16 = Array(text.utf16)
        var segments: [TypeSegment] = []
        var idx = 0
        while idx < utf16.count {
            let unit = utf16[idx]
            if unit == 0x000A || unit == 0x000D {
                segments.append(.returnKey)
                idx += 1
            } else if unit == 0x0009 {
                segments.append(.tab)
                idx += 1
            } else {
                var chunk: [UniChar] = []
                chunk.reserveCapacity(8)
                while idx < utf16.count && chunk.count < 8 {
                    let u = utf16[idx]
                    if u == 0x000A || u == 0x000D || u == 0x0009 { break }
                    if (0xD800...0xDBFF).contains(u), idx + 1 < utf16.count {
                        // Never split a surrogate pair across chunks.
                        if chunk.count + 2 > 8 && !chunk.isEmpty { break }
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

    private func performType(input: InputDestination, text: String) async throws {
        let source = CGEventSource(stateID: .hidSystemState)
        let segments = Self.splitTypeSegments(for: text)

        // Batch safe Unicode BMP/surrogate runs (up to 8 UTF-16 code units per CGEvent) while
        // re-verifying IsSecureEventInputEnabled() + leaseManager.validate + focusEpoch on EVERY event,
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
        let source = CGEventSource(stateID: .hidSystemState)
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

    private func performPasteText(input: InputDestination, text: String, keys: [String]) async throws {
        // Policy is strictly "overwrite": write text onto general pasteboard and dispatch explicit chord.
        try await MainActor.run {
            try validateDestination(input, at: nil, allowEpochCache: false)
            let pb = NSPasteboard.general
            pb.clearContents()
            pb.setString(text, forType: .string)
        }
        try await performKey(input: input, keys: keys, phase: .press)
    }

    // MARK: - Wait & WaitUntil & Settle

    private func sleepCheckingLease(lease: LeaseInfo, durationMs: Int) async throws {
        let deadline = Date().addingTimeInterval(Double(durationMs) / 1000.0)
        while Date() < deadline {
            _ = try leaseManager.validateLease(leaseId: lease.leaseId, sessionId: lease.sessionId, requiredMode: lease.mode)
            let remaining = deadline.timeIntervalSinceNow
            if remaining <= 0 { break }
            let slice = min(remaining, 0.1)
            try await Task.sleep(nanoseconds: UInt64(slice * 1_000_000_000))
        }
    }

    private func performWaitUntil(
        lease: LeaseInfo,
        target: Target,
        until: WaitUntilCondition,
        match: String?,
        timeoutMs: Int,
        region: Rect?,
        threshold: Double?
    ) async throws -> VisualTriggerOutcome? {
        _ = try leaseManager.validateLease(leaseId: lease.leaseId, sessionId: lease.sessionId, requiredMode: lease.mode)

        if until == .visualChange || until == .motionStop {
            let outcome = try captureEngine.waitForVisualTrigger(
                kind: until,
                region: region,
                threshold: threshold,
                timeoutMs: timeoutMs,
                shouldContinue: { [weak self] in
                    guard let self else { return false }
                    return self.canContinue(lease) && !IsSecureEventInputEnabled()
                }
            )
            _ = try leaseManager.validateLease(leaseId: lease.leaseId, sessionId: lease.sessionId, requiredMode: lease.mode)
            if IsSecureEventInputEnabled() {
                throw ComputerAPIError(httpStatus: 403, code: "secure_input_active", message: "Secure input activated during visual wait.")
            }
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
        let baselineSig = until == .axChange ? axEngine.currentTreeSignature(for: target, includeMenus: lease.cursorScope == .desktop) : nil

        while Date() < deadline {
            _ = try leaseManager.validateLease(leaseId: lease.leaseId, sessionId: lease.sessionId, requiredMode: lease.mode)
            if axEngine.checkWaitCondition(
                target: target,
                until: until,
                match: match,
                baselineSignature: baselineSig,
                includeMenus: lease.cursorScope == .desktop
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
        priorMutationSeq: UInt64
    ) async throws -> Bool {
        switch mode {
        case .none:
            return false
        case .change:
            guard let priorSignature else { return false }
            let deadline = Date().addingTimeInterval(1.0)
            var lastSeenSeq = priorMutationSeq
            while Date() < deadline {
                _ = try leaseManager.validate(leaseId: lease.leaseId, sessionId: lease.sessionId, requiredMode: lease.mode)
                let current = axEngine.currentTreeSignature(for: target, includeMenus: lease.cursorScope == .desktop)
                if let current, current != priorSignature { return true }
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
            var last = axEngine.currentTreeSignature(for: target, includeMenus: lease.cursorScope == .desktop)
            while Date() < deadline {
                try await Task.sleep(nanoseconds: 120_000_000)
                _ = try leaseManager.validate(leaseId: lease.leaseId, sessionId: lease.sessionId, requiredMode: lease.mode)
                let current = axEngine.currentTreeSignature(for: target, includeMenus: lease.cursorScope == .desktop)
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
    /// verifies `IsSecureEventInputEnabled()` + `leaseManager.validate` + `focusEpoch`
    /// (+ window-rect containment for pointer points) in `<1 µs` without repeating
    /// synchronous AX / `CGWindowListCopyWindowInfo` Mach IPCs.
    private func validateDestination(
        _ input: InputDestination,
        at point: CGPoint?,
        allowEpochCache: Bool = true
    ) throws {
        let target = input.target
        let lease = input.lease
        try Task.checkCancellation()
        _ = try leaseManager.validate(leaseId: lease.leaseId, sessionId: lease.sessionId, requiredMode: .input)
        if IsSecureEventInputEnabled() {
            throw ComputerAPIError(httpStatus: 403, code: "secure_input_active", message: "Secure input is active.")
        }

        let ptTuple = point.map { (Double($0.x), Double($0.y)) }
        if allowEpochCache,
           focusEpoch.validSnapshot(leaseId: lease.leaseId, target: target, at: ptTuple) != nil
        {
            return
        }

        let observedEpoch = focusEpoch.currentEpoch
        if point == nil && axEngine.isFocusedElementSecure(target: target) {
            throw ComputerAPIError(httpStatus: 403, code: "secure_input_active", message: "Secure input is active.")
        }
        // Use the stricter frontmost hit test for physical dispatch regardless of
        // presentation scope. An exposed sibling or another app under a point fails
        // with structured focus/occlusion diagnostics.
        let windowBounds: Rect?
        switch axEngine.diagnoseInputDestination(target: target, at: point) {
        case let .valid(_, bounds):
            windowBounds = bounds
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
        release: CGEvent? = nil,
        dragRelease: CGEvent? = nil,
        allowEpochCache: Bool = true
    ) throws -> UUID? {
        try validateDestination(input, at: point, allowEpochCache: allowEpochCache)
        return try leaseManager.postGlobalInput(lease: input.lease, keyIdentity: keyIdentity, post: {
            if let point {
                physicalMonitor.noteSyntheticPointerTarget(point)
                dragRelease?.location = point
            }
            Self.tagAndPost(event)
        }, release: release.map { up in { Self.tagAndPost(up) } })
    }

    private static func tagAndPost(_ event: CGEvent) {
        event.setIntegerValueField(.eventSourceUserData, value: PhysicalInputMonitor.syntheticEventTag)
        event.post(tap: .cghidEventTap)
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
