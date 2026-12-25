/**
 * The onboarding copy contract, in four executable layers.
 *
 * WHY IT IS SHAPED THIS WAY (rounds R1-1 and R2): candidate copies of this
 * contract used whole-file substring searches, proximity look-backs and
 * placeholder checks against their own expected string - none of them BIND.
 * A comment can satisfy a substring; a moved or reversed branch can satisfy
 * proximity; a parameter object can be absent while its key is present. Each
 * such counterexample passed that shape, so this file uses the shapes that
 * kill them:
 *
 *   1. VALUE PINS - all 47 committed English sentences, stated inline, never
 *      read from the catalogue as their own oracle. The key set is closed.
 *   2. CALL-SITE BINDING lives in `scripts/i18n/check-strings.test.mjs`:
 *      the binding contract (real `t()` call nodes, exact producers, branch
 *      arms, live anchor) reuses that suite's existing `fixtureApi.snapshot`.
 *      This file stays API-free: pins and render. The relocation is NOT a
 *      demonstrated CI cure or causal diagnosis: the Linux Desktop job still
 *      exceeded its execution ceiling with this structure (#1002).
 *   3. LIVE RENDER - the shipped components, bundled with the repo's own
 *      esbuild and rendered with the real React server renderer (the pattern
 *      QA's independent probe established): the full committed sentences come
 *      out of the actual render, with no extra fragments; the anchor's `href`
 *      attribute and caption come off the rendered markup; the summary names
 *      the brand its producer computes; parameters render as escaped text,
 *      never markup.
 *
 * WHAT IT CANNOT PROVE: geometry, interaction, non-English locales, or the
 * full app around these components (SSR of the components in a fixture, not
 * the App). Those remain the render suites', QA's and the design round's.
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { UNGATED_JOBS } from "./ci-scope.mjs";
import {
	BASE as DIAGNOSTIC_BASE,
	classify,
	safeArgv,
	validOutput,
	validPath,
	validSha,
} from "./onboarding-desktop-diagnostic.mjs";

const CATALOGUE = "src/i18n/catalogues/en/ui.onboarding.json";
const BASE = "src/renderer/src/features/onboarding/components/";

/** key -> [committed English (byte-exact), wiring file]. */
const CONTRACT = [
	[
		"ui.onboarding.default_model.block.loading_models",
		"Loading the model list…",
		"steps/default-model-plan.ts",
	],
	[
		"ui.onboarding.default_model.block.pick_a_model",
		"Pick a model to continue.",
		"steps/default-model-plan.ts",
	],
	[
		"ui.onboarding.default_model.change",
		"Change",
		"steps/default-model-step.tsx",
	],
	[
		"ui.onboarding.default_model.connected_pick",
		"{brand} is connected. Pick the model new chats should use.",
		"steps/default-model-step.tsx",
	],
	[
		"ui.onboarding.default_model.custom_hint",
		"You can also type a model ID directly in the model field below.",
		"steps/default-model-step.tsx",
	],
	[
		"ui.onboarding.default_model.empty_helper",
		"No providers are connected yet. Go back a step to connect one.",
		"steps/default-model-step.tsx",
	],
	[
		"ui.onboarding.default_model.error.load_failed",
		"Couldn't load your provider or configuration settings.",
		"steps/default-model-step.tsx",
	],
	[
		"ui.onboarding.default_model.error.models_failed",
		"Couldn't load the model list. Retry loading models, or type a model ID directly below.",
		"steps/default-model-step.tsx",
	],
	[
		"ui.onboarding.default_model.error.retry",
		"Retry",
		"steps/default-model-step.tsx",
	],
	[
		"ui.onboarding.default_model.error.retry_models",
		"Retry loading models",
		"steps/default-model-step.tsx",
	],
	[
		"ui.onboarding.default_model.fallback_name",
		"{brand}'s default model",
		"steps/default-model-step.tsx",
	],
	[
		"ui.onboarding.default_model.intro",
		"New chats start with this model. Each agent can use a different one.",
		"onboarding-modal.tsx",
	],
	[
		"ui.onboarding.default_model.loading",
		"Loading your models",
		"steps/default-model-step.tsx",
	],
	[
		"ui.onboarding.default_model.none_connected",
		"No provider is connected yet. Go back to connect one, or skip setup and connect one later from the chat.",
		"steps/default-model-step.tsx",
	],
	[
		"ui.onboarding.default_model.nothing_saved",
		"Nothing will be saved: your Local Operator can't list {brand} models yet, so setup finishes without a default model. Pick one in Settings before your first message.",
		"steps/default-model-step.tsx",
	],
	[
		"ui.onboarding.default_model.provider_fallback",
		"this provider's",
		"steps/default-model-step.tsx",
	],
	[
		"ui.onboarding.default_model.refresh_models",
		"Refresh models",
		"steps/default-model-step.tsx",
	],
	[
		"ui.onboarding.default_model.tag.applied",
		"your default",
		"steps/default-model-step.tsx",
	],
	[
		"ui.onboarding.default_model.tag.suggested",
		"suggested for your account",
		"steps/default-model-step.tsx",
	],
	[
		"ui.onboarding.intro.skip_hint",
		"Press any key to continue",
		"onboarding-dialog.tsx",
	],
	[
		"ui.onboarding.intro.subtitle",
		"Your base of operations for agents that get real work done.",
		"onboarding-dialog.tsx",
	],
	[
		"ui.onboarding.intro.title",
		"Welcome to Local Operator",
		"onboarding-dialog.tsx",
	],
	[
		"ui.onboarding.meet.action.opening",
		"Opening {name}…",
		"onboarding-modal.tsx",
	],
	[
		"ui.onboarding.meet.done",
		"She's your chief of staff. Her conversation is one keystroke away in the sidebar.",
		"steps/meet-aida-step.tsx",
	],
	["ui.onboarding.meet.error.retry_status", "Retry", "onboarding-modal.tsx"],
	[
		"ui.onboarding.meet.error.status_failed",
		"Couldn't check {name}'s status. You can retry checking or try meeting her now.",
		"onboarding-modal.tsx",
	],
	[
		"ui.onboarding.meet.error.title",
		"Couldn't open {name} just now.",
		"onboarding-modal.tsx",
	],
	["ui.onboarding.meet.error.try_again", "Try again", "onboarding-modal.tsx"],
	[
		"ui.onboarding.meet.owed",
		"She's your chief of staff. She'll say hello, ask what to call you, and show you around.",
		"steps/meet-aida-step.tsx",
	],
	["ui.onboarding.modal.action.back", "Back", "onboarding-modal.tsx"],
	["ui.onboarding.modal.action.continue", "Continue", "onboarding-modal.tsx"],
	["ui.onboarding.modal.action.finish", "Finish", "onboarding-modal.tsx"],
	["ui.onboarding.modal.action.meet", "Meet {name}", "onboarding-modal.tsx"],
	[
		"ui.onboarding.modal.action.skip_for_now",
		"Skip for now",
		"onboarding-modal.tsx",
	],
	[
		"ui.onboarding.modal.action.skip_to_chat",
		"Skip to chat",
		"onboarding-modal.tsx",
	],
	[
		"ui.onboarding.modal.error.aida_open_failed",
		"{name}'s conversation could not be opened just now. Try again, or skip to chat.",
		"onboarding-modal.tsx",
	],
	[
		"ui.onboarding.modal.step_of",
		"Step {current, number, ::group-off} of {total, number, ::group-off}",
		"onboarding-modal.tsx",
	],
	[
		"ui.onboarding.modal.steps_total",
		"{total, plural, one {{total, number, ::group-off} step} other {{total, number, ::group-off} steps}}",
		"onboarding-modal.tsx",
	],
	[
		"ui.onboarding.modal.title.connect_provider",
		"Sign in to get started",
		"onboarding-modal.tsx",
	],
	[
		"ui.onboarding.modal.title.default_model",
		"Pick your default model",
		"onboarding-modal.tsx",
	],
	[
		"ui.onboarding.modal.title.fallback",
		"First-time setup",
		"onboarding-modal.tsx",
	],
	["ui.onboarding.modal.title.meet", "Meet {name}", "onboarding-modal.tsx"],
	["ui.onboarding.modal.title.search", "Web search", "onboarding-modal.tsx"],
	[
		"ui.onboarding.search.block.radient",
		"Finish signing in to Radient, or choose Free.",
		"steps/search-api-step.tsx",
	],
	[
		"ui.onboarding.search.each_key_saved",
		"Each key is saved on your device as soon as you leave its field.",
		"steps/search-api-step.tsx",
	],
	[
		"ui.onboarding.search.intro",
		"Agents look things up while they work, like today's prices or this week's news.",
		"onboarding-modal.tsx",
	],
	["ui.onboarding.search.mode.free", "Free", "steps/search-api-step.tsx"],
	[
		"ui.onboarding.search.mode.free_detail",
		"Shared search services. No key needed. Can be slower at busy times.",
		"steps/search-api-step.tsx",
	],
	[
		"ui.onboarding.search.mode.keys",
		"Add your own search API keys",
		"steps/search-api-step.tsx",
	],
	[
		"ui.onboarding.search.mode.keys_detail",
		"SerpApi, Tavily, Brave and others.",
		"steps/search-api-step.tsx",
	],
	[
		"ui.onboarding.search.mode.label",
		"Search setup",
		"steps/search-api-step.tsx",
	],
	[
		"ui.onboarding.search.mode.not_needed",
		"Not needed with Radient",
		"steps/search-api-step.tsx",
	],
	[
		"ui.onboarding.search.mode.radient",
		"Radient account",
		"steps/search-api-step.tsx",
	],
	[
		"ui.onboarding.search.mode.radient_action",
		"Sign in with Radient",
		"steps/search-api-step.tsx",
	],
	[
		"ui.onboarding.search.mode.radient_detail",
		"Sign in or create an account for higher-volume search, plus smart skill and tool picks, automatic model fallbacks and cost-aware routing.",
		"steps/search-api-step.tsx",
	],
	[
		"ui.onboarding.search.mode.radient_done",
		"Radient search is on",
		"steps/search-api-step.tsx",
	],
	[
		"ui.onboarding.search.mode.radient_done_detail",
		"No keys needed. Your agents now get the other Radient benefits too.",
		"steps/search-api-step.tsx",
	],
	[
		"ui.onboarding.search.recommended",
		"Recommended",
		"steps/search-api-step.tsx",
	],
	[
		"ui.onboarding.search.row.get_your",
		"Get your {name}",
		"steps/search-api-step.tsx",
	],
	[
		"ui.onboarding.search.row.not_saved",
		"Not saved — {message}",
		"steps/search-api-step.tsx",
	],
	[
		"ui.onboarding.search.row.placeholder",
		"Paste your API key",
		"steps/search-api-step.tsx",
	],
	["ui.onboarding.search.row.retry", "Retry", "steps/search-api-step.tsx"],
	["ui.onboarding.search.row.save", "Save", "steps/search-api-step.tsx"],
	[
		"ui.onboarding.search.row.save_failed",
		"The key could not be saved.",
		"steps/search-api-step.tsx",
	],
	["ui.onboarding.search.row.saved", "Saved", "steps/search-api-step.tsx"],
	[
		"ui.onboarding.search.row.saving",
		"Saving {name}",
		"steps/search-api-step.tsx",
	],
	[
		"ui.onboarding.signin.announce_connected",
		"{brand} connected.",
		"steps/connect-provider-step.tsx",
	],
	[
		"ui.onboarding.signin.auth_unavailable.detail",
		"Restart or update Local Operator's backend, or skip setup and add API keys in Settings.",
		"steps/connect-provider-step.tsx",
	],
	[
		"ui.onboarding.signin.auth_unavailable.open_settings",
		"Open Settings",
		"steps/connect-provider-step.tsx",
	],
	[
		"ui.onboarding.signin.auth_unavailable.title",
		"In-app sign-in isn't available with this backend version.",
		"steps/connect-provider-step.tsx",
	],
	[
		"ui.onboarding.signin.chatgpt.action",
		"Log in with ChatGPT",
		"steps/connect-provider-step.tsx",
	],
	[
		"ui.onboarding.signin.claude.action",
		"Log in with Claude",
		"steps/connect-provider-step.tsx",
	],
	[
		"ui.onboarding.signin.connected",
		"Connected",
		"steps/connect-provider-step.tsx",
	],
	[
		"ui.onboarding.signin.divider",
		"or sign in with an account",
		"steps/connect-provider-step.tsx",
	],
	[
		"ui.onboarding.signin.error.detail",
		"Setup needs it to sign you in. It usually starts within a few seconds.",
		"steps/connect-provider-step.tsx",
	],
	[
		"ui.onboarding.signin.error.retry",
		"Retry",
		"steps/connect-provider-step.tsx",
	],
	[
		"ui.onboarding.signin.error.title",
		"Couldn't reach Local Operator's server.",
		"steps/connect-provider-step.tsx",
	],
	[
		"ui.onboarding.signin.kimi.meta",
		"Sign in with your Kimi account or add an API key",
		"steps/connect-provider-step.tsx",
	],
	[
		"ui.onboarding.signin.kimi.title",
		"Kimi Code",
		"steps/connect-provider-step.tsx",
	],
	[
		"ui.onboarding.signin.loading",
		"Loading sign-in options…",
		"steps/connect-provider-step.tsx",
	],
	[
		"ui.onboarding.signin.more",
		"Other ways to connect",
		"steps/connect-provider-step.tsx",
	],
	[
		"ui.onboarding.signin.more_detail",
		"Accounts, API keys, local models",
		"steps/connect-provider-step.tsx",
	],
	[
		"ui.onboarding.signin.openrouter.meta",
		"Sign in with OpenRouter or add an API key",
		"steps/connect-provider-step.tsx",
	],
	[
		"ui.onboarding.signin.radient.action",
		"Continue with Radient",
		"steps/connect-provider-step.tsx",
	],
	[
		"ui.onboarding.signin.radient.action_add",
		"Add Radient",
		"steps/connect-provider-step.tsx",
	],
	[
		"ui.onboarding.signin.radient.benefit.fallbacks",
		"Automatic model fallbacks",
		"steps/connect-provider-step.tsx",
	],
	[
		"ui.onboarding.signin.radient.benefit.routing",
		"Cost-aware model routing",
		"steps/connect-provider-step.tsx",
	],
	[
		"ui.onboarding.signin.radient.benefit.search",
		"Optimized web search",
		"steps/connect-provider-step.tsx",
	],
	[
		"ui.onboarding.signin.radient.benefit.skills",
		"Smart skill and tool picks",
		"steps/connect-provider-step.tsx",
	],
	[
		"ui.onboarding.signin.radient.credit",
		"Eligible new accounts can claim free credit.",
		"steps/connect-provider-step.tsx",
	],
	[
		"ui.onboarding.signin.radient.eyebrow",
		"Recommended",
		"steps/connect-provider-step.tsx",
	],
	[
		"ui.onboarding.signin.radient.eyebrow_in_addition",
		"Recommended in addition",
		"steps/connect-provider-step.tsx",
	],
	[
		"ui.onboarding.signin.radient.eyebrow_signed_in",
		"Signed in",
		"steps/connect-provider-step.tsx",
	],
	[
		"ui.onboarding.signin.radient.nudge",
		"Keep using {brands}, and add Radient for higher-volume search, smart tool picks and automatic fallbacks.",
		"steps/connect-provider-step.tsx",
	],
	[
		"ui.onboarding.signin.subscriptions_note",
		"Uses your ChatGPT Plus or Pro, or Claude Pro or Max plan. No extra charge.",
		"steps/connect-provider-step.tsx",
	],
	[
		"ui.onboarding.signin.subtitle",
		"Radient powers your agents with smarter tools, search and model fallbacks. Bring your ChatGPT or Claude plan along too.",
		"onboarding-modal.tsx",
	],
	[
		"ui.onboarding.signin.subtitle_connected",
		"You're connected. Add another account, or continue.",
		"onboarding-modal.tsx",
	],
	[
		"ui.onboarding.signin.subtitle_radient_connected",
		"Radient is powering your agents. Bring your ChatGPT or Claude plan too, or continue.",
		"onboarding-modal.tsx",
	],
	[
		"ui.onboarding.signin.title",
		"Build your base of agent operations",
		"onboarding-modal.tsx",
	],
	[
		"ui.onboarding.signin.title_connected",
		"Your base of operations is ready",
		"onboarding-modal.tsx",
	],
	[
		"ui.onboarding.signin.waiting",
		"Waiting for browser",
		"steps/connect-provider-step.tsx",
	],
];

