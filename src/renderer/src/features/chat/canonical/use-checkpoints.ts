import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
	Checkpoint,
	CheckpointManifest,
} from "../../../../../shared/desktop-contract";
import {
	consumeOpenedCheckpointRead,
	loadCheckpointManifest,
	readCachedCheckpointManifest,
	subscribeCheckpointManifest,
} from "./checkpoint-manifest-cache";
import type { Row } from "./transcript-rows";

/**
 * The checkpoint rail's data half: one manifest read per conversation, a
 * build-follow backoff loop when the index answers `building`/`stale`, and
 * filtering to user messages only.
 *
 * ## What it owns
 *
 * - The manifest is read once per conversation and re-read on demand; a cold
 *   or stale index answers `building` in well under a second (the scan runs in
 *   the backend's background), so the hook never waits on a scan and the rail
 *   paints ticks from whatever the last answer held. The read itself is
 *   `checkpoint-manifest-cache.ts`'s — one request per ask, shared with the
 *   conversation's own open-time prefetch, and the memory that seeds the first
 *   render so the ticks ride the first contentful commit.
 * - Only user messages are navigation targets. The rail also gets the original
 *   entries so it can identify the closing response without a second read or
 *   any background naming.
 *
 * ## Degrading without the op
 *
 * The rail is pure decoration over a transcript that works without it: an
 * installed backend that predates `sessions.checkpoints` answers the 404/422
 * it answers for any unknown route, and this hook turns ANY initial load
 * failure into `state: "error"` — which renders nothing — plus ONE warn per
 * failure class per conversation.
 *
 * A failure AFTER a manifest exists keeps painting the last answer rather than
 * blanking a rail the reader is already using.
 *
 * `canonical-transcript.tsx` gives `useActiveCheckpoint` the user-only list
 * and wires the rail's `onJump` to `reveal-record.ts`.
 */

/**
 * THE BUILD FOLLOW (conversation-first-paint): the backoff ladder for re-reading
 * a manifest that answered `building`/`stale`, and the episode's ceiling.
 *
 * Today's core answers `building` (an empty manifest) on the cold first open of
 * any large journal, by design, so the rail can paint immediately. Re-asking on
 * this backoff ladder fills the rail as soon as the scan settles, working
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

/** Whether a manifest carries at least one user-message checkpoint. */
function manifestHasUserCheckpoints(manifest: CheckpointManifest): boolean {
	for (const entry of manifest.checkpoints) {
		if (entry.kind === "user") return true;
	}
	return false;
}

export type CheckpointsState = "idle" | "loading" | "ready" | "error";

