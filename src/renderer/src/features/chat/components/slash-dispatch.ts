/**
 * Slash command dispatch for the composer.
 *
 * Submissions whose first token is `/word` are commands, not prompts: the
 * backend rejects slash text on the message endpoint with 422, and the
 * baseline bug was `/settings` reaching model chat and hanging. This hook is
 * the interception point — it returns true when it consumed the text, and the
 * caller's model path never runs.
 *
 * WHAT IT IS HANDED, AND WHY IT IS NOT TEXT. `dispatch` takes a
 * `SlashCommandInvocation` — a name and its args, already split by
 * `planSlashSubmission` — and never a draft. It used to take the raw string and
 * ask `SLASH_SUBMISSION` whether the whole thing was a command, and that second
 * judgement is how a two-line draft whose caret was on line 2 got dispatched as
 * `/usage` with line 2 as its argument, the composer emptied, and nothing sent
 * to the model: the planner had correctly answered "prose", and this guard
 * overruled it (`[\s\S]*` reads a newline as the command/argument separator).
 * There is now no question left here that could disagree with the planner —
 * args cannot span lines because they were cut from the command's own line — so
 * a second whole-draft guard cannot be reintroduced without changing this
 * signature. See `slash-submit.ts` for the rule and where the split lives, and
 * `message-input.tsx`'s `applyPlan` for the composer side of the seam.
 *
 * Every command is posted to the session command endpoint first: an owner
 * command returns the owner's real SlashResult (painted as a system line), an
 * interactive or native command returns a `native_action` presentation
 * request. That request is resolved through `pickers/picker-registry`: a
 * picker adapter mounts in the host, a navigate destination routes to the
 * existing settings surface, and the direct actions run here (`/clear`
 * view-only, `/exit` detach-only, a bare `/move` focusing the composer's
 * own working-directory chip - resolved locally rather than by mounting a
 * dialog, because the control it opens already exists in the composer - and
 * `/compact`, which asks the owner to start a pass and mounts nothing at all).
 * An unknown command names the closest matches so the user can fix the typo
 * rather than guess.
 */

