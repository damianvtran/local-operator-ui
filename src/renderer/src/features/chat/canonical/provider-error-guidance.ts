/**
 * The one place the chat decides that a failure names a provider account the
 * reader can act on, and where that action goes.
 *
 * WHY THIS EXISTS. A run that dies because a provider refused the account - out
 * of credits, rate-limited into a wall, or holding a credential that no longer
 * works - renders as the harness's own incident line, and the line is where
 * the report used to stop. The reader is told what happened and left to find
 * the surface that fixes it. The settings page's provider grid is that surface,
 * and this module is how a chat row reaches it.
 *
 * STRUCTURED FIRST, TEXT SECOND, and the order is the property. An incident row
 * arrives carrying the harness's own classification (`category`) and the
 * provider its head names (`provider`), so those decide whenever they can. The
 * text families are the fallback for rows that carry no classification - a
 * notice, an `unknown` incident, an older backend - and they are deliberately
 * narrow: a matcher that fired on the word "credit" would decorate half the
 * transcript.
 *
 * The fallback families, each a text this product or its backend actually
 * produces:
 *  - "insufficient credits" - Radient's own 402 body (the runtime already
 *    classifies the same phrase for dictation, `transcription.py`);
 *  - "rate limit or quota" - the relayed provider refusal the runtime renders
 *    as a `rate-limit` incident;
 *  - "credit balance is too low" - Anthropic's wording for the same account
 *    state, quoted verbatim in `desktop-session-contract.ts`'s failure
 *    summary;
 *  - "sign in to Radient" - the desktop plane's own sentence for a missing or
 *    refused Radient credential.
 *
 * WHAT IT MUST TOLERATE. The runtime owns the incident text and may add
 * guidance of its own to it later. Nothing here reads that guidance, so the
 * affordance is exactly as present or absent as the failure classes above
 * decide, whatever prose sits around them.
 *
 * A RADIENT 402 IS NEVER A RATE LIMIT. Radient answers an account with no
 * balance as HTTP 402 "insufficient credits", and the runtime's classifier files
 * a relayed refusal under `rate-limit` when the relayed text also says "rate
 * limit or quota exceeded" - so the structured category alone rendered the
 * row as "rate-limit:" with a provider-settings button, which tells a reader
 * with an empty balance to back off. For a Radient-named row the TEXT marker for
 * the balance therefore outranks a `rate-limit` category (and only that one: an
 * `auth` or `network` category still decides, and a non-Radient rate limit is
 * untouched). `radientOutOfCredits` is the single predicate; the row's label,
 * headline and account-aware guidance all key on it.
 *
 * WHERE EACH CLASS LANDS. Sign-in failures point at the providers surface with
 * Radient preselected; Radient billing failures point at the ACCOUNT section,
 * where the balance, the verify-to-claim callout and the console's billing
 * entry live (UX round 1, U3); every other failure points at the providers
 * surface - the one in-app place that can act on it without assuming an
 * account this app does not manage.
 */

import { t } from "@shared/i18n";

/** The affordance a classified failure earns, and where it opens. */
export type ProviderErrorAction = {
	/** The action's own words. */
	label: string;
	/** The settings deep link to open. */
	to: string;
};

/*
 * The settings deep links, written as LITERALS so
 * `scripts/settings-section-routes.test.mjs` can bind the section against the
 * settings page's own refs, and so the `provider=` parameter preselects the
 * Radient row in the grid exactly the way `/login radient` does.
 *
 * `RADIENT_ACCOUNT_SETTINGS` is the ACCOUNT section, not the providers grid,
 * and the split is the remedy's own geography (UX round 1, U3): an out-of-
 * credits failure is repaired where the balance, the verify-to-claim callout
 * and the console's billing entry live - the provider grid only signs a
 * provider in. The sign-in class keeps the grid because that is exactly where
 * signing in happens.
 */
const PROVIDER_SETTINGS = "/settings?section=providers";
const RADIENT_PROVIDER_SETTINGS =
	"/settings?section=providers&provider=radient";
const RADIENT_ACCOUNT_SETTINGS = "/settings?section=radient";

/** The desktop plane's sentinel sentence for a refused Radient credential. */
const RADIENT_SIGN_IN = /sign in to radient/i;

/** The out-of-credit family: failures whose remedy is the account's balance. */
const BILLING_TEXTS = [/insufficient credits/i, /credit balance is too low/i];

