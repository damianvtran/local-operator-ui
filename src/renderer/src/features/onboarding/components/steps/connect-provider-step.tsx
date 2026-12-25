/**
 * Connect Provider Step - "Build your base of agent operations" (stage refresh, spec § 5.1)
 *
 * ## Why it is shaped like this
 *
 * The operator's three complaints about the old step, each answered here:
 *
 * 1. "It's not immediately clear which they should pick." Four identical card
 *    rows made every option look equal. Now there is ONE luminous primary
 *    (Continue with Radient) in a glass panel that says why, a quieter pair for
 *    the subscriptions people already pay for, and everything else folded away.
 * 2. "Signing in with OpenRouter, either OAuth or API key, and Kimi Code must
 *    be part of onboarding, easy to find." Below the Radient recommendation
 *    sits one Settings-style provider list (brand logo tile, plain-language
 *    account title, meta line naming both routes, and one row action) for
 *    OpenRouter, ChatGPT, Claude and Kimi Code. Only the remaining registry
 *    rows fold behind "Other ways to connect".
 * 3. "Sign in to multiple or continue, with a recommendation to still sign up
 *    with Radient in addition." Every source can be connected in turn; each
 *    becomes a connected row in its own slot, and while only subscriptions are
 *    connected the Radient panel stays first with a nudge saying what it adds.
 *
 * ## How a sign-in runs
 *
 * Pressing a row action opens the existing `ProviderDetail` for that provider
 * in a well directly beneath its own row. Radient, ChatGPT and Claude start
 * with `autoStart` (their press IS the sign-in press, as before); OpenRouter
 * and Kimi open on the method chooser WITHOUT `autoStart` so the reader sees
 * "Browser sign-in" / "Sign in with a code" beside "API key" and picks one
 * with a single press rather than having a browser window launch first. One
 * sign-in at a time: starting another closes the first well (the backend
 * supersedes the operation, `SUPERSEDED_MESSAGE`). Nothing here owns a flow;
 * the per-provider sessions in `sign-in-sessions.ts` do.
 *
 * The step never lets a user continue into nothing: the modal's footer shows
 * Continue only once the census reports a connected provider.
 */

import {
	RECOMMENDED_PROVIDER_ID,
	accountNameOf,
	addRowMeta,
	isConnectedRow,
	methodBlurb,
	rowActionLabel,
} from "@features/providers/provider-catalog";
import { ProviderDetail } from "@features/providers/provider-detail";
import { ProviderGrid } from "@features/providers/provider-grid";
import { providerLoadErrorMessage } from "@features/providers/provider-labels";
import {
	ProviderMark,
	ProviderRowHeader,
	RowList,
} from "@features/providers/provider-row";
import type { DesktopProvider } from "@shared/api/local-operator/desktop-api";
import { RadientMark } from "@shared/components/common/radient-mark";
import { Spinner } from "@shared/components/common/spinner";
import { Button } from "@shared/components/ui";
import { Disclosure } from "@shared/components/ui/disclosure";
import { t } from "@shared/i18n";
import { cn } from "@shared/lib/utils";
import { Brain, CircleCheck, LifeBuoy, Search, Sparkles } from "lucide-react";
import type { FC, ReactNode } from "react";
import { useEffect, useRef, useState } from "react";

/** The two flat-plan subscriptions in the stage's account list. */
export const SUBSCRIPTION_PROVIDER_IDS = ["openai", "anthropic"] as const;

/**
 * The provider rows the stage draws itself below Radient, in display order.
 * OpenRouter leads the list (the operator's discovery priority for users with
 * an existing OpenRouter account and credits balance); Kimi Code follows the
 * two flat-plan subscriptions. Each title and meta names what lives inside.
 */
export const STAGE_ROW_PROVIDER_IDS = [
	"openrouter",
	"openai",
	"anthropic",
	"kimi",
] as const;

/**
 * Everything the stage draws itself; the "Other ways" grid excludes these, so
 * no row appears twice and Google lands in its own group (spec § 5.1, D6).
 */
export const STAGE_PROVIDER_IDS = [
	RECOMMENDED_PROVIDER_ID,
	...STAGE_ROW_PROVIDER_IDS,
] as const;

/**
 * Rows whose well opens on the method chooser rather than auto-starting.
 * Radient, ChatGPT and Claude are single-intent sign-in buttons; OpenRouter
 * (OAuth + API key) and Kimi Code (Kimi OAuth + WeChat + API key) offer routes
 * with different billing/inputs, so choosing happens before any flow starts.
 */
