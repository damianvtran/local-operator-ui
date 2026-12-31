import AppKit
import ComputerCore
import CoreGraphics
import Foundation
import QuartzCore
import os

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

/// The Pill can be summoned between the initial hit-test and a later event in
/// a multi-click or drag. Broadcast an impossible placement to the input thread
/// without a synchronous main-thread round-trip per packet.
struct HUDPointerClearance: Sendable {
    private let blocked = OSAllocatedUnfairLock(initialState: false)

    func setBlocked(_ value: Bool) {
        blocked.withLock { $0 = value }
    }

    func validate() throws {
        guard blocked.withLock({ $0 }) else { return }
        throw ComputerAPIError(httpStatus: 409, code: "stale_observation",
            message: "No clear space for the Computer controls.", retryable: true,
            details: ["reason": .string("occluded_by_window")])
    }
}

/// Preserve the live microphone indicator and direct access to Stop throughout
/// injection. Move the existing Pill temporarily, keeping its pinned frame for
/// restoration. Only the passive card may yield to a target or the controls.
@MainActor
public final class HUDPointerPassThroughState {
    private struct ActiveEntry {
        weak var panel: NSPanel?
        let originalIgnoresMouseEvents: Bool
        let originalAlpha: CGFloat
    }

    private struct Placement {
        weak var pill: PillPanel?
        let pinned: NSRect
        let displayed: NSRect
    }

    private let clearance: HUDPointerClearance
    private var placement: Placement?
    var onPillMove: ((NSRect) -> Void)?
    private let workArea: (NSRect) -> NSRect?
    private var activeEntries: [ObjectIdentifier: ActiveEntry] = [:]
    private var bursts: [UUID: [CGPoint]] = [:]
    private let primaryDisplayHeight: () -> CGFloat

    typealias Scheduler = @Sendable (Int, @escaping @MainActor @Sendable () -> Void) -> Void
    private let schedule: Scheduler

