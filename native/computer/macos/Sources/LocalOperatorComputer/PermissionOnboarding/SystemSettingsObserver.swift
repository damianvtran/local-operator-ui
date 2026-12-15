import AppKit
import CoreGraphics
import Foundation

/// Docking edge computed between `SystemSettingsAccessoryWindow` and `com.apple.systempreferences`.
public enum DockPlacement: Equatable, Sendable {
    case right(panelFrame: NSRect, arrowFrame: NSRect)
    case left(panelFrame: NSRect, arrowFrame: NSRect)
    case below(panelFrame: NSRect, arrowFrame: NSRect)
    case above(panelFrame: NSRect, arrowFrame: NSRect)
    case detached(panelFrame: NSRect)
    case suspended
}

public enum ArrowDirection: Sendable {
    case left
    case right
    case up
    case down
}

/// Tracks the frontmost `com.apple.systempreferences` window using `CGWindowListCopyWindowInfo`
/// (bounds metadata ONLY — requires ZERO Accessibility or Screen Recording access!).
///
/// Converts Quartz top-left coordinates to AppKit bottom-left coordinates ONCE and
/// computes exact placement matching Native UX Spec §3:
/// - Panel size: `304 × panelHeight` (default `244`), gap `24 pt`, aligned to Settings top + `56 pt` downward.
/// - Preferred edge: right (needs `340 pt` = `24 gap + 304 width + 12 margin`), else mirror left,
///   else below, else above, else detachable centered setup panel with no arrow.
/// - Suspends docking when System Settings is hidden, minimized, or another app (not Settings or self) takes over.
@MainActor
public final class SystemSettingsObserver {
    public static let settingsBundleIDs: Set<String> = [
        "com.apple.systempreferences",
        "com.apple.SystemSettings",
    ]

    public static let panelWidth: CGFloat = 304
    public static let dockGap: CGFloat = 24
    public static let topOffset: CGFloat = 56
    public static let screenInset: CGFloat = 12
    public static let requiredHorizontalSpace: CGFloat = 340 // 24 gap + 304 panel + 12 inset
    public static let arrowSize: CGFloat = 16

    public var onPlacementChanged: ((DockPlacement) -> Void)?
    public var onScreenParametersChanged: (() -> Void)?

    nonisolated(unsafe) private var timer: Timer?
    private var panelHeight: CGFloat = 244
    private var lastPlacement: DockPlacement?

