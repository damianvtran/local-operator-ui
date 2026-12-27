import CoreGraphics
import Foundation

/// Pure, AppKit-free insertion-caret geometry resolver shared between `AccessibilityEngine`
/// and `ComputerCoreTests`.
///
/// Prefers exact insertion-caret bounds (`kAXBoundsForRangeParameterizedAttribute` for
/// `kAXSelectedTextRangeAttribute`) over the enclosing element rect so the typing I-beam
/// lands at the true text caret even inside large multi-line editors (e.g. 800×600).
public enum CursorCaretGeometry {
    /// Resolves the screen-space midpoint `(midX, midY)` for the typing I-beam cursor.
    ///
    /// - Uses `caretBounds` whenever it is valid, finite, non-null, non-negative width, and
    ///   strictly positive height (`width >= 0 && height > 0`, which accepts macOS's standard
    ///   0-width vertical insertion caret rects as well as non-zero selection rects).
    /// - Falls back to `elementBounds` midpoint ONLY when `caretBounds` is `nil` or empty/invalid.
    public static func resolveInsertionPoint(caretBounds: CGRect?, elementBounds: CGRect?) -> CGPoint? {
        if let caret = caretBounds, isValidCaretRect(caret) {
            return CGPoint(x: caret.midX, y: caret.midY)
        }
        if let element = elementBounds, isValidElementRect(element) {
            return CGPoint(x: element.midX, y: element.midY)
        }
        return nil
    }

    public static func isValidCaretRect(_ rect: CGRect) -> Bool {
        guard !rect.isNull, !rect.isInfinite else { return false }
        guard rect.origin.x.isFinite, rect.origin.y.isFinite,
              rect.size.width.isFinite, rect.size.height.isFinite
        else { return false }
        // Native macOS insertion carets commonly report width == 0 (vertical hairline) with height > 0.
        return rect.size.width >= 0 && rect.size.height > 0
    }

    public static func isValidElementRect(_ rect: CGRect) -> Bool {
        guard !rect.isNull, !rect.isInfinite else { return false }
        guard rect.origin.x.isFinite, rect.origin.y.isFinite,
              rect.size.width.isFinite, rect.size.height.isFinite
        else { return false }
        return rect.size.width > 0 && rect.size.height > 0
    }
}

/// Anchor choice for a passive reading cue (reading a window the agent is acting in).
///
/// A read is evidence of where the cursor already is, not a movement: keep the anchor at the
/// cursor's current / last known point whenever that point still anchors inside the target
/// window, and fall back to the point-less anchor (the target window's centre) only when there
/// is no previous point (first show) or the previous point no longer anchors there (window
/// moved, point occluded, or a different window is being read).
package enum CursorReadAnchor {
    package static func resolve(
        previousPoint: CGPoint?,
        anchorAt: (CGPoint) -> CursorAnchor?,
        fallback: () -> CursorAnchor?
    ) -> CursorAnchor? {
        if let previousPoint, let kept = anchorAt(previousPoint) { return kept }
        return fallback()
    }
}

/// The dispatch-time binding travels with the visual receipt, never with
/// authority. A missing window must not silently promote to the desktop.
package enum CursorMount: Equatable, Sendable {
    case desktop
    case desktopPoint(CursorAnchor)
    case window(CursorAnchor)

    package init?(
        scope: CursorScope,
        target: Target?,
        anchor: CursorAnchor?,
        point: CGPoint?,
        allowDesktopFreePoint: Bool = false
    ) {
        if allowDesktopFreePoint && scope == .desktop {
            // Top-level desktop cursor MUST stay visible across display-frame clicks,
            // context menus, sheets, popovers, sandboxed file pickers, Dock/Spotlight,
            // and lease-start positioning without being suppressed by pinned window IDs.
            self = anchor.map(Self.desktopPoint) ?? .desktop
            return
        }
        guard let target, !target.appId.isEmpty, anchor?.point == point else { return nil }
        if let anchor, let id = target.windowId, anchor.window.id != id { return nil }
        if scope == .desktop { self = anchor.map(Self.desktopPoint) ?? .desktop }
        else if let anchor { self = .window(anchor) }
        else { return nil }
    }

    package var window: CursorWindow? {
        if case let .window(anchor) = self { return anchor.window }
        return nil
    }

    package var hasMenuSurface: Bool {
        if case let .desktopPoint(anchor) = self { return anchor.menuSurface != nil }
        return false
    }

    package func lostDesktopPoint(at frame: CursorMotion.Frame, click: CursorClickTarget?,
                                  isVisible: (CursorAnchor) -> Bool) -> Bool {
        guard case let .desktopPoint(anchor) = self else { return false }
        // Desktop travel may cross other apps. Only validate the destination,
        // never reinterpret an in-flight point as the target.
        if let click { return click.lost(at: frame, isVisible: isVisible) }
        return !isVisible(anchor)
    }
}

