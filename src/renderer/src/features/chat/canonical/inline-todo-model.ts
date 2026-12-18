import {
	IMPLICIT_PHASE_NAME,
	type TodoItemView,
	type TodoPhaseView,
	type TodoPlan,
	deriveTodoPhase,
	todoPlan,
} from "../components/run-details/run-detail-model";
import type { TranscriptRecord } from "./transcript-reducer";
import { isTerminalMarker } from "./turn-segments";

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

export type TodoSpan = Extract<TranscriptRecord, { kind: "collapsed_segment" }>;
export type TurnTodos = { owner: string; anchor: string; plan: TodoPlan };
const mutations = new Set(["init", "add", "done", "block", "drop", "start"]);

// The snapshot and the receipts travel independently. One shared title is
// not identity: phases, position and repeated titles all survive a status edit.
function sameTasks(
	left: TodoPhaseView[],
	right: TodoPhaseView[],
	includeState = false,
): boolean {
	return (
		left.length === right.length &&
		left.every((group, index) => {
			const other = right[index];
			return (
				group.name === other.name &&
				group.items.length === other.items.length &&
				group.items.every((item, i) => {
					const next = other.items[i];
					return (
						item.text === next.text &&
						(!includeState ||
							(item.status === next.status &&
								item.reason === next.reason &&
								Boolean(item.active) === Boolean(next.active)))
					);
				})
			);
		})
	);
}

// A token, unrelated tool or peer receipt cannot change a plan. Keep the
// immutable inputs to replay, not the entire transcript, between updates.
export function todoInput(record: TranscriptRecord) {
	return (
		record.kind === "user" ||
		isTerminalMarker(record) ||
		record.kind === "collapsed_segment" ||
		(record.kind === "tool" && record.toolName === "todo")
	);
}

// A repeated frontend frame can carry entirely new objects. Equality here
// includes the status (unlike matching a replay to a newer wire snapshot).
export function samePlans(before: TurnTodos[], after: TurnTodos[]) {
	return (
		before.length === after.length &&
		before.every((turn, index) => {
			const next = after[index];
			return (
				turn.owner === next.owner &&
				turn.anchor === next.anchor &&
				sameTasks(turn.plan.todos, next.plan.todos, true)
			);
		})
	);
}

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
		shape: TodoPhaseView[] | null;
		spans: TodoSpan[];
		witness: string[];
	};
	let current: Snapshot | undefined;
	let latestWriter: Snapshot | undefined;
	const turns: Snapshot[] = [];
	const write = (user: string, anchor: string) => {
		if (!current) {
			current = {
				owner: user,
				anchor,
				phases,
				shape: phases,
				spans: [],
				witness: [],
			};
			turns.push(current);
		}
		// The last plan mutation owns its disclosure. Moving it to an arbitrary
		// later call lets a peer or wake drag hours-old work into the live tail.
		current.anchor = anchor;
		current.phases = phases;
		latestWriter = current;
		return current;
	};
	for (const record of records) {
		if (record.kind === "user") {
			lastUser = record.id;
			owner = record.busyEcho ? null : record.id;
			current = undefined;
			continue;
		}
		if (isTerminalMarker(record)) owner = null;
		if (record.kind === "collapsed_segment") {
			// The cold page has a histogram, not an ordered replay. It proves
			// ownership only if at least one mutation must have succeeded even
			// when every failure was a todo. An unknown later writer breaks the
			// link back to the old turn. A view doesn't write anything.
			const buckets = record.actionBuckets.filter(
				(bucket) =>
					bucket.name === "todo" && bucket.op !== "view" && bucket.count > 0,
			);
			if (!buckets.length) continue;
			const writes = buckets.reduce(
				(n, bucket) => n + (mutations.has(bucket.op ?? "") ? bucket.count : 0),
				0,
			);
			phases = null;
			if (
				!owner ||
				writes <= record.failedCount ||
				!record.complete ||
				record.partial
			) {
				latestWriter = undefined;
				continue;
			}
			const turn = write(owner, record.id);
			if (buckets.some(({ op }) => op === "init") && record.failedCount === 0)
				turn.spans = [];
			turn.spans.push(record);
			if (buckets.some(({ op }) => op === "init" || op === "add"))
				turn.shape = null;
			continue;
		}
		if (record.kind !== "tool" || record.toolName !== "todo") continue;
		// A new list may reach frontend before the corresponding tool end.
		// In particular a condensed previous turn has no titles to compare.
		if (
			record.phase !== "done" &&
			record.args?.op === "init" &&
			current !== latestWriter
		)
			latestWriter = undefined;
		if (
			record.phase !== "done" ||
			record.stopped ||
			record.neverSent ||
			record.notRunKind
		)
			continue;
		const { args, details } = record;
		const op = args?.op ?? details?.op;
		if (op === "view") continue;
		if (typeof op !== "string" || !mutations.has(op)) {
			// A stripped row can be a mutation. Until the arguments arrive,
			// neither the next replay nor the last known owner can assume it wasn't.
			phases = null;
			latestWriter = undefined;
			continue;
		}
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
		const turn = write(owner, record.id);
		// A mixed miss invalidates the replayed statuses, not the shape. Only
		// an init/add can change which titles the snapshot should contain.
		if (phases || op === "init" || op === "add") turn.shape = phases;
		if (op === "init") turn.spans = [];
		turn.witness = strings(details?.resolved ?? args?.items);
	}
	const plans: TurnTodos[] = [];
	const deferred: Pick<Snapshot, "owner" | "anchor" | "spans">[] = [];
	const canonical =
		latestWriter && wire?.length ? wire.map(deriveTodoPhase) : null;
	// Only use title witnesses for partial histories with no replayable init.
	const matches = (turn: Snapshot, wire: TodoPhaseView[]) => {
		if (turn.shape) return sameTasks(turn.shape, wire);
		if (turn.spans.length) return true;
		const titles = new Set(
			wire.flatMap((group) => group.items.map((item) => item.text)),
		);
		return (
			turn.witness.length > 0 && turn.witness.every((text) => titles.has(text))
		);
	};
	for (const turn of turns) {
		const snapshot =
			turn === latestWriter && canonical && matches(turn, canonical)
				? canonical
				: turn.phases;
		if (!snapshot) {
			// A newer plan superseded the only session snapshot. The histogram
			// has no task totals. Offer the scoped load, never a guessed count.
			if (turn.spans.length) deferred.push(turn);
			continue;
		}
		const plan = todoPlan(snapshot);
		if (plan.totalTodos)
			plans.push({ owner: turn.owner, anchor: turn.anchor, plan });
	}
	return { plans, deferred, lastUser, owner };
}

/** Six rows fit the reference's recent, parallel and upcoming work. Focus and
 * blockers have priority, not an exemption: a long wait list must still leave
 * room for the conversation. Expansion restores all items in plan order. */
export function todoPreview(plan: TodoPlan) {
	const all = plan.todos.flatMap((phase) => phase.items);
	const pending = all.filter((item) => item.status === "pending");
	const focus = new Set(pending.filter((item) => item.active));
	if (!focus.size && pending.length) focus.add(pending[0]);
	const keep = new Set<TodoItemView>();
	const blocked = all.filter((item) => item.status === "blocked");
	const closed = all
		.filter((item) => item.status === "done" || item.status === "dropped")
		.reverse();
	for (const item of [
		...focus,
		...blocked,
		...closed.slice(0, 2),
		...pending,
		...closed,
	]) {
		if (keep.size >= 6) break;
		keep.add(item);
	}
	return { focus, keep, hidden: all.length - keep.size };
}
