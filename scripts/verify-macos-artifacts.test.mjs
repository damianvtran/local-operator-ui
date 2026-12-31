import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, test } from "node:test";
import { PYTHON_VERSION } from "./bundled-runtime-layout.mjs";
import { MACH_O_CPUTYPE, MACH_O_FILETYPE } from "./prune-python-seed.mjs";
import {
	LAUNCH_PROBE_FLAG,
	LAUNCH_PROBE_MARKER,
	ROSETTA_EXEC_REFUSAL,
	discoverArtifacts,
	hostArchitecture,
	isGitHubHostedRunner,
	itemRequiresTranslation,
	nativeComponentsCheck,
	refusesLocalRosettaExec,
	runChecks,
	seedVersionCheck,
	verifyArtifactsParallel,
} from "./verify-macos-artifacts.mjs";

/*
 * Coverage for the release gate's native-component check - the one that answers
 * the notice macOS 27 shows on launch:
 *
 *   "This version of "Local Operator" includes a component that will not open in
 *    macOS 28, the next major release."
 *
 * WHY THESE CASES EXIST, AND WHY THEY ARE THE WHOLE POINT. Every other check in
 * `verify-macos-artifacts.mjs` holds one NAMED thing to the bundle's
 * architecture: `bundleArchitectures` the Electron Framework,
 * `privatePythonSeedCheck` the seed directory's name, `bundledUvToolCheck` the
 * `uv`'s `lipo -archs`. A foreign-only component in any other shape - an x64
 * `.node`, a helper, a second interpreter tree under a name nobody enumerated -
 * passes all of them, and the gate's only symptom is a user's launch notice (and,
 * from macOS 28, an app that cannot open at all). So the assertion has to be
 * driven in BOTH directions over a bundle that really carries components: the
 * passing shape passes, and a real foreign-only component FAILS, rather than an
 * empty fixture "failing" for want of anything to look at.
 *
 * WHAT IS REAL: the shipped module, the shipped Mach-O reader, and real files on
 * a real filesystem. WHAT IS SUBSTITUTED: the Mach-O files are hand-written
 * headers - the reader reads headers and offsets, and a signed binary of the
 * right shape would exercise the same bytes - and `lipo` is a stub, because this
 * suite runs on CI's Linux runner. The real header of a real shipped bundle, read
 * by the real `lipo`, is what the PR's evidence block shows.
 */

const tempDirs = [];

function tempDir(prefix) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

after(() => {
	// Nothing here writes outside its own temp dir, so removal is a plain
	// recursive unlink; a failure to remove is not a test failure.
	for (const dir of tempDirs) {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// Ignore: the OS reclaims /tmp.
		}
	}
});

/** A thin Mach-O: the magic, the `cputype` word, a loadable filetype, padding. */
function writeThin(path, cpuType) {
	mkdirSync(dirname(path), { recursive: true });
	const header = Buffer.alloc(64);
	Buffer.from("cffaedfe", "hex").copy(header, 0);
	header.writeUInt32LE(cpuType, 4);
	header.writeUInt32LE(MACH_O_FILETYPE.MH_DYLIB, 12);
	writeFileSync(path, header);
	chmodSync(path, 0o644);
}

/**
 * A fat (universal) Mach-O: `nfat_arch` and one `fat_arch` entry per slice.
 *
 * `cafebabe` is `FAT_MAGIC`, whose fields are big-endian; `bebafeca` is
 * `FAT_CIGAM`, the same header with little-endian fields; `bits: 64` writes the
 * `fat_arch_64` stride (`cafebabf`/`bfbafeca`), whose 64-bit `offset`/`size` are
 * what make it 32 bytes rather than 20. All four spellings are exercised, because
 * a reader that assumes one shape answers a plausible number for the others and
 * the walk only sees a file whose magic the shared list carries.
 */
function writeFat(path, cpuTypes, { magic, bits = 32 } = {}) {
	mkdirSync(dirname(path), { recursive: true });
	const stride = bits === 64 ? 32 : 20;
	const resolved = magic ?? (bits === 64 ? "cafebabf" : "cafebabe");
	const bigEndian = resolved === "cafebabe" || resolved === "cafebabf";
	const header = Buffer.alloc(8 + cpuTypes.length * stride);
	Buffer.from(resolved, "hex").copy(header, 0);
	if (bigEndian) header.writeUInt32BE(cpuTypes.length, 4);
	else header.writeUInt32LE(cpuTypes.length, 4);
	cpuTypes.forEach((cpuType, index) => {
		const at = 8 + index * stride;
		if (bigEndian) header.writeUInt32BE(cpuType, at);
		else header.writeUInt32LE(cpuType, at);
	});
	writeFileSync(path, header);
	chmodSync(path, 0o644);
}

/** A file that starts with a Mach-O magic and stops before its header ends. */
function writeTruncated(path, { magic = "cffaedfe", length = 8 } = {}) {
	mkdirSync(dirname(path), { recursive: true });
	const bytes = Buffer.alloc(length);
	Buffer.from(magic, "hex").copy(bytes, 0);
	writeFileSync(path, bytes);
	chmodSync(path, 0o644);
}

/** `lipo -archs` for a bundle of this architecture, stubbed. */
const lipo = (archs) => () => ({
	status: 0,
	stdout: `${archs}\n`,
	stderr: "",
});

const FRAMEWORK = join(
	"Contents",
	"Frameworks",
	"Electron Framework.framework",
	"Versions",
	"A",
	"Electron Framework",
);

/**
 * A packaged app whose Electron Framework is arm64 - the architecture the check
 * reads, and one the sweep holds to that same architecture - carrying the
 * components given, each written in the shape it names.
 */
function makeApp(dir, { components = [] } = {}) {
	const app = join(dir, "mac-arm64", "Local Operator.app");
	writeThin(join(app, FRAMEWORK), MACH_O_CPUTYPE.ARM64);
	for (const component of components) {
		const path = join(app, component.relative);
		if (component.kind === "fat")
			writeFat(path, component.cpuTypes, {
				bits: component.bits,
				magic: component.magic,
			});
		else if (component.kind === "truncated") writeTruncated(path);
		else writeThin(path, component.cpuType);
	}
	return { app };
}

