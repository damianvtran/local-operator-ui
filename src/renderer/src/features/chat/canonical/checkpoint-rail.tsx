import { USER_CONTENT_CLASS } from "@shared/analytics/autocapture-privacy";
import { Popover, PopoverAnchor, PopoverContent } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import type {
	FC,
	KeyboardEvent as ReactKeyboardEvent,
	PointerEvent as ReactPointerEvent,
} from "react";
import {
	memo,
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import type { Checkpoint } from "../../../../../shared/desktop-contract";
import {
	CHECKPOINT_MARK_CLASS,
	checkpointAriaLabel,
	checkpointMarkState,
	checkpointTurnCount,
} from "./checkpoint-model";

/**
 * The transcript's checkpoint rail: a subtle inline-end overlay whose marks are
 * the conversation's user messages, with a direct message preview tooltip and a
 * press that jumps to the turn.
 *
 * ## Geometry
 *
 * One mark per user message, drawn as a compact horizontal dash (12x1.5px) in a
 * fixed 8px pitch, inline-end-aligned inside a 24px frame at `inset-inline-end:
 * 12px` (or `308px` when clearing an expanded gutter `<OverviewCard>`),
 * vertically centred with `max-height: min(band - 64px, 420px)` and its own
 * scroll (24px mask fades, no chrome) when the conversation outgrows it. The
 * rail hides below a 900px chat column.
 *
 * The pitch is FIXED rather than seq-proportional so long conversations never
 * compress early turns into overlapping marks.
 *
 * ## The hover lane (perf)
 *
 * ONE rail-level `previewId` scalar and per-mark `onPointerMove`; each mark is
 * `memo`ised and its state derives from that scalar, so a fly-over re-renders
 * exactly the two marks whose state flips. Hovering triggers no background
 * naming requests — user ticks preview the user's own message text directly.
 *
 * ## Virtualised (conversation-first-paint, lane P1)
 *
 * The fixed pitch makes virtualisation exact: mark `i` sits at
 * `RAIL_TRACK_PAD_PX + i * RAIL_PITCH_PX` (plus the building mark when shown),
 * so only marks inside the port plus one port either side are mounted. Three
 * marks stay mounted even outside the window: the ROVING mark (the toolbar's
 * only tab stop), the mark whose CARD is open (the popover's anchor) and the
 * PREVIEWED mark (under the pointer).
 *
 * ## States (quiet subtle ladder)
 *
 * rest `scaleX(0.5)` in `ink-disabled` (6px); preview `scaleX(0.85)` in
 * `ink-dim` (10.2px); active `scaleX(1)` in `ink-muted` (12px, reading
 * position); unloaded `scaleX(0.35)` in `ink-disabled` at 70% opacity (4.2px).
 * Transitions use `duration-fast` on transform+colour and turn off under
 * reduced motion. Keyboard `:focus-visible` uses the global `outline` rule
 * (never `box-shadow`).
 *
 * ## The hover card
 *
 * One Radix popover re-anchored to the previewed mark, `side="left"`, at most
 * 300px wide, `role="tooltip"` and `pointer-events-none`: it previews the
 * user's own message text (`line-clamp-3`, masked with `USER_CONTENT_CLASS`).
 */

/** Hover intent (D5): ~120 ms to open, ~80 ms to close. Exported for tests. */
export const CHECKPOINT_CARD_OPEN_DELAY_MS = 120;
export const CHECKPOINT_CARD_CLOSE_DELAY_MS = 80;

/**
 * The rail's fixed geometry, in CSS px. These restate the classes the marks and
 * the track carry (`h-2`, `py-6`, the building mark's `h-[1.5px]`, the frame's
 * `max-h-[...420px]`) because the virtualiser POSITIONS marks from them instead
 * of measuring: a class change that is not mirrored here would misplace every
 * mark, so the rendered test pins the pairs together.
 */
export const RAIL_PITCH_PX = 8;
export const RAIL_TRACK_PAD_PX = 24;
export const RAIL_BUILDING_MARK_PX = 1.5;
export const RAIL_PORT_MAX_PX = 420;
/**
 * The window moves in blocks of this many marks, so a scroll inside one block
 * costs no render at all; the one-port overscan either side is what keeps the
 * port filled while the block boundary is crossed.
 */
export const RAIL_WINDOW_BLOCK = 32;

/** Where mark `index` starts, in the frame's scroll coordinates. */
export function checkpointRailMarkTop(
	index: number,
	building: boolean,
): number {
	return (
		(building ? RAIL_BUILDING_MARK_PX : 0) +
		RAIL_TRACK_PAD_PX +
		index * RAIL_PITCH_PX
	);
}

/** The frame's whole scroll height for `count` marks: what `scrollHeight` reads. */
export function checkpointRailContentHeight(
	count: number,
	building: boolean,
): number {
	return checkpointRailMarkTop(count, building) + RAIL_TRACK_PAD_PX;
}

/**
 * Which marks to mount for a port scrolled to `scrollTop`: `[start, end)`.
 *
 * The port is never taller than `RAIL_PORT_MAX_PX` (the frame's own max-height),
 * so `[scrollTop - port, scrollTop + 2 * port]` always covers the visible port
 * plus one port either side WITHOUT reading `clientHeight` - which is why a
 * resize of the column needs no observer here. `scrollTop` is quantised to
 * `RAIL_WINDOW_BLOCK` marks first, so every `scrollTop` inside one block yields
 * the SAME window and the scroll handler's setState is a no-op.
 */
export function checkpointRailWindow(
	scrollTop: number,
	count: number,
	building: boolean,
): { start: number; end: number } {
	if (count <= 0) return { start: 0, end: 0 };
	const blockPx = RAIL_WINDOW_BLOCK * RAIL_PITCH_PX;
	const block = Math.floor(Math.max(0, scrollTop) / blockPx);
	const fromPx = block * blockPx - RAIL_PORT_MAX_PX;
	const toPx = (block + 1) * blockPx + 2 * RAIL_PORT_MAX_PX;
	const origin = checkpointRailMarkTop(0, building);
	const start = Math.max(0, Math.floor((fromPx - origin) / RAIL_PITCH_PX));
	const end = Math.min(count, Math.ceil((toPx - origin) / RAIL_PITCH_PX));
	return { start: Math.min(start, end), end };
}

/**
 * The `scrollTop` that brings mark `index` inside the port with `pad` px clear
 * of either edge, or `null` when it already is (the follow's rule, design round
 * 2 D1: 24px is the mask's fade depth). Pure, so the follow and the keyboard
 * reveal share one rule and neither measures the mark.
 */
export function checkpointRailRevealScrollTop(
	index: number,
	building: boolean,
	scrollTop: number,
	clientHeight: number,
	pad = 24,
): number | null {
	const top = checkpointRailMarkTop(index, building);
	const bottom = top + RAIL_PITCH_PX;
	if (top < scrollTop + pad) return Math.max(0, top - pad);
	if (bottom > scrollTop + clientHeight - pad) {
		return bottom - clientHeight + pad;
	}
	return null;
}

/**
 * The rail group's accessible name (UX round 1, U3 measured it absent), read
 * from the catalogue at render time so it follows the active language.
 */
export const checkpointRailLabel = (): string =>
	t("ui.chat.canonical.checkpoint_rail.label");

export type CheckpointRailProps = {
	/** The conversation this rail belongs to. Changing it drops any open card. */
	sessionId: string;
	/** User-message checkpoints (any non-user entries are ignored defensively). */
	checkpoints: Checkpoint[];
	/**
	 * Activate a checkpoint's jump. The parent owns the jump itself (`reveal-record.ts`
	 * / the shared loader): ensure-loaded, reveal, land, highlight — the rail
	 * only reports the press.
	 */
	onJump: (id: string) => void;
	/**
	 * Building state: the backend is refreshing a stale index. The rail keeps
	 * painting the checkpoints the previous answer carried and adds one subtle
	 * pulsing mark at the list's head.
	 */
	building?: boolean;
	/**
	 * The resident-window answer, per checkpoint id: a mark whose id is absent
	 * paints the unloaded state. Handed in by the transcript's history loader;
	 * absent means "no window known", which reads every mark resident.
	 */
	loadedIds?: ReadonlySet<string>;
	/**
	 * The reading position's user checkpoint, painted at `scaleX(1)` in calm
	 * `ink-muted`. The transcript derives it from its own viewport; absent means
	 * no mark is active.
	 */
	activeId?: string | null;
	/**
	 * When true, an expanded `<OverviewCard>` occupies the trailing `304px`
	 * (`end-2` + `w-[296px]`) in `gutter` tier, so shift the rail inline-start
	 * to `end-[308px]` for clean zero-overlap clearance.
	 */
	clearOverviewGutter?: boolean;
};

/**
 * One mark. `memo` is the whole point: the parent re-renders on every preview
 * flip, and only the marks whose `state`/`tabIndex` actually changed may
 * follow - every handler here is a stable `useCallback` from the rail, which
 * is what lets the shallow compare hold.
 */
const CheckpointMark = memo(function CheckpointMark({
	checkpoint,
	state,
	label,
	top,
	roving,
	registerTick,
	onPreview,
	onPreviewEnd,
	onFocusMark,
	onBlurMark,
	onActivate,
	onKeyMark,
	describedBy,
}: {
	checkpoint: Checkpoint;
	state: ReturnType<typeof checkpointMarkState>;
	label: string;
	/** The row's offset inside the track's padding box (`pad + index x pitch`). */
	top: number;
	roving: boolean;
	registerTick: (id: string, element: HTMLButtonElement | null) => void;
	onPreview: (id: string) => void;
	onPreviewEnd: () => void;
	onFocusMark: (id: string) => void;
	onBlurMark: () => void;
	onActivate: (id: string) => void;
	onKeyMark: (event: ReactKeyboardEvent<HTMLButtonElement>, id: string) => void;
	/** The open card's element id, when this mark's card is the open one. */
	describedBy?: string;
}) {
	const enter = (event: ReactPointerEvent<HTMLButtonElement>) => {
		/*
		 * `pointermove`, not `pointerenter`: a move WITHIN one 10px row must
		 * cost nothing, and the id-equality guard here is what makes the
		 * setState a no-op rather than a re-render (the parent's state setter
		 * also bails, but the call is the same either way).
		 */
		if (event.pointerType === "touch") return;
		onPreview(checkpoint.id);
	};
	return (
		<button
			ref={(element) => registerTick(checkpoint.id, element)}
			type="button"
			data-checkpoint-id={checkpoint.id}
			data-mark-state={state}
			aria-label={label}
			aria-describedby={describedBy}
			tabIndex={roving ? 0 : -1}
			/*
			 * The compact hit row: 24x8px fixed pitch (`w-6 h-2`), vertically
			 * centering the 12x1.5px dash (`w-3 h-[1.5px]`) so hover targets align
			 * evenly above and below the thin tick without overlapping neighbours.
			 * Focus uses the global `:focus-visible` outline (never `box-shadow`).
			 */
			className={cn(
				"group pointer-events-auto absolute start-0 flex h-2 w-6 items-center rounded-sm",
			)}
			style={{ top }}
			onPointerMove={enter}
			onPointerLeave={onPreviewEnd}
			onFocus={() => onFocusMark(checkpoint.id)}
			onBlur={onBlurMark}
			onClick={() => onActivate(checkpoint.id)}
			onKeyDown={(event) => onKeyMark(event, checkpoint.id)}
		>
			<span
				aria-hidden="true"
				className={cn(
					"ms-auto me-1 block h-[1.5px] w-3 origin-right rtl:origin-left rounded-full",
					"transition-[transform,background-color] duration-fast ease-out-quart",
					"motion-reduce:transition-none",
					CHECKPOINT_MARK_CLASS[state],
				)}
			/>
		</button>
	);
});

/**
 * DEV INSTRUMENTATION (UI perf audit A6): how many times the rail's body runs.
 *
 * `memo` means a flush that moves nothing the rail paints does not run this
 * body; the bench reads the counter to show that, and its falsifier arm (a
 * fresh `onJump` per flush, the pre-fix call site) makes the counter climb.
 * Same shape as C1's `messageInputRenderCount`.
 */
export const dbgRailRenders = { count: 0 };

const CheckpointRailView: FC<CheckpointRailProps> = ({
	sessionId,
	checkpoints,
	onJump,
	building = false,
	loadedIds,
	activeId = null,
	clearOverviewGutter = false,
}) => {
	dbgRailRenders.count += 1;
	/*
	 * THE RAIL SUBSCRIBES TO THE LOCALE ITSELF (review round 1, M3). Every label
	 * it paints is resolved at render time (`checkpointAriaLabel`,
	 * `checkpointRailLabel`), so a language change must re-render it — even
	 * though the component is `memo`ised below and its props are stable across a
	 * locale change.
	 */
	useI18nLocale();
	/*
	 * User-message checkpoints only. `useCheckpoints` already filters before
	 * handing checkpoints to `useActiveCheckpoint` and this rail; this fast-path
	 * guard guarantees direct callers cannot accidentally render completion ticks
	 * while preserving reference identity on already-filtered lists.
	 */
	const userCheckpoints = useMemo(() => {
		for (let i = 0; i < checkpoints.length; i += 1) {
			if (checkpoints[i].kind !== "user") {
				return checkpoints.filter((entry) => entry.kind === "user");
			}
		}
		return checkpoints;
	}, [checkpoints]);
	const cardElementId = useId();
	const [previewId, setPreviewId] = useState<string | null>(null);
	const [openCardId, setOpenCardId] = useState<string | null>(null);
	const tickElements = useRef(new Map<string, HTMLButtonElement>());
	const frameRef = useRef<HTMLDivElement | null>(null);
	/*
	 * Id -> manifest index, once per manifest answer. The virtualiser places,
	 * reveals and walks marks by INDEX (their offset is `index x pitch`), and an
	 * O(1) lookup keeps the keyboard walk and the follow off a 16k-entry scan.
	 */
	const indexById = useMemo(
		() => new Map(userCheckpoints.map((entry, index) => [entry.id, index])),
		[userCheckpoints],
	);
	/*
	 * Read through a ref by the follow, whose trigger must stay `activeId` /
	 * `sessionId` only: re-running it on every manifest refresh would yank a
	 * reader who scrolled the rail by hand.
	 */
	const indexByIdRef = useRef(indexById);
	indexByIdRef.current = indexById;
	const buildingRef = useRef(building);
	buildingRef.current = building;
	const [port, setPort] = useState<{ sessionId: string; top: number }>({
		sessionId: "",
		top: 0,
	});
	const blockPx = RAIL_WINDOW_BLOCK * RAIL_PITCH_PX;
	const syncPort = useCallback(
		(top: number) => {
			const quantised = Math.floor(Math.max(0, top) / blockPx) * blockPx;
			setPort((current) =>
				current.sessionId === sessionId && current.top === quantised
					? current
					: { sessionId, top: quantised },
			);
		},
		[blockPx, sessionId],
	);
	const portTop =
		port.sessionId === sessionId
			? port.top
			: Math.max(
					0,
					checkpointRailContentHeight(userCheckpoints.length, building) -
						RAIL_PORT_MAX_PX,
				);
	const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

	const clearTimers = useCallback(() => {
		if (openTimer.current !== null) {
			clearTimeout(openTimer.current);
			openTimer.current = null;
		}
		if (closeTimer.current !== null) {
			clearTimeout(closeTimer.current);
			closeTimer.current = null;
		}
	}, []);

	const openCard = useCallback(
		(id: string, delayMs: number) => {
			clearTimers();
			if (delayMs <= 0) {
				setOpenCardId(id);
				return;
			}
			openTimer.current = setTimeout(() => {
				openTimer.current = null;
				setOpenCardId(id);
			}, delayMs);
		},
		[clearTimers],
	);

	const closeCard = useCallback(
		(delayMs: number) => {
			clearTimers();
			if (delayMs <= 0) {
				setOpenCardId(null);
				return;
			}
			closeTimer.current = setTimeout(() => {
				closeTimer.current = null;
				setOpenCardId(null);
			}, delayMs);
		},
		[clearTimers],
	);

	/*
	 * A session switch invalidates every id an open card could be showing. The
	 * ref records which session the open state belongs to, so the reset runs on
	 * the SWITCH only - a fresh mount has nothing to drop.
	 */
	const cardSessionRef = useRef(sessionId);
	useEffect(() => {
		if (cardSessionRef.current === sessionId) return;
		cardSessionRef.current = sessionId;
		clearTimers();
		previewRef.current = null;
		setPreviewId(null);
		setOpenCardId(null);
	}, [sessionId, clearTimers]);

	/*
	 * Reading-position follow (design round 1, D2/U1): with the active mark
	 * now arriving from the reader's own position, the track must keep it in
	 * its port - a 402-mark conversation scrolls the frame internally, and an
	 * active mark below the fold is a rung the reader cannot see. The scroll is
	 * written to the frame's own `scrollTop` rather than `scrollIntoView`: the
	 * latter walks every scrollable ancestor, which would scroll the transcript
	 * out from under the reader.
	 *
	 * THE MARK'S OFFSET IS DERIVED FROM THE SCROLLER (design round 2, D1).
	 * `element.offsetTop - track.offsetTop` measured against an offsetParent
	 * that need not be the scroller, and once the track carries block padding
	 * the delta and the frame's `scrollTop` stop sharing an origin; a rect
	 * against the frame's rect plus its `scrollTop` is the same number with
	 * neither assumption. `pad` is 24px because that is the mask's own fade
	 * depth - at 12 the mark still landed inside the fade (measured: the
	 * end-active dash read luma 77 against 238 for an interior active mark,
	 * dimmer than its rest neighbours in 59/59 palettes).
	 */
	/*
	 * A LAYOUT EFFECT, NOT A PASSIVE ONE, and that is design round 1's D2: the
	 * mark column painted at the frame's own scrollTop 0 and then slid to the
	 * active mark's offset once this ran, so the rail's first paint was not its
	 * settled geometry - measured as uniform whole-column slides of -428 px (S5),
	 * -2428 px (S6) and -1868 px (S3) between the first painted frame and the
	 * settled one, in the exact proportion of the ticks lying below the active
	 * mark. Painting early at the wrong offset moves the flicker rather than
	 * removing it; writing the offset in a layout effect lands it in the SAME
	 * commit as the `activeId` that caused it, so nothing observable moves. The
	 * write is this frame's own `scrollTop` only - it never touches an ancestor,
	 * which is what `scrollIntoView` would do.
	 */
	/*
	 * THE PORT OPENS AT THE TAIL, BEFORE ANY MARK IS PAINTED, and that is what
	 * design round 2's D2 needed: the column used to paint at the frame's own
	 * `scrollTop` 0 and then slide to wherever the ACTIVE mark was once
	 * `use-active-checkpoint` found it — measured on every shape and both builds:
	 * 428 px (S5), 2428 px (S6), 1868 px (S3), 43-477 ms after the marks appeared,
	 * with no active mark on screen at the first paint. The follow below could not
	 * fix that by running earlier: at first paint there was nothing to follow yet.
	 * A conversation opens pinned to its TAIL (the transcript scroller is
	 * column-reverse, `scrollTop` 0 is the bottom), so the reading position the
	 * active mark is derived from IS the tail — the port can therefore open where
	 * the reader is, and the follow then finds its mark already inside the port
	 * and writes nothing at all.
	 *
	 * ONCE PER MOUNT, and only while no mark is known: a latch, because the tick
	 * set grows as the manifest's warm read lands and re-running this on every
	 * arrival would yank a reader who had scrolled the rail's own port by hand.
	 * A pane that mounts with a mark already known (a resize, a reveal) skips it
	 * and leaves the port to the follow, which is what the reader left it doing.
	 */
	const seededFor = useRef<string | null>(null);
	useLayoutEffect(() => {
		const frame = frameRef.current;
		/*
		 * The tick count is READ here, not only depended on: the first commit can be
		 * the one with NO ticks (the rail returns null until the manifest's first
		 * answer, so the frame ref is null and there is nothing to place). Reading it
		 * keeps the dependency honest and the guard says what it means.
		 */
		if (userCheckpoints.length === 0 || frame === null) return;
		if (activeId !== null && markedFor.current === sessionId) {
			seededFor.current = sessionId;
			/* The follow may have found the mark inside the port and written nothing. */
			syncPort(frame.scrollTop);
			return;
		}
		if (seededFor.current === sessionId) return;
		seededFor.current = sessionId;
		/*
		 * The FULL content height is written and the browser clamps it, without
		 * reading `scrollHeight` (avoiding forced layout on large manifests).
		 */
		frame.scrollTop = checkpointRailContentHeight(
			userCheckpoints.length,
			building,
		);
		syncPort(frame.scrollTop);
	}, [activeId, building, userCheckpoints.length, sessionId, syncPort]);
	/*
	 * WHICH SESSION'S PORT HAS BEEN POSITIONED, as opposed to which session is
	 * mounted. `useActiveCheckpoint` keeps its id in STATE, so after a switch it
	 * still reports the OUTBOUND conversation's mark for a commit (design round 4
	 * measured the consequence: the inbound conversation's 224 cached marks painted
	 * at the outbound port, and the inbound mark's arrival then wrote the whole
	 * uniform translate - −1870 px at 1440, −1887/−1889 at 1280, in 4 of 6 warm
	 * re-opens). A mark only means "the follow owns this port" when the follow has
	 * actually seen it for the session being painted.
	 */
	const markedFor = useRef<string | null>(null);
	useLayoutEffect(() => {
		if (activeId === null) return;
		const frame = frameRef.current;
		const index = indexByIdRef.current.get(activeId);
		if (frame === null || index === undefined) return;
		markedFor.current = sessionId;
		/*
		 * THE MARK'S OFFSET IS ARITHMETIC NOW (conversation-first-paint P1). The
		 * rect read above (design round 2, D1) needed the active mark MOUNTED, and
		 * with a windowed track it often is not - a reading position far from the
		 * port would never be followed. The fixed pitch gives the same scroller-
		 * space offset the rect delta measured, with no layout read and no element.
		 */
		const next = checkpointRailRevealScrollTop(
			index,
			buildingRef.current,
			frame.scrollTop,
			frame.clientHeight,
		);
		if (next !== null) frame.scrollTop = next;
		/*
		 * Synced even without a write: a pane that mounts with its mark already
		 * known never runs the seed, and its window must still describe the port
		 * the frame actually shows rather than the tail estimate.
		 */
		syncPort(frame.scrollTop);
	}, [activeId, sessionId, syncPort]);

	// Timers outliving the component would setState into nothing. One cleanup.
	useEffect(() => () => clearTimers(), [clearTimers]);

	const turnCount = useMemo(
		() => checkpointTurnCount(userCheckpoints),
		[userCheckpoints],
	);

	const openCardIndex =
		openCardId !== null ? indexById.get(openCardId) : undefined;
	const activeCheckpoint =
		openCardIndex !== undefined
			? (userCheckpoints[openCardIndex] ?? null)
			: null;
	const anchorEl = (openCardId && tickElements.current.get(openCardId)) || null;
	const anchorRef = useMemo(() => ({ current: anchorEl }), [anchorEl]);
	const cardOpen = activeCheckpoint !== null && anchorEl !== null;

	const registerTick = useCallback(
		(id: string, element: HTMLButtonElement | null) => {
			if (element) tickElements.current.set(id, element);
			else tickElements.current.delete(id);
		},
		[],
	);

	/*
	 * ROVING TABINDEX (UX round 1, U1): the block is ONE tab stop - only the
	 * roving mark carries `tabIndex=0`, ArrowUp/Down walk the neighbours in DOM
	 * order, Home/End take the ends. Focus opens the card; Escape closes it
	 * without moving focus; `tickElements` is how focus moves, so the walk works
	 * for marks the pointer has never seen.
	 */
	const [rovingId, setRovingId] = useState<string | null>(null);
	const rovingTickId =
		rovingId && indexById.has(rovingId)
			? rovingId
			: (userCheckpoints[0]?.id ?? null);
	const pendingFocus = useRef<string | null>(null);
	const focusTickAt = useCallback(
		(index: number) => {
			const bounded = Math.max(0, Math.min(userCheckpoints.length - 1, index));
			const target = userCheckpoints[bounded];
			if (!target) return;
			setRovingId(target.id);
			const element = tickElements.current.get(target.id);
			if (element) {
				element.focus();
				return;
			}
			const frame = frameRef.current;
			if (frame !== null) {
				frame.scrollTop = Math.max(
					0,
					checkpointRailMarkTop(bounded, building) +
						RAIL_PITCH_PX / 2 -
						frame.clientHeight / 2,
				);
				syncPort(frame.scrollTop);
			}
			pendingFocus.current = target.id;
		},
		[building, userCheckpoints, syncPort],
	);
	useLayoutEffect(() => {
		const id = pendingFocus.current;
		if (id === null) return;
		const element = tickElements.current.get(id);
		if (!element) return;
		pendingFocus.current = null;
		element.focus();
	});

	/*
	 * The preview lane. The ref is the STORM guard: a pointermove inside one
	 * row re-enters with the same id and returns before touching state or the
	 * card's timer, so a fly-over costs one transition and one timer arm.
	 */
	const previewRef = useRef<string | null>(null);
	const onPreview = useCallback(
		(id: string) => {
			if (previewRef.current === id) return;
			previewRef.current = id;
			setPreviewId(id);
			openCard(id, CHECKPOINT_CARD_OPEN_DELAY_MS);
		},
		[openCard],
	);
	const onPreviewEnd = useCallback(() => {
		previewRef.current = null;
		setPreviewId((current) => (current === null ? current : null));
		closeCard(CHECKPOINT_CARD_CLOSE_DELAY_MS);
	}, [closeCard]);

	const onFocusMark = useCallback(
		(id: string) => {
			previewRef.current = id;
			setRovingId(id);
			setPreviewId((current) => (current === id ? current : id));
			openCard(id, 0);
		},
		[openCard],
	);
	const onBlurMark = useCallback(() => {
		previewRef.current = null;
		setPreviewId((current) => (current === null ? current : null));
		closeCard(CHECKPOINT_CARD_CLOSE_DELAY_MS);
	}, [closeCard]);

	const onActivate = useCallback(
		(id: string) => {
			// The press performs the jump; the card has said what it had to say
			// by then, and leaving it over the transcript the reader just landed
			// in is noise.
			closeCard(0);
			previewRef.current = null;
			setPreviewId(null);
			onJump(id);
		},
		[closeCard, onJump],
	);

	const onKeyMark = useCallback(
		(event: ReactKeyboardEvent<HTMLButtonElement>, id: string) => {
			if (event.key === "Escape") {
				closeCard(0);
				return;
			}
			const index = indexById.get(id);
			if (index === undefined) return;
			/*
			 * The roving walk (U1). The arrows are claimed here rather than left
			 * to bubble: the transcript's own scroller binds arrows for paging
			 * when IT has focus, and a focused mark must move focus, not the
			 * viewport.
			 */
			if (event.key === "ArrowDown") {
				event.preventDefault();
				event.stopPropagation();
				focusTickAt(index + 1);
				return;
			}
			if (event.key === "ArrowUp") {
				event.preventDefault();
				event.stopPropagation();
				focusTickAt(index - 1);
				return;
			}
			if (event.key === "Home") {
				event.preventDefault();
				event.stopPropagation();
				focusTickAt(0);
				return;
			}
			if (event.key === "End") {
				event.preventDefault();
				event.stopPropagation();
				focusTickAt(userCheckpoints.length - 1);
			}
		},
		[userCheckpoints.length, closeCard, focusTickAt, indexById],
	);

	/*
	 * The marks to mount: the port's window, plus the three pinned marks the
	 * module doc names (roving, open card, preview) wherever they are. Ascending
	 * index, so mounted DOM order stays manifest order.
	 */
	const railWindow = checkpointRailWindow(
		portTop,
		userCheckpoints.length,
		building,
	);
	const mountedIndices: number[] = [];
	for (let index = railWindow.start; index < railWindow.end; index += 1) {
		mountedIndices.push(index);
	}
	for (const pinned of [rovingTickId, openCardId, previewId]) {
		const index = pinned === null ? undefined : indexById.get(pinned);
		if (
			index !== undefined &&
			(index < railWindow.start || index >= railWindow.end) &&
			!mountedIndices.includes(index)
		) {
			mountedIndices.push(index);
		}
	}
	mountedIndices.sort((a, b) => a - b);

	if (userCheckpoints.length === 0 && !building) return null;

	return (
		/*
		 * `role="toolbar"` is the roving group's own semantics (U1): one tab
		 * stop, arrow keys inside. The frame is centred in the column and hidden
		 * below 900px of chat column (`@container/chatcol`, the shared measure).
		 *
		 * In `gutter` tier with an expanded `<OverviewCard>` (`end-2` + `296px` =
		 * `304px`), `clearOverviewGutter` shifts the rail to `end-[308px]` so the
		 * 24px hit box sits 4px clear of the card (visible dashes 8px clear) with
		 * zero overlap at every width.
		 */
		<div
			data-lo-checkpoint-rail=""
			data-rail-clear-overview={clearOverviewGutter ? "" : undefined}
			role="toolbar"
			aria-orientation="vertical"
			aria-label={checkpointRailLabel()}
			className={cn(
				"pointer-events-none absolute inset-y-0 z-10 hidden w-6 select-none",
				"flex-col justify-center",
				"transition-[inset-inline-end] duration-base ease-out-quart motion-reduce:transition-none",
				clearOverviewGutter ? "end-[308px]" : "end-3",
				"@[900px]/chatcol:flex",
			)}
		>
			<div
				data-rail-frame=""
				/*
				 * The TRUE mark count, for probes and driver scenes: with the track
				 * windowed, counting `[data-checkpoint-id]` reads the mounted window,
				 * not the manifest.
				 */
				data-checkpoint-count={userCheckpoints.length}
				ref={frameRef}
				onScroll={(event) => syncPort(event.currentTarget.scrollTop)}
				className={cn(
					"max-h-[min(calc(100%-4rem),420px)] w-6 overflow-y-auto overscroll-contain",
					"[&::-webkit-scrollbar]:hidden",
					"[mask-image:linear-gradient(to_bottom,transparent_0,#000_24px,#000_calc(100%-24px),transparent_100%)]",
				)}
			>
				{building && (
					/*
					 * The building state's one liveness mark: an opacity pulse whose end
					 * keyframe is visible, so a reduced-motion user lands on a static
					 * mark rather than an invisible one.
					 */
					<span
						aria-hidden="true"
						data-rail-building=""
						className={cn(
							"ms-auto me-1 block h-[1.5px] w-3 animate-pulse-visible rounded-full bg-ink-disabled",
						)}
					/>
				)}
				<div
					data-rail-track=""
					className="relative py-6"
					style={{
						height:
							userCheckpoints.length * RAIL_PITCH_PX + 2 * RAIL_TRACK_PAD_PX,
					}}
				>
					{mountedIndices.map((index) => {
						const checkpoint = userCheckpoints[index];
						return (
							<CheckpointMark
								key={checkpoint.id}
								checkpoint={checkpoint}
								top={RAIL_TRACK_PAD_PX + index * RAIL_PITCH_PX}
								state={checkpointMarkState({
									id: checkpoint.id,
									previewId,
									activeId,
									loaded: loadedIds ? loadedIds.has(checkpoint.id) : true,
								})}
								label={checkpointAriaLabel(checkpoint, turnCount)}
								roving={checkpoint.id === rovingTickId}
								registerTick={registerTick}
								onPreview={onPreview}
								onPreviewEnd={onPreviewEnd}
								onFocusMark={onFocusMark}
								onBlurMark={onBlurMark}
								onActivate={onActivate}
								onKeyMark={onKeyMark}
								describedBy={
									cardOpen && openCardId === checkpoint.id
										? cardElementId
										: undefined
								}
							/>
						);
					})}
				</div>
			</div>
			<Popover
				open={cardOpen}
				onOpenChange={(next) => {
					if (!next) closeCard(0);
				}}
			>
				<PopoverAnchor virtualRef={anchorRef} />
				{activeCheckpoint && (
					<PopoverContent
						id={cardElementId}
						data-checkpoint-card=""
						side="left"
						align="center"
						sideOffset={10}
						collisionPadding={8}
						role="tooltip"
						aria-label={t("ui.chat.transcript_copy.row.your_message")}
						onOpenAutoFocus={(event) => event.preventDefault()}
						onCloseAutoFocus={(event) => event.preventDefault()}
						onFocusOutside={(event) => {
							const target = (
								event.detail as { originalEvent?: FocusEvent } | undefined
							)?.originalEvent?.target;
							if (
								target instanceof Element &&
								target.closest("[data-lo-checkpoint-rail]")
							) {
								event.preventDefault();
							}
						}}
						className={cn(
							"pointer-events-none max-h-[120px] w-[300px] max-w-[300px] overflow-hidden",
							"flex flex-col gap-2",
						)}
					>
						<div
							/*
							 * `data-checkpoint-card-text` is the measurement hook for the
							 * 3-line clamp; `USER_CONTENT_CLASS` masks user text in analytics
							 * and session replay.
							 */
							data-checkpoint-card-text=""
							className={cn(
								USER_CONTENT_CLASS,
								"line-clamp-3 break-words whitespace-pre-wrap",
								"text-body-sm text-ink",
							)}
						>
							{activeCheckpoint.text}
						</div>
					</PopoverContent>
				)}
			</Popover>
		</div>
	);
};

/*
 * THE RAIL IS MEMOISED (UI perf audit A6). It was a plain FC, so the parent's
 * every streaming flush re-rendered it — and the cost scaled with the
 * conversation: each flush rebuilt the tick list and recomputed
 * `checkpointMarkState` for every mark. The props it receives are stable across
 * a flush that moves nothing the rail paints (`checkpoints` is the manifest
 * answer, `loadedIds` is the hook's content-keyed Set, `activeId` is a scalar,
 * `sessionId` a string, and the two callbacks are `useCallback`s), so memo lets
 * a flush that changes none of them cost nothing here.
 *
 * The `loadedIds` identity half of this fix lives in `use-active-checkpoint.ts`
 * (a content-keyed Set rather than one rebuilt per flush): memo compares props
 * by reference, so a rail whose `loadedIds` was a fresh Set every flush would
 * still re-render and this wrapper would buy nothing.
 */
export const CheckpointRail = memo(CheckpointRailView);
