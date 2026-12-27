/**
 * The `/usage` view's arithmetic, ported from the TUI panel.
 *
 * Every rule in this file already exists in Python and is the SOURCE OF TRUTH
 * for what the numbers mean:
 *
 *   local_operator/tui/widgets/usage_panel.py   — formatting, tally, binding
 *   local_operator/providers/usage.py           — `UsageAmount.fraction()`,
 *                                                 `.status()`, `UNIT_LABELS`,
 *                                                 `UsageLimit.resets_in_ms()`
 *
 * It is React-free on purpose. These are the rules a reviewer has to be able
 * to check against their Python originals without reading JSX, and the rules
 * `scripts/usage-view.test.mjs` asserts — a port whose only check is "the
 * story looks right" drifts from its source the first time either side is
 * edited. If you change anything here, change it there too, or you have
 * invented a second answer to a question that already had one.
 *
 * The data shape is `GET /v1/desktop/usage` as the route actually sends it
 * (`dataclasses.asdict(UsageReport)` plus `age_ms` and `state`), documented in
 * `docs/evidence/chat-usage/SPEC.md`.
 */

import { t } from "../../../../../i18n";
import {
	META_MUSE_ALLOWANCE_NOTE,
	META_MUSE_NO_OBSERVATION_NOTE,
	META_MUSE_PASSIVE_NOTE,
	META_MUSE_STALE_NOTE,
	type MetaMuseUsageNote,
	isMetaMuseUsageNote,
} from "./muse-usage-notes";

export type UsageUnit =
	| "usd"
	| "percent"
	| "tokens"
	| "requests"
	| "credits"
	| "unknown";

/** The consumed/remaining numbers for one window, as the vendor reported them. */
export type UsageAmount = {
	used: number | null;
	limit: number | null;
	remaining: number | null;
	/** Explicit 0..1 utilisation; takes precedence over anything derived. */
	used_fraction: number | null;
	unit: UsageUnit;
};

/** One quota window: an account-wide umbrella or a per-model cap. */
export type UsageLimit = {
	id: string;
	label: string;
	amount: UsageAmount;
	/** Free-form window name from the vendor ("five_hour", "weekly", …). */
	window: string;
	/** Vendor-stated status; `null` when it only published numbers. */
	status: string | null;
	resets_at: string | null;
	resets_at_ms: number | null;
	/** Model family for a per-model cap; `""` when the window is account-wide. */
	tier: string;
	/** True for the account-wide umbrella windows. */
	shared: boolean;
	/** Additive vendor eligibility, not an inference from wallet funding. */
	paid_fallback?: boolean;
	available?: boolean | null;
	supersedes_tiers?: boolean;
	unlimited?: boolean;
	/**
	 * Vendor-supplied composition for this row (period splits, own/team
	 * breakdowns), rendered as free-form display text under the row. `""` or
	 * absent when the fetcher has nothing to add; never parsed back.
	 */
	detail?: string;
	/** Optional localized tooltip explaining `detail`; absent or `""` renders no icon. */
	detail_hint?: string;
	/**
	 * Backend-computed run-out estimate (`providers/quota_runout.py`), or
	 * `null`/absent on older backends and when burn data is insufficient.
	 */
	quota_runout?: QuotaRunoutEstimate | null;
};

/**
 * Wire shape of `QuotaRunoutEstimate` (`dataclasses.asdict` on
 * `GET /v1/desktop/usage`). `surface` is the backend's single visibility
 * verdict: desktop reads it and formats `runout_at_ms - nowMs`, and never
 * re-derives burn rates, reset margins or Schmitt-trigger thresholds.
 */
export type QuotaRunoutEstimate = {
	window_key: string;
	kind: string;
	used_ratio: number;
	burn_per_hour: number;
	eta_seconds: number | null;
	runout_at_ms: number | null;
	time_until_reset_seconds: number | null;
	will_exhaust_before_reset: boolean;
	depleted: boolean;
	surface: boolean;
	as_of_ms: number;
	samples_used?: number;
	primary?: boolean;
};

/**
 * Backend-estimated spend run rate for the viewer's own key or own account spend.
 *
 * Estimated entirely in Python (`providers/usage.py`), which withholds the
 * object (`null` or absent) until its sample is sufficient and free of gaps.
 * The desktop renders `daily_usd` and `monthly_usd` verbatim — never deriving
 * one from the other — so both surfaces quote the same estimator's numbers.
 */
export type SpendRunRate = {
	daily_usd: number;
	monthly_usd: number;
	/** Whose spend was estimated: the API key's, or the signed-in user's own. */
	scope: "key" | "account";
	/** Opaque estimator provenance tag; never rendered raw in the UI. */
	basis: string;
	sample_days: number;
	as_of_ms: number;
};

/** One provider's quota state at one instant. */
export type UsageReport = {
	provider: string;
	fetched_at: number;
	limits: UsageLimit[];
	/** Only recognized provenance is displayable; Ultra uses structured fields instead. */
	notes: string | null;
	identity: string | null;
	consecutive_failures: number;
	usage_unavailable: boolean;
	next_probe_at_ms: number | null;
	credential_invalid: boolean;
	/** Server clock minus `fetched_at`, computed server-side. */
	age_ms: number;
	state: UsageState;
	/**
	 * Reset credits the vendor says are still on this login, or null/absent.
	 *
	 * `null` means the provider has no reset-credit product OR the payload
	 * omitted the field; `0` means the product exists and nothing is left. The
	 * distinction is why the chip is offered on this number and not on "not
	 * unavailable": a provider without the product must not grow an affordance
	 * that can only ever refuse.
	 */
	resets_available?: number | null;
	/**
	 * The stable ref of the credential this report was fetched with, or null.
	 *
	 * `identity` cannot do this job: it is a display label (email, then account
	 * id), and two legitimately stored logins can share one. A reset resolves to
	 * a credential ROW, so the request is built from this where the backend
	 * supplied it -- and an absent ref is what makes a report unspendable.
	 */
	credential_ref?: string | null;
	/**
	 * Additive backend-computed spend run rate, or null/absent when not reportable.
	 * Kept outside `limits` so window tallies and binding windows never count it.
	 */
	spend_run_rate?: SpendRunRate | null;
};

export type UsageState =
	| "available"
	| "partial"
	| "unavailable"
	| "reauth_required";

/** What `usage.get` resolves to. `fetched_at` is the server clock, epoch ms. */
export type UsagePayload = {
	reports: UsageReport[];
	source: "cached" | "live" | string;
	fetched_at: number;
	/** Core's credential-aware census; cached rows alone cannot see a cold login. */
	probe_available?: boolean | null;
};

// Mirrors providers/usage.py: a passive allowance is evidence from an ordinary
// serving reply, never a quota probe. Keep a finite vocabulary so diagnostics
// from other providers (or a malformed payload) cannot become user-facing copy.
export const MUSE_OBSERVATION_TTL_MS = 5 * 60 * 1000;

/**
 * Whether this report carries one of the backend's fixed Muse provenance
 * statements. The comparison set is the server vocabulary in
 * `muse-usage-notes.ts`, NOT `t()` output: `notes` is protocol data that the
 * route emits in English, and deciding behaviour from localized copy made the
 * same payload age differently in `en` than in `ru`/`es`.
 */
export const hasMuseAllowanceNote = (
	report: UsageReport,
): report is UsageReport & { notes: MetaMuseUsageNote } =>
	report.provider === "meta-muse" && isMetaMuseUsageNote(report.notes);

export const GOOGLE_AI_ULTRA_PROVIDER = "google-ai-ultra";

const hasUltraObservation = (report: UsageReport): boolean =>
	Number.isFinite(report.fetched_at) && report.fetched_at > 0;

const ultraMonthlyLimit = (
	report: UsageReport,
	nowMs: number,
): (UsageLimit & { resets_at_ms: number }) | undefined =>
	hasUltraObservation(report)
		? report.limits.find(
				(limit): limit is UsageLimit & { resets_at_ms: number } =>
					limit.shared &&
					limit.window === "monthly" &&
					limit.status === "exhausted" &&
					typeof limit.resets_at_ms === "number" &&
					Number.isFinite(limit.resets_at_ms) &&
					limit.resets_at_ms > nowMs,
			)
		: undefined;

