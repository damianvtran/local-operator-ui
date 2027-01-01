import {
	exec,
	execFile,
	execFileSync,
	spawn,
	spawnSync,
} from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	constants,
	accessSync,
	closeSync,
	createReadStream,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	statfsSync,
	writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import * as https from "node:https";
import { homedir, tmpdir } from "node:os";
import * as path from "node:path";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import * as zlib from "node:zlib";
import {
	net,
	type BrowserWindow,
	type IpcMainInvokeEvent,
	Notification,
	app,
	ipcMain,
	powerMonitor,
} from "electron";
import * as electron from "electron";
import {
	CancellationToken,
	type UpdateInfo,
	autoUpdater,
} from "electron-updater";
import type { AppUpdaterEvents } from "electron-updater/out/AppUpdater";
import { t } from "../i18n";
import { currentLocaleState, isLanguageTag } from "../i18n/locale";
import type { CombinedUpdateResult } from "../shared/combined-update";
import {
	type DriftAbsence,
	type DriftRestartHold,
	type ServingWorkState,
	backendVersionDrift,
	driftInstallReading,
	driftRestartDecision,
	servingInstallReadings,
} from "./backend-version-drift";
import type { BackendServiceManager } from "./backend/backend-service";
import type { IdleStopResult } from "./backend/desktop-idle-update";
import { applyHoldLocale } from "./main-locale";
import {
	isOvernightUpdateAllowed,
	overnightTargets,
	runOvernightCutover,
} from "./overnight-update-policy";
import {
	readOvernightUpdatePreference,
	writeOvernightUpdatePreference,
} from "./overnight-update-preference";
import {
	type UpdateReport,
	type UpdateReportFailureKind,
	type UpdateReportFailureStep,
	daemonMoveOutcome,
	parseUpdateReport,
	runtimeStragglerCount,
	serveMovedOntoBuild,
} from "./update-rollover";

import {
	stripErrorPrefixes,
	transientTransportCode,
} from "../shared/transport-failure";
import type { FleetRosterRow } from "./backend-version-drift";
import { LocalOperatorStartupMode } from "./backend/backend-service";
import { apiConfig, launchEnv } from "./backend/config";
import {
	FLEET_DRAIN_BUDGET_MS,
	FLEET_DRAIN_POLL_MS,
	FLEET_RETIRE_GRACE_MS,
	FLEET_RETIRE_SETTLE_MS,
	type FleetDrainOutcome,
	type FleetReengageResult,
	displacedSessions,
	fleetDrainRefusalSentence,
	isLiveRow,
	reengageDisplacedSessions,
	sessionHasRuntime,
	unionFleetSnapshots,
	waitForFleetIdle,
} from "./backend/fleet-drain";
import { LogFileType, logger } from "./backend/logger";
import {
	type ManagedUpdateOutcome,
	OvernightPromotionDeferred,
	managedPythonRoot,
	publishedBackendVersion,
	readManagedSelection,
	retainManagedOvernightPredecessors,
	updateManagedPython,
} from "./backend/managed-python";
import { managedPythonOptions } from "./backend/managed-python-options";
import {
	NOTIFICATIONS_ENV,
	resolveNotificationLaunch,
} from "./backend/notification-launch";
import {
	SESSION_ENGAGE_BEAT_MS,
	SESSION_ENGAGE_HOLD_MS,
	SESSION_ENGAGE_OPEN_MS,
	engageSessionThroughStream,
} from "./backend/session-engage";
import { setupFailureCause } from "./backend/setup-failure-causes";
import {
	legacyEnvironmentReport,
	legacyEnvironmentsAllowAppUpdate,
	legacyVenvPaths,
	managedSupportRoot,
	managedVenvPath,
} from "./backend/venv-paths";
import {
	GROUP_EXIT_WAIT_MS,
	isInstallGroupAlive,
	readProcessStartStamp,
	runInOwnProcessGroup,
	waitForInstallGroupGone,
} from "./install-group-run";
import { notificationSoundOptions } from "./notification-sound";
import {
	ensureVenvBytecodeGuard,
	hasInBundlePythonRuntime,
	withPythonBytecodeCache,
} from "./python-bytecode-cache";
import {
	type ServerReleaseNotes,
	fetchServerReleaseNotes,
} from "./server-release-notes";
import {
	serverUpdateFailureSentence,
	stripFailureSentence,
} from "./server-update-copy";
import {
	type UpdateChannelStatus,
	type UpdateCheckVerdict,
	isReadableVersion,
	readPypiReleaseBody,
	readPypiSimpleIndexStatus,
	serverChannelVerdict,
	updateCheckVerdict,
} from "./update-check-verdict";
import {
	type BytecodeHealResult,
	type InstallBlock,
	type InstallFailurePayload,
	type InstallIdentity,
	type InstallInFlightPayload,
	type InstallJobState,
	type InstallLaunchHoldNotice,
	type InstallLiveness,
	type InstallProgressPhase,
	type LastInstallAttempt,
	type PendingInstallMarker,
	type SealBlockContext,
	type SealProbe,
	type SealVerdict,
	type SourceMarkerState,
	type StagedSignatureFacts,
	type UpdateFileMetadata,
	appBundleFromExecutable,
	buildPipRescueCommand,
	buildPipUpgradeCommand,
	buildWatchdogPlan,
	classifyGlobalInstall,
	clearLastInstallAttempt,
	clearPendingInstallMarker,
	clearPendingServerUpdateMarker,
	compareVersions,
	didSourceRebuildLand,
	didUpgradeLand,
	diskImageLaunchBlock,
	evaluateBundleSeal,
	evaluateLaunchDuringInstall,
	evaluatePendingInstall,
	evaluatePendingServerUpdateMarker,
	healPythonBytecode,
	installAttemptSupersededBy,
	installDiagnosisLines,
	installFailurePayload,
	installInFlightPayload,
	installJobState,
	installLaunchHoldNotice,
	installLivenessNow,
	installLivenessText,
	installPointerPath,
	installedBundleSealBlock,
	installerSearchPath,
	isDiskImageLaunch,
	isInstallInFlight,
	isSourceBuildRef,
	matchArtifactMetadata,
	measureDirectoryBytes,
	moveToApplications,
	parsePipShowVersion,
	parseSealViolations,
	pendingInstallMarkerPath,
	pendingServerUpdateMarkerPath,
	readFreeBytes,
	readInstallIdentity,
	readLastInstallAttempt,
	readPendingInstallMarker,
	readPendingServerUpdateMarker,
	readSourceMarkerState,
	reapFailedInstall,
	reapStagedTree,
	recordInstallFailure,
	requiredDiskBytes,
	resolveCommandPath,
	resolveDistributionMarkers,
	resolveGlobalConsoleScript,
	resolveGlobalInstallPlan,
	resolveStagedArtifactPath,
	shipItCacheDir,
	shipItJobLabel,
	shouldAttemptPipRescue,
	stagedSignatureBlock,
	updateFeatureLevel,
	verifyStagedArtifact,
	watchdogIsOurs,
	watchdogSignals,
	watchdogSwapTarget,
	writePendingInstallMarker,
	writePendingServerUpdateMarker,
	zipListingHasEmbeddedProfile,
	zipMainExecutableEntry,
} from "./update-install";
import {
	type TransferUpdateOperation,
	acquireUpdateOperation,
	currentUpdateOperation,
	runUpdateOperation,
} from "./update-operation";
import {
	DITTO_PATH,
	EXTRACTION_TIMEOUT_MS,
	INSTALLER_TOKEN,
	STAY_CLOSED_SHIPIT_ELECTRON_VERSION,
	type StagedBundleReading,
	buildInstallerSpawn,
	evaluateStagedBundle,
	extractionArguments,
	installerElsewhere,
	installerLogPath,
	sameVolume,
	shipItPathInBundle,
	shipItStatePlist,
	stagingStatePath,
	updateStagingDir,
	updateStagingRoot,
} from "./update-shipit";

// Regex constants for performance (moved to top-level)
const VERSION_LINE_REGEX = /Version:\s*([^\n]+)/;
const VERSION_CLEAN_REGEX = /^v/i;
const BETA_VERSION_REGEX = /v\d+\.\d+\.\d+\.beta\.\d+/;

/**
 * The separator `lipo -archs` prints between architectures.
 *
 * Top level for the reason the two above are: it is read once per staged bundle
 * rather than per call, and this module's lint turns a regex literal inside a
 * function into a warning.
 */
const ARCHITECTURE_SEPARATOR_REGEX = /\s+/;

/**
 * How long one `<resolved console path> update` may take before it is stopped.
 *
 * A cold `lop update` on this machine is ~47s of install plus ~15s of daemon
 * refresh; the budget is the point at which the app stops WAITING, not the point
 * at which the updater stops working - which is why the verdict keeps its own
 * honesty about a group that survived the stop (`runInOwnProcessGroup`). It is
 * also what the durable record's deadline is derived from, so the two cannot
 * drift apart.
 */
const GLOBAL_UPDATE_TIMEOUT_MS = 15 * 60 * 1000;

/**
 * How long one `lop-update` rebuild may take before it is stopped.
 *
 * Longer than the entry point's, because it is doing more: `lop-update` archives
 * the checkout's ref into a snapshot, builds a wheel from it, and reinstalls the
 * tool - minutes of real work on a cold cache, where `<console path> update`
 * mostly moves a pointer. The budget is still bounded, and the group stop still
 * applies: an expired budget stops the group rather than the direct child.
 */
const SOURCE_REBUILD_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * How long the Windows swap rollback may take before it is stopped.
 *
 * Restoring the last accepted swap tree is a rename and a health check, far cheaper
 * than the install it undoes - so it gets its own shorter budget rather than
 * inheriting the install's 15 minutes, and it still runs through the bounded
 * process-tree stop if it hangs.
 */
const WINDOWS_ROLLBACK_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * The SIGTERM grace the update fallback's restart gives the daemon it stops.
 *
 * THE DRAIN IS BOUNDED HERE BECAUSE THE SERVER'S IS NOT (2026-09-30). On
 * shutdown uvicorn waits for every open connection - its own log says so
 * ("Waiting for connections to close"), and the wait has no deadline on the
 * serving side - and the measured cost of the restart leg's stop was ~10 s of
 * exactly that, ended by the app's escalation. Half the ordinary restart grace
 * keeps a quiet daemon's graceful exit intact (it exits in well under a
 * second) while bounding a draining one: the same SIGTERM -> grace -> SIGKILL
 * escalation stays, only the wait before it is shorter. Nothing in flight is
 * cut by ending a drain early: the sessions are detached runtimes, and this
 * stop is only ever reached when the serve reload could not be proven to have
 * landed, so the process being stopped was about to be replaced anyway.
 */
const UPDATE_RESTART_STOP_GRACE_MS = 5_000;

/** A reverse-DNS bundle identifier, and nothing else. */
const BUNDLE_ID_REGEX = /^[\w.-]+$/;

/**
 * Where electron-updater's cache directory name lives in `app-update.yml`, and
 * what a directory name may look like (2026-10-11 cache hygiene).
 *
 * One key on one line - parsed rather than pulling in a YAML dependency for a
 * package that is the updater's transitive dependency, not ours - and the name
 * is deliberately narrow because it is joined onto a cache path this app's
 * reaper DELETES inside: a value with a `..` or a separator in it is refused
 * rather than trusted.
 */
const APP_UPDATE_CACHE_DIR_NAME_REGEX =
	/^updaterCacheDirName:[ \t]*(\S+)[ \t]*$/m;
const CACHE_DIR_NAME_OK_REGEX = /^[A-Za-z0-9._-]+$/;

/** The pending artifacts the updater-cache reap may remove (never directories). */
const UPDATER_CACHE_PENDING_FILE_REGEX = /\.zip$/i;

/**
 * Bound keeping background desktop pre-staging out of the initial 3 s startup
 * check burst (and overridable via constructor options for deterministic tests).
 */
const BACKGROUND_PRESTAGE_INITIAL_DELAY_MS = 30_000;

/**
 * How often a live install is re-checked while the app is open, in ms.
 *
 * ShipIt either swaps or aborts within a couple of minutes of the app coming
 * back - it asks "is any instance of the app running?" as its last validation -
 * so this is the delay between the panel saying the update is still going and
 * the user hearing the truth. It is not the bound: `isInstallInFlight` stops
 * calling a marker current after `PENDING_INSTALL_RECENCY_SECONDS`, and the
 * first re-check past that point evaluates as a failure and ends the loop.
 */
const INSTALL_IN_FLIGHT_RECHECK_MS = 10_000;

/** What `launchctl remove` prints when the job is not loaded. */
const LAUNCHCTL_NOT_LOADED_REGEX = /could not find|no such process/i;

/**
 * The free space an app-owned publish needs before it starts (review R2).
 *
 * WHY A REFUSAL RATHER THAN A SMALLER CLAIM: this is the only path in the product
 * that spends a second environment's worth of bytes on a volume the user is also
 * working on, and the cost is paid in three places at once - a `ditto` of the
 * signed runtime (~44 MB), a fresh environment (~105-157 MB), and the wheel closure
 * re-downloaded into `TMPDIR` on the same volume because the install command
 * carries `--no-cache-dir` (~150 MB). QA measured ~150 MB of headroom for the
 * publish itself on this machine and the install's closure is the same order again,
 * which is where the 450 MB comes from: the measured cost plus the download, so a
 * volume that clears this number is not one that fills half-way through a write.
 *
 * A failure without it is safe - no flip happens - but it is not actionable: the
 * user gets the generic "did not install" over a disk they could have fixed first.
 * The number is a REFUSAL threshold, not a requirement of the mechanism, so it is
 * deliberately above the measurement rather than equal to it.
 */
const APP_OWNED_PUBLISH_HEADROOM_BYTES = 450 * 1024 * 1024;

/**
 * How long `codesign --verify` gets on the installed bundle.
 *
 * Measured at 6.1 s warm for a 1.0 GiB app, so the old 20 s was not
 * comfortably clear on a cold cache or a slow volume - and a probe that timed
 * out there used to refuse the install for good (review R5).
 */
const SEAL_PROBE_TIMEOUT_MS = 45_000;
const DESIGNATED_REQUIREMENT_LINE = /^(?:# )?designated => (.+)$/gm;

/**
 * How long one step of the staged-artifact signature probe may take.
 *
 * Three local steps run inside it - a zip central-directory listing, the
 * extraction of one ~54 KB member, and one `codesign -d` on that file - and every
 * one of them is measured in milliseconds on the artifact this machine holds. The
 * bound exists so a wedged `unzip` or a `codesign` blocked on something cannot
 * hold the install's pre-flight open, which is the one path the user is waiting on.
 */
const STAGED_SIGNATURE_PROBE_TIMEOUT_MS = 20_000;

/**
 * How long after the window is created the start-up seal pass runs.
 *
 * The same `codesign --verify --deep` the pre-flight runs, over the same bundle,
 * measured at 4.1 s and 4.3 s on the shipped 0.22.2 app on this machine - so it
 * does not belong in the launch path, which is already loading a renderer and
 * starting a backend. Nothing is lost by the delay: the break it repairs is the
 * one the NEXT launch is refused for, and this process is already up.
 */
const STARTUP_SEAL_PROBE_DELAY_MS = 15_000;

/**
 * How long after this machine resumes the wake-armed check runs, in ms.
 *
 * WHY A WAKE ARMS A CHECK AT ALL, and why it waits. The operator's own
 * `update-service.log` and `pmset -g log` pin the reported failure to a DARK
 * WAKE: `2026-09-16 09:03:12 DarkWake from Deep Idle [CDN] : due to
 * smc.sysState.Wake(0x70070000) wifibt ...`, with the feed fetch failing
 * `net::ERR_INTERNET_DISCONNECTED` in the same second, the machine's resolver
 * answering `getaddrinfo ENOTFOUND pypi.org` at the same instant, and airportd
 * reporting `hasAssocToWiFi1 = 0` twelve seconds later - the wake reason itself
 * names the Wi-Fi stack coming back up. The five-minute tick that lands on that
 * instant is a tick that cannot succeed, so the fix is to give the network a
 * moment and then ask once: twenty seconds is past the association the log shows
 * (about twelve) and far inside the next tick.
 *
 * ONE TIMER, never a storm: a second resume while one is armed leaves the
 * existing timer alone, so a night of maintenance wakes cannot accumulate
 * checks - and the check this arms is the ordinary scheduled one, which is
 * silent, so it can never report anything by itself.
 */
const POST_WAKE_CHECK_DELAY_MS = 20_000;

/**
 * How long ONE app-feed fetch attempt may run before it is abandoned, in ms.
 *
 * WHY THIS EXISTS AT ALL, measured. The updater's feed fetch runs through
 * Electron's `net` module, which has no read deadline, and electron-updater
 * exposes no cancel for `checkForUpdates` - so a stalled-but-established
 * connection never settles and nothing downstream ever hears back. The
 * operator hit exactly that at 10:40:31 with the app's "Checking for updates"
 * frame up: the first settle was 2m29.6s later, when the wifi was reset, and
 * the frame had no way out until then (`update-service.log`). This is the
 * bound it gets instead: a fetch that has not answered in this long is
 * abandoned, reported through the transient path the retry ladder already
 * owns, and its late settle can never be read as this check's answer.
 *
 * Thirty seconds sits between the two measured facts: the operator's
 * successful feed reads answer in seconds, and the failure this bounds had not
 * settled in minutes.
 */
const DEFAULT_APP_FEED_DEADLINE_MS = 30_000;

/**
 * How long an update download may make NO progress before it is cancelled, in ms.
 *
 * The same class of bound, one stage later: `downloadUpdate` accepts a
 * cancellation token but carries no deadline of its own, so a download whose
 * connection stalls after the first bytes sits on "Downloading..." for as long
 * as the connection does. Progress is the liveness signal - `download-progress`
 * fires per chunk and the progress handler resets this watchdog - so this is
 * the gap between two chunks, not the length of the download.
 *
 * Ninety seconds rather than thirty because a download is megabytes (not one
 * JSON read) and a slow-but-alive start is ordinary; the settle that follows a
 * stall is the failure path the user asked for, and the install path behind it
 * already carries its own much longer watchdogs (600s/1800s).
 */
const DEFAULT_DOWNLOAD_STALL_TIMEOUT_MS = 90_000;

/**
 * How long the PyPI version read may take, in ms.
 *
 * The read runs inside `checkForAllUpdates`, which is SEQUENTIAL - the server
 * channel's wait is added to the app channel's - and `https.get` with no
 * `timeout` has no bound at all, so a stalled read can hold the whole check's
 * window open behind a fetch that has already finished. One JSON document from
 * pypi.org; a read that cannot answer in ten seconds is not going to answer
 * usefully.
 */
const PYPI_VERSION_READ_TIMEOUT_MS = 10_000;

/**
 * Upper bound on compressed and decompressed bytes accepted from any single
 * PyPI metadata response (`/pypi/local-operator/json`, `<V>/json`, or
 * `/simple/local-operator/`). Current uncompressed payloads are ~600 KB;
 * 16 MiB leaves decades of growth headroom while stopping a malformed or
 * hostile gzip bomb from exhausting main-process memory.
 */
const PYPI_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

type PypiDocumentResponse =
	| { ok: true; body: string }
	| { ok: false; kind: "http"; statusCode: number }
	| { ok: false; kind: "transport"; error: Error };

/**
 * The same bound for the npm registry read, which the npx install shape reaches
 * instead of PyPI's.
 *
 * WHY IT EXISTS AT ALL (agent review minor-1, remediation round 1): this read is
 * awaited from `checkForUpdates`'s npx branch, so a stalled registry connection
 * held a non-silent check open with no bound of any kind - the same bug class
 * this PR bounds for the feed, on a rarer install shape. Kept separate from the
 * PyPI constant rather than shared: two reads on two hosts, and a future
 * re-price of one must not silently re-price the other.
 */
const NPM_VERSION_READ_TIMEOUT_MS = 10_000;

/**
 * The failure the network gate hands its caller when the machine never had a network.
 *
 * WHY IT CARRIES A CHROMIUM CODE. This is not an invented error: it is the exact
 * failure a fetch attempted in that state produces - the operator's own log has
 * `net::ERR_INTERNET_DISCONNECTED` at the dark-wake second, from the updater's own
 * executor - so the renderer classifies it with the same shared classifier and
 * paints the same sentence it would paint for the real one. The alternative
 * (inventing a message in the app's own voice) would be a second spelling of one
 * failure, in the module whose whole purpose is having one.
 */
function offlineTransportError(): Error {
	/*
	 * THE MESSAGE NAMES THE GATE, not a failed fetch (review round 3, R3-3). A grep
	 * for this code in the log would otherwise find a line that reads like a request
	 * that went out and came back refused, and a reader chasing it would look for a
	 * dropped connection that never existed. The code stays, because the renderer
	 * classifies and describes it with the shared table; the parenthetical is what
	 * says the check never left the machine.
	 */
	return new Error(
		"net::ERR_INTERNET_DISCONNECTED - the machine reported no network, so no request was made",
	);
}

/**
 * The failure a fetch attempt hands its ladder when the feed never answered.
 *
 * WHY THE `net::ERR_TIMED_OUT` SPELLING. Two readers classify this error, and
 * they must disagree about it in exactly one way:
 *
 * - the attempt ladder RETRIES it, because `transientTransportCode` knows
 *   `net::ERR_TIMED_OUT` as a transient transport failure - the code the
 *   operator's own log carries 24 times for this state;
 * - the LEGACY filter (`shouldFilterUpdateError`) must NOT swallow it. Its
 *   network clause matches the errno spelling `ETIMEDOUT` and does not list
 *   this one - deliberately, and the two strings do not overlap. A filtered
 *   failure is answered as "no updates available", and a check that could not
 *   read the feed must never be told as one that found nothing newer: that is
 *   how a user on a dead network would be told they are up to date.
 */
function feedDeadlineError(deadlineMs: number): Error {
	return new Error(
		`net::ERR_TIMED_OUT - the update feed did not answer within ${Math.round(
			deadlineMs / 1000,
		)}s, so the attempt was abandoned`,
	);
}

/**
 * Run a command and report its exit code rather than throwing on failure.
 *
 * The seal probes need the code and the raw output together: the -67028 that
 * ShipIt reports for a half-replaced bundle is only distinguishable from a
 * missing one by what `codesign` actually printed.
 *
 * `ran` is the second half of that answer, and it is the part that was missing:
 * a timeout, a failure to exec and a probe that died silently all arrived as
 * "exit code 1", which the pre-flight read as "codesign rejected this bundle"
 * and turned into a permanent reinstall message (review R5).
 */
function runCommand(
	command: string,
	args: string[],
	options: {
		timeoutMs?: number;
		/**
		 * Environment for the child, when the default (`process.env`) is wrong for
		 * it. The python spawns pass `pythonSpawnEnv()`; everything else here runs
		 * a macOS tool that wants the inherited environment.
		 */
		env?: Record<string, string | undefined>;
	} = {},
): Promise<{
	exitCode: number;
	stdout: string;
	stderr: string;
	/** False when the process could not be run to a verdict. */
	ran: boolean;
	/** Diagnostic reason when `ran` is false (timeout, spawn error, or silent failure). */
	reason: string | null;
}> {
	const timeoutMs = options.timeoutMs ?? 20000;
	return new Promise((resolve) => {
		execFile(
			command,
			args,
			{
				timeout: timeoutMs,
				maxBuffer: 4 * 1024 * 1024,
				...(options.env ? { env: options.env } : {}),
			},
			(error, stdout, stderr) => {
				const errInfo = error as {
					code?: unknown;
					killed?: boolean;
					signal?: string | null;
				} | null;
				const code = errInfo?.code;
				const killed = errInfo?.killed === true;
				const signal = errInfo?.signal;
				const out = stdout?.toString() ?? "";
				const err = stderr?.toString() ?? "";
				// A timeout (killed) or a process that failed to start (a string
				// code such as ENOENT) produced no verdict about the bundle. A
				// numeric exit with output did.
				const ran =
					!error ||
					(!killed &&
						typeof code === "number" &&
						`${out}${err}`.trim().length > 0);
				let reason: string | null = null;
				if (!ran && error) {
					if (killed) {
						reason = `Command timed out after ${timeoutMs}ms${signal ? ` (${signal})` : ""}`;
					} else if (typeof code === "string") {
						reason = error.message || `Failed to start command (${code})`;
					} else if (typeof code === "number") {
						reason = `Command exited with code ${code} without output`;
					} else {
						reason = error.message || "Command did not complete";
					}
				}
				resolve({
					exitCode: error ? (typeof code === "number" ? code : 1) : 0,
					stdout: out,
					stderr: err,
					ran,
					reason,
				});
			},
		);
	});
}

/**
 * A failed child's own words, as ONE block, for a caller that has to diagnose it.
 *
 * WHY THIS EXISTS (review R6): the app-owned publish turns the installer's failure
 * into an error message, and `setupFailureCause` - the shared table the installer
 * and this path both ask - matches on that message's TEXT. A failure reported as a
 * bare `false` therefore arrived as the app's fixed sentence, which no cause entry
 * matches, so the actionable remedies (disk space first among them) were
 * unreachable for the failures they were written for. The child's `stderr` is the
 * half that carries them: pip and `venv` report the machine's error there while
 * `stdout` carries progress. Both are kept, `stderr` first, because "[Errno 28] No
 * space left on device" is the sentence the reader and the cause table need and the
 * progress log is what makes it interpretable.
 */
function installerOutputOf(run: { stdout: string; stderr: string }): string {
	return [run.stderr.trim(), run.stdout.trim()]
		.filter((part) => part.length > 0)
		.join("\n")
		.trim();
}

/**
 * The update service log, as a path a renderer surface can open.
 *
 * Every failing branch of this service ends with a sentence telling the reader the
 * installer's own output is in the update service log, and until this helper
 * existed the pointer named a file no panel could open: the path is composed in
 * the logger from the platform's user-data location plus the launch's own
 * override, so a renderer could not derive it - and a renderer that guessed would
 * name the operator's file during a scratch agent run (QA U5, design D3/D6). The
 * producer that wrote the log is the party that knows, so it travels on the report.
 */
function serverUpdateLogPath(): string {
	return join(logger.getLogPath(), LogFileType.UPDATE_SERVICE);
}

/**
 * Read a command's trimmed stdout, or null when it fails to run.
 */
function readCommandOutput(command: string, args: string[]): string | null {
	try {
		const output = execFileSync(command, args, {
			encoding: "utf8",
			timeout: 5000,
		});
		return output.trim();
	} catch {
		return null;
	}
}

/**
 * Extract the update bundle into the staging root, without blocking the app.
 *
 * `ditto -x -k` is the tool Squirrel.Mac itself uses, so the tree is the one
 * Apple's own path would have produced - measured to leave the signature intact
 * (`codesign --verify --strict --deep`: `valid on disk`, and `spctl` accepting it
 * as `source=Notarized Developer ID`, with no quarantine attribute anywhere in the
 * tree). The exit status is checked because `ditto` reports a truncated archive
 * that way.
 *
 * `spawn` with an awaited timer rather than `spawnSync` with a timeout, and the
 * difference is the whole point (review MINOR-5): this runs on the main process's
 * own thread, the bound is generous (ten minutes, against a measured ~5 s for the
 * real 152 MB artifact), and the case the bound is for - a wedged `ditto` on a slow
 * or nearly-full volume - is exactly the case where a synchronous call would freeze
 * the app, install panel included, for the entire bound before the refusal was even
 * decided. A hard kill on the way out, because a `ditto` that will not answer must
 * not outlive the decision to stop waiting for it.
 */
export function runExtraction(
	zipPath: string,
	stagingRoot: string,
	/**
	 * The extractor, how long it may take, and an optional abort signal for
	 * preempting background pre-staging. Both command and timeout are arguments
	 * so a test can drive the wedge the bound exists for without waiting ten
	 * minutes for it, and so the timeout is provable rather than asserted in prose.
	 */
	options: { command?: string; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<{ ok: true } | { ok: false; reason: string }> {
	if (options.signal?.aborted) {
		return Promise.resolve({ ok: false, reason: "extraction aborted" });
	}
	const command = options.command ?? DITTO_PATH;
	const timeoutMs = options.timeoutMs ?? EXTRACTION_TIMEOUT_MS;
	return new Promise((resolve) => {
		let settled = false;
		const onAbort = () => {
			killExtractionTree(child.pid, (message) =>
				logger.warn(message, LogFileType.UPDATE_SERVICE),
			);
			finish({ ok: false, reason: "extraction aborted" });
		};
		const finish = (result: { ok: true } | { ok: false; reason: string }) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			options.signal?.removeEventListener("abort", onAbort);
			resolve(result);
		};
		const child = spawn(command, extractionArguments(zipPath, stagingRoot), {
			/*
			 * Its own process group, so the bound below can take down the whole tree.
			 * A kill by pid alone leaves anything the extractor started running, and
			 * this is the one process in the change that is killed rather than waited
			 * for: the same teardown discipline the app applies to its own children,
			 * for the same reason - a half-written staging tree with a live process
			 * inside it is worse than no staging tree.
			 */
			detached: true,
			stdio: ["ignore", "ignore", "pipe"],
		});
		options.signal?.addEventListener("abort", onAbort, { once: true });
		if (options.signal?.aborted) {
			onAbort();
			return;
		}
		let stderr = "";
		child.stderr?.on("data", (chunk: Buffer | string) => {
			stderr += String(chunk);
		});
		const timer = setTimeout(() => {
			logger.warn(
				`The update bundle's extraction did not finish within ${timeoutMs} ms; stopping it.`,
				LogFileType.UPDATE_SERVICE,
			);
			killExtractionTree(child.pid, (message) =>
				logger.warn(message, LogFileType.UPDATE_SERVICE),
			);
			finish({
				ok: false,
				reason: `it was still running after ${timeoutMs} ms`,
			});
		}, timeoutMs);
		child.on("error", (error) => finish({ ok: false, reason: String(error) }));
		child.on("close", (code) =>
			finish(
				code === 0
					? { ok: true }
					: {
							ok: false,
							reason: `ditto exited ${code}${stderr.trim() ? `: ${stderr.trim()}` : ""}`,
						},
			),
		);
	});
}

/**
 * Stop a wedged extraction, and anything it started.
 *
 * The process GROUP (`-pid`) rather than the process: the plan spawns it detached so
 * it leads its own group, and a `ditto` killed by pid alone can leave a child it
 * started still writing into the staging tree. ESRCH on the group - already gone, or
 * never a group leader - falls back to the pid, and a process that is already gone is
 * the outcome this is for, so a second ESRCH is not an error worth reporting as one.
 */
function killExtractionTree(
	pid: number | undefined,
	warn: (message: string) => void,
): void {
	if (pid == null) return;
	try {
		process.kill(-pid, "SIGKILL");
	} catch (groupError) {
		try {
			process.kill(pid, "SIGKILL");
		} catch (error) {
			warn(
				`Could not stop the wedged extraction (pid ${pid}): ${String(error)}`,
			);
		}
		void groupError;
	}
}

/**
 * Everything the app needs to hand an update to ShipIt itself.
 *
 * One object rather than six arguments, because the spawner, the state plist, the
 * watchdog and the marker all have to agree about which staging directory this
 * install got - and a path computed twice is two chances to disagree about which
 * tree an install is standing on.
 */
type InstallerHandoff = {
	/** `<userData>/update-staging/<version>-<nonce>`, on the target's own volume. */
	stagingRoot: string;
	/** The `.app` the extraction produced inside it. */
	stagedAppPath: string;
	/** Apple's installer, inside the running bundle. */
	shipItPath: string;
	/** The state plist written for this install. */
	statePath: string;
	/** `<bundle id>.ShipIt` - the label ShipIt names itself by (`argv[1]`). */
	label: string;
	/** Squirrel's own ShipIt log, which is where both of these streams go. */
	logPath: string;
};

/**
 * What the staging step decided, in the three shapes its caller acts on.
 *
 *   - `staged`: the tree is extracted, proved to be this app and sealed, and its
 *     state plist is written - hand it to the installer;
 *   - `fallback`: a precondition this path cannot work around (no ShipIt, another
 *     volume, an extraction that failed), so the install goes to Squirrel as it
 *     always did. Minutes slower, same install;
 *   - `blocked`: the STAGED TREE itself is wrong - it is not this app, or its seal
 *     is broken. The fallback cannot help here and never could: Squirrel unpacks
 *     and validates the same artifact with the same tools, so handing it the same
 *     bytes buys a four-minute closed window and the same refusal, delivered as a
 *     failed install rather than as a panel with a remedy (review MINOR-2).
 *
 * The distinction is the point of the union rather than a boolean: nothing about
 * "we chose Squirrel" should be able to reach a user as "your update is bad".
 */
type StageOutcome =
	| { kind: "staged"; handoff: InstallerHandoff }
	| { kind: "fallback" }
	| { kind: "blocked"; block: InstallBlock };

/**
 * Whether a path is a file this process may execute.
 *
 * `accessSync` with `X_OK` rather than `statSync`'s mode bits, because the
 * question is the kernel's - the mode says what the owner set, and the access
 * check says whether this process may actually run it. A path that cannot be
 * checked at all is not executable, which is the direction that falls back to an
 * install that still happens.
 */
function isExecutableFile(path: string): boolean {
	try {
		accessSync(path, constants.X_OK);
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

/**
 * The `st_dev` of the volume a path is on, or null when it cannot be read.
 *
 * A device number rather than a mount point, because the question is the one the
 * kernel answers: two paths with the same `st_dev` are on one filesystem, which is
 * exactly the condition a rename needs (`update-shipit.ts`, `sameVolume`).
 */
function deviceId(target: string): number | null {
	try {
		return statSync(target).dev;
	} catch {
		return null;
	}
}

/**
 * One key out of a plist, read by the platform's own reader.
 *
 * `plutil` rather than a parser of our own, for the same reason the watchdog's
 * script reads versions with it: an `Info.plist` may be binary or XML and one tool
 * already knows both. A missing key and an unreadable file are both null, which is
 * the honest answer for "this bundle did not say" - and the caller treats that as
 * a refusal, because a staged bundle whose version cannot be read is not evidence
 * that it is the right one.
 */
function readPlistValue(plistPath: string, key: string): string | null {
	return readCommandOutput("/usr/bin/plutil", [
		"-extract",
		key,
		"raw",
		"-o",
		"-",
		plistPath,
	]);
}

/**
 * What the staged bundle says about itself, for `evaluateStagedBundle` to judge.
 *
 * Reading is separated from judging so the judgement is a pure function with a
 * contract test, and so a machine that cannot answer one of the questions (no
 * `lipo`, an unreadable plist) is a reading rather than a crash. The architecture
 * is the one fact read from the built artifact rather than from its metadata -
 * `lipo -archs` over the staged executable's own load commands - and a value it
 * cannot produce is passed through as null, which the verdict treats as "could
 * not ask" rather than "wrong".
 */
function readStagedBundle(appPath: string): StagedBundleReading {
	const plistPath = join(appPath, "Contents", "Info.plist");
	const executableName = readPlistValue(plistPath, "CFBundleExecutable");
	const executablePath =
		executableName == null
			? null
			: join(appPath, "Contents", "MacOS", executableName);
	const architectures =
		executablePath != null && existsSync(executablePath)
			? (readCommandOutput("/usr/bin/lipo", ["-archs", executablePath]) ?? "")
					.split(ARCHITECTURE_SEPARATOR_REGEX)
					.filter((entry) => entry.length > 0)
			: null;
	return {
		appPath,
		exists: existsSync(appPath),
		bundleIdentifier: readPlistValue(plistPath, "CFBundleIdentifier"),
		version: readPlistValue(plistPath, "CFBundleShortVersionString"),
		executablePresent: executablePath != null && existsSync(executablePath),
		architectures:
			architectures && architectures.length > 0 ? architectures : null,
	};
}

/**
 * How long an installer probe may take before it is not evidence.
 *
 * The sync probe's own timeout (`readCommandOutput`), kept because the two answer
 * the same question about the same tools and a longer wait would only delay the
 * classification it feeds.
 */
const INSTALLER_PROBE_TIMEOUT_MS = 5000;

/**
 * Health check result containing version information
 */
type HealthCheckResult = {
	/** API server version */
	version: string;
	/**
	 * `sys.prefix` of the install the answering process was started from.
	 *
	 * The identity of the INSTALL rather than of the process, and the value the
	 * update check judges: a machine can have several installs and only one of them
	 * is serving this app. Optional because a server older than this field answers
	 * without it, which the check reads as "the install could not be named" rather
	 * than as "the install is current".
	 */
	prefix?: string;
	/**
	 * The backend's own classification of that install (`install_kind()`).
	 *
	 * Carried for the check's Details line and for the app-owned arm's copy: it is
	 * the backend's answer about the environment it runs in, which is the one piece
	 * of evidence the app cannot derive from a path alone.
	 */
	install_kind?: string;
	/**
	 * Whether this server's `update` CLI accepts `--target-version <VERSION>` to
	 * pin an exact reviewed PyPI release (`local-operator >= 0.136.37`). Absent on
	 * older builds, which Desktop fails closed to `false` so combined updates
	 * never spawn an unpinned global `lop update`.
	 */
	update_target_version?: boolean;
};

/**
 * Why a version-drift restart is not running, in the log's own words.
 *
 * A table rather than a ternary chain at the log site, so every hold the pure
 * decision can return has a sentence: a hold that rendered as an empty fragment
 * would leave a log line whose second half is missing, which is how "the server is
 * behind" becomes unreadable in the one file that has to explain it.
 */
const DRIFT_HOLD_REPORT: Record<DriftRestartHold, string> = {
	"no-drift": "nothing to do",
	"not-app-owned":
		"this app restarts a server it started itself in THIS app run, and it does not hold the process serving it, so the skew is reported and the process is left running",
	"update-in-flight":
		"an update of this server is already running and will restart it",
	"serving-install-unknown":
		"the install the serving process runs from cannot be told, so there is no comparison to act on here and the readings are left as they are",
	"work-in-flight":
		"a turn is running in the server, so the restart waits - it is never landed mid-turn, and it does not wait longer than the turn does",
	"work-state-unknown":
		"the server's own work state could not be read, so the restart waits rather than interrupting a turn it cannot see",
	"session-stream-open":
		"nothing is running in the server, but a conversation is open, so the restart waits for the next check",
};

/**
 * How many restarts may fail to move the boot reading before the pair is left alone.
 *
 * Two, so that a repair which failed for a transient reason is retried once and the
 * kill loop the first cut was pre-empting cannot run: the count is per pair, and the
 * pair only survives while the successor keeps coming back on the same build.
 */
const DRIFT_STALLED_RESTARTS_BEFORE_HALT = 2;

/**
 * The hold sentence for a decision, in the log's own words.
 *
 * `not-app-owned` is the one hold with two very different readers behind it - a
 * daemon an earlier Local Operator started and lost the handle to (the ordinary
 * desktop lifecycle: it outlives the app process that spawned it), and a daemon
 * something else started entirely - so it carries the ownership rule's own answer
 * (`ServingOwnership.because`) rather than one sentence for both. Every other hold
 * has one sentence, and the table above is it.
 */
function driftHoldReport(
	hold: DriftRestartHold,
	ownership: { because: string; startedByEarlierAppRun: boolean },
): string {
	if (hold !== "not-app-owned") return DRIFT_HOLD_REPORT[hold];
	return `the skew is reported and the process is left running: ${ownership.because}${
		ownership.startedByEarlierAppRun
			? " (that daemon is one an earlier app run started, so the reader's own next step is to stop that server: Local Operator serves its own daemon once nothing else is answering)"
			: ""
	}`;
}

/**
 * Why there was nothing to compare, in the log's own words.
 *
 * The other half of "every branch logs": a check that cannot act has to say
 * WHICH reading was missing, because "no drift" and "no reading" are the two
 * states a reader has to be able to tell apart - the second is a machine where
 * this repair is inert, which is exactly what went unnoticed for a day (review
 * round 1, R1 and R7).
 */
const DRIFT_ABSENCE_REPORT: Record<DriftAbsence, string> = {
	"no-boot-reading":
		"the serving process's own record carries no boot version, so which build it loaded cannot be told",
	"no-install-reading": "no install version could be read for the comparison",
	"unreadable-boot":
		"the boot version the record carries cannot be parsed as a version",
	"unreadable-install": "the install version cannot be parsed as a version",
	equal: "the server loaded the installed build",
	"running-ahead":
		"the server is running a build NEWER than the install on disk (a downgrade on disk), so it is left alone",
	unorderable:
		"the two readings cannot be ordered against each other, so nothing is restarted on a guess",
};

/**
 * Response from health check endpoint.
 */
type HealthCheckResponse = {
	/** HTTP status code */
	status: number;
	/** Health check message */
	message: string;
	/** Health check result containing version information (may be undefined in older server versions) */
	result?: HealthCheckResult;
};

/**
 * The server serving this app, as `/health` reports it.
 *
 * `version` keeps `getInstalledBackendVersion`'s own convention, because two
 * callers depend on it: `"Unknown"` is a server that answered without a version
 * (an older build), and null is a server that did not answer at all. `prefix` and
 * `installKind` are null rather than `"Unknown"` when the server did not report
 * them - which the check reads as "the install could not be named", not as
 * "the install is current".
 */
type RunningBackendReading = {
	version: string | null;
	/** `sys.prefix` of the install the process was started from, or null. */
	prefix: string | null;
	/** The process's own `install_kind()`, or null when it did not report one. */
	installKind: string | null;
	/**
	 * True only when `/health` explicitly advertises `result.update_target_version === true`.
	 * Optional for compatibility with test doubles; absent/false fails closed.
	 */
	updateTargetVersion?: boolean;
};

/**
 * One `/health` body as a reading, with the absent fields made explicit.
 *
 * The `Unknown` sentinel is applied by the caller rather than here: this stores
 * what the server said, and "answered without a version" is a fact about the
 * answer rather than about the install.
 */
function readingOfHealth(health: HealthCheckResponse): RunningBackendReading {
	const result = health.result;
	return {
		version: result?.version ?? null,
		prefix: result?.prefix ? result.prefix : null,
		installKind: result?.install_kind ? result.install_kind : null,
		updateTargetVersion: result?.update_target_version === true,
	};
}

type CombinedServerRoute = "app-owned" | "entry-point";

/**
 * Minimum interval between a completed backend update check and an automatic
 * silent backend sync triggered by `update-available` / `update-downloaded`.
 * Keeps paired app+server releases discoverable without check storms.
 */
const BACKEND_SYNC_DEBOUNCE_MS = 60_000;

/**
 * The install that is actually serving this app, and what the app may do to it.
 *
 * The subject of every judgement the server channel makes, taken from the running
 * server's own `/health` rather than from the shim the app can name: a machine can
 * have a current global install on `PATH` while a different install, three
 * releases behind, is the one answering the user.
 */
type ServingInstall = {
	/** The install root the server reported (`sys.prefix`), or null. */
	prefix: string | null;
	/** The version that root reports on disk, or null when it could not be read. */
	version: string | null;
	/** The server's own `install_kind()`, or null when it did not report one. */
	installKind: string | null;
	/**
	 * Whether this root is one of the app's own managed environments.
	 *
	 * It decides the REMEDY and nothing else: no package manager owns a tree under
	 * the app's management root, so neither a pip command nor the app's
	 * global-install path describes it.
	 */
	appOwned: boolean;
};

/**
 * What `backend-update-error` carries: the sentence, and the phase that wrote it.
 *
 * The channel has two producers that mean different things - the failing branches
 * of `checkForBackendUpdates`, which answer a CHECK the user may have pressed, and
 * the failing branches of `updateBackend`, which answer the attempt itself - and
 * the renderer has to tell them apart. It used to infer the difference from
 * whether an attempt happened to be in flight, which is wrong in exactly the case
 * the sibling settings surfaces make reachable: a check the user pressed fails
 * while a server update (minutes long) is running, and the check's "Unable to
 * determine backend version." then painted as the UPDATE's reason while the
 * update's own sentence went to a toast that dismissed itself six seconds later
 * (review R2-1, QA Q2). So the producer says which phase it is rather than the
 * consumer guessing from timing.
 */
/**
 * What a finished app-driven server update reports about the two readings.
 *
 * Sent on `backend-update-completed` instead of the null payload that used to
 * ride it, because a completion is not always good news for the server the user
 * is talking to: `restarted: false` with two different readings is the adopted
 * daemon that will keep serving the old build, and `unattended` is an attempt
 * that landed after the app was gone (reviews R1-3, UX U1/U6). A null payload
 * still means what it always did - the plain success the renderer toast shows -
 * so an older producer keeps working.
 */
export type BackendUpdateStatus = {
	version: string | null;
	runningVersion?: string | null;
	/** Stable console path of the install, including across generation flips. */
	installScope?: string;
	restartable?: boolean;
	/** False when the local pair was measured without reading the published release. */
	releaseRead?: boolean;
	appOwnedEnvironment?: boolean;
	/** Ordered at the start of a check, so a late check cannot overwrite a promotion. */
	observationId?: number;
	/** Equality includes the attached process's boot record, not just /health. */
	bootVersionVerified?: boolean;
	/** A local reconciliation, not a response to the user's Check for updates. */
	observationOnly?: boolean;
	convergenceEnded?: boolean;
};

export type BackendUpdateCompletion = {
	observationId?: number;
	installScope?: string;
	/** The updater scheduled another move of this exact attached daemon. */
	converging?: boolean;
	/** The version the install on disk reports after the attempt. */
	installVersion: string | null;
	/** The version the daemon serving this app reports, when it was readable. */
	runningVersion: string | null;
	/**
	 * Whether the app restarted the daemon it owns. False on every path where the
	 * server serving the conversation has NOT moved onto the new build.
	 */
	restarted: boolean;
	/**
	 * True when the attempt landed while no app was watching it - a quit mid-update
	 * whose installer finished on its own (UX U6).
	 */
	unattended?: boolean;
	/** Whether the daemon serving this app is one the APP may restart. */
	restartable?: boolean;
	/**
	 * Whether the environment this attempt moved is the app's OWN managed one.
	 *
	 * Travels beside `restartable` for the same reason it does on the offer: the two
	 * ask different questions, and the renderer's skew panel needs the install's
	 * ownership to decide whether the press it offers is the restart its label
	 * promises (design D5).
	 */
	appOwnedEnvironment?: boolean;
	/**
	 * True when the app restarted the daemon onto its own published environment and
	 * the server did not answer afterwards (UX U1).
	 *
	 * Why this is a FIELD and not the absence of `runningVersion`: that absence is
	 * also what a declined reading looks like everywhere else, and every other arm
	 * treats it as silence (the panel may not claim a skew it cannot see). Here the
	 * app performed the restart ITSELF and watched the health probe fail, so the
	 * missing reading is the news rather than a gap in it - and without this field
	 * the renderer's funnel declined and the press was answered with the success
	 * toast ("Server update completed successfully") about a server that is not
	 * running. Set only on that branch, for that arm.
	 */
	serverDidNotComeBack?: boolean;
	/** The install version read before an unattended attempt, when there was one. */
	before?: string | null;
	/**
	 * How many sessions were still running the OLD build when the attempt
	 * finished, or null/absent when that was not measured.
	 *
	 * The count the success notice's second line carries (2026-09-29, the
	 * operator's own instruction: "we can just communicate in the popup that N
	 * sessions are still running old versions but will get the updates when they
	 * next stop or idle"). Read the count from `sessionsOnOldBuildSource` beside
	 * it: since 2026-09-30 the primary source is a BUILD read (the machine's
	 * runtime roster, `GET /v1/desktop/runtimes`, counting `build_version` rows
	 * that are not the build the server is on - an empty `build_version` is
	 * UNKNOWN and is not counted, which is the roster journal's own rule). The
	 * LIVENESS reading this field used to be - the pre-swap live sessions still
	 * resident when a wait ended - remains the fallback when the roster does not
	 * answer, and carries its documented over-count (a pre-swap session whose
	 * runtime came back inside the window on the NEW build is still counted; the
	 * fleet roster carries no build to exclude it with).
	 *
	 * 0 is a MEASURED zero (the notice draws no second line); null is "not
	 * measured" (no readable roster and no readable fleet reading), which the
	 * notice renders as the numberless sentence rather than inventing a zero.
	 * Optional so an older producer keeps working: an absent field reads as null.
	 */
	sessionsOnOldBuild?: number | null;
	/**
	 * Where `sessionsOnOldBuild` was read from: `"build"` (the runtime roster's
	 * per-runtime `build_version` census) or `"liveness"` (the fallback: pre-swap
	 * sessions still resident). Null means "not measured", and is always paired
	 * with a null count. Absent on an older producer.
	 *
	 * The COUNT travels with its source for the record and for any later reader
	 * that needs to know how it was measured; the notice's SENTENCE deliberately
	 * does not vary with it (the designer copy consult, 2026-09-30) - one term,
	 * "session", and the shipped sentences verbatim. A source-honest sentence was
	 * drafted and rejected: the reader's question is what happened to their work,
	 * and forking the wording by measurement method would say more about the app's
	 * bookkeeping than about their sessions.
	 */
	sessionsOnOldBuildSource?: "build" | "liveness" | null;
	/**
	 * Whether the SERVER SERVING THIS APP provably moved onto the new build
	 * during this attempt, without the app restarting it (2026-09-30).
	 *
	 * `restarted: false, moved: true` is the rollover that landed by itself - the
	 * updater reloaded the serving process in place (the serve record shows a
	 * changed `instance_id` on a build at-or-past the target, and `/health`
	 * answered) - so the app did NOT bounce it and the panel must not announce a
	 * skew: the two readings agree and the restart leg never ran. `moved: false`
	 * on a non-restarted completion is the installed-but-not-serving case the
	 * skew panel exists for; an absent field is an older producer, which the
	 * renderer reads from the two readings exactly as before.
	 */
	moved?: boolean;
};

export type BackendUpdateErrorReport = {
	/** The sentence to show, written by the branch that failed. */
	message: string;
	/**
	 * `check` for a report from `checkForBackendUpdates`, `update` for one from
	 * `updateBackend`. The renderer puts an attempt's report on the standing
	 * failure panel and a check's on the toast a check has always taken.
	 */
	phase: "check" | "update";
	/**
	 * The producer wrote `message` itself, from the catalogue, so it is copy and
	 * not a caught value. The renderer must take it as the sentence and must not
	 * guess.
	 *
	 * WHY THE PRODUCER SAYS SO. The renderer's only other way to tell the app's
	 * words from a library's is `isAuthoredSentence`, a heuristic tuned to
	 * English (at least four space-separated words, at most 400 characters, no
	 * status-code-shaped number). Translated copy fails it for reasons that have
	 * nothing to do with who wrote it: zh-CN has no spaces between words, fr
	 * "450 Mo" reads as an HTTP 450, and the fr fleet refusals run past the
	 * length cap. The toast then showed "the update check could not complete; the
	 * app will retry" over a refusal that was no check and would not retry, with
	 * the real reason in the monospace Details block (design round 1, D1 on
	 * PR #1760). The service already knows which of its payloads are keyed
	 * copy, so it marks them rather than leaving the renderer to infer it.
	 *
	 * ABSENT means a caught value (`stripErrorPrefixes(error.message)`, an errno
	 * form such as `getaddrinfo ENOTFOUND pypi.org`) and keeps the classifier.
	 * `"message"`: the whole string is copy (the fleet refusals are two authored
	 * paragraphs with a blank line between them). `"sentence"`: only the first
	 * paragraph is, and what follows a blank line is the installer's own error
	 * (`not_installed` appends it), which belongs on the monospace line.
	 */
	authored?: "message" | "sentence";
	/**
	 * The update service log the failing branch wrote its detail to, when it has
	 * one.
	 *
	 * Every one of these last-resort sentences tells the reader the installer's own
	 * output is in the update service log, and until this field existed that
	 * pointer named a file no renderer surface could open - the path is composed in
	 * the logger from the platform's user-data location and the launch's own
	 * override, so the renderer could not derive it, let alone the right one for a
	 * scratch launch (QA U5, design D3/D6). The producer that wrote the log is the
	 * one party that knows, so it travels with the report and the panel offers the
	 * button.
	 */
	logPath?: string;
	/**
	 * The INSTALLER's own output, in the installer's own voice.
	 *
	 * WHY IT IS A FIELD AND NOT A PARAGRAPH OF `message`. This output used to be
	 * welded onto the app's sentence with a blank line, and the renderer had to
	 * guess the seam - and it could not: the composed string is longer than the
	 * copy module's `AUTHORED_SENTENCE_MAX_LENGTH`, so `updateErrorMessage` read
	 * the whole thing as a machine dump and replaced it with the check stage's
	 * sentence, taking the installer's diagnosis with it. Measured on the
	 * source-build refusal: a 475-character message carrying an 18-line refusal
	 * rendered as "The update check could not finish", and the two failure frames
	 * were byte-identical for it (review round 3, D1 = Q-1 = U1).
	 *
	 * The installer's words are machine voice and belong in the mono block; the
	 * app's sentence is copy and belongs at reading weight. One string cannot be
	 * both, so the producer says which is which and no heuristic decides it.
	 */
	installerOutput?: string;
	/**
	 * The updater's structured cause, when the build that failed emits one.
	 *
	 * WHY IT TRAVELS BESIDE THE SENTENCE. `message` is the app's own copy and is
	 * rendered verbatim; parsing a sentence to recover the step or kind would be a
	 * second way to read the same fact, which drifts the moment the copy is edited.
	 * The producer therefore carries the machine-readable half, and every surface
	 * that needs to act on the kind can read it rather than match English.
	 *
	 * ABSENT means an older backend (or a report this app could not read). The
	 * `message` already preserves that build's wording, so the renderer needs no
	 * special case for it.
	 */
	failure?: {
		step: UpdateReportFailureStep;
		kind: UpdateReportFailureKind;
		exitCode: number;
		/** One sentence naming the cause, in the updater's own words. */
		error: string;
		/**
		 * The version this attempt was moving to, for the publication/serve copy.
		 * Null when the failing branch had no target (a check-like arm).
		 */
		target?: string | null;
		/** The version the INSTALL reports after the attempt (`after`). */
		installVersion?: string | null;
		/** The version the serving process reports, when it could be read. */
		runningVersion?: string | null;
		/**
		 * Whether the app may bounce the daemon: the serve kind keys its primary
		 * action on this, so a restart label is never shown beside an install press.
		 */
		restartable?: boolean;
		/** Whether the install `update-backend` moved is the app's own environment. */
		appOwnedEnvironment?: boolean;
		/** The by-hand update command, for the refused arm's escape hatch. */
		command?: string | null;
		/**
		 * Whether the stopped updater's process group was still alive afterwards.
		 * The structured arm renders the legacy safety clause from this reading.
		 */
		groupSurvived?: boolean;
	};
	/**
	 * Set when the Windows swap route installed the new build but its post-install
	 * restart/health verification failed, and the app then drove
	 * `<front end> install rollback`. Absent on every other failure arm.
	 */
	rollback?: {
		attempted: boolean;
		/** True only when the restarted backend was health-verified on the previous version. */
		restored: boolean;
		/** The version the backend reported after rollback, when it answered. */
		version: string | null;
	};
	/**
	 * Set when this report is a REFUSAL rather than a failure: the fleet did not
	 * drain and the app chose not to update the server (review round 1, D1).
	 *
	 * The panel is the same surface either way - both are `phase: "update"` and
	 * both leave the app on the old build - but they are not the same event, and
	 * painting a deliberate, bounded decision in the failure panel's clothes (red
	 * triangle, "didn't finish", `Try again` emphasized) told a reader their
	 * update had broken when the app had just declined to cut off their work. The
	 * flag lets the renderer paint it as the wait it was; the fields beside it are
	 * what the reader can act on, which the sentence alone buried mid-paragraph in
	 * muted ink.
	 */
	refusal?: {
		/** `busy` is a measured busy fleet; `unknown` a read that could not be taken. */
		because: "busy" | "unknown";
		/** How long the app waited before it stopped waiting. */
		waitedMs: number;
		/** The by-hand command, when the plan named one; rendered as a code block. */
		command: string | null;
		/** The server answered and refused this app's credentials. */
		credentialsRefused: boolean;
	};
};

/**
 * Type definition for backend update information
 */
export type BackendUpdateInfo = {
	/**
	 * The version the INSTALL on disk reports - what an update would move.
	 *
	 * Not necessarily the build serving the conversation: the app can be attached
	 * to a daemon it did not start, or one left over from the last update
	 * (`runningVersion` below). The panel says which is which rather than
	 * presenting this one as the version the reader is using (review D3).
	 */
	currentVersion: string;
	latestVersion: string;
	updateCommand: string;
	/** Whether the update can be managed by the update service */
	canManageUpdate: boolean;
	/** Main verified an install route it can complete on the serving daemon. */
	combinedInstallable?: boolean;
	/**
	 * Whether the install IS one of the app's own, so the panel may not offer the
	 * reader a terminal command or imply that anything on screen moves it.
	 *
	 * Carried rather than inferred from `updateCommand === ""`: an empty command
	 * also means "the app could not classify this install", which is an arm where
	 * the reader DOES have the tool they installed it with and the manual panel's
	 * "check for updates again" is the right closing line (review round 1, UX U1;
	 * R5).
	 */
	appOwned?: boolean;
	/**
	 * Whether the app may restart the daemon serving this app.
	 *
	 * The plan states the managed arm's consequence from the INSTALL's layout and
	 * cannot know who started the server, so a machine where discovery adopted a
	 * daemon got an offer promising a restart that cannot happen - and the app's own
	 * completion notice then denied it (UX U9). This reading, which the other two
	 * events already carry, is what lets the panel choose the sentence that is true
	 * for the server the reader is talking to: false means it keeps serving the old
	 * build until it restarts on its own, and no turn in flight is dropped.
	 */
	restartable?: boolean;
	/**
	 * Whether THIS PRESS restarts the server, which `restartable` does not answer.
	 *
	 * `restartable` says the daemon serving this app is one the app STARTED, and
	 * every sentence that promised a restart used it as the predicate - true on a
	 * generation install too, where the ordinary press no longer restarts
	 * anything: the install lands in a tree no running process is reading, the
	 * updater reloads the serving process IN PLACE, and the post-condition
	 * (2026-09-30: the serve record must prove the move) only falls back to a
	 * restart when that reload cannot be proven to have landed. The two readings
	 * differ in the ordinary case, so the offer carries the second one - false on
	 * a generation install, which is what its cost sentence states: the press
	 * MOVES the server, it does not bounce it. (The unproven-reload fallback is a
	 * property of the attempt, not of the layout, and cannot be read off this
	 * field; it is the completion's `moved`/`restarted` pair that reports it.)
	 * Absent means an older main process, and `serverRestartsWithInstall` falls
	 * back to the old rule for it.
	 */
	restartsServer?: boolean;
	/**
	 * Whether the environment `update-backend` would move is the app's OWN one.
	 *
	 * The second ownership reading, and it is not the same question as `restartable`
	 * (design D5): that one answers "did the app start the daemon serving this app?",
	 * which is ALSO true in GLOBAL_INSTALL mode, where the app is the parent of a
	 * daemon whose install is a uv tool / pipx / global one. This one answers whose
	 * INSTALL the press would move, and it is what lets the skew panel offer its
	 * restart control only where that press really is the publish-and-restart the
	 * label promises - on a global install the same press runs the install's own
	 * updater or lands on the by-hand panel, which is the "action that cannot act as
	 * labelled" class this line of work exists to remove.
	 */
	appOwnedEnvironment?: boolean;
	/** The startup mode of the backend service */
	startupMode?: LocalOperatorStartupMode;
	/**
	 * The version the daemon SERVING this app reports, when it is not the same
	 * reading as `currentVersion` - and it is always sent, so the panel can tell
	 * "the same build" from "no reading".
	 *
	 * It used to travel as a clause appended to `detail`, which the managed panel
	 * branch never rendered, so the skew vanished exactly where the app is about
	 * to act (review R1-2) and the version sentence kept calling the install's
	 * version the one the reader "is currently using" (review D3, UX U1).
	 */
	runningVersion?: string | null;
	/**
	 * Sentence introducing `updateCommand` in the prompt, chosen for how the
	 * backend is actually installed (uv tool, pipx, or a server outside the app).
	 */
	remedy?: string;
	/**
	 * How the install was classified, and where it resolved to.
	 *
	 * Carried to the prompt so both producers of the by-hand state render the
	 * same details line: the command has to be checkable against the install it
	 * was chosen for, and the producer reached by a plain version check used to
	 * send none at all (review U15).
	 */
	detail?: string;
	/**
	 * Whether this install follows a source tree on this machine rather than the
	 * published release, in which case the prompt says so instead of promising the
	 * offered version (review U12).
	 */
	sourceBuild?: boolean;
	/**
	 * Whether this event answers a check the user asked for.
	 *
	 * The by-hand panel's own instruction says to run a command and check again,
	 * so the answer to a check the USER ran is what ends it - while a periodic or
	 * start-up check must not dismiss a panel out from under the reader. The
	 * renderer cannot tell the two apart from the payload's contents (both carry
	 * the same fields), so the producer states it: `silent` is exactly that
	 * distinction on this side, and it is the same line that already decides
	 * whether "nothing newer" is sent at all (review U12, round 3).
	 */
	manual?: boolean;
	/**
	 * What changed in the version this offer names, when it could be read.
	 *
	 * The app's own card has carried its release notes from the start - they ride
	 * in the update feed electron-updater reads - so the server card named two
	 * numbers and a benefit sentence and nothing about the change itself, which is
	 * the asymmetry a reader meets on the one panel where they are being asked to
	 * move. Absent or null is "no notes were readable", NOT "nothing changed": the
	 * lookup needs the network, and a machine that cannot reach GitHub still gets
	 * its offer, with the panel simply not claiming what it could not read. Where
	 * they come from, and why they are one request per version, is
	 * `server-release-notes.ts`.
	 */
	releaseNotes?: ServerReleaseNotes | null;
	/**
	 * Whether the press behind this offer cannot interrupt a running session.
	 *
	 * True only on the `entry-point` managed route (the generation layout: the
	 * build lands in a tree no runtime imports, and the server move never signals
	 * a runtime). The `source-build` rebuild and every by-hand route rewrite the
	 * install in place, so the renderer must not reassure on them - this is what
	 * the foot icon's "won't interrupt" line is gated on (review M1, 2026-11-03).
	 */
	nonDisruptive?: boolean;
};

/**
 * What the server channel found out, beside the offer it may carry.
 *
 * The two travel together because they answer different questions: `status` is
 * what this check knows about the channel and is what the whole check's verdict
 * is built from, while `info` is the offer the by-hand panel renders. The IPC
 * handler for `check-for-backend-updates` unwraps the offer, because that
 * channel's existing return shape is a panel's input and nothing consumes a
 * status from it.
 */
type BackendCheckReport = {
	status: UpdateChannelStatus;
	info: BackendUpdateInfo | null;
};

/**
 * The platform/home/userData triple an ownership question is asked with.
 *
 * Named rather than repeated, because there are two callers now: the check's own
 * classification below, and the test that has to ask the SAME question for the
 * platforms this fix newly covers but a darwin host cannot run (review round 2,
 * R6).
 */
type OwnedInstallInput = {
	platform: NodeJS.Platform;
	home: string;
	appDataPath: string;
	packaged: boolean;
};

/**
 * Every root an install can live in and still be the APP'S OWN, for one
 * platform/home/userData triple.
 *
 * THREE SHAPES, not one, because the answer changed over time and every one of
 * them can still be the environment a daemon was started from:
 *
 * 1. `<support>/managed-python` - the post-split tree this build manages. It is
 *    a PARENT: the environments and runtimes live in generations beneath it.
 * 2. `legacyVenvPaths(support)` - the pre-split venvs an older build created and
 *    left on disk. Each entry is a venv root ITSELF, not a parent.
 * 3. `managedVenvPath(...)` - the app's environments by NAME, BOTH of them. On
 *    darwin these are generations under shape 1, but on Windows they are
 *    `userData`'s and on Linux `<home>/.config/local-operator`'s: venv roots
 *    outside the support root entirely. Asking `managedVenvPath` is what keeps
 *    that from becoming a second copy of the split rule here.
 *
 * BOTH NAMES RATHER THAN THIS INSTANCE'S, because which flavour owns an install
 * is a property of the INSTALL and not of the instance asking - the same
 * asymmetry shapes 2 and 3 exist for. `managedVenvPath` answers one name per
 * call, chosen by `packaged`, so listing one flavour's name made the app's own
 * OTHER environment read as external on win32 and linux: their venv roots are
 * not under `managed-python`, where shapes 1 and 2 cover the sibling by being a
 * parent, and the arm that resolves for an install the app does not own offers
 * `pip install --upgrade local-operator` into the app's own tree. That is exactly
 * the instruction shape 2/3 exist to remove, surviving where the parent shape
 * cannot reach it (review round 2, R6) - and on those platforms the SIBLING name
 * is also the pre-split location, whose install scripts fall back to the packaged
 * name (`venv-paths.ts`).
 *
 * Exported and platform-parameterised because the guard below is only as good as
 * this list, and a test that can pass `platform` is the only way to check the
 * Windows and Linux shapes on a darwin host (review round 1, R1: the containment
 * test required the prefix to be a STRICT descendant, which excluded shapes 2 and
 * 3 - the two that are roots rather than parents - so the app offered
 * `pip install --upgrade local-operator` for a tree no package manager owns).
 */
export function appOwnedInstallRoots(input: OwnedInstallInput): string[] {
	const support = managedSupportRoot(input.home);
	return [
		join(support, "managed-python"),
		...legacyVenvPaths(support),
		managedVenvPath(input),
		managedVenvPath({ ...input, packaged: !input.packaged }),
	];
}

/**
 * Whether an install root is one the app manages, or lives under one.
 *
 * The APP'S OWN TREE, not a package manager's: `managed-python` is where the app
 * builds and owns its runtime and its pinned environments, nothing outside it may
 * be read, walked or removed, and no install tool knows about it. The packaged
 * and dev scopes are both matched, because which one owns an install is a
 * property of the install rather than of the instance asking - a packaged
 * environment outlives the build that made it, and a check that asked only about
 * this instance's own scope would offer a package-manager command for a tree the
 * app owns.
 *
 * The roots and the containment rule live in `appOwnedInstallRoots` and
 * `isWithinAnyRoot` above, where a test can reach them: this verdict is what stops
 * the app offering a package-manager command for a tree no package manager owns,
 * so "which roots, and is the root ITSELF inside" is a question that has to be
 * answerable off the machine's own platform. Exported for the same reason and
 * taking the triple as an argument rather than reading `process.platform`, so the
 * win32 and linux verdicts - the ones a darwin host cannot reach - are asserted
 * rather than inferred from the root list (review round 2, R6).
 */
export function appOwnsInstallRoot(
	input: OwnedInstallInput,
	prefix: string,
): boolean {
	return isWithinAnyRoot(appOwnedInstallRoots(input), prefix);
}

/**
 * The newer of two readings, or whichever of them is readable.
 *
 * Used for the SUBJECT of the comparison when the server named no install (see
 * the call site in the check). The rule's own ordering is handed in rather than
 * re-implemented, the same way the verdict is handed it, so the app keeps one
 * answer to "which of two versions is newer".
 */
function newerReading(
	left: string | null,
	right: string | null,
	isNewer: (candidate: string, subject: string) => boolean,
): string | null {
	/*
	 * The `typeof` halves are the narrowing, not belt-and-braces on top of it:
	 * `isReadableVersion` answers a boolean rather than a type predicate, so
	 * `!isReadableVersion(left)` leaves `left` as `string | null` and the call below
	 * would not typecheck. Spelled this way rather than as a local `v is string`
	 * guard because the guard would re-state the predicate's own contract.
	 */
	if (typeof left !== "string" || !isReadableVersion(left)) return right;
	if (typeof right !== "string" || !isReadableVersion(right)) return left;
	return isNewer(left, right) ? left : right;
}

/**
 * Whether `candidate` is one of `roots`, or lives inside one.
 *
 * The SAME TREE counts as inside: `path.relative(root, root)` is `""`, which is a
 * descendant answer rather than the "these share no root" one, and shapes 2 and 3
 * above are roots a daemon starts FROM. Only a path that leaves the root
 * (`..`-prefixed) or shares no root with it at all (`path.relative` echoes the
 * input back, absolute) is outside - which is what keeps a partial or unreadable
 * prefix from matching by substring.
 */
export function isWithinAnyRoot(roots: string[], candidate: string): boolean {
	return roots.some((root) => {
		const relative = path.relative(root, candidate);
		return !relative.startsWith("..") && !path.isAbsolute(relative);
	});
}

// ---------------------------------------------------------------------------
// The launch that finds an install still running
// ---------------------------------------------------------------------------

/**
 * How long the app's own banner gets to report itself shown, when it is the
 * fallback.
 *
 * The notice and the quit are one action with two halves, and the half that
 * matters is the quit: a process still running when ShipIt takes its final check
 * is exactly what cancels the install (`App Still Running Error`, -9). So the
 * notice is given a bounded moment rather than an unbounded wait, and a system
 * that never reports a banner costs the user the banner instead of the install.
 *
 * WHAT THE HOLD ACTUALLY COSTS, measured rather than assumed (review R3, QA Q1):
 * on this machine a held launch measured 0.79 s, 2.29 s and 2.48 s of process,
 * and the QA round on this head measured 4.03 s and 5.98 s on a host at load
 * 165-190 - dominated by Electron's boot plus whichever bound below fired, so
 * `show()` to the `show` event is milliseconds while the process's whole life is
 * seconds. The guarantee this path makes is therefore "bounded by these two
 * deadlines, and it exits 0" rather than a small number: what it removes is the
 * unbounded exposure of a window a person has to notice and close.
 */
const LAUNCH_HOLD_NOTICE_DEADLINE_MS = 2_000;

/**
 * How long a held launch may outlive its own quit before it is forced out.
 *
 * The second bound, and the one that makes the first one a promise rather than a
 * hope: a quit that wedges is measured on this app - a `app.quit()` from a signal
 * never reached `will-quit` and never completed, at 45 s and 70 s - and a wedged
 * quit here is the bug this whole path removes, not a slow shutdown. 10 s is an
 * order of magnitude over the teardown a launch with no window and no backend has
 * to do, so it fires only on a quit that is not finishing.
 */
const LAUNCH_HOLD_FORCE_QUIT_DEADLINE_MS = 10_000;

/**
 * The bundle identifier of the app THIS process is running out of, or null.
 *
 * Read from the running bundle's own `Info.plist` rather than from a constant, so
 * a build whose `appId` drifted cannot have us cleaning up, or asking launchd
 * about, some other app's install job. Extracted from the service method of the
 * same job because the launch hold below decides whether an install is live before
 * any service exists (see `holdLaunchForLiveInstall`).
 */
function runningBundleIdentifier(): string | null {
	const bundlePath = appBundleFromExecutable(process.execPath);
	if (!bundlePath) return null;
	const value = readCommandOutput("/usr/bin/defaults", [
		"read",
		join(bundlePath, "Contents", "Info.plist"),
		"CFBundleIdentifier",
	]);
	return value && BUNDLE_ID_REGEX.test(value) ? value : null;
}

/** The launchd job Squirrel's install runs under, by label. */
function shipItJobForRunningBundle(): string | null {
	const bundleId = runningBundleIdentifier();
	return bundleId ? shipItJobLabel(bundleId) : null;
}

/**
 * What the machine says about this app's ShipIt install job, right now.
 *
 * The production answer, and the machine's own answer to "is an install in
 * flight". It is asked of launchd by label rather than inferred from a process
 * name, so nothing else on the machine can be mistaken for it - and it answers
 * with the four states `installJobState` distinguishes rather than a boolean,
 * because `running` and `registered` are the difference between a live install
 * and the job a finished one leaves behind (review U1). Off macOS there is no
 * launchd to ask, so the answer is `unread`.
 *
 * The command comes from the same place the watchdog's own probe does, so there is
 * one answer to "which command asks launchd about this job" and the two cannot
 * disagree. It is invoked by name rather than by path, which is also what makes
 * the service's own probe substitutable in a harness: PATH resolves it to
 * `/bin/launchctl` on any machine with launchd.
 */
function probeShipItInstallJobState(): InstallJobState {
	const jobProbe = watchdogSignals(process.platform).jobProbe;
	if (!jobProbe) return "unread";
	return installJobState(shipItJobForRunningBundle(), (label) => {
		const result = spawnSync(jobProbe, ["list", label], {
			encoding: "utf8",
			timeout: 5000,
		});
		// No exit status is not an answer: a probe that could not run must not read
		// as "loaded" or as "running", and `installJobState` reports that as
		// `unread` rather than as either.
		return result.error || result.status == null
			? null
			: { status: result.status, output: result.stdout ?? "" };
	});
}

/**
 * Both of the machine's liveness answers for one marker, read from the app itself.
 *
 * A module function rather than a method because the launch hold needs it before
 * any service exists - and it is the same function the service uses, so a hold and
 * the recovery that runs seconds later cannot read the same install differently
 * (management MAJOR-1). Each collaborator is substitutable for the same reason
 * `startRelaunchWatchdog`'s are: the rule belongs to the module, the environment
 * belongs to the caller.
 *
 * Both probes are process spawns, which is why `installLivenessNow` is handed
 * thunks: a marker that names an installer pid never spawns `launchctl`, and a
 * marker that names none never spawns `ps`.
 */
function installLivenessFor(input: {
	marker: PendingInstallMarker | null;
	/** Defaults to the launchctl probe; a harness substitutes it. */
	jobState?: () => InstallJobState;
	/** Defaults to a `ps` read of the pid the marker names; a harness substitutes it. */
	installerCommandLine?: (pid: number) => string | null;
	/** Defaults to `ps -Ao command= -ww`; a harness substitutes it. */
	processList?: () => string | null;
	/** Defaults to the bundle this process runs from; a harness substitutes it. */
	bundlePath?: () => string | null;
}): InstallLiveness {
	const commandLine = input.installerCommandLine ?? defaultInstallerCommandLine;
	const processList = input.processList ?? defaultProcessList;
	const bundlePath =
		input.bundlePath ?? (() => appBundleFromExecutable(process.execPath));
	// One resolution of the two facts both halves of the identity check need, so the
	// pid's own answer and the listing's answer cannot disagree about which ShipIt
	// and which staging root they are looking for.
	const shipItPath = shipItPathInBundle(bundlePath());
	const stagingRoot = updateStagingRoot(app.getPath("userData"));
	return installLivenessNow({
		marker: input.marker,
		installerCommandLine: () => {
			const pid = input.marker?.installerPid ?? null;
			return pid == null ? null : commandLine(pid);
		},
		installerElsewhere: () =>
			installerElsewhere({
				processList: processList(),
				shipItPath,
				stagingRoot,
			}),
		shipItPath,
		stagingRoot,
		jobState: input.jobState ?? probeShipItInstallJobState,
	});
}

/**
 * What one process's command line says, for the installer's own identity check.
 *
 * `-o command=` rather than a name lookup: `installerIsAlive` matches the argv the
 * installer was given, and the whole argv is what it needs (measured: 740 bytes for
 * the spawner script, untruncated at any tty width).
 */
function defaultInstallerCommandLine(pid: number): string | null {
	return readCommandOutput("/bin/ps", ["-o", "command=", "-p", String(pid)]);
}

/**
 * Every process's command line, for the check that a stopped pid does not mean a
 * stopped installer (`installerElsewhere`).
 *
 * `-Ao command= -ww`: all processes, command line only, never truncated by a tty
 * width - the fact being matched is the installer's own argv, and a clipped line
 * is a false "not ours". Paid for only when the recorded pid has stopped
 * answering, which is the moment the answer changes what the app does.
 */
function defaultProcessList(): string | null {
	return readCommandOutput("/bin/ps", ["-Ao", "command=", "-ww"]);
}

/**
 * Start the detached relaunch watchdog.
 *
 * Spawned detached so it survives this process exiting, with stdio ignored so it
 * holds no pipe open and cannot keep the app alive.
 *
 * Takes its version and log rather than reading them off the service, because the
 * launch hold needs one too and it runs before any service exists: one watchdog
 * for both callers instead of a second copy of the plan (see
 * `holdLaunchForLiveInstall`).
 */
function startRelaunchWatchdog(input: {
	targetVersion: string | null;
	runningVersion: string;
	log: (message: string) => void;
	/**
	 * The installer this app spawned, when it spawned one: the signal the watchdog's
	 * script holds on while the install runs. Null is Squirrel's own path - and the
	 * fallback - where the script's signals are exactly what they were before and the
	 * job is what it waits on.
	 */
	installerPid?: number | null;
}): number | null {
	if (process.platform !== "darwin" || !app.isPackaged) return null;
	const bundlePath = appBundleFromExecutable(process.execPath);
	if (!bundlePath) return null;

	const plan = buildWatchdogPlan({
		appBundlePath: bundlePath,
		executableName: basename(process.execPath),
		// The app's own pid, captured here - before the quit - because the
		// watchdog cannot ask a name about its own ancestor (review R1).
		appPid: process.pid,
		shipItJob: shipItJobForRunningBundle(),
		// The installer this app started itself, when there is one: without it the
		// script would wait on a launchd job that this path never submits, and settle
		// on the bound instead of on the install (management MAJOR-1).
		installerPid: input.installerPid ?? null,
		// The same two facts `installerIsAlive`/`installerElsewhere` use on this side
		// of the seam, so the script's own "is the installer gone" answer cannot
		// disagree with the app's (review R2-1): the script asks them of a process
		// listing before it relaunches the app into an install that is still running.
		shipItPath: shipItPathInBundle(bundlePath),
		stagingRoot: updateStagingRoot(app.getPath("userData")),
		// What "the install is over" is measured against on disk (review R11):
		// the updater's advertised version, and nothing that is already in place
		// (review R15).
		targetVersion: watchdogSwapTarget({
			target: input.targetVersion,
			running: input.runningVersion,
		}),
		/*
		 * The notification kill switch travels with the plan (operator report,
		 * remediation round 1): the script's own `notify` is the one notice path
		 * the app cannot silence from inside, so a launch that carried the switch
		 * must place it in the script's environment explicitly rather than lean on
		 * the spawn's `process.env` spread. Read from `launchEnv`, not `process.env`:
		 * the app's own guard (`notificationsSilenced`) reads the LAUNCH's value for
		 * the same reason - a fact about the launch must come from the launch.
		 * RESOLVED, NOT PASSED THROUGH (review minor, remediation round 2): a
		 * present-but-empty launch key becomes the silencing value exactly as
		 * `resolveNotificationLaunch` resolves it for the backend child, so the
		 * empty spelling cannot fall through to the script's osascript while the
		 * repo's named rules call the same launch silenced.
		 */
		noNotifications:
			resolveNotificationLaunch(launchEnv)[NOTIFICATIONS_ENV] ?? null,
		// Stated rather than read off `process.platform` at the plan: this
		// watchdog exists for Squirrel.Mac's ShipIt, the guard above already
		// refuses it anywhere else, and the script's two probes (launchd's job
		// lookup, `plutil`) are generated for the platform the script runs on
		// rather than for whichever host planned it (see `watchdogSignals`).
		platform: "darwin",
	});

	try {
		const child = spawn("sh", ["-c", plan.script], {
			detached: true,
			stdio: "ignore",
			env: { ...process.env, ...plan.env },
		});
		child.unref();
		// The bound is the promise the user is given, so it is stated here with
		// what shortens it rather than as a bare timeout (review R11) - and the
		// second bound is stated because it is the one that now applies when the
		// install is demonstrably still working (2026-09-13: a launch at the
		// first bound is what aborted the install, so the script holds for the
		// harder one instead of starting the app into the swap).
		input.log(
			`Started the update relaunch watchdog (pid ${child.pid ?? "unknown"}): it starts the app again as soon as ${input.installerPid != null ? "the installer this app started is gone" : "the install's job goes"} or version ${plan.env.LO_UPDATE_WATCHDOG_TARGET_VERSION || "unknown"} is in place, and at the ${plan.timeoutSeconds}s bound if neither happens - or at the ${plan.hardTimeoutSeconds}s hard bound when the install is still live at the first, which is the case where starting the app would cancel the install.`,
		);
		return child.pid ?? null;
	} catch (error) {
		input.log(`Could not start the update relaunch watchdog: ${String(error)}`);
		return null;
	}
}

/**
 * Make sure something will start the app again after a quit that is only getting
 * out of an install's way.
 *
 * The watchdog from the original install is usually still there - it holds while
 * the job is loaded now, rather than starting the app into the swap - but it may
 * have run out its own bounds, and the user may be quitting hours later. Quitting
 * without one would leave them with no app at all, which is the outcome this whole
 * change exists to remove. Nothing is started when ours is alive, because two
 * watchdogs relaunching at the same moment is a race with nothing to gain. The
 * marker is left exactly as it is: its start time is what tells recovery this is
 * still the same install.
 *
 * The starter is a collaborator rather than a call, for the same reason
 * `reapFailedInstall` takes its own: the service passes its own method (which a
 * harness substitutes), and the launch hold passes the module function - so the
 * rule is one rule and the seam survives.
 *
 * It ANSWERS whether a watchdog is alive once it has acted, because one caller
 * has a user waiting on the answer: the hold's banner promises the app comes back
 * by itself, and the branch that could not start one says the opposite in the log
 * (review R2). A caller that only needs the side effect can ignore it.
 */
function ensureRelaunchWatchdog(input: {
	marker: PendingInstallMarker;
	/**
	 * The second argument is the marker's own installer pid, null for Squirrel's
	 * path: a watchdog ensured for an install that is already in flight has to hold
	 * on the signal that install is actually visible by, and an install this app
	 * started has no job for the script to watch.
	 */
	startWatchdog: (
		targetVersion: string | null,
		installerPid: number | null,
	) => number | null;
	log: (message: string) => void;
}): boolean {
	// Re-open is not a recovery action for an automatic or explicit-Quit stay-closed
	// install. This also covers a different application process entering the launch hold.
	if (input.marker.stayClosed) return false;
	const pid = input.marker.watchdogPid;
	const commandLine =
		pid == null
			? null
			: readCommandOutput("/bin/ps", ["-o", "command=", "-p", String(pid)]);
	if (
		watchdogIsOurs({
			alive: commandLine != null,
			commandLine,
			installSucceeded: true,
		})
	) {
		input.log(
			`Relaunch watchdog ${pid} is still running; it will start the app when the install settles.`,
		);
		return true;
	}
	const launched = input.startWatchdog(
		input.marker.targetVersion,
		input.marker.installerPid ?? null,
	);
	input.log(
		launched != null
			? `Started relaunch watchdog ${launched} for the install already in flight; it will start the app when the install goes.`
			: "No relaunch watchdog is running for the install in flight and none could be started; the app will need starting by hand after it quits.",
	);
	return launched != null;
}

/**
 * How long the install's own notification channel (osascript) may take.
 *
 * It runs only after the app's banner has failed to report itself, so it is the
 * second half of a bounded wait rather than an unbounded one: on this machine
 * `osascript` resolves in well under a second, and a host where it hangs loses
 * the banner, never the quit.
 */
const LAUNCH_HOLD_SCRIPT_DEADLINE_MS = 2_000;

/**
 * How much process life is left after the last log line, so that line lands.
 *
 * electron-log's file transport flushes asynchronously and this path's last line
 * is the record of what the user was actually told - the only durable account of
 * a decision whose whole output is a banner and an exit. Measured during round 1:
 * a line queued after the notice settled landed on one run of three, because the
 * quit outran the write (review U3, QA Q2). The grace is small, bounded, and only
 * on this path.
 */
const LAUNCH_HOLD_LOG_FLUSH_MS = 300;

/**
 * The whole notice budget, and the caller's own bound on it.
 *
 * The caller arms this as a quit deadline of its own rather than trusting the
 * notice to settle: the notice's internals are two bounded steps (the app's banner,
 * then the install's own channel) plus the flush grace, and a notice that wedges -
 * a substituted one in a harness, an unforeseen hang - must cost the user the
 * message and never the quit. Its arithmetic is stated here so the two cannot
 * drift: a hold's worst case is this plus Electron's boot, and the measured shape
 * of it is in `LAUNCH_HOLD_NOTICE_DEADLINE_MS`.
 */
const LAUNCH_HOLD_NOTICE_BUDGET_MS =
	LAUNCH_HOLD_NOTICE_DEADLINE_MS +
	LAUNCH_HOLD_SCRIPT_DEADLINE_MS +
	LAUNCH_HOLD_LOG_FLUSH_MS +
	/*
	 * Headroom, so the quit and the flush it exists to allow cannot land in the same
	 * millisecond (review R10): without it this budget IS its own worst case exactly,
	 * and a host where `osascript` burns its whole deadline would make the record's
	 * landing a coin flip rather than a guarantee.
	 */
	250;

/**
 * Whether this launch asked for no banners at all.
 *
 * `scripts/notifications-off.mjs` and `./backend/notification-launch` define the
 * switch, and the BACKEND honours it. The hold's banner is raised by the MAIN
 * process, which never read it - so a harness that switched notifications off
 * (every rig that boots this app does, and the operator's rules require it) still
 * put this path's banner on the operator's screen. PRESENCE is the rule (review
 * round 3, unified with the watchdog's `+x` set-test and with
 * `resolveNotificationLaunch`, which resolves the same launch for the backend
 * child): any SET value silences - empty included, because a launch block with
 * an empty default spells "a test run", not "the user's own app" - and only an
 * ABSENT key arms. `0` and `false` are spellings of "off" the repo's own tooling
 * passes, and they keep working.
 */
function notificationsSilenced(): boolean {
	const value = launchEnv[NOTIFICATIONS_ENV];
	return typeof value === "string";
}

/**
 * Whether the app's own banner reported itself shown, within the deadline.
 *
 * The promise is what makes the banner the temporary reason this process is still
 * alive rather than a message racing its own death: on this path the process's
 * exit is the operation, and a banner only queued when the app quits can be lost
 * with it. A system that never reports one costs the user the banner, not the
 * install - and the caller's deadline is the bound (measured on QA's round-1
 * head: the banner never reported itself at all and the deadline was what closed
 * both runs, so the deadline is the ordinary case here, not the exception).
 */
function bannerReportedShown(
	notice: InstallLaunchHoldNotice,
	deadlineMs: number,
): Promise<boolean> {
	if (!Notification.isSupported()) return Promise.resolve(false);
	return new Promise((resolve) => {
		const deadline = setTimeout(() => resolve(false), deadlineMs);
		deadline.unref();
		try {
			const notification = new Notification({
				title: notice.title,
				body: notice.body,
				// The configured sound (or none); see `notification-sound.ts`.
				...notificationSoundOptions(),
			});
			notification.on("show", () => {
				clearTimeout(deadline);
				resolve(true);
			});
			// Electron's own banner API on a `Notification`, not a window:
			// `scripts/window-mode.test.mjs` allow-lists this exact call.
			notification.show();
		} catch {
			// A banner that cannot be raised is a missing convenience, never a reason
			// to stay open.
			clearTimeout(deadline);
			resolve(false);
		}
	});
}

/**
 * Raise the notice through the channel the install's own messages use.
 *
 * The relaunch watchdog notifies this way (`display notification` through
 * `osascript`, in its own script), so a person waiting out an update already sees
 * this identity in Notification Center: falling back to it puts the hold's one
 * message on the same channel as the wait's other two rather than adding a second
 * sender for the same event (review U7). It is also the channel that WORKS on a
 * build macOS has not registered for the app's own bundle identity, which is
 * exactly the case QA round 1 measured (review U3, QA Q2).
 *
 * Synchronous on purpose: its exit status is the delivery evidence the caller
 * logs, and this process is about to exit itself.
 */
function raiseThroughOsascript(notice: InstallLaunchHoldNotice): number | null {
	if (process.platform !== "darwin") return null;
	const result = spawnSync(
		"/usr/bin/osascript",
		[
			"-e",
			"on run argv",
			"-e",
			"display notification (item 1 of argv) with title (item 2 of argv)",
			"-e",
			"end run",
			notice.body,
			notice.title,
		],
		{ stdio: "ignore", timeout: LAUNCH_HOLD_SCRIPT_DEADLINE_MS },
	);
	return result.error || result.status == null ? null : result.status;
}

/**
 * Raise the hold's notice and answer with a sentence for the caller's log.
 *
 * THE INSTALL'S OWN CHANNEL FIRST (review U3, U7). The wait a person is in the
 * middle of already speaks to them twice through `osascript` - the relaunch
 * watchdog's message at the quit and its 600 s follow-up - so the hold's message
 * goes out the same way rather than arriving as a second sender for the same event.
 * It is also the channel that works on a build macOS has not registered for the
 * app's own bundle identity, which is the case QA round 1 measured: there the
 * app's banner never reported itself at all.
 *
 * The app's own banner is the fallback, not the primary: its `show` event is a
 * delivery SIGNAL this process can log, which the install's channel does not give
 * it, so it is worth trying when that channel is unavailable or refuses - and it is
 * the whole answer off macOS.
 *
 * WHAT THE RECORD DOES NOT CLAIM (review U8, QA Q5). `osascript display notification`
 * exits 0 when the SCRIPT ran; macOS reports nothing about whether Notification
 * Center displayed anything (Focus, banner settings, an unattributed identity), and
 * the watchdog that uses the same channel calls it best-effort for exactly that
 * reason. So the sentence for that branch says "handed to ... exit 0" and states
 * that nothing here observes delivery, rather than the "sent" this round replaced -
 * a reader of the log, or a support thread, must not mistake one for the other. The
 * only leg with a delivery signal is the app's own banner, and on a signed bundle it
 * is the leg that can be watched.
 *
 * The ANSWER is what makes delivery checkable instead of assumed: the same
 * information QA round 1 could only record as BLOCKED, because nothing in the flow
 * said whether the system had shown anything. A sentence rather than a record type
 * because the only consumer is one log line.
 */
async function showInstallHoldNotice(
	notice: InstallLaunchHoldNotice,
	bannerDeadlineMs: number = LAUNCH_HOLD_NOTICE_DEADLINE_MS,
): Promise<string> {
	if (notificationsSilenced()) {
		return "suppressed: this launch switched notifications off, so no banner was raised";
	}
	const status = raiseThroughOsascript(notice);
	if (status === 0) {
		return "handed to the install's own notification channel (osascript, exit 0); nothing here observes whether the system displayed it";
	}
	if (await bannerReportedShown(notice, bannerDeadlineMs)) {
		return "shown by the app's own banner, which is the one leg that reports delivery (the install's channel being unavailable)";
	}
	if (status == null) {
		return "not raised: the install's channel is not available on this host, and the app's banner did not report itself shown";
	}
	return `not raised: the install's channel exited ${status}, and the app's banner did not report itself shown`;
}

/**
 * Get this launch out of the way of an install that is still running.
 *
 * WHAT THIS REPLACES, AND WHY. A launch that came back mid-install used to settle
 * into a normal run - a window, a renderer, a panel saying "the update is still
 * installing" and a button offering to quit - and that is the shape the 2026-09-18
 * install died of: four minutes in, `Aborting update attempt because there are 1
 * running instances of the target app` (`SQRLInstallerErrorDomain Code=-9`),
 * because ShipIt asks whether any instance of the target app is running as its
 * last check before the swap. A window is an instance. A notice is not, so a live
 * install is answered with a notification that says what is happening and a quit
 * that takes the process out of the check's way - hundreds of milliseconds of
 * exposure instead of however long a person leaves the window open.
 *
 * The three facts this must not break, each of them a rule from an earlier
 * incident: the MARKER is left exactly as it is (its start time is what tells the
 * install's own recovery this is still the same install); a marker whose install
 * job is neither RUNNING nor registered inside `PENDING_INSTALL_HANDOFF_SECONDS`
 * is not this path at all, and opens normally so recovery can explain what
 * happened (`evaluateLaunchDuringInstall`) - that covers the stale marker, the
 * failed install whose job launchd still holds past the hand-off, and the
 * successful one whose marker recovery has not read yet, which is the state review
 * U1 found the app unreachable in; and the relaunch promise is kept by the same
 * `ensureRelaunchWatchdog` every other quit path uses, so standing down can never
 * be the reason the user has no app.
 *
 * Returns true when the launch was held and a quit is under way, so the caller
 * knows not to build the window - and everything that comes with one - that this
 * exists to prevent.
 */
export function holdLaunchForLiveInstall(options: {
	/** Records what was decided, for the same log every update decision lands in. */
	log: (message: string) => void;
	/** Defaults to the launchctl probe; a harness substitutes it. */
	jobState?: () => InstallJobState;
	/** Defaults to the real `ps` read; a harness substitutes it. */
	installerCommandLine?: (pid: number) => string | null;
	/** Defaults to `app.getVersion()`; a harness substitutes it. */
	runningVersion?: string;
	/** Defaults to the real detached watchdog; a harness substitutes it. */
	startWatchdog?: (
		targetVersion: string | null,
		installerPid: number | null,
	) => number | null;
	/** Defaults to Electron's own banner; a harness substitutes it. */
	showNotice?: (notice: InstallLaunchHoldNotice) => Promise<string>;
	/** Defaults to `app.quit`; a harness substitutes it. */
	quit?: () => void;
	/** Defaults to `app.exit(0)`; a harness substitutes it. */
	forceQuit?: () => void;
	now?: number;
}): boolean {
	/*
	 * Only the packaged app acts, for the reason `recoverPendingInstall` states at
	 * length: the marker, the install's job and the staging tree describe an install
	 * of the packaged bundle, and an unpackaged instance is not that bundle. A
	 * `pnpm dev` run that stood down for the operator's install would be a worktree
	 * launch that never starts, and its own userData landing on the packaged app's
	 * is an Electron naming accident rather than a rule.
	 */
	if (!app.isPackaged) return false;
	const marker = readPendingInstallMarker(app.getPath("userData"));
	const liveness = installLivenessFor({
		marker,
		jobState: options.jobState,
		installerCommandLine: options.installerCommandLine,
	});
	const reading = evaluateLaunchDuringInstall({
		marker,
		liveness,
		runningVersion: options.runningVersion ?? app.getVersion(),
		now: options.now,
	});
	if (reading.kind === "open") return false;

	options.log(
		`Holding this launch for the install of version ${reading.marker.targetVersion} that is still running (${installLivenessText(liveness, reading.marker.installerPid)}): a window here would make this process the running instance Squirrel's final check aborts the install on, so the app tells the user and quits.`,
	);
	// Before the quit, never after: the notice's promise - and, on the branch where
	// nothing could be arranged, its warning - is about what happens once this
	// process is gone, and only a watchdog can make the promise good.
	/*
	 * THE HOLD SPEAKS THE USER'S LANGUAGE BEFORE IT SPEAKS AT ALL (R1-1).
	 *
	 * This path runs before any window and, on a cold start, before a backend is
	 * reachable, so the ordinary backend-ready refresh may not have happened. The
	 * marker written by the quitting process carries the tag the BACKEND had
	 * resolved; a legacy marker has no field, and the fallback is Electron's own
	 * device reading - not a fresh parse of config, which would be a second
	 * language decision in the one path that must not improvise.
	 *
	 * Applied BEFORE the relaunch job is built: the shell script's notices are
	 * composed from this process's locale at that moment.
	 */
	const localeSource = applyHoldLocale(reading.marker, app);
	options.log(
		`The hold's notice and watchdog messages speak ${
			localeSource === "marker"
				? "the language the quitting app recorded"
				: localeSource === "device"
					? "this machine's preferred language"
					: "the previous locale"
		}.`,
	);
	const relaunchEnsured = ensureRelaunchWatchdog({
		marker: reading.marker,
		startWatchdog: options.startWatchdog ?? defaultStartRelaunchWatchdog,
		log: options.log,
	});

	const quit = options.quit ?? (() => app.quit());
	const forceQuit = options.forceQuit ?? (() => app.exit(0));
	// Bounded once here and once over the whole path: a quit that wedges is a
	// property of the quit path, and here a wedged quit is not a slow shutdown but
	// the running instance this function exists to remove. The notice's own wait
	// carries its bound inside `showInstallHoldNotice`, because it may take two
	// bounded steps (the app's banner, then the install's own channel) and only the
	// second one knows whether it needs to run at all.
	const forceDeadline = setTimeout(
		forceQuit,
		LAUNCH_HOLD_FORCE_QUIT_DEADLINE_MS,
	);
	forceDeadline.unref();
	// The notice's own bound, held by the caller: see `LAUNCH_HOLD_NOTICE_BUDGET_MS`.
	const noticeDeadline = setTimeout(quit, LAUNCH_HOLD_NOTICE_BUDGET_MS);
	noticeDeadline.unref();
	const notice = installLaunchHoldNotice(reading.marker, { relaunchEnsured });
	const showNotice = options.showNotice ?? showInstallHoldNotice;
	/*
	 * The decision is logged BEFORE the notice is raised, because that line is the
	 * record of a decision and the process is about to stop being able to write one;
	 * the OUTCOME is logged after the notice settles, and the quit then waits out
	 * `LAUNCH_HOLD_LOG_FLUSH_MS` so it lands - the record of what the user was
	 * actually told is the one thing a later reader has instead of this process
	 * (review U3).
	 */
	options.log(
		`Telling the user the install of version ${reading.marker.targetVersion} is still running, and closing this launch so the install's final check finds no running instance of the app.`,
	);
	void showNotice(notice)
		.then((record) => {
			options.log(
				`The notice for the install of version ${reading.marker.targetVersion}: ${record}.`,
			);
		})
		.catch(() => {
			// A notice that threw is a missing message, never a reason to stay open:
			// the quit below is what removes the running instance either way.
		})
		.finally(() => {
			const flush = setTimeout(() => {
				clearTimeout(noticeDeadline);
				quit();
			}, LAUNCH_HOLD_LOG_FLUSH_MS);
			flush.unref();
		});
	return true;
}

/**
 * The production watchdog starter for the launch hold.
 *
 * Named rather than written inline so `holdLaunchForLiveInstall`'s collaborator
 * has a real default that reads the app's own version, exactly as the service's
 * method does.
 */
function defaultStartRelaunchWatchdog(
	targetVersion: string | null,
	installerPid: number | null,
): number | null {
	return startRelaunchWatchdog({
		targetVersion,
		runningVersion: app.getVersion(),
		installerPid,
		log: (message) => logger.info(message, LogFileType.UPDATE_SERVICE),
	});
}

// Preparation and commit carry the same intent. Only the standalone manual
// path may hand the artifact to Electron's fallback installer.
type AppInstallIntent = "manual" | "manual-direct" | "stay-closed";

type PreparedAppInstall = {
	targetVersion: string;
	handoff: InstallerHandoff | null;
	intent: AppInstallIntent;
	artifactPath?: string;
};

type StagedQuitApp = {
	targetVersion: string;
	intent: "stay-closed";
	handoff: InstallerHandoff;
	artifactPath: string;
	incumbentBundlePath: string;
	incumbentVersion: string;
};

type StagedManualApp = {
	targetVersion: string;
	artifactPath: string;
	artifactStatKey: string;
	incumbentBundlePath: string;
	incumbentVersion: string;
	handoff: InstallerHandoff;
};

// The native handoff belongs to the updater singleton, not to the window that
// started it. Recovering windows preserve its early marker; only a prepared,
// live handoff can let an explicit Quit cooperate with the existing lease.
let nativeFallback: {
	marker: PendingInstallMarker;
	downloaded: boolean;
	quit: "idle" | "scheduled" | "started";
} | null = null;

function sameInstallAttempt(
	marker: PendingInstallMarker,
	expected: PendingInstallMarker,
): boolean {
	return (
		marker.startedAt === expected.startedAt &&
		marker.targetVersion === expected.targetVersion &&
		marker.artifactPath === expected.artifactPath &&
		marker.installerPid === expected.installerPid
	);
}
/**
 * Service to handle application updates using electron-updater
 * and backend updates using pip
 */
export class UpdateService {
	private mainWindow: BrowserWindow | null = null;
	private isDevMode: boolean;
	private isNpxInstall: boolean;
	private backendUrl: string;
	private updateCheckInterval: NodeJS.Timeout | null = null;
	private backendService: BackendServiceManager | null = null;
	private backendObservationId = 0;
	private attachedPromotion: {
		version: string;
		previousPrefix: string;
		promotedPrefix: string;
		currentEntry: string;
		previousInstance: string;
		startedId: number;
		owned: boolean;
		timer: ReturnType<typeof setTimeout>;
		pollTimer: ReturnType<typeof setInterval> | null;
	} | null = null;

	// Three promotions (2026-11-25 update-service logs) first verified equality
	// at 62.814, 113.077 and 125.128 s after promotion. These are sampling upper
	// bounds, not handoff times. 150 s covers the largest plus two 10 s attachment
	// probe cycles. This is a UI deadline, NEVER a daemon or installer deadline.
	private readonly attachedPromotionGraceMs = 150_000;
	/** Poll cadence for owned background rollover convergence tracking. */
	private readonly ownedPromotionPollMs = 2_000;

	/**
	 * What the updater is doing right now.
	 *
	 * Only used to decide whether an `error` event is a failure the user has to
	 * hear about: a download or an install that dies is not "no update
	 * available", which is how `shouldFilterUpdateError` would otherwise read it.
	 */
	private updateStage: "idle" | "downloading" | "installing" = "idle";
	private readonly removeUpdateListeners: (() => void)[] = [];

	/**
	 * How long an update download may make no progress before it is cancelled, in ms.
	 *
	 * The shipped value is `DEFAULT_DOWNLOAD_STALL_TIMEOUT_MS`; a test overrides
	 * it to milliseconds, the same treatment as `appFeedRetryDelaysMs`.
	 */
	public downloadStallTimeoutMs: number = DEFAULT_DOWNLOAD_STALL_TIMEOUT_MS;

	/**
	 * The watchdog armed while a download is in flight, and the token it cancels.
	 *
	 * Armed on the download, reset on every `download-progress` event (the
	 * download's own liveness signal), and on expiry it cancels the token, which
	 * rejects `downloadUpdate` with the updater's `CancellationError` - its
	 * message matches no filter, deliberately, because a download the user asked
	 * for must report its failure rather than be answered "no updates
	 * available".
	 */
	private downloadStallWatchdog: NodeJS.Timeout | null = null;
	private downloadCancellationToken: CancellationToken | null = null;

	/**
	 * The install that just landed, for the one-line affirmation the next launch
	 * owes the user (UX U4). Null once it has been reported.
	 */
	private pendingInstallSucceeded: { version: string } | null = null;
	private installSucceededDelivered = false;

	/**
	 * How many app-channel checks are in flight right now.
	 *
	 * ONE OWNER PER FAILURE. The `autoUpdater` `error` event and the check that
	 * caused it are two producers of the same user-facing message, and they used
	 * to carry two different suppression rules: `checkForUpdates` refuses to send
	 * for a silent check and the event handler sent regardless, so one transient
	 * failure was reported twice and a background check was reported at all. A
	 * check in flight owns its own failure report, so the handler stands down
	 * while this is above zero. It is a DEPTH rather than a boolean because the
	 * scheduled check and a click can overlap.
	 */
	private appChecksInFlight = 0;

	/**
	 * Feed fetches a deadline has abandoned that have NOT settled yet.
	 *
	 * WHY THE OWNERSHIP RULE NEEDS ITS OWN SET. A fetch whose attempt expired is
	 * still running inside the updater, and when it eventually fails the updater
	 * emits `error` for it - measured at 2m29.6s after the check that started it
	 * had to give up, in the operator's own log. That event belongs to a check
	 * that has already answered its caller, so it must not be reported as fresh
	 * news: while one of these is pending, an availability-stage `error` is
	 * attributed to it and logged rather than sent, exactly as with a check in
	 * flight. Membership ends when the fetch settles - its result is never read
	 * as an answer, but its settle is the end of the window in which its events
	 * are expected. Keyed by the promise itself: electron-updater answers a
	 * re-entrant check with the still-pending promise, so the same fetch can be
	 * abandoned by more than one sequence and that is the same window.
	 */
	private appFeedAbandonedFetches = new Set<Promise<unknown>>();

	/**
	 * The attempt sequence in flight in the app channel, so a second check rides
	 * it instead of doubling it.
	 *
	 * WHY THIS EXISTS, measured. Two checks are started at launch by different
	 * owners - the renderer's mount effect and this process's own delayed check -
	 * and QA round 1 measured the cost of letting them run independently while
	 * the feed is down: six fetches in 6.6 s where the base made two
	 * (`Q-2`), three per check because of the retries. The fetch is the same
	 * request for the same feed, so the second caller awaits the first one's
	 * sequence and the result is shared; `appChecksInFlight` stays at 1 for the
	 * pair, which is also what keeps the `error` events of that one sequence owned
	 * by the check that started it.
	 */
	private appFeedFetchInFlight: Promise<
		Awaited<ReturnType<typeof autoUpdater.checkForUpdates>>
	> | null = null;

	/**
	 * The epoch of the sequence `appFeedFetchInFlight` holds, if any.
	 *
	 * WHY A NUMBER RIDES BESIDE THE PROMISE. A fetch attempt that expires frees
	 * the latch (`awaitAppFeedFetch`), so a check arriving afterwards starts its
	 * own attempt sequence instead of attending one that has already spent a
	 * deadline. That opens the one window the unconditional clear could not
	 * produce: the abandoned sequence is still running when a successor has
	 * taken the latch, and the abandoned sequence's settle must not unpin the
	 * successor. Every clear site therefore checks that the epoch it is clearing
	 * is still the current one. (Before the deadline existed, a stalled sequence
	 * never settled at all, so its clear never ran and the hazard could not
	 * arise.)
	 */
	private appFeedFetchEpoch = 0;

	/**
	 * The wake-armed check, held so a second wake cannot arm a second one.
	 */
	private postWakeCheckTimer: NodeJS.Timeout | null = null;

	/**
	 * The backoff between attempts at one app-channel feed fetch, in ms.
	 *
	 * Two retries, so three attempts, which is the bound a transient Wi-Fi roam
	 * or resolver blip needs and short enough that a check the user is waiting on
	 * still answers in seconds. A test overrides it rather than waiting 4 s per
	 * case; nothing else does.
	 */
	public appFeedRetryDelaysMs: readonly number[] = [1_000, 3_000];

	/**
	 * How long ONE fetch attempt may run before it is abandoned, in ms.
	 *
	 * The shipped value is `DEFAULT_APP_FEED_DEADLINE_MS`; a test overrides it to
	 * milliseconds rather than waiting half a minute per case, and the default is
	 * asserted as a value in the suite so the bound cannot go missing behind the
	 * narrowings.
	 */
	public appFeedDeadlineMs: number = DEFAULT_APP_FEED_DEADLINE_MS;

	/** The last update the updater told us about, for its file metadata. */
	private lastUpdateInfo: UpdateInfo | null = null;

	/**
	 * The version the published release last answered with, or null.
	 *
	 * The by-hand prompt is produced from a click, not from a check, so it has no
	 * version of its own to name - and the panel that tells the user to go and do
	 * work is the one that most needs to say what they are working towards. The
	 * periodic and start-up checks read this from the published release already,
	 * so it is kept rather than fetched again on the click (review U17).
	 */
	private lastPublishedBackendVersion: string | null = null;
	private combinedAppOfferVersion: string | null = null;
	private combinedServerOfferVersion: string | null = null;
	/**
	 * The combined backend route authorized when `combinedServerOfferVersion`
	 * was offered (`"app-owned"` vs pinned global `"entry-point"`), so click-time
	 * execution and post-update proof enforce the exact route that was offered.
	 */
	private combinedServerRoute: CombinedServerRoute | null = null;
	/** Injectable clock for deterministic backend-sync debounce tests. */
	public nowMs: () => number = Date.now;
	private allUpdatesChecksInFlight = 0;
	private backendChecksInFlight = 0;
	private backendSyncCheckInFlight = false;
	private lastBackendCheckCompletedAt: number | null = null;

	/**
	 * The version PyPI most recently NAMED whose files were not yet
	 * downloadable, or null. Kept beside the published reading because the
	 * manual check's sentence depends on the distinction (UX round 1, U1):
	 * "a release is still publishing" and "the version could not be
	 * determined" are different facts with different next steps, and the
	 * gated read alone collapses them into one null.
	 */
	private pendingPypiVersion: string | null = null;

	/**
	 * Byte cap for PyPI metadata responses (compressed and decompressed).
	 * Kept as an instance property so unit tests can exercise the cap without
	 * allocating tens of megabytes.
	 */
	private pypiMaxResponseBytes = PYPI_MAX_RESPONSE_BYTES;

	/** Path of the artifact this run downloaded, when the updater reported one. */
	private downloadedArtifactPath: string | null = null;

	/**
	 * The artifact path the current pre-flight verified, for the staging step.
	 *
	 * `ensureStagedArtifactVerified` resolves it (the updater's own recorded path
	 * first, then the cache's pending directory) and hashes it; staging needs the
	 * same path and must not resolve it a second time, because the second answer is
	 * allowed to be a different file than the one whose sha512 was checked. Set
	 * only on a passing pre-flight, so a refusal leaves this null and staging
	 * refuses too (`stageInstallerHandoff`).
	 */
	private verifiedArtifactPath: string | null = null;

	/**
	 * Artifacts that failed their size/sha512/disk check, by version.
	 *
	 * The 5-minute periodic check runs regardless of what the user dismissed, so
	 * without this an update that cannot be verified is offered again every five
	 * minutes for as long as the app is open.
	 */
	private failedVerificationVersions = new Set<string>();

	/** A failed install detected from the marker on this start, if any. */
	private pendingInstallFailure: InstallFailurePayload | null = null;
	private installFailureDelivered = false;

	/**
	 * Consecutive checks that deferred a version-drift restart.
	 *
	 * See `DRIFT_DEFERRALS_BEFORE_RESTART`: the hold exists so a restart does not
	 * land while a conversation is being watched, and this is what stops the hold
	 * from lasting for the rest of the session. Reset whenever the readings agree.
	 */
	private driftDeferrals = 0;

	/**
	 * The `booted -> installed` pair a restart has been OBSERVED to move, if any.
	 *
	 * A CLAIM ABOUT A TRANSITION, not about an attempt (QA round 1, Q1c). It used to be
	 * set before the restart, which turned a `restart()` that could not move an adopted
	 * daemon into a permanent silence: no signal was sent, the pid never changed, and
	 * every later check only warned. A successful restart changes the boot reading (a
	 * new process, a new record) and therefore the pair, so a moved pair cannot recur -
	 * the only way this is reached again is the stall bound below.
	 */
	private driftRestartedFor: string | null = null;

	/**
	 * The pair whose restarts have not moved the boot reading, and how many have.
	 *
	 * RESET ON MOVEMENT, and the pair is latched INTO `driftRestartedFor` only at
	 * `DRIFT_STALLED_RESTARTS_BEFORE_HALT` attempts: one failed restart is retried
	 * (which is what Q1c asks for), and a machine whose successor will not take the
	 * install stops being restarted rather than becoming a five-minute kill loop.
	 */
	private driftStalledFor: string | null = null;
	private driftStalledRestarts = 0;

	/**
	 * A refusal this process found at start-up, if any.
	 *
	 * Kept apart from `pendingInstallFailure` because they are different facts with
	 * different remedies - that one is an install that did not finish, this one is a
	 * bundle that can no longer be replaced in place - and both can be true of the
	 * same start. Delivered through the same scheduler shape for the same reason:
	 * the window is loading when this is produced (the service is constructed as
	 * the window is created), and a bare `webContents.send` with no subscriber
	 * still reports success.
	 */
	private pendingInstallBlock: InstallBlock | null = null;
	private installBlockDelivered = false;

	/**
	 * An install this process found still running, if any.
	 *
	 * The opposite fact to `pendingInstallFailure`, and kept apart from it: this
	 * one means the update is still in progress and the user has to leave the app
	 * closed for it to finish. Nothing may be cleared, reaped or reported while
	 * it is up.
	 */
	private pendingInstallInFlight: InstallInFlightPayload | null = null;
	private installInFlightDelivered = false;

	/**
	 * True once this process has seen its own install run.
	 *
	 * It is what lets a later failure name the real cause: an install this app
	 * watched start and then not finish, on a machine where the app was open for
	 * part of it, was cancelled by that relaunch (Squirrel asks whether any
	 * instance is running before it swaps), and saying "the update didn't finish"
	 * there sends the user back to retry the one thing that cannot work.
	 */
	private installWasInFlight = false;

	/** The pending re-check of a live install, while the app is open. */
	private installInFlightTimer: NodeJS.Timeout | null = null;

	/**
	 * True once a quit following an in-flight install has made sure the app will
	 * come back.
	 *
	 * The two callers are the same quit seen twice - `window-all-closed` decides
	 * and `before-quit` runs as it goes through - so without this the launchd
	 * probe, the `ps` read and the "no watchdog is running" log all happen twice
	 * for one quit.
	 */
	private inFlightQuitWatchdogEnsured = false;

	/**
	 * How long the rebuild install leg may hold back for the fleet, and how often
	 * it re-reads it.
	 *
	 * FIELDS rather than the module's constants read in place, because the wait has
	 * to be drivable in milliseconds instead of ten minutes
	 * (`scripts/update-robustness.test.mjs`, the same lever `waitForBackendVersion`
	 * and the install budgets already are). The values they start at are the host
	 * tool's own, in `backend/fleet-drain.ts`, where the reasoning for the ten
	 * minutes lives - and where the module head records that the press reaching
	 * this pair is now only the REBUILD route's install leg (the operator's
	 * directive removed the restart-leg drains).
	 */
	public fleetDrainBudgetMs = FLEET_DRAIN_BUDGET_MS;
	public fleetDrainPollMs = FLEET_DRAIN_POLL_MS;

	/**
	 * How long a displaced runtime gets to retire on its own before the app puts
	 * its successor back, and how long the pre-swap live set must hold still first.
	 *
	 * Fields for the reason the pair above are: a service-level case has to drive
	 * the wait in milliseconds instead of the harness's real convergence window
	 * (30 s of settle inside a 60 s grace), and the numbers themselves - with the
	 * harness constants they come from - are argued in `backend/fleet-drain.ts`.
	 */
	public fleetRetireGraceMs = FLEET_RETIRE_GRACE_MS;
	public fleetRetireSettleMs = FLEET_RETIRE_SETTLE_MS;

	/**
	 * The engage's own three bounds: how long the session's events stream may take
	 * to announce its subscription, how often the held lease is renewed, and how
	 * long the stream is held while the runtime comes up.
	 *
	 * Fields for the reason the four above are - a service-level case drives them in
	 * milliseconds rather than paying twenty seconds per session - and the numbers
	 * themselves, with the harness constants they come from, are argued in
	 * `backend/session-engage.ts`.
	 */
	public sessionEngageOpenMs = SESSION_ENGAGE_OPEN_MS;
	public sessionEngageBeatMs = SESSION_ENGAGE_BEAT_MS;
	public sessionEngageHoldMs = SESSION_ENGAGE_HOLD_MS;

	/**
	 * How long the rebuild press IN FLIGHT has already spent waiting for the fleet.
	 *
	 * The budget above belongs to the PRESS, not to each drain (review round 1,
	 * m2): when the restart legs still drained, a rebuild press drained twice -
	 * once before the install and once before the restart - so a per-drain budget
	 * let one press hold the button for twenty minutes while the panel promised
	 * ten. The restart-leg drains are gone (2026-09-29 directive), so the ledger
	 * now carries at most one leg's spend; it is kept because the promise the
	 * draining copy makes is about the press, and because it is the seam the wait
	 * is driven through. Reset at the top of every press, in `updateBackend`,
	 * because the guarantee is about one press.
	 */
	private fleetDrainSpentMs = 0;

	/** S3: why this launch skips app-initiated update work; null for product launches. */
	private readonly quietReason: string | null;
	private readonly overnightWindowless: (() => boolean) | undefined;
	private readonly backgroundPrestageInitialDelayMs: number;
	private readonly serviceStartedAt = performance.now();
	private overnightInFlight = false;
	private overnightStayClosed = false;
	private overnightQuitBegan = false;
	private overnightDownload: CancellationToken | null = null;
	private stagedQuitApp: StagedQuitApp | null = null;
	private stagedManualApp: StagedManualApp | null = null;
	private manualPrestageInFlight: {
		version: string;
		artifactPath: string;
		artifactStatKey: string;
		abort: AbortController;
		promise: Promise<InstallerHandoff | null>;
	} | null = null;
	private verifiedArtifactCache: {
		artifactPath: string;
		statKey: string;
		version: string | null;
		expectedSha512: string | null;
		expectedSize: number | null;
		installedBundlePath: string | null;
		installedBundleSize: number | null;
		requiredFreeBytes: number;
	} | null = null;
	private installedBundleSealCache: {
		bundlePath: string;
		fingerprint: string;
	} | null = null;
	private disposed = false;
	private backgroundPrestageInFlight = false;
	private backgroundPrestageTargetVersion: string | null = null;
	private backgroundPrestageAbort: AbortController | null = null;
	private backgroundPrestagePromise: Promise<void> | null = null;
	private backgroundPrestageDelayTimer: NodeJS.Timeout | null = null;
	private readonly failedPrestageVersions = new Set<string>();
	private desktopWindowEpoch = 0;
	private suspended = false;
	private lastResume = performance.now();
	// Bound in constructor rather than arrow class fields so electron-vite's
	// V8 bytecode transform compiles cleanly while preserving listener identity.
	private readonly onPowerResume: () => void;
	private readonly onPowerSuspend: () => void;

	/**
	 * Initialize the update service
	 * @param mainWindow - The main application window
	 * @param backendService - Optional backend service manager for restarting the backend after updates
	 */
	constructor(
		mainWindow: BrowserWindow | null,
		backendService?: BackendServiceManager,
		/**
		 * S3 (mac proof capture): when set, this launch is a rig's armed boot
		 * (`devDriverQuietUpdatesReason` in `./dev-driver`) and the service skips
		 * the start-up seal repair, the periodic and post-wake checks, and the
		 * renderer's app-initiated (non-manual) check. Why: an agent run of the
		 * SHIPPED bundle must not delete files inside the bundle the operator is
		 * running, and an update card must not enter an evidence frame. Omitted
		 * (every product launch) leaves the service exactly as it was.
		 */
		options?: {
			quietReason?: string | null;
			overnightWindowless?: () => boolean;
			backgroundPrestageInitialDelayMs?: number;
		},
	) {
		this.onPowerResume = this.handlePowerResume.bind(this);
		this.onPowerSuspend = this.handlePowerSuspend.bind(this);
		this.mainWindow = mainWindow;
		this.backendService = backendService || null;
		this.quietReason = options?.quietReason ?? null;
		this.overnightWindowless = options?.overnightWindowless;
		this.backgroundPrestageInitialDelayMs =
			options?.backgroundPrestageInitialDelayMs ??
			BACKGROUND_PRESTAGE_INITIAL_DELAY_MS;

		// Determine if we're in dev mode
		// `app.isPackaged` alone: `ELECTRON_RENDERER_URL` used to switch a
		// PACKAGED app into dev mode (no updates) too, and a packaged build no
		// longer lets that variable decide anything (`./dev-renderer-url.ts`).
		this.isDevMode = !app.isPackaged;

		// Determine if this is an npx installation
		// Check if the app is running from a node_modules/.bin directory which is typical for npx
		const execPath = process.execPath;
		this.isNpxInstall =
			execPath.includes("node_modules/.bin") ||
			execPath.includes("node_modules\\.bin");

		// Get the backend URL from config.  Use 127.0.0.1 instead of localhost to avoid issues with local fetch.
		this.backendUrl = apiConfig.baseUrl.replace("localhost", "127.0.0.1");

		logger.info(
			`Update service initialized. Dev mode: ${this.isDevMode}, NPX install: ${this.isNpxInstall}`,
			LogFileType.UPDATE_SERVICE,
		);

		// Configure logging for autoUpdater
		autoUpdater.logger = {
			info: (message: string) =>
				logger.info(message, LogFileType.UPDATE_SERVICE),
			warn: (message: string) =>
				logger.warn(message, LogFileType.UPDATE_SERVICE),
			error: (message: string) =>
				logger.error(message, LogFileType.UPDATE_SERVICE),
			debug: (message: string) =>
				logger.debug(message, LogFileType.UPDATE_SERVICE),
		};

		// Configure autoUpdater
		autoUpdater.autoDownload = false;
		// Install only through the explicit "install now" action, which runs the
		// pre-flight checks first (see quit-and-install below). With this on, a
		// staged update is applied at whatever quit comes next - the user quits
		// for the day and Squirrel installs with no seal check, no marker and no
		// watchdog, and a failed install leaves them with no app (operator report,
		// 2026-09-11). The download stays staged on disk; "install now" re-checks it.
		autoUpdater.autoInstallOnAppQuit = false;

		// Set up event handlers
		this.setupUpdateEvents();

		// A marker left behind by a previous run means that run's install never
		// completed. Recover it before anything else can offer the update again.
		this.recoverPendingInstall();

		if (this.quietReason) {
			// S3: stop here - no seal repair, no schedule, no wake check. The IPC
			// handlers are still registered by the caller, so a MANUAL check still
			// works and nothing in the renderer meets a missing channel.
			logger.info(
				`Update service is quiet for this launch: ${this.quietReason}`,
				LogFileType.UPDATE_SERVICE,
			);
			return;
		}

		/*
		 * Then repair this bundle's seal, if an earlier run broke it.
		 *
		 * After the marker, deliberately: what is on disk about an install whose result
		 * the user still has to hear is reported first, and this pass can only affect
		 * the next install. Deferred, and unref'd, because the probe is a real
		 * `codesign --verify --deep` over the bundle - measured at 4.1 s and 4.3 s on
		 * the shipped 0.22.2 app on this machine, and the file's own note records 6.1 s
		 * for the ~1 GiB install - and nothing about the repair is time-critical while
		 * the app is up: the damage it repairs is what the NEXT launch is refused for.
		 * A quit before the timer fires simply leaves it to the next start, which is
		 * why this timer is unref'd rather than awaited.
		 */
		const sealProbe = setTimeout(() => {
			void this.repairReachableBundleSeals().catch((error: unknown) => {
				logger.warn(
					`Start-up seal check could not run: ${error instanceof Error ? error.message : String(error)}`,
					LogFileType.UPDATE_SERVICE,
				);
			});
		}, STARTUP_SEAL_PROBE_DELAY_MS);
		sealProbe.unref();

		// Start periodic update checks (every 5 minutes)
		this.startPeriodicUpdateChecks();

		/*
		 * A resume arms ONE check a moment later, for the failure this change's
		 * root cause turned out to be: see `POST_WAKE_CHECK_DELAY_MS`. The listener
		 * is registered here rather than in `startPeriodicUpdateChecks` because it
		 * is about the machine's state, not about the schedule.
		 */
		powerMonitor.on("resume", this.onPowerResume);
		powerMonitor.on("suspend", this.onPowerSuspend);
	}

	private handlePowerResume(): void {
		this.suspended = false;
		this.lastResume = performance.now();
		this.armPostWakeCheck();
	}

	private handlePowerSuspend(): void {
		this.suspended = true;
	}

	/**
	 * Arm the single check that follows a resume, or leave the armed one alone.
	 *
	 * `unref`'d like the seal probe: a quit before it fires loses nothing, because
	 * the next launch checks and the five-minute tick is still there.
	 */
	private armPostWakeCheck(): void {
		if (this.postWakeCheckTimer) return;
		this.postWakeCheckTimer = setTimeout(() => {
			this.postWakeCheckTimer = null;
			logger.info(
				"Running the update check this machine's wake armed",
				LogFileType.UPDATE_SERVICE,
			);
			void this.checkScheduledUpdates();
		}, POST_WAKE_CHECK_DELAY_MS);
		this.postWakeCheckTimer.unref();
	}

	/**
	 * Start periodic update checks
	 * Checks for updates every 5 minutes
	 */
	private startPeriodicUpdateChecks(): void {
		// Clear any existing interval
		if (this.updateCheckInterval) {
			clearInterval(this.updateCheckInterval);
		}

		// Set up new interval (5 minutes = 300000 ms)
		this.updateCheckInterval = setInterval(() => {
			logger.info(
				"Running scheduled update check (every 5 minutes)",
				LogFileType.UPDATE_SERVICE,
			);
			void this.checkScheduledUpdates();
		}, 300000);

		logger.info(
			"Periodic update checks scheduled (every 5 minutes)",
			LogFileType.UPDATE_SERVICE,
		);
	}

	/** The service stays alive without a window on macOS. A reopened window
	 * revokes every overnight windowless plan made during the previous interval. */
	public setDesktopWindow(window: BrowserWindow | null): void {
		this.desktopWindowEpoch++;
		this.mainWindow = window;
		if (window && this.overnightInFlight) this.overnightDownload?.cancel();
	}

	/** An intentional Quit never waits for discovery, staging or the network,
	 * while preserving an already-staged stay-closed app bundle for will-quit. */
	public stopOvernightChecks(): void {
		this.overnightQuitBegan = true;
		this.backgroundPrestageAbort?.abort();
		this.manualPrestageInFlight?.abort.abort();
		this.discardStagedManualApp();
		this.overnightDownload?.cancel();
		if (this.postWakeCheckTimer) {
			clearTimeout(this.postWakeCheckTimer);
			this.postWakeCheckTimer = null;
		}
		if (this.backgroundPrestageDelayTimer) {
			clearTimeout(this.backgroundPrestageDelayTimer);
			this.backgroundPrestageDelayTimer = null;
		}
	}

	/** A declined quit dialog cancels quit; resume normal automatic update checks. */
	public resumeAfterCancelledQuit(): void {
		this.overnightQuitBegan = false;
	}

	public canScheduleOvernight(): boolean {
		return (
			this.overnightWindowless !== undefined &&
			process.platform === "darwin" &&
			app.isPackaged &&
			!this.isNpxInstall &&
			!this.quietReason
		);
	}

	private automaticPreference(): boolean | null {
		return readOvernightUpdatePreference(app.getPath("userData"));
	}

	private shouldSuppressRendererEvents(): boolean {
		return this.backgroundPrestageInFlight || this.overnightInFlight;
	}

	private isStagedQuitAppIntact(staged: StagedQuitApp | null): boolean {
		if (!staged || staged.intent !== "stay-closed") return false;
		const bundlePath = this.runningBundlePath();
		return (
			bundlePath !== null &&
			staged.incumbentBundlePath === bundlePath &&
			staged.incumbentVersion === app.getVersion() &&
			this.isNewerVersion(staged.targetVersion, app.getVersion()) &&
			existsSync(staged.handoff.stagedAppPath) &&
			existsSync(staged.handoff.statePath) &&
			isExecutableFile(staged.handoff.shipItPath)
		);
	}

	private discardStagedQuitApp(): void {
		const staged = this.stagedQuitApp;
		this.stagedQuitApp = null;
		if (staged) this.discardPreparedApp(staged.handoff);
	}

	private artifactStatFingerprint(artifactPath: string): string | null {
		try {
			const stat = statSync(artifactPath);
			return `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}:${stat.ino}`;
		} catch {
			return null;
		}
	}

	private isStagedManualAppIntact(
		staged: StagedManualApp | null,
		version: string | null,
		artifactPath: string | null,
	): boolean {
		if (!staged || !version || !artifactPath) return false;
		const bundlePath = this.runningBundlePath();
		const statKey = this.artifactStatFingerprint(artifactPath);
		return (
			bundlePath !== null &&
			statKey !== null &&
			staged.targetVersion === version &&
			staged.artifactPath === artifactPath &&
			staged.artifactStatKey === statKey &&
			staged.incumbentBundlePath === bundlePath &&
			staged.incumbentVersion === app.getVersion() &&
			this.isNewerVersion(staged.targetVersion, app.getVersion()) &&
			existsSync(staged.handoff.stagedAppPath) &&
			existsSync(staged.handoff.statePath) &&
			isExecutableFile(staged.handoff.shipItPath)
		);
	}

	private discardStagedManualApp(): void {
		const staged = this.stagedManualApp;
		this.stagedManualApp = null;
		if (staged) this.discardPreparedApp(staged.handoff);
	}

	private takeIntactManualStagedApp(
		info: UpdateInfo | null,
		artifactPath: string | null,
	): InstallerHandoff | null {
		const staged = this.stagedManualApp;
		if (!staged) return null;
		if (
			this.isStagedManualAppIntact(staged, info?.version ?? null, artifactPath)
		) {
			this.stagedManualApp = null;
			return staged.handoff;
		}
		this.discardStagedManualApp();
		return null;
	}

	private async cancelManualBackgroundPrestage(): Promise<void> {
		const inFlight = this.manualPrestageInFlight;
		if (!inFlight) return;
		inFlight.abort.abort();
		try {
			await inFlight.promise;
		} catch {
			// Best-effort abort; pre-stage handles and logs its own errors.
		}
	}

	private adoptStagedQuitAppForManual(
		info: UpdateInfo | null,
		artifactPath: string | null,
	): InstallerHandoff | null {
		const staged = this.stagedQuitApp;
		if (!staged) return null;
		const version = info?.version ?? null;
		if (
			!version ||
			staged.targetVersion !== version ||
			(artifactPath !== null && staged.artifactPath !== artifactPath) ||
			!this.isStagedQuitAppIntact(staged)
		) {
			this.discardStagedQuitApp();
			return null;
		}
		const bundleId = this.bundleIdentifier(staged.incumbentBundlePath);
		if (!bundleId) {
			this.discardStagedQuitApp();
			return null;
		}
		// Consume immediately before switching the plist to relaunch mode.
		this.stagedQuitApp = null;
		try {
			writeFileSync(
				staged.handoff.statePath,
				JSON.stringify(
					shipItStatePlist({
						bundleIdentifier: bundleId,
						targetBundlePath: staged.incumbentBundlePath,
						updateBundlePath: staged.handoff.stagedAppPath,
						launchAfterInstallation: true,
					}),
				),
			);
			return staged.handoff;
		} catch (error) {
			logger.warn(
				`Could not switch pre-staged stay-closed plist to manual relaunch: ${String(error)}`,
				LogFileType.UPDATE_SERVICE,
			);
			this.discardPreparedApp(staged.handoff);
			return null;
		}
	}

	private shouldUseAutomaticPrestage(info: UpdateInfo): boolean {
		return (
			currentUpdateOperation() === null &&
			this.canScheduleOvernight() &&
			this.automaticPreference() === true &&
			process.versions.electron === STAY_CLOSED_SHIPIT_ELECTRON_VERSION &&
			app.isInApplicationsFolder() &&
			!this.failedPrestageVersions.has(info.version)
		);
	}

	/**
	 * Coordinate background pre-staging after a verified download so at most ONE
	 * extraction (`ditto` + `codesign`) runs for a release:
	 * - When automatic stay-closed pre-staging is eligible, run only that lane
	 *   (manual "Install now" adopts its extracted `.app` and flips only the
	 *   sibling state plist to `launchAfterInstallation: true`).
	 * - Otherwise run only the lock-free manual background pre-stage lane.
	 */
	private prestageDownloadedUpdate(info: UpdateInfo): void {
		if (this.shouldUseAutomaticPrestage(info)) {
			this.scheduleBackgroundPrestage(info);
		} else {
			this.startManualBackgroundPrestage(info);
		}
	}

	/**
	 * Quietly extract and seal-verify a downloaded manual desktop update in the
	 * background right after `update-downloaded` verifies the zip, so clicking
	 * "Install now" reuses the staged `.app` immediately instead of blocking
	 * 50+ s on `ditto` + `codesign`.
	 *
	 * Never acquires the app update lock, never disables UI buttons, and uses a
	 * single-flight promise + AbortController so an "Install now" click mid-stage
	 * joins the SAME extraction rather than spawning a duplicate.
	 */
	private startManualBackgroundPrestage(info: UpdateInfo): void {
		if (
			process.platform !== "darwin" ||
			!app.isPackaged ||
			this.quietReason ||
			this.overnightQuitBegan ||
			this.overnightInFlight ||
			this.backgroundPrestageInFlight
		)
			return;
		const version = info.version;
		if (
			!isReadableVersion(version) ||
			!this.isNewerVersion(version, app.getVersion()) ||
			this.failedVerificationVersions.has(version)
		)
			return;
		if (
			this.stagedQuitApp?.targetVersion === version &&
			this.isStagedQuitAppIntact(this.stagedQuitApp)
		) {
			return;
		}
		const zipPath = this.verifiedArtifactPath;
		if (!zipPath) return;
		const artifactStatKey = this.artifactStatFingerprint(zipPath);
		if (!artifactStatKey) return;
		const bundlePath = this.runningBundlePath();
		if (!bundlePath || this.runningFromDiskImage() !== null) return;
		const shipItPath = shipItPathInBundle(bundlePath);
		if (!shipItPath || !isExecutableFile(shipItPath)) return;
		const userDataDir = app.getPath("userData");
		if (!sameVolume(deviceId(userDataDir), deviceId(bundlePath))) return;

		if (this.isStagedManualAppIntact(this.stagedManualApp, version, zipPath)) {
			return;
		}
		if (
			this.manualPrestageInFlight &&
			this.manualPrestageInFlight.version === version &&
			this.manualPrestageInFlight.artifactPath === zipPath &&
			this.manualPrestageInFlight.artifactStatKey === artifactStatKey
		) {
			return;
		}
		// Supersede any stale manual prestage for an older version or artifact.
		this.manualPrestageInFlight?.abort.abort();
		this.discardStagedManualApp();

		const abort = new AbortController();
		const promise = (async (): Promise<InstallerHandoff | null> => {
			let stagedHandoff: InstallerHandoff | null = null;
			let committed = false;
			try {
				const outcome = await this.stageInstallerHandoff(info, "manual", {
					signal: abort.signal,
					zipPath,
				});
				if (outcome.kind !== "staged") return null;
				stagedHandoff = outcome.handoff;
				const currentStatKey = this.artifactStatFingerprint(zipPath);
				if (
					abort.signal.aborted ||
					this.overnightQuitBegan ||
					this.lastUpdateInfo?.version !== version ||
					this.verifiedArtifactPath !== zipPath ||
					currentStatKey !== artifactStatKey
				) {
					return null;
				}
				const previous = this.stagedManualApp;
				this.stagedManualApp = {
					targetVersion: version,
					artifactPath: zipPath,
					artifactStatKey,
					incumbentBundlePath: bundlePath,
					incumbentVersion: app.getVersion(),
					handoff: stagedHandoff,
				};
				committed = true;
				if (
					previous &&
					previous.handoff.stagingRoot !== stagedHandoff.stagingRoot
				) {
					this.discardPreparedAppAsync(previous.handoff);
				}
				logger.info(
					`Pre-staged manual app update for version ${version} at ${stagedHandoff.stagingRoot}.`,
					LogFileType.UPDATE_SERVICE,
				);
				return stagedHandoff;
			} catch (error) {
				if (!abort.signal.aborted) {
					logger.warn(
						`Background manual pre-staging deferred for ${version}: ${String(error)}`,
						LogFileType.UPDATE_SERVICE,
					);
				}
				return null;
			} finally {
				if (stagedHandoff && !committed) {
					this.discardPreparedApp(stagedHandoff);
				}
				if (this.manualPrestageInFlight?.abort === abort) {
					this.manualPrestageInFlight = null;
				}
			}
		})();
		this.manualPrestageInFlight = {
			version,
			artifactPath: zipPath,
			artifactStatKey,
			abort,
			promise,
		};
	}

	private scheduleBackgroundPrestage(info: UpdateInfo): void {
		if (
			!this.canScheduleOvernight() ||
			this.overnightQuitBegan ||
			this.overnightInFlight ||
			this.backgroundPrestageInFlight
		)
			return;
		const elapsed = performance.now() - this.serviceStartedAt;
		const remaining = this.backgroundPrestageInitialDelayMs - elapsed;
		if (remaining <= 0) {
			void this.maybePrestageDesktopUpdate(info);
			return;
		}
		if (this.backgroundPrestageDelayTimer) {
			clearTimeout(this.backgroundPrestageDelayTimer);
		}
		this.backgroundPrestageDelayTimer = setTimeout(() => {
			this.backgroundPrestageDelayTimer = null;
			void this.maybePrestageDesktopUpdate(info);
		}, remaining);
		this.backgroundPrestageDelayTimer.unref();
	}

	private hasInFlightUpdateWork(): boolean {
		return (
			this.appChecksInFlight > 0 ||
			this.appFeedAbandonedFetches.size > 0 ||
			this.appFeedFetchInFlight !== null ||
			this.serverUpdateInFlight ||
			this.manualPrestageInFlight !== null ||
			this.updateStage !== "idle" ||
			this.backendService?.checkIsAutoUpdating() === true
		);
	}

	private async cancelBackgroundPrestage(): Promise<void> {
		if (this.backgroundPrestageDelayTimer) {
			clearTimeout(this.backgroundPrestageDelayTimer);
			this.backgroundPrestageDelayTimer = null;
		}
		this.backgroundPrestageAbort?.abort();
		if (this.backgroundPrestageInFlight) {
			this.overnightDownload?.cancel();
		}
		const pending = this.backgroundPrestagePromise;
		if (pending) {
			try {
				await pending;
			} catch {
				// The pre-stage task logs its own error and releases its lease in finally.
			}
		}
	}

	private async findVerifiedCachedArtifact(
		info: UpdateInfo,
	): Promise<string | null> {
		const verified = await this.verifyStagedArtifactForInfo(info, {
			mutateVerifiedState: false,
		});
		return verified.ok ? verified.artifactPath : null;
	}

	/**
	 * Quietly download and pre-stage a stay-closed ShipIt bundle in the
	 * background so explicit Cmd+Q (or overnight windowless cutover) can swap
	 * immediately without reopening. Single-slot, renderer-silent, preemptible.
	 */
	private async maybePrestageDesktopUpdate(info: UpdateInfo): Promise<void> {
		// Cheap local eligibility pre-checks BEFORE any network or disk I/O.
		if (!this.canScheduleOvernight()) return;
		if (this.automaticPreference() !== true) return;
		if (
			this.overnightQuitBegan ||
			this.overnightInFlight ||
			this.backgroundPrestageInFlight
		)
			return;
		if (process.versions.electron !== STAY_CLOSED_SHIPIT_ELECTRON_VERSION) {
			logger.info(
				`Skipping automatic update pre-staging: unsupported Electron runtime ${process.versions.electron ?? "unknown"} (expected ${STAY_CLOSED_SHIPIT_ELECTRON_VERSION}).`,
				LogFileType.UPDATE_SERVICE,
			);
			return;
		}
		if (
			!isReadableVersion(info.version) ||
			!this.isNewerVersion(info.version, app.getVersion())
		)
			return;
		if (
			this.failedVerificationVersions.has(info.version) ||
			this.failedPrestageVersions.has(info.version)
		)
			return;
		if (
			this.stagedQuitApp?.targetVersion === info.version &&
			this.isStagedQuitAppIntact(this.stagedQuitApp)
		)
			return;
		if (
			this.stagedManualApp?.targetVersion === info.version &&
			this.isStagedManualAppIntact(
				this.stagedManualApp,
				info.version,
				this.verifiedArtifactPath,
			)
		)
			return;
		if (!this.noOvernightInstallMarker()) return;
		if (
			currentUpdateOperation() !== null ||
			this.hasInFlightUpdateWork() ||
			this.livePendingInstallMarker() !== null
		)
			return;
		const bundlePath = this.runningBundlePath();
		if (
			!bundlePath ||
			!app.isInApplicationsFolder() ||
			this.runningFromDiskImage() !== null ||
			!legacyEnvironmentsAllowAppUpdate(managedSupportRoot(app.getPath("home")))
		)
			return;
		const shipItPath = shipItPathInBundle(bundlePath);
		if (!shipItPath || !isExecutableFile(shipItPath)) return;
		const userDataDir = app.getPath("userData");
		if (!sameVolume(deviceId(userDataDir), deviceId(bundlePath))) return;
		const installedBundleSize = measureDirectoryBytes(bundlePath) ?? 0;
		const files = (info.files ?? []) as UpdateFileMetadata[];
		const artifactSize =
			files.find((f) => typeof f?.size === "number" && f.size > 0)?.size ?? 0;
		const neededBytes = Math.max(
			requiredDiskBytes({ artifactSize, installedBundleSize }),
			APP_OWNED_PUBLISH_HEADROOM_BYTES,
		);
		const bundleFree = this.freeBytesAt(path.dirname(bundlePath));
		const userDataFree = this.freeBytesAt(userDataDir);
		const minFree =
			bundleFree != null && userDataFree != null
				? Math.min(bundleFree, userDataFree)
				: (bundleFree ?? userDataFree);
		if (minFree == null || minFree < neededBytes) return;
		if (
			this.overnightQuitBegan ||
			this.overnightInFlight ||
			this.backgroundPrestageInFlight ||
			this.hasInFlightUpdateWork() ||
			!this.noOvernightInstallMarker() ||
			this.livePendingInstallMarker() !== null
		)
			return;

		const release = acquireUpdateOperation("overnight");
		if (!release) return;

		const abort = new AbortController();
		this.backgroundPrestageAbort = abort;
		this.backgroundPrestageInFlight = true;
		this.backgroundPrestageTargetVersion = info.version;

		const run = (async () => {
			const previousDownloaded = this.downloadedArtifactPath;
			const previousVerified = this.verifiedArtifactPath;
			const savedStage = this.updateStage;
			let prepared:
				| (PreparedAppInstall & {
						handoff: InstallerHandoff;
						intent: "stay-closed";
				  })
				| null = null;
			let committed = false;
			try {
				if ((await this.readBundleSeal(bundlePath)).seal.kind !== "sealed") {
					this.failedPrestageVersions.add(info.version);
					return;
				}
				if (
					abort.signal.aborted ||
					this.overnightQuitBegan ||
					this.automaticPreference() !== true ||
					this.hasInFlightUpdateWork()
				)
					return;

				// Pin predecessors whenever an owned managed backend is active so a
				// successor app repair cannot delete environments beneath detached work.
				const backend = this.backendService;
				if (backend) {
					const options = managedPythonOptions();
					const selected = readManagedSelection(options);
					if (selected && selected.venv === backend.getVenvPath()) {
						let pinned = false;
						try {
							pinned = await retainManagedOvernightPredecessors(
								options,
								selected.venv,
							);
						} catch (error) {
							logger.warn(
								`Background update pre-staging aborted: could not retain managed predecessors: ${String(error)}`,
								LogFileType.UPDATE_SERVICE,
							);
							return;
						}
						if (!pinned) return;
					}
				}
				if (
					abort.signal.aborted ||
					this.overnightQuitBegan ||
					this.automaticPreference() !== true ||
					this.hasInFlightUpdateWork()
				)
					return;

				// Reuse electron-updater's verified cache if present, without clobbering
				// manual downloadedArtifactPath/verifiedArtifactPath on failure.
				let artifactPath = await this.findVerifiedCachedArtifact(info);
				if (!artifactPath) {
					const cancellationToken = new CancellationToken();
					this.overnightDownload = cancellationToken;
					const onAbort = () => cancellationToken.cancel();
					abort.signal.addEventListener("abort", onAbort, { once: true });
					try {
						const paths = await this.downloadAppUpdate(cancellationToken);
						if (!Array.isArray(paths)) {
							if (!abort.signal.aborted)
								this.failedPrestageVersions.add(info.version);
							return;
						}
						artifactPath = paths[0] ?? this.downloadHelper()?.file ?? null;
					} catch {
						if (!abort.signal.aborted)
							this.failedPrestageVersions.add(info.version);
						return;
					} finally {
						abort.signal.removeEventListener("abort", onAbort);
						this.overnightDownload = null;
					}
				}
				if (
					!artifactPath ||
					abort.signal.aborted ||
					this.overnightQuitBegan ||
					this.automaticPreference() !== true
				)
					return;

				const staged = await this.prepareStrictAppInstall(info, "stay-closed", {
					signal: abort.signal,
					artifactPath,
				});
				if (!staged || staged.intent !== "stay-closed") {
					if (!abort.signal.aborted)
						this.failedPrestageVersions.add(info.version);
					return;
				}
				prepared = { ...staged, intent: "stay-closed", artifactPath };
				if (
					abort.signal.aborted ||
					this.overnightQuitBegan ||
					this.automaticPreference() !== true ||
					!this.noOvernightInstallMarker()
				)
					return;

				const next: StagedQuitApp = {
					targetVersion: prepared.targetVersion,
					intent: "stay-closed",
					handoff: prepared.handoff,
					artifactPath,
					incumbentBundlePath: bundlePath,
					incumbentVersion: app.getVersion(),
				};
				const previous = this.stagedQuitApp;
				this.stagedQuitApp = next;
				committed = true;
				if (
					previous &&
					previous.handoff.stagingRoot !== next.handoff.stagingRoot
				) {
					this.discardPreparedAppAsync(previous.handoff);
				}
				logger.info(
					`Pre-staged stay-closed app update for version ${next.targetVersion} at ${next.handoff.stagingRoot}.`,
					LogFileType.UPDATE_SERVICE,
				);
			} catch (error) {
				if (!abort.signal.aborted) {
					this.failedPrestageVersions.add(info.version);
					logger.warn(
						`Background update pre-staging deferred for ${info.version}: ${String(error)}`,
						LogFileType.UPDATE_SERVICE,
					);
				}
			} finally {
				if (prepared && !committed) {
					this.discardPreparedApp(prepared.handoff);
				}
				// Never clobber manual artifact state on failure or abort.
				if (!committed || previousDownloaded !== null) {
					this.downloadedArtifactPath = previousDownloaded;
				}
				if (!committed || previousVerified !== null) {
					this.verifiedArtifactPath = previousVerified;
				}
				this.updateStage = savedStage;
				this.backgroundPrestageAbort = null;
				this.backgroundPrestageInFlight = false;
				this.backgroundPrestageTargetVersion = null;
				this.backgroundPrestagePromise = null;
				release();
			}
		})();
		this.backgroundPrestagePromise = run;
		await run;
	}

	private overnightAllowed(epoch: number): boolean {
		if (
			!this.canScheduleOvernight() ||
			this.overnightQuitBegan ||
			this.suspended ||
			this.desktopWindowEpoch !== epoch ||
			this.mainWindow !== null ||
			!this.overnightWindowless?.() ||
			this.automaticPreference() !== true
		)
			return false;
		try {
			return (
				powerMonitor.getSystemIdleState(1) !== "unknown" &&
				isOvernightUpdateAllowed({
					enabled: true,
					now: new Date(),
					idleSeconds: powerMonitor.getSystemIdleTime(),
					secondsSinceMonitorStartOrWake:
						(performance.now() - this.lastResume) / 1000,
				})
			);
		} catch {
			return false;
		}
	}

	private async checkScheduledUpdates(): Promise<void> {
		if (!this.mainWindow && this.canScheduleOvernight()) {
			await this.tryOvernightUpdate();
			return;
		}
		if (!this.overnightInFlight && !this.overnightQuitBegan)
			await this.checkForAllUpdates(true);
	}

	private async tryOvernightUpdate(): Promise<void> {
		const backend = this.backendService;
		const epoch = this.desktopWindowEpoch;
		const allowed = () =>
			this.overnightAllowed(epoch) && this.noOvernightInstallMarker();
		if (
			!backend ||
			!allowed() ||
			this.overnightInFlight ||
			this.backgroundPrestageInFlight ||
			this.appChecksInFlight > 0 ||
			this.appFeedAbandonedFetches.size > 0 ||
			this.appFeedFetchInFlight !== null ||
			this.serverUpdateInFlight ||
			this.updateStage !== "idle" ||
			backend.checkIsAutoUpdating()
		)
			return;
		const instance = backend.overnightUpdateInstance();
		if (!instance) {
			// No private stop channel means no cutover. Still discover desktop
			// releases for a later explicit quit, just as with an open window.
			// The combined check can repair backend drift; it is not licensed here.
			if (currentUpdateOperation() === null) await this.checkForUpdates(true);
			return;
		}
		const release = acquireUpdateOperation("overnight");
		if (!release) return;
		// These are the same main-side holds the manual updater and reconnect
		// read. Hold them through preparation AND stop/recovery, not just quit.
		this.overnightInFlight = true;
		backend.setAutoUpdating(true);
		try {
			const options = managedPythonOptions();
			const selected = readManagedSelection(options);
			if (!selected || selected.venv !== backend.getVenvPath()) return;
			// Read the release directly via the established PyPI source. The manual
			// check also repairs drift, which is not licensed by this private stop.
			const appStatus = await this.checkForUpdates(true, false, "overnight");
			const appInfo = this.lastUpdateInfo;
			if (!allowed()) return;
			const backendRelease = await this.getLatestPypiVersion(
				selected.backendVersion,
			);
			const targets = overnightTargets(
				appStatus === "current"
					? null
					: appStatus === "available"
						? appInfo?.version
						: undefined,
				backendRelease !== null &&
					isReadableVersion(backendRelease) &&
					isReadableVersion(selected.backendVersion)
					? this.isNewerVersion(backendRelease, selected.backendVersion)
						? backendRelease
						: null
					: undefined,
			);
			if (!targets || backend.overnightUpdateInstance() !== instance) return;
			if (
				targets.app &&
				!targets.backend &&
				!(await retainManagedOvernightPredecessors(options, selected.venv))
			)
				return;
			const enoughSpace = () =>
				(this.freeBytesAt(managedPythonRoot(options)) ?? 0) >=
				APP_OWNED_PUBLISH_HEADROOM_BYTES;
			// Check before detaching a cached stage as well as on a fresh download.
			// A rollback may have restored the old runtime since pre-staging.
			const cutoverAllowed = () =>
				allowed() &&
				(!targets.app || legacyEnvironmentsAllowAppUpdate(options.support));
			let reusedStagedQuitApp: StagedQuitApp | null = null;
			let lastStopResult: IdleStopResult | null = null;
			await runOvernightCutover<
				PreparedAppInstall & {
					handoff: InstallerHandoff;
					intent: "stay-closed";
				}
			>(targets, {
				allowed: cutoverAllowed,
				stageApp: (version) => {
					if (
						this.stagedQuitApp?.targetVersion === version &&
						this.isStagedQuitAppIntact(this.stagedQuitApp)
					) {
						// Detach and reuse the pre-staged stay-closed bundle rather than
						// re-downloading and re-extracting.
						reusedStagedQuitApp = this.stagedQuitApp;
						this.stagedQuitApp = null;
						return Promise.resolve({
							targetVersion: reusedStagedQuitApp.targetVersion,
							handoff: reusedStagedQuitApp.handoff,
							intent: "stay-closed" as const,
							artifactPath: reusedStagedQuitApp.artifactPath,
						});
					}
					return appInfo?.version === version
						? this.prepareOvernightApp(appInfo, cutoverAllowed)
						: Promise.resolve(null);
				},
				publishBackend: async (target, authorize) => {
					if (!enoughSpace()) return false;
					const result = await updateManagedPython(
						options,
						(venv, python) => this.installEnvironmentInto(venv, python, target),
						{
							target,
							isNewer: (candidate, subject) =>
								this.isNewerVersion(candidate, subject),
							overnight: {
								expectedVenv: selected.venv,
								authorize: (candidate) =>
									candidate.backendVersion === target && enoughSpace()
										? authorize()
										: Promise.resolve(false),
							},
						},
					);
					return result.replaced;
				},
				stop: async () => {
					lastStopResult = await backend.stopForOvernightUpdate(
						instance,
						cutoverAllowed,
					);
					return lastStopResult === "stopped";
				},
				installApp: (version, prepared) =>
					prepared.targetVersion === version &&
					this.commitStayClosedAppHandoff(prepared, { callAppQuit: true }),
				recover: async () => {
					if (!this.overnightQuitBegan && backend.getOwnedPid() === null)
						await backend.start({ quiet: true });
				},
				discardApp: (prepared) => {
					// If overnight deferred solely because the backend had active work
					// (`deferred owned-work`) and policy/version still match, restore the
					// detached pre-staged bundle instead of discarding it.
					if (
						reusedStagedQuitApp !== null &&
						prepared.handoff === reusedStagedQuitApp.handoff &&
						lastStopResult === "deferred" &&
						!this.overnightQuitBegan &&
						this.automaticPreference() === true &&
						this.noOvernightInstallMarker() &&
						this.stagedQuitApp === null &&
						this.isStagedQuitAppIntact(reusedStagedQuitApp)
					) {
						this.stagedQuitApp = reusedStagedQuitApp;
						return;
					}
					this.discardPreparedApp(prepared.handoff);
				},
			});
		} catch (error) {
			if (!(error instanceof OvernightPromotionDeferred))
				logger.warn(
					`Overnight update deferred: ${String(error)}`,
					LogFileType.UPDATE_SERVICE,
				);
		} finally {
			// A committed native child owns the quit. A second installer cannot
			// race it even if Electron takes time to finish closing.
			if (!this.overnightStayClosed) {
				this.updateStage = "idle";
				backend.setAutoUpdating(false);
				release();
			}
			this.overnightInFlight = false;
		}
	}

	/**
	 * Synchronous, single-use handoff called at a clean will-quit exit terminal
	 * to install a pre-staged stay-closed app bundle without reopening.
	 */
	public handoffStagedUpdateForExplicitQuit(): boolean {
		if (process.platform !== "darwin") return false;
		const staged = this.stagedQuitApp;
		if (!staged || staged.intent !== "stay-closed") return false;
		// Consume immediately so a re-entered quit pass can never hand off twice.
		this.stagedQuitApp = null;
		const bundlePath = this.runningBundlePath();
		if (
			!this.canScheduleOvernight() ||
			this.automaticPreference() !== true ||
			process.versions.electron !== STAY_CLOSED_SHIPIT_ELECTRON_VERSION ||
			!bundlePath ||
			!app.isInApplicationsFolder() ||
			this.runningFromDiskImage() !== null ||
			!legacyEnvironmentsAllowAppUpdate(
				managedSupportRoot(app.getPath("home")),
			) ||
			this.backgroundPrestageInFlight ||
			this.overnightInFlight ||
			this.updateStage !== "idle" ||
			this.inFlightQuitWatchdogEnsured ||
			nativeFallback !== null ||
			this.overnightStayClosed ||
			staged.incumbentBundlePath !== bundlePath ||
			staged.incumbentVersion !== app.getVersion() ||
			!this.isNewerVersion(staged.targetVersion, app.getVersion()) ||
			!existsSync(staged.handoff.stagedAppPath) ||
			!existsSync(staged.handoff.statePath) ||
			!isExecutableFile(staged.handoff.shipItPath) ||
			!this.noOvernightInstallMarker()
		) {
			this.discardPreparedApp(staged.handoff);
			return false;
		}
		const release = acquireUpdateOperation("overnight");
		if (!release) {
			this.discardPreparedApp(staged.handoff);
			return false;
		}
		const committed = this.commitStayClosedAppHandoff(
			{
				targetVersion: staged.targetVersion,
				handoff: staged.handoff,
				intent: "stay-closed",
				artifactPath: staged.artifactPath,
			},
			{ callAppQuit: false, releaseLease: release },
		);
		if (!committed) {
			release();
			this.discardPreparedApp(staged.handoff);
		}
		return committed;
	}

	private noOvernightInstallMarker(): boolean {
		// A torn or unreadable marker is not proof nobody is installing.
		for (const marker of [
			pendingInstallMarkerPath(this.markerDir()),
			pendingServerUpdateMarkerPath(this.markerDir()),
		]) {
			try {
				lstatSync(marker);
				return false;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
			}
		}
		return true;
	}

	private async prepareOvernightApp(
		info: UpdateInfo,
		allowed: () => boolean,
	): Promise<
		| (PreparedAppInstall & {
				handoff: InstallerHandoff;
				intent: "stay-closed";
		  })
		| null
	> {
		// Only the pinned native implementation has a proven stay-closed bit.
		if (
			process.versions.electron !== STAY_CLOSED_SHIPIT_ELECTRON_VERSION ||
			!isReadableVersion(info.version)
		)
			return null;
		const bundle = this.runningBundlePath();
		if (
			!bundle ||
			!app.isInApplicationsFolder() ||
			this.runningFromDiskImage() !== null ||
			(await this.readBundleSeal(bundle)).seal.kind !== "sealed" ||
			!allowed()
		)
			return null;
		// MacUpdater may resolve [] when autoInstallOnAppQuit is false; its
		// download helper has the path from that exact provider operation.
		this.downloadedArtifactPath = null;
		this.verifiedArtifactPath = null;
		const cancellationToken = new CancellationToken();
		this.overnightDownload = cancellationToken;
		let artifactPath: string | null = null;
		try {
			const paths = await this.downloadAppUpdate(cancellationToken);
			if (!Array.isArray(paths)) return null;
			artifactPath = paths[0] ?? this.downloadHelper()?.file ?? null;
			this.downloadedArtifactPath = artifactPath;
		} finally {
			this.overnightDownload = null;
		}
		if (
			!allowed() ||
			!artifactPath ||
			this.lastUpdateInfo?.version !== info.version
		)
			return null;
		const prepared = await this.prepareStrictAppInstall(info, "stay-closed", {
			artifactPath,
		});
		return prepared && prepared.intent === "stay-closed"
			? { ...prepared, intent: "stay-closed", artifactPath }
			: null;
	}

	private discardPreparedApp(handoff: InstallerHandoff | null): void {
		if (!handoff) return;
		try {
			rmSync(handoff.stagingRoot, { recursive: true, force: true });
		} catch (error) {
			logger.warn(
				`Could not remove unused staged update: ${String(error)}`,
				LogFileType.UPDATE_SERVICE,
			);
		}
		if (handoff.statePath) {
			try {
				rmSync(handoff.statePath, { force: true });
			} catch (error) {
				logger.warn(
					`Could not remove unused staged state plist: ${String(error)}`,
					LogFileType.UPDATE_SERVICE,
				);
			}
		}
	}

	private discardPreparedAppAsync(handoff: InstallerHandoff | null): void {
		if (!handoff) return;
		void rm(handoff.stagingRoot, { recursive: true, force: true }).catch(
			(error) => {
				logger.warn(
					`Could not remove replaced staged update: ${String(error)}`,
					LogFileType.UPDATE_SERVICE,
				);
			},
		);
		if (handoff.statePath) {
			void rm(handoff.statePath, { force: true }).catch((error) => {
				logger.warn(
					`Could not remove replaced staged state plist: ${String(error)}`,
					LogFileType.UPDATE_SERVICE,
				);
			});
		}
	}

	// -----------------------------------------------------------------------
	// Install robustness
	// -----------------------------------------------------------------------

	/**
	 * Where the pending-update marker lives.
	 *
	 * userData, not the app bundle: the marker has to survive the bundle being
	 * replaced (that is exactly the case it describes) and it must not be inside
	 * the thing ShipIt is swapping.
	 */
	private markerDir(): string {
		return app.getPath("userData");
	}

	/**
	 * The environment every python this service spawns has to run under.
	 *
	 * The bundled venv's `python` is the interpreter we ship, so its stdlib - and
	 * therefore any `__pycache__` CPython writes for it - is inside the code-sealed
	 * `.app`. `pip show` and the pip upgrade both compile stdlib modules, so both
	 * would unseal the bundle the pre-flight is about to ask ShipIt to replace.
	 *
	 * userData is the location for the same reason the pending marker uses it: it
	 * is never inside the bundle being swapped.
	 */
	private pythonSpawnEnv(
		executablePath?: string | null,
	): Record<string, string | undefined> {
		return withPythonBytecodeCache(
			process.env,
			this.markerDir(),
			executablePath,
		);
	}

	private sendBackendUpdateCompletion(
		completion: BackendUpdateCompletion,
	): void {
		if (!completion.converging) this.clearAttachedPromotion();
		this.sendToRenderer("backend-update-completed", {
			...completion,
			observationId: ++this.backendObservationId,
		});
	}

	private sendToRenderer(channel: string, payload: unknown): boolean {
		const webContents = this.mainWindow?.webContents;
		if (!webContents || webContents.isDestroyed()) return false;
		webContents.send(channel, payload);
		return true;
	}

	/**
	 * Report a refusal to start an install, with the reason and the remedy.
	 *
	 * Sent rather than thrown: the caller is an IPC handler the renderer fires and
	 * forgets, and the whole point of these checks is that the user gets an
	 * explanation instead of an app that quits and never returns.
	 */
	private sendInstallBlock(block: InstallBlock, version?: string): void {
		if (this.shouldSuppressRendererEvents()) {
			logger.info(
				`Suppressed install block (${block.code}) during background/overnight update work: ${block.detail}`,
				LogFileType.UPDATE_SERVICE,
			);
			return;
		}
		logger.error(
			`Update refused (${block.code}): ${block.detail}`,
			LogFileType.UPDATE_SERVICE,
		);
		this.sendToRenderer(
			"update-install-blocked",
			this.installBlockPayload(block, version ?? null),
		);
	}

	/**
	 * The refusal payload the renderer's panel reads.
	 *
	 * One builder, so a refusal found at start-up and one found by the pre-flight
	 * cannot arrive in two shapes: the renderer keys the heading off `code` and the
	 * remedy off `remedy`, and a field missing in one path is a panel that renders
	 * nothing where the user was told what to do.
	 */
	private installBlockPayload(
		block: InstallBlock,
		version: string | null,
	): Record<string, unknown> {
		return {
			code: block.code,
			version,
			message: block.message,
			remedy: block.remedy,
			detail: block.detail,
			// Both optional, and both must travel: the payload is built field by
			// field, so a copy the main process owns and this builder forgets is a
			// panel that renders the default heading (design D2, D3).
			heading: block.heading ?? null,
			dismissLabel: block.dismissLabel ?? null,
		};
	}

	/**
	 * Read the marker a previous run may have left, and act on it.
	 *
	 * A failed Squirrel install leaves no exit status and never relaunches the
	 * app, so the marker plus the running version is the only record that the
	 * update did not happen. Everything the user learns afterwards starts here:
	 * the notice, the durable record it can be found in later, and the cleanup of
	 * what Squirrel left running.
	 *
	 * The one case that must NOT be read as a failure is the install that is still
	 * running, and it is the 2026-09-13 incident: the app comes back mid-install
	 * on the old version, because the swap has not happened yet. That used to
	 * clear the marker, remove the very job doing the installing, and tell the
	 * user the update had failed - two seconds before ShipIt aborted the install
	 * on its own final check. So the job is probed first, a live install is left
	 * alone entirely, and the re-check below reports what really happens to it.
	 */
	private recoverPendingInstall(): void {
		/*
		 * Only the packaged app acts on this state.
		 *
		 * The marker describes an install of the packaged bundle, and ShipIt's job and
		 * staging tree are that install's. An unpackaged instance - `pnpm dev` in a
		 * worktree, `npx electron .` - writes its log into the same directory, because
		 * on macOS the log path is hardcoded to `~/Library/Application Support/Local
		 * Operator/logs` rather than read from `app.getPath("userData")`, so one file
		 * interleaves the packaged app's installs with every worktree's starts
		 * (measured on 2026-09-14: the 09:48:42 packaged install and every `Update
		 * service initialized. Dev mode: true` line after 09:50 are in one log).
		 * Whether such an instance's userData ALSO lands on the packaged app's is an
		 * Electron naming accident rather than a rule, and the rule must not depend on
		 * it: acting here would report a failure the packaged app never saw, clear the
		 * marker that is the only record the install was attempted, or reap a ShipIt
		 * job mid-install - and the packaged app coming back would then have nothing
		 * left to tell the user, which is the silence this path exists to remove. So
		 * this names what it found and touches nothing.
		 *
		 * The predicate is `app.isPackaged`, not `isDevMode`: the question is whether
		 * this process is the bundle an install replaces, and a packaged build pointed
		 * at a dev server still is.
		 */
		if (!app.isPackaged) {
			const marker = readPendingInstallMarker(this.markerDir());
			logger.info(
				marker
					? `Unpackaged instance: leaving the packaged app's pending install marker for version ${marker.targetVersion} alone, with its install job and staging tree; this process cannot act on an install of a bundle it is not.`
					: "Unpackaged instance: no packaged install state to leave alone.",
				LogFileType.UPDATE_SERVICE,
			);
			return;
		}
		const marker = readPendingInstallMarker(this.markerDir());
		const liveness = this.installLiveness(marker);
		const installInFlight = isInstallInFlight({
			marker,
			jobState: liveness.jobState,
			installerRunning: liveness.installerRunning,
		});
		if (
			marker &&
			nativeFallback &&
			!installInFlight &&
			sameInstallAttempt(marker, nativeFallback.marker)
		)
			return;
		/*
		 * Which signal answered is logged whenever there is a marker to judge, because
		 * it is the fact that decides which of the two panels a person gets - and
		 * because its absence is what made review U1 unnoticeable: "registered but not
		 * running" in one line is the whole difference between an install in flight and
		 * the job a finished one left behind, and a pid that is gone is the same
		 * difference for an install this app started itself (management MAJOR-1).
		 */
		if (marker) {
			logger.info(
				`Pending install marker for version ${marker.targetVersion} on disk; ${installLivenessText(liveness, marker.installerPid)}.`,
				LogFileType.UPDATE_SERVICE,
			);
		}
		const outcome = evaluatePendingInstall({
			marker,
			runningVersion: app.getVersion(),
			// Probed once per evaluation, and only on macOS: a live installer plus a
			// current marker is what makes "still on the old version" an install in
			// progress rather than an install that failed. A job that is registered
			// but not running is the state a finished install leaves behind, and
			// reading it as live is what held a launch - and so swallowed this very
			// report - for ~29 minutes after every successful update (review U1, U2);
			// the one exception is the hand-off, the window in which launchd has the
			// job but ShipIt has no pid yet, which `PENDING_INSTALL_HANDOFF_SECONDS`
			// bounds (review R6, R11).
			installInFlight,
		});

		switch (outcome.kind) {
			case "none": {
				// Reap orphan staging trees left by a prior crash or SIGKILL only
				// when no Squirrel job and no direct ShipIt installer is running.
				const stagingRoot = updateStagingRoot(app.getPath("userData"));
				if (
					existsSync(stagingRoot) &&
					!this.stagedQuitApp &&
					!this.backgroundPrestageInFlight &&
					!this.stagedManualApp &&
					!this.manualPrestageInFlight &&
					liveness.jobState !== "running" &&
					!this.isDirectInstallerRunningElsewhere()
				) {
					this.reapStagedUpdateTrees();
				}
				return;
			}
			case "succeeded":
				logger.info(
					`Update marker: install of version ${outcome.marker.targetVersion} succeeded (running ${app.getVersion()}).`,
					LogFileType.UPDATE_SERVICE,
				);
				this.reapWatchdog(outcome.marker, true);
				this.reapStagedUpdateTrees();
				this.reapUpdaterCache();
				clearPendingInstallMarker(this.markerDir());
				// An install this machine reached is the end of the failure record too: it named
				// the version that would not land, and this is the launch that proves it did.
				this.retireSupersededInstallRecord();
				/*
				 * THE ONE PLACE THE APP LEARNS AN INSTALL LANDED, so it is the one
				 * place that can say so (UX U4). The old path's report was the
				 * window coming back minutes later; on the direct path the window is
				 * back in seconds and, until this, the only witness to a successful
				 * update was the version in Settings. Nothing is claimed here that
				 * was not observed: the marker said which version was being
				 * installed and the running bundle is that version.
				 */
				this.pendingInstallSucceeded = {
					version: outcome.marker.targetVersion,
				};
				this.scheduleInstallSucceededDelivery();
				return;
			case "stale":
				// A marker from an install this machine has already moved past. It is
				// not news, and reporting it as a failure told a user on 0.17.0 that
				// an install of 0.9.0 had failed (review Q2).
				logger.info(
					`Update marker: ignored a marker for version ${outcome.marker.targetVersion}; version ${app.getVersion()} is running, so it was superseded.`,
					LogFileType.UPDATE_SERVICE,
				);
				this.reapWatchdog(outcome.marker, true);
				this.reapStagedUpdateTrees();
				this.reapUpdaterCache();
				clearPendingInstallMarker(this.markerDir());
				// Superseded is the same fact about the record: whatever it named, the version
				// running now is past it, so the sentence it drives is no longer true.
				this.retireSupersededInstallRecord();
				return;
			case "in-flight": {
				this.installWasInFlight = true;
				logger.info(
					`Update marker: the install of version ${outcome.marker.targetVersion} is still running (${installLivenessText(liveness, outcome.marker.installerPid)}). Leaving the marker, the staged tree, the install job and the relaunch watchdog in place.`,
					LogFileType.UPDATE_SERVICE,
				);
				// The user is told, because the app being open is what stops this
				// install finishing - and quitting now can still let the swap through,
				// which is the one action that saves it.
				this.pendingInstallInFlight = installInFlightPayload(
					outcome.marker,
					app.getVersion(),
				);
				this.scheduleInstallInFlightDelivery();
				this.scheduleInstallInFlightRecheck();
				return;
			}
			case "failed": {
				// The log Squirrel wrote is the only record of WHY, because this
				// process was dead while the install failed (review U14).
				const shipItLogPath = this.shipItLog();
				const record = recordInstallFailure(this.markerDir(), {
					payload: installFailurePayload(outcome.marker, app.getVersion(), {
						shipItLogPath,
						cancelledByRelaunch: this.installWasInFlight,
					}),
					// The record names the version that is running now, which is the same
					// answer the payload above was built from: Settings renders it as
					// "Version X is running", and it used to carry the previous failure's
					// version forward instead (QA Q1).
					runningVersion: app.getVersion(),
					startedAt: outcome.marker.startedAt || null,
					detectedAt: new Date().toISOString(),
				});
				const payload = installFailurePayload(
					outcome.marker,
					app.getVersion(),
					{
						attempts: record.attempts,
						shipItLogPath,
						// An install this process watched run and then not finish, with the
						// app open for part of it, was cancelled by that relaunch.
						cancelledByRelaunch: this.installWasInFlight,
					},
				);
				logger.error(
					`Update marker: install of version ${outcome.marker.targetVersion} did not complete (attempt ${record.attempts}). ${payload.detail}`,
					LogFileType.UPDATE_SERVICE,
				);
				this.pendingInstallFailure = payload;
				/*
				 * NOT nulled here, and the marker is not cleared here either.
				 *
				 * The renderer is showing "still installing" for this very install when
				 * this branch runs off a re-check, and the panel only changes when it
				 * hears this failure. Dropping the in-flight payload and the marker
				 * before that notice lands would leave the user's screen claiming an
				 * install is running for one that is over, with nothing left to
				 * re-send - so both go when the notice is delivered
				 * (`deliverPendingInstallFailure`, review R2).
				 */
				this.stopInstallInFlightRecheck();
				this.reapWatchdog(outcome.marker, false);
				this.reapFailedInstallLeftovers();
				// This app's own staging tree as well as Squirrel's: an install that
				// failed leaves one of ours where it used to leave one of Apple's, and
				// only this branch knows the installer is not still reading it (the
				// `in-flight` branch above is the one that must not reap).
				this.reapStagedUpdateTrees();
				this.reapUpdaterCache();
				/*
				 * The same delivery path the start-up failure takes, for every failure.
				 *
				 * A re-check is not evidence the renderer is listening: `sendToRenderer`
				 * answers true whenever a live `webContents` exists, so a direct push
				 * with no subscriber still sets `installFailureDelivered` and the notice
				 * is lost with no second attempt. The scheduler is what gives it one -
				 * the load event it may have missed, then the delayed fallback - and it
				 * is safe to call from any branch because the send itself is guarded by
				 * that flag (review R2).
				 */
				this.schedulePendingInstallFailureDelivery();
			}
		}
	}

	/**
	 * This app's bundle identifier, as macOS records it.
	 *
	 * The service's name for `runningBundleIdentifier`, which the launch hold needs
	 * before a service exists; the rule itself lives there.
	 */
	private bundleIdentifier(
		// The default also answers for an UNPACKAGED run (dev Electron is a
		// bundle). Staging passes its selected target so the ID check and the
		// signature requirement refer to exactly the same incumbent.
		bundlePath = this.runningBundleProbe
			? this.runningBundleProbe()
			: appBundleFromExecutable(process.execPath),
	): string | null {
		if (!bundlePath) return null;
		const value = readCommandOutput("/usr/bin/defaults", [
			"read",
			join(bundlePath, "Contents", "Info.plist"),
			"CFBundleIdentifier",
		]);
		return value && BUNDLE_ID_REGEX.test(value) ? value : null;
	}

	/**
	 * Squirrel's own stderr log for this app, when it exists.
	 *
	 * It is the only record of why an install failed: the app is not running
	 * while ShipIt works, so the failure notice cannot quote a reason the way the
	 * pre-flight refusal can. The log is preserved by `reapFailedInstallLeftovers`
	 * for exactly this reason, so the details line points at the thing that is
	 * still there afterwards (review U14).
	 */
	private shipItLog(): string | null {
		const bundleId = this.bundleIdentifier();
		if (!bundleId) return null;
		const candidate = join(
			shipItCacheDir(join(homedir(), "Library", "Caches"), bundleId),
			"ShipIt_stderr.log",
		);
		return existsSync(candidate) ? candidate : null;
	}

	/**
	 * Remove the launchd job and the staged update a failed install left behind.
	 *
	 * Why: the 0.17.0 failure left `com.local-operator.ShipIt` loaded in the
	 * user's launchd domain, respawning every ~2.5 s (runs=3114,
	 * LastExitStatus=256) and writing 3.4 MB of "Could not read update request" to
	 * its stderr log, with the staged tree beside it. Squirrel only retires that
	 * job when an install finishes, so a failed one leaves it running forever - it
	 * was removed by hand during round 1 of the review, and the product must not
	 * need that.
	 */
	private reapFailedInstallLeftovers(): void {
		if (process.platform !== "darwin") return;
		const log = (message: string) =>
			logger.info(message, LogFileType.UPDATE_SERVICE);
		try {
			const result = reapFailedInstall({
				bundleId: this.bundleIdentifier(),
				cacheRoot: join(homedir(), "Library", "Caches"),
				removeJob: (label) => {
					const result = spawnSync("/bin/launchctl", ["remove", label], {
						encoding: "utf8",
						timeout: 5000,
					});
					const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
					// `launchctl remove` answers a job that is not loaded in two ways on
					// this macOS, and neither is a failure: the "Could not find service"
					// text, or a non-zero exit with NO output at all (measured here: exit
					// 3, empty stdout and stderr, against exit 0 when the job is there).
					// Matching only the text meant every start after the job had gone
					// logged a cleanup failure for a cleanup with nothing left to do
					// (review Q4). Silence plus a non-zero exit is the not-loaded case.
					const notFound =
						LAUNCHCTL_NOT_LOADED_REGEX.test(output) ||
						(output === "" && result.status !== 0);
					if (result.status !== 0 && !notFound) {
						throw new Error(
							output || `launchctl remove exited ${result.status}`,
						);
					}
					return { notFound, output };
				},
				exists: (path) => existsSync(path),
				listDir: (dir) => readdirSync(dir),
				// Retried, because the draw this cleans up is a race: on 2026-09-13
				// ShipIt was moving this very tree into place while the reap walked
				// it, and the rmdir it lost surfaced as ENOTDIR - which `rmSync`
				// does not retry (see `removeStagedTree`). A tree that cannot be
				// removed after that is still reported, because it is ~1 GiB the
				// user's disk is paying for.
				removeDir: (dir) => reapStagedTree(dir),
				log,
			});
			if (result.errors.length > 0) {
				logger.warn(
					`Failed to clean up the leftover install: ${result.errors.join("; ")}`,
					LogFileType.UPDATE_SERVICE,
				);
			}
		} catch (error) {
			logger.warn(
				`Could not clean up the leftover install: ${String(error)}`,
				LogFileType.UPDATE_SERVICE,
			);
		}
	}

	/**
	 * Deliver the failed-install notice once the renderer can hear it.
	 *
	 * The single delivery path for every install failure, read at start-up or
	 * found on a re-check: the marker is read while the window is still loading
	 * (and, on a re-check, the window is up but the React effect that subscribes
	 * is not provably past), so the push happens on `did-finish-load` with a
	 * delayed fallback. One path rather than two is what keeps "delivered"
	 * meaning the same thing in both cases (review R2).
	 */
	private schedulePendingInstallFailureDelivery(): void {
		if (!this.pendingInstallFailure) return;
		const deliver = () => this.deliverPendingInstallFailure();
		const webContents = this.mainWindow?.webContents;
		if (webContents && !webContents.isDestroyed()) {
			webContents.once("did-finish-load", deliver);
		}
		setTimeout(deliver, 5000);
	}

	private deliverPendingInstallFailure(): void {
		if (!this.pendingInstallFailure || this.installFailureDelivered) return;
		if (
			!this.sendToRenderer("update-install-failed", this.pendingInstallFailure)
		) {
			return;
		}
		this.installFailureDelivered = true;
		/*
		 * The state this failure supersedes goes only now, once the notice is
		 * away: the in-flight panel and the marker on disk both exist to be
		 * re-reported until the user is told what happened, so clearing them
		 * before this point is what made a lost push unrecoverable (review R2).
		 */
		this.pendingInstallInFlight = null;
		clearPendingInstallMarker(this.markerDir());
		logger.info(
			"Reported a failed update install to the renderer",
			LogFileType.UPDATE_SERVICE,
		);
	}

	/**
	 * Deliver a refusal found at start-up once the renderer can hear it.
	 *
	 * Same shape as the failure's delivery, for the same measured reason: the
	 * refusal is produced while the window is loading (the service is constructed
	 * as the window is created), the panel subscribes from a React effect that can
	 * run after `did-finish-load`, and `sendToRenderer` answers true for a push
	 * that no subscriber saw. Unlike the failure it clears nothing on the way out -
	 * this refusal is not tied to any on-disk state, and the pre-flight's own
	 * direct push (`sendInstallBlock`) stays the path used when the window is
	 * already up.
	 */
	private scheduleInstallBlockDelivery(block: InstallBlock): void {
		this.pendingInstallBlock = block;
		if (this.installBlockDelivered) return;
		const deliver = () => this.deliverPendingInstallBlock();
		const webContents = this.mainWindow?.webContents;
		if (webContents && !webContents.isDestroyed()) {
			webContents.once("did-finish-load", deliver);
		}
		setTimeout(deliver, 5000);
	}

	private deliverPendingInstallBlock(): void {
		const block = this.pendingInstallBlock;
		if (!block || this.installBlockDelivered) return;
		if (
			!this.sendToRenderer(
				"update-install-blocked",
				this.installBlockPayload(block, null),
			)
		) {
			return;
		}
		this.installBlockDelivered = true;
		logger.info(
			"Reported a start-up refusal to the renderer",
			LogFileType.UPDATE_SERVICE,
		);
	}

	/**
	 * A substituted answer to "what is this app's install job doing", or null.
	 *
	 * The production answer is the launchd probe in `shipItInstallJobState`, and
	 * it asks about a label read from the RUNNING BUNDLE (`shipItJob`). A test or a
	 * harness process that is not that bundle has no label to ask about, so the
	 * whole in-flight path - recovery's reading, the re-check, and the quit below -
	 * is otherwise unreachable from a suite. This is the same shape as the
	 * watchdog's own probe, which is invoked by name precisely so a harness can
	 * substitute it: one seam for the whole answer, so what a test drives is the
	 * rule production uses rather than a second copy of it. Production never sets
	 * it.
	 */
	public installJobStateProbe: (() => InstallJobState) | null = null;

	/**
	 * The `.app` a harness wants this service to treat as the one it runs from.
	 *
	 * A seam, and only a seam: production never sets it, and it exists because
	 * `appBundleFromExecutable(process.execPath)` answers "not a bundle" for every
	 * process that is not a packaged Electron app - which is every harness that
	 * drives this module. Without it, the staging step and the installer's own
	 * liveness could only be asserted by reading their source, and the shipped
	 * code (the `ditto` extraction, the seal probe, the state plist, the detached
	 * spawner) would be exactly the part nothing exercises.
	 *
	 * Substituting it does not change what the code does to the substitute: the
	 * bundle that is pointed at is staged, sealed, probed and handed over as if it
	 * were the running one, and a test that points it at a bundle it built in its
	 * own scratch directory is driving the real path rather than a stub.
	 */
	public runningBundleProbe: (() => string | null) | null = null;
	/** Fallback delay before delivering `update-install-succeeded` if `did-finish-load` has not fired (overridable in tests). */
	public installSucceededFallbackMs = 5000;

	/**
	 * What this app's ShipIt install job is doing, right now.
	 *
	 * This is the machine's own answer to "is an install in flight", and the only
	 * answer that can tell a live install from the job a finished one left behind -
	 * which is why it reports `running` separately from `registered` rather than a
	 * boolean (review U1). It is asked of launchd by label rather than inferred from
	 * a process name, so nothing else on the machine can be mistaken for it. Off
	 * macOS there is no launchd to ask, so the answer is `unread` and recovery stays
	 * version-only there, exactly as it is today.
	 */
	private shipItInstallJobState(): InstallJobState {
		if (this.installJobStateProbe) return this.installJobStateProbe();
		return probeShipItInstallJobState();
	}

	/**
	 * What the pre-quit work is doing, on the update surface that is already up.
	 *
	 * A phase rather than a percentage: the three steps are `codesign` over the
	 * installed bundle plus a hash of the artifact, the `ditto` extraction and its
	 * seal probe, and the spawn - each of them one indivisible call this app does not
	 * get progress out of, and inventing a bar for them would be a lie about what is
	 * known (UX U5). Sent before each step starts, so the sentence on screen always
	 * names the work that is actually happening.
	 */
	private reportInstallProgress(phase: InstallProgressPhase): void {
		if (this.shouldSuppressRendererEvents()) return;
		this.sendToRenderer("update-install-progress", { phase });
	}

	/**
	 * Deliver the still-installing notice once the renderer can hear it.
	 *
	 * Same shape and the same reason as the failure's delivery: the marker is read
	 * while the window is still loading, and the component subscribes from a React
	 * effect that can run after `did-finish-load`.
	 */
	private scheduleInstallInFlightDelivery(): void {
		// Guarded on the delivered flag as well as on the payload, because the
		// re-check calls this on every pass: without it a long install accumulates
		// a `did-finish-load` listener and a 5 s timer per pass, all of them no-ops
		// by then, for as long as the install lasts (review N1).
		if (!this.pendingInstallInFlight || this.installInFlightDelivered) return;
		const deliver = () => this.deliverPendingInstallInFlight();
		const webContents = this.mainWindow?.webContents;
		if (webContents && !webContents.isDestroyed()) {
			webContents.once("did-finish-load", deliver);
		}
		setTimeout(deliver, 5000);
	}

	/**
	 * Deliver the "the update went in" notice once the renderer can hear it.
	 *
	 * Same shape and the same reason as the in-flight and failure notices: recovery
	 * runs while the window is still loading, and the component subscribes from a
	 * React effect that can run after `did-finish-load`. Unlike the failure there is
	 * nothing to keep on disk if the push is lost - the marker is cleared either way,
	 * because it is the marker's job to be gone and this is a courtesy - so a missed
	 * notice costs the sentence and nothing else.
	 */
	private scheduleInstallSucceededDelivery(): void {
		if (!this.pendingInstallSucceeded || this.installSucceededDelivered) return;
		const deliver = () => this.deliverPendingInstallSucceeded();
		const webContents = this.mainWindow?.webContents;
		if (webContents && !webContents.isDestroyed()) {
			webContents.once("did-finish-load", deliver);
		}
		setTimeout(deliver, this.installSucceededFallbackMs);
	}

	private deliverPendingInstallSucceeded(): void {
		if (!this.pendingInstallSucceeded || this.installSucceededDelivered) return;
		if (
			!this.sendToRenderer(
				"update-install-succeeded",
				this.pendingInstallSucceeded,
			)
		) {
			return;
		}
		this.installSucceededDelivered = true;
		logger.info(
			"Reported a completed update install to the renderer",
			LogFileType.UPDATE_SERVICE,
		);
	}

	private deliverPendingInstallInFlight(): void {
		if (!this.pendingInstallInFlight || this.installInFlightDelivered) return;
		if (
			!this.sendToRenderer(
				"update-install-in-flight",
				this.pendingInstallInFlight,
			)
		) {
			return;
		}
		this.installInFlightDelivered = true;
		logger.info(
			"Reported an install still in flight to the renderer",
			LogFileType.UPDATE_SERVICE,
		);
	}

	/**
	 * Re-check a live install while the app stays open, until it settles.
	 *
	 * The panel that says "the update is still installing" cannot be the end of
	 * the story: ShipIt decides within a couple of minutes of the app coming back
	 * (it asks whether any instance is running as its final validation), and the
	 * user has to hear what that decision was. Re-evaluating is what produces it -
	 * the job no longer loaded means the install is over, and the marker plus the
	 * old running version then say truthfully that it was cancelled. The loop ends
	 * by itself: once the marker is older than
	 * `PENDING_INSTALL_RECENCY_SECONDS` nothing calls it current, the next
	 * evaluation is a failure, and that branch stops the timer.
	 */
	private scheduleInstallInFlightRecheck(): void {
		if (this.installInFlightTimer) return;
		this.installInFlightTimer = setTimeout(() => {
			this.installInFlightTimer = null;
			this.recoverPendingInstall();
		}, INSTALL_IN_FLIGHT_RECHECK_MS);
		// Unref'd: a panel staying in step is not a reason for the app to stay
		// alive, and this timer must never be what keeps the process up.
		this.installInFlightTimer.unref();
	}

	private stopInstallInFlightRecheck(): void {
		if (!this.installInFlightTimer) return;
		clearTimeout(this.installInFlightTimer);
		this.installInFlightTimer = null;
	}

	/**
	 * Make sure something will start the app again after a quit that is only
	 * getting out of an install's way.
	 *
	 * The rule is `ensureRelaunchWatchdog`'s, shared with the launch hold; what is
	 * the service's own here is the starter, which a harness substitutes.
	 */
	private ensureWatchdogAfterInFlightQuit(marker: PendingInstallMarker): void {
		ensureRelaunchWatchdog({
			marker,
			// The service's own method, not the module function, because a harness
			// substitutes this one: substituting the seam is how a test counts the
			// watchdogs a quit leaves running without spawning any. The marker's own
			// installer pid travels with the call: a watchdog ensured for an install
			// that is already in flight has to hold on the signal that install is
			// actually visible by, and for an install this app started itself that is
			// the pid rather than a job that will never appear (management MAJOR-1).
			startWatchdog: (targetVersion, installerPid) =>
				this.launchWatchdog(targetVersion, installerPid),
			log: (message) => logger.info(message, LogFileType.UPDATE_SERVICE),
		});
	}
	/**
	 * The pending-install marker, if the machine says an install is live now.
	 *
	 * The marker is read first, because the ordinary answer to "is an update
	 * installing" is no and a file read answers it; the probes behind it are process
	 * spawns and are only worth paying for when there is a marker to ask about - and
	 * only the one that can answer for that marker is paid for.
	 */
	private livePendingInstallMarker(): PendingInstallMarker | null {
		const marker = readPendingInstallMarker(this.markerDir());
		if (!marker) return null;
		const liveness = this.installLiveness(marker);
		return isInstallInFlight({
			marker,
			jobState: liveness.jobState,
			installerRunning: liveness.installerRunning,
		})
			? marker
			: null;
	}

	/**
	 * Treat a quit as a quit for an install that is in flight, and make sure
	 * something will start the app again.
	 *
	 * Two gestures reach this, and a user believes both are harmless: the macOS
	 * close-the-last-window close, and any ordinary quit (Cmd+Q, the dock, the
	 * menu). `window-all-closed` on macOS deliberately leaves the app running with
	 * no window, which is right for every ordinary close - but a running instance
	 * of this app is exactly what Squirrel's final validation aborts an install on,
	 * so a user who closes the window during an install has cancelled their update
	 * without being told, and reached the incident this whole change exists to
	 * remove by the platform's most familiar gesture (UX U1). The relaunch promise
	 * was also button-shaped: a plain quit while an install was in flight left it
	 * resting on whatever watchdog the install happened to still have (UX U2).
	 *
	 * The probe is the machine's answer rather than the renderer's, so this holds
	 * even when the panel was never drawn - the app can come back mid-install and
	 * have its last window closed before the renderer has heard anything.
	 *
	 * Returns true when an install was in flight, so a caller that is deciding
	 * whether to quit knows the close was taken over. Nothing here touches the
	 * marker, the install's job or the failure record: this only gets the app out
	 * of Squirrel's way and makes sure it comes back.
	 */
	public quitForInFlightInstall(context: string): boolean {
		if (this.overnightStayClosed) return true;
		const marker = this.livePendingInstallMarker();
		if (!marker) return false;
		if (marker.stayClosed === true) return true;
		if (
			this.inFlightQuitWatchdogEnsured ||
			(nativeFallback &&
				nativeFallback.quit !== "idle" &&
				sameInstallAttempt(marker, nativeFallback.marker))
		)
			return true;
		this.inFlightQuitWatchdogEnsured = true;
		logger.info(
			`Quitting so the in-flight update install can finish (${context}).`,
			LogFileType.UPDATE_SERVICE,
		);
		this.ensureWatchdogAfterInFlightQuit(marker);
		return true;
	}

	/**
	 * Whether this quit's RELAUNCH is already owned by the update lane, as a
	 * read-only question for the quit's own terminal.
	 *
	 * The same fact `quitForInFlightInstall` decides: when a live pending install
	 * exists, the app quits so Squirrel's swap can proceed and the relaunch
	 * watchdog is what brings it back. A second return path arriving at that swap
	 * is exactly the failure both lanes guard against — Squirrel's last check
	 * aborts an install when any instance of the target app is running — so #755's
	 * successor launch (a reopen refused during the quit, completed with
	 * `app.relaunch` at the quit terminal) must stand down while this is true.
	 */
	public inFlightInstallOwnsRelaunch(): boolean {
		return (
			this.overnightStayClosed ||
			this.inFlightQuitWatchdogEnsured ||
			nativeFallback?.quit === "started"
		);
	}

	/**
	 * Kill a watchdog still running from the recorded install attempt.
	 *
	 * Killing by pid alone would be unsafe after a pid reuse, so the process's
	 * command line has to still carry the script's sentinel.
	 */
	private reapWatchdog(
		marker: PendingInstallMarker,
		installSucceeded: boolean,
	): void {
		const pid = marker.watchdogPid;
		if (pid == null) return;

		let commandLine: string | null = null;
		let alive = false;
		commandLine = readCommandOutput("/bin/ps", [
			"-o",
			"command=",
			"-p",
			String(pid),
		]);
		alive = commandLine != null;

		if (!watchdogIsOurs({ alive, commandLine, installSucceeded })) {
			if (alive && !installSucceeded) {
				logger.info(
					`Relaunch watchdog ${pid} is still running; leaving it to finish or hit its deadline.`,
					LogFileType.UPDATE_SERVICE,
				);
			}
			return;
		}

		try {
			process.kill(pid, "SIGTERM");
			logger.info(
				`Reaped relaunch watchdog ${pid} left over from the previous install.`,
				LogFileType.UPDATE_SERVICE,
			);
		} catch (error) {
			logger.warn(
				`Could not reap relaunch watchdog ${pid}: ${String(error)}`,
				LogFileType.UPDATE_SERVICE,
			);
		}
	}

	/**
	 * Ask `codesign` whether the installed bundle is a sealed code object.
	 *
	 * This is the exact question ShipIt asks of the same bundle before it
	 * installs (`SecStaticCodeCreateWithPath` in SQRLInstaller): on 2026-09-11 it
	 * answered -67028 errSecCSBadBundleFormat because a Finder copy was replacing
	 * the app at that moment, ShipIt quit, and nothing relaunched the app.
	 * Refusing the install here keeps the user with a working app instead.
	 *
	 * Three deliberate properties, all of them from round 1's findings:
	 *
	 * - `--strict` is gone. It does not test the seal - `--verify` does that, and
	 *   it is what catches the mid-replacement -67028 - it additionally rejects
	 *   bundles carrying FinderInfo/detritus xattrs that ShipIt itself tolerates,
	 *   so it can only refuse installs Squirrel would have performed (R5).
	 * - The timeout is generous because the bundle is ~1 GiB; measured warm at
	 *   6.1 s, and a cold or slow volume is not a reason to refuse.
	 * - A probe that could not run is retried once and then *allowed to proceed*.
	 *   "We could not ask" is not "the bundle is bad", and treating it as one is
	 *   how a transient hiccup became a permanent reinstall message (R5).
	 *
	 * A bundle that fails the check is given one chance to heal itself, because
	 * the failure every 0.17.x/0.18.0 install has is ours rather than the user's:
	 * a CPython stdlib bytecode cache written into the sealed bundle by our own
	 * backend. Those writes are `file added:` violations and deleting exactly
	 * those files restores the seal (measured; see `healPythonBytecode`), where a
	 * bundle broken any other way still gets the reinstall refusal below.
	 *
	 * The probe, the retry and the heal are `readBundleSeal` and `repairBundleSeal`
	 * below, shared with the start-up repair pass: this method is the update-time
	 * policy on top of them (an unanswerable probe proceeds, an unhealable bundle
	 * refuses the install), and it must not grow a second copy of either.
	 */
	private installedBundleSealFingerprint(bundlePath: string): string | null {
		// Bypass incumbent seal caching on legacy bundles carrying an in-bundle
		// Python runtime, where external processes can still add `.pyc` files under
		// `Contents/Resources/python*` without touching `Info.plist`/`CodeResources`.
		if (hasInBundlePythonRuntime(join(bundlePath, "Contents", "Resources"))) {
			return null;
		}
		try {
			const infoStat = statSync(join(bundlePath, "Contents", "Info.plist"));
			const codeResourcesStat = statSync(
				join(bundlePath, "Contents", "_CodeSignature", "CodeResources"),
			);
			return `${infoStat.mtimeMs}:${infoStat.ctimeMs}:${infoStat.size}:${infoStat.ino}\u0000${codeResourcesStat.mtimeMs}:${codeResourcesStat.ctimeMs}:${codeResourcesStat.size}:${codeResourcesStat.ino}`;
		} catch {
			return null;
		}
	}

	private async probeInstalledBundleSeal(
		version?: string | null,
	): Promise<InstallBlock | null> {
		const bundlePath = this.runningBundlePath();
		if (!bundlePath) return null;

		const fingerprint = this.installedBundleSealFingerprint(bundlePath);
		if (
			fingerprint !== null &&
			this.installedBundleSealCache !== null &&
			this.installedBundleSealCache.bundlePath === bundlePath &&
			this.installedBundleSealCache.fingerprint === fingerprint
		) {
			logger.info(
				`Installed bundle seal check reused from cache: ${bundlePath}`,
				LogFileType.UPDATE_SERVICE,
			);
			return null;
		}

		const { seal, heal, block } = await this.repairBundleSeal(
			bundlePath,
			version,
		);
		if (seal.kind === "unavailable") {
			// Proceeding is the conservative choice here: Squirrel validates the
			// bundle itself, and the alternative is refusing an update for a
			// reason we could not substantiate.
			logger.warn(
				`Seal check could not run twice, continuing with the install: ${seal.detail}`,
				LogFileType.UPDATE_SERVICE,
			);
			return null;
		}
		if (seal.kind === "sealed") {
			logger.info(
				heal
					? `Installed bundle sealed again after removing ${heal.removed.length} added bytecode file(s); continuing with the install.`
					: `Installed bundle passed its seal check: ${bundlePath}`,
				LogFileType.UPDATE_SERVICE,
			);
		}
		return block;
	}

	/**
	 * The `.app` this process runs from, or null when it is not a bundle layout.
	 *
	 * Shared by the pre-flight and the start-up repair pass so both ask about the
	 * same bundle, and so the "unpacked or dev run" answer is stated once: not a
	 * bundle we recognise means nothing to verify, and refusing every install
	 * because the path did not parse would be worse than the risk it guards
	 * against.
	 */
	private runningBundlePath(): string | null {
		if (this.runningBundleProbe) return this.runningBundleProbe();
		if (process.platform !== "darwin" || !app.isPackaged) return null;
		const bundlePath = appBundleFromExecutable(process.execPath);
		if (!bundlePath) {
			logger.warn(
				`Could not derive an app bundle from ${process.execPath}; skipping the seal checks.`,
				LogFileType.UPDATE_SERVICE,
			);
			return null;
		}
		return bundlePath;
	}

	/**
	 * One `codesign --verify` of `bundlePath`, retried once when it could not run.
	 *
	 * The retry lives here rather than at either caller because "did not complete"
	 * is a fact about the probe, not about the install being offered: measured on
	 * macOS 26.5, a 1 GiB bundle answers in 6.1 s warm, and a timeout or a probe
	 * that died silently used to arrive as exit code 1 - which the pre-flight read
	 * as "codesign rejected this bundle" and turned into a permanent reinstall
	 * message (review R5). `probe` is returned beside the verdict because the
	 * heal reads the violations out of the raw stdout, and a second probe for them
	 * would be a second answer about one bundle.
	 */
	private async readBundleSeal(
		bundlePath: string,
		designatedRequirement?: string,
	): Promise<{ seal: SealVerdict; probe: SealProbe }> {
		const probeBundle = () =>
			runCommand(
				"/usr/bin/codesign",
				[
					"--verify",
					"--deep",
					"--verbose=2",
					// `=` forces requirement source, not a filename. runCommand uses
					// execFile, so this is one argument, never shell syntax.
					...(designatedRequirement ? [`-R=${designatedRequirement}`] : []),
					bundlePath,
				],
				{ timeoutMs: SEAL_PROBE_TIMEOUT_MS },
			);

		let probe = await probeBundle();
		let seal = evaluateBundleSeal(probe);
		if (seal.kind === "unavailable") {
			logger.warn(
				`Seal check did not complete, retrying once: ${seal.detail}`,
				LogFileType.UPDATE_SERVICE,
			);
			probe = await probeBundle();
			seal = evaluateBundleSeal(probe);
		}
		return { seal, probe };
	}

	/** Read ShipIt's trust requirement from the exact bundle being replaced. */
	private async readInstalledDesignatedRequirement(
		bundlePath: string,
	): Promise<string | null> {
		const display = await runCommand(
			"/usr/bin/codesign",
			["--display", "-r-", bundlePath],
			{ timeoutMs: SEAL_PROBE_TIMEOUT_MS },
		);
		if (!display.ran || display.exitCode !== 0) return null;
		// codesign prints a synthesized (implicit) designated requirement as a
		// comment. That is still the requirement Security.framework returns to
		// ShipIt. Do not substitute the candidate's requirement or a bundle ID.
		const designated = [
			...display.stdout.matchAll(DESIGNATED_REQUIREMENT_LINE),
		];
		const requirement = designated.length === 1 ? designated[0][1].trim() : "";
		if (!requirement) return null;
		// Display alone doesn't validate the signer or even prove a good seal.
		// The shared pre-flight may proceed without a verdict for standalone;
		// strict staging requires this incumbent itself to pass the parsed rule.
		const { seal } = await this.readBundleSeal(bundlePath, requirement);
		return seal.kind === "sealed" ? requirement : null;
	}

	/**
	 * Probe the bundle, heal the one break we cause, and probe again.
	 *
	 * The whole mechanism, run identically by the update pre-flight and by the
	 * start-up pass: a sealed bundle is returned untouched, an unsealed one is
	 * healed only when the plan says the break is ours (`planPythonBytecodeHeal`),
	 * and the verdict that follows the heal is a fresh probe rather than an
	 * assumption about what a deletion did. `block` is the refusal to show when the
	 * bundle cannot be put back together, and it carries the version the caller was
	 * asked about (null at start-up, where no update is being offered yet).
	 *
	 * Why start-up also runs this: the break is introduced by the app running, not
	 * by the update, so by the time an install is attempted the bundle may already
	 * have been refused by macOS at launch - measured on 2026-09-14, a bundle
	 * signed at 09:31:53 with one added
	 * `lib/python3.12/__pycache__/webbrowser.cpython-312.pyc` at 10:11:29, and no
	 * packaged instance ever came back to report it.
	 */
	private async repairBundleSeal(
		bundlePath: string,
		version?: string | null,
		/// Who is asking: the pre-flight (an update was stopped) or the start-up pass
		/// (this copy is damaged and no update was on the table). See
		/// `SealBlockContext`.
		context: SealBlockContext = "update",
	): Promise<{
		seal: SealVerdict;
		heal: BytecodeHealResult | null;
		block: InstallBlock | null;
	}> {
		const { seal, probe } = await this.readBundleSeal(bundlePath);
		if (seal.kind !== "unsealed") {
			if (seal.kind === "sealed") {
				const fingerprint = this.installedBundleSealFingerprint(bundlePath);
				this.installedBundleSealCache = fingerprint
					? { bundlePath, fingerprint }
					: null;
			} else {
				this.installedBundleSealCache = null;
			}
			return { seal, heal: null, block: null };
		}
		this.installedBundleSealCache = null;

		logger.error(
			`Installed bundle failed its seal check: ${seal.detail}`,
			LogFileType.UPDATE_SERVICE,
		);

		// The violations come from stdout: `codesign` prints one `file <kind>:`
		// line per resource there and its verdict on stderr, and the verdict is
		// not a violation of the bundle (see `parseSealViolations`).
		const violations = parseSealViolations(probe.stdout);
		const heal = healPythonBytecode(bundlePath, violations);
		if (!heal.healable) {
			logger.warn(
				`Installed bundle is not healable in place: ${heal.reason}`,
				LogFileType.UPDATE_SERVICE,
			);
			return {
				seal,
				heal,
				block: installedBundleSealBlock(
					bundlePath,
					seal.detail,
					version,
					context,
				),
			};
		}

		logger.info(
			`Removed ${heal.removed.length} bytecode file(s) our own interpreter had written into the sealed bundle: ${heal.reason}. Paths:\n${heal.removed.join("\n")}`,
			LogFileType.UPDATE_SERVICE,
		);

		/*
		 * Re-probe immediately, and only continue on a fresh verdict: the heal is
		 * a deletion, and the bundle is sealed again only if codesign says so. It
		 * is also why there is no second probe just before `quitAndInstall`: the
		 * backend python is still running at that point (the quit stops it), so a
		 * bundle re-broken between the two probes is one a probe placed there
		 * could not prevent either - the writer would go on writing. The one place
		 * the answer can be trusted is here, seconds before the decision it feeds.
		 */
		const { probe: healedProbe } = await this.readBundleSeal(bundlePath);
		const healed = evaluateBundleSeal(healedProbe);
		if (healed.kind === "sealed") {
			const fingerprint = this.installedBundleSealFingerprint(bundlePath);
			this.installedBundleSealCache = fingerprint
				? { bundlePath, fingerprint }
				: null;
			return { seal: healed, heal, block: null };
		}
		this.installedBundleSealCache = null;

		logger.error(
			`Installed bundle still fails its seal check after healing: ${healed.detail}`,
			LogFileType.UPDATE_SERVICE,
		);
		return {
			seal: healed,
			heal,
			block: installedBundleSealBlock(
				bundlePath,
				healed.detail,
				version,
				context,
			),
		};
	}

	/** Inspect only the app this process runs from. An unpackaged instance must
	 * never traverse, heal, seal or otherwise mutate another installed bundle. */
	private async repairReachableBundleSeals(): Promise<void> {
		this.reportLegacyVenvInterpreters();
		const running = this.runningBundlePath();
		if (running) await this.repairRunningBundleSeal(running);
	}

	/**
	 * Say what the pre-split environments resolve to, and change nothing.
	 *
	 * The log also names obsolete references. A bundle can be gone, or still
	 * installed at the same path without its old interpreter tree. Neither is
	 * repaired: a rollback to an older build must still find what it built.
	 *
	 * Darwin only, and by construction rather than by choice: what is reported is a
	 * venv built on the interpreter inside a code-sealed `.app`, and no other
	 * platform has one (`BUNDLED_INTERPRETER_HOME` requires the `.app` component).
	 *
	 * It reads `legacyVenvPaths`, NOT `managedVenvPath`. That was the bug: on darwin
	 * `managedVenvPath` answers with the post-split selection venv - whose
	 * `pyvenv.cfg` names the external runtime by construction - or with the
	 * `no-environment-selected` sentinel, so both iterations took the `continue` and
	 * nothing was ever logged for the state this exists to describe (review R7).
	 */
	private reportLegacyVenvInterpreters(): void {
		if (process.platform !== "darwin") return;
		for (const line of legacyEnvironmentReport(
			managedSupportRoot(app.getPath("home")),
		))
			logger.info(line, LogFileType.UPDATE_SERVICE);
	}

	/**
	 * Repair this bundle's seal at start-up, and say so either way.
	 *
	 * What this catches: a bundle that already carries bytecode its own interpreter
	 * wrote after it was signed. macOS refuses such a bundle at launch
	 * ("damaged and can't be opened") and ShipIt refuses the next in-place update
	 * with -67028, so a break found here is repaired before either can happen, and
	 * one that cannot be repaired is reported with the same refusal/remedy panel
	 * the pre-flight uses - the user has to replace the app by hand, and finding
	 * that out at the next update is worse than being told now.
	 *
	 * Nothing is reported when the bundle is sealed, which is every ordinary
	 * start: the log line is the evidence that the pass ran at all.
	 */
	private async repairRunningBundleSeal(bundlePath: string): Promise<void> {
		const { seal, heal, block } = await this.repairBundleSeal(
			bundlePath,
			null,
			"startup",
		);
		if (seal.kind === "sealed") {
			logger.info(
				heal
					? `Start-up seal repair: removed ${heal.removed.length} added bytecode file(s) from ${bundlePath}, and the bundle verifies again.`
					: `Start-up seal check: ${bundlePath} is a sealed code object.`,
				LogFileType.UPDATE_SERVICE,
			);
			return;
		}
		if (seal.kind === "unavailable") {
			// Not a refusal: a probe that could not run has no verdict to act on and
			// the next launch will ask again.
			logger.warn(
				`Start-up seal check could not run: ${seal.detail}`,
				LogFileType.UPDATE_SERVICE,
			);
			return;
		}
		if (block) this.scheduleInstallBlockDelivery(block);
	}

	/**
	 * File names the updater's metadata knows this update by.
	 */
	private stagedArtifactCandidates(info: UpdateInfo | null): string[] {
		const names = new Set<string>();
		if (info?.path) names.add(basename(info.path));
		for (const file of info?.files ?? []) {
			if (file.url) names.add(basename(decodeURIComponent(file.url)));
		}
		if (this.downloadedArtifactPath) {
			names.add(basename(this.downloadedArtifactPath));
		}
		return [...names];
	}

	/**
	 * electron-updater exposes no public path for the staged file; the private
	 * download helper is authoritative for a download this run performed, and a
	 * null simply falls back to the updater's pending cache directory.
	 */
	private downloadHelper(): {
		file?: string | null;
		cacheDirForPendingUpdate?: string | null;
	} | null {
		const updater = autoUpdater as unknown as {
			downloadedUpdateHelper?: {
				file?: string | null;
				cacheDirForPendingUpdate?: string | null;
			} | null;
		};
		return updater.downloadedUpdateHelper ?? null;
	}

	/**
	 * Free bytes on the volume holding `dir`, or null when it cannot be read.
	 *
	 * Null also covers a reading that cannot be true (0, NaN, negative) once the
	 * `bfree` fallback has been tried - see `readFreeBytes` for the why. Every
	 * caller treats null as "do not refuse", so an implausible reading fails
	 * open with a warning in the update log rather than blocking the update.
	 * The read-only disk-image case never reaches this: it is refused on its
	 * own, before any space check (`runningFromDiskImage`).
	 */
	private freeBytesAt(dir: string): number | null {
		const reading = readFreeBytes(dir, (probe) => statfsSync(probe));
		if (reading.note) {
			logger.warn(reading.note, LogFileType.UPDATE_SERVICE);
		}
		return reading.bytes;
	}

	/**
	 * The running bundle's path when it was launched from a mounted read-only
	 * volume (the installer DMG), else null. See `isDiskImageLaunch`: the
	 * writability probe is `access(W_OK)` on the bundle's parent, which answers
	 * EROFS on a read-only mount without writing anything.
	 *
	 * Deliberately broad: ANY non-writable bundle under /Volumes counts as "the
	 * disk image", which includes an app run from a read-only external drive
	 * (or one whose permissions deny this user). Telling those apart would mean
	 * asking hdiutil/DiskArbitration about the mount, and the answer would not
	 * change the decision: Squirrel cannot replace a bundle in a folder this
	 * process cannot write, so refusing is still correct. Only the wording
	 * ("disk image") and the Move to Applications offer are slightly off for
	 * that rare case, and moving the app to Applications fixes it there too.
	 */
	private runningFromDiskImage(): string | null {
		if (process.platform !== "darwin") return null;
		const bundlePath = appBundleFromExecutable(process.execPath);
		if (!bundlePath) return null;
		let parentWritable = true;
		try {
			accessSync(path.dirname(bundlePath), constants.W_OK);
		} catch {
			parentWritable = false;
		}
		return isDiskImageLaunch({ bundlePath, parentWritable })
			? bundlePath
			: null;
	}

	private static async sha512Base64(filePath: string): Promise<string> {
		const hash = createHash("sha512");
		const stream = createReadStream(filePath);
		for await (const chunk of stream) {
			hash.update(chunk as Buffer);
		}
		return hash.digest("base64");
	}

	/**
	 * Verify the staged artifact against the metadata the updater parsed.
	 *
	 * electron-updater checks a file's sha512 while downloading it, but a staged
	 * file reused on a later start is only checked for existence (`"check here
	 * only existence, not checksum"` in its own DownloadedUpdateHelper), and the
	 * install's real footprint - a full copy of the app - is never checked
	 * against the free space available.
	 */
	private async ensureStagedArtifactVerified(
		info: UpdateInfo | null,
	): Promise<InstallBlock | null> {
		const verified = await this.verifyStagedArtifactForInfo(info, {
			mutateVerifiedState: true,
		});
		return verified.ok ? null : verified.block;
	}

	private async verifyStagedArtifactForInfo(
		info: UpdateInfo | null,
		options?: { artifactPath?: string; mutateVerifiedState?: boolean },
	): Promise<
		{ ok: true; artifactPath: string } | { ok: false; block: InstallBlock }
	> {
		const helper = this.downloadHelper();
		const pendingDir = helper?.cacheDirForPendingUpdate ?? null;
		const candidates = this.stagedArtifactCandidates(info);

		const artifactPath = resolveStagedArtifactPath({
			downloadHelperFile:
				options?.artifactPath ??
				this.downloadedArtifactPath ??
				helper?.file ??
				null,
			pendingDir: pendingDir ?? "",
			candidateNames: candidates,
			listDir: (dir) => {
				try {
					return readdirSync(dir);
				} catch {
					return [];
				}
			},
		});

		if (!artifactPath) {
			return {
				ok: false,
				block: {
					code: "download-verification-failed",
					message: info?.version
						? t("ui.updates.panel.artifact.missing_on_disk.message_version", {
								version: info.version,
							})
						: t("ui.updates.panel.artifact.missing_on_disk.message"),
					remedy: {
						text: t("ui.updates.panel.artifact.remedy"),
					},
					detail: `No staged artifact matching ${candidates.join(", ") || "the update metadata"}.`,
				},
			};
		}

		const files = (info?.files ?? []) as UpdateFileMetadata[];
		const metadata = matchArtifactMetadata(
			artifactPath,
			files,
			info?.path ?? null,
		);

		/*
		 * A launch from the installer disk image is refused BEFORE the space check
		 * (the 0.53.2 -> 0.63.0 report: the image's true 0.0 GiB free produced a
		 * "free up 1.6 GiB" refusal on a Mac with 13.4 GiB free). Never fail open
		 * here: the install would have to write into a read-only image.
		 */
		const diskImageBundle = this.runningFromDiskImage();
		if (diskImageBundle) {
			this.verifiedArtifactCache = null;
			return {
				ok: false,
				block: diskImageLaunchBlock(diskImageBundle, info?.version ?? null),
			};
		}

		let artifactStat: ReturnType<typeof statSync>;
		try {
			artifactStat = statSync(artifactPath);
		} catch (error) {
			this.verifiedArtifactCache = null;
			return {
				ok: false,
				block: {
					code: "download-verification-failed",
					message: info?.version
						? t("ui.updates.panel.artifact.unreadable.message_version", {
								version: info.version,
							})
						: t("ui.updates.panel.artifact.unreadable.message"),
					remedy: {
						text: t("ui.updates.panel.artifact.remedy"),
					},
					detail: `${artifactPath}: ${String(error)}`,
				},
			};
		}

		const bundlePath = appBundleFromExecutable(process.execPath);
		const freeCandidates = [
			bundlePath ? this.freeBytesAt(path.dirname(bundlePath)) : null,
			this.freeBytesAt(path.dirname(artifactPath)),
		].filter((value): value is number => value != null);
		const freeBytes =
			freeCandidates.length > 0
				? Math.min(...freeCandidates)
				: Number.MAX_SAFE_INTEGER;

		const statKey = `${artifactStat.mtimeMs}:${artifactStat.ctimeMs}:${artifactStat.size}:${artifactStat.ino}`;
		const cachedArtifact = this.verifiedArtifactCache;
		if (
			cachedArtifact &&
			cachedArtifact.artifactPath === artifactPath &&
			cachedArtifact.statKey === statKey &&
			cachedArtifact.version === (info?.version ?? null) &&
			cachedArtifact.expectedSha512 === (metadata?.sha512 ?? null) &&
			cachedArtifact.expectedSize === (metadata?.size ?? null) &&
			cachedArtifact.installedBundlePath === bundlePath &&
			freeBytes >= cachedArtifact.requiredFreeBytes
		) {
			if (options?.mutateVerifiedState !== false) {
				this.verifiedArtifactPath = artifactPath;
			}
			logger.info(
				`Staged artifact verification reused from cache: ${artifactPath} (${artifactStat.size} bytes, stat unchanged).`,
				LogFileType.UPDATE_SERVICE,
			);
			return { ok: true, artifactPath };
		}
		this.verifiedArtifactCache = null;

		const actualSize = artifactStat.size;
		let actualSha512: string;
		try {
			actualSha512 = await UpdateService.sha512Base64(artifactPath);
		} catch (error) {
			return {
				ok: false,
				block: {
					code: "download-verification-failed",
					message: info?.version
						? t("ui.updates.panel.artifact.unreadable.message_version", {
								version: info.version,
							})
						: t("ui.updates.panel.artifact.unreadable.message"),
					remedy: {
						text: t("ui.updates.panel.artifact.remedy"),
					},
					detail: `${artifactPath}: ${String(error)}`,
				},
			};
		}

		/*
		 * The volume that has to hold the install is the one the APP lives on: that
		 * is where Squirrel unpacks the new bundle and swaps it in. The artifact's
		 * own volume matters too, because the download is re-read from it, and the
		 * old code's `app.getPath("temp")` probe did not answer either question
		 * (temp is a different volume on any machine with a separate scratch disk).
		 * The smaller of the two is the honest answer.
		 */
		const installedBundleSize = bundlePath
			? measureDirectoryBytes(bundlePath)
			: null;
		if (installedBundleSize == null) {
			logger.warn(
				`Could not measure the installed app at ${bundlePath ?? "(no bundle path)"}; the free-space guard falls back to the artifact's own size.`,
				LogFileType.UPDATE_SERVICE,
			);
		}

		const verdict = verifyStagedArtifact({
			filePath: artifactPath,
			actualSize,
			actualSha512,
			metadata,
			freeBytes,
			installedBundleSize,
			version: info?.version ?? null,
		});
		if (verdict.ok) {
			/*
			 * Remembered for the staging step that may follow, rather than resolved
			 * again there: this path is the one the sha512 above was computed over, and
			 * a second resolution is a second chance to pick a different file than the
			 * one that was verified.
			 */
			if (options?.mutateVerifiedState !== false) {
				this.verifiedArtifactPath = artifactPath;
			}
			const required = requiredDiskBytes({
				artifactSize: verdict.size,
				installedBundleSize: installedBundleSize ?? 0,
			});
			logger.info(
				`Staged artifact verified: ${artifactPath} (${verdict.size} bytes, sha512 matches, ${required} bytes required free, ${installedBundleSize ?? "unknown"} byte app).`,
				LogFileType.UPDATE_SERVICE,
			);
			/*
			 * Then the question none of the checks above asks: will macOS actually
			 * launch what we are about to install? See
			 * `inspectStagedSignature` - 0.29.6 passed every check here and every
			 * check the release pipeline had, and could not be spawned at all.
			 */
			const signatureBlock = await this.stagedSignatureBlock(
				artifactPath,
				info,
			);
			if (signatureBlock) return { ok: false, block: signatureBlock };
			this.verifiedArtifactCache = {
				artifactPath,
				statKey,
				version: info?.version ?? null,
				expectedSha512: metadata?.sha512 ?? null,
				expectedSize: metadata?.size ?? null,
				installedBundlePath: bundlePath,
				installedBundleSize,
				requiredFreeBytes: required,
			};
			return { ok: true, artifactPath };
		}
		return { ok: false, block: verdict.block };
	}

	/**
	 * Refuse a staged artifact macOS would not launch, before the app quits.
	 *
	 * Why this is worth a probe of its own. On 2026-09-19 the operator's install
	 * updated itself to 0.29.6, which was Developer-ID signed, notarized, stapled,
	 * `codesign --verify --deep --strict`-clean and `spctl -t exec`-accepted - and
	 * completely unlaunchable: every executable in the bundle claimed the
	 * restricted `keychain-access-groups` entitlement while the bundle embedded no
	 * provisioning profile to authorize it, so amfid refused every Mach-O at exec
	 * (`AppleMobileFileIntegrityError Code=-413 "No matching profile found"`).
	 * `open` reported `RBSRequestErrorDomain Code=5 / NSPOSIXErrorDomain Code=163
	 * "Launchd job spawn failed"`. The ShipIt that should have relaunched the app
	 * was refused for the same reason, so the install completed and left the user
	 * with no app, no message and no automatic way back.
	 *
	 * The signature check is done on the STAGED artifact rather than on the
	 * installed bundle because by the time the installed bundle is the broken one,
	 * there is nothing left running to report it.
	 *
	 * A probe that could not read the artifact at all is not a refusal by itself -
	 * `stagedSignatureBlock` decides that - and neither is a non-zip artifact: the
	 * macOS in-app update is a `.zip`, and an artifact this cannot read is reported
	 * as such rather than treated as clean.
	 */
	private async stagedSignatureBlock(
		artifactPath: string,
		info: UpdateInfo | null,
	): Promise<InstallBlock | null> {
		const facts = await this.inspectStagedSignature(artifactPath, info);
		if (!facts) return null;
		const block = stagedSignatureBlock(facts);
		if (!block) {
			logger.info(
				`Staged artifact signature checked: ${facts.artifactName} claims no entitlement macOS needs a provisioning profile for.`,
				LogFileType.UPDATE_SERVICE,
			);
			return null;
		}
		logger.warn(
			`Refusing the update to ${info?.version ?? "an unknown version"}: ${block.detail}`,
			LogFileType.UPDATE_SERVICE,
		);
		return block;
	}

	/**
	 * The facts `stagedSignatureBlock` decides on, read out of the archive.
	 *
	 * Two members of the zip and one `codesign`, which is cheap because the file
	 * that carries the entitlements is the bundle's LAUNCHER rather than the app
	 * (`Contents/MacOS/Local Operator` is ~54 KB beside a ~376 MB bundle). The
	 * listing comes from the central directory, so neither the interpreter nor the
	 * frameworks are ever decompressed.
	 *
	 * Returns null when there is nothing this can ask about - not a zip, or a zip
	 * whose listing could not be read - and says so in the log. That is a
	 * deliberate "we could not tell", which is different from "we looked and it is
	 * clean"; the caller logs the clean case itself.
	 */
	private async inspectStagedSignature(
		artifactPath: string,
		info: UpdateInfo | null,
	): Promise<StagedSignatureFacts | null> {
		const artifactName = basename(artifactPath);
		if (!artifactPath.toLowerCase().endsWith(".zip")) {
			logger.info(
				`Staged artifact ${artifactName} is not a zip; its signature was not inspected before the install.`,
				LogFileType.UPDATE_SERVICE,
			);
			return null;
		}
		const listing = await runCommand("/usr/bin/unzip", ["-Z1", artifactPath], {
			timeoutMs: STAGED_SIGNATURE_PROBE_TIMEOUT_MS,
		});
		if (!listing.ran || listing.exitCode !== 0) {
			logger.warn(
				`Could not list ${artifactName} to check its signature (exit ${listing.exitCode}): ${listing.stderr.trim() || "no output"}`,
				LogFileType.UPDATE_SERVICE,
			);
			return null;
		}
		const embeddedProfile = zipListingHasEmbeddedProfile(listing.stdout);
		const entry = zipMainExecutableEntry(listing.stdout);
		const base: StagedSignatureFacts = {
			entitlementsPlist: null,
			embeddedProfile,
			artifactName,
			version: info?.version ?? null,
		};
		if (!entry) {
			logger.warn(
				`${artifactName} has no Contents/MacOS entry to read a signature from; its entitlements were not inspected before the install.`,
				LogFileType.UPDATE_SERVICE,
			);
			return base;
		}
		const scratch = mkdtempSync(join(tmpdir(), "lo-staged-signature-"));
		try {
			const extracted = await runCommand(
				"/usr/bin/unzip",
				["-o", "-q", artifactPath, entry, "-d", scratch],
				{ timeoutMs: STAGED_SIGNATURE_PROBE_TIMEOUT_MS },
			);
			if (!extracted.ran || extracted.exitCode !== 0) {
				logger.warn(
					`Could not extract ${entry} from ${artifactName} (exit ${extracted.exitCode}): ${extracted.stderr.trim() || "no output"}`,
					LogFileType.UPDATE_SERVICE,
				);
				return base;
			}
			const signature = await runCommand(
				"/usr/bin/codesign",
				["-d", "--entitlements", "-", "--xml", join(scratch, entry)],
				{ timeoutMs: STAGED_SIGNATURE_PROBE_TIMEOUT_MS },
			);
			// `codesign -d` prints the plist on stdout and exits 0; a signature it
			// cannot read leaves the plist null, which the verdict reports as
			// "could not be read" rather than as "nothing claimed".
			return signature.ran && signature.exitCode === 0
				? { ...base, entitlementsPlist: signature.stdout }
				: base;
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	}

	/**
	 * Everything that has to hold before the app is allowed to quit.
	 *
	 * Returns the reason to refuse, or null to go ahead.
	 */
	private async runInstallPreflight(
		info: UpdateInfo | null,
	): Promise<InstallBlock | null> {
		const sealBlock = await this.probeInstalledBundleSeal(
			info?.version ?? null,
		);
		if (sealBlock) return sealBlock;
		return this.ensureStagedArtifactVerified(info);
	}

	/**
	 * The update bundle this app staged for itself, and everything ShipIt needs to
	 * be pointed at it.
	 *
	 * Assembled in one place rather than passed as six arguments: the spawner, the
	 * state plist and the marker all have to agree about which staging directory
	 * this install got, and a path computed twice is two chances to disagree.
	 */
	private async stageInstallerHandoff(
		info: UpdateInfo | null,
		intent: AppInstallIntent = "manual",
		options?: { signal?: AbortSignal; zipPath?: string },
	): Promise<StageOutcome> {
		const allowNativeFallback = intent === "manual";
		/*
		 * A refusal here defers automation; only the manual caller may fall back
		 * to Squirrel's own path. The direct handoff is all-or-nothing (Appendices 5.4 and
		 * 5.5 of docs/design/update-install-window.md), and "the install still
		 * happens, four minutes slower" is the failure mode it is allowed to have.
		 * So each one is logged with the reason rather than thrown, and the caller
		 * cannot tell a refusal from an absent precondition - which is the intent.
		 */
		// Discard only the scratch path (and sibling state plist) this staging call created.
		let ownedStagingRoot: string | null = null;
		const discardRefusedStage = () => {
			if (!ownedStagingRoot) return;
			try {
				rmSync(ownedStagingRoot, { recursive: true, force: true });
			} catch (error) {
				logger.warn(
					`Could not discard refused update staging: ${String(error)}`,
					LogFileType.UPDATE_SERVICE,
				);
			}
			try {
				rmSync(stagingStatePath(ownedStagingRoot), { force: true });
			} catch (error) {
				logger.warn(
					`Could not discard refused staging state plist: ${String(error)}`,
					LogFileType.UPDATE_SERVICE,
				);
			}
			ownedStagingRoot = null;
		};
		const refuse = (reason: string): StageOutcome => {
			discardRefusedStage();
			logger.info(
				`Not staging the update for the installer: ${reason}. ${allowNativeFallback ? "Using Squirrel's own path instead." : "Deferring the direct install before touching the server."}`,
				LogFileType.UPDATE_SERVICE,
			);
			return { kind: "fallback" };
		};
		/*
		 * The staged tree's own verdicts, as opposed to a precondition: these fail
		 * identically under Squirrel, so the install is stopped here with the reason
		 * in front of the user instead of after another four-minute closed window.
		 */
		const block = (
			detail: string,
			message: string,
			remedy: string,
		): StageOutcome => {
			discardRefusedStage();
			logger.warn(
				`Refusing to install the staged update: ${detail}`,
				LogFileType.UPDATE_SERVICE,
			);
			return {
				kind: "blocked",
				block: {
					code: "download-verification-failed",
					message,
					remedy: { text: remedy },
					detail,
				},
			};
		};

		if (process.platform !== "darwin") {
			return refuse("the installer this stages for is macOS's ShipIt");
		}
		if (!app.isPackaged) {
			return refuse("this instance is not the bundle an install replaces");
		}
		const bundlePath = this.runningBundlePath();
		if (!bundlePath) {
			return refuse("the running executable is not inside an app bundle");
		}
		/*
		 * Resolved against the RUNNING bundle, never a constant, and checked for
		 * executability rather than for existence: a future Electron or Squirrel that
		 * renames or replaces the framework's layout must make this path fall back,
		 * not fail. `Versions/Current` is the version-agnostic spelling (see
		 * SHIPIT_RELATIVE_PATH).
		 */
		const shipItPath = shipItPathInBundle(bundlePath);
		/*
		 * Present AND executable, because the cost of finding out at spawn time is
		 * the worst outcome this design has: a spawner that dies before it `exec`s
		 * leaves an app that has quit for an install that will never start, and the
		 * marker would then report a failure the user did not have to have. A missing
		 * or non-executable ShipIt is a fallback, which is still an install.
		 */
		if (!shipItPath || !isExecutableFile(shipItPath)) {
			return refuse(
				`${shipItPath ?? "no Squirrel.framework installer"} is not an executable inside the running bundle`,
			);
		}
		const bundleId = this.bundleIdentifier(bundlePath);
		if (!bundleId) {
			return refuse("the running bundle has no readable CFBundleIdentifier");
		}
		const version = info?.version ?? null;
		if (!version) {
			return refuse("the update carries no version to install");
		}
		const zipPath = options?.zipPath ?? this.verifiedArtifactPath;
		if (!zipPath) {
			return refuse("the pre-flight verified no artifact path to extract from");
		}

		const userDataDir = app.getPath("userData");
		const stagingRoot = updateStagingDir({
			userDataDir,
			version,
			nonce: randomBytes(6).toString("hex"),
		});
		/*
		 * ShipIt finishes by RENAMING the staged bundle into the target's directory
		 * (`Moving bundle from file:///... to file:///Applications/...` in its own
		 * log), so a staging root on another volume is not a slow install, it is an
		 * install that aborts after the wait. `st_dev` is the answer, asked of the
		 * nearest directory that exists (the staging root itself is created below).
		 */
		if (!sameVolume(deviceId(userDataDir), deviceId(bundlePath))) {
			return refuse(
				`the staging root ${stagingRoot} is on a different volume from the bundle it replaces (${bundlePath})`,
			);
		}
		try {
			mkdirSync(stagingRoot, { recursive: true });
			ownedStagingRoot = stagingRoot;
		} catch (error) {
			return refuse(`the staging root could not be created: ${String(error)}`);
		}

		const started = Date.now();
		if (options?.signal?.aborted) {
			return refuse("staging aborted");
		}
		const extraction = await runExtraction(zipPath, stagingRoot, {
			signal: options?.signal,
		});
		if (!extraction.ok) {
			return refuse(
				`the update bundle could not be extracted (${extraction.reason})`,
			);
		}
		if (options?.signal?.aborted) {
			return refuse("staging aborted");
		}
		logger.info(
			`Extracted the update bundle into ${stagingRoot} in ${Date.now() - started} ms.`,
			LogFileType.UPDATE_SERVICE,
		);

		const stagedAppPath = join(stagingRoot, basename(bundlePath));
		const verdict = evaluateStagedBundle({
			reading: readStagedBundle(stagedAppPath),
			expectedBundleIdentifier: bundleId,
			expectedVersion: version,
			runningArchitecture: process.arch,
		});
		if (!verdict.ok) {
			return block(
				`The staged update bundle is not this application: ${verdict.detail}.`,
				version
					? t("ui.updates.panel.artifact.not_this_app.message_version", {
							version,
						})
					: t("ui.updates.panel.artifact.not_this_app.message"),
				t("ui.updates.panel.artifact.remedy"),
			);
		}

		/*
		 * The seal of the tree ShipIt is about to validate and swap, probed with the
		 * app's own reader rather than a second copy of it: `readBundleSeal` is the
		 * shipped probe with its one retry, and `evaluateBundleSeal` is the shipped
		 * reading of it. A probe that could not run is retried and then treated as
		 * "we could not ask" - not as "the bundle is bad" - but here it does NOT
		 * proceed: this tree has not been proved good yet, and Squirrel's own path
		 * hashes and unpacks it again for itself. Refusing costs the user the fast
		 * install; proceeding on an unprobed tree is what risk 2 of the design note
		 * is about.
		 */
		let stagedSeal: SealVerdict;
		try {
			// A candidate's own seal answers whether its bytes are intact, not
			// whether ShipIt trusts it as a replacement. Both strict lanes need this
			// before changing the backend; standalone keeps its native policy.
			let requirement: string | undefined;
			if (!allowNativeFallback) {
				const incumbent =
					await this.readInstalledDesignatedRequirement(bundlePath);
				if (!incumbent) {
					return refuse(
						"the running bundle has no verifiable designated requirement",
					);
				}
				requirement = incumbent;
			}
			if (options?.signal?.aborted) {
				return refuse("staging aborted");
			}
			const { seal, probe } = await this.readBundleSeal(
				stagedAppPath,
				requirement,
			);
			if (options?.signal?.aborted) {
				return refuse("staging aborted");
			}
			// codesign(1) reserves 3 for valid code that fails the supplied rule.
			// This is not a damaged download: both strict callers treat it as a
			// preparation refusal without emitting a standalone install block.
			if (requirement && seal.kind === "unsealed" && probe.exitCode === 3) {
				return refuse(
					`the staged bundle did not satisfy the running bundle's designated requirement (${seal.detail})`,
				);
			}
			stagedSeal = seal;
		} catch (error) {
			return refuse(
				`the staged bundle's seal could not be probed: ${String(error)}`,
			);
		}
		if (stagedSeal.kind === "unsealed") {
			/*
			 * A VERDICT, not an inability to ask: the tree ShipIt is about to validate
			 * has already failed the same validation here, so Squirrel's path - which
			 * unpacks the same artifact and runs the same check - cannot reach a
			 * different answer. `unavailable` below is the other case, and that one
			 * does fall back: a probe that could not run proves nothing.
			 */
			return block(
				`The staged update bundle's seal reads \`unsealed\` (${stagedSeal.detail}), so Apple's own validation would have the same answer.`,
				version
					? t("ui.updates.panel.artifact.damaged.message_version", {
							version,
						})
					: t("ui.updates.panel.artifact.damaged.message"),
				t("ui.updates.panel.artifact.remedy"),
			);
		}
		if (stagedSeal.kind !== "sealed") {
			return refuse(
				`the staged bundle's seal could not be read (${stagedSeal.detail})`,
			);
		}

		const statePath = stagingStatePath(stagingRoot);
		try {
			writeFileSync(
				statePath,
				JSON.stringify(
					shipItStatePlist({
						bundleIdentifier: bundleId,
						targetBundlePath: bundlePath,
						updateBundlePath: stagedAppPath,
						launchAfterInstallation: intent !== "stay-closed",
					}),
				),
			);
		} catch (error) {
			return refuse(
				`the installer's state plist could not be written: ${String(error)}`,
			);
		}

		const label = shipItJobLabel(bundleId);
		/*
		 * The one precondition that would otherwise fail INSIDE the child, after the
		 * app is gone (review MINOR-1). The spawner's own redirect is
		 * `exec ... >>"$LOG" 2>&1`, run after this process has quit: on a `sh` a
		 * failed redirect on `exec` ends the shell, so ShipIt never starts, nothing
		 * is logged, and the user is left with a marker naming a dead pid and a
		 * failure panel for an install that could not begin - repeatable for as long
		 * as the cache directory stays unwritable. Every other precondition here is
		 * checked before the quit; this one is knowable here too, and refusing is the
		 * safe direction because the fallback still installs.
		 */
		const logPath = installerLogPath(
			shipItCacheDir(join(homedir(), "Library", "Caches"), bundleId),
		);
		try {
			mkdirSync(dirname(logPath), { recursive: true });
			closeSync(openSync(logPath, "a"));
		} catch (error) {
			return refuse(
				`the installer's log ${logPath} could not be opened for appending: ${String(error)}`,
			);
		}
		return {
			kind: "staged",
			handoff: {
				stagingRoot,
				stagedAppPath,
				shipItPath,
				statePath,
				label,
				// The SAME log launchd's redirection writes for a Squirrel-run
				// install: the failure panel's detail line and
				// scripts/update-window-report.mjs both read that path (see
				// installerLogPath).
				logPath,
			},
		};
	}

	/**
	 * Start the detached spawner that waits for this process to go, then installs.
	 *
	 * Detached with its stdio ignored, like the relaunch watchdog and for the same
	 * reason: it must outlive this process, and a pipe this process holds is a pipe
	 * that can keep it alive. Both of the installer's streams are appended to
	 * Squirrel's own log inside the script rather than inherited from here, so no
	 * descriptor of ours is passed at all.
	 *
	 * Returns the pid, which is the app's own answer to "is an install in flight"
	 * from this moment on (`installerPid` in the marker, `install_live` in the
	 * watchdog's script, `installLivenessNow` in recovery): the process is `exec`d
	 * into ShipIt, so this one pid covers the wait and the whole install.
	 */
	private startInstaller(
		handoff: InstallerHandoff,
		stayClosed = false,
	): number | null {
		const plan = buildInstallerSpawn({
			appPid: process.pid,
			/*
			 * The path the spawner's identity check matches before it signals
			 * anything: this process's own executable. `process.execPath` is
			 * `/Applications/Local Operator.app/Contents/MacOS/Local Operator`
			 * in the packaged app, and the running main process's command line
			 * starts with exactly that path - which is the question
			 * `ps -o command= -p <pid>` answers. It travels in the environment,
			 * never in the script text (see the callee's own note).
			 */
			appExecPath: process.execPath,
			shipItPath: handoff.shipItPath,
			label: handoff.label,
			statePath: handoff.statePath,
			logPath: handoff.logPath,
			allowForcedQuit: !stayClosed,
		});
		/*
		 * The log file is already openable: `stageInstallerHandoff` proves it before
		 * anything is recorded or any process starts, because the redirect lives
		 * inside the child and a failed one there is a shell that has already
		 * replaced itself - ShipIt never starting, and nothing saying why (review
		 * MINOR-1). Nothing is created here; the precondition owns that.
		 */
		try {
			const child = spawn("sh", plan.args, {
				detached: true,
				stdio: "ignore",
				env: { ...process.env, ...plan.env },
			});
			// Node emits spawn failures asynchronously even when pid is already
			// absent. The caller handles the refusal; don't let it crash the app.
			child.on("error", (error) => {
				logger.error(
					"Direct installer spawn failed",
					LogFileType.UPDATE_SERVICE,
					error,
				);
			});
			child.unref();
			if (child.pid == null) {
				logger.error(
					"The direct installer reported no pid.",
					LogFileType.UPDATE_SERVICE,
				);
				return null;
			}
			logger.info(
				`Started the installer (pid ${child.pid}) for ${handoff.label}; it waits for this process to exit, then installs ${handoff.stagedAppPath}${stayClosed ? " without reopening the app" : " and starts the app again"}.`,
				LogFileType.UPDATE_SERVICE,
			);
			return child.pid;
		} catch (error) {
			logger.error(
				`Could not start the installer for ${handoff.stagedAppPath}: ${String(error)}`,
				LogFileType.UPDATE_SERVICE,
			);
			return null;
		}
	}

	/**
	 * Stop a spawner that has been started but whose marker could not be written.
	 *
	 * The one hole in "spawn, then record": a spawner with no marker would wait
	 * for a quit that this process is not going to make, and a wait nothing can
	 * tell apart from an install in progress is worse than no installer at all. So
	 * the marker write is the only step whose failure undoes the spawn, and the
	 * error the caller sees is the same one it saw before this change.
	 */
	private abortInstaller(pid: number): void {
		try {
			process.kill(pid, "SIGTERM");
			logger.warn(
				`Stopped the installer (pid ${pid}) because this app could not complete its installer handoff.`,
				LogFileType.UPDATE_SERVICE,
			);
		} catch (error) {
			logger.warn(
				`Could not stop the installer (pid ${pid}) started for an install that was not recorded: ${String(error)}`,
				LogFileType.UPDATE_SERVICE,
			);
		}
	}

	/**
	 * Remove the staging trees left by installs that are over.
	 *
	 * The app owns this tree now where Squirrel used to own `update.<random>` under
	 * its own cache: it is one install's worth of app either way, but a Squirrel
	 * install's leftovers sit in Apple's cache directory and this one's sit in the
	 * app's own, so nothing else was ever going to clean them up. Called only from
	 * the branches that have decided an install is NOT in flight - reaping a tree a
	 * live installer is reading is the one thing this must never do (the design
	 * note's falsification list).
	 */
	private readProcessList(): string | null {
		return defaultProcessList();
	}

	private isDirectInstallerRunningElsewhere(): boolean {
		const shipItPath = shipItPathInBundle(this.runningBundlePath());
		if (!shipItPath) return false;
		const processList = this.readProcessList();
		// Fail closed for orphan staging reaping: an unreadable `ps` output must
		// never authorize deleting a staging tree that an installer could hold.
		if (processList === null) return true;
		// Protect staging trees held by either a pre-exec waiting spawner
		// (carrying INSTALLER_TOKEN) or a post-exec ShipIt targeting our root.
		if (processList.includes(INSTALLER_TOKEN)) return true;
		return installerElsewhere({
			processList,
			shipItPath,
			stagingRoot: updateStagingRoot(app.getPath("userData")),
		});
	}

	private reapStagedUpdateTrees(): void {
		const root = updateStagingRoot(app.getPath("userData"));
		if (!existsSync(root)) return;
		for (const entry of readdirSync(root)) {
			const tree = join(root, entry);
			try {
				reapStagedTree(tree);
				logger.info(
					`Reaped the staged update tree ${tree} left by an install that is not running.`,
					LogFileType.UPDATE_SERVICE,
				);
			} catch (error) {
				logger.warn(
					`Could not reap the staged update tree ${tree}: ${String(error)}`,
					LogFileType.UPDATE_SERVICE,
				);
			}
		}
	}

	/**
	 * The updater's own cache directory for this app, or null when it cannot be
	 * resolved.
	 *
	 * WHY THE APP NEEDS THIS PATH AT ALL (2026-10-11 cache hygiene): nothing ever
	 * clears `~/Library/Caches/<updater cache dir>/` - measured residue after one
	 * successful install: `update.zip` (~180 MB), `pending/<artifact>.zip` (~180
	 * MB, the SAME bytes) and `pending/update-info.json`, all three left behind by
	 * a download that has already been used or replaced. electron-updater clears
	 * `pending/` on a failed DOWNLOAD and never clears `update.zip` - by design,
	 * because `update.zip` is the differential base its next download patches
	 * against (`MacUpdater`'s `canDifferentialDownload`), so deleting it buys disk
	 * at the cost of a full ~180 MB re-download. `reapUpdaterCache` below is the
	 * bounded-retention answer; this resolver is how it finds the directory.
	 *
	 * TWO SOURCES, in order. The download helper is authoritative for a download
	 * THIS run performed (the same private surface `ensureStagedArtifactVerified`
	 * already reads). It does not survive a restart, and the reap runs at
	 * start-up, so the fallback reads the name electron-updater itself would
	 * read: `updaterCacheDirName` from `app-update.yml` beside the packaged app,
	 * under the base cache path its own adapter computes (`~/Library/Caches` on
	 * macOS). ONE key on ONE line is parsed rather than adding a YAML dependency
	 * on a package that is a transitive dependency of the updater rather than
	 * ours.
	 *
	 * A DELETION ROOT IS NEVER TAKEN FROM THE MARKER or any other mutable record:
	 * a corrupted record would then choose what gets deleted. Null means
	 * "declined to reap", never a guess.
	 */
	private updaterCacheRoot(): string | null {
		const helper = this.downloadHelper();
		if (helper?.cacheDirForPendingUpdate) {
			return dirname(helper.cacheDirForPendingUpdate);
		}
		try {
			const config = readFileSync(
				join(process.resourcesPath, "app-update.yml"),
				"utf8",
			);
			const name = config.match(APP_UPDATE_CACHE_DIR_NAME_REGEX)?.[1];
			if (!name || !CACHE_DIR_NAME_OK_REGEX.test(name)) return null;
			return join(app.getPath("home"), "Library", "Caches", name);
		} catch {
			return null;
		}
	}

	/**
	 * Reduce the updater's cache to at most ONE artifact's worth, once an install
	 * is settled (2026-10-11).
	 *
	 * THE RETENTION RULE, and its reasoning. After every settled verdict the cache
	 * is DEDUPED, not emptied: `update.zip` and `pending/<artifact>.zip` are the
	 * same bytes, and only one of them has future value - `update.zip`, the
	 * differential base the next download patches against (`MacUpdater` copies
	 * every download to it, and falls back to a FULL download without it). So:
	 * when `update.zip` exists, the pending artifact and the `update-info.json`
	 * that describes it go (the bytes survive in the base), and when it does not,
	 * nothing is deleted - there is nothing to dedupe, and the pending artifact is
	 * the only copy. The retention window is bounded by the next download, which
	 * overwrites the base in place; there is deliberately NO day-count constant,
	 * because a clock cannot tell a live delta base from a dead one and would
	 * either delete the base the next update needs or count forever on an idle
	 * machine. ROLLBACK STORY: nothing here is a rollback artifact - `update.zip`
	 * cannot be installed by itself, and the app's reinstall and recovery paths
	 * re-fetch from the feed; the retained copy exists for the next update's
	 * DELTA (worth ~180 MB of transfer), not for restoring anything older.
	 *
	 * SAFETY RAILS, re-asked at the point of deletion rather than trusted from the
	 * caller: the three branches that call this have already decided the install
	 * is not in flight, but the machine is asked ONCE more - a live marker, a
	 * running installer, or a relaunch watchdog that is still OURS all mean
	 * something else may still be reading this cache, and the reap stands down
	 * with a log line. A registered-but-idle ShipIt job is NOT one of those
	 * signals (the 0.17.0 lessons: the job outlives finished installs by design),
	 * and the in-flight branch above NEVER calls here.
	 */
	private reapUpdaterCache(): void {
		const note = (message: string) =>
			logger.info(message, LogFileType.UPDATE_SERVICE);
		const marker = readPendingInstallMarker(this.markerDir());
		const liveness = this.installLiveness(marker);
		if (
			liveness.installerRunning ||
			(marker !== null &&
				isInstallInFlight({
					marker,
					jobState: liveness.jobState,
					installerRunning: liveness.installerRunning,
				}))
		) {
			note(
				"Not reaping the updater cache: the machine still reports an install in flight.",
			);
			return;
		}
		const watchdogPid = marker?.watchdogPid ?? null;
		if (watchdogPid != null) {
			const commandLine = readCommandOutput("/bin/ps", [
				"-o",
				"command=",
				"-p",
				String(watchdogPid),
			]);
			if (
				watchdogIsOurs({
					alive: commandLine != null,
					commandLine,
					installSucceeded: true,
				})
			) {
				note(
					`Not reaping the updater cache while relaunch watchdog ${watchdogPid} is still running.`,
				);
				return;
			}
		}
		const root = this.updaterCacheRoot();
		if (!root) {
			note("Updater cache not reaped: its directory could not be resolved.");
			return;
		}
		const base = join(root, "update.zip");
		if (!existsSync(base)) {
			note(
				"Updater cache left alone: no differential base to dedupe the pending artifact against.",
			);
			return;
		}
		const pendingDir = join(root, "pending");
		if (!existsSync(pendingDir)) return;
		for (const entry of readdirSync(pendingDir)) {
			/*
			 * Only the artifact and the metadata that describes it: anything else in
			 * this directory (a blockmap, a partial of some future download) is not
			 * something this reaper knows the reader of, and a reaper that deletes
			 * what it does not understand is how caches break installs.
			 */
			if (
				!UPDATER_CACHE_PENDING_FILE_REGEX.test(entry) &&
				entry !== "update-info.json"
			)
				continue;
			const target = join(pendingDir, entry);
			try {
				rmSync(target, { force: true });
				note(
					`Reaped the updater cache's duplicate of the differential base: ${target}.`,
				);
			} catch (error) {
				logger.warn(
					`Could not reap ${target}: ${String(error)}`,
					LogFileType.UPDATE_SERVICE,
				);
			}
		}
	}

	/**
	 * Both of the machine's liveness answers for this marker.
	 *
	 * The one place the machine is asked, so recovery's reading, the live re-check,
	 * the quit's own guard and the launch hold cannot disagree about the same install
	 * (management MAJOR-1). Which of the two decides (`installLivenessNow`) turns on
	 * the marker's own `installerPid`: an install this app started has no launchd
	 * job, and an install Squirrel submitted has no pid. Both probes are process
	 * spawns, so only the one that can answer is asked.
	 */
	private installLiveness(
		marker: PendingInstallMarker | null,
	): InstallLiveness {
		return installLivenessFor({
			marker,
			bundlePath: () => this.runningBundlePath(),
			jobState: () => this.shipItInstallJobState(),
		});
	}

	/**
	 * Start the detached relaunch watchdog.
	 *
	 * The service's name for `startRelaunchWatchdog`, which the launch hold also
	 * uses; the plan, the bounds and the log line live there. Kept as a method
	 * because a harness substitutes it to count watchdogs without spawning one.
	 */
	private launchWatchdog(
		targetVersion: string | null,
		/**
		 * The installer this app spawned, when it spawned one: the signal the
		 * watchdog's script holds on while the install runs. Null is Squirrel's own
		 * path - and the fallback - where the script's signals are exactly what they
		 * were before.
		 */
		installerPid: number | null = null,
	): number | null {
		return startRelaunchWatchdog({
			targetVersion,
			runningVersion: app.getVersion(),
			installerPid,
			log: (message) => logger.info(message, LogFileType.UPDATE_SERVICE),
		});
	}

	/**
	 * Clean up resources when the service is no longer needed
	 */
	/**
	 * Clean up resources, event listeners, and IPC handlers when the service is no longer needed
	 */
	public dispose(): void {
		this.disposed = true;
		// Capture before stopOvernightChecks() sets overnightQuitBegan = true:
		// a window closing during an explicit Quit must preserve stagedQuitApp
		// so will-quit can hand it off, while a non-quit dispose cleans it up.
		const preserveStagedForQuit = this.overnightQuitBegan;
		this.stopOvernightChecks();
		if (!preserveStagedForQuit) {
			this.discardStagedQuitApp();
		}
		this.discardStagedManualApp();
		if (typeof powerMonitor.removeListener === "function") {
			powerMonitor.removeListener("resume", this.onPowerResume);
			powerMonitor.removeListener("suspend", this.onPowerSuspend);
		}
		ipcMain.removeHandler("overnight-update-preference");
		this.clearAttachedPromotion();
		// Clear the update check interval
		if (this.updateCheckInterval) {
			clearInterval(this.updateCheckInterval);
			this.updateCheckInterval = null;
		}

		// A pending re-check of a live install is a timer holding a reference to
		// this service and, through the closure, to the window: dropped with the
		// rest of them.
		this.stopInstallInFlightRecheck();

		// This window is about to lose its download-progress listener. Cancel the
		// abandoned attempt through its token before disarming the watchdog, or a
		// stalled download would keep the process-wide lease with no way to time out.
		this.downloadCancellationToken?.cancel();
		this.clearDownloadStallWatchdog();

		// The updater singleton (including its own error listener) outlives a
		// window. A native fallback can still send it an error with no window.
		for (const remove of this.removeUpdateListeners.splice(0)) remove();
		// A silent check can have temporarily swapped in its own listener.
		autoUpdater.removeAllListeners("update-not-available");

		// Remove all relevant IPC handlers
		ipcMain.removeHandler("check-for-updates");
		ipcMain.removeHandler("check-for-backend-updates");
		ipcMain.removeHandler("check-for-all-updates");
		ipcMain.removeHandler("get-last-install-attempt");
		ipcMain.removeHandler("update-backend");
		ipcMain.removeHandler("install-combined-update");
		ipcMain.removeHandler("download-update");
		ipcMain.removeHandler("quit-and-install");
		ipcMain.removeHandler("quit-for-update-install");
		ipcMain.removeHandler("move-to-applications");

		// Set mainWindow to null to break references
		this.mainWindow = null;
	}

	/**
	 * Set up event handlers for the autoUpdater
	 */
	/**
	 * One app-channel feed fetch, with its retries, as the owner of its failures.
	 *
	 * WHY A RETRY AND NOT A BETTER ERROR MESSAGE. The failures in the operator's
	 * log are transients: a Wi-Fi change, a wake, a resolver blip. Every one of
	 * them was followed by a check five minutes later that answered normally, so
	 * the honest response to the first is to ask again rather than to tell the
	 * user their network is down. Only a TRANSIENT failure is retried
	 * (`transientTransportCode`), so a 404, a refused credential or a certificate
	 * verdict still fails immediately and is not swallowed by a backoff.
	 *
	 * WHAT A CHECK CONCLUDES IS UNCHANGED, deliberately: a feed that never
	 * arrived still reaches the caller as a rejected promise, and a check that
	 * could not find out stays `unavailable` in the verdict. Retrying must not
	 * turn "could not find out" into "nothing newer" - that conflation is this
	 * repository's documented defect class, and it is why this is a retry rather
	 * than an extra entry in `shouldFilterUpdateError` (whose filtered branch
	 * emits `update-not-available`).
	 *
	 * The in-flight depth is held across the whole attempt sequence, so the
	 * `error` events each attempt raises are owned by this call rather than
	 * reported beside it.
	 */
	private async runAppFeedCheck(
		fetchFeed: () => Promise<
			Awaited<ReturnType<typeof autoUpdater.checkForUpdates>>
		>,
		owner?: "overnight",
	): Promise<Awaited<ReturnType<typeof autoUpdater.checkForUpdates>> | null> {
		/*
		 * The gate that decides whether a REQUEST is worth spending lives inside the
		 * attempt ladder (`runAppFeedAttempts`), not here: a skip has to leave the
		 * caller's own failure path intact, and what that path does depends on who
		 * asked. See the note there.
		 *
		 * Check the lease before joining an existing sequence so ordinary IPC never
		 * rides a leased overnight check and only that lease's own check can run.
		 */
		const current = currentUpdateOperation();
		if (
			current === "app" ||
			current === "combined" ||
			(current === "overnight") !== (owner === "overnight")
		)
			return null;
		if (this.appFeedFetchInFlight) return this.appFeedFetchInFlight;
		const epoch = this.appFeedFetchEpoch + 1;
		this.appFeedFetchEpoch = epoch;
		const sequence = this.runAppFeedAttempts(fetchFeed, epoch);
		this.appFeedFetchInFlight = sequence;
		try {
			return await sequence;
		} finally {
			/*
			 * EPOCH-GUARDED, because `awaitAppFeedFetch` frees the latch on the
			 * first expired attempt: by the time this sequence settles, a check that
			 * arrived after that expiry may already hold its own successor sequence,
			 * and a clear from here must not unpin THAT one (see
			 * `appFeedFetchEpoch`).
			 */
			if (this.appFeedFetchEpoch === epoch) this.appFeedFetchInFlight = null;
		}
	}

	/**
	 * Whether Electron believes this machine has a network at all.
	 *
	 * The `typeof` guard is a constraint rather than defensiveness: this module is
	 * bundled with Electron STUBBED by its own contract harness
	 * (`scripts/update-robustness.test.mjs`), and a stub that does not answer this
	 * question must not turn every check into a skip. A missing reading is read as
	 * "reachable", which is the behaviour that existed before the gate.
	 */
	private networkIsReachable(): boolean {
		return typeof net?.isOnline === "function" ? net.isOnline() : true;
	}

	/**
	 * The attempt sequence itself: the retries, and the depth that owns them.
	 *
	 * `epoch` is the sequence's own latch epoch, passed down so the deadline's
	 * latch-freeing is guarded the same way the caller's clear is (see
	 * `appFeedFetchEpoch`).
	 */
	private async runAppFeedAttempts(
		fetchFeed: () => Promise<
			Awaited<ReturnType<typeof autoUpdater.checkForUpdates>>
		>,
		epoch: number,
	): Promise<Awaited<ReturnType<typeof autoUpdater.checkForUpdates>>> {
		this.appChecksInFlight += 1;
		try {
			const delays = this.appFeedRetryDelaysMs;
			for (let attempt = 0; ; attempt += 1) {
				try {
					/*
					 * THE GATE IS AN ATTEMPT, NOT AN EXIT. A machine that reports no network
					 * spends no request - but the ladder still runs, because whether a check
					 * FAILS is the caller's question and its answer depends on WHO ASKED:
					 * an app-initiated check is silent, and a check the user clicked has to
					 * be answered with the sentence the copy already has (review round 2,
					 * R2-1). Returning early here made a clicked check resolve `null`, and a
					 * resolved invoke is not a failure - so the click the operator's rule
					 * exists for was the one path that said nothing at all.
					 *
					 * Waiting between gate readings rather than between requests is also
					 * what a wake needs: the network can come back inside the ladder's four
					 * seconds, and an attempt that never left the machine costs nothing to
					 * repeat.
					 */
					if (!this.networkIsReachable()) {
						logger.info(
							`The machine reports no network (net.isOnline() is false); not spending a request on the update feed${attempt < delays.length ? `, asking again in ${delays[attempt]}ms (attempt ${attempt + 2} of ${delays.length + 1})` : ""}.`,
							LogFileType.UPDATE_SERVICE,
						);
						if (attempt >= delays.length) throw offlineTransportError();
						await new Promise((resolve) =>
							setTimeout(resolve, delays[attempt]),
						);
						continue;
					}
					return await this.awaitAppFeedFetch(fetchFeed(), epoch);
				} catch (error) {
					const code = transientTransportCode(error);
					if (code === null || attempt >= delays.length) throw error;
					const delay = delays[attempt];
					/*
					 * Logged per attempt, because a retry that succeeds leaves no trace
					 * for the user and this line is the only record that the app papered
					 * over a real network blip. It is also what tells a later reader that
					 * an intermittent failure is happening often rather than once.
					 */
					logger.warn(
						`Transient transport failure during the update check (${code}); retrying in ${delay}ms (attempt ${attempt + 2} of ${delays.length + 1})`,
						LogFileType.UPDATE_SERVICE,
					);
					await new Promise((resolve) => setTimeout(resolve, delay));
				}
			}
		} finally {
			this.appChecksInFlight -= 1;
		}
	}

	/**
	 * One feed fetch, bounded by this service's own deadline.
	 *
	 * WHY A DEADLINE HERE RATHER THAN IN electron-updater: `checkForUpdates`'s
	 * fetch goes through Electron's `net` module, which has no read deadline at
	 * all, and the updater exposes no cancel for it - so a stalled-but-
	 * established connection never settles and nothing downstream ever hears
	 * back. The race below is the only bound available: the attempt rejects with
	 * a transient-classified failure (`feedDeadlineError`), the ladder retries it
	 * like any other transient, and what the check then reports is its ordinary
	 * failure path - `null` for an app-initiated check, a rejection for one the
	 * user pressed.
	 *
	 * THE ABANDONED FETCH IS REMEMBERED, not dropped: it is still running inside
	 * the updater, it may settle minutes later, and its settle emits the same
	 * `error` event any failed check emits - so it is counted for the duration
	 * (`appFeedAbandonedFetches`), and its result is never read as this attempt's
	 * answer (the race has already settled by then, and a settled promise cannot
	 * resolve twice).
	 */
	private awaitAppFeedFetch<T>(fetch: Promise<T>, epoch: number): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			const deadline = setTimeout(() => {
				/*
				 * THE STALLED SEQUENCE LOSES THE LATCH. Sharing exists so checks
				 * that start together make one fetch; a sequence whose attempt has
				 * expired is not one a later check should attend to its end - the
				 * successor runs its own bounded ladder from the moment it asked.
				 * Guarded by the epoch, because a successor may already hold the
				 * latch when a LATER attempt of this sequence expires.
				 */
				if (this.appFeedFetchEpoch === epoch) {
					this.appFeedFetchInFlight = null;
				}
				this.rememberAbandonedAppFeedFetch(fetch);
				reject(feedDeadlineError(this.appFeedDeadlineMs));
			}, this.appFeedDeadlineMs);
			fetch.then(
				(value) => {
					clearTimeout(deadline);
					resolve(value);
				},
				(error) => {
					clearTimeout(deadline);
					reject(error);
				},
			);
		});
	}

	/**
	 * Count an abandoned fetch until it settles, so its late events are
	 * attributed to it rather than reported as fresh news (see the set's own
	 * docstring).
	 *
	 * Both handlers are the same function because either outcome ends the window:
	 * the point is only that the fetch is still pending inside the updater,
	 * whichever way it ends.
	 */
	private rememberAbandonedAppFeedFetch(fetch: Promise<unknown>): void {
		if (this.appFeedAbandonedFetches.has(fetch)) return;
		this.appFeedAbandonedFetches.add(fetch);
		const settled = () => {
			this.appFeedAbandonedFetches.delete(fetch);
		};
		fetch.then(settled, settled);
	}

	/**
	 * Arm the download's stall watchdog for a fresh attempt.
	 *
	 * Replaces any timer left by a previous one rather than assuming none: there
	 * can be only one download at a time (the IPC handler's stage and the
	 * updater's own `downloadPromise` both enforce it), but the token-and-timer
	 * pair is per attempt and must not leak into the next.
	 */
	private armDownloadStallWatchdog(cancellationToken: CancellationToken): void {
		this.downloadCancellationToken = cancellationToken;
		this.resetDownloadStallWatchdog();
	}

	/**
	 * Restart the stall clock: arming time, and every `download-progress` event.
	 *
	 * The reset is what makes the watchdog measure a GAP rather than a duration -
	 * `download-progress` is the download's own liveness signal, so a download
	 * that streams for an hour in chunks never fires it, while one that stops
	 * after the first chunk fires it once.
	 */
	private resetDownloadStallWatchdog(): void {
		if (this.downloadStallWatchdog) {
			clearTimeout(this.downloadStallWatchdog);
			this.downloadStallWatchdog = null;
		}
		const token = this.downloadCancellationToken;
		if (!token) return;
		this.downloadStallWatchdog = setTimeout(() => {
			this.downloadStallWatchdog = null;
			logger.warn(
				`The update download made no progress for ${this.downloadStallTimeoutMs}ms; cancelling it through the updater's own cancellation token.`,
				LogFileType.UPDATE_SERVICE,
			);
			token.cancel();
		}, this.downloadStallTimeoutMs);
	}

	/**
	 * Drop the watchdog AND the token; the download handler's `finally`, and
	 * `dispose()`, so a timer can never outlive the attempt it was armed for or
	 * fire into a later one.
	 */
	private clearDownloadStallWatchdog(): void {
		if (this.downloadStallWatchdog) {
			clearTimeout(this.downloadStallWatchdog);
			this.downloadStallWatchdog = null;
		}
		this.downloadCancellationToken = null;
	}

	private setupUpdateEvents(): void {
		const on = <Event extends keyof AppUpdaterEvents>(
			event: Event,
			listener: AppUpdaterEvents[Event],
		) => {
			autoUpdater.on(event, listener);
			this.removeUpdateListeners.push(() =>
				autoUpdater.removeListener(event, listener),
			);
		};
		// When an update is available
		on("update-available", (info) => {
			logger.info("Update available:", LogFileType.UPDATE_SERVICE, info);
			this.lastUpdateInfo = info;

			// An update whose artifact failed its size/sha512/disk check is not
			// re-offered by the routine checks: the 5-minute one would otherwise
			// re-offer it forever, and every offer ends in the same refusal. A check
			// the user asks for clears the record first (`onCheckRequested`), because
			// two of the refusals tell the user to free space or re-download and then
			// check again - a remedy that has to work when they follow it.
			if (this.failedVerificationVersions.has(info.version)) {
				logger.warn(
					`Not offering version ${info.version} again: its artifact already failed verification in this session.`,
					LogFileType.UPDATE_SERVICE,
				);
				return;
			}

			this.combinedAppOfferVersion = info.version;
			if (
				this.stagedManualApp &&
				this.stagedManualApp.targetVersion !== info.version
			) {
				this.discardStagedManualApp();
			}
			if (
				this.manualPrestageInFlight &&
				this.manualPrestageInFlight.version !== info.version
			) {
				this.manualPrestageInFlight.abort.abort();
			}
			this.sendToRenderer("update-available", info);
			this.syncBackendCheckOnAppUpdate();
		});

		// When no update is available
		on("update-not-available", (info) => {
			logger.info("No update available:", LogFileType.UPDATE_SERVICE, info);
			this.combinedAppOfferVersion = null;
			this.manualPrestageInFlight?.abort.abort();
			this.discardStagedManualApp();
			this.sendToRenderer("update-not-available", info);
		});

		// When an update has been downloaded
		//
		// Verified before it is forwarded: the renderer only offers "install now"
		// once it has seen this event, so refusing here is what keeps an install
		// prompt away from an artifact we cannot vouch for.
		on("update-downloaded", async (info) => {
			logger.info("Update downloaded:", LogFileType.UPDATE_SERVICE, info);
			this.lastUpdateInfo = info;
			// Background pre-staging and overnight cutover verify their own artifact
			// silently and must never publish progress/downloaded events to the UI.
			if (this.shouldSuppressRendererEvents()) return;

			const block = await this.ensureStagedArtifactVerified(info);
			if (block) {
				this.failedVerificationVersions.add(info.version);
				this.sendInstallBlock(block, info.version);
				return;
			}

			this.sendToRenderer("update-downloaded", info);
			this.prestageDownloadedUpdate(info);
			this.syncBackendCheckOnAppUpdate();
		});

		// When there's an error with the update
		on("error", (err) => {
			if (this.shouldSuppressRendererEvents()) {
				logger.info(
					`Suppressed updater error during background/overnight update work: ${err.message}`,
					LogFileType.UPDATE_SERVICE,
				);
				return;
			}
			logger.error("Update error:", LogFileType.UPDATE_SERVICE, err);

			// A download or an install that dies is not an availability problem:
			// the user asked for something and it failed, so it has to be shown.
			const actionable = this.updateStage !== "idle" || nativeFallback !== null;
			/*
			 * ONE OWNER PER FAILURE. This handler and the check that provoked the
			 * error are two producers of one message, and until this gate existed
			 * they disagreed about when it may be sent: a scheduled check is silent
			 * and its `checkForUpdates` catch sends nothing, while this handler sent
			 * the same string regardless - so the log holds each transient failure
			 * twice and the silent background check was the surface the operator
			 * actually saw an alert from. While a check is in flight the check owns
			 * the report, and what that check does with it depends on WHO ASKED FOR
			 * IT (the operator's rule of 2026-09-16): a check the user clicked a
			 * button for reports its own failure once, after the retries are
			 * exhausted (`checkForUpdates(..., silent)`'s `!silent` catch), and an
			 * APP-INITIATED check - the five-minute tick, the launch check, the
			 * wake-armed one - reports nothing at all, transient or not, because
			 * nobody asked for it. This handler therefore never reports during a
			 * check; the sentence above is true for the click and silent for the
			 * rest, which is the whole rule.
			 *
			 * A stage failure still reports through here even during a check, which
			 * is why `actionable` is tested first: a download that dies while an
			 * availability check happens to be running is still a failure the user
			 * asked for.
			 *
			 * The ABANDONED half: a fetch a deadline gave up on is still running in
			 * the updater, and its late failure emits this same event minutes after
			 * its check answered (`appFeedAbandonedFetches`). It is attributed to
			 * that fetch and logged, never sent - the alternative is an alert about
			 * a check the user already got an answer for, which is exactly what the
			 * operator's log holds a 2m29.6s-late settle of.
			 */
			if (
				!actionable &&
				(this.appChecksInFlight > 0 || this.appFeedAbandonedFetches.size > 0)
			) {
				logger.info(
					// The rule, at the point it is implemented: a check in flight owns
					// its own failure report, and an app-initiated check's owner is a
					// silent one - so this is the log line that replaces the alert the
					// operator saw, not a swallowed error. The same holds for a fetch
					// one of those checks has already given up on.
					"Update error during an availability check (or from a fetch one abandoned): the owning check reports its own failure",
					LogFileType.UPDATE_SERVICE,
				);
				return;
			}
			const shouldFilter = !actionable && this.shouldFilterUpdateError(err);

			if (shouldFilter) {
				logger.info(
					"Error filtering result: Reporting as no updates available",
				);
				// Send update-not-available instead of the error
				this.sendToRenderer("update-not-available", {
					version: app.getVersion(),
				});
			} else {
				/*
				 * Only send the error to the renderer if it shouldn't be filtered.
				 *
				 * The message is the machine's own words, cleaned of the nested
				 * `Error: ` prefixes a wrapped failure carries; the sentence a person
				 * reads is the renderer's (it classifies the same code with the same
				 * shared module), so a raw `net::ERR_*` string can no longer BE the
				 * message. Cleaning it here rather than only at the paint is what
				 * keeps the machine-voice detail on the alert readable.
				 */
				this.sendToRenderer("update-error", stripErrorPrefixes(err.message));
			}
		});

		// When update download progress changes
		on("download-progress", (progressObj) => {
			logger.info(
				"Download progress:",
				LogFileType.UPDATE_SERVICE,
				progressObj,
			);
			/*
			 * THE STALL WATCHDOG'S LIVENESS SIGNAL: every chunk resets it, so it
			 * fires on the gap between chunks rather than on the age of the
			 * download (see `resetDownloadStallWatchdog`).
			 */
			this.resetDownloadStallWatchdog();
			if (this.shouldSuppressRendererEvents()) return;
			if (
				this.mainWindow &&
				!this.mainWindow.isDestroyed() &&
				this.mainWindow.webContents &&
				!this.mainWindow.webContents.isDestroyed()
			) {
				this.mainWindow.webContents.send("update-progress", progressObj);
			}
		});

		// When the app is about to quit and install the update
		const beforeNativeQuit = () => {
			logger.info(
				"Application will quit and install update",
				LogFileType.UPDATE_SERVICE,
			);
			if (
				this.mainWindow &&
				!this.mainWindow.isDestroyed() &&
				this.mainWindow.webContents &&
				!this.mainWindow.webContents.isDestroyed()
			) {
				this.mainWindow.webContents.send("before-quit-for-update");
			}
		};
		const updaterEvents = autoUpdater as unknown as NodeJS.EventEmitter;
		updaterEvents.on("before-quit-for-update", beforeNativeQuit);
		this.removeUpdateListeners.push(() =>
			updaterEvents.removeListener("before-quit-for-update", beforeNativeQuit),
		);
	}

	/**
	 * Set up IPC handlers for update-related actions
	 */
	/**
	 * The last install that did not complete, if any.
	 *
	 * Read from disk rather than from `this.pendingInstallFailure` so it survives
	 * a dismiss: the panel that reports a failure is not the only place the user
	 * can find out what happened, which is what made Dismiss an information loss
	 * (reviews U1, D3).
	 *
	 * AND IT RETIRES ONCE THE MACHINE HAS ARRIVED, which is the other half of that
	 * promise: a record that survives a dismiss must not survive the state it
	 * describes, or "Version 0.28.2 is running" is printed to a user on 0.29.1 for
	 * ever (the operator's report, 2026-09-18 - a 0.28.3 record against a running
	 * 0.29.1). The test is read-time because the fact becomes true without this
	 * process doing anything: the installer ran, the user relaunched, and the app
	 * that comes up is the one that answers every reader.
	 */
	public lastInstallAttempt(): LastInstallAttempt | null {
		return this.retireSupersededInstallRecord();
	}

	/**
	 * The record, retired first when the version now running has reached its target.
	 *
	 * One function rather than the same test written at each site, because there are two
	 * moments the fact becomes true - the launch that reads the record, and a start-up
	 * that observes an install having succeeded or been superseded - and two spellings of
	 * one rule is how the arms drift apart. The predicate keeps a record whose versions
	 * cannot be ordered, so nothing is dropped on a guess (`installAttemptSupersededBy`).
	 */
	private retireSupersededInstallRecord(): LastInstallAttempt | null {
		const record = readLastInstallAttempt(this.markerDir());
		if (!record) return null;
		const running = app.getVersion();
		if (!installAttemptSupersededBy(record, running)) return record;
		if (clearLastInstallAttempt(this.markerDir())) {
			logger.info(
				`Retired the recorded install failure for ${record.targetVersion}: this app is running ${running}, so the target has been reached and the record describes a state the machine has left`,
				LogFileType.UPDATE_SERVICE,
			);
		}
		return null;
	}

	/**
	 * Note that a check was asked for, and let an explicit one re-offer a release
	 * whose artifact failed verification.
	 *
	 * Why the distinction exists: every refusal records its version in
	 * `failedVerificationVersions` so the 5-minute timer cannot re-offer an
	 * artifact that will fail again. That record used to apply to user-initiated
	 * checks too, which made two of the panels' own labelled remedies inert - the
	 * user freed disk space or cleared the bad download, pressed "Check for
	 * updates" as instructed, and got silence until the app restarted (reviews
	 * R3, U3). A user who asks again gets a fresh answer; the timer does not.
	 */
	private onCheckRequested(options?: { manual?: boolean }): void {
		if (!options?.manual) return;
		this.failedPrestageVersions.clear();
		if (this.failedVerificationVersions.size === 0) return;
		logger.info(
			`Explicit check requested; re-offering ${[...this.failedVerificationVersions].join(", ")} after a failed verification.`,
			LogFileType.UPDATE_SERVICE,
		);
		this.failedVerificationVersions.clear();
	}

	private isUpdateOwner(event: IpcMainInvokeEvent): boolean {
		const window = this.mainWindow;
		return Boolean(
			window &&
				!window.isDestroyed() &&
				event.sender === window.webContents &&
				event.senderFrame &&
				event.senderFrame === window.webContents.mainFrame,
		);
	}

	/**
	 * Refresh backend update discovery quietly when a desktop app update arrives
	 * or finishes downloading, so paired app+server releases surface together as
	 * one-click "Install all updates" without waiting for the 5-minute tick.
	 *
	 * Skipped during `checkForAllUpdates` (which runs `checkForBackendUpdates`
	 * sequentially right after `checkForUpdates`), during overnight/pre-stage
	 * suppression, while any update operation or backend check is active, or when
	 * a backend check completed within `BACKEND_SYNC_DEBOUNCE_MS`.
	 */
	private syncBackendCheckOnAppUpdate(): void {
		if (
			this.disposed ||
			this.quietReason ||
			!this.backendService ||
			this.shouldSuppressRendererEvents() ||
			currentUpdateOperation() !== null ||
			this.serverUpdateInFlight ||
			this.allUpdatesChecksInFlight > 0 ||
			this.backendChecksInFlight > 0 ||
			this.backendSyncCheckInFlight
		) {
			return;
		}
		const now = this.nowMs();
		if (
			this.lastBackendCheckCompletedAt !== null &&
			now - this.lastBackendCheckCompletedAt < BACKEND_SYNC_DEBOUNCE_MS
		) {
			return;
		}
		this.backendSyncCheckInFlight = true;
		void this.checkForBackendUpdates(true)
			.then((report) => {
				// Also stamp here for tests that stub `checkForBackendUpdates`; only a
				// real observation (`status !== "unavailable"`) arms the 60 s debounce
				// window so transient failures/offline states still retry on download.
				if (report && report.status !== "unavailable") {
					this.lastBackendCheckCompletedAt = this.nowMs();
				}
			})
			.catch(() => {})
			.finally(() => {
				this.backendSyncCheckInFlight = false;
			});
	}

	/**
	 * Resolve which combined-update backend route is authorized for the serving
	 * daemon, or null when combined install must fail closed.
	 *
	 * A combined promise needs both rights: to pin the exact reviewed target
	 * version and to bring the serving process onto it. That holds for Desktop's
	 * own managed environment (`app-owned`), and for a global generation
	 * `uv-tool` install (`entry-point`) whose live `/health` explicitly
	 * advertises `update_target_version: true` and exposes its console script.
	 * Older global `lop` installs omit the capability and stay fail-closed.
	 */
	private resolveCombinedBackendRoute(
		startupMode: LocalOperatorStartupMode,
		serving: ServingInstall,
		plan: {
			sourceBuild: boolean;
			canManageUpdate?: boolean;
			managedRoute?: "entry-point" | "source-build" | "windows-swap" | null;
			installPrefix?: string | null;
		},
		health?: Pick<RunningBackendReading, "updateTargetVersion">,
	): CombinedServerRoute | null {
		const backend = this.backendService;
		if (
			this.quietReason ||
			backend?.isUsingExternalBackend?.() !== false ||
			startupMode === LocalOperatorStartupMode.EXISTING_SERVER ||
			plan.sourceBuild ||
			!this.backendIsAppOwned()
		) {
			return null;
		}
		if (serving.appOwned && this.appOwnsInstall(startupMode, serving)) {
			return "app-owned";
		}
		if (
			startupMode === LocalOperatorStartupMode.GLOBAL_INSTALL &&
			plan.canManageUpdate === true &&
			plan.managedRoute === "entry-point" &&
			typeof plan.installPrefix === "string" &&
			plan.installPrefix.length > 0 &&
			health?.updateTargetVersion === true &&
			serving.prefix !== null &&
			this.servingConsoleScript(serving.prefix) !== null
		) {
			return "entry-point";
		}
		return null;
	}

	private async proveCombinedBackend(
		target: string,
		route: CombinedServerRoute = "app-owned",
	): Promise<boolean> {
		// /health's version can come from new on-disk metadata while old code
		// is still serving. Use it for liveness and the install root; require the
		// same daemon's own boot version before and after the asynchronous read.
		// On global entry-point updates, SCM_RIGHTS handoff re-anchors ownedServe
		// onto the successor so servingRecordReadings() and backendIsAppOwned()
		// prove the rolled-over process itself booted on the exact target.
		const before = this.servingRecordReadings();
		const health = await this.readRunningBackend();
		const after = this.servingRecordReadings();
		const install = this.readServingInstall(health, { exactPackage: true });
		const routeMatches =
			route === "app-owned" ? install.appOwned : !install.appOwned;
		return Boolean(
			before.instanceId &&
				before.instanceId === after.instanceId &&
				before.bootVersion === after.bootVersion &&
				after.bootVersion &&
				health.version === target &&
				routeMatches &&
				// The ordering comparator intentionally drops release suffixes. A
				// reviewed target is an identity, not a numeric ordering threshold.
				install.version === target &&
				after.bootVersion === target &&
				this.backendService &&
				!this.backendService.isUsingExternalBackend() &&
				this.backendIsAppOwned(),
		);
	}

	private async installCombinedUpdate(
		event: IpcMainInvokeEvent,
		targets: unknown,
	): Promise<CombinedUpdateResult> {
		if (
			!this.isUpdateOwner(event) ||
			!app.isPackaged ||
			this.quietReason ||
			!targets ||
			typeof targets !== "object" ||
			!("app" in targets) ||
			!("server" in targets) ||
			typeof targets.app !== "string" ||
			typeof targets.server !== "string"
		) {
			return { status: "offer_changed" };
		}
		const { app: appTarget, server: serverTarget } = targets;
		const backend = this.backendService;
		if (
			this.backgroundPrestageInFlight ||
			this.backgroundPrestageDelayTimer !== null
		) {
			await this.cancelBackgroundPrestage();
		}
		if (this.manualPrestageInFlight) {
			await this.cancelManualBackgroundPrestage();
		}
		this.discardStagedQuitApp();
		this.discardStagedManualApp();
		if (
			currentUpdateOperation() !== null ||
			this.appFeedFetchInFlight !== null ||
			this.appChecksInFlight > 0 ||
			this.appFeedAbandonedFetches.size > 0 ||
			this.serverUpdateInFlight ||
			backend?.checkIsAutoUpdating() ||
			this.livePendingInstallMarker() ||
			this.recordedUpdateStillRunning() !== null
		)
			return { status: "busy" };
		const info = this.lastUpdateInfo;
		if (
			!backend ||
			!info ||
			info.version !== appTarget ||
			this.combinedAppOfferVersion !== appTarget ||
			this.combinedServerOfferVersion !== serverTarget ||
			this.failedVerificationVersions.has(info.version) ||
			backend.isUsingExternalBackend()
		) {
			return { status: "offer_changed" };
		}
		// Enforce the exact server route that was offered; defaults to the stricter
		// "app-owned" route if a test seeded `combinedServerOfferVersion` directly.
		const offeredRoute: CombinedServerRoute =
			this.combinedServerRoute ?? "app-owned";
		const release = acquireUpdateOperation("combined");
		if (!release) return { status: "busy" };
		return runUpdateOperation(release, async (transfer) => {
			let failure: Exclude<
				CombinedUpdateResult["status"],
				"handoff" | "busy" | "offer_changed"
			> = "app_preparation_failed";
			let prepared: PreparedAppInstall | null = null;
			let handedOff = false;
			let autoUpdatingHeld = false;
			let releaseAfterQuit: (() => void) | null = null;
			let quitFired = false;
			const onQuit = () => {
				quitFired = true;
				releaseAfterQuit?.();
			};
			app.once("quit", onQuit);
			try {
				// The same hold standalone backend updates use prevents drift repair from
				// restarting between the proof and the app installer's normal cleanup.
				backend.setAutoUpdating(true);
				autoUpdatingHeld = true;
				// On macOS the updater resolves [] when auto-install-on-quit is off;
				// the verified artifact read below is the authority, not that array.
				const downloaded = await this.downloadAppUpdate();
				if (
					!Array.isArray(downloaded) ||
					this.lastUpdateInfo?.version !== appTarget ||
					this.combinedAppOfferVersion !== appTarget
				)
					return { status: failure };
				prepared = await this.prepareStrictAppInstall(info);
				if (!prepared) return { status: failure };
				if (
					!this.isUpdateOwner(event) ||
					this.lastUpdateInfo?.version !== appTarget ||
					this.combinedAppOfferVersion !== appTarget ||
					this.failedVerificationVersions.has(appTarget) ||
					this.combinedServerOfferVersion !== serverTarget ||
					(this.combinedServerRoute ?? "app-owned") !== offeredRoute
				) {
					return { status: "offer_changed" };
				}

				failure = "server_failed";
				// The existing backend path owns authorization/routing and recovery.
				// Its boolean also covers publish-without-restart; it is not proof.
				// Pass `transfer` so an entry-point updater whose process group
				// outlives a timeout can keep the combined lease fenced until exit
				// (returning false so commitAppInstall is never entered).
				if (
					!(await this.runBackendUpdate(
						serverTarget,
						true,
						transfer,
						offeredRoute,
					)) ||
					!(await this.proveCombinedBackend(serverTarget, offeredRoute))
				)
					return { status: failure };

				failure = "app_install_failed";
				const stillAuthorized = () =>
					this.isUpdateOwner(event) &&
					this.lastUpdateInfo?.version === appTarget &&
					this.combinedAppOfferVersion === appTarget &&
					!this.failedVerificationVersions.has(appTarget);
				if (!stillAuthorized()) return { status: failure };
				// Keep the stop reversible until the installer handoff succeeds. The
				// normal quit path marks the backend as closing only on an actual quit.
				// If a global entry-point server already rolled over cleanly and
				// commitAppInstall fails before stopping it, start() sees the live
				// ownedServe successor and leaves it intact; if stop(true) stopped it,
				// start() restarts cleanly from the already-updated current generation.
				try {
					handedOff = await this.commitAppInstall(prepared, {
						stillAuthorized,
					});
				} finally {
					// If the owner window closed but the app stayed alive, still restore
					// its backend. start() itself refuses once normal quit has begun.
					if (!handedOff) await backend.start({ quiet: true });
				}
				if (handedOff) {
					// A direct child and marker now own the bounded normal quit. Keep
					// the lease even if Electron is still closing windows, rather than
					// admitting a different installer to an already-committed attempt.
					releaseAfterQuit = transfer();
					if (quitFired) releaseAfterQuit();
				}
				return { status: handedOff ? "handoff" : failure };
			} catch (error) {
				logger.error(
					`Combined update stopped (${failure})`,
					LogFileType.UPDATE_SERVICE,
					error,
				);
				return { status: failure };
			} finally {
				if (!handedOff) {
					app.removeListener("quit", onQuit);
					this.updateStage = "idle";
					if (autoUpdatingHeld) backend.setAutoUpdating(false);
					// This fully staged tree belongs to this attempt only. Keep the
					// verified download for the independent desktop recovery path.
					this.discardPreparedApp(prepared?.handoff ?? null);
				}
			}
		});
	}

	private async downloadAppUpdate(cancellationToken = new CancellationToken()) {
		logger.info("Downloading update...", LogFileType.UPDATE_SERVICE);
		this.updateStage = "downloading";
		/*
		 * A REAL TOKEN, and a watchdog that cancels through it. The updater's
		 * download has no deadline of its own either, and a connection that
		 * stalls after the first bytes sits on "Downloading..." for as long as
		 * the connection does; `downloadUpdate` accepts exactly this token for
		 * exactly this. Cancelling rejects with the updater's
		 * `CancellationError` ("cancelled"), which the catch below reports -
		 * deliberately unfiltered, so the user who asked for the download is
		 * told it failed rather than answered "no updates available".
		 */
		this.armDownloadStallWatchdog(cancellationToken);
		try {
			const downloadedPaths =
				await autoUpdater.downloadUpdate(cancellationToken);
			// The paths are the updater's own answer for where the artifact
			// landed, so the verification that follows does not have to guess.
			if (
				Array.isArray(downloadedPaths) &&
				downloadedPaths.length > 0 &&
				!this.backgroundPrestageInFlight
			) {
				this.downloadedArtifactPath = downloadedPaths[0];
			}
			return downloadedPaths;
		} catch (error) {
			logger.error(
				"Error downloading update:",
				LogFileType.UPDATE_SERVICE,
				error,
			);

			// Apply the same error filtering logic here
			const shouldFilter = this.shouldFilterUpdateError(error as Error);

			if (shouldFilter) {
				logger.info(
					"Error filtering result in download-update: Reporting as no updates available",
					LogFileType.UPDATE_SERVICE,
				);
				// Return a "no update available" result instead of throwing the error
				if (
					!this.shouldSuppressRendererEvents() &&
					this.mainWindow &&
					!this.mainWindow.isDestroyed() &&
					this.mainWindow.webContents &&
					!this.mainWindow.webContents.isDestroyed()
				) {
					this.mainWindow.webContents.send("update-not-available", {
						version: app.getVersion(),
					});
				}
				// Return a minimal result to avoid breaking the promise chain
				return {
					cancellationToken: null,
				};
			}

			throw error;
		} finally {
			/*
			 * The watchdog goes with the attempt: its timer must never outlive
			 * the download it was armed for, and any settle - success, refusal
			 * or the cancel it just caused - is the end of the window it guards.
			 */
			this.clearDownloadStallWatchdog();
			this.updateStage = "idle";
		}
	}

	// A caller that will move the backend or run a stay-closed install needs a
	// verified direct handoff, never Squirrel's deferred fallback.
	private async prepareStrictAppInstall(
		info: UpdateInfo,
		intent: Exclude<AppInstallIntent, "manual"> = "manual-direct",
		options?: { signal?: AbortSignal; artifactPath?: string },
	): Promise<(PreparedAppInstall & { handoff: InstallerHandoff }) | null> {
		const prepared = await this.prepareAppInstall(info, intent, options);
		return prepared?.handoff
			? { ...prepared, handoff: prepared.handoff }
			: null;
	}

	// Prepare while the app and backend are still serving. This does not stop
	// either process or start an installer, so combined and stay-closed callers
	// can fail here before touching the server or committing a handoff.
	private async prepareAppInstall(
		info: UpdateInfo | null,
		intent: AppInstallIntent = "manual",
		options?: { signal?: AbortSignal; artifactPath?: string },
	): Promise<PreparedAppInstall | null> {
		const stayClosed = intent === "stay-closed";
		/*
		 * An unpackaged instance never starts an install, and stating it here is what
		 * makes that more than a detail: the marker below goes into the shared
		 * userData the packaged app reads, so one written here would tell the
		 * packaged app an install was in flight for a bundle nothing was installing
		 * (see `recoverPendingInstall`, which is the reader's half of this rule).
		 */
		if (!app.isPackaged) {
			logger.info(
				"Refusing to start an update install: this instance is unpackaged, so it is not the bundle an install replaces.",
				LogFileType.UPDATE_SERVICE,
			);
			return null;
		}
		logger.info(
			"Preparing to quit and install the update...",
			LogFileType.UPDATE_SERVICE,
		);

		this.updateStage = "installing";
		let block: InstallBlock | null = null;
		let handoff: InstallerHandoff | null = null;
		let verifiedPath: string | undefined = options?.artifactPath;
		/*
		 * This is the longest silent wait the person sits through (UX U5): the
		 * pre-flight runs `codesign` over the ~1 GiB installed bundle and hashes
		 * the artifact, and the staging below extracts it and probes the result -
		 * seconds of work whose only feedback used to be a disabled button. Each
		 * step is reported as it starts, on the update surface that is already on
		 * screen, so the wait has a name rather than a spinner invented for it.
		 * Stay-closed background/overnight staging keeps the renderer silent.
		 */
		if (!stayClosed) this.reportInstallProgress("verifying");
		try {
			if (stayClosed) {
				// Stay-closed already required a positively sealed incumbent. Unlike a
				// manual click it may not repair the incumbent in place, and must not
				// mutate manual verifiedArtifactPath state.
				const verified = await this.verifyStagedArtifactForInfo(info, {
					artifactPath: options?.artifactPath,
					mutateVerifiedState: false,
				});
				if (verified.ok) {
					verifiedPath = verified.artifactPath;
				} else {
					block = verified.block;
				}
			} else {
				block = await this.runInstallPreflight(info);
			}
			/*
			 * STAGING, then the stop, in that order and both before anything is
			 * recorded or any process starts: the extraction is ~6 s of `ditto` over
			 * the update zip plus ~2 s of `codesign`, and doing it while the backend is
			 * still up costs the user nothing while doing it after a quit is not
			 * possible. This helper never throws - every refusal returns null and
			 * leaves the Squirrel path below untouched - so a staging failure cannot
			 * be mistaken for a cleanup failure here.
			 */
			if (!block) {
				if (!stayClosed) this.reportInstallProgress("staging");
				if (
					intent === "manual" &&
					(this.stagedManualApp ||
						this.manualPrestageInFlight ||
						this.stagedQuitApp)
				) {
					const manualZip = this.verifiedArtifactPath;
					let reused = this.takeIntactManualStagedApp(info, manualZip);
					if (!reused && this.manualPrestageInFlight) {
						const expectedStat = manualZip
							? this.artifactStatFingerprint(manualZip)
							: null;
						const matchesInFlight =
							this.manualPrestageInFlight.version === (info?.version ?? null) &&
							this.manualPrestageInFlight.artifactPath === manualZip &&
							expectedStat !== null &&
							this.manualPrestageInFlight.artifactStatKey === expectedStat;
						if (matchesInFlight) {
							logger.info(
								`Joining in-flight background pre-stage for version ${info?.version ?? "unknown"}.`,
								LogFileType.UPDATE_SERVICE,
							);
							await this.manualPrestageInFlight.promise;
							reused = this.takeIntactManualStagedApp(info, manualZip);
						} else {
							await this.cancelManualBackgroundPrestage();
						}
					}
					if (!reused && this.stagedQuitApp) {
						reused = this.adoptStagedQuitAppForManual(info, manualZip);
					}
					if (reused) {
						logger.info(
							`Reusing pre-staged manual update bundle at ${reused.stagingRoot}.`,
							LogFileType.UPDATE_SERVICE,
						);
						handoff = reused;
					}
				}
				if (!handoff) {
					const staged = await this.stageInstallerHandoff(info, intent, {
						signal: options?.signal,
						zipPath: stayClosed ? verifiedPath : undefined,
					});
					if (staged.kind === "staged") handoff = staged.handoff;
					if (staged.kind === "blocked") block = staged.block;
				}
			}
		} catch (error) {
			this.updateStage = "idle";
			logger.error(
				"Update preparation failed",
				LogFileType.UPDATE_SERVICE,
				error,
			);
			return null;
		}
		if (block) {
			this.updateStage = "idle";
			if (stayClosed) {
				logger.info(
					`Stay-closed app staging refused (${block.code}): ${block.detail}`,
					LogFileType.UPDATE_SERVICE,
				);
			} else {
				this.sendInstallBlock(block, info?.version);
			}
			return null;
		}
		if (!handoff && intent !== "manual") {
			this.updateStage = "idle";
			return null;
		}
		return {
			targetVersion: info?.version ?? app.getVersion(),
			handoff,
			intent,
			...(verifiedPath && { artifactPath: verifiedPath }),
		};
	}

	private commitStayClosedAppHandoff(
		prepared: PreparedAppInstall & {
			handoff: InstallerHandoff;
			intent: "stay-closed";
			artifactPath?: string;
		},
		options: { callAppQuit: boolean; releaseLease?: () => void },
	): boolean {
		if (
			prepared.intent !== "stay-closed" ||
			!prepared.handoff ||
			!this.noOvernightInstallMarker()
		) {
			options.releaseLease?.();
			return false;
		}
		const installerPid = this.startInstaller(prepared.handoff, true);
		if (installerPid == null) {
			options.releaseLease?.();
			return false;
		}
		const activeLocale = currentLocaleState();
		const markerLanguage =
			activeLocale.source === "backend" && isLanguageTag(activeLocale.locale)
				? { language: activeLocale.locale }
				: {};
		let marker: PendingInstallMarker;
		try {
			marker = writePendingInstallMarker(this.markerDir(), {
				targetVersion: prepared.targetVersion,
				artifactPath:
					prepared.artifactPath ??
					this.downloadedArtifactPath ??
					this.downloadHelper()?.file ??
					"unknown",
				startedAt: new Date().toISOString(),
				watchdogPid: null,
				installerPid,
				stayClosed: true,
				...markerLanguage,
			});
		} catch (error) {
			this.abortInstaller(installerPid);
			this.updateStage = "idle";
			options.releaseLease?.();
			logger.error(
				`Stay-closed installer handoff aborted because pending marker could not be written: ${String(error)}`,
				LogFileType.UPDATE_SERVICE,
			);
			return false;
		}
		logger.info(
			`Pending stay-closed install marker written for version ${marker.targetVersion} (watchdog pid none, installer pid ${installerPid}).`,
			LogFileType.UPDATE_SERVICE,
		);
		const backendHeld = this.backendService?.checkIsAutoUpdating?.() === true;
		this.backendService?.setAutoUpdating(true);
		// Set before Electron synchronously enters before-quit (or returns from
		// will-quit): any quit-terminal reopen must stand down while stay-closed owns it.
		this.overnightStayClosed = true;
		if (!options.callAppQuit) {
			// Explicit Quit is already at the clean will-quit exit terminal; do not
			// call app.quit() again, and keep the "overnight" lease until exit.
			return true;
		}
		try {
			app.quit();
			return true;
		} catch (error) {
			this.overnightStayClosed = false;
			this.abortInstaller(installerPid);
			clearPendingInstallMarker(this.markerDir());
			this.updateStage = "idle";
			if (!backendHeld) this.backendService?.setAutoUpdating(false);
			options.releaseLease?.();
			logger.error(
				`Stay-closed installer handoff aborted because app.quit() threw: ${String(error)}`,
				LogFileType.UPDATE_SERVICE,
			);
			return false;
		}
	}

	private async commitAppInstall(
		prepared: PreparedAppInstall,
		options: {
			stillAuthorized?: () => boolean;
			hold?: TransferUpdateOperation;
		} = {},
	): Promise<boolean> {
		// Stay-closed handoffs must use commitStayClosedAppHandoff and may never
		// reach startNativeFallback or launchWatchdog.
		if (prepared.intent === "stay-closed") return false;
		const { targetVersion, handoff } = prepared;
		const { stillAuthorized, hold } = options;
		try {
			// The native updater does not await Electron's async quit listeners.
			// Cleanup must precede even the watchdog/marker handoff effects.
			// Standalone "Install now" passes `restoreClosingOnFailure: true` so a
			// refused stop does not leave `isAppClosing = true` wedging the still-open
			// app out of `start()`, health checks, and recovery.
			await this.backendService?.stop(
				stillAuthorized !== undefined,
				stillAuthorized === undefined
					? { restoreClosingOnFailure: true }
					: undefined,
			);
			if (stillAuthorized && !stillAuthorized()) return false;
		} catch (error) {
			this.updateStage = "idle";
			logger.error(
				"Update handoff refused: owned backend cleanup failed",
				LogFileType.UPDATE_SERVICE,
				error,
			);
			return false;
		}

		// Written before the quit, because after it there is nothing left of
		// this process to record that an install was in flight. The target is
		// decided once: the marker records it and the watchdog's on-disk swap
		// check compares against it, and two computations of one fact are two
		// chances to disagree (review R11). The one place the two must differ is
		// a fallback: the watchdog never gets a target that is already installed,
		// because such a target reads as "the swap landed" before the install has
		// started (review R15, see `watchdogSwapTarget`).
		/*
		 * WHO STARTS THE INSTALLER, and why it is not `quitAndInstall` any more.
		 *
		 * Squirrel's path fetches the zip back from this app, unzips it, writes the
		 * state plist and SUBMITS ShipIt as a launchd job - and the job's scheduling
		 * class is what makes Apple's own validation over a 394 MB bundle cost
		 * minutes instead of seconds (0.25-3.85 s from an ordinary process, 33.3 s
		 * as a launchd job, 331-777 s under `taskpolicy -b`; a real install spent
		 * 4 min 26.6 s inside it at 4.3% CPU). When the staging above succeeded,
		 * the app starts ShipIt itself instead: the same installer, the same
		 * validation, the same swap, in this process's own scheduling context.
		 *
		 * The spawn comes BEFORE the watchdog and the marker, and that order is
		 * load-bearing in both directions: the watchdog's script has to be told the
		 * installer's pid (it is the signal that install is visible by, since it has
		 * no job), and the marker has to record the same pid or recovery would read
		 * a live install as a failure. `handoff` without a pid is the spawn failing,
		 * and that falls back exactly like a staging refusal does.
		 */
		if (handoff) this.reportInstallProgress("starting");
		const installerPid = handoff ? this.startInstaller(handoff) : null;
		// Combined already moved the server by this point. Never accept the
		// void/deferred native fallback here: the caller restores the serving
		// backend and releases its hold. No marker or watchdog has been written.
		if (stillAuthorized && installerPid == null) return false;
		let watchdogPid: number | null = null;
		const abortHandoff = () => {
			if (installerPid != null) this.abortInstaller(installerPid);
			// This is the watchdog started for this attempt, never an adopted PID.
			if (watchdogPid != null) {
				try {
					process.kill(watchdogPid, "SIGTERM");
				} catch {
					/* already gone */
				}
			}
			this.updateStage = "idle";
			// If `stop(false)` succeeded before this abort kept the app open, clear
			// `isAppClosing` so the running app can recover instead of staying wedged.
			if (!stillAuthorized) this.backendService?.cancelClosing?.();
		};
		let marker: PendingInstallMarker;
		try {
			watchdogPid = this.launchWatchdog(targetVersion, installerPid);
			/*
			 * The locale the NEXT process needs for its pre-window notices. The
			 * store's own source is the gate: only a tag the BACKEND resolved is
			 * recorded, never a device guess and never a manual pin - the marker
			 * must not become a second preference. Absent when the backend has not
			 * answered yet, which is the honest state and the same shape an older
			 * version wrote.
			 */
			const activeLocale = currentLocaleState();
			const markerLanguage =
				activeLocale.source === "backend" && isLanguageTag(activeLocale.locale)
					? { language: activeLocale.locale }
					: {};
			marker = writePendingInstallMarker(this.markerDir(), {
				targetVersion,
				artifactPath:
					this.downloadedArtifactPath ??
					this.downloadHelper()?.file ??
					"unknown",
				startedAt: new Date().toISOString(),
				watchdogPid,
				installerPid,
				...markerLanguage,
			});
		} catch (error) {
			/*
			 * The one step whose failure undoes the spawn. The marker is the only
			 * record that an install was attempted and the only thing recovery can
			 * read afterwards, so a spawner started for a marker that was never
			 * written would wait for a quit this process is not making, invisibly and
			 * forever. Killing it leaves this handler exactly as it was before the
			 * change: the error reaches the renderer and nothing is half-started.
			 */
			abortHandoff();
			throw error;
		}
		logger.info(
			`Pending install marker written for version ${marker.targetVersion} (watchdog pid ${watchdogPid ?? "none"}, ${installerPid != null ? `installer pid ${installerPid}` : "Squirrel's own installer"}).`,
			LogFileType.UPDATE_SERVICE,
		);

		const backendHeld = this.backendService?.checkIsAutoUpdating?.() === true;
		this.backendService?.setAutoUpdating(true);
		if (installerPid != null) {
			/*
			 * `app.quit()`, deliberately NOT `quitAndInstall`. Two reasons, and the
			 * second is the one that would be a bug if it were missed: the installer
			 * is already running and waiting for THIS process to go, and
			 * `quitAndInstall` would additionally have Squirrel fetch and unzip the
			 * same update into its own cache and submit a second, launchd Job - two
			 * installers for one update, racing over one bundle. Nothing about
			 * electron-updater holds an `app.quit()` back: `autoInstallOnAppQuit` is
			 * false (see the constructor), which is the flag MacUpdater checks before
			 * triggering Squirrel on a quit, so quitting is quitting.
			 */
			try {
				app.quit();
				return true;
			} catch (error) {
				// A synchronous refusal is still ours. Without recovery this marker would
				// hold the next launch for a spawner that never got a real quit.
				abortHandoff();
				clearPendingInstallMarker(this.markerDir());
				if (!backendHeld) this.backendService?.setAutoUpdating(false);
				throw error;
			}
		}
		if (process.platform === "darwin" && hold) {
			this.startNativeFallback(marker, hold(), backendHeld);
		} else {
			autoUpdater.quitAndInstall(false, true);
		}
		return true;
	}

	/**
	 * electron-updater's MacUpdater exposes two different download events. Its
	 * JS event means the proxy can *serve* the ZIP; only Electron's native event
	 * means Squirrel has fetched it. With autoInstallOnAppQuit off, start the
	 * same native check MacUpdater would start, then let MacUpdater do the quit
	 * and close its proxy once its own native listener has recorded the download.
	 * We own the fetch callback so an error can retire it before another attempt;
	 * MacUpdater.quitAndInstall otherwise leaves a persistent callback behind.
	 */
	private startNativeFallback(
		marker: PendingInstallMarker,
		release: () => void,
		backendHeld: boolean,
	): void {
		const native = electron.autoUpdater;
		const handoff: NonNullable<typeof nativeFallback> = {
			marker,
			downloaded: false,
			quit: "idle",
		};
		nativeFallback = handoff;
		let finished = false;
		const finish = (quitting: boolean) => {
			if (finished) return;
			finished = true;
			native.removeListener("update-downloaded", onDownloaded);
			native.removeListener("update-not-available", onUnavailable);
			native.removeListener("error", onError);
			app.removeListener("quit", onQuit);
			nativeFallback = null;
			this.updateStage = "idle";
			try {
				if (!quitting) {
					if (!backendHeld) this.backendService?.setAutoUpdating(false);
					this.backendService?.cancelClosing?.();
				}
			} finally {
				release();
			}
		};
		const onError = () => {
			// Before the ordinary quit starts, a native terminal cancels the handoff.
			// Once teardown actually begins, only final app quit may release it.
			if (handoff.quit !== "started") finish(false);
		};
		const onUnavailable = () => {
			if (finished || handoff.downloaded) return;
			logger.warn(
				"Squirrel found no update in the configured local feed",
				LogFileType.UPDATE_SERVICE,
			);
			try {
				autoUpdater.emit(
					"error",
					new Error(
						t("ui.common.updates.update_notification.failure_cause_refused"),
					),
				);
			} finally {
				finish(false);
			}
		};
		const onQuit = () => finish(true);
		const onDownloaded = () => {
			if (finished || handoff.downloaded) return;
			handoff.downloaded = true;
			try {
				autoUpdater.quitAndInstall(false, true);
			} catch (error) {
				try {
					autoUpdater.emit(
						"error",
						error instanceof Error ? error : new Error(String(error)),
					);
				} finally {
					finish(false);
				}
			}
		};
		try {
			// Neither native download-complete nor before-quit-for-update means
			// this process is gone: Electron may still be closing its windows.
			native.on("update-downloaded", onDownloaded);
			native.on("update-not-available", onUnavailable);
			native.on("error", onError);
			app.once("quit", onQuit);
			if (!native.getFeedURL()) {
				// With no native feed configured there is no Squirrel command to
				// emit a terminal event. Let the existing IPC catch report it.
				logger.warn(
					"No local feed is configured for the Squirrel fallback",
					LogFileType.UPDATE_SERVICE,
				);
				throw new Error(
					t("ui.common.updates.update_notification.failure_cause_refused"),
				);
			}
			native.checkForUpdates();
		} catch (error) {
			finish(false);
			throw error;
		}
	}

	/**
	 * Native quit may stall while closing a window (e.g. the macOS mini view
	 * hides instead of closing). An ordinary app.quit runs the teardown that
	 * removes that veto. This is an exit only, not another installer handoff:
	 * the exact native attempt must still hold the app lease and be live.
	 */
	private quitForPreparedNativeInstall(): boolean {
		const handoff = nativeFallback;
		if (!handoff?.downloaded) return false;
		const liveMarker = () => {
			if (nativeFallback !== handoff || currentUpdateOperation() !== "app")
				return null;
			const marker = readPendingInstallMarker(this.markerDir());
			if (!marker || !sameInstallAttempt(marker, handoff.marker)) return null;
			const liveness = this.installLiveness(marker);
			return liveness.jobState === "running" &&
				isInstallInFlight({ marker, ...liveness })
				? marker
				: null;
		};
		const marker = liveMarker();
		if (!marker) return false;
		if (handoff.quit !== "idle") return true;
		if (!this.inFlightQuitWatchdogEnsured)
			this.ensureWatchdogAfterInFlightQuit(marker);
		handoff.quit = "scheduled";
		setImmediate(() => {
			// A native terminal event may release the token before this deferred
			// quit runs. Do not quit on behalf of a replacement owner or marker.
			if (!liveMarker()) {
				handoff.quit = "idle";
				return;
			}
			handoff.quit = "started";
			logger.info(
				"Quitting so the in-flight native update install can finish.",
				LogFileType.UPDATE_SERVICE,
			);
			app.quit(); // Only the final quit event releases the native lease.
		});
		return true;
	}

	/** Reject busy IPCs once; the existing renderer catches own the message. */
	private appUpdateBusy(): never {
		throw new Error(
			t("ui.common.updates.update_notification.failure_remedy_lock"),
		);
	}

	private registerStandaloneAppOperation(
		channel: "download-update" | "quit-and-install",
		run: (transfer: TransferUpdateOperation) => Promise<unknown>,
		onComplete?: (result: unknown) => void,
	): void {
		ipcMain.handle(channel, async () => {
			if (
				channel === "quit-and-install" &&
				this.backgroundPrestageInFlight &&
				this.backgroundPrestagePromise &&
				this.backgroundPrestageTargetVersion !== null &&
				this.backgroundPrestageTargetVersion === this.lastUpdateInfo?.version
			) {
				// Join the in-flight stay-closed extraction for this exact version so
				// clicking "Install now" adopts it instead of aborting and re-running ditto.
				try {
					await this.backgroundPrestagePromise;
				} catch {
					// Pre-stage logs its own errors and releases its lease in finally.
				}
			} else if (
				this.backgroundPrestageInFlight ||
				this.backgroundPrestageDelayTimer !== null
			) {
				await this.cancelBackgroundPrestage();
			}
			if (channel === "download-update") {
				if (this.manualPrestageInFlight) {
					await this.cancelManualBackgroundPrestage();
				}
				this.discardStagedManualApp();
			}
			if (
				channel === "quit-and-install" &&
				this.stagedQuitApp &&
				this.stagedQuitApp.targetVersion !== this.lastUpdateInfo?.version
			) {
				this.discardStagedQuitApp();
			}
			const release = acquireUpdateOperation("app");
			if (!release) return this.appUpdateBusy();
			const result = await runUpdateOperation(release, async (transfer) => {
				// A signed installer or ShipIt can outlive the process lease. A record
				// alone is not a hold: require the installer's own live process/job.
				if (
					this.livePendingInstallMarker() ||
					this.recordedUpdateStillRunning() !== null
				) {
					return this.appUpdateBusy();
				}
				return run(transfer);
			});
			onComplete?.(result);
			return result;
		});
	}
	public setupIpcHandlers(): void {
		// Check for UI updates
		ipcMain.handle(
			"check-for-updates",
			async (_event, options?: { manual?: boolean }) => {
				if (this.overnightInFlight) return null;
				if (
					options?.manual &&
					(this.backgroundPrestageInFlight ||
						this.backgroundPrestageDelayTimer !== null)
				) {
					await this.cancelBackgroundPrestage();
				}
				// S3: the renderer's mount check is app-initiated (no `manual`); a
				// quiet (rig) launch answers it with the same `null` a skipped feed
				// check returns, so no update card can enter an evidence frame.
				if (this.quietReason && options?.manual !== true) {
					logger.info(
						`Skipped the app-initiated UI update check: ${this.quietReason}`,
						LogFileType.UPDATE_SERVICE,
					);
					return null;
				}
				logger.info("Checking for UI updates...", LogFileType.UPDATE_SERVICE);
				this.onCheckRequested(options);
				/*
				 * WHO ASKED decides whether a failure of this check may be reported; see
				 * `checkForUpdates`'s `reportFailure`. The renderer's mount check is the
				 * app's own startup check and says nothing here, while every button that
				 * proceeds an explicit check sends `manual: true`.
				 */
				const reportFailure = options?.manual === true;
				try {
					/*
					 * The same fetch with the same retries as the scheduled check
					 * (`runAppFeedCheck`): a Wi-Fi roam that lands mid-click is the same
					 * transient failure, and the person who pressed the button is the one
					 * least served by being told their network is down.
					 */
					return await this.runAppFeedCheck(() =>
						autoUpdater.checkForUpdates(),
					);
				} catch (error) {
					logger.error(
						"Error checking for UI updates:",
						LogFileType.UPDATE_SERVICE,
						// The failure is logged here whatever the caller is, because the log
						// is where an app-initiated check's failure belongs once it is not
						// reported.
						error,
					);

					// Apply the same error filtering logic here as in the autoUpdater error event
					const shouldFilter = this.shouldFilterUpdateError(error as Error);

					if (shouldFilter) {
						logger.info(
							"Error filtering result in IPC handler: Reporting as no updates available",
							LogFileType.UPDATE_SERVICE,
						);
						// Return a "no update available" result instead of throwing the error
						return {
							updateInfo: {
								version: app.getVersion(),
							},
							versionInfo: {
								version: app.getVersion(),
							},
							cancellationToken: null,
						};
					}

					/*
					 * AN APP-INITIATED CHECK RESOLVES RATHER THAN REJECTING. Rejecting was how
					 * this failure reached the renderer, and the renderer painted it - the
					 * mount check's `Error checking for updates: Error invoking remote method
					 * 'check-for-updates': Error: net::ERR_...` was the second of the two
					 * producers of the operator's alert, on a check nobody asked for (QA
					 * round 1, Q1). `null` is the shape the updater itself uses for "this
					 * check did not produce a result" and the verdict already reads it as
					 * `unavailable`, so the silence costs no information.
					 */
					if (!reportFailure) {
						logger.info(
							"An app-initiated check could not read the update feed; the failure is logged and not shown (only a check the user asked for is reported).",
							LogFileType.UPDATE_SERVICE,
						);
						return null;
					}

					/*
					 * THE RULE AT THE RETHROW SITE: this rejection carries the MACHINE's own
					 * string, so a consumer that paints it must map it first - the shared
					 * classifier plus `updateErrorCopy` on the renderer side produce the
					 * sentence and the subordinate code line, and painting the rejection raw
					 * is how `net::ERR_INTERNET_DISCONNECTED` became a message a person read.
					 * Every consumer in this tree goes through that path; a new one must too.
					 */
					throw error;
				}
			},
		);

		// Check for backend updates
		ipcMain.handle("check-for-backend-updates", async () => {
			logger.info(
				"Checking for backend updates...",
				LogFileType.UPDATE_SERVICE,
			);
			try {
				// The channel's status is the verdict's business; this handler's
				// contract is the panel's input, so only the offer crosses it.
				const { info } = await this.checkForBackendUpdates();
				return info;
			} catch (error) {
				logger.error(
					"Error checking for backend updates:",
					LogFileType.UPDATE_SERVICE,
					error,
				);
				throw error;
			}
		});

		// Check for all updates (UI and backend)
		ipcMain.handle(
			"check-for-all-updates",
			async (_event, options?: { manual?: boolean; silent?: boolean }) => {
				if (this.overnightInFlight)
					return updateCheckVerdict({
						app: "unavailable",
						server: "unavailable",
					});
				if (
					options?.manual &&
					(this.backgroundPrestageInFlight ||
						this.backgroundPrestageDelayTimer !== null)
				) {
					await this.cancelBackgroundPrestage();
				}
				logger.info(
					"Checking for all updates (UI and backend)...",
					LogFileType.UPDATE_SERVICE,
				);
				this.onCheckRequested(options);
				/*
				 * `silent` is its OWN flag, not the absence of `manual`.
				 *
				 * The two answer different questions. `manual` is the renderer's - it
				 * lets a by-hand check re-offer a release whose artifact failed
				 * verification, and it travels on to the server offer - while `silent`
				 * decides whether this check emits the per-channel `*-not-available`
				 * events, which `update-notification.tsx` clears stale state on and
				 * which gate the npx registry read.
				 *
				 * `!options?.manual` made the suppression rule a side effect of a flag
				 * that exists for a different reason, so a caller that set `manual` for
				 * the re-offer rule while saying nothing about notifications would
				 * acquire it invisibly. Reading it explicitly also keeps this handler's
				 * own history: it used to drop `options` entirely and run every check
				 * non-silent, so a caller that sends no `silent` still gets the events.
				 */
				const silent = options?.silent === true;
				try {
					/*
					 * The same `who asked` fact as `check-for-updates`: a check the user
					 * pressed a button for reports its own failures, and any other caller -
					 * the launch check, the schedule, the wake - reports nothing.
					 */
					return await this.checkForAllUpdates(
						silent,
						options?.manual === true,
					);
				} catch (error) {
					logger.error(
						"Error checking for all updates:",
						LogFileType.UPDATE_SERVICE,
						error,
					);
					/*
					 * ALWAYS a verdict, including here, so the renderer's read of what
					 * this check earned is total. The branch is total and the rejection
					 * that used to sit on it is gone: neither channel's check rethrows
					 * its own failure - each reports it through its own
					 * `update-error`/`backend-update-error` event and resolves an
					 * `unavailable` status - so the old filter-then-throw was dead in
					 * practice, and removing it loses no report. Throwing would only
					 * have moved the answer to "what did this check find out?" out of
					 * the verdict and into an exception; a rejected invoke is still
					 * reported by the button's own catch.
					 */
					return updateCheckVerdict({
						app: "unavailable",
						server: "unavailable",
					});
				}
			},
		);

		// The last failed install, for Settings -> App updates.
		ipcMain.handle("get-last-install-attempt", () => this.lastInstallAttempt());

		ipcMain.handle("install-combined-update", (event, targets: unknown) =>
			this.installCombinedUpdate(event, targets),
		);

		// Update backend
		ipcMain.handle(
			"update-backend",
			async (_event, targetVersion?: unknown) => {
				logger.info("Updating backend...", LogFileType.UPDATE_SERVICE);
				try {
					return await this.updateBackend(
						typeof targetVersion === "string" ? targetVersion : undefined,
					);
				} catch (error) {
					logger.error(
						"Error updating backend:",
						LogFileType.UPDATE_SERVICE,
						error,
					);
					throw error;
				}
			},
		);

		ipcMain.handle(
			"overnight-update-preference",
			async (event, value?: unknown) => {
				if (
					event.sender !== this.mainWindow?.webContents ||
					!this.canScheduleOvernight()
				)
					return null;
				if (value !== undefined) {
					if (!writeOvernightUpdatePreference(app.getPath("userData"), value))
						throw new Error("Could not persist automatic update preference");
					if (value === false) {
						await this.cancelBackgroundPrestage();
						this.discardStagedQuitApp();
					}
				}
				return this.automaticPreference();
			},
		);

		this.registerStandaloneAppOperation(
			"download-update",
			() => this.downloadAppUpdate(),
			() => {
				if (
					this.lastUpdateInfo &&
					this.verifiedArtifactPath &&
					!this.failedVerificationVersions.has(this.lastUpdateInfo.version)
				) {
					this.prestageDownloadedUpdate(this.lastUpdateInfo);
					// `update-downloaded` fires while the "app" download lease is still
					// held; run the debounced backend sync here once the lease releases.
					this.syncBackendCheckOnAppUpdate();
				}
			},
		);

		// The lease spans pre-flight, backend cleanup and the installer handoff.
		this.registerStandaloneAppOperation("quit-and-install", async (hold) => {
			const prepared = await this.prepareAppInstall(this.lastUpdateInfo);
			return prepared ? await this.commitAppInstall(prepared, { hold }) : false;
		});

		/*
		 * "Move to Applications" on the disk-image refusal panel. The decision to
		 * move is re-derived here rather than trusted from the renderer, so a stale
		 * panel can never move (or relaunch) a copy that is not on the image. See
		 * `moveToApplications` for why Electron's mover is safe for this sealed
		 * bundle and why every conflict declines instead of replacing a newer copy.
		 */
		ipcMain.handle("move-to-applications", () => {
			const result = moveToApplications({
				onDiskImage: this.runningFromDiskImage() !== null,
				move: (options) => app.moveToApplicationsFolder(options),
			});
			if (result.ok) {
				logger.info(
					"Moved the app from the installer disk image to Applications; relaunching from the copy.",
					LogFileType.UPDATE_SERVICE,
				);
			} else {
				logger.warn(
					`Move to Applications declined (${result.reason}): ${result.detail}`,
					LogFileType.UPDATE_SERVICE,
				);
			}
			return result;
		});

		/**
		 * Quit so an install that is ALREADY running can finish.
		 *
		 * What the panel for an in-flight install offers, and deliberately not
		 * `quit-and-install`: the marker is already written, the install's job is
		 * loaded and its watchdog is running, so re-entering the pre-flight would
		 * verify the seal of a bundle Squirrel is halfway through replacing and then
		 * write a second marker over the first. All this needs to do is get the app
		 * out of the way of Squirrel's last validation, which asks whether any
		 * instance of the target app is running before it swaps.
		 */
		ipcMain.handle("quit-for-update-install", () => {
			if (currentUpdateOperation() === "overnight") return false;
			const release = acquireUpdateOperation("app");
			if (!release) {
				if (this.quitForPreparedNativeInstall()) return true;
				return this.appUpdateBusy();
			}
			// Keep the lease through the deferred quit, not just the IPC reply.
			let quitScheduled = false;
			try {
				const marker = readPendingInstallMarker(this.markerDir());
				logger.info(
					"Quitting so the in-flight update install can finish.",
					LogFileType.UPDATE_SERVICE,
				);
				/*
				 * Recorded the way `quitForInFlightInstall` records it, and before the
				 * ensure rather than after: this handler IS the decision, and this app's
				 * quit runs the other one again on the way out (`before-quit` asks the
				 * same question). Without the flag the second answer finds
				 * `inFlightQuitWatchdogEnsured` false, decides again and ensures again -
				 * two decisions and two watchdogs for one quit, where the window-close
				 * gesture has always been one (UX U8). The flag is what makes "one
				 * decision per quit" a property of the service rather than of which
				 * gesture reached it. Stay-closed installs never acquire a watchdog.
				 */
				if (marker && !marker.stayClosed && !this.inFlightQuitWatchdogEnsured) {
					this.inFlightQuitWatchdogEnsured = true;
					this.ensureWatchdogAfterInFlightQuit(marker);
				}
				// Deferred so the reply reaches the renderer first: the button that
				// asked for this reports a failure if the app quits mid-request, and
				// the quit it asked for is happening either way.
				setImmediate(() => {
					try {
						app.quit();
					} finally {
						release();
					}
				});
				quitScheduled = true;
				return true;
			} finally {
				if (!quitScheduled) release();
			}
		});
	}

	/**
	 * Check for updates
	 * @param silent - Whether to show a notification if no update is available
	 * @returns What THIS channel found out, which is half of a whole check's
	 *   answer and never an answer of its own: "nothing newer here" says nothing
	 *   about the other channel, and a channel that could not reach an answer
	 *   says it with `unavailable` rather than by omission. `checkForAllUpdates`
	 *   is what turns the pair into the one sentence a user reads.
	 */
	public async checkForUpdates(
		silent = false,
		/*
		 * WHETHER A FAILURE HERE MAY REACH THE USER, which is not the same question as
		 * `silent` - and that is the point.
		 *
		 * The operator's rule of 2026-09-16: "if updates can't be checked then that
		 * should be an error that only pops up if clicking the button to check for
		 * updates". So the fact that decides reporting is WHO ASKED, not which events
		 * the check emits: `silent` is about the per-channel `*-not-available` events,
		 * which clear stale state in the renderer and gate the npx registry read, and
		 * an APP-INITIATED check - the five-minute tick, the launch check, the
		 * wake-armed one - can report nothing while still emitting those exactly as it
		 * does today. Making one flag do both jobs would have silenced the stale-state
		 * clearing to buy the silence we actually want.
		 *
		 * The default keeps every existing caller's behaviour (`!silent` is what the
		 * gate was), and the IPC handlers pass the renderer's own `manual` fact in.
		 */
		reportFailure = !silent,
		owner?: "overnight",
	): Promise<UpdateChannelStatus> {
		if (
			reportFailure &&
			owner !== "overnight" &&
			(this.backgroundPrestageInFlight ||
				this.backgroundPrestageDelayTimer !== null)
		) {
			await this.cancelBackgroundPrestage();
		}
		logger.info(
			`Checking for updates... (silent mode: ${silent})`,
			LogFileType.UPDATE_SERVICE,
		);

		try {
			// Handle dev mode case
			if (this.isDevMode) {
				logger.info(
					"Skip checkForUpdates because application is not packed and dev update config is not forced",
					LogFileType.UPDATE_SERVICE,
				);

				if (
					!silent &&
					this.mainWindow &&
					!this.mainWindow.isDestroyed() &&
					this.mainWindow.webContents &&
					!this.mainWindow.webContents.isDestroyed()
				) {
					this.mainWindow.webContents.send(
						"update-dev-mode",
						t("ui.updates.status.dev_mode.app"),
					);
				}
				// Development mode does not find out nothing: it does not find out
				// anything, which is the difference that keeps an affirmation off
				// a check that never ran.
				return "unavailable";
			}

			// Handle npx installation case
			if (this.isNpxInstall) {
				logger.info(
					"Application was installed via npx. Checking npm registry for updates...",
					LogFileType.UPDATE_SERVICE,
				);

				let status: UpdateChannelStatus = "unavailable";

				if (!silent) {
					// Check npm registry for the latest version
					const currentVersion = app.getVersion();
					const latestVersion = await this.getLatestNpmVersion();

					/*
					 * Both readings, before either is compared (QA round 1, Q2).
					 *
					 * `isNewerVersion` coerces non-numeric parts to `NaN` and every
					 * comparison against `NaN` is false, so a malformed pair reads as
					 * "nothing newer" and would earn the whole check's affirmation. An
					 * unreadable registry answer or an unreadable running version is
					 * "we could not find out", which is `unavailable` - the same answer
					 * an empty registry read already gets. This is also the answer for
					 * an offer: a version that cannot be read is not one to tell the
					 * user to move to.
					 */
					if (
						!isReadableVersion(currentVersion) ||
						!isReadableVersion(latestVersion)
					) {
						logger.warn(
							`Unreadable version reading for the npx install (running: ${currentVersion}, latest: ${latestVersion}); reporting the channel as unavailable rather than comparing them.`,
							LogFileType.UPDATE_SERVICE,
						);
						return "unavailable";
					}

					if (
						latestVersion &&
						this.isNewerVersion(latestVersion, currentVersion)
					) {
						logger.info(
							`Newer version available: ${latestVersion} (current: ${currentVersion})`,
							LogFileType.UPDATE_SERVICE,
						);

						if (
							this.mainWindow &&
							!this.mainWindow.isDestroyed() &&
							this.mainWindow.webContents &&
							!this.mainWindow.webContents.isDestroyed()
						) {
							this.mainWindow.webContents.send("update-npx-available", {
								currentVersion,
								latestVersion,
								updateCommand: "npx local-operator-ui@latest",
							});
						}
						status = "available";
					} else {
						logger.info(
							`No newer version available. Current: ${currentVersion}, Latest: ${latestVersion || "unknown"}`,
							LogFileType.UPDATE_SERVICE,
						);

						if (
							this.mainWindow &&
							!this.mainWindow.isDestroyed() &&
							this.mainWindow.webContents &&
							!this.mainWindow.webContents.isDestroyed()
						) {
							this.mainWindow.webContents.send("update-not-available", {
								version: currentVersion,
							});
						}
						// The event stays where it is - the renderer clears a stale
						// offer on it - but only a registry that ANSWERED has said
						// there is nothing newer: a read that came back empty is the
						// absence of a reading, and calling it "current" would let a
						// failed fetch earn the whole check's affirmation.
						status = latestVersion ? "current" : "unavailable";
					}
				}
				return status;
			}

			// Regular update flow for packaged app
			// Set silent mode for the autoUpdater
			autoUpdater.autoDownload = false;

			// Configure the autoUpdater to handle silent mode
			/*
			 * Every listener, not the first one: `removeAllListeners` takes off all
			 * of them, so restoring `listeners(...)[0]` alone would drop any second
			 * subscriber for the rest of the session.
			 */
			const originalNotAvailableHandlers = autoUpdater.listeners(
				"update-not-available",
			);

			if (silent) {
				// Temporarily remove the update-not-available handler to prevent notifications
				autoUpdater.removeAllListeners("update-not-available");
				autoUpdater.once("update-not-available", (info) => {
					logger.info(
						"No update available (silent mode):",
						LogFileType.UPDATE_SERVICE,
						info,
					);
					// Don't send notification to renderer in silent mode
				});
			}

			// Check for updates.
			//
			// The channel's status comes from what the CHECK resolved to, never from
			// which events it happened to emit: electron-updater resolves a
			// `UpdateCheckResult` in both cases (`isUpdateAvailable` false after it
			// emits `update-not-available`), and this service's own filtered-error
			// path emits that same `update-not-available` for a check that found out
			// nothing at all - so the event cannot tell "nothing newer" from "no
			// answer", which is exactly how the renderer came to show "You are up to
			// date" beside a server offer. A `null` result is the updater declining
			// to run at all (`isUpdaterActive()` false), which is a refusal to find
			// out rather than an answer.
			/*
			 * The swap is undone in a `finally`, and UNCONDITIONALLY while `silent`.
			 *
			 * `checkForUpdates()` rejects on a failed feed fetch, and a restore
			 * placed after the `await` never ran on that path: the service's own
			 * `update-not-available` forwarder (`setupUpdateEvents`) stayed removed
			 * for the rest of the session, with the silent no-op listener left
			 * behind to swallow the next genuine not-available event. Restoring
			 * outside the `if (original...)` guard is the same hazard from the other
			 * side: when there was nothing to put back, the temporary listener was
			 * still the one that had to come off.
			 */
			let result: Awaited<ReturnType<typeof autoUpdater.checkForUpdates>>;
			try {
				/*
				 * The fetch is retried on a TRANSIENT transport failure (`runAppFeedCheck`),
				 * before the `finally` below puts the not-available listener back: a
				 * retry is the same fetch, so the listener swap has to hold across the
				 * whole attempt sequence rather than per attempt.
				 */
				result = await this.runAppFeedCheck(
					() => autoUpdater.checkForUpdates(),
					owner,
				);
			} finally {
				if (silent) {
					autoUpdater.removeAllListeners("update-not-available");
					for (const handler of originalNotAvailableHandlers) {
						autoUpdater.on(
							"update-not-available",
							handler as (info: UpdateInfo) => void,
						);
					}
				}
			}

			if (!result) return "unavailable";
			/*
			 * What the packaged app channel is allowed to conclude, from the readings
			 * the updater resolved rather than from the flag alone (QA round 1, Q2).
			 *
			 * `isUpdateAvailable` is a comparison's RESULT: when either side of that
			 * comparison was not a version, the flag is false for a reason that has
			 * nothing to do with being current, and "false" then earns the
			 * installation-wide affirmation. Both sides are therefore checked here:
			 * the running version, and the version the feed reported. electron-updater
			 * populates `versionInfo` on BOTH of its outcomes
			 * (`AppUpdater.doCheckForUpdates`: the not-available and available returns
			 * both carry `versionInfo: updateInfo`), so a missing one is an absent
			 * reading - not a legitimate "no update" - and is refused for the same
			 * reason. A malformed reading on an otherwise-available check yields no
			 * offer either: the version could not be read, so there is nothing to name
			 * and nothing to affirm.
			 */
			const runningVersion = app.getVersion();
			const publishedVersion = result.versionInfo?.version;
			if (
				!isReadableVersion(runningVersion) ||
				!isReadableVersion(publishedVersion)
			) {
				logger.warn(
					`Unreadable version reading from the update feed (running: ${runningVersion}, published: ${publishedVersion}); reporting the channel as unavailable rather than trusting isUpdateAvailable=${result.isUpdateAvailable}.`,
					LogFileType.UPDATE_SERVICE,
				);
				return "unavailable";
			}
			if (result.isUpdateAvailable) {
				if (silent && owner !== "overnight") {
					const info =
						this.lastUpdateInfo?.version === publishedVersion
							? this.lastUpdateInfo
							: result.updateInfo;
					if (info) this.scheduleBackgroundPrestage(info);
				}
				return "available";
			}
			return "current";
		} catch (error) {
			logger.error(
				"Error checking for updates:",
				LogFileType.UPDATE_SERVICE,
				error,
			);
			if (
				this.mainWindow &&
				!this.mainWindow.isDestroyed() &&
				this.mainWindow.webContents &&
				!this.mainWindow.webContents.isDestroyed() &&
				reportFailure
			) {
				this.mainWindow.webContents.send(
					"update-error",
					/*
					 * Cleaned of the nested `Error: ` prefixes a wrapped failure carries,
					 * at the source: this string is shown to a person as the machine's own
					 * words under the sentence the renderer builds from the same code, and
					 * `Error: Error: net::...` is a nesting nobody asked for.
					 */
					stripErrorPrefixes((error as Error).message),
				);
			}
			// An error is not an answer: a known-spurious no-availability error is
			// filtered here (the autoUpdater's own listener turns it into an
			// `update-not-available` event), and an unfiltered one is reported to the
			// user through `update-error` above. Either way this check did not find
			// out what the running version is, so it may not affirm anything.
			return "unavailable";
		}
	}

	/**
	 * Get the latest version from npm registry
	 * @returns The latest version string or null if unable to fetch
	 */
	private getLatestNpmVersion(): Promise<string | null> {
		return new Promise((resolve) => {
			const packageName = "local-operator-ui";
			const url = `https://registry.npmjs.org/${packageName}`;

			const request = https.get(
				url,
				/*
				 * The same socket timeout its PyPI sibling carries (agent review
				 * minor-1, remediation round 1): without it a stalled registry
				 * connection holds a non-silent npx check open, which is the bug
				 * class this PR bounds for the feed.
				 */
				{ timeout: NPM_VERSION_READ_TIMEOUT_MS },
				(res) => {
					let data = "";

					res.on("data", (chunk) => {
						data += chunk;
					});

					res.on("end", () => {
						try {
							const packageInfo = JSON.parse(data);
							const latestVersion = packageInfo["dist-tags"]?.latest;
							resolve(latestVersion || null);
						} catch (error) {
							logger.error(
								"Error parsing npm registry response:",
								LogFileType.UPDATE_SERVICE,
								error,
							);
							resolve(null);
						}
					});
				},
			);
			/*
			 * The timeout only ANNOUNCES idleness; the request has to be destroyed for
			 * the read to actually end, and that destruction's error is what the
			 * ordinary failure path below reads.
			 */
			request.on("timeout", () => {
				request.destroy(
					new Error(
						`The npm version read did not answer within ${NPM_VERSION_READ_TIMEOUT_MS}ms`,
					),
				);
			});
			request.on("error", (error) => {
				logger.error(
					"Error fetching from npm registry:",
					LogFileType.UPDATE_SERVICE,
					error,
				);
				resolve(null);
			});
		});
	}

	/**
	 * Compare version strings to determine if version1 is newer than version2
	 * @param version1 First version string
	 * @param version2 Second version string
	 * @returns True if version1 is newer than version2
	 */
	private isNewerVersion(version1: string, version2: string): boolean {
		const normalizeVersion = (ver: string) =>
			ver.trim().replace(VERSION_CLEAN_REGEX, ""); // Remove leading 'v' or 'V'

		const v1Norm = normalizeVersion(version1);
		const v2Norm = normalizeVersion(version2);

		const v1Parts = v1Norm.split("-")[0].split(".").map(Number);
		const v2Parts = v2Norm.split("-")[0].split(".").map(Number);

		// Compare major, minor, patch
		for (let i = 0; i < Math.max(v1Parts.length, v2Parts.length); i++) {
			const v1Part = v1Parts[i] || 0;
			const v2Part = v2Parts[i] || 0;

			if (v1Part > v2Part) return true;
			if (v1Part < v2Part) return false;
		}

		// If we get here and versions have pre-release tags, compare those
		const v1PreRelease = v1Norm.split("-")[1];
		const v2PreRelease = v2Norm.split("-")[1];

		// No pre-release is newer than any pre-release
		if (!v1PreRelease && v2PreRelease) return true;
		if (v1PreRelease && !v2PreRelease) return false;

		// If both have pre-release tags, compare them lexicographically
		return v1PreRelease > v2PreRelease;
	}

	/**
	 * The address every backend read in this service goes to.
	 *
	 * The manager's LIVE address rather than the configured one: an adopted daemon
	 * is discovered at a port the configuration never named, and the manager rotates
	 * its own `backendUrl` onto it when it attaches. Reading the configured URL
	 * instead made every health read fail for exactly the shape this branch adds -
	 * a daemon the app did not start - so the skew after an install moved degraded
	 * to "no reading" on the one path where that sentence is the only report the
	 * user gets, while Settings could name the same daemon's version a few clicks
	 * away (QA Q-2, UX U1).
	 *
	 * The configured URL stays as the fallback for the frames where no manager is
	 * attached yet - the update service is constructed before it in the app's start
	 * path.
	 */
	private liveBackendUrl(): string {
		return this.backendService?.getBackendUrl() ?? this.backendUrl;
	}

	/**
	 * Read the server serving this app: its version, and the install it runs from.
	 *
	 * The install root travels with the version because the update check is a
	 * statement about an INSTALL, and `/health` is the only thing that knows which
	 * one is answering. The app used to classify the install it could name from the
	 * `local-operator` shim on `PATH` and compare THAT against PyPI while reading
	 * this version separately - so a machine serving the app from a three-release-old
	 * environment was told "The application and server are up to date" beside a
	 * Settings row naming the older build.
	 *
	 * @returns the reading, with a null version when nothing answered
	 */
	private async readRunningBackend(): Promise<RunningBackendReading> {
		const notAnswered: RunningBackendReading = {
			version: null,
			prefix: null,
			installKind: null,
			updateTargetVersion: false,
		};
		try {
			const backendUrl = this.liveBackendUrl();
			logger.info(
				`Checking backend version from health API at ${backendUrl}/health`,
				LogFileType.UPDATE_SERVICE,
			);

			// Set a timeout for the fetch request
			const controller = new AbortController();
			const timeoutId = setTimeout(() => controller.abort(), 5000); // 5 second timeout

			const response = await fetch(`${backendUrl}/health`, {
				method: "GET",
				headers: { Accept: "application/json" },
				signal: controller.signal,
			});

			clearTimeout(timeoutId);

			if (!response.ok) {
				logger.error(
					`Health API returned status ${response.status}`,
					LogFileType.UPDATE_SERVICE,
				);
				return notAnswered;
			}

			const healthData = (await response.json()) as HealthCheckResponse;
			const reading = readingOfHealth(healthData);

			// Check if the response has version information
			if (reading.version) {
				logger.info(
					`Backend version from health API: ${reading.version} (install root ${reading.prefix ?? "not reported"}, install kind ${reading.installKind ?? "not reported"})`,
					LogFileType.UPDATE_SERVICE,
				);
				return reading;
			}

			// For older server versions that don't have the version information
			logger.info(
				"Backend version not available in health response",
				LogFileType.UPDATE_SERVICE,
			);
			return { ...reading, version: "Unknown" };
		} catch (error) {
			logger.error(
				"Error getting backend version from health API:",
				LogFileType.UPDATE_SERVICE,
				error,
			);

			// Try alternative URL with localhost if the first attempt failed with 127.0.0.1
			const retryUrl = this.liveBackendUrl();
			if (retryUrl.includes("127.0.0.1")) {
				try {
					const altUrl = retryUrl.replace("127.0.0.1", "localhost");
					logger.info(
						`Trying alternative URL: ${altUrl}/health`,
						LogFileType.UPDATE_SERVICE,
					);

					const controller = new AbortController();
					const timeoutId = setTimeout(() => controller.abort(), 5000);

					const response = await fetch(`${altUrl}/health`, {
						method: "GET",
						headers: { Accept: "application/json" },
						signal: controller.signal,
					});

					clearTimeout(timeoutId);

					if (!response.ok) {
						logger.error(
							`Alternative health API returned status ${response.status}`,
							LogFileType.UPDATE_SERVICE,
						);
						return notAnswered;
					}

					const healthData = (await response.json()) as HealthCheckResponse;
					const reading = readingOfHealth(healthData);

					// Check if the response has version information
					if (reading.version) {
						logger.info(
							`Backend version from alternative health API: ${reading.version} (install root ${reading.prefix ?? "not reported"}, install kind ${reading.installKind ?? "not reported"})`,
							LogFileType.UPDATE_SERVICE,
						);
						return reading;
					}
				} catch (altError) {
					logger.error(
						"Error checking alternative backend URL:",
						LogFileType.UPDATE_SERVICE,
						altError,
					);
				}
			}

			// If we're in dev mode, try to get the version using pip as a fallback
			if (this.isDevMode) {
				try {
					logger.info(
						"Trying to get backend version using pip as fallback",
						LogFileType.UPDATE_SERVICE,
					);
					const execAsync = promisify(exec);
					const { stdout } = await execAsync("pip show local-operator");
					const match = stdout.match(VERSION_LINE_REGEX);
					if (match) {
						const version = match[1].trim();
						logger.info(
							`Backend version from pip: ${version}`,
							LogFileType.UPDATE_SERVICE,
						);
						/*
						 * The version without an install root: `pip show` in this process's own
						 * environment is not evidence about a server that is not answering, and
						 * the check treats a missing root as "the serving install could not be
						 * named" rather than as a reading of the global install.
						 */
						return {
							version,
							prefix: null,
							installKind: null,
							updateTargetVersion: false,
						};
					}
				} catch (pipError) {
					logger.error(
						"Error getting backend version from pip:",
						LogFileType.UPDATE_SERVICE,
						pipError,
					);
				}
			}

			return notAnswered;
		}
	}

	/**
	 * The version the server serving this app reports, or null when it did not.
	 *
	 * Kept beside `readRunningBackend` rather than replaced by it: four callers ask
	 * only this question (the skew notices, the by-hand panel), and none of them may
	 * start judging an install because a second reading became available.
	 */
	private async getInstalledBackendVersion(): Promise<string | null> {
		return (await this.readRunningBackend()).version;
	}

	/**
	 * Fetch one PyPI metadata document over HTTPS using the same
	 * `Accept-Encoding: gzip, deflate` variant that `lop` (`httpx`), `uv`, and
	 * `pip` request.
	 *
	 * WHY `Accept-Encoding: gzip, deflate`: PyPI sits behind Fastly CDN with
	 * `Vary: Accept-Encoding`. An uncompressed Node `https.get` frequently hits
	 * a cold identity cache bucket and observes a newly uploaded release minutes
	 * before Fastly's `gzip` bucket (which `lop update`, `uv`, and `pip` hit)
	 * rolls over. Decompression is streamed with an explicit byte cap on both
	 * wire and inflated bytes so an oversized or malformed payload fails closed
	 * without OOMing the Electron main process.
	 */
	private fetchPypiDocument(
		url: string,
		headers: Record<string, string>,
		maxBytes: number = this.pypiMaxResponseBytes,
	): Promise<PypiDocumentResponse> {
		return new Promise((resolve) => {
			let settled = false;
			let decoder: zlib.Gunzip | zlib.Inflate | null = null;
			let activeRes: { destroy?: () => void } | null = null;
			let request: ReturnType<typeof https.get> | null = null;

			const finish = (result: PypiDocumentResponse) => {
				if (settled) return;
				settled = true;
				resolve(result);
			};

			const failTransport = (error: unknown) => {
				if (settled) return;
				settled = true;
				decoder?.destroy();
				activeRes?.destroy?.();
				if (request && !request.destroyed) {
					request.destroy();
				}
				resolve({
					ok: false,
					kind: "transport",
					error: error instanceof Error ? error : new Error(String(error)),
				});
			};

			request = https.get(
				url,
				/*
				 * A socket timeout, so this read cannot hold `checkForAllUpdates`'s
				 * sequential window open: the app channel already answers before the
				 * server channel's first byte is asked for, and a stalled read here
				 * was the one leg of the pair with no bound of any kind.
				 */
				{
					timeout: PYPI_VERSION_READ_TIMEOUT_MS,
					headers: {
						"Accept-Encoding": "gzip, deflate",
						...headers,
					},
				},
				(res) => {
					activeRes = res;
					/*
					 * A mid-body abort is its own exit (review round 3, R3-1):
					 * the server can write a partial body and destroy the
					 * socket, and Node then emits `aborted`/`error` on the
					 * RESPONSE while the request emits nothing — a promise
					 * that only settles on `end`/request-`error` hangs the
					 * awaiting check forever and leaves the previous read's
					 * pending verdict standing. Attached before status/header
					 * checks so draining a non-200 response can never emit an
					 * unhandled error either.
					 */
					res.on("error", (error) => {
						failTransport(error);
					});
					res.on("aborted", () => {
						failTransport(new Error(`PyPI response aborted for ${url}`));
					});

					const statusCode = res.statusCode ?? 200;
					if (statusCode !== 200) {
						res.resume?.();
						finish({ ok: false, kind: "http", statusCode });
						return;
					}

					const rawEncodingHeader = res.headers?.["content-encoding"];
					const rawEncoding = Array.isArray(rawEncodingHeader)
						? rawEncodingHeader.join(",")
						: (rawEncodingHeader ?? "");
					const encoding = rawEncoding.trim().toLowerCase();

					if (encoding === "" || encoding === "identity") {
						const chunks: Buffer[] = [];
						let totalBytes = 0;
						res.on("data", (chunk: Buffer | string) => {
							if (settled) return;
							const buf = Buffer.isBuffer(chunk)
								? chunk
								: Buffer.from(String(chunk), "utf8");
							totalBytes += buf.length;
							if (totalBytes > maxBytes) {
								failTransport(
									new Error(
										`PyPI response exceeded ${maxBytes} bytes for ${url}`,
									),
								);
								return;
							}
							chunks.push(buf);
						});
						res.on("end", () => {
							finish({
								ok: true,
								body: Buffer.concat(chunks).toString("utf8"),
							});
						});
						return;
					}

					if (encoding === "gzip" || encoding === "x-gzip") {
						decoder = zlib.createGunzip({ maxOutputLength: maxBytes + 1 });
					} else if (encoding === "deflate") {
						decoder = zlib.createInflate({ maxOutputLength: maxBytes + 1 });
					} else {
						res.resume?.();
						failTransport(
							new Error(
								`Unsupported Content-Encoding "${encoding}" from ${url}`,
							),
						);
						return;
					}

					const outChunks: Buffer[] = [];
					let compressedBytes = 0;
					let decompressedBytes = 0;
					const activeDecoder = decoder;

					activeDecoder.on("data", (chunk: Buffer) => {
						if (settled) return;
						decompressedBytes += chunk.length;
						if (decompressedBytes > maxBytes) {
							failTransport(
								new Error(
									`Decompressed PyPI response exceeded ${maxBytes} bytes for ${url}`,
								),
							);
							return;
						}
						outChunks.push(chunk);
					});
					activeDecoder.on("error", (error) => {
						failTransport(error);
					});
					activeDecoder.on("end", () => {
						finish({
							ok: true,
							body: Buffer.concat(outChunks).toString("utf8"),
						});
					});

					res.on("data", (chunk: Buffer | string) => {
						if (settled) return;
						const buf = Buffer.isBuffer(chunk)
							? chunk
							: Buffer.from(String(chunk), "utf8");
						compressedBytes += buf.length;
						if (compressedBytes > maxBytes) {
							failTransport(
								new Error(
									`Compressed PyPI response exceeded ${maxBytes} bytes for ${url}`,
								),
							);
							return;
						}
						activeDecoder.write(buf);
					});
					res.on("end", () => {
						if (settled) return;
						activeDecoder.end();
					});
				},
			);
			/*
			 * The socket timeout only ANNOUNCES idleness; the request has to be
			 * destroyed for the read to actually end present-tense, and the
			 * destruction's error is what the ordinary failure path below reads.
			 */
			request.on("timeout", () => {
				request?.destroy(
					new Error(
						`The PyPI version read did not answer within ${PYPI_VERSION_READ_TIMEOUT_MS}ms`,
					),
				);
			});
			request.on("error", (error) => {
				failTransport(error);
			});
		});
	}

	/**
	 * Get the latest READY version from PyPI: the newest release whose platform
	 * wheel is genuinely downloadable across ALL THREE PyPI views on the same
	 * compressed (`gzip, deflate`) Fastly CDN variant that `lop`, `uv`, and
	 * `pip` read:
	 *
	 *   1. `project-json`: `/pypi/local-operator/json`
	 *   2. `release-json`: `/pypi/local-operator/<V>/json` (what `lop update
	 *      --target-version <V>` and `_fresh_publication` read)
	 *   3. `simple-json`: `/simple/local-operator/` with PEP 691
	 *      `application/vnd.pypi.simple.v1+json` (what `uv`, `pip`, `pipx`, and
	 *      unpinned `lop update` resolve wheels from)
	 *
	 * A version named on `project-json` whose wheel is missing from
	 * `project-json`, `release-json`, or `simple-json` resolves `null` and
	 * records `pendingPypiVersion = V` so silent background checks stay quiet
	 * while manual checks keep the "still publishing" UX. Any transport/HTTP
	 * error or unreadable response clears `pendingPypiVersion` and fails closed
	 * without advertising an update.
	 * When `currentVersion` is provided and readable, and `project-json` is
	 * already at or behind `currentVersion` (`!isNewerVersion(V, currentVersion)`),
	 * return `V` immediately after the single `project-json` fetch (clearing
	 * `pendingPypiVersion`) without spending extra requests on `<V>/json` or
	 * `/simple/local-operator/` or misreporting a current install as "still
	 * publishing" or unavailable while a secondary view lags or errors.
	 * @param currentVersion - Optional installed version to short-circuit steady-state checks
	 * @returns Promise resolving to the latest ready version string or null if unable to fetch or not yet converged
	 */
	private async getLatestPypiVersion(
		currentVersion?: string | null,
	): Promise<string | null> {
		const platform = this.serverUpdatePlatform;
		const hasComparableCurrent =
			typeof currentVersion === "string" && isReadableVersion(currentVersion);
		const projectUrl = "https://pypi.org/pypi/local-operator/json";
		const projectRes = await this.fetchPypiDocument(projectUrl, {});
		if (!projectRes.ok) {
			/*
			 * A read that never parsed a body learned nothing about PyPI,
			 * so it must not leave a previous read's verdict standing:
			 * `pendingPypiVersion` only ever carries the most recent
			 * ANSWERED read's named version (UX round 2, U2). The socket
			 * timeout routes here too, through the destroy above.
			 */
			this.pendingPypiVersion = null;
			if (projectRes.kind === "transport") {
				logger.error(
					"Error fetching from PyPI:",
					LogFileType.UPDATE_SERVICE,
					projectRes.error,
				);
			} else {
				logger.error(
					`Error fetching from PyPI (${projectUrl}): HTTP ${projectRes.statusCode}`,
					LogFileType.UPDATE_SERVICE,
				);
			}
			return null;
		}

		const projectReading = readPypiReleaseBody(projectRes.body, platform);
		if (projectReading.readyVersion === null) {
			const named = projectReading.namedVersion;
			// Do not tell a user who is already running >= `named` that `named`
			// is still publishing; no update will be offered either way.
			if (
				named &&
				hasComparableCurrent &&
				isReadableVersion(named) &&
				!this.isNewerVersion(named, currentVersion as string)
			) {
				this.pendingPypiVersion = null;
				return named;
			}
			this.pendingPypiVersion = named;
			if (named) {
				logger.info(
					`PyPI names version ${named} but its release has no downloadable wheel for this platform yet; not offering it. The next check will re-read.`,
					LogFileType.UPDATE_SERVICE,
				);
			}
			return null;
		}

		const candidate = projectReading.readyVersion;
		// Steady-state short-circuit: if the serving install is already at or
		// ahead of `candidate`, no update will be offered, so skip the extra
		// `<V>/json` and `/simple/local-operator/` reads.
		if (
			hasComparableCurrent &&
			isReadableVersion(candidate) &&
			!this.isNewerVersion(candidate, currentVersion as string)
		) {
			this.pendingPypiVersion = null;
			return candidate;
		}
		const releaseUrl = `https://pypi.org/pypi/local-operator/${encodeURIComponent(candidate)}/json`;
		const simpleUrl = "https://pypi.org/simple/local-operator/";

		// Confirm both per-version release JSON and PEP 691 Simple Index in
		// parallel before advertising `candidate`: Fastly caches each endpoint
		// independently, so `project-json` alone can outpace `simple-json` or
		// `<V>/json` by several minutes after a release upload.
		const [releaseRes, simpleRes] = await Promise.all([
			this.fetchPypiDocument(releaseUrl, {}),
			this.fetchPypiDocument(simpleUrl, {
				Accept: "application/vnd.pypi.simple.v1+json",
			}),
		]);

		const laggingViews: string[] = [];
		const failedViews: string[] = [];

		if (!releaseRes.ok) {
			if (releaseRes.kind === "http" && releaseRes.statusCode === 404) {
				laggingViews.push("release-json");
			} else {
				failedViews.push(
					releaseRes.kind === "http"
						? `release-json (HTTP ${releaseRes.statusCode})`
						: `release-json (${releaseRes.error.message})`,
				);
			}
		} else {
			const releaseReading = readPypiReleaseBody(releaseRes.body, platform);
			if (releaseReading.namedVersion === null) {
				failedViews.push("release-json (unreadable JSON)");
			} else if (releaseReading.readyVersion !== candidate) {
				laggingViews.push("release-json");
			}
		}

		if (!simpleRes.ok) {
			failedViews.push(
				simpleRes.kind === "http"
					? `simple-json (HTTP ${simpleRes.statusCode})`
					: `simple-json (${simpleRes.error.message})`,
			);
		} else {
			const simpleStatus = readPypiSimpleIndexStatus(
				simpleRes.body,
				candidate,
				platform,
			);
			if (simpleStatus === "unreadable") {
				failedViews.push("simple-json (unreadable JSON)");
			} else if (simpleStatus === "not-ready") {
				laggingViews.push("simple-json");
			}
		}

		if (laggingViews.length > 0) {
			this.pendingPypiVersion = candidate;
			logger.info(
				`PyPI project-json names ${candidate}, but ${laggingViews.join(" and ")} ${laggingViews.length === 1 ? "does" : "do"} not yet list a downloadable wheel for ${platform}${failedViews.length > 0 ? ` (also failed: ${failedViews.join(", ")})` : ""}; withholding update until all PyPI views converge.`,
				LogFileType.UPDATE_SERVICE,
			);
			return null;
		}

		if (failedViews.length > 0) {
			this.pendingPypiVersion = null;
			logger.error(
				`Unable to verify PyPI install readiness for ${candidate} (${failedViews.join(", ")}); failing closed without advertising update.`,
				LogFileType.UPDATE_SERVICE,
			);
			return null;
		}

		this.pendingPypiVersion = null;
		return candidate;
	}

	/**
	 * What changed in the server version this offer names, or null.
	 *
	 * The read is off the CRITICAL PATH in the sense that matters: it cannot fail
	 * the offer. Every way it can come back empty - no release for the tag, an
	 * unreachable host, an answer that is not JSON, a body with no prose in it -
	 * is a `null` here and a line in this log, and the panel renders without the
	 * paragraph rather than not at all. That is the shape the app's own channel
	 * has always had (`updateInfo.releaseNotes` is optional and the card is drawn
	 * either way), and it is the one a panel asking a reader to move has to keep:
	 * the notes are the reason to move, never the condition for being told.
	 *
	 * AWAITED RATHER THAN SENT LATER, deliberately. The alternative is a second
	 * renderer event carrying the notes after the offer is already on screen,
	 * which buys a panel that grows under the reader's eyes and a state machine to
	 * review in exchange for saving the one bounded round trip this makes per
	 * version (every later check reads the cache). The bound is
	 * `RELEASE_NOTES_TIMEOUT_MS`, and it is smaller than the wait the version read
	 * above it can already impose with no bound at all.
	 */
	private async readServerReleaseNotes(
		version: string,
	): Promise<ServerReleaseNotes | null> {
		try {
			const lookup = await fetchServerReleaseNotes(version, {
				userDataDir: app.getPath("userData"),
			});
			if (lookup.status === "found") {
				logger.info(
					`Release notes for ${version} read from ${lookup.cached ? "the cache" : "GitHub"} (${lookup.notes.summary.length} chars)`,
					LogFileType.UPDATE_SERVICE,
				);
				return lookup.notes;
			}
			logger.info(
				`No release notes for ${version}: ${lookup.reason}`,
				LogFileType.UPDATE_SERVICE,
			);
			return null;
		} catch (error) {
			// `fetchServerReleaseNotes` is written not to throw; this is the backstop
			// that keeps a future edit to it from taking the offer down with it.
			logger.warn(
				`Could not read release notes for ${version}: ${error}`,
				LogFileType.UPDATE_SERVICE,
			);
			return null;
		}
	}

	/**
	 * Check for backend updates using health API and PyPI
	 * @param silent - Whether to suppress notifications on no update
	 * @returns Promise resolving to update info or null if no update is available
	 */
	/**
	 * Read the install that is serving this app, from the root `/health` named.
	 *
	 * The version comes from the dist-info at that root
	 * (`resolveDistributionMarkers`, the same read the global classification uses),
	 * which is shell-free and needs no interpreter: `pip show` inside that
	 * environment would spawn the very server's python, and a second process is not
	 * worth a number that is already on disk beside the code.
	 *
	 * A root the server did not name answers with nulls, and the check treats that
	 * as "the serving install could not be identified" rather than falling back to
	 * an install the app can name - which is the reported defect.
	 */
	private readServingInstall(
		reading: RunningBackendReading,
		{ exactPackage = false }: { exactPackage?: boolean } = {},
	): ServingInstall {
		const prefix = reading.prefix;
		if (!prefix) {
			return {
				prefix: null,
				version: null,
				installKind: reading.installKind,
				appOwned: false,
			};
		}
		let version: string | null = null;
		try {
			const markers = resolveDistributionMarkers(prefix);
			/*
			 * THE RUNNING READING WINS when the install's own metadata is stale BY
			 * CONSTRUCTION. `markers.version` is the dist-info directory's NAME, and pip
			 * writes that once and never refreshes it when the version in
			 * `pyproject.toml` moves - which the backend already stopped trusting:
			 * `installed_version()` in the serving environment prefers the checkout's own
			 * `pyproject.toml` whenever `direct_url.json` proves the editable
			 * relationship, and says so in its own comment (a checkout at 0.49.0 kept
			 * reporting the 0.46.23 it had been installed at, and the app showed that
			 * number in Settings). `resolveDistributionMarkers` returns the two signals
			 * for exactly this - `editable`, and a `.lop-source` ref, which is the same
			 * stale-metadata situation for a uv tool install built from a checkout - and
			 * this call site used to ignore both.
			 *
			 * So on an editable serving install the SUBJECT of the comparison would be an
			 * old number while `/health` carries the real one, and the rule would answer
			 * `install-behind` for a server that is current: the two-number sentence
			 * ("The install on this machine is at 0.46.23, and the server you are using is
			 * running 0.49.0 until it restarts") is the one-screen contradiction this
			 * change exists to remove, on the machine shape this project develops on
			 * (review round 1, R2). Not a regression, because the pre-fix subject was a
			 * version from the same dist-info - but the read now uses the signal it was
			 * already given.
			 *
			 * The dist-info version stays as the fallback: an unreadable `/health`
			 * version is not evidence that the install is behind, and the `Unknown`
			 * sentinel an older backend answers must not become the subject here.
			 */
			const nonPypiSourceMarker =
				markers.sourceRef !== null &&
				markers.sourceRef.trim().toLowerCase() !== "pypi";
			if (exactPackage) {
				// A combined install needs independent on-disk package evidence. Real
				// PyPI `lop update` installs write `.lop-source` as `pypi <version>\n`,
				// which identifies a published wheel rather than a source checkout;
				// reject editable installs and any non-PyPI `.lop-source` marker (git
				// SHA, snapshot, etc.) fail-closed.
				version =
					markers.editable || nonPypiSourceMarker ? null : markers.version;
			} else {
				version =
					(markers.editable || isSourceBuildRef(markers.sourceRef)) &&
					isReadableVersion(reading.version)
						? reading.version
						: markers.version;
			}
		} catch (error) {
			logger.warn(
				`Could not read the install at ${prefix}: ${(error as Error).message}`,
				LogFileType.UPDATE_SERVICE,
			);
		}
		return {
			prefix,
			version,
			installKind: reading.installKind,
			appOwned: appOwnsInstallRoot(this.ownedInstallInput(), prefix),
		};
	}

	/**
	 * This instance's own ownership triple.
	 *
	 * `packaged` is the build this process IS, not the environment it is asking
	 * about: a packaged build pointed at a dev server still owns the environment
	 * its bundle carries, and the sibling name is in the root list for the
	 * question the other way round.
	 */
	private ownedInstallInput(): OwnedInstallInput {
		return {
			platform: process.platform,
			home: app.getPath("home"),
			appDataPath: app.getPath("appData"),
			packaged: app.isPackaged,
		};
	}

	/**
	 * The identity of the install serving this app, for the classification the plan
	 * needs when that install is not one the app owns.
	 *
	 * Read from the console script INSIDE the reported prefix, so
	 * `classifyGlobalInstall` sees the install that answered rather than whichever
	 * one the shim on `PATH` happens to point at - the two differ exactly on the
	 * machines this check exists for. Null when the prefix carries no console
	 * script, which is "we could not classify it" rather than a guess.
	 */
	/**
	 * The console script an install root exposes, or null when it has none.
	 *
	 * ONE PLACE, because two callers must agree: the identity the app CLASSIFIES an
	 * install by, and the command it RUNS for that install. They used to be derived
	 * separately - the check read `<prefix>/bin/local-operator` while the press ran
	 * whatever the shim resolved to - which is how the two halves came to describe
	 * different installs (review round 5, Q-1 = M2).
	 */
	private servingConsoleScript(prefix: string): string | null {
		const script =
			this.serverUpdatePlatform === "win32"
				? join(prefix, "Scripts", "local-operator.exe")
				: join(prefix, "bin", "local-operator");
		return existsSync(script) ? script : null;
	}

	private servingInstallIdentity(prefix: string): InstallIdentity | null {
		const script = this.servingConsoleScript(prefix);
		return script === null ? null : readInstallIdentity(script);
	}

	/**
	 * Decide what the backend update prompt may offer for a startup mode.
	 *
	 * GLOBAL_INSTALL is the mode that produced the operator's report: the app
	 * offered `pip install --upgrade local-operator` for a server that was a uv
	 * tool install (0.54.17, read from /health) with `canManageUpdate: true`. pip
	 * is the wrong installer for that environment - uv owns it, and the
	 * environment lives outside anything the app may write to.
	 *
	 * EXISTING_SERVER takes the same classification as GLOBAL_INSTALL, because it
	 * is the same question: a server the app attaches to but does not own was
	 * still being told to run pip, three lines below the code that had already
	 * learned better (reviews U4, D4).
	 *
	 * Both of those modes resolve the plan for ONE install: the install that is
	 * actually serving this app, as `/health` reports it. Classifying a global
	 * install by name while a different one serves the user is how the check came to
	 * affirm a version the panel's own row contradicted.
	 */
	private async resolveBackendUpdatePlan(
		startupMode: LocalOperatorStartupMode,
		serving: ServingInstall,
	): Promise<{
		canManageUpdate: boolean;
		updateCommand: string;
		remedy: string;
		detail: string;
		sourceBuild: boolean;
		/**
		 * Which managed route the app may run, and the install tree it rewrites.
		 *
		 * Both travel beside the plan because the CLICK is a later decision than the
		 * check that offered it: `updateBackend` re-decides the route from a fresh
		 * resolution before it spawns anything, and these are what the check told the
		 * user they were choosing between.
		 */
		managedRoute: "entry-point" | "source-build" | "windows-swap" | null;
		installPrefix: string | null;
		/**
		 * The version the resolved install reports on disk, or null.
		 *
		 * Travels beside the plan because the plan IS a statement about that
		 * install: the check compares this version (what an update would move),
		 * and `updateBackend` holds the installer to it before and after. Null for
		 * the modes whose environment the app owns, where the bundled `pip show` is
		 * the reading and nothing else needs one.
		 */
		installedInstallVersion: string | null;
		/**
		 * Whether this install IS one of the app's own, which changes what the panel
		 * may tell the reader to do about it.
		 *
		 * Travels as a field rather than being inferred from `updateCommand === ""`
		 * because an empty command has two producers with opposite next steps: this
		 * arm, where nothing the reader can run - or press - moves the environment,
		 * and the unclassifiable-install arm (`resolveGlobalInstallPlan`'s `unknown`
		 * kind), where the reader does have the tool they installed it with and a
		 * re-check can observe the change. The renderer's closing sentence is not the
		 * same sentence for both, and inferring it from an absent command is how the
		 * app-owned arm came to carry the manual panel's "then check for updates
		 * again" (review round 1, UX U1; R5).
		 */
		appOwned: boolean;
		/**
		 * The prefix that install's own interpreter runs from, or "" when it has none.
		 *
		 * `identity.venvPrefix` - set only when a `pyvenv.cfg` sits in the prefix
		 * (uv tools and pip venvs both write one), which is exactly the form the
		 * serving daemon's own record publishes as its `sys.prefix`. Beside the
		 * Whether that reading IS the serving install's own, which is the one thing the
		 * version cannot say by itself. The plan resolves the install the backend named
		 * in its `/health` answer (`prefix`, with the backend's own `install_kind` beside
		 * it), and falls back to the shim's install only when the server named no root at
		 * all - the two are the same install on the machines this check was built for and
		 * two different ones on exactly the machine it was reported from (the operator's
		 * log pairs the uv tool's 0.56.13 against a bundled daemon's 0.56.8). A drift
		 * comparison across two installs is a skew that may not exist, so the drift reads
		 * this flag and refuses on `false` rather than comparing (`driftInstallReading`).
		 *
		 * True when the serving root itself answered the version - either through its own
		 * dist-info or through its own console script - and false when the value came
		 * from the `local-operator` shim on `PATH`.
		 */
		installedInstallVersionDescribesServingInstall: boolean;
	}> {
		if (
			startupMode === LocalOperatorStartupMode.EXISTING_SERVER ||
			startupMode === LocalOperatorStartupMode.GLOBAL_INSTALL
		) {
			/*
			 * THE APP'S OWN ENVIRONMENT FIRST, and it names no installer.
			 *
			 * A root under `managed-python` is the app's: it built it from its own
			 * runtime seed, it records which environment is selected, and nothing
			 * outside that tree may be read, walked or removed. Every classification
			 * below would answer `pip` for it (it IS a pip venv - `pyvenv.cfg` and an
			 * `INSTALLER` of `pip`), and the pip arm's command is the one remedy that
			 * is a lie here: `pip install --upgrade` into the environment a live
			 * daemon is serving rewrites `site-packages` under a running process,
			 * which is the in-place rewrite the managed layout exists to avoid and
			 * which this app may not start on a user's behalf. So no command, and a
			 * sentence that says which install is behind instead.
			 *
			 * `canManageUpdate: false` because the app cannot move it FROM HERE: this
			 * is the arm for a server the app did not start, and the path that does
			 * own the environment is its own launch (`APP_BUNDLED_VENV`, below). The
			 * consequence is stated rather than softened: the fix is not a terminal
			 * command the reader can run.
			 *
			 * THE SENTENCE NAMES THE READER'S NEXT STEP RATHER THAN A CAPABILITY (review
			 * round 1, UX U1). It used to say "Local Operator updates that environment
			 * itself when it starts the server", which reads as either "it will fix
			 * itself" or "one more press" - and neither is true from this panel, because
			 * `prepareManagedPython` REUSES a ready generation and readiness never compares
			 * the recorded `backendVersion`, so a restart does not move an existing
			 * environment onto the published release. The route that does exist is the arm
			 * below: with nothing serving on this app's address, Local Operator starts its
			 * OWN daemon, and THAT server can be updated from here (`canManageUpdate: true`
			 * on `APP_BUNDLED_VENV`). Naming the route is the honest interim: the copy must
			 * not imply an action that does not exist, and it does not have to pretend the
			 * reader has no move either.
			 */
			if (serving.appOwned) {
				const detail = `The server serving this app runs from Local Operator's own managed environment at ${serving.prefix}, which the app owns rather than a package manager (the backend reports it as install kind "${serving.installKind || "not reported"}")${
					serving.version
						? `, at version ${serving.version}`
						: " and its installed version could not be read"
				}.`;
				logger.info(
					`External backend install (${startupMode}) runs from the app's own managed environment ` +
						`at ${serving.prefix}; no installer owns it, so the app names no command`,
					LogFileType.UPDATE_SERVICE,
				);
				return {
					canManageUpdate: false,
					updateCommand: "",
					/*
					 * NO ROUTE AND NO PREFIX: this arm names no installer, which is the whole point
					 * of the sentence above - there is nothing here for the app to run, so the
					 * managed-route fields are empty rather than pointing at the managed tree.
					 * (This arm is upstream's, arrived in the fold; the fields are this branch's,
					 * and the type is what required them to be stated.)
					 */
					managedRoute: null,
					installPrefix: null,
					remedy: t("ui.updates.service.global.app_owned.remedy"),
					detail,
					sourceBuild: false,
					appOwned: true,
					installedInstallVersion: serving.version,
					installedInstallVersionDescribesServingInstall:
						serving.version !== null,
				};
			}

			/*
			 * The serving install's OWN identity when the server named one, and the
			 * shim's only as the fallback: a server that answers `/health` from a
			 * prefix is the install an update has to move, and classifying the shim
			 * instead is how a global install at the published version came to speak
			 * for an environment three releases behind it.
			 *
			 * `servingIdentity` is kept beside the fallback because it is also the second
			 * reading that proves the plan's subject is the serving install: the version
			 * below can come from the serving root's dist-info OR from its own console
			 * script, and a root carrying neither leaves the shim's reading - which the
			 * drift check refuses to compare against (`driftInstallReading`).
			 */
			const servingIdentity =
				serving.prefix !== null
					? this.servingInstallIdentity(serving.prefix)
					: null;
			const identity = servingIdentity ?? (await this.resolveInstallIdentity());
			/*
			 * `lop-update` IS RESOLVED THE SAME WAY EVERY OTHER TOOL HERE IS, through
			 * `resolveCommandPath` rather than the shell's `which`: the app is normally
			 * launched by Finder, whose PATH does not contain `~/.local/bin`, so a PATH
			 * lookup would report the rebuild tool missing on every machine that has it.
			 * Its absence is the refusal's trigger, so the resolution decides whether the
			 * app offers to run the checkout rebuild at all.
			 *
			 * The SUBJECT is upstream's own reading, unchanged: this branch only tells the
			 * plan which rebuild tool the machine has, so the offer and the press still
			 * judge the install the server named.
			 */
			const plan = resolveGlobalInstallPlan({
				identity,
				sourceRebuild: resolveCommandPath("lop-update"),
				platform: this.serverUpdatePlatform,
				updateCapability:
					this.serverUpdatePlatform === "win32"
						? await this.readUpdateCapabilityLevel()
						: 0,
			});
			logger.info(
				`External backend install (${startupMode}): ${plan.detail}; remedy is ` +
					`\`${plan.updateCommand || "nothing the app can name"}\`; install version ` +
					`${serving.version ?? identity.version ?? "unreadable"}`,
				LogFileType.UPDATE_SERVICE,
			);
			return {
				canManageUpdate: plan.canManageUpdate,
				updateCommand: plan.updateCommand,
				remedy: plan.remedy,
				detail: plan.detail,
				sourceBuild: plan.sourceBuild,
				appOwned: false,
				installedInstallVersion: serving.version ?? identity.version ?? null,
				/*
				 * Either reading of the serving root proves the subject: its dist-info's
				 * version, or the identity read from its own console script.
				 */
				installedInstallVersionDescribesServingInstall:
					serving.version !== null || servingIdentity !== null,
				managedRoute: plan.managedRoute,
				installPrefix: plan.installPrefix,
			};
		}

		return {
			canManageUpdate: true,
			updateCommand: "pip install --upgrade local-operator",
			/*
			 * A REAL CONSEQUENCE, not the benefit sentence a second time (UX U2). This
			 * string rendered through `managedCostSentence`, and the panel above it
			 * already carries the static line about AI functionality, security and
			 * bugs - so the offer showed the same filler twice, in two lengths, and the
			 * one sentence that has to be here (what the press does to the server the
			 * reader is talking to) was missing on the only arm whose press now
			 * publishes a generation and restarts a daemon. It is the managed global
			 * arm's own wording, aimed at this arm's mechanism.
			 *
			 * AND IT NO LONGER PROMISES A DROPPED TURN - AND NO LONGER PRICES A WAIT. It
			 * did both at different times, because it described what the press used to
			 * do; the operator's directive of 2026-09-29 removed the fleet wait from the
			 * restart legs ("we don't need to wait for all sessions to drain and turn
			 * over... on idle they should switch over"), so the honest consequence names
			 * the sequence, the promised absence of dropped work, and the fleet effect
			 * that remains - sessions still working move onto the new build when they
			 * next stop or go idle - with the cost stated as the time it takes.
			 */
			/*
			 * Keyed (it renders verbatim above `Update server`) and led by the
			 * reassurance: session runtimes are detached processes the move never
			 * signals (`local_operator/server/reload.py` "It does NOT touch
			 * runtimes"), so the reader needs to know first that nothing has to be
			 * stopped before pressing.
			 */
			remedy: t(
				"ui.common.updates.update_notification.remedy_managed_app_owned",
			),
			detail: `The app started this server itself (${startupMode}).`,
			sourceBuild: false,
			/*
			 * `false` although this IS the app's own environment: the flag answers
			 * "may the manual panel tell the reader nothing here can move it", and on
			 * this arm the app moves it itself with the button above. It is the
			 * app-owned MANUAL arm that owns the sentence (review round 1, UX U1).
			 */
			appOwned: false,
			/*
			 * The app-managed environment's own on-disk version when the server named
			 * it, which is what an update moves: the check compares against the same
			 * install it would rewrite, so a landed update with a daemon still on the
			 * old build is visible as exactly that rather than as "nothing newer".
			 */
			installedInstallVersion: serving.version,
			/*
			 * The app-managed environment's on-disk version is the serving install's own by
			 * construction - it is read FROM the root the server named - so it describes the
			 * subject whenever there is a reading at all.
			 */
			installedInstallVersionDescribesServingInstall: serving.version !== null,
			managedRoute: "entry-point",
			installPrefix: null,
		};
	}

	/**
	 * `.lop-source` for the install currently resolved, read from a fresh resolution.
	 *
	 * Re-resolved on every call rather than captured with the plan, for the reason
	 * this whole path re-reads its evidence: between a check and a click the install
	 * can move (a generations swap re-points `current`, and `lop-update` rewrites the
	 * uv tool root), so a prefix held from minutes ago can name a tree nothing is
	 * using any more. The reading is what `didSourceRebuildLand` compares, in both
	 * directions.
	 *
	 * Read through the install's own pointer for the same reason the version is (see
	 * `readInstallVersionAt`): a rebuild keeps `pyproject.toml`'s version and moves the
	 * `.lop-source` ref, so the marker is the ONLY evidence of that move on this route -
	 * and a marker read from the frozen `generations/<id>` the daemon started from cannot
	 * show it any more than the version could.
	 */
	private readRebuildMarkerState(
		installPath: string | null,
	): SourceMarkerState {
		const identity = readInstallIdentity(installPointerPath(installPath));
		return readSourceMarkerState(identity.venvPrefix ?? null);
	}

	/**
	 * Path the `local-operator` shim resolves to, or null when it is not installed.
	 *
	 * Sync on purpose: it runs once per backend check, and the answer decides
	 * which installer the prompt names, so the caller wants it before it builds
	 * the message rather than a promise to settle afterwards.
	 *
	 * It does NOT ask the shell's `which` on macOS: the app is normally started
	 * by Finder or `open`, whose PATH is the launchd default and does not contain
	 * `~/.local/bin` - so the uv tool install this whole classification exists to
	 * describe was invisible, and its remedy came out with no command in it.
	 * `resolveCommandPath` searches the standard install locations for the same
	 * markers (see `commandSearchDirs`). Windows keeps `where`, which already
	 * searches the machine's and the user's own install locations.
	 */
	private resolveLocalOperatorPath(): string | null {
		/*
		 * THE SAME RESOLUTION the decision, the ranking and the spawn use (reviews
		 * R1-6, R2-2): one helper, so an install whose `local-operator` console script
		 * is gone but whose `lop` remains is one install to all of them - on Windows
		 * too, where this used to probe a single name of its own while the spawn tried
		 * both.
		 */
		return resolveGlobalConsoleScript();
	}

	/**
	 * Everything `classifyGlobalInstall` needs to tell a uv tool install from a
	 * pipx one from an ordinary pip venv from the checkout a developer runs.
	 *
	 * The cheap signals are gathered first - `readInstallIdentity` reads the
	 * shim's path, its resolved target, its shebang and the dist-info's own
	 * markers - and the two CLI probes are skipped when a string test already
	 * answered: spawning `uv` and `pipx` on every backend check for a question
	 * three string tests settled is work nobody asked for.
	 */
	private async resolveInstallIdentity(): Promise<InstallIdentity> {
		const identity = readInstallIdentity(this.resolveLocalOperatorPath());
		if (identity.path && classifyGlobalInstall(identity) !== "global-unknown") {
			return identity;
		}
		/*
		 * Resolved the same way as the shims: a shell the app did not inherit also
		 * hides these two, and a probe that cannot be spawned is not evidence.
		 *
		 * ASYNC, and that is the point: this method runs on every backend check, and
		 * the synchronous form of it blocked the main thread for up to 5 s per probe
		 * (10 s for the pair) on any machine whose install the three string tests
		 * cannot classify - measured by review R1-4, which is the cost this fixes.
		 * Nothing above depends on the answer arriving in the same tick.
		 */
		const uv = resolveCommandPath("uv");
		const pipx = resolveCommandPath("pipx");
		const [uvToolList, pipxList] = await Promise.all([
			uv ? this.probeInstallerList(uv, ["tool", "list"]) : null,
			pipx ? this.probeInstallerList(pipx, ["list"]) : null,
		]);
		identity.uvToolList = uvToolList;
		identity.pipxList = pipxList;
		return identity;
	}

	/**
	 * What an installer's own list command answers, or null.
	 *
	 * ASYNC, and that is the R1-4 fix: this runs on every backend check for an
	 * install the three string tests cannot classify, and the synchronous form of it
	 * blocked the main thread for up to 5 s per probe - 10 s for the pair, with the
	 * window and every IPC channel frozen behind it. Review R1-4 measured it; the
	 * answer is identical, only the waiting is not done on the event loop.
	 *
	 * `runCommand` rather than a second runner, and with `pythonSpawnEnv()`: `uv` and
	 * `pipx` are python programs, so they get the same guarded environment every
	 * other python spawn here passes - which is what keeps bytecode they write out
	 * of the installed app.
	 */
	private async probeInstallerList(
		command: string,
		args: string[],
	): Promise<string | null> {
		const result = await runCommand(command, args, {
			timeoutMs: INSTALLER_PROBE_TIMEOUT_MS,
			env: this.pythonSpawnEnv(command),
		});
		if (!result.ran) return null;
		const output = result.stdout.trim();
		return output.length > 0 ? output : null;
	}

	/**
	 * Check the installed server against the published release.
	 *
	 * @returns this channel's status and the offer it may carry. The renderer
	 *   events below are unchanged and still the thing a panel clears itself on;
	 *   the status is what keeps an "up to date" sentence off a check that
	 *   proved nothing, which is why "could not determine the version" returns
	 *   `unavailable` rather than the `current` it used to read as.
	 */
	public async checkForBackendUpdates(
		silent = false,
		/*
		 * The same fact as `checkForUpdates`'s, for the same reason: the three
		 * `backend-update-error` sends on the check path below are a failure REPORT,
		 * and a check nobody asked for does not get one. See that parameter's comment
		 * for the operator's rule.
		 */
		reportFailure = !silent,
	): Promise<BackendCheckReport> {
		// A check declined during the combined install made no observation and
		// must not displace the attached install's last real reading.
		if (currentUpdateOperation() === "combined")
			return { status: "unavailable", info: null };
		this.backendChecksInFlight += 1;
		try {
			const report = await this.performBackendUpdateCheck(
				silent,
				reportFailure,
			);
			// Only arm the 60 s sync debounce window after a real observation. A
			// transient network/PyPI failure, offline skip, or `NOT_STARTED` returns
			// `unavailable` and must not suppress a follow-up `update-downloaded`
			// sync check.
			if (report.status !== "unavailable") {
				this.lastBackendCheckCompletedAt = this.nowMs();
			}
			return report;
		} finally {
			this.backendChecksInFlight -= 1;
		}
	}

	private async performBackendUpdateCheck(
		silent: boolean,
		reportFailure: boolean,
	): Promise<BackendCheckReport> {
		const observationId = ++this.backendObservationId;
		logger.info(
			`Checking for backend updates... (silent mode: ${silent})`,
			LogFileType.UPDATE_SERVICE,
		);

		try {
			/*
			 * BEFORE anything is compared, and on every check rather than once at
			 * construction: the check is the first thing that runs after the renderer is
			 * listening (the offer appears seconds after the first frame), and this has to
			 * reach a surface. It reports at most once per attempt - the marker is cleared
			 * as soon as it is read - so a periodic check finding nothing left says
			 * nothing (UX U6).
			 */
			await this.reportUnattendedServerUpdate();
			// Handle dev mode case
			if (this.isDevMode) {
				logger.info(
					"Skip backend update check in dev mode unless forced",
					LogFileType.UPDATE_SERVICE,
				);

				if (
					!silent &&
					this.mainWindow &&
					!this.mainWindow.isDestroyed() &&
					this.mainWindow.webContents &&
					!this.mainWindow.webContents.isDestroyed()
				) {
					this.mainWindow.webContents.send(
						"backend-update-dev-mode",
						t("ui.updates.status.dev_mode.backend"),
					);
				}
				return { status: "unavailable", info: null };
			}

			// Check if we have a backend service and get its startup mode
			const startupMode =
				this.backendService?.getStartupMode() ||
				LocalOperatorStartupMode.NOT_STARTED;

			// If the server is not started, there's nothing to update
			if (startupMode === LocalOperatorStartupMode.NOT_STARTED) {
				logger.info(
					"No python server is available, nothing to check or update",
					LogFileType.UPDATE_SERVICE,
				);
				return { status: "unavailable", info: null };
			}

			/*
			 * THE SERVING INSTALL IS READ FIRST, because it is what this check is about, and
			 * THE DRIFT REPAIR IS SETTLED FROM IT BEFORE THE NETWORK GATE BELOW (review
			 * round 1, R3): that repair needs neither the network nor a published release.
			 * Both readings it needs are local - the plan classifies an install on disk, and
			 * `/health` is read from the daemon on this machine - and the skew it acts on is
			 * purely local, so a machine that reports no network must still repair a process
			 * serving code the disk has already replaced. Both reads and the settle therefore
			 * sit above the gate, and only the published-release read sits below it.
			 *
			 * IT WAS NOT, AND THIS IS THE SECOND TIME (QA round 2, MAJOR): the #318
			 * reconciliation onto `main` moved these reads below the network gate, so an
			 * offline machine skipped the whole server check and left a stale daemon serving
			 * with nothing said - the skip sentence was the only line it produced. The
			 * comment here used to claim this ordering while the code did not have it; the
			 * case in `scripts/update-robustness.test.mjs` that names `netIsOnline: false`
			 * with a boot reading older than the install is what pins it now.
			 *
			 * `/health` names the process's version AND the install root it was started
			 * from (`prefix`, with the backend's own `install_kind` beside it), so the
			 * check can judge the install that is actually answering this app instead of
			 * whichever install the app can name from the `local-operator` shim on
			 * `PATH`. Those are different installs on exactly the machines this defect
			 * was reported on: a global uv-tool install at the published version, and an
			 * app-managed environment three releases behind serving the user - the check
			 * compared the first against PyPI, affirmed "up to date", and Settings'
			 * own row printed the second.
			 *
			 * Asked in this order rather than concurrently because both the plan and the
			 * verdict are statements ABOUT this reading, and a machine can rotate its
			 * daemon between two requests.
			 */
			const running = await this.readRunningBackend();
			const runningVersion = running.version;
			const serving = this.readServingInstall(running);
			const plan = await this.resolveBackendUpdatePlan(startupMode, serving);
			// The two readings are the check's own, so the drift and the offer that
			// follows are decided from one snapshot rather than two.
			await this.settleBackendVersionDrift(plan);

			/*
			 * THE SUBJECT OF EVERY SENTENCE THIS CHECK SENDS, resolved HERE - above the
			 * network gate rather than beside the offer - because the skew notice is built
			 * from this pair and that notice is a statement about THIS MACHINE (QA round
			 * 3, Q3-1). Both readings it needs are local: the plan classifies an install
			 * on disk, and the process's own record says which build it loaded. Only the
			 * published release needs the network - and that read is exactly what the gate
			 * below skips - so resolving the pair once, here, is what lets the offline
			 * report and the online one speak about ONE pair instead of two.
			 *
			 * The version the OFFER and the comparison are about: the install that is
			 * SERVING this app when the server named it, which is what an update would
			 * move (`resolveBackendUpdatePlan` resolves exactly that subject, and falls
			 * back to the install the app can name only when the server did not report
			 * one - see its own comment). Read from the plan rather than re-derived here,
			 * so the panel, the installer and the check cannot disagree about which
			 * install this is.
			 *
			 * The running reading stands in when the install reports nothing. That is the
			 * same install rather than a substitute for it: the process executes the code
			 * in the prefix it names, so its reading is the install's version or older
			 * than it, never newer. The gates below are about the absence of a reading,
			 * so a fallback that answered "up to date" from a version nobody could read
			 * would be the one misreading they exist to prevent.
			 *
			 * AND ONLY WHEN THE SERVER NAMED ITS INSTALL, is the subject the install
			 * alone. Without a `prefix` the plan's identity fell back to the shim - the
			 * one install the app can still name a REMEDY for, but not necessarily the
			 * one answering the user - and this read that fallback's version as the
			 * subject, so the check offered an update for an install nothing was serving
			 * while the pane's own row printed the daemon: the reading pair the check
			 * exists to compare was two different installs (review round 1, R3 - the
			 * shape needs a backend older than v0.54.38, the release that added `prefix`
			 * to `/health`).
			 *
			 * What stands in is the NEWER of the two readings, not simply the running
			 * one, and both halves are load-bearing:
			 *
			 * - The running reading has to be able to raise the subject, because
			 *   otherwise the check offers an update while the version the user is
			 *   actually using is already at the published release - R3's own case
			 *   (`/health` 0.56.11, published 0.56.11, shim 0.56.8), where the offer
			 *   contradicted the pane beside it and the remedy it named was for an
			 *   install nothing was serving.
			 * - The named install has to be able to raise it too, because a daemon-only
			 *   subject makes `restart-required` unreachable on this path: with the shim
			 *   at the published release and the daemon behind it, the honest state is
			 *   "nothing to install, the process needs a restart" - and answering
			 *   `available` there offers the reader a remedy (the shim's own installer)
			 *   that is a no-op at the version it is already at, which is the loop this
			 *   check exists to keep out of the panel. The named install is also the only
			 *   reading that can be AHEAD of the published release, which is what keeps a
			 *   source build from being offered its own release.
			 */
			const installVersion = serving.prefix
				? plan.installedInstallVersion
				: newerReading(
						plan.installedInstallVersion,
						runningVersion,
						(candidate, subject) => this.isNewerVersion(candidate, subject),
					);
			const installedVersion =
				installVersion && isReadableVersion(installVersion)
					? installVersion
					: runningVersion;

			/*
			 * A MACHINE THAT REPORTS NO NETWORK IS NOT ASKED FOR RELEASES. The read below
			 * spends a request against the published release, and the operator's log has
			 * this check's own failure beside the
			 * app channel's at the dark-wake instant (`Error fetching from PyPI: Error:
			 * getaddrinfo ENOTFOUND pypi.org`, same second). Skipping leaves the status
			 * `unavailable`, which is what a channel that did not find out reports.
			 *
			/*
			 * AND THIS CHANNEL DOES NOT REPORT THE STATE, even when the check was the
			 * user's: the app channel's ladder reaches the same reading first, fails with
			 * the same code and is what the renderer is answered with, so a report here
			 * would put a second sentence beside it for one condition (review round 2,
			 * R2-1's rule, applied to the other channel).
			 *
			 * THE SKEW IS NOT THAT STATE, and it is reported here (QA round 3, Q3-1).
			 * `unavailable` is a statement about the RELEASE read this machine could not
			 * make, and the app channel owns it; the pair below is a statement about the
			 * install on disk and the build serving this app, both measured locally, and
			 * nothing else in the app carries it. An adopted daemon this app correctly
			 * refuses to move is refused and left serving with nothing said on exactly the
			 * machine where the reader cannot go looking, so the notice goes out before
			 * this return - with `releaseRead` false, because no release was read on this
			 * pass and the panel's sentence may not call an install current it never
			 * compared. The same reading pair, the same window guard and the same silent
			 * rule as the success path: only the fact that the release was NOT read
			 * travels differently.
			 */
			if (!this.networkIsReachable()) {
				logger.info(
					"Skipping the server update check: this machine reports no network right now (net.isOnline() is false). The app channel owns the report; the next scheduled check will try again.",
					LogFileType.UPDATE_SERVICE,
				);
				this.sendBackendSkewNotice({
					installedVersion,
					/*
					 * The serving process's OWN reading, taken here rather than beside the
					 * first read of the pair: `settleBackendVersionDrift` above may have just
					 * restarted the daemon onto the install, and a reading captured before it
					 * would announce a skew a successful repair has already closed.
					 */
					...this.checkBootObservation(installVersion, running),
					observationId,
					silent,
					releaseRead: false,
					/*
					 * The ownership reading is local too, so the offline pass carries it as
					 * well: the control this event may offer must be offered, or withheld,
					 * on exactly the reading an online check uses. An offline machine whose
					 * environment is the app's own still gets its restart.
					 */
					appOwnedEnvironment: this.appOwnsInstall(startupMode, serving),
				});
				return { status: "unavailable", info: null };
			}

			const latestVersion = await this.getLatestPypiVersion(installedVersion);
			// Remembered for the by-hand prompt: that event is produced from a click
			// rather than from a check, and it has to be able to name the published
			// release the user is working towards (review U17).
			if (latestVersion) this.lastPublishedBackendVersion = latestVersion;

			// The install/running pair these gates read is the check's own, resolved
			// ABOVE the network gate (see its comment): only the published release needs
			// the network, so the pair is settled once for both paths rather than
			// re-derived on the one that also has a release to compare against. Which of
			// the two readings is the subject, and why the NEWER one stands in when the
			// server named no install, is argued with the derivation.

			if (!installedVersion || !latestVersion) {
				logger.error(
					"Unable to determine backend versions.",
					LogFileType.UPDATE_SERVICE,
				);
				if (reportFailure) {
					this.sendToRenderer("backend-update-error", {
						/*
						 * The not-ready state earns its own sentence (UX round 1, U1):
						 * PyPI answered and named a release whose files are still
						 * publishing, which is a wait, not a fault — the generic
						 * sentence below reads as an installation problem and sends
						 * the reader to debug one. Same producer-sentence shape as
						 * the unreadable-install branch below. No retry action is
						 * attached: the shared classifier gives authored sentences
						 * no control (it names its own next step), and this sentence
						 * does — check again in a few minutes, from the same control
						 * the reader just used.
						 */
						message:
							installedVersion && this.pendingPypiVersion
								? t("ui.updates.service.release_publishing.message", {
										version: this.pendingPypiVersion,
									})
								: t("ui.updates.panel.service.check_unavailable.message"),
						phase: "check",
						authored: "message",
						logPath: serverUpdateLogPath(),
					});
				}
				return { status: "unavailable", info: null };
			}

			// "Unknown" is not a version older than the latest one - it is the
			// absence of a reading. Treating it as "needs update" is what produced a
			// pip command for a server whose version could not even be read.
			if (installedVersion === "Unknown") {
				logger.error(
					"The installed backend version could not be determined from the health endpoint.",
					LogFileType.UPDATE_SERVICE,
				);
				if (reportFailure) {
					this.sendToRenderer("backend-update-error", {
						message: t("ui.updates.service.version_unknown.message"),
						phase: "check",
						authored: "message",
						logPath: serverUpdateLogPath(),
					});
				}
				return { status: "unavailable", info: null };
			}

			/*
			 * A reading that ARRIVED but cannot be parsed is the same absence as one that
			 * never arrived (QA round 1, Q2): `999.invalid` installed against `0.54.43`
			 * published compared as not-newer - every `NaN` comparison in
			 * `isNewerVersion` is false - and the channel reported `current`, which
			 * affirmed that the whole installation was up to date from a health payload
			 * nobody could read.
			 *
			 * This gate sits AFTER the two branches above, not before them. Both of those
			 * describe an absent reading in its own words - no value at all, and the
			 * `"Unknown"` sentinel that an older server's health payload produces (see
			 * `getInstalledBackendVersion`) - and `isReadableVersion("Unknown")` is
			 * false, so a gate placed above them would answer for exactly the cases they
			 * exist to name and leave both unreachable while claiming they kept their own
			 * message (review round 3, R8). What is left for this gate is the ordinary
			 * case's leftovers: a value that arrived and cannot be parsed.
			 */
			const unreadable = [
				["installed", installedVersion as string | null],
				["published", latestVersion as string | null],
			].filter(([, value]) => !isReadableVersion(value));
			if (unreadable.length > 0) {
				logger.error(
					`Unable to read the ${unreadable
						.map(([which]) => which)
						.join(
							" and ",
						)} server version (installed: ${installedVersion}, published: ${latestVersion}); no status is reported rather than comparing an unreadable reading.`,
					LogFileType.UPDATE_SERVICE,
				);
				if (reportFailure) {
					this.sendToRenderer("backend-update-error", {
						message: t("ui.updates.panel.service.check_unavailable.message"),
						phase: "check",
						authored: "message",
						logPath: serverUpdateLogPath(),
					});
				}
				return { status: "unavailable", info: null };
			}

			/*
			 * THE ONE DECISION, from the one rule that owns it
			 * (`src/main/update-check-verdict.ts`): what this channel may say about the
			 * install serving this app and the process running it. `isNewerVersion` is
			 * handed in rather than re-implemented there, so the app keeps a single
			 * ordering for its update decisions - including the four-part releases the
			 * backend has published.
			 */
			const channel = serverChannelVerdict({
				installVersion,
				runningVersion,
				publishedVersion: latestVersion,
				isNewer: (candidate, subject) =>
					this.isNewerVersion(candidate, subject),
			});
			const shouldUpdate = channel.status === "available";

			// Both readings on one line, deliberately: they disagree in exactly one
			// situation that matters - after an update has landed on disk and before
			// the daemon that serves it has been restarted - and when they do, the
			// check has to be answerable from the log. The install ROOT is on the line
			// too, because the defect this check was reporting on was a comparison
			// against an install that was not the one answering.
			logger.info(
				`Install on disk reports: ${installVersion ?? "no reading"} (at ${serving.prefix ?? "an install the server did not name"}), running backend reports: ${runningVersion ?? "no reading"}, Latest: ${latestVersion}, Update needed: ${shouldUpdate}, Server channel: ${channel.status} (${channel.state}), Startup mode: ${startupMode}`,
				LogFileType.UPDATE_SERVICE,
			);

			logger.info(
				`Installed backend version: ${installedVersion}, Latest: ${latestVersion}, Update needed: ${shouldUpdate}, Startup mode: ${startupMode}`,
				LogFileType.UPDATE_SERVICE,
			);

			/*
			 * THE RUNNING READING THE EVENTS BELOW CARRY, which is deliberately not always
			 * `runningVersion` above: that one is `/health`, which cannot see a process
			 * serving code the disk has already replaced, so a pair taken from it has both
			 * sides equal on the very machine this check is about and the renderer's own
			 * guard then suppresses the notice (review round 2, T1). The process's own
			 * record is the honest side; `eventRunningVersion` owns the rule and the one
			 * case it falls back in.
			 *
			 * Read HERE rather than beside the first reading because the drift repair runs
			 * in between and may have restarted the daemon: this is the process that is
			 * serving when the events are sent, which is what every sentence about the
			 * daemon has to describe.
			 */
			const bootObservation = this.checkBootObservation(
				installVersion,
				running,
			);
			const { eventRunning } = bootObservation;
			if (eventRunning !== runningVersion) {
				logger.info(
					`The events this check sends carry the serving process's own reading: ${eventRunning ?? "no reading"} (the record it booted with), against /health's ${runningVersion ?? "no reading"}`,
					LogFileType.UPDATE_SERVICE,
				);
			}

			if (channel.state === "restart-required") {
				/*
				 * THE INSTALL IS CURRENT AND THE SERVER IS NOT (status
				 * `restart-required`, which earns no affirmation).
				 *
				 * Nothing to install, so there is no offer: the only thing that closes
				 * the gap is a restart of the process serving this app, and the notice
				 * below is the surface that can say so. It is NOT a `current` check:
				 * the whole installation is not up to date while the build the reader is
				 * talking to trails the published release, and saying so was the
				 * contradiction the reported defect produced.
				 */
				logger.info(
					`The install is current (${installedVersion}) and the server serving this app runs ${runningVersion}; a restart of that server picks the installed build up.`,
					LogFileType.UPDATE_SERVICE,
				);
			}
			if (shouldUpdate) {
				logger.info(
					`New backend version available: ${latestVersion} (installed: ${installedVersion})`,
					LogFileType.UPDATE_SERVICE,
				);

				/*
				 * WHAT CHANGED, read before the offer is composed rather than after it
				 * is sent, so the one card a reader decides on carries the whole
				 * question at once - see `readServerReleaseNotes` for why a second
				 * event was refused. Null on every failure, including a machine that
				 * cannot reach GitHub, and the panel then says nothing about the
				 * change instead of saying nothing changed.
				 */
				const releaseNotes = await this.readServerReleaseNotes(latestVersion);

				const combinedRoute = this.resolveCombinedBackendRoute(
					startupMode,
					serving,
					plan,
					running,
				);
				const combinedInstallable = combinedRoute !== null;
				this.combinedServerOfferVersion = combinedInstallable
					? latestVersion
					: null;
				this.combinedServerRoute = combinedRoute;
				const updateInfo: BackendUpdateInfo = {
					combinedInstallable,
					currentVersion: installedVersion,
					latestVersion,
					releaseNotes,
					/*
					 * THE PROCESS'S OWN READING, not `/health`'s (review round 2, T1): the
					 * panel's sentence is "the server you are using is running X until it
					 * restarts", and `/health` answers with the install's own number, so on a
					 * stale daemon it named the build the reader is NOT using. The check's
					 * verdict above still turns on the `/health` pair, which is what decides
					 * whether there is an offer at all; this is the reading every sentence here
					 * is about.
					 */
					runningVersion: eventRunning,
					updateCommand: plan.updateCommand,
					canManageUpdate: plan.canManageUpdate,
					appOwned: plan.appOwned,
					startupMode,
					remedy: plan.remedy,
					detail: plan.detail,
					sourceBuild: plan.sourceBuild,
					nonDisruptive: plan.managedRoute === "entry-point",
					/*
					 * WHO THE APP WOULD RESTART, on the panel where the user decides (UX U9).
					 *
					 * The managed arm's consequence sentence comes from the plan, and the plan is
					 * an INSTALL classification - it cannot know whether the daemon serving this
					 * app is one the app started. On a machine where discovery ADOPTED a server,
					 * the offer therefore promised a restart that cannot happen, and the app's
					 * own completion notice then said the opposite ("Local Operator does not
					 * restart a server it did not start"). The sentence is right for the arm it
					 * was written for; what was missing is the reading that decides it, which the
					 * other two events already carry. It travels here too.
					 */
					restartable: this.backendIsAppOwned(),
					/*
					 * WHETHER THIS PRESS MOVES THE SERVER AT ALL, which is not the same
					 * question as `restartable` above and is not answerable from it.
					 * `restartable` says the daemon reading this app is one the app STARTED;
					 * this says the press would RESTART it. On the harness's generation
					 * layout the install lands in a tree no running process is reading, so
					 * the app installs and announces and the server adopts the new build at
					 * its own next idle - the cost sentence and the install phase's clause
					 * both promised a bounce, and a promise the press does not keep is the
					 * class of copy defect this panel has been reviewed for three times.
					 *
					 * THREE FACTS, and every one of them is already on this panel: the press
					 * runs the app's own publish-and-restart only where the install it would
					 * move is the app's OWN (`appOwnsInstall`, the reading below it); the
					 * global `lop update` route does not bounce anything when its install is
					 * a harness generation (`managedRoute`), and does when the route is the
					 * in-place checkout rebuild; and a daemon this app did not start is never
					 * the app's to move at all. The single case that restarts on a generation
					 * install is a press with nothing left to install - the skew panel's own
					 * control - which is a different offer entirely.
					 */
					restartsServer:
						this.backendIsAppOwned() &&
						(this.appOwnsInstall(startupMode, serving) ||
							plan.managedRoute !== "entry-point"),
					/*
					 * AND WHOSE INSTALL A PRESS WOULD MOVE (design D5), which is the other
					 * ownership reading: `restartable` is true here on a global install too,
					 * where the app supervises a daemon it did not install. The mode alone
					 * cannot answer it either - a GLOBAL_INSTALL launch can be serving from
					 * the app's OWN managed environment, and since #318 landed that arm IS
					 * routed to the publish path below - so the reading is the mode plus the
					 * serving install's own root.
					 */
					appOwnedEnvironment: this.appOwnsInstall(startupMode, serving),
					/* `silent` is the whole difference between the two callers: the periodic
					   and start-up checks pass `true`, the IPC handlers behind the buttons
					   pass `false`. The renderer needs to know which one it is answering,
					   because the by-hand panel's instruction deliberately outlives a
					   background check and is only ended by a check the user asked for
					   (review U12, round 3). */
					manual: !silent,
				};

				logger.info(
					`Sending backend-update-available event with info: ${JSON.stringify(updateInfo)}`,
					LogFileType.UPDATE_SERVICE,
				);
				this.sendToRenderer("backend-update-available", updateInfo);

				return { status: "available", info: updateInfo };
			}

			this.combinedServerOfferVersion = null;
			this.combinedServerRoute = null;
			logger.info(
				`No new backend version available. (installed: ${installedVersion}, latest: ${latestVersion})`,
				LogFileType.UPDATE_SERVICE,
			);

			/*
			 * WHO HEARS THIS, and why a SILENT check can still speak (UX U10).
			 *
			 * A launch and a periodic check are silent, and silence used to swallow this
			 * event along with everything else it suppresses - so the one state with no
			 * other surface to say it (install current, the daemon serving the app a build
			 * behind) was invisible until the user happened to press Check for updates.
			 * That is Q-1's discoverability half surviving Q-1's fix: the launch that
			 * follows such an update ran the check and reached the renderer with nothing.
			 *
			 * So the READINGS decide, not the caller: when the two disagree, this event is
			 * sent even on a silent pass, because the disagreement is the fact no other
			 * surface carries. Everything else a silent check could say stays suppressed,
			 * and the renderer's own guard keeps a pair that agrees silent - so an
			 * equal-reading machine still hears nothing from a launch.
			 *
			 * The two readings here are the SERVING install's and the process's, which is
			 * the pair the notice is about ("the server is on an older build than the
			 * install"): a check that compared an unrelated install and then announced a
			 * skew between it and the daemon would be reporting a disagreement the reader
			 * cannot act on.
			 *
			 * AND THE PROCESS'S SIDE IS ITS OWN RECORD, not `/health` (review round 2,
			 * T1). `/health` answers with the version installed on disk at that moment, so
			 * on the machine this event exists for - a stale process, an install that has
			 * moved under it - both sides of THIS comparison were the same string, the
			 * disagreement was never seen, and a silent launch reached the renderer with
			 * nothing while an adopted daemon (which the app correctly refuses to move) went
			 * on serving the old build unannounced. `eventRunning` is the process's own
			 * reading; the divergence it can now see is what lets a silent pass speak.
			 */
			/*
			 * The two readings, the window guard and the silent rule live in
			 * `sendBackendSkewNotice`, which the network-unavailable path calls too (QA round
			 * 3, Q3-1) - so the pair an offline machine is told about and the pair an online
			 * one is told about are the same construction rather than two.
			 *
			 * AND WHOSE INSTALL A PRESS WOULD MOVE travels with them (design D5), because
			 * this event opens the panel that ACTS: the control it may offer is a
			 * publish-and-restart the app performs only on its own environment, so the
			 * reading that keeps that press off a global install belongs in the same
			 * construction rather than in a second send beside it.
			 */
			this.sendBackendSkewNotice({
				installedVersion,
				...bootObservation,
				observationId,
				silent,
				/*
				 * The published release WAS read on this path - the offer and the
				 * affirmation above both turn on it - so the panel may call the install
				 * current. The offline caller passes false for exactly that reason.
				 */
				releaseRead: true,
				appOwnedEnvironment: this.appOwnsInstall(startupMode, serving),
			});

			/*
			 * `current` or `restart-required`, and never `unavailable`: the three
			 * absences above return before this line, and a check that reached here has
			 * two readable readings and a published release. `restart-required` is what
			 * keeps the whole check's affirmation off a machine whose server trails the
			 * install on disk.
			 */
			return { status: channel.status, info: null };
		} catch (error) {
			logger.error(
				"Error checking for backend updates:",
				LogFileType.UPDATE_SERVICE,
				error,
			);

			if (
				!silent &&
				this.mainWindow &&
				!this.mainWindow.isDestroyed() &&
				this.mainWindow.webContents &&
				!this.mainWindow.webContents.isDestroyed()
			) {
				this.mainWindow.webContents.send("backend-update-error", {
					/*
					 * Cleaned at the source, the same way the app channel's report is:
					 * this channel's real strings are Node errno forms, and a wrapped
					 * one carries the inner `Error: ` prefix into the sentence a person
					 * reads. The renderer maps what is left to a sentence; this is what
					 * keeps that sentence's machine line readable.
					 */
					message: stripErrorPrefixes((error as Error).message),
					phase: "check",
					logPath: serverUpdateLogPath(),
				});
			}

			// A failed check is not "the server is current": the panel's copy and
			// the pip fallback used to be offered either way, and the affirmation
			// used to be earned either way.
			return { status: "unavailable", info: null };
		}
	}

	/**
	 * Update the backend using pip and restart the backend service
	 * @returns Promise resolving to true if update was successful, false otherwise
	 */
	/** The version the bundled environment has installed, via `pip show`. */
	private async readBundledBackendVersion(
		pythonPath: string,
	): Promise<string | null> {
		const probe = await runCommand(
			pythonPath,
			["-m", "pip", "show", "local-operator"],
			{ timeoutMs: 120000, env: this.pythonSpawnEnv(pythonPath) },
		);
		if (probe.exitCode !== 0) {
			logger.warn(
				`pip show local-operator exited ${probe.exitCode}: ${(probe.stderr || probe.stdout).trim()}`,
				LogFileType.UPDATE_SERVICE,
			);
			return null;
		}
		return parsePipShowVersion(probe.stdout);
	}

	/**
	 * Do something about a daemon that booted from a build older than the install.
	 *
	 * WHAT FAILED WITHOUT THIS. The daemon started Sep 16 15:25 loaded build 0.56.2.
	 * The environment under it was updated in place to 0.56.11 the next morning. The
	 * process went on serving 0.56.2 out of memory for the rest of the day, and every
	 * update check called the install current, because the comparison was
	 * installed-against-published and never running-against-installed. Two of the
	 * three readings this needs did not exist, and the third was taken from the wrong
	 * field - see `backend-version-drift.ts` for why `/health` cannot serve as the
	 * RUNNING reading, which is the trap that cost the day.
	 *
	 * WHICH INSTALL IS COMPARED, and the reconciliation this round carries: the
	 * install reading is the plan's, which is #318's `judge the install that serves
	 * the app` - the version on disk at the root the backend named in its `/health`
	 * answer. It landed on `main` while this branch was open and answers the same
	 * question this check's own second reading was invented for, so the two are one
	 * answer now (`driftInstallReading`), and the only thing left for this check to
	 * refuse is a plan reading that is NOT the serving install's own.
	 *
	 * THE ACTION IS THE LIFECYCLE'S OWN RESTART, and ONLY FOR A PROCESS THIS APP
	 * PROCESS HOLDS. `restart()` is `stop(true)` + `start()`, and `stop()` terminates
	 * the generation this process holds - so QA round 1's Q1 is answered by asking
	 * ownership that question rather than by a looser one: for a daemon discovery
	 * ADOPTED (the operator's own mode, 400 rows of their log), `stop()` has nothing
	 * to stop, the pid cannot move, and a "restart" is a re-adoption of the same live
	 * process. That is reported as unrepairable, in those words, instead of being
	 * claimed as repaired (`servingInstallIsAppOwned` states why the process is not
	 * killed by pid instead). Beyond that: nothing is touched while the update flow
	 * is mid-flight, a turn in flight holds the restart unboundedly (see
	 * `driftRestartDecision`), and a pair a restart has OBSERVED to move is not
	 * restarted again.
	 *
	 * Incapable of failing the check, and incapable of being SILENT: every branch
	 * logs, including the ones that do nothing. That last part is not politeness -
	 * the first cut returned before logging anything for any non-stale reading, which
	 * is why sixty-six `APP_BUNDLED_VENV` rows in the operator's log said nothing
	 * while the repair was inert (review round 1, R1 and R7). A check whose verdict
	 * is "the install is current" must not become an error because the daemon could
	 * not be moved onto it - and must not become quiet either.
	 */
	private async settleBackendVersionDrift(plan: {
		installedInstallVersion: string | null;
		installedInstallVersionDescribesServingInstall: boolean;
	}): Promise<void> {
		const serving = this.backendService?.servingInstall() ?? null;
		const readings = serving?.readings ?? servingInstallReadings(null);
		const installReading = driftInstallReading({
			planVersion: plan.installedInstallVersion,
			planDescribesServingInstall:
				plan.installedInstallVersionDescribesServingInstall,
		});
		const drift = backendVersionDrift(
			readings.bootVersion,
			installReading.version,
		);
		if (drift.kind !== "stale") {
			// Nothing to act on - but WHICH nothing, in the log. The deferral count
			// belongs to a skew, so it resets here.
			this.driftDeferrals = 0;
			logger.info(
				`No server version drift to repair: the serving process booted on ${readings.bootVersion ?? "no reading"} and the install reading is ${installReading.version ?? "no reading"} (${installReading.source}); ${DRIFT_ABSENCE_REPORT[drift.reason]}`,
				LogFileType.UPDATE_SERVICE,
			);
			return;
		}

		const pair = `${drift.bootVersion} -> ${drift.installVersion}`;
		if (this.driftRestartedFor === pair) {
			logger.warn(
				`The server is still on ${drift.bootVersion} after being restarted for install ${drift.installVersion}; not restarting it again (a restart that does not move it would become a kill loop every check).`,
				LogFileType.UPDATE_SERVICE,
			);
			return;
		}

		/*
		 * Ordered refusals before the holds, and the work state read ONLY when nothing
		 * before it has already decided: the read is a request to the daemon, and a
		 * daemon this app is not going to restart does not need to be asked whether it
		 * is busy. The ownership answer is the first refusal for that reason - a
		 * daemon this app cannot move must not be interrogated about its turns.
		 */
		const ownership = serving?.owned ?? {
			owned: false,
			because: "there is no server manager to read a record from",
			startedByEarlierAppRun: false,
		};
		const mustAskForWork =
			installReading.source !== "unknown" &&
			ownership.owned &&
			!(this.backendService?.checkIsAutoUpdating() ?? false);
		const workState: ServingWorkState = mustAskForWork
			? ((await this.backendService?.servingWorkState()) ?? "unknown")
			: "idle";

		const decision = driftRestartDecision({
			drift,
			installSource: installReading.source,
			appOwned: ownership.owned,
			workState,
			sessionStreamOpen: this.backendService?.hasOpenSessionStreams() ?? false,
			updateInFlight: this.backendService?.checkIsAutoUpdating() ?? false,
			deferrals: this.driftDeferrals,
		});

		if (!decision.restart) {
			// Only the stream hold is a deferral; every other hold is a refusal or an
			// absence, and one of those must not leave a count that makes the next
			// check restart anyway.
			this.driftDeferrals =
				decision.because === "session-stream-open"
					? this.driftDeferrals + 1
					: 0;
			logger.info(
				`The server serving this app booted on ${drift.bootVersion} while the install reading is ${drift.installVersion} (${installReading.source}); ${driftHoldReport(decision.because, ownership)}`,
				LogFileType.UPDATE_SERVICE,
			);
			return;
		}

		this.driftDeferrals = 0;
		logger.info(
			`The server serving this app booted on ${drift.bootVersion} while the install reading is ${drift.installVersion} (${installReading.source}); restarting it so the installed build serves. This app owns it because ${ownership.because}, and no turn is running in it.`,
			LogFileType.UPDATE_SERVICE,
		);
		const moved = await this.restartBackendForVersionDrift(drift);
		this.recordDriftRestartOutcome(pair, drift, moved);
	}

	/**
	 * What a restart attempt left behind, in the latch and in the log.
	 *
	 * THE LATCH IS THE OBSERVED TRANSITION (QA round 1, Q1c). It used to be set
	 * before the restart, so a "restart" that could not move an adopted daemon
	 * silenced every later check for the rest of the session - the repair going inert
	 * on the strength of a call it had not made. It is now set only for a pair a
	 * restart has been OBSERVED to move, and a restart that did not move the reading
	 * logs the truth and is retried on the next check.
	 *
	 * The retry is bounded rather than unbounded, and the bound is the kill loop the
	 * first cut was pre-empting: a restart that keeps coming back on the same build
	 * WOULD be repeated every check. `DRIFT_STALLED_RESTARTS_BEFORE_HALT` restarts are
	 * spent before the pair is left alone, so one failed repair is retried and a
	 * machine that cannot be moved stops being restarted (review round 1, R1's
	 * five-minute kill loop, answered without the silence).
	 */
	private recordDriftRestartOutcome(
		pair: string,
		drift: { bootVersion: string; installVersion: string },
		moved: boolean,
	): void {
		if (moved) {
			this.driftRestartedFor = pair;
			this.driftStalledFor = null;
			this.driftStalledRestarts = 0;
			return;
		}
		const attempts =
			this.driftStalledFor === pair ? this.driftStalledRestarts + 1 : 1;
		this.driftStalledFor = pair;
		this.driftStalledRestarts = attempts;
		if (attempts < DRIFT_STALLED_RESTARTS_BEFORE_HALT) {
			logger.warn(
				`The server is still on ${drift.bootVersion} after a restart for install ${drift.installVersion}; the next check will try again.`,
				LogFileType.UPDATE_SERVICE,
			);
			return;
		}
		/*
		 * The pair is latched HERE rather than on the attempt, and the sentence says
		 * which of the two it is: a restart that does not move the reading would
		 * otherwise become a kill loop every check.
		 */
		this.driftRestartedFor = pair;
		logger.warn(
			`The server is still on ${drift.bootVersion} after ${attempts} restarts for install ${drift.installVersion}; not restarting it again (a restart that does not move it would become a kill loop every check).`,
			LogFileType.UPDATE_SERVICE,
		);
	}

	/**
	 * Restart the daemon this app holds so the install on disk takes effect.
	 *
	 * `restart()` rather than `start()`, and that is not a style choice:
	 * `startOwned` returns the running state untouched when a generation is already
	 * owned, so a `start()` here would report success while the old process kept
	 * serving - which is the defect, not the repair. `restart()` is the same
	 * stop-then-start the post-install path uses.
	 *
	 * THE CLAIM IS GATED ON THE SETTLED READING, not on the call having been made
	 * (QA round 1, Q1b). The first cut logged `Restarted the server onto the
	 * installed build` before it had observed anything, on a `restart()` that could
	 * not move an adopted daemon at all, and the settled number in the same sentence
	 * (`it booted on 0.56.2`) contradicted the claim in front of it. A message that
	 * asserts a boot that did not happen is worse than no message - it is the shape of
	 * the defect this PR exists to delete - so the sentence is written only from the
	 * successor's own record, and each of the three things that record can say has its
	 * own line: it moved onto the install (the repair), it moved but not onto the
	 * install (its own sentence, review round 2 T3), it did not move (the restart did
	 * not take), or it could not be read yet (nothing is claimed).
	 *
	 * @returns whether the successor's own boot reading differs from the one the
	 * failed repair was about - the only evidence a restart happened, and the only
	 * thing that may latch the pair.
	 */
	private async restartBackendForVersionDrift(drift: {
		bootVersion: string;
		installVersion: string;
	}): Promise<boolean> {
		try {
			const restarted = await this.backendService?.restart();
			if (!restarted) {
				logger.error(
					`The server did not come back after being restarted to pick up install ${drift.installVersion}; it booted on ${drift.bootVersion} and is not serving. The next check will try again.`,
					LogFileType.UPDATE_SERVICE,
				);
				return false;
			}
			/*
			 * What was OBSERVED after, not what was hoped for: the settled reading is the
			 * successor process's own record, and the health probe is a separate fact
			 * from it.
			 */
			const settledBoot =
				this.backendService?.servingInstall().readings.bootVersion ?? null;
			const healthy = await this.checkBackendHealth();
			if (settledBoot === null) {
				logger.warn(
					`The server was restarted to pick up install ${drift.installVersion}, and the successor's own record carries no boot reading yet (was ${drift.bootVersion}); its health probe ${healthy ? "answered" : "did not answer"}. Claiming nothing about which build it came back on, and the next check will read it.`,
					LogFileType.UPDATE_SERVICE,
				);
				return false;
			}
			if (settledBoot === drift.bootVersion) {
				logger.error(
					`The server is still serving ${settledBoot} after the restart meant to move it onto install ${drift.installVersion} (was ${drift.bootVersion}); its health probe ${healthy ? "answered" : "did not answer"}. The restart did not take.`,
					LogFileType.UPDATE_SERVICE,
				);
				return false;
			}
			/*
			 * THE CLAIM IS THAT IT LANDED ON THE INSTALL, not merely that the reading
			 * CHANGED (review round 2, T3). "Moved" was tested as `settledBoot !== drift
			 * .bootVersion`, so a successor that came back on a THIRD build (older than the
			 * install, or newer, or one this check cannot order) was announced as being on
			 * the installed build with the contradiction visible in the same sentence
			 * ("it booted on X (was A, install is B)", X ≠ B). The comparison is against
			 * the install with the codebase's own ordering, and the case that is neither
			 * the old reading nor the install has its own line that claims exactly what the
			 * successor's record shows.
			 */
			const landedOrder = compareVersions(settledBoot, drift.installVersion);
			if (landedOrder === 0) {
				logger.info(
					`Restarted the server onto the installed build: it booted on ${settledBoot} (was ${drift.bootVersion}, install is ${drift.installVersion}) and its health probe ${healthy ? "answered" : "did not answer"}.`,
					LogFileType.UPDATE_SERVICE,
				);
				return true;
			}
			/*
			 * MOVED, BUT NOT ONTO THE INSTALL. Still `true`: the successor's own record
			 * differs from the build the failed repair was about, which is the only evidence
			 * that a restart happened and the only thing that may latch the pair - claiming
			 * otherwise would send the next check back at a process this one just moved.
			 */
			logger.warn(
				`The server was restarted for install ${drift.installVersion} and came back on ${settledBoot} - neither the build it was serving (${drift.bootVersion}) nor the install itself${landedOrder === null ? ", and these two versions cannot be ordered" : landedOrder > 0 ? ", which it is newer than (the install on disk is a downgrade)" : ""}; its health probe ${healthy ? "answered" : "did not answer"}. Not claiming the install is serving; the next check reads the settled pair.`,
				LogFileType.UPDATE_SERVICE,
			);
			return true;
		} catch (error) {
			logger.error(
				"Could not restart the server to pick up the installed build:",
				LogFileType.UPDATE_SERVICE,
				error,
			);
			return false;
		}
	}

	/**
	 * Poll /health until it reports `targetVersion`, bounded by a timeout.
	 *
	 * Returns null when the version never matched (or could not be read), which
	 * the caller reports as a failure rather than as a completed update.
	 */
	private async waitForBackendVersion(
		target: string | null,
		timeoutMs = 60000,
		intervalMs = 2000,
	): Promise<string | null> {
		const deadline = Date.now() + timeoutMs;
		let last: string | null = null;
		while (Date.now() < deadline) {
			const version = await this.getInstalledBackendVersion();
			if (version && version !== "Unknown") {
				last = version;
				if (target == null) return version;
				/*
				 * AT OR PAST the target, the same rule the landing check states (review
				 * R2-1, and the same scenario): the app names the version the CHECK read
				 * off PyPI, and `lop update` installs whatever PyPI has when it RUNS - so
				 * a release published between the offer and the click comes back one past
				 * the string that was asked for, and equality here failed a restart that
				 * had landed ("The server restarted but did not report version 0.56.0"),
				 * one step after the landing rule stopped doing the same thing. An
				 * unorderable reading falls back to equality rather than being accepted:
				 * this cannot order it, so it cannot call it at the target.
				 */
				const order = compareVersions(version, target);
				if (order === null ? version.trim() === target.trim() : order >= 0) {
					return version;
				}
			}
			await new Promise((resolve) => setTimeout(resolve, intervalMs));
		}
		logger.warn(
			`Backend version poll timed out after ${timeoutMs}ms (target ${target ?? "any"}, last seen ${last ?? "none"})`,
			LogFileType.UPDATE_SERVICE,
		);
		return null;
	}

	/**
	 * Whether the daemon serving this app is one the APP may restart.
	 *
	 * The answer decides what the skew notice can tell the user to do about a server
	 * still on the old build: an owned daemon is the app's to bounce (so the sentence
	 * names restarting Local Operator, which is an action), while an adopted one is
	 * not (so the sentence says the app will not, which is a fact about what the
	 * reader should expect). Getting this wrong is not cosmetic - the notice would
	 * tell a user of an app-owned daemon that nothing will ever move it.
	 *
	 * ASKED OF THE SAME RULE THE DRIFT REPAIR USES, and it has to be: this used to be
	 * `!isUsingExternalBackend()`, which is false for every daemon the app ADOPTED -
	 * including the daemon a previous app process started, which is the ordinary
	 * desktop lifecycle. The notice would then tell that reader the app will not
	 * restart a server it did start, while the repair went on and restarted it
	 * (review round 1, R1). One question, one answer, one place to read it
	 * (`servingInstallIsAppOwned`).
	 */
	private backendIsAppOwned(): boolean {
		return this.backendService?.servingInstall().owned.owned ?? false;
	}

	/**
	 * The platform whose install layout and swap mechanism apply.
	 *
	 * A FIELD rather than `process.platform` at each use, because the Windows route
	 * has to be contract-testable off Windows: the fixtures drive the same shipped
	 * press with this set to `"win32"` and a synthetic install tree.
	 */
	serverUpdatePlatform: NodeJS.Platform = process.platform;

	/**
	 * The serving backend's advertised `features.update` level from `/v1/capabilities`.
	 *
	 * Reads the same capability route and `result.features` envelope every other
	 * capability gate uses (`DesktopNotifier`, `desktop-feed`, `main-locale`).
	 * Fails closed to 0 - no 200, no envelope, no answer - so a check against a
	 * backend that cannot advertise the capability keeps today's manual-required
	 * refusal rather than offering a swap it may not be able to undo.
	 */
	private async readUpdateCapabilityLevel(
		backend: Pick<BackendServiceManager, "requestDesktop"> | null = this
			.backendService,
	): Promise<number> {
		if (!backend) return 0;
		try {
			const response = await backend.requestDesktop({ op: "capabilities" });
			if (response?.status !== 200) return 0;
			const body = response.body as {
				result?: { features?: Record<string, unknown> };
			} | null;
			return updateFeatureLevel(body?.result?.features);
		} catch {
			return 0;
		}
	}

	/**
	 * Wait for the fleet this app can see to go idle, or refuse the rebuild.
	 *
	 * THE ONE REMAINING GATE, AND IT GUARDS THE ONE ROUTE THAT CAN CUT A TURN. This
	 * used to stand in front of every restart and every in-place install. The
	 * operator's directive of 2026-09-29 removed it from the RESTART legs - a
	 * daemon bounce cuts no turns, because session runtimes are detached and
	 * converge onto the new build at their own next idle (see the module head in
	 * `backend/fleet-drain.ts`) - so what is left is the route it still has to
	 * guard: the checkout REBUILD's install leg, which rewrites a tree a live
	 * runtime is reading (`update-install.ts`). There the operator's rule stands:
	 * nothing kills runtimes en masse, so the app waits for the fleet to drain
	 * before the rebuild starts, and REFUSES with a remedy at the end of its
	 * budget rather than cutting off a turn on a timer.
	 *
	 * WHY THE MANAGER'S OWN READERS. `servingWorkState` is the app's existing
	 * busy signal (see `servingWorkStateFromSessions`) and `servingSessionFleet`
	 * is the same route with the rows kept; this method adds the WAIT and the
	 * refusal, not a second notion of what is running.
	 *
	 * A REFUSAL, NOT A FAILURE: it answers the press with the sentence that says
	 * what the app was waiting for, on the same channel the other refusals use
	 * (`backend-update-error`), and the install it guarded does not happen.
	 *
	 * @returns true when the fleet drained (or nothing is running in it), false
	 *   when the update was refused and the caller must not proceed
	 */
	private async drainFleetForUpdate(input: {
		backend: BackendServiceManager;
		/** The command a reader could run by hand instead, when the plan names one. */
		command: string | null;
	}): Promise<boolean> {
		const { backend } = input;
		/*
		 * ONE LEDGER, KEPT EVEN THOUGH A PRESS NOW DRAINS AT MOST ONCE. It was written
		 * for the rebuild press's TWO drains - the install leg's and the restart
		 * leg's - because a per-drain budget let one press wait twice the ten minutes
		 * the panel promised (review round 1, m2). The operator's directive removed
		 * the restart-leg drains, so the only spender left is the rebuild install leg;
		 * the spend is still recorded and still subtracted, because it is the seam the
		 * wait is driven through (`fleetDrainSpentMs` in the fixtures) and the promise
		 * the draining copy makes is about the press, however many waits it turns out
		 * to contain.
		 */
		const spentMs = this.fleetDrainSpentMs;
		const remainingMs = Math.max(0, this.fleetDrainBudgetMs - spentMs);
		const outcome: FleetDrainOutcome = await waitForFleetIdle({
			readWorkState: () => backend.servingWorkState(),
			readRoster: () => backend.servingSessionFleet(),
			// The transport's own reading of WHY an unreadable roster was
			// unreadable, read only if a refusal is composed from one.
			readUnreadableReason: () => backend.fleetReadFailureReason(),
			sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
			now: () => Date.now(),
			budgetMs: remainingMs,
			pollMs: this.fleetDrainPollMs,
			/*
			 * The panel is told the update is WAITING, and it is told before the
			 * first poll rather than after the tenth: a press that means to install
			 * and instead sits still for minutes is the silence this panel's copy
			 * exists to remove. The ELAPSED reading travels with it (design D3): a
			 * ten-minute wait with nothing moving on the frame is indistinguishable
			 * from a hung app, and `waitedMs` is the one number the app already has.
			 */
			onWait: (elapsedMs) => {
				this.sendToRenderer("backend-update-progress", {
					phase: "draining",
					waitedMs: spentMs + elapsedMs,
				});
				logger.info(
					`Update waiting for the fleet to drain before the rebuild may start (${Math.round(elapsedMs / 1000)}s so far)`,
					LogFileType.UPDATE_SERVICE,
				);
			},
		});
		this.fleetDrainSpentMs = spentMs + outcome.waitedMs;
		if (outcome.kind === "drained") {
			logger.info(
				`The fleet is idle (${outcome.fleet} session(s) on the roster, ${outcome.waitedMs}ms waited); the rebuild may start`,
				LogFileType.UPDATE_SERVICE,
			);
			return true;
		}
		const message = fleetDrainRefusalSentence(outcome);
		/*
		 * THE COMMAND IS ITS OWN FIELD (design D2). It used to be a clause inside the
		 * sentence, printed with literal backticks, so the one panel that TELLS the
		 * reader to run something was the one that did not offer the copy affordance
		 * its sibling manual panel has had all along. The sentence stays the log's
		 * line; the panel renders this as a code block.
		 */
		const command = input.command ?? null;
		/*
		 * THE PRESS'S TOTAL, NOT THIS LEG'S (review round 2, R2-m1 = design D9). The
		 * ledger above is one budget for the whole press (round 1, m2), so a rebuild
		 * can spend minutes in the install leg and reach this refusal with a leg of
		 * ~0 - and the panel the reader is looking at has been showing the PRESS's
		 * total all along (`draining`'s `spentMs + elapsedMs`). Reporting the leg made
		 * the app say "waited 1 minute" after a ten-minute press, about the same wait
		 * it had just counted to 9m 30s on screen.
		 */
		const pressWaitedMs = spentMs + outcome.waitedMs;
		logger.warn(
			`Refusing to install: the fleet did not drain in ${pressWaitedMs}ms (${outcome.because}, ${outcome.busy.length} mid-turn, this leg spent ${outcome.waitedMs}ms). ${message}${command ? ` By hand: ${command}` : ""}`,
			LogFileType.UPDATE_SERVICE,
		);
		this.sendToRenderer("backend-update-error", {
			message,
			phase: "update",
			authored: "message",
			logPath: serverUpdateLogPath(),
			/*
			 * WHAT WAS WAITED FOR, and the choice made instead of forcing: this is
			 * what lets the panel paint a HELD-BACK update rather than a failed one
			 * (review round 1, D1) and put the sessions it waited for, and the
			 * command that skips the wait, where a reader can act on them.
			 */
			refusal: {
				because: outcome.because,
				waitedMs: pressWaitedMs,
				command,
				credentialsRefused: outcome.credentialsRefused === true,
			},
		});
		return false;
	}

	/**
	 * Put back the runtimes a restart displaced, and say what came back.
	 *
	 * Step 5 of the host tool's own order (`~/tools/lop-fleet-update`): the app
	 * snapshots the fleet, moves the server, and then re-engages what the move
	 * displaced - the unwatched `daemon`-kind sessions in particular, which nothing
	 * else revives. `reengageDisplacedSessions` owns the retire wait and the
	 * ordering rules.
	 *
	 * BEST EFFORT AND NEVER A BLOCKER: a displace list that will not come back is a
	 * logged fact rather than a failed update. That is deliberate - a `warm` the
	 * daemon refuses must not turn a landed update into an error panel.
	 *
	 * THE RESULT IS RETURNED FOR THE COMPLETION'S COUNT (2026-09-29): the caller
	 * reads `stillResident` - the pre-swap runtimes still resident in the freshest
	 * read at the wait's end, which in the ordinary flow are the sessions still on
	 * the old build - into `sessionsOnOldBuild`. It is a liveness reading rather
	 * than a build read (the field's own docblock names the one narrow over-count).
	 * A failure here answers null and the count is reported as not measured, so
	 * the notice degrades to the numberless sentence rather than inventing a zero.
	 */
	private async reengageFleetAfterRestart(
		backend: BackendServiceManager,
		before: readonly FleetRosterRow[],
	): Promise<FleetReengageResult | null> {
		try {
			const result = await reengageDisplacedSessions({
				before,
				readRoster: () => backend.servingSessionFleet(),
				engage: (row) => this.engageSessionRuntime(backend, row),
				sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
				now: () => Date.now(),
				graceMs: this.fleetRetireGraceMs,
				settleMs: this.fleetRetireSettleMs,
				retirePollMs: this.fleetDrainPollMs,
				log: (line) => logger.info(line, LogFileType.UPDATE_SERVICE),
			});
			if (result.displaced.length === 0) {
				/*
				 * NOTHING WAS DISPLACED is not the same statement as NOTHING LEFT TO DO
				 * (review round 2, R2-M2). A pre-swap runtime that declined to retire
				 * because it had work - the idle-gated arm, which no clock in this wait can
				 * bound - is still resident at every read, so it is never "displaced" and
				 * never engaged; it leaves when its turn ends, which is after this app has
				 * stopped watching. Saying so is the difference between a log that records
				 * what the app saw and one that claims the fleet was intact - and the same
				 * reading is exactly what the completion's count carries.
				 */
				if (result.stillResident.length > 0) {
					logger.info(
						`Nothing was displaced after the restart; ${result.stillResident.length} pre-swap runtime(s) were still resident when the wait ended (${result.stillResident
							.map((row) => row.sessionId)
							.join(", ")}) and will go cold on their own schedule`,
						LogFileType.UPDATE_SERVICE,
					);
				}
				return result;
			}
			if (result.failed.length > 0) {
				logger.warn(
					`${result.failed.length} displaced session(s) did not come back after the restart: ${result.failed
						.map((row) => `${row.sessionId} (${row.reason})`)
						.join(", ")}`,
					LogFileType.UPDATE_SERVICE,
				);
			}
			return result;
		} catch (error) {
			logger.warn(
				`Could not re-engage the sessions a restart displaced: ${error instanceof Error ? error.message : String(error)}`,
				LogFileType.UPDATE_SERVICE,
			);
			return null;
		}
	}

	/**
	 * Start one session's runtime again, without submitting anything to it.
	 *
	 * THE APP'S OWN PATH FOR OPENING A SESSION (review round 2, R2-M1, which is the
	 * finding that this call was a no-op against the shipped daemon). What this used
	 * to do - post `sessions.watch` with a freshly generated subscription id and then
	 * post `sessions.warm` - breaks BOTH preconditions the two routes carry:
	 *
	 * - **The lease must name a subscription the bridge KNOWS.** The id is minted
	 *   server-side by an events subscription (`DesktopSessionBridge.subscribe`) and
	 *   `watch` looks it up in that table, raising `KeyError` for one it has never
	 *   seen - which the route ladder answers as a **404**, one request before the
	 *   warm. A random id therefore never leased anything, and the engage reported
	 *   "did not answer" about a call it could have known would fail.
	 * - **A warm only survives while something else holds the bridge.** The bridge is
	 *   reference-counted by IN-FLIGHT REQUESTS; a warm issued while nothing holds it
	 *   is cancelled the moment its own request returns (`routes/desktop_sessions.py`'s
	 *   `warm` docstring, pinned by
	 *   `tests/unit/server/test_desktop_sessions.py::test_a_warm_survives_its_own_request_while_a_subscriber_holds_the_bridge`).
	 *   The renderer's panel path works because a mounted `SessionPanel` holds an
	 *   EVENTS STREAM for its whole life; a one-shot warm from main held nothing, so
	 *   the 200 said the call was admitted, not that a runtime exists.
	 *
	 * So the engage is what CLICKING THE SESSION does, through the app's own relay:
	 * hold the session's events stream, take the subscription id its `open` frame
	 * carries, lease that id as a VISIBLE watch (a live visible lease is what CREATES
	 * residency for a cold session - `DesktopSessionBridge.refresh_watch`), warm it,
	 * and keep holding until the roster says the runtime is there.
	 * `session-engage.ts` owns that rule and the evidence each leg rests on.
	 *
	 * AND THE BOOLEAN IS A CLAIM ABOUT THE MACHINE, not about a status code: every
	 * route on this path answers 200 to a call it will not act on, so what decides the
	 * outcome is the same roster read the fleet gate uses (`sessionHasRuntime`). The
	 * caller's "re-engaged N of M" log line is worth exactly that much.
	 *
	 * `visible: true` IS ONLY SAFE WHERE A PRESENCE RECORD EXISTS. The runtime prefers
	 * this app's machine-wide presence record and falls back to exactly this
	 * per-connection flag (`session/runtime/server.py::_desktop_visible`), so on a
	 * machine with no record the app is telling a session's runtime that somebody is
	 * looking at a session nobody has open - which can suppress a banner for it
	 * (`_visible_attach_surfaces`). It is kept because the lease-driven warm requires
	 * a VISIBLE lease (`_lease_warm_loop`), and it is the flag the renderer's own beat
	 * sends for a session it really is showing.
	 *
	 * NOT `sessions.message`, deliberately: a message would admit a turn in every
	 * conversation this machine holds, which is work and spend the user did not ask
	 * for - and since the operator's directive removed the restart-leg drains
	 * (2026-09-29), a re-engaged session may legitimately have been mid-turn when
	 * the server moved: a daemon bounce cuts no turns, and the session's own turn
	 * kept running in its detached runtime. This call starts a runtime; it never
	 * touches a turn.
	 */
	private async engageSessionRuntime(
		backend: BackendServiceManager,
		row: FleetRosterRow,
	): Promise<boolean> {
		const relay = backend.getStreamRelay();
		return await engageSessionThroughStream({
			sessionId: row.sessionId,
			subscribe: (sessionId, emit) =>
				relay.subscribe({ sessionId }, (event) => {
					if (event.kind === "data") {
						emit({ kind: "data", data: event.data });
						return;
					}
					if (event.kind === "error") {
						emit({ kind: "error", detail: event.detail });
						return;
					}
					emit({ kind: "end" });
				}),
			unsubscribe: (streamId) => relay.unsubscribe(streamId),
			watch: (subscriptionId) =>
				backend.requestDesktop({
					op: "sessions.watch",
					sessionId: row.sessionId,
					subscriptionId,
					visible: true,
					canNotify: false,
				}),
			warm: (sessionId) =>
				backend.requestDesktop({ op: "sessions.warm", sessionId }),
			hasRuntime: async () =>
				sessionHasRuntime(await backend.servingSessionFleet(), row.sessionId),
			sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
			now: () => Date.now(),
			openMs: this.sessionEngageOpenMs,
			beatMs: this.sessionEngageBeatMs,
			holdMs: this.sessionEngageHoldMs,
			log: (line) => logger.info(line, LogFileType.UPDATE_SERVICE),
		}).then((outcome) => {
			if (!outcome.engaged) {
				logger.warn(
					`The re-engage of ${row.sessionId} did not start a runtime: ${outcome.reason ?? "no reason given"}`,
					LogFileType.UPDATE_SERVICE,
				);
			}
			return outcome.engaged;
		});
	}

	/**
	 * The fleet as it is now, for the before/after pair a restart is judged on.
	 *
	 * Null is a roster that could not be read, and every caller treats it as "no
	 * snapshot": a re-engage with no `before` has nothing to put back, and
	 * inventing one would re-engage sessions that were never displaced.
	 */
	private async readFleetSnapshot(
		backend: BackendServiceManager,
	): Promise<FleetRosterRow[] | null> {
		return backend.servingSessionFleet();
	}

	/**
	 * The serving process's own record, both fields from ONE read.
	 *
	 * The post-swap move proof compares an instance token against the pre-swap
	 * one, and a pair assembled from two reads can straddle a republish (a new
	 * instance under the OLD version string, or the reverse) - so the two fields
	 * come out of a single `servingInstall()` call, which reads the record file
	 * once. Absence is both-fields-null, never a papered-over reading: a record
	 * that could not be read proves nothing and the verdict says so.
	 */
	private servingRecordReadings() {
		return (
			this.backendService?.servingInstall().readings ??
			servingInstallReadings(null)
		);
	}

	private clearAttachedPromotion(): void {
		if (!this.attachedPromotion) return;
		clearTimeout(this.attachedPromotion.timer);
		if (this.attachedPromotion.pollTimer) {
			clearInterval(this.attachedPromotion.pollTimer);
		}
		this.attachedPromotion = null;
	}

	/** A stable install scope identifies the pointer, not which generation booted. */
	private isAttachedPromotionSettled(
		promotion: NonNullable<UpdateService["attachedPromotion"]>,
		current: ReturnType<typeof readInstallIdentity>,
		record: ReturnType<UpdateService["servingRecordReadings"]>,
	): boolean {
		return (
			current.version === promotion.version &&
			current.venvPrefix === promotion.promotedPrefix &&
			this.backendService?.getStatusSnapshot().state === "attached" &&
			record.installKind === "uv-tool" &&
			record.prefix === promotion.promotedPrefix &&
			record.bootVersion === promotion.version &&
			!!record.instanceId &&
			record.instanceId !== promotion.previousInstance
		);
	}

	private isAttachedPromotionStillBehind(
		promotion: NonNullable<UpdateService["attachedPromotion"]>,
		current: ReturnType<typeof readInstallIdentity>,
		record: ReturnType<UpdateService["servingRecordReadings"]>,
	): boolean {
		const currentVersion = current.version ?? null;
		return (
			!!current.venvPrefix &&
			installPointerPath(current.realPath ?? null) === promotion.currentEntry &&
			this.backendService?.getStatusSnapshot().state === "attached" &&
			record.installKind === "uv-tool" &&
			(record.prefix === promotion.previousPrefix ||
				installPointerPath(join(record.prefix, "bin", "local-operator")) ===
					promotion.currentEntry) &&
			!!record.instanceId &&
			record.bootVersion !== null &&
			currentVersion !== null &&
			compareVersions(record.bootVersion, currentVersion) === -1
		);
	}

	/**
	 * When an owned server's background rollover grace expires without proving a
	 * new instance_id, verify `/health` before deciding what to do:
	 * - If the server converged right as the deadline fired, report settled.
	 * - If the server is STILL healthy (`/health` 200), never kill live sessions;
	 *   end convergence and let the honest skew notice offer a user-triggered restart.
	 * - Only if the server is dead/unreachable, fall back to `backend.restart()`.
	 */
	private async handleOwnedPromotionTimeout(
		promotion: NonNullable<UpdateService["attachedPromotion"]>,
	): Promise<void> {
		const stopped = () => this.disposed || this.overnightQuitBegan;
		if (stopped()) return;
		const emitConvergenceEnded = (
			current: ReturnType<typeof readInstallIdentity>,
			record: ReturnType<UpdateService["servingRecordReadings"]>,
			settled: boolean,
		) => {
			if (stopped()) return;
			const stillBehind = this.isAttachedPromotionStillBehind(
				promotion,
				current,
				record,
			);
			this.sendToRenderer("backend-update-not-available", {
				version: current.version ?? null,
				installScope: promotion.currentEntry,
				runningVersion: settled || stillBehind ? record.bootVersion : null,
				bootVersionVerified: settled,
				observationId: ++this.backendObservationId,
				observationOnly: true,
				convergenceEnded: true,
				restartable: this.backendIsAppOwned(),
				appOwnedEnvironment: false,
			});
		};

		const latestRecord = this.servingRecordReadings();
		const latestCurrent = readInstallIdentity(promotion.currentEntry);
		const settledNow = this.isAttachedPromotionSettled(
			promotion,
			latestCurrent,
			latestRecord,
		);
		if (settledNow) {
			emitConvergenceEnded(latestCurrent, latestRecord, true);
			return;
		}
		let healthy = false;
		let healthCheckFailed = false;
		try {
			healthy = await this.checkBackendHealth();
		} catch (error) {
			healthCheckFailed = true;
			logger.warn(
				`Owned server background rollover health check failed: ${String(error)}`,
				LogFileType.UPDATE_SERVICE,
			);
		}
		if (stopped()) return;

		const backend = this.backendService;
		if (
			!healthCheckFailed &&
			!healthy &&
			backend &&
			!backend.isUsingExternalBackend() &&
			!this.serverUpdateInFlight
		) {
			logger.warn(
				`Owned server background rollover to ${promotion.version} timed out and /health is unreachable; falling back to restart.`,
				LogFileType.UPDATE_SERVICE,
			);
			try {
				await backend.restart({ stopGraceMs: UPDATE_RESTART_STOP_GRACE_MS });
			} catch (error) {
				logger.warn(
					`Owned server background rollover fallback restart failed: ${String(error)}`,
					LogFileType.UPDATE_SERVICE,
				);
			}
			if (stopped()) return;
			const postRecord = this.servingRecordReadings();
			const postCurrent = readInstallIdentity(promotion.currentEntry);
			const postSettled = this.isAttachedPromotionSettled(
				promotion,
				postCurrent,
				postRecord,
			);
			emitConvergenceEnded(postCurrent, postRecord, postSettled);
			return;
		}
		if (healthy) {
			logger.info(
				"Owned server background rollover grace elapsed while /health still answers 200; keeping the live server running without restarting it.",
				LogFileType.UPDATE_SERVICE,
			);
		}
		emitConvergenceEnded(latestCurrent, latestRecord, false);
	}

	/** Observes the existing attachment probe; this never starts, restarts or probes a daemon. */
	observeAttachedPromotion(expired = false): void {
		const promotion = this.attachedPromotion;
		if (!promotion) return;
		const record = this.servingRecordReadings();
		const current = readInstallIdentity(promotion.currentEntry);
		const settled = this.isAttachedPromotionSettled(promotion, current, record);
		if (!settled && !expired) return;
		if (!settled && expired && promotion.owned) {
			this.clearAttachedPromotion();
			void this.handleOwnedPromotionTimeout(promotion).catch((error) => {
				logger.warn(
					`Owned background rollover timeout handling failed: ${String(error)}`,
					LogFileType.UPDATE_SERVICE,
				);
			});
			return;
		}
		const currentVersion = current.version ?? null;
		// Another promotion can move the same pointer before this deadline. Report
		// the current comparison, but only for a boot we can place in this install.
		const stillBehind = this.isAttachedPromotionStillBehind(
			promotion,
			current,
			record,
		);
		this.clearAttachedPromotion();
		const payload: BackendUpdateStatus = {
			version: currentVersion,
			installScope: promotion.currentEntry,
			runningVersion: settled || stillBehind ? record.bootVersion : null,
			bootVersionVerified: settled,
			observationId: ++this.backendObservationId,
			observationOnly: true,
			convergenceEnded: true,
			restartable: promotion.owned ? this.backendIsAppOwned() : false,
			appOwnedEnvironment: false,
		};
		this.sendToRenderer("backend-update-not-available", payload);
	}

	private beginAttachedPromotion(input: {
		report: UpdateReport | null;
		before: string | null;
		after: string | null;
		currentEntry: string | null;
		record: ReturnType<UpdateService["servingRecordReadings"]>;
		previousInstance: string | null;
		owned?: boolean;
	}): boolean {
		const { report, before, after, currentEntry, record, previousInstance } =
			input;
		const owned = input.owned === true;
		const retry = report?.serveRetries;
		if (
			!after ||
			!before ||
			compareVersions(before, after) !== -1 ||
			!currentEntry ||
			!retry ||
			report.ok !== true ||
			report.install_version !== after ||
			report.target !== after ||
			record.installKind !== "uv-tool" ||
			record.bootVersion !== before ||
			!record.instanceId ||
			record.instanceId !== previousInstance ||
			(owned && record.reloadable === false) ||
			!retry.serving.some(
				(row) =>
					row.instanceId === record.instanceId &&
					row.bootVersion === record.bootVersion &&
					row.prefix === record.prefix,
			)
		)
			return false;
		const current = readInstallIdentity(currentEntry);
		// The repair receipt could cover another installation. Bind its promotion to
		// the same current entry this press used to verify the on-disk version.
		if (
			current.version !== after ||
			!current.venvPrefix ||
			current.venvPrefix !== join(retry.generation, "tools", "local-operator")
		)
			return false;
		this.clearAttachedPromotion();
		const timer = setTimeout(
			() => this.observeAttachedPromotion(true),
			this.attachedPromotionGraceMs,
		);
		timer.unref();
		let pollTimer: ReturnType<typeof setInterval> | null = null;
		if (owned) {
			pollTimer = setInterval(
				() => this.observeAttachedPromotion(false),
				this.ownedPromotionPollMs,
			);
			pollTimer.unref();
		}
		this.attachedPromotion = {
			version: after,
			previousPrefix: record.prefix,
			promotedPrefix: current.venvPrefix,
			currentEntry,
			previousInstance: record.instanceId,
			startedId: this.backendObservationId + 1,
			owned,
			timer,
			pollTimer,
		};
		return true;
	}

	/**
	 * The pre-swap rows still resident in a fresh read, or null when unreadable.
	 *
	 * The liveness count's own arithmetic, in one place because two callers need
	 * it in different shapes (the restart fallback counts from this, the moved
	 * path's fallback counts THROUGH it). A read that could not be taken is null
	 * rather than an empty set: "nothing resident" would be a measured zero, and
	 * an unanswered roster is not a measurement. A cold row (an empty
	 * `liveState`, the catalogue's spelling for a session with no runtime) is not
	 * resident - `isLiveRow` owns that rule, the same one the engagement diff
	 * uses.
	 */
	private stillResidentRows(
		before: readonly FleetRosterRow[],
		after: readonly FleetRosterRow[] | null,
	): FleetRosterRow[] | null {
		if (after === null) return null;
		const liveNow = new Set(
			after.filter((row) => isLiveRow(row)).map((row) => row.sessionId),
		);
		return before.filter((row) => isLiveRow(row) && liveNow.has(row.sessionId));
	}

	/**
	 * The BUILD-accurate straggler count: runtimes not on the build the server
	 * is on, from the machine's runtime roster, or null when it did not answer.
	 *
	 * THIS IS THE PRIMARY CENSUS since 2026-09-30 (design §5): `GET
	 * /v1/desktop/runtimes?probe=false` returns one row per live runtime with the
	 * `build_version` the runtime's own record (or boot record) carries, so the
	 * count answers the question the notice's sentence makes - "still on the old
	 * version" - from a build reading rather than from a liveness proxy. An empty
	 * `build_version` is UNKNOWN and is not counted (the roster journal's own
	 * rule), and a row whose build equals the current one has already rolled.
	 *
	 * Null (unreadable body, non-200, a transport failure, or no current build to
	 * compare against) sends the caller to the liveness fallback; the failure is
	 * logged here, where the transport error is still in hand. The read is
	 * deliberately per-call rather than cached: it is the one reading whose whole
	 * point is that it moves as runtimes roll, so every completion asks the
	 * machine again. A notice-reopen re-read is NOT wired (review round 1's A1):
	 * no renderer->main census channel exists yet, so the count travels with the
	 * completion it was measured for - recorded as deferred on the PR rather
	 * than claimed here.
	 */
	private async readRuntimeCensus(
		backend: BackendServiceManager,
		current: string | null,
	): Promise<number | null> {
		try {
			const response = await backend.requestDesktop({ op: "runtimes.list" });
			if (response.status !== 200) {
				logger.info(
					`Runtime roster did not answer (${response.status}); the straggler count falls back to the liveness reading`,
					LogFileType.UPDATE_SERVICE,
				);
				return null;
			}
			const count = runtimeStragglerCount(response.body, current);
			if (count === null) {
				logger.info(
					"Runtime roster answered with no usable rows; the straggler count falls back to the liveness reading",
					LogFileType.UPDATE_SERVICE,
				);
			}
			return count;
		} catch (error) {
			logger.info(
				`Runtime roster read failed (${error instanceof Error ? error.message : String(error)}); the straggler count falls back to the liveness reading`,
				LogFileType.UPDATE_SERVICE,
			);
			return null;
		}
	}

	/**
	 * The straggler count and where it came from: build first, liveness second.
	 *
	 * The build count (`readRuntimeCensus`) is the primary. When the roster does
	 * not answer, the fallback is the EXISTING liveness reading, in whichever
	 * shape the path already has it: the restart fallback passes the rows its own
	 * post-restart read found resident (`resident`), while the moved path passes
	 * the pre-update snapshot (`before`) and this takes one fresh fleet read to
	 * count it. A path with neither - no snapshot, or a fleet read that failed -
	 * answers null/null, which the notice renders as the numberless sentence: a
	 * count that cannot be measured is not a zero.
	 *
	 * The source travels with the count for the RECORD, and for any later reader
	 * that needs to know how it was measured - it does not choose the notice's
	 * words. The notice keeps ONE session-family sentence for both sources
	 * (designer copy consult, 2026-09-30: the producer's vocabulary belongs in
	 * the payload field, never in the reader's sentence), so a build count is not
	 * printed as "N runtimes" and the liveness reading's documented over-count
	 * rides the field beside the count instead of changing the sentence.
	 */
	private async readStragglerCensus(input: {
		backend: BackendServiceManager;
		/** The build the server is on now: the comparison's right side. */
		current: string | null;
		/** Pre-swap rows from before the update, for a fresh liveness count. */
		before?: readonly FleetRosterRow[] | null;
		/** Resident rows this path's own read already found. */
		resident?: FleetRosterRow[] | null;
	}): Promise<{
		count: number | null;
		source: "build" | "liveness" | null;
	}> {
		const build = await this.readRuntimeCensus(input.backend, input.current);
		if (build !== null) return { count: build, source: "build" };
		let resident: FleetRosterRow[] | null;
		if (input.resident !== undefined) {
			resident = input.resident;
		} else if (input.before != null) {
			resident = this.stillResidentRows(
				input.before,
				await this.readFleetSnapshot(input.backend),
			);
		} else {
			resident = null;
		}
		if (resident === null) return { count: null, source: null };
		logger.info(
			`Straggler count from the liveness reading: ${resident.length} pre-swap session(s) still resident`,
			LogFileType.UPDATE_SERVICE,
		);
		return { count: resident.length, source: "liveness" };
	}

	/**
	 * The restart fallback's tail for a generation install: ONE read, the
	 * engage, and the resident set - no retire wait (2026-09-30).
	 *
	 * WHY THERE IS NO WAIT HERE. The rebuild route's `reengageDisplacedSessions`
	 * waits for the pre-swap set to retire because a rebuild rewrites the tree a
	 * runtime is reading, so runtimes really do die under it and the wave takes
	 * ~35 s to pass. A serve restart displaces nothing by itself - session
	 * runtimes are detached and survived the bounce (they retire on their own
	 * build check, whenever their next idle is) - and the measured ordinary shape
	 * was an idle-gated fleet that never moved, so the wait burned its full 60 s
	 * grace for an engage it never performed. The re-engage opportunity it
	 * represented is idle's job now (the 2026-09-29 directive), and the honest
	 * statement replaces the wait: engage only the sessions THIS read shows
	 * without a runtime, and count the rest as still resident.
	 *
	 * IDEMPOTENT BY THE SAME READ: the engage set is the difference the one read
	 * shows, so a runtime that came back on its own is never spawned twice.
	 * Returns null when the read could not be taken - not measured, which the
	 * census and the caller's log both carry as such.
	 */
	private async engageDisplacedAfterFallbackRestart(
		backend: BackendServiceManager,
		snapshot: readonly FleetRosterRow[] | null,
	): Promise<FleetRosterRow[] | null> {
		if (snapshot === null) return null;
		if (snapshot.length === 0) return [];
		const after = await this.readFleetSnapshot(backend);
		const displaced = displacedSessions(snapshot, after);
		const engaged: string[] = [];
		const failed: { sessionId: string; reason: string }[] = [];
		for (const row of displaced) {
			try {
				if (await this.engageSessionRuntime(backend, row))
					engaged.push(row.sessionId);
				else
					failed.push({
						sessionId: row.sessionId,
						reason: "the server did not take the engage",
					});
			} catch (error) {
				failed.push({
					sessionId: row.sessionId,
					reason: error instanceof Error ? error.message : String(error),
				});
			}
		}
		logger.info(
			`Re-engaged ${engaged.length} of ${displaced.length} session(s) displaced by the restart${failed.length > 0 ? `; ${failed.length} did not answer (${failed.map((row) => row.sessionId).join(", ")})` : ""}`,
			LogFileType.UPDATE_SERVICE,
		);
		if (after === null) return null;
		return this.stillResidentRows(snapshot, after);
	}

	/**
	 * Say the rollover's evidence, once, where a post-mortem reads it.
	 *
	 * THE HONEST DEGRADE IS THE POINT (task §3): with the updater's structured
	 * report absent - any core build before `update.report.v1` - serve is proven
	 * by its own record and the daemons are BEST-EFFORT. That is said in exactly
	 * those words rather than faked from a line that is not there, because the
	 * alternative (treating an absent report as "daemons fine") is how a
	 * user-visible claim gets made with no evidence behind it. A report that NAMES a
	 * failed daemon is surfaced as a warning beside the same line.
	 *
	 * Names the three inputs the verdict read - the instance pair, the boot
	 * reading, the `/health` answer - so a wrong verdict can be reconstructed
	 * from the log without re-running anything.
	 */
	private logRolloverEvidence(input: {
		report: UpdateReport | null;
		moved: boolean;
		instanceBefore: string | null;
		recordAfter: { bootVersion: string | null; instanceId: string | null };
		healthOk: boolean;
	}): void {
		const verdict = input.moved ? "proven moved" : "not proven moved";
		const facts = `instance ${input.instanceBefore ?? "no reading"} -> ${input.recordAfter.instanceId ?? "no reading"}, boot ${input.recordAfter.bootVersion ?? "no reading"}, /health ${input.healthOk ? "answered" : "did not answer"}`;
		const daemons = daemonMoveOutcome(input.report);
		if (daemons === null) {
			logger.info(
				`Rollover evidence: serve ${verdict} (${facts}); the updater printed no update.report.v1 line, so the daemons are best-effort with no evidence either way`,
				LogFileType.UPDATE_SERVICE,
			);
			return;
		}
		logger.info(
			`Rollover evidence: serve ${verdict} (${facts}); the updater's report says ${daemons.moved ? "every supervised daemon is refreshed or already current" : `these daemons did not refresh: ${daemons.failed.join(", ")}`}`,
			LogFileType.UPDATE_SERVICE,
		);
		if (!daemons.moved) {
			logger.warn(
				`Daemon refresh incomplete after the update: ${daemons.failed.join(", ")} (named by the update.report.v1 line; serve's own move is a separate reading)`,
				LogFileType.UPDATE_SERVICE,
			);
		}
	}

	/**
	 * The build the daemon serving this app BOOTED with, or null when its record
	 * carries no reading.
	 *
	 * THE HONEST RUNNING SIDE OF EVERY USER-FACING SENTENCE, and the reason the panel
	 * this PR exists for could not render. `/health` computes its `version` from the
	 * metadata on disk at the moment it answers (the trap
	 * `backend-version-drift.ts` documents at length), so a process serving old code
	 * out of memory reports the NEWER install: install `X`, `/health` `X`, the
	 * process's own record `Y`. Every pair built from that reading has two EQUAL
	 * sides, and the renderer's skew notice is silent unless its two readings differ
	 * (`announceBackendSkew`'s `install === running` guard) - so the one state the
	 * repair exists for was suppressed by construction, and an adopted daemon (which
	 * the app correctly refuses to move) left the reader told nothing at all, with
	 * the `restartable: false` copy that names their next step unreachable.
	 *
	 * The record's reading is the one the drift decision already compares
	 * (`settleBackendVersionDrift`), so the notice and the refusal finally speak about
	 * the same pair rather than about two different questions.
	 */
	private servingBootVersion(): string | null {
		return this.servingRecordReadings().bootVersion;
	}

	/**
	 * The running reading an update event carries to the renderer.
	 *
	 * The record first, because it is the only reading that can see a stale process
	 * (`servingBootVersion`). `/health` stands in ONLY where no record reading exists
	 * at all - a daemon predating the record format, or a legacy fixed-port adoption -
	 * and it is the same fallback the drift decision reports as `no-boot-reading`: an
	 * absence is not a licence to claim an agreement, but it is also not a skew the
	 * app can see, and the pre-existing behaviour for that shape (which the fixture
	 * pins) is the pair the check already holds. Never the other way round: preferring
	 * `/health` is exactly what made the pair equal and the notice mute.
	 */
	private eventRunningVersion(fallback: string | null): string | null {
		return this.servingBootVersion() ?? fallback;
	}

	private checkBootObservation(
		installed: string | null,
		running: RunningBackendReading,
	) {
		const record = this.servingRecordReadings();
		const samePrefix = !!running.prefix && record.prefix === running.prefix;
		const installScope = samePrefix
			? (installPointerPath(join(record.prefix, "bin", "local-operator")) ??
				undefined)
			: undefined;
		const promotion = this.attachedPromotion;
		// /health can echo the on-disk version of an old daemon. For the promoted
		// install even boot-version equality is insufficient: a sibling generation
		// can have the same version, so apply the attachment observer's exact proof.
		return {
			eventRunning: record.bootVersion ?? running.version,
			installScope,
			bootVersionVerified:
				samePrefix &&
				!!installed &&
				isReadableVersion(installed) &&
				record.bootVersion === installed &&
				!!record.instanceId &&
				running.version === installed &&
				(!promotion ||
					installScope !== promotion.currentEntry ||
					this.isAttachedPromotionSettled(
						promotion,
						readInstallIdentity(promotion.currentEntry),
						record,
					)),
		};
	}

	/**
	 * THE ONE PLACE THE SKEW NOTICE IS SENT, for the two checks that can reach it.
	 *
	 * WHY A METHOD RATHER THAN THE TAIL OF THE SUCCESS PATH (QA round 3, Q3-1). The
	 * fact this event carries is a statement about THIS MACHINE - the install on disk
	 * against the build the serving process actually loaded - and BOTH of its readings
	 * are local: the plan classifies an install on disk, and the process's own serve
	 * record says which build it loaded. So the machine that reports no network is
	 * precisely the machine that can still be told its daemon is a build behind, and
	 * the send sat past the network gate, at the tail of the success path: an adopted
	 * daemon this app correctly refuses to move was refused, logged, and left with no
	 * surface at all - on an offline machine, where the reader cannot go looking. The
	 * repair was moved above that gate for the same reason (round 1's R3); this is its
	 * report, one surface further out.
	 *
	 * WHAT THIS EVENT IS NOT, because the gate's own comment states the opposite
	 * rule: `unavailable` - a statement about the RELEASE read a machine could not
	 * make - belongs to the app channel, which owns it and reaches it first (review
	 * round 2, R2-1). The pair here is not that state, no other surface carries it,
	 * and sending it puts no second sentence beside the app channel's.
	 *
	 * WHO HEARS IT, and why a SILENT check can still speak (UX U10). A launch and a
	 * periodic check are silent, and silence used to swallow this event along with
	 * everything else it suppresses - so the one state with no other surface to say it
	 * (install current, the daemon serving the app a build behind) was invisible until
	 * the user happened to press Check for updates. That is Q-1's discoverability half
	 * surviving Q-1's fix: the launch that follows such an update ran the check and
	 * reached the renderer with nothing. So the READINGS decide, not the caller: when
	 * the two disagree, this event is sent even on a silent pass, because the
	 * disagreement is the fact no other surface carries, and the renderer's own guard
	 * keeps a pair that agrees silent - so an equal-reading machine still hears nothing
	 * from a launch.
	 *
	 * AND THE PROCESS'S SIDE IS ITS OWN RECORD, not `/health` (review round 2, T1),
	 * which is why the caller passes `eventRunning` rather than `/health`'s reading.
	 * `/health` answers with the version installed on disk at that moment, so on the
	 * machine this event exists for - a stale process, an install that has moved under
	 * it - both sides of THIS comparison were the same string, the disagreement was
	 * never seen, and a silent launch reached the renderer with nothing while an
	 * adopted daemon (which the app correctly refuses to move) went on serving the old
	 * build unannounced. `eventRunningVersion` owns that rule and the one case it falls
	 * back in.
	 *
	 * AND THE SECOND READING TRAVELS, which is the one QA Q-1 found: an install already
	 * at the published version whose daemon still serves the old build offers nothing,
	 * so the offer's own detail was never rendered and the user was told nothing at all
	 * - while the log carried both readings and Settings could name the daemon. It is
	 * the state design §5 exists for (right after a landed install, before the
	 * restart), and no later check re-offers it, because the install itself is up to
	 * date. The `restartable` flag beside it decides the sentence the reader then gets
	 * - false is the arm that names their own next step, because the app correctly will
	 * not move a daemon this app run does not hold.
	 *
	 * `releaseRead` is false when this pass did NOT read the published release, and it
	 * travels ONLY in that case: the renderer's sentence for this state names the
	 * install, and a check that never saw a release may not call it current (the
	 * panel's own rule - "a reading that cannot be taken is silence" - applied to one
	 * clause of it). Every caller that did read the release, and every pre-existing
	 * reader of this event, sees the payload it always saw.
	 *
	 * AND WHOSE INSTALL A PRESS WOULD MOVE (design D5) travels with the pair, because
	 * this event opens the one panel that ACTS: `restartable` says who started the
	 * DAEMON, which is also true in GLOBAL_INSTALL mode, while the control the panel may
	 * offer is a publish-and-restart the app performs only on its own environment. So
	 * both ownership readings ride one payload, and BOTH callers pass both - the offline
	 * pass measures this reading locally like the rest of the pair, so a machine that
	 * reports no network is not the machine that loses its restart control.
	 */
	private sendBackendSkewNotice(options: {
		installedVersion: string | null;
		/** The serving process's OWN reading, from its serve record. */
		eventRunning: string | null;
		bootVersionVerified: boolean;
		installScope?: string;
		observationId: number;
		silent: boolean;
		releaseRead: boolean;
		/** Whether the INSTALL a press would move is the app's own (design D5). */
		appOwnedEnvironment: boolean;
	}): void {
		const { installedVersion, eventRunning, silent, releaseRead } = options;
		const readingsDiffer =
			installedVersion !== null &&
			eventRunning !== null &&
			isReadableVersion(installedVersion) &&
			isReadableVersion(eventRunning) &&
			installedVersion.trim() !== eventRunning.trim();
		const verifiedEqual =
			options.bootVersionVerified && installedVersion === eventRunning;
		const promotion = this.attachedPromotion;
		if (
			verifiedEqual &&
			promotion &&
			options.observationId > promotion.startedId &&
			options.installScope === promotion.currentEntry &&
			installedVersion === promotion.version
		) {
			this.clearAttachedPromotion();
		}
		if (
			(!silent || readingsDiffer || verifiedEqual) &&
			this.mainWindow &&
			!this.mainWindow.isDestroyed() &&
			this.mainWindow.webContents &&
			!this.mainWindow.webContents.isDestroyed()
		) {
			const payload: BackendUpdateStatus = {
				version: installedVersion,
				runningVersion: eventRunning,
				...(options.installScope ? { installScope: options.installScope } : {}),
				observationId: options.observationId,
				...(verifiedEqual
					? { bootVersionVerified: true, observationOnly: silent }
					: {}),
				/** Whether the app may restart the daemon that is behind. */
				restartable: this.backendIsAppOwned(),
				/*
				 * WHOSE INSTALL THE PANEL'S PRESS WOULD MOVE (design D5). `restartable`
				 * above answers who started the DAEMON and is true on a global install too,
				 * where the press behind that control runs the install's own updater rather
				 * than the restart its label promises - so the control the renderer may offer
				 * needs this second reading beside it. It travels on this event rather than in
				 * a second send, because this is the event whose panel acts.
				 */
				appOwnedEnvironment: options.appOwnedEnvironment,
			};
			if (!releaseRead) payload.releaseRead = false;
			this.mainWindow.webContents.send("backend-update-not-available", payload);
		}
	}

	/**
	 * Whether the INSTALL this app would move is the app's own managed environment.
	 *
	 * THE SECOND OWNERSHIP READING, and it is deliberately not `backendIsAppOwned`
	 * (design D5). That one asks who started the DAEMON, and it answers yes in
	 * `GLOBAL_INSTALL` mode as well: the app spawns and supervises a daemon whose
	 * install is a uv tool / pipx / global one, so the app owns the process and not
	 * the environment. The two questions diverge on exactly that machine, and the
	 * skew panel's restart control is decided by this one, because `update-backend`
	 * on a global install runs the install's own updater (an install, not a restart)
	 * or lands on the by-hand panel - a control whose label promises a restart the
	 * press does not perform.
	 *
	 * `APP_BUNDLED_VENV` is the app's own environment by construction and
	 * `NOT_STARTED` has no daemon at all, so neither has anything to ask the serving
	 * root about. `GLOBAL_INSTALL` and `EXISTING_SERVER` BOTH consult it rather than
	 * being decided by the mode (review R8, which caught this paragraph saying the
	 * opposite of the switch below): the mode answers who LAUNCHED the process, and
	 * a process launched elsewhere can still read the app's managed tree - an
	 * adopted daemon serving out of it is an install this app may move, and that was
	 * the operator's own machine (design D5, #318). Both arms are stated rather than
	 * left to a default so a new mode has to be classified here on purpose instead of
	 * inheriting an answer.
	 */
	private appOwnsInstall(
		startupMode: LocalOperatorStartupMode,
		serving: { appOwned?: boolean } | null,
	): boolean {
		switch (startupMode) {
			case LocalOperatorStartupMode.APP_BUNDLED_VENV:
				return true;
			case LocalOperatorStartupMode.GLOBAL_INSTALL:
			case LocalOperatorStartupMode.EXISTING_SERVER:
				/*
				 * A GLOBAL LAUNCH CAN STILL SERVE FROM THE APP'S OWN ENVIRONMENT, and that
				 * is this fix's own machine: #318 resolved who owns the install serving
				 * this app (`serving.appOwned`, read from the root `/health` named), and on
				 * the operator's report the daemon is his global launch while the tree it
				 * runs from is the app's managed environment. The startup mode says who
				 * launched the process; it does not say whose tree that process reads - so
				 * asking the mode alone answered `false` for the one environment this
				 * change exists to move.
				 */
				return serving?.appOwned === true;
			case LocalOperatorStartupMode.NOT_STARTED:
				return false;
		}
	}

	/**
	 * The version the resolved global install reports on disk, or null.
	 * The version an install reports on disk, or null.
	 *
	 * Shell-free, and deliberately a different read from the running backend's `/health`:
	 * the install is what an update moves, and immediately after one it is the only reading
	 * that has moved - the daemon lags until it is restarted.
	 *
	 * THE INSTALL IS A REQUIRED ARGUMENT, and that is a fix rather than a style. This read
	 * used to default to `resolveLocalOperatorPath()` - the shim - and that default is how
	 * the same seam kept arriving: a caller that forgot which install its attempt had run
	 * silently read the shim instead, and four review rounds found it one site at a time
	 * (the press against the check, the two evidence reads, then the unattended
	 * reconciliation). A required argument turns that mistake into a compile error rather
	 * than into a plausible number. The one caller with a record and no path - the
	 * reconciliation reading a marker an older build wrote - names its fallback explicitly
	 * and logs it.
	 *
	 * AND THE INSTALL IS READ THROUGH ITS OWN POINTER, because on a generation layout the
	 * install it names cannot move under it: the tree `/health` reports as the install root
	 * is `generations/<id>`, an install lands BESIDE it, and only `<stable>/current` moves.
	 * Reading the concrete path here is what produced the false "did not take effect" verdict
	 * of 2026-09-18; `installPointerPath` is the same install named so the flip is visible,
	 * and it is a no-op on every other layout.
	 */
	private readInstallVersionAt(installPath: string | null): string | null {
		return (
			readInstallIdentity(installPointerPath(installPath))?.version ?? null
		);
	}

	/**
	 * Run the install's own front end: `<resolved shim> update`.
	 *
	 * WHY THIS AND NOT AN INSTALLER. The mechanism that owns a uv tool install is
	 * `lop update`: it detects the install kind, honours the `editable`/`unknown`
	 * refusals, writes the `.lop-source` marker runtimes converge on, prunes the
	 * generations nothing refers to, and refreshes the daemons it supervises. An
	 * app that ran `uv` itself would bypass every one of those, and the two
	 * commands this path used to name are the ones the harness documents as
	 * failing (`uv tool upgrade` on a pinned receipt or a git snapshot) or as
	 * belonging to another audience (`lop-update`, the release owner's
	 * build-from-checkout script, which refuses when its ref has diverged).
	 *
	 * THE PATH IS BUILT, NOT INHERITED. `lop update` reaches `uv` by bare name
	 * through the child's environment, and this app is normally launched by Finder
	 * with `/usr/bin:/bin:/usr/sbin:/sbin` - on this machine `uv` is
	 * `/opt/homebrew/bin/uv`. Without `installerSearchPath` the feature fails with
	 * an `installer exited 127` that reads as an installer bug.
	 *
	 * The cwd is the user's home: a neutral directory, never the app's resources
	 * dir, so an installer that resolves a relative path from where it stands
	 * cannot land inside the sealed bundle. `shell: true` is never used - this is a
	 * resolved shim path, not a command line.
	 */
	private async runGlobalUpdate(
		command: { path: string; args: string[] },
		timeoutMs: number,
		/**
		 * Called with the group leader the moment it exists, so the caller's record can
		 * carry the pid and the stamp that make it identifiable later. Optional because
		 * the run itself does not need it.
		 */
		onSpawn?: (pid: number) => void,
	): Promise<{
		exitCode: number | null;
		stdout: string;
		stderr: string;
		ran: boolean;
		groupPid: number | null;
		timedOut: boolean;
		groupStillRunning: boolean;
	}> {
		// The same bytecode-cache discipline the pip path uses (`pythonSpawnEnv`),
		// because the child is another Python process this app is responsible for -
		// plus the ONE entry it needs on top of it: the PATH its own installer lookup
		// reads. See `installerSearchPath` for why the child cannot inherit it.
		const updatePath = installerSearchPath(process.env, homedir());
		logger.info(
			`Executing the install's own updater: ${command.path} ${command.args.join(" ")} (PATH: ${updatePath})`,
			LogFileType.UPDATE_SERVICE,
		);
		/*
		 * ITS OWN PROCESS GROUP, NOT `runCommand`'s TIMEOUT (review round 3, M1).
		 * `runCommand` is `execFile` with a `timeout`, and that timeout signals the
		 * direct child - which here is a front end that runs `uv`/`pipx`/`pip` as its
		 * own child. So an expired budget signalled the front end and left the real
		 * installer replacing the install tree while the app declared the update
		 * failed. `runInOwnProcessGroup` signals the group and takes its verdict on the
		 * timer; see that module for the measurements this shape comes from.
		 *
		 * The rebuild route needs the same treatment for the same reason and one more:
		 * `lop-update` IS a shell script, so everything it does - archive, build,
		 * `uv tool install` - is a grandchild of the app's child.
		 */
		const run = await runInOwnProcessGroup({
			command: command.path,
			args: command.args,
			timeoutMs,
			// A neutral working directory, never the app's resources dir, so an updater
			// that resolves a relative path from where it stands cannot land inside the
			// sealed bundle.
			cwd: homedir(),
			env: { ...this.pythonSpawnEnv(command.path), PATH: updatePath },
			onSpawn,
			log: (line, level) => {
				if (level === "error") logger.error(line, LogFileType.UPDATE_SERVICE);
				else if (level === "warn")
					logger.warn(line, LogFileType.UPDATE_SERVICE);
				else logger.info(line, LogFileType.UPDATE_SERVICE);
			},
		});
		// Both streams, both to the update service log: the installer's own output is
		// the only thing that can say WHY it refused, and the panel's error line is a
		// selection of it. Same capture discipline as the pip branch.
		logger.info(
			`${command.path} stdout: ${run.stdout.trim() || "(empty)"}`,
			LogFileType.UPDATE_SERVICE,
		);
		if (run.stderr.trim().length > 0) {
			logger.warn(
				`${command.path} stderr: ${run.stderr.trim()}`,
				LogFileType.UPDATE_SERVICE,
			);
		}
		return run;
	}

	/**
	 * True while an app-driven server update is running, whichever install it moves.
	 *
	 * The guard is here and not on the surfaces that ask for the update, because
	 * their flags are per-surface: the offer holds `checking` and the run panel holds
	 * `updatingBackend`, so a press on each of them reached an updater twice and the
	 * second install ran beside the first against one tree (review R1-8).
	 *
	 * Both layouts need it now. The global path never stopped anything; the app-owned
	 * path used to serialise itself by accident (it stopped the daemon first) and
	 * stops nothing since it began publishing a generation instead of writing into
	 * the live tree.
	 */
	private serverUpdateInFlight = false;

	/**
	 * Update the resolved global install, then restart the daemon this app owns.
	 *
	 * ORDERING IS THE POINT, and it is the opposite of the bundled path: that one
	 * stops the backend BEFORE pip because pip replaces the environment the daemon
	 * runs from. Under generations the install lands in a new tree, the pointer
	 * flips, and no running process's tree is touched - so the install cannot fail
	 * the daemon, and stopping first would throw away in-flight work for the whole
	 * install to buy nothing. Install, verify, restart. A failed install therefore
	 * leaves a daemon that never stopped serving.
	 *
	 * `landed` is a READING, not an exit code: `lop update` exits 0 in its "already
	 * latest" case too, so the app holds the install's own version to the target
	 * exactly as the pip path does (`didUpgradeLand`).
	 */
	private async updateGlobalInstall(
		backend: BackendServiceManager,
		plan: { installedInstallVersion: string | null },
		target: string | null,
		transfer: TransferUpdateOperation,
		options: { pinTargetVersion?: boolean } = {},
	): Promise<boolean> {
		/*
		 * THE RECORD IS CONSULTED HERE, NOT ONLY WRITTEN (review round 3, Q-3's
		 * sibling). `serverUpdateInFlight` is one process's memory, and the durable
		 * record beside it was written for the case the memory cannot cover: a second
		 * app instance, or a relaunch after a crash, where the updater the last launch
		 * started is still replacing the install tree. Nothing read it before deciding
		 * whether to start another, so a relaunch could put a second `lop update` on
		 * one install root - the collision the guard exists to prevent.
		 *
		 * Two evidences decide whether the record names a run that is really still
		 * going, because a pid alone does not: the stamp the kernel reports for the
		 * recorded group leader (a recycled pid answers with a different one, and
		 * `EPERM` counts as alive in `isInstallGroupAlive`), and the record's own
		 * deadline, which bounds a record that carries no identity at all. A record
		 * that fails either test EXPIRES here rather than refusing for ever.
		 */
		const recorded = readPendingServerUpdateMarker(this.markerDir());
		const recordedPid = recorded?.groupPid ?? null;
		const recordedGroupAlive =
			recordedPid !== null && isInstallGroupAlive(recordedPid);
		const outcome = evaluatePendingServerUpdateMarker({
			marker: recorded,
			groupAlive: recordedGroupAlive,
			liveGroupStamp:
				recordedGroupAlive && recordedPid !== null
					? readProcessStartStamp(recordedPid)
					: null,
		});
		if (outcome.kind === "expired") {
			logger.warn(
				`A recorded server update (${outcome.marker.startedAt}) is not running any more (${outcome.reason}); clearing the record so this attempt can proceed`,
				LogFileType.UPDATE_SERVICE,
			);
			clearPendingServerUpdateMarker(this.markerDir());
		}
		if (outcome.kind === "running") {
			logger.warn(
				`A server update recorded by an earlier launch is still running (group ${outcome.marker.groupPid}, ${outcome.reason}, started ${outcome.marker.startedAt}); refusing to start a second beside it`,
				LogFileType.UPDATE_SERVICE,
			);
			/*
			 * THE REFUSAL NAMES THE RUN IT FOUND. This is the arm a relaunch reaches - a
			 * record left by an app that died mid-update - and its reader has no way to
			 * know that from a sentence about "a server update", which is the same one the
			 * press beside them produces. Naming when that run started and which process
			 * group holds it is what makes the refusal specific enough to act on: an
			 * install that is genuinely still running is a wait, and one that has stopped
			 * responding is a log file, and the sentence has to leave the reader able to
			 * tell which they are looking at.
			 */
			const startedAtMs = Date.parse(outcome.marker.startedAt);
			const ageMinutes = Number.isFinite(startedAtMs)
				? Math.max(0, Math.round((Date.now() - startedAtMs) / 60_000))
				: null;
			/*
			 * THREE WHOLE SENTENCES, NOT A SPLICED AGE FRAGMENT: "moments ago" and "N
			 * minutes ago" cannot be concatenated into a sentence in a language whose
			 * word order differs, so each age earns its own key and the minutes use the
			 * locale's plural rules. The process group is a machine id and travels as
			 * a value.
			 */
			const group = String(outcome.marker.groupPid);
			const attemptRunning =
				ageMinutes === null
					? t("ui.updates.service.attempt_running.message_unknown_age", {
							group,
						})
					: ageMinutes < 1
						? t("ui.updates.service.attempt_running.message_moments", {
								group,
							})
						: t("ui.updates.service.attempt_running.message_minutes", {
								minutes: ageMinutes,
								group,
							});
			this.sendToRenderer("backend-update-error", {
				message: attemptRunning,
				phase: "update",
				authored: "message",
				logPath: serverUpdateLogPath(),
			});
			return false;
		}
		if (this.serverUpdateInFlight) {
			logger.warn(
				"A global install update is already running; refusing to start a second beside it",
				LogFileType.UPDATE_SERVICE,
			);
			this.sendToRenderer("backend-update-error", {
				message: t("ui.updates.service.already_running.message"),
				phase: "update",
				authored: "message",
				logPath: serverUpdateLogPath(),
			});
			return false;
		}
		this.serverUpdateInFlight = true;
		let handedOff = false;
		try {
			const landed = await this.runGlobalUpdateAttempt(
				backend,
				plan,
				target,
				options,
			);
			/*
			 * THE GUARD IS HANDED OFF, NOT DROPPED, WHEN A STOPPED GROUP IS STILL
			 * ALIVE. The attempt left its record on disk in that case, because the run it
			 * names has not ended; the watcher below holds this process's guard until the
			 * group really goes, so a second press cannot put another updater beside the
			 * one still writing into the install root.
			 */
			const stillRunning = this.recordedUpdateStillRunning();
			if (stillRunning !== null) {
				handedOff = true;
				const release = transfer();
				// The prompt verdict is not proof the writer stopped. Keep both
				// guards until the existing exact-group watcher verifies exit.
				void this.holdGlobalInstallGuardUntilGroupGone(stillRunning).then(
					release,
					(error) =>
						logger.error(
							"Could not verify updater group exit; keeping the update guard",
							LogFileType.UPDATE_SERVICE,
							error,
						),
				);
				return false;
			}
			return landed;
		} finally {
			if (!handedOff) this.serverUpdateInFlight = false;
		}
	}

	/**
	 * The group a record on disk still names, or null when nothing is running.
	 *
	 * Read rather than passed, because it is the SAME evidence the next launch reads:
	 * a guard that decided from an in-memory value would disagree with the launch
	 * that follows a crash, which is the whole class this pass is closing.
	 */
	private recordedUpdateStillRunning(): number | null {
		const recorded = readPendingServerUpdateMarker(this.markerDir());
		const pid = recorded?.groupPid ?? null;
		if (pid === null) return null;
		const alive = isInstallGroupAlive(pid);
		const outcome = evaluatePendingServerUpdateMarker({
			marker: recorded,
			groupAlive: alive,
			liveGroupStamp: alive ? readProcessStartStamp(pid) : null,
		});
		return outcome.kind === "running" ? pid : null;
	}

	/**
	 * Hold the install guard until a signalled group is really gone.
	 *
	 * Fire-and-forget on purpose: the verdict has already been delivered to the user,
	 * and awaiting this would put a descendant that outlived its stop signal back in
	 * the panel's path. The record is cleared only once the group is gone, because
	 * until then it is the evidence that an updater is still writing into the install
	 * root - the thing another launch has to see.
	 */
	/**
	 * Report a failed post-install restart/health/version verification, rolling back
	 * the Windows swap first when that is the route the press ran.
	 *
	 * Every other route keeps its existing single `backend-update-error` unchanged:
	 * on POSIX generations the tree a failed restart would have to undo was never
	 * swapped in place, and the rebuild route owns its own diagnostics. On Windows
	 * the swap has already replaced the install tree, so the failure report must
	 * carry BOTH the failed verification and the rollback result - and it may only
	 * claim the previous version is back after the rollback command and the
	 * restarted backend both verify it.
	 */
	private async reportPostInstallVerificationFailure(input: {
		message: string;
		windowsSwapRoute: boolean;
		backend: BackendServiceManager;
		installPath: string | null;
		before: string | null;
		target: string | null;
	}): Promise<false> {
		if (!input.windowsSwapRoute) {
			this.sendToRenderer("backend-update-error", {
				message: input.message,
				phase: "update",
				authored: "message",
				logPath: serverUpdateLogPath(),
			});
			return false;
		}
		logger.warn(
			`Rolling back the Windows install swap after post-install verification failed: ${input.message}`,
			LogFileType.UPDATE_SERVICE,
		);
		const rollback = await this.rollbackWindowsSwap({
			backend: input.backend,
			installPath: input.installPath,
			before: input.before,
		});
		const targetLabel =
			input.target ?? t("ui.updates.service.server_failure.target_fallback");
		this.sendToRenderer("backend-update-error", {
			message: rollback.restored
				? t("ui.updates.service.rollback.restored.message", {
						target: targetLabel,
						version:
							input.before ??
							t("ui.updates.service.server_failure.installed_fallback"),
					})
				: t("ui.updates.service.rollback.failed.message", {
						target: targetLabel,
					}),
			rollback,
			phase: "update",
			authored: "message",
			logPath: serverUpdateLogPath(),
		});
		return false;
	}

	/**
	 * Undo a Windows uv-tool swap through the install's own `install rollback`.
	 *
	 * The command restores the last accepted swap tree and re-verifies health on the
	 * CLI side; restoring is still only CLAIMED here once the app has also restarted
	 * the daemon it owns, seen it healthy, and read the version it had before the
	 * install from the restarted backend. Any missing reading, failed restart, or
	 * version that is not the previous one answers `restored: false` with whatever
	 * was observed, so the panel never reports a rollback that did not happen.
	 */
	private async rollbackWindowsSwap(input: {
		backend: BackendServiceManager;
		installPath: string | null;
		before: string | null;
	}): Promise<{
		attempted: boolean;
		restored: boolean;
		version: string | null;
	}> {
		const { backend, installPath, before } = input;
		if (!installPath) {
			logger.error(
				"Cannot roll back the Windows install swap: no install front end was resolved",
				LogFileType.UPDATE_SERVICE,
			);
			return { attempted: false, restored: false, version: null };
		}
		const run = await this.runGlobalUpdate(
			{ path: installPath, args: ["install", "rollback"] },
			WINDOWS_ROLLBACK_TIMEOUT_MS,
		);
		if (run.exitCode !== 0) {
			logger.error(
				`The Windows install rollback did not complete (exited ${run.exitCode}, ran ${run.ran}): ${run.stderr.trim() || run.stdout.trim() || "no output"}`,
				LogFileType.UPDATE_SERVICE,
			);
			return { attempted: true, restored: false, version: null };
		}
		const restarted = await backend.restart({
			stopGraceMs: UPDATE_RESTART_STOP_GRACE_MS,
		});
		if (!restarted) {
			logger.error(
				"The Windows install rollback ran, but the backend did not restart onto the restored tree",
				LogFileType.UPDATE_SERVICE,
			);
			return { attempted: true, restored: false, version: null };
		}
		let healthy = await this.checkBackendHealth();
		if (!healthy) {
			await backend.start();
			healthy = await this.checkBackendHealth();
		}
		if (!healthy) {
			logger.error(
				"The Windows install rollback ran, but the restarted backend failed its health check",
				LogFileType.UPDATE_SERVICE,
			);
			return { attempted: true, restored: false, version: null };
		}
		const reported = await this.waitForBackendVersion(before);
		const order =
			reported !== null && before !== null
				? compareVersions(reported, before)
				: null;
		const matchesPrevious =
			reported !== null &&
			before !== null &&
			(order === 0 || (order === null && reported.trim() === before.trim()));
		if (!matchesPrevious) {
			logger.error(
				`The Windows install rollback did not verify the previous version: expected ${before ?? "unknown"}, backend reports ${reported ?? "no reading"}`,
				LogFileType.UPDATE_SERVICE,
			);
			return { attempted: true, restored: false, version: reported };
		}
		logger.info(
			`The Windows install rollback restored version ${reported}`,
			LogFileType.UPDATE_SERVICE,
		);
		return { attempted: true, restored: true, version: reported };
	}

	private async holdGlobalInstallGuardUntilGroupGone(
		groupPid: number,
	): Promise<void> {
		let gone = await waitForInstallGroupGone(groupPid, GROUP_EXIT_WAIT_MS);
		while (!gone) {
			logger.warn(
				`The updater's process group ${groupPid} outlived the stop signal and the ${Math.round(GROUP_EXIT_WAIT_MS / 1000)}s wait; another server update will not be started until it exits`,
				LogFileType.UPDATE_SERVICE,
			);
			await new Promise((resolve) => setTimeout(resolve, 5_000));
			gone = !isInstallGroupAlive(groupPid);
		}
		clearPendingServerUpdateMarker(this.markerDir());
		this.serverUpdateInFlight = false;
	}

	/** The attempt itself, under the guard above. */
	private async runGlobalUpdateAttempt(
		backend: BackendServiceManager,
		plan: { installedInstallVersion: string | null },
		target: string | null,
		options: { pinTargetVersion?: boolean } = {},
	): Promise<boolean> {
		// The same resolution the plan classified - not a fresh lookup and not the
		// `lop` name either: the app has to run the front end of the install it is
		// about to hold to the result, or it updates one tree and verifies another.
		const consolePath = this.resolveLocalOperatorPath();
		/*
		 * THE ROUTE IS RE-DECIDED HERE, from a FRESH resolution, for the same reason the
		 * version below is re-read: a check and a click can be minutes apart, and this
		 * machine's `lop-update` can appear (or go away) between them. The decision is the
		 * same function the check used, given the same two inputs, so the app runs the
		 * route it classified rather than a route it remembers - and since round 5 the
		 * SUBJECT is the serving install too, so the command run and the identity
		 * classified are the same install's.
		 *
		 * `lop-update` is absent from most machines, and that is not an error: the plan
		 * falls back to the refusal and its command, which is what the panel renders.
		 */
		const rebuildPath = resolveCommandPath("lop-update");
		/*
		 * ONE IDENTITY FOR ONE PRESS. The check offers this update on the SERVING
		 * install's identity - `/health` names the root, and upstream's fold made that
		 * the subject - while this branch's press used to re-decide from the SHIM. On a
		 * machine where the two differ, the panel therefore described one install and the
		 * press moved another: measured in both directions, an offer promising the
		 * checkout rebuild and its half-hour allowance while the press ran the entry
		 * point with its 900 s budget, and the inverse - "a minute or two" plus a restart
		 * offered while the press started a 1800 s in-place rebuild (review round 5,
		 * Q-1 = M2). The route is still re-decided from a FRESH resolution, because a
		 * check and a click can be minutes apart and `lop-update` can appear or go away
		 * between them; what is no longer fresh is the SUBJECT, which is the install the
		 * panel described.
		 */
		const running = await this.readRunningBackend();
		const serving = this.readServingInstall(running);
		const servingScript = serving.prefix
			? this.servingConsoleScript(serving.prefix)
			: null;
		const servingIdentity = serving.prefix
			? this.servingInstallIdentity(serving.prefix)
			: null;
		/*
		 * THE ONE INSTALL THIS PRESS ACTS ON, named once and used for all three jobs: the
		 * command that runs, the identity the route is decided from, and the two readings
		 * that decide whether it landed.
		 *
		 * Round 5 moved the COMMAND onto the serving install (`servingScript ?? consolePath`)
		 * and left the EVIDENCE on the shim, so a press could run one install and verify
		 * another: measured on a synthetic two-install host with the version read unstubbed,
		 * an installer that reached the serving install and moved it 0.55.10 -> 0.56.0 was
		 * reported as "did not take effect", and a run that moved nothing was reported as a
		 * success (review round 6, M1 = QA Q-1). Main never had this defect - it ran and
		 * verified the same `consolePath` - so this is exposure the branch introduced when it
		 * moved one half and not the other.
		 */
		const installPath = servingScript ?? consolePath;
		const freshPlan = resolveGlobalInstallPlan({
			identity: servingIdentity ?? readInstallIdentity(installPath),
			sourceRebuild: rebuildPath,
			platform: this.serverUpdatePlatform,
			updateCapability:
				this.serverUpdatePlatform === "win32"
					? await this.readUpdateCapabilityLevel(backend)
					: 0,
		});
		const rebuildRoute =
			freshPlan.managedRoute === "source-build" && rebuildPath !== null;
		/*
		 * THE GENERATION ROUTE, decided once here because TWO readings depend on it
		 * before the updater starts (below) and the branch that consumes them runs
		 * after it exits. `entry-point` is the managed generation layout - the
		 * install lands beside every running process - and it is the route whose
		 * serve reload is proven by post-condition rather than assumed.
		 */
		const generationInstall = freshPlan.managedRoute === "entry-point";
		/*
		 * THE WINDOWS SWAP ROUTE. Windows has no generations layout: the install's own
		 * front end swaps the tree with rename/health/undo
		 * (`windows_install.replace_running_install`), and the app owns the restart
		 * that follows - plus the rollback below when the restarted backend does not
		 * verify on the new version.
		 */
		const windowsSwapRoute = freshPlan.managedRoute === "windows-swap";
		const strictPinTargetVersion = options.pinTargetVersion === true;
		const normalizedTarget =
			typeof target === "string" &&
			target.trim() === target &&
			isReadableVersion(target)
				? target
				: null;
		const canPinGenerationTarget =
			normalizedTarget !== null &&
			running.updateTargetVersion === true &&
			generationInstall &&
			freshPlan.canManageUpdate &&
			!freshPlan.sourceBuild &&
			!serving.appOwned &&
			Boolean(servingScript);
		if (strictPinTargetVersion) {
			// Combined update: re-verify fresh /health and the serving generation
			// entry point right before launching
			// `<consoleScript> update --target-version <target>`. Fail closed if
			// the serving daemon changed between offer and click to one without
			// `--target-version` support, off the managed layout, or no longer
			// Desktop-owned.
			if (
				!canPinGenerationTarget ||
				backend.isUsingExternalBackend() ||
				!this.backendIsAppOwned()
			) {
				logger.warn(
					`Refusing pinned combined global update right before launching (target=${target ?? "none"}, updateTargetVersion=${running.updateTargetVersion === true}, route=${freshPlan.managedRoute ?? "none"}, sourceBuild=${freshPlan.sourceBuild}, servingScript=${servingScript ?? "none"})`,
					LogFileType.UPDATE_SERVICE,
				);
				return false;
			}
		}
		// Re-read rather than trusting the plan's reading: a check and a click can be
		// minutes apart, and `before` is BOTH half of the evidence that anything
		// moved AND the guard that keeps a stale standalone click from asking
		// `lop update --target-version <target>` to downgrade past a newer
		// generation already published to `<stable>/current` on disk.
		const before =
			this.readInstallVersionAt(installPath) ?? plan.installedInstallVersion;
		const diskAheadOfTarget =
			!strictPinTargetVersion &&
			normalizedTarget !== null &&
			before !== null &&
			isReadableVersion(before) &&
			this.isNewerVersion(before, normalizedTarget);
		if (diskAheadOfTarget) {
			logger.info(
				`Install on disk (${before}) is already newer than standalone target ${normalizedTarget}; launching unpinned update instead of --target-version to avoid a downgrade refusal`,
				LogFileType.UPDATE_SERVICE,
			);
		}
		// Standalone global updates ALSO pass `--target-version <target>` whenever
		// the serving generation install advertises `update_target_version: true`
		// (including adopted `EXISTING_SERVER` daemons) and `<stable>/current` on
		// disk is not already strictly newer than `target` (`before === target`
		// stays pinned so a stale running daemon still rolls onto that exact
		// generation cleanly). Older servers without that capability fall back
		// cleanly to bare `update`, while combined updates fail closed above and
		// retain strict exact-version verification below.
		const launchPinnedTargetVersion =
			strictPinTargetVersion ||
			(!rebuildRoute && canPinGenerationTarget && !diskAheadOfTarget);
		if (
			!consolePath &&
			!rebuildRoute &&
			!launchPinnedTargetVersion &&
			!servingScript
		) {
			this.sendToRenderer("backend-update-error", {
				message: t("ui.updates.service.install_not_found.message"),
				phase: "update",
				authored: "message",
				logPath: serverUpdateLogPath(),
			});
			return false;
		}
		/*
		 * The rebuild does more than move a pointer: it snapshots the checkout's ref,
		 * builds a wheel from it and reinstalls the tool. Measured on this machine, a
		 * cold `lop-update` is minutes - so it gets its own budget, and the record's
		 * deadline is derived from the budget the run actually gets.
		 */
		const budgetMs = rebuildRoute
			? SOURCE_REBUILD_TIMEOUT_MS
			: GLOBAL_UPDATE_TIMEOUT_MS;
		/*
		 * THE OTHER HALF OF THE EVIDENCE, for the rebuild route only: `.lop-source`. A
		 * rebuild of the checkout keeps the version (`pyproject.toml` names the last
		 * release), so the version is not what moves - the marker's ref is - and reading
		 * the marker before the run is what makes the after reading comparable at all.
		 * Read through a fresh resolution here and again after the run, never from the
		 * prefix the check happened to see.
		 */
		const markerBefore = rebuildRoute
			? this.readRebuildMarkerState(installPath)
			: null;
		/*
		 * THE INSTALL LEG'S OWN SNAPSHOT, and the REBUILD route is the only arm that
		 * needs one: `lop update` on the generation layout lands beside every running
		 * process, while a rebuild reinstalls THIS MACHINE'S CHECKOUT in place - the
		 * 2026-09-15 shape, where 36 sessions went with no exit record - so a runtime
		 * it kills is a runtime this pass has to put back. It is NOT the snapshot the
		 * re-engage compares against (review round 1, M2): on this route the install
		 * can be half an hour, and a pre-install reading used as the before-side of a
		 * restart diff re-engages sessions that retired legitimately in between and
		 * misses every session created after it.
		 */
		const fleetBeforeInstall = rebuildRoute
			? await this.readFleetSnapshot(backend)
			: null;
		/*
		 * THE PRE-SWAP READINGS THE POST-CONDITION NEEDS (2026-09-30, generation
		 * installs only):
		 *
		 *  - the serving PROCESS's instance token, read before the run - the left
		 *    half of the move proof. It has to be taken HERE because by the time
		 *    the updater exits it has already reloaded the process (that is the
		 *    reload this reads), and the pre-swap identity is gone;
		 *  - the fleet as it is now, the liveness fallback's BEFORE-set for the
		 *    straggler census. The census prefers the build-accurate runtime roster
		 *    (`readRuntimeCensus`); this is what it falls back to when the roster
		 *    does not answer, and a snapshot taken after the run could not say
		 *    which sessions were already live when the rollover started.
		 *
		 * Both are absences when unreadable, and the verdict treats them as such:
		 * no instance reading means "not proven moved" (restart fallback for an
		 * app-owned daemon), and a null snapshot means the liveness fallback
		 * measures nothing rather than inventing a count.
		 */
		const serveInstanceBefore = generationInstall
			? this.servingRecordReadings().instanceId
			: null;
		const attachedCurrentEntry =
			generationInstall &&
			backend.getStartupMode() === LocalOperatorStartupMode.EXISTING_SERVER &&
			backend.isUsingExternalBackend()
				? installPointerPath(installPath)
				: null;
		const ownedCurrentEntry =
			generationInstall && !backend.isUsingExternalBackend()
				? installPointerPath(installPath)
				: null;
		const fleetBeforeUpdate = generationInstall
			? await this.readFleetSnapshot(backend)
			: null;
		if (
			rebuildRoute &&
			!(await this.drainFleetForUpdate({
				backend,
				command: freshPlan.updateCommand ?? null,
			}))
		) {
			return false;
		}
		/*
		 * The phase is announced BEFORE the child starts, because on a realistic cold
		 * cache the install is ~47 s and the restart ~15 s of one unchanging panel:
		 * the bar animated and nothing else moved, so a user could not tell a working
		 * install from a hung one, and the panel's only cost claim ("will temporarily
		 * go offline") described the phase that had not started yet (UX U4).
		 */
		this.sendToRenderer("backend-update-progress", {
			phase: "installing",
			sourceRebuild: rebuildRoute,
		});
		/*
		 * The durable record of an attempt that nobody is watching (UX U6). It is
		 * written BEFORE the spawn because the case it exists for is the app dying
		 * while the child keeps running - measured: killed 10 s in, the installer
		 * finished on its own, created a generation and flipped the pointer with no app
		 * alive, and the next launch read that as the state it had always been in. It
		 * is cleared as soon as this attempt reaches its own verdict, which is the
		 * only thing that makes it mean "nobody saw this end".
		 */
		const marker = {
			before,
			target,
			startedAt: new Date().toISOString(),
			// The record's own budget, so a reader can tell a run that is going from a
			// record that outlived it without consulting a clock the app chose later.
			deadlineAt: new Date(Date.now() + budgetMs).toISOString(),
			groupPid: null,
			groupStartedAt: null,
			/*
			 * The install this attempt runs, recorded so a later launch does not have to resolve
			 * one of its own: the reconciliation reads this, and a marker without it (an older
			 * build's) is the only case that falls back.
			 *
			 * RECORDED THROUGH ITS OWN POINTER where the layout has one, so the record outlives
			 * the tree it names: on a generation install the flip an install performs is visible
			 * only through `<stable>/current`, and the generation this attempt started from is
			 * unreferenced the moment it is superseded - which makes it prunable, and a record
			 * naming a pruned tree reads as "nothing moved" for an install that landed. A record
			 * an older build wrote carries the concrete generation path instead, which the reader
			 * resolves through the same pointer (`installPointerPath` is idempotent, so both
			 * spellings land in the same place).
			 */
			installPath: installPointerPath(installPath),
		};
		writePendingServerUpdateMarker(this.markerDir(), marker);
		const run = await this.runGlobalUpdate(
			rebuildRoute && rebuildPath !== null
				? { path: rebuildPath, args: [] }
				: launchPinnedTargetVersion && normalizedTarget && servingScript
					? {
							path: servingScript,
							args: ["update", "--target-version", normalizedTarget],
						}
					: /*
						 * THE SERVING INSTALL'S OWN FRONT END when it has one, and the shim's
						 * resolution only as the fallback: the identity above is that script's, so
						 * running anything else would update one install and verify another - the
						 * seam this case classifies (review round 5, Q-1 = M2).
						 */
						{ path: installPath ?? "", args: ["update"] },
			budgetMs,
			(pid) => {
				/*
				 * THE IDENTITY, TAKEN WHILE THE LEADER IS CERTAINLY ALIVE. A pid outlives its
				 * meaning once the process is gone - the number is handed to anything - so the
				 * record carries the stamp the kernel reports for the group it started, and a
				 * later reader compares the two rather than asking whether some pid answers
				 * `kill -0` (review round 3, Q-3's sibling).
				 */
				writePendingServerUpdateMarker(this.markerDir(), {
					before,
					target,
					startedAt: marker.startedAt,
					deadlineAt: marker.deadlineAt,
					groupPid: pid,
					groupStartedAt: readProcessStartStamp(pid),
					installPath: installPointerPath(installPath),
				});
			},
		);
		const after = this.readInstallVersionAt(installPath);
		const markerAfter = rebuildRoute
			? this.readRebuildMarkerState(installPath)
			: null;
		/*
		 * A STOPPED GROUP THAT IS STILL ALIVE KEEPS ITS RECORD. The verdict is in this
		 * process, so on every other path the record's job is done and the panel carries
		 * the outcome; but when the stop signal left a live group behind, a real installer
		 * may still be replacing the install tree, and the record is what makes the next
		 * launch (or the next press) see that before starting a second one. The watcher
		 * clears it when the group goes.
		 */
		const groupSurvived =
			run.timedOut && run.groupStillRunning && run.groupPid !== null;
		if (!groupSurvived) clearPendingServerUpdateMarker(this.markerDir());
		const landed =
			run.exitCode === 0 &&
			(rebuildRoute
				? didSourceRebuildLand({
						before: markerBefore ?? { ref: null, mtimeMs: null },
						after: markerAfter ?? { ref: null, mtimeMs: null },
					})
				: strictPinTargetVersion
					? after !== null && target !== null && after === target
					: didUpgradeLand({ before, after, target }));
		if (!landed) {
			const running = await this.getInstalledBackendVersion();
			/*
			 * THE DIAGNOSIS, NOT THE TAIL. `stderrTail` took the last lines, which for
			 * `lop-update` is the line that tells the reader to bypass the guard that just
			 * refused them (`--skip-remote-check`), while the verdict and the SHAs sit at
			 * the head (review round 2, U7). `installDiagnosisLines` is where that rule
			 * lives, and it applies to both routes: an installer's last line is its exit
			 * reason for a crash and its bypass advice for a refusal, and the app must not
			 * hand over the second as the remedy.
			 */
			const diagnosis = installDiagnosisLines(
				run.stderr.length > 0 ? run.stderr : run.stdout,
			);
			/*
			 * THE STRUCTURED CAUSE, taken from the same stdout the post-condition read
			 * (contract 2026-10-24). Parsed on the failing branch too, because this is
			 * the branch the contract exists for: the updater prints ONE report line at
			 * exit, and its `failure` block is the only account of WHY that does not
			 * depend on which stream happened to carry startup chatter first.
			 *
			 * MEASURED ON THE INCIDENT (2026-10-24): the stderr was 1,475 characters,
			 * opening with two startup advisories of 355 and 427. `installDiagnosisLines`
			 * takes the head and slices it at 800 characters, so it returned the first
			 * advisory, the second, and sixteen characters of a third - while the cause,
			 * `fresh PyPI latest is 0.88.4, not 0.89.0`, sat on line 6 and never reached
			 * the panel. The diagnosis is still the raw-output fallback; it cannot be the
			 * diagnosis when its budget is spent before the verdict arrives.
			 *
			 * `parseUpdateReport` returns null for a build that predates the contract.
			 * The `message` is the legacy sentence either way: when `failure` is present
			 * the renderer composes the localized cause and remedy from it, and when it
			 * is absent the renderer shows that sentence exactly as before.
			 */
			const failedReport = parseUpdateReport(run.stdout)?.failure ?? null;
			/*
			 * The serve arm's restart action needs the same ownership readings the
			 * skew panel takes, so they travel with the cause rather than being
			 * guessed in the renderer. `after` is the install reading and `running`
			 * is the process the reader is talking to.
			 */
			const failureStartupMode = this.backendService?.getStartupMode();
			const failureAppOwnedEnvironment = failureStartupMode
				? this.appOwnsInstall(failureStartupMode, serving)
				: false;
			logger.error(
				`${rebuildRoute ? "Source rebuild" : "Global install update"} did not land (exited ${run.exitCode}, ran ${run.ran}${groupSurvived ? `, group ${run.groupPid} still alive` : ""}): ${before ?? "unknown"} -> ${after ?? "unknown"}${rebuildRoute ? `, marker ${markerBefore?.ref ?? "none"} -> ${markerAfter?.ref ?? "none"}` : ""}, running backend reports ${running ?? "no reading"}`,
				LogFileType.UPDATE_SERVICE,
			);
			const failureMessage = serverUpdateFailureSentence({
				rebuildRoute,
				ran: run.ran,
				exitCode: run.exitCode,
				groupSurvived,
				diagnosis,
				target,
				after,
				before,
				updateCommand: freshPlan.updateCommand ?? null,
			});
			// Nothing moved, so nothing is restarted: the daemon that was serving is
			// still serving, on the build it loaded.
			this.sendToRenderer("backend-update-error", {
				message: failureMessage,
				/*
				 * THE STRUCTURED ARM KEEPS THE VERBATIM RECORD (QA round 2 decision). The
				 * primary block paraphrases the cause and never quotes it, and the record
				 * is collapsed, so there is no duplicate on screen; a reader who expands
				 * it is asking for the updater's exact sentence, including the verdict.
				 *
				 * THE LEGACY ARM has no structured cause and its sentence is the one that
				 * can quote the same text; the only duplicate identifiable there is a raw
				 * line equal to the message itself, and whole-line matching leaves an
				 * unrelated warning that merely contains it intact (R2-F1).
				 */
				installerOutput: failedReport
					? /*
						 * The whole stream, not the diagnosis head: the record keeps the
						 * updater's exact sentence even when it sat past the 800-character
						 * head the old panel sliced (the incident's line 6). The stderr is
						 * the installer's own record; `diagnosis` is the fallback when the
						 * stream is empty and the report arrived on stdout.
						 */
						run.stderr.trim() || diagnosis || undefined
					: stripFailureSentence(diagnosis, failureMessage) || undefined,
				failure: failedReport
					? {
							step: failedReport.step,
							kind: failedReport.kind,
							exitCode: failedReport.exit_code,
							error: failedReport.error,
							target,
							installVersion: after,
							runningVersion: running,
							restartable: this.backendIsAppOwned(),
							appOwnedEnvironment: failureAppOwnedEnvironment,
							command: freshPlan.updateCommand ?? null,
							// A boolean, not the short-circuit's `undefined` on a test double.
							groupSurvived: Boolean(groupSurvived),
						}
					: undefined,
				phase: "update",
				authored: "message",
				logPath: serverUpdateLogPath(),
			});
			return false;
		}

		logger.info(
			`Global install updated: ${before ?? "unknown"} -> ${after ?? "unknown"}`,
			LogFileType.UPDATE_SERVICE,
		);

		/*
		 * THE POST-CONDITION DECISION (2026-09-30). What used to decide this branch
		 * was a DIFF of the install's versions (`installAlreadyCurrent` =
		 * `before === after`), and that is racy by construction on a machine where
		 * several actors install concurrently: measured 2026-09-30, a concurrent
		 * installer flipped the `current` pointer before the app's `before` read,
		 * the app saw `0.64.10 -> 0.64.10`, read "nothing left to install", took
		 * the restart branch, and KILLED the serve its own updater had just
		 * reloaded onto the new build - paying ~20 s of restart plus the 60 s
		 * retire wait after a rollover that had already landed.
		 *
		 * The replacement reads the machine, not the expectation. After the updater
		 * exits, `serveMovedOntoBuild` proves the move from the serving process's
		 * OWN record (a changed `instance_id` - the reload machinery's own proof -
		 * on a build at-or-past the target) plus `/health` liveness. `/health`'s
		 * `version` is never read: it is computed from the metadata on disk when it
		 * ANSWERS, so it reports the newer install while a process serves old code
		 * from memory. Proven moved → complete without bouncing the process. Not
		 * proven and the daemon is the app's → the restart fallback below. Not
		 * proven and the daemon is adopted → the skew report, exactly as before: a
		 * process this app did not start is not the app's to bounce.
		 *
		 * RACE-PROOF BY CONSTRUCTION: nothing in the verdict compares the two
		 * INSTALL readings, so an install that was already current when the app
		 * looked (a concurrent actor flipped it) still takes the no-restart path
		 * when the serving process is provably on the new build - while the press
		 * that has genuinely nothing to move (the skew panel's "restart the server
		 * onto the new build" control over a process that never moved) still
		 * restarts, because an unchanged instance is not proof of a move.
		 *
		 * The updater's structured report (`update.report.v1`) joins as evidence
		 * where the record cannot speak: its `serve[0].instance` is the token
		 * fallback when no record could be read, and its `daemons` array is the
		 * only daemon-moved evidence that exists (tunnel and wakes have no surface
		 * this app can read). With no report line - a core build that predates it -
		 * the log says so plainly and the daemons are best-effort: serve is proven
		 * by its record alone.
		 */
		const updateReport = generationInstall
			? parseUpdateReport(run.stdout)
			: null;
		let serveRecordAfter: ReturnType<UpdateService["servingRecordReadings"]> =
			servingInstallReadings(null);
		let serveHealthOk: boolean | null = null;
		let serveMovedWithoutRestart = false;
		if (generationInstall) {
			// Await any in-flight successor re-anchor (or reconcile a chained
			// rollover from a successor generation with no ChildProcess exit event)
			// before inspecting `servingRecordReadings()` so a completed zero-downtime
			// handoff is proven rather than mistimed into a bounce or ownership loss.
			await backend.reconcileOwnedServeAfterRollover?.();
			serveRecordAfter = this.servingRecordReadings();
			serveHealthOk = await this.checkBackendHealth();
			serveMovedWithoutRestart =
				serveMovedOntoBuild({
					instanceBefore: serveInstanceBefore,
					recordAfter: serveRecordAfter,
					installVersion: after,
					target,
					reportServe: updateReport?.serve[0] ?? null,
					healthOk: serveHealthOk,
				}) &&
				(!strictPinTargetVersion || serveRecordAfter.bootVersion === target);
			this.logRolloverEvidence({
				report: updateReport,
				moved: serveMovedWithoutRestart,
				instanceBefore: serveInstanceBefore,
				recordAfter: serveRecordAfter,
				healthOk: serveHealthOk,
			});
		}
		if (serveMovedWithoutRestart) {
			/*
			 * THE ROLLOVER LANDED BY ITSELF: the updater reloaded the serving
			 * process in place, so the app completes WITHOUT bouncing it. No restart
			 * means no retire wait - the tail is ONE straggler census read, and the
			 * sessions it counts keep their runtimes and roll onto the new build at
			 * their own next idle (the 2026-09-29 directive: idle is what switches
			 * them, and nothing here waits on that).
			 */
			const census = await this.readStragglerCensus({
				backend,
				current: serveRecordAfter.bootVersion ?? after ?? target,
				before: fleetBeforeUpdate,
			});
			logger.info(
				`The server serving this app moved onto ${serveRecordAfter.bootVersion ?? "the new build"} without a restart (instance changed, /health answered, ${census.count ?? "no"} straggler(s) counted from ${census.source ?? "no"} reading); completing without bouncing it`,
				LogFileType.UPDATE_SERVICE,
			);
			this.sendToRenderer("backend-update-completed", {
				installVersion: after,
				/*
				 * THE RECORD's reading, not `/health`'s (round 2, T1): the panel
				 * compares these two strings, and only the process's own record
				 * names the build it actually loaded. The moved verdict requires
				 * a boot reading, so this arm cannot send a null it proved.
				 */
				runningVersion: serveRecordAfter.bootVersion,
				moved: true,
				restarted: false,
				restartable: this.backendIsAppOwned(),
				/*
				 * FALSE BY CONSTRUCTION, and stated rather than left absent: this arm is
				 * the global install's own updater, so the environment it moved is never
				 * the app's managed one (design D5).
				 */
				appOwnedEnvironment: false,
				sessionsOnOldBuild: census.count,
				sessionsOnOldBuildSource: census.source,
			});
			return true;
		}
		if (backend.isUsingExternalBackend()) {
			/*
			 * A daemon this app did not start is NOT the app's to bounce. It keeps
			 * serving the build it loaded - the backend refuses the handover contract in
			 * production (`local_operator/server/retire.py`), and this app's own
			 * observation of the build announcement deliberately does not act on it - so
			 * the app reports the skew and leaves the process alone. A supervised daemon
			 * has already been refreshed by `lop update` itself
			 * (`refresh_daemons_after_upgrade`), and the existing probe loop re-attaches.
			 */
			const health = await this.getInstalledBackendVersion();
			/*
			 * The reading that travels is the PROCESS's own, not `/health`'s (round 2,
			 * T1). In the case this branch exists for they are the same install and
			 * `/health` has already moved with it, so a pair built from it is equal and
			 * the renderer's guard suppresses the notice by construction - while the
			 * daemon the reader is talking to still serves the old build.
			 */
			const record = this.servingRecordReadings();
			const running = record.bootVersion ?? health;
			const converging = this.beginAttachedPromotion({
				report: updateReport,
				before,
				after,
				currentEntry: attachedCurrentEntry,
				record,
				previousInstance: serveInstanceBefore,
			});
			logger.info(
				`Install moved to ${after ?? "unknown"}; the attached backend still reports ${running ?? "no reading"}${running === health ? "" : ` (its own record; /health answers ${health ?? "no reading"})`}`,
				LogFileType.UPDATE_SERVICE,
			);
			/*
			 * BOTH readings travel, and both surface: this used to log the skew and send
			 * a null payload, so the renderer answered with "Server update completed
			 * successfully" and a six-second toast while the daemon the user was talking
			 * to kept serving the old build, with nothing else ever saying so - the
			 * install is now latest, so no later check re-offers it (review R1-3,
			 * QA Q-2, UX U1). `restarted: false` is the whole reason the panel has
			 * something to say: the app deliberately does not bounce a daemon it did not
			 * start, so the honest report is "the install moved; this server has not".
			 * `moved: false` states the same fact as a distinction the panel can key
			 * copy from (2026-09-30) rather than inferring it from two readings.
			 */
			this.sendBackendUpdateCompletion({
				installVersion: after,
				runningVersion: running,
				...(converging ? { converging } : {}),
				...(record.prefix && installPath
					? {
							installScope:
								attachedCurrentEntry ??
								installPointerPath(installPath) ??
								undefined,
						}
					: {}),
				restarted: false,
				moved: false,
				restartable: this.backendIsAppOwned(),
				/*
				 * FALSE BY CONSTRUCTION, and stated rather than left absent: this arm is
				 * the global install's own updater, so the environment it moved is never
				 * the app's managed one (design D5).
				 */
				appOwnedEnvironment: false,
			});
			return true;
		}
		if (generationInstall) {
			/*
			 * ZERO-DOWNTIME OWNED ROLLOVER: when `lop update` exited `ok: true` and
			 * reported a background serve retry in flight (`move pending, retrying in
			 * the background`) AND our live owned server still answers `/health` 200
			 * (and has not explicitly declared `reloadable: false`), track
			 * convergence until the background move finishes instead of killing a
			 * live healthy server and causing a multi-minute outage under load.
			 */
			if (
				!strictPinTargetVersion &&
				serveHealthOk === true &&
				serveRecordAfter.reloadable !== false
			) {
				const converging = this.beginAttachedPromotion({
					report: updateReport,
					before,
					after,
					currentEntry: ownedCurrentEntry,
					record: serveRecordAfter,
					previousInstance: serveInstanceBefore,
					owned: true,
				});
				if (converging) {
					// Emit `converging: true` synchronously right after arming
					// `attachedPromotion` (no `await` gap in between) so an early
					// `observeAttachedPromotion` can never emit `convergenceEnded` first.
					// `beginAttachedPromotion` already proved `serveRecordAfter.bootVersion`
					// is non-null (`=== before`).
					logger.info(
						`Install moved to ${after ?? "unknown"}; the owned server is rolling over in the background (instance ${serveRecordAfter.instanceId ?? "no reading"}, /health answered 200); tracking convergence without restarting it`,
						LogFileType.UPDATE_SERVICE,
					);
					this.sendBackendUpdateCompletion({
						installVersion: after,
						runningVersion: serveRecordAfter.bootVersion,
						converging: true,
						...(serveRecordAfter.prefix && installPath
							? {
									installScope:
										ownedCurrentEntry ??
										installPointerPath(installPath) ??
										undefined,
								}
							: {}),
						restarted: false,
						moved: false,
						restartable: this.backendIsAppOwned(),
						appOwnedEnvironment: false,
					});
					return true;
				}
			}
			logger.info(
				`Install moved to ${after ?? "unknown"}; the serving process's own record does not prove it moved onto the new build (instance ${serveInstanceBefore ?? "no reading"} -> ${serveRecordAfter.instanceId ?? "no reading"}, boot ${serveRecordAfter.bootVersion ?? "no reading"}, /health ${serveHealthOk ? "answered" : "did not answer"}); restarting the daemon this app owns onto it`,
				LogFileType.UPDATE_SERVICE,
			);
		}

		/*
		 * The app owns this daemon, so it is the one process that has to move onto
		 * the new build - and the same tail the bundled path runs: restart, health,
		 * hold the reported version to the target, then announce and put back what
		 * the move displaced.
		 *
		 * THE RESTART NO LONGER WAITS ON THE FLEET (2026-09-29, the operator's
		 * directive: "we don't need to wait for all sessions to drain and turn
		 * over, once the daemon, relays, all the central components roll over,
		 * then we just allow all sessions to idle and on idle they should switch
		 * over"). The drain this leg used to run through refused the press on
		 * exactly the busy machine the update was wanted on - the operator's own
		 * log: "Refusing to restart: the fleet did not drain in 602562ms (busy, 21
		 * mid-turn ...)" - while buying nothing: runtimes are detached and
		 * converge onto the new build at their own next idle, so a daemon bounce
		 * cuts no turns. The fleet-drain gate lives on the REBUILD route's INSTALL
		 * leg instead, where a tree rewrite can cut one (`drainFleetForUpdate`).
		 */
		logger.info(
			"Restarting backend service onto the updated install...",
			LogFileType.UPDATE_SERVICE,
		);
		this.sendToRenderer("backend-update-progress", { phase: "restarting" });
		/*
		 * THE SNAPSHOT IS TAKEN AT THE MOMENT THE RESTART ACTS (review round 1, M2).
		 * Everything before this line can be an install - up to half an hour on the
		 * rebuild route (whose own drain runs before THAT leg), minutes on a
		 * generation press - and a snapshot from the far side of that wait is a
		 * diff over the wrong interval: it re-engages sessions that had already
		 * retired when the restart began, and it cannot see one created while the
		 * app was waiting. Taken here, reading the daemon the restart is about to
		 * bounce, the diff is exactly "this session had a runtime when the restart
		 * began and does not now".
		 */
		const fleetBeforeRestart = await this.readFleetSnapshot(backend);
		/*
		 * THE STOP'S DRAIN IS BOUNDED HERE (2026-09-30). This is the update
		 * fallback - reached only when the serve reload was NOT proven to have
		 * landed - so the process being stopped is about to be replaced, and
		 * waiting out uvicorn's unbounded connection drain in full (measured
		 * ~10 s, ended by escalation anyway) is pure cost. The escalation itself
		 * is unchanged: SIGTERM, the shorter grace, SIGKILL, the force wait. The
		 * ordinary restart callers (the drift repair, the app-owned environment
		 * path) keep the default grace.
		 */
		const restartSuccess = await backend.restart({
			stopGraceMs: UPDATE_RESTART_STOP_GRACE_MS,
		});
		if (!restartSuccess) {
			logger.error(
				"Backend service restart failed after the global install update",
				LogFileType.UPDATE_SERVICE,
			);
			return await this.reportPostInstallVerificationFailure({
				message: t("ui.updates.service.no_restart.message"),
				windowsSwapRoute,
				backend,
				installPath,
				before,
				target,
			});
		}
		const healthy = await this.checkBackendHealth();
		if (!healthy) {
			logger.error(
				"Backend service restarted but the health check failed; retrying once",
				LogFileType.UPDATE_SERVICE,
			);
			await backend.start();
			if (!(await this.checkBackendHealth())) {
				return await this.reportPostInstallVerificationFailure({
					message: t("ui.updates.service.no_restart_properly.message"),
					windowsSwapRoute,
					backend,
					installPath,
					before,
					target,
				});
			}
		}
		const reported = await this.waitForBackendVersion(
			// The rebuild keeps the version, so there is no target to hold it to: the
			// version the restarted daemon reports is the CHECKOUT's, and holding it to
			// the release the app offered would fail a restart that landed (the same
			// reasoning as `sourceBuild` in the prompt). What is held is that the daemon
			// is back and answering at all.
			rebuildRoute ? null : target,
		);
		if (reported === null || (strictPinTargetVersion && reported !== target)) {
			logger.error(
				`Backend restarted onto the updated install but did not report ${target ?? "the target version"} (reported ${reported ?? "no reading"})`,
				LogFileType.UPDATE_SERVICE,
			);
			return await this.reportPostInstallVerificationFailure({
				message: target
					? t("ui.updates.panel.service.restart.message_version", {
							version: target,
						})
					: t("ui.updates.panel.service.restart.message"),
				windowsSwapRoute,
				backend,
				installPath,
				before,
				target,
			});
		}
		logger.info(
			`Backend reports version ${reported} after the global install update`,
			LogFileType.UPDATE_SERVICE,
		);
		/*
		 * WHAT THE SWAP DISPLACED COMES BACK (the host tool's step 5), and it runs
		 * AFTER the server is healthy and BEFORE the panel says the update is done:
		 * a restart that leaves a runtime gone is the half nothing else repairs, and
		 * the unwatched `daemon`-kind sessions in particular have no viewer to
		 * re-engage them. Before the completion, because a "finished" that outranks
		 * the repair would be the wrong claim.
		 */
		const reengageSnapshot = unionFleetSnapshots(
			fleetBeforeInstall,
			fleetBeforeRestart,
		);
		/*
		 * TWO TAILS, BY ROUTE (2026-09-30).
		 *
		 * REBUILD keeps the existing retire wait, unchanged: a rebuild rewrites the
		 * tree a live runtime is reading, so runtimes really do die under it and the
		 * wait's own convergence horizon is the interval the re-engage is for
		 * (design §7.1: "keep `reengageDisplacedSessions` semantics for the rebuild
		 * route, where the drain legitimately stays").
		 *
		 * THE GENERATION FALLBACK gets ONE read instead: engage only the sessions
		 * that read shows without a runtime, then stop. A serve bounce displaces
		 * nothing by itself - session runtimes are detached and survive it, retiring
		 * on their own build check whenever their next idle is - and the measured
		 * ordinary shape (2026-09-30) was an idle-gated fleet that never moved, so
		 * the 60 s grace expired in full with nothing engaged while the press-to-end
		 * took 108.75 s. The wait's opportunity is idle's job now (the 2026-09-29
		 * directive); the honest statement replaces it.
		 *
		 * THE COUNT IS THE BUILD-ACCURATE CENSUS (design §5) on both routes: the
		 * machine's runtime roster counts runtimes whose own `build_version` is not
		 * the build the server is on, falling back - when the roster does not answer
		 * - to the liveness reading this field always was (the pre-swap sessions
		 * still resident), tagged with its source so the notice's words match the
		 * reading. Null - not measured - when neither source answers; the completion
		 * is ALWAYS sent, because a reading that could not be taken may not turn a
		 * landed update into an error.
		 */
		let sessionsOnOldBuild: number | null;
		let sessionsOnOldBuildSource: "build" | "liveness" | null;
		if (rebuildRoute) {
			const reengage =
				reengageSnapshot !== null
					? await this.reengageFleetAfterRestart(backend, reengageSnapshot)
					: null;
			const census = await this.readStragglerCensus({
				backend,
				current: after ?? target,
				resident: reengage !== null ? reengage.stillResident : null,
			});
			sessionsOnOldBuild = census.count;
			sessionsOnOldBuildSource = census.source;
		} else {
			const resident = await this.engageDisplacedAfterFallbackRestart(
				backend,
				reengageSnapshot,
			);
			const census = await this.readStragglerCensus({
				backend,
				current: reported ?? after ?? target,
				resident,
			});
			sessionsOnOldBuild = census.count;
			sessionsOnOldBuildSource = census.source;
		}
		this.sendToRenderer("backend-update-completed", {
			installVersion: after,
			runningVersion: reported,
			restarted: true,
			/*
			 * The app moved this daemon onto the new build with the restart, and the
			 * distinction is stated where it was proven (`reported` was held
			 * at-or-past the target above). Absent on the rebuild route, which keeps
			 * its version and its own sentence.
			 */
			...(rebuildRoute ? {} : { moved: true }),
			sessionsOnOldBuild,
			sessionsOnOldBuildSource,
		});
		return true;
	}

	/**
	 * Report a server update that landed while no app was supervising it.
	 *
	 * The other half of UX U6: the marker above survives exactly when the app died
	 * mid-attempt, and the installer is a child that outlives its parent, so the
	 * update can land with nothing watching. The end state is coherent on its own -
	 * the app comes up on the new build and reports it - which is why this reports
	 * the fact ONCE rather than treating a stale marker as a failure: there is no
	 * remedy to offer and no version to hold anyone to, only a sentence the user has
	 * never seen about an update they started.
	 *
	 * Cleared either way: a marker whose install did NOT move describes an
	 * interrupted attempt whose reason is in the log, and re-reporting it on every
	 * launch would be a permanent warning about a state the app has since read
	 * correctly (and the failure path keeps no record for the app to re-read).
	 */
	private async reportUnattendedServerUpdate(): Promise<void> {
		const marker = readPendingServerUpdateMarker(this.markerDir());
		if (!marker) return;
		/*
		 * A RECORD WHOSE GROUP IS STILL OURS IS LEFT ALONE. This path exists to report
		 * an update that landed while nothing was watching, and it clears the record as
		 * it reports; but a record naming a live, unexpired group is a run that has not
		 * ended, and clearing it here would take away the evidence the next press reads
		 * before it refuses to start a second updater (review round 3, Q-3's sibling).
		 * The generation's own workspaces are the other half of this: nothing here
		 * signals anything.
		 */
		const recordedPid = marker.groupPid ?? null;
		const recordedAlive =
			recordedPid !== null && isInstallGroupAlive(recordedPid);
		const outcome = evaluatePendingServerUpdateMarker({
			marker,
			groupAlive: recordedAlive,
			liveGroupStamp:
				recordedAlive && recordedPid !== null
					? readProcessStartStamp(recordedPid)
					: null,
		});
		if (outcome.kind === "running") {
			logger.warn(
				`A server update recorded at ${marker.startedAt} is still running (group ${recordedPid}, ${outcome.reason}); leaving its record in place`,
				LogFileType.UPDATE_SERVICE,
			);
			return;
		}
		/*
		 * THE INSTALL THE RECORD NAMES, not one this launch resolves. Pre-fix both sides of
		 * this comparison were the shim, so they agreed by construction; once the press began
		 * running the serving install, the `after` read had to follow it, or the
		 * reconciliation reported the wrong tree - a landed update as "did not move the
		 * install", and a no-op as a success when only the shim had moved (review round 7,
		 * M1: the fourth site this seam was found at, one round at a time).
		 *
		 * A record from an older build carries no path. Falling back to the shim there is
		 * deliberate and logged, because the alternative - saying nothing - would drop the
		 * unattended report for an upgrade that really did happen.
		 */
		const recordPath = marker.installPath ?? null;
		const after = this.readInstallVersionAt(
			recordPath ?? this.resolveLocalOperatorPath(),
		);
		if (recordPath === null) {
			logger.warn(
				`The update record from ${marker.startedAt} names no install (written by an older build); reading the shim's resolution instead`,
				LogFileType.UPDATE_SERVICE,
			);
		}
		clearPendingServerUpdateMarker(this.markerDir());
		if (!after || after === marker.before) {
			logger.info(
				`A server update started at ${marker.startedAt} did not move the install (still ${after ?? "no reading"}); nothing to report on this launch`,
				LogFileType.UPDATE_SERVICE,
			);
			return;
		}
		/*
		 * THE SERVING DAEMON'S OWN READING, and this is UX U14's cause. The event
		 * used to carry `runningVersion: null` deliberately, on the reasoning that the
		 * attempt landed while nothing was watching - so the renderer had no reading
		 * to compare the install against and announced a skew it could not see. On the
		 * ordinary graceful-quit path the app comes back and spawns its daemon from
		 * the landed install (the reading is the install's own version), while the
		 * panel headed itself "The server is on an older build than the install" and
		 * told the user to restart the app that was painting it - with Settings one
		 * second later reading the new version.
		 *
		 * The read is the same one the check uses, taken at the same moment (the app's
		 * backend is up by now: discovery runs before the first check), so the
		 * renderer's own guard can say whether the two readings actually differ and
		 * stay silent when they agree. Unreadable stays null, and null is silence: the
		 * panel may not claim a skew it cannot see.
		 *
		 * AND IT IS THE PROCESS'S OWN RECORD (review round 2, T1), not `/health`: the
		 * install just landed on disk, so `/health` on this launch answers with ITS
		 * version - the two readings are equal by construction and the guard mutes the
		 * very skew this event exists to carry. The record is what the daemon loaded,
		 * which on the app-owned path is the landed install (both agree and the panel
		 * stays silent, as UX U14 requires) and on an adopted one is the older build the
		 * reader has to restart themselves.
		 */
		const health = await this.getInstalledBackendVersion();
		const running = this.eventRunningVersion(health);
		logger.info(
			`A server update that no app was supervising landed: ${marker.before ?? "unknown"} -> ${after}; the backend serving this launch reports ${running ?? "no reading"}${running === health ? "" : ` (its own record; /health answers ${health ?? "no reading"})`}`,
			LogFileType.UPDATE_SERVICE,
		);
		this.sendToRenderer("backend-update-completed", {
			installVersion: after,
			runningVersion: running,
			restarted: false,
			unattended: true,
			restartable: this.backendIsAppOwned(),
			/*
			 * False, and it is also the honest answer to UX U3: the marker is written
			 * on the global path only, and this reader compares it against
			 * `readGlobalInstallVersion()` - the install the global updater moves -
			 * so nothing here is a statement about the app's own environment.
			 */
			appOwnedEnvironment: false,
			before: marker.before,
		});
	}

	public async updateBackend(targetVersion?: string): Promise<boolean> {
		if (
			this.backgroundPrestageInFlight ||
			this.backgroundPrestageDelayTimer !== null
		) {
			await this.cancelBackgroundPrestage();
		}
		const release = acquireUpdateOperation("backend");
		if (!release)
			return this.reportServerUpdateBusy(
				currentUpdateOperation() === "backend",
			);
		return runUpdateOperation(release, async (transfer) => {
			if (this.livePendingInstallMarker()) return this.reportServerUpdateBusy();
			return this.runBackendUpdate(targetVersion, false, transfer);
		});
	}

	private reportServerUpdateBusy(sameKind = false): false {
		logger.warn("An update is already running", LogFileType.UPDATE_SERVICE);
		this.sendToRenderer("backend-update-error", {
			message: sameKind
				? t("ui.updates.service.already_running.message")
				: t("ui.common.updates.update_notification.failure_remedy_lock"),
			phase: "update",
			authored: "message",
			logPath: serverUpdateLogPath(),
		});
		return false;
	}

	private async runBackendUpdate(
		targetVersion: string | undefined,
		combined: boolean,
		transfer?: TransferUpdateOperation,
		combinedRoute?: CombinedServerRoute,
	): Promise<boolean> {
		logger.info("Updating backend...", LogFileType.UPDATE_SERVICE);
		/*
		 * THE UPDATE-IN-FLIGHT HOLD COVERS THE WHOLE PRESS, NOT JUST THE RESTART
		 * (review round 1, m1). `isAutoUpdating` is what the periodic drift check
		 * reads as its `update-in-flight` hold (`driftRestartDecision`), and it used
		 * to be raised around `backend.restart()` alone - so during a drain of up to
		 * ten minutes the drift check could find the pair stale, the fleet idle the
		 * moment the drain cleared, and bounce the daemon ITSELF: under the press,
		 * with no snapshot of its own and no re-engage, which is exactly the
		 * unguarded restart the fleet gate exists to remove. The restart-leg drains
		 * were removed on 2026-09-29 (the operator's directive; see `fleet-drain.ts`),
		 * so the longest remaining window a press holds the flag through is the
		 * REBUILD install leg's own drain plus its install - still far longer than
		 * the restart alone, and still a window the hold must cover.
		 *
		 * It also covers the press for the two readers inside the manager: a
		 * deliberate stop is not an "exited unexpectedly" dialog, and recovery does
		 * not race a restart that is already scheduled (`recoverFromDetachment`).
		 *
		 * The process lease prevents a second press from reaching this work, but
		 * the manager may already own its own hold. Do not clear that hold or
		 * reset its drain ledger.
		 */
		const backend = this.backendService;
		/*
		 * READ FROM THE MANAGER, and read OPTIONALLY: some callers of this method
		 * hand it a facade with only the two flags the old code touched
		 * (`scripts/update-robustness.test.mjs` and the QA rigs behind #371), and a
		 * hard call would break every one of them for a reading whose absence means
		 * exactly what the old code assumed - that the flag is ours to take.
		 */
		const heldElsewhere = backend?.checkIsAutoUpdating?.() === true;
		if (combined || !heldElsewhere) this.fleetDrainSpentMs = 0;
		if (!heldElsewhere) {
			backend?.setAutoUpdating(true);
		}

		try {
			// Check if we have a backend service and get its startup mode
			if (!this.backendService) {
				logger.error(
					"No backend service reference available, cannot update",
					LogFileType.UPDATE_SERVICE,
				);
				if (
					this.mainWindow &&
					!this.mainWindow.isDestroyed() &&
					this.mainWindow.webContents &&
					!this.mainWindow.webContents.isDestroyed()
				) {
					this.mainWindow.webContents.send("backend-update-error", {
						message: t("ui.updates.panel.service.no_backend.message"),
						phase: "update",
						authored: "message",
						logPath: serverUpdateLogPath(),
					});
				}
				return false;
			}

			const startupMode = this.backendService.getStartupMode();

			/*
			 * THE SAME SUBJECT THE OFFER NAMED. The plan is resolved for the install
			 * that is serving this app, read from `/health` the way the check reads
			 * it, because the action has to be about the install the panel described:
			 * resolving it from the shim on `PATH` while a different install serves
			 * the user is how pressing the button would run a command for an install
			 * that is already current.
			 */
			const running = await this.readRunningBackend();
			const serving = this.readServingInstall(running);

			// Handle different startup modes
			switch (startupMode) {
				case LocalOperatorStartupMode.NOT_STARTED:
					logger.info(
						"No python server is available, nothing to update",
						LogFileType.UPDATE_SERVICE,
					);
					if (
						this.mainWindow &&
						!this.mainWindow.isDestroyed() &&
						this.mainWindow.webContents &&
						!this.mainWindow.webContents.isDestroyed()
					) {
						this.mainWindow.webContents.send("backend-update-error", {
							message: t("ui.updates.panel.service.no_server.message"),
							phase: "update",
							authored: "message",
							logPath: serverUpdateLogPath(),
						});
					}
					return false;

				case LocalOperatorStartupMode.EXISTING_SERVER:
				case LocalOperatorStartupMode.GLOBAL_INSTALL: {
					// Both are environments the app does not own, and the operator's own
					// report is the one that mattered: a uv tool install told to run
					// `pip install --upgrade`. The plan classifies the install from what
					// it actually is (the shim's target, the script's shebang, uv's
					// receipt, the installers' own listings, the dist-info's own markers)
					// and names the command that owns it - or names none, rather than
					// defaulting to pip (reviews R10, U4, D4, R13, Q5).
					const plan = await this.resolveBackendUpdatePlan(
						startupMode,
						serving,
					);
					if (combined) {
						const actualRoute = this.resolveCombinedBackendRoute(
							startupMode,
							serving,
							plan,
							running,
						);
						if (
							!actualRoute ||
							(combinedRoute && actualRoute !== combinedRoute)
						)
							return false;
					}
					// The caller's target when it named one (the "Update server" button
					// does), otherwise the published release the last check read: the
					// compatibility banner calls this with no target at all, and the
					// panel's version sentence then had nothing to render on the path
					// that actually produces it (review U17).
					const target =
						targetVersion ?? this.lastPublishedBackendVersion ?? null;

					/*
					 * THE APP'S OWN SERVING INSTALL, routed to the path that can actually move
					 * it.
					 *
					 * #318 - which landed on `main` while this branch was in review - resolves
					 * WHO OWNS the install serving this app, and for a daemon running out of
					 * the app's managed environment it answers `serving.appOwned`. The plan
					 * then says `canManageUpdate: false`, correctly: no package manager owns
					 * that tree, and `pip install --upgrade` inside a live environment is the
					 * in-place rewrite the managed layout exists to avoid.
					 *
					 * But the app CAN move it, by publishing a generation beside the published
					 * one and flipping the pointer - which is what this branch adds. This is the
					 * follow-up this PR's own body deferred until #318 landed ("When #318
					 * lands, its `serving.appOwned` arm should route to
					 * `updateAppOwnedEnvironment` too - a two-line follow-up on that diff"), and
					 * it is not optional: without it the publish path is unreachable on the
					 * exact machine this change was written for, where the startup mode is
					 * `GLOBAL_INSTALL` and only the SERVING reading knows the tree is the app's.
					 */
					if (serving.appOwned) {
						return await this.updateAppOwnedEnvironment(targetVersion ?? null);
					}
					if (plan.canManageUpdate && transfer) {
						let globalTarget = target;
						if (combined) {
							if (
								typeof targetVersion !== "string" ||
								targetVersion.trim() !== targetVersion ||
								!isReadableVersion(targetVersion)
							) {
								logger.warn(
									`Refusing combined global backend update: invalid target version "${String(targetVersion)}"`,
									LogFileType.UPDATE_SERVICE,
								);
								return false;
							}
							globalTarget = targetVersion;
						}
						/*
						 * The app runs the install's own updater. This is the ONE branch that
						 * may start an install without stopping the daemon first, and
						 * `plan.canManageUpdate` is what licenses it: the plan only says yes
						 * for a generation-based install, where the update lands in a tree
						 * no running process is reading.
						 */
						return await this.updateGlobalInstall(
							this.backendService,
							plan,
							globalTarget,
							transfer,
							{ pinTargetVersion: combined },
						);
					}

					logger.info(
						`Cannot manage the update for ${startupMode}: ${plan.detail}`,
						LogFileType.UPDATE_SERVICE,
					);
					// The panel names the version it is waiting for, so the producer has
					// to send one: the event carries no version of its own, and the
					// renderer used to reconstruct the target from whatever offer
					// happened to precede it (reviews U12, U17). The running version
					// travels too, because the sibling panel is able to say both and a
					// user comparing the two doors would expect the same sentence.
					//
					// BOTH READINGS ARE STRUCTURED FIELDS rather than a clause appended
					// to `detail`: the sentence that names them belongs in the panel's
					// prose, and the Details line is the classification evidence the
					// reader copies for support (review D3). `currentVersion` keeps the
					// meaning this payload has always had - the build the reader is
					// using - while `installVersion` is what an update would move.
					// The reading taken above, deliberately not a second fetch: this
					// event and the offer it answers must describe one server, and a
					// daemon can rotate between two requests.
					const installed = running.version;
					this.sendToRenderer("backend-update-manual-required", {
						message: plan.remedy,
						command: plan.updateCommand,
						detail: plan.detail,
						latestVersion: target,
						currentVersion:
							installed && installed !== "Unknown" ? installed : null,
						installVersion: plan.installedInstallVersion,
						runningVersion: installed,
						sourceBuild: plan.sourceBuild,
						/*
						 * The second door into the same state, and it needs the same reading: this
						 * panel renders `ManualRemedyNote` too, and on an app-owned install the
						 * closing line it would otherwise append asks for a press that cannot move
						 * the environment (review round 1, UX U1).
						 */
						appOwned: plan.appOwned,
					});
					return false;
				}

				case LocalOperatorStartupMode.APP_BUNDLED_VENV:
					if (combined) {
						const actualRoute = this.resolveCombinedBackendRoute(
							startupMode,
							serving,
							await this.resolveBackendUpdatePlan(startupMode, serving),
							running,
						);
						if (
							!actualRoute ||
							(combinedRoute && actualRoute !== combinedRoute)
						)
							return false;
					}
					// Continue with update process for this mode
					break;

				default:
					logger.error(
						`Unknown startup mode: ${startupMode}`,
						LogFileType.UPDATE_SERVICE,
					);
					/*
					 * Every other failing branch above reports on `backend-update-error`,
					 * and this one used to leave the renderer with nothing: `update-backend`
					 * RESOLVES false, so a renderer reading only the rejection kept its
					 * in-flight panel up with no reason on it. "Say so on every failure" is
					 * the rule this branch was the exception to.
					 */
					this.sendToRenderer("backend-update-error", {
						message: t("ui.updates.service.start_mode_unknown.message"),
						phase: "update",
						authored: "message",
						logPath: serverUpdateLogPath(),
					});
					return false;
			}

			/*
			 * THE APP'S OWN ENVIRONMENT, updated the way everything else in this
			 * product updates: publish a new tree, then move a pointer (design section
			 * 4.4).
			 *
			 * Nothing is stopped before the write, and that is the point. The path this
			 * replaces stopped the daemon FIRST and then ran `pip install --upgrade`
			 * inside the published venv - rewriting `site-packages` under the process
			 * that had been serving and under every session runtime importing from the
			 * same tree, which is the incident `docs/design-install-generations.md` was
			 * written about, one level down.
			 */
			return await this.updateAppOwnedEnvironment(targetVersion ?? null);
		} catch (error) {
			logger.error(
				"Error updating backend:",
				LogFileType.UPDATE_SERVICE,
				error,
			);

			/*
			 * Belt and braces, and it stays on both arms: nothing on EITHER update path
			 * stops the serving daemon any more (the app-owned arm publishes a generation
			 * beside it, the global arm runs the install's own front end), so a failure
			 * here normally leaves it serving untouched - and `start()` is a no-op while
			 * the port is occupied by this app's own daemon. It is kept for the failures
			 * that DO leave it down, because a user with no backend has no path back.
			 */
			// Try to restart the backend service if it was stopped
			if (
				this.backendService &&
				!this.backendService.isUsingExternalBackend()
			) {
				try {
					logger.info(
						"Attempting to restart backend service after update failure...",
						LogFileType.UPDATE_SERVICE,
					);
					await this.backendService.start();
				} catch (restartError) {
					logger.error(
						"Failed to restart backend service after update failure:",
						LogFileType.UPDATE_SERVICE,
						restartError,
					);
				}
			}

			if (
				this.mainWindow &&
				!this.mainWindow.isDestroyed() &&
				this.mainWindow.webContents &&
				!this.mainWindow.webContents.isDestroyed()
			) {
				this.mainWindow.webContents.send("backend-update-error", {
					// Cleaned at the source, for the reason written on the check-phase
					// report above.
					message: stripErrorPrefixes((error as Error).message),
					phase: "update",
					logPath: serverUpdateLogPath(),
				});
			}

			return false;
		} finally {
			if (!heldElsewhere) backend?.setAutoUpdating(false);
		}
	}

	/**
	 * Move the app's OWN managed environment onto the release the app means to run.
	 *
	 * The shape, and its order is load-bearing (design section 5): land the new build
	 * in a tree nothing is reading, tell the consumer the build moved, let it leave
	 * at its own boundary. `updateManagedPython` builds a NEW generation beside the
	 * published one, smokes it there, and only then flips `selected-environment.json`
	 * atomically - so a daemon that is serving keeps reading the tree it loaded, and
	 * no file it has open is ever written.
	 *
	 * The guard is the one the global path uses, for the reason that one's own
	 * comment gives: the surfaces that ask for an update hold per-surface flags, so a
	 * press on each reaches an updater twice. The old bundled path was serialised by
	 * accident - it stopped the daemon first - and this one stops nothing, so it
	 * needs the guard on purpose.
	 */
	private async updateAppOwnedEnvironment(
		targetVersion: string | null,
	): Promise<boolean> {
		if (this.serverUpdateInFlight) return this.reportServerUpdateBusy(true);
		this.serverUpdateInFlight = true;
		try {
			return await this.runAppOwnedUpdateAttempt(targetVersion);
		} finally {
			this.serverUpdateInFlight = false;
		}
	}

	/** The attempt itself, under the guard above. */
	private async runAppOwnedUpdateAttempt(
		targetVersion: string | null,
	): Promise<boolean> {
		const backend = this.backendService;
		if (!backend) {
			// This arm is reached from the startup mode the manager reports, so a
			// missing manager means the app has no daemon to move; publishing a
			// generation would leave the tree newer than anything that reads it, and
			// the next launch would look like a machine that had updated by itself.
			logger.error(
				"An app-managed environment update was asked for with no backend service reference",
				LogFileType.UPDATE_SERVICE,
			);
			this.sendToRenderer("backend-update-error", {
				message: t("ui.updates.service.no_server_reference.message"),
				phase: "update",
				authored: "message",
				logPath: serverUpdateLogPath(),
			});
			return false;
		}
		const options = managedPythonOptions();
		/*
		 * THE RELEASE THE APP MEANS TO RUN, positively read. The caller's target when
		 * it named one (the button does), then the reading from the offer this attempt
		 * is answering, and only then a fresh PyPI read - because the published
		 * version is the one number that may never be a version nobody fetched. With
		 * none of the three there is no release to move to, and an unpinned install
		 * would silently satisfy the press with whatever the index happened to serve.
		 */
		const target =
			targetVersion ??
			this.lastPublishedBackendVersion ??
			(await this.getLatestPypiVersion()) ??
			null;
		if (!target) {
			logger.error(
				"An app-managed environment update was asked for with no release to move to: no caller target, no published reading, and PyPI could not be read",
				LogFileType.UPDATE_SERVICE,
			);
			this.sendToRenderer("backend-update-error", {
				message: t("ui.updates.service.release_unreadable.message"),
				phase: "update",
				authored: "message",
				logPath: serverUpdateLogPath(),
			});
			return false;
		}

		const before = publishedBackendVersion(options);
		/*
		 * NO MARKER IS WRITTEN ON THIS ARM (UX U3, deferred with its reason). The
		 * durable record of an attempt nobody watched belongs to the global path
		 * above, and its reader (`reportUnattendedServerUpdate`) compares `before`
		 * against `readGlobalInstallVersion()` - the `lop` shim's identity, an
		 * install with nothing to do with this environment. So a marker written here
		 * would be judged against the wrong root, and half a fix is worse than the
		 * gap it covers: a relaunch would report an interrupted app-owned update as
		 * unchanged, or report one that never happened. Closing it means giving the
		 * marker an install discriminator and reading it back through
		 * `publishedBackendVersion` for this arm, which is its own change (and the
		 * state it reports is coherent without it: the app comes up on whichever
		 * generation the pointer names, and the skew notice speaks if that is not
		 * what the daemon serves).
		 */
		/*
		 * AND WHAT "ROLLBACK" MEANS HERE (review R4, recorded rather than fixed). The
		 * superseded generation is RETAINED - kept in both roots, never overwritten,
		 * byte-identical - and nothing flips the pointer back to it. The panel's
		 * remedy restarts onto the same build, so a generation that smokes but is
		 * functionally worse has no way back through any surface. That is a later PR
		 * by design (a restore path is a user-facing capability with its own story),
		 * and it is written down here because "rollback" in this file currently reads
		 * as a capability. The narrower claim it does support: a structurally broken
		 * published generation is recovered without it, because the repair path
		 * publishes a fresh generation BESIDE it rather than overwriting it.
		 */
		/*
		 * WHETHER A PUBLISH WILL ACTUALLY RUN, decided BEFORE the phase is announced
		 * (design D2). The phase used to be sent unconditionally, so the press this
		 * panel's own control produces - the install already IS the published release
		 * and only the daemon is behind - told the reader "Installing the new server
		 * build ... This can take a minute or two" one statement before the log said
		 * nothing was installed, and the only work that press does is the restart.
		 * That is a claim about work that cannot happen, on the one panel whose copy
		 * the whole line of work exists to make true.
		 *
		 * The prediction is the module's own rule rather than a second one:
		 * `updateManagedPython` publishes only when what is published cannot satisfy
		 * the target, and its two terms are exactly these - a published version that
		 * could not be read (null) is never treated as current, and otherwise the
		 * app's own comparator decides. Same read (`publishedBackendVersion`), same
		 * ordering (`isNewerVersion`, which the module is handed below), so a press
		 * that publishes nothing cannot be announced as an install and vice versa.
		 *
		 * A press with nothing to publish is announced as the RESTART, which is what
		 * it is: the in-flight panel then says the new build has landed and the server
		 * is coming back onto it, which is true and is also the cost the reader is
		 * paying (design D3).
		 */
		const willPublish = before === null || this.isNewerVersion(target, before);
		/*
		 * THE FREE-SPACE PRECONDITION, before anything is spent (review R2). See
		 * `APP_OWNED_PUBLISH_HEADROOM_BYTES` for the measurement behind the number.
		 * An unreadable free-space answer is NOT a refusal: `freeBytesAt` returns null
		 * when the volume cannot be stat'ed, and refusing an update because the app
		 * could not measure something would trade a working path for a guess.
		 */
		if (willPublish) {
			const free = this.freeBytesAt(managedPythonRoot(options));
			if (free !== null && free < APP_OWNED_PUBLISH_HEADROOM_BYTES) {
				const neededMb = Math.ceil(
					APP_OWNED_PUBLISH_HEADROOM_BYTES / 1024 / 1024,
				);
				const freeMb = Math.floor(free / 1024 / 1024);
				logger.error(
					`Refusing the app-managed environment update: ${freeMb} MB free where ${neededMb} MB is needed`,
					LogFileType.UPDATE_SERVICE,
				);
				this.sendToRenderer("backend-update-error", {
					message: t("ui.updates.service.disk_space.message", {
						needed: neededMb,
						free: freeMb,
					}),
					phase: "update",
					authored: "message",
					logPath: serverUpdateLogPath(),
				});
				return false;
			}
		}
		logger.info(
			`Updating the app-managed environment (published ${before ?? "no reading"}, target ${target}, publishes: ${willPublish})`,
			LogFileType.UPDATE_SERVICE,
		);
		this.sendToRenderer("backend-update-progress", {
			phase: willPublish ? "installing" : "restarting",
		});

		let outcome: ManagedUpdateOutcome;
		try {
			outcome = await updateManagedPython(
				options,
				(venv, python) => this.installEnvironmentInto(venv, python, target),
				{
					target,
					isNewer: (candidate, subject) =>
						this.isNewerVersion(candidate, subject),
				},
			);
		} catch (error) {
			/*
			 * THE POINTER DID NOT MOVE, and that is what makes this failure survivable
			 * rather than an interruption: the pointer is written only after the new
			 * environment answers its smoke, so whatever went wrong - pip, the network,
			 * a build that will not start - every running process is still on the
			 * generation it loaded. Nothing was stopped to get here and nothing is
			 * restarted on the way out, so the previous environment stays both intact
			 * and in service, and the remedy the app names is trying again.
			 */
			const reason = error instanceof Error ? error.message : String(error);
			/*
			 * THE ACTIONABLE CAUSE, when the product already knows one (review R2). A
			 * full disk reached the user as "The server update did not install ... No
			 * space left on device" - the two remedies this product has for that are
			 * `SETUP_FAILURE_CAUSES`' own sentence and its free-space instruction, and
			 * both lived behind the installer, which the update path cannot import (it
			 * pulls the platform install scripts in as `?raw`). Same table, asked
			 * through a dependency-free leaf, so the two paths cannot drift.
			 *
			 * AND THE MACHINE'S OWN WORDS ARE A SEPARATE BLOCK (UX's note on R2, and
			 * `splitInstallerOutput`'s contract): the renderer splits this message on
			 * its first blank line into the app's sentence and the monospace output the
			 * reader can copy, so the raw error belongs after that break rather than
			 * welded onto the sentence - which is what the global arm does and what a
			 * one-line `was left as it was. ${reason}` did not.
			 */
			const cause = setupFailureCause(error);
			logger.error(
				`The app-managed environment update published nothing: ${reason}`,
				LogFileType.UPDATE_SERVICE,
			);
			this.sendToRenderer("backend-update-error", {
				message: `${t("ui.updates.service.not_installed.message")}${cause ? ` ${cause}` : ""}${reason ? `\n\n${reason}` : ""}`,
				phase: "update",
				authored: "sentence",
				logPath: serverUpdateLogPath(),
			});
			return false;
		}

		const installVersion = outcome.selection.backendVersion;
		logger.info(
			outcome.replaced
				? `Published a new app-managed environment generation: ${before ?? "none"} -> ${installVersion}; the generation it supersedes stays on disk at ${outcome.previous?.venv ?? "no previous generation"}`
				: `The published app-managed environment already satisfies ${target}; nothing was installed (published ${installVersion})`,
			LogFileType.UPDATE_SERVICE,
		);

		/*
		 * NOW the daemon moves, and a restart is what moves it: `start` re-resolves
		 * `managedVenvPath` on every start, because an instance pins the generation it
		 * LOADED and nothing else - so the process that comes up reads the pointer this
		 * attempt just flipped. This is the one step the previous path took FIRST
		 * (stop, pip, restart); taking it last is what lets the new build land without
		 * touching anything that is running.
		 */
		/*
		 * NOT UNCONDITIONALLY, which is review R3. If nothing was published AND the
		 * daemon is already on `installVersion`, there is nothing to move, and
		 * restarting it anyway terminates a live server for no gain - the retire
		 * contract hands its in-process work to a shutdown that cancels it
		 * (`local_operator/server/retire.py`, and `SchedulerService._run_tasks` runs
		 * inside that process). The case is real on this arm and not hypothetical: the
		 * skew notice's press is offered on exactly the state where the install is
		 * already the published release, so the only presses that reach this line with
		 * `replaced === false` are the ones where the daemon was behind - and a daemon
		 * that answered the new version by the time the press was processed has moved
		 * on its own.
		 *
		 * The completion still answers the press: a press that reports nothing is the
		 * silence this panel may not produce (review R2-3), and the honest report is
		 * the two readings that made the restart pointless. Dismissed as a skew by the
		 * renderer's own funnel (they are equal), so the reader gets the outcome rather
		 * than a panel about a gap that is not there.
		 */
		const servingBeforeRestart = await this.getInstalledBackendVersion();
		const movedTheServer =
			outcome.replaced || servingBeforeRestart !== installVersion;
		if (!movedTheServer) {
			logger.info(
				`The published environment already satisfies ${target} and the server serving this app already reports ${servingBeforeRestart}; nothing to move, so it was not restarted`,
				LogFileType.UPDATE_SERVICE,
			);
			this.sendToRenderer("backend-update-completed", {
				installVersion,
				runningVersion: servingBeforeRestart,
				restarted: false,
				restartable: this.backendIsAppOwned(),
				appOwnedEnvironment: true,
			});
			return true;
		}
		/*
		 * NO FLEET GATE ON THIS RESTART ANY MORE (2026-09-29, the operator's
		 * directive: "we don't need to wait for all sessions to drain and turn
		 * over, once the daemon, relays, all the central components roll over,
		 * then we just allow all sessions to idle and on idle they should switch
		 * over"). This used to be the arm where the gate bit hardest - the env
		 * above is the app's OWN, so the app was the only thing that could wait -
		 * and the drain was removed here with the global route's: the publish
		 * lands a generation beside the running one and touches nothing a live
		 * process is reading, and while the restart below is `stop(true)`
		 * (SIGTERM, ten seconds, SIGKILL), session runtimes are detached and a
		 * daemon bounce cuts no turns - they converge onto the new build at their
		 * own next idle. The gate lives only on the rebuild route's install leg
		 * now, whose drain runs before its tree rewrite (`drainFleetForUpdate`).
		 */
		/*
		 * THE BEFORE-SIDE IS TAKEN HERE, BETWEEN THE PUBLISH AND THE RESTART (review
		 * round 2, R2-M3).
		 *
		 * The restart-leg snapshot below is the right reading for the interval the
		 * RESTART covers, but it is the only read the release path had, and the
		 * publish happens earlier in the same method. A publish moves the install
		 * under the runtimes serving this machine, so an idle runtime retires on its
		 * own build check (5 s cadence, once the marker is 10 s old, spread over a
		 * 20 s stagger) - and, in the era of the restart drain, those sessions were
		 * gone before the only read that could name them, so they were never
		 * re-engaged. The window may be shorter now that no drain follows, but the
		 * publish itself is what starts the retirement wave, so the reading is still
		 * the one that can name it.
		 *
		 * This is the reading the REBUILD route already keeps for its own install
		 * leg (`fleetBeforeInstall`, taken before its drain and unioned below), and
		 * the union's stated trade is the right side here too: re-engaging a session
		 * that retired on its own is cheaper than leaving a lost one, and the two
		 * readings together are still "what actually vanished".
		 */
		const fleetAfterPublish = await this.readFleetSnapshot(backend);
		logger.info(
			"Restarting backend service onto the published environment...",
			LogFileType.UPDATE_SERVICE,
		);
		/*
		 * Announced ONCE per attempt: a press that published nothing was already told
		 * it is in the restart phase (that is the phase an install-less press opens
		 * on, design D2), and repeating it would be the same sentence twice for no
		 * news - while a press that DID publish is still on "installing" and needs
		 * this one.
		 */
		if (willPublish) {
			this.sendToRenderer("backend-update-progress", { phase: "restarting" });
		}
		/*
		 * The snapshot the re-engage compares against is taken HERE, at the moment
		 * of the bounce, for the reason the global route's own comment gives
		 * (review round 1, M2): a reading taken earlier - before an install, or
		 * before the era's drain - diffs the wrong interval.
		 */
		const fleetBeforeRestart = await this.readFleetSnapshot(backend);
		const restarted = await backend.restart();
		const healthy = restarted ? await this.checkBackendHealth() : false;
		if (!restarted || !healthy) {
			/*
			 * The install moved and the server did not come up onto it. This is a
			 * COMPLETED attempt with both readings rather than a failure, because the
			 * install genuinely moved and the environment is coherent on its own: the
			 * honest sentence is the one the panel already renders for this pair (the
			 * install is current, the server is behind), and the action it offers - a
			 * restart this app performs itself - is a thing the app can actually do.
			 *
			 * `restarted: false` is the whole reason that panel has something to say.
			 * `restartable` IS THE READING RATHER THAN THE ARM'S OWN ASSUMPTION (review
			 * R8): this path is reached on an ADOPTED daemon too, because the app may
			 * move an install it owns even when it did not start the process reading it
			 * (`appOwnsInstall`). Asserting `true` here offered that launch a "Restart
			 * the server" control its own `backendIsAppOwned()` answers `false` for - the
			 * "action that cannot act" class design D5 named, re-created from the
			 * payload instead of from the ownership predicate.
			 */
			logger.error(
				`The environment is published at ${installVersion} but the backend did not come back onto it (restart ${restarted ? "succeeded" : "failed"}, health ${healthy ? "ok" : "did not answer"})`,
				LogFileType.UPDATE_SERVICE,
			);
			const serving = await this.getInstalledBackendVersion();
			this.sendToRenderer("backend-update-completed", {
				installVersion,
				runningVersion: serving,
				restarted: false,
				restartable: this.backendIsAppOwned(),
				appOwnedEnvironment: true,
				/*
				 * THE MISSING READING IS THE NEWS (UX U1). `serving === null` is not only
				 * "no comparison available": it is a restart the app performed ITSELF, on
				 * an environment it owns, after which the process it stopped did not
				 * answer. Without this field the renderer's funnel declined - correctly,
				 * by its own rule, for want of a reading - and the press was answered by
				 * the fall-through success toast, "Server update completed successfully",
				 * about a server that is not running. That is the same class of claim as
				 * the operator's original report (a surface asserting what it had not
				 * proved), which is why this branch exists rather than a softer sentence
				 * on it.
				 *
				 * AND WITH `restartable` READ RATHER THAN ASSUMED (review R8) this field is
				 * no longer only a shape a future producer could send: on an adopted daemon
				 * whose restart did not take, `restartable` is false here, so the renderer's
				 * `!actionRestartsTheServer` arm - "Nothing is serving this conversation
				 * until that server is running again" - PAINTS. Design D14 filed that string
				 * as copy no producer could reach; the arm is now reachable through this one.
				 */
				serverDidNotComeBack: serving === null,
			});
			return true;
		}

		const running = await this.waitForBackendVersion(installVersion);
		if (running === null) {
			// The same report, for the same reason, when the process is healthy but is
			// not on the build that was published - a restart that came back on the old
			// generation is not a claim anyone may make about the new one.
			const serving = await this.getInstalledBackendVersion();
			logger.error(
				`The environment is published at ${installVersion} but the server serving this app reports ${serving ?? "no reading"}`,
				LogFileType.UPDATE_SERVICE,
			);
			this.sendToRenderer("backend-update-completed", {
				installVersion,
				runningVersion: serving,
				restarted: false,
				restartable: this.backendIsAppOwned(),
				appOwnedEnvironment: true,
				/*
				 * This arm is NOT `serverDidNotComeBack` even when `serving` is null, and
				 * the difference is what the app knows: the daemon answered the health
				 * probe a moment ago (that is the branch above this one), so a missing
				 * reading here is a version read that failed rather than a server that
				 * never came back, and the panel may not claim the second.
				 *
				 * AND THE SUCCESS TOAST IS DELIBERATE HERE (UX U7, which asked for this
				 * decision to be RECORDED where the reason already is rather than for a new
				 * state). The completion is a claim about the update, and the update is what
				 * happened: the environment moved, the app restarted the daemon onto it and
				 * the daemon answered the probe - the only thing unread is WHICH build that
				 * running process reports. The alternatives are worse rather than more
				 * honest: a panel keyed on "a reading failed" would put a standing failed-
				 * tone surface in front of a server that is up and serving, and it would
				 * have to be dismissed by a user who has nothing to do about it, while the
				 * sentence the toast carries says nothing about the build either way. What
				 * the app may not do is CLAIM a build it did not read, and it does not.
				 */
			});
			return true;
		}

		logger.info(
			`The server serving this app reports ${running} after the app-managed environment update`,
			LogFileType.UPDATE_SERVICE,
		);
		/*
		 * WHAT THE RESTART DISPLACED COMES BACK (the host tool's step 5). The app
		 * owns this daemon, so no harness supervisor is watching the sessions it
		 * started: a runtime that did not survive the bounce has nothing else to
		 * revive it, and the unwatched `daemon`-kind sessions in particular have no
		 * viewer to re-subscribe. Runs before the completion because it is part of
		 * the update being finished - the restart is not "done" until what it
		 * displaced is back - and is best effort by design: a session that will not
		 * come back is logged, never a failed update.
		 *
		 * THE SNAPSHOT IS THE UNION OF THE PUBLISH-SIDE AND PRE-RESTART READS (review
		 * round 2, R2-M3), which is the reading the rebuild route already takes: the
		 * publish retires idle runtimes on the build skew before either read, so a
		 * diff taken only across the restart cannot see what the publish itself took
		 * away. Deduplicated by session id, so no session is engaged twice.
		 */
		const reengageSnapshot = unionFleetSnapshots(
			fleetAfterPublish,
			fleetBeforeRestart,
		);
		/*
		 * AND ITS `stillResident` RIDES THE COMPLETION (2026-09-29): what is still
		 * running when the re-engage window ends is what the notice's second line
		 * counts, and null - no readable snapshot, or a failed re-engage - is
		 * reported as not measured rather than as zero. The completion is ALWAYS
		 * sent; a count is a reading and may not turn a landed update into an error.
		 */
		const reengage =
			reengageSnapshot !== null
				? await this.reengageFleetAfterRestart(backend, reengageSnapshot)
				: null;
		this.sendToRenderer("backend-update-completed", {
			installVersion,
			runningVersion: running,
			restarted: true,
			sessionsOnOldBuild: reengage?.stillResident.length ?? null,
		});
		return true;
	}

	/**
	 * Install a release into a freshly created environment, and say whether it landed
	 * there.
	 *
	 * The two commands are the ones this app's own install script runs for the same
	 * steps - create the environment on the managed runtime's interpreter, then
	 * `pip install` into it - aimed at the generation the caller has just minted, and
	 * pinned to the release the user was offered.
	 *
	 * It is deliberately NOT the install script itself. That one is the interactive
	 * first run: it builds a modal progress window and it calls `app.exit(1)` when
	 * the user cancels that window, so reaching for it here would put a second window
	 * and a quit path inside an update - and an update that can quit the app is not
	 * an update that leaves the runtimes running.
	 *
	 * `didUpgradeLand` rather than the exit code, for the reason it exists: pip
	 * reports success when the requirement is already satisfied, and it can exit 0
	 * having installed for a different interpreter, so the version read back out of
	 * THIS environment is the only thing that answers whether the user got the
	 * release they were offered.
	 *
	 * EVERY FAILING STEP HERE THROWS, and the caller's `false` is not this arm's to
	 * send (review R6). The callback contract is `Promise<boolean>` because the
	 * first-run installer shares it, but a boolean carries no words, and the words are
	 * the whole remedy on a full disk: `publishGeneration` turns `false` into a fixed
	 * sentence that `SETUP_FAILURE_CAUSES` does not match, so a publish that ran out of
	 * space reached the reader with no disk-space remedy on it. Throwing the child's
	 * captured output keeps that table's matching text intact end to end.
	 */
	/**
	 * Fast isolated verification run inside a freshly installed update environment
	 * before handing it off to the full server smoke check: checks `importlib.metadata`
	 * dependency consistency (when `packaging` is present) and exercises an in-process
	 * ASGI `GET /health` == 200 against `local_operator.server.app.app`.
	 */
	private async verifyInstalledEnvironment(pythonPath: string): Promise<{
		ok: boolean;
		output: string;
	}> {
		const probeScript = `import asyncio, importlib.metadata as md, re, sys
try:
    from packaging.requirements import Requirement
    from packaging.utils import canonicalize_name
except ImportError:
    Requirement = None
    canonicalize_name = None

if Requirement is not None and canonicalize_name is not None:
    installed = {}
    for dist in md.distributions():
        name = dist.metadata.get("Name")
        ver = dist.version
        if name and ver:
            installed[canonicalize_name(name)] = (name, ver)
    issues = []
    for dist in md.distributions():
        dist_name = dist.metadata.get("Name")
        dist_ver = dist.version
        if not dist_name:
            continue
        for req_str in (dist.requires or []):
            try:
                req = Requirement(req_str)
            except Exception:
                continue
            if req.marker:
                if re.search(r"\\bextra\\b", str(req.marker)):
                    continue
                try:
                    if not req.marker.evaluate():
                        continue
                except Exception:
                    continue
            key = canonicalize_name(req.name)
            if key not in installed:
                issues.append(f"{dist_name} {dist_ver} requires {req.name}{req.specifier}, which is not installed")
            elif req.specifier:
                inst_name, inst_ver = installed[key]
                try:
                    if not req.specifier.contains(inst_ver, prereleases=True):
                        issues.append(f"{dist_name} {dist_ver} has requirement {req.name}{req.specifier}, but you have {inst_name} {inst_ver}")
                except Exception:
                    continue
    if issues:
        unique = sorted(set(issues))
        summary = "; ".join(unique[:10])
        if len(unique) > 10:
            summary += f"; ... and {len(unique) - 10} more"
        sys.stderr.write(f"Backend dependency conflict detected: {summary}\\n")
        sys.exit(1)

from local_operator.server.app import app

async def check_health():
    status = None
    body = bytearray()
    sent = False
    async def receive():
        nonlocal sent
        if not sent:
            sent = True
            return {"type": "http.request", "body": b"", "more_body": False}
        return {"type": "http.disconnect"}
    async def send(message):
        nonlocal status
        if message["type"] == "http.response.start":
            status = message["status"]
        elif message["type"] == "http.response.body":
            if len(body) < 1024:
                body.extend(message.get("body", b"")[:1024 - len(body)])
    scope = {
        "type": "http",
        "http_version": "1.1",
        "method": "GET",
        "scheme": "http",
        "path": "/health",
        "raw_path": b"/health",
        "query_string": b"",
        "headers": [(b"host", b"127.0.0.1"), (b"accept", b"application/json")],
        "client": ("127.0.0.1", 0),
        "server": ("127.0.0.1", 8000),
        "root_path": "",
    }
    await app(scope, receive, send)
    if status != 200:
        detail = body.decode("utf-8", "replace").strip()
        msg = f"Backend ASGI /health check returned HTTP {status}"
        if detail:
            msg += f": {detail}"
        sys.stderr.write(msg + "\\n")
        sys.exit(1)

asyncio.run(check_health())`;
		const home = mkdtempSync(join(tmpdir(), "local-operator-update-verify-"));
		try {
			// Build a clean allowlist environment (matching `smokeEnvironment`) instead
			// of spreading ambient `process.env`, so unrelated `LOCAL_OPERATOR_*` vars,
			// API keys, or mixed-case Windows keys cannot leak into the verification run.
			const readAmbientKey = (targetKey: string): string | undefined => {
				const lower = targetKey.toLowerCase();
				for (const [key, value] of Object.entries(process.env)) {
					if (key.toLowerCase() === lower && value !== undefined) {
						return value;
					}
				}
				return undefined;
			};
			const platformBaseEnv: Record<string, string | undefined> =
				process.platform === "win32"
					? (() => {
							const systemRoot = readAmbientKey("SystemRoot");
							const windir = readAmbientKey("WINDIR") ?? systemRoot;
							const comspec = readAmbientKey("COMSPEC");
							const pathext = readAmbientKey("PATHEXT");
							return {
								...(systemRoot
									? {
											SystemRoot: systemRoot,
											PATH: `${systemRoot}\\System32;${systemRoot}`,
										}
									: {}),
								...(windir ? { WINDIR: windir } : {}),
								...(comspec ? { COMSPEC: comspec } : {}),
								...(pathext ? { PATHEXT: pathext } : {}),
								USERPROFILE: home,
								APPDATA: join(home, "appdata"),
								LOCALAPPDATA: join(home, "localappdata"),
							};
						})()
					: {
							PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
							LANG: "en_US.UTF-8",
							TERM: "xterm-256color",
						};
			const isolatedEnv = withPythonBytecodeCache(
				{
					...platformBaseEnv,
					HOME: home,
					TMPDIR: home,
					TEMP: home,
					TMP: home,
					LOCAL_OPERATOR_HOME: join(home, ".local-operator"),
					LOCAL_OPERATOR_CONFIG_DIR: join(home, "config"),
					XDG_CONFIG_HOME: join(home, "config"),
					XDG_CACHE_HOME: join(home, "cache"),
					XDG_DATA_HOME: join(home, "data"),
				},
				home,
			);
			const probe = await runCommand(
				pythonPath,
				["-I", "-B", "-c", probeScript],
				{
					timeoutMs: 60_000,
					env: isolatedEnv,
				},
			);
			const rawOutput = installerOutputOf(probe);
			const diagnostic =
				!probe.ran && probe.reason
					? `Backend verification probe did not complete: ${probe.reason}`
					: "";
			const output = [diagnostic, rawOutput]
				.filter((part) => part.length > 0)
				.join("\n");
			return {
				ok: probe.exitCode === 0,
				output,
			};
		} finally {
			try {
				rmSync(home, { recursive: true, force: true });
			} catch {
				/* Best-effort cleanup of the synthetic verification home directory. */
			}
		}
	}

	/** Run one pip install command with the guarded bytecode-cache environment. */
	private async runPipInstallCommand(
		pip: ReturnType<typeof buildPipUpgradeCommand>,
		label: string,
	) {
		logger.info(`${label}: ${pip.display}`, LogFileType.UPDATE_SERVICE);
		const run = await runCommand(pip.command, pip.args, {
			timeoutMs: 15 * 60 * 1000,
			env: this.pythonSpawnEnv(pip.command),
		});
		logger.info(
			`${label} stdout:\n${run.stdout.trim()}`,
			LogFileType.UPDATE_SERVICE,
		);
		if (run.stderr.trim().length > 0) {
			logger.warn(
				`${label} stderr:\n${run.stderr.trim()}`,
				LogFileType.UPDATE_SERVICE,
			);
		}
		return run;
	}

	private async installEnvironmentInto(
		venv: string,
		python: string,
		target: string,
	): Promise<boolean> {
		const created = await runCommand(python, ["-m", "venv", venv], {
			timeoutMs: 10 * 60 * 1000,
			env: this.pythonSpawnEnv(python),
		});
		if (created.exitCode !== 0) {
			const output = installerOutputOf(created);
			logger.error(
				`Could not create the update environment at ${venv}: ${output}`,
				LogFileType.UPDATE_SERVICE,
			);
			/*
			 * THROWN RATHER THAN RETURNED (review R6). The two failing steps below are
			 * the ones that write the bulk of a publish - the ~100 MB environment and
			 * the wheel closure - so they are where a disk that fills mid-update is
			 * actually met. The callback's `false` is converted one level down into a
			 * FIXED sentence ("Backend preparation did not complete..."), and that
			 * sentence matches no entry in `SETUP_FAILURE_CAUSES`: the ENOSPC remedy
			 * this product already owns ("free some space and retry") was therefore
			 * unreachable for the very failure it was written for, and the reader got
			 * the app's generic words instead. Carrying the child's own output into the
			 * error is what puts the machine's words in front of `setupFailureCause`.
			 */
			throw new Error(
				`Could not create the update environment at ${venv}.\n\n${output}`,
			);
		}
		const interpreter = join(
			venv,
			process.platform === "win32" ? "Scripts" : "bin",
			process.platform === "win32" ? "python.exe" : "python",
		);
		const pip = buildPipUpgradeCommand(interpreter, target);
		const run = await this.runPipInstallCommand(
			pip,
			"Installing into the new environment",
		);
		const installed = await this.readBundledBackendVersion(interpreter);
		const versionLanded =
			run.exitCode === 0 &&
			didUpgradeLand({ before: null, after: installed, target });

		let postInstallCheck: { ok: boolean; output: string } | null = null;
		if (versionLanded) {
			postInstallCheck = await this.verifyInstalledEnvironment(interpreter);
		}

		if (!versionLanded || !postInstallCheck?.ok) {
			const initialOutput = !versionLanded
				? installerOutputOf(run)
				: (postInstallCheck?.output ?? "");
			/*
			 * ONE bounded eager/force-reinstall rescue when the failure is not an
			 * environmental block (full disk, TLS/clock, unreachable index, permissions).
			 * A broken transitive dependency or conflict (e.g. `opentelemetry-api 1.46.0`
			 * breaking `fastapi 0.165.1`) is cleanly replaced without retrying forever.
			 */
			if (shouldAttemptPipRescue(initialOutput)) {
				const rescuePip = buildPipRescueCommand(interpreter, target);
				logger.warn(
					!versionLanded
						? `Initial pip install did not land ${target} (exit ${run.exitCode}, installed ${installed ?? "none"}); attempting one bounded rescue install: ${rescuePip.display}`
						: `Post-install verification failed for ${target}; attempting one bounded rescue install: ${rescuePip.display}\n${initialOutput}`,
					LogFileType.UPDATE_SERVICE,
				);
				const rescueRun = await this.runPipInstallCommand(
					rescuePip,
					"Rescue-installing into the new environment",
				);
				const rescueInstalled =
					await this.readBundledBackendVersion(interpreter);
				const rescueLanded =
					rescueRun.exitCode === 0 &&
					didUpgradeLand({ before: null, after: rescueInstalled, target });
				if (!rescueLanded) {
					const output = installerOutputOf(rescueRun);
					logger.error(
						`Rescue install did not land ${target}: it reports ${rescueInstalled ?? "no readable version"}; the installer's own output follows:\n${output}`,
						LogFileType.UPDATE_SERVICE,
					);
					throw new Error(
						`The environment was created but ${target} did not land in it after rescue reinstall; the installer reports ${rescueInstalled ?? "no readable version"}.\n\n${output}`,
					);
				}
				const rescueHealth = await this.verifyInstalledEnvironment(interpreter);
				if (!rescueHealth.ok) {
					logger.error(
						`Post-install verification still failed after rescue install of ${target}:\n${rescueHealth.output}`,
						LogFileType.UPDATE_SERVICE,
					);
					throw new Error(
						`Backend post-install verification failed after rescue reinstall of ${target}.\n\n${rescueHealth.output}`,
					);
				}
			} else if (!versionLanded) {
				logger.error(
					`The new environment is not on ${target}: it reports ${installed ?? "no readable version"}; the installer's own output follows:\n${initialOutput}`,
					LogFileType.UPDATE_SERVICE,
				);
				/*
				 * The pip branch, and the same throw for the same reason as the `venv` branch
				 * above (review R6): the reader of a full disk has to be handed the remedy,
				 * and only the child's own words ("[Errno 28] No space left on device", which
				 * this run captured) reach the shared cause table. THIS is the branch a disk
				 * that fills during an update most often goes through: the environment exists
				 * by now and the wheel closure is landing in it.
				 */
				throw new Error(
					`The environment was created but ${target} did not land in it; the installer reports ${installed ?? "no readable version"}.\n\n${initialOutput}`,
				);
			} else {
				logger.error(
					`Post-install verification failed for ${target} with a non-rescueable error:\n${initialOutput}`,
					LogFileType.UPDATE_SERVICE,
				);
				throw new Error(
					`Backend post-install verification failed for ${target}.\n\n${initialOutput}`,
				);
			}
		}
		/*
		 * The bytecode guard, written now that `site-packages` exists and before the
		 * smoke runs. The first-run path writes this guard for the same reason: it is
		 * what keeps a python started later without our environment from compiling
		 * `.pyc` beside the sources in the managed runtime, and here it also covers the
		 * smoke child, which this app starts itself.
		 */
		ensureVenvBytecodeGuard(venv);
		return true;
	}

	/**
	 * Check for all updates (UI and backend)
	 *
	 * @param silent - Whether to suppress notifications on no updates
	 * @returns what the WHOLE check found out, with the one sentence it earns.
	 *   This is what the renderer's "check for updates" affirmation is read
	 *   from: a sentence about the user's installation cannot be assembled from
	 *   one channel's event, which is how the app came to offer a server update
	 *   and affirm it was up to date in the same turn. No new event channel
	 *   carries it - each channel's own events are unchanged, and the verdict
	 *   crosses the IPC boundary as this call's return value.
	 */
	public async checkForAllUpdates(
		silent = false,
		/* Passed to both channels; see `checkForUpdates`'s parameter of the same name. */
		reportFailure = !silent,
	): Promise<UpdateCheckVerdict> {
		// Sequential rather than concurrent: each channel reports through its own
		// renderer events and completes on its own schedule, and the verdict is
		// the only thing here that reads both - so running them together would
		// change nothing a user sees while making the pair's failures harder to
		// attribute.
		this.allUpdatesChecksInFlight += 1;
		try {
			const app = await this.checkForUpdates(silent, reportFailure);
			const server = await this.checkForBackendUpdates(silent, reportFailure);
			return updateCheckVerdict({ app, server: server.status });
		} finally {
			this.allUpdatesChecksInFlight -= 1;
		}
	}

	/**
	 * Check if the backend service is healthy
	 * @returns Promise resolving to true if the backend is healthy, false otherwise
	 */
	private async checkBackendHealth(): Promise<boolean> {
		try {
			// Set a timeout for the fetch request
			const controller = new AbortController();
			const timeoutId = setTimeout(() => controller.abort(), 3000); // 3 second timeout

			const response = await fetch(`${this.liveBackendUrl()}/health`, {
				method: "GET",
				headers: { Accept: "application/json" },
				signal: controller.signal,
			});

			clearTimeout(timeoutId);

			logger.info(
				`Backend health check response status: ${response.status}`,
				LogFileType.UPDATE_SERVICE,
			);

			return response.ok;
		} catch (error) {
			logger.error(
				"Error checking backend health:",
				LogFileType.UPDATE_SERVICE,
				error,
			);
			return false;
		}
	}

	/**
	 * Determines if an update error should be filtered (not shown to the user)
	 * @param err The error object from autoUpdater
	 * @returns True if the error should be filtered, false if it should be shown to the user
	 */
	/**
	 * Whether an error from the updater is a genuine availability problem.
	 *
	 * Only availability checks may be filtered. A download, verification or
	 * install failure means something the user asked for did not happen, and
	 * reporting it as "no update available" (the previous behaviour) is how the
	 * operator's failed install produced no message at all.
	 */
	private shouldFilterUpdateError(err: Error): boolean {
		const errorMessage = err.message || "";
		logger.info(
			`Checking if error should be filtered: ${errorMessage}`,
			LogFileType.UPDATE_SERVICE,
		);

		// Filter errors related to missing latest*.yml files
		if (
			(errorMessage.includes("latest") && errorMessage.includes(".yml")) ||
			errorMessage.includes("Cannot find latest-mac.yml")
		) {
			logger.info(
				"Filtering error: Missing latest*.yml file",
				LogFileType.UPDATE_SERVICE,
			);
			return true;
		}

		// Filter errors related to GitHub releases that don't exist or aren't ready
		if (
			errorMessage.includes("GitHub") &&
			(errorMessage.includes("release") || errorMessage.includes("tag"))
		) {
			logger.info(
				"Filtering error: GitHub release issue",
				LogFileType.UPDATE_SERVICE,
			);
			return true;
		}

		// Filter errors related to beta versions
		if (
			errorMessage.includes("beta") ||
			errorMessage.match(BETA_VERSION_REGEX)
		) {
			logger.info("Filtering error: Beta version", LogFileType.UPDATE_SERVICE);
			return true;
		}

		/*
		 * Filter network errors that might be temporary.
		 *
		 * `ETIMEDOUT` is the errno spelling and stays; the feed deadline's own
		 * `net::ERR_TIMED_OUT` is deliberately NOT listed here in any form - a
		 * fetch a deadline gave up on must reach the caller as a failure, not be
		 * answered as "no updates available" (see `feedDeadlineError`). The two
		 * strings do not overlap, so this branch cannot catch it by accident.
		 */
		if (
			errorMessage.includes("ENOTFOUND") ||
			errorMessage.includes("ETIMEDOUT") ||
			errorMessage.includes("ECONNREFUSED") ||
			errorMessage.includes("HttpError: 404")
		) {
			logger.info("Filtering error: Network issue", LogFileType.UPDATE_SERVICE);
			return true;
		}

		// Don't filter other errors
		return false;
	}

	/**
	 * Handle platform-specific setup for the updater
	 */
	public handlePlatformSpecifics(): void {
		// Handle Windows Squirrel events
		if (process.platform === "win32") {
			const appFolder = path.dirname(process.execPath);
			const updateExe = path.resolve(appFolder, "..", "Update.exe");
			const exeName = path.basename(process.execPath);

			// Handle Squirrel.Windows startup events
			if (process.argv.includes("--squirrel-firstrun")) {
				// This is the first run after installation
				logger.info(
					`First run after installation for ${exeName}`,
					LogFileType.UPDATE_SERVICE,
				);
				logger.info(
					`Update executable path: ${updateExe}`,
					LogFileType.UPDATE_SERVICE,
				);

				// Wait a bit before checking for updates to avoid file lock issues
				setTimeout(() => {
					this.checkForUpdates(true);
				}, 10000); // 10 seconds delay

				return;
			}

			// Log Windows update configuration
			logger.info(
				`Windows update configuration: ${exeName} will use ${updateExe} for updates`,
				LogFileType.UPDATE_SERVICE,
			);
		}

		// For macOS, ensure the app is signed
		if (process.platform === "darwin") {
			// macOS requires the app to be signed for auto-updates
			// This is handled by the build process, but we can log it for clarity
			logger.info(
				"macOS auto-update requires app signing",
				LogFileType.UPDATE_SERVICE,
			);
		}
	}
}
