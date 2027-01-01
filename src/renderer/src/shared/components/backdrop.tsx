import { useMediaQuery } from "@shared/hooks/use-media-query";
import { cn } from "@shared/lib/utils";
import { windowAttention } from "@shared/lib/window-attention";
import { useBackdropURL, useBackdrops } from "@shared/store/backdrops";
import { useSavedAppearance } from "@shared/themes/use-resolved-appearance";
import { type ReactNode, memo, useEffect, useRef, useState } from "react";
import {
	type BackdropTarget,
	type ResolvedBackdrop,
	type ResolvedEffect,
	resolveBackdrop,
} from "../../../../shared/backdrops";
import { mountBackdropEffect } from "./backdrop-effect";

const Effect = memo(function Effect({
	type,
	color,
	density,
	speed,
	size,
	characters,
	still,
}: ResolvedEffect & { still: boolean }) {
	const canvas = useRef<HTMLCanvasElement>(null);
	// Depend on the recipe's scalar inputs only. Two assignments deserialized
	// from the same settings have different object identities. Neither that
	// nor a change in opacity should reset the clock (or allocate a new canvas).
	useEffect(() => {
		if (canvas.current)
			return mountBackdropEffect(
				canvas.current,
				{ type, color, density, speed, size, characters },
				still,
			);
	}, [type, color, density, speed, size, characters, still]);
	return <canvas ref={canvas} className="size-full text-accent" />;
});

// Chromium plays animated GIFs, WebP and PNG even with all CSS animations
// disabled. Snapshot the first frame once for reduced motion. Keep the
// snapshot clipped to the viewport even for a large source image.
function StillImage({ url, tile }: { url: string; tile: boolean }) {
	const ref = useRef<HTMLCanvasElement>(null);
	useEffect(() => {
		const canvas = ref.current;
		if (!canvas) return;
		const image = new Image();
		const paint = () => {
			const ctx = canvas.getContext("2d");
			if (!ctx || !image.naturalWidth || !image.naturalHeight) return;
			const width = canvas.clientWidth;
			const height = canvas.clientHeight;
			if (!width || !height) return;
			const scale = Math.min(
				window.devicePixelRatio,
				Math.sqrt(2_100_000 / (width * height)),
			);
			canvas.width = Math.floor(width * scale);
			canvas.height = Math.floor(height * scale);
			ctx.scale(scale, scale);
			if (tile) {
				const pattern = ctx.createPattern(image, "repeat");
				if (pattern) {
					ctx.fillStyle = pattern;
					ctx.fillRect(0, 0, width, height);
				}
			} else {
				const fit = Math.max(
					width / image.naturalWidth,
					height / image.naturalHeight,
				);
				const w = image.naturalWidth * fit;
				const h = image.naturalHeight * fit;
				ctx.drawImage(image, (width - w) / 2, (height - h) / 2, w, h);
			}
		};
		const resize = new ResizeObserver(paint);
		image.onload = () => {
			paint();
			resize.observe(canvas);
		};
		image.src = url;
		return () => {
			image.onload = null;
			resize.disconnect();
		};
	}, [url, tile]);
	return <canvas ref={ref} className="size-full" />;
}

function Loop({ url, still }: { url: string; still: boolean }) {
	const ref = useRef<HTMLVideoElement>(null);
	useEffect(() => {
		const video = ref.current;
		if (!video) return;
		const sync = () => {
			if (still || document.hidden || !windowAttention.attended())
				video.pause();
			else
				void video.play().catch(() => {
					/* A rejected autoplay leaves the first frame. */
				});
		};
		sync();
		const unsubAttention = windowAttention.subscribe(sync);
		document.addEventListener("visibilitychange", sync);
		return () => {
			unsubAttention();
			document.removeEventListener("visibilitychange", sync);
			video.pause();
		};
	}, [still]);
	return (
		<video
			ref={ref}
			src={url}
			muted
			loop
			playsInline
			preload="auto"
			disablePictureInPicture
			className="size-full object-cover"
		/>
	);
}

// React 18 drops an unknown boolean prop. Set the native inert attribute
// on mount so decoration can never become a keyboard stop or media target.
function markInert(node: HTMLDivElement | null) {
	node?.setAttribute("inert", "");
}

