/**
 * @file provider-catalog.ts
 * @description
 * How a census row is PRESENTED: its brand, its method in plain words, its
 * monogram, which group it belongs to, and which rows count as connected.
 *
 * ## Why these are derived here rather than read off the wire
 *
 * The census names rows by their registry METHOD label ("xAI (Grok API key)",
 * "Anthropic (Claude Pro/Max)"), which is right for a terminal picker and wrong
 * for a list of brands: the settings page printed "Z.AI (GLM API key)" above a
 * "Sign in or API key" chip (design D3, UX U4). The backend `brand`/`label`
 * pair has since landed (the census's `brand`, `provider_brand` in the
 * provider registry), and `brandOf` reads it first; the derivation below is the
 * fallback for a row an older backend sends without one.
 *
 * Pure functions only, so `scripts/provider-catalog.test.mjs` can pin them in
 * Node without a DOM.
 */

import type {
	DesktopProvider,
	ProviderMethod,
} from "@shared/api/local-operator/desktop-api";
import { listSeparator, t } from "@shared/i18n";

/*
 * The patterns this module matches, hoisted so each is compiled once rather
 * than on every row render.
 */
const TRAILING_PARENTHETICAL = /\s*\([^)]*\)\s*$/;
const PARENTHETICAL_BODY = /\(([^)]+)\)\s*$/;
const NON_ALPHANUMERIC = /[^A-Za-z0-9]+/;
const UPPERCASE_LETTER = /[A-Z]/;
/** The older backend's device instruction, `Enter code: ABCD-EFGH`. */
const DEVICE_CODE_SENTENCE = /Enter code:\s*([A-Za-z0-9-]+)/;
const WWW_PREFIX = /^www\./;

/** The provider this app recommends to someone with nothing connected. */
export const RECOMMENDED_PROVIDER_ID = "radient";

/**
 * The rows onboarding shows before "More providers": the recommendation, the
 * two subscriptions most people already pay for, and one key provider so the
 * key route is visible without expanding anything (design § 5).
 *
 * THE KEY ROW IS GOOGLE NOW, not DeepSeek (first-run onboarding, D11/U7): the
 * one key provider a first-time user is shown should be one they recognise, and
 * Gemini is. DeepSeek, xAI and OpenRouter are named in the "More providers"
 * summary instead (`moreProvidersSummary`), so none of them is hidden behind an
 * unlabelled disclosure.
 */
export const FEATURED_PROVIDER_IDS = [
	"radient",
	"anthropic",
	"openai",
	"google",
] as const;

/**
 * The brands the "More providers" summary names, in order, when they are behind
 * it. The operator's list of providers that must stay easy to find (xAI,
 * OpenRouter, DeepSeek) leads; Google is featured above, so it is named here
 * only on a census where it is not.
 */
const MORE_PROVIDERS_NAMED = [
	"xai",
	"openrouter",
	"google",
	"deepseek",
	"mistral",
] as const;
const MORE_PROVIDERS_NAMED_LIMIT = 3;

/**
 * The group order the FULL PAGE renders, and the order the TUI's setup splash
 * mirrors: subscriptions, then API keys, then the local runtimes.
 */
export const PROVIDER_PAGE_GROUP_ORDER: ProviderGroup[] = [
	"subscription",
	"key",
	"local",
];

/**
 * The group order the ONBOARDING DIALOG renders, local runtimes first.
 *
 * WHICH GROUP LEADS DEPENDS ON THE SURFACE (design round 1, D1), and the reason
 * is the disclosure's own promise: the dialog's trigger names what is behind it,
 * and a group named first but rendered last is the shape that read as absent
 * under the dialog's footer. First-run is also exactly where a local model is a
 * real answer (no account, nothing to paste). The dialog is the only surface
 * whose heading promises a group by name, so the divergence is owned here rather
 * than being a new convention for the page.
 */
export const PROVIDER_DIALOG_GROUP_ORDER: ProviderGroup[] = [
	"local",
	"subscription",
	"key",
];