/// Per-frame visible plane in global Quartz points. Round *in* on the target
/// and *out* on occluders: fractional window edges must never leak a pixel.
package struct CursorExposure: Equatable, Sendable {
    package let bounds: CGRect
    package let covers: [CGRect]
    package let panelOrdered: Bool

    /// Computes the visual clipping plane for the purely visual `AgentCursorOverlay`.
    /// Zero physical clicks pass through `CursorExposure` (click dispatch enforces
    /// system-wide `AXUIElementCopyElementAtPosition` hit-testing in `AccessibilityEngine`).
    ///
    /// When `visibleScreen` (the display's `NSScreen.visibleFrame` in top-left Quartz
    /// coordinates) is provided, macOS 27+ full-display `Dock` / `Notification Centre`
    /// shell canvases are excluded ONLY inside `visibleScreen` so the Dock icon strip and
    /// menu-bar bands remain covered and mask the painted cursor without running AX IPC on
    /// the 60 Hz paint tick.
    package init?(
        anchor: CursorAnchor, windows: [CursorWindow], screen: CGRect,
        visibleScreen: CGRect? = nil,
        ignoringPanel: CGWindowID? = nil, cursorPanels: Set<String> = [], displayBounds: [CGRect] = []
    ) {
        guard let index = windows.firstIndex(of: anchor.window),
              anchor.window.isStandardOrModalLayer || anchor.window.isPopupMenuWindow
        else { return nil }
        let rect = screen.intersection(anchor.window.bounds)
        guard CursorCaretGeometry.isValidElementRect(rect) else { return nil }
        bounds = CGRect(x: ceil(rect.minX), y: ceil(rect.minY), width: floor(rect.maxX) - ceil(rect.minX),
                        height: floor(rect.maxY) - ceil(rect.minY))
        let above = windows[..<index]
        let panel = ignoringPanel.map { String($0) }
        panelOrdered = panel != nil && above.last?.id == panel
        var resolvedCovers: [CGRect] = []
        for window in above {
            // A peer cursor has a large transparent canvas; its own window
            // plane is clipped independently. Keep all other HUD windows opaque.
            if window.id == panel || cursorPanels.contains(window.id) || window.isHardwareCursorSprite { continue }
            let overlap = window.bounds.integral.intersection(rect)
            guard !overlap.isEmpty else { continue }
            if window.isFullDisplayShellCanvas(displayBounds: displayBounds) {
                // Fail closed unless an explicit valid `visibleScreen` (`NSScreen.visibleFrame`
                // in top-left Quartz coords) is provided.
                guard let visibleScreen, CursorCaretGeometry.isValidElementRect(visibleScreen) else {
                    if !resolvedCovers.contains(overlap) { resolvedCovers.append(overlap) }
                    continue
                }
                // Round the excluded visible area *inward* so Dock/menubar cover bands round
                // *outward* and never leak a fractional pixel over system chrome.
                let inwardVisible = CGRect(
                    x: ceil(visibleScreen.minX),
                    y: ceil(visibleScreen.minY),
                    width: floor(visibleScreen.maxX) - ceil(visibleScreen.minX),
                    height: floor(visibleScreen.maxY) - ceil(visibleScreen.minY)
                )
                guard CursorCaretGeometry.isValidElementRect(inwardVisible) else {
                    if !resolvedCovers.contains(overlap) { resolvedCovers.append(overlap) }
                    continue
                }
                for strip in Self.subtract(inwardVisible, from: overlap) {
                    if !resolvedCovers.contains(strip) { resolvedCovers.append(strip) }
                }
                continue
            }
            if !resolvedCovers.contains(overlap) { resolvedCovers.append(overlap) }
        }
        covers = resolvedCovers
        guard CursorCaretGeometry.isValidElementRect(bounds), contains(anchor.point) else { return nil }
    }

    /// Returns the disjoint sub-rectangles of `rect` lying outside `hole` (`rect \ hole`).
    private static func subtract(_ hole: CGRect, from rect: CGRect) -> [CGRect] {
        let cut = rect.intersection(hole)
        guard !cut.isNull, !cut.isEmpty else { return [rect] }
        var strips: [CGRect] = []
        strips.reserveCapacity(4)
        if cut.minY > rect.minY {
            strips.append(CGRect(x: rect.minX, y: rect.minY, width: rect.width, height: cut.minY - rect.minY))
        }
        if rect.maxY > cut.maxY {
            strips.append(CGRect(x: rect.minX, y: cut.maxY, width: rect.width, height: rect.maxY - cut.maxY))
        }
        if cut.minX > rect.minX {
            strips.append(CGRect(x: rect.minX, y: cut.minY, width: cut.minX - rect.minX, height: cut.height))
        }
        if rect.maxX > cut.maxX {
            strips.append(CGRect(x: cut.maxX, y: cut.minY, width: rect.maxX - cut.maxX, height: cut.height))
        }
        return strips
    }

    package func contains(_ point: CGPoint) -> Bool {
        bounds.contains(point) && !covers.contains { $0.contains(point) }
    }

    /// A sheet may split a single window into disconnected exposed panes.
    /// Snap rather than travelling across the covering app or losing a valid
    /// destination click when only the *old* tip was obscured.
    package func allowsTravel(from start: CGPoint, to end: CGPoint) -> Bool {
        let path = CGRect(x: min(start.x, end.x), y: min(start.y, end.y),
                          width: abs(start.x - end.x), height: abs(start.y - end.y))
        return contains(start) && contains(end) && !covers.contains { $0.intersects(path) }
    }

    /// True when `rect` lies wholly inside the exposed plane: inside the target window's
    /// bounds and clear of every window covering it.
    package func fits(_ rect: CGRect) -> Bool {
        bounds.contains(rect) && !covers.contains { $0.intersects(rect) }
    }

    /// Relative to the hotspot. Keep the whole localized badge (and shadow)
    /// in one exposed area or omit it; never leave a fragment over a sibling.
    package func badge(at point: CGPoint, width: CGFloat) -> CGRect? {
        let preferred = CursorBadgeLayout.rect(at: point, in: bounds, width: width)
        guard preferred.width >= min(width, 230) else { return nil }
        for y in [preferred.minY, -preferred.maxY] {
            for x in [preferred.minX, -14 - preferred.width] {
                let candidate = CGRect(origin: CGPoint(x: x, y: y), size: preferred.size)
                if fits(candidate.offsetBy(dx: point.x, dy: point.y).insetBy(dx: -6, dy: -6)) { return candidate }
            }
        }
        return nil
    }

    package func arrow(at point: CGPoint) -> (mirrorX: Bool, mirrorY: Bool) {
        for (x, y) in [(false, false), (true, false), (false, true), (true, true)] {
            if fits(CGRect(x: point.x - (x ? 16 : 0), y: point.y - (y ? 21 : 0), width: 16, height: 21)) {
                return (x, y)
            }
        }
        return (bounds.maxX - point.x < 16, bounds.maxY - point.y < 21)
    }

    /// Apply each subtraction separately: overlapping covers in one even-odd
    /// path would punch *back through* and expose the agent in their overlap.
    package func clip(_ context: CGContext, relativeTo point: CGPoint) {
        let local = bounds.offsetBy(dx: -point.x, dy: -point.y)
        context.clip(to: local)
        for cover in covers {
            context.addRect(local)
            context.addRect(cover.offsetBy(dx: -point.x, dy: -point.y))
            context.clip(using: .evenOdd)
        }
    }
}

