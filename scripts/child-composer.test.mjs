import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * THE CHILD COMPOSER'S DECISIONS (`docs/SUBAGENT_COMPOSER.md` § 3.1, § 3.3, § 5),
 * pinned as functions rather than read off a frame:
 *
 *  - which composer state a roster row lands in, and that `resume` is sent ONLY
 *    from the settled state (§ 8's first risk is a surface that auto-sets it
 *    from a stale snapshot);
 *  - how the send chords resolve against the busy default on a live child;
 *  - what each § 3.3 refusal code says, and that `child_not_live (resumable)`
 *    is the one that arms the next press to resume;
 *  - how the five new ops map onto the § 3.6 routes, through the SAME
 *    `desktopEndpoint` the transport uses, and that `resume: false` never
 *    reaches the wire;
 *  - the "Split evenly" preset in `resolveRightSlotWidth`: half the row, under
 *    the pane's floor and the slot's ceiling, only while a reader is open.
 */

const ROOT = process.cwd();
const bundle = await build({
	stdin: {
		contents: [
			'export * from "./src/renderer/src/features/chat/components/run-details/child-composer-model";',
			'export { deriveRunDetails } from "./src/renderer/src/features/chat/components/run-details/run-detail-model";',
			'export { sessionCost } from "./src/renderer/src/features/chat/session-status/session-cost";',
			'export { modelIdentity, modelSelector } from "./src/renderer/src/features/chat/session-status/session-model";',
			'export { desktopEndpoint, desktopRequestSchema } from "./src/shared/desktop-contract";',
			'export { resolveRightSlotWidth, resolveRightCanvasWidth, DEFAULT_RIGHT_SLOT_WIDTH } from "./src/renderer/src/shared/store/ui-preferences-store";',
			'export { CANVAS_PANE_MIN_PX, CHAT_PANE_MIN_PX, RIGHT_SLOT_MAX_PX } from "./src/renderer/src/features/chat/chat-sidebar-layout";',
			'export { cardPlacement, CARD_WIDTH } from "./src/renderer/src/features/chat/components/run-details/cancel-card-placement";',
		].join("\n"),
		resolveDir: ROOT,
		loader: "ts",
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	alias: {
		"@features": `${ROOT}/src/renderer/src/features`,
		"@shared": `${ROOT}/src/renderer/src/shared`,
	},
	logLevel: "silent",
});
const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);
const {
	childComposerMode,
	resolveChildSend,
	childSendFailure,
	childStatusFrontend,
	childDraftKey,
	childSpeechRegistrationId,
	childJobDuration,
	deriveRunDetails,
	sessionCost,
	modelIdentity,
	modelSelector,
	childSteerHintKey,
	cardPlacement,
	CARD_WIDTH,
	desktopEndpoint,
	desktopRequestSchema,
	resolveRightSlotWidth,
	resolveRightCanvasWidth,
	DEFAULT_RIGHT_SLOT_WIDTH,
	CANVAS_PANE_MIN_PX,
	CHAT_PANE_MIN_PX,
	RIGHT_SLOT_MAX_PX,
} = mod;

const sessionId = "a1b2c3d4e5f6";
const childId = "0123456789ab";
const requestId = "123e4567-e89b-42d3-a456-426614174000";

test("childComposerMode: § 3.1's table, and the unsupported arm outranks every row", () => {
	// Live: running without a pause flag.
	assert.equal(childComposerMode({ status: "running" }, true), "live");
	// A messaging runtime pauses a live child in place: `paused` beside `running`.
	assert.equal(
		childComposerMode({ status: "running", paused: true }, true),
		"resume",
	);
	// Pending: the record exists, the child has not started (capacity gate).
	assert.equal(childComposerMode({ status: "queued" }, true), "pending");
	// Settled, every spelling of it, resumes.
	for (const status of [
		"paused",
		"done",
		"failed",
		"cancelled",
		"interrupted",
		"gone",
		"unknown",
	]) {
		assert.equal(
			childComposerMode({ status }, true),
			"resume",
			`${status} is a settled child, so the press resumes it`,
		);
	}
	// The runtime's own word outranks the stale row (§ 3.1's race).
	assert.equal(childComposerMode({ status: "running" }, true, true), "resume");
	// No capability: unsupported, whatever the row says.
	for (const status of ["running", "queued", "done"]) {
		assert.equal(childComposerMode({ status }, false), "unsupported");
	}
});

