import AppKit
import Foundation

/// A SwiftPM executable's bundle URL is a build directory. Asking Finder for
/// its icon puts a folder on the tile and confirmation. Load the same artwork
/// as the packaged app, independently of the URL placed on the pasteboard.
@MainActor
enum ComputerAppIcon {
    static let assetURL: URL? = {
        let bundle = Bundle.main
        if bundle.bundleURL.pathExtension == "app" {
            // Packaged builds must never search the checkout or working directory.
            return bundle.resourceURL?.appendingPathComponent("icon.icns")
        }
        #if DEBUG
        // #filePath also supports a developer's out-of-tree SwiftPM scratch directory.
        var directory = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        #else
        // A bare release executable may render fixtures directly from .build/.
        guard CommandLine.arguments.contains("--render-qa-snapshots") || CommandLine.arguments.contains("--verify-pill-editing"),
              var directory = bundle.executableURL?.deletingLastPathComponent() else { return nil }
        #endif
        while directory.path != "/" {
            if directory.path.hasSuffix("/native/computer/macos"),
               FileManager.default.fileExists(atPath: directory.appendingPathComponent("Package.swift").path) {
                return directory.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
                    .appendingPathComponent("build/icon.icns")
            }
            directory.deleteLastPathComponent()
        }
        return nil
    }()
    static let image = assetURL.flatMap { NSImage(contentsOf: $0) }
}

/// Draggable app bundle tile (`272 × 64`, radius `12`, primary wash `6%`, pressed `10%`)
/// implementing clean-room AppKit `NSDraggingSource` per Native UX Spec §3:
/// - Writes `Bundle.main.bundleURL as NSURL` (`file://` URL of staged `Local Operator Computer.app`),
///   NEVER the Electron parent app or icon image alone.
/// - Press darkens wash to 10%; drag lifts a 44 pt icon preview centered under pointer with native
///   shadow; source dims to 55%; copy semantics ONLY (`.copy`), never move!
/// - Outside/rejected drop notifies `onDropRejected` so the panel can suggest checking the list.
/// - Keyboard alternative: Enter/Space reveals the exact `.app` bundle in Finder (`onRevealInFinder`).
public final class DraggableApplicationView: NSView, NSDraggingSource {
    public static let tileWidth: CGFloat = 272
    public static let tileHeight: CGFloat = 64
    public static let cornerRadius: CGFloat = 12
    public static let inset: CGFloat = 12
    public static let iconSize: CGFloat = 40
    public static let dragPreviewIconSize: CGFloat = 44
    public static let iconTextGap: CGFloat = 12

    public override var isFlipped: Bool { true }
    public override var acceptsFirstResponder: Bool { isEnabled }

    public var onDropRejected: (() -> Void)?
    public var onRevealInFinder: (() -> Void)?

    public var isEnabled: Bool = true {
        didSet {
            alphaValue = isEnabled ? 1.0 : 0.45
            needsDisplay = true
        }
    }

    private var isPressed = false
    private var isDragging = false
    private var mouseDownLocation: NSPoint?
    let stagedAppURL = Bundle.main.bundleURL
    let appIcon = ComputerAppIcon.image

