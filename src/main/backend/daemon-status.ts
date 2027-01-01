/**
 * The daemon connection's state machine: what "down" is allowed to mean.
 *
 * The app used to have exactly one reaction to one failed probe - restart the
 * backend - on a 30 s tick, for a daemon that might have been mid-restart,
 * busy, or serving someone else's turn. Combined with the fact that a gated
 * route's `401`/`403`/`503` was read as "server down", that is most of "the UI
 * keeps telling me my server is down when it is running".
 *
 * The rules here (design §5) are the replacement, and each one exists to remove
 * a way of being wrong:
 *
 * - `/health` with a matching `instance_id` is the ONLY liveness signal;
 * - three consecutive identity-failing probes are needed before the state is
 *   `detached` - one 2 s timeout is not evidence that a server is gone;
 * - a probe that did not ANSWER is weaker evidence still, and is counted
 *   separately (`UNANSWERED_BEFORE_DETACHED`): a busy daemon misses a 2 s
 *   budget while it serves every real request, and reading that as absence is
 *   the mechanism behind "the app says my server is offline while my server
 *   answers the TUI";
 * - a REAL answer wins over a probe's silence: while this app's own desktop
 *   requests are still succeeding (`recordTransportSuccess`), no miss - not
 *   even `UNANSWERED_BEFORE_DETACHED` of them - may move the connection to
 *   `detached`, because the transport and the probe demonstrably disagree and
 *   the transport is the one carrying the user's data;
 * - that rule is about SILENCE, and it is bounded on both sides. An answer that
 *   was not ADMITTED (`recordTransportAnswer`: a `401`/`403`, a shut plane's
 *   `503`, or the one op the plane serves without admitting anyone) is liveness
 *   evidence and never attachment evidence, so it may not clear the
 *   identity-failure count; and a probe that ANSWERED with a contradiction
 *   (`contradicted`: a different pid, a non-daemon, or a different instance id
 *   from a DIFFERENT process) is evidence about THIS app's pairing rather than
 *   about the daemon's liveness, so other answered traffic must not excuse it
 *   either. Measured 2026-09-18: a `lop` build swap replaced the daemon under
 *   the app, the successor refused every desktop call (`503`; its plane was
 *   shut) while answering `/health` and the public capability op, those answers
 *   cleared the count on every pass, and the app sat `attached` to a pid that was
 *   gone - never re-discovering, never re-claiming - while it told the operator
 *   it was "not paired with the running Local Operator server" until the app
 *   itself was restarted;
 * - a changed `instance_id` from the SAME pid is a RELOAD of the process, not a
 *   replacement of it (`reanchored`), and it stays attached and paired: an
 *   identity is minted per PROCESS, and `execve` - which is how `lop-update`
 *   moves a serving daemon - cannot hand one pid to a second live process. See
 *   the observation's own note, and `backend-service.ts::probeAttachedDaemon`
 *   for the proof the app holds that the pid is its own child;
 * - a daemon whose pid is gone is `detached` immediately, because that IS
 *   evidence;
 * - a daemon whose pid is ALIVE but whose published heartbeat stopped is
 *   `wedged`: discovery refuses to attach to it and refuses to spawn over it,
 *   and neither of those facts is "your server is offline";
 * - a capability refusal is recorded BESIDE the state and never moves it;
 * - an announced build change is recorded in the detail and moves nothing: the
 *   daemon keeps serving, and detaching over it would kill live work;
 * - `degraded` never restarts anything, and `detached` always re-discovers
 *   before anything is started, so a slow daemon is never replaced by a second
 *   one;
 * - an EXTERNAL daemon is never restarted or replaced at all - if it is gone,
 *   the app says so and offers to start one.
 *
 * Every observation and transition here has a producer in `backend-service.ts`
 * (the watchdog, the discovery branches, the claim handshake) - `heartbeat-stale`
 * from discovery's `wedged` records and `markReplaced` from the ephemeral-port
 * replacement, which are the two the first round found unproduced.
 * `mayManageDaemon()` is the one predicate with no caller yet: it answers "may
 * this app stop the daemon it is talking to", which is `owned`, and it is kept
 * as the read-side of that invariant rather than inlined wherever a caller
 * would otherwise test the flag directly.
 *
 * The owner axis (`owned` = the child this app spawned, `external` =
 * discovered) is orthogonal to the state and is carried as a flag, because
 * every rule above is different for the two.
 *
 * Electron-free like `discovery.ts`, so the state machine can be exercised
 * directly by the node-runner tests.
 */

import type {
	DaemonConnectionState,
	DaemonStatusSnapshot,
} from "../../shared/backend-status";
import {
	DAEMON_PAIRED,
	DAEMON_UNPAIRED,
	type DaemonPairing,
} from "../../shared/backend-status";
import type { UnreachableCause } from "./discovery";

/** Consecutive identity-failing probes before `detached` (design §5). */
export const DEGRADED_AFTER_FAILURES = 3;

/**
 * Consecutive UNANSWERED probes before `detached`.
 *
 * Deliberately far higher than `DEGRADED_AFTER_FAILURES`, and for a different
 * reason: a failed probe HAD an answer, so it is evidence about the connection
 * (a stranger on the port, a non-daemon, a refused socket). A probe that ran out
 * its budget had no answer at all, and CPython serving one long turn - the
 * operator's ordinary condition, not an exotic one - is enough to miss several
 * in a row while every other request succeeds. Nine misses at the 10 s cadence
 * is 90 s of continuous silence, which no healthy daemon produces and which
 * still recovers a genuinely stopped one well inside the `DETACHED_AFTER_MS`
 * report window.
 */
export const UNANSWERED_BEFORE_DETACHED = 9;

/**
 * Bounded grace after an update window closes as complete before isolated missed
 * probes (`unanswered`, or `failed` below `DEGRADED_AFTER_FAILURES`) paint
 * `state = "degraded"` (`chatStatusDisplay` row 3). Route warm-up and a few-slow
 * probe right after the fence lifts otherwise flash a yellow "answering slowly"
 * strip between the closing update row and healthy. Misses still increment their
 * counters: `DEGRADED_AFTER_FAILURES` and `UNANSWERED_BEFORE_DETACHED` still detach
 * inside grace, `pid-dead` still detaches at once, and normal F-1 thresholds resume
 * unmodified once this 15 s window elapses (or on the next detach/attach/window).
 */
export const UPDATE_COMPLETION_GRACE_MS = 15_000;

/**
 * How long a successful desktop request keeps a probe's silence from counting.
 *
 * Three probe intervals: long enough that one answered read covers the misses
 * around it, short enough that a daemon which really did stop stops being
 * excused within the same minute a user would notice.
 */
export const TRANSPORT_EVIDENCE_MS = 30_000;