export type UseCheckpointsResult = {
	state: CheckpointsState;
	/** The index is being (re)built from a previous answer. */
	building: boolean;
	/** Indexed user messages followed by the resident sends not indexed yet. */
	checkpoints: Checkpoint[];
	/** Same order, including non-navigable completion targets. */
	railEntries: Checkpoint[];
	/** Re-read the manifest now. */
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

type LiveTurn = {
	user: Extract<Row["record"], { kind: "user" }>;
	answer?: Extract<Row["record"], { kind: "assistant" }>;
};

type LiveTail = {
	sessionId: string;
	oldestId: string | null;
	lastId: string | undefined;
	turns: Map<string, LiveTurn>;
};

// Only extend the journal with sends, not an arbitrary resident history window.
// The echo identifies itself even on a pane's first paint. For messages from
// other clients require an append beyond the previous tail, not a cold page,
// prepend or window replacement. Keep admission by id through reconciliation,
// but rebuild from painted rows so a retracted echo disappears immediately.
function liveTail(
	previous: LiveTail | null,
	sessionId: string,
	rows: readonly Row[],
	oldestId: string | null,
): LiveTail {
	const prior = previous?.sessionId === sessionId ? previous : null;
	const turns = new Map<string, LiveTurn>();
	let appending = prior?.oldestId === oldestId && !prior.lastId;
	let current: LiveTurn | undefined;
	for (const { record, closesTurn } of rows) {
		if (record.kind === "user") {
			current = undefined;
			if (
				record.local ||
				record.provisional ||
				// Before the snapshot only the pane's own echoes identify themselves.
				(sessionId &&
					(prior?.turns.has(record.id) ||
						(appending && !record.sourcePrecedes)))
			) {
				current = { user: record };
				turns.set(record.id, current);
			}
		} else if (
			current &&
			!current.user.local &&
			closesTurn &&
			record.kind === "assistant" &&
			record.complete &&
			!record.error &&
			!record.inferredTurnEnd &&
			(record.stopReason === "stop" || record.stopReason === null)
		) {
			// The transcript elects a closing answer; the preview additionally
			// validates its role, integrity and finality. Never cross a steer.
			current.answer = record;
		}
		if (record.id === prior?.lastId && prior.oldestId === oldestId) {
			appending = true;
		}
	}
	// Tools and other structural changes can move the tail without changing a
	// single tick. Keep the rail's memo inputs, including order, in that case.
	let unchanged = prior?.turns.size === turns.size;
	if (prior && unchanged) {
		const before = prior.turns.values();
		for (const turn of turns.values()) {
			const old = before.next().value;
			if (old?.user !== turn.user || old.answer !== turn.answer) {
				unchanged = false;
				break;
			}
		}
	}
	return {
		sessionId,
		oldestId,
		lastId: rows.at(-1)?.record.id,
		turns: prior && unchanged ? prior.turns : turns,
	};
}

// Supplement, never mutate, the shared manifest. The server wins each id and
// ordinal as soon as it catches up, even if its read raced several sends.
function withLiveTurns(
	entries: Checkpoint[],
	turns: ReadonlyMap<string, LiveTurn>,
	undeliveredId: string | undefined,
): Checkpoint[] {
	if (!turns.size) return entries;
	const indexed = new Set(entries.map((entry) => entry.id));
	const tail: Checkpoint[] = [];
	for (const { user, answer } of turns.values()) {
		// A refused send keeps its row for retry. Hide only that local echo,
		// not its admission: a same-id owner row proves delivery even if the
		// failure line has not cleared yet. Indexed rows always win too.
		if (user.local && user.id === undeliveredId) continue;
		const last = tail.at(-1) ?? entries.at(-1);
		if (!indexed.has(user.id)) {
			tail.push({
				kind: "user",
				id: user.id,
				ts: user.ts / 1000,
				text: user.text,
				turn: (last?.turn ?? 0) + 1,
				seq: (last?.seq ?? 0) + 1,
			});
		}
		const opener = tail.at(-1) ?? last;
		if (
			answer &&
			opener?.kind === "user" &&
			opener.id === user.id &&
			!indexed.has(answer.id)
		) {
			tail.push({
				kind: "completion",
				id: answer.id,
				ts: answer.ts / 1000,
				text: answer.text,
				turn: opener.turn,
				seq: opener.seq + 1,
			});
		}
	}
	return tail.length ? entries.concat(tail) : entries;
}

const NO_TURNS: ReadonlyMap<string, LiveTurn> = new Map();

export function useCheckpoints(
	sessionId: string,
	rows?: readonly Row[],
	pureDelta = false,
	oldestId: string | null = null,
	undeliveredId?: string,
): UseCheckpointsResult {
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
	 * releases the previous conversation's episode, the build-follow reset and
	 * the read itself.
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
	/** Warn lines this conversation has already printed, keyed by message. */
	const loggedMessages = useRef(new Set<string>());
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
	 * empty (zero user checkpoints) building answer keeps the PREVIOUS object,
	 * so the follow's re-reads do not re-render the transcript that hosts this
	 * hook (and the rail beneath it) once per rung while there is nothing new to
	 * paint.
	 */
	const applyManifest = useCallback(
		(epoch: number, next: CheckpointManifest) => {
			lastManifest.current = next;
			setManifest((previous) =>
				previous !== null &&
				previous.index.state === next.index.state &&
				manifestIsBuilding(next) &&
				!manifestHasUserCheckpoints(previous) &&
				!manifestHasUserCheckpoints(next)
					? previous
					: next,
			);
			followBuildRef.current(epoch);
		},
		[],
	);

	const logOnce = useCallback((message: string, error: unknown) => {
		if (loggedMessages.current.has(message)) return;
		loggedMessages.current.add(message);
		console.warn(message, error);
	}, []);

	const loadRef = useRef<(epoch: number, mode: LoadMode) => Promise<void>>(
		async () => {},
	);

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
				if (mode === "initial") {
					setManifest(null);
					setState("error");
				}
			} finally {
				if (inFlightEpoch.current === epoch) inFlightEpoch.current = null;
			}
		},
		[applyManifest, logOnce],
	);
	loadRef.current = load;

	const refresh = useCallback(() => {
		if (!sessionRef.current) return;
		void load(epochRef.current, "refresh");
	}, [load]);

	/*
	 * A LATER READ'S ANSWER IS APPLIED TO A PANE THAT IS PAINTING (agent review
	 * round 2, R6's second half): a served memory is a head start, and the read
	 * that follows it — the open's own prefetch on a switch, another surface's
	 * refresh — used to be written to the cache and dropped, so the rail could
	 * show a manifest the journal had outgrown for the whole visit. The
	 * subscription is per conversation and lives for this hook's instance; the
	 * hook's own read also writes, and re-applying the same object is a no-op
	 * React discards.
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
		return subscribeCheckpointManifest(sessionId, (nextManifest) => {
			applyManifest(epochRef.current, nextManifest);
			setState("ready");
		});
	}, [sessionId, applyManifest]);

	useEffect(() => {
		sessionRef.current = sessionId;
		epochRef.current += 1;
		const epoch = epochRef.current;
		inFlightEpoch.current = null;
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
		 * its prefetch got there — is refreshed as before. Every later load (a build
		 * follow, a gesture's `refresh()`) is untouched.
		 *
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
			 * build follow (review round 1, M1). Bumping the epoch is the latch
			 * every guard in this file reads — `load` and `followBuild` both stand
			 * down on `epoch !== epochRef.current` — so the same counter the effect
			 * installs at mount also releases the episode at unmount, and a session
			 * SWITCH still starts a fresh one (the next effect run bumps again).
			 */
			epochRef.current += 1;
			controller.abort();
			if (abortControllerRef.current === controller) {
				abortControllerRef.current = null;
			}
			stopBuildPoll();
		};
	}, [sessionId, load, stopBuildPoll, followBuild]);

	const previousTail = useRef<LiveTail | null>(null);
	const turns = useMemo(() => {
		if (!rows) {
			previousTail.current = null;
			return NO_TURNS;
		}
		const prior = previousTail.current;
		// A prose delta changes neither user membership nor answer settlement.
		if (pureDelta && prior?.sessionId === sessionId) return prior.turns;
		const next = liveTail(prior, sessionId, rows, oldestId);
		previousTail.current = next;
		return next.turns;
	}, [rows, sessionId, pureDelta, oldestId]);
	const available =
		!!sessionId &&
		state !== "error" &&
		(!manifest || manifest.session_id === sessionId) &&
		manifest?.index.state !== "unsupported";
	const building = available && manifestIsBuilding(manifest);
	// Refusal and retry can change without a row delta. Project that one id
	// here, so neither event needs a row walk or a manifest refresh.
	const entries = useMemo(() => {
		if (sessionId && !available) return NO_CHECKPOINTS;
		return withLiveTurns(
			available && manifest ? manifest.checkpoints : NO_CHECKPOINTS,
			turns,
			undeliveredId,
		);
	}, [sessionId, available, manifest, turns, undeliveredId]);

	/*
	 * Filter before handing the navigation list to `useActiveCheckpoint`: the
	 * active id must never settle on a hidden completion row.
	 * Returning `NO_CHECKPOINTS` when empty keeps a stable reference across empty
	 * building answers for the memoised rail.
	 */
	const checkpoints = useMemo(() => {
		if (entries.length === 0) return NO_CHECKPOINTS;
		const userOnly = entries.filter((entry) => entry.kind === "user");
		return userOnly.length > 0 ? userOnly : NO_CHECKPOINTS;
	}, [entries]);

	return {
		state,
		building,
		checkpoints,
		railEntries: checkpoints.length ? entries : NO_CHECKPOINTS,
		refresh,
	};
}
