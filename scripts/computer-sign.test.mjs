#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	COMPUTER_ENTITLEMENTS_PLIST,
	COMPUTER_HELPER_REL_PATH,
	isInsideComputerCompanion,
	sign,
	wrapSignOptions,
} from "./computer-sign.mjs";
import {
	FORBIDDEN_COMPANION_ENTITLEMENTS,
	REQUIRED_COMPANION_ENTITLEMENT,
	parseEntitlementKeys,
} from "./verify-computer-companion.mjs";

test("build/entitlements.computer.plist carries ONLY audio-input and zero forbidden entitlements", () => {
	const xml = readFileSync(COMPUTER_ENTITLEMENTS_PLIST, "utf8");
	assert.ok(xml.includes("<plist"), "entitlements plist must be XML");
	const { keys, trueKeys } = parseEntitlementKeys(xml);

	assert.equal(
		trueKeys.has(REQUIRED_COMPANION_ENTITLEMENT),
		true,
		`must grant ${REQUIRED_COMPANION_ENTITLEMENT}`,
	);
	assert.deepEqual(
		[...keys],
		[REQUIRED_COMPANION_ENTITLEMENT],
		`companion entitlements must contain ONLY ${REQUIRED_COMPANION_ENTITLEMENT}, got: ${[...keys].join(", ")}`,
	);
	for (const forbidden of FORBIDDEN_COMPANION_ENTITLEMENTS) {
		assert.equal(
			keys.has(forbidden),
			false,
			`must NOT carry forbidden entitlement ${forbidden}`,
		);
	}
});

test("isInsideComputerCompanion enforces exact bundle subtree boundary", () => {
	const app = "/tmp/dist/mac-arm64/Local Operator.app";
	const companion = join(app, COMPUTER_HELPER_REL_PATH);

	assert.equal(isInsideComputerCompanion(app, companion), true);
	assert.equal(
		isInsideComputerCompanion(
			app,
			join(companion, "Contents", "MacOS", "LocalOperatorComputer"),
		),
		true,
	);
	assert.equal(
		isInsideComputerCompanion(
			app,
			join(
				companion,
				"Contents",
				"Library",
				"LoginItems",
				"LocalOperatorHotkeyHelper.app",
			),
		),
		true,
	);

	// Outside the companion subtree -> MUST be false
	assert.equal(isInsideComputerCompanion(app, app), false);
	assert.equal(
		isInsideComputerCompanion(
			app,
			join(app, "Contents", "MacOS", "Local Operator"),
		),
		false,
	);
	assert.equal(
		isInsideComputerCompanion(
			app,
			join(app, "Contents", "Frameworks", "Local Operator Helper.app"),
		),
		false,
	);
	assert.equal(isInsideComputerCompanion(app, `${companion}.bak`), false);
});

test("wrapSignOptions overrides ONLY companion subtree entitlements while preserving main/helper signing", async () => {
	const app = "/tmp/dist/mac-arm64/Local Operator.app";
	const mainExec = join(app, "Contents", "MacOS", "Local Operator");
	const electronHelper = join(
		app,
		"Contents",
		"Frameworks",
		"Local Operator Helper.app",
	);
	const companionExec = join(
		app,
		COMPUTER_HELPER_REL_PATH,
		"Contents",
		"MacOS",
		"LocalOperatorComputer",
	);

	const baseOptionsForFile = (filePath) => {
		if (filePath === mainExec) {
			return {
				entitlements: "/tmp/entitlements.mac.rendered.plist",
				hardenedRuntime: true,
			};
		}
		return {
			entitlements: "/tmp/entitlements.mac.inherit.plist",
			hardenedRuntime: true,
		};
	};

	const wrapped = wrapSignOptions({
		app,
		identity: "Developer ID Application: Radient Inc.",
		optionsForFile: baseOptionsForFile,
	});

	assert.deepEqual(wrapped.optionsForFile(mainExec), {
		entitlements: "/tmp/entitlements.mac.rendered.plist",
		hardenedRuntime: true,
	});
	assert.deepEqual(wrapped.optionsForFile(electronHelper), {
		entitlements: "/tmp/entitlements.mac.inherit.plist",
		hardenedRuntime: true,
	});
	assert.deepEqual(wrapped.optionsForFile(companionExec), {
		entitlements: COMPUTER_ENTITLEMENTS_PLIST,
		hardenedRuntime: true,
	});

	let delegatedOpts = null;
	await sign(
		{
			app,
			identity: "Developer ID Application: Radient Inc.",
			optionsForFile: baseOptionsForFile,
		},
		null,
		{
			delegateSign: async (opts) => {
				delegatedOpts = opts;
				return "signed-ok";
			},
		},
	);
	assert.ok(delegatedOpts);
	assert.equal(
		delegatedOpts.optionsForFile(companionExec).entitlements,
		COMPUTER_ENTITLEMENTS_PLIST,
	);
	assert.equal(
		delegatedOpts.optionsForFile(mainExec).entitlements,
		"/tmp/entitlements.mac.rendered.plist",
	);
});
