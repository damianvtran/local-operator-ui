import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { Bot, X } from "lucide-react";
import type { FC } from "react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { TeamBridgeDirectoryMember } from "../../../../shared/team-bridge-contract";
import { type TeamBridgeRecipient, recipientKey } from "./team-bridge-model";
import {
	TeamBridgeAvatar,
	TeamBridgeProfileCard,
} from "./team-bridge-profile-card";

/**
 * The "To:" bar at the top of a new-message draft, Slack's new-message header.
 *
 * WHY A BAR AND NOT A DIALOG (operator review, 2026-10-21). Starting a group
 * is "pick people, then say something": the bar sits where the conversation
 * header will be, the composer is already live below it, and NOTHING IS
 * CREATED UNTIL THE FIRST SEND. One recipient makes a DM (find-or-create, so
 * it lands on the existing thread when there is one); two or more make a
 * private group. Closing the draft costs nothing because no row was written.
 *
 * The picker is a filtered listbox over the organization's reachable people
 * and chiefs of staff (the caller passes them already labelled), driven from
 * the text field with arrow keys + Enter, and Backspace on an empty field
 * removes the last chip. A combobox in the ARIA sense: the field owns focus,
 * `aria-activedescendant` names the highlighted option.
 */
export const TeamBridgeComposeBar: FC<{
	recipients: readonly TeamBridgeRecipient[];
	candidates: readonly TeamBridgeRecipient[];
	onChange: (next: TeamBridgeRecipient[]) => void;
	/** Focus the field on mount (a fresh draft starts in the To: field). */
	autoFocus?: boolean;
	profileFor?: (
		recipient: TeamBridgeRecipient,
	) => TeamBridgeDirectoryMember | undefined;
}> = ({ recipients, candidates, onChange, profileFor, autoFocus = true }) => {
	useI18nLocale();
	const listId = useId();
	const field = useRef<HTMLInputElement>(null);
	const [query, setQuery] = useState("");
	const [open, setOpen] = useState(false);
	const [active, setActive] = useState(0);
	/*
	 * Keep the highlighted option visible as the arrows move it (review round 1,
	 * R1-10): the popup scrolls at 8 rows, and a highlight below the fold is a
	 * selection the reader cannot see.
	 */
	useEffect(() => {
		document
			.getElementById(`${listId}-${active}`)
			?.scrollIntoView({ block: "nearest" });
	}, [active, listId]);
	const chosen = useMemo(
		() => new Set(recipients.map(recipientKey)),
		[recipients],
	);
	const options = useMemo(() => {
		const needle = query.trim().toLocaleLowerCase();
		return candidates.filter(
			(candidate) =>
				!chosen.has(recipientKey(candidate)) &&
				(needle === "" || candidate.label.toLocaleLowerCase().includes(needle)),
		);
	}, [candidates, chosen, query]);
	const add = (recipient: TeamBridgeRecipient) => {
		onChange([...recipients, recipient]);
		setQuery("");
		setActive(0);
		field.current?.focus();
	};
	const showList = open && options.length > 0;

	return (
		<div className="relative shrink-0 px-5 pt-3 pb-2">
			<div className="flex min-h-9 flex-wrap items-center gap-1.5 rounded-lg bg-elevated px-2 py-1">
				<span className="pe-1 text-body-sm text-ink-dim">
					{t("ui.teamBridge.compose.to")}
				</span>
				{recipients.map((recipient) => {
					const member = profileFor?.(recipient);
					return (
						<span
							key={recipientKey(recipient)}
							className="flex min-h-6 items-center gap-1 rounded-md bg-accent-wash py-0.5 pe-0.5 ps-1.5 text-body-sm text-ink"
						>
							{member ? (
								<TeamBridgeProfileCard
									member={member}
									label={recipient.label}
									kind={recipient.kind}
									onMessage={() => {}}
									canMessage={false}
								>
									<button
										type="button"
										className="flex min-w-0 items-center gap-1 rounded-sm"
									>
										<TeamBridgeAvatar
											member={member}
											kind={recipient.kind}
											endpointId={
												recipient.kind === "agent"
													? recipient.endpointId
													: undefined
											}
											label={recipient.label}
											size={20}
											className="text-[10px]"
										/>
										{recipient.label}
									</button>
								</TeamBridgeProfileCard>
							) : (
								<>
									{recipient.kind === "agent" && (
										<Bot size={12} aria-hidden="true" className="text-accent" />
									)}
									{recipient.label}
								</>
							)}
							<button
								type="button"
								aria-label={t("ui.teamBridge.compose.remove", {
									name: recipient.label,
								})}
								onClick={() =>
									onChange(
										recipients.filter(
											(other) =>
												recipientKey(other) !== recipientKey(recipient),
										),
									)
								}
								className="flex size-5 items-center justify-center rounded-sm text-ink-dim hover:bg-row-hover hover:text-ink"
							>
								<X size={12} />
							</button>
						</span>
					);
				})}
				<input
					ref={field}
					// biome-ignore lint/a11y/noAutofocus: a fresh draft starts in its To: field, as Slack's new message does; the reader opened it on purpose.
					autoFocus={autoFocus}
					role="combobox"
					aria-expanded={showList}
					aria-controls={listId}
					aria-autocomplete="list"
					aria-activedescendant={
						showList
							? `${listId}-${Math.min(active, options.length - 1)}`
							: undefined
					}
					aria-label={t("ui.teamBridge.compose.label")}
					placeholder={
						recipients.length === 0
							? t("ui.teamBridge.compose.placeholder")
							: undefined
					}
					value={query}
					onFocus={() => setOpen(true)}
					onBlur={() => setOpen(false)}
					onChange={(event) => {
						setQuery(event.target.value);
						setActive(0);
						setOpen(true);
					}}
					onKeyDown={(event) => {
						if (event.key === "ArrowDown") {
							event.preventDefault();
							setOpen(true);
							// Clamped at 0 too: with no options there is nothing to land on,
							// and -1 would leave aria-activedescendant naming no element.
							setActive((index) =>
								Math.max(0, Math.min(index + 1, options.length - 1)),
							);
						} else if (event.key === "ArrowUp") {
							event.preventDefault();
							setActive((index) => Math.max(index - 1, 0));
						} else if (event.key === "Enter" && showList) {
							event.preventDefault();
							const pick = options[Math.min(active, options.length - 1)];
							if (pick) add(pick);
						} else if (event.key === "Escape") {
							setOpen(false);
						} else if (
							event.key === "Backspace" &&
							query === "" &&
							recipients.length > 0
						) {
							onChange(recipients.slice(0, -1));
						}
					}}
					className="min-h-7 min-w-32 flex-1 bg-transparent py-0.5 text-body-sm text-ink outline-none placeholder:text-ink-dim"
				/>
			</div>
			{showList && (
				<div
					id={listId}
					tabIndex={-1}
					// biome-ignore lint/a11y/useSemanticElements: an ARIA combobox popup (input + aria-activedescendant + arrows/Enter); a native <select> cannot hold the person/agent glyph rows or stay open under a typing field. Same shape as `mini-view/mini-sheet.tsx`.
					role="listbox"
					aria-label={t("ui.teamBridge.compose.label")}
					// A floating list, so the one floating shadow (branding § 2), not `shadow-lg`.
					data-lo-floating=""
					className="absolute top-full right-5 left-5 z-20 mt-1 max-h-64 overflow-y-auto rounded-lg bg-elevated p-1 shadow-overlay"
				>
					{options.map((option, index) => {
						const member = profileFor?.(option);
						return (
							<button
								key={recipientKey(option)}
								id={`${listId}-${index}`}
								type="button"
								tabIndex={-1}
								// biome-ignore lint/a11y/useSemanticElements: the option of the combobox popup above; `<option>` cannot carry the glyph and label row.
								role="option"
								aria-selected={index === active}
								// mousedown default prevented: the field keeps focus (so its
								// blur does not close the list before the click lands).
								onMouseDown={(event) => event.preventDefault()}
								onClick={() => add(option)}
								onMouseEnter={() => setActive(index)}
								className={cn(
									"flex min-h-[30px] w-full cursor-default items-center gap-2 rounded-md px-2 py-1 text-start text-body-sm",
									index === active ? "bg-row-hover text-ink" : "text-ink-muted",
								)}
							>
								{member ? (
									<TeamBridgeAvatar
										member={member}
										kind={option.kind}
										endpointId={
											option.kind === "agent" ? option.endpointId : undefined
										}
										label={option.label}
										size={20}
										className="text-[10px]"
									/>
								) : (
									<span
										aria-hidden="true"
										className={cn(
											"flex size-5 shrink-0 items-center justify-center overflow-hidden rounded-full text-[10px] font-semibold",
											/* Borderless and round, on the identity wash every Team
									   Bridge plate wears (visual refresh D4, C2), >= ΔE00 3.0
									   off a `row-hover` option (design round 1, D1). */
											"bg-accent-alt-wash",
											option.kind === "agent"
												? "text-accent"
												: "text-accent-alt",
										)}
									>
										{option.kind === "agent" ? (
											<Bot size={12} />
										) : (
											option.label.trim().charAt(0).toUpperCase() || "?"
										)}
									</span>
								)}
								<span className="min-w-0 flex-1 truncate">{option.label}</span>
							</button>
						);
					})}
				</div>
			)}
		</div>
	);
};
