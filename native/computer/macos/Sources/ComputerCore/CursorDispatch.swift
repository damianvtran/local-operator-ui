import CoreGraphics
import Foundation

/// A cursor is a receipt, not another view of the request. Only the action *kind* selects
/// copy: never interpolate a key chord, AX ref/value, window title, clipboard or typed text.
public struct CursorFeedback: Sendable {
    public let mode: CursorMode
    public let labelKey: String

    public init(_ action: ComputerAction) {
        switch action {
        case .click: (mode, labelKey) = (.click, "cursor.click")
        case .doubleClick: (mode, labelKey) = (.doubleClick, "cursor.double_click")
        case .scroll: (mode, labelKey) = (.scroll, "cursor.scroll")
        case .drag: (mode, labelKey) = (.dragOpen, "cursor.drag")
        case .type: (mode, labelKey) = (.typing, "cursor.type")
        case .pasteText: (mode, labelKey) = (.typing, "cursor.paste")
        case .key: (mode, labelKey) = (.typing, "cursor.key")
        case .wait, .waitUntil: (mode, labelKey) = (.thinking, "cursor.wait")
        case let .axAction(_, _, operation, _):
            switch operation {
            case .press: (mode, labelKey) = (.click, "cursor.press")
            case .pointerPress: (mode, labelKey) = (.click, "cursor.click")
            case .showMenu: (mode, labelKey) = (.click, "cursor.show_menu")
            case .setValue: (mode, labelKey) = (.typing, "cursor.set_value")
            case .focus: (mode, labelKey) = (.pointer, "cursor.focus_element")
            case .raise: (mode, labelKey) = (.pointer, "cursor.raise")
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
            default: return total
            }
        }
        // 200ms is the native cursor's travel + initial acknowledgement budget. Share spare
        // lease time with the remaining actions themselves, not just the gaps between them.
        let sparePerStep = (leaseRemaining - reserved) / Double(remaining.count * 2)
        return max(0, min(0.2, sparePerStep) - elapsed)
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

    /// AX doesn't expose a public CGWindowID bridge. A title (or the first
    /// window in the list) is not identity. Reject ambiguous stacked windows
    /// even when a requested ID would have picked one of the two, while ignoring
    /// confirmed same-PID non-AX child overlays.
    package static func matchingAXWindow(pid: Int32, id: String?, bounds: CGRect, windows: [CursorWindow]) -> CursorWindow? {
        guard CursorCaretGeometry.isValidElementRect(bounds) else { return nil }
        let matches = windows.filter {
            $0.pid == pid
                && (0...3).contains($0.layer)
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

/// An AX point alone is not enough: an app can be activated in the background, covered by a
/// different window of the same app, or moved by the very action we are about to acknowledge.
public struct CursorAnchor: Equatable, Sendable {
    public let point: CGPoint
    public let window: CursorWindow
    /// Desktop receipt only. Keep the real document window pinned and do not
    /// broaden the window-layer rules for ordinary coordinates.
    package let menuSurface: CursorWindow?

    package init(point: CGPoint, window: CursorWindow, menuSurface: CursorWindow? = nil) {
        self.point = point
        self.window = window
        self.menuSurface = menuSurface
    }

    public static func diagnose(
        pid: Int32, frontmostPID: Int32?, windowID: String?, windowBounds: CGRect?,
        point: CGPoint?, windows: [CursorWindow], scope: CursorScope = .desktop,
        displayBounds: [CGRect] = [],
        hotspotHitPID: ((CGPoint) -> pid_t?)? = nil,
        onDisplay: (CGPoint) -> Bool
    ) -> CursorAnchorResolution {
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
                && (0...3).contains($0.layer)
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
                $0.pid == pid && (0...3).contains($0.layer) && (windowID == nil || $0.id == windowID)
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

        // Cache the system-wide AX hit-test result per `diagnose` call so multiple full-display
        // shell canvases above `window` (e.g. `Notification Centre` at layer 23 and `Dock` at
        // layer 20 on macOS 27+) trigger at most ONE Mach IPC round-trip.
        var cachedHotspotHitPID: pid_t?? = nil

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
                guard let hitProbe = hotspotHitPID else {
                    return true
                }
                let hitPID: pid_t?
                if let cached = cachedHotspotHitPID {
                    hitPID = cached
                } else {
                    let measured = hitProbe(hotspot)
                    cachedHotspotHitPID = .some(measured)
                    hitPID = measured
                }
                if let hitPID, hitPID > 0, hitPID == window.pid {
                    return false
                }
                return true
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
        onDisplay: (CGPoint) -> Bool
    ) -> CursorAnchor? {
        switch diagnose(
            pid: pid, frontmostPID: frontmostPID, windowID: windowID, windowBounds: windowBounds,
            point: point, windows: windows, scope: scope, displayBounds: displayBounds,
            hotspotHitPID: hotspotHitPID, onDisplay: onDisplay
        ) {
        case let .anchored(anchor): return anchor
        case .failed: return nil
        }
    }
}
