/**
 * Daemon discovery: find the `lop serve` daemon this app should talk to.
 *
 * WHY this module exists. The app used to answer "is a backend running?" by
 * probing ONE fixed URL for `/health` and accepting any 200. On the machine
 * this was written against, three daemons were live at once - `:1111` (the
 * app's bundled venv), `:7341` (the global uv tool, its TUI gone) and `:8080`
 * (a dev server eleven releases behind) - and every one of them answered 200,
 * so "the backend" was whichever one the probe happened to reach. A 200 is not
 * identification: it says a process is listening, not that it is the daemon we
 * meant, and not that it is even a local-operator daemon.
 *
 * The backend publishes a rendezvous record per serving process at
 * `<config root>/run/serve/<pid>.json` (0600 in a 0700 directory) carrying the
 * address it actually bound, an `instance_id` minted at startup, and the
 * identity of the INSTALL (`prefix`, `install_kind`, `version`, `source_ref`).
 * `/health` reports that same `instance_id`. So a candidate is admitted only
 * when all three agree: a record exists, its pid is alive, and the process
 * answering at the record's address proves it is that same process.
 *
 * That identity test is also what makes `--port 0` daemons findable at all -
 * the record names the port the kernel gave them - and what lets a later probe
 * tell "the daemon I attached to is still there" from "a different process
 * took its port".
 *
 * This module is deliberately Electron-free: everything in it is
 * file-system, process and HTTP work, so the ranking and validation rules can
 * be exercised by the node-runner tests against real loopback daemons (see
 * `scripts/daemon-discovery.test.mjs`). The caller supplies its own logging
 * sink for the same reason.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";

/** Record namespace under the config root (`session/runtime/types.py`). */
export const SERVE_RUN_DIRNAME = "run/serve";

/**
 * The sidecar a proven-dead record is MOVED into, never deleted
 * (`session/runtime/registry.py::REAPED_DIRNAME`).
 *
 * The backend keeps a dead daemon's record here so the attention classifier can
 * still answer "why did this run die"; a reaper that unlinked instead would
 * turn a diagnosable death into the no-evidence case that mechanism exists to
 * prevent. This module reaps the same files, so it reaps them the same way.
 */
export const REAPED_DIRNAME = "reaped";

/** Sidecar bounds, mirroring `registry.py::REAPED_MAX_FILES`/`_MAX_AGE_S`. */
export const REAPED_MAX_FILES = 200;
export const REAPED_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** The override `local_operator/paths.py::config_dir` treats as authoritative. */
export const CONFIG_DIR_ENV = "LOCAL_OPERATOR_CONFIG_DIR";

/** Default config root when no override is set: `paths.py::DEFAULT_CONFIG_DIRNAME`. */
export const DEFAULT_CONFIG_DIRNAME = ".local-operator";

/** How often the backend rewrites its record (`HEARTBEAT_INTERVAL_S`). */
export const HEARTBEAT_INTERVAL_MS = 15_000;

/** Past this age a record is `wedged`: live pid, stopped heartbeat. */
export const HEARTBEAT_TIMEOUT_MS = 45_000;

/** One identity probe's budget. Short on purpose: it runs on a timer. */
export const PROBE_TIMEOUT_MS = 2_000;

/**
 * How long a freshly spawned daemon gets to publish its own record.
 *
 * Only the child's own record carries the port an ephemeral bind got, so this is
 * the window in which a `--port 0` spawn becomes dialable. Four seconds is a
 * cold Python start on this codebase (the record is published with the
 * listener, before the app serves anything), and expiring early is benign: the
 * caller respawns on the configured port, which is where installs predating the
 * record format are reachable anyway.
 */
export const OWNED_RECORD_WINDOW_MS = 4_000;

/**
 * How long the FIXED-PORT registration path waits for the child's record.
 *
 * Shorter than the ephemeral window on purpose: that path has nothing else to
 * go on, while here the child has already answered `/health` on the configured
 * address - and a record is published with the listener, so the file is either
 * already there or this install does not publish one at all. The wait exists
 * only to close the write race, not to give a cold start time to boot: an
 * install predating the record format pays one window at startup, not four
 * seconds of one.
 */
export const OWNED_REGISTRATION_WINDOW_MS = 1_500;

/**
 * A `started_at` this far ahead of us is clock skew, not a daemon that booted
 * in the future; the record is ignored rather than trusted for ordering.
 */
export const CLOCK_SKEW_TOLERANCE_MS = 60_000;

/**
 * The desktop claim route and the capability route (`server/routes/`).
 *
 * Declared here rather than inline so the two probes that must never be
 * confused - identity and capability - cannot drift apart.
 */
export const HEALTH_PATH = "/health";
export const CAPABILITIES_PATH = "/v1/capabilities";
export const CLAIM_PATH = "/v1/desktop/claim";

/**
 * A published serve record, as written by `server/registry.py`.
 *
 * Fields beyond the ones this module reads are preserved untouched: the record
 * is a forward-compatible document (an older reader must accept a newer
 * writer's additions), so parsing never drops or rewrites one.
 */
export interface ServeRecord {
	pid: number;
	host: string;
	port: number;
	instance_id: string;
	version: string;
	source_ref: string;
	prefix: string;
	install_kind: string;
	desktop: boolean;
	claim_key: string;
	started_at: number;
	heartbeat_at: number;
	retiring_from?: string | null;
	retiring_to?: string | null;
	/** Whether the serving process supports in-place rolling reload (`registry.py`). */
	reloadable?: boolean;
	/**
	 * The pid this daemon's listener was handed off FROM, when it started as a
	 * ready successor (local-operator #6219/#6250; `registry.py` writes 0 for a
	 * normally started daemon). Provenance only: the desktop's owned-lifecycle
	 * re-anchor matches it against the child it spawned and never infers liveness
	 * from it. Absent on records written before the field existed.
	 */
	handoff_from_pid?: number;
}

/** One file in the record directory: parsed, or named as a problem. */
export interface RecordFile {
	file: string;
	record: ServeRecord | null;
	/** Set when `record` is null: why the file could not be used. */
	problem?: RecordProblem;
}

export type RecordProblem = "unreadable" | "unparseable" | "malformed";

/** `live` is a daemon worth talking to; the other two are not. */
export type RecordHealth = "live" | "wedged" | "stale";

/** One record that is alive but not attachable, named for the caller's report. */
export interface WedgedRecord {
	file: string;
	pid: number;
	/**
	 * Whether the process is still there. `classifyRecord` calls a record wedged
	 * for two different reasons - a LIVE pid whose heartbeat stopped, and a pid
	 * that is GONE with a heartbeat too fresh to reap - and the two need different
	 * sentences: one has a daemon running, the other's daemon is already dead.
	 *
	 * Carried rather than re-derived, so a caller cannot word the second case as
	 * the first (QA round 1, Q-N1: the rejection said "pid N is alive" for a pid
	 * that was not).
	 */
	alive: boolean;
}