/**
 * key -> [[parameter name, exact producer expression source]] for the 14
 * parameterised messages. The expressions are the committed call-site
 * producers, compared as AST slices with whitespace normalised: a comment
 * decoy cannot satisfy a node, and a same-shape wrong producer (a different
 * `brandOf(...)` argument) is a different node.
 */
const PARAM_SITES = [
	["ui.onboarding.modal.title.meet", [["name", "aidaName"]]],
	["ui.onboarding.modal.action.meet", [["name", "aidaName"]]],
	["ui.onboarding.meet.action.opening", [["name", "aidaName"]]],
	["ui.onboarding.meet.error.title", [["name", "aidaName"]]],
	["ui.onboarding.meet.error.status_failed", [["name", "aidaName"]]],
	["ui.onboarding.modal.error.aida_open_failed", [["name", "aidaName"]]],
	[
		"ui.onboarding.modal.step_of",
		[
			["current", "activeIndex + 1"],
			["total", "sequence.length"],
		],
	],
	["ui.onboarding.modal.steps_total", [["total", "sequence.length"]]],
	["ui.onboarding.signin.radient.nudge", [["brands", "listFormat(brands)"]]],
	[
		"ui.onboarding.signin.announce_connected",
		[["brand", "accountNameOf(row)"]],
	],
	[
		"ui.onboarding.default_model.connected_pick",
		[["brand", "brandOf(choice.provider)"]],
	],
	[
		"ui.onboarding.default_model.fallback_name",
		[["brand", "choice.provider ? brandOf(choice.provider) : choice.hosting"]],
	],
	[
		"ui.onboarding.default_model.nothing_saved",
		[
			[
				"brand",
				'shownRow ? brandOf(shownRow) : t("ui.onboarding.default_model.provider_fallback")',
			],
		],
	],
	["ui.onboarding.search.row.not_saved", [["message", "message"]]],
	["ui.onboarding.search.row.saving", [["name", "credential.name"]]],
	["ui.onboarding.search.row.get_your", [["name", "credential.name"]]],
];

