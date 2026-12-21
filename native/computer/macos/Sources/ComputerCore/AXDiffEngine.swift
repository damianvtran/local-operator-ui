import ApplicationServices
import Foundation

/// Single semantic Accessibility node in the locked wire format.
/// Refs are strictly `e1`, `e2`, ... with no `@` prefix.
public struct AXNode: Codable, Equatable, Hashable, Sendable {
    public let ref: String
    public let parent: String?
    public let index: Int
    public let role: String
    public let name: String?
    public let value: String?
    public let enabled: Bool
    public let focused: Bool
    public let bounds: Rect?
    public let actions: [String]
    public let redacted: Bool

    public init(
        ref: String,
        parent: String?,
        index: Int,
        role: String,
        name: String?,
        value: String?,
        enabled: Bool,
        focused: Bool,
        bounds: Rect?,
        actions: [String],
        redacted: Bool = false
    ) {
        self.ref = ref
        self.parent = parent
        self.index = index
        self.role = role
        self.name = name
        self.value = value
        self.enabled = enabled
        self.focused = focused
        self.bounds = bounds
        self.actions = actions
        self.redacted = redacted
    }

    enum CodingKeys: String, CodingKey {
        case ref, parent, index, role, name, value, enabled, focused, bounds, actions, redacted
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(ref, forKey: .ref)
        try c.encode(parent, forKey: .parent)
        try c.encode(index, forKey: .index)
        try c.encode(role, forKey: .role)
        try c.encode(name, forKey: .name)
        try c.encode(value, forKey: .value)
        try c.encode(enabled, forKey: .enabled)
        try c.encode(focused, forKey: .focused)
        try c.encode(bounds, forKey: .bounds)
        try c.encode(actions, forKey: .actions)
        try c.encode(redacted, forKey: .redacted)
    }
}

public enum AXTreeKind: String, Codable, Equatable, Sendable {
    case full
    case diff
}

public struct AXTree: Codable, Equatable, Sendable {
    public let kind: AXTreeKind
    public let baseObservationId: String?
    public let nodes: [AXNode]
    public let removed: [String]
    public let truncated: Bool

    enum CodingKeys: String, CodingKey {
        case kind
        case baseObservationId = "base_observation_id"
        case nodes
        case removed
        case truncated
    }

    public init(
        kind: AXTreeKind,
        baseObservationId: String?,
        nodes: [AXNode],
        removed: [String],
        truncated: Bool
    ) {
        self.kind = kind
        self.baseObservationId = baseObservationId
        self.nodes = nodes
        self.removed = removed
        self.truncated = truncated
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(kind, forKey: .kind)
        try c.encode(baseObservationId, forKey: .baseObservationId)
        try c.encode(nodes, forKey: .nodes)
        try c.encode(removed, forKey: .removed)
        try c.encode(truncated, forKey: .truncated)
    }
}

/// Raw snapshot element produced by an Accessibility traversal before ref assignment.
public struct RawAXNode: Equatable, Hashable, Sendable {
    /// Stable structural/element identity key for diff matching across observations of the same target.
    public let identityKey: String
    public let parentIdentityKey: String?
    public let index: Int
    public let role: String
    public let name: String?
    public let value: String?
    public let enabled: Bool
    public let focused: Bool
    public let bounds: Rect?
    public let actions: [String]
    public let redacted: Bool

    public init(
        identityKey: String,
        parentIdentityKey: String?,
        index: Int,
        role: String,
        name: String?,
        value: String?,
        enabled: Bool,
        focused: Bool,
        bounds: Rect?,
        actions: [String],
        redacted: Bool = false
    ) {
        self.identityKey = identityKey
        self.parentIdentityKey = parentIdentityKey
        self.index = index
        self.role = role
        self.name = name
        self.value = value
        self.enabled = enabled
        self.focused = focused
        self.bounds = bounds
        self.actions = actions
        self.redacted = redacted
    }
}

