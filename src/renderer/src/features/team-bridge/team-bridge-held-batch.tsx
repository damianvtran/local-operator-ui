import { Button } from "@shared/components/ui/button";
import { formatNumber, t } from "@shared/i18n";
import { useEffect, useRef, useState } from "react";
import type { HoldBatchResult } from "./team-bridge-discard-batch";
import {
	type HoldSnapshotEntry,
	type HoldWord,
	holdReference,
} from "./team-bridge-holds-model";

export type BatchPreview = {
	phase: "confirm" | "busy" | "result";
	entries: HoldSnapshotEntry[];
	results?: HoldBatchResult[];
	/** Storybook only: which bulk word the preview belongs to (default discard). */
	word?: HoldWord;
};

/** One bulk word's shipped operation and its frozen candidate snapshot. */
export type BatchAction = {
	word: HoldWord;
	candidates: readonly HoldSnapshotEntry[];
	onDecide: (
		entries: readonly HoldSnapshotEntry[],
		onResult: (result: HoldBatchResult) => void,
	) => Promise<void>;
	/** Storybook only: production always starts idle. */
	initialPreview?: BatchPreview;
};

/**
 * The second step names a closed snapshot, not an ever-changing count. Keep
 * the receipt/hash with each row until its result settles: fetching the live
 * list inside the operation would silently spend consent on unseen arrivals.
 *
 * One dialog serves every bulk word (Approve all / Dismiss all): only one
 * confirmation or operation can be open at a time (the blocked state), and the
 * copy follows the active word so Deliver never borrows Discard wording.
 */