/** Result of the signal-0 check, mirroring `registry.py::pid_alive`. */
export type PidLiveness = "alive" | "dead";

export interface DiscoveredDaemon {
	/** Dialable base URL built from the record's own host and port. */
	address: string;
	record: ServeRecord;
	file: string;
	health: RecordHealth;
	/**
	 * `configured` marks a candidate whose address is the one
	 * `VITE_LOCAL_OPERATOR_API_URL` names. Such a candidate ranks LAST: the
	 * variable is a pin, not an admission, and it must never outrank a daemon
	 * the app found on its own.
	 */
	source: "record" | "configured";
	/** Identity as the answering process reported it, not as the record claims. */
	identity: HealthIdentity;
}

export interface HealthIdentity {
	instanceId: string;
	pid: number;
	version: string;
	prefix: string;
	installKind: string;
}

export type RejectionReason =
	| "unreadable-record"
	| "unparseable-record"
	| "malformed-record"
	| "clock-skew"
	| "pid-dead"
	| "wedged"
	| "undialable-address"
	| "unreachable"
	| "identity-mismatch"
	| "unready-answer"
	| "not-a-daemon";

export interface DiscoveryRejection {
	/** Record file, or the configured address when no record named it. */
	subject: string;
	reason: RejectionReason;
	detail: string;
}

export interface DiscoveryResult {
	candidates: DiscoveredDaemon[];
	rejected: DiscoveryRejection[];
	/** The winner, or null when nothing validated. */
	picked: DiscoveredDaemon | null;
	/** Record files whose pid is gone: the caller may reap them. */
	reapable: string[];
	/**
	 * Records whose process is alive but whose heartbeat stopped: the daemon is
	 * there, it is not attachable, and this is why no candidate exists and no
	 * spawn is allowed. Reported rather than merged into `blocksSpawn`, because
	 * "something may be running" and "a daemon IS running, unresponsive" need
	 * different sentences.
	 */
	wedged: WedgedRecord[];
	/**
	 * True when the record directory held no parsable record at all. The caller
	 * uses this (and only this) to allow the one-release legacy fixed-port
	 * probe of design §8: a daemon predating the record format is invisible to
	 * every rule here, and without the fallback a UI update would strand it.
	 */
	noRecordsAtAll: boolean;
	/** Live/unreadable records forbid treating failed discovery as an empty machine. */
	blocksSpawn: boolean;
}

export interface DiscoverOptions {
	env?: NodeJS.ProcessEnv;
	/** Injected for tests: the clock. */
	now?: () => number;
	timeoutMs?: number;
	fetchImpl?: typeof fetch;
	/** `sys.prefix` of the install the user's own `lop` runs, when known. */
	preferredPrefix?: string | null;
	/** `VITE_LOCAL_OPERATOR_API_URL`, as an address pin only. */
	configuredUrl?: string | null;
	log?: (message: string) => void;
}

/** The config root a reader must use: the override, else `~/.local-operator`. */
export function configRoot(env: NodeJS.ProcessEnv = process.env): string {
	const override = env[CONFIG_DIR_ENV];
	if (override?.trim()) return override;
	return join(os.homedir(), DEFAULT_CONFIG_DIRNAME);
}

/** `<config root>/run/serve` - not created here; a reader does not write. */
export function serveRunDir(env: NodeJS.ProcessEnv = process.env): string {
	return join(configRoot(env), SERVE_RUN_DIRNAME);
}

function asFiniteNumber(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Parse one record payload, or say why it is unusable.
 *
 * A record missing the three fields every rule here depends on (pid, the
 * address, the instance id) is not this shape at all: attaching on a guess is
 * the failure mode this module exists to remove, so it is rejected by name
 * rather than defaulted.
 */
export function parseRecord(data: unknown, file: string): RecordFile {
	if (typeof data !== "object" || data === null || Array.isArray(data)) {
		return { file, record: null, problem: "malformed" };
	}
	const raw = data as Record<string, unknown>;
	const pid = asFiniteNumber(raw.pid);
	const port = asFiniteNumber(raw.port);
	const host = typeof raw.host === "string" ? raw.host : "";
	const instanceId = typeof raw.instance_id === "string" ? raw.instance_id : "";
	if (pid === null || port === null || !host || !instanceId) {
		return { file, record: null, problem: "malformed" };
	}
	if (port <= 0 || port > 65535) {
		// Port 0 in a record means "not announced" and is not dialable
		// (`registry.py::ANNOUNCED_PORT_UNKNOWN`). A daemon that published one
		// cannot be reached through it, so it is not a candidate.
		return { file, record: null, problem: "malformed" };
	}
	const handoffFromPid = asFiniteNumber(raw.handoff_from_pid);
	const record: ServeRecord = {
		pid,
		host,
		port,
		instance_id: instanceId,
		version: typeof raw.version === "string" ? raw.version : "",
		source_ref: typeof raw.source_ref === "string" ? raw.source_ref : "",
		prefix: typeof raw.prefix === "string" ? raw.prefix : "",
		install_kind: typeof raw.install_kind === "string" ? raw.install_kind : "",
		desktop: raw.desktop === true,
		claim_key: typeof raw.claim_key === "string" ? raw.claim_key : "",
		started_at: asFiniteNumber(raw.started_at) ?? 0,
		heartbeat_at: asFiniteNumber(raw.heartbeat_at) ?? 0,
		retiring_from:
			typeof raw.retiring_from === "string" ? raw.retiring_from : null,
		retiring_to: typeof raw.retiring_to === "string" ? raw.retiring_to : null,
		...(typeof raw.reloadable === "boolean"
			? { reloadable: raw.reloadable }
			: {}),
		...(handoffFromPid !== null ? { handoff_from_pid: handoffFromPid } : {}),
	};
	return { file, record };
}

/**
 * Every candidate record in one directory.
 *
 * Unparseable files are reported, never skipped silently: "the app cannot see
 * my daemon" is exactly the report this module exists to answer, and a record
 * that failed to parse is the first thing to look at.
 */
export function readServeRecords(dir: string): {
	files: RecordFile[];
	problem: "absent" | "unreadable" | null;
} {
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		// A missing directory is the ordinary state on a machine whose daemon
		// predates the record format, or that has none running.
		return { files: [], problem: code === "ENOENT" ? "absent" : "unreadable" };
	}
	const files: RecordFile[] = [];
	for (const name of names.sort()) {
		if (!name.endsWith(".json")) continue;
		const file = join(dir, name);
		let text: string;
		try {
			text = fs.readFileSync(file, "utf8");
		} catch {
			files.push({ file, record: null, problem: "unreadable" });
			continue;
		}
		try {
			files.push(parseRecord(JSON.parse(text), file));
		} catch {
			files.push({ file, record: null, problem: "unparseable" });
		}
	}
	return { files, problem: null };
}