/**
 * What the "More providers" disclosure says is behind it (first-run onboarding,
 * D11): `More providers: xAI, OpenRouter, DeepSeek, local models and 6 more`.
 *
 * DERIVED FROM THE ROWS IT HIDES, never written as a literal, so it cannot name a
 * provider that is not there or under-count the ones that are: the names are the
 * rows' own brands, "local models" appears only when the local group is
 * non-empty, and the count is exactly the cloud rows not otherwise named.
 *
 * THE NAMES FOLLOW THE RENDERED ORDER (design round 2, D8). The caller passes the
 * group order it is about to paint, so a trigger that leads with the local
 * runtimes names them first (`local models, xAI, OpenRouter ...`) instead of
 * promising brands that sit several hundred pixels below the fold. Within a cloud
 * group the names keep MORE_PROVIDERS_NAMED's order - the operator's
 * must-stay-findable list - rather than the registry's row order, because that
 * list is the promise the trigger is making.
 */
export function moreProvidersSummary(
	rest: {
		subscription: DesktopProvider[];
		key: DesktopProvider[];
		local: DesktopProvider[];
	},
	order: ProviderGroup[] = PROVIDER_PAGE_GROUP_ORDER,
): string {
	const cloud = [...rest.subscription, ...rest.key];
	const parts: string[] = [];
	let named = 0;
	for (const group of order) {
		if (group === "local") {
			/*
			 * The group as ONE phrase: it is five runtime rows, and the trigger has
			 * no room for "LM Studio, Ollama, vLLM, ..." - the disclosure names them
			 * row by row.
			 */
			if (rest.local.length > 0)
				parts.push(t("ui.providers.provider_catalog.local_models"));
			continue;
		}
		const bucket = rest[group];
		for (const id of MORE_PROVIDERS_NAMED) {
			if (named >= MORE_PROVIDERS_NAMED_LIMIT) break;
			const provider = bucket.find((row) => row.id === id);
			if (!provider) continue;
			parts.push(brandOf(provider));
			named += 1;
		}
	}
	const others = cloud.length - named;
	/*
	 * THE SEPARATOR IS THE LOCALE'S, THE "AND" IS THE CATALOGUE'S. Both sentences
	 * below spell their own conjunction in each translation ("{providers} and
	 * {last}", "{providers} اور {last}"), so the code supplies only the comma
	 * between the leading names - `listSeparator`, not `formatList`, which would
	 * add a second "and" where CLDR's narrow list uses a word (hi, es). A literal
	 * ", " here put a Latin comma inside the Urdu onboarding sentence (i18n
	 * census N3); en stays byte-identical.
	 */
	const separator = listSeparator();
	if (parts.length === 0)
		return t("ui.providers.provider_catalog.more_providers");
	if (others > 0)
		return t("ui.providers.provider_catalog.more_providers_and", {
			providers: parts.join(separator),
			count: others,
		});
	if (parts.length === 1)
		return t("ui.providers.provider_catalog.more_providers_variant_41", {
			provider: parts[0],
		});
	return t("ui.providers.provider_catalog.more_providers_and_variant_42", {
		providers: parts.slice(0, -1).join(separator),
		last: parts[parts.length - 1],
	});
}

/** "Anthropic (Claude Pro/Max)" -> "Anthropic"; a name without one is kept. */
export function brandOf(provider: {
	name: string;
	id?: string;
	brand?: string;
}): string {
	/*
	 * The backend's own brand first (the census's `brand` field, `provider_brand`
	 * in the provider registry): it is the one answer both hosts read, and the
	 * derivation below is its documented fallback for rows an older backend
	 * sends without one.
	 */
	const explicit = provider.brand?.trim();
	if (explicit) return explicit;
	// A registry entry whose display name carries the PLAN rather than the brand
	// ("QwenCloud Token Plan"): the plan is the method, and this string is used
	// as a brand in the list, the tabs and the success sentence. Fallback-only
	// now that the backend can say so itself; delete after two releases.
	const override = provider.id ? BRAND_OVERRIDES[provider.id] : undefined;
	if (override) return override;
	const stripped = provider.name.replace(TRAILING_PARENTHETICAL, "").trim();
	return stripped || provider.name;
}

/**
 * Brands whose registry display name is not the brand alone, keyed by id.
 *
 * One entry, and it is not cosmetic: "QwenCloud Token Plan" as a brand produced
 * "Sign in with your QwenCloud Token Plan account" and a tile reading "QT"
 * beside a tab that also says "Token Plan".
 */
const BRAND_OVERRIDES: Record<string, string> = {
	"alibaba-token-plan": "QwenCloud",
};

/** The parenthetical of a registry label, when it has one. */
function qualifierOf(label: string): string | null {
	const match = PARENTHETICAL_BODY.exec(label);
	return match ? match[1].trim() : null;
}

