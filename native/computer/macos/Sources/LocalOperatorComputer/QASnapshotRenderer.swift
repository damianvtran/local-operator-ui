import AppKit
import Carbon
import Foundation
import ComputerCore

/// Deterministic offscreen PNG snapshot renderer (`--render-qa-snapshots <dir>`)
/// for Wave 1 visual QA without creating visible windows or stealing focus.
///
/// Renders actual AppKit views (`PillRowView`, `ResponseCardContentView`,
/// `SystemSettingsAccessoryContentView`, `PermissionGuideArrowView`) at 2× Retina scale
/// over controlled dark, light, and busy backdrops so contrast, pixel geometry,
/// brand motif masking, and layout alignment can be inspected directly.
@MainActor
public final class QASnapshotRenderer {
    public struct RenderedArtifact: Codable, Sendable {
        public let filename: String
        public let logicalWidth: Int
        public let logicalHeight: Int
        public let pixelWidth: Int
        public let pixelHeight: Int
        public let scale: Int
        public let description: String
    }

    public static func renderAll(to outputDir: URL) throws -> [RenderedArtifact] {
        try FileManager.default.createDirectory(at: outputDir, withIntermediateDirectories: true)
        var artifacts: [RenderedArtifact] = []

        // 1. Pill — Idle (Dark & Light backdrops)
        artifacts.append(try renderPillSnapshot(
            to: outputDir,
            filename: "pill-idle-dark.png",
            appearance: .darkAqua,
            backdrop: .dark,
            micState: .off,
            taskState: .idle,
            partialSpeech: nil,
            draft: nil,
            description: "Liquid Glass Pill (352×40, radius 20) in Idle state over dark backdrop"
        ))
        artifacts.append(try renderPillSnapshot(
            to: outputDir,
            filename: "pill-idle-light.png",
            appearance: .aqua,
            backdrop: .light,
            micState: .off,
            taskState: .idle,
            partialSpeech: nil,
            draft: nil,
            description: "Liquid Glass Pill (352×40, radius 20) in Idle state over light backdrop"
        ))

        // 2. Pill — Listening (Dark & Light backdrops)
        artifacts.append(try renderPillSnapshot(
            to: outputDir,
            filename: "pill-listening-dark.png",
            appearance: .darkAqua,
            backdrop: .dark,
            micState: .listening,
            taskState: .idle,
            partialSpeech: nil,
            draft: nil,
            description: "Liquid Glass Pill in Listening state (live #85DBFF tint, mic.fill, 36% figure)"
        ))
        artifacts.append(try renderPillSnapshot(
            to: outputDir,
            filename: "pill-listening-light.png",
            appearance: .aqua,
            backdrop: .light,
            micState: .listening,
            taskState: .idle,
            partialSpeech: nil,
            draft: nil,
            description: "Liquid Glass Pill in Listening state over light backdrop (live #006780 tint)"
        ))

        // 3. Pill — Speech detected (44% live motif + waveform + partial)
        artifacts.append(try renderPillSnapshot(
            to: outputDir,
            filename: "pill-speech-dark.png",
            appearance: .darkAqua,
            backdrop: .dark,
            micState: .speechDetected,
            taskState: .idle,
            partialSpeech: "Open Calendar and check tomorrow…",
            draft: nil,
            description: "Liquid Glass Pill in Speech Detected state (waveform, 44% live motif, partial text)"
        ))

        // 4. Pill — Thinking / Acting (Stop button appears at 276,4; input contracts to 232; mic stays truthful)
        artifacts.append(try renderPillSnapshot(
            to: outputDir,
            filename: "pill-thinking-dark.png",
            appearance: .darkAqua,
            backdrop: .dark,
            micState: .listening,
            taskState: .thinking(step: "Step 3 · Opening Calendar"),
            partialSpeech: nil,
            draft: nil,
            description: "Liquid Glass Pill in Thinking state (Stop button at x=276, input=232pt, truthful mic.fill)"
        ))

        // 5. Pill + Direct Response Card (Dark backdrop, Light backdrop, Busy backdrop)
        artifacts.append(try renderPillAndCardSnapshot(
            to: outputDir,
            filename: "response-card-dark-backdrop.png",
            appearance: .darkAqua,
            backdrop: .dark,
            micState: .off,
            taskState: .idle,
            cardText: "Booked 10:00 AM sync with Alex and sent the invite.",
            cardStep: nil,
            speaking: false,
            description: "Pill + 8pt gap + Direct Response Card (#0D0E11@90%, white 14pt) on dark backdrop"
        ))
        artifacts.append(try renderPillAndCardSnapshot(
            to: outputDir,
            filename: "response-card-light-backdrop.png",
            appearance: .aqua,
            backdrop: .light,
            micState: .off,
            taskState: .speaking,
            cardText: "I found three matching invoices in Mail and exported the Q4 summary to Desktop.",
            cardStep: "Step 3 · Exporting PDF",
            speaking: true,
            description: "Pill + 8pt gap + Direct Response Card (speaking + step line) on light backdrop"
        ))
        artifacts.append(try renderPillAndCardSnapshot(
            to: outputDir,
            filename: "response-card-busy-backdrop.png",
            appearance: .darkAqua,
            backdrop: .busy,
            micState: .listening,
            taskState: .thinking(step: "Step 2 · Reading Messages"),
            cardText: "Paused. Enter a new instruction to resume.",
            cardStep: nil,
            speaking: false,
            description: "Pill + Direct Response Card contrast validation on high-contrast busy backdrop"
        ))

        // 6. Drag-to-System-Settings Accessory Window (Accessibility pending, Screen Recording pending, Granted)
        artifacts.append(try renderOnboardingSnapshot(
            to: outputDir,
            filename: "onboarding-accessibility-dark.png",
            appearance: .darkAqua,
            backdrop: .dark,
            step: .accessibility,
            state: .pending(statusHint: nil),
            showArrow: true,
            description: "SystemSettingsAccessoryWindow (304×244, radius 16) + 24pt gap + 16×16 guide arrow (dark)"
        ))
        artifacts.append(try renderOnboardingSnapshot(
            to: outputDir,
            filename: "onboarding-accessibility-light.png",
            appearance: .aqua,
            backdrop: .light,
            step: .accessibility,
            state: .pending(statusHint: nil),
            showArrow: true,
            description: "SystemSettingsAccessoryWindow (304×244, radius 16) + 24pt gap + 16×16 guide arrow (light)"
        ))
        artifacts.append(try renderOnboardingSnapshot(
            to: outputDir,
            filename: "onboarding-screen-recording-dark.png",
            appearance: .darkAqua,
            backdrop: .dark,
            step: .screenRecording,
            state: .restartingForTCC,
            showArrow: false,
            description: "SystemSettingsAccessoryWindow Screen Recording TCC restart notice (dark)"
        ))
        artifacts.append(try renderOnboardingSnapshot(
            to: outputDir,
            filename: "onboarding-still-off-after-restart-dark.png",
            appearance: .darkAqua,
            backdrop: .dark,
            step: .screenRecording,
            state: .stillOffAfterRestart,
            showArrow: false,
            description: "SystemSettingsAccessoryWindow stillOffAfterRestart recovery state with Open System Settings + Finish setup (dark)"
        ))
        artifacts.append(try renderOnboardingSnapshot(
            to: outputDir,
            filename: "onboarding-accessibility-granted-dark.png",
            appearance: .darkAqua,
            backdrop: .dark,
            step: .accessibility,
            state: .granted,
            showArrow: false,
            description: "SystemSettingsAccessoryWindow Accessibility granted state (dark) with high-contrast Finish setup CTA"
        ))
        artifacts.append(try renderOnboardingSnapshot(
            to: outputDir,
            filename: "onboarding-microphone-denied-dark.png",
            appearance: .darkAqua,
            backdrop: .dark,
            step: .microphone,
            state: .denied,
            showArrow: false,
            description: "SystemSettingsAccessoryWindow Microphone denied state (single Settings CTA, no duplicate button)"
        ))
        artifacts.append(try renderPillSnapshot(
            to: outputDir,
            filename: "pill-rtl-dark.png",
            appearance: .darkAqua,
            backdrop: .dark,
            micState: .listening,
            taskState: .thinking(step: "Step 1"),
            partialSpeech: nil,
            draft: nil,
            rtl: true,
            description: "Liquid Glass Pill in RTL layout direction verifying leading/trailing mirroring"
        ))
        artifacts.append(try renderOnboardingSnapshot(
            to: outputDir,
            filename: "onboarding-accessibility-granted-rtl-dark.png",
            appearance: .darkAqua,
            backdrop: .dark,
            step: .accessibility,
            state: .granted,
            showArrow: false,
            rtl: true,
            description: "SystemSettingsAccessoryWindow granted state in RTL layout direction"
        ))

        // Write manifest.json for automated QA inspection.
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        let manifestData = try encoder.encode(artifacts)
        try manifestData.write(to: outputDir.appendingPathComponent("manifest.json"), options: .atomic)

        return artifacts
    }

