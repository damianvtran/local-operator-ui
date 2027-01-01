import ApplicationServices
import CoreGraphics
import CoreText
import Foundation
import os
import Testing
@testable import ComputerCore
@testable import LocalOperatorComputer

@Suite("Last-mile input validation")
struct LastMileDispatchTests {
    @Test("An AX field cannot be repurposed or retired during the last provider read")
    func recheckAX() throws {
        let observations = AXDiffEngine()
        let ax = AccessibilityEngine(policy: PolicyEngine(), diffEngine: observations, focusEpoch: FocusEpochTracker())
        let target = Target(appId: "com.example.rows", windowId: "42")
        // A local, unresolvable handle; no AX read or dispatch to an OS process.
        let handle = AXUIElementCreateApplication(.max)
        func field(_ name: String) -> AXControl {
            AXControl(element: handle, role: "AXTextField", subrole: nil, title: nil,
                      description: nil, identifier: nil, placeholder: name)
        }
        let search = field("Search")
        let node = RawAXNode(identityKey: "field", parentIdentityKey: nil, index: 0, role: "AXTextField",
            name: nil, value: nil, enabled: true, focused: true, bounds: nil, actions: [])
        let ref = try #require(observations.buildTree(target: target, observationId: "first", rawNodes: [node],
            requestedDiff: false, baseObservationId: nil, controls: ["field": search]).tree.nodes.first?.ref)
        var accepted = 0
        func dispatch(_ read: () -> AXControl?) throws {
            try ax.validateAXDispatch(target: target, ref: ref, control: search, background: false,
                                     read: read, checkLease: { accepted += 1 })
        }
        try dispatch { search }
        #expect(accepted == 1)
        #expect(throws: ComputerAPIError.self) { try dispatch { field("Composer") } }
        #expect(throws: ComputerAPIError.self) { try dispatch { nil } }
        #expect(throws: ComputerAPIError.self) {
            try dispatch { observations.invalidate(target: target); return search }
        }
        #expect(accepted == 1)
    }

    // Synthetic, never-presented window. The two rows differ only at the far end
    // of their label; one uniform pixel under the hotspot cannot distinguish them.
    private func window(changed: Bool, unrelated: Bool, hover: Bool = false,
                        selected: Bool = false, shifted: Bool = false) throws -> CGImage {
        let ctx = try #require(CGContext(data: nil, width: 200, height: 100, bitsPerComponent: 8,
            bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        ctx.setFillColor(gray: selected ? 0.2 : (hover ? 0.8 : 1), alpha: 1)
        ctx.fill(CGRect(x: 0, y: 0, width: 200, height: 100))
        let attributes: [CFString: Any] = [
            kCTFontAttributeName: CTFontCreateWithName("Helvetica" as CFString, 14, nil),
            kCTForegroundColorAttributeName: CGColor(gray: selected ? 1 : 0, alpha: 1),
        ]
        let text = try #require(CFAttributedStringCreate(nil, (changed ? "Row 129" : "Row 123") as CFString,
                                                       attributes as CFDictionary))
        ctx.textPosition = CGPoint(x: 20, y: shifted ? 65 : 70)
        CTLineDraw(CTLineCreateWithAttributedString(text), ctx)
        ctx.setFillColor(gray: 0, alpha: 1)
        if unrelated { ctx.fill(CGRect(x: 20, y: 10, width: 58, height: 10)) }
        return try #require(ctx.makeImage())
    }

    @Test("A moved window or changed row must stop before any mouse event, even if AX still accepts the point",
          arguments: [false, true])
    func observedClick(appOnly: Bool) async throws {
        let manager = LeaseManager()
        let target = Target(appId: "com.example.rows", windowId: appOnly ? nil : "42")
        let lease = try manager.acquire(sessionId: "s", turnId: nil, workerId: nil, mode: .input,
            target: target, ttlSeconds: 30, cursorScope: .desktop)
        defer { _ = try? manager.release(leaseId: lease.leaseId, sessionId: "s") }
        let policy = PolicyEngine()
        let epoch = FocusEpochTracker()
        let capture = ScreenCaptureEngine(policy: policy, focusEpoch: epoch)
        let bounds = Rect(x: 100, y: 50, width: 200, height: 100)
        let geometry = try FrameGeometry(native: FrameSize(width: 400, height: 200),
            modelVisible: FrameSize(width: 200, height: 100), captureBounds: bounds)
        capture.cacheFrame(RecordedFrameMetadata(observationId: "obs", frameId: "f", target: target,
            geometry: geometry, captureBounds: bounds, capturedAt: 1))
        let original = try window(changed: false, unrelated: false)
        let label = OCRGeometry.makeBlock(text: "Row 123", confidence: 1,
            visionBoundingBox: CGRect(x: 0.1, y: 0.67, width: 0.3, height: 0.16), geometry: geometry)
        let owner = CursorWindow(pid: .max, id: "42", bounds: bounds.cgRect)
        capture.bindWindowOCR(observationId: "obs", frameId: "f", window: owner, image: original, blocks: [label])
        enum Case: CaseIterable { case moved, replaced, shifted, otherWindow, hover, selected, outsideLabel, takeover }
        for scenario in Case.allCases {
            let rejected = [.moved, .replaced, .shifted, .otherWindow, .takeover].contains(scenario)
            let events = OSAllocatedUnfairLock(initialState: [CGEventType]())
            let live = try window(changed: scenario == .replaced, unrelated: true, hover: true,
                                  selected: scenario == .selected, shifted: scenario == .shifted)
            let liveBounds = scenario == .moved ? Rect(x: 100, y: 70, width: 200, height: 100) : bounds
            let engine = InputEngine(policy: policy, leaseManager: manager,
                axEngine: AccessibilityEngine(policy: policy, diffEngine: AXDiffEngine(), focusEpoch: epoch),
                captureEngine: capture, physicalMonitor: PhysicalInputMonitor(), focusEpoch: epoch,
                destinationDiagnoser: { _, point in
                    let window = CursorWindow(pid: .max, id: scenario == .otherWindow ? "43" : "42", bounds: liveBounds.cgRect)
                    return .valid(anchor: point.map { CursorAnchor(point: $0, window: window) }, windowBounds: liveBounds)
                }, eventPoster: { event in
                    let type = event.type
                    events.withLock { $0.append(type) }
                })
            let x = scenario == .outsideLabel ? 160 : 50
            let resolved = try engine.resolveDesktopPoint(observationId: "obs", frameId: "f", x: x, y: 25,
                normalized: appOnly ? nil : NormalizedPoint(u: Double(x) / 200, v: 0.25), expectedTarget: target, lease: lease)
            let destination = InputEngine.InputDestination(lease: lease, target: target, clickEvidence: resolved.clickEvidence)
            var samples = 0
            do {
                try await engine.performClick(input: destination, at: resolved.desktopPoint, button: .left,
                                              clickCount: 1, modifiers: [], sampleWindow: { requested in
                    #expect(requested == Target(appId: target.appId, windowId: "42"))
                    samples += 1
                    if scenario == .takeover { manager.interruptByUser(reason: "operator") }
                    return live
                })
                #expect(!rejected, "Unexpected dispatch for \(scenario)")
            } catch let error as ComputerAPIError {
                #expect(error.code == "stale_observation")
                #expect(rejected && scenario != .takeover, "Unexpected refusal for \(scenario)")
            } catch let error as LeaseError {
                #expect(scenario == .takeover)
                #expect(error == .userInterrupted(reason: "operator"))
            }
            #expect(samples == (scenario == .outsideLabel ? 0 : 1))
            let posted = events.withLock { $0 }
            if rejected { #expect(posted.isEmpty) }
            else { #expect(posted == [.mouseMoved, .leftMouseDown, .leftMouseUp]) }
        }
    }
}