/**
 * The records in this set that NAME `address` with a pid that is not proven
 * dead.
 *
 * ONE predicate for the three callers that must not end up describing different
 * machines: `discoverDaemons`'s own `blocksSpawn` verdict, and the record gate
 * `backend-service.ts` applies to each address it might spawn on - both the
 * boolean it decides on and the records it names the holder from.
 */
function recordsHolding(
	files: RecordFile[],
	address: string | null,
	now: number,
): ServeRecord[] {
	if (!address) return [];
	/*
	 * BOTH SIDES ARE FOLDED BEFORE THEY ARE COMPARED (review round 1, R1-4).
	 * `recordAddress` folds the record's host spelling; this folds the one the CALLER
	 * named, because a caller may name `http://localhost:1111` for the listener its own
	 * record calls `127.0.0.1` - the CSP and the app's local-host list both accept that
	 * spelling - and an exact comparison against the raw string answered "no record"
	 * for it. A caller that already normalised (the spawn gate does, through
	 * `spawnAddresses`) passes an address this leaves alone, so the fold is idempotent
	 * rather than a second opinion.
	 */
	const wanted = normaliseAddress(address) ?? address;
	const records: ServeRecord[] = [];
	for (const entry of files) {
		if (!entry.record) continue;
		if (recordAddress(entry.record) !== wanted) continue;
		if (recordPidLiveness(entry.record, now) === "dead") continue;
		records.push(entry.record);
	}
	return records;
}

/**
 * Whether a serve record in this app's own root NAMES this address with a pid
 * that is not proven dead.
 *
 * WHY THE ADDRESS AND NOT THE ROOT, which is the whole of the 2026-09-23
 * incident. This question used to be asked of the record directory as a whole -
 * "is there a daemon anywhere in this root" - so a record for a daemon on an
 * address this app was not using forbade the spawn onto the address it WAS
 * using. The app then had neither a daemon of its own nor a way to get one, and
 * quit. A record answers a question about ONE address (`recordAddress`), which
 * is also the question the spawn gate is asking, so the two are asked of each
 * other here.
 *
 * An unreadable record DIRECTORY still answers yes for every address: that is not
 * a fact about an address but the absence of any facts at all, and spawning on a
 * guess is the failure this module exists to remove.
 */
export function addressHoldsLiveRecord(
	address: string | null,
	options: { env?: NodeJS.ProcessEnv; now?: () => number } = {},
): boolean {
	const { unreadable, records } = addressHolders(address, options);
	return unreadable || records.length > 0;
}

/**
 * The root-wide form of the same question: any record at all, or one that will not
 * even parse.
 *
 * Kept ONLY for a caller that named no address (see the `blocksSpawn` site): with
 * nothing to scope to there is no address this verdict can call free, so it keeps
 * the conservative meaning it had before the scoping. An unparseable record is
 * included here and not in `recordsHolding`, because a file that cannot be read
 * cannot be attributed to an address at all.
 */
function anyRecordHoldsSomething(files: RecordFile[], now: number): boolean {
	return files.some(
		(entry) => !entry.record || recordPidLiveness(entry.record, now) !== "dead",
	);
}

/**
 * What this app's own registry says holds `address`: every record that NAMES it
 * with a pid that is not proven dead, and whether the record directory could be
 * read at all.
 *
 * The records themselves rather than a boolean, because the caller that refuses a
 * spawn has to be able to NAME the holder it refused for - pid, install, and when
 * it started - and a pid-shaped boolean would send it back to the directory to
 * find out what it had just decided against. `unreadable` is carried beside them
 * rather than folded in: it is an answer about every address rather than about
 * this one, and a report has to be able to tell those apart.
 */
export function addressHolders(
	address: string | null,
	options: { env?: NodeJS.ProcessEnv; now?: () => number } = {},
): { unreadable: boolean; records: ServeRecord[] } {
	if (!address) return { unreadable: false, records: [] };
	const { files, problem } = readServeRecords(
		serveRunDir(options.env ?? process.env),
	);
	return {
		unreadable: problem === "unreadable",
		records: recordsHolding(files, address, (options.now ?? Date.now)()),
	};
}

/**
 * The pids listening on `port` on this machine, read from the socket itself.
 *
 * WHY THIS IS ASKED AT ALL, and why only when nothing else can answer. The spawn
 * gate reports WHAT is holding an address, and the occupant's own `/health` is
 * the first and best source - it names its pid, version and install. But the
 * occupant that stops this app starting a daemon is often one that cannot answer
 * within the probe budget at all (a daemon mid-turn, a wedged one, one still
 * importing), and the operator's question - "what is on my port" - then has no
 * answer from the source the gate prefers. The kernel still knows, so the pid is
 * read from its table and the report SAYS that is where it came from
 * (`AddressOccupant.pidSource` in `backend-service.ts`) rather than passing a
 * socket fact off as the daemon's own word.
 *
 * The query is the operator's own - `lsof -nP -iTCP:<port> -sTCP:LISTEN` - so a
 * report and a human's check of the same port cannot describe different
 * listeners. `-t` is ours: it prints the pids alone, and parsing a table to
 * recover them is a second opinion about the same output. Fails CLOSED to an
 * empty list, because a missing `lsof`, a permission refusal or a machine
 * without one leaves the report with an address and no pid - which is still
 * true, where a guess would not be.
 */
export function listenerPidsOn(port: number): number[] {
	if (!Number.isInteger(port) || port <= 0 || port > 65535) return [];
	try {
		const out = execFileSync(
			"lsof",
			["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"],
			{ encoding: "utf8", timeout: 2_000 },
		);
		const pids = new Set<number>();
		for (const line of out.split("\n")) {
			const pid = Number.parseInt(line.trim(), 10);
			if (Number.isInteger(pid) && pid > 0) pids.add(pid);
		}
		return [...pids];
	} catch {
		return [];
	}
}

/**
 * The record this app's own root holds for `pid`, when one is readable.
 *
 * Diagnosis only, and never an admission: a holder that also has a record on this
 * machine has a `started_at`, and "something took your address" is a different
 * sentence when the something is one of your own daemons from an earlier run. A
 * malformed, absent or mismatched file is simply no record, because the caller is
 * naming what it found and not deciding what to do about it.
 */
export function readRecordForPid(
	pid: number,
	env: NodeJS.ProcessEnv = process.env,
): ServeRecord | null {
	if (!Number.isInteger(pid) || pid <= 0) return null;
	const file = join(serveRunDir(env), `${pid}.json`);
	try {
		const entry = parseRecord(JSON.parse(fs.readFileSync(file, "utf8")), file);
		return entry.record && entry.record.pid === pid ? entry.record : null;
	} catch {
		return null;
	}
}

