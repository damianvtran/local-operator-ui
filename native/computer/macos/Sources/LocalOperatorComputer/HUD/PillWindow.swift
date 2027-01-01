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
/// - Present on every Space, including other apps' full-screen Spaces, so a Pill summoned on
///   one Space stays overhead after the operator swipes to another (see `overlayCollectionBehavior`).
public final class PillPanel: NSPanel {
    /// Space policy shared by the Pill and the Response Card: the overlay is visible on every
    /// Space — including other apps' full-screen Spaces — wherever it is placed, without
    /// borrowing key focus or joining window cycling.
    ///
    /// `.moveToActiveSpace` only relocates a window at order-front time. A Pill summoned on the
    /// desktop was therefore stranded there while the Response Card, ordered front after the
    /// switch, stayed overhead: the operator could neither see nor stop/mute the Pill in a
    /// full-screen Chrome Space. `.canJoinAllSpaces` keeps the window in every desktop Space,
    /// `.fullScreenAuxiliary` lets it show with full-screen windows, and macOS 13+'
    /// `.canJoinAllApplications` lets it join another app's full-screen set (Apple's documented
    /// behavior for floating windows and system overlays). `.ignoresCycle`/`.stationary` keep it
    /// out of Cmd-` ordering and Mission Control shuffling.
    public static let overlayCollectionBehavior: NSWindow.CollectionBehavior = [
        .canJoinAllSpaces,
        .fullScreenAuxiliary,
        .canJoinAllApplications,
        .ignoresCycle,
        .stationary,
    ]

    public override var canBecomeKey: Bool { true }
    public override var canBecomeMain: Bool { false }

    public var onEscape: (() -> Void)?

    public override func sendEvent(_ event: NSEvent) {
        guard !HUDPointerPassThrough.isAgentPointer(event) else { return }
        super.sendEvent(event)
    }

    public override func accessibilityHitTest(_ point: NSPoint) -> Any? {
        // A system-wide AX probe can re-enter this method off-main if
        // WindowServer still sees a panel that has just become transparent.
        guard Thread.isMainThread, !MainActor.assumeIsolated({ ignoresMouseEvents }) else { return nil }
        return super.accessibilityHitTest(point)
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
        // Also exclude the interactive HUD on legacy capture paths. ScreenCaptureKit
        // uses the companion process exclusion in ScreenCaptureEngine.
        sharingType = .none
        hasShadow = true
        level = .floating
        isMovable = false
        hidesOnDeactivate = false
        collectionBehavior = Self.overlayCollectionBehavior
    }

    public override func cancelOperation(_ sender: Any?) {
        onEscape?()
    }

    public override func keyDown(with event: NSEvent) {
        if event.keyCode == 53 {
            onEscape?()
            return
        }
        super.keyDown(with: event)
    }
}

/// Presentation mode for the floating summon/steer pill surface (zero extra windows).
/// - `.hidden`: ordered out (hard privacy invariant: never listening while hidden).
/// - `.full`: `352 × 40`, radius `20`, full input row.
/// - `.compactMic`: `40 × 40`, radius `20`, centered at exact midpoint of full pill, showing only
///   the `32 × 32` mic button at `(4, 4)` for always-on listening or 1-click mute/unmute.
public enum PillPresentationMode: Equatable, Sendable {
    case hidden
    case full
    case compactMic
}

/// Manages the lifecycle and exact screen placement of `PillPanel`.
@MainActor
public final class PillWindowController {
    public static let nominalWidth: CGFloat = 352
    public static let pillHeight: CGFloat = 40
    public static let compactSize: CGFloat = 40
    public static let cornerRadius: CGFloat = 20
    public static let topMargin: CGFloat = 8

    public var onSubmit: ((String) -> Void)?
    public var onDraftEdited: (() -> Void)?
    public var onToggleMic: (() -> Void)?
    public var onStop: (() -> Void)?
    public var onEscape: (() -> Void)?
    public var onExpandFromCompact: (() -> Void)?
    public var onDismissFromCompact: (() -> Void)?
    public var onFrameChanged: ((NSRect) -> Void)?

    private var panel: PillPanel?
    var hud = HUDPointerPassThroughState()
    private var glassSurface: NativeGlassSurfaceView?
    private var rowView: PillRowView?
    private var levelProvider: (() -> Float)?
    private var pinnedScreenID: CGDirectDisplayID?

