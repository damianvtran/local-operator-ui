/**
 * The checkpoint manifest this window last saw, per conversation — the memory
 * that lets a conversation's rail be drawn in the SAME commit as its rows.
 *
 * WHY A MEMORY AND NOT JUST THE READ. The rail's ticks are the manifest's
 * (`sessions.checkpoints`), and that read used to start when the transcript
 * mounted — i.e. alongside the history page, so its answer landed 30-94 ms after
 * the first contentful commit on every open (first-paint bench, baseline: rail
 * late on 5/5 cold opens of every shape). Two things close that gap and this
 * module is both of them: the read is started when the CONVERSATION opens rather
 * than when its rows arrive (`use-open-prefetch.ts`), and a manifest this window
 * already has paints immediately while the fresh one is fetched underneath.
 *
 * WHAT A SEEDED MANIFEST MAY COST, and why it is still the better trade. Ticks
 * are placed SEQ-PROPORTIONALLY over the whole journal (`checkpoint-model.ts`),
 * so a conversation that gained a turn since this window last read it gets a
 * tick added — and every tick's position moves by that turn's fraction of the
 * journal, which is sub-pixel on any conversation long enough to have a rail.
 * The rail's own jump resolves an id it cannot reach as "not reachable", which
 * is the state a deleted or compacted anchor already reaches. The old behaviour
 * was the rail's entire chrome appearing one round trip after the rows, on every
 * open; this replaces that with ticks that are right for everything this window
 * has seen.
 *
 * WHO STARTS THE READ, AND WHAT IS STILL A RACE. `use-open-prefetch.ts` starts
 * it when the conversation opens (the pane's own effect, beside the settings
 * prefetch), and the transcript's mount joins it through `inFlight` — so the
 * common case is ONE request for one open. The two effects order by tree
 * position, though, so on a cold open the transcript's mount can reach this
 * module first and start the read itself; that is the residual one-frame-late
 * rail QA round 1 recorded (5/18 cold opens, worst +127.6 ms on S3), and it is
 * the class of thing a CLICK-time warm would remove, because the click precedes
 * both. Recorded rather than wired: a store-layer call is the next step if that
 * race matters, and the read is deduped through `inFlight` either way.
 *
 * AND A SETTLED READ IS NOT RE-READ (QA round 1, Q-2). Before this, a prefetch
 * that answered *before* the mount left the mount's own ask to start a SECOND
 * request for a fact this window had read milliseconds earlier — measured at 2
 * reads on 29/36 opens against base's 1. `consumeOpenedCheckpointRead` is what
 * lets the hook tell "the open already answered this" from "this is an older
 * memory worth verifying", and it answers with the identity of the read rather
 * than its age (see the set's own note, and agent review round 2's R6).
 *
 * THE BOUND IS BY CONVERSATION, not by bytes: a manifest is a few hundred ticks
 * of small records (measured at ~116 KB on the operator's largest journal, which
 * is the whole payload of the endpoint, not one tick), so the cap exists to stop
 * a long browsing session accumulating one entry per conversation visited rather
 * than to police a heavy single conversation. Eviction is by WRITE order, which
 * is what a Map's insertion order gives for free: a read does not reorder, so the
 * one thing this cache must not do — run a mutation while a component's first
 * render is between two reads of it — cannot happen.
 */
import { desktopResult } from "@shared/api/local-operator/desktop-api";
import type { CheckpointManifest } from "../../../../../shared/desktop-contract";

/**
 * Conversations kept, most-recently-read last. Eight is the rail's own reach in
 * practice — the reader's last few conversations, which is what "switch away and
 * back" means — and it costs a few hundred kilobytes at the endpoint's measured
 * size rather than a per-session budget nobody can reason about.
 */
export const CHECKPOINT_MANIFEST_CACHE_SESSIONS = 8;

const manifests = new Map<string, CheckpointManifest>();
/** Reads in flight, with ref-counted abort so sibling waiters keep sharing one HTTP request. */
type InFlightManifest = {
	promise: Promise<CheckpointManifest>;
	controller: AbortController;
	waiters: number;
	unbounded: boolean;
};
const inFlight = new Map<string, InFlightManifest>();
/**
 * Conversations whose manifest was read by THIS WINDOW'S OPEN PATH, awaiting the
 * pane's first ask.
 *
 * A CLOCK WAS THE FIRST SHAPE OF THIS AND IT WAS WRONG (agent review round 2,
 * R6): "read within the last two seconds" is not "read by this open", so a
 * switch that mounted inside that window served a memory that could predate a
 * checkpoint this very journal had gained — and the fresh read the pane's
 * prefetch then made was written to the cache but never applied to the hook, so
 * the rail painted the older tick set for the whole visit. What the serve needs
 * is the identity of the read, not its age: this set holds exactly the
 * conversations a read started by `warmCheckpointManifest` (the open path) has
 * answered for, and the pane's first ask consumes it.
 */
const openedReads = new Set<string>();

/** The manifest this window holds for a conversation, or null. */
export function readCachedCheckpointManifest(
	sessionId: string,
): CheckpointManifest | null {
	return manifests.get(sessionId) ?? null;
}