test("resolveChildSend: resume only from the settled state; chords resolve like the parent's", () => {
	// A plain Enter on a live child sends no delivery: absent means steer.
	assert.deepEqual(
		resolveChildSend({
			mode: "live",
			chordDelivery: null,
			busyDefault: "steer",
		}),
		{ resume: false, delivery: undefined },
	);
	// The busy default of `queue` rides when the press was plain Enter.
	assert.deepEqual(
		resolveChildSend({
			mode: "live",
			chordDelivery: null,
			busyDefault: "queue",
		}),
		{ resume: false, delivery: "queue" },
	);
	// A chord outranks the default, in both directions.
	assert.deepEqual(
		resolveChildSend({
			mode: "live",
			chordDelivery: "both",
			busyDefault: "steer",
		}),
		{ resume: false, delivery: "both" },
	);
	assert.deepEqual(
		resolveChildSend({
			mode: "live",
			chordDelivery: "steer",
			busyDefault: "queue",
		}),
		{ resume: false, delivery: undefined },
	);
	// A pending child buffers with the same vocabulary.
	assert.deepEqual(
		resolveChildSend({
			mode: "pending",
			chordDelivery: "queue",
			busyDefault: "steer",
		}),
		{ resume: false, delivery: "queue" },
	);
	// THE INVARIANT: `resume` is true in exactly one state, and that state
	// carries no delivery (nothing to steer, § 3.1's third row).
	for (const chordDelivery of [null, "steer", "queue", "both"]) {
		assert.deepEqual(
			resolveChildSend({ mode: "resume", chordDelivery, busyDefault: "both" }),
			{ resume: true, delivery: undefined },
		);
	}
	for (const mode of ["live", "pending", "unsupported"]) {
		assert.equal(
			resolveChildSend({ mode, chordDelivery: null, busyDefault: "steer" })
				.resume,
			false,
			`${mode} never sends resume`,
		);
	}
});

test("childSendFailure: § 3.3's codes, and resumable arms the next press", () => {
	const notLiveResumable = childSendFailure({
		status: 409,
		code: "child_not_live",
		message: "child settled",
		detail: { code: "child_not_live", resumable: true },
	});
	assert.equal(notLiveResumable.resumable, true);
	assert.equal(notLiveResumable.retry, true);
	assert.equal(
		notLiveResumable.messageKey,
		"ui.chat.run_details.composer.error_not_live_resumable",
	);
	const notLive = childSendFailure({
		status: 409,
		code: "child_not_live",
		detail: { resumable: false },
	});
	assert.equal(notLive.resumable, false);
	assert.equal(notLive.retry, false);
	assert.equal(
		notLive.messageKey,
		"ui.chat.run_details.composer.error_not_live",
	);
	assert.equal(
		childSendFailure({ status: 404, code: "unknown_job" }).messageKey,
		"ui.chat.run_details.composer.error_unknown_job",
	);
	assert.equal(
		childSendFailure({ status: 403, code: "foreign_job" }).messageKey,
		"ui.chat.run_details.composer.error_foreign_job",
	);
	assert.equal(
		childSendFailure({ status: 409, code: "attachment_missing" }).messageKey,
		"ui.chat.run_details.composer.error_attachment_missing",
	);
	// The backend's own admission words travel verbatim for model/size refusals.
	const refused = childSendFailure({
		status: 422,
		code: "model_refused",
		message: "This model does not accept audio.",
	});
	assert.equal(refused.message, "This model does not accept audio.");
	assert.equal(refused.messageKey, undefined);
	assert.equal(refused.retry, false);
	// A bare 404 (no code) is the route itself missing: the unsupported family.
	assert.equal(
		childSendFailure({ status: 404 }).messageKey,
		"ui.chat.run_details.composer.unsupported",
	);
	// Anything else keeps the transport's sentence and offers Retry.
	const other = childSendFailure({ status: 503, message: "runtime busy" });
	assert.equal(other.message, "runtime busy");
	assert.equal(other.retry, true);
	assert.equal(other.resumable, false);
	// A non-object throw is still a classified failure, never a crash.
	assert.equal(childSendFailure("boom").retry, true);
});