test("a bundle whose components all carry its own architecture passes", () => {
	// The shape the shipped arm64 artifact is: every component thin arm64. The
	// framework itself is one of the components swept, which is deliberate - the
	// check holds the bundle's own architecture to the bundle's own architecture,
	// so the file the architecture was read from is not exempt from it.
	const { app } = makeApp(tempDir("lo-native-"), {
		components: [
			{
				relative: "Contents/MacOS/Local Operator",
				cpuType: MACH_O_CPUTYPE.ARM64,
			},
			{
				relative:
					"Contents/Resources/app.asar.unpacked/node_modules/node-pty/build/Release/pty.node",
				cpuType: MACH_O_CPUTYPE.ARM64,
			},
			{
				relative:
					"Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libffmpeg.dylib",
				cpuType: MACH_O_CPUTYPE.ARM64,
			},
		],
	});
	const pass = nativeComponentsCheck(app, { run: lipo("arm64") });
	assert.equal(pass.id, "app-native-components");
	assert.equal(pass.scope, "app");
	assert.equal(pass.passed, true, pass.output);
	assert.match(pass.output, /^4 Mach-O components, all carrying arm64$/);
});

test("a universal component passes, because the bundle's architecture is in it", () => {
	// The invariant is membership, not equality: a component carrying arm64 AND
	// x86_64 opens natively on an arm64 Mac, and refusing it would fail a bundle
	// nobody has a reason to rebuild.
	const { app } = makeApp(tempDir("lo-native-"), {
		components: [
			{
				relative:
					"Contents/Resources/app.asar.unpacked/node_modules/node-pty/build/Release/pty.node",
				kind: "fat",
				cpuTypes: [MACH_O_CPUTYPE.ARM64, MACH_O_CPUTYPE.X86_64],
			},
		],
	});
	const pass = nativeComponentsCheck(app, { run: lipo("arm64") });
	assert.equal(pass.passed, true, pass.output);
	assert.match(pass.output, /2 Mach-O components, all carrying arm64/);
});

test("a foreign-only component fails, and the failure names it and its slices", () => {
	// THE CASE macOS 27's NOTICE IS ABOUT, and the reason this check exists: a
	// bundle that is entirely correct except for one x86_64-only component. Every
	// other check in the file passes on this fixture - the framework is arm64, the
	// seed and uv trees are absent because those checks are not run here - and
	// macOS 28 refuses to open the app.
	const { app } = makeApp(tempDir("lo-native-"), {
		components: [
			{
				relative: "Contents/MacOS/Local Operator",
				cpuType: MACH_O_CPUTYPE.ARM64,
			},
			{
				relative:
					"Contents/Resources/app.asar.unpacked/node_modules/node-pty/prebuilds/darwin-x64/pty.node",
				cpuType: MACH_O_CPUTYPE.X86_64,
			},
		],
	});
	const fail = nativeComponentsCheck(app, { run: lipo("arm64") });
	assert.equal(fail.passed, false);
	assert.match(fail.output, /1 of 3 Mach-O component\(s\) do not carry arm64/);
	// The offending path AND the slices it actually carries, both of which the
	// reader has to have got right for this to read as a diagnosis.
	assert.match(fail.output, /prebuilds\/darwin-x64\/pty\.node \[x86_64\]/);
	// The healthy components are NOT named: a list that included them would send a
	// reader to rebuild the wrong file.
	assert.doesNotMatch(fail.output, /Contents\/MacOS\/Local Operator/);
});

test("a component whose header cannot be read fails rather than passing", () => {
	// "We could not ask" is not "it is native". A truncated file is the shape a
	// download that lost its tail takes, and the check must not read it as clean.
	const { app } = makeApp(tempDir("lo-native-"), {
		components: [
			{
				relative: "Contents/Resources/app.asar.unpacked/broken.node",
				kind: "truncated",
			},
		],
	});
	const fail = nativeComponentsCheck(app, { run: lipo("arm64") });
	assert.equal(fail.passed, false);
	assert.match(
		fail.output,
		/1 Mach-O component\(s\) whose architecture could not be read, which is not the same as native/,
	);
	assert.match(fail.output, /app\.asar\.unpacked\/broken\.node/);
});

test("a bundle that is itself two architectures fails: there is nothing to hold components to", () => {
	// The pre-#138 shape, and the reason the check refuses rather than picking the
	// architecture it recognises: this project ships one artifact per
	// architecture, so a fat bundle is a build defect, and holding its components
	// to one of its two architectures would hide the other half of the same bug.
	const { app } = makeApp(tempDir("lo-native-"), { components: [] });
	const fail = nativeComponentsCheck(app, { run: lipo("arm64 x86_64") });
	assert.equal(fail.passed, false);
	assert.match(fail.output, /reports 2 architectures \(arm64, x86_64\)/);
	assert.match(fail.output, /one artifact per architecture/);
});

test("a bundle whose architecture this gate does not know fails rather than rounding", () => {
	// The bundle's architecture is read from the Electron Framework and used as the
	// one every component is measured against. An architecture with no declared
	// Mach-O cputype has nothing to measure against, and picking the nearest one
	// would let a PowerPC-only component pass on an arm64 bundle.
	const { app } = makeApp(tempDir("lo-native-"), { components: [] });
	const fail = nativeComponentsCheck(app, { run: lipo("ppc") });
	assert.equal(fail.passed, false);
	assert.match(
		fail.output,
		/The bundle is ppc, an architecture this gate has no Mach-O cputype for/,
	);
});

test("a long list of offenders is capped, with the remainder counted", () => {
	// A release whose build is wrong is wrong everywhere: a message that printed
	// every one of a few hundred paths would bury the first line, so the cap is
	// load-bearing rather than cosmetic - and the remainder has to be COUNTED, or a
	// capped list reads as the whole list.
	const components = Array.from({ length: 12 }, (_, index) => ({
		relative: `Contents/Resources/foreign-${index}.node`,
		cpuType: MACH_O_CPUTYPE.X86_64,
	}));
	const { app } = makeApp(tempDir("lo-native-"), { components });
	const fail = nativeComponentsCheck(app, { run: lipo("arm64") });
	assert.equal(fail.passed, false);
	assert.match(
		fail.output,
		/12 of 13 Mach-O component\(s\) do not carry arm64/,
	);
	assert.match(fail.output, /foreign-7\.node \[x86_64\]/);
	assert.doesNotMatch(fail.output, /foreign-9\.node/);
	assert.match(fail.output, /\(and 2 more\)/);
});