/**
 * Method names in the user's words, for the methods whose registry label is a
 * mechanism. Keyed by `method_id`, which the backend guarantees is stable.
 * Anything absent falls back to the label's own qualifier, then to the kind.
 */
// Resolve labels on demand: the same provider rows survive a live language change.
const methodNames = (): Record<string, string> => ({
	anthropic: t("ui.providers.provider_catalog.claude_subscription"),
	openai: t("ui.providers.provider_catalog.chatgpt_subscription"),
	"openai-device": t("ui.providers.provider_catalog.chatgpt_with_a_code"),
	radient: t("ui.providers.provider_catalog.browser_sign_in"),
	// OpenRouter's account sign-in is a browser OAuth flow (credits balance, not
	// a flat plan), named by its mechanism like Radient and Z.AI so the tab never
	// repeats the row's brand (D4) or collides with the primary action.
	openrouter: t("ui.providers.provider_catalog.browser_sign_in"),
	// Kimi's default sign-in is an RFC 8628 code flow (`kind: "device"`), beside
	// WeChat sign-in and API key: name the mechanism, not the retired "Moonshot
	// account" label that contradicted a row titled "Kimi".
	kimi: t("ui.providers.provider_catalog.sign_in_with_a_code"),
	"xai-oauth": t("ui.providers.provider_catalog.supergrok_account"),
	"zai-oauth": t("ui.providers.provider_catalog.browser_sign_in"),
	"alibaba-token-plan-oauth": t(
		"ui.providers.provider_catalog.token_plan_account",
	),
});

/**
 * One method's tab label. Never repeats the provider's name, so the tab and the
 * primary button below it can never share an accessible name (design D4).
 */
export function methodName(method: ProviderMethod): string {
	if (method.kind === "api_key")
		return t("ui.providers.provider_catalog.api_key");
	// Amazon Bedrock's structured method: profiles, SSO, access keys or the
	// default chain, all behind one tab (bedrock design §10 Slice B).
	if (method.kind === "aws") return t("ui.providers.bedrock.method_aws");
	const named = methodNames()[method.method_id];
	if (named) return named;
	const qualifier = qualifierOf(method.label);
	if (qualifier) return qualifier;
	return method.kind === "device"
		? t("ui.providers.provider_catalog.sign_in_with_a_code")
		: t("ui.providers.provider_catalog.sign_in");
}

/**
 * The one sentence under the primary action, saying what the method uses.
 * The browser's destination is appended by the caller once `auth_url` is
 * known, because naming a domain before the backend has chosen one is a guess.
 */
/*
 * One line per method, and the SUBSCRIPTION half of the app now says what it
 * costs relative to the other half. The two choices this panel offers are two
 * different billings - a plan the user already pays for, or a key billed per use
 * - and only the plan side was described at all: a reader could not tell whether
 * adding a key charged them again (UX round 1 U8).
 */
const methodBlurbs = (): Record<string, string> => ({
	anthropic: t("ui.providers.provider_catalog.use_your_claude_pro_or_max_plan"),
	openai: t("ui.providers.provider_catalog.use_your_chatgpt_plus_or_pro_plan"),
	"openai-device": t(
		"ui.providers.provider_catalog.use_your_chatgpt_plan_signing_in_with",
	),
	radient: t(
		"ui.providers.provider_catalog.one_browser_sign_in_nothing_to_paste",
	),
	// OpenRouter bills against prepaid credits per model use; say so before the
	// reader commits, so a gateway balance is never mistaken for a flat plan (U8).
	openrouter: t("ui.providers.provider_catalog.openrouter_blurb"),
	kimi: t("ui.providers.provider_catalog.kimi_blurb"),
});

export function methodBlurb(
	method: ProviderMethod,
	provider: { name: string; brand?: string; id?: string },
): string {
	// API keys never "sign in with your account": name key storage and per-use
	// billing, the same sentence the key form's own help line states.
	if (method.kind === "api_key") {
		return t(
			"ui.providers.provider_detail.stored_encrypted_on_this_computer_billed_per",
			{ brand: brandOf(provider) },
		);
	}
	const blurb = methodBlurbs()[method.method_id];
	if (blurb) return blurb;
	if (method.kind === "aws") return t("ui.providers.bedrock.method_aws_blurb");
	if (method.kind === "device")
		return t("ui.providers.provider_catalog.sign_in_to_your_account_with_a", {
			brand: brandOf(provider),
		});
	return t("ui.providers.provider_catalog.sign_in_with_your_account", {
		brand: brandOf(provider),
	});
}

