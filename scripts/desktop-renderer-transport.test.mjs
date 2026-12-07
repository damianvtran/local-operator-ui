import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { build } from "esbuild";

// Bundle the renderer transport in memory, the same way the main-process
// contract test does, so this guard runs the shipped TS rather than a copy.
// The module is renderer code, so `window` is the only global it needs.
const bundle = await build({
	stdin: {
		contents:
			'export * from "./src/renderer/src/shared/api/local-operator/desktop-api";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "neutral",
	mainFields: ["module", "main"],
	conditions: ["import"],
	write: false,
});
const source = bundle.outputFiles[0].text;

/*
 * The shared half of the desktop contract, for the machine vocabulary the refusals
 * carry. Bundled separately because `desktop-api` imports these rather than
 * re-exporting them, and a case that restated the strings would be asserting
 * against its own copy rather than against what the app renders.
 */
const refusalContractBundle = await build({
	stdin: {
		contents: [
			'export { DESKTOP_REFUSAL_CODE, DESKTOP_REFUSAL_COPY_KEY, DESKTOP_MACHINE_DETAIL } from "./src/shared/desktop-contract";',
			'export { t } from "./src/i18n";',
		].join("\n"),
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "neutral",
	mainFields: ["module", "main"],
	conditions: ["import"],
	write: false,
});
const {
	DESKTOP_REFUSAL_CODE,
	DESKTOP_REFUSAL_COPY_KEY,
	DESKTOP_MACHINE_DETAIL,
	t,
} = await import(
	`data:text/javascript;base64,${Buffer.from(refusalContractBundle.outputFiles[0].text).toString("base64")}`
);

/**
 * Import a fresh copy of the transport with `window.api.desktop.request` bound
 * to `request`. A fresh copy per test keeps the module-level deadline constant
 * from leaking timer state between cases.
 */
async function loadTransport(request) {
	globalThis.window = { api: { desktop: { request } } };
	return import(
		`data:text/javascript;base64,${Buffer.from(source).toString("base64")}#${Math.random()}`
	);
}

// Issue 89: `/v1/config` was accepted and never answered, so the IPC promise
// never settled. React Query's `retry` cannot help -- retry needs a settled
// rejection -- so `isConfigLoading` stayed true and Settings showed a spinner
// with no recovery. The contract this pins is that a desktop control which
// never settles becomes a REJECTION within the deadline, because only a
// rejection can reach an error state a user can act on.
test("a desktop control that never settles rejects instead of pending forever", async (t) => {
	const { desktopRequest, DesktopControlError } = await loadTransport(
		// The exact issue-89 fault: accepted, never answered, never rejected.
		() => new Promise(() => {}),
	);

	// Advance the shipped 25s transport deadline through Node's fake clock so
	// the exact `withDeadline` timeout fires without sleeping 25s (and cancel
	// the 45s safety guard so it cannot leak onto the event loop).
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
	let safetyTimer;
	try {
		const started = Date.now();
		let settled = false;
		const race = Promise.race([
			desktopRequest({ op: "config.get" }).then(
				(value) => ({ settled: value }),
				(error) => ({ error }),
			),
			// Longer than the transport's own 30s deadline, so a transport that
			// never bounds the request fails this test by timing out here instead
			// of hanging the run.
			new Promise((resolve) => {
				safetyTimer = setTimeout(() => resolve({ pending: true }), 45000);
			}),
		]).finally(() => {
			settled = true;
		});
		let advanced = 0;
		while (!settled && advanced <= 50000) {
			await new Promise((resolve) => setImmediate(resolve));
			if (settled) break;
			t.mock.timers.tick(1000);
			advanced += 1000;
		}
		const outcome = await race;
		clearTimeout(safetyTimer);

		assert.ok(
			!outcome.pending,
			"desktopRequest never settled: the request is unbounded and Settings would spin forever",
		);
		assert.ok(
			outcome.error instanceof DesktopControlError,
			"a stalled control must reject as DesktopControlError so callers reach an error state",
		);
		// `null` is the transport's stated "no backend was reached" status. The
		// compatibility banner and the providers grid both read exactly this field
		// to say "not answering" rather than "needs an update".
		assert.equal(outcome.error.status, null);
		assert.ok(Date.now() - started < 45000);
	} finally {
		clearTimeout(safetyTimer);
		t.mock.timers.reset();
	}
});

// The deadline must not truncate a slow-but-working backend into a false
// failure, so a control that answers is passed through untouched.
test("a desktop control that answers is returned unchanged", async () => {
	const { desktopRequest } = await loadTransport(async () => ({
		status: 200,
		body: { result: { hosting: "openai" } },
	}));

	assert.deepEqual(await desktopRequest({ op: "config.get" }), {
		status: 200,
		body: { result: { hosting: "openai" } },
	});
});

test("structured profile repair conflict retains its category and actionable text", async () => {
	const message = "Choose an available profile or detach it before sending.";
	const { desktopResult, DesktopControlError } = await loadTransport(
		async () => ({
			status: 409,
			body: { detail: { code: "unresolved_attachment", message } },
		}),
	);
	await assert.rejects(
		desktopResult({
			op: "sessions.message",
			sessionId: "111111111111",
			requestId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
			text: "retained draft",
		}),
		(error) =>
			error instanceof DesktopControlError &&
			error.status === 409 &&
			error.code === "unresolved_attachment" &&
			error.message === message,
	);
});

test("the store's failure ladder arrives classified, on the status each arm raises", async () => {
	/*
	 * The renderer's half of the split that took `sqlite3.Error` from one answer to
	 * three. `desktopResult` reads `detail.code`/`detail.message` for ANY status,
	 * so a 507 out-of-space refusal reaches the composer with its category intact -
	 * which is what withholds the generic retry hint
	 * (`withholdsRetryHint`, driven in `canonical-chat.test.mjs`) - and a 507 is
	 * deliberately not one of the statuses `isServerUnreachable` (503) or
	 * `backendErrorKind` classify, so nothing upstream rewrites the sentence.
	 *
	 * `store_busy` is asserted here too because it is the contrast: the same shape,
	 * the same body, a code the renderer names no constant for, and a retry that IS
	 * worth making. The distinction has to be the code, not the status family.
	 */
	for (const [status, code, message] of [
		[
			503,
			"store_busy",
			"Read state is busy right now. It will catch up on its own.",
		],
		[
			507,
			"store_out_of_space",
			"There is not enough space on this disk to save your message. Free up space, then send it again.",
		],
		[
			500,
			"store_unavailable",
			"This chat's stored state could not be read or written. Retrying will not help; check this machine's storage and its logs.",
		],
	]) {
		const { desktopResult, DesktopControlError } = await loadTransport(
			async () => ({ status, body: { detail: { code, message } } }),
		);
		await assert.rejects(
			desktopResult({
				op: "sessions.message",
				sessionId: "111111111111",
				requestId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
				text: "look at this screenshot",
			}),
			(error) =>
				error instanceof DesktopControlError &&
				error.status === status &&
				error.code === code &&
				error.message === message,
			`a ${status} ${code} body did not arrive as ${status}/${code} with the backend's own sentence`,
		);
	}
});

// QA Q-4 (the agent PR's round): a refusal whose sentence arrives as a STRING
// `detail` must not be dropped. `desktopResult` reads a body's `detail` whichever
// shape it arrives in -- an object carrying `code`/`message`, or the bare string
// the owner wrote -- and puts it where `userFacingMessage` can find it. The press
// path keys its codeless-409 arms on "did a sentence cross the wire", so a shape
// that lands in `message` but leaves `detail` undefined is read as "there was no
// sentence" and the app paints its own constant over the owner's text. The answer
// route's epoch-rollover refusal is exactly this body: `409 {"detail": "This
// answer belongs to an earlier session owner"}`, a string and no code.
//
// The half asserted here is the TRANSPORT half; that the sentence then survives to
// the sentence a user reads is pinned in `ask-options.test.mjs`.
test("a refusal whose sentence arrives as a string detail is not dropped", async () => {
	const sentence = "This answer belongs to an earlier session owner";
	const { desktopResult, DesktopControlError, userFacingMessage } =
		await loadTransport(async () => ({
			status: 409,
			body: { detail: sentence },
		}));
	const failure = await desktopResult({
		op: "sessions.answer",
		sessionId: "111111111111",
		epoch: "ffffffffffffffffffffffffffffffff",
		requestId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
		value: "Option A",
		questionIndex: 0,
	}).then(
		() => null,
		(error) => error,
	);
	assert.ok(
		failure instanceof DesktopControlError,
		"a 409 must reject as the transport's own error rather than resolve",
	);
	assert.equal(failure.status, 409);
	assert.equal(
		failure.code,
		undefined,
		"a 409 names no code: only the answering process can say WHICH conflict this is",
	);
	assert.equal(
		failure.message,
		sentence,
		"the owner's sentence must reach the error rather than a status-derived fallback",
	);
	assert.equal(
		userFacingMessage(failure, "The request could not be completed."),
		sentence,
		"and it must survive the translator the surfaces read, not be replaced by the fallback",
	);
});

// All THREE shapes a refusal `detail` has crossed this wire in, pinned together:
// a bare string, an object with `message`, and the core's i18n envelope
// `{code, params, text}` (RFC §2.6) - whose `text` is exactly the sentence
// string-only readers display. The settings surface answers with the envelope
// from newer servers, so a `desktopResult` that read only the first two shapes
// put the placeholder ("This server did not answer the request for its desktop
// controls.") over the server's own sentence on every settings load, save and
// reset - the rows this pin exists for.
test("all three refusal detail shapes reach the error sentence", async () => {
	const cases = [
		{
			shape: "a string detail",
			body: { detail: "This answer belongs to an earlier session owner" },
			sentence: "This answer belongs to an earlier session owner",
			code: undefined,
		},
		{
			shape: "an object with `message`",
			body: {
				detail: {
					code: "unresolved_attachment",
					message: "Choose an available profile or detach it before sending.",
				},
			},
			sentence: "Choose an available profile or detach it before sending.",
			code: "unresolved_attachment",
		},
		{
			shape: "the i18n envelope's `text`",
			body: {
				detail: {
					code: "wire.errors.settings.config_unreadable",
					params: {},
					text: "The configuration file cannot be read. Repair it before saving.",
				},
			},
			sentence:
				"The configuration file cannot be read. Repair it before saving.",
			code: "wire.errors.settings.config_unreadable",
		},
	];
	for (const { shape, body, sentence, code } of cases) {
		const { desktopResult, DesktopControlError } = await loadTransport(
			async () => ({ status: 409, body }),
		);
		const failure = await desktopResult({ op: "settings.list" }).then(
			() => null,
			(error) => error,
		);
		assert.ok(
			failure instanceof DesktopControlError,
			`a 409 carrying ${shape} must reject as the transport's own error`,
		);
		assert.equal(
			failure.message,
			sentence,
			`the sentence in ${shape} must reach the error rather than a status-derived fallback`,
		);
		assert.equal(
			failure.code,
			code,
			`the code in ${shape} must arrive unchanged (or be absent when the body declares none)`,
		);
	}
});

// The image ladder is renderer code with no transport of its own, but it is the
// reason a message fits: without it, an 8.5 MB Retina screenshot fails at any
// budget this pipe can offer. It is bundled and driven here rather than mocked,
// with `createImageBitmap`/`OffscreenCanvas` backed by a REAL codec (sharp, an
// existing dependency) so the scaling arithmetic, the codec choice and the
// keep-only-if-smaller rule are measured against actual encoded bytes.
//
// What this does NOT prove: Chromium's own canvas. sharp and Chromium are
// different encoders and will not produce byte-identical output, so the sizes
// below are the app's DECISIONS about real images, not a promise about the
// exact bytes a browser emits. The rendered evidence covers that surface.
const sharp = (await import("sharp")).default;
const imageBundle = await build({
	stdin: {
		contents:
			'export * from "./src/renderer/src/features/chat/utils/bound-image"; export * from "./src/renderer/src/features/chat/utils/message-budget"; export * from "./src/renderer/src/features/chat/utils/attachment-read"; export * from "./src/renderer/src/features/chat/utils/attachment-encode"; export * from "./src/renderer/src/shared/lib/format-bytes";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "neutral",
	mainFields: ["module", "main"],
	conditions: ["import"],
	write: false,
});

/**
 * The shared contract itself, for the copy that is chosen per op.
 *
 * Bundled separately from `imageBundle` because it is main-process/shared code
 * with no renderer canvas involved, and driving it through the image bundle
 * would tie an assertion about a sentence to whether sharp is installed.
 */
let contractBundle;
async function loadDesktopContract() {
	contractBundle ??= await build({
		stdin: {
			contents: 'export * from "./src/shared/desktop-contract";',
			resolveDir: process.cwd(),
		},
		bundle: true,
		format: "esm",
		platform: "neutral",
		mainFields: ["module", "main"],
		conditions: ["import"],
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(contractBundle.outputFiles[0].text).toString("base64")}#${Math.random()}`
	);
}

/**
 * A real PNG shaped like an app screenshot: flat sidebar and titlebar panels, a
 * light canvas, dense antialiased text rows, and a low-amplitude dither.
 *
 * The shape matters. Synthetic noise compresses nothing like a screenshot and
 * GROWS when resampled, which would make the ladder look broken; a flat fill
 * compresses to nothing and would make every size assertion vacuous. This
 * fixture reproduces the property the ladder exists for - most of the bytes are
 * in high-frequency detail that survives a 2.8x downscale only in proportion.
 */
const _screenshotCache = new Map();
const _sharpEncodeCache = new Map();
const _sharpMetaCache = new Map();

function _bytesHash(buf) {
	return createHash("sha256").update(buf).digest("hex").slice(0, 16);
}

async function screenshotPng(width, height) {
	const key = `${width}x${height}`;
	const cached = _screenshotCache.get(key);
	if (cached) return cached;
	const pixels = Buffer.alloc(width * height * 3);
	for (let y = 0; y < height; y += 1) {
		for (let x = 0; x < width; x += 1) {
			const index = (y * width + x) * 3;
			let value = x < width * 0.18 ? 38 : y < height * 0.06 ? 26 : 247;
			if (x >= width * 0.2 && x < width * 0.94 && y > height * 0.08) {
				const row = ((y - height * 0.08) / 22) | 0;
				const inRow = (y - height * 0.08) % 22;
				if (inRow < 13 && (x * 7919 + row * 104729) % 11 < 6)
					value = 40 + ((x * 31 + y * 17) % 90);
			}
			value = Math.max(0, Math.min(255, value + ((x * 13 + y * 7) % 5) - 2));
			pixels[index] = value;
			pixels[index + 1] = value;
			pixels[index + 2] = Math.min(255, value + 3);
		}
	}
	const buf = await sharp(pixels, { raw: { width, height, channels: 3 } })
		.png()
		.toBuffer();
	_screenshotCache.set(key, buf);
	return buf;
}

async function loadImageBounding() {
	globalThis.createImageBitmap = async (blob) => {
		const bytes = Buffer.from(await blob.arrayBuffer());
		const hash = _bytesHash(bytes);
		let meta = _sharpMetaCache.get(hash);
		if (!meta) {
			meta = await sharp(bytes).metadata();
			_sharpMetaCache.set(hash, meta);
		}
		return {
			width: meta.width,
			height: meta.height,
			__bytes: bytes,
			__hash: hash,
			close() {},
		};
	};
	// Models the two canvas behaviours that decide whether a transparent PNG
	// survives the JPEG rung, because a mock that omits them cannot see the
	// class of bug where it goes black:
	//
	//   1. A fresh backing store is rgba(0,0,0,0) - transparent BLACK, not white.
	//   2. JPEG has no alpha channel, so encoding flattens every pixel against
	//      whatever RGB sits underneath it.
	//
	// `fillStyle`/`fillRect` are therefore real here rather than no-ops: they are
	// what the JPEG rung uses to put white under the image, and a mock that
	// silently ignored them would report a passing flatten that never happened.
	globalThis.OffscreenCanvas = class {
		constructor(width, height) {
			this.width = width;
			this.height = height;
			this.__fill = null;
			this.__pendingFill = null;
		}
		getContext() {
			const canvas = this;
			return {
				set fillStyle(value) {
					canvas.__pendingFill = value;
				},
				get fillStyle() {
					return canvas.__pendingFill;
				},
				// Only a whole-canvas fill is modelled; that is all the ladder does.
				fillRect: () => {
					canvas.__fill = canvas.__pendingFill;
				},
				drawImage: (bitmap, _x, _y, width, height) => {
					canvas.__source = bitmap.__bytes;
					canvas.__sourceHash = bitmap.__hash;
					canvas.width = width;
					canvas.height = height;
				},
			};
		}
		async convertToBlob({ type, quality }) {
			// Deterministic sharp re-encode memoized by source bytes + transform
			// parameters so multi-image ladder tests sharing identical screenshots
			// produce bit-identical Blobs without running sharp 5x per rung.
			const cacheKey = `${this.__sourceHash}|${this.width}x${this.height}|${this.__fill ?? ""}|${type}|${quality ?? ""}`;
			const cached = _sharpEncodeCache.get(cacheKey);
			if (cached) return new Blob([cached], { type });
			let pipeline = sharp(this.__source).resize(this.width, this.height);
			if (type === "image/jpeg") {
				// Flatten onto the backing store: the fill when one was applied,
				// transparent black otherwise.
				pipeline = pipeline.flatten({ background: this.__fill ?? "#000000" });
				const bytes = await pipeline
					.jpeg({ quality: Math.round((quality ?? 0.85) * 100) })
					.toBuffer();
				_sharpEncodeCache.set(cacheKey, bytes);
				return new Blob([bytes], { type });
			}
			if (this.__fill) pipeline = pipeline.flatten({ background: this.__fill });
			const bytes = await pipeline.png().toBuffer();
			_sharpEncodeCache.set(cacheKey, bytes);
			return new Blob([bytes], { type });
		}
	};
	return import(
		`data:text/javascript;base64,${Buffer.from(imageBundle.outputFiles[0].text).toString("base64")}#${Math.random()}`
	);
}

test("an oversize screenshot is bounded to the TUI's edge and shrinks enough to send", async () => {
	const { boundImageForWire, base64ByteLength, IMAGE_MAX_EDGE } =
		await loadImageBounding();
	// A Retina screenshot's shape. Before this ladder existed these bytes went to
	// the wire verbatim, which is why one attachment refused a whole message.
	const original = {
		data_b64: (await screenshotPng(2880, 1800)).toString("base64"),
		mime_type: "image/png",
	};
	const before = base64ByteLength(original.data_b64);
	const bounded = await boundImageForWire(original);
	const after = base64ByteLength(bounded.data_b64);

	assert.ok(after < before, `bounding must shrink: ${before} -> ${after}`);
	// 1024 is IMAGE_INGEST_MAX_EDGE at local_operator/imaging.py:154. The two
	// surfaces feed the same session, so they bound to the same number.
	assert.equal(IMAGE_MAX_EDGE, 1024);
	const meta = await sharp(Buffer.from(bounded.data_b64, "base64")).metadata();
	assert.equal(Math.max(meta.width, meta.height), IMAGE_MAX_EDGE);
});

test("an image already within bounds is forwarded byte-for-byte, never re-encoded", async () => {
	const { boundImageForWire } = await loadImageBounding();
	// Re-encoding is lossy and PNG round-tripping routinely GROWS a file, so an
	// in-bounds image must come back identical rather than merely similar.
	const original = {
		data_b64: (await screenshotPng(800, 600)).toString("base64"),
		mime_type: "image/png",
	};
	assert.deepEqual(await boundImageForWire(original), original);
});

/**
 * A real animated GIF89a with `frames` frames, hand-encoded.
 *
 * Hand-encoded because sharp 0.33.5 cannot JOIN frames, so the repo's own
 * generator emits a single-frame GIF - against which "the ladder does not
 * flatten an animation" is not a property any test could observe. A refactor of
 * the `RE_ENCODABLE` exemption would have destroyed every animation and passed
 * CI (round 2). Each frame is a flat 2-colour square, alternating, which is all
 * the property needs: what matters is that N frames go in and N come out.
 *
 * The LZW stream is the trivial one - clear code, one literal per pixel, EOI -
 * at a 3-bit code width, which is legal for a 2-entry palette and avoids
 * needing a real compressor here.
 */
function animatedGif(frames, size = 4) {
	const bytes = [];
	const push = (...values) => bytes.push(...values);
	push(0x47, 0x49, 0x46, 0x38, 0x39, 0x61); // "GIF89a"
	push(size, 0x00, size, 0x00); // logical screen size
	push(0xf0, 0x00, 0x00); // global colour table, 2 entries
	push(0x00, 0x00, 0x00, 0xff, 0xff, 0xff); // black, white
	// NETSCAPE2.0 application extension: loop forever. Present because it is
	// what makes decoders report this as an ANIMATION rather than a still.
	push(
		0x21,
		0xff,
		0x0b,
		0x4e,
		0x45,
		0x54,
		0x53,
		0x43,
		0x41,
		0x50,
		0x45,
		0x32,
		0x2e,
		0x30,
		0x03,
		0x01,
		0x00,
		0x00,
		0x00,
	);
	for (let frame = 0; frame < frames; frame += 1) {
		push(0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00); // 100 ms delay
		push(0x2c, 0x00, 0x00, 0x00, 0x00, size, 0x00, size, 0x00, 0x00);
		const colour = frame % 2;
		push(0x02); // LZW minimum code size
		const clearCode = 4;
		const endCode = 5;
		const width = 3;
		let register = 0;
		let held = 0;
		const stream = [];
		const emit = (code) => {
			register |= code << held;
			held += width;
			while (held >= 8) {
				stream.push(register & 0xff);
				register >>= 8;
				held -= 8;
			}
		};
		emit(clearCode);
		for (let pixel = 0; pixel < size * size; pixel += 1) emit(colour);
		emit(endCode);
		if (held) stream.push(register & 0xff);
		for (let at = 0; at < stream.length; at += 255) {
			const chunk = stream.slice(at, at + 255);
			push(chunk.length, ...chunk);
		}
		push(0x00); // block terminator
	}
	push(0x3b); // trailer
	return Buffer.from(bytes);
}

test("an animated GIF is exempt, because a canvas re-encode would flatten it", async () => {
	const { boundImageForWire } = await loadImageBounding();
	const gif = { data_b64: "R0lGODlhAQABAAAAACw=", mime_type: "image/gif" };
	assert.deepEqual(await boundImageForWire(gif), gif);
});

test("a multi-frame GIF keeps every frame, at the tightest rung", async () => {
	const { boundImageForWire } = await loadImageBounding();
	// The exemption is only worth having if it preserves the ANIMATION, and the
	// test above cannot see that: its fixture is a single 1x1 frame, so a
	// refactor that dropped GIF from `RE_ENCODABLE` would flatten every
	// animation to one frame and still pass. This asserts the property itself.
	// What makes this test able to FAIL is the explicit `(64, 0.5)` tightest-rung
	// arguments below, NOT the fixture's pixel size. Measured across all four
	// cells under a mutant that drops GIF from `RE_ENCODABLE`: at DEFAULT
	// parameters it survives at both 4px and 320px (the re-encode is bigger than
	// the original, so the never-grow guard hands the original back and the
	// animation survives for a reason unrelated to the exemption); at `(64, 0.5)`
	// it dies at both, collapsing 8 frames into a single still - 112 bytes at
	// 320px, 90 bytes at 4px. The larger fixture is kept because it is a more
	// honest stand-in for a real animation, but do not read it as load-bearing:
	// shrinking it while keeping the arguments would NOT break this test, and a
	// reader who removed the arguments instead would silently lose the kill
	// (round 3, Q-3).
	const gif = animatedGif(8, 320);
	const before = await sharp(gif, { animated: true }).metadata();
	assert.equal(before.pages, 8, "the fixture itself must be an animation");
	// The tightest rung, so no argument can be made that the ladder was simply
	// not reached: a re-encode here would return a single 64px still.
	const bounded = await boundImageForWire(
		{ data_b64: gif.toString("base64"), mime_type: "image/gif" },
		64,
		0.5,
	);
	assert.equal(bounded.mime_type, "image/gif");
	const after = await sharp(Buffer.from(bounded.data_b64, "base64"), {
		animated: true,
	}).metadata();
	assert.equal(after.pages, 8, "every frame must survive the ladder");
	assert.deepEqual(after.delay, before.delay, "frame timing must survive too");
});

/**
 * A macOS window screenshot: opaque detailed content inside a margin that
 * stays transparent, the way Cmd-Shift-4 + Space captures rounded corners and
 * a drop shadow. RGBA, and the transparent margin is what the JPEG rung has to
 * flatten onto WHITE rather than the canvas's transparent black.
 *
 * The interior carries the same dense antialiased text rows as `screenshotPng`
 * and sits at a MID-TONE, and both properties are load-bearing rather than
 * decoration:
 *
 *   - Dense detail is what makes a downscaled PNG genuinely SMALLER than the
 *     source. A smooth interior compresses so well that the re-encode grows,
 *     the never-grow guard hands the original straight back, and a test on the
 *     result is then asserting on its own input (round 2, M1).
 *   - A mid-tone interior is what makes "the content survived" distinguishable
 *     from "everything was flattened to white". A near-white interior passes a
 *     brightness assertion whether the flatten was correctly confined to the
 *     transparent margin or wrongly applied to the whole image.
 */
async function windowShotPng(width, height, margin) {
	const pixels = Buffer.alloc(width * height * 4, 0);
	for (let y = 0; y < height; y += 1) {
		for (let x = 0; x < width; x += 1) {
			const index = (y * width + x) * 4;
			const inside =
				x >= margin && x < width - margin && y >= margin && y < height - margin;
			if (!inside) continue;
			// Detailed content so PNG cannot win the candidate race and the JPEG
			// rung is genuinely exercised.
			let value = 140 + (((x * 7 + y * 13) % 61) - 30);
			const row = ((y - margin) / 22) | 0;
			const inRow = (y - margin) % 22;
			if (inRow < 13 && (x * 7919 + row * 104729) % 11 < 6)
				value = 60 + ((x * 31 + y * 17) % 90);
			pixels[index] = Math.max(0, Math.min(255, value));
			pixels[index + 1] = Math.max(0, Math.min(255, value + 5));
			pixels[index + 2] = Math.max(0, Math.min(255, value + 12));
			pixels[index + 3] = 255;
		}
	}
	return sharp(pixels, { raw: { width, height, channels: 4 } })
		.png()
		.toBuffer();
}

test("a transparent screenshot re-encoded to JPEG flattens onto white, not black", async () => {
	const { boundImageForWire } = await loadImageBounding();
	// The macOS window paste this ladder exists to support. Forced onto the
	// JPEG rung the way the overflow ladder forces it.
	const png = await windowShotPng(1400, 1000, 40);
	const bounded = await boundImageForWire(
		{ data_b64: png.toString("base64"), mime_type: "image/png" },
		512,
		0.6,
	);
	assert.equal(
		bounded.mime_type,
		"image/jpeg",
		"fixture must reach the JPEG rung or this test proves nothing",
	);
	const { data, info } = await sharp(Buffer.from(bounded.data_b64, "base64"))
		.ensureAlpha()
		.raw()
		.toBuffer({ resolveWithObject: true });
	const pixel = (x, y) => {
		const index = (y * info.width + x) * info.channels;
		return [data[index], data[index + 1], data[index + 2]];
	};
	// A fresh canvas is transparent BLACK, so an unflattened encode returns 0
	// here and the user's screenshot arrives with black corners.
	assert.ok(
		pixel(2, 2)[0] > 200,
		`the transparent margin must flatten to white, got ${pixel(2, 2)}`,
	);
	// Compared against the SOURCE centre rather than against a brightness floor.
	// A floor cannot tell "the opaque content survived" from "the whole image was
	// flattened to white", because white passes any floor - so a mutant that
	// filled the shared canvas, destroying the image, would satisfy it. The
	// fixture's interior is a mid-tone precisely so the two answers are far apart.
	const source = await sharp(png)
		.resize(info.width, info.height)
		.ensureAlpha()
		.raw()
		.toBuffer({ resolveWithObject: true });
	const centre = (buffer, meta) => {
		const index =
			(Math.floor(meta.height / 2) * meta.width + Math.floor(meta.width / 2)) *
			meta.channels;
		return [buffer[index], buffer[index + 1], buffer[index + 2]];
	};
	const got = centre(data, info);
	const want = centre(source.data, source.info);
	// 40/255 absorbs JPEG q0.6 plus a 2.7x downscale; a white flatten would put
	// this channel at 255, more than 100 away from the mid-tone source.
	assert.ok(
		Math.abs(got[0] - want[0]) < 40,
		`opaque content must survive the flatten: got ${got}, source ${want}`,
	);
});

test("a PNG that stays on the PNG rung keeps its transparency", async () => {
	const { boundImageForWire } = await loadImageBounding();
	// The flatten must be confined to the JPEG rung: PNG carries alpha, and
	// flattening it there would destroy transparency the wire can represent.
	//
	// The fixture is OVERSIZE and the assertions below check that it was actually
	// RE-ENCODED, because this test previously used a 300x200 image that took the
	// verbatim passthrough - no canvas was ever constructed and the output was
	// byte-identical to the input, so it asserted `hasAlpha` on its own fixture.
	// A mutant that filled the SHARED canvas white, destroying alpha on every
	// rung, survived it silently (round 2, M1).
	const png = await windowShotPng(2000, 1400, 60);
	const input = { data_b64: png.toString("base64"), mime_type: "image/png" };
	const bounded = await boundImageForWire(input, 512);
	assert.equal(
		bounded.mime_type,
		"image/png",
		"fixture must stay on the PNG rung or this test proves nothing",
	);
	assert.notEqual(
		bounded.data_b64,
		input.data_b64,
		"fixture must be re-encoded, not passed through: asserting on the input proves nothing",
	);
	const decoded = Buffer.from(bounded.data_b64, "base64");
	const meta = await sharp(decoded).metadata();
	assert.ok(meta.hasAlpha, "the PNG rung must not flatten alpha away");
	assert.ok(
		meta.width <= 512 && meta.height <= 512,
		`re-encode must have gone through the resize, got ${meta.width}x${meta.height}`,
	);
	// `hasAlpha` only says a channel exists; a white fill would keep the channel
	// and set every pixel opaque. The transparent margin must still be
	// TRANSPARENT for the flatten to have been confined to the JPEG rung.
	const { data, info } = await sharp(decoded)
		.ensureAlpha()
		.raw()
		.toBuffer({ resolveWithObject: true });
	const alphaAt = (x, y) => data[(y * info.width + x) * info.channels + 3];
	assert.equal(
		alphaAt(2, 2),
		0,
		"the transparent margin must stay transparent on the PNG rung",
	);
});

test("bounding never returns an image larger than the one it was given", async () => {
	const { boundImageForWire, base64ByteLength } = await loadImageBounding();
	// An already-compressed photo over the edge limit: the downscaled PNG
	// re-encode routinely exceeds the source JPEG, and a larger payload can push
	// an otherwise-sendable message into refusal.
	for (const [width, height, quality] of [
		[1400, 1000, 55],
		[1200, 1024, 40],
		[1300, 980, 50],
	]) {
		const source = await sharp(await screenshotPng(width, height))
			.jpeg({ quality })
			.toBuffer();
		const bounded = await boundImageForWire({
			data_b64: source.toString("base64"),
			mime_type: "image/jpeg",
		});
		assert.ok(
			base64ByteLength(bounded.data_b64) <= source.byteLength,
			`${width}x${height} q${quality} grew: ${source.byteLength} -> ${base64ByteLength(bounded.data_b64)}`,
		);
	}
});

/**
 * A PNG that no downscale can shrink: a 2 px black/white checkerboard. As a PNG
 * it deflates to almost nothing, but resampling turns every edge into grey
 * ramps, so the 1024 px re-encode is LARGER on both rungs (measured with this
 * sharp build at 2400x1600: source 25 KB, PNG 97 KB, JPEG 36 KB). Plain random
 * noise is the wrong fixture: its downscaled JPEG comes out smaller (715 KB ->
 * 388 KB), so the never-grow rule never fires. This is the shape of QA round 1's
 * Q1 reproduction (a 102 KB 2400x1600 PNG served back at native size).
 */
async function resampleGrowsPng(width, height) {
	const pixels = Buffer.alloc(width * height * 3);
	for (let y = 0; y < height; y += 1)
		for (let x = 0; x < width; x += 1)
			pixels.fill(
				((x >> 1) + (y >> 1)) & 1 ? 255 : 0,
				(y * width + x) * 3,
				(y * width + x) * 3 + 3,
			);
	return sharp(pixels, { raw: { width, height, channels: 3 } })
		.png({ compressionLevel: 9 })
		.toBuffer();
}

test("edgeIsHard (Team Bridge) always bounds the edge; chat keeps never-grow", async () => {
	const {
		boundImageForWire,
		base64ByteLength,
		IMAGE_MAX_EDGE,
		IMAGE_JPEG_QUALITY,
	} = await loadImageBounding();
	const source = await resampleGrowsPng(2400, 1600);
	const input = { data_b64: source.toString("base64"), mime_type: "image/png" };

	// Precondition, so this test cannot pass vacuously: for this fixture the
	// default (chat) path DOES hand back the over-edge original.
	const chat = await boundImageForWire(input);
	const chatMeta = await sharp(Buffer.from(chat.data_b64, "base64")).metadata();
	assert.equal(
		Math.max(chatMeta.width, chatMeta.height),
		2400,
		"chat path: an over-edge image whose downscale grows is returned as is (never-grow)",
	);
	assert.ok(base64ByteLength(chat.data_b64) <= source.byteLength);

	const bridge = await boundImageForWire(
		input,
		IMAGE_MAX_EDGE,
		IMAGE_JPEG_QUALITY,
		{
			edgeIsHard: true,
		},
	);
	const bridgeMeta = await sharp(
		Buffer.from(bridge.data_b64, "base64"),
	).metadata();
	assert.ok(
		Math.max(bridgeMeta.width, bridgeMeta.height) <= IMAGE_MAX_EDGE,
		`Team Bridge path: edge ${Math.max(bridgeMeta.width, bridgeMeta.height)} must be <= ${IMAGE_MAX_EDGE}`,
	);
	assert.ok(["image/png", "image/jpeg"].includes(bridge.mime_type));
	// <= 1 MiB in practice (r7 M1): the hard cap is the capability's, upstream.
	assert.ok(
		base64ByteLength(bridge.data_b64) <= 1024 * 1024,
		`Team Bridge path bytes ${base64ByteLength(bridge.data_b64)} must be <= 1 MiB`,
	);

	// An in-bounds image is still returned verbatim with the flag on.
	const small = await resampleGrowsPng(300, 200);
	const smallInput = {
		data_b64: small.toString("base64"),
		mime_type: "image/png",
	};
	assert.deepEqual(
		await boundImageForWire(smallInput, IMAGE_MAX_EDGE, IMAGE_JPEG_QUALITY, {
			edgeIsHard: true,
		}),
		smallInput,
	);
});

test("the ladder returns the smallest set BY THE MEASURE IT WAS GIVEN, not the last rung", async () => {
	const { boundImagesForBudget } = await loadImageBounding();
	// `best`-as-minimum is a DEFENSIVE invariant, and testing it needs a rung
	// that actually inflates. Against real bytes none does - the rungs descend in
	// both edge and quality and the per-image never-grow guard caps each one at
	// its original - so `best = stepped` per rung is behaviourally EQUIVALENT to
	// the shipped code on every real image, and no fixture of real photographs
	// can distinguish them (measured: 150 randomised trials, 0 differences,
	// against a positive control that differed in 44).
	//
	// The contract is nonetheless "the smallest set by the caller's measure",
	// because `measure` is supplied by the caller - only it knows the true wire
	// cost, and a future envelope could price a smaller image higher (a rung that
	// switches PNG to JPEG changes the mime string's length too). So the
	// condition is injected through the one seam that admits it, which is what
	// makes the invariant testable rather than merely asserted in a comment.
	const images = [
		{
			data_b64: (await screenshotPng(1600, 1200)).toString("base64"),
			mime_type: "image/png",
		},
	];
	const seen = [];
	// Non-monotonic in raw size: the SMALLEST candidates are priced highest, so
	// the tightest rung the ladder ends on is the worst answer by this measure
	// and an earlier one is the true minimum.
	// The threshold must sit ABOVE the tightest rung's real output or the pricing
	// never fires and the measure stays monotonic - at which point this test
	// passes against the mutant too, which is the exact vacuity being repaired.
	// The assertion below fails loudly if that ever stops holding.
	const measure = (candidate) => {
		const raw = candidate.reduce((n, i) => n + i.data_b64.length, 0);
		const priced = raw < 100_000 ? 5_000_000 + raw : raw;
		seen.push(priced);
		return priced;
	};
	// Unreachable, so the ladder exhausts and must fall back to `best`.
	const fitted = await boundImagesForBudget(images, 1_000, measure);
	const best = Math.min(...seen);
	// The pricing must actually have inverted the ordering, or the measure is
	// monotonic and this test cannot tell the minimum from the last rung.
	assert.ok(
		seen.at(-1) > best,
		`the fixture must price the LAST rung above the minimum, got last=${seen.at(-1)} min=${best}`,
	);
	assert.equal(
		measure(fitted),
		best,
		`an exhausted ladder must return the minimum it saw (${best}), not the last rung`,
	);
});

test("the overflow ladder returns the smallest set it saw, never the last rung", async () => {
	const { boundImagesForBudget, messageBodyBytes } = await loadImageBounding();
	// Modest photos that fit as pasted. An exhausted ladder used to return its
	// LAST rung rather than the smallest set seen, which could hand back
	// something bigger than the input - and so refuse a message that would have
	// sent.
	const images = [];
	for (let index = 0; index < 6; index += 1) {
		const source = await sharp(await screenshotPng(1100 + index * 40, 900))
			.jpeg({ quality: 50 })
			.toBuffer();
		images.push({
			data_b64: source.toString("base64"),
			mime_type: "image/jpeg",
		});
	}
	const text = "word ".repeat(50);
	const measure = (candidate) => messageBodyBytes(text, candidate);
	// BELOW the originals, so the overflow ladder is entered and the
	// `best`-as-minimum logic this test names actually runs. With a budget ABOVE
	// the originals `boundImagesForBudget` returned at its first fit check before
	// the ladder loop, and a mutant that assigned `best = stepped` per rung -
	// the exact F3 regression - survived silently (round 2, M1).
	const budget = Math.floor(measure(images) * 0.5);
	const fitted = await boundImagesForBudget(images, budget, measure);
	assert.ok(
		measure(fitted) <= measure(images),
		`the ladder returned a larger set: ${measure(images)} -> ${measure(fitted)}`,
	);
	// The other half of the property, which moving the budget to 0.5 above left
	// uncovered: a set that ALREADY FITS must be handed back no larger. Every
	// other set-level test now enters the ladder, so the early-fit return at
	// `bound-image.ts:354` had no test at all and a regression that re-encoded
	// (and inflated) a fitting set would have passed (round 3, R3).
	//
	// The fixture is NOT the photos above, and that is the whole point: they
	// shrink on re-encode whatever the guard does, so the same assertion over
	// them passes with `bestBytes >= originalBytes` mutated to `false` -
	// measured, vacuous. Already-compressed JPEGs over the edge limit are the
	// shape whose PNG/JPEG re-encode is BIGGER than the source (the same reason
	// the per-image B3 test uses them), so here the guard is the only thing
	// standing between the caller and a larger set. Verified red: with the guard
	// disabled this fixture goes 984,031 -> 1,020,047 bytes.
	const compressed = [];
	for (const [width, height, quality] of [
		[1400, 1000, 55],
		[1200, 1024, 40],
		[1300, 980, 50],
	]) {
		const source = await sharp(await screenshotPng(width, height))
			.jpeg({ quality })
			.toBuffer();
		compressed.push({
			data_b64: source.toString("base64"),
			mime_type: "image/jpeg",
		});
	}
	// ABOVE the originals, so the first fit check answers and the ladder loop is
	// never entered - this is the early-fit return under test, not the ladder.
	const roomy = Math.ceil(measure(compressed) * 1.05);
	const untouched = await boundImagesForBudget(compressed, roomy, measure);
	assert.ok(
		measure(untouched) <= measure(compressed),
		`a set that already fits was made larger: ${measure(compressed)} -> ${measure(untouched)}`,
	);
});

test("several bounded screenshots that still overflow step the whole set down until the message fits", async () => {
	const { boundImagesForBudget, messageBodyBytes } = await loadImageBounding();
	// Five screenshots and a long message - the operator's actual failing send.
	// Each is legal on its own after bounding; collectively they are not, which
	// is a case no per-image rule can see.
	const source = (await screenshotPng(2880, 1800)).toString("base64");
	const images = Array.from({ length: 5 }, () => ({
		data_b64: source,
		mime_type: "image/png",
	}));
	const text = "word ".repeat(1500);
	const budget = 880000;
	const measure = (candidate) => messageBodyBytes(text, candidate);

	assert.ok(
		measure(images) > budget,
		"the unbounded payload must be over budget or this test proves nothing",
	);
	const fitted = await boundImagesForBudget(images, budget, measure);
	assert.equal(fitted.length, images.length, "no attachment is silently shed");
	assert.ok(
		measure(fitted) <= budget,
		`the ladder must land under budget, got ${measure(fitted)}`,
	);
});

test("the refusal copy names the real sizes and the remedy that matches the overflow", async () => {
	const { messageBudgetRefusal, formatByteSize } = await loadImageBounding();
	// Sizes a person reads, per docs/branding.md: whole KB below 1 MB, one
	// decimal above. No exception text, no status code, sentence case.
	assert.equal(formatByteSize(880000), "880 KB");
	assert.equal(formatByteSize(2400000), "2.4 MB");

	assert.equal(messageBudgetRefusal("a short message", []), null);

	// Three schema-legal attachments, because the sentence has to be true of a
	// payload the schema would actually accept.
	const images = Array.from({ length: 3 }, () => ({
		data_b64: "A".repeat(800000),
		mime_type: "image/png",
	}));
	const overImages = messageBudgetRefusal("a short message", images);
	assert.match(
		overImages,
		/^These images total 2\.4 MB, more than the 880 KB one message can carry\. Remove an image, or send them in a second message\.$/,
	);

	// A BYTE-budget text overflow, which is a different fact from a character-cap
	// overflow and gets a different sentence. Reaching it needs text that is
	// heavy in bytes while still legal by character count: a C0 control escapes
	// to a 6-byte `\uXXXX` sequence, so 200,000 NULs is ~1.2 MB of body inside a
	// 200,000-character cap. (Text that is merely LONG hits the character cap
	// first - see the next test - which is why "x".repeat(1_100_000) no longer
	// reaches this branch.)
	const overText = messageBudgetRefusal("\u0000".repeat(200_000), []);
	assert.match(
		overText,
		/^This message is 1\.2 MB of text, more than the 880 KB one message can carry\. Split it across two messages\.$/,
	);
	// The two sentences differ because the remedies differ: images can go in a
	// second message, text has to be split.
	assert.ok(!overImages.includes("Split it"));
	assert.ok(!overText.includes("Remove an image"));
});

test("the press-path fast path never answers differently from the exact weighing", async () => {
	const {
		messageBudgetRefusal,
		messageBodyBytes,
		MESSAGE_ENVELOPE_BOUND_BYTES,
	} = await loadImageBounding();
	// The bound the fast path trusts must sit above the real envelope: an empty
	// text-only body IS the envelope plus the two quotes of an empty string.
	assert.ok(
		messageBodyBytes("", []) <= MESSAGE_ENVELOPE_BOUND_BYTES,
		`envelope ${messageBodyBytes("", [])} must be <= ${MESSAGE_ENVELOPE_BOUND_BYTES}`,
	);
	// Worst-case escapes (6 bytes per unit), multi-byte text, surrogate pairs and
	// lone surrogates, at sizes on both sides of the fast path's own cut-off
	// (budget / 6 units) and against a tight custom budget: the shortcut and the
	// exact count must agree on "fits" for every one.
	const units = ["x", "\u0000", "\u00e9", "\u4e2d", "\ud83d\ude00", "\ud800"];
	for (const unit of units)
		for (const budget of [2_000, 50_000, 880_000])
			for (const n of [
				0,
				1,
				100,
				Math.floor(budget / 6) - 200,
				Math.floor(budget / 3),
			]) {
				const text = unit.repeat(Math.max(0, n));
				if (text.length > 200_000) continue;
				const exact = messageBodyBytes(text, []) <= budget;
				assert.equal(
					messageBudgetRefusal(text, [], budget) === null,
					exact,
					`unit ${JSON.stringify(unit)} x${n} @${budget}`,
				);
			}
});

test("an over-long paste is refused in characters, the unit the schema caps", async () => {
	const { messageBudgetRefusal } = await loadImageBounding();
	// The gap this closes: the schema caps `text` at 200,000 CHARACTERS while the
	// pre-flight weighed only bytes, so an ASCII paste between 200,001 chars and
	// the byte budget passed pre-flight and died in main's `safeParse` as a 422
	// "Invalid desktop operation." - which then latched the draft, because the
	// un-latch was keyed on 413 alone (round 1, Q-2 / R1).
	assert.equal(messageBudgetRefusal("x".repeat(200_000), []), null);
	const refusal = messageBudgetRefusal("x".repeat(200_001), []);
	assert.ok(
		refusal,
		"one character past the schema cap must be refused locally",
	);
	// Characters, because that is the ceiling that binds - naming bytes here
	// would tell the user to shed 0 KB from a message that is only 200 KB.
	assert.match(
		refusal,
		/^This message is 200,001 characters, more than the 200,000 one message can carry\. Split it across two messages\.$/,
	);
	// A plain long paste is the reachable case: a pasted log is well under the
	// byte budget and still over the character cap.
	assert.match(
		messageBudgetRefusal("x".repeat(400_000), []),
		/^This message is 400,000 characters, more than the 200,000 one message can carry\. Split it across two messages\.$/,
	);
});

test("the send path refuses on an unreadable attachment, before admission", () => {
	/*
	 * The wiring, not the sentence. The encoder MOVED (the shared-composer
	 * restyle lifted it out of `chat-page.tsx` so the mini view could send the
	 * same way), and this reader follows it: `attachment-encode.ts` is a plain
	 * module with no renderer behind it, so the instrument reads the file the
	 * function actually lives in. The call-site half below still reads
	 * `chat-page.tsx`, which is where the refusal is raised. What it pins is the
	 * half that was missing: a failed read is RECORDED, and the send stops on the
	 * record instead of proceeding without the file. Comments are stripped so a
	 * sentence describing the rule cannot stand in for implementing it.
	 */
	const page = readFileSync(
		"src/renderer/src/features/chat/components/chat-page.tsx",
		"utf8",
	).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
	const encoderSource = readFileSync(
		"src/renderer/src/features/chat/utils/attachment-encode.ts",
		"utf8",
	).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
	/*
	 * To the END of the file rather than to a following declaration: the encoder is
	 * the module's last top-level function, and an end bound naming a symbol from
	 * the file it used to live in (`SessionPanel`) would slice to nothing - which is
	 * exactly the failure this reader shipped with when the function moved.
	 */
	const encoder = encoderSource.slice(
		encoderSource.indexOf("async function encodeAttachments"),
	);
	assert.match(
		encoder,
		/const failures: StagedAttachmentFailure\[\] = \[\]/,
		"the encoder collects nothing, so an attachment it could not read is dropped exactly as silently as before (round 8, MINOR-1)",
	);
	assert.match(
		encoder,
		/failures\.push\(\{ name: getFileName\(attachment\), kind: "read" \}\)/,
		"a read that failed no longer reaches the report, so the file vanishes without the sentence that names it",
	);

	// And the call site refuses on it BEFORE admission, where the composer is still
	// editable. A refusal after `admitChatDraft` latched the draft would be answered
	// by the unchanged-payload guard, so the user could not remove the chip and send.
	const sendStart = page.indexOf(
		"await encodeAttachments(attachments, content, {",
	);
	assert.ok(sendStart >= 0, "chat-page.tsx calls encodeAttachments");
	const send = page.slice(
		sendStart,
		page.indexOf("messageBudgetRefusal(content, images)"),
	);
	assert.match(
		send,
		/unreadableAttachmentRefusal\(failures\)/,
		"the send no longer turns the unreadable list into a refusal, so the message goes out a file short",
	);
	assert.match(
		send,
		/setSendError\(unreadableRefusal\);/,
		"the unreadable refusal is computed and never reaches the composer, so the file is still lost",
	);
	/*
	 * AND THE BRANCH RETURNS, read off the branch rather than by adjacency: the
	 * refusal's own register is set up between the code and the return
	 * (`setSendErrorRetry(false)`/`setSendErrorMuted(false)`, which is what keeps a
	 * muted notice from a previous failure from painting this one), so an
	 * adjacency regex would pin the order of two unrelated statements and fail on
	 * the next one added between them.
	 */
	const refusalBranch = send.slice(
		send.indexOf("if (unreadableRefusal) {"),
		send.indexOf("}", send.indexOf("if (unreadableRefusal) {")) + 1,
	);
	assert.match(
		refusalBranch,
		/setSendErrorCode\(UNREADABLE_ATTACHMENT_CODE\);/,
		"the refusal is raised without its code, so the composer cannot tell this arm from a generic failure",
	);
	assert.match(
		refusalBranch,
		/return false;/,
		"the unreadable refusal is computed and the send proceeds anyway, so the file is still lost",
	);
	/*
	 * And the refusal carries its own code, because the alert's generic "Send it
	 * again" half has to be withheld for it (design round 4, D13): the same chip is
	 * still attached and still unreadable on the next attempt, so a retry is refused
	 * for the same reason. `withholdsRetryHint` is executed against that constant in
	 * `canonical-chat.test.mjs`; what is pinned here is that the refusal sets it at
	 * all, since leaving it unset is how the hint was measured both present and
	 * absent on this one sentence (`chat-page` reads `sendErrorCode ??
	 * draft.errorCode`).
	 */
	assert.match(
		send,
		/setSendErrorCode\(UNREADABLE_ATTACHMENT_CODE\)/,
		"the refusal does not set its own code, so the retry hint it must withhold is decided by whatever code the draft was last left holding",
	);
});

/*
 * D1 of design round 1 on issue #790: the strip's new clipboard route made a
 * pre-existing shape visible - `encodeAttachments` sliced a draft to the
 * wire's eight-image ceiling SILENTLY, so a send left with fewer images than
 * the composer showed and nothing named the difference. The cap now travels
 * out as `overflow`, and every send refuses before admission on it. Pinned
 * wiring rather than sentences, for the same reason as the unreadable refusal
 * above: the arms live on mounted pages, and the failure they prevent (a
 * silent trim) is exactly what a green suite must not be able to ship.
 */
test("the image ceiling is reported by the encoder and refused, not trimmed, on every send path", () => {
	const stripComments = (file) =>
		readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");

	const encoder = stripComments(
		"src/renderer/src/features/chat/utils/attachment-encode.ts",
	);
	assert.match(
		encoder,
		/images\.length - DESKTOP_MESSAGE_MAX_IMAGES/,
		"the encoder no longer counts what the ceiling leaves behind, so a draft over it is trimmed silently again",
	);
	assert.match(
		encoder,
		/images\.slice\(0, DESKTOP_MESSAGE_MAX_IMAGES\)/,
		"the wire-side slice no longer names the shared ceiling",
	);
	assert.match(
		encoder,
		/failures,\s*overflow,\s*fileOverflow,/,
		"the count is computed and never travels out of the encoder",
	);

	const page = stripComments(
		"src/renderer/src/features/chat/components/chat-page.tsx",
	);
	const sendStart = page.indexOf(
		"await encodeAttachments(attachments, content, {",
	);
	assert.ok(sendStart >= 0, "chat-page.tsx calls encodeAttachments");
	const send = page.slice(
		sendStart,
		page.indexOf("messageBudgetRefusal(content, images)"),
	);
	assert.match(
		send,
		/imageOverflowRefusal\(overflow\)/,
		"the send no longer turns the encoder's overflow report into a refusal, so the message goes out a picture short",
	);
	assert.match(
		send,
		/setSendError\(overflowRefusal\);/,
		"the overflow refusal is computed and never reaches the composer",
	);
	const overflowBranch = send.slice(
		send.indexOf("if (overflowRefusal) {"),
		send.indexOf("}", send.indexOf("if (overflowRefusal) {")) + 1,
	);
	assert.match(
		overflowBranch,
		/return false;/,
		"the overflow refusal is computed and the send proceeds anyway, so the excess is still dropped",
	);

	// The three sibling sends raise the same refusal through their own
	// surfaces - the mini's composer, the Agents config box, and the project
	// strip's own seam - each where the chips are still held.
	for (const [file, raised] of [
		[
			"src/renderer/src/mini-view/mini-composer.tsx",
			/setSendError\(\{ message: overflowRefusal, retry: false \}\);/,
		],
		[
			"src/renderer/src/features/agents/config-run/use-config-run.ts",
			/useConfigRunStore\.getState\(\)\.fail\(overflowRefusal\);/,
		],
		[
			"src/renderer/src/features/projects/components/project-detail.tsx",
			/showErrorToast\(overflowRefusal\);/,
		],
	]) {
		const source = stripComments(file);
		assert.match(
			source,
			/imageOverflowRefusal\(overflow\)/,
			`${file} does not turn the encoder's overflow report into a refusal`,
		);
		assert.match(
			source,
			raised,
			`${file} computes the overflow refusal and never raises it`,
		);
	}
});

/*
 * The submit doors' own rule, on the surface whose guard was the text's alone
 * (QA round 1, Q1's class): the shared composer arms Send on an attachment
 * alone, and the configuration run's seam refused it — silently, after the
 * press (no run, no sentence). Both guards now read `text OR attachments`,
 * like the composer's two visible gates; the main composer's half is EXECUTED
 * in `scripts/credential-composer.test.mjs` (`an image-only draft fires ...`),
 * and this pins the config run's two guards, whose hook the config suites fake
 * rather than drive.
 */
test("the config run's submit and retry guards read attachments, not text alone (QA round 1, Q1)", () => {
	const stripComments = (file) =>
		readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
	const config = stripComments(
		"src/renderer/src/features/agents/config-run/use-config-run.ts",
	);
	assert.match(
		config,
		/\(!text\.trim\(\) && attachments\.length === 0\)/,
		"start's guard is text-only again, so an image-only press is silently refused after the composer armed it",
	);
	assert.match(
		config,
		// `prompt`, the SENT body Retry re-sends (#1458: `topic` is now the typed
		// words for "You asked", which an image-only run may leave empty).
		/\(!state\.prompt && state\.images\.length === 0\)/,
		"retry's guard is text-only again, so the visible Retry control does nothing for an image-only run",
	);
});

// Round 8's MINOR-1: `encodeAttachments` skipped an attachment whose file
// it could not read - silently, so the message went out a file short of what the
// composer showed while the previous round's record claimed it "will fail at send
// time with the transport's own error". Nothing executed that claim, which is
// why it could be wrong; this drives the shipped sentence and the reason it is
// reached, so the copy and the behaviour are pinned together.
//
// The skip itself is still sound - a file that moved cannot be read - but it is
// now reported, and the send refuses before admission, where the chip is still
// removable. The encode loop's own arms are not reachable from here (it lives in
// `chat-page.tsx`, which needs a mounted renderer); what is pinned is the
// sentence those arms produce.
test("an unreadable attachment is named rather than dropped, and a clean send is not refused", async () => {
	const { unreadableAttachmentRefusal } = await loadImageBounding();

	// The no-op arm, which is what keeps a send carrying a readable file from
	// raising an alert at all.
	assert.equal(unreadableAttachmentRefusal([]), null);

	// One file, named the way every other surface names one - the file a person
	// recognises, not the directory it sits in - and with both remedies.
	//
	// "So this message was not sent", not "would go out without it": the refusal
	// is raised before admission and the whole round's wire evidence was one 422,
	// so the conditional described an event that does not happen (design round 4,
	// D13). The tense is the claim, which is why it is asserted whole.
	assert.match(
		unreadableAttachmentRefusal(["/tmp/shots/notes.png"]),
		/^notes\.png could not be read \(it may have been moved or deleted\), so this message was not sent\. Attach it again, or remove it from the draft\.$/,
	);

	// Several at once: every name, because "attachments could not be read" on its
	// own is not a file the user can find or remove.
	const many = unreadableAttachmentRefusal([
		"/tmp/notes.png",
		"/tmp/screens/shot.jpeg",
	]);
	assert.match(many, /^notes\.png, shot\.jpeg could not be read/);
	assert.match(many, /so this message was not sent\./);
	assert.match(many, /Attach them again, or remove them from the draft\.$/);
});

// The other half of the same fix: the sentence the refusal raises, and the
// behaviour it turns on - the encoder reports the excess instead of hiding it.
test("a draft over the image ceiling is refused by count, and the encoder reports the excess", async () => {
	const { encodeAttachments, imageOverflowRefusal } = await loadImageBounding();

	// The no-op arm: a draft inside the ceiling raises nothing.
	assert.equal(imageOverflowRefusal(0), null);

	// Both numbers, because the remedy ("remove N") is only checkable against
	// the screen: the draft's own count and the ceiling.
	assert.equal(
		imageOverflowRefusal(1),
		"This draft carries 9 images and one message carries up to 8, so this message was not sent. Remove the extra image, or send it in a second message.",
	);
	assert.equal(
		imageOverflowRefusal(4),
		"This draft carries 12 images and one message carries up to 8, so this message was not sent. Remove 4 of them, or send them in a second message.",
	);

	/*
	 * And the behaviour the sentence is about, EXECUTED: nine encodable images
	 * come back as eight carried and one REPORTED. The pre-fix shape was eight
	 * and silence, which is what the design round measured as "9 pasted, 8
	 * admitted, no message" (issue #790, design round 1, D1). The data URLs are
	 * not real PNGs, so the decoder ladder yields the originals unchanged - the
	 * count is the claim, not the bytes.
	 */
	const nine = await encodeAttachments(
		Array.from(
			{ length: 9 },
			(_, index) => `data:image/png;base64,QUJD${index}`,
		),
		"",
	);
	assert.equal(nine.images.length, 8, "the wire gets the ceiling, not nine");
	assert.equal(nine.overflow, 1, "and the ninth is reported, not silent");
	assert.deepEqual(nine.failures, []);

	const eight = await encodeAttachments(
		Array.from(
			{ length: 8 },
			(_, index) => `data:image/png;base64,QUJD${index}`,
		),
		"",
	);
	assert.equal(eight.images.length, 8);
	assert.equal(eight.overflow, 0, "inside the ceiling nothing is refused");
});

test("a text-dominant overflow says to split the text even when an image is attached", async () => {
	const { messageBudgetRefusal } = await loadImageBounding();
	// Attributing every overflow to the images because there is at least one
	// produced advice that cannot work: "These images total 0 KB ... Remove an
	// image" saves nothing when the text is what does not fit.
	const thumbnail = [{ data_b64: "A".repeat(120), mime_type: "image/png" }];
	const refusal = messageBudgetRefusal("x".repeat(950_000), thumbnail);
	assert.ok(
		refusal.includes("Split it across two messages"),
		`text-dominant overflow must advise splitting, got: ${refusal}`,
	);
	assert.ok(!refusal.includes("Remove an image"));
	assert.ok(!refusal.includes("0 KB"), "never advise removing 0 KB of images");
});

test("formatByteSize never prints a KB value that should have rounded to 1 MB", async () => {
	const { formatByteSize } = await loadImageBounding();
	// `Math.round(999500 / 1000)` is 1000, so the KB branch used to print
	// "1000 KB" - a unit that appears nowhere else, in the refusal sentence's
	// only number.
	assert.equal(formatByteSize(999_499), "999 KB");
	assert.equal(formatByteSize(999_500), "1.0 MB");
	assert.equal(formatByteSize(1_000_000), "1.0 MB");
	for (let bytes = 990_000; bytes < 1_010_000; bytes += 137)
		assert.ok(
			!formatByteSize(bytes).startsWith("1000 "),
			`${bytes} rendered as ${formatByteSize(bytes)}`,
		);
});

test("formatByteSize escalates KB -> MB -> GB with one decimal above KB", async () => {
	const { formatByteSize } = await loadImageBounding();
	/* The update download's numbers (issue #660): a tens-of-megabyte bundle in
	 * the same spelling the budget refusals use. 21_504_000 is the issue's own
	 * "21504 KB" - the value that used to render raw. */
	assert.equal(formatByteSize(21_504_000), "21.5 MB");
	assert.equal(formatByteSize(512_000), "512 KB");
	assert.equal(formatByteSize(45_088_000), "45.1 MB");
	assert.equal(formatByteSize(2_400_000_000), "2.4 GB");

	/* The GB rung starts at ITS 999_500, the same rule one rung up: just under the
	 * floor the MB rung prints its highest honest value ("999.5 MB") and the
	 * first value above it renders "1.0 GB" - "1000 MB" never appears. */
	assert.equal(formatByteSize(999_499_999), "999.5 MB");
	assert.equal(formatByteSize(999_500_000), "1.0 GB");
	assert.equal(formatByteSize(1_000_000_000), "1.0 GB");
	for (let bytes = 990_000_000; bytes < 1_010_000_000; bytes += 137) {
		const rendered = formatByteSize(bytes);
		assert.ok(
			!rendered.startsWith("1000 ") && !rendered.startsWith("1000.0 "),
			`${bytes} rendered as ${rendered}`,
		);
	}
});

test("a refusal never states the overflow and the budget as the same number", async () => {
	const {
		systemPromptBudgetRefusal,
		messageBudgetRefusal,
		commandBudgetRefusal,
		forkBudgetRefusal,
	} = await loadImageBounding();
	// A sentence whose two numbers render identically says the prompt both fits
	// and is refused, and leaves no way to know how much to cut. Because
	// `formatByteSize` rounds to one decimal, EVERY system-prompt overflow in
	// [1,100,001 ... 1,150,000] printed "is 1.1 MB, more than the 1.1 MB" - a
	// 50,000-byte window (4.55% over) that ordinary CJK prose reaches at ~370,000
	// characters (design round 1, D1).
	//
	// The payload is CJK rather than ASCII on purpose: at 3 UTF-8 bytes per
	// character, BYTES bind well before the 1,000,000-character cap. Padded with
	// ASCII to land on an exact byte count. An all-ASCII payload of this size
	// would be answered by the CHARACTER branch instead, and would pass this test
	// while proving nothing about the branch it guards.
	const cjk = "这是一个用于测试的中文系统提示词内容片段";
	const promptOfBytes = (target) => {
		const body = target - 20; // the {"system_prompt":"..."} envelope
		const chars = Math.floor((body - 250_000) / 3);
		return (
			cjk.repeat(Math.ceil(chars / cjk.length)).slice(0, chars) +
			"x".repeat(body - 3 * chars)
		);
	};
	// Canary the payload builder before trusting a single row below: it must land
	// on the exact byte count AND stay under the character cap, or this test
	// measures the wrong branch.
	const bytesOf = (s) =>
		new TextEncoder().encode(JSON.stringify({ system_prompt: s })).length;
	const atBudget = promptOfBytes(1_100_000);
	assert.equal(bytesOf(atBudget), 1_100_000);
	assert.ok(atBudget.length < 1_000_000, "payload must not reach the char cap");
	assert.equal(
		systemPromptBudgetRefusal(atBudget),
		null,
		"exactly at budget must still save, or the sweep below starts inside the refusal",
	);

	const pairOf = (sentence) => {
		const match = sentence.match(
			/is ([\d.,]+ (?:[KM]B|bytes))(?: of text)?, more than the ([\d.,]+ (?:[KM]B|bytes))/,
		);
		assert.ok(match, `refusal did not state a size pair: ${sentence}`);
		return match;
	};
	// Cover every decimal-rounding & precision-escalation boundary in the former
	// 60 KB collision window plus a dense prime-stride sweep across the full
	// range. Reusing the shared `atBudget` prefix avoids rebuilding and
	// UTF-8-encoding 10 GB of 1.1 MB strings on every CI run (94s -> <1s).
	const probeOffsets = new Set([
		1, 2, 5, 9, 10, 49, 50, 51, 99, 100, 101, 499, 500, 501, 999, 1_000, 1_001,
		4_999, 5_000, 5_001, 9_999, 10_000, 10_001, 49_999, 50_000, 50_001, 59_999,
		60_000,
	]);
	for (let over = 1; over <= 60_000; over += 257) probeOffsets.add(over);
	for (const over of [...probeOffsets].sort((a, b) => a - b)) {
		const sentence = systemPromptBudgetRefusal(
			`${atBudget}${"x".repeat(over)}`,
		);
		assert.ok(sentence, `${over} bytes over budget must be refused`);
		assert.ok(
			!sentence.includes("characters"),
			`the BYTE branch must answer at +${over}, not the character cap`,
		);
		const [, size, limit] = pairOf(sentence);
		assert.notEqual(
			size,
			limit,
			`self-refuting at +${over} bytes: ${sentence}`,
		);
	}
	// The 370,000-character CJK case the designer reproduced, verbatim.
	assert.match(
		systemPromptBudgetRefusal(cjk.repeat(18_500)),
		/^This system prompt is 1\.11 MB, more than the 1\.10 MB one agent can carry\. Shorten it\.$/,
	);
	// Precision escalates one rung at a time, and exact bytes are the LAST
	// resort. Pinned because "never equal" alone is also satisfied by jumping
	// straight to raw bytes: dropping the 3-decimal rung left this test green
	// while making a 1 KB overflow read as "1,101,000 bytes" instead of
	// "1.101 MB", which is the less readable of two correct answers.
	assert.match(
		systemPromptBudgetRefusal(promptOfBytes(1_101_000)),
		/^This system prompt is 1\.101 MB, more than the 1\.100 MB one agent can carry\./,
	);
	// One byte over, where no decimal precision can separate the two values and
	// the sentence must fall back to exact bytes rather than shrink the window.
	assert.match(
		systemPromptBudgetRefusal(promptOfBytes(1_100_001)),
		/^This system prompt is 1,100,001 bytes, more than the 1,100,000 bytes one agent can carry\./,
	);
	// The siblings share the mechanism on an 880,000-byte budget, where the
	// window is only 499 bytes - narrow, but the sentence is wrong there too.
	// A NUL escapes to six bytes, so this is legal by character count.
	const nuls = "\u0000".repeat(146_667);
	for (const [surface, sentence] of [
		["message", messageBudgetRefusal(nuls, [])],
		["command", commandBudgetRefusal("login", nuls)],
		["fork", forkBudgetRefusal(nuls)],
	]) {
		assert.ok(sentence, `${surface} must refuse an over-budget payload`);
		const [, size, limit] = pairOf(sentence);
		assert.notEqual(size, limit, `${surface} self-refuting: ${sentence}`);
		// Pin the RUNG here too, for the reason the MB side pins it above: a
		// wrong KB divisor can never separate these two operands, so it falls
		// through to exact bytes - "880,093 bytes ... 880,000 bytes" - which is
		// still distinct and still satisfies `notEqual` while being the less
		// readable of two correct answers. Inequality alone cannot see that.
		// The budget operand is the one term all three surfaces share.
		assert.equal(
			limit,
			"880.00 KB",
			`${surface} must separate at the 2-decimal KB rung rather than fall back to exact bytes: ${sentence}`,
		);
	}
	// Away from the boundary the sentence keeps its one-decimal shape: the extra
	// precision is a collision remedy, not a new default.
	assert.match(
		systemPromptBudgetRefusal(promptOfBytes(1_400_000)),
		/^This system prompt is 1\.4 MB, more than the 1\.1 MB /,
	);
});

test("an oversize slash command is refused before admission, like a message", async () => {
	const { commandBudgetRefusal } = await loadImageBounding();
	// `sessions.command` shares the message budget and its `args` field accepts
	// 200,000 characters, but nothing weighed it before admission.
	assert.equal(commandBudgetRefusal("login", "openai"), null);
	const refusal = commandBudgetRefusal("login", "x".repeat(900_000));
	assert.ok(refusal, "an over-budget command must be refused locally");
	assert.ok(
		!/\b(413|error|exception)\b/i.test(refusal),
		`the sentence must name no status code: ${refusal}`,
	);
	assert.ok(
		refusal.includes("one command can carry"),
		`the sentence must be about a command: ${refusal}`,
	);
});

test("a slash command over the CHARACTER cap is refused with the sized sentence", async () => {
	const { commandBudgetRefusal } = await loadImageBounding();
	// The character cap binds on inputs the byte budget admits: 400,000 ASCII
	// characters is ~400 KB against an 880,000-byte budget. The message path was
	// given both ceilings and the command path only the byte one, so the same
	// paste after a slash still died in `requestDesktop`'s schema parse as
	// "Invalid desktop operation." - R1's failure mode, one op over (round 2,
	// Q-7 / N1).
	assert.equal(
		commandBudgetRefusal("theme", "x".repeat(200_000)),
		null,
		"exactly the schema cap must be admitted",
	);
	const refusal = commandBudgetRefusal("theme", "x".repeat(200_001));
	assert.match(
		refusal,
		/^This command is 200,001 characters, more than the 200,000 one command can carry\. Shorten it, or put the text in a message instead\.$/,
	);
	// Characters are counted BEFORE bytes, so the sentence names the ceiling that
	// actually binds. 200,001 kanji is legal by characters and ~600 KB, well
	// inside the byte budget; the same count of NULs escapes to ~1.2 MB and is
	// the byte branch. Getting the order wrong tells a user to shorten prose that
	// is not what the transport refused.
	assert.match(
		commandBudgetRefusal("theme", "\u3042".repeat(200_001)),
		/200,001 characters/,
	);
	assert.match(
		commandBudgetRefusal("theme", "\u0000".repeat(150_000)),
		/^This command is [\d.]+ (KB|MB), more than the 880 KB one command can carry\./,
	);
});

test("a refused slash command reports RETAINED, so the composer keeps the draft", async () => {
	// The other half of Q-7, and the half that lost user data: the character cap
	// was missing AND the failure path discarded the paste. `dispatch` used to
	// answer a boolean, in which `true` meant "consumed" - the same answer a
	// SUCCESSFUL command gives - so a command refused before it ran retired the
	// draft exactly like one that had run. `use-message-input.ts:172` clears the
	// composer on anything but `false`, so 200,001 characters went to nothing.
	//
	// Asserted against the shipped source rather than a rendered hook, because
	// what broke was which VALUE each branch returns; React adds nothing to that.
	// The mapping this pins is the contract `chat-page.tsx` switches on.
	const source = await readFile(
		"src/renderer/src/features/chat/components/slash-dispatch.ts",
		"utf8",
	);
	const outcomes = [
		...source.matchAll(/return "(consumed|retained|not-a-command)";/g),
	].map((match) => match[1]);
	assert.ok(
		outcomes.includes("retained"),
		"a refused command must have an outcome distinct from a consumed one",
	);
	// The budget refusal and the transport failure are the two branches where the
	// command did NOT run. Both must retain; anything else is the data loss.
	const refusalBranch = source.slice(
		source.indexOf("const refusal = commandBudgetRefusal("),
	);
	assert.match(
		refusalBranch.slice(0, refusalBranch.indexOf("}")),
		/return "retained";/s,
	);
	const catchBranch = source.slice(source.lastIndexOf("} catch (error) {"));
	assert.match(catchBranch, /return "retained";/);

	// And the consumer must translate `retained` into text the user still has. A
	// dispatch that reports honestly into a caller that ignores it is the same bug
	// one file over.
	//
	// The consumer is the COMPOSER, not the canonical send path (QA round 2, Q4):
	// `send()` no longer sees a command at all — the planner decides, and every
	// non-`send` verdict is run by `applyPlan` — so the mapping from outcome to
	// `what the box holds` lives there. `consumed` is the only outcome that
	// retires the token; anything else puts the ORIGINAL draft back, so a refused
	// command still leaves the paste to shorten and retry.
	const composer = await readFile(
		"src/renderer/src/shared/components/composer/message-input.tsx",
		"utf8",
	);
	const composerTail = composer.slice(
		composer.lastIndexOf("const outcome = await runSlashCommand("),
	);
	assert.match(
		composerTail,
		/if \(outcome === "consumed"\)/,
		"the composer must branch on `consumed` — it is the only outcome that may retire the draft",
	);
	assert.match(
		composerTail,
		/setNewMessage\(draft\);/,
		"a command that did NOT run must put the ORIGINAL draft back verbatim, token included; restoring anything else loses the text the refusal was about",
	);
});

test("an oversize fork message is refused before the request, in the fork's own words", async () => {
	const { forkBudgetRefusal } = await loadImageBounding();
	// `sessions.fork` was moved onto the message budget in round 1 but never
	// given a pre-flight, so its own 200,000-character cap still surfaced through
	// the picker as "The fork was not created: Invalid desktop operation."
	// (round 2, N2).
	assert.equal(forkBudgetRefusal("continue from here"), null);
	const refusal = forkBudgetRefusal("x".repeat(200_001));
	assert.match(refusal, /^This first message is 200,001 characters,/);
	// The fork picker has no images and no second message to split across, so
	// the message copy would name two remedies that do not exist there.
	assert.ok(!refusal.includes("Remove an image"));
	assert.ok(!refusal.includes("Split it across two messages"));
	assert.ok(refusal.includes("send it in the new conversation instead"));
});

test("an oversize agent system prompt is refused in the editor's own words", async () => {
	const { systemPromptBudgetRefusal } = await loadImageBounding();
	// Round 1 sized this op's budget to its schema but added no pre-flight, so an
	// oversize prompt hit main's untargeted backstop and read "Remove an image,
	// or split the text across two messages" inside the agent system-prompt
	// editor - three claims all false there (round 2, N4).
	assert.equal(systemPromptBudgetRefusal("You are a helpful agent."), null);
	assert.equal(
		systemPromptBudgetRefusal("x".repeat(900_000)),
		null,
		"a long but legal prompt must still save",
	);
	const refusal = systemPromptBudgetRefusal("\u0000".repeat(200_000));
	assert.ok(refusal, "a prompt past the byte budget must be refused locally");
	assert.match(
		refusal,
		/^This system prompt is [\d.]+ MB, more than the 1\.1 MB/,
	);
	assert.ok(!refusal.includes("message"));
	assert.ok(!refusal.includes("Remove an image"));
	// The CHARACTER branch, which had no coverage at all until round 3: the
	// docstring claimed it could never fire, and a reviewer's `if (false)` mutant
	// on it passed 23/23. It is in fact the branch that fires on ORDINARY PROSE -
	// 1,000,001 ASCII characters is only ~1,000,021 bytes, under the 1,100,000
	// byte budget, so bytes never bind and only this check stands between the
	// paste and the bare "Invalid desktop operation." from `safeParse` (N4).
	assert.equal(
		systemPromptBudgetRefusal("x".repeat(1_000_000)),
		null,
		"a prompt exactly at the character cap must still save",
	);
	const overChars = systemPromptBudgetRefusal("x".repeat(1_000_001));
	assert.ok(
		overChars,
		"one character past the cap must be refused locally, not by safeParse",
	);
	assert.match(
		overChars,
		/^This system prompt is 1,000,001 characters, more than the 1,000,000 one agent can carry\./,
		"the character refusal must name the count, not the byte size",
	);
	// Names characters, not bytes - proving the CHARACTER branch answered. Were
	// the byte branch reached instead the sentence would read "1 MB".
	assert.ok(!overChars.includes("MB"));
});

test("the backstop 413 speaks the language of the surface it fired on", async () => {
	// The pre-flights above are the sized checks; this is the sentence for the
	// paths they do not cover. One string for every op meant the system-prompt
	// editor and the fork picker both showed message-and-image copy.
	const { desktopRequestTooLargeDetail } = await loadDesktopContract();
	assert.match(
		desktopRequestTooLargeDetail("sessions.message"),
		/Remove an image, or split the text across two messages\.$/,
	);
	const prompt = desktopRequestTooLargeDetail(
		"legacy.agent.systemPrompt.update",
	);
	assert.match(prompt, /^This system prompt is too large to save/);
	assert.ok(!prompt.includes("image"));
	assert.ok(!prompt.includes("message"));
	assert.match(
		desktopRequestTooLargeDetail("sessions.fork"),
		/^This first message is too large to send with the fork\./,
	);
	assert.match(
		desktopRequestTooLargeDetail("sessions.command"),
		/^This command is too large to send in one request\./,
	);
	// A control op names the form, not prose it does not carry.
	assert.match(
		desktopRequestTooLargeDetail("settings.edit"),
		/^This request is too large to send\. Shorten the text in this form\.$/,
	);
});

// The renderer half of the expired-read outcome.
//
// Main answers 504 plus `deadline_exceeded` when a request runs out of its own
// budget. This pins that the renderer reads BOTH halves, because the callers
// that act on it are deciding whether to run an expensive read again
// (`panel-queries.ts`), and a check that only understood the status would go
// quiet the moment the status changed.
test("an expired read is recognisable as its own failure, and a dead backend is not", async () => {
	const { desktopResult, DesktopControlError, isDeadlineExceeded } =
		await loadTransport(async () => ({
			status: 504,
			body: {
				detail: {
					code: "deadline_exceeded",
					message: "The ledger read did not finish within 90 seconds.",
				},
			},
		}));

	const expired = await desktopResult({ op: "analytics.get", days: 30 }).then(
		() => null,
		(error) => error,
	);
	assert.ok(expired instanceof DesktopControlError);
	assert.equal(expired.status, 504);
	assert.equal(expired.code, "deadline_exceeded");
	assert.equal(isDeadlineExceeded(expired), true);

	// The failure a retry DOES repair, and the one this must not swallow: a
	// backend that never answered is a 503 with no code.
	const unreachable = new DesktopControlError(
		503,
		"The backend could not complete this request. Check its connection and try again.",
	);
	assert.equal(isDeadlineExceeded(unreachable), false);
	// The renderer's own stalled-IPC rejection carries no status at all and must
	// stay distinguishable from the expired read it exists to bound.
	assert.equal(
		isDeadlineExceeded(new DesktopControlError(null, "stalled")),
		false,
	);
});

/*
 * The refusal vocabulary, and the one thing it exists to stop: the DAEMON's prose
 * becoming this app's diagnosis.
 *
 * `desktopResult` used to throw the envelope's `detail` as the error's message, so
 * the string a server wrote about its own ownership reached the screen as ours -
 * the operator photographed exactly that, in a sidebar whose machine was simply not
 * paired (design § 0(c), § 5.1). These cases drive the real transport against each
 * refusal a plane can answer, and assert both halves: the code the renderer
 * derives, and the sentence a user gets from it.
 */
test("a plane's refusal is coded, and the sentence is this app's rather than the server's", async () => {
	const daemonProse =
		"Desktop controls require a backend started by the desktop app.";
	const cases = [
		// status, request, expected code
		[403, { op: "sessions.list", limit: 10 }, DESKTOP_REFUSAL_CODE.refused],
		[401, { op: "sessions.list", limit: 10 }, DESKTOP_REFUSAL_CODE.refused],
		[503, { op: "sessions.list", limit: 10 }, DESKTOP_REFUSAL_CODE.planeClosed],
		/*
		 * The discrimination the PATH supplies: `/v1/capabilities` is served without
		 * admitting anyone, so a 503 for it is that route's own failure and not a
		 * statement about this app's pairing. Classifying by status alone would say
		 * "the plane is shut" about the one route a shut plane still answers.
		 */
		[503, { op: "capabilities" }, undefined],
	];
	for (const [status, request, code] of cases) {
		const { desktopResult, DesktopControlError, userFacingMessage } =
			await loadTransport(async () => ({
				status,
				body: { detail: daemonProse },
			}));
		let caught = null;
		try {
			await desktopResult(request);
		} catch (error) {
			caught = error;
		}
		assert.ok(
			caught instanceof DesktopControlError,
			`${status}: it must reject`,
		);
		assert.equal(
			caught.code,
			code,
			`${status} ${request.op}: the code is derived`,
		);
		const rendered = userFacingMessage(caught, "fallback");
		if (code === undefined) {
			/*
			 * The BOUNDARY, asserted rather than left implicit: the translator's scope is
			 * the pairing family - a refusal on a route the plane has to ADMIT - and the
			 * capability route is the one desktop op outside that set, because the plane
			 * serves it WITHOUT admitting anyone. Its answer proves nothing either way
			 * about this app's pairing, and it is deliberately left untranslated rather
			 * than given a pairing code it has not earned.
			 */
			assert.equal(caught.code, undefined);
			assert.equal(rendered, daemonProse);
			return;
		}
		assert.equal(
			caught.message,
			daemonProse,
			"the server's own words are retained on the error for machine-voice detail",
		);
		assert.equal(rendered, t(DESKTOP_REFUSAL_COPY_KEY[code]));
		assert.notEqual(
			rendered,
			daemonProse,
			"the server's sentence must never be the app's diagnosis",
		);
	}
});

test("a code main declared wins, so the app's own refusal is not read as the plane's", async () => {
	/*
	 * Main synthesises two refusals of its own - no credential to send, and a request
	 * it could not complete - and BOTH arrive as a 503. Without a declared code the
	 * first would be classified as "the plane is shut", which is a different fact with
	 * a different sentence, and the second would be reported as a pairing condition
	 * when nothing was established about the plane at all.
	 */
	const cases = [
		[DESKTOP_REFUSAL_CODE.noCredential, DESKTOP_MACHINE_DETAIL.noCredential],
		[
			DESKTOP_REFUSAL_CODE.transportFailed,
			DESKTOP_MACHINE_DETAIL.transportFailed,
		],
	];
	for (const [code, message] of cases) {
		const { desktopResult, userFacingMessage } = await loadTransport(
			async () => ({
				status: 503,
				body: { detail: { code, message } },
			}),
		);
		let caught = null;
		try {
			await desktopResult({ op: "sessions.list", limit: 10 });
		} catch (error) {
			caught = error;
		}
		assert.equal(caught.code, code);
		const rendered = userFacingMessage(caught, "fallback");
		assert.equal(rendered, t(DESKTOP_REFUSAL_COPY_KEY[code]));
		assert.doesNotMatch(
			rendered,
			/manage its own server|desktop-managed backend/i,
			"the app-managed framing is gone from what a user reads (design § 3.1)",
		);
	}

	/*
	 * And a code that is NOT part of this vocabulary survives untouched: a refusal
	 * about a resource is the server's category, and the renderer may not overwrite it
	 * with a pairing fact (measured on a 409 profile conflict, whose category this
	 * change briefly ate).
	 */
	const { desktopResult, userFacingMessage } = await loadTransport(
		async () => ({
			status: 409,
			body: {
				detail: {
					code: "unresolved_attachment",
					message: "Choose an available profile or detach it before sending.",
				},
			},
		}),
	);
	let caught = null;
	try {
		await desktopResult({
			op: "sessions.message",
			sessionId: "111111111111",
			requestId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
			text: "draft",
		});
	} catch (error) {
		caught = error;
	}
	assert.equal(caught.code, "unresolved_attachment");
	assert.equal(
		userFacingMessage(caught, "fallback"),
		"Choose an available profile or detach it before sending.",
	);
});

// ---------------------------------------------------------------------------
// The media transport's refusal ladder: the sibling of the JSON transport's
// `{code,params,text}` case above. The media reader answers a DIFFERENT shape
// (a `DesktopMediaResponse` rather than a throw) and it reaches a backend
// through the dev proxy's `fetch` when no native bridge answers, so its cases
// stub `fetch` and read what the reader produces. The main-process half of the
// same reading - the path a packaged app actually takes - is driven against a
// real loopback in `desktop-contract.test.mjs`.

const MEDIA_REQUEST = {
	op: "sessions.attachment",
	sessionId: "123456abcdef",
	digest: "a".repeat(32),
};

async function mediaRefusal(body, status = 422) {
	const { desktopMedia } = await loadTransport(() => new Promise(() => {}));
	const original = globalThis.fetch;
	const calls = [];
	globalThis.fetch = async (url, init) => {
		calls.push({ url, init });
		return new Response(JSON.stringify(body), {
			status,
			headers: { "content-type": "application/json" },
		});
	};
	try {
		return { result: await desktopMedia(MEDIA_REQUEST, null), calls };
	} finally {
		globalThis.fetch = original;
	}
}

test("a media refusal reads the {code,params,text} envelope: text as the sentence, declared code forwarded", async () => {
	const { result, calls } = await mediaRefusal(
		{
			detail: {
				code: DESKTOP_REFUSAL_CODE.planeClosed,
				params: {},
				text: "The daemon's media plane is shut.",
			},
		},
		503,
	);
	assert.equal(calls.length, 1, "the media request is attempted exactly once");
	assert.equal(result.kind, "error");
	assert.equal(result.detail, "The daemon's media plane is shut.");
	assert.equal(
		result.code,
		DESKTOP_REFUSAL_CODE.planeClosed,
		"a code the refusal DECLARED wins over anything the status names",
	);
});

test("an envelope's text reaches mediaError when its code is not this app's vocabulary", async () => {
	const { desktopMedia, mediaError } = await loadTransport(
		() => new Promise(() => {}),
	);
	const original = globalThis.fetch;
	globalThis.fetch = async () =>
		new Response(
			JSON.stringify({
				detail: {
					code: "wire.errors.media_refused",
					params: { provider: "openai" },
					text: "The voice provider refused the request.",
				},
			}),
			{ status: 422, headers: { "content-type": "application/json" } },
		);
	try {
		const result = await desktopMedia(MEDIA_REQUEST, null);
		assert.equal(result.kind, "error");
		if (result.kind !== "error") return;
		assert.equal(
			result.code,
			undefined,
			"a server code outside the refusal vocabulary is not forwarded as one",
		);
		assert.equal(
			mediaError(result).message,
			"The voice provider refused the request.",
			"the envelope's sentence is what a user reads, not the generic placeholder",
		);
	} finally {
		globalThis.fetch = original;
	}
});

test("the media reader keeps every older shape: the string detail, the message-only object, and the machine-sentence fallback", async () => {
	// The oldest shape: one prose string.
	const legacy = await mediaRefusal({ detail: "not your token" });
	assert.equal(legacy.result.kind, "error");
	if (legacy.result.kind !== "error") return;
	assert.equal(legacy.result.detail, "not your token");
	assert.equal(legacy.result.code, undefined);

	// The older object shape: `message` without `text`.
	const older = await mediaRefusal({
		detail: { message: "An older object sentence." },
	});
	assert.equal(older.result.kind, "error");
	if (older.result.kind !== "error") return;
	assert.equal(older.result.detail, "An older object sentence.");

	// A body carrying both is the newer contract: `text` wins.
	const both = await mediaRefusal({
		detail: { text: "Newer sentence.", message: "Older sentence." },
	});
	assert.equal(both.result.kind, "error");
	if (both.result.kind !== "error") return;
	assert.equal(both.result.detail, "Newer sentence.");

	// The machine sentence still recognises itself when no code was declared:
	// the dev proxy forwards a refusal body without one.
	const machine = await mediaRefusal({
		detail: { text: DESKTOP_MACHINE_DETAIL.noCredential },
	});
	assert.equal(machine.result.kind, "error");
	if (machine.result.kind !== "error") return;
	assert.equal(machine.result.code, DESKTOP_REFUSAL_CODE.noCredential);
});

test("browser source stream negotiation matches IPC, legacy/off omission stays exact", async () => {
	const transport = await loadTransport(async () => ({}));
	const prior = globalThis.EventSource;
	const urls = [];
	globalThis.EventSource = class {
		constructor(url) {
			urls.push(new URL(url, "http://fixture"));
		}
		close() {}
	};
	globalThis.window = {};
	try {
		for (const extra of [
			{},
			{ journalOrder: false, orderIds: ["a"] },
			{ journalOrder: true, orderIds: ["a", "b"] },
			{ journalOrder: true, peerJournalSource: false, orderIds: ["a"] },
			{ journalOrder: true, peerJournalSource: true, orderIds: ["a"] },
		])
			transport.subscribeDesktopStream(
				{ sessionId: "aaaaaaaaaaaa", ...extra },
				() => {},
			)();
		assert.equal(urls[0].searchParams.has("journal_order"), false);
		assert.equal(urls[1].searchParams.has("order_ids"), false);
		assert.equal(urls[2].searchParams.get("journal_order"), "1");
		assert.deepEqual(urls[2].searchParams.getAll("order_ids"), ["a", "b"]);
		// The complete peer-source declaration: forwarded only on the literal
		// `true`, set before the ids so the dev proxy's own budget sees it, and
		// absent (byte-legacy) for everything else including an explicit false.
		assert.equal(urls[3].searchParams.has("peer_journal_source"), false);
		assert.equal(urls[4].searchParams.get("peer_journal_source"), "1");
		assert.equal(urls[4].searchParams.get("journal_order"), "1");
		assert.equal(
			urls[4].search.indexOf("peer_journal_source") <
				urls[4].search.indexOf("order_ids"),
			true,
		);
	} finally {
		globalThis.EventSource = prior;
	}
});
