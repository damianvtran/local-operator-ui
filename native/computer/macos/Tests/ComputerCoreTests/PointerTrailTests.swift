import CoreGraphics
import Foundation
import Testing
@testable import ComputerCore
@testable import LocalOperatorComputer

/// Passive pointer trail ring buffer + `user_pointer` protocol surface tests.

private func jsonObject<T: Encodable>(_ value: T) throws -> [String: Any] {
    let data = try JSONEncoder().encode(value)
    return try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
}

private let accessibilityGranted = PermissionsStatus(
    accessibility: .granted, screenRecording: .granted, microphone: .granted, input: .granted
)

// MARK: - PointerTrail ring buffer

@Test("trail configuration defaults to 10 s / 600 points and clamps its span to 5...30 s")
func pointerTrailConfigurationClamps() {
    let defaults = PointerTrailConfiguration.default
    #expect(defaults.spanSeconds == 10)
    #expect(defaults.pointCap == 600)
    #expect(PointerTrailConfiguration(spanSeconds: 1).spanSeconds == 5)
    #expect(PointerTrailConfiguration(spanSeconds: 100).spanSeconds == 30)
    #expect(PointerTrailConfiguration(spanSeconds: .nan).spanSeconds == 10)
    #expect(PointerTrailConfiguration(spanSeconds: 15).spanSeconds == 15)
    #expect(PointerTrail().configuration.spanSeconds == 10)
}

@Test("trail appends a sample only after >= 2 pt of motion or >= 40 ms elapsed")
func pointerTrailDownSamples() {
    let trail = PointerTrail()
    trail.recordPointer(at: CGPoint(x: 10, y: 10), t: 0)
    #expect(trail.count == 1)

    // Moved ~1.1 pt in 20 ms: below both thresholds -> dropped.
    trail.recordPointer(at: CGPoint(x: 11, y: 10.5), t: 0.020)
    #expect(trail.count == 1)

    // Barely moved, but 40 ms elapsed since the last stored sample -> appended.
    trail.recordPointer(at: CGPoint(x: 10.5, y: 10), t: 0.040)
    #expect(trail.count == 2)

    // Moved exactly 2 pt within 5 ms -> appended (distance threshold alone).
    trail.recordPointer(at: CGPoint(x: 12.5, y: 10), t: 0.045)
    #expect(trail.count == 3)

    // 0.5 pt in 5 ms -> dropped.
    trail.recordPointer(at: CGPoint(x: 13, y: 10), t: 0.050)
    #expect(trail.count == 3)

    // Out-of-order timestamp is ignored (never reorders the trail).
    trail.recordPointer(at: CGPoint(x: 100, y: 100), t: 0.010)
    #expect(trail.count == 3)
    #expect(trail.latest?.x == 12.5)
}

@Test("trail keeps only the requested time window inside the configured span")
func pointerTrailTimeWindow() {
    let trail = PointerTrail(configuration: PointerTrailConfiguration(spanSeconds: 5))
    for i in 0...9 {
        trail.recordPointer(at: CGPoint(x: Double(i) * 10, y: 0), t: Double(i))
    }
    // Time eviction on append: points older than 9 - 5 = 4 s are gone.
    #expect(trail.count == 6)

    let full = trail.snapshot(spanSeconds: 5, now: 9)
    #expect(full.spanSeconds == 5)
    #expect(full.points.map(\.x) == [40, 50, 60, 70, 80, 90])
    #expect(full.points.first?.t == 4)

    let short = trail.snapshot(spanSeconds: 2, now: 9)
    #expect(short.spanSeconds == 2)
    #expect(short.points.map(\.x) == [70, 80, 90])

    // Requested span beyond the buffer span is clipped to the buffer.
    let clipped = trail.snapshot(spanSeconds: 30, now: 9)
    #expect(clipped.spanSeconds == 5)
    #expect(clipped.points.count == 6)

    // Non-positive request -> empty snapshot.
    #expect(trail.snapshot(spanSeconds: 0, now: 9).points.isEmpty)
    #expect(trail.snapshot(spanSeconds: -3, now: 9).points.isEmpty)

    // Snapshot far in the future: every stored point is stale.
    let stale = trail.snapshot(spanSeconds: 5, now: 20)
    #expect(stale.points.isEmpty)
    #expect(stale.bbox == nil)
}