/** The step names that flow through the modal's `trackTitle` table. */
const TABLE_KEYS = [
	"ui.onboarding.modal.title.connect_provider",
	"ui.onboarding.modal.title.default_model",
	"ui.onboarding.modal.title.search",
	"ui.onboarding.modal.title.meet",
];

const PLAN_KEYS = {
	"ui.onboarding.default_model.block.pick_a_model": "PICK_A_MODEL_KEY",
	"ui.onboarding.default_model.block.loading_models": "LOADING_MODELS_KEY",
};

const value = (key) => CONTRACT.find(([k]) => k === key)[1];

// Diagnostic evidence belongs to this contract, not to the product: these
// small invariants protect its optional Linux comparison without changing any
// copy/AST/render predicate. The selected Linux workload excludes these tests.
test("diagnostic inputs and result classifications fail closed", () => {
	assert.equal(validSha(DIAGNOSTIC_BASE), DIAGNOSTIC_BASE);
	for (const sha of [
		"HEAD",
		"-h",
		`${DIAGNOSTIC_BASE};echo bad`,
		"0".repeat(39),
	]) {
		assert.throws(() => validSha(sha));
	}
	assert.equal(
		validPath("scripts/i18n/check-strings.test.mjs"),
		"scripts/i18n/check-strings.test.mjs",
	);
	for (const path of [
		"../package.json",
		"/absolute",
		"--help",
		"scripts/../secret",
		"scripts/x\n",
	]) {
		assert.throws(() => validPath(path));
	}
	assert.throws(() => validOutput(process.cwd(), tmpdir()));
	assert.throws(() =>
		validOutput(join(process.cwd(), "diagnostic-output"), process.cwd()),
	);
	assert.throws(() =>
		validOutput(join(tmpdir(), "..", "wrong-root", "trace"), tmpdir()),
	);
	assert.deepEqual(
		safeArgv([
			"/usr/bin/node",
			"--token=private",
			"--test-name-pattern=secret",
		]),
		["node", "[redacted]", "--test-name-pattern=[selected]"],
	);
	assert.equal(classify(0, null, false, null, true), "completed");
	assert.equal(classify(0, null, false, null, false), "missing-summary");
	assert.equal(
		classify(1, null, false, null, false),
		"assertion-or-launch-failure",
	);
	assert.equal(classify(137, null, false, null, false), "unattributed-sigkill");
	assert.equal(classify(137, null, false, null, false, true), "memory-bound");
	assert.equal(classify(0, null, true, null, true), "wall-bound");
	assert.equal(classify(0, null, false, "SIGTERM", true), "interrupted");
});

const WIRED_SHARD_COMMAND =
	'node scripts/desktop-test-shards.mjs run --head "$DESKTOP_REQUESTED_HEAD" --checkout "$CHECKOUT_SHA" --index "$DESKTOP_SHARD_INDEX" > /tmp/desktop-tests.log 2>&1 || SUITE_RC=$?';
const DESKTOP_SUPERVISOR_STATE =
	'"${{ runner.temp }}/desktop-supervisor-${{ matrix.shard }}"';
const DESKTOP_AWAIT_COMMAND =
	'node scripts/desktop-suite-checkpoints.mjs await "$state"';
const DESKTOP_REAP_COMMAND =
	'node scripts/desktop-suite-checkpoints.mjs reap "$state"';

/**
 * The suite step SUPERVISES the await instead of wrapping it, because a
 * `timeout` around one `node ... await` did not end this step in run
 * 124822720325: the job was cancelled at its cap with no 124 arm, no annotation
 * and no census. So the step starts the await in the background, owns the wall
 * clock in bash, forwards the await's bytes by offset (TAP exactly once), puts
 * the census rows in the job log where a cancelled job still has them, reaps on
 * expiry, and takes the verdict from the awaited process. Each clause below is
 * one of those guarantees, and the mutants in the test prove none of them can be
 * removed while every other clause still passes.
 */
function assertSupervisingAwait(run, state = DESKTOP_SUPERVISOR_STATE) {
	const awaitCommand =
		'node scripts/desktop-suite-checkpoints.mjs await "$state"';
	const lines = run.split("\n").map((line) => line.trim());
	const started = lines.filter((line) => line.includes(awaitCommand));
	assert.equal(started.length, 1, "exactly one awaited supervisor invocation");
	assert.equal(
		run.split("desktop-suite-checkpoints.mjs await").length - 1,
		1,
		"no second await may hide anywhere in the step",
	);
	assert.ok(
		started[0].endsWith("&"),
		"the await must start in the background, or the step has no stdout to report with",
	);
	assert.ok(
		run.includes(`state=${state}`),
		"the step must name the supervisor's state directory",
	);
	const bound = /DESKTOP_SUITE_BOUND_S:-(\d+)\}/u.exec(run)?.[1];
	assert.ok(bound, "the step must own a `DESKTOP_SUITE_BOUND_S` bound");
	assert.ok(
		/while kill -0 "\$await_pid"/u.test(run),
		"the loop must watch the await rather than block on it",
	);
	assert.ok(
		/\[ \$\(\(now - started\)\) -ge "\$bound" \]/u.test(run),
		"the loop must measure the wall clock against its own bound",
	);
	// THE TRANSCRIPT IS NOT REPLAYED THROUGH THE STEP ANY MORE. A measured control
	// (real supervisor, unchanged) withheld the step's stdout reader: the
	// supervisor published `completed` in 406ms while the shell sat blocked in its
	// own bulk forward of the TAP, then exited 124 against a receipt that said
	// success. A finite byte count bounds quantity, not the wait for a consumer, so
	// this clause is inverted - no synchronous replay of the await's output may
	// exist on the lifecycle path, and the console keeps fixed-size receipts only.
	for (const forbidden of ["tail -c +$((offset + 1))", "drain_await"])
		assert.ok(
			!run.includes(forbidden),
			`the step must not replay the await's transcript (${forbidden}): a reader that stops consuming must not outlast the bound`,
		);
	assert.ok(
		run.includes(
			'echo "desktop suite: supervisor receipt status ${status} after',
		),
		"the console keeps one fixed-size receipt naming the verdict",
	);
	assert.ok(
		run.includes(
			"the full TAP transcript is in the desktop-suite-log artifact",
		),
		"the receipt must say where the transcript actually is",
	);
	assert.ok(
		run.includes(
			'census_file="${LOCAL_OPERATOR_UI_KERNEL_CENSUS:-$state/kernel-census.jsonl}"',
		),
		"census rows must be read from the path the writer was configured with, not a state-directory glob",
	);
	assert.ok(
		run.includes("census: $row"),
		"census rows must go into the job log, where a cancelled job still has them",
	);
	// Expiry: reap what the launch published, stop the await, fail closed. The
	// slice ends at `exit 124` inclusive: a slice running to the end of the step
	// would also contain the normal path's reap and could not tell them apart.
	const expiry = run.indexOf('if [ -n "$bound_hit" ]');
	assert.ok(expiry >= 0, "the bound must have its own branch");
	const expiryBody = run.slice(
		expiry,
		run.indexOf("exit 124") + "exit 124".length,
	);
	assert.ok(
		expiryBody.includes(DESKTOP_REAP_COMMAND),
		"expiry must reap the recorded groups",
	);
	assert.ok(
		expiryBody.includes('kill -9 "$await_pid"'),
		"expiry must stop the await it gave up on",
	);
	assert.ok(
		expiryBody.includes("exit 124"),
		"expiry must fail the step closed",
	);
	// The verdict is the supervisor's, never the loop's.
	assert.ok(
		run.includes('wait "$await_pid"'),
		"the verdict must come from the await, not from this loop",
	);
	assert.ok(
		run.indexOf("status=$?") > run.indexOf('wait "$await_pid"'),
		"the status must be captured after the await is waited on",
	);
	assert.equal(
		run.trimEnd().split("\n").pop().trim(),
		'exit "$status"',
		"the captured status must be the block's last statement, with nothing appended",
	);
	assert.deepEqual(
		lines.filter((line) => line.startsWith("exit ")),
		["exit 124", 'exit "$status"'],
		"the step may exit only at expiry (124) and with the verdict it was given",
	);
	const annotation = lines.find((line) => line.startsWith('echo "::error::'));
	assert.ok(
		annotation,
		"a deadline must be annotated, so the hang names its reason",
	);
	assert.ok(
		annotation.includes("${bound}s external bound"),
		"the 124 annotation must name the external bound that fired, through the same variable, so moving the bound cannot leave a stale number",
	);
	for (const line of started) {
		assert.ok(
			!/\|\||\btrue\b/u.test(line),
			"the awaited command must not carry a success fallback",
		);
	}
	return run;
}