/**
 * The OPEN path's read: the pane calls this when a conversation opens, and the
 * manifest it answers with is the one the pane's own first ask may serve from
 * rather than re-reading (QA round 1's Q-2, without round 2's R6 hole).
 *
 * The marker is written when the READ SETTLES, so a pane that asks while it is
 * still in flight joins it through `inFlight` (one request, unchanged) and a
 * pane that asks before the prefetch has even started reads for itself — which
 * is the honest answer, because in that order nothing has been read for it yet.
 */
export function warmCheckpointManifest(
	sessionId: string,
	options?: { signal?: AbortSignal },
): Promise<CheckpointManifest> {
	const started = !inFlight.has(sessionId);
	const load = loadCheckpointManifest(sessionId, options);
	if (!started) return load;
	return load.then((manifest) => {
		openedReads.add(sessionId);
		return manifest;
	});
}

/**
 * Conversations whose manifest a surface is currently PAINTING, so a later read's
 * answer can be applied to it.
 *
 * WHY THIS EXISTS (agent review round 2, R6, its second half). A pane that served
 * from a memory — this open's own, or a previous one's — used to keep that tick
 * set for the whole visit: the read that followed (the pane's prefetch, a poll)
 * was written to the cache and then dropped on the floor, so the rail could paint
 * a manifest the journal had already outgrown. Serving is only honest while the
 * served set is CORRECTABLE, and this is that correction: one notification per
 * successful read, to whatever is painting that conversation.
 */
const listeners = new Map<
	string,
	Set<(manifest: CheckpointManifest) => void>
>();

/**
 * Watch a conversation's manifest: `listener` is called with every manifest this
 * window reads for it, after the read settles. Returns the unsubscribe.
 */
export function subscribeCheckpointManifest(
	sessionId: string,
	listener: (manifest: CheckpointManifest) => void,
): () => void {
	let set = listeners.get(sessionId);
	if (set === undefined) {
		set = new Set();
		listeners.set(sessionId, set);
	}
	set.add(listener);
	return () => {
		set.delete(listener);
		if (set.size === 0) listeners.delete(sessionId);
	};
}

/**
 * Claim this conversation's open-read marker for the pane's first ask.
 * Consume-once: a marker is one open's answer, not a licence for every later
 * load to skip the authority.
 */
export function consumeOpenedCheckpointRead(sessionId: string): boolean {
	return openedReads.delete(sessionId);
}

/**
 * Read a conversation's manifest, sharing one request between every caller that
 * asks while it is in flight.
 *
 * A FAILURE IS NOT CACHED and is not swallowed: the promise rejects so the hook
 * that owns the reader-facing consequences (one warn per failure class per
 * conversation, and the fallback text its own doc describes) can do its job,
 * while a prefetch catches it and drops it. Nothing here fetches twice for one
 * ask — that is the whole reason the in-flight map exists, because the prefetch
 * and the transcript's mount are two callers a few milliseconds apart.
 */
export function loadCheckpointManifest(
	sessionId: string,
	options?: { signal?: AbortSignal },
): Promise<CheckpointManifest> {
	const signal = options?.signal;
	const attachSignal = (entry: InFlightManifest): void => {
		if (!signal) {
			entry.unbounded = true;
			return;
		}
		if (signal.aborted) {
			if (!entry.unbounded && entry.waiters === 0) entry.controller.abort();
			return;
		}
		entry.waiters += 1;
		const onAbort = () => {
			entry.waiters = Math.max(0, entry.waiters - 1);
			if (!entry.unbounded && entry.waiters === 0) {
				entry.controller.abort();
			}
		};
		signal.addEventListener("abort", onAbort, { once: true });
		entry.promise.then(
			() => signal.removeEventListener("abort", onAbort),
			() => signal.removeEventListener("abort", onAbort),
		);
	};
	const pending = inFlight.get(sessionId);
	if (pending) {
		attachSignal(pending);
		return pending.promise;
	}
	const controller = new AbortController();
	const entry: InFlightManifest = {
		promise: null as unknown as Promise<CheckpointManifest>,
		controller,
		waiters: 0,
		unbounded: false,
	};
	const load = desktopResult<CheckpointManifest>(
		{
			op: "sessions.checkpoints",
			sessionId,
		},
		signal ? { signal: controller.signal } : undefined,
	)
		.then((manifest) => {
			manifests.delete(sessionId);
			manifests.set(sessionId, manifest);
			for (const listener of listeners.get(sessionId) ?? []) {
				listener(manifest);
			}
			while (manifests.size > CHECKPOINT_MANIFEST_CACHE_SESSIONS) {
				const oldest = manifests.keys().next();
				if (oldest.done) break;
				manifests.delete(oldest.value);
			}
			return manifest;
		})
		.finally(() => {
			if (inFlight.get(sessionId) === entry) inFlight.delete(sessionId);
		});
	entry.promise = load;
	inFlight.set(sessionId, entry);
	attachSignal(entry);
	return load;
}

/** Drop every cached manifest; the next read starts from nothing. */
export function __resetCheckpointManifestCache(): void {
	for (const entry of inFlight.values()) entry.controller.abort();
	manifests.clear();
	inFlight.clear();
	openedReads.clear();
}
