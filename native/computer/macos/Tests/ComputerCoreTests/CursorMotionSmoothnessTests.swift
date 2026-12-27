import CoreGraphics
import Foundation
import Testing
@testable import ComputerCore

/// Frame-level invariants for the agent cursor glide: the operator-visible failure was a
/// cursor that reached its target quickly but read as steppy — a few very large per-frame
/// jumps on long hops, and a stop-and-reaccelerate at every new target in a fast action loop.
@Suite("Cursor glide smoothness")
struct CursorMotionSmoothnessTests {
    private static let frame: TimeInterval = 1.0 / 60.0

    private static func sampledPeakStep(_ motion: CursorMotion, from start: TimeInterval, to end: TimeInterval) -> CGFloat {
        var previous = motion.frame(at: start).point ?? .zero
        var peak: CGFloat = 0
        var time = start + Self.frame
        while time <= end {
            let point = motion.frame(at: time).point ?? .zero
            peak = max(peak, hypot(point.x - previous.x, point.y - previous.y))
            previous = point
            time += Self.frame
        }
        return peak
    }

    @Test("Travel time grows with distance under a bounded peak speed")
    func distanceProportionalTravel() throws {
        var last: TimeInterval = 0
        for distance in [1.0, 40, 120, 300, 600, 1000, 2000] as [CGFloat] {
            let travel = CursorMotion.travelTime(forDistance: distance)
            #expect(travel >= CursorMotion.minimumTravel && travel <= CursorMotion.maximumTravel)
            #expect(travel >= last)
            last = travel
            let motion = CursorMotion(from: .zero, to: CGPoint(x: distance, y: 0), mode: .click, at: 0, reducedMotion: false)
            #expect(motion.travel == travel)
            let peakStep = Self.sampledPeakStep(motion, from: 0, to: travel)
            // Frame-to-frame displacement never exceeds the per-frame speed budget, except on
            // the longest hops where `maximumTravel` caps the duration so arrival stays quick.
            let peakSpeed = 1.5 * distance / CGFloat(travel)
            #expect(peakStep <= peakSpeed / 60 + 1.0)
            if travel < CursorMotion.maximumTravel {
                #expect(peakSpeed <= CursorMotion.peakSpeed + 1.0)
            }
        }
        // A display-spanning hop now spreads over dozens of frames instead of ~8.
        let span = CursorMotion(from: .zero, to: CGPoint(x: 1500, y: 0), mode: .click, at: 0, reducedMotion: false)
        #expect(span.travel >= 0.4)
    }

    @Test("Retargeting mid-glide keeps position and velocity continuous")
    func retargetContinuity() throws {
        let first = CursorMotion(from: .zero, to: CGPoint(x: 600, y: 0), mode: .click, at: 0, reducedMotion: false)
        #expect(first.travel == CursorMotion.travelTime(forDistance: 600))
        let now = 0.12
        let before = try #require(first.frame(at: now).point)
        let entry = first.velocity(at: now)
        #expect(entry.x > 1000)

        let next = first.retargeted(to: CGPoint(x: 1000, y: 200), mode: .hover, at: now, reducedMotion: false)
        #expect(next.frame(at: now).point == before)
        // Same velocity leaving the retarget as before it: no stop-and-reaccelerate.
        #expect(abs(next.velocity(at: now).x - entry.x) < 0.01)
        #expect(abs(next.velocity(at: now).y - entry.y) < 0.01)
        // The first frame after retargeting advances like the last frame before it.
        let step = hypot(
            (next.frame(at: now + Self.frame).point?.x ?? .nan) - before.x,
            (next.frame(at: now + Self.frame).point?.y ?? .nan) - before.y
        )
        #expect(abs(step - hypot(entry.x, entry.y) * CGFloat(Self.frame)) < 3.0)
        #expect(next.frame(at: now + next.travel).point == CGPoint(x: 1000, y: 200))
        #expect(next.frame(at: now + next.travel - 0.001).animating)
    }