function assertRetiredDesktopRoute(
	job,
	shell = readFileSync("scripts/desktop-suite-step.sh", "utf8"),
) {
	const launch = job.steps.filter((step) => step.id === "desktop_launch");
	const final = job.steps.filter((step) => step.id === "desktop_suite");
	assert.equal(launch.length, 1);
	assert.equal(final.length, 1);
	assert.equal(launch[0].if, undefined);
	assert.equal(
		final[0].if,
		"${{ always() && steps.desktop_launch.outcome == 'success' }}",
	);
	const state = DESKTOP_SUPERVISOR_STATE;
	assert.equal(
		launch[0].run,
		`node scripts/desktop-suite-checkpoints.mjs launch ${state} scripts/desktop-suite-step.sh "$DESKTOP_SETUP_STARTED_MS"`,
	);
	/*
	 * A `timeout` around one `await` did not end this step (run 124822720325 was
	 * cancelled at its cap with no 124 arm and no census), so the step now
	 * supervises the await itself. That changes the step's TEXT, not its verdict:
	 * `assertSupervisingAwait` asserts the new guarantees, and the mutants below
	 * prove this contract still rejects the defects each clause exists for.
	 */
	assertSupervisingAwait(final[0].run);
	assert.ok(job.steps.indexOf(launch[0]) < job.steps.indexOf(final[0]));
	assert.equal(job["timeout-minutes"], 50);
	assert.equal(final[0]["timeout-minutes"], 45);
	assert.equal(job.env.DESKTOP_SHARD_INDEX, "${{ matrix.shard }}");
	assert.equal(
		job.env.DESKTOP_REQUESTED_HEAD,
		"${{ github.event.pull_request.head.sha || github.sha }}",
	);
	for (const step of [launch[0], final[0]])
		assert.equal(
			step.env.LOCAL_OPERATOR_UI_LANE_DIAGNOSTICS,
			"${{ runner.temp }}/desktop-lifecycle-${{ matrix.shard }}.jsonl",
		);
	const lines = shell.split(/\r?\n/).map((line) => line.trim());
	// Comments and echoed command text are not reachable suite invocations.
	assert.deepEqual(
		lines.filter((line) =>
			/^node scripts\/desktop-test-shards\.mjs run\b/.test(line),
		),
		[WIRED_SHARD_COMMAND],
	);
	assert.deepEqual(
		lines.filter((line) => line.startsWith("CHECKOUT_SHA=")),
		["CHECKOUT_SHA=$(git rev-parse HEAD)"],
	);
	return shell;
}

