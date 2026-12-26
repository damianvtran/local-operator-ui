/**
 * `/usage` — the provider usage dialog, in every state it can be in.
 *
 * These render the PRODUCTION `UsageDialog`, which is the shipped dialog with
 * its query lifted out, so what is judged here is what ships rather than a
 * story-shaped imitation of it. The states below are the ones that are slow,
 * awkward or impossible to reach live: an expired OAuth grant needs a grant to
 * die, a stale block needs a provider to go idle past its cache TTL, an
 * exhausted weekly window needs a week of work.
 *
 * Every fixture is REAL-SHAPED — the exact field names and types the route
 * sends (`dataclasses.asdict(UsageReport)` plus `age_ms` and `state`), as
 * specified in `docs/evidence/chat-usage/SPEC.md`. A fixture that dropped a
 * field would make these frames evidence about a shape the backend never
 * sends.
 *
 * What to look for, since these frames are the design review:
 *
 * - The amount and countdown columns form ONE right edge across every provider
 *   block, so the blocks scan as one table rather than several stacked ones.
 * - A per-model cap is indented and dimmer than the shared rows above it, so a
 *   100% family cap never reads as a dead account.
 * - An unmeasurable window has an OUTLINED dot and an empty track. An empty
 *   filled bar would be a claim that nothing has been spent.
 * - The binding window sits on the block's first row, tinted by its own status,
 *   because "can I keep working" is the question the view answers.
 * - A degraded block's dots drop to the dim ramp while its bars keep their
 *   quota tint: the numbers still mean what they measure, only the confidence
 *   in their freshness has changed.
 */

import type { Meta, StoryObj } from "@storybook/react";
import "../../../styles/index.css";
import { UsageDialog, type UsageResetControls } from "./usage-view";
import {
	type AccountResetState,
	type UsageAmount,
	type UsageLimit,
	type UsagePayload,
	type UsageReport,
	canReset,
	resetAccountKey,
} from "./usage-view-model";

/* A fixed clock, so a countdown cannot move between two captures of the same
   frame — a frame that differs run to run is not evidence. */
const NOW = 1_760_000_000_000;
const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

const amount = (over: Partial<UsageAmount> = {}): UsageAmount => ({
	used: null,
	limit: null,
	remaining: null,
	used_fraction: null,
	unit: "percent",
	...over,
});

const limit = (over: Partial<UsageLimit> & { id: string }): UsageLimit => ({
	label: over.id,
	amount: amount(),
	window: over.id,
	status: null,
	resets_at: null,
	resets_at_ms: null,
	tier: "",
	shared: true,
	...over,
});

const report = (
	over: Partial<UsageReport> & { provider: string },
): UsageReport => ({
	fetched_at: NOW,
	limits: [],
	notes: null,
	identity: null,
	consecutive_failures: 0,
	usage_unavailable: false,
	next_probe_at_ms: null,
	credential_invalid: false,
	age_ms: 0,
	state: "available",
	...over,
});

const payload = (reports: UsageReport[], source = "cached"): UsagePayload => ({
	reports,
	source,
	fetched_at: NOW,
});

const noop = () => undefined;

/**
 * A subscription account: the account-wide 5-hour and 7-day umbrellas plus the
 * per-model tier caps that sit under them. This is the shape the Anthropic
 * OAuth endpoint actually returns.
 */
const anthropic = report({
	provider: "anthropic",
	identity: "damian@example.com",
	fetched_at: NOW - 30_000,
	limits: [
		limit({
			id: "five_hour",
			label: "5-hour",
			amount: amount({
				used: 62,
				limit: 100,
				remaining: 38,
				used_fraction: 0.62,
				unit: "percent",
			}),
			resets_at_ms: NOW + 3 * HOUR + 24 * MINUTE,
			shared: true,
		}),
		limit({
			id: "seven_day",
			label: "7-day",
			amount: amount({
				used: 88,
				limit: 100,
				remaining: 12,
				used_fraction: 0.88,
				unit: "percent",
			}),
			resets_at_ms: NOW + 2 * DAY + 11 * HOUR,
			shared: true,
		}),
		limit({
			id: "seven_day_opus",
			label: "7-day, Opus",
			amount: amount({
				used: 100,
				limit: 100,
				remaining: 0,
				used_fraction: 1,
				unit: "percent",
			}),
			resets_at_ms: NOW + 2 * DAY + 11 * HOUR,
			tier: "opus",
			shared: false,
		}),
		limit({
			id: "seven_day_sonnet",
			label: "7-day, Sonnet",
			amount: amount({
				used: 41,
				limit: 100,
				remaining: 59,
				used_fraction: 0.41,
				unit: "percent",
			}),
			resets_at_ms: NOW + 2 * DAY + 11 * HOUR,
			tier: "sonnet",
			shared: false,
		}),
	],
});

