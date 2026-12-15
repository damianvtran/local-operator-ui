import {
	IMPLICIT_PHASE_NAME,
	type TodoItemView,
	type TodoPhaseView,
	type TodoPlan,
	deriveTodoPhase,
	todoPlan,
} from "../components/run-details/run-detail-model";
import type { TranscriptRecord } from "./transcript-reducer";
import { QUIET_TURN_TOOL, isTerminalMarker } from "./turn-segments";

type Fields = Record<string, unknown>;

function strings(value: unknown): string[] {
	return Array.isArray(value) &&
		value.every((item) => typeof item === "string" && item.trim())
		? value.map((item: string) => item.trim())
		: [];
}

function phase(name: unknown, items: string[]): TodoPhaseView {
	return deriveTodoPhase({
		name,
		items: items.map((text) => ({ text, status: "pending" })),
	});
}

/** Replay only the structured, successful mutations the reader actually has.
 * A truncated history can lack its init. Never infer missing tasks or outcomes
 * from the localized (and possibly truncated) receipt text. */
function replay(
	previous: TodoPhaseView[] | null,
	op: string,
	args: Fields,
	details: Fields | null | undefined,
): TodoPhaseView[] | null {
	const items = strings(
		details?.op === op && details.resolved != null
			? details.resolved
			: args.items,
	);
	const name = typeof args.phase === "string" ? args.phase.trim() : "";
	if (op === "init") {
		if (!Array.isArray(args.phases) || !args.phases.length)
			return items.length ? [phase(null, items)] : null;
		const phases: TodoPhaseView[] = [];
		for (const group of args.phases) {
			const texts = strings(group?.items);
			if (typeof group?.phase !== "string" || !texts.length) return null;
			phases.push(phase(group.phase, texts));
		}
		return phases;
	}
	if (!previous) return null;
	const named = previous.find(
		(group) =>
			(group.name ?? IMPLICIT_PHASE_NAME) === (name || IMPLICIT_PHASE_NAME),
	);
	if (op === "add") {
		if (!items.length) return null;
		const group = named ?? phase(name, []);
		if (!named) previous.push(group);
		for (const text of items) {
			if (
				!group.items.some(
					(item) => item.text === text && item.status === "pending",
				)
			) {
				group.items.push({ text, status: "pending", reason: null });
			}
		}
		return previous;
	}
	const all = previous.flatMap((group) => group.items);
	const target = op === "done" ? "done" : op === "drop" ? "dropped" : "blocked";
	const matched = new Set<TodoItemView>();
	if (op === "start") {
		if (!items.length) return null;
		const scope = name ? (named?.items ?? []) : all;
		for (const text of items) {
			const matches = scope.filter(
				(item) => item.text === text && item.status === "pending",
			);
			if (matches.length !== 1) return null;
			matched.add(matches[0]);
		}
		for (const item of all) item.active = matched.has(item);
		return previous;
	}
	if (name && !strings(args.items).length) {
		if (!named) return null;
		for (const item of named.items) {
			if (item.status === "pending" || item.status === "blocked")
				matched.add(item);
		}
	} else {
		if (!items.length) return null;
		// As in core's _match_todos, resolve the entire batch before changing
		// any status. A scoped block on duplicate titles cannot be replayed.
		for (const text of items) {
			const matches = all.filter((item) => item.text === text);
			if (!matches.length || (op === "block" && matches.length > 1))
				return null;
			matched.add(matches.find((item) => item.status !== target) ?? matches[0]);
		}
	}
	for (const item of matched) {
		item.status = target;
		item.active = false;
		item.reason =
			target === "blocked" && typeof args.reason === "string"
				? args.reason.trim()
				: null;
	}
	return previous;
}

export type TurnTodos = { owner: string; anchor: string; plan: TodoPlan };
const mutations = new Set(["init", "add", "done", "block", "drop", "start"]);

/** Work runs can span a sent follow-up; plans cannot. The last successful
 * writer owns frontend.todos, even when a newer prompt only reads the list.
 * Older turns get their own snapshot, never the session's current list. */
