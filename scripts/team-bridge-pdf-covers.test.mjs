import assert from "node:assert/strict";
import Module from "node:module";
import { afterEach, beforeEach, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

// Real shared cards and byte clients, synthetic IPC/visibility/worker ports.
// Raster pixels are exercised separately by bridge-pdf-cover.stories.tsx.
const dom = new JSDOM("<!doctype html><div id='root'></div>", {
	url: "http://localhost/",
});
globalThis.window = dom.window;
globalThis.document = dom.window.document;
for (const name of [
	"HTMLElement",
	"Element",
	"Node",
	"NodeFilter",
	"MutationObserver",
	"CustomEvent",
	"HTMLInputElement",
	"getComputedStyle",
])
	globalThis[name] = dom.window[name];
globalThis.localStorage = dom.window.localStorage;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { createRoot } = await import("react-dom/client");
const feature = "./src/renderer/src/features/team-bridge";
const { outputFiles } = await build({
	stdin: {
		contents: `
export { TeamBridgeMessageAttachments, TeamBridgeScheduledAttachments } from '${feature}/team-bridge-attachments';
export { AuditAttachmentGroup } from '${feature}/attachments/audit-attachment-group';
export { pdfCoverFixture } from '${feature}/attachments/bridge-pdf-cover.fixture';
export { PDF_COVER_EAGER_MAX_BYTES, PDF_COVER_MAX_BYTES, pdfCoverScale } from '${feature}/attachments/bridge-pdf-cover-limits';
export { toBridgeFileDescriptor } from '${feature}/attachments/attachment-model';
export { setLocale } from './src/i18n';`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	platform: "node",
	format: "cjs",
	write: false,
	external: ["react", "react-dom", "@tanstack/react-query"],
	tsconfig: "tsconfig.app.json",
	define: {
		"import.meta.env": "{}",
		// This Node test stubs the constructor, not Vite asset resolution.
		"import.meta.url": '"file:///synthetic/bridge-cover-test.js"',
	},
	loader: { ".css": "empty", ".svg": "text", ".png": "dataurl" },
});
const candidate = new Module(`${process.cwd()}/scripts/bridge-pdf-test.cjs`);
candidate.paths = Module._nodeModulePaths(process.cwd());
candidate._compile(outputFiles[0].text, candidate.id);
const m = candidate.exports;
m.setLocale("en");

const account = "acct_synthetic_cover";
const tenant = "org_synthetic_cover";
const room = "bcv_synthetic_cover";
const messageId = "bmsg_synthetic_cover";
const attachmentId = "batt_synthetic_cover";
const pdf = m.pdfCoverFixture();
const file = {
	id: attachmentId,
	class: "pdf",
	size: pdf.byteLength,
	display_name: "Private test cover.pdf",
	state: "bound",
	download_only: true,
};
const message = {
	id: messageId,
	conversation_id: room,
	seq: 1,
	sender: { account_id: account, kind: "human", display_label: "Synthetic" },
	body: "",
	origin: "human",
	created_at: "2026-12-09T00:00:00Z",
	files: [file],
};
const member = (props = {}) =>
	React.createElement(m.TeamBridgeMessageAttachments, {
		message,
		accountId: account,
		tenantId: tenant,
		...props,
	});
const audit = (props = {}) =>
	React.createElement(m.AuditAttachmentGroup, {
		attachments: [],
		count: 0,
		files: [m.toBridgeFileDescriptor(file)],
		scope: {
			accountId: account,
			tenantId: tenant,
			conversationId: room,
			messageId,
		},
		...props,
	});
const rootElement = document.getElementById("root");
const cover = "[data-bridge-pdf-cover]";
const trigger = "[data-bridge-pdf-cover-trigger]";
const filenamePattern = /Private test cover\.pdf/;
const filenameInLabel = /aria-label="Private test/;
const paperError = /Preview unavailable/;
const phase = () => rootElement.querySelector(cover)?.dataset.bridgePdfCover;
const deferred = () => Promise.withResolvers();
const refusal = { kind: "error", status: 404, detail: "Synthetic refusal" };
const answer = (data = pdf) => ({
	kind: "bytes",
	status: 200,
	mimeType: "application/octet-stream",
	data,
});
const receipt = (values = {}) => ({
	op: "team_bridge.attachment",
	mode: "file",
	tenantId: tenant,
	conversationId: room,
	messageId,
	attachmentId,
	expectedAccountId: account,
	...values,
});
let app;
let reads;
let observers;
let workers;
let draw;

beforeEach(() => {
	app = createRoot(rootElement);
	reads = [];
	observers = new Map();
	workers = [];
	draw = [];
	globalThis.IntersectionObserver = class {
		constructor(callback) {
			this.callback = callback;
		}
		observe(target) {
			this.target = target;
			observers.set(target, this.callback);
		}
		disconnect() {
			observers.delete(this.target);
		}
	};
	globalThis.Worker = class extends EventTarget {
		constructor(url, options) {
			super();
			this.url = url;
			this.options = options;
			workers.push(this);
		}
		postMessage(data, transfer) {
			this.data = structuredClone(data, { transfer });
		}
		terminate() {
			this.terminated = true;
		}
	};
	globalThis.ImageBitmap = class {
		width = 300;
		height = 400;
		close() {
			this.closed = true;
		}
	};
	dom.window.HTMLCanvasElement.prototype.getContext = () => ({
		drawImage: (bitmap) => draw.push(bitmap),
	});
	useRelay(() => refusal);
});
afterEach(async () => {
	await act(() => app.unmount());
	assert.equal(observers.size, 0);
});
function useRelay(respond) {
	window.api = {
		desktop: {
			media: async (request, payload) => {
				assert.equal(payload, null);
				reads.push(request);
				return respond(request);
			},
		},
	};
}
const paint = (child) => act(() => app.render(child));
const intersect = (target = rootElement.querySelector(cover), visible = true) =>
	act(() => observers.get(target)([{ target, isIntersecting: visible }]));
const finishRaster = (worker, bitmap) =>
	act(() =>
		worker.dispatchEvent(new MessageEvent("message", { data: bitmap })),
	);

const noAuthVariants = [
	["missing member account", () => member({ accountId: undefined })],
	["missing member tenant", () => member({ tenantId: null })],
	[
		"count-only member",
		() => member({ message: { ...message, files: [], file_count: 1 } }),
	],
	["owner without authority", () => audit({ scope: null })],
	[
		"filename or claimed MIME without the sniffed class",
		() =>
			member({
				message: {
					...message,
					files: [{ ...file, class: "other", mime: "application/pdf" }],
				},
			}),
	],
	[
		"expired owner",
		() =>
			audit({
				files: [m.toBridgeFileDescriptor({ ...file, state: "expired" })],
			}),
	],
	[
		"unbound scheduled",
		() =>
			React.createElement(m.TeamBridgeScheduledAttachments, {
				attachments: [
					{
						id: attachmentId,
						mime: "application/octet-stream",
						size: file.size,
						state: "reserved",
					},
				],
				accountId: account,
			}),
	],
	[
		"oversized member",
		() =>
			member({
				message: {
					...message,
					files: [{ ...file, size: m.PDF_COVER_MAX_BYTES + 1 }],
				},
			}),
	],
];

test("no cover read or control for missing authority, count-only, expired or oversized metadata", async () => {
	for (const [label, render] of noAuthVariants) {
		await paint(render());
		assert.equal(
			rootElement.querySelector(`${cover}, ${trigger}`),
			null,
			label,
		);
	}
	assert.deepEqual(reads, []);
});

test("member cover reads only after intersection, using the exact tuple; 404 is inert", async () => {
	await paint(member({ tenantId: "org_wrong_cover" }));
	assert.equal(phase(), "idle");
	assert.deepEqual(reads, []);
	await intersect(undefined, false);
	assert.deepEqual(reads, []);
	await intersect();
	assert.deepEqual(reads, [receipt({ tenantId: "org_wrong_cover" })]);
	assert.equal(phase(), "unavailable");
	assert.match(rootElement.textContent, paperError);
	assert.match(rootElement.textContent, filenamePattern);
	assert.doesNotMatch(rootElement.innerHTML, filenameInLabel);
	assert.equal(
		rootElement.querySelectorAll("button").length,
		1,
		"Save remains available independently",
	);
	assert.deepEqual(workers, []);
});

test("member PDF covers coexist with the inline gallery and playable fallback", async (t) => {
	const png = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
		"base64",
	);
	const image = {
		...file,
		id: "batt_cover_plot",
		class: "other",
		display_name: "Synthetic plot.png",
		size: png.length,
	};
	const video = {
		...file,
		id: "batt_cover_video",
		class: "other",
		display_name: "Synthetic clip.mp4",
	};
	// JSDOM has no raster decoder. Keep the real signature, binding, URL and
	// gallery paths; make the playable's valid relay response fail its own sniff.
	const prototype = dom.window.Image.prototype;
	const decode = Object.getOwnPropertyDescriptor(prototype, "decode");
	Object.defineProperty(prototype, "decode", {
		configurable: true,
		value: async () => {},
	});
	t.after(() => {
		if (decode) Object.defineProperty(prototype, "decode", decode);
		else Reflect.deleteProperty(prototype, "decode");
	});
	useRelay(({ attachmentId }) => answer(attachmentId === image.id ? png : pdf));
	await paint(member({ message: { ...message, files: [file, image, video] } }));
	const paper = rootElement.querySelector(cover);
	assert.ok(paper, "the PDF uses a default card with a cover");
	assert.match(
		paper.closest("[data-bridge-file-card]").textContent,
		filenamePattern,
	);
	assert.deepEqual(reads, []);
	await intersect(paper);
	await finishRaster(workers[0], new ImageBitmap());
	assert.equal(phase(), "ready");

	const openImage = rootElement.querySelector(
		"button[data-attachment-reserved][aria-describedby]",
	);
	await act(() => openImage.click());
	const dialog = document.querySelector('[role="dialog"]');
	assert.equal(dialog.querySelector("h2").textContent, "Image 1 of 1");
	assert.ok(dialog.querySelector("[data-image-viewport] img"));
	await act(() =>
		dialog.dispatchEvent(
			new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
		),
	);
	assert.equal(document.querySelector('[role="dialog"]'), null);

	await act(() =>
		rootElement.querySelector('[data-bridge-playback="idle"] button').click(),
	);
	const fallback = rootElement.querySelector(
		'[data-bridge-file-card][data-bridge-playback="unavailable"]',
	);
	assert.equal(fallback.querySelector(cover), null);
	assert.deepEqual([...rootElement.querySelectorAll(cover)], [paper]);
	assert.equal(phase(), "ready");
	assert.equal(workers.length, 1);
	assert.deepEqual(reads, [
		receipt(),
		receipt({ attachmentId: image.id }),
		receipt({ attachmentId: video.id }),
	]);
});

test("audit requires a fresh press under its current owner; a cover is not review evidence", async () => {
	const reviewStates = [];
	const pending = deferred();
	useRelay((request) =>
		request.expectedAccountId === account ? pending.promise : refusal,
	);
	const review = {
		revision: "synthetic-revision",
		onState: (...state) => reviewStates.push(state),
	};
	await paint(audit({ review }));
	assert.deepEqual(reads, []);
	assert.equal(rootElement.querySelector(cover), null);
	await act(() => rootElement.querySelector(trigger).click());
	const auditReceipt = receipt({ op: "team_bridge.owner_audit.attachment" });
	assert.deepEqual(reads, [auditReceipt]);
	const other = "acct_wrong_cover";
	try {
		await paint(
			audit({
				review,
				scope: {
					accountId: other,
					tenantId: tenant,
					conversationId: room,
					messageId,
				},
			}),
		);
		assert.equal(rootElement.querySelector(cover), null);
		assert.deepEqual(reads, [auditReceipt]);
		await act(() => rootElement.querySelector(trigger).click());
		assert.deepEqual([...reads], [auditReceipt], "no second explicit IPC yet");
		assert.equal(phase(), "loading");
	} finally {
		await act(() => pending.resolve(answer()));
	}
	assert.deepEqual(workers, []);
	assert.deepEqual(reads, [
		auditReceipt,
		{ ...auditReceipt, expectedAccountId: other },
	]);
	assert.equal(phase(), "unavailable");
	assert.deepEqual(reviewStates, []);
});

test("owner Preview finishes while an abandoned member IPC read is still pending", async () => {
	const pending = deferred();
	const ownerAccount = "acct_owner_cover";
	const ownerTenant = "org_owner_cover";
	const ownerReceipt = receipt({
		op: "team_bridge.owner_audit.attachment",
		expectedAccountId: ownerAccount,
		tenantId: ownerTenant,
	});
	useRelay((request) =>
		request.op === "team_bridge.attachment" ? pending.promise : answer(),
	);
	const bitmap = new ImageBitmap();
	let abandoned;
	try {
		await paint(member());
		abandoned = rootElement.querySelector("canvas");
		await intersect();
		assert.deepEqual(reads, [receipt()]);
		await paint(
			audit({
				scope: {
					accountId: ownerAccount,
					tenantId: ownerTenant,
					conversationId: room,
					messageId,
				},
			}),
		);
		assert.deepEqual(reads, [receipt()]);
		await act(() => rootElement.querySelector(trigger).click());
		assert.deepEqual([...reads], [receipt(), ownerReceipt]);
		assert.equal(workers.length, 1);
		await finishRaster(workers[0], bitmap);
		assert.equal(phase(), "ready");
		assert.deepEqual(draw, [bitmap]);
	} finally {
		await act(() => pending.resolve(answer()));
	}
	assert.deepEqual(reads, [receipt(), ownerReceipt]);
	assert.equal(workers.length, 1);
	assert.equal(phase(), "ready");
	assert.deepEqual(draw, [bitmap]);
	assert.deepEqual([abandoned.width, abandoned.height], [0, 0]);
});

test("an abandoned eager IPC keeps its slot and never drains offscreen or stale rows", async () => {
	const pending = deferred();
	const replacement = "acct_replaced";
	useRelay((request) =>
		request.expectedAccountId === replacement ? refusal : pending.promise,
	);
	try {
		await paint(
			member({
				message: { ...message, files: [file, { ...file, id: "batt_queued" }] },
			}),
		);
		const [first, second] = rootElement.querySelectorAll(cover);
		await intersect(first);
		await intersect(second);
		assert.deepEqual(reads, [receipt()]);
		await intersect(first, false);
		await intersect(first);
		assert.deepEqual(reads, [receipt()]);
		await intersect(second, false);
		assert.equal(second.dataset.bridgePdfCover, "idle");
		await paint(member({ accountId: replacement }));
		await intersect();
		assert.deepEqual([...reads], [receipt()], "no second eager IPC yet");
		assert.equal(phase(), "loading");
	} finally {
		await act(() => pending.resolve(answer()));
	}
	assert.deepEqual(reads, [
		receipt(),
		receipt({ expectedAccountId: replacement }),
	]);
	assert.deepEqual(workers, []);
	assert.equal(phase(), "unavailable");
});

test("overlapping eager and explicit reads share one raster, discarding a cancelled waiter", async () => {
	const eager = deferred();
	const explicit = deferred();
	const nextId = "batt_next_cover";
	const nextBytes = new Uint8Array(pdf.length + 1);
	nextBytes.set(pdf);
	const ownerReceipt = receipt({ op: "team_bridge.owner_audit.attachment" });
	useRelay((request) => {
		if (request.op === "team_bridge.attachment") return eager.promise;
		return request.attachmentId === nextId
			? answer(nextBytes)
			: explicit.promise;
	});
	try {
		await paint(
			React.createElement(
				React.Fragment,
				null,
				member(),
				audit({
					files: [
						m.toBridgeFileDescriptor(file),
						m.toBridgeFileDescriptor({
							...file,
							id: nextId,
							size: nextBytes.length,
						}),
					],
				}),
			),
		);
		const [first, next] = rootElement.querySelectorAll(trigger);
		await intersect();
		await act(() => first.click());
		await act(() => next.click());
		assert.deepEqual([...reads], [receipt(), ownerReceipt]);
		await act(() => eager.resolve(answer()));
		assert.equal(workers.length, 1);
		await act(() => explicit.resolve(answer()));
		assert.equal(
			workers.length,
			1,
			"no second raster while the eager worker runs",
		);
		assert.deepEqual(
			[...reads],
			[receipt(), ownerReceipt],
			"the waiter still owns the explicit lane",
		);

		await act(() => first.click());
		assert.deepEqual(reads, [
			receipt(),
			ownerReceipt,
			{ ...ownerReceipt, attachmentId: nextId },
		]);
		assert.equal(
			workers.length,
			1,
			"cancelling the waiter did not touch the active worker",
		);
		assert.equal(workers[0].terminated, undefined);
		const firstBitmap = new ImageBitmap();
		await finishRaster(workers[0], firstBitmap);
		assert.equal(workers.length, 2);
		assert.equal(workers[0].terminated, true);
		assert.deepEqual(new Uint8Array(workers[1].data), nextBytes);
		const nextBitmap = new ImageBitmap();
		await finishRaster(workers[1], nextBitmap);
		assert.deepEqual(draw, [firstBitmap, nextBitmap]);
		assert.deepEqual(
			[...rootElement.querySelectorAll(cover)].map(
				(item) => item.dataset.bridgePdfCover,
			),
			["ready", "ready"],
		);
	} finally {
		await act(() => {
			eager.resolve(refusal);
			explicit.resolve(refusal);
		});
	}
});

test("a rejected header or oversized response never starts the lazy worker", async () => {
	const oversized = new Uint8Array(m.PDF_COVER_EAGER_MAX_BYTES + 1);
	oversized.set(pdf.subarray(0, 5));
	for (const [index, bytes] of [
		new TextEncoder().encode("not a PDF"),
		oversized,
	].entries()) {
		useRelay(() => answer(bytes));
		await paint(
			member({ message: { ...message, id: `bmsg_invalid_${index}` } }),
		);
		await intersect();
		assert.equal(phase(), "unavailable");
	}
	assert.equal(reads.length, 2);
	assert.deepEqual(workers, []);
	assert.equal(m.pdfCoverScale(600, 800), 0.5);
	assert.equal(m.pdfCoverScale(100, 14_401), null);
});

test("a 2.4 MiB member PDF needs an explicit Preview, and remains a member read", async () => {
	const bytes = new Uint8Array(Math.round(2.4 * m.PDF_COVER_EAGER_MAX_BYTES));
	bytes.set(pdf);
	useRelay(() => answer(bytes));
	await paint(
		member({
			message: { ...message, files: [{ ...file, size: bytes.length }] },
		}),
	);
	assert.deepEqual(reads, []);
	assert.equal(rootElement.querySelector(cover), null);
	assert.equal(observers.size, 0);
	await act(() => rootElement.querySelector(trigger).click());
	assert.deepEqual(reads, [receipt()]);
	assert.equal(workers[0].data.byteLength, bytes.length);
	assert.equal(phase(), "loading");
});

test("removal terminates an in-flight raster and clears its canvas", async () => {
	useRelay(() => answer());
	await paint(member());
	await intersect();
	assert.equal(workers.length, 1);
	assert.equal(workers[0].terminated, undefined);
	const canvas = rootElement.querySelector("canvas");
	await paint(
		member({ message: { ...message, files: [{ ...file, state: "expired" }] } }),
	);
	assert.equal(workers[0].terminated, true);
	assert.equal(rootElement.querySelector("canvas"), null);
	assert.deepEqual([canvas.width, canvas.height], [0, 0]);
	assert.deepEqual(draw, []);
});

test("cover bitmap is consumed and released without changing the file or Save", async () => {
	useRelay(() => answer());
	await paint(member());
	await intersect();
	const [worker] = workers;
	const bitmap = new ImageBitmap();
	await finishRaster(worker, bitmap);
	assert.equal(phase(), "ready");
	assert.equal(worker.terminated, true);
	assert.equal(bitmap.closed, true);
	assert.deepEqual(draw, [bitmap]);
	assert.deepEqual(new Uint8Array(worker.data), pdf);
	assert.equal(pdf.byteLength, file.size);
	assert.equal(rootElement.querySelector("iframe, object, embed, a"), null);
	const save = rootElement.querySelector("button");
	const click = dom.window.HTMLAnchorElement.prototype.click;
	const timer = dom.window.setTimeout;
	const originalBlob = URL.createObjectURL;
	let saved;
	let blob;
	try {
		dom.window.HTMLAnchorElement.prototype.click = function () {
			saved = this.download;
		};
		dom.window.setTimeout = () => 0; // No native 60 s URL lease in JSDOM.
		URL.createObjectURL = (value) => {
			blob = value;
			return "blob:synthetic-cover-save";
		};
		await act(() => save.click());
		assert.equal(saved, file.display_name);
		assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), pdf);
		assert.deepEqual(reads, [receipt(), receipt()]);
	} finally {
		dom.window.HTMLAnchorElement.prototype.click = click;
		dom.window.setTimeout = timer;
		URL.createObjectURL = originalBlob;
	}
});