/** Two letters for the row's tile: word initials, inner capitals, or a prefix. */
export function monogramOf(brand: string): string {
	const words = brand.split(NON_ALPHANUMERIC).filter(Boolean);
	if (words.length >= 2) return `${words[0][0]}${words[1][0]}`.toUpperCase();
	const word = words[0] ?? brand;
	const inner = UPPERCASE_LETTER.exec(word.slice(1));
	if (inner) return `${word[0]}${inner[0]}`.toUpperCase();
	/*
	 * TWO uppercase letters, one rule for the whole tile row: the fallback used to
	 * keep the second letter lower-case, so the tiles read "Ol" (Ollama), "Go",
	 * "Ra" beside "OA", "DS", "XA" - and in the tile's face Ollama's "Ol" is
	 * indistinguishable from "OI" (design round 1 D8).
	 */
	return `${word[0]?.toUpperCase() ?? ""}${word[1]?.toUpperCase() ?? ""}`;
}

/** The three ways to get model access, in the order the page lists them. */
export type ProviderGroup = "subscription" | "key" | "local";

export const GROUP_HEADINGS: Record<ProviderGroup, string> = {
	get subscription() {
		return t("ui.providers.provider_catalog.use_a_subscription");
	},
	get key() {
		return t("ui.providers.provider_catalog.use_an_api_key");
	},
	get local() {
		return t("ui.providers.provider_catalog.run_models_on_this_computer");
	},
};

export function providerGroup(provider: DesktopProvider): ProviderGroup {
	if (provider.local) return "local";
	const signIn = provider.auth_methods.some(
		(method) => method.kind === "browser" || method.kind === "device",
	);
	return signIn ? "subscription" : "key";
}

/** The row's one action, named for what it does. */
export function rowActionLabel(provider: DesktopProvider): string {
	const group = providerGroup(provider);
	if (group === "local") return t("ui.providers.provider_catalog.set_up");
	if (group === "key") return t("ui.providers.provider_catalog.add_key");
	return t("ui.providers.provider_catalog.sign_in");
}

/** The row's meta line in the Add block: the method in plain words. */
export function addRowMeta(provider: DesktopProvider): string {
	const group = providerGroup(provider);
	if (group === "local")
		return t("ui.providers.provider_catalog.needs_running", {
			brand: brandOf(provider),
		});
	if (group === "key")
		return t("ui.providers.provider_catalog.paste_an_api_key");
	return t(
		"ui.providers.provider_catalog.sign_in_with_your_account_variant_93",
		{ account: accountNameOf(provider) },
	);
}

/**
 * The account a subscription sign-in uses, when the provider's own brand is not
 * what the user sees on the provider's page.
 *
 * A per-provider name rather than the method TAB label, because the two answer
 * different questions: the tab has to be unique inside its chooser ("Browser
 * sign-in" beside "API key"), while this sentence names the account the reader
 * has -- and "Sign in with your Browser sign-in account" is what reading the
 * tab produced (design round 1 of this implementation).
 */
const ACCOUNT_NAMES: Record<string, string> = {
	anthropic: "Claude",
	openai: "ChatGPT",
	// The product name on the row and the account the reader owns is Kimi (the
	// coding-plan host), not the company name "Moonshot" left from an old label.
	kimi: "Kimi",
	openrouter: "OpenRouter",
	xai: "SuperGrok",
	"xai-oauth": "SuperGrok",
	zai: "Z.AI",
	radient: "Radient",
	"alibaba-token-plan": "QwenCloud",
};

/** The account name for a provider, falling back to its brand. */
export function accountNameOf(provider: DesktopProvider): string {
	return ACCOUNT_NAMES[provider.id] ?? brandOf(provider);
}

/**
 * The title of a SUGGESTED onboarding row.
 *
 * The product a person pays for rather than the company that makes it: the
 * step's intro asks "Already pay for Claude or ChatGPT?", and a first-time user
 * who does was then handed rows titled "Anthropic" and "OpenAI", two names many
 * subscribers have never needed to know (onboarding audit U7). Only the
 * suggested block uses this. Everywhere else a row keeps `brandOf`, because the
 * settings list, the grouped "More providers" rows and the connected block name
 * the PROVIDER, whose key route ("Anthropic API key") is not a Claude plan.
 * A provider with no account name (Google) falls back to its brand unchanged.
 */