/// One absolute-time path for both the panel and its glyph. NSWindow's animator exposes
/// the destination while still travelling, so start the next path at the last painted
/// hotspot instead. Nothing is queued behind this path, including the arrival effect.
///
/// Motion is a cubic Hermite per segment: a smoothstep ease plus a cubic term that carries
/// the velocity the cursor already had when a new target arrived mid-glide (`retargeted`),
/// so a burst of fast actions reads as one continuous gesture instead of a series of eased
/// hops that each stop and re-accelerate from rest. Travel time grows with distance so peak
/// speed stays at `peakSpeed` (about 60 pt per 60 Hz frame) for hops up to 1,200 pt; beyond
/// that `maximumTravel` caps the duration and peak speed grows linearly with distance (a
/// 3,000 pt hop crosses at ~150 pt/frame), so a display-spanning hop still spreads over
/// dozens of frames instead of jumping across the screen in three.
package struct CursorMotion {
    package struct Frame {
        package let point: CGPoint?
        package let mode: CursorMode
        package let progress: CGFloat
        package let animating: Bool
    }

    /// Peak speed a fresh glide may reach, in points per second. A smoothstep eases at
    /// 1.5 × distance / travel, so this sets how quickly a long hop crosses the display.
    package static let peakSpeed: CGFloat = 3600
    /// Floor for a visible hop: under ~7 frames at 60 Hz an ease reads as a jump.
    package static let minimumTravel: TimeInterval = 0.11
    /// Ceiling so a long hop still arrives quickly. It only takes over past
    /// `peakSpeed * maximumTravel / 1.5` = 1,200 pt, where peak speed stops being bounded
    /// by `peakSpeed` and grows linearly with distance.
    package static let maximumTravel: TimeInterval = 0.5
    /// Headroom for a carried velocity so the cubic term can never pass the destination:
    /// the eased path stays monotone along the displacement while
    /// `|velocity| * travel <= maximumCarry * distance` (monotonicity breaks at 3).
    package static let maximumCarry: CGFloat = 2.5

    private let start: CGPoint?
    private let target: CGPoint?
    package private(set) var mode: CursorMode
    private let started: TimeInterval
    private let reduced: Bool
    private let tracking: Bool
    private let entryVelocity: CGPoint
    package private(set) var travel: TimeInterval

    /// Distance-proportional duration with a bounded peak speed.
    package static func travelTime(forDistance distance: CGFloat) -> TimeInterval {
        guard distance > 0 else { return 0 }
        return min(maximumTravel, max(minimumTravel, 1.5 * TimeInterval(distance) / TimeInterval(peakSpeed)))
    }

    /// One display frame at the 60 Hz the panel paints at.
    package static let frameInterval: TimeInterval = 1.0 / 60

    /// How long the input event that announces a glide waits before it fires, given the
    /// travel the panel committed to animate: one frame short of arrival, so the OS event
    /// lands as the cursor reaches its target (and the arrival receipt lands one frame after
    /// the event) instead of following a second, independent pacing curve. A snap commits
    /// no travel and waits nothing.
    package static func preEventWait(forTravel travel: TimeInterval) -> TimeInterval {
        max(0, travel - frameInterval)
    }

    /// Uptime at which the painted path lands, or nil when the motion is a snap that never
    /// glides (no visible start point, Reduce Motion, or a path its plane rejected). The
    /// input path paces its pre-event wait from this committed landing rather than from a
    /// glide it re-derives from last-known state.
    package var landing: TimeInterval? {
        travel > 0 ? started + travel : nil
    }

    /// Keep the glide only while the curve it will paint stays inside the exposed plane.
    /// The Hermite term `v0 * travel * t(1-t)^2` bows the path off the straight segment by
    /// up to `4/27 * |v0| * travel`, and that bow can leave the plane while both endpoints
    /// and the straight box are clear; the panel would then be ordered out mid-hop and the
    /// cursor would pop in at the destination. Check the area the curve really sweeps.
    package mutating func confine(to exposure: CursorExposure) {
        guard travel > 0, let start, let target else { return }
        guard exposure.allowsTravel(from: start, to: target),
              exposure.fits(sweptBounds(from: start, to: target)) else {
            travel = 0
            return
        }
    }

    /// The full area the painted curve covers between `start` and `target`: the per-axis
    /// span of `paintedPoint` over the whole glide. The carried velocity bows the curve off
    /// the straight segment, so an axis-aligned exposure (or occluder) has to be validated
    /// against this span rather than the box of the straight line.
    private func sweptBounds(from start: CGPoint, to target: CGPoint) -> CGRect {
        func span(_ origin: CGFloat, _ delta: CGFloat, _ carry: CGFloat) -> ClosedRange<CGFloat> {
            var lo = min(origin, origin + delta)
            var hi = max(origin, origin + delta)
            // d/dt [s + d(3t^2 - 2t^3) + v*t(1-t)^2] = (1-t) * [6dt + v(1 - 3t)], whose only
            // interior root is t = v / (3v - 6d); the endpoints are the other extrema.
            let slope = 3 * carry - 6 * delta
            guard slope != 0 else { return lo...hi }
            let t = carry / slope
            guard t > 0, t < 1 else { return lo...hi }
            let extreme = origin + delta * (3 * t * t - 2 * t * t * t) + carry * t * (1 - t) * (1 - t)
            lo = min(lo, extreme)
            hi = max(hi, extreme)
            return lo...hi
        }
        let xs = span(start.x, target.x - start.x, entryVelocity.x * CGFloat(travel))
        let ys = span(start.y, target.y - start.y, entryVelocity.y * CGFloat(travel))
        return CGRect(x: xs.lowerBound, y: ys.lowerBound,
                      width: xs.upperBound - xs.lowerBound, height: ys.upperBound - ys.lowerBound)
    }

    package init(from start: CGPoint?, to target: CGPoint?, mode: CursorMode, at now: TimeInterval,
                 reducedMotion: Bool, trackingDrag: Bool = false) {
        self.init(from: start, velocity: .zero, to: target, mode: mode, at: now,
                  reducedMotion: reducedMotion, trackingDrag: trackingDrag)
    }

    /// `velocity` is the cursor's velocity (points per second) at `start`; a fresh show
    /// passes zero so the glide eases in from rest.
    package init(from start: CGPoint?, velocity: CGPoint, to target: CGPoint?, mode: CursorMode, at now: TimeInterval,
                 reducedMotion: Bool, trackingDrag: Bool = false) {
        self.start = start
        self.target = target
        self.mode = mode
        self.started = now
        self.reduced = reducedMotion
        self.tracking = trackingDrag && mode == .dragClosed
        if !reducedMotion, let start, let target, start != target {
            // InputEngine already interpolates drag samples at ~16 ms. Chase them by
            // one frame, not a complete ease-in on every sample. Discrete moves take a
            // distance-proportional glide so a long hop stays trackable and a short hop
            // still lands inside a beat.
            let distance = hypot(start.x - target.x, start.y - target.y)
            travel = tracking ? Self.frameInterval : Self.travelTime(forDistance: distance)
            entryVelocity = tracking ? .zero : Self.bounded(velocity, distance: distance, travel: travel)
        } else {
            travel = 0
            entryVelocity = .zero
        }
    }

    /// Scales a carried velocity so `|v| * travel <= maximumCarry * distance`: the Hermite
    /// term may bend the path but never overshoot along the displacement.
    private static func bounded(_ velocity: CGPoint, distance: CGFloat, travel: TimeInterval) -> CGPoint {
        let swing = hypot(velocity.x, velocity.y) * travel
        let reach = maximumCarry * distance
        guard swing > reach, swing > 0 else { return velocity }
        let scale = reach / swing
        return CGPoint(x: velocity.x * scale, y: velocity.y * scale)
    }

    /// Retargets without stopping the cursor: the new segment starts at the current
    /// interpolated point and carries the current velocity, so an action arriving mid-glide
    /// bends the remaining path instead of cutting it and re-easing from rest.
    package func retargeted(to target: CGPoint?, mode: CursorMode, at now: TimeInterval,
                            reducedMotion: Bool, trackingDrag: Bool = false) -> CursorMotion {
        let elapsed = now - started
        if !reducedMotion, !trackingDrag, travel > 0, elapsed < travel,
           let currentTarget = self.target, let target,
           hypot(target.x - currentTarget.x, target.y - currentTarget.y) < 0.01 {
            // Same destination (a click receipt following its own pointer glide): keep the
            // path's kinematics and arrival time and change only the glyph/arrival effect.
            var continued = self
            continued.mode = mode
            return continued
        }
        return CursorMotion(from: frame(at: now).point, velocity: velocity(at: now), to: target,
                            mode: mode, at: now, reducedMotion: reducedMotion, trackingDrag: trackingDrag)
    }

    /// Velocity of the painted path at `now`, in points per second (zero at rest or landed).
    package func velocity(at now: TimeInterval) -> CGPoint {
        guard let start, let target, travel > 0 else { return .zero }
        let elapsed = now - started
        guard elapsed >= 0, elapsed < travel else { return .zero }
        let t = elapsed / travel
        if tracking {
            return CGPoint(x: (target.x - start.x) / travel, y: (target.y - start.y) / travel)
        }
        // Slopes of the smoothstep h(t) and of the carried-velocity term g(t) = t(1-t)^2.
        let slope = 6 * t * (1 - t) / travel
        let carry = (1 - t) * (1 - 3 * t)
        return CGPoint(x: (target.x - start.x) * slope + entryVelocity.x * carry,
                       y: (target.y - start.y) * slope + entryVelocity.y * carry)
    }

    /// Painted position at normalized progress `t` in 0...1.
    private func paintedPoint(from start: CGPoint, to target: CGPoint, progress t: CGFloat) -> CGPoint {
        if tracking {
            return CGPoint(x: start.x + (target.x - start.x) * t, y: start.y + (target.y - start.y) * t)
        }
        // Cubic Hermite: smoothstep ease plus v0 * travel * t(1-t)^2, which matches
        // the incoming velocity at t=0 and lands with zero slope.
        let ease = t * t * (3 - 2 * t)
        let carry = CGFloat(travel) * t * (1 - t) * (1 - t)
        return CGPoint(x: start.x + (target.x - start.x) * ease + entryVelocity.x * carry,
                       y: start.y + (target.y - start.y) * ease + entryVelocity.y * carry)
    }

    package func frame(at now: TimeInterval) -> Frame {
        let elapsed = max(0, now - started)
        if elapsed < travel, let start, let target {
            let point = paintedPoint(from: start, to: target, progress: CGFloat(elapsed / travel))
            // An expanding ring in transit appears to click an unrelated control.
            let glyph: CursorMode = mode == .click || mode == .doubleClick ? .pointer : mode
            return Frame(point: point, mode: glyph, progress: 0, animating: true)
        }
        let landed = elapsed - travel
        switch mode {
        case .click, .doubleClick:
            let phase = landed / (reduced ? 0.24 : (mode == .click ? 0.34 : 0.46))
            // Keep Reduce Motion static progress (0.36) comfortably past both concentric
            // ripple ring thresholds (0.14 and 0.26) so double- and triple-click stay distinct.
            let progress = reduced && phase < 1 ? 0.36 : min(1, phase)
            return Frame(point: target, mode: mode, progress: progress, animating: phase < 1)
        case .thinking, .typing:
            let phase = landed / (mode == .thinking ? 1.15 : 1.05)
            return Frame(point: target, mode: mode, progress: reduced ? 0 : phase.truncatingRemainder(dividingBy: 1), animating: !reduced)
        default:
            return Frame(point: target, mode: mode, progress: 0, animating: false)
        }
    }
}

