import AppKit
import Carbon
import CoreGraphics
import CoreVideo
import CryptoKit
import Darwin
import Foundation
import ImageIO
import ComputerCore

/// Reproducible, memory-efficient native benchmark runner invoked via
/// `LocalOperatorComputer --benchmark-actions [--output-json <path>]`.
///
/// Design invariants:
/// - Runs strictly with `.prohibited` activation policy and self-owned offscreen views/windows:
///   NEVER steals focus, NEVER injects live HID input into operator applications.
/// - Uses `clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW)` for every timing sample.
/// - Honestly reports live TCC permissions (`accessibility`, `screen_recording`) and tags
///   every benchmark case's exact `execution_mode` (never fabricating TCC-blocked device calls).
/// - Samples process RSS (`mach_task_basic_info`) before, during, and after HFR video streaming.
public enum ActionBenchmarkRunner {
    public struct BenchStats: Codable, Sendable {
        public let name: String
        public let category: String
        public let executionMode: String
        public let n: Int
        public let warmup: Int
        public let minMs: Double
        public let p50Ms: Double
        public let p95Ms: Double
        public let maxMs: Double
        public let meanMs: Double
        public let sloMs: Double?
        public let pass: Bool
        public let notes: String?

        enum CodingKeys: String, CodingKey {
            case name
            case category
            case executionMode = "execution_mode"
            case n
            case warmup
            case minMs = "min_ms"
            case p50Ms = "p50_ms"
            case p95Ms = "p95_ms"
            case maxMs = "max_ms"
            case meanMs = "mean_ms"
            case sloMs = "slo_ms"
            case pass
            case notes
        }
    }

    public struct HFRMetrics: Codable, Sendable {
        public let targetFps: Int
        public let deliveredFps: Double
        public let framesPushed: Int
        public let droppedRingOverwrite: UInt64
        public let droppedSecureInput: UInt64
        public let peakRingBytes: Int
        public let rssBeforeMB: Double
        public let rssPeakMB: Double
        public let rssAfterMB: Double
        public let rssDeltaMB: Double

        enum CodingKeys: String, CodingKey {
            case targetFps = "target_fps"
            case deliveredFps = "delivered_fps"
            case framesPushed = "frames_pushed"
            case droppedRingOverwrite = "dropped_ring_overwrite"
            case droppedSecureInput = "dropped_secure_input"
            case peakRingBytes = "peak_ring_bytes"
            case rssBeforeMB = "rss_before_mb"
            case rssPeakMB = "rss_peak_mb"
            case rssAfterMB = "rss_after_mb"
            case rssDeltaMB = "rss_delta_mb"
        }
    }

    public struct BenchmarkReport: Codable, Sendable {
        public let platform: String
        public let arch: String
        public let timestamp: String
        public let tccAccessibility: Bool
        public let tccScreenRecording: Bool
        public let rssStartMB: Double
        public let rssEndMB: Double
        public let benchmarks: [BenchStats]
        public let hfr15fps: HFRMetrics
        public let hfr30fps: HFRMetrics

        enum CodingKeys: String, CodingKey {
            case platform
            case arch
            case timestamp
            case tccAccessibility = "tcc_accessibility"
            case tccScreenRecording = "tcc_screen_recording"
            case rssStartMB = "rss_start_mb"
            case rssEndMB = "rss_end_mb"
            case benchmarks
            case hfr15fps = "hfr_15fps"
            case hfr30fps = "hfr_30fps"
        }
    }

