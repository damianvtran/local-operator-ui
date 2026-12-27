import { readLinkPreviewArtifact } from "./link-preview/artifact-reader";
import {
	readMemberFileAttachment,
	readOwnerAuditAttachment,
} from "./team-bridge-audit-media";
import {
	type TeamBridgeImageCache,
	teamBridgeImageAccountFingerprint,
	teamBridgeImageKey,
} from "./team-bridge-image-cache";
/**
 * Authenticated binary/multipart relay for the legacy media routes.
 *
 * The JSON desktop transport cannot carry audio bytes or a multipart body,
 * and the managed backend now requires the bearer on speech, transcription
 * and agent ZIP import. This relay is the narrow bridge: a fixed allowlist of
 * operations, each mapped in main to an exact backend path and method, with
 * the bearer attached here and never crossing IPC. Renderer code submits
 * typed arguments and raw bytes; it cannot pick a URL, method or header.
 *
 * Bodies are bounded so a runaway payload cannot pin main's memory: 16 MiB
 * for uploads (audio and ZIP) and 32 MiB for downloaded speech.
 */

import { z } from "zod";
import {
	DESKTOP_MACHINE_DETAIL,
	DESKTOP_REFUSAL_CODE,
	type DesktopRefusalCode,
	MAPS_STATICMAP_MAX_BODY_BYTES,
	MAPS_STATICMAP_MAX_RESPONSE_BYTES,
	REQUEST_ID_PATTERN,
	type VoiceRefusalCode,
	desktopRefusalCodeForStatus,
	isDesktopRefusalCode,
	isServeReloadFence,
	isVoiceRefusalCode,
	mapsStaticMapRequestSchema,
} from "../shared/desktop-contract";
import { LINK_PREVIEW_ARTIFACT_ID } from "../shared/link-preview";

const NOTIFICATION_INITIALS = /^[\p{L}\p{N}]{0,2}$/u;

const id = z
	.string()
	.min(1)
	.max(128)
	.regex(/^[a-zA-Z0-9_-]+$/);

const MAX_UPLOAD_BYTES = 16 * 1024 * 1024;
/** Long-form transcription session chunks match daemon/Radient's 25 MiB cap. */
const STT_SESSION_CHUNK_MAX_BYTES = 25 * 1024 * 1024;
/** Long-form chunk upload and completion may run up to 180 s server-side (VAD + upstream STT). */
const STT_SESSION_LONG_TIMEOUT_MS = 210_000;
/** Strict grammar for Radient transcription session IDs; rejects path traversal before URL assembly. */
const sttSessionId = z
	.string()
	.min(7)
	.max(128)
	.regex(/^tsess_[0-9a-fA-F-]+$/);
const sttSessionCreateRequest = z
	.object({
		provider: z.string().min(1).max(64).optional(),
		model: z.string().min(1).max(128).optional(),
		language: z.string().min(1).max(32).optional(),
		vad_mode: z
			.string()
			.regex(/^[a-z0-9_-]{1,32}$/)
			.optional(),
		cleanup: z.string().min(1).max(32).optional(),
		remove_disfluencies: z.boolean().optional(),
		include_audio_events: z.boolean().optional(),
		idempotency_key: z.string().min(1).max(128).optional(),
		session_id: id.optional(),
	})
	.strict();
/** Stage A Voice Lock caps each enrollment/sample/test clip at 10 MiB (RFC §5.2). */
const VOICE_PROFILE_SINGLE_MAX_BYTES = 10 * 1024 * 1024;
/** Up to 2 enrollment clips (2 × 10 MiB) packed into one `voice_profile.create` relay call. */
const VOICE_PROFILE_ENROLL_MAX_BYTES = 2 * VOICE_PROFILE_SINGLE_MAX_BYTES;
const voiceLockSensitivity = z.enum(["relaxed", "standard", "strict"]);
const voiceProfileUpdateFields = z
	.object({
		label: z.string().min(1).max(64).optional(),
		sensitivity: voiceLockSensitivity.optional(),
		is_default: z.boolean().optional(),
	})
	.strict()
	.refine((fields) => Object.keys(fields).length > 0);
const voiceProfilePartSchema = z
	.object({
		fileName: z.string().min(1).max(255),
		mimeType: z.string().min(1).max(128),
		byteLength: z.number().int().min(1).max(VOICE_PROFILE_SINGLE_MAX_BYTES),
	})
	.strict();
/*
 * Team Bridge image ceilings. The upload cap is the hub's own 5 MiB request
 * bound (manager decision D3); the renderer already bounds to 1 MiB, so this is
 * headroom that keeps a renderer bug from sending 16 MiB to a route that will
 * refuse it. The download cap is the same number: a bound attachment can never
 * be larger than the upload that created it, so anything bigger is not one.
 */
const TEAM_BRIDGE_ATTACHMENT_MAX_BYTES = 5 * 1024 * 1024;
/*
 * The only picture types the hub stores (it sniffs and re-states them; D3).
 * A fetched attachment answering any other type is refused here rather than
 * handed to the renderer as a blob: `image/svg+xml` in particular is script-
 * capable, and the renderer must never be the one deciding that.
 */
const TEAM_BRIDGE_ATTACHMENT_TYPES: ReadonlySet<string> = new Set([
	"image/png",
	"image/jpeg",
]);
const MAX_DOWNLOAD_BYTES = 32 * 1024 * 1024;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

const profileScope = z.string().regex(/^[a-f0-9]{64}$/);
const profileFields = z
	.object({
		display_name: z.string().max(128).optional(),
		title: z.string().max(160).optional(),
		description: z.string().max(1000).optional(),
		timezone: z.string().max(64).optional(),
	})
	.strict()
	.refine((fields) => Object.keys(fields).length > 0);

// Owner audit is a different authority domain. Keep the tuple closed and
// explicit even though several ids also appear in member attachment requests.
const ownerAuditAttachmentTupleSchema = z
	.object({
		tenantId: id,
		conversationId: id,
		messageId: id,
		attachmentId: id,
		expectedAccountId: id,
	})
	.strict();

/*
 * The byte lane a Team Bridge read asks for (decision a-fdf0). Absent means the
 * image lane, so every existing caller is unchanged; `file` is the generic-file
 * Save. Closed: anything else is refused before a request is built.
 */
const attachmentMode = z.enum(["image", "file"]).optional();

