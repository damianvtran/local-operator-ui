import { desktopResult } from "@shared/api/local-operator/desktop-api";
import { useCallback, useEffect, useRef, useState } from "react";
import type {
	Checkpoint,
	CheckpointManifest,
	CheckpointWarmAnswer,
	DesktopRequest,
} from "../../../../../shared/desktop-contract";
import { CHECKPOINT_WARM_MAX_IDS } from "../../../../../shared/desktop-contract";
import {
	consumeOpenedCheckpointRead,
	loadCheckpointManifest,
	readCachedCheckpointManifest,
	subscribeCheckpointManifest,
} from "./checkpoint-manifest-cache";
import { checkpointPendingIds } from "./checkpoint-model";

/**
 * The checkpoint rail's data half: one manifest read, a bounded naming warm,
 * and the short poll that waits for requested names (design D2/D5/D10).
 *
 * ## What the three moving parts are for
 *
 * - The manifest is read once per conversation and re-read on demand; a cold
 *   or stale index answers `building` in well under a second (the scan runs in
 *   the backend's background), so the hook never waits on a scan and the rail
 *   paints ticks from whatever the last answer held. The read itself is
 *   `checkpoint-manifest-cache.ts`'s — one request per ask, shared with the
 *   conversation's own open-time prefetch, and the memory that seeds the first
 *   render so the ticks ride the first contentful commit.
 * - `warm` is the user gesture's spend - hover names the ONE tick the reader
 *   looked at (`onHover` fires on the card's intent-delayed open, so a
 *   fly-over costs nothing). The rail deliberately does NOT spend on
 *   conversation selection: design round 1's ruling (D2) - this rail is
 *   permanently visible, names render only inside the card, and a rail-open
 *   batch would buy up to the backend's default bound per conversation
 *   visited for cards that may never open. The ids-OMITTED request form (the
 *   backend's own default selection; sending a `limit` here would be a second
 *   copy of that bound, which drifts) stays supported and documented as the
 *   dormant wire seam for a future surface that renders names as content (a
 *   picker, the anchored window), with `use-checkpoints.test.mjs` pinning it
 *   so it cannot rot. The request is fire-and-forget either way: a failure is
 *   decoration lost, never a user-facing error (D2: "every failure resolves
 *   to None").
 * - The poll runs ONLY while something the reader asked for is still pending,
 *   at 1.5 s for ~45 s, and then the fallback text stands (D2's ceiling is
 *   about how long a card may say "Generating name…", not a retry policy).
 *
 * ## Degrading without the op
 *
 * The rail is pure decoration over a transcript that works without it: an
 * installed backend that predates `sessions.checkpoints` answers the 404/422
 * it answers for any unknown route, and this hook turns ANY initial load
 * failure into `state: "error"` — which renders nothing — plus ONE warn per
 * failure class per conversation (the manifest read and a naming warm fail
 * with different sentences because they are different facts, and the latch
 * is per sentence). Logging once matters: without the latch a poll would
 * repeat the same failure every 1.5 s. The op has no capability key of its
 * own, deliberately: a missing key and an old backend are the same fact to
 * this hook, and the hook already has that fact when the request fails.
 *
 * A failure AFTER a manifest exists is treated differently, and the difference
 * is what the reader is looking at: the last answer keeps painting and the
 * poll stops. Flipping to `error` there would blank a rail the reader is
 * using, and a poll failure is transient by construction.
 *
 * Wired where the transcript mounts it: `canonical-transcript.tsx` gives the
 * rail this hook's `checkpoints`/`building`, wires `onJump` to the jump
 * primitive (`reveal-record.ts`) and `onHover` to `warm` — one id per card
 * open, the intent delay having already filtered fly-overs.
 */

/** One poll interval and the ceiling a poll episode may not outlive (D2). */
export const CHECKPOINT_POLL_INTERVAL_MS = 1500;
export const CHECKPOINT_POLL_CEILING_MS = 45_000;

