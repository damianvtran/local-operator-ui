import { desktopResult } from "@shared/api/local-operator/desktop-api";
import { useCanonicalSessionsStore } from "@shared/store/canonical-sessions-store";
import {
	composerHasUnsentPayload,
	hasPendingAttachmentIntake,
	useConversationInputStore,
} from "@shared/store/conversation-input-store";
import { useUiPreferencesStore } from "@shared/store/ui-preferences-store";
import { getCurrentPath } from "@shared/utils/path-utils";
import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { flushSync } from "react-dom";
import type { NavigateFunction } from "react-router-dom";
import { dictatedSends } from "../dictated-send";
import { openConversation } from "../open-conversation";
import {
	type WorkspaceTab,
	makeWorkspaceTab,
	moveWorkspaceTab,
	sameWorkspaceTarget,
	saveWorkspaceTabsWithTitles,
	savedWorkspaceTabsDiffer,
	savedWorkspaceTitle,
	snapshotConversationTitle,
	syncWorkspaceTabs,
	workspaceNeighbor,
	workspaceSessionPathMatches,
	workspaceTabsAwaitingTitle,
	workspaceTarget,
} from "../workspace-tabs-model";

import { useWorkspaceTabCleanup } from "./use-workspace-tab-cleanup";

type CanonicalState = ReturnType<typeof useCanonicalSessionsStore.getState>;

const targetOf = (state: CanonicalState) =>
	workspaceTarget(state.activeDraftKey, state.activeSessionId, state.drafts);

function emptyDepartedDraftId(state: CanonicalState, id: string | null) {
	if (!id || id === state.activeDraftKey) return;
	const draft = state.drafts[id];
	// The composer can clear at Send before the claim settles. Keep the tab
	// reachable while the row owns a warm runtime or an unsettled send.
	if (
		!draft ||
		draft.sessionId ||
		draft.warmId ||
		draft.pending ||
		draft.admissionAttempted ||
		draft.error ||
		draft.undelivered ||
		draft.submittedText ||
		draft.submittedAttachments?.length ||
		draft.submittedImages?.length ||
		draft.submittedFiles?.length ||
		!useConversationInputStore.persist.hasHydrated()
	)
		return;
	// Transcription and attachment intake can both land back in this draft
	// after navigation, before any text or chip exists to protect the tab.
	if (dictatedSends.has(id) || hasPendingAttachmentIntake(id)) return;
	const { inputByConversation } = useConversationInputStore.getState();
	// The pending console has a shared owner across all drafts, so a fresh
	// New chat can still reach its shells after this particular tab leaves.
	if (!composerHasUnsentPayload(inputByConversation[id])) return id;
}

