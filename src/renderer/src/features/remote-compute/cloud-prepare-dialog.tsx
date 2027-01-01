import { cloudCanonicalSessionId } from "@shared/cloud-types";
import {
	Button,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useCanonicalSessionsStore } from "@shared/store/canonical-sessions-store";
import { useEffect, useRef, useState } from "react";
import { cloudModeLabel } from "./cloud-compute-model";
import {
	type CloudPreparation,
	type Offer,
	offerCurrent,
	prepareTarget,
	quotePreparation,
	reservePreparation,
	supportsPreparation,
} from "./cloud-prepare";

// Probe only the desktop contract. Focus, typing and choosing a machine
// must never call either mutation or request a price on the user's behalf.
export function usePrepareSupport(enabled: boolean) {
	const generation = useCanonicalSessionsStore((s) => s.cloudAccessGeneration);
	const [supported, setSupported] = useState<number>();
	useEffect(() => {
		if (!enabled) {
			setSupported(undefined);
			return;
		}
		let active = true;
		void supportsPreparation().then((ok) => {
			if (active && ok) setSupported(generation);
		});
		return () => {
			active = false;
		};
	}, [enabled, generation]);
	return enabled && supported === generation;
}

const rate = ({ quote }: Offer) =>
	t("ui.chat.cloud_prepare.rate", {
		mode: cloudModeLabel(quote.compute_mode),
		rate: quote.price_usd_per_hour,
	});

export function CloudPrepareDialog({
	draftKey,
	close,
	returnFocus,
}: { draftKey: string; close: () => void; returnFocus?: () => void }) {
	const cancel = useRef<HTMLButtonElement>(null);
	const [offer, setOffer] = useState<Offer | null>();
	const [eligible] = useState(() => !!prepareTarget(draftKey));
	const current = useCanonicalSessionsStore(
		() => !!offer && offerCurrent(offer),
	);
	useEffect(() => {
		if (!eligible) return;
		let active = true;
		void quotePreparation(draftKey).then((value) => {
			if (active) setOffer(value);
		});
		return () => {
			active = false;
		};
	}, [draftKey, eligible]);
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) close();
			}}
		>
			<DialogContent
				data-cloud-prepare-dialog=""
				showClose={false}
				className="max-h-[calc(100dvh-2rem)] max-w-[min(32rem,calc(100dvw-2rem))] gap-3 p-5"
				// Holding Enter on the menu must not cancel the dialog and then
				// fall through to an ordinary (billable) Send in the composer.
				onKeyDownCapture={(event) => {
					if (event.repeat && (event.key === "Enter" || event.key === " ")) {
						event.preventDefault();
						event.stopPropagation();
					}
				}}
				onOpenAutoFocus={(e) => {
					e.preventDefault();
					cancel.current?.focus({ preventScroll: true });
				}}
				onCloseAutoFocus={(e) => {
					if (returnFocus) {
						e.preventDefault();
						returnFocus();
					}
				}}
			>
				<section
					// biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users must be able to scroll the billing terms independently of the fixed actions.
					tabIndex={0}
					aria-label={t("ui.chat.cloud_prepare.title")}
					className="flex min-h-0 flex-col gap-3 overflow-y-auto [overflow-wrap:anywhere] focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2"
				>
					<DialogHeader className="pe-0">
						<DialogTitle>{t("ui.chat.cloud_prepare.title")}</DialogTitle>
					</DialogHeader>
					{offer && current ? (
						<DialogDescription asChild>
							<div className="flex flex-col gap-2 text-body-sm text-ink-muted [overflow-wrap:anywhere]">
								<div className="flex flex-col gap-0.5 rounded-md bg-sunken px-3 py-2">
									<strong className="font-medium text-body text-ink tabular-nums">
										{rate(offer)}
									</strong>
									<bdi className="text-ink">{offer.quote.model}</bdi>
									<span className="text-meta">
										{t("ui.chat.cloud_prepare.account", {
											account: offer.quote.account_id,
										})}
									</span>
								</div>
								<p className="text-ink">{t("ui.chat.cloud_prepare.terms")}</p>
								<p>{t("ui.chat.cloud_prepare.settlement")}</p>
								<p>{t("ui.chat.cloud_prepare.hold")}</p>
								<p>
									{t("ui.chat.cloud_prepare.idle", {
										minutes: String(offer.quote.idle_timeout_seconds / 60),
									})}
								</p>
							</div>
						</DialogDescription>
					) : (
						<DialogDescription aria-live="polite">
							{!eligible
								? t("ui.chat.cloud_prepare.requirements")
								: offer === undefined
									? t("ui.chat.cloud_session.row.checking")
									: t("ui.chat.cloud_prepare.unavailable")}
						</DialogDescription>
					)}
				</section>
				<DialogFooter className="shrink-0 flex-wrap gap-2">
					<Button type="button" variant="ghost" ref={cancel} onClick={close}>
						{t("ui.common.actions.cancel")}
					</Button>
					{offer && current ? (
						<Button
							type="button"
							variant="primary"
							data-confirm-prepare=""
							className="h-auto min-h-9 max-w-full whitespace-normal py-1.5 [overflow-wrap:anywhere]"
							onClick={() => {
								void reservePreparation(offer);
								close();
							}}
						>
							{t("ui.chat.cloud_prepare.confirm")}
						</Button>
					) : null}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

export function CloudPrepareStatus({
	paid,
	returnFocus,
}: { paid: CloudPreparation; returnFocus?: () => void }) {
	const draft = "draft" in paid ? paid.draft : null;
	const status = useCanonicalSessionsStore((s) =>
		draft
			? (s.cloudSummaries[cloudCanonicalSessionId(draft.session_id)]?.status ??
				draft.status)
			: null,
	);
	const retryEnabled = useCanonicalSessionsStore(
		() => paid.phase === "reserve_unknown" && offerCurrent(paid),
	);
	const message =
		paid.phase === "reserve_unknown" && !retryEnabled
			? t("ui.chat.cloud_prepare.lost")
			: paid.phase === "prepared"
				? status === "running"
					? t("ui.chat.cloud_prepare.ready")
					: status === "provisioning"
						? t("ui.chat.cloud_prepare.preparing")
						: t("ui.chat.cloud_prepare.stale")
				: t(`ui.chat.cloud_prepare.${paid.phase}`);
	return (
		<output
			data-cloud-prepare-status={paid.phase}
			className="flex flex-wrap items-center gap-x-3 gap-y-1 text-meta [overflow-wrap:anywhere]"
		>
			<span className="text-ink">{message}</span>
			{paid.phase !== "lost" ? (
				<span className="text-ink-muted tabular-nums">{rate(paid)}</span>
			) : null}
			{paid.phase === "reserve_unknown" && retryEnabled ? (
				<Button
					size="sm"
					variant="ghost"
					type="button"
					onClick={() => {
						void reservePreparation(paid);
						returnFocus?.();
					}}
				>
					{t("ui.common.actions.retry")}
				</Button>
			) : null}
		</output>
	);
}