/// A discrete action remains a receipt even when represented by a status-only
/// spinner. Only a read waits for it: replacing playback drops the slot outright.
package struct CursorReceipt {
    package typealias ReadCue = @MainActor @Sendable () -> Void
    package let submitted: TimeInterval
    private var readableUntil: TimeInterval { submitted + CursorVisualTail.readableDuration }
    private var pending: ReadCue?
    package var hasPendingRead: Bool { pending != nil }

    package init(at now: TimeInterval) {
        submitted = now
    }

    package mutating func deferRead(_ show: @escaping ReadCue, at now: TimeInterval) -> Bool {
        pending = now < readableUntil ? show : nil
        return hasPendingRead
    }

    package mutating func takeRead(at now: TimeInterval) -> ReadCue? {
        guard now >= readableUntil else { return nil }
        defer { pending = nil }
        return pending
    }
}

/// Retain only public fallback text and the exact window/point established at
/// dispatch. Never carry an AX element, an input callback or a lease into a frame.
package struct CursorClickTarget: Sendable {
    private let anchor: CursorAnchor
    package let status: String

    package init(anchor: CursorAnchor, status: String) {
        self.anchor = anchor
        self.status = status
    }

    package func lost(at frame: CursorMotion.Frame, isVisible: (CursorAnchor) -> Bool) -> Bool {
        // In transit the arrow is intentionally between windows. Check on the
        // first actual click frame and every subsequent paint, including tails.
        guard frame.mode == .click || frame.mode == .doubleClick else { return false }
        return frame.point != anchor.point || !isVisible(anchor)
    }
}

