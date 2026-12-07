import { Spinner } from "@shared/components/common/spinner";
import {
	Button,
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
	Input,
	Tooltip,
} from "@shared/components/ui";
import { useHomeDirectory } from "@shared/hooks";
import { type WithoutParams, t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { useRecentDirectoriesStore } from "@shared/store/recent-directories-store";
import { formatDirectory as formatDirectoryWithHome } from "@shared/utils/path-utils";
import type { LucideIcon } from "lucide-react";
import {
	Archive,
	Book,
	ChevronDown,
	Clock,
	Database,
	Download,
	FileText,
	Folder,
	FolderOpen,
	FolderTree,
	HardDrive,
	House,
	Image as ImageIcon,
	Laptop,
	Monitor,
	Music,
	Network,
	Package,
	PackageOpen,
	Pencil,
	Server,
	Users,
	Video,
	X,
} from "lucide-react";
import {
	forwardRef,
	memo,
	useCallback,
	useEffect,
	useId,
	useImperativeHandle,
	useMemo,
	useRef,
	useState,
} from "react";
import type { MoveCommitOutcome } from "../move-session";

/**
 * Props for the DirectoryIndicator component
 *
 * The chip is a CONTROLLED input: it renders the directory it is given and
 * reports a chosen one back. It deliberately owns no write path of its own.
 *
 * It used to take an `agentId` and PATCH the legacy agents REST API itself,
 * which quietly could not work from the composer: the id threaded in there is
 * a 12-hex canonical session id or a draft key, never an agent UUID, so the
 * write went to the wrong resource with the wrong key. Handing the write back
 * to the caller lets each mount site use the path that actually exists for it
 * - `setCwd` on a draft session here. The create-file dialog does NOT hold an
 * agent UUID either (its `agentId` is the same session id), so it mounts this
 * chip read-only rather than owning a second write path that 404s.
 */

/**
 * The chip's write path, which is one of exactly two things - and they differ in
 * more than where the request goes.
 *
 *  - `stage` sets the directory a session that does NOT exist yet will be
 *    created in. Nothing is in force until `sessions.create`, so the only
 *    evidence a commit produced is the client's own check of the path, and that
 *    is what the chip's announcement and its recents list are allowed to use.
 *  - `move` moves a LIVE session's runtime. Here the backend answers with a
 *    receipt, so the receipt decides what is said and what is remembered: a
 *    refusal must never be announced as "working directory set to" (design
 *    review D3 / UX U1) and a directory a move refused must never become a
 *    one-click recent (UX U7).
 *
 * One prop holding both, rather than an `onChangeDirectory` plus a second
 * optional "and here is what it answered", because the two answers must not be
 * able to disagree: a caller that passed both would be describing one control
 * with two write paths, and the chip would have to pick.
 */
export type DirectoryWritePath =
	| { kind: "stage"; commit: (path: string) => void }
	| { kind: "move"; commit: (path: string) => Promise<MoveCommitOutcome> };

type DirectoryIndicatorProps = {
	/**
	 * Directory to display. Undefined renders the "not set" affordance, which
	 * is a real reachable state: the empty string is a legal value of the
	 * store's staged cwd, and the caller passes `undefined` for it rather than
	 * unmounting this component. See `LABEL` below for why that matters.
	 */
	currentWorkingDirectory?: string;
	/** A known remote working directory must not be shortened against this device's home. */
	abbreviateHome?: boolean;
	/**
	 * Where a chosen directory goes. Omit to render read-only: the chip then shows
	 * the directory and explains, via `readOnlyReason`, why it cannot be changed
	 * here rather than offering a control that would silently fail.
	 */
	writePath?: DirectoryWritePath;
	/** Panel styling for the interactive trigger, including when no path is set. */
	tooltipClassName?: string;
	/** Tooltip shown when `writePath` is absent. */
	readOnlyReason?: string;
	/**
	 * A move is in flight for THIS session: the chip is painting a directory the
	 * backend has not confirmed yet.
	 *
	 * It changes the chip's pixels, and it has to: the chip is the surface the
	 * user is looking at, and the pointer that chose the directory is no longer on
	 * it, so a state carried only by a tooltip is a state nobody sees (design
	 * review D2 - the pending and settled chips were byte-identical apart from the
	 * path and a hover). The cue is the app's existing in-flight pattern and not a
	 * new one: the folder glyph becomes the same `Spinner` the model reading and
	 * the picker footers use, in the glyph's own 16px box so the row does not
	 * reflow. The colour is deliberately NOT stepped to `ink-dim` the way the model
	 * reading's pending value is (`session-status-strip.tsx`): on THIS chip
	 * `ink-dim` is the read-only branch's role, and a pending move would then look
	 * like the dead state.
	 *
	 * The two sentences are still the substance - they are in the tooltip, in
	 * the live region, and (since design review round 2's D11) in the chip's own
	 * LABEL slot, because under `prefers-reduced-motion` the app's stylesheet caps
	 * the spinner's animation to a single 0.01 ms iteration, so the ring lands
	 * FROZEN and the surface would otherwise carry neither motion nor words.
	 */
	pending?: boolean;
	/**
	 * Whether the backend has ACCEPTED the move in flight; see `pendingAccepted`'s
	 * paragraph on the sentence selector below.
	 *
	 * Passed rather than timed so the chip cannot claim a restart the backend has
	 * not reported. Defaults to false: a caller with no acceptance to report gets
	 * the sentence that is true from the commit.
	 */
	pendingAccepted?: boolean;
};

/** Imperative handle: how `/move` reaches the one chooser there is. */
export type DirectoryIndicatorHandle = {
	/**
	 * Focus the chip and open its menu - the bare `/move` form's whole effect.
	 *
	 * A no-op on a read-only chip, which is the honest answer rather than an
	 * exception: a caller that supports the command against a backend without the
	 * route reports the degradation sentence itself instead of opening nothing.
	 */
	openMenu: () => void;
};

type DirectoryInfo = {
	/**
	 * The entry's LABEL KEY, not its sentence. These are the shell's own folder
	 * names, offered as quick picks; keeping the English word here is what left
	 * the menu English while every surrounding label changed language, and it is
	 * why the field is `nameKey` rather than an optional translation of `name`.
	 */
	nameKey: WithoutParams;
	path: string;
	icon: LucideIcon;
};

/**
 * A path is machine voice, so it is monospace wherever it appears: in the chip,
 * in the edit field, and next to a directory name in the menu. The ink role is
 * left to each site — subdued for a label, full for the field being typed in.
 */
const PATH_TYPE = "font-mono text-mono-sm";

/**
 * Roughly the number of 12px monospace characters that fit on a recent-path
 * row of the 320px menu. Past it the row ellipsises, so that is where the
 * row earns a tooltip carrying the full path.
 */
const RECENT_PATH_TRUNCATES_AT = 42;

/**
 * The chip's path cap, from the width at which the composer can afford it.
 *
 * It is a CAP, and that is the whole of this change. It used to be a FIXED
 * 16ch column, and that was D7's answer to a real defect: with `max-w-65` alone
 * the chip's width was a function of the path's length, so a move repainted the
 * directory and the chip's neighbours shifted by the delta at the same moment
 * the runtime was restarting (design review D7: 260px against 245.9px for the
 * same fixture with a different path). But the reserved column charged every
 * session for it - a one-character path (`~`, the default) sat in a 115px column
 * (7.2px per character, measured off this DOM at a 1000px column), so the chip
 * measured 304px where the same content needs 196px - and the operator asked for
 * the chip to "not take up extra space
 * unless needed … up to the current as max width". That request supersedes D7,
 * and it is safe to grant because intrinsic width <= the old column: the chip
 * can only ever be narrower or equal, so the box ceilings below bind no harder
 * than they did and the row's worst case (the D1/D9 yield order) cannot regress.
 *
 * WHAT REPLACES D7's PROPERTY, since the observable D7 named was real. Three
 * things are unchanged and checkable in the DOM: the chip's LEFT edge is
 * invariant (it is the row's second item, after the attach button), the
 * `ms-auto` mic/send group is pinned to the row's inline-end edge, and the row's
 * total demand never grows. What moves on a path change in a live row is the
 * readings cluster - the chip's own right-hand neighbour, 2px after it (its
 * `marginInlineStart` is -6px against the row's 8px `gap-x-2`, which is what the rig
 * measures painted) - by exactly the path's own delta, capped here: `~` ->
 * `~/src/project` is ~86px (12 characters at the measured 7.2px per character,
 * not the plan's 96.4px).
 * It is a JUMP and not a slide; branding § 5 permits transitions on colour,
 * opacity and entrance transform only, so there is deliberately no width
 * transition to soften it.
 *
 * 16ch is 16 12px-monospace glyphs, a little wider than the ~13 characters the
 * old ceiling happened to leave - the second half of D6, where a thirteen-
 * character path was ellipsised in the roomiest variant because its span had one
 * pixel less than it needed. `ch` rather than a pixel value, so the cap tracks
 * whatever `--font-mono` resolves to on the platform and is stated in the unit
 * of the thing it has to fit.
 *
 * The cap is kept rather than dropped to the box ceiling: it is what keeps a
 * long path from eating the LABEL, and it is what keeps the tooltip/`aria-label`
 * truncation path reachable.
 *
 * ONE threshold, one meaning. 620px is where the composer can afford the LABEL
 * (`CHIP_LABEL`); 900px is where it can afford this cap's 16 characters. That
 * second number is not a guess: the readings cluster sits inline from 750px
 * (`CHAT_ROW_INLINE_PX`, the composer row's own measurement) and its own comment
 * measures the slack at exactly 750 as 56px for the model
 * reading, so the wider cap is held back until the row clearly has more room
 * than the label alone needed - where the design round that asked for it was
 * measuring, and where these frames are swept. Below 900px the chip keeps the
 * behaviour it shipped with: content-driven, ellipsised at the ceiling, and the
 * path still readable through the tooltip, the menu and the `aria-label`. The
 * threshold now says how much PATH the row can afford rather than whether a
 * column exists, so moving it changes the path budget - easy to erode, and the
 * reason this paragraph is here.
 *
 * The ceiling that backs the cap lives on `CHIP_BOX_INTERACTIVE` - the read-only
 * branch keeps `max-w-65` and every other class it has, because design § 3.4
 * pins that branch's markup and only its sentence may change. That branch has
 * never carried this column: it is already content-driven at a 260px ceiling,
 * which is the other half of the argument for making the editable one intrinsic.
 */
const CHIP_PATH_COLUMN = "@min-[900px]/chatcol:max-w-[16ch]";

/**
 * What a live move costs, said once - the tooltip is the only pre-commit place.
 *
 * Named rather than inlined because two arms of the chip's tooltip chain carry it
 * (the truncated-path arm and the ordinary live arm) and a sentence that exists
 * twice is how one of them starts describing a different cost.
 */
const MOVE_COST_SENTENCE = "ui.chat.directory.tooltip.move_cost";

/**
 * Which of the pending chip's two sentences is in force.
 *
 * The escalation is driven by the BACKEND's acceptance rather than by a clock,
 * and that is the correction a round-2 UX finding asked for: the two sentences
 * make different claims. "Moving to ~/x…" is true from the commit - the user has
 * asked, and nothing has come back. "Restarting this session's runtime…" is a
 * claim about what the backend did, and on a slow refusal (the busy 409 is
 * authored AFTER the runtime answers) a 600 ms timer announced a restart for the
 * moment before the refusal's own sentence replaced it (UX review round 2, U3).
 *
 * So `pendingAccepted` is the receipt's arrival, which is the only thing that
 * makes the second sentence true, and the first sentence simply stays up until
 * it arrives. Nothing cycles through a third phrase.
 */

/**
 * The chip's outer slot.
 *
 * Deliberately NOT a query container itself. The chip is a ~53px shrink-wrap
 * around its own content, so a container query scoped here asks "is this chip
 * wide enough to hold the label" - which is circular, and answers no forever:
 * the label is what would make it wide. The question that has an answer is
 * whether the COMPOSER TOOLBAR has room, so the container is declared there
 * (`CHAT_COLUMN_CONTAINER` on the composer band) and this element only has to
 * avoid introducing a nearer one.
 *
 * `shrink` alongside `min-w-0`: a flex item's floor is its CONTENT, not zero,
 * so `min-w-0` alone only permits shrinking below that floor -- it does not
 * make this item yield when the row is over budget. With the canvas panel open
 * the chat column falls to its floor - 480px since §I, 220 when the 97px below
 * was measured - and without `shrink` the chip
 * kept its full width and hung 97px past the column's right edge, clipped
 * mid-path (design round 2, D11).
 */
const CHIP_WRAPPER =
	"ms-2 flex min-w-0 shrink items-center @min-[750px]/chatcol:shrink-0";

/**
 * The chip at the composer's own floor: the glyph, and nothing else.
 *
 * Below `CHAT_CHIP_ICON_ONLY_PX` (240) of column the chip's 96px floor and the
 * session's readings cannot
 * share the row. Measured at the floor of that era, 220 with the canvas open
 * (480 since §I): the row
 * is 202px, the readings take their own line, and the button line then needs
 * 28 + 12 + 96 + 8 + 60 = 204 of it - two pixels over, so the controls broke to
 * a THIRD line and the composer grew from the 143.5px it had before the
 * readings moved into the row to 179.5px (design round 1, D1). One of the four
 * things on that line has to give up width, and the chip is the only one whose
 * content exists somewhere else: the path stays in the tooltip, in the
 * `aria-label` and in the menu, while a reading has no second place to be.
 *
 * 240 is measured, not chosen. The full form first fits at ~222 (row = container
 * - 18 below 750, so 220 -> 202 and 272 -> 254), and 240 leaves ~18px of slack
 * there plus room for the 28px `icon-sm` control step below 550. The icon form
 * measures 44px, leaving ~50px of slack at the floor.
 *
 * `min-w-11` overrides the 96px `min-w-24` floor rather than sitting beside it:
 * the floor exists to keep truncation meaningful, and at this width the chip is
 * not truncating, it is yielding.
 */
const CHIP_FLOOR =
	"@max-[240px]/chatcol:w-11 @max-[240px]/chatcol:min-w-11 @max-[240px]/chatcol:justify-center @max-[240px]/chatcol:px-0";

/**
 * The chip's two text spans at that floor.
 *
 * `sr-only` and never `hidden`: the spans keep their place in the accessibility
 * tree, so a screen-reader user still hears "Working directory: /Users/damian"
 * and only the pixels change. `hidden` would strip the chip of the value it is
 * named after.
 */
const CHIP_TEXT_AT_FLOOR = "@max-[240px]/chatcol:sr-only";

/**
 * The chip's box, shared by all three states so they differ only where they
 * are meant to differ.
 *
 * `gap-1.5` explicitly rather than by way of the Button `md` slot: the glyph
 * and the path sat about 34px apart inside one control while the gap BETWEEN
 * the chip and the attach button beside it was 10px, so the pair read as two
 * objects rather than one. § 5 requires the space inside a pair to be visibly
 * tighter than the space around it, which is the ratio the button sizes are
 * built on (8/4, 12/6, 16/8) and which the truncating span's own box was
 * defeating.
 *
 * `max-w-65` is a CEILING, not a width: it caps the chip on a wide toolbar and
 * says nothing about a narrow one. `min-w-0 shrink` is what makes the ceiling
 * yield to a column narrower than it, so the path truncates AT the panel edge
 * rather than past it.
 *
 * `min-w-24` is the FLOOR that keeps truncation meaningful. Shrinking is only
 * an improvement while some of the path survives: with `min-w-0` alone the
 * chip collapsed to 46px in the canvas-open column, at which point the path
 * span was ellipsised to ZERO width and the control showed a folder glyph and
 * nothing else. A chip that has shrunk out of its own content is not more
 * honest than one that overhangs -- it just fails quietly instead of loudly.
 * 96px keeps a readable leading fragment plus the ellipsis, and the full path
 * stays reachable through the chip's `aria-label` and its menu.
 */
const CHIP_BOX = cn(
	"inline-flex h-8 max-w-65 min-w-24 shrink items-center gap-1.5 rounded-sm px-3 text-body-sm",
	CHIP_FLOOR,
);
/**
 * The same box for the two states that really are buttons.
 *
 * `cursor-pointer`, unlike the read-only chip's `cursor-default`: this is a
 * live menu trigger, and the pointer is the one affordance it carries at
 * rest besides the tooltip — its hover fill is the shared `accent-wash`, too
 * faint to carry the affordance alone (design round 3, D15). The app's
 * convention is not "buttons never take a pointer": interactive rows
 * (attachments, canvas variable rows) take `cursor-pointer` and inert rows
 * (the read-only chip, slash-popup rows) take `cursor-default`, and a
 * control that opens a menu is in the first group.
 *
 * `w-fit` matters: without it the button stretched to its `max-w-65` and the
 * `justify-start` content sat against a wide empty remainder, which is what
 * put ~34px between the glyph and the path inside ONE control while the gap
 * to the attach button beside it was 10px. § 5 asks for the space inside a
 * pair to be visibly tighter than the space around it; shrink-wrapping the
 * box is what makes the 6px gap the eye actually sees.
 *
 * The ceiling is raised at 900px of column, and only there. It used to pay for
 * `CHIP_PATH_COLUMN` as a fixed column (a full column plus the chevron is about
 * 303px, which the 260px ceiling would have clipped rather than ellipsised); now
 * that the path is intrinsic it is a BACKSTOP with two remaining jobs. It
 * catches a longer label (the D11 protection - a longer sentence squeezes the
 * `min-w-0` path span instead of the row), and it bounds a platform whose
 * monospace glyphs are wider than the ones measured here. `19rem` is 304px
 * against a 302.7px content box, and the shipped label at a full 16-character
 * path is ~290px of content - so it is inert for what ships and binds no harder
 * than it did before this change. Below that width the ceiling stays where it
 * was, so a narrow composer yields exactly as it did. And if a theme's metrics
 * ever exceed it, the span SHRINKS rather than the box overflowing, so the
 * failure is a shorter ellipsised path and not a broken row.
 */
const CHIP_BOX_INTERACTIVE = cn(
	"w-fit max-w-65 min-w-24 shrink cursor-pointer justify-start gap-1.5",
	"@min-[900px]/chatcol:max-w-[19rem]",
	CHIP_FLOOR,
);
/**
 * The word the deleted full-width bar used to carry.
 *
 * A lone `~` beside a folder glyph is the default and by far the most common
 * state, and nothing in it says "this is where the agent will work" - the
 * word survived only inside a hover tooltip and inside the menu, both of
 * which you have to already suspect are there. The label appears once the
 * chip's own container can afford it and collapses to the bare path when it
 * cannot, so a narrow composer degrades to what it rendered before rather
 * than truncating the path to make room for its own label.
 */
const CHIP_LABEL = cn(
	"hidden shrink-0 whitespace-nowrap text-ink-muted @min-[620px]/chatcol:inline",
	// See `CHIP_FLOOR`: the word is already `hidden` below 620px, so this only
	// states the rule at the floor rather than relying on one breakpoint being
	// narrower than the other.
	CHIP_TEXT_AT_FLOOR,
);

/**
 * One quick-pick directory. A factory rather than an object literal list: the
 * label is a KEY, and a bare literal list widens every key to `string`, which is
 * what lets a typo through to a render that silently prints the key itself.
 */
const dir = (
	nameKey: WithoutParams,
	path: string,
	icon: LucideIcon,
): DirectoryInfo => ({ nameKey, path, icon });

/** Default directories to offer as quick selections based on OS */
const DEFAULT_DIRECTORIES: DirectoryInfo[] = [
	dir("ui.chat.directory.folder.home", "~", House),
	dir("ui.chat.directory.folder.downloads", "~/Downloads", Download),
	dir("ui.chat.directory.folder.documents", "~/Documents", FileText),
	dir("ui.chat.directory.folder.desktop", "~/Desktop", Monitor),
	dir("ui.chat.directory.folder.pictures", "~/Pictures", ImageIcon),
	dir("ui.chat.directory.folder.music", "~/Music", Music),
	dir("ui.chat.directory.folder.videos", "~/Videos", Video),
	...(navigator.userAgent.indexOf("Win") !== -1
		? [
				dir(
					"ui.chat.directory.folder.program_files",
					"C:\\Program Files",
					Laptop,
				),
				dir(
					"ui.chat.directory.folder.program_files_x86",
					"C:\\Program Files (x86)",
					Laptop,
				),
				dir("ui.chat.directory.folder.users", "C:\\Users", Users),
				dir(
					"ui.chat.directory.folder.program_data",
					"C:\\ProgramData",
					Database,
				),
			]
		: navigator.userAgent.indexOf("Mac") !== -1
			? [
					dir(
						"ui.chat.directory.folder.applications",
						"/Applications",
						PackageOpen,
					),
					dir("ui.chat.directory.folder.library", "~/Library", Book),
					dir("ui.chat.directory.folder.users", "/Users", Users),
					dir("ui.chat.directory.folder.volumes", "/Volumes", HardDrive),
				]
			: [
					// These label the path's own basename (`/etc` is `etc` on every
					// filesystem), so their English value is the path segment rather than
					// prose; the context sidecar records them as untranslated exceptions.
					dir("ui.chat.directory.folder.etc", "/etc", Server),
					dir("ui.chat.directory.folder.usr", "/usr", Users),
					dir("ui.chat.directory.folder.var", "/var", Database),
					dir("ui.chat.directory.folder.opt", "/opt", Package),
					dir("ui.chat.directory.folder.mnt", "/mnt", HardDrive),
					dir("ui.chat.directory.folder.media", "/media", Archive),
					dir("ui.chat.directory.folder.srv", "/srv", Network),
				]),
];

/**
 * DirectoryIndicator Component
 *
 * Displays the current working directory of the agent and allows changing it
 */
export const DirectoryIndicator = memo(
	forwardRef<DirectoryIndicatorHandle, DirectoryIndicatorProps>(
		function DirectoryIndicator(
			{
				currentWorkingDirectory,
				abbreviateHome = true,
				writePath,
				tooltipClassName,
				readOnlyReason,
				pending = false,
				pendingAccepted = false,
			},
			ref,
		) {
			/*
			 * The chip's own copy is resolved at render: a path that moves the chip's
			 * word from "Working directory" to "Moving session" is a change of STATE, and
			 * the sentence has to follow a change of LANGUAGE too. `t()` reads the store
			 * at call time; this subscription is what makes a switch repaint the chip.
			 */
			useI18nLocale();
			const [isEditing, setIsEditing] = useState(false);
			const [directory, setDirectory] = useState(currentWorkingDirectory || "");
			const [isMenuOpen, setIsMenuOpen] = useState(false);
			/*
			 * The home directory, shared rather than fetched here. The chat header's
			 * identity row prints the same fact through the same `~` rule, so the value
			 * comes from the process-wide `useHomeDirectory` instead of this component
			 * making its own `getHomeDirectory` round trip for it.
			 */
			const homeDirectory = useHomeDirectory();
			/**
			 * The last committed path that does not name a directory on disk, or null.
			 *
			 * Kept as state rather than derived because the check is an async IPC round
			 * trip: the value is set when the answer arrives, and cleared the moment a
			 * new commit starts, so the danger marking never describes a stale path.
			 *
			 * Only the `stage` write path can set it. A live move's path is checked by the
			 * BACKEND, against the backend's own filesystem (`no such directory: ~/x`,
			 * `cannot enter ~/x: permission denied`), and a client-side second opinion
			 * beside that sentence is the same fact in two vocabularies (UX U10) - and one
			 * that can be wrong, since `directoryExists` only says whether a path can be
			 * READ, while entering a directory is a different permission.
			 */
			const [invalidPath, setInvalidPath] = useState<string | null>(null);
			const [announcement, setAnnouncement] = useState("");
			const inputRef = useRef<HTMLInputElement>(null);
			const triggerRef = useRef<HTMLButtonElement>(null);
			/**
			 * The path span, measured rather than counted.
			 *
			 * Whether the tooltip owes the full path is a question about PIXELS: the span
			 * ellipsises when its content overflows, and a character threshold got that
			 * wrong in both directions (`~/src/project`, thirteen characters, ellipsised at
			 * 1000px while the tooltip still said "Click to change the working
			 * directory"; a 27-character path truncated with a tooltip that revealed
			 * nothing, UX U8). The span is therefore read back from the layout it actually
			 * got, and re-read on resize because the column query changes what it gets.
			 */
			const pathRef = useRef<HTMLSpanElement>(null);
			const [pathOverflows, setPathOverflows] = useState(false);
			/** Ties the read-only chip to the sentence explaining why it is read-only. */
			const reasonId = useId();
			const editable = Boolean(writePath);

			useEffect(() => {
				setDirectory(currentWorkingDirectory || "");
			}, [currentWorkingDirectory]);

			/*
			 * The pending chip's two sentences, chosen by what the backend has said.
			 *
			 * Derived rather than stored: the selector's docblock above says why the second
			 * sentence is the receipt's arrival and not a timer. Nothing to reset, because a
			 * new move starts with no acceptance and therefore with the first sentence.
			 */
			const pendingRestarting = Boolean(pending) && pendingAccepted === true;

			const handleCloseMenu = useCallback(() => {
				setIsMenuOpen(false);
			}, []);

			/*
			 * The imperative handle, which exists for exactly one caller.
			 *
			 * A bare `/move` used to open a modal picker that HOSTED this chip, which put a
			 * Radix dropdown inside a Radix dialog: measured at the sweep's own 900x620, the
			 * menu opened 620px tall at y=-192 with `overflow-y: hidden`, so two of the
			 * three ways to choose were unreachable by pointer and the focused row was
			 * invisible (UX U2). One control, one write path, no popper inside a dialog - so
			 * the command focuses the chip the user already has and opens its menu where it
			 * lives (design §5.2's alternative, settled by that measurement).
			 */
			useImperativeHandle(
				ref,
				() => ({
					openMenu: () => {
						if (!editable) return;
						if (isEditing) {
							inputRef.current?.focus();
							return;
						}
						triggerRef.current?.focus();
						setIsMenuOpen(true);
					},
				}),
				[editable, isEditing],
			);

			const recentDirectories = useRecentDirectoriesStore(
				(state) => state.recentDirectories,
			);
			const addRecentDirectory = useRecentDirectoriesStore(
				(state) => state.addRecentDirectory,
			);
			const removeRecentDirectory = useRecentDirectoriesStore(
				(state) => state.removeRecentDirectory,
			);

			/**
			 * The one commit path. Every way of choosing a directory - the menu, the
			 * native browser, and the typed field - lands here, so the rules below are
			 * stated once instead of three times with drift between them.
			 *
			 * The two write paths answer differently, and the difference is what the
			 * backend owns:
			 *
			 *  - `stage` (a draft) validates the pick here, because nothing else can:
			 *    the directory is not in force until `sessions.create`, so the client's own
			 *    check is the only evidence there is.
			 *  - `move` (a live session) reports through the chip only what the BACKEND
			 *    answered. The receipt's sentence is what the live region announces (design
			 *    review D3 / UX U1: the chip used to announce "Working directory set to
			 *    ~/x" from its pre-flight check while the backend was refusing the move),
			 *    and only a settled move is remembered as a recent directory (UX U7: a
			 *    permission-denied path stayed a one-click target forever).
			 *
			 * Rules that apply to both, both of which were defects before:
			 *
			 *  1. An empty or whitespace path is never committed. `""` is a legal value
			 *     of the store's staged cwd, and the composer used to render-gate the
			 *     chip on that value's TRUTHINESS - so committing `""` unmounted the
			 *     only control that could set it again, and `cwd` is persisted, so the
			 *     app came back from a restart still with no chip. The render gate is
			 *     fixed at the call site; this is the other half, because "clear the
			 *     field to retype" should not be a destructive gesture in the first
			 *     place.
			 *  2. Recents record what a user CHOSE, not what they typed. Adding before
			 *     validating filled the suggestion list with `/etc/hosts` and typos
			 *     that no affordance could remove, degrading every later use of the
			 *     menu. On the staged path a path that does not name a directory is still
			 *     committed - the user may be about to create it, and refusing the commit
			 *     would be a second trap - but it is marked, announced, and kept out of
			 *     recents; on the live path the backend's own answer decides.
			 */
			const commitDirectory = useCallback(
				async (path: string) => {
					const trimmed = path.trim();
					if (!trimmed) return false;

					setInvalidPath(null);
					setDirectory(trimmed);

					if (writePath?.kind === "move") {
						const outcome = await writePath.commit(trimmed);
						if (outcome.kind === "settled") {
							/*
							 * The RECEIPT's path, not the typed string (agent review round 2, R-2).
							 *
							 * The receipt carries the backend's own absolute `cwd`, and this file's
							 * doctrine is that only the process that owns the session knows how to spell
							 * the directory. Since the client-side existence check no longer runs on the
							 * live path, the typed text is the first route by which a RELATIVE spelling
							 * ("../logs", "sub/dir") could become a one-click row - and a relative row
							 * resolves against whatever the session's directory happens to be when it is
							 * used again.
							 */
							addRecentDirectory(outcome.receipt.cwd);
							setAnnouncement(outcome.sentence);
						} else if (outcome.kind === "refused") {
							setAnnouncement(outcome.sentence);
						}
						// `in-flight`: the chip is already saying a move is running and this
						// commit was dropped rather than posted, so a second sentence here would
						// describe a request that does not exist. `unavailable`: the write path is
						// mounted only where the capability is, so it is unreachable by design.
						return true;
					}

					writePath?.commit(trimmed);

					let exists = false;
					try {
						exists = await window.api.directoryExists(trimmed);
					} catch (error) {
						// A failed check is not a failed path: report it as unverified
						// rather than marking a directory the user may well be able to use.
						console.error("Failed to check working directory:", error);
						return true;
					}

					if (exists) {
						addRecentDirectory(trimmed);
						setAnnouncement(
							t("ui.chat.directory.announce.set", { path: trimmed }),
						);
					} else {
						setInvalidPath(trimmed);
						setAnnouncement(
							t("ui.chat.directory.announce.invalid", { path: trimmed }),
						);
					}
					return true;
				},
				[writePath, addRecentDirectory],
			);

			/**
			 * Filter out recent directories that are already in DEFAULT_DIRECTORIES
			 */
			const filteredRecentDirectories = useMemo(() => {
				const defaultPaths = DEFAULT_DIRECTORIES.map((dir) => dir.path);
				return recentDirectories.filter((path) => !defaultPaths.includes(path));
			}, [recentDirectories]);

			const handleSelectDirectory = useCallback(
				(path: string) => {
					handleCloseMenu();
					void commitDirectory(path);
				},
				[commitDirectory, handleCloseMenu],
			);

			const handleStartEdit = useCallback((event?: React.MouseEvent) => {
				if (event) {
					event.stopPropagation();
				}

				setIsMenuOpen(false);

				setIsEditing(true);
				// Deferred a task so the menu's own focus restoration, which runs while
				// the trigger is unmounting, cannot steal the caret back.
				setTimeout(() => {
					if (inputRef.current) {
						inputRef.current.focus();
					}
				}, 0);
			}, []);

			/**
			 * Abandon the edit, keeping the directory that was already in force.
			 *
			 * This is what BLUR does, not what it used to do. Blur used to commit, so
			 * the most ordinary gesture in the flow - type a partial path, then click
			 * into the composer to start writing the message - silently saved a path
			 * the user had not finished typing, with no signal that anything had been
			 * stored. Enter is now the only commit, which leaves the three exits
			 * saying three distinguishable things: Enter commits, Escape and blur keep
			 * what was there, and nothing is written by walking away.
			 */
			const handleCancelEdit = useCallback(() => {
				setDirectory(currentWorkingDirectory || "");
				setIsEditing(false);
			}, [currentWorkingDirectory]);

			const handleCommitEdit = useCallback(() => {
				setIsEditing(false);
				// A whitespace-only field is a cancel, not a commit: `commitDirectory`
				// refuses it, so restore the field to what is actually in force rather
				// than leaving it showing a value nothing holds.
				if (!directory.trim()) {
					setDirectory(currentWorkingDirectory || "");
					return;
				}
				/*
				 * A typed path identical to the value in force is still a COMMIT on a live
				 * session, and it has to be: the backend is the one that decides whether it
				 * is a no-op, and it answers `unchanged` with `already in ~/x` - the design's
				 * own row, which the typed field could not reach because this comparison ran
				 * a layer above and returned in silence (UX U4, QA Q2). Silence is worse than
				 * a sentence here for a second reason: with the backend answering `unchanged`
				 * more often since its own fix, a quiet early return would make "nothing
				 * happened" mean both "already there" and "the click did nothing".
				 *
				 * The staged path keeps the old rule: nothing is in force yet, so posting is
				 * not a thing that can happen, and re-staging the value already staged has
				 * nothing to say.
				 */
				if (
					writePath?.kind === "stage" &&
					directory.trim() === (currentWorkingDirectory || "").trim()
				)
					return;
				void commitDirectory(directory);
			}, [directory, currentWorkingDirectory, writePath, commitDirectory]);

			const handleKeyPress = useCallback(
				(e: React.KeyboardEvent) => {
					if (e.key === "Enter") {
						handleCommitEdit();
					} else if (e.key === "Escape") {
						handleCancelEdit();
					}
				},
				[handleCommitEdit, handleCancelEdit],
			);

			const handleBrowseForDirectory = useCallback(
				async (e: React.MouseEvent) => {
					e.stopPropagation();
					handleCloseMenu(); // Close menu when browse starts

					try {
						const selectedPath = await window.api.selectDirectory();
						if (selectedPath) {
							handleSelectDirectory(selectedPath);
						}
					} catch (error) {
						console.error("Error selecting directory:", error);
						// Optionally show a user-facing error message here
					}
				},
				[handleSelectDirectory, handleCloseMenu],
			);

			/*
			 * The `~` rule lives in `path-utils.ts` and is shared with the chat header's
			 * identity row, which prints the same path a few pixels above this chip: a
			 * second implementation here is exactly the drift hoisting it exists to
			 * prevent. This closure only binds the home directory this component holds.
			 */
			const formatDirectory = useCallback(
				(dir: string) => formatDirectoryWithHome(dir, homeDirectory),
				[homeDirectory],
			);

			const shown = formatDirectoryWithHome(
				currentWorkingDirectory || "",
				abbreviateHome ? homeDirectory : null,
			);
			const isInvalid =
				invalidPath !== null && invalidPath === currentWorkingDirectory;
			/*
			 * A path is only worth a tooltip of its own when the chip cannot show all
			 * of it. The menu's recent rows already work this way; the trigger did not,
			 * so a long path truncated to about half and hovering gave the generic hint
			 * instead of the value - the leaf, which is the part that says where you
			 * are, was the part that could not be read anywhere.
			 *
			 * Read off the rendered span rather than counted from `shown.length`, because
			 * the two disagree in both directions and the pixel is the one the user sees:
			 * the width is a container query's answer, so a character threshold can only
			 * describe today's layout (design review D6, UX U8).
			 *
			 * `[shown]`, and the observer is not enough on its own (agent review round 2,
			 * R-1).
			 *
			 * A `ResizeObserver` reports BOX size. The span is CAPPED rather than fixed now
			 * (`CHIP_PATH_COLUMN`), so most path changes do resize the box and the observer
			 * fires - but not the case R-1 was found in: an at-cap path growing PAST the cap
			 * leaves `clientWidth` pinned at the 16ch ceiling while `scrollWidth` moves past
			 * it, so the box never resizes and the observer never fires. Measured once per
			 * mount, that made this chip hide the tail of the new directory while the
			 * tooltip still offered the generic hint: the exact defect D6/U8 were fixed for,
			 * reachable through a live move, which is the feature's own primary action. The
			 * observer still earns its place for the container-query reflow (a sidebar
			 * opening changes the column with no path change at all); the dependency covers
			 * the other direction.
			 *
			 * The suppression is the linter's blind spot and not a silence: `shown` is the
			 * TRIGGER for this effect rather than a value its body reads (the body reads the
			 * rendered box, deliberately - see above), so the exhaustive-deps rule, which
			 * only looks for identifiers in the body, cannot see why it is here.
			 */
			// biome-ignore lint/correctness/useExhaustiveDependencies: `shown` is the trigger, not a body read; the pixels decide (agent review round 2, R-1).
			useEffect(() => {
				const node = pathRef.current;
				if (!node) return;
				const measure = () =>
					setPathOverflows(node.scrollWidth > node.clientWidth);
				measure();
				// ResizeObserver rather than a window listener: the column the span is given
				// is decided by a CONTAINER query, so a sidebar opening or a column resize
				// changes it with no window event at all.
				const observer = new ResizeObserver(measure);
				observer.observe(node);
				return () => observer.disconnect();
			}, [shown]);

			/*
			 * What the chip says while a move it has asked for has not been confirmed.
			 *
			 * `null` the rest of the time, so every consumer below reads one value instead
			 * of re-deriving the two sentences. The tooltip and the live region both use
			 * it: the transcript receipt is the primary feedback, but the chip is showing a
			 * directory nothing has confirmed yet, and a silent pending value is how a user
			 * comes to believe a move landed when it did not.
			 */
			const pendingText = pending
				? pendingRestarting
					? t("ui.chat.directory.pending_restarting")
					: t("ui.chat.directory.tooltip.pending_move", { path: shown })
				: null;

			/*
			 * THE PHRASE BOTH CHANNELS SAY (WCAG 2.5.3, label in name): the visible slot
			 * and the accessible name are built from this one value, so a state change
			 * cannot rename the control for a screen reader while the eye reads another
			 * word. A move in flight says `Moving session`; at rest it says `Working
			 * directory`. Both are catalogue keys, resolved where the chip draws.
			 */
			const chipPhrase = pending
				? t("ui.chat.directory.label.moving_session")
				: t("ui.chat.directory.label.working_directory");

			/*
			 * Read-only: show the directory and say why it cannot be changed HERE.
			 *
			 * The reason is no longer always "a cwd cannot be moved". A live session CAN be
			 * moved when the backend advertises `session_move` (`sessions.move`, the route
			 * `/move` uses on both surfaces); what this branch renders is the case where
			 * that capability is absent, or where the caller has no write path of its own
			 * to offer. Both are real: the create-file dialog holds a session id rather
			 * than an agent UUID, so it mounts this chip read-only rather than owning a
			 * second write path that 404s, and a renderer talking to a backend without the
			 * route must keep the read-only chip it has always rendered - which is exactly
			 * what the capability negotiation is for.
			 *
			 * Stating the reason in a tooltip is the honest version of that, and
			 * the button stays focusable so a keyboard user can read it too.
			 *
			 * It is rendered as a `span`, not a `Button`. As a ghost `Button` this was
			 * BYTE-IDENTICAL to the editable chip at rest and on hover - measured at
			 * 478 of 3360 pixels differing at 0.14 mean distance, which is antialiasing
			 * - because `variant="ghost"` carries `hover:bg-accent-wash hover:text-ink`
			 * and `cursor-default` suppresses the cursor but not the colour step. So a
			 * dead control lit up under the pointer exactly like a live one, and the
			 * only thing distinguishing them in the entire rendered state was a tooltip
			 * string nobody has a reason to go looking for. `ink-dim` against the
			 * editable chip's `ink-muted` is the colour step branding.md asks for
			 * (disabled changes colour, never opacity), and with no hover classes the
			 * chip now stays put under the cursor, which is the honest signal.
			 *
			 * `tabIndex={0}` keeps it reachable so a keyboard user can read the reason,
			 * and `aria-disabled` tells assistive tech what the colour tells everyone
			 * else. The accessible name carries the PATH with the reason as its
			 * description: naming it after the rule told a screen-reader user why they
			 * could not change the value without ever telling them the value.
			 */
			if (!editable) {
				return (
					<div
						className={cn(CHIP_WRAPPER)}
						data-lo-cwd-chip="readonly"
						data-lo-cwd-path={currentWorkingDirectory || ""}
					>
						<Tooltip content={readOnlyReason ?? shown} side="top">
							{/*
							 * A real `button` with `aria-disabled`, and deliberately NOT the
							 * `Button` primitive.
							 *
							 * The primitive's `ghost` variant carries `hover:bg-accent-wash
							 * hover:text-ink` and matching `active:` steps, which is what made
							 * this chip byte-identical to the editable one at rest AND light up
							 * under the pointer exactly like a live control - a dead control
							 * advertising an interaction it does not have. Plain classes here
							 * give the same box with no hover promise.
							 *
							 * `aria-disabled` rather than `disabled`: this is a control that
							 * exists and cannot be used, and unlike the real attribute it keeps
							 * the element focusable, so a keyboard user can still reach the
							 * tooltip that explains why.
							 */}
							<button
								type="button"
								aria-disabled="true"
								// The NAME is the catalogue's full phrase, so the locale's own
								// punctuation (fr's narrow no-break space, zh's full-width colon)
								// reaches a screen reader. The visible slot keeps the label/path
								// split because the path is what truncates.
								aria-label={t(
									"ui.chat.directory.label.working_directory_value",
									{
										path: shown,
									},
								)}
								// The reason is a DESCRIPTION, not the name: naming the chip
								// after the rule told a screen-reader user why they could not
								// change the directory without ever telling them what it is.
								// `aria-describedby` against a real node rather than
								// `aria-description`, which is ARIA 1.3 and not yet valid here.
								aria-describedby={readOnlyReason ? reasonId : undefined}
								className={cn(CHIP_BOX, "cursor-default text-ink-dim")}
							>
								<FolderOpen
									aria-hidden="true"
									className={cn("size-4 shrink-0")}
								/>
								<span className={cn(CHIP_LABEL)}>
									{/*
									 * The label is a Latin fallback phrase inside a row whose direction
									 * can be RTL. Isolation with `dir="auto"` gives the run its own
									 * base direction, so the trailing colon stays attached to the
									 * phrase instead of moving to the visual left (design review
									 * round 1, D1).
									 */}
									<bdi dir="auto">
										{t("ui.chat.directory.label.working_directory")}:
									</bdi>
								</span>
								<span
									className={cn(
										"min-w-0 truncate",
										PATH_TYPE,
										CHIP_TEXT_AT_FLOOR,
									)}
								>
									{shown}
								</span>
							</button>
						</Tooltip>
						{readOnlyReason && (
							<span id={reasonId} className={cn("sr-only")}>
								{readOnlyReason}
							</span>
						)}
					</div>
				);
			}

			/*
			 * Not set. Reachable again: the composer used to gate this whole component
			 * on a truthy cwd, so this branch was dead code behind exactly the kind of
			 * unsatisfiable condition the chip was restored to remove. It is now the
			 * affordance a user lands on if the staged directory is ever empty, which
			 * is what makes an empty cwd recoverable from inside the app.
			 */
			if (!currentWorkingDirectory && !isEditing) {
				return (
					<div className={cn(CHIP_WRAPPER)} data-lo-cwd-chip="unset">
						<Tooltip
							content={t("ui.chat.directory.tooltip.set")}
							side="top"
							className={tooltipClassName}
						>
							<Button
								ref={triggerRef}
								variant="ghost"
								size="md"
								className={cn(CHIP_BOX_INTERACTIVE)}
								onClick={handleStartEdit}
								aria-label={t("ui.chat.directory.tooltip.set")}
							>
								<Folder aria-hidden="true" />
								<span className={cn("min-w-0 truncate", CHIP_TEXT_AT_FLOOR)}>
									{t("ui.chat.directory.not_set")}
								</span>
								{/*
								 * The same at-rest affordance the editable chip carries (design review
								 * D8, second half). This state is the WEAKEST of the three: no path means
								 * no value to read and, without a cue, a sentence that reads as status
								 * text - while the composer records elsewhere that this chip is the only
								 * way to recover an empty cwd. A recovery affordance that looks like a
								 * label is how a state becomes a dead end.
								 */}
								<ChevronDown
									aria-hidden="true"
									className={cn("size-3.5 shrink-0 text-ink-dim")}
								/>
							</Button>
						</Tooltip>
					</div>
				);
			}

			return (
				<div
					className={cn(CHIP_WRAPPER)}
					data-lo-cwd-chip="editable"
					data-lo-cwd-path={currentWorkingDirectory || ""}
					data-lo-cwd-invalid={isInvalid || undefined}
				>
					{/*
					 * The commit is announced rather than toasted. A toast for a setting
					 * the user just watched change is noise for a sighted user, but the
					 * change was reaching NOBODY on the assistive path - the chip's text
					 * updating is not an announcement. Polite, so it waits for a gap
					 * rather than interrupting.
					 */}
					{/* `<output>` rather than a span with role="status": it carries the same
					 * implicit live-region semantics as a native element, which is the form
					 * this codebase already uses for the composer's loading region. */}
					<output className={cn("sr-only")} aria-live="polite">
						{pendingText ?? announcement}
					</output>
					{isEditing ? (
						<Input
							ref={inputRef}
							value={directory}
							onChange={(e) => setDirectory(e.target.value)}
							onKeyDown={handleKeyPress}
							onBlur={handleCancelEdit}
							placeholder={t("ui.chat.directory.enter_path_placeholder")}
							aria-label={t("ui.chat.directory.enter_path_label")}
							className={cn("w-64", PATH_TYPE)}
						/>
					) : (
						<DropdownMenu open={isMenuOpen} onOpenChange={setIsMenuOpen}>
							<Tooltip
								content={
									// A move in flight speaks first: it is the thing the user just did,
									// and "Click to change the working directory" would invite a second
									// move while the first is still being applied.
									pendingText ??
									(isInvalid
										? t("ui.chat.directory.tooltip.invalid", { path: shown })
										: pathOverflows
											? // ONE tooltip carries BOTH facts when the path is truncated (UX review
												// round 2, U2). The chain used to answer the overflow case first, so on a
												// long path the hover revealed the path and never the cost - and the
												// truncated case is exactly the one where the pixels have hidden the
												// path, i.e. the case that needs the tooltip. The cost sentence is the
												// only pre-commit statement of what a live move does, so dropping it
												// here hid the price precisely when the control was hardest to read.
												writePath?.kind === "move"
												? t("ui.chat.directory.tooltip.truncated_move_cost", {
														path: shown,
													})
												: shown
											: writePath?.kind === "move"
												? // The LIVE chip names the cost at the point of decision (UX review
													// U9): the two entry points into one write path are this chip and
													// the bare `/move` command, and the command's own note explains that
													// the runtime restarts while the tooltip the user actually hovers
													// said nothing about it.
													t(MOVE_COST_SENTENCE)
												: t("ui.chat.directory.tooltip.change"))
								}
								side="top"
								className={tooltipClassName}
							>
								<DropdownMenuTrigger asChild>
									<Button
										ref={triggerRef}
										variant="ghost"
										size="md"
										className={cn(
											CHIP_BOX_INTERACTIVE,
											// Danger ink, not a danger border: the chip has no edge of
											// its own, so colour is the only channel available, and
											// § 6 puts state changes in colour rather than opacity.
											isInvalid && "text-danger hover:text-danger",
										)}
										/*
										 * The accessible name carries the SAME phrase the label slot paints
										 * (agent review round 3, R3-1). While a move is in flight the slot reads
										 * "Moving session:", so a name fixed at "Working directory:" would leave
										 * the visible text outside the name - WCAG 2.5.3, label in name - exactly
										 * when the control is most likely to be re-read. The phrase is taken from
										 * the same condition that paints the slot, not from a second spelling.
										 */
										aria-label={`${chipPhrase}: ${shown}`}
										aria-invalid={isInvalid || undefined}
									>
										{/*
										 * The glyph becomes the app's spinner while a move is in flight - the
										 * same `Spinner` the model reading and the picker footers use, in the
										 * glyph's own 16px box so the row's geometry does not move, and with
										 * no label because the chip's live region already carries the sentence.
										 *
										 * Design review D2: the pending chip used to be indistinguishable from
										 * the settled one unless a pointer happened to rest on it, and the
										 * pointer that chose the directory is no longer there. A cue that only
										 * exists behind a hover is not a cue on the surface the user is looking
										 * at, which is why this is a pixel and not another tooltip.
										 */}
										{pending ? (
											<Spinner size="sm" />
										) : (
											<FolderOpen aria-hidden="true" />
										)}
										<span className={cn(CHIP_LABEL)}>
											{/*
											 * The in-flight words, in the label slot (design review round 2, D11).
											 *
											 * The spinner alone is not enough, and the reason is a contract of this app
											 * rather than a taste: `styles/index.css` caps `animation-duration` to
											 * 0.01ms under `prefers-reduced-motion: reduce`, so the ring lands on its
											 * end keyframe - FROZEN - and the state then carries no motion anywhere on
											 * the surface. A sighted user with reduced motion was left with a still
											 * glyph whose only explanation lived in a tooltip they had no reason to
											 * hover and in a live region they cannot see.
											 *
											 * "Moving session:" rather than the full sentence, and the difference is
											 * measured rather than preferred. The first capture of this fix put
											 * `Restarting this session's runtime…` here and the frame showed the defect
											 * the sentence was about with the DIRECTORY IT WAS MOVING TO invisible:
											 * at a >=900px column this chip sits at its own ceiling (~303px of a 304px
											 * `max-w-[19rem]`, measured for D6/D7), so a longer label does not make the
											 * chip wider - it squeezes the path span, which is `min-w-0 truncate`, to
											 * nothing. The label is also the chip's visible identity, and its own width
											 * is what keeps the composer row from reflowing at the moment of the move.
											 *
											 * One phrase covers both phases on purpose: the label must not change width
											 * when the receipt lands (that would reflow mid-flight), and "Restarting"
											 * before the backend has accepted anything is the claim U3(r2) removed from
											 * the tooltip. The escalation is still there, on the surface that has room
											 * for it: the tooltip and the live region (`pendingText`).
											 */}
											{/* Isolated for the same reason as the read-only label above (D1). */}
											<bdi dir="auto">{chipPhrase}:</bdi>
										</span>
										<span
											ref={pathRef}
											className={cn(
												"min-w-0 truncate",
												PATH_TYPE,
												CHIP_TEXT_AT_FLOOR,
												CHIP_PATH_COLUMN,
											)}
										>
											{shown}
										</span>
										{/*
										 * The at-rest affordance (design review D8).
										 *
										 * At rest this chip was `background transparent, border 0px`, no
										 * chevron - the same anatomy as the read-only branch it used to be, so
										 * the only thing saying "this opens something" was a hover fill that
										 * the user had to discover first. A chevron says it without a hover,
										 * and it is the third of the three cues that now separate the chip's
										 * branches at rest: chevron and full ink here, chevron and the unset
										 * sentence on the empty state, and neither on the read-only one.
										 *
										 * Not a `border-control` edge, which was the other half of D8's
										 * choice: this chip sits in a composer row beside controls that do
										 * carry one, and a second bounded box there competes with the
										 * composer's own edge - the field it belongs to is already framed.
										 *
										 * This chevron is THIS control's own idiom, and it is recorded as such
										 * because it has no precedent to point at (design review round 2, D15):
										 * no other chat picker trigger renders one, and the sidebar's two
										 * chevrons are the SWAPPING disclosure idiom
										 * (`open ? ChevronDown : ChevronRight`, branding § 9) - a menu trigger
										 * is not a disclosure, and copying that behaviour here would say
										 * "collapsed" about a popover that has no collapsed state.
										 */}
										<ChevronDown
											aria-hidden="true"
											className={cn("size-3.5 shrink-0 text-ink-dim")}
										/>
									</Button>
								</DropdownMenuTrigger>
							</Tooltip>

							{/*
							 * Bounded by the space Radix actually found, and scrollable inside it.
							 *
							 * The shared content ships no `max-height` and nothing consumes
							 * `--radix-dropdown-menu-content-available-height`, so a menu with more rows
							 * than room renders at full height with `overflow-y: hidden`: measured in a
							 * 900x620 viewport inside the old `/move` dialog, 620px tall at `y=-192`,
							 * with two of the three choosing affordances above the window and no
							 * scrollbar to say so (UX U2). The dialog is gone, so that particular
							 * geometry cannot recur - but the composer's chip can still be asked for the
							 * menu in a short window, and this is the one control the feature's bare
							 * `/move` form now opens. Consuming the variable makes "the menu fits or it
							 * scrolls" true here rather than true by luck.
							 */}
							<DropdownMenuContent
								align="start"
								className={cn(
									"w-80",
									"max-h-[var(--radix-dropdown-menu-content-available-height)] overflow-y-auto",
								)}
							>
								{/*
								 * Radix disables the ROWS, not the trigger, while a move is in flight (UX
								 * review round 2, U1).
								 *
								 * Choosing a row during the restart used to close the menu and change
								 * nothing: `moveTo` refuses the second commit as `in-flight` and the chip's
								 * live branch deliberately says nothing for that kind, so the user's gesture
								 * produced no visible answer at all - while the TYPED form answers the same
								 * condition with a sentence. One write path, one question, one answer: the
								 * rows go inert and the chip's own pending sentence (label, tooltip and live
								 * region) is what explains why. The trigger stays live because the menu is
								 * also where the user re-reads the path, which is not an action.
								 */}
								<DropdownMenuLabel>
									{t("ui.chat.directory.menu.custom")}
								</DropdownMenuLabel>

								<DropdownMenuItem
									disabled={pending}
									onClick={(e) => {
										e.stopPropagation();
										handleStartEdit();
									}}
								>
									<Pencil aria-hidden="true" />
									{t("ui.chat.directory.menu.enter_custom")}
								</DropdownMenuItem>

								<DropdownMenuItem
									disabled={pending}
									onClick={handleBrowseForDirectory}
								>
									<FolderTree aria-hidden="true" />
									{t("ui.chat.directory.menu.browse")}
								</DropdownMenuItem>

								{/* Recent directories section - always show the section */}
								<DropdownMenuSeparator />

								<DropdownMenuLabel>
									{t("ui.chat.directory.menu.recent")}
								</DropdownMenuLabel>

								{filteredRecentDirectories.length > 0 ? (
									filteredRecentDirectories.map((path) => {
										const formatted = formatDirectory(path);
										return (
											<DropdownMenuItem
												key={`recent-${path}`}
												className={cn("group")}
												disabled={pending}
												onClick={() => handleSelectDirectory(path)}
												aria-current={
													path === currentWorkingDirectory ? "true" : undefined
												}
											>
												<Clock aria-hidden="true" />
												<Tooltip
													content={formatted}
													side="right"
													disabled={
														formatted.length <= RECENT_PATH_TRUNCATES_AT
													}
												>
													<span
														className={cn(
															"min-w-0 truncate",
															PATH_TYPE,
															"text-ink-muted",
														)}
													>
														{formatted}
													</span>
												</Tooltip>
												{/*
												 * The prune affordance. A recents list is a suggestion
												 * surface, so an entry that is no longer wanted costs
												 * attention on every later open; with no way to remove
												 * one, a single stale path was permanent. Revealed on
												 * hover and on keyboard focus - `group-focus-within`, not
												 * `group-hover` alone, or the control would exist only
												 * for pointer users.
												 */}
												<button
													type="button"
													aria-label={t("ui.chat.directory.remove_recent", {
														path: formatted,
													})}
													className={cn(
														"ms-auto shrink-0 rounded-xs p-0.5 text-ink-dim opacity-0 transition-colors duration-fast",
														"group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100",
														"hover:text-ink",
													)}
													onClick={(e) => {
														// The row itself commits a directory; removing one
														// must not also select it.
														e.stopPropagation();
														removeRecentDirectory(path);
													}}
												>
													<X aria-hidden="true" className={cn("size-3.5")} />
												</button>
											</DropdownMenuItem>
										);
									})
								) : (
									<DropdownMenuItem disabled>
										{t("ui.chat.directory.menu.no_recent")}
									</DropdownMenuItem>
								)}

								{/* Default directories section */}
								<DropdownMenuSeparator />

								<DropdownMenuLabel>
									{t("ui.chat.directory.menu.default")}
								</DropdownMenuLabel>

								{DEFAULT_DIRECTORIES.map((dir) => {
									const DirIcon = dir.icon;
									return (
										<DropdownMenuItem
											key={dir.path}
											disabled={pending}
											onClick={() => handleSelectDirectory(dir.path)}
										>
											<DirIcon aria-hidden="true" />
											{t(dir.nameKey)}
											<span
												className={cn(
													"ms-auto min-w-0 truncate",
													PATH_TYPE,
													"text-ink-dim",
												)}
											>
												{formatDirectory(dir.path)}
											</span>
										</DropdownMenuItem>
									);
								})}
							</DropdownMenuContent>
						</DropdownMenu>
					)}
				</div>
			);
		},
	),
);