/**
 * Signal-0 liveness, the same rule as `registry.py::pid_alive`.

 * `ESRCH` is the only answer that means gone. `EPERM` means alive but not
 * ours, which for "is this daemon there" is alive.
 *
 * `checkZombie` spends the extra probe `registry.py` spends on the records
 * whose heartbeat has already gone quiet: signal 0 succeeds against a process
 * that has exited but has not been reaped, so a zombie counts as alive here and
 * - for a record that blocks spawning - keeps the app from ever starting its
 * own daemon while reporting it as "alive but wedged". Callers pass it exactly
 * where the answer changes what they do, never on the per-tick watchdog path
 * (the probe is a `ps` fork on macOS, microseconds versus milliseconds).
 */
export function pidLiveness(
	pid: number,
	options: { checkZombie?: boolean } = {},
): PidLiveness {
	try {
		process.kill(pid, 0);
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH" ? "dead" : "alive";
	}
	// `linux` has `/proc`, so the state is a read; POSIX otherwise needs a `ps`
	// fork. Windows is not asked at all: it has no zombie state, and a liveness
	// question there is a handle question, not a process-table one.
	if (options.checkZombie && process.platform !== "win32")
		return isZombie(pid) ? "dead" : "alive";
	return "alive";
}

/**
 * Whether this pid is exited-but-unreaped, mirroring `procstate.is_zombie`.
 *
 * Fails CLOSED ("not a zombie", i.e. treat as alive) on any doubt: calling a
 * live daemon dead would admit a second one over a running server, which is the
 * failure this whole module exists to prevent.
 */
export function isZombie(pid: number): boolean {
	if (pid <= 0) return false;
	if (process.platform === "win32") return false;
	try {
		// Linux: no subprocess needed. `comm` may contain spaces and parentheses,
		// so the state field is what follows the LAST ')'.
		if (process.platform === "linux") {
			const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
			return stat
				.slice(stat.lastIndexOf(")") + 1)
				.trimStart()
				.startsWith("Z");
		}
		const state = execFileSync("/bin/ps", ["-o", "state=", "-p", String(pid)], {
			encoding: "utf8",
			timeout: 1_000,
		});
		return state.trim().toUpperCase().startsWith("Z");
	} catch {
		return false;
	}
}

/**
 * A record's pid liveness, spending the zombie probe exactly where
 * `registry.py::scan` spends it: on a record whose heartbeat has gone quiet.
 *
 * This is the one place the two rules must agree. `scan` classifies such a
 * record `stale` (dead pid, aged heartbeat) and MOVES it aside; a reader that
 * used signal 0 alone would call the same record `wedged`, refuse to attach to
 * a corpse, and - because a wedged record blocks spawning - leave the app with
 * no daemon at all and no way to start one.
 */
export function recordPidLiveness(
	record: ServeRecord,
	now: number,
): PidLiveness {
	return pidLiveness(record.pid, {
		checkZombie: now - record.heartbeat_at * 1000 > HEARTBEAT_TIMEOUT_MS,
	});
}

/**
 * Classify one record's freshness.
 *
 * `stale` requires BOTH a dead pid and an aged heartbeat: a record whose pid is
 * gone is not a daemon, and one that is merely quiet (live pid, old heartbeat)
 * is `wedged` - a daemon to report as degraded, never to reap and never to
 * start over. Reaping a live process's record is how a running daemon becomes
 * invisible.
 *
 * The liveness default is `recordPidLiveness`, so the zombie probe is spent
 * exactly where `registry.py::scan` spends it (quiet heartbeat only) and a
 * zombie is classified the same way on both sides.
 */
export function classifyRecord(
	record: ServeRecord,
	now: number,
	liveness: PidLiveness = recordPidLiveness(record, now),
): RecordHealth {
	const age = now - record.heartbeat_at * 1000;
	if (liveness === "dead") {
		return age > HEARTBEAT_TIMEOUT_MS ? "stale" : "wedged";
	}
	return age > HEARTBEAT_TIMEOUT_MS ? "wedged" : "live";
}

/** `http://host:port`, with an IPv6 literal bracketed so it is dialable. */
export function recordAddress(record: ServeRecord): string {
	return addressOf("http:", canonicalHost(record.host), record.port);
}

/**
 * One host spelling for the loopback names that mean the same listener (review
 * round 1, R1-4).
 *
 * WHY THIS EXISTS. `normaliseAddress` compares a configuration's address against a
 * record's, and it kept the host as written - so a configuration naming `localhost`
 * never matched the record its own daemon had written for `127.0.0.1`, the record
 * gate silently fell through to the occupancy probe for an address this app's own
 * registry already described, and the app was back to the `[Errno 48]` orphan loop
 * the record arm exists to prevent. The fold belongs HERE rather than inside that
 * comparison because the same string is what tags a discovery candidate `configured`
 * (`discoverDaemons`), and two spellings of one listener must not be two facts about
 * a machine - `backend-service.ts` already names this hazard ("the record's spelling
 * of the same listener (`localhost` for `127.0.0.1`, say) is a second place for the
 * two to disagree").
 *
 * `localhost` and `127.0.0.1` are folded together, which is the direction the app's
 * own records are written in. IPv6 loopback is NOT folded into the IPv4 one - a
 * daemon bound to `::1` alone is not reachable at `127.0.0.1`, so calling them one
 * address would be a lie - but its own two spellings are folded: the URL parser
 * hands `[::1]` back bracketed and normalises the fully expanded form to it, while a
 * serve record stores the host bare, so both sides meet on `::1`.
 */
function canonicalHost(host: string): string {
	const bare =
		host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
	/*
	 * ONE TRAILING DOT IS THE FULLY QUALIFIED SPELLING OF THE SAME NAME (agent round
	 * 2, N1): `localhost.` is `localhost` to a resolver, and `new URL` keeps the dot,
	 * so before this the fold had exactly one spelling of one listener that compared
	 * unequal to its own record. The dot is dropped for the COMPARISON only - a name
	 * that is not loopback keeps the spelling it arrived with, so this cannot
	 * silently rewrite a host a record is keyed on.
	 */
	const unqualified = bare.endsWith(".") ? bare.slice(0, -1) : bare;
	const lower = unqualified.toLowerCase();
	if (lower === "localhost") return "127.0.0.1";
	if (lower === "::1" || lower === "0:0:0:0:0:0:0:1") return "::1";
	return bare;
}

/**
 * `scheme//host:port`, with the IPv6 host bracketed as the URL form requires.
 *
 * The scheme is a parameter rather than a constant because `recordAddress` is always
 * a serve record on local `http` while `normaliseAddress` normalises what a
 * configuration or a probe handed it, and dropping the scheme there would report a
 * remote `https` daemon as a local `http` one.
 */
function addressOf(scheme: string, host: string, port: number): string {
	return `${scheme}//${host.includes(":") ? `[${host}]` : host}:${port}`;
}