/** Probe cadence once attached. */
export const PROBE_INTERVAL_MS = 10_000;

/** Probe budget: a daemon that cannot answer in 2 s has not answered. */
export const PROBE_TIMEOUT_MS = 2_000;

/**
 * How many SAMPLES one folded observation spends before it may call a daemon
 * silent, and the budgets of the retries.
 *
 * WHY ONE SAMPLE WAS NOT ENOUGH, measured on the operator's machine 2026-11-08:
 * `/health` costs the daemon ~1.3 ms of its own time to serve, and yet this app's
 * per-tick sample of it reached a 3982 ms MAXIMUM over the same evening while the
 * host was swapping 12.3 GB of 13.3 GB at load 132. The daemon's timestamped
 * access log for that day (8,765 access lines, 19 detach events) contains NO
 * `/health` completion inside any pre-detach window: it served nothing for 25-1021
 * s before every one of those detaches. So the app was not wrong that no answer
 * arrived inside its budget - a host this starved takes seconds to reach a request
 * it has already ACCEPTED, which is the shape that writes a `200` after the
 * client's budget expired. A single 2 s sample therefore folds an ordinary stall
 * as silence, and the banner it paints ("Can't reach the Local Operator server")
 * was drawn six times in one evening over a daemon the operator was chatting
 * through.
 *
 * THE SHAPE IS DELIBERATE: attempt 1 keeps the ordinary budget, so a healthy
 * daemon costs exactly what it cost before; attempts 2 and 3 sit INSIDE the same
 * stall rather than after it, so a stall of ~4 s is answered by attempt 2 at its
 * own tail.
 *
 * WHAT IT COSTS, AND THE BOUND IT DOES NOT MEET. The window one observation spans
 * is `2 + 0.15 + 2.5 + 0.15 + 2.5 = 7.3 s`, which is shorter than
 * `PROBE_INTERVAL_MS` but does NOT keep a TICK inside it: a tick that moves the
 * state spends this observation, then runs `recoverFromDetachment`, whose own
 * observation spends up to another 7.3 s - ~14.6 s of work against a 10 s
 * interval - and `setInterval` does not serialise its callback. So the tick
 * itself refuses to overlap (`backend-service.ts::checkBackendHealth`), because
 * two overlapping ticks sample one physical stall twice and count it twice.
 *
 * WHAT IS RETRIED, and what is not: the CAUSE decides, and
 * `discovery.ts::classifyUnreachable` is the arbiter. A budget that expired
 * (`timeout`), a name that did not resolve (`unresolved` - `EAI_AGAIN` is the
 * transient one) and anything the classifier cannot name (`other` - a
 * `ECONNRESET`, an unknown throw) all get the remaining samples: the classifier
 * files those WITH the timeouts precisely because they are transients, and they
 * are the shapes this change exists for. A REFUSED socket is not retried:
 * `ECONNREFUSED` is EVIDENCE (nothing is accepting on the port) rather than a
 * budget that expired, and the three-miss fast path out of it is what reports a
 * genuinely gone daemon promptly - re-asking a refusal would turn that prompt
 * report into a retry storm.
 */
export const PROBE_ATTEMPTS = 3;

/** Budget of every attempt after the first, which keeps `PROBE_TIMEOUT_MS`. */
export const PROBE_RETRY_TIMEOUT_MS = 2_500;

/**
 * Gap between attempts.
 *
 * Short on purpose: the retry's subject is the SAME stall the first attempt hit,
 * and a longer gap only pushes the retry past that stall's end while widening the
 * observation's worst case.
 *
 * THE GAP IS NOT WHAT MAKES THE RETRY A SECOND REQUEST, and the earlier
 * justification here said otherwise: undici opens a NEW connection for the retry
 * after an abort (measured 2026-11-08 on this machine, local ports 64077 -> 64085),
 * so a retry is a fresh request even with no gap at all. What the gap buys is one
 * turn of the loop between two back-to-back failures, so three samples cannot
 * become one busy retry loop against a daemon that is already starved.
 */
export const PROBE_RETRY_GAP_MS = 150;

/**
 * How long a `detached` connection is reported as "reconnecting" before the
 * status escalates to "the daemon stopped" - the point at which the honest
 * thing to tell the user is that it is gone, not that we are still trying.
 */
export const DETACHED_AFTER_MS = 90_000;

/** First re-discovery delay after detaching, doubling to a ceiling. */
export const REATTACH_BACKOFF_MS = 30_000;
export const REATTACH_BACKOFF_CEILING_MS = 300_000;

/**
 * THE SERVER-UPDATE WINDOW: how long after the daemon last answered with its
 * reload admission fence (`isServeReloadFence`) this app still reports "the
 * server is updating" instead of a failure.
 *
 * WHY A WINDOW AND NOT JUST THE FENCE ANSWER. `lop update` / `lop-update` asks
 * every stale `lop serve` to reload in place (SIGUSR1, local-operator
 * `server/reload.py`). The fence answers only while the old image drains and
 * smoke-checks; after the `execve` new connections queue in the kept listener
 * until the successor boots (a probe reads that as "unanswered"), and a CLAIMED
 * daemon then answers a real plane-closed 503 until this app re-claims it
 * (≈ 3 probes × `PROBE_INTERVAL_MS`). Each of those tails would otherwise flip
 * the surfaces to an error a few seconds before everything comes back.
 *
 * MEASURED (2026-11-09, n = 11): a real isolated `lop serve` (installed
 * 0.101.37 ↔ 0.101.38 generations, scratch HOME, CMUX_* stripped, synthetic
 * port), SIGUSR1, polling `/v1/desktop/sessions` every 50 ms: fence first seen
 * → first non-fence answer from the successor was median 3.43 s, min 3.07 s,
 * max 5.06 s (idle daemon). QA's independent rerun on a LOADED machine (load
 * average 65-100, n = 4) measured SIGUSR1 → successor's first answer at 8.7,
 * 10.0, 11.5 and 8.7 s - slower, and still far inside one 60 s extension.
 * The backend's own worst honest budget for the fence
 * is ≈ 32 s (`DRAIN_BUDGET_S` 10 + `SMOKE_TIMEOUT_S` 10 + drain 10 + ~2 s,
 * reload.py), inside its caller's 45 s `services.RELOAD_WAIT_S`; the claimed
 * re-claim tail adds ≈ 30 s after the last fence answer.
 *
 * So: each fence answer extends the window to 60 s from THAT answer (above the
 * measured 5.06 s boot gap plus the ≈ 30 s re-claim tail), and the window can
 * never outlive {@link SERVER_UPDATING_CAP_MS} from its first sighting. Only a
 * positive fence answer ever opens it - silence never does - so an outage that
 * is not an update is reported exactly as before.
 */
export const SERVER_UPDATING_EXTEND_MS = 60_000;

