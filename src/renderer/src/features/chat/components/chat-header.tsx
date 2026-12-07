import {
	AgentAvatarSlot,
	useAgentSlotMark,
} from "@shared/agent-avatar/agent-avatar-slot";
import { agentSuggestsPicture } from "@shared/agent-avatar/avatar-presence";
import { USER_CONTENT_CLASS } from "@shared/analytics/autocapture-privacy";
import {
	desktopFeatureEnabled,
	desktopFeatureState,
	useDesktopCapabilities,
} from "@shared/api/local-operator/desktop-hooks";
import { useProfiles } from "@shared/api/local-operator/profile-hooks";
import { Spinner } from "@shared/components/common/spinner";
import { togglePanelRailItem } from "@shared/components/navigation/panel-rail-actions";
import {
	Badge,
	Button,
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
	DropdownMenuTrigger,
	Skeleton,
} from "@shared/components/ui";
import { useHomeDirectory } from "@shared/hooks";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { useCanvasStore } from "@shared/store/canvas-store";
import {
	resolveDrawnRightSlotPane,
	useUiPreferencesStore,
} from "@shared/store/ui-preferences-store";
import { formatDirectory, middleTruncatePath } from "@shared/utils/path-utils";
import { showErrorToast, showWarningToast } from "@shared/utils/toast-manager";
import {
	Archive,
	ArchiveRestore,
	Check,
	Copy,
	FileText,
	FolderKanban,
	GitPullRequest,
	Globe,
	Info,
	MessageSquare,
	MessageSquareDashed,
	MonitorSmartphone,
	MoreHorizontal,
	Pencil,
	Rows3,
	SquareTerminal,
	Trash2,
	X,
} from "lucide-react";
import {
	type FC,
	type ReactNode,
	memo,
	useEffect,
	useRef,
	useState,
} from "react";
import type { SessionTemporaryInfo } from "../../../../../shared/desktop-session-contract";
import { HEADER_AVATAR_BOX, parseAgentAvatarSize } from "../agent-avatar-size";
import type { AskScope } from "../ask-queue";
import { archiveControlLabel } from "../chat-archived";
import {
	minutesLeft,
	showCountdown,
	temporaryMenuAction,
} from "../chat-temporary";
/*
 * THE ACT'S OWN WRITE (#893), the same module the sidebar row menu calls: one
 * door per surface, one implementation of what is copied and what it says.
 */
import { copySessionId } from "../copy-session-id";
import { moveGateReason, moveGateTone } from "../device/chat-device-model";
import { useChatDeviceStore } from "../device/chat-device-store";
import { useSessionCommand } from "../pickers/use-picker-backend";
import {
	TRANSCRIPT_DISPLAY_MODE_OPTIONS,
	parseTranscriptDisplayMode,
	transcriptDisplayModeLabel,
} from "../transcript-display-mode";
import { useAskClock } from "../use-ask-clock";
import { AsksScopeIcon } from "./asks/asks-scope-icon";
import {
	ChatHeaderIdentity,
	type HeaderIdentityData,
} from "./chat-header-identity";

/**
 * ChatHeaderProps
 * @property agentName - The name of the agent to display.
 * @property description - The description of the agent.
 * @property onOpenOptions - Optional callback for opening options/canvas.
 *
 * The header takes no run model: the menu's Run details row used to be gated on
 * one, and since the always-visible rail (D1) it is offered like the other panel
 * rows, because the pane opens to a notice when there is no model. The run
 * trigger itself lives on the panel rail (#872).
 */
type ChatHeaderProps = {
	agentName?: string;
	/**
	 * The local agent this conversation is bound to, for the picture left of the
	 * name (agent profile pictures, 2026-10-30). All three are optional and
	 * absent means the header draws exactly what it drew before: a backend that
	 * does not publish them, a draft, and a Team Bridge identity that is not a
	 * local agent all land here.
	 */
	agentAvatar?: {
		agentId: string;
		/**
		 * The BOUND AGENT's name - the editor link's address - never the chat
		 * title this header shows (QA round 1, Q-1). Null when the row names no
		 * bound agent; the picture still draws, but with no door (`owned` false).
		 */
		agentName: string | null;
		sha256: string | null;
		/** Whether the viewer owns the agent, i.e. whether the pencil appears. */
		owned: boolean;
	} | null;
	description?: string;
	/**
	 * The panel is mounted on a target whose identity is not known yet, and the
	 * catalogue names no agent or team for it either.
	 *
	 * Then the slot is HELD rather than filled. The fallback chain below used to
	 * render its last-resort sentence ("Canonical chat") in the frame after a
	 * click and replace it with the real agent name once the stream arrived, so
	 * the panel's only text in the wait was a placeholder wearing the clothes of
	 * a fact (design D3). A skeleton says "not known yet" and is not a claim;
	 * the identity replaces it the moment anybody knows it.
	 */
	descriptionPending?: boolean;
	/**
	 * The live session's identity, when the identity slot should offer the two
	 * switchers (a team menu and an agent menu) instead of the plain description
	 * string.
	 *
	 * `chat-page.tsx` computes it through `headerIdentityControlsShown` - the
	 * model's own gate - so this component never re-answers questions about
	 * capabilities or stream state it cannot see. Absent (a draft, a pending
	 * identity, a backend without `team_catalogue`) the slot renders the
	 * description exactly as it always did: that degradation is the feature's
	 * absent state, not a dead control.
	 */
	identity?: HeaderIdentityData | null;
	/**
	 * The device control: where this conversation runs, as one chip beside the
	 * identity slots.
	 *
	 * A NODE RATHER THAN A STATE OBJECT, deliberately. The control's facts live in
	 * three different stores (the draft row's own destination, this pane's move
	 * outcome, the mesh's peer reads) and its picker issues a transfer - none of
	 * which are this header's business, and each of which would put a network read
	 * and a mutation behind a component whose whole job is chrome. The page that
	 * owns the session and the draft composes it (`features/chat/device`), exactly
	 * as it composes `identity` from its own capability gate; withdrawn (no
	 * `features.peers`, no session and no draft) the title block renders as it did
	 * before the control existed.
	 *
	 * IT IS NOT IN THE ACTION CLUSTER. That cluster is icon-only - it cannot name a
	 * device, the globe in it already means "open the browser pane", and its shed
	 * ladder is a five-rung sequence a placement fact has no business joining.
	 */
	deviceSlot?: ReactNode;
	/**
	 * The New chat pane's agent/team chip (`chat-header-draft-target.tsx`): who
	 * will answer the conversation, chosen before the first send. A node for the
	 * same reason `deviceSlot` is one - the page owns the draft and the store
	 * write - and absent on every live pane, where `identity` is the switcher.
	 */
	draftTargetSlot?: ReactNode;
	/**
	 * The session the inline rename writes to, when this header offers rename.
	 *
	 * A session id rather than a callback, because the write path lives HERE now:
	 * the pencil opens an inline editor whose save runs `sessions.command`
	 * `rename` through `useSessionCommand` - the same hook and the same command
	 * `RenamePicker` submits (`destination-pickers.tsx`), so the two surfaces
	 * cannot disagree about what a rename is, and `/rename` from the composer or
	 * the options row keeps the picker it always had. Threaded from
	 * `chat-page.tsx` under the page's own `commands` capability gate, so a
	 * backend that cannot run commands withholds the whole affordance (and, on a
	 * draft, the session it would need) instead of rendering a dead pencil.
	 */
	renameSessionId?: string;
	/**
	 * In a header that owns the title, hold the pencil's 20px box (plus the
	 * group's gap) before `renameSessionId` exists - a new chat on a
	 * backend with `commands` (design round 1, D1a). The pencil mounted at the
	 * create hop and pushed the line beside it 24px right with no visible cause;
	 * an empty `aria-hidden` box of the same size makes that mount a swap in place.
	 */
	renameSlotReserved?: boolean;
	/**
	 * The conversation's own id, copied by the overflow menu's "Copy session ID"
	 * item (#893) - a DIFFERENT prop from `renameSessionId` above, and the two do
	 * not collapse into one.
	 *
	 * `renameSessionId` is the inline-rename WRITE path and is threaded only under
	 * the page's `commands` capability (a backend that cannot rename withholds the
	 * pencil and the id together), where this is a read of the id that needs no
	 * capability at all: copying an id writes nothing, and a conversation exists to
	 * be copied in exactly the states this header already offers archive and delete
	 * in. It is the same value `chat-content.tsx` holds as `sessionId` ("the
	 * canonical session this pane is showing, or undefined for a draft"), passed
	 * through unchanged - so the header copies what the pane is showing rather than
	 * a second reading of it.
	 *
	 * ABSENT ON A DRAFT: a draft has no session to name, so the item is simply not
	 * drawn (the same shape as `onSetArchived` / `onRequestDelete` above, which
	 * `chat-content.tsx` also leaves undefined there).
	 */
	sessionId?: string;
	/** Optional Guard opt-in inside the existing overflow, never a new header control. */
	startWorkMenu?: ((closeMenu: () => void) => ReactNode) | null;
	onOpenOptions?: () => void;
	/**
	 * The canvas store's key for this conversation (the chat's `agentId`).
	 * The canvas and linked-projects rows read it the way the rail's two canvas
	 * doors do: which door is "lit" is the canvas's VIEW, and both presses go
	 * through `togglePanelRailItem` so the menu and the rail cannot drift
	 * (canvas-projects round-1 U1/U2). Absent: the canvas row stays a plain
	 * toggle and the projects row is not drawn.
	 */
	canvasConversationId?: string;
	/**
	 * Whether THIS header is the element the OS's caption buttons sit over, and so
	 * must reserve their width at its trailing end.
	 *
	 * Passed by `chat-content.tsx`, which is the one component that knows: the right
	 * slot is EXCLUSIVE in the store (`claimRightSlot`), so either this header or an
	 * open pane's toolbar reaches the window's right edge and never both. A second
	 * mechanism - a hook measuring "am I at the right edge" - was considered and
	 * rejected: the store already holds the fact, and a measurement adds a
	 * `ResizeObserver` per row and a frame of lag before the buttons are clear.
	 *
	 * The reservation is a SPACER at the end of the row rather than padding, so it
	 * moves the action cluster left of the controls without taking width from the
	 * title: padding on the row would reserve the same pixels at both ends of the
	 * flex distribution.
	 */
	reserveTrailingChrome?: boolean;
	/**
	 * Opens the conversation's browser pane, or absent when this header cannot
	 * (`ChatContent` passes it only where there is a pane to open).
	 *
	 * The same shape as `onOpenOptions` above, and for the same reason: the canvas
	 * button is rendered from whether a host offered the action, so the header never
	 * has to know which routes or environments have a canvas — or, here, a browser.
	 *
	 * IT DOES NOT HIDE WHILE ITS PANE IS OPEN, and that is the fix for the operator's
	 * report (2026-09-23). The badge on this control is the only chrome that reports
	 * THIS conversation's waiting approvals, so a trigger that unmounted with the pane
	 * took the count off screen with it — the repo's own live evidence reads
	 * `badge: null` beside three live requests (`docs/evidence/browser-pane-live/`,
	 * where the pane is open), and "the badge is sometimes missing when a request IS
	 * outstanding" is that state. Its two neighbours still hide, and the difference is
	 * what each control CARRIES: the canvas and console buttons hold a mark that says
	 * "there is something in there", which the open pane already says, while this one
	 * holds a COUNT the pane does not put in the header. So it is a real toggle rather
	 * than the "no-op with a tooltip" the old rule hid — that objection was about a
	 * control that re-OPENED a pane already on screen, and this one closes it.
	 *
	 * It reads `isBrowserPaneOpen` for the same reason the canvas button reads
	 * `isCanvasOpen`: the pane is a property of the window's right slot, so the control
	 * that opens it and the slot that renders it have to answer from ONE field.
	 */
	onToggleBrowser?: () => void;
	/**
	 * Opens the conversation's console pane, or absent when this header has none.
	 *
	 * The fourth occupant of the same slot and the same shape as `onToggleBrowser`:
	 * the header renders the trigger from whether a host offered the action, hides it
	 * while the pane is up (the pane carries its own close), and never decides itself
	 * which pane is showing.
	 */
	onOpenConsole?: () => void;
	/**
	 * Opens (or closes) the conversation's CODE REVIEW pane, or absent when this
	 * header has none (agent review round 1, N1).
	 *
	 * The fifth occupant of the same slot, the same shape as `onOpenConsole` -
	 * except that its write TOGGLES, because the code pane has no toolbar of its
	 * own in this header and the menu is its only door from the keyboard: a
	 * label that flipped to "Close code review" over a press that only ever
	 * opened would be one control stating two things. The label and the action
	 * both read the store's live flag.
	 */
	onOpenCodeReview?: () => void;
	/**
	 * THE ASKS DOOR, AS THIS HEADER CARRIES IT NOW (#896): the control it used to
	 * render - a trigger beside the `...` menu, badge and all - moved to the panel
	 * rail with the four panel doors, and this prop is what the menu's asks entry
	 * toggles (the entry's own comment argues why parity puts it there). It is the
	 * header's remaining door to the queue, and the only one a narrow window has.
	 *
	 * IT OPENS A SURFACE RATHER THAN NAVIGATING, which is why it was in this cluster
	 * at all. The row it replaced in the sidebar was a destination-shaped row whose
	 * press already opened a pane (`paneDoor`), and the small panel glyph it carried
	 * beside the label was the tell the operator read: it was always meant to OPEN a
	 * surface rather than BE one. The pane it opens is the family's second scope
	 * (`AskScope`), so one control serves both queues rather than a route for one.
	 *
	 * `asksScope` is what the header still REPORTS, not a second door: it rides the
	 * same `setAskDrawerOpen(open, scope)` the store already keeps, so the surface
	 * paints the queue the door promised - and it picks the menu row's glyph, the
	 * control's only remaining state mark (`AsksScopeIcon`).
	 *
	 * ABSENT means the host has no asks to offer (a backend that publishes none, or
	 * a draft on a backend that answers no aggregate route), and the menu entry is
	 * then not rendered at all - the same fail-closed rule the trigger it replaces
	 * kept, and the same one the composer chip follows: no affordance that can never
	 * be satisfied.
	 */
	onToggleAsks?: () => void;
	/** Which queue the asks door opens, so the menu row's glyph says which set it
	 * will show - the sidebar row's `All asks` label and `across all conversations`
	 * sentence, now spoken by the rail item and this row. */
	asksScope?: AskScope;
	/** Whether the asks surface is up, so the menu row can say `Close asks` rather
	 * than `Open asks` - the toggle idiom the browser row beside it already keeps. */
	asksOpen?: boolean;
	/**
	 * Whether THIS conversation is archived, as the pane knows it, and whether the
	 * backend can hold archived conversations at all.
	 *
	 * `archived` is a plain boolean rather than a lookup here for the reason the
	 * header takes `archived`: the pane owns the canonical stream and the session
	 * store, and this component is rendered by stories with fixtures and by the
	 * legacy path with nothing. `archiveEnabled` is the capability, passed down
	 * rather than re-read, so the pill and the sidebar's control cannot gate on two
	 * different answers.
	 */
	archived?: boolean;
	archiveEnabled?: boolean;
	/**
	 * The session's own actions: archive/unarchive it, and delete it permanently.
	 *
	 * Absent when the host cannot offer them (no capability, or a pane with no
	 * session), which is what keeps the menu out of the DOM entirely rather than
	 * rendering a set of items that do nothing - the same fail-closed rule the
	 * archive slot in the sidebar follows.
	 *
	 * `onRequestDelete` OPENS a confirmation and deletes nothing: the wire requires
	 * a confirmed delete, so this component's job ends at asking.
	 *
	 * `onSetArchived` ends the same way for ONE of its two directions since
	 * 2026-09-30: `true` (archive) opens the archive confirmation and writes nothing,
	 * while `false` (restore) writes straight through - the restore is one press on
	 * every surface that offers it. Both halves are the HOST's (`chat-content.tsx`),
	 * which is where the store's one archive path lives.
	 */
	onSetArchived?: (archived: boolean) => void;
	deleteEnabled?: boolean;
	onRequestDelete?: () => void;
	/**
	 * Temporary chats (`features.temporary_chats`), passed down like the archive
	 * pair so the header and the sidebar gate on one answer.
	 *
	 * `temporary` is the live chat's state (`null`: not temporary). `temporaryDraft`
	 * is present only on a DRAFT under the capability: the dashed toggle that
	 * decides whether the chat is created temporary. `onKeepTemporary` writes
	 * straight through (the safe direction, no confirmation); `onMakeTemporary`
	 * OPENS the host's confirmation and writes nothing itself.
	 */
	temporaryEnabled?: boolean;
	temporary?: SessionTemporaryInfo | null;
	temporaryDraft?: {
		on: boolean;
		/**
		 * The draft is aimed at another device: a temporary chat there is contract
		 * §8 deferred scope (the core answers 422), so the switch is disabled and
		 * says why rather than offering a create that cannot succeed.
		 */
		peerDestination?: boolean;
		onToggle: (on: boolean) => void;
	};
	onKeepTemporary?: () => void;
	onMakeTemporary?: () => void;
	/** A fixed clock (epoch ms) for stories and frames; the live header ticks. */
	temporaryNowMs?: number;
};

