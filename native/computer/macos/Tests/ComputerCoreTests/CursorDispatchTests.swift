import CoreGraphics
import Foundation
import Testing
@testable import ComputerCore

struct CursorDispatchTests {
    @Test("Intent is canonical UTF-8 base64, limited by scalars, without controls or bidi overrides")
    func headerSafety() {
        func decode(_ encoded: String?, path: String = "/act") -> String? {
            CursorIntentHeader.decode(encoded, path: path, params: .object([:]))
        }
        func header(_ value: String) -> String { Data(value.utf8).base64EncodedString() }
        let longest = String(repeating: "\u{10400}", count: 80)
        #expect(decode(header(longest)) == longest)
        #expect(decode(header(" Checking results  ")) == "Checking results")
        for malformed in [nil, "", " ", "AA?=", "YQ", "YR==", "/w==", "YQ==,Yg=="] as [String?] {
            #expect(decode(malformed) == nil)
        }
        for bad in ["  ", "\u{0000}", "a\tb", "a\nb", "a\rb", "\u{0085}", "\u{2028}", "\u{2029}",
                    "a\u{061C}b", "a\u{202E}b", "a\u{200F}b", "a\u{2067}b", longest + "a",
                    String(repeating: "e\u{0301}", count: 41)] {
            #expect(decode(header(bad)) == nil)
        }
        for route in ["/apps", "/status", "/lease", "/permissions/guide", "/cursor/state"] {
            #expect(decode(header("Public intent"), path: route) == nil)
        }
        // `/lease` accepts intent strictly for `operation == "acquire"` + `mode == "input"`.
        #expect(CursorIntentHeader.decode(
            header("Opening Steam"),
            path: "/lease",
            params: .object(["operation": .string("acquire"), "mode": .string("input")])
        ) == "Opening Steam")
        for disallowed: [String: JSONValue] in [
            ["operation": .string("acquire"), "mode": .string("background")],
            ["operation": .string("acquire"), "mode": .string("stream")],
            ["operation": .string("renew")],
            ["operation": .string("release")],
        ] {
            #expect(CursorIntentHeader.decode(header("Opening Steam"), path: "/lease", params: .object(disallowed)) == nil)
        }
    }

    @Test("Visible geometry must match the target PID, exact window, z-order and display")
    func targetOwnership() throws {
        let rect = CGRect(x: -900, y: -500, width: 800, height: 480)
        let point = CGPoint(x: -750, y: -333)
        let app = CursorWindow(pid: 22, id: "3", bounds: rect)
        let cover = CGRect(x: -760, y: -340, width: 30, height: 22)
        func anchor(_ stack: [CursorWindow], front: Int32? = 22, windowID: String? = "3",
                    bounds: CGRect? = nil, hotspot: CGPoint? = nil, displayed: Bool = true) -> CursorAnchor? {
            CursorAnchor.resolve(pid: 22, frontmostPID: front, windowID: windowID, windowBounds: bounds,
                                 point: hotspot, windows: stack, onDisplay: { _ in displayed })
        }
        let hit = try #require(anchor([app], bounds: rect, hotspot: point))
        #expect(hit.point == point)
        #expect(anchor([app])?.point == CGPoint(x: rect.midX, y: rect.midY))
        let adjacent = CursorWindow(pid: 22, id: "6", bounds: rect.offsetBy(dx: 800, dy: 0))
        #expect(anchor([adjacent, app], windowID: nil, hotspot: point) == hit)
        #expect(anchor([app], front: 17, hotspot: point) == nil)
        #expect(anchor([app], front: nil, hotspot: point) == nil)
        #expect(anchor([app], windowID: "4", hotspot: point) == nil)
        #expect(anchor([app], bounds: rect.offsetBy(dx: 15, dy: 8), hotspot: point) == nil)
        #expect(anchor([app], hotspot: .zero) == nil)
        #expect(anchor([app], hotspot: CGPoint(x: CGFloat.nan, y: 0)) == nil)
        #expect(anchor([app], hotspot: point, displayed: false) == nil)
        #expect(anchor([], hotspot: point) == nil)
        for obstacle in [CursorWindow(pid: 17, id: "1", bounds: cover),
                         CursorWindow(pid: 22, id: "2", bounds: cover),
                         CursorWindow(pid: 13, id: "6", bounds: cover, layer: 24)] {
            #expect(anchor([obstacle, app], bounds: rect, hotspot: point) == nil)
            #expect(anchor([app, obstacle], bounds: rect, hotspot: point) == hit)
        }
        // Same coordinates, different window after a tab closes: not the same anchor.
        let replacement = CursorWindow(pid: 22, id: "5", bounds: rect)
        #expect(anchor([replacement], windowID: nil, hotspot: point) != hit)
    }

    @Test("Every native action maps to a specific harmless receipt, never its payload")
    func actionCopy() {
        let value = "synthetic-private-value"
        let cases: [(ComputerAction, CursorMode, String)] = [
            (.click(observationId: value, frameId: value, x: 10, y: 20, button: .left, modifiers: []), .click, "click"),
            (.doubleClick(observationId: value, frameId: value, x: 10, y: 20, button: .left, modifiers: []), .doubleClick, "double_click"),
            (.scroll(observationId: value, frameId: value, x: 10, y: 20, deltaX: 0, deltaY: -1, modifiers: []), .scroll, "scroll"),
            (.drag(observationId: value, frameId: value, startX: 10, startY: 20, endX: 31, endY: 24, button: .left, durationMs: 100, modifiers: []), .dragOpen, "drag"),
            (.type(observationId: value, text: value), .typing, "type"),
            (.key(observationId: value, keys: [value]), .typing, "key"),
            (.pasteText(observationId: value, text: value, keys: [value], clipboardPolicy: "overwrite"), .typing, "paste"),
            (.wait(observationId: value, durationMs: 50), .thinking, "wait"),
            (.waitUntil(observationId: value, until: .windowTitle, match: value, timeoutMs: 10), .thinking, "wait"),
            (.axAction(observationId: value, ref: value, axOp: .press, value: nil), .click, "press"),
            (.axAction(observationId: value, ref: value, axOp: .showMenu, value: nil), .click, "show_menu"),
            (.axAction(observationId: value, ref: value, axOp: .focus, value: nil), .pointer, "focus_element"),
            (.axAction(observationId: value, ref: value, axOp: .raise, value: nil), .pointer, "raise"),
            (.axAction(observationId: value, ref: value, axOp: .setValue, value: value), .typing, "set_value"),
        ]
        for (action, mode, key) in cases {
            let feedback = CursorFeedback(action)
            #expect(feedback.mode == mode)
            #expect(feedback.labelKey == "cursor.\(key)")
        }
    }

    @Test("Batch pacing credits elapsed time, leaves lease room, and never delays the last receipt")
    func batchPacing() {
        let action = ComputerAction.key(observationId: "synthetic", keys: ["tab"])
        let wait = ComputerAction.wait(observationId: "synthetic", durationMs: 1200)
        #expect(CursorFeedback.batchPause(elapsed: 0, leaseRemaining: 30, remaining: [action]) == 0.06)
        #expect(abs(CursorFeedback.batchPause(elapsed: 0.02, leaseRemaining: 5, remaining: [action]) - 0.04) < 1e-9)
        #expect(CursorFeedback.batchPause(elapsed: 1.2, leaseRemaining: 5, remaining: [action]) == 0)
        #expect(CursorFeedback.batchPause(elapsed: 0, leaseRemaining: 1, remaining: [wait, action]) == 0)
        #expect(CursorFeedback.batchPause(elapsed: 0, leaseRemaining: 10, remaining: []) == 0)
        let many = Array(repeating: action, count: ComputerProtocol.maxBatchSize)
        #expect(CursorFeedback.batchPause(elapsed: 0, leaseRemaining: 5, remaining: many[...]) * Double(many.count) < 5)
    }

    @Test("Passive HID covers capture, delayed handoff, steady read and stale cancellation")
    func readTakeover() throws {
        let gate = CursorOverlayStateGate()
        let context = AuthenticatedRequestContext(requestId: "read", invocationSource: .agentTool,
            sessionId: "s1", turnId: nil, workerId: nil, leaseId: nil, hasValidControlKey: false)
        let ticket = CursorReadTicket(context: context, epoch: 1, generation: gate.generation, started: 10)
        let since = try #require(ticket.passiveSince)
        // +50 ms capture, +1.5 s deferred handoff and +2.7 s static Reduce Motion playback.
        for now in [10.05, 11.50, 12.70] {
            // Passive physical mouse movement must NOT cancel a reading cue under the non-hijacking dual cursor.
            let passiveMoveIdle = CursorVisualTail.idleDuration { $0 == .mouseMoved ? now - 10.02 : 100 }
            #expect(!CursorVisualTail.interrupted(since: since, at: now, idle: passiveMoveIdle))
            for event in [CGEventType.leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel, .keyDown, .leftMouseDragged] {
                let idle = CursorVisualTail.idleDuration { $0 == event ? now - 10.02 : 100 }
                #expect(CursorVisualTail.interrupted(since: since, at: now, idle: idle))
            }
            #expect(!CursorVisualTail.interrupted(since: since, at: now, idle: now - 9.9))
        }
        let read = try #require(gate.beginPresentation(mode: .thinking, cgPoint: .zero, label: "Reading",
                                                      expectedGeneration: ticket.generation))
        #expect(gate.interrupt(ifCurrent: read.generation))
        #expect(!gate.snapshot.visible && gate.lastPoint == nil && gate.snapshot.label == nil)
        #expect(gate.beginPresentation(mode: .thinking, cgPoint: .zero, label: "Late",
                                       expectedGeneration: ticket.generation) == nil)
        _ = gate.beginPresentation(mode: .pointer, cgPoint: .zero, label: "New action")
        #expect(!gate.interrupt(ifCurrent: read.generation) && gate.snapshot.visible)
    }

    @Test("A read may be lease-free but never supersede another active lease")
    func readingOwnership() throws {
        let manager = LeaseManager()
        let lease = try manager.acquire(sessionId: "s1", turnId: nil, workerId: nil, mode: .input,
                                        target: Target(appId: "example.fixture"), ttlSeconds: nil)
        defer { _ = try? manager.release(leaseId: lease.leaseId, sessionId: "s1") }
        func read(_ session: String, _ id: String?) -> CursorReadTicket {
            let context = AuthenticatedRequestContext(requestId: "read", invocationSource: .agentTool,
                sessionId: session, turnId: nil, workerId: nil, leaseId: id, hasValidControlKey: false)
            return CursorReadTicket(context: context, epoch: 2, generation: 3)
        }
        let first = read("s1", nil)
        #expect(first.passiveSince != nil && read("s1", lease.leaseId).passiveSince == nil)
        #expect(first.permits(active: nil))
        #expect(first.isCurrent(epoch: 2, generation: 3))
        #expect(!first.isCurrent(epoch: 3, generation: 3)) // newer read, including denied reads
        #expect(!first.isCurrent(epoch: 2, generation: 4)) // newer action, force hide or release
        #expect(!read("s1", nil).permits(active: lease))
        #expect(read("s1", lease.leaseId).permits(active: lease))
        #expect(!read("s2", lease.leaseId).permits(active: lease))
        #expect(!read("s1", "other").permits(active: lease))
        #expect(!read("s1", lease.leaseId).permits(active: nil))
    }

    @Test("Scoped copy fits translated order and never splits an app-name grapheme or drops the intent")
    func scopedIntent() {
        let intent = "Reading window"
        let cluster = "\u{1F469}\u{200D}\u{1F4BB}"
        func fit(_ name: String, _ slots: Int) -> String {
            CursorFeedback.appScopedIntent(name: name, intent: intent, compose: { "\($1) / \($0)" },
                                             fits: { $0.count <= intent.count + 3 + slots })
        }
        #expect(fit("Short", 5) == "Reading window / Short")
        #expect(fit("A\(cluster)VeryLongName", 3) == "Reading window / A\(cluster)…")
        #expect(fit("Overlong application name", 2) == intent)
        #expect(fit("Overlong application name", 0) == intent)
    }

    @Test("Display capture excludes the cursor host in both signed and unbundled builds")
    func excludesHost() {
        #expect(CursorFeedback.isHostApplication(pid: 12, bundleID: "", ownPID: 12))
        #expect(CursorFeedback.isHostApplication(pid: 34, bundleID: ComputerProtocol.bundleID, ownPID: 12))
        #expect(!CursorFeedback.isHostApplication(pid: 34, bundleID: "example.fixture", ownPID: 12))
    }
}
