import CoreGraphics
import Foundation
import Testing
@testable import ComputerCore

@Suite("Native cursor rendering")
struct CursorRenderingTests {
    @Test("Long display-spanning moves stay smooth and never pulse away from the target",
          arguments: [CursorMode.click, .doubleClick])
    func arrival(mode: CursorMode) throws {
        let start = CGPoint(x: -1710, y: -880)
        let end = CGPoint(x: 1500, y: 400)
        let glide = CursorMotion(from: start, to: end, mode: mode, at: 0, reducedMotion: false)
        #expect(glide.travel > 0 && glide.travel < 0.15)
        var previous = start
        for step in 1...7 {
            let frame = glide.frame(at: glide.travel * Double(step) / 8)
            let point = try #require(frame.point)
            #expect(point.x > previous.x && point.x < end.x)
            #expect(point.y > previous.y && point.y < end.y)
            #expect(frame.mode == .pointer && frame.progress == 0 && frame.animating)
            previous = point
        }
        let landed = glide.frame(at: glide.travel)
        #expect(landed.mode == mode && landed.point == end && landed.progress == 0)
        let pulse = glide.frame(at: 0.2)
        #expect(pulse.point == end && pulse.progress > 0 && pulse.progress < 1)
        #expect(!glide.frame(at: 1).animating)
    }

    @Test("Retarget from the painted point, cancel the old click and keep up with a drag stream")
    func rapidRetarget() throws {
        let click = CursorMotion(from: .zero, to: CGPoint(x: 400, y: 40), mode: .click, at: 0, reducedMotion: false)
        let drawn = try #require(click.frame(at: 0.04).point)
        let hover = CursorMotion(from: drawn, to: CGPoint(x: 30, y: 600), mode: .hover, at: 0.04, reducedMotion: false)
        #expect(hover.frame(at: 0.04).point == drawn)
        #expect(hover.frame(at: 0.2).mode == .hover && hover.frame(at: 0.2).progress == 0)

        // InputEngine can emit a new drag sample before a display refresh. Sampling
        // the prior path at each update must not restart a full ease-in indefinitely.
        var position = CGPoint.zero
        for step in 1...20 {
            let target = CGPoint(x: step * 4, y: 0)
            let drag = CursorMotion(from: position, to: target, mode: .dragClosed, at: 0,
                                    reducedMotion: false, trackingDrag: true)
            let next = try #require(drag.frame(at: 0.004).point)
            #expect(next.x > position.x && next.x <= target.x)
            #expect(drag.frame(at: 0.02).point == target)
            position = next
        }
        #expect(position.x > 60)
    }

    @Test("Reduce Motion shows a static acknowledgment, no glide, press loop or spinner")
    func reducedMotion() {
        let target = CGPoint(x: -800, y: -300)
        let motion = CursorMotion(from: .zero, to: target, mode: .click, at: 0, reducedMotion: true)
        let now = motion.frame(at: 0)
        #expect(now.point == target && now.mode == .click && now.progress > 0)
        #expect(now.progress == motion.frame(at: 0.2).progress)
        #expect(motion.frame(at: 0.25).progress == 1 && !motion.frame(at: 0.25).animating)
        for mode in [CursorMode.thinking, .scroll, .pointer, .hover, .typing, .dragOpen, .dragClosed] {
            let still = CursorMotion(from: .zero, to: target, mode: mode, at: 0, reducedMotion: true).frame(at: 0)
            #expect(still.mode == mode && !still.animating && still.point == target)
        }
    }