/**
 * The path chip's character budget. 40 characters of 12px Geist Mono is about
 * 290px: enough for `~/…/workspace/local-operator-ui`-sized paths whole, and
 * little enough that at 1024 with the sidebar docked the title keeps its line
 * (the D6 frames: a 330px path beside a truncated title).
 */
const PATH_CHIP_CHARS = 40;

/**
 * The header's mark and its door onto the picture editor.
 *
 * A COMPONENT RATHER THAN A CONDITIONAL INSIDE THE HEADER, because what it draws
 * comes from hooks: the bytes and whether a write is in flight. Mounted only when
 * the header HAS an agent (`agentAvatar` non-null), so a draft, a Team Bridge
 * identity or a backend that publishes no agent id still touches no query client.
 *
 * WHAT IT DRAWS IS `decideAvatarMark`'s ANSWER, shared with the transcript's turn
 * head so the two cannot disagree:
 *
 *  - a picture whose bytes resolved, with the pencil door for an owned agent;
 *  - NO PICTURE - never had one, a digest whose bytes do not resolve, an agents
 *    list that could not be read - draws NOTHING for a regular session, owned or
 *    not, and the title row keeps the 20px line main always had (operator,
 *    2026-11-04: most sessions are simple tasks delegated to a generic role, and
 *    an empty mark should not cost them space or attention). There is therefore
 *    never a pencil door onto an empty plate;
 *  - THE EXCEPTION: an owned, bound PROACTIVE-class agent or the chief of staff
 *    (`agentSuggestsPicture`) draws the placeholder door - a dashed ring and a
 *    camera - because those are the agents the operator relates to as someone.
 *    This header is the only surface that asks for it;
 *  - while a claimed picture's bytes are still cold, a plain plate holds the box
 *    so the title does not move when the face lands;
 *  - a picture being replaced keeps drawing, door closed; a first picture being
 *    written under the placeholder keeps its box as a busy plate.
 *
 * It is 20px by default and follows the reader's size setting (`agent-avatar-
 * size.ts`), capped at 32px so the 40px bar never grows.
 */
export const ChatHeaderAvatar: FC<{
	agent: NonNullable<ChatHeaderProps["agentAvatar"]>;
}> = ({ agent }) => {
	const { avatar } = useHeaderAvatar(agent);
	return avatar;
};

/**
 * The header's mark and the height of the title row that holds it, decided in
 * ONE place so the row and the mark cannot disagree (agent review n-2): the row
 * follows the size table only when a mark is drawn, and keeps the historical
 * 20px line otherwise. The title block clips to one line (`overflow-clip`) when
 * no identity controls share it, and that line was exactly the 20px avatar's
 * height, so a taller mark needs a taller row (the bar stays 40px: the table caps
 * at 32).
 */
const useHeaderAvatar = (
	agent: NonNullable<ChatHeaderProps["agentAvatar"]>,
): { avatar: ReactNode; rowClassName: string } => {
	const size = parseAgentAvatarSize(
		useUiPreferencesStore((state) => state.agentAvatarSize),
	);
	const box = HEADER_AVATAR_BOX[size];
	/*
	 * The class lives on the profile, not the session row; the read is the one
	 * shared `profiles.list` query chat already makes for the turn head, so it
	 * costs no extra request. Only an owned agent can be suggested to (a claimed
	 * digest whose bytes fail must draw what an absent one draws, so the digest
	 * does not gate the read). Until it answers, nothing is suggested.
	 *
	 * WHILE IT IS PENDING THE HEADER HOLDS A PLATE (D1 / m2): drawing nothing and
	 * then the door once `action_class: "proactive"` arrives shifts the title
	 * 24px on a cold start. The trade is that a regular session's header holds
	 * the same plate for that read and then drops it - accepted because the key
	 * is the turn head's shared `["desktop","profiles"]` query (chat-page reads
	 * it first), so on a warm path it is never pending and no plate is drawn.
	 * `isPending` is also true for a DISABLED query, hence the same gate as
	 * `enabled`; the chief of staff is known by name and never waits.
	 */
	const capabilities = useDesktopCapabilities();
	const readsClass =
		agent.owned &&
		desktopFeatureEnabled(capabilities.data, "profile_catalogue");
	const profiles = useProfiles(readsClass);
	const suggestPicture = agentSuggestsPicture(agent.agentName, profiles.data);
	const mark = useAgentSlotMark({
		agentId: agent.agentId,
		agentName: agent.agentName,
		sha256Hint: agent.sha256,
		owned: agent.owned,
		pictureDoor: true,
		suggestPicture,
		suggestPending: readsClass && profiles.isPending && !suggestPicture,
		// The box below is what the picture is drawn at, so it is what to ask for.
		cssPx: box.px,
	});
	if (!mark) return { avatar: null, rowClassName: NO_MARK_ROW };
	return {
		rowClassName: box.rowClassName,
		avatar: (
			<span className="me-1 flex shrink-0 items-center">
				<AgentAvatarSlot
					mark={mark}
					boxClassName={box.className}
					glyphClassName={box.glyphClassName}
					hitClassName={box.hitClassName}
					agentName={agent.agentName}
				/>
			</span>
		),
	};
};

/** The title row's height with no mark drawn: the line main always had. */
const NO_MARK_ROW = "h-5";

type HeaderAvatarParts = { avatar: ReactNode; rowClassName: string };

const WithHeaderAvatar: FC<{
	agent: NonNullable<ChatHeaderProps["agentAvatar"]>;
	children: (parts: HeaderAvatarParts) => ReactNode;
}> = ({ agent, children }) => children(useHeaderAvatar(agent));

/**
 * WHY THIS IS A COMPONENT AND NOT A HOOK CALL IN `ChatHeader` (agent review M1).
 * The mark's reads go through `useQueryClient`, which throws without a provider,
 * and a header with NO bound agent (a draft, a packaged profile, every panel
 * test mount) has no picture to read. A hook called in the header body ran for
 * every header; a component that owns the hook and renders only when there is an
 * agent keeps the no-agent header on exactly the code path it always had - no
 * query client, no store read - while the row class and the mark still come from
 * one call.
 */
