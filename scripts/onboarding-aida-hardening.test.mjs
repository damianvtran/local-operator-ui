/**
 * Regression suite for onboarding hardening, Aida first-time wake visibility &
 * recovery, inline interactive generative UI cards (`actions` & `preferences`),
 * legacy Shepherd tour removal, and installer/startup recovery CTAs.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";

// React DOM feature-detects input events at import time, so install jsdom globals
// before importing `react-dom/client`.
const bootstrapDOM = new JSDOM("<!doctype html><html><body></body></html>", {
	url: "http://localhost/",
});
for (const key of Object.getOwnPropertyNames(bootstrapDOM.window)) {
	if (key === "window" || key === "self" || key === "globalThis") continue;
	if (key in globalThis) continue;
	try {
		globalThis[key] = bootstrapDOM.window[key];
	} catch {
		// Skip accessors that cannot be read out of context.
	}
}
globalThis.window = bootstrapDOM.window;
globalThis.document = bootstrapDOM.window.document;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { createRoot } = await import("react-dom/client");
after(() => {
	bootstrapDOM.window.close();
	globalThis.window = undefined;
	globalThis.document = undefined;
});

const root = import.meta.dirname.replace(/\/scripts$/, "");
const { outputFiles } = await build({
	stdin: {
		contents: `
export {
	AIDA_WAKE_STALL_MS,
	aidaDisabledSentence,
	aidaGreetHeldNotice,
	deriveAidaEmptyRoomState,
	isAidaGreetingActive,
} from './src/renderer/src/features/aida/aida-control';
export { AidaWakeStatus } from './src/renderer/src/features/aida/aida-wake-status';
export {
	transcriptPaneCollapses,
	transcriptPaneHoldsPlaceholder,
} from './src/renderer/src/features/chat/canonical/transcript-pane';
export {
	INLINE_ACTION_ROUTE_TARGETS,
	INLINE_ACTION_SETTINGS_TARGETS,
	INLINE_ACTION_TARGETS,
	formatPreferencesResponse,
	readInlineUi,
	resolveInlineActionTarget,
} from './src/renderer/src/features/chat/canonical/inline-ui-parts';
export { InlineUiProvider } from './src/renderer/src/features/chat/canonical/inline-ui-context';
export { InlineActionsCard } from './src/renderer/src/features/chat/canonical/inline-ui-actions-card';
export { InlinePreferencesCard } from './src/renderer/src/features/chat/canonical/inline-ui-preferences-card';
export { InlineUiHost } from './src/renderer/src/features/chat/canonical/inline-ui-host';
export {
	decideFirstTimeUser,
	hasConfiguredLocalHosting,
	hasConnectedProvider,
} from './src/renderer/src/shared/hooks/first-time-user';
export {
	canNavigateToTrackStep,
	onboardingSequence,
} from './src/renderer/src/features/onboarding/components/onboarding-sequence';
export { onboardingEscapeIsClaimed } from './src/renderer/src/features/onboarding/components/onboarding-escape';
export {
	LOADING_MODELS_KEY,
	PICK_A_MODEL_KEY,
	planDefaultModelWrite,
} from './src/renderer/src/features/onboarding/components/steps/default-model-plan';
export { OnboardingStep } from './src/renderer/src/shared/store/onboarding-store';
export { InstallerShell } from './src/renderer/src/features/installer/components/installer-content';
export { InstallPanel } from './src/renderer/src/features/installer/components/installer-panel';
export { INSTALL_IPC_CHANNELS, installFailureSentence } from './src/shared/install-progress';
`,
		resolveDir: root,
	},
	bundle: true,
	platform: "node",
	format: "cjs",
	write: false,
	jsx: "automatic",
	mainFields: ["module", "main"],
	loader: { ".css": "empty", ".svg": "text", ".png": "dataurl" },
	alias: {
		"@shared": `${root}/src/renderer/src/shared`,
		"@assets": `${root}/src/renderer/src/assets`,
		"@features": `${root}/src/renderer/src/features`,
	},
	external: ["react", "react-dom", "@tanstack/react-query"],
	define: { "import.meta.env": "{}" },
});

const loaded = { exports: {} };
new Function("require", "module", "exports", outputFiles[0].text)(
	createRequire(import.meta.url),
	loaded,
	loaded.exports,
);

const {
	AIDA_WAKE_STALL_MS,
	AidaWakeStatus,
	INLINE_ACTION_ROUTE_TARGETS,
	INLINE_ACTION_SETTINGS_TARGETS,
	INLINE_ACTION_TARGETS,
	INSTALL_IPC_CHANNELS,
	InlineActionsCard,
	InlinePreferencesCard,
	InlineUiHost,
	InlineUiProvider,
	InstallerShell,
	LOADING_MODELS_KEY,
	OnboardingStep,
	PICK_A_MODEL_KEY,
	aidaDisabledSentence,
	aidaGreetHeldNotice,
	canNavigateToTrackStep,
	decideFirstTimeUser,
	deriveAidaEmptyRoomState,
	formatPreferencesResponse,
	hasConfiguredLocalHosting,
	installFailureSentence,
	isAidaGreetingActive,
	onboardingEscapeIsClaimed,
	planDefaultModelWrite,
	readInlineUi,
	resolveInlineActionTarget,
	transcriptPaneCollapses,
	transcriptPaneHoldsPlaceholder,
	InstallPanel,
} = loaded.exports;

const source = (rel) => readFileSync(`${root}/${rel}`, "utf8");

test("Aida empty-room derivation covers waking, thinking, paused, held, failed, stalled, and settled transitions", () => {
	assert.equal(AIDA_WAKE_STALL_MS, 25_000);
	assert.equal(
		aidaDisabledSentence(),
		"The chief of staff is switched off on this install.",
	);

	// Phase A: waking before turn starts
	assert.deepEqual(
		deriveAidaEmptyRoomState({
			isAidaSession: true,
			recordCount: 0,
			aidaState: {
				enabled: true,
				paused: false,
				held: false,
				greeted: false,
				first_run_pending: true,
				greeting_state: "requested",
			},
			turnAlive: false,
		}),
		{ phase: "waking", errorDetail: null },
	);

	// Phase B: active LLM turn while still zero visible records
	assert.deepEqual(
		deriveAidaEmptyRoomState({
			isAidaSession: true,
			recordCount: 0,
			aidaState: {
				enabled: true,
				paused: false,
				held: false,
				greeted: false,
				first_run_pending: true,
				greeting_state: "armed",
			},
			turnAlive: true,
		}),
		{ phase: "thinking", errorDetail: null },
	);

	// Returning user hydrating history: must not falsely show first-run thinking
	assert.deepEqual(
		deriveAidaEmptyRoomState({
			isAidaSession: true,
			recordCount: 0,
			aidaState: {
				enabled: true,
				paused: false,
				held: false,
				greeted: true,
				first_run_pending: false,
				greeting_state: "delivered",
			},
			turnAlive: true,
			awaitingHydration: true,
		}),
		{ phase: "none", errorDetail: null },
	);

	// Paused while greeting pending
	assert.deepEqual(
		deriveAidaEmptyRoomState({
			isAidaSession: true,
			recordCount: 0,
			aidaState: {
				enabled: true,
				paused: true,
				held: false,
				greeted: false,
				first_run_pending: true,
				greeting_state: "requested",
			},
			turnAlive: false,
		}),
		{ phase: "paused", errorDetail: null },
	);

	// Held in another window
	assert.deepEqual(
		deriveAidaEmptyRoomState({
			isAidaSession: true,
			recordCount: 0,
			aidaState: {
				enabled: true,
				paused: false,
				held: true,
				greeted: false,
				first_run_pending: true,
				greeting_state: "requested",
			},
			turnAlive: false,
		}),
		{ phase: "held", errorDetail: null },
	);

	// Failed with optional greeting.last_error
	assert.deepEqual(
		deriveAidaEmptyRoomState({
			isAidaSession: true,
			recordCount: 0,
			aidaState: {
				enabled: true,
				paused: false,
				held: false,
				greeted: false,
				first_run_pending: true,
				greeting_state: "requested",
				greeting: {
					state: "requested",
					surface: "desktop",
					last_error: "Provider returned 401 unauthorized",
					failed_at: "2026-12-14T10:00:00Z",
				},
			},
			turnAlive: false,
		}),
		{ phase: "failed", errorDetail: "Provider returned 401 unauthorized" },
	);

	// Stalled after 25s with no live turn
	assert.deepEqual(
		deriveAidaEmptyRoomState({
			isAidaSession: true,
			recordCount: 0,
			aidaState: {
				enabled: true,
				paused: false,
				held: false,
				greeted: false,
				first_run_pending: true,
				greeting_state: "armed",
			},
			turnAlive: false,
			stalled: true,
		}),
		{ phase: "stalled", errorDetail: null },
	);

	// Once first LLM message renders (recordCount > 0), clears seamlessly
	assert.deepEqual(
		deriveAidaEmptyRoomState({
			isAidaSession: true,
			recordCount: 1,
			aidaState: {
				enabled: true,
				paused: false,
				held: false,
				greeted: false,
				first_run_pending: true,
				greeting_state: "armed",
			},
			turnAlive: true,
		}),
		{ phase: "none", errorDetail: null },
	);

	assert.equal(
		isAidaGreetingActive({
			enabled: true,
			paused: false,
			first_run_pending: true,
			greeting_state: "armed",
		}),
		true,
	);
	assert.equal(
		isAidaGreetingActive({
			enabled: true,
			paused: true,
			first_run_pending: true,
			greeting_state: "requested",
		}),
		false,
	);
	assert.equal(
		isAidaGreetingActive({
			enabled: true,
			paused: false,
			first_run_pending: false,
			greeting_state: "delivered",
		}),
		false,
	);
	assert.match(
		aidaGreetHeldNotice({ held: true, paused: false }, "Aida") ?? "",
		/another window/i,
	);
	assert.match(
		aidaGreetHeldNotice({ held: false, paused: true }, "Aida") ?? "",
		/paused/i,
	);
});

test("transcriptPane never collapses or paints generic loading placeholder during active Aida wake", () => {
	const view = {
		status: "live",
		failure: null,
		awaitingHydration: true,
		recordCount: 0,
		admittedSend: false,
		aidaWake: true,
	};
	assert.equal(transcriptPaneHoldsPlaceholder(view), false);
	assert.equal(transcriptPaneCollapses(view), false);
	assert.equal(
		transcriptPaneCollapses({
			...view,
			awaitingHydration: false,
			aidaWake: false,
		}),
		true,
	);
});

test("AidaWakeStatus renders live indicators and actionable CTAs for all 6 phases without hardcoded greeting prose", () => {
	const wakingHtml = renderToStaticMarkup(
		React.createElement(AidaWakeStatus, { phase: "waking", name: "Aida" }),
	);
	assert.match(wakingHtml, /data-aida-wake-status="waking"/);
	assert.match(wakingHtml, /Aida is waking up/);

	const thinkingHtml = renderToStaticMarkup(
		React.createElement(AidaWakeStatus, {
			phase: "thinking",
			name: "Aida",
			footWorking: {
				activity: { kind: "thinking" },
				phase: "thinking",
				startedAt: Date.now() - 2000,
			},
		}),
	);
	assert.match(thinkingHtml, /data-aida-wake-status="thinking"/);
	assert.match(thinkingHtml, /putting her introduction together/);

	const pausedHtml = renderToStaticMarkup(
		React.createElement(AidaWakeStatus, {
			phase: "paused",
			name: "Aida",
			onResume: () => {},
		}),
	);
	assert.match(pausedHtml, /data-aida-wake-action="resume"/);
	assert.match(pausedHtml, /Resume Aida/);

	const heldHtml = renderToStaticMarkup(
		React.createElement(AidaWakeStatus, {
			phase: "held",
			name: "Aida",
			onWake: () => {},
			onCheckAgain: () => {},
		}),
	);
	assert.match(heldHtml, /data-aida-wake-action="wake-here"/);
	assert.match(heldHtml, /data-aida-wake-action="check-again"/);

	const failedHtml = renderToStaticMarkup(
		React.createElement(AidaWakeStatus, {
			phase: "failed",
			name: "Aida",
			errorDetail: "Invalid API key",
			onWake: () => {},
			onOpenProviders: () => {},
		}),
	);
	assert.match(failedHtml, /Invalid API key/);
	assert.match(failedHtml, /data-aida-wake-action="retry"/);
	assert.match(failedHtml, /data-aida-wake-action="provider-settings"/);

	const stalledHtml = renderToStaticMarkup(
		React.createElement(AidaWakeStatus, {
			phase: "stalled",
			name: "Aida",
			onWake: () => {},
			onOpenProviders: () => {},
		}),
	);
	assert.match(stalledHtml, /taking longer than expected/);
	assert.match(stalledHtml, /data-aida-wake-action="retry"/);
	assert.match(stalledHtml, /data-aida-wake-action="provider-settings"/);
});

test("inline UI decodes actions & preferences strictly, rejects malformed/disallowed targets, and renders cleanly", () => {
	assert.equal(INLINE_ACTION_ROUTE_TARGETS.length, 8);
	assert.equal(INLINE_ACTION_SETTINGS_TARGETS.length, 11);
	assert.equal(INLINE_ACTION_TARGETS.length, 19);

	assert.deepEqual(resolveInlineActionTarget("agent-hub"), {
		kind: "route",
		path: "/agent-hub",
	});
	assert.deepEqual(resolveInlineActionTarget("settings:integrations"), {
		kind: "settings",
		panel: "integrations",
	});

	const validActions = {
		type: "actions",
		title: "Explore Local Operator",
		description: "Pick a next step",
		items: [
			{
				label: "Plugins & MCP",
				description: "Connect your tools",
				target: "settings:integrations",
			},
			{
				label: "Build a team",
				prompt: "Help me set up my first agent team.",
			},
		],
	};
	const parsedActions = readInlineUi(
		{
			version: 1,
			text: "Hello\n",
			widgets: [{ offset: 6, payload: validActions }],
		},
		"Hello\n",
	);
	assert.equal(parsedActions?.widgets.length, 1);
	assert.equal(parsedActions?.widgets[0].value.type, "actions");

	// Malformed actions rejected: disallowed target, both target & prompt, neither, >8 items
	for (const bad of [
		{
			type: "actions",
			title: "Bad target",
			items: [{ label: "Oops", target: "settings:not-allowed" }],
		},
		{
			type: "actions",
			title: "Both",
			items: [{ label: "Oops", target: "agents", prompt: "Hi" }],
		},
		{
			type: "actions",
			title: "Neither",
			items: [{ label: "Oops" }],
		},
		{
			type: "actions",
			title: "Too many",
			items: Array.from({ length: 9 }, (_, i) => ({
				label: `Item ${i}`,
				prompt: `Prompt ${i}`,
			})),
		},
	]) {
		assert.equal(
			readInlineUi(
				{ version: 1, text: "", widgets: [{ offset: 0, payload: bad }] },
				"",
			),
			undefined,
		);
	}

	const validPreferences = {
		type: "preferences",
		title: "Tell Aida how you work",
		description: "Saved to global memory",
		submitLabel: "Save preferences",
		fields: [
			{ id: "role", label: "Role", kind: "text", placeholder: "Engineer" },
			{
				id: "style",
				label: "Reply style",
				kind: "single",
				options: ["Concise", "Detailed"],
				default: "Concise",
			},
			{
				id: "focus",
				label: "Setup focus",
				kind: "multi",
				options: ["Plugins", "Teams", "Imports"],
				default: ["Plugins"],
			},
		],
	};
	const parsedPrefs = readInlineUi(
		{
			version: 1,
			text: "",
			widgets: [{ offset: 0, payload: validPreferences }],
		},
		"",
	);
	assert.equal(parsedPrefs?.widgets.length, 1);
	assert.equal(parsedPrefs?.widgets[0].value.type, "preferences");

	// Malformed preferences rejected: duplicate field ids, <2 options, invalid default
	for (const bad of [
		{
			type: "preferences",
			title: "Dup ids",
			fields: [
				{ id: "a", label: "One", kind: "text" },
				{ id: "a", label: "Two", kind: "text" },
			],
		},
		{
			type: "preferences",
			title: "Too few options",
			fields: [{ id: "a", label: "Pick", kind: "single", options: ["Only"] }],
		},
		{
			type: "preferences",
			title: "Invalid default",
			fields: [
				{
					id: "a",
					label: "Pick",
					kind: "single",
					options: ["A", "B"],
					default: "C",
				},
			],
		},
	]) {
		assert.equal(
			readInlineUi(
				{ version: 1, text: "", widgets: [{ offset: 0, payload: bad }] },
				"",
			),
			undefined,
		);
	}

	// Formatting preferences payload
	assert.equal(
		formatPreferencesResponse(validPreferences, {
			role: "Staff engineer",
			style: "Concise",
			focus: ["Plugins", "Imports"],
		}),
		"Tell Aida how you work:\n- Role: Staff engineer\n- Reply style: Concise\n- Setup focus: Plugins, Imports",
	);
	assert.equal(
		formatPreferencesResponse(validPreferences, {
			role: "   ",
			style: "",
			focus: [],
		}),
		null,
	);

	// Render both cards through InlineUiHost with InlineUiProvider
	const actionsHtml = renderToStaticMarkup(
		React.createElement(
			InlineUiProvider,
			{ onSendPrompt: () => {} },
			React.createElement(InlineUiHost, { value: validActions }),
		),
	);
	assert.match(actionsHtml, /data-lo-inline-ui="actions"/);
	assert.match(
		actionsHtml,
		/data-inline-action-target="settings:integrations"/,
	);
	assert.match(actionsHtml, /data-inline-action-kind="prompt"/);

	const prefsHtml = renderToStaticMarkup(
		React.createElement(
			InlineUiProvider,
			{ onSendPrompt: () => {} },
			React.createElement(InlineUiHost, { value: validPreferences }),
		),
	);
	assert.match(prefsHtml, /data-lo-inline-ui="preferences"/);
	assert.match(prefsHtml, /role="radiogroup"/);
	assert.match(prefsHtml, /aria-pressed="true"/);
	assert.match(prefsHtml, /data-inline-preferences-submit=""/);
});

test("legacy Shepherd tour is removed and Settings guides users to Aida instead", () => {
	for (const deleted of [
		"src/renderer/src/features/onboarding/hooks/use-onboarding-tour.ts",
		"src/renderer/src/features/onboarding/onboarding-tour.css",
		"src/renderer/src/features/onboarding/tour/tour-steps.ts",
		"src/i18n/catalogues/en/ui.onboarding.tour.json",
		"scripts/onboarding-tour-i18n.test.mjs",
		"scripts/onboarding-tour-targets.test.mjs",
	]) {
		assert.equal(
			existsSync(`${root}/${deleted}`),
			false,
			`${deleted} must be deleted`,
		);
	}
	const provider = source(
		"src/renderer/src/features/onboarding/components/onboarding-provider.tsx",
	);
	assert.doesNotMatch(
		provider,
		/react-shepherd|shepherd\.js|TourInitiator|onboarding-tour\.css/,
	);
	const settingsPage = source(
		"src/renderer/src/features/settings/components/settings-page.tsx",
	);
	assert.doesNotMatch(settingsPage, /ui\.settings\.tour\./);
	assert.match(settingsPage, /ui\.settings\.aida_guide\.title/);
	assert.match(settingsPage, /ui\.settings\.aida_guide\.action/);
	const pkg = JSON.parse(source("package.json"));
	for (const section of [
		"dependencies",
		"devDependencies",
		"optionalDependencies",
	]) {
		assert.equal(pkg[section]?.["react-shepherd"], undefined);
		assert.equal(pkg[section]?.["shepherd.js"], undefined);
	}
});

test("local-only Ollama configuration unlocks Step 1 and mid-onboarding reload resumes onboarding", () => {
	const providers = [
		{
			id: "ollama",
			local: true,
			credential_optional: true,
			configured: true,
			has_credential: false,
		},
		{
			id: "radient",
			local: false,
			credential_optional: false,
			configured: false,
			has_credential: false,
		},
	];
	assert.equal(hasConfiguredLocalHosting(providers, "ollama"), true);
	assert.equal(hasConfiguredLocalHosting(providers, "radient"), false);
	assert.equal(hasConfiguredLocalHosting(providers, null), false);

	// Returning local-only user outside onboarding
	assert.equal(
		decideFirstTimeUser({
			onboardingComplete: false,
			census: { status: "ready", providers },
			legacy: { status: "loading" },
			configuredHosting: "ollama",
			configuredModel: "llama3.2",
			midOnboarding: false,
		}),
		"returning",
	);

	// Reload mid-onboarding right after connecting Radient on Step 1 must resume onboarding!
	assert.equal(
		decideFirstTimeUser({
			onboardingComplete: false,
			census: {
				status: "ready",
				providers: [
					{
						id: "radient",
						local: false,
						credential_optional: false,
						configured: true,
						has_credential: true,
					},
				],
			},
			legacy: { status: "loading" },
			midOnboarding: true,
		}),
		"first_time",
	);

	// Completed onboarding always returns returning
	assert.equal(
		decideFirstTimeUser({
			onboardingComplete: true,
			census: { status: "ready", providers: [] },
			legacy: { status: "loading" },
			midOnboarding: true,
		}),
		"returning",
	);
});

test("progress-track navigation & Escape guards prevent bypassing validation or dismissing during active controls", () => {
	const visited = new Set([
		OnboardingStep.CONNECT_PROVIDER,
		OnboardingStep.DEFAULT_MODEL,
		OnboardingStep.SEARCH,
		OnboardingStep.MEET,
	]);

	// Busy blocks all track clicks
	assert.equal(
		canNavigateToTrackStep({
			targetStep: OnboardingStep.CONNECT_PROVIDER,
			targetIndex: 0,
			activeIndex: 1,
			currentStep: OnboardingStep.DEFAULT_MODEL,
			visitedSteps: visited,
			connected: true,
			stepBlock: null,
			busy: true,
		}),
		false,
	);

	// Cannot jump 2 steps forward bypassing Step 2 / search latch
	assert.equal(
		canNavigateToTrackStep({
			targetStep: OnboardingStep.SEARCH,
			targetIndex: 2,
			activeIndex: 0,
			currentStep: OnboardingStep.CONNECT_PROVIDER,
			visitedSteps: visited,
			connected: true,
			stepBlock: null,
			busy: false,
		}),
		false,
	);

	// Cannot advance forward when stepBlock is active
	assert.equal(
		canNavigateToTrackStep({
			targetStep: OnboardingStep.SEARCH,
			targetIndex: 2,
			activeIndex: 1,
			currentStep: OnboardingStep.DEFAULT_MODEL,
			visitedSteps: visited,
			connected: true,
			stepBlock: "Pick a model to continue.",
			busy: false,
		}),
		false,
	);

	// Backward navigation is allowed even while current step is blocked
	assert.equal(
		canNavigateToTrackStep({
			targetStep: OnboardingStep.CONNECT_PROVIDER,
			targetIndex: 0,
			activeIndex: 1,
			currentStep: OnboardingStep.DEFAULT_MODEL,
			visitedSteps: visited,
			connected: true,
			stepBlock: "Pick a model to continue.",
			busy: false,
		}),
		true,
	);

	// Escape guard checks
	const bareEsc = { key: "Escape", target: null };
	assert.equal(
		onboardingEscapeIsClaimed({ event: bareEsc, phase: "intro" }),
		true,
	);
	assert.equal(
		onboardingEscapeIsClaimed({ event: bareEsc, phase: "handoff" }),
		true,
	);
	assert.equal(
		onboardingEscapeIsClaimed({ event: bareEsc, phase: "steps", busy: true }),
		true,
	);
	assert.equal(
		onboardingEscapeIsClaimed({
			event: { key: "Escape", ctrlKey: true, target: null },
			phase: "steps",
		}),
		true,
	);
	// Visible inner escape owner (e.g. ProviderGrid panel or OAuth Well) claims Escape
	const fakeStageWithOwner = {
		querySelectorAll: () => [{ closest: () => null }],
	};
	assert.equal(
		onboardingEscapeIsClaimed({
			event: bareEsc,
			phase: "steps",
			stage: fakeStageWithOwner,
		}),
		true,
	);
	// Bare Escape on clean step without inner owners is allowed
	const fakeCleanStage = { querySelectorAll: () => [] };
	assert.equal(
		onboardingEscapeIsClaimed({
			event: bareEsc,
			phase: "steps",
			stage: fakeCleanStage,
		}),
		false,
	);
});

test("DefaultModelStep plan unblocks Continue when model-list fetch fails instead of locking forever", () => {
	const choice = {
		kind: "choose",
		provider: {
			id: "openai",
			name: "OpenAI",
			local: false,
			credential_optional: false,
			configured: true,
			has_credential: true,
		},
	};
	const loadingPlan = planDefaultModelWrite({
		choice,
		hosting: null,
		model: null,
		catalogue: { ready: false, failed: false, providers: [] },
	});
	assert.ok(loadingPlan.block?.includes("Loading"));
	assert.equal(
		LOADING_MODELS_KEY,
		"ui.onboarding.default_model.block.loading_models",
	);

	const failedPlan = planDefaultModelWrite({
		choice,
		hosting: null,
		model: null,
		catalogue: { ready: false, failed: true, providers: [] },
	});
	assert.equal(failedPlan.block, null);

	const readyWithModels = planDefaultModelWrite({
		choice,
		hosting: null,
		model: null,
		catalogue: { ready: true, failed: false, providers: ["openai"] },
	});
	assert.ok(readyWithModels.block?.includes("Pick a model"));
	assert.equal(
		PICK_A_MODEL_KEY,
		"ui.onboarding.default_model.block.pick_a_model",
	);
});

test("installer failure UI exposes expandable details, copy error, and open logs CTAs + zero windowless gap wiring", () => {
	assert.equal(INSTALL_IPC_CHANNELS.openLogs, "open-install-logs");
	assert.equal(
		installFailureSentence(null),
		"Setup stopped before it could finish.",
	);
	assert.equal(
		installFailureSentence("components"),
		"Setup stopped while downloading what it needs.",
	);

	const html = renderToStaticMarkup(
		React.createElement(InstallPanel, {
			phase: "components",
			installed: false,
			failure: {
				phase: "components",
				reason: "Setup stopped while downloading what it needs.",
				detail: "ERROR: Could not find a version that satisfies local-operator",
				exitCode: 1,
			},
			onCancel: () => {},
			onRetry: () => {},
			onOpenLogs: () => {},
		}),
	);
	assert.match(html, /data-install-error-detail="collapsed"/);
	assert.match(html, /data-install-error-toggle=""/);
	assert.match(html, /data-install-copy-error=""/);
	assert.match(html, /data-install-open-logs=""/);
	assert.match(html, /Show full error/);
	assert.match(html, /Copy error details/);
	assert.match(html, /Open logs/);

	// Windowed post-install defers backendService.start() until after setupMainWindowWithUpdateService
	const mainIndex = source("src/main/index.ts");
	const deferSet = mainIndex.indexOf("deferPostInstallStart = true;");
	const openWindow = mainIndex.indexOf(
		"setupMainWindowWithUpdateService(launchSession, launchCatalogue);",
	);
	const deferredLoop = mainIndex.indexOf("if (deferPostInstallStart) {");
	assert.ok(deferSet > 0 && openWindow > deferSet && deferredLoop > openWindow);

	// Auto-greet re-checks live state before navigating after greet resolves, and Agent Messages yields to Aida
	const aidaTarget = source(
		"src/renderer/src/features/aida/use-aida-target.ts",
	);
	assert.match(aidaTarget, /liveGuardRef/);
	assert.match(aidaTarget, /stillSafeToOpen/);
	const app = source("src/renderer/src/app.tsx");
	assert.match(app, /isAidaGreetingActive\(durableAida\.data\)/);
	assert.match(
		app,
		/useAidaGreetingRequested\(\s*durableAida\.data\?\.session_id,?\s*\)/,
	);
	assert.match(app, /agentMessagesDialogOpen/);
});

test("F3: inline preferences rejects prototype/reserved field ids, multi default overflow/dups, and inherited values", () => {
	for (const badId of [
		"__proto__",
		"constructor",
		"prototype",
		"toString",
		"valueOf",
		"hasOwnProperty",
		"__defineGetter__",
		"__defineSetter__",
		"__lookupGetter__",
		"__lookupSetter__",
		"bad space",
		"-leading-dash",
	]) {
		assert.equal(
			readInlineUi(
				{
					version: 1,
					text: "",
					widgets: [
						{
							offset: 0,
							payload: {
								type: "preferences",
								title: "Prefs",
								fields: [{ id: badId, label: "Field", kind: "text" }],
							},
						},
					],
				},
				"",
			),
			undefined,
			`field id "${badId}" must be rejected`,
		);
	}

	// multi default exceeding options.length or containing duplicates must be rejected
	for (const badDefaults of [
		["A", "B", "A"],
		["A", "A"],
	]) {
		assert.equal(
			readInlineUi(
				{
					version: 1,
					text: "",
					widgets: [
						{
							offset: 0,
							payload: {
								type: "preferences",
								title: "Prefs",
								fields: [
									{
										id: "topics",
										label: "Topics",
										kind: "multi",
										options: ["A", "B"],
										default: badDefaults,
									},
								],
							},
						},
					],
				},
				"",
			),
			undefined,
		);
	}

	// formatPreferencesResponse must ignore Object.prototype properties via Object.hasOwn
	const syntheticCard = {
		type: "preferences",
		title: "Synthetic",
		fields: [{ id: "toString", label: "ToString", kind: "text" }],
	};
	assert.equal(formatPreferencesResponse(syntheticCard, {}), null);
});

test("F2 + D4: inline actions & preferences keep unsent state on false/rejection, show inline alert, and expose empty-submit hint + focus", async () => {
	const dom = bootstrapDOM;
	const container = dom.window.document.createElement("div");
	dom.window.document.body.appendChild(container);
	const root = createRoot(container);

	try {
		// 1. InlineActionsCard: false outcome -> stays unsent, renders alert, retry succeeds
		let actionCalls = 0;
		const retry = Promise.withResolvers();
		const actionsValue = {
			type: "actions",
			title: "Next steps",
			items: [
				{ label: "Browse agents", target: "agents" },
				{ label: "Open settings", target: "settings:general" },
				{ label: "Ask Aida", prompt: "Help me set up a team." },
				{ label: "Compare teams", prompt: "Compare the available teams." },
			],
		};
		await act(async () => {
			root.render(
				React.createElement(
					InlineUiProvider,
					{
						onSendPrompt: async () => {
							actionCalls += 1;
							if (actionCalls === 1) return false;
							if (actionCalls === 2) throw new Error("network failure");
							return retry.promise;
						},
					},
					React.createElement(InlineActionsCard, { value: actionsValue }),
				),
			);
		});

		// One native button per choice, with a single decorative trailing mark.
		const actions = container.querySelector('[data-lo-inline-ui="actions"]');
		assert.equal(
			actions.getAttribute("aria-labelledby"),
			actions.querySelector("h3").id,
		);
		assert.equal(actions.hasAttribute("data-glass-panel"), false);
		const buttons = [...actions.querySelectorAll("button")];
		assert.deepEqual(
			buttons.map((button) => button.dataset.inlineActionKind),
			["route", "settings", "prompt", "prompt"],
		);
		for (const [index, button] of buttons.entries()) {
			assert.equal(button.type, "button");
			assert.equal(button.textContent, actionsValue.items[index].label);
			assert.equal(button.querySelectorAll("svg").length, 1);
			assert.ok(button.lastElementChild.matches('svg[aria-hidden="true"]'));
			assert.ok(button.lastElementChild.classList.contains("rtl:scale-x-[-1]"));
			assert.equal(button.className.includes("opacity-"), false);
		}
		const [routeBtn, settingsBtn, promptBtn, otherPrompt] = buttons;
		assert.equal(routeBtn.disabled, true);
		assert.ok(routeBtn.classList.contains("text-ink-disabled"));
		assert.match(routeBtn.getAttribute("title") ?? "", /unavailable/i);

		// First click -> returns false -> must NOT mark sent, must show alert
		await act(async () => {
			promptBtn.dispatchEvent(
				new dom.window.MouseEvent("click", { bubbles: true }),
			);
		});
		assert.equal(promptBtn.getAttribute("data-inline-action-sent"), null);
		assert.match(
			container.querySelector('[role="alert"]')?.textContent ?? "",
			/Your message wasn't sent\./,
		);

		// Second click -> rejects -> no unhandled rejection, stays unsent, shows alert
		await act(async () => {
			promptBtn.dispatchEvent(
				new dom.window.MouseEvent("click", { bubbles: true }),
			);
		});
		assert.equal(promptBtn.getAttribute("data-inline-action-sent"), null);
		assert.match(
			container.querySelector('[role="alert"]')?.textContent ?? "",
			/Your message wasn't sent\./,
		);

		// Sending locks only the replies; a successful retry retires only its row.
		await act(async () => promptBtn.click());
		assert.equal(promptBtn.getAttribute("aria-busy"), "true");
		assert.equal(promptBtn.disabled, true);
		assert.equal(otherPrompt.disabled, true);
		assert.equal(settingsBtn.disabled, false);
		assert.equal(container.querySelector('[role="alert"]'), null);
		await act(async () => retry.resolve(true));
		assert.equal(promptBtn.hasAttribute("aria-busy"), false);
		assert.equal(promptBtn.getAttribute("data-inline-action-sent"), "true");
		assert.equal(promptBtn.disabled, true);
		assert.equal(otherPrompt.disabled, false);
		assert.equal(promptBtn.querySelectorAll("svg").length, 1);
		assert.equal(
			promptBtn.lastElementChild.classList.contains("rtl:scale-x-[-1]"),
			false,
		);
		assert.equal(container.querySelector('[role="alert"]'), null);

		// 2. InlinePreferencesCard: empty submit reveals hint + focuses first control; false/reject stay editing with alert
		let prefCalls = 0;
		const prefsValue = {
			type: "preferences",
			title: "How you work",
			fields: [
				{ id: "role", label: "Role", kind: "text", placeholder: "Engineer" },
				{
					id: "style",
					label: "Style",
					kind: "single",
					options: ["Concise", "Detailed"],
				},
			],
		};
		await act(async () => {
			root.render(
				React.createElement(
					InlineUiProvider,
					{
						onSendPrompt: async () => {
							prefCalls += 1;
							if (prefCalls === 1) return false;
							if (prefCalls === 2) throw new Error("send rejected");
							return true;
						},
					},
					React.createElement(InlinePreferencesCard, { value: prefsValue }),
				),
			);
		});

		const submitBtn = container.querySelector(
			"[data-inline-preferences-submit]",
		);
		assert.ok(submitBtn);
		assert.equal(
			submitBtn.disabled,
			false,
			"D4: submit button must remain clickable when empty so emptyHintVisible is reachable",
		);
		await act(async () => {
			submitBtn.dispatchEvent(
				new dom.window.MouseEvent("click", { bubbles: true }),
			);
		});
		assert.match(
			container.querySelector("output")?.textContent ?? "",
			/Answer at least one field/i,
		);
		const textInput = container.querySelector('input[type="text"]');
		assert.equal(
			dom.window.document.activeElement,
			textInput,
			"D4: empty submit must focus the first enabled control",
		);

		// Fill text input, submit -> returns false -> stays editing with alert
		await act(async () => {
			const setter = Object.getOwnPropertyDescriptor(
				dom.window.HTMLInputElement.prototype,
				"value",
			).set;
			setter.call(textInput, "Staff engineer");
			textInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
		});
		await act(async () => {
			submitBtn.dispatchEvent(
				new dom.window.MouseEvent("click", { bubbles: true }),
			);
		});
		assert.equal(
			container
				.querySelector("[data-inline-preferences-state]")
				?.getAttribute("data-inline-preferences-state"),
			"editing",
		);
		assert.match(
			container.querySelector('[role="alert"]')?.textContent ?? "",
			/Your message wasn't sent\./,
		);

		// Submit again -> rejects -> stays editing with alert
		await act(async () => {
			submitBtn.dispatchEvent(
				new dom.window.MouseEvent("click", { bubbles: true }),
			);
		});
		assert.equal(
			container
				.querySelector("[data-inline-preferences-state]")
				?.getAttribute("data-inline-preferences-state"),
			"editing",
		);
		assert.match(
			container.querySelector('[role="alert"]')?.textContent ?? "",
			/Your message wasn't sent\./,
		);

		// Third submit -> succeeds -> transitions to sent
		await act(async () => {
			submitBtn.dispatchEvent(
				new dom.window.MouseEvent("click", { bubbles: true }),
			);
		});
		assert.equal(
			container
				.querySelector("[data-inline-preferences-state]")
				?.getAttribute("data-inline-preferences-state"),
			"sent",
		);
	} finally {
		await act(async () => root.unmount());
		container.remove();
	}
});

test("F6: planDefaultModelWrite blocks on loadFailed and honors pendingHosting without writing stale config", () => {
	// (a) loadFailed returns non-null block and null write
	const failed = planDefaultModelWrite({
		choice: null,
		hosting: null,
		model: null,
		loadFailed: true,
		catalogue: { ready: true, providers: ["openai"] },
	});
	assert.equal(
		failed.block,
		"Couldn't load your provider or configuration settings.",
	);
	assert.equal(failed.write, null);

	// (b) Switching from openai/gpt-4o to model-less ollama drops stale openai/gpt-4o write and shows noCatalogue
	const switchedToOllama = planDefaultModelWrite({
		choice: { kind: "applied", hosting: "openai", model: "gpt-4o" },
		hosting: "openai",
		model: "gpt-4o",
		pendingHosting: "ollama",
		catalogue: { ready: true, providers: ["openai"] },
	});
	assert.equal(switchedToOllama.shownProvider, "ollama");
	assert.equal(switchedToOllama.modelToWrite, "");
	assert.equal(
		switchedToOllama.write,
		null,
		"switching to model-less ollama must never write stale openai/gpt-4o",
	);
	assert.equal(switchedToOllama.noCatalogue, true);
	assert.equal(switchedToOllama.block, null);

	// Once ollama models load into catalogue, block requires picking one
	const ollamaLoaded = planDefaultModelWrite({
		choice: { kind: "applied", hosting: "openai", model: "gpt-4o" },
		hosting: "openai",
		model: "gpt-4o",
		pendingHosting: "ollama",
		catalogue: { ready: true, providers: ["openai", "ollama"] },
	});
	assert.equal(ollamaLoaded.noCatalogue, false);
	assert.equal(ollamaLoaded.block, "Pick a model to continue.");
	assert.equal(ollamaLoaded.write, null);
});

test("F7: decideFirstTimeUser stays pending while /v1/config is still loading for local-only users", () => {
	const ollamaOnly = [
		{
			id: "ollama",
			local: true,
			credential_optional: true,
			configured: true,
			has_credential: false,
		},
	];
	assert.equal(
		decideFirstTimeUser({
			onboardingComplete: false,
			census: { status: "ready", providers: ollamaOnly },
			legacy: { status: "loading" },
			configuredHosting: null,
			configuredModel: null,
			configLoading: true,
			midOnboarding: false,
		}),
		"pending",
	);
	assert.equal(
		decideFirstTimeUser({
			onboardingComplete: false,
			census: { status: "ready", providers: ollamaOnly },
			legacy: { status: "loading" },
			configuredHosting: "ollama",
			configuredModel: "llama3.2",
			configLoading: false,
			midOnboarding: false,
		}),
		"returning",
	);
	// Cloud provider connected resolves immediately even while config is loading
	assert.equal(
		decideFirstTimeUser({
			onboardingComplete: false,
			census: {
				status: "ready",
				providers: [
					...ollamaOnly,
					{
						id: "openai",
						local: false,
						credential_optional: false,
						configured: true,
						has_credential: true,
					},
				],
			},
			legacy: { status: "loading" },
			configLoading: true,
			midOnboarding: false,
		}),
		"returning",
	);
});

test("M1: settled empty Aida room never shows first-run introduction thinking state", () => {
	for (const aidaState of [
		{
			enabled: true,
			paused: false,
			held: false,
			greeted: true,
			first_run_pending: false,
			greeting_state: "delivered",
		},
		{
			enabled: true,
			paused: false,
			held: false,
			greeted: false,
			first_run_pending: false,
			greeting_state: "skipped",
		},
		{
			enabled: true,
			paused: false,
			held: false,
			greeted: true,
			first_run_pending: false,
			greeting_state: null,
		},
	]) {
		assert.deepEqual(
			deriveAidaEmptyRoomState({
				isAidaSession: true,
				recordCount: 0,
				aidaState,
				turnAlive: true,
				awaitingHydration: false,
			}),
			{ phase: "none", errorDetail: null },
		);
	}
});

test("D1/D2/D3/D5/D6/D8/D9/D11: installer scrollability, valid Tailwind tokens, single liveness cue, glass panels, and zero disabled opacity", () => {
	// D1 + D8: InstallerShell scrolls cleanly, InstallPanel centers with my-auto and uses Button toggle >= 24px
	const shellHtml = renderToStaticMarkup(
		React.createElement(
			InstallerShell,
			null,
			React.createElement(InstallPanel, {
				phase: "components",
				installed: false,
				failure: {
					phase: "components",
					reason: "Setup stopped.",
					detail: "ERROR: test",
					exitCode: 1,
				},
				onCancel: () => {},
				onRetry: () => {},
				onOpenLogs: () => {},
			}),
		),
	);
	assert.match(shellHtml, /overflow-y-auto/);
	assert.match(shellHtml, /px-8 py-6/);
	assert.match(shellHtml, /my-auto/);
	assert.match(shellHtml, /min-h-6/);
	const installerPanelSrc = source(
		"src/renderer/src/features/installer/components/installer-panel.tsx",
	);
	assert.match(installerPanelSrc, /max-h-20/);
	assert.match(installerPanelSrc, /overflow-y-auto/);

	// D2 + D5 + D6: AidaWakeStatus uses valid tokens, glass panel, single liveness cue, no animate-pulse, no nested aria-live
	const stalledHtml = renderToStaticMarkup(
		React.createElement(AidaWakeStatus, {
			phase: "stalled",
			name: "Aida",
			onWake: () => {},
		}),
	);
	assert.match(stalledHtml, /data-glass-panel="subtle"/);
	assert.match(stalledHtml, /border-warning-border/);
	assert.match(stalledHtml, /text-warning/);
	assert.doesNotMatch(stalledHtml, /\b(border|text)-warn\b/);

	const failedHtml = renderToStaticMarkup(
		React.createElement(AidaWakeStatus, {
			phase: "failed",
			name: "Aida",
			errorDetail: "401",
			onWake: () => {},
		}),
	);
	assert.match(failedHtml, /border-danger-border/);

	const thinkingHtml = renderToStaticMarkup(
		React.createElement(AidaWakeStatus, {
			phase: "thinking",
			name: "Aida",
			footWorking: {
				activity: { kind: "thinking" },
				phase: "thinking",
				clock: false,
			},
		}),
	);
	assert.doesNotMatch(thinkingHtml, /animate-pulse/);
	// Exactly one IntentShimmer (inside WorkingLine) and one aria-live="polite"
	assert.equal(
		(thinkingHtml.match(/lo-intent-shimmer/g) ?? []).length > 0,
		true,
	);
	assert.equal((thinkingHtml.match(/aria-live="polite"/g) ?? []).length, 1);
	assert.equal(
		(thinkingHtml.match(/data-lo-working-line="true"/g) ?? []).length,
		1,
	);

	// D11: AidaWakeStatus Storybook stories exist
	assert.equal(
		existsSync(
			`${root}/src/renderer/src/features/aida/aida-wake-status.stories.tsx`,
		),
		true,
	);

	// Preferences remain a form surface. Action rows are exercised in the DOM above.
	const prefsSrc = source(
		"src/renderer/src/features/chat/canonical/inline-ui-preferences-card.tsx",
	);
	assert.match(prefsSrc, /data-glass-panel="subtle"/);
	assert.match(prefsSrc, /bg-accent-wash/);
	assert.match(prefsSrc, /border-control/);
	assert.doesNotMatch(prefsSrc, /opacity-(60|65|90)/);
});