@Test("trail enforces the hard point cap by evicting the oldest samples")
func pointerTrailPointCapEviction() {
    let trail = PointerTrail(configuration: PointerTrailConfiguration(spanSeconds: 30, pointCap: 5))
    for i in 0..<12 {
        trail.recordPointer(at: CGPoint(x: Double(i) * 10, y: 0), t: Double(i) * 0.1)
    }
    #expect(trail.count == 5)
    #expect(trail.latest?.x == 110)
    let snapshot = trail.snapshot(spanSeconds: 30, now: 1.2)
    #expect(snapshot.points.map(\.x) == [70, 80, 90, 100, 110])
}

@Test("trail records click markers and the bounding box of its window")
func pointerTrailClicksAndBBox() {
    let trail = PointerTrail()
    trail.recordPointer(at: CGPoint(x: 100, y: 200), t: 0)
    trail.recordPointer(at: CGPoint(x: 140, y: 260), t: 0.1)
    // Below both down-sample thresholds, but a click always carries its own point.
    trail.recordClick(at: CGPoint(x: 140.5, y: 260), t: 0.12, button: .left)
    trail.recordClick(at: CGPoint(x: 120, y: 240), t: 0.2, button: .right)
    trail.recordClick(at: CGPoint(x: 120, y: 240), t: 0.25, button: .other)

    let snapshot = trail.snapshot(spanSeconds: 10, now: 0.3)
    #expect(snapshot.points.count == 5)
    #expect(snapshot.clicks.map(\.button) == [.left, .right, .other])
    #expect(snapshot.clicks[0].x == 140.5)
    #expect(snapshot.clicks[0].y == 260)
    #expect(snapshot.clicks[0].t == 0.12)
    #expect(snapshot.bbox == CGRect(x: 100, y: 200, width: 40.5, height: 60))

    // A narrow window clips older clicks and points together.
    let narrow = trail.snapshot(spanSeconds: 0.06, now: 0.3)
    #expect(narrow.clicks.map(\.button) == [.other])
    #expect(narrow.bbox == CGRect(x: 120, y: 240, width: 0, height: 0))
}

@Test("trail emits a dwell anchor only for stops of at least 400 ms inside the anchor radius")
func pointerTrailDwellAnchors() {
    let trail = PointerTrail()
    trail.recordPointer(at: CGPoint(x: 50, y: 50), t: 0)
    // Resting 0.2 s: inside the radius, below the dwell threshold.
    trail.recordPointer(at: CGPoint(x: 50.5, y: 50.5), t: 0.2)
    #expect(trail.snapshot(spanSeconds: 10, now: 0.2).dwells.isEmpty)
    // Still resting at 0.5 s: the stop now qualifies and anchors on the arrival point.
    trail.recordPointer(at: CGPoint(x: 50, y: 50.2), t: 0.5)
    let resting = trail.snapshot(spanSeconds: 10, now: 0.6)
    #expect(resting.dwells.count == 1)
    let dwell = try? #require(resting.dwells.first)
    #expect(dwell?.x == 50)
    #expect(dwell?.y == 50)
    #expect(dwell?.start == 0)
    #expect(dwell?.end == 0.5)
    #expect(dwell.map { $0.duration(at: 0.9) } == 0.5)

    // Leaving the radius closes the dwell and opens a new anchor; a brief pause there is not a dwell.
    trail.recordPointer(at: CGPoint(x: 90, y: 90), t: 0.6)
    trail.recordPointer(at: CGPoint(x: 90.5, y: 90), t: 0.8)
    #expect(trail.snapshot(spanSeconds: 10, now: 0.8).dwells.count == 1)
    // Resting at the new anchor for >= 0.4 s records a second dwell.
    trail.recordPointer(at: CGPoint(x: 90, y: 90), t: 1.1)
    let two = trail.snapshot(spanSeconds: 10, now: 1.1)
    #expect(two.dwells.count == 2)
    #expect(two.dwells.last?.x == 90)
    #expect(two.dwells.last?.start == 0.6)
    #expect(two.dwells.last?.end == 1.1)

    // A dwell that ended before the requested window is excluded.
    #expect(trail.snapshot(spanSeconds: 0.2, now: 1.1).dwells.count == 1)
}