/**
 * WHY an address did not answer, which is not the same question as whether it
 * is there.
 *
 * A probe budget is not evidence of absence. A daemon mid-turn on a busy box
 * misses a 2 s budget while it is serving every other request - measured on the
 * operator's machine, where `/health` came back after the budget while
 * `/v1/desktop/sessions` answered in the same minutes, and the app told the
 * user their server was offline. So the transport distinguishes the causes:
 *
 *   - `timeout`: the request was still outstanding when the budget expired. The
 *     address is LISTENING and simply did not answer in time. Never evidence
 *     that a daemon is gone.
 *   - `refused`: the OS refused the connection (`ECONNREFUSED`) or the route to
 *     it is gone. Nothing is accepting on that port - that IS evidence.
 *   - `unresolved`: the name did not resolve. A different operator mistake
 *     (a typo'd host), and not evidence about a local daemon.
 *   - `other`: anything else (`ECONNRESET`, a TLS error, an unknown throw).
 *     Treated with the timeouts rather than with the refusals, because this
 *     process cannot say what it saw.
 */
export type UnreachableCause = "timeout" | "refused" | "unresolved" | "other";

/**
 * Classify a thrown fetch failure into the four causes above.
 *
 * `AbortSignal.timeout` rejects with a `TimeoutError` DOMException on Node's
 * undici, but the name is not the whole story: an abort from a caller-supplied
 * signal carries `AbortError`, and a timeout that aborts an in-flight request
 * can surface either. Both mean "still outstanding when the budget expired",
 * which is why they share the `timeout` arm rather than falling into `other`.
 *
 * The errno lives on the error's own `code` or on `cause.code`, depending on
 * whether the failure came from the socket or from the fetch wrapper, so both
 * are read.
 */
export function classifyUnreachable(error: unknown): UnreachableCause {
	const name = (error as { name?: unknown })?.name;
	if (name === "TimeoutError" || name === "AbortError") return "timeout";
	const code =
		(error as { code?: unknown })?.code ??
		(error as { cause?: { code?: unknown } })?.cause?.code;
	switch (code) {
		case "ECONNREFUSED":
		case "EHOSTUNREACH":
		case "ENETUNREACH":
		case "ENETDOWN":
		case "EPIPE":
			return "refused";
		case "ENOTFOUND":
		case "EAI_AGAIN":
			return "unresolved";
		default:
			return "other";
	}
}

export type IdentityProbe =
	| { outcome: "identified"; identity: HealthIdentity }
	| { outcome: "unreachable"; cause: UnreachableCause; detail: string }
	| { outcome: "not-a-daemon"; detail: string }
	| { outcome: "identity-mismatch"; detail: string; identity: HealthIdentity };

export function readIdentity(payload: unknown): HealthIdentity | null {
	if (typeof payload !== "object" || payload === null) return null;
	const result = (payload as { result?: unknown }).result;
	if (typeof result !== "object" || result === null) return null;
	const item = result as Record<string, unknown>;
	if (typeof item.instance_id !== "string" || !item.instance_id) return null;
	return {
		instanceId: item.instance_id,
		pid: asFiniteNumber(item.pid) ?? 0,
		version: typeof item.version === "string" ? item.version : "",
		prefix: typeof item.prefix === "string" ? item.prefix : "",
		installKind: typeof item.install_kind === "string" ? item.install_kind : "",
	};
}

/**
 * Ask one address who it is, and require the answer to be the process the
 * record described.
 *
 * A `/health` 200 with no `instance_id` is an older build: it cannot prove it
 * is the daemon we found, so it is refused here and reaches adoption only
 * through the legacy fallback in `backend-service.ts`, which is logged and
 * deprecated (design §8). Everything else - a 200 that names a different
 * instance, a non-JSON body, a connection refused - is a named rejection.
 */