/** A pay-per-token key with a real credit balance and a cap to draw it against. */
const openrouter = report({
	provider: "openrouter",
	identity: "sk-or-…f3a1",
	fetched_at: NOW - 45_000,
	limits: [
		limit({
			id: "credits",
			label: "Credits",
			amount: amount({ used: 12.4, limit: 40, unit: "usd" }),
			shared: true,
		}),
	],
});

/** A percent-only provider: utilisation, with no money anywhere in the report. */
const openai = report({
	provider: "openai",
	identity: "damian@example.com",
	fetched_at: NOW - 20_000,
	limits: [
		limit({
			id: "primary",
			label: "Weekly",
			amount: amount({
				used: 37,
				limit: 100,
				remaining: 63,
				used_fraction: 0.37,
				unit: "percent",
			}),
			resets_at_ms: NOW + 4 * DAY,
			shared: true,
		}),
		limit({
			id: "secondary",
			label: "Weekly, reasoning",
			amount: amount({
				used: 91,
				limit: 100,
				remaining: 9,
				used_fraction: 0.91,
				unit: "percent",
			}),
			resets_at_ms: NOW + 4 * DAY,
			tier: "o-series",
			shared: false,
		}),
	],
});

/**
 * A remaining-only balance — what both balance fetchers report, since neither
 * vendor publishes a limit to derive spend from. It has no measurable
 * fraction, so it must print its number and draw no fill.
 */
const deepseek = report({
	provider: "deepseek",
	identity: "sk-…9c2b",
	fetched_at: NOW - 60_000,
	limits: [
		limit({
			id: "balance",
			label: "Balance",
			amount: amount({ remaining: 519.86, unit: "usd" }),
			shared: true,
		}),
	],
});

/**
 * A percent window with its fraction stated, the way every OAuth utilisation
 * fetcher reports one (Anthropic, OpenAI, Z.AI, xAI): `used` is the PERCENT
 * against a limit of 100, and `used_fraction` says so explicitly so `2` is
 * never read as 200%.
 *
 * Mind the argument order: `window` comes BEFORE `tier`, and a tier row must
 * pass both (its window is the shared window's name, e.g. `"7 day"`) — a tier
 * string in the `window` slot silently makes the row account-wide, which both
 * un-indents it and lets it win the binding.
 */
const percentLimit = (
	id: string,
	label: string,
	percent: number,
	resetsAtMs: number | null,
	window = label,
	tier = "",
): UsageLimit =>
	limit({
		id,
		label,
		window,
		tier,
		amount: amount({
			used: percent,
			limit: 100,
			remaining: 100 - percent,
			used_fraction: percent / 100,
			unit: "percent",
		}),
		resets_at_ms: resetsAtMs,
		shared: tier === "",
	});

/**
 * One of several signed-in accounts of the SAME provider — the multi-account
 * case the real 11-report response surfaced. The identity is what tells the
 * blocks apart (the React key is `provider:identity`), so each account carries
 * a distinct redaction-shaped stand-in of the length a real email has.
 */
const anthropicAccount = (
	identity: string,
	limits: UsageLimit[],
): UsageReport =>
	report({ provider: "anthropic", identity, fetched_at: NOW - 45_000, limits });

const meta: Meta<typeof UsageDialog> = {
	title: "chat-usage",
	component: UsageDialog,
	parameters: { layout: "centered" },
};
export default meta;
type Story = StoryObj<typeof UsageDialog>;

const base = {
	onClose: noop,
	onFetchLive: noop,
	now: NOW,
};

const ultraReports = [
	report({
		provider: "google-ai-ultra",
		identity: "personal@example.test",
		fetched_at: 0,
		state: "unavailable",
	}),
	report({
		provider: "google-ai-ultra",
		identity: "work@example.test",
		fetched_at: NOW - MINUTE,
		state: "unavailable",
	}),
];

export const UltraPassiveUsage: Story = {
	args: {
		...base,
		payload: payload(ultraReports),
		passiveOnly: true,
		onFetchLive: undefined,
	},
};

export const UltraMixedUsage: Story = {
	args: { ...base, payload: payload([...ultraReports, openai]) },
};

/**
 * The main case: four providers, eight windows, every status present.
 *
 * This is the frame the column alignment and the shared/tier hierarchy are
 * judged on. Anthropic's Opus cap is at 100% while its binding window — the
 * account-wide 7-day — is at 88%, which is exactly the distinction the
 * binding rule exists to make: the account is near its limit, not dead.
 */
export const MultiProvider: Story = {
	args: {
		...base,
		payload: payload([anthropic, openai, openrouter, deepseek]),
	},
};

/** A percent-only provider on its own, where no row carries a currency. */
export const PercentOnly: Story = {
	args: { ...base, payload: payload([openai]) },
};

