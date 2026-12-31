#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
/**
 * Assert that the macOS release artifacts are actually installable.
 *
 * Why this exists: the 0.17.0 release shipped an app that was signed,
 * notarized and stapled, and a DMG that was none of those things
 * (`dmg.sign: false`, `mac.notarize: false`, only the app notarized by the
 * `afterSign` hook). `codesign --verify --deep --strict` on the app passed, so
 * nothing in the pipeline noticed; on a user's machine the freshly downloaded
 * image reported `rejected / source=no usable signature` to
 * `spctl -a -vvv -t open --context context:primary-signature`. The checks below
 * are the ones a user's Gatekeeper performs, run against the real artifacts
 * before they are attached to a release.
 *
 * Every check is a hard failure: a release that cannot be opened is worse than a
 * release that is late.
 *
 * Usage: node scripts/verify-macos-artifacts.mjs [--dist dist] [--app path] [--dmg path] [--jobs N] [--only-zip | --only-dmg] [--skip-unpacked-app]
 * Exit: 0 when every check passes, 1 otherwise (including when an artifact is missing).
 */
import {
	closeSync,
	existsSync,
	lstatSync,
	mkdtempSync,
	openSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
	BYTECODE_TREE_NAMES,
	LAYOUT,
	LIPO_ARCH,
	PYTHON_VERSION,
	UV_VERSION,
	seedResourceDir,
} from "./bundled-runtime-layout.mjs";
import { MOCK_KEYCHAIN_SWITCH } from "./chrome-keychain.mjs";
import {
	ATTESTATION_EPOCH_KEY,
	ATTESTATION_EPOCH_VALUE,
	ELECTRON_FRAMEWORK_BINARY,
	attestationEpochFromInfoPlist,
	describeFuseWires,
	fuseViolations,
} from "./electron-fuse-policy.mjs";
import { isEntryPoint } from "./entry-point.mjs";
import {
	EMBEDDED_PROVISIONING_PROFILE_PATH,
	hardeningViolations,
	plistStringValues,
	profileAllowlistAuthorizes,
	profileBackedEntitlementKeys,
	unauthorizedClaims,
} from "./macos-entitlement-policy.mjs";
import {
	MACH_O_CPUTYPE,
	PRUNED_SEED_OPTIONAL_PATHS,
	PRUNED_SEED_PATHS,
	SEED_STDLIB_MARKER,
	machOArchitectures,
	machOCpuType,
	machOExecutables,
	machOFiles,
	seedExecBitFiles,
	seedModeViolations,
} from "./prune-python-seed.mjs";
import {
	artifactArch,
	bundledUvToolCheck,
	finalContainerChecks,
	finalMetadataChecks,
	privatePythonSeedCheck,
} from "./python-artifact-layout.mjs";
import { computerCompanionCheck } from "./verify-computer-companion.mjs";

const CODESIGN = "/usr/bin/codesign";
const SPCTL = "/usr/sbin/spctl";
const XCRUN = "/usr/bin/xcrun";
const SECURITY = "/usr/bin/security";

/**
 * The switch and stdout marker of the app's own launch probe
 * (`src/main/launch-probe.ts`). Spelled here rather than imported: that module
 * is TypeScript compiled into the bundle, and this gate runs under the runner's
 * plain node. `scripts/verify-macos-artifacts.test.mjs` reads the TypeScript
 * source and fails if the two spellings ever differ.
 */
export const LAUNCH_PROBE_FLAG = "--lo-launch-probe";
export const LAUNCH_PROBE_MARKER = "LOCAL_OPERATOR_LAUNCH_PROBE";

/**
 * The probe's report line, parsed, or null when the output carries none.
 *
 * A line that names the marker but does not carry `ok: true` and
 * `packaged: true` is not a pass: an unpackaged tree answering the flag (a dev
 * build mistaken for the artifact) must not satisfy a release gate.
 */
export function parseLaunchProbe(stdout) {
	for (const line of String(stdout ?? "").split("\n")) {
		const at = line.indexOf(`${LAUNCH_PROBE_MARKER} `);
		if (at === -1) continue;
		try {
			return JSON.parse(line.slice(at + LAUNCH_PROBE_MARKER.length + 1));
		} catch {
			return null;
		}
	}
	return null;
}

/**
 * The verdict on a swapped candidate relaunched with `--lo-launch-probe`, for
 * `verify-signed-update.mjs`.
 *
 * WHY THIS REPLACED `--inspect`. That script used to relaunch the candidate with
 * `--inspect=127.0.0.1:<port>` and ask the inspector for `app.getVersion()`. F2
 * turns `EnableNodeCliInspectArguments` off, so a fused candidate never opens
 * the port: on a runner that has a GUI session the exercise could never pass,
 * and it reported BLOCKED blaming the incumbent (native QA, PR #1948, Q1). The
 * probe is the app's own answer from its shipped bytecode, and its line carries
 * the version.
 *
 * Fail-closed, every refusal shape red: a non-zero status, a signal, a timeout,
 * no marker, a marker without `ok`/`packaged`, a version that is not the
 * candidate's, and a version equal to the incumbent's (the swap did not happen,
 * whatever the metadata says).
 *
 * Returns `{ passed, detail }`; never throws.
 */
export function relaunchProbeVerdict(
	result,
	{ candidateVersion, incumbentVersion },
) {
	if (result.timedOut)
		return {
			passed: false,
			detail: "launch probe did not exit within its bound",
		};
	if (result.signal)
		return { passed: false, detail: `launch probe killed by ${result.signal}` };
	if (result.status !== 0)
		return {
			passed: false,
			detail: `launch probe exited ${result.status}: ${String(result.stderr ?? "").trim()}`,
		};
	const probe = parseLaunchProbe(result.stdout);
	if (!probe || probe.ok !== true || probe.packaged !== true)
		return {
			passed: false,
			detail: `no packaged ${LAUNCH_PROBE_MARKER} line on stdout`,
		};
	if (!candidateVersion || candidateVersion === incumbentVersion)
		return {
			passed: false,
			detail: `candidate version ${JSON.stringify(candidateVersion)} must differ from incumbent ${JSON.stringify(incumbentVersion)}`,
		};
	if (probe.version !== candidateVersion)
		return {
			passed: false,
			detail: `relaunched bundle reports version ${JSON.stringify(probe.version)}, expected candidate ${candidateVersion}`,
		};
	return {
		passed: true,
		detail: `launch probe: version=${probe.version} electron=${probe.electron} arch=${probe.arch}`,
	};
}

let launchProbeProfiles = 0;

/**
 * How long the spawn probe is given before its child counts as never-exited.
 *
 * The probe launches the main executable with `--lo-launch-probe`, which prints
 * one line and exits before the app sets anything up (`src/main/launch-probe.ts`).
 * The bound is generous because it is not a performance expectation but the
 * third refusal shape: a spawn the OS neither completes nor refuses. Anything
 * the bound catches is red, which is the direction a release gate must fail in.
 */
export const SPAWN_PROBE_TIMEOUT_MS = 60_000;

/**
 * The same bound for a probe whose child this host must TRANSLATE to run.
 *
 * WHY A BOUND OF ITS OWN RATHER THAN A BIGGER ONE FOR EVERYBODY. Rosetta 2 is
 * the only translator macOS ships, it only runs x86_64 code on an arm64 host,
 * and the release's macOS job runs on an arm64 runner while checking BOTH
 * architectures' artifacts. The translation is a one-time, per-launch cost paid
 * by the first exec, and - this is the part that makes it invisible to the
 * predicate above - it is paid in WAIT rather than in work: measured on this
 * machine, the x64 launcher of a shipped bundle in node mode took 24.7 s of wall
 * clock against 0.5 s of user time on its first exec and 1.2 s on its second,
 * with the executable byte-identical between them, because the only thing that
 * changed was Rosetta's cache.
 *
 * WHAT IT COST THE RELEASE, and why the tight bound is the wrong instrument for
 * a translated child. Measured on v0.30.9 (run 35701146672, both of its
 * attempts): 2 of the gate's 6 `app-spawn` checks went red, both on x64 bundles,
 * while the arm64 bundles answered the same question in 4-6 s - and the SAME
 * launcher bytes passed later in the SAME run, twice, so what failed was the
 * bound rather than the artifact. The 60 s bound is not a performance
 * expectation (see above); it catches the third refusal shape, a spawn the OS
 * neither completes nor refuses, and on a translated child it was measuring the
 * translator instead.
 *
 * WHAT IT DOES NOT RELAX. A refusal at exec is decided at exec and is immediate:
 * it arrives as a signal or a non-zero status, or as a child that never exits at
 * all, and all three are still red here. The predicate is untouched and the
 * tight bound still applies to every child this host can run natively - which is
 * the arm64 artifact on an arm64 runner (the one an Apple-Silicon user installs)
 * and the x64 artifact on an Intel runner. Only a child this host must translate
 * is given longer to ANSWER.
 *
 * 300 s is not calibrated to a measurement - there is no upper bound to measure
 * on a loaded runner - it is 5x the value that tripped and 12x this host's cold
 * cost. Beyond it the shape on the other end is a spawn that is not coming back.
 */
export const SPAWN_PROBE_TRANSLATED_TIMEOUT_MS = 300_000;

/**
 * The rendered WebAuthn keychain access group, as it appears in a signed app's
 * entitlements: `keychain-access-groups` carrying `<TEAM_ID>.<BUNDLE_ID>.webauthn`.
 *
 * WHY THE SHAPE AND NOT THE VALUE: the team id is a release secret
 * (`APPLE_TEAM_ID`) that is not available to this gate, and the group is derived
 * from it at build time (`scripts/render-mac-entitlements.mjs`). What a release
 * can prove without the secret is that the entitlement LANDED and that the group
 * has the one shape `src/main/webauthn.ts` accepts; the app itself compares the
 * full value against its own signature at runtime and stays inert if it differs.
 *
 * WHY THIS CHECK EXISTS AT ALL (reviewer round 1, finding 6): every failure
 * downstream of the entitlement is designed to be SILENT — the app logs one line
 * naming the reason and goes inert — so a release whose rendered plist never
 * reached the signature would ship a passkey feature that can never work, with
 * nothing in the pipeline saying so.
 */
/**
 * The bundle identifier an app declares, read from its own `Info.plist`, or null
 * when it cannot be read (no plist, or one this does not parse).
 *
 * It is here because the WebAuthn group is `<TEAM_ID>.<THIS bundle id>.webauthn`,
 * and a shape-only check was satisfiable by a group for a DIFFERENT bundle id or
 * by a `.webauthn` string in some other array — a release that passes such a
 * check ships an inert passkey feature, which is the hole this check exists to
 * close (reviewer round 2, R4). The team id is a release secret and stays
 * unverifiable here; the bundle id is not a secret and is read off the artifact.
 */
export function bundleIdentifierFromInfoPlist(appPath) {
	try {
		const plist = readFileSync(join(appPath, "Contents", "Info.plist"), "utf8");
		const match = plist.match(
			/<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/,
		);
		return match?.[1]?.trim() || null;
	} catch {
		return null;
	}
}

/**
 * The WebAuthn group an entitlements plist carries, or null.
 *
 * The array is BOUNDED at its own `</array>` rather than searched with an
 * open-ended `[\s\S]*?`: an unbounded walk leaves the array it started in, so a
 * `.webauthn` string anywhere later in the plist satisfied the old pattern
 * (reviewer round 2, R4). With a bundle id in hand the value must also be for
 * THIS app.
 */
export function webauthnEntitlementGroup(plistText, bundleId) {
	const array = plistText.match(
		/<key>keychain-access-groups<\/key>\s*<array>([\s\S]*?)<\/array>/,
	);
	if (!array) return null;
	for (const [, value] of array[1].matchAll(/<string>([^<]*)<\/string>/g)) {
		if (!value.endsWith(".webauthn")) continue;
		if (bundleId && !value.endsWith(`.${bundleId}.webauthn`)) continue;
		return value;
	}
	return null;
}

/** Whether an entitlements plist (from `codesign -d --entitlements -`) carries a
 * WebAuthn keychain access group for `bundleId` (or of that shape at all, when
 * the bundle id could not be read). Exported so its test can assert both
 * verdicts. */
export function hasWebauthnEntitlement(plistText, bundleId) {
	return webauthnEntitlementGroup(plistText, bundleId) !== null;
}

/**
 * Whether an embedded provisioning profile's entitlements authorize a claim.
 *
 * `group` is the specific value being asked about when the question is about
 * one group (the WebAuthn case), and `null` when any value of `key` will do —
 * the general form `app-profile-authorization` asks. The profile's dumped
 * `Entitlements` dict spells a claim exactly the way a signature's does, so the
 * same bounded array scan reads both (`security cms -D` prints the profile as a
 * plist, TN3125 "Profile location").
 *
 * A missing profile, an unreadable one, or one that does not carry the key is
 * `false`: the direction of that error is the safe one, since every caller here
 * treats `false` as a failure.
 */
export function profileAuthorizes(
	profileEntitlements,
	key,
	bundleId = null,
	group = null,
) {
	if (!profileEntitlements) return false;
	/*
	 * Two questions from one predicate, because they are the same fact read at two
	 * granularities: with a `group` in hand the profile has to authorize THAT
	 * value (the WebAuthn case, where a profile carrying a different group is a
	 * passkey feature that can never work), and with only a `key` the profile has
	 * to carry the entitlement at all. The bundle-wide walk no longer asks the
	 * key-only form: it judges every claimed VALUE through
	 * `unauthorizedEntitlementKeys` (agent review round 1, R3).
	 */
	/*
	 * Through Apple's matching rule, not `===`: a real Developer ID profile
	 * authorizes keychain groups as the team wildcard `<TEAM_ID>.*` and never
	 * lists the WebAuthn group by name, so an exact comparison failed the one
	 * profile that does authorize it. `profileAllowlistAuthorizes` is the copy the
	 * renderer uses too (`scripts/macos-entitlement-policy.mjs`), and it still
	 * refuses another team's wildcard and a bare `*`. The bundle id stays part of
	 * the question: a group for a different app is a refusal even when a wildcard
	 * would cover it.
	 */
	if (group != null && key === "keychain-access-groups") {
		if (bundleId && !group.endsWith(`.${bundleId}.webauthn`)) return false;
		return profileAllowlistAuthorizes(
			plistStringValues(profileEntitlements, key),
			group,
		);
	}
	return profileDeclaresKey(profileEntitlements, key);
}

