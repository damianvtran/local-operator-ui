/**
 * The device control: one chip in the chat header's title block that says which
 * machine this conversation runs on, and one list of the machines it could.
 *
 * WHY IT IS NOT IN THE ACTION CLUSTER. The cluster (overflow, run details, globe,
 * console, canvas) is icon-only, and three things follow. A device name IS the
 * point - the first question a user has is "which machine is this on", and an icon
 * cannot answer it. The globe already means "open the browser pane" two controls
 * away, so a second network-ish glyph in that row would be two meanings for one
 * shape. And the cluster owns pane actions with a measured shed ladder
 * (`… 780..812, globe 824..856, console 868..900, canvas 912..944` at 1600); a
 * placement is not a pane action, and adding it would make that ladder a six-rung
 * problem.
 *
 * THE TITLE BLOCK ALREADY HOSTS THIS SHAPE. The team and agent chips are 20px
 * plain `<button>`s with `rounded-xs`, colour-only hover and a popover
 * (`chat-header-identity.tsx`), so this chip is the same animal and inherits that
 * geometry: `h-5` is the text block's own line height, and a 28px or 32px control
 * in that row would move the block it sits in.
 *
 * THE WORDS ARE THE DESIGN. `New on X` (a conversation that does not exist yet WILL
 * be created on X) against `On X` (it exists, on X) - see `chat-device-model.ts`,
 * which owns every label, row and sentence. This file only paints what that module
 * says.
 */

