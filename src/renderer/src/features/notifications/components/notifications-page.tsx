import { openAskBrowserHandoff } from "@features/chat/ask-browser-handoff";
import { FLEET_ASKS_QUERY_KEY, useFleetAsks } from "@features/chat/fleet-asks";
import { openConversation } from "@features/chat/open-conversation";
import { retryDesktopQuery } from "@shared/api/local-operator/backend-error";
/**
 * The Notifications page (`/notifications`, `/notifications/:id`): one reel of
 * open asks and agent-raised updates across every conversation, with a detail
 * pane (design.md § 2-§ 7, contract § 8).
 *
 * THE PAGE'S JOB IS "WHAT STILL NEEDS ME". So the default filter is Unread,
 * opening the page does not zero the badge (design § 11), and Mark all read is
 * bounded by the high-water mark the list answered with, so an item that lands
 * after the click survives it (contract § 5.2 R10 binding).
 *
 * WHY THE LIST STAYS WHEN A REFRESH FAILS. A list the reader is working through
 * must never blank under them (design § 5): the last good answer stays, a
 * notice says when it was read, and writes pause until the server is back.
 *
 * GATED ON `features.notifications` like the Library: below it the route is not
 * mounted at all (`app.tsx`), and this component repeats the gate for a story
 * or a hand-typed URL that reaches it anyway.
 *
 * Pages arrive by the route's cursor, 100 rows at a time, as the list approaches
 * its lower edge. Keyed repeats collapse server-side. Rows are not virtualised
 * yet: high-volume DOM performance remains a measured limitation, not a claim
 * that an arbitrary truncation is the whole inbox.
 */
