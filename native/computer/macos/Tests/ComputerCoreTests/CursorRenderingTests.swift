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
        #expect(!gate.interruptTail(ifCurrent: finish.generation) && gate.snapshot.visible)
        let tail = try #require(gate.finishNormally())
        #expect(gate.interruptTail(ifCurrent: tail.generation))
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