const absentReadings = {
	contextTokens: null,
	contextWindow: null,
	subtreeCost: null,
	subtreeCostKnowledge: "unknown",
};

test("childStatusFrontend: the strip reads the child's model, effort and rungs", () => {
	const frontend = childStatusFrontend({
		sessionId,
		status: {
			model: {
				provider: "anthropic",
				model_id: "claude-x",
				label: "Claude X",
			},
			effort: "high",
			effort_choices: ["low", "medium", "high", ""],
			streaming: true,
		},
		row: { ...absentReadings, modelLabel: "roster label", streaming: false },
	});
	assert.equal(frontend.session_id, sessionId);
	assert.deepEqual(frontend.effective_model, {
		provider: "anthropic",
		model_id: "claude-x",
		display_name: "Claude X",
		reasoning_effort: "high",
		reasoning_efforts: ["low", "medium", "high"],
	});
	assert.equal(frontend.selected_model, frontend.effective_model);
	assert.deepEqual(modelIdentity(frontend.effective_model), {
		name: "Claude X",
		selector: "anthropic/claude-x",
	});
	// THE ROW'S `streaming` OUTRANKS THE STATUS READ'S (round 1, m1): the row
	// rides the live roster channel, the status read is a one-shot at open.
	assert.equal(frontend.streaming, false);
	// A row without the field (an older runtime) falls back to the status read.
	assert.equal(
		childStatusFrontend({
			sessionId,
			status: { streaming: true },
			row: { ...absentReadings, modelLabel: null },
		}).streaming,
		true,
	);
	// Before the status read answers, the roster row's label is the model.
	const fallback = childStatusFrontend({
		sessionId,
		status: null,
		row: { ...absentReadings, modelLabel: "gpt-9", streaming: true },
	});
	assert.equal(fallback.effective_model?.display_name, null);
	assert.deepEqual(modelIdentity(fallback.effective_model), {
		name: "gpt-9",
		selector: "gpt-9",
	});
	assert.equal(fallback.streaming, true);
	// No model anywhere is null, not an empty spec.
	assert.equal(
		childStatusFrontend({
			sessionId,
			status: {},
			row: { ...absentReadings, modelLabel: null },
		}).effective_model,
		null,
	);
	// Keys: the draft and the speech registration are per child, and distinct
	// from the parent's conversation id / default registration.
	assert.equal(
		childDraftKey(sessionId, childId),
		`subagent:${sessionId}:${childId}`,
	);
	assert.equal(childSpeechRegistrationId(childId), `subagent:${childId}`);
});

