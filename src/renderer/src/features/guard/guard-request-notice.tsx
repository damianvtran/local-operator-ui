import {
	openSettings,
	useSettingsDialogStore,
} from "@features/settings/settings-dialog-store";
import {
	useBrowserViewPresent,
	useBrowserViewSuppressed,
} from "@shared/browser-view-policy";
import { Button } from "@shared/components/ui";
import { useObservedRadientAuthority } from "@shared/hooks/radient-account-authority";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { Shield } from "lucide-react";
import { useId, useState } from "react";
import { guardCardExpired } from "../../../../shared/guard-consent";
import {
	useGuardCardPlane,
	useGuardPrompts,
	useGuardRoutes,
	useGuardStatus,
} from "./guard-hooks";
import { OrgText } from "./guard-org-text";
import {
	type GuardPromptView,
	guardWaitingViews,
	isPendingGuardOffer,
} from "./guard-prompt-model";

/** One shell rider on the gear's approvals read. Dismissals last for this
 * window, not a route or a poll, and are never written to the consent store. */
export function GuardRequestNotice({ blocked }: { blocked: boolean }) {
	useI18nLocale();
	const { accountId, token } = useObservedRadientAuthority();
	const cardPlane = useGuardCardPlane();
	const guardRoutes = useGuardRoutes();
	const prompts = useGuardPrompts({ poll: false });
	const settingsOpen = useSettingsDialogStore((state) => state.open);
	const overlayOpen = useBrowserViewSuppressed();
	const browserPresent = useBrowserViewPresent();
	const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());
	if (!accountId || !cardPlane || !guardRoutes || !prompts.isSuccess)
		return null;

	// Only the host's local, currently signable stats requests. Separate v2
	// processing choices already have their own disclosures inside Settings.
	const offers = guardWaitingViews(prompts.data).filter(
		(view) =>
			!view.optional &&
			view.shareRequest &&
			!guardCardExpired(view.expiresAt, Date.now()),
	);
	if (!offers.length) return null;
	const keyFor = (view: GuardPromptView) =>
		JSON.stringify([accountId, view.tenant, view.approvalId]);
	return (
		<div aria-live="polite" aria-atomic="true">
			<PendingRequests
				key={JSON.stringify([token, offers.map(keyFor)])}
				offers={offers.filter((view) => !dismissed.has(keyFor(view)))}
				blocked={blocked || settingsOpen || overlayOpen || browserPresent}
				authority={token}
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
	blocked,
	authority,
	onDismiss,
}: {
	offers: GuardPromptView[];
	authority: string;
	blocked: boolean;
	onDismiss: (view: GuardPromptView) => void;
}) {
	const status = useGuardStatus({ poll: false, refreshOnMount: true });
	const title = useId();
	const reason = useId();
	if (blocked || !status.isSuccess || !status.isFetchedAfterMount) return null;
	const view = offers.find((offer) => isPendingGuardOffer(offer, status.data));
	if (!view) return null;
	return (
		<section
			data-testid="guard-request-notice"
			aria-labelledby={title}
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
					onClick={() => onDismiss(view)}
				>
					{view.laterLabel}
				</Button>
				<Button
					variant="tonal"
					size="sm"
					aria-haspopup="dialog"
					aria-describedby={`${title} ${reason}`}
					onClick={() => {
						onDismiss(view);
						openSettings({
							panel: "radient",
							guardReview: {
								authority,
								tenant: view.tenant,
								approvalId: view.approvalId,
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
