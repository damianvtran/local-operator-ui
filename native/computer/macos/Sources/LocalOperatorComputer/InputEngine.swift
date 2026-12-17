import AppKit
import Carbon
import CoreGraphics
import Foundation
import ComputerCore

/// Synthesizes low-level desktop mouse and keyboard input via CoreGraphics (`CGEventPost`,
/// `CGEventPostToPid`, `CGEventKeyboardSetUnicodeString`) while enforcing:
/// - Active `input` lease ownership (verified before EVERY action in `/act` and `/batch`)
/// - Fail-closed `PolicyEngine` target & frontmost-app check
/// - `IsSecureEventInputEnabled()` & `AXSecureTextField` refusal before any typing/key/paste
/// - Instant yield on `PhysicalInputMonitor` interruption (all synthetic events carry
///   `PhysicalInputMonitor.syntheticEventTag`)
/// - Clean release of any held modifiers/buttons on error or cancellation
public final class InputEngine: @unchecked Sendable {
    private let policy: PolicyEngine
    private let leaseManager: LeaseManager
    private let axEngine: AccessibilityEngine
    private let captureEngine: ScreenCaptureEngine
    private let physicalMonitor: PhysicalInputMonitor
    private let cursorOverlay: AgentCursorOverlay?

    /// Canonical key -> macOS virtual key code table.
    /// Explicitly rejects `cmd`/`command` (callers must use `meta`).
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
        // F21-F24 have no native ANSI kVK_* on macOS; map to extended virtual codes cleanly.
        "f21": 0x6D,
        "f22": 0x6E,
        "f23": 0x6F,
        "f24": 0x71,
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
        cursorOverlay: AgentCursorOverlay? = nil
    ) {
        self.policy = policy
        self.leaseManager = leaseManager
        self.axEngine = axEngine
        self.captureEngine = captureEngine
        self.physicalMonitor = physicalMonitor
        self.cursorOverlay = cursorOverlay
    }

    /// Read-only Input / Accessibility synthesis capability check.
    public func inputPermissionState() -> PermissionState {
        // On macOS, CGEventPost requires Accessibility trust (`AXIsProcessTrusted()`).
        AXIsProcessTrusted() ? .granted : .denied
    }

    /// Releases any potentially held modifier keys or mouse buttons on emergency stop / lease revocation.
    public func releaseAllHeldInputs() {
        let source = CGEventSource(stateID: .hidSystemState)
        for modKey in [kVK_Command, kVK_Control, kVK_Option, kVK_Shift] {
            if let ev = CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(modKey), keyDown: false) {
                tagAndPost(ev)
            }
        }
        let loc = CGEvent(source: nil)?.location ?? .zero
        for (upType, btn) in [
            (CGEventType.leftMouseUp, CGMouseButton.left),
            (CGEventType.rightMouseUp, CGMouseButton.right),
            (CGEventType.otherMouseUp, CGMouseButton.center),
        ] {
            if let ev = CGEvent(mouseEventSource: source, mouseType: upType, mouseCursorPosition: loc, mouseButton: btn) {
                tagAndPost(ev)
            }
        }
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
        returnDiff: Bool = false
    ) async throws -> BatchResult {
        var receipts: [ActionReceipt] = []
        receipts.reserveCapacity(actions.count)
        var lastLease: LeaseInfo?
        var lastPresentation: TimeInterval?

        for (index, action) in actions.enumerated() {
            do {
                // Only pace adjacent visible steps. Never delay an individual action, a drag
                // sample, or a headless call. All input/lease gates run *after* any suspension.
                if let lastPresentation, let lastLease, cursorOverlay?.snapshot.visible == true {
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
            } catch let apiErr as ComputerAPIError {
                throw wrapBatchFailure(
                    httpStatus: apiErr.httpStatus,
                    code: apiErr.code,
                    message: apiErr.message,
                    retryable: apiErr.retryable,
                    receipts: receipts,
                    failedIndex: index,
                    total: actions.count
                )
            } catch let leaseErr as LeaseError {
                let (status, code, msg, retryable) = mapLeaseError(leaseErr)
                throw wrapBatchFailure(
                    httpStatus: status,
                    code: code,
                    message: msg,
                    retryable: retryable,
                    receipts: receipts,
                    failedIndex: index,
                    total: actions.count
                )
            } catch {
                throw wrapBatchFailure(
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
        if returnDiff, let lease = lastLease, let lastAction = actions.last {
            postObs = buildPostDiffObservation(target: lease.target, baseObservationId: lastAction.observationId)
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
        let lease = try leaseManager.validateLease(
            leaseId: context.leaseId,
            sessionId: context.sessionId,
            requiredMode: .input
        )

        // Cross-check optional explicit `target` against the active lease target.
        if let requestedTarget {
            let appMatches = (requestedTarget.appId == lease.target.appId)
            let windowMatches = (requestedTarget.windowId == nil || lease.target.windowId == nil || requestedTarget.windowId == lease.target.windowId)
            guard appMatches && windowMatches else {
                throw ComputerAPIError(
                    httpStatus: 409,
                    code: "stale_observation",
                    message: "Requested target '\(requestedTarget.appId)' does not match active lease target '\(lease.target.appId)'.",
                    retryable: false
                )
            }
        }

        guard AXIsProcessTrusted() else {
            throw ComputerAPIError(
                httpStatus: 403,
                code: "permission_denied",
                message: "Accessibility permission is required to send desktop input.",
                details: ["permission": .string("accessibility")]
            )
        }

        let target = lease.target
        let isKeyboardAction: Bool
        switch action {
        case .type, .key, .pasteText, .axAction(_, _, .setValue, _):
            isKeyboardAction = true
        default:
            isKeyboardAction = false
        }

        // Check both lease target and current frontmost app against PolicyEngine + Secure Input.
        let secureEnabled = IsSecureEventInputEnabled()
        let focusedSecure = isKeyboardAction ? axEngine.isFocusedElementSecure(target: target) : false

        let targetDecision = policy.evaluateInput(
            bundleId: target.appId,
            windowTitle: nil,
            isSecureInputEnabled: isKeyboardAction && secureEnabled,
            isFocusedFieldSecure: focusedSecure
        )
        if case let .deny(code, message) = targetDecision {
            throw ComputerAPIError(httpStatus: 403, code: code, message: message)
        }

        if let frontmost = axEngine.frontmostAppId() {
            let frontDecision = policy.evaluateInput(
                bundleId: frontmost,
                windowTitle: nil,
                isSecureInputEnabled: isKeyboardAction && secureEnabled,
                isFocusedFieldSecure: focusedSecure
            )
            if case let .deny(code, message) = frontDecision {
                throw ComputerAPIError(httpStatus: 403, code: code, message: message)
            }
        }

        return lease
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
        let beforeSig = (settle != .none) ? axEngine.currentTreeSignature(for: lease.target) : nil

        var resolvedPoint: PixelPoint?
        var targetRef: String?
        var presentedAt: TimeInterval?
        let target = lease.target.windowId != nil ? lease.target : requestedTarget ?? lease.target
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
                expectedTarget: requestedTarget ?? lease.target
            )
            resolvedPoint = nativePt
            let anchor = cursorOverlay.flatMap { _ in axEngine.cursorAnchor(target: target, point: desktopPt) }
            try revalidate()
            try performClick(at: desktopPt, button: button, clickCount: 1, modifiers: modifiers)
            presentedAt = await show(anchor)

        case let .doubleClick(observationId, frameId, x, y, button, modifiers):
            let (nativePt, desktopPt) = try resolveDesktopPoint(
                observationId: observationId,
                frameId: frameId,
                x: x,
                y: y,
                expectedTarget: requestedTarget ?? lease.target
            )
            resolvedPoint = nativePt
            let anchor = cursorOverlay.flatMap { _ in axEngine.cursorAnchor(target: target, point: desktopPt) }
            try revalidate()
            try performClick(at: desktopPt, button: button, clickCount: 2, modifiers: modifiers)
            presentedAt = await show(anchor)

        case let .drag(observationId, frameId, startX, startY, endX, endY, button, durationMs, modifiers):
            let (_, startDesktop) = try resolveDesktopPoint(
                observationId: observationId,
                frameId: frameId,
                x: startX,
                y: startY,
                expectedTarget: requestedTarget ?? lease.target
            )
            let (endNative, endDesktop) = try resolveDesktopPoint(
                observationId: observationId,
                frameId: frameId,
                x: endX,
                y: endY,
                expectedTarget: requestedTarget ?? lease.target
            )
            resolvedPoint = endNative
            try await performDrag(
                lease: lease,
                target: target,
                label: label,
                from: startDesktop,
                to: endDesktop,
                button: button,
                durationMs: durationMs,
                modifiers: modifiers
            )
            // Commit the final frame only *after* the held mouse and modifiers are up. We
            // never await rendering while dragging, or leave a queued last sample at release.
            if cursorOverlay != nil {
                let anchor = axEngine.cursorAnchor(target: target, point: endDesktop)
                await showCursor(mode: .pointer, anchor: anchor, label: label, target: target, lease: lease)
            }

        case let .scroll(observationId, frameId, x, y, deltaX, deltaY, modifiers):
            let (nativePt, desktopPt) = try resolveDesktopPoint(
                observationId: observationId,
                frameId: frameId,
                x: x,
                y: y,
                expectedTarget: requestedTarget ?? lease.target
            )
            resolvedPoint = nativePt
            let anchor = cursorOverlay.flatMap { _ in axEngine.cursorAnchor(target: target, point: desktopPt) }
            try revalidate()
            try performScroll(at: desktopPt, deltaX: deltaX, deltaY: deltaY, modifiers: modifiers)
            presentedAt = await show(anchor)

        case .type, .key, .pasteText:
            presentedAt = await show(cursorOverlay.flatMap { _ in axEngine.focusedCursorAnchor(target: target) })
            try revalidate()
            switch action {
            case let .type(_, text): try await performType(lease: lease, text: text)
            case let .key(_, keys): try performKeyChord(keys: keys)
            case let .pasteText(_, text, keys, _): try await performPasteText(lease: lease, text: text, keys: keys)
            default: break
            }

        case let .wait(_, durationMs):
            presentedAt = await show(cursorOverlay.flatMap { _ in axEngine.cursorAnchor(target: target) })
            try await sleepCheckingLease(lease: lease, durationMs: durationMs)

        case let .axAction(_, ref, axOp, value):
            targetRef = ref
            let anchor = try axEngine.performAXAction(
                target: target, ref: ref, operation: axOp, value: value,
                captureAnchor: cursorOverlay != nil, beforeDispatch: revalidate
            )
            presentedAt = await show(anchor)

        case let .waitUntil(_, until, match, timeoutMs):
            presentedAt = await show(cursorOverlay.flatMap { _ in axEngine.cursorAnchor(target: target) })
            try await performWaitUntil(lease: lease, until: until, match: match, timeoutMs: timeoutMs)
        }

        // Optional settle wait
        var didSettle = false
        if settle != .none {
            didSettle = try await settleAfterAction(lease: lease, mode: settle, priorSignature: beforeSig)
        }

        let postObs: ObservationResult? = returnDiff
            ? buildPostDiffObservation(target: lease.target, baseObservationId: action.observationId)
            : nil

        let elapsedMs = max(0.0, Date().timeIntervalSince(startTime) * 1000.0)
        let receipt = ActionReceipt(
            actionKind: action.kind,
            observationId: action.observationId,
            ok: true,
            elapsedMs: elapsedMs,
            resolvedPoint: resolvedPoint,
            targetRef: targetRef,
            settled: didSettle,
            settleMode: settle.rawValue,
            newObservationId: postObs?.observationId,
            postObservation: postObs
        )
        return (receipt, presentedAt)
    }

    private func buildPostDiffObservation(target: Target, baseObservationId: String) -> ObservationResult? {
        let obsId = "obs_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(16).lowercased())"
        guard let axRes = try? axEngine.observeAX(
            target: target,
            observationId: obsId,
            mode: .axDiff,
            baseObservationId: baseObservationId,
            maxDepth: 10,
            lineBudget: 400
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
        if meta.target.appId != expectedTarget.appId {
            throw ComputerAPIError(
                httpStatus: 409,
                code: "stale_observation",
                message: "Frame '\(frameId)' belongs to '\(meta.target.appId)', not target '\(expectedTarget.appId)'.",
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

    private func performClick(
        at point: CGPoint,
        button: MouseButton,
        clickCount: Int,
        modifiers: [String]
    ) throws {
        let source = CGEventSource(stateID: .hidSystemState)
        let modFlags = try modifierFlags(for: modifiers)
        let (downType, upType, cgBtn) = mouseEventTypes(for: button)

        physicalMonitor.noteSyntheticPointerTarget(point)

        try withHeldModifiers(modifiers, source: source) {
            if let moveEv = CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: cgBtn) {
                moveEv.flags = modFlags
                tagAndPost(moveEv)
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
                tagAndPost(down)
                usleep(12_000)
                tagAndPost(up)
                if step < clickCount {
                    usleep(40_000)
                }
            }
        }
    }

    private func performDrag(
        lease: LeaseInfo,
        target: Target,
        label: String,
        from start: CGPoint,
        to end: CGPoint,
        button: MouseButton,
        durationMs: Int,
        modifiers: [String]
    ) async throws {
        let source = CGEventSource(stateID: .hidSystemState)
        let modFlags = try modifierFlags(for: modifiers)
        let (downType, upType, cgBtn) = mouseEventTypes(for: button)
        let dragType: CGEventType
        switch button {
        case .left: dragType = .leftMouseDragged
        case .right: dragType = .rightMouseDragged
        case .middle: dragType = .otherMouseDragged
        }

        let steps = max(8, min(120, durationMs / 16))
        let stepNs = UInt64(max(4_000_000, (durationMs * 1_000_000) / steps))

        if cursorOverlay != nil {
            let anchor = axEngine.cursorAnchor(target: target, point: start)
            await showCursor(mode: .dragOpen, anchor: anchor, label: label, target: target, lease: lease)
        }
        try Task.checkCancellation()
        _ = try leaseManager.validate(leaseId: lease.leaseId, sessionId: lease.sessionId, requiredMode: .input)
        // Press held modifiers before mouseDown, always releasing both mouseUp and modifiers on exit.
        let modCodes = try modifiers.map { try keyCode(for: $0) }
        for code in modCodes {
            if let ev = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true) {
                tagAndPost(ev)
            }
        }
        defer {
            let finalLoc = CGEvent(source: nil)?.location ?? end
            if let up = CGEvent(mouseEventSource: source, mouseType: upType, mouseCursorPosition: finalLoc, mouseButton: cgBtn) {
                tagAndPost(up)
            }
            for code in modCodes.reversed() {
                if let ev = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false) {
                    tagAndPost(ev)
                }
            }
        }

        physicalMonitor.noteSyntheticPointerTarget(start)
        if let move = CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: start, mouseButton: cgBtn) {
            move.flags = modFlags
            tagAndPost(move)
        }
        if let down = CGEvent(mouseEventSource: source, mouseType: downType, mouseCursorPosition: start, mouseButton: cgBtn) {
            down.flags = modFlags
            tagAndPost(down)
        }
        // While the button is down, sample the actual path without waiting for rendering.
        func showDrag(at point: CGPoint) {
            guard cursorOverlay != nil else { return }
            let visible = axEngine.cursorAnchor(target: target, point: point)
            emitCursor(mode: .dragClosed, anchor: visible, label: label, target: target, lease: lease)
        }
        showDrag(at: start)

        for i in 1...steps {
            // Re-check lease / user interruption mid-drag!
            _ = try leaseManager.validate(leaseId: lease.leaseId, sessionId: lease.sessionId, requiredMode: .input)
            let t = CGFloat(i) / CGFloat(steps)
            let pt = CGPoint(
                x: start.x + (end.x - start.x) * t,
                y: start.y + (end.y - start.y) * t
            )
            physicalMonitor.noteSyntheticPointerTarget(pt)
            showDrag(at: pt)
            _ = try leaseManager.validate(leaseId: lease.leaseId, sessionId: lease.sessionId, requiredMode: .input)
            if let dragEv = CGEvent(mouseEventSource: source, mouseType: dragType, mouseCursorPosition: pt, mouseButton: cgBtn) {
                dragEv.flags = modFlags
                tagAndPost(dragEv)
            }
            try await Task.sleep(nanoseconds: stepNs)
        }
        // Re-validate lease AFTER the final drag sleep so interrupting or releasing the lease
        // during the last step NEVER resurrects the cursor with `.pointer`!
        _ = try leaseManager.validate(leaseId: lease.leaseId, sessionId: lease.sessionId, requiredMode: .input)
    }

    // MARK: - Agent Cursor Overlay

    /// Enter the renderer on main before acknowledging the action. Otherwise an immediate
    /// explicit release (or the next batch step) can invalidate a still-queued presentation.
    @MainActor
    @discardableResult
    func showCursor(mode: CursorMode, anchor: CursorAnchor?, label: String, target: Target, lease: LeaseInfo) -> TimeInterval? {
        guard cursorOverlay != nil else { return nil }
        // Re-check the same window after synthesis and the hop to main. A moved window or
        // a newly obscured point must not leave a click on the app now occupying that spot.
        let visible = anchor.flatMap { candidate -> CursorAnchor? in
            let current = axEngine.cursorAnchor(target: target, point: candidate.point, windowBounds: candidate.window.bounds)
            return current == candidate ? candidate : nil
        }
        return emitCursor(mode: mode, anchor: visible, label: label, target: target, lease: lease)
    }

    @discardableResult
    private func emitCursor(mode: CursorMode, anchor: CursorAnchor?, label: String, target: Target, lease: LeaseInfo) -> TimeInterval? {
        guard let cursorOverlay, !Task.isCancelled else { return nil }
        let isClick = mode == .click || mode == .doubleClick
        // Prepare the public fallback once, never resolve app names in the frame loop.
        let status = anchor == nil || isClick ? axEngine.appScopedIntent(target: target, label: label) : label
        let click = isClick ? anchor.map { CursorClickTarget(anchor: $0, status: status) } : nil
        let emitted = LeaseBoundCursorEmitter.emitIfLeaseValid(leaseManager: leaseManager, lease: lease) { leaseGuard in
            // A nil point is an explicitly unanchored app receipt, never the last point or
            // the physical pointer. It must not display a pointer, caret, or click ripple.
            cursorOverlay.showAction(mode: mode, at: anchor?.point, label: anchor == nil ? status : label,
                                     click: click, leaseGuard: leaseGuard)
        }
        return emitted ? ProcessInfo.processInfo.systemUptime : nil
    }

    private func performScroll(
        at point: CGPoint,
        deltaX: Int,
        deltaY: Int,
        modifiers: [String]
    ) throws {
        let source = CGEventSource(stateID: .hidSystemState)
        let modFlags = try modifierFlags(for: modifiers)
        physicalMonitor.noteSyntheticPointerTarget(point)

        try withHeldModifiers(modifiers, source: source) {
            if let move = CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left) {
                move.flags = modFlags
                tagAndPost(move)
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
            tagAndPost(scroll)
        }
    }

    // MARK: - Keyboard Primitives

    private func performType(lease: LeaseInfo, text: String) async throws {
        let source = CGEventSource(stateID: .hidSystemState)
        let utf16 = Array(text.utf16)

        // Chunk typing in small runs so we re-verify lease & Secure Input during long strings.
        var idx = 0
        while idx < utf16.count {
            _ = try leaseManager.validateLease(leaseId: lease.leaseId, sessionId: lease.sessionId, requiredMode: .input)
            if IsSecureEventInputEnabled() {
                throw ComputerAPIError(
                    httpStatus: 403,
                    code: "secure_input_active",
                    message: "macOS Secure Event Input became active mid-typing; keyboard injection aborted."
                )
            }
            let unit = utf16[idx]
            if unit == 0x000A || unit == 0x000D {
                // Newline / CR -> Return key
                try postKeyPress(keyCode: CGKeyCode(kVK_Return), flags: [], source: source)
                idx += 1
            } else if unit == 0x0009 {
                try postKeyPress(keyCode: CGKeyCode(kVK_Tab), flags: [], source: source)
                idx += 1
            } else {
                var chunk: [UniChar] = [unit]
                // Keep UTF-16 surrogate pairs together.
                if (0xD800...0xDBFF).contains(unit), idx + 1 < utf16.count {
                    chunk.append(utf16[idx + 1])
                    idx += 2
                } else {
                    idx += 1
                }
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
                tagAndPost(down)
                tagAndPost(up)
            }
            if idx % 16 == 0 {
                try await Task.sleep(nanoseconds: 4_000_000)
            }
        }
    }

    private func performKeyChord(keys: [String]) throws {
        let source = CGEventSource(stateID: .hidSystemState)
        var modCodes: [CGKeyCode] = []
        var nonModCodes: [(key: String, code: CGKeyCode, needsShift: Bool)] = []
        var flags: CGEventFlags = []

        for raw in keys {
            let lower = raw.lowercased()
            if let flag = Self.modifierFlagMap[lower], let code = Self.canonicalKeyCodeMap[lower] {
                flags.insert(flag)
                modCodes.append(code)
            } else {
                let (code, needsShift) = try resolveKeyCodeWithShift(for: raw)
                if needsShift { flags.insert(.maskShift) }
                nonModCodes.append((raw, code, needsShift))
            }
        }

        // Press modifiers -> press non-modifier keys -> release reversed.
        for code in modCodes {
            if let ev = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true) {
                ev.flags = flags
                tagAndPost(ev)
            }
        }
        defer {
            for code in modCodes.reversed() {
                if let ev = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false) {
                    tagAndPost(ev)
                }
            }
        }

        for item in nonModCodes {
            try postKeyPress(keyCode: item.code, flags: flags, source: source)
        }
    }

    private func performPasteText(lease: LeaseInfo, text: String, keys: [String]) async throws {
        // Policy is strictly "overwrite": write text onto general pasteboard and dispatch explicit chord.
        await MainActor.run {
            let pb = NSPasteboard.general
            pb.clearContents()
            pb.setString(text, forType: .string)
        }
        _ = try leaseManager.validateLease(leaseId: lease.leaseId, sessionId: lease.sessionId, requiredMode: .input)
        if IsSecureEventInputEnabled() {
            throw ComputerAPIError(
                httpStatus: 403,
                code: "secure_input_active",
                message: "macOS Secure Event Input is active; paste chord refused."
            )
        }
        try performKeyChord(keys: keys)
    }

    // MARK: - Wait & WaitUntil & Settle

    private func sleepCheckingLease(lease: LeaseInfo, durationMs: Int) async throws {
        let deadline = Date().addingTimeInterval(Double(durationMs) / 1000.0)
        while Date() < deadline {
            _ = try leaseManager.validateLease(leaseId: lease.leaseId, sessionId: lease.sessionId, requiredMode: .input)
            let remaining = deadline.timeIntervalSinceNow
            if remaining <= 0 { break }
            let slice = min(remaining, 0.1)
            try await Task.sleep(nanoseconds: UInt64(slice * 1_000_000_000))
        }
    }

    private func performWaitUntil(
        lease: LeaseInfo,
        until: WaitUntilCondition,
        match: String?,
        timeoutMs: Int
    ) async throws {
        let deadline = Date().addingTimeInterval(Double(timeoutMs) / 1000.0)
        let baselineSig = axEngine.currentTreeSignature(for: lease.target)

        while Date() < deadline {
            _ = try leaseManager.validateLease(leaseId: lease.leaseId, sessionId: lease.sessionId, requiredMode: .input)
            if axEngine.checkWaitCondition(
                target: lease.target,
                until: until,
                match: match,
                baselineSignature: baselineSig
            ) {
                return
            }
            try await Task.sleep(nanoseconds: 100_000_000) // 100 ms poll
        }

        throw ComputerAPIError(
            httpStatus: 408,
            code: "wait_timeout",
            message: "Condition '\(until.rawValue)' did not become true within \(timeoutMs)ms.",
            retryable: true
        )
    }

    private func settleAfterAction(lease: LeaseInfo, mode: SettleMode, priorSignature: String?) async throws -> Bool {
        switch mode {
        case .none:
            return false
        case .change:
            let deadline = Date().addingTimeInterval(1.0)
            while Date() < deadline {
                let current = axEngine.currentTreeSignature(for: lease.target)
                if current != priorSignature { return true }
                try await Task.sleep(nanoseconds: 50_000_000)
            }
            return false
        case .idle:
            // Wait up to 1.5s until two consecutive 120ms samples have identical AX tree signatures.
            let deadline = Date().addingTimeInterval(1.5)
            var last = axEngine.currentTreeSignature(for: lease.target)
            while Date() < deadline {
                try await Task.sleep(nanoseconds: 120_000_000)
                let current = axEngine.currentTreeSignature(for: lease.target)
                if current == last { return true }
                last = current
            }
            return false
        }
    }

    // MARK: - Helpers

    private func postKeyPress(keyCode: CGKeyCode, flags: CGEventFlags, source: CGEventSource?) throws {
        guard let down = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: true),
              let up = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: false)
        else {
            throw ComputerAPIError(httpStatus: 500, code: "event_failed", message: "Failed to synthesize keyboard event.")
        }
        down.flags = flags
        up.flags = flags
        tagAndPost(down)
        usleep(8_000)
        tagAndPost(up)
    }

    private func tagAndPost(_ event: CGEvent) {
        event.setIntegerValueField(.eventSourceUserData, value: PhysicalInputMonitor.syntheticEventTag)
        event.post(tap: .cghidEventTap)
    }

    private func withHeldModifiers(
        _ modifiers: [String],
        source: CGEventSource?,
        body: () throws -> Void
    ) throws {
        let codes = try modifiers.map { try keyCode(for: $0) }
        for code in codes {
            if let ev = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true) {
                tagAndPost(ev)
            }
        }
        defer {
            for code in codes.reversed() {
                if let ev = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false) {
                    tagAndPost(ev)
                }
            }
        }
        try body()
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
        guard let code = Self.canonicalKeyCodeMap[lower] else {
            throw ComputerAPIError(httpStatus: 400, code: "invalid_key", message: "Unmapped canonical key '\(canonical)'.")
        }
        return code
    }

    private func resolveKeyCodeWithShift(for raw: String) throws -> (CGKeyCode, Bool) {
        let lower = raw.lowercased()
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

    private func wrapBatchFailure(
        httpStatus: Int,
        code: String,
        message: String,
        retryable: Bool,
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
        return ComputerAPIError(
            httpStatus: httpStatus,
            code: code,
            message: message,
            retryable: retryable,
            details: [
                "receipts": receiptsJSON,
                "completed": .integer(receipts.count),
                "failed_index": .integer(failedIndex),
                "remaining": .integer(max(0, total - receipts.count)),
            ]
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