export function featuredRowTitle(provider: DesktopProvider): string {
	return accountNameOf(provider);
}

/**
 * Whether a row belongs in the Connected block.
 *
 * A cloud row is connected when it has a credential (the census's own facts,
 * the same predicate `hasConnectedProvider` uses). A local row has no
 * credential to have, and this list does not probe servers on render, so a
 * local runtime is listed as connected only when it is the configured
 * default -- the one local fact this page already holds without a network
 * round trip.
 */
export function isConnectedRow(
	provider: DesktopProvider,
	defaultHosting: string | null,
): boolean {
	if (provider.local || provider.credential_optional)
		return defaultHosting !== null && provider.id === defaultHosting;
	return provider.has_credential || provider.configured;
}

/** Connected rows: the default first, then alphabetical by brand. */
export function connectedRows(
	rows: DesktopProvider[],
	defaultHosting: string | null,
): DesktopProvider[] {
	return rows
		.filter((provider) => isConnectedRow(provider, defaultHosting))
		.sort((a, b) => {
			if (a.id === defaultHosting) return -1;
			if (b.id === defaultHosting) return 1;
			return brandOf(a).localeCompare(brandOf(b));
		});
}

/**
 * Product names and spellings a reader searches for that an older backend's
 * `search_aliases` may not carry yet (`kimi code` landed in the registry after
 * the first Kimi OAuth census shipped). Unioned with the wire aliases, never a
 * replacement, and never passed to `providerLogo`.
 */
const EXTRA_SEARCH_TERMS: Record<string, readonly string[]> = {
	kimi: ["kimi code", "kimi-code"],
	openrouter: ["open router"],
};

/** Whether a provider matches an already-normalised (trimmed, lower-case) query. */
export function matchesProviderSearch(
	provider: Pick<DesktopProvider, "id" | "name" | "search_aliases">,
	needle: string,
): boolean {
	if (!needle) return true;
	return [
		provider.name,
		provider.id,
		...provider.search_aliases,
		...(EXTRA_SEARCH_TERMS[provider.id] ?? []),
	]
		.join(" ")
		.toLowerCase()
		.includes(needle);
}

/** Rows not yet connected, grouped; the recommendation leads its group. */
export function addRowsByGroup(
	rows: DesktopProvider[],
	defaultHosting: string | null,
	query = "",
): Record<ProviderGroup, DesktopProvider[]> {
	const needle = query.trim().toLowerCase();
	const groups: Record<ProviderGroup, DesktopProvider[]> = {
		subscription: [],
		key: [],
		local: [],
	};
	for (const provider of rows) {
		if (isConnectedRow(provider, defaultHosting)) continue;
		if (needle && !matchesProviderSearch(provider, needle)) continue;
		groups[providerGroup(provider)].push(provider);
	}
	const lead = groups.subscription.findIndex(
		(provider) => provider.id === RECOMMENDED_PROVIDER_ID,
	);
	if (lead > 0) {
		const [row] = groups.subscription.splice(lead, 1);
		groups.subscription.unshift(row);
	}
	return groups;
}

/**
 * The connected row's meta line: how it is connected, then its model.
 *
 * THE SUBSCRIPTION ARM'S CLAIM IS PASSED IN, and the reason is the one this
 * whole page had to learn twice: the census's `has_credential`/`configured` are
 * facts about the credential STORE, and a grant the provider has stopped
 * accepting keeps both -- so a line that derives "Signed in" from them here
 * would state a working sign-in for a dead one, which is the chip's own incident
 * (`provider-labels.ts::loginState`, UX U1 on the chat session-issue PR). The
 * caller passes `providerReadiness(provider, claim).label`, which is what the
 * provider panel and the composer callout say, so one verdict cannot be spelled
 * two ways on one screen. It arrives as a string rather than a claim because
 * this module stays pure: no hooks, no DOM, which is what
 * `scripts/provider-catalog.test.mjs` pins it in Node for.
 *
 * `null` is the WITHHELD claim -- `loginClaim` answering that no reading has
 * answered yet that could support one -- and the line then states the model
 * alone, making no claim about the sign-in at all. A claim painted and then
 * corrected is the defect this input exists to close (design round 4, D12).
 * Returns `null` when there is nothing honest left to say, so a caller renders
 * no line rather than an empty claim.
 */
