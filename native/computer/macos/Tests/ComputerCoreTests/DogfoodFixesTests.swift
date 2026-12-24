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
        // macOS-realistic attached AXSheet: omitted from kAXWindowsAttribute (`isAXWindow: false`),
        // empty title, Layer 0, opaque, sub-window size (320x180 inside 1440x900).
        let realisticAXSheet = CursorWindow(
            pid: 4200,
            id: "204",
            bounds: CGRect(x: 300, y: 260, width: 320, height: 180),
            layer: 0,
            isAXWindow: false,
            title: "",
            alpha: 1.0,
            ownerName: "Local Operator"
        )
        // macOS-realistic _NSPopoverWindow: omitted from kAXWindowsAttribute (`isAXWindow: false`),
        // empty title, Layer 0, alpha 0.90, sub-window size (240x168).
        let realisticNSPopover = CursorWindow(
            pid: 4200,
            id: "205",
            bounds: CGRect(x: 320, y: 280, width: 240, height: 168),
            layer: 0,
            isAXWindow: false,
            title: "",
            alpha: 0.90,
            ownerName: "Local Operator"
        )
        // macOS-realistic floating Layer 3 NSPanel: omitted from kAXWindowsAttribute (`isAXWindow: false`),
        // empty title, Layer 3, opaque (both sub-window and full-window MUST occlude!).
        let realisticFloatingPanel = CursorWindow(
            pid: 4200,
            id: "206",
            bounds: CGRect(x: 300, y: 270, width: 300, height: 184),
            layer: 3,
            isAXWindow: false,
            title: "",
            alpha: 1.0,
            ownerName: "Local Operator"
        )
        let fullWindowLayer3Panel = CursorWindow(
            pid: 4200,
            id: "207",
            bounds: targetBounds,
            layer: 3,
            isAXWindow: false,
            title: "",
            alpha: 1.0,
            ownerName: "Local Operator"
        )
        let fullWindowLayer1Panel = CursorWindow(
            pid: 4200,
            id: "208",
            bounds: targetBounds,
            layer: 1,
            isAXWindow: false,
            title: "",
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
            realisticAXSheet,
            realisticNSPopover,
            realisticFloatingPanel,
            fullWindowLayer3Panel,
            fullWindowLayer1Panel,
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

        // 7. Unpinned (`windowID == nil`) and `.app`-scoped clicks targeting an 800x632 main
        // window covered by realistic macOS AXSheet (320x180), NSPopover (240x168), or Layer 3
        // NSPanel (300x184) with `isAXWindow: false` MUST ALSO fail closed with `occluded_by_window`.
        let smallMainBounds = CGRect(x: 100, y: 80, width: 800, height: 632)
        let smallMainWin = CursorWindow(
            pid: 5100,
            id: "4514",
            bounds: smallMainBounds,
            layer: 0,
            isAXWindow: true,
            title: "Document",
            alpha: 1.0,
            ownerName: "TestApp"
        )
        let macOSSheet = CursorWindow(
            pid: 5100,
            id: "4515",
            bounds: CGRect(x: 340, y: 120, width: 320, height: 180),
            layer: 0,
            isAXWindow: false,
            title: "",
            alpha: 1.0,
            ownerName: "TestApp"
        )
        let macOSPopover = CursorWindow(
            pid: 5100,
            id: "4497",
            bounds: CGRect(x: 360, y: 140, width: 240, height: 168),
            layer: 0,
            isAXWindow: false,
            title: "",
            alpha: 0.90,
            ownerName: "TestApp"
        )
        let macOSPanel = CursorWindow(
            pid: 5100,
            id: "4516",
            bounds: CGRect(x: 350, y: 130, width: 300, height: 184),
            layer: 3,
            isAXWindow: false,
            title: "",
            alpha: 1.0,
            ownerName: "TestApp"
        )
        let coveredPoint = CGPoint(x: 460, y: 200)
        for overlay in [macOSSheet, macOSPopover, macOSPanel] {
            for scope in [CursorScope.desktop, CursorScope.app] {
                let res = CursorAnchor.diagnose(
                    pid: 5100,
                    frontmostPID: 5100,
                    windowID: nil,
                    windowBounds: nil,
                    point: coveredPoint,
                    windows: [overlay, smallMainWin],
                    scope: scope,
                    onDisplay: { _ in true }
                )
                guard case let .failed(failure) = res else {
                    Issue.record("Expected unpinned \(scope) occlusion failure for overlay id=\(overlay.id)")
                    continue
                }
                #expect(failure.reason == "occluded_by_window")
                #expect(failure.occluderWindowID == overlay.id)
                #expect(failure.occluderLayer == overlay.layer)
            }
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

    // MARK: - macOS 27.2 Full-Display Shell Canvas & Hardware Cursor Occlusion

    @Test("macOS 27 hardware Cursor sprite and AX-verified full-display shell canvases pass through while banners, Dock, Mission Control, spoofs, and real overlays fail closed")
    func macOS27ShellCanvasesVsRealOccluders() throws {
        let primaryDisplay = CGRect(x: 0, y: 0, width: 1728, height: 1117)
        let visibleFrame = CGRect(x: 0, y: 33, width: 1728, height: 1004) // 33pt menubar top, 80pt Dock bottom
        let targetBounds = CGRect(x: 120, y: 90, width: 1440, height: 900)
        // Intentionally inside the 28×40 hardware cursor sprite at (420, 566, 28, 40).
        let clickPoint = CGPoint(x: 430, y: 580)
        let targetHitProbe: (CGPoint) -> pid_t? = { _ in 4200 }

        let targetWin = CursorWindow(
            pid: 4200,
            id: "100",
            bounds: targetBounds,
            layer: 0,
            isAXWindow: true,
            title: "Local Operator",
            alpha: 1.0,
            ownerName: "Local Operator",
            ownerBundleId: "com.local-operator.desktop"
        )
        let cursorSprite = CursorWindow(
            pid: 424,
            id: "6",
            bounds: CGRect(x: 420, y: 566, width: 28, height: 40),
            layer: 2_147_483_630,
            isAXWindow: nil,
            title: "Cursor",
            alpha: 1.0,
            ownerName: "Window Server",
            ownerBundleId: nil
        )
        let cursorSpriteEmptyBundle = CursorWindow(
            pid: 424,
            id: "6",
            bounds: CGRect(x: 420, y: 566, width: 28, height: 40),
            layer: 2_147_483_630,
            isAXWindow: nil,
            title: "Cursor",
            alpha: 1.0,
            ownerName: "Window Server",
            ownerBundleId: ""
        )
        let cursorSpriteAppleBundle = CursorWindow(
            pid: 424,
            id: "6",
            bounds: CGRect(x: 420, y: 566, width: 28, height: 40),
            layer: 2_147_483_630,
            isAXWindow: nil,
            title: "Cursor",
            alpha: 1.0,
            ownerName: "Window Server",
            ownerBundleId: "com.apple.WindowServer"
        )
        let notificationCentreCanvas = CursorWindow(
            pid: 1185,
            id: "62",
            bounds: primaryDisplay,
            layer: 23,
            isAXWindow: nil,
            title: "Notification Center",
            alpha: 1.0,
            ownerName: "Notification Centre",
            ownerBundleId: "com.apple.notificationcenterui"
        )
        let dockCanvas = CursorWindow(
            pid: 955,
            id: "27",
            bounds: primaryDisplay,
            layer: 20,
            isAXWindow: nil,
            title: "Dock",
            alpha: 1.0,
            ownerName: "Dock",
            ownerBundleId: "com.apple.dock"
        )

        // 1. Distinct predicates: hardware Cursor sprite vs full-display shell canvases.
        #expect(cursorSprite.isHardwareCursorSprite == true)
        #expect(cursorSpriteEmptyBundle.isHardwareCursorSprite == true)
        #expect(cursorSpriteAppleBundle.isHardwareCursorSprite == true)
        #expect(cursorSprite.isFullDisplayShellCanvas(displayBounds: [primaryDisplay]) == false)

        #expect(notificationCentreCanvas.isHardwareCursorSprite == false)
        #expect(dockCanvas.isHardwareCursorSprite == false)
        #expect(notificationCentreCanvas.isFullDisplayShellCanvas(displayBounds: [primaryDisplay]) == true)
        #expect(dockCanvas.isFullDisplayShellCanvas(displayBounds: [primaryDisplay]) == true)

        // Localized ownerName STILL works via exact Apple bundle ID.
        let ncLocalizedFR = CursorWindow(
            pid: 1185, id: "65", bounds: primaryDisplay, layer: 23,
            title: "Centre de notifications", alpha: 1.0, ownerName: "Centre de notifications",
            ownerBundleId: "com.apple.notificationcenterui"
        )
        #expect(ncLocalizedFR.isFullDisplayShellCanvas(displayBounds: [primaryDisplay]) == true)

        // Hardware cursor sprite alone NEVER occludes, even without `hotspotHitPID` or `displayBounds`.
        let expectedAnchor = CursorAnchor(point: clickPoint, window: targetWin)
        let cursorOnlyDiag = CursorAnchor.diagnose(
            pid: 4200,
            frontmostPID: 4200,
            windowID: "100",
            windowBounds: targetBounds,
            point: clickPoint,
            windows: [cursorSprite, targetWin],
            scope: .desktop,
            displayBounds: [],
            hotspotHitPID: nil,
            onDisplay: { _ in true }
        )
        #expect(cursorOnlyDiag == .anchored(expectedAnchor))

        // 2. Live macOS 27.2 stack passes through ONLY when `hotspotHitPID(hotspot) == target.pid`,
        //    and caches the probe across multiple shell canvases (1 Mach IPC round-trip, not 2).
        let liveStack = [cursorSprite, notificationCentreCanvas, dockCanvas, targetWin]
        var probeCallCount = 0
        var probedPoint: CGPoint?
        let diagRes = CursorAnchor.diagnose(
            pid: 4200,
            frontmostPID: 4200,
            windowID: "100",
            windowBounds: targetBounds,
            point: clickPoint,
            windows: liveStack,
            scope: .desktop,
            displayBounds: [primaryDisplay],
            hotspotHitPID: { pt in
                probeCallCount += 1
                probedPoint = pt
                return 4200
            },
            onDisplay: { _ in true }
        )
        #expect(diagRes == .anchored(expectedAnchor))
        #expect(probeCallCount == 1)
        #expect(probedPoint == clickPoint)

        let resolved = CursorAnchor.resolve(
            pid: 4200,
            frontmostPID: 4200,
            windowID: "100",
            windowBounds: targetBounds,
            point: clickPoint,
            windows: liveStack,
            scope: .desktop,
            displayBounds: [primaryDisplay],
            hotspotHitPID: targetHitProbe,
            onDisplay: { _ in true }
        )
        #expect(resolved == expectedAnchor)

        // Frame-tick equality invariant remains unaffected by `ownerBundleId`.
        let frameTickTarget = CursorWindow(pid: 4200, id: "100", bounds: targetBounds, layer: 0)
        #expect(targetWin == frameTickTarget)

        // 3. CRITICAL: macOS 27.2 paints Notification Centre banners, the Dock icon strip, and
        //    Mission Control directly INSIDE those full-display canvases. Whenever `hotspotHitPID`
        //    is omitted (`nil`), fails (`nil`), or returns ANY PID != `target.pid`, MUST FAIL CLOSED!
        let bannerPoint = CGPoint(x: 1500, y: 110) // top-right Notification Centre banner inside targetWin
        let fullDisplayTarget = CursorWindow(
            pid: 4200, id: "101", bounds: primaryDisplay, layer: 0, isAXWindow: true,
            title: "Local Operator Full", alpha: 1.0,
            ownerName: "Local Operator", ownerBundleId: "com.local-operator.desktop"
        )
        let dockStripPoint = CGPoint(x: 500, y: 1080) // bottom Dock icon strip inside fullDisplayTarget

        let failClosedProbes: [(label: String, windows: [CursorWindow], target: CursorWindow, point: CGPoint, probe: ((CGPoint) -> pid_t?)?)] = [
            // Omitted probe (nil default) -> fail closed.
            ("omitted probe (nil)", liveStack, targetWin, clickPoint, nil),
            // AX error / untrusted / timeout returning nil -> fail closed.
            ("AX failure returning nil", liveStack, targetWin, clickPoint, { _ in nil }),
            // Notification Centre banner painted inside full-display NC canvas at (1500, 110) -> pid 1185.
            ("NC banner painted in canvas (pid 1185)", liveStack, targetWin, bannerPoint, { _ in 1185 }),
            // Visible Dock icon strip painted inside full-display Dock canvas -> pid 955.
            ("Dock strip painted in canvas (pid 955)", [cursorSprite, notificationCentreCanvas, dockCanvas, fullDisplayTarget], fullDisplayTarget, dockStripPoint, { _ in 955 }),
            // Mission Control / App Exposé painted inside full-display Dock canvas -> pid 955.
            ("Mission Control painted in Dock canvas (pid 955)", [cursorSprite, dockCanvas, targetWin], targetWin, clickPoint, { _ in 955 }),
            // Another app PID covering hotspot -> fail closed.
            ("other app PID (8888)", liveStack, targetWin, clickPoint, { _ in 8888 }),
            // Invalid non-positive PIDs -> fail closed.
            ("zero PID", liveStack, targetWin, clickPoint, { _ in 0 }),
            ("negative PID", liveStack, targetWin, clickPoint, { _ in -1 }),
        ]
        for scenario in failClosedProbes {
            let res = CursorAnchor.diagnose(
                pid: scenario.target.pid,
                frontmostPID: scenario.target.pid,
                windowID: scenario.target.id,
                windowBounds: scenario.target.bounds,
                point: scenario.point,
                windows: scenario.windows,
                scope: .desktop,
                displayBounds: [primaryDisplay],
                hotspotHitPID: scenario.probe,
                onDisplay: { _ in true }
            )
            guard case let .failed(failure) = res else {
                Issue.record("Expected fail-closed occlusion for scenario '\(scenario.label)'")
                continue
            }
            #expect(failure.reason == "occluded_by_window", "Scenario '\(scenario.label)' must report occluded_by_window")
            #expect(failure.occluderWindowID != nil)

            let resolvedFail = CursorAnchor.resolve(
                pid: scenario.target.pid,
                frontmostPID: scenario.target.pid,
                windowID: scenario.target.id,
                windowBounds: scenario.target.bounds,
                point: scenario.point,
                windows: scenario.windows,
                scope: .desktop,
                displayBounds: [primaryDisplay],
                hotspotHitPID: scenario.probe,
                onDisplay: { _ in true }
            )
            #expect(resolvedFail == nil, "CursorAnchor.resolve must fail closed for scenario '\(scenario.label)'")
        }

        // 4. Empty `displayBounds` MUST strictly fail closed for shell canvases EVEN WITH a matching `hotspotHitPID`.
        #expect(notificationCentreCanvas.isFullDisplayShellCanvas(displayBounds: []) == false)
        #expect(dockCanvas.isFullDisplayShellCanvas(displayBounds: []) == false)
        #expect(cursorSprite.isHardwareCursorSprite == true)

        for shellCanvas in [notificationCentreCanvas, dockCanvas] {
            let emptyBoundsRes = CursorAnchor.diagnose(
                pid: 4200,
                frontmostPID: 4200,
                windowID: "100",
                windowBounds: targetBounds,
                point: clickPoint,
                windows: [shellCanvas, targetWin],
                scope: .desktop,
                displayBounds: [],
                hotspotHitPID: targetHitProbe,
                onDisplay: { _ in true }
            )
            guard case let .failed(failure) = emptyBoundsRes else {
                Issue.record("Expected fail-closed occlusion when displayBounds is empty for id=\(shellCanvas.id)")
                continue
            }
            #expect(failure.reason == "occluded_by_window")
            #expect(failure.occluderWindowID == shellCanvas.id)
            #expect(
                CursorExposure(
                    anchor: expectedAnchor,
                    windows: [shellCanvas, targetWin],
                    screen: primaryDisplay,
                    visibleScreen: visibleFrame,
                    displayBounds: []
                ) == nil
            )
        }

        // 5. Visual-only `CursorExposure` clips cleanly inside `visibleScreen` while keeping Dock
        //    and menu-bar bands outside `NSScreen.visibleFrame` masked (zero AX IPC at 60 Hz).
        let exposureInVisible = try #require(
            CursorExposure(
                anchor: expectedAnchor,
                windows: liveStack,
                screen: primaryDisplay,
                visibleScreen: visibleFrame,
                displayBounds: [primaryDisplay]
            )
        )
        #expect(exposureInVisible.covers.isEmpty)
        #expect(exposureInVisible.contains(clickPoint))

        // Full-display window extending behind menubar + Dock: content point stays exposed,
        // while menubar (y: 0..<33) and Dock strip (y: 1037..<1117) stay masked in `covers` (deduplicated).
        let fullWindowAnchor = CursorAnchor(point: clickPoint, window: fullDisplayTarget)
        let fullExposure = try #require(
            CursorExposure(
                anchor: fullWindowAnchor,
                windows: [cursorSprite, notificationCentreCanvas, dockCanvas, fullDisplayTarget],
                screen: primaryDisplay,
                visibleScreen: visibleFrame,
                displayBounds: [primaryDisplay]
            )
        )
        #expect(fullExposure.contains(clickPoint) == true)
        #expect(fullExposure.contains(dockStripPoint) == false)
        #expect(fullExposure.contains(CGPoint(x: 500, y: 15)) == false)
        #expect(fullExposure.covers == [
            CGRect(x: 0, y: 0, width: 1728, height: 33),
            CGRect(x: 0, y: 1037, width: 1728, height: 80),
        ])
        // Anchor located directly in the Dock strip or menubar band fails closed in `CursorExposure`.
        #expect(
            CursorExposure(
                anchor: CursorAnchor(point: dockStripPoint, window: fullDisplayTarget),
                windows: [cursorSprite, notificationCentreCanvas, dockCanvas, fullDisplayTarget],
                screen: primaryDisplay,
                visibleScreen: visibleFrame,
                displayBounds: [primaryDisplay]
            ) == nil
        )
        #expect(
            CursorExposure(
                anchor: CursorAnchor(point: CGPoint(x: 500, y: 15), window: fullDisplayTarget),
                windows: [cursorSprite, notificationCentreCanvas, dockCanvas, fullDisplayTarget],
                screen: primaryDisplay,
                visibleScreen: visibleFrame,
                displayBounds: [primaryDisplay]
            ) == nil
        )
        // Missing (`nil`) or invalid (`CGRect.zero`) `visibleScreen` fails closed in `CursorExposure`.
        #expect(
            CursorExposure(
                anchor: expectedAnchor,
                windows: liveStack,
                screen: primaryDisplay,
                visibleScreen: nil,
                displayBounds: [primaryDisplay]
            ) == nil
        )
        #expect(
            CursorExposure(
                anchor: expectedAnchor,
                windows: liveStack,
                screen: primaryDisplay,
                visibleScreen: .zero,
                displayBounds: [primaryDisplay]
            ) == nil
        )

        // 6. EVERY real system/app overlay AND bundle-less spoof MUST STILL OCCLUDE fail-closed
        //    even with `displayBounds` populated AND `hotspotHitPID` returning `target.pid`!
        let smallNCBanner = CursorWindow(
            pid: 1185, id: "701",
            bounds: CGRect(x: 350, y: 540, width: 360, height: 100),
            layer: 23, title: "Banner", alpha: 1.0,
            ownerName: "Notification Centre", ownerBundleId: "com.apple.notificationcenterui"
        )
        let ncSidePanel = CursorWindow(
            pid: 1185, id: "702",
            bounds: CGRect(x: 200, y: 33, width: 380, height: 1080),
            layer: 23, title: "Today", alpha: 1.0,
            ownerName: "Notification Centre", ownerBundleId: "com.apple.notificationcenterui"
        )
        let ncBelow95Width = CursorWindow(
            pid: 1185, id: "703",
            bounds: CGRect(x: 0, y: 0, width: 1640, height: 1117),
            layer: 23, title: "Notification Center", alpha: 1.0,
            ownerName: "Notification Centre", ownerBundleId: "com.apple.notificationcenterui"
        )
        let ncBelow95Height = CursorWindow(
            pid: 1185, id: "704",
            bounds: CGRect(x: 0, y: 0, width: 1728, height: 1060),
            layer: 23, title: "Notification Center", alpha: 1.0,
            ownerName: "Notification Centre", ownerBundleId: "com.apple.notificationcenterui"
        )
        let visibleDockStrip = CursorWindow(
            pid: 955, id: "705",
            bounds: CGRect(x: 200, y: 550, width: 900, height: 70),
            layer: 20, title: "Dock", alpha: 1.0,
            ownerName: "Dock", ownerBundleId: "com.apple.dock"
        )
        let fullWidthDockStrip = CursorWindow(
            pid: 955, id: "706",
            bounds: CGRect(x: 0, y: 550, width: 1728, height: 70),
            layer: 20, title: "Dock", alpha: 1.0,
            ownerName: "Dock", ownerBundleId: "com.apple.dock"
        )
        let dockFolderPopup = CursorWindow(
            pid: 955, id: "707",
            bounds: CGRect(x: 300, y: 400, width: 320, height: 340),
            layer: 20, title: "Applications", alpha: 1.0,
            ownerName: "Dock", ownerBundleId: "com.apple.dock"
        )
        let userNotificationModal = CursorWindow(
            pid: 1200, id: "708",
            bounds: CGRect(x: 300, y: 300, width: 410, height: 514),
            layer: 8, title: "Alert", alpha: 1.0,
            ownerName: "UserNotificationCenter", ownerBundleId: "com.apple.UserNotificationCenter"
        )
        let windowServerMenubar = CursorWindow(
            pid: 424, id: "7",
            bounds: CGRect(x: 0, y: 560, width: 1728, height: 33),
            layer: 24, title: "Menubar", alpha: 1.0,
            ownerName: "Window Server", ownerBundleId: nil
        )
        let windowServerNonCursorHighLayer = CursorWindow(
            pid: 424, id: "709",
            bounds: CGRect(x: 400, y: 550, width: 120, height: 80),
            layer: 2_147_483_630, title: "Shield", alpha: 1.0,
            ownerName: "Window Server", ownerBundleId: nil
        )
        let securityAgentSheet = CursorWindow(
            pid: 1300, id: "710",
            bounds: primaryDisplay,
            layer: 1000, title: "SecurityAgent", alpha: 1.0,
            ownerName: "SecurityAgent", ownerBundleId: "com.apple.SecurityAgent"
        )
        let coreServicesUIAgent = CursorWindow(
            pid: 1301, id: "711",
            bounds: CGRect(x: 300, y: 400, width: 460, height: 260),
            layer: 8, title: "Authentication", alpha: 1.0,
            ownerName: "CoreServicesUIAgent", ownerBundleId: "com.apple.coreservices.uiagent"
        )
        let spoofedDockApp = CursorWindow(
            pid: 9991, id: "712",
            bounds: primaryDisplay,
            layer: 20, title: "Dock", alpha: 1.0,
            ownerName: "Dock", ownerBundleId: "com.evil.overlay"
        )
        let spoofedNCApp = CursorWindow(
            pid: 9992, id: "713",
            bounds: primaryDisplay,
            layer: 23, title: "Notification Center", alpha: 1.0,
            ownerName: "Notification Centre", ownerBundleId: "com.evil.overlay"
        )
        let spoofedCursorApp = CursorWindow(
            pid: 9993, id: "714",
            bounds: CGRect(x: 400, y: 550, width: 80, height: 80),
            layer: 2_147_483_630, title: "Cursor", alpha: 1.0,
            ownerName: "Window Server", ownerBundleId: "com.evil.overlay"
        )
        // Bundle-less spoofing regressions (MINOR findings): MUST ALL FAIL CLOSED!
        let bundlelessEvilCursorNil = CursorWindow(
            pid: 9994, id: "718",
            bounds: CGRect(x: 400, y: 550, width: 80, height: 80),
            layer: 2_147_483_630, title: "Cursor", alpha: 1.0,
            ownerName: "Evil", ownerBundleId: nil
        )
        let bundlelessEvilCursorEmpty = CursorWindow(
            pid: 9994, id: "719",
            bounds: CGRect(x: 400, y: 550, width: 80, height: 80),
            layer: 2_147_483_630, title: "Cursor", alpha: 1.0,
            ownerName: "Evil", ownerBundleId: ""
        )
        let bundlelessNilOwnerCursor = CursorWindow(
            pid: 9995, id: "720",
            bounds: CGRect(x: 400, y: 550, width: 80, height: 80),
            layer: 2_147_483_630, title: "Cursor", alpha: 1.0,
            ownerName: nil, ownerBundleId: nil
        )
        let bundlelessDockNil = CursorWindow(
            pid: 9996, id: "721",
            bounds: primaryDisplay,
            layer: 20, title: "Dock", alpha: 1.0,
            ownerName: "Dock", ownerBundleId: nil
        )
        let bundlelessDockEmpty = CursorWindow(
            pid: 9996, id: "722",
            bounds: primaryDisplay,
            layer: 20, title: "Dock", alpha: 1.0,
            ownerName: "Dock", ownerBundleId: ""
        )
        let bundlelessNCCA = CursorWindow(
            pid: 9997, id: "723",
            bounds: primaryDisplay,
            layer: 23, title: "Notification Center", alpha: 1.0,
            ownerName: "Notification Centre", ownerBundleId: nil
        )
        let bundlelessNCUS = CursorWindow(
            pid: 9997, id: "724",
            bounds: primaryDisplay,
            layer: 23, title: "Notification Center", alpha: 1.0,
            ownerName: "Notification Center", ownerBundleId: ""
        )
        let samePIDSheet = CursorWindow(
            pid: 4200, id: "715",
            bounds: CGRect(x: 320, y: 500, width: 320, height: 180),
            layer: 0, isAXWindow: false, title: "", alpha: 1.0,
            ownerName: "Local Operator", ownerBundleId: "com.local-operator.desktop"
        )
        let samePIDFloatingPanel = CursorWindow(
            pid: 4200, id: "716",
            bounds: CGRect(x: 320, y: 500, width: 300, height: 184),
            layer: 3, isAXWindow: false, title: "", alpha: 1.0,
            ownerName: "Local Operator", ownerBundleId: "com.local-operator.desktop"
        )
        let crossAppLayer0 = CursorWindow(
            pid: 8888, id: "717",
            bounds: CGRect(x: 200, y: 300, width: 600, height: 400),
            layer: 0, isAXWindow: nil, title: "Finder", alpha: 1.0,
            ownerName: "Finder", ownerBundleId: "com.apple.finder"
        )

        let realOccluders = [
            smallNCBanner,
            ncSidePanel,
            ncBelow95Width,
            ncBelow95Height,
            visibleDockStrip,
            fullWidthDockStrip,
            dockFolderPopup,
            userNotificationModal,
            windowServerMenubar,
            windowServerNonCursorHighLayer,
            securityAgentSheet,
            coreServicesUIAgent,
            spoofedDockApp,
            spoofedNCApp,
            spoofedCursorApp,
            bundlelessEvilCursorNil,
            bundlelessEvilCursorEmpty,
            bundlelessNilOwnerCursor,
            bundlelessDockNil,
            bundlelessDockEmpty,
            bundlelessNCCA,
            bundlelessNCUS,
            samePIDSheet,
            samePIDFloatingPanel,
            crossAppLayer0,
        ]
        for occluder in realOccluders {
            #expect(
                occluder.isHardwareCursorSprite == false,
                "Real occluder id=\(occluder.id) owner=\(occluder.ownerName ?? "?") must NOT match isHardwareCursorSprite"
            )
            #expect(
                occluder.isFullDisplayShellCanvas(displayBounds: [primaryDisplay]) == false,
                "Real occluder id=\(occluder.id) owner=\(occluder.ownerName ?? "?") must NOT match isFullDisplayShellCanvas"
            )
            // Place real occluder underneath the 3 verified-transparent compositor windows and above targetWin:
            // diagnosis MUST skip the verified-transparent windows and report the exact real occluder!
            let res = CursorAnchor.diagnose(
                pid: 4200,
                frontmostPID: 4200,
                windowID: "100",
                windowBounds: targetBounds,
                point: clickPoint,
                windows: [cursorSprite, notificationCentreCanvas, dockCanvas, occluder, targetWin],
                scope: .desktop,
                displayBounds: [primaryDisplay],
                hotspotHitPID: targetHitProbe,
                onDisplay: { _ in true }
            )
            guard case let .failed(failure) = res else {
                Issue.record("Expected real occluder id=\(occluder.id) to block input")
                continue
            }
            #expect(failure.reason == "occluded_by_window")
            #expect(failure.occluderWindowID == occluder.id)
            #expect(failure.occluderLayer == occluder.layer)
        }
    }

    @Test("Multi-display full-display shell canvas geometry checks per-display intersection and requires hotspotHitPID")
    func multiDisplayShellCanvasGeometry() {
        let primary = CGRect(x: 0, y: 0, width: 1728, height: 1117)
        let externalRight = CGRect(x: 1728, y: 0, width: 2560, height: 1440)
        let externalLeft = CGRect(x: -1920, y: 0, width: 1920, height: 1080)
        let allDisplays = [primary, externalRight, externalLeft]

        let dockOnExternalRight = CursorWindow(
            pid: 955, id: "801", bounds: externalRight, layer: 20,
            title: "Dock", alpha: 1.0, ownerName: "Dock", ownerBundleId: "com.apple.dock"
        )
        let ncOnExternalLeft = CursorWindow(
            pid: 1185, id: "802", bounds: externalLeft, layer: 23,
            title: "Notification Center", alpha: 1.0, ownerName: "Notification Centre",
            ownerBundleId: "com.apple.notificationcenterui"
        )
        // Canvas inset beneath a 33pt menu bar on primary (100% width × 97.0% height -> >= 95%).
        let ncBelowMenubar = CursorWindow(
            pid: 1185, id: "803", bounds: CGRect(x: 0, y: 33, width: 1728, height: 1084), layer: 23,
            title: "Notification Center", alpha: 1.0, ownerName: "Notification Centre",
            ownerBundleId: "com.apple.notificationcenterui"
        )
        // A 1728×1117 window placed on the larger 2560×1440 display covers only 67.5% × 77.6% of
        // `externalRight` and 0% of `primary` — MUST NOT match `primary`'s dimensions!
        let partialWindowOnLargeDisplay = CursorWindow(
            pid: 955, id: "804", bounds: CGRect(x: 1728, y: 0, width: 1728, height: 1117), layer: 20,
            title: "Dock", alpha: 1.0, ownerName: "Dock", ownerBundleId: "com.apple.dock"
        )
        // Degenerate zero-sized display entry must never trigger a false match.
        let smallBanner = CursorWindow(
            pid: 1185, id: "805", bounds: CGRect(x: 10, y: 10, width: 360, height: 100), layer: 23,
            title: "Banner", alpha: 1.0, ownerName: "Notification Centre",
            ownerBundleId: "com.apple.notificationcenterui"
        )

        #expect(dockOnExternalRight.isFullDisplayShellCanvas(displayBounds: allDisplays) == true)
        #expect(ncOnExternalLeft.isFullDisplayShellCanvas(displayBounds: allDisplays) == true)
        #expect(ncBelowMenubar.isFullDisplayShellCanvas(displayBounds: allDisplays) == true)
        #expect(partialWindowOnLargeDisplay.isFullDisplayShellCanvas(displayBounds: allDisplays) == false)
        #expect(smallBanner.isFullDisplayShellCanvas(displayBounds: [CGRect.zero, CGRect.null]) == false)

        // End-to-end check on external right display target window: passes ONLY with matching `hotspotHitPID`.
        let externalWin = CursorWindow(
            pid: 6100, id: "900", bounds: CGRect(x: 1900, y: 100, width: 1600, height: 1000),
            layer: 0, isAXWindow: true, title: "IDE", alpha: 1.0,
            ownerName: "IDE", ownerBundleId: "com.example.ide"
        )
        let extPoint = CGPoint(x: 2400, y: 500)
        let extRes = CursorAnchor.diagnose(
            pid: 6100,
            frontmostPID: 6100,
            windowID: "900",
            windowBounds: externalWin.bounds,
            point: extPoint,
            windows: [dockOnExternalRight, externalWin],
            scope: .desktop,
            displayBounds: allDisplays,
            hotspotHitPID: { _ in 6100 },
            onDisplay: { _ in true }
        )
        #expect(extRes == .anchored(CursorAnchor(point: extPoint, window: externalWin)))

        // Without `hotspotHitPID`, even a full-display external canvas fails closed.
        let extFailNoProbe = CursorAnchor.diagnose(
            pid: 6100,
            frontmostPID: 6100,
            windowID: "900",
            windowBounds: externalWin.bounds,
            point: extPoint,
            windows: [dockOnExternalRight, externalWin],
            scope: .desktop,
            displayBounds: allDisplays,
            onDisplay: { _ in true }
        )
        if case let .failed(f) = extFailNoProbe {
            #expect(f.reason == "occluded_by_window")
            #expect(f.occluderWindowID == "801")
        } else {
            Issue.record("Expected dockOnExternalRight without hotspotHitPID to fail closed")
        }

        let partialFail = CursorAnchor.diagnose(
            pid: 6100,
            frontmostPID: 6100,
            windowID: "900",
            windowBounds: externalWin.bounds,
            point: extPoint,
            windows: [partialWindowOnLargeDisplay, externalWin],
            scope: .desktop,
            displayBounds: allDisplays,
            hotspotHitPID: { _ in 6100 },
            onDisplay: { _ in true }
        )
        if case let .failed(f) = partialFail {
            #expect(f.reason == "occluded_by_window")
            #expect(f.occluderWindowID == "804")
        } else {
            Issue.record("Expected partialWindowOnLargeDisplay to occlude")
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

    @Test("VisionOCREngine recognizes text labels asynchronously on a dedicated GCD queue in top-left coordinates")
    func visionOCREngineRecognizesSyntheticImage() async throws {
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

        let result = try await VisionOCREngine.recognizeText(cgImage: image, geometry: geometry)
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
        // Untitled Layer 3 floating panel and Layer 0 sub-window sheet/popover MUST be preserved!
        let untitledFloatingPanel = WindowInfo(
            windowId: "105",
            title: "",
            bounds: Rect(x: 350, y: 180, width: 300, height: 184),
            focused: false,
            minimized: false,
            isMain: false,
            hasAxWindow: false,
            onscreen: true,
            layer: 3
        )
        let untitledSubwindowSheet = WindowInfo(
            windowId: "106",
            title: "",
            bounds: Rect(x: 340, y: 120, width: 320, height: 180),
            focused: false,
            minimized: false,
            isMain: false,
            hasAxWindow: false,
            onscreen: true,
            layer: 0
        )

        let sorted = WindowPIDResolver.filterAndSortWindows([
            electronInsetOverlay,
            tinyHelper,
            titledNonAXPanel,
            untitledFloatingPanel,
            untitledSubwindowSheet,
            secondaryAXWin,
            mainWin,
        ])
        // Near-full-window Layer 0 Electron overlay & tiny empty helpers removed;
        // real main AXWindow guaranteed at index 0; floating panels & sub-window sheets retained.
        #expect(sorted.map(\.windowId) == ["100", "103", "104", "106", "105"])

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

    @Test("Capture-eligible off-Space classifier never misclassifies on-screen Layer 1..3 windows or host windows as window_off_space")
    func captureEligibleOffSpaceExcludesOnScreenLayerPanelsAndHostWindows() {
        let onScreenLayer3 = WindowPIDResolver.CaptureWindowCandidate(
            pid: 3100,
            bundleId: "com.example.App",
            windowId: "55",
            layer: 3,
            width: 320,
            height: 200
        )
        let onScreenLayer0 = WindowPIDResolver.CaptureWindowCandidate(
            pid: 3100,
            bundleId: "com.example.App",
            windowId: "10",
            layer: 0,
            width: 1200,
            height: 800
        )
        let offSpaceLayer0 = WindowPIDResolver.CaptureWindowCandidate(
            pid: 3100,
            bundleId: "com.example.App",
            windowId: "77",
            layer: 0,
            width: 1200,
            height: 800
        )
        let offSpaceHostLayer0 = WindowPIDResolver.CaptureWindowCandidate(
            pid: 9999,
            bundleId: ComputerProtocol.bundleID,
            windowId: "88",
            layer: 0,
            width: 400,
            height: 300
        )

        // 1. Pinned on-screen Layer 3 floating panel MUST NOT be classified as window_off_space.
        #expect(
            WindowPIDResolver.isCaptureEligibleWindowOffSpace(
                appId: "com.example.App",
                windowId: "55",
                onScreenWindows: [onScreenLayer3, onScreenLayer0],
                allSpaceWindows: [onScreenLayer3, onScreenLayer0, offSpaceLayer0],
                ownPID: 9999
            ) == false
        )

        // 2. Unpinned app whose ONLY window anywhere is a Layer 3 panel is NOT off-Space.
        #expect(
            WindowPIDResolver.isCaptureEligibleWindowOffSpace(
                appId: "com.example.App",
                windowId: nil,
                onScreenWindows: [onScreenLayer3],
                allSpaceWindows: [onScreenLayer3],
                ownPID: 9999
            ) == false
        )

        // 3. Pinned Layer 0 window present only in allSpaceWindows IS off-Space.
        #expect(
            WindowPIDResolver.isCaptureEligibleWindowOffSpace(
                appId: "com.example.App",
                windowId: "77",
                onScreenWindows: [onScreenLayer3, onScreenLayer0],
                allSpaceWindows: [onScreenLayer3, onScreenLayer0, offSpaceLayer0],
                ownPID: 9999
            ) == true
        )

        // 4. Pinned Layer 0 window that IS on-screen MUST NOT be classified as off-Space.
        #expect(
            WindowPIDResolver.isCaptureEligibleWindowOffSpace(
                appId: "com.example.App",
                windowId: "10",
                onScreenWindows: [onScreenLayer0],
                allSpaceWindows: [onScreenLayer0, offSpaceLayer0],
                ownPID: 9999
            ) == false
        )

        // 5. Companion host application windows are excluded from off-Space classification.
        #expect(
            WindowPIDResolver.isCaptureEligibleWindowOffSpace(
                appId: ComputerProtocol.bundleID,
                windowId: "88",
                onScreenWindows: [],
                allSpaceWindows: [offSpaceHostLayer0],
                ownPID: 9999
            ) == false
        )
    }

    @Test("InputEngine.wrapBatchFailure preserves inner stale_observation diagnostics alongside authoritative batch keys")
    func batchFailurePreservesStructuredDiagnostics() {
        let priorReceipt = ActionReceipt(actionKind: "click", observationId: "obs_1")
        let innerDetails: [String: JSONValue] = [
            "reason": .string("occluded_by_window"),
            "target_pid": .int(4200),
            "frontmost_pid": .int(4200),
            "target_window_id": .string("100"),
            "occluder_window_id": .string("4516"),
            "occluder_pid": .int(4200),
            "occluder_owner": .string("TestApp"),
            "occluder_layer": .int(3),
            "occluder_alpha": .double(1.0),
            // Conflicting batch keys from inner details must be overwritten authoritatively.
            "completed": .integer(999),
            "failed_index": .integer(999),
        ]

        let wrapped = InputEngine.wrapBatchFailure(
            httpStatus: 409,
            code: "stale_observation",
            message: "Input target lost focus or is covered.",
            retryable: true,
            extraDetails: innerDetails,
            receipts: [priorReceipt],
            failedIndex: 1,
            total: 3
        )

        #expect(wrapped.httpStatus == 409)
        #expect(wrapped.code == "stale_observation")
        // Retrying a partially committed batch is disallowed.
        #expect(wrapped.retryable == false)
        // Inner diagnostic keys are preserved verbatim.
        #expect(wrapped.details["reason"] == .string("occluded_by_window"))
        #expect(wrapped.details["target_pid"] == .int(4200))
        #expect(wrapped.details["frontmost_pid"] == .int(4200))
        #expect(wrapped.details["target_window_id"] == .string("100"))
        #expect(wrapped.details["occluder_window_id"] == .string("4516"))
        #expect(wrapped.details["occluder_pid"] == .int(4200))
        #expect(wrapped.details["occluder_owner"] == .string("TestApp"))
        #expect(wrapped.details["occluder_layer"] == .int(3))
        #expect(wrapped.details["occluder_alpha"] == .double(1.0))
        // Authoritative batch progress keys win.
        #expect(wrapped.details["completed"] == .integer(1))
        #expect(wrapped.details["failed_index"] == .integer(1))
        #expect(wrapped.details["remaining"] == .integer(2))
        if case let .array(receiptsArr) = wrapped.details["receipts"] {
            #expect(receiptsArr.count == 1)
        } else {
            Issue.record("Expected receipts array in wrapped batch error details")
        }

        // When zero actions committed, inner retryable=true is preserved.
        let firstStepFail = InputEngine.wrapBatchFailure(
            httpStatus: 409,
            code: "window_off_space",
            message: "Off Space",
            retryable: true,
            extraDetails: ["app_id": .string("com.google.Chrome"), "window_id": .string("77")],
            receipts: [],
            failedIndex: 0,
            total: 2
        )
        #expect(firstStepFail.retryable == true)
        #expect(firstStepFail.details["app_id"] == .string("com.google.Chrome"))
        #expect(firstStepFail.details["window_id"] == .string("77"))
        #expect(firstStepFail.details["failed_index"] == .integer(0))
        #expect(firstStepFail.details["remaining"] == .integer(2))
    }

    @Test("ScreenCaptureEngine enforces policy and Secure Input refusal on both mode='ocr' (includeImageData=false) and screenshot+OCR paths")
    func screenCaptureEngineOCRPolicyAndSecureInputRefusal() async {
        let policy = PolicyEngine(userConfig: UserPolicyConfig(blockedApps: ["com.example.user-blocked-app"]))

        // 1. Secure Input is scoped to typing/AX input: it is NOT a global screenshot/OCR gate.
        //    The preflight never returns secure_input_active or policy_denied for an ordinary app.
        let secureEngine = ScreenCaptureEngine(policy: policy, secureInputProvider: { true })
        for includeData in [false, true] {
            do {
                _ = try await secureEngine.captureSingleFrame(
                    observationId: "obs_sec",
                    target: Target(appId: "com.apple.Finder"),
                    windowScoped: true,
                    includeImageData: includeData
                )
            } catch let err as ComputerAPIError {
                #expect(err.code != "secure_input_active", "Secure Input must not globally block screenshots/OCR")
                #expect(err.code != "policy_denied", "An ordinary app must not be policy-denied under Secure Input")
            } catch {
                Issue.record("Unexpected error: \(error)")
            }
        }

        // 2. Hard-denied OS security surfaces & user-blocked apps MUST refuse fail-closed with
        //    403 policy_denied on both OCR-only and screenshot+OCR paths.
        let normalEngine = ScreenCaptureEngine(policy: policy, secureInputProvider: { false })
        for deniedBundle in [
            "com.apple.SecurityAgent",
            "com.apple.Passwords",
            "com.example.user-blocked-app",
        ] {
            for includeData in [false, true] {
                do {
                    _ = try await normalEngine.captureSingleFrame(
                        observationId: "obs_pol",
                        target: Target(appId: deniedBundle),
                        windowScoped: true,
                        includeImageData: includeData
                    )
                    Issue.record("Expected policy_denied for \(deniedBundle) includeImageData=\(includeData)")
                } catch let err as ComputerAPIError {
                    #expect(err.httpStatus == 403)
                    #expect(err.code == "policy_denied")
                } catch {
                    Issue.record("Unexpected error: \(error)")
                }
            }
        }

        // 3. The closed credential-app list is gone: a password manager is an ordinary app,
        //    allowed by default and denied only through the user blocklist.
        #expect(policy.evaluateAppAccess(bundleId: "com.agilebits.onepassword7") == .allow)
    }

    @Test("OCRTextBlock.bounds maps through FrameGeometry.modelToDesktopLogical to exact ClickAction desktop_bounds")
    func ocrBoundsAlignWithClickActionModelToDesktopLogical() throws {
        // Case A: Retina 2x full-window capture (2880x1800 native -> 1440x900 model_visible)
        let fullCaptureBounds = Rect(x: 184.0, y: 95.0, width: 1440.0, height: 900.0)
        let fullGeometry = FrameGeometry(
            native: try FrameSize(width: 2880, height: 1800),
            modelVisible: try FrameSize(width: 1440, height: 900),
            captureBounds: fullCaptureBounds
        )
        let allowBlock = OCRGeometry.makeBlock(
            text: "Allow",
            confidence: 0.98,
            visionBoundingBox: CGRect(x: 0.425, y: 0.440, width: 0.047, height: 0.027),
            geometry: fullGeometry
        )
        let allowDesktop = try #require(allowBlock.desktopBounds)
        let clickX = Int((allowBlock.bounds.x + allowBlock.bounds.width / 2.0).rounded())
        let clickY = Int((allowBlock.bounds.y + allowBlock.bounds.height / 2.0).rounded())
        let mappedFull = try fullGeometry.modelToDesktopLogical(
            x: clickX,
            y: clickY,
            captureBounds: fullCaptureBounds
        )
        #expect(abs(mappedFull.x - (allowDesktop.x + allowDesktop.width / 2.0)) <= 1.0)
        #expect(abs(mappedFull.y - (allowDesktop.y + allowDesktop.height / 2.0)) <= 1.0)

        // Case B: Cropped & downscaled capture (2000x1200 native -> 1000x600 model_visible, offset crop)
        let croppedBounds = Rect(x: 284.0, y: 195.0, width: 1000.0, height: 600.0)
        let croppedGeometry = FrameGeometry(
            native: try FrameSize(width: 2000, height: 1200),
            modelVisible: try FrameSize(width: 1000, height: 600),
            captureBounds: croppedBounds,
            cropRect: Rect(x: 100.0, y: 100.0, width: 1000.0, height: 600.0)
        )
        let continueBlock = OCRGeometry.makeBlock(
            text: "Continue",
            confidence: 0.97,
            visionBoundingBox: CGRect(x: 0.62, y: 0.18, width: 0.15, height: 0.06),
            geometry: croppedGeometry
        )
        let continueDesktop = try #require(continueBlock.desktopBounds)
        let cropClickX = Int((continueBlock.bounds.x + continueBlock.bounds.width / 2.0).rounded())
        let cropClickY = Int((continueBlock.bounds.y + continueBlock.bounds.height / 2.0).rounded())
        let mappedCrop = try croppedGeometry.modelToDesktopLogical(
            x: cropClickX,
            y: cropClickY,
            captureBounds: croppedBounds
        )
        #expect(abs(mappedCrop.x - (continueDesktop.x + continueDesktop.width / 2.0)) <= 1.0)
        #expect(abs(mappedCrop.y - (continueDesktop.y + continueDesktop.height / 2.0)) <= 1.0)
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

    @Test("ObserveParams optional target decodes, round-trips, and validates all 6 modes + display_id combinations")
    func observeParamsOptionalTargetValidationAndWireContract() throws {
        let encoder = JSONEncoder()
        let decoder = JSONDecoder()

        // 1. Targetless display screenshot (with and without display_id) decodes and validates.
        let screenshotNoDisplay = try decoder.decode(ObserveParams.self, from: Data(#"{"mode":"screenshot"}"#.utf8))
        #expect(screenshotNoDisplay.target == nil)
        #expect(screenshotNoDisplay.mode == .screenshot)
        #expect(screenshotNoDisplay.displayId == nil)
        try screenshotNoDisplay.validateTargetRequirement()

        let screenshotWithDisplay = try decoder.decode(
            ObserveParams.self,
            from: Data(#"{"mode":"screenshot","display_id":"1","include_ocr":true}"#.utf8)
        )
        #expect(screenshotWithDisplay.target == nil)
        #expect(screenshotWithDisplay.mode == .screenshot)
        #expect(screenshotWithDisplay.displayId == "1")
        #expect(screenshotWithDisplay.includeOcr == true)
        try screenshotWithDisplay.validateTargetRequirement()

        // Round-trip encode/decode preserves target == nil and display_id.
        let encoded = try encoder.encode(screenshotWithDisplay)
        let roundTripped = try decoder.decode(ObserveParams.self, from: encoded)
        #expect(roundTripped == screenshotWithDisplay)

        // 2. Targetless OCR is allowed ONLY with a non-empty display_id.
        let ocrWithDisplay = try decoder.decode(
            ObserveParams.self,
            from: Data(#"{"mode":"ocr","display_id":"display-1"}"#.utf8)
        )
        #expect(ocrWithDisplay.target == nil)
        #expect(ocrWithDisplay.mode == .ocr)
        #expect(ocrWithDisplay.displayId == "display-1")
        try ocrWithDisplay.validateTargetRequirement()

        for badOCRJSON in [
            #"{"mode":"ocr"}"#,
            #"{"mode":"ocr","display_id":""}"#,
            #"{"mode":"ocr","display_id":"   "}"#,
        ] {
            let params = try decoder.decode(ObserveParams.self, from: Data(badOCRJSON.utf8))
            do {
                try params.validateTargetRequirement()
                Issue.record("Expected validateTargetRequirement() to fail for \(badOCRJSON)")
            } catch let err as ComputerAPIError {
                #expect(err.httpStatus == 400)
                #expect(err.code == "invalid_params")
            }
        }

        // 3. Modes ax, ax_diff, window_screenshot, and stream_frames ALWAYS require target (even with display_id).
        for mode in [ObserveMode.ax, .axDiff, .windowScreenshot, .streamFrames] {
            for displayId in [nil, "1"] {
                let targetless = ObserveParams(target: nil, mode: mode, displayId: displayId)
                do {
                    try targetless.validateTargetRequirement()
                    Issue.record("Expected targetless \(mode.rawValue) (displayId=\(String(describing: displayId))) to throw 400 invalid_params")
                } catch let err as ComputerAPIError {
                    #expect(err.httpStatus == 400)
                    #expect(err.code == "invalid_params")
                }
            }
        }

        // 4. All 6 modes succeed validation when a target is provided.
        let target = Target(appId: "com.example.App", windowId: "9")
        for mode in [ObserveMode.ax, .axDiff, .windowScreenshot, .screenshot, .streamFrames, .ocr] {
            let targeted = ObserveParams(target: target, mode: mode)
            try targeted.validateTargetRequirement()
        }

        // 5. ObservationResult with target == nil encodes and decodes cleanly.
        let obs = ObservationResult(
            observationId: "obs_display_1",
            target: nil,
            capturedAt: 1797350200.0,
            mode: .screenshot,
            tree: nil,
            frame: nil,
            windowTitle: nil,
            secureInput: false
        )
        let obsData = try encoder.encode(obs)
        let obsRT = try decoder.decode(ObservationResult.self, from: obsData)
        #expect(obsRT == obs)
        #expect(obsRT.target == nil)
    }

    @Test("Targetless display capture enforces fail-closed Secure Input, corrupt policy, and display window exclusion fences")
    func targetlessDisplayCaptureFailClosedFences() async throws {
        // 1. PolicyEngine display visual evaluation + exclusion helper.
        let policy = PolicyEngine(userConfig: UserPolicyConfig(blockedApps: ["com.example.user-blocked"]))
        #expect(policy.evaluateDisplayVisualObservation(secureInputActive: false) == .allow)
        // Secure Input is scoped to typing/AX input: a focused password field no longer
        // blocks screenshots globally. Secure fields stay redacted and refused for input.
        #expect(policy.evaluateDisplayVisualObservation(secureInputActive: true) == .allow)
        #expect(policy.evaluateVisualObservation(bundleId: "com.example.SafeApp", windowTitle: "Notes", secureInputActive: true) == .allow)
        if case let .deny(code, _) = policy.evaluateInput(bundleId: "com.example.SafeApp", windowTitle: "Notes", secureInputActive: true) {
            #expect(code == "secure_input_active")
        } else {
            Issue.record("Expected secure_input_active denial for typing while Secure Input is active")
        }

        #expect(policy.shouldExcludeFromDisplayCapture(bundleId: "com.apple.SecurityAgent") == true)
        #expect(policy.shouldExcludeFromDisplayCapture(bundleId: ComputerProtocol.bundleID) == true)
        // System Settings windows are excluded from display capture fail-closed: the
        // window-level check has no verified pane identifier, so titles never allow capture.
        #expect(policy.shouldExcludeFromDisplayCapture(bundleId: "com.apple.systempreferences", windowTitle: "Displays") == true)
        #expect(policy.shouldExcludeFromDisplayCapture(bundleId: "com.apple.systempreferences", windowTitle: "Privacy & Security") == true)
        #expect(policy.shouldExcludeFromDisplayCapture(bundleId: "com.apple.SystemSettings", windowTitle: "Touch ID & Password") == true)
        #expect(policy.shouldExcludeFromDisplayCapture(bundleId: "com.1password.1password") == false)
        #expect(policy.shouldExcludeFromDisplayCapture(bundleId: "com.example.user-blocked") == true)
        #expect(policy.shouldExcludeFromDisplayCapture(bundleId: "com.apple.coreservices.uiagent", windowTitle: "Enter your password") == true)
        #expect(policy.shouldExcludeFromDisplayCapture(bundleId: "com.apple.coreautha", windowTitle: "Touch ID") == true)
        #expect(policy.shouldExcludeFromDisplayCapture(bundleId: "com.apple.systemuiserver", windowTitle: "Screen Recording") == true)
        // Normal user apps viewing documents/pages with security terms are NOT falsely excluded.
        #expect(policy.shouldExcludeFromDisplayCapture(bundleId: "com.example.SafeApp", windowTitle: "Enter your password") == false)
        #expect(policy.shouldExcludeFromDisplayCapture(bundleId: "com.apple.finder", windowTitle: "Privacy & Security") == false)
        #expect(policy.shouldExcludeFromDisplayCapture(bundleId: "com.example.SafeApp", windowTitle: "Release Notes") == false)

        // 2. ScreenCaptureEngine with target == nil + windowScoped == true refuses with 400 invalid_params.
        let normalEngine = ScreenCaptureEngine(policy: policy, secureInputProvider: { false })
        do {
            _ = try await normalEngine.captureSingleFrame(
                observationId: "obs_win_nil",
                target: nil,
                windowScoped: true
            )
            Issue.record("Expected 400 invalid_params for windowScoped targetless capture")
        } catch let err as ComputerAPIError {
            #expect(err.httpStatus == 400)
            #expect(err.code == "invalid_params")
        }

        // 3. Secure Input is not a global capture gate for the engine preflight either:
        //    the display-visual policy decision allows capture with Secure Input active.
        let securePolicy = PolicyEngine()
        #expect(securePolicy.evaluateDisplayVisualObservation(secureInputActive: true) == .allow)
        #expect(securePolicy.evaluateVisualObservation(bundleId: "com.apple.TextEdit", windowTitle: "Untitled", secureInputActive: true) == .allow)
        #expect(securePolicy.evaluateAppAccess(bundleId: "com.apple.TextEdit", secureInputActive: true) == .allow)

        // 4. Corrupt policy file on disk MUST fail closed with 403 policy_denied for targetless display capture.
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("lop-corrupt-policy-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }
        try Data("{not valid json".utf8).write(to: tmpDir.appendingPathComponent("computer-use-policy.json"))

        let corruptPolicy = PolicyEngine(configDir: tmpDir)
        #expect(corruptPolicy.isFailClosed == true)
        if case let .deny(code, _) = corruptPolicy.evaluateDisplayVisualObservation(secureInputActive: false) {
            #expect(code == "policy_denied")
        } else {
            Issue.record("Expected policy_denied for corrupt policy file")
        }
        let corruptEngine = ScreenCaptureEngine(policy: corruptPolicy, secureInputProvider: { false })
        do {
            _ = try await corruptEngine.captureSingleFrame(
                observationId: "obs_disp_corrupt",
                target: nil,
                windowScoped: false,
                displayId: "1",
                includeImageData: true
            )
            Issue.record("Expected 403 policy_denied when policy file is corrupt")
        } catch let err as ComputerAPIError {
            #expect(err.httpStatus == 403)
            #expect(err.code == "policy_denied")
        }
    }

    @Test("ComputerHTTPServer accepts targetless display POST /observe and rejects targetless non-display modes")
    func httpServerTargetlessDisplayObserveRoundTrip() async throws {
        final class TargetlessObserveHandler: ComputerHostHandler, @unchecked Sendable {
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
                try params.validateTargetRequirement()
                let geom = FrameGeometry(
                    native: try FrameSize(width: 2560, height: 1440),
                    modelVisible: try FrameSize(width: 1600, height: 900),
                    captureBounds: Rect(x: 0, y: 0, width: 1280, height: 720)
                )
                let frame = FramePayload(
                    frameId: "f-display-1",
                    mimeType: "image/png",
                    dataB64: params.mode == .ocr ? nil : "iVBORw0KGgo=",
                    artifactPath: nil,
                    sha256: "deadbeef",
                    geometry: geom
                )
                return ObservationResult(
                    observationId: "obs_display_http",
                    target: params.target,
                    capturedAt: 1797350300.0,
                    mode: params.mode,
                    tree: nil,
                    frame: frame,
                    windowTitle: nil,
                    secureInput: false,
                    ocrBlocks: params.mode == .ocr ? [] : nil,
                    ocrLatencyMs: params.mode == .ocr ? 12.0 : nil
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

        let instanceId = "inst-disp-\(UUID().uuidString.lowercased())"
        let sessionKey = DiscoveryStore.generateHexKey()
        let controlKey = DiscoveryStore.generateHexKey()
        let server = ComputerHTTPServer(
            instanceId: instanceId,
            sessionKey: sessionKey,
            controlKey: controlKey,
            handler: TargetlessObserveHandler()
        )
        let port = try await server.start()
        defer { server.stop() }

        func postObserveRaw(_ paramsJSON: String) async throws -> (Int, [String: Any]) {
            var req = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/observe")!)
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.setValue(sessionKey, forHTTPHeaderField: ComputerProtocol.keyHeader)
            req.setValue(instanceId, forHTTPHeaderField: ComputerProtocol.instanceHeader)
            let body = """
            {"proto":1,"request_id":"req-\(UUID().uuidString)","invocation_source":"agent_tool","session_id":"sess-disp","params":\(paramsJSON)}
            """
            req.httpBody = Data(body.utf8)
            let (data, resp) = try await URLSession.shared.data(for: req)
            let httpResp = try #require(resp as? HTTPURLResponse)
            let root = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
            return (httpResp.statusCode, root)
        }

        // 1. mode="screenshot" without target succeeds with 200 and nil target.
        let (scStatus, scBody) = try await postObserveRaw(#"{"mode":"screenshot"}"#)
        #expect(scStatus == 200)
        let scResult = try #require(scBody["result"] as? [String: Any])
        #expect(scResult["mode"] as? String == "screenshot")
        #expect(scResult["target"] == nil || scResult["target"] is NSNull)

        // 2. mode="ocr" with display_id and no target succeeds with 200.
        let (ocrStatus, ocrBody) = try await postObserveRaw(#"{"mode":"ocr","display_id":"1"}"#)
        #expect(ocrStatus == 200)
        let ocrResult = try #require(ocrBody["result"] as? [String: Any])
        #expect(ocrResult["mode"] as? String == "ocr")
        #expect(ocrResult["target"] == nil || ocrResult["target"] is NSNull)

        // 3. mode="ax" without target fails with 400 invalid_params.
        let (axStatus, axBody) = try await postObserveRaw(#"{"mode":"ax"}"#)
        #expect(axStatus == 400)
        let axError = try #require(axBody["error"] as? [String: Any])
        #expect(axError["code"] as? String == "invalid_params")

        // 4. mode="ocr" without target AND without display_id fails with 400 invalid_params.
        let (ocrNoDispStatus, ocrNoDispBody) = try await postObserveRaw(#"{"mode":"ocr"}"#)
        #expect(ocrNoDispStatus == 400)
        let ocrNoDispError = try #require(ocrNoDispBody["error"] as? [String: Any])
        #expect(ocrNoDispError["code"] as? String == "invalid_params")
    }

    @Test("LeaseInfo.validateTargetlessObserve enforces non-background and stream-or-desktop scope")
    func leaseValidateTargetlessObserveRules() throws {
        let leaseManager = LeaseManager()
        let leasedTarget = Target(appId: "com.example.Editor", windowId: "42")

        // 1. Background lease MUST refuse targetless screenshot and display OCR.
        let bgLease = try leaseManager.acquire(
            sessionId: "s1", turnId: nil, workerId: "w1", mode: .background,
            target: leasedTarget, ttlSeconds: 30, cursorScope: .desktop, backgroundPID: 101
        )
        for (mode, disp) in [(ObserveMode.screenshot, nil as String?), (.ocr, "1")] {
            do {
                try bgLease.validateTargetlessObserve(mode: mode, displayId: disp)
                Issue.record("Expected background lease to refuse targetless \(mode.rawValue)")
            } catch let err as ComputerAPIError {
                #expect(err.httpStatus == 409)
                #expect(err.code == "stale_observation")
            }
        }
        _ = try leaseManager.release(leaseId: bgLease.leaseId, sessionId: "s1")

        // 2. App-scoped input lease MUST refuse targetless display capture.
        let appInputLease = try leaseManager.acquire(
            sessionId: "s1", turnId: nil, workerId: "w1", mode: .input,
            target: leasedTarget, ttlSeconds: 30, cursorScope: .app
        )
        for (mode, disp) in [(ObserveMode.screenshot, nil as String?), (.ocr, "1")] {
            do {
                try appInputLease.validateTargetlessObserve(mode: mode, displayId: disp)
                Issue.record("Expected app-scoped input lease to refuse targetless \(mode.rawValue)")
            } catch let err as ComputerAPIError {
                #expect(err.httpStatus == 409)
                #expect(err.code == "stale_observation")
            }
        }
        _ = try leaseManager.release(leaseId: appInputLease.leaseId, sessionId: "s1")

        // 3. Desktop-scoped input lease ALLOWS targetless screenshot and display OCR.
        let desktopInputLease = try leaseManager.acquire(
            sessionId: "s1", turnId: nil, workerId: "w1", mode: .input,
            target: leasedTarget, ttlSeconds: 30, cursorScope: .desktop
        )
        try desktopInputLease.validateTargetlessObserve(mode: .screenshot, displayId: nil)
        try desktopInputLease.validateTargetlessObserve(mode: .ocr, displayId: "1")
        _ = try leaseManager.release(leaseId: desktopInputLease.leaseId, sessionId: "s1")

        // 4. Stream lease ALLOWS targetless screenshot and display OCR even with cursorScope == .app.
        let streamLease = try leaseManager.acquire(
            sessionId: "s1", turnId: nil, workerId: "w1", mode: .stream,
            target: leasedTarget, ttlSeconds: 30, cursorScope: .app
        )
        try streamLease.validateTargetlessObserve(mode: .screenshot, displayId: nil)
        try streamLease.validateTargetlessObserve(mode: .ocr, displayId: "1")
        _ = try leaseManager.release(leaseId: streamLease.leaseId, sessionId: "s1")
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