const mediaRequestSchema = z.discriminatedUnion("op", [
	ownerAuditAttachmentTupleSchema
		.extend({
			op: z.literal("team_bridge.owner_audit.attachment"),
			/* Main-side only: core's audit route serves whatever the hub bound and
			   refuses unknown query names, so the mode picks main's reader (type
			   and ceiling) and never travels on the wire. */
			mode: attachmentMode,
		})
		.strict(),
	z
		.object({ op: z.literal("account.profile"), expectedAccountId: id })
		.strict(),
	z
		.object({
			op: z.literal("account.profile.update"),
			expectedAccountId: id,
			scope: profileScope,
			fields: profileFields,
		})
		.strict(),
	z
		.object({
			op: z.literal("account.avatar.put"),
			expectedAccountId: id,
			scope: profileScope,
		})
		.strict(),
	z
		.object({
			op: z.literal("account.avatar.delete"),
			expectedAccountId: id,
			scope: profileScope,
			mode: z.enum(["uploaded", "provider"]),
			confirmed: z.literal(true),
		})
		.strict(),
	z
		.object({
			op: z.literal("speech.create"),
			request: z.record(z.unknown()),
		})
		.strict(),
	// Static Maps PNG bytes from `serve` `POST /v1/desktop/maps/staticmap` (explicit
	// user Refresh-map click only): the bearer and Radient key stay server-side,
	// and main hands the renderer only PNG bytes (never a signed upstream URL).
	// Closed inner schema blocks caller-supplied URLs/headers/extra fields.
	z
		.object({
			op: z.literal("maps.staticmap"),
			request: mapsStaticMapRequestSchema,
		})
		.strict(),
	z
		.object({
			op: z.literal("speech.agent"),
			agentId: id,
			request: z.record(z.unknown()),
		})
		.strict(),
	z
		.object({
			op: z.literal("stt.transcribe"),
			fileName: z.string().min(1).max(255),
			mimeType: z.string().min(1).max(128),
			// Only recording facts and optional Voice Lock overrides may cross this
			// boundary: the renderer can't select an upstream or post a price
			// alongside its audio.
			fields: z
				.object({
					composer: z.literal("true"),
					session_id: id.optional(),
					audio_duration_s: z
						.string()
						.refine(
							(value) => Number.isFinite(Number(value)) && Number(value) > 0,
						)
						.optional(),
					speaker_isolation: z
						.enum(["off", "first_speaker", "voiceprint"])
						.optional(),
					voice_profile_id: z.string().min(1).max(128).optional(),
					isolation_sensitivity: z
						.enum(["relaxed", "standard", "strict"])
						.optional(),
					isolation_fail_mode: z
						.enum(["closed", "degraded_passthrough"])
						.optional(),
				})
				.strict(),
		})
		.strict(),
	z
		.object({
			op: z.literal("transcription.create"),
			fileName: z.string().min(1).max(255),
			mimeType: z.string().min(1).max(128),
			fields: z.record(z.string().max(4096)),
		})
		.strict(),
	/*
	 * Long-form chunked transcription sessions (`/v1/stt/sessions*`, PR 4/5):
	 * every session lifecycle request rides the authenticated desktop relay so
	 * Radient credentials stay in the local daemon and never reach the renderer.
	 */
	z
		.object({
			op: z.literal("stt.session.create"),
			request: sttSessionCreateRequest.optional(),
		})
		.strict(),
	z
		.object({
			op: z.literal("stt.session.chunk"),
			sessionId: sttSessionId,
			fileName: z.string().min(1).max(255),
			mimeType: z.string().min(1).max(128),
			chunkIndex: z.number().int().min(0).max(10_000),
			idempotencyKey: z.string().min(1).max(128),
			chatSessionId: id.optional(),
		})
		.strict(),
	z
		.object({
			op: z.literal("stt.session.complete"),
			sessionId: sttSessionId,
			chatSessionId: id.optional(),
		})
		.strict(),
	z
		.object({
			op: z.literal("stt.session.get"),
			sessionId: sttSessionId,
		})
		.strict(),
	z
		.object({
			op: z.literal("stt.session.cancel"),
			sessionId: sttSessionId,
		})
		.strict(),
	z
		.object({
			op: z.literal("agent.import"),
			fileName: z.string().min(1).max(255),
		})
		.strict(),
	// Export is a gated GET that answers with a ZIP, so it belongs on this relay
	// rather than the JSON transport: `desktopEndpoint`'s envelope has nowhere to
	// put binary. It is the only read here, which is why `endpoint()` below
	// returns a method instead of assuming POST.
	z
		.object({ op: z.literal("agent.export"), agentId: id })
		.strict(),
	/*
	 * A local agent's profile picture: read, replace, clear (core
	 * `/v1/agents/{id}/avatar`). The route needs the bearer, which only main
	 * holds, so the renderer cannot point an `<img>` at it. `sha256` is the
	 * content address `agent.yml` publishes - exactly 64 lowercase hex - and is
	 * shape-checked because main builds the query from it.
	 */
	z
		.object({
			op: z.literal("agent.avatar"),
			agentId: id,
			sha256: z.string().regex(/^[0-9a-f]{64}$/),
			// Closed to core's three derivatives (`agent_avatar_sizes`), so the
			// renderer cannot make main build an arbitrary query.
			size: z.union([z.literal(64), z.literal(128), z.literal(256)]).optional(),
		})
		.strict(),
	z.object({ op: z.literal("agent.avatar.put"), agentId: id }).strict(),
	z.object({ op: z.literal("agent.avatar.delete"), agentId: id }).strict(),
	// A durable transcript row references an image by content digest with the
	// payload stripped, so rendering a screenshot after a reload means fetching
	// bytes. That cannot go through the JSON transport (its envelope has nowhere
	// to put them), which is what puts it on this relay.
	//
	// Both identifiers are shape-constrained here as well as by the backend
	// route: this file's whole premise is that renderer code cannot pick a URL,
	// and a digest that reaches `endpoint()` unvalidated is renderer-controlled
	// path text.
	z
		.object({
			op: z.literal("sessions.attachment"),
			sessionId: z.string().regex(/^[a-f0-9]{12}$/),
			digest: z.string().regex(/^[a-f0-9]{32}$/),
		})
		.strict(),
	// A peer-held Files row's bytes (`features.remote_files`), by the owner's
	// row id: the 16-hex id the files index mints, never a path. The backend
	// re-asks the owner for the row, so the id selects; it does not authorise.
	z
		.object({
			op: z.literal("sessions.files.content"),
			sessionId: z.string().regex(/^[a-f0-9]{12}$/),
			fileId: z.string().regex(/^[a-f0-9]{16}$/),
		})
		.strict(),
	// The child-scoped twin of the op above, for the run panel's reader: a
	// child's durable rows reference attachments in the same content-addressed
	// store, and the parent's route takes the session whose transcript holds the
	// reference — which a child session is not, so it refuses. `childId` is
	// shape-constrained here for the same reason `sessionId` is: the path is
	// built in main, and an unvalidated id would be renderer-controlled path
	// text.
	z
		.object({
			op: z.literal("subagents.attachment"),
			sessionId: z.string().regex(/^[a-f0-9]{12}$/),
			childId: z.string().regex(/^[a-f0-9]{12}$/),
			digest: z.string().regex(/^[a-f0-9]{32}$/),
		})
		.strict(),
	// A generated sound's PRE-RENDER peaks sidecar (`<digest>.peaks.json`, 240
	// bars). It rides this relay because it is content IN the session store,
	// served beside the audio it describes by the same attachment route family -
	// the renderer asks the store one question ("what did this session keep under
	// this digest?") rather than learning the store's layout - and because the
	// route needs the bearer, which this relay attaches and the JSON transport's
	// callers would have to re-plumb. Same shape constraints as the attachment op
	// above for the same reason: main builds the path.
	z
		.object({
			op: z.literal("sessions.attachment.waveform"),
			sessionId: z.string().regex(/^[a-f0-9]{12}$/),
			digest: z.string().regex(/^[a-f0-9]{32}$/),
		})
		.strict(),
	// One supplement component's assembled HTML document (turn-supplements
	// memo §2.7), as `{ html }` JSON. Both identifiers are shape-constrained
	// here for the same reason the attachment ops' are: the path is built in
	// main, and an unvalidated digest would be renderer-controlled path text.
	// The digest regex is the contract's own (`DIGEST_PATTERN`,
	// `local_operator/supplements/contract.py`): 32 lowercase hex characters.
	z
		.object({
			op: z.literal("sessions.supplementDocument"),
			sessionId: z.string().regex(/^[a-f0-9]{12}$/),
			digest: z.string().regex(/^[a-f0-9]{32}$/),
		})
		.strict(),
	// SESSION VOICE'S UTTERANCE DOOR (the frozen contract), in two shapes that
	// differ by what accompanies the request: TEXT (the Qwen rig's transcript,
	// form-encoded) or a RECORDING's bytes (bring-your-own-key voice, multipart;
	// the server transcribes). Exactly one of the two is required - checked where
	// the bytes are known, below, because the bytes are not part of this schema.
	// The fields are NAMED rather than a free record, and the object is strict, so
	// renderer code cannot add a field the route might one day read as authority
	// (no `file`/`fileName`/`mimeType`: the route sniffs the audio itself). The
	// route admits the words as an ordinary prompt/steer and has no path to a gate
	// answer (V7).
	z
		.object({
			op: z.literal("voice.utterance"),
			sessionId: z.string().regex(/^[a-f0-9]{12}$/),
			// The route's own `RequestID`; refused here rather than as its 422.
			requestId: z.string().regex(REQUEST_ID_PATTERN),
			text: z.string().min(1).max(16_000).optional(),
			textOrigin: z.literal("qwen_s2s").optional(),
			// Pins the STT to one provider (a recording only). Closed: a new provider
			// is a new literal here, in the contract type and in the route.
			provider: z.literal("elevenlabs").optional(),
		})
		.strict(),
	// ONE SEGMENT of a spoken reply: a source REFERENCE and an index, never text
	// (V8) - the server re-resolves and re-segments the source. Answers audio
	// bytes whose format is the response's `mimeType` (ElevenLabs answers MP3), so
	// the caller must not assume WAV.
	z
		.object({
			op: z.literal("voice.speech"),
			sessionId: z.string().regex(/^[a-f0-9]{12}$/),
			source: z.discriminatedUnion("kind", [
				z
					.object({
						kind: z.literal("message"),
						messageId: z.string().min(1).max(128),
					})
					.strict(),
				z
					.object({
						kind: z.literal("gate"),
						requestId: z.string().min(1).max(128),
					})
					.strict(),
				z
					.object({
						kind: z.literal("phrase"),
						key: z.string().min(1).max(64),
					})
					.strict(),
			]),
			segment: z.number().int().min(0).max(1000),
			provider: z.literal("elevenlabs").optional(),
		})
		.strict(),
	/*
	 * Team Bridge image attachments (image-attachments contract §3). Upload and
	 * fetch ride THIS relay rather than the JSON transport for the reason every
	 * op here does - bytes - and because the bearer must stay in main: the hub
	 * route is member-gated, so the renderer cannot be handed a fetchable URL.
	 * Every id is shape-checked because main builds the path from it.
	 *
	 * The upload is a raw `application/octet-stream` body, not multipart: the hub
	 * ignores the client's type and filename (it sniffs the bytes), so sending
	 * neither means neither can leak into a log or be trusted by mistake.
	 */
	z
		.object({
			op: z.literal("team_bridge.attachment.upload"),
			mode: z.enum(["image", "file"]).optional(),
			fileName: z
				.string()
				.max(512)
				.refine((value) => {
					try {
						return encodeURIComponent(value).length <= 1024;
					} catch {
						return false;
					}
				})
				.optional(),
			tenantId: id,
			conversationId: id,
			/* REQUIRED: the runtime route answers 422 without a captured-owner
			   receipt, and comparing an account to itself is not a guard. Main
			   refuses the request locally when it is absent, so no unguarded
			   attachment call can be constructed. */
			expectedAccountId: id,
		})
		.strict(),
	z
		.object({
			op: z.literal("team_bridge.attachment"),
			/* `file` asks core #3521 for the bound generic file (`?mode=file`). */
			mode: attachmentMode,
			tenantId: id,
			conversationId: id,
			messageId: id,
			attachmentId: id,
			expectedAccountId: id,
		})
		.strict(),
	/*
	 * The Radient account avatar route is authenticated and member-gated. Main
	 * does NOT own the hub bearer: core's AuthStore does. This operation uses
	 * only core's closed binary relay, with the commissioning viewer receipt. The two sizes are the server's complete derivative
	 * set, not a client-chosen resize parameter.
	 */
	z
		.object({
			op: z.literal("team_bridge.avatar"),
			expectedAccountId: id,
			accountId: id,
			hash: z.string().regex(/^[0-9a-f]{16}$/),
			size: z.union([z.literal(64), z.literal(256)]),
		})
		.strict(),
	/*
	 * An agent's own picture, by endpoint (core's closed endpoint relay). The id
	 * is the transport-safe subset the resolver and core both enforce, so a
	 * renderer value can never reshape the path.
	 */
	z
		.object({
			op: z.literal("team_bridge.endpoint_avatar"),
			expectedAccountId: id,
			endpointId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
			hash: z.string().regex(/^[0-9a-f]{16}$/),
			size: z.union([z.literal(64), z.literal(256)]),
		})
		.strict(),
	// Sender composites stay on the private avatar authority: never a URL.
	z
		.object({
			op: z.literal("team_bridge.notification_avatar"),
			expectedAccountId: id,
			tenantId: id,
			accountId: id,
			kind: z.enum(["person", "person_agent"]),
			theme: z.enum(["light", "dark"]),
			size: z.union([z.literal(64), z.literal(256)]),
			initials: z
				.string()
				.max(4)
				.refine((value) => NOTIFICATION_INITIALS.test(value.normalize("NFC"))),
			avatar: z
				.object({ account_id: id, hash: z.string().regex(/^[0-9a-f]{16}$/) })
				.strict()
				.optional(),
			/*
			 * A `person_agent`'s OWN picture (core capability
			 * `team_bridge_endpoint_avatar`). Never alongside `avatar`, and never
			 * for a person: refused below before anything is sent.
			 */
			endpointAvatar: z
				.object({
					endpoint_id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
					hash: z.string().regex(/^[0-9a-f]{16}$/),
				})
				.strict()
				.optional(),
		})
		.strict(),
	/*
	 * The OS banner picture for one session: its bound agent's own stored
	 * picture with the Local Operator mark badged in the corner (core
	 * `GET /v1/desktop/sessions/{id}/notification-avatar`, capability
	 * `desktop_session_notification_avatar`). Main-only by intent - the
	 * notifier asks for it and hands the decoded image to `Notification`, so the
	 * OS is never given a URL and the bearer never leaves main. The query is
	 * core's closed vocabulary (it refuses any other name with 422), so only
	 * these two typed fields can reach it. A 404 means "no agent or no picture":
	 * the banner keeps the app icon.
	 */
	z
		.object({
			op: z.literal("sessions.notification_avatar"),
			sessionId: z.string().regex(/^[a-f0-9]{12}$/),
			theme: z.enum(["light", "dark"]),
			size: z.union([z.literal(64), z.literal(256)]),
		})
		.strict(),
	/*
	 * The Library's content and thumbnail bytes. The asset id is shape-checked
	 * here as well as by the backend route: this relay's premise is that
	 * renderer code cannot pick a URL, and an unvalidated id would become a path
	 * segment. The width is the thumbnail route's own ceiling (`w=480` is the
	 * documented maximum), so a caller cannot ask the daemon for an unbounded
	 * rasterisation.
	 */
	z
		.object({
			op: z.literal("library.content"),
			assetId: z.string().regex(/^la_[0-9a-f]{16}$/),
			/** `?download=1` asks the route for an attachment disposition. */
			download: z.boolean().optional(),
		})
		.strict(),
	z
		.object({
			op: z.literal("library.thumbnail"),
			assetId: z.string().regex(/^la_[0-9a-f]{16}$/),
			width: z.number().int().min(1).max(480).optional(),
		})
		.strict(),
	/*
	 * A Library audio asset's PRE-RENDER peaks sidecar, the same `{version,
	 * bars, peaks}` document a generated sound's attachment route serves. It
	 * rides this relay for the reason `library.content` does: the renderer must
	 * not learn the store's layout or hold the bearer, and the asset id has to
	 * be validated before it becomes a path segment. The route answers 404 when
	 * the catalog has no sidecar for the asset (a path-backed file imported
	 * rather than generated), which the renderer draws as its flat scrubber.
	 */
	z
		.object({
			op: z.literal("library.waveform"),
			assetId: z.string().regex(/^la_[0-9a-f]{16}$/),
		})
		.strict(),
	/*
	 * One notification sound as `audio/wav` with the volume baked in (core
	 * `/v1/notification-sounds/{id}/audio?volume=`, `features.notification_sounds`).
	 * Main stages it in ~/Library/Sounds or hands it to the renderer's player
	 * (`notification-sound.ts`). The id is the catalog's slug or core's
	 * `custom-[a-z0-9-]{1,40}`, checked here because it becomes a path segment.
	 */
	z
		.object({
			op: z.literal("notification_sounds.audio"),
			soundId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
			volume: z.number().int().min(0).max(100),
		})
		.strict(),
	/*
	 * Add one custom notification sound: multipart `file` + optional `name`
	 * (core `POST /v1/notification-sounds`). The daemon sniffs the bytes and
	 * refuses by content, so the declared type below is never trusted;
	 * `fileName` is the user's own name for the file, used by the daemon only in
	 * refusal copy and as the default display name.
	 */
	z
		.object({
			op: z.literal("notification_sounds.upload"),
			fileName: z.string().min(1).max(255),
			name: z.string().min(1).max(200).optional(),
		})
		.strict(),
	/*
	 * ONE CACHED LINK-PREVIEW ARTIFACT, by the id core derived for it.
	 *
	 * THE ID IS SHAPED HERE, not merely passed through: it is a PATH SEGMENT on this
	 * request and a FILE NAME in main's artifact cache, so one check in front of both
	 * is cheaper than a path bug. `[0-9a-f]{32}` mirrors core's own
	 * `ARTIFACT_ID_PATTERN`, which the artifact route and the store both re-check.
	 *
	 * `expectedAccountId` travels as the `X-Link-Preview-Account` HEADER below, never
	 * as a query parameter: this is a GET, and a GET's URL is the one thing every
	 * intermediary writes down. Core answers 404 when the caller's scope does not
	 * name the id - indistinguishable from "gone" by design — and 422 for a
	 * malformed one.
	 */
	z
		.object({
			op: z.literal("team_bridge.link_preview.artifact"),
			id: z.string().regex(LINK_PREVIEW_ARTIFACT_ID),
			expectedAccountId: z.string().min(1).max(128),
		})
		.strict(),
	/*
	 * Radient Voice Lock Stage A daemon proxy ops (`/v1/stt/voice-profiles*`).
	 * Profile IDs are shape-constrained here because main builds the path from
	 * them; audio uploads are strictly bounded to 10 MiB per clip (2 × 10 MiB for
	 * 2-step enrollment).
	 */
	z
		.object({ op: z.literal("voice_profile.consent") })
		.strict(),
	z.object({ op: z.literal("voice_profile.list") }).strict(),
	z
		.object({
			op: z.literal("voice_profile.create"),
			parts: z.array(voiceProfilePartSchema).min(1).max(2),
			consentAccepted: z.literal(true),
			consentVersion: z.string().min(1).max(128),
			label: z.string().min(1).max(64).optional(),
			sensitivity: voiceLockSensitivity.optional(),
			isDefault: z.boolean().optional(),
		})
		.strict(),
	z
		.object({
			op: z.literal("voice_profile.update"),
			profileId: id,
			fields: voiceProfileUpdateFields,
		})
		.strict(),
	z
		.object({
			op: z.literal("voice_profile.delete"),
			profileId: id,
		})
		.strict(),
	z
		.object({
			op: z.literal("voice_profile.add_sample"),
			profileId: id,
			fileName: z.string().min(1).max(255),
			mimeType: z.string().min(1).max(128),
		})
		.strict(),
	z
		.object({
			op: z.literal("voice_profile.test"),
			profileId: id,
			fileName: z.string().min(1).max(255),
			mimeType: z.string().min(1).max(128),
			sensitivity: voiceLockSensitivity.optional(),
		})
		.strict(),
]);