/**
 * THE BUILD FOLLOW (conversation-first-paint): the backoff ladder for re-reading
 * a manifest that answered `building`/`stale`, and the episode's ceiling.
 *
 * Why it exists: the naming poll above runs only while a warmed NAME is
 * pending, so a `building` answer was never read again - and today's core
 * answers `building` (an empty 151-byte manifest) on the cold first open of
 * any large journal, by design, so the rail could paint immediately. Measured
 * on installed 0.42.7: `building_at_settled = true` with 0 ticks for the whole
 * visit on the 8 MB gate fixture. The core will not hold an old client's read
 * open (it answers `building` for an unpayable journal whatever the client
 * sends), so the client re-asking is the only fix, and the same re-read works
 * against every core version.
 *
 * 250 ms first, because a small journal finishes its scan in well under a
 * second and the rail should fill on the next frame or two; doubling to a 2 s
 * cap, because a 272 MB journal measured 22 s and a faster cadence there buys
 * nothing but requests. The 10-minute ceiling is a safety stop for a backend
 * that never leaves `building` (a bug, not a state): ~300 cheap reads, then
 * the rail keeps whatever it painted and a later `refresh()` may ask again.
 */
export const CHECKPOINT_BUILD_POLL_MIN_MS = 250;
export const CHECKPOINT_BUILD_POLL_MAX_MS = 2000;
export const CHECKPOINT_BUILD_POLL_CEILING_MS = 10 * 60_000;

/** Whether an answer means "a scan is still running; ask again". */
function manifestIsBuilding(manifest: CheckpointManifest | null): boolean {
	return (
		manifest !== null &&
		(manifest.index.state === "building" || manifest.index.state === "stale")
	);
}

export type CheckpointsState = "idle" | "loading" | "ready" | "error";

export type UseCheckpointsResult = {
	state: CheckpointsState;
	/** The index is being (re)built from a previous answer; §D5's building. */
	building: boolean;
	checkpoints: Checkpoint[];
	/** Name the given checkpoints (or the backend's default selection). */
	warm: (ids?: string[]) => void;
	/** Re-read the manifest now (a poll calls the same path). */
	refresh: () => void;
};

/** A stable empty answer, so consumers memoising on `checkpoints` are calm. */
const NO_CHECKPOINTS: Checkpoint[] = [];

/**
 * What one load may be: the first answer for a conversation, a refresh, or
 * SERVED — the memory this open's own read already filled, which is not read
 * again (QA round 1, Q-2; see `CHECKPOINT_MANIFEST_FRESH_MS`).
 */
type LoadMode = "initial" | "refresh" | "served";