/** Age an open pane without mutating the shared query payload or buying inference. */
export const currentUsageReport = (
	report: UsageReport,
	nowMs: number,
): UsageReport => {
	if (report.provider === GOOGLE_AI_ULTRA_PROVIDER && report.limits.length) {
		const monthly = ultraMonthlyLimit(report, nowMs);
		if (monthly && report.limits.length === 1) return report;
		if (monthly) return { ...report, limits: [monthly] };
		// Match core after rollover: a timed observation stops being current.
		// Clearing the stamp also keeps it from turning into a no-reset history.
		return {
			...report,
			fetched_at: 0,
			limits: [],
			state: report.state === "reauth_required" ? report.state : "unavailable",
		};
	}
	if (!hasMuseAllowanceNote(report) || report.state === "reauth_required")
		return report;
	const dated = Number.isFinite(report.fetched_at) && report.fetched_at > 0;
	const expired =
		report.notes === META_MUSE_PASSIVE_NOTE &&
		(!dated ||
			nowMs - report.fetched_at > MUSE_OBSERVATION_TTL_MS ||
			report.limits.some(
				(limit) =>
					typeof limit.resets_at_ms === "number" &&
					Number.isFinite(limit.resets_at_ms) &&
					limit.resets_at_ms <= nowMs,
			));
	if (report.notes === META_MUSE_PASSIVE_NOTE && !expired) return report;
	return {
		...report,
		limits: [],
		state: "unavailable",
		notes: expired
			? dated
				? META_MUSE_STALE_NOTE
				: META_MUSE_NO_OBSERVATION_NOTE
			: report.notes,
	};
};

/** The four words this view has a colour and a screen-reader phrase for. */
export type EffectiveStatus = "ok" | "warning" | "exhausted" | "unknown";

/**
 * What a row's status actually IS, which may be a word this view has never
 * heard of.
 *
 * `UsageLimit.effective_status()` is `self.status or self.amount.status()` — a
 * vendor word passes through verbatim, and `usage_cache.py` rehydrates
 * `status` straight from cached JSON, so the value is not constrained to the
 * four. Modelling it as `EffectiveStatus` was what let a vendor saying
 * `throttled` at 10% fall back to the DERIVED status and render as a healthy
 * green row: the view did not merely lack a colour for the word, it discarded
 * the word and asserted something the vendor never said.
 */
export type ReportedStatus = EffectiveStatus | (string & {});

/**
 * The ramp a status paints on. `_status_color()` in `usage_panel.py` maps
 * `ok`/`warning`/`exhausted` to their semantics and EVERYTHING ELSE — the
 * derived `unknown` and any unrecognised vendor word alike — to `dim`.
 *
 * Separating the tone from the word is what lets an unrecognised status keep
 * its own meaning (it is spoken verbatim, it is not counted as a healthy
 * window) while still being painted in a colour the view can honestly claim.
 */
export type StatusTone = "ok" | "warning" | "exhausted" | "dim";

/**
 * The three words that have a semantic colour. A lookup rather than a chain of
 * `===` because `ReportedStatus` includes `string`, which a comparison cannot
 * narrow away \u2014 the widened branch would still be `string`, not the literal.
 */
const TONED: Record<string, StatusTone> = {
	ok: "ok",
	warning: "warning",
	exhausted: "exhausted",
};

export const statusTone = (status: ReportedStatus): StatusTone =>
	TONED[status] ?? "dim";

/**
 * Human labels for each unit — `UNIT_LABELS` in `providers/usage.py`.
 *
 * `unknown` is deliberately empty: a currency with no entry (a CNY balance)
 * rides in the limit's label and prints as a bare number rather than wearing a
 * dollar sign it did not earn.
 */
export const UNIT_LABELS: Record<string, string> = {
	usd: "USD",
	percent: "%",
	get tokens() {
		return t("ui.chat.pickers.usage_view_model.tokens");
	},
	get requests() {
		return t("ui.chat.pickers.usage_view_model.requests");
	},
	get credits() {
		return t("ui.chat.pickers.usage_view_model.credits");
	},
	unknown: "",
};

/** The fraction at which a window starts being called out. `UsageAmount.status()`. */
export const WARNING_FRACTION = 0.85;

/**
 * How far behind the response's own stamp a report must fall to be called stale.
 *
 * `_stale_behind_ms()` in `usage_panel.py`: `USAGE_REPORT_TTL_MS * 1.25`, where
 * the TTL is 5 min (`providers/usage_cache.py`) and is jittered ±25%. Anchored
 * to the CACHE's freshness contract rather than to a display resolution,
 * because the background warmer only refreshes the ACTIVE provider — an idle
 * provider's numbers are SUPPOSED to be minutes old, and calling that stale
 * marked a healthy panel on 97% of opens, which burns the signal for the one
 * genuinely stuck account this view exists to surface.
 *
 * A failure streak alone is NOT staleness (SPEC rule 10): a 429 after a fresh
 * confirmation does not change what the numbers say or when they were
 * confirmed, so `consecutive_failures > 0` must not produce a note.
 */
export const STALE_BEHIND_MS = 5 * 60_000 * 1.25;

/**
 * Best-effort consumed fraction 0..1, or null when unmeasurable.
 * `UsageAmount.fraction()`. Never guesses: a window with nothing to divide
 * returns null and renders as "not reported", not as zero (SPEC rule 4).
 */
export const fractionOf = (amount: UsageAmount): number | null => {
	if (amount.used_fraction !== null) return amount.used_fraction;
	if (amount.used !== null && amount.limit && amount.limit > 0)
		return amount.used / amount.limit;
	if (
		amount.used !== null &&
		amount.remaining !== null &&
		amount.used + amount.remaining > 0
	)
		return amount.used / (amount.used + amount.remaining);
	return null;
};

/** ok / warning / exhausted / unknown from the fraction. `UsageAmount.status()`. */
export const statusOf = (amount: UsageAmount): EffectiveStatus => {
	const fraction = fractionOf(amount);
	if (fraction === null) return "unknown";
	if (fraction >= 1) return "exhausted";
	if (fraction >= WARNING_FRACTION) return "warning";
	return "ok";
};

/**
 * The status a row renders with: the vendor's own word when it published one,
 * otherwise the derived one. `UsageLimit.effective_status()`, which is exactly
 * `self.status or self.amount.status()`.
 *
 * The word is returned VERBATIM, including one this view has no colour for.
 * An earlier version normalised anything outside the four known words back to
 * the DERIVED status, which is not "fall back to unknown" but "pretend the
 * vendor said nothing": a vendor reporting `throttled` at 10% of its cap
 * rendered as a healthy green `within limit` row and was counted as healthy in
 * the tally. The colour problem is real and is solved where colour is chosen
 * (`statusTone` paints any unrecognised word on the `dim` ramp, as
 * `_status_color()` does), not by discarding the vendor's answer here.
 *
 * An empty string is not a stated status: Python's `or` treats `""` as absent
 * and derives, so the falsy check has to match rather than merely testing for
 * `null`.
 */
export const effectiveStatus = (limit: UsageLimit): ReportedStatus =>
	limit.status ? limit.status : statusOf(limit.amount);

/** Milliseconds until the window rolls over, or null when unknown or past. */
export const resetsInMs = (limit: UsageLimit, nowMs: number): number | null => {
	if (limit.resets_at_ms === null) return null;
	const remaining = limit.resets_at_ms - nowMs;
	return remaining > 0 ? Math.trunc(remaining) : null;
};

/**
 * Cached run-out estimates older than 30 minutes stop painting risk copy even
 * if `nowMs` has not passed the window reset. Mirrors `MAX_ESTIMATE_AGE_MS` in
 * `providers/quota_runout.py` (and `RUNOUT_MAX_AGE_MS` on mobile) — the wire
 * estimate carries `as_of_ms` rather than the constant, so this bound is the
 * one number renderers must keep in step with core.
 */
export const QUOTA_RUNOUT_MAX_AGE_MS = 30 * 60_000;

/** Clock-skew allowance on `as_of_ms` and grace before a past run-out hides. */
const RUNOUT_CLOCK_SKEW_MS = 5 * 60_000;

/**
 * Milliseconds until projected quota run-out when the backend says this row is
 * a live surface risk, else `null`. Pure clock arithmetic only: no burn rate,
 * `eta_seconds` or reset comparison is derived here. Paid fallbacks and
 * unlimited windows never exhaust subscription quota, and degraded or
 * unavailable/invalid-credential reports must not project current burn onto
 * stale or non-reporting usage numbers (mirrors core's `unavailable` input to
 * `_surface_freshness_ok`). Clamped to at least one minute so the compact
 * countdown never prints `""`.
 */
export const quotaRunoutRemainingMs = (
	limit: Pick<UsageLimit, "quota_runout" | "paid_fallback" | "unlimited">,
	nowMs: number,
	degraded = false,
	reportFlags?: Pick<
		UsageReport,
		"usage_unavailable" | "credential_invalid"
	> | null,
): number | null => {
	if (
		degraded ||
		reportFlags?.usage_unavailable ||
		reportFlags?.credential_invalid ||
		limit.paid_fallback ||
		limit.unlimited
	)
		return null;
	const est = limit.quota_runout;
	if (!est || typeof est !== "object") return null;
	if (est.surface !== true || est.depleted === true) return null;
	if (
		typeof est.runout_at_ms !== "number" ||
		!Number.isFinite(est.runout_at_ms)
	) {
		return null;
	}
	if (typeof est.as_of_ms !== "number" || !Number.isFinite(est.as_of_ms)) {
		return null;
	}
	const ageMs = nowMs - est.as_of_ms;
	if (ageMs > QUOTA_RUNOUT_MAX_AGE_MS || ageMs < -RUNOUT_CLOCK_SKEW_MS) {
		return null;
	}
	const remainingMs = est.runout_at_ms - nowMs;
	if (remainingMs <= -RUNOUT_CLOCK_SKEW_MS) return null;
	return Math.max(60_000, remainingMs);
};

