import { formatNumber, t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { dismissInlineCards } from "@shared/store/inline-card-dismissals";
import { ChevronDown, ChevronUp, ListX } from "lucide-react";
import {
	type MouseEvent,
	type RefObject,
	useCallback,
	useLayoutEffect,
	useMemo,
	useRef,
	useSyncExternalStore,
} from "react";
import { bindInlineReplyFocus } from "./inline-reply-focus";
import {
	type AnswerSheet,
	inlineCardSlot,
	useInlineUiContext,
} from "./inline-ui-context";
import type { TranscriptRecord } from "./transcript-reducer";

const unanswered = (state: AnswerSheet) =>
	!state.dismissed && !state.sent && !state.rowOwned;

// Index the same validated, filtered records as the reader, BEFORE either
// window. A mounted-elements count would change as the reader scrolls.
export function InlineReplyNavigation({
	records,
	containerRef,
	onReveal,
}: {
	records: readonly TranscriptRecord[];
	containerRef: RefObject<HTMLDivElement | null>;
	onReveal: (recordId: string) => Promise<void>;
}) {
	useI18nLocale();
	const { registry, conversation, onComposeReply } = useInlineUiContext();
	const cards = useMemo(() => {
		if (!registry || !onComposeReply) return [];
		const result = [];
		for (const record of records) {
			if (
				record.kind !== "assistant" ||
				!record.inlineUi ||
				record.inlineUi.text !== record.text
			)
				continue;
			for (const [index, { value }] of record.inlineUi.widgets.entries()) {
				if (
					value.type !== "preferences" &&
					!(value.type === "actions" && value.items.some((item) => item.prompt))
				)
					continue;
				const slot = inlineCardSlot(record.id, index);
				result.push({
					recordId: record.id,
					slot,
					...registry(conversation ?? null, slot, value),
				});
			}
		}
		return result;
	}, [records, registry, conversation, onComposeReply]);
	const subscribe = useCallback(
		(notify: () => void) => {
			const releases = cards.map(({ sheet }) =>
				sheet.subscribe((state, previous) => {
					if (
						unanswered(state) !== unanswered(previous) ||
						state.sending !== previous.sending
					)
						notify();
				}),
			);
			return () => {
				for (const release of releases) release();
			};
		},
		[cards],
	);
	const pending = () =>
		cards.filter(({ sheet }) => unanswered(sheet.getState()));
	const getCount = () => pending().length;
	const getHasDismissible = () =>
		pending().some(({ sheet }) => !sheet.getState().sending);
	const count = useSyncExternalStore(subscribe, getCount, getCount);
	const hasDismissible = useSyncExternalStore(
		subscribe,
		getHasDismissible,
		getHasDismissible,
	);
	const currentCards = useRef(cards);
	useLayoutEffect(() => {
		// An authoritative correction at the same slot must not leave an old
		// prompt staged. An absent DOM row, on the other hand, is just paging.
		const previous = currentCards.current;
		currentCards.current = cards;
		if (!previous.length) return;
		const bySlot = new Map(cards.map((card) => [card.slot, card.source]));
		for (const old of previous) {
			if (bySlot.has(old.slot) && bySlot.get(old.slot) !== old.source)
				onComposeReply?.({ kind: "cancel", source: old.source });
		}
	}, [cards, onComposeReply]);
	const generation = useRef(0);
	const cursor = useRef<{ slot: string; top: number } | null>(null);
	useLayoutEffect(() => {
		const root = containerRef.current;
		if (!root || !count) return;
		const release = bindInlineReplyFocus(root);
		return () => {
			generation.current++;
			release();
		};
	}, [containerRef, count]);
	if (!count) return null;

	const go = async (direction: 1 | -1) => {
		const root = containerRef.current;
		const list = pending();
		if (!root || !list.length) return;
		const request = ++generation.current;
		const owner = root.ownerDocument.activeElement;
		const mounted = () =>
			Array.from(root.querySelectorAll<HTMLElement>("[data-inline-card]"));
		const active = root
			.querySelector("[data-inline-active]")
			?.closest<HTMLElement>("[data-inline-card]");
		const current =
			active?.dataset.inlineCard ??
			(cursor.current?.top === root.scrollTop
				? cursor.current.slot
				: undefined);
		const index = list.findIndex((card) => card.slot === current);
		const start = index < 0 && direction < 0 ? 0 : index;
		const target = list[(start + direction + list.length) % list.length];
		const find = () =>
			mounted().find((el) => el.dataset.inlineCard === target.slot);
		if (!find()) await onReveal(target.recordId);
		if (
			request !== generation.current ||
			owner !== root.ownerDocument.activeElement ||
			!currentCards.current.some((card) => card.sheet === target.sheet) ||
			!unanswered(target.sheet.getState())
		)
			return;
		// The row reveal mounts a virtualized record. Land on this particular
		// widget too; it may be several screens below another in that row.
		const card = find();
		if (!card) return;
		const control = card.querySelector<HTMLElement>(
			"[data-inline-digit]:enabled, [data-inline-answer]:enabled, [data-inline-preferences-review]:enabled",
		);
		const destination =
			card.getBoundingClientRect().height > root.clientHeight && control
				? control
				: card;
		destination.scrollIntoView({ block: "center", behavior: "instant" });
		control?.focus({ preventScroll: true });
		cursor.current = { slot: target.slot, top: root.scrollTop };
	};
	const dismissAll = (event: MouseEvent<HTMLButtonElement>) => {
		if (!onComposeReply) return;
		generation.current++;
		const shouldReturnFocus =
			containerRef.current?.ownerDocument.activeElement === event.currentTarget;
		const toDismiss: {
			slot: string;
			card: (typeof cards)[number]["card"];
			sheet: (typeof cards)[number]["sheet"];
		}[] = [];
		for (const { slot, card, source, sheet } of pending()) {
			if (sheet.getState().sending) continue;
			if (!onComposeReply({ kind: "cancel", source })) continue;
			toDismiss.push({ slot, card, sheet });
		}
		if (toDismiss.length > 0) {
			dismissInlineCards(conversation, toDismiss);
			for (const { sheet } of toDismiss) {
				sheet.setState({ dismissed: true });
			}
		}
		const remaining = pending();
		const stillDismissible = remaining.some(
			({ sheet }) => !sheet.getState().sending,
		);
		if (shouldReturnFocus && (remaining.length === 0 || !stillDismissible)) {
			containerRef.current?.focus({ preventScroll: true });
		}
	};
	const dismissAllLabel = t("ui.chat.canonical.inline_ui.reply.dismiss_all");
	return (
		<div
			data-inline-unanswered={count}
			className={cn(
				"flex min-w-0 shrink-0 items-center justify-center gap-1 px-2 text-meta text-ink-dim",
			)}
		>
			<span className={cn("min-w-0 truncate")}>
				{t("ui.chat.canonical.inline_ui.reply.unanswered")}
			</span>
			<span className={cn("shrink-0 tabular-nums")}>{formatNumber(count)}</span>
			{([-1, 1] as const).map((direction) => {
				const label =
					direction === -1
						? t("ui.chat.canonical.inline_ui.reply.previous_card")
						: t("ui.chat.canonical.inline_ui.reply.next_card");
				const Icon = direction === -1 ? ChevronUp : ChevronDown;
				return (
					<button
						key={direction}
						type="button"
						title={label}
						aria-label={label}
						data-inline-jump={direction}
						className={cn(
							"inline-flex size-7 shrink-0 items-center justify-center rounded-sm hover:bg-row-hover-surface hover:text-ink focus-visible:outline-2 focus-visible:outline-accent",
						)}
						onClick={() => void go(direction)}
					>
						<Icon aria-hidden="true" className={cn("size-4")} />
					</button>
				);
			})}
			<span
				aria-hidden="true"
				className={cn("h-3.5 w-px shrink-0 bg-hairline")}
			/>
			<button
				type="button"
				title={dismissAllLabel}
				aria-label={dismissAllLabel}
				data-inline-dismiss-all=""
				disabled={!hasDismissible}
				className={cn(
					"inline-flex size-7 shrink-0 items-center justify-center rounded-sm enabled:hover:bg-row-hover-surface enabled:hover:text-ink focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-default disabled:text-ink-disabled",
				)}
				onClick={dismissAll}
			>
				<ListX aria-hidden="true" className={cn("size-4 rtl:scale-x-[-1]")} />
			</button>
		</div>
	);
}