    @Test("A carried velocity can bend the path but never overshoot the target")
    func retargetNeverOvershoots() throws {
        // Hit peak speed heading right, then retarget to points behind, beside and near.
        let first = CursorMotion(from: .zero, to: CGPoint(x: 800, y: 0), mode: .pointer, at: 0, reducedMotion: false)
        let now = 0.17
        let origin = try #require(first.frame(at: now).point)
        let entry = first.velocity(at: now)
        #expect(entry.x > 2000)
        for target in [CGPoint(x: origin.x - 60, y: origin.y),
                       CGPoint(x: origin.x - 400, y: origin.y + 120),
                       CGPoint(x: origin.x + 40, y: origin.y - 300),
                       CGPoint(x: origin.x + 12, y: origin.y + 6)] {
            let next = first.retargeted(to: target, mode: .pointer, at: now, reducedMotion: false)
            let dx = target.x - origin.x
            let dy = target.y - origin.y
            let distance = hypot(dx, dy)
            let carried = next.velocity(at: now)
            #expect(hypot(carried.x, carried.y) * CGFloat(next.travel) <= CursorMotion.maximumCarry * distance + 0.01)
            var time = now
            while time <= now + next.travel + 0.001 {
                let point = try #require(next.frame(at: time).point)
                let projection = ((point.x - origin.x) * dx + (point.y - origin.y) * dy) / distance
                let sideways = abs((point.x - origin.x) * dy - (point.y - origin.y) * dx) / distance
                // Never passes the destination along the path of travel, and the bow stays
                // bounded by what the carried speed can cover inside one travel.
                #expect(projection <= distance + 0.01)
                #expect(sideways <= CGFloat(next.travel) * hypot(entry.x, entry.y) + 0.01)
                time += Self.frame
            }
            #expect(next.frame(at: now + next.travel).point == target)
        }
    }

    @Test("A receipt for the same destination keeps the in-flight path and arrival time")
    func sameDestinationReceipt() throws {
        let glide = CursorMotion(from: .zero, to: CGPoint(x: 500, y: 60), mode: .pointer, at: 0, reducedMotion: false)
        let arrival = glide.travel
        let receipt = glide.retargeted(to: CGPoint(x: 500, y: 60), mode: .click, at: arrival * 0.4, reducedMotion: false)
        #expect(receipt.travel == arrival)
        #expect(receipt.frame(at: arrival * 0.4).mode == .pointer)
        #expect(receipt.frame(at: arrival - 0.001).animating)
        let landed = receipt.frame(at: arrival)
        #expect(landed.mode == .click && landed.point == CGPoint(x: 500, y: 60) && landed.progress == 0)
        let ripple = receipt.frame(at: arrival + 0.17)
        #expect(ripple.progress > 0.4 && ripple.progress < 0.6)
        // Once landed, a fresh receipt at the same point restarts the arrival effect now.
        let again = receipt.retargeted(to: CGPoint(x: 500, y: 60), mode: .click, at: arrival + 0.2, reducedMotion: false)
        #expect(again.travel == 0 && again.frame(at: arrival + 0.2).progress == 0)
    }