test("child status separates the effective fallback from the selected model", () => {
	const frontend = childStatusFrontend({
		sessionId,
		status: {
			model: {
				provider: "deepseek",
				model_id: "deepseek-flash",
				label: "DeepSeek Flash",
				requested_label: "anthropic/gpt-6.3-astra",
			},
			selected_model: {
				provider: "anthropic",
				model_id: "gpt-6.3-astra",
				label: "anthropic/gpt-6.3-astra",
			},
			effort: "high",
			effort_choices: ["low", "high"],
		},
		row: { ...absentReadings, modelLabel: "anthropic/gpt-6.3-astra" },
	});
	// Effective: the fallback that is serving, with the effort rungs it accepts.
	assert.deepEqual(frontend.effective_model, {
		provider: "deepseek",
		model_id: "deepseek-flash",
		display_name: "DeepSeek Flash",
		reasoning_effort: "high",
		reasoning_efforts: ["low", "high"],
	});
	// Selected: the child's own pick, identity only, and no bare selector name.
	assert.equal(frontend.selected_model.provider, "anthropic");
	assert.equal(frontend.selected_model.model_id, "gpt-6.3-astra");
	assert.equal(
		frontend.selected_model.display_name,
		null,
		"a bare selector is not a name",
	);
	assert.equal(frontend.selected_model.reasoning_effort ?? null, null);
	assert.equal(frontend.selected_model.reasoning_efforts ?? null, null);
	assert.deepEqual(modelIdentity(frontend.selected_model), {
		name: "gpt-6.3-astra",
		selector: "anthropic/gpt-6.3-astra",
	});
});

test("an older backend without selected_model mirrors selected from effective", () => {
	const frontend = childStatusFrontend({
		sessionId,
		status: {
			model: {
				provider: "deepseek",
				model_id: "deepseek-flash",
				label: "DeepSeek Flash",
			},
			effort: "low",
			effort_choices: ["low", "high"],
		},
		row: { ...absentReadings, modelLabel: "ignored roster label" },
	});
	assert.equal(frontend.selected_model, frontend.effective_model);
	assert.deepEqual(modelIdentity(frontend.selected_model), {
		name: "DeepSeek Flash",
		selector: "deepseek/deepseek-flash",
	});
});

const geminiSelector = "google-vertex/gemini-4-neon";
const childModelReading = (model, modelLabel = "Previous Child Model") =>
	childStatusFrontend({
		sessionId,
		status: { model },
		row: { ...absentReadings, modelLabel },
	});

test("child status uses the canonical display name without changing the selected child identity", () => {
	const { effective_model, selected_model } = childModelReading({
		provider: "google-vertex",
		model_id: "gemini-4-neon",
		label: geminiSelector,
		display_name: " Gemini 4 Neon ",
		requested_label: "openai/gpt-5",
	});
	assert.deepEqual(modelIdentity(effective_model), {
		name: "Gemini 4 Neon",
		selector: geminiSelector,
	});
	assert.equal(selected_model.model_id, "gemini-4-neon");
	assert.equal(modelSelector(selected_model), geminiSelector);
});

test("legacy child status renders the compact ID, not the full selector as a name", () => {
	const { effective_model } = childModelReading({
		provider: "google-vertex",
		model_id: "gemini-4-neon",
		label: geminiSelector,
	});
	assert.deepEqual(modelIdentity(effective_model), {
		name: "gemini-4-neon",
		selector: geminiSelector,
	});
});

test("unknown child display metadata cannot borrow a name from the roster", () => {
	for (const display_name of [null, "", "   ", "Unknown", 7, geminiSelector]) {
		const { effective_model } = childModelReading({
			provider: "google-vertex",
			model_id: "gemini-4-neon",
			display_name,
		});
		assert.deepEqual(modelIdentity(effective_model), {
			name: "gemini-4-neon",
			selector: geminiSelector,
		});
	}
	assert.deepEqual(
		modelIdentity(childModelReading(null, geminiSelector).effective_model),
		{ name: "gemini-4-neon", selector: geminiSelector },
	);
	assert.equal(
		childModelReading({ display_name: "Gemini 4 Neon" }, null).effective_model,
		null,
		"unattached display metadata cannot become an ID",
	);
});

