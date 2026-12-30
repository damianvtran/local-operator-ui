import CoreGraphics
import Foundation

/// A cursor is a receipt, not another view of the request. Only the action *kind* selects
/// copy: never interpolate a key chord, AX ref/value, window title, clipboard or typed text.
public struct CursorFeedback: Sendable {
    public let mode: CursorMode
    public let labelKey: String
    /// True for secondary/context clicks (`button == .right`) so the overlay renders
    /// a distinct ripple accent rather than looking identical to a primary left-click.
    public let isSecondaryClick: Bool
    /// Concentric ripple ring count (`1` for click, `2` for double_click, `3` for triple_click).
    public let rippleCount: Int

    public init(_ action: ComputerAction) {
        switch action {
        case let .click(_, _, _, _, button, _):
            if button == .right {
                (mode, labelKey, isSecondaryClick, rippleCount) = (.click, "cursor.right_click", true, 1)
            } else {
                (mode, labelKey, isSecondaryClick, rippleCount) = (.click, "cursor.click", false, 1)
            }
        case let .doubleClick(_, _, _, _, button, _):
            (mode, labelKey, isSecondaryClick, rippleCount) = (.doubleClick, "cursor.double_click", button == .right, 2)
        case let .tripleClick(_, _, _, _, button, _):
            (mode, labelKey, isSecondaryClick, rippleCount) = (.doubleClick, "cursor.triple_click", button == .right, 3)
        case .hover:
            (mode, labelKey, isSecondaryClick, rippleCount) = (.hover, "cursor.hover", false, 0)
        case .mouseDown:
            (mode, labelKey, isSecondaryClick, rippleCount) = (.dragClosed, "cursor.mouse_down", false, 0)
        case .mouseUp:
            (mode, labelKey, isSecondaryClick, rippleCount) = (.dragOpen, "cursor.mouse_up", false, 0)
        case .scroll:
            (mode, labelKey, isSecondaryClick, rippleCount) = (.scroll, "cursor.scroll", false, 0)
        case .drag:
            (mode, labelKey, isSecondaryClick, rippleCount) = (.dragOpen, "cursor.drag", false, 0)
        case let .normalizedPointer(base, _):
            // The feedback is a property of the action kind, never its coordinates.
            let inner = CursorFeedback(base)
            (mode, labelKey, isSecondaryClick, rippleCount) =
                (inner.mode, inner.labelKey, inner.isSecondaryClick, inner.rippleCount)
        case .type:
            (mode, labelKey, isSecondaryClick, rippleCount) = (.typing, "cursor.type", false, 0)
        case .pasteText:
            (mode, labelKey, isSecondaryClick, rippleCount) = (.typing, "cursor.paste", false, 0)
        case .key:
            (mode, labelKey, isSecondaryClick, rippleCount) = (.typing, "cursor.key", false, 0)
        case .wait, .waitUntil:
            (mode, labelKey, isSecondaryClick, rippleCount) = (.thinking, "cursor.wait", false, 0)
        case let .axAction(_, _, operation, _):
            isSecondaryClick = false
            switch operation {
            case .press: (mode, labelKey, rippleCount) = (.click, "cursor.press", 1)
            case .showMenu: (mode, labelKey, rippleCount) = (.click, "cursor.show_menu", 1)
            case .setValue: (mode, labelKey, rippleCount) = (.typing, "cursor.set_value", 0)
            case .focus: (mode, labelKey, rippleCount) = (.pointer, "cursor.focus_element", 0)
            case .raise: (mode, labelKey, rippleCount) = (.pointer, "cursor.raise", 0)
            }
        }
    }

    /// A second instantaneous batch step otherwise supersedes the previous presentation
    /// before its travel/arrival. Credit the time the action already spent (including waits),
    /// and never spend the remaining lease on animation or pace an individual drag sample.
    public static func batchPause(
        elapsed: TimeInterval, leaseRemaining: TimeInterval, remaining: ArraySlice<ComputerAction>
    ) -> TimeInterval {
        guard !remaining.isEmpty else { return 0 }
        let reserved = remaining.reduce(0.0) { total, action in
            switch action {
            case let .wait(_, ms), let .drag(_, _, _, _, _, _, _, ms, _, _): return total + Double(ms) / 1000
            case let .normalizedPointer(base, _):
                switch base {
                case let .wait(_, ms), let .drag(_, _, _, _, _, _, _, ms, _, _):
                    return total + Double(ms) / 1000
                default:
                    return total
                }
            default: return total
            }
        }
        // 60ms keeps multi-step batches crisp while still animating visibly between steps.
        // Share spare lease time with the remaining actions themselves, not just gaps.
        let sparePerStep = (leaseRemaining - reserved) / Double(remaining.count * 2)
        return max(0, min(0.06, sparePerStep) - elapsed)
    }

