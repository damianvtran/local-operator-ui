import CoreGraphics
import Foundation
import Testing
@testable import ComputerCore
@testable import LocalOperatorComputer

@Suite("Reading cue preserves the agent cursor position")
struct ReadingCueAnchorTests {
    private let target = Target(appId: "com.example.Editor", windowId: "41")
    private let window = CursorWindow(pid: 17, id: "41", bounds: CGRect(x: 30, y: 50, width: 600, height: 400))

    private func anchor(at point: CGPoint) -> CursorAnchor? {
        CursorAnchor.resolve(
            pid: window.pid, frontmostPID: window.pid, windowID: window.id, windowBounds: nil,
            point: point, windows: [window], scope: .app, onDisplay: { _ in true }
        )
    }

    @Test("Anchoring succeeds at a point inside the target window and fails outside it")
    func anchoringGeometry() {
        let button = CGPoint(x: 420, y: 220)
        #expect(anchor(at: button)?.point == button)
        #expect(anchor(at: CGPoint(x: 900, y: 220)) == nil)
    }

    @Test("A reading cue after an action keeps the action point instead of moving to the window centre")
    @MainActor
    func readingCueKeepsPreviousPoint() throws {
        let overlay = AgentCursorOverlay(isHeadless: true)
        let window = self.window
        let button = CGPoint(x: 420, y: 220)
        let centre = CGPoint(x: window.bounds.midX, y: window.bounds.midY)
        #expect(button != centre)
        let pressed = try #require(anchor(at: button))
        overlay.showAction(mode: .click, at: pressed.point, label: "Press", scope: .app,
                           target: target, anchor: pressed)
        let previous = try #require(overlay.snapshot.cgPoint)
        #expect(previous == button)

        var fallbackAsked = false
        let readAnchor = CursorReadAnchor.resolve(
            previousPoint: previous,
            anchorAt: { point in self.anchor(at: point) },
            fallback: {
                fallbackAsked = true
                return self.anchor(at: centre)
            }
        )
        let resolved = try #require(readAnchor)
        #expect(!fallbackAsked, "the point-less window-centre anchor must not be used when the previous point anchors")
        #expect(resolved.point == button)

        let context = AuthenticatedRequestContext(
            requestId: "req-reading", invocationSource: .agentTool, sessionId: "session-reading",
            turnId: nil, workerId: nil, leaseId: "lease-reading", hasValidControlKey: false,
            cursorScope: .app
        )
        let ticket = CursorReadTicket(context: context, epoch: 0, generation: overlay.stateGeneration)
        overlay.showReading(at: resolved.point, label: "Reading", ticket: ticket, scope: .app,
                            target: target, anchor: resolved, valid: { true })
        #expect(overlay.snapshot.visible && overlay.snapshot.mode == .thinking)
        #expect(overlay.snapshot.cgPoint == button)
    }

    @Test("A first show, or a previous point that no longer anchors, falls back to the window-centre anchor")
    func readingCueFallsBack() throws {
        let window = self.window
        let centre = CGPoint(x: window.bounds.midX, y: window.bounds.midY)
        let centreAnchor = try #require(anchor(at: centre))
        var anchorAtPoints: [CGPoint] = []

        let first = CursorReadAnchor.resolve(
            previousPoint: nil,
            anchorAt: { point in anchorAtPoints.append(point); return anchor(at: point) },
            fallback: { centreAnchor }
        )
        #expect(first == centreAnchor)
        #expect(anchorAtPoints.isEmpty, "with no previous point the point-less anchor is used directly")

        // The cursor last showed over a different window: that point is outside this one.
        let elsewhere = CGPoint(x: 900, y: 220)
        let relocated = CursorReadAnchor.resolve(
            previousPoint: elsewhere,
            anchorAt: { point in anchorAtPoints.append(point); return anchor(at: point) },
            fallback: { centreAnchor }
        )
        #expect(relocated == centreAnchor)
        #expect(anchorAtPoints == [elsewhere])
    }
}
