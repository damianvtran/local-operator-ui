//! Incremental Accessibility (AX) tree diff engine.
//!
//! WHY RETIRED REFS ARE NEVER REUSED:
//! If an agent sends `ax_action(ref="e4")` based on an observation taken 200ms
//! ago, reusing `"e4"` for a newly appeared control (e.g. a Delete button that
//! replaced a Cancel button) would execute the action on the wrong control.
//! Therefore each target scope uses a monotonically increasing counter `e1..eN`
//! for the lifetime of the host generation.

use std::collections::{HashMap, HashSet};

use crate::protocol::{Node, Rect, Target, Tree};

/// Raw accessibility node captured by a platform backend prior to ref assignment.
#[derive(Debug, Clone, PartialEq)]
pub struct RawAxNode {
    /// Stable platform-local identity path (e.g. Win32 UIA RuntimeId or AT-SPI2 object path).
    pub stable_key: String,
    pub parent_stable_key: Option<String>,
    pub index: i64,
    pub role: String,
    pub name: String,
    pub value: Option<String>,
    pub enabled: bool,
    pub focused: bool,
    pub bounds: Option<Rect>,
    pub actions: Vec<String>,
    pub redacted: bool,
}

#[derive(Debug, Clone)]
struct TargetScope {
    next_id: u64,
    key_to_ref: HashMap<String, String>,
    ref_to_key: HashMap<String, String>,
}

impl TargetScope {
    fn new() -> Self {
        Self {
            next_id: 1,
            key_to_ref: HashMap::new(),
            ref_to_key: HashMap::new(),
        }
    }

    fn assign_ref(&mut self, stable_key: &str) -> String {
        if let Some(existing) = self.key_to_ref.get(stable_key) {
            return existing.clone();
        }
        let assigned = format!("e{}", self.next_id);
        self.next_id += 1;
        self.key_to_ref.insert(stable_key.to_string(), assigned.clone());
        self.ref_to_key.insert(assigned.clone(), stable_key.to_string());
        assigned
    }

    fn retire_missing(&mut self, live_keys: &HashSet<String>) {
        let stale: Vec<String> = self
            .key_to_ref
            .keys()
            .filter(|k| !live_keys.contains(*k))
            .cloned()
            .collect();
        for key in stale {
            if let Some(r) = self.key_to_ref.remove(&key) {
                self.ref_to_key.remove(&r);
            }
        }
    }
}

#[derive(Debug, Clone)]
struct CachedObservation {
    target: Target,
    nodes_by_ref: HashMap<String, Node>,
}

/// Manages ref allocation and diff calculation across observations.
#[derive(Debug, Default)]
pub struct AxDiffEngine {
    scopes: HashMap<Target, TargetScope>,
    cache: HashMap<String, CachedObservation>,
    cache_order: Vec<String>,
}

const MAX_CACHED_OBSERVATIONS: usize = 64;

impl AxDiffEngine {
    pub fn new() -> Self {
        Self::default()
    }

    /// Resolve a node ref (`e1`, `e2`, ...) back to its platform `stable_key`
    /// if the node is still live in `target`'s current scope.
    pub fn resolve_stable_key(&self, target: &Target, node_ref: &str) -> Option<&str> {
        self.scopes
            .get(target)
            .and_then(|s| s.ref_to_key.get(node_ref))
            .map(String::as_str)
    }