/// Normal release is a *visual receipt*, not more time on the input lease. Long-running
/// actions have already been legible; avoid replaying them or restarting their pulse.
package struct CursorVisualTail {
    package static let readableDuration: TimeInterval = 1.5
    package static let fadeDuration: TimeInterval = 0.12
    package let released: TimeInterval
    private let fadeAt: TimeInterval

    package init(submitted: TimeInterval? = nil, released: TimeInterval) {
        self.released = released
        fadeAt = submitted.map { max(released, $0 + Self.readableDuration) } ?? released
    }

    // A catch-all HID query would count releaseAllHeldInputs() posting synthetic
    // key-up and mouse-up events just after finishNormally(), erasing the tail.
    // Passive physical `.mouseMoved` is intentionally excluded too: with our
    // non-hijacking dual cursor, the user moves their own mouse freely without
    // disrupting the agent, so passive pointer motion must not erase visible
    // receipts or reading cues (only active clicks, drags, scrolls, or keys do).
    private static let interruptions: [CGEventType] = [
        .leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel, .keyDown,
        .leftMouseDragged, .rightMouseDragged, .otherMouseDragged,
    ]

    package static func idleDuration(sinceLastEvent: (CGEventType) -> TimeInterval) -> TimeInterval {
        interruptions.reduce(.infinity) { min($0, sinceLastEvent($1)) }
    }

    package static func interrupted(since start: TimeInterval, at now: TimeInterval, idle: TimeInterval) -> Bool {
        !(idle >= now - start)
    }

    package func opacity(at now: TimeInterval, idle: TimeInterval, reducedMotion: Bool) -> CGFloat {
        // During this short tail the lease's physical event monitor is already disarmed.
        // Any newer HID input dismisses it, even before the first queued frame paints.
        guard !Self.interrupted(since: released, at: now, idle: idle) else { return 0 }
        if now < fadeAt { return 1 }
        return reducedMotion ? 0 : max(0, 1 - (now - fadeAt) / Self.fadeDuration)
    }
}