// Core also files capacity and overloaded responses under `rate-limit`.
// Its recovery hint mentions quota even when the provider never did. Inspect
// the failure itself, never that hint or a line of quoted diagnostic output.
const CAPACITY = /\b(?:overloaded(?:_error)?|capacity|HTTP (?:503|529))\b/i;
const HTTP_429 = /\bHTTP 429\b/i;
const LOCAL_QUOTA =
	/\b(?:disk|storage|filesystem|file system|space|volume|memory|cpu|project|resource) quota\b|\b(?:EDQUOT|QuotaExceededError)\b/i;
const RATE_LIMIT =
	/\b(?:rate[-_ ]limit(?:ed|ing|[_ ](?:error|exceeded|reached)| or quota)|too many requests|HTTP 429)\b/i;
const USAGE_LIMIT =
	/\b(?:insufficient_quota|exceeded your (?:current )?quota|usage limit (?:has been |was )?(?:exceeded|reached|exhausted))\b/i;
const QUOTA_VERDICT =
	/\bquota (?:has been |was )?(?:exceeded|reached|exhausted)\b/i;
const PROVIDER_CONTEXT = /\b(?:model|provider|API|tokens?)\b/i;

/**
 * Structured failure metadata emitted by core on a `session_incident` when
 * available (`details.provider_failure`). Older cores omit it completely, and
 * callers always treat every field as optional.
 */
export type ProviderFailureDetails = {
	provider?: string;
	model_id?: string;
	kind?: string;
	status?: number;
	switch_model_suggested?: boolean;
};

/**
 * The markers that say a RADIENT failure is the balance. "insufficient
 * credits" is the 402 body; "HTTP 402" is the status the runtime prefixes onto
 * a relayed refusal whose body was dropped. Both are tied to a Radient-named
 * row by the caller - a bare "402" in some other provider's text is not ours to
 * reinterpret.
 */
const RADIENT_BALANCE_TEXTS = [/insufficient credits/i, /\bHTTP 402\b/i];

/** Categories that are never model-switchable failures (stops, local/MCP/request/context/safety). */
const NON_SWITCHABLE_CATEGORIES = new Set([
	"mcp",
	"context-length",
	"context-limit",
	"content-filter",
	"reasoning-echo",
	"request",
	"cut-off",
	"aborted",
	"cancelled",
	"interrupted",
	"runtime-retired",
	"runtime-shutdown",
	"runtime-overdue",
	"disposed",
	"owner-lost",
]);

/** Structured `details.provider_failure.kind` values that represent switchable provider failures. */
const SWITCHABLE_FAILURE_KINDS = new Set([
	"rate-limit",
	"quota",
	"billing",
	"auth",
	"provider",
	"network",
	"timeout",
	"transient",
]);

/** Structured `details.provider_failure.kind` values that are explicitly non-switchable. */
const NON_SWITCHABLE_FAILURE_KINDS = new Set([
	"request",
	"aborted",
	"cancelled",
	"interrupted",
	"context-length",
	"context-limit",
	"content-filter",
	"reasoning-echo",
	"mcp",
	"cut-off",
]);

const INCIDENT_HEAD_PREFIX =
	/^\[session incident(?:\s*\([^)]*\))?\]\s*[^:\n]{1,40}:\s*/i;
const INCIDENT_HEAD_WITH_PROVIDER = /^\[session incident\s*\([^)\s][^)]*\)\]/i;
const MCP_FAILURE =
	/^(?:mcp server\b|mcp authorization\b)|\bmcp authorization failed\b/i;
const INVALID_REQUEST =
	/^(?:invalid request\b|bad request\b)|\bHTTP 400\b|\binvalid_request_error\b/i;
const NON_REQUEST_STOP =
	/^(?:interrupted|aborted|cancelled|canceled|retired for an update|completed — runtime retired\/disposed|the turn was cut off)\b|\b(?:runtime-retired|runtime-shutdown|runtime-overdue|owner-lost)\b/i;
// Narrowed to input/prompt token counts so AWS Bedrock's ThrottlingException
// ("Too many tokens, please wait before trying again") stays switchable,
// matching core `local_operator/incidents.py` `CONTEXT_LENGTH_MARKERS`.
const CONTEXT_OVERFLOW =
	/\b(?:context length|context window|maximum context|prompt is too long|prompt is too large|input is too long|request too large|request was too large|input too large|input was too large|payload too large|request_too_large|too many (?:input tokens|tokens in prompt))\b/i;