export type DesktopMediaRequest = z.infer<typeof mediaRequestSchema>;

export type DesktopMediaResponse =
	| {
			status: number;
			kind: "bytes";
			mimeType: string;
			data: Uint8Array;
			cacheControl?: string;
			/**
			 * Core drew the agent glyph where the agent's own picture was asked for
			 * (`X-Avatar-Fallback: glyph`, local-operator #3228). Main keeps such a
			 * composite only for its failure TTL (code review round 1, F1).
			 */
			fallback?: true;
			/**
			 * The composite's validator, forwarded ONLY for
			 * `sessions.notification_avatar` and only when it is a well-formed
			 * entity tag. Core derives it from the agent picture's sha256 + size +
			 * theme, so main keys its in-memory banner image by it: two sessions
			 * bound to one agent share one decoded image, and a changed picture is a
			 * different key rather than a stale hit.
			 */
			etag?: string;
	  }
	| { status: number; kind: "json"; body: unknown }
	| {
			status: number;
			kind: "error";
			detail: string;
			/**
			 * The pairing-family refusal this was, when it was one (`shared/desktop-contract`).
			 *
			 * The media transport answers a DIFFERENT shape from its JSON twin, so the
			 * code is carried here rather than in a `detail` envelope - and it is carried
			 * at all for the same reason: a media refusal the plane wrote must not be
			 * rendered as this app's own sentence (design § 3.5, § 5.1).
			 */
			/**
			 * `renderer_busy` is MAIN-ONLY, deliberately outside the shared
			 * pairing-refusal table: core's composite route uses it for a transient
			 * local overload (503) that the desktop answers with initials. It is a
			 * fact about one core renderer, not a pairing condition, so it must not
			 * become a sentence the renderer shows or a code other routes may claim.
			 */
			code?: DesktopRefusalCode | "renderer_busy";
			/**
			 * The daemon's own refusal code and params, forwarded ONLY for
			 * `notification_sounds.upload` and `sessions.files.content`, whose copy
			 * switches on them (see the relay's error branch).
			 */
			refusal?: { code: string; params?: Record<string, unknown> };
			/** A voice route's declared refusal (see `VOICE_REFUSAL_CODES`). */
			voiceCode?: VoiceRefusalCode;
	  };