/// Private to the provider, never serialized. AX providers can reuse both a
/// tree position and a native view (e.g. a virtualized row). Require the same
/// AX object AND purpose; moving it, changing focus or editing text is fine.
public struct AXControl: Equatable {
    /// Only the foreground `AXMenuBar` walk mints these. Role names and provider-supplied
    /// action strings (including those in web content) grant no menu pointer authority.
    package struct Menu: Equatable, Sendable {
        package let path: [Int]
        package let titles: [String]
        package let bounds: Rect
        package let anchor: CursorAnchor

        package init(path: [Int], titles: [String], bounds: Rect, anchor: CursorAnchor) {
            self.path = path
            self.titles = titles
            self.bounds = bounds
            self.anchor = anchor
        }
    }

    package let menu: Menu?
    package let element: AXUIElement
    private let role: String
    private let subrole: String?
    private let title: String?
    private let description: String?
    private let identifier: String?
    private let placeholder: String?
    // Some providers expose an unnamed button's label only as AXValue.
    // Never bind an editable field to its mutable text.
    private let buttonLabel: String?

    package init(element: AXUIElement, role: String, subrole: String?, title: String?,
                 description: String?, identifier: String?, placeholder: String?, buttonLabel: String? = nil,
                 menu: Menu? = nil) {
        self.menu = menu
        self.element = element
        self.role = role
        self.subrole = subrole
        self.title = title
        self.description = description
        self.identifier = identifier
        self.placeholder = placeholder
        self.buttonLabel = buttonLabel
    }

    public static func == (lhs: Self, rhs: Self) -> Bool {
        CFEqual(lhs.element, rhs.element) && lhs.role == rhs.role && lhs.subrole == rhs.subrole
            && lhs.title == rhs.title && lhs.description == rhs.description
            && lhs.identifier == rhs.identifier && lhs.placeholder == rhs.placeholder
            && lhs.buttonLabel == rhs.buttonLabel && lhs.menu == rhs.menu
    }
}

/// Manages monotonic `e1..eN` ref issuance and line-budgeted incremental AX diffs.
///
/// Invariants enforced by this engine:
/// 1. Retired ref IDs are NEVER reused within the same host-generation / target scope.
/// 2. Diff semantics: clients apply `removed` first, then upsert `nodes`.
/// 3. Cache miss, target change, or oversized diff (exceeding `lineBudget` or >= full tree size)
///    cleanly falls back to `kind: .full`, `baseObservationId: nil`.
public final class AXDiffEngine: @unchecked Sendable {
    private struct TargetScope {
        var nextRefNumber: Int = 1
        var activeIdentityToRef: [String: String] = [:]
        // Retain only the latest handles, published under the same lock as
        // their refs. Any change retires the ref for all earlier observations.
        var controls: [String: AXControl] = [:]
        var observations: [String: CachedSnapshot] = [:]
        var observationOrder: [String] = []
    }

    private struct CachedSnapshot {
        let nodesByRef: [String: AXNode]
        let orderedRefs: [String]
        let truncated: Bool
    }

    private let lock = NSLock()
    private var scopes: [Target: TargetScope] = [:]
    private let maxCachedObservationsPerTarget: Int

    public init(maxCachedObservationsPerTarget: Int = 32) {
        self.maxCachedObservationsPerTarget = max(1, maxCachedObservationsPerTarget)
    }

    /// Heuristic detecting a cold Chromium/Electron AX shell that exposed only native
    /// chrome (`<= 60` nodes, zero `AXWebArea` nodes, and a large blank leaf
    /// `AXGroup`/`AXScrollArea` >= 300×200) while web accessibility is still initializing.
    public static func looksLikeSparseWebShell(nodes: [RawAXNode]) -> Bool {
        guard nodes.count <= 60 else { return false }
        if nodes.contains(where: { $0.role == "AXWebArea" }) {
            return false
        }
        let parentKeys = Set(nodes.compactMap(\.parentIdentityKey))
        return nodes.contains { node in
            guard node.role == "AXGroup" || node.role == "AXScrollArea",
                  !parentKeys.contains(node.identityKey),
                  let bounds = node.bounds
            else { return false }
            return bounds.width >= 300.0 && bounds.height >= 200.0
        }
    }