const CONTENT_FILTER_OR_ECHO =
	/\b(?:content policy|content filter|safety system)\b|\breasoning_content\b.*\bmust be passed back\b/i;
const COMPACTION_NOTICE =
	/^(?:context compaction|compaction (?:failed|refused|did not run)|nothing to compact)\b/i;
const PROVIDER_SERVER_ERROR =
	/\b(?:HTTP 5\d\d|bad gateway|service unavailable|gateway timeout|internal server error|upstream\b|overloaded(?:_error)?|at capacity)\b/i;

/**
 * Rendered provider-failure labels from core (`ProviderError.__str__`).
 * Anchored to the start of the failure cause so ordinary prose mentioning the
 * words is never decorated.
 */
const RENDERED_PROVIDER_ERROR_LABEL =
	/^(?:transient provider error|provider timeout)(?:\s*\(HTTP \d{3}\))?(?::|\s|$)/i;
const SELF_ATTRIBUTED_PROVIDER_LABEL =
	/\b(?:failover exhausted for ['"][^'"]+['"]|no api key configured for provider ['"][^'"]+['"])/i;

type FailureClass = "sign-in" | "billing" | "quota" | "rate-limit";

/** Whether the row's head names Radient as the provider that failed. */
function namesRadient(provider: string | null | undefined): boolean {
	return (provider ?? "").split("/")[0]?.trim().toLowerCase() === "radient";
}

function failureCause(row: ProviderFailure): string {
	if (row.headline?.trim()) return row.headline.trim();
	const firstLine = row.text.split("\n", 1)[0].trim();
	return firstLine.replace(INCIDENT_HEAD_PREFIX, "").trim();
}

function hasProviderAttribution(row: ProviderFailure): boolean {
	if (row.provider?.trim()) return true;
	const pf = row.providerFailure;
	if (pf && (pf.provider?.trim() || pf.model_id?.trim())) return true;
	return INCIDENT_HEAD_WITH_PROVIDER.test(row.text);
}

/**
 * Whether a row is Radient refusing a request because the account has no
 * balance - from the harness's own `billing` class, or from the text marker when
 * the category says `rate-limit` (see the header) or says nothing.
 *
 * Deliberately NOT true for other categories: `auth`, `network`, `mcp` and the
 * rest are the classifier saying this failure is a different kind, and a quoted
 * "insufficient credits" inside their payload is some other error's words.
 */
export function radientOutOfCredits(row: {
	text: string;
	category?: string | null;
	provider?: string | null;
	providerFailure?: ProviderFailureDetails | null;
}): boolean {
	if (
		!namesRadient(row.provider) &&
		!namesRadient(row.providerFailure?.provider)
	)
		return false;
	if (row.category === "billing") return true;
	const open =
		row.category == null ||
		row.category === "unknown" ||
		row.category === "rate-limit";
	return open && RADIENT_BALANCE_TEXTS.some((marker) => marker.test(row.text));
}

/**
 * What the row says it is, given what it is: the ledger label and the headline.
 *
 * Only a Radient out-of-credits row is rewritten (`null` otherwise, so every
 * other row keeps the runtime's words untouched). The relayed label "rate limit
 * or quota exceeded" is the symptom of the misclassification, not a fact about
 * the account, so it is replaced by the cause; everything else the vendor said
 * (the status, the body) stays, because the reader may quote it to support. A
 * headline that never carried the rate-limit label (the `billing` class's own
 * "HTTP 402: insufficient credits") already reads correctly and is left alone.
 */
export function radientOutOfCreditsWording(row: {
	text: string;
	headline: string;
	category?: string | null;
	provider?: string | null;
	providerFailure?: ProviderFailureDetails | null;
}): { label: string; headline: string } | null {
	if (!radientOutOfCredits(row)) return null;
	const relayed = /rate limit or quota( exceeded)?\s*/i;
	if (!relayed.test(row.headline))
		return { label: "billing", headline: row.headline }; // i18n: ignore backend failure-class token shown in the ledger verb slot, like the relayed record.category it stands in for; the wire category vocabulary is not localized
	/*
	 * The relayed shape is `<label> (HTTP 402): <body>` (`ProviderError.render`
	 * in the runtime's `providers/failover.py`). The status and the body are the
	 * vendor's facts and survive in the same order; only the label is replaced.
	 */
	const rest = row.headline.replace(relayed, "").trim();
	const parts = /^\((HTTP \d{3})\):?\s*(.*)$/i.exec(rest);
	const body = (parts ? parts[2] : rest.replace(/^:\s*/, "")).trim();
	const status = parts ? ` (${parts[1]})` : "";
	return {
		label: "billing", // i18n: ignore backend failure-class token shown in the ledger verb slot, like the relayed record.category it stands in for; the wire category vocabulary is not localized
		headline: body
			? t("ui.chat.provider_error.headline.out_of_credits", { status, body })
			: t("ui.chat.provider_error.headline.out_of_credits_refused", { status }),
	};
}

