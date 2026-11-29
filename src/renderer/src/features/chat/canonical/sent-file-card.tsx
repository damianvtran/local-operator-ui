/**
 * A file the user SENT, drawn in their own turn (attachment contract v1 §5).
 *
 * Deliberately not the composer's chip. The composer's card is a pending object -
 * it is dismissible, it sits on a sunken ground, and its row says so - while this
 * one is a historical fact: a flat row, no control over it, and a path line that
 * says where the file came from. A reader must never have to work out which of
 * the two they are looking at.
 *
 * EXISTENCE IS A CLAIM THIS SURFACE ONLY MAKES WHEN IT CAN (contract §5). A path
 * is probed on this machine; a missing one is stated with a recovery line that
 * names the saved copy and a next step a person can take now, so the row is never
 * a dead chip (design round 1, D2). A remote conversation's rows make NO claim,
 * and neither does a conversation whose placement the catalogue has not stated
 * yet: "(not remote)" is not "local" (agent review round 1, n3).
 *
 * THE PATH IS COPYABLE IN FULL even though the line is middle-truncated. When
 * the origin is gone and a retained copy can be materialised, the inline control
 * and the actions menu resolve the SAME real-named scratchpad file, never the
 * internal digest.bin store path.
 */

import type { TranscriptDocument } from "@features/chat/canonical/transcript-reducer";
import {
	AttachmentKindIcon,
	attachmentMetaLine,
} from "@features/chat/components/attachment-file-card";
import { useFileBlobUrl } from "@shared/hooks/use-file-blob-url";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { Check, Copy } from "lucide-react";
import type { FC } from "react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { isHeifPath } from "../../../../../shared/heif-preview";
import { type CanvasPane, useCanvasPane } from "../utils/canvas-pane";
import { mimeTypeForPath } from "../utils/file-kind";
import { FileActionsMenu, useFileTargets } from "./supplement-file-actions";
import { materialiseUserAttachment } from "./use-user-attachments";

/**
 * Shorten a path in the MIDDLE, keeping both ends readable.
 *
 * The head names the volume/user root and the tail names the file, and the two
 * are what a person checks a path against; the middle is the part they scroll
 * past. CSS cannot middle-truncate, so this is a character budget rather than a
 * measurement. The FULL value is carried by the copy control beside it - the
 * visible span's own text is the shortened string, so selecting it is not a
 * promise this component can keep (design round 1, D1).
 */
export function middleTruncate(path: string, max = 56): string {
	if (path.length <= max) return path;
	const keep = Math.floor((max - 1) / 2);
	return `${path.slice(0, keep)}…${path.slice(-keep)}`;
}

/**
 * The copy control for one path line, and its polite confirmation.
 *
 * Shared by the two rows that can own one - the origin path while it exists, and
 * the saved copy while the origin does not - so the affordance's size, focus
 * ring and feedback cannot drift between the two states.
 */
/**
 * The copy control's footprint (`p-0.5` around a `size-3.5` icon), held
 * while a verdict is pending (QA R6 Q3) so the path does not re-truncate when
 * the control appears. Nothing to focus, nothing announced.
 */
const CopyControlSpace: FC = () => (
	<span aria-hidden="true" className={cn("size-4.5 shrink-0")} />
);

const PathCopyControl: FC<{
	label: string;
	copied: boolean;
	onCopy: () => void;
}> = ({ label, copied, onCopy }) => (
	<>
		<button
			type="button"
			onClick={onCopy}
			aria-label={label}
			title={label}
			className={cn(
				"shrink-0 rounded-sm p-0.5 text-ink-dim hover:text-ink",
				"focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1",
			)}
		>
			{copied ? (
				<Check aria-hidden="true" className={cn("size-3.5")} />
			) : (
				<Copy aria-hidden="true" className={cn("size-3.5")} />
			)}
		</button>
		<output className={cn("sr-only")} aria-live="polite">
			{copied ? label : ""}
		</output>
	</>
);