/** Every `<key>` an entitlements plist names, in order, without values. */
function entitlementKeyNames(plistText) {
	return [...String(plistText ?? "").matchAll(/<key>([^<]+)<\/key>/g)].map(
		([, key]) => key,
	);
}

/** Whether a plist declares an entitlement key at all, whatever its value. */
function profileDeclaresKey(plistText, key) {
	return plistText.includes(`<key>${key}</key>`);
}

/**
 * The main executable of a bundle, from `CFBundleExecutable`.
 *
 * Read from the bundle's own `Info.plist` rather than assumed from the
 * directory name: the two agree in every artifact this repository has built —
 * `Contents/MacOS/Local Operator` — but the plist is what launchd reads, and a
 * probe that ran a different file would answer a question about the wrong one.
 * The fallback is the bundle's basename with the `.app` suffix removed, which is
 * the same spelling electron-builder gives the executable — the suffix has to
 * come off, since `basename("/Applications/Local Operator.app")` is
 * `Local Operator.app` and joining that under `Contents/MacOS` names a file that
 * cannot exist (review round 1, finding 4).
 */
export function mainExecutablePath(appPath) {
	let executable = null;
	try {
		const plist = readFileSync(join(appPath, "Contents", "Info.plist"), "utf8");
		executable = plist
			.match(/<key>CFBundleExecutable<\/key>\s*<string>([^<]+)<\/string>/)?.[1]
			?.trim();
	} catch {
		// The bundle is not readable, which the checks above already report.
	}
	return join(
		appPath,
		"Contents",
		"MacOS",
		executable || basename(appPath, ".app"),
	);
}

/**
 * Whether this host has to TRANSLATE the executable a spawn check runs.
 *
 * The question is asked of the header of the file that will be exec'd, not of the
 * bundle, the artifact's name or the architecture of a neighbouring binary:
 * translation is decided by the kernel when it loads THAT file. `machOCpuType`
 * answers `null` for a fat launcher and for anything unreadable, and both keep the
 * tight bound: a fat bundle is one this gate REFUSES rather than ships
 * (`app-one-bundled-python` fails any app that is not a single architecture, and
 * `mac.target` builds one per architecture), and "could not tell" must not
 * silently buy patience at a release gate.
 *
 * Rosetta is the only translator macOS has, so the pair is an arm64 host against
 * an x86_64 child. An arm64 child on an x64 host is not translated, it is
 * refused, and that refusal is exactly the shape the probe exists to observe: it
 * keeps the tight bound. `hostArch` is a parameter so the rule can be asserted on
 * a host other than the one running the test.
 */
export function hostTranslatesExecutable(
	executable,
	hostArch = hostArchitecture(),
) {
	return (
		hostArch === "arm64" && machOCpuType(executable) === MACH_O_CPUTYPE.X86_64
	);
}

/**
 * The bound a check that EXECS `executable` gets, decided in one place.
 *
 * Two checks in this file run a child out of the bundle under test - the spawn
 * probe and the seed-version ask - and both are exposed to the same translation,
 * so the rule is written once rather than twice as a ternary. Every other check
 * here reads files and needs no bound at all.
 */
export function execBound(executable, hostArch = hostArchitecture()) {
	return hostTranslatesExecutable(executable, hostArch)
		? SPAWN_PROBE_TRANSLATED_TIMEOUT_MS
		: SPAWN_PROBE_TIMEOUT_MS;
}

/**
 * Why a check that would exec a TRANSLATED child refuses to, off hosted CI.
 *
 * EVIDENCE. On 2026-11-02 at 18:35:36 macOS 27.2 showed the operator "App Update
 * Required: This version of "Local Operator" includes a component that will not
 * open in macOS 28", and ecosystemd logged `[NOTIFICATION_SENT] decision=launch
 * name=/Users/<user>/Local Operator.app bundle=com.local-operator`. The shipped arm64
 * app was clean (0 Intel-only Mach-O; `app-native-components` enforces that). The
 * launch that fired it was a local QA rig running `pnpm verify-macos-artifacts`
 * against the x64 0.47.7 bundle on an arm64 Mac: `app-spawn`,
 * `app-bytecode-loadable` and `app-seed-python-version` exec the bundle's
 * x86_64 launcher / interpreter, the kernel hands them to Rosetta, and macOS
 * attributes a Rosetta launch to the bundle's identifier and warns the operator
 * against Local Operator. The notice is rate-limited to one per 86400 s, so every
 * such run re-arms it for another day.
 *
 * THE RULE. A GitHub-hosted runner (`isGitHubHostedRunner`) has no operator to
 * warn, so it still runs these probes - that is where the x64 artifact is
 * proven. `CI=true` alone does not count (see `isGitHubHostedRunner`). Anywhere else the exec needs an explicit
 * `LOCAL_OPERATOR_ALLOW_ROSETTA_EXEC=1`. A refused probe is a FAILED result, not
 * a skip: this is a release gate and an unproven check must never read green.
 * Static checks are unaffected - only the exec is withheld.
 *
 * `env` and `hostArch` are parameters so the rule is asserted without touching
 * the real environment or needing a particular host.
 */
export function refusesLocalRosettaExec(
	executable,
	{ hostArch = hostArchitecture(), env = process.env } = {},
) {
	if (!hostLacksNativeSlice(executable, hostArch)) return false;
	if (isGitHubHostedRunner(env)) return false;
	return env.LOCAL_OPERATOR_ALLOW_ROSETTA_EXEC !== "1";
}

/**
 * Whether `env` is a GitHub-HOSTED runner, the one place an exec under Rosetta
 * has no operator to warn.
 *
 * The same two-variable test `verify-signed-update.mjs` gates its own launch on
 * (review round 1, F4): `GITHUB_ACTIONS=true` alone also matches a self-hosted
 * runner, which may be an operator's own Mac, and `CI=true` alone is set by local
 * scripts (`asks-app-regression.mjs` exports it for `pnpm install`) and by agent
 * shells, so neither suffices on its own. Both macOS jobs that run this gate
 * (`publish.yml`, `signed-update-candidate.yml`) are `runs-on: macos-latest`,
 * where the runner sets `RUNNER_ENVIRONMENT=github-hosted`, so CI keeps exec'ing.
 */
export function isGitHubHostedRunner(env = process.env) {
	return (
		env.GITHUB_ACTIONS === "true" && env.RUNNER_ENVIRONMENT === "github-hosted"
	);
}

/**
 * Whether an arm64 host would have to translate `executable`: it is Mach-O and
 * carries no arm64 slice.
 *
 * WHY NOT `hostTranslatesExecutable`. That predicate decides a TIMEOUT and reads
 * only thin headers, so a fat file answers "not translated" and keeps the tight
 * bound - the safe direction for a bound. For a refusal the safe direction is the
 * opposite: a fat launcher whose only slice is x86_64 still runs under Rosetta
 * and still fires the notice (review round 1, F2), so this reads every slice. An
 * unreadable file (`null`) is not refused: there is no evidence it is x86_64,
 * and the gate's other checks already fail a bundle whose launcher is not
 * Mach-O.
 */
function hostLacksNativeSlice(executable, hostArch) {
	if (hostArch !== "arm64") return false;
	const slices = machOArchitectures(executable);
	return slices != null && !slices.includes(MACH_O_CPUTYPE.ARM64);
}

/**
 * The architecture of the HARDWARE this verifier runs on, not of its `node`.
 *
 * An x64 `node` on Apple silicon reports `process.arch === "x64"` while every
 * x86_64 child it starts still runs under Rosetta (review round 1, F3), so a
 * translated process is asked `sysctl.proc_translated`, which is 1 exactly when
 * Rosetta is running it. The ask is made only when it can change the answer
 * (darwin, non-arm64 node) and at most once per process, so a native host pays
 * nothing. Any failure - no sysctl, a non-zero exit, unexpected output - answers
 * "not translated": on an Intel Mac the key does not exist, and that is the host
 * where `process.arch` is already right. `arch`, `platform` and
 * `readTranslated` are parameters so each branch is asserted on any host.
 */
export function hostArchitecture({
	arch = process.arch,
	platform = process.platform,
	readTranslated = processIsTranslated,
} = {}) {
	if (arch === "arm64" || platform !== "darwin") return arch;
	return readTranslated() ? "arm64" : arch;
}

let translatedAnswer = null;

/** `sysctl -n sysctl.proc_translated` is 1, asked once; false on any failure. */
export function processIsTranslated() {
	if (translatedAnswer == null) {
		try {
			const result = spawnSync(
				"/usr/sbin/sysctl",
				["-n", "sysctl.proc_translated"],
				{ encoding: "utf8", timeout: 5_000 },
			);
			translatedAnswer = result.status === 0 && result.stdout.trim() === "1";
		} catch {
			translatedAnswer = false;
		}
	}
	return translatedAnswer;
}

/** The failure a refused exec check reports, written once for all three. */
export const ROSETTA_EXEC_REFUSAL =
	"Not executed: exec of an x86_64 bundle on an arm64 host runs under Rosetta and can make macOS show the macOS-28 'App Update Required' notice against Local Operator; run on a GitHub-hosted runner or set LOCAL_OPERATOR_ALLOW_ROSETTA_EXEC=1";

/**
 * Split one candidate's check rows into the two questions the signed-update
 * harness asks of it: what the build ASSEMBLED (every row whose id is not in
 * `signatureIds`, all of which must pass) and which SIGNATURE rows failed.
 *
 * WHY THIS LIVES HERE AND NOT IN `verify-signed-update.mjs`: that script runs at
 * import (it is a one-shot CI harness), so nothing in it can be imported by a
 * test. Its BLOCKED decision once ran unconditionally - every candidate,
 * including a fully signed one, stopped at "carries no valid release
 * signature... ()" with an empty list, so the exact-update swap could never be
 * reached (QA finding Q3 on PR #1948). The caller must treat an EMPTY
 * `brokenSignatures` as "signed, carry on"; returning the rows rather than a
 * boolean keeps the BLOCKED message able to name each failing check.
 */
export function partitionCandidateChecks(results, signatureIds) {
	return {
		assembly: results.filter((row) => !signatureIds.has(row.id)),
		brokenSignatures: results.filter(
			(row) => signatureIds.has(row.id) && !row.passed,
		),
	};
}

/**
 * The entitlements an embedded provisioning profile authorizes, if it has one.
 *
 * Why `security cms -D` rather than a plist read: `embedded.provisionprofile`
 * is a CMS-signed container, not a plist, and the tool is the OS's own way to
 * unwrap it. Its failure is not a check failure of its own — the profile's
 * presence is what `app-profile-authorization` asserts, and an unreadable
 * profile authorizes nothing, which is the same verdict and is read out of
 * `entitlements: null`.
 */
export function readEmbeddedProfileEntitlements(appPath, run) {
	const profilePath = join(appPath, EMBEDDED_PROVISIONING_PROFILE_PATH);
	if (!existsSync(profilePath)) return { present: false, entitlements: null };
	const result = run(SECURITY, ["cms", "-D", "-i", profilePath]);
	return {
		present: true,
		entitlements: result.status === 0 ? result.stdout : null,
	};
}

/**
 * The checks, in the order a user's machine performs them.
 *
 * `expect` is a predicate over the raw result rather than an exit code: `spctl`
 * answers "accepted" on stdout for a Developer ID signature and "rejected" for
 * everything else, and both of those can exit 0 - so the verdict has to read
 * the output, not the status that reports whether spctl itself ran.
 */
