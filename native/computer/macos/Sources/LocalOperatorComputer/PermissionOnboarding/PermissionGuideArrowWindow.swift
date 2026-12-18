import AppKit
import Foundation

/// Clear, click-through, non-key, accessibility-hidden directional guide arrow (`16×16`)
/// centered in the `24 pt` gap between `SystemSettingsAccessoryWindow` and System Settings.
///
/// Behavior per Native UX Spec §3:
/// - Points from the drag tile toward the System Settings content list (`left`, `right`, `up`, `down`).
/// - Nudges `2 pt` toward Settings and back once (`180 ms` each way); completely static under Reduce Motion.
/// - Hidden immediately on grant, modal sheet, undock, or Microphone step.
public final class PermissionGuideArrowPanel: NSPanel {
    public override var canBecomeKey: Bool { false }
    public override var canBecomeMain: Bool { false }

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
        level = .floating
        hidesOnDeactivate = false
        collectionBehavior = [.fullScreenAuxiliary, .moveToActiveSpace]
        setAccessibilityElement(false)
    }
}

public final class PermissionGuideArrowView: NSView {
    private var direction: ArrowDirection = .left

    public override init(frame: NSRect) {
        super.init(frame: frame)
        observeComputerAccent()
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        observeComputerAccent()
    }

    public func configure(direction: ArrowDirection) {
        self.direction = direction
        needsDisplay = true
    }

    public override func draw(_ dirtyRect: NSRect) {
        let tokens = HUDPalette.tokens(for: effectiveAppearance)
        let symbolName: String
        switch direction {
        case .left: symbolName = "arrow.left"
        case .right: symbolName = "arrow.right"
        case .up: symbolName = "arrow.up"
        case .down: symbolName = "arrow.down"
        }

        let config = NSImage.SymbolConfiguration(pointSize: 13, weight: .semibold)
        guard let base = NSImage(systemSymbolName: symbolName, accessibilityDescription: nil)?
            .withSymbolConfiguration(config)
        else { return }

        // The gap is transparent. A contrasting keyline keeps the arrow legible
        // even when the desktop behind it is exactly the selected colour.
        let edge = base.withSymbolConfiguration(.init(paletteColors: [tokens.solidGround]))
        let tinted = base.withSymbolConfiguration(.init(paletteColors: [tokens.liveInk]))

        let drawRect = NSRect(
            x: round((bounds.width - base.size.width) / 2.0),
            y: round((bounds.height - base.size.height) / 2.0),
            width: base.size.width,
            height: base.size.height
        )
        for (x, y) in [(1, 0), (-1, 0), (0, 1), (0, -1)] {
            edge?.draw(in: drawRect.offsetBy(dx: CGFloat(x), dy: CGFloat(y)))
        }
        tinted?.draw(in: drawRect)
    }
}

@MainActor
public final class PermissionGuideArrowController {
    private var panel: PermissionGuideArrowPanel?
    private var arrowView: PermissionGuideArrowView?
    private var hasNudgedForCurrentDirection = false
    private var currentDirection: ArrowDirection?

    public init() {}

    public func show(frame: NSRect, direction: ArrowDirection) {
        if panel == nil {
            let p = PermissionGuideArrowPanel(contentRect: frame)
            let v = PermissionGuideArrowView(frame: NSRect(origin: .zero, size: frame.size))
            v.autoresizingMask = [.width, .height]
            p.contentView = v
            panel = p
            arrowView = v
        } else {
            panel?.setFrame(frame, display: true)
        }

        arrowView?.configure(direction: direction)
        panel?.orderFrontRegardless()

        if currentDirection != direction {
            currentDirection = direction
            hasNudgedForCurrentDirection = false
        }
        if !hasNudgedForCurrentDirection {
            hasNudgedForCurrentDirection = true
            performSingleNudge(baseFrame: frame, direction: direction)
        }
    }

    public func hide() {
        panel?.orderOut(nil)
        hasNudgedForCurrentDirection = false
        currentDirection = nil
    }

    /// Nudges 2 pt toward Settings and back once, 180 ms each way; static under Reduce Motion.
    private func performSingleNudge(baseFrame: NSRect, direction: ArrowDirection) {
        guard !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else { return }
        guard let panel else { return }

        let dx: CGFloat
        let dy: CGFloat
        switch direction {
        case .left: (dx, dy) = (-2, 0)
        case .right: (dx, dy) = (2, 0)
        case .up: (dx, dy) = (0, 2)
        case .down: (dx, dy) = (0, -2)
        }

        let nudged = baseFrame.offsetBy(dx: dx, dy: dy)
        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = 0.18
            ctx.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            panel.animator().setFrame(nudged, display: true)
        }, completionHandler: { [weak panel] in
            Task { @MainActor in
                guard let panel, panel.isVisible else { return }
                NSAnimationContext.runAnimationGroup { ctx in
                    ctx.duration = 0.18
                    ctx.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
                    panel.animator().setFrame(baseFrame, display: true)
                }
            }
        })
    }
}
