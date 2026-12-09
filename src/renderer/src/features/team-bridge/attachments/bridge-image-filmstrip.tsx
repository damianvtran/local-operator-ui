import { Button } from "@shared/components/ui/button";
import { formatNumber, t } from "@shared/i18n";
import { groupPositionLabel } from "@shared/lib/image-viewer-model";
import { cn } from "@shared/lib/utils";
import { FileImage, ImageIcon } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import type { BridgeGalleryImage } from "./attachment-model";

export function BridgeImageFilmstrip({
	images,
	index,
	sourceFor,
	onSelect,
}: {
	images: readonly BridgeGalleryImage[];
	index: number;
	sourceFor: (entry: BridgeGalleryImage) => string | undefined;
	onSelect: (key: string) => void;
}) {
	const activeSlot = useRef<HTMLLIElement>(null);
	// The strip mounts inside the dialog's portal. Reveal the selected slot on
	// mount and after moves without stealing focus from the caller's control.
	// biome-ignore lint/correctness/useExhaustiveDependencies: the current index is the signal to reveal the new ref.
	useLayoutEffect(() => {
		activeSlot.current?.scrollIntoView?.({
			block: "nearest",
			inline: "nearest",
		});
	}, [index]);
	return (
		<div className="flex min-w-0 flex-col items-center gap-1">
			{/* ImageLightbox already announces position. Keep the visible copy
			    compact enough for its reserved bottom lane, even with a scrollbar. */}
			<span
				aria-hidden="true"
				data-bridge-gallery-position=""
				className="max-w-full truncate rounded-full bg-surface px-2 text-body-sm text-ink tabular-nums"
			>
				{groupPositionLabel(index, images.length)}
			</span>
			<ul
				/* biome-ignore lint/a11y/noRedundantRoles: WebKit drops the implicit list role when list markers are suppressed. */
				/* biome-ignore lint/a11y/useSemanticElements: this is already the semantic ul; the explicit role preserves the count in WebKit. */
				role="list"
				aria-label={t("ui.chat.canonical.lightbox.filmstrip_aria", {
					count: images.length,
					count_display: formatNumber(images.length),
				})}
				data-bridge-gallery-filmstrip=""
				// Keep the overlay scrollbar below the thumbnail and its focus outline.
				className="flex max-w-full items-center gap-2 overflow-x-auto overscroll-x-contain px-2 pt-1 pb-4"
			>
				{images.map((entry, slot) => {
					const current = slot === index;
					const src = sourceFor(entry);
					const label = t("ui.chat.canonical.lightbox.show_image", {
						index: slot + 1,
						count: images.length,
					});
					const Glyph = entry.source === "file" ? FileImage : ImageIcon;
					return (
						<li
							key={entry.key}
							ref={current ? activeSlot : undefined}
							className={cn(
								"flex shrink-0 scroll-mx-1 rounded-sm",
								current && "ring-1 ring-ink",
							)}
						>
							<Button
								type="button"
								variant="ghost"
								aria-label={label}
								aria-current={current ? "true" : undefined}
								title={label}
								onClick={() => onSelect(entry.key)}
								className="relative h-11 w-18 overflow-hidden rounded-sm bg-media-surface p-0 text-ink"
							>
								<Glyph aria-hidden="true" />
								<span aria-hidden="true" className="tabular-nums">
									{formatNumber(slot + 1)}
								</span>
								{src && (
									<img
										key={src}
										src={src}
										alt=""
										className="pointer-events-none absolute inset-0 size-full object-cover"
										// Keep the numbered control if Chromium cannot decode the blob.
										onError={(event) => {
											event.currentTarget.hidden = true;
										}}
									/>
								)}
							</Button>
						</li>
					);
				})}
			</ul>
		</div>
	);
}
