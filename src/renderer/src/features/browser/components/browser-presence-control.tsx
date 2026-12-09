import { Button, Tooltip } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { cn } from "@shared/lib/utils";
import { Pause, Play } from "lucide-react";
import { type FC, useEffect, useRef, useState } from "react";
import {
	PRESENCE_STATUS_DWELL_MS,
	PRESENCE_STATUS_KEYS,
	type PresenceControl,
	type PresenceFold,
	type PresenceStatusKey,
	type TabPresenceView,
	presenceStatusKey,
} from "../model/presence-control";

/**
 * The address row's agent presence control: what the agent is doing on this
 * tab, and the one button that pauses or resumes it.
 *
 * WHY IT IS IN THE ADDRESS ROW AND NOT A ROW OF ITS OWN. A new row changes the
 * content rectangle, main re-bounds the native view, and the page reflows under
 * an agent that is mid-action on it. So this takes no height, is mounted in
 * EVERY state on an agent's tab (idle included) and reserves its full width:
 * every status string sits in one grid cell and both button labels in another,
 * so neither a state change nor Take over / Resume moves the address field by a
 * pixel. Its presence changes only with tab activation or a hand-over, which are
 * the person's own acts.
 *
 * NO ANIMATION, by rule: the pointer in the page is the liveness signal, and a
 * second pulsing element in the chrome would break one-per-surface. Text changes
 * in place.
 *
 * ONE BUTTON whose label swaps, so keyboard focus stays on it across Take over
 * and Resume and nothing unmounts under the pointer. `secondary` in both states:
 * "You have control" can last for hours, and a permanent accent fill in the
 * address row would be louder than the state deserves. The state is carried by
 * the words and by the status ink stepping from muted to full.
 */
export interface BrowserPresenceControlProps {
	presence: TabPresenceView;
	fold: Exclude<PresenceFold, "menu">;
	/** Resolves false when main refused; the optimistic label then reverts and
	 * the chrome's own error band says why. */
	onTakeOver: () => Promise<boolean>;
	onResume: () => Promise<boolean>;
}

const BUTTON_LABELS = [
	"ui.browser.presence.bar.take_over",
	"ui.browser.presence.bar.resume_agent",
] as const;

const USER_CONTROL: PresenceStatusKey =
	"ui.browser.presence.bar.you_have_control";

/**
 * Hold a status for `PRESENCE_STATUS_DWELL_MS` before replacing it - except
 * across Take over / Resume, which is the person's own press and must answer
 * at once.
 */
function useDwelled(next: PresenceStatusKey): PresenceStatusKey {
	const [shown, setShown] = useState(next);
	const since = useRef(Date.now());
	useEffect(() => {
		if (next === shown) return;
		const urgent = next === USER_CONTROL || shown === USER_CONTROL;
		const wait = urgent
			? 0
			: PRESENCE_STATUS_DWELL_MS - (Date.now() - since.current);
		const apply = (): void => {
			since.current = Date.now();
			setShown(next);
		};
		if (wait <= 0) {
			apply();
			return;
		}
		const timer = window.setTimeout(apply, wait);
		return () => window.clearTimeout(timer);
	}, [next, shown]);
	return shown;
}

