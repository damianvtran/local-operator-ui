import AppKit
import CoreGraphics
import Foundation
import Testing
@testable import ComputerCore
@testable import LocalOperatorComputer

/// The operator-visible failure: after an Option+Space turn ended, frozen agent-cursor
/// overlay windows stayed on screen (and survived dismissing the widget). These tests
/// drive the real AppKit panel path and assert the on-screen invariant directly on the
/// window numbers they created: a hidden overlay owns no visible `AgentCursorPanel`.
///
/// Serialized because each test drives the shared `NSApplication`; assertions are scoped
/// to the panel window numbers the test itself observed, so suites that run concurrently
/// (the glide-landing test also orders a real panel) cannot pollute them.
@Suite("Agent cursor overlay teardown", .serialized)
@MainActor
struct CursorOverlayLeakTests {
    /// Bottom-left of the primary display: clear of the HUD pill/card at top-centre.
    private static func point(_ dx: CGFloat, _ dy: CGFloat) -> CGPoint {
        let display = CGDisplayBounds(CGMainDisplayID())
        return CGPoint(x: display.width * dx, y: display.height * dy)
    }

    private func withAccessoryApp() -> Bool {
        guard NSScreen.screens.first != nil else { return false }
        NSApplication.shared.setActivationPolicy(.accessory)
        return true
    }

    private func settle(_ ms: Int) async throws {
        try await Task.sleep(for: .milliseconds(ms))
    }

    @Test("Showing a thinking cursor then hiding it leaves no on-screen panel")
    func showThenHideLeavesNoPanel() async throws {
        guard withAccessoryApp() else { return }
        defer { NSApplication.shared.setActivationPolicy(.prohibited) }
        let overlay = AgentCursorOverlay(isHeadless: false)
        defer { overlay.hideImmediately() }

        overlay.showAction(mode: .thinking, at: Self.point(0.08, 0.85), label: "Thinking", ttlMs: 5_000, scope: .desktop)
        try await settle(200)
        let panel = try #require(overlay.visiblePanelNumberForTesting)
        #expect(AgentCursorPanel.visibleIDs.contains(panel))
        #expect(overlay.snapshot.visible)

        overlay.hide()
        try await settle(200)
        #expect(!AgentCursorPanel.visibleIDs.contains(panel), "hide() must order the overlay's panel out")
        #expect(overlay.visiblePanelNumberForTesting == nil)
        #expect(!overlay.snapshot.visible)
    }

