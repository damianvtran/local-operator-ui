/**
 * Settings > Model providers, and the connect list onboarding and the connect
 * dialog show: the registry census as two blocks rather than 18 cards.
 *
 * ## Why a list and not a grid
 *
 * The grid gave every provider the same card and the same "Needs sign-in"
 * chip, kept a connected provider in registry position (Radient "Signed in"
 * was card 15 of 18, below the fold), and mixed local runtimes into the cloud
 * accounts (design D3, UX U4). The page now answers the question a reader
 * comes with first -- what is connected, and which is the default -- in a
 * "Connected" block, and groups the rest by WHERE model access comes from:
 * a subscription, an API key, or this computer (design § 2, after Zed's
 * grouping). Every row has exactly one action, named for what it does.
 *
 * Selecting a row expands its sign-in panel INLINE beneath it (design § 2,
 * P1), one at a time, so the reader never loses the list or their place in it.
 *
 * ## What stays from the grid
 *
 * The recommendation rule (`recommendedProvider`, `visibleProviders`,
 * `showsRecommendedCue`) and its tests are unchanged: the recommended row still
 * leads while nothing is connected and drops its cue once it is. The search
 * field stays with the list, always rendered (see the rationale that used to
 * head this file: a short registry hiding the one control a scanning reader
 * wants is the worse failure).
 */

import { aidaStatusKey } from "@features/aida/use-aida-target";
import { resolveModelProviderLogin } from "@features/chat/canonical/inline-provider-login-census";
import {
	type ModelProviderLoginIntent,
	consumeCurrentProviderLoginIntent,
} from "@features/chat/canonical/inline-provider-login-intent";
import { ConfigApi } from "@shared/api/local-operator/config-api";
import type { DesktopProvider } from "@shared/api/local-operator/desktop-api";
import { desktopResult } from "@shared/api/local-operator/desktop-api";
import { useDesktopProviders } from "@shared/api/local-operator/desktop-hooks";
import { desktopKeys } from "@shared/api/local-operator/desktop-hooks";
import { Spinner } from "@shared/components/common/spinner";
import {
	Alert,
	Button,
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
	Input,
} from "@shared/components/ui";
import { Disclosure } from "@shared/components/ui/disclosure";
/*
 * The verdict is read through the composer callout's own module rather than a
 * query of this feature's: the chip and the callout share one cache entry for
 * `GET /v1/auth/status`, so they cannot disagree about one verdict at one
 * instant (see `useRadientAuthStatus`).
 */
import { useRadientLoginVerdict } from "@shared/hooks/use-radient-session-issue";
/*
 * The MODULE, not the `@shared/hooks` barrel: the barrel carries
 * `use-connectivity-status`, which reads the renderer's config at import time and
 * therefore throws in any Node bundle that does not define `import.meta.env` --
 * `scripts/backend-error-surfaces.test.mjs` bundles this grid and says so in its own
 * docblock. Importing the leaf keeps this feature out of that graph.
 */
import { useRadientUserQuery } from "@shared/hooks/use-radient-user-query";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { showErrorToast } from "@shared/utils/toast-manager";
import { useQueryClient } from "@tanstack/react-query";
import { MoreHorizontal, Search, X } from "lucide-react";
import type { FC, ReactNode } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { voiceKeys } from "../voice/use-voice-status";
import {
	FEATURED_PROVIDER_IDS,
	GROUP_HEADINGS,
	PROVIDER_DIALOG_GROUP_ORDER,
	PROVIDER_PAGE_GROUP_ORDER,
	type ProviderGroup,
	RECOMMENDED_PROVIDER_ID,
	addRowMeta,
	addRowsByGroup,
	brandOf,
	connectedRowMeta,
	connectedRows,
	featuredRowTitle,
	modelDisplayName,
	monogramOf,
	moreProvidersSummary,
	providerGroup,
	rowActionLabel,
} from "./provider-catalog";
import { ProviderDetail, type ProviderDetailContext } from "./provider-detail";
import {
	type ProviderReadiness,
	loginClaim,
	providerLoadErrorMessage,
	providerReadiness,
} from "./provider-labels";
import { CONFIG_QUERY_KEY, useDefaultModel } from "./use-provider-status";

/**
 * The provider the first-run flow points a new user at.
 *
 * WHY A PIN IN THE VIEW AND NOT AN ORDER CHANGE IN THE REGISTRY. The registry's
 * order is the TUI picker's and the CLI's too — this app is one of three readers
 * of it — and "the easiest way to get started" is a claim about this screen
 * rather than about the registry. So the promotion lives here, keyed by ID
 * rather than by display name, which is not a key.
 *
 * WHY `radient` AND NOT `radient-key`, the registry's other Radient entry: the
 * census FOLDS the two into one row. `radient-key` declares
 * `store_credentials_as="radient"`, so `providers.list` reports a single Radient
 * row whose methods are the browser sign-in and then the Radient Pass key — one
 * card, no second candidate to choose between, and the promoted row's own
 * primary method is the sign-in this recommendation is about.
 */

/**
 * The line under the promoted card, and what it is allowed to claim.
 *
 * One sign-in with nothing to paste is the whole argument for a reader who has
 * not chosen a provider yet, and it has to stay true of the row it is printed
 * on: that row offers the browser sign-in AND a key, so the sentence claims the
 * sign-in path rather than that no key exists anywhere.
 */
const recommendedReason = () =>
	t("ui.providers.provider_catalog.one_browser_sign_in_nothing_to_paste");

/**
 * The recommended row, when the recommendation still applies. Null when the
 * census does not carry it (an older runtime, a registry that drops the row) or
 * when it is ALREADY SIGNED IN.
 *
 * The credential test is the whole reason this is a function rather than an id
 * comparison, and it is `providerReadiness`'s own answer rather than a second
 * reading of its three flags: the cue stops where the CENSUS says a credential is
 * held. That matters on both surfaces this grid renders on -- "Recommended" over
 * a credential the reader already holds, above a sentence promising a sign-in
 * they have already done, argues for a decision they have made (UX round 1, U3;
 * code round 1, R1-6). The promoted row is neither local nor credential-free, so
 * for it the two groups that matter here are "Ready to use" and "Needs sign-in".
 *
 * WHY A REFUSED OR UNCONFIRMED SIGN-IN DOES NOT MOVE THE PIN (design round 2,
 * D8), since the badge on that same card now says "Needs re-authentication" and
 * this comment used to promise the cue "stops exactly where the badge changes its
 * mind". The recommendation is an ARGUMENT FOR A CHOICE NOT YET MADE: position,
 * the `Recommended` cue and the reason line ("One browser sign-in. Nothing to
 * paste.") are all addressed to a reader who has not picked a provider. A row
 * whose sign-in Radient refuses -- or whose verdict the app cannot confirm -- is a
 * choice the reader HAS made and which is now broken, and what such a reader
 * needs is the remedy, which the composer callout names in words and this card's
 * own badge already shouts. Promoting it would instead move a broken row above
 * the working providers they are now scanning for, and re-print the sign-in
 * argument for the sign-in that just failed. So the pin deliberately reads the
 * census alone, and the badge is where the verdict speaks: two questions, two
 * answers, and the docblock now says which is which rather than promising the
 * cue tracks the badge.
 *
 * The census is also the honest input for the OTHER states here. A refused row
 * keeps `has_credential: true` and a never-signed-in row has none, so the two are
 * already different inputs -- the pin needs no verdict to tell them apart, and a
 * grid that moved the refused row would move it for a reading (`login_required`)
 * that says nothing about whether the reader wants a different provider.
 */