/// Label geometry is relative to the hotspot in Quartz's top-left coordinate space.
/// Slide the badge along the screen edge rather than moving the action target or
/// switching sides by an entire label width. Reserve room for the vector and shadow.
package enum CursorBadgeLayout {
    package static func rect(at point: CGPoint?, in screen: CGRect, width: CGFloat) -> CGRect {
        let inset: CGFloat = 6
        let size = CGSize(width: min(width, 230, max(0, screen.width - 2 * inset)), height: 22)
        guard let point else {
            return CGRect(x: -size.width / 2, y: 0, width: size.width, height: size.height)
        }
        let x = min(max(point.x + 14, screen.minX + inset), screen.maxX - inset - size.width)
        let below = point.y + 22 + size.height + inset <= screen.maxY
        return CGRect(x: x - point.x, y: below ? 22 : -22 - size.height, width: size.width, height: size.height)
    }
}

/// Thread-safe generation-gated state coordinator for `AgentCursorOverlay`.
///
/// Why this lives in `ComputerCore`:
/// `hide()` / `hideImmediately()` can fire synchronously from an explicit stop (`⌘.`, HUD Stop)
/// or `LeaseManager` revocation while an earlier `present(...)` closure is still queued on
/// `DispatchQueue.main`. Incrementing `stateGeneration` synchronously under lock inside BOTH
/// `beginPresentation(...)` and `beginImmediateHide()` — and checking `expectedGen == stateGeneration`
/// when the dispatched block executes — guarantees a stale queued presentation NEVER resurrects
/// the cursor after human yield or lease release.
public final class CursorOverlayStateGate: @unchecked Sendable {
    public struct Snapshot: Equatable, Sendable {
        public let visible: Bool
        public let mode: CursorMode
        public let cgPoint: CGPoint?
        public let label: String?