/**
 * The hard ceiling on one server-update window, from its first fence answer.
 *
 * 120 s covers the backend's worst honest fence (≈ 32 s) plus the measured boot
 * gap (max 5.06 s) plus the claimed re-claim tail (≈ 30 s), with headroom for
 * a second reload landing during the first (`lop update` run twice; the
 * backend refuses a second reload within its own cool-down, reload.py). Past
 * it every surface reverts to today's real error copy, so a daemon wedged with
 * its fence shut is still reported as broken - bounded, never masked forever.
 */
export const SERVER_UPDATING_CAP_MS = 120_000;

/** What one probe observed. */
export type ProbeObservation =
	| { kind: "identified" }
	/**
	 * The daemon answering is this app's own process, wearing a new identity: a
	 * reload that did NOT contradict the attachment.
	 *
	 * TWO producers, one observation:
	 *
	 *  - IN-PLACE RELOAD: the SAME process answered with a new `instance_id`.
	 *    A daemon that moves itself onto a newer build does it with `os.execve`
	 *    (`local_operator/server/reload.py`), which keeps the pid, the listener fd,
	 *    the working directory and the environment, and re-runs the ASGI lifespan -
	 *    where `instance_id` is MINTED AGAIN (`server/app.py`), and the serve record
	 *    is republished under the new one. So the app sees an answer that names a
	 *    different `instance_id` from a process that never went away.
	 *  - READY-SUCCESSOR HANDOFF: the child this app spawned exited 0 after handing
	 *    its listener over SCM_RIGHTS (local-operator #6219/#6250,
	 *    `LOCAL_OPERATOR_RELOAD_ALLOW_PID_CHANGE=1`), and the successor that now
	 *    answers is the process that record names in `handoff_from_pid`. The pid
	 *    changes here, so the proof is the successor's serve record + `/health`
	 *    identity rather than the child handle (`BackendServiceManager`'s owned
	 *    successor re-anchor); `owned` stays true and pairing is left to
	 *    `recordTransportSuccess`.
	 *
	 * WHY THIS IS NOT `contradicted` (the app-side half of the defect):
	 * `contradicted` means "the process this app holds a credential for is no
	 * longer the process at this address", and a reload is the one shape where
	 * that sentence is false in every clause. Measured 2026-09-20 on the
	 * operator's machine: `lop-update` moved the daemon this app had spawned from
	 * v0.61.1 to v0.61.4 in place twice, the app read the new `instance_id` as a
	 * successor and published the "server was replaced" banner over a connection
	 * that was still authenticated and still streaming (a live transcript was on
	 * screen while the band said it was unpaired), and because the daemon was the
	 * app's OWN child, recovery could not run either - `recoverFromDetachment`
	 * returns at the owned-child guard - so the band's Retry was inert and only an
	 * app restart cleared it.
	 *
	 * WHY THE DAEMON MUST NOT CHANGE and the identity change stays: `lop services`
	 * confirms a reload LANDED by looking for the new `instance_id` under the same
	 * pid (`services.py`: "instance_id is the proof and the version is not: it is
	 * minted once per process"), so re-minting is the daemon's own contract for
	 * this event. The premise was the app's, and this is the app's correction.
	 */
	| { kind: "reanchored"; identity: DaemonIdentity; detail: string }
	| { kind: "heartbeat-stale"; detail: string }
	| {
			/**
			 * A daemon is serving the address this app is configured for, and this app
			 * is not attaching to it. Distinct from `heartbeat-stale` because the
			 * REASON differs (no key, a key that was refused, an install without the
			 * claim route) - and because "a server is running, we did not attach" is
			 * the honest sentence for all of them, which is what the copy needs.
			 */
			kind: "unattachable";
			detail: string;
	  }
	| { kind: "capability"; status: number; detail: string }
	| { kind: "build-announced"; detail: string }
	| { kind: "failed"; detail: string }
	/**
	 * The probe ANSWERED, and what it named is not the daemon this app attached
	 * to: a different `instance_id`, a different pid, or an address now held by
	 * something that is not a Local Operator daemon.
	 *
	 * Its own kind rather than another `failed`, because the two are evidence
	 * about different things and only one of them may be overruled by this app's
	 * own traffic. `failed` covers a socket that refused and a status this path
	 * will not read: an absence of evidence, which an answered request
	 * legitimately outranks. A contradiction IS evidence, and it is evidence
	 * about the ATTACHMENT - the process this app holds a credential for is no
	 * longer the process at this address - which is the one condition that needs
	 * re-discovery and a fresh claim rather than patience.
	 */
	| {
			kind: "contradicted";
			detail: string;
			/**
			 * The pid that answered `/health`, when `/health` identified one.
			 *
			 * Inside an open server-update window this separates an in-place reload
			 * (SAME pid minting a new `instance_id` before its plane admits us) from a
			 * different process replacing a dead daemon. Absent for non-daemon answers
			 * and legacy callers, which keep full contradiction semantics.
			 */
			pid?: number;
			/**
			 * The `instance_id` `/health` answered with, when identified. Lets an
			 * admitted desktop answer tell a re-anchored attachment apart from one
			 * still naming the pre-reload instance (`recordTransportSuccess`).
			 */
			instanceId?: string;
	  }
	| {
			/** The probe ran out of budget with no answer at all. */
			kind: "unanswered";
			cause: UnreachableCause;
			detail: string;
	  }
	| { kind: "pid-dead"; detail?: string }
	| { kind: "no-candidate"; detail: string };

export interface DaemonIdentity {
	url: string;
	instanceId: string;
	pid: number;
	version: string;
	prefix: string;
	installKind: string;
}

export class DaemonStateMachine {
	private state: DaemonConnectionState = "connecting";
	private owned = false;
	private identity: DaemonIdentity | null = null;
	/** Latest `instance_id` seen from `/health`; compared to `identity` on close. */
	private answeringInstanceId: string | null = null;
	/** Clock stamp when an open window last closed on an admitted answer. */
	private lastUpdateLandedAt: number | null = null;
	private failures = 0;
	private capabilityStatus: number | null = null;
	/**
	 * Whether this app is paired with the daemon it can see, and why not when it
	 * is not. ONE field rather than the pair it used to be (`desktopAvailable`,
	 * written `true` at three sites and `false` at none): the value and its cause
	 * are one fact, and a producer that can only set half of it is how the app
	 * went on claiming a pairing a successor had already destroyed.
	 */
	private pairing: DaemonPairing = DAEMON_UNPAIRED;
	private detail = "Looking for a Local Operator daemon.";
	private updatedAt: number;
	private detachedSince: number | null = null;
	private backoffMs = REATTACH_BACKOFF_MS;
	/** Consecutive probes that ran out of budget with no answer at all. */
	private unanswered = 0;
	/** When a desktop request was last answered, or null. */
	private lastTransportAt: number | null = null;
	/**
	 * The open server-update window (see {@link SERVER_UPDATING_EXTEND_MS}):
	 * when its first fence answer arrived, and when it lapses unless another
	 * fence answer extends it. Both null when no update is in progress.
	 */
	private updatingSince: number | null = null;
	private updatingUntil: number | null = null;
	/**
	 * Cap anchor of the current EPISODE, separate from window visibility stamps.
	 * Retired only with the episode (verified admitted close, non-window attach,
	 * detach/pid-dead, or proven healthy recovery outside the window) - never by
	 * lapse/cap expiry, so straggler fences never buy a fresh 120 s budget.
	 */
	private episodeCapAnchorAt: number | null = null;
	/** Monotonic count of fence sightings; a request's dispatch stamp compares to it. */
	private fenceSeq = 0;
	private lastFenceAnswerAt: number | null = null;