    @Test("Releasing a lease removes its overlay panel from screen")
    func leaseReleaseRemovesOverlay() async throws {
        guard withAccessoryApp() else { return }
        defer { NSApplication.shared.setActivationPolicy(.prohibited) }
        let manager = LeaseManager()
        let clients = LeaseClients(headless: false)
        manager.setRevocationHandler { lease, reason in clients.revoke(lease, reason: reason) {} }
        defer { manager.interruptByUser(scope: .global) }

        let lease = try manager.acquire(
            sessionId: "s1", turnId: "t1", workerId: nil, mode: .input,
            target: Target(appId: "com.example.app"), ttlSeconds: 30, cursorScope: .desktop
        )
        try clients.register(lease, origin: .agentTool, manager: manager) {}
        weak var releasedOverlay: AgentCursorOverlay?
        var panel = ""
        do {
            let overlay = try #require(clients.client(for: lease.leaseId)?.overlay)
            releasedOverlay = overlay
            overlay.showLeaseState(
                mode: .thinking, at: Self.point(0.08, 0.85), label: "Thinking", ttlMs: 30_000,
                scope: .desktop, target: lease.target, anchor: nil, leaseGuard: { true }
            )
            try await settle(200)
            panel = try #require(overlay.visiblePanelNumberForTesting)
        }

        // The HTTP layer releases the lease off the main thread.
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            DispatchQueue.global().async {
                _ = try? manager.release(leaseId: lease.leaseId, sessionId: "s1")
                continuation.resume()
            }
        }
        // The release tail is STILL painting: the retired client is gone from the registry,
        // so only the animation itself holds the overlay alive. When the vsync link did not
        // hold it (its proxy saw the owner weakly), the overlay deallocated on this first
        // tail frame and its still-ordered-front panel outlived it as a frozen window no
        // hide could ever reach again — the operator's stuck cursor after the turn ended.
        try await settle(60)
        #expect(releasedOverlay != nil, "the overlay must survive to paint its own release tail")
        // The release tail is at most readableDuration + fadeDuration (1.62 s).
        try await settle(2_200)
        #expect(!AgentCursorPanel.visibleIDs.contains(panel), "a released lease must leave no overlay panel on screen")
    }

    @Test("A glide in flight when hide arrives still ends hidden")
    func glideInFlightThenHideEndsHidden() async throws {
        guard withAccessoryApp() else { return }
        defer { NSApplication.shared.setActivationPolicy(.prohibited) }
        let overlay = AgentCursorOverlay(isHeadless: false)
        defer { overlay.hideImmediately() }

        // First show snaps (nothing painted yet); the second glides across the display.
        overlay.showAction(mode: .pointer, at: Self.point(0.08, 0.85), label: nil, ttlMs: 5_000, scope: .desktop)
        try await settle(120)
        overlay.showAction(mode: .pointer, at: Self.point(0.80, 0.30), label: nil, ttlMs: 5_000, scope: .desktop)
        #expect(overlay.committedGlideLanding != nil)
        let panel = try #require(overlay.visiblePanelNumberForTesting)

        // Hide from a background thread mid-glide, the way a lease revocation does.
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            DispatchQueue.global().async {
                overlay.hideImmediately()
                continuation.resume()
            }
        }
        #expect(!AgentCursorPanel.visibleIDs.contains(panel), "a hide must order the panel out even mid-glide")
        #expect(overlay.visiblePanelNumberForTesting == nil)
        try await settle(700)
        #expect(!AgentCursorPanel.visibleIDs.contains(panel), "no in-flight glide frame may re-order the panel after a hide")
        #expect(!overlay.snapshot.visible)
    }

    @Test("A single hide clears both the unleased cue and a lease overlay")
    func hideClearsEveryOverlay() async throws {
        guard withAccessoryApp() else { return }
        defer { NSApplication.shared.setActivationPolicy(.prohibited) }
        let manager = LeaseManager()
        let clients = LeaseClients(headless: false)
        manager.setRevocationHandler { lease, reason in clients.revoke(lease, reason: reason) {} }
        defer { manager.interruptByUser(scope: .global) }

        let lease = try manager.acquire(
            sessionId: "s2", turnId: "t2", workerId: nil, mode: .input,
            target: Target(appId: "com.example.app"), ttlSeconds: 30, cursorScope: .desktop
        )
        try clients.register(lease, origin: .agentTool, manager: manager) {}
        let leaseOverlay = try #require(clients.client(for: lease.leaseId)?.overlay)
        leaseOverlay.showLeaseState(
            mode: .thinking, at: Self.point(0.08, 0.85), label: "Thinking", ttlMs: 30_000,
            scope: .desktop, target: lease.target, anchor: nil, leaseGuard: { true }
        )
        try await settle(200)

        // A second, unleased cue (direct_ui /cursor/state) is on screen at the same time.
        let unleasedPoint = Self.point(0.4, 0.4)
        _ = clients.unleased.overlay.apply(params: CursorStateParams(
            mode: .pointer, x: Double(unleasedPoint.x), y: Double(unleasedPoint.y), label: nil
        ))
        try await settle(200)
        let leasePanel = try #require(leaseOverlay.visiblePanelNumberForTesting)
        let unleasedPanel = try #require(clients.unleased.overlay.visiblePanelNumberForTesting)
        #expect(leasePanel != unleasedPanel, "two live overlays own two on-screen panels")
        #expect(AgentCursorPanel.visibleIDs.isSuperset(of: [leasePanel, unleasedPanel]))

        // One authoritative hide (the widget dismissed / turn over) must clear every panel.
        clients.hideAll()
        #expect(!AgentCursorPanel.visibleIDs.contains(leasePanel), "the lease overlay's panel must be ordered out")
        #expect(!AgentCursorPanel.visibleIDs.contains(unleasedPanel), "the unleased cue's panel must be ordered out")
        try await settle(2_200)
        #expect(!AgentCursorPanel.visibleIDs.contains(leasePanel))
        #expect(!AgentCursorPanel.visibleIDs.contains(unleasedPanel))
        #expect(!leaseOverlay.snapshot.visible && !clients.unleased.overlay.snapshot.visible)
    }

    @Test("A host HUD dismissal clears the direct-UI cursor cue, not just the widget")
    func hudDismissalClearsDirectCursorCue() async throws {
        let app = CompanionAppDelegate(options: CompanionLaunchOptions(disableHotkey: true, isHeadless: true))
        let context = AuthenticatedRequestContext(
            requestId: "synthetic", invocationSource: .directUI,
            sessionId: "fixture", turnId: nil, workerId: nil, leaseId: nil, hasValidControlKey: true
        )
        let pill = app.prepareDirectSummon()
        pill.onSubmit?("open slack")
        let submitted = try await app.handleDirectEvents(context: context, params: DirectEventsParams())
        let binding = try #require(submitted.events.first?.bindingId)

        _ = try await app.handleCursorState(
            context: context,
            params: CursorStateParams(mode: .pointer, x: 400, y: 400, label: "cursor")
        )
        #expect(app.unleasedCursorSnapshotForTesting.visible)

        // `/hud/hide` is the host dismissing the widget (`hideHud` in the desktop app).
        _ = try await app.handleHUDHide(context: context, params: HUDHideParams(bindingId: binding))
        #expect(!app.unleasedCursorSnapshotForTesting.visible, "dismissing the widget must clear the cursor cue")

        // An explicit direct_ui hide is also authoritative with no lease in flight: it
        // answers visible=false only because every companion overlay was actually hidden.
        _ = try await app.handleCursorState(
            context: context,
            params: CursorStateParams(mode: .pointer, x: 400, y: 400, label: "cursor")
        )
        #expect(app.unleasedCursorSnapshotForTesting.visible)
        let hid = try await app.handleCursorState(context: context, params: CursorStateParams(mode: .hidden))
        #expect(hid.ok && !hid.visible && hid.mode == .hidden)
        #expect(!app.unleasedCursorSnapshotForTesting.visible)
    }
}