@Test("trail closes a qualifying rest on departure when no later event lands inside the radius")
func pointerTrailDwellOnDeparture() throws {
    // Clean rest-then-depart, the real-mouse case: a resting pointer emits nothing, and the
    // first event after the rest is usually far outside the radius.
    let trail = PointerTrail()
    trail.recordPointer(at: CGPoint(x: 50, y: 50), t: 0)
    trail.recordPointer(at: CGPoint(x: 90, y: 90), t: 0.6)
    let departed = trail.snapshot(spanSeconds: 10, now: 0.6)
    #expect(departed.dwells.count == 1)
    let first = try #require(departed.dwells.first)
    #expect(first.x == 50)
    #expect(first.y == 50)
    #expect(first.start == 0)
    // `end` is the last timestamp observed inside the radius, never the 0.6 departure.
    #expect(first.end == 0)
    #expect(first.duration(at: 0.6) == 0)

    // A second qualifying rest after departing records a second dwell, and none is duplicated.
    trail.recordPointer(at: CGPoint(x: 150, y: 150), t: 1.3)
    let two = trail.snapshot(spanSeconds: 10, now: 1.3)
    #expect(two.dwells.count == 2)
    let second = try #require(two.dwells.last)
    #expect(second.x == 90)
    #expect(second.y == 90)
    #expect(second.start == 0.6)
    #expect(second.end == 0.6)

    // Departure before the threshold emits nothing; the rest that follows the move still does.
    let quick = PointerTrail()
    quick.recordPointer(at: CGPoint(x: 20, y: 20), t: 0)
    quick.recordPointer(at: CGPoint(x: 60, y: 60), t: 0.3)
    #expect(quick.snapshot(spanSeconds: 10, now: 0.3).dwells.isEmpty)
    quick.recordPointer(at: CGPoint(x: 60.5, y: 60), t: 0.8)
    let afterMove = quick.snapshot(spanSeconds: 10, now: 0.8)
    #expect(afterMove.dwells.count == 1)
    #expect(afterMove.dwells.first?.x == 60)
    #expect(afterMove.dwells.first?.start == 0.3)
    #expect(afterMove.dwells.first?.end == 0.8)

    // An in-radius sample before departing bounds `end` and yields a measured duration.
    let mixed = PointerTrail()
    mixed.recordPointer(at: CGPoint(x: 50, y: 50), t: 0)
    mixed.recordPointer(at: CGPoint(x: 50.5, y: 50.5), t: 0.3) // inside, still below threshold
    mixed.recordPointer(at: CGPoint(x: 90, y: 90), t: 0.5)
    let mixedDwells = mixed.snapshot(spanSeconds: 10, now: 0.5).dwells
    #expect(mixedDwells.count == 1)
    let mixedDwell = try #require(mixedDwells.first)
    #expect(mixedDwell.start == 0)
    #expect(mixedDwell.end == 0.3)
    #expect(abs(mixedDwell.duration(at: 0.5) - 0.3) < 0.000_001)

    // In-radius jitter after a dwell was emitted keeps extending that one dwell.
    let jitter = PointerTrail()
    jitter.recordPointer(at: CGPoint(x: 10, y: 10), t: 0)
    jitter.recordPointer(at: CGPoint(x: 10.4, y: 10), t: 0.45)
    jitter.recordPointer(at: CGPoint(x: 10.2, y: 10.3), t: 0.7)
    let jittered = jitter.snapshot(spanSeconds: 10, now: 0.7)
    #expect(jittered.dwells.count == 1)
    #expect(jittered.dwells.first?.start == 0)
    #expect(jittered.dwells.first?.end == 0.7)
}

@Test("trail clear drops samples, clicks, dwells and the current position")
func pointerTrailClear() {
    let trail = PointerTrail()
    trail.recordPointer(at: CGPoint(x: 10, y: 20), t: 1)
    trail.recordClick(at: CGPoint(x: 30, y: 40), t: 1.1, button: .left)
    #expect(trail.latest == PointerTrailPoint(x: 30, y: 40, t: 1.1))
    #expect(trail.currentPosition(now: 2) == CGPoint(x: 30, y: 40))

    trail.clear()
    #expect(trail.isEmpty)
    #expect(trail.count == 0)
    #expect(trail.latest == nil)
    #expect(trail.currentPosition(now: 2) == nil)
    let snapshot = trail.snapshot(spanSeconds: 10, now: 2)
    #expect(snapshot.points.isEmpty)
    #expect(snapshot.clicks.isEmpty)
    #expect(snapshot.dwells.isEmpty)
    #expect(snapshot.bbox == nil)

    // A cleared trail starts a fresh dwell anchor on the next sample.
    trail.recordPointer(at: CGPoint(x: 200, y: 200), t: 3)
    trail.recordPointer(at: CGPoint(x: 200, y: 200), t: 3.5)
    #expect(trail.snapshot(spanSeconds: 10, now: 3.5).dwells.first?.start == 3)

    // currentPosition returns nil once the newest sample is outside the configured span.
    #expect(trail.currentPosition(now: 100) == nil)
}

