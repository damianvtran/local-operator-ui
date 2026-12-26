/**
 * The in-transcript "Flagged for you" line (design.md § 17.2): one quiet line
 * where a `notify` tool call sits in the turn, and the ANCHOR whose visibility
 * the in-view reader measures (contract § 6.4).
 *
 * WHY IT REPLACES THE TOOL ROW. The call's ledger row would say "notify …" in
 * tool vocabulary; the reader needs the item: its title, whether it is still
 * unread, and a way to it. One rendering of one call (the image-gen card rule
 * in `canonical-transcript.tsx`).
 *
 * WHY NO CARD AND NO WRAP. It is trace weight (branding § 7): label in
 * `ink-muted`, title in `ink` 500, state in `ink-dim`, the unread dot in
 * `accent`. It never wraps: a wrapping line moved the message under it in the
 * designer's first capture.
 *
 * FAIL-CLOSED. Without `features.notifications`, or before the session's items
 * have loaded, the line is not drawn and the ordinary tool row is (the caller's
 * fallback), so an older core keeps today's transcript exactly.
 */
import { Button } from "@shared/components/ui/button";
import { Tooltip } from "@shared/components/ui/tooltip";
import { useOptionalQueryClient } from "@shared/hooks/use-optional-query-client";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { Eye, MessageSquarePlus } from "lucide-react";
import {
	type FC,
	type ReactNode,
	createContext,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useNavigate } from "react-router-dom";
import type { DesktopNotificationItem } from "../../../../../shared/desktop-control-contract";
import {
	type InViewReader,
	createInViewReader,
	foreground as isWindowForeground,
} from "../in-view-read";
import {
	applyConfirmedWrite,
	postNotificationsSeen,
	tokensOf,
	useNotificationsEnabled,
	useNotificationsWrite,
	useSessionNotifications,
} from "../notifications-api";
import { createSessionReadSync } from "../session-read-sync";
import { useStartNotificationChat } from "../use-start-notification-chat";
import { PriorityBars } from "./priority-bars";

type FlagContext = {
	byAnchor: ReadonlyMap<string, DesktopNotificationItem>;
	reader: InViewReader | null;
	/** Owning pane element carrying `[data-notification-owner]` (encloses transcript + composer). */
	owner: HTMLElement | null;
};

const FlagLinesContext = createContext<FlagContext | null>(null);

/**
 * Provided once per transcript: this conversation's items by anchor id, and
 * the one in-view reader every line registers with. Absent provider (a story
 * of the bare transcript, an older core) means no line draws.
 */