test("child shelf reads only child occupancy and reported subtree spend", () => {
	const shelf = (fields) => {
		const [row] = deriveRunDetails({
			jobs: [{ id: childId, type: "task", ...fields }],
			todos: [],
		}).lineage;
		return childStatusFrontend({ sessionId, status: null, row });
	};
	const known = shelf({
		usage: { context_tokens: 23_100, input_tokens: 712_000 },
		context_window: 200_000,
		direct_cost: 0.08,
		direct_cost_knowledge: "partial",
	});
	assert.equal(known.context_tokens, 23_100);
	assert.equal(known.context_window, 200_000);
	assert.equal(known.context_is_estimate, false);
	assert.equal(known.cumulative_parent_cost, 0.08);
	assert.equal(known.subagent_cost, null, "descendants are already included");
	assert.equal(known.cwd, "", "no working directory was inferred");
	assert.equal(sessionCost(known).text, "≥$0.080");

	const missing = shelf({
		usage: { input_tokens: 712_000 },
		direct_cost: 0.08,
		direct_cost_knowledge: "unknown",
	});
	assert.equal(missing.context_tokens, null, "input sum is not occupancy");
	assert.equal(missing.context_window, null);
	assert.equal(missing.cumulative_parent_cost, null);
	assert.equal(sessionCost(missing).text, "");
	assert.equal(sessionCost(shelf({ direct_cost: 0.08 })).knowledge, "exact");
	const zero = shelf({
		usage: { context_tokens: 0, input_tokens: 712_000 },
		context_window: 0,
		direct_cost: 0,
		direct_cost_knowledge: "exact",
	});
	assert.equal(zero.context_tokens, 0);
	assert.equal(zero.context_window, null);
	assert.equal(zero.cumulative_parent_cost, 0);
	assert.equal(sessionCost(zero).text, "", "shared zero-cost display policy");
});

test("child elapsed clock is scoped, settles at the wire time, and omits unknown durations", () => {
	const live = { status: "running", startSeconds: 100, settledSeconds: null };
	assert.deepEqual(childJobDuration(live, 130_000, 430_000), {
		banked: 0,
		startedAt: 400_000,
	});
	const done = { ...live, status: "done", settledSeconds: 112 };
	assert.deepEqual(childJobDuration(done, 1_000_000, 2_000_000), {
		banked: 12,
		startedAt: null,
	});
	assert.deepEqual(childJobDuration({ ...done, settledSeconds: 100 }, 0, 0), {
		banked: 0,
		startedAt: null,
	});
	assert.equal(childJobDuration({ ...done, settledSeconds: 99 }, 0, 0), null);
	assert.equal(childJobDuration({ ...live, startSeconds: null }, 0, 0), null);
	assert.equal(childJobDuration({ ...live, status: "done" }, 0, 0), null);
	assert.equal(childJobDuration({ ...live, status: "queued" }, 0, 0), null);
	assert.equal(childJobDuration({ ...live, paused: true }, 0, 0), null);
});

test("childSteerHintKey: the Send hint follows the busy default without promising Esc", () => {
	assert.equal(
		childSteerHintKey("steer"),
		"ui.chat.run_details.composer.steer_hint_steer",
	);
	assert.equal(
		childSteerHintKey("queue"),
		"ui.chat.run_details.composer.steer_hint_queue",
	);
	assert.equal(
		childSteerHintKey("both"),
		"ui.chat.run_details.composer.steer_hint_both",
	);
	// The English copy the keys name: no Esc clause anywhere (Esc never stops a
	// child from this box), and the chord each sentence names is its mode's.
	const en = JSON.parse(
		readFileSync("src/i18n/catalogues/en/ui.chat.run_details.json", "utf8"),
	);
	for (const key of [
		"ui.chat.run_details.composer.stop_hint",
		"ui.chat.run_details.composer.steer_hint_steer",
		"ui.chat.run_details.composer.steer_hint_queue",
		"ui.chat.run_details.composer.steer_hint_both",
	]) {
		assert.ok(typeof en[key] === "string" && en[key].length > 0, key);
		assert.doesNotMatch(en[key], /Esc/, `${key} must not promise Esc`);
	}
	assert.match(en["ui.chat.run_details.composer.stop_hint"], /Pause/);
});