import {
	aidaControlFailureCopy,
	aidaControlReceipt,
	aidaMessageText,
	aidaReservedAction,
} from "@features/aida/aida-control";
import {
	useAidaControl,
	useAidaResolver,
	useAidaTarget,
} from "@features/aida/use-aida-target";
import {
	type DesktopCapabilities,
	DesktopControlError,
	desktopResult,
} from "@shared/api/local-operator/desktop-api";
import {
	desktopFeatureEnabled,
	desktopFeatureState,
	desktopKeys,
	useDesktopCapabilities,
} from "@shared/api/local-operator/desktop-hooks";
import { queryClient } from "@shared/api/query-client";
import type { CanonicalSessionHandle } from "@shared/hooks/use-canonical-session";
import { formatList, t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { useAsideStore } from "@shared/store/aside-store";
import {
	admitChatDraft,
	composerIdentityFor,
	isRefusedBeforeAdmission,
	paneDraftKey,
	useCanonicalSessionsStore,
} from "@shared/store/canonical-sessions-store";
import { useConversationInputStore } from "@shared/store/conversation-input-store";
import {
	PANEL_REQUEST_TTL_MS,
	usePanelPresentationStore,
} from "@shared/store/panel-presentation-store";
import {
	replaceActionErrorToast,
	showErrorToast,
	showInfoToast,
	showSuccessToast,
	showWarningToast,
} from "@shared/utils/toast-manager";
import { useQuery } from "@tanstack/react-query";
import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { useNavigate } from "react-router-dom";
import { v4 as uuidv4 } from "uuid";
import type { NativeDesktopAction } from "../../../../../shared/desktop-control-contract";
import type { DesktopCommandReceipt } from "../../../../../shared/desktop-session-contract";
import { navigateOrOpenSettings } from "../../settings/settings-dialog-store";
import {
	asideAskBlockedReason,
	askAside,
	openAsidePanel,
	reportUncarriedAsideRefusal,
} from "../aside";
import {
	ARCHIVE_ALREADY_ARCHIVED_REASON,
	ARCHIVE_NOT_ARCHIVED_REASON,
	ARCHIVE_STATE_UNKNOWN_REASON,
	ARCHIVE_UNAVAILABLE_REASON,
	archiveDestinationApplies,
} from "../chat-archived";
import { composerField } from "../composer-field";
import { DELETE_UNAVAILABLE_REASON } from "../delete-conversation";
import type {
	DraftPickerDestination,
	DraftResolution,
} from "../draft-selection";
import {
	type MoveCommitOutcome,
	moveNotReadyReason,
	moveUnavailableReason,
	sessionMoveEnabled,
} from "../move-session";
import { openConversation } from "../open-conversation";
import type {
	DraftPickerSession,
	PickerContext,
} from "../pickers/destination-pickers";
import {
	DESTINATIONS,
	destinationNeedsSession,
	draftSelectionCapability,
	draftSelectionRoute,
} from "../pickers/picker-registry";
import {
	isNativeAction,
	isSessionCommandUnconfirmed,
} from "../pickers/use-picker-backend";
import { invalidateApprovalMode } from "../session-status/approval-mode";
import { startSideConversation } from "../side-conversations";
import type { Message } from "../types/message";
import { commandBudgetRefusal } from "../utils/message-budget";
import {
	isCompactStartNotice,
	refreshCompactionOutcome,
} from "./compact-receipt";
import { flagTokenSelects } from "./slash-argument-rows";
import type { SlashCommandMeta } from "./slash-commands";
import type { SlashCommandInvocation } from "./slash-submit";
import { SEPARATOR_RUN } from "./slash-token";
import { startTitleRefresh } from "./title-refresh-command";

type SlashDispatchOptions = {
	/** Also identifies draft-to-draft moves without a live session id. */
	paneIdentity?: string | null;
	/** A side session owns its commands and pickers, but not the window's
	 * palette requests. Nested branches stay on the original canvas. */
	sideRootId?: string;
	/** Canonical session the commands address. */
	sessionId: string | undefined;
	addMessage: (message: Message) => void;
	/** The canonical stream handle; adapters read frontend state from it. */
	canonical: CanonicalSessionHandle;
	/** Bind the current agent to another canonical session (resume/fork/new). */
	rebind: (sessionId: string) => void;
	/**
	 * Put focus back in the composer.
	 *
	 * Only used when a picker's invoking control no longer exists on close; see
	 * `invoker` below for why that happens and what it broke.
	 */
	focusComposer?: () => void;
	/**
	 * The DRAFT pane's own selection, when this composer sits on a pane with no
	 * session yet.
	 *
	 * Present only where the backend can select for a draft. It is what the two
	 * chips that CAN open on a draft open (`/model` and `/effort`), and — since
	 * issue #1265 — what the typed `/fast` is presented with, because that dial has
	 * no chip and its command would otherwise have no owner to address. All three
	 * travel the draft route into the SAME pickers, reading and writing the pane's
	 * selection instead of a session's.
	 */
	draftPicker?: DraftPickerSession;
	/**
	 * Where the pane's RESOLUTION is, while it has no reading yet (round 2, D7).
	 *
	 * `draftPicker` arrives only once the preview has answered, so the
	 * pre-preview window was indistinguishable from a pane with no draft
	 * capability at all - and its refusal said "needs an open conversation. Start
	 * one first" about a pane that has everything except an answer. This is the
	 * same value the strip paints (pending, or failed with a retry), so the
	 * refusal and the reading cannot describe different states.
	 */
	draftResolution?: DraftResolution;
	/**
	 * Focus the composer's working-directory chip and open its menu.
	 *
	 * The bare `/move` form's effect, and the reason the destination entry is
	 * `direct` rather than a picker: the chip IS the chooser, so a dialog hosting a
	 * second one nested a dropdown inside a modal and lost two of its three ways to
	 * choose (UX U2's measurement), and the user reached the same control by typing
	 * `/move` as by clicking it.
	 */
	focusCwdChip?: () => void;
	/** Shares the composer's request latch, receipt and eval-history state. */
	moveSession: (path: string) => Promise<MoveCommitOutcome>;
	/**
	 * Retire the composer's own aside refusal, which is the page's line and no part
	 * of this dispatcher's state.
	 *
	 * When this door starts a new aside - a bare `/btw` attaching a panel, or
	 * `/btw <question>` asking one - anything the composer's error line still says
	 * about a PREVIOUS ask is stale, and it sits directly above the new panel (design
	 * round 2, D7). The line is cleared by the surface that raises it, which is why
	 * this is a callback rather than a store write: `chat-page.tsx` owns both the
	 * aside refusal it renders and the ordinary send errors beside it, and only it
	 * knows that a new attempt retires the last one.
	 */
	clearAsideRefusal?: () => void;
	/**
	 * State the composer's own ASIDE BUSY sentence, on the composer's own line.
	 *
	 * The one refusal this door has that is not a RECORD (UX round 2, U13). A
	 * follow-up asked while the exchange is still answering is refused here with the
	 * draft retained, exactly as the composer door refuses it - but this door's
	 * surface was the transcript, so the same momentary condition was written as a red
	 * receipt that stayed between unrelated turns long after it had stopped being
	 * true, while the other door stated it on a line that retires with the state.
	 * One condition, one lifetime, one surface: the page owns the line, so the page
	 * writes it (the same argument `clearAsideRefusal` above records).
	 *
	 * Absent means the caller has no composer line to state it on, and only then does
	 * this door fall back to the receipt - which is the honest surface for a caller
	 * with nothing else, and why the fallback stays.
	 */
	noteAsideRefusal?: (sentence: string) => void;
	/**
	 * Whether a move can be asked for on this pane AT ALL, as the chip decides it.
	 *
	 * `sessionMoveEnabled` answers a question about the BACKEND; the chip's gate is
	 * that answer AND a session that is not still a draft. Both surfaces of this one
	 * write path have to ask the same two questions, or the chip can refuse with
	 * "its working directory can be moved as soon as it is live" while the typed form
	 * posts a move for the same session (agent review round 2, R-3). Absent means
	 * `true`, so a caller that has no pane readiness to report is not silently
	 * downgraded to the read-only answer.
	 */
	moveReady?: boolean;
};

/**
 * What the composer must do with the text it handed to `dispatch`.
 *
 * A boolean could not say this. `true` meant "consumed", which retires the
 * draft, and `false` meant "not a command", which sends the text to the model -
 * so a command that was refused BEFORE it ran had no honest answer: reporting
 * `true` discarded the user's text, and reporting `false` would have posted
 * `/theme <200,000 characters>` as a chat message. A 200,001-character argument
 * took the first of those and 200,001 characters of the user's paste were gone
 * (round 2, Q-7).
 *
 * `retained` is the missing third case: the line WAS a command, it was not run,
 * and the composer must keep the text so the user can shorten it and try again -
 * the same contract `use-message-input.ts:167` states for messages, where
 * admission and not the keypress is what retires a draft.
 * `draft-applied` means the store already replaced the command with its tail,
 * which may be empty. The composer observes that write rather than clearing it.
 */
export type SlashDispatchOutcome =
	| "not-a-command"
	| "consumed"
	| "retained"
	| "draft-applied";

/**
 * The catalogue row for a destination, or a stand-in where the catalogue has none.
 *
 * A picker opened by a CHIP or by the COMMAND PALETTE arrives without a
 * `SlashCommandMeta`, and none is needed: no adapter reads `spec`, and
 * `PickerOutlet` routes on `action.destination`. The catalogue's own row is
 * preferred where it exists, so this is the same object typing the command would
 * have built; the stand-in keeps the two callers from depending on a command
 * surface they are not allowed to need — a draft's picker availability comes from
 * `draft_selection`, and the palette's rows are already gated on the pane.
 *
 * `destination` is a plain string rather than `DraftPickerDestination` because
 * these are no longer only the draft's two readings: the palette names any
 * picker destination (`info`, `usage`, `analytics`, `session.diagnostics`), and
 * the stand-in's name is looked up in a table instead of being inferred from
 * "is it the model one" — which answered `effort` for every destination that
 * was not `session.model`, including the four the palette can now name.
 */
function draftPickerSpec(
	destination: string,
	commands: SlashCommandMeta[] | undefined,
): SlashCommandMeta {
	const known = commands?.find(
		(command) => command.destination === destination,
	);
	if (known) return known;
	return {
		name: FALLBACK_SLASH_NAMES[destination] ?? destination,
		description: "",
		aliases: [],
		arguments: "optional",
		echo: true,
		consumes_prompt: false,
		destination,
		execution: "native",
	};
}

/**
 * The `data` a SESSIONLESS presentation of a picker has to carry, because the
 * owner's round trip that would have supplied it cannot happen.
 *
 * `native_action` builds `premium_pricing=True` for `fast` unconditionally
 * (`local_operator/server/utils/desktop_commands.py`), and a SESSION's picker
 * reads it off that answer to decide whether the premium acknowledgement gates
 * the `On` row. A draft pane has no owner frame to ask and no session to
 * command, so the same constant is stated here instead: without it a draft would
 * offer `On` with nothing acknowledging its price, which is the one thing the
 * session's picker refuses to do (issue #1265).
 *
 * One function for the two doors that present a picker without a session (the
 * typed command and `openDraftPicker`), so a row cannot gain the flag through
 * one of them and lose it through the other.
 *
 * EXPORTED FOR THE SUITE, not for a second caller (agent review round 1, F3):
 * the only thing that carries `premium_pricing` to a draft is this function, and
 * the assertions that used to stand in for it matched pre-existing lines of the
 * SESSION path, so the gate could have been deleted with the suite green. The
 * two answers below are asserted directly, and the presenter's use of it is
 * pinned as source.
 */
export function sessionlessActionData(
	destination: string,
): Record<string, unknown> {
	return destination === "session.fast" ? { premium_pricing: true } : {};
}

/**
 * What the dispatcher says when a draft-route row cannot open, in the words for
 * WHY.
 *
 * Three states, and they were one sentence before (design review round 1, D2):
 * `/fast on` on a new chat answered "needs an open conversation. Start one
 * first", which (a) diagnoses a missing conversation the pane does not have and
 * (b) recommends the dummy-message workaround issue #1265 exists to remove. The
 * argument form is the only reason the bare route did not carry it, so the
 * sentence names the form that works - and it only does so where that form
 * WOULD work: `draftSelectionRoute` decides the bare form's answer, and its
 * `draft_fast` condition is what makes "type `/fast` on its own" honest rather
 * than a second false instruction on a backend that cannot carry the dial (agent
 * review round 1, F1).
 *
 * EXPORTED FOR THE SUITE for the same reason `sessionlessActionData` is: the
 * answers are copy a reader meets on a reachable path, and only the predicate's
 * own answers were pinned. The test asserts each branch.
 *
 * THE CAPABILITY IS READ AS A STATE, not as a boolean (round 2, N3).
 * `desktopFeatureEnabled` collapses three different facts into `false`, and only
 * one of them is "update the service": `unknown` is a probe that has not
 * answered, `unpaired` is a missing credential, and telling either reader to
 * update sends them to the wrong repair. Each now gets its own sentence.
 *
 * AND A PANE WHOSE PREVIEW HAS NOT ANSWERED IS NOT "a pane with no
 * conversation" (round 2, D7): the draft context is only handed over once the
 * resolution lands, so the pre-preview window used to read the ordinary refusal.
 * The pane's own resolution state is passed in for exactly that window, and says
 * what the strip says ("Resolving the model") rather than diagnosing the pane.
 */
export function draftRouteRefusal(
	name: string,
	destination: string | undefined,
	draft: DraftPickerSession | undefined,
	capabilities: DesktopCapabilities | null | undefined,
	resolution: DraftResolution | undefined,
): string {
	const ordinary = t("ui.chat.slash.dispatch.needs_conversation", { name });
	/*
	 * THE ROW'S OWN ROUTE IS ASKED FIRST (design review round 3, D8). The
	 * resolution copy below is about THIS PANE's model, and it is only the answer
	 * for a row whose pick would ride that model - which today means the one row
	 * that declares a draft selection. Asked after the `!draft` block, as it was,
	 * every session-addressed row inherited it: `/rename hello` on a resolving
	 * new chat said its model was still resolving, which is true of nothing that
	 * command needs.
	 */
	const capability = draftSelectionCapability(destination);
	if (!capability) return ordinary;
	/*
	 * No draft context ON A ROW THAT HAS THE ROUTE: the picker is waiting for the
	 * preview that would give it one, or that preview failed. The pane's own
	 * resolution state is what tells those apart, and it is the same value the
	 * strip paints.
	 */
	if (!draft) {
		if (resolution?.status === "pending")
			return t("ui.chat.slash.dispatch.model_resolving", { name });
		if (resolution?.status === "failed")
			return t("ui.chat.slash.dispatch.model_unresolved", { name });
		return ordinary;
	}
	switch (desktopFeatureState(capabilities, capability)) {
		case "enabled":
			return t("ui.chat.slash.dispatch.no_argument_on_draft", { name });
		case "below-version":
			return t("ui.chat.slash.dispatch.below_version", { name });
		case "unpaired":
			/* The app's own words for a credential fact (`moveGateReason`). */
			return t("ui.chat.slash.dispatch.unpaired", { name });
		case "unknown":
			/* Transient, and it is the service that has not answered - not the user. */
			return t("ui.chat.slash.dispatch.service_waiting", { name });
	}
}

/**
 * The slash spelling of a destination whose catalogue row is not in hand.
 *
 * Only used when `commands.list` has not answered — a backend that cannot serve
 * the catalogue cannot present these panels either, so the name only has to be
 * right enough to appear in a message rather than to be typed.
 */
const FALLBACK_SLASH_NAMES: Record<string, string> = {
	"session.model": "model",
	"session.effort": "effort",
	info: "info",
	usage: "usage",
	analytics: "analytics",
	"session.diagnostics": "session",
};

function systemMessage(text: string, status?: Message["status"]): Message {
	return {
		id: uuidv4(),
		role: "system",
		message: text,
		timestamp: new Date(),
		status,
	};
}

/** Levenshtein-closest known commands, so a typo names what the user meant. */
function closestCommands(
	needle: string,
	commands: SlashCommandMeta[],
): string[] {
	const distance = (a: string, b: string): number => {
		const dp = Array.from({ length: b.length + 1 }, (_, j) => j);
		for (let i = 1; i <= a.length; i++) {
			let prev = dp[0];
			dp[0] = i;
			for (let j = 1; j <= b.length; j++) {
				const current = dp[j];
				dp[j] = Math.min(
					dp[j] + 1,
					dp[j - 1] + 1,
					prev + (a[i - 1] === b[j - 1] ? 0 : 1),
				);
				prev = current;
			}
		}
		return dp[b.length];
	};
	return commands
		.map((command) => ({
			name: command.name,
			score: distance(needle, command.name),
		}))
		.sort((a, b) => a.score - b.score)
		.slice(0, 3)
		.map((entry) => `/${entry.name}`);
}

const PRESENT_DIRECTLY = new Set(["session.goal", "session.context"]);

/**
 * Put a `/aida <text>` where the user can press Enter on it again.
 *
 * The door consumes the composer line it was typed on (`consumed`) and the text
 * is admitted against HER conversation rather than that one, so a press whose
 * admission was refused has nothing on the transcript and nothing in the box it
 * was typed in — the line is simply gone. The store's own boundary rule puts a
 * refusal raised BEFORE the echo is painted with the COMPOSER (a post-paint one
 * belongs to the row), so this writes through the composer's own return path
 * (`returnPayload`, the same one a migrated claim uses) into the identity the
 * pane about to mount reads (`composerIdentityFor`, so the identity rule stays
 * in one place).
 *
 * `false` is `returnPayload`'s own refusal — the row it belongs to has a send in
 * flight, which is the same fact that made `admitChatDraft` answer `null` — and
 * it is REPORTED by the caller rather than swallowed here: a return that could
 * not be placed must not look like one that was.
 */
function returnAidaText(key: string, target: string, text: string): boolean {
	const store = useConversationInputStore.getState();
	const identity = composerIdentityFor(key, target);
	if (store.inputByConversation[identity]?.inFlight !== undefined) return false;
	store.returnPayload(identity, { text, attachments: [], replies: [] });
	return true;
}

export function useSlashDispatch({
	paneIdentity,
	sideRootId,
	sessionId,
	addMessage,
	canonical,
	rebind,
	focusComposer,
	draftPicker,
	draftResolution,
	focusCwdChip,
	moveSession,
	moveReady,
	clearAsideRefusal,
	noteAsideRefusal,
}: SlashDispatchOptions) {
	const navigate = useNavigate();
	const capabilities = useDesktopCapabilities();
	const commandsEnabled = desktopFeatureEnabled(capabilities.data, "commands");
	/*
	 * Whether a move can be executed at all against this backend.
	 *
	 * Read here rather than inside the runner because the ANSWER changes what the
	 * user is told, not merely whether a request succeeds: with the route absent, a
	 * typed `/move <path>` must report the same thing the read-only chip does
	 * instead of spending a round trip to learn 404. The catalogue deliberately
	 * still offers `/move` on such a backend - the catalogue is the backend's own
	 * (`desktop_commands.command_catalogue`), and filtering it renderer-side would
	 * be a second source of truth about what a destination can do.
	 */
	const canMove = sessionMoveEnabled(capabilities.data);
	/*
	 * The pane's half of the gate: the capability says the backend can move a live
	 * session, `moveReady` says THIS session is live enough to move. "Not ready" is
	 * a different sentence from "cannot", and the difference is the whole of R-3.
	 */
	const paneReady = moveReady ?? true;
	/*
	 * The archive capability, read once at the top for the reason `canMove` above
	 * is: the answer changes what the user is TOLD, not merely whether a request
	 * succeeds. A backend without the archive store is a sentence to report, not a
	 * round trip to spend learning 404 - and it is the same capability the
	 * palette's row filter consults, so a row that is not offered and a word that is
	 * typed and refused cannot disagree about why.
	 */
	const archiveEnabled = desktopFeatureEnabled(
		capabilities.data,
		"session_archive",
	);
	const deleteEnabled = desktopFeatureEnabled(
		capabilities.data,
		"session_delete",
	);
	/*
	 * Aida's own capability key, read here for the reason the two above are: the
	 * answer changes what the user is told, not merely whether a request
	 * succeeds. There is no route to hit before it (§ 3.4's fail-closed rule),
	 * which is why the read below is gated on it rather than attempted anyway.
	 */
	const aidaCapable = desktopFeatureEnabled(capabilities.data, "aida", 1);
	const aida = useAidaTarget(aidaCapable);
	const aidaControl = useAidaControl();
	const resolveAida = useAidaResolver();

	/*
	 * THE SAME LOCALE-SCOPED KEY THE COMPLETION POPUP READS (i18n programme, C5),
	 * and for the same reason: `commands.list` returns rows the BACKEND described
	 * in the language it resolved, so a key without the locale hands this reader
	 * the previous language's document. One key, both readers - a second spelling
	 * here is how dispatch starts naming rows the popup no longer shows.
	 */
	const locale = useI18nLocale();
	const commandsQuery = useQuery({
		queryKey: desktopKeys.commandsFor(locale),
		queryFn: () =>
			desktopResult<{ commands: SlashCommandMeta[] }>({
				op: "commands.list",
			}).then((result) => result.commands),
		enabled: commandsEnabled,
		staleTime: 300_000,
	});
	/*
	 * ACCEPTED TRADE-OFF, not an oversight: because the key is scoped to the
	 * language, the registry is EMPTY for the one round-trip after a language
	 * switch - `commandsQuery.data` is undefined until the new language's document
	 * lands, so a command typed inside that gap is reported as "Unknown command"
	 * and the reader retries. The alternative - keeping the previous document as
	 * placeholder data - is precisely the defect this change fixes: it would paint
	 * the old language's descriptions under the new locale's chrome. Empty for one
	 * fetch is the honest state; nothing is mislabelled.
	 */
	// The one active presentation request. A new command replaces it; Esc or
	// Done clears it. Consumed once per command receipt, never per reconnect.
	const [picker, setPicker] = useState<PickerContext | null>(null);
	/*
	 * This hook IS the chat pane's presentation slot — `SessionPanel` in
	 * `chat-page.tsx` is its only caller, and mounting that component is what
	 * claiming the slot means. The shell's `PanelOutlet` reads the claim to decide
	 * whether a machine panel has any other host to go to, so a pane that owned
	 * the slot without saying so would leave the shell presenting over a live
	 * conversation.
	 *
	 * Deliberately an effect rather than a render-time call: the claim is a
	 * subscription's lifetime, and React's own double-invocation in development
	 * must not leave it set after the component is gone.
	 */
	const claimPresenter = usePanelPresentationStore(
		(state) => state.claimPresenter,
	);
	useEffect(
		() => (sideRootId ? undefined : claimPresenter()),
		[claimPresenter, sideRootId],
	);
	/**
	 * The control that opened the current picker, so Escape can give focus back.
	 *
	 * A picker opened by TYPING has the composer focused when it opens and the
	 * composer is still mounted when it closes, so focus lands somewhere useful
	 * without help. A picker opened by CLICKING a chip does not: the chip that
	 * invoked it can be replaced during the picker's life - the model and effort
	 * chips repaint from the canonical stream while the picker is open, the
	 * context chip happens not to - and Radix then restores focus to a detached
	 * node, which the browser resolves as BODY. Keyboard users landed at the
	 * document start and could not Tab back within 25 presses (round 1, U4).
	 *
	 * Recorded here rather than in the strip because this hook owns the open and
	 * close edges; the strip only knows about the open one.
	 */
	const invoker = useRef<HTMLElement | null>(null);
	// Owner requests still finish; only the latest intent owns the pane's one
	// presentation slot and any queued return focus. An old ACK may not undo
	// a newer open/dismiss or cross a pane identity transition.
	const presentationGeneration = useRef(0);
	// biome-ignore lint/correctness/useExhaustiveDependencies: identity changes are the invalidation, not inputs to the effect.
	useLayoutEffect(() => {
		setPicker(null);
		invoker.current = null;
		return () => {
			presentationGeneration.current += 1;
		};
	}, [sessionId, paneIdentity]);
	const closePicker = useCallback(
		(restoreFocus = true) => {
			const dismissedAt = ++presentationGeneration.current;
			setPicker(null);
			const origin = invoker.current;
			invoker.current = null;
			if (!origin || !restoreFocus) return;
			/*
			 * After the dialog has unmounted and Radix has done its own restoration,
			 * so this is the last word rather than a race with it. A node that was
			 * replaced while the picker was open is no longer in the document, and
			 * focusing it would be the same silent no-op that produces the defect -
			 * so the composer, which is always mounted, takes it instead.
			 */
			requestAnimationFrame(() => {
				if (dismissedAt !== presentationGeneration.current) return;
				if (origin.isConnected) origin.focus();
				else focusComposer?.();
			});
		},
		[focusComposer],
	);
	const closePickerFromOutside = useCallback(
		() => closePicker(false),
		[closePicker],
	);

	// Receipts land in the transcript the user is looking at: the canonical
	// one when the session is live, the legacy chat store otherwise.
	const note = useCallback(
		(text: string, error = false) => {
			if (sessionId && canonical.status !== "unavailable") {
				canonical.addNote(text, error ? "error" : "info");
				return;
			}
			addMessage(systemMessage(text, error ? "error" : undefined));
		},
		[addMessage, canonical.addNote, canonical.status, sessionId],
	);

	/**
	 * Bare `/move`: hand the choice to the composer's own chip.
	 *
	 * Three things it does NOT do, each of them measured or decided rather than
	 * assumed:
	 *
	 *  - it does not post to the command endpoint. The request would only ask the
	 *    backend to ask this surface to open something it already owns, and the
	 *    destination table is the one place that answers "what does this mean".
	 *  - it does not mount a dialog. The picker that used to is gone: it hosted this
	 *    same chip, and inside its modal the chip's menu opened 620px tall at
	 *    `y=-192` with `overflow-y: hidden`, putting two of the three choosing
	 *    affordances out of pointer reach and the focused row out of sight (UX U2).
	 *  - it does not stay silent. A focus change with no words is a command that
	 *    appears to do nothing, so one line says where the choice happens - and it
	 *    names the argument form too, which is the shortcut for a user who already
	 *    knows the path.
	 */
	const presentCwdChip = useCallback(
		(command: string) => {
			if (!sessionId) {
				note(
					t("ui.chat.slash.dispatch.needs_conversation", { name: command }),
					true,
				);
				return;
			}
			if (!canMove) {
				// The same sentence the read-only chip carries, from the same constant:
				// a user who types the command and a user who clicks the chip are told
				// the same thing about the same backend.
				note(moveUnavailableReason(), true);
				return;
			}
			if (!paneReady) {
				// The chip's other refusal, for the same reason: its read-only reason is
				// moveNotReadyReason while the session is being created, and a typed
				// `/move` in that window must not do what the chip refuses (R-3).
				note(moveNotReadyReason(), true);
				return;
			}
			note(t("ui.chat.slash.dispatch.move_hint", { example: "/move <path>" }));
			focusCwdChip?.();
		},
		[canMove, focusCwdChip, paneReady, note, sessionId],
	);
	const dispatch = useCallback(
		async (
			invocation: SlashCommandInvocation,
			quickPickerAnchor?: HTMLElement,
		): Promise<SlashDispatchOutcome> => {
			const { name, args } = invocation;
			const sideEnabled = desktopFeatureEnabled(
				capabilities.data,
				"side_conversations",
			);
			const word = sideEnabled && name === "bytheway" ? "btw" : name;
			if (!commandsEnabled) return "not-a-command";
			const presentation = ++presentationGeneration.current;
			const commands = commandsQuery.data ?? [];
			// A bare typed /model or /effort also needs a return target, but it is
			// not anchored to whichever control happens to be focused on reply.
			const quickOrigin =
				quickPickerAnchor ??
				(document.activeElement instanceof HTMLElement
					? document.activeElement
					: null);
			const spec =
				commands.find((command) => command.name === word) ??
				commands.find((command) => command.aliases.includes(word));

			if (!spec) {
				const suggestions = closestCommands(word, commands);
				note(
					suggestions.length > 0
						? t("ui.chat.pickers.slash.unknown_command_suggest", {
								command: word,
								suggestions: formatList(suggestions),
							})
						: t("ui.chat.pickers.slash.unknown_command", { command: word }),
					true,
				);
				return "consumed";
			}

			const entry = DESTINATIONS[spec.destination];

			/*
			 * `/aida` — HER OWN CONVERSATION, and the one destination on the table
			 * that OPENS one rather than addressing the pane's.
			 *
			 * Keyed on the table's kind, never on the destination string: the entry
			 * is also what tells `destinationNeedsSession` this command runs without
			 * a pane session, and the composer's staged line and Enter footer read
			 * that same answer — a name check here would leave those two promising a
			 * refusal that this branch then does not give.
			 *
			 * The three shapes the row can carry:
			 *
			 *  - a reserved word (`pause`/`resume`/`status`) is a CONTROL: one POST
			 *    and a receipt, no conversation touched (`design.md` § 3.2 — this is
			 *    also where the desktop gets R13's pause without new chrome);
			 *  - trailing text is a MESSAGE for her: resolve her session, admit the
			 *    text against it, and move the view ONTO it — in that order, because
			 *    `openSession` commits a validation window the send store refuses to
			 *    write through (`isSessionUnvalidated`), so addressing the message
			 *    the way the user reads it — open, then send — would have the app's
			 *    own guard eat the text for the whole read window. This is also why
			 *    the send is admitted through `admitChatDraft` directly rather than
			 *    staged as a draft: § 3.2 says the text is sent, not parked;
			 *  - nothing after the word is just the open (R2's bare form).
			 *
			 * The reserved words and their exact-match rule live in
			 * `aida-control.ts` (`aidaReservedAction`, executed by the desktop
			 * suite): `/aida pause` is the control, `/aida pause and think about it`
			 * is a message to her, and this branch must not re-derive that.
			 */
			if (entry?.kind === "aida") {
				if (!aidaCapable) {
					/*
					 * The freeze's fail-closed arm (§ 3.4): `features.aida` absent or 0
					 * means this backend predates the surface, and the UI must not call
					 * the route below. A catalogue that still named the destination is
					 * the skew the row's own gate also hides; the honest answer is the
					 * capability's own remedy rather than a fetched 404.
					 */
					note(
						t("ui.chat.slash.dispatch.needs_newer_backend", {
							name: spec.name,
						}),
						true,
					);
					return "consumed";
				}
				const argument = args.trim();
				const reserved = aidaReservedAction(argument);
				if (reserved) {
					/*
					 * Detached on purpose: the composer clears on `consumed`, and the receipt
					 * lands when the backend answers. A refusal goes to the toast lane rather
					 * than the transcript, because it is about a control op rather than about
					 * her conversation — and the same toast lane carries the receipt, so the
					 * two cannot appear on different surfaces of one press.
					 */
					void aidaControl(reserved)
						.then((state) => {
							const receipt = aidaControlReceipt(reserved, state);
							if (receipt.kind === "success") showSuccessToast(receipt.text);
							else showInfoToast(receipt.text);
						})
						.catch((error) => showErrorToast(aidaControlFailureCopy(error)));
					return "consumed";
				}
				/*
				 * The text she is sent, with the `=` escape resolved (`aidaMessageText`):
				 * `/aida =pause` talks to her ABOUT the word rather than running the
				 * control, and `/aida =pause now` sends "pause now" — the TUI's own
				 * grammar, kept in one place rather than re-derived here.
				 */
				const message = aidaMessageText(argument);
				void resolveAida(aida.data, { greetIfPending: !message })
					.then((target) => {
						if (message) {
							/*
							 * The PANE-derived key, so a send from here lands on the row a pane
							 * would write (`send:<sessionId>` when no row owns the conversation)
							 * and the pane that mounts next reads the same pending claim — and
							 * the same failure sentence — every other send leaves. `cwd` is
							 * unused for an existing session (`admitChatDraft` reads it on the
							 * create path alone).
							 */
							const key = paneDraftKey(
								null,
								target,
								useCanonicalSessionsStore.getState().drafts,
							);
							if (key) {
								void admitChatDraft(
									key,
									{
										text: message,
										attachments: [],
										images: [],
										mode: "prompt",
										cwd: "",
									},
									target,
								)
									.then((admitted) => {
										/*
										 * `null` is `admitChatDraft`'s answer for "a send is
										 * already in flight on this row". It is silent there by
										 * design — the composer's own send lock says it in words
										 * — and this door has no such lock, so it is stated
										 * here rather than left as the silence the review round
										 * found. The text goes back on the same best-effort
										 * terms as a refusal: the press admitted nothing, so
										 * the box is where it belongs; a row still busy refuses
										 * the write and the sentence stands alone.
										 */
										if (admitted === null) {
											returnAidaText(key, target, message);
											showInfoToast(t("ui.notices.chat.send_in_flight"));
										}
									})
									.catch((error) => {
										/*
										 * A refusal raised BEFORE the echo was painted (the read
										 * window `openConversation` just committed, a
										 * store-write refusal) belongs to the composer — the
										 * store's own boundary rule — and the door has already
										 * taken the line out of the box, so the text goes back
										 * where the user is about to land. When the row that
										 * text belongs to is mid-send the write is refused, and
										 * the sentence says that too rather than dropping the
										 * text under a toast. Every other failure keeps its own
										 * sentence; the echo it painted is the transcript's.
										 */
										if (isRefusedBeforeAdmission(error)) {
											const placed = returnAidaText(key, target, message);
											showErrorToast(
												placed
													? aidaControlFailureCopy(error)
													: `${t("ui.notices.chat.send_in_flight")} ${aidaControlFailureCopy(error)}`,
											);
											return;
										}
										showErrorToast(aidaControlFailureCopy(error));
									});
							}
						}
						/*
						 * AFTER the admission, always: see the order note above. The URL moves
						 * through the one shared rule (`openConversation`), so this entrance
						 * cannot drift from the sidebar's row or the palette's.
						 */
						void openConversation(navigate, target);
					})
					.catch((error) => showErrorToast(aidaControlFailureCopy(error)));
				return "consumed";
			}

			// A destination whose ARGUMENTS are the action runs them rather than opening
			// anything. `/move <path>` is the only one, and it is the TUI's own rule for
			// the same command (`_cmd_move` applies the argument form and only opens the
			// chooser for the bare form). Resolving the destination BEFORE posting saves
			// a round trip whose only answer would be "please now do the thing", and it
			// is why a path is never sent to the command endpoint - there, the runtime's
			// own slash dispatcher would answer `move` with its "run it from a
			// terminal" refusal, which is false about this command on this surface.
			//
			// This branch sits ABOVE the direct/navigate ones because it is about the
			// ARGUMENTS rather than about the kind: `/move <path>` executes even though
			// its destination is a `direct` entry, and testing the kind first would send
			// the path to the bare form's handler and drop it.
			if (entry && entry.argsBehavior === "execute" && args) {
				if (!sessionId) {
					note(
						t("ui.chat.slash.dispatch.needs_conversation", { name: spec.name }),
						true,
					);
					return "consumed";
				}
				if (!canMove) {
					note(moveUnavailableReason(), true);
					return "consumed";
				}
				if (!paneReady) {
					// The chip's own refusal for this window, asked here too: `/move <path>`
					// used to consult the capability alone, so it posted a move for a session
					// the chip beside it was refusing to touch (agent review round 2, R-3).
					note(moveNotReadyReason(), true);
					return "consumed";
				}
				if (entry.runArgs) {
					await entry.runArgs({
						sessionId,
						cwd: args,
						canonical,
						note,
						moveTo: moveSession,
					});
				} else {
					// Unreachable: the registry's one `execute` entry always carries its
					// runner. Named rather than silently dropped, because a destination that
					// says it executes and then does nothing is exactly the silent dead end
					// this table exists to make loud.
					note(
						t("ui.chat.slash.dispatch.not_in_desktop", { name: spec.name }),
						true,
					);
				}
				return "consumed";
			}

			// Direct and navigate destinations need no owner round trip; the
			// backend's native_action for them carries no fields either.
			if (entry?.kind === "direct") {
				if (entry.action === "focus-cwd-chip") {
					presentCwdChip(spec.name);
					return "consumed";
				}
				if (entry.action === "compact") {
					/*
					 * `/compact`: the ONE direct destination that asks the owner to do
					 * something rather than acting on this surface. It posts the owner
					 * command the way every non-direct destination does, from here.
					 *
					 * WHY THIS CANNOT MOUNT A PICKER, which is the regression this
					 * change must not have: the destination table says `direct` for
					 * `session.compact`, so this block answers it and RETURNS — and the
					 * `setPicker` call site below, the one a `native_action` reaches, is
					 * never executed for this destination. The branch is keyed on the
					 * table's own `kind`, so the guarantee is structural rather than a
					 * second list of names kept in step with it.
					 */
					if (!sessionId) {
						note(
							t("ui.chat.slash.dispatch.needs_conversation", {
								name: spec.name,
							}),
							true,
						);
						return "consumed";
					}
					try {
						const receipt = await desktopResult<DesktopCommandReceipt>({
							op: "sessions.command",
							sessionId,
							requestId: uuidv4(),
							command: spec.name,
							args,
						});
						const result = receipt.result;
						if (isNativeAction(result)) {
							// A backend that still presents the pass as a dialog is asking
							// this surface for a control it no longer has. Reported rather
							// than mounted, and reported rather than swallowed: a command
							// that appears to do nothing is the failure mode this branch
							// exists to avoid.
							note(
								t("ui.chat.slash.dispatch.dialog_missing", { name: spec.name }),
								true,
							);
							return "consumed";
						}
						/*
						 * The receipt of a pass that STARTS is the terminal host's own
						 * optimistic notice (`compacting context…`), and it is deliberately
						 * NOT ported. The operator asked for the working line while the pass
						 * runs and the compaction info line when it settles; a note on top of
						 * both would announce the same thing a third time. A receipt that is
						 * not that notice IS the command's own answer — a refusal, or a crash
						 * reported before the canonical events could carry it — so it is
						 * reported like any other refusal.
						 *
						 * THE TEXT IS THE TEST, not the shape (review round 1, R2). Keyed on
						 * `notice`+`info` this dropped EVERY info-toned receipt for this
						 * command, including a refusal the runtime answers in that tone — the
						 * "a command that appears to do nothing" failure this branch exists to
						 * avoid, reintroduced by the line that was written to avoid it.
						 */
						if (isCompactStartNotice(result.text)) {
							/*
							 * The pass was ACCEPTED and the receipt says so, so the working
							 * line and the settled line are the surfaces — but a pass can
							 * also DECLINE, and a decline emits no events at all: the
							 * runtime writes a durable `compaction_refused` row and
							 * publishes no transcript delta, so a pane that never reads
							 * history again shows an emptied composer and nothing else
							 * (U6 = Q2, measured on both an empty pane and one with
							 * history). This is the read that closes it: at most two
							 * tail reads, stopping as soon as the outcome is on screen
							 * (`compact-receipt.ts` states the delays and the bound).
							 *
							 * Fired without awaiting, deliberately: the command has
							 * already returned `consumed`, and the transcript is the only
							 * thing this touches.
							 *
							 * THE LAG IS ACCEPTED, and measured rather than assumed
							 * (U14/U18): the composer empties when the command returns,
							 * and the refusal's row lands ~1.6-2.5 s later — the runtime
							 * writes it at ~1.47 s and the first read is at 1.5 s. The
							 * alternative is the silence this read was written to end, so
							 * the delay is the honest cost of showing it at all. The pass
							 * itself is not silent in the meantime: the rung appears on
							 * `compaction_start` for an accepted pass, and a decline has
							 * no such frame to show.
							 */
							/*
							 * The pass's own instant, captured HERE rather than read
							 * later: the schedule's answer has to be about the pass this
							 * receipt started, and by the time a read lands the claim may
							 * already be retired. The view's epoch rides along so a
							 * `/clear` inside the window wins over the read (U11/Q7).
							 */
							const since = Date.now();
							const epoch = canonical.transcript.viewEpoch;
							void refreshCompactionOutcome(() =>
								canonical.refreshTail(since, epoch),
							);
						} else if (result.text) {
							note(
								result.text,
								result.kind === "error" || result.style === "error",
							);
						}
					} catch (error) {
						note(
							t("ui.chat.slash.dispatch.could_not_run", {
								name: spec.name,
								reason:
									error instanceof Error
										? error.message
										: t("ui.chat.slash.dispatch.refused"),
							}),
							true,
						);
					}
					return "consumed";
				}
				if (entry.action === "clear") {
					// View-only by contract: history on disk is untouched.
					canonical.clearView();
					return "consumed";
				}
				/*
				 * ARCHIVE AND UNARCHIVE, typed (`/archive`, `/unarchive`).
				 *
				 * Locally resolved rather than posted to the session command endpoint, for the
				 * reason `/move` is: the backend's own catalogue presents the destination
				 * (`sessions.archive`) and the WRITE belongs to this app's store, which owns
				 * the row's optimistic value, the currency stamp that orders it against the
				 * answers, and the refusal register at the panel's root. A round trip through the
				 * command endpoint would answer a `native_action` this branch would have to
				 * resolve back into the same call.
				 */
				if (entry.action === "archive" || entry.action === "unarchive") {
					const archived = entry.action === "archive";
					if (!sessionId) {
						note(
							t("ui.chat.slash.dispatch.needs_conversation", {
								name: spec.name,
							}),
							true,
						);
						return "consumed";
					}
					const store = useCanonicalSessionsStore.getState();
					const row = store.sessions.find(
						(candidate) => candidate.session_id === sessionId,
					);
					/*
					 * The SAME precedence every other reader uses: the client's own fact first
					 * (the press writes the store before it writes the wire), the row's value
					 * second, and `undefined` - not `false` - when neither speaks, because
					 * "not archived" and "unknown" are different answers to the question this
					 * branch asks.
					 */
					const state =
						store.archiveFacts[sessionId]?.archived ?? row?.archived;
					if (!archiveEnabled) {
						note(ARCHIVE_UNAVAILABLE_REASON, true);
						return "consumed";
					}
					/*
					 * A typed word that the palette would not have offered still has to be
					 * refused WITH A REASON: the palette filters the two rows on the
					 * conversation's state, and a user who types `/unarchive` on a live
					 * conversation has to be told why nothing happened rather than watch the
					 * command be swallowed. The rule is the palette's own
					 * (`archiveDestinationApplies`), asked once more here.
					 */
					if (
						!archiveDestinationApplies(spec.destination, state, archiveEnabled)
					) {
						/*
						 * The `/unarchive` refusal has THREE arms and they are different claims:
						 * the conversation is archived (`/archive`),
						 * it is not archived (`/unarchive`, a state this client holds), or
						 * its state is unknown here (`/unarchive`, the pane's conversation being
						 * off this client's page) - which must not be reported as "not archived",
						 * a state nobody established (review round 1, N4).
						 */
						note(
							archived
								? ARCHIVE_ALREADY_ARCHIVED_REASON
								: state === undefined
									? ARCHIVE_STATE_UNKNOWN_REASON
									: ARCHIVE_NOT_ARCHIVED_REASON,
							true,
						);
						return "consumed";
					}
					/*
					 * ARCHIVE ASKS FIRST (2026-09-30), and it stages exactly the way
					 * `/delete` does one branch down: the write is not issued here at all, the
					 * pane's one `ArchiveConversationDialog` reads the candidate, and no typed
					 * word can be the gesture that hides a conversation from the lists and the
					 * search without an answer. `fromRow: false` is the SURFACE: the reader is
					 * in the composer, so the caret comes back here rather than following a
					 * successor row.
					 *
					 * `/UNARCHIVE` IS NOT STAGED, and the split is here rather than inside the
					 * write because it is a rule about the two acts: the restore is one press on
					 * every surface that offers it, and a question in front of it would be a
					 * confirmation for the safe half of the pair.
					 */
					if (archived) {
						store.requestArchiveConfirm({
							sessionId,
							fromRow: false,
							title: row?.title || undefined,
						});
						return "consumed";
					}
					const title = row?.title ?? undefined;
					const accepted = await store.setSessionArchived(
						sessionId,
						false,
						title,
					);
					/*
					 * A REFUSED PRESS SAYS NOTHING HERE, deliberately: the store's
					 * `archiveFailure` is already rendered as one sentence in the panel beside
					 * the row that did not move, and repeating it as a system line in the
					 * transcript would put the same sentence on two surfaces about one press.
					 */
					if (!accepted) return "consumed";
					/*
					 * THE OFFER IS THE STORE'S OWN (design round 8, D27): it is raised in the update
					 * that settles the write, so the accepted departure and the band that answers it
					 * land in one commit rather than two.
					 */
					return "consumed";
				}
				/*
				 * DELETE, typed (`/delete`), and it deletes NOTHING: it stages the
				 * conversation as a delete candidate, which is what the pane's one
				 * confirmation dialog reads (`DeleteConversationDialog`). The wire requires
				 * `confirmed: true` and only that dialog sends it, so a typed command can
				 * never be the gesture that destroys a transcript - the rule the brief
				 * states as "must never run immediately".
				 */
				if (entry.action === "request-delete") {
					if (!sessionId) {
						note(
							t("ui.chat.slash.dispatch.needs_conversation", {
								name: spec.name,
							}),
							true,
						);
						return "consumed";
					}
					if (!deleteEnabled) {
						note(DELETE_UNAVAILABLE_REASON, true);
						return "consumed";
					}
					useCanonicalSessionsStore.getState().requestSessionDelete(sessionId);
					return "consumed";
				}
				// exit: close the window through main (detach-only; the backend
				// keeps every session's owner running). In the browser harness
				// there is no window to close, and the note says so honestly.
				if (window.api?.desktop?.closeWindow) {
					await window.api.desktop.closeWindow();
				} else {
					note(t("ui.chat.slash.dispatch.quit_hint"));
				}
				return "consumed";
			}
			if (entry?.kind === "navigate") {
				// `/config`, `/providers`, `/updates`… open the settings dialog
				// over the chat instead of navigating away from it.
				navigateOrOpenSettings(navigate, entry.route(args, sessionId ?? ""));
				return "consumed";
			}

			/*
			 * Present a MACHINE panel in the pane's own slot — `/info`, `/usage`,
			 * `/analytics`.
			 *
			 * The one thing this does NOT do is post to `sessions.command` (design § 3,
			 * § 13): for these destinations the endpoint's whole answer is a
			 * `native_action` asking this surface to mount the same component, and its
			 * path needs a session id the sessionless pane does not have. Measured, not
			 * assumed — see the call sites below.
			 *
			 * `presentedSessionId` is a parameter rather than read from the hook,
			 * because the two callers pass different things on purpose: `""` from a
			 * pane with no conversation, which is what drops the panel's conversation
			 * half, and the live id otherwise, which is what keeps the scope control
			 * and the conversation section intact (§ 5-§ 7).
			 *
			 * Declared here rather than beside the other callbacks because it is
			 * THIS dispatch's own branch: a machine panel is presented exactly where
			 * a typed command is routed, and nowhere else.
			 */
			const presentMachinePanel = (
				spec: SlashCommandMeta,
				commandArgs: string,
				presentedSessionId: string,
			) => {
				/*
				 * The ONE place this branch records its invoker. Both of its call sites used
				 * to set the same ref from the same expression immediately before calling
				 * in here, which is idempotent and therefore harmless but reads as two
				 * rules — code review round 1 (n4). A path whose invoker is not the focused
				 * element should say so at its own call site rather than inherit a
				 * second, contradictory assignment.
				 */
				invoker.current =
					document.activeElement instanceof HTMLElement
						? document.activeElement
						: null;
				setPicker({
					action: {
						kind: "native_action",
						destination: spec.destination,
						session_id: presentedSessionId,
						/* `/usage <provider>` is the destination's only argument, and
						 * the adapter reads it as the provider filter. */
						args: commandArgs,
						fields: [],
						data: {},
					},
					spec,
					sessionId: presentedSessionId,
					canonical,
					commands,
					onClose: closePicker,
					note,
					dispatch: (invocation) => void dispatch(invocation),
					rebind,
				});
			};

			/*
			 * Present a sessionless PICKER row directly — `/help`, `/theme`,
			 * `/login`, `/logout`, `/resume` (issue #625; the rows design § 12.5 set
			 * aside as "one table row each when they are wanted").
			 *
			 * A SIBLING of `presentMachinePanel` rather than a generalisation of it,
			 * because the two mount different contracts: a machine panel's context
			 * drops the pane's handles and reads `sessionId` to decide whether its
			 * conversation half exists, while these rows mount the pane's own
			 * `PickerContext` adapters — measured as reading no session (§ 12.5; the
			 * `sessionless` field's note on the table carries it) — with `""`, which
			 * is also the honest id: there is no conversation in front of the user.
			 *
			 * NO `sessions.command` POST, for the reason the machine-panel presenter
			 * above documents: its path needs a session id this pane does not have,
			 * so the round trip cannot happen at all — and the adapters it would end
			 * in are the ones mounted below, so nothing on screen depends on it.
			 * Nothing is posted to a session that does not exist.
			 */
			const presentSessionlessPicker = (
				spec: SlashCommandMeta,
				commandArgs: string,
			) => {
				const carriedDraft = draftSelectionRoute(
					spec.destination,
					commandArgs,
					draftPicker,
					capabilities.data,
				);
				invoker.current =
					document.activeElement instanceof HTMLElement
						? document.activeElement
						: null;
				setPicker({
					action: {
						kind: "native_action",
						destination: spec.destination,
						// Empty, not a session: these rows read none, and there is no
						// conversation for the picker to address.
						session_id: "",
						args: commandArgs,
						fields: [],
						// The premium gate a session's answer would have carried; see
						// `sessionlessActionData`.
						data: sessionlessActionData(spec.destination),
					},
					spec: draftPickerSpec(spec.destination, commandsQuery.data),
					sessionId: "",
					canonical,
					commands,
					onClose: closePicker,
					note,
					dispatch: (invocation) => void dispatch(invocation),
					rebind,
					/*
					 * THE DRAFT SELECTION ROUTE's presenter half (issue #1265): the
					 * pane's own selection, so the dialog's pick resolves through
					 * `sessions.preview` and records on the draft row instead of
					 * addressing a session this pane does not have. Absent for the
					 * sessionless rows, which read no selection at all — and the SAME
					 * rule the gate above asked, so a row that passed the refusal can
					 * never be presented without the context it passed for.
					 */
					...(carriedDraft ? { draft: carriedDraft } : {}),
				});
			};

			/*
			 * A destination that addresses no conversation cannot be refused for
			 * lacking one (design § 3.1). The predicate is exported from the
			 * destination table rather than written here because the composer quotes
			 * this same refusal before the keypress (`stagedNote`), and two copies of
			 * it disagree the moment one of them learns about a session-free row.
			 *
			 * Written as a nested test rather than `!sessionId && …` deliberately:
			 * everything BELOW this point was written under the invariant that the
			 * pane addresses a session — the owner round trip, the
			 * `PRESENT_DIRECTLY` adapters, the `/move` chip — and a conjunction
			 * silently widens the type instead of leaving that invariant in place.
			 */
			if (!sessionId) {
				/*
				 * THE DRAFT IDENTITY ROUTE (issue #780) — `/team` and `/agent` on a
				 * pane with no conversation.
				 *
				 * These two destinations address a session in the ordinary sense,
				 * but a New-chat pane can already carry the identity the create will
				 * adopt (`stageDraft`'s `target`, the sidebar's "New chat with
				 * <team>"), so the honest route here is to STAGE it rather than
				 * refuse: `/team engineering` sets the chat's team, `/team` alone
				 * opens the same picker a session pane gets — whose draft branch
				 * reads the sessionless roster and stages on its pick.
				 *
				 * The remaining text is a MESSAGE for the team, exactly as it is on
				 * a session (`/team engineering write the docs` — the tail becomes
				 * the first message's draft); the name is the first token, the same
				 * split `name_argument` publishes. The same draft stays mounted, so
				 * the store owns the tail write and the composer must not clear it.
				 *
				 * Keyed on the ROW's `draftIdentity` opt-in, not on the
				 * destination string and not on `destinationNeedsSession` below:
				 * that predicate answers "does this address a conversation", which
				 * stays true (the palette's route question and the two copy sites
				 * depend on it), while this branch answers the pane-specific "can
				 * the draft carry it" that the registry row now records.
				 */
				const draftKind =
					entry?.kind === "picker" ? entry.draftIdentity : undefined;
				/*
				 * `/team chart` is the team destination's RESERVED first argument (the
				 * backend's own test — `local_operator/server/utils/desktop_commands.py:186`:
				 * `args == "chart" or args.startswith("chart ")`): it opens the org-chart
				 * read, which resolves against a live session, so the draft exemption
				 * (below) deliberately does not cover it and the standard refusal answers
				 * in its place — "chart" is a legal slug, so staging it as a team by that
				 * name would be silent.
				 */
				const chartForm =
					draftKind === "team" &&
					(args === "chart" || args.startsWith("chart "));
				/*
				 * THE DRAFT SELECTION ROUTE's gate half (issue #1265): the pane's own
				 * selection, when this row's pick is carried by it. Asked BEFORE the
				 * refusal and again by the presenter below — one rule, see
				 * `draftSelectionRoute`.
				 */
				const carriedDraft = draftSelectionRoute(
					spec.destination,
					args,
					draftPicker,
					capabilities.data,
				);
				if (destinationNeedsSession(spec.destination)) {
					/*
					 * THE REFUSAL SITS FIRST, AND THE DRAFT EXEMPTION NESTS INSIDE IT
					 * (the CI-red this round repairs). `panel-presentation.test.mjs`
					 * pins the order POSITIONALLY: the refusal sentence must precede
					 * the gate's presenter call in this source. The draft route's
					 * presenter is the shared picker branch BELOW (its call is that
					 * pin's subject), and before this repair the stage branch called a
					 * presenter above this sentence, tripping the pin. A draft-eligible
					 * row is therefore exempted HERE, where the refusal is — `/team
					 * chart` (the one form the draft route must not read as a name)
					 * stays unexempted and refuses like any other ineligible row.
					 */
					if (!(draftKind && !chartForm) && !carriedDraft) {
						note(
							draftRouteRefusal(
								spec.name,
								spec.destination,
								draftPicker,
								capabilities.data,
								draftResolution,
							),
							true,
						);
						// Rename retires its token before dispatch; this pane cannot run it.
						return spec.destination === "session.rename"
							? "retained"
							: "consumed";
					}
				}
				/*
				 * THE DRAFT IDENTITY ROUTE's stage half (issue #780; the route's
				 * rationale is the comment above `draftKind`). Sits AFTER the refusal
				 * block and calls no presenter of its own — a bare row falls through to
				 * the picker branch below, so the gate keeps ONE presenter call site,
				 * positioned after the refusal sentence.
				 */
				if (draftKind && !chartForm) {
					const argument = args.trim();
					const name = argument.split(SEPARATOR_RUN)[0] ?? "";
					if (name) {
						const key = useCanonicalSessionsStore
							.getState()
							.restageDraft(
								{ kind: draftKind, name },
								argument.slice(name.length).trim(),
							);
						return key ? "draft-applied" : "retained";
					}
				}
				/*
				 * Three kinds reach here, and each presents by its own agreement rather
				 * than through the owner round trip below: the machine panels
				 * (`/info`, `/usage`, `/analytics`), the `sessionless` picker rows
				 * (issue #625; `/help`, `/theme`, `/login`, `/logout`, `/resume`), and
				 * a BARE draft-eligible row (issue #780's `/team` with no name), whose
				 * stage half above staged nothing and whose presenter is this branch's
				 * own — the one call site the positional pin in
				 * `panel-presentation.test.mjs` protects. The kinds are read here
				 * because the predicate's answer above is the whole of the test —
				 * everything it exempts is presentable on a pane with none, and
				 * nothing else passes the refusal.
				 */
				if (entry?.kind === "picker") {
					presentSessionlessPicker(spec, args);
					return "consumed";
				}
				presentMachinePanel(spec, args, "");
				return "consumed";
			}

			/*
			 * A MACHINE panel is presented here and never posted, with a session on
			 * screen as well as without one.
			 *
			 * It describes the machine rather than a conversation, so it needs no
			 * session and reads none — and the round trip it would otherwise take is
			 * not a read: `sessions.command` answers a destination outside
			 * `OWNER_COMMANDS` with a `native_action` this branch would then have to
			 * mount, and its own path needs a session id a sessionless pane does not
			 * have. Measured against a running backend (design § 13): `GET
			 * /v1/desktop/analytics?days=7` and `GET /v1/desktop/info` both answer 200
			 * with real data on a backend that has served no `sessions.command` POST
			 * at all, so skipping the round trip loses nothing the user can see.
			 *
			 * Above the POST for that reason: the point is not to send the request in
			 * the first place.
			 */
			if (entry?.kind === "machine-panel") {
				presentMachinePanel(spec, args, sessionId);
				return "consumed";
			}

			if (entry?.kind === "aside" && sideEnabled) {
				clearAsideRefusal?.();
				try {
					await startSideConversation(
						sideRootId ?? sessionId,
						sessionId,
						args,
						composerField(sideRootId ? sessionId : undefined),
					);
					return "consumed";
				} catch {
					note(t("ui.canvas.side.open_failed"), true);
					return "retained";
				}
			}

			/*
			 * `/btw` — THE ASIDE PANEL, above the composer and never a dialog.
			 *
			 * ONE ENTER, WHICH IS THE WHOLE RULE THIS BRANCH EXISTS FOR. The question
			 * used to be routed into a MODAL picker's form state and asked only when the
			 * user pressed Enter a second time inside it — and that dialog was modal, so
			 * the composer it sits over took no keystrokes at all while it was up. Here
			 * the question is asked by the SAME press that typed it: the panel is opened
			 * (the composer's band shows it above the box) and the ask leaves at once.
			 *
			 * The text leaves the composer in this press — a whole-draft command is a
			 * `whole` clear (`applyPlan`) — so the question has to be somewhere the user
			 * can read it the instant it goes. It is: `askAside` registers the turn in the
			 * store the panel renders from BEFORE it posts, so the panel paints the
			 * question and its thinking state in the same commit the box empties.
			 * That is also why this branch does not AWAIT the ask: the answer can take
			 * seconds, and returning the outcome would hold the composer's own clear until
			 * the model finished — leaving a question in the box that is visibly being
			 * answered above it. A refusal lands on the panel, which is the surface that
			 * asked for it (the TUI's own rule for this card) - or in the transcript when
			 * the panel was closed first and holds no turn to state it on (below).
			 *
			 * A BARE `/btw` opens the panel EMPTY and asks nothing: there is no question
			 * yet, and the next line typed into the composer becomes the aside's first
			 * turn — the box's own `send` asks the same store where a draft goes, so no
			 * second command is needed to say so.
			 */
			if (entry?.kind === "aside") {
				/*
				 * A NEW ASIDE RETIRES THE LINE THAT DESCRIBED THE LAST ONE (design round 2,
				 * D7). A composer-line refusal outlived a fresh panel and sat directly above
				 * it — measured 40px from an identical transcript note about a DIFFERENT ask —
				 * which is D7 in one picture. The page's line is cleared by the page, because
				 * the surface that raises a sentence is the one that knows its scope, and
				 * this door never reached `setSendError(null)` at all: only a text edit or a
				 * thread send cleared it, so a refusal about an aside the user had already
				 * dismissed stayed on screen while the aside was re-opened.
				 */
				clearAsideRefusal?.();
				if (args) {
					/*
					 * A FOLLOW-UP ASKED WHILE THE EXCHANGE IS STILL ANSWERING IS REFUSED HERE, WITH
					 * THE COMPOSER'S OWN TEXT KEPT (UX round 1, U2). `retained` is that outcome: the
					 * press did not run, so the draft stays for the user to send when the answer
					 * settles (see `SlashDispatchOutcome`). Without it this door emptied the box,
					 * painted the question and then failed 800ms later — the owner refuses a
					 * continuation of an entry it is still running. The gate is the same predicate
					 * the composer's own send applies, so the two doors cannot disagree about when
					 * a question may leave.
					 */
					const busy = asideAskBlockedReason(
						useAsideStore.getState(),
						sessionId,
					);
					if (busy) {
						/*
						 * THE SENTENCE GOES ON THE COMPOSER'S LINE, NOT INTO THE TRANSCRIPT (UX
						 * round 2, U13). "Wait a moment" is not a record: it stopped being true
						 * the instant the answer landed, and it sat in the transcript for the rest
						 * of the session - measured between two unrelated turns. The other door
						 * says the same condition on a line that the page retires with the state.
						 */
						if (noteAsideRefusal) noteAsideRefusal(busy);
						else note(busy, true);
						return "retained";
					}
					/*
					 * THE PANE'S SUBSCRIPTION ID TRAVELS WITH THE ASK, on this door too.
					 * The answer's chunks are published on the session's stream, which every
					 * attached viewer of that session reads, so an owner that routes them to
					 * the requesting subscription needs to be told which one asked - and
					 * leaving it off here would make the ONE-ENTER path (the door this whole
					 * branch exists for) the one that never receives a chunk, painting the
					 * settled answer with no thinking state and no streaming. The id is the
					 * `open` frame's `payload.subscription_id`, which the canonical handle
					 * keeps; it is absent only before the stream's first `open`. See
					 * `askAside`'s `subscriptionId` parameter for the whole statement of what
					 * an id no live subscription owns costs (QA round 1, Q3: no frames, no
					 * error, the settled answer in one piece).
					 */
					const ask = askAside(
						sessionId,
						args,
						canonical.subscriptionId ?? undefined,
					);
					/*
					 * A REFUSAL THE PANEL CAN NO LONGER STATE IS STATED IN THE TRANSCRIPT
					 * (review round 3, F9). This door consumed the whole draft at the press,
					 * so Escape on the panel before the answer takes the question off the
					 * screen with it and leaves `failAside` nothing to write on; an empty
					 * handler here then lost both the question and the refusal without a
					 * word. The dispatcher has no composer error line, so its surface is the
					 * receipt note every other refused command already uses. Same tick as
					 * the ask, for the reason on the helper.
					 */
					reportUncarriedAsideRefusal(ask, sessionId, (sentence) =>
						note(sentence, true),
					);
				} else {
					openAsidePanel(sessionId);
				}
				return "consumed";
			}

			// Owner commands whose bare form is a READ (goal shows the goal,
			// context shows the breakdown, compact starts a pass) present in the
			// host straight away: the adapter makes the same owner call and shows
			// the same answer, with the form or the live state beside it. Going
			// through the owner first would only paint the answer twice.
			if (!args && PRESENT_DIRECTLY.has(spec.destination)) {
				setPicker({
					action: {
						kind: "native_action",
						destination: spec.destination,
						session_id: sessionId,
						args: "",
						fields: [],
						data: {},
					},
					spec,
					sessionId,
					canonical,
					commands,
					onClose: closePicker,
					note,
					dispatch: (invocation) => void dispatch(invocation),
					rebind,
				});
				return "consumed";
			}

			// `/login <x>` and `/logout <x>` are validated by the backend against
			// the provider registry; `/credential <x>` is refused so a secret can
			// never land in command text. Everything else posts as typed.
			const commandArgs = spec.name === "credential" ? "" : args;
			// Weighed before admission for the same reason a message is: `args`
			// accepts 200,000 characters, and main's backstop 413 can only say "too
			// large" once the text is already gone from the composer.
			const refusal = commandBudgetRefusal(spec.name, commandArgs);
			if (refusal) {
				note(refusal, true);
				// Retained, not consumed: the command never ran, so the text the user
				// has to shorten must still be in the composer to shorten. Reporting
				// "consumed" here threw away the paste that caused the refusal and
				// left them advice they could not act on (round 2, Q-7).
				return "retained";
			}
			// Every accepted flag spelling spends the same provider call. Share the
			// claim with the title button; bare rename still asks for the manual form.
			if (
				spec.destination === "session.rename" &&
				flagTokenSelects("title-refresh", commandArgs)
			) {
				const refresh = startTitleRefresh(sessionId, commandArgs);
				if (!refresh) return "consumed"; // That session already has a refresh in flight.
				const { text, tone, retainDraft } = await refresh;
				// Rename success is silent; only failures speak, with their reason and tone.
				if (tone === "error")
					replaceActionErrorToast(
						text || t("ui.chat.header_menu.rename_failed"),
						`rename:${sessionId}`,
					);
				else if (tone === "warning")
					showWarningToast(text || t("ui.chat.header_menu.rename_failed"));
				return retainDraft ? "retained" : "consumed";
			}
			try {
				const receipt = await desktopResult<DesktopCommandReceipt>({
					op: "sessions.command",
					sessionId,
					requestId: uuidv4(),
					command: spec.name,
					args: commandArgs,
				});
				const result = receipt.result;
				/*
				 * A typed or picked `/approvals <mode>` moves the mode the composer's
				 * approval chip shows; its receipt is prose, so the chip re-reads the
				 * entity row instead of parsing it (operator request 2026-11-24).
				 */
				if (spec.name === "approvals" && commandArgs)
					invalidateApprovalMode(queryClient, sessionId);
				if (isNativeAction(result)) {
					const action: NativeDesktopAction = result;
					const target = DESTINATIONS[action.destination];
					if (target?.kind === "navigate") {
						// Same door as the local branch above: a backend-resolved
						// `/config`-class destination opens the settings dialog over the
						// chat rather than pushing `/settings` (review round 1, R-M2).
						navigateOrOpenSettings(
							navigate,
							target.route(action.args, sessionId),
						);
						return "consumed";
					}
					if (target?.kind === "direct" && target.action === "focus-cwd-chip") {
						// A backend that still presents `/move` as a native_action lands in the
						// same place as the locally resolved form: the destination table decides
						// what a destination MEANS, so both entry points reach one control. A
						// `picker` entry would be mounted here instead, which is why this is a
						// branch and not a name check in the table.
						if (presentation === presentationGeneration.current)
							presentCwdChip(spec.name);
						return "consumed";
					}
					if (!target) {
						// Names the command and the next action, never the routing id
						// behind it: "radient.mobile" is not something a user can act
						// on, and "this build" describes the app to its own user
						// (design D4, UX U8). Reaching this at all means a command was
						// offered that cannot be presented, which is a defect in the
						// catalogue rather than something the user did.
						note(
							t("ui.chat.slash.dispatch.not_in_desktop", { name: spec.name }),
							true,
						);
						return "consumed";
					}
					if (presentation !== presentationGeneration.current)
						return "consumed";
					const quick =
						action.destination === "session.model" ||
						action.destination === "session.effort";
					invoker.current = quick
						? quickOrigin
						: document.activeElement instanceof HTMLElement
							? document.activeElement
							: null;
					setPicker({
						action,
						quickPickerAnchor: quick ? quickPickerAnchor : undefined,
						onCloseOutside: quick ? closePickerFromOutside : undefined,
						spec,
						sessionId,
						canonical,
						commands,
						onClose: closePicker,
						note,
						dispatch: (invocation) => void dispatch(invocation),
						rebind,
					});
					return "consumed";
				}
				if (spec.destination === "session.rename") {
					const renameFailureText =
						result.text || t("ui.chat.header_menu.rename_failed");
					if (result.style === "warning") {
						showWarningToast(renameFailureText);
					} else if (result.kind === "error" || result.style === "error") {
						replaceActionErrorToast(renameFailureText, `rename:${sessionId}`);
					}
					return "consumed";
				}
				if (result.text) {
					note(
						result.text,
						result.kind === "error" || result.style === "error",
					);
				} else if (result.kind === "block") {
					const data = result.data as {
						items?: [string, string][];
						title?: string;
					};
					if (Array.isArray(data.items)) {
						note(
							[data.title, ...data.items.map(([k, v]) => `${k}: ${v}`)]
								.filter(Boolean)
								.join("\n"),
						);
					}
				}
				// A team/agent attachment admits its consumed prompt once on the
				// backend; the renderer must not resubmit result.data.request.
				return "consumed";
			} catch (error) {
				if (
					spec.destination === "session.rename" &&
					isSessionCommandUnconfirmed(error)
				) {
					// Match automatic rename: a lost receipt is not permission to
					// put a potentially applied command back into the draft.
					const unconfirmedText = t(
						"ui.projects.use_request_update.the_request_could_not_be_confirmed",
					);
					const serverReason =
						error instanceof DesktopControlError ? error.message.trim() : "";
					showWarningToast(
						serverReason
							? `${unconfirmedText} ${serverReason}`
							: unconfirmedText,
					);
					return "consumed";
				}
				const failureText = t("ui.chat.slash.dispatch.could_not_run", {
					name: spec.name,
					reason:
						error instanceof Error
							? error.message
							: t("ui.chat.slash.dispatch.refused"),
				});
				if (spec.destination === "session.rename") {
					replaceActionErrorToast(failureText, `rename:${sessionId}`);
					return "retained";
				}
				note(failureText, true);
				// The command did not run, whatever refused it, so the composer keeps
				// the line. This is the same rule messages follow - admission retires a
				// draft, a keypress does not - and it is what makes "could not run"
				// recoverable: a transport refusal, a dropped backend or a schema parse
				// all leave the text there to retry or edit (round 2, Q-7).
				return "retained";
			}
		},
		[
			commandsEnabled,
			/*
			 * The two archive capabilities are dependencies because the ANSWER decides what
			 * happens to a typed word, not merely whether a request succeeds: with the
			 * store absent the command is refused with a sentence, and a `dispatch` closed
			 * over a stale `false` would report a backend problem on a backend that has the
			 * route (or spend a round trip learning 404).
			 */
			archiveEnabled,
			deleteEnabled,
			/*
			 * Aida's four, for the same two reasons. The capability decides what the
			 * user is TOLD (`/aida` on a backend without the surface is a sentence,
			 * not a round trip into a 404); the cached read is the fast path of the
			 * session resolution (one POST stands behind a null); and the resolver and
			 * the control are the helpers the branch closes over, so a `dispatch`
			 * holding stale ones could send through a resolution that no longer
			 * agrees with the row that drew the same conversation.
			 */
			aidaCapable,
			aida.data,
			aidaControl,
			resolveAida,
			commandsQuery.data,
			sessionId,
			sideRootId,
			note,
			navigate,
			canonical,
			rebind,
			closePicker,
			closePickerFromOutside,
			canMove,
			paneReady,
			moveSession,
			presentCwdChip,
			/*
			 * The page's own error line is a dependency because this door now retires it
			 * when it starts an aside (design round 2, D7): a `dispatch` closed over a
			 * stale setter would clear a line the page had since replaced.
			 */
			clearAsideRefusal,
			/*
			 * And its writer, for U13's reason (UX round 2): the busy sentence is stated on
			 * that same line, so a `dispatch` closed over a stale writer would put it
			 * somewhere the page is no longer reading.
			 */
			noteAsideRefusal,
			/*
			 * The pane's own selection, read by `draftSelectionRoute` from BOTH sides of
			 * the gate (issue #1265): the refusal exemption and the presenter must see
			 * the same value, or a stale `dispatch` would exempt `/fast` and then mount
			 * it without the context it was exempted for.
			 */
			draftPicker,
			/*
			 * And the document the route's FOURTH condition reads (agent review round 1,
			 * F1): a `dispatch` closed over a capabilities answer from before the
			 * negotiation landed would refuse `/fast` on a backend that had just started
			 * advertising `draft_fast` — or, worse, open it on one that never had.
			 */
			capabilities.data,
			/*
			 * And the pane's resolution state, which the refusal copy reads (round 2,
			 * D7): a closed-over stale value would keep diagnosing a pane the preview
			 * had since answered (or stop saying it was still resolving).
			 */
			draftResolution,
		],
	);

	/**
	 * Run a command the user did not type, and never fail silently.
	 *
	 * `dispatch` is written for the COMPOSER, where "not-a-command" means "the
	 * command surface is off, so this is ordinary text". A chip has no such next
	 * step: it is only ever a command, so the same return value means the command
	 * did not run and nothing anywhere will say so. That is exactly what happened
	 * with the backend down - `commandsEnabled` is false while capabilities are
	 * unreachable, so clicking a chip returned "not-a-command" into a `void`
	 * and the user watched a dead control for 16 seconds while typing `/model`
	 * in the same state explained the failure and offered a retry (round 1, U2).
	 *
	 * The note is the composer's own error idiom, not a second one, so the chip
	 * and the typed command report through the same surface.
	 *
	 * It RETURNS the outcome as well as reporting it. A caller that spliced a
	 * command token out of a draft needs to know whether it ran before deciding
	 * what the composer should hold afterwards — and that decision must not come
	 * with a second copy of this sentence (see `message-input.tsx`).
	 */
	const dispatchFromControl = useCallback(
		async (
			invocation: SlashCommandInvocation,
			anchor?: HTMLElement,
		): Promise<SlashDispatchOutcome> => {
			if (anchor && picker?.quickPickerAnchor === anchor) {
				closePicker();
				return "consumed";
			}
			const outcome = await dispatch(invocation, anchor);
			if (outcome === "not-a-command") {
				note(t("ui.chat.slash.dispatch.backend_incomplete"), true);
			}
			return outcome;
		},
		[dispatch, note, picker?.quickPickerAnchor, closePicker],
	);

	/**
	 * Open a reading's picker for a NEW conversation pane.
	 *
	 * A draft's chips cannot travel the command path: `/model` and `/effort` are
	 * owner commands, and `dispatch` refuses every picker destination without a
	 * session (the `!sessionId` branch above), which is correct — there is no owner
	 * to address. This opens the SAME two adapters with the pane's own selection
	 * attached instead, so the app still has exactly one model list, one effort
	 * list and one picker implementation.
	 *
	 * The invoking chip is recorded exactly as the command path records it, so
	 * Escape returns focus to the control that opened the dialog (round 1, U4): a
	 * chip is a control for a keyboard user too.
	 */
	const openDraftPicker = useCallback(
		(destination: DraftPickerDestination, anchor?: HTMLElement) => {
			if (!draftPicker) return;
			if (anchor && picker?.quickPickerAnchor === anchor) {
				closePicker();
				return;
			}
			const openedAt = ++presentationGeneration.current;
			invoker.current =
				anchor ??
				(document.activeElement instanceof HTMLElement
					? document.activeElement
					: null);
			setPicker({
				action: {
					kind: "native_action",
					destination,
					// Empty, not a session: this pick addresses the pane's draft, and the
					// adapters' draft branches never read this field.
					session_id: "",
					args: "",
					fields: [],
					data: sessionlessActionData(destination),
				},
				spec: draftPickerSpec(destination, commandsQuery.data),
				sessionId: "",
				canonical,
				commands: commandsQuery.data ?? [],
				onClose: closePicker,
				note,
				dispatch: (invocation) => void dispatch(invocation),
				rebind,
				draft: draftPicker,
				quickPickerAnchor: anchor,
				onCloseOutside: closePickerFromOutside,
				onDraftModelCommitted: (receipt) => {
					// The preview can land after dismissal, a replacement picker, or a
					// pane change. It must not take that slot's focus or show stale copy.
					if (openedAt !== presentationGeneration.current) return;
					closePicker();
					// Keep effort/fast details without adding a message to an empty draft.
					if (receipt) showInfoToast(receipt);
				},
			});
		},
		[
			canonical,
			closePicker,
			closePickerFromOutside,
			picker?.quickPickerAnchor,
			commandsQuery.data,
			dispatch,
			draftPicker,
			note,
			rebind,
		],
	);

	/*
	 * A panel asked for from OUTSIDE this pane — the command palette.
	 *
	 * The palette owns no picker: a destination's adapter needs this pane's session
	 * handle, command catalogue and rebind path, so the palette writes a REQUEST
	 * and this hook — the owner of the pane's presentation slot — consumes it
	 * exactly the way a typed command is consumed. Same destinations table, same
	 * adapters, same close path; the palette's whole contribution is naming one.
	 *
	 * The machine panels (`/info`, `/usage`, `/analytics`) are listed here BECAUSE
	 * this pane is the claimant when it is mounted: they read no conversation, so
	 * `PanelOutlet` presents them whenever no pane is up, but on a live
	 * conversation the pane is the host that renders their conversation half.
	 *
	 * Two deliberate details:
	 *
	 * - The request is retired BEFORE it is acted on. `consumePanel` matches on the
	 *   nonce, so a newer request raised while this effect ran is not cleared by
	 *   it; retiring first is what makes the panel a one-shot rather than a state
	 *   this pane re-opens on every render.
	 * - An EXPIRED request is dropped without acting. Nothing can consume a request
	 *   while no chat pane is mounted, and the palette's own navigation is what
	 *   mounts one — so an old request means the pane never arrived, and acting on
	 *   it later would open a panel the user asked for in another context with
	 *   nothing on screen to explain it (see the store's TTL note).
	 */
	const panelRequest = usePanelPresentationStore((state) =>
		sideRootId ? null : state.request,
	);
	const consumePanelRequest = usePanelPresentationStore(
		(state) => state.consumePanel,
	);
	useEffect(() => {
		if (!panelRequest) return;
		consumePanelRequest(panelRequest.nonce);
		if (Date.now() - panelRequest.requestedAt > PANEL_REQUEST_TTL_MS) return;
		const target = DESTINATIONS[panelRequest.destination];
		/*
		 * Both kinds a pane can present: a `picker` (every session-scoped
		 * destination) and a `machine-panel` (`/info`, `/usage`, `/analytics`).
		 * The pane is the claimant whenever it is mounted, so the machine panels
		 * still land HERE when the user asked from a live conversation — which is
		 * what keeps the scoped rendering (design § 7) rather than the shell's
		 * machine-wide one.
		 */
		if (target?.kind !== "picker" && target?.kind !== "machine-panel") return;
		/*
		 * No invoking control for the palette: the row that asked for this closed
		 * with the palette, and the palette restores focus to its own door. Leaving
		 * a stale element in `invoker` would send Escape's focus somewhere
		 * unrelated.
		 *
		 * A request that NAMES a conversation comes from a door outside the pane
		 * (the sidebar's row, #739) and carries that door: it is the only party
		 * that still holds it, and `closePicker` already falls back to the composer
		 * when the node has gone. Without it, closing the picker would leave the
		 * caret wherever the menu's own close put it, with nothing deciding.
		 */
		presentationGeneration.current += 1;
		invoker.current = panelRequest.sessionId ? panelRequest.invoker : null;
		/*
		 * WHICH CONVERSATION THE PANEL ADDRESSES: the request's own, then the pane's.
		 *
		 * A requester outside the pane (the sidebar's row menu, #739) names the
		 * conversation it means, and it is generally NOT this pane's — right-click ->
		 * Fork works on a row the user never opened. The pane must not substitute its
		 * own `sessionId` for it: a fork of the wrong conversation succeeds, and is
		 * indistinguishable from the right one until someone reads it. The palette
		 * names none, so its requests resolve to the pane's conversation exactly as
		 * before. The same value feeds BOTH the action and the context, because the
		 * pickers read the context's and the action's is what a dispatched follow-up
		 * would carry - two answers to "which conversation" is the defect.
		 *
		 * Empty on a draft pane with no named conversation, which the session-scoped
		 * panels are never offered from; the machine panels read it as "no
		 * conversation in front of the user" and drop their conversation half for it.
		 *
		 * EVERYTHING ELSE STAYS THE PANE'S (canonical handle, commands, note,
		 * dispatch) - the request names a subject, not a second way to present one -
		 * and so does `rebind`, which is `openConversation`: completing a fork from a
		 * row's menu therefore NAVIGATES to the new fork. That is the shipped `/fork`
		 * semantics, reused deliberately. Archive and Pin do not navigate because they
		 * press a row control; a fork's whole product is a child conversation, and the
		 * picker's own receipt names it, so handing the user the child is the act
		 * finishing rather than a side effect. The original is untouched.
		 */
		const addressed = panelRequest.sessionId ?? sessionId ?? "";
		setPicker({
			action: {
				kind: "native_action",
				destination: panelRequest.destination,
				session_id: addressed,
				args: "",
				fields: [],
				/*
				 * The destination-specific half of the request, and the same rule as
				 * `addressed` above: the requester holds a fact the presenter would
				 * otherwise have to guess. Today that is the fork cut's entry id - the
				 * row that asked names the message it is on, and a `ForkPicker`
				 * re-deriving it from the pane's own view would cut a different message
				 * whenever the two disagree - and, one level up, the name the requester
				 * drew for the ADDRESSED conversation (#920): the rename picker's field
				 * opens on the ROW's current name, which the pane holds no reading of
				 * for a conversation it never opened.
				 *
				 * It rides `data` rather than a field of its own because `data` IS
				 * the per-destination slot the action contract already carries (the
				 * projects picker reads its own `mode` out of it), and a second
				 * field here would be a second way to say "this action has
				 * arguments".
				 */
				data: {
					...(panelRequest.entryId ? { entryId: panelRequest.entryId } : {}),
					/*
					 * The requester's own words for that entry, when it has any, so the
					 * adapter can name the message back to the reader. Absent is a key
					 * the adapter reads as "no label", never an empty string it would
					 * have to tell apart from a real one.
					 */
					...(panelRequest.entryId && panelRequest.entryExcerpt
						? { entryExcerpt: panelRequest.entryExcerpt }
						: {}),
					...(panelRequest.subjectName
						? { subjectName: panelRequest.subjectName }
						: {}),
				},
			},
			spec: draftPickerSpec(panelRequest.destination, commandsQuery.data),
			sessionId: addressed,
			canonical,
			commands: commandsQuery.data ?? [],
			onClose: closePicker,
			note,
			dispatch: (invocation) => void dispatch(invocation),
			rebind,
		});
	}, [
		panelRequest,
		consumePanelRequest,
		sessionId,
		canonical,
		commandsQuery.data,
		closePicker,
		note,
		dispatch,
		rebind,
	]);

	return {
		dispatch,
		dispatchFromControl,
		// A still-open draft adapter reads the current pane model/ladder, not the
		// one captured at presentation. In-flight writes still compare at commit.
		picker:
			picker?.draft && draftPicker ? { ...picker, draft: draftPicker } : picker,
		closePicker,
		openDraftPicker,
		note,
	};
}