/**
 * Kimi on a current plan: a 5-hour window and the MONTHLY pool, no weekly one.
 *
 * New Kimi plans expose `5h + monthly`; legacy plans keep the weekly window,
 * so a frame that always shows three rows is a frame for a plan most accounts
 * no longer have. The monthly pool is the case this frame exists for: it has
 * STARTED at 0.06% (`used: 0.06`, no limit, fraction `0.0006`), which
 * zero-places rounding would print as `0%` — indistinguishable from a window
 * nothing has been consumed from. The ROW must read `<1%`. In this fixture the
 * 5h window binds (1% over 0.06%), so the block heading reads `5h limit 1%`;
 * the heading's sub-1% path is pinned by the binding-summary test, and
 * `KimiMonthlyBinding` below is the frame that shows it.
 */
export const KimiMonthly: Story = {
	args: {
		...base,
		payload: payload([
			report({
				provider: "kimi",
				identity: null,
				fetched_at: NOW,
				age_ms: 0,
				state: "available",
				limits: [
					limit({
						id: "kimi:0",
						label: "5h limit",
						window: "5h limit",
						amount: amount({
							used: 1,
							limit: 100,
							remaining: 99,
							used_fraction: 0.01,
							unit: "unknown",
						}),
						resets_at_ms: NOW + 4 * HOUR + 16 * MINUTE,
						shared: true,
					}),
					limit({
						id: "kimi:monthly-total",
						label: "Monthly total",
						window: "monthly",
						amount: amount({
							used: 0.06,
							limit: null,
							remaining: 99.94,
							used_fraction: 0.0006,
							unit: "percent",
						}),
						resets_at_ms: NOW + 31 * DAY + 5 * HOUR,
						shared: true,
					}),
				],
			}),
		]),
	},
};

/**
 * The same report with the 5h window UNTOUCHED, so the monthly pool binds.
 *
 * `KimiMonthly` cannot exercise the heading's sub-1% path: its 1% 5h window
 * outranks the 0.06% monthly one, so the header reads `5h limit 1%` while the
 * monthly ROW reads `<1%`. A `<1%` row under a heading that answered the same
 * question differently (`Monthly total 0%`) is exactly the defect this pair
 * exists to prevent, so here the 5h row sits at zero and the heading must read
 * `Monthly total <1%`. Both rows stay: the frame shows WHICH row the heading
 * bound, not a month-only report.
 */
export const KimiMonthlyBinding: Story = {
	args: {
		...base,
		payload: payload([
			report({
				provider: "kimi",
				identity: null,
				fetched_at: NOW,
				age_ms: 0,
				state: "available",
				limits: [
					limit({
						id: "kimi:0",
						label: "5h limit",
						window: "5h limit",
						amount: amount({
							used: 0,
							limit: 100,
							remaining: 100,
							used_fraction: 0,
							unit: "unknown",
						}),
						resets_at_ms: NOW + 4 * HOUR + 16 * MINUTE,
						shared: true,
					}),
					limit({
						id: "kimi:monthly-total",
						label: "Monthly total",
						window: "monthly",
						amount: amount({
							used: 0.06,
							limit: null,
							remaining: 99.94,
							used_fraction: 0.0006,
							unit: "percent",
						}),
						resets_at_ms: NOW + 31 * DAY + 5 * HOUR,
						shared: true,
					}),
				],
			}),
		]),
	},
};

/** A remaining-only balance: a number, no fill, and the words "not reported". */
export const RemainingBalance: Story = {
	args: { ...base, payload: payload([deepseek]) },
};

/**
 * The first paint of an open, before either read has answered.
 *
 * THIS IS THE STATE EVERY OPEN PAINTS FIRST, and that is what the frame is for.
 * The container ENTERS on the automatic check (`mode` starts at `auto`), so its
 * first paint is `fetching` with no payload and no ask — the skeleton body under
 * the check's own label, with the action ENABLED. Two earlier versions of this
 * story were pictures of states the container cannot produce: one left
 * `fetching` at its `false` default and photographed `Ask providers now`, and
 * the next let it carry a third in-flight label (`Reading cached usage`) from a
 * branch no wiring could reach. That label and the flag that fed it are gone
 * now — the in-flight label has two arms, ask and check — so this row is the
 * reachable first paint by construction rather than by an argument, and the
 * committed frame is taken from it rather than from a state beside it.
 */
export const Loading: Story = {
	args: { ...base, payload: null, loading: true, fetching: true },
};

/**
 * The automatic cache-aware check after the cached snapshot painted.
 *
 * It is live, but not a forced provider ask: this is the state a newly stored
 * account reaches when `/usage` opens, and the label must not imply the user
 * pressed the explicit refresh action.
 */
export const Checking: Story = {
	args: {
		...base,
		payload: payload([anthropic, openrouter]),
		fetching: true,
	},
};

/** No provider publishes quota, or none is signed in. */
export const Empty: Story = {
	args: { ...base, payload: payload([]) },
};

