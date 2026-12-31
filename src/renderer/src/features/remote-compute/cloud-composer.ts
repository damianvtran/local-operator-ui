/**
 * The cloud runner speaks mobile SessionProjection. Adapt only its readings to
 * the desktop strip, not the entire canonical session: an invented desktop
 * snapshot would also advertise local commands, a local cwd and a local feed.
 */
import type { CloudSessionSummary } from "@shared/cloud-types";
import type {
	CanonicalFrontendState,
	CanonicalModel,
} from "../../../../shared/desktop-session-contract";
import { rung, spendChannelsUsable } from "../chat/session-status/session-cost";

const passRoute = /^radient\//;
type Raw = Record<string, unknown>;
const object = (raw: unknown): Raw =>
	raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Raw) : {};
const text = (raw: unknown) => (typeof raw === "string" ? raw.trim() : "");
const reading = (raw: unknown) =>
	typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : null;
function levels(raw: unknown): string[] {
	return Array.isArray(raw) ? [...new Set(raw.map(text).filter(Boolean))] : [];
}

export type CloudSettings = {
	models: Array<{
		provider: string;
		selector: string;
		modelId: string;
		name: string;
		vendor: string;
		efforts: string[];
	}>;
	teams: Array<{
		name: string;
		label: string;
		description: string;
		source: "local" | "cloud";
	}>;
	degraded: boolean;
};

/** Keep model IDs opaque. A provider filter never rewrites a routed ID on send. */
export function cloudSettings(raw: unknown): CloudSettings {
	const data = object(raw);
	const models: CloudSettings["models"] = [];
	const teams = new Map<string, CloudSettings["teams"][number]>();
	const ids = new Set<string>();
	for (const item of Array.isArray(data.models) ? data.models : []) {
		const row = object(item);
		const modelId = text(row.model_id);
		const provider = text(row.provider);
		const selector = `${provider}/${modelId}`;
		if (
			!provider ||
			provider.includes("/") ||
			!modelId ||
			row.connected !== true ||
			ids.has(selector)
		)
			continue;
		ids.add(selector);
		models.push({
			provider,
			selector,
			modelId,
			name: text(row.name) || text(row.label) || modelId,
			vendor:
				provider === "radient" && modelId.includes("/")
					? modelId.split("/")[0]
					: provider,
			efforts: levels(row.efforts),
		});
	}
	for (const item of Array.isArray(data.teams) ? data.teams : []) {
		const row = object(item);
		const name = text(row.name);
		const source = row.source === "local" ? "local" : "cloud";
		// A matching team already on the runner always wins, independent of
		// catalogue order. Never request a local transfer for that name.
		if (!name || (source === "local" && teams.has(name))) continue;
		teams.set(name, {
			name,
			source,
			label: text(row.label) || name,
			description: text(row.description),
		});
	}
	return {
		models,
		teams: Array.from(teams.values()),
		degraded: data.degraded === true,
	};
}

export type CloudDuration = { banked: number; startedAt: number | null };
/**
 * Older runners publish a phase age, not the desktop's banked session clock.
 * Count observed streaming intervals only, carrying one edge across changes
 * of phase and through reconnects. Never count a sleeping workspace or idle
 * time between turns. A reattach can date at least the current phase.
 */
export function advanceCloudDuration(
	previous: CloudDuration,
	running: boolean,
	phaseAge: unknown,
	now: number,
): CloudDuration {
	if (running === (previous.startedAt !== null)) return previous;
	if (running)
		return {
			banked: previous.banked,
			startedAt: now - (reading(phaseAge) ?? 0),
		};
	return {
		banked: previous.banked + Math.max(0, now - (previous.startedAt ?? now)),
		startedAt: null,
	};
}

export function cloudComposerFrontend(
	sessionId: string,
	summary: CloudSessionSummary | undefined,
	projection: Raw | null,
	duration: CloudDuration,
	settings?: CloudSettings,
): CanonicalFrontendState {
	const p = projection ?? {};
	const usage = object(p.usage);
	const identity = object(p.effective_identity);
	const selector = text(p.model_selector);
	const split = selector.indexOf("/");
	const provider = split > 0 ? selector.slice(0, split) : "radient";
	const id =
		split > 0
			? selector.slice(split + 1)
			: selector ||
				(summary?.model ?? "").replace(passRoute, "") ||
				text(p.model_label);
	const option = settings?.models.find(
		(candidate) => candidate.provider === provider && candidate.modelId === id,
	);
	const ladder = levels(p.effort_ladder);
	const model: CanonicalModel | null = id
		? {
				provider,
				model_id: id,
				display_name: option?.name,
				reasoning_effort: text(p.effort) || null,
				reasoning_efforts: ladder.length ? ladder : (option?.efforts ?? []),
			}
		: null;
	const childCosts: Record<string, number> = {};
	for (const [key, value] of Object.entries(object(p.child_costs))) {
		const amount = reading(value);
		if (amount !== null) childCosts[key] = amount;
	}
	return {
		session_id: sessionId,
		sequence: 0,
		state_version: 0,
		epoch: "",
		generation: 0,
		cwd: "",
		conversation_title: summary?.title ?? "",
		conversation_title_user_set: false,
		conversation_title_forked: false,
		goal: "",
		active_agent: text(identity.speaker),
		active_team: text(identity.team),
		selected_model: model,
		effective_model: model,
		streaming: p.streaming === true,
		pending_gate: null,
		history_cursor: null,
		live_events: [],
		queued_steering: [],
		jobs: [],
		todos: [],
		wakes: [],
		monitors: [],
		mcp_servers: [],
		model_catalogue: [],
		context_tokens: reading(p.context_tokens),
		context_window: reading(p.context_window),
		context_is_estimate:
			typeof p.context_is_estimate === "boolean" ? p.context_is_estimate : null,
		context_breakdown: null,
		cumulative_parent_cost: reading(p.cumulative_parent_cost),
		subagent_cost: reading(p.subagent_cost),
		subagent_cost_knowledge:
			p.subagent_cost_knowledge == null
				? null
				: rung(p.subagent_cost_knowledge),
		child_costs: childCosts,
		cost_knowledge: rung(p.cost_knowledge),
		spend_channels: spendChannelsUsable(p.spend_channels)
			? p.spend_channels
			: null,
		last_usage: {
			input_tokens: reading(usage.input_tokens),
			output_tokens: reading(usage.output_tokens),
		},
		active_duration_s: reading(p.active_duration_s) ?? duration.banked,
		activity_started_at:
			duration.startedAt === null
				? null
				: (reading(p.activity_started_at) ?? duration.startedAt),
	};
}