export function artifactChecks({
	appPath,
	dmgPath,
	profile = null,
	hostArch = hostArchitecture(),
	env = process.env,
}) {
	const checks = [];
	const bundleId = appPath ? bundleIdentifierFromInfoPlist(appPath) : null;
	const embedded = profile ?? { present: false, entitlements: null };
	// The launcher the checks exec, resolved once: the spawn probe's bound depends
	// on the architecture in ITS header, and both are read from one path lookup.
	const executable = appPath ? mainExecutablePath(appPath) : null;
	// Decided once for both exec checks; `runChecks` reports a refused check as
	// failed without running it. See `refusesLocalRosettaExec`.
	const refusal =
		executable && refusesLocalRosettaExec(executable, { hostArch, env })
			? ROSETTA_EXEC_REFUSAL
			: null;
	if (appPath) {
		checks.push(
			{
				id: "app-codesign",
				scope: "app",
				target: appPath,
				description: "codesign --verify --deep --strict on the app",
				command: CODESIGN,
				args: ["--verify", "--deep", "--strict", "--verbose=2", appPath],
				expect: (result) => result.status === 0,
			},
			{
				id: "app-spctl",
				scope: "app",
				target: appPath,
				description: "spctl -a -vvv -t exec on the app",
				command: SPCTL,
				args: ["-a", "-vvv", "-t", "exec", appPath],
				expect: (result) => /accepted/.test(`${result.stdout}${result.stderr}`),
			},
			{
				id: "app-stapler",
				scope: "app",
				target: appPath,
				description: "stapler validate on the app",
				command: XCRUN,
				args: ["stapler", "validate", appPath],
				expect: (result) => result.status === 0,
			},
			/*
			 * THE LAUNCH PROBE: the checks that would have caught the 0.29.6 and
			 * 0.30.10 x64 bricks, now one launch of the real app.
			 *
			 * Why executing the binary rather than verifying its signature: the
			 * refusal that bricked 0.29.6 is decided by amfid AT EXEC, and it is
			 * invisible to every static check this file already runs. Measured on
			 * this machine against the real broken bundle and a re-signed sibling:
			 * `codesign --verify --deep --strict` exits 0, `spctl -a -vvv -t exec`
			 * answers "accepted / Notarized Developer ID", `stapler validate`
			 * passes — and the binary is killed at spawn (the shell reports
			 * "Killed: 9", i.e. SIGKILL, with no output; `open -a` instead answers
			 * `RBSRequestErrorDomain Code=5` / `NSPOSIXErrorDomain Code=163
			 * "Launchd job spawn failed"`). Only a spawn observes what the OS does.
			 *
			 * Why loading the payload too: v0.30.10's x64 DMG shipped the arm64
			 * runner's V8 bytecode, every launch threw `cachedDataRejected` out of
			 * `bytecode-loader.cjs`, and six green checks (a bare exec among them)
			 * passed a bundle that could not start. The marker line below is printed
			 * FROM the shipped `out/main/index.jsc`, so it exists only if the
			 * bundle's own V8 accepted its own bytecode — a stronger question than
			 * the V8 cache probe this replaced, which asked about the cache without
			 * running anything.
			 *
			 * WHY NOT NODE MODE ANY MORE (F2). This check and a bytecode probe used
			 * to run the launcher as `ELECTRON_RUN_AS_NODE=1 <exe> …`. The RunAsNode
			 * fuse is now OFF (`scripts/electron-fuse-policy.mjs`): node mode ran
			 * arbitrary JS inside the genuine signed process, which defeats the
			 * runtime's app-signature attestation. On a fused build that command does
			 * not run Node at all — it BOOTS THE FULL APP, which on a runner hangs to
			 * the bound and on a person's Mac raises a window and asks the keychain.
			 * Hence a flag the app itself answers (`src/main/launch-probe.ts`), before
			 * its single-instance lock, any window, `whenReady` or the backend. With
			 * the asar-integrity fuse on, a mismatched `app.asar` header, or tampering
			 * in any file read before the probe (`out/main/index.jsc`), also dies here
			 * before the marker. Other files are checked against their block hashes
			 * only when first read, so a flipped byte in a renderer asset passes this
			 * row and fails later: a tamper test must hit the header or a start-up file.
			 *
			 * The scratch `--user-data-dir` and `MOCK_KEYCHAIN_SWITCH` are belt and
			 * braces for Chromium's own early start-up (the app reaches nothing of
			 * the profile before it exits), and `--window-mode=headless` keeps a
			 * bundle that predates the flag from showing a window while it runs into
			 * the bound. `ELECTRON_RUN_AS_NODE` and `NODE_OPTIONS` are REMOVED from
			 * the child's environment: on an un-hardened bundle an inherited value
			 * would turn the probe back into node mode and the marker would never
			 * print, which is red anyway but would be red for the wrong reason.
			 *
			 * All refusal shapes are red: a non-zero status, a terminating signal
			 * (an asar integrity failure is a fatal abort), a child that never exits
			 * within the bound (`timedOut`), and an exit 0 without the marker line —
			 * the shape of an app that booted and quit for some other reason.
			 *
			 * The id stays `app-spawn`: `verify-signed-update.mjs` classifies by id,
			 * and this is still the candidate's own failure, never the host's.
			 */
			(() => {
				launchProbeProfiles += 1;
				const profileDir = join(
					tmpdir(),
					`lo-launch-probe-${process.pid}-${launchProbeProfiles}`,
				);
				return {
					id: "app-spawn",
					scope: "app",
					target: executable,
					refusal,
					description:
						"the app's main executable really spawns and loads its own app.asar and bytecode (the --lo-launch-probe line is printed from the shipped index.jsc, before any window or profile lock)",
					command: executable,
					args: [
						LAUNCH_PROBE_FLAG,
						`--user-data-dir=${profileDir}`,
						MOCK_KEYCHAIN_SWITCH,
						"--window-mode=headless",
					],
					env: {
						ELECTRON_RUN_AS_NODE: null,
						NODE_OPTIONS: null,
						LOCAL_OPERATOR_UI_WINDOW_MODE: "headless",
						// A bundle built before the probe stopped writing log files
						// (native QA, PR #1948, Q2) would otherwise append to the real
						// `~/Library/Application Support/Local Operator/logs`, which a
						// scratch HOME does not move. Inside the profile dir, so the
						// row's own cleanup removes it.
						LOCAL_OPERATOR_LOG_DIR: join(profileDir, "logs"),
					},
					// Two bounds, not one: a child this host must translate answers in a
					// translation's time rather than in its own, and `timedOut` would
					// otherwise report the translator as an OS refusal. See
					// `SPAWN_PROBE_TRANSLATED_TIMEOUT_MS` for what was measured.
					timeoutMs: execBound(executable, hostArch),
					cleanup: () => rmSync(profileDir, { recursive: true, force: true }),
					report: (result) => {
						const probe = parseLaunchProbe(result.stdout);
						return probe
							? `launch probe: electron=${probe.electron} arch=${probe.arch} packaged=${probe.packaged}`
							: null;
					},
					expect: (result) => {
						if (result.status !== 0 || result.signal || result.timedOut)
							return false;
						const probe = parseLaunchProbe(result.stdout);
						return probe?.ok === true && probe?.packaged === true;
					},
				};
			})(),
			/*
			 * THE CAUSE, and it is a walk rather than a command.
			 *
			 * A restricted claim with no profile behind it is the arrangement that
			 * cannot launch. It used to be one `codesign` call against the bundle path
			 * here, which reads the MAIN EXECUTABLE's entitlements only — so a bundle
			 * whose launcher was clean and whose helpers were not passed this gate,
			 * passed the app's pre-flight, and died at the relaunch leg. That is not a
			 * hypothetical: the operator's 0.29.6 bundle carries the group on eight
			 * executables, `ShipIt` and the bundled python among them, and both are
			 * killed at spawn while a launcher-only check reports them clean (review
			 * round 1, finding 1). The check that answers the question for the whole
			 * bundle is `profileAuthorizationCheck`, next to the other bundle walks
			 * below, and it keeps this id — `verify-signed-update.mjs` treats it as the
			 * candidate's own failure rather than a host capability, and that is still
			 * exactly what it is.
			 */
			/*
			 * `app-webauthn-entitlement`, BIDIRECTIONAL.
			 *
			 * It used to REQUIRE the group, and that is half of how a brick got out:
			 * it made an entitled build with no profile look green, and it would fail
			 * a correct, group-free, launchable build — which is precisely what the
			 * release path has to ship while no profile exists. Electron's touchID
			 * authenticator needs the group on the MAIN EXECUTABLE and nowhere else
			 * (Chromium's `TouchIdAvailableImpl`), and with the group absent the app
			 * is inert by design (`decideWebauthnGate`, `src/main/webauthn.ts`): one
			 * log line, no `configureWebAuthn`, no passkey offered. So the two
			 * acceptable states are "absent" and "present AND authorized", and the
			 * shape check still runs whenever it is present — a group for a different
			 * bundle id is a passkey feature that can never work.
			 */
			{
				id: "app-webauthn-entitlement",
				scope: "app",
				target: appPath,
				description: bundleId
					? `the signature's WebAuthn keychain access group, if claimed, is for ${bundleId} and is authorized by an embedded profile (absent is the shipped default: passkeys inert)`
					: "the signature's WebAuthn keychain access group, if claimed, is authorized by an embedded profile (absent is the shipped default: passkeys inert)",
				// `-` writes to stdout and `--xml` keeps it an XML plist: measured on
				// an ad-hoc bundle signed with the committed plist, `-` alone prints a
				// human-readable `[Dict] [Key] [Value]` dump the pattern below cannot
				// read, and `:-` prints the XML but warns that the `:` path spelling is
				// deprecated (QA round 2, Q1 — the warning is real, the suggested
				// spelling was not the fix). It exits 0 with EMPTY output for a
				// signature that carries no entitlements at all, which is the shipped
				// default here — the group absent, passkeys inert — and a PASS.
				command: CODESIGN,
				args: ["-d", "--entitlements", "-", "--xml", appPath],
				// Key names only, never the plist: every restricted value embeds the
				// team id, which the renderer never prints either, and the whole XML
				// is noise in a CI row (QA round 1, Q2).
				report: (result) =>
					result.status === 0
						? `entitlement keys: ${entitlementKeyNames(result.stdout).join(", ") || "(none)"}`
						: null,
				expect: (result) => {
					// "We could not ask" is not "nothing is claimed", and an empty
					// plist must not pass just because `[].every()` is true: a read
					// that failed is red (review round 1, finding 3). `app-codesign`
					// reds such a bundle too, but relying on a neighbour to answer
					// this question is how the two drift apart.
					if (result.status !== 0) return false;
					const group = webauthnEntitlementGroup(result.stdout, bundleId);
					if (group === null) {
						// Absent. Nothing claimed, so nothing to authorize — and a
						// signature that carries `keychain-access-groups` for ANOTHER
						// bundle id reads as absent here and is caught by
						// `app-profile-authorization`, whose walk covers every
						// executable and every restricted key rather than this one
						// value.
						return !/\.webauthn<\/string>/.test(result.stdout);
					}
					return profileAuthorizes(
						embedded.entitlements,
						"keychain-access-groups",
						bundleId,
						group,
					);
				},
			},
		);
	}
	if (dmgPath) {
		checks.push(
			{
				id: "dmg-spctl",
				scope: "dmg",
				target: dmgPath,
				description: "spctl -a -vvv -t open on the disk image",
				// context:primary-signature asks about the image's own signature -
				// the one a quarantined download is judged by - rather than about
				// the app inside it.
				command: SPCTL,
				args: [
					"-a",
					"-vvv",
					"-t",
					"open",
					"--context",
					"context:primary-signature",
					dmgPath,
				],
				expect: (result) => /accepted/.test(`${result.stdout}${result.stderr}`),
			},
			{
				id: "dmg-stapler",
				scope: "dmg",
				target: dmgPath,
				description: "stapler validate on the disk image",
				command: XCRUN,
				args: ["stapler", "validate", dmgPath],
				expect: (result) => result.status === 0,
			},
		);
	}
	return checks;
}

/** The directory names the bundled interpreters occupy, in app resources.
 *
 * Both namespaces, from the app's own layout definition: the legacy pair is what
 * a bundle being REPLACED carries, and the seed directories are what a bundle
 * this branch builds carries. A predicate that names only one of them is how the
 * heal drifted from the gate (review R10 / QA Q2).
 */
const BUNDLED_PYTHON_TREES = BYTECODE_TREE_NAMES;

/**
 * The bundled-interpreter trees a packaged app actually carries.
 *
 * `extraResources` lists both names for every build, and the app resolves only
 * the one its architecture runs (`backend-installer.ts` `findPython`), so a
 * bundle with two trees carries an interpreter the machine cannot execute - half
 * the interpreter's weight again, in every download and every update. `afterPack`
 * (`scripts/prune-bundled-resources.mjs`) is what removes the other one, and this
 * is the check that the removal happened: the failure mode is a silent 47 MB,
 * because a bundle carrying both trees still runs perfectly.
 */
export function bundledPythonTrees(appPath, { listDir = readdirSync } = {}) {
	const resources = join(appPath, "Contents", "Resources");
	if (!existsSync(resources)) return [];
	let entries = [];
	try {
		entries = listDir(join(resources, "python-runtime-seed")).map(
			(name) => `python-runtime-seed/${name}`,
		);
	} catch {
		return [];
	}
	return entries.filter((name) => BUNDLED_PYTHON_TREES.includes(name));
}

const LIPO = "/usr/bin/lipo";

/**
 * The interpreter directory each architecture resolves, from
 * `backend-installer.ts` `findPython`. A directory *absent* from this map is a
 * failure rather than a default: with a fallback the check would demand `python`
 * of an architecture nobody has mapped, and a third architecture is exactly the
 * case where the answer should be someone looking at this file rather than a
 * guess that happens to pass.
 */
const INTERPRETER_BY_ARCH = {
	arm64: seedResourceDir("arm64"),
	x86_64: seedResourceDir("x64"),
};

/**
 * A `lipo` architecture name as the artifact filename spells it.
 *
 * `lipo` says `x86_64` and `mac.artifactName` says `x64`; translating in one
 * place is what keeps the comparison in `bundledPythonCheck` from having to
 * know both spellings. An unrecognised name is passed through unchanged, so it
 * fails the comparison with both values named rather than matching by accident.
 */
const ARTIFACT_ARCH_NAMES = { x86_64: "x64" };
function toArtifactArch(arch) {
	return ARTIFACT_ARCH_NAMES[arch] ?? arch;
}

/**
 * The architecture a packaged app runs as, read from the bundle itself.
 *
 * `lipo -archs` on the framework binary rather than on the launcher: the path is
 * fixed in every Electron bundle (`Contents/MacOS/<product>` needs the
 * `CFBundleExecutable` name first), and the answer is the same. Both are thin in
 * a per-architecture app; a fat answer means the bundle is not one, which the
 * caller reports rather than rounding to a nearby architecture.
 */
export function bundleArchitectures(appPath, { run = spawnRunner } = {}) {
	const binary = join(
		appPath,
		"Contents",
		"Frameworks",
		"Electron Framework.framework",
		"Versions",
		"A",
		"Electron Framework",
	);
	if (!existsSync(binary)) {
		return { archs: [], error: `no framework binary at ${binary}` };
	}
	const result = run(LIPO, ["-archs", binary]);
	const archs = `${result.stdout}`.trim().split(/\s+/).filter(Boolean);
	if (result.status !== 0 || archs.length === 0) {
		return { archs: [], error: `lipo could not read ${binary}` };
	}
	return { archs };
}

/**
 * A failure entry in the same shape as the other checks.
 *
 * Both halves are asserted for a reason: "exactly one tree" without "the right
 * tree" passes for an arm64 bundle that pruned the aarch64 interpreter and kept
 * the x86_64 one, which is a bundle that cannot start its backend at all. The
 * expected directory name is the one `backend-installer.ts` probes for the
 * architecture the bundle actually is.
 */
export function bundledPythonCheck(appPath, options = {}) {
	const trees = bundledPythonTrees(appPath, options);
	const { archs, error } = bundleArchitectures(appPath, options);
	// The architecture the container's own NAME claims, which is the only place
	// that statement exists: an artifact whose app disagrees with its filename is
	// wrong for whichever machines the name was meant to serve, and nothing inside
	// the app can tell. `null` (an unpacked `dist` app) asks for no cross-check.
	const expectArch = options.expectArch ?? null;
	const describe = (trees.length === 0 ? ["none"] : trees)
		.map((name) => `Contents/Resources/${name}`)
		.join(", ");
	const fail = (output) => ({
		id: "app-one-bundled-python",
		scope: "app",
		target: appPath,
		description: "the bundled python interpreter tree this architecture needs",
		passed: false,
		output,
	});
	if (error != null)
		return fail(`${error}; cannot tell which interpreter this app needs`);
	if (archs.length !== 1)
		return fail(
			`the app is ${archs.join(" + ")} (not a single architecture); a fat bundle needs both interpreters, and mac.target builds one per architecture`,
		);
	if (!Object.hasOwn(INTERPRETER_BY_ARCH, archs[0]))
		return fail(
			`the app is ${archs[0]}, which no bundled interpreter matches; mac.target builds arm64 and x64`,
		);
	if (expectArch != null && toArtifactArch(archs[0]) !== expectArch)
		return fail(
			`the artifact names ${expectArch} but the app inside it is ${archs[0]}; it installs on the build machine and cannot start on the one it was built for`,
		);
	const expected = INTERPRETER_BY_ARCH[archs[0]];
	if (trees.length !== 1 || trees[0] !== expected)
		return fail(
			`the ${archs[0]} app ships ${describe}, but it resolves Contents/Resources/${expected}`,
		);
	return {
		id: "app-one-bundled-python",
		scope: "app",
		target: appPath,
		description: "the bundled python interpreter tree this architecture needs",
		passed: true,
		output: `${archs[0]} app ships only Contents/Resources/${expected}`,
	};
}

