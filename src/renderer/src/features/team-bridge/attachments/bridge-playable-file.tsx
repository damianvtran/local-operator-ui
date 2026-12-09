import { Spinner } from "@shared/components/common/spinner";
import { Button } from "@shared/components/ui/button";
import { t } from "@shared/i18n";
import { cn } from "@shared/lib/utils";
import { Download, Play } from "lucide-react";
import {
	type SyntheticEvent,
	useCallback,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { AttachmentFrame } from "../../chat/components/message-item/attachment-frame";
import {
	ATTACHMENT_GROUP_MAX,
	type BridgeFileDescriptor,
	type BridgePlaybackMime,
} from "./attachment-model";
import {
	bridgeFileSaveFeedback,
	bridgePreviewIssue,
	useBridgeFilePreview,
} from "./bridge-file-preview";
import { CLUSTER_BUTTON_CLASS } from "./inline-image-tile";
import { type ReadBridgeFile, useBridgeFileSave } from "./use-bridge-file-save";

function NativeBridgePlayer({
	url,
	label,
	video,
	playerRef,
	onFailure,
}: {
	url: string;
	label: string;
	video: boolean;
	playerRef: { current: HTMLMediaElement | null };
	onFailure: (element: HTMLMediaElement) => void;
}) {
	const tried = useRef(false);
	const attach = useCallback(
		(node: HTMLMediaElement | null) => {
			playerRef.current = node;
		},
		[playerRef],
	);
	useLayoutEffect(() => {
		const element = playerRef.current;
		if (!element) return;
		element.src = url;
		return () => {
			// A virtual row or changed binding must not leave a playing element
			// or a decoder behind after its host is removed.
			element.pause();
			element.removeAttribute("src");
			element.load();
		};
	}, [url, playerRef]);
	const metadata = (event: SyntheticEvent<HTMLMediaElement>) => {
		const element = event.currentTarget;
		if (video && !(element as HTMLVideoElement).videoWidth) {
			onFailure(element);
			return;
		}
		if (tried.current) return;
		tried.current = true;
		// No element exists until the Play press. If activation has expired by
		// the time the relay responds, the native Play control is still usable.
		void element.play().catch((error: unknown) => {
			if (
				(error as Error | null)?.name === "NotSupportedError" &&
				element.isConnected &&
				element.getAttribute("src") === url
			)
				onFailure(element);
		});
	};
	const controls = {
		ref: attach,
		controlsList: "nodownload noremoteplayback",
		disableRemotePlayback: true,
		preload: "metadata",
		// Preserve the invoking keyboard user's position when Play is replaced.
		tabIndex: 0,
		"aria-label": label,
		onLoadedMetadata: metadata,
		onError: (event: SyntheticEvent<HTMLMediaElement>) =>
			onFailure(event.currentTarget),
	};
	return video ? (
		// A member-supplied clip has no separate caption track.
		<video
			{...controls}
			controls
			disablePictureInPicture
			playsInline
			className="size-full object-contain"
		/>
	) : (
		<audio {...controls} controls className="h-10 min-w-0 flex-1" />
	);
}

/** Browser-local controls give a member file real playback and seeking without
 * passing remote bytes to the disk/Canvas or app-wide sound player paths. */
export function BridgePlayableFile({
	file,
	index,
	count,
	mime,
	readFile,
	compact,
}: {
	file: BridgeFileDescriptor;
	index: number;
	count: number;
	mime: BridgePlaybackMime;
	readFile: ReadBridgeFile;
	compact: boolean;
}) {
	const [pressed, setPressed] = useState(false);
	const [unsupported, setUnsupported] = useState(false);
	const [{ file: boundFile, readFile: boundRead, mime: boundMime }] = useState(
		() => ({ file, readFile, mime }),
	);
	const frame = useRef<HTMLLIElement>(null);
	const player = useRef<HTMLMediaElement>(null);
	const saveButton = useRef<HTMLButtonElement>(null);
	const restore = useRef<HTMLElement | null>(null);
	const remember = (element: HTMLElement | null) => {
		if (element && document.activeElement === element)
			restore.current = element;
	};
	const { offersSave, save, phase } = useBridgeFileSave(
		file,
		index,
		readFile,
		() => {
			remember(saveButton.current);
			remember(player.current);
		},
	);
	const refused =
		phase === "unavailable" || phase === "expired" || phase === "too_large";
	const request = useMemo(
		() =>
			pressed && !unsupported && !refused
				? { file: boundFile, index: 0, kind: boundMime, readFile: boundRead }
				: null,
		[pressed, unsupported, refused, boundFile, boundMime, boundRead],
	);
	const view = useBridgeFilePreview(request);
	const url = view.status === "media" ? view.url : undefined;
	const video = mime.startsWith("video/");
	const label = t(video ? "ui.library.kind.video" : "ui.library.kind.audio");
	const playLabel = t("ui.chat.audio.play_label", { label });
	const opening = request !== null && view.status === "opening";
	const canSave =
		offersSave &&
		(!request ||
			opening ||
			Boolean(url) ||
			("canSave" in view && view.canSave));
	const saveFeedback = bridgeFileSaveFeedback(phase);
	const issue = unsupported
		? t("ui.teamBridge.attachments.preview_unavailable")
		: request && !url && !opening
			? bridgePreviewIssue(view.status)
			: null;
	useLayoutEffect(() => {
		const before = restore.current;
		if (!before || before.isConnected) return;
		restore.current = null;
		// A slow relay must not take focus back from a reader who moved on.
		if (document.activeElement === document.body)
			(player.current ?? frame.current)?.focus({ preventScroll: true });
	});
	return (
		<li
			ref={frame}
			tabIndex={-1}
			className="w-full min-w-0"
			style={{
				maxWidth: ATTACHMENT_GROUP_MAX[compact ? "compact" : "regular"],
			}}
		>
			<AttachmentFrame
				data-bridge-playback={
					url
						? "ready"
						: opening
							? "opening"
							: issue || refused
								? "unavailable"
								: "idle"
				}
				className={cn(
					"relative min-h-14 w-full rounded-md border-0 bg-media-surface",
					video && "aspect-video",
				)}
			>
				<div
					className={cn(
						"flex size-full min-w-0 items-center",
						video ? "absolute inset-0 justify-center" : "gap-1 ps-2 pe-1.5",
					)}
				>
					{url ? (
						<NativeBridgePlayer
							key={url}
							url={url}
							label={label}
							video={video}
							playerRef={player}
							onFailure={(element) => {
								remember(element);
								setUnsupported(true);
							}}
						/>
					) : issue || refused ? (
						<output className="px-2 text-body-sm text-ink-muted">
							{issue ?? saveFeedback}
						</output>
					) : (
						<Button
							type="button"
							variant="secondary"
							size="sm"
							aria-label={playLabel}
							aria-busy={opening || undefined}
							aria-disabled={opening || undefined}
							onClick={(event) => {
								if (pressed) return;
								remember(event.currentTarget);
								setPressed(true);
							}}
						>
							{opening ? (
								<Spinner size="sm" />
							) : (
								<Play size={16} aria-hidden="true" />
							)}
							{opening ? t("ui.common.viewer.opening") : playLabel}
						</Button>
					)}
					{canSave && (
						<button
							type="button"
							ref={saveButton}
							aria-label={t("ui.teamBridge.fileCard.save", {
								index: String(index + 1),
								count: String(count),
							})}
							title={t("ui.chat.image_actions.save_as")}
							aria-busy={phase === "saving" || undefined}
							aria-disabled={phase === "saving" || undefined}
							onClick={() => void save()}
							className={cn(
								CLUSTER_BUTTON_CLASS,
								"shrink-0",
								video ? "absolute end-2 top-2 bg-elevated" : "ms-auto",
							)}
						>
							{phase === "saving" ? (
								<Spinner size="sm" />
							) : (
								<Download size={16} aria-hidden="true" />
							)}
						</button>
					)}
				</div>
				{saveFeedback && !refused && (
					<output className="pointer-events-none absolute inset-x-2 top-0 rounded-sm bg-elevated px-2 text-center text-meta-sm text-ink-muted">
						{saveFeedback}
					</output>
				)}
			</AttachmentFrame>
		</li>
	);
}