        public init(visible: Bool, mode: CursorMode, cgPoint: CGPoint?, label: String?) {
            self.visible = visible
            self.mode = mode
            self.cgPoint = cgPoint
            self.label = label
        }
    }

    public struct PresentationTransition: Sendable {
        public let snapshot: Snapshot
        public let generation: UInt64
        public let wasVisible: Bool
        public let previousPoint: CGPoint?
        public let effectivePoint: CGPoint?
        public let rapidStreamUpdate: Bool
    }

    public typealias Dispatcher = @Sendable (@escaping @Sendable () -> Void) -> Void

    private let lock = NSLock()
    private var stateGeneration: UInt64 = 0
    private var currentMode: CursorMode = .hidden
    private var currentVisible: Bool = false
    private var currentCGPoint: CGPoint?
    private var currentLabel: String?
    private var lastUpdateUptime: TimeInterval = 0
    private var glideLanding: TimeInterval?

    public init() {}

    public var generation: UInt64 {
        lock.withLock { stateGeneration }
    }

    public var snapshot: Snapshot {
        lock.withLock {
            Snapshot(
                visible: currentVisible,
                mode: currentMode,
                cgPoint: currentCGPoint,
                label: currentLabel
            )
        }
    }

    public var lastPoint: CGPoint? {
        lock.withLock { currentCGPoint }
    }

    /// Uptime at which the glide the newest presentation committed lands, or nil when the
    /// cursor snapped instead of gliding. The panel records the motion it really paints
    /// (after exposure confinement); the input path waits until one frame before this, so
    /// the OS event lands with the cursor and an event that announces a snap waits nothing.
    public var committedGlideLanding: TimeInterval? {
        lock.withLock { glideLanding }
    }

    /// Records the landing the panel committed to for `generation`; a late paint from a
    /// superseded presentation can never lend its landing to the newer one.
    package func recordGlideLanding(_ landing: TimeInterval?, generation: UInt64) {
        lock.withLock {
            guard stateGeneration == generation else { return }
            glideLanding = landing
        }
    }

    public func isCurrentGeneration(_ expectedGen: UInt64) -> Bool {
        lock.withLock { stateGeneration == expectedGen }
    }

    /// Synchronously advances `stateGeneration` and records a presentation (or graceful hide) transition.
    ///
    /// If `leaseCheck` is provided and returns `false` under lock, the update is discarded without
    /// modifying visible state or advancing the generation past an already-executed hide.
    public func beginPresentation(
        mode: CursorMode,
        cgPoint: CGPoint?,
        label: String?,
        now: TimeInterval = ProcessInfo.processInfo.systemUptime,
        onlyIfVisible: Bool = false,
        unanchored: Bool = false,
        expectedGeneration: UInt64? = nil,
        suppress: Bool = false,
        leaseCheck: (@Sendable () -> Bool)? = nil
    ) -> PresentationTransition? {
        lock.withLock {
            // A concurrent interruption between a visibility read and a thinking transition
            // must not turn that transition into a fresh, unguarded presentation.
            if let expectedGeneration, stateGeneration != expectedGeneration { return nil }
            if onlyIfVisible && !currentVisible { return nil }
            if mode != .hidden, let leaseCheck, !leaseCheck() {
                return nil
            }
            stateGeneration &+= 1
            let gen = stateGeneration
            glideLanding = nil
            let prevVis = currentVisible
            let prevPt = currentCGPoint
            let dt = now - lastUpdateUptime
            lastUpdateUptime = now

            if mode == .hidden || suppress {
                // An unbound app cue must atomically invalidate any old
                // point, but only after generation and lease checks succeed.
                if suppress { currentCGPoint = nil }
                currentMode = .hidden
                currentVisible = false
                currentLabel = nil
                let snap = Snapshot(visible: false, mode: .hidden, cgPoint: currentCGPoint, label: nil)
                return PresentationTransition(
                    snapshot: snap,
                    generation: gen,
                    wasVisible: prevVis,
                    previousPoint: prevPt,
                    effectivePoint: prevPt,
                    rapidStreamUpdate: false
                )
            }

            // A status chip is deliberately *not* a pointer at the last known location.
            let resolved = unanchored ? nil : (cgPoint ?? prevPt)
            currentMode = mode
            currentVisible = true
            currentCGPoint = resolved
            // Switching glyphs while awaiting a result doesn't replace the public intent.
            currentLabel = mode == .thinking ? (label ?? currentLabel) : label
            let snap = Snapshot(visible: true, mode: mode, cgPoint: resolved, label: currentLabel)
            return PresentationTransition(
                snapshot: snap,
                generation: gen,
                wasVisible: prevVis,
                previousPoint: prevPt,
                effectivePoint: resolved,
                rapidStreamUpdate: dt < 0.035
            )
        }
    }

