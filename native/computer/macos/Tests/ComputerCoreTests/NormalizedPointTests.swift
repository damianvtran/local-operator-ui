import CoreGraphics
import Foundation
import Testing
@testable import ComputerCore
@testable import LocalOperatorComputer

/// Contract tests for the `normalized_points` capability: resolution-independent
/// `(u, v)` unit fractions carried alongside the untouched integer pointer
/// coordinates. Legacy payloads (no `u`/`v`) must decode and map exactly as before.
@Suite("Normalized pointer coordinates (normalized_points)")
struct NormalizedPointTests {
    // MARK: - Helpers

    private func decode(_ json: String) throws -> ComputerAction {
        try JSONDecoder().decode(ComputerAction.self, from: Data(json.utf8))
    }

    private func makeGeometry(
        bounds: Rect,
        scale: Double,
        modelVisibleWidth: Int? = nil,
        modelVisibleHeight: Int? = nil
    ) throws -> FrameGeometry {
        let nativeWidth = Int((bounds.width * scale).rounded())
        let nativeHeight = Int((bounds.height * scale).rounded())
        return FrameGeometry(
            native: try FrameSize(width: nativeWidth, height: nativeHeight),
            modelVisible: try FrameSize(
                width: modelVisibleWidth ?? nativeWidth,
                height: modelVisibleHeight ?? nativeHeight
            ),
            captureBounds: bounds
        )
    }

    private struct Harness {
        let input: InputEngine
        let capture: ScreenCaptureEngine
        let lease: LeaseInfo
        let target: Target
    }

    private func makeHarness() throws -> Harness {
        let policy = PolicyEngine()
        let focusEpoch = FocusEpochTracker()
        let capture = ScreenCaptureEngine(policy: policy, focusEpoch: focusEpoch)
        let leaseManager = LeaseManager()
        let target = Target(appId: "com.example.NormalizedApp", windowId: "42")
        let lease = try leaseManager.acquire(
            sessionId: "s_normalized",
            turnId: nil,
            workerId: nil,
            mode: .input,
            target: target,
            ttlSeconds: 30,
            cursorScope: .desktop
        )
        let input = InputEngine(
            policy: policy,
            leaseManager: leaseManager,
            axEngine: AccessibilityEngine(policy: policy, diffEngine: AXDiffEngine(), focusEpoch: focusEpoch),
            captureEngine: capture,
            physicalMonitor: PhysicalInputMonitor(),
            focusEpoch: focusEpoch
        )
        return Harness(input: input, capture: capture, lease: lease, target: target)
    }

    // MARK: - 1. Capability

    @Test("Companion advertises normalized_points alongside the existing pointer capabilities")
    func capabilityAdvertised() {
        #expect(ComputerProtocol.defaultCapabilities.contains("normalized_points"))
        #expect(ComputerProtocol.defaultCapabilities.contains("drag_waypoints"))
        #expect(ComputerProtocol.defaultCapabilities.contains("direct_actions"))
    }

    // MARK: - 2. Decode: legacy payloads are byte-identical