export const CHOOSER_FIRST_PROVIDER_IDS = ["openrouter", "kimi"] as const;

/** Whether opening this row's well should immediately start its primary flow. */
export function stageAutoStarts(provider: DesktopProvider): boolean {
	return !(CHOOSER_FIRST_PROVIDER_IDS as readonly string[]).includes(
		provider.id,
	);
}

/** The row's product/account title ("OpenRouter", "ChatGPT", "Kimi Code"). */
export function stageRowTitle(provider: DesktopProvider): string {
	if (provider.id === "kimi") return t("ui.onboarding.signin.kimi.title");
	return accountNameOf(provider);
}

/**
 * The supporting line under the title. Names BOTH sign-in and API-key routes
 * only when the census row actually offers both (an older runtime that serves
 * OpenRouter as API-key-only gets `addRowMeta`'s "Paste an API key", never a
 * promise of an OAuth tab that is not there).
 */
export function stageRowMeta(provider: DesktopProvider): string {
	const hasSignIn = provider.auth_methods.some(
		(method) => method.kind === "browser" || method.kind === "device",
	);
	const hasKey = provider.auth_methods.some(
		(method) => method.kind === "api_key",
	);
	if (hasSignIn && hasKey) {
		if (provider.id === "openrouter")
			return t("ui.onboarding.signin.openrouter.meta");
		if (provider.id === "kimi") return t("ui.onboarding.signin.kimi.meta");
	}
	const signInMethod = provider.auth_methods.find(
		(method) => method.kind === "browser" || method.kind === "device",
	);
	if (signInMethod) return methodBlurb(signInMethod, provider);
	return addRowMeta(provider);
}

/** Whether a census row counts as connected on this step. */
export const stageConnected = (provider: DesktopProvider | undefined) =>
	provider !== undefined && isConnectedRow(provider, null);

/**
 * The connected subscription brands, for the nudge and the subtitle. A list so
 * the caller can `Intl.ListFormat` it ("ChatGPT and Claude").
 */
export function connectedSubscriptionBrands(
	providers: readonly DesktopProvider[],
): string[] {
	return SUBSCRIPTION_PROVIDER_IDS.flatMap((id) => {
		const row = providers.find((provider) => provider.id === id);
		return row && stageConnected(row) ? [accountNameOf(row)] : [];
	});
}

type ConnectProviderStepProps = {
	/** The census (`useDesktopProviders`), owned by the modal. */
	providers: readonly DesktopProvider[] | undefined;
	isLoading: boolean;
	isError: boolean;
	/** The transport/backend error when `isError` is true. */
	error?: unknown;
	/** True when the connected backend lacks the `auth` provider census capability. */
	authUnavailable?: boolean;
	onRetry: () => void;
	/** Opens Settings > Models when the backend cannot serve the onboarding auth census. */
	onOpenSettings?: () => void;
	/** A panel's own success action ("Continue") moves straight to step 2. */
	onContinue?: () => void;
	/** The locale's list joiner, for "ChatGPT and Claude". */
	listFormat: (items: string[]) => string;
};

/**
 * A source that is connected: keeps its slot in the list with its 32px brand
 * logo beside the name and the check + "Connected" receipt on the right.
 */
const ConnectedRow: FC<{
	brand: string;
	animate: boolean;
	markId?: string;
	compact?: boolean;
}> = ({ brand, animate, markId, compact = false }) => (
	<div
		className={cn(
			"flex items-center gap-3 text-body text-ink",
			compact ? "min-h-10 rounded-sm px-3 py-1.5" : "min-h-14 px-4 py-2",
			animate && "onboarding-connected",
		)}
		data-stage-connected={brand}
	>
		{markId ? <ProviderMark id={markId} brand={brand} /> : null}
		<span className="min-w-0 flex-1 truncate">{brand}</span>
		<CircleCheck
			size={18}
			className="onboarding-check shrink-0 text-accent"
			aria-hidden="true"
		/>
		<span className="text-ink-dim text-meta">
			{t("ui.onboarding.signin.connected")}
		</span>
	</div>
);

/** The well a sign-in panel opens in: sunken, no border (spec § 5.1). */
const Well: FC<{ children: ReactNode }> = ({ children }) => (
	<div
		data-settings-escape-owner=""
		className="mt-2 rounded-[10px] bg-sunken p-4"
	>
		{children}
	</div>
);

