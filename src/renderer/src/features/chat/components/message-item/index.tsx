/**
 * Renders one conversation message according to the § 7 trace hierarchy
 * (docs/branding.md). One record is one Message; its kind decides the whole
 * presentation:
 *
 *  1. question   — `action === "ASK"`: the accent-washed AgentQuestion
 *     affordance. The only thing on screen that needs a decision.
 *  2. answer     — prose addressed to the user at full reading weight.
 *  3. trace      — `execution_type === "action"`: one quiet monospace line
 *     per action; the how-it-did-it (code, stdout, logs, diffs) sits behind
 *     the line itself, closed by default. No avatar, no card.
 *  4. security   — `execution_type === "security_check"`: retrospective
 *     warning notice, never a prompt.
 *  5. reasoning  — `plan` / `reflection` turns: behind `AgentReasoning`'s
 *     closed disclosure. (Once gated by a `showAgentReasoning` preference,
 *     removed with its inert Settings switch; this component is Storybook-only.)
 *
 * The suppressed record keeps its old suppression: `ASK`/`DONE` with
 * `execution_type === "action"` and `task_classification === "conversation"`
 * render nothing — they duplicate the paired response record. In particular
 * the question never double-renders: the ASK the user sees arrives as the
 * `response`-typed record.
 */