/** Trailing zeros (and a bare point) in a mantissa, which `%g` does not print. */
const MANTISSA_ZEROS = /\.?0+$/;

/**
 * The exact value of a finite double, as sign plus a rational `mantissa/2^n`.
 *
 * Every formatter below rounds THIS rather than a decimal string or a scaled
 * float, and that is the whole design of this section. A double is an exact
 * binary rational; the question "is the discarded tail more than half" has one
 * right answer, and Python's format spec answers it from that exact value. Any
 * mechanism that first turns the number into a shorter decimal has already
 * thrown the tail away and can only guess.
 *
 * Two mechanisms were tried and rejected here, both of which LOOK correct:
 *
 *   - `toFixed(20)` plus `BigInt`, which this replaces. `toFixed` returns
 *     EXPONENTIAL notation at `|v| >= 1e21`, so `BigInt` was handed `1e+2100`
 *     and threw a `SyntaxError` mid-render, inside `providerBlocks`, with no
 *     error boundary between it and the dialog — the whole view unmounted. It
 *     was also silently wrong well below that threshold, because `toFixed(20)`
 *     caps at 20 fractional digits and 100 integer digits: a sweep found 2,334
 *     values where it printed a number off by 21 orders of magnitude.
 *   - `Intl.NumberFormat` with `roundingMode: "halfEven"`, the obvious
 *     candidate. It rounds the SHORTEST DECIMAL that round-trips to the double,
 *     not the double, so it disagrees with Python on ordinary money: `0.005`
 *     prints `0.00` where Python prints `0.01`, because the stored value is
 *     just above the half. Measured at 1,525 divergences over 6,039 amounts.
 *
 * The current mechanism was checked against the real `format_amount` over
 * 44,995 hostile values — every `%g` exponent boundary from 1e-320 to 1e308
 * both sides, every exact half at 0 and 2 places, denormals, and random
 * doubles drawn from raw bit patterns — with ZERO divergences, and it cannot
 * throw for any finite input.
 */
const FLOAT_BITS = new DataView(new ArrayBuffer(8));

type ExactFloat = { negative: boolean; mantissa: bigint; exponent: number };

const decompose = (value: number): ExactFloat => {
	FLOAT_BITS.setFloat64(0, value);
	const high = FLOAT_BITS.getUint32(0);
	const low = FLOAT_BITS.getUint32(4);
	const rawExponent = (high >>> 20) & 0x7ff;
	let mantissa = (BigInt(high & 0xfffff) << 32n) | BigInt(low);
	let exponent: number;
	if (rawExponent === 0) {
		// Subnormal: no implicit leading bit, and the exponent is pinned.
		exponent = -1074;
	} else {
		mantissa |= 1n << 52n;
		exponent = rawExponent - 1075;
	}
	return { negative: high >>> 31 === 1, mantissa, exponent };
};

/**
 * The value scaled by `10^places` and rounded half to even, exactly.
 *
 * Half-even is what `f"{v:.2f}"` and `f"{v:g}"` do and what `toFixed` and
 * `Math.round` do NOT: they round half away from zero, so the two languages
 * disagree on every exactly-representable half — Python prints `0.125` as
 * `0.12` and `12.5` as `12`, naive JS as `0.13` and `13`. That produced 125
 * rows where this view and the TUI quoted different numbers for one report.
 *
 * `places` may be negative, which is how `%g` rounds to a significant digit
 * left of the point.
 */
const scaledHalfEven = (
	value: number,
	places: number,
): { negative: boolean; digits: bigint } => {
	const { negative, mantissa, exponent } = decompose(value);
	let numerator = mantissa;
	let denominator = 1n;
	if (exponent >= 0) numerator <<= BigInt(exponent);
	else denominator <<= BigInt(-exponent);
	if (places >= 0) numerator *= 10n ** BigInt(places);
	else denominator *= 10n ** BigInt(-places);
	let digits = numerator / denominator;
	const remainder = numerator - digits * denominator;
	const twiceRemainder = remainder * 2n;
	// Past half always rounds up; exactly half goes to the even neighbour.
	if (
		twiceRemainder > denominator ||
		(twiceRemainder === denominator && digits % 2n === 1n)
	)
		digits += 1n;
	return { negative, digits };
};

/** Insert the decimal point into a digit string holding `places` decimals. */
const withPoint = (digits: string, places: number): string => {
	if (!places) return digits;
	const padded = digits.padStart(places + 1, "0");
	return `${padded.slice(0, padded.length - places)}.${padded.slice(padded.length - places)}`;
};

/**
 * Fixed-point formatting that rounds half to EVEN, as Python's format spec does.
 *
 * Python keeps the sign of a negative value that rounds to zero (`-0.49999`
 * at zero places is `-0`), so the sign is not suppressed on a zero result.
 */
const toFixedHalfEven = (value: number, places: number): string => {
	if (!Number.isFinite(value)) return String(value);
	const { negative, digits } = scaledHalfEven(value, places);
	const point = withPoint(digits.toString(), places);
	return negative ? `-${point}` : point;
};

/** `%g`'s significant-digit precision, and the exponent at which it flips form. */
const GENERAL_PRECISION = 6;

/**
 * `%g`: six significant digits, fixed or exponential.
 *
 * The ordering here is the fix for a real divergence. `%g` ROUNDS FIRST and
 * then decides which form to print, and an earlier version decided first from
 * `Math.log10` of the unrounded value: `999999.5 tokens` printed as
 * `1000000 tokens` where Python prints `1e+06 tokens`, because rounding to six
 * significant digits carries the value up across the `1e6` boundary that
 * selects exponential form. `tokens` and `requests` are real units and a
 * high-six-figure token count is ordinary, so that was a row where the desktop
 * view and the TUI quoted different strings for the same report.
 *
 * So the exponent is re-derived FROM THE ROUNDED DIGITS: round at the
 * estimated exponent, and if the carry made the digit string longer than the
 * precision, step the exponent and round again.
 */
const generalFormat = (value: number): string => {
	if (!Number.isFinite(value)) return String(value);
	if (value === 0) return Object.is(value, -0) ? "-0" : "0";
	let exponent = Math.floor(Math.log10(Math.abs(value)));
	let rounded = scaledHalfEven(value, GENERAL_PRECISION - 1 - exponent);
	/*
	 * `Math.log10` is itself approximate at the boundaries and the rounding can
	 * carry, so the estimate is corrected against the digit count it actually
	 * produced rather than trusted. Two corrections suffice — one for a wrong
	 * initial estimate, one for a carry the correction itself introduces — and
	 * the loop is bounded so a pathological value cannot spin.
	 */
	for (let attempt = 0; attempt < 2; attempt++) {
		const length = rounded.digits.toString().length;
		if (length === GENERAL_PRECISION) break;
		exponent += length - GENERAL_PRECISION;
		rounded = scaledHalfEven(value, GENERAL_PRECISION - 1 - exponent);
	}
	const sign = rounded.negative ? "-" : "";
	const raw = rounded.digits.toString();
	// `%g` switches to exponential outside [-4, precision).
	if (exponent < -4 || exponent >= GENERAL_PRECISION) {
		const mantissa = `${raw.slice(0, 1)}.${raw.slice(1)}`.replace(
			MANTISSA_ZEROS,
			"",
		);
		const expSign = exponent < 0 ? "-" : "+";
		// `%g` pads the exponent's digits to two.
		const expDigits = String(Math.abs(exponent)).padStart(2, "0");
		return `${sign}${mantissa}e${expSign}${expDigits}`;
	}
	const places = GENERAL_PRECISION - 1 - exponent;
	// `%g` does not print trailing zeros in the fraction.
	const point = places
		? withPoint(raw, places).replace(MANTISSA_ZEROS, "")
		: raw;
	return `${sign}${point}`;
};

/**
 * A percent for a row, without rounding a real reading down to nothing.
 * `_format_percent()` in `usage_panel.py`.
 *
 * Percent rows print integers because the vendors quote `2.0` and `100.0`, and
 * a trailing `.0` on every row costs width to say nothing. Kimi's monthly
 * window is the counter-example: it arrives as a ratio like `0.0006` — 0.06% —
 * and zero-places rounding renders that `0%`, which claims a window that has
 * started is untouched. Anything strictly between 0 and 1 prints `<1` so the
 * number stays honest and narrow; zero and whole percentages keep the integer
 * form. Half-even is preserved elsewhere (`toFixedHalfEven`) — this replaces
 * ONLY the zero-places rounding of a sub-1 value, never the rounding mode.
 */
