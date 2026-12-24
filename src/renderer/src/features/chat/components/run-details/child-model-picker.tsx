/**
 * The child composer's model and effort pickers (`docs/SUBAGENT_COMPOSER.md`
 * § 5): the strip's `/model` and `/effort` chips, answered for ONE subagent.
 *
 * WHY NOT THE PARENT'S PICKERS. `ModelPicker`/`EffortPicker`
 * (`pickers/destination-pickers.tsx`) are built on the parent's
 * `CanonicalSessionHandle` and the `sessions.command` dispatch: they paint a
 * pending model on the parent's band, wait for the parent's frame to name it,
 * and resend on a busy owner. A child has none of that — its switch is one
 * `subagents.set_model` call acknowledged with the model in force, and the
 * strip re-reads `subagents.status` — so routing the parent's dialog at a child
 * would mean teaching it a second backend, a second confirmation path and a
 * second place to paint. This card is the smaller honest thing: the SAME
 * catalogue the parent's picker lists (`models.catalogue`, usable scope, the
 * shared query key), the child's own effort rungs (`child_status.effort_choices`,
 * § 3.5), one pick, one ack.
 *
 * THE SHAPE IS THE PANE'S OWN CARD (`job-cancel-popover.tsx`): a placed portal
 * anchored at the chip that opened it, non-modal, Escape and an outside press
 * close it, the write's in-flight window blocks both, and a refusal lands IN the
 * card rather than as a toast somewhere else. It wears the floating-panel
 * treatment (`bg-elevated`, one `shadow-overlay`, no border) per `branding.md`.
 */
import { desktopResult } from "@shared/api/local-operator/desktop-api";
import { desktopKeys } from "@shared/api/local-operator/desktop-hooks";
import { Button, Input } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { useQuery } from "@tanstack/react-query";
import { Check } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { DesktopModelCatalogue } from "../../../../../../shared/desktop-control-contract";
import type { DesktopChildStatus } from "../../../../../../shared/desktop-session-contract";
import { effortDisplay } from "../../session-status/session-model";
import {
	CARD_WIDTH,
	cardPlacement,
	pressTargetTakesFocus,
} from "./cancel-card-placement";
import type { ChildModelPick } from "./use-child-composer";

export type ChildModelPickerProps = {
	kind: "model" | "effort";
	anchor: HTMLElement | null;
	status: DesktopChildStatus | null;
	/**
	 * A pick stashed for the next RESUME and not yet in force (`pendingPick`,
	 * M3). While one is held it is the row the card marks current: the card
	 * answers "what will the next send ask for", which on a settled child is the
	 * stash, not the model the child last ran on.
	 */
	pending?: { model: ChildModelPick | null; effort: string | null };
	busy: boolean;
	onPick: (pick: ChildModelPick) => Promise<string | null>;
	onClose: () => void;
};

/** How many catalogue rows the card lists before the filter has to narrow it. */
const MODEL_ROWS_CAP = 40;

/**
 * The rows the model list offers: the usable catalogue, narrowed by a
 * case-insensitive match over the label and the selector, capped so the card
 * stays a card (the filter is the way to the rest).
 */
export function childModelRows(
	catalogue: DesktopModelCatalogue | undefined,
	filter: string,
): DesktopModelCatalogue["models"] {
	const rows = catalogue?.models ?? [];
	const needle = filter.trim().toLowerCase();
	const matched = needle
		? rows.filter(
				(row) =>
					row.label.toLowerCase().includes(needle) ||
					row.selector.toLowerCase().includes(needle),
			)
		: rows;
	return matched.slice(0, MODEL_ROWS_CAP);
}

