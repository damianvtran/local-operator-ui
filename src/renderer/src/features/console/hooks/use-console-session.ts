import { t } from "@shared/i18n";
import { useCallback, useEffect, useRef, useState } from "react";
import {
	type ConsoleSnapshot,
	EMPTY_SNAPSHOT,
	readConsoleSnapshot,
} from "../model/console-surfaces";

/**
 * The pane's read of the console, and every control it has over one.
 *
 * Design: `local-operator`'s
 * `docs/design/ui-console-tab.md` — that repository's file, not one in this tree. 6.3 (the registry is app-global and a
 * session's pane filters), 8.2 (the pane reports, main decides), 10.2 (the
 * renderer-facing ops), 10.3 (a signal to refetch, not a second copy of the state),
 * 12.2 (the blip's clearing rule).
 *
 * WHY THIS EXISTS AS A HOOK RATHER THAN A STORE. Exactly one component in the app
 * reads the surfaces while the pane is open: the pane. A second store would be a
 * second place for that read to go stale, and the store that DOES outlive the pane
 * is `ui-preferences-store`'s - the lens, the width and the blip marks, which are
 * the window's state rather than the console's.
 *
 * THE REFETCH IS COALESCED. Main pushes `console-state-changed` for every change it
 * makes, including a burst of them (a spawn sets a record, then resizes it, then
 * marks it displayed). Each one means "read the projection again", and a terminal
 * being typed into produces a handful in a row, so the read is scheduled on a short
 * timer instead of per signal. The window is small enough that the pane never shows
 * a state from before the signal that matters, and large enough that a burst is one
 * request.
 */
export interface ConsoleSessionApi {
	snapshot: ConsoleSnapshot;
	/** True until the first read answers, which is the pane's loading state. */
	loading: boolean;
	/** Why the last read failed, when it did. `null` while the last read worked. */
	error: string | null;
	/** Why the last CREATE failed, when it did; `null` while the last one worked or no
	 * create has been asked for.
	 *
	 * SEPARATE FROM `error` BECAUSE THE TWO ARE DIFFERENT SENTENCES AND DIFFERENT
	 * REMEDIES (design round 1, U2): a read that fails means the pane cannot see this
	 * session's surfaces at all, while a create that fails means the host is answering
	 * and refused THIS attempt — retry, not "the console is not available in this app".
	 * The first cut put both in `error`, so every refused create rendered the
	 * unavailable state with its "update the app" advice. */
	createError: string | null;
	/** The outcome of the last Release, when it produced one; `null` before any
	 * release has been asked for.
	 *
	 * A THIRD CHANNEL, NOT `error` (design round 1, D2): Release succeeded but the
	 * user still needs to know what it did — how many finished agent terminals were
	 * cleared versus left open because they are in use. Putting that in `error`
	 * would render the failure banner for a success. */
	cleanupNotice: string | null;
	/** Read the projection again. */
	refresh: () => Promise<ConsoleSnapshot>;
	/** Tell main a pane is showing this surface (it never resizes anything). */
	showSurface: (surface: string | null) => void;
	/** Report this pane's measurements for one surface (§8.2 step 1). */
	reportContent: (
		surface: string,
		report: {
			contentRect: { x: number; y: number; width: number; height: number };
			cellWidth: number;
			cellHeight: number;
			visible: boolean;
			theme: string;
		},
	) => void;
	/** Ask main for a surface the USER owns, with main's own defaults (§6.1).
	 *
	 * Resolves the created id when the answer left this conversation with a surface to
	 * show, and `null` when it did not (refused, or answered with nothing) — and that
	 * answer is what the pane arms its caret request on, because a caret request stood up by a
	 * request that produced no terminal is a request with nowhere to land that a LATER
	 * surface would then inherit (agent review round 3, M1). It is not "did main accept
	 * the call": the listing is read inside this promise, so the answer is the id main
	 * replied with (`CreateSurfaceResult.surface`) ONLY when the listing after the create
	 * holds it, and `null` otherwise. The id is what lets an explicit `+` show the
	 * surface it made rather than the one the stored lens still names (#1084).
	 *
	 * Returns when the request has been ANSWERED AND THE LISTING IS IN HAND, either way.
	 * The pane needs both halves of that: an open that creates a surface has to hold a
	 * state that is not the empty state until the answer lands, or a user looking at the
	 * pane sees a "No console in this session" and a `+` for the round trip it already
	 * asked for — and a second press in that window would make a second surface. The first
	 * cut awaited only the create's own answer, which left the pane holding no surface and
	 * no `creating` flag for the read that follows it (agent review round 1, F-3); the read
	 * is inside this promise so that window does not exist. The rejection is swallowed here
	 * rather than thrown: a failed create is what `createError` is for, and the pane's own
	 * create-failed state is what carries it. */
	createSurface: () => Promise<string | null>;
	/** Close or dismiss one surface (design 6.7, 7.3).
	 *
	 * `kill: true` ends a running surface's process, which the pane asks about
	 * first; `retain: false` drops the surface's history, which is what makes a
	 * dismissed ended surface stay gone across a relaunch.
	 *
	 * Resolves when the host has ANSWERED AND THE LISTING IS IN HAND, the same rule
	 * `createSurface`'s promise observes and for the same reason: the pane holds its
	 * dialog's busy state until the panel can show the result, and releasing on the
	 * call alone would paint a listing that still contains the closed surface.
	 *
	 * A REFUSAL REJECTS, AFTER that same re-read (UX round 1, U3): the listing is the
	 * fact either way, and the sentence the host said is handed to the caller rather
	 * than swallowed — the dialog path shows it, and the dismissal path drops it
	 * because "a surface something else already closed" is what its re-read says. */
	closeSurface: (
		surface: string,
		options: { kill?: boolean; retain?: boolean },
	) => Promise<void>;
	/** Turn secure input on or off for one surface (§11.4). */
	setSecure: (surface: string, on: boolean) => void;
	cleanupOwner: () => Promise<void>;
}