/**
 * The action a row earns, or null when it earns none.
 *
 * The text fallback runs only where the row carries no classification of its
 * own (`null`/`undefined`) or one the classifier itself could not decide
 * (`unknown`): a category outside the set is the harness saying this failure
 * is a different kind, and the words of some OTHER error quoted inside its
 * payload are not this row's own cause.
 */
export type ProviderFailure = {
	/** The row's full text: its headline, and its detail when it has one. */
	text: string;
	/** The unwrapped failure, without the incident envelope or guidance. */
	headline?: string;
	/** The incident's classification, when the row is an incident. */
	category?: string | null;
	/** The `provider/model` an incident's head names, when it names one. */
	provider?: string | null;
	/** Optional structured failure evidence carried on `session_incident` details. */
	providerFailure?: ProviderFailureDetails | null;
};

/** One classifier for the explanation, the settings link and in-chat recovery.
 * Only call for failures, not ordinary conversation or quoted tool output. */
export function providerFailureClass(
	row: ProviderFailure,
): FailureClass | null {
	if (row.category === "auth") return "sign-in";
	if (row.category === "billing" || radientOutOfCredits(row)) return "billing";
	const cause = row.headline ?? row.text.split("\n", 1)[0];
	if (row.category === "quota")
		return !HTTP_429.test(cause) && LOCAL_QUOTA.test(cause) ? null : "quota";
	const typedLimit = row.category === "rate-limit";
	if (row.category != null && row.category !== "unknown" && !typedLimit)
		return null;

	if (!typedLimit) {
		if (RADIENT_SIGN_IN.test(cause)) return "sign-in";
		if (BILLING_TEXTS.some((pattern) => pattern.test(cause))) return "billing";
	}
	// A provider's HTTP 429 can itself name a project quota or capacity.
	if (
		!HTTP_429.test(cause) &&
		(LOCAL_QUOTA.test(cause) || CAPACITY.test(cause))
	)
		return null;
	if (USAGE_LIMIT.test(cause)) return "quota";
	if (RATE_LIMIT.test(cause)) return "rate-limit";
	// An unqualified quota verdict can be a local compaction or storage error.
	if (
		QUOTA_VERDICT.test(cause) &&
		(typedLimit || row.provider || PROVIDER_CONTEXT.test(cause))
	)
		return "quota";
	return typedLimit ? "rate-limit" : null;
}

/**
 * Whether a failure notice represents a provider/model failure where switching
 * the chat session's model is a helpful recovery action (when the pane itself
 * is writable).
 *
 * Deliberately decoupled from `providerErrorGuidance`: an upstream 502 or a
 * provider-attributed timeout warrants offering `Switch model` even when no
 * settings destination applies, while non-request stops, MCP auth failures,
 * context overflows, invalid requests, compaction notices, and unattributed
 * network/prose errors must never render a model-switch CTA.
 */