/**
 * Whether this machine still has the file at `path`.
 *
 * `null` while unknown - a probe that has not answered, a renderer with no
 * bridge, or a REMOTE conversation where the question does not apply. Only a
 * probe that answered `exists: false` with no `error` reads as missing: a stat
 * fault is "cannot look", not "gone", and the two deserve different words
 * (`ProbedFile.error` states the discrimination).
 */
function useFileExistence(path: string | null, probe: boolean): boolean | null {
	// A transcript row can keep its React key when the path or placement changes.
	// Give each eligible probe its own identity: effect cleanup alone is too late
	// to stop the new path's thumbnail from mounting on the old positive result.
	const request = useMemo(
		() => (probe && path ? { path } : null),
		[probe, path],
	);
	const [result, setResult] = useState<{
		request: NonNullable<typeof request>;
		exists: boolean;
	} | null>(null);
	useEffect(() => {
		const bridge = window.api?.probeFiles;
		if (!request || !bridge) return;
		let cancelled = false;
		void bridge([request.path]).then((rows) => {
			const row = rows[0];
			if (!cancelled && row && !row.error)
				setResult({ request, exists: row.exists });
		});
		return () => {
			cancelled = true;
		};
	}, [request]);
	return result?.request === request ? result.exists : null;
}

/** Mounted only after the existing local-path and refusal gates both pass. */
function SentHeifThumbnail({
	path,
	name,
	pane,
	glyph,
}: {
	path: string;
	name: string;
	pane: CanvasPane | null;
	glyph: React.ReactNode;
}) {
	const state = useFileBlobUrl(path, {
		mimeType: mimeTypeForPath(path),
		heifPreview: "thumbnail",
	});
	const { press } = useFileTargets(path, undefined, pane);
	const [decoded, setDecoded] = useState<{
		url: string;
		success: boolean;
	} | null>(null);
	const url = state.status === "ready" ? state.url : null;
	const currentDecode = decoded?.url === url ? decoded : null;
	// Reserve the thumbnail only while it might still paint. A failed byte
	// request or browser decode is an ordinary file row, not an empty image.
	if (state.status === "unavailable" || currentDecode?.success === false)
		return glyph;
	const ready = currentDecode?.success === true;
	return (
		<span
			className="relative flex h-11 w-16 shrink-0 items-start"
			data-sent-heif-thumbnail=""
		>
			{!ready && glyph}
			{url !== null && (
				<button
					type="button"
					aria-label={t("ui.chat.attachments.open_named", { name })}
					onClick={press}
					hidden={!ready}
					className="absolute inset-0 rounded-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1"
				>
					<img
						src={url}
						alt=""
						onLoad={() => setDecoded({ url, success: true })}
						onError={() => setDecoded({ url, success: false })}
						className="size-full rounded-sm bg-sunken object-contain outline-1 -outline-offset-1 outline-hairline"
					/>
				</button>
			)}
		</span>
	);
}

