/**
 * Whether this launch may send product telemetry, resolved once and handed to
 * both processes the app runs in.
 *
 * WHY THIS EXISTS. Test, harness, QA and CI runs boot the REAL app, and the app
 * ships a live PostHog project key: main constructs a `posthog-node` client at
 * module load and the renderer mounts `posthog-js`'s provider, so every one of
 * those runs registered as a user and as a session replay in the "Local Operator
 * Usage" project and inflated its MAU. Nothing in the app could turn that off,
 * and before this switch existed an empty `VITE_PUBLIC_POSTHOG_KEY` was not an
 * off switch either: the schema's default is the real key, so omitting the
 * variable still shipped it, and an explicitly empty one threw inside
 * `new PostHog("")` ("You must pass your PostHog project's api key.") at module
 * load, before `app.whenReady()`, which surfaced as a main-process error dialog
 * rather than a quiet run. Read the past tense as deliberate: since this switch
 * landed, a build carrying no key IS an off switch (the rule below), and the
 * paragraph describes the state that made one necessary.
 *
 * So there is one switch, it is a LAUNCH FACT, and it is read exactly the way
 * `window-mode.ts` and `dev-driver.ts` read theirs: from the environment the
 * process was LAUNCHED with (`launchEnv`), never from `process.env` after
 * `backend/config.ts` has folded a `.env` over it with dotenv `override: true`.
 * That asymmetry is the point of the switch. A repo `.env` is where an agent
 * reaching for "an environment variable" puts one, so a file must be able to
 * neither switch off a real user's telemetry nor switch it back on for a rig:
 * only the operator or the harness that launched the process decides.
 *
 * THE RULES, and the reason each direction is the safe one:
 *
 *  - the launch says NOTHING in a CI or automated test environment (`CI`,
 *    `GITHUB_ACTIONS`, `NODE_TEST_CONTEXT`, `JEST_WORKER_ID`, `VITEST` truthy,
 *    or `NODE_ENV=test`): telemetry is OFF automatically, so an unguarded CI
 *    or E2E harness that forgot `LOCAL_OPERATOR_UI_TELEMETRY=off` (even one
 *    exercising the onboarding consent toggle) cannot pollute production
 *    metrics. An explicit `LOCAL_OPERATOR_UI_TELEMETRY=on` still wins when a
 *    harness deliberately opts in.
 *  - the launch says NOTHING otherwise: the launch ALLOWS telemetry and defers
 *    to the user's consent (`telemetry-consent.ts`, 2026-11-24). Telemetry is
 *    default-off and opt-in, so an unset switch on a user's machine still sends
 *    nothing until they opt in from Settings → Privacy. This switch can only
 *    take telemetry away; it never turns it on over a user's "no".
 *  - the launch says `off` (`off`, `0`, `false`, `no`): none of the app's
 *    clients is constructed, and the renderer is told the same thing through the
 *    window's `additionalArguments` rather than through an environment of its
 *    own (its `VITE_*` values are inlined at BUILD time, so a runtime switch
 *    cannot reach it as a variable).
 *  - the launch says something ELSE: refused, LOUDLY, and telemetry is OFF. This
 *    is the fail-closed half, and it is the direction that differs from
 *    `window-mode.ts`'s typo rule (which keeps its `normal` fallback because the
 *    alternative is a silently hidden window). A text typo here is far likelier
 *    to be somebody trying to silence a run and missing a letter than a user
 *    trying to switch analytics on and missing one, and the cost of guessing
 *    wrong is one run's events in a customer-facing dashboard. The line names
 *    the accepted values, so a harness that silently sent nothing is told.
 *  - the build carries NO project key: no client either, and a line saying so.
 *    That is the crash above turned into the thing an empty key plainly means.
 *
 * What it deliberately is NOT: the user's privacy control (that is the opt-in
 * consent in Settings → Privacy, `telemetry-consent.ts`; the launch is not
 * theirs to set), and not a
 * network-isolation guarantee — an off launch makes no PostHog request of its
 * own, but it still reaches the Local Operator backend the app was pointed at.
 *
 * Pure by construction, like the two modules whose rules it copies: it imports
 * nothing from Electron and nothing from `backend/config` (the caller passes the
 * key in), so `scripts/telemetry-launch.test.mjs` bundles it and asserts the
 * decisions in milliseconds instead of booting an app.
 */

