/**
 * Inline status & recovery card rendered inside Aida's empty conversation while
 * her first-run LLM introduction is waking, thinking, paused, held in another
 * window, failed, or stalled.
 *
 * Replaces the collapsed empty transcript + generic starter chips so the user
 * immediately understands what Aida is doing, awaits her LLM-generated message
 * (never hardcoded greeting prose), and has direct recovery CTAs if wake stalls
 * or fails.
 */

import type { WorkingActivity } from "@features/chat/canonical/working-line-model";
import { IntentShimmer } from "@features/chat/components/trace/intent-shimmer";
import { WorkingLine } from "@features/chat/components/trace/working-line";
import { Button } from "@shared/components/ui/button";
import { t } from "@shared/i18n";
import { localizeAidaDefaultName } from "@shared/i18n/aida-name";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import {
	AlertCircle,
	AppWindow,
	PauseCircle,
	RefreshCw,
	SlidersHorizontal,
} from "lucide-react";
import type { FC } from "react";
import type { AidaEmptyRoomPhase } from "./aida-control";

export type AidaWakeWorkingLine = {
	activity: WorkingActivity;
	phase: string;
	startedAt?: number;
	clock?: boolean;
};

export type AidaWakeStatusProps = {
	phase: Exclude<AidaEmptyRoomPhase, "none">;
	name: string;
	errorDetail?: string | null;
	footWorking?: AidaWakeWorkingLine | null;
	busyAction?: "resume" | "wake" | "check" | null;
	actionError?: string | null;
	onResume?: () => void;
	onWake?: () => void;
	onCheckAgain?: () => void;
	onOpenProviders?: () => void;
	className?: string;
};