    /// App names can be much wider than the entire badge. Fit the *localized composition*,
    /// preserving the complete intent and shortening only the name at Character boundaries.
    package static func appScopedIntent(
        name: String, intent: String, compose: (String, String) -> String, fits: (String) -> Bool
    ) -> String {
        let full = compose(name, intent)
        if fits(full) { return full }
        // Don't spend the remaining space on an ellipsis or a single ambiguous initial.
        var lower = 2, upper = name.count - 1
        var best = intent
        while lower <= upper {
            let count = (lower + upper) / 2
            let prefix = String(name.prefix(count)).trimmingCharacters(in: .whitespaces)
            let candidate = compose(prefix + "…", intent)
            if fits(candidate) {
                if prefix.count >= 2 { best = candidate }
                lower = count + 1
            } else {
                upper = count - 1
            }
        }
        return best
    }

    /// A development host may not have the signed companion's bundle ID. Its overlay (also
    /// during the post-release tail) must still be excluded from ScreenCaptureKit frames.
    public static func isHostApplication(pid: Int32, bundleID: String, ownPID: Int32 = getpid()) -> Bool {
        pid == ownPID || bundleID == ComputerProtocol.bundleID
    }

    /// Localized application names are external data too. Reject formatting characters
    /// (including bidi controls), rather than trimming them into misleading display copy.
    public static func publicLabel(_ label: String) -> String? {
        guard label.utf8.count <= 320, label.unicodeScalars.count <= 80,
              !label.unicodeScalars.contains(where: {
                  CharacterSet.controlCharacters.contains($0) || CharacterSet.newlines.contains($0)
              }) else { return nil }
        let trimmed = label.trimmingCharacters(in: .whitespaces)
        return trimmed.isEmpty ? nil : trimmed
    }
}

/// Read-only captures need no input lease, but their presentation must not claim one.
package struct CursorReadTicket: Sendable {
    package let epoch: UInt64
    package let generation: UInt64
    private let leaseID: String?
    private let sessionID: String
    // Without a lease there is no physical input monitor. Start the passive
    // interruption window before capture, not when the cue eventually paints.
    package let passiveSince: TimeInterval?

    package init(context: AuthenticatedRequestContext, epoch: UInt64, generation: UInt64,
                 started: TimeInterval = ProcessInfo.processInfo.systemUptime) {
        self.epoch = epoch
        self.generation = generation
        passiveSince = context.leaseId == nil ? started : nil
        leaseID = context.leaseId
        sessionID = context.sessionId
    }

    package func isCurrent(epoch: UInt64, generation: UInt64) -> Bool {
        self.epoch == epoch && self.generation == generation
    }

    package func permits(active: LeaseInfo?) -> Bool {
        guard let active else { return leaseID == nil }
        return active.leaseId == leaseID && active.sessionId == sessionID && !active.interrupted
    }
}

/// Quartz window metadata in front-to-back order, without pixel data.
///
/// Equality intentionally compares geometric identity `(pid, id, bounds, layer)` so
/// AX-annotated anchors created during input validation remain equal to lightweight
/// frame-tick `CursorWindow` rows (which never query AX during 60 Hz paint passes).
public struct CursorWindow: Equatable, Sendable {
    public let pid: Int32
    public let id: String
    public let bounds: CGRect
    public let layer: Int
    public let isAXWindow: Bool?
    public let title: String?
    public let alpha: Double
    public let ownerName: String?
    public let ownerBundleId: String?

    public static func == (lhs: CursorWindow, rhs: CursorWindow) -> Bool {
        lhs.pid == rhs.pid && lhs.id == rhs.id && lhs.bounds == rhs.bounds && lhs.layer == rhs.layer
    }

    /// Only an unpinned capture may choose the first window. Compare the
    /// canonical decimal ID so malformed requests never turn into a match.
    package static func select<Window>(_ windows: [Window], id: String?, number: (Window) -> CGWindowID) -> Window? {
        guard let id else { return windows.first }
        return windows.first { number($0) != kCGNullWindowID && String(number($0)) == id }
    }