@Test("trail tolerates non-finite input and concurrent recording/snapshotting")
func pointerTrailConcurrentAccess() {
    let trail = PointerTrail()
    trail.recordPointer(at: CGPoint(x: CGFloat.nan, y: 1), t: 1)
    trail.recordPointer(at: CGPoint(x: 1, y: 1), t: .infinity)
    trail.recordClick(at: CGPoint(x: CGFloat.infinity, y: 1), t: 1, button: .left)
    #expect(trail.isEmpty)

    DispatchQueue.concurrentPerform(iterations: 8) { worker in
        for i in 0..<200 {
            let t = Double(i) * 0.01
            trail.recordPointer(at: CGPoint(x: Double(worker) * 5 + Double(i) * 3, y: Double(i)), t: t)
            if i % 50 == 0 {
                trail.recordClick(at: CGPoint(x: 10, y: 10), t: t, button: .left)
            }
            if i % 25 == 0 {
                _ = trail.snapshot(spanSeconds: 5, now: t + 0.005)
            }
        }
    }
    #expect(trail.count > 0)
    #expect(trail.count <= PointerTrailConfiguration.default.pointCap)
}

// MARK: - PhysicalInputMonitor wiring

@Test("monitor records physical events into the trail and excludes synthetic agent events")
func monitorTrailExcludesSyntheticEvents() {
    let trail = PointerTrail()
    let monitor = PhysicalInputMonitor(pointerState: SharedPointerState(), pointerTrail: trail)
    let bounds = [CGRect(x: 0, y: 0, width: 1440, height: 900)]
    monitor.armForTesting(initialPointerLocation: CGPoint(x: 10, y: 10), displayBounds: bounds)

    // Synthetic agent events (InputEngine stamps syntheticEventTag) never reach the trail.
    monitor.processCGEvent(
        type: .mouseMoved, location: CGPoint(x: 300, y: 300), deltaX: 5, deltaY: 5,
        userData: PhysicalInputMonitor.syntheticEventTag, displayBounds: bounds, nowUptime: 1.0
    )
    #expect(trail.isEmpty)

    // Physical move -> one sample at the tracked physical location.
    monitor.processCGEvent(
        type: .mouseMoved, location: CGPoint(x: 300, y: 300), deltaX: 5, deltaY: 5,
        userData: 0, displayBounds: bounds, nowUptime: 1.1
    )
    #expect(trail.count == 1)
    #expect(trail.latest?.x == 300)
    #expect(trail.latest?.y == 300)
    #expect(trail.latest?.t == 1.1)

    // Dragged moves are samples too; synthetic drags are ignored.
    monitor.processCGEvent(
        type: .leftMouseDragged, location: CGPoint(x: 340, y: 300), deltaX: 40, deltaY: 0,
        userData: PhysicalInputMonitor.syntheticEventTag, displayBounds: bounds, nowUptime: 1.15
    )
    #expect(trail.count == 1)
    monitor.processCGEvent(
        type: .leftMouseDragged, location: CGPoint(x: 340, y: 300), deltaX: 40, deltaY: 0,
        userData: 0, displayBounds: bounds, nowUptime: 1.2
    )
    #expect(trail.count == 2)

    // Physical button-down events become click markers.
    monitor.processCGEvent(
        type: .leftMouseDown, location: CGPoint(x: 340, y: 300), deltaX: 0, deltaY: 0,
        userData: 0, displayBounds: bounds, nowUptime: 1.3
    )
    monitor.processCGEvent(
        type: .rightMouseDown, location: CGPoint(x: 345, y: 300), deltaX: 0, deltaY: 0,
        userData: 0, displayBounds: bounds, nowUptime: 1.4
    )
    monitor.processCGEvent(
        type: .otherMouseDown, location: CGPoint(x: 350, y: 300), deltaX: 0, deltaY: 0,
        userData: 0, displayBounds: bounds, nowUptime: 1.5
    )
    monitor.processCGEvent(
        type: .leftMouseDown, location: CGPoint(x: 360, y: 300), deltaX: 0, deltaY: 0,
        userData: PhysicalInputMonitor.syntheticEventTag, displayBounds: bounds, nowUptime: 1.6
    )
    let snapshot = trail.snapshot(spanSeconds: 10, now: 1.7)
    #expect(snapshot.clicks.map(\.button) == [.left, .right, .other])
    #expect(snapshot.clicks.map(\.x) == [340, 345, 350])

    // stop() clears the trail (monitor stops / lease disarmed / companion tears down).
    monitor.stop()
    #expect(trail.isEmpty)
}

