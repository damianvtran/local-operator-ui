import { t } from "@shared/i18n";
import type {
	CanonicalSessionRow,
	ChatDraft,
} from "@shared/store/canonical-sessions-store";
import {
	FIRST_SEND,
	type SidebarRow,
	isRunningRow,
} from "./chat-list-sections";
import { SEPARATOR } from "./components/slash-token";

/** A local press is not owner status. The receipt outlives the composer's
 * draft (which can retire before a single status or name has arrived) but
 * never a renderer restart. Identity is per admission, not the reusable
 * team/agent draft key or the currently selected pane. */
export type FirstSend = {
	key: string;
	requestId: string;
	createId: string;
	submittedAt: number;
	warmId?: string;
	sessionId?: string;
	admittedAt?: number;
	busyAt?: number;
	firstUserAt?: number;
	/** Only while a local cold create has no id; never match by label. */
	coldCreate?: { listed: ReadonlySet<string>; target: ChatDraft["target"] };
	opener: string;
	title?: string;
};
export type FirstSends = Readonly<Record<string, FirstSend>>;

// The desktop catalogue's `name` is NOT necessarily a stored title. Without
// one, resume.session_name uses _condense(user_row_text(opener), 64). Match
// only that exact fallback, never arbitrary title prefixes or `preview`
// (the last assistant reply). This comparison key never supplies UI copy.
const NAME_MAX_CHARS = 64;
const TRAILING = /[ ,.;:]+$/u;
export function openerLabel(text: string): string {
	// Python counts Unicode code points, not UTF-16 units. Stop as soon as
	// the word-boundary cut is known, even for a multi-megabyte paste.
	const chars: string[] = [];
	let gap = false;
	// resume.NAME_SCAN_CHARS also bounds pathological whitespace-only runs.
	for (const char of text.slice(0, 64_000)) {
		if (SEPARATOR.test(char)) {
			gap = !!chars.length;
			continue;
		}
		if (gap) chars.push(" ");
		gap = false;
		chars.push(char);
		if (chars.length > NAME_MAX_CHARS) break;
	}
	if (chars.length <= NAME_MAX_CHARS) return chars.join("");
	const cut = chars.slice(0, NAME_MAX_CHARS - 1);
	const word = cut.lastIndexOf(" ");
	return `${(word >= NAME_MAX_CHARS - 12 ? cut.slice(0, word) : cut).join("").replace(TRAILING, "")}…`;
}

/** A turn can finish or be steered before its name arrives. Only the two
 * comparison strings follow the row then, never a request, slot or clock.
 * The symbol is renderer-local and disappears with catalogue membership. */
export const FIRST_SEND_NAME = Symbol("first-send-name");
export type FirstSendName = Pick<FirstSend, "opener" | "title">;

export function firstSendTitle(
	start: FirstSend | undefined,
	row?: CanonicalSessionRow,
): string | undefined {
	const name = start ?? row?.[FIRST_SEND_NAME];
	if (!name) return undefined;
	return name.title || t("ui.chat.header.new_chat");
}

/**
 * Exact placeholder condition behind `firstSendTitle`'s "New chat" fallback:
 * a first-send name receipt exists but no distinct title has landed yet. Never
 * compare display strings (locale, custom New-chat label) to test it.
 */
export function firstSendTitleUnresolved(
	start: FirstSend | undefined,
	row?: CanonicalSessionRow,
): boolean {
	const name = start ?? row?.[FIRST_SEND_NAME];
	return !!name && !name.title;
}

export function sessionStart(
	starts: FirstSends,
	id?: string,
	draft?: ChatDraft,
): FirstSend | undefined {
	if (!id) return draft && starts[draft.admissionRequestId];
	return Object.values(starts).find(
		(start) => (start.sessionId ?? start.warmId) === id,
	);
}

/** A catalogue name can be the opener; a live title is journalled, even
 * if somebody explicitly chose those same words. Never replace a real
 * name with an empty read or a fallback. Neither a completion receipt nor
 * the assistant's preview says anything about the separate naming worker. */
export function firstSendName(
	prior: FirstSendName,
	row: CanonicalSessionRow,
	liveTitle = false,
): FirstSendName {
	const name = row.title?.trim();
	const title =
		name && (liveTitle || name !== prior.opener) ? name : prior.title;
	return { opener: prior.opener, title };
}