/**
 * One non-interactive layer behind the content of a relative, isolated
 * surface. Used in both Appearance previews and the live chat. The parent
 * already paints the theme ground, including its optional Window glass.
 */
export function BackdropLayer({
	backdrop,
	mediaUrl,
	transition = false,
	fadingOut = false,
}: {
	backdrop: ResolvedBackdrop;
	mediaUrl?: string;
	transition?: boolean;
	fadingOut?: boolean;
}) {
	const { source, opacity } = backdrop;
	const still = useMediaQuery("(prefers-reduced-motion: reduce)");
	const forced = useMediaQuery("(forced-colors: active)");
	// A hidden background must not read a local video or allocate a blob URL.
	const saved = useBackdropURL(
		!forced && opacity > 0 && !mediaUrl && source.kind === "media"
			? source.id
			: undefined,
	);
	const url = mediaUrl ?? saved;
	if (
		forced ||
		source.kind === "none" ||
		source.kind === "theme" ||
		opacity === 0
	)
		return null;
	let content: ReactNode;
	if (source.kind === "effect") {
		content = <Effect {...source.effect} still={still} />;
	} else if (!url?.startsWith("blob:")) return null;
	else if (source.type === "video")
		content = <Loop key={url} url={url} still={still} />;
	else if (still)
		content = <StillImage key={url} url={url} tile={source.fit === "tile"} />;
	else
		content = (
			<div
				className="size-full"
				style={{
					backgroundImage: `url("${url}")`,
					...(source.fit === "tile"
						? {}
						: {
								backgroundPosition: "center",
								backgroundSize: "cover",
								backgroundRepeat: "no-repeat",
							}),
				}}
			/>
		);
	return (
		<div
			data-lo-backdrop={
				source.kind === "effect" ? source.effect.type : source.type
			}
			aria-hidden="true"
			ref={markInert}
			className={cn(
				"pointer-events-none absolute inset-0 -z-10 overflow-hidden select-none [contain:strict] transform-gpu",
				// Only the workspace changes screens. The visibility slider in
				// Settings must track the pointer immediately in both previews.
				transition &&
					"motion-safe:transition-opacity motion-safe:duration-1000 motion-safe:ease-in-out",
			)}
			style={{ opacity: fadingOut ? 0 : opacity / 100 }}
		>
			{content}
		</div>
	);
}

export const WorkspaceBackdrop = memo(function WorkspaceBackdrop({
	target,
}: { target: BackdropTarget }) {
	const settings = useBackdrops();
	const { appearance, savedBase } = useSavedAppearance();
	const backdrop = resolveBackdrop(
		settings,
		target,
		savedBase ?? appearance.themeName,
	);
	// On first send keep the outgoing layer through its opacity transition,
	// including when active chats are solid. Settings edits (Off in particular)
	// are immediate. Equal sources retain one canvas and its running clock.
	const reduced = useMediaQuery("(prefers-reduced-motion: reduce)");
	const [last, setLast] = useState({ target, backdrop });
	const [outgoing, setOutgoing] = useState<ResolvedBackdrop>();
	if (
		last.target !== target ||
		last.backdrop.source !== backdrop.source ||
		last.backdrop.opacity !== backdrop.opacity
	) {
		const fade =
			!reduced &&
			last.target === "newChat" &&
			target === "chat" &&
			last.backdrop.opacity > 0 &&
			last.backdrop.source.kind !== "none" &&
			(!backdrop.opacity ||
				JSON.stringify(last.backdrop.source) !==
					JSON.stringify(backdrop.source));
		setLast({ target, backdrop });
		setOutgoing(fade ? last.backdrop : undefined);
	}
	useEffect(() => {
		if (!outgoing) return;
		const timeout = setTimeout(() => setOutgoing(undefined), 1000);
		return () => clearTimeout(timeout);
	}, [outgoing]);
	if (!outgoing && (backdrop.source.kind === "none" || !backdrop.opacity))
		return null;
	return (
		<>
			{outgoing && !reduced && (
				<BackdropLayer
					key={JSON.stringify(outgoing.source)}
					backdrop={outgoing}
					transition
					fadingOut
				/>
			)}
			{backdrop.opacity > 0 && backdrop.source.kind !== "none" && (
				<BackdropLayer
					key={JSON.stringify(backdrop.source)}
					backdrop={backdrop}
					transition
				/>
			)}
		</>
	);
});