/** The launch fact. Unset — the shipped app — defers to the user's consent. */
export const TELEMETRY_ENV = "LOCAL_OPERATOR_UI_TELEMETRY";

/**
 * The entry main writes into a renderer process's `argv`, and the only channel
 * this decision has to the renderer.
 *
 * It is ALWAYS written, unlike the dev driver's entry, which is written only
 * when armed. The value is the EFFECTIVE decision (this launch's verdict AND
 * the user's opt-in consent, `telemetry-consent.ts`) at window creation; later
 * consent changes reach an open window over IPC. Spelling it out on every
 * window, even now that the default is off, keeps "no entry" from ever being a
 * normal launch's spelling, so the renderer's fail-closed default ("no entry,
 * no telemetry") stays safe to hold and a forgotten window path is visible.
 */
export const TELEMETRY_ARG = "--lo-telemetry";

/** The values that keep telemetry on, and the ones that switch it off. */
const ON_VALUES = ["on", "1", "true", "yes"];
const OFF_VALUES = ["off", "0", "false", "no"];

/**
 * CI and automated test-runner environment flags that automatically disable
 * telemetry when `LOCAL_OPERATOR_UI_TELEMETRY` is not explicitly set.
 * Any non-empty value other than an explicit off-spelling (`0`, `false`, `no`,
 * `off`) counts as active, matching standard CI conventions (`CI=true`, `CI=1`,
 * `GITHUB_ACTIONS=true`, `JEST_WORKER_ID=1`, `VITEST=true`).
 *
 * `NODE_TEST_CONTEXT` is the one this repository meets most: `node --test`
 * exports it (`child-v8`) to every test file's process, and an app a harness
 * spawns from one inherits it. Only names a runner really sets belong here: a
 * name nothing exports is a guard that reads as coverage and gives none.
 */
const AUTOMATED_FLAG_ENVS = [
	"CI",
	"GITHUB_ACTIONS",
	"NODE_TEST_CONTEXT",
	"JEST_WORKER_ID",
	"VITEST",
] as const;

function detectAutomatedTelemetryOffReason(
	env: Record<string, string | undefined>,
): string | null {
	for (const key of AUTOMATED_FLAG_ENVS) {
		const raw = env[key];
		if (raw === undefined) continue;
		const normalized = raw.trim().toLowerCase();
		if (normalized !== "" && !OFF_VALUES.includes(normalized)) {
			return `${key}="${raw}"`;
		}
	}
	const nodeEnv = env.NODE_ENV;
	if (nodeEnv !== undefined && nodeEnv.trim().toLowerCase() === "test") {
		return `NODE_ENV="${nodeEnv}"`;
	}
	return null;
}

/** The resolved decision, and everything a caller needs to report it. */
export interface TelemetryLaunchDecision {
	/** When false, no client is constructed in either process. */
	enabled: boolean;
	/**
	 * Set-but-refused or otherwise unusual input, in the same spirit as
	 * `WindowLaunchPlan.problems` and `DevDriverArming.problems`: nothing here
	 * prints, so a test can assert on them and `index.ts` logs them.
	 */
	problems: string[];
	/** Why telemetry is off, phrased for a log line. Null when it is on. */
	offReason: string | null;
}

/**
 * Resolve the decision from plain values.
 *
 * Pure: the caller passes the environment the process was LAUNCHED with and the
 * project key its build carries, so a test can ask "what does a normal launch
 * do" without an app, a window, an Electron or a PostHog.
 */