/** The backend refused or could not be reached; the message is the backend's. */
export const QueryError: Story = {
	args: {
		...base,
		payload: null,
		error:
			"This backend does not support the requested desktop control. Update the backend and try again.",
	},
};

/**
 * Live numbers have been asked for and the request is still out.
 *
 * The cached numbers stay on screen throughout, which the container now really
 * produces: `live` is part of the query key, so asking starts a query with no
 * cached entry, and `placeholderData: keepPreviousData` is what keeps the
 * previous payload rendering while it loads. Before that this frame was a
 * picture of a state the shipped wiring could not reach — the real behaviour
 * replaced the whole table with the word `Loading` for the duration of the
 * probe. `loading` is left at `false` deliberately: with placeholder data in
 * hand react-query reports `isLoading: false`, which is the combination the
 * container passes here.
 */
export const Fetching: Story = {
	args: {
		...base,
		payload: payload([anthropic, openrouter]),
		fetching: true,
		asked: true,
	},
};

/**
 * A block the description's age does not speak for.
 *
 * The background warmer only refreshes the ACTIVE provider, so an idle one is
 * supposed to be minutes old — this block is 40 minutes behind the response
 * stamp, which is past the cache's own freshness contract, so it says so and
 * its dots drop to the dim ramp. The fresh block beside it is unmarked.
 */
export const StaleReport: Story = {
	args: {
		...base,
		payload: payload([
			report({
				...anthropic,
				fetched_at: NOW - 40 * MINUTE,
				age_ms: 40 * MINUTE,
			}),
			openrouter,
		]),
	},
};

/**
 * The probe is failing, and the last-known numbers keep rendering under the
 * note. A view that dropped them would answer "how much is left?" with
 * nothing, when it knows the answer as of two hours ago.
 */
export const UnavailableWithLastKnown: Story = {
	args: {
		...base,
		payload: payload([
			report({
				provider: "kimi",
				identity: "damian@example.com",
				fetched_at: NOW - 2 * HOUR,
				age_ms: 2 * HOUR,
				usage_unavailable: true,
				consecutive_failures: 4,
				next_probe_at_ms: NOW + 15 * MINUTE,
				state: "unavailable",
				limits: [
					limit({
						id: "coding_plan",
						label: "Coding plan",
						amount: amount({
							used: 94,
							limit: 100,
							remaining: 6,
							used_fraction: 0.94,
							unit: "percent",
						}),
						resets_at_ms: NOW + 6 * HOUR,
						shared: true,
					}),
				],
			}),
			openrouter,
		]),
	},
};

/**
 * A dead OAuth grant — the one state here with a remedy the user can act on,
 * so the note names the command instead of an age. `/login xai` is runnable
 * exactly as printed.
 */
export const ReauthRequired: Story = {
	args: {
		...base,
		payload: payload([
			report({
				provider: "xai",
				identity: "damian@example.com",
				fetched_at: NOW - 2 * DAY,
				age_ms: 2 * DAY,
				credential_invalid: true,
				usage_unavailable: true,
				consecutive_failures: 9,
				state: "reauth_required",
				limits: [
					limit({
						id: "credits",
						label: "Credits",
						amount: amount({
							used: 100,
							limit: 100,
							remaining: 0,
							used_fraction: 1,
							unit: "percent",
						}),
						shared: true,
					}),
				],
			}),
			openrouter,
		]),
	},
};

/**
 * A provider that answered with no numbers at all, beside one that has some.
 *
 * The unmeasurable rows draw an outlined dot and a DOTTED rule — not a track at
 * zero, which would be a claim that nothing has been spent — and the toolbar
 * tally counts them as "not reported" rather than folding them into a healthy
 * count. The rule is on the `ink-dim` ramp: it is the entire distinction
 * between "reports nothing" and "at zero", which makes it structural and puts
 * it on the 3:1 floor that `ink-disabled` is exempt from.
 */
export const NotReported: Story = {
	args: {
		...base,
		payload: payload([
			report({
				provider: "mistral",
				identity: "sk-…7d14",
				limits: [
					limit({
						id: "monthly",
						label: "Monthly",
						amount: amount({ unit: "unknown" }),
					}),
					limit({
						id: "requests",
						label: "Requests",
						amount: amount({ limit: 100000, unit: "requests" }),
					}),
				],
			}),
			openrouter,
		]),
	},
};