export const FlagLinesProvider: FC<{
	sessionId: string | null;
	children: ReactNode;
}> = ({ sessionId, children }) => {
	const enabled = useNotificationsEnabled();
	const items = useSessionNotifications(sessionId, enabled);
	const write = useNotificationsWrite();
	const { client } = useOptionalQueryClient();
	const wrapperRef = useRef<HTMLDivElement>(null);
	const writeAsyncRef = useRef(write.mutateAsync);
	writeAsyncRef.current = write.mutateAsync;
	const syncRef = useRef<ReturnType<typeof createSessionReadSync> | null>(null);
	const [reader, setReader] = useState<InViewReader | null>(null);
	const [owner, setOwner] = useState<HTMLElement | null>(null);
	useEffect(() => {
		if (!enabled || !sessionId) {
			setReader(null);
			setOwner(null);
			return;
		}
		const wrapper = wrapperRef.current;
		// Prefer an enclosing pane owner (e.g. `chat-content.tsx` wrapping both
		// transcript and composer) and NEVER stamp a nested `[data-notification-owner]`
		// on `wrapper` when one already exists, or `target.closest("[data-notification-owner]")`
		// inside the transcript would disagree with clicks/keystrokes in the composer.
		// Fall back to `wrapper` for isolated stories/tests mounting `FlagLinesProvider` directly.
		const ancestor =
			wrapper?.parentElement?.closest<HTMLElement>(
				"[data-notification-owner]",
			) ?? null;
		let ownsFallbackAttr = false;
		let resolvedOwner: HTMLElement | null = ancestor;
		if (!resolvedOwner && wrapper) {
			wrapper.setAttribute("data-notification-owner", sessionId);
			ownsFallbackAttr = true;
			resolvedOwner = wrapper;
		}
		// Register browser observers/listeners only after commit: creating them in
		// useMemo leaks listeners when React abandons or double-renders a tree.
		const owned = createInViewReader((batch) => {
			void postNotificationsSeen({
				items: batch.items,
				evidence: {
					sessionId,
					inputKind: batch.inputKind,
					inputAtMs: batch.inputAtMs,
					visibleSinceMs: batch.visibleSinceMs,
				},
			})
				.then((result) => {
					const changed = new Set(result.changed);
					owned.forget(batch.items.filter((item) => !changed.has(item.id)));
					applyConfirmedWrite(client, "read", [...changed]);
				})
				.catch(() => {
					// Stay unread on failure, but allow a later fresh human edge to retry.
					owned.forget(batch.items);
				});
		});
		setOwner(resolvedOwner);
		setReader(owned);
		return () => {
			owned.dispose();
			if (ownsFallbackAttr && wrapper) {
				wrapper.removeAttribute("data-notification-owner");
			}
		};
	}, [enabled, sessionId, client]);
	/*
	 * SESSION NOTIFICATION READ SYNC (cross-device convergence).
	 * Mobile's Inbox badge and sidebar attention read `notifications.db`, which
	 * per-anchor `notifications.seen` only clears for visible input-edged rows.
	 * While this conversation is actively viewed in a visible, focused window,
	 * mark its observed unread non-ask rows read after a continuous 1 s dwell
	 * using exact `{id, revision}` tokens through the shared write mutation.
	 * Main's `guardForegroundReceipts` independently gates `notifications.read`
	 * on native window foreground. Completion acks (`useCompletionView`) and
	 * `FlagLine`'s evidence-bound `seen` reader are deliberately untouched.
	 */
	useEffect(() => {
		if (!enabled || !sessionId) {
			syncRef.current = null;
			return;
		}
		const sync = createSessionReadSync({
			post: (tokens) =>
				writeAsyncRef.current({ verb: "read", target: { items: tokens } }),
		});
		syncRef.current = sync;
		const onForegroundChange = () => sync.setForeground(isWindowForeground());
		onForegroundChange();
		document.addEventListener("visibilitychange", onForegroundChange);
		window.addEventListener("focus", onForegroundChange);
		window.addEventListener("blur", onForegroundChange);
		return () => {
			document.removeEventListener("visibilitychange", onForegroundChange);
			window.removeEventListener("focus", onForegroundChange);
			window.removeEventListener("blur", onForegroundChange);
			if (syncRef.current === sync) syncRef.current = null;
			sync.dispose();
		};
	}, [enabled, sessionId]);

	// Push fresh observed items after every commit without restarting a running
	// dwell: `useSessionNotifications` rebuilds `data` identity each render.
	useEffect(() => {
		syncRef.current?.update({
			sessionId,
			enabled,
			loaded: !items.isLoading && Boolean(items.data),
			items: items.data?.items,
		});
	});

	const value = useMemo<FlagContext | null>(() => {
		if (!enabled || !items.data) return null;
		const byAnchor = new Map<string, DesktopNotificationItem>();
		for (const item of items.data.items) {
			if (item.anchor_id) byAnchor.set(item.anchor_id, item);
		}
		return { byAnchor, reader, owner };
	}, [enabled, items.data, reader, owner]);
	return (
		<FlagLinesContext.Provider value={value}>
			<div ref={wrapperRef} className="contents">
				{children}
			</div>
		</FlagLinesContext.Provider>
	);
};