function endpoint(request: DesktopMediaRequest): {
	path: string;
	method: "POST" | "GET" | "PUT" | "DELETE" | "PATCH";
} {
	switch (request.op) {
		case "account.profile":
			return {
				path: `/v1/desktop/account/profile?${new URLSearchParams({ expected_account_id: request.expectedAccountId })}`,
				method: "GET",
			};
		case "account.profile.update":
			return {
				path: `/v1/desktop/account/profile?${new URLSearchParams({ expected_account_id: request.expectedAccountId, scope: request.scope })}`,
				method: "PATCH",
			};
		case "account.avatar.put":
			return {
				path: `/v1/desktop/account/avatar?${new URLSearchParams({ expected_account_id: request.expectedAccountId, scope: request.scope })}`,
				method: "PUT",
			};
		case "account.avatar.delete":
			return {
				path: `/v1/desktop/account/avatar?${new URLSearchParams({ expected_account_id: request.expectedAccountId, scope: request.scope, mode: request.mode, confirmed: "true" })}`,
				method: "DELETE",
			};
		case "speech.create":
			return { path: "/v1/tools/speech", method: "POST" };
		case "maps.staticmap":
			return { path: "/v1/desktop/maps/staticmap", method: "POST" };
		case "speech.agent":
			return { path: `/v1/agents/${request.agentId}/speech`, method: "POST" };
		case "stt.transcribe":
			return { path: "/v1/stt/transcriptions", method: "POST" };
		case "transcription.create":
			return { path: "/v1/transcriptions", method: "POST" };
		case "stt.session.create":
			return { path: "/v1/stt/sessions", method: "POST" };
		case "stt.session.chunk":
			return {
				path: `/v1/stt/sessions/${encodeURIComponent(request.sessionId)}/chunks`,
				method: "POST",
			};
		case "stt.session.complete":
			return {
				path: request.chatSessionId
					? `/v1/stt/sessions/${encodeURIComponent(request.sessionId)}/complete?${new URLSearchParams({ chat_session_id: request.chatSessionId })}`
					: `/v1/stt/sessions/${encodeURIComponent(request.sessionId)}/complete`,
				method: "POST",
			};
		case "stt.session.get":
			return {
				path: `/v1/stt/sessions/${encodeURIComponent(request.sessionId)}`,
				method: "GET",
			};
		case "stt.session.cancel":
			return {
				path: `/v1/stt/sessions/${encodeURIComponent(request.sessionId)}`,
				method: "DELETE",
			};
		case "agent.import":
			return { path: "/v1/agents/import", method: "POST" };
		case "agent.export":
			return { path: `/v1/agents/${request.agentId}/export`, method: "GET" };
		case "agent.avatar":
			return {
				path: `/v1/agents/${request.agentId}/avatar?${new URLSearchParams({
					v: request.sha256,
					...(request.size ? { size: String(request.size) } : {}),
				})}`,
				method: "GET",
			};
		case "agent.avatar.put":
			return { path: `/v1/agents/${request.agentId}/avatar`, method: "PUT" };
		case "agent.avatar.delete":
			return { path: `/v1/agents/${request.agentId}/avatar`, method: "DELETE" };
		case "sessions.attachment":
			return {
				path: `/v1/desktop/sessions/${request.sessionId}/attachments/${request.digest}`,
				method: "GET",
			};
		case "sessions.files.content":
			return {
				path: `/v1/desktop/sessions/${request.sessionId}/files/${request.fileId}/content`,
				method: "GET",
			};
		case "subagents.attachment":
			return {
				path: `/v1/desktop/sessions/${request.sessionId}/children/${request.childId}/attachments/${request.digest}`,
				method: "GET",
			};
		case "sessions.attachment.waveform":
			return {
				path: `/v1/desktop/sessions/${request.sessionId}/attachments/${request.digest}/waveform`,
				method: "GET",
			};
		case "sessions.supplementDocument":
			return {
				path: `/v1/desktop/sessions/${request.sessionId}/supplements/${request.digest}/document`,
				method: "GET",
			};
		case "voice.utterance":
			return { path: "/v1/desktop/voice/utterance", method: "POST" };
		case "voice.speech":
			return { path: "/v1/desktop/voice/speech", method: "POST" };
		case "library.content":
			return {
				path: `/v1/desktop/library/assets/${request.assetId}/content${request.download ? "?download=1" : ""}`,
				method: "GET",
			};
		case "library.thumbnail":
			return {
				path: `/v1/desktop/library/assets/${request.assetId}/thumbnail?w=${request.width ?? 480}`,
				method: "GET",
			};
		case "library.waveform":
			return {
				path: `/v1/desktop/library/assets/${request.assetId}/waveform`,
				method: "GET",
			};
		case "notification_sounds.audio":
			return {
				path: `/v1/notification-sounds/${request.soundId}/audio?volume=${request.volume}`,
				method: "GET",
			};
		case "notification_sounds.upload":
			return { path: "/v1/notification-sounds", method: "POST" };
		case "team_bridge.attachment.upload":
			return {
				path: `/v1/desktop/team-bridge/conversations/${request.conversationId}/attachments?${new URLSearchParams({ tenant_id: request.tenantId, expected_account_id: request.expectedAccountId, ...(request.mode ? { mode: request.mode } : {}) })}`,
				method: "POST",
			};
		case "team_bridge.owner_audit.attachment":
			return {
				path: `/v1/desktop/team-bridge/owner-audit/conversations/${request.conversationId}/messages/${request.messageId}/attachments/${request.attachmentId}?${new URLSearchParams({ tenant_id: request.tenantId, expected_account_id: request.expectedAccountId })}`,
				method: "GET",
			};
		/*
		 * `mode=file` only when asked for, never `mode=image`: an older core refuses
		 * any query name it does not know, so spelling out the default would break
		 * every picture against it. The image lane's URL is byte-for-byte unchanged.
		 */
		case "team_bridge.attachment":
			return {
				path: `/v1/desktop/team-bridge/conversations/${request.conversationId}/messages/${request.messageId}/attachments/${request.attachmentId}?${new URLSearchParams({ tenant_id: request.tenantId, expected_account_id: request.expectedAccountId, ...(request.mode === "file" ? { mode: "file" } : {}) })}`,
				method: "GET",
			};
		case "team_bridge.notification_avatar": {
			const query = new URLSearchParams({
				tenant_id: request.tenantId,
				expected_account_id: request.expectedAccountId,
				kind: request.kind,
				theme: request.theme,
				size: String(request.size),
				initials: request.initials,
			});
			if (request.avatar) {
				query.set("v", request.avatar.hash);
				query.set("avatar_account_id", request.avatar.account_id);
			} else if (request.endpointAvatar) {
				query.set("v", request.endpointAvatar.hash);
				query.set("avatar_endpoint_id", request.endpointAvatar.endpoint_id);
			}
			return {
				path: `/v1/desktop/team-bridge/accounts/${request.accountId}/notification-avatar?${query}`,
				method: "GET",
			};
		}
		case "sessions.notification_avatar":
			return {
				path: `/v1/desktop/sessions/${request.sessionId}/notification-avatar?${new URLSearchParams({ size: String(request.size), theme: request.theme })}`,
				method: "GET",
			};
		case "team_bridge.endpoint_avatar":
			return {
				path: `/v1/desktop/team-bridge/endpoints/${request.endpointId}/avatar?${new URLSearchParams({ v: request.hash, size: String(request.size), expected_account_id: request.expectedAccountId })}`,
				method: "GET",
			};
		case "team_bridge.avatar":
			return {
				path: `/v1/desktop/team-bridge/accounts/${request.accountId}/avatar?${new URLSearchParams({ v: request.hash, size: String(request.size), expected_account_id: request.expectedAccountId })}`,
				method: "GET",
			};
		/*
		 * One cached link-preview artifact id (core's scope-derived hash).
		 *
		 * The path segment is the id and nothing else: no query string at all, because
		 * the account receipt this route needs travels as the `X-Link-Preview-Account`
		 * HEADER (see the header block in `requestDesktopMediaOutcome`) - a GET's URL is
		 * written down by every intermediary, and an account id does not belong there.
		 * `encodeURIComponent` is belt over the schema's `[0-9a-f]{32}`: the schema is
		 * this client's check, and a hand-built request must not be able to turn an id
		 * into a path fragment either.
		 */
		case "team_bridge.link_preview.artifact":
			return {
				path: `/v1/desktop/team-bridge/link-preview/artifact/${encodeURIComponent(request.id)}`,
				method: "GET",
			};
		case "voice_profile.consent":
			return { path: "/v1/stt/voice-profiles/consent", method: "GET" };
		case "voice_profile.list":
			return { path: "/v1/stt/voice-profiles", method: "GET" };
		case "voice_profile.create":
			return { path: "/v1/stt/voice-profiles", method: "POST" };
		case "voice_profile.update":
			return {
				path: `/v1/stt/voice-profiles/${encodeURIComponent(request.profileId)}`,
				method: "PATCH",
			};
		case "voice_profile.delete":
			return {
				path: `/v1/stt/voice-profiles/${encodeURIComponent(request.profileId)}`,
				method: "DELETE",
			};
		case "voice_profile.add_sample":
			return {
				path: `/v1/stt/voice-profiles/${encodeURIComponent(request.profileId)}/samples`,
				method: "POST",
			};
		case "voice_profile.test":
			return {
				path: `/v1/stt/voice-profiles/${encodeURIComponent(request.profileId)}/test`,
				method: "POST",
			};
	}
}