export function useWorkspaceTabs(
	navigate: NavigateFunction,
	startDraft: () => void,
	feedAvailable: boolean,
) {
	const [tabs, setTabs] = useState(() => {
		const state = useCanonicalSessionsStore.getState();
		const saved = useUiPreferencesStore
			.getState()
			.workspaceTabs.map(({ id, pinned }) => ({
				...makeWorkspaceTab({ kind: "session", id }),
				pinned,
			}));
		return syncWorkspaceTabs(saved, targetOf(state), state.drafts);
	});
	const [focusRequested, setFocusRequested] = useState(false);
	const focusHandled = useCallback(() => setFocusRequested(false), []);
	const closeHandoff = useRef<{
		from: string;
		to: string;
		ticket: object;
	} | null>(null);
	const tabIntent = useRef<object>();
	const drop = useCallback((key: string) => {
		setTabs((items) => items.filter((item) => item.key !== key));
	}, []);

	const settleClose = useCallback(
		(state: ReturnType<typeof useCanonicalSessionsStore.getState>) => {
			const handoff = closeHandoff.current;
			if (!handoff) return;
			const receipt = state.sessionValidationReceipt;
			if (
				receipt?.ticket !== handoff.ticket ||
				!sameWorkspaceTarget(targetOf(state), {
					kind: "session",
					id: handoff.to,
				}) ||
				!workspaceSessionPathMatches(getCurrentPath(), handoff.to) ||
				state.forgotten[handoff.to] !== undefined
			) {
				closeHandoff.current = null;
				return;
			}
			if (receipt.confirmed) {
				closeHandoff.current = null;
				drop(handoff.from);
			}
		},
		[drop],
	);

	const autoClose = useUiPreferencesStore((state) => state.workspaceAutoClose);
	const setAutoClose = useUiPreferencesStore(
		(state) => state.setWorkspaceAutoClose,
	);
	const removeInactive = useCallback(
		(keys: ReadonlySet<string>, stillCurrent: () => boolean) => {
			// Only a matching expiry reply takes this synchronous path. React can
			// cache an eager updater before commit; commit the strip and its layout-
			// effect preference write before input, feed, or opt-out can interleave.
			flushSync(() => {
				if (
					!stillCurrent() ||
					!useUiPreferencesStore.getState().workspaceAutoClose
				)
					return;
				const active = targetOf(useCanonicalSessionsStore.getState());
				// Keep the updater pure if React replays it over earlier tab actions.
				setTabs((items) =>
					items.filter(
						(tab) =>
							!keys.has(tab.key) ||
							tab.pinned ||
							sameWorkspaceTarget(tab.target, active),
					),
				);
			});
		},
		[],
	);
	useWorkspaceTabCleanup(feedAvailable && autoClose, tabs, removeInactive);

	useLayoutEffect(() => {
		// React can batch the create receipt with draft retirement. Observe the
		// canonical pointer at its write, including sends which land off-screen.
		const unsubscribe = useCanonicalSessionsStore.subscribe(
			(state, previous) => {
				if (
					state.drafts !== previous.drafts ||
					state.activeDraftKey !== previous.activeDraftKey ||
					state.activeSessionId !== previous.activeSessionId
				) {
					// Keystrokes update the composer store immediately, even when disk
					// persistence is debounced. Capture its answer at the switch, not
					// when React later runs or replays this tab updater.
					const emptyDeparted = emptyDepartedDraftId(
						state,
						previous.activeDraftKey,
					);
					setTabs((items) =>
						syncWorkspaceTabs(
							items,
							targetOf(state),
							state.drafts,
							previous.drafts,
							emptyDeparted,
						),
					);
				}
				settleClose(state);
			},
		);
		const observeRoute = () =>
			settleClose(useCanonicalSessionsStore.getState());
		window.addEventListener("hashchange", observeRoute);
		window.addEventListener("popstate", observeRoute);
		return () => {
			unsubscribe();
			window.removeEventListener("hashchange", observeRoute);
			window.removeEventListener("popstate", observeRoute);
			closeHandoff.current = null;
			tabIntent.current = undefined;
		};
	}, [settleClose]);

	/*
	 * EVERY REAL NAME A TAB HAS SHOWN THIS RUN, keyed by tab key. The strip
	 * records the open conversation's real header title and each catalogue row
	 * it saw here (`rememberTitle`), so a tab whose row later falls off the head
	 * page - activity reordering, the operator's mid-session "New chat" husks -
	 * keeps the name it showed. It lives in the hook rather than the page so a
	 * newly seen header title also re-saves (`seenRevision`): a conversation
	 * below page one has no catalogue row, and the header is its only name
	 * (QA #2099 Q1C-F1).
	 */
	const titles = useRef<Record<string, string>>({});
	const [seenRevision, setSeenRevision] = useState(0);
	const rememberTitle = useCallback((key: string, text: string | null) => {
		const title = savedWorkspaceTitle(text);
		if (!title || titles.current[key] === title) return;
		titles.current[key] = title;
		setSeenRevision((revision) => revision + 1);
	}, []);

	/*
	 * Re-save when the catalogue or a seen title changes too, not only the
	 * strip: that is how a tab's remembered title follows a rename or the first
	 * answer, so the NEXT launch draws real names before any page lands. A tab
	 * whose row is absent from the current page never has its saved title
	 * overwritten with nothing (`saveWorkspaceTabsWithTitles` states the order).
	 *
	 * Narrow the store subscription to a primitive key over ONLY the currently
	 * open session tabs' titles so unrelated catalogue mutations (status ticks,
	 * timestamps, other sessions) never re-render `ChatPage` or re-run title sync.
	 */
	const openTabTitlesKey = useCanonicalSessionsStore((state) => {
		let key = "";
		for (const tab of tabs) {
			if (tab.target.kind !== "session") continue;
			const id = tab.target.id;
			const row = state.sessionsById
				? state.sessionsById[id]
				: state.sessions?.find((candidate) => candidate.session_id === id);
			key += `${id}\u0000${row ? (row.title ?? "") : "\u0001"}\u0002`;
		}
		return key;
	});
	const openTabRows = useMemo(() => {
		void openTabTitlesKey;
		const rows = new Map<string, string | null | undefined>();
		const storeState = useCanonicalSessionsStore.getState();
		const sessionsById = storeState.sessionsById;
		for (const tab of tabs) {
			if (tab.target.kind !== "session") continue;
			const id = tab.target.id;
			const row = sessionsById
				? sessionsById[id]
				: storeState.sessions?.find((candidate) => candidate.session_id === id);
			if (row) rows.set(id, row.title);
		}
		return rows;
	}, [tabs, openTabTitlesKey]);
	useLayoutEffect(() => {
		void seenRevision;
		const store = useUiPreferencesStore.getState();
		const saved = saveWorkspaceTabsWithTitles(tabs, {
			rows: openTabRows,
			seen: titles.current,
			prior: store.workspaceTabs,
		});
		if (savedWorkspaceTabsDiffer(saved, store.workspaceTabs)) {
			store.setWorkspaceTabs(saved);
		}
	}, [tabs, openTabRows, seenRevision]);

	/*
	 * ASK A TAB NOBODY CAN NAME FOR ITS NAME (operator, 2026-11-25: "New chat"
	 * tabs after some time). A session tab with no head-page row, no header seen
	 * this run and no saved title is a real conversation the strip has simply
	 * never been told the name of - typically one far down the activity order
	 * that was restored before titles were saved. Once the catalogue settles,
	 * read its snapshot (the same `sessions.get` opening the tab performs; Core
	 * #4576 fills its title from the stored one) and remember the answer like a
	 * header title, which also saves it so the next launch needs no request.
	 *
	 * Once per session per run (`titleLookups`), sequential, best-effort: a
	 * failed or untitled answer leaves the existing "New chat" fallback rather
	 * than retrying. The ids are marked BEFORE the await so a re-render while
	 * one is in flight cannot issue a second read for it.
	 */
	const catalogueSettled = useCanonicalSessionsStore(
		(state) => state.head.at > 0 || state.error !== null,
	);
	const savedTabs = useUiPreferencesStore((state) => state.workspaceTabs);
	const titleLookups = useRef(new Set<string>());
	useEffect(() => {
		void seenRevision;
		const pending = workspaceTabsAwaitingTitle({
			tabs,
			rows: openTabRows,
			seen: titles.current,
			saved: savedTabs,
			catalogueSettled,
			attempted: titleLookups.current,
		});
		if (pending.length === 0) return;
		for (const { id } of pending) titleLookups.current.add(id);
		void (async () => {
			for (const { key, id } of pending) {
				try {
					const snapshot = await desktopResult<unknown>({
						op: "sessions.get",
						sessionId: id,
					});
					rememberTitle(key, snapshotConversationTitle(snapshot));
				} catch {
					// A title is decoration: a refused or failed read keeps the fallback.
				}
			}
		})();
	}, [
		tabs,
		openTabRows,
		savedTabs,
		catalogueSettled,
		seenRevision,
		rememberTitle,
	]);

	const open = ({ target }: WorkspaceTab, ticket?: object) => {
		if (target.kind === "draft") {
			const store = useCanonicalSessionsStore.getState();
			if (!store.drafts[target.id]) return false;
			store.openDraft(target.id);
			navigate("/chat");
			return true;
		}
		return openConversation(navigate, target.id, "open", ticket);
	};
	const select = async (tab: WorkspaceTab) => {
		closeHandoff.current = null;
		const intent = {};
		tabIntent.current = intent;
		if ((await open(tab)) && tabIntent.current === intent) {
			if (
				sameWorkspaceTarget(
					targetOf(useCanonicalSessionsStore.getState()),
					tab.target,
				)
			)
				setFocusRequested(true);
		}
	};
	// `among` lets a bulk close reuse this exact handoff: the successor is picked
	// from the tabs that survive the bulk close, never one it is removing.
	const close = (tab: WorkspaceTab, among: readonly WorkspaceTab[] = tabs) => {
		closeHandoff.current = null;
		const ticket = {};
		tabIntent.current = ticket;
		if (
			!sameWorkspaceTarget(
				targetOf(useCanonicalSessionsStore.getState()),
				tab.target,
			)
		) {
			drop(tab.key);
			setFocusRequested(true);
			return;
		}
		const next = workspaceNeighbor(among, tab.key);
		if (!next) {
			startDraft();
			if (
				tabIntent.current === ticket &&
				!sameWorkspaceTarget(
					targetOf(useCanonicalSessionsStore.getState()),
					tab.target,
				)
			) {
				drop(tab.key);
				setFocusRequested(true);
			}
			return;
		}
		const opened = open(next, ticket);
		const state = useCanonicalSessionsStore.getState();
		if (
			opened === false ||
			tabIntent.current !== ticket ||
			!sameWorkspaceTarget(targetOf(state), next.target)
		)
			return;
		setFocusRequested(true);
		if (next.target.kind === "draft") {
			drop(tab.key);
			return;
		}
		// openConversation commits the selection and URL in this gesture; its
		// promise only acknowledges that optimistic write. Arm synchronously so a
		// replacement cannot be mistaken for this close after an async boundary.
		closeHandoff.current = { from: tab.key, to: next.target.id, ticket };
		settleClose(state);
	};
	return {
		autoClose,
		setAutoClose,
		tabs,
		titles: titles.current,
		rememberTitle,
		focusRequested,
		focusHandled,
		select,
		close,
		/**
		 * Bulk close (others/left/right/all). Inactive tabs only leave the strip
		 * (as a single inactive close does); the active one, if included, goes
		 * through `close` so navigation, the confirmed-open handoff and the
		 * no-successor draft fallback stay one implementation.
		 */
		closeMany: (keys: readonly string[]) => {
			const closing = new Set(keys);
			const current = targetOf(useCanonicalSessionsStore.getState());
			const active = tabs.find(
				(tab) =>
					closing.has(tab.key) && sameWorkspaceTarget(tab.target, current),
			);
			const keep = (tab: WorkspaceTab) =>
				!closing.has(tab.key) || tab.key === active?.key;
			setTabs((items) => items.filter(keep));
			if (active) close(active, tabs.filter(keep));
			else setFocusRequested(true);
		},
		pin: (key: string) => {
			setTabs((items) =>
				items.map((item) =>
					item.key === key ? { ...item, pinned: !item.pinned } : item,
				),
			);
			setFocusRequested(true);
		},
		move: (from: string, to: string) =>
			setTabs((items) => moveWorkspaceTab(items, from, to)),
	};
}
