import brandMark from "@assets/brand-mark.png";
import { cn } from "@shared/lib/utils";
import type { CSSProperties, FC } from "react";

/**
 * The in-app mark keeps its historical bubble: a filled disc with the figure
 * knocked out of it. The launcher icon uses the bare figure on white instead.
 *
 * WHY THE BUBBLE AND NOT THE BARE GLYPH. Design round 1's N2 replaced the sidebar's
 * icon with the bare line figure because the old icon was a near-WHITE disc -
 * the brightest object in a dark column. The operator's call on the preview
 * (2026-09-24) was the other half of that trade: "have the version of the icon in
 * the bubble not on its own, I think that looks better". So the disc comes back,
 * and N2's complaint is answered by where its COLOUR comes from rather than by
 * dropping the shape: the disc is painted with an ink ROLE (`tone`), never with a
 * fixed white, so it reads at the weight of the text beside it in every one of the
 * 59 palettes (light on the dark palettes, dark on the light ones).
 *
 * HOW, AND THE CONSTRAINT THAT DECIDES IT. Two mask layers composited with
 * `exclude`: a full-box layer (the disc, clipped round by `rounded-full`) minus the
 * figure (`brand-mark.png`, the same trimmed artwork the bare glyph used). The
 * figure is therefore a HOLE, and whatever ground the mark sits on shows through it
 * - `surface` in the sidebar, `canvas` on the empty state - with no second colour
 * to choose per surface and no per-theme asset. A two-element version (a disc span
 * with a masked span inside it) would need the figure painted in the ground's role,
 * which is a different role at each call site and wrong the moment the mark sits
 * on a selected or hovered row. `mask-composite` is standard in the Chromium this
 * app pins (Electron 44), and the `-webkit-` spelling is `xor` for the same
 * operation.
 *
 * THE FIGURE'S SCALE follows the original disc artwork: the figure's bounding
 * box was 507 of the disc's 1024 px, so it is centred at 50% of the disc's height.
 *
 * ONE COMPONENT for every place the mark leads a surface (the sidebar's brand row,
 * its collapsed 56px strip, and the empty chat's greeting). In an engraving the
 * surrounding stipple supplies the bubble as negative space rather than solid
 * fill. That uses the same figure artwork, printed with ink instead of knocked out.
 */
type BrandMarkProps = {
	/** Tailwind size class for the disc, e.g. `size-6`. */
	className?: string;
	/**
	 * The ink role that paints the disc. `ink` where the mark sits beside the
	 * wordmark at text weight; `ink-muted` where it is decoration above a greeting
	 * that carries the screen's loudest ink (§H).
	 */
	tone?: "ink" | "ink-muted";
	/** The surrounding engraving supplies the bubble; all other surfaces use the disc. */
	treatment?: "badge" | "engraved";
	/**
	 * The accessible name, or none. Unnamed marks are `aria-hidden`: every current
	 * site has visible text beside it that already says "Local Operator" or means it.
	 */
	label?: string;
};

const TONE_CLASS: Record<NonNullable<BrandMarkProps["tone"]>, string> = {
	ink: "bg-ink",
	"ink-muted": "bg-ink-muted",
};

/*
 * Static, so changes to size/ink don't rebuild either mask.
 */
const DISC_MINUS_FIGURE: CSSProperties = {
	maskImage: `linear-gradient(#000, #000), url(${brandMark})`,
	WebkitMaskImage: `linear-gradient(#000, #000), url(${brandMark})`,
	maskSize: "100% 100%, auto 50%",
	WebkitMaskSize: "100% 100%, auto 50%",
	maskRepeat: "no-repeat",
	WebkitMaskRepeat: "no-repeat",
	maskPosition: "center",
	WebkitMaskPosition: "center",
	maskComposite: "exclude",
	WebkitMaskComposite: "xor",
};

const PRINTED_FIGURE: CSSProperties = {
	mask: `url(${brandMark}) center / contain no-repeat`,
};

export const BrandMark: FC<BrandMarkProps> = ({
	className,
	tone = "ink",
	treatment = "badge",
	label,
}) => (
	<span
		role={label ? "img" : undefined}
		aria-label={label}
		aria-hidden={label ? undefined : true}
		data-brand-mark=""
		className={cn(
			"inline-block shrink-0",
			treatment === "badge" && "rounded-full",
			TONE_CLASS[tone],
			className,
		)}
		style={treatment === "engraved" ? PRINTED_FIGURE : DISC_MINUS_FIGURE}
	/>
);