export const ChildModelPicker = ({
	kind,
	anchor,
	status,
	pending,
	busy,
	onPick,
	onClose,
}: ChildModelPickerProps) => {
	useI18nLocale();
	const cardRef = useRef<HTMLDialogElement | null>(null);
	const filterRef = useRef<HTMLInputElement | null>(null);
	const [filter, setFilter] = useState("");
	const [refusal, setRefusal] = useState<string | null>(null);
	/*
	 * The SAME document the parent's picker opens on (its first, registry read:
	 * `live: false`, `usable`), under the same key, so a child's card lists what
	 * the parent's dialog lists and pays no second listing.
	 */
	const catalogue = useQuery({
		queryKey: [...desktopKeys.catalogue, false, "usable"],
		queryFn: () =>
			desktopResult<DesktopModelCatalogue>({
				op: "models.catalogue",
				live: false,
				scope: "usable",
			}),
		enabled: kind === "model",
		staleTime: 60_000,
	});
	const rows = useMemo(
		() => childModelRows(catalogue.data, filter),
		[catalogue.data, filter],
	);
	const pendingModel = pending?.model;
	/*
	 * The card marks the child's SELECTION — what `/model` changes — like the
	 * parent's pickers read `selected_model`: the effective `model` may be a
	 * fallback that is answering, not the child's own pick. An older backend
	 * sends no `selected_model`, where `model` was the only spec.
	 */
	const selected = status?.selected_model ?? status?.model;
	const currentSelector =
		pendingModel?.kind === "model"
			? `${pendingModel.provider}/${pendingModel.modelId}`
			: selected?.provider && selected.model_id
				? `${selected.provider}/${selected.model_id}`
				: null;
	const rungs = (status?.effort_choices ?? []).filter(
		(rung): rung is string => typeof rung === "string" && rung !== "",
	);
	const currentEffort = pending?.effort ?? status?.effort ?? null;

	useEffect(() => {
		filterRef.current?.focus();
	}, []);

	/* The pane card's dismissal semantics, verbatim (`job-cancel-popover.tsx`). */
	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			if (busy) {
				event.preventDefault();
				return;
			}
			event.preventDefault();
			event.stopPropagation();
			onClose();
		};
		const onPointerDown = (event: PointerEvent) => {
			if (busy) return;
			const target = event.target;
			if (target instanceof Node && cardRef.current?.contains(target)) return;
			if (!pressTargetTakesFocus(target)) event.preventDefault();
			onClose();
		};
		window.addEventListener("keydown", onKeyDown, true);
		window.addEventListener("pointerdown", onPointerDown, true);
		return () => {
			window.removeEventListener("keydown", onKeyDown, true);
			window.removeEventListener("pointerdown", onPointerDown, true);
		};
	}, [busy, onClose]);

	const pick = async (choice: ChildModelPick) => {
		setRefusal(null);
		const answer = await onPick(choice);
		if (answer === null) onClose();
		else setRefusal(answer);
	};

	if (anchor === null) return null;
	/*
	 * START-ALIGNED to the chip (D3): the strip's model/effort chips sit at the
	 * composer's left edge, inside the pane, so a card growing rightward from
	 * them stays in the pane (the 320 px floor leaves room for the 288 px card);
	 * the cancel cards' end alignment put this one 101 px over the parent's
	 * transcript across the pane seam.
	 */
	const placement = cardPlacement(
		anchor.getBoundingClientRect(),
		{ width: window.innerWidth, height: window.innerHeight },
		{ align: "start" },
	);
	const title =
		kind === "model"
			? t("ui.chat.run_details.composer.model_title")
			: t("ui.chat.run_details.composer.effort_title");
	return createPortal(
		<dialog
			open={true}
			data-child-model-picker={kind}
			aria-label={title}
			ref={cardRef}
			style={{
				position: "fixed",
				left: placement.left,
				top: placement.top,
				bottom: placement.bottom,
				width: CARD_WIDTH,
			}}
			/* The floating layer's marker: an anchored card, not a modal over a scrim, so
			   on glass it takes the floating layer's fill and the dim-ink rebind
			   (`html[data-glass] [data-glass-overlay]`, index.css) rather than painting
			   an opaque `bg-elevated` plate over the translucent column — the class
			   `glass-overlay.test.mjs` O-7 scans for. */
			data-glass-overlay=""
			data-lo-floating=""
			className={cn(
				"z-50 flex max-h-96 max-w-[calc(100vw-2rem)] flex-col gap-2 rounded-md bg-elevated p-3",
				"text-body-sm text-ink shadow-overlay",
			)}
		>
			<p className={cn("text-ink")}>{title}</p>
			{kind === "model" && (
				<Input
					ref={filterRef}
					value={filter}
					onChange={(event) => setFilter(event.target.value)}
					placeholder={t("ui.chat.pickers.picker_host.search")}
					aria-label={t("ui.chat.pickers.picker_host.search")}
					disabled={busy}
				/>
			)}
			<ul
				className={cn("flex min-h-0 flex-1 flex-col overflow-auto")}
				aria-busy={kind === "model" && catalogue.isLoading ? true : undefined}
			>
				{kind === "model"
					? rows.map((row) => {
							const current = row.selector === currentSelector;
							return (
								<li key={row.selector}>
									<button
										type="button"
										disabled={busy}
										aria-current={current ? "true" : undefined}
										data-child-model-row={row.selector}
										onClick={() =>
											void pick({
												kind: "model",
												provider: row.provider,
												modelId: row.model_id,
											})
										}
										className={cn(
											"flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-start hover:bg-control-hover",
											current ? "text-ink" : "text-ink-muted hover:text-ink",
										)}
									>
										<span className={cn("min-w-0 flex-1 truncate")}>
											{row.label}
										</span>
										<span
											className={cn("shrink-0 truncate text-meta text-ink-dim")}
											title={row.selector}
										>
											{row.provider}
										</span>
										{current && (
											<Check
												size={14}
												aria-hidden="true"
												className="shrink-0"
											/>
										)}
									</button>
								</li>
							);
						})
					: rungs.map((rung) => {
							const current = rung === currentEffort;
							return (
								<li key={rung}>
									<button
										type="button"
										disabled={busy}
										aria-current={current ? "true" : undefined}
										data-child-effort-row={rung}
										onClick={() => void pick({ kind: "effort", effort: rung })}
										className={cn(
											"flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-start hover:bg-control-hover",
											current ? "text-ink" : "text-ink-muted hover:text-ink",
										)}
									>
										<span className={cn("min-w-0 flex-1 truncate")}>
											{effortDisplay(rung)}
										</span>
										{current && (
											<Check
												size={14}
												aria-hidden="true"
												className="shrink-0"
											/>
										)}
									</button>
								</li>
							);
						})}
				{kind === "effort" && rungs.length === 0 && (
					<li className={cn("px-2 py-1.5 text-ink-muted")}>
						{t("ui.chat.run_details.composer.effort_none")}
					</li>
				)}
				{kind === "model" && !catalogue.isLoading && rows.length === 0 && (
					<li className={cn("px-2 py-1.5 text-ink-muted")}>
						{t("ui.chat.run_details.composer.model_none")}
					</li>
				)}
			</ul>
			{refusal !== null && (
				<output
					data-child-model-refusal=""
					className={cn("block text-danger text-meta")}
				>
					{refusal}
				</output>
			)}
			<div className={cn("flex items-center justify-end gap-2")}>
				<Button
					variant="tonal"
					size="sm"
					disabled={busy}
					onClick={() => onClose()}
				>
					{t("ui.chat.pickers.picker_host.close")}
				</Button>
			</div>
		</dialog>,
		document.body,
	);
};
