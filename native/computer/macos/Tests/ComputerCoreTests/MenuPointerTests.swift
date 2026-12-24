import AppKit
import os
import Testing
@testable import ComputerCore
@testable import LocalOperatorComputer

@Suite("Visible foreground application menu observation and click")
struct MenuPointerTests {
    private let target = Target(appId: "test.example.Browser", windowId: "42")

    @Test("Ordinary AX window/web controls with role AXMenuItem cannot forge menu pointer authority")
    func rejectsUnboundMenus() throws {
        let observations = AXDiffEngine()
        for (idx, role) in ["AXButton", "AXWebArea", "AXMenuItem", "AXMenuBarItem"].enumerated() {
            let obsId = "obs_forged_\(idx)"
            let raw = RawAXNode(
                identityKey: "0", parentIdentityKey: nil, index: 0, role: role,
                name: "Bookmarks", value: nil, enabled: true, focused: false,
                bounds: Rect(x: 0, y: 0, width: 99, height: 21), actions: [AXOperation.press.rawValue]
            )
            let ordinary = AXControl(
                element: AXUIElementCreateApplication(12345), role: role, subrole: nil,
                title: "Bookmarks", description: nil, identifier: nil, placeholder: nil
            )
            let (tree, _) = observations.buildTree(
                target: target, observationId: obsId, rawNodes: [raw],
                requestedDiff: false, baseObservationId: nil, controls: ["0": ordinary]
            )
            let ref = try #require(tree.nodes.first?.ref)
            #expect(observations.menuControl(target: target, observationId: obsId, ref: ref) == nil)
        }
    }

    // Offscreen AppKit menu model. Nothing becomes NSApp.mainMenu and no live OS
    // process is queried. Mocks only the AX/Quartz boundary.
    @MainActor
    private final class Client {
        let file = NSMenuItem(title: "Bookmarks", action: nil, keyEquivalent: "")
        let menu = NSMenu(title: "Bookmarks")
        let window = CursorWindow(pid: 55, id: "42", bounds: CGRect(x: 60, y: 100, width: 640, height: 400))
        let bar = CursorWindow(
            pid: 99, id: "77", bounds: CGRect(x: 0, y: 0, width: 900, height: 24),
            layer: Int(CGWindowLevelForKey(.mainMenuWindow)), ownerName: "Window Server"
        )
        let popup = CursorWindow(
            pid: 55, id: "78", bounds: CGRect(x: 120, y: 24, width: 320, height: 350),
            layer: Int(CGWindowLevelForKey(.popUpMenuWindow))
        )
        let ids = (0..<24).map { AXUIElementCreateApplication(pid_t(93000 + $0)) }
        var open = false
        var hovered = false
        var owner: pid_t = 55
        var hit = true
        var secure = false
        var front: pid_t? = 55
        var focused: String? = "42"
        var title: String? = "Workspace"
        var windowCGTitle: String? = nil
        var policy = PolicyEngine()
        var obscured = false
        var hasWindow = true
        var app = "test.example.Browser"

        init() {
            menu.autoenablesItems = false
            file.submenu = menu
            for label in [
                "Export Bookmarks…",
                "System Settings…",
                "Hidden",
                "Disabled",
                "https://example.test/docs",
                "file:///tmp/demo.html",
                "chrome://bookmarks",
                "Passwords…",
                "Secure",
                "Bookmark With URL",
                "Control\u{0007}Title",
            ] {
                menu.addItem(withTitle: label, action: nil, keyEquivalent: "")
            }
            menu.items[2].isHidden = true
            menu.items[3].isEnabled = false
        }

        var liveWindow: CursorWindow {
            CursorWindow(pid: 55, id: "42", bounds: window.bounds, title: windowCGTitle)
        }

        var stack: [CursorWindow] {
            (obscured ? [CursorWindow(pid: 72, id: "81", bounds: popup.bounds, layer: 1000)] : [])
                + (open ? [popup] : []) + [bar] + (hasWindow ? [liveWindow] : [])
        }

