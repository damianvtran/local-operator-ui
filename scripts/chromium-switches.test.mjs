import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { build } from "esbuild";
import { blankComments } from "./chrome-keychain.mjs";

const bundle = await build({
	stdin: {
		contents: [
			'export * from "./src/main/chromium-switches";',
			'export { ATTEST_DEBUG_SWITCHES, attestStaticRefusal } from "./src/main/app-attest";',
			'export { AGENT_LAUNCH_FLAGS } from "./src/main/window-mode";',
		].join("\n"),
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
});

const {
	AGENT_LAUNCH_FLAGS,
	ATTEST_DEBUG_SWITCHES,
	RENDERER_PRIORITY_BOOLEAN_SWITCHES,
	RENDERER_PRIORITY_DISABLED_FEATURES,
	RENDERER_PRIORITY_ENABLED_FEATURES,
	RENDERER_PRIORITY_JS_FLAGS,
	applyRendererPrioritySwitches,
	attestStaticRefusal,
} = await import(
	`data:text/javascript;base64,${Buffer.from(
		bundle.outputFiles[0].text,
	).toString("base64")}`
);

function createCommandLineDouble(initial = {}, { withHasSwitch = true } = {}) {
	const switches = new Map(Object.entries(initial));
	const calls = [];
	const commandLine = {
		getSwitchValue(name) {
			return switches.get(name) ?? "";
		},
		appendSwitch(name, value) {
			calls.push({ name, value });
			switches.set(name, value ?? "");
		},
	};
	if (withHasSwitch) {
		commandLine.hasSwitch = (name) => switches.has(name);
	}
	return { commandLine, switches, calls };
}

test("fresh commandLine receives all required renderer priority switches and exact values", () => {
	for (const withHasSwitch of [true, false]) {
		const { commandLine, switches } = createCommandLineDouble(
			{},
			{ withHasSwitch },
		);
		applyRendererPrioritySwitches(commandLine);

		for (const name of RENDERER_PRIORITY_BOOLEAN_SWITCHES) {
			assert.equal(
				switches.has(name),
				true,
				`missing boolean switch ${name} (withHasSwitch=${withHasSwitch})`,
			);
			assert.equal(switches.get(name), "");
		}
		assert.deepEqual(RENDERER_PRIORITY_BOOLEAN_SWITCHES, [
			"disable-renderer-backgrounding",
			"disable-backgrounding-occluded-windows",
		]);
		assert.equal(
			switches.get("disable-features"),
			"IsolatesPriorityBestEffortWhenHidden,IsolatesPriorityUseProcessPriority,MacWebContentsOcclusion",
		);
		assert.equal(
			switches.get("enable-features"),
			"V8ConcurrentMaglevHighPriorityThreads,V8ConcurrentMarkingHighPriorityThreads,V8ConcurrentSparkplugHighPriorityThreads",
		);
		assert.equal(switches.get("js-flags"), "--no-efficiency-mode");
	}
});

test("existing disable-features, enable-features, and js-flags are preserved and deduplicated idempotently", () => {
	const { commandLine, switches, calls } = createCommandLineDouble({
		"disable-renderer-backgrounding": "",
		"disable-features":
			"CustomFeature, MacWebContentsOcclusion , CustomFeature",
		"enable-features":
			"UserFeature,V8ConcurrentMarkingHighPriorityThreads,UserFeature",
		"js-flags": "--max-old-space-size=4096   --no-efficiency-mode  --expose-gc",
	});

	applyRendererPrioritySwitches(commandLine);

	assert.equal(
		calls.some((call) => call.name === "disable-renderer-backgrounding"),
		false,
		"pre-set boolean switch is not re-appended",
	);
	assert.equal(switches.has("disable-backgrounding-occluded-windows"), true);
	assert.equal(
		switches.get("disable-features"),
		"CustomFeature,MacWebContentsOcclusion,IsolatesPriorityBestEffortWhenHidden,IsolatesPriorityUseProcessPriority",
	);
	assert.equal(
		switches.get("enable-features"),
		"UserFeature,V8ConcurrentMarkingHighPriorityThreads,V8ConcurrentMaglevHighPriorityThreads,V8ConcurrentSparkplugHighPriorityThreads",
	);
	assert.equal(
		switches.get("js-flags"),
		"--max-old-space-size=4096 --no-efficiency-mode --expose-gc",
	);

	// Calling a second time is a complete no-op and produces identical values.
	const callsAfterFirst = calls.length;
	applyRendererPrioritySwitches(commandLine);
	assert.equal(calls.length, callsAfterFirst, "second call is idempotent");
	assert.equal(
		switches.get("disable-features"),
		"CustomFeature,MacWebContentsOcclusion,IsolatesPriorityBestEffortWhenHidden,IsolatesPriorityUseProcessPriority",
	);
	assert.equal(
		switches.get("enable-features"),
		"UserFeature,V8ConcurrentMarkingHighPriorityThreads,V8ConcurrentMaglevHighPriorityThreads,V8ConcurrentSparkplugHighPriorityThreads",
	);
	assert.equal(
		switches.get("js-flags"),
		"--max-old-space-size=4096 --no-efficiency-mode --expose-gc",
	);
});

test("appended switches never collide with attestation denylists, agent launch flags, --lo-*, or PartitionAlloc dangling-ptr checks", () => {
	const { commandLine, switches } = createCommandLineDouble();
	applyRendererPrioritySwitches(commandLine);

	const denylisted = new Set([...ATTEST_DEBUG_SWITCHES, ...AGENT_LAUNCH_FLAGS]);
	const argv = ["Local Operator"];
	for (const [name, value] of switches.entries()) {
		const flag = `--${name}`;
		assert.equal(
			denylisted.has(flag),
			false,
			`${flag} must not collide with ATTEST_DEBUG_SWITCHES or AGENT_LAUNCH_FLAGS`,
		);
		assert.equal(
			flag.startsWith("--lo-"),
			false,
			`${flag} must not use the --lo-* rig switch prefix`,
		);
		argv.push(value ? `${flag}=${value}` : flag);
	}

	assert.equal(
		RENDERER_PRIORITY_DISABLED_FEATURES.includes(
			"PartitionAllocUnretainedDanglingPtr",
		),
		false,
		"PartitionAllocUnretainedDanglingPtr must never be disabled",
	);
	assert.equal(
		switches
			.get("disable-features")
			.includes("PartitionAllocUnretainedDanglingPtr"),
		false,
	);
	assert.equal(
		RENDERER_PRIORITY_ENABLED_FEATURES.length > 0 &&
			RENDERER_PRIORITY_JS_FLAGS.length > 0,
		true,
	);

	// Materialized onto argv, a packaged normal macOS launch still passes attestation.
	assert.equal(
		attestStaticRefusal({
			platform: "darwin",
			packaged: true,
			argv,
			env: {},
			windowMode: "normal",
		}),
		null,
	);
});

const WHEN_READY_PATTERN = /app\s*\.\s*whenReady\s*\(/;

test("src/main/index.ts applies renderer priority switches strictly before app.whenReady()", () => {
	const source = blankComments(readFileSync("src/main/index.ts", "utf8"));
	const applyIndex = source.indexOf(
		"applyRendererPrioritySwitches(app.commandLine)",
	);
	const whenReadyIndex = source.search(WHEN_READY_PATTERN);
	assert.ok(applyIndex !== -1, "applyRendererPrioritySwitches is called");
	assert.ok(whenReadyIndex !== -1, "app.whenReady() exists");
	assert.ok(
		applyIndex < whenReadyIndex,
		"applyRendererPrioritySwitches must run before app.whenReady()",
	);
});