/** How long a burst of signals collapses into one read. */
const REFETCH_COALESCE_MS = 120;

/** The id in main's `console-create-surface` reply (`CreateSurfaceResult.surface`).
 * The preload types the reply `unknown`, so it is read defensively: a reply without
 * an id is a create with nothing this pane can name. */
const createdSurfaceId = (reply: unknown): string | null => {
	if (!reply || typeof reply !== "object") return null;
	const id = (reply as { surface?: unknown }).surface;
	return typeof id === "string" && id ? id : null;
};

/**
 * The pane's read of ONE OWNER's console, and every control it has over one.
 *
 * `owner` is a conversation's session id, or the pending local draft's owner
 * (`DRAFT_CONSOLE_OWNER`, which the pane passes on a draft) — the hook does not
 * care which, because every call it makes is addressed by that id and main's
 * registry keys surfaces by it. `createCwd` is the directory a NEW surface starts
 * in, for the one owner that has no session to resolve one from: the pane hands
 * the draft's staged directory, and leaves it undefined everywhere else so main's
 * own default stands (a session's surfaces have always started where the host
 * says, and that is not this hook's opinion to change).
 */
export const useConsoleSession = (
	owner: string | null,
	createCwd?: string,
): ConsoleSessionApi => {
	const [snapshot, setSnapshot] = useState<ConsoleSnapshot>(EMPTY_SNAPSHOT);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);
	const [createError, setCreateError] = useState<string | null>(null);
	const [cleanupNotice, setCleanupNotice] = useState<string | null>(null);
	/*
	 * BRIEF (design round 1, D2): the Release result is a status, not a permanent
	 * line, so it hides itself after a beat. The timer is cleared on unmount and on a
	 * newer notice, so a fast second press does not get the first one's dismissal.
	 */
	useEffect(() => {
		if (cleanupNotice === null) return;
		const timer = setTimeout(() => setCleanupNotice(null), 6000);
		return () => clearTimeout(timer);
	}, [cleanupNotice]);
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const alive = useRef(true);
	// A delayed poll or grid reply cannot roll the pane back to a listing
	// older than the one that answered an explicit request for a result.
	const issued = useRef(0);
	const applied = useRef(0);

	/*
	 * The read RETURNS WHAT IT READ, not just whether it succeeded, because the create's
	 * promise needs the listing to answer with (agent review round 3, M1): "did the answer
	 * leave a surface to show" is a question about the listing, and the caller that asks it
	 * is the pane's caret request. An unmounted pane still gets an empty snapshot rather
	 * than `undefined`, so a caller cannot mistake "the pane is gone" for "there is
	 * nothing there".
	 */
	const read = useCallback(async (): Promise<ConsoleSnapshot> => {
		const revision = ++issued.current;
		const api = window.api?.console;
		if (!api) {
			// The bridge is absent only in a renderer that has no preload, which is the
			// storybook and unit-test case: the console is genuinely unavailable there,
			// and saying so is better than an empty list that claims there are none.
			setLoading(false);
			setSnapshot({ ...EMPTY_SNAPSHOT });
			setError(t("ui.console.errors.console_unavailable"));
			return { ...EMPTY_SNAPSHOT };
		}
		try {
			const state = await api.state(owner ?? undefined);
			if (!alive.current) return { ...EMPTY_SNAPSHOT };
			const listing = readConsoleSnapshot(state);
			if (revision < applied.current) return listing;
			applied.current = revision;
			setSnapshot(listing);
			setError(null);
			return listing;
		} catch (failure) {
			if (!alive.current || revision < applied.current)
				return { ...EMPTY_SNAPSHOT };
			applied.current = revision;
			setError(
				failure instanceof Error ? failure.message : String(failure ?? ""),
			);
			setSnapshot({ ...EMPTY_SNAPSHOT });
			return { ...EMPTY_SNAPSHOT };
		} finally {
			if (alive.current) setLoading(false);
		}
	}, [owner]);

	const schedule = useCallback(() => {
		if (timer.current) return;
		timer.current = setTimeout(() => {
			timer.current = null;
			void read();
		}, REFETCH_COALESCE_MS);
	}, [read]);

	useEffect(() => {
		alive.current = true;
		return () => {
			alive.current = false;
			if (timer.current) {
				clearTimeout(timer.current);
				timer.current = null;
			}
		};
	}, []);

	// The first read, and a re-read on every session change: the pane is scoped to
	// one session's surfaces (§6.3), so a switch is a different list.
	useEffect(() => {
		setLoading(true);
		void read();
	}, [read]);

	// Every change main makes, and nothing else: no poll, because the host already
	// knows the moment each one happens.
	useEffect(() => {
		const api = window.api?.console;
		if (!api) return;
		const off = api.onStateChanged?.(schedule);
		const offExit = api.onExit?.((payload) => {
			// An exit changes the listing (running, exit_code) as well as ending the
			// mirror's stream, so it is one more reason to re-read.
			if (payload.surface) schedule();
		});
		return () => {
			off?.();
			offExit?.();
		};
	}, [schedule]);

	const showSurface = useCallback((surface: string | null) => {
		const api = window.api?.console;
		if (!api) return;
		// Fire and forget: this is a FACT the app reports, and a failed report must
		// not stop the pane from painting the surface the user asked for.
		if (surface === null) void api.closePane().catch(() => {});
		else void api.openPane(surface).catch(() => {});
	}, []);

	const reportContent = useCallback<ConsoleSessionApi["reportContent"]>(
		(surface, report) => {
			const api = window.api?.console;
			if (!api) return;
			// The ANSWER is main's grid, and it is what the mirror applies (§8.2 step
			// 3 has no other source): this response is the pane's only way to learn a
			// grid, and ignoring it would leave the terminal at whatever size it was
			// born with.
			const revision = ++issued.current;
			void api
				.setContentRect(surface, report)
				.then((state) => {
					if (!alive.current || revision < applied.current) return;
					applied.current = revision;
					setSnapshot(readConsoleSnapshot(state));
				})
				.catch(() => {});
		},
		[],
	);

	const createSurface = useCallback((): Promise<string | null> => {
		const api = window.api?.console;
		if (!api || !owner) return Promise.resolve(null);
		// Main owns the defaults (the login shell, the session's own cwd, the 100x30
		// grid, `reveal: "none"`): the pane asks for a surface and does not describe
		// one, which is what keeps a user's surface and an agent's the same object
		// (§6.1).
		//
		// The previous attempt's failure is cleared as this one starts, so the pane's
		// retry cannot paint the last attempt's reason under a state that is trying
		// again.
		setCreateError(null);
		return api
			.createSurface({
				sessionId: owner,
				// The draft's directory, when there is one to name. A conversation never
				// sends it: main resolves a session's own directory, and a second opinion
				// here is how a user's shell ends up somewhere they did not choose.
				...(createCwd ? { cwd: createCwd } : {}),
			})
			.then((reply) =>
				// AWAITED, not fired and forgotten (agent review round 1, F-3): the create
				// has answered but the new surface is not in this pane's listing until the
				// read lands, and the pane is holding `creating` until this promise
				// resolves. A `void read()` here left one render with no surface, no
				// `creating` and no loading — the empty state with a live `+`.
				//
				// THE ANSWER IS THE REPLY'S ID, GATED BY THE LISTING (round 3, M1; #1084):
				// a call main accepted but that left nothing to show is not an answer
				// with a terminal in it, so an id the re-read does not list is `null`.
				read().then((listing) => {
					const id = createdSurfaceId(reply);
					return id !== null &&
						listing.surfaces.some((row) => row.surface === id)
						? id
						: null;
				}),
			)
			.catch((failure: unknown) => {
				if (alive.current)
					setCreateError(
						failure instanceof Error ? failure.message : String(failure ?? ""),
					);
				return null;
			});
	}, [owner, createCwd, read]);

	const closeSurface = useCallback(
		(surface: string, options: { kill?: boolean; retain?: boolean } = {}) => {
			const api = window.api?.console;
			if (!api) return Promise.resolve();
			return api.closeSurface(surface, options).then(
				() => read().then(() => undefined),
				/*
				 * THE RE-READ HAPPENS EITHER WAY, THEN THE REFUSAL IS RE-THROWN (UX round 1,
				 * U3): every refusal this call can produce is a fact the listing already
				 * carries — a raced close of a surface that is already gone — so the caller
				 * is told only AFTER the listing it would consult has settled. What each
				 * caller does with it is the caller's to decide: the dialog keeps its
				 * question up and states the sentence; the dismissal path has no sentence to
				 * show and swallows it, because "already gone" is exactly what the listing
				 * it just re-read says (the interface's note, now narrowed to that path).
				 */
				(failure: unknown) => read().then(() => Promise.reject(failure)),
			);
		},
		[read],
	);

	const cleanupOwner = useCallback(async () => {
		const cleanup = window.api?.console?.cleanupOwner;
		if (!owner || !cleanup) return;
		try {
			const result = (await cleanup(owner)) as {
				released?: number;
				protected?: number;
			} | null;
			const released = result?.released ?? 0;
			const held = result?.protected ?? 0;
			if (alive.current)
				setCleanupNotice(
					released > 0
						? t("ui.console.cleanup.result", { released, protected: held })
						: t("ui.console.cleanup.result_none"),
				);
			await read();
		} catch (failure) {
			if (alive.current)
				setError(failure instanceof Error ? failure.message : String(failure));
		}
	}, [owner, read]);

	const setSecure = useCallback(
		(surface: string, on: boolean) => {
			const api = window.api?.console;
			if (!api) return;
			void api
				.setSecure(surface, on)
				.then(() => {
					void read();
				})
				.catch(() => {});
		},
		[read],
	);

	return {
		snapshot,
		loading,
		error,
		createError,
		cleanupNotice,
		refresh: read,
		showSurface,
		reportContent,
		createSurface,
		closeSurface,
		setSecure,
		cleanupOwner,
	};
};
