/**
 * The designed states of an image attachment.
 *
 * An `<img>` on its own has three failure modes the conversation surface kept
 * hitting, and none of them was designed:
 *
 *  1. **Broken.** A missing or unreadable source falls back to the browser's
 *     torn-page glyph plus the alt text, drawn at the OS's own colours. It is
 *     the single loudest piece of chrome the app could accidentally render.
 *  2. **Tiny.** A pasted 8x6 image drew at 8x6 physical pixels — a speck at the
 *     top of a message bubble that reads as damage rather than as content.
 *  3. **Reflow.** With no reserved box, the message jumps by the image's height
 *     the moment it decodes, and in a `column-reverse` list that yanks the
 *     text the reader is on.
 *
 * The frame fixes all three the way Slack, Notion and Things do: a reserved
 * box on the recessed ground, the picture contained inside it, a quiet
 * placeholder while it decodes, and a *legible sentence* if it never arrives.
 * The frame never collapses below `min-h-16`, so an 8px image is a small
 * picture centred in a tile rather than a speck.
 *
 * No spinner while loading. A local file decodes in a frame or two and a
 * spinner would flash; the recessed ground already says "something belongs
 * here". A DURABLE picture is different: its bytes come over IPC, main, HTTP
 * and the daemon, and the operator read the bare well that waited for them as
 * "an empty black square". `ReservedAttachment` is the answer for that wait:
 * the same box, at the size the picture will take, with a pulsing fill that
 * steps UP off the well the way every other loading slot in the app steps off
 * its ground (`AttachmentPlaceholderFill`).
 */

