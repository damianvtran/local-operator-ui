import { Tooltip } from "@shared/components/ui/tooltip";
import { formatDate, t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { Lock } from "lucide-react";
import { type FC, Fragment, type ReactNode } from "react";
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

/** First-strong isolate / pop directional isolate (see `partyLine`). */
const FSI = "\u2068";
const PDI = "\u2069";

/** One tooltip line: `text` for the screen-reader span, `content` to draw. */
type TooltipLine = { id: string; text: string; content: ReactNode };

/**
 * A From/To line: the catalogue's sentence in the LOCALE's direction, with
 * only the interpolated name isolated in `<bdi dir="auto">`.
 *
 * WHY NOT `dir="auto"` ON THE LINE (i18n audit / design review D1, round 1).
 * `auto` resolves a whole line from its first strong character, and Urdu's
 * templates put the name first (`{sender} کی طرف سے`), so a Latin name
 * ("Aida (Ola Fagbemi)") flipped the line LTR: left-aligned against the
 * other right-aligned lines, and the Urdu phrase painted on the wrong side of
 * the name. The line inherits the panel direction (the portal sits under
 * `<html dir>`), and the name - a display name in any script - still picks
 * its own direction inside the isolate.
 *
 * HOW. Same technique as `namedApprovalRefusalParts`: format the template with
 * the literal field token, split on it, and insert the real name AFTER the
 * split, so a name containing `{sender}` or ICU syntax can never be read as a
 * template field. No bidi control characters are stored in copy.
 *
 * Under an RTL catalogue `translate()` wraps a Latin-led argument in FSI...PDI
 * (`i18n/bidi.ts`, `isolateArguments`), and the token is Latin-led, so the
 * pair around it is dropped before the split: the `<bdi>` IS that isolation
 * here, and a stray control pair would only sit around an element. `text` (the
 * screen-reader copy) is the caller's ordinary `t()` with the real name, so
 * what is spoken is exactly what it was.
 */
function partyLine(
	id: "from" | "to",
	text: string,
	template: string,
	token: string,
	name: string,
): TooltipLine {
	// split/join rather than `replaceAll`: the renderer's lib target is ES2020.
	const parts = template.split(`${FSI}${token}${PDI}`).join(token).split(token);
	return {
		id,
		text,
		content: parts.map((part, index) => (
			// biome-ignore lint/suspicious/noArrayIndexKey: the parts are positional and never reorder.
			<Fragment key={index}>
				{index > 0 ? <bdi dir="auto">{name}</bdi> : null}
				{part}
			</Fragment>
		)),
	};
}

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
	const delivered = t("ui.teamBridge.vault.transfer.delivered");
	const lines = [
		partyLine(
			"from",
			t("ui.teamBridge.vault.transfer.from", { sender: senderLabel }),
			t("ui.teamBridge.vault.transfer.from", { sender: "{sender}" }),
			"{sender}",
			senderLabel,
		),
		recipientLabel
			? partyLine(
					"to",
					t("ui.teamBridge.vault.transfer.to", { recipient: recipientLabel }),
					t("ui.teamBridge.vault.transfer.to", { recipient: "{recipient}" }),
					"{recipient}",
					recipientLabel,
				)
			: null,
		time ? { id: "time", text: time, content: time } : null,
		{ id: "state", text: delivered, content: delivered },
	].filter((line): line is TooltipLine => line !== null);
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
								key={line.id}
								/* No `dir` here: every line inherits the locale's
								   direction so they share one inline-start edge; only
								   the names are isolated (see `partyLine`). */
								data-transfer-line={line.id}
								className={
									index === lines.length - 1 ? "text-ink" : "text-ink-muted"
								}
							>
								{line.content}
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
					<span className="sr-only">{` · ${lines.map((line) => line.text).join(" · ")}`}</span>
				</span>
			</Tooltip>
		</div>
	);
};