const HeaderAvatarScope: FC<{
	agent: ChatHeaderProps["agentAvatar"];
	children: (parts: HeaderAvatarParts) => ReactNode;
}> = ({ agent, children }) =>
	agent ? (
		<WithHeaderAvatar agent={agent}>{children}</WithHeaderAvatar>
	) : (
		children({ avatar: null, rowClassName: NO_MARK_ROW })
	);

/**
 * The live temporary chat's STATE: the archived pill's sibling with a dashed
 * edge, neutral at rest. In the last five minutes (and never while a hold
 * applies) it turns to the existing warning badge and counts down, with a Keep
 * action beside it - the archived pill + restore pair's arrangement. It
 * re-renders on the ask clock's 30 s cadence; nothing animates.
 */
const TemporaryPill: FC<{
	info: SessionTemporaryInfo;
	nowMs?: number;
	onKeep?: () => void;
}> = ({ info, nowMs, onKeep }) => {
	const now = useAskClock(true, nowMs) / 1000;
	const counting = info.hold == null && showCountdown(info.deletes_at, now);
	const minutes = counting ? minutesLeft(info, now) : null;
	if (counting && minutes !== null) {
		return (
			<>
				<Badge
					shape="pill"
					variant="warning"
					className="border-dashed"
					data-session-temporary-pill="countdown"
				>
					<MessageSquareDashed aria-hidden="true" />
					{t("ui.chat.header.temporary_ends_in", { minutes })}
				</Badge>
				{onKeep && (
					<Button variant="ghost" size="sm" onClick={onKeep}>
						{t("ui.chat.header_menu.keep_chat")}
					</Button>
				)}
			</>
		);
	}
	return (
		<Badge
			shape="pill"
			className="border-control border-dashed"
			data-session-temporary-pill="live"
			title={t("ui.chat.header.temporary_hint")}
		>
			<MessageSquareDashed aria-hidden="true" />
			{t("ui.chat.header.temporary")}
		</Badge>
	);
};