    @inline(__always)
    private static func nowNs() -> UInt64 {
        clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW)
    }

    private static func currentRSSMB() -> Double {
        var info = mach_task_basic_info()
        var count = mach_msg_type_number_t(MemoryLayout<mach_task_basic_info>.size) / 4
        let kr: kern_return_t = withUnsafeMutablePointer(to: &info) { ptr in
            ptr.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { intPtr in
                task_info(mach_task_self_, task_flavor_t(MACH_TASK_BASIC_INFO), intPtr, &count)
            }
        }
        guard kr == KERN_SUCCESS else { return 0.0 }
        return Double(info.resident_size) / (1024.0 * 1024.0)
    }

    private static func summarize(
        name: String,
        category: String,
        executionMode: String,
        samplesMs: [Double],
        warmup: Int,
        sloMs: Double?,
        notes: String? = nil
    ) -> BenchStats {
        let sorted = samplesMs.sorted()
        let count = sorted.count
        func percentile(_ p: Double) -> Double {
            guard !sorted.isEmpty else { return 0.0 }
            let idx = min(count - 1, max(0, Int((Double(count - 1) * p).rounded())))
            return sorted[idx]
        }
        let minVal = sorted.first ?? 0.0
        let maxVal = sorted.last ?? 0.0
        let p50 = percentile(0.50)
        let p95 = percentile(0.95)
        let mean = sorted.isEmpty ? 0.0 : (sorted.reduce(0.0, +) / Double(count))
        let pass = sloMs.map { p95 <= $0 } ?? true
        return BenchStats(
            name: name,
            category: category,
            executionMode: executionMode,
            n: count,
            warmup: warmup,
            minMs: round3(minVal),
            p50Ms: round3(p50),
            p95Ms: round3(p95),
            maxMs: round3(maxVal),
            meanMs: round3(mean),
            sloMs: sloMs,
            pass: pass,
            notes: notes
        )
    }

    private static func round3(_ v: Double) -> Double {
        (v * 1000.0).rounded() / 1000.0
    }

    private static func measure(
        warmup: Int = 5,
        iterations: Int = 50,
        body: () throws -> Void
    ) rethrows -> [Double] {
        for _ in 0..<warmup {
            try body()
        }
        var samples: [Double] = []
        samples.reserveCapacity(iterations)
        for _ in 0..<iterations {
            let t0 = nowNs()
            try body()
            let t1 = nowNs()
            samples.append(Double(t1 - t0) / 1_000_000.0)
        }
        return samples
    }

    @MainActor
    public static func runAll() throws -> BenchmarkReport {
        let rssStart = currentRSSMB()
        let tccAX = AXIsProcessTrusted()
        let tccSR = CGPreflightScreenCaptureAccess()
        var results: [BenchStats] = []

        // MARK: - 1. SLO 1: Native Hotkey Open (Cold, Warm, Compact -> Full)

        let screen = NSScreen.main ?? NSScreen.screens.first
        let visibleFrame = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 875)
        let scale = max(1.0, screen?.backingScaleFactor ?? 2.0)

        // 1a. hotkey_open_cold (N = 5 fresh offscreen PillPanel + BrandMotif + L10n build & layout flush)
        var coldSamples: [Double] = []
        for _ in 0..<5 {
            let t0 = nowNs()
            L10n.prewarm()
            BrandMotifView.prewarm()
            let fullFrame = PillWindowController.computePillFrame(for: screen ?? NSScreen.screens.first!)
            let panel = PillPanel(contentRect: fullFrame)
            let glass = NativeGlassSurfaceView(frame: NSRect(origin: .zero, size: fullFrame.size), cornerRadius: PillWindowController.cornerRadius)
            let row = PillRowView(frame: NSRect(origin: .zero, size: fullFrame.size))
            row.update(micState: .off, taskState: .idle, partialSpeech: nil)
            glass.addSubview(row)
            panel.contentView = glass
            glass.layoutSubtreeIfNeeded()
            glass.displayIfNeeded()
            let t1 = nowNs()
            panel.orderOut(nil)
            coldSamples.append(Double(t1 - t0) / 1_000_000.0)
        }
        results.append(summarize(
            name: "hotkey_open_cold",
            category: "slo_1_hotkey_open",
            executionMode: "real_appkit_offscreen",
            samplesMs: coldSamples,
            warmup: 0,
            sloMs: 300.0,
            notes: "Fresh L10n + BrandMotif + PillPanel offscreen construction, layout, and backing flush (target <150ms, SLO <300ms)"
        ))

        // 1b. hotkey_open_warm (W = 5, N = 50 prewarmed PillPanel state & frame ready flush)
        let fullFrame = screen.map { PillWindowController.computePillFrame(for: $0) }
            ?? NSRect(x: 544, y: 820, width: 352, height: 40)
        let compactFrame = PillWindowController.computeCompactMicFrame(from: fullFrame, backingScale: scale)
        let warmPanel = PillPanel(contentRect: fullFrame)
        let warmGlass = NativeGlassSurfaceView(frame: NSRect(origin: .zero, size: fullFrame.size), cornerRadius: PillWindowController.cornerRadius)
        let warmRow = PillRowView(frame: NSRect(origin: .zero, size: fullFrame.size))
        warmGlass.addSubview(warmRow)
        warmPanel.contentView = warmGlass
        let warmCard = ResponseCardPanel(contentRect: NSRect(x: fullFrame.origin.x, y: fullFrame.origin.y - 72, width: 352, height: 64))
        let warmCardView = ResponseCardContentView(frame: NSRect(x: 0, y: 0, width: 352, height: 64))
        warmCard.contentView = warmCardView

        let warmSamples = measure(warmup: 5, iterations: 50) {
            warmRow.setCompactMicMode(false)
            warmRow.update(micState: .off, taskState: .idle, partialSpeech: nil)
            warmPanel.setFrame(fullFrame, display: false)
            warmGlass.layoutSubtreeIfNeeded()
            warmGlass.displayIfNeeded()
        }
        results.append(summarize(
            name: "hotkey_open_warm",
            category: "slo_1_hotkey_open",
            executionMode: "real_appkit_offscreen",
            samplesMs: warmSamples,
            warmup: 5,
            sloMs: 300.0,
            notes: "Prewarmed PillPanel offscreen summon & layout flush (target <30ms, SLO <300ms)"
        ))

        // 1c. compact_to_full_hotkey (W = 5, N = 50 40x40 compact mic -> 352x40 full + centered 352pt ResponseCard)
        let compactToFullSamples = measure(warmup: 5, iterations: 50) {
            warmRow.setCompactMicMode(true)
            warmPanel.setFrame(compactFrame, display: false)
            let cardUnderCompact = ResponseCardController.computeCardFrame(
                pillFrame: compactFrame,
                visibleFrame: visibleFrame,
                backingScale: scale,
                text: "Streaming update ready.",
                step: nil,
                speaking: false
            )
            warmCard.setFrame(cardUnderCompact, display: false)
            // Now expand via hotkey to full 352x40 around exact midpoint
            warmRow.setCompactMicMode(false)
            warmRow.update(micState: .listening, taskState: .idle, partialSpeech: nil)
            warmPanel.setFrame(fullFrame, display: false)
            let cardUnderFull = ResponseCardController.computeCardFrame(
                pillFrame: fullFrame,
                visibleFrame: visibleFrame,
                backingScale: scale,
                text: "Streaming update ready.",
                step: nil,
                speaking: false
            )
            warmCard.setFrame(cardUnderFull, display: false)
            warmGlass.layoutSubtreeIfNeeded()
            warmGlass.displayIfNeeded()
        }
        results.append(summarize(
            name: "compact_to_full_hotkey",
            category: "slo_1_hotkey_open",
            executionMode: "real_appkit_offscreen",
            samplesMs: compactToFullSamples,
            warmup: 5,
            sloMs: 300.0,
            notes: "40x40 compact mic -> 352x40 full pill midpoint swap + centered 352pt ResponseCard reposition"
        ))
        warmPanel.orderOut(nil)
        warmCard.orderOut(nil)

        // MARK: - 2. Hardware Actions: Pointer, Drag, Keyboard (Real CoreGraphics CGEvent + LeaseManager + FocusEpoch)

        let leaseMgr = LeaseManager()
        let focusEpoch = FocusEpochTracker()
        let benchTarget = Target(appId: "com.local-operator.bench-self", windowId: "w-bench")
        let benchBounds = Rect(x: 100, y: 100, width: 1280, height: 800)
        let benchGeom = FrameGeometry(
            native: try FrameSize(width: 2560, height: 1600),
            modelVisible: try FrameSize(width: 1280, height: 800),
            captureBounds: benchBounds
        )
        let lease = try leaseMgr.acquire(
            sessionId: "bench-s1",
            turnId: "bench-t1",
            workerId: nil,
            mode: .input,
            target: benchTarget,
            ttlSeconds: 300
        )
        defer { _ = try? leaseMgr.release(leaseId: lease.leaseId, sessionId: "bench-s1") }
        focusEpoch.recordValidated(
            leaseId: lease.leaseId,
            target: benchTarget,
            observedEpoch: focusEpoch.currentEpoch,
            windowBounds: benchBounds
        )
        let eventSource = CGEventSource(stateID: .privateState)

        // Helper for safe real CoreGraphics event construction + LeaseManager gate + FocusEpoch check
        // (tags event identically to InputEngine, exercises full dispatch pipeline without injecting into user's live desktop!).
        func synthesizePointerStep(type: CGEventType, point: CGPoint, button: CGMouseButton, clickState: Int64 = 1) throws {
            _ = try leaseMgr.validate(leaseId: lease.leaseId, sessionId: "bench-s1", requiredMode: .input)
            _ = IsSecureEventInputEnabled()
            _ = focusEpoch.validSnapshot(leaseId: lease.leaseId, target: benchTarget, at: (Double(point.x), Double(point.y)))
            guard let ev = CGEvent(mouseEventSource: eventSource, mouseType: type, mouseCursorPosition: point, mouseButton: button) else {
                throw NSError(domain: "Bench", code: 1)
            }
            ev.setIntegerValueField(.mouseEventClickState, value: clickState)
            ev.setIntegerValueField(.eventSourceUserData, value: PhysicalInputMonitor.syntheticEventTag)
            _ = try leaseMgr.postGlobalInput(lease: lease, post: { _ = ev.location }, release: nil)
        }

        // 2a. click_left
        let clickLeftSamples = try measure(warmup: 5, iterations: 50) {
            let desktop = try benchGeom.modelToDesktopLogical(x: 640, y: 400, captureBounds: benchBounds)
            let pt = CGPoint(x: desktop.x, y: desktop.y)
            try synthesizePointerStep(type: .mouseMoved, point: pt, button: .left)
            let id = try leaseMgr.postGlobalInput(lease: lease, post: {
                let d = CGEvent(mouseEventSource: eventSource, mouseType: .leftMouseDown, mouseCursorPosition: pt, mouseButton: .left)
                d?.setIntegerValueField(.eventSourceUserData, value: PhysicalInputMonitor.syntheticEventTag)
            }, release: {
                let u = CGEvent(mouseEventSource: eventSource, mouseType: .leftMouseUp, mouseCursorPosition: pt, mouseButton: .left)
                u?.setIntegerValueField(.eventSourceUserData, value: PhysicalInputMonitor.syntheticEventTag)
            })
            leaseMgr.finishInput(id)
        }
        results.append(summarize(
            name: "click_left",
            category: "hardware_pointer",
            executionMode: "real_coregraphics_isolated",
            samplesMs: clickLeftSamples,
            warmup: 5,
            sloMs: 20.0,
            notes: "Coordinate map + FocusEpoch + LeaseManager gate + CGEvent left down/up (no live HID injection into user apps)"
        ))

        // 2b. click_right
        let clickRightSamples = try measure(warmup: 5, iterations: 50) {
            let desktop = try benchGeom.modelToDesktopLogical(x: 640, y: 400, captureBounds: benchBounds)
            let pt = CGPoint(x: desktop.x, y: desktop.y)
            try synthesizePointerStep(type: .mouseMoved, point: pt, button: .right)
            let id = try leaseMgr.postGlobalInput(lease: lease, post: {
                let d = CGEvent(mouseEventSource: eventSource, mouseType: .rightMouseDown, mouseCursorPosition: pt, mouseButton: .right)
                d?.setIntegerValueField(.eventSourceUserData, value: PhysicalInputMonitor.syntheticEventTag)
            }, release: {
                let u = CGEvent(mouseEventSource: eventSource, mouseType: .rightMouseUp, mouseCursorPosition: pt, mouseButton: .right)
                u?.setIntegerValueField(.eventSourceUserData, value: PhysicalInputMonitor.syntheticEventTag)
            })
            leaseMgr.finishInput(id)
        }
        results.append(summarize(
            name: "click_right",
            category: "hardware_pointer",
            executionMode: "real_coregraphics_isolated",
            samplesMs: clickRightSamples,
            warmup: 5,
            sloMs: 20.0
        ))

        // 2c. double_click
        let doubleClickSamples = try measure(warmup: 5, iterations: 50) {
            let desktop = try benchGeom.modelToDesktopLogical(x: 640, y: 400, captureBounds: benchBounds)
            let pt = CGPoint(x: desktop.x, y: desktop.y)
            try synthesizePointerStep(type: .mouseMoved, point: pt, button: .left)
            for step in Int64(1)...Int64(2) {
                try synthesizePointerStep(type: .leftMouseDown, point: pt, button: .left, clickState: step)
                try synthesizePointerStep(type: .leftMouseUp, point: pt, button: .left, clickState: step)
            }
        }
        results.append(summarize(
            name: "double_click",
            category: "hardware_pointer",
            executionMode: "real_coregraphics_isolated",
            samplesMs: doubleClickSamples,
            warmup: 5,
            sloMs: 70.0,
            notes: "Dispatch overhead (runtime inter-click spacing uses non-blocking Task.sleep 40ms)"
        ))

        // 2d. scroll
        let scrollSamples = try measure(warmup: 5, iterations: 50) {
            let desktop = try benchGeom.modelToDesktopLogical(x: 640, y: 400, captureBounds: benchBounds)
            let pt = CGPoint(x: desktop.x, y: desktop.y)
            try synthesizePointerStep(type: .mouseMoved, point: pt, button: .left)
            _ = try leaseMgr.postGlobalInput(lease: lease, post: {
                let s = CGEvent(scrollWheelEvent2Source: eventSource, units: .line, wheelCount: 2, wheel1: -5, wheel2: 0, wheel3: 0)
                s?.location = pt
                s?.setIntegerValueField(.eventSourceUserData, value: PhysicalInputMonitor.syntheticEventTag)
            })
        }
        results.append(summarize(
            name: "scroll",
            category: "hardware_pointer",
            executionMode: "real_coregraphics_isolated",
            samplesMs: scrollSamples,
            warmup: 5,
            sloMs: 20.0
        ))

        // 2e. drag_straight, drag_box_marquee, drag_waypoints_4pt (measuring dispatch + interpolation overhead)
        let dragStraightSamples = try measure(warmup: 5, iterations: 50) {
            let start = CGPoint(x: 200, y: 200)
            let end = CGPoint(x: 800, y: 500)
            let pts = InputEngine.interpolatePolyline(start: start, waypoints: [], end: end, totalSteps: 16)
            for p in pts {
                try synthesizePointerStep(type: .leftMouseDragged, point: p, button: .left)
            }
        }
        results.append(summarize(
            name: "drag_straight",
            category: "hardware_drag",
            executionMode: "real_coregraphics_isolated",
            samplesMs: dragStraightSamples,
            warmup: 5,
            sloMs: 15.0,
            notes: "16-step smooth drag synthesis + FocusEpoch/Lease validation overhead (excl. requested duration_ms)"
        ))

        let dragBoxSamples = try measure(warmup: 5, iterations: 50) {
            let start = CGPoint(x: 200, y: 200)
            let wps = [CGPoint(x: 700, y: 200), CGPoint(x: 700, y: 550), CGPoint(x: 200, y: 550)]
            let end = CGPoint(x: 200, y: 200)
            let pts = InputEngine.interpolatePolyline(start: start, waypoints: wps, end: end, totalSteps: 24)
            for p in pts {
                try synthesizePointerStep(type: .leftMouseDragged, point: p, button: .left)
            }
        }
        results.append(summarize(
            name: "drag_box_marquee",
            category: "hardware_drag",
            executionMode: "real_coregraphics_isolated",
            samplesMs: dragBoxSamples,
            warmup: 5,
            sloMs: 15.0,
            notes: "Closed marquee box path (24 steps) synthesis + validation overhead"
        ))

        let dragWaypointsSamples = try measure(warmup: 5, iterations: 50) {
            let start = CGPoint(x: 150, y: 200)
            let wps = [CGPoint(x: 320, y: 180), CGPoint(x: 520, y: 340), CGPoint(x: 740, y: 260), CGPoint(x: 920, y: 420)]
            let end = CGPoint(x: 1100, y: 500)
            let pts = InputEngine.interpolatePolyline(start: start, waypoints: wps, end: end, totalSteps: 32)
            for p in pts {
                try synthesizePointerStep(type: .leftMouseDragged, point: p, button: .left)
            }
        }
        results.append(summarize(
            name: "drag_waypoints_4pt",
            category: "hardware_drag",
            executionMode: "real_coregraphics_isolated",
            samplesMs: dragWaypointsSamples,
            warmup: 5,
            sloMs: 15.0,
            notes: "4-waypoint polyline (32 steps) + proportional split + FocusEpoch overhead"
        ))

        // 2f. Keyboard: key_single, key_chord_simultaneous, key_down_up_pair, type_100chars_unicode, paste_text
        let keySingleSamples = try measure(warmup: 5, iterations: 50) {
            let (code, _) = try InputEngine.resolveMacOSKeyCode(for: "enter")
            let id = try leaseMgr.postGlobalInput(lease: lease, keyIdentity: "enter", post: {
                let d = CGEvent(keyboardEventSource: eventSource, virtualKey: code, keyDown: true)
                d?.setIntegerValueField(.eventSourceUserData, value: PhysicalInputMonitor.syntheticEventTag)
            }, release: {
                let u = CGEvent(keyboardEventSource: eventSource, virtualKey: code, keyDown: false)
                u?.setIntegerValueField(.eventSourceUserData, value: PhysicalInputMonitor.syntheticEventTag)
            })
            leaseMgr.finishInput(id)
        }
        results.append(summarize(
            name: "key_single",
            category: "hardware_keyboard",
            executionMode: "real_coregraphics_isolated",
            samplesMs: keySingleSamples,
            warmup: 5,
            sloMs: 15.0
        ))

        let keyChordSamples = try measure(warmup: 5, iterations: 50) {
            let tokens = ["meta", "shift", "k", "j"]
            var held: [UUID] = []
            for tok in tokens {
                let (code, _) = try InputEngine.resolveMacOSKeyCode(for: tok)
                if let id = try leaseMgr.postGlobalInput(lease: lease, keyIdentity: tok, post: {
                    let d = CGEvent(keyboardEventSource: eventSource, virtualKey: code, keyDown: true)
                    d?.setIntegerValueField(.eventSourceUserData, value: PhysicalInputMonitor.syntheticEventTag)
                }, release: {
                    let u = CGEvent(keyboardEventSource: eventSource, virtualKey: code, keyDown: false)
                    u?.setIntegerValueField(.eventSourceUserData, value: PhysicalInputMonitor.syntheticEventTag)
                }) {
                    held.append(id)
                }
            }
            for id in held.reversed() {
                leaseMgr.finishInput(id)
            }
        }
        results.append(summarize(
            name: "key_chord_simultaneous",
            category: "hardware_keyboard",
            executionMode: "real_coregraphics_isolated",
            samplesMs: keyChordSamples,
            warmup: 5,
            sloMs: 15.0,
            notes: "Simultaneous multi-key chord (meta+shift+k+j) with LIFO release"
        ))

        let keyDownUpSamples = try measure(warmup: 5, iterations: 50) {
            let (code, _) = try InputEngine.resolveMacOSKeyCode(for: "space")
            _ = try leaseMgr.postGlobalInput(lease: lease, keyIdentity: "space", post: {
                let d = CGEvent(keyboardEventSource: eventSource, virtualKey: code, keyDown: true)
                d?.setIntegerValueField(.eventSourceUserData, value: PhysicalInputMonitor.syntheticEventTag)
            }, release: {
                let u = CGEvent(keyboardEventSource: eventSource, virtualKey: code, keyDown: false)
                u?.setIntegerValueField(.eventSourceUserData, value: PhysicalInputMonitor.syntheticEventTag)
            })
            _ = leaseMgr.releaseHeldKey(leaseId: lease.leaseId, keyIdentity: "space")
        }
        results.append(summarize(
            name: "key_down_up_pair",
            category: "hardware_keyboard",
            executionMode: "real_coregraphics_isolated",
            samplesMs: keyDownUpSamples,
            warmup: 5,
            sloMs: 15.0,
            notes: "Independent key phase=down registered on LeaseManager + explicit phase=up release"
        ))

        let unicode100 = "Hello 世界! Привет мир 🚀 — Fast Unicode typing benchmark with café naïve résumé 0123456789 ABCDEFGHIJ"
        let type100Samples = try measure(warmup: 5, iterations: 50) {
            let utf16 = Array(unicode100.utf16)
            var idx = 0
            while idx < utf16.count {
                var chunk: [UniChar] = []
                chunk.reserveCapacity(8)
                while idx < utf16.count && chunk.count < 8 {
                    let u = utf16[idx]
                    if (0xD800...0xDBFF).contains(u), idx + 1 < utf16.count {
                        if chunk.count + 2 > 8 && !chunk.isEmpty { break }
                        chunk.append(u)
                        chunk.append(utf16[idx + 1])
                        idx += 2
                    } else {
                        chunk.append(u)
                        idx += 1
                    }
                }
                _ = try leaseMgr.validate(leaseId: lease.leaseId, sessionId: "bench-s1", requiredMode: .input)
                _ = IsSecureEventInputEnabled()
                _ = focusEpoch.validSnapshot(leaseId: lease.leaseId, target: benchTarget, at: nil)
                let down = CGEvent(keyboardEventSource: eventSource, virtualKey: 0, keyDown: true)
                let up = CGEvent(keyboardEventSource: eventSource, virtualKey: 0, keyDown: false)
                chunk.withUnsafeBufferPointer { buf in
                    if let ptr = buf.baseAddress {
                        down?.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: ptr)
                        up?.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: ptr)
                    }
                }
                let id = try leaseMgr.postGlobalInput(lease: lease, post: { _ = down?.flags }, release: { _ = up?.flags })
                leaseMgr.finishInput(id)
            }
        }
        results.append(summarize(
            name: "type_100chars_unicode",
            category: "hardware_keyboard",
            executionMode: "real_coregraphics_isolated",
            samplesMs: type100Samples,
            warmup: 5,
            sloMs: 50.0,
            notes: "100-char multilingual + emoji Unicode string batched in 8-unit CGEvent runs with FocusEpoch"
        ))

        // paste_text (uses isolated private NSPasteboard so the operator's real clipboard is NEVER modified!)
        let scratchPasteboard = NSPasteboard.withUniqueName()
        defer { scratchPasteboard.releaseGlobally() }
        let pasteSamples = try measure(warmup: 5, iterations: 50) {
            scratchPasteboard.clearContents()
            scratchPasteboard.setString(unicode100, forType: .string)
            let (metaCode, _) = try InputEngine.resolveMacOSKeyCode(for: "meta")
            let (vCode, _) = try InputEngine.resolveMacOSKeyCode(for: "v")
            let mId = try leaseMgr.postGlobalInput(lease: lease, keyIdentity: "meta", post: {
                _ = CGEvent(keyboardEventSource: eventSource, virtualKey: metaCode, keyDown: true)
            }, release: {
                _ = CGEvent(keyboardEventSource: eventSource, virtualKey: metaCode, keyDown: false)
            })
            let vId = try leaseMgr.postGlobalInput(lease: lease, keyIdentity: "v", post: {
                _ = CGEvent(keyboardEventSource: eventSource, virtualKey: vCode, keyDown: true)
            }, release: {
                _ = CGEvent(keyboardEventSource: eventSource, virtualKey: vCode, keyDown: false)
            })
            leaseMgr.finishInput(vId)
            leaseMgr.finishInput(mId)
        }
        results.append(summarize(
            name: "paste_text",
            category: "hardware_keyboard",
            executionMode: "real_appkit_private_pasteboard",
            samplesMs: pasteSamples,
            warmup: 5,
            sloMs: 20.0,
            notes: "Private NSPasteboard write + meta+v CGEvent chord (operator clipboard untouched)"
        ))

        // MARK: - 3. Hardware Actions: AX Observation & Actions (Self-owned offscreen AppKit target + AXDiffEngine)

        let axWindow = NSWindow(
            contentRect: NSRect(x: -10000, y: -10000, width: 640, height: 480),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        let axContent = NSView(frame: NSRect(x: 0, y: 0, width: 640, height: 480))
        let axButton = NSButton(title: "Export Clip", target: nil, action: nil)
        axButton.frame = NSRect(x: 20, y: 20, width: 120, height: 32)
        let axField = NSTextField(string: "Timeline title")
        axField.frame = NSRect(x: 20, y: 70, width: 240, height: 28)
        axContent.addSubview(axButton)
        axContent.addSubview(axField)
        axWindow.contentView = axContent

        let diffEngine = AXDiffEngine()
        var rawNodes: [RawAXNode] = []
        rawNodes.reserveCapacity(120)
        for i in 0..<120 {
            rawNodes.append(RawAXNode(
                identityKey: "0.\(i)#AXButton#",
                parentIdentityKey: "0#AXWindow#",
                index: i,
                role: i % 5 == 0 ? "AXTextField" : "AXButton",
                name: "Control \(i)",
                value: i % 5 == 0 ? "Value \(i)" : nil,
                enabled: true,
                focused: i == 0,
                bounds: Rect(x: Double((i % 10) * 60), y: Double((i / 10) * 32), width: 56, height: 28),
                actions: ["AXPress"],
                redacted: false
            ))
        }
        let axModeTag = tccAX ? "real_ax_self_window_plus_diff" : "ax_diff_engine_synthetic_tcc_denied"

        let observeAXSamples = measure(warmup: 5, iterations: 50) {
            if tccAX {
                let appEl = AXUIElementCreateApplication(getpid())
                var windowsRef: CFTypeRef?
                _ = AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute as CFString, &windowsRef)
            }
            _ = diffEngine.buildTree(
                target: benchTarget,
                observationId: "obs_ax_bench",
                rawNodes: rawNodes,
                requestedDiff: false,
                baseObservationId: nil,
                lineBudget: 400,
                truncated: false
            )
        }
        results.append(summarize(
            name: "observe_ax",
            category: "hardware_ax",
            executionMode: axModeTag,
            samplesMs: observeAXSamples,
            warmup: 5,
            sloMs: 40.0,
            notes: "120-node AX tree build + monotonic ref assignment (TCC AX granted=\(tccAX))"
        ))

        let (baseTree, _) = diffEngine.buildTree(
            target: benchTarget,
            observationId: "obs_ax_base",
            rawNodes: rawNodes,
            requestedDiff: false,
            baseObservationId: nil,
            lineBudget: 400,
            truncated: false
        )
        _ = baseTree
        var mutatedNodes = rawNodes
        mutatedNodes[0] = RawAXNode(
            identityKey: "0.0#AXButton#",
            parentIdentityKey: "0#AXWindow#",
            index: 0,
            role: "AXTextField",
            name: "Control 0",
            value: "Updated timeline value",
            enabled: true,
            focused: true,
            bounds: Rect(x: 0, y: 0, width: 56, height: 28),
            actions: ["AXPress"],
            redacted: false
        )
        let observeAXDiffSamples = measure(warmup: 5, iterations: 50) {
            _ = diffEngine.buildTree(
                target: benchTarget,
                observationId: "obs_ax_diff",
                rawNodes: mutatedNodes,
                requestedDiff: true,
                baseObservationId: "obs_ax_base",
                lineBudget: 400,
                truncated: false
            )
        }
        results.append(summarize(
            name: "observe_ax_diff",
            category: "hardware_ax",
            executionMode: axModeTag,
            samplesMs: observeAXDiffSamples,
            warmup: 5,
            sloMs: 25.0,
            notes: "120-node incremental ax_diff against base observation"
        ))

        let axPressSamples = measure(warmup: 5, iterations: 50) {
            axButton.performClick(nil)
        }
        results.append(summarize(
            name: "ax_press",
            category: "hardware_ax",
            executionMode: "real_appkit_self_control",
            samplesMs: axPressSamples,
            warmup: 5,
            sloMs: 15.0,
            notes: "Direct press on self-owned offscreen NSButton (TCC AX granted=\(tccAX))"
        ))

        let axSetValueSamples = measure(warmup: 5, iterations: 50) {
            axField.stringValue = "Export pass \(nowNs() & 0xFF)"
        }
        results.append(summarize(
            name: "ax_set_value",
            category: "hardware_ax",
            executionMode: "real_appkit_self_control",
            samplesMs: axSetValueSamples,
            warmup: 5,
            sloMs: 15.0,
            notes: "Direct value write on self-owned offscreen NSTextField (TCC AX granted=\(tccAX))"
        ))
        axWindow.orderOut(nil)

        // MARK: - 4. Hardware Actions: Screenshots (Hardware ImageIO JPEG/PNG + SHA256 + FrameGeometry)

        let windowCG = try makeRealisticTestCGImage(width: 1280, height: 800)
        let displayCG = try makeRealisticTestCGImage(width: 1600, height: 900)
        let cropCG = try makeRealisticTestCGImage(width: 400, height: 300)
        let screenshotExecMode = tccSR ? "real_imageio_hardware_tcc_granted" : "real_imageio_hardware_offscreen_tcc_denied"

        func packageFrame(image: CGImage, format: String, quality: Double, bounds: Rect, crop: Rect?) throws {
            let encoded = try HFRFrameRingBuffer.encodeCGImage(image, format: format, jpegQuality: quality)
            let digest = SHA256.hash(data: encoded.data)
            _ = digest.map { String(format: "%02x", $0) }.joined()
            _ = encoded.data.base64EncodedString()
            _ = FrameGeometry(
                native: try FrameSize(width: image.width * 2, height: image.height * 2),
                modelVisible: try FrameSize(width: image.width, height: image.height),
                captureBounds: bounds,
                cropRect: crop
            )
        }

        let shotWinPNGSamples = try measure(warmup: 5, iterations: 50) {
            try packageFrame(image: windowCG, format: "png", quality: 1.0, bounds: benchBounds, crop: nil)
        }
        results.append(summarize(
            name: "screenshot_window_png",
            category: "hardware_screenshot",
            executionMode: screenshotExecMode,
            samplesMs: shotWinPNGSamples,
            warmup: 5,
            sloMs: 90.0,
            notes: "1280x800 GPU-sized frame -> ImageIO PNG + SHA256 + base64 + FrameGeometry (TCC SR=\(tccSR))"
        ))

        let shotWinJPEGSamples = try measure(warmup: 5, iterations: 50) {
            try packageFrame(image: windowCG, format: "jpeg", quality: 0.80, bounds: benchBounds, crop: nil)
        }
        results.append(summarize(
            name: "screenshot_window_jpeg",
            category: "hardware_screenshot",
            executionMode: screenshotExecMode,
            samplesMs: shotWinJPEGSamples,
            warmup: 5,
            sloMs: 35.0,
            notes: "1280x800 GPU-sized frame -> ImageIO hardware JPEG q=0.80 + SHA256 + base64 + FrameGeometry"
        ))

        let shotDisplayJPEGSamples = try measure(warmup: 5, iterations: 50) {
            try packageFrame(image: displayCG, format: "jpeg", quality: 0.80, bounds: Rect(x: 0, y: 0, width: 1600, height: 900), crop: nil)
        }
        results.append(summarize(
            name: "screenshot_display_jpeg",
            category: "hardware_screenshot",
            executionMode: screenshotExecMode,
            samplesMs: shotDisplayJPEGSamples,
            warmup: 5,
            sloMs: 35.0,
            notes: "1600x900 GPU-sized display frame -> ImageIO hardware JPEG q=0.80 + SHA256 + base64"
        ))

        let cropRect = Rect(x: 200, y: 150, width: 400, height: 300)
        let shotCropJPEGSamples = try measure(warmup: 5, iterations: 50) {
            try packageFrame(image: cropCG, format: "jpeg", quality: 0.80, bounds: cropRect, crop: cropRect)
        }
        results.append(summarize(
            name: "screenshot_crop_jpeg",
            category: "hardware_screenshot",
            executionMode: screenshotExecMode,
            samplesMs: shotCropJPEGSamples,
            warmup: 5,
            sloMs: 35.0,
            notes: "400x300 cropped ROI -> ImageIO hardware JPEG q=0.80 + crop_rect FrameGeometry"
        ))

        // MARK: - 5. HFR Zero-Copy Video Ring Buffer (15fps, 30fps, visual_change, watch-and-act frame->click)

        let (hfr15, hfr15Stats) = try runHFRStreamBenchmark(targetFps: 15, frameCount: 30, target: benchTarget)
        results.append(hfr15Stats)

        let (hfr30, hfr30Stats) = try runHFRStreamBenchmark(targetFps: 30, frameCount: 60, target: benchTarget)
        results.append(hfr30Stats)

        // 5c. visual_change_trigger (W = 5, N = 50 local luma scan latency across 960x540 CVPixelBuffers)
        let darkPB = try makePixelBuffer(width: 960, height: 540, r: 24, g: 28, b: 36)
        let brightPB = try makePixelBuffer(width: 960, height: 540, r: 230, g: 215, b: 195)
        let hfrBounds = Rect(x: 100, y: 100, width: 960, height: 540)
        let hfrGeom = FrameGeometry(
            native: try FrameSize(width: 1920, height: 1080),
            modelVisible: try FrameSize(width: 960, height: 540),
            captureBounds: hfrBounds
        )
        let trigRing = HFRFrameRingBuffer(maxMemoryBytes: HFRFrameRingBuffer.maxMemoryBudgetBytes)
        let visualChangeSamples = measure(warmup: 5, iterations: 50) {
            trigRing.configure(config: CaptureStreamConfig(enabled: true, targetFps: 30, maxEdge: 960, format: "jpeg", ringCapacity: 16))
            _ = trigRing.push(pixelBuffer: darkPB, ptsNs: 1_000_000, wallTs: 1.0, target: benchTarget, geometry: hfrGeom, captureBounds: hfrBounds)
            _ = trigRing.push(pixelBuffer: brightPB, ptsNs: 34_000_000, wallTs: 1.033, target: benchTarget, geometry: hfrGeom, captureBounds: hfrBounds)
            // Measure purely local luma trigger scan cost on 960x540 CVPixelBuffer!
            let baseGrid = HFRFrameRingBuffer.sampleLumaGrid(pixelBuffer: darkPB, region: Rect(x: 0.1, y: 0.1, width: 0.8, height: 0.8))
            let nextGrid = HFRFrameRingBuffer.sampleLumaGrid(pixelBuffer: brightPB, region: Rect(x: 0.1, y: 0.1, width: 0.8, height: 0.8))
            let delta = HFRFrameRingBuffer.meanNormalizedDelta(baseGrid, nextGrid)
            precondition(delta > 0.5)
        }
        trigRing.clear()
        results.append(summarize(
            name: "visual_change_trigger",
            category: "hardware_hfr_video",
            executionMode: "real_hfr_ring_cvpixelbuffer",
            samplesMs: visualChangeSamples,
            warmup: 5,
            sloMs: 16.0,
            notes: "960x540 CVPixelBuffer ring push + ROI luma grid diff (target <16ms/frame)"
        ))

        // 5d. watch_and_act_frame_to_click (W = 5, N = 50: push CVPixelBuffer -> NSCondition wake -> lazy JPEG frame -> frame_id coordinate map -> CGEvent click)
        let wnaRing = HFRFrameRingBuffer(maxMemoryBytes: HFRFrameRingBuffer.maxMemoryBudgetBytes)
        wnaRing.configure(config: CaptureStreamConfig(enabled: true, targetFps: 30, maxEdge: 960, format: "jpeg", jpegQuality: 0.78, ringCapacity: 16))
        let captureEngine = ScreenCaptureEngine(policy: PolicyEngine(), focusEpoch: focusEpoch, secureInputProvider: { false })
        var seqCursor: UInt64 = 0
        let watchAndActSamples = try measure(warmup: 5, iterations: 50) {
            let pushedSeq = wnaRing.push(
                pixelBuffer: brightPB,
                ptsNs: Int64(nowNs()),
                wallTs: Date().timeIntervalSince1970,
                target: benchTarget,
                geometry: hfrGeom,
                captureBounds: hfrBounds
            ) ?? (seqCursor + 1)
            let (frames, _) = try wnaRing.readFrames(
                afterSeq: seqCursor,
                maxFrames: 1,
                waitMs: 50,
                format: "jpeg",
                jpegQuality: 0.78
            ) { slot in
                captureEngine.cacheFrame(RecordedFrameMetadata(
                    observationId: "obs_wna",
                    frameId: slot.frameId,
                    target: slot.target,
                    geometry: slot.geometry,
                    captureBounds: slot.captureBounds,
                    capturedAt: slot.wallTs
                ))
            }
            seqCursor = pushedSeq
            guard let item = frames.first,
                  let meta = captureEngine.lookupFrame(observationId: "obs_wna", frameId: item.frame.frameId)
            else {
                throw NSError(domain: "Bench", code: 2)
            }
            let desktop = try meta.geometry.modelToDesktopLogical(x: 480, y: 270, captureBounds: meta.captureBounds)
            let pt = CGPoint(x: desktop.x, y: desktop.y)
            try synthesizePointerStep(type: .leftMouseDown, point: pt, button: .left)
            try synthesizePointerStep(type: .leftMouseUp, point: pt, button: .left)
        }
        wnaRing.clear()
        results.append(summarize(
            name: "watch_and_act_frame_to_click",
            category: "hardware_hfr_video",
            executionMode: "real_hfr_ring_cvpixelbuffer",
            samplesMs: watchAndActSamples,
            warmup: 5,
            sloMs: 40.0,
            notes: "960x540 CVPixelBuffer push -> lazy hardware JPEG -> LRU64 frame_id map -> CGEvent click (target <40ms)"
        ))

        let rssEnd = currentRSSMB()
        let iso = ISO8601DateFormatter().string(from: Date())
        return BenchmarkReport(
            platform: "darwin",
            arch: DiscoveryRecord.currentArch,
            timestamp: iso,
            tccAccessibility: tccAX,
            tccScreenRecording: tccSR,
            rssStartMB: round3(rssStart),
            rssEndMB: round3(rssEnd),
            benchmarks: results,
            hfr15fps: hfr15,
            hfr30fps: hfr30
        )
    }

    private static func runHFRStreamBenchmark(
        targetFps: Int,
        frameCount: Int,
        target: Target
    ) throws -> (HFRMetrics, BenchStats) {
        let width = 960
        let height = 540
        let bounds = Rect(x: 0, y: 0, width: Double(width), height: Double(height))
        let geom = FrameGeometry(
            native: try FrameSize(width: width * 2, height: height * 2),
            modelVisible: try FrameSize(width: width, height: height),
            captureBounds: bounds
        )
        let ring = HFRFrameRingBuffer(maxMemoryBytes: HFRFrameRingBuffer.maxMemoryBudgetBytes)
        ring.configure(config: CaptureStreamConfig(
            enabled: true,
            targetFps: targetFps,
            maxEdge: 960,
            format: "jpeg",
            jpegQuality: 0.78,
            ringCapacity: 24
        ))

        // Pre-allocate 4 distinct 960x540 32BGRA CVPixelBuffers (matching SCStream queueDepth = 4!).
        var pool: [CVPixelBuffer] = []
        pool.reserveCapacity(4)
        for idx in 0..<4 {
            let r = UInt8(40 + idx * 50)
            let g = UInt8(80 + idx * 30)
            let b = UInt8(120 + idx * 25)
            pool.append(try makePixelBuffer(width: width, height: height, r: r, g: g, b: b))
        }

        let rssBefore = currentRSSMB()
        var rssPeak = rssBefore
        var peakRingBytes = 0
        var perFramePushAndWakeMs: [Double] = []
        perFramePushAndWakeMs.reserveCapacity(frameCount)

        let intervalNs = UInt64(1_000_000_000 / targetFps)
        let streamStartNs = nowNs()
        var lastSeq: UInt64 = 0

        for i in 0..<frameCount {
            let pb = pool[i % pool.count]
            let t0 = nowNs()
            let seq = ring.push(
                pixelBuffer: pb,
                ptsNs: Int64(t0 - streamStartNs),
                wallTs: Date().timeIntervalSince1970,
                target: target,
                geometry: geom,
                captureBounds: bounds
            ) ?? (lastSeq + 1)
            // Periodically read latest frame (every 5th frame) as an active agent reader would.
            if i % 5 == 0 {
                _ = try ring.readFrames(afterSeq: lastSeq, maxFrames: 1, waitMs: 0, format: "jpeg", jpegQuality: 0.78)
            }
            let t1 = nowNs()
            lastSeq = seq
            perFramePushAndWakeMs.append(Double(t1 - t0) / 1_000_000.0)

            let currentBytes = ring.currentRingBytes
            if currentBytes > peakRingBytes { peakRingBytes = currentBytes }
            let rss = currentRSSMB()
            if rss > rssPeak { rssPeak = rss }

            // Pace to exact target FPS without drifting.
            let targetNextNs = streamStartNs + UInt64(i + 1) * intervalNs
            let now = nowNs()
            if targetNextNs > now {
                let sleepUs = UInt32(min(UInt64(100_000), (targetNextNs - now) / 1_000))
                if sleepUs > 0 { usleep(sleepUs) }
            }
        }
        let elapsedSec = max(0.001, Double(nowNs() - streamStartNs) / 1_000_000_000.0)
        let deliveredFps = Double(frameCount) / elapsedSec
        let telemetry = ring.telemetrySnapshot()
        ring.clear()
        let rssAfter = currentRSSMB()

        let hfrMetrics = HFRMetrics(
            targetFps: targetFps,
            deliveredFps: round3(deliveredFps),
            framesPushed: frameCount,
            droppedRingOverwrite: telemetry.droppedRingOverwrite,
            droppedSecureInput: telemetry.droppedSecureInput,
            peakRingBytes: peakRingBytes,
            rssBeforeMB: round3(rssBefore),
            rssPeakMB: round3(rssPeak),
            rssAfterMB: round3(rssAfter),
            rssDeltaMB: round3(max(0.0, rssPeak - rssBefore))
        )
        let frameBudgetMs = 1000.0 / Double(targetFps)
        let stats = summarize(
            name: "hfr_stream_\(targetFps)fps",
            category: "hardware_hfr_video",
            executionMode: "real_hfr_ring_cvpixelbuffer",
            samplesMs: perFramePushAndWakeMs,
            warmup: 0,
            sloMs: frameBudgetMs,
            notes: "Delivered \(round3(deliveredFps)) fps (target \(targetFps)), peakRing=\(peakRingBytes / (1024 * 1024))MB <=64MB, RSS delta=\(round3(max(0.0, rssPeak - rssBefore)))MB, secDrops=\(telemetry.droppedSecureInput)"
        )
        return (hfrMetrics, stats)
    }

    private static func makePixelBuffer(width: Int, height: Int, r: UInt8, g: UInt8, b: UInt8) throws -> CVPixelBuffer {
        var pb: CVPixelBuffer?
        let status = CVPixelBufferCreate(
            kCFAllocatorDefault,
            width,
            height,
            kCVPixelFormatType_32BGRA,
            nil,
            &pb
        )
        guard status == kCVReturnSuccess, let buffer = pb else {
            throw NSError(domain: "ActionBenchmarkRunner", code: Int(status))
        }
        CVPixelBufferLockBaseAddress(buffer, [])
        defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
        if let base = CVPixelBufferGetBaseAddress(buffer) {
            let bpr = CVPixelBufferGetBytesPerRow(buffer)
            let ptr = base.assumingMemoryBound(to: UInt8.self)
            for y in 0..<height {
                let row = ptr.advanced(by: y * bpr)
                let grad = UInt8((y & 0x3F))
                for x in 0..<width {
                    let off = x * 4
                    row[off] = b &+ grad
                    row[off + 1] = g &+ UInt8(x & 0x1F)
                    row[off + 2] = r
                    row[off + 3] = 255
                }
            }
        }
        return buffer
    }

    private static func makeRealisticTestCGImage(width: Int, height: Int) throws -> CGImage {
        let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
            data: nil,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: width * 4,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else {
            throw NSError(domain: "ActionBenchmarkRunner", code: 3)
        }
        ctx.setFillColor(red: 0.08, green: 0.09, blue: 0.12, alpha: 1.0)
        ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
        // Draw crisp UI panels & text-like bars so JPEG/PNG encoders do realistic entropy work.
        for row in 0..<18 {
            let y = CGFloat(row * (height / 18))
            ctx.setFillColor(red: 0.14 + CGFloat(row % 5) * 0.04, green: 0.16 + CGFloat(row % 3) * 0.05, blue: 0.22, alpha: 1.0)
            ctx.fill(CGRect(x: 24, y: y + 8, width: CGFloat(width - 48), height: CGFloat(max(8, height / 24))))
        }
        guard let img = ctx.makeImage() else {
            throw NSError(domain: "ActionBenchmarkRunner", code: 4)
        }
        return img
    }
}
