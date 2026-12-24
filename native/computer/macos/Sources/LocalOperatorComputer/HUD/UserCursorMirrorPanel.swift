import AppKit
import CoreGraphics
import Foundation
import ComputerCore

/// Lightweight, click-through, non-activating `NSPanel` mirroring the operator's standard macOS
/// arrow cursor while a brief synthetic pointer burst temporarily hides the single OS hardware
/// cursor sprite.
///
/// Hard invariants:
/// - `ignoresMouseEvents = true`: NEVER intercepts physical clicks, scrolls, or AX hit-testing.
/// - `canBecomeKey = false`, `canBecomeMain = false`: NEVER steals focus or activates the daemon.
/// - `sharingType = .none`: NEVER contaminates vision screenshots or HFR capture streams.
/// - Registered in `AgentCursorPanel.visibleIDs` so `CursorExposure` never treats it as an occluder.
public final class UserCursorMirrorPanel: NSPanel {
    private static let panels = NSHashTable<UserCursorMirrorPanel>.weakObjects()

    static var visibleIDs: Set<String> {
        Set(panels.allObjects.compactMap { $0.isVisible ? String($0.windowNumber) : nil })
    }

    public override var canBecomeKey: Bool { false }
    public override var canBecomeMain: Bool { false }

    // Click-through cursor mirror must never answer Accessibility hit-testing or shadow
    // underlying Notification Centre banners, Dock strips, or target application controls.
    public override func isAccessibilityElement() -> Bool { false }
    public override func accessibilityHitTest(_ point: NSPoint) -> Any? { nil }

    public override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect {
        frameRect
    }

    public init(contentRect: NSRect) {
        super.init(
            contentRect: contentRect,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        ignoresMouseEvents = true
        Self.panels.add(self)
        // Sit above popup menus and the agent cursor overlay, matching the OS hardware cursor plane.
        level = NSWindow.Level(
            rawValue: max(Int(CGWindowLevelForKey(.popUpMenuWindow)) + 20, NSWindow.Level.screenSaver.rawValue + 1)
        )
        isMovable = false
        animationBehavior = .none
        hidesOnDeactivate = false
        isReleasedWhenClosed = false
        sharingType = .none
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle, .stationary]
    }
}

private final class UserCursorMirrorView: NSView {
    override var isFlipped: Bool { true }

    var cursorImage: NSImage = NSCursor.arrow.image {
        didSet { needsDisplay = true }
    }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = false
        setAccessibilityElement(false)
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        wantsLayer = false
        setAccessibilityElement(false)
    }

    override func draw(_ dirtyRect: NSRect) {
        cursorImage.draw(
            in: bounds,
            from: .zero,
            operation: .sourceOver,
            fraction: 1.0,
            respectFlipped: true,
            hints: nil
        )
    }
}

/// MainActor-only contract for managing the user cursor mirror panel (injectable in unit tests
/// to verify generation-guarded `show`/`move`/`hide` and main-thread `close`/deallocation without
/// touching live AppKit panels).
@MainActor
package protocol UserCursorMirrorManaging: AnyObject {
    func show(at cgPoint: CGPoint)
    func move(to cgPoint: CGPoint)
    func hide()
    func close()
}

/// MainActor-only controller lazily allocating and moving `UserCursorMirrorPanel`.
@MainActor
final class UserCursorMirrorController: UserCursorMirrorManaging {
    private var panel: UserCursorMirrorPanel?
    private var view: UserCursorMirrorView?

    func show(at cgPoint: CGPoint) {
        guard NSApp != nil, cgPoint.x.isFinite, cgPoint.y.isFinite else { return }
        let arrow = NSCursor.arrow
        let image = arrow.image
        let size = image.size
        guard size.width > 0, size.height > 0 else { return }
        let hotspot = arrow.hotSpot
        let primaryHeight = NSScreen.screens.first?.frame.height ?? CGDisplayBounds(CGMainDisplayID()).height
        let origin = AgentCursorOverlay.panelOrigin(
            forCGPoint: cgPoint,
            primaryDisplayHeight: primaryHeight,
            panelSize: size,
            hotspot: hotspot
        )
        let (panel, view) = ensurePanel(frame: NSRect(origin: origin, size: size), image: image)
        view.cursorImage = image
        if panel.frame.size != size {
            panel.setFrame(NSRect(origin: origin, size: size), display: true)
            view.frame = NSRect(origin: .zero, size: size)
        } else if panel.frame.origin != origin {
            panel.setFrameOrigin(origin)
        }
        if !panel.isVisible {
            panel.orderFrontRegardless()
        }
    }

    func move(to cgPoint: CGPoint) {
        guard NSApp != nil, let panel, panel.isVisible, cgPoint.x.isFinite, cgPoint.y.isFinite else { return }
        let arrow = NSCursor.arrow
        let size = arrow.image.size
        guard size.width > 0, size.height > 0 else { return }
        let primaryHeight = NSScreen.screens.first?.frame.height ?? CGDisplayBounds(CGMainDisplayID()).height
        let origin = AgentCursorOverlay.panelOrigin(
            forCGPoint: cgPoint,
            primaryDisplayHeight: primaryHeight,
            panelSize: size,
            hotspot: arrow.hotSpot
        )
        if panel.frame.origin != origin {
            panel.setFrameOrigin(origin)
        }
    }

    func hide() {
        panel?.orderOut(nil)
    }

    func close() {
        panel?.orderOut(nil)
        panel?.close()
        panel = nil
        view = nil
    }

    private func ensurePanel(frame: NSRect, image: NSImage) -> (UserCursorMirrorPanel, UserCursorMirrorView) {
        if let panel, let view {
            return (panel, view)
        }
        let newPanel = UserCursorMirrorPanel(contentRect: frame)
        let newView = UserCursorMirrorView(frame: NSRect(origin: .zero, size: frame.size))
        newView.cursorImage = image
        newPanel.contentView = newView
        self.panel = newPanel
        self.view = newView
        return (newPanel, newView)
    }
}
