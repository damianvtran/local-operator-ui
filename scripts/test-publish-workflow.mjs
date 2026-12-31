#!/usr/bin/env node
/**
 * Test the actual YAML graph, inline shell gates and pnpm argument forwarding.
 * Packaging/signing are not executed here. Existing builder dependencies supply
 * the YAML and CLI parsers; no second parser or dependency install is needed.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const builderRequire = createRequire(
	require.resolve("electron-builder/package.json"),
);
const appRequire = createRequire(builderRequire.resolve("app-builder-lib"));
const { load } = appRequire("js-yaml");
const builder = require("electron-builder/out/builder");
const workflow = load(
	readFileSync(
		new URL("../.github/workflows/publish.yml", import.meta.url),
		"utf8",
	),
);
const pkg = JSON.parse(
	readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);
const jobs = workflow.jobs;
const steps = (job) => jobs[job].steps;
const step = (job, name) => steps(job).find((s) => s.name === name);

/**
 * The macOS build steps, which are ONE PER ARCHITECTURE.
 *
 * They were a single "Build macOS app" until the v0.30.10 x64 brick: `pnpm run
 * build` emits V8 bytecode, V8 accepts cached data only from its own
 * architecture, and one pass feeding an `electron-builder` that packaged arm64
 * AND x64 put the arm64 runner's bytecode inside the x64 DMG (the shipped
 * `.jsc` was byte-identical in both). Every launch died with
 * `cachedDataRejected`. Each architecture now builds in its own pass.
 *
 * Every invariant these tests assert — signing forced, no NOTARIZE/CSC_LINK in
 * the step env, the rendered entitlements and the profile on the MAIN
 * executable only (never `entitlementsInherit`) — has
 * to hold for EACH pass, so the helper returns all of them and the assertions
 * iterate. A test that kept naming one step would silently stop covering the
 * other one the day a third arch is added.
 */
const MAC_BUILD_JOBS = ["build-macos-arm64", "build-macos-x64"];
const macBuildSteps = () =>
	MAC_BUILD_JOBS.flatMap((job) =>
		steps(job).filter((s) => /^Build macOS app\b/.test(s.name ?? "")),
	);