test("a 64-bit fat component is judged, not skipped", () => {
	// QA Q1 / review m2, and the case that has to fail the suite if the shared
	// magic set loses `cafebabf`/`bfbafeca` again. Before this, such a component was
	// outside every Mach-O question the repository asks: `machOFiles` never returned
	// it, so the sweep neither counted it nor failed it, and the only symptom was the
	// macOS notice - an unconditional claim in `docs/BUILD.md` describing a sweep
	// that could not see it. Membership in the population is asserted through the
	// count, not just through the verdict, because "not walked" and "walked and
	// foreign" are the same verdict and different defects.
	const foreign = makeApp(tempDir("lo-native-"), {
		components: [
			{
				relative: "Contents/Resources/foreign-fat64.node",
				kind: "fat",
				bits: 64,
				cpuTypes: [MACH_O_CPUTYPE.X86_64, MACH_O_CPUTYPE.X86_64],
			},
		],
	});
	const fail = nativeComponentsCheck(foreign.app, { run: lipo("arm64") });
	assert.equal(fail.passed, false);
	assert.match(fail.output, /1 of 2 Mach-O component\(s\) do not carry arm64/);
	assert.match(
		fail.output,
		/foreign-fat64\.node \[x86_64 \+ x86_64\]/,
		"the offender line names the slices the fat reader got out of the 64-bit header",
	);

	// And the other direction, with the byte-swapped 64-bit spelling: a universal
	// component carrying the bundle's own architecture is a component macOS opens
	// natively, so it passes - and the count proves it was read rather than ignored.
	const universal = makeApp(tempDir("lo-native-"), {
		components: [
			{
				relative: "Contents/Resources/universal-fat64.node",
				kind: "fat",
				bits: 64,
				magic: "bfbafeca",
				cpuTypes: [MACH_O_CPUTYPE.X86_64, MACH_O_CPUTYPE.ARM64],
			},
		],
	});
	const pass = nativeComponentsCheck(universal.app, { run: lipo("arm64") });
	assert.equal(pass.passed, true, pass.output);
	assert.match(pass.output, /2 Mach-O components, all carrying arm64/);
});

test("a bundle with no readable component at all fails rather than passing vacuously", () => {
	// The other direction of the same rule: a walk that finds nothing must not read
	// as "everything I looked at was native". `machOFiles` skips symlinks, so a
	// framework that is a link and no real component anywhere is exactly that
	// shape - and `bundleArchitectures` still resolves the link, which is what lets
	// the check reach the walk instead of failing earlier for a missing framework.
	const dir = tempDir("lo-native-");
	const target = join(dir, "elsewhere-binary");
	writeThin(target, MACH_O_CPUTYPE.ARM64);
	const { app } = makeApp(dir, { components: [] });
	rmSync(join(app, FRAMEWORK));
	symlinkSync(target, join(app, FRAMEWORK));
	const fail = nativeComponentsCheck(app, { run: lipo("arm64") });
	assert.equal(fail.passed, false);
	assert.match(fail.output, /No Mach-O component at all under the bundle/);
});

/*
 * The local-Rosetta exec guard (`refusesLocalRosettaExec`).
 *
 * WHY: on 2026-11-02 a local run of this gate against the x64 bundle on an
 * arm64 Mac exec'd its x86_64 launcher under Rosetta, and macOS showed the
 * operator the macOS-28 "App Update Required" notice against Local Operator.
 * These cases pin that the exec checks never START such a child off hosted CI
 * unless opted in, that the refusal is a FAILED result (never a silent pass),
 * and that CI, the opt-in and a native child all still run. The runner is
 * injected and records every command, so "no spawn" is observed, not assumed.
 */

// One exec check since F2: the launch probe (`app-spawn`) replaced both node-mode
// checks, so the launcher is exec'd ONCE per bundle.
const EXEC_CHECK_IDS = ["app-spawn"];

/** An app whose launcher and seed interpreter are thin Mach-O of `cpuType`. */
function makeExecApp(cpuType) {
	const dir = tempDir("verify-rosetta-");
	const app = join(dir, "Local Operator.app");
	mkdirSync(join(app, "Contents"), { recursive: true });
	writeFileSync(
		join(app, "Contents", "Info.plist"),
		"<plist><dict><key>CFBundleExecutable</key><string>Local Operator</string></dict></plist>",
	);
	const executable = join(app, "Contents", "MacOS", "Local Operator");
	writeThin(executable, cpuType);
	const python = join(
		app,
		"Contents",
		"Resources",
		"python-runtime-seed",
		cpuType === MACH_O_CPUTYPE.X86_64 ? "x64" : "arm64",
		"bin",
		"python3",
	);
	writeThin(python, cpuType);
	return { app, executable, python };
}

/** A runner that records each command and answers like a healthy child. */
function recordingRunner() {
	const calls = [];
	const run = (command, args = []) => {
		calls.push(command);
		return {
			status: 0,
			signal: null,
			// The launch probe's line for the launcher, the interpreter's version
			// answer for the seed: each exec check gets its own healthy answer.
			stdout:
				args[0] === LAUNCH_PROBE_FLAG
					? `${LAUNCH_PROBE_MARKER} {"ok":true,"packaged":true,"electron":"45.1.0","arch":"arm64"}\n`
					: `Python ${PYTHON_VERSION}\n`,
			stderr: "",
		};
	};
	return { run, calls };
}

/** Every row and command of one run, before the exec rows are picked out. */
function runAllChecks(cpuType, env) {
	const { app, executable, python } = makeExecApp(cpuType);
	const { run, calls } = recordingRunner();
	const rows = runChecks({
		appPath: app,
		dmgPath: null,
		run,
		profile: { present: false, entitlements: null },
		hostArch: "arm64",
		env,
	});
	const seed = seedVersionCheck(app, { run, hostArch: "arm64", env });
	return { executable, python, calls, rows, seed };
}

function runExecChecks(cpuType, env) {
	const { rows, ...rest } = runAllChecks(cpuType, env);
	return {
		...rest,
		results: rows.filter((result) => EXEC_CHECK_IDS.includes(result.id)),
	};
}

const GITHUB_HOSTED = {
	GITHUB_ACTIONS: "true",
	RUNNER_ENVIRONMENT: "github-hosted",
};

test("arm64 host, x64 bundle, no CI: the exec checks fail closed and never spawn", () => {
	const { executable, python, calls, results, seed } = runExecChecks(
		MACH_O_CPUTYPE.X86_64,
		{},
	);
	assert.deepEqual(
		results.map((result) => result.id).sort(),
		[...EXEC_CHECK_IDS].sort(),
	);
	for (const result of [...results, seed]) {
		assert.equal(result.passed, false, result.id);
		assert.match(result.output, /Rosetta/);
		assert.match(result.output, /LOCAL_OPERATOR_ALLOW_ROSETTA_EXEC=1/);
	}
	assert.equal(seed.output, ROSETTA_EXEC_REFUSAL);
	assert.ok(!calls.includes(executable), "the x64 launcher was exec'd");
	assert.ok(!calls.includes(python), "the x64 interpreter was exec'd");
});

test("a GitHub-hosted runner still runs the translated exec checks", () => {
	for (const env of [GITHUB_HOSTED, { ...GITHUB_HOSTED, CI: "true" }]) {
		const { executable, python, calls, results, seed } = runExecChecks(
			MACH_O_CPUTYPE.X86_64,
			env,
		);
		assert.ok(results.every((result) => result.passed));
		assert.equal(seed.passed, true);
		assert.equal(calls.filter((command) => command === executable).length, 1);
		assert.ok(calls.includes(python));
	}
});