    /// Returns `true` ONLY when `self` is a same-PID non-AX structural child overlay
    /// (for example Electron/Chromium Layer 0 near-full-window inset vibrancy/backdrop
    /// helpers, or ultra-low-alpha `< 0.15` invisible same-PID helpers) that must not
    /// cause false occlusion or break 1-to-1 AX↔CG window matching.
    ///
    /// Safety invariants:
    /// - Cross-PID windows are NEVER excluded, regardless of alpha or layer.
    /// - Real same-PID `AXWindow` siblings, sheets, popovers, titled windows, and
    ///   windows whose AX membership is unknown (`isAXWindow == nil`) are NEVER excluded.
    /// - Opaque (`alpha >= 0.15`) exclusions apply ONLY to `layer == 0` near-full-window
    ///   inset overlays (>= 85% of both target width and height, contained within
    ///   `targetBounds` expanded by 2pt tolerance) — never Layer 1..3 floating panels
    ///   or sub-window sheets/popovers (e.g. `AXSheet` 320×180 or `NSPopover` 240×168).
    public func isSamePIDNonAXChildOverlay(pid targetPID: Int32, containingBounds targetBounds: CGRect) -> Bool {
        guard self.pid == targetPID else { return false }
        guard self.isAXWindow == false else { return false }
        let trimmedTitle = (self.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmedTitle.isEmpty else { return false }
        // Ultra-low-alpha same-PID non-AX untitled helpers (e.g. invisible vibrancy/drag overlays)
        // overlapping the target window never represent an interactive window or modal sheet.
        if self.alpha < 0.15 && self.bounds.intersects(targetBounds) {
            return true
        }
        // Opaque same-PID non-AX overlays must be Layer 0 and near-full-window inset overlays
        // (matching Electron's 1428×892 inside 1440×900 = 99.2% × 99.1%), never Layer 1..3
        // floating panels or smaller modal sheets/popovers.
        guard self.layer == 0, targetBounds.width > 0, targetBounds.height > 0 else {
            return false
        }
        let toleranceBounds = targetBounds.insetBy(dx: -2.0, dy: -2.0)
        return toleranceBounds.contains(self.bounds)
            && self.bounds.width >= targetBounds.width * 0.85
            && self.bounds.height >= targetBounds.height * 0.85
    }

    /// Returns `true` ONLY for the Window Server hardware `Cursor` sprite
    /// (`CGWindowLevelForKey(.cursorWindow)` = `2_147_483_630`).
    ///
    /// The hardware cursor sprite is purely visual and never intercepts pointer events.
    /// Safety invariants:
    /// - Rejects `Window Server` `Menubar` (layer 24), `SecurityAgent` (layer 1000), and
    ///   any non-`"Cursor"` Window Server window.
    /// - Accepts `ownerBundleId == "com.apple.WindowServer"`, OR an empty/nil bundle ID
    ///   (since `NSRunningApplication` returns no bundle ID for Window Server on macOS)
    ///   ONLY when `ownerName == "Window Server"` — blocking bundle-less processes (e.g.
    ///   `"Evil"` titled `"Cursor"`) and third-party apps spoofing `"Window Server"`.
    public var isHardwareCursorSprite: Bool {
        guard self.layer >= 1_000_000, self.title == "Cursor" else {
            return false
        }
        if self.ownerBundleId == "com.apple.WindowServer" {
            return true
        }
        let trimmedBundleID = (self.ownerBundleId ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmedBundleID.isEmpty && self.ownerName == "Window Server"
    }

    /// Returns `true` ONLY for macOS 27+'s permanent full-display `Notification Centre`
    /// (`com.apple.notificationcenterui`, layer 23) and `Dock` (`com.apple.dock`, layer 20)
    /// compositor canvases that cover >= 95% of both width and height of an active display.
    ///
    /// **CRITICAL SAFETY INVARIANT — NEVER EXCLUDE BLINDLY:**
    /// On macOS 27.2+, macOS paints Notification Centre banners, the visible Dock icon
    /// strip, AND Mission Control / App Exposé directly *inside* these single full-display
    /// canvases rather than in separate windows. Identifying a window as a full-display
    /// shell canvas NEVER by itself authorizes skipping it on the click path:
    /// `CursorAnchor.diagnose` / `CursorAnchor.resolve` strictly gate exclusion on a
    /// system-wide `AXUIElementCopyElementAtPosition` probe (`hotspotHitPID`) confirming
    /// that the target hotspot resolves to `target.pid`, failing closed otherwise.
    ///
    /// Additional fail-closed invariants:
    /// - Strictly requires the exact Apple bundle ID (`"com.apple.notificationcenterui"`
    ///   or `"com.apple.dock"`) — no nil/empty bundle-ID owner-name fallback (prevents
    ///   bundle-less process spoofing; both system apps always carry bundle IDs on macOS).
    /// - Separate sub-display overlays (Notification Center banners e.g. 360×100, Today/
    ///   widget drawers e.g. 380×1080, separate Dock strips/popups), `UserNotificationCenter`
    ///   (layer 8), `Window Server` `Menubar` (layer 24), `SecurityAgent` (layer 1000), and
    ///   all third-party or same-PID windows always return `false`.
    /// - Always returns `false` when `displayBounds` is empty.
    public func isFullDisplayShellCanvas(displayBounds: [CGRect]) -> Bool {
        guard (20...23).contains(self.layer), !displayBounds.isEmpty else {
            return false
        }
        guard let bundleID = self.ownerBundleId,
              bundleID == "com.apple.notificationcenterui" || bundleID == "com.apple.dock"
        else {
            return false
        }
        guard CursorCaretGeometry.isValidElementRect(self.bounds) else {
            return false
        }
        return displayBounds.contains { display in
            guard CursorCaretGeometry.isValidElementRect(display) else { return false }
            let overlap = self.bounds.intersection(display)
            guard !overlap.isNull, !overlap.isEmpty else { return false }
            return overlap.width >= display.width * 0.95
                && overlap.height >= display.height * 0.95
        }
    }

    /// Returns `true` for standard app windows, floating panels, popovers, and modal panels
    /// (`0...kCGModalPanelWindowLevel == 8`).
    public var isStandardOrModalLayer: Bool {
        (0...8).contains(self.layer)
    }

    /// Returns `true` for macOS popup / context menu layers (`kCGPopUpMenuWindowLevel == 101`,
    /// bounded strictly to `100...105` so high-privilege layers such as `SecurityAgent` at 1000
    /// are NEVER matched).
    public var isPopupMenuWindow: Bool {
        (100...105).contains(self.layer)
    }

    /// Returns `true` when this window is owned by macOS's Window Server or SystemUIServer
    /// menu host (which renders native AppKit/Carbon popup and menu-bar menus).
    public var isMenuServerOwner: Bool {
        if let bid = self.ownerBundleId?.lowercased() {
            if bid == "com.apple.windowserver" || bid == "com.apple.systemuiserver" {
                return true
            }
        }
        let trimmedBundleID = (self.ownerBundleId ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmedBundleID.isEmpty && self.ownerName == "Window Server"
    }

    /// Returns `true` for sandboxed macOS Open/Save file picker panels
    /// (`com.apple.appkit.xpc.openAndSavePanelService`), which run out-of-process with a
    /// different PID while the host application remains frontmost.
    public var isSandboxedFilePanel: Bool {
        self.ownerBundleId?.lowercased() == "com.apple.appkit.xpc.openandsavepanelservice"
    }

    /// Returns `true` for non-denied macOS desktop chrome windows interactable in `.desktop` scope:
    /// Dock (`layer 20`), Spotlight (`layer 23-25`), Control Center (`layer 24-25`), and
    /// SystemUIServer menu bar (`layer 24-25`). SecurityAgent, UserNotificationCenter, and
    /// LocalAuthentication are NEVER matched.
    public var isInteractiveOSChrome: Bool {
        guard let bid = self.ownerBundleId?.lowercased() else { return false }
        switch bid {
        case "com.apple.dock":
            return (19...21).contains(self.layer)
        case "com.apple.spotlight", "com.apple.controlcenter", "com.apple.systemuiserver":
            return (20...26).contains(self.layer)
        default:
            return false
        }
    }

    /// AX doesn't expose a public CGWindowID bridge. A title (or the first
    /// window in the list) is not identity. Reject ambiguous stacked windows
    /// even when a requested ID would have picked one of the two, while ignoring
    /// confirmed same-PID non-AX child overlays.
    package static func matchingAXWindow(pid: Int32, id: String?, bounds: CGRect, windows: [CursorWindow]) -> CursorWindow? {
        guard CursorCaretGeometry.isValidElementRect(bounds) else { return nil }
        let matches = windows.filter {
            $0.pid == pid
                && $0.isStandardOrModalLayer
                && !$0.isSamePIDNonAXChildOverlay(pid: pid, containingBounds: bounds)
                && $0.bounds.integral == bounds.integral
        }
        guard matches.count == 1, let match = matches.first, id == nil || match.id == id else { return nil }
        return match
    }

    public init(
        pid: Int32,
        id: String,
        bounds: CGRect,
        layer: Int = 0,
        isAXWindow: Bool? = nil,
        title: String? = nil,
        alpha: Double = 1.0,
        ownerName: String? = nil,
        ownerBundleId: String? = nil
    ) {
        self.pid = pid
        self.id = id
        self.bounds = bounds
        self.layer = layer
        self.isAXWindow = isAXWindow
        self.title = title
        self.alpha = alpha
        self.ownerName = ownerName
        self.ownerBundleId = ownerBundleId
    }
}

/// Structured diagnostic details produced when `CursorAnchor.diagnose` rejects a target
/// point or window (lost focus, missing target window, off-display point, or occluder).
public struct CursorAnchorFailure: Equatable, Sendable {
    public let reason: String
    public let targetPID: Int32
    public let frontmostPID: Int32?
    public let targetWindowID: String?
    public let occluderWindowID: String?
    public let occluderPID: Int32?
    public let occluderOwner: String?
    public let occluderLayer: Int?
    public let occluderAlpha: Double?

    public init(
        reason: String,
        targetPID: Int32,
        frontmostPID: Int32?,
        targetWindowID: String?,
        occluderWindowID: String? = nil,
        occluderPID: Int32? = nil,
        occluderOwner: String? = nil,
        occluderLayer: Int? = nil,
        occluderAlpha: Double? = nil
    ) {
        self.reason = reason
        self.targetPID = targetPID
        self.frontmostPID = frontmostPID
        self.targetWindowID = targetWindowID
        self.occluderWindowID = occluderWindowID
        self.occluderPID = occluderPID
        self.occluderOwner = occluderOwner
        self.occluderLayer = occluderLayer
        self.occluderAlpha = occluderAlpha
    }

    public func toErrorDetails() -> [String: JSONValue] {
        var details: [String: JSONValue] = [
            "reason": .string(reason),
            "target_pid": .int(Int64(targetPID)),
        ]
        if let frontmostPID {
            details["frontmost_pid"] = .int(Int64(frontmostPID))
        }
        if let targetWindowID {
            details["target_window_id"] = .string(targetWindowID)
        }
        if let occluderWindowID {
            details["occluder_window_id"] = .string(occluderWindowID)
        }
        if let occluderPID {
            details["occluder_pid"] = .int(Int64(occluderPID))
        }
        if let occluderOwner, !occluderOwner.isEmpty {
            details["occluder_owner"] = .string(occluderOwner)
        }
        if let occluderLayer {
            details["occluder_layer"] = .int(Int64(occluderLayer))
        }
        if let occluderAlpha {
            details["occluder_alpha"] = .double(occluderAlpha)
        }
        return details
    }
}

public enum CursorAnchorResolution: Equatable, Sendable {
    case anchored(CursorAnchor)
    case failed(CursorAnchorFailure)
}

/// Resolution for clicking directly on a desktop-scoped full-display screenshot (`meta.target == nil`),
/// verifying the top visible window at `(x, y)` against `PolicyEngine` before dispatching input.
public enum DisplayPointResolution: Equatable, Sendable {
    case anchored(CursorAnchor)
    case desktopSurface(point: CGPoint)
    case policyDenied(code: String, message: String)
    case offDisplay
}

/// An AX point alone is not enough: an app can be activated in the background, covered by a
/// different window of the same app, or moved by the very action we are about to acknowledge.
public struct CursorAnchor: Equatable, Sendable {
    public let point: CGPoint
    public let window: CursorWindow
    /// Desktop menu receipt only. Keeps the real document window pinned without
    /// broadening window-layer rules for ordinary coordinates.
    package let menuSurface: CursorWindow?

    public init(point: CGPoint, window: CursorWindow, menuSurface: CursorWindow? = nil) {
        self.point = point
        self.window = window
        self.menuSurface = menuSurface
    }

    /// Evaluates whether a targetless display-screenshot click at `point` may proceed in `.desktop`
    /// scope by checking the top visible non-passthrough window at `point` against `PolicyEngine`.
    /// Never allows clicks on hard-denied surfaces, password managers, sensitive System Settings
    /// panes, user-blocked apps, or unidentifiable non-menu windows.
    public static func diagnoseDisplayPoint(
        point: CGPoint,
        windows: [CursorWindow],
        displayBounds: [CGRect] = [],
        hotspotHitPID: ((CGPoint) -> pid_t?)? = nil,
        onDisplay: (CGPoint) -> Bool,
        policy: PolicyEngine,
        secureInputActive: Bool = false,
        frontmostBundleId: String? = nil,
        ownPID: Int32 = getpid(),
        paneIdentifier: ((String, CursorWindow) -> String?)? = nil
    ) -> DisplayPointResolution {
        guard point.x.isFinite, point.y.isFinite, onDisplay(point) else {
            return .offDisplay
        }
        if case let .deny(code, message) = policy.evaluateDisplayVisualObservation(secureInputActive: secureInputActive) {
            return .policyDenied(code: code, message: message)
        }

        var cachedHotspotHitPID: pid_t?? = nil
        let topHit = windows.first { candidate in
            guard candidate.bounds.contains(point),
                  CursorCaretGeometry.isValidElementRect(candidate.bounds)
            else { return false }
            if candidate.isHardwareCursorSprite { return false }
            if candidate.pid == ownPID { return false }
            if candidate.isFullDisplayShellCanvas(displayBounds: displayBounds) {
                if let hitProbe = hotspotHitPID {
                    let hitPID: pid_t?
                    if let cached = cachedHotspotHitPID {
                        hitPID = cached
                    } else {
                        let measured = hitProbe(point)
                        cachedHotspotHitPID = .some(measured)
                        hitPID = measured
                    }
                    // If the AX hit-test resolves to a different app underneath this full-display
                    // shell canvas, treat the canvas as transparent pass-through and inspect the
                    // real window below. If it hits the canvas itself (e.g. Dock strip / NC banner),
                    // keep it as `topHit`.
                    if let hitPID, hitPID > 0, hitPID != candidate.pid {
                        return false
                    }
                }
            }
            return true
        }

        guard let topHit else {
            return .desktopSurface(point: point)
        }

        // Resolve policy subject for the top visible window.
        let effectiveBundleId: String
        if let bid = topHit.ownerBundleId?.trimmingCharacters(in: .whitespacesAndNewlines), !bid.isEmpty {
            effectiveBundleId = bid
        } else if topHit.isMenuServerOwner {
            // Window Server popup menus and standard macOS menu bar have no bundle ID; evaluate
            // against frontmost app (for app popup menus) or SystemUIServer (for the menu bar).
            if topHit.isPopupMenuWindow, let front = frontmostBundleId, !front.isEmpty {
                effectiveBundleId = front
            } else if (20...26).contains(topHit.layer) || topHit.isPopupMenuWindow {
                effectiveBundleId = "com.apple.SystemUIServer"
            } else {
                return .policyDenied(
                    code: "policy_denied",
                    message: "Input to unidentified system window at display point is prohibited."
                )
            }
        } else {
            // Fail closed on unidentifiable bundle-less processes.
            return .policyDenied(
                code: "policy_denied",
                message: "Input to window '\(topHit.ownerName ?? topHit.id)' without a verified bundle identifier is prohibited."
            )
        }

        if case let .deny(code, message) = policy.evaluateInput(
            bundleId: effectiveBundleId,
            windowTitle: topHit.title,
            isSecureInputEnabled: secureInputActive,
            isFocusedFieldSecure: false,
            paneIdentifier: paneIdentifier?(effectiveBundleId, topHit)
        ) {
            return .policyDenied(code: code, message: message)
        }

        return .anchored(CursorAnchor(point: point, window: topHit))
    }

    /// Selects an eligible active keyboard-input overlay (sandboxed Open/Save file picker or
    /// same-PID sheet/popover/modal panel) when focus moved away from a pinned `pinnedWindowID`.
    ///
    /// Strict pinned-window isolation invariants:
    /// 1. `pinnedWindowID` (for `pid`) must exist in `windows`, and the overlay MUST be z-ordered
    ///    strictly ABOVE `pinnedWindowID` (lower index in front-to-back `windows`).
    /// 2. Same-PID overlays require `win.layer > 0 || win.isAXWindow == false` — failing closed
    ///    when `isAXWindow == nil` or `true` on layer 0 so sibling AX document windows NEVER bypass
    ///    window pinning.
    /// 3. Sandboxed Open/Save file pickers (`win.isSandboxedFilePanel`) are allowed when in a
    ///    standard/modal layer and z-ordered above `pinnedWindowID`.
    public static func activePinnedWindowKeyboardOverlay(
        pid: Int32,
        pinnedWindowID: String,
        windows: [CursorWindow]
    ) -> CursorWindow? {
        guard let pinnedIndex = windows.firstIndex(where: { $0.pid == pid && $0.id == pinnedWindowID }) else {
            return nil
        }
        return windows[..<pinnedIndex].first { win in
            guard win.isStandardOrModalLayer else { return false }
            if win.isSandboxedFilePanel { return true }
            return win.pid == pid && win.id != pinnedWindowID && (win.layer > 0 || win.isAXWindow == false)
        }
    }

    public static func diagnose(
        pid: Int32, frontmostPID: Int32?, windowID: String?, windowBounds: CGRect?,
        point: CGPoint?, windows: [CursorWindow], scope: CursorScope = .desktop,
        displayBounds: [CGRect] = [],
        hotspotHitPID: ((CGPoint) -> pid_t?)? = nil,
        allowInteractiveOverlays: Bool = false,
        policy: PolicyEngine? = nil,
        targetBundleId: String? = nil,
        onDisplay: (CGPoint) -> Bool,
        paneIdentifier: ((String, CursorWindow) -> String?)? = nil
    ) -> CursorAnchorResolution {
        // Cache the system-wide AX hit-test result per `diagnose` call so multiple full-display
        // shell canvases above `window` (e.g. `Notification Centre` at layer 23 and `Dock` at
        // layer 20 on macOS 27+) trigger at most ONE Mach IPC round-trip.
        var cachedHotspotHitPID: pid_t?? = nil
        func probeHotspotPID(_ pt: CGPoint) -> pid_t? {
            guard let hitProbe = hotspotHitPID else { return nil }
            if let cached = cachedHotspotHitPID {
                return cached
            }
            let measured = hitProbe(pt)
            cachedHotspotHitPID = .some(measured)
            return measured
        }

        // Interactive overlay fast-path (context menus, same-PID sheets/popovers/modal panels,
        // sandboxed Open/Save file pickers, and desktop-scope OS chrome) used by physical input
        // hit-testing (`allowInteractiveOverlays == true`) while keeping strict single-window
        // geometry checks intact for callers with `allowInteractiveOverlays == false`.
        if allowInteractiveOverlays, let point {
            guard point.x.isFinite, point.y.isFinite, onDisplay(point) else {
                return .failed(CursorAnchorFailure(
                    reason: (point.x.isFinite && point.y.isFinite) ? "point_off_display" : "invalid_point",
                    targetPID: pid,
                    frontmostPID: frontmostPID,
                    targetWindowID: windowID
                ))
            }

            let targetBoundsHint = windows.first {
                $0.pid == pid && $0.isStandardOrModalLayer && (windowID == nil || $0.id == windowID)
            }?.bounds

            if let topHit = windows.first(where: { candidate in
                guard candidate.bounds.contains(point),
                      CursorCaretGeometry.isValidElementRect(candidate.bounds)
                else { return false }
                if candidate.isHardwareCursorSprite { return false }
                if let hint = targetBoundsHint,
                   candidate.isSamePIDNonAXChildOverlay(pid: pid, containingBounds: hint)
                {
                    return false
                }
                if candidate.isFullDisplayShellCanvas(displayBounds: displayBounds) {
                    // Transparent pass-through ONLY when system-wide AX hit-test confirms a
                    // different app (such as `pid`) receives the event underneath. If the hit-test
                    // hits the canvas itself (e.g. visible Dock strip), keep `candidate` as `topHit`.
                    if let hitPID = probeHotspotPID(point), hitPID > 0, hitPID != candidate.pid {
                        return false
                    }
                }
                return true
            }) {
                let policyAllows: (String?, String?, CursorWindow?) -> Bool = { bid, title, window in
                    guard let policy else { return true }
                    guard let bid, !bid.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                        return false
                    }
                    return policy.evaluateInput(
                        bundleId: bid,
                        windowTitle: title,
                        paneIdentifier: window.flatMap { paneIdentifier?(bid, $0) }
                    ) == .allow
                }
                let isTargetFrontmost = (frontmostPID == pid)

                // 1. Popup / context menus (`layer 100...105`, e.g. kCGPopUpMenuWindowLevel == 101)
                //    owned by the target PID OR macOS menu server while target is frontmost.
                if topHit.isPopupMenuWindow && (scope == .app || isTargetFrontmost) {
                    if topHit.pid == pid {
                        let bid = topHit.ownerBundleId ?? targetBundleId
                        guard policy == nil || policyAllows(bid, topHit.title, topHit) else {
                            return .failed(CursorAnchorFailure(
                                reason: "policy_denied",
                                targetPID: pid,
                                frontmostPID: frontmostPID,
                                targetWindowID: windowID,
                                occluderWindowID: topHit.id,
                                occluderPID: topHit.pid,
                                occluderOwner: topHit.ownerName,
                                occluderLayer: topHit.layer,
                                occluderAlpha: topHit.alpha
                            ))
                        }
                        return .anchored(CursorAnchor(point: point, window: topHit))
                    } else if isTargetFrontmost && topHit.isMenuServerOwner {
                        let bid = targetBundleId ?? topHit.ownerBundleId ?? "com.apple.SystemUIServer"
                        guard policy == nil || policyAllows(bid, topHit.title, topHit) else {
                            return .failed(CursorAnchorFailure(
                                reason: "policy_denied",
                                targetPID: pid,
                                frontmostPID: frontmostPID,
                                targetWindowID: windowID,
                                occluderWindowID: topHit.id,
                                occluderPID: topHit.pid,
                                occluderOwner: topHit.ownerName,
                                occluderLayer: topHit.layer,
                                occluderAlpha: topHit.alpha
                            ))
                        }
                        return .anchored(CursorAnchor(point: point, window: topHit))
                    }
                }

                // 2. Same-PID sheets, popovers, and modal panels (`layer 0...8`).
                //    When pinned to `windowID` and `topHit` is a different window, require either an
                //    elevated modal/panel layer (`layer > 0`) OR a confirmed non-AX overlay
                //    (`isAXWindow == false`) so same-PID layer-0 sibling AX document windows (and
                //    unannotated `isAXWindow == nil` windows) NEVER bypass `windowID` pinning.
                let allowedPinnedSamePIDOverlay = (windowID == nil)
                    || (topHit.id == windowID)
                    || (topHit.layer > 0 || topHit.isAXWindow == false)
                if topHit.pid == pid && topHit.isStandardOrModalLayer && allowedPinnedSamePIDOverlay && (scope == .app || isTargetFrontmost) {
                    let bid = topHit.ownerBundleId ?? targetBundleId
                    guard policy == nil || policyAllows(bid, topHit.title, topHit) else {
                        return .failed(CursorAnchorFailure(
                            reason: "policy_denied",
                            targetPID: pid,
                            frontmostPID: frontmostPID,
                            targetWindowID: windowID,
                            occluderWindowID: topHit.id,
                            occluderPID: topHit.pid,
                            occluderOwner: topHit.ownerName,
                            occluderLayer: topHit.layer,
                            occluderAlpha: topHit.alpha
                        ))
                    }
                    return .anchored(CursorAnchor(point: point, window: topHit))
                }

                // 3. Sandboxed macOS Open/Save file pickers (`com.apple.appkit.xpc.openAndSavePanelService`)
                //    while the leased target application is frontmost.
                if isTargetFrontmost && topHit.isSandboxedFilePanel && (topHit.isStandardOrModalLayer || topHit.isPopupMenuWindow) {
                    guard policy == nil || policyAllows(topHit.ownerBundleId, topHit.title, topHit) else {
                        return .failed(CursorAnchorFailure(
                            reason: "policy_denied",
                            targetPID: pid,
                            frontmostPID: frontmostPID,
                            targetWindowID: windowID,
                            occluderWindowID: topHit.id,
                            occluderPID: topHit.pid,
                            occluderOwner: topHit.ownerName,
                            occluderLayer: topHit.layer,
                            occluderAlpha: topHit.alpha
                        ))
                    }
                    return .anchored(CursorAnchor(point: point, window: topHit))
                }

                // 4. Desktop-scope OS chrome (Dock, Spotlight, Control Center, SystemUIServer menu bar).
                if scope == .desktop && topHit.isInteractiveOSChrome {
                    guard policy == nil || policyAllows(topHit.ownerBundleId, topHit.title, topHit) else {
                        return .failed(CursorAnchorFailure(
                            reason: "policy_denied",
                            targetPID: pid,
                            frontmostPID: frontmostPID,
                            targetWindowID: windowID,
                            occluderWindowID: topHit.id,
                            occluderPID: topHit.pid,
                            occluderOwner: topHit.ownerName,
                            occluderLayer: topHit.layer,
                            occluderAlpha: topHit.alpha
                        ))
                    }
                    return .anchored(CursorAnchor(point: point, window: topHit))
                }
            }
        }

        // App feedback is relative to that window's own plane. It doesn't
        // require application focus, but never bypasses the z-order test.
        guard scope == .app || pid == frontmostPID else {
            return .failed(CursorAnchorFailure(
                reason: "not_frontmost_pid",
                targetPID: pid,
                frontmostPID: frontmostPID,
                targetWindowID: windowID
            ))
        }

        let candidates = windows.filter {
            $0.pid == pid
                && (allowInteractiveOverlays ? ($0.isStandardOrModalLayer || $0.isPopupMenuWindow) : (0...3).contains($0.layer))
                && (windowID == nil || $0.id == windowID)
                && (windowBounds == nil || $0.bounds.integral == windowBounds?.integral)
                && (point.map($0.bounds.contains) ?? true)
                && CursorCaretGeometry.isValidElementRect($0.bounds)
        }
        // When unpinned (`windowID == nil`), avoid latching onto a confirmed non-AX child overlay
        // sitting in front of the real AX window.
        let chosen: CursorWindow? = (windowID == nil)
            ? (candidates.first(where: { $0.isAXWindow != false }) ?? candidates.first)
            : candidates.first
        guard let window = chosen else {
            let hasTargetWindow = windows.contains {
                $0.pid == pid
                    && (allowInteractiveOverlays ? ($0.isStandardOrModalLayer || $0.isPopupMenuWindow) : (0...3).contains($0.layer))
                    && (windowID == nil || $0.id == windowID)
            }
            let reason: String
            if let point, hasTargetWindow {
                reason = (point.x.isFinite && point.y.isFinite) ? "point_outside_target_window" : "invalid_point"
            } else {
                reason = "target_window_not_found"
            }
            return .failed(CursorAnchorFailure(
                reason: reason,
                targetPID: pid,
                frontmostPID: frontmostPID,
                targetWindowID: windowID
            ))
        }

        // A window-level operation may indicate the window itself. Callers must NOT pass a
        // missing element point here: a window midpoint is never a substitute for a control.
        let hotspot = point ?? CGPoint(x: window.bounds.midX, y: window.bounds.midY)
        guard hotspot.x.isFinite, hotspot.y.isFinite, onDisplay(hotspot) else {
            return .failed(CursorAnchorFailure(
                reason: "point_off_display",
                targetPID: pid,
                frontmostPID: frontmostPID,
                targetWindowID: window.id
            ))
        }

        guard let firstHit = windows.first(where: { candidate in
            if candidate == window { return true }
            guard candidate.bounds.contains(hotspot) else { return false }
            if candidate.isSamePIDNonAXChildOverlay(pid: window.pid, containingBounds: window.bounds) {
                return false
            }
            if candidate.isHardwareCursorSprite {
                return false
            }
            if candidate.isFullDisplayShellCanvas(displayBounds: displayBounds) {
                // Fail closed unless an explicit system-wide AX hit-test confirms `hotspot`
                // passes through the shell canvas to `window.pid`. If `hotspotHitPID` is
                // absent, fails (`nil`), returns the canvas PID (painted Notification Centre
                // banner, Dock icon strip, or Mission Control), or returns any other PID,
                // treat the canvas as an occluder.
                guard let hitPID = probeHotspotPID(hotspot), hitPID > 0, hitPID == window.pid else {
                    return true
                }
                return false
            }
            return true
        }) else {
            return .failed(CursorAnchorFailure(
                reason: "target_window_not_found",
                targetPID: pid,
                frontmostPID: frontmostPID,
                targetWindowID: window.id
            ))
        }

        if firstHit == window {
            return .anchored(CursorAnchor(point: hotspot, window: window))
        }
        return .failed(CursorAnchorFailure(
            reason: "occluded_by_window",
            targetPID: pid,
            frontmostPID: frontmostPID,
            targetWindowID: window.id,
            occluderWindowID: firstHit.id,
            occluderPID: firstHit.pid,
            occluderOwner: firstHit.ownerName,
            occluderLayer: firstHit.layer,
            occluderAlpha: firstHit.alpha
        ))
    }

    public static func resolve(
        pid: Int32, frontmostPID: Int32?, windowID: String?, windowBounds: CGRect?,
        point: CGPoint?, windows: [CursorWindow], scope: CursorScope = .desktop,
        displayBounds: [CGRect] = [],
        hotspotHitPID: ((CGPoint) -> pid_t?)? = nil,
        allowInteractiveOverlays: Bool = false,
        policy: PolicyEngine? = nil,
        targetBundleId: String? = nil,
        onDisplay: (CGPoint) -> Bool
    ) -> CursorAnchor? {
        switch diagnose(
            pid: pid, frontmostPID: frontmostPID, windowID: windowID, windowBounds: windowBounds,
            point: point, windows: windows, scope: scope, displayBounds: displayBounds,
            hotspotHitPID: hotspotHitPID, allowInteractiveOverlays: allowInteractiveOverlays,
            policy: policy, targetBundleId: targetBundleId, onDisplay: onDisplay
        ) {
        case let .anchored(anchor): return anchor
        case .failed: return nil
        }
    }
}
