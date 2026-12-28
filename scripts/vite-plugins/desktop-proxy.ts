import type { Plugin } from "vite";
import { requestDesktopMedia } from "../../src/main/desktop-media";
import { requestDesktop } from "../../src/main/desktop-transport";
import {
	DESKTOP_REQUEST_TOO_LARGE_DETAIL,
	MAX_DESKTOP_ENVELOPE_BYTES,
} from "../../src/shared/desktop-contract";
import { DESKTOP_STREAM_DETAIL } from "../../src/shared/desktop-stream-notice";
import { appendJournalOrderIds } from "../../src/shared/journal-order-query";

/** Browser-only development uses the same typed vocabulary as Electron IPC.
 * The token is read by this Node process, never by Vite's client env machinery.
 * Production renderer bundles have no proxy fallback server or bundled secret.
 */
export function desktopProxyPlugin(): Plugin {
	return {
		name: "desktop-control-proxy",
		apply: "serve",
		configureServer(server) {
			server.middlewares.use(async (req, res, next) => {
				// The renderer's EventSource carries its session and cursor in the
				// query string, so match the path, not the whole URL: an exact
				// comparison fell through to Vite's SPA fallback and the stream
				// "opened" as index.html.
				const requestPath = (req.url ?? "").split("?")[0];
				if (requestPath === "/__desktop/stream") {
					// Authenticated SSE proxy for browser development. Same trust
					// rules as the JSON route: same-origin loopback only, and the
					// bearer stays in this Node process. The renderer's EventSource
					// talks to this same-origin URL; it cannot reach the backend.
					const address = server.httpServer?.address();
					const port =
						typeof address === "object" && address
							? address.port
							: server.config.server.port;
					const allowed = new Set([
						`http://127.0.0.1:${port}`,
						`http://localhost:${port}`,
					]);
					// A same-origin EventSource GET carries no Origin header (browsers
					// only add it to cross-origin and non-GET requests), so the
					// boundary falls back to the Referer's origin. A cross-site
					// request always carries Origin, and an absent Referer is refused,
					// so the check is still fail-closed.
					const referer = req.headers.referer;
					let refererOrigin: string | null = null;
					if (referer) {
						try {
							refererOrigin = new URL(referer).origin;
						} catch {
							refererOrigin = null;
						}
					}
					const origin = req.headers.origin ?? refererOrigin;
					if (req.method !== "GET" || !origin || !allowed.has(origin)) {
						res.statusCode = 403;
						res.setHeader("Content-Type", "application/json");
						res.end(
							JSON.stringify({
								detail: "This origin cannot use desktop controls.",
							}),
						);
						return;
					}
					const requestUrl = new URL(req.url, `http://127.0.0.1:${port}`);
					const sessionId = requestUrl.searchParams.get("session") ?? "";
					const isCloudStream = sessionId.startsWith("cloud:");
					const sessionOk = isCloudStream
						? /^cloud:[A-Za-z0-9_-]{1,128}$/.test(sessionId)
						: /^[a-f0-9]{12}$/.test(sessionId);
					if (!sessionOk) {
						res.statusCode = 422;
						res.setHeader("Content-Type", "application/json");
						res.end(JSON.stringify({ detail: "Invalid stream session." }));
						return;
					}
					const epoch = requestUrl.searchParams.get("epoch") ?? "";
					const frontendReplace =
						requestUrl.searchParams.get("frontend_replace") ?? "";
					const openFrame = requestUrl.searchParams.get("open_frame") ?? "";
					const condensed = requestUrl.searchParams.get("condensed") ?? "";
					const displayMode = requestUrl.searchParams.get("display_mode");
					const hideCrossSession =
						requestUrl.searchParams.get("hide_cross_session") ?? "";
					const diffBindings =
						requestUrl.searchParams.get("diff_bindings") ?? "";
					const inlineUi = requestUrl.searchParams.get("inline_ui") === "1";
					const inlineUiImageGrid =
						inlineUi &&
						requestUrl.searchParams.get("inline_ui_image_grid") === "1";
					const journalOrder = requestUrl.searchParams.get("journal_order");
					const peerJournalSource = requestUrl.searchParams.get(
						"peer_journal_source",
					);
					const orderIds = requestUrl.searchParams.getAll("order_ids");
					// Same count/string bounds as strict IPC: the proxy may forward
					// cached identities, never an unbounded index-lookup envelope.
					if (
						(displayMode !== null &&
							displayMode !== "by-turn" &&
							displayMode !== "by-response") ||
						(journalOrder !== null && !["0", "1"].includes(journalOrder)) ||
						(peerJournalSource !== null &&
							!["0", "1"].includes(peerJournalSource)) ||
						orderIds.length > 512 ||
						orderIds.some((id) => id.length === 0 || id.length > 128)
					) {
						res.statusCode = 422;
						res.setHeader("Content-Type", "application/json");
						res.end(
							JSON.stringify({ detail: "Invalid stream source metadata." }),
						);
						return;
					}
					if (epoch && !/^[a-zA-Z0-9_-]{1,128}$/.test(epoch)) {
						res.statusCode = 422;
						res.setHeader("Content-Type", "application/json");
						res.end(JSON.stringify({ detail: "Invalid stream epoch." }));
						return;
					}
					const afterSeq = Number.parseInt(
						requestUrl.searchParams.get("after_seq") ?? "0",
						10,
					);
					if (!Number.isInteger(afterSeq) || afterSeq < 0) {
						res.statusCode = 422;
						res.setHeader("Content-Type", "application/json");
						res.end(JSON.stringify({ detail: "Invalid stream cursor." }));
						return;
					}
					const token = process.env.LOCAL_OPERATOR_DESKTOP_TOKEN || null;
					if (!token) {
						res.statusCode = 503;
						res.setHeader("Content-Type", "application/json");
						res.end(
							JSON.stringify({
								detail:
									"Restart with a desktop-managed backend to use these controls.",
							}),
						);
						return;
					}
					const backendUrl =
						process.env.LOCAL_OPERATOR_DESKTOP_BACKEND_URL ||
						"http://127.0.0.1:1111";
					const query = new URLSearchParams();
					if (inlineUi) query.set("inline_ui", "1");
					if (inlineUiImageGrid) query.set("inline_ui_image_grid", "1");
					if (epoch) query.set("epoch", epoch);
					if (afterSeq > 0) query.set("after_seq", String(afterSeq));
					/*
					 * FORWARDED, not invented. `frontend_replace=1` is the renderer's own
					 * statement that its reducer consumes the `frontend.replace` frame
					 * (remediation contract § C), so this proxy must not claim it on the
					 * renderer's behalf: a renderer serving a stale bundle through this same
					 * dev server would then be negotiated a frame it cannot paint, which is
					 * the stale-directory defect the flag exists to prevent. Anything other
					 * than the literal `1` is left off, so an older backend sees the same
					 * request shape it always did.
					 */
					if (frontendReplace === "1") query.set("frontend_replace", "1");
					/*
					 * The open-frame negotiation, forwarded on the same rule: it is the
					 * RENDERER's statement that it reads the page the flag governs, so a
					 * proxy that claimed it for a stale bundle would hand that bundle a
					 * page shape it does not read.
					 */
					// `diff_bindings` is forwarded alongside `open_frame=1` or
					// `condensed=1`, never invented (`src/main/desktop-stream.ts`).
					if (openFrame === "1") {
						query.set("open_frame", "1");
						if (diffBindings === "1") query.set("diff_bindings", "1");
					}
					if (condensed === "1") {
						query.set("condensed", "1");
						if (diffBindings === "1") query.set("diff_bindings", "1");
						if (displayMode === "by-turn" || displayMode === "by-response") {
							query.set("display_mode", displayMode);
						}
						if (hideCrossSession === "1") {
							query.set("hide_cross_session", "1");
						}
					}
					if (journalOrder === "1") {
						query.set("journal_order", "1");
						/*
						 * FORWARDED, never invented, on the same rule as `frontend_replace`
						 * above: the declaration says the RENDERER consumes the
						 * complete-contract wake family, so a stale bundle served through this
						 * same dev server must not be handed wakes it cannot settle. Anything
						 * other than the literal `1` is left off (including `0`), so an older
						 * backend and a legacy renderer see the same request shape they
						 * always did. Set BEFORE the ids for the budget ordering every other
						 * transport states.
						 */
						if (peerJournalSource === "1")
							query.set("peer_journal_source", "1");
						appendJournalOrderIds(
							query,
							`/v1/desktop/sessions/${sessionId}/events`,
							orderIds,
						);
					}
					const suffix = query.size > 0 ? `?${query}` : "";
					/*
					 * THE UPSTREAM DIES WITH THE BROWSER'S SOCKET. Without this the fetch
					 * below kept reading after the page closed its EventSource, so every
					 * switch left one subscriber registered on the backend, and a bridge
					 * accepts 32 (`SUBSCRIBER_COUNT`): after ~32 opens of one conversation
					 * its stream answered 409 "Too many event subscribers" for good -
					 * measured on the real-backend open harness, where every later open
					 * painted from `/history` and never went live. Main's relay already
					 * aborts on close (`desktop-stream.ts`); this is the same rule for the
					 * development transport.
					 */
					const upstreamAbort = new AbortController();
					res.on("close", () => upstreamAbort.abort());
					try {
						const upstreamPath = isCloudStream
							? `/v1/desktop/cloud-sessions/${encodeURIComponent(sessionId.slice("cloud:".length))}/stream`
							: `/v1/desktop/sessions/${sessionId}/events${suffix}`;
						const upstream = await fetch(new URL(upstreamPath, backendUrl), {
							headers: {
								Accept: "text/event-stream",
								Authorization: `Bearer ${token}`,
							},
							redirect: "error",
							signal: upstreamAbort.signal,
						});
						if (!upstream.ok || !upstream.body) {
							res.statusCode = upstream.status;
							res.setHeader("Content-Type", "application/json");
							res.end(
								JSON.stringify({
									detail: DESKTOP_STREAM_DETAIL.refusedWithoutStatus,
								}),
							);
							return;
						}
						res.statusCode = 200;
						res.setHeader("Content-Type", "text/event-stream");
						res.setHeader("Cache-Control", "no-store");
						for await (const chunk of upstream.body) {
							res.write(chunk);
						}
						res.end();
					} catch (error) {
						/*
						 * `ECONNREFUSED` is the one failure that tells the reader something it
						 * did not know - NOTHING is listening on the backend's origin, i.e. the
						 * managed backend is not running - and it is the same rule main's relay
						 * applies to its own fetch (`transportFailureDetail` in
						 * `src/main/desktop-stream.ts`); every other exception stays generic
						 * because an exception string can carry the URL. This block used to
						 * invent its own sentence, so browser development and the packaged app
						 * described one condition in two registers (design round 2, D9). The
						 * sentence is machine vocabulary and lives in ONE list.
						 *
						 * Headers already written mean the stream was mid-flight when it died, and
						 * then there is no status line left to write: setting one throws
						 * `ERR_HTTP_HEADERS_SENT` inside a middleware whose returned promise
						 * connect does not await, so the throw surfaces as an unhandled rejection
						 * and exits the whole dev-server process - a dead stub backend took the
						 * Vite server down with it. The renderer cannot be told anything at this
						 * point, and it does not need to be: dropping the socket is what the
						 * browser transport already reads as a lost stream, the same `ended`
						 * detail it emits for any dropped connection, so the shared vocabulary is
						 * reached by closing rather than by a sentence that cannot be delivered.
						 */
						if (res.headersSent || upstreamAbort.signal.aborted) {
							res.destroy();
							return;
						}
						res.statusCode = 503;
						res.setHeader("Content-Type", "application/json");
						res.end(
							JSON.stringify({
								detail:
									(error as { cause?: { code?: unknown } } | null)?.cause
										?.code === "ECONNREFUSED"
										? DESKTOP_STREAM_DETAIL.serverDown
										: DESKTOP_STREAM_DETAIL.connectionFailed,
							}),
						);
					}
					return;
				}
				if (req.url === "/__desktop/media") {
					// Browser-development counterpart of main's binary/multipart
					// relay: the renderer posts the raw bytes plus an
					// `x-desktop-media` JSON header naming the operation; this
					// process rebuilds the upstream request with the bearer.
					const origin = req.headers.origin;
					const address = server.httpServer?.address();
					const port =
						typeof address === "object" && address
							? address.port
							: server.config.server.port;
					const allowed = new Set([
						`http://127.0.0.1:${port}`,
						`http://localhost:${port}`,
					]);
					if (req.method !== "POST" || !origin || !allowed.has(origin)) {
						res.statusCode = 403;
						res.setHeader("Content-Type", "application/json");
						res.end(
							JSON.stringify({
								detail: "This origin cannot use desktop controls.",
							}),
						);
						return;
					}
					const header = req.headers["x-desktop-media"];
					let operation: unknown;
					try {
						operation = JSON.parse(typeof header === "string" ? header : "");
					} catch {
						res.statusCode = 422;
						res.setHeader("Content-Type", "application/json");
						res.end(JSON.stringify({ detail: "Invalid media operation." }));
						return;
					}
					const opName =
						typeof operation === "object" && operation !== null
							? (operation as { op?: unknown }).op
							: undefined;
					const uploadLimit =
						opName === "stt.session.chunk"
							? 25 * 1024 * 1024
							: opName === "voice_profile.create"
								? 20 * 1024 * 1024
								: opName === "voice_profile.add_sample" ||
										opName === "voice_profile.test"
									? 10 * 1024 * 1024
									: 16 * 1024 * 1024;
					const chunks: Buffer[] = [];
					let total = 0;
					for await (const chunk of req) {
						total += (chunk as Buffer).length;
						if (total > uploadLimit) {
							res.statusCode = 413;
							res.setHeader("Content-Type", "application/json");
							res.end(JSON.stringify({ detail: "This file is too large." }));
							return;
						}
						chunks.push(chunk as Buffer);
					}
					const bytes =
						total > 0 ? new Uint8Array(Buffer.concat(chunks)) : null;
					const result = await requestDesktopMedia(
						operation,
						bytes,
						process.env.LOCAL_OPERATOR_DESKTOP_BACKEND_URL ||
							"http://127.0.0.1:1111",
						process.env.LOCAL_OPERATOR_DESKTOP_TOKEN || null,
					);
					if (result.status === 204) {
						res.statusCode = 204;
						res.end();
						return;
					}
					res.statusCode = result.status;
					if (result.kind === "bytes") {
						res.setHeader("Content-Type", result.mimeType);
						res.end(Buffer.from(result.data));
					} else if (result.kind === "json") {
						res.setHeader("Content-Type", "application/json");
						res.end(JSON.stringify(result.body));
					} else {
						res.setHeader("Content-Type", "application/json");
						/*
						 * A voice refusal keeps its declared code in the core's envelope
						 * shape, so the renderer's reader (`desktopMedia`) recovers the
						 * same `voiceCode` main's relay hands it directly.
						 */
						/*
						 * A notification-sound upload's refusal travels as the daemon's
						 * own envelope, so the browser reader below gets `too_long` and its
						 * params exactly as main's IPC answer carries them (review n1).
						 */
						res.end(
							JSON.stringify({
								detail: result.voiceCode
									? { code: result.voiceCode, text: result.detail }
									: result.refusal
										? {
												code: result.refusal.code,
												params: result.refusal.params,
												text: result.detail,
											}
										: result.detail,
							}),
						);
					}
					return;
				}
				if (req.url !== "/__desktop") return next();
				const origin = req.headers.origin;
				const address = server.httpServer?.address();
				const port =
					typeof address === "object" && address
						? address.port
						: server.config.server.port;
				const allowed = new Set([
					`http://127.0.0.1:${port}`,
					`http://localhost:${port}`,
				]);
				res.setHeader("Cache-Control", "no-store");
				res.setHeader("Content-Type", "application/json");
				if (
					req.method !== "POST" ||
					!origin ||
					!allowed.has(origin) ||
					!req.headers["content-type"]?.startsWith("application/json")
				) {
					res.statusCode = 403;
					res.end(
						JSON.stringify({
							detail: "This origin cannot use desktop controls.",
						}),
					);
					return;
				}
				try {
					const chunks: Buffer[] = [];
					let size = 0;
					for await (const chunk of req) {
						size += chunk.length;
						// A streamed body has no op until it parses, so this bounds the
						// READ at the widest budget any op may claim and lets
						// `requestDesktop` below apply the per-op refusal. Both transports
						// therefore enforce ONE table; the previous bare 262144 here and in
						// main were two copies that drifted from the schema between them.
						//
						// The ENVELOPE budget, not the body budget: what streams past here
						// is `{op, sessionId, requestId, ...body}`, which is ~50 bytes
						// wider than the body the per-op budget covers. Bounding at the
						// body number refused a maximal legal message in dev that both
						// `requestDesktop` and the backend accept (review round 1, F5).
						if (size > MAX_DESKTOP_ENVELOPE_BYTES) {
							res.statusCode = 413;
							res.end(
								JSON.stringify({ detail: DESKTOP_REQUEST_TOO_LARGE_DETAIL }),
							);
							return;
						}
						chunks.push(Buffer.from(chunk));
					}
					const result = await requestDesktop(
						JSON.parse(Buffer.concat(chunks).toString("utf-8")),
						process.env.LOCAL_OPERATOR_DESKTOP_BACKEND_URL ||
							"http://127.0.0.1:1111",
						process.env.LOCAL_OPERATOR_DESKTOP_TOKEN || null,
					);
					res.end(JSON.stringify(result));
				} catch {
					res.statusCode = 422;
					res.end(JSON.stringify({ detail: "Invalid desktop operation." }));
				}
			});
		},
	};
}
