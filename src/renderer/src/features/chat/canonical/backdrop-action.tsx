import { Button } from "@shared/components/ui/button";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import {
	BACKDROP_MIME,
	type BackdropDestination,
	MAX_BACKDROP_BYTES,
	type VisibilityProposal,
} from "@shared/store/backdrops";
import { Wallpaper } from "lucide-react";
import { Suspense, useContext, useState } from "react";
import type { BackdropProposal } from "../../settings/components/backdrop-dialog";
import { BackdropEditorContext } from "../../settings/components/backdrop-editor-context";
import type { TranscriptImage } from "./transcript-reducer";
import {
	type AttachmentScope,
	fetchAttachmentBlob,
} from "./use-attachment-url";

/** A transcript can supply bytes already carried inline, or a digest issued
 * by the existing session-scoped media relay. Do not turn model-authored paths
 * or URLs into fetches. The shared editor validates the actual file before use. */
export async function mediaForBackdrop(
	image: TranscriptImage,
	scope: AttachmentScope | null,
): Promise<Blob> {
	if (
		(image.sizeBytes ?? 0) > MAX_BACKDROP_BYTES ||
		!BACKDROP_MIME.includes(image.mimeType)
	)
		throw new Error("unsupported media");
	if (image.data) {
		if (image.data.length > Math.ceil(MAX_BACKDROP_BYTES / 3) * 4)
			throw new Error("file too large");
		// Avoid building an intermediate JS array per byte of a large clip.
		const raw = atob(image.data);
		const bytes = new Uint8Array(raw.length);
		for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
		return new Blob([bytes], { type: image.mimeType });
	}
	if (!scope || !image.attachment) throw new Error("missing media");
	const blob = await fetchAttachmentBlob(scope, image.attachment);
	if (blob.size > MAX_BACKDROP_BYTES) throw new Error("file too large");
	// Older attachment stores return an octet-stream; the digest's declared
	// format must still pass the editor's signature and codec checks.
	return blob.type === "application/octet-stream" || !blob.type
		? blob.slice(0, blob.size, image.mimeType)
		: blob;
}

export function BackdropAction({
	visibility,
	image,
	scope,
	target,
	opacity,
}: {
	image?: TranscriptImage;
	visibility?: VisibilityProposal;
	scope: AttachmentScope | null;
	target?: BackdropDestination;
	opacity?: number;
}) {
	useI18nLocale();
	const Editor = useContext(BackdropEditorContext);
	const [proposal, setProposal] = useState<BackdropProposal>();
	const [loading, setLoading] = useState(false);
	const [result, setResult] = useState<"failed" | "applied">();
	if (!Editor) return null;
	const open = async () => {
		if (visibility) {
			setResult(undefined);
			setProposal(visibility);
			return;
		}
		if (!image) return;
		setLoading(true);
		setResult(undefined);
		try {
			const file = await mediaForBackdrop(image, scope);
			setProposal({ file, target: target ?? "both", opacity: opacity ?? 20 });
		} catch {
			setResult("failed");
		} finally {
			setLoading(false);
		}
	};
	return (
		<div className={cn("flex flex-wrap items-center gap-2")}>
			<Button
				type="button"
				size="sm"
				variant={target || visibility ? "outline" : "secondary"}
				data-backdrop-action={target || visibility ? "review" : "use"}
				aria-haspopup="dialog"
				aria-busy={loading}
				disabled={loading || (!visibility && !image?.data && !scope)}
				onClick={() => void open()}
			>
				<Wallpaper aria-hidden="true" />
				{target || visibility
					? t("ui.backdrops.review")
					: t("ui.backdrops.use_media")}
			</Button>
			{result && (
				<output
					className={cn(
						"rounded-sm bg-surface px-2 py-1 text-meta",
						result === "failed" ? "text-danger" : "text-ink-muted",
					)}
				>
					{result === "failed"
						? t("ui.backdrops.invalid_file")
						: t("ui.backdrops.applied")}
				</output>
			)}
			{proposal && (
				<Suspense fallback={null}>
					<Editor
						initial={proposal}
						onClose={(applied) => {
							setProposal(undefined);
							if (applied) setResult("applied");
						}}
					/>
				</Suspense>
			)}
		</div>
	);
}