@Test("monitor disarming and idle hide paths clear the trail; an active lease keeps it")
func monitorTrailClearedOnDisarmAndHide() {
    let trail = PointerTrail()
    let monitor = PhysicalInputMonitor(pointerState: SharedPointerState(), pointerTrail: trail)
    let bounds = [CGRect(x: 0, y: 0, width: 1440, height: 900)]
    monitor.armForTesting(initialPointerLocation: CGPoint(x: 10, y: 10), displayBounds: bounds)
    monitor.processCGEvent(
        type: .mouseMoved, location: CGPoint(x: 100, y: 100), deltaX: 1, deltaY: 1,
        userData: 0, displayBounds: bounds, nowUptime: 2.0
    )
    #expect(trail.count == 1)

    // Armed: a hide never discards trail data an active lease still owns.
    monitor.clearPointerTrailIfIdle()
    #expect(trail.count == 1)

    // Explicit clear always clears.
    monitor.clearPointerTrail()
    #expect(trail.isEmpty)

    monitor.processCGEvent(
        type: .mouseMoved, location: CGPoint(x: 200, y: 200), deltaX: 1, deltaY: 1,
        userData: 0, displayBounds: bounds, nowUptime: 2.1
    )
    #expect(trail.count == 1)

    // Disarming through the lease path (setLeaseActive(false)) clears the trail.
    monitor.setLeaseActive(false)
    #expect(trail.isEmpty)
    #expect(!monitor.isArmed)
}

// MARK: - Protocol surface

@Test("user_pointer wire shape encodes x/y/display_id/element with explicit nulls and round-trips")
func userPointerWireShape() throws {
    let element = UserPointerElement(appId: "com.apple.finder", role: "AXButton", name: "Desktop")
    let context = UserPointerContext(x: 412.5, y: 220, displayId: "1", element: element)
    let obj = try jsonObject(context)
    #expect(Set(obj.keys) == ["x", "y", "display_id", "element"])
    #expect(obj["x"] as? Double == 412.5)
    #expect(obj["y"] as? Double == 220)
    #expect(obj["display_id"] as? String == "1")
    let elementObj = try #require(obj["element"] as? [String: Any])
    #expect(Set(elementObj.keys) == ["app_id", "role", "name"])
    #expect(elementObj["app_id"] as? String == "com.apple.finder")
    #expect(elementObj["role"] as? String == "AXButton")
    #expect(elementObj["name"] as? String == "Desktop")
    let decoder = JSONDecoder()
    #expect(try decoder.decode(UserPointerContext.self, from: JSONEncoder().encode(context)) == context)

    // Unknown display/element are explicit JSON nulls and decode back to nil.
    let bare = UserPointerContext(x: 1, y: 2, displayId: nil, element: nil)
    let bareObj = try jsonObject(bare)
    #expect(Set(bareObj.keys) == ["x", "y", "display_id", "element"])
    #expect(bareObj["display_id"] is NSNull)
    #expect(bareObj["element"] is NSNull)
    let bareDecoded = try decoder.decode(UserPointerContext.self, from: JSONEncoder().encode(bare))
    #expect(bareDecoded == bare)
    #expect(bareDecoded.displayId == nil)
    #expect(bareDecoded.element == nil)

    // Unknown role/name are explicit nulls inside element.
    let unnamed = UserPointerElement(appId: "pid:42", role: nil, name: nil)
    let unnamedObj = try jsonObject(unnamed)
    #expect(Set(unnamedObj.keys) == ["app_id", "role", "name"])
    #expect(unnamedObj["role"] is NSNull)
    #expect(unnamedObj["name"] is NSNull)
    #expect(try decoder.decode(UserPointerElement.self, from: JSONEncoder().encode(unnamed)) == unnamed)
}