export const formatPercentValue = (value: number): string => {
	if (value > 0 && value < 1) return "<1";
	return toFixedHalfEven(value, 0);
};

const withUnit = (value: number, unit: UsageUnit): string => {
	const label = UNIT_LABELS[unit] ?? unit;
	const text =
		unit === "usd"
			? toFixedHalfEven(value, 2)
			: unit === "percent"
				? // Percent rows are integers: the endpoints quote `2.0` and `100.0`,
					// and a trailing `.0` on every row costs width to say nothing.
					formatPercentValue(value)
				: generalFormat(value);
	if (!label) return text;
	// "%" is a suffix; every other label is a separate word.
	return label === "%" ? `${text}${label}` : `${text} ${label}`;
};

/**
 * The number for one row, or `""` when the amount carries none.
 * `format_amount()`.
 *
 * `used` first, then `remaining`, then `limit`, then an explicit fraction. A
 * remaining-only balance — what both account-balance fetchers report, since
 * neither vendor gives a limit to derive spend from — must still print its
 * number, or a row labelled "Balance" never says how much.
 */
export const formatAmount = (amount: UsageAmount): string => {
	const unit = amount.unit ?? "unknown";
	if (amount.used !== null) {
		// A used/limit pair in real units says more than the used half alone:
		// "$12.00" is meaningless without the cap it is drawn against, while a
		// percentage already carries its own denominator.
		if (unit !== "percent" && amount.limit)
			return `${withUnit(amount.used, unit)} / ${withUnit(amount.limit, unit)}`;
		return withUnit(amount.used, unit);
	}
	if (amount.remaining !== null)
		return t("ui.chat.pickers.usage_view_model.left", {
			withunit: withUnit(amount.remaining, unit),
		});
	if (amount.limit !== null)
		return t("ui.chat.pickers.usage_view_model.limit", {
			withunit: withUnit(amount.limit, unit),
		});
	if (amount.used_fraction !== null)
		// The number keeps main's sub-1 guard: a 0.06% window must read `<1`,
		// not `0`, which would claim a started window is untouched. Only the
		// copy around it is localized.
		return t("ui.chat.pickers.usage_view_model.used", {
			tofixedhalfeven: formatPercentValue(amount.used_fraction * 100),
		});
	return "";
};

/** What a row shows when the vendor reported no number at all. */
export const NOT_REPORTED = () =>
	t("ui.chat.pickers.usage_view_model.not_reported");

/** `format_amount` with the TUI's own fallback applied. */
export const amountText = (amount: UsageAmount): string =>
	formatAmount(amount) || NOT_REPORTED();

/**
 * `3h24m` / `2d11h` / `45m` — time until a window rolls over.
 * `format_countdown()`.
 *
 * Two units at most, largest first, the smaller dropped when zero. A countdown
 * is read at a glance to answer "wait, or switch model", and `3d11h47m`
 * answers that no better than `3d11h` while costing width.
 */
export const formatCountdown = (ms: number | null): string => {
	if (ms === null || ms <= 0) return "";
	const minutes = Math.trunc(ms / 60_000);
	if (minutes < 60) return `${Math.max(1, minutes)}m`;
	const hours = Math.trunc(minutes / 60);
	const remMinutes = minutes % 60;
	if (hours < 24) return remMinutes ? `${hours}h${remMinutes}m` : `${hours}h`;
	const days = Math.trunc(hours / 24);
	const remHours = hours % 24;
	return remHours ? `${days}d${remHours}h` : `${days}d`;
};

/**
 * `just now` / `3m ago` / `2h ago` / `4d ago` — how stale the numbers are.
 * `format_age()`.
 *
 * Sub-minute is `just now` because the exact second a report landed is never
 * the question; whether it predates the work being done is.
 */
export const formatAge = (ms: number): string => {
	const seconds = Math.max(0, ms / 1000);
	if (seconds < 60) return t("ui.chat.pickers.usage_view_model.just_now");
	const minutes = Math.trunc(seconds / 60);
	if (minutes < 60)
		return t("ui.chat.pickers.usage_view_model.m_ago", { minutes: minutes });
	const hours = Math.trunc(minutes / 60);
	return hours < 24
		? t("ui.chat.pickers.usage_view_model.h_ago", { hours: hours })
		: t("ui.chat.pickers.usage_view_model.d_ago", {
				trunc: Math.trunc(hours / 24),
			});
};

/**
 * The window closest to stopping this account, or null. `binding_limit()`.
 *
 * ACCOUNT-WIDE windows win over per-model ones regardless of fill: a model
 * family capped at 100% stops that family, while a shared window at 80% is the
 * one throttling every request, and calling the tier row "binding" would tell
 * a user to stop working when they only needed to change model. Ordering is
 * the Python's tuple compare `(shared, fraction)`.
 */
/**
 * Presentation equivalent of UsageLimit.paid_usable(), never a routing decision.
 * Measured fraction wins over positive wallet funding; only explicit vendor
 * eligibility unlocks a paid alternative. Older payloads omit these additive
 * flags and retain the original included-quota presentation.
 */
export const paidUsable = (limit: UsageLimit): boolean => {
	if (!limit.paid_fallback || limit.available !== true) return false;
	if (limit.unlimited) return true;
	const fraction = fractionOf(limit.amount);
	if (fraction !== null)
		return Number.isFinite(fraction) && fraction >= 0 && fraction < 1;
	const remaining = limit.amount.remaining;
	return remaining !== null && Number.isFinite(remaining) && remaining > 0;
};

/** Included exhaustion is informational when explicitly eligible credit can serve. */
export const creditContinuation = (report: UsageReport): string => {
	const payable = report.limits.filter(paidUsable);
	const sharedExhausted = report.limits.some(
		(limit) =>
			!limit.paid_fallback &&
			limit.shared === true &&
			!limit.tier &&
			(fractionOf(limit.amount) ?? -1) >= 1,
	);
	const retainedTier =
		report.limits.some(
			(limit) => limit.tier && (fractionOf(limit.amount) ?? -1) >= 1,
		) && !payable.some((limit) => limit.supersedes_tiers);
	return [
		payable.length && sharedExhausted ? t("ui.chat.usage.continue") : "",
		retainedTier ? t("ui.chat.usage.family_caps") : "",
	]
		.filter(Boolean)
		.join(" ");
};

export const bindingLimit = (report: UsageReport): UsageLimit | null => {
	let best: UsageLimit | null = null;
	let bestKey: [number, number] | null = null;
	for (const limit of report.limits) {
		const fraction = fractionOf(limit.amount);
		if (fraction === null) continue;
		const key: [number, number] = [limit.shared ? 1 : 0, fraction];
		if (
			bestKey === null ||
			key[0] > bestKey[0] ||
			(key[0] === bestKey[0] && key[1] > bestKey[1])
		) {
			best = limit;
			bestKey = key;
		}
	}
	return best;
};

/**
 * The tally the toolbar reports. `UsageStats`.
 *
 * Counted over WINDOWS rather than providers because a window is what runs
 * out: one provider with an exhausted weekly cap and three healthy ones is a
 * different situation from four providers each at 90%, and a provider count
 * cannot tell them apart.
 *
 * Two counts here are FINER-GRAINED than `collect_stats()`, which buckets
 * everything by `effective_status` alone. Both splits exist because this
 * tally sits in the toolbar and is read BEFORE the table, where the TUI's sits
 * in the footer and is read after it. A summary read first has to survive
 * being the only thing a user reads:
 *
 *   - `tierExhausted` separates per-model caps from account-wide windows.
 *     Rule 8 subordinates a tier row everywhere else in this view precisely so
 *     "a 100% family cap never reads as a dead account" — and then a flat
 *     `7 exhausted`, of which six were Opus caps, undid that work in the one
 *     line read first. No window is dropped from the count; the caps are named
 *     as caps.
 *   - `withoutLimit` separates a window that printed a number but has no
 *     denominator to grade it against (a remaining-only balance, which is what
 *     both balance fetchers report) from one that reported nothing at all.
 *     Both are `unknown` to `effective_status`, but `1 not reported` sitting
 *     beside a row plainly reading `519.86 USD left` is a claim the frame
 *     itself contradicts.
 *
 * The totals still reconcile: `windows` counts every window, and every window
 * falls in at most one term.
 */
export type UsageStats = {
	windows: number;
	/** Account-wide windows at or over their cap: the account is blocked. */
	exhausted: number;
	/** Per-model caps at or over their cap: one model family is blocked. */
	tierExhausted: number;
	/** Near the cap. Not split by tier: it does not claim the account is dead. */
	warning: number;
	/** Reported a number, but no denominator to measure it against. */
	withoutLimit: number;
	reportedBalances?: number;
	/** Reported no number at all. */
	unreported: number;
};