/**
 * Real-account density: the one state where the body overflows its scroll box.
 *
 * The committed `real-data/` frames are the only other evidence at this
 * density and they cannot be re-derived on demand — they need the local
 * backend to return its cached reports, which it only does while its
 * credentials can reach every provider's quota endpoint. This story is the
 * same density built from fixtures, so the sweep can always re-take it: eleven
 * reports and twenty-eight windows, which is the shape the machine's live
 * response actually had (five of the eleven are `anthropic`, because one
 * provider can hold several signed-in accounts — the multi-account case the
 * React key `provider:identity` exists for).
 *
 * Every label, unit and window name is a real fetcher's own (`usage.py`), and
 * the identities are the shape-preserving stand-ins the real-data capture
 * redacts to, so the row heights are the heights the real frame photographs.
 * The status mix is a working machine's, not a demo of every colour: mostly
 * ok, four near limit, one dead weekly window, two remaining-only balances.
 *
 * This is the frame the scroll fold is judged on. Captured at 1100x1000 —
 * `real-data`'s own viewport — where the body cap `min(60vh,520px)` bottoms
 * out at 520px against roughly 1300px of content, so the fold is deep and
 * unambiguous rather than a row or two of overhang. What must hold, per the
 * design finding it answers (D4): the cut at the bottom is a 20px FADE, not a
 * hard clip through a row's glyphs; a `border-control` rule closes the body
 * while it scrolls; and — the half of the finding the non-overflowing stories
 * prove — nothing of the sort is drawn by the states whose content fits.
 */
export const Dense: Story = {
	args: {
		...base,
		payload: payload([
			anthropicAccount("team@example.com", [
				percentLimit("five_hour", "5 hour", 62, NOW + 3 * HOUR + 24 * MINUTE),
				percentLimit("seven_day", "7 day", 88, NOW + 2 * DAY + 11 * HOUR),
				percentLimit(
					"seven_day_opus",
					"7 day (Opus)",
					100,
					NOW + 2 * DAY + 11 * HOUR,
					"7 day",
					"opus",
				),
			]),
			anthropicAccount("damian@example.com", [
				percentLimit("five_hour", "5 hour", 12, NOW + 4 * HOUR),
				percentLimit("seven_day", "7 day", 34, NOW + 5 * DAY + 3 * HOUR),
				percentLimit(
					"seven_day_opus",
					"7 day (Opus)",
					3,
					NOW + 5 * DAY + 3 * HOUR,
					"7 day",
					"opus",
				),
				percentLimit(
					"seven_day_sonnet",
					"7 day (Sonnet)",
					9,
					NOW + 5 * DAY + 3 * HOUR,
					"7 day",
					"sonnet",
				),
			]),
			anthropicAccount("ops@example.com", [
				percentLimit("five_hour", "5 hour", 95, NOW + 41 * MINUTE),
				percentLimit("seven_day", "7 day", 100, NOW + DAY + 6 * HOUR),
				percentLimit(
					"seven_day_sonnet",
					"7 day (Sonnet)",
					41,
					NOW + DAY + 6 * HOUR,
					"7 day",
					"sonnet",
				),
				// The pay-as-you-go meter that tops up an exhausted plan; the
				// real fetcher reports it only when the account has it enabled.
				limit({
					id: "extra_usage",
					label: "Extra usage",
					amount: amount({
						used: 3.2,
						limit: 40,
						remaining: 36.8,
						unit: "usd",
					}),
					window: "1 month",
					resets_at_ms: NOW + 19 * DAY,
					shared: true,
				}),
			]),
			anthropicAccount("build@example.com", [
				percentLimit("five_hour", "5 hour", 8, NOW + 2 * HOUR + 10 * MINUTE),
				percentLimit("seven_day", "7 day", 21, NOW + 3 * DAY + 18 * HOUR),
				percentLimit(
					"seven_day_opus",
					"7 day (Opus)",
					73,
					NOW + 3 * DAY + 18 * HOUR,
					"7 day",
					"opus",
				),
			]),
			anthropicAccount("lab@example.com", [
				percentLimit("five_hour", "5 hour", 44, NOW + 80 * MINUTE),
				percentLimit("seven_day", "7 day", 57, NOW + 6 * DAY + 2 * HOUR),
				percentLimit(
					"seven_day_opus",
					"7 day (Opus)",
					66,
					NOW + 6 * DAY + 2 * HOUR,
					"7 day",
					"opus",
				),
			]),
			openai,
			report({
				provider: "zai",
				identity: "sk-…4417",
				fetched_at: NOW - 90_000,
				limits: [
					percentLimit(
						"tokens_7d",
						"Token quota (7 day)",
						54,
						NOW + 4 * DAY,
						"7 day",
					),
					percentLimit(
						"requests_30d",
						"Request quota (30 day)",
						7,
						NOW + 12 * DAY,
						"30 day",
					),
					limit({
						id: "zread_30d",
						label: "Zread quota (30 day)",
						amount: amount({
							used: 12,
							limit: 100,
							remaining: 88,
							used_fraction: 0.12,
							unit: "percent",
						}),
						window: "30 day",
						resets_at_ms: NOW + 12 * DAY,
						tier: "zread",
					}),
				],
			}),
			report({
				provider: "kimi",
				identity: "damian@example.com",
				fetched_at: NOW - 2 * MINUTE,
				limits: [
					percentLimit("coding_5h", "Coding plan (5 hour)", 71, NOW + 2 * HOUR),
					percentLimit(
						"coding_7d",
						"Coding plan (7 day)",
						94,
						NOW + DAY + 9 * HOUR,
					),
					limit({
						id: "balance",
						label: "Balance (USD)",
						amount: amount({ remaining: 63.5, unit: "usd" }),
						window: "lifetime",
						shared: true,
					}),
				],
			}),
			report({
				provider: "xai",
				identity: "xai-…8e02",
				fetched_at: NOW - 3 * MINUTE,
				limits: [percentLimit("credits", "Credits", 26, NOW + 9 * DAY)],
			}),
			openrouter,
			deepseek,
		]),
	},
};