    public init() {
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleScreenParametersChanged),
            name: NSApplication.didChangeScreenParametersNotification,
            object: nil
        )
    }

    deinit {
        timer?.invalidate()
        NotificationCenter.default.removeObserver(self)
    }

    @objc private func handleScreenParametersChanged() {
        lastPlacement = nil
        onScreenParametersChanged?()
        if timer != nil {
            pollOnce()
        }
    }

    public func start(panelHeight: CGFloat = 244) {
        self.panelHeight = panelHeight
        timer?.invalidate()
        pollOnce()
        timer = Timer.scheduledTimer(withTimeInterval: 1.0 / 30.0, repeats: true) { [weak self] _ in
            Task { @MainActor in
                self?.pollOnce()
            }
        }
    }

    public func updatePanelHeight(_ height: CGFloat) {
        panelHeight = height
        pollOnce()
    }

    public func stop() {
        timer?.invalidate()
        timer = nil
        lastPlacement = nil
    }

    public func pollOnce() {
        let placement = computeCurrentPlacement(panelHeight: panelHeight)
        if placement != lastPlacement {
            lastPlacement = placement
            onPlacementChanged?(placement)
        }
    }

    public func computeCurrentPlacement(panelHeight: CGFloat) -> DockPlacement {
        // Find running System Settings app.
        guard let settingsApp = NSWorkspace.shared.runningApplications.first(where: {
            guard let bid = $0.bundleIdentifier else { return false }
            return Self.settingsBundleIDs.contains(bid)
        }) else {
            return detachedFallback(panelHeight: panelHeight)
        }

        // Suspend docking if hidden or another unrelated app took focus.
        if settingsApp.isHidden {
            return .suspended
        }
        if let frontmost = NSWorkspace.shared.frontmostApplication,
           let frontBid = frontmost.bundleIdentifier
        {
            let selfBid = Bundle.main.bundleIdentifier ?? "com.local-operator.computer"
            if !Self.settingsBundleIDs.contains(frontBid) && frontBid != selfBid {
                return .suspended
            }
        }

        guard let settingsRectAppKit = frontSettingsWindowFrame(pid: settingsApp.processIdentifier) else {
            // Minimized or bounds metadata unavailable -> detach gracefully rather than requesting capture.
            return detachedFallback(panelHeight: panelHeight)
        }

        let targetScreen = Self.screenWithGreatestIntersection(for: settingsRectAppKit)
            ?? NSScreen.main
            ?? NSScreen.screens.first!
        return Self.computePlacement(
            settingsFrame: settingsRectAppKit,
            visibleFrame: targetScreen.visibleFrame,
            panelHeight: panelHeight,
            backingScale: targetScreen.backingScaleFactor
        )
    }

    /// Pure geometry helper computing exact dock placement per Native UX Spec §3.
    public static func computePlacement(
        settingsFrame: NSRect,
        visibleFrame: NSRect,
        panelHeight: CGFloat,
        backingScale: CGFloat = 2.0
    ) -> DockPlacement {
        let safe = visibleFrame.insetBy(dx: screenInset, dy: screenInset)
        let w = panelWidth
        let h = panelHeight

        func align(_ val: CGFloat) -> CGFloat {
            let s = max(1.0, backingScale)
            return round(val * s) / s
        }

        func clampY(_ proposedY: CGFloat) -> CGFloat {
            let minY = safe.minY
            let maxY = max(minY, safe.maxY - h)
            return align(min(max(proposedY, minY), maxY))
        }

        func clampX(_ proposedX: CGFloat) -> CGFloat {
            let minX = safe.minX
            let maxX = max(minX, safe.maxX - w)
            return align(min(max(proposedX, minX), maxX))
        }

        // Desired Y: aligned to Settings window top + 56 pt downward (AppKit origin is bottom-left).
        let desiredY = settingsFrame.maxY - topOffset - h
        let clampedY = clampY(desiredY)

        // Tile vertical midpoint in AppKit coordinates (tile is at y=96..160 from top of panel -> center at 128 from top).
        let tileCenterY = clampedY + h - 128.0

        // 1. Right of Settings (nearer the content list), requires 340 pt to the right edge of visibleFrame.
        if visibleFrame.maxX - settingsFrame.maxX >= requiredHorizontalSpace {
            let panelX = align(settingsFrame.maxX + dockGap)
            let panelFrame = NSRect(x: panelX, y: clampedY, width: w, height: h)
            let arrowX = align(settingsFrame.maxX + (dockGap - arrowSize) / 2.0)
            let arrowY = align(tileCenterY - arrowSize / 2.0)
            let arrowFrame = NSRect(x: arrowX, y: arrowY, width: arrowSize, height: arrowSize)
            return .right(panelFrame: panelFrame, arrowFrame: arrowFrame)
        }

        // 2. Mirror left if right lacks 340 pt.
        if settingsFrame.minX - visibleFrame.minX >= requiredHorizontalSpace {
            let panelX = align(settingsFrame.minX - dockGap - w)
            let panelFrame = NSRect(x: panelX, y: clampedY, width: w, height: h)
            let arrowX = align(settingsFrame.minX - dockGap + (dockGap - arrowSize) / 2.0)
            let arrowY = align(tileCenterY - arrowSize / 2.0)
            let arrowFrame = NSRect(x: arrowX, y: arrowY, width: arrowSize, height: arrowSize)
            return .left(panelFrame: panelFrame, arrowFrame: arrowFrame)
        }

        // 3. Try below at same 24 pt gap.
        let requiredVerticalSpace = dockGap + h + screenInset
        if settingsFrame.minY - visibleFrame.minY >= requiredVerticalSpace {
            let panelX = clampX(settingsFrame.midX - w / 2.0)
            let panelY = align(settingsFrame.minY - dockGap - h)
            let panelFrame = NSRect(x: panelX, y: panelY, width: w, height: h)
            let arrowX = align(panelFrame.midX - arrowSize / 2.0)
            let arrowY = align(panelFrame.maxY + (dockGap - arrowSize) / 2.0)
            let arrowFrame = NSRect(x: arrowX, y: arrowY, width: arrowSize, height: arrowSize)
            return .below(panelFrame: panelFrame, arrowFrame: arrowFrame)
        }

        // 4. Try above at same 24 pt gap.
        if visibleFrame.maxY - settingsFrame.maxY >= requiredVerticalSpace {
            let panelX = clampX(settingsFrame.midX - w / 2.0)
            let panelY = align(settingsFrame.maxY + dockGap)
            let panelFrame = NSRect(x: panelX, y: panelY, width: w, height: h)
            let arrowX = align(panelFrame.midX - arrowSize / 2.0)
            let arrowY = align(settingsFrame.maxY + (dockGap - arrowSize) / 2.0)
            let arrowFrame = NSRect(x: arrowX, y: arrowY, width: arrowSize, height: arrowSize)
            return .above(panelFrame: panelFrame, arrowFrame: arrowFrame)
        }

        // 5. Neither fits at full 24 pt gap: pick a detached, movable edge/corner frame
        //    that minimizes overlap with System Settings (cleanly outside on 1280×900 displays)
        //    rather than sitting centered on top of the Privacy list.
        let desiredCornerY = clampY(settingsFrame.maxY - topOffset - h)
        let candidates: [NSRect] = [
            // Edge-tucked right/left with compact 8 pt gap (preferred if zero/minimal overlap)
            NSRect(x: clampX(settingsFrame.maxX + 8), y: desiredCornerY, width: w, height: h),
            NSRect(x: clampX(settingsFrame.minX - 8 - w), y: desiredCornerY, width: w, height: h),
            // Explicit four safe-area corners
            NSRect(x: align(safe.maxX - w), y: align(safe.maxY - h), width: w, height: h),
            NSRect(x: align(safe.maxX - w), y: align(safe.minY), width: w, height: h),
            NSRect(x: align(safe.minX), y: align(safe.maxY - h), width: w, height: h),
            NSRect(x: align(safe.minX), y: align(safe.minY), width: w, height: h),
        ]

        var bestFrame = candidates[2]
        var bestOverlap = CGFloat.greatestFiniteMagnitude
        for candidate in candidates {
            let inter = candidate.intersection(settingsFrame)
            let area = inter.isNull ? 0 : (inter.width * inter.height)
            if area < bestOverlap {
                bestOverlap = area
                bestFrame = candidate
                if area == 0 {
                    break
                }
            }
        }
        return .detached(panelFrame: bestFrame)
    }

    /// Computes a clean standalone screen-corner/centered placement when System Settings
    /// docking is intentionally inactive (e.g., initial Microphone native prompt).
    public static func computeStandalonePlacement(
        panelHeight: CGFloat,
        screen: NSScreen? = nil
    ) -> NSRect {
        let targetScreen = screen ?? NSScreen.main ?? NSScreen.screens.first!
        let safe = targetScreen.visibleFrame.insetBy(dx: Self.screenInset, dy: Self.screenInset)
        let scale = max(1.0, targetScreen.backingScaleFactor)
        let x = round((safe.midX - Self.panelWidth / 2.0) * scale) / scale
        let y = round((safe.midY - panelHeight / 2.0) * scale) / scale
        return NSRect(x: x, y: y, width: Self.panelWidth, height: panelHeight)
    }

    private func detachedFallback(panelHeight: CGFloat) -> DockPlacement {
        .detached(panelFrame: Self.computeStandalonePlacement(panelHeight: panelHeight))
    }

    /// Reads the frontmost normal-layer window of System Settings via `CGWindowListCopyWindowInfo`
    /// and converts Quartz top-left coordinates to AppKit bottom-left coordinates ONCE.
    private func frontSettingsWindowFrame(pid: pid_t) -> NSRect? {
        guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
            as? [[String: Any]]
        else { return nil }

        let primaryHeight = CGDisplayBounds(CGMainDisplayID()).height
        for info in list {
            guard let ownerPID = info[kCGWindowOwnerPID as String] as? pid_t, ownerPID == pid else { continue }
            let layer = (info[kCGWindowLayer as String] as? Int) ?? 0
            guard layer == 0 else { continue }
            guard let dict = info[kCGWindowBounds as String] as? NSDictionary,
                  let quartzRect = CGRect(dictionaryRepresentation: dict),
                  quartzRect.width >= 200, quartzRect.height >= 150
            else { continue }

            // Single Quartz -> AppKit Y-flip conversion.
            let appKitY = primaryHeight - quartzRect.origin.y - quartzRect.size.height
            return NSRect(x: quartzRect.origin.x, y: appKitY, width: quartzRect.width, height: quartzRect.height)
        }
        return nil
    }

    private static func screenWithGreatestIntersection(for rect: NSRect) -> NSScreen? {
        var best: NSScreen?
        var bestArea: CGFloat = -1
        for screen in NSScreen.screens {
            let inter = screen.frame.intersection(rect)
            let area = inter.isNull ? 0 : (inter.width * inter.height)
            if area > bestArea {
                bestArea = area
                best = screen
            }
        }
        return best
    }
}