export function projectTurnTodos(
	records: readonly TranscriptRecord[],
	wire?: readonly Fields[],
) {
	let owner: string | null = null;
	let lastUser: string | null = null;
	let phases: TodoPhaseView[] | null = null;
	type Snapshot = {
		owner: string;
		anchor: string;
		phases: TodoPhaseView[] | null;
		witness: string[];
	};
	let current: Snapshot | undefined;
	let latestWriter: Snapshot | undefined;
	const turns: Snapshot[] = [];
	for (const record of records) {
		if (record.kind === "user") {
			lastUser = record.id;
			owner = record.busyEcho ? null : record.id;
			current = undefined;
			continue;
		}
		if (isTerminalMarker(record)) owner = null;
		if (record.kind !== "tool" || record.toolName === QUIET_TURN_TOOL) continue;
		if (current && owner) current.anchor = record.id;
		if (
			record.toolName !== "todo" ||
			record.phase !== "done" ||
			record.stopped ||
			record.neverSent ||
			record.notRunKind
		)
			continue;
		const { args, details } = record;
		const op = args?.op ?? details?.op;
		if (typeof op !== "string" || !mutations.has(op)) continue;
		if (record.isError) {
			// A mixed miss can apply *some* tasks. Only the authoritative snapshot
			// knows which; do not invent a new owner or replay the whole batch.
			if (op === "done" || op === "block" || op === "drop") {
				phases = null;
				if (current) current.phases = null;
			}
			continue;
		}
		if (!owner) {
			// A cut head or an unclaimed invocation is not a continuation of the
			// previous reader-visible turn, even if it rewrote the session list.
			latestWriter = undefined;
			phases = null;
			continue;
		}
		if (!current && phases && op !== "init") {
			// Copy once at a turn boundary, not once per item update.
			phases = phases.map((group) => ({
				...group,
				items: group.items.map((item) => ({ ...item })),
			}));
		}
		phases = replay(phases, op, args ?? {}, details);
		if (!current) {
			current = { owner, anchor: record.id, phases, witness: [] };
			turns.push(current);
		} else current.phases = phases;
		latestWriter = current;
		// The mutation and frontend snapshot travel on different channels. A
		// new init can precede its receipt (or vice versa); never assign the
		// previous turn's titles to this one, or this one's to the previous.
		const titles = strings(details?.resolved ?? args?.items);
		if (op === "init" && phases)
			current.witness = phases.flatMap((group) =>
				group.items.map((item) => item.text),
			);
		else if (titles.length) current.witness = titles;
	}
	const plans: TurnTodos[] = [];
	const canonical =
		latestWriter && wire?.length ? wire.map(deriveTodoPhase) : null;
	const titles = new Set(
		canonical?.flatMap((group) => group.items.map((item) => item.text)),
	);
	for (const turn of turns) {
		const snapshot =
			turn === latestWriter &&
			canonical &&
			turn.witness.length &&
			turn.witness.every((text) => titles.has(text))
				? canonical
				: turn.phases;
		if (!snapshot) continue;
		const plan = todoPlan(snapshot);
		if (plan.totalTodos)
			plans.push({ owner: turn.owner, anchor: turn.anchor, plan });
	}
	return { plans, lastUser, owner };
}

/** Keep the entire six-step reference visible: two recent completions, two
 * parallel tasks and two next actions. Explicit parallel work and blockers are
 * never displaced by the preview budget. Expansion restores original order. */
export function todoPreview(plan: TodoPlan) {
	const all = plan.todos.flatMap((phase) => phase.items);
	const pending = all.filter((item) => item.status === "pending");
	const focus = new Set(pending.filter((item) => item.active));
	if (!focus.size && pending.length) focus.add(pending[0]);
	const keep = new Set([
		...focus,
		...all.filter((item) => item.status === "blocked"),
	]);
	const closed = all
		.filter((item) => item.status === "done" || item.status === "dropped")
		.reverse();
	for (const item of [...closed.slice(0, 2), ...pending, ...closed]) {
		if (keep.size >= 6) break;
		keep.add(item);
	}
	return { focus, keep, hidden: all.length - keep.size };
}