        func surface() -> ApplicationMenu {
            let barRect = Rect(x: 120, y: 0, width: 80, height: 24)
            return ApplicationMenu(
                target: Target(appId: app, windowId: "42"),
                policy: policy,
                pid: 55,
                frontmost: front,
                focusedWindow: focused,
                title: title,
                secure: secure,
                windows: stack,
                displays: [CGRect(x: 0, y: 0, width: 900, height: 800)],
                bar: ids[0],
                read: { [self] element in
                    guard let i = ids.firstIndex(where: { CFEqual($0, element) }) else { return nil }
                    switch i {
                    case 0: return .init(pid: 55, role: kAXMenuBarRole, children: Array(ids[1...3]))
                    case 1: return .init(pid: 55, role: kAXMenuBarItemRole, title: "Apple", enabled: true, bounds: barRect)
                    case 2: return .init(pid: 55, role: kAXMenuBarItemRole, title: file.title, enabled: true,
                                         selected: open, bounds: barRect, children: [ids[4]])
                    case 3: return .init(pid: 55, role: kAXMenuBarItemRole, subrole: "AXMenuExtra", title: "Status",
                                         enabled: true, bounds: barRect)
                    case 4: return .init(pid: 55, role: kAXMenuRole, children: Array(ids[5..<(5 + menu.items.count)]))
                    default:
                        let itemIdx = i - 5
                        let item = menu.items[itemIdx]
                        return .init(
                            pid: owner,
                            role: kAXMenuItemRole,
                            subrole: itemIdx == 8 ? "AXSecureTextField" : nil,
                            title: item.title,
                            enabled: item.isEnabled,
                            hidden: item.isHidden,
                            selected: hovered && itemIdx == 0,
                            bounds: Rect(x: 120, y: Double(24 + 24 * itemIdx), width: 320, height: 24)
                        )
                    }
                },
                hitTest: { [self] point in
                    guard hit else { return nil }
                    if point.y < 24 { return ids[2] }
                    let idx = Int((point.y - 24) / 24)
                    guard open, idx >= 0, idx < menu.items.count else { return nil }
                    return ids[5 + idx]
                }
            )
        }
    }

