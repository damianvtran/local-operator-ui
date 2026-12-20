import { Button } from "@shared/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@shared/components/ui/dialog";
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
	received: "ui.teamBridge.transferDetails.incoming",
	unknown: "ui.teamBridge.transferDetails.title",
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
 * A transfer records a post, not delivery or a save. Unlike an ordinary Vault
 * item it has no Console link or status lookup. The dialog has exactly the
 * same inputs as the tooltip: display names and the message time, never a
 * transfer reference. The native trigger handles both keyboard and pointer.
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
	const viewDetails = t("ui.teamBridge.transferDetails.view_details");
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
	].filter((line): line is TooltipLine => line !== null);
	// Inherit the locale direction in both portals; isolate only the names.
	const metadata = lines.map((line) => (
		<span key={line.id} data-transfer-line={line.id}>
			{line.content}
		</span>
	));
	return (
		<div data-transfer-pills="" className="mt-0.5 flex min-w-0">
			<Dialog>
				<Tooltip
					disableHoverableContent
					align="start"
					collisionPadding={8}
					className="max-w-72 whitespace-normal wrap-anywhere px-3 py-2"
					content={
						<span aria-hidden="true" className="flex flex-col gap-1">
							<span className="font-medium">{label}</span>
							<span className="flex flex-col gap-1 text-ink-muted">
								{metadata}
							</span>
							<span>{viewDetails}</span>
						</span>
					}
				>
					<DialogTrigger asChild>
						<Button
							type="button"
							variant="tonal"
							size="sm"
							data-transfer-pill={direction}
							className="max-w-full min-w-0 cursor-pointer gap-1.5 text-start align-middle"
						>
							<Lock aria-hidden="true" className="text-accent" />
							<span className="min-w-0 truncate">{label}</span>
							<span className="sr-only">{` · ${[...lines.map((line) => line.text), viewDetails].join(" · ")}`}</span>
						</Button>
					</DialogTrigger>
				</Tooltip>
				<DialogContent className="max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-md overflow-y-auto wrap-anywhere text-start text-body-sm text-ink">
					<DialogHeader>
						<DialogTitle className="flex items-center gap-2 text-title">
							<Lock
								size={18}
								aria-hidden="true"
								className="shrink-0 text-accent"
							/>
							{t("ui.teamBridge.transferDetails.title")}
						</DialogTitle>
						<DialogDescription asChild>
							<span className="flex flex-col gap-0.5">{metadata}</span>
						</DialogDescription>
					</DialogHeader>
					<p>{t("ui.teamBridge.transferDetails.access")}</p>
					<p>{t("ui.teamBridge.transferDetails.invalidate")}</p>
				</DialogContent>
			</Dialog>
		</div>
	);
};
