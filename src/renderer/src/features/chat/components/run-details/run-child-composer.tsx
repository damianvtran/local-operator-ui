/**
 * The reader's composer: the PARENT'S `MessageInput`, addressed at one child
 * (`docs/SUBAGENT_COMPOSER.md` § 5; the operator's "same composer style, equal
 * size, in the separate trajectory").
 *
 * The component is thin on purpose. Every decision about what a press does,
 * which state the box is in and what a refusal says lives in
 * `use-child-composer.ts` (and its pure model), and this file only mounts the
 * shared composer with those props plus the child's own chrome: the state
 * sentence under the box (live / pending / resume / unsupported), the
 * `Escape`-recall wrapper, and the model/effort card the strip's chips open.
 *
 * WHY THE SAME COMPONENT AND NOT A SMALLER BOX. The composer carries the whole
 * parent vocabulary the operator named — dictation, paste and drag attachments,
 * the `@` picker, the send chords, the status strip with its model and effort
 * chips, Stop beside Send — and a second box with a subset would be a second
 * grammar for one act (`branding.md` § 7's two-rails rule, which the reader's
 * header already cites for the transcript). The shared component's own props
 * exist for exactly this host: `speechRegistrationId` was added for "a host that
 * mounts a second live composer", `conversationId` is any draft key, and
 * `sessionStatus` takes whichever frontend the host supplies.
 *
 * Horizontal gutter: omits `ownGutter` so `MessageInput` keeps the parent
 * composer's `CHAT_COLUMN_INSET` (`px-6`, 24px on both sides — matching the
 * parent composer's inset against `[data-workspace-inset]` and the subagent
 * `CanonicalTranscript`'s `p-4` + 8px scrollbar gutter). The state note below
 * uses the same `CHAT_COLUMN_CONTAINER` + `CHAT_COLUMN_INSET` wrapper and
 * `CHAT_MEASURE` track so its edges stay flush with `.composer-dock` at every
 * pane width.
 */
import { MessageInput } from "@shared/components/composer";
import { useRadientCredentialProbe } from "@shared/hooks/use-credentials";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import {
	CHAT_COLUMN_CONTAINER,
	CHAT_COLUMN_INSET,
	CHAT_MEASURE,
} from "../../chat-measure";
import type { DeliveryMode } from "../../composer-send-key";
import { childLiveNoteKey } from "./child-composer-model";
import { ChildModelPicker } from "./child-model-picker";
import type { SubagentRow } from "./run-detail-model";
import { useChildComposer } from "./use-child-composer";

export type RunChildComposerProps = {
	sessionId: string | null;
	row: SubagentRow;
	messagingEnabled: boolean;
	busyDefault: DeliveryMode;
	preview: boolean;
	onResumed: (jobId: string) => void;
};

/** Nothing above this box is the legacy `Message[]`; see `transcriptless`. */
const EMPTY_MESSAGES: never[] = [];

export const RunChildComposer = ({
	sessionId,
	row,
	messagingEnabled,
	busyDefault,
	preview,
	onResumed,
}: RunChildComposerProps) => {
	useI18nLocale();
	const host = useChildComposer({
		sessionId,
		row,
		messagingEnabled,
		busyDefault,
		preview,
		onResumed,
	});
	/*
	 * The credential probe's answer, read HERE for the reason `chat-content.tsx`
	 * reads it (`MessageInputProps.recordingProbe`): it is a react-query read the
	 * shared composer cannot make itself. Without it the mic is gated closed and
	 * dictation — one of the things the operator named — would be missing from
	 * the child's box while present on the parent's.
	 */
	const recordingProbe = useRadientCredentialProbe();
	const placeholder =
		host.mode === "resume"
			? t("ui.chat.run_details.composer.placeholder_resume")
			: host.mode === "pending"
				? t("ui.chat.run_details.composer.placeholder_pending")
				: t("ui.chat.run_details.composer.placeholder_live");
	/*
	 * The state sentence replaces § 5.6's read-only line: one quiet line, the
	 * same register (`text-meta text-ink-muted`), saying what the NEXT press does
	 * — and, while a steer this box queued is still waiting, that `Esc` takes it
	 * back. The copy keys mirror the TUI's `tui.subagent.composer.*` (§ 4).
	 */
	const stateNote =
		host.mode === "resume"
			? t("ui.chat.run_details.composer.resume_hint")
			: host.mode === "pending"
				? t("ui.chat.run_details.composer.note_pending")
				: host.recallable > 0
					? t("ui.chat.run_details.composer.note_live_recall")
					: // What Enter does is the busy-default setting's to say (D4).
						t(childLiveNoteKey(busyDefault));
	return (
		<div
			data-child-composer={host.mode}
			data-child-composer-job={host.jobId}
			className={cn("shrink-0 border-hairline border-t")}
			onKeyDown={host.onKeyDown}
		>
			<MessageInput
				{...host.input}
				messages={EMPTY_MESSAGES}
				transcriptless
				/*
				 * The reader is opened to READ (its focus effect puts the caret on the
				 * transcript); the box is one press away and must not steal the
				 * caret from a half-typed parent message on every child hop.
				 */
				autoFocus={false}
				placeholderOverride={placeholder}
				recordingProbe={recordingProbe}
				admissionSeamHonoured={false}
				dictatedAwayDelivery={false}
			/>
			<div className={cn(CHAT_COLUMN_CONTAINER, CHAT_COLUMN_INSET, "pb-2")}>
				<p
					data-child-composer-note=""
					className={cn(CHAT_MEASURE, "text-meta text-ink-muted")}
				>
					{stateNote}
				</p>
			</div>
			{host.picker && (
				<ChildModelPicker
					kind={host.picker.kind}
					anchor={host.picker.anchor}
					status={host.status}
					pending={host.pendingPick}
					busy={host.picking}
					onPick={host.applyPick}
					onClose={host.closePicker}
				/>
			)}
		</div>
	);
};
