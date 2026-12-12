import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
/**
 * One integration, as one line a person can act on.
 *
 * Left to right: a status dot, the name over quiet meta (how it runs, where it
 * applies, where it came from), then the status in words, the ONE action this
 * state calls for, and an overflow holding everything else. That is the shape
 * the design audit's § 4 table specifies, and the reason each part is where it
 * is:
 *
 * - The dot is never the only signal. It always sits beside the status words,
 *   so a colour-blind reader, or a theme whose warning and success are close,
 *   loses nothing.
 * - One primary action, chosen from the backend's `actions` by
 *   `primaryAction`. Every row used to draw Connect/Disconnect, Reload, Sign in
 *   and Remove whatever it needed, which is how a local command got a Sign in
 *   that could only fail (UX walk U6).
 * - Remove lives in the overflow as the one destructive item and still asks
 *   first (design D9: four danger-ink buttons on one screen).
 * - Transport and source are meta, not badges, and never the wire's own words:
 *   "Local command", "Imported from Codex CLI" rather than `stdio`, `codex`.
 */

import { compactPath } from "@features/chat/components/trace/tool-row-model";
import { PluginTile, wrapPluginAction } from "@features/plugins/plugin-tile";
import { Spinner } from "@shared/components/common/spinner";
import {
	Button,
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
	Tooltip,
} from "@shared/components/ui";
import { USER_TEXT_ALIGN } from "@shared/i18n";
import { cn } from "@shared/lib/utils";
import { MoreHorizontal } from "lucide-react";
import type { FC, KeyboardEvent, Ref } from "react";
import type { McpCatalogOperation } from "../../../../../../shared/desktop-control-contract";
import {
	type IntegrationRow as IntegrationRowData,
	type OverflowItem,
	type PrimaryAction,
	type RowMemories,
	type StatusTone,
	integrationMeta,
	integrationStatus,
	overflowItems,
	primaryAction,
} from "./integration-model";

/**
 * Dot fill per tone. `ink-dim` for Ready: present, asking for nothing. Not
 * `control` - that measured under the 3:1 graphic floor on a deep-linked
 * row's `row-selected` ground in eleven palettes (`scripts/contrast-contract.mjs`,
 * "integration status dot").
 */
const DOT_FILL: Record<StatusTone, string> = {
	success: "bg-success",
	warning: "bg-warning",
	danger: "bg-danger",
	info: "bg-info",
	neutral: "bg-ink-dim",
};

/**
 * Status words per tone. Only states that ask for attention are coloured; a
 * healthy or idle row reads in muted ink so the page's colour points at work.
 */
const STATUS_INK: Record<StatusTone, string> = {
	success: "text-ink-muted",
	warning: "text-warning",
	danger: "text-danger",
	info: "text-ink-muted",
	/*
	 * `ink-dim`, not `ink-muted`: a row asking for nothing states its state more
	 * quietly than a connected one does, so the eye lands on the rows that need
	 * something (D1). Measured 5.05:1 on `surface` in brand dark, and never
	 * below 5.02 in the fleet.
	 */
	neutral: "text-ink-dim",
};

/** A question the row asks inline before a destructive or account change. */
export type RowConfirm = { kind: "remove" | "sign_out" } | null;

export type IntegrationRowProps = {
	row: IntegrationRowData;
	operations: readonly McpCatalogOperation[];
	/** What the page remembers about each row (see `RowMemories`). */
	memories?: RowMemories;
	/** The clock, so a "worked N ago" label is testable. */
	now?: number;
	projectScopeAvailable: boolean;
	/** The row a `/mcp <name>` deep link named. A colour step, never a ring. */
	highlighted?: boolean;
	grouped?: boolean;
	sameName?: boolean;
	rowRef?: Ref<HTMLLIElement>;
	/** Focus goes here after an action on this row settles (U5, Q3). */
	primaryRef?: Ref<HTMLButtonElement>;
	/** Focus goes here after an inline confirm is dismissed with Keep. */
	overflowRef?: Ref<HTMLButtonElement>;
	/** A control on this row is in flight, so its controls are disabled. */
	pending: boolean;
	/** The last failure for THIS row, already worded, or null. */
	failure: string | null;
	confirm: RowConfirm;
	onPrimary: (action: PrimaryAction) => void;
	onOverflow: (item: OverflowItem) => void;
	onConfirm: () => void;
	onCancelConfirm: () => void;
};