test("cardPlacement: the child picker is start-aligned to its chip and stays inside the viewport (D3)", () => {
	const viewport = { width: 1280, height: 900 };
	// A chip at the composer's left edge inside a pane whose seam is at 816:
	// the designer measured the end-aligned card at 715..1003, 101 px over the
	// parent's transcript. Start-aligned it begins AT the chip.
	const chip = { left: 828, right: 900, top: 820, bottom: 844 };
	const start = cardPlacement(chip, viewport, { align: "start" });
	assert.equal(start.left, 828);
	assert.ok(start.left >= 816, "the card does not cross the pane seam");
	// The default is unchanged for the pane's right-edge cancel cards.
	const end = cardPlacement(chip, viewport);
	assert.equal(end.left, 900 - CARD_WIDTH);
	// Clamped at the viewport's right edge when the chip sits near it.
	const nearEdge = cardPlacement(
		{ left: 1200, right: 1240, top: 820, bottom: 844 },
		viewport,
		{ align: "start" },
	);
	assert.equal(nearEdge.left, viewport.width - CARD_WIDTH - 8);
	// And never left of the 8 px gutter.
	assert.equal(
		cardPlacement({ left: 2, right: 40, top: 10, bottom: 30 }, viewport, {
			align: "start",
		}).left,
		8,
	);
	// The vertical rule is the shared one: a chip 56 px above the viewport's
	// bottom has no room for the card below it, so it flips above the chip.
	assert.equal(start.top, undefined);
	assert.equal(start.bottom, viewport.height - 820 + 6);
	const roomy = cardPlacement(
		{ left: 828, right: 900, top: 100, bottom: 124 },
		viewport,
		{ align: "start" },
	);
	assert.equal(roomy.top, 124 + 6);
	assert.equal(roomy.bottom, undefined);
});

test("desktop-contract: the five child ops map onto § 3.6's routes", () => {
	const message = desktopRequestSchema.parse({
		op: "subagents.message",
		sessionId,
		childId,
		requestId,
		text: "hello",
		delivery: "queue",
		resume: true,
		model: "anthropic/claude-x",
		inputMode: "dictated",
	});
	const endpoint = desktopEndpoint(message);
	assert.equal(
		endpoint.path,
		`/v1/desktop/sessions/${sessionId}/children/${childId}/messages`,
	);
	assert.equal(endpoint.method, "POST");
	assert.deepEqual(endpoint.body, {
		request_id: requestId,
		text: "hello",
		images: [],
		input_mode: "dictated",
		delivery: "queue",
		resume: true,
		model: "anthropic/claude-x",
	});
	// A live send carries NO resume key at all — not `false` — and no `mode`.
	const plain = desktopEndpoint(
		desktopRequestSchema.parse({
			op: "subagents.message",
			sessionId,
			childId,
			requestId,
			text: "steer",
			resume: false,
		}),
	);
	assert.deepEqual(plain.body, {
		request_id: requestId,
		text: "steer",
		images: [],
	});
	assert.ok(!("mode" in plain.body));

	const model = desktopEndpoint(
		desktopRequestSchema.parse({
			op: "subagents.set_model",
			sessionId,
			childId,
			requestId,
			provider: "openai",
			modelId: "gpt-9",
		}),
	);
	assert.equal(
		model.path,
		`/v1/desktop/sessions/${sessionId}/children/${childId}/model`,
	);
	assert.deepEqual(model.body, {
		request_id: requestId,
		provider: "openai",
		model_id: "gpt-9",
	});
	const effort = desktopEndpoint(
		desktopRequestSchema.parse({
			op: "subagents.set_model",
			sessionId,
			childId,
			requestId,
			effort: "high",
		}),
	);
	assert.deepEqual(effort.body, { request_id: requestId, effort: "high" });

	const recall = desktopEndpoint(
		desktopRequestSchema.parse({
			op: "subagents.recall",
			sessionId,
			childId,
			requestId,
			commandId: requestId,
		}),
	);
	assert.equal(
		recall.path,
		`/v1/desktop/sessions/${sessionId}/children/${childId}/recall`,
	);
	assert.deepEqual(recall.body, {
		request_id: requestId,
		command_id: requestId,
	});

	const pause = desktopEndpoint(
		desktopRequestSchema.parse({
			op: "subagents.pause",
			sessionId,
			childId,
			requestId,
		}),
	);
	assert.equal(
		pause.path,
		`/v1/desktop/sessions/${sessionId}/children/${childId}/pause`,
	);
	assert.equal(pause.method, "POST");
	assert.deepEqual(pause.body, { request_id: requestId });

	const status = desktopEndpoint(
		desktopRequestSchema.parse({ op: "subagents.status", sessionId, childId }),
	);
	assert.equal(
		status.path,
		`/v1/desktop/sessions/${sessionId}/children/${childId}/status`,
	);
	assert.equal(status.method, "GET");

	// The ids are contained: a path-shaped child id is refused at the schema.
	for (const bad of ["../config", "abc", "0123456789ab/x", ""]) {
		assert.throws(
			() =>
				desktopRequestSchema.parse({
					op: "subagents.status",
					sessionId,
					childId: bad,
				}),
			`child id ${JSON.stringify(bad)} must be refused`,
		);
	}
	// A message needs a request id, like `sessions.message`.
	assert.throws(() =>
		desktopRequestSchema.parse({
			op: "subagents.message",
			sessionId,
			childId,
			text: "x",
		}),
	);
});