@Test("status includes user_pointer resolved through a fake hit-test and omits it when unavailable")
func statusIncludesUserPointer() async throws {
    UserPointerProbe.resetCache()
    let displays = [
        DisplayInfo(
            displayId: "1",
            bounds: Rect(x: 0, y: 0, width: 1440, height: 900),
            nativeWidth: 2880, nativeHeight: 1800, scaleX: 2, scaleY: 2
        ),
        DisplayInfo(
            displayId: "2",
            bounds: Rect(x: 1440, y: 0, width: 1920, height: 1080),
            nativeWidth: 1920, nativeHeight: 1080, scaleX: 1, scaleY: 1
        ),
    ]
    let fakeElement = UserPointerElement(appId: "com.apple.TextEdit", role: "AXTextArea", name: "Untitled")
    let fakeReader: UserPointerProbe.ElementReader = { point, _ in
        point == CGPoint(x: 100, y: 120) ? fakeElement : nil
    }
    let hitElement = await UserPointerProbe.elementUnderPointer(
        at: CGPoint(x: 100, y: 120), now: 200, reader: fakeReader
    )
    #expect(hitElement == fakeElement)

    let context = try #require(UserPointerComposer.context(
        point: CGPoint(x: 100, y: 120), displays: displays, element: hitElement
    ))
    #expect(context.displayId == "1")
    #expect(context.element == fakeElement)

    // Display lookup follows the display that contains the pointer, and is nil off-display.
    #expect(UserPointerComposer.displayID(for: CGPoint(x: 1500, y: 500), displays: displays) == "2")
    #expect(UserPointerComposer.displayID(for: CGPoint(x: 5000, y: 500), displays: displays) == nil)
    #expect(UserPointerComposer.context(point: nil, displays: displays, element: hitElement) == nil)
    #expect(UserPointerComposer.context(point: CGPoint(x: CGFloat.nan, y: 0), displays: displays, element: nil) == nil)

    let status = StatusResult(
        permissions: accessibilityGranted,
        frontmostAppId: "com.apple.TextEdit",
        secureInput: false,
        displays: displays,
        activeLease: nil,
        listening: false,
        captureTier: 0,
        userPointer: context
    )
    let obj = try jsonObject(status)
    let pointerObj = try #require(obj["user_pointer"] as? [String: Any])
    #expect(Set(pointerObj.keys) == ["x", "y", "display_id", "element"])
    #expect(pointerObj["x"] as? Double == 100)
    #expect(pointerObj["y"] as? Double == 120)
    #expect(pointerObj["display_id"] as? String == "1")
    let elementObj = try #require(pointerObj["element"] as? [String: Any])
    #expect(elementObj["app_id"] as? String == "com.apple.TextEdit")
    #expect(elementObj["role"] as? String == "AXTextArea")
    #expect(elementObj["name"] as? String == "Untitled")
    let decoded = try JSONDecoder().decode(StatusResult.self, from: JSONEncoder().encode(status))
    #expect(decoded.userPointer == context)
    #expect(decoded == status)

    // A status without pointer context omits the key (additive for older hosts/clients).
    let bare = StatusResult(
        permissions: accessibilityGranted,
        frontmostAppId: nil,
        displays: [],
        activeLease: nil,
        listening: false,
        captureTier: 0
    )
    #expect(try jsonObject(bare)["user_pointer"] == nil)
    let bareDecoded = try JSONDecoder().decode(StatusResult.self, from: JSONEncoder().encode(bare))
    #expect(bareDecoded.userPointer == nil)
    #expect(bareDecoded == bare)
}

@Test("pointer hit-test is bounded: a stalled reader yields nil within its budget")
func pointerHitTestIsBounded() async {
    UserPointerProbe.resetCache()
    let slowReader: UserPointerProbe.ElementReader = { _, _ in
        Thread.sleep(forTimeInterval: 0.6)
        return UserPointerElement(appId: "late.app", role: "AXButton", name: "late")
    }
    let started = Date()
    let element = await UserPointerProbe.elementUnderPointer(
        at: CGPoint(x: 700, y: 700), budget: 0.05, now: 300, reader: slowReader
    )
    let elapsed = Date().timeIntervalSince(started)
    #expect(element == nil)
    #expect(elapsed < 0.5)

    // A fast reader inside the budget returns its element.
    UserPointerProbe.resetCache()
    let fastReader: UserPointerProbe.ElementReader = { _, _ in
        UserPointerElement(appId: "fast.app", role: "AXButton", name: "fast")
    }
    let fast = await UserPointerProbe.elementUnderPointer(
        at: CGPoint(x: 710, y: 710), budget: 0.5, now: 400, reader: fastReader
    )
    #expect(fast?.appId == "fast.app")

    // Non-finite points never reach the reader.
    let nonFinite = await UserPointerProbe.elementUnderPointer(
        at: CGPoint(x: CGFloat.nan, y: 0), now: 500, reader: fastReader
    )
    #expect(nonFinite == nil)
}

