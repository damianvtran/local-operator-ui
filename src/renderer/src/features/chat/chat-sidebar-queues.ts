/**
 * The sidebar's QUEUE MODEL: which of four queues a conversation belongs to -
 * Needs you, Pinned, Running, History - and the order each one draws in, as one
 * pure function the layouts share.
 *
 * IT COMPOSES, IT DOES NOT RESTATE. Every predicate and every ordering below is
 * an existing function called with the arguments the sidebar already gives it
 * (`chat-sidebar-view.ts`'s warning on `isActiveRow` is why: a second copy of a
 * rule is how two surfaces come to disagree about one row):
 *
 *   - the ONE recency key is `pageOrder(rows, "recent", basis, false, true)`;
 *     nothing here sorts a row by anything else;
 *   - Needs you is `partitionNeedsYou`; Running is `isRunningRow`;
 *   - Pinned is `pinnedRows` in the reader's manual order (`orderPinnedRows`);
 *   - agent and tag groups are `groupRows` / `groupChatsByTag`; time groups are
 *     `sectionRows`.
 *
 * THE QUEUES ARE DISJOINT, in this precedence: a row that needs the reader is in
 * Needs you whether or not it is pinned or running; a pinned row is in Pinned
 * even when it is running (the reader put it there); only an unpinned running
 * row is in Running; everything else is History. A row is therefore drawn once.
 *
 * REGROUPING DOES NOT SCRAMBLE. Group by only chooses the BUCKETS: rows that
 * share a bucket keep the order the One list gives them, and Needs you and
 * Running do not depend on it at all.
 *
 * UNDER GROUP BY TAG / AGENT the Pinned queue is split into the same groups
 * History uses, so a pinned chat sits with its tag or agent. The group order is
 * derived once from the rows Pinned and History hold together, which is what
 * makes the two queues name shared groups in one order: tag groups follow the
 * reader's own registry order (`groupChatsByTag`) with Untagged last, agent
 * groups follow first appearance with the residual last (`groupRows`). Inside a
 * Pinned group the manual pin order is kept. Under Time and One list there are
 * no buckets to split by, so Pinned is flat in pin order.
 *
 * Nothing is mutated: rows are passed through by reference and the input array
 * is only read.
 */

import { t } from "@shared/i18n";
import type { CanonicalSessionRow } from "@shared/store/canonical-sessions-store";
import type { TagCategory } from "../../../../shared/desktop-contract";
import {
	CHAT_LIST_SECTION_LABEL,
	type ChatListSection,
	type SidebarBasis,
	isRunningRow,
	partitionNeedsYou,
	sectionRows,
} from "./chat-list-sections";
import { orderPinnedRows } from "./chat-pin-order";
import { pinnedRows } from "./chat-sections";
import { type SidebarGroupBy, groupRows, pageOrder } from "./chat-sidebar-view";
import { UNTAGGED_GROUP, groupChatsByTag } from "./chat-tag-groups";

/** One drawn bucket: a time section, a tag, an agent or the whole list. */
export type QueueGroup = {
	key: string;
	label: string;
	rows: CanonicalSessionRow[];
};

export type QueueModel = {
	/** Rows stopped on the reader, lane order then newest first. */
	needsYou: CanonicalSessionRow[];
	/**
	 * `rows` is ALWAYS the whole queue, flat, in the manual pin order. `groups`
	 * is non-null only under Group by Tag / Agent, where it holds the same rows
	 * split into History's groups (pin order kept inside each).
	 */
	pinned: { rows: CanonicalSessionRow[]; groups: QueueGroup[] | null };
	/** Unpinned rows with a turn in flight, keyed by when the reader last spoke. */
	running: CanonicalSessionRow[];
	/** Everything not queued above, in the buckets Group by names. Never empty buckets. */
	history: QueueGroup[];
};

