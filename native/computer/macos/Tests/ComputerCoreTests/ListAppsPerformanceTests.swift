import CoreGraphics
import Foundation
import Testing
@testable import ComputerCore
@testable import LocalOperatorComputer

@Suite("listApps AX inspection planning, parallelism, and snapshot matching")
struct ListAppsPerformanceTests {
    @Test("listAppsAXPlan skips trivial background single-window layer-0 apps and deep overlays unless layered or targeted")
    func listAppsAXPlanPolicyMatrix() {
        // Untrusted process never runs AX IPC.
        let untrustedFull = AccessibilityEngine.listAppsAXPlan(
            axTrusted: false,
            onlyPID: nil,
            isFrontApp: true,
            windowLayers: [0, 3]
        )
        #expect(untrustedFull == .init(
            shouldInspectAX: false,
            includeChildOverlays: false,
            timeout: AccessibilityEngine.listAppsFullScanAXTimeout
        ))

        let untrustedTargeted = AccessibilityEngine.listAppsAXPlan(
            axTrusted: false,
            onlyPID: 4242,
            isFrontApp: true,
            windowLayers: [0]
        )
        #expect(untrustedTargeted == .init(
            shouldInspectAX: false,
            includeChildOverlays: false,
            timeout: AccessibilityEngine.listAppsTargetedAXTimeout
        ))

        // Windowless app never runs AX IPC (even when frontmost or targeted).
        #expect(
            AccessibilityEngine.listAppsAXPlan(
                axTrusted: true,
                onlyPID: nil,
                isFrontApp: true,
                windowLayers: []
            ).shouldInspectAX == false
        )
        #expect(
            AccessibilityEngine.listAppsAXPlan(
                axTrusted: true,
                onlyPID: 4242,
                isFrontApp: true,
                windowLayers: []
            ).shouldInspectAX == false
        )

        // Optimization B: background single-window layer-0 app skips AX during full desktop scan.
        let bgSingleLayer0 = AccessibilityEngine.listAppsAXPlan(
            axTrusted: true,
            onlyPID: nil,
            isFrontApp: false,
            windowLayers: [0]
        )
        #expect(bgSingleLayer0 == .init(
            shouldInspectAX: false,
            includeChildOverlays: false,
            timeout: AccessibilityEngine.listAppsFullScanAXTimeout
        ))

        // Frontmost single-window layer-0 app STILL inspects top-level AX (for focused/main/hasAxWindow)
        // while skipping child-overlay crawls because no layer > 0 windows exist.
        let frontSingleLayer0 = AccessibilityEngine.listAppsAXPlan(
            axTrusted: true,
            onlyPID: nil,
            isFrontApp: true,
            windowLayers: [0]
        )
        #expect(frontSingleLayer0 == .init(
            shouldInspectAX: true,
            includeChildOverlays: false,
            timeout: AccessibilityEngine.listAppsFullScanAXTimeout
        ))

        // Background multi-window layer-0 app (e.g. Electron main + inset backdrop) STILL inspects
        // top-level AX so filterAndSortWindows can strip non-AX overlays and rank main window first,
        // without crawling AXSheets/AXChildren.
        let bgMultiLayer0 = AccessibilityEngine.listAppsAXPlan(
            axTrusted: true,
            onlyPID: nil,
            isFrontApp: false,
            windowLayers: [0, 0]
        )
        #expect(bgMultiLayer0 == .init(
            shouldInspectAX: true,
            includeChildOverlays: false,
            timeout: AccessibilityEngine.listAppsFullScanAXTimeout
        ))

        // Any app with a layer > 0 floating panel / sheet / modal enables child-overlay inspection.
        let bgSingleFloating = AccessibilityEngine.listAppsAXPlan(
            axTrusted: true,
            onlyPID: nil,
            isFrontApp: false,
            windowLayers: [3]
        )
        #expect(bgSingleFloating == .init(
            shouldInspectAX: true,
            includeChildOverlays: true,
            timeout: AccessibilityEngine.listAppsFullScanAXTimeout
        ))

        let bgMixedLayered = AccessibilityEngine.listAppsAXPlan(
            axTrusted: true,
            onlyPID: nil,
            isFrontApp: false,
            windowLayers: [0, 8]
        )
        #expect(bgMixedLayered == .init(
            shouldInspectAX: true,
            includeChildOverlays: true,
            timeout: AccessibilityEngine.listAppsFullScanAXTimeout
        ))

        // Targeted single-PID receipts (focus/launch/manageWindow) ALWAYS keep full AX + child overlays + 0.25s timeout,
        // even for a single layer-0 window.
        let targetedSingle = AccessibilityEngine.listAppsAXPlan(
            axTrusted: true,
            onlyPID: 9001,
            isFrontApp: false,
            windowLayers: [0]
        )
        #expect(targetedSingle == .init(
            shouldInspectAX: true,
            includeChildOverlays: true,
            timeout: AccessibilityEngine.listAppsTargetedAXTimeout
        ))
        #expect(AccessibilityEngine.listAppsFullScanAXTimeout == 0.12)
        #expect(AccessibilityEngine.listAppsTargetedAXTimeout == 0.25)
    }

    @Test("WindowPIDResolver.filterAndSortWindows preserves any single window identically with or without AX metadata")
    func singleWindowFilteringInvariantForBackgroundSkip() {
        let cases: [(title: String, bounds: Rect)] = [
            ("Safari — Home", Rect(x: 100, y: 50, width: 1280, height: 800)),
            ("", Rect(x: 100, y: 50, width: 1280, height: 800)),
            ("", Rect(x: 0, y: 0, width: 24, height: 24)),
        ]

        for (idx, sample) in cases.enumerated() {
            let winId = String(500 + idx)
            let withoutAX = WindowInfo(
                windowId: winId,
                title: sample.title,
                bounds: sample.bounds,
                focused: false,
                minimized: false,
                isMain: nil,
                hasAxWindow: nil,
                onscreen: true,
                layer: 0
            )
            let withAXTrue = WindowInfo(
                windowId: winId,
                title: sample.title,
                bounds: sample.bounds,
                focused: false,
                minimized: false,
                isMain: true,
                hasAxWindow: true,
                onscreen: true,
                layer: 0
            )
            let withAXFalse = WindowInfo(
                windowId: winId,
                title: sample.title,
                bounds: sample.bounds,
                focused: false,
                minimized: false,
                isMain: false,
                hasAxWindow: false,
                onscreen: true,
                layer: 0
            )

            #expect(WindowPIDResolver.filterAndSortWindows([withoutAX]).map(\.windowId) == [winId])
            #expect(WindowPIDResolver.filterAndSortWindows([withAXTrue]).map(\.windowId) == [winId])
            #expect(WindowPIDResolver.filterAndSortWindows([withAXFalse]).map(\.windowId) == [winId])
        }
    }

    @Test("AXWindowSnapshot accurately matches window IDs and fallback bounds for multi-window filtering and focus promotion")
    func axWindowSnapshotMatchingAndFiltering() {
        let snapshot = AccessibilityEngine.AXWindowSnapshot(
            axWindowIDs: ["100", "103"],
            axFallbackBounds: [CGRect(x: 350, y: 180, width: 300, height: 184)],
            hasAXData: true,
            mainWindowID: "100",
            mainWindowBounds: nil,
            focusedWindowID: "103",
            focusedWindowBounds: nil
        )

        #expect(snapshot.matchesAXWindow(windowId: "100", bounds: CGRect(x: 0, y: 0, width: 100, height: 100)) == true)
        #expect(snapshot.matchesAXWindow(windowId: "101", bounds: CGRect(x: 106, y: 54, width: 1428, height: 892)) == false)
        // Attached sheet/popover matched via 1pt bounds tolerance fallback.
        #expect(snapshot.matchesAXWindow(windowId: "105", bounds: CGRect(x: 350.5, y: 180.5, width: 300, height: 184)) == true)
        #expect(snapshot.matchesMainWindow(windowId: "100", bounds: .zero) == true)
        #expect(snapshot.matchesMainWindow(windowId: "103", bounds: .zero) == false)
        #expect(snapshot.matchesFocusedWindow(windowId: "103", bounds: .zero) == true)
        #expect(snapshot.matchesFocusedWindow(windowId: "100", bounds: .zero) == false)

        // When hasAXData == false, matchesAXWindow returns nil (fail-closed) rather than false.
        let emptyAX = AccessibilityEngine.AXWindowSnapshot(
            axWindowIDs: [],
            axFallbackBounds: [],
            hasAXData: false,
            mainWindowID: nil,
            mainWindowBounds: CGRect(x: 10, y: 20, width: 800, height: 600),
            focusedWindowID: nil,
            focusedWindowBounds: nil
        )
        #expect(emptyAX.matchesAXWindow(windowId: "999", bounds: .zero) == nil)
        #expect(emptyAX.matchesMainWindow(windowId: "999", bounds: CGRect(x: 10.5, y: 20.0, width: 800, height: 600)) == true)
        #expect(emptyAX.matchesFocusedWindow(windowId: "999", bounds: .zero) == nil)
    }

    @Test("mapInParallel handles empty, single, and multi-item inputs in exact order with real concurrency")
    func mapInParallelCorrectnessAndConcurrency() {
        let empty: [Int?] = AccessibilityEngine.mapInParallel([Int]()) { $0 * 2 }
        #expect(empty.isEmpty)

        let single = AccessibilityEngine.mapInParallel([7]) { value -> Int? in value * 3 }
        #expect(single == [21])

        let singleNil = AccessibilityEngine.mapInParallel([7]) { _ -> Int? in nil }
        #expect(singleNil == [nil])

        // Verify 1-to-1 ordering and nil propagation across many items.
        let inputs = Array(0..<24)
        let mapped = AccessibilityEngine.mapInParallel(inputs) { idx -> String? in
            idx.isMultiple(of: 3) ? nil : "pid-\(idx)"
        }
        let expected: [String?] = inputs.map { $0.isMultiple(of: 3) ? nil : "pid-\($0)" }
        #expect(mapped == expected)

        // Deterministic concurrency proof on multi-core hosts: if mapInParallel ran serially,
        // worker 0 would wait alone until timeout and peakInFlight would stay 1.
        if ProcessInfo.processInfo.activeProcessorCount >= 2 {
            final class ConcurrencyProbe: @unchecked Sendable {
                let cond = NSCondition()
                var inFlight = 0
                var peakInFlight = 0
            }
            let probe = ConcurrencyProbe()
            let results = AccessibilityEngine.mapInParallel([0, 1, 2, 3]) { idx -> Int? in
                probe.cond.lock()
                probe.inFlight += 1
                if probe.inFlight > probe.peakInFlight {
                    probe.peakInFlight = probe.inFlight
                }
                probe.cond.broadcast()
                let deadline = Date(timeIntervalSinceNow: 0.5)
                while probe.peakInFlight < 2 && Date() < deadline {
                    probe.cond.wait(until: deadline)
                }
                probe.inFlight -= 1
                probe.cond.unlock()
                return idx
            }
            #expect(results == [0, 1, 2, 3])
            #expect(probe.peakInFlight >= 2)
        }
    }

    @Test("12-app desktop plan prunes background single-window & layer-0 overlay crawls and executes remaining apps in parallel")
    func twelveAppDesktopPlanAndParallelSpeedup() {
        struct DesktopApp: Sendable {
            let pid: pid_t
            let isFront: Bool
            let layers: [Int]
        }

        // Mirrors a typical 12-app macOS desktop: 1 frontmost multi-window browser, 3 background
        // multi-window Electron/IDE apps, 1 background app with a layer-3 popover, 7 background
        // single-window layer-0 apps.
        let desktop: [DesktopApp] = [
            DesktopApp(pid: 1001, isFront: true, layers: [0, 0, 0, 0]),
            DesktopApp(pid: 1002, isFront: false, layers: [0, 0]),
            DesktopApp(pid: 1003, isFront: false, layers: [0, 0]),
            DesktopApp(pid: 1004, isFront: false, layers: [0, 0]),
            DesktopApp(pid: 1005, isFront: false, layers: [0, 3]),
            DesktopApp(pid: 1006, isFront: false, layers: [0]),
            DesktopApp(pid: 1007, isFront: false, layers: [0]),
            DesktopApp(pid: 1008, isFront: false, layers: [0]),
            DesktopApp(pid: 1009, isFront: false, layers: [0]),
            DesktopApp(pid: 1010, isFront: false, layers: [0]),
            DesktopApp(pid: 1011, isFront: false, layers: [0]),
            DesktopApp(pid: 1012, isFront: false, layers: [0]),
        ]

        let plans = desktop.map { app in
            (
                app: app,
                plan: AccessibilityEngine.listAppsAXPlan(
                    axTrusted: true,
                    onlyPID: nil,
                    isFrontApp: app.isFront,
                    windowLayers: app.layers
                )
            )
        }

        let inspected = plans.filter { $0.plan.shouldInspectAX }
        let overlayInspected = inspected.filter { $0.plan.includeChildOverlays }
        #expect(inspected.map(\.app.pid) == [1001, 1002, 1003, 1004, 1005])
        #expect(overlayInspected.map(\.app.pid) == [1005])

        // Simulate realistic per-app AX IPC cost (15 ms top-level batch, +30 ms child-overlay crawl):
        // legacy serial across all 12 apps with overlays would take 12 * 45 ms = 540 ms,
        // whereas pruned + parallel runs in max(15, 15, 15, 15, 45) ~= 45 ms on multi-core hosts.
        let start = CFAbsoluteTimeGetCurrent()
        let results = AccessibilityEngine.mapInParallel(inspected) { item -> pid_t? in
            let delayUs: useconds_t = item.plan.includeChildOverlays ? 45_000 : 15_000
            usleep(delayUs)
            return item.app.pid
        }
        let elapsedMs = (CFAbsoluteTimeGetCurrent() - start) * 1000.0

        #expect(results == [1001, 1002, 1003, 1004, 1005])
        if ProcessInfo.processInfo.activeProcessorCount >= 2 {
            // Even on a 2-core CI VM, 5 pruned tasks in parallel finish in ~60 ms vs 540 ms legacy serial.
            #expect(elapsedMs < 250.0, "Expected parallel pruned 12-app scan < 250 ms, took \(String(format: "%.1f", elapsedMs)) ms")
        }
    }

    @Test("Live listAppsAsync returns sorted apps and preserves focusedWindowId invariant without blocking cooperative pool")
    func liveListAppsSmokeAndInvariants() async {
        let engine = AccessibilityEngine(policy: PolicyEngine(), diffEngine: AXDiffEngine())
        // Warm up CGWindow/NSWorkspace connection off the cooperative pool, then measure live call.
        _ = await engine.listAppsAsync()

        let start = CFAbsoluteTimeGetCurrent()
        let result = await engine.listAppsAsync()
        let elapsedMs = (CFAbsoluteTimeGetCurrent() - start) * 1000.0

        // Verify deterministic case-insensitive name + PID ordering.
        for pair in zip(result.apps, result.apps.dropFirst()) {
            let cmp = pair.0.name.localizedCaseInsensitiveCompare(pair.1.name)
            if cmp == .orderedSame {
                #expect(pair.0.pid <= pair.1.pid)
            } else {
                #expect(cmp == .orderedAscending)
            }
        }

        // Companion's own bundle IDs must never appear in listApps().
        #expect(result.apps.allSatisfy { !WindowPIDResolver.excludedBundleIDs.contains($0.appId) })

        // If focusedWindowId is reported, it must belong to a frontmost app's focused window.
        if let focusedID = result.focusedWindowId {
            let frontApps = result.apps.filter(\.frontmost)
            #expect(frontApps.contains { app in
                app.windows.contains { $0.windowId == focusedID && $0.focused }
            })
        }

        // Keep an upper bound generous enough for loaded CI runners while catching multi-second regressions.
        #expect(elapsedMs < 1_000.0, "Expected listAppsAsync() under 1000 ms, took \(String(format: "%.1f", elapsedMs)) ms")
    }
}