    @Test("A burst of targets reads as one continuous gesture, not stop-and-go hops")
    func burstContinuity() throws {
        let targets = [
            CGPoint(x: 120, y: 80), CGPoint(x: 380, y: 140), CGPoint(x: 460, y: 420),
            CGPoint(x: 900, y: 520), CGPoint(x: 1040, y: 300), CGPoint(x: 1340, y: 340),
        ]
        var motion = CursorMotion(from: .zero, to: targets[0], mode: .pointer, at: 0, reducedMotion: false)
        let arrivals = (1..<targets.count).map { Double($0) * 0.09 }
        var ratios: [CGFloat] = []
        var next = 0
        var time = Self.frame
        var previous = CGPoint.zero
        var minimumStep = CGFloat.infinity
        let burstEnd = try #require(arrivals.last)
        while time <= burstEnd {
            while next < arrivals.count, time >= arrivals[next] {
                let before = motion.velocity(at: time)
                motion = motion.retargeted(to: targets[next + 1], mode: .pointer, at: time, reducedMotion: false)
                let after = motion.velocity(at: time)
                let beforeSpeed = hypot(before.x, before.y)
                if beforeSpeed > 1 {
                    ratios.append(hypot(after.x, after.y) / beforeSpeed)
                }
                next += 1
            }
            let point = try #require(motion.frame(at: time).point)
            let step = hypot(point.x - previous.x, point.y - previous.y)
            if time > 0.05 { minimumStep = min(minimumStep, step) }
            previous = point
            time += Self.frame
        }
        #expect(!ratios.isEmpty)
        // Velocity never collapses at a retarget: the cursor keeps flowing between actions.
        #expect(ratios.allSatisfy { $0 > 0.85 })
        #expect(minimumStep > 1.5)
        // And it still lands exactly on the final target once the burst ends.
        let final = try #require(targets.last)
        #expect(motion.frame(at: burstEnd + motion.travel).point == final)
    }

    @Test("Reduce Motion, drag tracking and exposure confinement keep their exact behaviour")
    func preservedSemantics() throws {
        let reduced = CursorMotion(from: .zero, to: CGPoint(x: 400, y: 0), mode: .click, at: 0, reducedMotion: true)
        #expect(reduced.travel == 0 && reduced.frame(at: 0).point == CGPoint(x: 400, y: 0))
        let reducedRetarget = reduced.retargeted(to: CGPoint(x: 10, y: 10), mode: .pointer, at: 0.05, reducedMotion: true)
        #expect(reducedRetarget.travel == 0 && reducedRetarget.frame(at: 0.05).point == CGPoint(x: 10, y: 10))
        #expect(reducedRetarget.velocity(at: 0.05) == .zero)

        let drag = CursorMotion(from: .zero, to: CGPoint(x: 40, y: 0), mode: .dragClosed, at: 0,
                                reducedMotion: false, trackingDrag: true)
        #expect(drag.travel == 1.0 / 60)
        #expect(drag.frame(at: 1.0 / 120).point == CGPoint(x: 20, y: 0))
        let dragged = drag.retargeted(to: CGPoint(x: 60, y: 0), mode: .dragClosed, at: 0.008,
                                      reducedMotion: false, trackingDrag: true)
        #expect(dragged.travel == 1.0 / 60)
        let midway = try #require(dragged.frame(at: 0.008).point)
        #expect(abs(midway.x - 19.2) < 0.001 && midway.y == 0)
        #expect(dragged.frame(at: 0.008 + 1.0 / 60).point == CGPoint(x: 60, y: 0))

        // An intervening sheet snaps a retargeted path to its validated destination without replay.
        let screen = CGRect(x: 0, y: 0, width: 600, height: 300)
        let target = CursorWindow(pid: 10, id: "10", bounds: screen)
        let sheet = CursorWindow(pid: 10, id: "11", bounds: CGRect(x: 290, y: 0, width: 20, height: 300))
        let anchor = CursorAnchor(point: CGPoint(x: 500, y: 100), window: target)
        let moving = CursorMotion(from: CGPoint(x: 100, y: 100), to: CGPoint(x: 250, y: 100), mode: .pointer, at: 0,
                                  reducedMotion: false)
        var retargeted = moving.retargeted(to: anchor.point, mode: .click, at: 0.05, reducedMotion: false)
        #expect(retargeted.travel > 0 && retargeted.frame(at: 0.05).mode == .pointer)
        retargeted.confine(to: try #require(CursorExposure(anchor: anchor, windows: [sheet, target], screen: screen)))
        #expect(retargeted.travel == 0 && retargeted.frame(at: 0.05).point == anchor.point)
        #expect(retargeted.velocity(at: 0.05) == .zero)
    }
}