    @Test("Legacy pointer payloads without u/v decode to the untouched integer cases")
    func legacyDecodeUnchanged() throws {
        let click = try decode(#"{"kind":"click","observation_id":"obs_1","frame_id":"f1","x":10,"y":20,"button":"left","modifiers":["shift"]}"#)
        #expect(click == .click(observationId: "obs_1", frameId: "f1", x: 10, y: 20, button: .left, modifiers: ["shift"]))
        #expect(click.kind == "click")

        let hover = try decode(#"{"kind":"hover","observation_id":"obs_1","frame_id":"f1","x":120,"y":240}"#)
        #expect(hover == .hover(observationId: "obs_1", frameId: "f1", x: 120, y: 240))

        let scroll = try decode(#"{"kind":"scroll","observation_id":"obs_1","frame_id":"f1","x":1,"y":2,"delta_y":-3}"#)
        #expect(scroll == .scroll(observationId: "obs_1", frameId: "f1", x: 1, y: 2, deltaX: 0, deltaY: -3, modifiers: []))

        let drag = try decode(#"{"kind":"drag","observation_id":"obs_1","frame_id":"f1","start_x":10,"start_y":20,"end_x":200,"end_y":120,"waypoints":[{"x":80,"y":20}],"duration_ms":240}"#)
        #expect(drag == .drag(
            observationId: "obs_1",
            frameId: "f1",
            startX: 10, startY: 20, endX: 200, endY: 120,
            button: .left, durationMs: 240, modifiers: [],
            waypoints: [PixelPoint(x: 80, y: 20)]
        ))
    }

    // MARK: - 3. Decode: optional u/v on single-point pointer actions

    @Test("click/double_click/triple_click/hover/mouse_down/mouse_up/scroll decode u,v alongside the integer coordinates")
    func decodeSinglePointNormalized() throws {
        let click = try decode(#"{"kind":"click","observation_id":"obs_1","frame_id":"f1","x":10,"y":20,"u":0.25,"v":0.75,"button":"left","modifiers":[]}"#)
        #expect(click == .normalizedPointer(
            base: .click(observationId: "obs_1", frameId: "f1", x: 10, y: 20, button: .left, modifiers: []),
            targets: NormalizedPointerTargets(point: NormalizedPoint(u: 0.25, v: 0.75))
        ))
        // Metadata delegates to the wrapped integer action.
        #expect(click.kind == "click")
        #expect(click.observationId == "obs_1")
        #expect(click.pointerFrameId == "f1")
        #expect(click.isDirectPointerAction == false)
        #expect(click.isKeyboardInput == false)

        let doubleClick = try decode(#"{"kind":"double_click","observation_id":"obs_1","frame_id":"f1","x":10,"y":20,"u":0.5,"v":0.5}"#)
        #expect(doubleClick == .normalizedPointer(
            base: .doubleClick(observationId: "obs_1", frameId: "f1", x: 10, y: 20, button: .left, modifiers: []),
            targets: NormalizedPointerTargets(point: NormalizedPoint(u: 0.5, v: 0.5))
        ))

        let tripleClick = try decode(#"{"kind":"triple_click","observation_id":"obs_1","frame_id":"f1","x":10,"y":20,"u":0.1,"v":0.2}"#)
        #expect(tripleClick == .normalizedPointer(
            base: .tripleClick(observationId: "obs_1", frameId: "f1", x: 10, y: 20, button: .left, modifiers: []),
            targets: NormalizedPointerTargets(point: NormalizedPoint(u: 0.1, v: 0.2))
        ))