	constructor(private readonly now: () => number = Date.now) {
		this.updatedAt = now();
	}

	/**
	 * This machine's clock, for a caller that logs a duration it measured AGAINST
	 * the state it folded here.
	 *
	 * WHY an accessor rather than `Date.now()` at the caller: `now` is injectable,
	 * so a reader comparing a logged age with a stamp this class wrote would be
	 * comparing two clocks the moment one of them is pinned (review round 1, N4).
	 * Production passes nothing and both are `Date.now()`.
	 */
	nowMs(): number {
		return this.now();
	}

	/** Adopt a validated daemon (`owned` says whether this app spawned it). */
	attach(identity: DaemonIdentity, options: { owned: boolean }): void {
		this.identity = identity;
		this.answeringInstanceId = identity.instanceId;
		this.lastUpdateLandedAt = null;
		this.owned = options.owned;
		this.failures = 0;
		this.unanswered = 0;
		this.detachedSince = null;
		this.backoffMs = REATTACH_BACKOFF_MS;
		/*
		 * A re-claim during an open update proves the claim handshake ran, not that
		 * the reloaded plane is already serving admitted `/v1/desktop/` reads - keep
		 * the window open until `recordTransportSuccess` proves admission, and only
		 * close here outside an open window (which also retires a lapsed/capped
		 * episode stamp so a later fence can open a genuinely new episode).
		 */
		if (this.isServerUpdating()) {
			this.extendServerUpdating();
		} else {
			this.clearServerUpdating();
		}
		this.state = "attached";
		this.detail = `Connected to the daemon on ${identity.url} (pid ${identity.pid}, v${identity.version}).`;
		/*
		 * PAIRED, and reset here rather than at each caller.
		 *
		 * Every path that reaches `attach` has just proved the app may drive this
		 * daemon - a claim the daemon accepted, a bearer `probeCandidate` accepted, a
		 * token this app spawned the child with, or the deprecated adoption path's own
		 * `authenticatesAgainstBackend` - so the pairing is the one fact `attach`
		 * asserts, and NOT resetting it is the second half of the defect this type
		 * replaces: a pairing broken by a `lop` build swap stayed reported as good
		 * because nothing on the way back in cleared it.
		 */
		this.pairing = DAEMON_PAIRED;
		this.updatedAt = this.now();
	}

	/** This app started a successor for a daemon it owns. */
	markReplaced(identity: DaemonIdentity): void {
		this.attach(identity, { owned: true });
		this.state = "replaced";
		this.detail = `Started a replacement daemon on ${identity.url} (pid ${identity.pid}).`;
		this.updatedAt = this.now();
	}

	/**
	 * Record this app's PAIRING with the daemon, cause and all.
	 *
	 * The replacement for `setDesktopAvailable(boolean)`, which could only ever be
	 * called with `true` in practice and therefore could not report the one thing
	 * the renderer needed: which fact made the app unusable (design § 1.4, § 5.2).
	 */
	setPairing(pairing: DaemonPairing): void {
		this.pairing = pairing;
		this.updatedAt = this.now();
	}