    public private(set) var presentationMode: PillPresentationMode = .hidden
    private var micState: MicCaptureState = .off
    private var taskState: PillTaskState = .idle
    private var partialSpeech: String?
    private var retryDismissal: Task<Void, Never>?
    private var liveCue: PillLiveCue? {
        didSet {
            retryDismissal?.cancel()
            retryDismissal = nil
        }
    }

    public var isVisible: Bool {
        presentationMode != .hidden && (panel?.isVisible ?? false)
    }

    public var currentFrame: NSRect? {
        panel?.frame
    }

    package var panelForPassThrough: NSPanel? {
        panel
    }

    public var inputField: PillTextField? {
        rowView?.inputField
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

    /// Pre-warms `L10n`, `BrandMotifView`, and constructs `PillPanel` offscreen without ordering
    /// front so even the very first hotkey press opens in `<15ms`. Only invoked when hotkey is enabled.
    public func prewarmOffscreen() {
        L10n.prewarm()
        BrandMotifView.prewarm()
        guard panel == nil else { return }
        guard let screen = NSScreen.main ?? NSScreen.screens.first else { return }
        let frame = Self.computePillFrame(for: screen)
        buildPanel(frame: frame)
        panel?.orderOut(nil)
    }

    /// Shows the pill ONLY when `source == .directUI`. Refuses `agent_tool` unconditionally
    /// with ZERO windows created and ZERO focus changes.
    public func show(source: InvocationSource, focusField: Bool) {
        setPresentationMode(.full, source: source, focusField: focusField)
    }

    /// A resumed voice shortcut must still own Escape. Ordering a passive voice
    /// update front isn't enough: this is an explicit user summon, not a cue.
    func presentFromShortcut(typing: Bool) -> Bool {
        setPresentationMode(.full, source: .directUI, focusField: true)
        if !typing { resignEmptyInputFocusForVoice() }
        return isVisible
    }

    public func setLevelProvider(_ provider: (() -> Float)?) {
        self.levelProvider = provider
        rowView?.waveformView.levelProvider = provider
    }

    public func setWaveformPreview(
        level: CGFloat?,
        phase: CGFloat? = nil,
        reducedMotion: Bool? = nil,
        processing: Bool? = nil,
        phaseSeconds: Double? = nil
    ) {
        rowView?.waveformView.setPreview(
            level: level,
            phase: phase,
            reducedMotion: reducedMotion,
            processing: processing,
            phaseSeconds: phaseSeconds
        )
    }

    public func resignEmptyInputFocusForVoice() {
        rowView?.resignEmptyInputFocusForVoice()
    }

    /// Transitions the single `PillPanel` between `.hidden`, `.full` (`352×40`), and `.compactMic`
    /// (`40×40` centered on the full pill's exact midpoint). Instant geometry swap (Reduce Motion clean).
    public func setPresentationMode(
        _ mode: PillPresentationMode,
        source: InvocationSource,
        focusField: Bool = false
    ) {
        guard source == .directUI else { return }

        if mode == .hidden {
            presentationMode = .hidden
            rowView?.stopWaveformAnimation()
            panel?.orderOut(nil)
            // The panel is cached across summons; end editing before removing the old draft
            // so AppKit cannot commit the field editor's previous contents on the next show.
            panel?.makeFirstResponder(nil)
            rowView?.clearDraftAfterAcceptance()
            rowView?.setFinalizedUserLine(nil)
            updateState(source: source, micState: .off, taskState: .idle)
            pinnedScreenID = nil
            return
        }

        let targetScreen = resolvePinnedOrSummonScreen()
        let fullFrame = Self.computePillFrame(for: targetScreen)
        pinnedScreenID = Self.displayID(for: targetScreen)

        let targetFrame: NSRect
        if mode == .compactMic {
            targetFrame = Self.computeCompactMicFrame(
                from: fullFrame,
                backingScale: max(1.0, targetScreen.backingScaleFactor)
            )
        } else {
            targetFrame = fullFrame
        }

        if panel == nil {
            buildPanel(frame: targetFrame)
        }
        if let panel { hud.layout(panel, at: targetFrame) }
        presentationMode = mode
        rowView?.setCompactMicMode(mode == .compactMic)
        rowView?.update(micState: micState, taskState: taskState, partialSpeech: partialSpeech, liveCue: liveCue)
        onFrameChanged?(panel?.frame ?? targetFrame)

        let shouldFocus = focusField && !(
            (micState == .listening || micState == .speechDetected)
                && (rowView?.currentDraft().isEmpty ?? true)
        )
        if mode == .full && shouldFocus {
            // Explicit shortcut focuses the field WITHOUT activating the main app.
            panel?.makeKeyAndOrderFront(nil)
            if let field = rowView?.inputField {
                panel?.makeFirstResponder(field)
            }
        } else {
            // Compact mic, voice event, or status update NEVER steals focus.
            panel?.orderFrontRegardless()
        }
        // Re-sync display link AFTER ordering front so `window.isVisible` is already true.
        rowView?.waveformView.syncDisplayLinkState()
    }

    public func hide(source: InvocationSource) {
        setPresentationMode(.hidden, source: source, focusField: false)
    }

    public func setFinalizedUserLine(source: InvocationSource, _ line: String?) {
        guard source == .directUI else { return }
        rowView?.setFinalizedUserLine(line)
    }

    public func updateState(
        source: InvocationSource,
        micState: MicCaptureState,
        taskState: PillTaskState,
        partialSpeech: String? = nil
    ) {
        guard source == .directUI else { return }
        let enteringVoice = (self.micState == .off || self.micState == .muted || self.micState == .starting)
            && (micState == .listening || micState == .speechDetected)
        self.micState = micState
        self.taskState = taskState
        self.partialSpeech = partialSpeech
        // A check belongs to one utterance. An admitted request retires it even though
        // the microphone remains open, including after the working state settles.
        // Preserve `.verifying` while `.speechDetected` so follow-up speech blends live
        // RMS on top of the processing waveform; `.retry`/`.reconnecting` still clear on speech.
        let micOpen = (micState == .listening || micState == .speechDetected)
        if taskState.isWorking || !(liveCue == .verifying ? micOpen : micState == .listening) {
            liveCue = nil
        }
        if enteringVoice {
            rowView?.resignEmptyInputFocusForVoice()
        }
        rowView?.update(micState: micState, taskState: taskState, partialSpeech: partialSpeech, liveCue: liveCue)
    }

    /// A possible follow-up must not replace the answer card, focus the field,
    /// or leave the listening waveform hidden. A new cue or mic-off cancels expiry.
    @discardableResult
    func showFollowUpRetry(for duration: Duration = .seconds(3)) -> Task<Void, Never> {
        setLiveCue(source: .directUI, .retry)
        let dismissal = Task { @MainActor [weak self] in
            do { try await Task.sleep(for: duration) } catch { return }
            guard !Task.isCancelled, self?.liveCue == .retry else { return }
            self?.setLiveCue(source: .directUI, nil)
        }
        retryDismissal = dismissal
        return dismissal
    }

    /// Sets or clears the Voice Lock live cue without touching mic or task state.
    public func setLiveCue(source: InvocationSource, _ cue: PillLiveCue?) {
        guard source == .directUI else { return }
        // Stored while the Pill still shows speech too: the speech-ended state push and this call
        // hop to the main actor separately, and the cue must survive either order.
        liveCue = micState == .off || micState == .muted || micState == .starting || taskState.isWorking ? nil : cue
        rowView?.update(micState: micState, taskState: taskState, partialSpeech: partialSpeech, liveCue: liveCue)
    }

    public func setSendingDraft(_ sending: Bool) {
        rowView?.setSendingDraft(sending)
    }

    public func clearDraft() {
        rowView?.clearDraftAfterAcceptance()
    }

    public func restoreDraft(_ draft: String, focusField: Bool = true) {
        rowView?.restoreDraftAfterRejection(draft)
        if focusField, let field = rowView?.inputField {
            panel?.makeFirstResponder(field)
        }
    }

    /// Pure geometry helper computing the `40×40` compact mic frame centered on `fullFrame`'s
    /// exact horizontal midpoint (`fullFrame.midX - 20`), aligned to backing pixels.
    public static func computeCompactMicFrame(from fullFrame: NSRect, backingScale: CGFloat = 2.0) -> NSRect {
        let size = compactSize
        let scale = max(1.0, backingScale)
        let rawX = fullFrame.midX - (size / 2.0)
        let alignedX = round(rawX * scale) / scale
        return NSRect(x: alignedX, y: fullFrame.origin.y, width: size, height: size)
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
        Self.ensureStandardEditMenuInstalled()
        let p = PillPanel(contentRect: frame)
        p.onEscape = { [weak self] in self?.onEscape?() }
        let surface = NativeGlassSurfaceView(
            frame: NSRect(origin: .zero, size: frame.size),
            cornerRadius: Self.cornerRadius
        )
        surface.autoresizingMask = [.width, .height]

        let row = PillRowView(frame: NSRect(origin: .zero, size: frame.size))
        row.autoresizingMask = [.width, .height]
        row.waveformView.levelProvider = levelProvider
        row.onSubmit = { [weak self] text in self?.onSubmit?(text) }
        row.onDraftEdited = { [weak self] in self?.onDraftEdited?() }
        row.onToggleMic = { [weak self] in self?.onToggleMic?() }
        row.onStop = { [weak self] in self?.onStop?() }
        row.onEscape = { [weak self] in self?.onEscape?() }
        row.onExpandFromCompact = { [weak self] in self?.onExpandFromCompact?() }
        row.onDismissFromCompact = { [weak self] in self?.onDismissFromCompact?() }

        surface.contentHostView.addSubview(row)
        p.contentView = surface

        self.panel = p
        self.glassSurface = surface
        self.rowView = row
    }

    /// Installs a minimal Edit menu once so AppKit's field editor natively supports
    /// `⌘C`, `⌘V`, `⌘X`, `⌘A`, `⌘Z`, and `⇧⌘Z` in this `LSUIElement` `.accessory` app.
    private static func ensureStandardEditMenuInstalled() {
        guard NSApp.mainMenu == nil else { return }
        let mainMenu = NSMenu()
        let editMenuItem = NSMenuItem()
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        let redo = NSMenuItem(title: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        redo.keyEquivalentModifierMask = [.command, .shift]
        editMenu.addItem(redo)
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSResponder.selectAll(_:)), keyEquivalent: "a")
        editMenuItem.submenu = editMenu
        mainMenu.addItem(editMenuItem)
        NSApp.mainMenu = mainMenu
    }

