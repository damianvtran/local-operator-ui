/**
 * Which pending gates have already been announced, persisted in main.
 *
 * WHAT IS STORED: one key per announced gate — `(sessionId, request_id)` — and
 * nothing else. No title, no question text, no detail, because a banner is a
 * transient display and this file outlives it. The ids are already on the wire
 * the banner came from; this file adds only the fact "the user was told about
 * this gate".
 *
 * WHY (session, request_id) AND NOT THE FRONTEND EPOCH. `request_id` is the
 * gate's own identity — `<ask_id>.<question_index>` for an ask, a stable id for
 * an approval — so it is the same value every time the SAME gate is described,
 * including after the runtime restarts. The frontend `epoch` is minted fresh
 * per runtime, so opening a cold conversation (which resumes the session under
 * a new epoch) delivered a `snapshot` carrying the same `pending_gate` under a
 * new epoch, and a key containing the epoch read that as a NEW gate: the OS
 * banner fired again the moment the conversation loaded. The epoch is not part
 * of a gate's identity and must not be part of its dedupe key.
 *
 * WHY DISK. The map in `DesktopNotifier` dies with the process, so an app
 * restart would re-announce a gate that is still pending the first time its
 * conversation opens — the same defect one process lifetime later. A file
 * keeps that restart silent while the gate is unchanged. A NEW ask carries a
 * new `ask_id` (and a multi-question ask advances the index), so it is a new
 * key and is announced in full.
 *
 * NO TTL AND NO FORGETTING ON DISAPPEARANCE. A gate stays a fact about its
 * `request_id` for as long as that id exists; entries are bounded only by
 * dropping the oldest, exactly as the in-memory dedupe map is. Deleting an
 * entry when a gate leaves the wire would re-open the door for the next
 * snapshot that still carries it (a reconnect, a lagging window), and a gate
 * identity is never legitimately reused for different content.
 *
 * CORRUPTION FAILS OPEN TOWARD A POSSIBLE DUPLICATE. An unreadable file is
 * treated as empty, which at worst repeats one banner after a crash or a hand
 * edit. Refusing to notify would silently disable gates, which is worse.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** The file's shape, versioned so a later field can be added without guessing. */
type GateAnnounceFile = {
	version: 1;
	announced: string[];
};

/** How many gate identities one ledger may remember before the oldest is dropped. */
export const GATE_ANNOUNCE_BOUND = 2048;

const VERSION = 1;

function gateKey(sessionId: string, requestId: string): string {
	return JSON.stringify([sessionId, requestId]);
}

/**
 * Read-safe announced-gate ledger.
 *
 * The in-memory map is the source of truth for the running process; every new
 * key writes the whole bounded map atomically (write-temp then rename), so a
 * reader never sees a half-written file and a crash between two writes leaves
 * the previous complete answer.
 *
 * Constructed WITHOUT a file it is memory-only: the same one-banner rule for
 * this process, with nothing persisted (the default a test harness or any
 * caller with no userData directory gets).
 */
export class GateAnnounceStore {
	private readonly announced = new Map<string, true>();

	constructor(
		private readonly file?: string,
		private readonly onError: (message: string, error: unknown) => void = () =>
			undefined,
	) {
		if (file) this.load();
	}

	/**
	 * Record that this gate was announced and answer whether this call is the
	 * FIRST — `true` to raise the banner now, `false` for a gate already told.
	 *
	 * A key already present is not re-inserted: its position (and therefore its
	 * distance from eviction) must not move, because the order is the order the
	 * user was told, not the order the wire last repeated it.
	 */
	announce(sessionId: string, requestId: string): boolean {
		const key = gateKey(sessionId, requestId);
		if (this.announced.has(key)) return false;
		this.announced.set(key, true);
		this.trim();
		// Memory-only stores have no file; `persist` is the no-op there.
		this.persist();
		return true;
	}

	/**
	 * Enforce the bound on BOTH paths: `announce` while a run is live and `load`
	 * on a file written by an older or hand-edited build. A bound enforced only
	 * on the write path is a promise about files this process wrote itself, which
	 * is not the file it has just read.
	 */
	private trim(): void {
		while (this.announced.size > GATE_ANNOUNCE_BOUND) {
			const oldest = this.announced.keys().next();
			if (oldest.done) break;
			this.announced.delete(oldest.value);
		}
	}

	private load(): void {
		if (!this.file) return;
		let raw: string;
		try {
			raw = readFileSync(this.file, "utf8");
		} catch {
			// Absent is the ordinary first run, not an error worth reporting.
			return;
		}
		try {
			const parsed = JSON.parse(raw) as unknown;
			if (
				parsed === null ||
				typeof parsed !== "object" ||
				(parsed as { version?: unknown }).version !== VERSION
			) {
				return;
			}
			const announced = (parsed as { announced?: unknown }).announced;
			if (!Array.isArray(announced)) return;
			for (const key of announced) {
				if (typeof key === "string") this.announced.set(key, true);
			}
			this.trim();
		} catch (error) {
			this.onError("gate announcement ledger is unreadable", error);
		}
	}

	private persist(): void {
		if (!this.file) return;
		const payload: GateAnnounceFile = {
			version: VERSION,
			announced: [...this.announced.keys()],
		};
		try {
			mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
			const temporary = `${this.file}.${process.pid}.tmp`;
			writeFileSync(temporary, JSON.stringify(payload), { mode: 0o600 });
			renameSync(temporary, this.file);
		} catch (error) {
			// A banner that was shown must not be made to throw because a disk is
			// full; the in-memory ledger still suppresses duplicates this run.
			this.onError("gate announcement ledger could not be written", error);
		}
	}
}