const BENEFITS = [
	{ key: "ui.onboarding.signin.radient.benefit.skills", icon: Sparkles },
	{ key: "ui.onboarding.signin.radient.benefit.search", icon: Search },
	{ key: "ui.onboarding.signin.radient.benefit.fallbacks", icon: LifeBuoy },
	{ key: "ui.onboarding.signin.radient.benefit.routing", icon: Brain },
] as const;

export const ConnectProviderStep: FC<ConnectProviderStepProps> = ({
	providers,
	isLoading,
	isError,
	error,
	authUnavailable = false,
	onRetry,
	onOpenSettings,
	onContinue,
	listFormat,
}) => {
	const rows = providers ?? [];
	const byId = (id: string) => rows.find((provider) => provider.id === id);
	const radient = byId(RECOMMENDED_PROVIDER_ID);
	const radientOn = stageConnected(radient);
	const brands = connectedSubscriptionBrands(rows);
	/** The provider whose sign-in well is open; one at a time. */
	const [active, setActive] = useState<string | null>(null);
	/** Whether that sign-in is waiting on the browser (from the panel's flow). */
	const [waiting, setWaiting] = useState(false);
	/** Controlled open state for "Other ways to connect" so local panels can switch back to Radient cleanly. */
	const [moreOpen, setMoreOpen] = useState(false);
	/** A polite sentence for the live region when a source connects. */
	const [announcement, setAnnouncement] = useState("");
	/** Ids that connected WHILE this step was showing: those rows animate in. */
	const [justConnected, setJustConnected] = useState<Set<string>>(new Set());
	const seen = useRef<Set<string> | null>(null);
	/** Top Radient card: scrolled back into view when "Use Radient instead" is clicked in a local panel. */
	const radientSectionRef = useRef<HTMLElement>(null);
	/** "Other ways to connect": scrolled to on open (see `revealMore`). */
	const moreRef = useRef<HTMLDivElement>(null);

	const connectedIds = rows
		.filter((provider) => stageConnected(provider))
		.map((provider) => provider.id)
		.join(",");
	// `connectedIds` is the census's connected set as a stable string; `rows` is
	// read for the brand only, and a new array every render would re-run this.
	// biome-ignore lint/correctness/useExhaustiveDependencies: see above.
	useEffect(() => {
		const now = new Set(connectedIds ? connectedIds.split(",") : []);
		if (seen.current === null) {
			// The first census is the starting state, not news.
			if (!isLoading) seen.current = now;
			return;
		}
		const fresh = [...now].filter((id) => !seen.current?.has(id));
		seen.current = now;
		if (fresh.length === 0) return;
		const row = rows.find((provider) => provider.id === fresh[0]);
		if (row) {
			setAnnouncement(
				t("ui.onboarding.signin.announce_connected", {
					brand: accountNameOf(row),
				}),
			);
		}
		setJustConnected((prev) => new Set([...prev, ...fresh]));
		// The sign-in that connected is done: its well closes onto the row.
		setActive((current) =>
			current && fresh.includes(current) ? null : current,
		);
	}, [connectedIds, isLoading]);

	const start = (id: string) => {
		// Never collapse an actively waiting OAuth well when the user clicks the
		// trigger button twice — Cancel lives explicitly inside the well.
		if (active === id && waiting) return;
		setWaiting(false);
		setActive((current) => (current === id ? null : id));
	};

	useEffect(() => {
		if (!active || waiting) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				setActive(null);
			}
		};
		document.addEventListener("keydown", onKeyDown);
		return () => document.removeEventListener("keydown", onKeyDown);
	}, [active, waiting]);

	const useHostedRadient = () => {
		setMoreOpen(false);
		if (radient && !radientOn) {
			setWaiting(false);
			setActive(RECOMMENDED_PROVIDER_ID);
		}
		requestAnimationFrame(() => {
			const reduced =
				typeof window.matchMedia === "function" &&
				window.matchMedia("(prefers-reduced-motion: reduce)").matches;
			radientSectionRef.current?.scrollIntoView({
				block: "start",
				behavior: reduced ? "auto" : "smooth",
			});
		});
	};

	if (authUnavailable) {
		return (
			<div className="onboarding-glass flex flex-col items-center gap-3 p-6 text-center">
				<p className="font-medium text-body text-ink">
					{t("ui.onboarding.signin.auth_unavailable.title")}
				</p>
				<p className="text-body-sm text-ink-muted">
					{t("ui.onboarding.signin.auth_unavailable.detail")}
				</p>
				{onOpenSettings ? (
					<Button variant="secondary" size="md" onClick={onOpenSettings}>
						{t("ui.onboarding.signin.auth_unavailable.open_settings")}
					</Button>
				) : null}
			</div>
		);
	}

	if (isError) {
		return (
			<div className="flex flex-col items-center gap-3 text-center">
				<p className="text-body text-ink">
					{t("ui.onboarding.signin.error.title")}
				</p>
				<p className="text-body-sm text-ink-muted">
					{error !== undefined
						? providerLoadErrorMessage(error)
						: t("ui.onboarding.signin.error.detail")}
				</p>
				<Button variant="secondary" size="md" onClick={onRetry}>
					{t("ui.onboarding.signin.error.retry")}
				</Button>
			</div>
		);
	}

	if (isLoading && !providers) {
		return (
			<output
				className="onboarding-glass flex items-center justify-center gap-3 py-8"
				aria-live="polite"
			>
				<Spinner size="sm" />
				<p className="text-body-sm text-ink-muted">
					{t("ui.onboarding.signin.loading")}
				</p>
			</output>
		);
	}

	const panelFor = (provider: DesktopProvider) => (
		<Well>
			<ProviderDetail
				provider={provider}
				context="dialog"
				autoStart={stageAutoStarts(provider)}
				onDone={onContinue}
				onChangeModel={onContinue}
				onFlowPhase={(phase, _succeeded, cause) => {
					setWaiting(phase === "starting" || phase === "active");
					// Cancel inside the panel returns the flow to idle: close the well.
					// A method-tab switch also resets the flow to idle (`chooseMethod`)
					// but the reader is still choosing inside THIS well - keep it open.
					if (phase === "idle" && cause !== "method-change") setActive(null);
				}}
			/>
		</Well>
	);

	const radientEyebrow = radientOn
		? t("ui.onboarding.signin.radient.eyebrow_signed_in")
		: brands.length > 0
			? t("ui.onboarding.signin.radient.eyebrow_in_addition")
			: t("ui.onboarding.signin.radient.eyebrow");

	const radientWaiting = active === RECOMMENDED_PROVIDER_ID && waiting;
	/*
	 * Once a subscription is connected the panel says ONE sentence about what
	 * Radient adds, instead of the benefit list (design D3, UX U3): the list plus
	 * a nudge restating it pushed "Other ways to connect" below the fold.
	 */
	const nudging = !radientOn && brands.length > 0;

	/*
	 * Opening "Other ways to connect" brings it to the top of the stage's scroll
	 * box (UX U4): it opens below the fold at 1280x720, and the only visible
	 * change was a field's top edge above the footer. `start`, not `nearest`:
	 * the grid is taller than the box, and `nearest` would not move it. After a
	 * frame so the opened panel has its height.
	 */
	const revealMore = (open: boolean) => {
		setMoreOpen(open);
		if (!open) return;
		requestAnimationFrame(() => {
			const reduced =
				typeof window.matchMedia === "function" &&
				window.matchMedia("(prefers-reduced-motion: reduce)").matches;
			moreRef.current?.scrollIntoView({
				block: "start",
				behavior: reduced ? "auto" : "smooth",
			});
		});
	};

	return (
		<div className="flex flex-col">
			<p className="sr-only" aria-live="polite">
				{announcement}
			</p>
			{radient ? (
				<section
					ref={radientSectionRef}
					className="onboarding-glass flex scroll-mt-2 flex-col p-5"
					aria-labelledby="onboarding-radient-eyebrow"
					data-stage-radient=""
				>
					<p
						id="onboarding-radient-eyebrow"
						className="font-medium text-accent text-meta"
					>
						{radientEyebrow}
					</p>
					<div className="mt-2">
						{radientOn ? (
							<ConnectedRow
								brand={accountNameOf(radient)}
								markId={radient.id}
								compact
								animate={justConnected.has(radient.id)}
							/>
						) : (
							<Button
								/*
								 * The page's one luminous primary - until a subscription is
								 * connected, when the footer's Continue becomes the primary and
								 * this steps down to `tonal` "Add Radient" (spec § 5.1).
								 */
								variant={brands.length > 0 ? "tonal" : "primary"}
								size="lg"
								className={cn(
									"w-full",
									brands.length === 0 && "onboarding-luminous",
								)}
								disabled={isLoading}
								aria-busy={isLoading || radientWaiting || undefined}
								aria-expanded={active === RECOMMENDED_PROVIDER_ID}
								onClick={() => start(RECOMMENDED_PROVIDER_ID)}
							>
								{radientWaiting ? (
									<Spinner size="sm" />
								) : (
									<RadientMark size={18} className="shrink-0" />
								)}
								{radientWaiting
									? t("ui.onboarding.signin.waiting")
									: brands.length > 0
										? t("ui.onboarding.signin.radient.action_add")
										: t("ui.onboarding.signin.radient.action")}
							</Button>
						)}
						{active === RECOMMENDED_PROVIDER_ID && !radientOn
							? panelFor(radient)
							: null}
					</div>
					{nudging ? null : (
						<ul className="mt-4 grid grid-cols-[repeat(auto-fit,minmax(12rem,1fr))] gap-x-6 gap-y-2.5">
							{BENEFITS.map(({ key, icon: Icon }) => (
								<li
									key={key}
									className="flex items-center gap-2 text-body-sm text-ink-muted"
								>
									<Icon
										size={14}
										className="shrink-0 text-accent-alt"
										aria-hidden="true"
									/>
									{t(key)}
								</li>
							))}
						</ul>
					)}
					{nudging ? (
						<p className="mt-3 text-body-sm text-ink-muted">
							{t("ui.onboarding.signin.radient.nudge", {
								brands: listFormat(brands),
							})}
						</p>
					) : null}
					{!radientOn ? (
						<p className="mt-2 text-ink-dim text-meta">
							{t("ui.onboarding.signin.radient.credit")}
						</p>
					) : null}
				</section>
			) : null}

			<div
				className="mt-6 flex items-center gap-3 text-ink-dim text-meta"
				aria-hidden="true"
			>
				<span className="h-px flex-1 bg-hairline" />
				{t("ui.onboarding.signin.divider")}
				<span className="h-px flex-1 bg-hairline" />
			</div>

			<div className="mt-3">
				<RowList>
					{STAGE_ROW_PROVIDER_IDS.map((id) => {
						const row = byId(id);
						if (!row) return null;
						if (stageConnected(row)) {
							return (
								<li key={id} data-provider-id={row.id}>
									<ConnectedRow
										brand={stageRowTitle(row)}
										markId={row.id}
										animate={justConnected.has(id)}
									/>
								</li>
							);
						}
						const open = active === id;
						const rowWaiting = open && waiting;
						const title = stageRowTitle(row);
						const actionLabel = open
							? t("ui.providers.provider_grid.close")
							: rowActionLabel(row);
						return (
							<li key={id} data-provider-id={row.id}>
								<ProviderRowHeader
									id={row.id}
									brand={title}
									identity={
										<>
											<span className="text-body text-ink">{title}</span>
											<span className="text-ink-muted text-meta">
												{stageRowMeta(row)}
											</span>
										</>
									}
								>
									<Button
										variant="secondary"
										size="sm"
										className="shrink-0"
										disabled={isLoading}
										aria-busy={isLoading || rowWaiting || undefined}
										aria-expanded={open}
										aria-label={t("ui.providers.provider_grid.row_action", {
											action: actionLabel,
											brand: title,
										})}
										onClick={() => start(id)}
									>
										{rowWaiting ? <Spinner size="sm" /> : null}
										{rowWaiting
											? t("ui.onboarding.signin.waiting")
											: actionLabel}
									</Button>
								</ProviderRowHeader>
								{open ? <div className="px-4 pb-3">{panelFor(row)}</div> : null}
							</li>
						);
					})}
				</RowList>
			</div>

			<div
				ref={moreRef}
				className="mt-6 flex scroll-mt-2 flex-col items-center"
			>
				<Disclosure
					open={moreOpen}
					onOpenChange={revealMore}
					summary={
						<span className="text-body-sm text-ink-muted">
							{t("ui.onboarding.signin.more")}
							<span className="text-ink-dim">
								{" · "}
								{t("ui.onboarding.signin.more_detail")}
							</span>
						</span>
					}
					chevron="trailing"
					className="w-full"
					summaryAlign="center"
				>
					<div className="pt-3 text-start">
						<ProviderGrid
							context="dialog"
							featuredOnly
							restOnly
							exclude={STAGE_PROVIDER_IDS}
							onDone={onContinue}
							onChangeModel={onContinue}
							onUseHosted={radient ? useHostedRadient : undefined}
						/>
					</div>
				</Disclosure>
			</div>
		</div>
	);
};