    /// Retire the logical state immediately, including any queued lease-bound presentation.
    /// Return only timing and a generation for the already painted receipt; no
    /// guard, lease, or input callback. Duplicate releases cannot extend the tail.
    public func finishNormally() -> (generation: UInt64, submitted: TimeInterval)? {
        lock.withLock {
            guard currentVisible else { return nil }
            stateGeneration &+= 1
            glideLanding = nil
            currentVisible = false
            currentMode = .hidden
            currentLabel = nil
            return (stateGeneration, lastUpdateUptime)
        }
    }

    /// Synchronously advances `stateGeneration` and clears visible state so any earlier queued
    /// presentation is discarded before touching AppKit.
    @discardableResult
    public func beginImmediateHide() -> UInt64 {
        lock.withLock {
            stateGeneration &+= 1
            glideLanding = nil
            currentCGPoint = nil
            currentMode = .hidden
            currentVisible = false
            currentLabel = nil
            return stateGeneration
        }
    }

    /// A lost target cannot seed the next glide. Keep this receipt's generation
    /// and timing, and never turn a released tail back into logical visibility.
    package func dropAnchor(ifCurrent generation: UInt64, status: String) -> Bool {
        lock.withLock {
            guard stateGeneration == generation else { return false }
            currentCGPoint = nil
            if currentVisible {
                currentMode = .thinking
                currentLabel = status
            }
            return true
        }
    }

    /// An unleased read or a released tail may still have a ticket outstanding.
    /// Cancel it on physical input, never a new action that won the race.
    package func interrupt(ifCurrent generation: UInt64) -> Bool {
        lock.withLock {
            guard stateGeneration == generation else { return false }
            stateGeneration &+= 1
            glideLanding = nil
            currentCGPoint = nil
            currentMode = .hidden
            currentVisible = false
            currentLabel = nil
            return true
        }
    }

    /// Expires the cursor state ONLY if `expectedGen` is still the latest generation.
    /// Returns the newly bumped hide generation if expiry took effect, or `nil` if superseded.
    public func expireIfCurrentGeneration(_ expectedGen: UInt64) -> UInt64? {
        lock.withLock {
            guard stateGeneration == expectedGen, currentMode != .hidden else {
                return nil
            }
            stateGeneration &+= 1
            glideLanding = nil
            currentMode = .hidden
            currentVisible = false
            currentLabel = nil
            return stateGeneration
        }
    }

    /// Returns the existing point ONLY when the cursor is currently visible (never pops up when hidden).
    public func visiblePointForThinking() -> CGPoint? {
        lock.withLock {
            guard currentVisible, currentMode != .hidden else { return nil }
            return currentCGPoint
        }
    }

    /// Dispatches `work` via `dispatcher` and executes it ONLY if `expectedGen` is STILL current
    /// (and `leaseCheck`, if supplied, still holds) at execution time.
    public func dispatchGated(
        expectedGen: UInt64,
        via dispatcher: Dispatcher,
        leaseCheck: (@Sendable () -> Bool)? = nil,
        work: @escaping @Sendable () -> Void
    ) {
        dispatcher { [weak self] in
            guard let self else { return }
            guard self.isCurrentGeneration(expectedGen) else { return }
            if let leaseCheck, !leaseCheck() { return }
            work()
        }
    }
}

/// Enforces lease-bound cursor emission so actions (including post-drag `.pointer` completion)
/// NEVER resurrect the agent cursor after the owning lease is interrupted, expired, or released.
public enum LeaseBoundCursorEmitter {
    /// Validates `lease` against `leaseManager` right before emitting a cursor update and supplies
    /// a side-effect-free `leaseGuard` closure for re-checking on the main presentation queue.
    @discardableResult
    public static func emitIfLeaseValid(
        leaseManager: LeaseManager,
        lease: LeaseInfo,
        requiredMode: LeaseMode = .input,
        emit: (_ leaseGuard: @escaping @Sendable () -> Bool) -> Void
    ) -> Bool {
        guard (try? leaseManager.validate(
            leaseId: lease.leaseId,
            sessionId: lease.sessionId,
            requiredMode: requiredMode
        )) != nil else {
            return false
        }
        let leaseId = lease.leaseId
        let sessionId = lease.sessionId
        emit {
            leaseManager.isLeaseCurrentlyValid(
                leaseId: leaseId,
                sessionId: sessionId,
                requiredMode: requiredMode
            )
        }
        return true
    }
}