/** The store state that spells "the unified right canvas is open and drawable". */
const rightCanvasState = (overrides = {}) => ({
	isRightCanvasOpen: true,
	isAskDrawerOpen: false,
	rightSlotWidth: 0,
	rightSlotRoute: { mounted: true, session: true },
	...overrides,
});

test("resolveRightSlotWidth: unified Right Canvas defaults to 50% split within floor/ceiling/chat-floor", () => {
	for (const row of [1000, 1100, 1400, 2000, 2600]) {
		const expected = Math.min(
			Math.min(
				RIGHT_SLOT_MAX_PX,
				Math.max(CANVAS_PANE_MIN_PX, Math.floor(row / 2)),
			),
			Math.max(0, row - CHAT_PANE_MIN_PX),
		);
		assert.equal(
			resolveRightSlotWidth(row, rightCanvasState()),
			expected,
			`row ${row}: unset width defaults to 50% split within floor and ceiling`,
		);
		assert.equal(
			resolveRightCanvasWidth({
				rowWidth: row,
				rightSlotWidth: 0,
				tabFloor: CANVAS_PANE_MIN_PX,
			}),
			expected,
		);
	}
	// A 1100px row splits 550/550 — both sides above the conversation's 480 floor.
	assert.equal(resolveRightSlotWidth(1100, rightCanvasState()), 550);
	// A dragged preference overrides the 50% default until reset to 0.
	assert.equal(
		resolveRightSlotWidth(1600, rightCanvasState({ rightSlotWidth: 900 })),
		900,
	);
	// Narrow rows: the conversation keeps its floor.
	assert.equal(resolveRightSlotWidth(900, rightCanvasState()), 420);
	// The ceiling holds on a very wide row.
	assert.equal(
		resolveRightSlotWidth(4000, rightCanvasState()),
		RIGHT_SLOT_MAX_PX,
	);
	// Unmeasured row: fallback preference stands.
	assert.equal(
		resolveRightSlotWidth(0, rightCanvasState()),
		DEFAULT_RIGHT_SLOT_WIDTH,
	);
});
