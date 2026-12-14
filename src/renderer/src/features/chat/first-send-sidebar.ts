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
	running?: boolean;
	firstUserAt?: number;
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

export function firstSendTitle(start: FirstSend): string {
	return start.title || t("ui.chat.header.new_chat");
}

export function sessionStart(
	starts: FirstSends,
	id: string,
): FirstSend | undefined {
	return Object.values(starts).find(
		(start) => (start.sessionId ?? start.warmId) === id,
	);
}

/** Retire on evidence, not a timer. A catalogue request already in flight
 * when the message was admitted can only attest to the empty create. A
 * later head can also settle a turn whose busy edge we missed altogether. */
export function reconcileFirstSends(
	starts: FirstSends,
	drafts: Record<string, ChatDraft>,
	rows: Readonly<Record<string, CanonicalSessionRow>>,
	head?: { at: number; pageIds: string[]; complete: boolean },
): FirstSends {
	let next: Record<string, FirstSend> | undefined;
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
		const catalogueSettled =
			head &&
			start.admittedAt !== undefined &&
			head.at > start.admittedAt &&
			(head.complete || (!!id && head.pageIds.includes(id)));
		// A stale list's idle code is not the end of a busy turn. A live
		// status edge or a completion receipt, on the other hand, is decisive.
		const settled =
			!!row?.attention?.completion_token ||
			code === "complete" ||
			code === "error" ||
			code === "interrupted" ||
			(!running && (head ? catalogueSettled : start.running));
		const unavailable =
			!row ||
			row.archived ||
			row.temporary ||
			row.link_down ||
			row.reachable === false;
		if (failed || (id && (unavailable || settled || followUp))) {
			next ??= { ...starts };
			delete next[requestId];
			continue;
		}
		const name = row?.title?.trim();
		const title = name && name !== start.opener ? name : start.title;
		if (
			running !== !!start.running ||
			title !== start.title ||
			firstUserAt !== start.firstUserAt
		) {
			next ??= { ...starts };
			next[requestId] = { ...start, running, title, firstUserAt };
		}
	}
	return next ?? starts;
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
	for (const start of Object.values(starts)) {
		const id = start.sessionId ?? start.warmId;
		if (id) byId.set(id, start);
		const listed =
			id && !start.sessionId && listedRows.some((row) => row.session_id === id);
		if (start.sessionId || reserve || listed) admissions.add(start.requestId);
		if (reserve && !start.sessionId && !listed) {
			slots.push({ session_id: start.key, [FIRST_SEND]: start });
		}
	}
	if (!byId.size)
		return { rows: slots.length ? [...slots, ...rows] : rows, admissions };
	const projected = rows.map((row) => {
		const start = byId.get(row.session_id);
		return start ? { ...row, [FIRST_SEND]: start } : row;
	});
	return {
		rows: slots.length ? [...slots, ...projected] : projected,
		admissions,
	};
}
