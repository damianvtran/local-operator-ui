// Relative, not `@shared/i18n`: this module is bundled through attachment-encode.ts by
// harnesses that run esbuild without the tsconfig aliases; its siblings import `t` this way.
import { t } from "../../../../../i18n/messages";
import { dataUrlHeader } from "./file-kind";
import {
	parseStagedImageRefPath,
	stagedImagePreviewName,
} from "./staged-image-meta";

const RESOURCE_NAME_REGEX = /name=([^;,]+)/;
const PATH_SEPARATOR_REGEX = /[/\\]/;

/**
 * Extracts the filename from a path or data URI.
 * Only synthetic names are localized, on demand so a locale switch cannot
 * leave cached English behind. Real names and path basenames stay verbatim.
 *
 * A `data:` URL's `name=` is read from its HEADER only (`dataUrlHeader`): the
 * payload is bytes, never a filename — a literal `name=` in the body of a
 * pasted text or document must not be picked up as one — and scanning the
 * payload for it walked megabytes of base64 on every render (issue #2895).
 * @param path - The file path or URL.
 * @returns The extracted filename.
 */
export const getFileName = (path: string): string => {
	if (path.startsWith("blob:")) {
		return (
			stagedImagePreviewName(path) ?? t("ui.chat.composer_media.pasted_image")
		);
	}
	if (parseStagedImageRefPath(path) !== null) {
		return t("ui.chat.composer_media.pasted_image");
	}
	if (path.startsWith("data:image/")) {
		const nameMatch = dataUrlHeader(path).match(RESOURCE_NAME_REGEX);
		if (nameMatch?.[1]) {
			try {
				return decodeURIComponent(nameMatch[1]);
			} catch (_) {
				return t("ui.chat.composer_media.pasted_image");
			}
		}
		return t("ui.chat.composer_media.pasted_image");
	}
	if (path.startsWith("data:")) {
		// Non-image data deliberately shares one generic fallback, not MIME-derived
		// prose: a technical identifier must not become authored product chrome.
		const nameMatch = dataUrlHeader(path).match(RESOURCE_NAME_REGEX);
		if (nameMatch?.[1]) {
			try {
				return decodeURIComponent(nameMatch[1]);
			} catch (_) {
				return t("ui.chat.composer_media.pasted_file");
			}
		}
		return t("ui.chat.composer_media.pasted_file");
	}
	// Handle both local paths and URLs
	const parts = path.split(PATH_SEPARATOR_REGEX);
	return parts[parts.length - 1];
};