        // JSON integers 0 and 1 are valid unit fractions.
        let hover = try decode(#"{"kind":"hover","observation_id":"obs_1","frame_id":"f1","x":5,"y":6,"u":1,"v":0}"#)
        #expect(hover == .normalizedPointer(
            base: .hover(observationId: "obs_1", frameId: "f1", x: 5, y: 6),
            targets: NormalizedPointerTargets(point: NormalizedPoint(u: 1, v: 0))
        ))

        let mouseDown = try decode(#"{"kind":"mouse_down","observation_id":"obs_1","frame_id":"f1","x":10,"y":20,"button":"right","u":0.3,"v":0.4}"#)
        #expect(mouseDown == .normalizedPointer(
            base: .mouseDown(observationId: "obs_1", frameId: "f1", x: 10, y: 20, button: .right, modifiers: []),
            targets: NormalizedPointerTargets(point: NormalizedPoint(u: 0.3, v: 0.4))
        ))

        let mouseUp = try decode(#"{"kind":"mouse_up","observation_id":"obs_1","frame_id":"f1","x":10,"y":20,"u":0.9,"v":0.95}"#)
        #expect(mouseUp == .normalizedPointer(
            base: .mouseUp(observationId: "obs_1", frameId: "f1", x: 10, y: 20, button: .left, modifiers: []),
            targets: NormalizedPointerTargets(point: NormalizedPoint(u: 0.9, v: 0.95))
        ))

        let scroll = try decode(#"{"kind":"scroll","observation_id":"obs_1","frame_id":"f1","x":1,"y":2,"delta_y":-3,"u":0.5,"v":0.25}"#)
        #expect(scroll == .normalizedPointer(
            base: .scroll(observationId: "obs_1", frameId: "f1", x: 1, y: 2, deltaX: 0, deltaY: -3, modifiers: []),
            targets: NormalizedPointerTargets(point: NormalizedPoint(u: 0.5, v: 0.25))
        ))
    }

    // MARK: - 4. Decode: drag endpoints and per-waypoint normalized targets

    @Test("drag decodes start_u/start_v/end_u/end_v and per-waypoint {u, v} aligned with the integer waypoints")
    func decodeDragNormalized() throws {
        let drag = try decode(#"{"kind":"drag","observation_id":"obs_1","frame_id":"f1","start_x":0,"start_y":0,"end_x":1,"end_y":1,"start_u":0.5,"start_v":0.25,"end_u":0.500625,"end_v":0.250625,"waypoints":[{"x":1,"y":1,"u":0.3,"v":0.4},{"x":2,"y":2}],"duration_ms":120}"#)
        guard case let .normalizedPointer(base, targets) = drag else {
            Issue.record("Expected a normalizedPointer wrapper around drag")
            return
        }
        #expect(base == .drag(
            observationId: "obs_1",
            frameId: "f1",
            startX: 0, startY: 0, endX: 1, endY: 1,
            button: .left, durationMs: 120, modifiers: [],
            waypoints: [PixelPoint(x: 1, y: 1), PixelPoint(x: 2, y: 2)]
        ))
        #expect(targets.start == NormalizedPoint(u: 0.5, v: 0.25))
        #expect(targets.end == NormalizedPoint(u: 0.500625, v: 0.250625))
        #expect(targets.point == nil)
        // Index-aligned with the integer waypoints: the second waypoint stays integer-only.
        #expect(targets.waypoints == [NormalizedPoint(u: 0.3, v: 0.4), nil])
        #expect(drag.kind == "drag")
        #expect(drag.observationId == "obs_1")
        #expect(drag.pointerFrameId == "f1")
    }

    @Test("drag with only a normalized waypoint (no endpoint fractions) still wraps; integer waypoints stay untouched")
    func decodeDragWaypointOnlyNormalized() throws {
        let drag = try decode(#"{"kind":"drag","observation_id":"obs_1","frame_id":"f1","start_x":0,"start_y":0,"end_x":10,"end_y":10,"waypoints":[{"x":5,"y":5,"u":0.5,"v":0.5}]}"#)
        guard case let .normalizedPointer(base, targets) = drag else {
            Issue.record("Expected a normalizedPointer wrapper around drag")
            return
        }
        #expect(base == .drag(
            observationId: "obs_1",
            frameId: "f1",
            startX: 0, startY: 0, endX: 10, endY: 10,
            button: .left, durationMs: 500, modifiers: [],
            waypoints: [PixelPoint(x: 5, y: 5)]
        ))
        #expect(targets.start == nil)
        #expect(targets.end == nil)
        #expect(targets.waypoints == [NormalizedPoint(u: 0.5, v: 0.5)])
    }

    // MARK: - 5. Decode: validation

    @Test("Malformed normalized fields are rejected like any other invalid optional field")
    func decodeRejectsMalformedNormalizedFields() throws {
        // Both or neither: a lone 'u' or a lone 'start_u'.
        #expect(throws: RequestValidationError.self) {
            _ = try decode(#"{"kind":"click","observation_id":"obs_1","frame_id":"f1","x":1,"y":2,"u":0.5}"#)
        }
        #expect(throws: RequestValidationError.self) {
            _ = try decode(#"{"kind":"drag","observation_id":"obs_1","frame_id":"f1","start_x":0,"start_y":0,"end_x":1,"end_y":1,"start_u":0.5}"#)
        }
        // Out of the [0, 1] unit square, in either direction.
        #expect(throws: RequestValidationError.self) {
            _ = try decode(#"{"kind":"click","observation_id":"obs_1","frame_id":"f1","x":1,"y":2,"u":1.0001,"v":0.5}"#)
        }
        #expect(throws: RequestValidationError.self) {
            _ = try decode(#"{"kind":"scroll","observation_id":"obs_1","frame_id":"f1","x":1,"y":2,"delta_y":-3,"u":0.5,"v":-0.0001}"#)
        }
        // Wrong JSON type.
        #expect(throws: RequestValidationError.self) {
            _ = try decode(#"{"kind":"hover","observation_id":"obs_1","frame_id":"f1","x":1,"y":2,"u":"half","v":0.5}"#)
        }
        // A waypoint with a lone 'u' is rejected, and unknown waypoint keys stay strict.
        #expect(throws: RequestValidationError.self) {
            _ = try decode(#"{"kind":"drag","observation_id":"obs_1","frame_id":"f1","start_x":0,"start_y":0,"end_x":1,"end_y":1,"waypoints":[{"x":1,"y":1,"u":0.5}]}"#)
        }
        #expect(throws: RequestValidationError.unknownField("action.waypoints.z")) {
            _ = try decode(#"{"kind":"drag","observation_id":"obs_1","frame_id":"f1","start_x":0,"start_y":0,"end_x":1,"end_y":1,"waypoints":[{"x":1,"y":1,"z":1}]}"#)
        }
    }

    @Test("The lone-u rejection carries a precise message")
    func loneFractionErrorMessage() throws {
        do {
            _ = try decode(#"{"kind":"click","observation_id":"obs_1","frame_id":"f1","x":1,"y":2,"u":0.5}"#)
            Issue.record("click with only 'u' must be rejected")
        } catch let error as RequestValidationError {
            #expect(error == .invalidParams("Action 'click' requires both 'u' and 'v'."))
        }
    }

    // MARK: - 6. Geometry: fraction -> desktop logical

    @Test("A device-pixel centre round-trips through u/v exactly at 1x, 1.5x and 2x scales")
    func pixelCentreRoundTripAcrossScales() throws {
        let bounds = Rect(x: 100, y: 50, width: 640, height: 400)
        for scale in [1.0, 1.5, 2.0] {
            let geom = try makeGeometry(bounds: bounds, scale: scale)
            let natW = Double(geom.native.width)
            let natH = Double(geom.native.height)
            let samples = [
                (0, 0),
                (geom.native.width / 2, geom.native.height / 2),
                (geom.native.width - 1, geom.native.height - 1),
            ]
            for (i, j) in samples {
                let u = (Double(i) + 0.5) / natW
                let v = (Double(j) + 0.5) / natH
                let pt = try geom.modelToDesktopFraction(u: u, v: v, captureBounds: bounds)
                let expectedX = bounds.x + (Double(i) + 0.5) * bounds.width / natW
                let expectedY = bounds.y + (Double(j) + 0.5) * bounds.height / natH
                #expect(abs(pt.x - expectedX) <= 1e-9, "scale \(scale) x pixel \(i)")
                #expect(abs(pt.y - expectedY) <= 1e-9, "scale \(scale) y pixel \(j)")
                // The fraction lands inside device pixel (i, j) and maps back to u/v.
                #expect(geom.normalizedToNativePixel(u: u, v: v) == PixelPoint(x: i, y: j))
                #expect(abs((pt.x - bounds.x) / bounds.width - u) <= 1e-12)
                #expect(abs((pt.y - bounds.y) / bounds.height - v) <= 1e-12)
            }
        }
    }

    @Test("Interior fractions are strictly linear with no integer rounding")
    func interiorIsStrictlyLinear() throws {
        let bounds = Rect(x: 10, y: 20, width: 800, height: 600)
        let geom = try makeGeometry(bounds: bounds, scale: 2.0, modelVisibleWidth: 400, modelVisibleHeight: 300)
        let u = 0.123456789
        let v = 0.987654321
        let pt = try geom.modelToDesktopFraction(u: u, v: v, captureBounds: bounds)
        #expect(pt.x == bounds.x + u * bounds.width)
        #expect(pt.y == bounds.y + v * bounds.height)
    }

    @Test("Edge fractions clamp to the first and last device-pixel centres and stay inside the span")
    func edgeClampToPixelCentres() throws {
        // 1x display at a negative origin: 1920 native pixels over 1920 logical points.
        let bounds = Rect(x: -1920, y: -120, width: 1920, height: 1080)
        let geom = try makeGeometry(bounds: bounds, scale: 1.0, modelVisibleWidth: 1024, modelVisibleHeight: 576)
        let first = try geom.modelToDesktopFraction(u: 0, v: 0, captureBounds: bounds)
        let last = try geom.modelToDesktopFraction(u: 1, v: 1, captureBounds: bounds)
        #expect(first.x == bounds.x + 0.5)
        #expect(first.y == bounds.y + 0.5)
        #expect(last.x == bounds.x + bounds.width - 0.5)
        #expect(last.y == bounds.y + bounds.height - 0.5)
        #expect(geom.normalizedToNativePixel(u: 0, v: 0) == PixelPoint(x: 0, y: 0))
        #expect(geom.normalizedToNativePixel(u: 1, v: 1) == PixelPoint(x: 1919, y: 1079))

        // Fractions inside the outermost half pixel clamp to the same pixel centres.
        let below = try geom.modelToDesktopFraction(u: 0.0001, v: 0.0001, captureBounds: bounds)
        let above = try geom.modelToDesktopFraction(u: 0.9999, v: 0.9999, captureBounds: bounds)
        #expect(below == (x: first.x, y: first.y))
        #expect(above == (x: last.x, y: last.y))
        for pt in [first, last, below, above] {
            #expect(pt.x >= bounds.x && pt.x <= bounds.x + bounds.width)
            #expect(pt.y >= bounds.y && pt.y <= bounds.y + bounds.height)
        }
    }

    @Test("Normalized mapping honours negative-origin displays, window offsets, and cropped capture bounds")
    func offsetsAndCrops() throws {
        // Negative-origin secondary display at 2x.
        let display = Rect(x: -1920, y: -120, width: 1920, height: 1080)
        let displayGeom = try makeGeometry(bounds: display, scale: 2.0, modelVisibleWidth: 1024, modelVisibleHeight: 576)
        let displayCentre = try displayGeom.modelToDesktopFraction(u: 0.5, v: 0.5, captureBounds: display)
        #expect(displayCentre.x == -960.0)
        #expect(displayCentre.y == 420.0)

        // Cropped capture inside an offset 2x window: effectiveBounds (340, 153, 640, 480).
        let crop = Rect(x: 340, y: 153, width: 640, height: 480)
        let cropGeom = try makeGeometry(bounds: crop, scale: 2.0, modelVisibleWidth: 1024, modelVisibleHeight: 768)
        let cropCentre = try cropGeom.modelToDesktopFraction(u: 0.5, v: 0.5, captureBounds: crop)
        #expect(cropCentre.x == 660.0)
        #expect(cropCentre.y == 393.0)

        // 1x window offset.
        let window = Rect(x: 100, y: 33, width: 800, height: 600)
        let windowGeom = try makeGeometry(bounds: window, scale: 1.0, modelVisibleWidth: 400, modelVisibleHeight: 300)
        let quarter = try windowGeom.modelToDesktopFraction(u: 0.25, v: 0.5, captureBounds: window)
        #expect(quarter.x == 300.0)
        #expect(quarter.y == 333.0)
    }

    @Test("Legacy integer geometry goldens are unchanged by the normalized additions")
    func legacyGeometryGoldensUnchanged() throws {
        let geom = FrameGeometry(
            native: try FrameSize(width: 1600, height: 1000),
            modelVisible: try FrameSize(width: 800, height: 500)
        )
        #expect(try geom.modelToNative(x: 0, y: 0) == PixelPoint(x: 0, y: 0))
        #expect(try geom.modelToNative(x: 400, y: 250) == PixelPoint(x: 800, y: 500))
        #expect(try geom.modelToNative(x: 798, y: 498) == PixelPoint(x: 1596, y: 996))
        #expect(try geom.modelToNative(x: 799, y: 499) == PixelPoint(x: 1599, y: 999))

        let bounds = Rect(x: 100, y: 50, width: 800, height: 500)
        let centre = try geom.modelToDesktopLogical(x: 400, y: 250, captureBounds: bounds)
        #expect(centre.x == 500.0)
        #expect(centre.y == 300.0)
        let corner = try geom.modelToDesktopLogical(x: 799, y: 499, captureBounds: bounds)
        #expect(corner.x == 100.0 + 1599.0 / 1600.0 * 800.0)
        #expect(corner.y == 50.0 + 999.0 / 1000.0 * 500.0)

        let negative = Rect(x: -1920, y: -120, width: 1920, height: 1080)
        let negativeGeom = FrameGeometry(
            native: try FrameSize(width: 1920, height: 1080),
            modelVisible: try FrameSize(width: 1024, height: 576),
            captureBounds: negative
        )
        let negativeCentre = try negativeGeom.modelToDesktopLogical(x: 512, y: 288, captureBounds: negative)
        #expect(negativeCentre.x == -960.0)
        #expect(negativeCentre.y == 420.0)
    }

    @Test("modelToDesktopFraction rejects non-finite and out-of-range fractions")
    func fractionValidation() throws {
        let bounds = Rect(x: 0, y: 0, width: 800, height: 600)
        let geom = try makeGeometry(bounds: bounds, scale: 2.0)
        #expect(throws: FrameGeometryError.invalidNormalizedCoordinate(u: 1.5, v: 0.5)) {
            _ = try geom.modelToDesktopFraction(u: 1.5, v: 0.5, captureBounds: bounds)
        }
        #expect(throws: FrameGeometryError.invalidNormalizedCoordinate(u: 0.5, v: -0.001)) {
            _ = try geom.modelToDesktopFraction(u: 0.5, v: -0.001, captureBounds: bounds)
        }
        #expect(throws: FrameGeometryError.invalidNormalizedCoordinate(u: .infinity, v: 0.5)) {
            _ = try geom.modelToDesktopFraction(u: .infinity, v: 0.5, captureBounds: bounds)
        }
    }

    @Test("A one-device-pixel drag endpoint is expressible as distinct normalized fractions")
    func oneDevicePixelDragIsExpressible() throws {
        let bounds = Rect(x: 0, y: 0, width: 800, height: 500)
        let retina = try makeGeometry(bounds: bounds, scale: 2.0, modelVisibleWidth: 800, modelVisibleHeight: 500)
        let startU = 800.5 / 1600.0
        let endU = 801.5 / 1600.0
        let start = try retina.modelToDesktopFraction(u: startU, v: 0.5, captureBounds: bounds)
        let end = try retina.modelToDesktopFraction(u: endU, v: 0.5, captureBounds: bounds)
        #expect(end.x > start.x)
        // Exactly one native device pixel = 0.5 logical point at 2x.
        #expect(abs((end.x - start.x) - bounds.width / Double(retina.native.width)) <= 1e-12)
        #expect(retina.normalizedToNativePixel(u: startU, v: 0.5).x == 800)
        #expect(retina.normalizedToNativePixel(u: endU, v: 0.5).x == 801)

        // 1x: one device pixel is one logical point (fractions scale with the native width).
        let standard = try makeGeometry(bounds: bounds, scale: 1.0, modelVisibleWidth: 800, modelVisibleHeight: 500)
        let oneXStart = try standard.modelToDesktopFraction(u: 400.5 / 800.0, v: 0.5, captureBounds: bounds)
        let oneXEnd = try standard.modelToDesktopFraction(u: 401.5 / 800.0, v: 0.5, captureBounds: bounds)
        #expect(abs((oneXEnd.x - oneXStart.x) - 1.0) <= 1e-9)
        #expect(standard.normalizedToNativePixel(u: 400.5 / 800.0, v: 0.5).x == 400)
        #expect(standard.normalizedToNativePixel(u: 401.5 / 800.0, v: 0.5).x == 401)
    }

    // MARK: - 7. resolveDesktopPoint: fraction path vs legacy integer path

    @Test("resolveDesktopPoint dispatches the exact float desktop point for a normalized target")
    func resolveWindowFrameNormalized() throws {
        let harness = try makeHarness()
        let bounds = Rect(x: 100, y: 50, width: 800, height: 500)
        let geometry = try makeGeometry(bounds: bounds, scale: 2.0, modelVisibleWidth: 800, modelVisibleHeight: 500)
        harness.capture.cacheFrame(RecordedFrameMetadata(
            observationId: "obs_win",
            frameId: "f_win",
            target: harness.target,
            geometry: geometry,
            captureBounds: bounds,
            capturedAt: 1.0
        ))

        // Device pixel (400, 250) centre on the 1600x1000 native frame.
        let u = 400.5 / 1600.0
        let v = 250.5 / 1000.0
        let resolved = try harness.input.resolveDesktopPoint(
            observationId: "obs_win",
            frameId: "f_win",
            x: 400,
            y: 250,
            normalized: NormalizedPoint(u: u, v: v),
            expectedTarget: harness.target,
            lease: harness.lease
        )
        #expect(resolved.isDisplayFrame == false)
        let desktopX = Double(resolved.desktopPoint.x)
        let desktopY = Double(resolved.desktopPoint.y)
        // Strictly bit-exact: the fraction path is the identical IEEE-754 operation chain.
        #expect(desktopX.bitPattern == (bounds.x + u * bounds.width).bitPattern)
        #expect(desktopY.bitPattern == (bounds.y + v * bounds.height).bitPattern)
        // A quarter logical point off the integer grid: the legacy integer path cannot
        // express this, the fraction path carries it straight into CGPoint.
        #expect(desktopX == 300.25)
        #expect(desktopY == 175.25)
        #expect(resolved.nativePoint == PixelPoint(x: 400, y: 250))
    }

    @Test("resolveDesktopPoint without normalized keeps the legacy integer goldens")
    func resolveWindowFrameLegacyUnchanged() throws {
        let harness = try makeHarness()
        let bounds = Rect(x: 100, y: 50, width: 800, height: 500)
        let geometry = try makeGeometry(bounds: bounds, scale: 2.0, modelVisibleWidth: 800, modelVisibleHeight: 500)
        harness.capture.cacheFrame(RecordedFrameMetadata(
            observationId: "obs_win",
            frameId: "f_win",
            target: harness.target,
            geometry: geometry,
            captureBounds: bounds,
            capturedAt: 1.0
        ))
        let legacy = try harness.input.resolveDesktopPoint(
            observationId: "obs_win",
            frameId: "f_win",
            x: 400,
            y: 250,
            expectedTarget: harness.target,
            lease: harness.lease
        )
        #expect(legacy.desktopPoint == CGPoint(x: 500.0, y: 300.0))
        #expect(legacy.nativePoint == PixelPoint(x: 800, y: 500))
        #expect(legacy.isDisplayFrame == false)
    }

    @Test("resolveDesktopPoint maps a display frame and a negative-origin display through the fraction path")
    func resolveDisplayFrameNormalized() throws {
        let harness = try makeHarness()
        let display = Rect(x: -1920, y: -120, width: 1920, height: 1080)
        let geometry = try makeGeometry(bounds: display, scale: 2.0, modelVisibleWidth: 1024, modelVisibleHeight: 576)
        harness.capture.cacheFrame(RecordedFrameMetadata(
            observationId: "obs_disp",
            frameId: "f_disp",
            target: nil,
            geometry: geometry,
            captureBounds: display,
            capturedAt: 2.0
        ))
        let resolved = try harness.input.resolveDesktopPoint(
            observationId: "obs_disp",
            frameId: "f_disp",
            x: 512,
            y: 288,
            normalized: NormalizedPoint(u: 0.5, v: 0.5),
            expectedTarget: harness.target,
            lease: harness.lease
        )
        #expect(resolved.isDisplayFrame == true)
        #expect(resolved.desktopPoint == CGPoint(x: -960.0, y: 420.0))
        #expect(resolved.nativePoint == PixelPoint(x: 1920, y: 1080))
    }

    @Test("Normalized coordinates without a captured frame or out of range are rejected")
    func resolveNormalizedRejections() throws {
        let harness = try makeHarness()
        // Frame-less (direct screen) actions have no capture bounds to map into.
        do {
            _ = try harness.input.resolveDesktopPoint(
                observationId: nil,
                frameId: nil,
                x: 10,
                y: 10,
                normalized: NormalizedPoint(u: 0.5, v: 0.5),
                expectedTarget: harness.target,
                lease: harness.lease
            )
            Issue.record("frame-less normalized coordinates must be rejected")
        } catch let error as ComputerAPIError {
            #expect(error.httpStatus == 400)
            #expect(error.code == "invalid_params")
        }

        // Out-of-range fractions never reach a desktop point.
        let bounds = Rect(x: 0, y: 0, width: 800, height: 500)
        let geometry = try makeGeometry(bounds: bounds, scale: 2.0, modelVisibleWidth: 800, modelVisibleHeight: 500)
        harness.capture.cacheFrame(RecordedFrameMetadata(
            observationId: "obs_win",
            frameId: "f_win",
            target: harness.target,
            geometry: geometry,
            captureBounds: bounds,
            capturedAt: 1.0
        ))
        do {
            _ = try harness.input.resolveDesktopPoint(
                observationId: "obs_win",
                frameId: "f_win",
                x: 10,
                y: 10,
                normalized: NormalizedPoint(u: 1.5, v: 0.5),
                expectedTarget: harness.target,
                lease: harness.lease
            )
            Issue.record("out-of-range normalized coordinates must be rejected")
        } catch let error as ComputerAPIError {
            #expect(error.httpStatus == 400)
            #expect(error.code == "invalid_params")
        }
    }

    // MARK: - 8. Receipt details

    @Test("Receipts record the fraction-derived desktop point alongside the legacy fields")
    func receiptDetails() throws {
        let detail = InputEngine.normalizedReceiptPoint(
            NormalizedPoint(u: 0.25, v: 0.5),
            desktop: CGPoint(x: 123.5, y: 456.25)
        )
        #expect(detail == .object([
            "u": .double(0.25),
            "v": .double(0.5),
            "desktop_point": .object(["x": .double(123.5), "y": .double(456.25)]),
        ]))

        // Legacy drag receipt: identical keys and values to the pre-change object literal.
        let legacy = InputEngine.dragPathReceipt(
            start: PixelPoint(x: 1, y: 2),
            end: PixelPoint(x: 3, y: 4),
            waypointCount: 0,
            stepsExecuted: 5
        )
        #expect(legacy == .object([
            "start": .object(["x": .integer(1), "y": .integer(2)]),
            "end": .object(["x": .integer(3), "y": .integer(4)]),
            "waypoint_count": .integer(0),
            "steps_executed": .integer(5),
            "released": .bool(true),
        ]))

        // Normalized drag receipt: legacy integer fields stay, fraction-derived points are added.
        let normalized = InputEngine.dragPathReceipt(
            start: PixelPoint(x: 1, y: 2),
            end: PixelPoint(x: 3, y: 4),
            waypointCount: 1,
            stepsExecuted: 5,
            normalizedStart: InputEngine.NormalizedReceiptPoint(
                NormalizedPoint(u: 0.1, v: 0.2),
                desktop: CGPoint(x: 10.5, y: 20.5)
            ),
            normalizedEnd: InputEngine.NormalizedReceiptPoint(
                NormalizedPoint(u: 0.3, v: 0.4),
                desktop: CGPoint(x: 30.5, y: 40.5)
            ),
            normalizedWaypoints: [
                InputEngine.NormalizedReceiptPoint(
                    NormalizedPoint(u: 0.15, v: 0.25),
                    desktop: CGPoint(x: 15.5, y: 25.5)
                ),
            ]
        )
        guard case let .object(fields) = normalized else {
            Issue.record("drag receipt must be a JSON object")
            return
        }
        #expect(fields["start"] == .object(["x": .integer(1), "y": .integer(2)]))
        #expect(fields["end"] == .object(["x": .integer(3), "y": .integer(4)]))
        #expect(fields["waypoint_count"] == .integer(1))
        #expect(fields["steps_executed"] == .integer(5))
        #expect(fields["released"] == .bool(true))
        #expect(fields["normalized_start"] == .object([
            "u": .double(0.1),
            "v": .double(0.2),
            "desktop_point": .object(["x": .double(10.5), "y": .double(20.5)]),
        ]))
        #expect(fields["normalized_end"] == .object([
            "u": .double(0.3),
            "v": .double(0.4),
            "desktop_point": .object(["x": .double(30.5), "y": .double(40.5)]),
        ]))
        #expect(fields["normalized_waypoints"] == .array([
            .object([
                "u": .double(0.15),
                "v": .double(0.25),
                "desktop_point": .object(["x": .double(15.5), "y": .double(25.5)]),
            ]),
        ]))
    }

    // MARK: - 9. Cursor feedback and recording stay keyed to the action kind

    @Test("Cursor feedback and recording telemetry treat a normalized action as its wrapped kind")
    func cursorFeedbackAndRecordingParity() throws {
        let action = try decode(#"{"kind":"click","observation_id":"obs_1","frame_id":"f1","x":10,"y":20,"u":0.5,"v":0.5}"#)
        let feedback = CursorFeedback(action)
        #expect(feedback.mode == .click)
        #expect(feedback.labelKey == "cursor.click")
        #expect(feedback.rippleCount == 1)
        #expect(InputEngine.settleChangeTimeoutSeconds(for: action) == 0.18)

        let drag = try decode(#"{"kind":"drag","observation_id":"obs_1","frame_id":"f1","start_x":0,"start_y":0,"end_x":5,"end_y":5,"start_u":0.1,"start_v":0.1,"duration_ms":300}"#)
        #expect(CursorFeedback(drag).labelKey == "cursor.drag")
        #expect(InputEngine.settleChangeTimeoutSeconds(for: drag) == 0.18)

        let event = RecordingActionEvent.fromAction(
            action,
            tMs: 12,
            appId: "com.example.NormalizedApp",
            windowId: "42",
            desktopPoint: CGPoint(x: 50.25, y: 60.75),
            captureBounds: nil
        )
        #expect(event.kind == "click")
        #expect(event.x == 50.25)
        #expect(event.y == 60.75)
    }
}
