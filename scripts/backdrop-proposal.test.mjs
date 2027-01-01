import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const bundle = await build({
	stdin: {
		contents: [
			'export { backgroundProposal, backdropReceipt } from "./src/renderer/src/features/chat/canonical/backdrop-proposal";',
			'export { EMPTY_TRANSCRIPT, applyEvent, applyHistoryPage } from "./src/renderer/src/features/chat/canonical/transcript-reducer";',
			'export { isTraceFoldable, staysVisibleWhileCollapsed, collapsePlan } from "./src/renderer/src/features/chat/canonical/turn-collapse-model";',
		].join("\n"),
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
		"@assets": "./src/renderer/src/assets",
	},
	define: { "import.meta.env": "{}" },
});
const {
	backgroundProposal,
	backdropReceipt,
	EMPTY_TRANSCRIPT,
	applyEvent,
	applyHistoryPage,
	isTraceFoldable,
	staysVisibleWhileCollapsed,
	collapsePlan,
} = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

const attachment = "ab".repeat(16);
const background = { attachment, target: "both", opacity: 17 };
const details = { key: "desktop.background", background };
const content = [
	{ type: "text", text: JSON.stringify({ status: "pending", background }) },
	{
		type: "attachment",
		kind: "image",
		attachment,
		content_type: "image/png",
		size_bytes: 128,
	},
];
const tool = { tool_name: "setting", tool_call_id: "propose1" };
const live = (receipt = details) =>
	applyEvent(
		applyEvent(
			EMPTY_TRANSCRIPT,
			{
				type: "tool_execution_start",
				...tool,
				args: { op: "propose", key: details.key, value: background },
			},
			1,
		),
		{
			type: "tool_execution_end",
			...tool,
			result: { content: receipt === details ? content : [], details: receipt },
			is_error: false,
		},
		2,
	).records.find((r) => r.kind === "tool");
const replay = (receipt = details) =>
	applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: [
			{
				id: "replay1",
				ts: 2,
				type: "message",
				payload: {
					role: "tool",
					...tool,
					content: receipt === details ? content : [],
					is_error: false,
					provider_payload: { details: receipt },
				},
			},
		],
		has_more: false,
		cursor_missing: false,
	}).records.find((r) => r.kind === "tool");

test("A live or replayed proposal is a review action even when the surrounding work is collapsed", () => {
	for (const record of [live(), replay()]) {
		assert.deepEqual(backgroundProposal(record), {
			image: record.images[0],
			target: "both",
			opacity: 17,
		});
		assert.equal(isTraceFoldable(record), false);
		assert.equal(staysVisibleWhileCollapsed(record), true);
		const rows = [
			{
				record: {
					kind: "user",
					id: "request",
					ts: 0,
					text: "Set my background",
				},
				gap: "turn",
				closesTurn: false,
			},
			...[1, 2, 3, 4, 5].map((i) => ({
				record: {
					...record,
					id: `read${i}`,
					toolName: "read",
					images: [],
					details: null,
				},
				gap: "trace",
				closesTurn: false,
			})),
			{ record, gap: "trace", closesTurn: false },
			{
				record: {
					kind: "assistant",
					id: "end",
					ts: 3,
					text: "Review the image.",
					streaming: false,
				},
				gap: "item",
				closesTurn: true,
			},
		];
		const plan = collapsePlan(rows, { live: false });
		assert.ok(
			!plan.runs
				.flatMap((run) => run.segments)
				.flatMap((segment) => segment.segmentIds ?? [])
				.includes(record.id),
		);
	}
});

test("visibility proposals require a settled setting receipt, never an image or raw arguments", () => {
	const base = { mode: "visibility", target: "both" };
	for (const change of [{ delta: -12 }, { opacity: 0 }, { reset: true }]) {
		const visibility = { ...base, ...change };
		const receipt = { key: details.key, background: visibility };
		for (const record of [live(receipt), replay(receipt)]) {
			assert.deepEqual(backgroundProposal(record), { visibility });
			assert.equal(isTraceFoldable(record), false);
			assert.equal(staysVisibleWhileCollapsed(record), true);
			for (const invalid of [
				{ toolName: "read" },
				{ phase: "running" },
				{ isError: true },
				{ stopped: true },
				{ details: null },
			])
				assert.equal(backgroundProposal({ ...record, ...invalid }), null);
		}
	}
	for (const change of [
		{},
		{ reset: false },
		{ delta: -101 },
		{ delta: 1.2 },
		{ opacity: 101 },
		{ delta: 12, opacity: 1 },
		{ reset: true, attachment },
		{ target: "everything", opacity: 22 },
		{ mode: "image", opacity: 3 },
	])
		assert.equal(
			backdropReceipt({ key: details.key, background: { ...base, ...change } }),
			null,
		);
});

test("A failed call, other tools, pasted text, forged digests and unrelated attachments cannot become review actions", () => {
	const record = live();
	for (const delta of [
		{ isError: true },
		{ phase: "running" },
		{ stopped: true },
		{ neverSent: true },
		{ toolName: "read" },
		{ details: null },
		{ images: [] },
		{ images: [{ ...record.images[0], attachment: "bb".repeat(16) }] },
		{ images: [{ ...record.images[0], kind: "audio" }] },
	]) {
		assert.equal(backgroundProposal({ ...record, ...delta }), null);
	}
	for (const delta of [
		{ target: "all" },
		{ opacity: -1 },
		{ opacity: 101 },
		{ opacity: 0.1 },
		{ opacity: "20" },
		{ attachment: "file:///secret" },
		{ attachment: "ab".repeat(17) },
	]) {
		assert.equal(
			backdropReceipt({ ...details, background: { ...background, ...delta } }),
			null,
		);
	}
});