import { openUrlTarget } from "@features/chat/utils/link-open";
import type { AgentExecutionRecord } from "@shared/api/local-operator";
import {
	// Its RETURN TYPE is what `UnavailableMedia`'s prop is; the function itself is
	// no longer called at this site, so the import is a type one (biome's
	// `useImportType`, which the plain value import tripped once the sentence
	// moved into the catalogue).
	type previewFailureReason,
	useFileBlobUrl,
} from "@shared/hooks/use-file-blob-url";
import { isolateLtr, t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { showErrorToast } from "@shared/utils/toast-manager";
import { type FC, memo, useCallback } from "react";
import type { Message } from "../../types/message";
import { mimeTypeForPath } from "../../utils/file-kind";
import { getFileName } from "../../utils/get-file-name";
import { isMessageHidden } from "../../utils/message-grouping";
import {
	AgentQuestion,
	AgentReasoning,
	SecurityNotice,
	TraceLine,
} from "../trace";
import { CalmReceiptDisclosure } from "../trace/calm-receipt-disclosure";
import { AttachmentFrame, BrokenAttachment } from "./attachment-frame";
import { AudioAttachment } from "./audio-attachment";
import { CodeBlock } from "./code-block";
import { ErrorBlock } from "./error-block";
import { FileAttachment } from "./file-attachment";
import { ImageAttachment } from "./image-attachment";
import { InvalidAttachment } from "./invalid-attachment";
import { LogBlock } from "./log-block";
import { MessageContainer } from "./message-container";
import { MessageContent } from "./message-content";
import { MessageControls } from "./message-controls";
import { MessagePaper } from "./message-paper";
import { MessageTimestamp } from "./message-timestamp";
import { OutputBlock } from "./output-block";
import { VideoAttachment } from "./video-attachment";

/**
 * Props for the MessageItem component
 */
export type MessageItemProps = {
	message: Message;
	conversationId: string;
	currentExecution?: AgentExecutionRecord | null;
	isLastMessage: boolean;
	isSmallView?: boolean;
	/**
	 * The row opens an agent turn and carries the avatar. Computed by the
	 * grouping pass in `utils/message-grouping` so a hidden record never takes it.
	 */
	/*
	 * Still ACCEPTED and now ignored: this flag existed only to place the agent
	 * avatar, and D11 deletes the avatar and its gutter. The field is retained
	 * rather than removed because the callers are this legacy path's stories, a
	 * surface the socket transport's removal already left unreachable - churning
	 * them for a dead flag would be a change this commit cannot justify.
	 */
	isTurnStart?: boolean;
};

/**
 * Checks if a file is a web URL
 * @param path - The file path or URL to check
 * @returns True if the path is a web URL, false otherwise
 */
const isWebUrl = (path: string): boolean => {
	return path.startsWith("http://") || path.startsWith("https://");
};

/**
 * Checks if a file is an image based on its extension
 * @param path - The file path to check
 * @returns True if the file is an image, false otherwise
 */
const isImage = (path: string): boolean => {
	const imageExtensions = [
		".jpg",
		".jpeg",
		".png",
		".gif",
		".bmp",
		".webp",
		".svg",
	];
	const lowerPath = path.toLowerCase();
	return imageExtensions.some((ext) => lowerPath.endsWith(ext));
};

/**
 * Checks if a file is a video based on its extension
 * @param path - The file path to check
 * @returns True if the file is a video, false otherwise
 */
const isVideo = (path: string): boolean => {
	const videoExtensions = [".mp4", ".webm", ".ogg", ".mov", ".avi", ".mkv"];
	const lowerPath = path.toLowerCase();
	return videoExtensions.some((ext) => lowerPath.endsWith(ext));
};

/**
 * Checks if a file is an audio file based on its extension
 * @param path - The file path to check
 * @returns True if the file is an audio, false otherwise
 */
const isAudio = (path: string): boolean => {
	const audioExtensions = [
		".mp3",
		".wav",
		".ogg",
		".m4a",
		".flac",
		".aac",
		".wma",
	];
	const lowerPath = path.toLowerCase();
	return audioExtensions.some((ext) => lowerPath.endsWith(ext));
};

/**
 * One message attachment's bytes, over the app's own file bridge.
 *
 * Attachments arrive as PATHS on disk — the helper that used to live here
 * spelled them as `/v1/static/*` URLs — and that route serves only the daemon's
 * configured roots, so a file outside them (agent output in `/tmp`, a render in
 * `/var/folders`, a mention on another volume) painted nothing. The bridge
 * (`use-file-blob-url`) reads by path regardless of roots and needs no backend
 * at all; a `data:`/`http(s):` attachment passes straight through it.
 *
 * The wrappers below keep each attachment component's own states: while the
 * bytes are on their way the caller shows the shape it shows for a picture that
 * has not decoded (or, where an element cannot exist without a source, holds
 * nothing for the frame or two a local read takes), and a read that cannot land
 * gets the same named receipt a decode failure gets. There is no second
 * implementation of any of those states here.
 */
const ImageFileAttachment: FC<{
	file: string;
	conversationId: string;
}> = ({ file, conversationId }) => {
	const state = useFileBlobUrl(file, {
		mimeType: mimeTypeForPath(file),
		heifPreview: "viewer",
	});
	if (state.status === "ready") {
		return (
			<ImageAttachment
				file={file}
				src={state.url}
				conversationId={conversationId}
			/>
		);
	}
	if (state.status === "loading") {
		/* The reserved box canonical rows use while a picture is on its way, so
		   the message does not reflow the moment the bytes land. */
		return (
			<div className="inline-block max-w-full" aria-hidden={true}>
				<AttachmentFrame data-attachment-reserved="" />
			</div>
		);
	}
	return <BrokenAttachment name={getFileName(file)} />;
};

/**
 * The receipt for a media attachment whose bytes did not land, saying the thing
 * that is true. An in-root video over the 64 MiB cap used to STREAM from the
 * route; it now cannot be previewed here, and "may be incomplete, deleted, or
 * moved" is false for it — the file is fine, so the state says so and offers the
 * OS, which plays anything (agent review round 1, R5).
 */
const UnavailableMedia: FC<{
	file: string;
	code: Parameters<typeof previewFailureReason>[0];
}> = ({ file, code }) => {
	if (code !== "too-large") return <InvalidAttachment file={file} />;
	const normalizedPath = file.startsWith("file://") ? file.substring(7) : file;
	return (
		<InvalidAttachment
			file={file}
			/*
			 * ONE message, name included. This used to be `is ${reason.toLowerCase()}`
			 * glued to the name by the card: `toLowerCase()` is an English-only
			 * assumption and the copula is the language's business, so the sentence is
			 * a catalogue message with the name as its placeholder instead (S18d).
			 * The name is isolated HERE, where it is interpolated (the card does the
			 * same for its tooltip), so a neutral-edged name stays in its own run.
			 */
			reason={t("ui.chat.attachments.not_viewable_too_large", {
				name: isolateLtr(getFileName(file)),
			})}
			onOpen={() => {
				void window.api.openFile(normalizedPath);
			}}
		/>
	);
};

const VideoFileAttachment: FC<{
	file: string;
	onClick: (file: string) => void;
	conversationId: string;
}> = ({ file, onClick, conversationId }) => {
	const state = useFileBlobUrl(file, { mimeType: mimeTypeForPath(file) });
	if (state.status === "unavailable") {
		return <UnavailableMedia file={file} code={state.code} />;
	}
	if (state.status === "loading") {
		/*
		 * The element cannot be mounted without its source, and mounting one with
		 * the empty string would flash the invalid receipt the unavailable case
		 * shows for a reason. The reserved box holds the place for the frame or two
		 * a local read takes, so the message does not reflow when the video lands
		 * (design round 1, D7). NOTE: the legacy `MessageItem` is mounted only by
		 * stories in this app, so this state has been reviewed in code and not
		 * photographed.
		 */
		return (
			<div className="inline-block max-w-full" aria-hidden={true}>
				<AttachmentFrame data-attachment-reserved="" />
			</div>
		);
	}
	return (
		<VideoAttachment
			file={file}
			src={state.url}
			onClick={onClick}
			conversationId={conversationId}
		/>
	);
};

const AudioFileAttachment: FC<{ file: string; isUser: boolean }> = ({
	file,
	isUser,
}) => {
	const state = useFileBlobUrl(file, { mimeType: mimeTypeForPath(file) });
	if (state.status === "unavailable") {
		return <UnavailableMedia file={file} code={state.code} />;
	}
	if (state.status === "loading") {
		// The player's own outer box (width cap, border, padding), so the message
		// does not reflow when the player lands (design round 1, D7; code-reviewed,
		// not photographed — see the video wrapper).
		return (
			<div
				aria-hidden={true}
				className="h-11 w-full max-w-[600px] rounded-sm border border-hairline bg-sunken"
			/>
		);
	}
	return <AudioAttachment content={state.url} isUser={isUser} />;
};

/**
 * One message. See the module comment for the kind → presentation table.
 */
export const MessageItem: FC<MessageItemProps> = memo(
	({
		message,
		isLastMessage,
		conversationId,
		currentExecution,
		isSmallView,
	}) => {
		useI18nLocale();

		/*
		 * There used to be an effect here that mapped `message.files` into
		 * `addMentionedFilesBatch`. It could never run: `ChatContent` is mounted
		 * only by `SessionPanel`, which passes `canonical` unconditionally, so
		 * the legacy message list that rendered this component was unreachable —
		 * and an old backend reaches the "Update the backend" panel instead. It
		 * was a live writer until the canonical cutover orphaned it (the
		 * `addMentionedFilesBatch` action arrived in 0b6b13c11, the canonical
		 * transcript in #83). That list has since been deleted outright with the
		 * socket transport, so this component's remaining readers are the swept
		 * `chat-trace--*` and `chat-run-panel--*` stories.
		 *
		 * Deleted rather than left in place, because a dead writer that looks
		 * live is what someone "fixes" next time the panel comes up empty. Its
		 * intent moved to two live producers: the transcript scan in
		 * `canonical/use-mentioned-files.ts`, and the composer's own attachments
		 * at the send site in `chat-page.tsx` (which is the only place they
		 * exist, since a canonical content block carries text or image and never
		 * a file list).
		 */

		/**
		 * Handles clicking on a file attachment: web URLs open in the app's own
		 * browser when they name a local host, else in the default browser; local
		 * files in their default application.
		 * @param filePath - The path or URL of the file to open
		 */
		const handleFileClick = useCallback(async (filePath: string) => {
			try {
				if (isWebUrl(filePath)) {
					await openUrlTarget(filePath);
				} else {
					const normalizedPath = filePath.startsWith("file://")
						? filePath.substring(7)
						: filePath;

					await window.api.openFile(normalizedPath);
				}
			} catch (error) {
				console.error("Error opening file:", error);
				// A native `alert()` is a modal the user has to dismiss before they
				// can do anything else, for a failure they did not cause and cannot
				// act on from the dialog. A user-initiated action that fails is
				// exactly what a toast is for; see `error-view` for the other half
				// of the policy.
				showErrorToast(
					t("ui.notices.files.open_failed", { name: getFileName(filePath) }),
				);
			}
		}, []);

		const isUser = message.role === "user";
		const executionType = message.execution_type;
		const isQuestion = message.action === "ASK";
		const isTrace = executionType === "action";
		const isSecurity = executionType === "security_check";
		const isReasoning =
			executionType === "plan" || executionType === "reflection";

		// The suppression rules live with the grouping pass, because the two
		// have to agree exactly: a record that renders nothing here must not
		// consume the turn's avatar or leave its gap behind in the list.
		if (isMessageHidden(message)) {
			return null;
		}

		const running = isLastMessage && !!currentExecution;
		const files = message.files ?? [];
		const imageFiles = files.filter((file) => isImage(file));
		const videoFiles = files.filter((file) => isVideo(file));
		const audioFiles = files.filter((file) => isAudio(file));
		const otherFiles = files.filter(
			(file) => !isImage(file) && !isVideo(file) && !isAudio(file),
		);

		const renderMedia = (
			<>
				{imageFiles.length > 0 && (
					<div className="mb-2 flex flex-col gap-2">
						{imageFiles.map((file) => (
							<ImageFileAttachment
								key={`${message.id}-${file}`}
								file={file}
								conversationId={conversationId}
							/>
						))}
					</div>
				)}
				{videoFiles.length > 0 && (
					<div className="mb-2 flex flex-col gap-2">
						{videoFiles.map((file) => (
							<VideoFileAttachment
								key={`${message.id}-${file}`}
								file={file}
								onClick={handleFileClick}
								conversationId={conversationId}
							/>
						))}
					</div>
				)}
				{audioFiles.length > 0 && (
					<div className="mb-2 flex flex-col gap-2">
						{audioFiles.map((file) => (
							<AudioFileAttachment
								key={`${message.id}-${file}`}
								file={file}
								isUser={isUser}
							/>
						))}
					</div>
				)}
				{otherFiles.length > 0 && (
					<div className="flex flex-col gap-2">
						{otherFiles.map((file) => (
							<FileAttachment
								key={`${message.id}-${file}`}
								file={file}
								onClick={handleFileClick}
								conversationId={conversationId}
							/>
						))}
					</div>
				)}
			</>
		);

		// ---------------------------------------------------------------- 1.
		// The question for the user. Rendered inside MessagePaper so the reply
		// preview, thinking disclosure and selection controls keep the same
		// wiring as any other assistant message.
		if (isQuestion) {
			return (
				<MessageContainer isUser={false} isSmallView={isSmallView}>
					<MessagePaper
						isUser={false}
						content={message.message}
						message={message}
						isLastMessage={isLastMessage ?? false}
						isJobRunning={!!currentExecution}
						agentId={conversationId}
						isSmallView={isSmallView}
					>
						<AgentQuestion content={message.message} />
						{renderMedia}
					</MessagePaper>
				</MessageContainer>
			);
		}

		// ---------------------------------------------------------- 3 (5).
		// A completed action is one line. Adjacent trace rows are pulled to the
		// 4px tier by the grouping pass in `utils/message-grouping`, so a run of
		// actions reads as one quiet block rather than as spaced entries.
		if (isTrace) {
			const stdout = currentExecution?.stdout ?? message.stdout;
			const stderr = currentExecution?.stderr ?? message.stderr;
			const logging = currentExecution?.logging ?? message.logging;
			const narration = message.message
				? message.message.replace(/(```\w+\s*)+$/g, "").trim()
				: undefined;

			const technicalDetail = (
				<>
					{narration && (
						<p className="text-body-sm text-ink-muted">{narration}</p>
					)}
					{message.code && <CodeBlock code={message.code} isUser={isUser} />}
					{message.content && (
						<CodeBlock
							code={message.content}
							isUser={isUser}
							header={t("ui.chat.message_controls.content_header")}
						/>
					)}
					{message.replacements && (
						<CodeBlock
							code={message.replacements}
							isUser={isUser}
							header={t("ui.chat.message_controls.replacements_header")}
						/>
					)}
					{stdout && <OutputBlock output={stdout} isUser={isUser} />}
					{stderr && <ErrorBlock error={stderr} isUser={isUser} />}
					{logging && <LogBlock log={logging} isUser={isUser} />}
					{message.id && message.timestamp && (
						<div className="flex items-center justify-between gap-2 pt-1">
							<MessageControls
								inline
								isUser={isUser}
								content={narration}
								messageId={message.id}
								agentId={conversationId}
							/>
							<MessageTimestamp timestamp={message.timestamp} />
						</div>
					)}
				</>
			);
			const hasDetail = Boolean(
				message.code ||
					message.content ||
					message.replacements ||
					stdout ||
					stderr ||
					logging ||
					(message.id && message.timestamp),
			);

			return (
				<MessageContainer isUser={false} isSmallView={isSmallView}>
					<TraceLine
						action={message.action}
						filePath={message.file_path}
						files={message.files}
						narration={narration}
						running={running}
						failed={Boolean(stderr)}
						details={hasDetail ? technicalDetail : undefined}
					/>
					{renderMedia}
				</MessageContainer>
			);
		}

		// --------------------------------------------------------------- 5.
		// Internal reasoning, shown only behind the preference and then only
		// behind the quiet disclosure. A turn whose entire content is
		// reasoning renders as a single quiet row.
		if (isReasoning) {
			const reasoningText = [message.message, message.thinking]
				.filter(Boolean)
				.join("\n\n");

			return (
				<MessageContainer isUser={false} isSmallView={isSmallView}>
					<AgentReasoning content={reasoningText || undefined} />
					{files.length > 0 && <div className="mt-2">{renderMedia}</div>}
				</MessageContainer>
			);
		}

		// --------------------------------------------------------------- 4.
		// A security notice is retrospective: a warning notice, past tense,
		// no actions to take.
		if (isSecurity) {
			const details =
				message.code || message.stdout || message.stderr || message.logging ? (
					<>
						{message.code && <CodeBlock code={message.code} isUser={isUser} />}
						{message.stdout && (
							<OutputBlock output={message.stdout} isUser={isUser} />
						)}
						{message.stderr && (
							<ErrorBlock error={message.stderr} isUser={isUser} />
						)}
						{message.logging && (
							<LogBlock log={message.logging} isUser={isUser} />
						)}
					</>
				) : undefined;

			return (
				<MessageContainer isUser={false} isSmallView={isSmallView}>
					<SecurityNotice content={message.message} details={details} />
					{files.length > 0 && <div className="mt-2">{renderMedia}</div>}
				</MessageContainer>
			);
		}

		// --------------------------------------------------------------- 2.
		// The answer: prose at full reading weight, plus any attachments.
		// Technical payload on a non-trace assistant record still goes
		// behind the one disclosure idiom rather than rendering inline.
		const technicalBlocks = (
			<>
				{message.code && <CodeBlock code={message.code} isUser={isUser} />}
				{message.stdout && (
					<OutputBlock output={message.stdout} isUser={isUser} />
				)}
				{message.stderr && (
					<ErrorBlock error={message.stderr} isUser={isUser} />
				)}
				{message.logging && <LogBlock log={message.logging} isUser={isUser} />}
			</>
		);
		const hasTechnicalBlocks = Boolean(
			message.code || message.stdout || message.stderr || message.logging,
		);

		return (
			<MessageContainer isUser={isUser} isSmallView={isSmallView}>
				<MessagePaper
					isUser={isUser}
					content={message.message}
					message={message}
					isLastMessage={isLastMessage ?? false}
					isJobRunning={!!currentExecution}
					agentId={conversationId}
					isSmallView={isSmallView}
				>
					{renderMedia}
					{/* The whole message text always paints. It used to be withheld while a
					 * row was mid-stream so the streaming component could show the arriving
					 * text instead; that component and its transport are gone, so withholding
					 * it now would only hide text nothing else would draw. */}
					{message.message && (
						<MessageContent content={message.message} isUser={isUser} />
					)}
					{!isUser && hasTechnicalBlocks && (
						<CalmReceiptDisclosure
							className="mt-2"
							label={t("ui.chat.transcript_copy.technical_details")}
						>
							{technicalBlocks}
						</CalmReceiptDisclosure>
					)}
					{isUser && technicalBlocks}
				</MessagePaper>
			</MessageContainer>
		);
	},
);
