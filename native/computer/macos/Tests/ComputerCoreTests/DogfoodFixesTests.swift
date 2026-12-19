import CoreGraphics
import CoreText
import Foundation
import Testing
@testable import ComputerCore
@testable import LocalOperatorComputer

@Suite("Computer dogfood fixes (Defects 2, 3, 4, 5)")
struct DogfoodFixesTests {
    // MARK: - Defect 2: Same-PID non-AX child overlay exclusion & CursorAnchor.diagnose

    @Test("Same-PID non-AX child overlays are excluded without weakening real sibling or cross-PID occlusion")
    func samePIDNonAXChildOverlayVsRealOcclusion() throws {
        let targetBounds = CGRect(x: 100, y: 80, width: 1440, height: 900)
        let insetBounds = CGRect(x: 106, y: 84, width: 1428, height: 892)
        let point = CGPoint(x: 420, y: 360)

        let realWindow = CursorWindow(
            pid: 4200,
            id: "100",
            bounds: targetBounds,
            layer: 0,
            isAXWindow: true,
            title: "Local Operator",
            alpha: 1.0,
            ownerName: "Local Operator"
        )
        let insetNonAXOverlay = CursorWindow(
            pid: 4200,
            id: "101",
            bounds: insetBounds,
            layer: 0,
            isAXWindow: false,
            title: "",
            alpha: 1.0,
            ownerName: "Local Operator"
        )
        let sameBoundsNonAXOverlay = CursorWindow(
            pid: 4200,
            id: "102",
            bounds: targetBounds,
            layer: 0,
            isAXWindow: false,
            title: "   ",
            alpha: 1.0,
            ownerName: "Local Operator"
        )
        let lowAlphaNonAXHelper = CursorWindow(
            pid: 4200,
            id: "103",
            bounds: CGRect(x: 90, y: 70, width: 1460, height: 920),
            layer: 8,
            isAXWindow: false,
            title: nil,
            alpha: 0.05,
            ownerName: "Local Operator"
        )

        // 1. Electron inset overlay above real AXWindow must NOT falsely occlude.
        let insetRes = CursorAnchor.diagnose(
            pid: 4200,
            frontmostPID: 4200,
            windowID: "100",
            windowBounds: targetBounds,
            point: point,
            windows: [insetNonAXOverlay, realWindow],
            scope: .desktop,
            onDisplay: { _ in true }
        )
        #expect(insetRes == .anchored(CursorAnchor(point: point, window: realWindow)))

        // 2. Unpinned target (`windowID == nil`) prefers the real AXWindow over an overlay above it.
        let unpinnedRes = CursorAnchor.diagnose(
            pid: 4200,
            frontmostPID: 4200,
            windowID: nil,
            windowBounds: nil,
            point: point,
            windows: [insetNonAXOverlay, realWindow],
            scope: .desktop,
            onDisplay: { _ in true }
        )
        #expect(unpinnedRes == .anchored(CursorAnchor(point: point, window: realWindow)))

        // 3. Ultra-low-alpha same-PID non-AX helper overlay intersecting target must NOT falsely occlude.
        let lowAlphaRes = CursorAnchor.diagnose(
            pid: 4200,
            frontmostPID: 4200,
            windowID: "100",
            windowBounds: nil,
            point: point,
            windows: [lowAlphaNonAXHelper, realWindow],
            scope: .desktop,
            onDisplay: { _ in true }
        )
        #expect(lowAlphaRes == .anchored(CursorAnchor(point: point, window: realWindow)))

        // 4. Same-bounds same-PID non-AX overlay must NOT break 1-to-1 `matchingAXWindow`.
        #expect(
            CursorWindow.matchingAXWindow(
                pid: 4200,
                id: "100",
                bounds: targetBounds,
                windows: [sameBoundsNonAXOverlay, realWindow]
            ) == realWindow
        )

        // 5. Frame-tick equality invariant: AX-annotated window equals lightweight frame-tick CursorWindow.
        let frameTickWindow = CursorWindow(pid: 4200, id: "100", bounds: targetBounds, layer: 0)
        #expect(realWindow == frameTickWindow)

        // 6. Real occluders MUST STILL BLOCK with structured diagnostics:
        let realSamePIDSheet = CursorWindow(
            pid: 4200,
            id: "200",
            bounds: CGRect(x: 300, y: 200, width: 400, height: 300),
            layer: 0,
            isAXWindow: true,
            title: "Save",
            alpha: 1.0,
            ownerName: "Local Operator"
        )
        let unknownAXSamePID = CursorWindow(
            pid: 4200,
            id: "201",
            bounds: CGRect(x: 300, y: 200, width: 400, height: 300),
            layer: 0,
            isAXWindow: nil,
            title: "",
            alpha: 1.0,
            ownerName: "Local Operator"
        )
        let titledNonAXSamePID = CursorWindow(
            pid: 4200,
            id: "202",
            bounds: CGRect(x: 300, y: 200, width: 400, height: 300),
            layer: 0,
            isAXWindow: false,
            title: "Confirm Dialog",
            alpha: 1.0,
            ownerName: "Local Operator"
        )
        let opaqueHighLayerSamePID = CursorWindow(
            pid: 4200,
            id: "203",
            bounds: CGRect(x: 300, y: 200, width: 400, height: 300),
            layer: 8,
            isAXWindow: false,
            title: "",
            alpha: 1.0,
            ownerName: "Local Operator"
        )
        let crossPIDLowAlpha = CursorWindow(
            pid: 9999,
            id: "300",
            bounds: CGRect(x: 300, y: 200, width: 400, height: 300),
            layer: 0,
            isAXWindow: false,
            title: "",
            alpha: 0.05,
            ownerName: "Foreign Overlay"
        )
        let crossPIDNormal = CursorWindow(
            pid: 7777,
            id: "301",
            bounds: CGRect(x: 300, y: 200, width: 400, height: 300),
            layer: 3,
            isAXWindow: nil,
            title: "Notification",
            alpha: 0.95,
            ownerName: "OtherApp"
        )

