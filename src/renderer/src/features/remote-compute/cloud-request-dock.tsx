import { USER_CONTENT_CLASS } from "@shared/analytics/autocapture-privacy";
import { Button, Input } from "@shared/components/ui";
import { AttentionBadge } from "@shared/components/ui/attention-badge";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { type AskDraft, presentAsk } from "../chat/ask-queue";
import {
	revealInlineAskLanding,
	useAskActionsHeight,
} from "../chat/components/asks/ask-bounds";
import { AskRow } from "../chat/components/asks/ask-panel";
import { AskOptions } from "../chat/components/trace/ask-options";
import { QuestionDock } from "../chat/components/trace/question-dock";
import type { CloudRequests } from "./cloud-request-channel";
import { type CloudCard, cloudRequestHeading } from "./cloud-requests";

// Only ordinary editable answers enter this pane-local buffer. Identity is
// the channel (owner + session), generation, public ID, revision and binding.
type Draft = { answers?: AskDraft; text?: string };
const draftKey = (card: CloudCard) =>
	JSON.stringify([card.id, card.revision, card.binding]);
const editable = (card: CloudCard) =>
	card.binding &&
	(card.actions.includes("ask_respond") || card.actions.includes("ask_answer"));
type CardProps = {
	card: CloudCard;
	requests: CloudRequests;
	drafts: Map<string, Draft>;
};

function AnswerCard({ card, requests, drafts }: CardProps) {
	const key = draftKey(card);
	const [draft, setDraft] = useState<AskDraft>(
		() => drafts.get(key)?.answers ?? {},
	);
	const [value, setValue] = useState(() => drafts.get(key)?.text ?? "");
	const [now, setNow] = useState(Date.now);
	const { ask, gate, actions } = card;
	const { send, busy } = requests;
	useEffect(() => {
		if (ask?.status !== "open" || !ask.expires_at) return;
		const tick = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(tick);
	}, [ask?.expires_at, ask?.status]);
	if (ask) {
		const visible = presentAsk(ask);
		const canAnswer = actions.includes("ask_respond");
		const expired =
			ask.status === "open" && ask.expires_at != null && ask.expires_at <= now;
		return (
			<>
				<AskRow
					remoteProjection
					remoteStatus={
						ask.status === "answered" || ask.status === "declined"
							? ask.delivered === true
								? t("ui.chat.cloud_session.requests.delivered")
								: ask.delivered === false
									? t("ui.chat.cloud_session.requests.pending_delivery")
									: t("ui.chat.cloud_session.requests.recorded")
							: undefined
					}
					presentation={{
						...visible,
						canAnswer,
						canDecline: actions.includes("ask_decline"),
					}}
					placement={{ kind: "unknown" }}
					questionInDisclosure={false}
					nowMs={now}
					answering={busy || expired}
					outcome={undefined}
					draft={draft}
					onDraftChange={(_, next) => {
						if (editable(card)) drafts.set(key, { answers: next });
						setDraft(next);
					}}
					onAnswer={(_, answers) =>
						void send(card, { action: "ask_respond", input: { answers } })
					}
					onDecline={() =>
						void send(card, { action: "ask_decline", input: {} })
					}
					onRevise={
						actions.includes("ask_revise")
							? (_, answers) =>
									void send(card, { action: "ask_revise", input: { answers } })
							: undefined
					}
					onDismiss={
						actions.includes("ask_dismiss")
							? (_, reason) =>
									void send(card, { action: "ask_dismiss", input: { reason } })
							: undefined
					}
				/>
				{card.state === "timed_out" && actions.includes("ask_dismiss") ? (
					<Button
						type="button"
						variant="ghost"
						size="sm"
						disabled={busy}
						onClick={() =>
							void send(card, { action: "ask_dismiss", input: {} })
						}
					>
						{t("ui.chat.status_strip.dismiss")}
					</Button>
				) : null}
			</>
		);
	}
	if (!gate)
		return (
			<div className="text-body text-ink [overflow-wrap:anywhere]">
				{card.operation && card.operation !== "location" ? (
					<code>{card.operation}</code>
				) : null}
				<p>{t("ui.chat.cloud_session.requests.unsupported")}</p>
			</div>
		);
	const answer = (text: string) =>
		void send(card, {
			action: "ask_answer",
			input: { question_index: gate.question_index, value: text },
		});
	return (
		<QuestionDock
			gate={gate}
			remoteControls={
				<>
					{actions.includes("deny") ? (
						<div>
							<Button
								type="button"
								size="sm"
								variant="tonal"
								disabled={busy}
								onClick={() => void send(card, { action: "deny", input: {} })}
							>
								{t("ui.chat.approval.option.deny")}
							</Button>
						</div>
					) : null}
					{actions.includes("ask_answer") ? (
						<>
							<AskOptions
								options={gate.options}
								recommended={gate.recommended}
								recommendedAll={gate.recommended_all}
								requestId={gate.request_id}
								busy={busy}
								onAnswer={answer}
							/>
							<form
								className="flex flex-wrap items-center gap-2"
								onSubmit={(event) => {
									event.preventDefault();
									if (value.trim() && !busy) answer(value);
								}}
							>
								<Input
									className="min-w-0 flex-1"
									aria-label={
										gate.title || t("ui.chat.ask_answer.eyebrow_waiting")
									}
									autoComplete="off"
									disabled={busy}
									value={value}
									onChange={(e) => {
										if (editable(card))
											drafts.set(key, { text: e.target.value });
										setValue(e.target.value);
									}}
								/>
								<Button
									type="submit"
									size="sm"
									variant="primary"
									disabled={busy || !value.trim()}
								>
									{t("ui.chat.asks.send_answer")}
								</Button>
							</form>
						</>
					) : null}
				</>
			}
		/>
	);
}