    /// Issues refs in preorder and builds either a full tree or a diff against `baseObservationId`.
    /// Returns both the wire `AXTree` and the mapping `ref -> identityKey` for `ax_action` lookup.
    public func buildTree(
        target: Target,
        observationId: String,
        rawNodes: [RawAXNode],
        requestedDiff: Bool,
        baseObservationId: String?,
        lineBudget: Int? = nil,
        truncated: Bool = false,
        controls: [String: AXControl] = [:]
    ) -> (tree: AXTree, refToIdentity: [String: String]) {
        lock.lock()
        defer { lock.unlock() }

        var scope = scopes[target] ?? TargetScope()

        // Assign refs: keep existing ref only if that identity is STILL active from the
        // previous snapshot; once retired, an identity gets a fresh monotonic ref so retired
        // IDs are never resurrected or reused.
        var newIdentityToRef: [String: String] = [:]
        var refToIdentity: [String: String] = [:]
        var controlsByRef: [String: AXControl] = [:]
        var orderedNodes: [AXNode] = []
        orderedNodes.reserveCapacity(rawNodes.count)

        for raw in rawNodes {
            let ref: String
            let control = controls[raw.identityKey]
            if let existing = scope.activeIdentityToRef[raw.identityKey], newIdentityToRef[raw.identityKey] == nil,
               scope.controls[existing] == control {
                ref = existing
            } else {
                ref = "e\(scope.nextRefNumber)"
                scope.nextRefNumber += 1
            }
            newIdentityToRef[raw.identityKey] = ref
            refToIdentity[ref] = raw.identityKey
            controlsByRef[ref] = control

            let parentRef: String? = raw.parentIdentityKey.flatMap { newIdentityToRef[$0] }
            let node = AXNode(
                ref: ref,
                parent: parentRef,
                index: raw.index,
                role: raw.role,
                name: raw.name,
                value: raw.value,
                enabled: raw.enabled,
                focused: raw.focused,
                bounds: raw.bounds,
                actions: raw.actions,
                redacted: raw.redacted
            )
            orderedNodes.append(node)
        }

        // Update active identity map — any identity absent in this snapshot is permanently retired.
        scope.activeIdentityToRef = newIdentityToRef
        scope.controls = controlsByRef

        let currentByRef = Dictionary(uniqueKeysWithValues: orderedNodes.map { ($0.ref, $0) })

        // Apply line budget truncation if requested for full trees.
        let budget = lineBudget.flatMap { $0 > 0 ? $0 : nil }

        // Determine if we can emit a valid diff against `baseObservationId`.
        var tree: AXTree
        if requestedDiff,
           let baseId = baseObservationId,
           let base = scope.observations[baseId]
        {
            var removed: [String] = []
            for oldRef in base.orderedRefs where currentByRef[oldRef] == nil {
                removed.append(oldRef)
            }
            var upserted: [AXNode] = []
            for node in orderedNodes {
                if base.nodesByRef[node.ref] != node {
                    upserted.append(node)
                }
            }

            let diffLineCost = upserted.count + removed.count
            let exceedsBudget = budget.map { diffLineCost > $0 } ?? false
            // If diff isn't smaller than a full tree or overflows the line budget, fall back to full.
            let oversizedRelativeToFull = !orderedNodes.isEmpty && diffLineCost > orderedNodes.count
            if exceedsBudget || oversizedRelativeToFull {
                let (sliced, wasTruncated) = Self.applyLineBudget(orderedNodes, budget: budget, alreadyTruncated: truncated)
                tree = AXTree(
                    kind: .full,
                    baseObservationId: nil,
                    nodes: sliced,
                    removed: [],
                    truncated: wasTruncated
                )
            } else {
                tree = AXTree(
                    kind: .diff,
                    baseObservationId: baseId,
                    nodes: upserted,
                    removed: removed,
                    truncated: truncated
                )
            }
        } else {
            let (sliced, wasTruncated) = Self.applyLineBudget(orderedNodes, budget: budget, alreadyTruncated: truncated)
            tree = AXTree(
                kind: .full,
                baseObservationId: nil,
                nodes: sliced,
                removed: [],
                truncated: wasTruncated
            )
        }

        // Cache the exact state the client now has (respecting full-tree budget truncation if applied).
        let cachedNodes: [AXNode]
        if tree.kind == .full {
            cachedNodes = tree.nodes
        } else {
            cachedNodes = orderedNodes
        }
        let snapshot = CachedSnapshot(
            nodesByRef: Dictionary(uniqueKeysWithValues: cachedNodes.map { ($0.ref, $0) }),
            orderedRefs: cachedNodes.map(\.ref),
            truncated: tree.truncated
        )
        scope.observations[observationId] = snapshot
        scope.observationOrder.append(observationId)
        while scope.observationOrder.count > maxCachedObservationsPerTarget {
            let oldest = scope.observationOrder.removeFirst()
            scope.observations.removeValue(forKey: oldest)
        }

        scopes[target] = scope
        return (tree, refToIdentity)
    }