export const SentFileCard: FC<{
	document: TranscriptDocument;
	/**
	 * This conversation lives on another device, so this machine cannot say
	 * anything about the path: no probe, no existence claim (contract §5).
	 */
	remote?: boolean;
	/**
	 * Whether the catalogue has SAID where the conversation lives yet. Before the
	 * placement row (or fact) arrives, "not remote" means "unknown", not "local" -
	 * and probing a not-yet-known peer session would claim "Moved or deleted"
	 * about a file that exists on the peer (agent review round 1, n3). Unknown
	 * renders no claim, exactly as §5 asks.
	 */
	placementKnown?: boolean;
	/**
	 * A story's answer to the existence probe, when there is no `window.api` to
	 * ask. `undefined` (the live path) means "probe"; `null` means "probed, no
	 * answer"; the booleans are the two verdicts the card can paint. Kept an
	 * explicit seam rather than stubbing the preload bridge in a story, which
	 * would leak into every other story running in the same frame.
	 */
	existence?: boolean | null;
	/**
	 * The story seam for the RETAINED copy's existence, same contract as
	 * `existence`. Only asked once the origin is known missing: that is the one
	 * state where "is a saved copy still there?" changes what the card says.
	 */
	storedExistence?: boolean | null;
	/**
	 * The conversation the row belongs to, for copying the retained bytes out
	 * under the file's real name (`materialiseUserAttachment`) when the origin
	 * is gone. Absent (a story, a remote row), actions use the store path as is.
	 */
	sessionId?: string | null;
	/**
	 * The backend refused to copy this file out (`materialisable: false`: a
	 * key, an `.env`; core PR #3042 QA round 3, Q1). The card still says what
	 * was sent and whether it is still there, but offers no path action at all
	 * - not Open file / Open folder / Copy file path from the menu, nor the
	 * inline copy controls - because acting on the origin is the same reach the
	 * copy was refused for. The caller also withholds `sessionId`.
	 *
	 * It keeps the same reserved space as a `withheld` card (QA R7 Q6, design's
	 * call on review R7-4): every send is pending before it is judged, so a
	 * refusal that dropped the reserve moved the bubble ~50 px sideways when
	 * the verdict landed. Pending and refused share one geometry.
	 */
	refused?: boolean;
	/**
	 * The backend has not judged this file YET (QA R6 Q3): its attachment
	 * inventory is loading or failed, or this send is newer than the listing.
	 * Until it has, the card offers no path action, exactly as if refused - it
	 * could be the key - but it is not refused, so it says nothing about why.
	 * It reserves the space the actions take, so allowing it once the verdict
	 * lands moves nothing (design R4's recommendation): no "…" trigger and no
	 * disabled-looking control in the meantime.
	 */
	withheld?: boolean;
}> = ({
	document,
	remote = false,
	placementKnown = true,
	existence,
	storedExistence,
	sessionId = null,
	refused = false,
	withheld = false,
}) => {
	useI18nLocale();
	const pane = useCanvasPane();
	const filename = document.filename || t("ui.chat.attachments.file_unnamed");
	const probed = useFileExistence(
		existence === undefined ? document.path : null,
		!remote && placementKnown,
	);
	const exists = existence === undefined ? probed : existence;
	const missing = exists === false;
	/*
	 * THE THIRD STATE (operator requirement 3): the origin is gone AND the
	 * store's retained copy is gone too - a pruned store, or a row from a
	 * machine whose store was not carried over. Asked only once the origin is
	 * known missing; until it answers the card keeps the "saved copy" line,
	 * which is the state the store's own contract makes the normal one.
	 */
	const storedProbe = useFileExistence(
		missing && storedExistence === undefined ? document.storedPath : null,
		!remote && placementKnown,
	);
	const storedExists =
		storedExistence === undefined ? storedProbe : storedExistence;
	const storedGone =
		missing && (!document.storedPath || storedExists === false);
	const [copied, setCopied] = useState(false);
	/*
	 * WHICH PATH THE COPY CONTROL IS FOR. The origin path is the right value while
	 * it exists; once it is gone, copying it would hand the person a dead string
	 * that looks like recovery (design round 1, D2). The store's path is the
	 * retained copy, so the missing arm copies THAT and re-labels the control; an
	 * older row without a store path renders no copy control at all rather than a
	 * control that copies nothing usable.
	 */
	const copyTarget = missing
		? storedExists === false
			? null
			: document.storedPath
		: document.path;
	const digest = document.attachment;
	const resolveActionPath = useMemo(
		() =>
			missing && !storedGone && digest && sessionId
				? () => materialiseUserAttachment(sessionId, digest)
				: undefined,
		[missing, storedGone, digest, sessionId],
	);
	/*
	 * WHAT THE COPY CONTROL CLAIMS TO COPY (agent review round 2, R2-4). With a
	 * materialiser the missing card copies a real-named file, which IS a file
	 * path. Without one (older backend, child view) the only value left is the
	 * store's own `<digest>.bin` - a path no app opens - so the control says it
	 * copies the SAVED COPY's path, never "the file path".
	 */
	const savedCopyOnly = missing && !resolveActionPath;
	const copyLabel = (done: boolean): string =>
		savedCopyOnly
			? t(
					done
						? "ui.chat.attachments.saved_path_copied"
						: "ui.chat.attachments.copy_saved_path",
				)
			: t(
					done
						? "ui.chat.attachments.path_copied"
						: "ui.chat.attachments.copy_path",
				);
	/*
	 * Copy the RECORD's path, never the rendered span: the span is truncated for
	 * layout, and a copy that reproduces the ellipsis is worse than no control
	 * because it looks like it worked. A rejected clipboard write leaves the
	 * icon unchanged rather than claiming a copy that did not happen.
	 */
	/*
	 * The real-named copy, once the materialiser has made one (UX R2 U10). The
	 * control copies THAT path, so the line beside it shows it from then on rather
	 * than the `<digest>.bin` it never copies - the printed and the copied string
	 * are one string, and a manual select-all yields it too.
	 */
	const [resolvedPath, setResolvedPath] = useState<string | null>(null);
	const copyPath = useCallback(async () => {
		if (!copyTarget && !resolveActionPath) return;
		try {
			const path = resolveActionPath ? await resolveActionPath() : copyTarget;
			if (!path) return;
			if (resolveActionPath) setResolvedPath(path);
			await navigator.clipboard.writeText(path);
			setCopied(true);
			window.setTimeout(() => setCopied(false), 2000);
		} catch {
			setCopied(false);
		}
	}, [copyTarget, resolveActionPath]);
	/*
	 * THE HOVER ACTIONS: the shared `FileActionsMenu`, never a fork. Which path
	 * they act on follows the same truth the card paints: the origin while it is
	 * there; the retained copy - copied out under the file's own name, because a
	 * `<digest>.bin` opens in no app - once it is not; and once both are gone,
	 * only "Copy file path" (the record of where it was). A remote row makes no
	 * claim about this disk and offers nothing. Absolutely positioned inside a
	 * reserved end padding, so revealing it moves no text.
	 */
	const actionPath =
		missing && !storedGone ? document.storedPath : document.path;
	/*
	 * The menu's "Copy file path" would hand over the `<digest>.bin` when no
	 * materialiser can name the retained copy, so the missing-with-copy card
	 * keeps only its labelled inline control there (R2-4).
	 */
	const showActions =
		!remote &&
		!refused &&
		!withheld &&
		placementKnown &&
		Boolean(actionPath) &&
		!(savedCopyOnly && !storedGone);
	/*
	 * No actions, yet: withheld (not judged) or refused. Both hold the actions'
	 * space (see `withheld` and `refused`), so no verdict moves the card.
	 */
	const gated = refused || withheld;
	const glyph = (
		<AttachmentKindIcon
			name={filename}
			mimeType={document.mimeType}
			className={cn("mt-0.5 size-4.5 shrink-0 text-ink-muted")}
		/>
	);
	return (
		<div
			className={cn(
				"group relative flex max-w-[32rem] items-start gap-2.5 py-1",
				// Gated: the space the actions take on an allowed card (no shift).
				(showActions ||
					(gated && !remote && placementKnown && Boolean(actionPath))) &&
					"pe-7",
			)}
			data-document-id={document.id}
		>
			{showActions && actionPath && (
				<div
					className={cn(
						"absolute top-0.5 end-0 has-[[aria-expanded=true]]:[&_button]:opacity-100",
					)}
				>
					<FileActionsMenu
						actionPath={actionPath}
						label={filename}
						pane={pane}
						resolveActionPath={resolveActionPath}
						missing={storedGone}
					/>
				</div>
			)}
			{showActions &&
			exists === true &&
			document.path &&
			isHeifPath(document.path) ? (
				<SentHeifThumbnail
					key={document.path}
					path={document.path}
					name={filename}
					pane={pane}
					glyph={glyph}
				/>
			) : (
				glyph
			)}
			<div className={cn("flex min-w-0 flex-col gap-0.5")}>
				<span className={cn("break-all text-body-sm text-ink")}>
					{filename}
				</span>
				<span className={cn("text-ink-muted text-meta")}>
					{attachmentMetaLine(filename, document.mimeType, document.bytes)}
				</span>
				{document.path && (
					<span className={cn("flex min-w-0 items-center gap-1")}>
						<span
							className={cn(
								// Machine voice: a path is a string the OS will be handed, so it is
								// monospace and selectable rather than prose. In the missing state it is
								// the record of where the file WAS: dimmed, and it owns no control.
								"select-all truncate font-mono text-meta",
								missing ? "text-ink-dim" : "text-ink-muted",
							)}
							title={document.path}
						>
							{middleTruncate(document.path)}
						</span>
						{/*
						 * THE FULL PATH IS WHAT THE COPY CONTROL COPIES. The visible span is
						 * middle-truncated in its TEXT, so selecting it would copy the ellipsized
						 * string - the promise "full path copyable" would be false exactly where it
						 * matters, on a long path (design round 1, D1). A button carries the
						 * untruncated value from the record.
						 */}
						{!missing && !gated && copyTarget && (
							<PathCopyControl
								label={copyLabel(copied)}
								copied={copied}
								onCopy={copyPath}
							/>
						)}
						{!missing && gated && copyTarget && <CopyControlSpace />}
					</span>
				)}
				{missing && (
					/*
					 * TWO BLOCKS, NOT ONE SENTENCE JOINED BY ". ": a full stop plus a space is
					 * English punctuation, and zh-CN/hi/ur carry their own. The verdict and the
					 * line below it are separate block-level spans so no locale inherits this
					 * one's separator (agent review round 1, m4).
					 */
					<span
						className={cn("flex flex-col gap-0.5 text-ink-muted text-meta")}
					>
						<span className={cn("font-medium text-danger")}>
							{t("ui.chat.attachments.file_missing")}
						</span>
						{storedGone && (
							/*
							 * NO STORE PATH, NO PROMISE. Saying a saved copy exists when the row
							 * cannot name or copy one is the dead end design round 2 retained D2
							 * for; the truthful line stops at where the file is not.
							 */
							<span>
								{t(
									document.storedPath
										? "ui.chat.attachments.file_and_copy_missing"
										: "ui.chat.attachments.file_missing_recovery",
								)}
							</span>
						)}
					</span>
				)}
				{missing && document.storedPath && !storedGone && (
					/*
					 * THE SAVED COPY'S OWN ROW. It is the action the missing state owes the
					 * reader: a labelled line naming the retained copy and its full path, with
					 * the copy control beside it. Borderless and inline - a row, not a card
					 * (design round 2, D2).
					 */
					<span className={cn("flex min-w-0 items-center gap-1 text-meta")}>
						<span
							className={cn("shrink-0 text-ink-muted")}
							title={
								document.attachment
									? t("ui.chat.attachments.file_retained", {
											digest: document.attachment,
										})
									: undefined
							}
						>
							{t("ui.chat.attachments.saved_copy_label")}
						</span>
						<span
							className={cn(
								"select-all truncate font-mono text-ink-muted text-meta",
							)}
							title={resolvedPath ?? document.storedPath}
						>
							{middleTruncate(resolvedPath ?? document.storedPath, 40)}
						</span>
						{!gated && (
							<PathCopyControl
								label={copyLabel(copied)}
								copied={copied}
								onCopy={copyPath}
							/>
						)}
						{gated && <CopyControlSpace />}
					</span>
				)}
			</div>
		</div>
	);
};