	/**
	 * Fold one probe's observation into the state.
	 *
	 * The capability and retiring branches are the load-bearing ones: both
	 * answer with a status an HTTP client would call an error, and both mean the
	 * daemon is alive and talking.
	 */
	observe(observation: ProbeObservation): DaemonConnectionState {
		/*
		 * A MISSED PROBE INSIDE A SERVER-UPDATE WINDOW IS THE UPDATE, NOT AN OUTAGE.
		 * After the reload's `execve` the listener is kept but nothing accepts until
		 * the successor boots, so `/health` goes unanswered for a few seconds
		 * (measured max 5.06 s, see `SERVER_UPDATING_EXTEND_MS`). Counting those
		 * toward `degraded`/`detached` is what would put "disconnected" on screen in
		 * the middle of an update that is about to land. They are not counted while
		 * the window is open; the window is bounded, so a daemon that never comes
		 * back still reaches `detached` once it lapses. `pid-dead` and a
		 * different-process / non-daemon `contradicted` keep their normal meaning;
		 * only a SAME-pid `contradicted` (carrying `pid`) is held off
		 * `degraded`/`detached` by the window, because an in-place reload mints a
		 * new `instance_id` under the live pid before pairing is re-proved.
		 */
		if (
			(observation.kind === "unanswered" || observation.kind === "failed") &&
			this.isServerUpdating()
		) {
			this.updatedAt = this.now();
			return this.state;
		}
		switch (observation.kind) {
			case "identified":
				/*
				 * NOT proof an update landed, so the server-update window is left alone
				 * (review round 1, M1 / QA Q1). The reload fence exempts `/health`
				 * (`reload.py`: the middleware passes `/health` through), so while the OLD
				 * image drains behind its fence every probe answers with the same pid AND
				 * the same `instance_id` - i.e. `identified`. Clearing here closed the
				 * window on every 10 s tick, the next fence answer re-opened it with a
				 * fresh `updatingSince`, and the 120 s cap never applied: a daemon wedged
				 * behind its fence read "updating" forever. A landed reload shows up as
				 * `reanchored` (new instance id), an admitted answer, or a re-claim.
				 */
				this.failures = 0;
				this.unanswered = 0;
				this.capabilityStatus = null;
				this.detachedSince = null;
				this.backoffMs = REATTACH_BACKOFF_MS;
				this.state = "attached";
				this.detail = this.identity
					? `Connected to the daemon on ${this.identity.url} (pid ${this.identity.pid}, v${this.identity.version}).`
					: "Connected to the Local Operator daemon.";
				this.answeringInstanceId = this.identity?.instanceId ?? null;
				break;
			case "reanchored":
				/*
				 * Adopt the answering identity and carry on: nothing about the connection
				 * was lost, so nothing about the connection is reset - the counters and
				 * any detach state are cleared exactly as a fresh `identified` clears them.
				 *
				 * `owned` AND `pairing` ARE LEFT ALONE, deliberately. Ownership is a fact
				 * about who spawned the process, which a reload cannot change, and the
				 * pairing is asserted by the PROBE SITE that established it (the same live
				 * process answered, and its plane is governed by the token this app
				 * spawned it with - see `backend-service.ts::probeAttachedDaemon`). That
				 * last half rests on a DAEMON-SIDE invariant this app cannot observe: the
				 * reload path, `local_operator/server/reload.py`, re-execs with
				 * `dict(os.environ)` and so preserves `LOCAL_OPERATOR_DESKTOP_TOKEN`. A
				 * reload that rebuilt its environment would make this arm adopt an identity
				 * on a plane this app is no longer admitted to, which is why the dependency
				 * is named at the site that relies on it.
				 * Calling `attach()` here would make this arm a SECOND producer of
				 * `DAEMON_PAIRED`, on evidence - "a reload happened" - that does not by
				 * itself prove a credential is admitted.
				 */
				this.identity = observation.identity;
				this.answeringInstanceId = observation.identity.instanceId;
				/*
				 * Same pid, new instance id: the new image is answering `/health`, which
				 * runs BEFORE its desktop plane is guaranteed to admit requests (and on
				 * a claimed plane, before re-claim). Keep the window open until an
				 * admitted desktop answer (`recordTransportSuccess`) closes it; adopting
				 * the identity here still keeps later `/health` probes on the new
				 * `instance_id` `identified` rather than `contradicted`.
				 */
				if (this.isServerUpdating()) {
					this.extendServerUpdating();
				} else {
					this.clearServerUpdating();
				}
				this.failures = 0;
				this.unanswered = 0;
				this.capabilityStatus = null;
				this.detachedSince = null;
				this.backoffMs = REATTACH_BACKOFF_MS;
				this.state = "attached";
				this.detail = observation.detail;
				break;
			case "capability":
				// A gated route refused us. The daemon is up; this app simply may
				// not use that control. State and failure count are untouched on
				// purpose - that is the whole point of the branch.
				this.capabilityStatus = observation.status;
				this.detail = `${observation.detail} The daemon is running.`;
				break;
			case "build-announced":
				// `retiring_from`/`retiring_to` announce that the INSTALLED build
				// changed under a serving daemon. The backend keeps serving until a
				// verified idle-boundary handoff exists, so this is recorded and
				// nothing else: moving the state here would detach live streams and
				// cancel in-flight turns over an announcement, which is the failure
				// the backend correction exists to prevent. Not a capability refusal
				// either - no route refused us - so `capabilityStatus` stays as it is.
				this.detail = observation.detail;
				break;
			case "heartbeat-stale":
				/*
				 * A daemon whose process is alive and whose heartbeat stopped. It is
				 * reachable from discovery's `wedged` records only, which is why it is
				 * the state that names the fact rather than the failure:
				 * the daemon EXISTS, so "offline" would be a lie about the transport.
				 *
				 * It never overwrites a live attachment: a quiet record is some other
				 * record, and demoting a connection this app is using because somebody
				 * else's heartbeat lapsed would be the same over-reaction one rung up.
				 */
				if (this.state !== "attached" && this.state !== "replaced") {
					this.state = "wedged";
				}
				this.detail = observation.detail;
				break;
			case "contradicted":
				if (observation.instanceId)
					this.answeringInstanceId = observation.instanceId;
				if (
					this.isServerUpdating() &&
					observation.pid != null &&
					this.identity?.pid === observation.pid
				) {
					/*
					 * SAME pid answering `/health` under a new `instance_id` while an update
					 * window is open (an adopted/external daemon reloading in place, which
					 * has no child handle to take the `reanchored` branch): the process is
					 * alive and reloading, not a stranger occupying a dead daemon's port.
					 * Advancing `failures` here detached after three probes, and detaching
					 * called `clearServerUpdating` - the mid-update shudder. Pairing and
					 * re-claim still proceed in the service; this only holds state off
					 * `degraded`/`detached` until the window's own close or hard cap.
					 * A `pid-dead` observation, or a different `pid`, never enters here.
					 */
					this.state = "attached";
					this.unanswered = 0;
					this.detail = observation.detail;
					this.extendServerUpdating();
					break;
				}
				/*
				 * The same threshold as `failed`, deliberately: three consecutive
				 * answered contradictions. One sample must stay free, because a proxy in
				 * front of a daemon or a restart caught mid-flight can answer a single
				 * probe as the wrong process without this app being unpaired for good.
				 *
				 * `corroborated` is what makes this kind different, and it is the whole
				 * fix: a contradiction is direct evidence about the attachment, so the
				 * transport-evidence gate - whose subject is a probe that had NO answer -
				 * does not apply. Without it the refusals a successor returns (a `503`
				 * from a shut plane, stamped as an answer) excuse the contradiction on
				 * every pass, the count never survives to three, and the app never
				 * reaches the re-discovery that would re-pair it.
				 */
				this.failures += 1;
				if (this.failures >= DEGRADED_AFTER_FAILURES) {
					this.enterDetached(observation.detail, true);
				} else {
					this.state = "degraded";
					this.detail = `${observation.detail} (probe ${this.failures} of ${DEGRADED_AFTER_FAILURES}).`;
				}
				break;
			case "failed":
				this.failures += 1;
				if (this.failures >= DEGRADED_AFTER_FAILURES) {
					this.enterDetached(observation.detail);
					break;
				}
				if (
					this.state !== "detached" &&
					this.lastUpdateLandedAt !== null &&
					this.now() - this.lastUpdateLandedAt < UPDATE_COMPLETION_GRACE_MS
				) {
					this.detail = `${observation.detail} (probe ${this.failures} of ${DEGRADED_AFTER_FAILURES}; post-update grace)`;
					break;
				}
				this.state = "degraded";
				/*
				 * The evidence clause belongs here too, and it is not cosmetic: this arm
				 * is reached on a refusal BELOW the detach threshold, so without it a
				 * surface shows `degraded` (usable, "the daemon is serving") beside a
				 * sentence that says only "refused the connection" - the app's own
				 * answered request, which is the reason it is not reporting the daemon
				 * gone, goes unnamed. Measured on CI, on the answering arm of
				 * `scripts/daemon-observation.test.mjs`'s F-1 pair: state `degraded`,
				 * detail `http://127.0.0.1:34753 refused the connection (fetch failed)
				 * (probe 2 of 3)`.
				 */
				this.detail = `${observation.detail} (probe ${this.failures} of ${DEGRADED_AFTER_FAILURES}).${this.transportEvidenceSuffix("so it is serving")}`;
				break;
			case "unanswered":
				this.observeUnanswered(observation.detail);
				break;
			case "unattachable":
				/*
				 * A daemon answered the address this app is configured for, and this app is
				 * not attaching to it. Same state as `heartbeat-stale` and for the same
				 * reason - the daemon EXISTS - but produced by a different path (a record
				 * with no key this app may use, a key the daemon refused, an install
				 * predating the claim route), which the detail names. It never overwrites a
				 * live attachment: a daemon answering a port this app is NOT using says
				 * nothing about the one it is.
				 */
				if (this.state !== "attached" && this.state !== "replaced") {
					this.state = "wedged";
				}
				this.detail = observation.detail;
				break;
			case "pid-dead":
				// The process that answered is gone. Retire its evidence too, or
				// a failed recovery's `no-candidate` revives it as `degraded`.
				this.lastTransportAt = null;
				this.enterDetached(
					observation.detail ?? "The daemon's process is gone.",
					true,
				);
				break;
			case "no-candidate":
				this.enterDetached(observation.detail);
				break;
		}
		this.updatedAt = this.now();
		return this.state;
	}