export const ChatHeader: FC<ChatHeaderProps> = memo(
	({
		agentName = "Local Operator",
		agentAvatar = null,
		description = t("ui.chat.header_menu.default_description"),
		descriptionPending = false,
		identity,
		deviceSlot,
		draftTargetSlot,
		renameSessionId,
		renameSlotReserved = false,
		sessionId,
		startWorkMenu,
		onOpenOptions,
		canvasConversationId,
		reserveTrailingChrome = false,
		onToggleBrowser,
		archived = false,
		archiveEnabled = false,
		onSetArchived,
		deleteEnabled = false,
		onRequestDelete,
		temporaryEnabled = false,
		temporary = null,
		temporaryDraft,
		onKeepTemporary,
		onMakeTemporary,
		temporaryNowMs,
		onOpenConsole,
		onOpenCodeReview,
		onToggleAsks,
		asksScope = "session",
		asksOpen = false,
	}) => {
		/*
		 * THE MOVE ITEM'S OWN FACTS, read here for the same reason the chip reads them in
		 * `ChatDeviceSlot`: the gate is not a preference of this menu, it is the backend's
		 * own answer about whether a conversation can be moved at all. `peers` is what
		 * makes any device surface exist (a control for a capability the backend cannot
		 * serve advertises something that cannot work - `app.tsx`'s rule), and
		 * `session_transfer` gates the move inside that. Read here rather than threaded
		 * from the page, so the menu and the chip cannot drift about which gate is closed.
		 */
		// Labels follow locale changes without resetting editor/menu state or effects.
		useI18nLocale();
		const capabilities = useDesktopCapabilities();
		const peerState = desktopFeatureState(capabilities.data, "peers");
		const transferState = desktopFeatureState(
			capabilities.data,
			"session_transfer",
		);
		/*
		 * THE REASON THE DOOR IS SHUT, FROM EACH GATE'S OWN STATE (design round 1, D1/D2).
		 * `peerState` is the outer gate - without `peers` no device surface exists at all -
		 * so it is asked first; the inner gate's reason (`below-version`) is the fallback.
		 * `undefined` when both are enabled.
		 */
		const moveReason =
			moveGateReason(peerState) ?? moveGateReason(transferState) ?? undefined;
		/* The reason's ink follows the STATE (design round 2, D8): a wait is not a gate. */
		const moveTone = moveGateTone(
			moveGateReason(peerState) !== null ? peerState : transferState,
		);
		const requestPicker = useChatDeviceStore((s) => s.requestPicker);
		/*
		 * The overflow menu's own open state and the pending move, both needed together:
		 * see the menu root's note on why the ask waits for the menu to close.
		 */
		const [menuOpen, setMenuOpen] = useState(false);
		// A draft shows the toggle, never the pill or the menu item: it has no
		// conversation for either to describe yet.
		const temporaryInfoShown =
			temporaryEnabled && !temporaryDraft ? temporary : null;
		const temporaryAction = temporaryMenuAction(
			temporaryEnabled &&
				(onKeepTemporary !== undefined || onMakeTemporary !== undefined),
			temporaryDraft !== undefined,
			temporaryInfoShown,
		);
		const moveRequestedRef = useRef(false);
		/*
		 * THE CANVAS SLOT'S TWO DOORS, read as the rail reads them (`panel-rail.tsx`):
		 * Projects is "open" while the canvas is drawn on its Projects view, Canvas
		 * while it is drawn on any other view, so each row's verb matches what its
		 * press will do.
		 */
		const drawnPane = useUiPreferencesStore(resolveDrawnRightSlotPane);
		const canvasOnProjects = useCanvasStore((state) =>
			canvasConversationId
				? state.conversations[canvasConversationId]?.viewMode === "projects"
				: false,
		);
		const canvasRowOpen = drawnPane === "canvas" && !canvasOnProjects;
		const projectsRowOpen = drawnPane === "canvas" && canvasOnProjects;
		/*
		 * The code review pane's bound, read for the `...` menu's entry (N1): the
		 * label flips with the SAME store field `onOpenCodeReview` toggles, so the
		 * menu cannot state a pane that is not the one on screen.
		 */
		const isCodeReviewPaneOpen = useUiPreferencesStore(
			(s) => s.isCodeReviewPaneOpen,
		);
		/*
		 * The transcript display mode (issue #756), read here for the OVERFLOW MENU so
		 * the choice is reachable from the conversation the reader is looking at rather
		 * than only from the Settings page. Read raw and parsed on the way in, the rule
		 * every reader of a persisted union follows (see `parseTranscriptDisplayMode`).
		 */
		const transcriptDisplayMode = useUiPreferencesStore(
			(s) => s.transcriptDisplayMode,
		);
		/*
		 * The active mode, judged once for every reader in this file (agent review
		 * round 1, m3): the submenu trigger NAMES it so the control describes its own
		 * state, and the radio group marks it - one parse, so the two cannot disagree
		 * about which mode the menu is stating.
		 */
		const activeTranscriptDisplayMode = parseTranscriptDisplayMode(
			transcriptDisplayMode,
		);
		const setTranscriptDisplayMode = useUiPreferencesStore(
			(s) => s.setTranscriptDisplayMode,
		);
		/*
		 * The run panel's setter, read here for the OVERFLOW MENU. The rail's run item
		 * (`RunDetailsTrigger`) owns the button and its focus-return; both paths write the
		 * same store field, so they cannot disagree about whether the pane is up.
		 */
		const setRunPanelOpen = useUiPreferencesStore((s) => s.setRunPanelOpen);
		/*
		 * The account's home directory, for the quiet path in the title row. Shared with
		 * the composer's directory chip (`useHomeDirectory`), so one IPC round trip
		 * answers both and the two surfaces cannot abbreviate the same path differently.
		 */
		const homeDirectory = useHomeDirectory();
		/*
		 * THE QUIET PATH, RESOLVED ONCE, AND NOTHING WHEN THERE IS NOTHING TO SAY (UX round 1,
		 * U11).
		 *
		 * `formatDirectory` shortens a path under the home directory to its `~` form, and for a
		 * directory that IS the home directory the answer is the bare string `~`. A new chat's
		 * default working directory is exactly that, so the title row read `New chat  ~` - a
		 * lone tilde with nothing after it, which reads as a string something truncated rather
		 * than as a place (§C2/U18: "either the resolved path or nothing"). Measured on the live
		 * app at 1024, 1380 and 800 in the empty state, which is the state a new chat opens in.
		 *
		 * Suppressing it is the spec's second option and the honest one: the value IS the home
		 * directory, and a chip whose whole content is the abbreviation of "where you already
		 * are" identifies no directory. The composer's chip three inches below still names the
		 * project, so nothing is lost. `description` also carries prose (a draft's sentence, a
		 * starting run's target name) and those are not paths: `formatDirectory` returns them
		 * unchanged, so they are only ever suppressed by being genuinely empty.
		 */
		const shownDescription = formatDirectory(description, homeDirectory);
		const showDescription = shownDescription !== "~" && shownDescription !== "";
		// Controls in the title block keep the row from wrapping (see the row's
		// class below): the live identity pair, or a New chat's agent/team chip.
		const noWrapControls = Boolean(identity) || Boolean(draftTargetSlot);
		// Read here rather than passed in: the pane is a property of the window's right
		// slot, so the control that opens it and the slot that renders it have to answer
		// from ONE field — the same reason the canvas button reads `isCanvasOpen` itself.
		const isBrowserPaneOpen = useUiPreferencesStore((s) => s.isBrowserPaneOpen);
		// The console's own field, read for the same reason and from the same place.
		const isConsolePaneOpen = useUiPreferencesStore((s) => s.isConsolePaneOpen);
		// The run panel's own field, for the menu row's verb, read for the same reason.
		const isRunPanelOpen = useUiPreferencesStore((s) => s.isRunPanelOpen);

		/*
		 * THE CANVAS CHORD LEFT THIS FILE (issue #928). It used to be bound here, on
		 * the document, wherever `onOpenOptions` was answered (UX round 2, U14 kept it
		 * while the control that prints it moved to the rail) — and a user-assignable
		 * chord cannot live in one component's effect: the registry's default for
		 * `panel.canvas` is the same `⌘⇧C`, and the one router (`useKeymapShortcuts`,
		 * mounted in `app.tsx`) answers it through the shared rail toggle. Keeping
		 * both would give one chord two answers the moment anyone rebinds. The `...`
		 * menu's Open canvas row below is a door, not a chord, and stays.
		 */

		/*
		 * THE INLINE RENAME (the operator's report, 2026-09-26): "the rename
		 * interaction ... only happens when you hover to the right of the
		 * conversation title but not on the title itself ... double clicking also
		 * allows for edit ... inline edit with enter or unfocus to save, esc or
		 * click x to cancel (pencil turns into an X)".
		 *
		 * ONE WRITE PATH, TWO SURFACES. The pencil used to open `RenamePicker`
		 * through the page's dispatcher; that door is still `/rename`'s (the
		 * composer and the options row) and this surface stops using it. The editor
		 * submits `sessions.command` `rename` through the SAME hook and the same
		 * command the picker runs (`useSessionCommand`, `destination-pickers.tsx`),
		 * so the two surfaces cannot diverge, and the page still gates the whole
		 * affordance on `commands` (`renameSessionId` is absent without it) - no
		 * dead pencil on a backend that cannot run commands.
		 *
		 * NO OPTIMISTIC LABEL: a save closes the editor and nothing else - the
		 * title repaints from the canonical stream when the owner publishes the new
		 * name, the same rule the identity controls state for a switch. The ONE
		 * case the editor stays open for is a FAILED save, with the typed value
		 * kept: the owner's own text goes to the app's toast channel (the identity
		 * pattern), and discarding the user's typing because the backend refused it
		 * would make them type it twice - the convention the composer's returned
		 * payload already ships for a failed submit.
		 *
		 * THE BLUR RACE, AND WHICH LATCH CLOSES IT. Three exits want the same
		 * moment: Enter saves, blur saves, the X cancels. A blur arriving after a
		 * cancel - or after a save already ran - must not re-run anything, so all
		 * three go through one phase latch (`edit` -> `saving` -> `closed`) and a
		 * blur that finds the latch past `edit` no-ops. The X press also consumes
		 * its own `mousedown` (`preventDefault`) so the input never even blurs on
		 * that path, and a multi-click's second press is let go (`event.detail >
		 * 1`), so double-clicking the PENCIL cannot open-then-cancel in one
		 * gesture.
		 *
		 * THE BOX IS MEASURED BEFORE IT IS REPLACED. The input takes the title's
		 * own width, read off the box it is replacing, because the identity
		 * controls sit on the same line right after it: letting the field size
		 * itself would move them (and the clipped wrap) mid-gesture, and the
		 * contract this header's rounds fixed is that the row does not reflow under
		 * the pointer. The ramp is the h2's own (`font-medium text-body text-ink`),
		 * so the swap is a box carrying the same ink in the same place.
		 *
		 * FOCUS RETURNS TO THE CONTROL when an explicit gesture closes the editor
		 * (Enter, Escape, the X); a blur-close leaves focus wherever the user put
		 * it. Without the return, Escape on a keyboard walk dropped focus onto
		 * `<body>` - the defect UX round 1 (U2) found on the pane triggers.
		 */
		const renameCommand = useSessionCommand(renameSessionId ?? "");
		/* The in-flight span of the save, read from the hook's own `busy` rather than
		 * tracked a second time here: it is true from the `run` call to its settle,
		 * which is exactly the span in which a submitted save is committed - the field
		 * freezes and the slot shows the spinner (see the U1/U3 notes at both). */
		const renameSaving = renameCommand.busy;
		const [renaming, setRenaming] = useState(false);
		const [renameDraft, setRenameDraft] = useState("");
		const [renameWidth, setRenameWidth] = useState<number | null>(null);
		const renamePhaseRef = useRef<"edit" | "saving" | "closed">("closed");
		const renameInputRef = useRef<HTMLInputElement | null>(null);
		const renameTitleRef = useRef<HTMLHeadingElement | null>(null);
		const renameControlRef = useRef<HTMLButtonElement | null>(null);

		const startRename = () => {
			if (!renameSessionId || renaming) return;
			const box = renameTitleRef.current?.getBoundingClientRect();
			/*
			 * CEIL, not the exact fraction, and the difference is measured rather than
			 * argued: the input's text engine lays the same string a hair wider than
			 * the h2 laid it (217.0 against 216.86 at this ramp), so an exact pin
			 * would leave the field ~0.14px short of its own text - scrollWidth past
			 * clientWidth, a clipped glyph tail - while the ceil costs the cluster
			 * +0.14px of sub-pixel growth. Two reads of ONE unchanged box already
			 * span 0.17px on this host, so neither is visible; keep the side that
			 * cannot clip text.
			 */
			setRenameWidth(box ? Math.ceil(box.width) : null);
			setRenameDraft(agentName);
			renamePhaseRef.current = "edit";
			setRenaming(true);
		};

		const closeRename = (restoreFocus: boolean) => {
			/* The latch closes BEFORE the focus move: focusing the control blurs the
			 * input, and that blur must find the latch past `edit` so it cannot run a
			 * save on the way out (the race this sequence exists for). */
			renamePhaseRef.current = "closed";
			if (restoreFocus) renameControlRef.current?.focus();
			setRenaming(false);
		};

		const commitRename = async (restoreFocus: boolean) => {
			if (renamePhaseRef.current !== "edit") return;
			const next = renameDraft.trim();
			if (!next || next === agentName) {
				/* Empty or unchanged: exit, no command - the picker's
				 * disabled-submit rule, stated as an outcome. */
				closeRename(restoreFocus);
				return;
			}
			renamePhaseRef.current = "saving";
			const { result } = await renameCommand.run(
				"rename",
				next,
				t("ui.chat.header_menu.rename_failed"),
			);
			if (result.tone === "error") {
				showErrorToast(result.text);
				/* Re-open only if the editor was still the user's current move: a
				 * cancel during the flight keeps its outcome (the toast still
				 * reports the failed command). */
				if (renamePhaseRef.current === "saving") {
					renamePhaseRef.current = "edit";
					/* THE RETRY STARTS WHERE THE VALUE IS (UX round 1's U4): a failed
					 * save leaves the editor open with the typed value, so the field
					 * gets its focus back - the Enter path never lost it, and the blur
					 * path used to leave the editor open but unfocused on `body`. */
					renameInputRef.current?.focus();
				}
				return;
			}
			if (result.tone === "warning") showWarningToast(result.text);
			/* ONLY THIS SAVE MAY CLOSE THE EDITOR (agent review round 1's MINOR-1):
			 * the latch is read back before acting, so a stale resolution can never
			 * close an editor that came after it - the error branch above guards the
			 * same case, and this closes the latch's completeness. */
			if (renamePhaseRef.current === "saving") closeRename(restoreFocus);
		};

		/*
		 * The editor opens FOCUSED AND SELECTED: the gesture's point is to type a
		 * replacement, and the selection makes the first keystroke replace the name
		 * rather than append to it (the picker cannot offer this - its field opens
		 * empty). An effect rather than `autoFocus` so the selection lands after the
		 * node is committed, which is the order the double-click path needs.
		 */
		useEffect(() => {
			if (!renaming) return;
			const input = renameInputRef.current;
			if (!input) return;
			input.focus();
			input.select();
		}, [renaming]);

		return (
			<header
				/*
				 * THE TOP ROW IS THE WALK'S SECOND REGION (§C4), and it is a real `<header>`
				 * landmark rather than a `div` with a role because that is what it is: one row
				 * heading the conversation pane, carrying the title, the working directory and
				 * the action cluster. `tabIndex={-1}` is the door - `F6` entering this region
				 * lands on the row itself, which is the only sane target for a row whose
				 * controls are its own children and whose first control would otherwise depend
				 * on which of them happened to be drawn at this width (`⋯` absorbs whatever the
				 * row drops).
				 *
				 * NO `aria-label`: a landmark that is not `banner` is named by the section it
				 * heads, and this one heads the pane the reader is looking at. §C4 names the
				 * three regions that needed a name (`Chats`, `Conversation`, `Message
				 * composer`) and this is not one of them.
				 */
				data-chat-region="header"
				data-region-entry
				tabIndex={-1}
				/*
				 * ONE ROW, 40px, and no rule under it.
				 *
				 * IT WAS 56px WITH TWO LINES (`text-heading` name over a `text-body-sm`
				 * description). Three things end here:
				 *
				 *  - THE SECOND LINE. The description slot carried the working directory as a
				 *    RAW ABSOLUTE PATH (`/Users/damian/.local-operator/sessions/…`), truncated
				 *    from the right, so the segment that identifies the directory was the part
				 *    that got cut - while the composer's chip three inches below abbreviated the
				 *    same path to `~/.local…` (D7). It is now one row with the title, `~`-formed
				 *    by the chip's own rule (`formatDirectory`), and the raw value stays in the
				 *    tooltip so nothing becomes un-recoverable.
				 *  - THE 16px STEP. `text-heading` on the conversation's name made the bar's
				 *    loudest text the name of the thing the reader is already inside; the title
				 *    is `text-body` (14) now, one step above the rows it heads, which is what the
				 *    reference products do.
				 *  - THE BOUNDARY. `border-control border-b` drew a 1px line the transcript was
				 *    cut off against, with no fade (D6). The separation is the transcript's own
				 *    top edge dissolving instead - a 24px mask, in `styles/index.css`, keyed on
				 *    `data-lo-canonical-transcript` - and a boundary that is a fade does not also
				 *    need a rule.
				 *
				 * 40 is the app's existing toolbar step (`h-10`: every pane toolbar, the
				 * sidebar's brand row, the chrome lane's neighbour), and it is what lets the
				 * sidebar's brand row and this row share one line once the macOS lane is
				 * shell-level. The row is a DRAG REGION and every control in it opts out
				 * (`data-titlebar-no-drag` on the cluster, on the archived pair and on the
				 * title block), which is
				 * the vocabulary `styles/index.css` gates on `data-chrome-mode` +
				 * `data-chrome-platform` (agent review round 1's R9: this sentence still named
				 * `data-titlebar-platform`, the gate THIS PR REMOVED - and
				 * `scripts/titlebar-options.test.mjs` asserts the old name cannot survive in
				 * the CSS, so this comment was the one place it did).
				 *
				 * `@container/chathdr` is the row's own width, which is what the title's
				 * floor needs to ask about. It is NOT the viewport: this header narrows
				 * when a right-slot pane opens, and the pane is exactly the state where an
				 * unfloored title disappeared (design round 1, D1 - measured: the title's
				 * box held no ink at all while the pane was up, because `flex-1 min-w-0`
				 * lets it yield before any control does).
				 *
				 * The transcript's 24px gutter looked too wide next to the whitespace
				 * above the title. Use a 16px start inset instead of making the toolbar
				 * taller and taking room from the transcript. Keep it on the row so the
				 * title and inline rename share an edge, and keep it logical for RTL.
				 * The unlayered workspace rule in `styles/index.css` sets the end only:
				 * a start declaration there once overrode the utility with 4px. The
				 * trailing controls keep `pe-4` (12px in the framed workspace).
				 */
				className={cn(
					"@container/chathdr flex min-h-10 shrink-0 items-center gap-3 ps-4 pe-4",
				)}
				data-tour-tag="chat-header"
				data-titlebar-drag=""
			>
				{/*
				 * NO LEADING GLYPH (§C2; design round 1, D6). A robot in a filled 32px tile
				 * led this row, which brought the deleted transcript avatar back into the
				 * header; the row starts with the conversation's title.
				 */}
				{/* `flex-1` as well as `min-w-0`: the block was min-w-0 inside a row
				 * whose only other content is an `ms-auto` action, so it yielded before
				 * the empty space did - the description clipped mid-sentence at 760px
				 * while 220px of bar sat unused to its right. Growing first means the
				 * text truncates only once there is genuinely no room left. */}
				{/* THE FLOOR IS THE POINT, AND IT IS CONDITIONAL ON THE ROOM THAT PAYS FOR IT
				 * (design round 1, D1; agent review round 2, Q-1).
				 *
				 * `flex-1 min-w-0` grows into spare room but yields ALL of it, so one more
				 * control in the cluster could take the conversation's name off the bar
				 * entirely - which is what the browser trigger's own fix did, on the pane-open
				 * screen the operator reported from. `min-w-10` (40px, two or three characters
				 * and the ellipsis) is the floor the NARROWEST real row can pay, measured
				 * rather than picked: with the browser pane up at 1380px the header is 240px
				 * wide, its fixed parts (avatar 32, two 12px gaps, the `...` menu, the trigger,
				 * the console, and the row's padding as it was then) came to 200, leaving the
				 * title 40. Those are historical measurements, not a budget to reuse
				 * without re-measuring the current row.
				 *
				 * AND THE ROW'S OVERFLOW IS VISIBLE, so the floor has to be one the row can pay
				 * for: QA's round-2 Q-1 measured the pane-open header at a 900px window with the
				 * controls not yielding - the last one ended 4px past the row and painted UNDER
				 * the pane, invisible and unpressable, rather than being clipped. What fixes
				 * that is the SHED ORDER below: the run trigger, then the canvas button,
				 * then the console yield first. The container gate (`@[13.5rem]` = 216px)
				 * is the fallback, not the mechanism. Below it the title yields freely
				 * instead of imposing a floor on a row with no controls left to shed. */}
				{/*
				 * THE TITLE OUTRANKS THE PATH, BY CONSTRUCTION (design round 1, D6).
				 *
				 * The two used to share one flex line and both shrink, so at 1024 the row
				 * read `Explain the transcript w…` beside 330px of path - the quiet chip
				 * winning the contest with the primary text. Flex shrink factors cannot fix
				 * that: a weighted shrink still leaks a fraction of a pixel to the title,
				 * and a fraction is enough for the ellipsis. So this box WRAPS and clips to
				 * one line: the title is on line one at its natural width (it truncates
				 * only when it alone is wider than the row), and the path chip - bounded to
				 * `PATH_CHIP_CHARS` by `middleTruncatePath` - sits beside it when it fits
				 * WHOLE and wraps onto the clipped second line when it does not. The path
				 * is dropped before the title loses a word, and it never renders cut.
				 *
				 * AND IT CLIPS WITHOUT SCROLLING (`overflow-clip`, UX round 1's U1). The
				 * controls this PR adds are the first focusables ever to live INSIDE this
				 * block, and `overflow-hidden` is a scroll container: focusing either
				 * control scrolled it (scrollTop 0 -> 3 at rest; 22px at the 560 band,
				 * where the identity sits on the clipped second line - the title's top
				 * half scrolled out of the clip) and blur never restored it. `clip`
				 * clips exactly the same pixels but creates no scrollport, so focus has
				 * nothing to move; the reserved slot and the geometry are unchanged.
				 *
				 * AND IT DOES NOT WRAP WHILE THE IDENTITY CONTROLS ARE HERE (UX round 1,
				 * U2). `flex-wrap` collects lines from each item's HYPOTHETICAL size, so
				 * a title that alone fits pushed the controls onto the clipped second
				 * line however much shrink room the title had - measured at the operator's
				 * own 49-character title, every chip is off the paint at the 560 band and
				 * below (the topmost element at the chip's own centre is the band, and a
				 * press opens nothing), and a 30-character title loses them at 480 and
				 * below. A control that is not painted cannot be pressed, and no tooltip
				 * can stand in for one - so while `identity` is what this slot holds, the
				 * line does not wrap: the title yields instead (it truncates, and at the
				 * narrowest widths it can yield entirely - the controls keep their own
				 * room). The PATH and skeleton cases
				 * keep the wrap-and-clip unchanged - the path is decoration dropped before
				 * the title loses a word, the chip is a control and keeps its room.
				 */}
				<HeaderAvatarScope agent={agentAvatar}>
					{({ avatar, rowClassName }) => (
						<div
							className={cn(
								// The avatar participates in the title's flex box, so its text baseline
								// is not the controls' baseline. Centre the sibling boxes instead;
								// this remains true as fonts scale or optional controls disappear.
								"flex min-w-0 flex-1 items-center gap-x-2 @[13.5rem]/chathdr:min-w-10",
								// Interactive rows need their natural height: a larger font or a
								// multiline title must not have its ink/focus clipped to 20px.
								// Keep the historical one-line clip only for decorative metadata.
								// A New chat's agent/team chip is a control too (UX round 1 of
								// the draft-target PR, U-1): its pick lengthens the title to "New
								// chat with <name>", and under the wrap both chips folded onto the
								// clipped line at 900px while staying Tab-reachable. Same ruling as
								// the identity controls: the line does not wrap, the text yields.
								noWrapControls
									? "min-h-5"
									: cn(rowClassName, "flex-wrap overflow-clip"),
								// ...but a draft row still stops at its own edge. Below the
								// app's 800px minimum the two chips outgrow the row once the
								// title has yielded, and unclipped the device chip painted over
								// the action cluster's `...` button (measured: a 248px row put
								// it at x 197-351 across the button at 276-308). Clipping the
								// x axis only keeps the chips' ink and focus rings whole
								// vertically; `clip` makes no scrollport for focus to move.
								!identity && draftTargetSlot && "overflow-x-clip",
							)}
						>
							{/* `text-body` (14), not `text-heading` (16) and not `text-title` (20):
							 * branding.md reserves the 20px step for section and dialog titles and states
							 * that a desktop app has no hero, and on the name of the conversation the
							 * reader is already inside the 16px step made the bar's loudest text the
							 * thing they were looking at anyway. 14 is one step above the rows the bar
							 * heads, which is what the reference products use. */}
							{/*
							 * THE RENAME CONTROL LANDS WHERE THE ACTION IS: on the conversation's own
							 * name, not on the identity chip beside it (the operator wrote "on the
							 * team name" and the manager's clarification, 2026-09-26, pinned that
							 * the title block is the rename's subject; the design round sees this
							 * note). It OPENS AN INLINE EDITOR rather than the picker - the
							 * operator's report asks for "inline edit with enter or unfocus to
							 * save, esc or click x to cancel (pencil turns into an X)", and the
							 * editor's one write path is the state block above this return.
							 *
							 * The slot is RESERVED rather than inserted: opacity is the only thing
							 * that changes on hover (/motion), so nothing reflows under the pointer,
							 * and `group-focus-within/title` is what makes it keyboard-reachable -
							 * tabbing to the pencil makes it visible. `text-ink-dim` and a 12px glyph
							 * inside a 20px slot: the ramp's rule for anything smaller than a 28px
							 * control.
							 *
							 * THE 20px SLOT IS A RECORDED TRADE (design round 1, D5), not an
							 * oversight: the slot sits inside the block above, whose one-line clip
							 * band is 20px, so nothing in it can present a 24x24 target - a hit area
							 * cannot extend past the ancestor that clips it, and growing the band
							 * exposes a sliver of the wrapped second line (measured on the fold
							 * state; see the PR's Judgement calls). The pencil and the two triggers
							 * are 20px in a 40px desktop toolbar, kept because the alternative
							 * re-pins the toolbar step this header's rounds fixed - and the
							 * measurement is what makes it a decision rather than an accident.
							 */}
							<span
								className={cn(
									/*
									 * THE TITLE LINE IS BACK IN THE INSET (operator, 2026-11-24, on
									 * PR #2091: "which tab is selected and the current conversation's
									 * name are too subtle and easy to lose ... Restore the title line
									 * we used to have above the conversation"). PR #2043 let the
									 * workspace tab own the name and hid this slot; a 13px tab label
									 * is too quiet to be the only place a conversation is named, so
									 * the header owns the title, its hover pencil and the reserved
									 * pencil box again, as the leading item of the row - exactly the
									 * pre-#2043 shape. The tab keeps naming the tab; the two agree
									 * because both read `agentName`'s session title.
									 * `scripts/draft-target-chip.test.mjs` and
									 * `scripts/canonical-chat.test.mjs` hold this.
									 */
									"group/title inline-flex min-w-0 max-w-full items-center gap-1",
								)}
								/*
								 * THE TITLE IS A CLIENT-AREA SURFACE, AND THIS IS THE LINE THAT MAKES
								 * IT ONE (operator's report, 2026-09-26: "the rename interaction ...
								 * only happens when you hover to the right of the conversation title
								 * but not on the title itself").
								 *
								 * WHY IT WAS NOT: the header row is a drag region (`data-titlebar-drag`
								 * above) and a point inside a drag region belongs to the OS's
								 * window-move hit test - the renderer never sees the pointer there (the
								 * mechanism is written down in `styles/index.css`'s drag vocabulary,
								 * and `scripts/overlay-drag-zones.test.mjs` F-5 pins this marker so a
								 * refactor cannot quietly remove it). The pencil beside the title
								 * worked because it is a `<button>` and the descendant rule opts
								 * controls out; the title text had no opt-out, so hovering IT was a
								 * window drag - `group-hover` never fired, the pencil never revealed,
								 * and a double-click never reached the title at all. The marker
								 * subtracts the whole block's rect, which is what makes hovering
								 * anywhere over the title text reveal the pencil and stand the editor's
								 * entry gestures on client-area ground.
								 *
								 * THE TRADE, stated where the marker is (and flagged for the design/UX
								 * rounds): the title is no longer a window-drag HANDLE. Dragging must
								 * start beside it - the row's own empty lane, the padding, or the
								 * strip above - and the `stillDrags` point in the `hit-zones` scene
								 * measures that lane to prove it.
								 */
								data-titlebar-no-drag=""
							>
								{renaming ? (
									<input
										ref={renameInputRef}
										data-header-rename-input=""
										/*
										 * `outline-none` is deliberate, the second exemption the focus-ring
										 * rule in `styles/index.css` names: focus moved here
										 * programmatically as the edit OPENED, and the block's one-line
										 * clip would cut a ring anyway. What says "editing" is the X in
										 * the slot, the caret, and the selected text.
										 */
										className={cn(
											"min-w-0 max-w-full border-0 bg-transparent p-0 outline-none",
											"font-medium text-body text-ink",
										)}
										style={
											renameWidth === null ? undefined : { width: renameWidth }
										}
										value={renameDraft}
										/*
										 * FROZEN WHILE SAVING, visibly (UX round 1's U3): the command
										 * already carries the value that was on screen when Enter or the
										 * blur submitted it, so edits accepted after that point could only
										 * be text the write silently ignores. `readOnly` rather than
										 * `disabled`: it blocks edits while keeping focus, caret and
										 * selection, and the busy spinner in the slot states why nothing
										 * types rather than the keystrokes simply vanishing.
										 */
										readOnly={renameSaving}
										aria-label={t("ui.chat.header.conversation_name")}
										onChange={(event) => setRenameDraft(event.target.value)}
										onKeyDown={(event) => {
											if (event.key === "Enter") {
												event.preventDefault();
												void commitRename(true);
											} else if (event.key === "Escape") {
												/* Claimed with `preventDefault`, the way every layer that
												 * must win claims Escape (the ladder in
												 * `use-interrupt-on-escape.ts`): the field owns the key,
												 * so a cancel cannot also reach the turn's interrupt. */
												event.preventDefault();
												/* A SUBMITTED SAVE IS COMMITTED (UX round 1's U1): once
												 * the write is in flight its outcome is the backend's, and
												 * an exit that only closed the editor would promise an
												 * abort it cannot make. The no-op is visible - the slot
												 * shows the busy spinner and the field is read-only - and
												 * the escape claim above still runs, so the key cannot
												 * fall through to the turn's interrupt either. */
												if (renamePhaseRef.current === "saving") return;
												closeRename(true);
											}
										}}
										onBlur={() => void commitRename(false)}
										spellCheck={false}
									/>
								) : (
									<>
										{/*
										 * THE PICTURE, LEFT OF THE NAME (the operator's ask). By default it
										 * takes the 20px box the identity chips hold, which keeps the avatar
										 * and the controls on the same centre line; the size setting can
										 * raise it to 32px at most, the 40px bar's own limit.
										 *
										 * NO PICTURE DRAWS THE PLACEHOLDER DOOR for an agent the viewer owns,
										 * and so does a picture whose bytes do not resolve (`ChatHeaderAvatar`
										 * asks the bytes, agent review round 1, m3, and draws one state for
										 * both). An agent the viewer does not own with no picture draws
										 * nothing, the header main drew.
										 */}
										{avatar}
										<h2
											ref={renameTitleRef}
											data-header-title=""
											onDoubleClick={renameSessionId ? startRename : undefined}
											className={cn(
												"min-w-0 max-w-full truncate font-medium text-body text-ink",
												/*
												 * Client-area now, so the two things such a text needs: no
												 * native selection (a drag across a window title that
												 * highlights like a document reads as broken, and a
												 * double-click's word-select would race the select-all the
												 * editor opens with), and the arrow cursor - a pointer
												 * cursor would promise a single click the text does not act
												 * on (the double-click and the pencil are the affordances).
												 * `user-select: none` does not stop `dblclick`, which is the
												 * event the editor opens on.
												 */
												"cursor-default select-none",
												// The conversation's own name: no text in analytics or replay.
												USER_CONTENT_CLASS,
											)}
										>
											{agentName}
										</h2>
									</>
								)}
								{renameSessionId ? (
									<button
										ref={renameControlRef}
										type="button"
										data-header-rename=""
										/*
										 * THE LABEL STATES THE TRUE AFFORDANCE OF EACH PHASE: the
										 * pencil's name, the X's cancel, and - while the write is in
										 * flight - the busy state itself, because a "Cancel rename"
										 * label over a no-op would be the same lie the U1 rule exists
										 * to avoid.
										 */
										aria-label={
											renameSaving
												? t("ui.chat.header.saving_conversation_name")
												: renaming
													? t("ui.chat.header.cancel_rename")
													: t("ui.chat.header.rename_conversation")
										}
										title={
											renameSaving
												? t("ui.chat.header.saving_conversation_name")
												: renaming
													? t("ui.chat.header.cancel_rename")
													: t("ui.chat.header.rename_conversation")
										}
										/*
										 * THE BUSY CUE, in the identity trigger's pattern: `aria-busy`
										 * plus the spinner taking the icon's slot, the 20px box fixed so
										 * geometry never moves. `aria-disabled`, not `disabled`: the
										 * button keeps its place and never steals focus back from the
										 * field; the press guard below is what actually no-ops.
										 */
										aria-busy={renameSaving || undefined}
										aria-disabled={renameSaving || undefined}
										/*
										 * The X half of the blur race: consume the press's own
										 * `mousedown` so the input never blurs on the way to this
										 * handler (a blur would save first), and let go of a
										 * multi-click's second press so NOTHING toggles twice in one
										 * gesture - the guard is symmetric (agent review round 1's
										 * NIT-1): without it a double-click on the X cancels on the
										 * first press and RE-OPENS on the second.
										 */
										onMouseDown={(event) => {
											if (renaming) event.preventDefault();
										}}
										onClick={(event) => {
											if (event.detail > 1) return;
											/* A submitted save is committed (U1): while it is in
											 * flight this control is the busy indicator, never the
											 * cancel exit. */
											if (renamePhaseRef.current === "saving") return;
											if (!renaming) {
												startRename();
												return;
											}
											closeRename(true);
										}}
										className={cn(
											"inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-xs",
											"text-ink-dim",
											// The duration governs the transition INTO the current state, so
											// the resting value is the fade-OUT and the hovered value the
											// fade-IN: quick to appear, gentler to leave (the reveal pattern
											// `chat-sidebar.tsx`'s entity rows ship). While editing the
											// reveal gates are dropped: the X is the mode's own control
											// and must be visible without a pointer.
											"transition-opacity duration-base ease-out-quart",
											!renaming &&
												"opacity-0 group-hover/title:opacity-100 group-hover/title:duration-fast",
											!renaming &&
												"group-focus-within/title:opacity-100 group-focus-within/title:duration-fast",
											"hover:text-ink-muted",
										)}
									>
										{renameSaving ? (
											/* The spinner takes the X's slot while the write is in
											 * flight - the identity trigger's busy glyph, one scale
											 * step up from the 12px icons to match it. */
											<Spinner size="xs" />
										) : renaming ? (
											<X className={cn("size-3")} aria-hidden="true" />
										) : (
											<Pencil className={cn("size-3")} aria-hidden="true" />
										)}
									</button>
								) : renameSlotReserved ? (
									<span aria-hidden="true" className={cn("size-5 shrink-0")} />
								) : null}
							</span>
							{/*
							 * THE QUIET PATH, and the `~` form is the point of it.
							 *
							 * This slot used to be the second line of a 56px bar and printed `description`
							 * RAW - for a live conversation that is the absolute working directory, so
							 * the row read `/Users/damian/.local-operator/sessions/d81d04d3…` truncated
							 * from the right, i.e. with the one segment that identifies the directory cut
							 * off, while the composer's chip abbreviated the same value to `~/.local…`
							 * (D7). It goes through the chip's own rule now (`formatDirectory`, hoisted to
							 * `shared/utils/path-utils.ts` so there is one implementation and two
							 * surfaces), which is safe because that rule returns anything that is not a
							 * path unchanged - and this slot is not only a path: it holds the draft's
							 * sentence and a starting run's target name too.
							 *
							 * `shrink-[2]` YIELDS BEFORE THE TITLE. Both strings truncate, and which one
							 * gives first is the whole ordering question in a 40px row: the title is what
							 * the reader came for, and the directory is a fact they can also read in the
							 * composer's chip one line below. So the path takes the larger shrink factor
							 * and disappears into its ellipsis first.
							 *
							 * THE TOOLTIP KEEPS THE RAW VALUE, so the fully-resolved path is one hover
							 * away and nothing about the shortening is lossy.
							 */}
							{descriptionPending ? (
								/* `bg-elevated` for the same measured reason the transcript
								 * placeholder takes it: the header's ground is `canvas`, where the Skeleton
								 * default `sunken` is the system's weakest adjacent pair (deltaE00 1.89 in the
								 * dark brand palette, 1.25 in obsidian). The height matches the `text-mono-sm`
								 * line it stands in, so holding the slot holds the row's height too. */
								<Skeleton className={cn("h-3 w-24 shrink-0 bg-elevated")} />
							) : identity ? (
								/*
								 * THE IDENTITY SLOT, WHEN THERE IS SOMETHING TO SWITCH. The two menus
								 * replace the joined string ("manager · lopdev") in the same slot, so
								 * the row's wrap-and-clip behaviour is unchanged: at widths the text
								 * block cannot hold, the control wraps onto the clipped line exactly
								 * as the chip did. Everything about drawing, gating and the labels
								 * lives in `chat-header-identity.tsx`; this component only decides
								 * WHICH content the slot holds.
								 */
								<ChatHeaderIdentity {...identity} />
							) : showDescription ? (
								<span
									data-header-path=""
									className={cn(
										// `font-mono` as well as the step: `text-mono-sm` is a SIZE, and
										// without the family the chip rendered in the sans face (D6).
										"whitespace-nowrap font-mono text-ink-dim text-mono-sm",
										// On a row that does not wrap, the path cannot fold away whole,
										// so it yields first instead: `shrink-[2]` against the title's 1,
										// and the chips (shrink-0) keep their room.
										noWrapControls ? "min-w-0 shrink-[2] truncate" : "shrink-0",
									)}
									title={description}
								>
									{/*
									 * MIDDLE-TRUNCATED, so both informative ends survive: the head says
									 * where the path is rooted and the tail says which directory it is
									 * (§B4). It replaced a `dir="rtl"` left-cut, which kept the tail but
									 * lost the root, and had no bound, so it took the title's room.
									 * `formatDirectory` returns anything that is not a path unchanged, and
									 * so does `middleTruncatePath` for a short string - this slot also
									 * holds a draft's sentence and a starting run's target name.
									 */}
									{middleTruncatePath(shownDescription, PATH_CHIP_CHARS)}
								</span>
							) : null}
							{/*
							 * THE DEVICE CONTROL SITS LAST IN THE TITLE BLOCK, which is where the design
							 * put it: the block already hosts controls of exactly this shape (the team
							 * and agent chips, 20px `rounded-xs` buttons with a popover), so the chip
							 * inherits that geometry instead of inventing one. The block clips its own
							 * second line, so at widths under the app's 800px minimum this chip is the
							 * first thing to fold - the design's own note, and the reason to move this
							 * one line above the identity slot if a docked pane's header ever has to
							 * keep the placement fact and shed the identity pair instead.
							 */}
							{/*
							 * Identity before placement, the live header's order: the draft's
							 * agent/team chip sits immediately before the device chip.
							 */}
							{draftTargetSlot}
							{deviceSlot}
						</div>
					)}
				</HeaderAvatarScope>
				{/*
				 * The header's action cluster: the `...` menu, as one group at the end of the
				 * bar. The cluster carries the `ms-auto` so the actions sit together instead
				 * of being pinned to opposite ends of whatever else the bar holds.
				 *
				 * THE FIFTH DOOR LEFT THIS CLUSTER IN #896. Run details, Browser, Console and
				 * Canvas moved to the panel rail at the window's right edge (#872,
				 * `shared/components/navigation/panel-rail.tsx`) with the shed ladder that
				 * dropped them one by one as this row narrowed - a permanent column has
				 * nothing to shed - and the Asks trigger, the last of the five, followed them
				 * (#896): it opened the same right slot through the same swap, so it belongs
				 * where the slot's other doors are. What stays is the `...` menu below, which
				 * lists all five in every state: it is now the keyboard and narrow-window
				 * door to the rail's family rather than the overflow of a ladder, and its
				 * asks row is the header's remaining asks door (#896).
				 */}
				<div
					data-titlebar-no-drag=""
					/*
					 * THE CLUSTER'S STEP IS THE 8px WITHIN-COMPONENT STEP, FLAT (#896). It used
					 * to widen to 12px while the ask mark's 10px corner overhang was drawn: the
					 * rule is that the container pays only for ink that would otherwise land in
					 * a NEIGHBOUR'S BOX, and not for every child that paints outside itself. The
					 * mark moved to the rail with its trigger, and nothing left here paints
					 * outside its own box (the archived pill and the menu trigger both stay
					 * inside theirs), so no widened step is owed - and the room for a control's
					 * surroundings is the CONTAINER's (branding.md section 5), never a margin on
					 * the control.
					 */
					className="ms-auto flex items-center gap-2"
				>
					{/*
					 * SESSION VOICE IS NOT HERE ANY MORE (design spec
					 * `voice-composer/SPEC.md` §1): the toggle and the phase word moved into
					 * the composer, where the box they describe is. The sidebar row marker
					 * (`VoiceRowMarker`) stays - it is the only voice mark outside the pane.
					 */}
					{/*
					 * THE ARCHIVED STATE, and its restore control, as a PAIR.
					 *
					 * The state is a `Badge shape="pill"` and the action is a ghost icon
					 * button beside it - two elements rather than one pill-shaped button, and
					 * the contract is what decides it: `badge.tsx` states that a badge is not a
					 * control ("if it can be clicked or dismissed it is a button or a chip"),
					 * and `branding.md` § 598 reserves `rounded-full` for avatars, status dots
					 * and pill badges, so a Button cannot be the pill. The pair is also the
					 * arrangement the badge idiom already uses in this cluster: a count badge on
					 * a control states the fact, and the control is what acts.
					 *
					 * Archiving the OPEN conversation leaves it open and merely adds this
					 * ("archive hides from lists; it does not close"), which is why the marker
					 * lives in the header at all rather than being implied by the row having
					 * left the sidebar.
					 *
					 * The action's own name states the ACTION and the badge states the STATE,
					 * the rule the pin control is written under: a control whose name is a state
					 * makes a screen reader ask what pressing it would do.
					 */}
					{/*
					 * THE DRAFT'S TEMPORARY SWITCH, at the head of the cluster and only on a
					 * draft: once the first message is sent the switch becomes the STATE (the
					 * pill below). The pressed look is the panel rail's lit item (the
					 * selected-row ground) plus an accent EDGE, so ON differs from OFF by a
					 * shape and not by hue alone (design round 1, D1: the wash alone measured
					 * 1.06:1 against the header). The composer's placeholder carries the words.
					 */}
					{temporaryEnabled && temporaryDraft && (
						<Button
							variant="ghost"
							size="icon"
							data-temporary-toggle
							aria-pressed={temporaryDraft.on}
							disabled={temporaryDraft.peerDestination === true}
							onClick={() => temporaryDraft.onToggle(!temporaryDraft.on)}
							aria-label={
								temporaryDraft.on
									? t("ui.chat.header.temporary_toggle_off")
									: t("ui.chat.header.temporary_toggle_on")
							}
							title={
								temporaryDraft.peerDestination
									? t("ui.chat.header.temporary_peer_unavailable")
									: t("ui.chat.header.temporary_hint")
							}
							className={cn(
								temporaryDraft.on &&
									"bg-row-selected text-accent ring-1 ring-accent ring-inset hover:bg-row-selected hover:text-accent",
							)}
						>
							<MessageSquareDashed aria-hidden="true" />
						</Button>
					)}
					{temporaryEnabled && temporaryInfoShown && (
						<TemporaryPill
							info={temporaryInfoShown}
							nowMs={temporaryNowMs}
							onKeep={onKeepTemporary}
						/>
					)}
					{archiveEnabled && archived && (
						<>
							<Badge
								shape="pill"
								data-session-archived-pill
								title={t("ui.chat.header.archived_hint")}
							>
								<Archive aria-hidden="true" />
								{t("ui.chat.header.archived")}
							</Badge>
							{onSetArchived && (
								<Button
									variant="ghost"
									size="icon"
									onClick={() => onSetArchived(false)}
									aria-label={archiveControlLabel(agentName, true)}
									title={archiveControlLabel(agentName, true)}
								>
									<ArchiveRestore aria-hidden="true" />
								</Button>
							)}
						</>
					)}
					{/*
					 * THE CONVERSATION'S OWN MENU: the one surface that acts on the session as
					 * a whole rather than on what is inside it.
					 *
					 * It exists because the alternative the brief names - the chat options
					 * sheet (`chat-options-sidebar.tsx`, which hosts the existing destructive
					 * "Clear conversation") - is UNREACHABLE on the canonical path this header
					 * is the top of: `chat-content.tsx` renders that sheet only for `!canonical`
					 * and `chat-page.tsx` passes `isOptionsSidebarOpen={false}` unconditionally,
					 * so a delete control there would be dead UI. The header is the session's
					 * options surface in the shipped app, and `DropdownMenu` is this
					 * repository's established shape for a small set of row-level actions.
					 *
					 * FAIL-CLOSED AND WHOLE: with neither capability this renders nothing at
					 * all - no trigger, no reserved box - so the withdrawn header is the header
					 * that never knew about archiving. A trigger whose only item is disabled is
					 * a menu that advertises a feature the backend does not have.
					 */}
					{(archiveEnabled ||
						temporaryAction !== null ||
						deleteEnabled ||
						onToggleAsks ||
						onToggleBrowser ||
						onOpenConsole ||
						onOpenOptions) && (
						<DropdownMenu
							/*
							 * CONTROLLED, because the move item must not open the picker until this
							 * menu has CLOSED. Measured (QA Q-1): this menu is a Radix modal menu, so
							 * opening it dismisses any other layer, and the picker opened in the same
							 * selection is torn down with this menu's close - the picker painted ~3 ms
							 * then vanished, so a press did nothing a user could see. The item therefore
							 * only marks the intent (`moveRequestedRef`); the ask is issued from THIS
							 * menu's own close handler on the next frame, once the modal layer is gone.
							 */
							open={menuOpen}
							onOpenChange={setMenuOpen}
						>
							<DropdownMenuTrigger asChild>
								<Button
									variant="ghost"
									size="icon"
									/*
									 * The hook the delete dialog hands focus back to (UX round 1, U9): the menu
									 * ITEM that opened the dialog is unmounted with the menu, so the trigger is
									 * the successor control of the same act — the one a keyboard reader returns
									 * to - and a name only this file could spell is not a hook a dialog should
									 * reach for.
									 */
									data-conversation-actions
									aria-label={t("ui.chat.header.actions")}
								>
									<MoreHorizontal aria-hidden="true" />
								</Button>
							</DropdownMenuTrigger>
							<DropdownMenuContent
								align="end"
								className="min-w-45"
								/*
								 * THE ASK IS ISSUED HERE, AND NOWHERE ELSE. Measured (QA Q-1, then
								 * re-measured on this branch): the picker opened from the item's own
								 * `onSelect` - or from this menu's `onOpenChange` even a frame later - is
								 * dismissed within one frame. Two teardowns do it, and only this hook is
								 * after both: closing a Radix modal menu restores focus to its trigger, and
								 * an open menu dismisses any other layer. `onCloseAutoFocus` is the
								 * focus-restore callback Radix runs AFTER the close has settled, so the ask
								 * lands on a quiet page - which is why the picker then stays up. It also
								 * suppresses the default for the one case that matters: the picker can
								 * return focus itself when it closes.
								 */
								onCloseAutoFocus={(event) => {
									if (moveRequestedRef.current) {
										moveRequestedRef.current = false;
										if (sessionId) requestPicker(sessionId);
										event.preventDefault();
									}
								}}
							>
								{/*
								 * COPY SESSION ID (#893), AT THE TOP - above the transcript-display submenu
								 * and therefore above the first separator.
								 *
								 * WHY THE FIRST SLOT: this menu's other items are PANE options (how the
								 * transcript is drawn, which pane is open) and the destroy pair below the
								 * separator, where the session's own IDENTITY is the one fact the
								 * conversation has independently of every option here. A separator is the
								 * menu's own "these are different kinds" mark, so the id belongs ABOVE it
								 * rather than in the destroy pair's group; the transcript-display submenu
								 * follows because it changes how everything under this row is drawn, and
								 * identity precedes presentation.
								 *
								 * NOT IN `renameSessionId`'s GATE, deliberately: rename is a capability-gated
								 * WRITE path, and copying an id writes nothing - see the prop's own note.
								 * NO CHORD: nothing binds a copy-session-id gesture, and a printed hint for
								 * one that does nothing is the rule the row menu's Fork item states.
								 *
								 * THE TRIGGER'S OWN GATE NEEDS NO `sessionId` TERM, and this is the decision
								 * rather than an omission: the item is conditional on `sessionId`, so a
								 * header without one simply does not draw it, and the gate's six existing
								 * terms (`chat-content.tsx` passes `onOpenOptions` unconditionally) mean
								 * there is no state where this menu would be drawn EMPTY - which is the
								 * only thing adding the term would buy.
								 */}
								{sessionId && (
									<DropdownMenuItem
										onSelect={() => void copySessionId(sessionId)}
									>
										<Copy aria-hidden="true" />
										<span>{t("ui.chat.header.copy_id")}</span>
									</DropdownMenuItem>
								)}
								{/*
								 * MOVE TO ANOTHER DEVICE, VISIBLE IN EVERY STATE the chip is not.
								 *
								 * WHY IT IS HERE AND NOT ONLY ON THE CHIP: the chip that carries the placement
								 * fact is LAST in the title block and the first thing the block clips at narrow
								 * and docked widths, and it is labelled as a FACT ("On this device"), never as
								 * an action - so a user scanning the header for a way to move the conversation
								 * finds neither the words nor, once the control is gated, any trace that the
								 * operation exists (the chip collapses to `null` with no placeholder). This
								 * item is that discoverable door: it names the operation in the menu the user
								 * already opens for row actions, and it stays VISIBLE WHEN THE GATE IS SHUT,
								 * disabled with the reason the picker itself would give - so the gate is
								 * EXPLAINED rather than hidden.
								 *
								 * IT OPENS THE SAME PICKER, not a new path: the press only asks (`requestPicker`)
								 * and `ChatHeaderDevice` - which owns the picker and the confirmation - reacts by
								 * opening the DevicePickerModel it already builds. Nothing here selects a
								 * destination or bypasses `MoveConfirmDialog`, so the destructive default (a
								 * live move deletes the source copy unless Keep is chosen) is unchanged.
								 *
								 * NO SEPARATOR ABOVE IT: it belongs to the copy-id / display group (things the
								 * reader does to THIS conversation), above the separator that parts them from
								 * the archive/delete pair.
								 */}
								{sessionId && (
									<DropdownMenuItem
										data-session-move-action
										title={moveReason}
										data-move-reason={moveReason}
										/*
										 * `aria-disabled` RATHER THAN RADIX's `disabled`, and it is this repository's own
										 * convention (the picker's rows say why three times): a genuinely disabled item is
										 * filtered out of the focus candidates, so a keyboard reader could not land on the
										 * row whose whole job is to be READ. The element stays focusable and the press is
										 * ignored instead.
										 *
										 * THE REASON RIDES THE ROW, in the picker's own shape: the name stays legible on its
										 * own line and the cause sits muted beneath it, because a reason relegated to a
										 * `title` tooltip is one a reader must hunt for - and the whole defect this slice
										 * fixes is a gate the user could not see. `text-warning` is the app's ink for a
										 * statement about a state rather than an error.
										 */
										aria-disabled={moveReason ? true : undefined}
										onSelect={() => {
											if (moveReason) return;
											/*
											 * MARK THE INTENT; THE MENU'S CLOSE ISSUES THE ASK. Selecting an item
											 * closes this menu as part of the selection, and opening the picker
											 * synchronously here put it inside that teardown (see the root's note).
											 */
											moveRequestedRef.current = true;
										}}
										className={cn(
											moveReason &&
												"cursor-not-allowed data-[highlighted]:bg-transparent data-[highlighted]:text-ink-muted",
										)}
									>
										<MonitorSmartphone aria-hidden="true" />
										<span className="flex min-w-0 flex-col items-start gap-0.5">
											<span>{t("ui.chat.header.move_device")}</span>
											{moveReason ? (
												/*
												 * THE REASON WRAPS WITHIN A CAPPED WIDTH (design round 1 D4, then measured
												 * in round 2 D7). `min-w-0` alone let the longest reason set the panel:
												 * measured 233px at `enabled` against 284px at `below-version`, so the
												 * menu widened by whatever the four sentences happened to be. `max-w-52`
												 * (13rem) clamps the reason column so it WRAPS instead of pushing the
												 * panel; the name row above is left to size the menu. It is an ARBITRARY
												 * value because this theme's spacing scale has no `max-w-52` step (v4
												 * emitted no rule for it - measured `max-width: none`).
												 */
												<span
													className={cn(
														"max-w-[11rem] whitespace-normal text-meta",
														moveTone === "dim"
															? "text-ink-dim"
															: "text-warning",
													)}
												>
													{moveReason}
												</span>
											) : null}
										</span>
									</DropdownMenuItem>
								)}
								{/*
								 * THE TRANSCRIPT DISPLAY MODE (issue #756). The reader asked for the choice
								 * to be surfaced where they read the conversation rather than only in
								 * Settings, and this menu is the session's options surface (see the note
								 * below) - so the mode lives here, high in the menu behind the session's own
								 * identity, because it changes how everything under this row is drawn.
								 *
								 * A RADIO SUBMENU rather than one toggling item: the trigger is a stable
								 * name, and the radio dot states the ACTIVE mode, where an item whose label
								 * flipped with the state would make a screen reader ask what pressing it
								 * does. It writes the SAME store field the Settings row writes, so the two
								 * paths cannot disagree about the mode.
								 */}
								<DropdownMenuSub>
									<DropdownMenuSubTrigger>
										<Rows3 aria-hidden="true" />
										<span>{t("ui.chat.header.transcript_display")}</span>
										{/*
										 * THE ACTIVE MODE, named beside the stable name (agent review round 1,
										 * m3). The trigger's own words stay fixed, so a reader who learned the
										 * control still knows it; the state rides next to it, muted, rather than
										 * being folded into the label an item or a screen reader would read as the
										 * control's name. `transcriptDisplayModeLabel` is the one place a mode's
										 * words are spelled (`transcript-display-mode.ts`), so this surface and
										 * the Settings row cannot name the same mode differently.
										 */}
										<span className="text-body-sm text-ink-dim">
											{transcriptDisplayModeLabel(activeTranscriptDisplayMode)}
										</span>
									</DropdownMenuSubTrigger>
									<DropdownMenuSubContent>
										<DropdownMenuRadioGroup
											value={activeTranscriptDisplayMode}
											onValueChange={(next) =>
												setTranscriptDisplayMode(
													parseTranscriptDisplayMode(next),
												)
											}
										>
											{TRANSCRIPT_DISPLAY_MODE_OPTIONS.map((option) => (
												<DropdownMenuRadioItem
													key={option.value}
													value={option.value}
												>
													<span>
														{transcriptDisplayModeLabel(option.value)}
													</span>
													{/*
													 * THE CHECK ON THE CHOSEN ROW (design review round 1, D3). The
													 * primitive's own mark for a checked radio row is the small status
													 * dot at the leading edge, and the frame measured the trap: on
													 * open, Radix roving-focuses the FIRST row, so the unchecked row
													 * wears the accent WASH while the checked one wears a plain ground
													 * and a dot - read together, "By turn is highlighted, By response
													 * is dotted", for a stored value of `by-response`.
													 *
													 * The wash is FOCUS and cannot be dropped without taking the focus
													 * affordance away from a keyboard reader, so the checked row gains
													 * a mark the wash cannot imitate: a check glyph at the TRAILING
													 * edge, which no focus state draws. The dot stays where the
													 * primitive puts it, so the chosen row reads as chosen whichever
													 * row holds focus, and checked / unchecked / focused stay three
													 * distinguishable states.
													 *
													 * `ms-auto` rather than a spacer, because the panel hugs its
													 * content: the mark sits at the row's end and the panel's own
													 * `min-w-32` still owns its floor.
													 */}
													{activeTranscriptDisplayMode === option.value && (
														<Check
															aria-hidden="true"
															className="ms-auto text-accent"
														/>
													)}
												</DropdownMenuRadioItem>
											))}
										</DropdownMenuRadioGroup>
									</DropdownMenuSubContent>
								</DropdownMenuSub>
								{startWorkMenu?.(() => setMenuOpen(false))}
								{/*
								 * KEEP / MAKE TEMPORARY SIT WITH THE CONVERSATION'S STATE ROWS (design
								 * round 1, D5), above the separator: Keep is the safe direction, and
								 * stacked between Archive and Delete it read as one of that pair.
								 */}
								{temporaryAction === "keep" && (
									<DropdownMenuItem
										data-temporary-keep
										onSelect={() => onKeepTemporary?.()}
										disabled={!onKeepTemporary}
									>
										<MessageSquare aria-hidden="true" />
										<span>{t("ui.chat.header_menu.keep_chat")}</span>
									</DropdownMenuItem>
								)}
								{temporaryAction === "make" && (
									<DropdownMenuItem
										data-temporary-make
										onSelect={() => onMakeTemporary?.()}
										disabled={!onMakeTemporary}
									>
										<MessageSquareDashed aria-hidden="true" />
										<span>{t("ui.chat.header_menu.make_temporary")}</span>
									</DropdownMenuItem>
								)}
								<DropdownMenuSeparator />
								{archiveEnabled && (
									<DropdownMenuItem
										/*
										 * The anchor a driver scene presses to archive from the header: the item's
										 * own label is a sentence that flips with the state, and a scene that
										 * selected it by text would break on a copy edit that changed nothing else.
										 */
										data-session-archive-action
										onSelect={() => onSetArchived?.(!archived)}
										disabled={!onSetArchived}
									>
										{archived ? (
											<ArchiveRestore aria-hidden="true" />
										) : (
											<Archive aria-hidden="true" />
										)}
										<span>
											{archived
												? t("ui.chat.header.restore_conversation")
												: t("ui.chat.header.archive_conversation")}
										</span>
									</DropdownMenuItem>
								)}
								{archiveEnabled && deleteEnabled && <DropdownMenuSeparator />}
								{deleteEnabled && (
									<DropdownMenuItem
										/*
										 * The anchor a driver scene presses to ASK for the delete: the
										 * item's own label is a sentence, and a scene that selected it by
										 * text would break on a copy edit that changed nothing else.
										 */
										data-session-delete
										/*
										 * `text-danger`, the ink the app paints a destructive row in (the
										 * command palette's own destructive items use it). The action does
										 * NOT delete: it opens the confirmation, because the wire requires a
										 * confirmed delete and a menu pick is not a confirmation.
										 */
										className="text-danger"
										onSelect={() => onRequestDelete?.()}
										disabled={!onRequestDelete}
									>
										<Trash2 aria-hidden="true" />
										<span>{t("ui.chat.header.delete")}</span>
									</DropdownMenuItem>
								)}
								{/*
								 * THE RIGHT-SLOT ACTIONS, SO NOTHING IS UNREACHABLE AT 800.
								 *
								 * The five panels have a permanent rail at the window's right edge
								 * (#872), and this menu is their KEYBOARD AND MENU DOOR: the rail is not
								 * an F6 region (`CHAT_REGIONS`), so this is how a reader who is working
								 * in the header reaches a panel without leaving it. It holds EVERY one
								 * of the five in EVERY state, the property that made it the overflow of
								 * the old shed ladder and still makes it a complete second door.
								 *
								 * ASKS JOINED IN #896, when its trigger left the header for the rail.
								 * Parity is why: this menu is documented as holding every rail item in
								 * every state, and with the trigger gone this row is the ONLY asks door
								 * the header has - without it the header would offer no way to reach
								 * the queue at all, and the narrow window has no rail to fall back on.
								 *
								 * They open through the SAME store fields the rail's items write
								 * (`claimRightSlot` clears the other panes), so the two paths
								 * cannot disagree about which pane is up. The labels state the
								 * ACTION in the pane's own direction: a toggle that said only
								 * "Browser" would make a screen reader ask what pressing it does.
								 */}
								{(onToggleAsks ||
									onToggleBrowser ||
									onOpenConsole ||
									onOpenCodeReview ||
									onOpenOptions) && <DropdownMenuSeparator />}
								{(onToggleAsks ||
									onToggleBrowser ||
									onOpenConsole ||
									onOpenCodeReview ||
									onOpenOptions) && (
									/*
									 * THE RUN DETAILS ROW, ON EVERY ROUTE THAT CARRIES THE PANEL ROWS (the
									 * always-visible rail, D1): the rail's door is present with or without a
									 * model, and the pane opens to a notice when there is none, so the row
									 * that mirrors the door follows the same rule. A toggle labelled by the
									 * flag, like its siblings, rather than the open-only row it was.
									 */
									<DropdownMenuItem
										onSelect={() => setRunPanelOpen(!isRunPanelOpen)}
									>
										<Info aria-hidden="true" />
										<span>
											{isRunPanelOpen
												? t("ui.chat.header.close_run_details")
												: t("ui.chat.header.open_run_details")}
										</span>
									</DropdownMenuItem>
								)}
								{onToggleAsks && (
									/*
									 * THE ASKS ROW (#896): the trigger's move onto the rail (see the rail's
									 * contract comment) leaves the header this one door, and it is offered
									 * on the same `onToggleAsks` presence the trigger was - absent, never
									 * disabled, where the host offers no asks. The glyph is the scope's own
									 * mark (`AsksScopeIcon`, the single pairing the rail item also draws),
									 * and the label states the ACTION in the pane's direction.
									 */
									<DropdownMenuItem onSelect={() => onToggleAsks()}>
										<AsksScopeIcon scope={asksScope} aria-hidden={true} />
										<span>
											{asksOpen
												? t("ui.chat.header_menu.close_asks")
												: t("ui.chat.header_menu.open_asks")}
										</span>
									</DropdownMenuItem>
								)}
								{onToggleBrowser && (
									<DropdownMenuItem onSelect={() => onToggleBrowser()}>
										<Globe aria-hidden="true" />
										<span>
											{isBrowserPaneOpen
												? t("ui.chat.header_menu.close_browser")
												: t("ui.chat.header_menu.open_browser")}
										</span>
									</DropdownMenuItem>
								)}
								{onOpenConsole && (
									<DropdownMenuItem onSelect={() => onOpenConsole()}>
										<SquareTerminal aria-hidden="true" />
										<span>
											{isConsolePaneOpen
												? t("ui.chat.header_menu.close_console")
												: t("ui.chat.header_menu.open_console")}
										</span>
									</DropdownMenuItem>
								)}
								{onOpenOptions && (
									/*
									 * THE CANVAS ROW WRITES THE CANVAS FLAG, NOT `onOpenOptions` (QA
									 * round 1, Q1). `onOpenOptions` is the page's legacy slash-command
									 * chips toggle (`setOptions`), so the row used to open that chip
									 * row and never the canvas, at any width, on main as well. The
									 * prop stays as the GATE for whether this pane offers the canvas
									 * (and for the chord's listener above); the press is the same
									 * store write the rail's canvas item and the chord make.
									 */
									<DropdownMenuItem
										onSelect={() =>
											togglePanelRailItem("canvas", { canvasConversationId })
										}
									>
										<FileText aria-hidden="true" />
										<span>
											{canvasRowOpen
												? t("ui.chat.header_menu.close_canvas")
												: t("ui.chat.header_menu.open_canvas")}
										</span>
									</DropdownMenuItem>
								)}
								{onOpenCodeReview && (
									/*
									 * APPENDED LAST, after canvas, matching the rail's own order
									 * (agent review round 1, N1): the item appearing mid-session moves
									 * nothing above it, and the #917 fold keeps this position.
									 */
									<DropdownMenuItem onSelect={() => onOpenCodeReview()}>
										<GitPullRequest aria-hidden="true" />
										<span>
											{isCodeReviewPaneOpen
												? t("ui.chat.header_menu.close_code_review")
												: t("ui.chat.header_menu.open_code_review")}
										</span>
									</DropdownMenuItem>
								)}
								{onOpenOptions && canvasConversationId && (
									/*
									 * THE LINKED-PROJECTS ROW (round-1 U2), last as the rail's door
									 * is: every rail door has a row here, and this one is offered
									 * wherever the canvas row is, because it opens the same pane.
									 */
									<DropdownMenuItem
										onSelect={() =>
											togglePanelRailItem("projects", { canvasConversationId })
										}
									>
										<FolderKanban aria-hidden="true" />
										<span>
											{projectsRowOpen
												? t("ui.chat.header_menu.close_linked_projects")
												: t("ui.chat.header_menu.open_linked_projects")}
										</span>
									</DropdownMenuItem>
								)}
							</DropdownMenuContent>
						</DropdownMenu>
					)}
				</div>
				{/*
				 * THE CONTROLS' CORNER, RESERVED (chat redesign §J4). On Windows and Linux the
				 * caption buttons are drawn by Electron INTO the client area's top-right 40px,
				 * so whichever 40px row reaches the window's right edge has to end before them
				 * - and on this surface that is this header whenever no pane is open. The
				 * spacer is empty and `--chrome-inset-end` wide, which is 0 on macOS and 0 in
				 * the native frame, so it costs nothing anywhere the OS is not drawing over
				 * the app.
				 */}
				{reserveTrailingChrome ? (
					<div className="chrome-reserve-trailing" />
				) : null}
			</header>
		);
	},
);
ChatHeader.displayName = "ChatHeader";