    /// Produce either a `full` or `diff` `Tree`, caching the full snapshot under `observation_id`.
    ///
    /// Falls back to `kind: "full"`, `base_observation_id: None` whenever:
    /// - `want_diff` is false (`mode == "ax"`)
    /// - `base_observation_id` is absent or evicted from cache
    /// - the cached base belongs to a different `Target`
    /// - the diff payload (`removed.len() + changed.len()`) would be >= the full tree size
    ///   or exceed `line_budget` when a full truncated tree fits better
    pub fn build_tree(
        &mut self,
        observation_id: &str,
        target: &Target,
        raw_nodes: Vec<RawAxNode>,
        want_diff: bool,
        base_observation_id: Option<&str>,
        line_budget: Option<usize>,
    ) -> Tree {
        let scope = self.scopes.entry(target.clone()).or_insert_with(TargetScope::new);
        let live_keys: HashSet<String> = raw_nodes.iter().map(|n| n.stable_key.clone()).collect();
        // Retire keys that disappeared BEFORE assigning so retired refs are never reused.
        scope.retire_missing(&live_keys);

        // First assign refs to every live node so parent references resolve cleanly.
        for raw in &raw_nodes {
            scope.assign_ref(&raw.stable_key);
        }

        let mut all_nodes = Vec::with_capacity(raw_nodes.len());
        for raw in raw_nodes {
            let node_ref = scope.assign_ref(&raw.stable_key);
            let parent = raw
                .parent_stable_key
                .as_ref()
                .and_then(|pk| scope.key_to_ref.get(pk))
                .cloned();
            all_nodes.push(Node {
                node_ref,
                parent,
                index: raw.index,
                role: raw.role,
                name: raw.name,
                value: if raw.redacted { None } else { raw.value },
                enabled: raw.enabled,
                focused: raw.focused,
                bounds: raw.bounds,
                actions: raw.actions,
                redacted: raw.redacted,
            });
        }

        let budget = line_budget.unwrap_or(usize::MAX).max(1);
        let full_truncated = all_nodes.len() > budget;
        let full_nodes: Vec<Node> = if full_truncated {
            all_nodes.iter().take(budget).cloned().collect()
        } else {
            all_nodes.clone()
        };

        let current_map: HashMap<String, Node> = full_nodes
            .iter()
            .map(|n| (n.node_ref.clone(), n.clone()))
            .collect();

        let tree = if want_diff {
            if let Some(base_id) = base_observation_id {
                if let Some(base) = self.cache.get(base_id) {
                    if &base.target == target {
                        let mut removed: Vec<String> = base
                            .nodes_by_ref
                            .keys()
                            .filter(|r| !current_map.contains_key(*r))
                            .cloned()
                            .collect();
                        removed.sort();

                        let mut changed: Vec<Node> = full_nodes
                            .iter()
                            .filter(|n| match base.nodes_by_ref.get(&n.node_ref) {
                                Some(prev) => prev != *n,
                                None => true,
                            })
                            .cloned()
                            .collect();

                        let diff_cost = removed.len() + changed.len();
                        let oversized = diff_cost > budget || (!full_nodes.is_empty() && diff_cost >= full_nodes.len());
                        if !oversized {
                            changed.truncate(budget);
                            Tree {
                                kind: "diff".to_string(),
                                base_observation_id: Some(base_id.to_string()),
                                nodes: changed,
                                removed,
                                truncated: full_truncated,
                            }
                        } else {
                            Tree {
                                kind: "full".to_string(),
                                base_observation_id: None,
                                nodes: full_nodes,
                                removed: Vec::new(),
                                truncated: full_truncated,
                            }
                        }
                    } else {
                        Tree {
                            kind: "full".to_string(),
                            base_observation_id: None,
                            nodes: full_nodes,
                            removed: Vec::new(),
                            truncated: full_truncated,
                        }
                    }
                } else {
                    Tree {
                        kind: "full".to_string(),
                        base_observation_id: None,
                        nodes: full_nodes,
                        removed: Vec::new(),
                        truncated: full_truncated,
                    }
                }
            } else {
                Tree {
                    kind: "full".to_string(),
                    base_observation_id: None,
                    nodes: full_nodes,
                    removed: Vec::new(),
                    truncated: full_truncated,
                }
            }
        } else {
            Tree {
                kind: "full".to_string(),
                base_observation_id: None,
                nodes: full_nodes,
                removed: Vec::new(),
                truncated: full_truncated,
            }
        };

        // Store the current observation snapshot for subsequent diff requests.
        if !self.cache.contains_key(observation_id) {
            self.cache_order.push(observation_id.to_string());
        }
        self.cache.insert(
            observation_id.to_string(),
            CachedObservation {
                target: target.clone(),
                nodes_by_ref: current_map,
            },
        );
        while self.cache_order.len() > MAX_CACHED_OBSERVATIONS {
            let oldest = self.cache_order.remove(0);
            self.cache.remove(&oldest);
        }

        tree
    }

