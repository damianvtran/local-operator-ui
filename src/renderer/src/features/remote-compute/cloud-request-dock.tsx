import { USER_CONTENT_CLASS } from "@shared/analytics/autocapture-privacy";
import { Button, Input } from "@shared/components/ui";
import { AttentionBadge } from "@shared/components/ui/attention-badge";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { useEffect, useState } from "react";
import { type AskDraft, presentAsk } from "../chat/ask-queue";
import { AskRow } from "../chat/components/asks/ask-panel";
import { AskOptions } from "../chat/components/trace/ask-options";
import { QuestionDock } from "../chat/components/trace/question-dock";
import type { CloudRequests } from "./cloud-request-channel";
import { type CloudCard, cloudRequestHeading } from "./cloud-requests";

type CardProps = { card: CloudCard; requests: CloudRequests };

/** Never borrow the composer draft, its Enter handling or its local-session
 * command surface. Changing request, owner or revision drops the draft. */
function AnswerCard({ card, requests }: CardProps) {
	const [draft, setDraft] = useState<AskDraft>({});
	const [value, setValue] = useState("");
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
					onDraftChange={(_, next) => setDraft(next)}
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
				{card.operation ? <code>{card.operation}</code> : null}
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
									onChange={(e) => setValue(e.target.value)}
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
	if (requests.stale && requests.availability !== "legacy")
		return t("ui.chat.cloud_session.requests.refresh");
	if (requests.availability === "legacy")
		return t("ui.chat.cloud_session.requests.legacy");
	if (!card) return null;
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
	if (card.state === "pending" || card.state === "open")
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
	return (
		<div
			data-cloud-requests=""
			className={cn(
				"flex min-h-0 flex-col gap-2 overflow-y-auto pb-2 text-ink-muted text-meta",
				USER_CONTENT_CLASS,
				className,
			)}
		>
			{result ? (
				<div className="flex items-center justify-between gap-2">
					<output>{t(`ui.chat.cloud_session.requests.${result}`)}</output>
					<Button
						type="button"
						variant="ghost"
						size="sm"
						aria-label={t("ui.common.actions.close")}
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
								key={JSON.stringify([card.id, card.revision, card.binding])}
								card={card}
								requests={requests}
							/>
						</div>
					) : null}
					<div className="flex flex-wrap items-center justify-between gap-2">
						<div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
							{partial && card ? (
								<p>{t("ui.chat.cloud_session.requests.partial")}</p>
							) : null}
							{note ? <p>{note}</p> : null}
							{running ? (
								<p>{t("ui.chat.cloud_session.requests.billing")}</p>
							) : null}
						</div>
						{requests.stale || partial ? (
							<Button
								variant="ghost"
								size="sm"
								type="button"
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
								{t("ui.chat.composer.stop")}
							</Button>
						) : null}
					</div>
				</>
			) : null}
		</div>
	);
}
