import AppKit
import ApplicationServices
import Carbon
import CoreGraphics
import Foundation
import ComputerCore

extension Rect {
    var cgRect: CGRect { CGRect(x: x, y: y, width: width, height: height) }
}

/// Batched, timeout-bounded, event-invalidated macOS Accessibility (AX) observation and action engine.
///
/// Design highlights:
/// - **Tier 0 only**: NEVER invokes ScreenCaptureKit or Screen Recording APIs.
/// - **Batched IPC**: uses `AXUIElementCopyMultipleAttributeValues` to fetch role, subrole,
///   title, description, value, enabled, focused, position, size, and children in one Mach message
///   per node instead of 8–10 sequential IPC calls.
/// - **Timeout-bounded**: sets `AXUIElementSetMessagingTimeout` (1.0s) on every target app element
///   so a hung desktop application can never wedge the companion daemon.
/// - **Electron/Chromium enablement**: asserts `AXEnhancedUserInterface` and `AXManualAccessibility`
///   so Electron, Chrome, VS Code, and Slack expose complete semantic trees.
/// - **AXObserver invalidation**: subscribes to target app mutations and marks `AXDiffEngine` stale
///   when windows close or structural notifications arrive.
/// - **Strict safety**: redacts `AXSecureTextField` nodes via `PolicyEngine` and refuses hard-denied
///   security/TCC/Keychain/self surfaces unconditionally.
public final class AccessibilityEngine: @unchecked Sendable {
    public static let messagingTimeoutSeconds: Float = 1.0
    public static let defaultMaxDepth: Int = 12
    public static let maxNodeTraversalCap: Int = 2500

    private static let batchedAttributes: [String] = [
        kAXRoleAttribute,
        kAXSubroleAttribute,
        kAXTitleAttribute,
        kAXDescriptionAttribute,
        kAXValueAttribute,
        kAXEnabledAttribute,
        kAXFocusedAttribute,
        kAXPositionAttribute,
        kAXSizeAttribute,
        kAXChildrenAttribute,
        kAXIdentifierAttribute,
        kAXPlaceholderValueAttribute,
    ]

    private let policy: PolicyEngine
    private let diffEngine: AXDiffEngine
    private let focusEpoch: FocusEpochTracker
    private let lock = NSLock()
    private let mutationCond = NSCondition()
    private var axMutationSeq: UInt64 = 0

    /// Active AXObservers keyed by PID so we don't leak duplicate observers.
    private var observersByPID: [pid_t: (observer: AXObserver, target: Target)] = [:]

    public init(
        policy: PolicyEngine,
        diffEngine: AXDiffEngine,
        focusEpoch: FocusEpochTracker = FocusEpochTracker()
    ) {
        self.policy = policy
        self.diffEngine = diffEngine
        self.focusEpoch = focusEpoch
    }