function guidance(requests: CloudRequests, card?: CloudCard) {
	if (!requests.connected) return null;
	// The stream can still show a wait even when the local API has no
	// response route. New compute cannot answer this session’s request.
	if (
		requests.availability === "legacy" ||
		requests.localApi === "unsupported"
	) {
		if (!card || !["pending", "open", "answered"].includes(card.state))
			return null;
		return card.kind === "approval"
			? t("ui.chat.cloud_session.requests.protected")
			: t("ui.chat.cloud_session.requests.unavailable");
	}
	if (requests.stale) return t("ui.chat.cloud_session.requests.refresh");
	if (!card || !["pending", "open", "answered"].includes(card.state))
		return null;
	if (card.reason === "requires_original_device")
		return t("ui.chat.cloud_session.requests.original");
	if (card.reason === "requires_paired_device")
		return t("ui.chat.cloud_session.requests.paired");
	if (card.actions.includes("deny"))
		return t("ui.chat.cloud_session.requests.deny_only");
	if (card.incomplete && card.gate)
		return t("ui.chat.cloud_session.requests.unsupported");
	if (card.kind === "approval" && card.state === "pending")
		return t("ui.chat.cloud_session.requests.protected");
	if (
		card.actions.some(
			(action) =>
				action === "ask_answer" ||
				action === "ask_revise" ||
				action === "ask_respond",
		)
	)
		return t("ui.chat.cloud_session.requests.unsigned");
	if (
		!card.actions.length &&
		(card.state === "pending" || card.state === "open")
	)
		return t("ui.chat.cloud_session.requests.unavailable");
	return null;
}

/** One queue cursor across gates and asks. Pin to the owner ID, not the local
 * ask ID (two children can publish the same one) or its position in a page. */
