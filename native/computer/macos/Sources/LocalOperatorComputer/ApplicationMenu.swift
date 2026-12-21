import AppKit
import ComputerCore

/// A single foreground AX/WindowServer sample. Never derive a menu destination
/// from a screenshot, a window subtree, an AX role alone or the extras menu bar.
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
        var hasURL = false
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

    /// Paint only. A dismissed pop-up or a replacement surface loses its
    /// ripple permanently. Physical input additionally requires an exact AX hit.
    static func visible(_ anchor: CursorAnchor, frontmost: pid_t?, windows: [CursorWindow]) -> Bool {
        guard let surface = anchor.menuSurface, frontmost == anchor.window.pid,
              windows.contains(anchor.window) else { return false }
        return windows.first { !$0.isHardwareCursorSprite && $0.bounds.contains(anchor.point) } == surface
    }

    private func permitted(_ item: Item) -> Bool {
        guard item.pid == pid, !item.hidden, !item.hasURL,
              item.subrole == nil || item.subrole == "" || item.subrole == "AXStandardMenuItem",
              let title = item.title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty,
              !PolicyEngine.containsForbiddenControlChars(title),
              !policy.isSensitiveConsentWindow(bundleId: target.appId, windowTitle: title) else { return false }
        // Menu extras live on a different bar. Also refuse providers that
        // duplicate Apple, Services or a protected surface in the regular bar.
        let name = title.lowercased()
        let identifier = item.identifier?.lowercased() ?? ""
        guard !["apple", "", "services"].contains(name),
              !["applemenu", "menuextra", "servicesmenu"].contains(where: identifier.contains),
              !["system settings", "system preferences", "passwords", "privacy & security"].contains(where: name.contains),
              !name.contains("://"), !["about:", "javascript:", "data:", "file:", "view-source:"].contains(where: name.hasPrefix)
        else { return false }
        return true
    }

    typealias Row = (node: RawAXNode, control: AXControl)

    /// Actual submenu children often remain installed when closed, sometimes
    /// with their last frame. Require a currently displayed menu plane *and*
    /// exact system-wide hit on each row. Hover alone never authorizes a click.
    func rows(maxDepth: Int, path: [Int]? = nil) -> [Row] {
        guard pid > 0, pid == frontmost, let focusedWindow,
              target.windowId == nil || target.windowId == focusedWindow,
              let window = windows.first(where: { $0.pid == pid && $0.id == focusedWindow && (0...3).contains($0.layer) }),
              displays.contains(where: { $0.intersects(window.bounds) }),
              !["com.apple.controlcenter", "com.apple.systemuiserver", "com.apple.dock"].contains(target.appId.lowercased()),
              policy.evaluateInput(bundleId: target.appId, windowTitle: title, secureInputActive: secure) == .allow,
              policy.evaluateInput(bundleId: target.appId, windowTitle: window.title) == .allow,
              let root = read(bar), root.pid == pid, root.role == kAXMenuBarRole, !root.hidden else { return [] }
        var result: [Row] = []
        var remaining = AccessibilityEngine.maxNodeTraversalCap

        func walk(_ menu: Item, indices: [Int], titles: [String], parent: String?) {
            let top = indices.isEmpty
            let depth = indices.count
            guard depth < maxDepth, path.map({ depth < $0.count }) ?? true else { return }
            for (index, element) in menu.children.enumerated() {
                // The first AXMenuBar child is the system Apple menu, regardless of locale.
                if top && index == 0 { continue }
                if let path, path[depth] != index { continue }
                guard remaining > 0 else { return }
                remaining -= 1
                guard let item = read(element), item.role == (top ? kAXMenuBarItemRole : kAXMenuItemRole),
                      item.enabled, permitted(item), let name = item.title, let bounds = item.bounds,
                      let point = CursorCaretGeometry.resolveInsertionPoint(caretBounds: nil, elementBounds: bounds.cgRect),
                      displays.contains(where: { $0.contains(point) }),
                      let plane = windows.first(where: { !$0.isHardwareCursorSprite && $0.bounds.contains(point) }),
                      top ? (plane.layer == Int(CGWindowLevelForKey(.mainMenuWindow)) &&
                              (plane.pid == pid || (plane.ownerBundleId == nil && plane.ownerName == "Window Server")))
                          : (plane.pid == pid && plane.layer > Int(CGWindowLevelForKey(.mainMenuWindow))),
                      let hit = hitTest(point), CFEqual(hit, element) else { continue }
                let route = indices + [index]
                let labels = titles + [name]
                let key = "menu." + route.map(String.init).joined(separator: ".")
                let anchor = CursorAnchor(point: point, window: window, menuSurface: plane)
                let binding = AXControl.Menu(path: route, titles: labels, bounds: bounds, anchor: anchor)
                let control = AXControl(element: element, role: item.role, subrole: item.subrole, title: name,
                                        description: nil, identifier: item.identifier, placeholder: nil, menu: binding)
                let node = RawAXNode(identityKey: key, parentIdentityKey: parent, index: index, role: item.role,
                                     name: name, value: nil, enabled: true, focused: item.selected == true,
                                     bounds: bounds, actions: [AXOperation.pointerPress.rawValue])
                result.append((node, control))
                // AXSelected is optional. If the provider explicitly says this
                // heading is closed, never enumerate its retained submenu.
                guard depth + 1 < maxDepth, item.selected != false, item.children.count == 1,
                      let child = item.children.first, let submenu = read(child), submenu.pid == pid,
                      submenu.role == kAXMenuRole, !submenu.hidden else { continue }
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