    deinit {
        lock.lock()
        let observers = observersByPID
        observersByPID.removeAll()
        lock.unlock()
        for (_, entry) in observers {
            let source = AXObserverGetRunLoopSource(entry.observer)
            CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes)
        }
    }

    // MARK: - Permissions & Displays

    /// Strictly read-only Accessibility permission preflight (zero prompts!).
    public func accessibilityPermissionState() -> PermissionState {
        AXIsProcessTrusted() ? .granted : .denied
    }

    /// Returns all active displays with top-left logical desktop bounds (AppKit Y-flip normalized once!).
    public func listDisplays() -> [Display] {
        let mainHeight = Double(CGDisplayBounds(CGMainDisplayID()).height)
        return NSScreen.screens.compactMap { screen -> Display? in
            guard let num = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber else {
                return nil
            }
            let displayID = CGDirectDisplayID(num.uint32Value)
            let cgBounds = CGDisplayBounds(displayID)
            let mode = CGDisplayCopyDisplayMode(displayID)
            let nativeW = mode?.pixelWidth ?? Int(cgBounds.width * screen.backingScaleFactor)
            let nativeH = mode?.pixelHeight ?? Int(cgBounds.height * screen.backingScaleFactor)
            let scaleX = cgBounds.width > 0 ? Double(nativeW) / Double(cgBounds.width) : Double(screen.backingScaleFactor)
            let scaleY = cgBounds.height > 0 ? Double(nativeH) / Double(cgBounds.height) : Double(screen.backingScaleFactor)

            // CGDisplayBounds is already in top-left Quartz global display space!
            // Keep mainHeight referenced to document the single-point normalization invariant.
            _ = mainHeight
            let rect = Rect(
                x: Double(cgBounds.origin.x),
                y: Double(cgBounds.origin.y),
                width: Double(cgBounds.size.width),
                height: Double(cgBounds.size.height)
            )
            return Display(
                displayId: String(displayID),
                bounds: rect,
                nativeWidth: max(1, nativeW),
                nativeHeight: max(1, nativeH),
                scaleX: scaleX,
                scaleY: scaleY
            )
        }
    }

    /// Converts an AppKit bottom-left screen rect to top-left logical desktop coordinates ONCE.
    public static func appKitToTopLeft(_ rect: CGRect) -> Rect {
        let primaryHeight = CGDisplayBounds(CGMainDisplayID()).height
        let topLeftY = primaryHeight - rect.maxY
        return Rect(
            x: Double(rect.origin.x),
            y: Double(topLeftY),
            width: Double(rect.size.width),
            height: Double(rect.size.height)
        )
    }

    /// Converts a top-left Quartz/desktop rect to AppKit bottom-left coordinates ONCE.
    public static func topLeftToAppKit(_ rect: CGRect) -> CGRect {
        let primaryHeight = CGDisplayBounds(CGMainDisplayID()).height
        let appKitY = primaryHeight - rect.origin.y - rect.size.height
        return CGRect(x: rect.origin.x, y: appKitY, width: rect.size.width, height: rect.size.height)
    }

    // MARK: - App Enumeration, Focus, Launch

    public func frontmostAppBundleID() -> String? {
        NSWorkspace.shared.frontmostApplication?.bundleIdentifier
    }

    /// Lists running GUI applications and their visible on-screen windows using `NSWorkspace`
    /// and `CGWindowListCopyWindowInfo` (Tier 0 metadata — zero Screen Recording).
    public func listApps() -> AppsResult {
        let frontPID = NSWorkspace.shared.frontmostApplication?.processIdentifier
        let windowList = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]) ?? []

        var windowsByPID: [pid_t: [AppWindowInfo]] = [:]
        var focusedWindowId: String?

        for dict in windowList {
            guard let pidNum = dict[kCGWindowOwnerPID as String] as? NSNumber,
                  let winNum = dict[kCGWindowNumber as String] as? NSNumber
            else { continue }
            let layer = (dict[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
            // Include standard application windows (layer 0) and sheets/panels (layer 0..3).
            if layer < 0 || layer > 3 { continue }

            let pid = pid_t(pidNum.int32Value)
            let winId = String(winNum.uint32Value)
            let title = (dict[kCGWindowName as String] as? String) ?? ""
            var bounds: Rect?
            if let boundsDict = dict[kCGWindowBounds as String] as? NSDictionary {
                var cgRect = CGRect.zero
                if CGRectMakeWithDictionaryRepresentation(boundsDict, &cgRect) {
                    if cgRect.width < 1 || cgRect.height < 1 { continue }
                    bounds = Rect(
                        x: Double(cgRect.origin.x),
                        y: Double(cgRect.origin.y),
                        width: Double(cgRect.size.width),
                        height: Double(cgRect.size.height)
                    )
                }
            }
            let isFrontWindow = (pid == frontPID && focusedWindowId == nil)
            if isFrontWindow {
                focusedWindowId = winId
            }
            windowsByPID[pid, default: []].append(
                AppWindowInfo(
                    windowId: winId,
                    title: title,
                    bounds: bounds ?? Rect(x: 0, y: 0, width: 0, height: 0),
                    focused: isFrontWindow,
                    minimized: false
                )
            )
        }

        let runningApps = NSWorkspace.shared.runningApplications
            .compactMap { app -> AppInfo? in
                let pid = app.processIdentifier
                let appWindows = windowsByPID[pid] ?? []
                guard WindowPIDResolver.shouldListApp(
                    bundleId: app.bundleIdentifier,
                    isRegularActivationPolicy: app.activationPolicy == .regular,
                    hasVisibleWindows: !appWindows.isEmpty,
                    isTerminated: app.isTerminated
                ), let bundleId = app.bundleIdentifier else {
                    return nil
                }
                return AppInfo(
                    appId: bundleId,
                    name: app.localizedName ?? bundleId,
                    pid: pid,
                    frontmost: pid == frontPID,
                    windows: appWindows
                )
            }
            .sorted {
                let cmp = $0.name.localizedCaseInsensitiveCompare($1.name)
                return cmp == .orderedSame ? $0.pid < $1.pid : cmp == .orderedAscending
            }

        return AppsResult(apps: runningApps, focusedWindowId: focusedWindowId)
    }

    public func focusApp(target: Target) throws -> AppsResult {
        if case let .deny(code, msg) = policy.evaluateInput(target: target, isSecureEventInputEnabled: false) {
            throw ComputerAPIError(httpStatus: 403, code: code, message: msg)
        }
        let app = try resolveRunningApp(target: target)
        if app.isHidden {
            app.unhide()
        }
        let activated = app.activate(options: [.activateAllWindows])
        if !activated {
            // Best-effort raise via AX if activate returned false.
            if AXIsProcessTrusted() {
                let axApp = AXUIElementCreateApplication(app.processIdentifier)
                AXUIElementSetMessagingTimeout(axApp, Self.messagingTimeoutSeconds)
                AXUIElementSetAttributeValue(axApp, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
            }
        }
        // If a specific window_id was requested, raise it via AX if available.
        if let windowId = target.windowId, AXIsProcessTrusted() {
            if let windowEl = findAXWindow(pid: app.processIdentifier, windowId: windowId) {
                AXUIElementPerformAction(windowEl, kAXRaiseAction as CFString)
            }
        }
        return listApps()
    }

    public func launchApp(target: Target) async throws -> AppsResult {
        if case let .deny(code, msg) = policy.evaluateInput(target: target, isSecureEventInputEnabled: false) {
            throw ComputerAPIError(httpStatus: 403, code: code, message: msg)
        }
        if let winId = target.windowId, !winId.isEmpty {
            let existing = try resolveRunningApp(target: target)
            existing.unhide()
            existing.activate(options: [.activateAllWindows])
            return listApps()
        }
        if let existing = findRunningApp(bundleId: target.appId) {
            existing.unhide()
            existing.activate(options: [.activateAllWindows])
            return listApps()
        }
        guard let appURL = NSWorkspace.shared.urlForApplication(withBundleIdentifier: target.appId) else {
            throw ComputerAPIError(
                httpStatus: 404,
                code: "app_not_found",
                message: "No installed macOS application found for bundle ID '\(target.appId)'."
            )
        }
        let config = NSWorkspace.OpenConfiguration()
        config.activates = true
        _ = try await NSWorkspace.shared.openApplication(at: appURL, configuration: config)
        return listApps()
    }

    // MARK: - AX Observation (Tier 0)

    /// Captures a semantic AX tree (`mode: "ax"` or `"ax_diff"`) with zero Screen Recording calls.
    public func observeAX(
        target: Target,
        observationId: String,
        mode: ObserveMode,
        baseObservationId: String?,
        maxDepth: Int?,
        lineBudget: Int?
    ) throws -> (tree: AXTree, windowTitle: String?, windowBounds: Rect?) {
        let capture = try captureAX(target: target, maxDepth: maxDepth)
        let (tree, _) = diffEngine.buildTree(
            target: target, observationId: observationId, rawNodes: capture.nodes,
            requestedDiff: mode == .axDiff, baseObservationId: mode == .axDiff ? baseObservationId : nil,
            lineBudget: lineBudget, truncated: capture.truncated, controls: capture.controls
        )
        return (tree, capture.title, capture.bounds)
    }

    private struct Capture {
        let nodes: [RawAXNode]
        let controls: [String: AXControl]
        let truncated: Bool
        let title: String?
        let bounds: Rect?
    }

    // Polling is a private read: no public observation, new ref, cache
    // replacement, observer registration or AX-enablement write.
    private func captureAX(target: Target, maxDepth: Int?, probe: Bool = false) throws -> Capture {
        // Check policy first (hard deny-list).
        let windowMeta = findWindowMetadata(target: target)
        if case let .deny(code, msg) = policy.evaluateObservation(target: target, windowTitle: windowMeta?.title) {
            throw ComputerAPIError(httpStatus: 403, code: code, message: msg)
        }
        guard AXIsProcessTrusted() else {
            throw ComputerAPIError(
                httpStatus: 403,
                code: "permission_denied",
                message: "Accessibility permission is required for AX observation.",
                retryable: false,
                details: [
                    "permission": .string("accessibility"),
                    "state": .string("denied"),
                ]
            )
        }
        let runningApp = try resolveRunningApp(target: target)

        let pid = runningApp.processIdentifier
        let axApp = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(axApp, Self.messagingTimeoutSeconds)

        // Assert Chromium/Electron accessibility enablement so full trees are exposed.
        if !probe {
            assertEnhancedAccessibility(on: axApp)
            ensureObserverInstalled(pid: pid, target: target)
        }

        let rootElement: AXUIElement
        if let winId = target.windowId {
            guard let found = findAXWindow(pid: pid, windowId: winId) else {
                throw ComputerAPIError(
                    httpStatus: 404,
                    code: "window_not_found",
                    message: "Window '\(winId)' not found in '\(target.appId)'."
                )
            }
            rootElement = found
        } else {
            rootElement = focusedOrMainAXWindow(axApp: axApp) ?? axApp
        }

        // Check actual AX window title against consent/security sheet policy too.
        let resolvedTitle = copyStringAttribute(rootElement, attribute: kAXTitleAttribute as CFString) ?? windowMeta?.title
        if case let .deny(code, msg) = policy.evaluateObservation(target: target, windowTitle: resolvedTitle) {
            throw ComputerAPIError(httpStatus: 403, code: code, message: msg)
        }

        let depthLimit = max(1, min(maxDepth ?? Self.defaultMaxDepth, 32))
        var rawNodes: [RawAXNode] = []
        var identityToElement: [String: AXControl] = [:]
        var truncated = false

        traverse(
            element: rootElement,
            parentIdentity: nil,
            indexInParent: 0,
            pathPrefix: "0",
            depth: 0,
            maxDepth: depthLimit,
            rawNodes: &rawNodes,
            identityToElement: &identityToElement,
            truncated: &truncated
        )

        return Capture(nodes: rawNodes, controls: identityToElement, truncated: truncated, title: resolvedTitle,
                       bounds: probe ? nil : (copyBounds(rootElement) ?? windowMeta?.bounds))
    }

    /// Checks whether the currently focused AX element in the frontmost app is a secure text field.
    public func isFocusedElementSecureField() -> Bool {
        guard AXIsProcessTrusted() else { return false }
        let systemWide = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(systemWide, 0.3)
        var focusedObj: CFTypeRef?
        guard AXUIElementCopyAttributeValue(systemWide, kAXFocusedUIElementAttribute as CFString, &focusedObj) == .success,
              let focusedObj
        else {
            return false
        }
        let element = focusedObj as! AXUIElement
        let role = copyStringAttribute(element, attribute: kAXRoleAttribute as CFString) ?? ""
        let subrole = copyStringAttribute(element, attribute: kAXSubroleAttribute as CFString)
        return policy.isSecureAXField(role: role, subrole: subrole)
    }

    // MARK: - AX Actions

    @discardableResult
    public func performAXAction(
        target: Target,
        ref: String,
        operation: AXOperation,
        value: String?,
        captureAnchor: Bool = false,
        beforeDispatch: () throws -> Void = {},
        checkLease: () throws -> Void = {},
        backgroundPID: pid_t? = nil,
        background: Bool = false,
        scope: CursorScope = .app
    ) throws -> CursorAnchor? {
        let windowMeta = findWindowMetadata(target: target)
        let secureEnabled = IsSecureEventInputEnabled()
        if case let .deny(code, msg) = policy.evaluateInput(
            target: target,
            windowTitle: windowMeta?.title,
            isSecureEventInputEnabled: (background || operation == .setValue) ? secureEnabled : false
        ) {
            throw ComputerAPIError(httpStatus: 403, code: code, message: msg)
        }
        guard AXIsProcessTrusted() else {
            throw ComputerAPIError(
                httpStatus: 403,
                code: "permission_denied",
                message: "Accessibility permission is required to execute AX actions.",
                details: ["permission": .string("accessibility"), "state": .string("denied")]
            )
        }

        func staleRef() -> ComputerAPIError {
            ComputerAPIError(
                httpStatus: background ? 409 : 404,
                code: "stale_ref",
                message: "AX element ref '\(ref)' is missing or changed on '\(target.appId)'; re-observe first.",
                retryable: true
            )
        }
        guard let control = diffEngine.control(target: target, ref: ref) else { throw staleRef() }
        let element = control.element

        // Refuse setting or pressing secure password fields.
        let role = copyStringAttribute(element, attribute: kAXRoleAttribute as CFString) ?? ""
        let subrole = copyStringAttribute(element, attribute: kAXSubroleAttribute as CFString)
        if policy.isSecureAXField(role: role, subrole: subrole) {
            throw ComputerAPIError(
                httpStatus: 403,
                code: "secure_input_blocked",
                message: "Refusing AX operation '\(operation.rawValue)' on secure password field '\(ref)'."
            )
        }

        // Read the exact handle we will act on *after* policy checks. A second ref lookup
        // races a re-observe; reading only after AXPress can find a replacement tab instead.
        let effectiveScope: CursorScope = background ? .app : scope
        let anchor = captureAnchor ? cursorAnchor(target: target, element: element, caret: false, scope: effectiveScope) : nil
        // Visibility is presentation only: an occluded control can still
        // perform a semantic operation. Validate its *live* owner even if
        // feedback is disabled, and recheck the lease after all AX reads.
        if background {
            try checkLease()
            var pid: pid_t = 0
            var settable = DarwinBoolean(false)
            let allowed = operation == .press ? copyActionNames(element).contains(kAXPressAction)
                : operation == .setValue
                    && AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &settable) == .success
                    && settable.boolValue
            guard allowed, !role.isEmpty, let id = target.windowId,
                  AXUIElementGetPid(element, &pid) == .success, pid == backgroundPID,
                  findBundleId(pid: pid) == target.appId,
                  let window = owningWindow(element), !CFEqual(window, element),
                  let expected = findAXWindow(pid: pid, windowId: id), CFEqual(window, expected) else {
                throw staleRef()
            }
            if case let .deny(code, message) = policy.evaluateInput(
                target: target, windowTitle: copyStringAttribute(window, attribute: kAXTitleAttribute as CFString),
                isSecureEventInputEnabled: IsSecureEventInputEnabled()
            ) { throw ComputerAPIError(httpStatus: 403, code: code, message: message) }
        }
        try beforeDispatch()
        if background {
            // The provider may repurpose a view without any new observation.
            // Check this exact handle after slow policy reads, then verify the
            // ref wasn't retired concurrently and the lease is still current.
            guard liveControl(element, role: role) == control, diffEngine.control(target: target, ref: ref) == control else {
                throw staleRef()
            }
            try checkLease()
        }
        let err: AXError
        switch operation {
        case .press:
            err = AXUIElementPerformAction(element, kAXPressAction as CFString)
        case .showMenu:
            err = AXUIElementPerformAction(element, kAXShowMenuAction as CFString)
        case .raise:
            err = AXUIElementPerformAction(element, kAXRaiseAction as CFString)
        case .focus:
            err = AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        case .setValue:
            guard let value else {
                throw ComputerAPIError(
                    httpStatus: 400,
                    code: "invalid_params",
                    message: "ax_action 'set_value' requires a 'value' string."
                )
            }
            err = AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, value as CFTypeRef)
        }

        if err != .success {
            throw ComputerAPIError(
                httpStatus: 409,
                code: "ax_action_failed",
                message: "AX operation '\(operation.rawValue)' on '\(ref)' failed with AXError \(err.rawValue).",
                retryable: true
            )
        }
        // A successful press that moves or removes its own control still gets an app-scoped
        // receipt, never a stale ripple on the surface that replaced it.
        guard let anchor, (try? checkLease()) != nil,
              cursorAnchor(target: target, element: element, caret: false, scope: effectiveScope) == anchor else { return nil }
        return anchor
    }

    private func liveControl(_ element: AXUIElement, role: String) -> AXControl? {
        var attributes = [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute,
                          kAXIdentifierAttribute, kAXPlaceholderValueAttribute, kAXEnabledAttribute]
        if role == kAXButtonRole { attributes.append(kAXValueAttribute) }
        var result: CFArray?
        guard AXUIElementCopyMultipleAttributeValues(element, attributes as CFArray, [], &result) == .success,
              let values = result as? [Any], values.count == attributes.count,
              values[0] as? String == role, (values[6] as? Bool) != false else { return nil }
        let title = values[2] as? String
        let description = values[3] as? String
        let unnamed = Self.nonEmpty(title) == nil && Self.nonEmpty(description) == nil
        return AXControl(element: element, role: role, subrole: values[1] as? String, title: title,
                         description: description, identifier: values[4] as? String, placeholder: values[5] as? String,
                         buttonLabel: role == kAXButtonRole && unnamed ? Self.stringifyAXValue(values[7]) : nil)
    }

    // MARK: - Wait Until Predicates

    public func checkWaitCondition(
        target: Target,
        until: WaitCondition,
        match: String?,
        baselineSignature: String?
    ) -> Bool {
        switch until {
        case .windowTitle:
            guard let expected = match else { return false }
            if let meta = findWindowMetadata(target: target), meta.title.localizedCaseInsensitiveContains(expected) {
                return true
            }
            return false

        case .elementPresent:
            guard let match else { return false }
            return probe(target: target, match: match)?.found == true

        case .axChange:
            guard let baselineSignature, let current = currentTreeSignature(for: target) else { return false }
            return current != baselineSignature

        case .visualChange, .motionStop:
            // Handled directly by ScreenCaptureEngine's HFR ring buffer in InputEngine.performWaitUntil.
            return false
        }
    }

    public func currentAXMutationSeq() -> UInt64 {
        mutationCond.lock()
        defer { mutationCond.unlock() }
        return axMutationSeq
    }

    /// Blocks until an `AXObserver` mutation notification advances `axMutationSeq` past
    /// `afterSeq`, or until `timeoutMs` elapses. Wakes `settle: .change` in `<5 ms` instead
    /// of fixed 50 ms polling.
    public func waitForAXMutation(afterSeq: UInt64, timeoutMs: Int) -> Bool {
        let clampedMs = max(1, min(timeoutMs, 1_500))
        let deadline = Date().addingTimeInterval(Double(clampedMs) / 1000.0)
        mutationCond.lock()
        defer { mutationCond.unlock() }
        while axMutationSeq <= afterSeq {
            if !mutationCond.wait(until: deadline) {
                break
            }
        }
        return axMutationSeq > afterSeq
    }

    private func probe(target: Target, match: String? = nil) -> (signature: String?, found: Bool)? {
        try? diffEngine.probe(target: target, match: match) { depth in
            let capture = try captureAX(target: target, maxDepth: depth, probe: true)
            return (capture.nodes, capture.controls)
        }
    }

    public func currentTreeSignature(for target: Target) -> String? {
        probe(target: target)?.signature
    }

    public func frontmostAppId() -> String? {
        NSWorkspace.shared.frontmostApplication?.bundleIdentifier
    }

    public func isFocusedElementSecure(target: Target? = nil) -> Bool {
        if isFocusedElementSecureField() {
            return true
        }
        guard AXIsProcessTrusted(), let target,
              let app = findRunningApp(bundleId: target.appId, windowId: target.windowId) else {
            return false
        }
        let axApp = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(axApp, 0.3)
        var focusedRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(axApp, kAXFocusedUIElementAttribute as CFString, &focusedRef) == .success,
              let focusedRef
        else { return false }
        let el = focusedRef as! AXUIElement
        let role = copyStringAttribute(el, attribute: kAXRoleAttribute as CFString) ?? ""
        let subrole = copyStringAttribute(el, attribute: kAXSubroleAttribute as CFString)
        return policy.isSecureAXField(role: role, subrole: subrole)
    }

    /// Pure testable helper resolving the typing I-beam target point from AX caret bounds first,
    /// falling back to the focused element's midpoint ONLY when caret bounds are nil or empty.
    public static func resolveInsertionPoint(caretBounds: CGRect?, elementBounds: CGRect?) -> CGPoint? {
        CursorCaretGeometry.resolveInsertionPoint(caretBounds: caretBounds, elementBounds: elementBounds)
    }

    /// Resolves the PID of a running application matching `bundleId` (and optional `windowId`), if any.
    public func runningAppPID(bundleId: String, windowId: String? = nil) -> pid_t? {
        findRunningApp(bundleId: bundleId, windowId: windowId)?.processIdentifier
    }

    /// Resolves the PID of a running application for `target`, honoring `target.windowId` when set.
    public func runningAppPID(target: Target) -> pid_t? {
        runningAppPID(bundleId: target.appId, windowId: target.windowId)
    }

    /// Query only the target PID. A system-wide focused element may belong to the operator.
    func focusedCursorAnchor(target: Target, scope: CursorScope = .app) -> CursorAnchor? {
        guard let app = findRunningApp(bundleId: target.appId, windowId: target.windowId), app.isActive else { return nil }
        let axApp = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(axApp, 0.2)
        var focusedRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(axApp, kAXFocusedUIElementAttribute as CFString, &focusedRef) == .success,
              let focusedRef, CFGetTypeID(focusedRef) == AXUIElementGetTypeID() else { return nil }
        return cursorAnchor(target: target, element: focusedRef as! AXUIElement, caret: true, scope: scope)
    }

    private func resolveInsertionPoint(forFocusedElement element: AXUIElement) -> CGPoint? {
        let caretBounds = copyCaretBounds(for: element)
        let elementBounds = copyBounds(element).map {
            CGRect(x: $0.x, y: $0.y, width: $0.width, height: $0.height)
        }
        return Self.resolveInsertionPoint(caretBounds: caretBounds, elementBounds: elementBounds)
    }

    private func copyCaretBounds(for element: AXUIElement) -> CGRect? {
        var rangeRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXSelectedTextRangeAttribute as CFString, &rangeRef) == .success,
              let rangeRef,
              CFGetTypeID(rangeRef) == AXValueGetTypeID()
        else {
            return nil
        }
        let rangeVal = rangeRef as! AXValue
        var cfRange = CFRange(location: 0, length: 0)
        guard AXValueGetValue(rangeVal, .cfRange, &cfRange), cfRange.location >= 0 else {
            return nil
        }

        // Primary path: query exact bounds for the current selection/insertion CFRange.
        if let caretRect = copyBoundsForRange(element: element, rangeValue: rangeVal),
           CursorCaretGeometry.isValidCaretRect(caretRect)
        {
            return caretRect
        }

        // Chromium/Electron fallback: some web editors return empty bounds for a zero-length
        // range; probe the immediately preceding character and place the caret at its trailing edge.
        if cfRange.length == 0, cfRange.location > 0 {
            var prevRange = CFRange(location: cfRange.location - 1, length: 1)
            if let prevVal = AXValueCreate(.cfRange, &prevRange),
               let prevRect = copyBoundsForRange(element: element, rangeValue: prevVal),
               CursorCaretGeometry.isValidCaretRect(prevRect)
            {
                return CGRect(x: prevRect.maxX, y: prevRect.origin.y, width: 0, height: prevRect.height)
            }
        }

        return nil
    }

    private func copyBoundsForRange(element: AXUIElement, rangeValue: AXValue) -> CGRect? {
        var boundsRef: CFTypeRef?
        guard AXUIElementCopyParameterizedAttributeValue(
            element,
            kAXBoundsForRangeParameterizedAttribute as CFString,
            rangeValue,
            &boundsRef
        ) == .success,
              let boundsRef,
              CFGetTypeID(boundsRef) == AXValueGetTypeID()
        else {
            return nil
        }
        var cgRect = CGRect.zero
        guard AXValueGetValue(boundsRef as! AXValue, .cgRect, &cgRect) else {
            return nil
        }
        return cgRect
    }

    // MARK: - Cursor targeting (no pixels, no activation or input synthesis)

    private func owningWindow(_ element: AXUIElement) -> AXUIElement? {
        var ref: CFTypeRef?
        if AXUIElementCopyAttributeValue(element, kAXWindowAttribute as CFString, &ref) == .success,
           let ref, CFGetTypeID(ref) == AXUIElementGetTypeID() { return (ref as! AXUIElement) }
        return copyStringAttribute(element, attribute: kAXRoleAttribute as CFString) == kAXWindowRole ? element : nil
    }

    private func cursorAnchor(target: Target, element: AXUIElement, caret: Bool, scope: CursorScope) -> CursorAnchor? {
        var pid: pid_t = 0
        guard AXUIElementGetPid(element, &pid) == .success, findBundleId(pid: pid) == target.appId,
              let window = owningWindow(element), let bounds = copyBounds(window)?.cgRect else { return nil }
        let point = caret ? resolveInsertionPoint(forFocusedElement: element)
            : CursorCaretGeometry.resolveInsertionPoint(caretBounds: nil, elementBounds: copyBounds(element)?.cgRect)
        guard let point,
              let anchor = cursorAnchor(target: target, point: point, windowBounds: bounds, scope: scope),
              anchor.window.pid == pid,
              let verified = findAXWindow(pid: pid, windowId: anchor.window.id), CFEqual(verified, window) else { return nil }
        // A control can be clipped or covered even *inside* its window. Check the handle
        // (or a child label/icon), rather than just the window enclosing its bounds.
        if !caret && !CFEqual(window, element) {
            let app = AXUIElementCreateApplication(pid)
            AXUIElementSetMessagingTimeout(app, Self.messagingTimeoutSeconds)
            var hit: AXUIElement?
            guard AXUIElementCopyElementAtPosition(app, Float(point.x), Float(point.y), &hit) == .success,
                  let hit else { return nil }
            if !CFEqual(hit, element) {
                var parent: CFTypeRef?
                guard AXUIElementCopyAttributeValue(hit, kAXParentAttribute as CFString, &parent) == .success,
                      let parent, CFEqual(parent, element) else { return nil }
            }
        }
        return anchor
    }

    /// Include other windows of the same PID, sheets and higher layers as
    /// occluders. Only the click-through agent panel is transparent to this test.
    func cursorAnchor(target: Target, point: CGPoint? = nil, windowBounds: CGRect? = nil,
                      scope: CursorScope = .app) -> CursorAnchor? {
        guard let app = findRunningApp(bundleId: target.appId, windowId: target.windowId), !app.isHidden,
              let windows = Self.cursorWindows() else { return nil }
        let pid = app.processIdentifier
        if let windowBounds, CursorWindow.matchingAXWindow(pid: pid, id: target.windowId, bounds: windowBounds,
                                                          windows: windows) == nil { return nil }
        return CursorAnchor.resolve(
            pid: pid, frontmostPID: NSWorkspace.shared.frontmostApplication?.processIdentifier,
            windowID: target.windowId, windowBounds: windowBounds, point: point, windows: windows, scope: scope,
            onDisplay: Self.onDisplay
        )
    }

    private static func onDisplay(_ point: CGPoint) -> Bool {
        var count: UInt32 = 0
        var display: CGDirectDisplayID = 0
        return CGGetDisplaysWithPoint(point, 1, &display, &count) == .success && count != 0
    }

    /// Paint-time checks ask only for this window and its occluders, not
    /// descriptions for everything behind it. Never query AX on a frame tick.
    static func cursorWindows(aboveAndIncluding id: CGWindowID? = nil, includeOverlay: Bool = false) -> [CursorWindow]? {
        let options: CGWindowListOption = id == nil ? [.optionOnScreenOnly, .excludeDesktopElements]
            : [.optionOnScreenAboveWindow, .optionIncludingWindow, .excludeDesktopElements]
        guard let list = CGWindowListCopyWindowInfo(options, id ?? kCGNullWindowID) as? [NSDictionary] else { return nil }
        let panelID = AgentCursorPanel.overlayWindowID
        var windows: [CursorWindow] = []
        for row in list {
            guard let pid = (row[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
                  let number = (row[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
                  let layer = (row[kCGWindowLayer as String] as? NSNumber)?.intValue,
                  let alpha = row[kCGWindowAlpha as String] as? NSNumber,
                  let raw = row[kCGWindowBounds as String] as? NSDictionary else { return nil }
            if alpha.doubleValue == 0 || (!includeOverlay && pid == getpid() && number == panelID) { continue }
            // The relative-window option can explicitly include an off-Space
            // or minimized window; never infer its visibility from membership.
            if id == number && (row[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue != true { return nil }
            var rect = CGRect.zero
            guard CGRectMakeWithDictionaryRepresentation(raw, &rect) else { return nil }
            if rect.isEmpty { continue }
            windows.append(CursorWindow(pid: pid, id: String(number), bounds: rect, layer: layer))
        }
        return windows
    }

    static func isCursorAnchorVisible(_ anchor: CursorAnchor) -> Bool {
        let window = anchor.window
        guard let id = CGWindowID(window.id), let windows = cursorWindows(aboveAndIncluding: id) else { return false }
        return CursorAnchor.resolve(pid: window.pid, frontmostPID: NSWorkspace.shared.frontmostApplication?.processIdentifier,
                                    windowID: window.id, windowBounds: window.bounds, point: anchor.point,
                                    windows: windows, scope: .desktop, onDisplay: onDisplay) == anchor
    }

    func appScopedIntent(target: Target, label: String) -> String {
        guard let raw = findRunningApp(bundleId: target.appId, windowId: target.windowId)?.localizedName,
              let name = CursorFeedback.publicLabel(raw), name != target.appId else { return label }
        return AgentCursorView.appScopedIntent(name: name, intent: label)
    }

    /// Locates window metadata (title & bounds) from `CGWindowListCopyWindowInfo` (no AX or Screen Recording needed).
    public func findWindowMetadata(target: Target) -> (windowId: String, title: String, bounds: Rect?)? {
        guard let app = findRunningApp(bundleId: target.appId, windowId: target.windowId) else { return nil }
        let pid = app.processIdentifier
        let list = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]) ?? []
        for dict in list {
            guard let ownerPID = (dict[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
                  ownerPID == pid,
                  let winNum = dict[kCGWindowNumber as String] as? NSNumber
            else { continue }
            let winId = String(winNum.uint32Value)
            if let wanted = target.windowId, wanted != winId {
                continue
            }
            let layer = (dict[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
            if layer < 0 || layer > 3 { continue }
            let title = (dict[kCGWindowName as String] as? String) ?? ""
            var rect: Rect?
            if let boundsDict = dict[kCGWindowBounds as String] as? NSDictionary {
                var cgRect = CGRect.zero
                if CGRectMakeWithDictionaryRepresentation(boundsDict, &cgRect) {
                    rect = Rect(
                        x: Double(cgRect.origin.x),
                        y: Double(cgRect.origin.y),
                        width: Double(cgRect.size.width),
                        height: Double(cgRect.size.height)
                    )
                }
            }
            return (winId, title, rect)
        }
        return nil
    }

    // MARK: - Private AX Helpers

    private func traverse(
        element: AXUIElement,
        parentIdentity: String?,
        indexInParent: Int,
        pathPrefix: String,
        depth: Int,
        maxDepth: Int,
        rawNodes: inout [RawAXNode],
        identityToElement: inout [String: AXControl],
        truncated: inout Bool
    ) {
        if rawNodes.count >= Self.maxNodeTraversalCap {
            truncated = true
            return
        }

        // Batch-fetch all attributes in one Mach IPC call.
        var valuesRef: CFArray?
        let batchErr = AXUIElementCopyMultipleAttributeValues(
            element,
            Self.batchedAttributes as CFArray,
            [],
            &valuesRef
        )

        var role = "AXUnknown"
        var subrole: String?
        var title: String?
        var desc: String?
        var identifier: String?
        var placeholder: String?
        var valueStr: String?
        var enabled = true
        var focused = false
        var pos: CGPoint?
        var size: CGSize?
        var children: [AXUIElement] = []

        if batchErr == .success, let arr = valuesRef as? [Any], arr.count == Self.batchedAttributes.count {
            role = (arr[0] as? String) ?? "AXUnknown"
            subrole = arr[1] as? String
            title = arr[2] as? String
            desc = arr[3] as? String
            valueStr = Self.stringifyAXValue(arr[4])
            if let boolNum = arr[5] as? NSNumber, CFGetTypeID(boolNum) == CFBooleanGetTypeID() {
                enabled = boolNum.boolValue
            }
            if let boolNum = arr[6] as? NSNumber, CFGetTypeID(boolNum) == CFBooleanGetTypeID() {
                focused = boolNum.boolValue
            }
            if CFGetTypeID(arr[7] as CFTypeRef) == AXValueGetTypeID() {
                let axVal = arr[7] as! AXValue
                var pt = CGPoint.zero
                if AXValueGetValue(axVal, .cgPoint, &pt) { pos = pt }
            }
            if CFGetTypeID(arr[8] as CFTypeRef) == AXValueGetTypeID() {
                let axVal = arr[8] as! AXValue
                var sz = CGSize.zero
                if AXValueGetValue(axVal, .cgSize, &sz) { size = sz }
            }
            if let childArray = arr[9] as? [AXUIElement] {
                children = childArray
            }
            identifier = arr[10] as? String
            placeholder = arr[11] as? String
        } else {
            role = copyStringAttribute(element, attribute: kAXRoleAttribute as CFString) ?? "AXUnknown"
            subrole = copyStringAttribute(element, attribute: kAXSubroleAttribute as CFString)
            title = copyStringAttribute(element, attribute: kAXTitleAttribute as CFString)
            desc = copyStringAttribute(element, attribute: kAXDescriptionAttribute as CFString)
            identifier = copyStringAttribute(element, attribute: kAXIdentifierAttribute as CFString)
            placeholder = copyStringAttribute(element, attribute: kAXPlaceholderValueAttribute as CFString)
        }

        let actions = copyActionNames(element)
        let name = Self.nonEmpty(title) ?? Self.nonEmpty(desc)
        let bounds: Rect?
        if let pos, let size, size.width >= 0, size.height >= 0 {
            bounds = Rect(
                x: Double(pos.x),
                y: Double(pos.y),
                width: Double(size.width),
                height: Double(size.height)
            )
        } else {
            bounds = nil
        }

        let identityKey = "\(pathPrefix)#\(role)#\(subrole ?? "")"
        let node = policy.sanitizeAXNode(
            identityKey: identityKey,
            parentIdentityKey: parentIdentity,
            index: indexInParent,
            role: role,
            subrole: subrole,
            name: name,
            value: valueStr,
            enabled: enabled,
            focused: focused,
            bounds: bounds,
            actions: actions
        )

        rawNodes.append(node)
        identityToElement[identityKey] = AXControl(element: element, role: role, subrole: subrole, title: title,
                                                   description: desc, identifier: identifier, placeholder: placeholder,
                                                   buttonLabel: role == kAXButtonRole && name == nil ? node.value : nil)

        // Do not descend into redacted secure fields or beyond maxDepth.
        if node.redacted || depth >= maxDepth {
            if !children.isEmpty && depth >= maxDepth {
                truncated = true
            }
            return
        }

        for (childIdx, child) in children.enumerated() {
            if rawNodes.count >= Self.maxNodeTraversalCap {
                truncated = true
                break
            }
            traverse(
                element: child,
                parentIdentity: identityKey,
                indexInParent: childIdx,
                pathPrefix: "\(pathPrefix).\(childIdx)",
                depth: depth + 1,
                maxDepth: maxDepth,
                rawNodes: &rawNodes,
                identityToElement: &identityToElement,
                truncated: &truncated
            )
        }
    }

    private func assertEnhancedAccessibility(on axApp: AXUIElement) {
        // Enables full semantic AX trees on Electron, Chromium, Chrome, VS Code, Slack.
        _ = AXUIElementSetAttributeValue(axApp, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
        _ = AXUIElementSetAttributeValue(axApp, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    }

    private func ensureObserverInstalled(pid: pid_t, target: Target) {
        lock.lock()
        if observersByPID[pid] != nil {
            lock.unlock()
            return
        }
        lock.unlock()

        var observer: AXObserver?
        let err = AXObserverCreate(
            pid,
            { _, _, _, refcon in
                guard let refcon else { return }
                let engine = Unmanaged<AccessibilityEngine>.fromOpaque(refcon).takeUnretainedValue()
                engine.handleAXInvalidation()
            },
            &observer
        )
        guard err == .success, let observer else { return }

        let axApp = AXUIElementCreateApplication(pid)
        let selfPtr = Unmanaged.passUnretained(self).toOpaque()
        let notifications: [CFString] = [
            kAXWindowCreatedNotification as CFString,
            kAXUIElementDestroyedNotification as CFString,
            kAXFocusedWindowChangedNotification as CFString,
            kAXFocusedUIElementChangedNotification as CFString,
            kAXTitleChangedNotification as CFString,
            kAXWindowMovedNotification as CFString,
            kAXWindowResizedNotification as CFString,
            kAXValueChangedNotification as CFString,
            kAXSelectedChildrenChangedNotification as CFString,
            kAXLayoutChangedNotification as CFString,
        ]
        for notif in notifications {
            _ = AXObserverAddNotification(observer, axApp, notif, selfPtr)
        }
        let source = AXObserverGetRunLoopSource(observer)
        CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)

        lock.lock()
        observersByPID[pid] = (observer, target)
        lock.unlock()
    }

    private func handleAXInvalidation() {
        // Immediately invalidate cached focus/window snapshots and wake any
        // `settle: .change` waiter in <5 ms while keeping AX refs monotonic.
        _ = focusEpoch.invalidate()
        mutationCond.lock()
        axMutationSeq &+= 1
        mutationCond.broadcast()
        mutationCond.unlock()
    }

    /// Resolves the `NSRunningApplication` for `target`, distinguishing an unresolvable
    /// explicit `windowId` (`window_not_found`) from a bundle that is not running at all.
    private func resolveRunningApp(target: Target) throws -> NSRunningApplication {
        if let app = findRunningApp(bundleId: target.appId, windowId: target.windowId) {
            return app
        }
        if let winId = target.windowId, !winId.isEmpty, hasRunningApp(bundleId: target.appId) {
            throw ComputerAPIError(
                httpStatus: 404,
                code: "window_not_found",
                message: "Window '\(winId)' not found in '\(target.appId)'."
            )
        }
        throw ComputerAPIError(
            httpStatus: 404,
            code: "app_not_running",
            message: "Application '\(target.appId)' is not currently running."
        )
    }

    private func hasRunningApp(bundleId: String) -> Bool {
        NSWorkspace.shared.runningApplications.contains { !$0.isTerminated && $0.bundleIdentifier == bundleId }
    }

    private func findRunningApp(bundleId: String, windowId: String? = nil) -> NSRunningApplication? {
        let running = NSWorkspace.shared.runningApplications
        let frontPID = NSWorkspace.shared.frontmostApplication?.processIdentifier
        let candidates: [(pid: pid_t, bundleId: String, isActive: Bool)] = running.compactMap { app in
            guard !app.isTerminated, let bid = app.bundleIdentifier, !bid.isEmpty else { return nil }
            return (
                pid: app.processIdentifier,
                bundleId: bid,
                isActive: app.isActive || (frontPID != nil && app.processIdentifier == frontPID)
            )
        }
        // Only query WindowServer when an explicit window_id must be disambiguated/verified.
        // `.optionAll` covers hidden, minimized, and off-Space windows as well as on-screen ones.
        let windowOwners: [String: pid_t]
        if let windowId, !windowId.isEmpty {
            windowOwners = Self.windowOwnerPIDMap()
        } else {
            windowOwners = [:]
        }
        guard let pid = WindowPIDResolver.resolveTargetPID(
            bundleId: bundleId,
            windowId: windowId,
            runningCandidates: candidates,
            windowOwners: windowOwners
        ) else {
            return nil
        }
        return running.first { !$0.isTerminated && $0.processIdentifier == pid && $0.bundleIdentifier == bundleId }
    }

    /// Maps Layer 0..3 `CGWindowID` strings to their owning PID across all Spaces and states.
    private static func windowOwnerPIDMap() -> [String: pid_t] {
        guard let list = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]] else {
            return [:]
        }
        var owners: [String: pid_t] = [:]
        owners.reserveCapacity(list.count)
        for dict in list {
            guard let pidNum = dict[kCGWindowOwnerPID as String] as? NSNumber,
                  let winNum = dict[kCGWindowNumber as String] as? NSNumber
            else { continue }
            let winNumber = winNum.uint32Value
            guard winNumber != kCGNullWindowID else { continue }
            let layer = (dict[kCGWindowLayer as String] as? NSNumber)?.intValue ?? -1
            guard (0...3).contains(layer) else { continue }
            let pid = pid_t(pidNum.int32Value)
            guard pid > 0 else { continue }
            owners[String(winNumber)] = pid
        }
        return owners
    }

    private func focusedOrMainAXWindow(axApp: AXUIElement) -> AXUIElement? {
        var obj: CFTypeRef?
        if AXUIElementCopyAttributeValue(axApp, kAXFocusedWindowAttribute as CFString, &obj) == .success, let obj {
            return (obj as! AXUIElement)
        }
        if AXUIElementCopyAttributeValue(axApp, kAXMainWindowAttribute as CFString, &obj) == .success, let obj {
            return (obj as! AXUIElement)
        }
        if AXUIElementCopyAttributeValue(axApp, kAXWindowsAttribute as CFString, &obj) == .success,
           let windows = obj as? [AXUIElement], let first = windows.first
        {
            return first
        }
        return nil
    }

    /// Input still needs actual focus; a visible sibling (even in the same
    /// process) is not permission to dispatch to the key window.
    func isFocusedInputWindow(target: Target) -> Bool {
        guard let front = NSWorkspace.shared.frontmostApplication, front.bundleIdentifier == target.appId else { return false }
        guard let id = target.windowId else { return true }
        let app = AXUIElementCreateApplication(front.processIdentifier)
        AXUIElementSetMessagingTimeout(app, Self.messagingTimeoutSeconds)
        var focused: CFTypeRef?
        guard AXIsProcessTrusted(), let expected = findAXWindow(pid: front.processIdentifier, windowId: id),
              AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute as CFString, &focused) == .success,
              let focused, CFEqual(expected, focused) else { return false }
        return NSWorkspace.shared.frontmostApplication?.processIdentifier == front.processIdentifier
    }

    private func findAXWindow(pid: pid_t, windowId: String) -> AXUIElement? {
        let axApp = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(axApp, Self.messagingTimeoutSeconds)
        var obj: CFTypeRef?
        guard AXUIElementCopyAttributeValue(axApp, kAXWindowsAttribute as CFString, &obj) == .success,
              let windows = obj as? [AXUIElement], let stack = Self.cursorWindows(),
              let candidate = stack.first(where: { $0.pid == pid && $0.id == windowId }),
              CursorWindow.matchingAXWindow(pid: pid, id: windowId, bounds: candidate.bounds, windows: stack) != nil
        else { return nil }

        // Titles can be absent, identical, or stale. The public AX and CG
        // descriptions must agree one-to-one, in BOTH directions.
        let matches = windows.filter { copyBounds($0)?.cgRect.integral == candidate.bounds.integral }
        guard matches.count == 1, let window = matches.first else { return nil }
        return window
    }

    private func findBundleId(pid: pid_t) -> String? {
        NSRunningApplication(processIdentifier: pid)?.bundleIdentifier
    }

    private func copyStringAttribute(_ element: AXUIElement, attribute: CFString) -> String? {
        var obj: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute, &obj) == .success else { return nil }
        return obj as? String
    }

    private func copyBounds(_ element: AXUIElement) -> Rect? {
        var posRef: CFTypeRef?
        var sizeRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &posRef) == .success,
              AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &sizeRef) == .success,
              let posRef, let sizeRef,
              CFGetTypeID(posRef) == AXValueGetTypeID(),
              CFGetTypeID(sizeRef) == AXValueGetTypeID()
        else { return nil }
        var pt = CGPoint.zero
        var sz = CGSize.zero
        guard AXValueGetValue(posRef as! AXValue, .cgPoint, &pt),
              AXValueGetValue(sizeRef as! AXValue, .cgSize, &sz)
        else { return nil }
        return Rect(x: Double(pt.x), y: Double(pt.y), width: Double(sz.width), height: Double(sz.height))
    }

    private func copyActionNames(_ element: AXUIElement) -> [String] {
        var namesRef: CFArray?
        guard AXUIElementCopyActionNames(element, &namesRef) == .success,
              let names = namesRef as? [String]
        else { return [] }
        return names
    }

    private static func stringifyAXValue(_ raw: Any) -> String? {
        if let str = raw as? String {
            return str.isEmpty ? nil : String(str.prefix(512))
        }
        if let num = raw as? NSNumber {
            if CFGetTypeID(num) == CFBooleanGetTypeID() {
                return num.boolValue ? "true" : "false"
            }
            return num.stringValue
        }
        return nil
    }

    private static func nonEmpty(_ s: String?) -> String? {
        guard let s, !s.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return s
    }
}