export function canSwitchModelOnNotice(row: ProviderFailure): boolean {
	const category = row.category?.trim().toLowerCase() || null;
	const cause = failureCause(row);
	const pf = row.providerFailure ?? null;
	const pfKind = pf?.kind?.trim().toLowerCase() || null;

	// Explicit non-switchable categories and structured opt-outs always win.
	if (category && NON_SWITCHABLE_CATEGORIES.has(category)) return false;
	if (pf?.switch_model_suggested === false) return false;
	if (pfKind && NON_SWITCHABLE_FAILURE_KINDS.has(pfKind)) return false;

	// Guard against misfiled non-switchable failures (e.g., an MCP 401 filed
	// under `auth`, a local disk quota filed under `rate-limit`, or a stop /
	// compaction notice).
	if (MCP_FAILURE.test(cause)) return false;
	if (NON_REQUEST_STOP.test(cause)) return false;
	if (COMPACTION_NOTICE.test(cause)) return false;
	if (!HTTP_429.test(cause) && LOCAL_QUOTA.test(cause)) return false;

	// Structured provider account/limit categories always support switching model
	// (checked before INVALID_REQUEST so e.g. Anthropic's HTTP 400 "credit balance
	// is too low" filed under `billing` remains switchable).
	if (
		category === "rate-limit" ||
		category === "quota" ||
		category === "billing" ||
		category === "auth"
	) {
		return true;
	}

	// Reject non-switchable context/content failures before `provider`/`network`
	// and before text fallbacks: core's `provider` ("upstream") and `network`
	// ("timeout") rules outrank `content-filter`, so an upstream safety refusal
	// can arrive under `provider`.
	if (CONTEXT_OVERFLOW.test(cause) || CONTENT_FILTER_OR_ECHO.test(cause)) {
		return false;
	}

	// For uncategorized / `unknown` rows, out-of-credits wording (such as
	// Anthropic's HTTP 400 "credit balance is too low") is a billing failure
	// even though its HTTP status is 400, so recognize it ahead of
	// INVALID_REQUEST. Scoped to null/`unknown` so a bare `network` row quoting
	// "insufficient credits" still stays excluded unless provider-attributed.
	if (
		(category === null || category === "unknown") &&
		BILLING_TEXTS.some((pattern) => pattern.test(cause))
	) {
		return true;
	}

	// Reject HTTP 400 / invalid request errors before `provider`/`network`
	// categories as well: core has no `request` rule, so an HTTP 400 mentioning
	// "timeout" or "upstream" lands under `network` or `provider`.
	if (INVALID_REQUEST.test(cause)) return false;

	const attributed = hasProviderAttribution(row);
	const renderedLabel = RENDERED_PROVIDER_ERROR_LABEL.test(cause);
	const selfAttributedLabel = SELF_ATTRIBUTED_PROVIDER_LABEL.test(cause);
	const structuredSwitchable =
		pf?.switch_model_suggested === true ||
		(pfKind !== null && SWITCHABLE_FAILURE_KINDS.has(pfKind));

	// Server-side provider outages and network/timeout failures require
	// provider/model attribution (or a rendered provider-failure label /
	// structured provider_failure) so bare network or prose notices stay clean.
	if (category === "provider" || category === "network") {
		return (
			attributed || renderedLabel || selfAttributedLabel || structuredSwitchable
		);
	}

	// Any other known category outside the switchable set is excluded.
	if (category !== null && category !== "unknown") return false;

	if (structuredSwitchable) return true;
	if (providerFailureClass(row) !== null) return true;
	if (selfAttributedLabel) return true;
	if (renderedLabel && attributed) return true;
	if (attributed && PROVIDER_SERVER_ERROR.test(cause)) return true;

	return false;
}

export function providerErrorGuidance(
	row: ProviderFailure,
): ProviderErrorAction | null {
	const failure = providerFailureClass(row);
	if (failure === null) return null;
	const radientNamed =
		namesRadient(row.provider) ||
		namesRadient(row.providerFailure?.provider) ||
		RADIENT_SIGN_IN.test(row.text);
	/*
	 * "Sign in to Radient" is only true when the failure is Radient's; every
	 * other sign-in failure (an OAuth provider that refused its refresh token,
	 * say) gets the surface named rather than a specific account assumed.
	 */
	if (failure === "sign-in" && radientNamed)
		return {
			label: t("ui.chat.provider_error.action.sign_in_radient"),
			to: RADIENT_PROVIDER_SETTINGS,
		};
	/*
	 * The billing class lands on the account section when the failure is
	 * Radient's: that surface carries the balance, the verify-to-claim callout
	 * and the console's own billing entry, while the provider grid carries only
	 * sign-in (UX round 1, U3). A non-Radient balance failure is that provider's
	 * billing, which no surface of this app can top up, so the grid stays the
	 * honest in-app destination.
	 */
	if (failure === "billing" && radientNamed)
		return {
			label: t("ui.chat.provider_error.action.open_radient_account"),
			to: RADIENT_ACCOUNT_SETTINGS,
		};
	return providerSettingsAction(radientNamed);
}

export function providerSettingsAction(
	radientNamed = false,
): ProviderErrorAction {
	return {
		label: t("ui.chat.provider_error.action.open_provider_settings"),
		to: radientNamed ? RADIENT_PROVIDER_SETTINGS : PROVIDER_SETTINGS,
	};
}