    @Test("Normal release retires input state synchronously; force hide and new actions supersede the tail")
    func generationAndThinking() throws {
        let gate = CursorOverlayStateGate()
        let point = CGPoint(x: 100, y: 80)
        let first = try #require(gate.beginPresentation(mode: .click, cgPoint: point, label: "Selecting tab", now: 1))
        let thinking = try #require(gate.beginPresentation(mode: .thinking, cgPoint: nil, label: nil,
                                                            now: 1.01, onlyIfVisible: true))
        #expect(thinking.snapshot.label == first.snapshot.label && thinking.effectivePoint == point)
        let finish = try #require(gate.finishNormally())
        #expect(!gate.snapshot.visible && gate.snapshot.mode == .hidden && gate.snapshot.label == nil)
        #expect(!gate.isCurrentGeneration(thinking.generation))
        #expect(gate.finishNormally() == nil)
        #expect(gate.beginPresentation(mode: .thinking, cgPoint: nil, label: nil, onlyIfVisible: true) == nil)
        #expect(gate.beginPresentation(mode: .hover, cgPoint: point, label: nil, leaseCheck: { false }) == nil)
        #expect(gate.isCurrentGeneration(finish.generation))
        let next = try #require(gate.beginPresentation(mode: .pointer, cgPoint: .zero, label: nil, now: 1.1))
        #expect(next.previousPoint == point && !gate.isCurrentGeneration(finish.generation))
        #expect(!gate.interrupt(ifCurrent: finish.generation) && gate.snapshot.visible)
        let tail = try #require(gate.finishNormally())
        #expect(gate.interrupt(ifCurrent: tail.generation))
        #expect(!gate.isCurrentGeneration(tail.generation) && gate.lastPoint == nil)
        _ = gate.beginPresentation(mode: .pointer, cgPoint: point, label: nil)
        let other = try #require(gate.finishNormally())
        gate.beginImmediateHide()
        #expect(!gate.isCurrentGeneration(other.generation) && gate.lastPoint == nil)
        #expect(gate.finishNormally() == nil)
    }

    @Test("A background app chip never reuses an unrelated target, even across thinking transitions")
    func statusOnly() throws {
        let gate = CursorOverlayStateGate()
        _ = gate.beginPresentation(mode: .pointer, cgPoint: CGPoint(x: 200, y: 300), label: "Opening sheet")
        let chip = try #require(gate.beginPresentation(mode: .thinking, cgPoint: nil, label: "Reading window", unanchored: true))
        #expect(chip.effectivePoint == nil && gate.lastPoint == nil)
        let next = try #require(gate.beginPresentation(mode: .thinking, cgPoint: nil, label: nil, onlyIfVisible: true))
        #expect(next.effectivePoint == nil && next.snapshot.label == "Reading window")
    }

    @Test("Background press, focus, key and launch receipts hold just the latest read across release",
          arguments: [CursorMode.thinking, .pointer, .typing, .hover, .click, .doubleClick])
    @MainActor
    func receiptHandoff(mode: CursorMode) throws {
        let gate = CursorOverlayStateGate()
        let point = mode == .thinking ? nil : CGPoint(x: 80, y: 90)
        let action = try #require(gate.beginPresentation(mode: mode, cgPoint: point, label: "Selecting tab",
                                                         now: 1, unanchored: point == nil))
        var receipt = CursorReceipt(at: 1)
        let release = try #require(gate.finishNormally())
        #expect(!gate.snapshot.visible && release.generation != action.generation)
        let tail = CursorVisualTail(submitted: release.submitted, released: 1.01)
        func cue(_ text: String) -> CursorReceipt.ReadCue {
            { _ = gate.beginPresentation(mode: .thinking, cgPoint: nil, label: text, unanchored: true,
                                         expectedGeneration: release.generation) }
        }
        let first = receipt.deferRead(cue("Old"), at: 1.04)
        let next = receipt.deferRead(cue("Latest"), at: 1.08)
        let early = receipt.takeRead(at: 1.7)
        #expect(first && next && receipt.hasPendingRead && early == nil)
        #expect(tail.opacity(at: 1.7, idle: 5, reducedMotion: false) == 1)
        #expect(!gate.snapshot.visible && gate.isCurrentGeneration(release.generation))
        let due = receipt.takeRead(at: 2.05)
        let show = try #require(due)
        show()
        #expect(gate.snapshot.label == "Latest" && gate.snapshot.cgPoint == nil)
        let replay = receipt.takeRead(at: 3)
        let late = receipt.deferRead(cue("Late"), at: 3)
        #expect(!receipt.hasPendingRead && replay == nil && !late)
        gate.beginImmediateHide()
        show()
        #expect(!gate.snapshot.visible)
        _ = gate.beginPresentation(mode: .typing, cgPoint: point, label: "New action")
        show()
        #expect(gate.snapshot.label == "New action")
    }

    @Test("A change at arrival or mid-ripple permanently drops the original window, including after release",
          arguments: [CursorMode.click, .doubleClick])
    func lostClickTarget(mode: CursorMode) throws {
        let rect = CGRect(x: 100, y: 100, width: 980, height: 500)
        let window = CursorWindow(pid: 22, id: "3", bounds: rect)
        let cover = CursorWindow(pid: 77, id: "7", bounds: rect)
        let moved = CursorWindow(pid: 22, id: "3", bounds: rect.offsetBy(dx: 3, dy: 0))
        let other = CursorWindow(pid: 22, id: "9", bounds: rect)
        let point = CGPoint(x: 820, y: 140)
        func resolve(_ stack: [CursorWindow], front: Int32 = 22) -> CursorAnchor? {
            CursorAnchor.resolve(pid: 22, frontmostPID: front, windowID: nil, windowBounds: nil,
                                 point: point, windows: stack, onDisplay: { _ in true })
        }
        let anchor = try #require(resolve([window]))
        let click = CursorClickTarget(anchor: anchor, status: "Sheets · Selecting tab")
        let motion = CursorMotion(from: .zero, to: point, mode: mode, at: 0, reducedMotion: false)
        #expect(!click.lost(at: motion.frame(at: 0.025), isVisible: { _ in Issue.record("In transit"); return false }))
        for sample in [motion.travel, 0.175, 0.28, 0.80] {
            let frame = motion.frame(at: sample)
            #expect(!click.lost(at: frame, isVisible: { $0 == resolve([window]) }))
            for changed in [resolve([cover, window]), resolve([moved]), resolve([other]), resolve([window], front: 77)] {
                #expect(click.lost(at: frame, isVisible: { $0 == changed }))
            }
        }
        for released in [false, true] {
            let gate = CursorOverlayStateGate()
            _ = gate.beginPresentation(mode: mode, cgPoint: point, label: "Selecting tab", now: 1)
            if released { _ = gate.finishNormally() }
            let generation = gate.generation
            #expect(gate.dropAnchor(ifCurrent: generation, status: click.status))
            #expect(gate.lastPoint == nil && gate.isCurrentGeneration(generation))
            #expect(gate.snapshot.mode == (released ? .hidden : .thinking))
            #expect(gate.snapshot.label == (released ? nil : click.status))
            _ = gate.beginPresentation(mode: .pointer, cgPoint: .zero, label: "New action")
            #expect(!gate.dropAnchor(ifCurrent: generation, status: click.status) && gate.lastPoint == .zero)
        }
    }

    @Test("Short release is readable, long actions do not restart, and HID input cuts off every frame")
    func normalTail() {
        let tail = CursorVisualTail(submitted: 1, released: 1.01)
        let cleanup: Set<CGEventType> = [.leftMouseUp, .rightMouseUp, .otherMouseUp, .keyUp, .flagsChanged]
        let cleanupIdle = CursorVisualTail.idleDuration { cleanup.contains($0) ? 0 : 2 }
        #expect(tail.opacity(at: 1.85, idle: cleanupIdle, reducedMotion: false) == 1)
        for human in [CGEventType.keyDown, .mouseMoved, .leftMouseDown, .rightMouseDown, .scrollWheel] {
            let idle = CursorVisualTail.idleDuration { $0 == human ? 0 : 2 }
            #expect(tail.opacity(at: 1.85, idle: idle, reducedMotion: false) == 0)
        }
        let fade = tail.opacity(at: 2.11, idle: 2, reducedMotion: false)
        #expect(fade > 0 && fade < 1)
        #expect(tail.opacity(at: 2.11, idle: 2, reducedMotion: true) == 0)
        #expect(tail.opacity(at: 2.2, idle: 2, reducedMotion: false) == 0)
        #expect(tail.opacity(at: 1.02, idle: 0.001, reducedMotion: false) == 0)
        #expect(tail.opacity(at: 1.9, idle: 0.1, reducedMotion: true) == 0)
        let old = CursorVisualTail(submitted: 1, released: 4)
        #expect(old.opacity(at: 4.13, idle: 2, reducedMotion: false) == 0)
    }

    @Test("Long badges stay within negative-origin screens at all four corners without covering the target")
    func badgePlacement() {
        let screen = CGRect(x: -1536, y: -960, width: 1536, height: 960)
        for x in [screen.minX, screen.midX, screen.maxX - 1] {
            for y in [screen.minY, screen.midY, screen.maxY - 1] {
                let pt = CGPoint(x: x, y: y)
                let badge = CursorBadgeLayout.rect(at: pt, in: screen, width: 700)
                #expect(screen.insetBy(dx: 5, dy: 5).contains(badge.offsetBy(dx: x, dy: y)))
                #expect(!badge.intersects(CGRect(x: -19, y: -19, width: 38, height: 38)))
            }
        }
    }
}
