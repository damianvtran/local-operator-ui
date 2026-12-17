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

    /// Issues refs in preorder and builds either a full tree or a diff against `baseObservationId`.
    /// Returns both the wire `AXTree` and the mapping `ref -> identityKey` for `ax_action` lookup.
    public func buildTree(
        target: Target,
        observationId: String,
        rawNodes: [RawAXNode],
        requestedDiff: Bool,
        baseObservationId: String?,
        lineBudget: Int? = nil,
        truncated: Bool = false
    ) -> (tree: AXTree, refToIdentity: [String: String]) {
        lock.lock()
        defer { lock.unlock() }

        var scope = scopes[target] ?? TargetScope()

        // Assign refs: keep existing ref only if that identity is STILL active from the
        // previous snapshot; once retired, an identity gets a fresh monotonic ref so retired
        // IDs are never resurrected or reused.
        var newIdentityToRef: [String: String] = [:]
        var refToIdentity: [String: String] = [:]
        var orderedNodes: [AXNode] = []
        orderedNodes.reserveCapacity(rawNodes.count)

        for raw in rawNodes {
            let ref: String
            if let existing = scope.activeIdentityToRef[raw.identityKey], newIdentityToRef[raw.identityKey] == nil {
                ref = existing
            } else {
                ref = "e\(scope.nextRefNumber)"
                scope.nextRefNumber += 1
            }
            newIdentityToRef[raw.identityKey] = ref
            refToIdentity[ref] = raw.identityKey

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
