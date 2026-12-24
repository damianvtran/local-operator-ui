import AppKit
import CoreGraphics
import Foundation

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
}

/// MainActor-isolated reference-counted coordinator that temporarily toggles
/// `panel.ignoresMouseEvents = true` ONLY on visible HUD panels overlapped by a synthetic pointer
/// burst, keeping the HUD visually visible (zero flicker) and deterministically restoring each
/// panel's original `ignoresMouseEvents` value when the burst completes or cancels.
@MainActor
public final class HUDPointerPassThroughState {
    private struct ActiveEntry {
        weak var panel: NSPanel?
        let originalIgnoresMouseEvents: Bool
        var depth: Int
    }

    private var activeEntries: [ObjectIdentifier: ActiveEntry] = [:]

    public init() {}

    /// Temporarily marks every visible panel in `panels` whose frame overlaps at least one point
    /// in `quartzPoints` as `ignoresMouseEvents = true`. Returns the acquired panel identifiers
    /// (empty if none overlapped) so `end(ids:)` restores them cleanly.
    public func begin(
        forQuartzPoints quartzPoints: [CGPoint],
        panels: [NSPanel],
        primaryDisplayHeight: CGFloat
    ) -> [ObjectIdentifier] {
        guard !quartzPoints.isEmpty, !panels.isEmpty else { return [] }
        var acquired: [ObjectIdentifier] = []
        for panel in panels {
            guard panel.isVisible else { continue }
            guard HUDPointerPassThrough.anyPoint(
                quartzPoints,
                overlapsAppKitFrame: panel.frame,
                primaryDisplayHeight: primaryDisplayHeight
            ) else {
                continue
            }
            let id = ObjectIdentifier(panel)
            if var existing = activeEntries[id] {
                existing.depth += 1
                activeEntries[id] = existing
            } else {
                activeEntries[id] = ActiveEntry(
                    panel: panel,
                    originalIgnoresMouseEvents: panel.ignoresMouseEvents,
                    depth: 1
                )
                if !panel.ignoresMouseEvents {
                    panel.ignoresMouseEvents = true
                }
            }
            acquired.append(id)
        }
        return acquired
    }

    /// Releases previously acquired panel pass-through tokens, restoring each panel's original
    /// `ignoresMouseEvents` flag once its active reference depth reaches zero.
    public func end(ids: [ObjectIdentifier]) {
        for id in ids {
            guard var entry = activeEntries[id] else { continue }
            entry.depth -= 1
            if entry.depth <= 0 {
                activeEntries.removeValue(forKey: id)
                if let panel = entry.panel {
                    panel.ignoresMouseEvents = entry.originalIgnoresMouseEvents
                }
            } else {
                activeEntries[id] = entry
            }
        }
    }

    package var activePanelCountForTesting: Int {
        activeEntries.count
    }
}