    pub fn get_observation_target(&self, observation_id: &str) -> Option<&Target> {
        self.cache.get(observation_id).map(|c| &c.target)
    }

    pub fn get_node(&self, observation_id: &str, node_ref: &str) -> Option<&Node> {
        self.cache
            .get(observation_id)
            .and_then(|c| c.nodes_by_ref.get(node_ref))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn raw(key: &str, parent: Option<&str>, index: i64, name: &str) -> RawAxNode {
        RawAxNode {
            stable_key: key.to_string(),
            parent_stable_key: parent.map(str::to_string),
            index,
            role: "button".to_string(),
            name: name.to_string(),
            value: None,
            enabled: true,
            focused: false,
            bounds: None,
            actions: vec!["press".to_string()],
            redacted: false,
        }
    }

    #[test]
    fn assigns_strict_e_refs_computes_diffs_and_never_reuses_retired_ids() {
        let mut engine = AxDiffEngine::new();
        let target = Target {
            app_id: "com.example.app".to_string(),
            window_id: Some("w1".to_string()),
        };

        let t1 = engine.build_tree(
            "obs1",
            &target,
            vec![
                raw("root", None, 0, "Main"),
                raw("btn_a", Some("root"), 0, "Save"),
                raw("btn_b", Some("root"), 1, "Cancel"),
                raw("btn_c", Some("root"), 2, "Help"),
            ],
            false,
            None,
            None,
        );
        assert_eq!(t1.kind, "full");
        assert_eq!(t1.nodes[0].node_ref, "e1");
        assert_eq!(t1.nodes[1].node_ref, "e2");
        assert_eq!(t1.nodes[2].node_ref, "e3");
        assert_eq!(t1.nodes[3].node_ref, "e4");

        // Remove btn_b (e3), keep root/btn_a/btn_c unchanged -> diff with removed=["e3"], nodes=[]
        let t2 = engine.build_tree(
            "obs2",
            &target,
            vec![
                raw("root", None, 0, "Main"),
                raw("btn_a", Some("root"), 0, "Save"),
                raw("btn_c", Some("root"), 2, "Help"),
            ],
            true,
            Some("obs1"),
            None,
        );
        assert_eq!(t2.kind, "diff");
        assert_eq!(t2.base_observation_id.as_deref(), Some("obs1"));
        assert_eq!(t2.removed, vec!["e3"]);
        assert!(t2.nodes.is_empty());

        // Re-introducing a new control with key "btn_b" must receive a fresh ref e5, never e3.
        let t3 = engine.build_tree(
            "obs3",
            &target,
            vec![
                raw("root", None, 0, "Main"),
                raw("btn_a", Some("root"), 0, "Save"),
                raw("btn_c", Some("root"), 2, "Help"),
                raw("btn_b", Some("root"), 1, "Delete"),
            ],
            true,
            Some("obs2"),
            None,
        );
        assert_eq!(t3.kind, "diff");
        assert_eq!(t3.nodes.len(), 1);
        assert_eq!(t3.nodes[0].node_ref, "e5");
        assert_eq!(t3.nodes[0].name, "Delete");

        // Missing base_observation_id falls back cleanly to full.
        let t4 = engine.build_tree(
            "obs4",
            &target,
            vec![raw("root", None, 0, "Main")],
            true,
            Some("does-not-exist"),
            None,
        );
        assert_eq!(t4.kind, "full");
        assert_eq!(t4.base_observation_id, None);
    }

    #[test]
    fn target_change_falls_back_to_full() {
        let mut engine = AxDiffEngine::new();
        let target_a = Target {
            app_id: "app.a".to_string(),
            window_id: None,
        };
        let target_b = Target {
            app_id: "app.b".to_string(),
            window_id: None,
        };
        engine.build_tree("obs_a", &target_a, vec![raw("r", None, 0, "A")], false, None, None);
        let tb = engine.build_tree(
            "obs_b",
            &target_b,
            vec![raw("r", None, 0, "B")],
            true,
            Some("obs_a"),
            None,
        );
        assert_eq!(tb.kind, "full");
        assert_eq!(tb.base_observation_id, None);
    }
}
