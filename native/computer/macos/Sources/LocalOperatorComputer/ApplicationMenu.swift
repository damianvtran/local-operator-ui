import AppKit
import ComputerCore

/// A single foreground AX + WindowServer sample of the active application's `AXMenuBar`.
///
/// Only currently displayed menu planes (`mainMenuWindow` for top-level items, popup menu
/// planes above `mainMenuWindow` for open submenus) with an exact system-wide AX hit
/// (`CFEqual(hit, element)`) are exposed. Closed retained submenus (`selected == false` or
/// absent popup plane) never leak into observations.
///
/// Security stays strictly policy-driven (`PolicyEngine.evaluateInput` on the focused app
/// and window title, `isSecureAXField`, and `containsForbiddenControlChars`) with zero
/// hardcoded menu-title or URL allowlists/blocklists.
struct ApplicationMenu {
    struct Item {
        let pid: pid_t
        let role: String
        var subrole: String?
        var identifier: String?
        var title: String?
        var enabled = false
        var hidden = false
        var selected: Bool?
        var bounds: Rect?
        var children: [AXUIElement] = []
    }

    let target: Target
    let policy: PolicyEngine
    let pid: pid_t
    let frontmost: pid_t?
    let focusedWindow: String?
    let title: String?
    let secure: Bool
    let windows: [CursorWindow]
    let displays: [CGRect]
    let bar: AXUIElement
    let read: (AXUIElement) -> Item?
    let hitTest: (CGPoint) -> AXUIElement?
    var parentOf: (AXUIElement) -> AXUIElement? = { _ in nil }

    private func hitMatchesElement(_ hit: AXUIElement, expected element: AXUIElement) -> Bool {
        if CFEqual(hit, element) { return true }
        guard let parent = parentOf(hit), CFEqual(parent, element) else { return false }
        return true
    }

    /// Paint-time visibility check for a menu-anchored click receipt.
    /// Physical input additionally requires an exact system-wide AX hit via `resolve(_:)`.
    static func visible(_ anchor: CursorAnchor, frontmost: pid_t?, windows: [CursorWindow]) -> Bool {
        guard let surface = anchor.menuSurface, frontmost == anchor.window.pid,
              windows.contains(anchor.window) else { return false }
        return windows.first { !$0.isHardwareCursorSprite && $0.bounds.contains(anchor.point) } == surface
    }

    private static func nonEmpty(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }

    private func permitted(_ item: Item) -> Bool {
        guard item.pid == pid,
              !item.hidden,
              !policy.isSecureAXField(role: item.role, subrole: item.subrole),
              item.subrole != "AXMenuExtra",
              let title = Self.nonEmpty(item.title),
              !PolicyEngine.containsForbiddenControlChars(title) else { return false }
        return true
    }

    typealias Row = (node: RawAXNode, control: AXControl)

    /// Actual submenu children often remain installed when closed, sometimes with
    /// their previous frame. Require a currently displayed menu plane *and* an exact
    /// system-wide AX hit on each exposed row.
    func rows(
        maxDepth: Int,
        path: [Int]? = nil,
        maxNodes: Int = AccessibilityEngine.maxNodeTraversalCap,
        deadlineUptime: TimeInterval? = nil,
        nowUptime: () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }
    ) -> [Row] {
        if let deadlineUptime, nowUptime() >= deadlineUptime { return [] }
        let resolvedTitle = Self.nonEmpty(title)
        guard pid > 0, pid == frontmost, let focusedWindow,
              target.windowId == nil || target.windowId == focusedWindow,
              let window = windows.first(where: { $0.pid == pid && $0.id == focusedWindow && $0.isStandardOrModalLayer }),
              displays.contains(where: { $0.intersects(window.bounds) }) else { return [] }

        let effectiveTitle = resolvedTitle ?? Self.nonEmpty(window.title)
        guard policy.evaluateInput(bundleId: target.appId, windowTitle: effectiveTitle, secureInputActive: secure) == .allow,
              Self.nonEmpty(window.title).map({
                  policy.evaluateInput(bundleId: target.appId, windowTitle: $0, secureInputActive: secure) == .allow
              }) ?? true,
              let root = read(bar), root.pid == pid, root.role == kAXMenuBarRole, !root.hidden else { return [] }

        let mainMenuLevel = Int(CGWindowLevelForKey(.mainMenuWindow))
        var result: [Row] = []
        var remaining = max(1, maxNodes)

        func walk(_ menu: Item, indices: [Int], titles: [String], parent: String?) {
            let top = indices.isEmpty
            let depth = indices.count
            guard depth < maxDepth, path.map({ depth < $0.count }) ?? true else { return }
            for (index, element) in menu.children.enumerated() {
                // Index 0 of AXMenuBar is always macOS's system Apple menu regardless of locale.
                if top && index == 0 { continue }
                if let path, path[depth] != index { continue }
                if let deadlineUptime, nowUptime() >= deadlineUptime { return }
                guard remaining > 0 else { return }
                remaining -= 1
                guard let item = read(element), item.role == (top ? kAXMenuBarItemRole : kAXMenuItemRole),
                      item.enabled, permitted(item), let name = item.title, let bounds = item.bounds, bounds.isFinite,
                      let point = CursorCaretGeometry.resolveInsertionPoint(caretBounds: nil, elementBounds: bounds.cgRect),
                      displays.contains(where: { $0.contains(point) }),
                      let plane = windows.first(where: { !$0.isHardwareCursorSprite && $0.bounds.contains(point) }),
                      top ? (plane.layer == mainMenuLevel &&
                              (plane.pid == pid || (plane.ownerBundleId == nil && (plane.ownerName == "Window Server" || plane.ownerName == "WindowServer"))))
                          : (plane.layer > mainMenuLevel &&
                              (plane.pid == pid || (plane.ownerBundleId == nil && (plane.ownerName == "Window Server" || plane.ownerName == "WindowServer")))),
                      let hit = hitTest(point), hitMatchesElement(hit, expected: element) else { continue }
                let route = indices + [index]
                let labels = titles + [name]
                let key = "menu." + route.map(String.init).joined(separator: ".")
                let anchor = CursorAnchor(point: point, window: window, menuSurface: plane)
                let binding = AXControl.Menu(path: route, titles: labels, bounds: bounds, anchor: anchor)
                let control = AXControl(
                    element: element,
                    role: item.role,
                    subrole: item.subrole,
                    title: name,
                    description: nil,
                    identifier: item.identifier,
                    placeholder: nil,
                    menu: binding
                )
                let node = RawAXNode(
                    identityKey: key,
                    parentIdentityKey: parent,
                    index: index,
                    role: item.role,
                    name: name,
                    value: nil,
                    enabled: true,
                    focused: item.selected == true,
                    bounds: bounds,
                    actions: [AXOperation.press.rawValue]
                )
                result.append((node, control))
                // AXSelected is optional. If the provider explicitly says this heading
                // is closed (`selected == false`), never enumerate its retained submenu.
                guard depth + 1 < maxDepth, item.selected != false,
                      let submenu = item.children.lazy.compactMap(read).first(where: {
                          $0.pid == pid && $0.role == kAXMenuRole && !$0.hidden
                      }) else { continue }
                walk(submenu, indices: route, titles: labels, parent: key)
            }
        }
        walk(root, indices: [], titles: [], parent: nil)
        return result
    }

    func resolve(_ control: AXControl) -> CursorAnchor? {
        guard let menu = control.menu,
              rows(maxDepth: menu.path.count, path: menu.path).last?.control == control else { return nil }
        return menu.anchor
    }
}