    init(
        clearance: HUDPointerClearance = HUDPointerClearance(),
        primaryDisplayHeight: @escaping () -> CGFloat = {
            NSScreen.screens.first?.frame.height ?? CGDisplayBounds(CGMainDisplayID()).height
        },
        workArea: @escaping (NSRect) -> NSRect? = { frame in
            let center = CGPoint(x: frame.midX, y: frame.midY)
            return NSScreen.screens.first { $0.frame.contains(center) }?.visibleFrame
        },
        schedule: @escaping Scheduler = { ms, restore in
            DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(ms), execute: restore)
        }
    ) {
        self.clearance = clearance
        self.primaryDisplayHeight = primaryDisplayHeight
        self.workArea = workArea
        self.schedule = schedule
    }

    /// AppKit work must finish before the first destination check or event.
    /// Use the same main-thread handoff for background and main-actor callers.
    nonisolated static func acquire(
        for points: [CGPoint],
        resolve: @escaping @MainActor @Sendable () -> (HUDPointerPassThroughState, [NSPanel])
    ) throws -> @Sendable () -> Void {
        let apply = {
            try MainActor.assumeIsolated {
                let (state, panels) = resolve()
                return try state.protect(points, visiblePanels: panels)
            }
        }
        return try Thread.isMainThread ? apply() : DispatchQueue.main.sync(execute: apply)
    }

    /// CGEvent.post enqueues input. Allow the trailing up/scroll time to route
    /// even on a busy compositor; this never delays the next action. A burst
    /// has a unique token so an old cleanup cannot restore over a newer click.
    func protect(_ points: [CGPoint], visiblePanels: [NSPanel]) throws -> @Sendable () -> Void {
        let id = begin(forQuartzPoints: points, visiblePanels: visiblePanels)
        // An unusually small display or a path covering every candidate must
        // never cause an invisible live microphone or a falsely successful click.
        do {
            try clearance.validate()
        } catch {
            end(id)
            throw error
        }
        return { [schedule] in
            schedule(120) { self.end(id) }
        }
    }

    func begin(forQuartzPoints points: [CGPoint], visiblePanels: [NSPanel]) -> UUID {
        let id = UUID()
        bursts[id] = points
        for panel in visiblePanels { refresh(panel) }
        return id
    }

    private func overlaps(_ frame: NSRect) -> Bool {
        guard !bursts.isEmpty else { return false }
        let height = primaryDisplayHeight()
        return bursts.values.contains {
            HUDPointerPassThrough.anyPoint($0, overlapsAppKitFrame: frame, primaryDisplayHeight: height)
        }
    }

    /// Prefer a single row below the pinned position. Keep the same clear slot
    /// across nested clicks, even as the first delivery timers expire.
    private func clearFrame(for pill: PillPanel, pinned: NSRect) -> NSRect {
        guard overlaps(pinned), let area = workArea(pinned) else { return pinned }
        if let placement, placement.pill === pill, placement.pinned == pinned,
           area.contains(placement.displayed), !overlaps(placement.displayed) {
            return placement.displayed
        }
        let step = pinned.height + ResponseCardController.gapBelowPill
        let rows = [pinned.minY - step, pinned.minY + step, pinned.minY]
            + stride(from: area.maxY - step, through: area.minY, by: -step)
        let columns = [pinned.minX, area.minX + 12, area.maxX - 12 - pinned.width]
        for y in rows {
            for x in columns {
                let candidate = NSRect(origin: NSPoint(x: x, y: y), size: pinned.size)
                if area.contains(candidate), !overlaps(candidate) { return candidate }
            }
        }
        return pinned
    }

    private func refresh(_ panel: NSPanel) {
        let current = panel.frame
        // A later operator or display change takes precedence over our offset.
        let pinned = placement.flatMap { $0.pill === panel && $0.displayed == current ? $0.pinned : nil }
        layout(panel, at: pinned ?? current)
        if panel is PillPanel, current != panel.frame {
            onPillMove?(panel.frame)
            CATransaction.flush()
        }
    }

    /// Decide against the proposed frame BEFORE exposing it to WindowServer.
    /// Keep the old frame protected until the replacement has been published.
    func layout(_ panel: NSPanel, at proposed: NSRect, display: Bool = true) {
        if let pill = panel as? PillPanel {
            let next = clearFrame(for: pill, pinned: proposed)
            if next == proposed, overlaps(next) { clearance.setBlocked(true) }
            if next != pill.frame { pill.setFrame(next, display: display) }
            let blocked = overlaps(pill.frame)
            clearance.setBlocked(blocked)
            placement = next == proposed && !blocked ? nil : Placement(pill: pill, pinned: proposed, displayed: pill.frame)
            return
        }
        let id = ObjectIdentifier(panel)
        // A streaming card can clamp against the work area's bottom edge and
        // cover the displaced Stop/mic without touching any pointer sample.
        // Keep it transparent until it clears both, regardless of front order.
        let blocked = overlaps(proposed) || placement?.pill?.frame.intersects(proposed) == true
        if blocked, activeEntries[id] == nil {
            activeEntries[id] = ActiveEntry(
                panel: panel,
                originalIgnoresMouseEvents: panel.ignoresMouseEvents,
                originalAlpha: panel.alphaValue
            )
            panel.ignoresMouseEvents = true
            panel.alphaValue = 0
            CATransaction.flush()
        }
        if panel.frame != proposed { panel.setFrame(proposed, display: display) }
        if !blocked, let entry = activeEntries.removeValue(forKey: id) {
            CATransaction.flush()
            panel.alphaValue = entry.originalAlpha
            panel.ignoresMouseEvents = entry.originalIgnoresMouseEvents
        }
    }

    func end(_ id: UUID) {
        guard bursts.removeValue(forKey: id) != nil else { return }
        if let pill = placement?.pill { refresh(pill) }
        else if bursts.isEmpty { clearance.setBlocked(false) }
        for (key, entry) in activeEntries {
            if let panel = entry.panel { refresh(panel) }
            else { activeEntries.removeValue(forKey: key) }
        }
    }

    package var activePanelCountForTesting: Int { activeEntries.count + (placement == nil ? 0 : 1) }
}
