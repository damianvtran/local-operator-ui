import AppKit
import Foundation
import ComputerCore

/// Borderless, clear, nonactivating floating `NSPanel` for the summon/steer pill (`352 × 40`, radius `20`).
///
/// Hard invariants (Native UX Spec §1 & §2):
/// - Built before ordering front.
/// - Key-capable for explicit typing, never main (`canBecomeKey = true`, `canBecomeMain = false`).
/// - Summons on the screen containing `NSEvent.mouseLocation` -> `NSScreen.main` -> first screen.
/// - Pinned until dismissed; re-clamped on work-area change or display removal; NEVER follows pointer mid-task.
/// - `top = min(V.maxY, screen.frame.maxY - screen.safeAreaInsets.top)`; origin `(V.midX - W/2, top - 8 - 40)` aligned to backing pixels.
/// - NEVER created or ordered for `invocation_source == .agentTool`!
public final class PillPanel: NSPanel {
    public override var canBecomeKey: Bool { true }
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
        hasShadow = true
        level = .floating
        isMovable = false
        hidesOnDeactivate = false
        collectionBehavior = [.fullScreenAuxiliary, .moveToActiveSpace]
    }
}

/// Manages the lifecycle and exact screen placement of `PillPanel`.
@MainActor
public final class PillWindowController {
    public static let nominalWidth: CGFloat = 352
    public static let pillHeight: CGFloat = 40
    public static let cornerRadius: CGFloat = 20
    public static let topMargin: CGFloat = 8

    public var onSubmit: ((String) -> Void)?
    public var onToggleMic: (() -> Void)?
    public var onStop: (() -> Void)?
    public var onEscape: (() -> Void)?

    private var panel: PillPanel?
    private var glassSurface: NativeGlassSurfaceView?
    private var rowView: PillRowView?
    private var pinnedScreenID: CGDirectDisplayID?

    private var micState: MicCaptureState = .off
    private var taskState: PillTaskState = .idle
    private var partialSpeech: String?

    public var isVisible: Bool {
        panel?.isVisible ?? false
    }

    public var currentFrame: NSRect? {
        panel?.frame
    }

    public init() {
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleScreenParametersChanged),
            name: NSApplication.didChangeScreenParametersNotification,
            object: nil
        )
        NSWorkspace.shared.notificationCenter.addObserver(
            self,
            selector: #selector(handleAccessibilityDisplayChanged),
            name: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification,
            object: nil
        )
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
        NSWorkspace.shared.notificationCenter.removeObserver(self)
    }

    /// Shows the pill ONLY when `source == .directUI`. Refuses `agent_tool` unconditionally
    /// with ZERO windows created and ZERO focus changes.
    public func show(source: InvocationSource, focusField: Bool) {
        guard source == .directUI else { return }

        let targetScreen = selectSummonScreen()
        let frame = Self.computePillFrame(for: targetScreen)
        pinnedScreenID = Self.displayID(for: targetScreen)

        if panel == nil {
            buildPanel(frame: frame)
        } else {
            panel?.setFrame(frame, display: true)
        }

        rowView?.update(micState: micState, taskState: taskState, partialSpeech: partialSpeech)

        if focusField {
            // Explicit shortcut focuses the field WITHOUT activating the main app.
            panel?.makeKeyAndOrderFront(nil)
            if let field = rowView?.inputField {
                panel?.makeFirstResponder(field)
            }
        } else {
            // Voice event or status update NEVER steals focus.
            panel?.orderFrontRegardless()
        }
    }

    public func hide(source: InvocationSource) {
        guard source == .directUI else { return }
        panel?.orderOut(nil)
        pinnedScreenID = nil
    }

    public func updateState(
        source: InvocationSource,
        micState: MicCaptureState,
        taskState: PillTaskState,
        partialSpeech: String? = nil
    ) {
        guard source == .directUI else { return }
        self.micState = micState
        self.taskState = taskState
        self.partialSpeech = partialSpeech
        rowView?.update(micState: micState, taskState: taskState, partialSpeech: partialSpeech)
    }

    public func clearDraft() {
        rowView?.clearDraftAfterAcceptance()
    }

    /// Pure geometry helper computing exact AppKit frame per Native UX Spec §1:
    /// `V = screen.visibleFrame`, `top = min(V.maxY, screen.frame.maxY - screen.safeAreaInsets.top)`,
    /// `W = min(352, V.width - 24)`, origin `(V.midX - W/2, top - 8 - 40)` aligned to backing pixels.
    public static func computePillFrame(for screen: NSScreen) -> NSRect {
        let v = screen.visibleFrame
        let safeTop = screen.frame.maxY - screen.safeAreaInsets.top
        let top = min(v.maxY, safeTop)
        let w = min(nominalWidth, max(200, v.width - 24))
        let h = pillHeight
        let rawX = v.midX - (w / 2.0)
        let rawY = top - topMargin - h
        let scale = max(1.0, screen.backingScaleFactor)
        let alignedX = round(rawX * scale) / scale
        let alignedY = round(rawY * scale) / scale
        return NSRect(x: alignedX, y: alignedY, width: w, height: h)
    }

    private func buildPanel(frame: NSRect) {
        let p = PillPanel(contentRect: frame)
        let surface = NativeGlassSurfaceView(
            frame: NSRect(origin: .zero, size: frame.size),
            cornerRadius: Self.cornerRadius
        )
        surface.autoresizingMask = [.width, .height]

        let row = PillRowView(frame: NSRect(origin: .zero, size: frame.size))
        row.autoresizingMask = [.width, .height]
        row.onSubmit = { [weak self] text in self?.onSubmit?(text) }
        row.onToggleMic = { [weak self] in self?.onToggleMic?() }
        row.onStop = { [weak self] in self?.onStop?() }
        row.onEscape = { [weak self] in self?.onEscape?() }

        surface.contentHostView.addSubview(row)
        p.contentView = surface

        self.panel = p
        self.glassSurface = surface
        self.rowView = row
    }

    private func selectSummonScreen() -> NSScreen {
        let mouse = NSEvent.mouseLocation
        if let underMouse = NSScreen.screens.first(where: { $0.frame.contains(mouse) }) {
            return underMouse
        }
        return NSScreen.main ?? NSScreen.screens.first!
    }

    @objc private func handleScreenParametersChanged() {
        guard let panel, panel.isVisible else { return }
        let targetScreen: NSScreen
        if let pinnedID = pinnedScreenID,
           let matched = NSScreen.screens.first(where: { Self.displayID(for: $0) == pinnedID })
        {
            targetScreen = matched
        } else {
            targetScreen = NSScreen.main ?? NSScreen.screens.first!
            pinnedScreenID = Self.displayID(for: targetScreen)
        }
        panel.setFrame(Self.computePillFrame(for: targetScreen), display: true)
    }

    @objc private func handleAccessibilityDisplayChanged() {
        glassSurface?.refreshMaterial()
        rowView?.applyState()
    }

    private static func displayID(for screen: NSScreen) -> CGDirectDisplayID? {
        guard let num = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber else {
            return nil
        }
        return CGDirectDisplayID(num.uint32Value)
    }
}