/**
 * Bytecode the bundled interpreters must not ship, as a check of its own.
 *
 * Why this exists: this is the check that would have caught 0.17.0/0.18.0
 * before upload. The app bundles a standalone CPython as an `extraResource`,
 * and CPython rewrites a `.pyc` whose recorded source mtime does not match the
 * source - which packaging and installing guarantee, since both reset `.py`
 * mtimes. So any `.pyc` that ships is stale by construction and is rewritten
 * on the user's first launch, inside the code-sealed `.app`. Measured on the
 * shipped 0.17.0 image: exactly 3 `.pyc`, all under
 * `python_aarch64/lib/python3.12/encodings/__pycache__`, recording source mtime
 * 1748584453 against sources carrying 1789072763. The rewrite of one of those is
 * a `file modified:` violation, which no update-time heal can undo, so the
 * bundle is stuck on the reinstall remedy - while a bundle that shipped nothing
 * would only ever have `file added:` violations, which the pre-flight does heal.
 *
 * A filesystem walk rather than `codesign` output on purpose: this has to fail
 * on the artifact as built, before it is signed, and it has to name the paths.
 */
export function findBundledBytecode(appPath, { walk = defaultWalk } = {}) {
	const found = [];
	for (const name of BUNDLED_PYTHON_TREES) {
		const root = join(appPath, "Contents", "Resources", name);
		if (!existsSync(root)) continue;
		for (const relative of walk(root)) {
			const base = relative.split(/[\\/]/).pop() ?? relative;
			if (base.endsWith(".pyc") || base.endsWith(".pyo")) {
				found.push(join(root, relative));
			}
		}
	}
	return found;
}

/** Every file under `root`, relative to it. */
function defaultWalk(root, relative = "") {
	const files = [];
	for (const entry of readdirSync(join(root, relative), {
		withFileTypes: true,
	})) {
		const child = relative ? join(relative, entry.name) : entry.name;
		if (entry.isDirectory()) files.push(...defaultWalk(root, child));
		else files.push(child);
	}
	return files;
}

/**
 * The three seed checks, and why they are assertions rather than prose in a
 * document.
 *
 * A seed change fails SILENTLY in the direction that costs the release: the
 * interpreter still runs, the app still starts, and the only symptom is that
 * every user downloads and extracts the content the change was made to remove.
 * The pruned paths are the sharpest case - "the pruned paths are absent" is
 * trivially true for a tree where they were never spelled the same way again,
 * which is what a Python version bump does. So each check asserts what the
 * packaged bundle must still contain as well as what it must not, and the pair
 * fails loudly when either half stops holding.
 *
 * They live beside `bundledPythonCheck` rather than with the artifact-layout
 * checks because each one walks a tree the build assembled, which is what this
 * file's app checks do; the artifact-layout module reads containers.
 */

/** A check result in the shape this file's app checks use. */
function appCheck(id, appPath, description, work) {
	try {
		return {
			id,
			scope: "app",
			target: appPath,
			description,
			passed: true,
			output: work() ?? "",
		};
	} catch (error) {
		return {
			id,
			scope: "app",
			target: appPath,
			description,
			passed: false,
			output: error.message,
		};
	}
}

/** The architecture seed directory a packaged app carries.
 *
 * `null` when the app carries none or several: which one it *should* carry is
 * `privatePythonSeedCheck`'s assertion (one directory, matching the artifact's
 * own architecture), and answering it a second time here is how two checks come
 * to disagree. Each caller turns a missing root into a failing check naming it.
 */
export function seedRoot(appPath) {
	try {
		const parent = join(
			appPath,
			"Contents",
			"Resources",
			LAYOUT.python.seedNamespace,
		);
		const names = readdirSync(parent).filter((name) =>
			LAYOUT.architectures.includes(name),
		);
		return names.length === 1 ? join(parent, names[0]) : null;
	} catch {
		return null;
	}
}

/** `lstat` without a throw: `existsSync` answers false for a dangling symlink,
 * and a dangling symlink is content the bundle must not carry either. */
function lstatOrNull(path) {
	try {
		return lstatSync(path);
	} catch (error) {
		if (error.code === "ENOENT") return null;
		throw error;
	}
}

/** The standard-library directory, derived from the marker rather than spelled
 * again: the marker is the one place the seed's Python version is written, so a
 * second `lib/python3.12` literal here would be the copy that goes stale. */
const STDLIB_RELATIVE = dirname(dirname(SEED_STDLIB_MARKER));

/** The seed content no import can reach, which the build must remove. */
export function prunedSeedCheck(appPath) {
	return appCheck(
		"app-pruned-python-seed",
		appPath,
		"the seed content no import can reach stays out of the bundle",
		() => {
			const root = seedRoot(appPath);
			if (root == null)
				throw new Error(
					`No single Contents/Resources/${LAYOUT.python.seedNamespace}/<arch> directory to check`,
				);
			const back = [...PRUNED_SEED_PATHS, ...PRUNED_SEED_OPTIONAL_PATHS].filter(
				(relative) => lstatOrNull(join(root, relative)) !== null,
			);
			if (back.length > 0)
				throw new Error(
					`${back.length} pruned path(s) are back under the seed: ${back.join(", ")}. scripts/setup-python-resource.sh runs scripts/prune-python-seed.mjs; a build that skips it ships them again.`,
				);
			return `${PRUNED_SEED_PATHS.length + PRUNED_SEED_OPTIONAL_PATHS.length} pruned path(s) absent`;
		},
	);
}

/** Execute bits under the seed: which files may carry one, and which must.
 *
 * TWO DIRECTIONS, and the split is the correction of a false positive this gate
 * produced for the `20260901` seed:
 *
 *  - NOTHING that is not a Mach-O may carry a bit. This is the direction the
 *    prune is written for (`clearIncidentalExecBits`): the upstream tree ships
 *    `0o755` on dozens of Python SOURCE files, and a bundle that carries those
 *    says "run me" about data. Unchanged.
 *  - Every Mach-O whose filetype is MH_EXECUTE MUST carry one, and the
 *    interpreter the app spawns must be one of them. The kernel execs exactly
 *    that filetype; `bin/python3` (a link to `bin/python3.12`) is what a managed
 *    runtime's venv runs, so this is the functional requirement, asserted by
 *    name rather than inferred from a count.
 *
 * WHY THE COUNT EQUALITY IS GONE, and why its removal is a strengthening rather
 * than a loosening. This check used to require the number of files carrying an
 * execute bit to EQUAL the number of Mach-O files. That is satisfied only while
 * every Mach-O in the tree is something the app executes, and it was a proxy for
 * "the interpreter kept its bit". The `20260901` build breaks the premise: it
 * ships Tcl/Tk 9.0 as loadable libraries (`MH_DYLIB`, and the four under
 * `lib/itcl4.3.8/` and `lib/thread3.0.6/` at mode 0644) where the `20250529`
 * build shipped those pieces as `.a` archives. Under the count rule a perfectly
 * correct seed fails (7 bits against 11 Mach-O) and the only ways out are
 * chmod'ing libraries that nothing execs or deleting the assertion. Under this
 * rule the same tree passes, an executable that LOST its bit fails (which the
 * count could mask: a library that gained a bit while the interpreter lost one
 * keeps the totals equal), and the interpreter is asserted directly.
 *
 * The modes are upstream's, not ours: measured in the raw
 * `cpython-3.12.14+20260901-aarch64-apple-darwin-install_only.tar.gz`, before any
 * prune, `lib/itcl4.3.8/libitcl4.3.8.dylib` is `0644` while
 * `lib/libpython3.12.dylib` is `0755` - so no packaging step of ours dropped it,
 * and the seed is not normalised in this direction (a `chmod +x` here would make
 * the gate pass by changing the artifact it is supposed to be checking, and the
 * loss this gate exists to catch happens AFTER the prune, in the copy, the seal
 * and the ZIP, where no build step can reach).
 *
 * The library half is not a claim that a 0644 library is fine in the abstract -
 * it is a reading: `dlopen` mmaps, it does not exec, and `ctypes.CDLL` loads
 * this seed's own 0644 `libitcl4.3.8.dylib` in this seed's own interpreter.
 */
export function seedModeCheck(appPath) {
	return appCheck(
		"app-seed-exec-bits",
		appPath,
		"every execute bit belongs to a Mach-O file, and every Mach-O the app execs carries one",
		() => {
			const root = seedRoot(appPath);
			if (root == null)
				throw new Error(
					`No single Contents/Resources/${LAYOUT.python.seedNamespace}/<arch> directory to check`,
				);
			const violations = seedModeViolations(root);
			if (violations.length > 0)
				throw new Error(
					`${violations.length} seed file(s) carry an execute bit without a Mach-O header: ${violations.slice(0, 4).join(", ")}${violations.length > 4 ? ` (and ${violations.length - 4} more)` : ""}`,
				);
			const machO = machOFiles(root);
			if (machO.length === 0)
				throw new Error(
					"No Mach-O file under the seed at all: the interpreter and its library are gone",
				);
			const bits = new Set(seedExecBitFiles(root));
			const executables = machOExecutables(root);
			if (executables.length === 0)
				throw new Error(
					"No executable Mach-O under the seed at all: nothing here is a filetype the kernel will run, so the interpreter is gone or replaced by a library",
				);
			const bitless = executables.filter((relative) => !bits.has(relative));
			if (bitless.length > 0)
				throw new Error(
					`${bitless.length} executable seed file(s) do not carry the execute bit: ${bitless.slice(0, 4).join(", ")}${bitless.length > 4 ? ` (and ${bitless.length - 4} more)` : ""}. A managed runtime runs the copy it made of bin/python3; a packaging step that dropped the mode (a ZIP does) leaves an interpreter the OS refuses to spawn, which is the failure this check exists for.`,
				);
			// The interpreter BY NAME: the assertion above covers every executable,
			// and this one says which file the app actually runs, so a seed that
			// replaced it cannot pass on some other executable's bit. Both sides go
			// through `realpathSync`, because on macOS a temporary root is reached as
			// `/var/...` while its real path is `/private/var/...` and a one-sided
			// call would make the relative path escape the tree it belongs to.
			const fromRoot = realpathSync(root);
			const interpreter = lstatOrNull(join(root, "bin/python3"))
				? relative(fromRoot, realpathSync(join(root, "bin/python3")))
				: null;
			if (interpreter == null)
				throw new Error(
					"The seed has no bin/python3, so there is no interpreter for the app to run",
				);
			if (!executables.includes(interpreter) || !bits.has(interpreter))
				throw new Error(
					`The seed's bin/python3 resolves to ${interpreter}, which is not an executable Mach-O carrying the execute bit`,
				);
			const libraries = machO.length - executables.length;
			return `${machO.length} Mach-O file(s): ${executables.length} executable(s) carrying the execute bit (bin/python3 among them), ${libraries} loadable librar${libraries === 1 ? "y" : "ies"} the loader mmaps, and no other seed file carrying one`;
		},
	);
}

/** The bootstrap a venv is built from, which the pruning must not reach.
 *
 * `macos-install-script.sh` creates its venv with `-m venv` and then asserts
 * `bin/pip` exists, and the pip there comes from `ensurepip`'s bundled wheel -
 * `ensurepip/_bundled/pip-26.2.1-py3-none-any.whl` in the staged 3.14.7 tree,
 * not from the seed's own `site-packages` (which carries the same 26.2.1; the
 * wheel is the copy `-m venv` unpacks). Both halves are asserted, with the
 * interpreter itself, because the failure this catches is a future prune that
 * looks tidy and leaves an install with no pip to install from. */
export function seedBootstrapCheck(appPath) {
	return appCheck(
		"app-seed-venv-bootstrap",
		appPath,
		"the seed can still build a venv with pip",
		() => {
			const root = seedRoot(appPath);
			if (root == null)
				throw new Error(
					`No single Contents/Resources/${LAYOUT.python.seedNamespace}/<arch> directory to check`,
				);
			const missing = [];
			for (const relative of [
				"bin/python3",
				`${STDLIB_RELATIVE}/venv/__init__.py`,
			])
				if (!existsSync(join(root, relative))) missing.push(relative);
			let wheels = [];
			try {
				wheels = readdirSync(
					join(root, STDLIB_RELATIVE, "ensurepip", "_bundled"),
				).filter((name) => /^pip-.*\.whl$/.test(name));
			} catch {
				// Reported as a missing path below rather than as a thrown error, so
				// one failing check names every half that is absent.
			}
			if (wheels.length === 0)
				missing.push(`${STDLIB_RELATIVE}/ensurepip/_bundled/pip-*.whl`);
			if (missing.length > 0)
				throw new Error(`the seed cannot build a venv: ${missing.join(", ")}`);
			return `venv bootstrap present (${wheels.join(", ")})`;
		},
	);
}

/**
 * The interpreter the bundle ships IS the one the definition declares.
 *
 * WHY THIS EXISTS, and why it is the only check here that runs something. The
 * declared version is the one thing in this layout that nothing else can see:
 * `pnpm setup-python` DERIVES its download URL from it, so a build that ran the
 * step is right by construction, while a build that did not - `resources/`
 * staged weeks ago, a checkout that pulled a version bump and rebuilt - ships
 * the previous patch release under the new declaration, and every other check in
 * this gate passes: `lib/python3.12` exists in both (measured: the tree's own
 * version markers carry the major.minor and nothing finer - `_sysconfigdata`'s
 * `VERSION` is `3.12`), so a prune list, a marker path and a completeness check
 * derived from `{pyver}` all agree with a 3.12.10 tree. Four patch releases, three
 * of them security, is the gap this closes.
 *
 * WHY EXECUTING IS ACCEPTABLE HERE, and it is the only place in this repository
 * that executes the seed in place. The namespace is inert DATA for the app - no
 * venv resolves into it, and nothing the app runs reads it (`managed-python.ts`
 * `ditto`s a copy out and builds the venv against that) - and this gate is not
 * the app: it is a reader of the artifact, on a tree extracted from a DMG or a
 * ZIP, and `--version` is the only way to read a patch level the tree itself does
 * not record. The two switches make it a read: `-I` (ignore every `PYTHON*`
 * variable and the user site directory) and `-B` (write no bytecode), the same
 * pair the app's own runtime smoke child is started with. Measured on a real
 * 3.12.14 seed tree: `bin/python3 -I -B --version` printed `Python 3.12.14` and
 * left the tree's file set and every file's sha256 unchanged.
 */