import { Spinner } from "@shared/components/common/spinner";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { messageRuns } from "@shared/lib/message-runs";
import { cn } from "@shared/lib/utils";
import { Check, ChevronDown, Cloud, Monitor } from "lucide-react";
import {
	type ComponentPropsWithoutRef,
	type MutableRefObject,
	type ReactNode,
	forwardRef,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { MoveConfirmDialog } from "../../mesh/mesh-actions";
import {
	type MovePlan,
	type MoveQuestion,
	type WorkingSetConsent,
	reopenAsk,
	workingSetConsent,
} from "../../mesh/mesh-drop";
import {
	type MoveWorkingSetSeed,
	workingSetReopen,
} from "../../mesh/mesh-types";
import {
	type DevicePickerModel,
	type DevicePlacement,
	type DeviceRow,
	devices,
	movePair,
	placementLabel,
	placementSentence,
} from "./chat-device-model";
import { useChatDeviceStore } from "./chat-device-store";
import { type MenuHandOff, MenuHandOffProvider } from "./menu-handoff";

/** The dot's ink: `warning` when a device did not answer, `ink-muted` otherwise. */
const STATE_DOT = {
	quiet: "bg-ink-muted",
	warning: "bg-warning",
} as const;

/**
 * The dialog's closed shape. Nothing in it can be reached while it is shut, and
 * the Mesh tab's own confirmation is mounted the same way (`mesh-page.tsx`).
 */
const EMPTY_PLAN: MovePlan = {
	sessionId: "",
	to: "",
	keep: false,
	verb: "",
	waitS: 0,
	lost: null,
};

/**
 * The pairing sentence, drawn where `DevicePicker` states it.
 *
 * A NAMED COMPONENT RATHER THAN AN INLINE `<p>`, so the suite renders the same
 * paragraph the picker does: asserting `messageRuns` alone would stay green with
 * a caller reverted to `{model.guidance}`, which is exactly the shape this fix
 * closes.
 */
export const DeviceGuidance = ({ guidance }: { guidance: string }) => (
	<p data-device-guidance="" className="px-2 py-1.5 text-meta text-ink-dim">
		{messageRuns(guidance)}
	</p>
);

/**
 * The reachability dot, drawn only where there is a reachability fact to state.
 *
 * THIS DEVICE IS HERE BY DEFINITION and a draft has nothing to be reachable yet, so
 * neither draws one - which is why the dot never needs a legend: it is absent
 * everywhere it would be redundant. Never `success` and never `accent`: nothing has
 * gone wrong and nothing is being asked for.
 */
const StateDot = ({ tone }: { tone: keyof typeof STATE_DOT }) => (
	<span
		aria-hidden="true"
		className={cn("size-1.5 shrink-0 rounded-full", STATE_DOT[tone])}
	/>
);

/** `warning` when the placement is a device that did not answer; otherwise quiet. */
const dotTone = (placement: DevicePlacement): keyof typeof STATE_DOT | null => {
	if (placement.kind === "remote" || placement.kind === "gone")
		return placement.reachable === null
			? null
			: placement.reachable
				? "quiet"
				: "warning";
	return null;
};

/**
 * THE TRIGGER IS THIS BUTTON, so it forwards everything Radix injects.
 *
 * `DropdownMenuTrigger asChild` clones its direct child and hands it the whole
 * popover contract - `onPointerDown`, `onKeyDown`, `aria-haspopup`,
 * `aria-expanded`, `data-state`, `id`, and a ref. A trigger wrapped around a
 * component that swallows those props renders a button that looks right and does
 * nothing when pressed, which is exactly how this control first shipped in this
 * branch's own probe: the chip painted, and a real pointer press opened no menu.
 * The spread below is therefore AFTER this component's own attributes, so Radix's
 * state wins where the two overlap.
 */
export type ChatDeviceSurface =
	| "header"
	| "splash"
	| "menu-host"
	| "overview-row";

const ChipButton = forwardRef<
	HTMLButtonElement,
	ComponentPropsWithoutRef<"button"> & {
		placement: DevicePlacement;
		surface?: ChatDeviceSurface;
	}
>(({ placement, surface = "header", className, children, ...props }, ref) => {
	const label = placementSentence(placement);
	const tone = dotTone(placement);
	if (surface === "menu-host") {
		return (
			<button
				ref={ref}
				type="button"
				tabIndex={-1}
				aria-hidden="true"
				data-device-chip-host=""
				className={cn(
					"pointer-events-none fixed top-10 end-3 size-0 overflow-hidden p-0 opacity-0",
					className,
				)}
				{...props}
			/>
		);
	}
	const splash = surface === "splash";
	const overviewRow = surface === "overview-row";
	return (
		<button
			ref={ref}
			type="button"
			data-device-chip=""
			/*
			 * `aria-busy` while a move is in flight, and the accessible name carries the
			 * whole state: the visible label is five words by design, so the sentence is
			 * where the tense, the affordance and the reason live.
			 */
			aria-busy={placement.kind === "moving" || undefined}
			aria-label={label}
			title={label}
			className={cn(
				overviewRow
					? "flex h-7 w-full min-w-0 cursor-pointer items-center gap-2 rounded-sm px-2 text-start select-none text-body-sm text-ink-muted transition-colors duration-fast ease-out-quart hover:bg-row-hover hover:text-ink data-[state=open]:bg-row-selected data-[state=open]:text-ink"
					: splash
						? "inline-flex h-7 max-w-full shrink-0 cursor-pointer items-center gap-1.5 rounded-sm bg-transparent px-2 select-none whitespace-nowrap text-body-sm text-ink-muted transition-colors duration-fast ease-out-quart hover:bg-row-hover hover:text-ink data-[state=open]:bg-elevated data-[state=open]:text-ink"
						: "inline-flex h-5 max-w-full shrink-0 cursor-pointer items-center gap-1 rounded-xs pe-1 select-none whitespace-nowrap text-body-sm text-ink-muted hover:bg-row-hover hover:text-ink",
				className,
			)}
			{...props}
		>
			{!splash && !overviewRow ? (
				<span aria-hidden="true" className="font-mono text-mono-sm">
					{"\u200b"}
				</span>
			) : null}
			{placement.kind === "moving" ? (
				<Spinner
					aria-hidden="true"
					className={cn(
						"shrink-0 text-ink-dim",
						splash || overviewRow ? "size-3.5" : "size-3",
					)}
				/>
			) : (
				<>
					{tone ? <StateDot tone={tone} /> : null}
					{placement.kind === "cloud" || placement.kind === "cloud-draft" ? (
						<Cloud
							aria-hidden="true"
							className={cn(
								"shrink-0 text-ink-dim",
								splash || overviewRow ? "size-3.5" : "size-3",
							)}
						/>
					) : (
						<Monitor
							aria-hidden="true"
							className={cn(
								"shrink-0 text-ink-dim",
								splash || overviewRow ? "size-3.5" : "size-3",
							)}
						/>
					)}
				</>
			)}
			<span className={cn("min-w-0 truncate", overviewRow && "flex-1")}>
				{placementLabel(placement)}
			</span>
			<ChevronDown
				aria-hidden="true"
				className={cn(
					"shrink-0 text-ink-dim",
					splash || overviewRow ? "size-3.5" : "size-3",
				)}
			/>
			{children}
		</button>
	);
});
ChipButton.displayName = "ChipButton";

/** One row of the picker, candidate and ineligible alike. */
const PickerRow = ({
	row,
	busy,
	onPick,
}: {
	row: DeviceRow;
	/** A move this pane issued is in flight: every row stands down. */
	busy: boolean;
	onPick: (row: DeviceRow) => void;
}) => {
	const ineligible = row.state === "ineligible";
	const standsDown = ineligible || busy;
	return (
		<DropdownMenuItem
			data-device-row={row.state}
			data-device-row-busy={busy ? "" : undefined}
			/*
			 * `aria-disabled` RATHER THAN RADIX'S `disabled` (agent review R1-7, UX U5).
			 * The primitive's `disabled` does emit `aria-disabled`, but it also keeps
			 * `data-[disabled]:pointer-events-none` (verified in the class merge) - so the
			 * `not-allowed` cursor this design names as one of the row's four carriers
			 * could never appear - and Radix filters disabled items out of its focus
			 * candidates, so a keyboard user could not land on the row whose whole job is
			 * to be read. This app's own convention is the opposite and documented three
			 * times (`session-status-strip.tsx`, `older-history-slot.tsx`): the element
			 * stays focusable and the press is ignored instead.
			 */
			aria-disabled={standsDown || undefined}
			onSelect={() => {
				if (standsDown) return;
				onPick(row);
			}}
			/*
			 * INELIGIBILITY IS CARRIED BY THE REASON LINE, NOT BY DIMMING THE NAME. The
			 * primitive's own `data-[disabled]:text-ink-disabled` measures 1.99:1 on the
			 * dark palette and 2.96:1 on the light one - below AA, on the row whose whole
			 * job is to be read ("cannot receive a move"). The name therefore stays
			 * `ink-muted` (7.24:1 / 8.78:1, re-measured off this branch's own frames) and
			 * ineligibility keeps its three other carriers: `aria-disabled`, the reason
			 * line, and no hover wash.
			 */
			className={cn(
				"flex-col items-start gap-0.5 py-1.5",
				/*
				 * THE HOVER WASH AND THE CURSOR ARE THE ROW'S OWN, now that the primitive's
				 * disabled styles are not what stands it down: a row that cannot be picked
				 * does not light up under the pointer and says so with the cursor, which is
				 * the fourth carrier the design asked for and could not get.
				 */
				standsDown &&
					"cursor-not-allowed data-[highlighted]:bg-transparent data-[highlighted]:text-ink-muted",
			)}
		>
			<span className="flex w-full items-center gap-2">
				<Monitor
					aria-hidden="true"
					className="size-3.5 shrink-0 text-ink-dim"
				/>
				<span className="min-w-0 flex-1 truncate text-body-sm">{row.name}</span>
				{row.state === "current" ? (
					<Check
						aria-hidden="true"
						className="size-3.5 shrink-0 text-ink-muted"
					/>
				) : null}
			</span>
			{row.facts.length > 0 ? (
				<span className="w-full ps-5.5 text-meta text-ink-dim">
					{row.facts.join(" · ")}
				</span>
			) : null}
			{row.why ? (
				<span className="w-full ps-5.5 text-meta text-warning">{row.why}</span>
			) : null}
		</DropdownMenuItem>
	);
};

// A draft hands typing back immediately; a dialog must wait for the menu
// to relinquish its focus scope. Neither wants a late return to the chip.
type PickerHandOff = "composer" | (() => void) | null;

/**
 * The picker: this device, then one section per network BY NAME, then the rows.
 *
 * NO LAN / VPN / PUBLIC-INTERNET DIVIDERS, and that is the design's spine rather
 * than a preference: the backend publishes addresses and classifies none of them
 * (its only classifier is "not loopback, not multicast, not link-local", and a
 * tunnel address is deliberately kept), so a WireGuard `10.88.0.x` and an ethernet
 * address arrive indistinguishable and a divider would assert a boundary the app
 * cannot see. The boundary it CAN see is the network the user created, which is
 * what the sections are.
 *
 * THE FOOTER IS PINNED, NOT THE LIST'S LAST CHILD. In the move states the default
 * move DELETES the copy on this device, and a consequence that can be scrolled out
 * of sight is not stated - so it sits outside the scrolling region, with a
 * separator. In a new chat the choice is free and reversible, so there is no footer
 * at all.
 */
const DevicePicker = ({
	model,
	busy,
	onPick,
	onCheckAgain,
	handOffTo,
	remoteGroup,
	open,
	onOpenChange,
	children,
}: {
	model: DevicePickerModel;
	busy: boolean;
	onPick: (row: DeviceRow) => void;
	onCheckAgain: () => void;
	/**
	 * WHERE A ROW'S OPEN WAITS FOR THIS MENU TO CLOSE (UX round 3, U6).
	 *
	 * The Radient row is rendered inside this content but composed two trees away, so
	 * it cannot pass its opener down; it hands the opener to this slot instead, and
	 * `onCloseAutoFocus` below is where it is spent. The slot lives in the header (see
	 * `ChatHeaderDevice`) because this component holds no state of its own; the menu's
	 * own close rides the same provider (`menu-handoff.ts`), because a press held until
	 * the row's read answers has to close this menu to spend its hand-off (UX round 4,
	 * U14).
	 */
	handOffTo: MutableRefObject<PickerHandOff>;
	/**
	 * THE SECOND GROUP: rented capacity, drawn below a rule.
	 *
	 * A NODE RATHER THAN A ROW TYPE, because Radient is not a device: it has no id, no
	 * membership, no presence and no sessions, so it cannot be a `DeviceRow` without
	 * those fields asserting things that are not true (see
	 * `features/remote-compute/remote-compute-picker.tsx`). The picker owns the peer
	 * group and the rule; the caller composes the other group, exactly as the header
	 * takes `deviceSlot` as a node. The node renders its own separator, its own label
	 * and its own row - but NOT the surfaces that row opens, which are the caller's
	 * and mounted outside this panel (`remote-compute-surfaces.tsx`), because Radix
	 * unmounts this content on any select.
	 */
	remoteGroup?: ReactNode;
	/**
	 * The picker's open state, LIFTED because two doors reach it: the chip itself
	 * (an uncontrolled press) and the header's `Move to another device` menu item,
	 * which lives in a different component tree and can only ask through the store.
	 * Radix takes `open`/`onOpenChange` on the Root, so the chip keeps working
	 * unchanged and the store's ask lands on the same panel.
	 */
	open: boolean;
	onOpenChange: (open: boolean) => void;
	children: ReactNode;
}) => {
	/*
	 * ONE VALUE FOR EVERY ROW UNDER THIS MENU, so a row that acts in an EFFECT does not
	 * see a fresh object each render and re-run it (the picker's held press does).
	 */
	const handOff = useMemo<MenuHandOff>(
		() => ({
			handOff: (open) => {
				handOffTo.current = open;
			},
			close: () => onOpenChange(false),
		}),
		[handOffTo, onOpenChange],
	);
	return (
		<MenuHandOffProvider value={handOff}>
			<DropdownMenu
				modal={false}
				open={open}
				onOpenChange={(next) => {
					// Reopening during the exit animation cancels the prior close.
					if (next && handOffTo.current === "composer")
						handOffTo.current = null;
					onOpenChange(next);
				}}
			>
				<DropdownMenuTrigger asChild>{children}</DropdownMenuTrigger>
				<DropdownMenuContent
					align="start"
					side="bottom"
					data-device-picker=""
					/* Finish only: let the shared menu keep its existing Window glass. */
					data-lo-floating-finish=""
					data-device-picker-busy={busy ? "" : undefined}
					className="flex max-h-[min(26rem,var(--radix-dropdown-menu-content-available-height))] w-80 flex-col gap-1 overflow-hidden"
					/*
					 * THE MENU DOES NOT TAKE THE FOCUS BACK WHEN IT HANDS OFF (UX round 3, U6).
					 * Radix restores focus to the trigger here, and that restore ran AFTER the
					 * dialog opened from the same press had focused its own panel - so the caret
					 * landed on the chip with the page already `aria-hidden` and the first Tab
					 * walked it. A row that handed its opener over refuses the restore and opens
					 * one frame later, once this content's focus scope has unmounted. A draft
					 * has already focused its composer, so only suppress the late return.
					 */
					onCloseAutoFocus={(event) => {
						const handOff = handOffTo.current;
						if (!handOff) return;
						event.preventDefault();
						handOffTo.current = null;
						if (handOff !== "composer") requestAnimationFrame(handOff);
					}}
				>
					<div
						data-device-picker-list=""
						className="min-h-0 flex-1 scroll-py-1 overflow-y-auto"
					>
						<DropdownMenuLabel className="text-meta text-ink-dim">
							{model.heading}
						</DropdownMenuLabel>
						<PickerRow row={model.self} busy={busy} onPick={onPick} />
						{model.sections.map((section) => (
							<div key={section.key}>
								<DropdownMenuSeparator />
								<DropdownMenuLabel className="flex items-center justify-between text-meta text-ink-dim">
									<span className="truncate">{section.name}</span>
									<span>{devices(section.count)}</span>
								</DropdownMenuLabel>
								{section.rows.map((row) => (
									<PickerRow
										key={row.deviceId}
										row={row}
										busy={busy}
										onPick={onPick}
									/>
								))}
							</div>
						))}
						{model.guidance ? (
							/*
							 * A DEVICE IN NO NETWORK. The Mesh tab's rail row is gated on membership
							 * and network creation is CLI-only, so the honest instruction names the
							 * command that exists rather than a button that does not. Drawn only for an
							 * ANSWERED read: see `model.readFailure` below, which is what an empty list
							 * means when nobody answered.
							 */
							<DeviceGuidance guidance={model.guidance} />
						) : null}
						{/* The second group, last: it is the one entry that is not a device, and
						 * the rule above it is what says so. */}
						{remoteGroup}
					</div>
					{model.footer ||
					model.readFailure ||
					model.inFlight ||
					model.offerCheckAgain ? (
						<>
							{/*
							 * THE PINNED BAND HAS ITS OWN GROUND, AND THAT IS ITS RULE (design round 2,
							 * D1 part 3). Round 1 gave the rule above it `bg-hairline-strong`; the separator
							 * paints its own `divider-inset` background and that utility is not a Tailwind
							 * class, so tailwind-merge could not drop it - all three rules measured the same
							 * `#353023` in localOperatorDark. Even had the cascade gone the other way, a
							 * weight step cannot carry it: `hairline-strong` is 1.28:1 on this panel's ground
							 * against the divider's 1.09:1, which is not a visible step at 1x. The contract's
							 * instrument for something that is not part of the flow is a lightness step, so
							 * the band takes `surface` - the step below the panel's `elevated` - and that
							 * edge, not a hairline of any weight, is what says "below this is not a
							 * destination".
							 *
							 * FULL-BLEED, because a band inset by the panel's own `p-1` would hang a 4px
							 * frame of `elevated` under a strip that is meant to be the panel's last line.
							 * `-mx-1 -mb-1` reaches that padding on three sides and `rounded-b-md` follows the
							 * panel's own corner; `px-3` keeps the text on the same 12px the item labels start
							 * at (`p-1` + `px-2`), so the band's sentence does not step sideways.
							 */}
							<div
								data-device-band=""
								className="-mx-1 -mb-1 flex shrink-0 items-center gap-2 rounded-b-md bg-surface px-3 py-2"
							>
								{/*
								 * ONE BAND, FOUR SENTENCES, IN THE ORDER THAT MATTERS: a move in flight
								 * outranks everything (nothing here can be pressed anyway), then the read's
								 * own failure, then the consequence of the default pick.
								 */}
								{model.inFlight ? (
									<span
										data-device-in-flight=""
										className="min-w-0 flex-1 text-meta text-ink"
									>
										{model.inFlight}
									</span>
								) : model.readFailure ? (
									<span
										data-device-read-failure=""
										className="min-w-0 flex-1 text-meta text-warning"
									>
										{model.readFailure}
									</span>
								) : model.footer ? (
									<span
										data-device-footer=""
										className="min-w-0 flex-1 text-meta text-ink-dim"
									>
										{model.footer}
									</span>
								) : (
									<span className="min-w-0 flex-1" />
								)}
								{model.offerCheckAgain ? (
									<DropdownMenuItem
										data-device-recheck=""
										aria-disabled={busy || undefined}
										onSelect={() => {
											if (busy) return;
											onCheckAgain();
										}}
										className="shrink-0 px-1 py-0 text-meta"
									>
										{t("ui.chat.device.check_again")}
									</DropdownMenuItem>
								) : null}
							</div>
						</>
					) : null}
				</DropdownMenuContent>
			</DropdownMenu>
		</MenuHandOffProvider>
	);
};

/**
 * The control, and the one question a destructive pick has to ask.
 *
 * THE DIALOG IS THE CONFIRMATION for the default pick, because the default pick
 * DELETES A COPY - see `movePair` in `chat-device-model.ts` for what was wrong
 * with firing the transfer straight from the row, and for why the verbs are the
 * Mesh tab's own. A DRAFT never opens it: nothing exists to delete, the pick is a
 * setting, and the design says so ("in (a) the choice is free and reversible").
 */
export const ChatHeaderDevice = ({
	placement,
	model,
	sessionId,
	busy,
	onPick,
	onCheckAgain,
	remoteGroup,
	cloudGroup,
	cloudBusy,
	surface = "header",
}: {
	placement: DevicePlacement;
	model: DevicePickerModel;
	/** The live session a pick would MOVE; absent on a new chat. */
	sessionId?: string;
	/** A move this pane issued is in flight: the picker's own actions stand down. */
	busy: boolean;
	/**
	 * `keep` is the confirmation's own answer: false deletes the source copy.
	 * `consent` is the working-set consent the same dialog produced (the scope
	 * digest the user ticked for, or "without the working files"); absent when
	 * there was nothing to confirm.
	 */
	onPick: (
		deviceId: string | null,
		keep: boolean,
		consent?: WorkingSetConsent,
	) => "composer" | undefined;
	onCheckAgain: () => void;
	/** The rented-capacity group below the rule; see `DevicePicker`. */
	remoteGroup?: ReactNode;
	/** Radient Cloud section node (row + Compute submenu + quiet Run once…). */
	cloudGroup?: ReactNode;
	/** True while a live cloud session is provisioning or reclaiming. */
	cloudBusy?: boolean;
	/** Where this control is hosted (`splash` pill, `header` chip, or hidden `menu-host`). */
	surface?: ChatDeviceSurface;
}) => {
	useI18nLocale();
	/*
	 * WHERE THE CONVERSATION IS NOW, for the recall's loss sentence. A pick on a
	 * `gone` pane is a recall too - the copy the dialog names is the one on the peer
	 * that holds it - which is why both arms are here.
	 */
	const source =
		placement.kind === "remote" || placement.kind === "gone"
			? placement.name
			: null;
	const [ask, setAsk] = useState<{
		plan: MovePlan;
		alternatives: MovePlan[];
		risky: boolean;
		/** The destination's display name, for the working-set review. */
		destinationName?: string;
		/** A consent refusal's fresh manifest, shown instead of a new preflight. */
		seed?: MoveWorkingSetSeed | null;
		/** The option to pre-select on a refusal reopen (the user's earlier pick). */
		initialKeep?: boolean;
	} | null>(null);
	/*
	 * The question the dialog last asked, kept past its close so a consent
	 * refusal reopens the SAME question - Move/Copy pair and risk - as the Mesh
	 * tab does (`reopenAsk`, UX round 1 U4).
	 */
	const askedRef = useRef<MoveQuestion | null>(null);
	/*
	 * A CONSENT REFUSAL REOPENS THE DIALOG (design move-working-set §11.4). When the
	 * route refuses `working_set_changed` (the list moved after the tick) or
	 * `working_set_unconfirmed` (the move reached it without a reviewed list), the
	 * refusal carries the FRESH manifest; the honest next step is to show that list
	 * and ask again, un-ticked, not to leave a notice the user has to decode. The
	 * pane's refusal notice is dismissed because the dialog now says the same thing
	 * with the remedy in hand. Keyed on the refusal OBJECT so one refusal reopens
	 * the dialog once, and a cancel does not bring it back.
	 */
	const move = useChatDeviceStore((s) =>
		sessionId ? s.moves[sessionId] : undefined,
	);
	const dismissMove = useChatDeviceStore((s) => s.dismissMove);
	const reopenedRef = useRef<unknown>(null);
	/*
	 * When rendered inside the Overview card (`surface === "overview-row"`), an
	 * always-mounted `surface="menu-host"` sibling in `ChatContent` owns external
	 * `...` menu picker requests and refusal reopens so closing or minimizing
	 * Overview never drops a refusal dialog and both mounts never double-open.
	 */
	const ownsExternalRequests = surface !== "overview-row";
	useEffect(() => {
		if (!ownsExternalRequests) return;
		if (!sessionId || move?.kind !== "refused" || !move.plan) return;
		if (reopenedRef.current === move.refusal) return;
		const seed = workingSetReopen(move.refusal);
		if (!seed) return;
		reopenedRef.current = move.refusal;
		setAsk({
			...reopenAsk(askedRef.current, move.plan, source !== null),
			destinationName: move.name,
			seed,
		});
		dismissMove(sessionId);
	}, [ownsExternalRequests, move, sessionId, source, dismissMove]);
	/*
	 * THE HEADER MENU'S DOOR. The picker's open state is owned here, above the
	 * `DevicePicker` Radix root, because the chip and the overflow item both open it:
	 * the chip toggles this state directly, and the menu item INCREMENTS a store token
	 * (it cannot reach this component's props - it lives in `chat-header.tsx`, two
	 * trees away). The effect below turns a NEW token into an open panel. `open` also
	 * covers the chip path, so a chip press and a menu press are the same state.
	 */
	const [open, setOpen] = useState(false);
	const pickerRequest = useChatDeviceStore((s) =>
		sessionId ? s.pickerRequests[sessionId] : undefined,
	);
	/*
	 * THE TOKEN IS CONSUMED ONCE. A counter is compared against the last value THIS
	 * mount acted on rather than read for truthiness, so a stale token left in the
	 * store (the pane re-mounted, or a chip press having been served earlier) cannot
	 * pop the picker open on a frame the user did not ask for. Seeded with the value
	 * present at mount, which is "nobody asked yet" for this mount.
	 */
	const servedRequestRef = useRef(pickerRequest);
	/*
	 * THE ROW'S OPEN WAITS FOR THE MENU TO CLOSE (UX round 3, U6): the slot the picker
	 * hands its opener to, spent by `DevicePicker`'s `onCloseAutoFocus`. It is owned
	 * here because the picker's content outlives no state of its own - see
	 * `menu-handoff.ts` for why the open cannot happen at the press.
	 */
	const handOffTo = useRef<PickerHandOff>(null);
	useEffect(() => {
		if (!ownsExternalRequests) return;
		if (
			pickerRequest !== undefined &&
			pickerRequest !== servedRequestRef.current
		) {
			servedRequestRef.current = pickerRequest;
			setOpen(true);
		}
	}, [ownsExternalRequests, pickerRequest]);

	const choose = (row: DeviceRow) => {
		const recall = row.deviceId === model.self.deviceId;
		// Live Radient Cloud sessions cannot be mesh-transferred: picking a device
		// opens a NEW draft on that device instead of a Move confirmation dialog.
		if (placement.kind === "cloud") {
			if (onPick(recall ? null : row.deviceId, false) === "composer")
				handOffTo.current = "composer";
			return;
		}
		/*
		 * A NEW CHAT'S PICK IS A SETTING, answered on the first send: there is nothing
		 * to confirm and nothing is deleted. Only an accepted change can hand
		 * focus to the composer; the transfer path below still owns its dialog.
		 */
		if (!sessionId) {
			if (onPick(recall ? null : row.deviceId, false) === "composer")
				handOffTo.current = "composer";
			return;
		}
		const pair = movePair({
			sessionId,
			recall,
			/*
			 * THE ID ADDRESSES, THE NAME SPEAKS (QA Q2-1). `plan.to` is what
			 * `onChoose` hands back as the destination - the same value `transfer.mutate` puts on
			 * the wire and `findRow` looks up by `device_id` - so passing the row's NAME here
			 * sent `to: "build-box"`: the daemon's destination is an id, the receipt echoed a
			 * value the app could not resolve, and the pane painted "Moving to this device"
			 * because `findRow(model, "build-box")` found nothing. The verbs need the name, which
			 * is why both fields are here; a row of the picker's model has both.
			 */
			destination: { deviceId: row.deviceId, name: row.name },
			source,
		});
		setAsk({
			...pair,
			destinationName: row.name,
			/*
			 * RISK IS WHERE THE RUNTIME IS, and the dialog's own warning sentence is
			 * written from that end: "it is open elsewhere right now" is true of a
			 * conversation living on a peer (which is exactly the pick that ends in a
			 * recall) and false of one running in the pane the user is looking at.
			 */
			risky: source !== null,
		});
	};

	return (
		<>
			<DevicePicker
				model={model}
				busy={busy}
				onCheckAgain={onCheckAgain}
				onPick={choose}
				handOffTo={handOffTo}
				remoteGroup={cloudGroup ?? remoteGroup}
				open={open}
				onOpenChange={setOpen}
			>
				<ChipButton
					placement={placement}
					surface={surface}
					aria-busy={placement.kind === "moving" || cloudBusy || undefined}
				/>
			</DevicePicker>
			{/*
			 * ALWAYS MOUNTED, so the dialog's own exit transition is the dialog's (Radix
			 * animates on close, and a component that unmounted on close would cut it
			 * off). The closed shape reaches nothing: no button inside it is reachable
			 * while it is shut. The Mesh tab mounts its confirmation the same way.
			 */}
			<MoveConfirmDialog
				open={ask !== null}
				plan={ask?.plan ?? EMPTY_PLAN}
				alternatives={ask?.alternatives ?? []}
				risky={ask?.risky ?? false}
				busy={busy}
				workingSetSeed={ask?.seed ?? null}
				destinationName={ask?.destinationName}
				initialKeep={ask?.initialKeep}
				onCancel={() => setAsk(null)}
				onChoose={(plan) => {
					askedRef.current = ask;
					setAsk(null);
					onPick(
						plan.to === "local" ? null : plan.to,
						plan.keep,
						workingSetConsent(plan),
					);
				}}
			/>
		</>
	);
};