    public override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        observeComputerAccent()
        setAccessibilityElement(true)
        setAccessibilityRole(.button)
        setAccessibilityLabel(L10n.t("perm.drag.a11y_label"))
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        wantsLayer = true
        observeComputerAccent()
    }

    public override func draw(_ dirtyRect: NSRect) {
        let tokens = HUDPalette.tokens(for: effectiveAppearance)

        // Tile background wash: 6% primary at rest, 10% on press.
        let bgPath = NSBezierPath(roundedRect: bounds, xRadius: Self.cornerRadius, yRadius: Self.cornerRadius)
        (isPressed ? tokens.tilePressedWash : tokens.tileWash).setFill()
        bgPath.fill()

        // Keyboard focus ring in live color.
        if window?.firstResponder === self {
            let ring = NSBezierPath(
                roundedRect: bounds.insetBy(dx: 1.5, dy: 1.5),
                xRadius: Self.cornerRadius - 1.5,
                yRadius: Self.cornerRadius - 1.5
            )
            ring.lineWidth = 2.0
            tokens.liveInk.setStroke()
            ring.stroke()
        }

        // Source dims to 55% while dragging.
        let contentAlpha: CGFloat = isDragging ? 0.55 : 1.0
        let isRTL = (userInterfaceLayoutDirection == .rightToLeft)

        // Staged app icon 40×40 at leading inset (12, 12) in LTR, mirrored in RTL.
        let iconX = isRTL ? (bounds.width - Self.inset - Self.iconSize) : Self.inset
        let iconRect = NSRect(x: iconX, y: Self.inset, width: Self.iconSize, height: Self.iconSize)
        appIcon?.draw(
            in: iconRect,
            from: .zero,
            operation: .sourceOver,
            fraction: contentAlpha,
            respectFlipped: true,
            hints: [.interpolation: NSImageInterpolation.high]
        )

        // Text stack: leading side after icon + 12pt gap (x=64 in LTR, x=12 in RTL), width = 196.
        let textW = max(100, bounds.width - Self.inset * 2 - Self.iconSize - Self.iconTextGap)
        let textX = isRTL ? Self.inset : (Self.inset + Self.iconSize + Self.iconTextGap)

        let para = NSMutableParagraphStyle()
        para.alignment = isRTL ? .right : .left
        para.baseWritingDirection = isRTL ? .rightToLeft : .leftToRight
        para.lineBreakMode = .byTruncatingTail

        let titleAttrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 13, weight: .semibold),
            .foregroundColor: tokens.primaryInk.withAlphaComponent(contentAlpha),
            .paragraphStyle: para,
        ]
        let subtitleAttrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 13, weight: .regular),
            .foregroundColor: tokens.hintInk.withAlphaComponent(contentAlpha),
            .paragraphStyle: para,
        ]

        // 13 semibold app name (16pt height), 4pt gap, 13 regular drag subtitle (16pt height)
        // Centered vertically in 64pt tile: (64 - 36)/2 = 14pt from top.
        let titleRect = NSRect(x: textX, y: 14, width: textW, height: 16)
        let subRect = NSRect(x: textX, y: 34, width: textW, height: 16)
        (L10n.t("perm.drag.app_name") as NSString).draw(in: titleRect, withAttributes: titleAttrs)
        (L10n.t("perm.drag.subtitle") as NSString).draw(in: subRect, withAttributes: subtitleAttrs)
    }

    // MARK: - Pointer & Drag Initiation

    public override func mouseDown(with event: NSEvent) {
        guard isEnabled else { return }
        isPressed = true
        mouseDownLocation = convert(event.locationInWindow, from: nil)
        needsDisplay = true
    }

    public override func mouseDragged(with event: NSEvent) {
        guard isEnabled, !isDragging else { return }
        let current = convert(event.locationInWindow, from: nil)
        if let start = mouseDownLocation, hypot(current.x - start.x, current.y - start.y) < 3.0 {
            return
        }

        // Clean-room AppKit NSDraggingSource writing the staged .app bundle file:// URL.
        let draggingItem = NSDraggingItem(pasteboardWriter: stagedAppURL as NSURL)
        let previewImage = renderDragPreviewIcon()
        // Include the outer shadow padding, so the artwork itself stays 44 pt.
        let dragOrigin = NSPoint(x: current.x - previewImage.size.width / 2, y: current.y - previewImage.size.height / 2)
        draggingItem.setDraggingFrame(
            NSRect(origin: dragOrigin, size: previewImage.size),
            contents: previewImage
        )

        isDragging = true
        isPressed = false
        needsDisplay = true

        let session = beginDraggingSession(with: [draggingItem], event: event, source: self)
        session.animatesToStartingPositionsOnCancelOrFail = true
    }

    public override func mouseUp(with event: NSEvent) {
        isPressed = false
        mouseDownLocation = nil
        needsDisplay = true
    }

    // MARK: - Keyboard Fallback (Enter reveals .app in Finder — never require drag)

    public override func keyDown(with event: NSEvent) {
        guard isEnabled else {
            super.keyDown(with: event)
            return
        }
        // Return (36), Keypad Enter (76), or Space (49)
        if event.keyCode == 36 || event.keyCode == 76 || event.keyCode == 49 {
            onRevealInFinder?()
            return
        }
        super.keyDown(with: event)
    }

    // MARK: - NSDraggingSource (Copy semantics ONLY, never move!)

    public func draggingSession(
        _ session: NSDraggingSession,
        sourceOperationMaskFor context: NSDraggingContext
    ) -> NSDragOperation {
        return .copy
    }

    public func draggingSession(
        _ session: NSDraggingSession,
        endedAt screenPoint: NSPoint,
        operation: NSDragOperation
    ) {
        isDragging = false
        isPressed = false
        needsDisplay = true

        // Some Settings panes have no manual add/remove controls.
        // Note: even a successful drop is NOT treated as a grant (only preflight polling confirms grant).
        if operation.isEmpty {
            onDropRejected?()
        }
    }

    func renderDragPreviewIcon() -> NSImage {
        let size = Self.dragPreviewIconSize
        let padding: CGFloat = 8
        let total = size + padding * 2
        let img = NSImage(size: NSSize(width: total, height: total))
        img.lockFocus()
        defer { img.unlockFocus() }
        let shadow = NSShadow()
        shadow.shadowColor = NSColor.black.withAlphaComponent(0.32)
        shadow.shadowOffset = NSSize(width: 0, height: -2)
        shadow.shadowBlurRadius = 6
        shadow.set()
        appIcon?.draw(
            in: NSRect(x: padding, y: padding, width: size, height: size),
            from: .zero,
            operation: .sourceOver,
            fraction: 1.0
        )
        return img
    }
}
