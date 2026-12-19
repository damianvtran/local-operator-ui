import { Tooltip } from "@shared/components/ui/tooltip";
import { formatDate, t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { Lock } from "lucide-react";
import type { FC } from "react";
import type { TransferPillDirection } from "./transfer-pill-model";

export type TeamBridgeTransferPillProps = {
	direction: TransferPillDirection;
	/** Display name of the sender, already resolved by the row (never an id). */
	senderLabel: string;
	/** Display name of the other party, or `null` when it cannot be named. */
	recipientLabel: string | null;
	/** The message's `created_at`; an unparseable value omits the time line. */
	createdAt: string;
};

const LABEL_KEY = {
	sent: "ui.teamBridge.vault.transfer.sent",
	received: "ui.teamBridge.vault.transfer.received",
	unknown: "ui.teamBridge.vault.transfer.shared",
} as const;

/**
 * The compact pill a credential transfer draws instead of an empty bubble.
 *
 * Visual language is the Vault pill's (`VaultCredentialPill`): `sunken`
 * tonal ground, accent lock, `meta` type, the same 28px row. It deliberately
 * DIFFERS in one way: it is not a button and has no trailing external-link
 * glyph. A transfer marker is a display commitment, not a capability - there
 * is no Console page for it and nothing a click could open without becoming
 * a path to the value - so the pill offers no hover step and no action.
 *
 * It is still a tab stop: every detail (who, to whom, when, the delivery
 * state) lives in the tooltip, and a reading reachable only by pointer
 * strands keyboard users (same idiom as the session-status readout). The
 * same details ride in a visually hidden span so a screen reader gets them on
 * focus without waiting for the tooltip; the tooltip copy is then hidden from
 * the accessibility tree so nothing is announced twice.
 */
export const TeamBridgeTransferPill: FC<TeamBridgeTransferPillProps> = ({
	direction,
	senderLabel,
	recipientLabel,
	createdAt,
}) => {
	const locale = useI18nLocale();
	const label = t(LABEL_KEY[direction]);
	const at = new Date(createdAt);
	const time = Number.isNaN(at.getTime())
		? null
		: formatDate(at, { dateStyle: "medium", timeStyle: "short" }, locale);
	const lines = [
		t("ui.teamBridge.vault.transfer.from", { sender: senderLabel }),
		recipientLabel
			? t("ui.teamBridge.vault.transfer.to", { recipient: recipientLabel })
			: null,
		time,
		t("ui.teamBridge.vault.transfer.delivered"),
	].filter((line): line is string => line !== null);
	return (
		<div data-transfer-pills="" className="mt-0.5 flex min-w-0">
			<Tooltip
				disableHoverableContent
				align="start"
				collisionPadding={8}
				className="max-w-72 whitespace-normal wrap-anywhere px-3 py-2"
				content={
					<span aria-hidden="true" className="flex flex-col gap-1">
						<span className="font-medium">{label}</span>
						{lines.map((line, index) => (
							<span
								/* Each line comes from a different template (From / To /
								   time / state), so the text itself is a unique key. */
								key={line}
								dir="auto"
								className={
									index === lines.length - 1 ? "text-ink" : "text-ink-muted"
								}
							>
								{line}
							</span>
						))}
					</span>
				}
			>
				<span
					/* biome-ignore lint/a11y/noNoninteractiveTabindex: a focusable readout is the honest form for a reading that can never open; its details live in the tooltip */
					tabIndex={0}
					data-transfer-pill={direction}
					className="inline-flex min-h-7 max-w-full min-w-0 cursor-default items-center gap-1.5 rounded-sm bg-sunken px-2 py-1 align-middle font-medium text-ink text-meta focus-visible:outline-offset-1"
				>
					<Lock size={14} aria-hidden="true" className="shrink-0 text-accent" />
					<span className="min-w-0 truncate">{label}</span>
					<span className="sr-only">{` · ${lines.join(" · ")}`}</span>
				</span>
			</Tooltip>
		</div>
	);
};