        for occluder in [
            realSamePIDSheet,
            unknownAXSamePID,
            titledNonAXSamePID,
            opaqueHighLayerSamePID,
            crossPIDLowAlpha,
            crossPIDNormal,
        ] {
            let res = CursorAnchor.diagnose(
                pid: 4200,
                frontmostPID: 4200,
                windowID: "100",
                windowBounds: targetBounds,
                point: point,
                windows: [occluder, realWindow],
                scope: .desktop,
                onDisplay: { _ in true }
            )
            guard case let .failed(failure) = res else {
                Issue.record("Expected occlusion failure for occluder id=\(occluder.id) pid=\(occluder.pid)")
                continue
            }
            #expect(failure.reason == "occluded_by_window")
            #expect(failure.targetPID == 4200)
            #expect(failure.frontmostPID == 4200)
            #expect(failure.targetWindowID == "100")
            #expect(failure.occluderWindowID == occluder.id)
            #expect(failure.occluderPID == occluder.pid)
            #expect(failure.occluderOwner == occluder.ownerName)
            #expect(failure.occluderLayer == occluder.layer)
            #expect(failure.occluderAlpha == occluder.alpha)

            let details = failure.toErrorDetails()
            #expect(details["reason"] == .string("occluded_by_window"))
            #expect(details["target_pid"] == .int(4200))
            #expect(details["frontmost_pid"] == .int(4200))
            #expect(details["target_window_id"] == .string("100"))
            #expect(details["occluder_window_id"] == .string(occluder.id))
            #expect(details["occluder_pid"] == .int(Int64(occluder.pid)))
            #expect(details["occluder_owner"] == .string(occluder.ownerName ?? ""))
            #expect(details["occluder_layer"] == .int(Int64(occluder.layer)))
            #expect(details["occluder_alpha"] == .double(occluder.alpha))
        }
    }

    @Test("CursorAnchor.diagnose emits structured diagnostics for non-frontmost PID and out-of-bounds points")
    func cursorAnchorDiagnoseNonOcclusionReasons() {
        let targetBounds = CGRect(x: 100, y: 100, width: 800, height: 600)
        let targetWin = CursorWindow(pid: 500, id: "50", bounds: targetBounds, isAXWindow: true)

        // Multi-instance mismatch: frontmost PID is 501 (another instance), target PID is 500.
        let notFront = CursorAnchor.diagnose(
            pid: 500,
            frontmostPID: 501,
            windowID: "50",
            windowBounds: nil,
            point: CGPoint(x: 200, y: 200),
            windows: [targetWin],
            scope: .desktop,
            onDisplay: { _ in true }
        )
        if case let .failed(f) = notFront {
            let details = f.toErrorDetails()
            #expect(details["reason"] == .string("not_frontmost_pid"))
            #expect(details["target_pid"] == .int(500))
            #expect(details["frontmost_pid"] == .int(501))
            #expect(details["target_window_id"] == .string("50"))
            #expect(details["occluder_window_id"] == nil)
        } else {
            Issue.record("Expected not_frontmost_pid failure")
        }

        // Point outside target window
        let outside = CursorAnchor.diagnose(
            pid: 500,
            frontmostPID: 500,
            windowID: "50",
            windowBounds: nil,
            point: CGPoint(x: 10, y: 10),
            windows: [targetWin],
            scope: .desktop,
            onDisplay: { _ in true }
        )
        if case let .failed(f) = outside {
            #expect(f.reason == "point_outside_target_window")
        } else {
            Issue.record("Expected point_outside_target_window failure")
        }

        // Off-display point
        let offDisplay = CursorAnchor.diagnose(
            pid: 500,
            frontmostPID: 500,
            windowID: "50",
            windowBounds: nil,
            point: CGPoint(x: 200, y: 200),
            windows: [targetWin],
            scope: .desktop,
            onDisplay: { _ in false }
        )
        if case let .failed(f) = offDisplay {
            #expect(f.reason == "point_off_display")
        } else {
            Issue.record("Expected point_off_display failure")
        }
    }

    // MARK: - Defect 3: Sparse Chromium/Electron Web Shell Detection

    @Test("AXDiffEngine.looksLikeSparseWebShell detects cold empty Chromium/Electron shells without slowing native apps")
    func sparseWebShellDetection() {
        let winNode = RawAXNode(
            identityKey: "0#AXWindow#",
            parentIdentityKey: nil,
            index: 0,
            role: "AXWindow",
            name: "Chrome",
            value: nil,
            enabled: true,
            focused: true,
            bounds: Rect(x: 0, y: 0, width: 1440, height: 900),
            actions: []
        )
        let blankWebContainer = RawAXNode(
            identityKey: "0.0#AXGroup#",
            parentIdentityKey: "0#AXWindow#",
            index: 0,
            role: "AXGroup",
            name: nil,
            value: nil,
            enabled: true,
            focused: false,
            bounds: Rect(x: 0, y: 80, width: 1440, height: 820),
            actions: []
        )
        #expect(AXDiffEngine.looksLikeSparseWebShell(nodes: [winNode, blankWebContainer]) == true)

        // Once AXWebArea appears, no further settle is needed.
        let webArea = RawAXNode(
            identityKey: "0.0.0#AXWebArea#",
            parentIdentityKey: "0.0#AXGroup#",
            index: 0,
            role: "AXWebArea",
            name: "Inbox",
            value: nil,
            enabled: true,
            focused: false,
            bounds: Rect(x: 0, y: 80, width: 1440, height: 820),
            actions: []
        )
        #expect(AXDiffEngine.looksLikeSparseWebShell(nodes: [winNode, blankWebContainer, webArea]) == false)

        // Native app with small buttons (no large blank AXGroup >= 300x200) -> zero settle wait.
        let smallBtn = RawAXNode(
            identityKey: "0.0#AXButton#",
            parentIdentityKey: "0#AXWindow#",
            index: 0,
            role: "AXButton",
            name: "OK",
            value: nil,
            enabled: true,
            focused: false,
            bounds: Rect(x: 20, y: 20, width: 80, height: 28),
            actions: ["AXPress"]
        )
        #expect(AXDiffEngine.looksLikeSparseWebShell(nodes: [winNode, smallBtn]) == false)

        // Populated tree (> 60 nodes) -> false even without AXWebArea.
        var manyNodes: [RawAXNode] = [winNode, blankWebContainer]
        for idx in 1...65 {
            manyNodes.append(RawAXNode(
                identityKey: "0.\(idx)#AXStaticText#",
                parentIdentityKey: "0#AXWindow#",
                index: idx,
                role: "AXStaticText",
                name: "Item \(idx)",
                value: nil,
                enabled: true,
                focused: false,
                bounds: Rect(x: 10, y: Double(idx * 20), width: 100, height: 18),
                actions: []
            ))
        }
        #expect(AXDiffEngine.looksLikeSparseWebShell(nodes: manyNodes) == false)
    }

    // MARK: - Defect 4: Vision OCR Coordinate Math, Real VNRecognizeTextRequest, and Wire Contract

    @Test("OCRGeometry flips Vision bottom-left rects into top-left normalized, model_visible, and desktop bounds")
    func ocrGeometryCoordinateConversionAndSorting() throws {
        let captureBounds = Rect(x: 184.0, y: 95.0, width: 1440.0, height: 900.0)
        let geometry = FrameGeometry(
            native: try FrameSize(width: 2880, height: 1800),
            modelVisible: try FrameSize(width: 1440, height: 900),
            captureBounds: captureBounds
        )

        // Vision rect: bottom-left x=0.425, bottomY=0.440, width=0.047, height=0.027
        // Expected top-left Y = 1.0 - 0.440 - 0.027 = 0.533
        let block = OCRGeometry.makeBlock(
            text: "Allow",
            confidence: 0.98,
            visionBoundingBox: CGRect(x: 0.425, y: 0.440, width: 0.047, height: 0.027),
            geometry: geometry
        )

        #expect(abs(block.normalizedBounds.x - 0.425) < 1e-6)
        #expect(abs(block.normalizedBounds.y - 0.533) < 1e-6)
        #expect(abs(block.normalizedBounds.width - 0.047) < 1e-6)
        #expect(abs(block.normalizedBounds.height - 0.027) < 1e-6)

        #expect(abs(block.bounds.x - (0.425 * 1440.0)) < 1e-4)
        #expect(abs(block.bounds.y - (0.533 * 900.0)) < 1e-4)
        #expect(abs(block.bounds.width - (0.047 * 1440.0)) < 1e-4)
        #expect(abs(block.bounds.height - (0.027 * 900.0)) < 1e-4)

        let desktop = try #require(block.desktopBounds)
        #expect(abs(desktop.x - (184.0 + 0.425 * 1440.0)) < 1e-4)
        #expect(abs(desktop.y - (95.0 + 0.533 * 900.0)) < 1e-4)
        #expect(abs(desktop.width - (0.047 * 1440.0)) < 1e-4)
        #expect(abs(desktop.height - (0.027 * 900.0)) < 1e-4)

        // When captureBounds is nil, desktopBounds is nil.
        let noCaptureGeom = FrameGeometry(
            native: try FrameSize(width: 800, height: 600),
            modelVisible: try FrameSize(width: 800, height: 600)
        )
        let blockNoDesktop = OCRGeometry.makeBlock(
            text: "OK",
            confidence: 0.99,
            visionBoundingBox: CGRect(x: 0.1, y: 0.8, width: 0.2, height: 0.1),
            geometry: noCaptureGeom
        )
        #expect(blockNoDesktop.desktopBounds == nil)
        #expect(abs(blockNoDesktop.normalizedBounds.y - 0.1) < 1e-6)

        // Reading-order sort: same visual line with 2px vertical jitter still sorts left-to-right.
        let bRight = OCRTextBlock(
            text: "Continue",
            confidence: 0.99,
            bounds: Rect(x: 420, y: 98, width: 120, height: 28),
            normalizedBounds: Rect(x: 0.42, y: 0.098, width: 0.12, height: 0.028)
        )
        let bLeft = OCRTextBlock(
            text: "Allow",
            confidence: 0.99,
            bounds: Rect(x: 80, y: 100, width: 90, height: 28),
            normalizedBounds: Rect(x: 0.08, y: 0.100, width: 0.09, height: 0.028)
        )
        let bLower = OCRTextBlock(
            text: "Select all",
            confidence: 0.99,
            bounds: Rect(x: 80, y: 300, width: 140, height: 28),
            normalizedBounds: Rect(x: 0.08, y: 0.300, width: 0.14, height: 0.028)
        )
        let sorted = OCRGeometry.sortReadingOrder([bLower, bRight, bLeft])
        #expect(sorted.map(\.text) == ["Allow", "Continue", "Select all"])
    }

    @Test("VisionOCREngine recognizes text labels on a synthetically rendered CGImage in top-left coordinates")
    func visionOCREngineRecognizesSyntheticImage() throws {
        let width = 800
        let height = 480
        let image = try makeSyntheticTextImage(
            width: width,
            height: height,
            labels: [
                // Drawn in top-left pixel coordinates; helper converts for CoreGraphics bottom-left context.
                (text: "Allow", topLeftX: 70, topLeftY: 75),
                (text: "Continue", topLeftX: 430, topLeftY: 75),
                (text: "Select all", topLeftX: 70, topLeftY: 300),
            ]
        )

        let captureBounds = Rect(x: 200, y: 120, width: 800, height: 480)
        let geometry = FrameGeometry(
            native: try FrameSize(width: width, height: height),
            modelVisible: try FrameSize(width: width, height: height),
            captureBounds: captureBounds
        )

        let result = try VisionOCREngine.recognizeText(cgImage: image, geometry: geometry)
        #expect(result.latencyMs >= 0.0)
        #expect(result.blocks.count >= 3)

        let allow = try #require(result.blocks.first { $0.text.localizedCaseInsensitiveContains("Allow") })
        let cont = try #require(result.blocks.first { $0.text.localizedCaseInsensitiveContains("Continue") })
        let selectAll = try #require(result.blocks.first { $0.text.localizedCaseInsensitiveContains("Select all") })

        // Verify top-left geometry: Allow & Continue are in the upper half (y < 200),
        // Select all is in the lower half (y > 240), and Allow is left of Continue.
        #expect(allow.bounds.y < 200.0)
        #expect(cont.bounds.y < 200.0)
        #expect(selectAll.bounds.y > 240.0)
        #expect(allow.bounds.x < cont.bounds.x)
        #expect(allow.confidence > 0.3)

        // Verify desktop_bounds offsets correctly into captureBounds.
        let allowDesktop = try #require(allow.desktopBounds)
        #expect(allowDesktop.x >= captureBounds.x && allowDesktop.x < captureBounds.x + captureBounds.width / 2.0)
        #expect(allowDesktop.y >= captureBounds.y && allowDesktop.y < captureBounds.y + 200.0)

        // Verify reading order puts Allow before Continue and both before Select all.
        let texts = result.blocks.map(\.text)
        let allowIdx = try #require(texts.firstIndex { $0.localizedCaseInsensitiveContains("Allow") })
        let contIdx = try #require(texts.firstIndex { $0.localizedCaseInsensitiveContains("Continue") })
        let selectIdx = try #require(texts.firstIndex { $0.localizedCaseInsensitiveContains("Select all") })
        #expect(allowIdx < contIdx)
        #expect(contIdx < selectIdx)
    }

    @Test("Wire contract advertises vision_ocr and encodes mode='ocr', include_ocr=true, and WindowInfo optional metadata")
    func wireContractOCRObservationAndWindowInfo() throws {
        #expect(ComputerProtocol.defaultCapabilities.contains("vision_ocr"))

        let encoder = JSONEncoder()
        let decoder = JSONDecoder()

        // 1. ObserveParams decodes mode="ocr" and include_ocr=true.
        let ocrParamsJSON = Data(#"{"target":{"app_id":"com.example.App","window_id":"42"},"mode":"ocr"}"#.utf8)
        let ocrParams = try decoder.decode(ObserveParams.self, from: ocrParamsJSON)
        #expect(ocrParams.mode == .ocr)
        #expect(ocrParams.includeOcr == nil)

        let combinedParamsJSON = Data(#"{"target":{"app_id":"com.example.App"},"mode":"window_screenshot","include_ocr":true}"#.utf8)
        let combinedParams = try decoder.decode(ObserveParams.self, from: combinedParamsJSON)
        #expect(combinedParams.mode == .windowScreenshot)
        #expect(combinedParams.includeOcr == true)

        // 2. ObservationResult for mode="ocr" omits data_b64 while retaining frame_id/sha256/geometry + ocr_blocks + ocr_latency_ms.
        let geom = FrameGeometry(
            native: try FrameSize(width: 1440, height: 900),
            modelVisible: try FrameSize(width: 1440, height: 900),
            captureBounds: Rect(x: 100, y: 50, width: 1440, height: 900)
        )
        let ocrFrame = FramePayload(
            frameId: "f-ocr-1",
            mimeType: "image/png",
            dataB64: nil,
            artifactPath: nil,
            sha256: "deadbeef",
            geometry: geom
        )
        let block = OCRTextBlock(
            text: "Allow",
            confidence: 0.98,
            bounds: Rect(x: 612, y: 480, width: 68, height: 24),
            normalizedBounds: Rect(x: 0.425, y: 0.533, width: 0.047, height: 0.027),
            desktopBounds: Rect(x: 712, y: 530, width: 68, height: 24)
        )
        let ocrObs = ObservationResult(
            observationId: "obs_ocr_1",
            target: Target(appId: "com.example.App", windowId: "42"),
            capturedAt: 1797350100.0,
            mode: .ocr,
            tree: nil,
            frame: ocrFrame,
            windowTitle: "Dialog",
            secureInput: false,
            ocrBlocks: [block],
            ocrLatencyMs: 42.5
        )
        let ocrData = try encoder.encode(ocrObs)
        let ocrJSON = try #require(try JSONSerialization.jsonObject(with: ocrData) as? [String: Any])
        #expect(ocrJSON["mode"] as? String == "ocr")
        #expect(ocrJSON["ocr_latency_ms"] as? Double == 42.5)
        let frameObj = try #require(ocrJSON["frame"] as? [String: Any])
        #expect(frameObj["frame_id"] as? String == "f-ocr-1")
        #expect(frameObj["sha256"] as? String == "deadbeef")
        #expect(frameObj["data_b64"] == nil)
        let blocksArr = try #require(ocrJSON["ocr_blocks"] as? [[String: Any]])
        #expect(blocksArr.count == 1)
        #expect(Set(blocksArr[0].keys) == ["text", "confidence", "bounds", "normalized_bounds", "desktop_bounds"])

        let ocrObsRT = try decoder.decode(ObservationResult.self, from: ocrData)
        #expect(ocrObsRT == ocrObs)

        // 3. ObservationResult for window_screenshot + include_ocr=true carries BOTH data_b64 and ocr_blocks.
        let combinedFrame = FramePayload(
            frameId: "f-comb-1",
            mimeType: "image/png",
            dataB64: "iVBORw0KGgo=",
            sha256: "cafe",
            geometry: geom
        )
        let combinedObs = ObservationResult(
            observationId: "obs_comb_1",
            target: Target(appId: "com.example.App"),
            capturedAt: 1797350101.0,
            mode: .windowScreenshot,
            tree: nil,
            frame: combinedFrame,
            windowTitle: "Main",
            secureInput: false,
            ocrBlocks: [block],
            ocrLatencyMs: 31.2
        )
        let combinedData = try encoder.encode(combinedObs)
        let combinedJSON = try #require(try JSONSerialization.jsonObject(with: combinedData) as? [String: Any])
        let combinedFrameObj = try #require(combinedJSON["frame"] as? [String: Any])
        #expect(combinedFrameObj["data_b64"] as? String == "iVBORw0KGgo=")
        #expect((combinedJSON["ocr_blocks"] as? [[String: Any]])?.count == 1)
        #expect(combinedJSON["ocr_latency_ms"] as? Double == 31.2)

        // 4. WindowInfo omits nil optional fields and emits snake_case optional fields when populated.
        let minimalWin = WindowInfo(
            windowId: "10",
            title: "Doc",
            bounds: Rect(x: 0, y: 0, width: 800, height: 600),
            focused: true,
            minimized: false
        )
        let minimalObj = try #require(try JSONSerialization.jsonObject(with: encoder.encode(minimalWin)) as? [String: Any])
        #expect(Set(minimalObj.keys) == ["window_id", "title", "bounds", "focused", "minimized"])

        let richWin = WindowInfo(
            windowId: "10",
            title: "Doc",
            bounds: Rect(x: 0, y: 0, width: 800, height: 600),
            focused: true,
            minimized: false,
            isMain: true,
            hasAxWindow: true,
            onscreen: true,
            layer: 0
        )
        let richData = try encoder.encode(richWin)
        let richObj = try #require(try JSONSerialization.jsonObject(with: richData) as? [String: Any])
        #expect(Set(richObj.keys) == ["window_id", "title", "bounds", "focused", "minimized", "is_main", "has_ax_window", "onscreen", "layer"])
        #expect(try decoder.decode(WindowInfo.self, from: richData) == richWin)
    }

    // MARK: - Defect 5: apps(list) Filtering/Sorting & window_off_space Error Mapping

    @Test("WindowPIDResolver.filterAndSortWindows strips Electron non-AX child overlays and sorts main/focused window first")
    func windowFilteringAndSorting() {
        let mainWin = WindowInfo(
            windowId: "100",
            title: "Local Operator",
            bounds: Rect(x: 100, y: 50, width: 1440, height: 900),
            focused: false,
            minimized: false,
            isMain: true,
            hasAxWindow: true,
            onscreen: true,
            layer: 0
        )
        let electronInsetOverlay = WindowInfo(
            windowId: "101",
            title: "",
            bounds: Rect(x: 106, y: 54, width: 1428, height: 892),
            focused: false,
            minimized: false,
            isMain: false,
            hasAxWindow: false,
            onscreen: true,
            layer: 0
        )
        let tinyHelper = WindowInfo(
            windowId: "102",
            title: "  ",
            bounds: Rect(x: 0, y: 0, width: 24, height: 24),
            focused: false,
            minimized: false,
            isMain: false,
            hasAxWindow: false,
            onscreen: true,
            layer: 0
        )
        let secondaryAXWin = WindowInfo(
            windowId: "103",
            title: "DevTools",
            bounds: Rect(x: 200, y: 100, width: 1000, height: 700),
            focused: false,
            minimized: false,
            isMain: false,
            hasAxWindow: true,
            onscreen: true,
            layer: 0
        )
        let titledNonAXPanel = WindowInfo(
            windowId: "104",
            title: "Quick HUD",
            bounds: Rect(x: 200, y: 200, width: 300, height: 200),
            focused: false,
            minimized: false,
            isMain: false,
            hasAxWindow: false,
            onscreen: true,
            layer: 3
        )

        let sorted = WindowPIDResolver.filterAndSortWindows([
            electronInsetOverlay,
            tinyHelper,
            titledNonAXPanel,
            secondaryAXWin,
            mainWin,
        ])
        // Overlays & tiny empty helpers removed; real main AXWindow guaranteed at index 0.
        #expect(sorted.map(\.windowId) == ["100", "103", "104"])

        // Focused window always beats non-focused even if smaller / non-main.
        let focusedSecondary = WindowInfo(
            windowId: "103",
            title: "DevTools",
            bounds: Rect(x: 200, y: 100, width: 600, height: 400),
            focused: true,
            minimized: false,
            isMain: false,
            hasAxWindow: true,
            onscreen: true,
            layer: 0
        )
        let sortedWithFocus = WindowPIDResolver.filterAndSortWindows([mainWin, focusedSecondary])
        #expect(sortedWithFocus.map(\.windowId) == ["103", "100"])

        // When no AX windows are known (`hasAxWindow == nil`), never filter out windows!
        let untrustedOverlay = WindowInfo(
            windowId: "201",
            title: "",
            bounds: Rect(x: 106, y: 54, width: 1428, height: 892),
            focused: false,
            minimized: false
        )
        let untrustedMain = WindowInfo(
            windowId: "200",
            title: "App",
            bounds: Rect(x: 100, y: 50, width: 1440, height: 900),
            focused: false,
            minimized: false
        )
        let sortedUntrusted = WindowPIDResolver.filterAndSortWindows([untrustedOverlay, untrustedMain])
        #expect(sortedUntrusted.map(\.windowId) == ["200", "201"])
    }

    @Test("WindowPresence classification and ScreenCaptureErrorClassifier map off-Space windows and SCStreamError -3811/-3805/-3807")
    func offSpacePresenceAndSCStreamErrorClassification() {
        let onScreenByPID: [pid_t: Set<String>] = [1001: ["10"]]
        let allSpacesByPID: [pid_t: Set<String>] = [1001: ["10", "20"], 2002: ["30"]]

        #expect(
            WindowPIDResolver.classifyWindowPresence(
                windowId: "10",
                targetPID: 1001,
                onScreenWindowIDsByPID: onScreenByPID,
                allWindowIDsByPID: allSpacesByPID
            ) == .onScreen
        )
        #expect(
            WindowPIDResolver.classifyWindowPresence(
                windowId: "20",
                targetPID: 1001,
                onScreenWindowIDsByPID: onScreenByPID,
                allWindowIDsByPID: allSpacesByPID
            ) == .offSpace
        )
        #expect(
            WindowPIDResolver.classifyWindowPresence(
                windowId: nil,
                targetPID: 2002,
                onScreenWindowIDsByPID: onScreenByPID,
                allWindowIDsByPID: allSpacesByPID
            ) == .offSpace
        )
        #expect(
            WindowPIDResolver.classifyWindowPresence(
                windowId: "999",
                targetPID: 1001,
                onScreenWindowIDsByPID: onScreenByPID,
                allWindowIDsByPID: allSpacesByPID
            ) == .notFound
        )

        // ScreenCaptureKit SCStreamErrorDomain mapping (-3811, -3805, -3807).
        for code in [-3811, -3805, -3807] {
            let direct = NSError(domain: ScreenCaptureErrorClassifier.scStreamErrorDomain, code: code)
            #expect(ScreenCaptureErrorClassifier.offSpaceSCErrorCode(from: direct) == code)

            let shortDomain = NSError(domain: "SCStreamErrorDomain", code: code)
            #expect(ScreenCaptureErrorClassifier.offSpaceSCErrorCode(from: shortDomain) == code)

            let wrapped = NSError(
                domain: "com.local-operator.wrapper",
                code: 1,
                userInfo: [NSUnderlyingErrorKey: direct]
            )
            #expect(ScreenCaptureErrorClassifier.offSpaceSCErrorCode(from: wrapped) == code)
        }

        let unrelatedCode = NSError(domain: ScreenCaptureErrorClassifier.scStreamErrorDomain, code: -3801)
        #expect(ScreenCaptureErrorClassifier.offSpaceSCErrorCode(from: unrelatedCode) == nil)
        let unrelatedDomain = NSError(domain: NSPOSIXErrorDomain, code: -3811)
        #expect(ScreenCaptureErrorClassifier.offSpaceSCErrorCode(from: unrelatedDomain) == nil)

        // Structured 409 window_off_space error details.
        let apiErr = ScreenCaptureErrorClassifier.makeWindowOffSpaceError(
            appId: "com.google.Chrome",
            windowId: "8421",
            scErrorCode: -3811,
            reason: "sc_stream_error_off_space"
        )
        #expect(apiErr.httpStatus == 409)
        #expect(apiErr.code == RecordingErrorCode.windowOffSpace)
        #expect(apiErr.code == "window_off_space")
        #expect(apiErr.retryable == true)
        #expect(apiErr.details["app_id"] == .string("com.google.Chrome"))
        #expect(apiErr.details["window_id"] == .string("8421"))
        #expect(apiErr.details["sc_error_code"] == .int(-3811))
        #expect(apiErr.details["reason"] == .string("sc_stream_error_off_space"))
    }

    @Test("ComputerHTTPServer round-trips POST /observe with mode='ocr' and include_ocr=true over loopback")
    func httpServerObserveOCRWireRoundTrip() async throws {
        final class OCRMockHandler: ComputerHostHandler, @unchecked Sendable {
            func isReady() async -> Bool { true }
            func handleStatus(context: AuthenticatedRequestContext, params: StatusParams) async throws -> StatusResult {
                StatusResult(
                    platform: "darwin", arch: "arm64", appVersion: "0.1.0",
                    capabilities: ComputerProtocol.defaultCapabilities,
                    permissions: PermissionsSnapshot(accessibility: .granted, screenRecording: .granted, microphone: .notDetermined, input: .granted),
                    frontmostAppId: nil, displays: [], activeLease: nil, listening: false, captureTier: 0
                )
            }
            func handleApps(context: AuthenticatedRequestContext, params: AppsParams) async throws -> AppsResult {
                AppsResult(apps: [], focusedWindowId: nil)
            }
            func handleObserve(context: AuthenticatedRequestContext, params: ObserveParams) async throws -> ObservationResult {
                let geom = FrameGeometry(
                    native: try FrameSize(width: 1440, height: 900),
                    modelVisible: try FrameSize(width: 1440, height: 900),
                    captureBounds: Rect(x: 100, y: 50, width: 720, height: 450)
                )
                let frame = FramePayload(
                    frameId: "f-http-ocr",
                    mimeType: "image/png",
                    dataB64: params.mode == .ocr ? nil : "iVBORw0KGgo=",
                    artifactPath: nil,
                    sha256: "abc",
                    geometry: geom
                )
                let includeBlocks = (params.mode == .ocr || params.includeOcr == true)
                let blocks: [OCRTextBlock]? = includeBlocks
                    ? [
                        OCRTextBlock(
                            text: "Allow",
                            confidence: 0.98,
                            bounds: Rect(x: 612, y: 480, width: 68, height: 24),
                            normalizedBounds: Rect(x: 0.425, y: 0.533, width: 0.047, height: 0.027),
                            desktopBounds: Rect(x: 406, y: 290, width: 34, height: 12)
                        ),
                    ]
                    : nil
                return ObservationResult(
                    observationId: "obs_http_ocr",
                    target: params.target,
                    capturedAt: 1_797_350_100.0,
                    mode: params.mode,
                    tree: nil,
                    frame: frame,
                    windowTitle: "Test Window",
                    secureInput: false,
                    ocrBlocks: blocks,
                    ocrLatencyMs: includeBlocks ? 19.5 : nil
                )
            }
            func handleAct(context: AuthenticatedRequestContext, params: ActParams) async throws -> ActionReceipt {
                ActionReceipt(actionKind: params.action.kind, observationId: params.action.observationId)
            }
            func handleBatch(context: AuthenticatedRequestContext, params: BatchParams) async throws -> BatchResult {
                BatchResult(receipts: [], completed: 0, failedIndex: nil, remaining: 0)
            }
            func handleLease(context: AuthenticatedRequestContext, params: LeaseParams) async throws -> LeaseResult {
                LeaseResult(leaseId: "l1", lease: nil)
            }
            func handlePermissionsGuide(context: AuthenticatedRequestContext, params: PermissionsGuideParams) async throws -> PermissionsGuideResult {
                PermissionsGuideResult(permission: params.permission, state: .granted, opened: false, restartRequired: false, instructions: "")
            }
            func handleHUDShow(context: AuthenticatedRequestContext, params: HUDShowParams) async throws -> HUDVisibilityResult { HUDVisibilityResult(visible: true) }
            func handleHUDHide(context: AuthenticatedRequestContext, params: HUDHideParams) async throws -> HUDVisibilityResult { HUDVisibilityResult(visible: false) }
            func handleHUDDisplay(context: AuthenticatedRequestContext, params: HUDDisplayParams) async throws -> HUDDisplayResult { HUDDisplayResult(displayed: true) }
            func handleVoiceToggle(context: AuthenticatedRequestContext, params: VoiceToggleParams) async throws -> VoiceToggleResult { VoiceToggleResult(enabled: params.enabled, sessionId: context.sessionId) }
            func handleShortcutConfigure(context: AuthenticatedRequestContext, params: ShortcutConfigureParams) async throws -> ShortcutConfigureResult { ShortcutConfigureResult(ok: true, registered: false, shortcut: params.shortcut, enabled: params.enabled, error: nil) }
            func handleShortcutTest(context: AuthenticatedRequestContext, params: ShortcutTestParams) async throws -> ShortcutTestResult { ShortcutTestResult(ok: true, armed: false, registered: false, shortcut: "", deliveryCount: 0, lastDeliveredAt: nil) }
            func handleDirectEvents(context: AuthenticatedRequestContext, params: DirectEventsParams) async throws -> DirectEventsResult { DirectEventsResult(events: [], latestSeq: 0) }
            func handleDirectAck(context: AuthenticatedRequestContext, params: DirectAckParams) async throws -> DirectAckResult { DirectAckResult(ok: true, requestId: params.requestId) }
            func handleRestart(context: AuthenticatedRequestContext, params: RestartParams) async throws -> RestartResult { RestartResult(accepted: true, oldInstanceId: "old") }
        }

        let instanceId = "inst-ocr-\(UUID().uuidString.lowercased())"
        let sessionKey = DiscoveryStore.generateHexKey()
        let controlKey = DiscoveryStore.generateHexKey()
        let server = ComputerHTTPServer(
            instanceId: instanceId,
            sessionKey: sessionKey,
            controlKey: controlKey,
            handler: OCRMockHandler()
        )
        let port = try await server.start()
        defer { server.stop() }

        func postObserve(_ paramsJSON: String) async throws -> [String: Any] {
            var req = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/observe")!)
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.setValue(sessionKey, forHTTPHeaderField: ComputerProtocol.keyHeader)
            req.setValue(instanceId, forHTTPHeaderField: ComputerProtocol.instanceHeader)
            let body = """
            {"proto":1,"request_id":"req-\(UUID().uuidString)","invocation_source":"agent_tool","session_id":"sess-ocr","params":\(paramsJSON)}
            """
            req.httpBody = Data(body.utf8)
            let (data, resp) = try await URLSession.shared.data(for: req)
            let httpResp = try #require(resp as? HTTPURLResponse)
            #expect(httpResp.statusCode == 200)
            let root = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
            return try #require(root["result"] as? [String: Any])
        }

        // 1. mode="ocr": omits frame.data_b64, emits ocr_blocks + ocr_latency_ms.
        let ocrResult = try await postObserve(#"{"target":{"app_id":"com.google.Chrome","window_id":"77"},"mode":"ocr"}"#)
        #expect(ocrResult["mode"] as? String == "ocr")
        let ocrFrame = try #require(ocrResult["frame"] as? [String: Any])
        #expect(ocrFrame["data_b64"] == nil)
        #expect(ocrFrame["frame_id"] as? String == "f-http-ocr")
        let ocrBlocks = try #require(ocrResult["ocr_blocks"] as? [[String: Any]])
        #expect(ocrBlocks.count == 1)
        #expect(ocrBlocks[0]["text"] as? String == "Allow")
        #expect(ocrResult["ocr_latency_ms"] as? Double == 19.5)

        // 2. mode="window_screenshot" + include_ocr=true: includes BOTH data_b64 AND ocr_blocks.
        let comboResult = try await postObserve(#"{"target":{"app_id":"com.google.Chrome","window_id":"77"},"mode":"window_screenshot","include_ocr":true}"#)
        #expect(comboResult["mode"] as? String == "window_screenshot")
        let comboFrame = try #require(comboResult["frame"] as? [String: Any])
        #expect(comboFrame["data_b64"] as? String == "iVBORw0KGgo=")
        #expect((comboResult["ocr_blocks"] as? [[String: Any]])?.count == 1)
    }

    // MARK: - Synthetic CoreGraphics + CoreText Image Renderer for Vision OCR Test

    private func makeSyntheticTextImage(
        width: Int,
        height: Int,
        labels: [(text: String, topLeftX: CGFloat, topLeftY: CGFloat)]
    ) throws -> CGImage {
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        let bitmapInfo = CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.premultipliedFirst.rawValue
        guard let ctx = CGContext(
            data: nil,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: width * 4,
            space: colorSpace,
            bitmapInfo: bitmapInfo
        ) else {
            throw NSError(domain: "DogfoodFixesTests", code: 1, userInfo: [NSLocalizedDescriptionKey: "Failed to create CGContext"])
        }

        // Crisp high-contrast white background and dark slate text.
        ctx.setFillColor(CGColor(red: 1.0, green: 1.0, blue: 1.0, alpha: 1.0))
        ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))

        let font = CTFontCreateWithName("Helvetica-Bold" as CFString, 38.0, nil)
        let textColor = CGColor(red: 0.05, green: 0.05, blue: 0.05, alpha: 1.0)
        let attrs: [CFString: Any] = [
            kCTFontAttributeName: font,
            kCTForegroundColorAttributeName: textColor,
        ]

        ctx.textMatrix = .identity
        for label in labels {
            let attrStr = CFAttributedStringCreate(nil, label.text as CFString, attrs as CFDictionary)!
            let line = CTLineCreateWithAttributedString(attrStr)
            // CoreGraphics context origin is bottom-left; convert desired top-left Y to baseline Y.
            let baselineY = CGFloat(height) - label.topLeftY - 34.0
            ctx.textPosition = CGPoint(x: label.topLeftX, y: baselineY)
            CTLineDraw(line, ctx)
        }

        guard let cgImage = ctx.makeImage() else {
            throw NSError(domain: "DogfoodFixesTests", code: 2, userInfo: [NSLocalizedDescriptionKey: "Failed to create CGImage"])
        }
        return cgImage
    }
}