@Test("live system-wide hit-test returns within its budget on this host")
func liveSystemWideHitTestIsBounded() async {
    UserPointerProbe.resetCache()
    let started = Date()
    _ = await UserPointerProbe.elementUnderPointer(at: CGPoint(x: 400, y: 300), budget: 0.3, now: 600)
    #expect(Date().timeIntervalSince(started) < 1.5)
}

@Test("observe accepts pointer_history_s in 0...max span and rejects out-of-range values")
func observePointerHistoryValidation() throws {
    let decoder = JSONDecoder()
    let params = try decoder.decode(
        ObserveParams.self, from: Data(#"{"mode":"screenshot","pointer_history_s":10}"#.utf8)
    )
    #expect(params.pointerHistoryS == 10)
    try params.validatePointerHistory()

    let absent = try decoder.decode(ObserveParams.self, from: Data(#"{"mode":"screenshot"}"#.utf8))
    #expect(absent.pointerHistoryS == nil)
    try absent.validatePointerHistory()

    try ObserveParams(mode: .screenshot, pointerHistoryS: 0).validatePointerHistory()
    try ObserveParams(mode: .screenshot, pointerHistoryS: 30).validatePointerHistory()
    #expect(ComputerProtocol.maxPointerHistorySeconds == 30)

    let tooHigh = ObserveParams(mode: .screenshot, pointerHistoryS: 30.5)
    #expect(throws: ComputerAPIError.self) { try tooHigh.validatePointerHistory() }
    let negative = ObserveParams(mode: .screenshot, pointerHistoryS: -1)
    #expect(throws: ComputerAPIError.self) { try negative.validatePointerHistory() }
    do {
        try tooHigh.validatePointerHistory()
        Issue.record("expected invalid_params")
    } catch let error as ComputerAPIError {
        #expect(error.httpStatus == 400)
        #expect(error.code == "invalid_params")
    }
}

@Test("observation result carries user_pointer and pointer_trail with age-based t_ms")
func observationPointerTrailPayload() throws {
    let trail = PointerTrail()
    trail.recordPointer(at: CGPoint(x: 100, y: 200), t: 9.5)
    trail.recordClick(at: CGPoint(x: 140, y: 260), t: 9.75, button: .left)
    let now = 10.0
    let snapshot = trail.snapshot(spanSeconds: 10, now: now)
    let payload = try #require(UserPointerComposer.trailPayload(from: snapshot, spanSeconds: 10))
    #expect(payload.spanS == 10)
    #expect(payload.points.count == 2)
    #expect(payload.points.map(\.tMs) == [500, 250])
    #expect(payload.clicks.map(\.tMs) == [250])
    #expect(payload.bbox == Rect(x: 100, y: 200, width: 40, height: 60))
    // No history requested -> no payload.
    #expect(UserPointerComposer.trailPayload(from: snapshot, spanSeconds: 0) == nil)

    let context = UserPointerContext(x: 140, y: 260, displayId: "2", element: nil)
    let base = ObservationResult(
        observationId: "obs_ptr", target: nil, capturedAt: 1, mode: .screenshot, tree: nil, frame: nil
    )
    let obs = base.withPointerContext(userPointer: context, pointerTrail: payload)
    let obj = try jsonObject(obs)
    let pointerObj = try #require(obj["user_pointer"] as? [String: Any])
    #expect(pointerObj["display_id"] as? String == "2")
    #expect(pointerObj["element"] is NSNull)
    let trailObj = try #require(obj["pointer_trail"] as? [String: Any])
    #expect(Set(trailObj.keys) == ["span_s", "points", "clicks", "bbox"])
    #expect(trailObj["span_s"] as? Double == 10)
    let points = try #require(trailObj["points"] as? [[String: Any]])
    #expect(points.count == 2)
    #expect(Set(points[0].keys) == ["x", "y", "t_ms"])
    #expect(points[0]["x"] as? Double == 100)
    #expect(points[0]["y"] as? Double == 200)
    #expect(points[0]["t_ms"] as? Int == 500)
    #expect(points[1]["t_ms"] as? Int == 250)
    let clicks = try #require(trailObj["clicks"] as? [[String: Any]])
    #expect(clicks.count == 1)
    #expect(Set(clicks[0].keys) == ["x", "y", "t_ms"])
    #expect(clicks[0]["x"] as? Double == 140)
    #expect(clicks[0]["t_ms"] as? Int == 250)
    let bbox = try #require(trailObj["bbox"] as? [String: Any])
    #expect(Set(bbox.keys) == ["x", "y", "width", "height"])
    #expect(bbox["x"] as? Double == 100)
    #expect(bbox["width"] as? Double == 40)
    #expect(bbox["height"] as? Double == 60)

    let decoded = try JSONDecoder().decode(ObservationResult.self, from: JSONEncoder().encode(obs))
    #expect(decoded.userPointer == context)
    #expect(decoded.pointerTrail == payload)
    #expect(decoded == obs)

    // An empty trail still returns pointer_trail when history was requested, with null bbox.
    let emptySnapshot = PointerTrail().snapshot(spanSeconds: 10, now: 5)
    let emptyPayload = try #require(UserPointerComposer.trailPayload(from: emptySnapshot, spanSeconds: 10))
    #expect(emptyPayload.points.isEmpty)
    #expect(emptyPayload.clicks.isEmpty)
    #expect(emptyPayload.bbox == nil)
    let emptyObj = try jsonObject(emptyPayload)
    #expect(emptyObj["bbox"] is NSNull)

    // Without pointer context the additive keys are absent (exact legacy key set preserved).
    let plainObj = try jsonObject(base)
    #expect(plainObj["user_pointer"] == nil)
    #expect(plainObj["pointer_trail"] == nil)
    #expect(try JSONDecoder().decode(ObservationResult.self, from: JSONEncoder().encode(base)) == base)
}

@Test("pointer_trail payload carries dwell anchors and omits the key when there are none")
func pointerTrailDwellPayload() throws {
    let trail = PointerTrail()
    trail.recordPointer(at: CGPoint(x: 50, y: 50), t: 0)
    trail.recordPointer(at: CGPoint(x: 50.5, y: 50), t: 0.3)
    trail.recordPointer(at: CGPoint(x: 150, y: 150), t: 0.9)
    let snapshot = trail.snapshot(spanSeconds: 10, now: 1.0)
    let payload = try #require(UserPointerComposer.trailPayload(from: snapshot, spanSeconds: 10))
    let dwells = try #require(payload.dwells)
    #expect(dwells.count == 1)
    #expect(dwells[0].x == 50)
    #expect(dwells[0].y == 50)
    #expect(dwells[0].startMs == 1000)
    #expect(dwells[0].endMs == 700)
    #expect(dwells[0].durationMs == 300)

    let obj = try jsonObject(payload)
    let dwellObjs = try #require(obj["dwells"] as? [[String: Any]])
    #expect(Set(dwellObjs[0].keys) == ["x", "y", "start_ms", "end_ms", "duration_ms"])
    #expect(dwellObjs[0]["start_ms"] as? Int == 1000)
    #expect(dwellObjs[0]["duration_ms"] as? Int == 300)

    let roundTripped = try JSONDecoder().decode(PointerTrailPayload.self, from: JSONEncoder().encode(payload))
    #expect(roundTripped == payload)
    #expect(roundTripped.dwells == dwells)

    // No dwells -> the key is absent, so the legacy key set is unchanged for empty trails.
    let empty = try #require(
        UserPointerComposer.trailPayload(from: PointerTrail().snapshot(spanSeconds: 10, now: 5), spanSeconds: 10)
    )
    #expect(empty.dwells == nil)
    #expect((try jsonObject(empty))["dwells"] == nil)
    #expect(PointerTrailPayload(spanS: 1, points: [], clicks: [], bbox: nil, dwells: []).dwells == nil)
}

@Test("default capabilities, discovery record and status advertise user_pointer")
func userPointerCapabilityAdvertised() throws {
    #expect(ComputerProtocol.defaultCapabilities.contains("user_pointer"))
    let record = DiscoveryRecord(
        instanceId: "inst-user-pointer",
        pid: 1,
        port: 1,
        sessionKey: String(repeating: "b", count: 64),
        startedAt: 0,
        heartbeatAt: 0
    )
    #expect(record.capabilities.contains("user_pointer"))
    let status = StatusResult(
        permissions: accessibilityGranted,
        frontmostAppId: nil,
        displays: [],
        activeLease: nil,
        listening: false,
        captureTier: 0
    )
    #expect(status.capabilities.contains("user_pointer"))
    let recordObj = try jsonObject(record)
    #expect((recordObj["capabilities"] as? [String])?.contains("user_pointer") == true)
    let statusObj = try jsonObject(status)
    #expect((statusObj["capabilities"] as? [String])?.contains("user_pointer") == true)
}
