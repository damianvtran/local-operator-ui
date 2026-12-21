import AppKit
import Testing
@testable import ComputerCore
@testable import LocalOperatorComputer

@Suite("Visible application menu pointer")
struct MenuPointerTests {
    private let target = Target(appId: "test.example.Editor", windowId: "42")
    private let wire: [String: JSONValue] = [
        "kind": .string("ax_action"), "observation_id": .string("obs_menu"),
        "ref": .string("e1"), "ax_op": .string("pointer_press"),
    ]

    @Test("A desktop grant cannot turn a window or web control into a menu by guessing a ref")
    func rejectsUnboundMenus() throws {
        let manager = LeaseManager()
        let lease = try manager.acquire(sessionId: "s", turnId: nil, workerId: nil, mode: .input,
                                        target: target, ttlSeconds: nil, cursorScope: .desktop)
        defer { _ = try? manager.release(leaseId: lease.leaseId, sessionId: "s") }
        let action = try ComputerAction.decode(from: .object(wire))
        let engine = AXDiffEngine()
        #expect(throws: ComputerAPIError.self) { try lease.validateActions([action], observations: engine) }
        for role in ["AXButton", "AXWebArea", "AXMenuItem", "AXMenuBarItem"] {
            let observations = AXDiffEngine()
            let raw = RawAXNode(identityKey: "0", parentIdentityKey: nil, index: 0, role: role,
                                name: "Bookmarks", value: nil, enabled: true, focused: false,
                                bounds: Rect(x: 0, y: 0, width: 99, height: 21), actions: ["pointer_press"])
            let ordinary = AXControl(element: AXUIElementCreateApplication(12345), role: role, subrole: nil,
                                     title: "Bookmarks", description: nil, identifier: nil, placeholder: nil)
            _ = observations.buildTree(target: target, observationId: "obs_menu", rawNodes: [raw],
                                       requestedDiff: false, baseObservationId: nil, controls: ["0": ordinary])
            #expect(throws: ComputerAPIError.self) { try lease.validateActions([action], observations: observations) }
        }
    }

    @Test("Explicit capability, no coordinates, semantic fallback, extra values or background input")
    func wireContract() throws {
        #expect(ComputerProtocol.defaultCapabilities.contains("menu_pointer_press"))
        let action = try ComputerAction.decode(from: .object(wire))
        #expect(CursorFeedback(action).labelKey == "cursor.click")
        for extra in ["x", "frame_id", "value", "button"] {
            var invalid = wire
            invalid[extra] = .string("untrusted")
            #expect(throws: RequestValidationError.self) { try ComputerAction.decode(from: .object(invalid)) }
        }
        var unknown = wire
        unknown["ax_op"] = .string("unsupported_press")
        #expect(throws: RequestValidationError.self) { try ComputerAction.decode(from: .object(unknown)) }
        let manager = LeaseManager()
        for mode in [LeaseMode.input, .background, .stream] {
            let lease = try manager.acquire(sessionId: "s", turnId: nil, workerId: nil, mode: mode,
                                            target: target, ttlSeconds: nil)
            defer { _ = try? manager.release(leaseId: lease.leaseId, sessionId: "s") }
            #expect(throws: (any Error).self) { try lease.validateActions([action], observations: nil) }
        }
    }

    // Offscreen AppKit client menu. Nothing becomes NSApp.mainMenu, no window
    // is ordered in and no real process is queried. Fake only the AX/Quartz
    // boundary: menus retain children and old frames even when dismissed.
    @MainActor
    private final class Client {
        let file = NSMenuItem(title: "File", action: nil, keyEquivalent: "")
        let menu = NSMenu(title: "File")
        let window = CursorWindow(pid: 55, id: "42", bounds: CGRect(x: 60, y: 100, width: 640, height: 400))
        let bar = CursorWindow(pid: 99, id: "77", bounds: CGRect(x: 0, y: 0, width: 900, height: 24),
                               layer: Int(CGWindowLevelForKey(.mainMenuWindow)), ownerName: "Window Server")
        let popup = CursorWindow(pid: 55, id: "78", bounds: CGRect(x: 120, y: 24, width: 300, height: 350),
                                 layer: Int(CGWindowLevelForKey(.popUpMenuWindow)))
        let ids = (0..<24).map { AXUIElementCreateApplication(pid_t(93000 + $0)) }
        var open = false
        var hovered = false
        var owner: pid_t = 55
        var hit = true
        var secure = false
        var front: pid_t? = 55
        var focused: String? = "42"
        var title = "Workspace"
        var policy = PolicyEngine()
        var obscured = false
        var hasWindow = true
        var app = "test.example.Editor"