/** Placement can settle before naming. Keep the unnamed guard through
 * successful refreshes (including complete → idle) until the reader leaves
 * the resting conversation. A title already seen still beats a stale list.
 * Status-only frames and navigation bypass mergeRow, so fold these decisions
 * into the same store publication as the row or selection change. */
export function settleFirstSendNames(
	rows: CanonicalSessionRow[],
	released: ReadonlyMap<string, FirstSendName> | undefined,
	viewId: string | undefined,
) {
	let next: CanonicalSessionRow[] | undefined;
	for (let index = 0; index < rows.length; index++) {
		const row = rows[index];
		const current = row[FIRST_SEND_NAME];
		let name = released?.get(row.session_id) ?? current;
		if (!name) continue;
		if (
			!name.title &&
			(row.status?.code === "error" ||
				row.status?.code === "interrupted" ||
				(row.session_id !== viewId && !isRunningRow(row)))
		)
			name = undefined;
		if (name === current) continue;
		next ??= rows.slice();
		next[index] = { ...row, [FIRST_SEND_NAME]: name };
	}
	return next;
}

/** The same currency protects membership on omission and placement on
 * return to rest: an unstamped answer can predate either observed edge. */
export function headCanSettleFirstSend(start: FirstSend, at: number): boolean {
	return (
		start.admittedAt !== undefined &&
		at > start.admittedAt &&
		at > (start.busyAt ?? -1)
	);
}

/** Retire on evidence, not a timer. Even a request issued after HTTP
 * admission (e.g. ChatPage's route refresh) can read the empty create:
 * neither `recent` nor `idle` on its own proves a turn has finished. */
export function reconcileFirstSends(
	starts: FirstSends,
	drafts: Record<string, ChatDraft>,
	rows: Readonly<Record<string, CanonicalSessionRow>>,
	previous: Readonly<Record<string, CanonicalSessionRow>>,
	answerSeq: number,
	head?: { at: number; pageIds: string[]; complete: boolean },
) {
	let next: Record<string, FirstSend> | undefined;
	let released: Map<string, FirstSendName> | undefined;
	for (const [requestId, start] of Object.entries(starts)) {
		const id = start.sessionId;
		const row = id ? rows[id] : undefined;
		const draft = drafts[start.key];
		const ownsDraft = draft?.admissionRequestId === requestId;
		const failed = ownsDraft ? draft.error !== undefined : !id;
		const running = !!row && isRunningRow(row);
		const code = row?.status?.code;
		// Reverse create replies must not reorder simultaneous presses. A
		// subsequent *user* message, unlike assistant activity, may reorder.
		const lastUser = row?.last_user_at;
		const firstUserAt =
			start.firstUserAt ?? (lastUser && lastUser > 0 ? lastUser : undefined);
		const followUp =
			firstUserAt !== undefined && lastUser != null && lastUser > firstUserAt;
		// The first busy frame can overtake an unstamped list even AFTER
		// admission. Compare the request's start to both edges, not its
		// arrival. An unrelated draft/metadata write is not another edge.
		const busyAt = start.busyAt ?? (running ? answerSeq : undefined);
		const fresh = head && headCanSettleFirstSend(start, head.at);
		const listed = !!id && head?.pageIds.includes(id);
		// Completion receipts settle even if the busy edge never reached us.
		// Older catalogues can show a resting row and the assistant's first
		// reply instead. `name` is NOT such evidence: it may be the opener.
		// Scoped reads and metadata upserts can also carry an unstamped
		// status. Only a new feed stamp speaks for a non-head transition.
		const before = id ? previous[id] : undefined;
		const newFrame =
			row?.status_revision !== undefined &&
			row.status_epoch !== undefined &&
			(row.status_epoch !== before?.status_epoch ||
				row.status_revision > (before.status_revision ?? -1));
		const returnedToRest =
			start.busyAt !== undefined && (head ? fresh && listed : newFrame);
		const answered = fresh && listed && row?.preview?.trim();
		const settled =
			!!row?.attention?.completion_token ||
			code === "complete" ||
			code === "error" ||
			code === "interrupted" ||
			(!running && (returnedToRest || answered));
		// The active pane can keep a row even when it has disappeared. Only
		// a complete local head can disprove presence, and never for a peer.
		const unavailable =
			!row ||
			(fresh && head.complete && !listed && row.locality !== "remote") ||
			row.archived ||
			row.temporary ||
			row.link_down ||
			row.reachable === false;
		if (failed || (id && (unavailable || settled || followUp))) {
			if (!failed && id && row && !unavailable) {
				const name = firstSendName(start, row);
				// A legacy list can be the ONLY signal for a missed turn. Never
				// apply that exception to a later refresh of a known completion.
				const legacy =
					answered &&
					!running &&
					start.busyAt === undefined &&
					code !== "complete" &&
					!row.attention?.completion_token &&
					row.status_revision === undefined;
				if (name.title || !legacy) {
					released ??= new Map();
					released.set(id, name);
				}
			}
			next ??= { ...starts };
			delete next[requestId];
			continue;
		}
		const name = row?.title?.trim();
		const title = name && name !== start.opener ? name : start.title;
		if (
			busyAt !== start.busyAt ||
			title !== start.title ||
			firstUserAt !== start.firstUserAt
		) {
			next ??= { ...starts };
			next[requestId] = { ...start, busyAt, title, firstUserAt };
		}
	}
	return { starts: next ?? starts, released };
}