export async function probeIdentity(
	address: string,
	expectedInstanceId: string,
	options: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<IdentityProbe> {
	const fetchImpl = options.fetchImpl ?? fetch;
	try {
		const response = await fetchImpl(new URL(HEALTH_PATH, address), {
			method: "GET",
			headers: { Accept: "application/json" },
			redirect: "error",
			signal: AbortSignal.timeout(options.timeoutMs ?? PROBE_TIMEOUT_MS),
		});
		if (response.status !== 200) {
			return {
				outcome: "not-a-daemon",
				detail: `${HEALTH_PATH} answered ${response.status}`,
			};
		}
		let payload: unknown;
		try {
			payload = await response.json();
		} catch (error) {
			// fetch resolves at headers. A body that never finished is still a
			// transport miss, not an answered contradiction of our attachment.
			if (!(error instanceof SyntaxError)) throw error;
			return {
				outcome: "not-a-daemon",
				detail: `${HEALTH_PATH} answered 200 with a body that is not JSON`,
			};
		}
		const identity = readIdentity(payload);
		if (!identity) {
			return {
				outcome: "not-a-daemon",
				detail: `${HEALTH_PATH} answered 200 without an instance_id`,
			};
		}
		if (identity.instanceId !== expectedInstanceId) {
			return {
				outcome: "identity-mismatch",
				detail: `answered instance_id ${identity.instanceId} but the record names ${expectedInstanceId}`,
				identity,
			};
		}
		return { outcome: "identified", identity };
	} catch (error) {
		return {
			outcome: "unreachable",
			cause: classifyUnreachable(error),
			detail: error instanceof Error ? error.message : String(error),
		};
	}
}

/** Version separators: `1.2.3`, `1.2.3-rc1` and `1.2.3+build` all compare. */
const VERSION_SEPARATOR = /[.+-]/;

/** Numeric semver comparison; unparsable components compare as 0. */
export function compareVersions(a: string, b: string): number {
	const parse = (value: string) =>
		value
			.split(VERSION_SEPARATOR)
			.slice(0, 3)
			.map((part) => Number.parseInt(part, 10) || 0);
	const left = parse(a);
	const right = parse(b);
	for (let i = 0; i < 3; i++) {
		if (left[i] !== right[i]) return left[i] - right[i];
	}
	return 0;
}

/**
 * Rank valid candidates, best first (design §3.5).
 *
 * The order encodes the complaint that produced this work: the app used to
 * prefer its own bundled venv, so "the same install as your CLI runs" outranks
 * "the newest process". Newer version, then `source_ref`, then newest
 * `started_at` break ties, and a candidate pinned by the configured URL always
 * sorts last - the variable is a fallback address, never a preference.
 */
export function compareCandidates(
	a: DiscoveredDaemon,
	b: DiscoveredDaemon,
	preferredPrefix: string | null,
): number {
	// The CLI's own install first: it is the strongest statement about which
	// daemon a user means, and it is the preference this whole change exists to
	// restore (the app used to prefer its bundled venv). It outranks the
	// configured-address demotion below rather than fighting it, because a daemon
	// that is BOTH the CLI's install and the configured address is not a
	// demotion case at all.
	const sameInstall = (candidate: DiscoveredDaemon) =>
		preferredPrefix !== null &&
		preferredPrefix !== "" &&
		candidate.record.prefix === preferredPrefix;
	if (sameInstall(a) !== sameInstall(b)) return sameInstall(a) ? -1 : 1;
	// Then a daemon the app FOUND before one the configured URL merely names.
	if (a.source !== b.source) return a.source === "record" ? -1 : 1;
	const byVersion = compareVersions(b.record.version, a.record.version);
	if (byVersion !== 0) return byVersion;
	if (a.record.source_ref !== b.record.source_ref) {
		return a.record.source_ref < b.record.source_ref ? 1 : -1;
	}
	return b.record.started_at - a.record.started_at;
}

export function rankCandidates(
	candidates: DiscoveredDaemon[],
	preferredPrefix: string | null,
): DiscoveredDaemon[] {
	return [...candidates].sort((a, b) =>
		compareCandidates(a, b, preferredPrefix),
	);
}

/**
 * Discover the daemons on this machine, ranked.
 *
 * One pass, in the order the rules need each other: enumerate, drop what cannot
 * be dialed, drop what cannot be identified, rank what is left, and report the
 * configured address separately (as a rejection or as a last-ranked candidate)
 * so a wrong pick is diagnosable from the log alone.
 */
export async function discoverDaemons(
	options: DiscoverOptions = {},
): Promise<DiscoveryResult> {
	const env = options.env ?? process.env;
	const now = options.now ?? Date.now;
	const log = options.log ?? (() => {});
	const dir = serveRunDir(env);
	const { files, problem } = readServeRecords(dir);
	const rejected: DiscoveryRejection[] = [];
	const reapable: string[] = [];
	const wedged: WedgedRecord[] = [];
	const candidates: DiscoveredDaemon[] = [];
	const configuredUrl = options.configuredUrl ?? null;
	const configuredAddress = normaliseAddress(configuredUrl);

	log(`[discovery] record directory ${dir} (${files.length} record(s))`);

	for (const entry of files) {
		if (!entry.record) {
			rejected.push({
				subject: entry.file,
				reason:
					entry.problem === "unparseable"
						? "unparseable-record"
						: entry.problem === "unreadable"
							? "unreadable-record"
							: "malformed-record",
				detail: `record ${entry.problem}; not a candidate`,
			});
			continue;
		}
		const record = entry.record;
		if (record.started_at * 1000 > now() + CLOCK_SKEW_TOLERANCE_MS) {
			rejected.push({
				subject: entry.file,
				reason: "clock-skew",
				detail: `started_at is ${Math.round((record.started_at * 1000 - now()) / 1000)}s in the future`,
			});
			continue;
		}
		const at = now();
		const liveness = recordPidLiveness(record, at);
		const health = classifyRecord(record, at, liveness);
		if (health === "stale") {
			// Dead pid AND an aged heartbeat: the file outlived the process.
			rejected.push({
				subject: entry.file,
				reason: "pid-dead",
				detail: `pid ${record.pid} is gone and the heartbeat is ${Math.round((now() - record.heartbeat_at * 1000) / 1000)}s old`,
			});
			reapable.push(entry.file);
			continue;
		}
		if (health === "wedged") {
			// Not attachable and not reapable, for one of two reasons, and the log has
			// to name which one it is: a LIVE pid whose heartbeat stopped, or a pid that
			// is GONE with a heartbeat too fresh to justify reaping it. It is also the
			// reason no candidate exists, so it is named to the caller as its own fact
			// rather than left inside `blocksSpawn` - a surface told only "blocked"
			// renders a daemon that is running as an outage.
			const ageSeconds = Math.round((at - record.heartbeat_at * 1000) / 1000);
			rejected.push({
				subject: entry.file,
				reason: "wedged",
				detail:
					liveness === "alive"
						? `pid ${record.pid} is alive but its heartbeat is ${ageSeconds}s old`
						: `pid ${record.pid} is gone and its heartbeat is only ${ageSeconds}s old, so the record is too fresh to reap`,
			});
			wedged.push({
				file: entry.file,
				pid: record.pid,
				alive: liveness === "alive",
			});
			continue;
		}
		const address = recordAddress(record);
		const probe = await probeIdentity(address, record.instance_id, {
			timeoutMs: options.timeoutMs,
			fetchImpl: options.fetchImpl,
		});
		if (probe.outcome !== "identified") {
			rejected.push({
				subject: entry.file,
				reason:
					probe.outcome === "unreachable"
						? "unreachable"
						: probe.outcome === "not-a-daemon"
							? "not-a-daemon"
							: "identity-mismatch",
				detail: `${address}: ${probe.detail}`,
			});
			continue;
		}
		if (probe.identity.pid !== record.pid) {
			rejected.push({
				subject: entry.file,
				reason: "identity-mismatch",
				detail: "The answering PID does not match the record.",
			});
			continue;
		}
		candidates.push({
			address,
			record,
			file: entry.file,
			health,
			source: address === configuredAddress ? "configured" : "record",
			identity: probe.identity,
		});
		log(
			`[discovery] candidate ${address} pid ${record.pid} v${record.version} prefix ${record.prefix || "(unknown)"}${address === configuredAddress ? " (configured URL)" : ""}`,
		);
	}

	const ranked = rankCandidates(candidates, options.preferredPrefix ?? null);

	/*
	 * The configured address, after enumeration: it is reported even when it is
	 * not a candidate. Its whole purpose is to explain a user's "my server is
	 * right there" - so if something answers at that address and is not the
	 * daemon a record describes, that fact belongs in the log with its reason
	 * rather than being silently ignored. It never ADMITS anything: a listener
	 * that answers 200 without the record's instance_id is precisely the old
	 * bug (`:8080`, a dev server eleven releases behind, accepted as "the
	 * backend"), and it stays refused here.
	 */
	if (
		configuredAddress &&
		!candidates.some((c) => c.address === configuredAddress)
	) {
		// A record already named this address and the rules above refused it: the
		// rejection is on the list with its reason and its own detail, and probing
		// again would only repeat the same answer. Only an address NO record
		// describes is probed here - and then only to name what answered.
		const named = files.some(
			(entry) =>
				entry.record && recordAddress(entry.record) === configuredAddress,
		);
		if (!named) {
			const probe = await probeUnidentified(configuredAddress, {
				timeoutMs: options.timeoutMs,
				fetchImpl: options.fetchImpl,
			});
			rejected.push({
				subject: configuredAddress,
				reason: probe.reason,
				detail: probe.detail,
			});
		}
	}

	const result: DiscoveryResult = {
		candidates: ranked,
		rejected,
		picked: ranked[0] ?? null,
		reapable,
		wedged,
		noRecordsAtAll: files.length === 0,
		// A dead PID is positive evidence; timeout, malformed JSON or a stopped
		// heartbeat is not. Do not spawn over an address a record says is held. The
		// liveness question is asked the way `registry.py::scan` asks it, so a
		// zombie record is dead here too and cannot block spawning forever.
		//
		// SCOPED TO THE CONFIGURED ADDRESS (2026-09-23). It used to be scoped to the
		// ROOT - any record anywhere in this config root with a non-dead pid - which
		// forbade the spawn onto the address this app was actually configured for
		// because something else in the root had a live record. `addressHoldsLiveRecord`
		// is the same predicate for the addresses this app may also spawn on, so the
		// per-address gate in `backend-service.ts` and this verdict cannot disagree.
		// A caller that names NO address gets the old root-wide answer instead
		// (`anyRecordHoldsSomething`): there is then no address this verdict can call
		// free, and answering "free" on no evidence is the direction this module never
		// takes. The unparseable record lives in that arm for the same reason - it
		// cannot be attributed to an address at all - and what it used to stand for, a
		// daemon holding a port and not answering, is now asked directly of the port by
		// the spawn gate's own occupancy probe.
		blocksSpawn:
			problem === "unreadable" ||
			(configuredAddress === null
				? anyRecordHoldsSomething(files, now())
				: recordsHolding(files, configuredAddress, now()).length > 0),
	};
	for (const rejection of rejected) {
		log(
			`[discovery] rejected ${rejection.subject}: ${rejection.reason} (${rejection.detail})`,
		);
	}
	log(
		result.picked
			? `[discovery] picked ${result.picked.address} (pid ${result.picked.record.pid}, v${result.picked.record.version}, ${result.picked.source})`
			: `[discovery] no valid daemon among ${files.length} record(s)${problem ? ` (directory ${problem})` : ""}`,
	);
	return result;
}

/**
 * `http://127.0.0.1:1111`, normalised so address comparisons are exact - the scheme
 * implied, the port defaulted, the trailing path dropped, and the host folded to one
 * spelling for one listener (`canonicalHost`).
 */
export function normaliseAddress(
	url: string | null | undefined,
): string | null {
	if (!url) return null;
	try {
		const parsed = new URL(url);
		/*
		 * A SCHEMELESS `host:port` IS NOT AN ADDRESS (agent round 2, N2). `new URL`
		 * reads `localhost:1111` as scheme `localhost:` with an empty host and the
		 * default port, and the first version of this function returned that - as
		 * `localhost://:80` - looking like an address the record comparison could
		 * trust. No hostname means no address: refuse rather than invent one.
		 */
		if (!parsed.hostname) return null;
		const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
		return addressOf(
			parsed.protocol,
			canonicalHost(parsed.hostname),
			Number(port),
		);
	} catch {
		return null;
	}
}

/**
 * Probe an address we have no record for, purely to name what is there.
 *
 * Used for the configured URL when no record describes it: the answer decides
 * whether the log says "nothing is listening" or "something answered and it is
 * not the daemon this app discovered".
 */
export async function probeUnidentified(
	address: string,
	options: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<{
	reason: RejectionReason;
	cause?: UnreachableCause;
	/**
	 * The answering daemon's identity, when it published one. Carried so a caller
	 * that must NAME what it found - the spawn gate, whose whole job is telling
	 * "a daemon is here" from "nothing is here" - does not have to probe a second
	 * time to learn the pid and version it is about to log.
	 */
	identity?: HealthIdentity;
	detail: string;
}> {
	const fetchImpl = options.fetchImpl ?? fetch;
	try {
		const response = await fetchImpl(new URL(HEALTH_PATH, address), {
			method: "GET",
			headers: { Accept: "application/json" },
			redirect: "error",
			signal: AbortSignal.timeout(options.timeoutMs ?? PROBE_TIMEOUT_MS),
		});
		if (response.status !== 200) {
			/*
			 * Its own reason, and NOT `not-a-daemon`: this arm is what let a daemon
			 * that is starting up, unhealthy or shutting down - and a proxy fronting
			 * one - be read as "the port is free", because `not-a-daemon` is the one
			 * answer the spawn gate passes through (review round 1, F-2). A status
			 * is not an identity, but it IS an occupant: the socket is bound, so a
			 * child spawned onto it dies on `[Errno 48]` and the credential for
			 * whatever is serving there has already been overwritten by the time it
			 * does. `not-a-daemon` keeps its own, narrower meaning - a 200 that names
			 * no instance - which stays passable on purpose.
			 */
			return {
				reason: "unready-answer",
				detail: `${HEALTH_PATH} answered ${response.status} and no record describes this address`,
			};
		}
		const payload = await response.json().catch((error) => {
			if (!(error instanceof SyntaxError)) throw error;
			return null;
		});
		const identity = readIdentity(payload);
		if (identity) {
			return {
				reason: "identity-mismatch",
				identity,
				detail: `a daemon answered but no serve record describes ${address}, so it cannot be proven to be the one this app found`,
			};
		}
		return {
			reason: "not-a-daemon",
			detail: `${HEALTH_PATH} answered 200 with no instance_id; not a local-operator daemon`,
		};
	} catch (error) {
		return {
			reason: "unreachable",
			cause: classifyUnreachable(error),
			detail: error instanceof Error ? error.message : String(error),
		};
	}
}

/**
 * Reap records whose process is gone - by MOVING them aside, as the backend's
 * own reaper does, and never by deleting them.
 *
 * Guarded three ways, because this is the one place this module writes
 * anything: the pid must be dead, the heartbeat must be aged past the timeout,
 * and the file must still parse as the record it was classified from. A daemon
 * that republished in the meantime - including one whose pid the OS reused -
 * keeps its record: the guard is that a RE-READ record which re-classifies as
 * live is left alone. The cost of not reaping is one stale file, the cost of
 * reaping wrongly is a daemon nobody can find.
 *
 * `registry.py::_reap_dead_record` keeps the same evidence in
 * `<run dir>/reaped/<pid>.json`, keyed by pid and replaced rather than
 * uniquified, so a death the backend would have left diagnosable stays
 * diagnosable when this app is the one that noticed. The delete is the
 * fallback for a sidecar that cannot be written (a full disk, a read-only
 * root), matching the backend: losing the evidence beats failing discovery on
 * exactly the machine under stress.
 */
export function reapStaleRecords(reapable: string[]): string[] {
	const reaped: string[] = [];
	for (const file of reapable) {
		try {
			const entry = parseRecord(
				JSON.parse(fs.readFileSync(file, "utf8")),
				file,
			);
			if (!entry.record) continue;
			if (
				Date.now() - entry.record.heartbeat_at * 1000 <=
				HEARTBEAT_TIMEOUT_MS
			) {
				continue;
			}
			const liveness = recordPidLiveness(entry.record, Date.now());
			if (liveness === "alive") continue;
			if (moveRecordAside(file, entry.record.pid)) reaped.push(file);
		} catch {
			// Racing the owning process is normal; a record that vanished under
			// us is already reaped.
		}
	}
	return reaped;
}

/**
 * Move one proven-dead record into the sidecar, falling back to the delete.
 *
 * @returns true when the record no longer occupies the discovery namespace,
 * which is the only thing the caller needs to know.
 */
function moveRecordAside(file: string, pid: number): boolean {
	const sidecar = join(dirname(file), REAPED_DIRNAME);
	try {
		fs.mkdirSync(sidecar, { recursive: true, mode: 0o700 });
		fs.renameSync(file, join(sidecar, `${pid}.json`));
		pruneReaped(sidecar);
		return true;
	} catch {
		try {
			fs.unlinkSync(file);
			return true;
		} catch {
			return false;
		}
	}
}

/**
 * Keep the sidecar bounded: by AGE first, then by COUNT (the backend's order,
 * so a burst of deaths cannot evict today's evidence in favour of yesterday's).
 *
 * Best-effort throughout: this runs inside a discovery sweep, and housekeeping
 * must never be the reason a listing fails.
 */
function pruneReaped(sidecar: string): void {
	try {
		const entries: Array<{ mtime: number; file: string }> = [];
		for (const name of fs.readdirSync(sidecar)) {
			if (!name.endsWith(".json")) continue;
			const file = join(sidecar, name);
			try {
				entries.push({ mtime: fs.statSync(file).mtimeMs, file });
			} catch {
				// Already gone: nothing to bound.
			}
		}
		const cutoff = Date.now() - REAPED_MAX_AGE_MS;
		const fresh = entries.filter((entry) => {
			if (entry.mtime < cutoff) {
				unlinkQuietly(entry.file);
				return false;
			}
			return true;
		});
		fresh.sort((a, b) => a.mtime - b.mtime);
		for (const entry of fresh.slice(
			0,
			Math.max(0, fresh.length - REAPED_MAX_FILES),
		)) {
			unlinkQuietly(entry.file);
		}
	} catch {
		// Housekeeping is best-effort.
	}
}

function unlinkQuietly(file: string): void {
	try {
		fs.unlinkSync(file);
	} catch {
		// Already gone.
	}
}

/** An origin a claim may declare: a plain `http(s)` origin, nothing else. */
const DECLARABLE_ORIGIN = /^https?:\/\//;

export type ClaimOutcome =
	| { outcome: "claimed"; origins: string[] }
	| { outcome: "already-claimed"; status: number }
	| { outcome: "wrong-key"; status: number }
	/**
	 * The route is absent: this daemon predates the pairing handshake.
	 *
	 * Its own outcome rather than one more `refused`, because `404` is the ONE
	 * refusal a status names unambiguously - the daemon's own contract for
	 * `/v1/desktop/claim` lists 403/400/409/503/401 and never 404
	 * (`local_operator/server/desktop.py`) - and because it is the fact that
	 * separates "this server is old" from "this server refused me", which are two
	 * different sentences with two different remedies (design § 1.6, § 2 S3).
	 */
	| { outcome: "no-handshake"; status: number }
	| { outcome: "refused"; status: number; detail: string }
	| { outcome: "unreachable"; detail: string };

/**
 * Claim the desktop plane on a daemon this app did NOT start.
 *
 * The key comes from that daemon's 0600 record, which only this account can
 * read; it is used as the bearer and is never logged, returned or forwarded
 * anywhere. Two rules the backend enforces and this caller must respect:
 * a claim carrying `Sec-Fetch-Site` (a page) is refused even with the key, and
 * the origins it installs must be plain `http(s)` origins - `"null"` (an
 * opaque `file://` document) and `"*"` are refused as declarations, so neither
 * is ever sent.
 *
 * `409` is the latch: somebody already governs this plane, and the right answer
 * is to talk to it with the key we hold rather than to fight for it. `401`
 * means the key we read is not the key this daemon published (a record from
 * the previous process), and `503` means the daemon never published one.
 */
export async function claimDesktopPlane(
	address: string,
	claimKey: string,
	options: {
		origins?: string[];
		timeoutMs?: number;
		fetchImpl?: typeof fetch;
	} = {},
): Promise<ClaimOutcome> {
	const fetchImpl = options.fetchImpl ?? fetch;
	const declared = (options.origins ?? []).filter(
		(origin) =>
			origin !== "null" && origin !== "*" && DECLARABLE_ORIGIN.test(origin),
	);
	try {
		const response = await fetchImpl(new URL(CLAIM_PATH, address), {
			method: "POST",
			headers: {
				Accept: "application/json",
				"Content-Type": "application/json",
				Authorization: `Bearer ${claimKey}`,
			},
			// The body is `{}` plus the renderer's origin when there is one to
			// declare. A native caller has no Origin of its own, which is exactly
			// why the declared list exists.
			body: JSON.stringify(declared.length > 0 ? { origins: declared } : {}),
			redirect: "error",
			signal: AbortSignal.timeout(options.timeoutMs ?? PROBE_TIMEOUT_MS * 5),
		});
		if (response.ok) {
			return { outcome: "claimed", origins: declared };
		}
		if (response.status === 409)
			return { outcome: "already-claimed", status: 409 };
		if (response.status === 401) return { outcome: "wrong-key", status: 401 };
		// The route itself is missing, which names an INSTALL, not a credential: the
		// daemon is older than the handshake. `desktop.py`'s own contract for this
		// route never answers 404, so nothing else can be meant by it.
		if (response.status === 404)
			return { outcome: "no-handshake", status: 404 };
		return {
			outcome: "refused",
			status: response.status,
			detail: `claim refused with ${response.status}`,
		};
	} catch (error) {
		return {
			outcome: "unreachable",
			detail: error instanceof Error ? error.message : String(error),
		};
	}
}

/**
 * Read `desktop_available` from a daemon's capability report.
 *
 * A `401`/`403`/`503` here is a CAPABILITY answer, not a liveness one: it says
 * this app may not use those controls, and saying "server down" for it is the
 * conflation this whole change is about. The caller keeps its connection state
 * untouched and reports the capability separately.
 */
export async function readDesktopAvailable(
	address: string,
	options: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<{ available: boolean | null; status: number | null }> {
	const fetchImpl = options.fetchImpl ?? fetch;
	try {
		const response = await fetchImpl(new URL(CAPABILITIES_PATH, address), {
			method: "GET",
			headers: { Accept: "application/json" },
			redirect: "error",
			signal: AbortSignal.timeout(options.timeoutMs ?? PROBE_TIMEOUT_MS),
		});
		if (!response.ok) return { available: null, status: response.status };
		const payload = (await response.json().catch(() => null)) as {
			result?: { desktop_available?: unknown };
		} | null;
		const flag = payload?.result?.desktop_available;
		return { available: flag === true, status: response.status };
	} catch {
		return { available: null, status: null };
	}
}