import {
	DesktopControlError,
	desktopResult,
	userFacingMessage,
} from "@shared/api/local-operator/desktop-api";
import {
	desktopFeatureState,
	useDesktopCapabilities,
} from "@shared/api/local-operator/desktop-hooks";
import { PageHeader } from "@shared/components/common/page-header";
import { Spinner } from "@shared/components/common/spinner";
import {
	Alert,
	Button,
	Checkbox,
	Dialog,
	DialogContent,
	DialogTitle,
	Skeleton,
	countLabel,
} from "@shared/components/ui";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuTrigger,
} from "@shared/components/ui/dropdown-menu";
import { useMediaQuery } from "@shared/hooks/use-media-query";
import { useOptionalQueryClient } from "@shared/hooks/use-optional-query-client";
import { formatNumber, formatTime, t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { showErrorToast, showInfoToast } from "@shared/utils/toast-manager";
import { useQuery } from "@tanstack/react-query";
import {
	Bell,
	Check,
	CheckCheck,
	ChevronDown,
	ChevronUp,
	Circle,
	RefreshCw,
	X,
} from "lucide-react";
import {
	type FC,
	type KeyboardEvent,
	type ReactNode,
	type Ref,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import {
	useLocation,
	useNavigate,
	useParams,
	useSearchParams,
} from "react-router-dom";
import type {
	DesktopNotificationItem,
	DesktopNotificationsList,
	DesktopNotificationsWriteResult,
} from "../../../../../shared/desktop-control-contract";
import type { PendingAsk } from "../../../../../shared/desktop-session-contract";
import {
	type FrozenNotificationSelection,
	type NotificationSnapshot,
	type OperationProgress,
	applyNotificationOperation,
	frozenReadsAsks,
	frozenSelectionCounts,
	inverseNotificationVerb,
	isCompleteInverse,
	observeNotificationScope,
	receiptProgress,
	selectedBySnapshot,
} from "../notification-operations";
import {
	type NotificationsTarget,
	type NotificationsVerb,
	applyConfirmedWrite,
	notificationKeys,
	prefetchNotificationDetail,
	previewNotificationSelection,
	readNotificationBrowserAsk,
	readSessionDismissCounts,
	sessionDismissCountsFromFacts,
	tokensOf,
	useNotificationBulkState,
	useNotificationDetail,
	useNotificationReadState,
	useNotificationsCount,
	useNotificationsList,
	useNotificationsWrite,
	useSessionNotificationsFacts,
	writeNotifications,
} from "../notifications-api";
import {
	DEFAULT_FILTERS,
	type NotificationFilters,
	type NotificationGroup,
	type NotificationGrouping,
	conversationFactsKey,
	coveredByWrite,
	dismissPlan,
	filterItems,
	filtersActive,
	groupItems,
	hiddenLowPriorityCount,
	isLiveAsk,
	mergeConfirmedReads,
	rangeSelect,
	rowOrder,
	scopeCountBoundary,
	scopeCountSignature,
	sessionScopeCountsEnabled,
} from "../notifications-model";
import {
	askIdOfItem,
	conversationDeleted,
	notificationSourceLabel,
	withDeletedOwners,
} from "../source-label";
import { useStartNotificationChat } from "../use-start-notification-chat";
import {
	NotificationDetail,
	copyNotificationLink,
	notificationPath,
	refreshAfterAskSettled,
	useOpenedDetailRead,
} from "./notification-detail";
import { NotificationRow, type NotificationRowProps } from "./notification-row";
import { NotificationRowExit } from "./notification-row-exit";
import { OperationProgressLine } from "./operation-progress-line";
import { useNotificationUndo } from "./use-notification-undo";

/*
 * From the model, where it lives so the reel and the transcript drawer's Updates
 * tab share one window (design audit OD3); re-exported for the suites that read
 * it from this module.
 */
import { UNDO_WINDOW_MS, receiptDuration } from "../notifications-model";

export { receiptDuration, UNDO_WINDOW_MS };
/*
 * THE INLINE STATUS LINE IS NOT A PERMANENT RECORD (code round 2, minor 1).
 * It reports work in flight and rows still without a conclusive answer; once
 * the operation settles the changed rows or a partial receipt tell the story, and
 * a strip that stayed on screen would read as an action still running. Anything
 * unresolved stays visible, because a lost response is exactly the case where
 * clearing it would imply the rows were untouched.
 */
const settleOperationProgress = (
	receipt: { pending: unknown[]; error?: unknown } | null,
	setProgress: (next: OperationProgress | null) => void,
) => {
	if (receipt && (receipt.pending.length > 0 || receipt.error !== undefined))
		return;
	setProgress(null);
};

/*
 * The conversation-header counts, and WHEN they are worth asking for (code audit
 * DC4). This ran on every mount and re-ran on every `high_water` change, which
 * every notify/read/dismiss bumps: a wake loop posting every few minutes turned
 * one screen into a steady N/100-page walk of the whole store, one walk per frame.
 *
 * Two structural answers instead of a cache tweak:
 *  - it is only read in CONVERSATION grouping, the one view that draws the
 *    header the number belongs to;
 *  - the boundary is fixed when the walk STARTS and is re-derived when that
 *    scope actually moves, rather than on every frame.
 * The walk itself stays complete: the number is a promise the confirm dialog
 * has to keep, and a cap would under-promise the largest conversations.
 */
const useSessionScopeCounts = (
	throughId: number | undefined,
	enabled: boolean,
	scopeKey: string,
): {
	counts: Record<string, number> | undefined;
	/** `true` until an answer for THIS boundary exists; `false` once one does. */
	pending: boolean;
} => {
	/*
	 * COUNT UNDER THE BOUNDARY THE CONFIRM WILL USE (code round 4, R4-1).
	 *
	 * The confirm enumerates under the CURRENT `high_water`, and core bumps a
	 * row's `seq` on every read or dismiss - including the read that opening this
	 * detail performs. An earlier version recorded one boundary at first use and
	 * never moved it, so the button drifted from the dialog it opens: 129 against
	 * 130 after the detail's own read, 129 against 131 after a late arrival, and a
	 * vanished button while the confirm still showed 131 after mark-all-read.
	 *
	 * The cost that motivated freezing (one whole-store walk per frame) is instead
	 * paid only where the number is printed - an open detail or the conversation
	 * header - and `staleTime` keeps a repeat within the same boundary from
	 * re-walking. Correctness of a number the operator agrees to beats a walk that
	 * only happens while that number is on screen.
	 */
	/*
	 * ONE WALK PER CHANGE OF THIS CONVERSATION (code round 5, R5-2). Keying the query
	 * on the store's high-water mark re-walked the whole store whenever anything
	 * anywhere moved: 3 marks over 900 rows cost 30 page reads, and every frame cost
	 * the same again. `scopeKey` is this conversation's own rows, so a foreign mark
	 * leaves the cached number alone - while the boundary the walk uses is still the
	 * live one, read at fetch time, which is what the confirm enumerates under.
	 */
	const boundaryRef = useRef(throughId);
	boundaryRef.current = throughId;
	const query = useQuery({
		queryKey: ["desktop", "notifications", "session-scope-counts", scopeKey],
		enabled: enabled && throughId !== undefined,
		queryFn: () =>
			readSessionDismissCounts(
				scopeCountBoundary(boundaryRef.current) as number,
			),
		retry: retryDesktopQuery,
		staleTime: 5_000,
		refetchOnWindowFocus: false,
	});
	return {
		counts: query.data,
		pending: throughId === undefined || query.data === undefined,
	};
};

/*
 * Hover settle before warming a row's detail. Short enough to finish well
 * inside the hover-to-click gap, long enough that a pointer sweeping across
 * rows (each crossed in a few frames) does not queue a read per row.
 */
const DETAIL_HOVER_PREFETCH_MS = 75;

/** Start a `lop:notifications:read` trace (see the read-paint effect). */
const traceRead = (id: string) => {
	readTraceId.current = id;
	performance.mark("lop:notifications:read:requested");
};
/*
 * Marks are spent once their measure is taken (code round 1, R1-4): every
 * selection and read added two, forever. Same convention as the transcript's
 * open trace (`canonical-transcript.tsx` clears `lop:open:requested`). The
 * MEASURES stay - they are what a rig reads (`getEntriesByType("measure")`).
 */
const clearNotificationMarks = (...names: string[]) => {
	for (const name of names) performance.clearMarks(`lop:notifications:${name}`);
};
/* Module scope so the gesture handlers can start a trace without threading a
 * ref through every callback; one reel is mounted at a time. */
const readTraceId: { current: string | null } = { current: null };

const operationText = (progress: OperationProgress) =>
	t("ui.notifications.operation.progress", progress);

/** The read-state choice persists per device (design § 2). */
const READ_STATE_KEY = "notifications-read-state";
const GROUPING_KEY = "notifications-grouping";

const readStored = <T extends string>(
	key: string,
	allowed: readonly T[],
	fallback: T,
): T => {
	try {
		const value = localStorage.getItem(key);
		return allowed.includes(value as T) ? (value as T) : fallback;
	} catch {
		return fallback;
	}
};
const writeStored = (key: string, value: string) => {
	try {
		localStorage.setItem(key, value);
	} catch {
		/* a preference that cannot persist still applies for this visit */
	}
};

export type NotificationsPageProps = {
	/** Pinned by stories so frames do not churn; the app reads the clock. */
	nowMs?: number;
};

export const NotificationsPage: FC<NotificationsPageProps> = ({
	nowMs: pinnedNow,
}) => {
	useI18nLocale();
	const { notificationId } = useParams<{ notificationId?: string }>();
	const navigate = useNavigate();
	const location = useLocation();
	const fleetAsks = useFleetAsks();
	const startChat = useStartNotificationChat();
	const capabilities = useDesktopCapabilities();
	const gate = desktopFeatureState(capabilities.data, "notifications", 1);
	const enabled = gate === "enabled";
	const bulkEnabled =
		desktopFeatureState(capabilities.data, "notification_bulk_selection", 1) ===
		"enabled";
	const bulkAskReadEnabled =
		desktopFeatureState(capabilities.data, "notification_bulk_ask_read", 1) ===
		"enabled";
	const nowMs = pinnedNow ?? Date.now();
	const narrow = !useMediaQuery("(min-width: 1100px)");
	const { client } = useOptionalQueryClient();

	const [readState, setReadState] = useState<"unread" | "all">(() =>
		readStored(READ_STATE_KEY, ["unread", "all"] as const, "unread"),
	);
	const [grouping, setGrouping] = useState<NotificationGrouping>(() =>
		readStored(GROUPING_KEY, ["time", "conversation"] as const, "time"),
	);
	/*
	 * `?from=<session>` presets the From filter: the asks drawer's footer link
	 * opens the reel scoped to the conversation it came from (design § 18).
	 */
	const [searchParams] = useSearchParams();
	const [filters, setFilters] = useState<NotificationFilters>(() => ({
		...DEFAULT_FILTERS,
		from: searchParams.get("from") || null,
	}));
	const [selected, setSelected] = useState<Set<string>>(() => new Set());
	const [frozenSelection, setFrozenSelection] =
		useState<FrozenNotificationSelection | null>(null);
	const [confirmView, setConfirmView] = useState<
		| { snapshot: FrozenNotificationSelection }
		| { items: DesktopNotificationItem[]; throughSeq: number }
		| null
	>(null);
	const previewGeneration = useRef(0);
	const [anchorId, setAnchorId] = useState<string | null>(null);
	const [focusId, setFocusId] = useState<string | null>(null);
	const [confirmSession, setConfirmSession] = useState<{
		sessionId: string;
		title: string;
		count: number;
		snapshot: NotificationSnapshot;
	} | null>(null);
	const [operationProgress, setOperationProgress] =
		useState<OperationProgress | null>(null);
	const [operationBusy, setOperationBusy] = useState(false);
	const { clearUndo, offerUndo, undoLatest, undoControl, undoFocusTarget } =
		useNotificationUndo(operationBusy, { reserveSpace: true });
	const operationLock = useRef(false);
	/*
	 * ROWS MARKED READ STAY ON THE UNREAD FILTER until the next navigation or
	 * refresh (design § 7.3, the Gmail/Linear rule): they do not vanish under
	 * the cursor, and U stays reversible in place.
	 */
	/* Accepted answers are kept visible like confirmed reads until leaving the reel
	 * or explicitly refreshing. The durable pending index removes settled asks, so merely refetching
	 * makes the row vanish while its stale detail still says open. Store only the
	 * bound notification's public status here, never submitted/secret answer cells. */
	const [settledAskRows, setSettledAskRows] = useState<
		Map<string, DesktopNotificationItem>
	>(() => new Map());
	/* Conversations a fresh detail read reported deleted before the list did (Q-U2). */
	const [deletedSessions, setDeletedSessions] = useState<ReadonlySet<string>>(
		() => new Set(),
	);
	const [stickyRead, setStickyRead] = useState<
		Map<string, DesktopNotificationItem>
	>(() => new Map());
	/*
	 * Confirmed read tokens whose row is not currently loaded (code audit DC7).
	 * They carry no title/time/session, so they are never drawn as synthetic rows;
	 * they merge into the real row the moment the list supplies it, and Undo
	 * removes them. `confirmedReadVersion` is their invalidation signal.
	 */
	const confirmedReadTokens = useRef(new Map<string, number>());
	const [confirmedReadVersion, setConfirmedReadVersion] = useState(0);
	const [lastGoodAt, setLastGoodAt] = useState<number | null>(null);
	/** True while the list is scrolled to its top: fresh rows merge in, the pill hides. */
	const [isAtTop, setIsAtTop] = useState(true);
	const listRef = useRef<HTMLDivElement>(null);
	const reelAnchor = useRef<{
		port: HTMLDivElement;
		scrollTop: number;
		rows: { id: string; offset: number }[];
	} | null>(null);
	const captureReelAnchor = useCallback(() => {
		const port = listRef.current;
		if (!port) return;
		if (port.scrollTop <= 24) {
			reelAnchor.current = null;
			return;
		}
		const viewport = port.getBoundingClientRect();
		const nodes = port.querySelectorAll<HTMLElement>("[data-notification-row]");
		const count = nodes.length;
		const rows: { id: string; offset: number }[] = [];
		if (count > 0) {
			// Rows are laid out vertically in DOM order; binary-search for the first
			// row crossing `viewport.top` so deep scrolls avoid O(N) layout walks.
			let lo = 0;
			let hi = count;
			while (lo < hi) {
				const mid = (lo + hi) >>> 1;
				if (nodes[mid].getBoundingClientRect().bottom > viewport.top) {
					hi = mid;
				} else {
					lo = mid + 1;
				}
			}
			for (let i = lo; i < count; i += 1) {
				const row = nodes[i];
				const rect = row.getBoundingClientRect();
				if (rect.top >= viewport.bottom) break;
				if (rect.bottom > viewport.top) {
					rows.push({
						id: row.dataset.notificationRow as string,
						offset: rect.top - viewport.top,
					});
				}
			}
		}
		reelAnchor.current = {
			port,
			scrollTop: port.scrollTop,
			rows,
		};
	}, []);
	const visibleReconciliationIds = useCallback(() => {
		const port = listRef.current;
		if (!port) return [];
		const viewport = port.getBoundingClientRect();
		return [...port.querySelectorAll<HTMLElement>("[data-notification-row]")]
			.filter((node) => {
				const rect = node.getBoundingClientRect();
				return (
					viewport.height === 0 ||
					(rect.bottom >= viewport.top && rect.top <= viewport.bottom)
				);
			})
			.map((node) => node.dataset.notificationRow as string)
			.slice(0, 500);
	}, []);
	const restoreBulkFocus = useRef(false);
	useEffect(() => {
		if (!operationBusy && restoreBulkFocus.current) {
			restoreBulkFocus.current = false;
			// The bulk bar disappears after success; keep keyboard users in the
			// list's controls instead of leaving focus on BODY when it unmounts.
			document
				.querySelector<HTMLElement>("[data-notifications-select-all]")
				?.focus();
		}
	}, [operationBusy]);

	const list = useNotificationsList(readState, enabled, { atTop: isAtTop });
	const notificationsCount = useNotificationsCount(enabled);
	/*
	 * BELOW `list`, BECAUSE ITS RESET CALLBACK CALLS INTO IT (agent review round 2,
	 * R2-2). This hook used to sit ~60 lines above `list` and close over it: correct
	 * only because a bulk v1 receipt always settles after mount, so the callback
	 * cannot run during the render that captured the binding - a property nothing
	 * enforced and every reader had to re-prove. Declaring it after the thing it
	 * closes over is the fix that does not rely on that ordering at all.
	 *
	 * A v1 receipt has no row payload, so the callback reuses the list's one reset
	 * path and both its cursor pages and the operator's viewport return to page one.
	 */
	const bulkActions = useNotificationBulkState(() => {
		void list.resetToTop();
	});
	const write = useNotificationsWrite();
	const readActions = useNotificationReadState();
	/* Keep the receipt/Undo planner, but send every explicit-id batch through the
	 * shared optimistic API. A raw write here used to leave the drawer and badge
	 * stale while the page waited for the response. Scoped legacy sweeps keep
	 * their server fences; the filter snapshot path below shares this adapter. */
	const sendWrite = useCallback(
		(verb: NotificationsVerb, target: NotificationsTarget) => {
			if (!("items" in target)) return writeNotifications(verb, target);
			const action =
				verb === "read"
					? readActions.markRead
					: verb === "unread"
						? readActions.markUnread
						: verb === "dismiss"
							? readActions.dismiss
							: readActions.restore;
			return action(target.items);
		},
		[readActions],
	);
	const { query: detail, behindLoading: detailBehind } = useNotificationDetail(
		notificationId ?? null,
		enabled,
		notificationId
			? list.data?.items.find((item) => item.id === notificationId)?.revision
			: undefined,
	);
	/*
	 * Core's per-conversation counts, when this core serves them (core PR
	 * #3921). They replace both the whole-inbox walk and
	 * the open conversation's facts read below, which existed only to key it.
	 */
	const serverScopeCounts = sessionDismissCountsFromFacts(list.data);
	/* The open conversation's own facts feed the printed count's key (R7-2). */
	const sessionFacts = useSessionNotificationsFacts(
		detail.data?.item.session.id ?? null,
		enabled &&
			Boolean(detail.data?.item.session.id) &&
			serverScopeCounts === undefined,
	);

	useEffect(() => {
		if (list.isSuccess && !list.isFetching) setLastGoodAt(list.dataUpdatedAt);
	}, [list.isSuccess, list.isFetching, list.dataUpdatedAt]);

	const previousWindowReset = useRef(0);
	useEffect(() => {
		if (
			!list.windowResetAt ||
			list.windowResetAt === previousWindowReset.current
		)
			return;
		previousWindowReset.current = list.windowResetAt;
		/*
		 * resetQueries drops the deep cursor pages, but the browser retains the
		 * scroll port's numeric offset. Move it with the new page-one window;
		 * facts-only refreshes deliberately do not change this timestamp.
		 */
		reelAnchor.current = null;
		if (listRef.current) listRef.current.scrollTop = 0;
		setIsAtTop(true);
	}, [list.windowResetAt]);

	const loaded = list.data;
	// biome-ignore lint/correctness/useExhaustiveDependencies: confirmedReadVersion is the invalidation signal for the ref-held token map; its identity never changes
	const items = useMemo(() => {
		/* The receipt is newer evidence than the list (DC7): one rule, in the model. */
		const base = mergeConfirmedReads(
			loaded?.items ?? [],
			confirmedReadTokens.current,
		);
		const settled = [...settledAskRows.values()];
		const reconciled = withDeletedOwners(
			[...base.filter((item) => !settledAskRows.has(item.id)), ...settled],
			deletedSessions,
		);
		if (readState !== "unread" || stickyRead.size === 0) return reconciled;
		const present = new Set(reconciled.map((item) => item.id));
		return [
			...reconciled,
			...[...stickyRead.values()].filter((item) => !present.has(item.id)),
		];
	}, [
		loaded,
		readState,
		stickyRead,
		confirmedReadVersion,
		settledAskRows,
		deletedSessions,
	]);
	const waiting = useMemo(
		() =>
			withDeletedOwners(
				(loaded?.reelWaiting ?? loaded?.waiting ?? []).filter(
					(item) => !settledAskRows.has(item.id),
				),
				deletedSessions,
			),
		[loaded, settledAskRows, deletedSessions],
	);
	const filtered = useMemo(() => filterItems(items, filters), [items, filters]);
	const filteredWaiting = useMemo(
		() => filterItems(waiting, filters),
		[waiting, filters],
	);
	// Prefer whichever authoritative answer (`facts` vs `count`) carries the newer
	// `high_water` watermark so Refresh / remote clears are never shadowed by a
	// stale count cache, while newer SSE count frames still take effect immediately.
	const serverLowUnreadCount =
		typeof loaded?.low_unread_count === "number" &&
		(!notificationsCount.data ||
			loaded.high_water >= notificationsCount.data.high_water)
			? loaded.low_unread_count
			: notificationsCount.data?.low_unread_count;
	const hiddenLowCount = useMemo(
		() => hiddenLowPriorityCount(items, filters, serverLowUnreadCount),
		[items, filters, serverLowUnreadCount],
	);
	/*
	 * THE UNREAD CHIP COUNTS WHAT THE UNREAD FILTER SHOWS (decisions D16, design
	 * audit OD2). It printed `loaded.unread_count`, which excludes the waiting asks
	 * the reel draws: the rail read 4 while the chip beside it read 3, one click
	 * apart, over one list. So it counts the UNREAD rows the filter would draw -
	 * the notify rows it holds plus the pending asks that are themselves unread -
	 * which is the same number the rail's `unread_count + waiting_unread_count`
	 * resolves to when the store and the list agree.
	 *
	 * IT IS NOT `filtered.length`: with the All filter selected, every row is on
	 * screen and a chip reading "Unread 7" over four read rows would be a new
	 * version of the same defect pointing the other way.
	 */
	const visibleUnread =
		filtered.filter((item) => !item.read).length +
		filteredWaiting.filter((item) => !item.read).length;
	const groups = useMemo(
		() => groupItems(filtered, filteredWaiting, grouping, nowMs),
		[filtered, filteredWaiting, grouping, nowMs],
	);
	const order = useMemo(() => rowOrder(groups), [groups]);
	/* The reader owns this viewport, not selection, polling or a row's revision.
	 * Native scroll anchoring may choose the focused/selected row above the reader;
	 * preserve the first surviving VISIBLE row instead, before the browser paints.
	 * Scroll events replace the snapshot synchronously, so a wheel, touch, keyboard
	 * or scrollbar movement wins over a refresh already waiting to commit. Keeping
	 * visible alternatives also makes read/dismiss/filter removal anchor its neighbor.
	 * The top is intentionally exempt: there the reader has chosen the newest rows. */
	// biome-ignore lint/correctness/useExhaustiveDependencies: groups is the rendered row geometry's invalidation signal
	useLayoutEffect(() => {
		const port = listRef.current;
		const saved = reelAnchor.current;
		if (port && saved?.port === port && saved.scrollTop > 0) {
			for (const anchor of saved.rows) {
				const row = port.querySelector<HTMLElement>(
					`[data-notification-row="${CSS.escape(anchor.id)}"]`,
				);
				if (!row) continue;
				port.scrollTop +=
					row.getBoundingClientRect().top -
					port.getBoundingClientRect().top -
					anchor.offset;
				break;
			}
		}
		captureReelAnchor();
	}, [groups, captureReelAnchor]);
	// Filters are applied to the retained scroll window (including the default
	// `"normal_up"` priority filter). A sparse first page is not proof of an empty
	// result: advance until a matching row exists, and fill a short viewport so
	// scrolling can reach remaining pages — except when core already confirmed zero
	// normal/high unread items and separated `low_unread_count`, avoiding a wasted
	// multi-page walk over a backlog of hidden low-priority updates.
	const hasClientFilter =
		filters.kind !== "all" ||
		filters.priority !== "any" ||
		filters.from !== null;
	const knownNoNormalUnread =
		readState === "unread" &&
		filters.priority !== "any" &&
		loaded !== undefined &&
		loaded.unread_count === 0 &&
		loaded.waiting_unread_count === 0 &&
		typeof loaded.low_unread_count === "number";
	const shouldFillFilteredView = hasClientFilter && !knownNoNormalUnread;
	const fillingFilteredView =
		shouldFillFilteredView && order.length === 0 && Boolean(list.hasNextPage);
	useEffect(() => {
		if (
			!shouldFillFilteredView ||
			!list.hasNextPage ||
			list.isFetchingNextPage ||
			list.isError
		)
			return;
		const port = listRef.current;
		if (
			order.length === 0 ||
			(port &&
				port.clientHeight > 0 &&
				port.scrollHeight <= port.clientHeight + 160)
		)
			void list.fetchNextPage();
	}, [
		shouldFillFilteredView,
		order.length,
		list.hasNextPage,
		list.isFetchingNextPage,
		list.isError,
		list.fetchNextPage,
	]);
	const byId = useMemo(() => {
		const map = new Map<string, DesktopNotificationItem>();
		for (const item of [...waiting, ...items]) map.set(item.id, item);
		return map;
	}, [items, waiting]);
	const indexedAsks = useMemo(() => {
		const indexed = new Map<string, PendingAsk>();
		for (const ask of fleetAsks.rows ?? []) {
			if (ask.session_id && ask.browser_handoff)
				indexed.set(`ask:${ask.session_id}:${ask.ask_id}`, ask);
		}
		return indexed;
	}, [fleetAsks.rows]);
	const rowVisit = useRef<symbol | null>(null);
	const visibleRows = useRef(new Map<string, DesktopNotificationItem>());
	useLayoutEffect(() => {
		visibleRows.current = new Map(order.map((item) => [item.id, item]));
	}, [order]);
	// A new detail, filter or route is a later deliberate choice. An old row's
	// read or begin reply may not replace it, even if that Ask still exists.
	// biome-ignore lint/correctness/useExhaustiveDependencies: these are the visit boundaries, not values read by the effect.
	useLayoutEffect(() => {
		rowVisit.current = Symbol();
		return () => {
			rowVisit.current = null;
		};
	}, [location.key, notificationId, filters]);
	const openBrowserRoute = useCallback(
		(browserHandoff: number) =>
			navigate("/browser", { state: { browserHandoff } }),
		[navigate],
	);
	const rowBrowserHandoff = (
		item: DesktopNotificationItem,
	): NotificationRowProps["browserHandoff"] => {
		const askId = askIdOfItem(item);
		const ask = indexedAsks.get(item.id);
		const sessionId = item.session.id;
		if (
			!askId ||
			!ask ||
			ask.ask_id !== askId ||
			ask.session_id !== sessionId ||
			!isLiveAsk(item) ||
			item.dismissed ||
			conversationDeleted(item)
		)
			return;
		return {
			ask,
			action: {
				presentation: "route",
				sessionIdOf: () => sessionId,
				open: (chosen: PendingAsk) => {
					const visit = rowVisit.current;
					return openAskBrowserHandoff({
						sessionId,
						ask: chosen,
						readAsk: () =>
							client
								.getQueryData<PendingAsk[]>(FLEET_ASKS_QUERY_KEY)
								?.find(
									(row) => row.ask_id === askId && row.session_id === sessionId,
								),
						route: {
							isSourceCurrent: () => {
								const current = visibleRows.current.get(item.id);
								return (
									visit !== null &&
									rowVisit.current === visit &&
									Boolean(
										current &&
											isLiveAsk(current) &&
											!current.dismissed &&
											!conversationDeleted(current),
									)
								);
							},
							navigate: openBrowserRoute,
							refreshAsk: () =>
								readNotificationBrowserAsk(item.id, sessionId, askId),
						},
					});
				},
			},
		};
	};
	/* The From menu's conversations, sorted by count (design § 5 "high volume"). */
	const sources = useMemo(() => {
		const counts = new Map<string, [string, string, number]>();
		for (const item of [...waiting, ...items]) {
			const entry = counts.get(item.session.id) ?? [
				item.session.id,
				notificationSourceLabel(item),
				0,
			];
			entry[2] += 1;
			counts.set(item.session.id, entry);
		}
		return [...counts.values()].sort((a, b) => b[2] - a[2]);
	}, [items, waiting]);

	/*
	 * WRITES PAUSE WHILE A REFRESH IS FAILING WITH DATA HELD (design § 5): a
	 * token from a list the server can no longer confirm is a write against a
	 * render nobody can vouch for.
	 */
	const refreshFailed = list.isRefreshError && Boolean(loaded);
	/*
	 * THE DETAIL'S NUMBER COMES FROM THE SAME ENUMERATION THE CONFIRM USES (QA round
	 * 3). It was bought only while the reel was grouped by CONVERSATION, so under
	 * Time grouping the detail counted the LOADED page: QA reproduced the button
	 * saying 93 then 92 while its own confirm enumerated 130 then 131, on the same
	 * click. The write is right in both cases (frozen `through_seq` over the whole
	 * conversation, complete observed set, exact Undo); only the advertised number
	 * was wrong, and that is the number the operator agrees to.
	 *
	 * So the walk is bought whenever anything PRINTS it: the conversation-grouped
	 * header, or an open detail - hence `openItem`/`notificationId` here rather than
	 * the grouping alone.
	 */
	/*
	 * THE PRINTED NUMBER FOLLOWS ITS SCOPE'S OWN ROWS (code round 6, R6-1). Keying it
	 * on the open row's identity meant the number never moved when the item's ROWS
	 * did - QA measured the button one behind from the detail's own read (137 against
	 * 139) and the conversation header one behind with no detail open (9 against 10).
	 * The signature is the scope's rows as this window draws them: the open item's
	 * conversation, or every visible conversation for the header. A row read, a
	 * dismissal or a late arrival changes it; a frame about something else does not.
	 */
	const scopeCount = useSessionScopeCounts(
		loaded?.high_water,
		Boolean(loaded) &&
			serverScopeCounts === undefined &&
			sessionScopeCountsEnabled(grouping, Boolean(notificationId)),
		[
			scopeCountSignature(
				loaded?.items ?? [],
				detail.data?.item.session.id ?? "",
			),
			/* R7-2: the conversation's own server-side facts, so rows we have not loaded
			   still move the number. Empty while no conversation is in scope. */
			conversationFactsKey(
				detail.data?.item.session.id ? sessionFacts.data : undefined,
			),
		].join("|"),
	);
	const scopeCounts = serverScopeCounts ?? scopeCount.counts;
	const writesPaused = refreshFailed || operationBusy;
	const [exitingIds, setExitingIds] = useState<Set<string>>(() => new Set());
	/*
	 * DISMISS EXIT MOTION (design §7.3, design audit OD8). Ids stay in the reel
	 * for a bounded 120ms fade/slide + 180ms height collapse; the write and its
	 * Undo path do not wait. A failed write clears the exit immediately, so a
	 * refused dismiss never makes a row disappear. Reduced motion skips it.
	 */
	const beginExit = useCallback((ids: ReadonlySet<string>) => {
		setExitingIds((current) => new Set([...current, ...ids]));
	}, []);
	const clearExit = useCallback((ids: ReadonlySet<string>) => {
		setExitingIds((current) => {
			const next = new Set(current);
			for (const id of ids) next.delete(id);
			return next;
		});
	}, []);
	const finishExit = useCallback((id: string) => {
		setExitingIds((current) => {
			const next = new Set(current);
			next.delete(id);
			return next;
		});
	}, []);

	const openItem = notificationId
		? (byId.get(notificationId) ?? detail.data?.item ?? null)
		: null;

	/*
	 * DETAIL PREFETCH. Hover/focus is intent to open, so the row's detail is
	 * warmed then - after a short settle, so sweeping the pointer down the reel
	 * does not queue a read per row crossed on the serial desktop transport.
	 * `prefetchNotificationDetail` is a no-op while the cached copy is fresh.
	 */
	const hoverPrefetch = useRef<ReturnType<typeof setTimeout> | null>(null);
	const prefetchDetail = useCallback(
		(item: DesktopNotificationItem) => {
			if (!client || !enabled) return;
			if (hoverPrefetch.current) clearTimeout(hoverPrefetch.current);
			hoverPrefetch.current = setTimeout(() => {
				hoverPrefetch.current = null;
				void prefetchNotificationDetail(client, item.id);
			}, DETAIL_HOVER_PREFETCH_MS);
		},
		[client, enabled],
	);
	useEffect(
		() => () => {
			if (hoverPrefetch.current) clearTimeout(hoverPrefetch.current);
		},
		[],
	);
	/*
	 * NEIGHBOUR PREFETCH: arrow keys and next/previous clicks move one row, so
	 * once the open detail has landed (never competing with it) the rows either
	 * side are warmed too.
	 */
	const detailLanded = detail.data?.item.id === notificationId;
	useEffect(() => {
		if (!client || !enabled || !notificationId || !detailLanded) return;
		const at = order.findIndex((item) => item.id === notificationId);
		if (at < 0) return;
		for (const neighbour of [order[at - 1], order[at + 1]])
			if (neighbour) void prefetchNotificationDetail(client, neighbour.id);
	}, [client, enabled, notificationId, detailLanded, order]);

	/*
	 * DEV TIMING MARKS (QA reads them in the rig; same `lop:` convention as the
	 * transcript's open trace). `lop:notifications:open-to-list` spans the
	 * page mount to the first painted rows; `lop:notifications:detail` spans a
	 * detail selection to its body painting, with `detail.cached` saying
	 * whether the cache answered. Marks are cheap and unconditional, like the
	 * transcript's; nothing reads them in production.
	 */
	const listPainted = useRef(false);
	useLayoutEffect(() => {
		performance.mark("lop:notifications:open");
	}, []);
	useLayoutEffect(() => {
		if (listPainted.current || !loaded) return;
		listPainted.current = true;
		performance.mark("lop:notifications:list-paint");
		performance.measure("lop:notifications:open-to-list", {
			start: "lop:notifications:open",
			end: "lop:notifications:list-paint",
			detail: { rows: loaded.items.length, fromCache: !list.isFetching },
		});
		clearNotificationMarks("open", "list-paint");
	}, [loaded, list.isFetching]);
	const detailTrace = useRef<{ id: string; cached: boolean } | null>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: one trace per selection; the cache state is sampled at the selection.
	useLayoutEffect(() => {
		if (!notificationId) {
			detailTrace.current = null;
			return;
		}
		detailTrace.current = {
			id: notificationId,
			cached: detail.data?.item.id === notificationId,
		};
		performance.mark("lop:notifications:detail:requested");
	}, [notificationId]);
	useLayoutEffect(() => {
		const trace = detailTrace.current;
		if (!trace || !detailLanded || trace.id !== notificationId) return;
		detailTrace.current = null;
		performance.mark("lop:notifications:detail:painted");
		performance.measure("lop:notifications:detail", {
			start: "lop:notifications:detail:requested",
			end: "lop:notifications:detail:painted",
			detail: trace,
		});
		clearNotificationMarks("detail:requested", "detail:painted");
	}, [detailLanded, notificationId]);

	/*
	 * A DEEP-LINKED READ ITEM IS KEPT ON THE UNREAD FILTER (UX round 1, U3).
	 * "Open in Notifications" from the conversation drawer lands here with an item
	 * the drawer's own opening already marked read, and the page's default Unread
	 * filter then listed no row for it: the detail showed, but nothing in the list
	 * was selected - the operator asked for "that notification selected". The page
	 * already has the rule for this (ROWS MARKED READ STAY ON THE UNREAD FILTER,
	 * above), so the linked item simply enters `stickyRead` and leaves it the way
	 * any kept read does: on a filter change or a refresh. Once per link: after
	 * the person clears it, it is not put back. The row is then scrolled into view.
	 */
	const keptLink = useRef<string | null>(null);
	const scrollToLinked = useRef<string | null>(null);
	useEffect(() => {
		const item = detail.data?.item;
		if (!notificationId) {
			keptLink.current = null;
			return;
		}
		if (item?.id !== notificationId || keptLink.current === item.id) return;
		if (readState !== "unread" || !item.read || item.dismissed) return;
		if (byId.has(item.id)) return;
		keptLink.current = item.id;
		scrollToLinked.current = item.id;
		setStickyRead((current) => new Map(current).set(item.id, item));
	}, [notificationId, detail.data, readState, byId]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: order is the rendered rows' invalidation signal; the row is looked up in the DOM
	useEffect(() => {
		const id = scrollToLinked.current;
		if (!id) return;
		const node = listRef.current?.querySelector<HTMLElement>(
			`[data-notification-row="${CSS.escape(id)}"]`,
		);
		if (!node) return;
		scrollToLinked.current = null;
		/* Optional call: jsdom (the unit tests' DOM) has no `scrollIntoView`. */
		node.scrollIntoView?.({ block: "nearest" });
	}, [order]);

	/*
	 * Opening a detail is an explicit read; the rule (and why) lives with the
	 * pane (`useOpenedDetailRead`) so the conversation drawer's detail marks
	 * exactly as this page does.
	 *
	 * THE CLICKED ROW, NOT THE DETAIL READ, carries the token here. Waiting for
	 * `notifications.get` to land made the row stay bold for as long as the
	 * detail took - seconds while the transport was busy - although the
	 * row the operator clicked is exactly the revision they saw. The detail's
	 * own item stays the fallback for a deep link to a row not in the reel
	 * (`openItem` falls back to `detail.data?.item`).
	 */
	useOpenedDetailRead(
		notificationId ?? null,
		openItem ?? undefined,
		writesPaused,
		(item) => {
			traceRead(item.id);
			write.mutate({ verb: "read", target: { items: tokensOf([item]) } });
		},
	);

	/*
	 * `lop:notifications:read` spans a read gesture (detail open or the row's
	 * toggle) to the row painting as read - the optimistic edit, so it should
	 * be a frame or two; the PATCH runs behind it.
	 */
	useLayoutEffect(() => {
		const id = readTraceId.current;
		if (!id || !byId.get(id)?.read) return;
		readTraceId.current = null;
		performance.mark("lop:notifications:read:painted");
		performance.measure("lop:notifications:read", {
			start: "lop:notifications:read:requested",
			end: "lop:notifications:read:painted",
			detail: { id },
		});
		clearNotificationMarks("read:requested", "read:painted");
	}, [byId]);

	const clearSelection = useCallback(() => {
		previewGeneration.current += 1;
		setFrozenSelection(null);
		setSelected(new Set());
		setAnchorId(null);
	}, []);

	// A different view must never retain a token naming the previous filters.
	// biome-ignore lint/correctness/useExhaustiveDependencies: these values are the selection boundary, not closure inputs
	useEffect(() => {
		clearSelection();
		setConfirmView(null);
	}, [filters.kind, filters.priority, filters.from, readState, clearSelection]);

	/*
	 * ONE WRITE PATH with its receipt and Undo (design § 0.8, 6 s). The Undo is
	 * the inverse verb over EXACTLY the ids the server reported as changed, at
	 * the revisions the client sent: undismiss/unread are permissive on the
	 * server (contract § 12 "undo within a window"), so the offer window is the
	 * UI's promise, not a server deadline.
	 */
	const writeUndo = useCallback(
		async (
			verb: NotificationsVerb,
			undoItems: { id: string; revision: number }[],
		) => {
			if (operationLock.current) return;
			operationLock.current = true;
			setOperationBusy(true);
			let settled: { pending: unknown[]; error?: unknown } | null = null;
			try {
				const receipt = await applyNotificationOperation(
					sendWrite,
					verb,
					undoItems,
					undefined,
					setOperationProgress,
				);
				const progress = receiptProgress(receipt);
				if (verb === "unread")
					setStickyRead((current) => {
						const next = new Map(current);
						for (const token of receipt.changed) next.delete(token.id);
						return next;
					});
				// Only a complete inverse can rely on the rows for feedback.
				if (!isCompleteInverse(receipt, undoItems.length))
					showInfoToast(operationText(progress));
				settled = receipt;
				/* R7-1: the confirmed ids edit the cached rows in place - no page refetch. */
				applyConfirmedWrite(
					client,
					verb,
					receipt.changed.map((token) => token.id),
				);
			} finally {
				operationLock.current = false;
				setOperationBusy(false);
				settleOperationProgress(settled, setOperationProgress);
			}
		},
		[client, sendWrite],
	);

	const runWrite = useCallback(
		async (
			verb: NotificationsVerb,
			target: NotificationsTarget,
			sent: { id: string; revision: number }[],
			message: (
				result: Pick<DesktopNotificationsWriteResult, "changed" | "skipped">,
			) => string | null,
			ownsLock = false,
			filteredAsks = 0,
		) => {
			if (operationLock.current && !ownsLock) return;
			operationLock.current = true;
			setOperationBusy(true);
			let settled: { pending: unknown[]; error?: unknown } | null = null;
			// A failed original operation cannot leave a keyboard Undo for work
			// that was never confirmed. Populate only from actual changed receipts.
			clearUndo();
			try {
				const snapshot =
					"items" in target
						? undefined
						: {
								scope:
									"sessionId" in target
										? { sessionId: target.sessionId }
										: { all: true as const },
								throughSeq: target.throughSeq,
								tokens: sent,
							};
				const receipt = await applyNotificationOperation(
					sendWrite,
					verb,
					sent,
					snapshot,
					setOperationProgress,
				);
				const progress = receiptProgress(receipt);
				if (verb === "read") {
					setStickyRead((current) => {
						const next = new Map(current);
						/*
						 * CARRY THE CONFIRMED TOKEN, not only rows already loaded (code audit
						 * DC7). A mark-all/Undo can confirm ids outside `byId`; a synthetic row
						 * from the receipt alone is NOT enough to draw (it has no title, time or
						 * session), so it is kept as a read TOKEN and merged into the real row
						 * when the list next supplies it. That way a confirmed read never flips
						 * back to unread just because the row was off-page.
						 */
						for (const token of receipt.changed) {
							const item = byId.get(token.id);
							if (item)
								next.set(item.id, {
									...item,
									read: true,
									read_via: "explicit",
								});
							else confirmedReadTokens.current.set(token.id, token.revision);
						}
						return next;
					});
					setConfirmedReadVersion((version) => version + 1);
				} else if (verb === "unread") {
					setStickyRead((current) => {
						const next = new Map(current);
						for (const token of receipt.changed) {
							next.delete(token.id);
							confirmedReadTokens.current.delete(token.id);
						}
						return next;
					});
					setConfirmedReadVersion((version) => version + 1);
				}
				const summary = message({
					changed: receipt.changed.map((token) => token.id),
					skipped: receipt.skipped,
				});
				/*
				 * THE TALLY IS FOR PARTIAL RESULTS ONLY (design audit OD4). Every
				 * routine receipt read "Dismissed 1 update. 1 changed · 0 skipped · 0 not
				 * confirmed" - an engineering count in the way of a one-row action. It
				 * now appears only when the write did not go entirely as asked (a skip,
				 * or a count that never resolved), which is what the
				 * `OperationProgressLine` stories photograph.
				 */
				const partial = progress.pending > 0 || progress.skipped > 0;
				offerUndo(
					[summary, partial ? operationText(progress) : null]
						.filter(Boolean)
						.join(". "),
					receipt.changed.length
						? () =>
								void writeUndo(inverseNotificationVerb(verb), receipt.changed)
						: null,
					partial || filteredAsks > 0,
				);
				settled = receipt;
				/* R7-1: the confirmed ids edit the cached rows in place - no page refetch. */
				applyConfirmedWrite(
					client,
					verb,
					receipt.changed.map((token) => token.id),
				);
			} finally {
				operationLock.current = false;
				setOperationBusy(false);
				/*
				 * A refused/failed write restores its row's exit state (OD8): the
				 * gesture started the fade, but nothing was confirmed, so the row must
				 * come back rather than stay half-gone or disappear with no receipt.
				 */
				if (settled?.error) clearExit(new Set(sent.map((token) => token.id)));
				settleOperationProgress(settled, setOperationProgress);
			}
		},
		[client, byId, clearExit, writeUndo, sendWrite, clearUndo, offerUndo],
	);

	const toggleRead = useCallback(
		(targets: DesktopNotificationItem[]) => {
			if (targets.length === 0 || writesPaused) return;
			const anyUnread = targets.some((item) => !item.read);
			const verb: NotificationsVerb = anyUnread ? "read" : "unread";
			const subject = targets.filter((item) =>
				anyUnread ? !item.read : item.read,
			);
			const tokens = tokensOf(subject);
			if (verb === "read" && subject[0]) traceRead(subject[0].id);
			runWrite(verb, { items: tokens }, tokens, (result) =>
				verb === "read"
					? t("ui.notifications.toast.marked_read", {
							count: formatNumber(result.changed.length),
						})
					: t("ui.notifications.toast.marked_unread", {
							count: formatNumber(result.changed.length),
						}),
			);
		},
		[runWrite, writesPaused],
	);

	/*
	 * Dismiss ONE row, or a selection. Live asks are filtered out BEFORE the
	 * request (design § 6), and the server's own `skipped` list is still the
	 * receipt's authority for anything it refused (`live_ask`, `stale_revision`).
	 */
	const dismiss = useCallback(
		(targets: DesktopNotificationItem[]) => {
			if (writesPaused) return;
			const { dismissable, asksStaying } = dismissPlan(targets);
			if (dismissable.length === 0) {
				if (asksStaying > 0) showInfoToast(t("ui.notifications.ask.stays"));
				return;
			}
			const tokens = tokensOf(dismissable);
			const ids = new Set(dismissable.map((item) => item.id));
			/*
			 * The exit starts with the GESTURE, not with the server response: the
			 * row fades/slides and its height collapses while the write is in flight,
			 * so the list does not jump when the response arrives. A refused write
			 * clears the exit and restores the row (see `runWrite`'s error path).
			 */
			beginExit(ids);
			/* Focus walks to the next row so `E E E` works down the list (§ 7.3). */
			const position = order.findIndex((item) => ids.has(item.id));
			const next =
				order.slice(position + 1).find((item) => !ids.has(item.id)) ??
				[...order.slice(0, position)]
					.reverse()
					.find((item) => !ids.has(item.id));
			setFocusId(next?.id ?? null);
			if (notificationId && ids.has(notificationId)) navigate("/notifications");
			clearSelection();
			runWrite(
				"dismiss",
				{ items: tokens },
				tokens,
				(result) => {
					const skippedAsks = result.skipped.filter(
						(entry) => entry.reason === "live_ask",
					).length;
					const message = t("ui.notifications.toast.dismissed", {
						count: result.changed.length,
					});
					const stays = asksStaying + skippedAsks;
					return stays > 0
						? `${message}. ${t("ui.notifications.select.asks_stay", { count: stays })}`
						: message;
				},
				false,
				asksStaying,
			);
		},
		[
			beginExit,
			clearSelection,
			navigate,
			notificationId,
			order,
			runWrite,
			writesPaused,
		],
	);

	/*
	 * DISMISS ALL FROM A CONVERSATION: confirm first (design § 7.2 Shift+E), then
	 * one `sessionId` + `throughSeq` write bounded by the list's high-water mark,
	 * so an update landing after the confirm is not swept.
	 */
	const requestDismissSession = useCallback(
		async (sessionId: string, title: string) => {
			if (!loaded || writesPaused || operationLock.current) return;
			operationLock.current = true;
			setOperationBusy(true);
			try {
				const snapshot = await observeNotificationScope(
					(request) =>
						desktopResult<DesktopNotificationsList>({
							op: "notifications.list",
							...request,
						}),
					{
						scope: { sessionId },
						throughSeq: loaded.high_water,
						waiting: [],
						verb: "dismiss",
					},
				);
				// Nothing in this confirmation reads the mutable query again. Refresh,
				// filters and paging cannot replace its count, boundary or revisions.
				if (snapshot.tokens.length)
					setConfirmSession({
						sessionId,
						title,
						count: snapshot.tokens.length,
						snapshot,
					});
				/*
				 * AN EMPTY WALK IS SAID, NOT SWALLOWED. "Dismiss all" is offered while its
				 * count is still unknown, and a conversation whose only row is an open
				 * ask walks to zero tokens (asks are never in a bulk dismiss). This
				 * branch used to end the press with nothing on screen - the operator's
				 * "Dismiss all does nothing" on a deleted conversation's ask. Name what
				 * stayed and where it settles instead.
				 */ else showInfoToast(t("ui.notifications.toast.nothing_to_dismiss"));
			} catch {
				showErrorToast(t("ui.notifications.error.load.title"));
			} finally {
				operationLock.current = false;
				setOperationBusy(false);
			}
		},
		[loaded, writesPaused],
	);
	const confirmDismissSession = useCallback(() => {
		if (!confirmSession) return;
		const { snapshot } = confirmSession;
		setConfirmSession(null);
		/*
		 * THE OPEN DETAIL LEAVES WHEN THIS WINDOW REMOVED ITS ROW (design audit
		 * OD1). `dismiss()` already navigates away for the single-row case; this
		 * bulk path did not, so the pane stayed open on a row that had just been
		 * removed HERE and rendered "This was dismissed on another device" - the
		 * truth for a remote dismissal and a lie for a local one - under a toast
		 * saying it had just been dismissed here.
		 */
		if (
			notificationId &&
			snapshot.tokens.some((token) => token.id === notificationId)
		)
			navigate("/notifications");
		void runWrite(
			"dismiss",
			{
				...snapshot.scope,
				throughSeq: snapshot.throughSeq,
				observed: [...snapshot.tokens],
			},
			[...snapshot.tokens],
			/*
			 * Q12 (QA round 3): rows this window KEPT on screen after mark-all are read,
			 * not gone - `serverLists` no longer returns them once they are dismissed, so
			 * leaving them drawn showed ~101 rows against a conversation the server lists
			 * as empty. The ids the server confirmed leave through the same exit the
			 * gesture path uses.
			 */
			(result) => {
				const drawn = new Set(order.map((item) => item.id));
				const leaving = coveredByWrite(drawn, result.changed);
				if (leaving.size > 0) {
					beginExit(leaving);
					/*
					 * AND OUT OF THE READ-KEPT SET (QA round 4, Q12). Those rows were kept
					 * on screen as already-read; the exit animation ran, but the set still
					 * held them, so they were drawn again at full opacity - 138 rows left
					 * standing after the server had dismissed all 138.
					 */
					setStickyRead((current) => {
						const next = new Map(current);
						for (const id of leaving) next.delete(id);
						return next;
					});
				}
				return t("ui.notifications.toast.dismissed", {
					count: result.changed.length,
				});
			},
		);
	}, [confirmSession, navigate, notificationId, runWrite, order, beginExit]);

	/* Mark ALL is global, independent of the From/Kind/Priority display filters.
	 * Read every notify page under the first rendered boundary, retain the first
	 * unread waiting set, and never manufacture observations for later arrivals. */
	const markAllRead = useCallback(async () => {
		if (!loaded || writesPaused || operationLock.current) return;
		operationLock.current = true;
		setOperationBusy(true);
		try {
			const unreadAsks = new Set(
				(loaded.waiting ?? [])
					.filter((item) => !item.read)
					.map((item) => item.id),
			);
			const snapshot = await observeNotificationScope(
				(request) =>
					desktopResult<DesktopNotificationsList>({
						op: "notifications.list",
						...request,
					}),
				{
					scope: { all: true },
					throughSeq: loaded.high_water,
					waiting: loaded.observed.filter((token) => unreadAsks.has(token.id)),
					verb: "read",
				},
			);
			await runWrite(
				"read",
				{
					all: true,
					throughSeq: snapshot.throughSeq,
					observed: [...snapshot.tokens],
				},
				[...snapshot.tokens],
				(result) =>
					t("ui.notifications.toast.marked_read", {
						count: formatNumber(result.changed.length),
					}),
				true,
			);
		} catch {
			showErrorToast(t("ui.notifications.error.load.title"));
		} finally {
			operationLock.current = false;
			setOperationBusy(false);
		}
	}, [loaded, runWrite, writesPaused]);

	const openDetail = useCallback(
		(item: DesktopNotificationItem) => {
			setFocusId(item.id);
			navigate(notificationPath(item.id));
		},
		[navigate],
	);
	const closeDetail = useCallback(() => {
		const id = notificationId;
		navigate("/notifications");
		if (id) setFocusId(id);
	}, [navigate, notificationId]);
	const openSource = useCallback(
		(sessionId: string) => {
			void openConversation(navigate, sessionId);
		},
		[navigate],
	);
	/*
	 * THE DETAIL KNOWS FIRST (QA round 1, Q-U2). When the open row's fresh detail
	 * read says its conversation is deleted, every row of that conversation is
	 * painted so at once (`withDeletedOwners`) and the list is re-read for core's
	 * own flags - once per conversation, so a stale list cannot loop it.
	 */
	const detailItem = detail.data?.item;
	useEffect(() => {
		if (!detailItem || !conversationDeleted(detailItem)) return;
		const sessionId = detailItem.session.id;
		if (deletedSessions.has(sessionId)) return;
		setDeletedSessions((current) => new Set(current).add(sessionId));
		/* The facts read is the list's page one and what reconciles the window. */
		if (client)
			void client.invalidateQueries({ queryKey: notificationKeys.factsRoot });
	}, [detailItem, deletedSessions, client]);
	/*
	 * A LISTED ROW WHOSE DETAIL ANSWERS 404 IS GONE (QA round 1, Q-U1). Cores
	 * before the orphan fix answer `unknown_item` for an ask whose conversation was
	 * deleted while it sat on screen; the pane used to keep the stale card with
	 * Open conversation live. The row no longer exists server-side, so the list is
	 * re-read (a fixed core returns it flagged; an older one drops it) and the pane
	 * closes instead of offering doors onto nothing. Exempt: a row this page itself
	 * settled or dismissed - core stops answering those too, and their pane keeps
	 * the settled status on purpose (see `OrphanAskActions`).
	 */
	const detailGone =
		detail.isError &&
		detail.error instanceof DesktopControlError &&
		detail.error.status === 404;
	const goneListedId =
		detailGone &&
		notificationId &&
		!settledAskRows.has(notificationId) &&
		byId.get(notificationId)?.dismissed === false
			? notificationId
			: null;
	useEffect(() => {
		if (!goneListedId) return;
		if (client) {
			void client.invalidateQueries({ queryKey: notificationKeys.listRoot });
			void client.invalidateQueries({ queryKey: notificationKeys.count });
			void client.invalidateQueries({ queryKey: notificationKeys.factsRoot });
		}
		closeDetail();
	}, [goneListedId, client, closeDetail]);
	const toggleSelect = useCallback(
		(item: DesktopNotificationItem, shift: boolean) => {
			if (frozenSelection) {
				const excluded = new Map(frozenSelection.excluded);
				if (shift) {
					// Shift selects the range, so restore any exclusions inside it.
					for (const id of rangeSelect(order, anchorId, item.id, new Set()))
						excluded.delete(id);
				} else if (excluded.has(item.id)) excluded.delete(item.id);
				else if (selectedBySnapshot(item, frozenSelection)) {
					if (excluded.size >= 500) {
						showInfoToast(t("ui.notifications.bulk.exclusion_limit"));
						return;
					}
					excluded.set(item.id, item);
				} else {
					showInfoToast(t("ui.notifications.bulk.frozen_hint"));
					return;
				}
				setFrozenSelection({ ...frozenSelection, excluded });
			} else
				setSelected((current) => {
					if (shift) return rangeSelect(order, anchorId, item.id, current);
					const next = new Set(current);
					if (next.has(item.id)) next.delete(item.id);
					else next.add(item.id);
					return next;
				});
			setAnchorId(item.id);
		},
		[anchorId, order, frozenSelection],
	);

	const writeBulkUndo = useCallback(
		async (tokens: string[]) => {
			if (operationLock.current) return;
			operationLock.current = true;
			setOperationBusy(true);
			try {
				const receipts = [];
				for (const token of tokens)
					receipts.push(await bulkActions.undo(token));
				const receipt = {
					changed_count: receipts.reduce(
						(sum, item) => sum + item.changed_count,
						0,
					),
					skipped_count: receipts.reduce(
						(sum, item) => sum + item.skipped_count,
						0,
					),
				};
				if (receipt.skipped_count > 0)
					showInfoToast(
						t("ui.notifications.bulk.partial", {
							changed: formatNumber(receipt.changed_count),
							skipped: formatNumber(receipt.skipped_count),
						}),
					);
			} catch (error) {
				showErrorToast(
					userFacingMessage(error, t("ui.notifications.error.load.title")),
				);
			} finally {
				operationLock.current = false;
				setOperationBusy(false);
			}
		},
		[bulkActions],
	);

	const runFrozen = useCallback(
		async (
			verb: "read" | "unread" | "dismiss",
			snapshot:
				| FrozenNotificationSelection
				| { items: DesktopNotificationItem[]; throughSeq: number },
		) => {
			if (operationLock.current || refreshFailed) return;
			if (!("items" in snapshot)) {
				const counts = frozenSelectionCounts(snapshot);
				if ((verb === "dismiss" ? counts.eligible : counts.readable) === 0)
					return;
			}
			operationLock.current = true;
			setOperationBusy(true);
			clearUndo();
			restoreBulkFocus.current = Boolean(
				document.activeElement?.closest("[data-notifications-page]"),
			);
			const matches = (item: DesktopNotificationItem) =>
				"items" in snapshot
					? snapshot.items.some((selected) => selected.id === item.id)
					: selectedBySnapshot(item, snapshot);
			try {
				const outcome =
					"items" in snapshot
						? await bulkActions.applyItems(
								verb,
								snapshot.items,
								snapshot.throughSeq,
								bulkAskReadEnabled,
								visibleReconciliationIds(),
							)
						: {
								receipts: [
									await bulkActions.apply(
										verb,
										snapshot,
										visibleReconciliationIds(),
									),
								],
								pending: 0,
								skippedAsks: 0,
							};
				const receipt = {
					changed_count: outcome.receipts.reduce(
						(sum, result) => sum + result.changed_count,
						0,
					),
					skipped_count: outcome.receipts.reduce(
						(sum, result) => sum + result.skipped_count,
						0,
					),
				};
				if (verb === "dismiss") {
					setStickyRead(
						(current) =>
							new Map([...current].filter(([, item]) => !matches(item))),
					);
					if (openItem && matches(openItem)) navigate("/notifications");
				}
				clearSelection();
				const tokens = outcome.receipts
					.filter((result) => result.changed_count > 0)
					.map((result) => result.operation_token);
				/*
				 * BOTH DIMENSIONS SURVIVE A COMPOUND PARTIAL (agent review round 2, R2-1).
				 * This composer used to RETURN from the unresolved and the refused branch,
				 * so a press that was BOTH partly refused AND filtered an ask out of the
				 * batch reported one of the two skips and silently dropped the other. The
				 * single-press receipt above already does it the other way: pick the
				 * summary, then add the second fact to whichever summary won.
				 */
				const completed =
					verb === "dismiss"
						? t("ui.notifications.toast.dismissed", {
								count: receipt.changed_count,
							})
						: verb === "read"
							? t("ui.notifications.toast.marked_read", {
									count: formatNumber(receipt.changed_count),
								})
							: t("ui.notifications.toast.marked_unread", {
									count: formatNumber(receipt.changed_count),
								});
				const summary =
					outcome.pending > 0
						? operationText({
								changed: receipt.changed_count,
								skipped: receipt.skipped_count,
								pending: outcome.pending,
							})
						: receipt.skipped_count > 0
							? t("ui.notifications.bulk.partial", {
									changed: formatNumber(receipt.changed_count),
									skipped: formatNumber(receipt.skipped_count),
								})
							: completed;
				// Client-filtered asks have no server receipt, so retain that skip in the
				// same wording as the pre-existing non-bulk dismiss path.
				const message = [
					summary,
					outcome.skippedAsks > 0
						? t("ui.notifications.select.asks_stay", {
								count: outcome.skippedAsks,
							})
						: null,
				]
					.filter(Boolean)
					.join(". ");
				offerUndo(
					message,
					tokens.length ? () => void writeBulkUndo(tokens) : null,
					outcome.pending > 0 ||
						receipt.skipped_count > 0 ||
						outcome.skippedAsks > 0,
				);
			} catch (error) {
				showErrorToast(
					userFacingMessage(error, t("ui.notifications.error.load.title")),
				);
			} finally {
				operationLock.current = false;
				setOperationBusy(false);
			}
		},
		[
			bulkActions,
			bulkAskReadEnabled,
			visibleReconciliationIds,
			clearSelection,
			refreshFailed,
			openItem,
			navigate,
			clearUndo,
			offerUndo,
			writeBulkUndo,
		],
	);

	const requestFrozenDismiss = useCallback(
		(snapshot: FrozenNotificationSelection) => {
			const counts = frozenSelectionCounts(snapshot);
			const loadedEligible = order.filter(
				(item) => !isLiveAsk(item) && selectedBySnapshot(item, snapshot),
			).length;
			if (counts.eligible > loadedEligible || counts.asks > 0)
				setConfirmView({ snapshot });
			else void runFrozen("dismiss", snapshot);
		},
		[order, runFrozen],
	);

	const selectView = useCallback(
		async (dismissAll = false) => {
			if (!bulkEnabled) {
				showInfoToast(t("ui.notifications.bulk.update_required"));
				return;
			}
			if (operationLock.current || refreshFailed || !loaded) return;
			operationLock.current = true;
			setOperationBusy(true);
			const generation = ++previewGeneration.current;
			let captured: FrozenNotificationSelection | null = null;
			try {
				const preview = await previewNotificationSelection(
					filters,
					readState,
					[
						...new Set([
							...bulkActions.activeSessionIds(),
							...order.map((item) => item.session.id),
							...sources.map(([id]) => id),
						]),
					].slice(0, 50),
					bulkAskReadEnabled,
				);
				if (generation !== previewGeneration.current) return;
				const candidate: FrozenNotificationSelection = {
					preview,
					includeAskReads: bulkAskReadEnabled,
					filters: { ...filters },
					state: readState,
					excluded: new Map(),
					asks: [...filteredWaiting],
				};
				/*
				 * AN EMPTY CAPTURE IS NOT A SELECTION (design round 1, D3). The preview
				 * answers zero on a view with nothing on it, and the page used to freeze
				 * that answer and paint it: `allChecked` reads `excluded.size === 0` as a
				 * filled checkbox, so the select-all went green over an empty page while
				 * the bar stayed in filters mode - a selection of nothing, dismissable only
				 * by pressing the checkbox again. Refusing the capture is what keeps the
				 * checkbox describing a real selection; the button's own disabled state
				 * (below) is what stops the press being offered in the first place.
				 */
				if (frozenSelectionCounts(candidate).count === 0) return;
				captured = candidate;
				setSelected(new Set());
				setFrozenSelection(candidate);
			} catch (error) {
				showErrorToast(
					userFacingMessage(error, t("ui.notifications.bulk.select_error")),
				);
			} finally {
				operationLock.current = false;
				setOperationBusy(false);
			}
			// The preview relinquishes its lock BEFORE an immediate write acquires it.
			// No preview finally block may subsequently unlock that in-flight write.
			if (dismissAll && captured) requestFrozenDismiss(captured);
		},
		[
			bulkEnabled,
			bulkAskReadEnabled,
			bulkActions.activeSessionIds,
			filters,
			readState,
			filteredWaiting,
			loaded,
			refreshFailed,
			requestFrozenDismiss,
			order,
			sources,
		],
	);

	const effectiveSelected = useMemo(
		() =>
			frozenSelection
				? new Set(
						order
							.filter((item) => selectedBySnapshot(item, frozenSelection))
							.map((item) => item.id),
					)
				: selected,
		[frozenSelection, order, selected],
	);

	const answer = useCallback(
		(item: DesktopNotificationItem) => {
			openDetail(item);
			showInfoToast(t("ui.notifications.ask.stays"));
		},
		[openDetail],
	);

	/* The roving tab stop follows focus, and defaults to the first row. */
	const focusedId =
		focusId && order.some((item) => item.id === focusId)
			? focusId
			: (order[0]?.id ?? null);
	const keyboardFocusId = useRef<string | null>(null);
	useEffect(() => {
		if (!focusId) return;
		const node = listRef.current?.querySelector<HTMLElement>(
			`[data-notification-row="${CSS.escape(focusId)}"]`,
		);
		// Focus bubbles from the handoff button. Track its row for grid keys,
		// but don't take Enter away from the button. Arrow moves to a different
		// row still focus that row because it doesn't contain this control.
		const active = document.activeElement;
		const onHandoff =
			node?.contains(active) &&
			active?.matches("[data-lo-ask-browser-handoff]");
		if (node && listRef.current?.contains(active) && !onHandoff)
			node.focus({ preventScroll: keyboardFocusId.current !== focusId });
		keyboardFocusId.current = null;
	}, [focusId]);

	/* The keyboard map (design § 7.2). Single keys never fire in a text field. */
	const onListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		const target = event.target as HTMLElement;
		if (target.closest("input, textarea, [contenteditable='true']")) return;
		const index = order.findIndex((item) => item.id === focusedId);
		const current = index >= 0 ? order[index] : undefined;
		const move = (to: number) => {
			const clamped = Math.max(0, Math.min(order.length - 1, to));
			const next = order[clamped];
			if (!next) return;
			if (event.shiftKey && current && !frozenSelection)
				setSelected((selection) =>
					rangeSelect(order, current.id, next.id, selection),
				);
			keyboardFocusId.current = next.id;
			setFocusId(next.id);
		};
		const primary = event.metaKey || event.ctrlKey;
		const selection = order.filter((item) => effectiveSelected.has(item.id));
		const subject = selection.length > 0 ? selection : current ? [current] : [];
		switch (event.key) {
			case "ArrowDown":
			case "j":
			case "J":
				if (primary) return;
				event.preventDefault();
				move(index + 1);
				return;
			case "ArrowUp":
			case "k":
			case "K":
				if (primary) return;
				event.preventDefault();
				move(index - 1);
				return;
			case "Home":
				event.preventDefault();
				move(0);
				return;
			case "End":
				event.preventDefault();
				move(order.length - 1);
				return;
			case "Enter":
				if (current) {
					event.preventDefault();
					openDetail(current);
				}
				return;
			case "o":
			case "O":
				if (current && !primary) {
					event.preventDefault();
					/*
					 * The key is the same door as the withheld Open conversation button
					 * (code round 1, R1): a deleted conversation says why, never navigates
					 * to a route that answers "not found".
					 */
					if (conversationDeleted(current)) {
						showInfoToast(t("ui.notifications.detail.deleted.open_tip"));
						return;
					}
					openSource(current.session.id);
				}
				return;
			case "x":
			case "X":
				if (current && !primary) {
					event.preventDefault();
					toggleSelect(current, false);
				}
				return;
			case "a":
			case "A":
				if (primary) {
					event.preventDefault();
					void selectView();
					return;
				}
				if (current) {
					event.preventDefault();
					const ask = order.find(
						(item) => item.session.id === current.session.id && isLiveAsk(item),
					);
					openDetail(ask ?? current);
				}
				return;
			case "e":
			case "E":
				if (primary || !current) return;
				event.preventDefault();
				if (event.shiftKey) {
					requestDismissSession(
						current.session.id,
						notificationSourceLabel(current),
					);
					return;
				}
				if (selection.length === 0 && isLiveAsk(current)) {
					answer(current);
					return;
				}
				if (frozenSelection) requestFrozenDismiss(frozenSelection);
				else if (dismissPlan(subject).asksStaying > 0)
					setConfirmView({
						items: subject,
						throughSeq: loaded?.high_water ?? 0,
					});
				else if (bulkEnabled && selection.length > 0)
					void runFrozen("dismiss", {
						items: subject,
						throughSeq: loaded?.high_water ?? 0,
					});
				else dismiss(subject);
				return;
			case "u":
			case "U":
				if (primary) return;
				event.preventDefault();
				if (frozenSelection)
					void runFrozen(
						frozenSelectionCounts(frozenSelection).unread > 0
							? "read"
							: "unread",
						frozenSelection,
					);
				else toggleRead(subject);
				return;
			case "z":
			case "Z":
				if (primary && undoLatest()) event.preventDefault();
				return;
			case "Escape":
				if (effectiveSelected.size > 0 || frozenSelection) {
					event.preventDefault();
					clearSelection();
					return;
				}
				if (notificationId) {
					event.preventDefault();
					closeDetail();
				}
				return;
		}
	};

	if (!enabled) {
		return (
			<div className="flex h-full flex-col gap-8 p-6">
				<PageHeader
					variant="compact"
					title={t("ui.notifications.page.title")}
				/>
				{capabilities.isLoading ? (
					<div className="flex justify-center py-16">
						<Spinner label={t("ui.notifications.page.checking")} />
					</div>
				) : (
					<Alert variant="warning">
						{t("ui.notifications.page.unavailable")}
					</Alert>
				)}
			</div>
		);
	}

	const selection = order.filter((item) => effectiveSelected.has(item.id));
	const showDetail = Boolean(notificationId && openItem);
	const listHidden = narrow && showDetail;
	// Only genuinely restrictive filters (Kind, High priority, or From) classify
	// an empty view as "Nothing matches these filters". Switching Priority to the
	// broadest "Any" setting must never claim filters hid rows, and when low-priority
	// updates are hidden we stay in "All caught up" rather than claiming "No notifications yet".
	const hasRestrictiveFilter =
		filters.kind !== "all" ||
		filters.priority === "high" ||
		filters.from !== null;
	const emptyKind: "caught_up" | "none" | "filtered" | null =
		loaded && order.length === 0
			? hasRestrictiveFilter
				? "filtered"
				: readState === "unread" || hiddenLowCount > 0
					? "caught_up"
					: "none"
			: null;

	return (
		/*
		 * THE PAGE OWNS ITS GROUND (`data-glass-region="canvas"`), the marker the
		 * rules for surfaces inside it hang on. It paints nothing itself - the
		 * the shared route frame is the wash - so the marker's own rule (which
		 * clears a page role on glass) changes nothing here; what it does is let
		 * this page's band and segmented track be styled by their own rules
		 * whether they render in the shell or in a harness that mounts the page
		 * alone (Storybook's glass frame paints the real attributes, and a rule
		 * gated on `<main>` measured nothing there).
		 */
		<div
			className="flex h-full min-h-0 flex-col"
			data-notifications-page=""
			data-glass-region="canvas"
		>
			<div className="flex shrink-0 flex-col px-6 pt-3 pb-1">
				{/*
				 * NO HEADER ROW. The visible title went when the route stopped repeating
				 * the tab name; what was left of the header was a row holding only the
				 * refresh button (and, while scrolled, the "N new" chip) above the
				 * filters. A lone icon on its own line reads as stray chrome and costs a
				 * row of list height, so both now ride the toolbar's trailing edge via
				 * `trailing`, and the compact header keeps only its sr-only h1 (absolutely
				 * positioned, so it is not a flex item and adds no gap). The toolbar is
				 * therefore the first row in the inset, like the other routes.
				 */}
				<PageHeader
					variant="compact"
					title={t("ui.notifications.page.title")}
				/>
				<Toolbar
					undoFocusTarget={undoFocusTarget}
					trailing={
						<>
							{undoControl}
							{list.newerCount > 0 && (
								/*
								 * BACK TO TOP (code round 5, R5-1). While the operator is scrolled
								 * deep, rows that arrived above the viewport are not drawn (that would
								 * move what they are reading). This chip says how many, and pressing it
								 * is the way back - page one refetches, so the counts and the waiting
								 * asks on it are fresh.
								 *
								 * IN THE TOOLBAR, NOT IN THE LIST (design rounds 5-6, D1). As a sticky
								 * band inside the scroll port it either covered the sticky group
								 * header or, with the headers offset below it, the header covered a
								 * row. Out here it takes no list height: the list's scroll port and
								 * first row sit exactly where they do with no chip. It used to sit in
								 * the header row; that row is gone, so it shares the toolbar's
								 * trailing group with refresh - the two are the same question ("is
								 * this view current?") and the chip is the same 28px height as the
								 * filter chips, so it mounts without growing the band. The chevron
								 * says "up, to the top" without new copy (D4 deferred).
								 */
								<Button
									size="sm"
									variant="tonal"
									data-notifications-back-to-top=""
									onClick={() => {
										/*
										 * INSTANT, NOT SMOOTH (QA round 6, Q13). The reset prepends
										 * the late rows while a smooth scroll is still travelling, and
										 * scroll anchoring holds the viewport over them: QA measured it
										 * stopping 112 px short, two 56 px rows. At offset 0 the
										 * browser does not anchor, so the rows land above nothing.
										 */
										reelAnchor.current = null;
										listRef.current?.scrollTo({ top: 0 });
										setIsAtTop(true);
										list.resetToTop();
									}}
								>
									<ChevronUp aria-hidden="true" />
									{t("ui.notifications.new_pill", {
										count: formatNumber(list.newerCount),
									})}
								</Button>
							)}
							{/*
							 * `icon-sm` (28px), not `icon` (32px): in the toolbar it sits
							 * beside `size="sm"` chips, and a taller square would either
							 * grow the band or sit off their centre line. Ghost keeps it
							 * quieter than the filters it follows.
							 */}
							<Button
								variant="ghost"
								size="icon-sm"
								className="text-ink-dim hover:bg-row-hover hover:text-ink"
								data-notifications-refresh=""
								aria-label={t("ui.notifications.page.refresh")}
								title={t("ui.notifications.page.refresh")}
								aria-busy={list.isFetching || undefined}
								disabled={list.isFetching}
								onClick={() => {
									setStickyRead(new Map());
									setSettledAskRows(new Map());
									void list.refresh();
									void notificationsCount.refetch();
								}}
							>
								<RefreshCw />
							</Button>
						</>
					}
					loaded={loaded}
					serverLowUnreadCount={serverLowUnreadCount}
					bulkEnabled={bulkEnabled}
					readState={readState}
					onReadState={(next) => {
						setReadState(next);
						setStickyRead(new Map());
						writeStored(READ_STATE_KEY, next);
					}}
					filters={filters}
					setFilters={setFilters}
					grouping={grouping}
					setGrouping={setGrouping}
					sources={sources}
					writesPaused={writesPaused}
					markAllRead={markAllRead}
					selectionCount={
						frozenSelection
							? frozenSelectionCounts(frozenSelection).count
							: selection.length
					}
					asksCount={
						frozenSelection
							? frozenSelectionCounts(frozenSelection).asks
							: dismissPlan(selection).asksStaying
					}
					allChecked={
						frozenSelection
							? frozenSelection.excluded.size === 0
								? true
								: "indeterminate"
							: selection.length > 0
								? "indeterminate"
								: false
					}
					frozen={Boolean(frozenSelection)}
					newItemsOutsideSelection={Boolean(
						frozenSelection &&
							order.some((item) =>
								isLiveAsk(item)
									? !frozenSelection.asks.some((ask) => ask.id === item.id)
									: item.seq > frozenSelection.preview.through_seq,
							),
					)}
					readIncludesAsks={Boolean(
						frozenSelection && frozenReadsAsks(frozenSelection),
					)}
					onDismissAll={() => void selectView(true)}
					nothingToDismiss={emptyKind !== null}
					visibleUnread={visibleUnread}
					onSelectAll={() =>
						frozenSelection && frozenSelection.excluded.size === 0
							? clearSelection()
							: void selectView()
					}
					onReviewAsks={() => {
						clearSelection();
						setFilters((current) => ({ ...current, kind: "asks" }));
					}}
					onClearSelection={clearSelection}
					onBulkRead={(verb) =>
						frozenSelection
							? void runFrozen(verb, frozenSelection)
							: toggleRead(
									verb === "read"
										? selection.filter((item) => !item.read)
										: selection.filter((item) => item.read),
								)
					}
					onBulkDismiss={() => {
						if (frozenSelection) requestFrozenDismiss(frozenSelection);
						else if (dismissPlan(selection).asksStaying > 0)
							setConfirmView({
								items: selection,
								throughSeq: loaded?.high_water ?? 0,
							});
						else if (bulkEnabled && selection.length > 0)
							void runFrozen("dismiss", {
								items: selection,
								throughSeq: loaded?.high_water ?? 0,
							});
						else dismiss(selection);
					}}
				/>
			</div>

			{refreshFailed && (
				<div className="px-6 pt-3">
					<Alert
						variant="danger"
						role="alert"
						data-notifications-refresh-error=""
					>
						<span className="font-medium">
							{t("ui.notifications.error.refresh.title")}
						</span>{" "}
						{t("ui.notifications.error.refresh.body", {
							time: lastGoodAt
								? formatTime(lastGoodAt, { hour: "2-digit", minute: "2-digit" })
								: "",
						})}
					</Alert>
				</div>
			)}

			<div className={cn("mt-1.5 flex min-h-0 flex-1", !narrow && "gap-3")}>
				{!listHidden && (
					<div
						className={cn(
							"flex min-h-0 flex-col",
							showDetail || !narrow ? "w-[min(560px,46%)] shrink-0" : "flex-1",
							narrow && "w-full",
						)}
					>
						{list.isError && !loaded ? (
							<div
								className="flex flex-col items-start gap-3 px-6 py-6"
								role="alert"
							>
								<p className="text-body text-ink">
									{t("ui.notifications.error.load.title")}
								</p>
								<Button
									variant="tonal"
									size="sm"
									onClick={() => void list.refetch()}
								>
									{t("ui.notifications.error.retry")}
								</Button>
							</div>
						) : !loaded || fillingFilteredView ? (
							<SkeletonRows />
						) : emptyKind ? (
							<EmptyState
								kind={emptyKind}
								onShowAll={
									readState === "all"
										? undefined
										: () => {
												setReadState("all");
												writeStored(READ_STATE_KEY, "all");
											}
								}
								onClearFilters={() => setFilters(DEFAULT_FILTERS)}
								hiddenLowCount={hiddenLowCount}
								onShowAllPriorities={() =>
									setFilters((current) => ({ ...current, priority: "any" }))
								}
							/>
						) : (
							<>
								<div
									ref={listRef}
									// biome-ignore lint/a11y/useSemanticElements: a reel row is a grid row with roving tabindex and in-row action buttons (design.md section 14); a native table cannot host that keyboard contract
									role="grid"
									aria-multiselectable="true"
									aria-label={t("ui.notifications.page.list_label")}
									onKeyDown={onListKeyDown}
									onScroll={(event) => {
										const box = event.currentTarget;
										const atTop = box.scrollTop <= 24;
										if (atTop) {
											reelAnchor.current = null;
										} else {
											captureReelAnchor();
										}
										setIsAtTop(atTop);
										if (
											list.hasNextPage &&
											!list.isFetchingNextPage &&
											box.scrollHeight - box.scrollTop - box.clientHeight < 160
										)
											void list.fetchNextPage();
									}}
									className="flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden ps-3 pe-1.5 pb-4 [overflow-anchor:none] [scrollbar-gutter:stable]"
									data-notifications-list=""
									data-lo-pane-edge-cues="bottom"
								>
									{groups.map((group) => (
										<GroupBlock
											key={group.key}
											group={group}
											nowMs={nowMs}
											openId={notificationId ?? null}
											selected={effectiveSelected}
											selecting={
												frozenSelection
													? frozenSelectionCounts(frozenSelection).count > 0
													: selected.size > 0
											}
											focusedId={focusedId}
											writesPaused={writesPaused}
											exitingIds={exitingIds}
											onExitFinished={finishExit}
											onOpen={openDetail}
											onStartChat={startChat}
											onToggleSelect={toggleSelect}
											onToggleRead={(item) => toggleRead([item])}
											onDismiss={(item) => dismiss([item])}
											onAnswer={answer}
											browserHandoffFor={rowBrowserHandoff}
											onFocusRow={(item) => setFocusId(item.id)}
											onPrefetch={prefetchDetail}
											onDismissSession={requestDismissSession}
											/*
											 * Unknown renders NOTHING (code round 4, R4-1): the loaded
											 * page's number is the lie QA measured, and 0 would claim
											 * the conversation is already clear. While the walk for the
											 * current boundary is in flight or has failed, the header
											 * omits the number and its Dismiss-all control.
											 */
											sessionCount={(sessionId) =>
												scopeCounts?.[sessionId] ?? null
											}
										/>
									))}
								</div>
								{hiddenLowCount > 0 && (
									<LowHiddenFooter
										count={hiddenLowCount}
										onShowAll={() =>
											setFilters((current) => ({
												...current,
												priority: "any",
											}))
										}
									/>
								)}
							</>
						)}
					</div>
				)}
				{!narrow || showDetail ? (
					/*
					 * `min-w-0` IS THE OVERFLOW FIX. A flex item's automatic minimum width
					 * is its content's min-content width, so a body with an unbroken token
					 * (a 200-character URL, an `ssh -L …` line, a fenced command) or an ask
					 * card's long question made this column WIDER than the space beside the
					 * list, and the page clipped it at the window edge - the wrapping rules
					 * inside never ran because their container was never narrower than the
					 * content. Bounding the column lets `.lo-markdown`'s wrapping and the
					 * cards' own `min-w-0` do their job; nothing is hidden to mask it.
					 *
					 * THE FRAME IS THE PANEL TIER (docs/branding.md § radii: 10px, no
					 * edge, ground is the boundary), inset from the window edge by the
					 * same 24px the page header and the list keep, so the pane reads as
					 * the Schedules list frame does rather than a slab flush to the edge.
					 */
					<div
						data-glass-region="panel"
						className={cn(
							"flex min-h-0 min-w-0 flex-1 flex-col rounded-md bg-surface",
							/*
							 * NARROW TAKES THE HEADER'S 24 PX ON BOTH SIDES (design round 1,
							 * D3): a 12 px inset made the card wider than the filter row above
							 * it, and its text lined up with nothing there.
							 */
							narrow ? "mx-6 mb-5 w-auto" : "me-6 mb-5",
						)}
					>
						{showDetail && openItem ? (
							<NotificationDetail
								key={openItem.id}
								item={openItem}
								/* An older revision's body is withheld while its refetch runs
								 * (design D2): the skeleton, not stale text, under the header. */
								detail={detailBehind ? undefined : detail.data}
								loading={detail.isLoading || detailBehind}
								error={detail.isError}
								nowMs={nowMs}
								narrow={narrow}
								writesPaused={writesPaused}
								/* Unknown — pending or failed — renders no number at all. */
								sessionDismissCount={scopeCounts?.[openItem.session.id] ?? null}
								onClose={closeDetail}
								onOpenConversation={openSource}
								onOpenBrowserHandoff={openBrowserRoute}
								onStartChat={startChat}
								onToggleRead={(item) => toggleRead([item])}
								onDismiss={(item) => dismiss([item])}
								onDismissSession={requestDismissSession}
								onCopyLink={copyNotificationLink}
								onOpenProject={(key) =>
									navigate(`/projects/${encodeURIComponent(key)}`)
								}
								/* Facts, not windows: see `refreshAfterAskSettled` (N1). */
								onAsksSettled={(askId, status) => {
									/* This detail intentionally shows conversation-wide asks. Bind the
									 * accepted ask ID, not whichever Update happens to be selected. */
									const id = `ask:${openItem.session.id}:${askId}`;
									const row =
										byId.get(id) ??
										(detail.data?.item.id === id
											? detail.data.item
											: undefined);
									if (row?.source === "ask" && row.ask) {
										setSettledAskRows((current) =>
											new Map(current).set(id, {
												...row,
												read: true,
												ask: { ...row.ask, status },
											}),
										);
									}
									refreshAfterAskSettled(client, openItem.id);
								}}
							/>
						) : (
							<DetailEmpty />
						)}
					</div>
				) : null}
			</div>

			{operationBusy && !operationProgress && (
				<Spinner label={t("ui.notifications.page.loading")} />
			)}
			{operationProgress && (
				<OperationProgressLine progress={operationProgress} />
			)}
			{confirmView && (
				<ConfirmDismissView
					count={
						"snapshot" in confirmView
							? frozenSelectionCounts(confirmView.snapshot).eligible
							: dismissPlan(confirmView.items).dismissable.length
					}
					asks={
						"snapshot" in confirmView
							? frozenSelectionCounts(confirmView.snapshot).asks
							: dismissPlan(confirmView.items).asksStaying
					}
					beyondPage={
						"snapshot" in confirmView &&
						frozenSelectionCounts(confirmView.snapshot).eligible >
							order.filter(
								(item) =>
									!isLiveAsk(item) &&
									selectedBySnapshot(item, confirmView.snapshot),
							).length
					}
					onCancel={() => setConfirmView(null)}
					onConfirm={() => {
						const confirmation = confirmView;
						setConfirmView(null);
						if ("snapshot" in confirmation)
							void runFrozen("dismiss", confirmation.snapshot);
						else if (bulkEnabled) void runFrozen("dismiss", confirmation);
						else dismiss(confirmation.items);
					}}
					onReviewAsks={() => {
						setConfirmView(null);
						clearSelection();
						setFilters((current) => ({ ...current, kind: "asks" }));
					}}
				/>
			)}
			{confirmSession && (
				<ConfirmDismissSession
					title={confirmSession.title}
					count={confirmSession.count}
					onConfirm={confirmDismissSession}
					onCancel={() => setConfirmSession(null)}
				/>
			)}
		</div>
	);
};

/* ----------------------------------------------------------------- groups */

const groupTitle = (group: NotificationGroup): string => {
	switch (group.kind) {
		case "waiting":
			return t("ui.notifications.group.waiting");
		case "conversation":
			return group.conversationDeleted
				? t("ui.notifications.source.conversation_deleted")
				: group.title || t("ui.notifications.group.untitled");
		case "time":
			return group.key === "today"
				? t("ui.notifications.group.today")
				: group.key === "yesterday"
					? t("ui.notifications.group.yesterday")
					: group.key === "week"
						? t("ui.notifications.group.week")
						: t("ui.notifications.group.older");
	}
};

const GroupBlock: FC<{
	group: NotificationGroup;
	nowMs: number;
	openId: string | null;
	selected: ReadonlySet<string>;
	selecting: boolean;
	focusedId: string | null;
	writesPaused: boolean;
	exitingIds: ReadonlySet<string>;
	onExitFinished: (id: string) => void;
	onOpen: (item: DesktopNotificationItem) => void;
	onStartChat: (item: DesktopNotificationItem) => void;
	onToggleSelect: (item: DesktopNotificationItem, shift: boolean) => void;
	onToggleRead: (item: DesktopNotificationItem) => void;
	onDismiss: (item: DesktopNotificationItem) => void;
	onAnswer: (item: DesktopNotificationItem) => void;
	onFocusRow: (item: DesktopNotificationItem) => void;
	onPrefetch: (item: DesktopNotificationItem) => void;
	browserHandoffFor: (
		item: DesktopNotificationItem,
	) => NotificationRowProps["browserHandoff"];
	onDismissSession: (sessionId: string, title: string) => void;
	sessionCount: (sessionId: string) => number | null;
}> = ({ group, onDismissSession, sessionCount, ...row }) => {
	/*
	 * THE OLDER GROUP STARTS COLLAPSED (design § 5 "very high volume"): the
	 * reader's job is the recent end of the reel.
	 */
	const [collapsed, setCollapsed] = useState(
		group.kind === "time" && group.key === "older",
	);
	const count =
		group.kind === "conversation" ? sessionCount(group.sessionId) : 0;
	return (
		<div
			// biome-ignore lint/a11y/useSemanticElements: a rowgroup of the reel's grid; group rows are not a table section
			role="rowgroup"
			data-notification-group={group.key}
			className="flex flex-col gap-0.5 not-first:mt-2"
		>
			{/*
			 * The group's header row. `tabIndex={-1}`: reachable programmatically
			 * but never a tab stop and never walked by the arrow keys (design.md
			 * section 14: group headers cannot be focused).
			 */}
			{/*
			 * THE BAND, NOT A PLATE (operator report, 2026-11-05: "the group
			 * headers paint as solid dark bars across the panel ... holes punched
			 * in the backdrop rather than layers on it"). `bg-canvas` is right off
			 * glass but opaque, so on a translucent page the header was the page's
			 * own tone at alpha 1.0 over a page at the user's alpha - a seam with
			 * nothing blurred under it.
			 *
			 * `data-glass-plane="band-backdrop"` is the isolating band: the
			 * elevated role at `max(--lo-glass-a-elevated, --lo-glass-a-band-floor)`
			 * plus `blur(12px)` (styles/index.css, where the role choice is argued
			 * and measured - the page's own canvas role misses the ink floors on 17 of
			 * the theme set's 18 light palettes, all but `highContrastLight`). The floor rather than the field overlay
			 * because a row's TITLE passes under this label at the same x, which is
			 * the collision the Finder band was given its floor for. Sticky geometry
			 * keeps `sticky top-0` and `z-[1]` in a compact 28px band so rows still
			 * scroll cleanly under it.
			 */}
			<div
				// biome-ignore lint/a11y/useSemanticElements: a grid's group header row; a native <tr> cannot sit in this flex column
				role="row"
				tabIndex={-1}
				data-glass-plane="band-backdrop"
				className="sticky top-0 z-[1] flex h-7 items-center gap-2 rounded-sm bg-canvas px-3 font-medium text-ink-dim text-meta"
			>
				<span
					// biome-ignore lint/a11y/useSemanticElements: the group's header cell inside the grid's header row
					role="rowheader"
					className="flex min-w-0 items-center gap-1.5"
				>
					{group.kind === "time" && group.key === "older" ? (
						<button
							type="button"
							/*
							 * A 24px MINIMUM TARGET (design audit OD7; WCAG 2.5.8). The
							 * disclosure measured 59x17 - the only failing target on the page.
							 * The height sits on the button so the 28px header band keeps its
							 * rhythm.
							 */
							className="inline-flex min-h-6 items-center gap-1 hover:text-ink"
							aria-expanded={!collapsed}
							onClick={() => setCollapsed((value) => !value)}
						>
							{groupTitle(group)}
							<span className="font-normal text-ink-dim tabular-nums">
								{group.items.length}
							</span>
							{collapsed ? <ChevronDown size={12} /> : <ChevronUp size={12} />}
						</button>
					) : (
						<>
							<span className="truncate">{groupTitle(group)}</span>
							<span className="font-normal text-ink-dim tabular-nums">
								{group.items.length}
							</span>
						</>
					)}
				</span>
				{group.kind === "conversation" && count !== null && count > 0 && (
					<>
						<span className="flex-1" />
						<Button
							variant="ghost"
							size="sm"
							className="font-normal text-ink-muted hover:bg-row-hover hover:text-ink"
							onClick={() => onDismissSession(group.sessionId, group.title)}
						>
							{t("ui.notifications.group.dismiss_session", {
								count: formatNumber(count),
							})}
						</Button>
					</>
				)}
			</div>
			{!collapsed &&
				group.items.map((item) => (
					<NotificationRowExit
						key={item.id}
						exiting={row.exitingIds.has(item.id)}
						onExited={() => row.onExitFinished(item.id)}
					>
						<NotificationRow
							item={item}
							nowMs={row.nowMs}
							open={row.openId === item.id}
							picked={row.selected.has(item.id)}
							selecting={row.selecting}
							focused={row.focusedId === item.id}
							writesPaused={row.writesPaused}
							onOpen={row.onOpen}
							onStartChat={row.onStartChat}
							onToggleSelect={row.onToggleSelect}
							onToggleRead={row.onToggleRead}
							onDismiss={row.onDismiss}
							onAnswer={row.onAnswer}
							browserHandoff={row.browserHandoffFor(item)}
							onFocusRow={row.onFocusRow}
							onPrefetch={row.onPrefetch}
						/>
					</NotificationRowExit>
				))}
		</div>
	);
};

const LowHiddenFooter: FC<{
	count: number;
	onShowAll: () => void;
	centered?: boolean;
}> = ({ count, onShowAll, centered = false }) => (
	<div
		data-notifications-low-hidden=""
		className={cn(
			"flex shrink-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-ink-dim text-meta",
			centered ? "justify-center px-0 py-0" : "mx-3 px-3 pt-2 pb-5",
		)}
	>
		<span>{t("ui.notifications.low_hidden.summary", { count })}</span>
		<span aria-hidden="true" className="text-ink-muted">
			·
		</span>
		<button
			type="button"
			data-notifications-low-hidden-show-all=""
			onClick={onShowAll}
			className="-mx-1 inline-flex min-h-6 items-center rounded-sm px-1 font-medium text-ink-muted underline decoration-current/35 underline-offset-3 transition-colors duration-fast ease-out-quart hover:text-ink hover:decoration-current focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2"
		>
			{t("ui.notifications.low_hidden.show_all")}
		</button>
	</div>
);

const EmptyState: FC<{
	kind: "caught_up" | "none" | "filtered";
	onShowAll?: () => void;
	onClearFilters: () => void;
	hiddenLowCount: number;
	onShowAllPriorities: () => void;
}> = ({
	kind,
	onShowAll,
	onClearFilters,
	hiddenLowCount,
	onShowAllPriorities,
}) => (
	<div
		className="flex flex-1 flex-col items-center justify-center gap-3 px-6 py-16 text-center"
		data-notifications-empty={kind}
	>
		{kind === "caught_up" && (
			<CheckCheck size={24} aria-hidden="true" className="text-ink-muted" />
		)}
		<p className="text-heading text-ink">
			{kind === "caught_up"
				? t("ui.notifications.empty.caught_up.title")
				: kind === "none"
					? t("ui.notifications.empty.none.title")
					: t("ui.notifications.empty.filtered.title")}
		</p>
		{kind !== "filtered" && (
			<p className="max-w-96 text-body-sm text-ink-muted">
				{kind === "caught_up"
					? t("ui.notifications.empty.caught_up.body")
					: t("ui.notifications.empty.none.body")}
			</p>
		)}
		{kind === "caught_up" && onShowAll && (
			<Button variant="tonal" size="sm" onClick={onShowAll}>
				{t("ui.notifications.empty.caught_up.show_all")}
			</Button>
		)}
		{kind === "filtered" && (
			<Button variant="tonal" size="sm" onClick={onClearFilters}>
				{t("ui.notifications.filter.clear")}
			</Button>
		)}
		{hiddenLowCount > 0 && (
			<LowHiddenFooter
				centered
				count={hiddenLowCount}
				onShowAll={onShowAllPriorities}
			/>
		)}
	</div>
);

/**
 * The Shift+E / "Dismiss all n" confirm (design § 7.2): a small modal with
 * Enter confirming. A dialog rather than a popover anchored to a row, because
 * the same confirm is reached from the detail's From card, the ⋯ menu and a
 * group header, which have no shared anchor.
 */
const ConfirmDismissSession: FC<{
	title: string;
	count: number;
	onConfirm: () => void;
	onCancel: () => void;
}> = ({ title, count, onConfirm, onCancel }) => (
	<Dialog open onOpenChange={(open) => !open && onCancel()}>
		<DialogContent className="max-w-sm">
			<DialogTitle>
				{t("ui.notifications.confirm.dismiss_session", {
					count,
					source: title,
				})}
			</DialogTitle>
			<div className="mt-4 flex justify-end gap-2">
				<Button variant="tonal" onClick={onCancel}>
					{t("ui.notifications.confirm.cancel")}
				</Button>
				<Button
					variant="danger"
					autoFocus
					onClick={onConfirm}
					data-notifications-confirm=""
				>
					{t("ui.notifications.confirm.dismiss_session_ok")}
				</Button>
			</div>
		</DialogContent>
	</Dialog>
);

/* ----------------------------------------------------------------- toolbar */

type ToolbarProps = {
	/**
	 * View-currency controls (refresh, and the "N new" back-to-top chip while
	 * scrolled) pinned to the band's trailing edge in BOTH modes. They lived in a
	 * header row of their own until the visible page title was removed; a row
	 * holding one icon is stray chrome, so the band carries them instead.
	 * Refresh stays reachable while selecting, exactly as it was in the header.
	 */
	trailing?: ReactNode;
	undoFocusTarget: Ref<HTMLButtonElement>;
	bulkEnabled: boolean;
	loaded: DesktopNotificationsList | undefined;
	/** Watermark-resolved `low_unread_count` shared across list facts and count feed. */
	serverLowUnreadCount?: number;
	readState: "unread" | "all";
	onReadState: (next: "unread" | "all") => void;
	filters: NotificationFilters;
	setFilters: (
		update: (current: NotificationFilters) => NotificationFilters,
	) => void;
	grouping: NotificationGrouping;
	setGrouping: (next: NotificationGrouping) => void;
	sources: [string, string, number][];
	writesPaused: boolean;
	markAllRead: () => void;
	selectionCount: number;
	asksCount: number;
	allChecked: boolean | "indeterminate";
	frozen: boolean;
	readIncludesAsks: boolean;
	newItemsOutsideSelection: boolean;
	onDismissAll: () => void;
	/**
	 * The view has nothing on it at all, so `Dismiss all` has nothing to act on.
	 *
	 * A server preview answers zero here and the press is a no-op, but the control
	 * still PAINTED as live: it carried the same ground, border and ink as the
	 * enabled filter triggers beside it, while its own neighbour in the same band,
	 * `Mark all read`, sat correctly greyed. Two inert controls disagreeing about
	 * it is the defect (design review round 1, D3, "All caught up"); this fact is
	 * derived from the page's own empty-state predicate so the paint cannot drift
	 * from what is actually rendered.
	 */
	nothingToDismiss: boolean;
	/** Rows the Unread filter draws, so its chip cannot disagree with the rail. */
	visibleUnread: number;
	onSelectAll: () => void;
	onClearSelection: () => void;
	onReviewAsks: () => void;
	onBulkRead: (verb: "read" | "unread") => void;
	onBulkDismiss: () => void;
};

/**
 * The 40px band at the top of the page (the first row in the inset since the
 * header row went). While anything is selected, the selection bar REPLACES the
 * toolbar in the same band so nothing reflows (design § 7.1); `trailing` closes
 * the band in both modes.
 */
const Toolbar: FC<ToolbarProps> = ({
	trailing,
	undoFocusTarget,
	loaded,
	serverLowUnreadCount,
	bulkEnabled,
	readState,
	onReadState,
	filters,
	setFilters,
	grouping,
	setGrouping,
	sources,
	writesPaused,
	markAllRead,
	selectionCount,
	asksCount,
	allChecked,
	frozen,
	readIncludesAsks,
	newItemsOutsideSelection,
	onDismissAll,
	nothingToDismiss,
	visibleUnread,
	onSelectAll,
	onClearSelection,
	onReviewAsks,
	onBulkRead,
	onBulkDismiss,
}) => {
	const asksStaying = asksCount;
	const dismissableCount = selectionCount - asksCount;
	const selecting = selectionCount > 0;
	/*
	 * `ms-auto`, logical rather than `ml-auto`, so the group hugs the inline END:
	 * the right edge in LTR and the left in RTL. It matters when the band wraps -
	 * the group can land on a line of its own, where the preceding `flex-1`
	 * spacer no longer pushes it, and `ms-auto` keeps it at the trailing edge
	 * instead of stranding it at the start. `shrink-0` keeps the 28px square.
	 */
	const trailingGroup = trailing ? (
		<div
			className="ms-auto flex shrink-0 items-center gap-1.5"
			data-notifications-toolbar-trailing=""
		>
			{trailing}
		</div>
	) : null;

	return (
		<div
			className="flex min-h-10 shrink-0 flex-wrap items-center gap-1.5 py-1"
			data-notifications-toolbar={selecting ? "selection" : "filters"}
		>
			{/* Always present: selection must be discoverable without hovering a row.
			 * The indeterminate state describes a partial filtered selection.
			 * 20px slot at 24px inset puts the checkbox centre on x=34px, matching the
			 * 20px row lead slot below (`ps-3` + `px-3`). Coarse input still gets 44px. */}
			<span className="inline-flex size-5 shrink-0 items-center justify-center pointer-coarse:size-11">
				<Checkbox
					hitArea="comfortable"
					checked={allChecked}
					aria-label={t("ui.notifications.select.all")}
					disabled={!bulkEnabled || !loaded || writesPaused}
					title={
						!bulkEnabled
							? t("ui.notifications.bulk.update_required")
							: undefined
					}
					onCheckedChange={onSelectAll}
					data-notifications-select-all=""
				/>
			</span>
			{selecting ? (
				<>
					<span
						className="font-medium text-body-sm text-ink"
						title={frozen ? t("ui.notifications.bulk.frozen_hint") : undefined}
					>
						{t("ui.notifications.select.count", {
							count: formatNumber(selectionCount),
						})}
					</span>
					<Button
						variant="ghost"
						size="sm"
						disabled={
							frozen &&
							(readIncludesAsks ? selectionCount : dismissableCount) === 0
						}
						aria-disabled={writesPaused || undefined}
						className={cn(
							"font-normal text-ink-muted hover:bg-row-hover hover:text-ink",
							writesPaused &&
								"text-ink-disabled hover:bg-transparent hover:text-ink-disabled active:bg-transparent active:text-ink-disabled",
						)}
						title={t("ui.notifications.bulk.read_hint")}
						data-notifications-bulk-read="read"
						onClick={() => !writesPaused && onBulkRead("read")}
					>
						<Check />
						{frozen && !readIncludesAsks
							? t("ui.notifications.bulk_updates.read", {
									count: dismissableCount,
								})
							: t("ui.notifications.select.mark_read")}
					</Button>
					<Button
						variant="ghost"
						size="sm"
						disabled={
							frozen &&
							(readIncludesAsks ? selectionCount : dismissableCount) === 0
						}
						aria-disabled={writesPaused || undefined}
						className={cn(
							"font-normal text-ink-muted hover:bg-row-hover hover:text-ink",
							writesPaused &&
								"text-ink-disabled hover:bg-transparent hover:text-ink-disabled active:bg-transparent active:text-ink-disabled",
						)}
						data-notifications-bulk-read="unread"
						onClick={() => !writesPaused && onBulkRead("unread")}
					>
						<Circle />
						{frozen && !readIncludesAsks
							? t("ui.notifications.bulk_updates.unread", {
									count: dismissableCount,
								})
							: t("ui.notifications.select.mark_unread")}
					</Button>
					<Button
						variant="ghost"
						size="sm"
						aria-disabled={writesPaused || dismissableCount === 0 || undefined}
						className={cn(
							"font-normal text-ink-muted hover:bg-row-hover hover:text-ink",
							(writesPaused || dismissableCount === 0) &&
								"text-ink-disabled hover:bg-transparent hover:text-ink-disabled active:bg-transparent active:text-ink-disabled",
						)}
						onClick={() =>
							!writesPaused && dismissableCount > 0 && onBulkDismiss()
						}
						title={t("ui.notifications.bulk.dismiss_hint")}
						data-notifications-bulk-dismiss={dismissableCount}
					>
						<X />
						{t("ui.notifications.select.dismiss", {
							count: formatNumber(dismissableCount),
						})}
					</Button>
					{asksStaying > 0 && (
						<span
							className="text-ink-dim text-meta"
							// biome-ignore lint/a11y/useSemanticElements: `role="status"` is a live region with no element of its own; `<output>` is a form's result, and this is a page notice
							role="status"
							data-notifications-asks-stay={asksStaying}
						>
							{t("ui.notifications.select.asks_stay", { count: asksStaying })}
						</span>
					)}
					{asksStaying > 0 && (
						<Button
							variant="ghost"
							size="sm"
							className="font-normal text-ink-muted hover:bg-row-hover hover:text-ink"
							onClick={onReviewAsks}
						>
							{t("ui.notifications.bulk.review_asks")}
						</Button>
					)}
					<span className="flex-1" />
					<Button
						variant="ghost"
						size="sm"
						className="font-normal text-ink-muted hover:bg-row-hover hover:text-ink"
						ref={undoFocusTarget}
						onClick={onClearSelection}
					>
						{t("ui.notifications.select.clear")}
						<kbd className="ms-1 text-ink-dim text-meta">
							{/* i18n: ignore key cap name printed on the physical key, not prose */}
							Esc
						</kbd>
					</Button>
					{/* Before the full-width notice, so the notice stays the last line. */}
					{trailingGroup}
					{newItemsOutsideSelection && (
						<p
							className="basis-full text-meta text-ink-muted"
							data-notifications-new-outside-selection=""
						>
							{/*
							 * The count is the frozen server snapshot, while an ask that arrived
							 * afterward remains visibly unchecked. Reuse the shipped notices to
							 * explain both facts without adding catalogue copy during the audit.
							 */}
							{t("ui.notifications.bulk_updates.new_items")}{" "}
							{t("ui.notifications.ask.stays")}
						</p>
					)}
				</>
			) : (
				<>
					{/*
					 * THE TRACK IS A WELL, THE SEGMENTS ARE OVERLAYS. Off glass this
					 * pair is `bg-sunken` with a `bg-elevated` selected pill, which is
					 * right on an opaque page - but opaque `sunken` is a slab in a
					 * see-through column and the pill is a second one. The
					 * `data-glass-well` opt-in gives the track the field overlay and
					 * makes the checked segment the selected-row overlay
					 * (styles/index.css, "A WELL'S SELECTED SEGMENT ON A PANE'S OWN TRACK"
					 * and the canvas well rule it defers to) - the tab controls' own selected
					 * step on this ground. The Settings filter bar wears the same field track
					 * but keeps an opaque `bg-surface` on its pressed segment, and its segments
					 * are `aria-pressed` buttons rather than a checked segment, so that rule
					 * deliberately does not reach them. Every class here still paints the unchanged flat pair off glass.
					 */}
					<div
						role="radiogroup"
						aria-label={t("ui.notifications.filter.read_state")}
						data-glass-well=""
						className="flex items-center gap-0.5 rounded-md bg-sunken p-0.5"
					>
						{(["unread", "all"] as const).map((value) => (
							<button
								key={value}
								type="button"
								// biome-ignore lint/a11y/useSemanticElements: a two-option segmented control; native radios cannot carry the count numeral inside the segment
								role="radio"
								aria-checked={readState === value}
								ref={readState === value ? undoFocusTarget : undefined}
								onClick={() => onReadState(value)}
								className={cn(
									"flex h-7 items-center gap-1.5 rounded-sm px-2.5 text-meta",
									readState === value
										? "bg-elevated font-medium text-ink"
										: "text-ink-dim hover:text-ink",
								)}
							>
								{value === "unread"
									? t("ui.notifications.filter.unread")
									: t("ui.notifications.filter.all")}
								{value === "unread" && visibleUnread > 0 && (
									<span className="font-normal text-ink-dim text-meta-sm tabular-nums">
										{countLabel(visibleUnread, 99)}
									</span>
								)}
							</button>
						))}
					</div>
					{(
						[
							{
								label: t("ui.notifications.filter.kind"),
								value: filters.kind,
								options: ["all", "asks", "updates"] as const,
								isDefault: filters.kind === DEFAULT_FILTERS.kind,
								set: (value: string) =>
									setFilters((current) => ({
										...current,
										kind: value as NotificationFilters["kind"],
									})),
								optionLabel: (value: string) =>
									value === "asks"
										? t("ui.notifications.filter.kind_asks")
										: value === "updates"
											? t("ui.notifications.filter.kind_updates")
											: t("ui.notifications.filter.kind_all"),
							},
							{
								label: t("ui.notifications.filter.priority"),
								value: filters.priority,
								options: ["normal_up", "high", "any"] as const,
								isDefault: filters.priority === DEFAULT_FILTERS.priority,
								set: (value: string) =>
									setFilters((current) => ({
										...current,
										priority: value as NotificationFilters["priority"],
									})),
								optionLabel: (value: string) =>
									value === "high"
										? t("ui.notifications.filter.priority_high")
										: value === "normal_up"
											? t("ui.notifications.filter.priority_normal_up")
											: t("ui.notifications.filter.priority_any"),
							},
						] as const
					).map(({ label, value, options, isDefault, set, optionLabel }) => (
						<DropdownMenu key={label}>
							<DropdownMenuTrigger asChild>
								<Button
									variant="ghost"
									size="sm"
									disabled={!loaded}
									className={cn(
										"disabled:[&_span]:text-ink-disabled disabled:[&_svg]:text-ink-disabled",
										isDefault
											? "font-normal text-ink-dim hover:bg-row-hover hover:text-ink"
											: "bg-row-selected font-medium text-ink hover:bg-accent-wash hover:text-ink hover:[&_svg]:text-ink",
									)}
								>
									<FilterChipText
										label={label}
										value={optionLabel(value)}
										emphasised={!isDefault}
									/>
									<ChevronDown
										className="size-3! text-ink-dim"
										aria-hidden="true"
									/>
								</Button>
							</DropdownMenuTrigger>
							<DropdownMenuContent align="start">
								<DropdownMenuRadioGroup value={value} onValueChange={set}>
									{options.map((option) => (
										<DropdownMenuRadioItem key={option} value={option}>
											{optionLabel(option)}
										</DropdownMenuRadioItem>
									))}
								</DropdownMenuRadioGroup>
							</DropdownMenuContent>
						</DropdownMenu>
					))}
					{sources.length > 0 && (
						<DropdownMenu>
							<DropdownMenuTrigger asChild>
								<Button
									variant="ghost"
									size="sm"
									disabled={!loaded}
									className={cn(
										"disabled:[&_span]:text-ink-disabled disabled:[&_svg]:text-ink-disabled",
										filters.from === null
											? "font-normal text-ink-dim hover:bg-row-hover hover:text-ink"
											: "bg-row-selected font-medium text-ink hover:bg-accent-wash hover:text-ink hover:[&_svg]:text-ink",
									)}
								>
									<FilterChipText
										label={t("ui.notifications.filter.from")}
										value={
											filters.from === null
												? t("ui.notifications.filter.from_all")
												: (sources.find(([id]) => id === filters.from)?.[1] ??
													t("ui.notifications.group.untitled"))
										}
										emphasised={filters.from !== null}
									/>
									<ChevronDown
										className="size-3! text-ink-dim"
										aria-hidden="true"
									/>
								</Button>
							</DropdownMenuTrigger>
							<DropdownMenuContent align="start">
								<DropdownMenuRadioGroup
									value={filters.from ?? ""}
									onValueChange={(value) =>
										setFilters((current) => ({
											...current,
											from: value || null,
										}))
									}
								>
									<DropdownMenuRadioItem value="">
										{t("ui.notifications.filter.from_all")}
									</DropdownMenuRadioItem>
									{sources.map(([id, title, count]) => (
										<DropdownMenuRadioItem key={id} value={id}>
											<span className="min-w-0 flex-1 truncate">{title}</span>
											<span className="ms-3 text-ink-dim text-meta tabular-nums">
												{count}
											</span>
										</DropdownMenuRadioItem>
									))}
								</DropdownMenuRadioGroup>
							</DropdownMenuContent>
						</DropdownMenu>
					)}
					{filtersActive(filters) && (
						<Button
							variant="ghost"
							size="sm"
							className="font-normal text-ink-muted hover:bg-row-hover hover:text-ink"
							onClick={() => setFilters(() => DEFAULT_FILTERS)}
						>
							{t("ui.notifications.filter.clear")}
						</Button>
					)}
					<span className="flex-1" />
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<Button
								variant="ghost"
								size="sm"
								className={cn(
									grouping === "time"
										? "font-normal text-ink-dim hover:bg-row-hover hover:text-ink"
										: "bg-row-selected font-medium text-ink hover:bg-accent-wash hover:text-ink hover:[&_svg]:text-ink",
								)}
							>
								<FilterChipText
									label={t("ui.notifications.filter.group")}
									value={
										grouping === "time"
											? t("ui.notifications.filter.group_time")
											: t("ui.notifications.filter.group_conversation")
									}
									emphasised={grouping !== "time"}
								/>
								<ChevronDown
									className="size-3! text-ink-dim"
									aria-hidden="true"
								/>
							</Button>
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end">
							<DropdownMenuRadioGroup
								value={grouping}
								onValueChange={(value) => {
									const next =
										value === "conversation" ? "conversation" : "time";
									setGrouping(next);
									writeStored(GROUPING_KEY, next);
								}}
							>
								<DropdownMenuRadioItem value="time">
									{t("ui.notifications.filter.group_time")}
								</DropdownMenuRadioItem>
								<DropdownMenuRadioItem value="conversation">
									{t("ui.notifications.filter.group_conversation")}
								</DropdownMenuRadioItem>
							</DropdownMenuRadioGroup>
						</DropdownMenuContent>
					</DropdownMenu>
					<Button
						variant="ghost"
						size="sm"
						/*
						 * Nothing unread is a real `disabled`: there is nothing to do, and
						 * the button should read as unavailable. A paused write stays
						 * `aria-disabled` so it keeps focus and its tooltip says why.
						 */
						disabled={
							!loaded ||
							((loaded?.unread_count ?? 0) +
								(loaded?.waiting_unread_count ?? 0) +
								(filters.priority === "any"
									? (serverLowUnreadCount ?? loaded?.low_unread_count ?? 0)
									: 0) ===
								0 &&
								visibleUnread === 0)
						}
						aria-disabled={writesPaused || undefined}
						className={cn(
							"font-normal text-ink-muted hover:bg-row-hover hover:text-ink disabled:text-ink-disabled",
							writesPaused &&
								"text-ink-disabled hover:bg-transparent hover:text-ink-disabled active:bg-transparent active:text-ink-disabled",
						)}
						title={
							writesPaused ? t("ui.notifications.writes_paused_tip") : undefined
						}
						onClick={() => {
							if (
								!loaded ||
								writesPaused ||
								(loaded.unread_count +
									loaded.waiting_unread_count +
									(filters.priority === "any"
										? (serverLowUnreadCount ?? loaded.low_unread_count ?? 0)
										: 0) ===
									0 &&
									visibleUnread === 0)
							)
								return;
							markAllRead();
						}}
						data-notifications-mark-all=""
					>
						<CheckCheck />
						{t("ui.notifications.action.mark_all_read")}
					</Button>
					<Button
						variant="ghost"
						size="sm"
						disabled={
							!bulkEnabled || !loaded || writesPaused || nothingToDismiss
						}
						className="font-normal text-ink-muted hover:bg-row-hover hover:text-ink disabled:text-ink-disabled"
						onClick={onDismissAll}
						title={t(
							bulkEnabled
								? "ui.notifications.bulk.dismiss_hint"
								: "ui.notifications.bulk.update_required",
						)}
						data-notifications-dismiss-all=""
					>
						<X />
						{t("ui.notifications.bulk.dismiss_all")}
					</Button>
					{trailingGroup}
				</>
			)}
		</div>
	);
};

/**
 * A filter chip's "Kind: All" text. The pair is ONE message (`filter.chip`) so a
 * locale owns its own punctuation and spacing (French puts a space before the
 * colon); the value alone steps up to `ink` + medium weight when the filter is
 * off its default (design section 2), which is why the value is wrapped by
 * splitting on the formatted value rather than concatenating two keys.
 */
const FilterChipText: FC<{
	label: string;
	value: string;
	emphasised: boolean;
}> = ({ label, value, emphasised }) => {
	const text = t("ui.notifications.filter.chip", { label, value });
	const at = text.lastIndexOf(value);
	if (at < 0) return <span>{text}</span>;
	return (
		<span>
			<span className="text-ink-dim">{text.slice(0, at)}</span>
			<span
				className={cn(emphasised ? "font-medium text-ink" : "text-ink-muted")}
			>
				{value}
			</span>
			<span className="text-ink-dim">{text.slice(at + value.length)}</span>
		</span>
	);
};

const DetailEmpty: FC = () => (
	<div className="flex h-full flex-col items-center justify-center gap-2.5 p-6 text-center">
		<Bell
			size={18}
			strokeWidth={1.6}
			aria-hidden="true"
			className="text-ink-dim"
		/>
		<p className="text-body-sm text-ink-dim">
			{t("ui.notifications.detail.empty")}
		</p>
	</div>
);

const SkeletonRows: FC = () => (
	<div
		// biome-ignore lint/a11y/useSemanticElements: `role="status"` is a live region with no element of its own; `<output>` is a form's result, and this is a page notice
		role="status"
		aria-label={t("ui.notifications.page.loading")}
		className="flex flex-col gap-0.5 ps-3 pe-1.5"
	>
		{Array.from({ length: 7 }, (_, index) => (
			<div
				// biome-ignore lint/suspicious/noArrayIndexKey: fixed skeleton slots
				key={index}
				className="flex h-14 items-center gap-2.5 rounded-md px-3"
				data-notification-skeleton=""
			>
				<div className="flex w-5 shrink-0 justify-center">
					<Skeleton className="size-1.5 rounded-full bg-elevated" />
				</div>
				<Skeleton className="size-4 shrink-0 bg-elevated" />
				<div className="flex flex-1 flex-col gap-1.5">
					<Skeleton
						className={cn("h-3 bg-elevated", index % 2 ? "w-2/3" : "w-1/2")}
					/>
					<Skeleton
						className={cn("h-2.5 bg-elevated", index % 3 ? "w-1/3" : "w-2/5")}
					/>
				</div>
			</div>
		))}
	</div>
);

/** Only hidden results or mixed asks interrupt the ordinary dismiss gesture. */
const ConfirmDismissView: FC<{
	count: number;
	asks: number;
	beyondPage: boolean;
	onConfirm: () => void;
	onCancel: () => void;
	onReviewAsks: () => void;
}> = ({ count, asks, beyondPage, onConfirm, onCancel, onReviewAsks }) => (
	<Dialog open onOpenChange={(open) => !open && onCancel()}>
		<DialogContent className="max-w-md">
			<DialogTitle>
				{t("ui.notifications.bulk.confirm_title", { count })}
			</DialogTitle>
			{beyondPage && (
				<p className="text-body-sm text-ink-muted">
					{t("ui.notifications.bulk.beyond_page")}
				</p>
			)}
			{asks > 0 && (
				<p className="text-body-sm text-ink-muted">
					{t("ui.notifications.bulk.asks_hint")}
				</p>
			)}
			<div className="mt-4 flex flex-wrap justify-end gap-2">
				{asks > 0 && (
					<Button variant="ghost" onClick={onReviewAsks}>
						{t("ui.notifications.bulk.review_asks")}
					</Button>
				)}
				<Button variant="tonal" onClick={onCancel}>
					{t("ui.notifications.confirm.cancel")}
				</Button>
				<Button
					variant="danger"
					disabled={count === 0}
					onClick={onConfirm}
					data-notifications-confirm-view=""
				>
					{t("ui.notifications.confirm.dismiss_session_ok")}
				</Button>
			</div>
		</DialogContent>
	</Dialog>
);