/** The owner publishes its desktop marker before returning the create id.
 * Don't publish a new, still empty local marker on the timeline until the
 * reply disambiguates it. This is a publication barrier, not adoption: no
 * catalogue row is removed, no existing row is hidden, and any evidence
 * of conversation activity makes the row independently displayable. */
function unpublishedMarker(
	row: CanonicalSessionRow,
	cold: FirstSend[],
): boolean {
	const born = row.created_at || row.updated_at;
	return (
		row.status?.code === "recent" &&
		row.locality !== "remote" &&
		!row.title?.trim() &&
		!row.preview?.trim() &&
		!row.last_user_at &&
		!row.pinned &&
		!row.archived &&
		!row.temporary &&
		!row.opened_by &&
		!row.pending &&
		!row.attention &&
		!row.asks_open &&
		!row.tags?.length &&
		row.status_revision === undefined &&
		!isRunningRow(row) &&
		cold.some(({ coldCreate, submittedAt }) => {
			if (!coldCreate || coldCreate.listed.has(row.session_id)) return false;
			if (born && born < submittedAt / 1000) return false;
			// A different owner binding rules it out. Absence is no claim:
			// older catalogues may omit the binding entirely.
			const { target } = coldCreate;
			const binding = row.binding;
			if (!binding) return true;
			return target
				? binding[target.kind] === target.name
				: !binding.agent && !binding.team;
		})
	);
}

/** Project only onto the already filtered list. No synthetic session enters
 * the catalogue, search, entity scopes or any session action. Before create,
 * the row can only open its draft. A warm id may already be listed. */
export function sidebarFirstSends(
	rows: CanonicalSessionRow[],
	starts: FirstSends,
	reserve: boolean,
	listedRows: readonly CanonicalSessionRow[] = rows,
): { rows: SidebarRow[]; admissions: ReadonlySet<string> } {
	const admissions = new Set<string>();
	const slots: SidebarRow[] = [];
	const byId = new Map<string, FirstSend>();
	const cold: FirstSend[] = [];
	for (const start of Object.values(starts)) {
		const id = start.sessionId ?? start.warmId;
		if (id) byId.set(id, start);
		const listed =
			id && !start.sessionId && listedRows.some((row) => row.session_id === id);
		if (start.sessionId || reserve || listed) admissions.add(start.requestId);
		if (reserve && !start.sessionId && !listed) {
			if (start.coldCreate) cold.push(start);
			slots.push({ session_id: start.key, [FIRST_SEND]: start });
		}
	}
	const published = cold.length
		? rows.filter(
				(row) => byId.has(row.session_id) || !unpublishedMarker(row, cold),
			)
		: rows;
	if (!byId.size)
		return {
			rows: slots.length ? [...slots, ...published] : published,
			admissions,
		};
	const projected = published.map((row) => {
		const start = byId.get(row.session_id);
		return start ? { ...row, [FIRST_SEND]: start } : row;
	});
	return {
		rows: slots.length ? [...slots, ...projected] : projected,
		admissions,
	};
}