export function useCheckpoints(sessionId: string): UseCheckpointsResult {
	/*
	 * SEEDED DURING THE FIRST RENDER, not from an effect - and that is the whole
	 * point of the memory (first-paint audit, F10's sibling). An effect runs after
	 * the commit that would have painted the rail, so a rail seeded there lands
	 * one frame after the rows it indexes: the metric the audit is about is "the
	 * first contentful frame IS the settled frame", and the rail's ticks are part
	 * of the frame. The initialiser reads the window's own memory of this
	 * conversation (`checkpoint-manifest-cache.ts`), which the conversation's own
	 * open already warms, so the very first render of the transcript holds the
	 * ticks it will end up with.
	 *
	 * The read still runs below, as a refresh, because the memory is a head start
	 * and the manifest stays the authority — and a SECOND conversation on the same
	 * mounted pane (the session prop changing under it, which is what a switch
	 * does wherever the panel is not re-keyed) re-seeds the same way, below.
	 */
	const seeded = sessionId ? readCachedCheckpointManifest(sessionId) : null;
	const [state, setState] = useState<CheckpointsState>(() =>
		seeded ? "ready" : "idle",
	);
	const [manifest, setManifest] = useState<CheckpointManifest | null>(
		() => seeded,
	);
	/*
	 * A SWITCH RE-SEEDS WHILE RENDERING, and it has to be here rather than in the
	 * mount effect one screen down: an effect's `setState` is a SECOND commit, so
	 * the rail would land one frame after the rows on every switch — which is the
	 * same defect this file exists to remove, one conversation further on
	 * (measured on the built app: rows painted, rail element absent from the DOM,
	 * rail present one frame later with its ticks). Adjusting state during a
	 * render for a changed prop is React's own pattern for exactly this, and it
	 * costs no extra commit: the re-render happens before anything is painted.
	 *
	 * The effect below keeps everything that is NOT state - the epoch bump that
	 * releases the previous conversation's episode, the poll reset and the read
	 * itself.
	 */
	const [seededFor, setSeededFor] = useState(sessionId);
	if (seededFor !== sessionId) {
		setSeededFor(sessionId);
		const next = sessionId ? readCachedCheckpointManifest(sessionId) : null;
		setManifest(next);
		setState(next ? "ready" : "idle");
	}

	/*
	 * One counter is the whole session guard: every conversation takes the next
	 * epoch, every load captures it, and an answer whose epoch is stale is
	 * dropped rather than applied to a conversation it was not asked about —
	 * the same discipline `loadOlder` documents for a page that resolves into a
	 * transcript no longer on screen.
	 */
	const sessionRef = useRef(sessionId);
	const epochRef = useRef(0);
	const abortControllerRef = useRef<AbortController | null>(null);
	const inFlightEpoch = useRef<number | null>(null);
	/** Ids a warm took ownership of and the manifest has not settled yet. */
	const pendingIds = useRef<Set<string>>(new Set());
	const pollTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	/** Stamped when a poll EPISODE is armed; cleared when it ends. */
	const pollDeadline = useRef<number | null>(null);
	/**
	 * Warn lines this conversation has already printed, keyed by message.
	 *
	 * A latch per SENTENCE rather than one boolean, because the two failures
	 * this hook can see are different facts: the manifest read failing hides
	 * the rail, while a warm failing costs only a decoration — and a single
	 * latch would either silence the second fact or let a poll repeat the
	 * first every 1.5 s.
	 */
	const loggedMessages = useRef(new Set<string>());
	/*
	 * The build follow's own timer, separate from the naming poll's: the two
	 * end on different facts (a ready index vs. an empty pending set), and one
	 * timer would let either episode cancel the other.
	 */
	const buildTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const buildDelay = useRef(CHECKPOINT_BUILD_POLL_MIN_MS);
	const buildDeadline = useRef<number | null>(null);
	/** The last answer applied for this epoch: what the follow decides on. */
	const lastManifest = useRef<CheckpointManifest | null>(null);

	const stopBuildPoll = useCallback(() => {
		if (buildTimer.current !== null) {
			clearTimeout(buildTimer.current);
			buildTimer.current = null;
		}
		buildDelay.current = CHECKPOINT_BUILD_POLL_MIN_MS;
		buildDeadline.current = null;
	}, []);

	/*
	 * Arm the next build re-read if the last answer is still building, with the
	 * backoff ladder above. Called from every place an answer is applied (the
	 * hook's read, a served memory, another surface's read via the cache
	 * subscription) and from the follow's own completion - so a failed re-read
	 * (which applies nothing) still re-arms from the last answer, one rung
	 * slower, instead of leaving the rail stuck. Guarded by the epoch like every
	 * other callback here, so a switch or unmount releases it.
	 */
	const followBuildRef = useRef<(epoch: number) => void>(() => {});
	const followBuild = useCallback(
		(epoch: number) => {
			if (epoch !== epochRef.current) return;
			if (!manifestIsBuilding(lastManifest.current)) {
				stopBuildPoll();
				return;
			}
			if (buildTimer.current !== null) return;
			const deadline =
				buildDeadline.current ?? Date.now() + CHECKPOINT_BUILD_POLL_CEILING_MS;
			buildDeadline.current = deadline;
			if (Date.now() >= deadline) return;
			const delay = buildDelay.current;
			buildDelay.current = Math.min(delay * 2, CHECKPOINT_BUILD_POLL_MAX_MS);
			buildTimer.current = setTimeout(() => {
				buildTimer.current = null;
				if (epoch !== epochRef.current) return;
				void loadRef.current(epoch, "refresh").then(() => {
					followBuildRef.current(epoch);
				});
			}, delay);
		},
		[stopBuildPoll],
	);
	followBuildRef.current = followBuild;

	/*
	 * Every answer lands through here. A building answer that repeats an equally
	 * empty building answer keeps the PREVIOUS object, so the follow's re-reads
	 * do not re-render the transcript that hosts this hook (and the rail beneath
	 * it) once per rung while there is nothing new to paint.
	 */
	const applyManifest = useCallback(
		(epoch: number, next: CheckpointManifest) => {
			lastManifest.current = next;
			setManifest((previous) =>
				previous !== null &&
				previous.index.state === next.index.state &&
				manifestIsBuilding(next) &&
				previous.checkpoints.length === 0 &&
				next.checkpoints.length === 0
					? previous
					: next,
			);
			followBuildRef.current(epoch);
		},
		[],
	);

	const stopPoll = useCallback(() => {
		if (pollTimer.current !== null) {
			clearTimeout(pollTimer.current);
			pollTimer.current = null;
		}
		pollDeadline.current = null;
	}, []);

	const logOnce = useCallback((message: string, error: unknown) => {
		if (loggedMessages.current.has(message)) return;
		loggedMessages.current.add(message);
		console.warn(message, error);
	}, []);

	/*
	 * The load and the poll are mutually recursive by design: a load that finds
	 * pending ids schedules the poll, and the poll calls the load. They live
	 * behind refs so neither has to name the other in a dependency array — the
	 * pair cannot be ordered to satisfy both read-before-declare and a stable
	 * identity, and the ref assignment right after each definition keeps them
	 * current every render.
	 */
	const loadRef = useRef<(epoch: number, mode: LoadMode) => Promise<void>>(
		async () => {},
	);
	const schedulePollRef = useRef<(epoch: number) => void>(() => {});

	const load = useCallback(
		async (epoch: number, mode: LoadMode) => {
			// A load stamped for a conversation that is gone, or for an epoch
			// whose answer already landed, is not this one's to serve.
			if (epoch !== epochRef.current) return;
			if (inFlightEpoch.current === epoch) return;
			inFlightEpoch.current = epoch;
			try {
				if (mode === "served") {
					/*
					 * THE MEMORY IS THIS OPEN'S ANSWER. The read that filled it started when
					 * the conversation opened and answered inside the freshness window, so
					 * asking again is the same fact twice — which is exactly what QA round 1
					 * measured (2 `/checkpoints` reads on 29/36 opens, because the cache
					 * deduped only while the first read was still in flight). Everything the
					 * answered path does to state happens here too; only the request is
					 * skipped, and a memory that vanished between the decision and this call
					 * falls through to the ordinary read rather than to nothing.
					 */
					const served = readCachedCheckpointManifest(sessionRef.current);
					if (served !== null) {
						if (epoch !== epochRef.current) return;
						applyManifest(epoch, served);
						setState("ready");
						if (pendingIds.current.size > 0) {
							pendingIds.current = new Set(
								checkpointPendingIds(served, pendingIds.current),
							);
						}
						if (pendingIds.current.size > 0) schedulePollRef.current(epoch);
						return;
					}
				}
				/*
				 * The read itself is `checkpoint-manifest-cache`'s, which is what makes
				 * the open-time prefetch and this mount ONE request rather than two: the
				 * prefetch is started by the pane that opens the conversation, and this
				 * hook asks for the same thing a few tens of milliseconds later.
				 */
				const signal = abortControllerRef.current?.signal;
				const next = await loadCheckpointManifest(
					sessionRef.current,
					signal ? { signal } : undefined,
				);
				if (epoch !== epochRef.current) return;
				applyManifest(epoch, next);
				setState("ready");
				if (pendingIds.current.size > 0) {
					pendingIds.current = new Set(
						checkpointPendingIds(next, pendingIds.current),
					);
				}
				if (pendingIds.current.size > 0) schedulePollRef.current(epoch);
			} catch (error) {
				if (
					epoch !== epochRef.current ||
					abortControllerRef.current?.signal.aborted
				)
					return;
				logOnce(
					"checkpoints are unavailable for this conversation; the rail stays hidden:",
					error,
				);
				stopPoll();
				if (mode === "initial") {
					setManifest(null);
					setState("error");
				}
			} finally {
				if (inFlightEpoch.current === epoch) inFlightEpoch.current = null;
			}
		},
		[applyManifest, logOnce, stopPoll],
	);
	loadRef.current = load;

	/**
	 * Arm the next poll, if one is not already armed.
	 *
	 * The deadline belongs to the EPISODE, not the interval: it is stamped when
	 * the first poll of an episode is armed and survives the interval churn, so
	 * "~45 s" is 45 seconds of polling rather than 45 seconds per tick. When it
	 * passes, the pending set is emptied — the cards show their fallback text
	 * and a later gesture may ask again.
	 */
	const schedulePoll = useCallback((epoch: number) => {
		if (epoch !== epochRef.current) return;
		if (pollTimer.current !== null) return;
		const deadline =
			pollDeadline.current ?? Date.now() + CHECKPOINT_POLL_CEILING_MS;
		pollDeadline.current = deadline;
		pollTimer.current = setTimeout(() => {
			pollTimer.current = null;
			if (epoch !== epochRef.current) return;
			if (pendingIds.current.size === 0) {
				pollDeadline.current = null;
				return;
			}
			if (Date.now() >= deadline) {
				pendingIds.current = new Set();
				pollDeadline.current = null;
				return;
			}
			void loadRef.current(epoch, "refresh").then(() => {
				if (epoch !== epochRef.current) return;
				if (pendingIds.current.size > 0) schedulePollRef.current(epoch);
			});
		}, CHECKPOINT_POLL_INTERVAL_MS);
	}, []);
	schedulePollRef.current = schedulePoll;

	const refresh = useCallback(() => {
		if (!sessionRef.current) return;
		void load(epochRef.current, "refresh");
	}, [load]);

	/**
	 * Buy names for checkpoints, fire-and-forget (D2/D9).
	 *
	 * With ids: the hover gesture's arm, clamped to the wire's bound so a
	 * caller cannot earn a schema refusal with a count it computed itself.
	 * Without: the rail-open arm — both fields omitted, so the backend's own
	 * default selection applies. A failure is logged once per conversation and
	 * otherwise dropped: the tick still jumps, the card still shows its
	 * fallback text, and nothing about the transcript changes.
	 */
	const warm = useCallback(
		(ids?: string[]) => {
			const session = sessionRef.current;
			if (!session) return;
			const epoch = epochRef.current;
			const request: DesktopRequest =
				ids && ids.length > 0
					? {
							op: "sessions.checkpoints.warm",
							sessionId: session,
							ids: ids.slice(0, CHECKPOINT_WARM_MAX_IDS),
						}
					: { op: "sessions.checkpoints.warm", sessionId: session };
			void (async () => {
				try {
					const answer = await desktopResult<CheckpointWarmAnswer>(request);
					if (epoch !== epochRef.current) return;
					for (const id of answer.pending) pendingIds.current.add(id);
					if (pendingIds.current.size > 0) schedulePollRef.current(epoch);
				} catch (error) {
					if (epoch !== epochRef.current) return;
					logOnce(
						"checkpoint naming is unavailable; the cards keep their fallback text:",
						error,
					);
				}
			})();
		},
		[logOnce],
	);

	/*
	 * A LATER READ'S ANSWER IS APPLIED TO A PANE THAT IS PAINTING (agent review
	 * round 2, R6's second half): a served memory is a head start, and the read
	 * that follows it — the open's own prefetch on a switch, a poll, another
	 * surface's refresh — used to be written to the cache and dropped, so the rail
	 * could show a manifest the journal had outgrown for the whole visit. The
	 * subscription is per conversation and lives for this hook's instance; the
	 * hook's own read also writes, and re-applying the same object is a no-op React
	 * discards.
	 */
	useEffect(() => {
		if (!sessionId) return;
		/*
		 * The subscription IS the guard: it is created per conversation id and torn
		 * down on a switch, so a listener cannot outlive the conversation it belongs
		 * to and no epoch term is needed here. (It must also be registered BEFORE
		 * the load effect below, which is why it sits above it: a read that settles
		 * in the same effect flush has to find the listener already there.)
		 */
		return subscribeCheckpointManifest(sessionId, (manifest) => {
			applyManifest(epochRef.current, manifest);
			setState("ready");
			if (pendingIds.current.size > 0) {
				pendingIds.current = new Set(
					checkpointPendingIds(manifest, pendingIds.current),
				);
			}
		});
	}, [sessionId, applyManifest]);

	useEffect(() => {
		sessionRef.current = sessionId;
		epochRef.current += 1;
		const epoch = epochRef.current;
		inFlightEpoch.current = null;
		pendingIds.current = new Set();
		stopPoll();
		stopBuildPoll();
		lastManifest.current = null;
		loggedMessages.current = new Set();
		/*
		 * THE SAME MEMORY, FOR THE PATHS THAT RENDERED BEFORE IT WAS WARM: a pane
		 * whose first render saw no cache entry (the answer had not landed yet) and
		 * which re-renders before this effect runs gets the memory here, and a
		 * switch that the render-time adjustment above already seeded re-states the
		 * same value, which React discards. The read below still runs - it is the
		 * authority - and it runs as a REFRESH, because a manifest we have is not
		 * blanked by a re-read that fails: that is the same rule this hook already
		 * applies to a failure after a manifest exists, and a memory this window
		 * holds deserves it for the same reason.
		 */
		const seeded = sessionId ? readCachedCheckpointManifest(sessionId) : null;
		/*
		 * Q-2's gate, and it is asked only of the FIRST load of the epoch: a memory
		 * this OPEN's own read answered (the pane's prefetch, marked by
		 * `warmCheckpointManifest`) is served rather than re-requested, while every
		 * other memory — a previous visit's, or the same conversation mounted before
		 * its prefetch got there — is refreshed as before. Every later load (a poll,
		 * a gesture's `refresh()`) is untouched.
		 *
		 * THE MARKER IS NOT A CLOCK (agent review round 2, R6): "read within the
		 * last two seconds" served a memory that could predate a checkpoint the
		 * journal had just gained, and the fresh read that followed was written to
		 * the cache but never applied here, so the rail painted the older ticks for
		 * the whole visit. Consumed once, per open.
		 */
		/*
		 * CONSUMED WHATEVER THE ANSWER. A marker left behind by a PREVIOUS open's
		 * read must not be able to serve this one (agent review round 2, R6: the
		 * marker is per open, and the mount is the only moment this hook can tell
		 * "this open" from "the last one" — so it is spent here, served or not).
		 */
		const openedRead = sessionId
			? consumeOpenedCheckpointRead(sessionId)
			: false;
		const served = seeded !== null && openedRead;
		setManifest(seeded);
		lastManifest.current = seeded;
		if (!sessionId) {
			abortControllerRef.current?.abort();
			abortControllerRef.current = null;
			setState("idle");
			return;
		}
		const controller = new AbortController();
		abortControllerRef.current = controller;
		setState(seeded ? "ready" : "loading");
		/*
		 * A CACHED BUILD IS ALREADY OWED A FOLLOW (review R1), not only after a
		 * successful refresh. A transient failure of this mount's refresh keeps
		 * the cached building/stale answer, but never reaches `applyManifest`, so
		 * without this activation no timer exists to discover the ready answer.
		 * The same epoch-guarded follow owns the seed and subsequent reads: a
		 * successful refresh shares its timer (or cancels it on ready), while
		 * switch/unmount still releases it through the cleanup below. A ready
		 * seed arms nothing, and the existing backoff and episode ceiling apply.
		 */
		followBuild(epoch);
		void load(epoch, seeded ? (served ? "served" : "refresh") : "initial");
		return () => {
			/*
			 * A read in flight at unmount must not apply its answer or re-arm a
			 * poll episode (review round 1, M1: the cleanup stopped the loop but an
			 * in-flight manifest read resolving after unmount fell through its
			 * guard unchanged and the re-arm started a fresh episode for a
			 * conversation no longer on screen). Bumping the epoch is the latch
			 * every guard in this file already reads — `load`, `warm` and the
			 * poll's callback all stand down on `epoch !== epochRef.current` — so
			 * the same counter the effect installs at mount also releases the
			 * episode at unmount, and a session SWITCH still starts a fresh one
			 * (the next effect run bumps again).
			 */
			epochRef.current += 1;
			controller.abort();
			if (abortControllerRef.current === controller) {
				abortControllerRef.current = null;
			}
			stopPoll();
			stopBuildPoll();
		};
	}, [sessionId, load, stopPoll, stopBuildPoll, followBuild]);

	const building = manifestIsBuilding(manifest);

	return {
		state,
		building,
		/*
		 * An EMPTY answer is the stable empty array, so a `building` answer with no
		 * ticks yet and the next one are the same value to the memoised rail.
		 */
		checkpoints:
			manifest && manifest.checkpoints.length > 0
				? manifest.checkpoints
				: NO_CHECKPOINTS,
		warm,
		refresh,
	};
}