    package func control(target: Target, ref: String) -> AXControl? {
        lock.withLock { scopes[target]?.controls[ref] }
    }

    /// Transient menu refs require the latest *published* observation. A
    /// line-budgeted-away item is not addressable even if we hold its handle.
    package func menuControl(target: Target, observationId: String, ref: String) -> AXControl? {
        lock.withLock {
            guard let scope = scopes[target], scope.observationOrder.last == observationId,
                  let node = scope.observations[observationId]?.nodesByRef[ref],
                  let control = scope.controls[ref], let menu = control.menu,
                  node.enabled, !node.redacted, node.bounds == menu.bounds,
                  node.role == kAXMenuBarItemRole || node.role == kAXMenuItemRole,
                  node.actions.contains(AXOperation.press.rawValue) else { return nil }
            return control
        }
    }

    /// A private read never mints refs or publishes a new tree. Both sides
    /// of a change comparison sample at the same depth regardless of what
    /// observation (or line budget) the caller last requested.
    package func probe(target: Target, match: String? = nil,
                       read: (Int) throws -> ([RawAXNode], [String: AXControl])) rethrows -> (signature: String?, found: Bool) {
        let (nodes, controls) = try read(8)
        guard let match else {
            let signature = nodes.map { "\($0.identityKey):\($0.role):\($0.name ?? ""):\($0.value ?? ""):\($0.focused)" }
            return (signature.joined(separator: "|"), false)
        }
        let scope = lock.withLock { scopes[target] }
        let found = nodes.prefix(400).contains { node in
            if node.name?.localizedCaseInsensitiveContains(match) == true
                || node.value?.localizedCaseInsensitiveContains(match) == true { return true }
            guard let scope, scope.activeIdentityToRef[node.identityKey] == match,
                  let control = controls[node.identityKey] else { return false }
            return scope.controls[match] == control
        }
        return (nil, found)
    }

    /// Background input must refer to a node the caller could actually see in
    /// this target's wire observation, not just an e-number in the live AX cache.
    /// Consult both snapshots under one lock: retired refs can never be reused.
    package func backgroundSnapshot(target: Target, observationId: String) -> (observed: [String: AXNode], current: [String: AXNode])? {
        lock.lock()
        defer { lock.unlock() }
        guard let scope = scopes[target], let observed = scope.observations[observationId],
              let latest = scope.observationOrder.last, let current = scope.observations[latest] else { return nil }
        return (observed.nodesByRef, current.nodesByRef)
    }

    /// Applies a wire `AXTree` (full or diff) onto a prior client node map for verification/testing.
    public static func apply(tree: AXTree, onto base: [String: AXNode]) -> [String: AXNode] {
        switch tree.kind {
        case .full:
            return Dictionary(uniqueKeysWithValues: tree.nodes.map { ($0.ref, $0) })
        case .diff:
            var next = base
            for ref in tree.removed {
                next.removeValue(forKey: ref)
            }
            for node in tree.nodes {
                next[node.ref] = node
            }
            return next
        }
    }

    /// Invalidates cached observations for a target (e.g. window closed or AXObserver invalidated),
    /// while preserving `nextRefNumber` so retired ref IDs are STILL never reused in this host generation.
    public func invalidate(target: Target) {
        lock.lock()
        defer { lock.unlock() }
        guard var scope = scopes[target] else { return }
        scope.observations.removeAll()
        scope.observationOrder.removeAll()
        scope.activeIdentityToRef.removeAll()
        scope.controls.removeAll()
        scopes[target] = scope
    }

    private static func applyLineBudget(
        _ nodes: [AXNode],
        budget: Int?,
        alreadyTruncated: Bool
    ) -> ([AXNode], Bool) {
        guard let budget, nodes.count > budget else {
            return (nodes, alreadyTruncated)
        }
        return (Array(nodes.prefix(budget)), true)
    }
}