        init() {
            menu.autoenablesItems = false
            file.submenu = menu
            for label in ["Export Bookmarks…", "Import Bookmarks and Settings…", "Hidden", "Disabled",
                          "System Settings…", "Keychain", "chrome://bookmarks", "https://example.test", "Secure", "Link"] {
                menu.addItem(withTitle: label, action: nil, keyEquivalent: "")
            }
            menu.items[2].isHidden = true
            menu.items[3].isEnabled = false
        }

        var stack: [CursorWindow] {
            (obscured ? [CursorWindow(pid: 72, id: "81", bounds: popup.bounds, layer: 1000)] : [])
                + (open ? [popup] : []) + [bar] + (hasWindow ? [window] : [])
        }

        func surface() -> ApplicationMenu {
            let barRect = Rect(x: 120, y: 0, width: 60, height: 24)
            return ApplicationMenu(target: Target(appId: app, windowId: "42"), policy: policy,
                pid: 55, frontmost: front, focusedWindow: focused, title: title, secure: secure,
                windows: stack, displays: [CGRect(x: 0, y: 0, width: 900, height: 800)], bar: ids[0],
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
                        let item = menu.items[i - 5]
                        return .init(pid: owner, role: kAXMenuItemRole, subrole: i == 13 ? "AXSecureTextField" : nil,
                                     title: item.title, enabled: item.isEnabled, hidden: item.isHidden,
                                     selected: hovered && i == 5, hasURL: i == 14,
                                     bounds: Rect(x: 120, y: Double(24 + 24 * (i - 5)), width: 300, height: 24))
                    }
                }, hitTest: { [self] point in
                    guard hit else { return nil }
                    if point.y < 24 { return ids[2] }
                    return open ? ids[5 + Int((point.y - 24) / 24)] : nil
                })
        }
    }

    @MainActor @Test("Only enabled, exposed app menu targets survive observation, hover and revalidation")
    func offscreenMenus() throws {
        let client = Client()
        #expect(client.surface().rows(maxDepth: 8).map(\.node.name) == ["File"])
        client.open = true
        let visible = client.surface().rows(maxDepth: 8)
        #expect(visible.map(\.node.name) == ["File", "Export Bookmarks…", "Import Bookmarks and Settings…"])
        #expect(visible.allSatisfy { $0.node.enabled && !$0.node.redacted && $0.node.actions == ["pointer_press"] })
        #expect(client.surface().rows(maxDepth: 1).count == 1)
        let control = try #require(visible.first { $0.node.name == "Export Bookmarks…" }?.control)
        let anchor = try #require(control.menu?.anchor)
        #expect(anchor.point == CGPoint(x: 270, y: 36))
        #expect(anchor.window == client.window && anchor.menuSurface == client.popup)
        #expect(CursorAnchor.resolve(pid: 55, frontmostPID: 55, windowID: "42", windowBounds: nil,
                                     point: anchor.point, windows: client.stack, scope: .desktop, onDisplay: { _ in true }) == nil)
        #expect(CursorMount(scope: .desktop, target: target, anchor: anchor, point: anchor.point) == .desktopPoint(anchor))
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

    @MainActor @Test("Only the current published desktop menu permits a click, never semantic or background actions")
    func publishedAuthority() throws {
        let client = Client()
        client.open = true
        let manager = LeaseManager()
        let observations = AXDiffEngine()
        func publish(_ id: String, budget: Int? = nil) -> AXTree {
            let rows = client.surface().rows(maxDepth: 8)
            return observations.buildTree(target: target, observationId: id, rawNodes: rows.map(\.node),
                requestedDiff: false, baseObservationId: nil, lineBudget: budget,
                controls: Dictionary(uniqueKeysWithValues: rows.map { ($0.node.identityKey, $0.control) })).tree
        }
        let tree = publish("obs_menu")
        let ref = try #require(tree.nodes.first { $0.name == "Export Bookmarks…" }?.ref)
        let click = ComputerAction.axAction(observationId: "obs_menu", ref: ref, axOp: .pointerPress, value: nil)
        for mode in [LeaseMode.background, .input] {
            let lease = try manager.acquire(sessionId: "s", turnId: nil, workerId: nil, mode: mode,
                                            target: target, ttlSeconds: nil, cursorScope: .desktop)
            defer { _ = try? manager.release(leaseId: lease.leaseId, sessionId: "s") }
            for op in [AXOperation.press, .showMenu, .setValue, .raise, .focus] {
                let action = ComputerAction.axAction(observationId: "obs_menu", ref: ref, axOp: op, value: "x")
                #expect(throws: ComputerAPIError.self) { try lease.validateActions([action], observations: observations) }
            }
            if mode == .background {
                #expect(throws: ComputerAPIError.self) { try lease.validateActions([click], observations: observations) }
                continue
            }
            try lease.validateActions([click], observations: observations)
            _ = publish("new", budget: 1)
            #expect(throws: ComputerAPIError.self) { try lease.validateActions([click], observations: observations) }
            #expect(observations.menuControl(target: target, observationId: "new", ref: ref) == nil)
            client.open = false
            _ = publish("closed")
            client.open = true
            #expect(publish("reopened").nodes.allSatisfy { $0.ref != ref })
        }
    }

    @MainActor @Test("Real tagged CGEvents: movement, hover, re-hit, one balanced click, no post after stop")
    func mouseEvents() async throws {
        let client = Client()
        client.open = true
        let control = try #require(client.surface().rows(maxDepth: 8).first { $0.node.name == "Export Bookmarks…" }?.control)
        let anchor = try #require(control.menu?.anchor)
        let manager = LeaseManager()
        for scenario in ["success", "dismissed", "blocked", "changedOwner", "yield", "unfocused", "secure"] {
            let lease = try manager.acquire(sessionId: "s", turnId: nil, workerId: nil, mode: .input,
                                            target: target, ttlSeconds: nil, cursorScope: .desktop)
            defer { _ = try? manager.release(leaseId: lease.leaseId, sessionId: "s") }
            client.open = true
            client.owner = 55
            client.front = 55
            client.secure = false
            client.policy = PolicyEngine()
            var sent: [CGEventType] = []
            var hovered: [CGPoint] = []
            do {
                let clicked = try await InputEngine.pressMenu(lease: lease, manager: manager, resolve: {
                    guard let live = client.surface().resolve(control) else {
                        throw ComputerAPIError(httpStatus: 409, code: "stale_ref", message: "stale")
                    }
                    return live
                }, hover: { moved in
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
                }, post: { event in
                    #expect(event.location == anchor.point)
                    #expect(event.getIntegerValueField(.eventSourceUserData) == PhysicalInputMonitor.syntheticEventTag)
                    sent.append(event.type)
                })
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

    @MainActor @Test("Unfocused, missing, protected, blocked and secure windows cannot grant menu refs")
    func deniedClients() {
        let c = Client()
        c.open = true
        func denied() { #expect(c.surface().rows(maxDepth: 8).isEmpty) }
        c.front = 56; denied(); c.front = 55
        c.focused = "43"; denied(); c.focused = "42"
        c.hasWindow = false; denied(); c.hasWindow = true
        c.secure = true; denied(); c.secure = false
        c.title = "App would like to control this computer"; denied(); c.title = "Workspace"
        for id in ["com.apple.SystemSettings", "com.apple.SecurityAgent", "com.apple.controlcenter", "com.apple.systemuiserver"] {
            c.app = id
            denied()
        }
        c.app = target.appId
        c.policy = PolicyEngine(userConfig: UserPolicyConfig(blockedApps: [target.appId]))
        denied()
    }
}