export function connectedRowMeta(
	provider: DesktopProvider,
	defaultModelName: string | null,
	signIn: string | null = t("ui.providers.provider_catalog.signed_in"),
): string | null {
	const group = providerGroup(provider);
	/*
	 * Amazon Bedrock's AWS connections sit in the key group (they bill per use)
	 * but are mostly NOT keys: a profile, an SSO sign-in or the default
	 * credentials. "API key saved" was wrong for all of those (QA round 1, Q1),
	 * so the row names the stored connection itself - the backend's label
	 * (`acme-dev · us-west-2`, `API key · us-east-1`), carried as `identity`
	 * when exactly one row is stored - or says an AWS connection is saved.
	 */
	const awsConnection = provider.auth_methods.some(
		(method) => method.kind === "aws",
	);
	const how = awsConnection
		? (provider.identity ?? t("ui.providers.bedrock.connection_saved_row"))
		: group === "local"
			? t("ui.providers.provider_catalog.on_this_computer")
			: group === "key"
				? t("ui.providers.provider_catalog.api_key_saved")
				: signIn;
	return [how, defaultModelName].filter(Boolean).join(" · ") || null;
}

/**
 * A model id's display name, from the one name source this page holds: the
 * provider's own suggestion. Any other id is shown as the id, which is what
 * the model settings select shows for it too.
 */
export function modelDisplayName(
	provider: Pick<DesktopProvider, "suggested_model"> | null | undefined,
	modelId: string | null | undefined,
): string | null {
	if (!modelId) return null;
	const suggested = provider?.suggested_model;
	if (suggested && suggested.id === modelId) return suggested.name;
	return modelId;
}

/**
 * The code a device flow asks the user to enter.
 *
 * A newer backend sends it as `user_code`; an older one only as the
 * `instructions` sentence ("Enter code: ABCD-EFGH"), which the panel used to
 * print inside a code box with a "Copy code" button that copied the whole
 * sentence (UX U4). Parsing that one fixed phrasing is the fallback.
 */
export function deviceCodeOf(operation: {
	user_code?: string | null;
	instructions: string | null;
}): string | null {
	if (operation.user_code) return operation.user_code;
	const match = DEVICE_CODE_SENTENCE.exec(operation.instructions ?? "");
	return match ? match[1] : null;
}

/** The host of a URL for prose ("We opened claude.ai"), or null. */
export function hostOf(url: string | null | undefined): string | null {
	if (!url) return null;
	try {
		return new URL(url).host.replace(WWW_PREFIX, "") || null;
	} catch {
		return null;
	}
}

/** Whole minutes left, rounded up, for "Link expires in N min". */
export function minutesLeft(expiresIn: number): number | null {
	return expiresIn > 0 ? Math.ceil(expiresIn / 60) : null;
}

/** The backend's own supersede sentence (`DesktopAuth.start`). */
export const SUPERSEDED_MESSAGE = "Replaced by a new sign-in.";

/** Body copy for a sign-in that ended without succeeding. */
export function unfinishedMessage(
	operation: { state: string; message: string },
	brand: string,
): string {
	if (operation.state === "expired")
		return operation.message ===
			"This sign-in is no longer available. Start again."
			? t("ui.providers.provider_catalog.this_sign_in_is_no_longer_available")
			: t("ui.providers.provider_catalog.the_sign_in_link_expired");
	if (operation.state === "cancelled") {
		if (operation.message === SUPERSEDED_MESSAGE)
			return t(
				"ui.providers.provider_catalog.a_newer_sign_in_replaced_this_one",
			);
		// Preserve backend-authored neutral browser-cancel copy (e.g.
		// `?error=access_denied` / `LoginDeniedError`) while keeping the
		// local Cancel button's generic `"Sign-in cancelled."` mapped to the
		// existing localized string.
		const trimmed = (operation.message ?? "").trim();
		if (trimmed && trimmed !== "Sign-in cancelled.") return trimmed;
		return t("ui.providers.provider_catalog.you_cancelled_sign_in");
	}
	return operation.message && operation.message !== "Sign-in failed."
		? operation.message
		: t("ui.providers.provider_catalog.didn_t_confirm_the_sign_in", { brand });
}