    private func resolvePinnedOrSummonScreen() -> NSScreen {
        if presentationMode != .hidden,
           let pinnedID = pinnedScreenID,
           let matched = NSScreen.screens.first(where: { Self.displayID(for: $0) == pinnedID })
        {
            return matched
        }
        return selectSummonScreen()
    }

    private func selectSummonScreen() -> NSScreen {
        let mouse = NSEvent.mouseLocation
        if let underMouse = NSScreen.screens.first(where: { $0.frame.contains(mouse) }) {
            return underMouse
        }
        return NSScreen.main ?? NSScreen.screens.first!
    }

    @objc private func handleScreenParametersChanged() {
        guard let panel else { return }
        let targetScreen: NSScreen
        if let pinnedID = pinnedScreenID,
           let matched = NSScreen.screens.first(where: { Self.displayID(for: $0) == pinnedID })
        {
            targetScreen = matched
        } else {
            targetScreen = NSScreen.main ?? NSScreen.screens.first!
            pinnedScreenID = Self.displayID(for: targetScreen)
        }
        let fullFrame = Self.computePillFrame(for: targetScreen)
        let updatedFrame = (presentationMode == .compactMic)
            ? Self.computeCompactMicFrame(from: fullFrame, backingScale: max(1.0, targetScreen.backingScaleFactor))
            : fullFrame
        hud.layout(panel, at: updatedFrame, display: panel.isVisible)
        if panel.isVisible {
            onFrameChanged?(panel.frame)
        }
    }

    @objc private func handleAccessibilityDisplayChanged() {
        glassSurface?.refreshMaterial()
        rowView?.refreshAccessibilityMotion()
    }

    private static func displayID(for screen: NSScreen) -> CGDirectDisplayID? {
        guard let num = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber else {
            return nil
        }
        return CGDirectDisplayID(num.uint32Value)
    }
}