export const AidaWakeStatus: FC<AidaWakeStatusProps> = ({
	phase,
	name,
	errorDetail,
	footWorking,
	busyAction = null,
	actionError = null,
	onResume,
	onWake,
	onCheckAgain,
	onOpenProviders,
	className,
}) => {
	const locale = useI18nLocale();
	// Display-only native-script default Aida name; custom names stay verbatim.
	const displayName = localizeAidaDefaultName(name, locale);

	const isAlert = phase === "failed" || phase === "stalled";
	const hasWorkingLine = phase === "thinking" && Boolean(footWorking);
	const busy = busyAction !== null;

	return (
		<div
			data-aida-wake-status={phase}
			data-glass-panel="subtle"
			role={hasWorkingLine ? undefined : isAlert ? "alert" : "status"}
			aria-live={hasWorkingLine || isAlert ? undefined : "polite"}
			className={cn(
				"mx-auto my-auto flex w-full max-w-xl flex-col gap-3 rounded-xl border bg-surface px-5 py-4 text-start",
				phase === "failed"
					? "border-danger-border"
					: phase === "stalled"
						? "border-warning-border"
						: "border-hairline",
				className,
			)}
		>
			{(phase === "waking" || phase === "thinking") && (
				<>
					{phase === "thinking" && footWorking ? (
						<>
							<p className={cn("text-body-sm font-medium text-ink")}>
								{t("ui.chat.canonical.aida_wake.thinking_title", {
									name: displayName,
								})}
							</p>
							<WorkingLine
								activity={footWorking.activity}
								phase={footWorking.phase}
								startedAt={footWorking.startedAt}
								clock={footWorking.clock}
								enter={false}
								className="mx-0 w-full px-0"
							/>
						</>
					) : (
						<IntentShimmer
							text={
								phase === "thinking"
									? t("ui.chat.canonical.aida_wake.thinking_title", {
											name: displayName,
										})
									: t("ui.chat.canonical.aida_wake.waking_title", {
											name: displayName,
										})
							}
							active
							immediate
							className={cn("text-body-sm font-medium text-ink")}
						/>
					)}
					<p className={cn("text-body-sm text-ink-muted leading-relaxed")}>
						{t("ui.chat.canonical.aida_wake.waking_detail")}
					</p>
				</>
			)}

			{phase === "paused" && (
				<>
					<div className={cn("flex items-start gap-2.5")}>
						<PauseCircle
							aria-hidden="true"
							className={cn("mt-0.5 size-4 shrink-0 text-ink-muted")}
						/>
						<div className={cn("flex flex-col gap-1")}>
							<p className={cn("text-body-sm font-medium text-ink")}>
								{t("ui.chat.canonical.aida_wake.paused_title", {
									name: displayName,
								})}
							</p>
							<p className={cn("text-body-sm text-ink-muted leading-relaxed")}>
								{t("ui.chat.canonical.aida_wake.paused_detail")}
							</p>
						</div>
					</div>
					{actionError ? (
						<p className={cn("text-meta text-danger")} role="alert">
							{actionError}
						</p>
					) : null}
					<div className={cn("flex flex-wrap items-center gap-2")}>
						<Button
							type="button"
							size="sm"
							variant="primary"
							disabled={busy || !onResume}
							onClick={onResume}
							data-aida-wake-action="resume"
						>
							{busyAction === "resume"
								? t("ui.chat.canonical.aida_wake.resuming", {
										name: displayName,
									})
								: t("ui.chat.canonical.aida_wake.resume_action", {
										name: displayName,
									})}
						</Button>
					</div>
				</>
			)}

			{phase === "held" && (
				<>
					<div className={cn("flex items-start gap-2.5")}>
						<AppWindow
							aria-hidden="true"
							className={cn("mt-0.5 size-4 shrink-0 text-ink-muted")}
						/>
						<div className={cn("flex flex-col gap-1")}>
							<p className={cn("text-body-sm font-medium text-ink")}>
								{t("ui.chat.canonical.aida_wake.held_title", {
									name: displayName,
								})}
							</p>
							<p className={cn("text-body-sm text-ink-muted leading-relaxed")}>
								{t("ui.chat.canonical.aida_wake.held_detail")}
							</p>
						</div>
					</div>
					{actionError ? (
						<p className={cn("text-meta text-danger")} role="alert">
							{actionError}
						</p>
					) : null}
					<div className={cn("flex flex-wrap items-center gap-2")}>
						<Button
							type="button"
							size="sm"
							variant="primary"
							disabled={busy || !onWake}
							onClick={onWake}
							data-aida-wake-action="wake-here"
						>
							{busyAction === "wake"
								? t("ui.chat.canonical.aida_wake.retrying", {
										name: displayName,
									})
								: t("ui.chat.canonical.aida_wake.wake_here")}
						</Button>
						<Button
							type="button"
							size="sm"
							variant="outline"
							disabled={busy || !onCheckAgain}
							onClick={onCheckAgain}
							data-aida-wake-action="check-again"
						>
							<RefreshCw
								aria-hidden="true"
								className={cn(
									"size-3.5",
									busyAction === "check" && "animate-spin",
								)}
							/>
							{t("ui.chat.canonical.aida_wake.check_again")}
						</Button>
					</div>
				</>
			)}

			{(phase === "failed" || phase === "stalled") && (
				<>
					<div className={cn("flex items-start gap-2.5")}>
						<AlertCircle
							aria-hidden="true"
							className={cn(
								"mt-0.5 size-4 shrink-0",
								phase === "failed" ? "text-danger" : "text-warning",
							)}
						/>
						<div className={cn("flex flex-col gap-1")}>
							<p className={cn("text-body-sm font-medium text-ink")}>
								{phase === "failed"
									? t("ui.chat.canonical.aida_wake.failed_title", {
											name: displayName,
										})
									: t("ui.chat.canonical.aida_wake.stalled_title", {
											name: displayName,
										})}
							</p>
							{phase === "failed" && errorDetail ? (
								<p className={cn("text-meta text-danger break-words")}>
									{errorDetail}
								</p>
							) : null}
							<p className={cn("text-body-sm text-ink-muted leading-relaxed")}>
								{phase === "failed"
									? t("ui.chat.canonical.aida_wake.failed_hint")
									: t("ui.chat.canonical.aida_wake.stalled_detail")}
							</p>
						</div>
					</div>
					{actionError ? (
						<p className={cn("text-meta text-danger")} role="alert">
							{actionError}
						</p>
					) : null}
					<div className={cn("flex flex-wrap items-center gap-2")}>
						<Button
							type="button"
							size="sm"
							variant="primary"
							disabled={busy || !onWake}
							onClick={onWake}
							data-aida-wake-action="retry"
						>
							<RefreshCw
								aria-hidden="true"
								className={cn(
									"size-3.5",
									busyAction === "wake" && "animate-spin",
								)}
							/>
							{busyAction === "wake"
								? t("ui.chat.canonical.aida_wake.retrying", {
										name: displayName,
									})
								: t("ui.chat.canonical.aida_wake.retry_action", {
										name: displayName,
									})}
						</Button>
						{onOpenProviders ? (
							<Button
								type="button"
								size="sm"
								variant="outline"
								onClick={onOpenProviders}
								data-aida-wake-action="provider-settings"
							>
								<SlidersHorizontal
									aria-hidden="true"
									className={cn("size-3.5")}
								/>
								{t("ui.chat.canonical.aida_wake.provider_settings")}
							</Button>
						) : null}
					</div>
				</>
			)}
		</div>
	);
};