export function HeldMessagesBatch({
	actions,
	disabled,
	onBlockingChange,
}: {
	actions: readonly BatchAction[];
	disabled: boolean;
	onBlockingChange: (blocked: HoldWord | null) => void;
}) {
	const initialAction = actions.find((action) => action.initialPreview);
	const initialPreview = initialAction?.initialPreview;
	const [snapshot, setSnapshot] = useState<HoldSnapshotEntry[] | null>(
		initialPreview?.entries ?? null,
	);
	const [phase, setPhase] = useState<"idle" | "confirm" | "busy" | "result">(
		initialPreview?.phase ?? "idle",
	);
	const [results, setResults] = useState<HoldBatchResult[]>(
		initialPreview?.results ?? [],
	);
	const [activeWord, setActiveWord] = useState<HoldWord | null>(
		initialAction?.word ?? null,
	);
	const locked = useRef(false);
	const confirmRef = useRef<HTMLButtonElement>(null);
	const actionRefs = useRef<
		Partial<Record<HoldWord, HTMLButtonElement | null>>
	>({});
	const lastWord = useRef<HoldWord | null>(initialAction?.word ?? null);
	const previousPhase = useRef(phase);
	const statusRef = useRef<HTMLDivElement>(null);
	const [recordedIds, setRecordedIds] = useState(
		() =>
			new Set(
				(initialPreview?.results ?? [])
					.filter((result) => result.recorded)
					.map((result) => result.entry.item.message_id),
			),
	);
	// A successful record must not be offered twice while its query refresh is
	// still in flight. Refreshed list data alone is not a submission lock, and
	// a message recorded under one bulk word is excluded from the other too.
	const eligibleOf = (action: BatchAction) =>
		action.candidates.filter(
			(entry) => !recordedIds.has(entry.item.message_id),
		);
	const activeAction =
		activeWord === null
			? null
			: (actions.find((action) => action.word === activeWord) ?? null);
	const blocked = phase === "confirm" || phase === "busy";
	useEffect(() => {
		onBlockingChange(blocked ? activeWord : null);
	}, [activeWord, blocked, onBlockingChange]);
	useEffect(() => {
		if (phase === "confirm") confirmRef.current?.focus();
		if (phase === "result") statusRef.current?.focus();
		if (phase === "idle" && previousPhase.current === "confirm")
			actionRefs.current[lastWord.current ?? "discard"]?.focus();
		previousPhase.current = phase;
	}, [phase]);
	const open = (action: BatchAction, entries: readonly HoldSnapshotEntry[]) => {
		if (disabled || locked.current || entries.length === 0) return;
		lastWord.current = action.word;
		setActiveWord(action.word);
		setSnapshot([...entries]);
		setResults([]);
		setPhase("confirm");
	};
	const cancel = () => {
		setPhase("idle");
		setSnapshot(null);
	};
	const submit = async () => {
		if (
			!snapshot ||
			!activeAction ||
			disabled ||
			locked.current ||
			phase !== "confirm"
		)
			return;
		const action = activeAction;
		const confirmed = snapshot;
		locked.current = true;
		setPhase("busy");
		try {
			await action.onDecide(confirmed, (result) => {
				setResults((current) => [...current, result]);
				if (result.recorded)
					setRecordedIds(
						(current) => new Set([...current, result.entry.item.message_id]),
					);
			});
		} finally {
			locked.current = false;
			setPhase("result");
		}
	};
	const failedIds = new Set(
		results
			.filter((result) => !result.recorded)
			.map((result) => result.entry.item.message_id),
	);
	// Retry is another explicit confirmation, restricted to failed identities.
	// It may capture refreshed proofs, but never silently includes new messages.
	const retry = activeAction
		? eligibleOf(activeAction).filter((entry) =>
				failedIds.has(entry.item.message_id),
			)
		: [];
	const total = snapshot?.length ?? 0;
	const succeeded = results.filter((result) => result.recorded).length;
	const failed = total - succeeded;
	const copyWord: HoldWord = activeWord ?? "discard";
	return (
		<div
			className="flex flex-col items-start gap-2"
			onKeyDown={(event) => {
				if (event.key === "Escape" && phase === "confirm" && !locked.current) {
					event.stopPropagation();
					cancel();
				}
			}}
		>
			{phase !== "confirm" && phase !== "busy" && (
				<div className="flex flex-wrap items-center gap-2">
					{actions.map((action) => {
						const eligible = eligibleOf(action);
						return (
							<Button
								key={action.word}
								size="sm"
								variant="secondary"
								ref={(node) => {
									actionRefs.current[action.word] = node;
								}}
								disabled={disabled || eligible.length === 0}
								onClick={() => open(action, eligible)}
							>
								{t(
									action.word === "deliver"
										? "ui.teamBridge.holdsApproveBatch.action"
										: "ui.teamBridge.holdsBatch.action",
								)}
							</Button>
						);
					})}
				</div>
			)}
			{phase === "confirm" && (
				<>
					<p className="max-w-prose text-body-sm text-ink">
						{t(
							copyWord === "deliver"
								? "ui.teamBridge.holdsApproveBatch.confirm"
								: "ui.teamBridge.holdsBatch.confirm",
							{
								count: formatNumber(total),
							},
						)}
					</p>
					<ul className="flex flex-wrap gap-x-3 text-meta text-ink-muted">
						{snapshot?.map(({ item }) => (
							<li className="font-mono" key={item.message_id}>
								{holdReference(item.message_id)}
							</li>
						))}
					</ul>
					<div className="flex gap-2">
						<Button
							ref={confirmRef}
							size="sm"
							variant="secondary"
							disabled={disabled}
							onClick={() => void submit()}
						>
							{t(
								copyWord === "deliver"
									? "ui.teamBridge.holdsApproveBatch.submit"
									: "ui.teamBridge.holdsBatch.submit",
								{
									count: formatNumber(total),
								},
							)}
						</Button>
						<Button size="sm" variant="ghost" onClick={cancel}>
							{t("ui.teamBridge.holds.confirm.cancel")}
						</Button>
					</div>
				</>
			)}
			{phase === "busy" && (
				<output className="text-body-sm text-ink-muted">
					{t(
						copyWord === "deliver"
							? "ui.teamBridge.holdsApproveBatch.progress"
							: "ui.teamBridge.holdsBatch.progress",
						{
							done: formatNumber(results.length),
							total: formatNumber(total),
						},
					)}
				</output>
			)}
			{phase === "result" && (
				<div
					ref={statusRef}
					tabIndex={-1}
					aria-live="polite"
					className="flex flex-col gap-2 text-body-sm text-ink-muted"
				>
					<p>
						{t(
							copyWord === "deliver"
								? "ui.teamBridge.holdsApproveBatch.result"
								: "ui.teamBridge.holdsBatch.result",
							{
								succeeded: formatNumber(succeeded),
								failed: formatNumber(failed),
							},
						)}
					</p>
					<ul className="flex flex-col gap-1">
						{results.map((result) => (
							<li key={result.entry.item.message_id}>
								<span className="font-mono">
									{holdReference(result.entry.item.message_id)}
								</span>
								{" — "}
								{result.recorded
									? t(
											copyWord === "deliver"
												? "ui.teamBridge.holdsApproveBatch.recorded"
												: "ui.teamBridge.holdsBatch.recorded",
										)
									: result.error}
							</li>
						))}
					</ul>
					{retry.length > 0 && (
						<Button
							size="sm"
							variant="secondary"
							disabled={disabled}
							onClick={() => {
								if (activeAction) open(activeAction, retry);
							}}
						>
							{t(
								copyWord === "deliver"
									? "ui.teamBridge.holdsApproveBatch.retry"
									: "ui.teamBridge.holdsBatch.retry",
							)}
						</Button>
					)}
				</div>
			)}
		</div>
	);
}