export function resolveTelemetryLaunch(input: {
	env: Record<string, string | undefined>;
	/** The PostHog project key this build carries; empty means none. */
	projectKey: string;
}): TelemetryLaunchDecision {
	const off = (offReason: string, problems: string[] = []) => ({
		enabled: false,
		offReason,
		problems,
	});

	const raw = input.env[TELEMETRY_ENV];
	// An EMPTY value is not a considered choice — a stale shell export or a
	// `.env` line in the empty shape — so it is treated as the key the launch
	// never set, the same reading `notifications-off.mjs` applies to its own
	// empty case. It cannot be read as "off" here the way it is there, because
	// the two defaults point in opposite directions and this one is a person's
	// own analytics.
	let explicitOn = false;
	if (raw !== undefined && raw.trim() !== "") {
		const value = raw.trim().toLowerCase();
		if (!ON_VALUES.includes(value) && !OFF_VALUES.includes(value)) {
			/*
			 * THE TWO HALVES CARRY DIFFERENT FACTS, deliberately: `offReason` says WHY
			 * the launch is off without repeating the value, and `problems` names what
			 * arrived and what would have been accepted. `describeTelemetryLaunch`
			 * joins them, so a value in both read as one fact stated twice - measured
			 * on the PR's own evidence as `switched off because
			 * LOCAL_OPERATOR_UI_TELEMETRY="flase" is not a value this launch
			 * understands; LOCAL_OPERATOR_UI_TELEMETRY="flase" is not understood
			 * (accepted: ...)`.
			 */
			return off(
				`switched off because ${TELEMETRY_ENV} is not a value this launch understands`,
				[
					`${TELEMETRY_ENV}="${raw}" is not understood (accepted: ${ON_VALUES.join(", ")} to keep telemetry, ${OFF_VALUES.join(", ")} to switch it off); telemetry is off, because an unrecognised setting is refused rather than obeyed`,
				],
			);
		}
		if (OFF_VALUES.includes(value)) {
			return off(`switched off by ${TELEMETRY_ENV}="${raw}"`);
		}
		explicitOn = true;
	}

	if (!explicitOn) {
		const automatedSignal = detectAutomatedTelemetryOffReason(input.env);
		if (automatedSignal !== null) {
			return off(
				`switched off automatically in CI/test environment (${automatedSignal})`,
			);
		}
	}

	/*
	 * The key is `backendConfig.VITE_PUBLIC_POSTHOG_KEY`: product configuration,
	 * so reading it after the `.env` fold is correct and deliberate — that IS
	 * where a build's key is supposed to come from. It is checked here rather
	 * than at the construction site because "blank" is a fact about the launch
	 * like any other, and because the crash it used to cause belongs to the same
	 * decision as the switch: the answer to "may this process make a PostHog
	 * client" is no, whether the reason is the switch or the key.
	 */
	if (input.projectKey.trim() === "") {
		return off("this build carries no PostHog project key");
	}

	return { enabled: true, offReason: null, problems: [] };
}

/**
 * The `additionalArguments` entry that carries the decision to a renderer, and
 * the preload's reader below — one writer, one reader, no second spelling of the
 * vocabulary.
 */
export function telemetryArgument(enabled: boolean): string {
	return `${TELEMETRY_ARG}=${enabled ? "on" : "off"}`;
}

/**
 * Read the decision out of a renderer process's `argv`.
 *
 * `null` for an argument that is absent or unintelligible (a bare
 * `--lo-telemetry` with no value, or a value that is neither word). The
 * renderer's rule is that only an explicit `on` enables anything — and that the
 * build it is running in must carry a project key, because the renderer's key is
 * inlined at build time and this argument cannot speak for it — so
 * "unintelligible" and "absent" are deliberately the same answer here, and it is
 * the closed one.
 */
export function readTelemetryArgument(
	argv: readonly string[],
): { enabled: boolean } | null {
	const prefix = `${TELEMETRY_ARG}=`;
	const match = argv.find((entry) => entry.startsWith(prefix));
	if (match === undefined) return null;
	const value = match.slice(prefix.length);
	if (value === "on") return { enabled: true };
	if (value === "off") return { enabled: false };
	return null;
}