/**
 * The dialog in a narrow frame.
 *
 * Captured at a 720px viewport (`scripts/capture-evidence.mjs`) rather than
 * wrapped in a narrow div: the dialog is portal-rendered and viewport-fixed,
 * so a wrapper constrains nothing and the frame would be a picture of the wide
 * layout under a false name. The bar is a redundant picture of a number
 * already on the row, so it is what a narrow frame takes space from first;
 * the label truncates rather than pushing the numbers off the row, because it
 * is the one column a reader can still identify from a prefix.
 */
export const Narrow: Story = {
	args: { ...base, payload: payload([anthropic, deepseek]) },
};

// Captured live Muse receipt on 2026-10-14: 0% current, 99% weekly.
// Keep the percentages (zero is legitimate), but pin the clock and use a
// synthetic identity so these frames never expose the operator's account.
const museAllowance = report({
	provider: "meta-muse",
	identity: "subscriber@example.test",
	fetched_at: NOW - 30_000,
	notes: "Last response allowance; refresh does not query Muse.",
	limits: [
		percentLimit("meta-muse:window", "5 hour", 0, NOW + 5 * HOUR),
		percentLimit("meta-muse:weekly", "7 day", 99, NOW + 4 * DAY),
	],
});

export const MusePassiveCurrent: Story = {
	args: { ...base, payload: payload([museAllowance], "live") },
};

export const MuseSignInUnknown: Story = {
	args: {
		...base,
		payload: payload(
			[
				{
					...museAllowance,
					fetched_at: NOW - 2 * DAY,
					limits: [],
					state: "unavailable",
					notes:
						"Stale sign-in allowance; current usage unknown; refresh does not query Muse.",
				},
			],
			"live",
		),
	},
};

export const MusePassiveExpired: Story = {
	args: {
		...base,
		now: NOW + 6 * 60_000,
		payload: payload([museAllowance], "live"),
	},
};

export const MuseNoObservation: Story = {
	args: {
		...base,
		payload: payload(
			[
				{
					...museAllowance,
					fetched_at: 0,
					limits: [],
					state: "unavailable",
					notes:
						"No allowance observation recorded; refresh does not query Muse.",
				},
			],
			"live",
		),
	},
};

/** Synthetic normalized allowances, never provider funding/eligibility guesses. */
export const IncludedExhaustedPaidCredits: Story = {
	args: {
		...base,
		payload: payload([
			report({
				provider: "openai",
				identity: null,
				limits: [
					percentLimit("included", "Included", 100, NOW + DAY),
					limit({
						id: "paid",
						label: "Extra credits",
						paid_fallback: true,
						available: true,
						amount: amount({ remaining: 61899.95877, unit: "credits" }),
					}),
				],
			}),
		]),
	},
};

export const PaidCreditsSpendUnavailable: Story = {
	args: {
		...base,
		payload: payload([
			report({
				provider: "openai",
				identity: null,
				limits: [
					limit({
						id: "paid",
						label: "Extra credits",
						paid_fallback: true,
						available: false,
						amount: amount({ remaining: 61899.95877, unit: "credits" }),
					}),
				],
			}),
		]),
	},
};

/* ---------------------------------------------------------------------------
 * The reset-credit surface
 *
 * Six outcomes, a confirmation and an in-flight state, all driven by the REAL
 * machine from `usage-view-model.ts` -- the fixtures below are states that
 * machine can be in, not a story-shaped imitation of them. What to look for:
 *
 * - The chip rides the account's own heading line, so the block's rows do not
 *   move when it appears, and the binding numbers on the right do not re-flow.
 * - The confirmation sits inline in the block it spends on; Cancel carries the
 *   focus and Confirm is the primary action.
 * - The RESULT LINE OUTLIVES THE CHIP. The `ResetOutcome*` frames below all
 *   carry zero credits -- which is exactly why the chip is gone and why a
 *   result drawn beside it would disappear at the moment it matters.
 * ---------------------------------------------------------------------- */

/** The ref a real OpenAI report carries; the key a reset state is filed under. */
const RESET_REF = "cred-openai-1";