export const IntegrationRow: FC<IntegrationRowProps> = ({
	row,
	operations,
	memories,
	now,
	projectScopeAvailable,
	highlighted = false,
	grouped = false,
	sameName = false,
	rowRef,
	primaryRef,
	overflowRef,
	pending,
	failure,
	confirm,
	onPrimary,
	onOverflow,
	onConfirm,
	onCancelConfirm,
}) => {
	useI18nLocale();
	const status = integrationStatus(row, operations, memories, now);
	/*
	 * On a deep-linked row, "Couldn't start" drops to `ink`: `danger` as text
	 * measured 4.23-4.47:1 on `row-selected` in six palettes, and the red dot
	 * beside the words still carries the tone.
	 */
	const statusInk =
		highlighted && status.tone === "danger"
			? "text-ink"
			: STATUS_INK[status.tone];
	const primary = primaryAction(row, operations, memories);
	const items = overflowItems(row, operations, memories);
	const meta = integrationMeta(row, projectScopeAvailable);
	// Only collapse a redundant heading on an ordinary connected row. Aliases,
	// project shadows, confirmations and credential prompts keep their name.
	const compact =
		sameName &&
		row.scope === "global" &&
		row.status === "connected" &&
		!confirm &&
		!primary;
	const metadata = (
		<p className="break-words text-ink-dim text-meta">
			{meta.map((part, index) => (
				<span key={part.text}>
					{index > 0 ? " · " : null}
					{/* The source file is the tooltip of the "Imported from" part:
								    the path is where it is fixed, and quiet until asked for.
								    `importSource` is the model's structural flag, not a match on
								    the rendered sentence: the sentence is catalogue copy. */}
					{part.importSource && row.source.path ? (
						<Tooltip content={compactPath(row.source.path)}>
							<span className="underline decoration-dotted underline-offset-2">
								{part.text}
							</span>
						</Tooltip>
					) : (
						part.text
					)}
				</span>
			))}
		</p>
	);
	const name = row.name;
	const destructiveAt = items.findIndex(
		(item) => item.kind === "remove" || item.kind === "remove_elsewhere",
	);

	return (
		<PluginTile
			tileRef={rowRef}
			data-integration={row.name}
			/* While the row asks a question, Escape dismisses it rather than
			   closing the settings dialog (`settings-escape.ts`). */
			data-settings-escape-owner={confirm ? "" : undefined}
			/*
			 * Settings search's row: the rendered text is the label (the tool's
			 * name and its one-line description), and the control is the row's
			 * primary button, found by `settings-search-jump`'s fallback because
			 * the `<li>` itself is not focusable.
			 */
			data-search-row={`integration.${row.id}`}
			data-search-control
			data-status={row.status}
			className={cn(
				grouped && "border-b-0 py-0",
				compact && "[&>[data-plugin-mark]]:invisible",
				highlighted && "rounded-md bg-row-selected",
			)}
			/*
			 * ESCAPE DISMISSES A QUESTION THIS ROW IS ASKING (U5, Q3), and it is
			 * caught HERE rather than on the confirm itself: dismissing the menu
			 * hands focus back to the row's trigger (Radix's own restore), so a key
			 * pressed while the confirm is open lands on a control OUTSIDE the
			 * confirm - measured live, where the driver's Escape left the confirm
			 * on screen with focus on "More actions for X". The row contains both,
			 * so the handler sees the key either way, and only while a question is
			 * actually open.
			 */
			onKeyDown={(event: KeyboardEvent<HTMLLIElement>) => {
				if (!confirm || event.key !== "Escape") return;
				event.stopPropagation();
				onCancelConfirm();
			}}
		>
			<div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
				<h3
					className={cn(
						USER_TEXT_ALIGN,
						"min-w-0 break-words text-ink",
						grouped ? "text-body-sm font-medium" : "text-body font-semibold",
						compact && "sr-only",
					)}
					dir="auto"
				>
					{name}
				</h3>
				<span
					className={cn(
						"flex min-w-0 items-center gap-1.5 break-words text-meta",
						statusInk,
					)}
				>
					<span className="flex size-3 shrink-0 items-center justify-center">
						{status.busy ? (
							<Spinner size="xs" />
						) : (
							<span
								aria-hidden="true"
								data-tone={status.tone}
								className={cn("size-2 rounded-full", DOT_FILL[status.tone])}
							/>
						)}
					</span>
					{status.explanation ? (
						<Tooltip content={status.explanation}>
							<span className="min-w-0">{status.label}</span>
						</Tooltip>
					) : (
						<span className="min-w-0">{status.label}</span>
					)}
				</span>
				{compact && metadata}
			</div>
			{!compact && metadata}
			<div
				className={cn(
					"mt-auto flex min-w-0 flex-wrap items-center gap-1",
					!grouped && "pt-2",
				)}
			>
				{primary ? (
					<Button
						ref={primaryRef}
						/*
						 * A ghost only for the first, unprobed Test (D1): the
						 * outlined weight belongs to the rows that are actually
						 * asking for something, or the list reads as a column of
						 * identical buttons again (audit D8).
						 */
						variant={primary.variant ?? "tonal"}
						size="sm"
						className={wrapPluginAction}
						/**
						 * The accessible name carries the ROW, because six rows all
						 * offering "Test" are six identical buttons to a screen
						 * reader or to voice control (Q3). The visible label leads
						 * the name, so "Test" still matches by voice.
						 */
						aria-label={`${primary.label} ${name}`}
						disabled={pending}
						data-integration-action={primary.kind}
						onClick={() => onPrimary(primary)}
					>
						{pending ? <Spinner size="xs" /> : null}
						{primary.label}
					</Button>
				) : null}
				<DropdownMenu>
					<DropdownMenuTrigger asChild>
						<Button
							ref={overflowRef}
							variant="ghost"
							size="icon-sm"
							aria-label={t(
								"ui.settings.integrations.integration_row.more_actions_for_name",
								{ name: String(name) },
							)}
							data-integration-menu=""
							disabled={pending}
						>
							<MoreHorizontal aria-hidden="true" />
						</Button>
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end" className="min-w-48">
						{items.map((item, index) => (
							<OverflowEntry
								key={item.kind}
								item={item}
								separated={index === destructiveAt && index > 0}
								onSelect={() => onOverflow(item)}
							/>
						))}
					</DropdownMenuContent>
				</DropdownMenu>
			</div>
			{status.detail ? (
				<p
					className={cn(
						"break-words text-body-sm",
						status.tone === "danger" ? "text-ink-muted" : "text-ink-dim",
					)}
				>
					{status.detail}
				</p>
			) : null}
			{failure ? (
				<p
					className={cn(
						"break-words text-body-sm",
						// Same rule as the status words: `danger` text is under 4.5:1 on
						// a deep-linked row's ground in six palettes.
						highlighted ? "text-ink" : "text-danger",
					)}
					role="alert"
				>
					{failure}
				</p>
			) : null}
			{confirm ? (
				<div className="flex min-w-0 flex-wrap items-center gap-2 break-words">
					<span className="text-body-sm text-ink">
						{confirm.kind === "remove"
							? t("ui.settings.integrations.integration_row.remove_name", {
									name: String(row.name),
								})
							: t("ui.settings.integrations.integration_row.sign_out_of_name", {
									name: String(row.name),
								})}
					</span>
					{/* What the press actually does (U6): "Remove" alone does not say
					    that every chat loses the server. */}
					<span className="text-body-sm text-ink-muted">
						{confirm.kind === "remove"
							? t(
									"ui.settings.integrations.integration_row.agents_in_every_chat_lose_access_to_name",
									{ name: String(row.name) },
								)
							: row.auth.kind === "oauth"
								? t(
										"ui.settings.integrations.integration_row.the_saved_sign_in_is_removed_too",
									)
								: t(
										"ui.settings.integrations.integration_row.its_saved_credential_is_removed_too",
									)}
					</span>
					<Button
						variant="danger"
						size="sm"
						onClick={onConfirm}
						data-integration-confirm={confirm.kind}
					>
						{confirm.kind === "remove"
							? t("ui.settings.integrations.integration_row.remove")
							: t("ui.settings.integrations.integration_row.sign_out")}
					</Button>
					<Button variant="ghost" size="sm" onClick={onCancelConfirm}>
						{t("ui.settings.integrations.integration_row.keep")}
					</Button>
				</div>
			) : null}
		</PluginTile>
	);
};

const OverflowEntry: FC<{
	item: OverflowItem;
	separated: boolean;
	onSelect: () => void;
}> = ({ item, separated, onSelect }) => {
	useI18nLocale();
	return (
		<>
			{separated ? <DropdownMenuSeparator /> : null}
			{item.kind === "remove_elsewhere" ? (
				<DropdownMenuItem disabled className="flex-col items-start gap-0.5">
					<span>{item.label}</span>
					{/*
					 * The hint is EXPLANATORY COPY, not a disabled control, so it does
					 * not inherit `ink-disabled` - which is exempt from a contrast
					 * floor because it marks a control as off, and measured 1.99:1 on
					 * the menu's ground (D2). `ink-dim` measures 5.25:1 there.
					 */}
					<span className="text-meta text-ink-dim">{item.hint}</span>
				</DropdownMenuItem>
			) : (
				<DropdownMenuItem
					destructive={item.kind === "remove"}
					onSelect={onSelect}
					data-integration-menu={item.kind}
				>
					{item.label}
				</DropdownMenuItem>
			)}
		</>
	);
};
