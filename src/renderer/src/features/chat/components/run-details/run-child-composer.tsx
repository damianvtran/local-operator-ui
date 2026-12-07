/**
 * The reader's composer: the PARENT'S `MessageInput`, addressed at one child
 * (`docs/SUBAGENT_COMPOSER.md` § 5; the operator's "same composer style, equal
 * size, in the separate trajectory").
 *
 * The component is thin on purpose. Every decision about what a press does,
 * which state the box is in and what a refusal says lives in
 * `use-child-composer.ts` (and its pure model), and this file only mounts the
 * shared composer with those props plus the child's `Escape`-recall wrapper
 * and the model/effort card the strip's chips open.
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
 * `CanonicalTranscript`'s `p-4` + 8px scrollbar gutter).
 */
import { MessageInput } from "@shared/components/composer";
import { useRadientCredentialProbe } from "@shared/hooks/use-credentials";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import type { DeliveryMode } from "../../composer-send-key";
import type { DurationReading } from "../../session-status/session-duration";
import { ScrollToBottomButton } from "../scroll-to-bottom-button";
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
	jobDuration: DurationReading | null;
	transcriptScroll?: {
		isFarFromBottom: boolean;
		hasNewActivity: boolean;
		scrollToBottom: () => void;
		focusTranscript: () => void;
	};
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
	jobDuration,
	transcriptScroll,
}: RunChildComposerProps) => {
	useI18nLocale();
	const host = useChildComposer({
		sessionId,
		row,
		messagingEnabled,
		busyDefault,
		jobDuration,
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
	return (
		<div
			data-child-composer={host.mode}
			data-child-composer-job={host.jobId}
			className="shrink-0"
			onKeyDown={host.onKeyDown}
		>
			<MessageInput
				{...host.input}
				scrollToBottom={transcriptScroll?.scrollToBottom}
				/*
				 * Use the shelf's free start, ahead of the editor in tab order. Nothing
				 * covers history or holds a shelf open when both jump and readings are absent.
				 */
				shelfStart={
					transcriptScroll?.isFarFromBottom && (
						<ScrollToBottomButton
							docked
							visible
							hasNewActivity={transcriptScroll.hasNewActivity}
							onClick={() => {
								// The jump unmounts its own button; leave keyboard focus in the reader.
								transcriptScroll.focusTranscript();
								transcriptScroll.scrollToBottom();
							}}
						/>
					)
				}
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