    /// 100% HEADLESS offscreen AppKit verification suite (`--verify-pill-editing`).
    /// Never calls `orderFront` / `makeKeyAndOrderFront` and never steals focus!
    public static func runHeadlessAppKitVerification() -> Bool {
        var failures: [String] = []
        func check(_ cond: Bool, _ msg: String) {
            if !cond {
                failures.append(msg)
                fputs("FAIL: \(msg)\n", stderr)
            } else {
                print("PASS: \(msg)")
            }
        }

        // 1. D1: PillTextField editing, selection, first-responder, field editor attachment,
        //    programmatic typing, IME marked-text guard, Enter submit, and draft preserve/restore.
        let panelFrame = NSRect(x: -10_000, y: -10_000, width: 352, height: 40)
        let panel = PillPanel(contentRect: panelFrame)
        let row = PillRowView(frame: NSRect(origin: .zero, size: panelFrame.size))
        panel.contentView = row
        row.layoutSubtreeIfNeeded()

        let field = row.inputField
        check(field.isEditable, "PillTextField.isEditable == true")
        check(field.isSelectable, "PillTextField.isSelectable == true")
        check(field.isEnabled, "PillTextField.isEnabled == true")
        check(field.acceptsFirstResponder, "PillTextField.acceptsFirstResponder == true")
        check(field.cell?.isEditable == true, "CenteredPillTextFieldCell.isEditable == true")
        check(field.cell?.isSelectable == true, "CenteredPillTextFieldCell.isSelectable == true")
        check(panel.canBecomeKey, "PillPanel.canBecomeKey == true")
        check(!panel.canBecomeMain, "PillPanel.canBecomeMain == false")
        check(!panel.isVisible, "PillPanel stayed completely offscreen (isVisible == false)")

        if let editor = panel.fieldEditor(true, for: field) as? NSTextView {
            check(true, "AppKit field editor (NSTextView) attached offscreen")
            field.cell?.edit(withFrame: field.bounds, in: field, editor: editor, delegate: field, event: nil)
            editor.insertText("Check tomorrow's schedule", replacementRange: NSRange(location: 0, length: editor.string.utf16.count))
            check(editor.string == "Check tomorrow's schedule", "Programmatic typing into field editor succeeded")

            // IME marked text MUST suppress Enter submission.
            var submitted: [String] = []
            row.onSubmit = { text in submitted.append(text) }
            editor.setMarkedText(
                "あ",
                selectedRange: NSRange(location: 1, length: 0),
                replacementRange: NSRange(location: editor.string.utf16.count, length: 0)
            )
            let imeHandled = row.control(field, textView: editor, doCommandBy: #selector(NSResponder.insertNewline(_:)))
            check(imeHandled == false && submitted.isEmpty, "IME marked text prevents premature Enter submission")

            editor.unmarkText()
            field.stringValue = "Open Notes and draft summary"
            let submitHandled = row.control(field, textView: editor, doCommandBy: #selector(NSResponder.insertNewline(_:)))
            check(submitHandled == true && submitted == ["Open Notes and draft summary"], "Enter submits trimmed non-empty draft")
            // U2: draft remains preserved until explicit clearDraftAfterAcceptance()!
            check(row.currentDraft() == "Open Notes and draft summary", "Draft preserved pending /direct/ack acceptance")
            row.clearDraftAfterAcceptance()
            check(row.currentDraft().isEmpty, "clearDraftAfterAcceptance clears draft")
            row.restoreDraftAfterRejection("Open Notes and draft summary")
            check(row.currentDraft() == "Open Notes and draft summary", "restoreDraftAfterRejection restores draft")
        } else {
            check(false, "AppKit field editor (NSTextView) attached offscreen")
        }

        // 2. D2: Detached onboarding geometry on tight 1280×900 display minimizes overlap with System Settings.
        let visible1280 = NSRect(x: 0, y: 0, width: 1280, height: 875)
        let settingsRect = NSRect(x: 100, y: 90, width: 840, height: 695)
        let placement = SystemSettingsObserver.computePlacement(
            settingsFrame: settingsRect,
            visibleFrame: visible1280,
            panelHeight: 244,
            backingScale: 2.0
        )
        if case let .detached(detachedFrame) = placement {
            let inter = detachedFrame.intersection(settingsRect)
            let overlapArea = inter.isNull ? 0 : (inter.width * inter.height)
            check(overlapArea == 0, "1280x900 detached onboarding frame has 0 overlap with System Settings (got \(overlapArea))")
            check(visible1280.contains(detachedFrame), "1280x900 detached onboarding frame lies inside visibleFrame")
        } else if case let .right(panelFrame, _) = placement {
            check(panelFrame.intersection(settingsRect).isNull, "1280x900 right-docked frame does not overlap Settings")
        } else {
            check(false, "Expected non-overlapping detached/docked placement at 1280x900, got \(placement)")
        }

        // 3. D4: ResponseCard NSAccessibility semantics & VoiceOver focus hook.
        let cardView = ResponseCardContentView(frame: NSRect(x: 0, y: 0, width: 352, height: 64))
        var focusEvents: [Bool] = []
        cardView.onAccessibilityFocusChanged = { focusEvents.append($0) }
        cardView.configure(text: "Calendar updated.", step: "Done", speaking: false)
        check(cardView.isAccessibilityElement(), "ResponseCardContentView.isAccessibilityElement == true")
        check(cardView.accessibilityRole() == .group, "ResponseCardContentView.accessibilityRole == .group")
        check((cardView.accessibilityValue() as? String)?.contains("Calendar updated.") == true, "ResponseCardContentView.accessibilityValue exposes answer text")
        let children = cardView.accessibilityChildren() as? [NSAccessibilityElement]
        check(children?.first?.accessibilityRole() == .staticText, "ResponseCardContentView exposes staticText child")
        cardView.setAccessibilityFocused(true)
        check(focusEvents == [true] && cardView.isAccessibilityFocused(), "VoiceOver focus triggers auto-dismiss suspension hook")

        // 4. D5: RTL layout mirroring + U5 zero duplicate buttons on denied microphone state.
        let rtlRow = PillRowView(frame: NSRect(x: 0, y: 0, width: 352, height: 40))
        rtlRow.userInterfaceLayoutDirection = .rightToLeft
        rtlRow.update(micState: .listening, taskState: .thinking(step: "Working"))
        rtlRow.layoutSubtreeIfNeeded()
        check(rtlRow.micButton.frame.minX < 20, "RTL PillRowView mirrors micButton to left edge (x=\(rtlRow.micButton.frame.minX))")
        check(rtlRow.stopButton.frame.minX < 60, "RTL PillRowView mirrors stopButton next to micButton (x=\(rtlRow.stopButton.frame.minX))")

        let micDeniedView = SystemSettingsAccessoryContentView(frame: NSRect(x: 0, y: 0, width: 304, height: 244))
        _ = micDeniedView.configure(step: .microphone, state: .denied)
        micDeniedView.layoutSubtreeIfNeeded()
        let visibleButtons = micDeniedView.subviews.compactMap { $0 as? NSButton }.filter { !$0.isHidden }
        let settingsButtons = visibleButtons.filter { $0.title.localizedCaseInsensitiveContains("Settings") }
        check(settingsButtons.count == 1, "Microphone denied state has exactly 1 Settings button (found \(settingsButtons.count))")

        // 5. U4: stillOffAfterRestart recovery state shows BOTH recovery buttons ("Open System Settings" +
        //    "Finish setup", never "Show in Finder" / "Not now") and invokes both callbacks.
        let recoveryView = SystemSettingsAccessoryContentView(frame: NSRect(x: 0, y: 0, width: 304, height: 244))
        var reopenedSettings = 0
        var finishedAxOnly = 0
        var showedFinder = 0
        recoveryView.onReopenSettings = { reopenedSettings += 1 }
        recoveryView.onFinishAccessibilityOnly = { finishedAxOnly += 1 }
        recoveryView.onShowInFinder = { showedFinder += 1 }
        _ = recoveryView.configure(step: .screenRecording, state: .stillOffAfterRestart)
        recoveryView.layoutSubtreeIfNeeded()
        check(!recoveryView.leadingButton.isHidden, "stillOffAfterRestart leadingButton (Open System Settings) is visible")
        check(!recoveryView.trailingButton.isHidden, "stillOffAfterRestart trailingButton (Finish setup) is visible")
        check(
            recoveryView.leadingButton.title == L10n.t("perm.btn.open_system_settings"),
            "stillOffAfterRestart leadingButton title is Open System Settings (got '\(recoveryView.leadingButton.title)')"
        )
        check(
            recoveryView.trailingButton.title == L10n.t("perm.btn.finish_setup"),
            "stillOffAfterRestart trailingButton title is Finish setup (got '\(recoveryView.trailingButton.title)')"
        )
        recoveryView.leadingButton.performClick(nil)
        recoveryView.trailingButton.performClick(nil)
        check(reopenedSettings == 1, "stillOffAfterRestart leadingButton invokes onReopenSettings (got \(reopenedSettings))")
        check(finishedAxOnly == 1, "stillOffAfterRestart trailingButton invokes onFinishAccessibilityOnly (got \(finishedAxOnly))")
        check(showedFinder == 0, "stillOffAfterRestart leadingButton does NOT invoke onShowInFinder (got \(showedFinder))")

        // 6. U2: Fail-closed emergency-stop (⌘.) registration via injected registrar (zero live OS hotkeys).
        let failingHotkeys = HotkeyManager(
            disabledByLaunchFlag: false,
            registrar: { _, _, _ in (OSStatus(eventHotKeyExistsErr), nil) },
            unregistrar: { _ in }
        )
        let probeOutcome = failingHotkeys.probeEmergencyStopAvailability()
        check(probeOutcome.status == .taken, "probeEmergencyStopAvailability fails closed when ⌘. is taken (got \(probeOutcome.status))")
        let availAfterProbe = failingHotkeys.emergencyStopAvailability()
        check(availAfterProbe.available == false && availAfterProbe.error != nil, "emergencyStopAvailability records unavailable + error message on failure")
        let activeOutcome = failingHotkeys.setEmergencyStopActive(true)
        check(activeOutcome.status == .taken, "setEmergencyStopActive(true) fails closed instead of swallowing RegisterEventHotKey error")

        return failures.isEmpty
    }

    private enum BackdropStyle {
        case dark
        case light
        case busy
    }

    private static func renderPillSnapshot(
        to dir: URL,
        filename: String,
        appearance name: NSAppearance.Name,
        backdrop: BackdropStyle,
        micState: MicCaptureState,
        taskState: PillTaskState,
        partialSpeech: String?,
        draft: String?,
        rtl: Bool = false,
        description: String
    ) throws -> RenderedArtifact {
        let canvasSize = NSSize(width: 432, height: 120)
        let appearance = NSAppearance(named: name) ?? NSAppearance(named: .darkAqua)!
        let pillRect = NSRect(x: 40, y: 40, width: 352, height: 40)

        let png = try renderCanvas(size: canvasSize, scale: 2, appearance: appearance, backdrop: backdrop) { container in
            let cardBg = makeSurfaceContainer(frame: pillRect, cornerRadius: 20, appearance: appearance)
            let row = PillRowView(frame: NSRect(origin: .zero, size: pillRect.size))
            row.appearance = appearance
            if rtl {
                row.userInterfaceLayoutDirection = .rightToLeft
            }
            if let draft {
                row.inputField.stringValue = draft
            }
            row.update(micState: micState, taskState: taskState, partialSpeech: partialSpeech)
            row.layoutSubtreeIfNeeded()
            cardBg.addSubview(row)
            container.addSubview(cardBg)
        }

        try png.write(to: dir.appendingPathComponent(filename), options: .atomic)
        return RenderedArtifact(
            filename: filename,
            logicalWidth: Int(canvasSize.width),
            logicalHeight: Int(canvasSize.height),
            pixelWidth: Int(canvasSize.width) * 2,
            pixelHeight: Int(canvasSize.height) * 2,
            scale: 2,
            description: description
        )
    }

    private static func renderPillAndCardSnapshot(
        to dir: URL,
        filename: String,
        appearance name: NSAppearance.Name,
        backdrop: BackdropStyle,
        micState: MicCaptureState,
        taskState: PillTaskState,
        cardText: String,
        cardStep: String?,
        speaking: Bool,
        description: String
    ) throws -> RenderedArtifact {
        let cardHeight = ResponseCardContentView.computeHeight(
            width: 352,
            text: cardText,
            step: cardStep,
            speaking: speaking
        )
        let canvasHeight = 40 + 40 + 8 + cardHeight + 40
        let canvasSize = NSSize(width: 432, height: canvasHeight)
        let appearance = NSAppearance(named: name) ?? NSAppearance(named: .darkAqua)!

        // Flipped canvas: pill at y=40, 8pt gap, card at y=88.
        let pillRect = NSRect(x: 40, y: 40, width: 352, height: 40)
        let cardRect = NSRect(x: 40, y: 40 + 40 + 8, width: 352, height: cardHeight)

        let png = try renderCanvas(size: canvasSize, scale: 2, appearance: appearance, backdrop: backdrop) { container in
            let pillSurface = makeSurfaceContainer(frame: pillRect, cornerRadius: 20, appearance: appearance)
            let row = PillRowView(frame: NSRect(origin: .zero, size: pillRect.size))
            row.appearance = appearance
            row.update(micState: micState, taskState: taskState, partialSpeech: nil)
            row.layoutSubtreeIfNeeded()
            pillSurface.addSubview(row)
            container.addSubview(pillSurface)

            let cardView = ResponseCardContentView(frame: cardRect, forceOpaque: false)
            cardView.appearance = appearance
            cardView.configure(text: cardText, step: cardStep, speaking: speaking, forceOpaque: false)
            container.addSubview(cardView)
        }

        try png.write(to: dir.appendingPathComponent(filename), options: .atomic)
        return RenderedArtifact(
            filename: filename,
            logicalWidth: Int(canvasSize.width),
            logicalHeight: Int(canvasSize.height),
            pixelWidth: Int(canvasSize.width) * 2,
            pixelHeight: Int(canvasSize.height) * 2,
            scale: 2,
            description: description
        )
    }

    private static func renderOnboardingSnapshot(
        to dir: URL,
        filename: String,
        appearance name: NSAppearance.Name,
        backdrop: BackdropStyle,
        step: OnboardingStep,
        state: OnboardingStepDisplayState,
        showArrow: Bool,
        rtl: Bool = false,
        description: String
    ) throws -> RenderedArtifact {
        let appearance = NSAppearance(named: name) ?? NSAppearance(named: .darkAqua)!
        let content = SystemSettingsAccessoryContentView(frame: NSRect(x: 0, y: 0, width: 304, height: 244))
        content.appearance = appearance
        if rtl {
            content.userInterfaceLayoutDirection = .rightToLeft
            content.dragTile.userInterfaceLayoutDirection = .rightToLeft
        }
        let height = content.configure(step: step, state: state)
        content.frame = NSRect(x: 0, y: 0, width: 304, height: height)

        // Include simulated System Settings edge on the left + 24pt gap (with 16×16 guide arrow) + 304×height accessory panel.
        let canvasSize = NSSize(width: 440, height: max(324, height + 80))
        let settingsMockRect = NSRect(x: 24, y: 24, width: 64, height: canvasSize.height - 48)
        let arrowRect = NSRect(x: 88 + 4, y: 40 + 96 + 24, width: 16, height: 16) // Centered in 24pt gap beside drag tile
        let panelRect = NSRect(x: 88 + 24, y: 40, width: 304, height: height)

        let png = try renderCanvas(size: canvasSize, scale: 2, appearance: appearance, backdrop: backdrop) { container in
            // Subtle mock edge of System Settings window so the 24pt gap and arrow alignment are visible.
            let settingsMock = MockSettingsEdgeView(frame: settingsMockRect, isDark: name == .darkAqua)
            container.addSubview(settingsMock)

            if showArrow {
                let arrow = PermissionGuideArrowView(frame: arrowRect)
                arrow.appearance = appearance
                arrow.configure(direction: .left)
                container.addSubview(arrow)
            }

            let panelSurface = makeSurfaceContainer(frame: panelRect, cornerRadius: 16, appearance: appearance)
            content.frame = NSRect(origin: .zero, size: panelRect.size)
            content.layoutSubtreeIfNeeded()
            panelSurface.addSubview(content)
            container.addSubview(panelSurface)
        }

        try png.write(to: dir.appendingPathComponent(filename), options: .atomic)
        return RenderedArtifact(
            filename: filename,
            logicalWidth: Int(canvasSize.width),
            logicalHeight: Int(canvasSize.height),
            pixelWidth: Int(canvasSize.width) * 2,
            pixelHeight: Int(canvasSize.height) * 2,
            scale: 2,
            description: description
        )
    }

    private static func makeSurfaceContainer(
        frame: NSRect,
        cornerRadius: CGFloat,
        appearance: NSAppearance
    ) -> NSView {
        // Offscreen bitmap captures cannot sample the live desktop compositor behind NSVisualEffectView/NSGlassEffectView,
        // so we render a frosted translucent surface matching the exact spec solid/glass tokens + 1px inner hairline.
        let view = FrostedOffscreenSurfaceView(frame: frame, cornerRadius: cornerRadius, appearance: appearance)
        view.appearance = appearance
        return view
    }

    private static func renderCanvas(
        size: NSSize,
        scale: Int,
        appearance: NSAppearance,
        backdrop: BackdropStyle,
        build: (NSView) -> Void
    ) throws -> Data {
        let root = FlippedBackdropView(frame: NSRect(origin: .zero, size: size), backdrop: backdrop)
        root.appearance = appearance
        build(root)
        root.layoutSubtreeIfNeeded()

        let pixelW = Int(size.width) * scale
        let pixelH = Int(size.height) * scale
        guard let rep = NSBitmapImageRep(
            bitmapDataPlanes: nil,
            pixelsWide: pixelW,
            pixelsHigh: pixelH,
            bitsPerSample: 8,
            samplesPerPixel: 4,
            hasAlpha: true,
            isPlanar: false,
            colorSpaceName: .calibratedRGB,
            bytesPerRow: 0,
            bitsPerPixel: 0
        ) else {
            throw NSError(domain: "QASnapshotRenderer", code: 1, userInfo: [NSLocalizedDescriptionKey: "Failed to create bitmap rep"])
        }
        rep.size = size

        appearance.performAsCurrentDrawingAppearance {
            NSGraphicsContext.saveGraphicsState()
            if let ctx = NSGraphicsContext(bitmapImageRep: rep) {
                NSGraphicsContext.current = ctx
                ctx.imageInterpolation = .high
                root.displayIgnoringOpacity(root.bounds, in: ctx)
            }
            NSGraphicsContext.restoreGraphicsState()
        }

        guard let pngData = rep.representation(using: .png, properties: [:]) else {
            throw NSError(domain: "QASnapshotRenderer", code: 2, userInfo: [NSLocalizedDescriptionKey: "Failed to encode PNG"])
        }
        return pngData
    }

    // MARK: - Offscreen Drawing Helpers

    private final class FlippedBackdropView: NSView {
        private let backdrop: BackdropStyle
        override var isFlipped: Bool { true }

        init(frame: NSRect, backdrop: BackdropStyle) {
            self.backdrop = backdrop
            super.init(frame: frame)
            wantsLayer = false
        }

        required init?(coder: NSCoder) { fatalError() }

        override func draw(_ dirtyRect: NSRect) {
            switch backdrop {
            case .dark:
                let grad = NSGradient(
                    starting: HUDPalette.hex(0x0E1117),
                    ending: HUDPalette.hex(0x1B2230)
                )
                grad?.draw(in: bounds, angle: 135)
            case .light:
                let grad = NSGradient(
                    starting: HUDPalette.hex(0xF8FAFC),
                    ending: HUDPalette.hex(0xDFE6F0)
                )
                grad?.draw(in: bounds, angle: 135)
            case .busy:
                // High-contrast checkerboard / diagonal stripes to stress-test card contrast.
                let stripeW: CGFloat = 24
                var x: CGFloat = 0
                var toggle = false
                while x < bounds.width {
                    (toggle ? HUDPalette.hex(0xFFFFFF) : HUDPalette.hex(0x1E293B)).setFill()
                    NSRect(x: x, y: 0, width: stripeW, height: bounds.height).fill()
                    x += stripeW
                    toggle.toggle()
                }
            }
        }
    }

    private final class FrostedOffscreenSurfaceView: NSView {
        private let cornerRadius: CGFloat
        private let tokens: HUDPalette.AppearanceTokens
        override var isFlipped: Bool { true }

        init(frame: NSRect, cornerRadius: CGFloat, appearance: NSAppearance) {
            self.cornerRadius = cornerRadius
            self.tokens = HUDPalette.tokens(for: appearance)
            super.init(frame: frame)
            wantsLayer = false
        }

        required init?(coder: NSCoder) { fatalError() }

        override func draw(_ dirtyRect: NSRect) {
            NSGraphicsContext.saveGraphicsState()
            let shadow = NSShadow()
            shadow.shadowColor = NSColor.black.withAlphaComponent(tokens.isDark ? 0.42 : 0.16)
            shadow.shadowOffset = NSSize(width: 0, height: -4)
            shadow.shadowBlurRadius = 14
            shadow.set()

            let path = NSBezierPath(roundedRect: bounds, xRadius: cornerRadius, yRadius: cornerRadius)
            tokens.solidGround.withAlphaComponent(tokens.isDark ? 0.84 : 0.88).setFill()
            path.fill()
            NSGraphicsContext.restoreGraphicsState()

            // Specular inner hairline (1 physical px = 0.5pt at 2x).
            let inset: CGFloat = 0.25
            let border = NSBezierPath(
                roundedRect: bounds.insetBy(dx: inset, dy: inset),
                xRadius: cornerRadius - inset,
                yRadius: cornerRadius - inset
            )
            border.lineWidth = 0.5
            tokens.pillInnerHairline.setStroke()
            border.stroke()
        }
    }

    private final class MockSettingsEdgeView: NSView {
        private let isDark: Bool
        override var isFlipped: Bool { true }

        init(frame: NSRect, isDark: Bool) {
            self.isDark = isDark
            super.init(frame: frame)
        }

        required init?(coder: NSCoder) { fatalError() }

        override func draw(_ dirtyRect: NSRect) {
            let path = NSBezierPath(roundedRect: bounds, xRadius: 12, yRadius: 12)
            (isDark ? HUDPalette.hex(0x23262D) : HUDPalette.hex(0xFFFFFF)).setFill()
            path.fill()
            (isDark ? HUDPalette.hex(0xFFFFFF, alpha: 0.12) : HUDPalette.hex(0x000000, alpha: 0.10)).setStroke()
            path.lineWidth = 1
            path.stroke()

            let label = "System\nSettings" as NSString
            let style = NSMutableParagraphStyle()
            style.alignment = .center
            label.draw(
                in: NSRect(x: 4, y: bounds.height / 2 - 16, width: bounds.width - 8, height: 32),
                withAttributes: [
                    .font: NSFont.systemFont(ofSize: 10, weight: .medium),
                    .foregroundColor: isDark ? HUDPalette.hex(0x9BA1AE) : HUDPalette.hex(0x646A76),
                    .paragraphStyle: style,
                ]
            )
        }
    }
}
