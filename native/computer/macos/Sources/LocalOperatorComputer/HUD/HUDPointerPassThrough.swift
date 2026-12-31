import AppKit
import CoreGraphics
import Foundation
import QuartzCore

/// Pure coordinate conversion and overlap helpers for temporarily passing synthetic agent pointer
/// events through floating companion HUD panels (`PillPanel`, `ResponseCardPanel`) when a target
/// application surface (e.g. Slack Quick Switcher, Chrome URL bar, top-center sheets) sits
/// directly underneath them.
public enum HUDPointerPassThrough {
    /// Converts an AppKit bottom-left screen `NSRect` (`NSWindow.frame`) into macOS Quartz
    /// top-left global display coordinates (`CGEvent` / `CGWindowBounds` space) using the primary
    /// display's height (`NSScreen.screens.first?.frame.height`).
    ///
    /// Works across multi-monitor arrangements including displays positioned above (`y < 0` in
    /// Quartz) or below (`y >= primaryDisplayHeight` in Quartz) the primary screen.
    public static func quartzRect(fromAppKitFrame frame: NSRect, primaryDisplayHeight: CGFloat) -> CGRect {
        CGRect(
            x: frame.origin.x,
            y: primaryDisplayHeight - frame.maxY,
            width: frame.width,
            height: frame.height
        )
    }

    /// Converts a macOS Quartz top-left global rect into an AppKit bottom-left screen `NSRect`.
    public static func appKitFrame(fromQuartzRect rect: CGRect, primaryDisplayHeight: CGFloat) -> NSRect {
        NSRect(
            x: rect.origin.x,
            y: primaryDisplayHeight - rect.maxY,
            width: rect.width,
            height: rect.height
        )
    }

    /// Returns `true` when any finite Quartz-space pointer target falls inside (or within a 1 pt
    /// backing-pixel rounding margin of) the panel's visible AppKit frame.
    public static func anyPoint(
        _ quartzPoints: [CGPoint],
        overlapsAppKitFrame frame: NSRect,
        primaryDisplayHeight: CGFloat
    ) -> Bool {
        guard !quartzPoints.isEmpty,
              frame.width > 0, frame.height > 0,
              frame.origin.x.isFinite, frame.origin.y.isFinite,
              frame.width.isFinite, frame.height.isFinite,
              primaryDisplayHeight.isFinite, primaryDisplayHeight > 0
        else {
            return false
        }
        let quartzFrame = quartzRect(fromAppKitFrame: frame, primaryDisplayHeight: primaryDisplayHeight)
        let hitBounds = quartzFrame.insetBy(dx: -1.0, dy: -1.0)
        return quartzPoints.contains { point in
            point.x.isFinite && point.y.isFinite && hitBounds.contains(point)
        }
    }

    /// If WindowServer already queued an event for this window, changing hit testing
    /// cannot retarget it. Never interpret one of our own late packets as a human
    /// pressing Stop/mute/dismiss, and never replay it at a now-unverified target.
    static func isAgentPointer(_ event: NSEvent) -> Bool {
        switch event.type {
        case .mouseMoved, .scrollWheel, .leftMouseDown, .leftMouseUp, .leftMouseDragged,
             .rightMouseDown, .rightMouseUp, .rightMouseDragged,
             .otherMouseDown, .otherMouseUp, .otherMouseDragged:
            return event.cgEvent?.getIntegerValueField(.eventSourceUserData) == PhysicalInputMonitor.syntheticEventTag
        default:
            return false
        }
    }
}

/// Keep the floating surfaces pinned and ordered while the target underneath is
/// briefly exposed. Retain the actual target points until delivery: a response
/// card can expand into a queued click *after* the initial overlap check.
@MainActor
public final class HUDPointerPassThroughState {
    private struct ActiveEntry {
        weak var panel: NSPanel?
        let originalIgnoresMouseEvents: Bool
        let originalAlpha: CGFloat
    }

    private var activeEntries: [ObjectIdentifier: ActiveEntry] = [:]
    private var bursts: [UUID: [CGPoint]] = [:]
    private let primaryDisplayHeight: () -> CGFloat

    typealias Scheduler = @Sendable (Int, @escaping @MainActor @Sendable () -> Void) -> Void
    private let schedule: Scheduler

    init(
        primaryDisplayHeight: @escaping () -> CGFloat = {
            NSScreen.screens.first?.frame.height ?? CGDisplayBounds(CGMainDisplayID()).height
        },
        schedule: @escaping Scheduler = { ms, restore in
            DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(ms), execute: restore)
        }
    ) {
        self.primaryDisplayHeight = primaryDisplayHeight
        self.schedule = schedule
    }

    /// AppKit work must finish before the first destination check or event.
    /// Use the same main-thread handoff for background and main-actor callers.
    nonisolated static func acquire(
        for points: [CGPoint],
        resolve: @escaping @MainActor @Sendable () -> (HUDPointerPassThroughState, [NSPanel])
    ) -> @Sendable () -> Void {
        let apply = {
            MainActor.assumeIsolated {
                let (state, panels) = resolve()
                return state.protect(points, visiblePanels: panels)
            }
        }
        return Thread.isMainThread ? apply() : DispatchQueue.main.sync(execute: apply)
    }

    /// CGEvent.post enqueues input. Allow the trailing up/scroll time to route
    /// even on a busy compositor; this never delays the next action. A burst
    /// has a unique token so an old cleanup cannot restore over a newer click.
    func protect(_ points: [CGPoint], visiblePanels: [NSPanel]) -> @Sendable () -> Void {
        let id = begin(forQuartzPoints: points, visiblePanels: visiblePanels)
        return { [schedule] in
            schedule(120) { self.end(id) }
        }
    }

    func begin(forQuartzPoints points: [CGPoint], visiblePanels: [NSPanel]) -> UUID {
        let id = UUID()
        bursts[id] = points
        for panel in visiblePanels {
            panelWillShow(panel)
        }
        return id
    }

    /// Called before ordering or resizing a panel as well as before posting.
    /// Use AppKit's live geometry, including freshly shown windows not yet in
    /// CGWindowListCopyWindowInfo. Windows outside the burst remain interactive.
    func panelWillShow(_ panel: NSPanel) {
        let id = ObjectIdentifier(panel)
        guard !bursts.isEmpty || activeEntries[id] != nil else { return }
        let height = primaryDisplayHeight()
        let overlaps = bursts.values.contains {
            HUDPointerPassThrough.anyPoint($0, overlapsAppKitFrame: panel.frame, primaryDisplayHeight: height)
        }
        if overlaps {
            guard activeEntries[id] == nil else { return }
            activeEntries[id] = ActiveEntry(
                panel: panel,
                originalIgnoresMouseEvents: panel.ignoresMouseEvents,
                originalAlpha: panel.alphaValue
            )
            panel.ignoresMouseEvents = true
            panel.alphaValue = 0
            CATransaction.flush()
        } else if let entry = activeEntries.removeValue(forKey: id) {
            panel.alphaValue = entry.originalAlpha
            panel.ignoresMouseEvents = entry.originalIgnoresMouseEvents
        }
    }

    func end(_ id: UUID) {
        guard bursts.removeValue(forKey: id) != nil else { return }
        for (key, entry) in activeEntries {
            if let panel = entry.panel {
                panelWillShow(panel)
            } else {
                activeEntries.removeValue(forKey: key)
            }
        }
    }

    package var activePanelCountForTesting: Int { activeEntries.count }
}