/** Tally every window across every report by its effective status. `collect_stats()`. */
export const collectStats = (reports: UsageReport[]): UsageStats => {
	const stats: UsageStats = {
		windows: 0,
		exhausted: 0,
		tierExhausted: 0,
		warning: 0,
		withoutLimit: 0,
		unreported: 0,
	};
	for (const report of reports) {
		for (const limit of report.limits) {
			stats.windows += 1;
			const status = effectiveStatus(limit);
			if (status === "exhausted") {
				if (limit.tier) stats.tierExhausted += 1;
				else stats.exhausted += 1;
			} else if (status === "warning") stats.warning += 1;
			else if (status === "unknown") {
				// The row prints SOMETHING whenever the amount carries a number, so
				// the same test the row uses decides which word the tally uses.
				if (limit.paid_fallback && formatAmount(limit.amount))
					stats.reportedBalances = (stats.reportedBalances ?? 0) + 1;
				else if (formatAmount(limit.amount)) stats.withoutLimit += 1;
				else stats.unreported += 1;
			}
			// A status word this view does not know is counted as a window and
			// nothing else, exactly as `collect_stats`'s own elif chain does.
		}
	}
	return stats;
};

/**
 * One term of the tally, split at the boundary between machine voice and prose.
 *
 * `docs/branding.md` § 4 permits monospace for machine voice only — "Monospace
 * for emphasis, or for prose, is forbidden" — and the tally is a ~50-character
 * sentence of which 8 characters are numerals. Setting the whole string in mono
 * is what made the toolbar read as console output beside the proportional
 * button next to it, which § 0 names as the failure mode. So the COUNT carries
 * mono and `tabular-nums` (it is the part that has to hold a column and the
 * part that is machine voice), and the words it qualifies are set in the
 * normal ramp.
 */
export type StatsTerm = { count: number; label: string };

/** `6 windows · 1 exhausted · 1 near limit` — worst state first. `UsageStats.describe()`. */
export const statsTerms = (stats: UsageStats): StatsTerm[] => {
	if (!stats.windows) return [];
	const terms: StatsTerm[] = [
		{
			count: stats.windows,
			label: t("ui.chat.pickers.usage_view_model.window", {
				count: stats.windows,
			}),
		},
	];
	if (stats.exhausted)
		terms.push({
			count: stats.exhausted,
			label: t("ui.chat.pickers.usage_view_model.exhausted"),
		});
	if (stats.tierExhausted)
		terms.push({
			count: stats.tierExhausted,
			label: t("ui.chat.pickers.usage_view_model.model_cap_exhausted", {
				count: stats.tierExhausted,
			}),
		});
	if (stats.warning)
		terms.push({
			count: stats.warning,
			label: t("ui.chat.pickers.usage_view_model.near_limit"),
		});
	if (stats.reportedBalances)
		terms.push({
			count: stats.reportedBalances,
			label: t("ui.chat.pickers.usage_view_model.reported_balance", {
				count: stats.reportedBalances,
			}),
		});
	if (stats.withoutLimit)
		terms.push({
			count: stats.withoutLimit,
			label: t("ui.chat.pickers.usage_view_model.without_a_limit"),
		});
	if (stats.unreported)
		terms.push({
			count: stats.unreported,
			label: t("ui.chat.pickers.usage_view_model.not_reported"),
		});
	return terms;
};

/** The tally as one string. The rendered form is `statsTerms`; this is the rule. */
export const describeStats = (stats: UsageStats): string =>
	statsTerms(stats)
		.map((term) => `${term.count} ${term.label}`)
		.join(" · ");

/**
 * The stamp every block is aged AGAINST: the newest confirmed `fetched_at` in
 * the set. `OperatorApp._usage_data_fetched_ms()`.
 *
 * This is the baseline, not merely the formula, and porting the formula
 * without it inverted what `STALE_BEHIND_MS` was calibrated for. The response's
 * own `fetched_at` is the SERVER CLOCK at response time
 * (`desktop_catalogues.py` sets it to `int(time.time() * 1000)`), which is
 * independent of how old the data in it is — so measuring against it turned
 * "this block is behind its freshest sibling" into "this block is more than
 * 6.25 minutes old in absolute terms". Against a 5-minute cache TTL whose
 * warmer only refreshes the ACTIVE provider, that marks routinely-healthy
 * reports: two siblings confirmed together twenty minutes ago were both
 * degraded and both labelled `Last known 20m ago`, where the TUI marks
 * neither. The flagship `real-data` frame showed all eleven blocks degraded,
 * which is the mark distinguishing nothing — exactly the failure
 * `_stale_behind_ms`'s docstring exists to prevent.
 *
 * The MAX rather than the min, deliberately: the age answers "when were these
 * numbers last confirmed?", a property of the SET. Taking the min let one
 * stuck account pin the whole header at `2h ago` over rows that were two
 * minutes old.
 *
 * **Only a CONFIRMATION counts**, which is the half of the rule a first port
 * of this function missed. A failing account's report is not evidence of
 * freshness even though it carries a `fetched_at`: a report served from
 * last-good keeps the stamp of its last SUCCESS (fine, but not new), and
 * `ProviderController._mark_account_failure` stamps a never-successful
 * account's stub with `now_ms` — the moment of a FAILED probe, on a report
 * carrying no limits at all. Counting that stub let the title read `just now`
 * sourced from an account that has never once reported a number, above blocks
 * dated `40m ago` and every one of them marked: R1's own symptom, reachable
 * whenever any account is failing, which one new login during a provider
 * outage is enough to produce.
 *
 * So a report is a confirmation only when it carries NEITHER a failure streak
 * NOR `usage_unavailable` — the flag is reachable on its own, since
 * `_reset_account_for_force` zeroes the streak while a cache round-trip can
 * carry the flag alone — and `credential_invalid` is tested FIRST and
 * separately, because a dead grant never enters the retry path that sets
 * either of the other two and would otherwise pass both tests while being the
 * least confirmed state there is.
 *
 * Honest when the whole set is stale: if nothing is confirmed, the newest
 * stamp among the failing reports THAT CARRY LIMITS is used instead, so a
 * wholly-degraded panel reports the true age of its last-good numbers rather
 * than `just now`. The limits requirement is what keeps the stub out of this
 * branch too — with only the confirmation filter it would simply win here
 * instead of above.
 *
 * Falls back to `nowMs` when no usable stamp survives those rules: an empty
 * set, reports whose stamps are all zero, or a set where nothing is confirmed
 * and no failing report carries limits. Nothing is misdated by that last case
 * — such a frame has no meters in it, and the per-account notes already say
 * the accounts are not reporting.
 */
const isConfirmation = (report: UsageReport): boolean => {
	// Tested first and separately: a dead grant carries neither a streak nor the
	// unavailable flag, so the two checks below would both pass for the least
	// confirmed state there is.
	if (report.credential_invalid) return false;
	return (report.consecutive_failures || 0) <= 0 && !report.usage_unavailable;
};

export const newestConfirmedMs = (
	reports: UsageReport[],
	nowMs: number,
): number => {
	const newestOf = (
		eligible: (report: UsageReport) => boolean,
	): number | null => {
		let newest: number | null = null;
		for (const report of reports) {
			if (!eligible(report)) continue;
			const fetchedAt = report.fetched_at || 0;
			if (fetchedAt > 0 && (newest === null || fetchedAt > newest))
				newest = fetchedAt;
		}
		return newest;
	};
	return (
		newestOf(isConfirmation) ??
		newestOf((report) => report.limits.length > 0) ??
		nowMs
	);
};

/**
 * Whether this report is materially older than the stamp the title shows.
 * The `behind_header` branch of `_account_status_note()`.
 *
 * `headerMs` must be `newestConfirmedMs(...)` — the set's newest confirmation —
 * and not the response stamp. See that function for what the difference costs.
 */
export const isStale = (report: UsageReport, headerMs: number): boolean =>
	Boolean(report.fetched_at) && headerMs - report.fetched_at >= STALE_BEHIND_MS;

/**
 * The catalogue sentence for a server Muse provenance note.
 *
 * This is the display half of the vocabulary in `muse-usage-notes.ts`: the
 * switch runs on the SERVER's English constant, and `t()` only supplies the
 * sentence printed for it. Keying a lookup BY `t()` output (the round-1 shape)
 * made the same payload render differently in every locale, and a locale with
 * a stale or missing catalogue could silently lose the note.
 */
const museNoteText = (note: MetaMuseUsageNote): string => {
	switch (note) {
		case META_MUSE_ALLOWANCE_NOTE:
			return t(
				"ui.chat.pickers.usage_view_model.stale_sign_in_allowance_current_usage_unknown_refresh_does_not_query_mus",
			);
		case META_MUSE_STALE_NOTE:
			return t(
				"ui.chat.pickers.usage_view_model.stale_response_allowance_current_usage_unknown_refresh_does_not_query_mu",
			);
		case META_MUSE_NO_OBSERVATION_NOTE:
			return t(
				"ui.chat.pickers.usage_view_model.no_allowance_observation_recorded_refresh_does_not_query_muse",
			);
		case META_MUSE_PASSIVE_NOTE:
			return t(
				"ui.chat.pickers.usage_view_model.last_response_allowance_refresh_does_not_query_muse",
			);
	}
};