/**
 * The one check in this group that RUNS the seed, and why it is bounded.
 *
 * Every sibling reads files (`seedModeCheck`, `prunedSeedCheck`,
 * `seedBootstrapCheck`, `bundledBytecodeCheck`, `privatePythonSeedCheck`); this
 * one asks the interpreter its version, which makes it the same class of
 * blindness the spawn probe removes one check to the left - a child nobody is
 * measuring. v0.30.9 is the worked example: that release failed on a child which
 * had to be TRANSLATED before it could answer (run `35701146672`), and this
 * interpreter is an x86_64 child inside the x64 bundle that the arm64 runner must
 * translate on its first exec exactly as the launcher is. It takes the bound
 * `execBound` picks, so a native ask keeps the tight bound and a translated one
 * is not mistaken for a hang.
 */
export function seedVersionCheck(
	appPath,
	{ run = spawnRunner, hostArch = hostArchitecture(), env = process.env } = {},
) {
	return appCheck(
		"app-seed-python-version",
		appPath,
		`the bundled seed is the declared Python ${PYTHON_VERSION}`,
		() => {
			const root = seedRoot(appPath);
			if (root == null)
				throw new Error(
					`No single Contents/Resources/${LAYOUT.python.seedNamespace}/<arch> directory to check`,
				);
			const python = join(root, "bin", "python3");
			if (!existsSync(python))
				throw new Error(`The seed has no bin/python3 to ask: ${python}`);
			if (refusesLocalRosettaExec(python, { hostArch, env }))
				throw new Error(ROSETTA_EXEC_REFUSAL);
			const result = run(
				python,
				["-I", "-B", "--version"],
				undefined,
				undefined,
				execBound(python, hostArch),
			);
			const printed = `${result.stdout}${result.stderr}`.trim();
			const match = /^Python (\d+\.\d+\.\d+)$/.exec(printed);
			if (result.status !== 0 || match == null)
				throw new Error(
					`The seed's interpreter could not report its version (exit ${result.status ?? "none"}): ${printed || "no output"}`,
				);
			if (match[1] !== PYTHON_VERSION)
				throw new Error(
					`The bundle ships Python ${match[1]} while src/shared/bundled-runtime-layout.json declares ${PYTHON_VERSION}; run scripts/setup-python-resource.sh so the staged seed is the declared one (a version bump that nothing re-stages ships the previous patch release under the new number)`,
				);
			return `bin/python3 reports Python ${match[1]}`;
		},
	);
}

/** A failure entry shaped like the other checks, so the CLI reports it alike. */
export function bundledBytecodeCheck(appPath, options = {}) {
	const found = findBundledBytecode(appPath, options);
	return {
		id: "app-no-bundled-bytecode",
		scope: "app",
		target: appPath,
		description: "no .pyc/.pyo in the bundled python trees",
		passed: found.length === 0,
		output:
			found.length === 0
				? `no bytecode under Contents/Resources/${BUNDLED_PYTHON_TREES.join(", ")}`
				: `${found.length} stale bytecode file(s): ${found.slice(0, 4).join(", ")}${found.length > 4 ? ` (and ${found.length - 4} more)` : ""}`,
	};
}

/**
 * Every Mach-O the bundle can EXEC, relative to it.
 *
 * The launcher, the four `Local Operator Helper` apps, the crashpad handler, the
 * Squirrel `ShipIt` the updater relaunches with, and the bundled python — 16
 * files on a real 0.29.6 bundle, measured. Dylibs are excluded by the execute
 * bit, which is the distinction that matters here: a dylib's entitlement claims
 * are read by whatever loads it, while these are the files the OS SPAWNS, and
 * the spawn is where the 0.29.6 refusal happened.
 */
export function bundleExecutables(appPath) {
	return machOFiles(appPath).filter((relative) => {
		const stat = lstatSync(join(appPath, relative), { throwIfNoEntry: false });
		return Boolean(stat?.isFile() && (stat.mode & 0o111) !== 0);
	});
}

/**
 * The Mach-O `cputype` each architecture lipo names, from the two declarations
 * that already exist rather than from a third map.
 *
 * `LIPO_ARCH` (`scripts/bundled-runtime-layout.mjs`) says which lipo spelling
 * each architecture DIRECTORY carries - `x64` the directory, `x86_64` the answer
 * `lipo -archs` gives - and `MACH_O_CPUTYPE` is the one spelling of the header
 * words. Reverse-mapped below for the log line; a cputype this does not name is
 * printed as its hex value rather than rounded to a neighbouring architecture.
 */
const CPU_TYPE_BY_LIPO_ARCH = {
	[LIPO_ARCH.arm64]: MACH_O_CPUTYPE.ARM64,
	[LIPO_ARCH.x64]: MACH_O_CPUTYPE.X86_64,
};
const LIPO_ARCH_BY_CPU_TYPE = new Map(
	Object.entries(CPU_TYPE_BY_LIPO_ARCH).map(([name, type]) => [type, name]),
);

/** The name lipo would give a slice's `cputype`, or its hex value if unknown. */
function lipoArchName(cpuType) {
	return (
		LIPO_ARCH_BY_CPU_TYPE.get(cpuType) ??
		`cputype 0x${cpuType.toString(16).padStart(8, "0")}`
	);
}

/** A path list capped to what one log line can carry, with the rest counted. */
function cappedList(entries, limit = 10) {
	return `${entries.slice(0, limit).join(", ")}${entries.length > limit ? ` (and ${entries.length - limit} more)` : ""}`;
}

/**
 * THE CHECK macOS 27'S OWN NOTICE ASKED FOR.
 *
 * macOS 27 is Apple-silicon-only (macOS 26 Tahoe was the last macOS for
 * Intel-based Macs), and from macOS 28 Rosetta is gone for apps entirely. What
 * Apple's own page for the transition says is that the user "might be notified
 * that support is ending for Intel-based apps, and that the app or a component
 * used by the app will not work with a future release of macOS (macOS 28)", and
 * that "Starting with macOS 28, the next major macOS release, Rosetta
 * functionality will be available only for certain older, unmaintained games
 * that rely on Intel-based frameworks" (support.apple.com/en-us/102527, published
 * 2026-09-21). The dialog an operator reported on a macOS 27 host words the same
 * thing as "This version of \"Local Operator\" includes a component that will not
 * open in macOS 28, the next major release" — quoted here as the reported dialog
 * rather than as the page's text, because the page carries no such sentence.
 * Either way the consequence is the same and it is what this check asserts: a
 * component inside the bundle that carries ONLY a foreign architecture cannot
 * open there at all. This product has shipped that shape before: before #138 a
 * universal build carried BOTH bundled interpreters, half of it unrunnable on
 * either machine.
 *
 * WHY NOTHING ELSE HERE COVERS IT: the neighbouring checks each read one named
 * thing - the Electron Framework's architecture (`bundleArchitectures`), the
 * interpreter seed's directory name (`privatePythonSeedCheck`), the bundled
 * `uv`'s `lipo -archs` (`bundledUvToolCheck`). A foreign-only component in any
 * other shape - an x64 `.node`, a helper, a second interpreter tree under a name
 * nobody enumerated, a future resource group - passes all of them, and the only
 * symptom is the notice on a user's machine.
 *
 * WHAT IS ASSERTED, and why each half is load-bearing:
 *
 *  - The bundle's own architecture comes from `bundleArchitectures(appPath)` and
 *    must be EXACTLY ONE. This project ships one artifact per architecture, so a
 *    fat bundle has no single architecture to hold its components to; rounding to
 *    a nearby answer is how a bundle nobody can install passes a gate.
 *  - EVERY Mach-O in the bundle - not only the executables - must carry that
 *    architecture AMONG its slices. A dylib and a `.node` are loadable
 *    components and the notice names components, so a universal one PASSES (it
 *    opens natively) and a foreign-only one FAILS.
 *  - A component whose slices cannot be read FAILS. "We could not ask" is not
 *    "it is native"; the failure message says which of the two happened.
 */
export function nativeComponentsCheck(appPath, { run = spawnRunner } = {}) {
	return appCheck(
		"app-native-components",
		appPath,
		"every Mach-O component carries the bundle's own architecture (macOS 28 removes Rosetta for apps, so a foreign-only component cannot open there)",
		() => {
			const { archs, error } = bundleArchitectures(appPath, { run });
			if (error != null)
				throw new Error(
					`The bundle's own architecture could not be read, and it is what every component is measured against: ${error}`,
				);
			if (archs.length !== 1)
				throw new Error(
					`The bundle's Electron Framework reports ${archs.length === 0 ? "no architecture" : `${archs.length} architectures (${archs.join(", ")})`}; this project ships one artifact per architecture, so there is no single architecture to hold its components to`,
				);
			const expected = CPU_TYPE_BY_LIPO_ARCH[archs[0]];
			if (expected == null)
				throw new Error(
					`The bundle is ${archs[0]}, an architecture this gate has no Mach-O cputype for (it knows ${Object.keys(CPU_TYPE_BY_LIPO_ARCH).join(", ")})`,
				);
			const components = machOFiles(appPath);
			if (components.length === 0)
				throw new Error(
					"No Mach-O component at all under the bundle: its own binaries are gone, so there is nothing to hold to an architecture",
				);
			const unreadable = [];
			const foreign = [];
			for (const relative of components) {
				const slices = machOArchitectures(join(appPath, relative));
				if (slices == null) unreadable.push(relative);
				else if (!slices.includes(expected)) foreign.push({ relative, slices });
			}
			const problems = [];
			if (unreadable.length > 0)
				problems.push(
					`${unreadable.length} Mach-O component(s) whose architecture could not be read, which is not the same as native: ${cappedList(unreadable)}`,
				);
			if (foreign.length > 0)
				problems.push(
					`${foreign.length} of ${components.length} Mach-O component(s) do not carry ${archs[0]}: ${cappedList(foreign.map(({ relative, slices }) => `${relative} [${slices.map(lipoArchName).join(" + ")}]`))}`,
				);
			if (problems.length > 0) throw new Error(problems.join("; "));
			return `${components.length} Mach-O components, all carrying ${archs[0]}`;
		},
	);
}

/**
 * The nested `.app` (relative to the outer bundle) whose MAIN executable
 * `executable` is, or null — for `ShipIt`, the crashpad handler, the bundled
 * python and anything else that is not a nested bundle's own launcher.
 *
 * Only a bundle's `CFBundleExecutable` is covered by that bundle's embedded
 * profile, so an executable that merely sits somewhere inside a helper `.app`
 * is not given the helper's profile: the strict reading, because the lenient one
 * is how a claim with no profile behind it gets past this gate.
 */
export function nestedAppBundle(appPath, executable) {
	const parts = executable.split("/");
	for (let index = parts.length - 1; index > 0; index -= 1) {
		if (!parts[index - 1].endsWith(".app")) continue;
		const bundle = parts.slice(0, index).join("/");
		const launcher = mainExecutablePath(join(appPath, bundle));
		return launcher === join(appPath, executable) ? bundle : null;
	}
	return null;
}

/**
 * The keys of `keys` (restricted claims read off one signature) that `profile`
 * does not authorize.
 *
 * VALUES, not key presence (agent review round 1, R3; QA round 1, Q1): a string
 * or array claim is judged value by value through `unauthorizedClaims`, the same
 * helper the renderer refuses a profile with, so a profile issued for another
 * app id (the key agent's `<TEAM>.com.local-operator.lopkeyagent` under a
 * `<TEAM>.com.local-operator` signature) is a failure here too. A claim with no
 * string value (a boolean, an empty array) has nothing to match, so the profile
 * has to declare the key — the only question that can be asked of it. No
 * profile authorizes nothing.
 */
export function unauthorizedEntitlementKeys(profile, signature, keys) {
	if (!profile) return [...keys];
	return keys.filter((key) => {
		const values = plistStringValues(signature, key);
		if (values.length === 0) return !profileDeclaresKey(profile, key);
		return (
			unauthorizedClaims(
				profile,
				values.map((value) => [key, value]),
			).length > 0
		);
	});
}

/**
 * Every restricted entitlement ANY executable in the bundle claims, judged
 * against the profile the bundle embeds.
 *
 * Why a walk rather than one `codesign -d` on the bundle path: that call reports
 * the MAIN EXECUTABLE's entitlements, and the 0.29.6 brick put the group on eight
 * of the sixteen executables — `ShipIt`, the four helpers, the crashpad handler
 * and the bundled python among them. A launcher-only check calls such a bundle
 * clean, the app's pre-flight accepts it, and the failure lands where the
 * operator's did: the relaunch leg, after the app has already quit (review round
 * 1, finding 1).
 *
 * Both directions are failures. An unauthorized claim is the refusal; a claim
 * that could not be READ is `unreadable` and red too, because "we could not ask"
 * is not "nothing is claimed" (finding 3). The cost is one `codesign` per
 * executable — 16 calls, tens of milliseconds each — which is noise against a
 * gate that already spawns the app and mounts its disk image.
 */
