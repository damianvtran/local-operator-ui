import { cn } from "@shared/lib/utils";
import type { FC } from "react";

export interface SiteFaviconProps {
	/** Pre-validated `lo-favicon://<32-hex>/` or bounded PNG data URL. */
	src: string;
	className?: string;
	dataTourTag?: string;
	dataAskFavicon?: boolean;
	onError?: () => void;
}

/**
 * Bare 16x16 website favicon image rendered with no plate, border, or
 * background box so dark and light themes integrate seamlessly, plus a subtle
 * 120ms opacity settle (`lo-favicon-settle`, disabled under reduced motion).
 */
export const SiteFavicon: FC<SiteFaviconProps> = ({
	src,
	className,
	dataTourTag,
	dataAskFavicon = false,
	onError,
}) => (
	<img
		src={src}
		alt=""
		aria-hidden="true"
		draggable={false}
		data-tour-tag={dataTourTag}
		data-lo-ask-browser-favicon={dataAskFavicon ? "" : undefined}
		onError={onError}
		className={cn(
			"size-4 shrink-0 rounded-xs object-contain lo-favicon-settle",
			className,
		)}
	/>
);