/** The OpenAI account, with credits on it (`credits: 0` after a spend). */
const resettable = (credits = 3): UsageReport => ({
	...openai,
	resets_available: credits,
	credential_ref: RESET_REF,
});

/** Story-only controls: real states, inert handlers. */
const resetControls = (
	state: AccountResetState,
	report: UsageReport,
): UsageResetControls => ({
	states: {
		[resetAccountKey({ provider: report.provider, credentialRef: RESET_REF })]:
			state,
	},
	canReset,
	onAsk: noop,
	onConfirm: noop,
	onCancel: noop,
	onDismiss: noop,
});

/** Idle with credits: the chip is on the heading line, and nothing else moved. */
export const ResetIdle: Story = {
	args: {
		...base,
		payload: payload([resettable(), anthropic]),
		reset: resetControls(
			{ phase: "idle", pendingRedeemRequestId: null },
			resettable(),
		),
	},
};

/** The confirmation: the cost is stated, Cancel holds the focus. */
export const ResetConfirm: Story = {
	args: {
		...base,
		payload: payload([resettable()]),
		reset: resetControls(
			{
				phase: "confirm",
				redeemRequestId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
			},
			resettable(),
		),
	},
};

/** In flight: both buttons are inert, and the wait names the account. */
export const ResetBusy: Story = {
	args: {
		...base,
		payload: payload([resettable()]),
		reset: resetControls(
			{
				phase: "busy",
				redeemRequestId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
			},
			resettable(),
		),
	},
};

/** A spent credit: the chip is gone because there are none left, the result is not. */
export const ResetOutcomeReset: Story = {
	args: {
		...base,
		payload: payload([resettable(0)]),
		reset: resetControls(
			{
				phase: "result",
				redeemRequestId: null,
				result: {
					outcome: "reset",
					windowsReset: 2,
					detail: "",
					refused: false,
				},
			},
			resettable(0),
		),
	},
};

/** Already applied by a retry: the credit count did not move. */
export const ResetOutcomeAlreadyRedeemed: Story = {
	args: {
		...base,
		payload: payload([resettable(2)]),
		reset: resetControls(
			{
				phase: "result",
				redeemRequestId: null,
				result: {
					outcome: "already_redeemed",
					windowsReset: 0,
					detail: "",
					refused: false,
				},
			},
			resettable(2),
		),
	},
};

/** Nothing left to spend: neutral, and the line says nothing was spent. */
export const ResetOutcomeNoCredit: Story = {
	args: {
		...base,
		payload: payload([resettable(0)]),
		reset: resetControls(
			{
				phase: "result",
				redeemRequestId: null,
				result: {
					outcome: "no_credit",
					windowsReset: 0,
					detail: "",
					refused: false,
				},
			},
			resettable(0),
		),
	},
};

/** No window needed clearing: the credit was still not spent. */
export const ResetOutcomeNothingToReset: Story = {
	args: {
		...base,
		payload: payload([resettable(3)]),
		reset: resetControls(
			{
				phase: "result",
				redeemRequestId: null,
				result: {
					outcome: "nothing_to_reset",
					windowsReset: 0,
					detail: "",
					refused: false,
				},
			},
			resettable(3),
		),
	},
};

/** The unknown arm: the only line allowed to say the credit's fate is unknown. */
export const ResetOutcomeFailed: Story = {
	args: {
		...base,
		payload: payload([resettable(2)]),
		reset: resetControls(
			{
				phase: "result",
				/*
				 * The id is KEPT here, and that is the point of the picture: the
				 * retry affordance beside the line is only honest because this state
				 * still owes the vendor the id it already spent.
				 */
				redeemRequestId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
				result: {
					outcome: "failed",
					windowsReset: 0,
					detail: "",
					refused: false,
				},
			},
			resettable(2),
		),
	},
};

/** Refused before anything was sent: nothing was spent, and the id is still owed. */
export const ResetOutcomeRefused: Story = {
	args: {
		...base,
		payload: payload([resettable(3)]),
		reset: resetControls(
			{
				phase: "result",
				redeemRequestId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
				result: {
					outcome: "refused",
					windowsReset: 0,
					detail: "",
					refused: true,
				},
			},
			resettable(3),
		),
	},
};

/* -------------------------------------------------------------------------
 * Spend run rates and Radient key/user spend
 *
 * `spend_run_rate` is computed in Python over the viewer's own spend history
 * and omitted (or null) until its estimator has enough unbroken data. Radient's
 * spend rows are informational `limits` entries with no `limit`, `remaining`,
 * or `used_fraction`, so they draw dotted rules and never grade `usage_health`.
 * ---------------------------------------------------------------------- */

const runRate = (
	over: Partial<NonNullable<UsageReport["spend_run_rate"]>> = {},
) => ({
	daily_usd: 2.85,
	// Deliberately not 30 * daily_usd: the backend estimator is authoritative.
	monthly_usd: 84.2,
	scope: "key" as const,
	basis: "ewma-14d",
	sample_days: 21,
	as_of_ms: NOW - 45_000,
	...over,
});