export function profileAuthorizationCheck(
	appPath,
	{ run = spawnRunner, profile = null } = {},
) {
	const embedded = profile ?? readEmbeddedProfileEntitlements(appPath, run);
	// A walk that cannot run is a third outcome, and it must not escape as a stack
	// trace: the gate reports rows, and `require-report.sh` wants a report even when
	// the thing it was pointed at could not be read.
	let executables = [];
	let walkError = null;
	try {
		executables = bundleExecutables(appPath);
	} catch (error) {
		walkError = error.message ?? String(error);
	}
	const mainRelative = mainExecutablePath(appPath).slice(appPath.length + 1);
	// One `security cms -D` per nested bundle, however many executables it holds.
	const nestedProfiles = new Map();
	const nestedBundleProfile = (executable) => {
		const bundle = nestedAppBundle(appPath, executable);
		if (bundle == null) return { present: false, entitlements: null };
		if (!nestedProfiles.has(bundle))
			nestedProfiles.set(
				bundle,
				readEmbeddedProfileEntitlements(join(appPath, bundle), run),
			);
		return nestedProfiles.get(bundle);
	};
	const unauthorized = [];
	const unreadable = [];
	const unhardened = [];
	for (const relative of executables) {
		const result = run(CODESIGN, [
			"-d",
			"--entitlements",
			"-",
			"--xml",
			join(appPath, relative),
		]);
		if (result.status !== 0) {
			unreadable.push(relative);
			continue;
		}
		// The F2 hardening question rides the SAME read: one codesign per
		// executable answers both rows, so they cannot judge two different reads.
		const forbidden = hardeningViolations(result.stdout, {
			isMain: relative === mainRelative,
		});
		if (forbidden.length > 0)
			unhardened.push(`${relative}: ${forbidden.join(", ")}`);
		const keys = profileBackedEntitlementKeys(result.stdout);
		if (keys.length === 0) continue;
		/*
		 * WHICH profile judges this executable. macOS authorizes a restricted claim
		 * against the profile of the bundle the executable belongs to, so the main
		 * bundle's profile covers `CFBundleExecutable` and nothing else: a helper
		 * `.app` is judged by its OWN `Contents/embedded.provisionprofile`, and
		 * `ShipIt` (inside `Squirrel.framework`, which no profile can sit in) by
		 * none. Judging every executable against the main bundle's profile was the
		 * hole: once a team-wildcard profile is always embedded, the 0.29.6 shape —
		 * the group on `ShipIt` and the helpers — passed (agent review round 1, R1).
		 */
		const owner =
			relative === mainRelative ? embedded : nestedBundleProfile(relative);
		const denied = unauthorizedEntitlementKeys(
			owner.entitlements,
			result.stdout,
			keys,
		);
		for (const key of denied)
			unauthorized.push(
				`${relative} claims ${key}${owner === embedded ? "" : owner.present ? " (its own bundle's profile does not authorize it)" : " (it has no profile of its own; the main bundle's does not extend to it)"}`,
			);
	}
	const reasons = [];
	if (walkError != null)
		reasons.push(
			`the bundle could not be walked for executables (${walkError}), so no claim in it was judged`,
		);
	if (walkError == null && executables.length === 0)
		reasons.push(
			"no executable was found in the bundle to judge, and a bundle with no Mach-O the walk can find is not one a launcher-only read would have covered either",
		);
	if (unauthorized.length > 0)
		reasons.push(
			`${unauthorized.length} of ${executables.length} executable(s) claim a restricted entitlement the embedded profile does not authorize: ${unauthorized.slice(0, 4).join("; ")}${unauthorized.length > 4 ? ` (and ${unauthorized.length - 4} more)` : ""}`,
		);
	/*
	 * TWO ROWS, because the two failure modes have different owners and
	 * `verify-signed-update.mjs` classifies by id. An unauthorized claim is the
	 * CANDIDATE's own defect — the 0.29.6 class — and stays out of
	 * `SIGNATURE_CHECK_IDS` so it FAILS that job. A signature this host could not
	 * read at all is the HOST's capability question (an unsigned candidate built by
	 * a runner with no signing identity), so it gets its own id and rides the
	 * BLOCKED bucket beside `app-codesign`. One row for both would have put "we could
	 * not check" into the FAIL bucket, which is the confusion that bucket exists to
	 * prevent (review round 2).
	 */
	const authorization = {
		id: "app-profile-authorization",
		scope: "app",
		target: appPath,
		description: embedded.present
			? "every restricted entitlement any executable in the bundle claims is authorized by the embedded provisioning profile"
			: "no executable in the bundle claims a restricted entitlement the bundle has no profile to authorize",
		passed: reasons.length === 0,
		output:
			reasons.length === 0
				? `${executables.length} executable(s) inspected, none claim a restricted entitlement`
				: reasons.join(" | "),
	};
	const readability = {
		id: "app-entitlements-readable",
		scope: "app",
		target: appPath,
		description:
			"the entitlements of every executable in the bundle can be read from its signature",
		// Fail-closed on an EMPTY population too: `[].every()` passing over a bundle
		// the walk could not enumerate is the vacuous pass this check exists to
		// refuse (review round 2, finding 3).
		passed:
			walkError == null && executables.length > 0 && unreadable.length === 0,
		output:
			walkError != null
				? `the bundle could not be walked for executables: ${walkError}`
				: unreadable.length > 0
					? `the entitlements of ${unreadable.length} executable(s) could not be read: ${unreadable.slice(0, 4).join(", ")}`
					: executables.length === 0
						? "no executable was found to read"
						: `the entitlements of ${executables.length} executable(s) were read`,
	};
	/*
	 * THE F2 HARDENING ROW. The runtime will count a card answer as the
	 * operator's when the process attesting it is this signed app; that is
	 * worthless if same-uid code can run inside it. With
	 * `allow-dyld-environment-variables` it can (DYLD_INSERT_LIBRARIES, measured
	 * in the F2 spike on 0.57.8, where main AND every helper carried it), with
	 * `get-task-allow` a debugger can attach, and `disable-library-validation`
	 * on main lets it load a planted dylib. Policy: `hardeningViolations` in
	 * `macos-entitlement-policy.mjs`.
	 *
	 * The candidate's own failure (not in `SIGNATURE_CHECK_IDS`): a signing job
	 * that signed these keys in produced a bundle that must not ship. An
	 * executable whose signature could not be read is the readability row's to
	 * report, as it is for the authorization row; an empty walk is red here too.
	 */
	const hardening = {
		id: "app-hardening-entitlements",
		scope: "app",
		target: appPath,
		description:
			"no executable carries allow-dyld-environment-variables or get-task-allow, and the main executable does not carry disable-library-validation",
		passed:
			walkError == null && executables.length > 0 && unhardened.length === 0,
		output:
			walkError != null
				? `the bundle could not be walked for executables: ${walkError}`
				: executables.length === 0
					? "no executable was found to judge"
					: unhardened.length > 0
						? `${unhardened.length} of ${executables.length} executable(s) carry a forbidden entitlement: ${unhardened.slice(0, 4).join("; ")}${unhardened.length > 4 ? ` (and ${unhardened.length - 4} more)` : ""}`
						: `${executables.length - unreadable.length} executable(s) read, none carries a forbidden entitlement`,
	};
	return [authorization, readability, hardening];
}

/**
 * The Electron fuse wire of the bundle's framework, held to
 * `REQUIRED_FUSES` (`scripts/electron-fuse-policy.mjs`, which says why each).
 *
 * Read from the file rather than asked of a running app: the fuses are bytes
 * electron-builder flipped before signing, and the signature seals them, so the
 * bytes on disk are the bytes the OS will run. An unreadable framework is red.
 */
export function electronFusesCheck(appPath, { readFile = readFileSync } = {}) {
	return appCheck(
		"app-electron-fuses",
		appPath,
		"the Electron fuse wire has RunAsNode, NODE_OPTIONS and --inspect off, asar integrity and only-load-from-asar on, and cookie encryption on",
		() => {
			const binary = readFile(join(appPath, ELECTRON_FRAMEWORK_BINARY));
			const problems = fuseViolations(binary);
			if (problems.length > 0) throw new Error(problems.join(" | "));
			return describeFuseWires(binary);
		},
	);
}

/**
 * `LOAttestationEpoch` in the app's `Info.plist`: the key the runtime's code
 * requirement pins so that only hardened builds can attest a card answer (the
 * downgrade lock; see `ATTESTATION_EPOCH_KEY`). A hardened bundle without it
 * would never be trusted, and silently so - the answer would just stay
 * unverified - so its absence is a release failure, not a warning.
 */
export function attestationEpochCheck(
	appPath,
	{ readFile = readFileSync } = {},
) {
	return appCheck(
		"app-attestation-epoch",
		appPath,
		`Info.plist declares ${ATTESTATION_EPOCH_KEY} = "${ATTESTATION_EPOCH_VALUE}"`,
		() => {
			const epoch = attestationEpochFromInfoPlist(
				readFile(join(appPath, "Contents", "Info.plist"), "utf8"),
			);
			if (epoch !== ATTESTATION_EPOCH_VALUE)
				throw new Error(
					`${ATTESTATION_EPOCH_KEY} is ${epoch === null ? "absent" : `"${epoch}"`}, must be "${ATTESTATION_EPOCH_VALUE}"`,
				);
			return `${ATTESTATION_EPOCH_KEY}=${epoch}`;
		},
	);
}

/*
 * The bundled-interpreter seal check that used to live here is gone with the
 * mechanism it asserted. It was a write probe over `Contents/Resources/python
 * [/_aarch64]`, and it could not hold: `ditto` carries an access-control entry
 * but the ZIP Squirrel stages does not, so the bundle a user updates *into* is
 * unsealed by construction. The invariant that replaces it is structural and
 * checkable on any container - the interpreter ships as inert data under
 * `python-runtime-seed/<arch>` and no legacy resource name exists beside it
 * (`privatePythonSeedCheck` in `python-artifact-layout.mjs`), so there is no
 * tree in the bundle for a venv to resolve into.
 */

/**
 * Run one check with the check's own `env` applied to THIS process for the call.
 *
 * Why not only hand it to the runner: `env` is the runner's fourth parameter, and
 * a runner that does not forward it drops the switch SILENTLY. When `app-spawn`
 * still ran in node mode that switch was `ELECTRON_RUN_AS_NODE=1`, and QA round 2
 * measured the cost from a four-parameter runner in a scratch harness: five stray
 * launches of the app binary, every one of them raising and focusing the
 * operator's window. The launch probe's headless window mode and its REMOVAL of
 * `ELECTRON_RUN_AS_NODE`/`NODE_OPTIONS` (a `null` value) ride the same way.
 * The check owns its environment here, so any runner that inherits the process
 * environment — which is the default for `spawnSync`, and what `spawnRunner`
 * does — applies it whether it forwards the parameter or not.
 *
 * Scoped to the call and restored in a `finally`: these checks run one at a time,
 * so nothing else can observe the variable, and a check that threw cannot leave
 * a switch behind (or missing) for the next one.
 */