	/**
	 * The daemon answered with its reload admission fence: open the server-update
	 * window, or extend it by {@link SERVER_UPDATING_EXTEND_MS} from now, never
	 * past {@link SERVER_UPDATING_CAP_MS} from its first sighting.
	 *
	 * Returns whether a fresh episode STARTED (no episode anchor active before).
	 * Only a window that is still open is extended; a window that LAPSED (60 s
	 * silence) or hit the 120 s cap stays closed for the rest of that episode even
	 * if straggler fence answers keep arriving, so the M2 stalled condition is
	 * reported and straggler fences never buy a fresh 120 s budget.
	 *
	 * The episode cap anchor (`episodeCapAnchorAt`) and `updatingSince` are retired
	 * only by a verified post-fence admitted close, a non-window `attach()`, a
	 * `pid-dead` detach, or proven healthy recovery - never by lapse or cap expiry.
	 */
	noteServerUpdating(): boolean {
		const now = this.now();
		// Every fence answer (open, extend, or post-cap straggler) advances the fence
		// generation: a request dispatched before this instant is no longer proof
		// that the fence has stopped.
		this.fenceSeq += 1;
		this.lastFenceAnswerAt = now;
		if (this.episodeCapAnchorAt === null) {
			this.episodeCapAnchorAt = now;
			this.updatingSince = now;
			this.updatingUntil = Math.min(
				now + SERVER_UPDATING_EXTEND_MS,
				this.episodeCapAnchorAt + SERVER_UPDATING_CAP_MS,
			);
			this.lastUpdateLandedAt = null;
			this.updatedAt = now;
			return true;
		}
		// Only extend a window that is still open. Once a window has lapsed (60 s
		// without a fence or admitted answer) the timer has already pushed
		// `updating: false`: silently re-arming `updatingUntil` here would flip main's
		// state back to true WITHOUT pushing it, then flash blue on an unrelated
		// later notify. A lapsed or capped episode stays closed (fences relay the
		// M2 stalled body) and KEEPS its original `episodeCapAnchorAt` until a real
		// completion or detach retires the episode - straggler fences never open a
		// fresh 120 s budget.
		if (this.isServerUpdating()) this.extendServerUpdating();
		return false;
	}

	/**
	 * Whether a server update is in progress right now: a window is open and has
	 * neither lapsed (no fence answer for {@link SERVER_UPDATING_EXTEND_MS}) nor
	 * reached its cap. Read lazily against the clock, so expiry needs no timer
	 * here - the service schedules one only to PUSH the reverted snapshot.
	 */
	isServerUpdating(): boolean {
		return this.updatingUntil !== null && this.now() < this.updatingUntil;
	}

	/**
	 * When the open window lapses unless extended (epoch ms), or null. The
	 * service uses it to push a snapshot at expiry so the surfaces revert to the
	 * real error copy without waiting for the next unrelated event.
	 */
	serverUpdatingUntil(): number | null {
		return this.isServerUpdating() ? this.updatingUntil : null;
	}

	/**
	 * Monotonic fence-generation counter, incremented on EVERY fence sighting.
	 * `BackendServiceManager` stamps each desktop request with this value at
	 * dispatch so an answer that crossed a later fence cannot close the window.
	 */
	currentFenceSeq(): number {
		return this.fenceSeq;
	}

	/** First fence sighting of the unretired episode (epoch ms), or null when none. */
	updateEpisodeCapAnchor(): number | null {
		return this.episodeCapAnchorAt;
	}

	/**
	 * Extend the open episode to {@link SERVER_UPDATING_EXTEND_MS} from now,
	 * bounded by its original {@link SERVER_UPDATING_CAP_MS}. Used both by fence
	 * answers and by in-episode progress (re-anchor, same-pid reload answer,
	 * re-claim) so recovery work keeps the window alive without resetting its cap.
	 */
	private extendServerUpdating(): void {
		const anchor = this.episodeCapAnchorAt ?? this.updatingSince;
		if (anchor === null) return;
		const now = this.now();
		const cap = anchor + SERVER_UPDATING_CAP_MS;
		this.updatingUntil = Math.min(now + SERVER_UPDATING_EXTEND_MS, cap);
		this.updatedAt = now;
	}

	/**
	 * RETIRE the episode and forget its `updatingSince` and cap anchor: the update
	 * LANDED (an admitted post-fence `/v1/desktop/` answer in `recordTransportSuccess`,
	 * or a proven healthy admitted answer outside an open window), a non-window
	 * `attach` re-proved identity, or the daemon is gone/replaced (`pid-dead`/
	 * `no-candidate`/`detached`). Never `/health` alone (`identified`/`reanchored`),
	 * never a re-claim handshake on its own, never a pre-fence straggler 200, and
	 * never called on cap/lapse expiry (which must stay closed against a perpetual
	 * fence without granting a fresh 120 s budget). Returns whether the window was
	 * open immediately before.
	 */
	private clearServerUpdating(): boolean {
		const open = this.isServerUpdating();
		this.updatingSince = null;
		this.updatingUntil = null;
		this.episodeCapAnchorAt = null;
		return open;
	}