test("diagnostic CI stays retired while the manual utility remains registered", () => {
	const text = readFileSync(".github/workflows/ci.yml", "utf8");
	// Use the tree's existing YAML parser, as the canonical CI/entry-point
	// guards do. Comments or source substrings are not workflow jobs.
	const require = createRequire(import.meta.url);
	const builderRequire = createRequire(
		require.resolve("electron-builder/package.json"),
	);
	const appRequire = createRequire(builderRequire.resolve("app-builder-lib"));
	const { load } = appRequire("js-yaml");
	const workflow = load(text);
	// The desktop suite's `test` job moved verbatim to full-suite.yml when the
	// unit suite left pull-request CI; the retired route is pinned where it runs.
	const desktop = load(
		readFileSync(".github/workflows/full-suite.yml", "utf8"),
	);
	assert.ok(
		!Object.hasOwn(workflow.jobs, "onboarding-desktop-diagnostic"),
		"the temporary CI job must remain retired",
	);
	assert.ok(
		!Object.hasOwn(UNGATED_JOBS, "onboarding-desktop-diagnostic"),
		"retirement must remove the actual CI-only inventory entry",
	);

	// The private driven registry is looked up by its existing real CLI/import
	// case, not inferred from source comments or a blanket exemption. Run only
	// that narrow case; dropping its registry entry or test must fail closed.
	const manualEnvironment = Object.fromEntries(
		Object.entries(process.env).filter(
			([key]) =>
				!key.startsWith("CMUX_") &&
				!key.startsWith("LOP_") &&
				!["XPC_FLAGS", "NODE_OPTIONS", "NODE_TEST_CONTEXT"].includes(key),
		),
	);
	const manual = spawnSync(
		process.execPath,
		[
			"scripts/run-desktop-tests.mjs",
			"--test-concurrency=1",
			"--test-reporter=tap",
			"--test-name-pattern=^onboarding diagnostic distinguishes driven CLI from import through physical and symlinked paths$",
			"scripts/entry-point.test.mjs",
		],
		{
			encoding: "utf8",
			env: {
				...manualEnvironment,
				LOCAL_OPERATOR_UI_TEST_MEMORY_BUDGET_MB: "480",
			},
			timeout: 20_000,
		},
	);
	assert.equal(manual.status, 0, manual.stdout + manual.stderr);
	assert.ok(
		/^# tests 1$/m.test(manual.stdout) &&
			/^# pass 1$/m.test(manual.stdout) &&
			/^# fail 0$/m.test(manual.stdout),
		"exactly one registered manual CLI/import case must execute, not silently skip",
	);
	// Extraction changed the location, not the retirement/inventory contract.
	// Prove the real YAML route before counting the preserved shell's command.
	const shell = assertRetiredDesktopRoute(desktop.jobs.test);
	for (const mutate of [
		(job) => {
			job.steps = job.steps.filter((s) => s.id !== "desktop_launch");
		},
		(job) => {
			job.steps.push(
				structuredClone(job.steps.find((s) => s.id === "desktop_launch")),
			);
		},
		(job) => {
			job.steps.find((s) => s.id === "desktop_launch").run =
				"echo scripts/desktop-suite-step.sh";
		},
		(job) => {
			job.steps.find((s) => s.id === "desktop_launch").run = job.steps
				.find((s) => s.id === "desktop_launch")
				.run.replace("scripts/desktop-suite-step.sh", "scripts/unwired.sh");
		},
		(job) => {
			job.steps = job.steps.filter((s) => s.id !== "desktop_suite");
		},
		(job) => {
			job.steps.find((s) => s.id === "desktop_suite").run = "true";
		},
	]) {
		const bad = structuredClone(desktop.jobs.test);
		mutate(bad);
		assert.throws(() => assertRetiredDesktopRoute(bad, shell));
	}
	// The wrapped await IS the step's guarantee surface, so the defects it exists
	// for must fail THIS contract and not merely a helper: an unwrapped await (the
	// shape before the external bound), a second await, a swallowed status, a 124
	// arm that no longer names the bound, and a fallback appended after the exit.
	// Each mutant is first proved to have changed the run, so a no-op replacement
	// cannot pass itself off as evidence that the check still bites.
	const finalStep = desktop.jobs.test.steps.find(
		(step) => step.id === "desktop_suite",
	);
	for (const [mutateRun, rejectedBy] of [
		// The step's own clock, and the bound it measures against.
		[
			(run) =>
				run.replace('bound="${DESKTOP_SUITE_BOUND_S:-2400}"', 'bound=""'),
			/`DESKTOP_SUITE_BOUND_S` bound/u,
		],
		[
			(run) =>
				run.replaceAll('[ $((now - started)) -ge "$bound" ]', "[ 0 -ge 1 ]"),
			/wall clock against its own bound/u,
		],
		// One invocation, started in the background.
		[
			(run) =>
				run.replace(
					`${DESKTOP_AWAIT_COMMAND} >"$await_out" 2>&1 &`,
					`${DESKTOP_AWAIT_COMMAND} >"$await_out" 2>&1 &\n${DESKTOP_AWAIT_COMMAND} >"$await_out" 2>&1 &`,
				),
			/exactly one awaited supervisor invocation/u,
		],
		[
			(run) =>
				run.replace(
					`${DESKTOP_AWAIT_COMMAND} >"$await_out" 2>&1 &`,
					`${DESKTOP_AWAIT_COMMAND} >"$await_out" 2>&1`,
				),
			/start in the background/u,
		],
		// No replay of the transcript on the lifecycle path, and the census read from
		// the configured writer path. Re-adding the forward, or going back to the
		// state-directory glob, are the two defects this step was just repaired for.
		[
			(run) =>
				run.replace(
					'wait "$await_pid"',
					'head -c "$size" "$await_out" | tail -c +$((offset + 1))\nwait "$await_pid"',
				),
			/must not replay the await's transcript/u,
		],
		[
			(run) =>
				run.replace(
					'census_file="${LOCAL_OPERATOR_UI_KERNEL_CENSUS:-$state/kernel-census.jsonl}"',
					'census_file="$state/desktop-census.jsonl"',
				),
			/writer was configured with, not a state-directory glob/u,
		],
		[
			(run) => run.replace("census: $row", "$row"),
			/census rows must go into the job log/u,
		],
		// Expiry: reap, stop the await, and fail closed - and only at expiry.
		[
			(run) =>
				run
					.split("\n")
					.filter((line) => !line.trim().startsWith(DESKTOP_REAP_COMMAND))
					.join("\n"),
			/expiry must reap/u,
		],
		[
			(run) => run.replace('kill -9 "$await_pid"', "true"),
			/stop the await it gave up on/u,
		],
		// The verdict is the supervisor's, not the loop's.
		[
			(run) => run.replace('wait "$await_pid"', ":"),
			/verdict must come from the await/u,
		],
		[
			(run) => run.replace('exit "$status"', "exit 0"),
			/block's last statement/u,
		],
		[
			(run) =>
				run
					.split("\n")
					.filter((line) => !line.trim().startsWith('echo "::error::'))
					.join("\n"),
			/a deadline must be annotated/u,
		],
		[
			(run) => run.replace("${bound}s external bound", "the deadline"),
			/bound that fired/u,
		],
		[(run) => `${run}true\n`, /block's last statement/u],
	]) {
		const bad = structuredClone(desktop.jobs.test);
		const step = bad.steps.find((s) => s.id === "desktop_suite");
		step.run = mutateRun(finalStep.run);
		assert.notEqual(
			step.run,
			finalStep.run,
			"each supervising-step mutant must actually change the step",
		);
		assert.throws(
			() => assertRetiredDesktopRoute(bad, shell),
			rejectedBy,
			"a supervising-step defect must fail the clause that exists for it",
		);
	}
	for (const bad of [
		shell.replace(WIRED_SHARD_COMMAND, ""),
		`${shell}\n${WIRED_SHARD_COMMAND}\n`,
		shell.replace(WIRED_SHARD_COMMAND, `# ${WIRED_SHARD_COMMAND}`),
		shell.replace(WIRED_SHARD_COMMAND, `echo '${WIRED_SHARD_COMMAND}'`),
	])
		assert.throws(() => assertRetiredDesktopRoute(desktop.jobs.test, bad));
	const shardSource = readFileSync("scripts/desktop-test-shards.mjs", "utf8");
	assert.ok(shardSource.includes('pkg.scripts?.["test:desktop"]'));
	assert.ok(shardSource.includes("[RUNNER, ...expected.shards[index]]"));
});

test("diagnostic tracer records actual isolated workers without environment values", () => {
	// Hosted CI's OS temp directory and runner-owned temp root can be disjoint.
	// Allocate beneath the guard's configured root, canonicalize that SAME root,
	// and pass it explicitly to the child: changing the guard would hide this
	// named fixture/environment failure. This is not a diagnosis or cure of the
	// full Desktop job's later execution-ceiling cancellation.
	const temporaryRoot = realpathSync(process.env.RUNNER_TEMP ?? tmpdir());
	const scenario = mkdtempSync(join(temporaryRoot, "onboarding-diagnostic-"));
	try {
		// Ambient omitted/equal roots previously accepted the old allocation.
		// Seed disjoint canonical roots for the REAL worker every time, without
		// mutating process.env or importing a copied version of this module.
		const osTemporaryRoot = join(scenario, "os-temp");
		const runnerTemporaryRoot = join(scenario, "runner-temp");
		mkdirSync(osTemporaryRoot);
		mkdirSync(runnerTemporaryRoot);
		const fixtureEnvironment = {
			TMPDIR: realpathSync(osTemporaryRoot),
			RUNNER_TEMP: realpathSync(runnerTemporaryRoot),
		};
		const scratch = mkdtempSync(
			join(fixtureEnvironment.RUNNER_TEMP, "worker-"),
		);
		const fixture = join(scratch, "passes.test.mjs");
		const map = join(scratch, "populated-map.json");
		const trace = join(scratch, "trace");
		const replacement = '{"diagnostic":"nonempty-overlay"}';
		// Empty maps never reached the broken read boundary on #1002. This
		// fixture uses the shipped fs patch and byte oracle, not a fake reader.
		writeFileSync(map, JSON.stringify({ "package.json": replacement }));
		writeFileSync(
			fixture,
			[
				'import assert from "node:assert/strict";',
				'import {readFileSync, realpathSync} from "node:fs";',
				'import {tmpdir} from "node:os";',
				'import {test} from "node:test";',
				`test("passes", () => {
assert.equal(realpathSync(tmpdir()), ${JSON.stringify(fixtureEnvironment.TMPDIR)});
assert.equal(realpathSync(process.env.RUNNER_TEMP), ${JSON.stringify(fixtureEnvironment.RUNNER_TEMP)});
const actual = readFileSync("package.json", "utf8");
assert.equal(actual, ${JSON.stringify(replacement)});
console.log("OVERLAY_BYTES=" + actual);
});`,
			].join("\n"),
		);
		const env = Object.fromEntries(
			Object.entries(process.env).filter(
				([key]) =>
					!key.startsWith("CMUX_") &&
					!key.startsWith("LOP_") &&
					key !== "NODE_OPTIONS" &&
					key !== "XPC_FLAGS",
			),
		);
		Object.assign(env, fixtureEnvironment, {
			NODE_OPTIONS: `--import=${join(process.cwd(), "scripts/onboarding-desktop-diagnostic.mjs")}`,
			LOCAL_OPERATOR_UI_ONBOARDING_TRACE_DIR: trace,
			LOCAL_OPERATOR_UI_ONBOARDING_MAP: map,
			DIAGNOSTIC_PRIVATE_SENTINEL: "operator-private-value",
			LOCAL_OPERATOR_UI_TEST_MEMORY_BUDGET_MB: "480",
		});
		const result = spawnSync(
			process.execPath,
			["scripts/run-desktop-tests.mjs", "--test-concurrency=1", fixture],
			{ env, encoding: "utf8", timeout: 20_000 },
		);
		assert.equal(result.status, 0, result.stdout + result.stderr);
		assert.ok(
			result.stdout.includes(`OVERLAY_BYTES=${replacement}`),
			result.stdout,
		);
		const text = readdirSync(trace)
			.filter((file) => file.endsWith(".jsonl"))
			.map((file) => readFileSync(join(trace, file), "utf8"))
			.join("");
		const events = text
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		const worker = events.filter(
			(event) =>
				event.worker === true && event.argv.includes("passes.test.mjs"),
		);
		assert.ok(
			worker.some(
				(event) =>
					event.event === "OVERLAY_READ" && event.path === "package.json",
			),
			text,
		);
		for (const kind of ["BEGIN", "END", "TEARDOWN"])
			assert.ok(
				worker.some((event) => event.event === kind),
				`${kind}: ${JSON.stringify(events)}`,
			);
		assert.ok(
			worker.every(
				(event) =>
					Number.isInteger(event.pid) &&
					Number.isInteger(event.ppid) &&
					event.handles.every((type) => typeof type === "string"),
			),
		);
		assert.ok(
			!text.includes("operator-private-value") &&
				!text.includes("DIAGNOSTIC_PRIVATE_SENTINEL"),
		);
	} finally {
		rmSync(scenario, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------------------
// 1. Value pins (preserved from R1-1; independently stated, closed set)
// ---------------------------------------------------------------------------

test("every key's committed English is byte-exact in the catalogue, and the set is closed", () => {
	const catalogue = JSON.parse(readFileSync(CATALOGUE, "utf8"));
	assert.deepEqual(
		Object.keys(catalogue).sort(),
		CONTRACT.map(([key]) => key),
		"the catalogue's key set moved from the committed contract",
	);
	for (const [key, expected] of CONTRACT) {
		assert.equal(
			catalogue[key],
			expected,
			`${key} drifted from the committed sentence`,
		);
	}
});

// ---------------------------------------------------------------------------
// 2. AST binding: call sites, producers, branches, the live anchor, tables
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
const repo = process.cwd();

// 3. Live render: the shipped components through the real React SSR.
// ---------------------------------------------------------------------------

const require_ = createRequire(join(repo, "package.json"));
const esbuild = require_("esbuild");
const React = require_("react");
const { renderToStaticMarkup } = require_("react-dom/server");

globalThis.__CONTRACT_REQUIRE__ = (specifier) =>
	require_(
		specifier.startsWith("file:") ? fileURLToPath(specifier) : specifier,
	);

const storage = new Map();
Object.defineProperty(globalThis, "localStorage", {
	configurable: true,
	value: {
		getItem: (key) => storage.get(key) ?? null,
		setItem: (key, val) => storage.set(key, String(val)),
		removeItem: (key) => storage.delete(key),
	},
});

const bundle = await esbuild.build({
	stdin: {
		contents: `
export { ConnectProviderStep } from './src/renderer/src/features/onboarding/components/steps/connect-provider-step';
export { DefaultModelSummary } from './src/renderer/src/features/onboarding/components/steps/default-model-step';
export { SearchKeyRow } from './src/renderer/src/features/onboarding/components/steps/search-api-step';
export { SearchApiStep } from './src/renderer/src/features/onboarding/components/steps/search-api-step';
export { meetAidaCopy } from './src/renderer/src/features/onboarding/components/steps/meet-aida-step';
export { QueryClient, QueryClientProvider } from '@tanstack/react-query';
export { MemoryRouter } from 'react-router-dom';
`,
		resolveDir: repo,
	},
	bundle: true,
	format: "esm",
	platform: "node",
	mainFields: ["module", "main"],
	conditions: ["import"],
	banner: { js: "var require = globalThis.__CONTRACT_REQUIRE__;" },
	write: false,
	jsx: "automatic",
	alias: {
		"@shared": join(repo, "src/renderer/src/shared"),
		"@features": join(repo, "src/renderer/src/features"),
		"@renderer": join(repo, "src/renderer/src"),
		"@assets": join(repo, "src/renderer/src/assets"),
	},
	loader: {
		".css": "empty",
		".svg": "empty",
		".png": "empty",
		".webp": "empty",
	},
	define: {
		"import.meta.env": JSON.stringify({
			VITE_LOCAL_OPERATOR_API_URL: "http://127.0.0.1:1",
			VITE_RADIENT_SERVER_BASE_URL: "https://example.invalid",
			VITE_RADIENT_CLIENT_ID: "fixture",
			VITE_GOOGLE_CLIENT_ID: "fixture",
			VITE_MICROSOFT_CLIENT_ID: "fixture",
			VITE_MICROSOFT_TENANT_ID: "common",
			VITE_PUBLIC_POSTHOG_KEY: "",
			VITE_PUBLIC_POSTHOG_HOST: "http://127.0.0.1:9",
			VITE_LOG_LEVEL: "error",
		}),
	},
	plugins: [
		{
			name: "contract-search-key-row-export",
			setup(build) {
				build.onLoad({ filter: /\.(ts|tsx)$/ }, (args) => {
					const text = readFileSync(args.path, "utf8");
					const patched = args.path.endsWith("/steps/search-api-step.tsx")
						? `${text}\nexport { SearchKeyRow };\n`
						: text;
					return {
						contents: patched,
						loader: args.path.endsWith(".tsx") ? "tsx" : "ts",
					};
				});
				build.onResolve({ filter: /^react(?:\/.*)?$/ }, (args) => ({
					path: pathToFileURL(require_.resolve(args.path)).href,
					external: true,
				}));
			},
		},
	],
});

// Native frames otherwise repeat this entire encoded module in React's normal
// server warnings. Independent inert/tiny-React controls demonstrated that a
// constant sourceURL changes stack display only, preserving warnings and markup.
// This bounds diagnostic frame payloads; it is NOT evidence that log volume
// caused, or that this label cures, the full Desktop execution-ceiling failure.
const compiledSource = `${bundle.outputFiles[0].text}\n//# sourceURL=onboarding-i18n-contract.ssr.bundle.mjs\n`;
const mod = await import(
	`data:text/javascript;base64,${Buffer.from(compiledSource).toString("base64")}`
);
// An independent literal origin pin: deriving this from the import label would
// let a wrong-label mutation move its own oracle. Keep failure messages free of
// the raw native stack, which is multi-megabyte when the directive is removed.
const SSR_NATIVE_FRAME =
	/^\s*at (?:Module\.)?DefaultModelSummary \(onboarding-i18n-contract\.ssr\.bundle\.mjs:\d+:\d+\)$/m;

test("the actual compiled SSR component retains a bounded pinned native origin", () => {
	// This shipped component is hook-free; missing choice fails at its real
	// choice.kind access before JSX or rendering. No replacement module or fake
	// Error source can satisfy this native frame, and ordinary SSR cases stay intact.
	let nativeFailure;
	const summary = mod.DefaultModelSummary;
	try {
		summary({});
	} catch (error) {
		nativeFailure = error;
	}
	assert.ok(
		nativeFailure instanceof TypeError,
		"missing choice must throw a native TypeError",
	);
	const stack = String(nativeFailure.stack ?? "");
	const stackBytes = Buffer.byteLength(stack);
	assert.ok(
		stackBytes > 0 && stackBytes <= 8_192,
		`compiled native stack must be bounded (bytes=${stackBytes})`,
	);
	assert.ok(
		!stack.includes("data:text/javascript"),
		"native frames must not expose the encoded carrier",
	);
	assert.ok(
		SSR_NATIVE_FRAME.test(stack),
		"DefaultModelSummary must retain the committed SSR diagnostic origin",
	);
});

const client = new mod.QueryClient({
	defaultOptions: { queries: { retry: false, gcTime: 0 } },
});

const wrap = (element) =>
	React.createElement(
		mod.QueryClientProvider,
		{ client },
		React.createElement(mod.MemoryRouter, null, element),
	);
const render = (element) => renderToStaticMarkup(wrap(element));
const strip = (html) =>
	html
		.replace(/<[^>]*>/g, "")
		.replace(/&amp;/g, "&")
		.replace(/&#x27;/g, "'")
		.replace(/&quot;/g, '"')
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">");

/** The first paragraph whose text starts with `prefix`, from raw markup. */
function findP(markup, prefix) {
	/*
	 * Paragraphs AND spans: the free-pool detail is a span's children in
	 * `ModeOption`, the greetings are paragraphs - both are "the element whose
	 * rendered text is this committed sentence", which is what the contract
	 * means by full-sentence equality.
	 */
	for (const match of markup.matchAll(/<(p|span)[^>]*>([\s\S]*?)<\/\1>/g)) {
		const text = strip(match[2]);
		if (text.startsWith(prefix)) return { text };
	}
	return null;
}

test("the sign-in step renders its divider and both-route row lines as full committed sentences", () => {
	const dualRow = (id, name, kind) => ({
		id,
		name,
		brand: name,
		storage_id: id,
		search_aliases: [],
		auth_methods: [
			{
				id,
				method_id: id,
				label: name,
				kind,
				requires_secret_input: false,
				paste_fallback: false,
			},
			{
				id: `${id}-key`,
				method_id: `${id}-key`,
				label: `${name} (API key)`,
				kind: "api_key",
				requires_secret_input: true,
				paste_fallback: false,
			},
		],
		local: false,
		credential_optional: false,
		has_credential: false,
		configured: false,
		stored_credentials: 0,
		base_url: null,
	});
	const markup = render(
		React.createElement(mod.ConnectProviderStep, {
			providers: [
				dualRow("openrouter", "OpenRouter", "browser"),
				dualRow("kimi", "Kimi", "device"),
			],
			isLoading: false,
			isError: false,
			onRetry: () => {},
			listFormat: (items) => items.join(" and "),
		}),
	);
	const orMeta = findP(markup, "Sign in with OpenRouter");
	assert.ok(
		orMeta,
		"the OpenRouter both-routes line is missing from the render",
	);
	assert.equal(orMeta.text, value("ui.onboarding.signin.openrouter.meta"));
	const kimiMeta = findP(markup, "Sign in with your Kimi account");
	assert.ok(kimiMeta, "the Kimi both-routes line is missing from the render");
	assert.equal(kimiMeta.text, value("ui.onboarding.signin.kimi.meta"));
	assert.ok(
		strip(markup).includes(value("ui.onboarding.signin.divider")),
		"the divider names account sign-in",
	);
});

test("the free-pool detail renders its exact committed sentence (appended or prefixed text fails)", () => {
	const markup = render(
		React.createElement(mod.SearchApiStep, {
			showCredentialDescription: false,
		}),
	);
	const freeDetail = findP(markup, "Shared search services");
	assert.ok(
		freeDetail,
		"the free-pool detail paragraph is missing from the render",
	);
	assert.equal(freeDetail.text, value("ui.onboarding.search.mode.free_detail"));
});

test("both chief-of-staff branches resolve their exact sentence for the oweGreeting they are given", () => {
	const owed = mod.meetAidaCopy("Aida", true);
	assert.equal(
		owed.title,
		value("ui.onboarding.modal.title.meet").replace("{name}", "Aida"),
	);
	assert.equal(owed.subtitle, value("ui.onboarding.meet.owed"));
	const done = mod.meetAidaCopy("Aida", false);
	assert.equal(done.subtitle, value("ui.onboarding.meet.done"));
	assert.notEqual(owed.subtitle, done.subtitle);
});

test("the acquisition link renders the live href and caption; the placeholder is the committed one", () => {
	const markup = renderToStaticMarkup(
		React.createElement(mod.SearchKeyRow, {
			credential: {
				name: "Tavily API key",
				key: "TAVILY_API_KEY",
				url: "https://example.invalid/",
				description: "fixture",
			},
			showDescription: false,
			isStored: false,
			save: async () => {
				throw new Error("SSR never writes");
			},
		}),
	);
	const anchor = markup.match(/<a\b[^>]*>/)?.[0];
	assert.ok(anchor, "the anchor is missing from the render");
	const href = anchor.match(/href="([^"]*)"/)?.[1];
	assert.equal(
		href,
		"https://example.invalid/",
		"the live anchor href is not the credential url",
	);
	const caption = markup.match(/<a\b[^>]*>([\s\S]*?)<\/a>/)?.[1];
	assert.ok(caption, "the anchor has no caption");
	assert.equal(strip(caption), "Get your Tavily API key");
	const placeholder = markup.match(/placeholder="([^"]*)"/)?.[1];
	assert.equal(placeholder, "Paste your API key");
});

test("the model summary names the brand its producer computes, and its states render their sentences", () => {
	const google = {
		id: "google",
		name: "Google",
		local: false,
		has_credential: true,
	};
	const choose = renderToStaticMarkup(
		React.createElement(mod.DefaultModelSummary, {
			choice: { kind: "choose", provider: google },
			onChange: () => {},
		}),
	);
	assert.equal(
		strip(choose),
		value("ui.onboarding.default_model.connected_pick").replace(
			"{brand}",
			"Google",
		),
	);

	const none = renderToStaticMarkup(
		React.createElement(mod.DefaultModelSummary, {
			choice: { kind: "none" },
			onChange: () => {},
		}),
	);
	assert.equal(
		strip(none),
		value("ui.onboarding.default_model.none_connected"),
	);

	const proposed = renderToStaticMarkup(
		React.createElement(mod.DefaultModelSummary, {
			choice: {
				kind: "proposed",
				provider: google,
				model: { name: "Gemini 2.5 Pro" },
			},
			onChange: () => {},
		}),
	);
	assert.ok(
		strip(proposed).includes("Gemini 2.5 Pro"),
		"the proposed model name is missing",
	);
	assert.ok(
		strip(proposed).includes("Google · suggested for your account"),
		"the suggested tag did not name the connected brand",
	);
});

test("parameters render as escaped text, never markup", () => {
	// The nudge's `{brands}` is the one parameter on the stage built from data;
	// a list formatter that returned markup must still land as text.
	const openai = {
		id: "openai",
		name: "OpenAI",
		storage_id: "openai",
		search_aliases: [],
		auth_methods: [],
		local: false,
		credential_optional: false,
		has_credential: true,
		configured: true,
		stored_credentials: 1,
		base_url: null,
	};
	// The nudge lives in the Radient panel, so the census needs that row too.
	const radient = {
		...openai,
		id: "radient",
		name: "Radient",
		storage_id: "radient",
		has_credential: false,
		configured: false,
		stored_credentials: 0,
	};
	const markup = render(
		React.createElement(mod.ConnectProviderStep, {
			providers: [radient, openai],
			isLoading: false,
			isError: false,
			onRetry: () => {},
			listFormat: () => "<strong>Plan</strong>",
		}),
	);
	assert.ok(
		markup.includes(
			"Keep using &lt;strong&gt;Plan&lt;/strong&gt;, and add Radient",
		),
		"the parameter was not escaped into text",
	);
	assert.ok(
		!markup.includes("<strong>Plan</strong>"),
		"the parameter became live markup",
	);
});

test.after(() => client.clear());

/**
 * Drive the REAL desktop step body with a short injected bound, so the
 * external-bound path is exercised in seconds instead of the shipped 2400. The
 * stub `node` stands in for the supervisor: it writes what a run would write
 * (TAP on stdout, a census row beside the state), then either returns a verdict
 * or freezes, which is the shape the live hang had.
 */
function runSupervisingBody({
	freeze = false,
	rc = 0,
	seconds = 1,
	bound = 3,
	censusEvery = 1,
} = {}) {
	const text = readFileSync(".github/workflows/full-suite.yml", "utf8");
	const require = createRequire(import.meta.url);
	const builder = createRequire(
		require.resolve("electron-builder/package.json"),
	);
	const { load } = createRequire(builder.resolve("app-builder-lib"))("js-yaml");
	const step = load(text).jobs.test.steps.find(
		(entry) => entry.id === "desktop_suite",
	);
	const dir = mkdtempSync(join(tmpdir(), "supervising-step-"));
	const bin = join(dir, "bin");
	mkdirSync(bin, { recursive: true });
	const state = join(dir, "desktop-supervisor-0");
	mkdirSync(state, { recursive: true });
	// The writer's configured path, OUTSIDE the state directory - the shape the
	// workflow now gives both the writer and this step.
	const census = join(dir, "kernel-census-0.jsonl");
	const stub = join(bin, "node");
	writeFileSync(
		stub,
		[
			"#!/usr/bin/env bash",
			'case "$2" in',
			"  await)",
			"    printf '%s\\n' 'ok 1 - synthetic' '# pass 1'",
			'    echo \'{"index":0}\' >> "$STUB_CENSUS"',
			'    echo \'{"index":1}\' >> "$STUB_CENSUS"',
			// A DECOY beside the state files: the old reader globbed THIS directory,
			// which is why a healthy shard logged zero rows while its artifact held
			// them. Nothing here may ever reach the log.
			'    echo \'{"decoy":true}\' >> "$STUB_STATE/desktop-census.jsonl"',
			'    sleep "$STUB_SECONDS"',
			'    exit "$STUB_RC"',
			"    ;;",
			"  reap)",
			'    echo "reaped: $3"',
			"    ;;",
			"esac",
			"exit 0",
			"",
		].join("\n"),
	);
	chmodSync(stub, 0o755);
	const script = join(dir, "step.sh");
	writeFileSync(
		script,
		step.run
			.replaceAll("${{ runner.temp }}", dir)
			.replaceAll("${{ matrix.shard }}", "0"),
	);
	const result = spawnSync("bash", ["-e", script], {
		cwd: dir,
		encoding: "utf8",
		env: {
			PATH: `${bin}:${process.env.PATH}`,
			HOME: process.env.HOME,
			STUB_STATE: state,
			STUB_CENSUS: census,
			// The SAME shape the workflow now hands the step: the configured writer
			// path, under the runner's temp root rather than inside the state dir.
			LOCAL_OPERATOR_UI_KERNEL_CENSUS: census,
			STUB_RC: String(rc),
			STUB_SECONDS: freeze ? "120" : String(seconds),
			DESKTOP_SUITE_BOUND_S: String(bound),
			DESKTOP_SUITE_CENSUS_EVERY_S: String(censusEvery),
		},
	});
	return { ...result, dir, state, census, awaitOut: join(state, "await.out") };
}

test("a frozen await is ended by the step's own bound, with the census in the log", () => {
	// RED first: the await is frozen for two minutes and the bound is 3s, so this
	// can only pass if the loop - not the subject - ends the step.
	const run = runSupervisingBody({ freeze: true, bound: 3, censusEvery: 1 });
	try {
		assert.equal(
			run.status,
			124,
			`the external bound must fail the step closed, got ${run.status}: ${run.stderr}`,
		);
		assert.match(
			run.stdout,
			/^census: \{"index":0\}$/mu,
			"census rows must reach the job log while the subject is still hung",
		);
		assert.match(run.stdout, /^census: \{"index":1\}$/mu);
		assert.match(
			run.stdout,
			/::error::desktop suite exceeded its 3s external bound/u,
			"the bound must be annotated with the number that actually fired",
		);
		assert.match(
			run.stdout,
			/reaped: /u,
			"expiry must reap the recorded groups",
		);
		assert.doesNotMatch(
			run.stdout,
			/ok 1 - synthetic/u,
			"the await's transcript must not be replayed through the step: nothing synchronous may sit between the bound and its reaping branch",
		);
		assert.match(
			readFileSync(run.awaitOut, "utf8"),
			/ok 1 - synthetic/u,
			"the transcript must still be retained in the file the artifact ships",
		);
	} finally {
		rmSync(run.dir, { recursive: true, force: true });
	}
});

test("a completed run keeps its verdict, never replays its transcript, and is never reaped", () => {
	const run = runSupervisingBody({
		rc: 0,
		seconds: 3,
		bound: 30,
		censusEvery: 1,
	});
	try {
		assert.equal(run.status, 0, run.stderr);
		// The console carries a receipt, not a transcript; the transcript is the
		// supervisor's own file, shipped by the artifact on every outcome.
		assert.doesNotMatch(run.stdout, /ok 1 - synthetic/u);
		assert.match(
			run.stdout,
			/desktop suite: supervisor receipt status 0 after \d+s/u,
			"a completed run must say what it receipted and where the log is",
		);
		assert.equal(
			readFileSync(run.awaitOut, "utf8").split("ok 1 - synthetic").length - 1,
			1,
			"the await's own file must hold the transcript exactly once",
		);
		assert.doesNotMatch(
			run.stdout,
			/reaped: /u,
			"a completed run must not be reaped",
		);
		assert.doesNotMatch(run.stdout, /::error::/u);
	} finally {
		rmSync(run.dir, { recursive: true, force: true });
	}
});

test("census rows are emitted at most once each, however often the loop drains", () => {
	const run = runSupervisingBody({
		rc: 0,
		seconds: 3,
		bound: 30,
		censusEvery: 1,
	});
	try {
		assert.equal(run.status, 0, run.stderr);
		for (const row of ['{"index":0}', '{"index":1}']) {
			assert.equal(
				run.stdout.split(`census: ${row}`).length - 1,
				1,
				`${row} must be emitted exactly once across repeated drains`,
			);
		}
		// The decoy sits beside the state files, which is where the reader used to
		// look. A healthy shard logged zero rows and an empty log was blamed on the
		// subject; the path is the defect, so a decoy must never be emitted.
		assert.doesNotMatch(
			run.stdout,
			/decoy/u,
			"census discovery must follow the configured path, not a state-directory glob",
		);
	} finally {
		rmSync(run.dir, { recursive: true, force: true });
	}
});

/** Read a stream to its end, or give up after `ms` - a test must not be able to
 * hang on the same class of defect it is there to catch.
 *
 * `close` counts as an end: a pipe whose writer has exited can be closed with its
 * remaining bytes already queued, and that close is exactly the case here, since
 * nothing was reading this stream while the child ran. */
function collect(stream, ms) {
	return new Promise((resolve) => {
		let text = "";
		let done = false;
		const finish = (timedOut) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			resolve({ text, timedOut });
		};
		const timer = setTimeout(() => finish(true), ms);
		stream.setEncoding("utf8");
		stream.on("data", (chunk) => {
			text += chunk;
		});
		stream.on("end", () => finish(false));
		stream.on("close", () => finish(false));
	});
}

/**
 * Run the REAL supervisor and the REAL step body over a synthetic suite that
 * writes 4 MiB and exits 0, and report what the step did.
 *
 * `withhold` is the whole experiment: with it, nothing ever reads the step's
 * stdout, so any bulk forward of the transcript blocks on a full pipe - the
 * shape that made a completed run report 124 in the measured control. Without
 * it the reader drains continuously, which is the negative control: the same
 * code must behave the same way when somebody is reading.
 *
 * The transcript size matters. 4 MiB is two orders of magnitude past a pipe
 * buffer, so "it finished anyway" cannot be explained by the payload fitting in
 * a kernel buffer nobody drained.
 */
function runRealSupervisingStep({ withhold }) {
	const text = readFileSync(".github/workflows/full-suite.yml", "utf8");
	const require = createRequire(import.meta.url);
	const builder = createRequire(
		require.resolve("electron-builder/package.json"),
	);
	const step = createRequire(builder.resolve("app-builder-lib"))("js-yaml")
		.load(text)
		.jobs.test.steps.find((entry) => entry.id === "desktop_suite");
	const dir = mkdtempSync(join(tmpdir(), "supervising-real-"));
	// `launch` creates the state directory itself (mkdir without `recursive`), so
	// pre-creating it here would fail the launch with EEXIST.
	const state = join(dir, "desktop-supervisor-0");
	const census = join(dir, "kernel-census-0.jsonl");
	const suite = join(dir, "synthetic-suite.sh");
	writeFileSync(
		suite,
		"#!/usr/bin/env bash\nhead -c 4194304 /dev/zero | tr '\\0' 'x'\nprintf '\\n'\nexit 0\n",
	);
	chmodSync(suite, 0o755);
	const script = join(dir, "step.sh");
	writeFileSync(
		script,
		step.run
			.replaceAll("${{ runner.temp }}", dir)
			.replaceAll("${{ matrix.shard }}", "0"),
	);
	const env = {
		PATH: process.env.PATH,
		HOME: process.env.HOME,
		LOCAL_OPERATOR_UI_KERNEL_CENSUS: census,
		// Far above the suite's real duration, so a bound firing here is a defect,
		// never the clock.
		DESKTOP_SUITE_BOUND_S: "120",
		DESKTOP_SUITE_CENSUS_EVERY_S: "1",
	};
	const cleanup = (child) => {
		try {
			spawnSync(
				process.execPath,
				["scripts/desktop-suite-checkpoints.mjs", "reap", state],
				{ cwd: process.cwd(), encoding: "utf8", timeout: 20_000 },
			);
		} catch {
			/* Best-effort: the point is to leave no group behind. */
		}
		if (child && child.exitCode === null && child.signalCode === null)
			child.kill("SIGKILL");
		rmSync(dir, { recursive: true, force: true });
	};
	const launched = spawnSync(
		process.execPath,
		[
			"scripts/desktop-suite-checkpoints.mjs",
			"launch",
			state,
			suite,
			String(Date.now()),
		],
		{ cwd: process.cwd(), encoding: "utf8", env, timeout: 30_000 },
	);
	if (launched.status !== 0) {
		cleanup(null);
		throw new Error(`launch failed: ${launched.stderr}`);
	}
	const child = spawn("bash", ["-e", script], {
		cwd: process.cwd(),
		env,
		stdio: ["ignore", "pipe", "pipe"],
	});
	return { child, state, dir, cleanup };
}

/** Wait for the child to exit, or give up after `ms`: the failure mode under
 * test is a step that never returns, so this must not be able to hang with it. */
function exitWithin(child, ms) {
	return new Promise((resolve) => {
		const timer = setTimeout(() => resolve({ timedOut: true }), ms);
		child.on("exit", (code, signal) => {
			clearTimeout(timer);
			resolve({ code, signal });
		});
	});
}

test("the real supervisor's transcript reaches the console as a receipt, not a replay", async () => {
	// THE DRAINING NEGATIVE CONTROL, against the real supervisor: every line
	// executed here is production code except the synthetic suite. It proves the
	// other half of the repair - with the bulk forward removed, the transcript is
	// still retrievable as a file while the console stays fixed-size, so nothing
	// was lost by taking it off the lifecycle path.
	const run = runRealSupervisingStep({ withhold: false });
	try {
		const drained = collect(run.child.stdout, 60_000);
		const errors = collect(run.child.stderr, 60_000);
		const outcome = await exitWithin(run.child, 90_000);
		assert.notEqual(outcome.timedOut, true, "the draining control must finish");
		assert.equal(
			outcome.code,
			0,
			`a draining reader must still see the receipted verdict: ${JSON.stringify(outcome)}`,
		);
		const captured = await drained;
		const stderr = await errors;
		assert.equal(stderr.text.trim(), "", "the step must not write to stderr");
		// BOUNDED CONSOLE: 4 MiB of transcript exists, and none of it is here.
		assert.ok(
			captured.text.length < 65_536,
			`the console must stay fixed-size, got ${captured.text.length} bytes`,
		);
		assert.match(
			captured.text,
			/desktop suite: supervisor receipt status 0 after \d+s/u,
			"the console must name the receipted verdict and where the transcript is",
		);
		assert.ok(
			!captured.text.includes("xxxx"),
			"no transcript may be replayed through the step's console",
		);
		// AND IT IS ALL STILL THERE, in the files the transcript artifact ships.
		assert.ok(
			statSync(join(run.state, "console.log")).size >= 4_194_304,
			"the supervisor's console file must hold the whole transcript",
		);
		assert.ok(
			statSync(join(run.state, "await.out")).size >= 4_194_304,
			"the forwarded copy must survive as a file the artifact collects",
		);
	} finally {
		run.cleanup(run.child);
	}
});

test("a withheld stdout reader cannot postpone or falsify a completed run", async () => {
	// THE DISCRIMINATOR FOR THIS REPAIR. Nothing reads the step's stdout for the
	// whole run, while 4 MiB of transcript exists - precisely the measured control
	// in which the supervisor receipted `completed` in 406ms, the shell stayed
	// alive past its bound and then exited 124. The step must now finish on its
	// own verdict with the reader withheld; if a bulk forward returns to the
	// lifecycle path, this test stops finishing rather than quietly passing.
	const run = runRealSupervisingStep({ withhold: true });
	try {
		// NO data handler is attached, deliberately: that IS the treatment.
		const outcome = await exitWithin(run.child, 90_000);
		assert.notEqual(
			outcome.timedOut,
			true,
			"the step did not finish while its stdout went unread: a bulk forward is back on the lifecycle path",
		);
		assert.equal(
			outcome.signal,
			null,
			"the step must exit on its own, not be killed",
		);
		assert.equal(
			outcome.code,
			0,
			`a completed run must exit with its receipted verdict, never a bound's 124: ${JSON.stringify(outcome)}`,
		);
		const terminal = JSON.parse(
			readFileSync(join(run.state, "terminal.json"), "utf8"),
		);
		assert.equal(terminal.code, 0);
		assert.equal(terminal.reason, "completed");
		assert.deepEqual(
			terminal.cleanup.remaining,
			[],
			"the supervisor must leave nothing behind",
		);
	} finally {
		run.cleanup(run.child);
	}
});

test("U8: the catalogue uses one plan name, without renaming agent-team nouns", () => {
	const root = "src/i18n/catalogues/en";
	// The name is a product term. Generic Teams tabs are teams of agents, so
	// normalizing the PLAN must not rename those navigation labels.
	const publication = JSON.parse(
		readFileSync(`${root}/ui.agents.publication.json`, "utf8"),
	);
	const trial = JSON.parse(
		readFileSync(`${root}/ui.teamBridgeTrial.json`, "utf8"),
	);
	for (const value of [
		...Object.values(publication),
		...Object.values(trial),
	]) {
		assert.doesNotMatch(value, /(?<!Radient )Team plan/);
	}
	const settings = JSON.parse(
		readFileSync(`${root}/ui.settings.account.json`, "utf8"),
	);
	assert.equal(
		settings["ui.settings.account.radient_account_section.team_plan_line"],
		"The Radient Team plan adds Team Bridge and sharing agents and teams inside your organization.",
	);
	// Pooled credits were proposed in the audit but not verified in this app.
	assert.doesNotMatch(
		settings["ui.settings.account.radient_account_section.team_plan_line"],
		/pooled credits/,
	);
});