function withCheckEnv(env, work) {
	if (!env) return work();
	const saved = new Map();
	for (const [key, value] of Object.entries(env)) {
		saved.set(key, process.env[key]);
		// `null` REMOVES the variable for the call: the launch probe must not
		// inherit a runner's `ELECTRON_RUN_AS_NODE`/`NODE_OPTIONS`.
		if (value === null) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		return work();
	} finally {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

/** Run each check with the runner, and judge it.
 *
 * `profile` is the embedded-profile read, passed in by a caller that already has
 * it: two of the checks ask whether the signature's claims are authorized, and
 * both have to answer from the same profile dump. Reading it per check would run
 * `security cms -D` twice and could answer two halves of one question from two
 * different reads — which is why the read happens once here when the caller has
 * none to hand in (review round 1, finding 5).
 */
export function runChecks({
	appPath,
	dmgPath,
	run,
	profile = null,
	hostArch = hostArchitecture(),
	env = process.env,
}) {
	const embedded = appPath
		? (profile ?? readEmbeddedProfileEntitlements(appPath, run))
		: { present: false, entitlements: null };
	return artifactChecks({
		appPath,
		dmgPath,
		profile: embedded,
		hostArch,
		env,
	}).map((check) => {
		// Refused before `run`: the exec itself is what fires the notice, so the
		// child must never start (see `refusesLocalRosettaExec`).
		if (check.refusal)
			return {
				id: check.id,
				scope: check.scope,
				description: check.description,
				target: check.target,
				passed: false,
				output: check.refusal,
			};
		let result;
		try {
			result = withCheckEnv(check.env, () =>
				run(check.command, check.args, check.input, check.env, check.timeoutMs),
			);
		} finally {
			// A check that owns scratch state (the launch probe's profile directory)
			// removes it whether the child passed, failed or the runner threw.
			check.cleanup?.();
		}
		const passed = check.expect(result);
		// A check that knows what its raw output must not leak says so through
		// `report`; null falls back to the generic trim below (stderr included).
		const output =
			check.report?.(result) ??
			[result.stdout, result.stderr]
				.join("\n")
				.trim()
				.split("\n")
				.filter((line) => line.trim().length > 0)
				.slice(0, 4)
				.join(" | ");
		return {
			id: check.id,
			scope: check.scope,
			description: check.description,
			target: check.target,
			passed,
			// A check that died without printing anything — the shape an OS refusal
			// takes, since the process never ran — would otherwise report an empty
			// reason, which reads as "no detail" rather than "killed at spawn".
			output:
				output ||
				[
					result.status === null
						? "no exit status (the child never ran to an exit)"
						: `exit ${result.status}`,
					result.signal ? `killed by ${result.signal}` : null,
					result.timedOut ? "did not exit within the check's bound" : null,
				]
					.filter(Boolean)
					.join("; "),
		};
	});
}

export function summarize(results) {
	const failures = results.filter((result) => !result.passed);
	return { ok: failures.length === 0, failures };
}

/**
 * Everything under `dist` the gate is responsible for.
 *
 * Why a plural discovery rather than "the first match": `mac.target` builds a
 * dmg and a zip for each architecture, so asserting only the first image was
 * complete by accident rather than by construction, and a malformed bundle or
 * image for a second architecture would have shipped unaudited (review R9).
 *
 * Each entry is inspected inside a try/catch: a broken symlink where an image
 * should be is a failing check with a reason, not an exception out of discovery.
 */
export function discoverArtifacts(distDir, { listDir = readdirSync } = {}) {
	const apps = [];
	const dmgs = [];
	const zips = [];
	const errors = [];
	if (!existsSync(distDir)) return { apps, dmgs, errors };

	let entries = [];
	try {
		entries = listDir(distDir);
	} catch (error) {
		errors.push(`${distDir}: ${error.message ?? String(error)}`);
		return { apps, dmgs, errors };
	}

	for (const entry of entries) {
		if (entry.endsWith(".zip")) {
			zips.push(join(distDir, entry));
			continue;
		}
		if (entry.endsWith(".dmg")) {
			dmgs.push(join(distDir, entry));
			continue;
		}
		if (!entry.startsWith("mac")) continue;
		const candidate = join(distDir, entry);
		try {
			if (!statSync(candidate).isDirectory()) continue;
			for (const inner of listDir(candidate)) {
				if (!inner.endsWith(".app")) continue;
				const appPath = join(candidate, inner);
				// statSync, not existsSync: a dangling symlink where a bundle should be
				// is a discovery failure with a reason, rather than a candidate that
				// silently disappears from the set to be checked (review R9).
				try {
					if (statSync(appPath)) apps.push(appPath);
				} catch (error) {
					errors.push(`${appPath}: ${error.message ?? String(error)}`);
				}
			}
		} catch (error) {
			errors.push(`${candidate}: ${error.message ?? String(error)}`);
		}
	}
	return { apps, dmgs, zips, errors };
}

/** The first packaged app inside a `dist` directory, if the build produced one. */
export function discoverApp(distDir, options = {}) {
	return discoverArtifacts(distDir, options).apps[0] ?? null;
}

export function discoverDmg(distDir, options = {}) {
	return discoverArtifacts(distDir, options).dmgs[0] ?? null;
}

/** `spawnSync` runner: the real thing, used by the CLI.
 *
 * `input` exists for one caller - the disk image's license agreement, which
 * `hdiutil` reads from stdin and refuses to mount without - and is threaded
 * through rather than worked around with a `yes |` shell, so the checker keeps
 * spawning the tool it names and nothing else.
 *
 * `status` is `null`, not `1`, when the child never exited. The coercion to `1`
 * used to make every signal death report as "exit 1", which reads as "the
 * process ran and chose to fail" — the opposite of what a SIGKILL at exec means,
 * and the one line a support thread quotes for this class (QA round 1, Q1).
 * `runChecks` builds the human sentence from `status`/`signal`/`timedOut`.
 */
export function spawnRunner(
	command,
	args,
	input = undefined,
	env = undefined,
	timeoutMs = undefined,
) {
	const result = spawnSync(command, args, {
		encoding: "utf8",
		input,
		// `env` is spread over the inherited environment rather than replacing it:
		// a check adds or removes a switch (the launch probe's window mode), and a
		// bare `env: {...}` would take PATH away from every tool it spawns.
		// A `null` value removes that variable from the child (see `withCheckEnv`).
		env: env
			? Object.fromEntries(
					Object.entries({ ...process.env, ...env }).filter(
						([, value]) => value !== null && value !== undefined,
					),
				)
			: process.env,
		timeout: timeoutMs,
	});
	const timedOut = result.error?.code === "ETIMEDOUT";
	return {
		status: result.status ?? null,
		signal: result.signal ?? null,
		timedOut,
		stdout: result.stdout ?? "",
		stderr:
			result.stderr ??
			(timedOut
				? `the process did not exit within ${timeoutMs} ms`
				: (result.error?.message ?? "")),
	};
}

function parseJobsValue(raw) {
	if (raw === undefined || raw === null || String(raw).trim() === "") return 1;
	const parsed = Number.parseInt(String(raw), 10);
	return Number.isFinite(parsed) && parsed >= 1 ? parsed : 1;
}

function parseArgs(argv) {
	const args = {
		dist: "dist",
		app: null,
		dmg: null,
		jobs: parseJobsValue(process.env.LOCAL_OPERATOR_UI_VERIFY_JOBS),
		onlyZip: false,
		onlyDmg: false,
		skipUnpackedApp: false,
		workerKind: null,
		workerPath: null,
		jsonOut: null,
	};
	for (let index = 0; index < argv.length; index++) {
		if (argv[index] === "--dist") args.dist = argv[index + 1];
		if (argv[index] === "--app") args.app = argv[index + 1];
		if (argv[index] === "--dmg") args.dmg = argv[index + 1];
		if (argv[index] === "--jobs") args.jobs = parseJobsValue(argv[index + 1]);
		if (argv[index] === "--only-zip") args.onlyZip = true;
		if (argv[index] === "--only-dmg") args.onlyDmg = true;
		if (argv[index] === "--skip-unpacked-app") args.skipUnpackedApp = true;
		if (argv[index] === "--worker-kind") args.workerKind = argv[index + 1];
		if (argv[index] === "--worker-path") args.workerPath = argv[index + 1];
		if (argv[index] === "--json-out") args.jsonOut = argv[index + 1];
	}
	return args;
}

function createCheckApp(run) {
	return (path, arch = null) => {
		// Read the profile ONCE per app and hand it to everything that asks. Three
		// checks answer from it - two inside `runChecks`, and the authorization walk
		// below - and two reads could answer two halves of one question from two
		// different reads (review round 1, finding 5).
		const profile = readEmbeddedProfileEntitlements(path, run);
		return [
			...runChecks({ appPath: path, dmgPath: null, run, profile }),
			...profileAuthorizationCheck(path, { run, profile }),
			electronFusesCheck(path),
			attestationEpochCheck(path),
			bundledBytecodeCheck(path),
			bundledPythonCheck(path, { run, expectArch: arch }),
			privatePythonSeedCheck(path, { expectArch: arch }),
			bundledUvToolCheck(path, { expectArch: arch, run }),
			// The bundle-wide sweep: the three checks above hold one NAMED thing to an
			// architecture each, so this is the one that would catch a foreign-only
			// component under a name nobody enumerated.
			nativeComponentsCheck(path, { run }),
			// Local Operator Computer companion under Contents/Helpers/ (architecture,
			// minimal hardened entitlements, and --lo-computer-probe contract).
			computerCompanionCheck(path, {
				expectArch: arch,
				run,
				requireSigned: true,
			}),
			// The four halves of the bundled runtime's weight, each asserted where
			// the build assembled it: the content nothing imports, the execute bits
			// that mean nothing in a bundle, the venv bootstrap the pruning must not
			// have reached, and the interpreter's own version.
			prunedSeedCheck(path),
			seedModeCheck(path),
			seedBootstrapCheck(path),
			seedVersionCheck(path, { run }),
		];
	};
}

function verifySingleItem({
	kind,
	path,
	run = spawnRunner,
	log = console.log,
}) {
	const checkApp = createCheckApp(run);
	if (kind === "app") {
		if (!existsSync(path)) {
			log(`No packaged app at ${path}`);
			return { missing: true, results: [] };
		}
		// The profile's presence is printed rather than left implicit: it is the fact
		// that decides whether a restricted entitlement is authorized, and a release
		// whose log does not say which of the two states it was in cannot be read
		// afterwards to explain either verdict.
		const profile = readEmbeddedProfileEntitlements(path, run);
		log(
			`Checking app: ${path} (embedded provisioning profile: ${profile.present ? "present" : "absent"})`,
		);
		return {
			missing: false,
			results: [
				...runChecks({ appPath: path, dmgPath: null, run, profile }),
				...profileAuthorizationCheck(path, { run, profile }),
				electronFusesCheck(path),
				attestationEpochCheck(path),
				// Neither of the next nine is a `codesign` question: all are about what
				// the build assembled, and they fail with the offending paths so the fix is
				// obvious.
				bundledBytecodeCheck(path),
				bundledPythonCheck(path, { run }),
				privatePythonSeedCheck(path),
				bundledUvToolCheck(path, { run }),
				nativeComponentsCheck(path, { run }),
				computerCompanionCheck(path, { run, requireSigned: true }),
				prunedSeedCheck(path),
				seedModeCheck(path),
				seedBootstrapCheck(path),
				seedVersionCheck(path, { run }),
			],
		};
	}
	if (kind === "dmg") {
		if (!existsSync(path)) {
			log(`No disk image at ${path}`);
			return { missing: true, results: [] };
		}
		log(`Checking disk image: ${path}`);
		return {
			missing: false,
			results: [
				...runChecks({ appPath: null, dmgPath: path, run }),
				...finalContainerChecks(path, { run, checkApp }),
			],
		};
	}
	if (kind === "zip") {
		return {
			missing: false,
			results: [...finalContainerChecks(path, { run, checkApp })],
		};
	}
	throw new Error(`Unknown verification worker kind: ${kind}`);
}

function printVerificationReport(results, log) {
	for (const result of results) {
		log(
			`${result.passed ? "PASS" : "FAIL"} ${result.id}: ${result.description}${result.passed ? "" : ` -> ${result.output}`}`,
		);
	}
	const { ok, failures } = summarize(results);
	if (!ok) {
		log(
			`\n${failures.length} of ${results.length} artifact checks failed. The release must not be published until every check above passes.`,
		);
		// The bytecode check is the one whose remedy is in the build rather than in
		// the signing step, so its remedy is named here - a message that says only
		// "signing failed" would send the reader looking in the wrong place.
		const bytecode = failures.find(
			(result) => result.id === "app-no-bundled-bytecode",
		);
		if (bytecode) {
			log(
				`The app ships the bundled interpreter's stale bytecode: ${bytecode.output}. Run scripts/setup-python-resource.sh, or delete the __pycache__ directories under Contents/Resources/python[_aarch64], before building.`,
			);
		}
		const interpreters = failures.find(
			(result) => result.id === "app-one-bundled-python",
		);
		if (interpreters) {
			log(
				`The app does not ship the bundled interpreter its architecture needs: ${interpreters.output}. The afterPack step in scripts/prune-bundled-resources.mjs keeps only that tree, and it runs before signing, so fix the build rather than the bundle.`,
			);
		}
		// The refusal this gate most needed and did not have: a bundle macOS will not
		// spawn. Its remedy is in the signing arrangement rather than in the build,
		// so it is named here — the raw output is a signal death or an empty line,
		// neither of which says what to change.
		const spawnFailure = failures.find((result) => result.id === "app-spawn");
		if (spawnFailure) {
			log(
				`The app does not spawn: ${spawnFailure.output}. macOS decides this at exec, not at verification — a restricted entitlement with no embedded provisioning profile is refused by amfid (measured: -413 "No matching profile found", SIGKILL at spawn) while codesign, spctl and stapler all pass. Embed the profile that authorizes the claim, or remove the claim; see scripts/macos-entitlement-policy.mjs.`,
			);
		}
		// The other remedy that lives in the BUILD rather than in the signing step,
		// and the one whose raw output ("REJECTED …") says what happened but not
		// what to change.
		const bytecodeLoadable = failures.find(
			(result) => result.id === "app-bytecode-loadable",
		);
		if (bytecodeLoadable) {
			log(
				`The app cannot load the V8 bytecode it ships: ${bytecodeLoadable.output}. V8 accepts cached data only from its own version, flags AND architecture, so a bundle built in the same pass as the other architecture's — one \`pnpm run build\` feeding an \`electron-builder\` that packages arm64 and x64 — carries the runner's bytecode and dies at every launch with cachedDataRejected, while codesign, spctl, stapler and the spawn probe all pass. Build each macOS architecture in its own pass, with node_modules/electron/dist fetched for THAT arch (npm_config_arch); see the macOS build steps in .github/workflows/publish.yml.`,
			);
		}
		const authorization = failures.find(
			(result) => result.id === "app-profile-authorization",
		);
		if (authorization) {
			log(
				`The signature claims an entitlement no embedded profile authorizes: ${authorization.output}. A restricted claim must be authorized by a provisioning profile (Apple TN3125), or macOS refuses to spawn the app; ship the claim with the profile, or ship neither.`,
			);
		}
		// Both remedies below are in the seeding step rather than in the signing
		// step, so they are named here: a reader sent looking at signatures would be
		// looking in the wrong place.
		const seed = failures.find((result) =>
			["app-pruned-python-seed", "app-seed-exec-bits"].includes(result.id),
		);
		if (seed) {
			log(
				`The bundled seed is not the pruned one: ${seed.output}. scripts/setup-python-resource.sh runs scripts/prune-python-seed.mjs over the tree it downloads, so fix the build rather than the bundle.`,
			);
		}
	}
	return { ok, results };
}

/**
 * Resolve which artifact targets to verify and which post-container metadata
 * checks apply for a verification invocation.
 *
 * Modes:
 * - Default (`onlyZip=false, onlyDmg=false`): verifies unpacked `.app`(s),
 *   `.dmg`(s), `.zip`(s), and `finalMetadataChecks`. When `skipUnpackedApp` is
 *   set and BOTH `.dmg` and `.zip` containers are present (and no explicit
 *   `--app` was requested), skips the intermediate unpacked `dist/mac/*.app`
 *   bundle because both final shipped containers run the complete `createCheckApp`
 *   suite (with stricter architecture cross-checks) on the actual shipped bytes.
 * - `--only-zip`: verifies ONLY `.zip` containers (designed to overlap with
 *   `notarize-dmg` while Apple Notary Service processes the `.dmg`). Defers
 *   `finalMetadataChecks` until after `notarize-dmg` rewrites post-staple hashes.
 * - `--only-dmg`: verifies ONLY `.dmg` containers plus `finalMetadataChecks`
 *   over both `.dmg` and `.zip` containers (and enforces `final-zip-required`).
 */
function resolveVerificationPlan({
	dist = "dist",
	app = null,
	dmg = null,
	onlyZip = false,
	onlyDmg = false,
	skipUnpackedApp = false,
}) {
	if (onlyZip && onlyDmg) {
		return {
			problems: ["--only-zip and --only-dmg are mutually exclusive"],
			items: [],
			dmgPaths: [],
			zipPaths: [],
			checkMetadata: false,
		};
	}
	const discovered = discoverArtifacts(dist);
	const zipPaths = discovered.zips ?? [];
	const dmgPaths = dmg ? [dmg] : discovered.dmgs;
	const rawAppPaths = app ? [app] : discovered.apps;

	const problems = [];
	for (const error of discovered.errors) {
		problems.push(`An artifact under ${dist} could not be read: ${error}`);
	}

	if (onlyZip) {
		if (zipPaths.length === 0)
			problems.push(`No update ZIP found under ${dist}`);
		return {
			problems,
			items: zipPaths.map((path) => ({ kind: "zip", path })),
			dmgPaths,
			zipPaths,
			checkMetadata: false,
		};
	}

	if (onlyDmg) {
		if (dmgPaths.length === 0)
			problems.push(`No disk image found under ${dist}`);
		return {
			problems,
			items: dmgPaths.map((path) => ({ kind: "dmg", path })),
			dmgPaths,
			zipPaths,
			checkMetadata: !app && !dmg,
		};
	}

	const dropIntermediateApp =
		skipUnpackedApp && !app && dmgPaths.length > 0 && zipPaths.length > 0;
	const appPaths = dropIntermediateApp ? [] : rawAppPaths;

	if (!dropIntermediateApp && appPaths.length === 0)
		problems.push(`No packaged app found under ${dist}`);
	if (dmgPaths.length === 0) problems.push(`No disk image found under ${dist}`);

	return {
		problems,
		items: [
			...appPaths.map((path) => ({ kind: "app", path })),
			...dmgPaths.map((path) => ({ kind: "dmg", path })),
			...zipPaths.map((path) => ({ kind: "zip", path })),
		],
		dmgPaths,
		zipPaths,
		checkMetadata: !app && !dmg,
	};
}

export function verifyArtifacts({
	dist = "dist",
	app = null,
	dmg = null,
	onlyZip = false,
	onlyDmg = false,
	skipUnpackedApp = false,
	run = spawnRunner,
	log = console.log,
} = {}) {
	const plan = resolveVerificationPlan({
		dist,
		app,
		dmg,
		onlyZip,
		onlyDmg,
		skipUnpackedApp,
	});
	if (plan.problems.length > 0) {
		for (const problem of plan.problems) log(problem);
		return { ok: false, results: [] };
	}

	/*
	 * Every image is asserted, and the app checks run against each app bundle:
	 * the whole point of this gate is that no artifact reaches a release without
	 * having been asked the questions a user's Gatekeeper asks.
	 *
	 * `arch` is what the container's filename claims (see `artifactArch`), so the
	 * app extracted from a `-x64.zip` is held to being an x64 app; it is `null`
	 * for an unpacked `dist` app, whose own architecture is the only statement
	 * there is.
	 */
	const results = [];
	for (const entry of plan.items) {
		const item = verifySingleItem({
			kind: entry.kind,
			path: entry.path,
			run,
			log,
		});
		if (item.missing) return { ok: false, results: [] };
		results.push(...item.results);
	}
	if (plan.checkMetadata) {
		if (!plan.zipPaths.length)
			results.push({
				id: "final-zip-required",
				passed: false,
				description: "in-app update ZIP exists",
				output: "No ZIP found",
			});
		results.push(
			...finalMetadataChecks(dist, [...plan.dmgPaths, ...plan.zipPaths]),
		);
	}

	return printVerificationReport(results, log);
}

const CONTAINER_ARCH_FALLBACK_RE =
	/(?:^|[-_.])(arm64|x64)(?:[-_.]mac)?\.(?:dmg|zip)$/i;

/**
 * Whether verifying `item` on `hostArch` requires Rosetta 2 translation.
 *
 * Only `arm64` hosts translate (`x86_64` under Rosetta 2), matching
 * `hostTranslatesExecutable` and `hostLacksNativeSlice`.
 *
 * - For `.app` bundles, inspect `mainExecutablePath(item.path)` via
 *   `machOArchitectures` when the file exists: a readable Mach-O requires
 *   translation iff it carries no `arm64` slice (thin `x86_64` or fat without
 *   `arm64` -> `true`; thin `arm64` or universal `arm64`+`x86_64` -> `false`).
 *   When no readable Mach-O header exists (synthetic fixtures or missing
 *   launcher), fall back to the bundle's parent directory (`mac-arm64` ->
 *   `false`; `mac`, `mac-x64`, or any unknown directory -> `true` fail-safe).
 * - For `.dmg` / `.zip` containers (unmounted/unextracted at dispatch time),
 *   read the architecture from the filename via `artifactArch` with a fallback
 *   for `-<arch>-mac.zip` spellings (`arm64` -> `false`; `x64` or unlabelled ->
 *   `true` fail-safe).
 * - Any other or malformed item fails safe to `true` on `arm64` so unknown
 *   artifacts never overlap with an active translated worker.
 */
export function itemRequiresTranslation(
	item,
	{ hostArch = hostArchitecture() } = {},
) {
	if (hostArch !== "arm64") return false;
	if (!item || typeof item.path !== "string") return true;

	if (item.kind === "app") {
		const executable = mainExecutablePath(item.path);
		if (existsSync(executable)) {
			const slices = machOArchitectures(executable);
			if (slices != null && slices.length > 0) {
				return !slices.includes(MACH_O_CPUTYPE.ARM64);
			}
		}
		const parentDir = basename(dirname(item.path));
		if (parentDir === "mac-arm64") return false;
		// `mac` (electron-builder's x64 output dir), `mac-x64`, or any unknown
		// parent fails safe to translated on arm64 so it serializes.
		return true;
	}

	if (item.kind === "dmg" || item.kind === "zip") {
		const arch =
			artifactArch(item.path) ??
			CONTAINER_ARCH_FALLBACK_RE.exec(
				basename(item.path),
			)?.[1]?.toLowerCase() ??
			null;
		if (arch === "arm64") return false;
		// `x64` or unlabelled containers fail safe to translated on arm64.
		return true;
	}

	return true;
}

/**
 * Run independent artifact verification targets concurrently across isolated
 * child Node processes, reassembling logs and results in canonical order.
 *
 * Every `.app`, `.dmg`, and `.zip` verification owns its own temp mount/extract
 * directory and launch-probe profile, so running native targets across
 * `--jobs N` child processes preserves 100% of checks and failure semantics.
 *
 * WHY TRANSLATED WORKERS ARE SERIALIZED (`activeTranslated <= 1`):
 * Before PR #2196 (`LOCAL_OPERATOR_UI_VERIFY_JOBS=1`, v0.64.24–v0.65.0), 7/7
 * releases passed 6/6 `app-spawn` checks on attempt 1 with each x64 artifact
 * finishing in 93–147s sequentially (well below the 300s
 * `SPAWN_PROBE_TRANSLATED_TIMEOUT_MS` bound). After enabling `jobs=4`
 * (v0.65.1–v0.73.2), all arm64 `app-spawn` checks kept passing in ~20s while
 * concurrent x64 workers (`dist/mac/Local Operator.app`, `x64.dmg`, `x64.zip`)
 * contended on Rosetta 2 (`oahd`), `syspolicyd`, and `codesign --deep` on
 * 3-vCPU `macos-26-arm64` runners and repeatedly timed out at 300s (v0.65.3,
 * v0.69.11, v0.69.12, v0.72.1, v0.72.2, v0.73.2).
 *
 * Invariants enforced by the dispatcher:
 * - `activeTotal <= concurrency`
 * - `activeTranslated <= 1` (at most one Rosetta-translated worker in flight)
 * - Translated items start immediately at `t=0` whenever the translated lane is
 *   idle so they overlap with fast native workers instead of queuing behind them.
 * - Worker settlement always decrements both counters in `finally` so crashes or
 *   bad outputs can never deadlock the translated queue.
 * - Logs and check results are still emitted in canonical `items` order.
 */
export async function verifyArtifactsParallel({
	dist = "dist",
	app = null,
	dmg = null,
	onlyZip = false,
	onlyDmg = false,
	skipUnpackedApp = false,
	jobs = 1,
	log = console.log,
	scriptPath = fileURLToPath(import.meta.url),
	hostArch = hostArchitecture(),
} = {}) {
	const plan = resolveVerificationPlan({
		dist,
		app,
		dmg,
		onlyZip,
		onlyDmg,
		skipUnpackedApp,
	});
	if (plan.problems.length > 0) {
		for (const problem of plan.problems) log(problem);
		return { ok: false, results: [] };
	}

	const { items, dmgPaths, zipPaths, checkMetadata } = plan;
	const concurrency = Math.max(1, Math.min(parseJobsValue(jobs), items.length));
	if (concurrency <= 1) {
		return verifyArtifacts({
			dist,
			app,
			dmg,
			onlyZip,
			onlyDmg,
			skipUnpackedApp,
			log,
		});
	}

	const MAX_CAPTURE_BYTES = 16 * 1024;
	const appendTail = (current, chunk) => {
		const next = current + chunk.toString();
		return next.length > MAX_CAPTURE_BYTES
			? next.slice(-MAX_CAPTURE_BYTES)
			: next;
	};
	const makeWorkerFailure = (item, output) => ({
		missing: false,
		logs: [],
		results: [
			{
				id: `worker-${item.kind}`,
				passed: false,
				description: `verify ${item.kind} ${basename(item.path)}`,
				output,
			},
		],
	});
	const validateWorkerPayload = (parsed) => {
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return "worker payload must be a JSON object";
		}
		if (typeof parsed.missing !== "boolean") {
			return "worker payload missing boolean 'missing' field";
		}
		if (
			!Array.isArray(parsed.logs) ||
			!parsed.logs.every((line) => typeof line === "string")
		) {
			return "worker payload 'logs' must be an array of strings";
		}
		if (!Array.isArray(parsed.results)) {
			return "worker payload 'results' must be an array";
		}
		if (!parsed.missing && parsed.results.length === 0) {
			return "worker payload returned empty 'results' for an existing artifact";
		}
		for (const entry of parsed.results) {
			if (
				!entry ||
				typeof entry !== "object" ||
				typeof entry.id !== "string" ||
				typeof entry.passed !== "boolean" ||
				typeof entry.description !== "string"
			) {
				return "worker payload contains a malformed check result entry";
			}
		}
		return null;
	};

	const translatedPending = [];
	const nativePending = [];
	for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
		if (itemRequiresTranslation(items[itemIndex], { hostArch })) {
			translatedPending.push(itemIndex);
		} else {
			nativePending.push(itemIndex);
		}
	}

	const workDir = mkdtempSync(join(tmpdir(), "lo-verify-macos-"));
	try {
		const outputs = new Array(items.length);

		const runWorker = (itemIndex) =>
			new Promise((resolvePromise) => {
				const item = items[itemIndex];
				const jsonOut = join(workDir, `item-${itemIndex}.json`);
				let settled = false;
				const finish = (payload) => {
					if (settled) return;
					settled = true;
					outputs[itemIndex] = payload;
					resolvePromise();
				};

				let child;
				try {
					child = spawn(
						process.execPath,
						[
							scriptPath,
							"--worker-kind",
							item.kind,
							"--worker-path",
							item.path,
							"--json-out",
							jsonOut,
						],
						{
							env: { ...process.env, LOCAL_OPERATOR_UI_VERIFY_JOBS: "1" },
							stdio: ["ignore", "pipe", "pipe"],
						},
					);
				} catch (err) {
					finish(
						makeWorkerFailure(item, `worker spawn failed: ${err.message}`),
					);
					return;
				}
				let stdout = "";
				let stderr = "";
				// Drain both pipes so verbose child diagnostics can never fill the
				// OS pipe buffer and deadlock the worker.
				child.stdout.on("data", (chunk) => {
					stdout = appendTail(stdout, chunk);
				});
				child.stderr.on("data", (chunk) => {
					stderr = appendTail(stderr, chunk);
				});
				child.on("error", (err) => {
					finish(
						makeWorkerFailure(item, `worker spawn failed: ${err.message}`),
					);
				});
				child.on("close", (code, signal) => {
					// Fail closed on non-zero exit or signal BEFORE inspecting jsonOut
					// so a crashing worker that wrote partial/stale output can never
					// look green.
					if (code !== 0 || signal !== null) {
						const detail = stderr.trim() || stdout.trim();
						const status = `worker exited ${code ?? "null"}${signal ? ` (${signal})` : ""}`;
						finish(
							makeWorkerFailure(item, detail ? `${status}: ${detail}` : status),
						);
						return;
					}
					if (!existsSync(jsonOut)) {
						const detail = stderr.trim() || stdout.trim();
						finish(
							makeWorkerFailure(
								item,
								detail || "worker exited 0 without writing output JSON",
							),
						);
						return;
					}
					try {
						const parsed = JSON.parse(readFileSync(jsonOut, "utf8"));
						const schemaError = validateWorkerPayload(parsed);
						if (schemaError) {
							finish(
								makeWorkerFailure(
									item,
									`invalid worker output: ${schemaError}`,
								),
							);
							return;
						}
						finish(parsed);
					} catch (err) {
						finish(
							makeWorkerFailure(item, `corrupt worker output: ${err.message}`),
						);
					}
				});
			});

		await new Promise((resolveAll) => {
			let activeTotal = 0;
			let activeTranslated = 0;

			const dispatch = () => {
				while (activeTotal < concurrency) {
					let next = null;
					let isTranslated = false;
					if (activeTranslated === 0 && translatedPending.length > 0) {
						next = translatedPending.shift();
						isTranslated = true;
					} else if (nativePending.length > 0) {
						next = nativePending.shift();
					} else {
						break;
					}

					activeTotal += 1;
					if (isTranslated) activeTranslated += 1;

					runWorker(next).finally(() => {
						activeTotal -= 1;
						if (isTranslated) activeTranslated -= 1;
						dispatch();
					});
				}

				if (
					activeTotal === 0 &&
					translatedPending.length === 0 &&
					nativePending.length === 0
				) {
					resolveAll();
				}
			};

			dispatch();
		});

		const results = [];
		for (const output of outputs) {
			for (const line of output.logs ?? []) log(line);
			if (output.missing) return { ok: false, results: [] };
			results.push(...(output.results ?? []));
		}
		if (checkMetadata) {
			if (!zipPaths.length)
				results.push({
					id: "final-zip-required",
					passed: false,
					description: "in-app update ZIP exists",
					output: "No ZIP found",
				});
			results.push(...finalMetadataChecks(dist, [...dmgPaths, ...zipPaths]));
		}
		return printVerificationReport(results, log);
	} finally {
		rmSync(workDir, { recursive: true, force: true });
	}
}

