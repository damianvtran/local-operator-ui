import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import os
import QuartzCore
import Testing
@testable import ComputerCore
@testable import LocalOperatorComputer

@Suite("Companion off-main AX hit-test safety, HUD pass-through, and probe budget", .serialized)
struct CompanionHitTestAndBudgetTests {

    // MARK: - Fix 1: Off-main AX hit-test crash regression & cursor panel AX invariants

    @MainActor
    @Test("Off-main systemWideHitTestPID over visible PillPanel, ResponseCardPanel, and AgentCursorPanel never crashes with SIGTRAP")
    func offMainSystemWideHitTestOverVisibleHUDPanelsDoesNotCrash() async throws {
        // Use `.accessory` (matching production `LocalOperatorComputer`) rather than `.prohibited`
        // so WindowServer actually registers the test panels in `CGWindowListCopyWindowInfo`.
        NSApplication.shared.setActivationPolicy(.accessory)

        guard let screen = NSScreen.screens.first else {
            // Headless CI without displays: still verify finite/non-finite guard off-main.
            let invalid = await Task.detached(priority: .userInitiated) {
                #expect(pthread_main_np() == 0)
                return AccessibilityEngine.systemWideHitTestPID(at: CGPoint(x: CGFloat.nan, y: 0))
            }.value
            #expect(invalid == nil)
            return
        }

        let primaryHeight = screen.frame.height
        let visible = screen.visibleFrame

        // 1. PillPanel with real Swift 6 @MainActor PillRowView content (exact crash repro surface).
        let pillFrame = NSRect(
            x: round(visible.midX - 176),
            y: round(visible.maxY - 56),
            width: 352,
            height: 40
        )
        let pill = PillPanel(contentRect: pillFrame)
        let pillRow = PillRowView(frame: NSRect(origin: .zero, size: pillFrame.size))
        pillRow.update(micState: .off, taskState: .idle)
        pill.contentView = pillRow

        // 2. ResponseCardPanel with real Swift 6 @MainActor ResponseCardContentView content.
        let cardFrame = NSRect(
            x: pillFrame.origin.x,
            y: pillFrame.origin.y - 8 - 44,
            width: 352,
            height: 44
        )
        let card = ResponseCardPanel(contentRect: cardFrame)
        let cardView = ResponseCardContentView(frame: NSRect(origin: .zero, size: cardFrame.size))
        cardView.configure(text: "Checking Slack quick switcher", step: nil, speaking: false)
        card.contentView = cardView

        // 3. AgentCursorPanel with real Swift 6 @MainActor AgentCursorView content.
        let cursorFrame = NSRect(
            x: pillFrame.origin.x,
            y: cardFrame.origin.y - 8 - 120,
            width: 312,
            height: 120
        )
        let cursorPanel = AgentCursorPanel(contentRect: cursorFrame)
        let cursorView = AgentCursorView(frame: NSRect(origin: .zero, size: cursorFrame.size))
        cursorView.configure(mode: .pointer, label: "Click", animationProgress: 0.25)
        cursorPanel.contentView = cursorView

        defer {
            pill.orderOut(nil)
            pill.close()
            card.orderOut(nil)
            card.close()
            cursorPanel.orderOut(nil)
            cursorPanel.close()
        }

        // Order all three panels without activating or stealing operator focus, and flush
        // WindowServer transactions so `CGWindowListCopyWindowInfo(.optionOnScreenOnly)` sees them.
        pill.orderFrontRegardless()
        card.orderFrontRegardless()
        cursorPanel.orderFrontRegardless()
        CATransaction.flush()
        try await Task.sleep(for: .milliseconds(50))

        let pillCenter = CGPoint(
            x: HUDPointerPassThrough.quartzRect(fromAppKitFrame: pill.frame, primaryDisplayHeight: primaryHeight).midX,
            y: HUDPointerPassThrough.quartzRect(fromAppKitFrame: pill.frame, primaryDisplayHeight: primaryHeight).midY
        )
        let cardCenter = CGPoint(
            x: HUDPointerPassThrough.quartzRect(fromAppKitFrame: card.frame, primaryDisplayHeight: primaryHeight).midX,
            y: HUDPointerPassThrough.quartzRect(fromAppKitFrame: card.frame, primaryDisplayHeight: primaryHeight).midY
        )
        let cursorCenter = CGPoint(
            x: HUDPointerPassThrough.quartzRect(fromAppKitFrame: cursorPanel.frame, primaryDisplayHeight: primaryHeight).midX,
            y: HUDPointerPassThrough.quartzRect(fromAppKitFrame: cursorPanel.frame, primaryDisplayHeight: primaryHeight).midY
        )

        // CoreGraphics must detect our own visible on-screen panels before AX hit-test dispatches.
        #expect(AccessibilityEngine.pointOverlapsOwnVisibleWindow(pillCenter))
        #expect(AccessibilityEngine.pointOverlapsOwnVisibleWindow(cardCenter))
        #expect(AccessibilityEngine.pointOverlapsOwnVisibleWindow(cursorCenter))

        // Execute off-main on Swift's cooperative pool (the exact thread class that SIGTRAP'd in
        // LocalOperatorComputer-2026-12-23-164002.ips). Because this test is `@MainActor async`,
        // awaiting `Task.detached` keeps the Main Thread free to serve `DispatchQueue.main.sync`.
        let results = await Task.detached(priority: .userInitiated) { () -> (Bool, pid_t?, pid_t?, pid_t?, Bool) in
            let ranOffMain = (pthread_main_np() == 0)
            let pillHit = AccessibilityEngine.systemWideHitTestPID(at: pillCenter)
            let cardHit = AccessibilityEngine.systemWideHitTestPID(at: cardCenter)
            let cursorHit = AccessibilityEngine.systemWideHitTestPID(at: cursorCenter)
            let directEl = AccessibilityEngine.systemWideAXElement(at: pillCenter, timeout: 0.20)
            return (ranOffMain, pillHit, cardHit, cursorHit, directEl != nil)
        }.value

        #expect(results.0, "Hit-test probe must execute off the Main Thread to exercise the crash path")
        if AXIsProcessTrusted() {
            // When Accessibility permission is granted on the host, the Pill/Card hit-tests
            // succeed cleanly on Main Thread instead of aborting with SIGTRAP.
            #expect(results.1 != nil || results.4 == false)
            _ = results.2
            _ = results.3
        }

        // Ordering out / closing removes our windows from the own-window overlap check.
        pill.orderOut(nil)
        pill.close()
        card.orderOut(nil)
        card.close()
        cursorPanel.orderOut(nil)
        cursorPanel.close()
        CATransaction.flush()
        for _ in 0..<10 {
            if !AccessibilityEngine.pointOverlapsOwnVisibleWindow(pillCenter)
                && !AccessibilityEngine.pointOverlapsOwnVisibleWindow(cardCenter)
            {
                break
            }
            try await Task.sleep(for: .milliseconds(30))
        }
        #expect(!AccessibilityEngine.pointOverlapsOwnVisibleWindow(pillCenter))
        #expect(!AccessibilityEngine.pointOverlapsOwnVisibleWindow(cardCenter))
    }