test("LOCAL_OPERATOR_ALLOW_ROSETTA_EXEC=1 opts a local run in", () => {
	const { executable, python, calls, results, seed } = runExecChecks(
		MACH_O_CPUTYPE.X86_64,
		{ LOCAL_OPERATOR_ALLOW_ROSETTA_EXEC: "1" },
	);
	assert.ok(results.every((result) => result.passed));
	assert.equal(seed.passed, true);
	assert.equal(calls.filter((command) => command === executable).length, 1);
	assert.ok(calls.includes(python));
});

test("a native child runs locally without any opt-in", () => {
	const { executable, python, calls, results, seed } = runExecChecks(
		MACH_O_CPUTYPE.ARM64,
		{},
	);
	assert.ok(results.every((result) => result.passed));
	assert.equal(seed.passed, true);
	assert.equal(calls.filter((command) => command === executable).length, 1);
	assert.ok(calls.includes(python));
});

test("the predicate: only an untranslated host, CI or the exact opt-in lets it exec", () => {
	const { executable } = makeExecApp(MACH_O_CPUTYPE.X86_64);
	const refuses = (hostArch, env) =>
		refusesLocalRosettaExec(executable, { hostArch, env });
	assert.equal(refuses("arm64", {}), true);
	assert.equal(refuses("arm64", { CI: "1" }), true);
	assert.equal(
		refuses("arm64", { LOCAL_OPERATOR_ALLOW_ROSETTA_EXEC: "true" }),
		true,
	);
	// CI=true alone, and a self-hosted runner, are not a GitHub-hosted runner.
	assert.equal(refuses("arm64", { CI: "true" }), true);
	assert.equal(refuses("arm64", { GITHUB_ACTIONS: "true" }), true);
	assert.equal(
		refuses("arm64", {
			GITHUB_ACTIONS: "true",
			RUNNER_ENVIRONMENT: "self-hosted",
		}),
		true,
	);
	assert.equal(refuses("arm64", GITHUB_HOSTED), false);
	assert.equal(refuses("x64", {}), false);
	assert.equal(
		isGitHubHostedRunner({ RUNNER_ENVIRONMENT: "github-hosted" }),
		false,
	);
});

test("a refused run still returns every static row, untouched by the refusal", () => {
	const refused = runAllChecks(MACH_O_CPUTYPE.X86_64, {});
	const allowed = runAllChecks(MACH_O_CPUTYPE.X86_64, GITHUB_HOSTED);
	// The same rows in the same order: the refusal withholds an exec, never a check.
	assert.deepEqual(
		refused.rows.map((row) => row.id),
		allowed.rows.map((row) => row.id),
	);
	const statics = refused.rows.filter(
		(row) => !EXEC_CHECK_IDS.includes(row.id),
	);
	assert.ok(statics.length > 0, "no static rows at all");
	for (const id of ["app-codesign", "app-spctl", "app-stapler"])
		assert.ok(
			statics.some((row) => row.id === id),
			`${id} missing from a refused run`,
		);
	for (const row of statics) {
		assert.notEqual(row.output, ROSETTA_EXEC_REFUSAL, row.id);
		const twin = allowed.rows.find((other) => other.id === row.id);
		// `target` names each run's own temp bundle, so it is the one field that
		// legitimately differs between the two.
		const { target: _, ...shape } = row;
		const { target: __, ...twinShape } = twin;
		assert.deepEqual(shape, twinShape, `${row.id} changed under the refusal`);
	}
});

test("a fat launcher with no arm64 slice is refused like a thin x86_64 one", () => {
	const { app, executable } = makeExecApp(MACH_O_CPUTYPE.ARM64);
	writeFat(executable, [MACH_O_CPUTYPE.X86_64]);
	const { run, calls } = recordingRunner();
	assert.equal(
		refusesLocalRosettaExec(executable, { hostArch: "arm64", env: {} }),
		true,
	);
	const rows = runChecks({
		appPath: app,
		dmgPath: null,
		run,
		profile: { present: false, entitlements: null },
		hostArch: "arm64",
		env: {},
	}).filter((row) => EXEC_CHECK_IDS.includes(row.id));
	assert.ok(rows.every((row) => row.output === ROSETTA_EXEC_REFUSAL));
	assert.ok(
		!calls.includes(executable),
		"the x86_64-only fat launcher was exec'd",
	);
	// A universal launcher carries arm64 and runs natively: not refused.
	writeFat(executable, [MACH_O_CPUTYPE.X86_64, MACH_O_CPUTYPE.ARM64]);
	assert.equal(
		refusesLocalRosettaExec(executable, { hostArch: "arm64", env: {} }),
		false,
	);
});

test("an x64 node on Apple silicon counts as an arm64 host", () => {
	const ask = (arch, platform, translated) =>
		hostArchitecture({
			arch,
			platform,
			readTranslated: () => {
				if (translated instanceof Error) throw translated;
				return translated;
			},
		});
	assert.equal(ask("x64", "darwin", true), "arm64");
	assert.equal(ask("x64", "darwin", false), "x64");
	assert.equal(ask("arm64", "darwin", new Error("never asked")), "arm64");
	assert.equal(ask("x64", "linux", new Error("never asked")), "x64");
});

