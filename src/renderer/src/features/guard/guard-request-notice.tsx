import {
	openSettings,
	useSettingsDialogStore,
} from "@features/settings/settings-dialog-store";
import {
	useBrowserViewPresent,
	useBrowserViewSuppressed,
} from "@shared/browser-view-policy";
import { Button } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { useQueryClient } from "@tanstack/react-query";
import { Shield } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import {
	isGuardNoticeCurrent,
	useGuardNoticeContext,
	useGuardPrompts,
	useGuardStatus,
} from "./guard-hooks";
import { OrgText } from "./guard-org-text";
import {
	type GuardOffer,
	guardTerminalOffers,
	guardWaitingViews,
	isPendingGuardOffer,
} from "./guard-prompt-model";

/** One shell rider on the gear's approvals read. Dismissals last for this
 * window, not a route or a poll, and are never written to the consent store. */
export function GuardRequestNotice({ blocked }: { blocked: boolean }) {
	useI18nLocale();
	const prompts = useGuardPrompts({ poll: false });
	const { accountId, enabled, offers, scope } = useGuardNoticeContext(
		guardWaitingViews(prompts.data ?? []),
	);
	const settingsOpen = useSettingsDialogStore((state) => state.open);
	const overlayOpen = useBrowserViewSuppressed();
	const browserPresent = useBrowserViewPresent();
	const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());
	if (!enabled || !scope || !prompts.isSuccess) return null;
	const keyFor = (view: GuardOffer) =>
		JSON.stringify([
			accountId,
			view.tenant,
			view.approvalId === null ? view.proof : view.approvalId,
		]);
	return (
		<div aria-live="polite" aria-atomic="true">
			<PendingRequests
				key={scope}
				scope={scope}
				approvalsUpdatedAt={prompts.dataUpdatedAt}
				offers={offers}
				isDismissed={(view) => dismissed.has(keyFor(view))}
				blocked={blocked || settingsOpen || overlayOpen || browserPresent}
				onDismiss={(view) =>
					setDismissed((prior) => new Set(prior).add(keyFor(view)))
				}
			/>
		</div>
	);
}

/** The approvals cache is shared across accounts. Confirm the exact prompt
 * against this computer's current Guard state on each new identity/offer,
 * not merely the presence of a stale, previously signable approval. */
function PendingRequests({
	offers,
	isDismissed,
	blocked,
	scope,
	approvalsUpdatedAt,
	onDismiss,
}: {
	offers: GuardOffer[];
	isDismissed: (view: GuardOffer) => boolean;
	scope: string;
	approvalsUpdatedAt: number;
	blocked: boolean;
	onDismiss: (view: GuardOffer) => void;
}) {
	const client = useQueryClient();
	const status = useGuardStatus({ poll: false, refreshOnMount: true, scope });
	const lastApprovalRead = useRef(approvalsUpdatedAt);
	const section = useRef<HTMLElement>(null);
	const returnFocus = useRef<HTMLElement | null>(null);
	// A terminal choice or a plan lapse can retire a no-key offer while the
	// approvals list is still empty. Reuse the gear's successful refresh edge
	// for that local read, including after Later (the gear still counts it).
	const { isFetching, refetch } = status;
	const terminal = guardTerminalOffers(status.data);
	const reconcile =
		status.isError ||
		status.data === null ||
		status.data?.mode === "unavailable" ||
		terminal.length > 0;
	useEffect(() => {
		if (lastApprovalRead.current === approvalsUpdatedAt) return;
		lastApprovalRead.current = approvalsUpdatedAt;
		if (reconcile && !isFetching) void refetch({ cancelRefetch: false });
	}, [approvalsUpdatedAt, reconcile, isFetching, refetch]);
	const title = useId();
	const reason = useId();
	if (blocked || !status.isSuccess || !status.isFetchedAfterMount) return null;
	const view = [...offers, ...terminal].find(
		(offer) => !isDismissed(offer) && isPendingGuardOffer(offer, status.data),
	);
	if (!view) return null;
	return (
		<section
			ref={section}
			onFocus={({ currentTarget, relatedTarget }) => {
				// Moving between Review and Later must not replace the work control.
				const previous =
					relatedTarget instanceof HTMLElement ? relatedTarget : null;
				if (!currentTarget.contains(previous)) returnFocus.current = previous;
			}}
			data-testid="guard-request-notice"
			aria-labelledby={title}
			data-glass-overlay=""
			data-lo-floating=""
			className="fixed start-4 bottom-16 z-40 flex max-h-[calc(100vh-8rem)] w-[min(360px,calc(100vw-2rem))] flex-col gap-3 overflow-y-auto rounded-lg bg-elevated p-4 shadow-overlay"
		>
			<div className="flex items-start gap-3">
				<Shield
					className="mt-0.5 size-5 shrink-0 text-ink-muted"
					aria-hidden="true"
				/>
				<div className="min-w-0 space-y-1 [overflow-wrap:anywhere]">
					<h2 id={title} className="font-medium text-heading text-ink">
						<OrgText text={view.title} org={view.org} />
					</h2>
					<p id={reason} className="text-body-sm text-ink-muted">
						<OrgText text={view.reasonLine} org={view.org} />
					</p>
				</div>
			</div>
			<div className="flex flex-wrap justify-end gap-2">
				<Button
					variant="ghost"
					size="sm"
					aria-describedby={title}
					onClick={() => {
						const notice = section.current;
						if (notice?.contains(document.activeElement)) {
							returnFocus.current?.focus({ preventScroll: true });
							if (notice.contains(document.activeElement))
								document
									.querySelector<HTMLElement>(
										'[data-tour-tag="nav-item-settings"]',
									)
									?.focus({ preventScroll: true });
						}
						onDismiss(view);
					}}
				>
					{view.laterLabel}
				</Button>
				<Button
					variant="tonal"
					size="sm"
					aria-haspopup="dialog"
					aria-describedby={`${title} ${reason}`}
					onClick={() => {
						if (!isGuardNoticeCurrent(client, scope, view)) return;
						onDismiss(view);
						openSettings({
							panel: "radient",
							guardReview: {
								scope,
								tenant: view.tenant,
								approvalId: view.approvalId,
								terminalProof:
									view.approvalId === null ? view.proof : undefined,
							},
						});
					}}
				>
					{t("ui.guard.entry_review")}
				</Button>
			</div>
		</section>
	);
}