    @MainActor
    @Test("AgentCursorPanel and UserCursorMirrorPanel are click-through and return nil for accessibilityHitTest")
    func cursorOverlayPanelsIgnoreAccessibilityHitTest() {
        NSApplication.shared.setActivationPolicy(.prohibited)

        let agentPanel = AgentCursorPanel(contentRect: NSRect(x: 100, y: 100, width: 312, height: 120))
        defer { agentPanel.close() }
        #expect(agentPanel.ignoresMouseEvents == true)
        #expect(agentPanel.isAccessibilityElement() == false)
        #expect(agentPanel.accessibilityHitTest(NSPoint(x: 150, y: 150)) == nil)

        let mirrorPanel = UserCursorMirrorPanel(contentRect: NSRect(x: 100, y: 100, width: 32, height: 32))
        defer { mirrorPanel.close() }
        #expect(mirrorPanel.ignoresMouseEvents == true)
        #expect(mirrorPanel.isAccessibilityElement() == false)
        #expect(mirrorPanel.accessibilityHitTest(NSPoint(x: 116, y: 116)) == nil)
    }

    // MARK: - Fix 1B: AppKit <-> Quartz coordinate conversion & HUD pass-through

    @Test("HUDPointerPassThrough converts AppKit bottom-left frames to Quartz top-left across primary and secondary displays")
    func hudPointerPassThroughCoordinateConversion() {
        let primaryHeight: CGFloat = 900

        // Primary display top-center Pill: AppKit y = 827..867 -> Quartz y = 33..73.
        let primaryPillAppKit = NSRect(x: 544, y: 827, width: 352, height: 40)
        let primaryPillQuartz = HUDPointerPassThrough.quartzRect(
            fromAppKitFrame: primaryPillAppKit,
            primaryDisplayHeight: primaryHeight
        )
        #expect(primaryPillQuartz == CGRect(x: 544, y: 33, width: 352, height: 40))
        #expect(
            HUDPointerPassThrough.appKitFrame(fromQuartzRect: primaryPillQuartz, primaryDisplayHeight: primaryHeight)
                == primaryPillAppKit
        )