test("verifyArtifactsParallel preserves canonical order and fails closed on worker error", async () => {
	const root = mkdtempSync(join(tmpdir(), "lo-verify-parallel-test-"));
	try {
		const dist = join(root, "dist");
		mkdirSync(join(dist, "mac-arm64", "Local Operator.app"), {
			recursive: true,
		});
		mkdirSync(join(dist, "mac", "Local Operator.app"), { recursive: true });
		writeFileSync(join(dist, "app-arm64.dmg"), "dmg-arm64");
		writeFileSync(join(dist, "app-x64.dmg"), "dmg-x64");
		writeFileSync(join(dist, "app-arm64-mac.zip"), "zip-arm64");
		writeFileSync(join(dist, "app-x64-mac.zip"), "zip-x64");

		// Fake worker script that sleeps longer for earlier items so out-of-order
		// completion proves canonical reassembly order.
		const fakeWorker = join(root, "fake-worker.mjs");
		writeFileSync(
			fakeWorker,
			`import { writeFileSync } from "node:fs";
import { basename } from "node:path";
const argv = process.argv.slice(2);
const kind = argv[argv.indexOf("--worker-kind") + 1];
const p = argv[argv.indexOf("--worker-path") + 1];
const out = argv[argv.indexOf("--json-out") + 1];
const delay = kind === "app" ? 60 : kind === "dmg" ? 30 : 5;
setTimeout(() => {
  if (process.env.FAKE_CRASH_KIND === kind) process.exit(2);
  writeFileSync(out, JSON.stringify({
    missing: false,
    logs: [\`log:\${kind}:\${basename(p)}\`],
    results: [{ id: \`chk-\${kind}-\${basename(p)}\`, passed: true, description: "ok", output: "" }],
  }));
}, delay);
`,
		);

		const logs = [];
		const res = await verifyArtifactsParallel({
			dist,
			jobs: 4,
			scriptPath: fakeWorker,
			log: (line) => logs.push(String(line)),
		});
		const itemIds = res.results
			.map((r) => r.id)
			.filter((id) => id.startsWith("chk-"));
		assert.equal(itemIds.length, 6);
		// Apps come first, then DMGs, then ZIPs — canonical order regardless of delay.
		assert.ok(itemIds[0].startsWith("chk-app-"));
		assert.ok(itemIds[1].startsWith("chk-app-"));
		assert.ok(itemIds[2].startsWith("chk-dmg-"));
		assert.ok(itemIds[3].startsWith("chk-dmg-"));
		assert.ok(itemIds[4].startsWith("chk-zip-"));
		assert.ok(itemIds[5].startsWith("chk-zip-"));

		// Fail closed when a worker crashes without writing output.
		process.env.FAKE_CRASH_KIND = "dmg";
		try {
			const crashed = await verifyArtifactsParallel({
				dist,
				jobs: 4,
				scriptPath: fakeWorker,
				log: () => {},
			});
			assert.equal(crashed.ok, false);
			assert.ok(
				crashed.results.some((r) => !r.passed && r.id === "worker-dmg"),
			);
		} finally {
			Reflect.deleteProperty(process.env, "FAKE_CRASH_KIND");
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("verifyArtifactsParallel fails closed on non-zero exit with output, invalid schemas, and drains >128KB stdout", async () => {
	const root = mkdtempSync(join(tmpdir(), "lo-verify-parallel-edge-"));
	try {
		const dist = join(root, "dist");
		mkdirSync(join(dist, "mac-arm64", "Local Operator.app"), {
			recursive: true,
		});
		writeFileSync(join(dist, "app-arm64.dmg"), "dmg-arm64");
		writeFileSync(join(dist, "app-arm64-mac.zip"), "zip-arm64");

		const edgeWorker = join(root, "edge-worker.mjs");
		writeFileSync(
			edgeWorker,
			`import { writeFileSync } from "node:fs";
import { basename } from "node:path";
const argv = process.argv.slice(2);
const kind = argv[argv.indexOf("--worker-kind") + 1];
const p = argv[argv.indexOf("--worker-path") + 1];
const out = argv[argv.indexOf("--json-out") + 1];
const mode = process.env.EDGE_MODE || "";
const okPayload = {
  missing: false,
  logs: [\`log:\${kind}:\${basename(p)}\`],
  results: [{ id: \`chk-\${kind}-\${basename(p)}\`, passed: true, description: "ok", output: "" }],
};
if (mode === "loud-stdout") {
  process.stdout.write("x".repeat(200 * 1024));
  writeFileSync(out, JSON.stringify(okPayload));
  process.exit(0);
}
if (kind === "dmg" && mode === "write-then-exit-2") {
  writeFileSync(out, JSON.stringify(okPayload));
  process.exit(2);
}
if (kind === "dmg" && mode.startsWith("schema:")) {
  writeFileSync(out, mode.slice("schema:".length));
  process.exit(0);
}
writeFileSync(out, JSON.stringify(okPayload));
`,
		);

		// 1. Verbose >128KB worker stdout must be drained without deadlocking.
		process.env.EDGE_MODE = "loud-stdout";
		try {
			const loud = await verifyArtifactsParallel({
				dist,
				jobs: 3,
				scriptPath: edgeWorker,
				log: () => {},
			});
			const itemIds = loud.results
				.map((r) => r.id)
				.filter((id) => id.startsWith("chk-"));
			assert.equal(itemIds.length, 3);
		} finally {
			Reflect.deleteProperty(process.env, "EDGE_MODE");
		}

		// 2. Writing a green jsonOut and then exiting non-zero MUST fail closed.
		process.env.EDGE_MODE = "write-then-exit-2";
		try {
			const badExit = await verifyArtifactsParallel({
				dist,
				jobs: 3,
				scriptPath: edgeWorker,
				log: () => {},
			});
			assert.equal(badExit.ok, false);
			assert.ok(
				badExit.results.some(
					(r) =>
						!r.passed && r.id === "worker-dmg" && r.output.includes("exited 2"),
				),
			);
		} finally {
			Reflect.deleteProperty(process.env, "EDGE_MODE");
		}

		// 3. Malformed / empty / null JSON payloads on exit 0 MUST fail closed.
		for (const payload of [
			"null",
			"{}",
			JSON.stringify({ missing: false, logs: [], results: [] }),
			JSON.stringify({
				missing: false,
				logs: [],
				results: [{ id: "x", passed: "yes", description: "bad" }],
			}),
		]) {
			process.env.EDGE_MODE = `schema:${payload}`;
			try {
				const badSchema = await verifyArtifactsParallel({
					dist,
					jobs: 3,
					scriptPath: edgeWorker,
					log: () => {},
				});
				assert.equal(badSchema.ok, false, `expected failure for ${payload}`);
				assert.ok(
					badSchema.results.some(
						(r) =>
							!r.passed &&
							r.id === "worker-dmg" &&
							r.output.includes("invalid worker output"),
					),
					`expected schema error for ${payload}`,
				);
			} finally {
				Reflect.deleteProperty(process.env, "EDGE_MODE");
			}
		}

		// 4. Partial --worker-* CLI invocation fails loudly instead of falling through.
		const partial = spawnSync(
			process.execPath,
			[
				join(import.meta.dirname, "verify-macos-artifacts.mjs"),
				"--worker-kind",
				"dmg",
			],
			{ encoding: "utf8" },
		);
		assert.equal(partial.status, 2);
		assert.match(partial.stderr, /must all be provided together/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("itemRequiresTranslation classifies Mach-O apps, directory fallbacks, and container filenames", () => {
	const root = tempDir("lo-verify-item-translation-");

	// 1. `.app` bundles with real Mach-O launcher headers: Mach-O truth wins.
	const x64App = join(root, "dist", "mac", "Local Operator.app");
	writeThin(
		join(x64App, "Contents", "MacOS", "Local Operator"),
		MACH_O_CPUTYPE.X86_64,
	);
	assert.equal(
		itemRequiresTranslation(
			{ kind: "app", path: x64App },
			{ hostArch: "arm64" },
		),
		true,
	);
	assert.equal(
		itemRequiresTranslation({ kind: "app", path: x64App }, { hostArch: "x64" }),
		false,
	);

	const arm64App = join(root, "dist", "mac-arm64", "Local Operator.app");
	writeThin(
		join(arm64App, "Contents", "MacOS", "Local Operator"),
		MACH_O_CPUTYPE.ARM64,
	);
	assert.equal(
		itemRequiresTranslation(
			{ kind: "app", path: arm64App },
			{ hostArch: "arm64" },
		),
		false,
	);
	assert.equal(
		itemRequiresTranslation(
			{ kind: "app", path: arm64App },
			{ hostArch: "x64" },
		),
		false,
	);

	// Fat universal carries an arm64 slice -> native on arm64.
	const fatUniversalApp = join(
		root,
		"dist",
		"mac-universal",
		"Local Operator.app",
	);
	writeFat(join(fatUniversalApp, "Contents", "MacOS", "Local Operator"), [
		MACH_O_CPUTYPE.ARM64,
		MACH_O_CPUTYPE.X86_64,
	]);
	assert.equal(
		itemRequiresTranslation(
			{ kind: "app", path: fatUniversalApp },
			{ hostArch: "arm64" },
		),
		false,
	);
	assert.equal(
		itemRequiresTranslation(
			{ kind: "app", path: fatUniversalApp },
			{ hostArch: "x64" },
		),
		false,
	);

	// Fat header with only an x86_64 slice still requires Rosetta on arm64.
	const fatX64OnlyApp = join(root, "dist", "mac-arm64", "FatX64Only.app");
	writeFat(join(fatX64OnlyApp, "Contents", "MacOS", "FatX64Only"), [
		MACH_O_CPUTYPE.X86_64,
	]);
	assert.equal(
		itemRequiresTranslation(
			{ kind: "app", path: fatX64OnlyApp },
			{ hostArch: "arm64" },
		),
		true,
	);
	assert.equal(
		itemRequiresTranslation(
			{ kind: "app", path: fatX64OnlyApp },
			{ hostArch: "x64" },
		),
		false,
	);

	// Mach-O header overrides misleading parent directory name in both directions.
	const misnamedX64InArmDir = join(root, "override", "mac-arm64", "Wrong.app");
	writeThin(
		join(misnamedX64InArmDir, "Contents", "MacOS", "Wrong"),
		MACH_O_CPUTYPE.X86_64,
	);
	assert.equal(
		itemRequiresTranslation(
			{ kind: "app", path: misnamedX64InArmDir },
			{ hostArch: "arm64" },
		),
		true,
	);
	const misnamedArmInMacDir = join(root, "override", "mac", "Native.app");
	writeThin(
		join(misnamedArmInMacDir, "Contents", "MacOS", "Native"),
		MACH_O_CPUTYPE.ARM64,
	);
	assert.equal(
		itemRequiresTranslation(
			{ kind: "app", path: misnamedArmInMacDir },
			{ hostArch: "arm64" },
		),
		false,
	);

	// Unreadable/truncated Mach-O falls back to parent directory name.
	const truncatedArmApp = join(
		root,
		"trunc",
		"mac-arm64",
		"Local Operator.app",
	);
	writeTruncated(join(truncatedArmApp, "Contents", "MacOS", "Local Operator"));
	assert.equal(
		itemRequiresTranslation(
			{ kind: "app", path: truncatedArmApp },
			{ hostArch: "arm64" },
		),
		false,
	);
	const truncatedX64App = join(root, "trunc", "mac", "Local Operator.app");
	writeTruncated(join(truncatedX64App, "Contents", "MacOS", "Local Operator"));
	assert.equal(
		itemRequiresTranslation(
			{ kind: "app", path: truncatedX64App },
			{ hostArch: "arm64" },
		),
		true,
	);

	// 2. `.app` fallback when no launcher binary exists.
	const appFallbacks = [
		[join(root, "empty", "mac-arm64", "Local Operator.app"), false],
		[join(root, "empty", "mac", "Local Operator.app"), true],
		[join(root, "empty", "mac-x64", "Local Operator.app"), true],
		[join(root, "empty", "custom-dir", "Local Operator.app"), true],
	];
	for (const [appPath, expectedOnArm64] of appFallbacks) {
		assert.equal(
			itemRequiresTranslation(
				{ kind: "app", path: appPath },
				{ hostArch: "arm64" },
			),
			expectedOnArm64,
			`arm64 fallback for ${appPath}`,
		);
		assert.equal(
			itemRequiresTranslation(
				{ kind: "app", path: appPath },
				{ hostArch: "x64" },
			),
			false,
			`x64 host for ${appPath}`,
		);
	}

	// 3. `.dmg` and `.zip` container filenames (including -<arch>-mac.zip & unlabelled fail-safe).
	const containers = [
		["dmg", "dist/local-operator-ui-0.73.2-arm64.dmg", false],
		["dmg", "dist/local-operator-ui-0.73.2-x64.dmg", true],
		["zip", "dist/local-operator-ui-0.73.2-arm64.zip", false],
		["zip", "dist/local-operator-ui-0.73.2-x64.zip", true],
		["zip", "dist/local-operator-ui-0.73.2-arm64-mac.zip", false],
		["zip", "dist/local-operator-ui-0.73.2-x64-mac.zip", true],
		["dmg", "dist/local-operator-ui-0.73.2.dmg", true],
		["zip", "dist/local-operator-ui-0.73.2.zip", true],
	];
	for (const [kind, path, expectedOnArm64] of containers) {
		assert.equal(
			itemRequiresTranslation({ kind, path }, { hostArch: "arm64" }),
			expectedOnArm64,
			`arm64 container ${path}`,
		);
		assert.equal(
			itemRequiresTranslation({ kind, path }, { hostArch: "x64" }),
			false,
			`x64 host container ${path}`,
		);
	}

	// 4. Unknown kinds and malformed items fail safe on arm64, false on x64.
	assert.equal(
		itemRequiresTranslation(
			{ kind: "pkg", path: "dist/app-arm64.pkg" },
			{ hostArch: "arm64" },
		),
		true,
	);
	assert.equal(
		itemRequiresTranslation(
			{ kind: "pkg", path: "dist/app-arm64.pkg" },
			{ hostArch: "x64" },
		),
		false,
	);
	assert.equal(itemRequiresTranslation(null, { hostArch: "arm64" }), true);
	assert.equal(itemRequiresTranslation(null, { hostArch: "x64" }), false);
});

/**
 * Create a 6-artifact dual-arch `dist/` fixture (2 apps with real Mach-O
 * launchers, 2 DMGs, 2 ZIPs) and a deterministic tracing child worker.
 *
 * The worker never executes any `.app` binary — it only logs start/end events
 * to a trace file, holds for `SCHED_HOLD_MS`, and emits synthetic JSON results.
 */
function setupDualArchSchedulingFixture(root) {
	const dist = join(root, "dist");
	const x64App = join(dist, "mac", "Local Operator.app");
	const arm64App = join(dist, "mac-arm64", "Local Operator.app");
	writeThin(
		join(x64App, "Contents", "MacOS", "Local Operator"),
		MACH_O_CPUTYPE.X86_64,
	);
	writeThin(
		join(arm64App, "Contents", "MacOS", "Local Operator"),
		MACH_O_CPUTYPE.ARM64,
	);
	writeFileSync(join(dist, "local-operator-ui-0.73.2-arm64.dmg"), "dmg-arm64");
	writeFileSync(join(dist, "local-operator-ui-0.73.2-x64.dmg"), "dmg-x64");
	writeFileSync(join(dist, "local-operator-ui-0.73.2-arm64.zip"), "zip-arm64");
	writeFileSync(join(dist, "local-operator-ui-0.73.2-x64.zip"), "zip-x64");

	const workerScript = join(root, "trace-worker.mjs");
	writeFileSync(
		workerScript,
		`import { appendFileSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
const argv = process.argv.slice(2);
const kind = argv[argv.indexOf("--worker-kind") + 1];
const p = argv[argv.indexOf("--worker-path") + 1];
const out = argv[argv.indexOf("--json-out") + 1];
const traceFile = process.env.SCHED_TRACE_FILE;
const holdMs = Number(process.env.SCHED_HOLD_MS || "180");
const isX64 = kind === "app"
  ? basename(dirname(p)) === "mac"
  : basename(p).includes("-x64.");
const label = \`\${kind}:\${basename(dirname(p))}/\${basename(p)}\`;
appendFileSync(traceFile, JSON.stringify({ event: "start", kind, path: p, isX64, ts: Date.now() }) + "\\n");
setTimeout(() => {
  appendFileSync(traceFile, JSON.stringify({ event: "end", kind, path: p, isX64, ts: Date.now() }) + "\\n");
  if (process.env.SCHED_CRASH_PATH === p) {
    process.exit(2);
  }
  writeFileSync(out, JSON.stringify({
    missing: false,
    logs: [\`log:\${label}\`],
    results: [{ id: \`chk:\${label}\`, passed: true, description: "ok", output: "" }],
  }));
}, holdMs);
`,
	);

	return { dist, x64App, arm64App, workerScript };
}

/** Replay a worker start/end trace file into concurrency metrics. */
function analyzeSchedulingTrace(traceFile) {
	const events = readFileSync(traceFile, "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
	let activeTotal = 0;
	let activeX64 = 0;
	let activeArm64 = 0;
	let maxActiveTotal = 0;
	let maxActiveX64 = 0;
	let maxActiveArm64 = 0;
	let startedX64 = 0;
	let startedArm64 = 0;
	let firstX64StartIndex = -1;
	let firstEndIndex = -1;

	events.forEach((ev, index) => {
		if (ev.event === "start") {
			activeTotal += 1;
			if (ev.isX64) {
				activeX64 += 1;
				startedX64 += 1;
				if (firstX64StartIndex === -1) firstX64StartIndex = index;
			} else {
				activeArm64 += 1;
				startedArm64 += 1;
			}
			maxActiveTotal = Math.max(maxActiveTotal, activeTotal);
			maxActiveX64 = Math.max(maxActiveX64, activeX64);
			maxActiveArm64 = Math.max(maxActiveArm64, activeArm64);
		} else if (ev.event === "end") {
			if (firstEndIndex === -1) firstEndIndex = index;
			activeTotal -= 1;
			if (ev.isX64) activeX64 -= 1;
			else activeArm64 -= 1;
		}
	});

	assert.equal(activeTotal, 0, "every started worker must record an end event");
	return {
		maxActiveTotal,
		maxActiveX64,
		maxActiveArm64,
		startedX64,
		startedArm64,
		startedTotal: startedX64 + startedArm64,
		firstX64StartIndex,
		firstEndIndex,
	};
}

test("verifyArtifactsParallel serializes translated x64 workers on arm64 while keeping native workers concurrent", async () => {
	const root = tempDir("lo-verify-sched-arm64-");
	const { dist, workerScript } = setupDualArchSchedulingFixture(root);
	const traceFile = join(root, "trace.jsonl");
	writeFileSync(traceFile, "");

	const discovered = discoverArtifacts(dist);
	const canonicalItems = [
		...discovered.apps.map((path) => ({ kind: "app", path })),
		...discovered.dmgs.map((path) => ({ kind: "dmg", path })),
		...discovered.zips.map((path) => ({ kind: "zip", path })),
	];
	const expectedLogs = canonicalItems.map(
		({ kind, path }) =>
			`log:${kind}:${basename(dirname(path))}/${basename(path)}`,
	);
	const expectedIds = canonicalItems.map(
		({ kind, path }) =>
			`chk:${kind}:${basename(dirname(path))}/${basename(path)}`,
	);

	process.env.SCHED_TRACE_FILE = traceFile;
	process.env.SCHED_HOLD_MS = "180";
	try {
		const logs = [];
		const res = await verifyArtifactsParallel({
			dist,
			jobs: 4,
			hostArch: "arm64",
			scriptPath: workerScript,
			log: (line) => logs.push(String(line)),
		});

		const stats = analyzeSchedulingTrace(traceFile);
		assert.equal(stats.startedTotal, 6);
		assert.equal(stats.startedX64, 3);
		assert.equal(stats.startedArm64, 3);
		assert.equal(
			stats.maxActiveX64,
			1,
			"at most one Rosetta-translated x64 worker may run at a time on arm64",
		);
		assert.ok(
			stats.maxActiveArm64 >= 2,
			`expected native arm64 workers to overlap (got maxActiveArm64=${stats.maxActiveArm64})`,
		);
		assert.ok(
			stats.maxActiveTotal >= 3 && stats.maxActiveTotal <= 4,
			`expected 3..4 active workers (got maxActiveTotal=${stats.maxActiveTotal})`,
		);
		assert.ok(
			stats.firstX64StartIndex >= 0 &&
				stats.firstX64StartIndex < stats.firstEndIndex,
			"first translated x64 worker must start at t=0 alongside native workers",
		);

		const emittedLogs = logs.filter((line) => line.startsWith("log:"));
		assert.deepEqual(emittedLogs, expectedLogs);
		const emittedIds = res.results
			.map((r) => r.id)
			.filter((id) => id.startsWith("chk:"));
		assert.deepEqual(emittedIds, expectedIds);
	} finally {
		Reflect.deleteProperty(process.env, "SCHED_TRACE_FILE");
		Reflect.deleteProperty(process.env, "SCHED_HOLD_MS");
	}
});

test("verifyArtifactsParallel continues serializing remaining translated workers after a translated worker crashes", async () => {
	const root = tempDir("lo-verify-sched-crash-");
	const { dist, x64App, workerScript } = setupDualArchSchedulingFixture(root);
	const traceFile = join(root, "trace-crash.jsonl");
	writeFileSync(traceFile, "");

	process.env.SCHED_TRACE_FILE = traceFile;
	process.env.SCHED_HOLD_MS = "120";
	process.env.SCHED_CRASH_PATH = x64App;
	try {
		const res = await verifyArtifactsParallel({
			dist,
			jobs: 4,
			hostArch: "arm64",
			scriptPath: workerScript,
			log: () => {},
		});

		assert.equal(res.ok, false);
		assert.ok(
			res.results.some(
				(r) =>
					!r.passed && r.id === "worker-app" && r.output.includes("exited 2"),
			),
		);

		const stats = analyzeSchedulingTrace(traceFile);
		assert.equal(
			stats.startedX64,
			3,
			"remaining translated workers must still execute without deadlock",
		);
		assert.equal(stats.startedTotal, 6);
		assert.equal(
			stats.maxActiveX64,
			1,
			"remaining translated workers must remain strictly serialized after crash",
		);
	} finally {
		Reflect.deleteProperty(process.env, "SCHED_TRACE_FILE");
		Reflect.deleteProperty(process.env, "SCHED_HOLD_MS");
		Reflect.deleteProperty(process.env, "SCHED_CRASH_PATH");
	}
});

test("verifyArtifactsParallel runs x64 workers concurrently on an x64 host", async () => {
	const root = tempDir("lo-verify-sched-x64-");
	const { dist, workerScript } = setupDualArchSchedulingFixture(root);
	const traceFile = join(root, "trace-x64.jsonl");
	writeFileSync(traceFile, "");

	process.env.SCHED_TRACE_FILE = traceFile;
	process.env.SCHED_HOLD_MS = "180";
	try {
		await verifyArtifactsParallel({
			dist,
			jobs: 4,
			hostArch: "x64",
			scriptPath: workerScript,
			log: () => {},
		});

		const stats = analyzeSchedulingTrace(traceFile);
		assert.equal(stats.startedTotal, 6);
		assert.equal(stats.startedX64, 3);
		assert.ok(
			stats.maxActiveX64 >= 2,
			`expected x64 workers to overlap on an x64 host (got maxActiveX64=${stats.maxActiveX64})`,
		);
		assert.ok(
			stats.maxActiveTotal <= 4,
			`expected maxActiveTotal <= 4 (got ${stats.maxActiveTotal})`,
		);
	} finally {
		Reflect.deleteProperty(process.env, "SCHED_TRACE_FILE");
		Reflect.deleteProperty(process.env, "SCHED_HOLD_MS");
	}
});

test("verifyArtifactsParallel supports --only-zip, --only-dmg, and --skip-unpacked-app without losing container coverage", async () => {
	const root = tempDir("lo-verify-modes-");
	const { dist, workerScript } = setupDualArchSchedulingFixture(root);

	// --only-zip runs ONLY zip workers (2 zips: arm64 + x64) and defers metadata checks.
	const zipTrace = join(root, "trace-zip.jsonl");
	writeFileSync(zipTrace, "");
	process.env.SCHED_TRACE_FILE = zipTrace;
	process.env.SCHED_HOLD_MS = "10";
	try {
		const zipRes = await verifyArtifactsParallel({
			dist,
			jobs: 4,
			onlyZip: true,
			hostArch: "arm64",
			scriptPath: workerScript,
			log: () => {},
		});
		assert.equal(zipRes.ok, true);
		const zipEvents = readFileSync(zipTrace, "utf8")
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((l) => JSON.parse(l))
			.filter((e) => e.event === "start");
		assert.equal(zipEvents.length, 2);
		assert.ok(zipEvents.every((e) => e.kind === "zip"));
	} finally {
		Reflect.deleteProperty(process.env, "SCHED_TRACE_FILE");
		Reflect.deleteProperty(process.env, "SCHED_HOLD_MS");
	}

	// --only-dmg runs ONLY dmg workers (2 dmgs: arm64 + x64) and runs metadata checks.
	const dmgTrace = join(root, "trace-dmg.jsonl");
	writeFileSync(dmgTrace, "");
	process.env.SCHED_TRACE_FILE = dmgTrace;
	process.env.SCHED_HOLD_MS = "10";
	try {
		const dmgRes = await verifyArtifactsParallel({
			dist,
			jobs: 4,
			onlyDmg: true,
			hostArch: "arm64",
			scriptPath: workerScript,
			log: () => {},
		});
		const dmgEvents = readFileSync(dmgTrace, "utf8")
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((l) => JSON.parse(l))
			.filter((e) => e.event === "start");
		assert.equal(dmgEvents.length, 2);
		assert.ok(dmgEvents.every((e) => e.kind === "dmg"));
		assert.ok(
			dmgRes.results.some((r) => r.id === "final-artifact-metadata"),
			"--only-dmg must still run finalMetadataChecks over dmg + zip",
		);
	} finally {
		Reflect.deleteProperty(process.env, "SCHED_TRACE_FILE");
		Reflect.deleteProperty(process.env, "SCHED_HOLD_MS");
	}

	// --skip-unpacked-app skips intermediate unpacked .app when both .dmg and .zip exist.
	const skipTrace = join(root, "trace-skip.jsonl");
	writeFileSync(skipTrace, "");
	process.env.SCHED_TRACE_FILE = skipTrace;
	process.env.SCHED_HOLD_MS = "10";
	try {
		await verifyArtifactsParallel({
			dist,
			jobs: 4,
			skipUnpackedApp: true,
			hostArch: "arm64",
			scriptPath: workerScript,
			log: () => {},
		});
		const skipEvents = readFileSync(skipTrace, "utf8")
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((l) => JSON.parse(l))
			.filter((e) => e.event === "start");
		assert.equal(skipEvents.length, 4);
		assert.ok(skipEvents.every((e) => e.kind !== "app"));
	} finally {
		Reflect.deleteProperty(process.env, "SCHED_TRACE_FILE");
		Reflect.deleteProperty(process.env, "SCHED_HOLD_MS");
	}

	// Mutual exclusion fails closed.
	const conflict = await verifyArtifactsParallel({
		dist,
		jobs: 4,
		onlyZip: true,
		onlyDmg: true,
		log: () => {},
	});
	assert.equal(conflict.ok, false);
});