	/**
	 * Fold a probe that ran out of budget with no answer.
	 *
	 * Three rules, in order, and each one exists because the alternative was
	 * measured on the operator's machine:
	 *
	 *   1. A successful desktop request inside the evidence window means the
	 *      connection is ALIVE and the probe is the thing that is wrong. The state
	 *      does not move at all - not to `degraded`, because the app is talking to
	 *      its daemon right now - and the detail records both facts. This is the
	 *      rule that makes "no surface may say offline while the app is still
	 *      reading from it" true by construction rather than by each surface
	 *      remembering to check a second flag.
	 *   2. Without that evidence, misses accumulate as `degraded` (usable), which
	 *      is all a 2 s budget on a busy box justifies.
	 *   3. Only `UNANSWERED_BEFORE_DETACHED` consecutive misses detach, and the
	 *      detail says how many were counted, so the log line names the evidence.
	 */
	private observeUnanswered(detail: string): void {
		this.unanswered += 1;
		if (this.transportEvidenceFresh()) {
			this.detail = `${detail}${this.transportEvidenceSuffix("so it is serving and the probe's budget is what expired")} (no answer to probe ${this.unanswered}).`;
			return;
		}
		if (this.unanswered >= UNANSWERED_BEFORE_DETACHED) {
			this.enterDetached(detail);
			return;
		}
		if (
			this.state !== "detached" &&
			this.lastUpdateLandedAt !== null &&
			this.now() - this.lastUpdateLandedAt < UPDATE_COMPLETION_GRACE_MS
		) {
			this.detail = `${detail} (no answer to probe ${this.unanswered} of ${UNANSWERED_BEFORE_DETACHED}; post-update grace)`;
			return;
		}
		this.state = "degraded";
		this.detail = `${detail} (no answer to probe ${this.unanswered} of ${UNANSWERED_BEFORE_DETACHED})`;
	}

	/**
	 * Record that a request of this app's was ANSWERED by the attached daemon.
	 *
	 * Liveness evidence and NOTHING ELSE. An answer says a process read the request
	 * and wrote a status line - which is exactly what a probe that ran out of its
	 * 2 s budget failed to establish - and a refusal is an answer. What a refusal
	 * does not say is that this app is still PAIRED with the process that
	 * answered: a `401`, a `403` and a shut plane's `503` are what an app holding
	 * the wrong credential collects from a daemon that was replaced underneath it,
	 * and one of them arrives every few seconds on a machine whose renderer is
	 * re-asking capabilities and whose presence heartbeat is running. Counting
	 * those as a successful attachment cleared the identity-failure count on every
	 * pass, held the state at `attached` for a pid that was gone, and left the app
	 * unable to reach the re-discovery that would have re-paired it (2026-09-18;
	 * see the module docstring).
	 *
	 * So this stamps the two facts a refusal DOES establish - the transport is
	 * alive, and no probe budget is outstanding - and leaves the state alone. A
	 * caller holding proof that the plane admitted the request calls
	 * {@link recordTransportSuccess} instead.
	 */
	recordTransportAnswer(): void {
		this.lastTransportAt = this.now();
		this.unanswered = 0;
		this.updatedAt = this.now();
	}

	/**
	 * Record that a real request against the attached daemon was ADMITTED.
	 *
	 * "Admitted" is the caller's judgement and the distinction this method exists
	 * for: the daemon let the request through to a route that depends on this
	 * app's desktop credential, so the pairing is proven to still hold. Every
	 * answer below that bar - a refused socket, a `401`/`403`, a shut plane's
	 * `503`, and the capability op the plane deliberately serves WITHOUT admitting
	 * anyone - is {@link recordTransportAnswer} instead, liveness only, because
	 * treating one of them as an admission is how a replaced daemon's refusals
	 * kept an unpaired app looking attached.
	 *
	 * WHY this is the state machine's business and not a caller's: the probe and
	 * the transport disagree regularly on a box running long turns - the probe
	 * has a 2 s budget, a session list has a 30 s one - and the one carrying the
	 * user's data is the transport. Recording it here is what lets
	 * {@link observeUnanswered} prefer it without every surface re-deriving the
	 * same fact.
	 *
	 * It revives `degraded` (the daemon just answered, so the missed probes are
	 * explained) and never a `detached` connection: coming back from those is
	 * `recoverFromDetachment`'s job, because that path also has to re-prove the
	 * daemon's IDENTITY before anything may use it.
	 *
	 * @returns whether the state actually moved, so the caller only pushes a
	 * snapshot when there is something new to push.
	 */
	recordTransportSuccess(context?: {
		requestFenceSeq?: number;
		requestStartedAt?: number;
	}): boolean {
		/*
		 * An ADMITTED answer is proof an update is over ONLY when the request was
		 * dispatched AFTER the most recent fence answer (and no fence answered while
		 * it was in flight): a slow read started BEFORE the fence that resolves 200
		 * from the draining old image is NOT the successor serving - closing on it
		 * vanished the update strip mid-drain and reset the 120 s cap on reopen
		 * (review round 1 MAJOR-1). Non-transport callers that pass no context keep
		 * the pre-existing post-fence/non-window behaviour.
		 *
		 * When it closes an open window, publish `DAEMON_PAIRED` in the SAME state
		 * transition so the single snapshot that clears `updating` already carries
		 * the proven pairing (no `successor` banner between the update row and a
		 * healthy pane). Outside an open window pairing is left exactly as before.
		 */
		const hasStampedContext =
			context !== undefined &&
			context.requestFenceSeq !== undefined &&
			context.requestStartedAt !== undefined;
		const postFence =
			!hasStampedContext ||
			(context?.requestFenceSeq === this.fenceSeq &&
				(this.lastFenceAnswerAt === null ||
					(context?.requestStartedAt ?? Number.NEGATIVE_INFINITY) >=
						this.lastFenceAnswerAt));
		if (this.isServerUpdating()) {
			if (!postFence) {
				// Still liveness (a process answered), never completion: keep the window
				// open and its original episode cap anchor untouched.
				this.recordTransportAnswer();
				this.extendServerUpdating();
				return false;
			}
			const identityAligned =
				this.answeringInstanceId === null ||
				this.identity === null ||
				this.identity.instanceId === this.answeringInstanceId;
			if (!identityAligned) {
				/*
				 * The reloaded image is answering `/health`, but `this.identity` still
				 * names the pre-reload `instance_id` (an adopted/external daemon before
				 * re-claim's `attach` adopts the new identity). An admitted desktop 2xx
				 * proves bearer admission only, not a re-anchored attachment: closing
				 * here set `DAEMON_PAIRED` on stale identity and flapped `successor` and
				 * `degraded` on the very next 10 s probe. Record liveness, keep the
				 * window open, and let re-claim (`nudgeUpdateRecovery`) align identity
				 * so the next admitted answer after re-claim closes it.
				 */
				this.recordTransportAnswer();
				this.extendServerUpdating();
				return false;
			}
		}
		const wasDegraded = this.state === "degraded";
		const updateLanded = this.clearServerUpdating();
		if (updateLanded) {
			this.pairing = DAEMON_PAIRED;
			this.lastUpdateLandedAt = this.now();
		}
		this.lastTransportAt = this.now();
		this.unanswered = 0;
		const revive =
			wasDegraded ||
			(updateLanded && this.state !== "detached" && this.state !== "wedged");
		if (revive) {
			this.failures = 0;
			this.state = this.identity ? "attached" : "connecting";
			this.detail = this.identity
				? `Connected to the daemon on ${this.identity.url} (pid ${this.identity.pid}, v${this.identity.version}).`
				: "Connected to the Local Operator daemon.";
		}
		this.updatedAt = this.now();
		return revive || updateLanded;
	}