export const BrowserPresenceControl: FC<BrowserPresenceControlProps> = ({
	presence,
	fold,
	onTakeOver,
	onResume,
}) => {
	// OPTIMISTIC: the label swaps at once. `pending` lasts only until main has
	// answered; the request resolves after the chrome state was re-read, so the
	// host's own value is what shows from then on - agreeing when it was
	// accepted, reverting when it was refused (the band then says why).
	const [pending, setPending] = useState<PresenceControl | null>(null);
	const control = pending ?? presence.control;
	const status = useDwelled(presenceStatusKey({ ...presence, control }));
	const userControl = control === "user";
	const label = userControl ? BUTTON_LABELS[1] : BUTTON_LABELS[0];
	const Icon = userControl ? Play : Pause;
	const toggle = (): void => {
		const next: PresenceControl = userControl ? "agent" : "user";
		setPending(next);
		void (userControl ? onResume() : onTakeOver()).finally(() =>
			setPending(null),
		);
	};
	return (
		<>
			{/* biome-ignore lint/a11y/useSemanticElements: a labelled group of a status and its one control inside a toolbar row; a fieldset would bring a legend and form semantics this is not. */}
			<div
				role="group"
				aria-label={t("ui.browser.presence.bar.group_label")}
				data-tour-tag="browser-presence"
				data-presence-control={control}
				data-presence-status={status}
				className="flex shrink-0 items-center gap-2"
			>
				{/* Every state's string in ONE grid cell: the slot is as wide as the
				    widest and never reflows. The live region below is what a screen
				    reader hears, so these are presentation only. */}
				<span
					className={cn(
						// `justify-items-end`: the slot is as wide as the longest status,
						// so a shorter one would otherwise sit at its far edge and read
						// as a caption of the address field. The words belong to the
						// button; the slack goes beside the field.
						"grid justify-items-end text-meta",
						userControl ? "text-ink" : "text-ink-muted",
						fold !== "full" && "sr-only",
					)}
					data-tour-tag="browser-presence-status"
				>
					{PRESENCE_STATUS_KEYS.map((key) => (
						<span
							key={key}
							aria-hidden
							className="col-start-1 row-start-1 whitespace-nowrap"
							style={{ visibility: key === status ? "visible" : "hidden" }}
						>
							{t(key)}
						</span>
					))}
				</span>
				{/* ABOVE THE ROW, NEVER BELOW IT. The native page view starts under
				    this row, stays visible while a tooltip is open (tooltips never
				    pause the view) and paints over the DOM, so a hint opening
				    downwards is covered by the page: 94% of it was (design review
				    round 1, D2). `align="end"` keeps it over the control at the
				    row's trailing edge. `tooltip-browser-view.test.mjs` pins both. */}
				<Tooltip
					side="top"
					align="end"
					/* ROOM FOR THREE LINES, IN EVERY LOCALE. `side="top"` only holds
					   while the hint FITS above the row: there are 75.2 px up there,
					   three lines are 60.2 px tall and four are 77.6 px, and a hint
					   that does not fit is flipped below the row by the tooltip's
					   collision handling - back under the page. At the shared 256 px
					   cap (`max-w-64`) the Take over hint was four lines in es, fr
					   and vi and six in ru (design review round 2, D2). The invariant
					   is HEIGHT, not width: any cap from 416 to 560 px keeps all
					   eight locales at three lines or fewer (ru needs 416), and
					   28rem (448 px) sits inside that window. The `100vw` arm keeps
					   the panel inside a window narrower than the cap. A longer hint
					   string means re-measuring, not widening by eye. */
					className="max-w-[min(28rem,calc(100vw-1rem))]"
					content={t(
						userControl
							? "ui.browser.presence.bar.resume_hint"
							: "ui.browser.presence.bar.take_over_hint",
					)}
				>
					<Button
						variant="secondary"
						size={fold === "icon" ? "icon-sm" : "sm"}
						className="rounded-full"
						onClick={toggle}
						aria-label={fold === "icon" ? t(label) : undefined}
						data-tour-tag="browser-presence-toggle"
					>
						<Icon aria-hidden />
						{fold !== "icon" && (
							// Both labels stacked like the status strings, so the button's
							// width is constant across the swap.
							<span className="grid">
								{BUTTON_LABELS.map((key) => (
									<span
										key={key}
										aria-hidden={key !== label}
										className="col-start-1 row-start-1 whitespace-nowrap"
										style={{
											visibility: key === label ? "visible" : "hidden",
										}}
									>
										{t(key)}
									</span>
								))}
							</span>
						)}
					</Button>
				</Tooltip>
			</div>
			{/* Speaks once per change of the status string, never per action. When a
			    takeover ends by itself (the person spoke to the agent again) this is
			    the only notice they get that the pause is over. */}
			<output aria-live="polite" className="sr-only">
				{t(status)}
			</output>
		</>
	);
};