export function recommendedProvider(
	rows: DesktopProvider[],
): DesktopProvider | null {
	const row = rows.find((provider) => provider.id === RECOMMENDED_PROVIDER_ID);
	if (row === undefined) return null;
	return providerReadiness(row).group === "Needs sign-in" ? row : null;
}

/**
 * Whether a card carries the recommendation cue.
 *
 * Separate from `recommendedProvider` because the two answer different
 * questions and only one of them is about position: that one says WHICH row the
 * app suggests (and stops saying so once the reader is signed in); this one says
 * whether a row in the list IS that row -- under a query included, which is the
 * whole point of the split (UX round 1, U2). Its inputs are the row's id and the
 * recommended id, neither of which is the query.
 */
export function showsRecommendedCue(
	providerId: string,
	recommendedId: string | null,
): boolean {
	return recommendedId !== null && providerId === recommendedId;
}

/**
 * The rows the grid paints, in the order it paints them -- the ONE place the
 * filter and the pin are decided, so the two cannot disagree about a list.
 *
 * WHAT EACH OF THE TWO RULES IS, and why they are not the same rule:
 *
 * - The PIN is unfiltered-only. A query is the reader telling this screen what
 *   they are looking for, and reordering matches under that instruction would
 *   both fight the instruction and make the order depend on a promotion nobody
 *   asked for -- so a filtered list is registry order.
 * - The CUE (decided by the caller, from `recommendedId`) travels with the
 *   provider into a filtered list, because being the app's suggestion is a fact
 *   about the provider rather than about its position. The first round measured
 *   what gating both together costs: `rad` narrowed the list to the one row the
 *   whole promotion is about and the cue was gone, so the recommendation was
 *   invisible to the reader hunting for it (UX round 1, U2).
 *
 * The reorder is applied to the DATA rather than with a CSS `order:`, because a
 * card painted somewhere other than where it sits in the DOM puts the tab order
 * and the visual order in disagreement -- and being the first card a keyboard
 * user reaches here is much of what promoting it is FOR.
 *
 * Exported so `scripts/provider-grid-pin.test.mjs` can assert both rules
 * directly: this is a static-render harness with no DOM, so a state a user
 * reaches by typing cannot be rendered into existence, and a rule with no test
 * is a rule the next author restates instead of reading.
 */
export function visibleProviders(
	rows: DesktopProvider[],
	query: string,
	recommendedId: string | null,
): DesktopProvider[] {
	const needle = query.trim().toLowerCase();
	if (needle) {
		return rows.filter((provider) =>
			[provider.name, provider.id, ...provider.search_aliases]
				.join(" ")
				.toLowerCase()
				.includes(needle),
		);
	}
	// Nothing to promote when it is already first, when the census does not carry
	// it, or when it is already signed in (`recommendedId` is null then).
	if (recommendedId === null) return rows;
	const index = rows.findIndex((provider) => provider.id === recommendedId);
	if (index <= 0) return rows;
	return [rows[index], ...rows.slice(0, index), ...rows.slice(index + 1)];
}

/** The 32px tile: two letters on the elevated step (design § 2, P1 monograms). */
const Monogram: FC<{ provider: DesktopProvider; title?: string }> = ({
	provider,
	title,
}) => (
	<span
		aria-hidden="true"
		className="flex size-8 shrink-0 items-center justify-center rounded-md bg-elevated font-medium text-body-sm text-ink"
	>
		{/* The tile abbreviates the title printed beside it, so a suggested row
		    titled "Claude" does not carry Anthropic's letters. */}
		{monogramOf(title ?? brandOf(provider))}
	</span>
);

/** A list container: the surface step, rows split by hairlines, no border. */
const RowList: FC<{ children: ReactNode; label?: string }> = ({
	children,
	label,
}) => {
	useI18nLocale();
	return (
		<ul
			aria-label={label}
			className="flex flex-col divide-y divide-hairline overflow-hidden rounded-[14px] bg-surface"
		>
			{children}
		</ul>
	);
};

type ProviderGridProps = {
	/** Called once any provider reports a stored credential. */
	onConnected?: () => void;
	/**
	 * Provider to open on mount. `/login <provider>` and the sign-in picker
	 * deep-link here, so a provider's methods live in exactly one place.
	 */
	initialProviderId?: string | null;
	/** Where the list is shown; decides only the success action's words. */
	context?: ProviderDetailContext;
	/** A trusted inline click, consumed only after this grid re-resolves its row. */
	providerLoginIntent?: ModelProviderLoginIntent | null;
	/**
	 * Onboarding's shape: the featured rows first and everything else behind a
	 * "More providers" disclosure, so the dialog does not scroll an 18-row list
	 * inside itself (design D6).
	 */
	featuredOnly?: boolean;
	/** Open the "More providers" disclosure on this group, e.g. `local`. */
	focusGroup?: ProviderGroup | null;
	/**
	 * The first-run stage's shape (with `featuredOnly`): ONLY the rest of the
	 * registry - the search field, the grouped rows and any connected row among
	 * them - with no suggested block, no Connected block for the excluded rows and
	 * no disclosure of its own. The stage draws Radient, ChatGPT and Claude as its
	 * own buttons and wraps this in its "Other ways to connect" disclosure, so the
	 * grid must neither repeat those rows nor nest a second "More providers"
	 * fold inside the first.
	 */
	restOnly?: boolean;
	/**
	 * The provider ids the caller renders itself (with `restOnly`). They replace
	 * `FEATURED_PROVIDER_IDS` as the set the rest excludes, so Google - featured
	 * on the old dialog - lands in its API-key group here.
	 */
	exclude?: readonly string[];
	/** Called from a success state's action ("Continue" / "Done"). */
	onDone?: () => void;
	/** Opens the model picker from a receipt's "Change". */
	onChangeModel?: () => void;
	/**
	 * Caller-supplied hosted-provider action when `"radient"` is excluded from
	 * this grid (for example Step 1's "Other ways to connect", where Radient
	 * sits at the top of the stage above the disclosure).
	 */
	onUseHosted?: () => void;
};