// Through `scripts/entry-point.mjs`, not a lexical comparison of
// `process.argv[1]`: reached through a symlinked path this file used to load, run
// nothing and exit 0, and `publish.yml`'s artifact gate reads that status as a
// pass — a failing gate becoming a passing one.
if (isEntryPoint(import.meta.url)) {
	const args = parseArgs(process.argv.slice(2));
	if (args.onlyZip && args.onlyDmg) {
		console.error("Error: --only-zip and --only-dmg are mutually exclusive.");
		process.exit(2);
	}
	const workerFlags = [args.workerKind, args.workerPath, args.jsonOut];
	if (workerFlags.some(Boolean)) {
		if (!workerFlags.every(Boolean)) {
			console.error(
				"Error: --worker-kind, --worker-path, and --json-out must all be provided together.",
			);
			process.exit(2);
		}
		const logs = [];
		const item = verifySingleItem({
			kind: args.workerKind,
			path: args.workerPath,
			log: (line) => logs.push(String(line)),
		});
		writeFileSync(
			args.jsonOut,
			JSON.stringify({ missing: item.missing, logs, results: item.results }),
			"utf8",
		);
		process.exit(0);
	}
	const { ok } =
		args.jobs > 1 ? await verifyArtifactsParallel(args) : verifyArtifacts(args);
	process.exit(ok ? 0 : 1);
}