const needsOf = (job) => [].concat(jobs[job].needs || []);
function condition(expression, context) {
	if (!expression) return true;
	const code = expression
		.replace(/^\$\{\{\s*|\s*\}\}$/g, "")
		.replace(/needs\.([\w-]+)\.result/g, 'needs["$1"].result');
	// Expressions come only from the checked-in workflow, not user input. Status
	// functions are deliberately unsupported: they can bypass GitHub's skip gate.
	return Boolean(
		Function(
			...Object.keys(context),
			`return (${code})`,
		)(...Object.values(context)),
	);
}
function graph(event, prerelease = false, forced = {}) {
	const result = {};
	for (const job of Object.keys(jobs)) {
		const needs = Object.fromEntries(
			needsOf(job).map((n) => [n, { result: result[n] }]),
		);
		const success = Object.values(needs).every((n) => n.result === "success");
		const eligible =
			success &&
			condition(jobs[job].if, {
				needs,
				github: { event_name: event, event: { release: { prerelease } } },
			});
		result[job] = eligible ? forced[job] || "success" : "skipped";
	}
	return result;
}
function sandbox(fn) {
	const dir = mkdtempSync(join(tmpdir(), "publish-contract-"));
	try {
		return fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
const cleanEnv = {
	PATH: process.env.PATH,
	HOME: process.env.HOME,
	NODE_PATH: process.env.NODE_PATH || "",
};
function shell(script, env, cwd) {
	return spawnSync(
		"bash",
		["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", script],
		{ encoding: "utf8", cwd, env: { ...cleanEnv, ...env } },
	);
}

// The trigger set itself is asserted, not inferred from the matrix below. The
// matrix walks the events it is TOLD about, so a trigger silently disappearing
// from `on:` (or being added back) would shrink this list and every case in it
// would still pass - a release path nothing covers, reported as green.
test("the only way in is a published Release, or a repair dispatch", () => {
	// Two, and only two. `release: published` is the release path, and it works
	// because a PERSON creates the Release: GitHub's anti-recursion rule means a
	// Release published by `GITHUB_TOKEN` starts no run at all, which is why the
	// tag and the Release are cut by hand (`gh release create`, see
	// `.github/RELEASE_TEMPLATE.md`) rather than by a workflow. `workflow_dispatch`
	// is the repair path, which attaches assets and never promotes.
	assert.deepEqual(Object.keys(workflow.on).sort(), [
		"release",
		"workflow_dispatch",
	]);
});

// Every trigger above is simulated here as well: a trigger whose jobs the graph
// tests below do not cover is a trigger whose job wiring nothing checks. There is
// no `repository_dispatch` case because there is no longer such a trigger - the
// automated release that produced one is deleted, and a person's Release reaches
// this workflow through the `release` event directly.
for (const [event, prerelease] of [
	["workflow_dispatch", false],
	["release", false],
	["release", true],
]) {
	test(`${event} prerelease=${prerelease}: every required job reaches upload`, () => {
		const result = graph(event, prerelease);
		assert.ok(
			Object.values(result).every((r) => r === "success"),
			JSON.stringify(result),
		);
		console.log(
			`REACHABLE ${event} prerelease=${prerelease}: ${Object.keys(result).join(" -> ")}`,
		);
	});
	for (const failed of [
		"validate-release",
		"build-renderer",
		"npm-publish",
		"build-macos-arm64",
		"build-macos-x64",
		"build-windows",
		"build-linux",
	]) {
		for (const status of ["failure", "cancelled", "skipped"]) {
			test(`${event} prerelease=${prerelease}: ${failed} ${status} blocks upload`, () => {
				assert.equal(
					graph(event, prerelease, { [failed]: status })["finalize-release"],
					"skipped",
				);
			});
		}
	}
}
test("upload requires all platform jobs and npm-publish; no status-function bypass", () => {
	assert.deepEqual(needsOf("finalize-release").sort(), [
		"build-linux",
		"build-macos-arm64",
		"build-macos-x64",
		"build-windows",
		"npm-publish",
		"validate-release",
	]);
	for (const job of Object.values(jobs))
		assert.doesNotMatch(job.if || "", /always\(|failure\(|cancelled\(/);
});
// The pre-release window opens inside `validate-release` (before any publish
// or platform build starts) and closes inside `finalize-release` (only after
// all platform artifacts are attached).
const windowSteps = [
	[
		"validate-release",
		"Hold the release as a pre-release while it is built",
		"open",
		{
			RELEASE_TAG: "${{ steps.validate.outputs.release_tag }}",
			EXPECTED_SOURCE_SHA: "${{ steps.validate.outputs.source_sha }}",
			EXPECTED_RELEASE_ID: "${{ steps.validate.outputs.release_id }}",
			IS_MANUAL_DISPATCH: "${{ github.event_name == 'workflow_dispatch' }}",
		},
	],
	[
		"finalize-release",
		"Promote the release once its assets are attached",
		"finalize",
		{
			RELEASE_TAG: "${{ needs.validate-release.outputs.release_tag }}",
			EXPECTED_SOURCE_SHA: "${{ needs.validate-release.outputs.source_sha }}",
			EXPECTED_RELEASE_ID: "${{ needs.validate-release.outputs.release_id }}",
			IS_MANUAL_DISPATCH: "${{ github.event_name == 'workflow_dispatch' }}",
		},
	],
];
function localImports(file, seen = new Set()) {
	// The sparse checkout lists modules by hand, so a module the script imports --
	// directly, or through another module that it imports -- but the checkout omits
	// fails the job at runtime, after the release is already published. Derive the
	// whole transitive set from the script instead of trusting the handwritten list.
	if (seen.has(file)) return [];
	seen.add(file);
	const found = [
		...readFileSync(new URL(`../${file}`, import.meta.url), "utf8").matchAll(
			/from "\.\/([\w.-]+)"/g,
		),
	].map((match) => `scripts/${match[1]}`);
	return [...found, ...found.flatMap((module) => localImports(module, seen))];
}
test("the checkout guard walks imports transitively, not just the direct ones", () => {
	// validate-release.mjs is imported by upload-release.mjs rather than by the
	// window script itself: a direct-import-only walk would leave it out of the
	// sparse checkout and fail the job only after the release was published.
	assert.ok(
		localImports("scripts/release-state.mjs").includes(
			"scripts/validate-release.mjs",
		),
	);
});

test("every scripts checkout in this workflow carries the whole import closure", () => {
	// One rule for every checkout in the file, rather than a closure test per job.
	// The two window jobs are asserted one by one below; this covers the validate
	// job and the attach job as well, and it is the general form of a defect that is
	// not hypothetical: when all the release scripts moved their entry-point
	// comparison into `scripts/entry-point.mjs`, EVERY handwritten list that names
	// one of them became incomplete at once, in a file none of those scripts lives
	// in, and would have failed at IMPORT time on a runner rather than here.
	let checkouts = 0;
	for (const job of Object.keys(jobs)) {
		for (const s of steps(job)) {
			const listed = s.with?.["sparse-checkout"];
			if (typeof listed !== "string") continue;
			const scripts = [
				...listed.matchAll(/^\s*(scripts\/[\w.-]+\.mjs)\s*$/gm),
			].map((match) => match[1]);
			if (scripts.length === 0) continue;
			checkouts += 1;
			for (const module of scripts.flatMap((file) => localImports(file)))
				assert.match(
					listed,
					new RegExp(`^\\s*${module.replace(/\./g, "\\.")}\\s*$`, "m"),
					`${module} missing from ${job}'s checkout`,
				);
		}
	}
	assert.ok(
		checkouts >= 2,
		`only ${checkouts} scripts checkouts found in publish.yml`,
	);
});
for (const [job, stepName, mode, pins] of windowSteps) {
	test(`${job} runs ${mode} with both pins and its imports checked out`, () => {
		const run = step(job, stepName);
		assert.equal(run.run, `node workflow/scripts/release-state.mjs ${mode}`);
		assert.deepEqual(run.env, {
			...pins,
			GH_TOKEN: "${{ secrets.GITHUB_TOKEN }}",
		});
		const checkout = step(job, "Checkout workflow scripts");
		assert.equal(checkout.with.ref, "${{ github.workflow_sha }}");
		assert.equal(checkout.with.path, "workflow");
		for (const module of localImports("scripts/release-state.mjs"))
			assert.match(
				checkout.with["sparse-checkout"],
				new RegExp(`^\\s*${module.replace(/\./g, "\\.")}\\s*$`, "m"),
				`${module} missing from ${job}'s checkout`,
			);
		// Both mutations need workflow-level contents: write.
		assert.ok(!("permissions" in jobs[job]));
	});
}
for (const [label, forced] of [
	["cannot be validated/held/preflighted", { "validate-release": "failure" }],
]) {
	test(`a release that ${label} stops every build and the npm publish`, () => {
		const result = graph("release", false, forced);
		for (const job of [
			"build-renderer",
			"npm-publish",
			"build-macos-arm64",
			"build-macos-x64",
			"build-windows",
			"build-linux",
			"finalize-release",
		])
			assert.equal(result[job], "skipped", job);
	});
}
test("the window opens before every build and closes only after attach", () => {
	const validateStepNames = steps("validate-release").map((s) => s.name);
	assert.ok(
		validateStepNames.indexOf("Validate release target") <
			validateStepNames.indexOf(
				"Hold the release as a pre-release while it is built",
			),
	);
	assert.ok(
		validateStepNames.indexOf(
			"Hold the release as a pre-release while it is built",
		) < validateStepNames.indexOf("Check required secrets"),
	);
	for (const job of [
		"build-renderer",
		"npm-publish",
		"build-macos-arm64",
		"build-macos-x64",
		"build-windows",
		"build-linux",
	]) {
		assert.ok(needsOf(job).includes("validate-release"), job);
		assert.match(
			jobs[job].if,
			/needs\.validate-release\.result == 'success'/,
			job,
		);
	}
	assert.deepEqual(needsOf("finalize-release").sort(), [
		"build-linux",
		"build-macos-arm64",
		"build-macos-x64",
		"build-windows",
		"npm-publish",
		"validate-release",
	]);
	const finalizeStepNames = steps("finalize-release").map((s) => s.name);
	assert.ok(
		finalizeStepNames.indexOf(
			"Merge macOS update feeds and assemble macos-artifacts",
		) <
			finalizeStepNames.indexOf(
				"Revalidate and attach artifacts to existing release",
			),
	);
	assert.ok(
		finalizeStepNames.indexOf(
			"Revalidate and attach artifacts to existing release",
		) <
			finalizeStepNames.indexOf(
				"Promote the release once its assets are attached",
			),
	);
	// `finalize-release` downloads ONLY `*-artifacts`, never the intermediate
	// `release-renderer-*` artifact built by `build-renderer`.
	assert.equal(
		step("finalize-release", "Download all platform artifacts").with.pattern,
		"*-artifacts",
	);
});
test("window scoping is the event variable, never a job that a repair skips", () => {
	const dispatch = graph("workflow_dispatch", false);
	for (const [job] of windowSteps) {
		assert.doesNotMatch(jobs[job].if || "", /event_name/);
		assert.equal(dispatch[job], "success", job);
	}
	for (const event of ["release", "workflow_dispatch"])
		assert.equal(
			graph(event, event === "release")["finalize-release"],
			"success",
		);
	assert.equal(graph("workflow_dispatch", false)["npm-publish"], "success");
});
test("shared renderer is built once on Ubuntu and reused in parallel by npm-publish and all platform builds with MAIN_ONLY", () => {
	assert.equal(
		step("build-renderer", "Upload OS-independent renderer bundle").with.name,
		"release-renderer-${{ needs.validate-release.outputs.source_sha }}",
	);
	for (const job of [
		"npm-publish",
		"build-macos-arm64",
		"build-macos-x64",
		"build-windows",
		"build-linux",
	]) {
		assert.ok(needsOf(job).includes("build-renderer"), job);
		const dl = step(job, "Download shared Linux renderer bundle");
		assert.ok(dl, `${job} must download shared Linux renderer bundle`);
		assert.equal(dl.with.path, "out/renderer");
	}
	assert.equal(
		step("npm-publish", "Build plain-JS main and preload").env
			.LOCAL_OPERATOR_UI_MAIN_ONLY,
		"true",
	);
	for (const mac of macBuildSteps()) {
		assert.equal(mac.env.LOCAL_OPERATOR_UI_MAIN_ONLY, "true", mac.name);
	}
	assert.equal(
		step("build-windows", "Build Windows app").env.LOCAL_OPERATOR_UI_MAIN_ONLY,
		"true",
	);
	assert.equal(
		step("build-linux", "Build Linux app").env.LOCAL_OPERATOR_UI_MAIN_ONLY,
		"true",
	);
	// Broken signed-update auto-dispatch stays paused until INCUP_UPDATE_CONTROL is resolved.
	assert.equal(jobs["dispatch-signed-verification"], undefined);
});
test("a failed promotion is terminal and cannot cascade", () => {
	// The promotion is the last job and nothing needs it, so a failed PATCH (the
	// script exits non-zero; its refusal paths are covered in
	// test-release-safety.mjs) fails the run after the assets are attached rather
	// than leaving a release promoted by a later job's success.
	assert.ok(
		!Object.values(jobs).some((definition) =>
			(definition.needs || []).includes("finalize-release"),
		),
	);
	assert.equal(Object.keys(jobs).at(-1), "finalize-release");
});
test("every job is declared after the jobs it needs", () => {
	// This harness resolves each job's needs from the results already computed,
	// in file order, so a job declared above one of its needs would be simulated
	// as skipped and the graph tests above would quietly stop covering it.
	const order = Object.keys(jobs);
	for (const job of order)
		for (const need of needsOf(job))
			assert.ok(
				order.indexOf(need) < order.indexOf(job),
				`${job} needs ${need}, which is declared later`,
			);
});
test("payload checkouts use validated source, helper checkouts use workflow SHA", () => {
	for (const job of [
		"build-renderer",
		"npm-publish",
		"build-macos-arm64",
		"build-macos-x64",
		"build-windows",
		"build-linux",
	]) {
		assert.equal(
			step(job, "Checkout code").with.ref,
			"${{ needs.validate-release.outputs.source_sha }}",
		);
	}
	for (const job of ["validate-release", "finalize-release"]) {
		assert.equal(
			step(job, "Checkout workflow scripts").with.ref,
			"${{ github.workflow_sha }}",
		);
	}
	const upload = step(
		"finalize-release",
		"Revalidate and attach artifacts to existing release",
	);
	assert.equal(upload.run, "node workflow/scripts/upload-release.mjs");
	assert.equal(
		upload.env.EXPECTED_SOURCE_SHA,
		"${{ needs.validate-release.outputs.source_sha }}",
	);
	assert.equal(
		upload.env.EXPECTED_RELEASE_ID,
		"${{ needs.validate-release.outputs.release_id }}",
	);
	assert.match(
		step("finalize-release", "Checkout workflow scripts").with[
			"sparse-checkout"
		],
		/scripts\/upload-release.mjs/,
	);
	assert.equal(
		step("finalize-release", "Checkout workflow scripts").with.path,
		"workflow",
	);
});
for (const event of ["release", "workflow_dispatch"]) {
	for (const published of ["true", "false"]) {
		test(`npm publish guard event=${event}, published=${published}`, () => {
			assert.equal(
				condition(step("npm-publish", "Publish to npm").if, {
					github: { event_name: event },
					steps: { check_version: { outputs: { published } } },
				}),
				// The npm channel ships on every publication and on no repair. It
				// used to be keyed on the `release` event, which was the same set
				// of runs only while that event was the only way in: under the
				// automated publication it would have shipped installers while
				// silently skipping npm.
				event !== "workflow_dispatch" && published === "false",
			);
		});
	}
}
for (const [label, output, exitCode] of [
	["exists", "0.14.1", 0],
	["absent", "", 1],
	["registry unavailable", "", 42],
	["wrong version", "0.14.0", 0],
]) {
	for (const manual of [true, false]) {
		test(`npm registry ${label}, manual=${manual}: actual shell gate`, () =>
			sandbox((dir) => {
				writeFileSync(
					join(dir, "package.json"),
					JSON.stringify({ name: "local-operator-ui", version: "0.14.1" }),
				);
				writeFileSync(
					join(dir, "npm"),
					`#!/bin/sh\nprintf '%s\\n' '${output}'\nexit ${exitCode}\n`,
					{ mode: 0o755 },
				);
				const result = shell(
					step("npm-publish", "Check if version already published").run,
					{
						PATH: `${dir}:${process.env.PATH}`,
						IS_MANUAL_DISPATCH: String(manual),
						GITHUB_OUTPUT: join(dir, "outputs"),
					},
					dir,
				);
				assert.equal(
					result.status,
					manual && label !== "exists" ? 1 : 0,
					result.stderr,
				);
				if (result.status === 0)
					assert.equal(
						readFileSync(join(dir, "outputs"), "utf8").trim(),
						`published=${label === "exists"}`,
					);
			}));
	}
}
// The .jsc guard must gate the PUBLISH path, not just ci.yml. ci.yml triggers
// on push to main/dev-*, so it protects the branch; a workflow_dispatch repair
// or a tag from a commit whose CI never ran reaches npm publish ungated.
// Run the real step's shell against real tarballs, both directions.
for (const [label, entries, expected] of [
	[
		"real npm-channel tarball",
		["package/out/main/index.js", "package/bin/local-operator-ui.js"],
		0,
	],
	[
		"synthetic bytecode tarball",
		["package/out/main/index.js", "package/out/main/index.jsc"],
		1,
	],
]) {
	test(`publish-path bytecode guard rejects ${label}: actual shell gate`, () =>
		sandbox((dir) => {
			mkdirSync(join(dir, "package", "out", "main"), { recursive: true });
			mkdirSync(join(dir, "package", "bin"), { recursive: true });
			for (const entry of entries)
				writeFileSync(join(dir, entry), "// fixture\n");
			// `npm pack` is stubbed so the gate is tested against a known tarball rather
			// than a real 100MB+ build; the assertion under test is the tar|grep, and it
			// reads whatever npm pack left on disk either way.
			const tarball = "local-operator-ui-0.14.1.tgz";
			spawnSync(
				"tar",
				["czf", tarball, ...entries.map((e) => e.replace(/^package\//, ""))],
				{ cwd: join(dir, "package") },
			);
			spawnSync("mv", [join(dir, "package", tarball), dir]);
			writeFileSync(join(dir, "npm"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
			const result = shell(
				step("npm-publish", "Pack and assert the tarball ships no V8 bytecode")
					.run,
				{
					PATH: `${dir}:${process.env.PATH}`,
					GITHUB_OUTPUT: join(dir, "outputs"),
				},
				dir,
			);
			assert.equal(
				result.status,
				expected,
				`${label}: ${result.stdout}${result.stderr}`,
			);
			if (expected === 0) {
				assert.equal(
					readFileSync(join(dir, "outputs"), "utf8").trim(),
					`tarball=${tarball}`,
				);
			} else {
				assert.match(result.stdout, /\.jsc/);
			}
			console.log(`PUBLISH_GUARD ${label}: exit ${result.status}`);
		}));
}
test("publish uses the asserted tarball, never a fresh unpacked build", () => {
	// `npm publish` with no argument re-runs prepack and ships an artifact the
	// step above never saw. The tarball reference is what ties the two together.
	const publish = step("npm-publish", "Publish to npm");
	assert.match(publish.run, /npm publish "\$\{TARBALL\}" --provenance/);
	assert.equal(publish.env.TARBALL, "${{ steps.pack.outputs.tarball }}");
	assert.equal(
		step("npm-publish", "Pack and assert the tarball ships no V8 bytecode").id,
		"pack",
	);
	// Both steps must share the publish gate, or the pack step runs when the
	// publish step does not and vice versa.
	assert.equal(
		step("npm-publish", "Pack and assert the tarball ships no V8 bytecode").if,
		publish.if,
	);
});
test("electron pins move together across the npm and installer channels", () => {
	// electron-builder never reads optionalDependencies, so without the explicit
	// build.electronVersion the installers silently take whatever is in
	// node_modules. Two declarations, one runtime: fail if they drift.
	assert.equal(pkg.build.electronVersion, pkg.optionalDependencies.electron);
	assert.match(
		pkg.optionalDependencies.electron,
		/^\d+\.\d+\.\d+$/,
		"the pin must be exact, not a range",
	);
});

const preflight = step("validate-release", "Check required secrets");
const signingEnv = {
	NOTARIZE: workflow.env.NOTARIZE,
	...Object.fromEntries(
		Object.keys(preflight.env).map((k) => [
			k,
			"fixture-secret-value-never-log",
		]),
	),
};
test("signing preflight accepts complete credentials", () =>
	assert.equal(shell(preflight.run, signingEnv).status, 0));
for (const name of Object.keys(signingEnv)) {
	test(`signing preflight rejects missing ${name} without exposing values`, () => {
		const result = shell(preflight.run, { ...signingEnv, [name]: "" });
		assert.equal(result.status, 1);
		assert.match(result.stdout, new RegExp(name));
		assert.doesNotMatch(result.stdout + result.stderr, /fixture-secret-value/);
	});
}
test("NOTARIZE=false is rejected", () =>
	assert.equal(
		shell(preflight.run, { ...signingEnv, NOTARIZE: "false" }).status,
		1,
	));
test("mac signing uses imported keychain without CSC_LINK, keeps notarization", () => {
	assert.equal(workflow.env.NOTARIZE, "true");
	const macSteps = macBuildSteps();
	// Both architectures, or the assertions below would pass by covering one.
	assert.equal(macSteps.length, 2);
	for (const mac of macSteps) {
		assert.ok(!("NOTARIZE" in mac.env), mac.name);
		assert.ok(!("CSC_LINK" in mac.env), mac.name);
		// Notarization is the App Store Connect API key: the key id and issuer
		// read the same secrets the preflight checks, and APPLE_API_KEY is the
		// path the staging step decoded the .p8 to.
		for (const key of ["APPLE_API_KEY_ID", "APPLE_API_ISSUER"])
			assert.equal(mac.env[key], preflight.env[key], `${mac.name}: ${key}`);
		assert.equal(
			mac.env.APPLE_API_KEY,
			"${{ runner.temp }}/notary/AuthKey.p8",
			mac.name,
		);
		assert.equal(
			mac.env.CSC_KEY_PASSWORD,
			preflight.env.MACOS_DEVID_APP_P12_PASSWORD,
			`${mac.name}: the p12 password is the organization identity's`,
		);
		for (const retired of ["APPLE_ID", "APPLE_ID_PASSWORD"])
			assert.ok(!(retired in mac.env), `${mac.name}: ${retired}`);
	}
	for (const macJob of MAC_BUILD_JOBS) {
		const setup = step(macJob, "Setup code signing").run;
		assert.match(setup, /CSC_KEYCHAIN=\"\$RUNNER_TEMP\/build.keychain-db\"/);
		assert.match(setup, /echo "CSC_KEYCHAIN=\$CSC_KEYCHAIN" >> "\$GITHUB_ENV"/);
		assert.match(
			setup,
			/set-key-partition-list .* -k "\$KEYCHAIN_PASSWORD" "\$CSC_KEYCHAIN"/,
		);
	}
	for (const job of ["build-windows", "build-linux"])
		assert.ok(!JSON.stringify(jobs[job]).includes("forceCodeSigning"));
});
test("passkeys are wired: profile and rendered entitlements reach the MAIN executable only", () => {
	for (const macJob of MAC_BUILD_JOBS) {
		const macSteps = steps(macJob);
		const stageIndex = macSteps.findIndex(
			(s) =>
				s.name ===
				"Stage the provisioning profile, entitlements and notarization key",
		);
		assert.notEqual(stageIndex, -1, `${macJob}: the staging step exists`);
		const stage = macSteps[stageIndex];
		assert.equal(
			stage.env.MACOS_APP_PROFILE_BASE64,
			"${{ secrets.MACOS_APP_PROFILE_BASE64 }}",
		);
		assert.match(
			stage.run,
			/node scripts\/render-mac-entitlements\.mjs --out "\$RUNNER_TEMP\/entitlements\.mac\.rendered\.plist" --profile "\$RUNNER_TEMP\/embedded\.provisionprofile"/,
		);
		const jobMacBuilds = macSteps.filter((s) =>
			/^Build macOS app\b/.test(s.name ?? ""),
		);
		assert.equal(jobMacBuilds.length, 1, `${macJob}: one build pass`);
		for (const build of jobMacBuilds) {
			assert.ok(
				macSteps.indexOf(build) > stageIndex,
				`${build.name} runs after the profile is staged`,
			);
			assert.match(
				build.run,
				/-c\.mac\.provisioningProfile="\$RUNNER_TEMP\/embedded\.provisionprofile"/,
				`${build.name}: the profile is embedded`,
			);
			assert.match(
				build.run,
				/-c\.mac\.entitlements="\$RUNNER_TEMP\/entitlements\.mac\.rendered\.plist"/,
				`${build.name}: the main executable gets the rendered plist`,
			);
			assert.doesNotMatch(
				build.run,
				/entitlementsInherit/,
				`${build.name}: helpers and ShipIt keep the committed, group-free plist — a group there is the 0.29.6 brick`,
			);
		}
	}
	// package.json's plists are the committed ones, and both stay secret-free
	// and group-free: main's is replaced by the rendered plist on CI, and every
	// helper is signed with the inherit plist as committed.
	assert.equal(pkg.build.mac.entitlements, "build/entitlements.mac.plist");
	assert.equal(
		pkg.build.mac.entitlementsInherit,
		"build/entitlements.mac.inherit.plist",
	);
	for (const plist of [
		pkg.build.mac.entitlements,
		pkg.build.mac.entitlementsInherit,
	]) {
		const committed = readFileSync(
			new URL(`../${plist}`, import.meta.url),
			"utf8",
		);
		assert.doesNotMatch(committed, /keychain-access-groups/, plist);
		assert.doesNotMatch(
			committed,
			/application-identifier|team-identifier/,
			plist,
		);
	}
	for (const job of ["build-windows", "build-linux"])
		assert.doesNotMatch(
			JSON.stringify(jobs[job]),
			/provisionprofile|render-mac-entitlements/,
		);
});
test("the notarization key is decoded owner-only, never echoed, and removed whatever happens", () => {
	for (const macJob of MAC_BUILD_JOBS) {
		const macSteps = steps(macJob);
		const stage = step(
			macJob,
			"Stage the provisioning profile, entitlements and notarization key",
		);
		assert.equal(
			stage.env.APPLE_API_KEY_P8_BASE64,
			"${{ secrets.APPLE_API_KEY_P8_BASE64 }}",
		);
		assert.match(stage.run, /^umask 077$/m);
		assert.match(
			stage.run,
			/base64 --decode > "\$RUNNER_TEMP\/notary\/AuthKey\.p8"/,
		);
		assert.doesNotMatch(stage.run, /\b(echo|cat)\b[^\n]*(P8|AuthKey|PROFILE)/);
		const cleanup = macSteps.at(-1);
		assert.equal(cleanup.name, "Remove the notarization key");
		assert.equal(cleanup.if, "always()");
		assert.match(cleanup.run, /rm -rf "\$RUNNER_TEMP\/notary"/);
		// Only the steps that notarize see the key path.
		const bound = macSteps
			.filter((s) => s.env && "APPLE_API_KEY" in s.env)
			.map((s) => s.name);
		const jobMacBuilds = macSteps.filter((s) =>
			/^Build macOS app\b/.test(s.name ?? ""),
		);
		assert.deepEqual(bound, [
			...jobMacBuilds.map((s) => s.name),
			"Notarize and staple the disk images",
		]);
	}
});
test("the staging shell decodes, refuses an empty decode, and runs the renderer", () =>
	sandbox((dir) => {
		// The real step body with `node` stubbed: what is asserted is the file
		// handling around the renderer (owner-only key, empty-decode refusal),
		// which the renderer's own tests do not cover.
		mkdirSync(join(dir, "bin"));
		writeFileSync(
			join(dir, "bin", "node"),
			`#!/bin/sh\necho "NODE $*" >> "${join(dir, "calls")}"\n`,
			{ mode: 0o755 },
		);
		const run = step(
			"build-macos-arm64",
			"Stage the provisioning profile, entitlements and notarization key",
		).run;
		const env = {
			PATH: `${join(dir, "bin")}:${process.env.PATH}`,
			RUNNER_TEMP: dir,
			APPLE_API_KEY_P8_BASE64: Buffer.from("fixture-p8").toString("base64"),
			MACOS_APP_PROFILE_BASE64:
				Buffer.from("fixture-profile").toString("base64"),
			APPLE_TEAM_ID: "AB12CD34EF",
		};
		const ok = shell(run, env, dir);
		assert.equal(ok.status, 0, ok.stderr);
		assert.doesNotMatch(ok.stdout + ok.stderr, /fixture-p8|fixture-profile/);
		const key = join(dir, "notary", "AuthKey.p8");
		assert.equal(readFileSync(key, "utf8"), "fixture-p8");
		assert.equal(statSync(key).mode & 0o777, 0o600, "the key is owner-only");
		assert.equal(
			statSync(join(dir, "embedded.provisionprofile")).mode & 0o777,
			0o644,
			"the profile osx-sign copies into the bundle is world-readable",
		);
		assert.match(
			readFileSync(join(dir, "calls"), "utf8"),
			/render-mac-entitlements\.mjs/,
		);
		rmSync(join(dir, "notary"), { recursive: true, force: true });
		rmSync(join(dir, "calls"), { force: true });
		// A misbound (empty) secret stops the step before the renderer runs.
		const empty = shell(run, { ...env, MACOS_APP_PROFILE_BASE64: "" }, dir);
		assert.notEqual(empty.status, 0);
		assert.ok(!existsSync(join(dir, "calls")), "the renderer did not run");
	}));
test("keychain password is generated per job, masked, and never a repository dependency", () => {
	assert.ok(!("KEYCHAIN_PASSWORD" in preflight.env));
	assert.doesNotMatch(preflight.run, /KEYCHAIN_PASSWORD/);
	assert.doesNotMatch(JSON.stringify(workflow), /secrets\.KEYCHAIN_PASSWORD/);
	assert.deepEqual(Object.keys(preflight.env).sort(), [
		"APPLE_API_ISSUER",
		"APPLE_API_KEY_ID",
		"APPLE_API_KEY_P8_BASE64",
		"APPLE_TEAM_ID",
		"MACOS_APP_PROFILE_BASE64",
		"MACOS_DEVID_APP_P12_BASE64",
		"MACOS_DEVID_APP_P12_PASSWORD",
	]);
	// The env names are the secret names, so a missing one is reported as the
	// secret to set.
	for (const [name, value] of Object.entries(preflight.env))
		assert.equal(value, `\${{ secrets.${name} }}`, name);
	for (const macJob of MAC_BUILD_JOBS) {
		const keychainStep = step(macJob, "Setup code signing");
		assert.equal(
			keychainStep.env.CSC_CONTENT,
			"${{ secrets.MACOS_DEVID_APP_P12_BASE64 }}",
		);
		assert.equal(
			keychainStep.env.CSC_KEY_PASSWORD,
			"${{ secrets.MACOS_DEVID_APP_P12_PASSWORD }}",
		);
		assert.ok(!("KEYCHAIN_PASSWORD" in keychainStep.env));
		assert.match(
			keychainStep.run,
			/KEYCHAIN_PASSWORD="\$\(openssl rand -hex 32\)"/,
		);
	}
});
test("actual signing setup masks one random password and passes it consistently", () => {
	const digests = [0, 1].map(() =>
		sandbox((dir) => {
			// Only security is stubbed: execute the checked-in shell, real OpenSSL
			// generation, base64 decoding and cleanup. Persist hashes, never passwords.
			writeFileSync(
				join(dir, "security"),
				`#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
const { createHash } = require('node:crypto');
const args = process.argv.slice(2);
const command = args[0];
const flag = command === 'set-key-partition-list' ? '-k' : '-p';
const password = ['create-keychain', 'unlock-keychain', 'set-key-partition-list'].includes(command) ? args[args.indexOf(flag) + 1] : undefined;
appendFileSync(process.env.CALLS_FILE, JSON.stringify({ command, keychain: args.at(-1), flags: args.slice(1, -1).filter((a) => a.startsWith('-')), passwordShape: password ? /^[a-f0-9]{64}$/.test(password) : null, digest: password ? createHash('sha256').update(password).digest('hex') : null }) + '\\n');
console.log('SECURITY_CALLED');
`,
				{ mode: 0o755 },
			);
			const result = shell(
				step("build-macos-arm64", "Setup code signing").run,
				{
					PATH: `${dir}:${process.env.PATH}`,
					RUNNER_TEMP: dir,
					GITHUB_ENV: join(dir, "env"),
					CALLS_FILE: join(dir, "calls"),
					CSC_CONTENT: Buffer.from("fixture-p12").toString("base64"),
					CSC_KEY_PASSWORD: "fixture-p12-password",
				},
				dir,
			);
			// Avoid including captured stdout in assertion errors: the Actions mask
			// command necessarily contains the value, but no test output may reveal it.
			assert.equal(result.status, 0, "signing setup shell must succeed");
			const lines = result.stdout.trim().split("\n");
			assert.ok(
				/^::add-mask::[a-f0-9]{64}$/.test(lines[0]),
				"mask must precede every security invocation",
			);
			const password = lines[0].slice("::add-mask::".length);
			const digest = createHash("sha256").update(password).digest("hex");
			assert.ok(!result.stderr.includes(password));
			assert.deepEqual(lines.slice(1), Array(7).fill("SECURITY_CALLED"));
			const calls = readFileSync(join(dir, "calls"), "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			assert.deepEqual(
				calls.map((c) => c.command),
				[
					"create-keychain",
					"default-keychain",
					"unlock-keychain",
					"set-keychain-settings",
					"show-keychain-info",
					"import",
					"set-key-partition-list",
				],
			);
			// Regression for run 33948569170: a fresh keychain auto-locks after 300s and
			// codesign then hangs on a GUI prompt. The settings call must follow unlock,
			// precede import/partition-list, and carry no -t timeout or -l lock flag.
			const settings = calls.find((c) => c.command === "set-keychain-settings");
			assert.equal(settings.keychain, join(dir, "build.keychain-db"));
			assert.deepEqual(
				settings.flags,
				[],
				"set-keychain-settings must remove the timeout, not set one",
			);
			assert.ok(
				!settings.passwordShape,
				"keychain settings do not take the password",
			);
			const passwordCalls = calls.filter((c) => c.digest);
			assert.equal(passwordCalls.length, 3);
			assert.ok(
				passwordCalls.every((c) => c.passwordShape && c.digest === digest),
				"create/unlock/partition must share the generated 32-byte password",
			);
			assert.ok(
				calls
					.filter((c) => c.command !== "import")
					.every((c) => c.keychain === join(dir, "build.keychain-db")),
			);
			assert.equal(
				calls.findIndex((c) => c.command === "set-keychain-settings") -
					calls.findIndex((c) => c.command === "unlock-keychain"),
				1,
				"settings must be applied immediately after unlock",
			);
			assert.equal(
				readFileSync(join(dir, "env"), "utf8"),
				`CSC_KEYCHAIN=${join(dir, "build.keychain-db")}\n`,
			);
			assert.ok(
				!existsSync(join(dir, "certificate.p12")),
				"temporary certificate must be removed",
			);
			return digest;
		}),
	);
	assert.notEqual(
		digests[0],
		digests[1],
		"each job must generate a fresh password",
	);
	console.log(
		"SIGNING_SHELL: 2 fresh 32-byte passwords; mask before use; create/unlock/partition equal; set-keychain-settings after unlock with no timeout; only keychain path persisted",
	);
});
test("failed random generation stops before keychain setup", () =>
	sandbox((dir) => {
		writeFileSync(join(dir, "openssl"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
		writeFileSync(join(dir, "security"), "#!/bin/sh\necho SECURITY_CALLED\n", {
			mode: 0o755,
		});
		const result = shell(
			step("build-macos-arm64", "Setup code signing").run,
			{
				PATH: `${dir}:${process.env.PATH}`,
				RUNNER_TEMP: dir,
				GITHUB_ENV: join(dir, "env"),
			},
			dir,
		);
		assert.equal(result.status, 1);
		assert.equal(result.stdout, "");
		assert.ok(!existsSync(join(dir, "env")));
	}));
test("actual pnpm forwarding and electron-builder parser enforce signing", async () => {
	const captures = sandbox((dir) => {
		// Preserve the real dist script. Only its expensive build and packaging
		// executables are replaced at the process boundary to capture actual argv.
		writeFileSync(
			join(dir, "package.json"),
			JSON.stringify({
				scripts: { build: "node -e ''", "dist:mac": pkg.scripts["dist:mac"] },
			}),
		);
		mkdirSync(join(dir, "bin"));
		writeFileSync(
			join(dir, "bin", "electron-builder"),
			'#!/usr/bin/env node\nconsole.log("BUILDER_ARGV="+JSON.stringify(process.argv.slice(2)));\n',
			{ mode: 0o755 },
		);
		// Each macOS step provisions the Electron dist for ITS architecture before
		// building, because the bytecode is compiled against that runtime. This
		// fixture is about the argv that reaches electron-builder, so the fetch is
		// stubbed rather than performed — but it has to EXIST, or the `&&` chain
		// dies before the builder is ever reached.
		writeFileSync(
			join(dir, "bin", "ensure-electron.js"),
			"#!/usr/bin/env node\n// stub: the real one downloads a ~100MB runtime\n",
			{ mode: 0o755 },
		);
		return [
			["pnpm dist:mac -- -c.forceCodeSigning=true", false],
			// Each architecture's real command, so forcing is proven per pass rather
			// than on whichever one happened to be first in the file.
			...macBuildSteps().map((s) => [s.run, true]),
		].map(([command, shouldForce]) => {
			const result = shell(
				command,
				{ PATH: `${join(dir, "bin")}:${process.env.PATH}` },
				dir,
			);
			assert.equal(result.status, 0, result.stderr);
			const args = JSON.parse(
				result.stdout
					.split("\n")
					.find((line) => line.startsWith("BUILDER_ARGV="))
					.slice(13),
			);
			const parsed = builder
				.configureBuildCommand(builder.createYargs())
				.parse(args);
			const options = builder.normalizeOptions(parsed);
			return { command, shouldForce, args, options };
		});
	});
	for (const { command, shouldForce, args, options } of captures) {
		// AJV performs boolean coercion after yargs and normalizeOptions.
		await appRequire("./util/config/config").validateConfiguration(
			options.config || {},
			{ add() {} },
		);
		assert.equal(
			options.config?.forceCodeSigning === true,
			shouldForce,
			JSON.stringify({ args, options }),
		);
		if (shouldForce) {
			// The passkey overrides survive pnpm's forwarding and the real parser
			// as the MAIN executable's config, and nothing reaches the inherit plist.
			assert.match(
				String(options.config?.mac?.provisioningProfile),
				/\/embedded\.provisionprofile$/,
				JSON.stringify(args),
			);
			assert.match(
				String(options.config?.mac?.entitlements),
				/\/entitlements\.mac\.rendered\.plist$/,
				JSON.stringify(args),
			);
			assert.equal(options.config?.mac?.entitlementsInherit, undefined);
		}
		console.log(
			`ACTUAL ${command}: argv=${JSON.stringify(args)} forceCodeSigning=${options.config?.forceCodeSigning}`,
		);
	}
});

test("each macOS pass builds ONLY its own architecture through the real target resolver", async () => {
	/*
	 * THE FINDING THAT GATED ROUND 1 (PR #449 review, F1). The split build's
	 * `--arm64`/`--x64` flags are advisory to yargs, and electron-builder's
	 * `computeArchToTargetNamesMap` then walks the CONFIG's `mac.target`
	 * entries: when a target entry pins its own `arch` array, the config's list
	 * wins and the CLI arch is ignored. With the previous
	 * `mac.target[].arch: ["arm64","x64"]`, BOTH passes resolved to both
	 * architectures — pass 2 rebuilt the arm64 artifacts with x64-compiled
	 * bytecode under the same filenames (the brick this PR exists to fix,
	 * moved to the other architecture), and pass 2's feed already named all
	 * four files, so the merge step found nothing to carry and failed the run.
	 *
	 * The fix is config-side: `mac.target` names targets WITHOUT arch arrays,
	 * so the CLI flag governs. This test drives the REAL resolver — the same
	 * code path the build uses, not a re-implementation — with each workflow
	 * pass's parsed argv against the repo's actual `build.mac`, and fails if
	 * anyone re-pins arch arrays in the config (or drops the flag from a
	 * workflow step) and quietly recreates the cross-arch build.
	 */
	const { computeArchToTargetNamesMap } = appRequire(
		"app-builder-lib/out/targets/targetFactory",
	);
	const { Platform, Arch } = appRequire("app-builder-lib");
	const expected = new Map([
		["--arm64", Arch.arm64],
		["--x64", Arch.x64],
	]);
	const macSteps = macBuildSteps();
	assert.equal(macSteps.length, 2);
	for (const step of macSteps) {
		// The one arch flag this pass carries, straight from the workflow text.
		const flags = [...step.run.matchAll(/--(arm64|x64)\b/g)].map((m) => m[0]);
		assert.equal(flags.length, 1, `${step.name}: exactly one arch flag`);
		const arch = expected.get(flags[0]);
		const resolved = computeArchToTargetNamesMap(
			new Map([[arch, []]]),
			{ platformSpecificBuildOptions: pkg.build.mac, platform: Platform.MAC },
			Platform.MAC,
		);
		assert.deepEqual(
			[...resolved.keys()],
			[arch],
			`${step.name}: resolves to exactly its own architecture (config arch pins in build.mac.target would widen this — see the F1 comment above)`,
		);
		assert.deepEqual([...resolved.values()], [["dmg", "zip"]]);
	}
});

// The AppImage update information, in its two halves. The embedded string has
// to be inside the runtime the AppImage target prepends, so the toolset is
// prepared BEFORE the build; the `.zsync` and the feed assertion happen after
// it, before the upload. Order is the whole test: a prepare step after the
// build embeds nothing, a finalize step before the upload but after nothing
// else changes nothing, and the failure of either is silent until a user's
// AppImageUpdate finds no update it can apply.
test("the Linux build prepares the AppImage toolset before packaging and finalizes the zsync after", () => {
	const names = steps("build-linux").map((step) => step.name);
	const at = (name) => {
		const index = names.indexOf(name);
		assert.notEqual(index, -1, `build-linux has no \`${name}\` step`);
		return index;
	};
	const tooling = step("build-linux", "Install AppImage update tooling");
	const prepare = step(
		"build-linux",
		"Prepare the AppImage toolset with embedded update information",
	);
	const finalize = step(
		"build-linux",
		"Write the AppImage zsync and assert its update information",
	);
	// The packages the two halves need, installed by name so a rename of one
	// package cannot silently drop the other from the runner image.
	assert.match(tooling.run, /apt-get install -y -qq zsync p7zip-full/);
	assert.ok(at(tooling.name) < at(prepare.name));
	assert.ok(at(prepare.name) < at("Build Linux app"));
	// The prepare step exports the toolset path for the build, and refuses a
	// silent success (a prepare that ran nothing must not read as a pass).
	assert.match(
		prepare.run,
		/require-report\.sh "AppImage toolset" node scripts\/appimage-update-info\.mjs prepare-toolset --dir "\$RUNNER_TEMP\/appimage-tools"/,
	);
	assert.match(
		prepare.run,
		/echo "APPIMAGE_TOOLS_PATH=\$RUNNER_TEMP\/appimage-tools" >> "\$GITHUB_ENV"/,
	);
	// The finalize step runs over the built artifact, after the packaged-closure
	// check, and before anything is uploaded: the assertion and the zsync must
	// see exactly the bytes the upload carries.
	assert.ok(
		at("Assert the packaged app carries its whole runtime closure") <
			at(finalize.name),
	);
	assert.ok(at(finalize.name) < at("Upload Linux artifacts"));
	assert.match(
		finalize.run,
		/require-report\.sh "AppImage update information" node scripts\/appimage-update-info\.mjs finalize --dist dist/,
	);
	// The upload carries the zsync next to the AppImage it describes; without
	// the glob the finalize step would produce a file no release ever sees.
	assert.match(
		step("build-linux", "Upload Linux artifacts").with.path,
		/dist\/\*\.AppImage\.zsync/,
	);
});

test("shared OS-independent renderer upload supports re-runs without 409 Conflict", () => {
	// Defect (PR #2181 round 1, MAJOR-2): fixed artifact name without
	// `overwrite: true` fails with HTTP 409 on "Re-run all jobs". Keeping the
	// stable SHA-based name + `overwrite: true` lets both "Re-run all jobs"
	// overwrite cleanly and "Re-run failed jobs" resolve attempt 1's bundle.
	const upload = step(
		"build-renderer",
		"Upload OS-independent renderer bundle",
	);
	assert.ok(upload, "build-renderer must upload the shared renderer bundle");
	assert.equal(
		upload.with.name,
		"release-renderer-${{ needs.validate-release.outputs.source_sha }}",
	);
	assert.equal(upload.with.overwrite, true);
	for (const job of [
		"npm-publish",
		"build-macos-arm64",
		"build-macos-x64",
		"build-windows",
		"build-linux",
	]) {
		const dl = step(job, "Download shared Linux renderer bundle");
		assert.ok(dl, `${job} must download the shared renderer bundle`);
		assert.equal(dl.with.name, upload.with.name);
	}
});

test("release builds restore shared main caches read-only (zero dead tag-scoped writes) and parallelize macOS verification", () => {
	for (const macJob of MAC_BUILD_JOBS) {
		const macRuntimeCache = step(
			macJob,
			"Restore cached bundled Python & uv (macOS)",
		);
		assert.ok(macRuntimeCache, macJob);
		assert.equal(
			macRuntimeCache.uses,
			"actions/cache/restore@v4",
			"release tags must restore read-only from main instead of writing tag-scoped duplicates",
		);
		assert.match(
			macRuntimeCache.with.key,
			/bundled-runtime-layout\.json/,
			"macOS runtime cache must key on bundled-runtime-layout.json",
		);
		assert.match(
			macRuntimeCache.with.key,
			/prune-python-seed\.mjs/,
			"macOS runtime cache must key on prune-python-seed.mjs",
		);
		const macSetup = step(macJob, "Setup python distributable");
		assert.match(macSetup.run, /resources\/python\/bin\/python3/);
		assert.match(macSetup.run, /resources\/python_aarch64\/bin\/python3/);
		assert.match(macSetup.run, /resources\/uv\/uv/);
		assert.match(macSetup.run, /resources\/uv_aarch64\/uv/);

		const macCompanionCache = step(
			macJob,
			"Restore cached Local Operator Computer companion binaries (macOS, read-only)",
		);
		assert.ok(macCompanionCache, `${macJob} must restore companion cache`);
		assert.equal(macCompanionCache.uses, "actions/cache/restore@v4");
		assert.match(macCompanionCache.with.key, /^macos-computer-companion-v1-/);

		const verifyMac = step(macJob, "Verify macOS artifacts");
		assert.equal(verifyMac.env?.LOCAL_OPERATOR_UI_VERIFY_JOBS, "4");
	}

	const winUvCache = step(
		"build-windows",
		"Restore cached bundled uv (Windows)",
	);
	assert.ok(winUvCache);
	assert.equal(winUvCache.uses, "actions/cache/restore@v4");
	assert.match(winUvCache.with.key, /setup-python-resource\.ps1/);
	const winCompanionCache = step(
		"build-windows",
		"Restore cached Local Operator Computer companion binaries (Windows, read-only)",
	);
	assert.ok(winCompanionCache);
	assert.equal(winCompanionCache.uses, "actions/cache/restore@v4");
	assert.match(winCompanionCache.with.key, /^windows-computer-companion-v1-/);

	const linUvCache = step("build-linux", "Restore cached bundled uv (Linux)");
	assert.ok(linUvCache);
	assert.equal(linUvCache.uses, "actions/cache/restore@v4");
	assert.match(linUvCache.with.key, /setup-python-resource\.sh/);
	const linCompanionCache = step(
		"build-linux",
		"Restore cached Local Operator Computer companion binary (Linux, read-only)",
	);
	assert.ok(linCompanionCache);
	assert.equal(linCompanionCache.uses, "actions/cache/restore@v4");
	assert.match(linCompanionCache.with.key, /^linux-computer-companion-v1-/);

	// No job in publish.yml may write tag-scoped pnpm or actions/cache entries,
	// nor restore dead `*-electron-builder-v1-*` caches that have no main writer.
	for (const [jobId, job] of Object.entries(workflow.jobs)) {
		for (const s of job.steps ?? []) {
			assert.notEqual(
				s.uses,
				"actions/cache@v4",
				`${jobId} step '${s.name}' must use actions/cache/restore@v4 on release tags`,
			);
			assert.doesNotMatch(
				String(s.with?.key || ""),
				/electron-builder-v1-/,
				`${jobId} must not restore dead electron-builder caches with no main writer`,
			);
			if (s.uses?.startsWith("actions/setup-node")) {
				assert.equal(
					s.with?.cache,
					undefined,
					`${jobId} setup-node must not use built-in cache: pnpm on release tags`,
				);
			}
			if (
				s.uses === "./.github/actions/electron-runtime" &&
				s.with?.phase === "prepare"
			) {
				assert.equal(
					String(s.with["read-only"]),
					"true",
					`${jobId} step '${s.name}' must pass read-only: 'true' so workflow_dispatch from main cannot poison shared dual-arch Electron caches`,
				);
			}
		}
	}
});