const openrouterSpendRunRateReport = report({
	provider: "openrouter",
	identity: "sk-or-…f3a1",
	fetched_at: NOW - 45_000,
	spend_run_rate: runRate({ scope: "key" }),
	limits: [
		limit({
			id: "openrouter:balance",
			label: "Credits balance",
			amount: amount({ remaining: 27.6, unit: "usd" }),
			window: "lifetime",
			status: "ok",
			detail: "10.00 USD promotional grant remaining",
		}),
		limit({
			id: "openrouter:spend",
			label: "Key spend",
			amount: amount({ used: 34.1, unit: "usd" }),
			window: "lifetime",
			detail: "$1.24 today · $8.60 this week · $34.10 this month",
		}),
		limit({
			id: "openrouter:total-spend",
			label: "Total spend",
			amount: amount({ used: 212.48, unit: "usd" }),
			window: "lifetime",
			detail: "",
		}),
	],
});

const radientOauthRunRateReport = report({
	provider: "radient",
	identity: "damian@example.com",
	fetched_at: NOW - 30_000,
	spend_run_rate: runRate({
		daily_usd: 2.05,
		monthly_usd: 61.9,
		scope: "account",
		basis: "ewma-14d-account",
		sample_days: 18,
	}),
	limits: [
		limit({
			id: "radient:balance",
			label: "Credit balance (USD)",
			amount: amount({ remaining: 42.18, unit: "usd" }),
			window: "lifetime",
			status: "ok",
		}),
		limit({
			id: "radient:user-spend",
			label: "Your spend",
			amount: amount({ used: 61.4, unit: "usd" }),
			window: "monthly",
			paid_fallback: false,
			shared: false,
			detail: "Last 30 days · $61.40 own",
		}),
	],
});

const radientKeyRunRateReport = report({
	provider: "radient",
	identity: "rk-…9c2e",
	fetched_at: NOW - 60_000,
	spend_run_rate: runRate({
		daily_usd: 3.14,
		monthly_usd: 92.75,
		scope: "key",
	}),
	limits: [
		limit({
			id: "radient:balance",
			label: "Credit balance (USD)",
			amount: amount({ remaining: 42.18, unit: "usd" }),
			window: "lifetime",
			status: "ok",
		}),
		limit({
			id: "radient:key-spend",
			label: "Key spend",
			amount: amount({ used: 84.2, unit: "usd" }),
			window: "monthly",
			paid_fallback: false,
			shared: false,
			detail: "Last 30 days · $84.20 own · $312.55 team",
		}),
	],
});

/** OpenRouter with credits balance, period-split key spend, and key run rates. */
export const OpenRouterSpendRunRate: Story = {
	args: {
		...base,
		payload: payload([openrouterSpendRunRateReport]),
	},
};

/** Radient OAuth: credit balance plus the signed-in user's own spend and rate. */
export const RadientOauthSpendRunRate: Story = {
	args: {
		...base,
		payload: payload([radientOauthRunRateReport]),
	},
};

/** Radient API key: key-scoped 30-day spend with own/team context and run rates. */
export const RadientKeySpendRunRate: Story = {
	args: {
		...base,
		payload: payload([radientKeyRunRateReport]),
	},
};

/** Older backend or insufficient data: no run-rate lane and no `detail` lines. */
export const SpendRunRateUnavailable: Story = {
	args: (() => {
		// Older cached reports omit `spend_run_rate` outright rather than nulling it.
		const { spend_run_rate: _omittedRunRate, ...radientKeyWithoutRunRate } =
			radientKeyRunRateReport;
		return {
			...base,
			payload: payload([
				report({
					provider: "openrouter",
					identity: "sk-or-…f3a1",
					fetched_at: NOW - 45_000,
					spend_run_rate: null,
					limits: [
						limit({
							id: "openrouter:balance",
							label: "Credits balance",
							amount: amount({ remaining: 27.6, unit: "usd" }),
							window: "lifetime",
							status: "ok",
						}),
						limit({
							id: "openrouter:spend",
							label: "Key spend",
							amount: amount({ used: 34.1, unit: "usd" }),
							window: "lifetime",
						}),
					],
				}),
				radientKeyWithoutRunRate,
			]),
		};
	})(),
};

/**
 * Enough accounts to overflow the dialog's `min(60vh, 520px)` scroll box, with a
 * Radient card last: scrolling to the end shows the card's attached run-rate
 * lane with the dialog's 16px bottom inset rather than flush against the footer divider.
 */
export const SpendRunRatesOverflow: Story = {
	args: {
		...base,
		payload: payload([
			anthropic,
			openrouterSpendRunRateReport,
			openai,
			radientOauthRunRateReport,
			deepseek,
			radientKeyRunRateReport,
		]),
	},
};
