import {
	type TeamBridgeFilesState,
	splitBridgeFiles,
	transferredFiles,
} from "./use-team-bridge-files";
/**
 * Team Bridge image attachments: the composer strip and the message's images.
 *
 * TWO LANES, ONE RULE. Native `message.attachments[]` use main's image relay
 * and the refcounted `blob-url-cache`. The exact member file relay serves
 * `files[]`; supported formats are validated and rendered in row-local memory.
 * Nothing here reads the body. The Markdown `img` renderer stays alt-only so
 * a teammate's text can never make the reader's app fetch an address.
 *
 * Fail closed: only an absent/`bound` state is fetched (`attachmentView`).
 * Terminal descriptors share a generic unavailable card and make no request.
 * A member fetch may offer explicit retry for a transient relay error, never
 * for an authenticated refusal. Audit descriptors never enter this byte flow.
 *
 * Bytes are never logged. Filenames are visible text only (D9), and no DOM
 * attribute exposes the resource id or digest. Image alt text is positional.
 */

import {
	TeamBridgeApi,
	TeamBridgeAttachmentError,
} from "@shared/api/local-operator/team-bridge-api";
import { ImageLightbox } from "@shared/components/common/image-lightbox";
import { Spinner } from "@shared/components/common/spinner";
import { Button } from "@shared/components/ui/button";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import {
	blobAt,
	createBlobUrl,
	peek,
	publish,
	release,
	retain,
	revokeBlobUrl,
} from "@shared/lib/blob-url-cache";
import { wrapGroupIndex } from "@shared/lib/image-viewer-model";
import { cn } from "@shared/lib/utils";
import {
	AlertCircle,
	Clock,
	ImageIcon,
	ImageOff,
	ImagePlus,
	Paperclip,
	RotateCw,
	X,
} from "lucide-react";
import type { ClipboardEvent, DragEvent, FC, ReactNode } from "react";
import {
	useCallback,
	useContext,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import type {
	TeamBridgeAttachment,
	TeamBridgeMessage,
} from "../../../../shared/team-bridge-contract";
import { AttachmentFrame } from "../chat/components/message-item/attachment-frame";
import { downloadBlob } from "../chat/utils/image-actions";
import {
	bridgeGalleryKey,
	canAutoReadRaster,
	filePlaybackKind,
	filePreviewKind,
	fileView,
	isBridgeRaster,
	memberImageGallery,
	sameBridgeFile,
	toBridgeFileDescriptor,
	uniqueBridgeIds,
} from "./attachments/attachment-model";
import {
	BridgeAttachmentCanvasContext,
	bridgePreviewScope,
} from "./attachments/bridge-attachment-canvas-state";
import {
	BridgeAttachmentGroup,
	type BridgeImageSlot,
	FileNameLabel,
	type PreviewBridgeFile,
} from "./attachments/bridge-attachment-group";
import {
	BridgeFileImageSource,
	BridgeFileImageTile,
} from "./attachments/bridge-file-image";
import {
	BridgeFilePreviewFeedback,
	type BridgeFilePreviewState,
	BridgePreviewSave,
	type BridgeRasterRefusal,
	FILE_UNAVAILABLE,
	isBridgeRasterRefusal,
} from "./attachments/bridge-file-preview";
import { BridgeImageFilmstrip } from "./attachments/bridge-image-filmstrip";
import { BridgePlayableFile } from "./attachments/bridge-playable-file";
import {
	type InlineImageBox,
	InlineImageFailure,
	InlineImageTile,
} from "./attachments/inline-image-tile";
import type { ReadBridgeFile } from "./attachments/use-bridge-file-save";
import {
	type AttachmentFailure,
	attachmentView,
	imageFiles,
	imagePasteCancelsText,
	uploadPreview,
} from "./team-bridge-attachments-model";
import type {
	AttachmentChip,
	TeamBridgeAttachmentsState,
} from "./use-team-bridge-attachments";

/* ------------------------------------------------------------------------- */
/* Composer                                                                   */
/* ------------------------------------------------------------------------- */

const failureCopy = (reason: AttachmentFailure | undefined): string => {
	switch (reason) {
		case "unsupported":
			return t("ui.teamBridge.attachments.error_type");
		case "too_large":
			return t("ui.teamBridge.attachments.error_size");
		case "invalid":
			return t("ui.teamBridge.attachments.error_invalid");
		case "rate_limited":
			return t("ui.teamBridge.attachments.error_rate");
		case "limit":
			return t("ui.teamBridge.attachments.error_quota");
		case "expired":
			return t("ui.teamBridge.attachments.expired_staged");
		case "offline":
			return t("ui.teamBridge.attachments.error_offline");
		// Reuses the page gate's own signed-out sentence: same fact, same words.
		case "signed_out":
			return t("ui.teamBridge.plan.sign_in_reason");
		/*
		 * Its own sentence, because neither neighbour is true: "signed out" is a
		 * different fact and the quota line is a different failure. The key stays
		 * in the `attachments` namespace — that is where it renders — and says
		 * "changed" rather than "mismatch" because it describes a change over
		 * time, not a comparison (design round 1 D1, code review R3-01).
		 */
		case "account_mismatch":
			return t("ui.teamBridge.attachments.error_account_changed");
		default:
			return t("ui.teamBridge.attachments.error_upload");
	}
};

/**
 * One staged image. The chip is the picture itself at 64px, with its state
 * drawn over it; Remove is always available (a chip must never trap the
 * author), Retry only where bytes are still in memory to resend.
 */
export const TeamBridgeAttachmentChip: FC<{
	chip: AttachmentChip;
	index: number;
	count: number;
	onRemove: () => void;
	onRetry: () => void;
}> = ({ chip, index, count, onRemove, onRetry }) => {
	useI18nLocale();
	const label = t("ui.teamBridge.attachments.position", {
		index: String(index + 1),
		count: String(count),
	});
	const failed = chip.status === "error" || chip.status === "expired";
	const working = chip.status === "uploading" || chip.status === "preparing";
	const reason = chipStatusCopy(chip);
	const reasonId = useId();
	return (
		<li
			className="group/chip relative"
			data-attachment-chip={chip.status}
			/*
			 * Name and status are two nodes joined by `aria-describedby`, never a
			 * `${label}. ${reason}` string: a code-side join fixes English order
			 * and punctuation for every locale (zh-CN audit, att-r1).
			 */
			aria-label={label}
			aria-describedby={reason ? reasonId : undefined}
		>
			{reason && (
				<span id={reasonId} className="sr-only">
					{reason}
				</span>
			)}
			<div
				title={
					!chip.previewUrl && chip.status === "ready"
						? t("ui.teamBridge.attachments.preview_unavailable")
						: undefined
				}
				className={cn(
					"relative flex size-16 items-center justify-center overflow-hidden rounded-md border bg-sunken",
					failed ? "border-danger" : "border-hairline",
				)}
			>
				{chip.previewUrl ? (
					<img
						src={chip.previewUrl}
						alt=""
						className={cn(
							"size-full object-cover",
							working ? "opacity-70" : "opacity-100",
						)}
					/>
				) : failed ? (
					<ImageOff size={18} aria-hidden="true" className="text-ink-dim" />
				) : working ? null : (
					/*
					 * A restored descriptor with no bytes in this session is a GOOD
					 * attachment we just cannot draw: a neutral picture glyph, never
					 * the broken-image one a failure wears (design round 1, D1).
					 */
					<ImageIcon size={18} aria-hidden="true" className="text-ink-dim" />
				)}
				{working && (
					/* A solid disc so the spinner reads over any picture (D3). */
					<span className="absolute inset-0 flex items-center justify-center">
						<span className="flex size-7 items-center justify-center rounded-full bg-elevated shadow-sm">
							<Spinner
								size="sm"
								label={t("ui.teamBridge.attachments.uploading")}
							/>
						</span>
					</span>
				)}
				{failed && (
					<span
						aria-hidden="true"
						className="absolute inset-x-0 bottom-0 flex items-center justify-center bg-canvas/80 py-0.5 text-danger"
					>
						{chip.status === "expired" ? (
							<Clock size={12} />
						) : (
							<AlertCircle size={12} />
						)}
					</span>
				)}
			</div>
			<ChipAction
				position="top"
				label={t("ui.teamBridge.attachments.remove", { label })}
				onClick={onRemove}
			>
				<X size={12} aria-hidden="true" />
			</ChipAction>
			{/* No Retry for signed_out: it would 401 again until the user signs in
			    (review r7 M2), the same rule as the page's error view. */}
			{failed &&
				chip.prepared &&
				chip.reason !== "signed_out" &&
				chip.reason !== "account_mismatch" && (
					<ChipAction
						position="bottom"
						label={t("ui.teamBridge.attachments.retry", { label })}
						onClick={onRetry}
					>
						<RotateCw size={12} aria-hidden="true" />
					</ChipAction>
				)}
		</li>
	);
};

/*
 * The chip's corner controls: a 24px hit target (WCAG 2.5.8) around the 20px
 * disc the design asks for, so the look is unchanged and adjacent chips' X
 * buttons are no longer 4px apart at a 20px target (design round 1, D2).
 */
const ChipAction: FC<{
	position: "top" | "bottom";
	label: string;
	onClick: () => void;
	children: ReactNode;
}> = ({ position, label, onClick, children }) => (
	<button
		type="button"
		onClick={onClick}
		aria-label={label}
		title={label}
		className={cn(
			"group/action absolute -right-2 flex size-6 items-center justify-center rounded-full",
			position === "top" ? "-top-2" : "-bottom-2",
		)}
	>
		<span className="flex size-5 items-center justify-center rounded-full border border-control bg-elevated text-ink-muted group-hover/action:text-ink group-focus-visible/action:text-ink">
			{children}
		</span>
	</button>
);

/** What a chip says about itself, or null when it is simply ready. */
function chipStatusCopy(chip: AttachmentChip): string | null {
	if (chip.status === "expired")
		// Name the action that is really there: Retry exists only while this
		// session still holds the bytes (design round 1, D1).
		return chip.prepared
			? t("ui.teamBridge.attachments.expired_staged_retry")
			: t("ui.teamBridge.attachments.expired_staged");
	if (chip.status === "error") return failureCopy(chip.reason);
	if (chip.status === "uploading" || chip.status === "preparing")
		return t("ui.teamBridge.attachments.uploading");
	return null;
}

/**
 * The strip above the composer field, plus the one-line status under it (the
 * first failure's reason, or the capability notice). Renders nothing when
 * there is nothing to say, so a text-only composer is unchanged.
 */
export const TeamBridgeAttachmentStrip: FC<{
	state: TeamBridgeAttachmentsState;
}> = ({ state }) => {
	useI18nLocale();
	const failureIndex = state.chips.findIndex(
		(chip) => chip.status === "error" || chip.status === "expired",
	);
	const failure = failureIndex >= 0 ? state.chips[failureIndex] : null;
	const failures = state.chips.filter(
		(chip) => chip.status === "error" || chip.status === "expired",
	);
	const working = state.chips.some(
		(chip) => chip.status === "uploading" || chip.status === "preparing",
	);
	/*
	 * One line, most actionable first. A failure NAMES its chip ("Image 2 of 3:
	 * …") so the sentence is tied to the red-edged tile it describes (design
	 * round 1, D10); progress gets visible text, not only a spinner (D3).
	 */
	const notice =
		state.notice === "unsupported" || state.unsupported
			? t("ui.teamBridge.attachments.unsupported")
			: state.notice === "limit"
				? t("ui.teamBridge.attachments.limit", { max: state.max })
				: failure
					? (chipStatusCopy(failure) ?? "")
					: working
						? t("ui.teamBridge.attachments.uploading")
						: null;
	const tone: "danger" | "muted" =
		failure && !state.notice && !state.unsupported ? "danger" : "muted";
	if (state.chips.length === 0 && !notice) return null;
	return (
		/* `px-3.5` is the field's own inset, so chips and the note share the
		   text's left edge (design round 1, D9). */
		<div className="px-3.5 pt-3">
			{state.chips.length > 0 && (
				<ul
					aria-label={t("ui.teamBridge.attachments.strip")}
					className="flex flex-wrap gap-2.5"
				>
					{state.chips.map((chip, index) => (
						<TeamBridgeAttachmentChip
							key={chip.key}
							chip={chip}
							index={index}
							count={state.chips.length}
							onRemove={() => state.remove(chip.key)}
							onRetry={() => state.retry(chip.key)}
						/>
					))}
				</ul>
			)}
			{notice && (
				<p
					role={tone === "danger" ? "alert" : "status"}
					className={cn(
						"pt-1.5 text-[12px]",
						tone === "danger" ? "text-danger" : "text-ink-muted",
					)}
				>
					{failure && tone === "danger" && (
						/*
						 * Which chip(s) the sentence is about, as its own node (D10). One
						 * failure names its position; several say how many cannot be sent,
						 * then the first reason follows (D13). Two nodes, never a code-side
						 * string join, so each locale keeps its own word order.
						 */
						<span className="me-1.5 font-medium">
							{failures.length > 1
								? t("ui.teamBridge.attachments.failed_count", {
										count: failures.length,
									})
								: t("ui.teamBridge.attachments.position", {
										index: String(failureIndex + 1),
										count: String(state.chips.length),
									})}
						</span>
					)}
					{notice}
				</p>
			)}
		</div>
	);
};

/**
 * The picker button. Hidden - not disabled - when the hub has no attachment
 * capability: a control that can never work is noise (the paste path still
 * explains itself with the unsupported note).
 */
export const TeamBridgeAttachButton: FC<{
	state: TeamBridgeAttachmentsState;
	files?: TeamBridgeFilesState;
	disabled?: boolean;
}> = ({ state, files, disabled = false }) => {
	useI18nLocale();
	const input = useRef<HTMLInputElement>(null);
	if (!state.enabled && !files?.enabled) return null;
	const full = files?.enabled
		? state.count + files.chips.length >= 10
		: state.count >= state.max;
	return (
		<>
			<Button
				variant="ghost"
				size="icon"
				aria-label={t(
					files?.enabled
						? "ui.teamBridge.files.add"
						: "ui.teamBridge.attachments.add",
				)}
				title={
					full
						? t("ui.teamBridge.attachments.limit", { max: state.max })
						: t(
								files?.enabled
									? "ui.teamBridge.files.add"
									: "ui.teamBridge.attachments.add",
							)
				}
				disabled={disabled || full}
				onClick={() => input.current?.click()}
			>
				{files?.enabled ? (
					<Paperclip size={16} aria-hidden="true" />
				) : (
					<ImagePlus size={16} aria-hidden="true" />
				)}
			</Button>
			<input
				ref={input}
				type="file"
				// A hint for the OS picker only; the bytes are sniffed regardless.
				accept={
					files?.enabled
						? undefined
						: "image/png,image/jpeg,image/webp,image/gif,image/heic,image/heif"
				}
				multiple
				hidden
				tabIndex={-1}
				onChange={(event) => {
					const selected = Array.from(event.target.files ?? []);
					if (files)
						void splitBridgeFiles(selected).then((parts) => {
							state.add(parts.images);
							files.add(parts.generic);
						});
					else state.add(selected);
					// Reset so picking the same file twice still fires a change.
					event.target.value = "";
				}}
			/>
		</>
	);
};

/* ------------------------------------------------------------------------- */
/* Message                                                                    */
/* ------------------------------------------------------------------------- */

type FetchState =
	| { state: "loading" }
	| { state: "ready"; url: string }
	| { state: "failed" }
	| { state: "unavailable" };

/*
 * In-flight fetches by cache key, so N mounts of one picture (the timeline
 * and the thread pane both show a root) make one request - the same
 * discipline as `use-attachment-url.ts`, keyed here by
 * tenant/conversation/message/attachment because a bridge id is only
 * meaningful inside its conversation's member gate.
 */
const inflight = new Map<
	string,
	{ promise: Promise<"ready" | "failed" | "unavailable">; holders: number }
>();

function fetchInto(
	key: string,
	input: Parameters<typeof TeamBridgeApi.attachmentBytes>[0],
): Promise<"ready" | "failed" | "unavailable"> {
	const existing = inflight.get(key);
	if (existing) {
		existing.holders += 1;
		return existing.promise;
	}
	const record: {
		holders: number;
		promise: Promise<"ready" | "failed" | "unavailable">;
	} = { holders: 1, promise: Promise.resolve("unavailable") };
	record.promise = (async () => {
		try {
			const { data, mimeType } = await TeamBridgeApi.attachmentBytes(input);
			const url = createBlobUrl(data as BlobPart, mimeType);
			if (record.holders <= 0) {
				revokeBlobUrl(url);
				return "unavailable";
			}
			publish(key, url);
			return "ready";
		} catch (error) {
			// A refusal is not a transient failure. Never turn a 401/403/404
			// into a retry action or switch to another authority's route.
			return error instanceof TeamBridgeAttachmentError &&
				(error.status === null ||
					error.status >= 500 ||
					error.status === 408 ||
					error.status === 429)
				? "failed"
				: "unavailable";
		} finally {
			inflight.delete(key);
		}
	})();
	inflight.set(key, record);
	return record.promise;
}

function useBridgeAttachmentUrl(
	key: string,
	input: Parameters<typeof TeamBridgeApi.attachmentBytes>[0],
	enabled: boolean,
	attempt: number,
): FetchState {
	// `peek` is render-safe (the cache's rule 1); the effect owns every retain.
	const [state, setState] = useState<FetchState>(() => {
		const warm = enabled ? peek(key) : null;
		return warm ? { state: "ready", url: warm } : { state: "loading" };
	});
	// biome-ignore lint/correctness/useExhaustiveDependencies: `input` is derived from `key`; `attempt` is the retry event.
	useEffect(() => {
		if (!enabled) return;
		let live = true;
		const held = retain(key);
		if (held) {
			setState({ state: "ready", url: held });
			return () => {
				live = false;
				release(key);
			};
		}
		setState({ state: "loading" });
		let joined = true;
		void fetchInto(key, input).then((ok) => {
			joined = false;
			if (!live) return;
			const url = ok === "ready" ? retain(key) : null;
			setState(
				url
					? { state: "ready", url }
					: { state: ok === "failed" ? "failed" : "unavailable" },
			);
		});
		return () => {
			live = false;
			if (joined) {
				const record = inflight.get(key);
				if (record) record.holders -= 1;
			}
			release(key);
		};
	}, [key, enabled, attempt]);
	return state;
}

/*
 * DELETED AND WITHHELD LOOK THE SAME ON PURPOSE (design round 1, D7): the
 * reader is told the picture is not available to them, never why - "withheld"
 * vs "deleted" would tell a member what an agent's screening or another
 * member's account did. Structured cards also withhold retention reasons.
 * The box is the tile's own slot, so a retry that succeeds does not move the
 * message below it (D4). The look is the shared inline failure tile.
 */
const Placeholder: FC<{
	kind: "expired" | "unavailable" | "failed";
	label: string;
	box: InlineImageBox;
	onRetry?: () => void;
}> = ({ kind, label, box, onRetry }) => (
	<InlineImageFailure
		kind={kind}
		label={label}
		box={box}
		copy={
			kind === "expired"
				? t("ui.teamBridge.attachments.expired")
				: t("ui.teamBridge.attachments.unavailable")
		}
		onRetry={onRetry}
		retryLabel={t("ui.teamBridge.attachments.retry_load")}
		attributes={{ "data-attachment-placeholder": kind }}
	/>
);

/*
 * SAVING A PICTURE THE READER CAN ALREADY SEE. The tile holds this session's
 * blob URL for bytes the member relay already authorised and delivered; the
 * save writes those same bytes through the platform's save dialog
 * (`downloadBlob`), so no new byte route, authority or path exists. Owner
 * audit tiles do not get this (no download from the audit, #1634).
 * The image contract carries no file name, so the dialog proposes a generic
 * one with the extension the mime implies. The caller offers Save only while
 * `blobAt` still has the bytes, so the control never silently does nothing
 * (agent review round 1, nit 1).
 */
function saveBridgeImage(blob: Blob, mime: string, index: number) {
	const extension = mime === "image/jpeg" ? "jpg" : "png";
	downloadBlob(blob, `image-${index + 1}.${extension}`);
}

const MessageImage: FC<{
	message: TeamBridgeMessage;
	tenantId: string | null;
	accountId?: string;
	attachment: TeamBridgeAttachment;
	index: number;
	count: number;
	slot: BridgeImageSlot;
	onOpen: (button: HTMLButtonElement) => void;
	register: (id: string, source: FetchState | undefined) => void;
}> = ({
	message,
	tenantId,
	accountId,
	attachment,
	index,
	count,
	slot,
	onOpen,
	register,
}) => {
	const button = useRef<HTMLButtonElement>(null);
	const view =
		!tenantId || !accountId || !message.conversation_id || !message.id
			? "unavailable"
			: attachmentView(attachment);
	const [attempt, setAttempt] = useState(0);
	// Member and owner-audit resources never share an authority/cache key.
	const key = JSON.stringify([
		"team-bridge-member",
		accountId,
		tenantId,
		message.conversation_id,
		message.id,
		attachment.id,
	]);
	const source = useBridgeAttachmentUrl(
		key,
		{
			tenantId: tenantId ?? "",
			conversationId: message.conversation_id,
			messageId: message.id,
			attachmentId: attachment.id,
			// The receipt, not a lookup: the account this tile was rendered under.
			expectedAccountId: accountId ?? "",
		},
		view === "fetch" && Boolean(accountId),
		attempt,
	);
	const label = t("ui.teamBridge.attachments.position", {
		index: String(index + 1),
		count: String(count),
	});
	const url = source.state === "ready" ? source.url : null;
	useLayoutEffect(() => {
		register(attachment.id, source);
		return () => register(attachment.id, undefined);
	}, [attachment.id, register, source]);
	const saveBlob = url ? blobAt(url) : null;
	if (view !== "fetch" || source.state === "unavailable")
		return <Placeholder kind="unavailable" label={label} box={slot.box} />;
	if (source.state === "failed")
		return (
			<Placeholder
				kind="failed"
				label={label}
				box={slot.box}
				onRetry={() => setAttempt((value) => value + 1)}
			/>
		);
	return (
		<InlineImageTile
			url={url}
			box={slot.box}
			fit={slot.fit}
			overflow={slot.overflow}
			separateOverflow={slot.separateOverflow}
			label={label}
			openLabel={t("ui.teamBridge.attachments.open", {
				index: String(index + 1),
				count: String(count),
			})}
			buttonRef={button}
			onOpen={() => {
				if (button.current) onOpen(button.current);
			}}
			onDownload={
				saveBlob
					? () => saveBridgeImage(saveBlob, attachment.mime, index)
					: undefined
			}
		/>
	);
};

/**
 * A message's structured attachments. Timeline and thread share the exact
 * captured member route; galleries belong to one message, and text goes to
 * the page's single scoped Canvas. Neither opens just by rendering a card.
 */
type MemberAttachmentProps = {
	message: TeamBridgeMessage;
	/* `null` = the caller does not know the organization: nothing is fetched. */
	tenantId: string | null;
	/* The captured owner this subtree was rendered under; the byte route needs it. */
	accountId?: string;
	density?: "regular" | "compact";
};

export function TeamBridgeMessageAttachments(props: MemberAttachmentProps) {
	// The same attachment id can exist in a different message/account scope.
	// Reset the gallery, native URL registrations, and Save phases before that
	// binding can paint, even if a caller reuses this row component in place.
	const { accountId, tenantId, message } = props;
	return (
		<ScopedMemberAttachments
			key={JSON.stringify([
				accountId,
				tenantId,
				message.conversation_id,
				message.id,
			])}
			{...props}
		/>
	);
}

type MemberFileRows = {
	wire: TeamBridgeMessage["files"];
	rows: { file: ReturnType<typeof toBridgeFileDescriptor>; binding: string }[];
	revision: number;
};

function reconcileMemberFiles(
	wire: MemberFileRows["wire"],
	previous?: MemberFileRows,
): MemberFileRows {
	const byId = new Map(previous?.rows.map((row) => [row.file.id, row]));
	let revision = previous?.revision ?? 0;
	const rows = uniqueBridgeIds(wire ?? []).map((descriptor) => {
		const file = toBridgeFileDescriptor(descriptor);
		const before = byId.get(file.id);
		return before && sameBridgeFile(before.file, file)
			? before
			: { file, binding: `file-binding:${++revision}` };
	});
	return { wire, rows, revision };
}

/** Keep equal poll descriptors, but fence edits in the render that sees them.
 * The revision is local to this already scoped row; filenames never leave
 * the private comparison or become identities in React's diagnostics. */
function useMemberFileRows(wire: MemberFileRows["wire"]) {
	const [state, setState] = useState(() => reconcileMemberFiles(wire));
	if (state.wire === wire) return state.rows;
	const next = reconcileMemberFiles(wire, state);
	setState(next);
	return next.rows;
}

const ScopedMemberAttachments: FC<MemberAttachmentProps> = ({
	message,
	tenantId,
	density = "regular",
	accountId,
}) => {
	useI18nLocale();
	const attachments = useMemo(
		() => uniqueBridgeIds(message.attachments ?? []),
		[message.attachments],
	);
	const { conversation_id: conversationId, id: messageId } = message;
	const scope = messageId
		? bridgePreviewScope(accountId, tenantId, conversationId)
		: null;
	const compact = density === "compact";
	const fileRows = useMemberFileRows(message.files);
	const files = useMemo(() => fileRows.map(({ file }) => file), [fileRows]);
	// All member actions use the same bound byte route. Never substitute an
	// ambient viewer or dispatch a stale descriptor just because it was painted.
	const readFile = useMemo<ReadBridgeFile | undefined>(() => {
		if (!tenantId || !accountId || !conversationId || !messageId)
			return undefined;
		return async (file) => {
			if (!file.id || fileView(file) !== "available")
				throw new TeamBridgeAttachmentError(404);
			const bytes = await TeamBridgeApi.fileBytes({
				tenantId,
				conversationId,
				messageId,
				attachmentId: file.id,
				expectedAccountId: accountId,
			});
			if (fileView(file) !== "available")
				throw new TeamBridgeAttachmentError(404);
			return bytes;
		};
	}, [tenantId, accountId, conversationId, messageId]);
	const canvas = useContext(BridgeAttachmentCanvasContext);
	// The root may also appear in an open thread. The exact invoking row (not
	// whichever instance looks it up first) owns the scoped text selection.
	const owner = useId();
	const discardText = canvas?.discard;
	const selectedText = canvas?.selection;
	useLayoutEffect(() => () => discardText?.(owner), [discardText, owner]);
	useLayoutEffect(() => {
		if (!selectedText || selectedText.owner !== owner) return;
		const current = files[selectedText.index];
		const before = selectedText.file;
		if (
			selectedText.scope !== scope ||
			!current ||
			current.id !== before.id ||
			filePreviewKind(current) !== selectedText.kind ||
			current.expiresAt !== before.expiresAt ||
			current.size !== before.size ||
			current.displayName !== before.displayName
		)
			discardText?.(owner);
	}, [selectedText, owner, files, scope, discardText]);

	const [open, setOpen] = useState<string | null>(null);
	const [nativeSources, setNativeSources] = useState(
		() => new Map<string, FetchState>(),
	);
	const [fileSources, setFileSources] = useState(
		() => new Map<string, BridgeFilePreviewState>(),
	);
	const [admission, setAdmission] = useState(
		() => new Map<string, "visible" | BridgeRasterRefusal>(),
	);
	const liveBindings = useRef<ReadonlySet<string> | null>(null);
	useLayoutEffect(() => {
		const current = new Set(fileRows.map(({ binding }) => binding));
		liveBindings.current = current;
		setAdmission((previous) => {
			const kept = new Map(
				[...previous].filter(([binding]) => current.has(binding)),
			);
			return kept.size === previous.size ? previous : kept;
		});
		return () => {
			liveBindings.current = null;
		};
	}, [fileRows]);
	const admit = useCallback((binding: string) => {
		setAdmission((previous) =>
			previous.has(binding)
				? previous
				: new Map(previous).set(binding, "visible"),
		);
	}, []);
	const refuse = useCallback((binding: string, reason = FILE_UNAVAILABLE) => {
		// A terminal receipt outlives an overflow source: closing the viewer
		// must not restore Save or commission a refused binding again.
		setAdmission((previous) => new Map(previous).set(binding, reason));
	}, []);
	const viewFor = (binding: string): BridgeFilePreviewState | undefined => {
		const status = admission.get(binding);
		return status && status !== "visible" ? status : fileSources.get(binding);
	};
	const publishFile = useCallback(
		(binding: string, view?: BridgeFilePreviewState) => {
			if (view && isBridgeRasterRefusal(view)) refuse(binding, view);
			setFileSources((previous) => {
				if (previous.get(binding) === view) return previous;
				const next = new Map(previous);
				if (view) next.set(binding, view);
				else next.delete(binding);
				return next;
			});
		},
		[refuse],
	);
	const restore = useRef<HTMLElement | null>(null);
	const slideNameId = useId();
	const gallery = readFile ? memberImageGallery(attachments, files) : [];
	// A slide selection is for the binding that was on screen, not a later
	// descriptor at the same position (or even one with the same wire ID).
	const gallerySelection = (image: (typeof gallery)[number]) =>
		image.source === "file" ? fileRows[image.index].binding : image.key;
	const stills = gallery.flatMap((image, position) =>
		image.source === "file"
			? [{ image, position, binding: gallerySelection(image) }]
			: [],
	);
	const inlineIndices = new Set(stills.map(({ image }) => image.index));
	const count = gallery.length;
	const activeIndex = gallery.findIndex(
		(image) => gallerySelection(image) === open,
	);
	const active = gallery[activeIndex];
	// If the descriptor vanishes or is revoked, unmount the active source and
	// forget the selection instead of resurrecting it on a later refetch.
	useLayoutEffect(() => {
		if (open !== null && !active) setOpen(null);
	}, [open, active]);
	const rasterRequest =
		active?.source === "file" && readFile
			? { file: active.file, index: active.index, kind: active.kind, readFile }
			: null;
	const activeBinding =
		active?.source === "file" ? fileRows[active.index].binding : null;
	const refuseActiveSave = activeBinding
		? () => {
				// The reply can arrive after navigation. Only the committed row
				// and the binding that initiated this Save may retire the source.
				if (liveBindings.current?.has(activeBinding)) refuse(activeBinding);
			}
		: undefined;
	const raster = (activeBinding && viewFor(activeBinding)) || {
		status: "opening" as const,
	};
	const native =
		active?.source === "attachment" ? nativeSources.get(active.id) : undefined;
	const src =
		raster.status === "image"
			? raster.url
			: native?.state === "ready"
				? native.url
				: undefined;
	const register = useCallback((id: string, source: FetchState | undefined) => {
		setNativeSources((previous) => {
			if (previous.get(id) === source) return previous;
			const next = new Map(previous);
			if (source) next.set(id, source);
			else next.delete(id);
			return next;
		});
	}, []);
	const openImage = (key: string, button: HTMLButtonElement) => {
		const image = gallery.find((image) => image.key === key);
		if (
			!image ||
			(image.source === "file" && filePreviewKind(image.file) !== image.kind)
		)
			return;
		restore.current = button;
		setOpen(gallerySelection(image));
	};
	const previewFile: PreviewBridgeFile = (file, index, kind, button) => {
		if (
			!readFile ||
			!scope ||
			isBridgeRaster(kind) ||
			filePreviewKind(file) !== kind
		)
			return;
		if (canvas?.scope === scope)
			canvas.show({
				file,
				index,
				kind,
				readFile,
				scope,
				owner,
				trigger: button,
			});
	};
	const walk = (step: number) =>
		setOpen((previous) => {
			const index = gallery.findIndex(
				(image) => gallerySelection(image) === previous,
			);
			return index < 0
				? null
				: gallerySelection(gallery[wrapGroupIndex(index, count, step)]);
		});
	// Preserve any count-only entries without counting a repeated wire ID twice.
	const fileCount =
		files.length +
		Math.max(0, (message.file_count ?? 0) - (message.files?.length ?? 0));
	if (attachments.length === 0 && fileCount === 0) return null;
	const label = active
		? t("ui.teamBridge.attachments.position", {
				index: String(activeIndex + 1),
				count: String(count),
			})
		: "";
	return (
		<>
			{readFile &&
				stills.map(({ image, binding }) => {
					const state = admission.get(binding);
					if (state && state !== "visible") return null;
					const automatic =
						state === "visible" && canAutoReadRaster(image.file);
					// Keep inline reads alive for this row, but release an overflow or
					// out-of-budget file as soon as its explicit selection ends.
					if (!automatic && image.key !== active?.key) return null;
					return (
						<BridgeFileImageSource
							key={binding}
							image={image}
							binding={binding}
							readFile={readFile}
							automatic={automatic}
							publish={publishFile}
						/>
					);
				})}
			<BridgeAttachmentGroup
				attachments={attachments}
				compact={compact}
				files={files}
				fileCount={fileCount}
				openOverflow={readFile ? openImage : undefined}
				readFile={readFile}
				pdfCover={
					scope && readFile
						? { activation: "visible", scopeKey: scope }
						: undefined
				}
				getFilePreview={
					readFile && canvas?.scope === scope
						? (kind) => (!isBridgeRaster(kind) ? previewFile : undefined)
						: undefined
				}
				inlineFileImages={
					readFile
						? stills.map(({ image, position, binding }) => ({
								key: image.key,
								render: (slot) => (
									<BridgeFileImageTile
										key={binding}
										image={image}
										binding={binding}
										position={position}
										count={count}
										slot={slot}
										readFile={readFile}
										view={viewFor(binding)}
										admit={admit}
										refuse={refuse}
										onOpen={openImage}
									/>
								),
							}))
						: undefined
				}
				renderFile={(file, index, count) => {
					if (!readFile) return undefined;
					if (inlineIndices.has(index)) return null;
					const mime = filePlaybackKind(file);
					return mime ? (
						<BridgePlayableFile
							key={fileRows[index].binding}
							file={file}
							index={index}
							count={count}
							mime={mime}
							readFile={readFile}
							compact={compact}
						/>
					) : undefined;
				}}
				renderPreview={(attachment, index, slot) => {
					const key = bridgeGalleryKey("attachment", attachment.id);
					const position = gallery.findIndex((row) => row.key === key);
					return (
						<MessageImage
							message={message}
							tenantId={tenantId}
							accountId={accountId}
							attachment={attachment}
							index={position < 0 ? index : position}
							count={position < 0 ? attachments.length : count}
							slot={slot}
							register={register}
							onOpen={(button) => openImage(key, button)}
						/>
					);
				}}
			/>
			<ImageLightbox
				src={src}
				pending={
					active?.source === "attachment" &&
					(!native || native.state === "loading")
				}
				label={label}
				open={Boolean(active)}
				onOpenChange={(next) => {
					if (!next) setOpen(null);
				}}
				restoreFocusTo={restore}
				slideControls={
					rasterRequest && (
						<div className="flex min-w-0 items-center gap-2 rounded-md bg-elevated px-2 py-1 text-body-sm">
							<FileNameLabel
								id={slideNameId}
								label={rasterRequest.file.displayName ?? ""}
								available
							/>
							{raster.status === "image" && (
								<BridgePreviewSave
									key={activeBinding}
									request={rasterRequest}
									describedBy={slideNameId}
									onBindingRefused={refuseActiveSave}
								/>
							)}
						</div>
					)
				}
				fallback={
					rasterRequest ? (
						// Unlike the Canvas, the lightbox reserves space but paints no
						// ground for feedback. Keep its copy and actions off the scrim.
						<AttachmentFrame
							key={activeBinding}
							data-bridge-gallery-feedback=""
							className="min-h-40 w-60"
						>
							<BridgeFilePreviewFeedback
								state={raster}
								// A viewer decode failure can fall back after admission; in
								// that case the top lane already owns this slide's Save.
								request={raster.status === "image" ? undefined : rasterRequest}
								saveDescription={slideNameId}
								onSaveBindingRefused={refuseActiveSave}
							/>
						</AttachmentFrame>
					) : (
						<Placeholder
							kind="unavailable"
							label={label}
							box={{ width: 240, height: 160 }}
						/>
					)
				}
				group={
					count > 1 && active
						? {
								index: activeIndex,
								count,
								onPrev: () => walk(-1),
								onNext: () => walk(1),
								filmstrip: (
									<BridgeImageFilmstrip
										images={gallery}
										index={activeIndex}
										onSelect={(key) => {
											const next = gallery.find((entry) => entry.key === key);
											if (next) setOpen(gallerySelection(next));
										}}
										sourceFor={(entry) => {
											// The strip never commissions a read; it borrows a source
											// from the visible tile or the one explicitly open slide.
											if (entry.source === "file") {
												const source = viewFor(gallerySelection(entry));
												return source?.status === "image"
													? source.url
													: undefined;
											}
											const source = nativeSources.get(entry.id);
											return source?.state === "ready" ? source.url : undefined;
										}}
									/>
								),
							}
						: undefined
				}
			/>
		</>
	);
};

/**
 * A scheduled message's images. A reserved image is not bound to a message,
 * so there is no byte route for it: the tile shows this session's own
 * in-memory original when it still has one, otherwise a sized descriptor
 * tile (the manager's v1 rule). Never a fetch.
 */
export const TeamBridgeScheduledAttachments: FC<{
	attachments: readonly TeamBridgeAttachment[];
	accountId: string | undefined;
}> = ({ attachments, accountId }) => {
	useI18nLocale();
	const listId = useId();
	const [urls, setUrls] = useState<Record<string, string>>({});
	const ids = attachments.map((row) => row.id).join(",");
	// biome-ignore lint/correctness/useExhaustiveDependencies: the id list is the identity.
	useEffect(() => {
		const made: Record<string, string> = {};
		for (const row of attachments) {
			const blob = uploadPreview(accountId, row.id);
			if (blob) made[row.id] = createBlobUrl(blob, blob.type);
		}
		setUrls(made);
		return () => {
			for (const url of Object.values(made)) revokeBlobUrl(url);
		};
	}, [ids, accountId]);
	if (attachments.length === 0) return null;
	const count = attachments.length;
	return (
		<>
			<ul
				aria-label={t("ui.teamBridge.attachments.in_message", { count })}
				className="mt-1.5 flex flex-wrap gap-2"
			>
				{attachments.map((row, index) => {
					const label = t("ui.teamBridge.attachments.position", {
						index: String(index + 1),
						count: String(count),
					});
					const url = urls[row.id];
					return (
						<li key={row.id}>
							<AttachmentFrame
								className="size-16"
								role="img"
								aria-label={label}
								aria-describedby={url ? undefined : `${listId}-none`}
								title={
									url
										? undefined
										: t("ui.teamBridge.attachments.preview_unavailable")
								}
								data-attachment-scheduled={url ? "preview" : "descriptor"}
							>
								{url ? (
									<img src={url} alt="" className="size-full object-cover" />
								) : (
									/* Attached and reserved, just not drawable here: a neutral
								   picture glyph, never the broken one (design round 1, D6). */
									<ImageIcon
										size={16}
										aria-hidden="true"
										className="text-ink-dim"
									/>
								)}
							</AttachmentFrame>
						</li>
					);
				})}
			</ul>
			{/* One shared description for every tile that cannot be drawn (D6);
		    `hidden` still resolves through aria-describedby, and keeps the
		    list's item count honest. */}
			<span hidden id={`${listId}-none`}>
				{t("ui.teamBridge.attachments.preview_unavailable")}
			</span>
		</>
	);
};

/**
 * Paste and drop on the composer box. Only IMAGE files are taken; text in the
 * same paste flows into the field untouched, UNLESS that text is nothing but
 * the pasted files' names - the `text/plain` a Finder file copy carries, which
 * used to be typed into the reply beside its chip (issue #1573,
 * `pastedTextIsOnlyFileNames`). A paste of images on a hub without the
 * capability falls through to the hook's "unsupported" note.
 */
export function attachmentPasteHandlers(
	state: TeamBridgeAttachmentsState,
	generic?: TeamBridgeFilesState,
) {
	const add = (data: DataTransfer) => {
		if (generic)
			void splitBridgeFiles(transferredFiles(data)).then((parts) => {
				state.add(parts.images);
				generic.add(parts.generic);
			});
		else state.add(imageFiles(data));
	};
	return {
		onPaste: (event: ClipboardEvent<HTMLElement>) => {
			const files = generic
				? transferredFiles(event.clipboardData)
				: imageFiles(event.clipboardData);
			if (files.length === 0) return;
			if (imagePasteCancelsText(event.clipboardData)) event.preventDefault();
			add(event.clipboardData);
		},
		onDragOver: (event: DragEvent<HTMLElement>) => {
			if (Array.from(event.dataTransfer.types).includes("Files"))
				event.preventDefault();
		},
		onDrop: (event: DragEvent<HTMLElement>) => {
			const files = generic
				? transferredFiles(event.dataTransfer)
				: imageFiles(event.dataTransfer);
			if (files.length === 0) return;
			event.preventDefault();
			add(event.dataTransfer);
		},
	};
}