/**
 * The per-account note, or `""` when the block is live. `_account_status_note()`.
 *
 * Load-bearing rather than decorative: the age in the view's description
 * speaks for the SET, so this is what stops a block the description does not
 * describe from being read at the description's age. The trigger is therefore
 * "the title does not describe this row", NOT "this row has a failure streak".
 *
 * A dead grant outranks the rest: it is the only one of these states with a
 * remedy the user can act on, so it names the command instead of an age. An
 * exhausted 100% weekly window is quota, not this path.
 *
 * The branch is selected from `report.state`, which `SPEC.md` declares derived
 * server-side and AUTHORITATIVE, and whose "do not re-derive it from counters"
 * this function used to violate by reading `credential_invalid` and
 * `usage_unavailable` directly. Reading the field is not a formality: the
 * route folds "no limits at all" into `unavailable` even when
 * `usage_unavailable` is false, which is the xai unified-billing shape that
 * otherwise rendered as a heading with silence under it.
 */
export const accountNote = (
	input: UsageReport,
	nowMs: number,
	headerMs: number,
): string => {
	const report = currentUsageReport(input, nowMs);
	const fetchedAt = report.fetched_at || 0;
	if (hasMuseAllowanceNote(report) && report.state !== "reauth_required") {
		const note = museNoteText(report.notes);
		return Number.isFinite(fetchedAt) && fetchedAt > 0
			? t("ui.chat.pickers.usage_view_model.observed_with_note", {
					notes: note,
					formatage: formatAge(Math.max(0, nowMs - fetchedAt)),
				})
			: note;
	}
	const ageMs = Math.max(0, nowMs - fetchedAt);
	const age = fetchedAt && report.limits.length ? formatAge(ageMs) : "";
	if (report.state === "reauth_required") {
		// The provider is named because the view lists several accounts and the
		// note sits under one block; `/login kimi` is runnable as printed, which
		// "sign in again" would not be. `sign-in expired` deliberately does not
		// reuse the "needs login" vocabulary: the user HAS logged in, and what
		// they need to know is that it stopped working.
		const note = t(
			"ui.chat.pickers.usage_view_model.sign_in_expired_run_login",
			{ provider: report.provider },
		);
		// The second clause is a provenance caveat, not a peer of the remedy, and
		// its siblings teach `last known` — a bare `· numbers 2d ago` is
		// telegraphic in a way no other copy in this view is.
		return age
			? t("ui.chat.pickers.usage_view_model.last_known1c1a43", {
					note: note,
					age: age,
				})
			: t("ui.chat.pickers.usage_view_model.note_with_period", {
					note: note,
				});
	}
	if (report.state === "unavailable") {
		// The age rides along only when it would misdate the numbers. A
		// sub-minute report renders `just now` — exactly what the description
		// already says — so appending it produced a self-contradictory
		// "usage unavailable — last known just now".
		return age && ageMs >= 60_000
			? t("ui.chat.pickers.usage_view_model.usage_unavailable_last_known", {
					age: age,
				})
			: t("ui.chat.pickers.usage_view_model.usage_unavailable");
	}
	if (isStale(report, headerMs)) {
		// `headerMs - fetched_at >= STALE_BEHIND_MS` by construction, so the age
		// can never be `just now` here.
		return age
			? t("ui.chat.pickers.usage_view_model.last_known63737e", { age: age })
			: t("ui.chat.pickers.usage_view_model.last_known");
	}
	// A probe miss after a fresh confirmation misdates nothing, so a bare
	// `consecutive_failures > 0` is deliberately NOT a trigger (SPEC rule 10).
	return "";
};

/** The binding window as the block's heading states it, or null. `_provider_header()`. */
export type BindingSummary = {
	limit: UsageLimit;
	status: ReportedStatus;
	/** `7-day` — the window's own name. Prose: it is the vendor's words. */
	label: string;
	/** `82%` — machine voice, and the part that holds the heading's column. */
	percent: string;
	/** `Sonnet 4.5 82%` — the two joined, for a caller that needs one string. */
	text: string;
	/** `3h24m`, or `""` when the reset is unknown or past. */
	countdown: string;
};

export const bindingSummary = (
	report: UsageReport,
	nowMs: number,
): BindingSummary | null => {
	const limit = bindingLimit(report);
	if (!limit) return null;
	const fraction = fractionOf(limit.amount) ?? 0;
	const percent = `${formatPercentValue(fraction * 100)}%`;
	return {
		limit,
		status: effectiveStatus(limit),
		label: limit.label,
		percent,
		text: `${limit.label} ${percent}`,
		countdown: formatCountdown(resetsInMs(limit, nowMs)),
	};
};

/**
 * Row label, localized on the client for stable backend ids whose label would
 * otherwise stay in the server's locale until the next probe. Unknown ids keep
 * the vendor/server label verbatim.
 */
export const limitLabel = (limit: UsageLimit): string => {
	if (limit.id === "radient:key-spend")
		return t("ui.chat.pickers.usage_view.key_spend");
	if (limit.id === "radient:user-spend")
		return t("ui.chat.pickers.usage_view.your_spend");
	return limit.label;
};

/** Everything one window's row renders, derived once so the view stays declarative. */
export type LimitRow = {
	limit: UsageLimit;
	/** Localized label (see `limitLabel`), or `limit.label` for vendor rows. */
	label: string;
	/** Trimmed secondary context line, or `""` when there is none to draw. */
	detail: string;
	/** Trimmed explanation of `detail` for the info tooltip; `""` draws no trigger. */
	detailHint: string;
	status: ReportedStatus;
	/** 0..1 clamped, or null when unmeasurable — a null bar draws NO fill. */
	fraction: number | null;
	amount: string;
	/**
	 * Whether the vendor reported a number at all, before `amount` fell back to
	 * the localized `not reported` sentence. Behaviour reads this flag; the
	 * rendered sentence is catalogue copy and must never be compared.
	 */
	reported: boolean;
	eligibilityNote: string;
	countdown: string;
	/**
	 * Localized `out in ~…` run-out hint with its duration wrapped in FSI/PDI
	 * for RTL safety, or `""` when hidden. Empty on non-risk rows so callers
	 * branch on truthiness without parsing copy.
	 */
	runout: string;
	/** Native hover tooltip explaining `runout` (burn vs reset); `""` when `runout` is `""`. */
	runoutHintTitle: string;
	/** A per-model cap is subordinate to the shared rows (SPEC rule 8). */
	subordinate: boolean;
};

export const limitRow = (
	limit: UsageLimit,
	nowMs: number,
	degraded = false,
	reportFlags?: Pick<
		UsageReport,
		"usage_unavailable" | "credential_invalid"
	> | null,
): LimitRow => {
	const fraction = fractionOf(limit.amount);
	const runoutDuration = formatCountdown(
		quotaRunoutRemainingMs(limit, nowMs, degraded, reportFlags),
	);
	// Isolate the machine duration inside the prose frame so RTL catalogues do
	// not detach '~' or reorder duration units around a Latin/Arabic boundary
	// (D6; do not put `dir="auto"` on the whole fragment, which scrambles units).
	const runout = runoutDuration
		? t("ui.chat.pickers.usage_view.runout_eta", {
				value: `\u2068${runoutDuration}\u2069`,
			})
		: "";
	const formatted = formatAmount(
		limit.paid_fallback && limit.amount.remaining !== null
			? { ...limit.amount, used: null }
			: limit.amount,
	);
	return {
		limit,
		status: effectiveStatus(limit),
		fraction: fraction === null ? null : Math.max(0, Math.min(1, fraction)),
		amount: formatted || NOT_REPORTED(),
		label: limitLabel(limit),
		detail: typeof limit.detail === "string" ? limit.detail.trim() : "",
		detailHint:
			typeof limit.detail_hint === "string" ? limit.detail_hint.trim() : "",
		reported: formatted !== "",
		eligibilityNote: !limit.paid_fallback
			? ""
			: limit.available === false
				? t("ui.chat.usage.blocked")
				: limit.available !== true
					? t("ui.chat.usage.eligibility_unknown")
					: !paidUsable(limit)
						? t("ui.chat.usage.blocked")
						: limit.unlimited
							? t("ui.chat.usage.unlimited")
							: "",
		countdown: formatCountdown(resetsInMs(limit, nowMs)),
		runout,
		runoutHintTitle: runout ? t("ui.chat.pickers.usage_view.runout_hint") : "",
		subordinate: limit.tier !== "",
	};
};