import { Spinner } from "@shared/components/common/spinner";
import { isolateLtr, t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { ImageOff, RotateCw } from "lucide-react";
import {
	type ComponentPropsWithoutRef,
	type ReactNode,
	useEffect,
	useRef,
} from "react";

/**
 * Take focus once on mount when asked: a Retry press swaps the pressed button
 * for the waiting state and back, and each swap would otherwise drop keyboard
 * focus to the document (UX round 2, U2-2). `preventScroll`, because the
 * reader did not ask to move.
 */
function useFocusOnMount<T extends HTMLElement>(enabled: boolean) {
	const ref = useRef<T>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: once per mount, by design - a later prop flip is not a new swap.
	useEffect(() => {
		if (enabled) ref.current?.focus({ preventScroll: true });
	}, []);
	return ref;
}

export type AttachmentFrameProps = {
	/**
	 * The picture, or nothing at all for a frame that only RESERVES its box - the
	 * condensed group's tile while its bytes are on their way, which is a state
	 * that has to occupy the same slot as the picture it is waiting for.
	 */
	children?: ReactNode;
	className?: string;
	/**
	 * The frame's edge.
	 *
	 * `hairline` is the decoration an illustration sits behind. `control` is for the
	 * frame that IS a control - the condensed action group's tile - and it is
	 * BORDERLESS AT REST: the operator asked for the ring to go, so the tile is a
	 * well with a 1px border that is `transparent` (reserved, so the edge appearing
	 * does not move a neighbour), and `border-control` returns on hover and on
	 * keyboard focus of the enclosing `group/tile` button - the states in which it
	 * is a control being used. Both are named groups, so the edge answers to the
	 * tile's own button and not to an outer `group` (the picture's file-actions
	 * wrapper is one).
	 *
	 * THE RESTING EXTENT IS THE FILL, AND IT CARRIES A FLOOR. With the ring gone
	 * the tile's extent at rest is its own fill, and the shared `sunken` step could
	 * not carry it: a picture whose own canvas is the page's tone has ~1.0:1
	 * against the page (the `image-tones` fixtures), the well behind it measured
	 * ~1.07:1, and as a ΔE00 step the shared well fell below 4.0 on 55 of the 59
	 * palettes - as low as 2.00 (iceberg, `neonNoir`). The `control` boundary
	 * therefore wears `mediaSurface`, the role authored for exactly this slot:
	 * `sunken` stepped away from `canvas` until the fill clears a ΔE00 4.0 floor
	 * off it (see the role's doc in the palette contract), so a page-toned
	 * picture's tile separates at rest - by the ~1px ring the well shows at a
	 * filling picture's edge and corners, and by the letterbox mats a contained
	 * portrait sits between. `border-control` remains the stronger cue and still
	 * returns where the tile is a control (hover, keyboard focus). THE RETURNING
	 * EDGE'S 3:1 IS THE GROUND'S, NOT THE FILL'S (design round 1, D1):
	 * `border-control` is asserted against the four grounds - >= 3.01 measured
	 * across the fleet, and the outer side is the side the tile's silhouette is
	 * read against - and deliberately NOT against `mediaSurface`, where it
	 * measures below 3:1 on 10 light palettes (2.78 worst, `catppuccinLatte`);
	 * no floor or claim is attached to that inner pair.
	 * `docs/evidence/chat-media-slot-fill/letterbox-hover/` carries the hovered
	 * state as a frame.
	 */
	boundary?: "hairline" | "control";
} & Omit<ComponentPropsWithoutRef<"div">, "children" | "className">;

/**
 * The reserved box every attachment picture sits in. `sunken` is the ground
 * that means "a well", which is exactly what a media slot is - and the
 * `control` boundary's well is `mediaSurface`, the role authored for it: a
 * step away from `canvas`, because there the fill IS the tile's extent (see
 * the boundary doc above). The `hairline` frame keeps the shared `sunken`.
 */
export const AttachmentFrame = ({
	children,
	className,
	boundary = "hairline",
	...rest
}: AttachmentFrameProps) => (
	<div
		className={cn(
			"flex max-w-full items-center justify-center overflow-hidden",
			"min-h-16 min-w-16 rounded-sm",
			boundary === "control"
				? [
						"bg-media-surface",
						"border border-transparent",
						"transition-colors duration-fast ease-out-quart",
						"group-hover/tile:border-control group-focus-visible/tile:border-control",
					]
				: ["border border-hairline", "bg-sunken"],
			className,
		)}
		{...rest}
	>
		{children}
	</div>
);

/**
 * The pixel box a `full`-size picture will occupy once it decodes.
 *
 * The transcript's ceiling is 240px (`PICTURE_CLASS.full` in
 * `image-attachment.tsx`), so a picture whose dimensions are known reserves
 * exactly its drawn size: the ceiling height, or its own when shorter, and the
 * width its aspect gives. One whose dimensions are NOT known (a tool's
 * screenshot carries only a digest and a mime type) reserves the ceiling at
 * 16:10 - the aspect of the displays screenshots come from, and the shape the
 * row ends up with for every landscape capture: a 1024x631 capture draws
 * 389x240, a 640x400 draws 384x240. The point of the guess is the HEIGHT: a
 * placeholder that already stands 240px tall means the picture landing moves
 * nothing below it, and a wrong width moves only the row's own right edge.
 * Before this the `full` placeholder was the frame's 64px floor stretched to
 * the column, so every picture landing pushed the transcript 176px.
 *
 * A `ReservedBox` is the PICTURE's box - the `<img>`'s drawn pixels - and the
 * frame around it is sized by `reservedFrameStyle`, which adds the frame's own
 * 1px edges. The two are kept apart because the loaded frame is
 * `border-box` and 1px wider on every side than the picture it holds: a box
 * applied straight to the frame reserved 240px OUTER and the picture then
 * landed in a 242px frame, so every landing still moved the transcript below
 * it by 2px (design review round 1, D1-2; agent review R1-1: 366 -> 368 px).
 */
export type ReservedBox = { width: number; height: number };

const FULL_CEILING_PX = 240;
export const DEFAULT_FULL_RESERVED_BOX: ReservedBox = {
	width: 384,
	height: FULL_CEILING_PX,
};

/**
 * The frame's edge on BOTH sides of the picture: `AttachmentFrame` draws a 1px
 * `border` whatever its boundary (the `control` well's is transparent but
 * still occupies the pixel, so the edge appearing on hover does not move a
 * neighbour). Spelled once, because the reserved frame and the decoding frame
 * both have to add exactly what the loaded frame adds.
 */
export const ATTACHMENT_FRAME_EDGE_PX = 2;

export function reservedBoxFor(
	width: number | null | undefined,
	height: number | null | undefined,
): ReservedBox {
	if (!width || !height || width <= 0 || height <= 0)
		return DEFAULT_FULL_RESERVED_BOX;
	const drawnHeight = Math.min(FULL_CEILING_PX, height);
	return {
		width: Math.round((width * drawnHeight) / height),
		height: drawnHeight,
	};
}

/**
 * The inline size of a `border-box` frame that will hold `box` as its picture:
 * the picture plus the frame's edges, so the OUTER height a reserved frame
 * stands at is the outer height the loaded frame will stand at (a 240px
 * picture: 242 reserved, 242 loaded) and the rows below never move.
 */
export function reservedFrameStyle(box: ReservedBox): {
	width: number;
	height: number;
} {
	return {
		width: box.width + ATTACHMENT_FRAME_EDGE_PX,
		height: box.height + ATTACHMENT_FRAME_EDGE_PX,
	};
}

/**
 * The quiet loading fill. Shared by the reserved box (before the bytes arrive)
 * and by `ImageAttachment` (while a painted `<img>` decodes), so the two stages
 * are one placeholder to the eye.
 *
 * `elevated`, NOT the shared `Skeleton` and not the frame's own ground, and
 * the reason is measured (design review round 1, D1-1). The fill sits INSIDE
 * a well - `mediaSurface` in a tile, `sunken` in the flow - and the shared
 * `Skeleton` paints `placeholder` (= `sunken`), which is the well's own step:
 * against `mediaSurface` it is ΔE00 0.00 in `ayuMirage` and under 3.0 on all
 * 59 palettes, and against `sunken` it is 0.00 everywhere, so the pulse moved
 * a colour over itself and the thumbnail's placeholder was pixel-identical to
 * the empty well it replaced. The fix the Skeleton's own doc implies - a step
 * the reader is meant to SEE, taken 0.7 of the way at the pulse's floor - has
 * to step away from the well, and inside a well the step goes UP: `elevated`
 * is ΔE00 >= 6.07 off `sunken` and >= 7.60 off `mediaSurface` at rest across
 * the fleet (`PERCEPTIBLE`, contract-tables), and at the pulse's 0.7 floor the
 * composite is still >= 4.15 / 5.39 off the well - above the 2.81 the shared
 * Skeleton reaches at its own floor. The brand pair: dark 6.08 / 7.12 at the
 * floor, light 4.83 / 5.94.
 *
 * A plain `div` rather than `<Skeleton>` because the Skeleton's
 * `data-glass-placeholder` marker is what lets covered glass swap any
 * skeleton to an 8% ink wash, so an opaque bar cannot punch a hole through a
 * translucent pane. This fill is never on the pane: it is inside an OPAQUE
 * well (the frame keeps its solid ground on glass; it carries no
 * `data-glass-well`), so the wash would only make the step vanish there
 * (measured ΔE00 1.67 between pulse extremes) for no hole it was preventing.
 * The pulse is the shared `animate-pulse-visible` - the 0.7 floor and the
 * end-opaque keyframe the reduced-motion cap parks on - exactly as the
 * image-generation card's progress blip and the console blip use it.
 *
 * `data-attachment-placeholder` is for the rigs: the fill has no text and no
 * picture, so a measurement can only find it by a marker.
 */
export const AttachmentPlaceholderFill = () => (
	<div
		aria-hidden="true"
		className="absolute inset-0 animate-pulse-visible bg-elevated"
		data-attachment-placeholder=""
	/>
);

export type ReservedAttachmentProps = {
	/** `thumbnail` reserves the strip's fixed slot; `full` reserves `box`. */
	size: "full" | "thumbnail";
	/** The `full` box. Ignored for a thumbnail, whose slot is fixed. */
	box?: ReservedBox;
	className?: string;
} & Omit<ComponentPropsWithoutRef<"div">, "children" | "className" | "style">;

/**
 * A reserved box for a picture whose bytes are on their way.
 *
 * The thumbnail reserves its EXACT slot, because the tile's box is fixed by
 * construction (115x76 inside a 1px border: 117x78) and that is what makes the
 * first paint free - and the three places that spell that number (`PICTURE_CLASS`,
 * this, the compact receipt) must move together. The `full` size reserves the
 * box the picture will draw into (`reservedBoxFor`) plus the frame's own
 * edges (`reservedFrameStyle`: a 240px picture is a 242px frame), clamped to
 * the column.
 *
 * It carries `data-attachment-reserved` for the rigs, the way `data-fold-media`
 * is carried: the box has no picture and no text, so a test can only tell it
 * from the receipt by a marker that states which STATE it is.
 */
export const ReservedAttachment = ({
	size,
	box = DEFAULT_FULL_RESERVED_BOX,
	className,
	...rest
}: ReservedAttachmentProps) => (
	<AttachmentFrame
		boundary={size === "thumbnail" ? "control" : "hairline"}
		className={cn(
			"relative",
			size === "thumbnail" ? "h-[78px] w-[117px]" : "max-w-full",
			className,
		)}
		style={size === "full" ? reservedFrameStyle(box) : undefined}
		data-attachment-reserved=""
		{...rest}
	>
		<AttachmentPlaceholderFill />
	</AttachmentFrame>
);

export type BrokenAttachmentProps = {
	/** Shown so the reader knows *which* attachment failed. */
	name: string;
	/**
	 * Whether the receipt is drawn in a TILE rather than in the flow.
	 *
	 * The condensed action group's strip is one 78px tile tall by construction, so the
	 * prose form of this receipt (`w-fit`, a sentence) cannot live in it: it would
	 * blow the strip's own height budget for the one state that has no picture to
	 * show. Compact keeps the receipt boundable - the same 117x78 slot a working
	 * tile occupies, the same control edge - and keeps it NAMEABLE by carrying the
	 * name and the sentence as one `aria-label`, so a reader is told which
	 * attachment failed rather than being shown an unlabelled icon.
	 */
	compact?: boolean;
	/**
	 * WHICH sentence says what failed (a catalogue key, never English).
	 *
	 * A parameter because the callers know different amounts, and a single
	 * sentence cannot be true for all of them. `BrokenAttachment`'s original caller
	 * is the LEGACY message view, which reads image FILE PATHS off disk: for it, a
	 * failed read really is usually a name that moved, so `moved` is the honest
	 * default. A canonical image is not a path at all - it is a digest in a
	 * content-addressed store - and asserting the moved/renamed/deleted cause there
	 * is asserting something the reader cannot know (the store is written by the
	 * app and pruned by the app; a missing digest means a pruned or never-written
	 * entry, and the route's 404 does not say which). That is why the canonical
	 * callers override it with `unavailable`, and a video or audio row with
	 * `media_unavailable` (the same fact with the player's verb, "played" for
	 * "displayed": design spec §4, V7, the only copy delta the video seam adds).
	 *
	 * Each is ONE WHOLE sentence with the name inside it (`{name}` is isolated for
	 * RTL by `isolateLtr`), because "<name> <predicate>" glued in code cannot be
	 * reordered by a language that does not open a sentence with a file name. The
	 * visible text, the tooltip and the accessible name are the same message.
	 */
	kind?: BrokenAttachmentKind;
	className?: string;
};

/**
 * The three receipts a broken attachment can show.
 *
 * `moved`: the cause a legacy on-disk path usually has. `unavailable`: what a
 * digest-backed row can honestly say when its bytes do not arrive - it states the
 * fact (the read failed) and stops, because the two causes the wire can produce
 * (an entry the store never held, one it pruned) are indistinguishable from a
 * 404 and no "may have" clause makes a cause this code cannot observe honest.
 * `media_unavailable`: the same fact for a video or audio row, in the player's
 * material verb; the two players share one sentence deliberately, because the
 * differing word is the VERB ("played" for both) and a second sentence that
 * differed would be two spellings of one fact.
 */
export type BrokenAttachmentKind =
	| "moved"
	| "unavailable"
	| "media_unavailable";

const brokenAttachmentText = (
	kind: BrokenAttachmentKind,
	name: string,
): string => {
	/* The name is a file name: LTR content inside a sentence that may be RTL. */
	const shown = isolateLtr(name);
	switch (kind) {
		case "unavailable":
			return t("ui.chat.attachments.broken_unavailable", { name: shown });
		case "media_unavailable":
			return t("ui.chat.attachments.broken_media_unavailable", {
				name: shown,
			});
		default:
			return t("ui.chat.attachments.broken_moved", { name: shown });
	}
};

/**
 * What the reader sees instead of a torn-page glyph.
 *
 * Voice rule: what happened, what it means, what to do. The name says which
 * file, the sentence says the app could not read it and why that usually
 * happens. It is the neutral ground rather than a `danger` wash — a file that
 * moved is not an error the user made, and painting it red would put it above
 * the agent's own output in the § 7 hierarchy.
 *
 * THE WHOLE SENTENCE IS ONE PLAIN MUTED RUN, the name included. The name used to
 * sit in its own monospace span, which is a file-name treatment; but the name a
 * user attachment passes here is very often the generic "Attached image" label
 * (a picture that travelled with no file name), and setting a noun phrase in
 * mono reads as if it were a file name. It also could not survive translation:
 * the sentence is one message so a language can reorder it, and a styled span
 * would need the message split around the name. Design accepted this (round 1,
 * D3). The name is still bidi-isolated inside the sentence (`isolateLtr`).
 */
export const BrokenAttachment = ({
	name,
	kind = "moved",
	className,
	compact = false,
}: BrokenAttachmentProps) => {
	// Subscribed so a live language switch repaints a receipt already on screen.
	useI18nLocale();
	const message = brokenAttachmentText(kind, name);
	return compact ? (
		<div
			className={cn(
				/*
				 * The TILE's own measured box (117x78), spelled in pixels: a working tile
				 * is that size because its picture sets a 115x76 content box and the frame
				 * adds its own 1px border, so the receipt has to match the TOTAL or the slot
				 * would change size exactly when a picture fails. `h-[76px] w-[115px]` here
				 * would be the 115x76 content box and not the 117x78 total - 2px off in both
				 * directions - and `box-content` measured as a class with no effect in
				 * the render, so the numbers the tile actually has are the honest ones.
				 *
				 * IT KEEPS ITS EDGE while a working tile does not, and it keeps the shared
				 * `sunken` fill while a working tile wears `mediaSurface`: a card in a STATE
				 * keeps its edge because the state is the information, the receipt has no
				 * picture to give it an extent - its only content is a `size-4` glyph - and
				 * the fill role's trade (the fill as the whole boundary) does not apply to
				 * it. Adopting the fill anyway would put the glyph's `ink-dim` under its
				 * 5.0:1 floor on several light palettes (4.63:1 worst, `catppuccinLatte`),
				 * so the receipt stays on the shared well. It is also not a tab stop
				 * (`role="img"`).
				 */
				"flex h-[78px] w-[117px] items-center justify-center rounded-sm border border-control bg-sunken",
				className,
			)}
			/*
			 * The whole receipt as one name: the icon says nothing on its own, and the
			 * alternative (visible prose in a 78px strip) is the state this pass is
			 * about - a tile with no boundary to read. `role="img"` rather than a bare
			 * div because the box IS the picture that failed, and that is what a
			 * reader gets to walk past.
			 */
			role="img"
			aria-label={message}
			/*
			 * The title is the SAME sentence for the pointer reader: at 78px there is no
			 * room for it as prose and the glyph alone reads as "still loading", so the
			 * tooltip is the only way to reach the reason without a screen reader (UX
			 * round 1, U5). The count clause still counts this picture - the run DID
			 * produce it; what failed is this reader's copy, and that is what the
			 * sentence says.
			 */
			title={message}
		>
			<ImageOff className="size-4 shrink-0 text-ink-dim" aria-hidden={true} />
		</div>
	) : (
		<div
			className={cn(
				"flex w-fit max-w-full items-center gap-2.5 rounded-sm border border-hairline bg-sunken px-3 py-2",
				className,
			)}
		>
			<ImageOff className="size-4 shrink-0 text-ink-dim" aria-hidden={true} />
			<span className="min-w-0 text-body-sm text-ink-muted">{message}</span>
		</div>
	);
};

/**
 * The receipt for a PEER-held attachment whose owner did not answer through
 * the whole backoff (`AttachmentSource` `retryable`).
 *
 * The same box as `BrokenAttachment` - the same 117x78 tile when compact, the
 * same sunken well in the flow - so a slot does not change size between the
 * two states, but it is a BUTTON: the bytes exist on a device that may come
 * back, and the reader's click starts a fresh fetch cycle. The glyph is the
 * retry arrow rather than the torn picture, because the picture is not gone,
 * and the compact tile captions it "Retry" (design round 1, D1-2): a lone
 * arrow beside loaded pictures read as "still loading".
 *
 * `device` names the owner when the transcript knows it, in the sentence every
 * remote surface shares (U1-6); without it, the device-less fragment.
 */
export const RetryableAttachment = ({
	name,
	onRetry,
	className,
	compact = false,
	device = null,
	focusOnMount = false,
}: {
	name: string;
	onRetry: () => void;
	className?: string;
	compact?: boolean;
	device?: string | null;
	/** Mounting after this tile's own Retry press: keep the reader's focus here. */
	focusOnMount?: boolean;
}) => {
	const focusRef = useFocusOnMount<HTMLButtonElement>(focusOnMount);
	const sentence = device
		? t("ui.canvas.files.remoteUnreachable", { device })
		: null;
	const detail = sentence ?? t("ui.chat.attachments.owner_unreachable");
	const action = t("ui.chat.attachments.retry_fetch");
	return compact ? (
		<button
			ref={focusRef}
			type="button"
			onClick={(event) => {
				// A tile sits inside a clickable fold; retrying must not open it.
				event.stopPropagation();
				onRetry();
			}}
			className={cn(
				"flex h-[78px] w-[117px] flex-col items-center justify-center gap-1 rounded-sm border border-control bg-sunken hover:bg-row-hover",
				className,
			)}
			aria-label={`${name} ${detail} ${action}`}
			title={`${name} ${detail} ${action}`}
			data-attachment-retryable=""
		>
			<RotateCw className="size-4 shrink-0 text-ink-dim" aria-hidden={true} />
			<span className="text-ink-muted text-meta" aria-hidden={true}>
				{action}
			</span>
		</button>
	) : (
		<div
			className={cn(
				"flex w-fit max-w-full items-center gap-2.5 rounded-sm border border-hairline bg-sunken px-3 py-2",
				className,
			)}
			data-attachment-retryable=""
		>
			<RotateCw className="size-4 shrink-0 text-ink-dim" aria-hidden={true} />
			<span className="min-w-0 text-body-sm text-ink-muted">
				<span className="truncate font-mono text-ink text-mono-sm">{name}</span>
				{sentence ? (
					<>
						<span aria-hidden={true}> · </span>
						{sentence}
					</>
				) : (
					` ${detail}`
				)}
			</span>
			<button
				ref={focusRef}
				type="button"
				onClick={(event) => {
					event.stopPropagation();
					onRetry();
				}}
				className="shrink-0 rounded-sm px-1 text-accent text-body-sm hover:underline"
			>
				{action}
			</button>
		</div>
	);
};

/**
 * The waiting state of a PEER-held attachment whose owner has answered 504 at
 * least once (`AttachmentSource` `resolving` + `pending`).
 *
 * Seconds, not a frame: the backoff runs up to 30 s, so the bare reserved box
 * read as "broken" (UX round 1, U1-1) and, in the flow, as an empty text field
 * the width of the column (design D1-3). It keeps the slot's own box - the
 * 117x78 tile when compact, a fitted sunken well otherwise - and centres the
 * shared spinner with "Fetching from <device>…". The tile has no room for the
 * sentence, so it carries it as its name and `title`.
 *
 * A VIDEO well reserves the player's box (design round 2, D2-2): a 38 px pill
 * that grew ~200 px when the clip landed pushed the transcript down. Its
 * aspect is unknown until the bytes arrive, so it reserves 16:9 at the player's
 * 240 px ceiling (`canonical-video`'s `max-h-[240px]`), the largest box a 16:9
 * clip takes there.
 *
 * `focusOnMount` (U2-2): after a Retry press the wait takes focus
 * (`tabIndex={-1}`: reachable by script, not a Tab stop), so the keyboard
 * reader is not dropped to the document while the owner is asked again.
 */
export const PendingAttachment = ({
	device,
	compact = false,
	video = false,
	focusOnMount = false,
}: {
	device: string;
	compact?: boolean;
	video?: boolean;
	focusOnMount?: boolean;
}) => {
	const focusRef = useFocusOnMount<HTMLOutputElement>(focusOnMount);
	const label = t("ui.canvas.files.remoteFetching", { device });
	const focusProps = focusOnMount
		? { ref: focusRef, tabIndex: -1, "aria-busy": true as const }
		: {};
	return compact ? (
		<output
			{...focusProps}
			aria-label={label}
			title={label}
			className="flex h-[78px] w-[117px] items-center justify-center rounded-sm border border-control bg-sunken"
			data-attachment-pending=""
		>
			<Spinner size="sm" className="text-ink-dim" />
		</output>
	) : video ? (
		<output
			{...focusProps}
			className="flex aspect-video w-[427px] max-w-full flex-col items-center justify-center gap-2 self-start rounded-sm border border-hairline bg-sunken px-3"
			data-attachment-pending=""
			data-attachment-pending-video=""
		>
			<Spinner size="sm" className="text-ink-dim" />
			<span className="min-w-0 max-w-full truncate text-body-sm text-ink-muted">
				{label}
			</span>
		</output>
	) : (
		<output
			{...focusProps}
			className="flex w-fit max-w-full items-center gap-2.5 rounded-sm border border-hairline bg-sunken px-3 py-2"
			data-attachment-pending=""
		>
			<Spinner size="sm" className="text-ink-dim" />
			<span className="min-w-0 truncate text-body-sm text-ink-muted">
				{label}
			</span>
		</output>
	);
};