export const ProviderGrid: FC<ProviderGridProps> = ({
	onConnected,
	initialProviderId = null,
	context = "settings",
	providerLoginIntent = null,
	featuredOnly = false,
	focusGroup = null,
	restOnly = false,
	exclude,
	onDone,
	onChangeModel,
	onUseHosted,
}) => {
	useI18nLocale();
	const providers = useDesktopProviders(true);
	const { hosting, model } = useDefaultModel();
	const queryClient = useQueryClient();
	/*
	 * The verdict on this machine's Radient sign-in, which is the one input that
	 * can tell a credential ROW from a working sign-in (see `loginState`). Read
	 * HERE rather than passed down, because the row's own facts cannot answer it:
	 * the row is the surface that claims a sign-in, so it is the surface that has
	 * to ask.
	 */
	const login = useRadientLoginVerdict();
	/*
	 * The app's own answer about whether any Radient sign-in is stored, and
	 * whether it could be asked at all. It is the second input `loginState` reads,
	 * and the reason it exists is design round 1's D3: on a runtime whose route
	 * predates `radient_login` there is no verdict at all, so without this the row
	 * falls back to the credential ROW and the contradiction this change removes
	 * comes back. See `loginState` for why only a `signed-out` answer from an
	 * enabled read narrows it.
	 */
	const { accountRead, unavailable } = useRadientUserQuery();
	const [selectedId, setSelectedId] = useState<string | null>(
		initialProviderId,
	);
	const [autoStartIntent, setAutoStartIntent] = useState<{
		id: string;
		methodId: string;
		identity: string;
		nonce: number;
	} | null>(null);
	const handledProviderLogin = useRef<number | null>(null);
	/*
	 * One press, one navigation. The defer this used to carry (two animation frames)
	 * was shorter than Radix's focus restore on a quick press, which is why "Change
	 * model…" worked at 100 ms and did nothing at 0-40 ms: traced live, the
	 * navigation happened at 36 ms, Radix put focus back on the menu's own trigger at
	 * 38 ms, and the scroller snapped back at 47 ms (QA round 3 Q3-1, UX round 2
	 * U2'). The restore is now refused at the menu (see its `onCloseAutoFocus`), so
	 * the handler can run at once and land the user where they asked to go.
	 */
	const openModelSettings = useCallback(() => {
		onChangeModel?.();
		/*
		 * And focus follows the view: the trigger is off-screen once the settings
		 * scroll lands, so leaving focus on it is what made the keyboard path feel
		 * broken too.
		 */
		requestAnimationFrame(() => {
			const target = document.getElementById("model-settings");
			target?.focus?.({ preventScroll: true });
		});
	}, [onChangeModel]);

	// A later deep link to a different provider re-selects; the same id is a
	// no-op so the reader's own collapse is not undone by a re-render.
	useEffect(() => {
		setAutoStartIntent(null);
		if (initialProviderId) setSelectedId(initialProviderId);
	}, [initialProviderId]);
	const [query, setQuery] = useState("");
	const [confirmSignOut, setConfirmSignOut] = useState<string | null>(null);
	const searchRef = useRef<HTMLInputElement>(null);
	/**
	 * The grid itself, focusable as a last resort.
	 *
	 * A focus pass that finds nothing lands on `<body>`, which is not a place: the
	 * user loses their position in the page they just changed (UX round 4 U18, round 5
	 * U20). The container always exists, so the fallback chain always has an answer.
	 */
	const gridRef = useRef<HTMLDivElement>(null);
	const rowButtons = useRef(new Map<string, HTMLButtonElement | null>());

	const rows = useMemo(() => providers.data ?? [], [providers.data]);
	const connected = useMemo(
		() => connectedRows(rows, hosting),
		[rows, hosting],
	);
	const groups = useMemo(
		() => addRowsByGroup(rows, hosting, query),
		[rows, hosting, query],
	);
	const recommendedId = recommendedProvider(rows)?.id ?? null;

	useEffect(() => {
		const intent = providerLoginIntent;
		if (
			!intent ||
			handledProviderLogin.current === intent.nonce ||
			providers.isPending ||
			providers.isFetching
		) {
			return;
		}
		if (providers.isError) {
			handledProviderLogin.current = intent.nonce;
			consumeCurrentProviderLoginIntent(
				intent,
				resolveModelProviderLogin(intent.id, [], null),
			);
			return;
		}
		const currentRows =
			queryClient.getQueryData<DesktopProvider[]>(desktopKeys.providers) ??
			providers.data;
		if (!currentRows) return;
		const claim = loginClaim(intent.id, login, { accountRead, unavailable });
		// A pending Radient verdict must not turn into a refusal by timeout or replay.
		if (claim === null) return;
		handledProviderLogin.current = intent.nonce;
		const resolution = resolveModelProviderLogin(intent.id, currentRows, claim);
		const current = consumeCurrentProviderLoginIntent(intent, resolution);
		setAutoStartIntent(null);
		if (resolution.row) setSelectedId(intent.id);
		if (!current) return;
		// Consumption and exact method binding happen before the existing panel starts.
		setAutoStartIntent({
			id: intent.id,
			methodId: intent.methodId,
			identity: intent.identity,
			nonce: intent.nonce,
		});
	}, [
		providerLoginIntent,
		providers.isPending,
		providers.isFetching,
		providers.isError,
		providers.data,
		queryClient,
		login,
		accountRead,
		unavailable,
	]);

	/*
	 * Focus returns to the row's own button when its panel collapses, so a
	 * keyboard reader lands where they left (the grid's UX round 1, U1, which
	 * this list inherits).
	 */
	const [focusRow, setFocusRow] = useState<string | null>(null);
	useEffect(() => {
		if (focusRow === null) return;
		/*
		 * A DETACHED TARGET IS NOT A TARGET. The destructive arm sets this intent in the
		 * same tick as the refetch that moves the row out of the Connected list, so the
		 * registered element is still the OLD row's control -- unmounted, truthy, and
		 * `focus()` on it does nothing, which is why focus landed on `<body>` after a
		 * sign-out even with the fallbacks added (review round 6, minor; UX round 5, U20).
		 * Each candidate has to still be in the document for the chain to mean anything.
		 */
		const live = (element: HTMLElement | null | undefined) =>
			element?.isConnected ? element : null;
		const target =
			live(rowButtons.current.get(focusRow)) ??
			live(searchRef.current) ??
			/* The surface itself, which is always mounted while this effect can run. */
			live(gridRef.current);
		setFocusRow(null);
		target?.focus();
	}, [focusRow]);

	/*
	 * The row the user acted on MOVES into "Connected" when its credential lands,
	 * and in a scrolled dialog or settings page that move carried the receipt off
	 * screen: the success moment this PR designs happened out of view, and the
	 * dialog looked as though nothing had happened (UX round 1 U3). The view
	 * follows the row rather than the row staying put, which keeps "Connected" one
	 * block. `nearest` is deliberate: a row already on screen does not move.
	 */
	// biome-ignore lint/correctness/useExhaustiveDependencies: `connected.length` is the trigger, not a value the body reads - the selected row changes list (and position) when its credential lands while `selectedId` stays the same, so without it the effect never re-runs for the move this scroll exists to follow.
	useEffect(() => {
		if (selectedId === null) return;
		rowButtons.current.get(selectedId)?.closest("li")?.scrollIntoView({
			block: "nearest",
		});
	}, [selectedId, connected.length]);

	const toggle = (id: string) => {
		setAutoStartIntent(null);
		if (selectedId === id) {
			setSelectedId(null);
			setFocusRow(id);
		} else {
			setSelectedId(id);
		}
	};
	const collapse = () => {
		const id = selectedId;
		setAutoStartIntent(null);
		setSelectedId(null);
		if (id) setFocusRow(id);
		onDone?.();
	};
	/*
	 * ESCAPE CLOSES AN OPEN PANEL. It did not: the only way out of a Connected row's
	 * panel was to navigate away and back, and Escape did nothing at all (UX round 4,
	 * U15). Events that a menu, dialog or popover already handled are left alone, so
	 * Escape inside the overflow menu or a confirm still belongs to that surface.
	 *
	 * INSIDE THE SETTINGS DIALOG that test inverts: every press there is inside a
	 * `role="dialog"`, and Radix's capture-phase handler has already called
	 * `preventDefault` on the press (it keeps the dialog open because the open
	 * panel is marked as the Escape owner). So the settings dialog itself is not
	 * an owner, and its `preventDefault` does not count as "handled".
	 */
	useEffect(() => {
		if (selectedId === null) return undefined;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			const target = event.target as HTMLElement | null;
			const inSettingsDialog =
				target?.closest("[data-settings-dialog]") != null;
			if (event.defaultPrevented && !inSettingsDialog) return;
			const owner = target?.closest(
				'[role="menu"], [role="dialog"], [role="listbox"]',
			);
			if (owner && !owner.hasAttribute("data-settings-dialog")) {
				return;
			}
			collapse();
		};
		document.addEventListener("keydown", onKeyDown);
		return () => document.removeEventListener("keydown", onKeyDown);
	});

	const refresh = () => {
		void queryClient.invalidateQueries({ queryKey: desktopKeys.providers });
		void queryClient.invalidateQueries({ queryKey: CONFIG_QUERY_KEY });
		void queryClient.invalidateQueries({ queryKey: aidaStatusKey });
	};

	const makeDefault = async (provider: DesktopProvider) => {
		const suggestion = provider.suggested_model;
		try {
			await ConfigApi.updateConfig("", {
				hosting: provider.id,
				// The provider's own suggestion when the backend states one; an
				// empty model otherwise, which the backend resolves to that
				// provider's default rather than keeping another provider's id.
				model_name: suggestion?.id ?? "",
			});
			refresh();
		} catch (error) {
			showErrorToast(
				error instanceof Error
					? error.message
					: t("ui.providers.provider_grid.the_default_was_not_changed"),
			);
		}
	};

	const signOut = async (provider: DesktopProvider) => {
		setConfirmSignOut(null);
		try {
			await desktopResult({ op: "auth.logout", provider: provider.id });
			/*
			 * AWAITED, so the row has moved before the focus intent below is read: a
			 * fire-and-forget refetch let the intent be set against the row that was about
			 * to unmount (review round 6, minor).
			 */
			await queryClient.invalidateQueries({
				queryKey: desktopKeys.providers,
			});
			// A removed credential changes whether a speech provider is ready.
			void queryClient.invalidateQueries({ queryKey: voiceKeys.status });
			void queryClient.invalidateQueries({ queryKey: aidaStatusKey });
			onConnected?.();
		} catch (error) {
			showErrorToast(
				error instanceof Error
					? error.message
					: t("ui.providers.provider_grid.sign_out_did_not_complete"),
			);
		} finally {
			/*
			 * THE ROW KEEPS THE USER'S PLACE. The confirm replaced the row's own
			 * control, so when it closed, focus fell to `<body>` and a keyboard user
			 * was dropped at the top of the page they had just changed -- the same
			 * destination loss the dialog's Continue has (UX round 4, U18, folding the
			 * deferred U6 into the destructive arm it belongs with). The row's control
			 * is still mounted, so focus goes there either way, and the sign-out arm
			 * leaves a row whose label says what to do next.
			 */
			setFocusRow(provider.id);
		}
	};

	if (providers.isLoading) {
		return (
			<div className="flex h-40 items-center justify-center">
				<Spinner
					size="lg"
					label={t("ui.providers.provider_grid.loading_providers")}
				/>
			</div>
		);
	}

	if (providers.isError) {
		return (
			<Alert variant="warning">
				<div className="flex items-center justify-between gap-3">
					<span>{providerLoadErrorMessage(providers.error)}</span>
					{/* A load error is transient; Retry re-asks the server.

					    `isFetching`, not `isLoading`: a refetch of an already-errored
					    query keeps `status: "error"`, so this branch (evaluated after
					    `isLoading`) keeps winning and the frame would not change for
					    the transport's whole deadline. A recovery affordance that does
					    not acknowledge the click is the one users press four times and
					    then relaunch. */}
					<Button
						variant="secondary"
						size="sm"
						className="shrink-0"
						onClick={() => void providers.refetch()}
						disabled={providers.isFetching}
					>
						{providers.isFetching
							? t("ui.providers.provider_grid.retrying")
							: t("ui.providers.provider_grid.retry")}
					</Button>
				</div>
			</Alert>
		);
	}

	/*
	 * `readiness` is the CONNECTED row's verdict, handed down so the panel cannot
	 * answer the row: a panel that derived its own read could say "Signed in to
	 * Radient" directly under a row saying "Needs sign-in" (QA round 4, Q4-2). Add
	 * rows pass nothing, and the panel derives its own read as before.
	 */
	const panelFor = (
		provider: DesktopProvider,
		readiness?: ProviderReadiness | null,
	) =>
		selectedId === provider.id ? (
			<div
				/*
				 * While a panel is open, Escape collapses it rather than closing the
				 * settings dialog around it (`settings-escape.ts` reads this marker).
				 */
				data-settings-escape-owner=""
				className="border-hairline border-t bg-surface px-4 py-4"
			>
				<ProviderDetail
					provider={provider}
					autoStart={autoStartIntent?.id === provider.id}
					autoStartMethodId={
						autoStartIntent?.id === provider.id
							? autoStartIntent.methodId
							: undefined
					}
					autoStartIdentity={
						autoStartIntent?.id === provider.id
							? autoStartIntent.identity
							: undefined
					}
					autoStartNonce={
						autoStartIntent?.id === provider.id
							? autoStartIntent.nonce
							: undefined
					}
					onConnected={onConnected}
					onDone={collapse}
					onChangeModel={onChangeModel}
					context={context}
					readiness={readiness}
					/*
					 * The hosted way out of a local-model panel (D1): one press opens the
					 * Radient row in place, which is the setup-free path. Only offered
					 * when that row is in this census and is not the panel itself.
					 */
					onUseHosted={
						provider.local
							? onUseHosted
								? () => {
										collapse();
										onUseHosted();
									}
								: rows.some((row) => row.id === "radient") &&
										!exclude?.includes("radient")
									? () => setSelectedId("radient")
									: undefined
							: undefined
					}
				/>
			</div>
		) : null;

	/*
	 * `featured` is the suggested block onboarding shows first. Its rows are
	 * titled by the account the reader has (`featuredRowTitle`); every other add
	 * row keeps the provider's brand. The title also feeds the row action's
	 * accessible name, so a screen reader hears the same word a sighted reader
	 * sees beside the button.
	 */
	const addRow = (provider: DesktopProvider, featured = false) => {
		const isRecommended = showsRecommendedCue(provider.id, recommendedId);
		const title = featured ? featuredRowTitle(provider) : brandOf(provider);
		const suggestion = provider.suggested_model?.name;
		const open = selectedId === provider.id;
		return (
			<li
				key={provider.id}
				data-provider-id={provider.id}
				/*
				 * One settings-search row per provider card: the card's rendered
				 * text is the provider's name and state, and the landing control is
				 * the card's first focusable (its primary action).
				 */
				data-search-row={`providers.${provider.id}`}
				data-search-control
			>
				<div className="flex min-h-14 items-center gap-3 px-4 py-2">
					<Monogram provider={provider} title={title} />
					<div className="flex min-w-0 flex-1 flex-col">
						<span className="flex flex-wrap items-baseline gap-x-2 text-body text-ink">
							{title}
							{isRecommended ? (
								<>
									{/*
									 * The `·` is what keeps the row from reading as one string: the brand
									 * and the cue share a baseline, a size and an ink, so without a
									 * separator the line reads as "Radient Recommended". #436's design
									 * round 1 recorded exactly that (D5) and remedied it with the app's
									 * own separator, taken from the transcript's
									 * `never sent · N composed`; #494's rebuild of this list dropped it and
									 * nothing in that change records the substitution, so it is restored
									 * here as the same two nodes. `aria-hidden` because a screen reader
									 * announcing a punctuation mark would read it as content.
									 */}
									<span
										aria-hidden="true"
										className="shrink-0 text-ink-dim text-meta"
									>
										·
									</span>
									<span className="shrink-0 font-medium text-ink text-meta">
										{t("ui.providers.provider_grid.recommended")}
									</span>
								</>
							) : null}
						</span>
						<span className="text-ink-muted text-meta">
							{isRecommended ? recommendedReason() : addRowMeta(provider)}
							{suggestion ? (
								<span className="text-ink-dim">
									{" "}
									{t("ui.providers.provider_grid.suggests")}
									{suggestion}
								</span>
							) : null}
						</span>
					</div>
					<Button
						/*
						 * ADD ROWS REGISTER TOO. The focus pass below restores the user's place
						 * to "the row's own control", and after a sign-out the row the user
						 * acted on IS an add row: it stopped registering, and with no search
						 * field on the settings surface both fallbacks were undefined, so the
						 * destructive arm dropped focus on `<body>` (UX round 5, U20).
						 */
						ref={(element) => {
							rowButtons.current.set(provider.id, element);
						}}
						/*
						 * The accent is spent once in this block, on the recommendation --
						 * but only while the recommendation is genuinely the next action.
						 * Once another row's panel is open, or a provider is already
						 * connected, the real next action is in that panel and the promoted
						 * row competed with it: two accent-filled primaries in one small
						 * dialog (design round 1 D2). The "Recommended" label stays.
						 */
						variant={
							isRecommended &&
							!open &&
							selectedId === null &&
							connected.length === 0
								? "primary"
								: "secondary"
						}
						size="sm"
						aria-expanded={open}
						aria-label={t("ui.providers.provider_grid.row_action", {
							action: open
								? t("ui.providers.provider_grid.close")
								: rowActionLabel(provider),
							brand: title,
						})}
						onClick={() => toggle(provider.id)}
					>
						{open
							? t("ui.providers.provider_grid.close")
							: rowActionLabel(provider)}
					</Button>
				</div>
				{panelFor(provider)}
			</li>
		);
	};

	const connectedRow = (provider: DesktopProvider) => {
		const isDefault = provider.id === hosting;
		const modelName = isDefault
			? modelDisplayName(provider, model)
			: (provider.suggested_model?.name ?? null);
		const open = selectedId === provider.id;
		/*
		 * THE ROW'S CLAIM GOES THROUGH THE VERDICT, NOT THE CREDENTIAL ROW (#426;
		 * UX U1 on the chat session-issue PR). `isConnectedRow` puts a provider here
		 * from `has_credential || configured`, and a grant Radient has stopped
		 * accepting keeps both, so a row that read its own census would say
		 * "Signed in" for a sign-in that is dead -- which is exactly what the chip
		 * on the card grid used to do, one screen from a composer saying the sign-in
		 * needed re-authentication.
		 *
		 * `loginClaim` answers `null` until a read that can support a claim has
		 * answered, and the label is `providerReadiness`' own words, so this row, the
		 * provider panel and the composer callout cannot spell one verdict two ways.
		 *
		 * THE CLAIM WAITS; THE LIST DOES NOT (design round 4, D12 and D14, whose
		 * rationale moves here with the claim it is about). Design round 1's D6 -- a
		 * green "Signed in" painted for 72-193 ms on a refused machine and then
		 * corrected -- used to be closed by holding the whole card list until the
		 * verdict's first answer. That held the wrong surface: a verdict route that
		 * never answers kept 18 cards behind "Loading providers" for the transport's
		 * 20 s deadline (D14), and a route that FAILED released the hold onto a claim
		 * the account read had not yet supported (D12: green for 2,493 ms, then
		 * corrected). The only thing either read decides is the Radient row's claim,
		 * so the claim is the only thing that waits.
		 */
		const claim = loginClaim(provider.id, login, { accountRead, unavailable });
		const readiness =
			claim === null ? null : providerReadiness(provider, claim);
		const meta = connectedRowMeta(
			provider,
			modelName,
			readiness?.label ?? null,
		);
		return (
			<li
				key={provider.id}
				data-provider-id={provider.id}
				/*
				 * One settings-search row per provider card: the card's rendered
				 * text is the provider's name and state, and the landing control is
				 * the card's first focusable (its primary action).
				 */
				data-search-row={`providers.${provider.id}`}
				data-search-control
			>
				<div className="flex min-h-14 items-center gap-3 px-4 py-2">
					<Monogram provider={provider} />
					<div className="flex min-w-0 flex-1 flex-col">
						<span className="text-body text-ink">{brandOf(provider)}</span>
						{/*
						 * The claim is this line's first word, and it carries the three
						 * things the chip carried before it (design round 1, D2): the long form
						 * on `title`, so a refusal's own sentence is still reachable where the
						 * short label had to be; the withheld state as `data-claim`, so a rig
						 * can tell a claim that has not arrived from a row that is not there;
						 * and the LINE itself, kept when there is no claim to make.
						 *
						 * WHY THE LINE IS KEPT RATHER THAN DROPPED: the claim lands in it
						 * moments later, and a row whose name moves when it does reads as the
						 * correction D6 removed. The non-breaking space states nothing and
						 * paints nothing, and the row is `min-h-14`, so the geometry is the
						 * same in every window.
						 */}
						<span
							/*
							 * THE CLAIM CARRIES ITS TONE WHERE THE TONE SAYS SOMETHING: a
							 * refusal keeps the warning ink the badge used to carry, so a dead
							 * sign-in is not one more quiet grey line (UX round 4, U16; design
							 * round 4, D14) -- and every other verdict stays in the row's own
							 * register. `success` is NOT painted here: `loginClaim` answers
							 * `working` for every provider that is not Radient, so a success
							 * ink on this line paints all 18 healthy rows green and spends the
							 * status colour on the state the user already expects. Measured
							 * against the committed frame: that mistake moved 3.9% of the
							 * connected list's pixels, and this version of the line is
							 * byte-identical to it.
							 */
							className={`truncate text-meta ${
								readiness?.tone === "attention"
									? "text-warning"
									: "text-ink-muted"
							}`}
							title={readiness?.detail}
							data-claim={claim === null ? "withheld" : undefined}
							data-claim-tone={readiness?.tone}
						>
							{meta ?? "\u00a0"}
						</span>
					</div>
					{/*
					 * A plain label, not a bordered one: `border-control` is the boundary
					 * of things you can press, and the bordered chip measured the same
					 * height and radius as the row's own secondary button, so on the
					 * Connected row it read as a clickable "Default" control next to the
					 * overflow (design round 1 D3, UX N5).
					 */}
					{isDefault ? (
						<span className="text-ink-muted text-meta">
							{t("ui.providers.provider_grid.default")}
						</span>
					) : null}
					{confirmSignOut === provider.id &&
					provider.id !== "google-ai-ultra" ? (
						<div className="flex items-center gap-2">
							<span className="text-body-sm text-ink">
								{t("ui.providers.provider_grid.sign_out_of")}
								{brandOf(provider)}?
							</span>
							<Button
								variant="danger"
								size="sm"
								onClick={() => void signOut(provider)}
							>
								{t("ui.providers.provider_grid.sign_out")}
							</Button>
							<Button
								variant="ghost"
								size="sm"
								onClick={() => {
									setConfirmSignOut(null);
									setFocusRow(provider.id);
								}}
							>
								{t("ui.providers.provider_grid.keep")}
							</Button>
						</div>
					) : (
						<DropdownMenu>
							<DropdownMenuTrigger asChild>
								<Button
									ref={(element) => {
										rowButtons.current.set(provider.id, element);
									}}
									variant="ghost"
									size="icon-sm"
									/*
									 * THE CONTROL SHOWS THAT ITS PANEL IS OPEN. Every add row in this
									 * grid puts a bordered "Close" in this slot while open, and this
									 * row -- whose only control is the menu -- said nothing: the
									 * verdict was in `aria-expanded` alone, which a sighted user
									 * cannot read (design round 5, D1). The fill is the same colour
									 * step a hover takes, held while the panel is open.
									 *
									 * THE INK STEPS WITH IT (design round 6, D1). The fill was added
									 * without moving the ink, so the glyph rode on `borderControl` in
									 * the ghost button's own `text-ink-muted` -- 59/59 palettes below
									 * the 3:1 floor for a graphic object (2.19:1 by token, 2.02:1 in
									 * the rendered frame). `text-ink` is not enough either (30/59,
									 * worst 1.87:1); `on-accent` clears the floor everywhere (worst
									 * 3.53:1), and the row below in `contrast-contract.mjs` keeps it
									 * that way.
									 */
									className={open ? "bg-control text-on-accent" : undefined}
									aria-expanded={open}
									aria-label={t("ui.providers.provider_grid.manage", {
										brand: brandOf(provider),
									})}
								>
									<MoreHorizontal aria-hidden="true" />
								</Button>
							</DropdownMenuTrigger>
							<DropdownMenuContent
								align="end"
								/*
								 * Radix restores focus to the trigger as the menu closes, and a
								 * focus() call scrolls its target into view -- cancelling the
								 * scroll the item below starts, on exactly the quick presses a
								 * trackpad makes. The restore is skipped; the item's handler
								 * moves focus where the user is being sent instead.
								 */
								onCloseAutoFocus={(event) => event.preventDefault()}
							>
								{!isDefault ? (
									<DropdownMenuItem onSelect={() => void makeDefault(provider)}>
										{t("ui.providers.provider_grid.make_default")}
									</DropdownMenuItem>
								) : null}
								{isDefault && onChangeModel ? (
									<DropdownMenuItem
										/*
										 * BOTH events, one press. Radix fires `onSelect` from its own
										 * key and pointer paths; a quick trackpad tap -- measured at
										 * under 60 ms, which is what tap-to-click is -- reached
										 * neither, so "Change model…" did nothing in five of six
										 * tries while a 100 ms press worked six of six (UX round 2
										 * U2'). The handler is deferred by two frames either way,
										 * because Radix restores focus to the menu's trigger as the
										 * menu closes and a focus() call scrolls its target into
										 * view, cancelling the smooth scroll this press starts (UX
										 * round 1 U2). A ref keeps the pair from navigating twice.
										 */
										onClick={() => openModelSettings()}
										onSelect={() => openModelSettings()}
									>
										{t("ui.providers.provider_grid.change_model")}
									</DropdownMenuItem>
								) : null}
								{/*
								 * THE ITEM THAT OPENS THE PANEL CLOSES IT AGAIN. Every add row's
								 * own control toggles and reads "Close" while open; this row's
								 * only control is this menu, and it set the id without a way
								 * back -- so a Connected row's panel could not be dismissed in
								 * place, Escape included, and the only exit was navigating away
								 * (UX round 4, U15; review round 4, R4-M1).
								 */}
								<DropdownMenuItem
									onSelect={() => toggle(provider.id)}
									data-panel-toggle={provider.id}
								>
									{open
										? t("ui.providers.provider_grid.close")
										: !provider.local
											? providerGroup(provider) === "key"
												? t("ui.providers.provider_grid.replace_key")
												: t("ui.providers.provider_grid.sign_in_again")
											: t("ui.providers.provider_grid.check_connection")}
								</DropdownMenuItem>
								{/* Ultra's detail panel signs out one named account. Never
								    present a provider-wide removal under that same label. */}
								{!provider.local &&
								provider.stored_credentials > 0 &&
								provider.id !== "google-ai-ultra" ? (
									<>
										<DropdownMenuSeparator />
										<DropdownMenuItem
											destructive
											onSelect={() => setConfirmSignOut(provider.id)}
										>
											{t("ui.providers.provider_grid.sign_out_variant_351")}
										</DropdownMenuItem>
									</>
								) : null}
							</DropdownMenuContent>
						</DropdownMenu>
					)}
				</div>
				{open ? panelFor(provider, readiness) : null}
			</li>
		);
	};

	/*
	 * Which group leads depends on the surface; both orders live in the catalog
	 * beside the trigger that promises them, so the summary and the rows cannot
	 * drift apart about what a reader meets first (design round 2, D8).
	 */
	const groupOrder = featuredOnly
		? PROVIDER_DIALOG_GROUP_ORDER
		: PROVIDER_PAGE_GROUP_ORDER;
	const nothingMatches = groupOrder.every(
		(group) => groups[group].length === 0,
	);

	const searchField = (
		<div className="relative w-full sm:w-64">
			<Search
				size={16}
				className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-ink-dim"
				aria-hidden="true"
			/>
			<Input
				ref={searchRef}
				value={query}
				onChange={(event) => setQuery(event.target.value)}
				placeholder={t("ui.providers.provider_grid.search_providers")}
				aria-label={t("ui.providers.provider_grid.search_providers")}
				className="pl-9"
			/>
		</div>
	);

	/*
	 * The two sentences this panel can carry INSTEAD of a group list.
	 *
	 * There are two because "nothing here" has two different meanings on the
	 * onboarding shape, and saying the wrong one is a lie: a query that matches no
	 * provider anywhere means the search failed, while a query whose every match is
	 * in the shortcut block ABOVE means the panel is simply empty of the rest --
	 * and the second state used to render as a search field over blank space, which
	 * is the shape the hidden-trigger rule below exists to avoid (code round 1,
	 * P2 / QA-1).
	 */
	const NO_MATCH_SENTENCE = t(
		"ui.providers.provider_grid.no_providers_match_this_search",
	);
	const MATCHES_ABOVE_SENTENCE = t(
		"ui.providers.provider_grid.the_matching_providers_are_in_the_suggested",
	);
	/*
	 * The same claim for the case where the SUGGESTED block is not the one holding
	 * the match (review round 3, R3-1). Which sentence is true is a question about
	 * which block is on screen, and the census cannot answer it alone: with a
	 * CONNECTED Radient and the query `rad`, `featured` is empty by construction
	 * (`provider-catalog.ts` excludes every connected row from it) while the groups
	 * are empty too, so the panel named a Suggested block that is not rendered and
	 * the reader looked for rows that are not there. The suggested sentence's
	 * wording is deliberately unchanged -- it is what `in-dialog-more-open-query`
	 * photographs -- so the connected shape gets its own rather than a rewording of
	 * both.
	 */
	const MATCHES_CONNECTED_ABOVE_SENTENCE = t(
		"ui.providers.provider_grid.the_matching_providers_are_in_the_connected",
	);

	/*
	 * The grouped blocks for ONE bucket set, so the two surfaces can hand this
	 * function different buckets without either restating the markup.
	 *
	 * `sentence` is the caller's answer rather than a boolean read here, because
	 * which sentence is true differs by surface: onboarding's shape paints a
	 * shortcut block ABOVE these groups, so a query that only matches a suggested
	 * row has found something and must not be told otherwise (see the `featuredOnly`
	 * branch). Both sentences keep the way back, because a reader who cleared a
	 * query is about to type another (UX round 1, U4).
	 */
	const blocksFor = (
		buckets: Record<ProviderGroup, DesktopProvider[]>,
		sentence: string | null,
	) =>
		sentence ? (
			<div className="flex flex-col items-center gap-2 py-6 text-center">
				<p className="text-body-sm text-ink-muted">{sentence}</p>
				<Button
					variant="secondary"
					size="sm"
					onClick={() => {
						setQuery("");
						searchRef.current?.focus();
					}}
				>
					<X aria-hidden="true" />
					{t("ui.providers.provider_grid.clear_search")}
				</Button>
			</div>
		) : (
			groupOrder.map((group) =>
				buckets[group].length > 0 ? (
					<div key={group} className="flex flex-col gap-2">
						<h4 className="text-ink-dim text-meta">{GROUP_HEADINGS[group]}</h4>
						<RowList label={GROUP_HEADINGS[group]}>
							{buckets[group].map((provider) => addRow(provider))}
						</RowList>
					</div>
				) : null,
			)
		);

	const groupedBlocks = blocksFor(
		groups,
		nothingMatches ? NO_MATCH_SENTENCE : null,
	);

	if (featuredOnly) {
		/*
		 * WHICH ROWS THE SHORTCUT BLOCK MAY HOLD, and why it is filtered at all.
		 *
		 * The block is a SHORTCUT, not a second list: it repeats the matcher the
		 * groups below use (through `visibleProviders`, which is where that rule is
		 * written down) so a query cannot mean one thing above the field and another
		 * underneath it -- type `rad` and the shortcut narrows to the row it names
		 * instead of sitting there unfiltered above a blank list.
		 *
		 * `featuredIds` is the set of ids the shortcut block EXISTS for and this census
		 * has, taken from the ids rather than from the painted rows: the painted set
		 * varies with the credential and the query, while what the disclosure must not
		 * repeat is the block's subject. The groups are filtered on the same two
		 * predicates, so the exclusion cannot drop a row the block is not painting.
		 */
		const matched = new Set(
			visibleProviders(rows, query, null).map((p) => p.id),
		);
		const featured = FEATURED_PROVIDER_IDS.map((id) =>
			rows.find((provider) => provider.id === id),
		).filter(
			(provider): provider is DesktopProvider =>
				provider !== undefined &&
				!connected.some((row) => row.id === provider.id) &&
				matched.has(provider.id),
		);
		const featuredIds: Set<string> = new Set(
			(exclude ?? FEATURED_PROVIDER_IDS).filter((id) =>
				rows.some((provider) => provider.id === id),
			),
		);
		/*
		 * "MORE PROVIDERS" IS THE REST OF THE REGISTRY, LITERALLY.
		 *
		 * `addRowsByGroup` excludes only CONNECTED rows, so the four suggested rows
		 * came back a second time inside their own groups: measured on the shipped
		 * census, opening the disclosure painted 22 rows for 18 providers, with
		 * Radient twice -- both carrying the "Recommended" cue and the accent
		 * primary, which is the two-accent-primaries-in-one-dialog shape design
		 * round 1 removed (D2). The step's own docblock says "the rest behind 'More
		 * providers'", so the code and the contract disagreed; the contract wins.
		 */
		const rest: Record<ProviderGroup, DesktopProvider[]> = {
			subscription: groups.subscription.filter((p) => !featuredIds.has(p.id)),
			key: groups.key.filter((p) => !featuredIds.has(p.id)),
			local: groups.local.filter((p) => !featuredIds.has(p.id)),
		};
		const restCount = groupOrder.reduce(
			(count, group) => count + rest[group].length,
			0,
		);
		/*
		 * A disclosure with nothing behind it is not rendered at all: with a census
		 * that is only the shortcut rows there is no "rest", and an open panel whose
		 * whole content is a search field over an empty list is the shape that reads
		 * as broken. A query keeps it, because the field lives inside it -- hiding the
		 * trigger mid-search would take away the reader's own way back.
		 */
		const searching = query.trim().length > 0;
		/*
		 * Which sentence the panel owes the reader when it has no group list, and the
		 * one state that must NOT get one: `rad` narrows the shortcut block to
		 * Radient and leaves the groups empty, so the panel would otherwise be a
		 * search field over blank space (code round 1, P2 / QA-1).
		 *
		 * THE FAILED-SEARCH TEST IS THE CENSUS, NOT THE GROUPS (review round 2, R2-1).
		 * `nothingMatches` asks `addRowsByGroup`'s buckets, and those SKIP every
		 * connected row (`provider-catalog.ts`, `isConnectedRow`), so with a connected
		 * Radient and the query `rad` it is TRUE while the Connected block above paints
		 * the very row the query matched -- the panel told the reader their search had
		 * failed beside its own answer. `matched` is the whole-census set the shortcut
		 * block already filters on, so the two cannot disagree about whether the query
		 * found anything. The sentence's wording is deliberately unchanged: it is what
		 * `in-dialog-more-open-query` photographs. WHICH BLOCK THAT SENTENCE NAMES IS
		 * NOT UNCHANGED (review round 3, R3-1): a matching connected row is a match in
		 * a row above, but not in a SUGGESTED one -- `featured` is empty whenever the
		 * match is connected, so naming it is the R2-1 defect one layer down. The
		 * choice is made below, where both blocks are in scope.
		 */
		const emptyBody = searching
			? matched.size === 0
				? NO_MATCH_SENTENCE
				: restCount === 0
					? featured.length > 0
						? MATCHES_ABOVE_SENTENCE
						: MATCHES_CONNECTED_ABOVE_SENTENCE
					: null
			: null;
		if (restOnly) {
			/*
			 * The excluded rows are the caller's to draw, connected or not; the
			 * connected rows that remain (an xAI key, a local default) are shown here,
			 * above the field, because this disclosure is where the user added them.
			 */
			const restConnected = connected.filter((row) => !featuredIds.has(row.id));
			return (
				<div
					ref={gridRef}
					tabIndex={-1}
					className="flex flex-col gap-4 outline-none!"
					data-provider-grid=""
				>
					{restConnected.length > 0 ? (
						<RowList label={t("ui.providers.provider_grid.connected")}>
							{restConnected.map(connectedRow)}
						</RowList>
					) : null}
					{searchField}
					{blocksFor(
						rest,
						// The excluded rows are drawn above this disclosure, so a query that
						// matches only them has matched nothing HERE.
						searching && restCount === 0 ? NO_MATCH_SENTENCE : null,
					)}
				</div>
			);
		}
		return (
			<div
				ref={gridRef}
				tabIndex={-1}
				className="flex flex-col gap-4"
				data-provider-grid=""
			>
				{connected.length > 0 ? (
					<RowList label={t("ui.providers.provider_grid.connected")}>
						{connected.map(connectedRow)}
					</RowList>
				) : null}
				{featured.length > 0 ? (
					<RowList label={t("ui.providers.provider_grid.suggested_providers")}>
						{featured.map((provider) => addRow(provider, true))}
					</RowList>
				) : null}
				{searching || restCount > 0 ? (
					<Disclosure
						/*
						 * The summary NAMES what is behind it (first-run onboarding, D11): a
						 * bare "More providers" hid xAI, OpenRouter, DeepSeek and the local
						 * runtimes from anyone who did not think to open it.
						 */
						summary={moreProvidersSummary(rest, groupOrder)}
						defaultOpen={focusGroup !== null || initialProviderId !== null}
						chevron="trailing"
					>
						<div className="flex flex-col gap-4 pt-3">
							{searchField}
							{blocksFor(rest, emptyBody)}
						</div>
					</Disclosure>
				) : null}
			</div>
		);
	}

	return (
		<div
			ref={gridRef}
			tabIndex={-1}
			className="flex flex-col gap-6"
			data-provider-grid=""
		>
			{connected.length > 0 ? (
				<section
					className="flex flex-col gap-2"
					aria-labelledby="providers-connected"
				>
					<h3 id="providers-connected" className="text-heading text-ink">
						{t("ui.providers.provider_grid.connected")}
					</h3>
					<RowList>{connected.map(connectedRow)}</RowList>
				</section>
			) : null}
			<section className="flex flex-col gap-3" aria-labelledby="providers-add">
				<div className="flex flex-wrap items-center justify-between gap-3">
					<h3 id="providers-add" className="text-heading text-ink">
						{connected.length > 0
							? t("ui.providers.provider_grid.add_a_provider")
							: t("ui.providers.provider_grid.connect_a_provider")}
					</h3>
					{searchField}
				</div>
				{groupedBlocks}
			</section>
		</div>
	);
};