/**
 * A media request in the same two parts as `./desktop-transport`'s JSON twin,
 * for the same reason: every failure here resolves rather than throws, so the
 * promise's own resolution is no evidence that anything answered (review
 * round 1, F-1). `answered` is true exactly when `fetch` resolved.
 */
export type DesktopMediaOutcome = {
	response: DesktopMediaResponse;
	/** Whether the daemon itself answered this request. */
	answered: boolean;
	/**
	 * The daemon answered with its reload admission fence (see the JSON twin,
	 * `desktop-transport.ts`): the response carries the `serverUpdating` code and
	 * the service opens its server-update window.
	 */
	serverUpdating?: boolean;
};

/**
 * An RFC 9110 entity tag (strong or weak), at most 128 characters of opaque
 * data. Core's is a quoted sha256-derived token, far shorter; the ceiling only
 * stops a misbehaving peer from turning a header into an unbounded map key.
 */
const ENTITY_TAG = /^(?:W\/)?"[\x21\x23-\x7e]{1,128}"$/;

/** The session banner composite's ETag, when present and well formed. */
function notificationEtag(headers: Headers): { etag?: string } {
	const etag = headers.get("etag");
	return etag && ENTITY_TAG.test(etag) ? { etag } : {};
}

/**
 * A refusal's `params`, kept only as SHORT SCALARS (review round 1, n2): the
 * renderer interpolates them into copy (`{seconds}`, `format`), so nothing
 * else is needed, and the daemon being trusted is no reason to pass an
 * arbitrarily large or nested object across IPC. At most 8 keys of at most 64
 * characters; strings are cut to 128; objects, arrays and non-finite numbers
 * are dropped.
 */