/** What a block says instead of rows when the vendor answered with no windows. */
export const NO_WINDOWS = () =>
	t("ui.chat.pickers.usage_view_model.no_windows_reported");

/** Display-ready run-rate footer for a provider block, or null when withheld. */
export type SpendRunRateView = {
	dailyText: string;
	monthlyText: string;
	scope: "key" | "account";
};

/**
 * Derive the run-rate footer from the backend's `spend_run_rate`, or `null`.
 *
 * Only a non-null object with finite, non-negative `daily_usd` and `monthly_usd`
 * is reportable; anything else (older cached payload, insufficient sample,
 * malformed wire data) draws nothing rather than a guessed or NaN estimate.
 * Currency text reuses `formatAmount`'s exact USD ladder (`withUnit(..., "usd")`).
 */
export const spendRunRateView = (
	report: UsageReport,
): SpendRunRateView | null => {
	const runRate = report.spend_run_rate;
	if (!runRate || typeof runRate !== "object") return null;
	const { daily_usd: dailyUsd, monthly_usd: monthlyUsd } = runRate;
	if (
		typeof dailyUsd !== "number" ||
		typeof monthlyUsd !== "number" ||
		!Number.isFinite(dailyUsd) ||
		dailyUsd < 0 ||
		!Number.isFinite(monthlyUsd) ||
		monthlyUsd < 0
	)
		return null;
	return {
		dailyText: t("ui.chat.pickers.usage_view.run_rate_per_day_amount", {
			amount: withUnit(dailyUsd, "usd"),
		}),
		monthlyText: t("ui.chat.pickers.usage_view.run_rate_per_month_amount", {
			amount: withUnit(monthlyUsd, "usd"),
		}),
		scope: runRate.scope === "key" ? "key" : "account",
	};
};

/** One provider block, fully derived. The view renders this and nothing else. */
export type ProviderBlock = {
	report: UsageReport;
	binding: BindingSummary | null;
	note: string;
	rows: LimitRow[];
	spendRunRate: SpendRunRateView | null;
	/** Last-known numbers are on screen: the dots stop claiming freshness. */
	degraded: boolean;
	/**
	 * Copy for a report that carried no windows at all, or `""`.
	 *
	 * A block holding only its heading reads as a rendering defect, which is why
	 * the TUI prints `no windows reported` for the same case
	 * (`build_usage_body`). Reachable with `usage_unavailable` FALSE via xai's
	 * unified-billing shape, so the note above cannot cover it — the route folds
	 * that shape into `state: "unavailable"`, which is why `state` is what both
	 * this and `accountNote` read.
	 */
	emptyNote: string;
};

/**
 * Derive every block for one payload.
 *
 * `headerMs` is the stamp blocks are aged against — `newestConfirmedMs(...)`,
 * the newest confirmation in the SET, never the response's own stamp — and
 * `nowMs` is the clock the countdowns are measured against. Both are
 * parameters rather than `Date.now()` reads so a story and a test can pin
 * them: a countdown that moves between two frames is not evidence.
 */
export const providerBlocks = (
	reports: UsageReport[],
	nowMs: number,
	headerMs: number,
): ProviderBlock[] =>
	reports.map((input) => {
		const report = currentUsageReport(input, nowMs);
		if (report.provider === GOOGLE_AI_ULTRA_PROVIDER) {
			// These are observations from inference, not a quantitative API. The
			// timestamp and monthly window encode the verdict; ignore `notes`
			// entirely rather than trusting or branching on provider prose.
			const monthly = ultraMonthlyLimit(report, nowMs);
			const observation = monthly
				? t(
						"ui.chat.pickers.usage_view_model.google_ai_ultra_exhausted_until_reset",
						{
							countdown: formatCountdown(monthly.resets_at_ms - nowMs),
						},
					)
				: hasUltraObservation(report)
					? t(
							"ui.chat.pickers.usage_view_model.google_ai_ultra_exhaustion_observed",
						)
					: t(
							"ui.chat.pickers.usage_view_model.google_ai_ultra_allowance_unknown",
						);
			return {
				report,
				binding: null,
				rows: [],
				spendRunRate: null,
				degraded: false,
				note:
					report.state === "reauth_required"
						? accountNote(report, nowMs, headerMs)
						: "",
				emptyNote: observation,
			};
		}
		const degraded =
			report.state === "reauth_required" ||
			report.state === "unavailable" ||
			isStale(report, headerMs);
		return {
			report,
			binding: report.limits.some(paidUsable)
				? bindingSummary(
						{
							...report,
							limits: report.limits.filter(
								(limit) =>
									!limit.paid_fallback &&
									limit.tier &&
									!report.limits.some(
										(paid) => paidUsable(paid) && paid.supersedes_tiers,
									),
							),
						},
						nowMs,
					)
				: // A spent or blocked paid alternative does not exhaust a healthy
					// included plan. Keep its row/eligibility note, not a false gate.
					bindingSummary(
						{
							...report,
							limits: report.limits.filter((limit) => !limit.paid_fallback),
						},
						nowMs,
					),
			note: [accountNote(report, nowMs, headerMs), creditContinuation(report)]
				.filter(Boolean)
				.join(" "),
			rows: report.limits.map((limit) =>
				limitRow(limit, nowMs, degraded, report),
			),
			spendRunRate: spendRunRateView(report),
			// A healthy-green dot on a two-hour-old meter is the block's
			// highest-contrast element saying "fine" while the note says otherwise.
			// `state` is the authoritative field (SPEC "Data contract"); `available`
			// and `partial` both mean the numbers are the vendor's current answer,
			// and a failure streak alone is not staleness (SPEC rule 10).
			degraded,
			emptyNote:
				report.limits.length ||
				(hasMuseAllowanceNote(report) && report.state !== "reauth_required")
					? ""
					: NO_WINDOWS(),
		};
	});

/**
 * `Cached report, 3m ago.` — the view's description line.
 *
 * `confirmedAtMs` is the newest CONFIRMATION in the set, not the response's
 * own `fetched_at`. Ageing the response against itself made this line
 * structurally `Cached report, just now.` whatever the numbers' vintage,
 * because the route stamps a cached response with the server clock at response
 * time — the committed `real-data` frame read `just now` above blocks the
 * same frame dated `1h ago`. This is the dialog's most-read line, so it states
 * when the numbers were last confirmed, which is the same question the blocks'
 * own notes answer.
 */
export const describeSource = (
	source: string,
	confirmedAtMs: number,
	nowMs: number,
): string =>
	t("ui.chat.pickers.usage_view_model.report", {
		value:
			source === "live"
				? t("ui.chat.pickers.usage_view_model.live")
				: t("ui.chat.pickers.usage_view_model.cached"),
		formatage: formatAge(Math.max(0, nowMs - confirmedAtMs)),
	});

/* -------------------------------------------------------------------------
 * Redeeming a reset credit
 *
 * The TUI owns the same machine (`usage_panel.py`'s reset action): one attempt
 * at a time PER ACCOUNT, a confirmation before anything is spent, and — the
 * property this port exists to keep — the CLIENT-MINTED `redeem_request_id`
 * retained across a result or a close until an outcome is definitive.
 *
 * WHY THE ID SURVIVES THE RESULT. A `failed` outcome means the credit's fate is
 * unknown, and the vendor's rule is that a retry carrying the SAME id joins the
 * first attempt instead of spending a second credit. A view that minted a fresh
 * id per click would turn "we do not know" into "we spent twice" on the one
 * action in this app that cannot be undone. `refused` is not definitive either:
 * nothing reached the vendor, so the id is still unspent and still the right one
 * to carry into a retry.
 *
 * React-free and exported as plain transitions, like the rest of this file: the
 * stories and `scripts/usage-view.test.mjs` drive the state machine without a
 * renderer, and there is no second copy of the rule in the JSX.
 * ---------------------------------------------------------------------- */

/** The account a reset spends against: provider plus the credential ref. */
export type ResetAccount = { provider: string; credentialRef: string };

/**
 * The account a report can spend on, or null when it cannot name one.
 *
 * A report with no `credential_ref` is NOT spendable even when it advertises
 * credits: the label is not a key, and the backend would have to guess which
 * stored login to charge. Returning null here is what keeps that guess from
 * ever being sent.
 */
export const resetAccountOf = (report: UsageReport): ResetAccount | null => {
	if (report.provider === GOOGLE_AI_ULTRA_PROVIDER) return null;
	const ref = report.credential_ref;
	if (typeof ref !== "string" || ref.length === 0) return null;
	return { provider: report.provider, credentialRef: ref };
};

/**
 * The map key for one account.
 *
 * `\u0000` because neither half can contain it: a provider id and a credential
 * ref are both single tokens, so a separator that cannot occur in either is
 * what keeps `a:b` + `c` from colliding with `a` + `b:c`.
 */
export const resetAccountKey = (account: ResetAccount): string =>
	`${account.provider}\u0000${account.credentialRef}`;

