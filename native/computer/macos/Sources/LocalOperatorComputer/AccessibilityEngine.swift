import AppKit
import ApplicationServices
import Carbon
import CoreGraphics
import Darwin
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
    public static let probeMessagingTimeoutSeconds: Float = 0.15
    public static let probeDeadlineSeconds: TimeInterval = 0.15
    public static let defaultMaxDepth: Int = 12
    /// Default node cap for a full `observe(ax)` capture. Visible-first children plus the
    /// wall-clock deadline keep a typical native window well under this; the cap is the
    /// deterministic bound for huge Electron/Chromium trees (override with `max_nodes`).
    public static let maxNodeTraversalCap: Int = 600
    /// Upper bound accepted from the additive `max_nodes` observe parameter.
    public static let hardMaxNodeTraversalCap: Int = 5000
    /// Wall-clock ceiling for one full observation traversal. Whatever was collected is
    /// returned with `truncated: true` when it fires, so a hung or slow app can never hold
    /// the request open past this bound.
    public static let fullObservationDeadlineSeconds: TimeInterval = 2.5
    /// Total budget for the cold-web-shell settle loop (every retry combined).
    public static let settleDeadlineSeconds: TimeInterval = 1.2
    public static let probeNodeTraversalCap: Int = 400

    /// Generic node-count and monotonic wall-clock budget for AX tree traversals.
    ///
    /// Full `observe(ax)` captures (`probe == false`) are bounded by `maxNodeTraversalCap`
    /// (600 by default, or the additive `max_nodes` request value) AND a `2.5 s` wall-clock
    /// deadline, so a hung or pathological tree returns whatever was collected with
    /// `truncated: true` instead of running to a per-node timeout. Lightweight `captureAXProbe`
    /// reads (`probe == true`, used by `settle: .change` / `wait_until`) keep their tighter
    /// `400` node / `0.15 s` budget and set a `0.15 s` AX messaging timeout per element.
    package struct TraversalBudget: Sendable, Equatable {
        package let maxNodes: Int
        package let deadlineUptime: TimeInterval?
        package let messagingTimeoutSeconds: Float
        /// Probe-only: set the messaging timeout on every visited element (one extra IPC per
        /// node). Full observations set it once on the application element, whose derived
        /// elements inherit it, so the healthy path stays one IPC per node.
        package let perNodeMessagingTimeout: Bool

        package init(
            maxNodes: Int,
            deadlineUptime: TimeInterval?,
            messagingTimeoutSeconds: Float,
            perNodeMessagingTimeout: Bool = false
        ) {
            self.maxNodes = max(1, maxNodes)
            self.deadlineUptime = deadlineUptime
            self.messagingTimeoutSeconds = messagingTimeoutSeconds
            self.perNodeMessagingTimeout = perNodeMessagingTimeout
        }

        package static func fullObservation(
            nowUptime: TimeInterval = ProcessInfo.processInfo.systemUptime,
            maxNodes: Int = AccessibilityEngine.maxNodeTraversalCap,
            deadlineSeconds: TimeInterval = AccessibilityEngine.fullObservationDeadlineSeconds
        ) -> TraversalBudget {
            TraversalBudget(
                maxNodes: maxNodes,
                deadlineUptime: nowUptime + deadlineSeconds,
                messagingTimeoutSeconds: AccessibilityEngine.messagingTimeoutSeconds
            )
        }

        package static func probe(
            nowUptime: TimeInterval = ProcessInfo.processInfo.systemUptime
        ) -> TraversalBudget {
            TraversalBudget(
                maxNodes: AccessibilityEngine.probeNodeTraversalCap,
                deadlineUptime: nowUptime + AccessibilityEngine.probeDeadlineSeconds,
                messagingTimeoutSeconds: AccessibilityEngine.probeMessagingTimeoutSeconds,
                perNodeMessagingTimeout: true
            )
        }

        package func isExhausted(
            nodeCount: Int,
            nowUptime: TimeInterval = ProcessInfo.processInfo.systemUptime
        ) -> Bool {
            if nodeCount >= maxNodes {
                return true
            }
            if let deadlineUptime, nowUptime >= deadlineUptime {
                return true
            }
            return false
        }
    }

    /// Core attributes fetched in the single healthy-path batch IPC per node.
    static let coreBatchedAttributes: [String] = [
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
    ]

    /// Optional attributes merged into the same batch. When an app rejects one of these the
    /// node degrades to a core-only retry instead of failing the whole read.
    static let optionalBatchedAttributes: [String] = [
        kAXIdentifierAttribute,
        kAXPlaceholderValueAttribute,
    ]

    static let batchedAttributes: [String] = coreBatchedAttributes + optionalBatchedAttributes

    /// Roles whose AX action names are published at observation time. Reading action names
    /// costs one Mach IPC per node and only interactive controls expose meaningful actions;
    /// every other node reports `actions: []` and `performAXAction` validates live on demand.
    static let interactiveActionRoles: Set<String> = [
        kAXButtonRole,
        kAXCheckBoxRole,
        kAXRadioButtonRole,
        kAXRadioGroupRole,
        kAXTabGroupRole,
        "AXLink",
        kAXMenuItemRole,
        kAXMenuBarItemRole,
        kAXMenuButtonRole,
        kAXPopUpButtonRole,
        kAXDisclosureTriangleRole,
        kAXTextFieldRole,
        kAXTextAreaRole,
        "AXSearchField",
        kAXComboBoxRole,
        kAXSliderRole,
        kAXIncrementorRole,
        kAXRowRole,
        "AXSwitch",
    ]

    /// Cooperative cancellation shared between an awaiting request task and the synchronous
    /// AX traversal running on the worker queue (GCD blocks do not inherit task cancellation).
    package final class CancellationFlag: @unchecked Sendable {
        private let lock = NSLock()
        private var cancelled = false

        package init() {}

        package func cancel() {
            lock.lock()
            cancelled = true
            lock.unlock()
        }

        package var isCancelled: Bool {
            lock.lock()
            defer { lock.unlock() }
            return cancelled
        }
    }

    /// Per-request cache of WindowServer window lists. One observe request otherwise repeats
    /// the same multi-millisecond `CGWindowListCopyWindowInfo` scans for pid resolution,
    /// window metadata, AX window matching and cursor anchors.
    public final class WindowListCache: @unchecked Sendable {
        private let lock = NSLock()
        private var onScreenRaw: [[String: Any]]?
        private var allRaw: [[String: Any]]?

        public init() {}

        /// Same options as `findWindowMetadata`: `[.optionOnScreenOnly, .excludeDesktopElements]`.
        func onScreenWindows() -> [[String: Any]] {
            lock.lock()
            defer { lock.unlock() }
            if let onScreenRaw { return onScreenRaw }
            let list = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]) ?? []
            onScreenRaw = list
            return list
        }

        /// Same options as `windowOwnerPIDMap`: `.optionAll` across every Space and state.
        func allWindows() -> [[String: Any]] {
            lock.lock()
            defer { lock.unlock() }
            if let allRaw { return allRaw }
            let list = (CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]]) ?? []
            allRaw = list
            return list
        }

        private var cursorWindowsComputed = false
        private var cursorWindowsRaw: [CursorWindow]?

        func cursorWindows() -> [CursorWindow]? {
            lock.lock()
            defer { lock.unlock() }
            if !cursorWindowsComputed {
                cursorWindowsRaw = AccessibilityEngine.cursorWindows()
                cursorWindowsComputed = true
            }
            return cursorWindowsRaw
        }
    }

    public enum InputDestinationResolution: Sendable {
        case valid(anchor: CursorAnchor?, windowBounds: Rect?)
        case stale(message: String, details: [String: JSONValue])
        case policyDenied(code: String, message: String)
    }

    private typealias AXUIElementGetWindowFn = @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError

    /// Lazy `dlsym` lookup for private HIServices `_AXUIElementGetWindow`, enabling exact
    /// `AXUIElement <-> CGWindowID` mapping even when Electron spawns child overlays or
    /// identical-bounds windows. Safely returns `nil` if the symbol is absent.
    private static let axUIElementGetWindowFn: AXUIElementGetWindowFn? = {
        guard let sym = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "_AXUIElementGetWindow") else {
            return nil
        }
        return unsafeBitCast(sym, to: AXUIElementGetWindowFn.self)
    }()

    package static func cgWindowID(for element: AXUIElement) -> CGWindowID? {
        guard let fn = axUIElementGetWindowFn else { return nil }
        var winID: CGWindowID = kCGNullWindowID
        let err = fn(element, &winID)
        guard err == .success, winID != kCGNullWindowID else { return nil }
        return winID
    }

    /// Dedicated concurrent GCD queue for synchronous AX / CGWindow Mach IPC work so
    /// slow or hung target applications never block `MainActor` (AppKit HUD/cursor loop)
    /// or Swift Concurrency's cooperative thread pool.
    private static let axWorkerQueue = DispatchQueue(
        label: "com.local-operator.computer.ax",
        qos: .userInitiated,
        attributes: .concurrent
    )

    private struct UncheckedBox<Value>: @unchecked Sendable {
        let value: Value
    }

    private static func runOnAXQueue<T: Sendable>(
        _ work: @escaping @Sendable () throws -> T
    ) async throws -> T {
        try await withCheckedThrowingContinuation { continuation in
            axWorkerQueue.async {
                do {
                    continuation.resume(returning: try work())
                } catch {
                    continuation.resume(throwing: error)
                }
            }
        }
    }

    private static func runOnAXQueue<T: Sendable>(
        _ work: @escaping @Sendable () -> T
    ) async -> T {
        await withCheckedContinuation { continuation in
            axWorkerQueue.async {
                continuation.resume(returning: work())
            }
        }
    }

    private static let visibleChildrenThreshold: Int = 64

    private static let interactiveChildWindowRoles: Set<String> = [
        "AXSheet",
        "AXPopover",
        "AXDrawer",
        "AXWindow",
    ]

    private static let interactiveChildWindowSubroles: Set<String> = [
        "AXDialog",
        "AXSystemDialog",
        "AXFloatingWindow",
    ]

    private static let roleAndSubroleAttributes: [String] = [
        kAXRoleAttribute,
        kAXSubroleAttribute,
    ]

    private static let appWindowSummaryAttributes: [String] = [
        kAXWindowsAttribute,
        kAXMainWindowAttribute,
        kAXFocusedWindowAttribute,
    ]

    private static let appMainAndFocusedAttributes: [String] = [
        kAXMainWindowAttribute,
        kAXFocusedWindowAttribute,
    ]

    /// Tight per-app AX Mach IPC timeout used during full-desktop `listApps()` scans so a
    /// sluggish background app cannot delay desktop discovery (parallelized across PIDs).
    package static let listAppsFullScanAXTimeout: Float = 0.12
    /// Per-app AX Mach IPC timeout retained for targeted single-PID receipts (`focus`/`launch`/`manageWindow`).
    package static let listAppsTargetedAXTimeout: Float = 0.25

    package struct ListAppsAXPlan: Equatable, Sendable {
        package let shouldInspectAX: Bool
        package let includeChildOverlays: Bool
        package let timeout: Float
    }

    private final class ConcurrentSlotBuffer<Element: Sendable>: @unchecked Sendable {
        private let buffer: UnsafeMutableBufferPointer<Element?>

        init(count: Int) {
            buffer = UnsafeMutableBufferPointer<Element?>.allocate(capacity: count)
            buffer.initialize(repeating: nil)
        }

        deinit {
            buffer.deinitialize()
            buffer.deallocate()
        }

        func store(_ value: Element?, at index: Int) {
            precondition(index >= 0 && index < buffer.count)
            buffer[index] = value
        }

        func takeAll() -> [Element?] {
            Array(buffer)
        }
    }

    /// Decides whether and how `listApps(onlyPID:)` should query Accessibility for one candidate PID.
    ///
    /// - Targeted single-PID receipts (`onlyPID != nil`) always run full AX inspection including
    ///   child overlays with the full `0.25s` timeout so post-action receipts remain complete.
    /// - Full-desktop scans (`onlyPID == nil`) skip AX IPC for trivial background single-window
    ///   layer-0 apps because `WindowPIDResolver.filterAndSortWindows` always preserves a 1-element
    ///   window list unchanged and background windows are never focused.
    /// - Full-desktop scans only crawl `AXSheets` / direct `AXChildren` overlays when the app owns
    ///   at least one `layer > 0` CGWindow (floating panel, popover, sheet, or modal); pure layer-0
    ///   multi-window apps only need top-level `AXWindows` / `AXMainWindow` / `AXFocusedWindow`
    ///   to filter Electron inset backdrops and sort the primary window first.
    package static func listAppsAXPlan(
        axTrusted: Bool,
        onlyPID: pid_t?,
        isFrontApp: Bool,
        windowLayers: [Int]
    ) -> ListAppsAXPlan {
        let timeout = onlyPID == nil ? listAppsFullScanAXTimeout : listAppsTargetedAXTimeout
        guard axTrusted, !windowLayers.isEmpty else {
            return ListAppsAXPlan(shouldInspectAX: false, includeChildOverlays: false, timeout: timeout)
        }
        if onlyPID != nil {
            return ListAppsAXPlan(shouldInspectAX: true, includeChildOverlays: true, timeout: timeout)
        }
        if !isFrontApp && windowLayers.count == 1 && windowLayers[0] == 0 {
            return ListAppsAXPlan(shouldInspectAX: false, includeChildOverlays: false, timeout: timeout)
        }
        return ListAppsAXPlan(
            shouldInspectAX: true,
            includeChildOverlays: windowLayers.contains { $0 > 0 },
            timeout: timeout
        )
    }

    /// Runs independent per-PID inspection closures concurrently via `DispatchQueue.concurrentPerform`
    /// while skipping GCD dispatch overhead for 0 or 1 items. Each iteration writes to a strictly
    /// disjoint slot in `ConcurrentSlotBuffer`, avoiding lock contention across PIDs.
    package static func mapInParallel<Input: Sendable, Output: Sendable>(
        _ items: [Input],
        worker: @Sendable (Input) -> Output?
    ) -> [Output?] {
        switch items.count {
        case 0:
            return []
        case 1:
            return [worker(items[0])]
        default:
            let results = ConcurrentSlotBuffer<Output>(count: items.count)
            DispatchQueue.concurrentPerform(iterations: items.count) { idx in
                results.store(worker(items[idx]), at: idx)
            }
            return results.takeAll()
        }
    }

    private static let maxDirectWindowChildrenToInspect: Int = 64

    private static let visibleChildrenPreferredRoles: Set<String> = [
        "AXScrollArea",
        "AXWebArea",
        "AXTable",
        "AXOutline",
        "AXList",
    ]

    private static let fallbackContainerRoles: Set<String> = [
        "AXGroup",
        "AXScrollArea",
        "AXSplitGroup",
    ]

    private let policy: PolicyEngine
    private let diffEngine: AXDiffEngine
    private let focusEpoch: FocusEpochTracker
    private let axWindowTitleResolver: (@Sendable (pid_t, String?) -> String?)?
    private let lock = NSLock()
    private let mutationCond = NSCondition()
    private var axMutationSeq: UInt64 = 0

    /// Active AXObservers keyed by PID so we don't leak duplicate observers.
    private var observersByPID: [pid_t: (observer: AXObserver, target: Target)] = [:]
    /// Tracks PIDs where `AXManualAccessibility` / `AXEnhancedUserInterface` has already
    /// been asserted so cold Chromium/Electron windows get a bounded settle only once.
    private var enhancedAXEnabledPIDs: Set<pid_t> = []

    /// Single-flight observation registry: concurrent observes of the same target share one
    /// traversal instead of stacking identical multi-hundred-IPC walks.
    private let flightLock = NSLock()
    private var captureFlights: [CaptureFlightKey: CaptureFlight] = [:]

    public init(
        policy: PolicyEngine,
        diffEngine: AXDiffEngine,
        focusEpoch: FocusEpochTracker = FocusEpochTracker(),
        axWindowTitleResolver: (@Sendable (pid_t, String?) -> String?)? = nil
    ) {
        self.policy = policy
        self.diffEngine = diffEngine
        self.focusEpoch = focusEpoch
        self.axWindowTitleResolver = axWindowTitleResolver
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
            guard let rect = Rect(
                finiteX: Double(cgBounds.origin.x),
                y: Double(cgBounds.origin.y),
                width: Double(cgBounds.size.width),
                height: Double(cgBounds.size.height)
            ) else {
                return nil
            }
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

    static func executableName(for app: NSRunningApplication) -> String? {
        if let last = app.executableURL?.lastPathComponent, !last.isEmpty {
            return last
        }
        if let localized = app.localizedName, !localized.isEmpty {
            return localized
        }
        return nil
    }

    static func effectiveBundleId(for app: NSRunningApplication) -> String? {
        WindowPIDResolver.effectiveBundleId(
            bundleId: app.bundleIdentifier,
            executableName: executableName(for: app)
        )
    }

    public func frontmostAppBundleID() -> String? {
        NSWorkspace.shared.frontmostApplication.flatMap(Self.effectiveBundleId(for:))
    }

    /// Lists running GUI applications and their visible on-screen windows using `NSWorkspace`
    /// and `CGWindowListCopyWindowInfo` (Tier 0 metadata — zero Screen Recording).
    ///
    /// When Accessibility permission is granted, inspects frontmost, multi-window, and layered
    /// apps concurrently to enrich windows with `has_ax_window` and `is_main`, filter out empty
    /// non-AX child overlays (such as Electron inset backdrops), and sort so index 0 is always
    /// the real primary window. Single-window layer-0 background apps skip redundant AX IPC
    /// during full-desktop scans; targeted single-PID receipts always run full AX inspection.
    public func listApps() -> AppsResult {
        listApps(onlyPID: nil)
    }

    /// Activation receipts describe just the process we acted on. Don't wait on unrelated
    /// applications' AX servers (or return their windows) after a targeted foreground action.
    private func listApps(onlyPID: pid_t?) -> AppsResult {
        let frontPID = NSWorkspace.shared.frontmostApplication?.processIdentifier
        let windowList = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]) ?? []

        struct RawCGWindow: Sendable {
            let windowId: String
            let title: String
            let bounds: Rect
            let layer: Int
        }

        struct CandidateApp: Sendable {
            let pid: pid_t
            let bundleId: String
            let name: String
            let isFrontApp: Bool
            let rawWindows: [RawCGWindow]
        }

        struct AXInspectionTarget: Sendable {
            let candidateIndex: Int
            let pid: pid_t
            let plan: ListAppsAXPlan
        }

        var rawWindowsByPID: [pid_t: [RawCGWindow]] = [:]

        for dict in windowList {
            guard let pidNum = dict[kCGWindowOwnerPID as String] as? NSNumber,
                  onlyPID == nil || pidNum.int32Value == onlyPID,
                  let winNum = dict[kCGWindowNumber as String] as? NSNumber
            else { continue }
            let layer = (dict[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
            // Include standard application windows (layer 0), floating panels/popovers (1..3),
            // and modal panels up to kCGModalPanelWindowLevel (8).
            if layer < 0 || layer > 8 { continue }

            let pid = pid_t(pidNum.int32Value)
            let winId = String(winNum.uint32Value)
            let title = (dict[kCGWindowName as String] as? String) ?? ""
            var bounds: Rect?
            if let boundsDict = dict[kCGWindowBounds as String] as? NSDictionary {
                var cgRect = CGRect.zero
                if CGRectMakeWithDictionaryRepresentation(boundsDict, &cgRect) {
                    if cgRect.width < 1 || cgRect.height < 1 { continue }
                    bounds = Rect(
                        finiteX: Double(cgRect.origin.x),
                        y: Double(cgRect.origin.y),
                        width: Double(cgRect.size.width),
                        height: Double(cgRect.size.height)
                    )
                }
            }
            guard let resolvedBounds = bounds else { continue }
            rawWindowsByPID[pid, default: []].append(
                RawCGWindow(windowId: winId, title: title, bounds: resolvedBounds, layer: layer)
            )
        }

        let axTrusted = AXIsProcessTrusted()

        // Stage 1: Synchronously filter running applications using pure NSWorkspace +
        // CGWindowList metadata and partition out the PIDs that require AX inspection.
        var candidates: [CandidateApp] = []
        var axTargets: [AXInspectionTarget] = []

        for app in NSWorkspace.shared.runningApplications {
            let pid = app.processIdentifier
            guard onlyPID == nil || pid == onlyPID else { continue }
            let rawWindows = rawWindowsByPID[pid] ?? []
            let execName = Self.executableName(for: app)
            let hasVisibleStandardWindow = rawWindows.contains { $0.layer >= 0 && $0.layer <= 3 }
            guard WindowPIDResolver.shouldListApp(
                bundleId: app.bundleIdentifier,
                executableName: execName,
                isRegularActivationPolicy: app.activationPolicy == .regular,
                hasVisibleWindows: hasVisibleStandardWindow,
                isTerminated: app.isTerminated
            ), let bundleId = WindowPIDResolver.effectiveBundleId(
                bundleId: app.bundleIdentifier,
                executableName: execName
            ) else {
                continue
            }

            let isFrontApp = (pid == frontPID)
            let axPlan = Self.listAppsAXPlan(
                axTrusted: axTrusted,
                onlyPID: onlyPID,
                isFrontApp: isFrontApp,
                windowLayers: rawWindows.map(\.layer)
            )
            let candidateIndex = candidates.count
            candidates.append(
                CandidateApp(
                    pid: pid,
                    bundleId: bundleId,
                    name: app.localizedName ?? bundleId,
                    isFrontApp: isFrontApp,
                    rawWindows: rawWindows
                )
            )
            if axPlan.shouldInspectAX {
                axTargets.append(
                    AXInspectionTarget(candidateIndex: candidateIndex, pid: pid, plan: axPlan)
                )
            }
        }

        // Stage 2: Inspect all candidate PIDs that need AX concurrently so wall-clock latency
        // scales with max(1 app) rather than sum(all running GUI apps).
        var snapshotsByCandidateIndex: [AXWindowSnapshot?] = Array(repeating: nil, count: candidates.count)
        let inspectedSnapshots = Self.mapInParallel(axTargets) { [self] target in
            self.inspectAXWindows(
                forPID: target.pid,
                timeout: target.plan.timeout,
                includeChildOverlays: target.plan.includeChildOverlays
            )
        }
        for (target, snapshot) in zip(axTargets, inspectedSnapshots) {
            snapshotsByCandidateIndex[target.candidateIndex] = snapshot
        }

        // Stage 3: Annotate, filter, and deterministically sort windows and apps.
        var focusedWindowId: String?
        let runningApps = candidates.enumerated().map { idx, candidate -> AppInfo in
            let axSnapshot = snapshotsByCandidateIndex[idx]
            let isFrontApp = candidate.isFrontApp

            let annotated: [AppWindowInfo] = candidate.rawWindows.map { raw in
                let hasAX: Bool? = axSnapshot.flatMap { $0.matchesAXWindow(windowId: raw.windowId, bounds: raw.bounds.cgRect) }
                let isMain: Bool? = axSnapshot.flatMap { $0.matchesMainWindow(windowId: raw.windowId, bounds: raw.bounds.cgRect) }
                let isFocused: Bool
                if isFrontApp {
                    if let axFocused = axSnapshot?.matchesFocusedWindow(windowId: raw.windowId, bounds: raw.bounds.cgRect) {
                        isFocused = axFocused
                    } else {
                        isFocused = false
                    }
                } else {
                    isFocused = false
                }
                return AppWindowInfo(
                    windowId: raw.windowId,
                    title: raw.title,
                    bounds: raw.bounds,
                    focused: isFocused,
                    minimized: false,
                    isMain: isMain,
                    hasAxWindow: hasAX,
                    onscreen: true,
                    layer: raw.layer
                )
            }

            var sortedWindows = WindowPIDResolver.filterAndSortWindows(annotated)
            if isFrontApp && !sortedWindows.isEmpty {
                if let existingIdx = sortedWindows.firstIndex(where: { $0.focused }) {
                    focusedWindowId = sortedWindows[existingIdx].windowId
                } else {
                    // Promote index 0 (guaranteed real main/AX window after filter+sort)
                    // as the focused window when AX focused attribute was unavailable.
                    let top = sortedWindows[0]
                    sortedWindows[0] = AppWindowInfo(
                        windowId: top.windowId,
                        title: top.title,
                        bounds: top.bounds,
                        focused: true,
                        minimized: top.minimized,
                        isMain: top.isMain,
                        hasAxWindow: top.hasAxWindow,
                        onscreen: top.onscreen,
                        layer: top.layer
                    )
                    focusedWindowId = top.windowId
                }
            }

            return AppInfo(
                appId: candidate.bundleId,
                name: candidate.name,
                pid: candidate.pid,
                frontmost: isFrontApp,
                windows: sortedWindows
            )
        }
        .sorted {
            let cmp = $0.name.localizedCaseInsensitiveCompare($1.name)
            return cmp == .orderedSame ? $0.pid < $1.pid : cmp == .orderedAscending
        }

        return AppsResult(apps: runningApps, focusedWindowId: focusedWindowId)
    }

    /// Runs `listApps()` on the dedicated AX worker queue so per-app AX Mach IPCs
    /// never block `MainActor` or Swift's cooperative thread pool.
    public func listAppsAsync() async -> AppsResult {
        await Self.runOnAXQueue { [self] in
            self.listApps()
        }
    }

    /// Distinguishes an on-screen window from one living on another macOS Space
    /// (`.optionAll` without `.optionOnScreenOnly`) vs a nonexistent window.
    public func windowPresence(target: Target) -> WindowPIDResolver.WindowPresence {
        guard let app = findRunningApp(bundleId: target.appId, windowId: target.windowId) else {
            return .notFound
        }
        let pid = app.processIdentifier
        let onScreenIDs = Self.windowIDs(forPID: pid, options: [.optionOnScreenOnly, .excludeDesktopElements])
        if let wanted = target.windowId, !wanted.isEmpty {
            if onScreenIDs.contains(wanted) { return .onScreen }
        } else if !onScreenIDs.isEmpty {
            return .onScreen
        }
        let allIDs = Self.windowIDs(forPID: pid, options: [.optionAll, .excludeDesktopElements])
        return WindowPIDResolver.classifyWindowPresence(
            windowId: target.windowId,
            targetPID: pid,
            onScreenWindowIDsByPID: [pid: onScreenIDs],
            allWindowIDsByPID: [pid: allIDs]
        )
    }

    /// The input lease can be revoked while resolving the application, switching Spaces, or
    /// waiting on AX. Check again on the dispatching queue, not just at the RPC boundary.
    struct Activation: Sendable {
        let target: Target
        let policy: PolicyEngine
        let checkLease: @Sendable () throws -> Void
        /// Resolves the active System Settings pane identifier for this target. Defaults to
        /// nil (unverified), which PolicyEngine denies fail-closed for System Settings.
        let paneIdentifier: @Sendable () -> String?

        init(
            target: Target,
            policy: PolicyEngine,
            checkLease: @escaping @Sendable () throws -> Void,
            paneIdentifier: @escaping @Sendable () -> String? = { nil }
        ) {
            self.target = target
            self.policy = policy
            self.checkLease = checkLease
            self.paneIdentifier = paneIdentifier
        }

        func authorize(
            bundleId: String? = nil,
            title: String? = nil,
            allowPendingWindow: Bool = false,
            secureInput: Bool = IsSecureEventInputEnabled()
        ) throws {
            try Task.checkCancellation()
            let effectiveBundleId = bundleId ?? target.appId
            if effectiveBundleId != target.appId {
                // Always enforce policy on the requested parent target as well as the child helper.
                if case let .deny(code, message) = policy.evaluateAppAccess(
                    bundleId: target.appId,
                    secureInputActive: secureInput
                ) {
                    throw ComputerAPIError(httpStatus: 403, code: code, message: message)
                }
            }
            let effectiveTarget = effectiveBundleId == target.appId
                ? target
                : Target(appId: effectiveBundleId, windowId: nil)
            // One input-policy evaluation for every activation: hard deny-list, user blocklist
            // and Secure Input always apply; localized/empty window titles never gate.
            _ = allowPendingWindow
            let decision = policy.evaluateInput(
                target: effectiveTarget, windowTitle: title, isSecureEventInputEnabled: secureInput,
                paneIdentifier: effectiveTarget.appId == target.appId ? paneIdentifier() : nil
            )
            if case let .deny(code, message) = decision {
                throw ComputerAPIError(httpStatus: 403, code: code, message: message)
            }
            try checkLease()
        }

        struct Foreground: Equatable, Sendable {
            let pid: pid_t
            let bundleId: String

            static var current: Self? {
                guard let app = NSWorkspace.shared.frontmostApplication, !app.isTerminated,
                      app.processIdentifier > 0,
                      let id = AccessibilityEngine.effectiveBundleId(for: app),
                      !id.isEmpty else { return nil }
                return Self(pid: app.processIdentifier, bundleId: id)
            }
        }

        /// Resolving an installation or hopping to AppKit may outlive the foreground
        /// we examined. Never activate over a different process, even a sibling with
        /// the same bundle ID. Check the source surface as well as the destination.
        /// When falling back directly after an `openApplication` attempt on an already-running
        /// `allowTargetForeground`, also accept the case where that exact target PID is already
        /// frontmost while still enforcing full policy, Secure Input, and lease checks.
        func authorizeDispatch(from source: Foreground, current: Foreground?, sourceTitle: String?,
                               targetTitle: String?, allowPendingTargetWindow: Bool = false,
                               allowTargetForeground: Foreground? = nil,
                               focusedSecure: Bool, secureInput: Bool) throws {
            let matchesSource = (current == source)
            let matchesTarget = (allowTargetForeground != nil && current == allowTargetForeground)
            guard matchesSource || matchesTarget else { throw Self.stale }
            if matchesSource {
                if case let .deny(code, message) = policy.evaluateInput(
                    bundleId: source.bundleId, windowTitle: sourceTitle,
                    isSecureInputEnabled: secureInput, isFocusedFieldSecure: focusedSecure,
                    paneIdentifier: source.bundleId == target.appId ? paneIdentifier() : nil
                ) { throw ComputerAPIError(httpStatus: 403, code: code, message: message) }
            } else if focusedSecure {
                throw ComputerAPIError(
                    httpStatus: 403,
                    code: "secure_input_active",
                    message: "Focused input element is a secure password field."
                )
            }
            try authorize(title: targetTitle, allowPendingWindow: allowPendingTargetWindow, secureInput: secureInput)
        }

        /// Authorizes a LaunchServices reopen retry against the live foreground process.
        /// Fails closed with `stale_observation` whenever foreground identity is unavailable
        /// (for example, when a denied unbundled security prompt like `SecurityAgent` or
        /// `coreautha` takes focus) and always enforces source-surface policy, Secure Input,
        /// and focused secure-field checks.
        func authorizeRetryDispatch(
            current: Foreground?,
            sourceTitle: String?,
            targetTitle: String?,
            focusedSecure: Bool,
            secureInput: Bool = IsSecureEventInputEnabled()
        ) throws {
            guard let current else {
                throw Self.stale
            }
            try authorizeDispatch(
                from: current,
                current: current,
                sourceTitle: sourceTitle,
                targetTitle: targetTitle,
                allowPendingTargetWindow: true,
                focusedSecure: focusedSecure,
                secureInput: secureInput
            )
        }

        /// Returns `true` ONLY when an error from a speculative inner-bundle `openApplication`
        /// reopen attempt may safely fall back to an already-verified `directResult`.
        /// Never swallows `CancellationError`, security/policy denials (`403`), Secure Input,
        /// or lease-revocation errors.
        static func shouldFallbackToDirectResultAfterReopenError(_ error: Error) -> Bool {
            if error is CancellationError {
                return false
            }
            guard let apiError = error as? ComputerAPIError else {
                return false
            }
            return apiError.code == "stale_observation" && apiError.httpStatus == 409
        }

        static var stale: ComputerAPIError {
            ComputerAPIError(httpStatus: 409, code: "stale_observation",
                             message: "Could not verify the requested foreground application or window.")
        }

        /// Returns true when `targetAppId` is CrossOver or a CrossOver bottle stub
        /// (`com.codeweavers.CrossOverHelper.<bottle>.<hash>`).
        static func isCrossOverTarget(_ targetAppId: String) -> Bool {
            targetAppId == "com.codeweavers.CrossOver"
                || targetAppId.hasPrefix("com.codeweavers.CrossOverHelper.")
        }

        /// Returns true when `candidateBundleId` belongs to a CrossOver or Wine process
        /// (including unbundled `wineloader` / `wine64-preloader` / `wine-preloader`).
        static func isCrossOverOrWineCandidate(_ candidateBundleId: String) -> Bool {
            candidateBundleId.hasPrefix("com.codeweavers.")
                || candidateBundleId.hasPrefix("org.winehq.")
                || candidateBundleId.hasPrefix("unbundled.wine")
        }

        /// Returns true when `candidateBundleId` is an exact match for `targetAppId`,
        /// a same-vendor dot-separated child helper (e.g. `com.valvesoftware.steam.helper`
        /// for `com.valvesoftware.steam`), or a CrossOver/Wine process foregrounded from
        /// a CrossOver bottle stub. Rejects case mismatches, sibling prefixes without
        /// a dot separator (e.g. `com.valvesoftware.steam2`), and empty/malformed suffixes.
        static func matchesTargetOrChildHelper(
            candidateBundleId: String?,
            targetAppId: String
        ) -> Bool {
            guard let candidate = candidateBundleId, !candidate.isEmpty, !targetAppId.isEmpty else {
                return false
            }
            if candidate == targetAppId {
                return true
            }
            if candidate.hasPrefix(targetAppId + ".") {
                let suffix = candidate.dropFirst(targetAppId.count + 1)
                return !suffix.isEmpty && !suffix.hasPrefix(".") && !suffix.hasSuffix(".")
            }
            if isCrossOverTarget(targetAppId) && isCrossOverOrWineCandidate(candidate) {
                return true
            }
            return false
        }

        /// Returns true ONLY when `candidateBundleId` is a strict dot-separated child helper
        /// of `targetAppId` (distinct from `targetAppId` itself).
        static func isChildHelper(
            candidateBundleId: String?,
            targetAppId: String
        ) -> Bool {
            guard let candidate = candidateBundleId, candidate != targetAppId else {
                return false
            }
            return matchesTargetOrChildHelper(candidateBundleId: candidate, targetAppId: targetAppId)
        }

        /// Returns true for tiny sentinel / off-screen helper windows (e.g. Steam's 1x1
        /// sentinel window at (-15000, 16116)) that must not count as visible user UI windows.
        static func isSentinelWindowBounds(_ rect: CGRect) -> Bool {
            !rect.origin.x.isFinite
                || !rect.origin.y.isFinite
                || !rect.size.width.isFinite
                || !rect.size.height.isFinite
                || rect.size.width <= 2
                || rect.size.height <= 2
        }

        func verify(_ app: NSRunningApplication, allowChildHelper: Bool = false) throws {
            guard !app.isTerminated, app.processIdentifier > 0 else {
                throw Self.stale
            }
            let appEffectiveId = AccessibilityEngine.effectiveBundleId(for: app)
            let matches: Bool
            if allowChildHelper && target.windowId == nil {
                matches = Self.matchesTargetOrChildHelper(
                    candidateBundleId: appEffectiveId,
                    targetAppId: target.appId
                )
            } else {
                matches = appEffectiveId == target.appId
            }
            guard matches else {
                throw Self.stale
            }
            if let id = target.windowId, AccessibilityEngine.windowOwnerPIDMap()[id] != app.processIdentifier {
                throw ComputerAPIError(httpStatus: 404, code: "window_not_found",
                                       message: "Window '\(id)' not found in '\(target.appId)'.")
            }
        }

        /// Both launch and focus acknowledge just the observed owner. A sibling instance or
        /// a merely visible window of the same process is not proof of the requested focus.
        /// When `allowChildHelper` is enabled (unpinned activation only), accepts a verified
        /// same-vendor child helper ONLY after enforcing full policy checks against the helper's
        /// bundle ID and live window title.
        func receipt(
            _ snapshot: AppsResult,
            pid: pid_t,
            allowChildHelper: Bool = false,
            secureInput: Bool = IsSecureEventInputEnabled()
        ) throws -> AppsResult {
            guard let app = snapshot.apps.first(where: { $0.pid == pid }), app.frontmost else {
                throw Self.stale
            }
            let matchesBundle: Bool
            if allowChildHelper && target.windowId == nil {
                matchesBundle = Self.matchesTargetOrChildHelper(
                    candidateBundleId: app.appId,
                    targetAppId: target.appId
                )
            } else {
                matchesBundle = app.appId == target.appId
            }
            guard matchesBundle else {
                throw Self.stale
            }
            if app.appId != target.appId {
                let focusedTitle = app.windows.first(where: \.focused)?.title ?? app.windows.first?.title
                try authorize(
                    bundleId: app.appId,
                    title: focusedTitle,
                    allowPendingWindow: app.windows.isEmpty,
                    secureInput: secureInput
                )
            }
            let focusedID = app.windows.first(where: \.focused)?.windowId
            guard target.windowId == nil || focusedID == target.windowId else { throw Self.stale }
            return AppsResult(apps: [app], focusedWindowId: focusedID)
        }

        /// LaunchServices resolves bundle IDs case-insensitively and may otherwise substitute a
        /// different running installation. Only open the exact bundle we checked, never a document.
        func launchConfiguration(at url: URL) throws -> NSWorkspace.OpenConfiguration {
            guard target.windowId == nil, url.isFileURL, Bundle(url: url)?.bundleIdentifier == target.appId else {
                throw Self.stale
            }
            let config = NSWorkspace.OpenConfiguration()
            config.activates = true
            config.promptsUserIfNeeded = false
            config.createsNewApplicationInstance = false
            config.allowsRunningApplicationSubstitution = false
            return config
        }

        /// Resolves a launchable `.app` bundle URL whose exact `CFBundleIdentifier` matches `targetAppId`.
        ///
        /// Self-updating and multi-stage apps (e.g. Steam running from
        /// `~/Library/Application Support/Steam/Steam.AppBundle/Steam`) expose a running
        /// `NSRunningApplication.bundleURL` without a `.app` extension that LaunchServices rejects.
        /// Prefer `existingBundleURL` ONLY when it is a `.app` bundle with exact matching bundle ID;
        /// otherwise fall back to LaunchServices' installed `.app` URL (`installedBundleURL`).
        static func resolveLaunchBundleURL(
            targetAppId: String,
            existingBundleURL: URL?,
            installedBundleURL: URL?,
            bundleIdentifierOf: (URL) -> String? = { Bundle(url: $0)?.bundleIdentifier }
        ) -> URL? {
            func isValidAppBundle(_ url: URL) -> Bool {
                url.isFileURL
                    && url.pathExtension.lowercased() == "app"
                    && bundleIdentifierOf(url) == targetAppId
            }
            if let existing = existingBundleURL, isValidAppBundle(existing) {
                return existing
            }
            if let installed = installedBundleURL, isValidAppBundle(installed) {
                return installed
            }
            return nil
        }

        struct ProcessCandidate: Equatable, Sendable {
            let pid: pid_t
            let bundleId: String?
            let isTerminated: Bool

            init(pid: pid_t, bundleId: String?, isTerminated: Bool) {
                self.pid = pid
                self.bundleId = bundleId
                self.isTerminated = isTerminated
            }

            init(app: NSRunningApplication) {
                self.pid = app.processIdentifier
                self.bundleId = AccessibilityEngine.effectiveBundleId(for: app)
                self.isTerminated = app.isTerminated
            }
        }

        enum HandoffDecision: Equatable, Sendable {
            case keepCurrent
            case handoff(pid: pid_t)
            case waitForReplacement
            case stale
        }

        /// Evaluates whether a cold-launched bootstrapper process (e.g. `/Applications/Steam.app`)
        /// handed off execution to another running process sharing the EXACT same `target.appId`.
        /// Never matches a different bundle ID, never triggers on pinned windows, and never
        /// triggers when `allowSameBundleHandoff == false`.
        func evaluateHandoff(
            current: ProcessCandidate,
            frontmost: ProcessCandidate?,
            runningMatch: ProcessCandidate?,
            allowSameBundleHandoff: Bool
        ) -> HandoffDecision {
            guard allowSameBundleHandoff && target.windowId == nil else {
                return (!current.isTerminated && current.pid > 0 && current.bundleId == target.appId)
                    ? .keepCurrent
                    : .stale
            }
            if let front = frontmost,
               !front.isTerminated,
               front.pid > 0,
               front.bundleId == target.appId,
               front.pid != current.pid
            {
                return .handoff(pid: front.pid)
            }
            if !current.isTerminated && current.pid > 0 && current.bundleId == target.appId {
                return .keepCurrent
            }
            if let match = runningMatch,
               !match.isTerminated,
               match.pid > 0,
               match.bundleId == target.appId
            {
                return .handoff(pid: match.pid)
            }
            if current.isTerminated && current.bundleId == target.appId {
                return .waitForReplacement
            }
            return .stale
        }
    }

    static let defaultActivationSettleTimeout: Duration = .milliseconds(400)
    static let coldLaunchSettleTimeout: Duration = .milliseconds(1_500)

    private func authorizeActivation(_ activation: Activation, from source: Activation.Foreground,
                                     title: String?, allowPendingTargetWindow: Bool = false,
                                     allowTargetForeground: Activation.Foreground? = nil,
                                     focusedSecure: Bool) throws {
        // WindowServer metadata must belong to this PID, not another instance.
        let sourceTitle = findWindowMetadata(pid: source.pid, windowId: nil, bundleId: source.bundleId)?.title
        try activation.authorizeDispatch(from: source, current: .current, sourceTitle: sourceTitle,
                                         targetTitle: title,
                                         allowPendingTargetWindow: allowPendingTargetWindow,
                                         allowTargetForeground: allowTargetForeground,
                                         focusedSecure: focusedSecure,
                                         secureInput: IsSecureEventInputEnabled())
    }

    public func focusApp(
        target: Target, scope: CursorScope = .app,
        onStarting: @Sendable () async -> (@Sendable () -> Void)? = { nil },
        checkLease: @escaping @Sendable () throws -> Void = {},
        onActivated: @Sendable (CursorAnchor?) async -> Void = { _ in }
    ) async throws -> AppsResult {
        let activation = Activation(
            target: target, policy: policy, checkLease: checkLease,
            paneIdentifier: { [weak self] in self?.systemSettingsPaneIdentifier(target: target) }
        )
        try activation.authorize(allowPendingWindow: true)
        guard let source = Activation.Foreground.current else { throw Activation.stale }
        let app = try resolveRunningApp(target: target)
        let pid = app.processIdentifier
        let title = findWindowMetadata(target: target)?.title
        try authorizeActivation(activation, from: source, title: title, focusedSecure: false)
        let finishIntent = scope == .desktop ? await onStarting() : nil
        defer { finishIntent?() }
        // Keep AX messaging off the main thread. Recheck owner, title, Secure Input
        // and the input lease on main after the final potentially slow AX read.
        let secureField = isFocusedElementSecureField()
        let activated = try await MainActor.run {
            try activation.verify(app)
            try authorizeActivation(activation, from: source, title: title, focusedSecure: secureField)
            if app.isHidden {
                app.unhide()
                try activation.authorize(title: title)
            }
            return app.activate(options: [.activateAllWindows])
        }

        if AXIsProcessTrusted() {
            try await Self.runOnAXQueue { [self] in
                let isFrontmost = NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
                if !activated || !isFrontmost || self.windowPresence(target: target) == .offSpace {
                    let axApp = AXUIElementCreateApplication(pid)
                    AXUIElementSetMessagingTimeout(axApp, Self.messagingTimeoutSeconds)
                    try activation.verify(app)
                    try activation.authorize(title: self.findWindowMetadata(target: target)?.title)
                    _ = AXUIElementSetAttributeValue(axApp, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
                }
            }
        }
        return try await finishActivation(activation, app: app, scope: scope, onActivated: onActivated)
    }

    private func activateRunningAppDirectly(
        _ app: NSRunningApplication,
        activation: Activation,
        source: Activation.Foreground
    ) async throws {
        let pid = app.processIdentifier
        let targetForeground = Activation.Foreground(pid: pid, bundleId: activation.target.appId)
        // Re-sample live window metadata and Secure Input / focused secure field immediately
        // before MainActor activation rather than reusing stale pre-openApplication snapshots.
        let initialMeta = findWindowMetadata(
            pid: pid,
            windowId: activation.target.windowId,
            bundleId: activation.target.appId
        )
        let secureField = isFocusedElementSecureField()
        let activated = try await MainActor.run {
            try activation.verify(app)
            try authorizeActivation(
                activation,
                from: source,
                title: initialMeta?.title,
                allowPendingTargetWindow: initialMeta == nil,
                allowTargetForeground: targetForeground,
                focusedSecure: secureField
            )
            if app.isHidden {
                app.unhide()
                try activation.authorize(title: initialMeta?.title, allowPendingWindow: initialMeta == nil)
            }
            // Activate all windows of the running app (followed by AX kAXFrontmostAttribute +
            // unminimize/raise below when needed), matching focusApp cleanly on macOS 14+.
            return app.activate(options: [.activateAllWindows])
        }

        if AXIsProcessTrusted() {
            try await Self.runOnAXQueue { [self] in
                let isFrontmost = NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
                let axApp = AXUIElementCreateApplication(pid)
                AXUIElementSetMessagingTimeout(axApp, Self.messagingTimeoutSeconds)
                if !activated || !isFrontmost || self.windowPresence(target: activation.target) == .offSpace {
                    try activation.verify(app)
                    let liveMeta = self.findWindowMetadata(
                        pid: pid,
                        windowId: activation.target.windowId,
                        bundleId: activation.target.appId
                    )
                    // Only allow pending-window bypass when NO window exists (`liveMeta == nil`);
                    // an existing window with an empty/unreadable title MUST fail closed.
                    try activation.authorize(title: liveMeta?.title, allowPendingWindow: liveMeta == nil)
                    _ = AXUIElementSetAttributeValue(axApp, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
                }
                // If the running app has no real on-screen windows yet (ignoring tiny 1x1
                // sentinel windows like Steam's off-screen helper), unminimize and raise its
                // main/first AX window (with policy + lease re-checks before every AX mutation).
                if Self.windowIDs(
                    forPID: pid,
                    options: [.optionOnScreenOnly, .excludeDesktopElements],
                    ignoreSentinelWindows: true
                ).isEmpty {
                    var winObj: CFTypeRef?
                    let candidate: AXUIElement?
                    if AXUIElementCopyAttributeValue(axApp, kAXMainWindowAttribute as CFString, &winObj) == .success,
                       let el = winObj, CFGetTypeID(el) == AXUIElementGetTypeID()
                    {
                        candidate = (el as! AXUIElement)
                    } else if AXUIElementCopyAttributeValue(axApp, kAXWindowsAttribute as CFString, &winObj) == .success,
                              let wins = winObj as? [AXUIElement]
                    {
                        candidate = wins.first
                    } else {
                        candidate = nil
                    }
                    if let window = candidate {
                        let winTitle = self.copyStringAttribute(window, attribute: kAXTitleAttribute as CFString)
                        // Mutating an already-existing AXUIElement window MUST fail closed on
                        // nil/empty titles (`allowPendingWindow: false`), matching finishActivation.
                        if self.copyBoolAttribute(window, attribute: kAXMinimizedAttribute as CFString) == true {
                            try activation.verify(app)
                            try activation.authorize(title: winTitle)
                            _ = AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
                        }
                        try activation.verify(app)
                        try activation.authorize(title: winTitle)
                        _ = AXUIElementPerformAction(window, kAXRaiseAction as CFString)
                        try activation.authorize(title: winTitle)
                        _ = AXUIElementSetAttributeValue(window, kAXMainAttribute as CFString, kCFBooleanTrue)
                    }
                }
            }
        }
    }

    public func launchApp(
        target: Target, scope: CursorScope = .app,
        onStarting: @Sendable () async -> (@Sendable () -> Void)? = { nil },
        checkLease: @escaping @Sendable () throws -> Void = {},
        onActivated: @Sendable (CursorAnchor?) async -> Void = { _ in }
    ) async throws -> AppsResult {
        let activation = Activation(
            target: target, policy: policy, checkLease: checkLease,
            paneIdentifier: { [weak self] in self?.systemSettingsPaneIdentifier(target: target) }
        )
        try activation.authorize(allowPendingWindow: true)
        guard target.windowId == nil, let source = Activation.Foreground.current else { throw Activation.stale }
        try authorizeActivation(activation, from: source, title: nil, allowPendingTargetWindow: true, focusedSecure: false)
        let finishIntent = scope == .desktop ? await onStarting() : nil
        defer { finishIntent?() }
        let existing = findRunningApp(bundleId: target.appId)
        let workspace = NSWorkspace.shared

        if let existing {
            try activation.verify(existing)
            let secureField = isFocusedElementSecureField()
            let existingMeta = findWindowMetadata(
                pid: existing.processIdentifier,
                windowId: target.windowId,
                bundleId: target.appId
            )
            try authorizeActivation(
                activation,
                from: source,
                title: existingMeta?.title,
                allowPendingTargetWindow: existingMeta == nil,
                focusedSecure: secureField
            )
            let launchURL = Activation.resolveLaunchBundleURL(
                targetAppId: target.appId,
                existingBundleURL: existing.bundleURL,
                installedBundleURL: workspace.urlForApplication(withBundleIdentifier: target.appId)
            )
            // A running standard `.app` bundle (same bundle path) can use openApplication so
            // windowless document apps (e.g. TextEdit/Pages) reopen cleanly. For self-updating /
            // inner-bundle apps (e.g. Steam running from Steam.AppBundle/Steam) whose bundleURL
            // differs from the outer `.app`, or whenever openApplication throws on a running app,
            // fall back directly to activating `existing` instead of spawning a redundant
            // bootstrapper or surfacing a LaunchServices NSError.
            var openedRunning: NSRunningApplication?
            let sameBundlePath = launchURL != nil
                && existing.bundleURL?.standardizedFileURL == launchURL?.standardizedFileURL
            if let launchURL, sameBundlePath,
               let config = try? activation.launchConfiguration(at: launchURL)
            {
                if let opened = try? await workspace.openApplication(at: launchURL, configuration: config),
                   !opened.isTerminated,
                   Self.effectiveBundleId(for: opened) == target.appId
                {
                    if opened == existing {
                        openedRunning = opened
                    } else if existing.isTerminated {
                        try activation.verify(opened)
                        openedRunning = opened
                    }
                }
            }
            if let opened = openedRunning {
                return try await finishActivation(
                    activation,
                    app: opened,
                    scope: scope,
                    allowSameBundleHandoff: Activation.isCrossOverTarget(target.appId),
                    onActivated: onActivated
                )
            }
            try await activateRunningAppDirectly(
                existing,
                activation: activation,
                source: source
            )
            do {
                let directResult = try await finishActivation(
                    activation,
                    app: existing,
                    scope: scope,
                    allowSameBundleHandoff: Activation.isCrossOverTarget(target.appId),
                    onActivated: onActivated
                )
                let hasVisibleWindow = directResult.apps.contains { listedApp in
                    listedApp.windows.contains { !Activation.isSentinelWindowBounds($0.bounds.cgRect) }
                }
                if hasVisibleWindow || sameBundlePath {
                    return directResult
                }
                // Inner-bundle running app (e.g. Steam.AppBundle/Steam vs /Applications/Steam.app)
                // came forward without any visible window: try openApplication so LaunchServices
                // delivers kAEReopenApplication and reopens closed windows cleanly.
                if let launchURL, let config = try? activation.launchConfiguration(at: launchURL) {
                    let retrySecureField = isFocusedElementSecureField()
                    guard let retryForeground = Activation.Foreground.current else {
                        throw Activation.stale
                    }
                    try authorizeActivation(
                        activation,
                        from: retryForeground,
                        title: nil,
                        allowPendingTargetWindow: true,
                        focusedSecure: retrySecureField
                    )
                    let reopened: NSRunningApplication?
                    do {
                        reopened = try await workspace.openApplication(at: launchURL, configuration: config)
                    } catch is CancellationError {
                        throw CancellationError()
                    } catch let apiError as ComputerAPIError {
                        throw apiError
                    } catch {
                        reopened = nil
                    }
                    if let reopened {
                        do {
                            return try await finishActivation(
                                activation,
                                app: reopened,
                                scope: scope,
                                timeout: Self.coldLaunchSettleTimeout,
                                allowSameBundleHandoff: true,
                                onActivated: onActivated
                            )
                        } catch {
                            if !Activation.shouldFallbackToDirectResultAfterReopenError(error) {
                                throw error
                            }
                        }
                    }
                }
                return directResult
            } catch let error as ComputerAPIError where error.code == "stale_observation" && !sameBundlePath {
                // Direct activation did not bring the inner-bundle app or its child helper to
                // the foreground: fall back to LaunchServices openApplication(at:) with
                // same-bundle handoff so kAEReopenApplication reopens closed windows cleanly.
                guard let launchURL, let config = try? activation.launchConfiguration(at: launchURL) else {
                    throw error
                }
                let retrySecureField = isFocusedElementSecureField()
                guard let retryForeground = Activation.Foreground.current else {
                    throw Activation.stale
                }
                try authorizeActivation(
                    activation,
                    from: retryForeground,
                    title: nil,
                    allowPendingTargetWindow: true,
                    focusedSecure: retrySecureField
                )
                let reopened: NSRunningApplication
                do {
                    reopened = try await workspace.openApplication(at: launchURL, configuration: config)
                } catch is CancellationError {
                    throw CancellationError()
                } catch let apiError as ComputerAPIError {
                    throw apiError
                } catch {
                    throw ComputerAPIError(
                        httpStatus: 500,
                        code: "action_failed",
                        message: "Failed to reopen '\(target.appId)': \(error.localizedDescription)"
                    )
                }
                return try await finishActivation(
                    activation,
                    app: reopened,
                    scope: scope,
                    timeout: Self.coldLaunchSettleTimeout,
                    allowSameBundleHandoff: true,
                    onActivated: onActivated
                )
            }
        }

        // Cold launch: resolve the installed `.app` bundle, verify exact bundle ID, and wrap any
        // LaunchServices NSError in a typed 500 `action_failed` error (never raw NSError).
        guard let installedURL = workspace.urlForApplication(withBundleIdentifier: target.appId) else {
            throw ComputerAPIError(httpStatus: 404, code: "app_not_found",
                                   message: "No installed macOS application found for bundle ID '\(target.appId)'.")
        }
        let config = try activation.launchConfiguration(at: installedURL)
        let secureField = isFocusedElementSecureField()
        try authorizeActivation(
            activation,
            from: source,
            title: nil,
            allowPendingTargetWindow: true,
            focusedSecure: secureField
        )
        let opened: NSRunningApplication
        do {
            opened = try await workspace.openApplication(at: installedURL, configuration: config)
        } catch is CancellationError {
            throw CancellationError()
        } catch let apiError as ComputerAPIError {
            throw apiError
        } catch {
            throw ComputerAPIError(
                httpStatus: 500,
                code: "action_failed",
                message: "Failed to launch '\(target.appId)': \(error.localizedDescription)"
            )
        }
        return try await finishActivation(
            activation,
            app: opened,
            scope: scope,
            timeout: Self.coldLaunchSettleTimeout,
            allowSameBundleHandoff: true,
            onActivated: onActivated
        )
    }

    enum ActivationFrame: Equatable {
        case pending
        case foreground(CursorAnchor?)
    }

    /// Share focus's 400 ms settle budget (and 1.5 s budget for cold launches). A visible app
    /// exits immediately on its first exposed frame; a genuinely windowless foreground app gets
    /// a nil receipt. Bound by elapsed time so a slow AX provider can't cost 16 messaging timeouts.
    static func settleActivation(
        timeout: Duration = defaultActivationSettleTimeout,
        sample: () async throws -> ActivationFrame
    ) async throws -> ActivationFrame {
        let clock = ContinuousClock()
        let interval = Duration.milliseconds(25)
        let deadline = clock.now + timeout
        while true {
            try Task.checkCancellation()
            let frame = try await sample()
            if case .foreground(.some) = frame { return frame }
            guard clock.now < deadline else { return frame }
            try await clock.sleep(until: min(deadline, clock.now + interval))
        }
    }

    private func finishActivation(
        _ activation: Activation,
        app: NSRunningApplication,
        scope: CursorScope,
        timeout: Duration = defaultActivationSettleTimeout,
        allowSameBundleHandoff: Bool = false,
        onActivated: @Sendable (CursorAnchor?) async -> Void
    ) async throws -> AppsResult {
        let target = activation.target
        let axTrusted = AXIsProcessTrusted()
        let initialTargetApp = app
        var needsRaise = axTrusted && target.windowId != nil
        var activeApp = app
        let allowExitedCrossOverStubHandoff = allowSameBundleHandoff && Activation.isCrossOverTarget(target.appId)
        let isParentTargetRunning: @Sendable () -> Bool = { [self] in
            (!initialTargetApp.isTerminated && Self.effectiveBundleId(for: initialTargetApp) == target.appId)
                || self.findRunningApp(bundleId: target.appId) != nil
        }
        let frame = try await Self.settleActivation(timeout: timeout) { [self] in
            try activation.checkLease()
            let currentApp = activeApp
            let currentPid = currentApp.processIdentifier
            if needsRaise, let windowId = target.windowId {
                // A Space switch can delay AXWindow discovery. Raise once, only when the
                // pinned handle becomes available; never send a second activation on a timer.
                needsRaise = try await Self.runOnAXQueue { [self] in
                    guard let window = self.findAXWindow(pid: currentPid, windowId: windowId) else { return true }
                    let title = self.copyStringAttribute(window, attribute: kAXTitleAttribute as CFString)
                    if self.copyBoolAttribute(window, attribute: kAXMinimizedAttribute as CFString) == true {
                        try activation.verify(currentApp)
                        try activation.authorize(title: title)
                        _ = AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
                    }
                    try activation.verify(currentApp)
                    try activation.authorize(title: title)
                    _ = AXUIElementPerformAction(window, kAXRaiseAction as CFString)
                    try activation.authorize(title: title)
                    _ = AXUIElementSetAttributeValue(window, kAXMainAttribute as CFString, kCFBooleanTrue)
                    return false
                }
            }
            let (stepFrame, nextApp) = try await Self.runOnAXQueue { [self] () throws -> (ActivationFrame, NSRunningApplication) in
                var resolved = currentApp
                let currentBundleId = Self.effectiveBundleId(for: currentApp)
                if allowSameBundleHandoff && target.windowId == nil && currentBundleId == target.appId {
                    let frontApp = NSWorkspace.shared.frontmostApplication
                    let runningMatch = currentApp.isTerminated ? self.findRunningApp(bundleId: target.appId) : nil
                    let decision = activation.evaluateHandoff(
                        current: Activation.ProcessCandidate(app: currentApp),
                        frontmost: frontApp.map(Activation.ProcessCandidate.init(app:)),
                        runningMatch: runningMatch.map(Activation.ProcessCandidate.init(app:)),
                        allowSameBundleHandoff: true
                    )
                    switch decision {
                    case .keepCurrent:
                        break
                    case let .handoff(handoffPid):
                        let replacement: NSRunningApplication?
                        if let frontApp, frontApp.processIdentifier == handoffPid {
                            replacement = frontApp
                        } else if let runningMatch, runningMatch.processIdentifier == handoffPid {
                            replacement = runningMatch
                        } else {
                            replacement = NSRunningApplication(processIdentifier: handoffPid)
                        }
                        guard let replacement else { throw Activation.stale }
                        try activation.verify(replacement)
                        let handoffMeta = self.findWindowMetadata(
                            pid: replacement.processIdentifier,
                            windowId: nil,
                            bundleId: target.appId
                        )
                        // Only allow pending-window bypass when NO window exists (`handoffMeta == nil`);
                        // an existing window with an empty/unreadable title MUST fail closed.
                        try activation.authorize(title: handoffMeta?.title, allowPendingWindow: handoffMeta == nil)
                        resolved = replacement
                    case .waitForReplacement:
                        // CrossOver bottle stubs legitimately exit once Wine/CrossOver takes
                        // the foreground; let the policy-checked helper block below adopt it.
                        let hasForegroundWineHelper: Bool
                        if allowExitedCrossOverStubHandoff,
                           let frontApp,
                           !frontApp.isTerminated,
                           frontApp.processIdentifier > 0,
                           let frontId = Self.effectiveBundleId(for: frontApp),
                           Activation.isChildHelper(candidateBundleId: frontId, targetAppId: target.appId)
                        {
                            hasForegroundWineHelper = true
                        } else {
                            hasForegroundWineHelper = false
                        }
                        if !hasForegroundWineHelper {
                            try activation.authorize(allowPendingWindow: true)
                            return (.pending, currentApp)
                        }
                    case .stale:
                        throw Activation.stale
                    }
                }
                // Helper-process / CrossOver-Wine UI support (unpinned only, e.g. Steam's UI
                // owned by `com.valvesoftware.steam.helper` while `com.valvesoftware.steam` is
                // running, or a CrossOver bottle launching `unbundled.wineloader`): accept a
                // frontmost helper ONLY after enforcing policy on its effective bundle ID and
                // live window title.
                if target.windowId == nil,
                   let frontApp = NSWorkspace.shared.frontmostApplication,
                   !frontApp.isTerminated,
                   frontApp.processIdentifier > 0,
                   frontApp.processIdentifier != resolved.processIdentifier,
                   let frontBundleId = Self.effectiveBundleId(for: frontApp),
                   Activation.isChildHelper(candidateBundleId: frontBundleId, targetAppId: target.appId),
                   (isParentTargetRunning() || allowExitedCrossOverStubHandoff)
                {
                    try activation.verify(frontApp, allowChildHelper: true)
                    let helperMeta = self.findWindowMetadata(
                        pid: frontApp.processIdentifier,
                        windowId: nil,
                        bundleId: frontBundleId
                    )
                    try activation.authorize(
                        bundleId: frontBundleId,
                        title: helperMeta?.title,
                        allowPendingWindow: helperMeta == nil
                    )
                    resolved = frontApp
                }
                guard let resolvedBundleId = Self.effectiveBundleId(for: resolved) else {
                    throw Activation.stale
                }
                let resolvedIsHelper = Activation.isChildHelper(
                    candidateBundleId: resolvedBundleId,
                    targetAppId: target.appId
                )
                if resolvedIsHelper && !(isParentTargetRunning() || allowExitedCrossOverStubHandoff) {
                    throw Activation.stale
                }
                let pid = resolved.processIdentifier
                try activation.verify(resolved, allowChildHelper: resolvedIsHelper)
                guard NSWorkspace.shared.frontmostApplication == resolved else { return (.pending, resolved) }
                if target.windowId != nil {
                    guard self.windowPresence(target: target) == .onScreen,
                          !axTrusted || self.isFocusedInputWindow(target: target) else { return (.pending, resolved) }
                } else if Self.windowIDs(
                    forPID: pid,
                    options: [.optionOnScreenOnly, .excludeDesktopElements],
                    ignoreSentinelWindows: true
                ).isEmpty {
                    // Avoid AX IPC against an app that hasn't published a real visible window yet
                    // (or only owns an off-screen 1x1 sentinel window).
                    return (.foreground(nil), resolved)
                }
                let effectiveTarget = Target(appId: resolvedBundleId, windowId: target.windowId)
                let anchor = self.cursorAnchor(target: effectiveTarget, scope: scope)
                guard anchor == nil || anchor?.window.pid == pid else { throw Activation.stale }
                return (.foreground(anchor), resolved)
            }
            activeApp = nextApp
            return stepFrame
        }
        let finalApp = activeApp
        let finalPid = finalApp.processIdentifier
        guard let finalBundleId = Self.effectiveBundleId(for: finalApp) else {
            throw Activation.stale
        }
        let finalIsHelper = Activation.isChildHelper(candidateBundleId: finalBundleId, targetAppId: target.appId)
        guard case let .foreground(anchor) = frame, NSWorkspace.shared.frontmostApplication == finalApp else {
            if let id = target.windowId, windowPresence(target: target) == .offSpace {
                throw ScreenCaptureErrorClassifier.makeWindowOffSpaceError(
                    appId: target.appId, windowId: id, reason: "window_off_space"
                )
            }
            throw Activation.stale
        }
        if finalIsHelper && !(isParentTargetRunning() || allowExitedCrossOverStubHandoff) {
            throw Activation.stale
        }
        let finalTitle = Self.nonEmptyTitle(findWindowMetadata(pid: finalPid, windowId: target.windowId, bundleId: finalBundleId)?.title)
            ?? Self.nonEmptyTitle(anchor?.window.title)
        let noOnScreenWindows = (anchor == nil)
            && Self.windowIDs(
                forPID: finalPid,
                options: [.optionOnScreenOnly, .excludeDesktopElements],
                ignoreSentinelWindows: target.windowId == nil
            ).isEmpty
        try activation.authorize(
            bundleId: finalBundleId,
            title: finalTitle,
            allowPendingWindow: noOnScreenWindows
        )
        await onActivated(anchor)
        let result = await Self.runOnAXQueue { [self] in self.listApps(onlyPID: finalPid) }
        try activation.checkLease()
        guard NSWorkspace.shared.frontmostApplication == finalApp else { throw Activation.stale }
        return try activation.receipt(result, pid: finalPid, allowChildHelper: finalIsHelper)
    }

    /// Performs AX window management operations (`move`, `resize`, `minimize`, `zoom`, `close`)
    /// on the target application's window while enforcing Accessibility trust, `PolicyEngine`,
    /// and active lease validation immediately before mutation.
    public func manageWindow(
        target: Target,
        operation: AppsOperation,
        x: Double?,
        y: Double?,
        width: Double?,
        height: Double?,
        checkLease: @escaping @Sendable () throws -> Void
    ) async throws -> AppsResult {
        guard operation.isWindowManagement else {
            throw ComputerAPIError(
                httpStatus: 400,
                code: "invalid_params",
                message: "Operation '\(operation.rawValue)' is not a window management operation."
            )
        }
        guard AXIsProcessTrusted() else {
            throw ComputerAPIError(
                httpStatus: 403,
                code: "permission_denied",
                message: "Accessibility permission is required to manage application windows.",
                details: ["permission": .string("accessibility")]
            )
        }
        try checkLease()
        return try await Self.runOnAXQueue { [self] () throws -> AppsResult in
            try checkLease()
            guard let app = self.findRunningApp(bundleId: target.appId, windowId: target.windowId) else {
                throw ComputerAPIError(
                    httpStatus: 404,
                    code: "target_not_found",
                    message: "Application '\(target.appId)' is not running."
                )
            }
            let pid = app.processIdentifier
            let window: AXUIElement
            if let winId = target.windowId, !winId.isEmpty {
                guard let matched = self.findAXWindow(pid: pid, windowId: winId) else {
                    throw ComputerAPIError(
                        httpStatus: 404,
                        code: "window_not_found",
                        message: "Window '\(winId)' not found in '\(target.appId)'."
                    )
                }
                window = matched
            } else {
                let axApp = AXUIElementCreateApplication(pid)
                AXUIElementSetMessagingTimeout(axApp, Self.messagingTimeoutSeconds)
                var focusedOrMain: CFTypeRef?
                if AXUIElementCopyAttributeValue(axApp, kAXFocusedWindowAttribute as CFString, &focusedOrMain) == .success,
                   let el = focusedOrMain, CFGetTypeID(el) == AXUIElementGetTypeID()
                {
                    window = (el as! AXUIElement)
                } else if AXUIElementCopyAttributeValue(axApp, kAXMainWindowAttribute as CFString, &focusedOrMain) == .success,
                          let el = focusedOrMain, CFGetTypeID(el) == AXUIElementGetTypeID()
                {
                    window = (el as! AXUIElement)
                } else {
                    var winsObj: CFTypeRef?
                    guard AXUIElementCopyAttributeValue(axApp, kAXWindowsAttribute as CFString, &winsObj) == .success,
                          let wins = winsObj as? [AXUIElement],
                          let firstWin = wins.first
                    else {
                        throw ComputerAPIError(
                            httpStatus: 404,
                            code: "window_not_found",
                            message: "No manageable window found in '\(target.appId)'."
                        )
                    }
                    window = firstWin
                }
            }

            let liveTitle = self.copyStringAttribute(window, attribute: kAXTitleAttribute as CFString)
            if case let .deny(code, message) = self.policy.evaluateInput(
                bundleId: target.appId,
                windowTitle: liveTitle,
                isSecureInputEnabled: IsSecureEventInputEnabled(),
                paneIdentifier: self.systemSettingsPaneIdentifier(window: window)
            ) {
                throw ComputerAPIError(httpStatus: 403, code: code, message: message)
            }
            try checkLease()

            let axErr: AXError
            switch operation {
            case .move:
                guard let x, let y, x.isFinite, y.isFinite else {
                    throw ComputerAPIError(httpStatus: 400, code: "invalid_params", message: "apps move requires finite 'x' and 'y'.")
                }
                var pt = CGPoint(x: x, y: y)
                guard let axVal = AXValueCreate(.cgPoint, &pt) else {
                    throw ComputerAPIError(httpStatus: 500, code: "ax_action_failed", message: "Failed to construct AXPosition value.")
                }
                axErr = AXUIElementSetAttributeValue(window, kAXPositionAttribute as CFString, axVal)
            case .resize:
                guard let width, let height, width.isFinite, height.isFinite, width > 0, height > 0 else {
                    throw ComputerAPIError(httpStatus: 400, code: "invalid_params", message: "apps resize requires positive finite 'width' and 'height'.")
                }
                var sz = CGSize(width: width, height: height)
                guard let axVal = AXValueCreate(.cgSize, &sz) else {
                    throw ComputerAPIError(httpStatus: 500, code: "ax_action_failed", message: "Failed to construct AXSize value.")
                }
                axErr = AXUIElementSetAttributeValue(window, kAXSizeAttribute as CFString, axVal)
            case .minimize:
                axErr = AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanTrue)
            case .zoom:
                var btnRef: CFTypeRef?
                let btnErr = AXUIElementCopyAttributeValue(window, kAXZoomButtonAttribute as CFString, &btnRef)
                guard btnErr == .success, let btnRef, CFGetTypeID(btnRef) == AXUIElementGetTypeID() else {
                    throw ComputerAPIError(
                        httpStatus: 409,
                        code: "ax_action_failed",
                        message: "Target window does not expose an AXZoomButton.",
                        retryable: false
                    )
                }
                axErr = AXUIElementPerformAction(btnRef as! AXUIElement, kAXPressAction as CFString)
            case .close:
                var btnRef: CFTypeRef?
                let btnErr = AXUIElementCopyAttributeValue(window, kAXCloseButtonAttribute as CFString, &btnRef)
                guard btnErr == .success, let btnRef, CFGetTypeID(btnRef) == AXUIElementGetTypeID() else {
                    throw ComputerAPIError(
                        httpStatus: 409,
                        code: "ax_action_failed",
                        message: "Target window does not expose an AXCloseButton.",
                        retryable: false
                    )
                }
                axErr = AXUIElementPerformAction(btnRef as! AXUIElement, kAXPressAction as CFString)
            case .list, .focus, .launch:
                axErr = .failure
            }

            if axErr != .success {
                throw ComputerAPIError(
                    httpStatus: 409,
                    code: "ax_action_failed",
                    message: "Window operation '\(operation.rawValue)' on '\(target.appId)' failed with AXError \(axErr.rawValue).",
                    retryable: true
                )
            }
            return self.listApps(onlyPID: pid)
        }
    }

    // MARK: - AX Observation (Tier 0)

    /// Captures a semantic AX tree (`mode: "ax"` or `"ax_diff"`) with zero Screen Recording calls,
    /// running AX Mach IPC traversals on the dedicated AX GCD queue and yielding cleanly via
    /// `Task.sleep` during cold Chromium/Electron shell settle so Swift's cooperative pool is never blocked.
    ///
    /// Bounded by a wall-clock deadline and a node cap (`maxNodes`, clamped to
    /// `hardMaxNodeTraversalCap`); task cancellation (client abort) stops the traversal.
    public func observeAX(
        target: Target,
        observationId: String,
        mode: ObserveMode,
        baseObservationId: String?,
        maxDepth: Int?,
        lineBudget: Int?,
        includeMenus: Bool = false,
        maxNodes: Int? = nil,
        windowCache: WindowListCache? = nil
    ) async throws -> (tree: AXTree, windowTitle: String?, windowBounds: Rect?) {
        let capture = try await captureAXAsync(
            target: target,
            maxDepth: maxDepth,
            includeMenus: includeMenus,
            maxNodes: maxNodes,
            windowCache: windowCache
        )
        let (tree, _) = diffEngine.buildTree(
            target: target, observationId: observationId, rawNodes: capture.nodes,
            requestedDiff: mode == .axDiff, baseObservationId: mode == .axDiff ? baseObservationId : nil,
            lineBudget: lineBudget, truncated: capture.truncated, controls: capture.controls
        )
        return (tree, capture.title, capture.bounds)
    }

    private struct Capture: @unchecked Sendable {
        let nodes: [RawAXNode]
        let controls: [String: AXControl]
        let truncated: Bool
        let title: String?
        let bounds: Rect?
    }

    private struct InitialAXPass: @unchecked Sendable {
        let axApp: AXUIElement
        let rootElement: AXUIElement
        let depthLimit: Int
        let nodes: [RawAXNode]
        let controls: [String: AXControl]
        let truncated: Bool
        let resolvedTitle: String?
        let windowMetaBounds: Rect?
        let needsSettle: Bool
    }

    private struct RetryAXPass: @unchecked Sendable {
        let nodes: [RawAXNode]
        let controls: [String: AXControl]
        let truncated: Bool
    }

    private struct CaptureFlightKey: Hashable {
        let target: Target
        let maxDepth: Int?
        let maxNodes: Int
        let includeMenus: Bool
    }

    /// Single-flight capture shared by concurrent requests for the same target: one traversal
    /// runs and every waiter receives the same result. The traversal is only cancelled once
    /// every waiter has been cancelled, so one aborted client never breaks a peer's observe.
    private final class CaptureFlight: @unchecked Sendable {
        let flag = CancellationFlag()
        private let lock = NSLock()
        private var waiters = 0
        private var cancelledWaiters = 0
        private var finished = false
        private var outcome: Result<Capture, Error>?
        private var continuations: [CheckedContinuation<Capture, Error>] = []

        var isDoomed: Bool { flag.isCancelled }

        func begin() {
            lock.lock()
            waiters += 1
            lock.unlock()
        }

        func cancellationRequested() {
            lock.lock()
            cancelledWaiters += 1
            let allCancelled = cancelledWaiters >= waiters
            lock.unlock()
            if allCancelled { flag.cancel() }
        }

        func finish(_ result: Result<Capture, Error>) {
            lock.lock()
            guard !finished else {
                lock.unlock()
                return
            }
            finished = true
            outcome = result
            let pending = continuations
            continuations.removeAll()
            lock.unlock()
            for continuation in pending { continuation.resume(with: result) }
        }

        func wait() async throws -> Capture {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Capture, Error>) in
                lock.lock()
                if let outcome {
                    lock.unlock()
                    continuation.resume(with: outcome)
                    return
                }
                continuations.append(continuation)
                lock.unlock()
            }
        }
    }

    /// Clamps the additive `max_nodes` observe parameter to `[1, hardMaxNodeTraversalCap]`.
    static func clampedNodeCap(_ requested: Int?) -> Int {
        guard let requested else { return maxNodeTraversalCap }
        return max(1, min(requested, hardMaxNodeTraversalCap))
    }

    private func captureAXAsync(
        target: Target,
        maxDepth: Int?,
        includeMenus: Bool,
        maxNodes: Int? = nil,
        windowCache: WindowListCache? = nil
    ) async throws -> Capture {
        let nodeCap = Self.clampedNodeCap(maxNodes)
        let key = CaptureFlightKey(target: target, maxDepth: maxDepth, maxNodes: nodeCap, includeMenus: includeMenus)
        let (flight, isOwner): (CaptureFlight, Bool) = flightLock.withLock {
            if let existing = captureFlights[key], !existing.isDoomed {
                return (existing, false)
            }
            let created = CaptureFlight()
            captureFlights[key] = created
            return (created, true)
        }

        flight.begin()
        return try await withTaskCancellationHandler {
            if isOwner {
                let result: Result<Capture, Error>
                do {
                    let capture = try await self.performCapture(
                        target: target,
                        maxDepth: maxDepth,
                        includeMenus: includeMenus,
                        maxNodes: nodeCap,
                        cancellation: flight.flag,
                        windowCache: windowCache
                    )
                    result = .success(capture)
                } catch {
                    result = .failure(error)
                }
                self.flightLock.withLock {
                    if self.captureFlights[key] === flight {
                        self.captureFlights.removeValue(forKey: key)
                    }
                }
                flight.finish(result)
            }
            return try await flight.wait()
        } onCancel: {
            flight.cancellationRequested()
        }
    }

    private func performCapture(
        target: Target,
        maxDepth: Int?,
        includeMenus: Bool,
        maxNodes: Int,
        cancellation: CancellationFlag,
        windowCache: WindowListCache?
    ) async throws -> Capture {
        let initial = try await Self.runOnAXQueue { [self] () throws -> InitialAXPass in
            try self.prepareAndRunInitialAXPass(
                target: target,
                maxDepth: maxDepth,
                probe: false,
                maxNodes: maxNodes,
                cancellation: cancellation,
                windowCache: windowCache
            )
        }

        var rawNodes = initial.nodes
        var identityToElement = initial.controls
        var truncated = initial.truncated

        // Bounded non-blocking settle ONLY when the traversal looks like a cold Chromium/Electron
        // shell (or a web-capable PID just enabled for the first time with no AXWebArea).
        // Non-Chromium native apps incur zero wait; the whole loop is capped by
        // `settleDeadlineSeconds` and stops at the first retry that shows no growth.
        if initial.needsSettle, !cancellation.isCancelled {
            let settleDeadline = ProcessInfo.processInfo.systemUptime + Self.settleDeadlineSeconds
            let settleBudget = TraversalBudget(
                maxNodes: maxNodes,
                deadlineUptime: settleDeadline,
                messagingTimeoutSeconds: Self.messagingTimeoutSeconds
            )
            let initialCount = rawNodes.count
            let materialGrowthTarget = initialCount + max(10, initialCount / 2)
            let axAppBox = UncheckedBox(value: initial.axApp)
            let rootBox = UncheckedBox(value: initial.rootElement)
            let depthLimit = initial.depthLimit
            for _ in 0..<9 {
                if cancellation.isCancelled || ProcessInfo.processInfo.systemUptime >= settleDeadline { break }
                try? await Task.sleep(nanoseconds: 50_000_000)
                if cancellation.isCancelled || ProcessInfo.processInfo.systemUptime >= settleDeadline { break }
                let retry = await Self.runOnAXQueue { [self] () -> RetryAXPass in
                    let rootElement = rootBox.value
                    var retryNodes: [RawAXNode] = []
                    var retryControls: [String: AXControl] = [:]
                    var retryTruncated = false
                    self.traverse(
                        element: rootElement,
                        parentIdentity: nil,
                        indexInParent: 0,
                        pathPrefix: "0",
                        depth: 0,
                        maxDepth: depthLimit,
                        isApplicationRoot: CFEqual(rootElement, axAppBox.value),
                        budget: settleBudget,
                        cancellation: cancellation,
                        rawNodes: &retryNodes,
                        identityToElement: &retryControls,
                        truncated: &retryTruncated
                    )
                    return RetryAXPass(nodes: retryNodes, controls: retryControls, truncated: retryTruncated)
                }
                let retryHasWebArea = retry.nodes.contains { $0.role == "AXWebArea" }
                if retryHasWebArea || retry.nodes.count > rawNodes.count {
                    rawNodes = retry.nodes
                    identityToElement = retry.controls
                    truncated = retry.truncated
                } else {
                    // No growth: the shell is not waking up further; never re-traverse the tree.
                    break
                }
                if retryHasWebArea || rawNodes.count >= materialGrowthTarget {
                    break
                }
            }
        }

        let rootBox = UncheckedBox(value: initial.rootElement)
        let fallbackBounds = initial.windowMetaBounds
        let resolvedBounds = await Self.runOnAXQueue { [self] () -> Rect? in
            self.copyBounds(rootBox.value) ?? fallbackBounds
        }
        let capture = Capture(
            nodes: rawNodes,
            controls: identityToElement,
            truncated: truncated,
            title: initial.resolvedTitle,
            bounds: resolvedBounds
        )
        guard includeMenus else { return capture }
        let depthLimit = initial.depthLimit
        return await Self.runOnAXQueue { [self] in
            self.addingMenus(to: capture, target: target, root: rootBox.value, depth: depthLimit)
        }
    }

    // Polling is a private read: synchronous single-pass with zero sleeps, no public observation,
    // new ref, cache replacement, observer registration or AX-enablement write.
    private func captureAXProbe(target: Target, maxDepth: Int?, includeMenus: Bool) throws -> Capture {
        let budget = TraversalBudget.probe()
        let pass = try prepareAndRunInitialAXPass(
            target: target,
            maxDepth: maxDepth,
            probe: true,
            budget: budget
        )
        let capture = Capture(
            nodes: pass.nodes,
            controls: pass.controls,
            truncated: pass.truncated,
            title: pass.resolvedTitle,
            bounds: nil
        )
        return includeMenus
            ? addingMenus(
                to: capture,
                target: target,
                root: pass.rootElement,
                depth: pass.depthLimit,
                budget: budget
            )
            : capture
    }

    private func prepareAndRunInitialAXPass(
        target: Target,
        maxDepth: Int?,
        probe: Bool,
        budget: TraversalBudget? = nil,
        maxNodes: Int? = nil,
        cancellation: CancellationFlag? = nil,
        windowCache: WindowListCache? = nil
    ) throws -> InitialAXPass {
        let resolvedBudget = budget ?? (probe ? TraversalBudget.probe() : TraversalBudget.fullObservation(maxNodes: Self.clampedNodeCap(maxNodes)))
        // Check policy first (hard deny-list).
        let windowMeta = findWindowMetadata(target: target, cache: windowCache)
        if case let .deny(code, msg) = policy.evaluateObservation(
            target: target,
            windowTitle: windowMeta?.title,
            paneIdentifier: systemSettingsPaneIdentifier(target: target, windowCache: windowCache)
        ) {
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
        let runningApp = try resolveRunningApp(target: target, cache: windowCache)

        let pid = runningApp.processIdentifier
        let axApp = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(axApp, resolvedBudget.messagingTimeoutSeconds)

        // Assert Chromium/Electron accessibility enablement ONCE per PID so full trees are
        // exposed without writing two attributes on every observation.
        var justEnabled = false
        if !probe {
            justEnabled = markEnhancedAXEnabled(pid: pid)
            if justEnabled {
                assertEnhancedAccessibility(on: axApp)
            }
            ensureObserverInstalled(pid: pid, target: target)
        }

        let rootElement: AXUIElement
        if let winId = target.windowId {
            guard let found = findAXWindow(pid: pid, windowId: winId, cache: windowCache) else {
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

        if probe && !CFEqual(rootElement, axApp) {
            AXUIElementSetMessagingTimeout(rootElement, resolvedBudget.messagingTimeoutSeconds)
        }

        if !probe && justEnabled && !CFEqual(rootElement, axApp) {
            assertEnhancedAccessibility(on: rootElement)
        }

        // Check actual AX window title against consent/security sheet policy too, and
        // recognize sensitive System Settings panes by locale-independent AX identifier.
        let resolvedTitle = Self.nonEmptyTitle(copyStringAttribute(rootElement, attribute: kAXTitleAttribute as CFString))
            ?? Self.nonEmptyTitle(windowMeta?.title)
        let paneIdentifier = policy.isSystemSettings(bundleId: target.appId)
            ? systemSettingsPaneIdentifier(axApp: axApp, root: rootElement)
            : nil
        if case let .deny(code, msg) = policy.evaluateObservation(
            target: target,
            windowTitle: resolvedTitle,
            paneIdentifier: paneIdentifier
        ) {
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
            isApplicationRoot: CFEqual(rootElement, axApp),
            budget: resolvedBudget,
            cancellation: cancellation,
            rawNodes: &rawNodes,
            identityToElement: &identityToElement,
            truncated: &truncated
        )

        let needsSettle: Bool
        if probe {
            needsSettle = false
        } else {
            let initialHasWebArea = rawNodes.contains { $0.role == "AXWebArea" }
            needsSettle = !truncated && (AXDiffEngine.looksLikeSparseWebShell(nodes: rawNodes)
                || (justEnabled && rawNodes.count <= 60 && !initialHasWebArea && Self.isWebCapableApp(runningApp)))
        }

        return InitialAXPass(
            axApp: axApp,
            rootElement: rootElement,
            depthLimit: depthLimit,
            nodes: rawNodes,
            controls: identityToElement,
            truncated: truncated,
            resolvedTitle: resolvedTitle,
            windowMetaBounds: windowMeta?.bounds,
            needsSettle: needsSettle
        )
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

    // MARK: - Desktop Application Menus

    /// An application's `AXMenuBar` is separate from its focused window. Never
    /// fall back to the first/main window for this window-external surface.
    private func applicationMenu(
        target: Target,
        expectedWindow: AXUIElement? = nil,
        messagingTimeout: Float = AccessibilityEngine.messagingTimeoutSeconds
    ) -> ApplicationMenu? {
        guard AXIsProcessTrusted(), let app = findRunningApp(bundleId: target.appId, windowId: target.windowId),
              app.activationPolicy == .regular, !app.isHidden, Self.effectiveBundleId(for: app) == target.appId,
              NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier else { return nil }
        let pid = app.processIdentifier
        guard pid != getpid() else { return nil }
        let axApp = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(axApp, messagingTimeout)
        func handle(_ key: String) -> AXUIElement? {
            var value: CFTypeRef?
            guard AXUIElementCopyAttributeValue(axApp, key as CFString, &value) == .success,
                  let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
            return (value as! AXUIElement)
        }
        guard let window = handle(kAXFocusedWindowAttribute), let winID = Self.cgWindowID(for: window),
              expectedWindow.map({ Self.axWindowsEqual($0, window) }) ?? true,
              copyStringAttribute(window, attribute: kAXRoleAttribute as CFString) == kAXWindowRole,
              copyBoolAttribute(window, attribute: kAXModalAttribute as CFString) != true,
              copyElementArrayAttribute(window, attribute: "AXSheets" as CFString).isEmpty,
              !copyElementArrayAttribute(window, attribute: kAXChildrenAttribute as CFString).contains(where: {
                  copyStringAttribute($0, attribute: kAXRoleAttribute as CFString) == kAXSheetRole
              }),
              let bar = handle(kAXMenuBarAttribute), let rawWindows = Self.cursorWindows() else { return nil }
        let windows = enrichSystemSettingsWindowTitles(in: rawWindows)
        return ApplicationMenu(
            target: target,
            policy: policy,
            pid: pid,
            frontmost: NSWorkspace.shared.frontmostApplication?.processIdentifier,
            focusedWindow: String(winID),
            title: copyStringAttribute(window, attribute: kAXTitleAttribute as CFString),
            secure: IsSecureEventInputEnabled() || isFocusedElementSecure(target: target),
            windows: windows,
            displays: Self.activeDisplayBounds(),
            bar: bar,
            read: { Self.readMenuItem($0, messagingTimeout: messagingTimeout) },
            hitTest: { point in
                guard let hit = Self.systemWideAXElement(at: point, timeout: messagingTimeout) else {
                    return nil
                }
                var owner: pid_t = 0
                guard AXUIElementGetPid(hit, &owner) == .success, owner == pid else { return nil }
                return hit
            },
            parentOf: { hit in
                var hitOwner: pid_t = 0
                guard AXUIElementGetPid(hit, &hitOwner) == .success, hitOwner == pid else { return nil }
                var parentRef: CFTypeRef?
                guard AXUIElementCopyAttributeValue(hit, kAXParentAttribute as CFString, &parentRef) == .success,
                      let parentRef, CFGetTypeID(parentRef) == AXUIElementGetTypeID() else { return nil }
                let parentEl = parentRef as! AXUIElement
                var parentOwner: pid_t = 0
                guard AXUIElementGetPid(parentEl, &parentOwner) == .success, parentOwner == pid else { return nil }
                return parentEl
            }
        )
    }

    /// Resolves children for menu elements: on macOS 15/26 AppKit, an open `AXMenu` can report
    /// an empty non-nil `AXVisibleChildren` array `[]` while `AXChildren` contains all menu items.
    package static func resolvedMenuChildren<T>(role: String, visible: [T]?, children: [T]) -> [T] {
        role == kAXMenuRole ? ((visible?.isEmpty == false ? visible : nil) ?? children) : children
    }

    private static let menuAttributes = [
        kAXRoleAttribute, kAXSubroleAttribute, kAXIdentifierAttribute,
        kAXTitleAttribute, kAXEnabledAttribute, kAXHiddenAttribute,
        kAXSelectedAttribute, kAXPositionAttribute,
        kAXSizeAttribute, kAXChildrenAttribute, kAXVisibleChildrenAttribute,
    ]

    private static func readMenuItem(
        _ element: AXUIElement,
        messagingTimeout: Float = AccessibilityEngine.messagingTimeoutSeconds
    ) -> ApplicationMenu.Item? {
        if messagingTimeout < Self.messagingTimeoutSeconds {
            AXUIElementSetMessagingTimeout(element, messagingTimeout)
        }
        var pid: pid_t = 0
        var result: CFArray?
        guard AXUIElementGetPid(element, &pid) == .success,
              AXUIElementCopyMultipleAttributeValues(element, menuAttributes as CFArray, [], &result) == .success,
              let values = result as? [Any], values.count == menuAttributes.count,
              let role = values[0] as? String else { return nil }
        var point = CGPoint.zero
        var size = CGSize.zero
        var bounds: Rect?
        if CFGetTypeID(values[7] as CFTypeRef) == AXValueGetTypeID(),
           CFGetTypeID(values[8] as CFTypeRef) == AXValueGetTypeID(),
           AXValueGetValue(values[7] as! AXValue, .cgPoint, &point),
           AXValueGetValue(values[8] as! AXValue, .cgSize, &size)
        {
            bounds = Rect(
                finiteX: Double(point.x),
                y: Double(point.y),
                width: Double(size.width),
                height: Double(size.height)
            )
        }
        let children = values[9] as? [AXUIElement] ?? []
        let visible = values[10] as? [AXUIElement]
        return ApplicationMenu.Item(
            pid: pid,
            role: role,
            subrole: values[1] as? String,
            identifier: values[2] as? String,
            title: values[3] as? String,
            enabled: values[4] as? Bool == true,
            hidden: values[5] as? Bool == true,
            selected: values[6] as? Bool,
            bounds: bounds,
            children: Self.resolvedMenuChildren(role: role, visible: visible, children: children)
        )
    }

    private func addingMenus(
        to capture: Capture,
        target: Target,
        root: AXUIElement,
        depth: Int,
        budget: TraversalBudget = .fullObservation()
    ) -> Capture {
        if let deadlineUptime = budget.deadlineUptime,
           ProcessInfo.processInfo.systemUptime >= deadlineUptime
        {
            return capture
        }
        guard let menu = applicationMenu(
            target: target,
            expectedWindow: root,
            messagingTimeout: budget.messagingTimeoutSeconds
        ) else { return capture }
        let rows = menu.rows(
            maxDepth: depth,
            maxNodes: budget.maxNodes,
            deadlineUptime: budget.deadlineUptime
        )
        guard !rows.isEmpty, isFocusedInputWindow(target: target), !IsSecureEventInputEnabled() else { return capture }
        var nodes = capture.nodes
        var controls = capture.controls
        // Keep the document root first, but don't bury the menu behind an
        // entire browser document when the caller requests a small line budget.
        nodes.insert(contentsOf: rows.map(\.node), at: min(nodes.count, 1))
        for row in rows { controls[row.node.identityKey] = row.control }
        return Capture(
            nodes: Array(nodes.prefix(budget.maxNodes)),
            controls: controls,
            truncated: capture.truncated || nodes.count > budget.maxNodes,
            title: capture.title,
            bounds: capture.bounds
        )
    }

    /// Resolve from the live foreground menu bar again rather than a retained menu frame.
    /// Pointer motion can switch or dismiss an open menu before clicking.
    func menuAnchor(target: Target, observationId: String, ref: String) throws -> CursorAnchor {
        guard let control = diffEngine.menuControl(target: target, observationId: observationId, ref: ref),
              let menu = applicationMenu(target: target), let anchor = menu.resolve(control),
              diffEngine.menuControl(target: target, observationId: observationId, ref: ref) == control,
              NSWorkspace.shared.frontmostApplication?.processIdentifier == anchor.window.pid,
              !IsSecureEventInputEnabled() else {
            throw ComputerAPIError(httpStatus: 409, code: "stale_ref", message: "Observe the visible menu again.", retryable: true)
        }
        return anchor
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
            isSecureEventInputEnabled: (background || operation == .setValue) ? secureEnabled : false,
            paneIdentifier: systemSettingsPaneIdentifier(target: target)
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
        guard let control = diffEngine.control(target: target, ref: ref), control.menu == nil else { throw staleRef() }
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
                  let expected = findAXWindow(pid: pid, windowId: id), Self.axWindowsEqual(window, expected) else {
                throw staleRef()
            }
            if case let .deny(code, message) = policy.evaluateInput(
                target: target,
                windowTitle: Self.nonEmptyTitle(copyStringAttribute(window, attribute: kAXTitleAttribute as CFString)),
                isSecureEventInputEnabled: IsSecureEventInputEnabled(),
                paneIdentifier: policy.isSystemSettings(bundleId: target.appId)
                    ? systemSettingsPaneIdentifier(window: window) : nil
            ) { throw ComputerAPIError(httpStatus: 403, code: code, message: message) }
        } else {
            // Re-verify the live owning AX window title immediately before foreground AX dispatch
            // so switching System Settings panes between pre-flight and action never fails open
            // (and works authoritatively even without Screen Recording where kCGWindowName is nil).
            let owning = owningWindow(element)
            let owningTitle = owning.flatMap {
                Self.nonEmptyTitle(copyStringAttribute($0, attribute: kAXTitleAttribute as CFString))
            } ?? Self.nonEmptyTitle(windowMeta?.title)
            let paneIdentifier: String? = {
                guard policy.isSystemSettings(bundleId: target.appId), let owning else { return nil }
                return systemSettingsPaneIdentifier(window: owning)
            }()
            if case let .deny(code, message) = policy.evaluateInput(
                target: target,
                windowTitle: owningTitle,
                isSecureEventInputEnabled: operation == .setValue ? IsSecureEventInputEnabled() : false,
                paneIdentifier: paneIdentifier
            ) {
                throw ComputerAPIError(httpStatus: 403, code: code, message: message)
            }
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
        baselineSignature: String?,
        includeMenus: Bool = false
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
            return probe(target: target, match: match, includeMenus: includeMenus)?.found == true

        case .axChange:
            guard let baselineSignature, let current = currentTreeSignature(for: target, includeMenus: includeMenus) else { return false }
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

    private func probe(target: Target, match: String? = nil, includeMenus: Bool = false) -> (signature: String?, found: Bool)? {
        try? diffEngine.probe(target: target, match: match) { depth in
            let capture = try captureAXProbe(target: target, maxDepth: depth, includeMenus: includeMenus)
            return (capture.nodes, capture.controls)
        }
    }

    public func currentTreeSignature(for target: Target, includeMenus: Bool = false) -> String? {
        probe(target: target, includeMenus: includeMenus)?.signature
    }

    public func frontmostAppId() -> String? {
        NSWorkspace.shared.frontmostApplication.flatMap(Self.effectiveBundleId(for:))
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
    public func runningAppPID(bundleId: String, windowId: String? = nil, windowCache: WindowListCache? = nil) -> pid_t? {
        findRunningApp(bundleId: bundleId, windowId: windowId, cache: windowCache)?.processIdentifier
    }

    /// Resolves the PID of a running application for `target`, honoring `target.windowId` when set.
    public func runningAppPID(target: Target, windowCache: WindowListCache? = nil) -> pid_t? {
        runningAppPID(bundleId: target.appId, windowId: target.windowId, windowCache: windowCache)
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
        guard AXValueGetValue(boundsRef as! AXValue, .cgRect, &cgRect),
              !cgRect.isNull, !cgRect.isInfinite,
              cgRect.origin.x.isFinite, cgRect.origin.y.isFinite,
              cgRect.size.width.isFinite, cgRect.size.height.isFinite,
              cgRect.size.width >= 0, cgRect.size.height >= 0
        else {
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
        guard AXUIElementGetPid(element, &pid) == .success, pid != getpid(), findBundleId(pid: pid) == target.appId,
              let window = owningWindow(element), let bounds = copyBounds(window)?.cgRect else { return nil }
        let point = caret ? resolveInsertionPoint(forFocusedElement: element)
            : CursorCaretGeometry.resolveInsertionPoint(caretBounds: nil, elementBounds: copyBounds(element)?.cgRect)
        guard let point,
              let anchor = cursorAnchor(target: target, point: point, windowBounds: bounds, scope: scope),
              anchor.window.pid == pid,
              let verified = findAXWindow(pid: pid, windowId: anchor.window.id), Self.axWindowsEqual(verified, window) else { return nil }
        // A control can be clipped or covered even *inside* its window. Check the handle
        // (or a child label/icon), rather than just the window enclosing its bounds.
        if !caret && !CFEqual(window, element) {
            // Never run per-app AX hit-testing against our own PID off-main: HIServices
            // dispatches `-[NSApplication accessibilityHitTest:]` synchronously in-process.
            guard pid != getpid() else { return nil }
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

    /// Resolves the current cursor anchor for an observed AX element `ref` without performing
    /// any action, enabling pre-action cursor glide before `AXPress` / `AXShowMenu` / `AXSetValue`.
    func axElementCursorAnchor(target: Target, ref: String, scope: CursorScope = .app) -> CursorAnchor? {
        guard let control = diffEngine.control(target: target, ref: ref) else { return nil }
        return cursorAnchor(target: target, element: control.element, caret: false, scope: scope)
    }

    /// Include other windows of the same PID, sheets and higher layers as
    /// occluders when `allowInteractiveOverlays == false`; when `true`, permits
    /// popup menus, same-PID sheets/popovers/modal panels, sandboxed Open/Save file pickers,
    /// and (in `.desktop` scope) non-denied OS chrome after `PolicyEngine` verification.
    func cursorAnchor(target: Target, point: CGPoint? = nil, windowBounds: CGRect? = nil,
                      scope: CursorScope = .app, allowInteractiveOverlays: Bool = false) -> CursorAnchor? {
        guard let app = findRunningApp(bundleId: target.appId, windowId: target.windowId), !app.isHidden,
              let rawWindows = Self.cursorWindows() else { return nil }
        let pid = app.processIdentifier
        let windows = annotateAXWindowMembership(in: rawWindows, forPID: pid)
        if !allowInteractiveOverlays, let windowBounds,
           CursorWindow.matchingAXWindow(pid: pid, id: target.windowId, bounds: windowBounds, windows: windows) == nil
        {
            return nil
        }
        return CursorAnchor.resolve(
            pid: pid, frontmostPID: NSWorkspace.shared.frontmostApplication?.processIdentifier,
            windowID: target.windowId, windowBounds: allowInteractiveOverlays ? nil : windowBounds,
            point: point, windows: windows, scope: scope,
            displayBounds: Self.activeDisplayBounds(), hotspotHitPID: Self.systemWideHitTestPID,
            allowInteractiveOverlays: allowInteractiveOverlays,
            policy: allowInteractiveOverlays ? policy : nil,
            targetBundleId: target.appId,
            onDisplay: Self.onDisplay
        )
    }

    /// Thread-safe pure CoreGraphics check returning `true` when any finite Quartz-space point
    /// in `points` falls inside (within a 1 pt rounding margin) an on-screen visible (`alpha > 0`)
    /// window owned by `ownPID` (defaults to `getpid()`).
    ///
    /// Fails safe to `true` if `CGWindowListCopyWindowInfo` returns `nil` so callers never invoke
    /// `AXUIElementCopyElementAtPosition` off-main when own-window overlap cannot be ruled out.
    package static func anyPointOverlapsOwnVisibleWindow(
        _ points: [CGPoint],
        ownPID: pid_t = getpid()
    ) -> Bool {
        let validPoints = points.filter { $0.x.isFinite && $0.y.isFinite }
        guard !validPoints.isEmpty else { return false }
        guard let list = CGWindowListCopyWindowInfo(
            [.optionOnScreenOnly, .excludeDesktopElements],
            kCGNullWindowID
        ) as? [NSDictionary] else {
            return true
        }
        for row in list {
            guard let pid = (row[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
                  pid == ownPID,
                  let alpha = (row[kCGWindowAlpha as String] as? NSNumber)?.doubleValue,
                  alpha > 0,
                  let rawBounds = row[kCGWindowBounds as String] as? NSDictionary
            else {
                continue
            }
            var rect = CGRect.zero
            guard CGRectMakeWithDictionaryRepresentation(rawBounds, &rect),
                  CursorCaretGeometry.isValidElementRect(rect)
            else {
                continue
            }
            let padded = rect.insetBy(dx: -1.0, dy: -1.0)
            if validPoints.contains(where: { padded.contains($0) }) {
                return true
            }
        }
        return false
    }

    package static func pointOverlapsOwnVisibleWindow(
        _ point: CGPoint,
        ownPID: pid_t = getpid()
    ) -> Bool {
        anyPointOverlapsOwnVisibleWindow([point], ownPID: ownPID)
    }

    /// Thread-safe wrapper around system-wide `AXUIElementCopyElementAtPosition`.
    ///
    /// On macOS, calling `AXUIElementCopyElementAtPosition(systemWide, x, y, &hit)` off the Main
    /// Thread is safe ONLY when WindowServer resolves `(x, y)` to an external PID. Whenever `(x, y)`
    /// lands on a visible window owned by `getpid()` (`PillPanel`, `ResponseCardPanel`, permission
    /// windows, etc.), `HIServices` calls `-[NSApplication accessibilityHitTest:]` -> `_NSViewHitTest`
    /// synchronously in-process on the calling thread, violating Swift 6 `@MainActor` isolation on
    /// our `NSView` subclasses and terminating the companion with `SIGTRAP`.
    ///
    /// - Fast path (no overlap with any own on-screen window): executes directly on the calling
    ///   thread with zero main-thread hop or UI latency.
    /// - Own-window overlap path: runs synchronously on `DispatchQueue.main` with a tight messaging
    ///   timeout (`min(timeout, 0.20)`), so AppKit's in-process `accessibilityHitTest:` executes
    ///   strictly on `@MainActor`.
    ///
    /// **Deadlock invariant (audited across all callers):** every call chain reaching
    /// `systemWideAXElement(at:)` (via `systemWideHitTestPID(at:)` or `applicationMenu(...)`)
    /// holds ZERO locks (`NSLock` / `NSCondition` / `OSAllocatedUnfairLock`) that the Main Thread
    /// can wait on.
    package static func systemWideAXElement(
        at point: CGPoint,
        timeout: Float = 0.25
    ) -> AXUIElement? {
        guard AXIsProcessTrusted(), point.x.isFinite, point.y.isFinite else {
            return nil
        }
        func performHitTest(messagingTimeout: Float) -> AXUIElement? {
            let systemWide = AXUIElementCreateSystemWide()
            AXUIElementSetMessagingTimeout(systemWide, messagingTimeout)
            var hitRef: AXUIElement?
            guard AXUIElementCopyElementAtPosition(
                systemWide,
                Float(point.x),
                Float(point.y),
                &hitRef
            ) == .success else {
                return nil
            }
            return hitRef
        }
        if Thread.isMainThread || !pointOverlapsOwnVisibleWindow(point) {
            return performHitTest(messagingTimeout: timeout)
        }
        let mainTimeout = min(timeout, 0.20)
        return DispatchQueue.main.sync {
            performHitTest(messagingTimeout: mainTimeout)
        }
    }

    /// Queries macOS's system-wide Accessibility hit-test at global top-left Quartz `point`
    /// and returns the PID of the interactive element that would actually receive a click
    /// there, or `nil` on any failure / untrusted state (strict fail-closed).
    ///
    /// Used exclusively to verify that a macOS 27+ full-display `Dock` / `Notification Centre`
    /// shell canvas is transparent pass-through at the hotspot rather than hosting a painted
    /// Notification Centre banner, visible Dock icon strip, or Mission Control overlay.
    /// Never invoke this inside the 60 Hz `AgentCursorOverlay` visual paint tick.
    package static func systemWideHitTestPID(at point: CGPoint) -> pid_t? {
        guard let hitEl = systemWideAXElement(at: point, timeout: 0.25) else {
            return nil
        }
        var hitPid: pid_t = 0
        guard AXUIElementGetPid(hitEl, &hitPid) == .success, hitPid > 0 else {
            return nil
        }
        return hitPid
    }

    /// Thread-safe pure CoreGraphics enumeration of active display bounds in top-left Quartz
    /// global coordinates (`CGDisplayBounds`). Returns `[]` on error so callers fail closed
    /// on full-display shell canvas checks.
    static func activeDisplayBounds() -> [CGRect] {
        var displayCount: UInt32 = 0
        guard CGGetActiveDisplayList(0, nil, &displayCount) == .success, displayCount > 0 else {
            return []
        }
        var ids = [CGDirectDisplayID](repeating: 0, count: Int(displayCount))
        guard CGGetActiveDisplayList(displayCount, &ids, &displayCount) == .success else {
            return []
        }
        let resolvedCount = min(Int(displayCount), ids.count)
        var result: [CGRect] = []
        result.reserveCapacity(resolvedCount)
        for i in 0..<resolvedCount {
            let rect = CGDisplayBounds(ids[i])
            if CursorCaretGeometry.isValidElementRect(rect) {
                result.append(rect)
            }
        }
        return result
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
        let ownPID = getpid()
        // Pre-populate per-call PID → bundle ID cache from NSWorkspace (with `""` as negative-cache
        // sentinel) so resolving `ownerBundleId` does zero per-window Mach IPC on repeated PIDs.
        var bundleIDByPID: [pid_t: String] = [:]
        let runningApps = NSWorkspace.shared.runningApplications
        bundleIDByPID.reserveCapacity(runningApps.count)
        for app in runningApps {
            let appPID = app.processIdentifier
            if let bid = Self.effectiveBundleId(for: app), !bid.isEmpty {
                bundleIDByPID[appPID] = bid
            } else if bundleIDByPID[appPID] == nil {
                bundleIDByPID[appPID] = ""
            }
        }
        var windows: [CursorWindow] = []
        windows.reserveCapacity(list.count)
        for row in list {
            guard let pid = (row[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
                  let number = (row[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
                  let layer = (row[kCGWindowLayer as String] as? NSNumber)?.intValue,
                  let alpha = row[kCGWindowAlpha as String] as? NSNumber,
                  let raw = row[kCGWindowBounds as String] as? NSDictionary else { return nil }
            // When `!includeOverlay`, exclude ALL windows owned by our own companion process
            // (`PillPanel`, `ResponseCardPanel`, permission guides, and `AgentCursorPanel`)
            // so companion HUD chrome can never cause false input occlusion.
            if alpha.doubleValue == 0 || (!includeOverlay && pid == ownPID) { continue }
            // The relative-window option can explicitly include an off-Space
            // or minimized window; never infer its visibility from membership.
            if id == number && (row[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue != true { return nil }
            var rect = CGRect.zero
            guard CGRectMakeWithDictionaryRepresentation(raw, &rect) else { return nil }
            guard CursorCaretGeometry.isValidElementRect(rect) else { continue }
            let ownerName = row[kCGWindowOwnerName as String] as? String
            let title = row[kCGWindowName as String] as? String
            let cachedBundleID: String
            if let existing = bundleIDByPID[pid] {
                cachedBundleID = existing
            } else {
                let resolved = NSRunningApplication(processIdentifier: pid).flatMap(Self.effectiveBundleId(for:)) ?? ""
                bundleIDByPID[pid] = resolved
                cachedBundleID = resolved
            }
            windows.append(CursorWindow(
                pid: pid,
                id: String(number),
                bounds: rect,
                layer: layer,
                isAXWindow: nil,
                title: title,
                alpha: alpha.doubleValue,
                ownerName: ownerName,
                ownerBundleId: cachedBundleID.isEmpty ? nil : cachedBundleID
            ))
        }
        return windows
    }

    /// Purely visual 60 Hz overlay mount visibility check (zero input clicks pass through
    /// this path; physical click dispatch enforces `systemWideHitTestPID(at:) == target.pid`).
    ///
    /// Never queries AX on a frame tick. Full-display macOS 27+ `Dock` / `Notification Centre`
    /// canvases are treated as transparent ONLY when `anchor.point` lies inside an active
    /// display's `visibleDisplayBounds` (`NSScreen.visibleFrame` in top-left Quartz coords),
    /// keeping the Dock strip and menu-bar bands fail-closed. Fails closed when
    /// `visibleDisplayBounds` is empty.
    static func isCursorAnchorVisible(_ anchor: CursorAnchor, visibleDisplayBounds: [CGRect] = []) -> Bool {
        let window = anchor.window
        guard let id = CGWindowID(window.id), let windows = cursorWindows(aboveAndIncluding: id) else { return false }
        if anchor.menuSurface != nil {
            return ApplicationMenu.visible(
                anchor,
                frontmost: NSWorkspace.shared.frontmostApplication?.processIdentifier,
                windows: windows
            )
        }
        let visualPassThrough: ((CGPoint) -> pid_t?)? = visibleDisplayBounds.isEmpty
            ? nil
            : { point in
                visibleDisplayBounds.contains { $0.contains(point) } ? window.pid : nil
            }
        return CursorAnchor.resolve(pid: window.pid, frontmostPID: NSWorkspace.shared.frontmostApplication?.processIdentifier,
                                    windowID: window.id, windowBounds: window.bounds, point: anchor.point,
                                    windows: windows, scope: .desktop, displayBounds: activeDisplayBounds(),
                                    hotspotHitPID: visualPassThrough, onDisplay: onDisplay) == anchor
    }

    func appScopedIntent(target: Target, label: String) -> String {
        guard let raw = findRunningApp(bundleId: target.appId, windowId: target.windowId)?.localizedName,
              let name = CursorFeedback.publicLabel(raw), name != target.appId else { return label }
        return AgentCursorView.appScopedIntent(name: name, intent: label)
    }

    package static func nonEmptyTitle(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }

    /// Resolves the live AX window title (`kAXTitleAttribute`) for `pid` (and optional `windowId`).
    /// Serves as the authoritative title source for System Settings when `kCGWindowName` is nil or
    /// omitted (e.g., when Screen Recording is not granted).
    public func liveAXWindowTitle(pid: pid_t, windowId: String? = nil) -> String? {
        guard pid > 0 else { return nil }
        if let resolver = axWindowTitleResolver {
            return Self.nonEmptyTitle(resolver(pid, windowId))
        }
        guard AXIsProcessTrusted() else { return nil }
        let axApp = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(axApp, Self.messagingTimeoutSeconds)
        let window: AXUIElement?
        if let windowId, !windowId.isEmpty {
            window = findAXWindow(pid: pid, windowId: windowId)
        } else {
            window = focusedOrMainAXWindow(axApp: axApp)
        }
        guard let window else { return nil }
        return Self.nonEmptyTitle(copyStringAttribute(window, attribute: kAXTitleAttribute as CFString))
    }

    /// Enriches any System Settings windows in `windows` with their live AX window title so
    /// display-point and interactive-overlay policy checks enforce the sensitive-pane boundary
    /// accurately even when Screen Recording is not granted (`kCGWindowName == nil`).
    package func enrichSystemSettingsWindowTitles(in windows: [CursorWindow]) -> [CursorWindow] {
        guard windows.contains(where: { win in
            win.ownerBundleId.map { policy.isSystemSettings(bundleId: $0) } == true
        }) else {
            return windows
        }
        var focusedTitleByPID: [pid_t: String?] = [:]
        return windows.map { win in
            guard let bundleId = win.ownerBundleId, policy.isSystemSettings(bundleId: bundleId) else {
                return win
            }
            let exactAXTitle = liveAXWindowTitle(pid: win.pid, windowId: win.id)
            let resolvedTitle: String?
            if let exactAXTitle {
                resolvedTitle = exactAXTitle
            } else {
                let fallback: String?
                if let cached = focusedTitleByPID[win.pid] {
                    fallback = cached
                } else {
                    let measured = liveAXWindowTitle(pid: win.pid, windowId: nil)
                    focusedTitleByPID[win.pid] = .some(measured)
                    fallback = measured
                }
                resolvedTitle = fallback ?? Self.nonEmptyTitle(win.title)
            }
            guard resolvedTitle != win.title else { return win }
            return CursorWindow(
                pid: win.pid,
                id: win.id,
                bounds: win.bounds,
                layer: win.layer,
                isAXWindow: win.isAXWindow,
                title: resolvedTitle,
                alpha: win.alpha,
                ownerName: win.ownerName,
                ownerBundleId: win.ownerBundleId
            )
        }
    }

    /// Locates window metadata (title & bounds) from `CGWindowListCopyWindowInfo`, resolving the
    /// live AX window title as the authoritative primary source for System Settings so sensitive
    /// panes cannot fail open when `kCGWindowName` is omitted without Screen Recording.
    public func findWindowMetadata(target: Target, cache: WindowListCache? = nil) -> (windowId: String, title: String, bounds: Rect?)? {
        guard let app = findRunningApp(bundleId: target.appId, windowId: target.windowId, cache: cache) else { return nil }
        return findWindowMetadata(pid: app.processIdentifier, windowId: target.windowId, bundleId: target.appId, cache: cache)
    }

    private func findWindowMetadata(pid: pid_t, windowId: String?, bundleId: String? = nil, cache: WindowListCache? = nil) -> (windowId: String, title: String, bounds: Rect?)? {
        let isSettings = bundleId.map { policy.isSystemSettings(bundleId: $0) } ?? false
        let list = cache?.onScreenWindows()
            ?? ((CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]) ?? [])
        for dict in list {
            guard let ownerPID = (dict[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
                  ownerPID == pid,
                  let winNum = dict[kCGWindowNumber as String] as? NSNumber
            else { continue }
            let winId = String(winNum.uint32Value)
            if let wanted = windowId, wanted != winId {
                continue
            }
            let layer = (dict[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
            if layer < 0 || layer > 8 { continue }
            var title = (dict[kCGWindowName as String] as? String) ?? ""
            if isSettings {
                if let axTitle = liveAXWindowTitle(pid: pid, windowId: winId)
                    ?? liveAXWindowTitle(pid: pid, windowId: nil)
                {
                    title = axTitle
                }
            }
            var rect: Rect?
            if let boundsDict = dict[kCGWindowBounds as String] as? NSDictionary {
                var cgRect = CGRect.zero
                if CGRectMakeWithDictionaryRepresentation(boundsDict, &cgRect) {
                    rect = Rect(
                        finiteX: Double(cgRect.origin.x),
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

    /// Only skip the macOS system `AXMenuBar` directly attached to an `AXApplication` root
    /// fallback (`isApplicationRoot && depth == 1`), which retains closed OS menu trees and
    /// is handled by `ApplicationMenu`. Never prune WAI-ARIA `role="menubar"` toolbars nested
    /// inside `AXWindow` or `AXWebArea` subtrees (e.g., Google Docs).
    package static func shouldSkipSystemMenuBarNode(
        role: String,
        depth: Int,
        isApplicationRoot: Bool
    ) -> Bool {
        isApplicationRoot && depth == 1 && (role == kAXMenuBarRole || role == kAXMenuBarItemRole)
    }

    /// Parsed attributes for one AX node. Produced by `readNodeAttributes` in ONE Mach IPC on
    /// the healthy path (batched read; action names are read lazily for interactive roles).
    struct NodeAttributes {
        var role = "AXUnknown"
        var subrole: String?
        var title: String?
        var description: String?
        var identifier: String?
        var placeholder: String?
        var value: String?
        var enabled = true
        var focused = false
        var pos: CGPoint?
        var size: CGSize?
        var children: [AXUIElement] = []
        var childrenResolved = false

        var bounds: Rect? {
            guard let pos, let size else { return nil }
            return Rect(
                finiteX: Double(pos.x),
                y: Double(pos.y),
                width: Double(size.width),
                height: Double(size.height)
            )
        }
    }

    /// Fetches a node's attributes in ONE Mach IPC on the healthy path.
    ///
    /// Degradation ladder (only nodes whose healthy batch fails pay extra IPCs):
    /// 1. one batch with core + optional attributes;
    /// 2. optional attributes (`identifier`, `placeholder`) rejected → retry the core batch only;
    /// 3. batch API unusable for the node → individual reads, as a last resort;
    /// 4. terminal connection error (hung app / dead element) → empty node immediately so a
    ///    wedged app can never cost a dozen sequential timed-out IPCs per node.
    private func readNodeAttributes(element: AXUIElement) -> NodeAttributes {
        var batchErr: AXError = .success
        if let arr = Self.copyMultipleAttributeValues(element, attributes: Self.batchedAttributes, error: &batchErr) {
            return Self.parseNodeAttributes(arr, optionalStartIndex: Self.coreBatchedAttributes.count)
        }
        if Self.isTerminalAXConnectionError(batchErr) { return NodeAttributes() }
        if let arr = Self.copyMultipleAttributeValues(element, attributes: Self.coreBatchedAttributes, error: &batchErr) {
            return Self.parseNodeAttributes(arr, optionalStartIndex: nil)
        }
        if Self.isTerminalAXConnectionError(batchErr) { return NodeAttributes() }
        return readNodeAttributesIndividually(element)
    }

    private static func copyMultipleAttributeValues(
        _ element: AXUIElement,
        attributes: [String],
        error: inout AXError
    ) -> [Any]? {
        var valuesRef: CFArray?
        let err = AXUIElementCopyMultipleAttributeValues(element, attributes as CFArray, [], &valuesRef)
        error = err
        guard err == .success, let arr = valuesRef as? [Any], arr.count == attributes.count else {
            return nil
        }
        return arr
    }

    static func parseNodeAttributes(_ arr: [Any], optionalStartIndex: Int?) -> NodeAttributes {
        var attrs = NodeAttributes()
        attrs.role = (arr[0] as? String) ?? "AXUnknown"
        attrs.subrole = arr[1] as? String
        attrs.title = arr[2] as? String
        attrs.description = arr[3] as? String
        attrs.value = stringifyAXValue(arr[4])
        if let boolNum = arr[5] as? NSNumber, CFGetTypeID(boolNum) == CFBooleanGetTypeID() {
            attrs.enabled = boolNum.boolValue
        }
        if let boolNum = arr[6] as? NSNumber, CFGetTypeID(boolNum) == CFBooleanGetTypeID() {
            attrs.focused = boolNum.boolValue
        }
        if CFGetTypeID(arr[7] as CFTypeRef) == AXValueGetTypeID() {
            let axVal = arr[7] as! AXValue
            var pt = CGPoint.zero
            if AXValueGetValue(axVal, .cgPoint, &pt), pt.x.isFinite, pt.y.isFinite { attrs.pos = pt }
        }
        if CFGetTypeID(arr[8] as CFTypeRef) == AXValueGetTypeID() {
            let axVal = arr[8] as! AXValue
            var sz = CGSize.zero
            if AXValueGetValue(axVal, .cgSize, &sz), sz.width.isFinite, sz.height.isFinite, sz.width >= 0, sz.height >= 0 { attrs.size = sz }
        }
        if let childArray = arr[9] as? [AXUIElement] {
            attrs.children = childArray
            attrs.childrenResolved = true
        } else if CFGetTypeID(arr[9] as CFTypeRef) == AXValueGetTypeID() {
            let axVal = arr[9] as! AXValue
            var attrErr: AXError = .success
            if AXValueGetValue(axVal, .axError, &attrErr),
               attrErr == .attributeUnsupported || attrErr == .noValue
            {
                // Element explicitly reported no AXChildren attribute/value in the batch;
                // avoid firing a redundant Mach IPC on leaf nodes.
                attrs.childrenResolved = true
            }
        }
        if let optionalStartIndex {
            attrs.identifier = arr[optionalStartIndex] as? String
            attrs.placeholder = arr[optionalStartIndex + 1] as? String
        }
        return attrs
    }

    /// Last-resort individual reads when the batch API itself fails for a responsive node.
    private func readNodeAttributesIndividually(_ element: AXUIElement) -> NodeAttributes {
        var attrs = NodeAttributes()
        var roleRef: CFTypeRef?
        let roleErr = AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &roleRef)
        if Self.isTerminalAXConnectionError(roleErr) { return attrs }
        attrs.role = (roleRef as? String) ?? "AXUnknown"
        attrs.subrole = copyStringAttribute(element, attribute: kAXSubroleAttribute as CFString)
        attrs.title = copyStringAttribute(element, attribute: kAXTitleAttribute as CFString)
        attrs.description = copyStringAttribute(element, attribute: kAXDescriptionAttribute as CFString)
        attrs.identifier = copyStringAttribute(element, attribute: kAXIdentifierAttribute as CFString)
        attrs.placeholder = copyStringAttribute(element, attribute: kAXPlaceholderValueAttribute as CFString)
        attrs.value = copyRawAttribute(element, attribute: kAXValueAttribute as CFString).flatMap(Self.stringifyAXValue)
        attrs.enabled = copyBoolAttribute(element, attribute: kAXEnabledAttribute as CFString) ?? true
        attrs.focused = copyBoolAttribute(element, attribute: kAXFocusedAttribute as CFString) ?? false
        attrs.pos = copyPointAttribute(element, attribute: kAXPositionAttribute as CFString)
        attrs.size = copySizeAttribute(element, attribute: kAXSizeAttribute as CFString)
        attrs.children = copyElementArrayAttribute(element, attribute: kAXChildrenAttribute as CFString)
        attrs.childrenResolved = true
        return attrs
    }

    private func traverse(
        element: AXUIElement,
        parentIdentity: String?,
        indexInParent: Int,
        pathPrefix: String,
        depth: Int,
        maxDepth: Int,
        isApplicationRoot: Bool,
        budget: TraversalBudget = .fullObservation(),
        cancellation: CancellationFlag? = nil,
        rawNodes: inout [RawAXNode],
        identityToElement: inout [String: AXControl],
        truncated: inout Bool
    ) {
        if budget.isExhausted(nodeCount: rawNodes.count) || cancellation?.isCancelled == true {
            truncated = true
            return
        }
        if budget.perNodeMessagingTimeout {
            AXUIElementSetMessagingTimeout(element, budget.messagingTimeoutSeconds)
        }

        // One Mach IPC per node on the healthy path: batched attribute read, with action
        // names fetched only for interactive roles below.
        let attrs = readNodeAttributes(element: element)
        let role = attrs.role
        let subrole = attrs.subrole
        let title = attrs.title
        let desc = attrs.description
        let valueStr = attrs.value

        // App fallback can contain the entire retained OS menu hierarchy at depth 1.
        // Only the scoped, hit-tested ApplicationMenu pass publishes system menus,
        // while WAI-ARIA menubars inside AXWindow/AXWebArea subtrees stay intact.
        if Self.shouldSkipSystemMenuBarNode(role: role, depth: depth, isApplicationRoot: isApplicationRoot) {
            return
        }
        // AXUIElementCopyActionNames is a second synchronous IPC; only interactive controls
        // expose meaningful actions. Every other node reports `actions: []` and
        // `performAXAction` validates live action names on demand.
        let actions = Self.interactiveActionRoles.contains(role) ? copyActionNames(element) : []
        let name = Self.nonEmpty(title) ?? Self.nonEmpty(desc)

        // Resolve smart children (visible-only on large scroll/list/web containers).
        let children = resolveChildren(
            of: element,
            role: role,
            initialChildren: attrs.children,
            childrenResolved: attrs.childrenResolved
        )

        let identityKey = "\(pathPrefix)#\(role)#\(subrole ?? "")"
        let node = policy.sanitizeAXNode(
            identityKey: identityKey,
            parentIdentityKey: parentIdentity,
            index: indexInParent,
            role: role,
            subrole: subrole,
            name: name,
            value: valueStr,
            enabled: attrs.enabled,
            focused: attrs.focused,
            bounds: attrs.bounds,
            actions: actions
        )

        rawNodes.append(node)
        identityToElement[identityKey] = AXControl(element: element, role: role, subrole: subrole, title: title,
                                                   description: desc, identifier: attrs.identifier, placeholder: attrs.placeholder,
                                                   buttonLabel: role == kAXButtonRole && name == nil ? node.value : nil)

        // Do not descend into redacted secure fields or beyond maxDepth.
        if node.redacted || depth >= maxDepth {
            if !children.isEmpty && depth >= maxDepth {
                truncated = true
            }
            return
        }

        let firstChildNodeIndex = rawNodes.count
        for (childIdx, child) in children.enumerated() {
            if budget.isExhausted(nodeCount: rawNodes.count) || cancellation?.isCancelled == true {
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
                isApplicationRoot: isApplicationRoot,
                budget: budget,
                cancellation: cancellation,
                rawNodes: &rawNodes,
                identityToElement: &identityToElement,
                truncated: &truncated
            )
        }

        // Chromium `ContentsContainerView` / `RenderWidgetHostViewCocoa` sometimes expose
        // their web subtree via `AXContents` or `AXChildrenInNavigationOrder` while `AXChildren`
        // is empty or holds only zero-size placeholders. Decide AFTER descending: each child's
        // bounds come from its own batch read, so the healthy path performs zero size-probe IPCs.
        if Self.fallbackContainerRoles.contains(role),
           let b = attrs.bounds, b.width >= 200.0, b.height >= 200.0,
           !budget.isExhausted(nodeCount: rawNodes.count), cancellation?.isCancelled != true,
           firstChildNodeIndex <= rawNodes.count
        {
            let hasMeasuredChild = rawNodes[firstChildNodeIndex...].contains { candidate in
                candidate.parentIdentityKey == identityKey
                    && (candidate.bounds?.width ?? 0) > 0 && (candidate.bounds?.height ?? 0) > 0
            }
            if !hasMeasuredChild {
                let extraContents = copyElementArrayAttribute(element, attribute: kAXContentsAttribute as CFString)
                let extraNav = copyElementArrayAttribute(element, attribute: "AXChildrenInNavigationOrder" as CFString)
                var nextIndex = children.count
                for candidate in extraContents + extraNav {
                    if children.contains(where: { CFEqual($0, candidate) }) { continue }
                    if budget.isExhausted(nodeCount: rawNodes.count) || cancellation?.isCancelled == true {
                        truncated = true
                        break
                    }
                    traverse(
                        element: candidate,
                        parentIdentity: identityKey,
                        indexInParent: nextIndex,
                        pathPrefix: "\(pathPrefix).\(nextIndex)",
                        depth: depth + 1,
                        maxDepth: maxDepth,
                        isApplicationRoot: isApplicationRoot,
                        budget: budget,
                        cancellation: cancellation,
                        rawNodes: &rawNodes,
                        identityToElement: &identityToElement,
                        truncated: &truncated
                    )
                    nextIndex += 1
                }
            }
        }
    }

    /// Locale-independent System Settings pane identifier.
    ///
    /// On macOS 27.3 the System Settings window root only exposes the generic `Main`
    /// AXIdentifier and the focused element never names the pane. The stable,
    /// locale-independent pane signal lives on the sidebar: the outline with AXIdentifier
    /// `com.apple.settings.sidebar.collectionView` exposes the selected row through
    /// `AXSelectedRows`, and that row's AXButton carries the pane slug
    /// (`com.apple.settings.privacyAndSecurity`, `com.apple.settings.appearance`, ...).
    /// Falls back to identifiers on the window root / focused element / focused window for
    /// older releases; returns nil when nothing identifies the pane so PolicyEngine fails
    /// closed for System Settings.
    private func systemSettingsPaneIdentifier(axApp: AXUIElement, root: AXUIElement) -> String? {
        if let slug = systemSettingsSelectedSidebarSlug(in: root) { return slug }
        var identifiers: [String] = []
        func add(_ element: AXUIElement) {
            if let slug = systemSettingsSelectedSidebarSlug(in: element) {
                identifiers.insert(slug, at: 0)
                return
            }
            if let identifier = copyStringAttribute(element, attribute: kAXIdentifierAttribute as CFString),
               !identifier.isEmpty, !identifiers.contains(identifier) {
                identifiers.append(identifier)
            }
        }
        add(root)
        for key in [kAXFocusedUIElementAttribute, kAXFocusedWindowAttribute] {
            if let raw = copyRawAttribute(axApp, attribute: key as CFString),
               CFGetTypeID(raw as CFTypeRef) == AXUIElementGetTypeID() {
                add(raw as! AXUIElement)
            }
        }
        return identifiers.isEmpty ? nil : identifiers.joined(separator: " ")
    }

    /// Pane identifier for an already-resolved AX window element (input paths).
    private func systemSettingsPaneIdentifier(window: AXUIElement) -> String? {
        if let slug = systemSettingsSelectedSidebarSlug(in: window) { return slug }
        guard let identifier = copyStringAttribute(window, attribute: kAXIdentifierAttribute as CFString),
              !identifier.isEmpty else { return nil }
        return identifier
    }

    /// Pane lookup for policy gates that lack a live AX window handle (activation, lease
    /// acquire, pointer input, AX action preflight). Returns nil for non-System-Settings
    /// targets or when no live window exists, which PolicyEngine treats as unverified and
    /// denies (fail closed).
    public func systemSettingsPaneIdentifier(target: Target, windowCache: WindowListCache? = nil) -> String? {
        guard policy.isSystemSettings(bundleId: target.appId) else { return nil }
        guard let pid = runningAppPID(target: target, windowCache: windowCache), pid > 0 else { return nil }
        let axApp = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(axApp, Self.messagingTimeoutSeconds)
        let window: AXUIElement?
        if let rawWinId = target.windowId, !rawWinId.isEmpty {
            window = findAXWindow(pid: pid, windowId: rawWinId, cache: windowCache)
        } else {
            window = focusedOrMainAXWindow(axApp: axApp)
        }
        guard let window else { return nil }
        return systemSettingsPaneIdentifier(window: window)
    }

    private static let systemSettingsSidebarIdentifier = "com.apple.settings.sidebar.collectionView"

    /// Bounded search for the System Settings sidebar outline and its selected row's pane
    /// slug. Only used for System Settings, so the extra IPC cost stays off every other app.
    private func systemSettingsSelectedSidebarSlug(in root: AXUIElement) -> String? {
        var budget = 256
        var stack: [(AXUIElement, Int)] = [(root, 0)]
        while let (element, depth) = stack.popLast() {
            if budget <= 0 { break }
            if depth > 8 { continue }
            budget -= 1
            if copyStringAttribute(element, attribute: kAXIdentifierAttribute as CFString) == Self.systemSettingsSidebarIdentifier {
                if let slug = selectedSidebarPaneSlug(inSidebarOutline: element) { return slug }
                continue
            }
            let children = copyElementArrayAttribute(element, attribute: kAXChildrenAttribute as CFString)
            for child in children.reversed() where stack.count < 512 {
                stack.append((child, depth + 1))
            }
        }
        return nil
    }

    private func selectedSidebarPaneSlug(inSidebarOutline outline: AXUIElement) -> String? {
        let selectedRows = copyElementArrayAttribute(outline, attribute: "AXSelectedRows" as CFString)
        for row in selectedRows {
            if let slug = sidebarPaneSlug(inSidebarRow: row) { return slug }
        }
        // Releases without AXSelectedRows on the outline: bounded walk for AXSelected rows.
        var budget = 400
        var stack: [(AXUIElement, Bool, Int)] = [(outline, false, 0)]
        while let (element, selected, depth) = stack.popLast() {
            if budget <= 0 { break }
            if depth > 4 { continue }
            budget -= 1
            let isSelected = selected || copyBoolAttribute(element, attribute: kAXSelectedAttribute as CFString) == true
            if isSelected, let slug = sidebarPaneIdentifier(of: element) { return slug }
            for child in copyElementArrayAttribute(element, attribute: kAXChildrenAttribute as CFString).reversed() {
                stack.append((child, isSelected, depth + 1))
            }
        }
        return nil
    }

    private func sidebarPaneSlug(inSidebarRow row: AXUIElement) -> String? {
        var budget = 24
        var stack: [(AXUIElement, Int)] = [(row, 0)]
        while let (element, depth) = stack.popLast() {
            if budget <= 0 { break }
            if depth > 3 { continue }
            budget -= 1
            if let slug = sidebarPaneIdentifier(of: element) { return slug }
            for child in copyElementArrayAttribute(element, attribute: kAXChildrenAttribute as CFString).reversed() {
                stack.append((child, depth + 1))
            }
        }
        return nil
    }

    private func sidebarPaneIdentifier(of element: AXUIElement) -> String? {
        guard let identifier = copyStringAttribute(element, attribute: kAXIdentifierAttribute as CFString),
              !identifier.isEmpty else { return nil }
        let lower = identifier.lowercased()
        guard lower != Self.systemSettingsSidebarIdentifier.lowercased() else { return nil }
        if lower.hasPrefix("com.apple.settings.") || lower.hasPrefix("com.apple.systempreferences.") {
            return identifier
        }
        return nil
    }

    private func assertEnhancedAccessibility(on element: AXUIElement) {
        // Enables full semantic AX trees on Electron, Chromium, Chrome, VS Code, Slack.
        _ = AXUIElementSetAttributeValue(element, "AXManualAccessibility" as CFString, kCFBooleanTrue)
        _ = AXUIElementSetAttributeValue(element, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
    }

    private func markEnhancedAXEnabled(pid: pid_t) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if enhancedAXEnabledPIDs.count > 64 {
            enhancedAXEnabledPIDs = enhancedAXEnabledPIDs.filter { existingPID in
                kill(existingPID, 0) == 0 || errno != ESRCH
            }
        }
        return enhancedAXEnabledPIDs.insert(pid).inserted
    }

    /// Generic web-capable detection (used only to decide whether a just-enabled PID gets
    /// a bounded cold-shell settle). Content-based: any app bundling an Electron/Chromium
    /// Framework, instead of a closed list of application bundle identifiers.
    private static func isWebCapableApp(_ app: NSRunningApplication) -> Bool {
        if let bundleURL = app.bundleURL {
            let frameworksDir = bundleURL.appendingPathComponent("Contents/Frameworks")
            let fm = FileManager.default
            if fm.fileExists(atPath: frameworksDir.appendingPathComponent("Electron Framework.framework").path)
                || fm.fileExists(atPath: frameworksDir.appendingPathComponent("Chromium Framework.framework").path)
            {
                return true
            }
        }
        return false
    }

    private func resolveChildren(
        of element: AXUIElement,
        role: String,
        initialChildren: [AXUIElement],
        childrenResolved: Bool
    ) -> [AXUIElement] {
        var resolved = initialChildren

        // Only retry single-attribute kAXChildrenAttribute when the batched read did NOT
        // cleanly resolve children (prevents redundant Mach IPC on every leaf node).
        if !childrenResolved && resolved.isEmpty {
            resolved = copyElementArrayAttribute(element, attribute: kAXChildrenAttribute as CFString)
        }

        // For large (or empty) scroll/web/list containers, prefer AXVisibleChildren when
        // non-empty so huge virtualized lists (Gmail, Slack, Electron) don't exhaust
        // maxNodeTraversalCap on thousands of off-screen rows, while small containers
        // (<= 64 children) retain all AXChildren so below-fold controls and zero-height
        // modal/popover portals are never dropped.
        if Self.visibleChildrenPreferredRoles.contains(role),
           resolved.isEmpty || resolved.count > Self.visibleChildrenThreshold
        {
            let visible = copyElementArrayAttribute(element, attribute: kAXVisibleChildrenAttribute as CFString)
            if !visible.isEmpty {
                resolved = visible
            }
        }

        // Chromium `AXContents` / `AXChildrenInNavigationOrder` fallback is decided in
        // `traverse` AFTER descending, using the children's own batch bounds, so no
        // per-child size-probe IPC is needed on the healthy path.
        return resolved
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
    private func resolveRunningApp(target: Target, cache: WindowListCache? = nil) throws -> NSRunningApplication {
        if let app = findRunningApp(bundleId: target.appId, windowId: target.windowId, cache: cache) {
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
        NSWorkspace.shared.runningApplications.contains {
            !$0.isTerminated && Self.effectiveBundleId(for: $0) == bundleId
        }
    }

    private func findRunningApp(bundleId: String, windowId: String? = nil, cache: WindowListCache? = nil) -> NSRunningApplication? {
        let running = NSWorkspace.shared.runningApplications
        let frontPID = NSWorkspace.shared.frontmostApplication?.processIdentifier
        let candidates: [(pid: pid_t, bundleId: String, isActive: Bool)] = running.compactMap { app in
            guard !app.isTerminated, let bid = Self.effectiveBundleId(for: app), !bid.isEmpty else { return nil }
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
            windowOwners = Self.windowOwnerPIDMap(cache: cache)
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
        return running.first {
            !$0.isTerminated && $0.processIdentifier == pid && Self.effectiveBundleId(for: $0) == bundleId
        }
    }

    /// Maps Layer 0..3 `CGWindowID` strings to their owning PID across all Spaces and states.
    private static func windowOwnerPIDMap(cache: WindowListCache? = nil) -> [String: pid_t] {
        guard let list = cache?.allWindows() ?? (CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]]) else {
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
        guard let expectedApp = findRunningApp(bundleId: target.appId, windowId: target.windowId) else { return false }
        let expectedPID = expectedApp.processIdentifier
        guard let front = NSWorkspace.shared.frontmostApplication,
              front.processIdentifier == expectedPID
        else { return false }
        guard let id = target.windowId, !id.isEmpty else { return true }
        return checkFocusedAXWindow(pid: expectedPID, windowId: id) == nil
    }

    /// Validates a display-frame click (`meta.target == nil`) in `.desktop` scope against the top
    /// visible window at `point` and `PolicyEngine` so denied/sensitive windows can never be clicked.
    public func diagnoseDisplayPointDestination(at point: CGPoint) -> InputDestinationResolution {
        guard let rawStack = Self.cursorWindows() else {
            return .stale(
                message: "Unable to verify window z-order before display-frame input dispatch.",
                details: ["reason": .string("window_list_unavailable")]
            )
        }
        let enrichedStack = enrichSystemSettingsWindowTitles(in: rawStack)
        switch CursorAnchor.diagnoseDisplayPoint(
            point: point,
            windows: enrichedStack,
            displayBounds: Self.activeDisplayBounds(),
            hotspotHitPID: Self.systemWideHitTestPID,
            onDisplay: Self.onDisplay,
            policy: policy,
            secureInputActive: IsSecureEventInputEnabled(),
            frontmostBundleId: frontmostAppId(),
            paneIdentifier: { [weak self] bundleId, window in
                self?.systemSettingsPaneIdentifier(target: Target(appId: bundleId, windowId: window.id))
            }
        ) {
        case let .anchored(anchor):
            let b = anchor.window.bounds
            let bounds = Rect(finiteX: Double(b.origin.x), y: Double(b.origin.y), width: Double(b.size.width), height: Double(b.size.height))
            return .valid(anchor: anchor, windowBounds: bounds)
        case .desktopSurface:
            return .valid(anchor: nil, windowBounds: nil)
        case let .policyDenied(code, message):
            return .policyDenied(code: code, message: message)
        case .offDisplay:
            return .stale(
                message: "Display coordinate lies outside active displays.",
                details: ["reason": .string("point_off_display")]
            )
        }
    }

    /// Validates frontmost PID, focused AX window, and z-order occlusion for physical input,
    /// allowing context/popup menus, same-PID sheets/popovers/modal panels, sandboxed Open/Save
    /// file pickers, and (in `.desktop` scope) non-denied OS chrome after `PolicyEngine` verification.
    public func diagnoseInputDestination(
        target: Target,
        at point: CGPoint?,
        scope: CursorScope = .desktop
    ) -> InputDestinationResolution {
        let frontPID = NSWorkspace.shared.frontmostApplication?.processIdentifier
        let expectedApp = findRunningApp(bundleId: target.appId, windowId: target.windowId)

        // In `.desktop` scope, allow pointer hits on non-denied OS chrome (Dock, Spotlight,
        // Control Center, SystemUIServer menu bar) even if `expectedApp` is not currently frontmost.
        if scope == .desktop, let point, let rawStack = Self.cursorWindows() {
            let expectedPIDForChrome = expectedApp?.processIdentifier ?? -1
            if frontPID != expectedPIDForChrome {
                let enrichedStack = enrichSystemSettingsWindowTitles(in: rawStack)
                let diag = CursorAnchor.diagnose(
                    pid: expectedPIDForChrome,
                    frontmostPID: frontPID,
                    windowID: target.windowId,
                    windowBounds: nil,
                    point: point,
                    windows: enrichedStack,
                    scope: .desktop,
                    displayBounds: Self.activeDisplayBounds(),
                    hotspotHitPID: Self.systemWideHitTestPID,
                    allowInteractiveOverlays: true,
                    policy: policy,
                    targetBundleId: target.appId,
                    onDisplay: Self.onDisplay,
                    paneIdentifier: { [weak self] bundleId, window in
                        self?.systemSettingsPaneIdentifier(target: Target(appId: bundleId, windowId: window.id))
                    }
                )
                switch diag {
                case let .anchored(anchor) where anchor.window.isInteractiveOSChrome:
                    let b = anchor.window.bounds
                    let bounds = Rect(finiteX: Double(b.origin.x), y: Double(b.origin.y), width: Double(b.size.width), height: Double(b.size.height))
                    return .valid(anchor: anchor, windowBounds: bounds)
                case let .failed(failure) where failure.reason == "policy_denied":
                    return .policyDenied(
                        code: "policy_denied",
                        message: "Input to protected or sensitive window is prohibited."
                    )
                default:
                    break
                }
            }
        }

        guard let expectedApp else {
            var details: [String: JSONValue] = [
                "reason": .string("target_not_running"),
            ]
            if let frontPID {
                details["frontmost_pid"] = .int(Int64(frontPID))
            }
            if let winId = target.windowId {
                details["target_window_id"] = .string(winId)
            }
            return .stale(
                message: "Input target '\(target.appId)' (window_id: \(target.windowId ?? "frontmost")) is not running or window no longer exists.",
                details: details
            )
        }

        let expectedPID = expectedApp.processIdentifier
        guard frontPID == expectedPID else {
            var details: [String: JSONValue] = [
                "reason": .string("not_frontmost_pid"),
                "target_pid": .int(Int64(expectedPID)),
            ]
            if let frontPID {
                details["frontmost_pid"] = .int(Int64(frontPID))
            }
            if let winId = target.windowId {
                details["target_window_id"] = .string(winId)
            }
            return .stale(
                message: "Input target PID \(expectedPID) is not frontmost (frontmost PID: \(frontPID.map(String.init) ?? "none")); no input sent to another window.",
                details: details
            )
        }

        var focusMismatchReason: String?
        if let winId = target.windowId, !winId.isEmpty,
           let focusFailureReason = checkFocusedAXWindow(pid: expectedPID, windowId: winId)
        {
            // When `frontPID == expectedPID`, an attached sheet, modal dialog, popover, context menu,
            // or sandboxed Open/Save file picker legitimately takes AX focus while belonging to the
            // leased app's interaction flow. Defer hard failure until overlay / sheet verification.
            if focusFailureReason == "focused_window_mismatch" || focusFailureReason == "main_window_mismatch" {
                focusMismatchReason = focusFailureReason
            } else {
                var details: [String: JSONValue] = [
                    "reason": .string(focusFailureReason),
                    "target_pid": .int(Int64(expectedPID)),
                    "target_window_id": .string(winId),
                ]
                if let currentFront = NSWorkspace.shared.frontmostApplication?.processIdentifier {
                    details["frontmost_pid"] = .int(Int64(currentFront))
                }
                return .stale(
                    message: "Input target window '\(winId)' is not the focused window (\(focusFailureReason)); no input sent to another window.",
                    details: details
                )
            }
        }

        if let point {
            guard let rawStack = Self.cursorWindows() else {
                var details: [String: JSONValue] = [
                    "reason": .string("window_list_unavailable"),
                    "target_pid": .int(Int64(expectedPID)),
                ]
                if let frontPID {
                    details["frontmost_pid"] = .int(Int64(frontPID))
                }
                if let winId = target.windowId {
                    details["target_window_id"] = .string(winId)
                }
                return .stale(
                    message: "Unable to verify window z-order before input dispatch.",
                    details: details
                )
            }
            let annotatedStack = enrichSystemSettingsWindowTitles(
                in: annotateAXWindowMembership(in: rawStack, forPID: expectedPID)
            )
            let liveFrontPID = NSWorkspace.shared.frontmostApplication?.processIdentifier
            switch CursorAnchor.diagnose(
                pid: expectedPID,
                frontmostPID: liveFrontPID,
                windowID: target.windowId,
                windowBounds: nil,
                point: point,
                windows: annotatedStack,
                scope: scope,
                displayBounds: Self.activeDisplayBounds(),
                hotspotHitPID: Self.systemWideHitTestPID,
                allowInteractiveOverlays: true,
                policy: policy,
                targetBundleId: target.appId,
                onDisplay: Self.onDisplay,
                paneIdentifier: { [weak self] bundleId, window in
                    self?.systemSettingsPaneIdentifier(target: Target(appId: bundleId, windowId: window.id))
                }
            ) {
            case let .anchored(anchor):
                let b = anchor.window.bounds
                let bounds = Rect(finiteX: Double(b.origin.x), y: Double(b.origin.y), width: Double(b.size.width), height: Double(b.size.height))
                return .valid(anchor: anchor, windowBounds: bounds)
            case let .failed(failure):
                if failure.reason == "policy_denied" {
                    return .policyDenied(
                        code: "policy_denied",
                        message: "Input to protected or sensitive window is prohibited."
                    )
                }
                let occluderSummary: String
                if let occId = failure.occluderWindowID {
                    let owner = failure.occluderOwner ?? "pid \(failure.occluderPID.map(String.init) ?? "?")"
                    occluderSummary = " (occluded by window \(occId) owned by \(owner), layer \(failure.occluderLayer ?? 0))"
                } else {
                    occluderSummary = " (\(failure.reason))"
                }
                return .stale(
                    message: "Input target lost focus or is covered\(occluderSummary); no input sent to another window.",
                    details: failure.toErrorDetails()
                )
            }
        }

        // Keyboard / unpointed dispatch with a pinned window whose AX focus moved to a same-PID
        // sheet/modal dialog or sandboxed Open/Save file picker while `expectedPID` stays frontmost.
        if let focusMismatchReason, let winId = target.windowId, !winId.isEmpty {
            let activeOverlay: CursorWindow? = Self.cursorWindows().flatMap { rawStack in
                let annotated = annotateAXWindowMembership(in: rawStack, forPID: expectedPID)
                let enriched = enrichSystemSettingsWindowTitles(in: annotated)
                return CursorAnchor.activePinnedWindowKeyboardOverlay(
                    pid: expectedPID,
                    pinnedWindowID: winId,
                    windows: enriched
                )
            }
            if let overlay = activeOverlay {
                let overlayBundle = overlay.ownerBundleId ?? target.appId
                if case let .deny(code, message) = policy.evaluateInput(
                    bundleId: overlayBundle,
                    windowTitle: overlay.title,
                    isSecureInputEnabled: IsSecureEventInputEnabled()
                ) {
                    return .policyDenied(code: code, message: message)
                }
                let b = overlay.bounds
                let bounds = Rect(finiteX: Double(b.origin.x), y: Double(b.origin.y), width: Double(b.size.width), height: Double(b.size.height))
                return .valid(anchor: nil, windowBounds: bounds)
            }
            var details: [String: JSONValue] = [
                "reason": .string(focusMismatchReason),
                "target_pid": .int(Int64(expectedPID)),
                "target_window_id": .string(winId),
            ]
            if let currentFront = NSWorkspace.shared.frontmostApplication?.processIdentifier {
                details["frontmost_pid"] = .int(Int64(currentFront))
            }
            return .stale(
                message: "Input target window '\(winId)' is not the focused window (\(focusMismatchReason)); no input sent to another window.",
                details: details
            )
        }

        return .valid(anchor: nil, windowBounds: findWindowMetadata(target: target)?.bounds)
    }

    /// Returns `nil` when `windowId` of `pid` is verified as the focused input window,
    /// otherwise returns a machine-readable failure reason string.
    ///
    /// Falls back to `kAXMainWindowAttribute` ONLY when `kAXFocusedWindowAttribute` returns
    /// `.noValue` or `.attributeUnsupported` (and `frontmostApplication.processIdentifier == pid`),
    /// NEVER when `kAXFocusedWindowAttribute` returned a different window!
    private func checkFocusedAXWindow(pid: pid_t, windowId: String) -> String? {
        guard AXIsProcessTrusted() else { return "accessibility_untrusted" }
        guard let expected = findAXWindow(pid: pid, windowId: windowId) else {
            return "target_ax_window_not_found"
        }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, Self.messagingTimeoutSeconds)

        var focusedRef: CFTypeRef?
        let focusedErr = AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute as CFString, &focusedRef)
        if focusedErr == .success, let focusedRef, CFGetTypeID(focusedRef) == AXUIElementGetTypeID() {
            let focusedEl = focusedRef as! AXUIElement
            guard Self.axWindowsEqual(expected, focusedEl) else {
                return "focused_window_mismatch"
            }
        } else if focusedErr == .noValue || focusedErr == .attributeUnsupported {
            guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else {
                return "not_frontmost_pid"
            }
            var mainRef: CFTypeRef?
            let mainErr = AXUIElementCopyAttributeValue(app, kAXMainWindowAttribute as CFString, &mainRef)
            guard mainErr == .success, let mainRef, CFGetTypeID(mainRef) == AXUIElementGetTypeID(),
                  Self.axWindowsEqual(expected, mainRef as! AXUIElement)
            else {
                return "main_window_mismatch"
            }
        } else {
            return "ax_focused_window_error"
        }

        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else {
            return "focus_changed_during_check"
        }
        return nil
    }

    private static func axWindowsEqual(_ lhs: AXUIElement, _ rhs: AXUIElement) -> Bool {
        if CFEqual(lhs, rhs) { return true }
        if let lID = cgWindowID(for: lhs), let rID = cgWindowID(for: rhs) {
            return lID == rID
        }
        return false
    }

    /// Resolves the AX element for a reported `windowId`. `kAXWindows` alone misses
    /// attached sheets (e.g. a TextEdit save sheet reported by `apps(list)` as its own
    /// CGWindowID), so attached sheets plus the focused and main windows are appended
    /// as candidates before falling back to bounds matching.
    private func findAXWindow(pid: pid_t, windowId: String, cache: WindowListCache? = nil) -> AXUIElement? {
        let axApp = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(axApp, Self.messagingTimeoutSeconds)
        var obj: CFTypeRef?
        var windows: [AXUIElement] = []
        if AXUIElementCopyAttributeValue(axApp, kAXWindowsAttribute as CFString, &obj) == .success,
           let list = obj as? [AXUIElement] {
            windows = list
        }
        var candidates = windows
        let wantedNum = CGWindowID(windowId).flatMap { $0 == kCGNullWindowID ? nil : $0 }
        func matchByCGWindowID(_ list: [AXUIElement]) -> AXUIElement? {
            guard let wantedNum else { return nil }
            return list.first { Self.cgWindowID(for: $0) == wantedNum }
        }

        // 1. Exact CGWindowID match via lazy `_AXUIElementGetWindow` (works even with
        //    Electron child overlays, identical-bounds windows, and off-Space windows).
        if let hit = matchByCGWindowID(windows) { return hit }

        // 1b. Attached sheets / focused / main windows are separate CG windows that the
        //     application's `kAXWindows` array does not always contain.
        let attached = attachedWindowCandidates(axApp: axApp, windows: windows)
            .filter { candidate in !candidates.contains { CFEqual($0, candidate) } }
        candidates.append(contentsOf: attached)
        if let hit = matchByCGWindowID(attached) { return hit }
        guard !candidates.isEmpty else { return nil }

        // 2. Fallback: 1-to-1 bounds matching ignoring confirmed same-PID non-AX overlays.
        guard let rawStack = cache?.cursorWindows() ?? Self.cursorWindows(),
              let candidate = rawStack.first(where: { $0.pid == pid && $0.id == windowId })
        else { return nil }
        let stack = annotateAXWindowMembership(in: rawStack, forPID: pid, axWindows: candidates)
        guard CursorWindow.matchingAXWindow(pid: pid, id: windowId, bounds: candidate.bounds, windows: stack) != nil else {
            return nil
        }
        let ids = candidates.map { Self.cgWindowID(for: $0).map(String.init) }
        let bounds = candidates.map { copyBounds($0)?.cgRect }
        guard let index = Self.matchWindowCandidateIndex(
            windowId: windowId,
            candidateWindowIds: ids,
            candidateBounds: bounds,
            targetBounds: candidate.bounds
        ) else { return nil }
        return candidates[index]
    }

    /// Window-like AX elements beyond `kAXWindows`: attached sheets (`AXSheets` on the
    /// application and on each window, plus `AXSheet` children), the focused window and
    /// the main window. Sheets are real CG windows with their own `window_id`.
    private func attachedWindowCandidates(axApp: AXUIElement, windows: [AXUIElement]) -> [AXUIElement] {
        var result: [AXUIElement] = []
        func append(_ element: AXUIElement) {
            if !result.contains(where: { CFEqual($0, element) }) { result.append(element) }
        }
        func appendAll(_ element: AXUIElement, _ attribute: String) {
            for child in copyElementArrayAttribute(element, attribute: attribute as CFString) { append(child) }
        }
        appendAll(axApp, "AXSheets")
        for key in [kAXFocusedWindowAttribute, kAXMainWindowAttribute] {
            var ref: CFTypeRef?
            if AXUIElementCopyAttributeValue(axApp, key as CFString, &ref) == .success,
               let ref, CFGetTypeID(ref) == AXUIElementGetTypeID() {
                append(ref as! AXUIElement)
            }
        }
        for win in windows {
            appendAll(win, "AXSheets")
            for child in copyElementArrayAttribute(win, attribute: kAXChildrenAttribute as CFString) {
                if copyStringAttribute(child, attribute: kAXRoleAttribute as CFString) == kAXSheetRole {
                    append(child)
                }
            }
        }
        return result
    }

    /// Pure selection policy for a reported window id among AX window candidates:
    /// exact CGWindowID match first, then a unique integral bounds match, then a unique
    /// 1pt-tolerance bounds match. Ambiguous bounds never select. Exposed for unit tests.
    static func matchWindowCandidateIndex(
        windowId: String,
        candidateWindowIds: [String?],
        candidateBounds: [CGRect?],
        targetBounds: CGRect?
    ) -> Int? {
        if let exactId = candidateWindowIds.firstIndex(where: { $0 == windowId }) {
            return exactId
        }
        guard let targetBounds else { return nil }
        let exact = candidateBounds.indices.filter { candidateBounds[$0]?.integral == targetBounds.integral }
        if exact.count == 1 { return exact[0] }
        guard exact.isEmpty else { return nil }
        let approx = candidateBounds.indices.filter { index in
            guard let rect = candidateBounds[index] else { return false }
            return rectsMatchWithinTolerance(rect, targetBounds, tolerance: 1.0)
        }
        return approx.count == 1 ? approx[0] : nil
    }

    package struct AXWindowSnapshot: Sendable {
        package let axWindowIDs: Set<String>
        package let axFallbackBounds: [CGRect]
        package let hasAXData: Bool
        package let mainWindowID: String?
        package let mainWindowBounds: CGRect?
        package let focusedWindowID: String?
        package let focusedWindowBounds: CGRect?

        package init(
            axWindowIDs: Set<String>,
            axFallbackBounds: [CGRect],
            hasAXData: Bool,
            mainWindowID: String?,
            mainWindowBounds: CGRect?,
            focusedWindowID: String?,
            focusedWindowBounds: CGRect?
        ) {
            self.axWindowIDs = axWindowIDs
            self.axFallbackBounds = axFallbackBounds
            self.hasAXData = hasAXData
            self.mainWindowID = mainWindowID
            self.mainWindowBounds = mainWindowBounds
            self.focusedWindowID = focusedWindowID
            self.focusedWindowBounds = focusedWindowBounds
        }

        package func matchesAXWindow(windowId: String, bounds: CGRect) -> Bool? {
            guard hasAXData else { return nil }
            if axWindowIDs.contains(windowId) { return true }
            if axFallbackBounds.contains(where: { AccessibilityEngine.rectsMatchWithinTolerance($0, bounds, tolerance: 1.0) }) {
                return true
            }
            return false
        }

        package func matchesMainWindow(windowId: String, bounds: CGRect) -> Bool? {
            if let mainWindowID { return mainWindowID == windowId }
            if let mainWindowBounds {
                return AccessibilityEngine.rectsMatchWithinTolerance(mainWindowBounds, bounds, tolerance: 1.0)
            }
            return nil
        }

        package func matchesFocusedWindow(windowId: String, bounds: CGRect) -> Bool? {
            if let focusedWindowID { return focusedWindowID == windowId }
            if let focusedWindowBounds {
                return AccessibilityEngine.rectsMatchWithinTolerance(focusedWindowBounds, bounds, tolerance: 1.0)
            }
            return nil
        }
    }

    private static func isTerminalAXConnectionError(_ error: AXError) -> Bool {
        switch error {
        case .cannotComplete, .apiDisabled, .invalidUIElement:
            return true
        default:
            return false
        }
    }

    private static func embeddedAXError(in value: Any) -> AXError? {
        let cfObj = value as CFTypeRef
        guard CFGetTypeID(cfObj) == AXValueGetTypeID() else { return nil }
        var err: AXError = .success
        guard AXValueGetValue(cfObj as! AXValue, .axError, &err) else { return nil }
        return err
    }

    /// Thread-safe per-PID Accessibility window snapshotter (touches no mutable state on `self`).
    ///
    /// Batches app-level `AXWindows` / `AXMainWindow` / `AXFocusedWindow` into one Mach IPC
    /// (falling back cleanly if an app rejects multi-attribute queries) and only crawls
    /// `AXChildren` / `AXSheets` child overlays when `includeChildOverlays == true`.
    private func inspectAXWindows(
        forPID pid: pid_t,
        timeout: Float = AccessibilityEngine.messagingTimeoutSeconds,
        preloadedWindows: [AXUIElement]? = nil,
        includeChildOverlays: Bool = true
    ) -> AXWindowSnapshot? {
        guard AXIsProcessTrusted() else { return nil }
        let axApp = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(axApp, timeout)

        var topLevelElements: [AXUIElement] = []
        func appendUnique(_ el: AXUIElement) {
            if !topLevelElements.contains(where: { CFEqual($0, el) }) {
                topLevelElements.append(el)
            }
        }

        var mainEl: AXUIElement?
        var focusedEl: AXUIElement?

        if let preloadedWindows {
            for win in preloadedWindows { appendUnique(win) }
            var valuesRef: CFArray?
            let batchErr = AXUIElementCopyMultipleAttributeValues(
                axApp,
                Self.appMainAndFocusedAttributes as CFArray,
                [],
                &valuesRef
            )
            if batchErr == .success, let arr = valuesRef as? [Any], arr.count == 2 {
                let rawMain = arr[0] as CFTypeRef
                if CFGetTypeID(rawMain) == AXUIElementGetTypeID() {
                    mainEl = (rawMain as! AXUIElement)
                }
                let rawFocused = arr[1] as CFTypeRef
                if CFGetTypeID(rawFocused) == AXUIElementGetTypeID() {
                    focusedEl = (rawFocused as! AXUIElement)
                }
            } else if !Self.isTerminalAXConnectionError(batchErr) {
                var mainRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(axApp, kAXMainWindowAttribute as CFString, &mainRef) == .success,
                   let mainRef, CFGetTypeID(mainRef) == AXUIElementGetTypeID()
                {
                    mainEl = (mainRef as! AXUIElement)
                }
                var focusedRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(axApp, kAXFocusedWindowAttribute as CFString, &focusedRef) == .success,
                   let focusedRef, CFGetTypeID(focusedRef) == AXUIElementGetTypeID()
                {
                    focusedEl = (focusedRef as! AXUIElement)
                }
            }
        } else {
            var valuesRef: CFArray?
            let batchErr = AXUIElementCopyMultipleAttributeValues(
                axApp,
                Self.appWindowSummaryAttributes as CFArray,
                [],
                &valuesRef
            )
            if batchErr == .success, let arr = valuesRef as? [Any], arr.count == 3 {
                if let list = arr[0] as? [AXUIElement] {
                    for win in list { appendUnique(win) }
                }
                let rawMain = arr[1] as CFTypeRef
                if CFGetTypeID(rawMain) == AXUIElementGetTypeID() {
                    mainEl = (rawMain as! AXUIElement)
                }
                let rawFocused = arr[2] as CFTypeRef
                if CFGetTypeID(rawFocused) == AXUIElementGetTypeID() {
                    focusedEl = (rawFocused as! AXUIElement)
                }
                // Bail immediately if every batched attribute reported a terminal transport/liveness
                // error so a timed-out or non-AX app does not incur an extra child-overlay crawl.
                let allTerminalErrors = arr.allSatisfy { raw in
                    guard let err = Self.embeddedAXError(in: raw) else { return false }
                    return Self.isTerminalAXConnectionError(err) || err == .notImplemented
                }
                if allTerminalErrors {
                    return nil
                }
            } else if Self.isTerminalAXConnectionError(batchErr) {
                return nil
            } else {
                var windowsRef: CFTypeRef?
                let winErr = AXUIElementCopyAttributeValue(axApp, kAXWindowsAttribute as CFString, &windowsRef)
                if winErr == .success, let list = windowsRef as? [AXUIElement] {
                    for win in list { appendUnique(win) }
                } else if Self.isTerminalAXConnectionError(winErr) {
                    return nil
                }
                var mainRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(axApp, kAXMainWindowAttribute as CFString, &mainRef) == .success,
                   let mainRef, CFGetTypeID(mainRef) == AXUIElementGetTypeID()
                {
                    mainEl = (mainRef as! AXUIElement)
                }
                var focusedRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(axApp, kAXFocusedWindowAttribute as CFString, &focusedRef) == .success,
                   let focusedRef, CFGetTypeID(focusedRef) == AXUIElementGetTypeID()
                {
                    focusedEl = (focusedRef as! AXUIElement)
                }
            }
        }

        var mainID: String?
        var mainBounds: CGRect?
        if let mainEl {
            AXUIElementSetMessagingTimeout(mainEl, timeout)
            appendUnique(mainEl)
            if let id = Self.cgWindowID(for: mainEl) {
                mainID = String(id)
            } else {
                mainBounds = copyBounds(mainEl)?.cgRect
            }
        }

        var focusedID: String?
        var focusedBounds: CGRect?
        if let focusedEl {
            AXUIElementSetMessagingTimeout(focusedEl, timeout)
            appendUnique(focusedEl)
            if let mainEl, CFEqual(focusedEl, mainEl) {
                focusedID = mainID
                focusedBounds = mainBounds
            } else if let id = Self.cgWindowID(for: focusedEl) {
                focusedID = String(id)
            } else {
                focusedBounds = copyBounds(focusedEl)?.cgRect
            }
        }

        if includeChildOverlays {
            // Also check direct AXChildren of axApp for interactive sheets/popovers/floating windows
            // omitted from kAXWindowsAttribute (skipping already-collected top-level windows).
            let appChildren = copyElementArrayAttribute(axApp, attribute: kAXChildrenAttribute as CFString)
            for child in appChildren.prefix(Self.maxDirectWindowChildrenToInspect) {
                if topLevelElements.contains(where: { CFEqual($0, child) }) { continue }
                AXUIElementSetMessagingTimeout(child, timeout)
                if isInteractiveAXWindowOrOverlay(child) {
                    topLevelElements.append(child)
                }
            }
        }

        var axIDs: Set<String> = []
        var parentWindowIDs: Set<String> = []
        var fallbackBounds: [CGRect] = []
        for win in topLevelElements {
            if let mainEl, CFEqual(win, mainEl) {
                if let mainID {
                    axIDs.insert(mainID)
                    parentWindowIDs.insert(mainID)
                } else if let mainBounds {
                    fallbackBounds.append(mainBounds)
                }
                continue
            }
            if let focusedEl, CFEqual(win, focusedEl) {
                if let focusedID {
                    axIDs.insert(focusedID)
                    parentWindowIDs.insert(focusedID)
                } else if let focusedBounds {
                    fallbackBounds.append(focusedBounds)
                }
                continue
            }
            if let winID = Self.cgWindowID(for: win) {
                let idStr = String(winID)
                axIDs.insert(idStr)
                parentWindowIDs.insert(idStr)
            } else {
                AXUIElementSetMessagingTimeout(win, timeout)
                if let b = copyBounds(win)?.cgRect {
                    fallbackBounds.append(b)
                }
            }
        }

        if includeChildOverlays {
            // Collect attached child AXSheet / AXPopover / AXDrawer / dialog / floating-window
            // elements under each top-level AX window so real interactive sheets & popovers are
            // annotated `isAXWindow = true` even when omitted from `kAXWindowsAttribute`.
            var childOverlays: [AXUIElement] = []
            func appendUniqueChild(_ el: AXUIElement) {
                if !topLevelElements.contains(where: { CFEqual($0, el) })
                    && !childOverlays.contains(where: { CFEqual($0, el) })
                {
                    childOverlays.append(el)
                }
            }
            for win in topLevelElements {
                AXUIElementSetMessagingTimeout(win, timeout)
                let sheets = copyElementArrayAttribute(win, attribute: "AXSheets" as CFString)
                for sheet in sheets {
                    appendUniqueChild(sheet)
                }
                let directChildren = copyElementArrayAttribute(win, attribute: kAXChildrenAttribute as CFString)
                for child in directChildren.prefix(Self.maxDirectWindowChildrenToInspect) {
                    AXUIElementSetMessagingTimeout(child, timeout)
                    if isInteractiveAXWindowOrOverlay(child) {
                        appendUniqueChild(child)
                    }
                }
            }

            for overlay in childOverlays {
                if let winID = Self.cgWindowID(for: overlay) {
                    let idStr = String(winID)
                    axIDs.insert(idStr)
                    // If `_AXUIElementGetWindow` returned the parent window's ID for an attached
                    // sheet/popover, also record its bounds so its own CGWindow matches `isAXWindow = true`.
                    if parentWindowIDs.contains(idStr) {
                        AXUIElementSetMessagingTimeout(overlay, timeout)
                        if let b = copyBounds(overlay)?.cgRect {
                            fallbackBounds.append(b)
                        }
                    }
                } else {
                    AXUIElementSetMessagingTimeout(overlay, timeout)
                    if let b = copyBounds(overlay)?.cgRect {
                        fallbackBounds.append(b)
                    }
                }
            }
        }

        let hasAXData = !axIDs.isEmpty || !fallbackBounds.isEmpty
        guard hasAXData || mainID != nil || mainBounds != nil || focusedID != nil || focusedBounds != nil else {
            return nil
        }
        return AXWindowSnapshot(
            axWindowIDs: axIDs,
            axFallbackBounds: fallbackBounds,
            hasAXData: hasAXData,
            mainWindowID: mainID,
            mainWindowBounds: mainBounds,
            focusedWindowID: focusedID,
            focusedWindowBounds: focusedBounds
        )
    }

    private func isInteractiveAXWindowOrOverlay(_ element: AXUIElement) -> Bool {
        var valuesRef: CFArray?
        if AXUIElementCopyMultipleAttributeValues(
            element,
            Self.roleAndSubroleAttributes as CFArray,
            [],
            &valuesRef
        ) == .success, let arr = valuesRef as? [Any], arr.count == 2 {
            if let role = arr[0] as? String, Self.interactiveChildWindowRoles.contains(role) {
                return true
            }
            if let subrole = arr[1] as? String, Self.interactiveChildWindowSubroles.contains(subrole) {
                return true
            }
            return false
        }
        if let role = copyStringAttribute(element, attribute: kAXRoleAttribute as CFString),
           Self.interactiveChildWindowRoles.contains(role)
        {
            return true
        }
        if let subrole = copyStringAttribute(element, attribute: kAXSubroleAttribute as CFString),
           Self.interactiveChildWindowSubroles.contains(subrole)
        {
            return true
        }
        return false
    }

    /// Annotates same-PID windows in `windows` with `isAXWindow` (`true`/`false`) ONLY when
    /// AX window discovery (`kAXWindowsAttribute`, `kAXFocusedWindowAttribute`,
    /// `kAXMainWindowAttribute`, and attached `AXSheet`/`AXPopover`/`AXDrawer`/dialog children)
    /// cleanly resolved at least one AX window for `pid`; otherwise leaves `isAXWindow` as `nil`
    /// (fail-closed) so real sibling windows are never excluded.
    private func annotateAXWindowMembership(
        in windows: [CursorWindow],
        forPID pid: pid_t,
        axWindows preloaded: [AXUIElement]? = nil
    ) -> [CursorWindow] {
        guard let snapshot = inspectAXWindows(
            forPID: pid,
            timeout: Self.messagingTimeoutSeconds,
            preloadedWindows: preloaded
        ), snapshot.hasAXData else {
            return windows
        }

        return windows.map { w in
            guard w.pid == pid else { return w }
            let matched = snapshot.matchesAXWindow(windowId: w.id, bounds: w.bounds)
            return CursorWindow(
                pid: w.pid,
                id: w.id,
                bounds: w.bounds,
                layer: w.layer,
                isAXWindow: matched,
                title: w.title,
                alpha: w.alpha,
                ownerName: w.ownerName,
                ownerBundleId: w.ownerBundleId
            )
        }
    }

    private static func windowIDs(
        forPID pid: pid_t,
        options: CGWindowListOption,
        ignoreSentinelWindows: Bool = false
    ) -> Set<String> {
        guard let list = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
            return []
        }
        var ids: Set<String> = []
        for dict in list {
            guard let ownerPID = (dict[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
                  ownerPID == pid,
                  let winNum = dict[kCGWindowNumber as String] as? NSNumber
            else { continue }
            let layer = (dict[kCGWindowLayer as String] as? NSNumber)?.intValue ?? -1
            guard (0...3).contains(layer) else { continue }
            if let boundsDict = dict[kCGWindowBounds as String] as? NSDictionary {
                var cgRect = CGRect.zero
                if CGRectMakeWithDictionaryRepresentation(boundsDict, &cgRect),
                   cgRect.width >= 1, cgRect.height >= 1
                {
                    if ignoreSentinelWindows && Activation.isSentinelWindowBounds(cgRect) {
                        continue
                    }
                    ids.insert(String(winNum.uint32Value))
                }
            }
        }
        return ids
    }

    private static func rectsMatchWithinTolerance(_ lhs: CGRect, _ rhs: CGRect, tolerance: CGFloat) -> Bool {
        abs(lhs.origin.x - rhs.origin.x) <= tolerance
            && abs(lhs.origin.y - rhs.origin.y) <= tolerance
            && abs(lhs.size.width - rhs.size.width) <= tolerance
            && abs(lhs.size.height - rhs.size.height) <= tolerance
    }

    private func findBundleId(pid: pid_t) -> String? {
        NSRunningApplication(processIdentifier: pid).flatMap(Self.effectiveBundleId(for:))
    }

    private func copyRawAttribute(_ element: AXUIElement, attribute: CFString) -> Any? {
        var obj: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute, &obj) == .success else { return nil }
        return obj
    }

    private func copyStringAttribute(_ element: AXUIElement, attribute: CFString) -> String? {
        var obj: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute, &obj) == .success else { return nil }
        return obj as? String
    }

    private func copyBoolAttribute(_ element: AXUIElement, attribute: CFString) -> Bool? {
        var obj: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute, &obj) == .success,
              let num = obj as? NSNumber,
              CFGetTypeID(num) == CFBooleanGetTypeID()
        else { return nil }
        return num.boolValue
    }

    private func copyPointAttribute(_ element: AXUIElement, attribute: CFString) -> CGPoint? {
        var obj: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute, &obj) == .success,
              let obj, CFGetTypeID(obj) == AXValueGetTypeID()
        else { return nil }
        var pt = CGPoint.zero
        guard AXValueGetValue(obj as! AXValue, .cgPoint, &pt), pt.x.isFinite, pt.y.isFinite else { return nil }
        return pt
    }

    private func copySizeAttribute(_ element: AXUIElement, attribute: CFString) -> CGSize? {
        var obj: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute, &obj) == .success,
              let obj, CFGetTypeID(obj) == AXValueGetTypeID()
        else { return nil }
        var sz = CGSize.zero
        guard AXValueGetValue(obj as! AXValue, .cgSize, &sz),
              sz.width.isFinite, sz.height.isFinite, sz.width >= 0, sz.height >= 0
        else { return nil }
        return sz
    }

    private func copyElementArrayAttribute(_ element: AXUIElement, attribute: CFString) -> [AXUIElement] {
        var obj: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute, &obj) == .success,
              let arr = obj as? [AXUIElement]
        else { return [] }
        return arr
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
        return Rect(finiteX: Double(pt.x), y: Double(pt.y), width: Double(sz.width), height: Double(sz.height))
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