export function scalarParams(
	params: Record<string, unknown>,
): Record<string, string | number | boolean> | undefined {
	const out: Record<string, string | number | boolean> = {};
	for (const [key, value] of Object.entries(params).slice(0, 8)) {
		if (key.length > 64) continue;
		if (typeof value === "string") out[key] = value.slice(0, 128);
		else if (typeof value === "number" && Number.isFinite(value))
			out[key] = value;
		else if (typeof value === "boolean") out[key] = value;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Where one `team_bridge.attachment` request's bytes live in the disk cache, or
 * `null` for every other op.
 *
 * WHY THE ADDRESS IS DERIVED HERE, ONCE. A hit and a store have to name the same
 * key, and the only way they can disagree is if each derives it. The tuple is the
 * one the schema already shape-checked (`TEAM_BRIDGE_ATTACHMENT`'s five ids), so
 * nothing in the caller reaches the file name: `teamBridgeImageKey` hashes the
 * tuple and `teamBridgeImageAccountFingerprint` hashes the account, which is what
 * keeps a directory listing from naming a tenant, a conversation or an identity.
 */
function imageCacheAddress(
	request: DesktopMediaRequest,
): { key: string; fingerprint: string } | null {
	if (request.op !== "team_bridge.attachment") return null;
	/*
	 * THE FILE LANE NEVER TOUCHES THE IMAGE CACHE. The key hashes the five ids and
	 * not `mode`, so a `mode=file` Save would otherwise be answered from a cached
	 * picture of the same receipt instead of the bound generic file (a-fdf0). The
	 * file lane's early return below already keeps it out of `store`; this keeps it
	 * out of `read`, and Electron's HTTP cache is refused for it separately.
	 */
	if (request.mode === "file") return null;
	return {
		key: teamBridgeImageKey(request),
		fingerprint: teamBridgeImageAccountFingerprint(request.expectedAccountId),
	};
}

/** True iff a serialized staticmap JSON body fits the 16 KiB pre-IPC budget. */
export function isStaticMapJsonWithinCap(json: string): boolean {
	return Buffer.byteLength(json, "utf8") <= MAPS_STATICMAP_MAX_BODY_BYTES;
}

export async function requestDesktopMediaOutcome(
	input: unknown,
	// ArrayBuffer-backed by contract: `Blob`, which this relay builds the
	// multipart body from, accepts no other view. `desktop-ipc.ts` is where the
	// value arriving over IPC is narrowed to this, so the requirement travels
	// with the type instead of being asserted again here.
	bytes: Uint8Array<ArrayBuffer> | null,
	backendUrl: string,
	token: string | null,
	/*
	 * The Team Bridge image cache (`./team-bridge-image-cache`), or absent for every
	 * caller without one - a test, a rig, or the one shipped path before main has
	 * opened it. It answers `team_bridge.attachment` and nothing else; see the two
	 * comments at those sites for why the read sits where it does and why the store
	 * is awaited.
	 */
	imageCache?: TeamBridgeImageCache | null,
): Promise<DesktopMediaOutcome> {
	const parsed = mediaRequestSchema.safeParse(input);
	if (
		!parsed.success ||
		(parsed.data.op === "team_bridge.notification_avatar" &&
			((parsed.data.avatar &&
				parsed.data.avatar.account_id !== parsed.data.accountId) ||
				// An agent's picture is never drawn on a person, and one banner
				// never names both pictures (core refuses either; so do we, first).
				(parsed.data.endpointAvatar &&
					(parsed.data.kind !== "person_agent" || parsed.data.avatar))))
	) {
		// Never sent.
		return {
			response: {
				status: 422,
				kind: "error",
				detail: "Invalid media operation.",
			},
			answered: false,
		};
	}
	if (!token) {
		// Never sent: this app has no credential to send. Coded, so the renderer can
		// say THIS fact (a pairing condition) rather than echoing the machine sentence.
		return {
			response: {
				status: 503,
				kind: "error",
				detail: DESKTOP_MACHINE_DETAIL.noCredential,
				code: DESKTOP_REFUSAL_CODE.noCredential,
			},
			answered: false,
		};
	}
	const request = parsed.data;
	const uploadCap =
		request.op === "stt.session.chunk"
			? STT_SESSION_CHUNK_MAX_BYTES
			: request.op === "voice_profile.create"
				? VOICE_PROFILE_ENROLL_MAX_BYTES
				: request.op === "voice_profile.add_sample" ||
						request.op === "voice_profile.test"
					? VOICE_PROFILE_SINGLE_MAX_BYTES
					: MAX_UPLOAD_BYTES;
	if (bytes && bytes.byteLength > uploadCap) {
		// Never sent: refused on this side of the socket.
		return {
			response: {
				status: 413,
				kind: "error",
				detail: "This file is too large.",
			},
			answered: false,
		};
	}
	if (
		(request.op === "team_bridge.attachment.upload" ||
			request.op === "account.avatar.put") &&
		bytes &&
		bytes.byteLength >
			(request.op === "account.avatar.put"
				? 1024 * 1024
				: request.mode === "file"
					? 25 * 1024 * 1024
					: TEAM_BRIDGE_ATTACHMENT_MAX_BYTES)
	) {
		// Never sent: the hub would answer 413 for the same bytes.
		return {
			response: {
				status: 413,
				kind: "error",
				detail: "This image is too large.",
			},
			answered: false,
		};
	}
	const target = endpoint(request);
	/* The generic-file Save lane (a-fdf0), under either authority. */
	const fileLane =
		(request.op === "team_bridge.attachment" ||
			request.op === "team_bridge.owner_audit.attachment") &&
		request.mode === "file";
	/*
	 * THE IMAGE CACHE READS HERE, IN FRONT OF THE FETCH AND AFTER EVERY REFUSAL
	 * THIS RELAY OWNS. It comes after the schema, the pairing and the size checks
	 * for one reason: an unpaired app must keep saying "pair me" rather than
	 * serving pictures out of a directory an earlier session wrote - the cache
	 * removes a NETWORK call, so it may not turn a refusal into an answer. It comes
	 * before the request is built for the mirror reason: a hit spends no bearer, no
	 * body and no timeout.
	 *
	 * A HIT IS STILL SUBJECT TO THE SAME MIME RULE. `read` applies the allowlist on
	 * the way out, so an entry a hand-edited index types as `image/svg+xml` is a
	 * miss - it can never become a document this relay hands the renderer.
	 */
	const imageAddress = imageCache ? imageCacheAddress(request) : null;
	/*
	 * THE FENCE VALUE IS TAKEN HERE, BEFORE THE ROUND TRIP, and handed back to
	 * `store` below. A principal clear that lands while this response is in flight
	 * moves the cache's epoch; the store then refuses to write, because the bytes in
	 * hand belong to the account that just left (review round 1, F-2a). Capturing it
	 * at store time instead would always match and close nothing.
	 */
	const imageEpoch = imageCache && imageAddress ? imageCache.currentEpoch() : 0;
	if (imageCache && imageAddress) {
		const cached = await imageCache.read(
			imageAddress.key,
			imageAddress.fingerprint,
		);
		if (cached) {
			return {
				response: {
					status: 200,
					kind: "bytes",
					mimeType: cached.mime,
					data: cached.bytes,
				},
				/*
				 * `answered: false`, and that is not a detail: `answered` is "fetch
				 * resolved" (`desktop-transport.ts`), and `backend-service.ts` feeds it
				 * straight into `recordTransportAnswer()`, which resets the probe-miss
				 * counter and stamps fresh transport evidence for 30 s. A hit contacted
				 * no daemon, so claiming it did would keep a DEAD daemon looking alive for
				 * as long as images keep being read, and none of this app's detach and
				 * re-discovery would ever fire (review round 1, F-1). The bytes are still
				 * a valid answer to the caller - they stand on the receipt the daemon once
				 * gave - but they are not evidence that anything is listening.
				 */
				answered: false,
			};
		}
	}

	let body: BodyInit | undefined;
	let contentType: string | undefined;
	if (
		request.op === "account.profile" ||
		request.op === "account.avatar.delete" ||
		request.op === "agent.export" ||
		request.op === "agent.avatar" ||
		request.op === "agent.avatar.delete" ||
		request.op === "sessions.attachment" ||
		request.op === "sessions.files.content" ||
		request.op === "subagents.attachment" ||
		request.op === "sessions.attachment.waveform" ||
		request.op === "sessions.supplementDocument" ||
		request.op === "library.content" ||
		request.op === "library.thumbnail" ||
		request.op === "library.waveform" ||
		request.op === "notification_sounds.audio" ||
		request.op === "team_bridge.attachment" ||
		request.op === "team_bridge.owner_audit.attachment" ||
		request.op === "team_bridge.avatar" ||
		request.op === "team_bridge.endpoint_avatar" ||
		request.op === "team_bridge.link_preview.artifact" ||
		request.op === "team_bridge.notification_avatar" ||
		request.op === "sessions.notification_avatar" ||
		request.op === "voice_profile.consent" ||
		request.op === "voice_profile.list" ||
		request.op === "voice_profile.delete" ||
		request.op === "stt.session.get" ||
		request.op === "stt.session.cancel"
	) {
		// A GET/DELETE carries no body; `fetch` rejects one on GET outright.
		body = undefined;
	} else if (
		request.op === "stt.session.create" ||
		request.op === "maps.staticmap"
	) {
		body = JSON.stringify(request.request ?? {});
		contentType = "application/json";
		if (request.op === "maps.staticmap" && !isStaticMapJsonWithinCap(body)) {
			// Never sent: refuse oversized JSON on this side of the socket.
			return {
				response: {
					status: 413,
					kind: "error",
					detail: "This map request is too large.",
				},
				answered: false,
			};
		}
	} else if (request.op === "stt.session.complete") {
		// Optional `chat_session_id` travels in the query string; no JSON body is contracted.
		body = undefined;
	} else if (request.op === "stt.session.chunk") {
		if (!bytes || bytes.byteLength === 0) {
			return {
				response: { status: 422, kind: "error", detail: "A file is required." },
				answered: false,
			};
		}
		const form = new FormData();
		form.append(
			"file",
			new Blob([bytes], { type: request.mimeType }),
			request.fileName,
		);
		form.append("chunk_index", String(request.chunkIndex));
		form.append("idempotency_key", request.idempotencyKey);
		if (request.chatSessionId) {
			form.append("chat_session_id", request.chatSessionId);
		}
		body = form;
	} else if (request.op === "voice_profile.update") {
		body = JSON.stringify(request.fields);
		contentType = "application/json";
	} else if (request.op === "voice_profile.create") {
		if (!bytes || bytes.byteLength === 0) {
			return {
				response: { status: 422, kind: "error", detail: "A file is required." },
				answered: false,
			};
		}
		const expectedBytes = request.parts.reduce(
			(sum, part) => sum + part.byteLength,
			0,
		);
		if (expectedBytes !== bytes.byteLength) {
			return {
				response: {
					status: 422,
					kind: "error",
					detail:
						"Voice profile audio slices do not match the uploaded payload.",
				},
				answered: false,
			};
		}
		const form = new FormData();
		let offset = 0;
		for (const part of request.parts) {
			const slice = bytes.subarray(offset, offset + part.byteLength);
			offset += part.byteLength;
			form.append(
				"files",
				new Blob([slice], { type: part.mimeType }),
				part.fileName,
			);
		}
		form.append("consent_accepted", "true");
		form.append("consent_version", request.consentVersion);
		if (request.label !== undefined) form.append("label", request.label);
		if (request.sensitivity !== undefined)
			form.append("sensitivity", request.sensitivity);
		if (request.isDefault !== undefined)
			form.append("is_default", request.isDefault ? "true" : "false");
		body = form;
	} else if (
		request.op === "voice_profile.add_sample" ||
		request.op === "voice_profile.test"
	) {
		if (!bytes || bytes.byteLength === 0) {
			return {
				response: { status: 422, kind: "error", detail: "A file is required." },
				answered: false,
			};
		}
		const form = new FormData();
		form.append(
			"file",
			new Blob([bytes], { type: request.mimeType }),
			request.fileName,
		);
		if (
			request.op === "voice_profile.test" &&
			request.sensitivity !== undefined
		) {
			form.append("sensitivity", request.sensitivity);
		}
		body = form;
	} else if (
		request.op === "team_bridge.attachment.upload" ||
		request.op === "account.avatar.put" ||
		request.op === "agent.avatar.put"
	) {
		/*
		 * Both are a raw image body with no filename or declared type: the receiver
		 * sniffs the magic bytes (core's avatar gate refuses by content, never by
		 * extension), so nothing the client claims can be trusted by mistake.
		 */
		if (!bytes || bytes.byteLength === 0) {
			return {
				response: {
					status: 422,
					kind: "error",
					detail: "An image is required.",
				},
				answered: false,
			};
		}
		body = new Blob([bytes]);
		contentType = "application/octet-stream";
	} else if (request.op === "account.profile.update") {
		body = JSON.stringify(request.fields);
		contentType = "application/json";
	} else if (request.op === "speech.create" || request.op === "speech.agent") {
		body = JSON.stringify(request.request);
		contentType = "application/json";
	} else if (request.op === "voice.speech") {
		if (bytes) {
			// Never sent: speech takes a source reference, not an upload.
			return {
				response: {
					status: 422,
					kind: "error",
					detail: "A voice speech request carries no file.",
				},
				answered: false,
			};
		}
		const { source } = request;
		body = JSON.stringify({
			session_id: request.sessionId,
			source:
				source.kind === "message"
					? { kind: "message", message_id: source.messageId }
					: source.kind === "gate"
						? { kind: "gate", request_id: source.requestId }
						: { kind: "phrase", key: source.key },
			segment: request.segment,
			...(request.provider ? { provider: request.provider } : {}),
		});
		contentType = "application/json";
	} else if (request.op === "voice.utterance") {
		// Exactly one of text | a recording, as the route itself requires; a recording
		// also takes no `text_origin` (the route refuses that pairing), and a pinned
		// provider means nothing without one.
		if ((bytes === null) === (request.text === undefined)) {
			return {
				response: {
					status: 422,
					kind: "error",
					detail: "A voice utterance carries text or a recording, not both.",
				},
				answered: false,
			};
		}
		if (bytes && request.textOrigin !== undefined) {
			return {
				response: {
					status: 422,
					kind: "error",
					detail: "A recording carries no text origin.",
				},
				answered: false,
			};
		}
		if (!bytes && request.provider !== undefined) {
			return {
				response: {
					status: 422,
					kind: "error",
					detail: "A provider applies to a recording only.",
				},
				answered: false,
			};
		}
		if (bytes) {
			// The route's own field names; it sniffs the audio, so the part's type and
			// filename are labels only.
			const form = new FormData();
			form.append("session_id", request.sessionId);
			form.append("request_id", request.requestId);
			if (request.provider) form.append("provider", request.provider);
			form.append(
				"file",
				new Blob([bytes], { type: "audio/wav" }),
				"utterance.wav",
			);
			body = form;
			// fetch sets the multipart boundary itself; forcing the header breaks it.
		} else {
			// `URLSearchParams` is the form encoding FastAPI's `Form(...)` reads; the
			// text door has no file part to carry.
			const form = new URLSearchParams();
			form.append("session_id", request.sessionId);
			form.append("request_id", request.requestId);
			form.append("text", request.text as string);
			if (request.textOrigin) form.append("text_origin", request.textOrigin);
			body = form;
		}
	} else {
		if (!bytes) {
			return {
				response: { status: 422, kind: "error", detail: "A file is required." },
				answered: false,
			};
		}
		const form = new FormData();
		const blob = new Blob([bytes], {
			type:
				request.op === "transcription.create" || request.op === "stt.transcribe"
					? request.mimeType
					: request.op === "notification_sounds.upload"
						? "application/octet-stream"
						: "application/zip",
		});
		form.append("file", blob, request.fileName);
		if (request.op === "notification_sounds.upload" && request.name) {
			form.append("name", request.name);
		}
		if (
			request.op === "transcription.create" ||
			request.op === "stt.transcribe"
		) {
			for (const [key, value] of Object.entries(request.fields)) {
				form.append(key, value);
			}
		}
		body = form;
		// fetch sets the multipart boundary itself; forcing the header breaks it.
	}

	let answered = false;
	try {
		const response = await fetch(new URL(target.path, backendUrl), {
			method: target.method,
			headers: {
				Accept: fileLane
					? "application/octet-stream, application/json"
					: request.op === "team_bridge.owner_audit.attachment"
						? "image/png, image/jpeg"
						: "application/json, audio/*, image/*, application/octet-stream",
				...(contentType ? { "Content-Type": contentType } : {}),
				// #3363 forwards the name only in file mode; it is display content,
				// never a filesystem path or a declared MIME/safety claim.
				...(request.op === "team_bridge.attachment.upload" &&
				request.mode === "file" &&
				request.fileName
					? { "X-Bridge-File-Name": encodeURIComponent(request.fileName) }
					: {}),
				/*
				 * The artifact route's account RECEIPT, as a header and only as a header
				 * (core's `ACCOUNT_RECEIPT_HEADER`). The preview endpoints take the account
				 * this session claims so core can refuse a mismatch; on this GET there is no
				 * body to carry it and a query string would put it in every log between here
				 * and the daemon, which is precisely what core's route refuses to do.
				 */
				...(request.op === "team_bridge.link_preview.artifact"
					? { "X-Link-Preview-Account": request.expectedAccountId }
					: {}),
				Authorization: `Bearer ${token}`,
			},
			body,
			// Private avatars are cached only as authority-scoped renderer blobs.
			// Neither Electron nor an intermediary may persist them across login.
			// A teammate's file is never kept by Electron's HTTP cache either.
			...(request.op === "team_bridge.owner_audit.attachment" ||
			fileLane ||
			request.op === "team_bridge.avatar" ||
			request.op === "team_bridge.endpoint_avatar" ||
			request.op === "team_bridge.notification_avatar" ||
			// A session banner's picture lives in main's own memory lease, keyed
			// by core's ETag; Electron's HTTP cache would only be a second copy.
			request.op === "sessions.notification_avatar"
				? { cache: "no-store" as const }
				: {}),
			redirect: "error",
			// Banner composites share one short ceiling: the post path gives up at
			// 250 ms anyway, and a late answer only warms the next banner.
			signal: AbortSignal.timeout(
				request.op === "team_bridge.notification_avatar" ||
					request.op === "sessions.notification_avatar"
					? 1500
					: request.op === "stt.session.chunk" ||
							request.op === "stt.session.complete"
						? STT_SESSION_LONG_TIMEOUT_MS
						: request.op === "maps.staticmap"
							? 20_000
							: 120000,
			),
		});
		answered = true;
		const responseType = response.headers.get("content-type") ?? "";
		if (request.op === "team_bridge.link_preview.artifact") {
			// The one byte op whose result main KEEPS ON DISK, so its ceiling is
			// enforced before anything is buffered (`artifact-reader.ts`).
			return {
				response: await readLinkPreviewArtifact(response),
				answered: true,
			};
		}
		if (request.op === "team_bridge.owner_audit.attachment") {
			return {
				response: await readOwnerAuditAttachment(response, request.mode),
				answered: true,
			};
		}
		if (request.op === "team_bridge.attachment" && request.mode === "file") {
			// Bounded and header-checked BEFORE anything is buffered (25 MiB lane).
			return {
				response: await readMemberFileAttachment(response),
				answered: true,
			};
		}
		if (request.op === "maps.staticmap") {
			// Static Maps is a paid PNG-only relay: never forward HTML/SVG/JSON as an
			// image, and never allocate an unbounded body before checking size.
			const mime = responseType.split(";")[0].trim().toLowerCase();
			const refuse = (status: number): DesktopMediaOutcome => ({
				response: {
					kind: "error",
					status,
					detail: "Static map request failed.",
				},
				answered: true,
			});
			if (!response.ok || mime !== "image/png" || !response.body) {
				await response.body?.cancel().catch(() => undefined);
				return refuse(
					!response.ok && response.status >= 400 ? response.status : 502,
				);
			}
			const contentLength = Number(response.headers.get("content-length"));
			if (
				Number.isFinite(contentLength) &&
				contentLength > MAPS_STATICMAP_MAX_RESPONSE_BYTES
			) {
				await response.body.cancel().catch(() => undefined);
				return refuse(502);
			}
			const reader = response.body.getReader();
			const chunks: Uint8Array[] = [];
			let length = 0;
			let aborted = false;
			try {
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					length += value.byteLength;
					if (length > MAPS_STATICMAP_MAX_RESPONSE_BYTES) {
						aborted = true;
						break;
					}
					chunks.push(value);
				}
			} catch {
				aborted = true;
			} finally {
				if (aborted) await reader.cancel().catch(() => undefined);
				reader.releaseLock();
			}
			if (aborted || length < PNG_SIGNATURE.length) return refuse(502);
			const data = new Uint8Array(length);
			let offset = 0;
			for (const chunk of chunks) {
				data.set(chunk, offset);
				offset += chunk.byteLength;
			}
			for (let i = 0; i < PNG_SIGNATURE.length; i++) {
				if (data[i] !== PNG_SIGNATURE[i]) return refuse(502);
			}
			return {
				response: {
					kind: "bytes",
					status: response.status,
					mimeType: "image/png",
					data,
				},
				answered: true,
			};
		}
		if (
			request.op === "team_bridge.avatar" ||
			request.op === "team_bridge.endpoint_avatar" ||
			request.op === "team_bridge.notification_avatar" ||
			request.op === "sessions.notification_avatar"
		) {
			// Both banner composites are core-rendered PNGs under the same 256 KiB
			// encode cap and the same `renderer_busy` refusal.
			const sessionBanner = request.op === "sessions.notification_avatar";
			const composite =
				request.op === "team_bridge.notification_avatar" || sessionBanner;
			const mime = responseType.split(";")[0].trim().toLowerCase();
			const refuse = (
				status: number,
				code?: "renderer_busy",
			): DesktopMediaOutcome => ({
				response: {
					kind: "error",
					status,
					detail: "The avatar could not be read.",
					...(code ? { code } : {}),
				},
				answered: true,
			});
			// Refusals (including an older runtime's 404) need no body. In
			// particular, never buffer an unbounded JSON/HTML error as an image.
			if (
				!response.ok ||
				!(composite
					? mime === "image/png"
					: TEAM_BRIDGE_ATTACHMENT_TYPES.has(mime)) ||
				!response.body
			) {
				/* The composite's transient refusal is a coded JSON envelope, not an
				 * image. Read ONLY that closed case, bounded like every other error
				 * body; the consumer branches on detail.code (core review M1), never
				 * on the status, which also means an unavailable local transport. */
				let busy = false;
				if (
					composite &&
					response.status === 503 &&
					response.body &&
					mime === "application/json"
				) {
					const reader = response.body.getReader();
					let body = "";
					try {
						for (;;) {
							const { done, value } = await reader.read();
							if (done) break;
							body += new TextDecoder().decode(value, { stream: true });
							if (body.length > 16 * 1024) break;
						}
						if (body.length <= 16 * 1024) {
							const envelope: unknown = JSON.parse(body);
							busy =
								typeof envelope === "object" &&
								envelope !== null &&
								"detail" in envelope &&
								typeof envelope.detail === "object" &&
								envelope.detail !== null &&
								"code" in envelope.detail &&
								envelope.detail.code === "renderer_busy";
						}
					} catch {
						// A malformed refusal keeps the generic bounded-image failure.
					} finally {
						await reader.cancel().catch(() => undefined);
					}
				} else {
					await response.body?.cancel();
				}
				return refuse(
					response.ok ? 502 : response.status,
					busy ? "renderer_busy" : undefined,
				);
			}
			const limit = composite ? 256 * 1024 : 1024 * 1024;
			const reader = response.body.getReader();
			const chunks: Uint8Array[] = [];
			let length = 0;
			// Content-Length alone cannot bound a chunked (or dishonest) peer.
			// Stop reading at the cap rather than allocate then inspect arrayBuffer.
			try {
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					length += value.byteLength;
					if (length > limit) {
						await reader.cancel();
						return refuse(502);
					}
					chunks.push(value);
				}
			} finally {
				reader.releaseLock();
			}
			if (!length) return refuse(502);
			const data = new Uint8Array(length);
			let offset = 0;
			for (const chunk of chunks) {
				data.set(chunk, offset);
				offset += chunk.byteLength;
			}
			return {
				response: {
					kind: "bytes",
					status: response.status,
					mimeType: mime,
					data,
					...(composite && response.headers.get("x-avatar-fallback") === "glyph"
						? { fallback: true as const }
						: {}),
					...(sessionBanner ? notificationEtag(response.headers) : {}),
				},
				answered: true,
			};
		}
		if (!response.ok) {
			// Error bodies from the backend already suppress reflected secrets;
			// still, only a short detail string is forwarded.
			let detail = "The media request failed.";
			let declaredCode: string | undefined;
			let declaredParams: Record<string, unknown> | undefined;
			let fence = false;
			if (responseType.includes("application/json")) {
				try {
					const parsedError = (await response.json()) as {
						detail?: unknown;
						message?: unknown;
						error?: unknown;
						code?: unknown;
						error_code?: unknown;
					};
					// The reload fence refuses media routes too; read it before the
					// generic arms below map a bare 503 to plane-closed.
					fence = isServeReloadFence(response.status, parsedError);
					const raw =
						parsedError.detail ?? parsedError.message ?? parsedError.error;
					if (typeof raw === "string") {
						detail = raw.slice(0, 512);
					} else if (typeof raw === "object" && raw !== null) {
						/*
						 * The core's i18n envelope `{code, params, text}` (RFC §2.6): the
						 * sentence is `text` (the newer contract, read before the older
						 * object shape's `message`) and the DECLARED code is carried so the
						 * renderer's media reader can treat it like any other declared
						 * code - the precedence `desktopResult` documents.
						 */
						const envelope = raw as {
							code?: unknown;
							error_code?: unknown;
							text?: unknown;
							message?: unknown;
							error?: unknown;
						};
						const sentence =
							typeof envelope.text === "string" && envelope.text.trim()
								? envelope.text
								: typeof envelope.message === "string" &&
										envelope.message.trim()
									? envelope.message
									: typeof envelope.error === "string" && envelope.error.trim()
										? envelope.error
										: null;
						if (sentence !== null) detail = sentence.slice(0, 512);
						if (typeof envelope.code === "string") {
							declaredCode = envelope.code;
						} else if (typeof envelope.error_code === "string") {
							declaredCode = envelope.error_code;
						}
						const params = (raw as { params?: unknown }).params;
						if (
							typeof params === "object" &&
							params !== null &&
							!Array.isArray(params)
						) {
							declaredParams = scalarParams(params as Record<string, unknown>);
						}
					}
					if (declaredCode === undefined) {
						if (typeof parsedError.code === "string") {
							declaredCode = parsedError.code;
						} else if (typeof parsedError.error_code === "string") {
							declaredCode = parsedError.error_code;
						}
					}
				} catch {
					// Keep the generic detail.
				}
			}
			if (fence)
				return {
					response: {
						status: 503,
						kind: "error",
						detail: DESKTOP_MACHINE_DETAIL.serverUpdating,
						code: DESKTOP_REFUSAL_CODE.serverUpdating,
					},
					answered: true,
					serverUpdating: true,
				};
			return {
				response: {
					status: response.status,
					kind: "error",
					detail,
					// A code the refusal DECLARED wins (its own category); otherwise only a
					// path the plane has to ADMIT makes the status a pairing fact:
					// `speech.create` and `agent.export` are outside `/v1/desktop/`, where a
					// 503 is that route's own failure and not this app's pairing.
					code:
						declaredCode !== undefined && isDesktopRefusalCode(declaredCode)
							? declaredCode
							: desktopRefusalCodeForStatus(target.path, response.status),
					// The voice routes' declared words, op-scoped, so the controller can
					// act on "the slot moved" rather than parse a sentence.
					...(request.op.startsWith("voice.") &&
					isVoiceRefusalCode(declaredCode)
						? { voiceCode: declaredCode }
						: {}),
					/*
					 * A notification-sound upload's refusal is about the FILE (`too_long`,
					 * `unsupported_format` with `params.format`, ...), and the settings
					 * row's copy and remedy switch on that code, never on `detail`. The
					 * pairing `code` above cannot carry it (that table is closed), so
					 * only the ops whose copy switches on it forward the daemon's own
					 * code and params. A peer file's content read is the other: its 504
					 * is either the owner offline or its transfer still running
					 * (`attachment_fetch_pending`), and only the first may be told
					 * "offline" (remote files parity, UX round 2, U2-1).
					 */
					...((request.op === "notification_sounds.upload" ||
						request.op === "sessions.files.content" ||
						request.op === "stt.transcribe" ||
						request.op === "transcription.create" ||
						request.op.startsWith("stt.session.") ||
						request.op.startsWith("voice_profile.")) &&
					declaredCode !== undefined
						? {
								refusal: {
									code: declaredCode.slice(0, 64),
									...(declaredParams ? { params: declaredParams } : {}),
								},
							}
						: {}),
				},
				answered: true,
			};
		}
		if (response.status === 204 && request.op === "stt.session.cancel") {
			return {
				response: {
					status: 204,
					kind: "json",
					body: null,
				},
				answered: true,
			};
		}
		if (responseType.includes("application/json")) {
			return {
				response: {
					status: response.status,
					kind: "json",
					body: await response.json(),
				},
				answered: true,
			};
		}
		if (
			(request.op === "team_bridge.attachment" ||
				request.op === "agent.avatar") &&
			!TEAM_BRIDGE_ATTACHMENT_TYPES.has(
				responseType.split(";")[0].trim().toLowerCase(),
			)
		) {
			// A member-gated picture route answering a non-picture is not one of
			// ours; refuse it before any byte reaches the renderer (see the set).
			// The agent avatar shares the set because core stores exactly PNG or
			// JPEG, so anything else (an SVG above all) is not a picture it wrote.
			return {
				response: {
					status: 502,
					kind: "error",
					detail: "The backend returned an unsupported image type.",
				},
				answered: true,
			};
		}
		const buffer = new Uint8Array(await response.arrayBuffer());
		if (
			buffer.byteLength > MAX_DOWNLOAD_BYTES ||
			(request.op === "team_bridge.attachment" &&
				buffer.byteLength > TEAM_BRIDGE_ATTACHMENT_MAX_BYTES)
		) {
			return {
				response: {
					status: 502,
					kind: "error",
					detail: "The backend returned too much data.",
				},
				// The daemon answered; what it sent was over this relay's ceiling.
				answered: true,
			};
		}
		/*
		 * THE STORE HAPPENS HERE, AFTER THE MIME AND SIZE RULES HAVE ALREADY PASSED,
		 * and only for a 200. Nothing else may enter the cache: a refusal body, a
		 * partial read and a non-picture are all decided above this line, so a cache
		 * entry can only ever describe bytes this relay already agreed to hand over.
		 *
		 * AWAITED, unlike the link-preview service's store. The cost is one atomic
		 * write of a bounded image on a MISS - paid once, where a fetch was already
		 * paid - and the benefit is that the second read of the image is guaranteed to
		 * hit rather than depending on whether an unawaited write has landed. A store
		 * that fails still answers with the bytes it holds.
		 */
		if (imageCache && imageAddress && response.status === 200) {
			await imageCache.store(
				imageAddress.key,
				// The NORMALISED header, which is the spelling the allowlist above
				// compared: `image/png; charset=binary` is kept as `image/png`.
				(responseType.split(";")[0] ?? "")
					.trim()
					.toLowerCase(),
				buffer,
				imageAddress.fingerprint,
				imageEpoch,
			);
		}
		return {
			response: {
				status: response.status,
				kind: "bytes",
				/*
				 * THIS OP REPORTS ONE SPELLING, hit or miss. A hit carries the index's
				 * normalised mime, so the miss normalises the header too - otherwise the
				 * same image is described as `image/png; charset=binary` uncached and
				 * `image/png` cached, which is an observable difference between two
				 * answers for one receipt. Every other op keeps the header verbatim
				 * (review round 1, NIT-2).
				 */
				mimeType:
					request.op === "team_bridge.attachment"
						? (responseType.split(";")[0] ?? "").trim().toLowerCase()
						: responseType || "application/octet-stream",
				data: buffer,
			},
			answered: true,
		};
	} catch {
		return {
			response: {
				status: 503,
				kind: "error",
				detail: DESKTOP_MACHINE_DETAIL.transportFailed,
				code: DESKTOP_REFUSAL_CODE.transportFailed,
			},
			/*
			 * Survives the catch for the same reason as its JSON twin, and with the same
			 * two cases: a body that failed to parse was already `answered: true`, and so
			 * is a failure during the body read. A timeout abort that never got a
			 * response throws out of `fetch` first and returns `false` (review round 2
			 * MINOR-1; review round 3 MINOR-1 found the second case).
			 */
			answered,
		};
	}
}

export async function requestDesktopMedia(
	input: unknown,
	bytes: Uint8Array<ArrayBuffer> | null,
	backendUrl: string,
	token: string | null,
	imageCache?: TeamBridgeImageCache | null,
): Promise<DesktopMediaResponse> {
	return (
		await requestDesktopMediaOutcome(
			input,
			bytes,
			backendUrl,
			token,
			imageCache,
		)
	).response;
}
