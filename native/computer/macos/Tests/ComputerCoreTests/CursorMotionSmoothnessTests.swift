import CoreGraphics
import Foundation
import Testing
@testable import ComputerCore
@testable import LocalOperatorComputer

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

    @Test("The pre-event wait is the glide's own travel law, one frame short of arrival")
    func preEventWaitFollowsTravelLaw() throws {
        let frame = CursorMotion.frameInterval
        for distance in [1.0, 24, 150, 264, 400, 600, 900, 1200, 1500, 3000] as [CGFloat] {
            let travel = CursorMotion.travelTime(forDistance: distance)
            let wait = CursorMotion.preEventWait(forDistance: distance)
            let waitMs = InputEngine.preEventGlideWaitMs(from: .zero, to: CGPoint(x: distance, y: 0))
            // The wait is the travel law less one display frame: no second timing curve.
            #expect(wait > 0 && wait < travel)
            #expect(abs((travel - wait) - frame) < 1e-9)
            #expect(abs(Double(waitMs) - wait * 1000) <= 1.0)
            // The click receipt starts on arrival, so it trails the OS event by at most one
            // frame even on a display-spanning hop (433 ms late under the old 30-80 ms sleep).
            let receiptLagMs = travel * 1000 - Double(waitMs)
            #expect(receiptLagMs >= 0 && receiptLagMs <= 80)
            // When the event fires the cursor is already on its target, not a quarter along.
            let motion = CursorMotion(from: .zero, to: CGPoint(x: distance, y: 0), mode: .pointer, at: 0,
                                      reducedMotion: false)
            let atEvent = try #require(motion.frame(at: wait).point)
            #expect(atEvent.x >= distance * 0.93)
        }
        #expect(CursorMotion.preEventWait(forDistance: 0) == 0)
        #expect(InputEngine.preEventGlideWaitMs(from: .zero, to: .zero) == 0)
        // The old 30-80 ms sleep fired a 400 pt click at 54 ms with the cursor 25 % along.
        let hop400 = InputEngine.preEventGlideWaitMs(from: .zero, to: CGPoint(x: 400, y: 0))
        let hop1200 = InputEngine.preEventGlideWaitMs(from: .zero, to: CGPoint(x: 1200, y: 0))
        #expect(hop400 >= 150 && hop400 <= 167)
        #expect(hop1200 >= 480 && hop1200 <= 500)
    }

    @Test("A carried-velocity bow that leaves the exposed plane snaps instead of vanishing mid-hop")
    func bowedPathConfinedToExposure() throws {
        // Exposure 1600x1200 with a 24x24 occluder at (190, 502) that neither straight
        // segment's box touches, while the bowed Hermite path crosses it (round-1 repro).
        let screen = CGRect(x: 0, y: 0, width: 1600, height: 1200)
        let target = CursorWindow(pid: 10, id: "10", bounds: screen)
        let occluder = CursorWindow(pid: 20, id: "20", bounds: CGRect(x: 190, y: 502, width: 24, height: 24))
        let anchor = CursorAnchor(point: CGPoint(x: 900, y: 600), window: target)
        let exposure = try #require(CursorExposure(anchor: anchor, windows: [occluder, target], screen: screen))
        let open = try #require(CursorExposure(anchor: anchor, windows: [target], screen: screen))

        let glide = CursorMotion(from: CGPoint(x: 100, y: 600), to: CGPoint(x: 900, y: 600), mode: .pointer,
                                 at: 0, reducedMotion: false)
        #expect(abs(glide.travel - 1.5 * 800 / CursorMotion.peakSpeed) < 1e-9)
        let now = 0.05
        let origin = try #require(glide.frame(at: now).point)
        #expect(abs(origin.x - 148.6) < 0.01 && origin.y == 600)
        let destination = CGPoint(x: 189, y: 200)
        var bowed = glide.retargeted(to: destination, mode: .pointer, at: now, reducedMotion: false)
        #expect(abs(bowed.travel - 1.5 * hypot(destination.x - origin.x, destination.y - origin.y) / CursorMotion.peakSpeed) < 1e-9)
        #expect(bowed.travel > 0.16 && bowed.travel < 0.17)
        // The straight segment is clear of the occluder, so the straight-box test passed...
        #expect(exposure.allowsTravel(from: origin, to: destination))
        // ...but the carried-velocity bow reaches x = 207.3 and its frame at t = 50 ms
        // (202.4, 514.4) lies inside the occluder at x >= 190, y >= 502.
        let apex = try #require(bowed.frame(at: now + 0.083).point)
        #expect(apex.x > 207 && apex.x < 208)
        let occludedFrame = try #require(bowed.frame(at: now + 0.05).point)
        #expect(abs(occludedFrame.x - 202.4) < 0.1 && abs(occludedFrame.y - 514.4) < 0.1)
        #expect(!exposure.contains(occludedFrame))
        bowed.confine(to: exposure)
        #expect(bowed.travel == 0)
        #expect(bowed.frame(at: now).point == destination)
        #expect(bowed.velocity(at: now) == .zero)

        // The same bowed path inside an unoccluded plane still glides: the check rejects the
        // bow, not the retarget.
        var clear = glide.retargeted(to: destination, mode: .pointer, at: now, reducedMotion: false)
        let travel = clear.travel
        clear.confine(to: open)
        #expect(clear.travel == travel)
    }
}
