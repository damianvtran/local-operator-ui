import AppKit
import ComputerCore
import Testing
import os
@testable import LocalOperatorComputer

@Suite("Computer accent", .serialized)
struct ComputerAccentTests {
    @Test("Only a literal sRGB triplet is accepted, never a link, FIFO or oversized file")
    func strictInput() throws {
        let fm = FileManager.default
        let dir = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: dir) }
        let url = dir.appendingPathComponent("accent.hex")
        #expect(AccentMonitor.read(in: dir) == nil)
        for text in ["", "#123", "#123456\n", "#1234567", "#12345g", "#+12345", "#00000\0", "#00é00",
                     " 123456", "#123456" + String(repeating: "0", count: 65536)] {
            try Data(text.utf8).write(to: url, options: .atomic)
            #expect(AccentMonitor.read(in: dir) == nil)
        }
        try Data("#Ff12a0".utf8).write(to: url, options: .atomic)
        #expect(AccentMonitor.read(in: dir) == 0xFF12A0)
        let target = dir.appendingPathComponent("valid")
        try fm.moveItem(at: url, to: target)
        try fm.createSymbolicLink(at: url, withDestinationURL: target)
        #expect(AccentMonitor.read(in: dir) == nil)
        try fm.removeItem(at: url)
        try #require(mkfifo(url.path, 0o600) == 0)
        #expect(AccentMonitor.read(in: dir) == nil)
        try fm.removeItem(at: url)
        try fm.createDirectory(at: url, withIntermediateDirectories: false)
        #expect(AccentMonitor.read(in: dir) == nil)
    }

    @Test("All bundled accents and extreme custom colours pass on both native grounds")
    func contrast() throws {
        // Use the generated theme contract as input, not a second list of theme values.
        let styles = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("../../../../../src/renderer/src/styles/themes.generated.css")
        let css = try String(contentsOf: styles.standardizedFileURL, encoding: .utf8)
        let builtins = css.matches(of: /--lo-accent:\s*#([\da-fA-F]{6});/).compactMap { UInt32($0.1, radix: 16) }
        try #require(builtins.count == 59)
        let custom: [UInt32] = [0, 0xFFFFFF, 0xFFFF00, 0x0000FF, 0xFF0000, 0x00FF00, 0x777777, 0x191B20, 0xF4F5F7]
        func luminance(_ color: NSColor) -> Double {
            func channel(_ n: CGFloat) -> Double {
                let v = Double(n)
                return v > 0.04045 ? pow((v + 0.055) / 1.055, 2.4) : v / 12.92
            }
            return 0.2126 * channel(color.redComponent) + 0.7152 * channel(color.greenComponent) + 0.0722 * channel(color.blueComponent)
        }
        func ratio(_ color: NSColor, _ bg: NSColor) -> Double {
            let a = luminance(color) + 0.05, b = luminance(bg) + 0.05
            return max(a, b) / min(a, b)
        }
        var minTitle = 21.0, minInk = 21.0, minFocus = 21.0
        for rgb in builtins + custom {
            for dark in [true, false] {
                let accent = ComputerAccent(rgb: rgb, dark: dark)
                let ground = HUDPalette.hex(dark ? 0x191B20 : 0xF4F5F7)
                // The strongest wash: secondary button pressed, 16% primary over ground.
                let pressed = HUDPalette.hex(dark ? 0x3E3F44 : 0xD1D2D5)
                minInk = min(minInk, ratio(accent.ink, ground))
                minFocus = min(minFocus, ratio(accent.ink, pressed))
                if ratio(accent.raw, ground) >= 4.5 && ratio(accent.raw, pressed) >= 3 {
                    #expect(accent.ink == HUDPalette.hex(rgb))
                }
                for (hover, down) in [(false, false), (true, false), (true, true)] {
                    let (start, end) = accent.buttonGradient(hovered: hover, pressed: down)
                    minTitle = min(minTitle, ratio(accent.onFill, start), ratio(accent.onFill, end))
                }
            }
        }
        print("\(builtins.count) themes + \(custom.count) custom × both appearances; minimum title \(minTitle), ink \(minInk), focus \(minFocus)")
        #expect(minTitle >= 5.5)
        #expect(minInk >= 4.5)
        #expect(minFocus >= 3)
    }

    /// Real AppKit controls, never ordered on screen; no companion, permissions,
    /// hotkeys, synthetic clicks or input engine. Also runnable via --filter liveAccent.
    @MainActor @Test("Atomic replacements refresh existing views during modal and event tracking")
    func liveAccent() throws {
        NSApplication.shared.setActivationPolicy(.prohibited)
        let store = DiscoveryStore(configDir: FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString))
        try store.ensureRunDirectory()
        defer { try? FileManager.default.removeItem(at: store.configDir) }
        func publish(_ text: String) throws {
            try Data(text.utf8).write(to: store.runDir.appendingPathComponent("accent.hex"), options: .atomic)
        }
        #expect(ComputerAccent.dark.rgb == 0x38C96A && ComputerAccent.light.rgb == 0x137742)
        try publish("#38c96a")
        let monitor = try #require(AccentMonitor(runDirectory: store.runDir))
        defer { withExtendedLifetime(monitor) {} }
        #expect(ComputerAccent.light.rgb == 0x38C96A)

        let cursor = AgentCursorView(frame: NSRect(origin: .zero, size: AgentCursorView.canvasSize))
        cursor.configure(mode: .pointer, label: "Test", animationProgress: 0.5)
        let cursorPanel = AgentCursorPanel(contentRect: cursor.frame)
        cursorPanel.contentView = cursor
        let row = PillRowView(frame: NSRect(x: 0, y: 0, width: 352, height: 40))
        let pill = PillPanel(contentRect: row.frame)
        pill.contentView = row
        pill.appearance = NSAppearance(named: .darkAqua)
        row.update(micState: .listening, taskState: .idle)
        row.layoutSubtreeIfNeeded()
        let field = row.inputField
        field.stringValue = "Test draft"
        let editor = try #require(pill.fieldEditor(true, for: field) as? NSTextView)
        field.cell?.select(withFrame: field.bounds, in: field, editor: editor, delegate: field, start: 1, length: 3)
        #expect(field.currentEditor() === editor)
        let range = editor.selectedRange()
        #expect(range == NSRange(location: 1, length: 3))
        let setup = SystemSettingsAccessoryContentView(frame: NSRect(x: 0, y: 0, width: 304, height: 332))
        let panel = SystemSettingsAccessoryPanel(contentRect: setup.frame)
        panel.contentView = setup
        panel.appearance = NSAppearance(named: .darkAqua)
        setup.configure(step: .accessibility, state: .granted)
        setup.layoutSubtreeIfNeeded()
        let checkmark = try #require(setup.subviews.compactMap { $0 as? NSImageView }.first)
        let arrow = PermissionGuideArrowView(frame: NSRect(x: 0, y: 0, width: 16, height: 16))
        let arrowPanel = PermissionGuideArrowPanel(contentRect: arrow.frame)
        arrowPanel.contentView = arrow
        arrowPanel.appearance = NSAppearance(named: .darkAqua)
        let alert = RepairConfirmation.makeAlert()
        alert.layout()
        // NSAlert owns the inactive/default appearance. Some SDKs explicitly
        // discard bezelColor on alert buttons, unlike ordinary NSButtons.
        let acceptsBezel = alert.buttons[0].bezelColor != nil
        let motif = try #require(row.subviews.first { $0 is BrandMotifView })
        let grant = try #require(setup.subviews.compactMap { $0 as? NSTextField }.first { $0.textColor == ComputerAccent.dark.ink })
        let visibleViews: [NSView] = [cursor, row.micButton, motif, setup.trailingButton, arrow]
        func render(_ view: NSView) throws -> Data {
            let rep = try #require(view.bitmapImageRepForCachingDisplay(in: view.bounds))
            view.cacheDisplay(in: view.bounds, to: rep)
            return try #require(rep.representation(using: .png, properties: [:]))
        }
        let before = try visibleViews.map(render)
        // AppKit clears dirty bits at the end of a run-loop turn even for hidden
        // windows. Observe the invalidations themselves, not their final value.
        let invalidated = OSAllocatedUnfairLock(initialState: Set<ObjectIdentifier>())
        let tracked = visibleViews + [setup.dragTile, row.stopButton]
        let observations = tracked.map { view in
            view.observe(\.needsDisplay) { view, _ in
                _ = invalidated.withLock { $0.insert(ObjectIdentifier(view)) }
            }
        }
        defer { observations.forEach { $0.invalidate() } }

        func awaitColor(_ rgb: UInt32, mode: RunLoop.Mode) throws {
            // Run only the indicated nested mode. An ordinary main-queue or
            // default-mode notification waiting for tracking to end must fail.
            let token = NotificationCenter.default.addObserver(forName: ComputerAccent.didChange, object: nil, queue: nil) { _ in
                MainActor.assumeIsolated {
                    if ComputerAccent.dark.rgb == rgb { CFRunLoopStop(CFRunLoopGetMain()) }
                }
            }
            defer { NotificationCenter.default.removeObserver(token) }
            let start = ContinuousClock.now
            let result = CFRunLoopRunInMode(CFRunLoopMode(rawValue: mode.rawValue as CFString), 2, false)
            try #require(result == .stopped)
            print("Accent delivery (\(mode.rawValue)): \(start.duration(to: .now))")
            #expect(ComputerAccent.dark.rgb == rgb && ComputerAccent.light.rgb == rgb)
        }
        try publish("#Ff618E")
        try awaitColor(0xFF618E, mode: .eventTracking)
        #expect(invalidated.withLock { $0 } == Set(tracked.map(ObjectIdentifier.init)))
        for (view, data) in zip(visibleViews, before) { #expect(try render(view) != data) }
        #expect(cursor.mode == .pointer && cursor.animationProgress == 0.5 && cursor.labelText == "Test")
        #expect(checkmark.contentTintColor == ComputerAccent.dark.ink)
        #expect(grant.textColor == ComputerAccent.dark.ink)
        #expect(setup.trailingButton.keyEquivalent == "\r")
        #expect(editor.insertionPointColor == ComputerAccent.dark.ink)
        #expect(editor.selectedTextAttributes[.backgroundColor] as? NSColor == ComputerAccent.dark.fill)
        #expect(editor.selectedRange() == range && editor.string == "Test draft" && field.currentEditor() === editor)
        if acceptsBezel { #expect(alert.buttons[0].bezelColor == ComputerAccent.light.fill) }
        #expect(alert.buttons[1].bezelColor == nil)
        #expect(alert.buttons.map(\.keyEquivalent) == ["\r", ""] && alert.alertStyle == .warning)
        #expect(!pill.isVisible && !panel.isVisible && !alert.window.isVisible && !cursorPanel.isVisible && !arrowPanel.isVisible)

        try publish("#1234567")
        ComputerAccent.apply(AccentMonitor.read(in: store.runDir))
        #expect(ComputerAccent.dark.rgb == 0xFF618E)
        for color in ["#000000", "#FFFFFF", "#780048", "#137742"] { try publish(color) }
        try awaitColor(0x137742, mode: .modalPanel)
        #expect(checkmark.contentTintColor == ComputerAccent.dark.ink)
        #expect(editor.selectedRange() == range && field.currentEditor() === editor)
        if acceptsBezel { #expect(alert.buttons[0].bezelColor == ComputerAccent.light.fill) }
        #expect(alert.buttons[1].bezelColor == nil)
        // The same onboarding panel can also be waiting for a drag. The keyboard
        // indicator must recolour without moving the first responder or tile.
        setup.configure(step: .accessibility, state: .pending(statusHint: nil))
        setup.layoutSubtreeIfNeeded()
        try #require(panel.makeFirstResponder(setup.dragTile))
        let dragFrame = setup.dragTile.frame
        let dragBefore = try render(setup.dragTile)
        editor.setMarkedText("あ", selectedRange: NSRange(location: 1, length: 0), replacementRange: range)
        let marked = editor.markedRange()
        try publish("#ffb000")
        try awaitColor(0xFFB000, mode: .default)
        #expect(panel.firstResponder === setup.dragTile && setup.dragTile.frame == dragFrame)
        #expect(try render(setup.dragTile) != dragBefore)
        #expect(editor.hasMarkedText() && editor.markedRange() == marked)
        field.abortEditing()
    }
}