/** The item anchored at `anchorId` (or optional fallback id), when the reel knows it; null otherwise. */
export const useFlaggedItem = (
	anchorId: string | null | undefined,
	fallbackAnchorId?: string | null,
): DesktopNotificationItem | null => {
	const byAnchor = useContext(FlagLinesContext)?.byAnchor;
	if (!byAnchor) return null;
	if (anchorId) {
		const hit = byAnchor.get(anchorId);
		if (hit) return hit;
	}
	if (fallbackAnchorId) {
		return byAnchor.get(fallbackAnchorId) ?? null;
	}
	return null;
};

export const FlagLine: FC<{ item: DesktopNotificationItem }> = ({ item }) => {
	useI18nLocale();
	const context = useContext(FlagLinesContext);
	const navigate = useNavigate();
	const startChat = useStartNotificationChat();
	const write = useNotificationsWrite();
	const ref = useRef<HTMLDivElement>(null);
	const unread = !item.read;
	const anchorId = item.anchor_id ?? "";
	useEffect(() => {
		const element = ref.current;
		const owner =
			context?.owner ??
			element?.closest<HTMLElement>("[data-notification-owner]");
		if (!element || !owner || !context?.reader || !unread || !anchorId) return;
		return context.reader.register({
			owner,
			id: item.id,
			revision: item.revision,
			anchorId,
			updatedAtMs: item.updated_at,
			unread,
			element,
		});
	}, [
		context?.owner,
		context?.reader,
		item.id,
		item.revision,
		item.updated_at,
		anchorId,
		unread,
	]);
	return (
		<div
			ref={ref}
			data-notification-flag={item.id}
			data-notification-flag-state={unread ? "unread" : "seen"}
			className="@container/flag flex h-5 min-w-0 items-center gap-1.5 whitespace-nowrap text-body-sm"
		>
			<PriorityBars priority={item.priority} />
			{/* In a narrow pane keep the title link and chat action usable on one
			    line. The priority bars and read-state glyph remain as labels recede. */}
			<span className="shrink-0 text-ink-muted @max-[26em]/flag:sr-only">
				{t("ui.notifications.flag.label")}
			</span>
			<button
				type="button"
				aria-label={`${t("ui.notifications.flag.open")}: ${item.title}`}
				onClick={() =>
					navigate(`/notifications/${encodeURIComponent(item.id)}`)
				}
				className="min-w-0 truncate font-medium text-ink hover:underline"
			>
				{item.title}
			</button>
			{unread ? (
				<span className="inline-flex shrink-0 items-center gap-1 text-ink-dim">
					<span
						aria-hidden="true"
						className="size-1.5 rounded-full bg-accent"
					/>
					<span className="@max-[16em]/flag:sr-only">
						{t("ui.notifications.flag.unread")}
					</span>
				</span>
			) : (
				<Tooltip content={t("ui.notifications.flag.seen_hint")}>
					<button
						type="button"
						aria-label={t("ui.notifications.row.mark_unread")}
						onClick={() =>
							write.mutate({
								verb: "unread",
								target: { items: tokensOf([item]) },
							})
						}
						className="inline-flex min-w-5 shrink-0 items-center justify-center gap-1 text-ink-dim hover:text-ink"
					>
						<Eye size={12} aria-hidden="true" />
						<span className="@max-[16em]/flag:sr-only">
							{t("ui.notifications.flag.seen")}
						</span>
					</button>
				</Tooltip>
			)}
			<Tooltip content={t("ui.notifications.start_chat")}>
				<Button
					variant="ghost"
					size="icon-sm"
					className="size-5"
					aria-label={t("ui.notifications.start_chat")}
					onClick={() => startChat(item)}
					data-notification-start-chat=""
				>
					<MessageSquarePlus aria-hidden="true" />
				</Button>
			</Tooltip>
		</div>
	);
};
