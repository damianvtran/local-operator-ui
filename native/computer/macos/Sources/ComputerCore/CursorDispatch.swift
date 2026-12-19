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

/// Quartz window metadata in front-to-back order, without titles or any pixel data.
public struct CursorWindow: Equatable, Sendable {
    public let pid: Int32
    public let id: String
    public let bounds: CGRect
    public let layer: Int

    /// Only an unpinned capture may choose the first window. Compare the
    /// canonical decimal ID so malformed requests never turn into a match.
    package static func select<Window>(_ windows: [Window], id: String?, number: (Window) -> CGWindowID) -> Window? {
        guard let id else { return windows.first }
        return windows.first { number($0) != kCGNullWindowID && String(number($0)) == id }
    }

    /// AX doesn't expose a public CGWindowID bridge. A title (or the first
    /// window in the list) is not identity. Reject ambiguous stacked windows
    /// even when a requested ID would have picked one of the two.
    package static func matchingAXWindow(pid: Int32, id: String?, bounds: CGRect, windows: [CursorWindow]) -> CursorWindow? {
        guard CursorCaretGeometry.isValidElementRect(bounds) else { return nil }
        let matches = windows.filter { $0.pid == pid && (0...3).contains($0.layer) && $0.bounds.integral == bounds.integral }
        guard matches.count == 1, let match = matches.first, id == nil || match.id == id else { return nil }
        return match
    }

    public init(pid: Int32, id: String, bounds: CGRect, layer: Int = 0) {
        self.pid = pid
        self.id = id
        self.bounds = bounds
        self.layer = layer
    }
}

/// An AX point alone is not enough: an app can be activated in the background, covered by a
/// different window of the same app, or moved by the very action we are about to acknowledge.
public struct CursorAnchor: Equatable, Sendable {
    public let point: CGPoint
    public let window: CursorWindow

    public static func resolve(
        pid: Int32, frontmostPID: Int32?, windowID: String?, windowBounds: CGRect?,
        point: CGPoint?, windows: [CursorWindow], scope: CursorScope = .desktop, onDisplay: (CGPoint) -> Bool
    ) -> CursorAnchor? {
        // App feedback is relative to that window's own plane. It doesn't
        // require application focus, but never bypasses the z-order test.
        guard scope == .app || pid == frontmostPID,
              let window = windows.first(where: {
                  $0.pid == pid && (0...3).contains($0.layer) && (windowID == nil || $0.id == windowID)
                      && (windowBounds == nil || $0.bounds.integral == windowBounds?.integral)
                      && (point.map($0.bounds.contains) ?? true)
              }), CursorCaretGeometry.isValidElementRect(window.bounds) else { return nil }
        // A window-level operation may indicate the window itself. Callers must NOT pass a
        // missing element point here: a window midpoint is never a substitute for a control.
        let hotspot = point ?? CGPoint(x: window.bounds.midX, y: window.bounds.midY)
        guard hotspot.x.isFinite, hotspot.y.isFinite, onDisplay(hotspot),
              windows.first(where: { $0.bounds.contains(hotspot) }) == window else { return nil }
        return CursorAnchor(point: hotspot, window: window)
    }
}