	/** Whether a successful request is recent enough to outrank a probe. */
	private transportEvidenceFresh(): boolean {
		return (
			this.lastTransportAt !== null &&
			this.now() - this.lastTransportAt <= TRANSPORT_EVIDENCE_MS
		);
	}

	/**
	 * The clause a sentence owes when THIS app's own request is the evidence
	 * behind a connection the app has not detached from, or the empty string when
	 * there is no such evidence.
	 *
	 * Shared rather than copied: three arms carry it (a probe budget that expired,
	 * a refusal past the detach threshold, and a refusal short of it), and a third
	 * copy is how one of them came to say "refused the connection" while the app
	 * was still holding the connection open on the strength of its own answered
	 * request.
	 */
	private transportEvidenceSuffix(tail: string): string {
		if (!this.transportEvidenceFresh()) return "";
		const silentFor = Math.round(
			(this.now() - (this.lastTransportAt as number)) / 1000,
		);
		return ` The daemon answered a request ${silentFor}s ago, ${tail}.`;
	}

	private enterDetached(detail: string, corroborated = false): void {
		/*
		 * The last gate before a surface is allowed to say "offline". A daemon that
		 * answered one of this app's own requests seconds ago is not gone, whatever
		 * the probes could not read, and detaching on that evidence is how the app
		 * came to cancel the reads it was still completing. The caller's own
		 * recovery path re-proves identity on the next attempt, so refusing here
		 * costs nothing but the false sentence it prevents.
		 *
		 * `corroborated` is for observations that are themselves direct evidence -
		 * a pid that is gone - and for which no answered request can exist.
		 */
		if (!corroborated && this.transportEvidenceFresh()) {
			this.failures = 0;
			this.state = "degraded";
			this.detail = `${detail}${this.transportEvidenceSuffix("so this app is not reporting it as gone")}`;
			return;
		}
		this.failures = DEGRADED_AFTER_FAILURES;
		this.state = "detached";
		/*
		 * A daemon that is GONE is not updating (QA round 1, Q2): `pid-dead` and
		 * `no-candidate` reach here even inside the window, and leaving it open would
		 * keep the strip's "updating" row - which outranks every failure row - over
		 * a dead process for up to a minute. A successor's own fence re-opens it.
		 */
		this.clearServerUpdating();
		if (this.detachedSince === null) this.detachedSince = this.now();
		this.detail = detail;
	}

	/** The delay before the next re-discovery, doubling to the ceiling. */
	nextBackoff(): number {
		const current = this.backoffMs;
		this.backoffMs = Math.min(this.backoffMs * 2, REATTACH_BACKOFF_CEILING_MS);
		return current;
	}

	/**
	 * True while this connection has no usable daemon and only a RE-PROVED
	 * IDENTITY can clear it.
	 *
	 * `detached` and `wedged` are the two states a surface renders as
	 * "unreachable" (`isServerReachable` is their inverse in
	 * `shared/backend-status.ts`), and they are the two a successful desktop
	 * request may NOT clear on its own: an answer proves the transport, never that
	 * the process answering is the one this app holds a credential for (see
	 * `recordTransportSuccess`). So a caller holding that answer uses this
	 * predicate to reach `recoverFromDetachment`, the only path that re-proves
	 * identity - which is what makes an answered request end a detach instead of
	 * waiting out `REATTACH_BACKOFF_CEILING_MS`.
	 */
	needsRecovery(): boolean {
		return this.state === "detached" || this.state === "wedged";
	}

	/** True once a detach has lasted long enough to be reported as gone. */
	isReportablyGone(): boolean {
		return (
			this.state === "detached" &&
			this.detachedSince !== null &&
			this.now() - this.detachedSince >= DETACHED_AFTER_MS
		);
	}

	/** True when this app may stop or replace the daemon it is talking to. */
	mayManageDaemon(): boolean {
		return this.owned;
	}

	/**
	 * True while a `detached` connection is inside the reconnection window.
	 *
	 * The inverse of {@link isReportablyGone} for the states that are detached,
	 * published so a surface can word the same state two ways: "reconnecting"
	 * while a daemon that is still running is expected back, and "stopped" once
	 * that expectation has expired. A still cannot show a timer, so the snapshot
	 * has to carry which half of the window it is in.
	 */
	isReconnecting(): boolean {
		return this.state === "detached" && !this.isReportablyGone();
	}

	/** The instance id we attached to, which every later probe must match. */
	expectedInstanceId(): string | null {
		return this.identity?.instanceId ?? null;
	}

	getState(): DaemonConnectionState {
		return this.state;
	}

	getUrl(): string | null {
		return this.identity?.url ?? null;
	}

	/**
	 * The connection's own snapshot.
	 *
	 * IT RETURNS EVERY FIELD EXCEPT `addressSubstitution`, and the Omission is the
	 * point rather than a type trick (agent round 2, R2-1): that field is DERIVED
	 * from the address this app is actually on, so it is assembled by the manager
	 * (`BackendServiceManager.getStatusSnapshot`) which is the only object that holds
	 * both the configured address and the connection. A machine that could write it
	 * here would be a second producer, which is exactly how the field came to claim a
	 * fallback the app had already left.
	 */
	snapshot(): Omit<DaemonStatusSnapshot, "addressSubstitution"> {
		return {
			state: this.state,
			reconnecting: this.isReconnecting(),
			owned: this.owned,
			url: this.identity?.url ?? null,
			instanceId: this.identity?.instanceId ?? null,
			pid: this.identity?.pid ?? null,
			version: this.identity?.version ?? null,
			prefix: this.identity?.prefix ?? null,
			installKind: this.identity?.installKind ?? null,
			// DERIVED, never set independently: the pairing record is the value, and
			// this field is its boolean projection for the callers that only need the
			// bit. One assignment, so the two cannot disagree.
			desktopAvailable: this.pairing.available,
			pairing: this.pairing,
			failures: this.failures,
			capabilityStatus: this.capabilityStatus,
			/**
			 * Carried so a surface can explain a `degraded` connection in the same
			 * terms main used, rather than inventing a second reason for it. Both are
			 * also what a reader needs to tell a busy daemon from a gone one.
			 */
			unanswered: this.unanswered,
			lastTransportAt: this.lastTransportAt,
			updating: this.isServerUpdating(),
			detail: this.detail,
			updatedAt: this.updatedAt,
		};
	}
}