export type QueueOptions = {
	groupBy: SidebarGroupBy;
	basis: SidebarBasis;
	/** The reader's manual pin order (`SidebarView.pins`): ids, may be stale. */
	pins: readonly string[];
	/** The tag registry, for Group by Tag. Empty draws one Untagged group. */
	tagGroups: readonly TagCategory[];
	/** The instant time sections are cut at. Injected so the model stays pure. */
	now: number;
	/**
	 * Today draws Pinned only while the pins capability is on, and Needs you only
	 * while its capability is; a layout that mirrors those gates passes them.
	 * Both default to true.
	 */
	pinsEnabled?: boolean;
	needsYouEnabled?: boolean;
};

const TIME_GROUPS: readonly ChatListSection[] = [
	"today",
	"yesterday",
	"week",
	"older",
];

const nonEmpty = (groups: QueueGroup[]): QueueGroup[] =>
	groups.filter((group) => group.rows.length > 0);

/** The buckets `groupBy` names for `rows`, in the order those buckets draw. */
function bucketsFor(
	rows: CanonicalSessionRow[],
	options: QueueOptions,
): QueueGroup[] {
	const { groupBy } = options;
	if (groupBy === "section") {
		// `showUnread` false: Unread is a queue here, not a calendar section.
		const sections = sectionRows(rows, options.now, options.basis, false);
		return nonEmpty(
			TIME_GROUPS.map((key) => ({
				key,
				label: t(CHAT_LIST_SECTION_LABEL[key]),
				rows: sections[key],
			})),
		);
	}
	if (groupBy === "tag") {
		const groups = groupChatsByTag(rows, options.tagGroups, true);
		if (groups === null) {
			// No registry yet: every row is untagged, and dropping them would be a
			// filter wearing a layout's name.
			return nonEmpty([
				{ key: UNTAGGED_GROUP.id, label: UNTAGGED_GROUP.name, rows },
			]);
		}
		return groups.map((group) => ({
			key: group.id,
			label: group.name,
			rows: group.rows,
		}));
	}
	// `agent` and `flat`; `groupRows` returns null only for section/tag.
	return nonEmpty(groupRows(rows, groupBy) ?? []);
}

export function buildQueueModel(
	rows: readonly CanonicalSessionRow[],
	options: QueueOptions,
): QueueModel {
	const arranged = pageOrder(
		[...rows],
		"recent",
		options.basis,
		/* unreadFirst */ false,
		/* needsYouFirst */ true,
	);
	const { needsYou, rest } = partitionNeedsYou(
		arranged,
		options.needsYouEnabled ?? true,
	);
	const pinned = orderPinnedRows(
		pinnedRows(rest, options.pinsEnabled ?? true),
		options.pins,
	);
	const pinnedIds = new Set(pinned.map((row) => row.session_id));
	const unpinned = rest.filter((row) => !pinnedIds.has(row.session_id));
	const running = unpinned.filter((row) => isRunningRow(row));
	const history = unpinned.filter((row) => !isRunningRow(row));

	if (options.groupBy !== "tag" && options.groupBy !== "agent") {
		return {
			needsYou,
			pinned: { rows: pinned, groups: null },
			running,
			history: bucketsFor(history, options),
		};
	}

	// Groups come from Pinned and History TOGETHER, in the arrangement's order, so
	// both queues name shared groups in one order; each group is then divided.
	const candidates = rest.filter(
		(row) => !isRunningRow(row) || pinnedIds.has(row.session_id),
	);
	const groups = bucketsFor(candidates, options);
	const pinnedGroups = nonEmpty(
		groups.map((group) => ({
			...group,
			rows: orderPinnedRows(
				group.rows.filter((row) => pinnedIds.has(row.session_id)),
				options.pins,
			),
		})),
	);
	const historyGroups = nonEmpty(
		groups.map((group) => ({
			...group,
			rows: group.rows.filter((row) => !pinnedIds.has(row.session_id)),
		})),
	);
	return {
		needsYou,
		pinned: { rows: pinned, groups: pinnedGroups },
		running,
		history: historyGroups,
	};
}