    @MainActor @Test("Visible menus expose actions:['press'], permit bookmarks/URLs/System Settings titles, and exclude closed/hidden/disabled/secure/control-char items")
    func unrestrictedVisibleMenus() throws {
        let client = Client()
        // Closed submenu (`selected == false`) never leaks retained rows.
        #expect(client.surface().rows(maxDepth: 8).map(\.node.name) == ["Bookmarks"])

        client.open = true
        let visible = client.surface().rows(maxDepth: 8)
        let names = visible.compactMap(\.node.name)
        // Bookmarks with URLs (`hasURL == true`), URL titles (`https://`, `file://`, `chrome://`),
        // `"System Settings…"` and `"Passwords…"` menu items ARE ALL PERMITTED!
        #expect(names == [
            "Bookmarks",
            "Export Bookmarks…",
            "System Settings…",
            "https://example.test/docs",
            "file:///tmp/demo.html",
            "chrome://bookmarks",
            "Passwords…",
            "Bookmark With URL",
        ])
        // Hidden, Disabled, AXSecureTextField subrole, AXMenuExtra, Apple index 0, and control-char title excluded.
        #expect(!names.contains("Apple"))
        #expect(!names.contains("Status"))
        #expect(!names.contains("Hidden"))
        #expect(!names.contains("Disabled"))
        #expect(!names.contains("Secure"))
        #expect(!names.contains("Control\u{0007}Title"))
        // Uses standard `press` action — zero new protocol verbs!
        #expect(visible.allSatisfy { $0.node.enabled && !$0.node.redacted && $0.node.actions == [AXOperation.press.rawValue] })
        #expect(client.surface().rows(maxDepth: 1).count == 1)

        let control = try #require(visible.first { $0.node.name == "Export Bookmarks…" }?.control)
        let anchor = try #require(control.menu?.anchor)
        #expect(anchor.point == CGPoint(x: 280, y: 36))
        #expect(anchor.window == client.liveWindow && anchor.menuSurface == client.popup)
        #expect(CursorMount(scope: .desktop, target: target, anchor: anchor, point: anchor.point) == .desktopPoint(anchor))

        // Hover highlight still resolves identical control; mutating title/owner/occlusion/hit invalidates.
        client.hovered = true
        #expect(client.surface().resolve(control) == anchor)
        #expect(client.surface().rows(maxDepth: 8).first { $0.control == control }?.node.focused == true)
        client.menu.items[0].title = "Changed"
        #expect(client.surface().resolve(control) == nil)
        client.menu.items[0].title = "Export Bookmarks…"
        client.owner = 72
        #expect(client.surface().resolve(control) == nil)
        client.owner = 55
        client.obscured = true
        #expect(client.surface().resolve(control) == nil)
        client.obscured = false
        client.hit = false
        #expect(client.surface().rows(maxDepth: 8).isEmpty)
        client.hit = true
        client.open = false
        #expect(client.surface().resolve(control) == nil)
        #expect(!ApplicationMenu.visible(anchor, frontmost: 55, windows: client.stack))
    }

    @MainActor @Test("Foreground desktop input permits menu ax_action(press); background & app-scoped leases return retryable menu_requires_foreground_input; stale/truncated refs fail with stale_ref")
    func publishedAuthorityAndScopeEnforcement() throws {
        let client = Client()
        client.open = true
        let manager = LeaseManager()
        let observations = AXDiffEngine()
        func publish(_ id: String, budget: Int? = nil) -> AXTree {
            let rows = client.surface().rows(maxDepth: 8)
            return observations.buildTree(
                target: target, observationId: id, rawNodes: rows.map(\.node),
                requestedDiff: false, baseObservationId: nil, lineBudget: budget,
                controls: Dictionary(uniqueKeysWithValues: rows.map { ($0.node.identityKey, $0.control) })
            ).tree
        }
        let tree = publish("obs_menu")
        let ref = try #require(tree.nodes.first { $0.name == "Export Bookmarks…" }?.ref)
        let press = ComputerAction.axAction(observationId: "obs_menu", ref: ref, axOp: .press, value: nil)

        // Background lease -> retryable menu_requires_foreground_input without stealing focus.
        let bgLease = try manager.acquire(
            sessionId: "s", turnId: nil, workerId: nil, mode: .background,
            target: target, ttlSeconds: nil, cursorScope: .desktop, backgroundPID: 55
        )
        do {
            try bgLease.validateActions([press], observations: observations)
            Issue.record("Expected menu_requires_foreground_input for background lease")
        } catch let err as ComputerAPIError {
            #expect(err.code == "menu_requires_foreground_input")
            #expect(err.retryable == true)
        }
        _ = try manager.release(leaseId: bgLease.leaseId, sessionId: "s")

        // App-scoped input lease -> retryable menu_requires_foreground_input.
        let appLease = try manager.acquire(
            sessionId: "s", turnId: nil, workerId: nil, mode: .input,
            target: target, ttlSeconds: nil, cursorScope: .app
        )
        do {
            try appLease.validateActions([press], observations: observations)
            Issue.record("Expected menu_requires_foreground_input for app-scoped input lease")
        } catch let err as ComputerAPIError {
            #expect(err.code == "menu_requires_foreground_input")
            #expect(err.retryable == true)
        }
        _ = try manager.release(leaseId: appLease.leaseId, sessionId: "s")

        // Desktop-scoped foreground input lease -> allows `.press` with nil value, rejects other ops.
        let fgLease = try manager.acquire(
            sessionId: "s", turnId: nil, workerId: nil, mode: .input,
            target: target, ttlSeconds: nil, cursorScope: .desktop
        )
        defer { _ = try? manager.release(leaseId: fgLease.leaseId, sessionId: "s") }
        for op in [AXOperation.showMenu, .setValue, .raise, .focus] {
            let bad = ComputerAction.axAction(observationId: "obs_menu", ref: ref, axOp: op, value: "x")
            #expect(throws: ComputerAPIError.self) { try fgLease.validateActions([bad], observations: observations) }
        }
        try fgLease.validateActions([press], observations: observations)

        // Line-budgeted-away item fails cleanly with 409 stale_ref.
        _ = publish("obs_truncated", budget: 1)
        do {
            try fgLease.validateActions([press], observations: observations)
            Issue.record("Expected stale_ref when observation is superseded")
        } catch let err as ComputerAPIError {
            #expect(err.code == "stale_ref")
        }
        #expect(observations.menuControl(target: target, observationId: "obs_truncated", ref: ref) == nil)

        // Closing and reopening retires the prior ref monotonically.
        client.open = false
        _ = publish("obs_closed")
        client.open = true
        #expect(publish("obs_reopened").nodes.allSatisfy { $0.ref != ref })
    }

    @MainActor @Test("Real tagged CGEvents: movement, hover, re-hit, balanced click, no post after stop or menu change")
    func mouseEvents() async throws {
        let client = Client()
        client.open = true
        let control = try #require(client.surface().rows(maxDepth: 8).first { $0.node.name == "Export Bookmarks…" }?.control)
        let anchor = try #require(control.menu?.anchor)
        let manager = LeaseManager()
        for scenario in ["success", "dismissed", "blocked", "changedOwner", "yield", "unfocused", "secure"] {
            let lease = try manager.acquire(
                sessionId: "s", turnId: nil, workerId: nil, mode: .input,
                target: target, ttlSeconds: nil, cursorScope: .desktop
            )
            defer { _ = try? manager.release(leaseId: lease.leaseId, sessionId: "s") }
            client.open = true
            client.owner = 55
            client.front = 55
            client.secure = false
            client.policy = PolicyEngine()
            var sent: [CGEventType] = []
            var hovered: [CGPoint] = []
            do {
                let clicked = try await InputEngine.pressMenu(
                    lease: lease,
                    manager: manager,
                    resolve: {
                        guard let live = client.surface().resolve(control) else {
                            throw ComputerAPIError(httpStatus: 409, code: "stale_ref", message: "stale", retryable: true)
                        }
                        return live
                    },
                    hover: { moved in
                        hovered.append(moved.point)
                        switch scenario {
                        case "dismissed": client.open = false
                        case "blocked": client.policy = PolicyEngine(userConfig: .init(blockedApps: [client.app]))
                        case "changedOwner": client.owner = 56
                        case "yield": manager.interruptByUser()
                        case "unfocused": client.front = nil
                        case "secure": client.secure = true
                        default: client.hovered = true
                        }
                    },
                    post: { event in
                        #expect(event.location == anchor.point)
                        #expect(event.getIntegerValueField(.eventSourceUserData) == PhysicalInputMonitor.syntheticEventTag)
                        sent.append(event.type)
                    }
                )
                #expect(scenario == "success" && clicked == anchor)
            } catch let failure as ComputerAPIError {
                #expect(scenario != "success" && failure.code == "stale_ref")
            } catch LeaseError.userInterrupted {
                #expect(scenario == "yield")
            }
            #expect(hovered == [anchor.point])
            #expect(sent == (scenario == "success" ? [.mouseMoved, .leftMouseDown, .leftMouseUp] : [.mouseMoved]))
        }
    }

    @MainActor @Test("PolicyEngine enforces real security boundaries while permitting ordinary System Settings panes and non-denied OS apps")
    func policyDrivenBoundaries() {
        let c = Client()
        c.open = true
        func denied() { #expect(c.surface().rows(maxDepth: 8).isEmpty) }
        func allowed() { #expect(!c.surface().rows(maxDepth: 8).isEmpty) }

        // Unfocused, mismatched window, missing window, secure input -> denied
        c.front = 56; denied(); c.front = 55
        c.focused = "43"; denied(); c.focused = "42"
        c.hasWindow = false; denied(); c.hasWindow = true
        c.secure = true; denied(); c.secure = false

        // Hard-denied OS security agents -> denied
        for id in [
            "com.apple.SecurityAgent",
            "com.apple.LocalAuthenticationRemoteService",
            "com.apple.UserNotificationCenter",
        ] {
            c.app = id
            denied()
        }

        // System Settings menu surface fails closed: the menu check has no verified pane
        // identifier, so localized/empty titles never allow it. Sensitive or unverified
        // panes are denied in observation/input; positively identified ordinary panes are
        // covered by PolicyEngine's identifier tests.
        c.app = "com.apple.SystemSettings"
        c.title = nil
        c.windowCGTitle = nil
        denied()
        for paneTitle in ["Privacy & Security", "Touch ID & Password", "Passwords", "FileVault"] {
            c.title = paneTitle
            denied()
        }
        c.title = "Appearance"
        c.windowCGTitle = nil
        denied()

        // Non-denied OS apps are NOT hardcoded-blocked
        c.title = "Control Center"
        for osApp in ["com.apple.controlcenter", "com.apple.systemuiserver", "com.apple.dock"] {
            c.app = osApp
            allowed()
        }

        // User-blocked app -> denied
        c.app = target.appId
        c.title = "Workspace"
        c.policy = PolicyEngine(userConfig: UserPolicyConfig(blockedApps: [target.appId]))
        denied()
    }

    @Test("R4: Only top-level AXApplication fallback depth-1 AXMenuBar is skipped; nested WAI-ARIA menubars stay intact")
    func systemMenuBarPruningPreservesNestedWebAreaMenubars() {
        // App-root fallback (no window found) skips macOS retained system menu bar at depth 1.
        #expect(AccessibilityEngine.shouldSkipSystemMenuBarNode(role: kAXMenuBarRole, depth: 1, isApplicationRoot: true) == true)
        #expect(AccessibilityEngine.shouldSkipSystemMenuBarNode(role: kAXMenuBarItemRole, depth: 1, isApplicationRoot: true) == true)
        // Non-menubar children of AXApplication (e.g., AXWindow) are never skipped.
        #expect(AccessibilityEngine.shouldSkipSystemMenuBarNode(role: kAXWindowRole, depth: 1, isApplicationRoot: true) == false)
        // WAI-ARIA role="menubar" inside a window or AXWebArea (e.g., Google Docs) is ALWAYS preserved.
        for depth in [0, 1, 2, 4, 8] {
            #expect(AccessibilityEngine.shouldSkipSystemMenuBarNode(role: kAXMenuBarRole, depth: depth, isApplicationRoot: false) == false)
            #expect(AccessibilityEngine.shouldSkipSystemMenuBarNode(role: kAXMenuBarItemRole, depth: depth, isApplicationRoot: false) == false)
        }
        // Even under AXApplication root fallback, nested WAI-ARIA menubars (depth > 1) stay intact.
        for depth in [2, 3, 6] {
            #expect(AccessibilityEngine.shouldSkipSystemMenuBarNode(role: kAXMenuBarRole, depth: depth, isApplicationRoot: true) == false)
            #expect(AccessibilityEngine.shouldSkipSystemMenuBarNode(role: kAXMenuBarItemRole, depth: depth, isApplicationRoot: true) == false)
        }
    }

    @MainActor @Test("D1: Closed menu drops post-action and mid-ripple point to unanchored status chip without affecting non-menu desktop cursors")
    func closedMenuReceiptDropsPointWithoutAffectingNonMenuDesktopCursor() {
        let win = CursorWindow(pid: 55, id: "42", bounds: CGRect(x: 60, y: 100, width: 640, height: 400))
        let popup = CursorWindow(
            pid: 55, id: "78", bounds: CGRect(x: 120, y: 24, width: 320, height: 350),
            layer: Int(CGWindowLevelForKey(.popUpMenuWindow))
        )
        let menuPt = CGPoint(x: 280, y: 36)
        let menuAnchor = CursorAnchor(point: menuPt, window: win, menuSurface: popup)
        let regularPt = CGPoint(x: 240, y: 220)
        let regularAnchor = CursorAnchor(point: regularPt, window: win)

        // 1. Post-action helper: closed menu drops point to nil; still-open menu keeps point;
        //    non-menu desktop cursor keeps fallbackPoint.
        #expect(InputEngine.resolvedMenuReceiptPoint(anchor: menuAnchor, visibleAnchor: nil, fallbackPoint: menuPt) == nil)
        #expect(InputEngine.resolvedMenuReceiptPoint(anchor: menuAnchor, visibleAnchor: menuAnchor, fallbackPoint: menuPt) == menuPt)
        #expect(InputEngine.resolvedMenuReceiptPoint(anchor: regularAnchor, visibleAnchor: nil, fallbackPoint: regularPt) == regularPt)

        // 2. Mid-ripple paint-time drop: menu surface closes mid-ripple -> transitions cleanly
        //    to unanchored `.thinking` status chip (`cgPoint == nil`).
        let isMenuVisible = OSAllocatedUnfairLock(initialState: true)
        let overlay = AgentCursorOverlay(
            isHeadless: true,
            menuVisibilityChecker: { _ in isMenuVisible.withLock { $0 } }
        )
        let menuClick = CursorClickTarget(anchor: menuAnchor, status: "Browser · Click")
        overlay.seedPlaybackForTesting(
            mount: .desktopPoint(menuAnchor),
            mode: .click,
            point: menuPt,
            label: "Click",
            click: menuClick,
            at: 1.0
        )
        #expect(overlay.evaluateMenuDropForTesting(now: 1.02) == false)
        #expect(overlay.snapshot.cgPoint == menuPt && overlay.snapshot.mode == .click)

        isMenuVisible.withLock { $0 = false }
        #expect(overlay.evaluateMenuDropForTesting(now: 1.04) == true)
        #expect(overlay.snapshot.visible == true)
        #expect(overlay.snapshot.cgPoint == nil)
        #expect(overlay.snapshot.mode == .thinking)
        #expect(overlay.snapshot.label == "Browser · Click")

        // 3. Non-menu desktop click receipt is NEVER dropped even when checker returns false.
        let regularClick = CursorClickTarget(anchor: regularAnchor, status: "Browser · Click")
        overlay.seedPlaybackForTesting(
            mount: .desktopPoint(regularAnchor),
            mode: .click,
            point: regularPt,
            label: "Click",
            click: regularClick,
            at: 2.0
        )
        #expect(overlay.evaluateMenuDropForTesting(now: 2.02) == false)
        #expect(overlay.snapshot.cgPoint == regularPt && overlay.snapshot.mode == .click)
    }
}