/**
 * The entry that tells a renderer which build of the app it is running in.
 *
 * WHY THIS EXISTS (2026-11-24). No desktop PostHog event carried the installed
 * app version: the only version on a renderer event was `$lib_version`, which
 * is posthog-js's own (1.235.6 on v0.60.2, v0.61.0 and v0.62.1 alike), so
 * whether a shipped onboarding fix had reached users could not be read from the
 * events at all. The renderer registers this value as the `app_version` super
 * property (`shared/analytics/app-version.ts`), which posthog-js then stamps on
 * every event it sends — named product events, autocapture, rage clicks,
 * exceptions and the initial pageview.
 *
 * WHY ARGV AND NOT THE `get-app-version` IPC. Registration has to happen inside
 * posthog-js's `loaded` callback, which runs synchronously inside `init`,
 * before the initial `$pageview` is queued; an IPC round trip resolves too late
 * for that event and for anything captured while it is in flight. The preload
 * reads its own `process.argv` synchronously before any page code runs, which
 * is exactly how the telemetry decision itself reaches the renderer.
 *
 * WHY `app.getVersion()` AND NOT A BUILD-INLINED `package.json`. It is the
 * version Electron reports for the running app — the same value the About
 * panel, the updater and the `get-app-version` IPC already use — so the event
 * and every other surface that names the version agree by construction.
 */
export const APP_VERSION_ARG = "--lo-app-version";

/**
 * What a version may look like on its way through argv: semver's own alphabet
 * (digits, letters, `.`, `-`, `+`), bounded. Anything else — blank, a stray
 * space, a value an odd build stamped — is not sent at all, because a bogus
 * `app_version` would split a dashboard's breakdown into a row that names no
 * release, and "unknown" is better expressed by the property's absence.
 */
const APP_VERSION_SHAPE = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/;

/** The version if it is one this channel will carry, else `null`. */
export function normalizeAppVersion(
	version: string | null | undefined,
): string | null {
	if (typeof version !== "string") return null;
	const trimmed = version.trim();
	return APP_VERSION_SHAPE.test(trimmed) ? trimmed : null;
}

/**
 * The renderer argument for `version`, or an empty list when the version is
 * not one worth sending — a list so a caller can spread it into
 * `additionalArguments` without a conditional of its own.
 */
export function appVersionArguments(
	version: string | null | undefined,
): string[] {
	const normalized = normalizeAppVersion(version);
	return normalized === null ? [] : [`${APP_VERSION_ARG}=${normalized}`];
}

/**
 * Read the version back out of a renderer process's `argv`. `null` when the
 * entry is absent (Storybook, a bare renderer, a window path that never wrote
 * it) or does not have a version's shape — the renderer then registers nothing.
 */
export function readAppVersionArgument(argv: readonly string[]): string | null {
	const prefix = `${APP_VERSION_ARG}=`;
	const match = argv.find((entry) => entry.startsWith(prefix));
	if (match === undefined) return null;
	return normalizeAppVersion(match.slice(prefix.length));
}

/**
 * The one line a non-default launch prints, and nothing at all on the ordinary
 * one.
 *
 * A run that switched telemetry off says so on its own stdout, for the same
 * reason the window mode does: a rig that believes it sent nothing, and a run
 * that really sent nothing, must be told apart from outside the app — the
 * evidence for this change greps this line, and so does the next agent
 * wondering whether its launch was the one that showed up in PostHog.
 */
export function describeTelemetryLaunch(
	decision: TelemetryLaunchDecision,
): string | null {
	if (decision.enabled) return null;
	const detail = [decision.offReason, ...decision.problems]
		.filter((part): part is string => part !== null && part !== undefined)
		.join("; ");
	return `[telemetry] off: ${detail}`;
}