        // Inside Quartz pill frame (Slack Quick Switcher at center-x, y=60) overlaps; outside does not.
        #expect(HUDPointerPassThrough.anyPoint(
            [CGPoint(x: 720, y: 60)],
            overlapsAppKitFrame: primaryPillAppKit,
            primaryDisplayHeight: primaryHeight
        ))
        #expect(!HUDPointerPassThrough.anyPoint(
            [CGPoint(x: 720, y: 200)],
            overlapsAppKitFrame: primaryPillAppKit,
            primaryDisplayHeight: primaryHeight
        ))

        // Secondary display placed ABOVE primary (AppKit y = 900..1980, Quartz y = -1080..0).
        let upperDisplayPillAppKit = NSRect(x: 784, y: 1900, width: 352, height: 40)
        let upperDisplayPillQuartz = HUDPointerPassThrough.quartzRect(
            fromAppKitFrame: upperDisplayPillAppKit,
            primaryDisplayHeight: primaryHeight
        )
        #expect(upperDisplayPillQuartz == CGRect(x: 784, y: -1040, width: 352, height: 40))
        #expect(HUDPointerPassThrough.anyPoint(
            [CGPoint(x: 900, y: -1020)],
            overlapsAppKitFrame: upperDisplayPillAppKit,
            primaryDisplayHeight: primaryHeight
        ))
        #expect(!HUDPointerPassThrough.anyPoint(
            [CGPoint(x: 900, y: 50)],
            overlapsAppKitFrame: upperDisplayPillAppKit,
            primaryDisplayHeight: primaryHeight
        ))

        // Secondary display placed BELOW primary (AppKit y = -1080..0, Quartz y = 900..1980).
        let lowerDisplayPillAppKit = NSRect(x: 544, y: -73, width: 352, height: 40)
        let lowerDisplayPillQuartz = HUDPointerPassThrough.quartzRect(
            fromAppKitFrame: lowerDisplayPillAppKit,
            primaryDisplayHeight: primaryHeight
        )
        #expect(lowerDisplayPillQuartz == CGRect(x: 544, y: 933, width: 352, height: 40))
        #expect(HUDPointerPassThrough.anyPoint(
            [CGPoint(x: 700, y: 950)],
            overlapsAppKitFrame: lowerDisplayPillAppKit,
            primaryDisplayHeight: primaryHeight
        ))

        // Non-finite inputs never falsely overlap.
        #expect(!HUDPointerPassThrough.anyPoint(
            [CGPoint(x: CGFloat.nan, y: 60), CGPoint(x: 720, y: CGFloat.infinity)],
            overlapsAppKitFrame: primaryPillAppKit,
            primaryDisplayHeight: primaryHeight
        ))
    }

    @MainActor
    @Test("Pill and card yield to a search control, including when the card appears mid-click")
    func hudPointerPassThroughStateTogglesAndRestores() {
        // Real AppKit frames and content, never ordered front. Simulate the host's
        // visible panel list so no screen, AX trust or physical input is needed.
        NSApplication.shared.setActivationPolicy(.prohibited)
        let pill = PillPanel(contentRect: NSRect(x: -900, y: 1030, width: 352, height: 40))
        let card = ResponseCardPanel(contentRect: NSRect(x: -900, y: 982, width: 352, height: 40))
        defer { pill.close(); card.close() }
        let row = PillRowView(frame: NSRect(origin: .zero, size: pill.frame.size))
        pill.contentView = row
        card.contentView = ResponseCardContentView(frame: NSRect(origin: .zero, size: card.frame.size))
        pill.alphaValue = 0.92
        let oldAlpha = pill.alphaValue
        let home = pill.frame
        let area = NSRect(x: -1440, y: 900, width: 1440, height: 900)
        let state = HUDPointerPassThroughState(primaryDisplayHeight: { 900 }, workArea: { _ in area })
        let search = CGPoint(x: -724, y: -150)
        let below = CGPoint(x: -724, y: -102)
        #expect(!pill.isVisible && !card.isVisible)
        #expect(pill.sharingType == .none && card.sharingType == .none)
        #expect(!pill.ignoresMouseEvents && !card.ignoresMouseEvents)

        let miss = state.begin(forQuartzPoints: [CGPoint(x: -1200, y: -140)], visiblePanels: [pill, card])
        #expect(!pill.ignoresMouseEvents && !card.ignoresMouseEvents)
        state.end(miss)

        let first = state.begin(forQuartzPoints: [search], visiblePanels: [pill])
        #expect(!pill.ignoresMouseEvents && pill.alphaValue == oldAlpha)
        #expect(pill.frame != home && area.contains(pill.frame))
        #expect(!card.ignoresMouseEvents && card.alphaValue == 1)
        let nested = state.begin(forQuartzPoints: [search, below], visiblePanels: [pill])
        #expect(!card.ignoresMouseEvents, "A cached, hidden card must stay unchanged")
        state.layout(card, at: card.frame)
        #expect(card.ignoresMouseEvents && card.alphaValue == 0)
        state.end(nested)
        state.end(nested)
        #expect(!card.ignoresMouseEvents && card.alphaValue == 1)
        #expect(pill.frame != home, "Earlier click is still in flight")
        state.end(first)
        #expect(pill.frame == home)
        #expect(!pill.ignoresMouseEvents && pill.alphaValue == oldAlpha)
        #expect(state.activePanelCountForTesting == 0)
        card.ignoresMouseEvents = true
        let preset = state.begin(forQuartzPoints: [below], visiblePanels: [card])
        state.end(preset)
        #expect(card.ignoresMouseEvents && card.alphaValue == 1)
        #expect(!pill.isVisible && !card.isVisible)
    }

    @MainActor
    @Test("An expanding card yields before its new frame becomes live and stays protected until clear")
    func hudPointerPassThroughCardResize() {
        final class ResizeProbe: NSView {
            var protectedAtResize: [Bool] = []
            override func setFrameSize(_ newSize: NSSize) {
                if let window, newSize != frame.size {
                    protectedAtResize.append(window.ignoresMouseEvents && window.alphaValue == 0)
                }
                super.setFrameSize(newSize)
            }
        }
        NSApplication.shared.setActivationPolicy(.prohibited)
        let original = NSRect(x: 544, y: 780, width: 352, height: 40)
        let card = ResponseCardPanel(contentRect: original)
        defer { card.close() }
        let probe = ResizeProbe(frame: NSRect(origin: .zero, size: original.size))
        card.contentView = probe
        let state = HUDPointerPassThroughState(primaryDisplayHeight: { 900 })
        let id = state.begin(forQuartzPoints: [CGPoint(x: 720, y: 140)], visiblePanels: [card])
        #expect(!card.ignoresMouseEvents)
        probe.protectedAtResize.removeAll()
        state.layout(card, at: NSRect(x: 544, y: 736, width: 352, height: 84))
        #expect(card.ignoresMouseEvents && card.alphaValue == 0)
        state.layout(card, at: original)
        #expect(probe.protectedAtResize == [true, true])
        #expect(!card.ignoresMouseEvents && card.alphaValue == 1)
        state.end(id)
    }

    @MainActor
    @Test("A card clamped over the displaced controls yields even when it misses the drag")
    func hudPointerPassThroughClampedCard() {
        NSApplication.shared.setActivationPolicy(.prohibited)
        let area = NSRect(x: 0, y: 56, width: 640, height: 400)
        let home = NSRect(x: 144, y: 408, width: 352, height: 40)
        let pill = PillPanel(contentRect: home)
        let state = HUDPointerPassThroughState(primaryDisplayHeight: { 480 }, workArea: { _ in area })
        let path = InputEngine.interpolatePolyline(start: CGPoint(x: 320, y: 44), waypoints: [],
            end: CGPoint(x: 320, y: 300), totalSteps: 32)
        let drag = state.begin(forQuartzPoints: path, visiblePanels: [pill])

        // A short reply fits below the Pill. A longer one clamps against the bottom edge.
        func frame(_ anchor: NSRect, text: String = "One\nTwo\nThree") -> NSRect {
            ResponseCardController.computeCardFrame(pillFrame: anchor, visibleFrame: area,
                backingScale: 1, text: text, step: nil, speaking: false)
        }
        let tall = frame(pill.frame)
        let short = frame(pill.frame, text: "One")
        #expect(tall.intersects(pill.frame) && !short.intersects(pill.frame))
        #expect(!HUDPointerPassThrough.anyPoint(path, overlapsAppKitFrame: tall, primaryDisplayHeight: 480))
        let card = ResponseCardPanel(contentRect: tall)
        defer { card.close(); pill.close() }
        state.onPillMove = { [weak state] anchor in state?.layout(card, at: frame(anchor)) }
        state.layout(card, at: tall) // First shown mid-drag, before ordering front.
        #expect(card.ignoresMouseEvents && card.alphaValue == 0)
        state.layout(card, at: short)
        #expect(!card.ignoresMouseEvents && card.alphaValue == 1)
        state.layout(card, at: tall)
        #expect(card.ignoresMouseEvents && card.alphaValue == 0)
        let nested = state.begin(forQuartzPoints: [CGPoint(x: 320, y: 380)], visiblePanels: [pill, card])
        state.end(nested)
        #expect(card.ignoresMouseEvents && card.alphaValue == 0)
        #expect(!pill.ignoresMouseEvents && pill.alphaValue == 1)
        state.end(drag)
        #expect(pill.frame == home && card.frame == frame(home))
        #expect(!card.ignoresMouseEvents && card.alphaValue == 1 && state.activePanelCountForTesting == 0)
    }

    @MainActor
    @Test("A five-second horizontal drag keeps the microphone and controls reachable through overlapping bursts")
    func hudPointerPassThroughSustainedOverlap() throws {
        NSApplication.shared.setActivationPolicy(.prohibited)
        let home = NSRect(x: 688, y: 1036, width: 352, height: 40)
        let area = NSRect(x: 0, y: 90, width: 1728, height: 994)
        let pill = PillPanel(contentRect: home)
        let card = ResponseCardPanel(contentRect: home.offsetBy(dx: 0, dy: -48))
        defer { pill.close(); card.close() }
        let row = PillRowView(frame: NSRect(origin: .zero, size: home.size))
        pill.contentView = row
        row.update(micState: .off, taskState: .thinking(step: nil))
        let state = HUDPointerPassThroughState(primaryDisplayHeight: { 1117 }, workArea: { _ in area })
        state.onPillMove = { [weak state] frame in
            state?.layout(card, at: frame.offsetBy(dx: 0, dy: -48))
        }
        let schedule = InputEngine.computeDragSchedule(durationMs: 5_000, waypointCount: 0)
        let points = InputEngine.interpolatePolyline(start: CGPoint(x: 690, y: 52.88),
            waypoints: [], end: CGPoint(x: 1038, y: 52.88), totalSteps: schedule.steps)
        let drag = state.begin(forQuartzPoints: points, visiblePanels: [pill, card])
        let displaced = pill.frame
        #expect(displaced != home && area.contains(displaced))
        #expect(card.frame.maxY + 8 == displaced.minY)
        // Voice starts after the first packet. It must never wait for the drag to end.
        row.update(micState: .listening, taskState: .thinking(step: nil))
        row.layoutSubtreeIfNeeded()
        #expect(row.micButton.currentSymbolName == "mic.fill")
        for sample in points {
            let nested = state.begin(forQuartzPoints: [sample], visiblePanels: [pill, card])
            #expect(pill.frame == displaced && !pill.ignoresMouseEvents && pill.alphaValue == 1)
            for button in [row.stopButton, row.micButton, row.closeButton] {
                let hit = row.hitTest(CGPoint(x: button.frame.midX, y: button.frame.midY))
                #expect(hit === button && button.isEnabled && !button.isHidden)
            }
            state.end(nested)
        }
        state.end(drag)
        #expect(pill.frame == home && card.frame.maxY + 8 == home.minY)

        // A real display/layout change must win over the stale restoration.
        let active = state.begin(forQuartzPoints: points, visiblePanels: [pill])
        let relocated = home.offsetBy(dx: 0, dy: -180)
        state.layout(pill, at: relocated)
        state.end(active)
        #expect(pill.frame == relocated)
        let tiny = HUDPointerPassThroughState(primaryDisplayHeight: { 1117 }, workArea: { _ in relocated })
        #expect(throws: ComputerAPIError.self) {
            _ = try tiny.protect([CGPoint(x: 864, y: 232.88)], visiblePanels: [pill])
        }
        #expect(!pill.ignoresMouseEvents && pill.alphaValue == 1 && pill.frame == relocated)
    }

    @MainActor
    @Test("Only the companion's tagged pointer packets are ignored by interactive HUD controls")
    func hudPointerPassThroughLatePacket() throws {
        NSApplication.shared.setActivationPolicy(.prohibited)
        // These local CGEvents never leave the test process.
        let packet = try #require(CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown,
            mouseCursorPosition: CGPoint(x: 720, y: 54), mouseButton: .left))
        let manual = try #require(NSEvent(cgEvent: packet))
        #expect(!HUDPointerPassThrough.isAgentPointer(manual))
        packet.setIntegerValueField(.eventSourceUserData, value: PhysicalInputMonitor.syntheticEventTag)
        let synthetic = try #require(NSEvent(cgEvent: packet))
        #expect(HUDPointerPassThrough.isAgentPointer(synthetic))
    }

    @MainActor
    @Test("An offscreen search field receives the real InputEngine click after delayed routing")
    func hudPointerPassThroughDelayedClick() async throws {
        // Model the two-window stack in memory. Neither window is ever ordered,
        // no controls receive real mouse events, and the injected event poster
        // only queues coordinates. A successful action receipt alone is not proof.
        NSApplication.shared.setActivationPolicy(.prohibited)
        // The target app occupies Quartz (0, 33, 1728, 994), with a 40 pt toolbar.
        let area = NSRect(x: 0, y: 90, width: 1728, height: 994)
        let frame = NSRect(x: 688, y: 1036, width: 352, height: 40)
        let pill = PillPanel(contentRect: frame)
        defer { pill.close() }
        let bounds = NSRect(origin: .zero, size: frame.size)
        let surface = NativeGlassSurfaceView(frame: bounds, cornerRadius: 20, forceSolid: true)
        let row = PillRowView(frame: bounds)
        row.update(micState: .listening, taskState: .thinking(step: nil))
        row.setFinalizedUserLine("Open the team channel")
        surface.contentHostView.addSubview(row)
        pill.contentView = surface
        surface.layoutSubtreeIfNeeded()
        let search = NSSearchField(frame: bounds)
        search.placeholderString = "Search"
        let searchFrame = NSRect(x: frame.minX, y: area.maxY - 40, width: 352, height: 40)
        let point = CGPoint(x: 864, y: 52.88)
        // Drive the production delivery timer with a deterministic clock.
        typealias Pending = (delayMs: Int, restore: @MainActor @Sendable () -> Void)
        let pending = OSAllocatedUnfairLock<Pending?>(initialState: nil)
        let state = HUDPointerPassThroughState(primaryDisplayHeight: { 1117 }, workArea: { _ in area }) { ms, restore in
            pending.withLock { $0 = (ms, restore) }
        }
        func recipient(_ packet: CGPoint) -> NSView? {
            func local(_ rect: NSRect) -> NSPoint {
                NSPoint(x: packet.x - rect.minX, y: 1117 - packet.y - rect.minY)
            }
            if !pill.ignoresMouseEvents, let hit = surface.hitTest(local(pill.frame)) { return hit }
            return search.hitTest(local(searchFrame))
        }
        // Composite both real, never-ordered views at their current positions.
        // Crop to a 464 x 132 pt region of the synthetic desktop.
        func save(_ phase: String) throws {
            guard ProcessInfo.processInfo.environment["COMPUTER_HUD_TEST_FRAMES"] == "1" else { return }
            let crop = NSRect(x: frame.midX - 232, y: area.maxY - 120, width: 464, height: 132)
            let canvas = try #require(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 928, pixelsHigh: 264,
                bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                colorSpaceName: .calibratedRGB, bytesPerRow: 0, bitsPerPixel: 0))
            canvas.size = crop.size
            NSGraphicsContext.saveGraphicsState()
            defer { NSGraphicsContext.restoreGraphicsState() }
            NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: canvas)
            NSColor.windowBackgroundColor.setFill()
            NSRect(origin: .zero, size: crop.size).fill()
            for (view, rect) in [(search as NSView, searchFrame), (surface, pill.frame)] {
                view.layoutSubtreeIfNeeded()
                let bitmap = try #require(view.bitmapImageRepForCachingDisplay(in: view.bounds))
                view.cacheDisplay(in: view.bounds, to: bitmap)
                bitmap.draw(in: rect.offsetBy(dx: -crop.minX, dy: -crop.minY), from: view.bounds,
                    operation: .sourceOver, fraction: 1, respectFlipped: false, hints: nil)
            }
            let data = try #require(canvas.representation(using: .png, properties: [:]))
            let url = FileManager.default.temporaryDirectory.appendingPathComponent("hud-\(phase)-\(UUID()).png")
            try data.write(to: url, options: .withoutOverwriting)
            print("Offscreen HUD frame \(url.path)")
        }

        let leaseManager = LeaseManager()
        let target = Target(appId: "com.example.search", windowId: "101")
        let lease = try leaseManager.acquire(sessionId: "hud", turnId: "t", workerId: nil,
            mode: .input, target: target, ttlSeconds: 10, cursorScope: .desktop)
        let destination = InputEngine.InputDestination(lease: lease, target: target)
        let policy = PolicyEngine()
        let epoch = FocusEpochTracker()
        let monitor = PhysicalInputMonitor()
        let queue = OSAllocatedUnfairLock(initialState: [CGPoint]())
        let input = InputEngine(
            policy: policy, leaseManager: leaseManager,
            axEngine: AccessibilityEngine(policy: policy, diffEngine: AXDiffEngine(), focusEpoch: epoch),
            captureEngine: ScreenCaptureEngine(policy: policy, focusEpoch: epoch),
            physicalMonitor: monitor,
            sharedPointer: SharedPointerCoordinator(physicalMonitor: monitor, driver: NoOpSharedPointerDriver()),
            focusEpoch: epoch,
            destinationDiagnoser: { _, _ in .valid(anchor: nil, windowBounds: nil) },
            eventPoster: { event in
                if event.type == .leftMouseDown || event.type == .leftMouseUp {
                    let location = event.location
                    queue.withLock { $0.append(location) }
                }
            }
        )

        // Negative control: the identical queued packets hit the HUD without
        // protection. A false green here means this harness cannot catch the bug.
        try await input.performClick(input: destination, at: point, button: .left, clickCount: 1, modifiers: [])
        let baseline = queue.withLock { packets in
            defer { packets.removeAll() }
            return packets
        }
        #expect(baseline.count == 2)
        #expect(baseline.allSatisfy { $0.x == point.x && abs($0.y - point.y) < 0.01 })
        for packet in baseline {
            let hit = try #require(recipient(packet))
            #expect(hit === surface || hit.isDescendant(of: surface))
        }
        try save("before")

        let resolvePanels: @MainActor @Sendable () -> (HUDPointerPassThroughState, [NSPanel]) = {
            (state, [pill])
        }
        input.setHUDPassThroughHook { points in
            try HUDPointerPassThroughState.acquire(for: points, resolve: resolvePanels)
        }
        try await input.performClick(input: destination, at: point, button: .left, clickCount: 1, modifiers: [])
        // Route after the old 25 ms cleanup, instead of checking flags at post.
        let timer = try #require(pending.withLock { $0 })
        if timer.delayMs <= 50 { timer.restore() }
        let queued = queue.withLock { $0 }
        #expect(queued == baseline)
        for packet in queued {
            let hit = try #require(recipient(packet))
            #expect(hit === search || hit.isDescendant(of: search))
        }
        #expect(pill.alphaValue == 1 && !pill.ignoresMouseEvents && !pill.frame.intersects(searchFrame))
        #expect(timer.delayMs <= 200)
        try save("during")
        timer.restore()
        #expect(pill.frame == frame)
        #expect(pill.alphaValue == 1 && !pill.ignoresMouseEvents && !pill.isVisible)
        for button in [row.stopButton, row.micButton, row.closeButton] {
            let center = CGPoint(x: button.frame.midX, y: button.frame.midY)
            #expect(surface.hitTest(center) === button)
        }
        try save("after")

        // No Pill at the original probe, then it appears while the gesture
        // is pending on a surface with no room to move it. The per-packet
        // check must still stop input before it reaches the event poster.
        let tiny = HUDPointerPassThroughState(clearance: input.hudClearance,
            primaryDisplayHeight: { 1117 }, workArea: { _ in frame })
        let burst = tiny.begin(forQuartzPoints: [point], visiblePanels: [])
        tiny.layout(pill, at: frame)
        input.setHUDPassThroughHook(nil)
        queue.withLock { $0.removeAll() }
        do {
            try await input.performClick(input: destination, at: point, button: .left, clickCount: 1, modifiers: [])
            Issue.record("Unexpected input over an unmovable Pill")
        } catch let error as ComputerAPIError {
            #expect(error.code == "stale_observation")
        }
        #expect(queue.withLock { $0.isEmpty })
        #expect(pill.alphaValue == 1 && !pill.ignoresMouseEvents)
        tiny.end(burst)
        try input.hudClearance.validate()
    }

    @Test("InputEngine invokes HUD pass-through hook around click, drag, scroll, mouseDown, mouseUp, and restores on failure")
    func inputEngineInvokesAndRestoresHUDPassThroughHook() async throws {
        let policy = PolicyEngine()
        let leaseMgr = LeaseManager()
        let focusEpoch = FocusEpochTracker()
        let monitor = PhysicalInputMonitor()
        let target = Target(appId: "com.tinyspeck.slackmacgap", windowId: "101")
        let lease = try leaseMgr.acquire(
            sessionId: "sess_hud_passthrough",
            turnId: "turn_1",
            workerId: nil,
            mode: .input,
            target: target,
            ttlSeconds: 10,
            cursorScope: .desktop
        )
        let allowedBounds = Rect(x: 0, y: 0, width: 1440, height: 900)
        let dest = InputEngine.InputDestination(lease: lease, target: target)

        struct PassThroughTrace: Sendable {
            var activePassThrough = false
            var activeWhenEventPosted: [Bool] = []
            var capturedPointBatches: [[CGPoint]] = []
            var restoreCount = 0
        }
        let trace = OSAllocatedUnfairLock(initialState: PassThroughTrace())

        let input = InputEngine(
            policy: policy,
            leaseManager: leaseMgr,
            axEngine: AccessibilityEngine(policy: policy, diffEngine: AXDiffEngine(), focusEpoch: focusEpoch),
            captureEngine: ScreenCaptureEngine(policy: policy, focusEpoch: focusEpoch),
            physicalMonitor: monitor,
            sharedPointer: SharedPointerCoordinator(physicalMonitor: monitor, driver: NoOpSharedPointerDriver()),
            focusEpoch: focusEpoch,
            destinationDiagnoser: { _, _ in
                #expect(trace.withLock { $0.activePassThrough }, "Guard must precede the first destination probe")
                return .valid(anchor: nil, windowBounds: allowedBounds)
            },
            eventPoster: { _ in
                trace.withLock { state in
                    state.activeWhenEventPosted.append(state.activePassThrough)
                }
            },
            hudPassThrough: { points in
                trace.withLock { state in
                    state.capturedPointBatches.append(points)
                    state.activePassThrough = true
                }
                return {
                    trace.withLock { state in
                        state.activePassThrough = false
                        state.restoreCount += 1
                    }
                }
            }
        )

        let hudPoint = CGPoint(x: 720, y: 60)

        // 1. Click (single, double, triple)
        try await input.performClick(input: dest, at: hudPoint, button: .left, clickCount: 1, modifiers: [])
        #expect(trace.withLock { !$0.activePassThrough && $0.restoreCount == 1 })
        try await input.performClick(input: dest, at: hudPoint, button: .left, clickCount: 2, modifiers: [])
        #expect(trace.withLock { !$0.activePassThrough && $0.restoreCount == 2 })
        try await input.performClick(input: dest, at: hudPoint, button: .left, clickCount: 3, modifiers: [])
        #expect(trace.withLock { !$0.activePassThrough && $0.restoreCount == 3 })

        // 2. Scroll
        try input.performScroll(input: dest, at: hudPoint, deltaX: 0, deltaY: -3, modifiers: [])
        #expect(trace.withLock { !$0.activePassThrough && $0.restoreCount == 4 })

        // 3. mouseDown + mouseUp
        try input.performMouseDown(input: dest, at: hudPoint, button: .left, modifiers: [])
        #expect(trace.withLock { !$0.activePassThrough && $0.restoreCount == 5 })
        try input.performMouseUp(input: dest, at: hudPoint, button: .left, modifiers: [])
        #expect(trace.withLock { !$0.activePassThrough && $0.restoreCount == 6 })

        // 4. Drag crossing from below HUD through HUD to above HUD
        try await input.performDrag(
            input: dest,
            label: "Drag",
            from: CGPoint(x: 720, y: 200),
            waypoints: [hudPoint],
            to: CGPoint(x: 720, y: 20),
            button: .left,
            durationMs: 20,
            modifiers: []
        )
        #expect(trace.withLock { !$0.activePassThrough && $0.restoreCount == 7 })
        let dragBatch = trace.withLock { $0.capturedPointBatches.last ?? [] }
        #expect(dragBatch.contains(hudPoint), "Drag pass-through check must include intermediate polyline points")

        // Every synthetic CGEvent posted across all actions ran while HUD pass-through was active!
        let postedFlags = trace.withLock { $0.activeWhenEventPosted }
        #expect(!postedFlags.isEmpty)
        #expect(postedFlags.allSatisfy { $0 }, "HUD pass-through must be active during every posted synthetic pointer event")

        // 5. Cancellation/error mid-click still executes defer restoration deterministically.
        _ = leaseMgr.interruptByUser(reason: "test_cancel")
        let countBeforeFail = trace.withLock { $0.restoreCount }
        do {
            try await input.performClick(input: dest, at: hudPoint, button: .left, clickCount: 1, modifiers: [])
            Issue.record("Expected revoked lease to throw")
        } catch {
            // A revoked lease must not change the operator’s controls.
            #expect(trace.withLock { !$0.activePassThrough && $0.restoreCount == countBeforeFail })
        }

        // Now test a failure AFTER pass-through is acquired (destination becomes stale mid-click
        // on the 3rd validation, after mouseMoved + mouseDown already ran under pass-through).
        let lease2 = try leaseMgr.acquire(
            sessionId: "sess_hud_passthrough_2",
            turnId: "turn_2",
            workerId: nil,
            mode: .input,
            target: target,
            ttlSeconds: 10,
            cursorScope: .desktop
        )
        let dest2 = InputEngine.InputDestination(lease: lease2, target: target)
        struct CancelState: Sendable {
            var active = false
            var restored = false
            var diagnoseCalls = 0
        }
        let cancelTrace = OSAllocatedUnfairLock(initialState: CancelState())
        let input2 = InputEngine(
            policy: policy,
            leaseManager: leaseMgr,
            axEngine: AccessibilityEngine(policy: policy, diffEngine: AXDiffEngine(), focusEpoch: focusEpoch),
            captureEngine: ScreenCaptureEngine(policy: policy, focusEpoch: focusEpoch),
            physicalMonitor: monitor,
            sharedPointer: SharedPointerCoordinator(physicalMonitor: monitor, driver: NoOpSharedPointerDriver()),
            focusEpoch: focusEpoch,
            destinationDiagnoser: { _, _ in
                let call = cancelTrace.withLock { state -> Int in
                    state.diagnoseCalls += 1
                    return state.diagnoseCalls
                }
                if call >= 2 {
                    return .stale(message: "mid-burst occlusion", details: ["reason": .string("occluded")])
                }
                return .valid(anchor: nil, windowBounds: allowedBounds)
            },
            eventPoster: { ev in
                // Invalidate focusEpoch (separate lock from LeaseManager) after mouseDown so
                // the subsequent mouseUp must re-run destinationDiagnoser and throw mid-burst.
                if ev.type == .leftMouseDown {
                    _ = focusEpoch.invalidate()
                }
            },
            hudPassThrough: { _ in
                cancelTrace.withLock { $0.active = true }
                return {
                    cancelTrace.withLock { state in
                        state.active = false
                        state.restored = true
                    }
                }
            }
        )
        do {
            try await input2.performClick(input: dest2, at: hudPoint, button: .left, clickCount: 2, modifiers: [])
            Issue.record("Expected mid-burst stale destination to throw before completing double-click")
        } catch {
            // Expected error mid-burst after pass-through was acquired.
        }
        #expect(cancelTrace.withLock { !$0.active && $0.restored }, "defer MUST restore HUD pass-through on mid-burst error")
    }

    // MARK: - Fix 2: Probe traversal budget bounds

    @Test("TraversalBudget bounds probes to 400 nodes and 150 ms while full observe(ax) is capped at 600 nodes and a 2.5 s deadline")
    func traversalBudgetBoundsProbesWithoutShrinkingFullObserve() {
        let startUptime: TimeInterval = 500.0
        let full = AccessibilityEngine.TraversalBudget.fullObservation(nowUptime: startUptime)
        #expect(full.maxNodes == AccessibilityEngine.maxNodeTraversalCap)
        #expect(full.maxNodes == 600)
        #expect(full.deadlineUptime == startUptime + AccessibilityEngine.fullObservationDeadlineSeconds)
        #expect(full.deadlineUptime == startUptime + 2.5)
        #expect(full.messagingTimeoutSeconds == 1.0)
        #expect(full.perNodeMessagingTimeout == false)
        #expect(!full.isExhausted(nodeCount: 400, nowUptime: startUptime))
        #expect(!full.isExhausted(nodeCount: 599, nowUptime: startUptime))
        #expect(full.isExhausted(nodeCount: 600, nowUptime: startUptime))
        // Wall-clock deadline fires with few nodes visited (hung/slow app): partial tree, truncated.
        #expect(!full.isExhausted(nodeCount: 5, nowUptime: startUptime + 2.49))
        #expect(full.isExhausted(nodeCount: 5, nowUptime: startUptime + 2.5))
        // Additive max_nodes clamping keeps explicit request values inside [1, hardMax].
        #expect(AccessibilityEngine.clampedNodeCap(nil) == 600)
        #expect(AccessibilityEngine.clampedNodeCap(250) == 250)
        #expect(AccessibilityEngine.clampedNodeCap(0) == 1)
        #expect(AccessibilityEngine.clampedNodeCap(1_000_000) == AccessibilityEngine.hardMaxNodeTraversalCap)

        let probe = AccessibilityEngine.TraversalBudget.probe(nowUptime: startUptime)
        #expect(probe.maxNodes == AccessibilityEngine.probeNodeTraversalCap)
        #expect(probe.maxNodes == 400)
        #expect(probe.messagingTimeoutSeconds == 0.15)
        #expect(probe.deadlineUptime == startUptime + 0.15)
        #expect(probe.perNodeMessagingTimeout == true)

        // Within both node and time budget -> not exhausted.
        #expect(!probe.isExhausted(nodeCount: 0, nowUptime: startUptime + 0.05))
        #expect(!probe.isExhausted(nodeCount: 399, nowUptime: startUptime + 0.149))

        // Exhausted on node cap even with plenty of time left.
        #expect(probe.isExhausted(nodeCount: 400, nowUptime: startUptime + 0.01))

        // Exhausted on monotonic deadline even with only 5 nodes visited (slow Electron tree).
        #expect(probe.isExhausted(nodeCount: 5, nowUptime: startUptime + 0.15))
        #expect(probe.isExhausted(nodeCount: 5, nowUptime: startUptime + 0.25))
    }

    @Test("ApplicationMenu.rows enforces probe node cap and monotonic deadline while a larger explicit cap walks beyond 400 items")
    func applicationMenuRowsRespectsProbeNodeCapAndDeadline() {
        let pid: pid_t = 4242
        let target = Target(appId: "com.example.heavy", windowId: "77")
        let window = CursorWindow(pid: pid, id: "77", bounds: CGRect(x: 0, y: 24, width: 1200, height: 800))
        let menuBarWin = CursorWindow(
            pid: 1, id: "10", bounds: CGRect(x: 0, y: 0, width: 1200, height: 24),
            layer: Int(CGWindowLevelForKey(.mainMenuWindow)), ownerName: "Window Server"
        )
        let popupWin = CursorWindow(
            pid: pid, id: "11", bounds: CGRect(x: 100, y: 24, width: 300, height: 700),
            layer: Int(CGWindowLevelForKey(.popUpMenuWindow))
        )

        let barEl = AXUIElementCreateApplication(90_000)
        let appleEl = AXUIElementCreateApplication(90_001)
        let headingEl = AXUIElementCreateApplication(90_002)
        let submenuEl = AXUIElementCreateApplication(90_003)
        let itemCount = 600
        let itemEls = (0..<itemCount).map { AXUIElementCreateApplication(pid_t(91_000 + $0)) }

        var byPid: [pid_t: ApplicationMenu.Item] = [
            90_000: ApplicationMenu.Item(
                pid: pid, role: kAXMenuBarRole, title: nil, enabled: true, hidden: false,
                bounds: Rect(x: 0, y: 0, width: 1200, height: 24),
                children: [appleEl, headingEl]
            ),
            90_002: ApplicationMenu.Item(
                pid: pid, role: kAXMenuBarItemRole, title: "Channels", enabled: true, hidden: false,
                selected: true, bounds: Rect(x: 100, y: 0, width: 80, height: 24),
                children: [submenuEl]
            ),
            90_003: ApplicationMenu.Item(
                pid: pid, role: kAXMenuRole, title: nil, enabled: true, hidden: false,
                bounds: Rect(x: 100, y: 24, width: 300, height: 700),
                children: itemEls
            ),
        ]
        for (idx, _) in itemEls.enumerated() {
            byPid[pid_t(91_000 + idx)] = ApplicationMenu.Item(
                pid: pid, role: kAXMenuItemRole, title: "Item \(idx)", enabled: true, hidden: false,
                bounds: Rect(x: 110, y: 30 + Double(idx % 600), width: 200, height: 20),
                children: []
            )
        }

        let menu = ApplicationMenu(
            target: target,
            policy: PolicyEngine(),
            pid: pid,
            frontmost: pid,
            focusedWindow: "77",
            title: "Heavy Workspace",
            secure: false,
            windows: [popupWin, menuBarWin, window],
            displays: [CGRect(x: 0, y: 0, width: 1200, height: 900)],
            bar: barEl,
            read: { el in
                var key: pid_t = 0
                guard AXUIElementGetPid(el, &key) == .success else { return nil }
                return byPid[key]
            },
            hitTest: { point in
                if point.y < 24 { return headingEl }
                let rowIdx = max(0, min(itemCount - 1, Int(point.y - 40)))
                return itemEls[rowIdx]
            }
        )

        // 1. The default full-observation cap (600) bounds the walk, while an explicit larger
        //    cap (additive max_nodes) still enumerates all 1 + 600 items.
        let defaultRows = menu.rows(maxDepth: 4)
        #expect(defaultRows.count == AccessibilityEngine.maxNodeTraversalCap)
        let fullRows = menu.rows(maxDepth: 4, maxNodes: 2500)
        #expect(fullRows.count == itemCount + 1)

        // 2. Probe node cap (400) bounds enumeration cleanly to 400 rows.
        let cappedRows = menu.rows(maxDepth: 4, maxNodes: AccessibilityEngine.probeNodeTraversalCap)
        #expect(cappedRows.count == AccessibilityEngine.probeNodeTraversalCap)

        // 3. Monotonic deadline stops traversal promptly when simulated time advances past 150 ms.
        var fakeClock: TimeInterval = 100.0
        let deadline = fakeClock + AccessibilityEngine.probeDeadlineSeconds
        let timedRows = menu.rows(
            maxDepth: 4,
            maxNodes: AccessibilityEngine.probeNodeTraversalCap,
            deadlineUptime: deadline,
            nowUptime: {
                let current = fakeClock
                fakeClock += 0.01 // 10 ms per check -> trips 0.15 s deadline after ~15 items
                return current
            }
        )
        #expect(timedRows.count > 0)
        #expect(timedRows.count < 30, "Deadline must halt slow traversal well before the 400-node cap")
    }
}