/**
 * Fold a reset answer's rows into the payload already on screen.
 *
 * WHY NOT REPLACE. The redeem route refreshes ONLY the provider it spent
 * (`fetch_usage([body.provider], force_refresh=True)`), so its `usage` is a
 * PARTIAL answer: writing it over the cached set deleted every other provider's
 * block from an unscoped `/usage` until the next read (review round 1, M1).
 *
 * The merge is by PROVIDER, not by appended list: every provider the answer
 * carries replaces that provider's cached rows IN PLACE, so a block does not
 * jump down the panel when it is refreshed, and a provider the answer does not
 * mention keeps the rows it had. The payload's `source`/`fetched_at` come from
 * the answer — its confirmation is the newest in the set, which is what the
 * dialog's age line reads (`newestConfirmedMs`) — while each block's own rows
 * still carry their own `fetched_at`.
 */
export const mergeResetUsage = (
	cached: UsagePayload | undefined,
	refreshed: UsagePayload,
): UsagePayload => {
	if (!cached) return refreshed;
	const replaced = new Set(refreshed.reports.map((report) => report.provider));
	const reports: UsageReport[] = [];
	let inserted = false;
	for (const report of cached.reports) {
		if (!replaced.has(report.provider)) {
			reports.push(report);
			continue;
		}
		// First row of a replaced provider: its whole refreshed block takes this
		// slot. Later rows of the same provider are the stale ones being dropped.
		if (inserted) continue;
		reports.push(...refreshed.reports);
		inserted = true;
	}
	if (!inserted) reports.push(...refreshed.reports);
	return {
		reports,
		source: refreshed.source,
		fetched_at: refreshed.fetched_at,
	};
};

/**
 * Whether the chip is offered at all.
 *
 * BOTH halves are required, and each is a separate fact the report states:
 * a positive integer `resets_available` (a provider with no reset product
 * reports null, and 0 reports a spent one) AND a `credential_ref` the request
 * can name. `Number.isInteger` rather than a truthiness test because a backend
 * summing credits must not turn `0.5` into a spendable account.
 */
export const canReset = (report: UsageReport): boolean => {
	const credits = report.resets_available;
	return (
		resetAccountOf(report) !== null &&
		typeof credits === "number" &&
		Number.isInteger(credits) &&
		credits > 0
	);
};

/** The outcome vocabulary the backend publishes today. */
export const RESET_OUTCOMES = [
	"reset",
	"already_redeemed",
	"no_credit",
	"nothing_to_reset",
	"failed",
	"refused",
] as const;

/** A vendor answer this app has not heard of is still an answer. */
export type UsageResetOutcome = (typeof RESET_OUTCOMES)[number] | (string & {});

const DEFINITIVE_RESET_OUTCOMES: ReadonlySet<string> = new Set([
	// The credit is spent, or the server established that spending it was
	// pointless: in every one of these the id has served its purpose.
	"reset",
	"already_redeemed",
	"no_credit",
	"nothing_to_reset",
]);

/**
 * Whether an outcome settles the attempt.
 *
 * `failed` and `refused` deliberately answer false: the id must survive them,
 * and so must the result line the user reads.
 */
export const isDefinitiveResetOutcome = (outcome: string): boolean =>
	DEFINITIVE_RESET_OUTCOMES.has(outcome);

/** What a settle carries, narrowed from the route's answer in the view. */
export type UsageResetResultView = {
	outcome: UsageResetOutcome;
	windowsReset: number;
	/** The backend's own diagnostic sentence; never rendered as app copy. */
	detail: string;
	refused: boolean;
};

/**
 * One account's reset state.
 *
 * `idle` carries the pending id rather than dropping it, because "dismissed the
 * result" is not "the attempt is over" — the user may still retry, and that
 * retry has to carry the id the vendor already saw.
 */
export type AccountResetState =
	| { phase: "idle"; pendingRedeemRequestId: string | null }
	| { phase: "confirm"; redeemRequestId: string }
	| { phase: "busy"; redeemRequestId: string }
	| {
			phase: "result";
			/** The id a retry would carry; null once the outcome is definitive. */
			redeemRequestId: string | null;
			result: UsageResetResultView;
	  };

/** An account with no history, and no id owed to the vendor. */
export const IDLE_RESET_STATE: AccountResetState = {
	phase: "idle",
	pendingRedeemRequestId: null,
};

/** The reset states of every account the view has asked about, by `resetAccountKey`. */
export type ResetStates = Readonly<Record<string, AccountResetState>>;

export const resetStateFor = (
	states: ResetStates,
	account: ResetAccount | null,
): AccountResetState =>
	(account ? states[resetAccountKey(account)] : undefined) ?? IDLE_RESET_STATE;

/** Immutably replace one account's state, leaving every other account's alone. */
export const withResetState = (
	states: ResetStates,
	account: ResetAccount,
	next: AccountResetState,
): ResetStates => ({ ...states, [resetAccountKey(account)]: next });

/** The id this account's next attempt must carry, or null when it owes none. */
export const pendingRedeemRequestId = (
	state: AccountResetState,
): string | null =>
	state.phase === "idle" ? state.pendingRedeemRequestId : state.redeemRequestId;

/**
 * Open the confirmation, minting an id only when this account owes none.
 *
 * A `busy` account refuses to move: one attempt at a time per account is the
 * backend's concurrency rule AND this machine's, so the second click on a
 * spending account is inert rather than a second request.
 */
export const askReset = (
	state: AccountResetState,
	mint: () => string,
): AccountResetState => {
	if (state.phase === "busy") return state;
	return {
		phase: "confirm",
		redeemRequestId: pendingRedeemRequestId(state) ?? mint(),
	};
};

/** Confirm -> busy. Anything else is left exactly as it was. */
export const confirmReset = (state: AccountResetState): AccountResetState =>
	state.phase === "confirm"
		? { phase: "busy", redeemRequestId: state.redeemRequestId }
		: state;

/**
 * Cancel a confirmation. The minted id is kept as the pending one: it was never
 * sent, so it is not spent, and reusing it on the next attempt is indistinguishable
 * from the fresh id it saves the caller from minting.
 */
export const cancelReset = (state: AccountResetState): AccountResetState =>
	state.phase === "confirm"
		? { phase: "idle", pendingRedeemRequestId: state.redeemRequestId }
		: state;

/** Record an answer, keeping the id whenever the outcome is not definitive. */
export const settleReset = (
	state: AccountResetState,
	result: UsageResetResultView,
): AccountResetState => ({
	phase: "result",
	redeemRequestId: isDefinitiveResetOutcome(result.outcome)
		? null
		: pendingRedeemRequestId(state),
	result,
});

/** Hide the result line without forgetting what a retry still owes. */
export const dismissReset = (state: AccountResetState): AccountResetState =>
	state.phase === "result"
		? { phase: "idle", pendingRedeemRequestId: state.redeemRequestId }
		: state;

/**
 * The line a result prints, one per outcome.
 *
 * EVERY OUTCOME HAS ITS OWN SENTENCE, including the ones that spent nothing:
 * "the reset did not work" would be a claim about the credit in a case where
 * the credit is provably untouched, and "it worked" would be a claim in a case
 * where nobody knows. `failed` is the only arm that is allowed to say the
 * credit's fate is unknown, and it says the second half too — that the retry
 * reuses the same request id, so asking again cannot spend a second credit.
 *
 * `detail` is NOT printed: it is the backend's own diagnostic prose, and an
 * English server sentence inside a localized panel is a second copy source the
 * catalogue cannot reach.
 */
export const resetOutcomeText = (
	result: UsageResetResultView,
	account: string,
): string => {
	switch (result.outcome) {
		case "reset":
			return t("ui.chat.usage_reset.outcome_reset", {
				count: result.windowsReset,
				account,
			});
		case "already_redeemed":
			return t("ui.chat.usage_reset.outcome_already_redeemed", { account });
		case "no_credit":
			return t("ui.chat.usage_reset.outcome_no_credit", { account });
		case "nothing_to_reset":
			return t("ui.chat.usage_reset.outcome_nothing_to_reset", { account });
		case "failed":
			return t("ui.chat.usage_reset.outcome_failed", { account });
		case "refused":
			return t("ui.chat.usage_reset.outcome_refused", { account });
		default:
			// Additive vocabulary: name the word rather than inventing a verdict.
			return t("ui.chat.usage_reset.outcome_unknown", {
				outcome: result.outcome,
				account,
			});
	}
};

/** The tint a result line may claim, from the outcome alone. */
export type ResetTone = "ok" | "muted" | "danger";

export const resetOutcomeTone = (outcome: string): ResetTone =>
	outcome === "reset" ? "ok" : outcome === "failed" ? "danger" : "muted";

/** The account as the confirmation and the result lines name it. */
export const resetAccountLabel = (report: UsageReport): string =>
	report.identity ? `${report.provider} · ${report.identity}` : report.provider;