export function CloudRequestDock({
	requests,
	className,
	running,
	onStop,
	stopping,
}: {
	requests: CloudRequests;
	className?: string;
	running: boolean;
	onStop?: () => void;
	stopping: boolean;
}) {
	useI18nLocale();
	const [selected, setSelected] = useState<string | null>(null);
	const { cards, open, pending, partial, result } = requests;
	const list = useRef<HTMLDivElement>(null);
	useAskActionsHeight(list);
	const drafts = useMemo(
		() => ({
			owner: requests.send,
			generation: requests.generation,
			byCard: new Map<string, Draft>(),
		}),
		[requests.send, requests.generation],
	);
	useEffect(() => {
		const keys = new Set(cards.filter(editable).map(draftKey));
		for (const key of drafts.byCard.keys())
			if (!keys.has(key)) drafts.byCard.delete(key);
	}, [cards, drafts]);
	const pinned = cards.findIndex((c) => c.id === selected);
	const index =
		pinned >= 0
			? pinned
			: Math.max(
					0,
					cards.findIndex((c) => c.state === "pending" || c.state === "open"),
				);
	const card = cards[index];
	const note = guidance(requests, card);
	const count = open + pending;
	const recovery = result === "refused" || result === "unconfirmed";
	const check =
		requests.availability !== "legacy" &&
		requests.localApi !== "unsupported" &&
		(recovery || requests.stale || partial);
	const delivery = result === "delivered" || result === "pending_delivery";
	const matching = requests.resultId === card?.id;
	// Never attach a delayed delivery notice to a sibling. On the matching
	// card its current delivery flag already supplies the complete sentence.
	const showResult = result && (!delivery || (matching && !card?.ask) || !card);
	// A disappearing ask proves neither delivery nor a continuing delay.
	// Preserve the exact receipt's acknowledgement, without implying either.
	const notice = !card && result === "pending_delivery" ? "recorded" : result;
	return (
		<div
			data-cloud-requests=""
			data-lo-ask-list=""
			ref={list}
			onFocus={(event) =>
				revealInlineAskLanding(event.currentTarget, event.target)
			}
			className={cn(
				"flex min-h-0 flex-col gap-2 overflow-y-auto text-ink-muted text-meta",
				"[scroll-padding-bottom:calc(var(--lo-ask-actions-h,0px)+4px)]",
				USER_CONTENT_CLASS,
				className,
			)}
		>
			{showResult && notice ? (
				<div className="flex items-center justify-between gap-2">
					<output>
						{requests.denied
							? t("ui.chat.cloud_session.requests.denied")
							: t(`ui.chat.cloud_session.requests.${notice}`)}
					</output>
					<Button
						type="button"
						variant="ghost"
						size="sm"
						aria-label={t("ui.common.actions.close")}
						disabled={requests.busy}
						onClick={requests.clearResult}
					>
						<X className="size-4" aria-hidden="true" />
					</Button>
				</div>
			) : null}
			{card || partial ? (
				<>
					<div className="flex flex-wrap items-center gap-2">
						<AttentionBadge count={count} />
						<span
							className="min-w-0 flex-1 font-medium text-body-sm text-ink"
							aria-live="polite"
						>
							{cloudRequestHeading(card, partial)}
						</span>
						{cards.length > 1 ? (
							<div className="flex items-center gap-1">
								<Button
									aria-label={t("ui.chat.ask_bar.back")}
									type="button"
									variant="ghost"
									size="sm"
									disabled={!index}
									onClick={() => setSelected(cards[index - 1].id)}
								>
									<ChevronLeft
										aria-hidden="true"
										className="size-4 rtl:rotate-180"
									/>
								</Button>
								<span>
									{t("ui.chat.cloud_session.requests.position", {
										current: index + 1,
										total: cards.length,
									})}
								</span>
								<Button
									aria-label={t("ui.chat.ask_bar.next")}
									type="button"
									variant="ghost"
									size="sm"
									disabled={index >= cards.length - 1}
									onClick={() => setSelected(cards[index + 1].id)}
								>
									<ChevronRight
										aria-hidden="true"
										className="size-4 rtl:rotate-180"
									/>
								</Button>
							</div>
						) : null}
					</div>
					{card ? (
						<div className="shrink-0">
							<AnswerCard
								key={JSON.stringify([requests.generation, draftKey(card)])}
								drafts={drafts.byCard}
								card={card}
								requests={requests}
							/>
						</div>
					) : null}
				</>
			) : null}
			{card || partial || recovery || result ? (
				<div className="flex shrink-0 flex-wrap items-center justify-between gap-2 pb-2">
					<div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
						{partial && card ? (
							<p>{t("ui.chat.cloud_session.requests.partial")}</p>
						) : null}
						{note ? <p>{note}</p> : null}
						{requests.workspaceRunning ? (
							<p>{t("ui.chat.cloud_session.requests.billing")}</p>
						) : null}
					</div>
					{check && requests.connected ? (
						<Button
							variant="ghost"
							size="sm"
							type="button"
							disabled={requests.busy}
							onClick={() => requests.refresh()}
						>
							{t("ui.chat.cloud_session.row.retry")}
						</Button>
					) : null}
					{onStop && running ? (
						<Button
							variant="tonal"
							size="sm"
							type="button"
							disabled={stopping}
							onClick={onStop}
						>
							{t("ui.chat.cloud_session.requests.stop_turn")}
						</Button>
					) : null}
				</div>
			) : null}
		</div>
	);
}
