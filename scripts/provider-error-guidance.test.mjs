import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * WHAT A CHAT ROW OFFERS WHEN A PROVIDER ACCOUNT FAILED — the matcher alone.
 *
 * The rendered half (the affordance's markup and its route) lives in
 * `scripts/canonical-notice.test.mjs`; this file drives the DECISION, which is
 * where the two review risks sit: a classifier that fires on text it should not
 * (half a transcript would grow a button), and one that misses the rows the
 * runtime actually produces (the report stops where the reader's remedy should
 * start).
 *
 * The families are the ones named in the module's header, each quoted from a
 * text this product or its backend produces - so each has a case below, and the
 * negative cases pin the "narrow" promise: ordinary words about credit, quota
 * or signing in must NOT earn an affordance.
 */

const bundle = await build({
	stdin: {
		contents:
			'export * from "./src/renderer/src/features/chat/canonical/provider-error-guidance"; export { t } from "@shared/i18n";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "neutral",
	write: false,
	tsconfig: "tsconfig.web.json",
});
const {
	canSwitchModelOnNotice,
	providerErrorGuidance,
	providerFailureClass,
	radientOutOfCredits,
	radientOutOfCreditsWording,
	t,
} = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

const PROVIDER_SETTINGS = "/settings?section=providers";
const RADIENT_SETTINGS = "/settings?section=providers&provider=radient";
const RADIENT_ACCOUNT = "/settings?section=radient";

test("the harness's own classification decides when it can", () => {
	assert.deepEqual(
		providerErrorGuidance({
			text: "credentials were rejected",
			category: "auth",
		}),
		{
			label: t("ui.chat.provider_error.action.open_provider_settings"),
			to: PROVIDER_SETTINGS,
		},
	);
	assert.deepEqual(
		providerErrorGuidance({
			text: "402 payment required",
			category: "billing",
		}),
		{
			label: t("ui.chat.provider_error.action.open_provider_settings"),
			to: PROVIDER_SETTINGS,
		},
	);
	assert.deepEqual(
		providerErrorGuidance({
			text: "429 too many requests",
			category: "rate-limit",
		}),
		{
			label: t("ui.chat.provider_error.action.open_provider_settings"),
			to: PROVIDER_SETTINGS,
		},
	);
});

test("a transient limit, quota exhaustion and overload imply different remedies", () => {
	for (const [category, text, expected] of [
		["rate-limit", "HTTP 529: overloaded_error: Overloaded", null],
		["rate-limit", "HTTP 503: service is at capacity.", null],
		[null, "OSError: [Errno 122] Disk quota exceeded", null],
		[null, "Storage quota exceeded for the provider cache", null],
		[null, "Quota exceeded", null],
		[null, "HTTP 429", "rate-limit"],
		["rate-limit", "HTTP 429: service is at capacity", "rate-limit"],
		["rate-limit", "HTTP 429: project quota exceeded", "rate-limit"],
		["rate-limit", "HTTP 429: insufficient_quota", "quota"],
		[null, "Provider quota exceeded", "quota"],
		["auth", "HTTP 429: insufficient_quota", "sign-in"],
		["billing", "HTTP 429: insufficient_quota", "billing"],
	]) {
		assert.equal(
			providerFailureClass({ category, text }),
			expected,
			`${category}: ${text}`,
		);
	}
});

test("a Radient failure gets its own words, and the surface that can act on it", () => {
	assert.deepEqual(
		providerErrorGuidance({
			text: "Radient refused the credential",
			category: "auth",
			provider: "radient/sonar-pro",
		}),
		{
			label: t("ui.chat.provider_error.action.sign_in_radient"),
			to: RADIENT_SETTINGS,
		},
	);
	/*
	 * The billing class lands on the ACCOUNT section, not the grid: the balance,
	 * the verify-to-claim callout and the console's billing entry all live there,
	 * and the grid only signs a provider in (UX round 1, U3).
	 */
	assert.deepEqual(
		providerErrorGuidance({
			text: "402: insufficient credits",
			category: "billing",
			provider: "radient/auto",
		}),
		{
			label: t("ui.chat.provider_error.action.open_radient_account"),
			to: RADIENT_ACCOUNT,
		},
	);
});

test("a category outside the set is the classifier's answer, not the prose's", () => {
	/*
	 * "network" is a known category; its payload quoting an out-of-credits
	 * refusal is some OTHER error's words, and the row must not dress itself in
	 * a remedy the failure is not about.
	 */
	assert.equal(
		providerErrorGuidance({
			text: "connection reset while relaying: insufficient credits",
			category: "network",
		}),
		null,
	);
	assert.equal(
		providerErrorGuidance({
			text: "mcp authorization failed",
			category: "mcp",
		}),
		null,
	);
});

test("the text families cover the rows that carry no classification", () => {
	for (const text of [
		"402: insufficient credits",
		"rate limit or quota exceeded",
		"anthropic: 429 rate_limit_error - credit balance is too low",
	]) {
		assert.deepEqual(
			providerErrorGuidance({ text, category: null }),
			{
				label: t("ui.chat.provider_error.action.open_provider_settings"),
				to: PROVIDER_SETTINGS,
			},
			text,
		);
	}
	assert.deepEqual(
		providerErrorGuidance({
			text: "Sign in to Radient to access your account",
			category: null,
		}),
		{
			label: t("ui.chat.provider_error.action.sign_in_radient"),
			to: RADIENT_SETTINGS,
		},
	);
	/*
	 * `unknown` is the classifier saying it could not decide, which is exactly
	 * where the fallback belongs - the same phrase as a plain notice.
	 */
	assert.deepEqual(
		providerErrorGuidance({
			text: "insufficient credits",
			category: "unknown",
		}),
		{
			label: t("ui.chat.provider_error.action.open_provider_settings"),
			to: PROVIDER_SETTINGS,
		},
	);
});

test("ordinary words earn nothing", () => {
	for (const text of [
		"The user asked about their credit card.",
		"The quota feature is documented in the manual.",
		/*
		 * The gerund near-miss, and the reason this case is worth keeping: the
		 * matcher keys on the plane's own phrase ("sign in to Radient"), and a
		 * broadened matcher that read "signing in" as the same sentence would fail
		 * here (review round 1, R3).
		 */
		"This paragraph mentions signing in to Radient as a concept.",
		"Credit balance updated successfully.",
	]) {
		assert.equal(providerErrorGuidance({ text }), null, text);
	}
});

test("the boundary is the sentence, not the concept: the phrase earns the action", () => {
	/*
	 * The explicit half of R3's boundary: the matcher keys on the EXACT phrase
	 * "sign in to Radient" (the desktop plane's own sentence), wherever a row
	 * carries it - so prose containing it earns the action, and the gerund above
	 * (which does not contain it) earns nothing. Both directions are pinned
	 * rather than left to a comment.
	 */
	assert.deepEqual(
		providerErrorGuidance({
			text: "How do I sign in to Radient from a terminal?",
		}),
		{
			label: t("ui.chat.provider_error.action.sign_in_radient"),
			to: RADIENT_SETTINGS,
		},
	);
});

/*
 * A RADIENT 402 IS NEVER A RATE LIMIT.
 *
 * The runtime files a relayed Radient refusal under `rate-limit` when the
 * relayed label says "rate limit or quota exceeded", so the structured category
 * alone sent a user with an empty balance to "Open provider settings". The text
 * marker for the balance outranks that one category on a Radient-named row, and
 * nowhere else.
 */
const RELAYED_402 =
	"rate limit or quota exceeded (HTTP 402): insufficient credits";

test("a Radient 402 filed under rate-limit is out-of-credits, with the account action", () => {
	const row = {
		text: `[session incident (radient/auto)] rate-limit: ${RELAYED_402}`,
		headline: RELAYED_402,
		category: "rate-limit",
		provider: "radient/auto",
	};
	assert.equal(radientOutOfCredits(row), true);
	assert.deepEqual(providerErrorGuidance(row), {
		label: t("ui.chat.provider_error.action.open_radient_account"),
		to: RADIENT_ACCOUNT,
	});
	assert.deepEqual(radientOutOfCreditsWording(row), {
		label: "billing",
		headline: t("ui.chat.provider_error.headline.out_of_credits", {
			status: " (HTTP 402)",
			body: "insufficient credits",
		}),
	});
});

test("the billing class keeps its own headline, and only the label is the row's", () => {
	const row = {
		text: "[session incident (radient/auto)] billing: HTTP 402: insufficient credits",
		headline: "HTTP 402: insufficient credits",
		category: "billing",
		provider: "radient/auto",
	};
	assert.equal(radientOutOfCredits(row), true);
	assert.deepEqual(radientOutOfCreditsWording(row), {
		label: "billing",
		headline: "HTTP 402: insufficient credits",
	});
});

test("a non-Radient rate limit is untouched, even when it quotes a 402", () => {
	for (const provider of ["anthropic/claude-opus-5", null]) {
		const row = {
			text: `rate-limit: ${RELAYED_402}`,
			headline: RELAYED_402,
			category: "rate-limit",
			provider,
		};
		assert.equal(radientOutOfCredits(row), false, String(provider));
		assert.equal(radientOutOfCreditsWording(row), null, String(provider));
		assert.deepEqual(providerErrorGuidance(row), {
			label: t("ui.chat.provider_error.action.open_provider_settings"),
			to: PROVIDER_SETTINGS,
		});
	}
});

test("a Radient rate limit that is not about the balance stays a rate limit", () => {
	const row = {
		text: "rate-limit: rate limit or quota exceeded (HTTP 429): slow down",
		headline: "rate limit or quota exceeded (HTTP 429): slow down",
		category: "rate-limit",
		provider: "radient/auto",
	};
	assert.equal(radientOutOfCredits(row), false);
	assert.equal(radientOutOfCreditsWording(row), null);
	assert.deepEqual(providerErrorGuidance(row), {
		label: t("ui.chat.provider_error.action.open_provider_settings"),
		to: RADIENT_SETTINGS,
	});
});

test("another category quoting the balance is still the classifier's answer", () => {
	const row = {
		text: "connection reset while relaying: insufficient credits",
		headline: "connection reset while relaying: insufficient credits",
		category: "network",
		provider: "radient/auto",
	};
	assert.equal(radientOutOfCredits(row), false);
	assert.equal(providerErrorGuidance(row), null);
});

test("canSwitchModelOnNotice covers every switchable provider failure class", () => {
	const positiveCases = [
		[
			"rate-limit 429",
			{
				category: "rate-limit",
				provider: "anthropic/claude-opus-5",
				text: "HTTP 429: too many requests",
			},
		],
		[
			"rate-limit overloaded 529",
			{
				category: "rate-limit",
				provider: "anthropic/claude-opus-5",
				text: "transient provider error (HTTP 529): overloaded_error: Overloaded",
			},
		],
		[
			"rate-limit capacity 503",
			{
				category: "rate-limit",
				provider: "openai/gpt-5",
				text: "HTTP 503: service is at capacity.",
			},
		],
		[
			"quota explicit category",
			{
				category: "quota",
				provider: "openai/gpt-5",
				text: "insufficient_quota: usage quota exhausted",
			},
		],
		[
			"billing non-Radient",
			{
				category: "billing",
				provider: "anthropic/claude-opus-5",
				text: "402 payment required: credit balance is too low",
			},
		],
		[
			"billing Radient 402 filed under rate-limit",
			{
				category: "rate-limit",
				provider: "radient/auto",
				text: `[session incident (radient/auto)] rate-limit: ${RELAYED_402}`,
				headline: RELAYED_402,
			},
		],
		[
			"auth Radient",
			{
				category: "auth",
				provider: "radient/auto",
				text: "401 Unauthorized: Sign in to Radient to access your account",
			},
		],
		[
			"auth non-Radient",
			{
				category: "auth",
				provider: "openai/gpt-5",
				text: "403 Forbidden: invalid API key",
			},
		],
		[
			"provider 5xx with row.provider attribution",
			{
				category: "provider",
				provider: "openrouter/qwen/qwen3.8-max",
				text: "502 Bad Gateway: upstream service unavailable",
			},
		],
		[
			"provider 5xx with details.provider_failure attribution",
			{
				category: "provider",
				provider: null,
				text: "503 Service Unavailable",
				providerFailure: {
					provider: "openai",
					model_id: "gpt-5",
					kind: "transient",
					status: 503,
				},
			},
		],
		[
			"provider 5xx with rendered provider-error label",
			{
				category: "provider",
				provider: null,
				text: "transient provider error (HTTP 502): bad gateway",
			},
		],
		[
			"network timeout with row.provider attribution",
			{
				category: "network",
				provider: "anthropic/claude-opus-4-8",
				text: "provider timeout: ReadTimeout: stream stalled: no data for 180s",
			},
		],
		[
			"network connection reset with incident head attribution",
			{
				category: "network",
				provider: null,
				text: "[session incident (radient/auto)] network: connection reset while relaying: insufficient credits",
			},
		],
		[
			"network with details.provider_failure attribution",
			{
				category: "network",
				provider: null,
				text: "ECONNREFUSED",
				providerFailure: {
					provider: "ollama",
					model_id: "llama3",
					kind: "network",
				},
			},
		],
		[
			"network with rendered provider timeout label",
			{
				category: "network",
				provider: null,
				text: "provider timeout: ReadTimeout",
			},
		],
		[
			"unknown with details.provider_failure switchable kind",
			{
				category: "unknown",
				provider: null,
				text: "Provider refused the completion",
				providerFailure: {
					provider: "meta",
					model_id: "muse-ember-1.1",
					kind: "transient",
					status: 502,
				},
			},
		],
		[
			"unknown with details.provider_failure switch_model_suggested",
			{
				category: "unknown",
				provider: null,
				text: "Unclassified model failure",
				providerFailure: {
					kind: "unknown",
					switch_model_suggested: true,
				},
			},
		],
		[
			"unknown with rendered transient provider error and provider attribution",
			{
				category: "unknown",
				provider: "anthropic/claude-opus-5",
				text: "transient provider error: ReadError",
			},
		],
		[
			"unknown with rendered provider timeout and incident head attribution",
			{
				category: "unknown",
				provider: null,
				text: "[session incident (anthropic/claude-opus-5)] unknown: provider timeout: ReadTimeout",
			},
		],
		[
			"unknown with Failover exhausted label",
			{
				category: "unknown",
				provider: null,
				text: "Failover exhausted for 'anthropic/claude-opus-5'",
			},
		],
		[
			"unknown with No API key configured label",
			{
				category: "unknown",
				provider: null,
				text: "No API key configured for provider 'openai'",
			},
		],
		[
			"uncategorized notice with Sign in to Radient",
			{
				category: null,
				provider: null,
				text: "Sign in to Radient to access your account",
			},
		],
		[
			"uncategorized notice with insufficient credits",
			{
				category: null,
				provider: null,
				text: "The provider refused: insufficient credits.",
			},
		],
		[
			"Anthropic HTTP 400 credit balance too low under billing",
			{
				category: "billing",
				provider: "anthropic/claude-opus-5",
				headline:
					"invalid request (HTTP 400): Your credit balance is too low to access the Anthropic API.",
				text: "[session incident (anthropic/claude-opus-5)] billing: invalid request (HTTP 400): Your credit balance is too low to access the Anthropic API.",
			},
		],
		[
			"Anthropic HTTP 400 credit balance too low under unknown",
			{
				category: "unknown",
				provider: "anthropic/claude-opus-5",
				headline:
					"invalid request (HTTP 400): Your credit balance is too low to access the Anthropic API.",
				text: "[session incident (anthropic/claude-opus-5)] unknown: invalid request (HTTP 400): Your credit balance is too low to access the Anthropic API.",
			},
		],
		[
			"Anthropic HTTP 400 credit balance too low uncategorized",
			{
				category: null,
				provider: "anthropic/claude-opus-5",
				headline:
					"invalid_request_error: Your credit balance is too low to access the Anthropic API.",
				text: "invalid_request_error: Your credit balance is too low to access the Anthropic API.",
			},
		],
		[
			"AWS Bedrock ThrottlingException (Too many tokens) under unknown with providerFailure",
			{
				category: "unknown",
				provider: "bedrock/anthropic.claude-opus-5",
				headline:
					"ThrottlingException: Too many tokens, please wait before trying again.",
				text: "[session incident (bedrock/anthropic.claude-opus-5)] unknown: ThrottlingException: Too many tokens, please wait before trying again.",
				providerFailure: {
					provider: "bedrock",
					model_id: "anthropic.claude-opus-5",
					kind: "rate-limit",
					status: 429,
					switch_model_suggested: true,
				},
			},
		],
		[
			"AWS Bedrock ThrottlingException (Too many tokens) under rate-limit",
			{
				category: "rate-limit",
				provider: "bedrock/anthropic.claude-opus-5",
				headline:
					"ThrottlingException: Too many tokens, please wait before trying again.",
				text: "[session incident (bedrock/anthropic.claude-opus-5)] rate-limit: ThrottlingException: Too many tokens, please wait before trying again.",
			},
		],
		[
			"empty headline falls back to row.text for switchable billing failure",
			{
				category: "unknown",
				provider: "anthropic/claude-opus-5",
				headline: "",
				text: "[session incident (anthropic/claude-opus-5)] unknown: invalid request (HTTP 400): Your credit balance is too low",
			},
		],
	];

	for (const [label, row] of positiveCases) {
		assert.equal(canSwitchModelOnNotice(row), true, label);
	}
	// radientOutOfCreditsWording accepts structured providerFailure attribution.
	assert.deepEqual(
		radientOutOfCreditsWording({
			category: "rate-limit",
			provider: null,
			providerFailure: { provider: "radient", model_id: "auto", status: 402 },
			headline: "rate limit or quota exceeded (HTTP 402): insufficient credits",
			text: "rate limit or quota exceeded (HTTP 402): insufficient credits",
		}),
		{
			label: "billing",
			headline: "Out of credits (HTTP 402): insufficient credits",
		},
	);
	// Explicit quota category also classifies as quota for guidance + failover CTA.
	assert.equal(
		providerFailureClass({
			category: "quota",
			provider: "openai/gpt-5",
			text: "insufficient_quota",
		}),
		"quota",
	);
	// A provider-attributed network incident quoting insufficient credits stays
	// switchable without ever being reclassified into Radient billing.
	const networkQuotingCredits = {
		category: "network",
		provider: "radient/auto",
		headline: "connection reset while relaying: insufficient credits",
		text: "connection reset while relaying: insufficient credits",
	};
	assert.equal(canSwitchModelOnNotice(networkQuotingCredits), true);
	assert.equal(radientOutOfCredits(networkQuotingCredits), false);
	assert.equal(providerErrorGuidance(networkQuotingCredits), null);
});

test("canSwitchModelOnNotice excludes non-request stops, MCP, context/request/content errors, and unattributed prose", () => {
	const negativeCases = [
		[
			"interrupted category",
			{
				category: "interrupted",
				provider: "anthropic/claude-opus-5",
				text: "Interrupted",
			},
		],
		[
			"cancelled category",
			{
				category: "cancelled",
				provider: "anthropic/claude-opus-5",
				text: "Turn cancelled",
			},
		],
		[
			"aborted category",
			{
				category: "aborted",
				provider: "anthropic/claude-opus-5",
				text: "Aborted",
			},
		],
		[
			"runtime-retired category",
			{ category: "runtime-retired", text: "Retired for an update" },
		],
		[
			"runtime-shutdown category",
			{ category: "runtime-shutdown", text: "Runtime shutting down" },
		],
		[
			"runtime-overdue category",
			{ category: "runtime-overdue", text: "Runtime overdue" },
		],
		[
			"cut-off category",
			{
				category: "cut-off",
				text: "the turn was cut off and the cause could not be determined",
			},
		],
		[
			"disposed category",
			{ category: "disposed", text: "Completed — runtime retired/disposed" },
		],
		[
			"owner-lost category",
			{ category: "owner-lost", text: "Owner process lost" },
		],
		[
			"mcp category",
			{
				category: "mcp",
				provider: "anthropic/claude-opus-5",
				text: "MCP server 'notion': MCP authorization failed",
			},
		],
		[
			"legacy MCP authorization filed under auth",
			{
				category: "auth",
				provider: "anthropic/claude-opus-5",
				text: "MCP server 'notion': MCP authorization failed; notion rejected our credentials (401)",
			},
		],
		[
			"context-length category",
			{
				category: "context-length",
				provider: "deepseek/deepseek-flash",
				text: "invalid request: prompt is too large",
			},
		],
		[
			"context-limit category",
			{
				category: "context-limit",
				provider: "openai/gpt-5",
				text: "maximum context length exceeded",
			},
		],
		[
			"content-filter category",
			{
				category: "content-filter",
				provider: "openai/gpt-5",
				text: "blocked by safety system",
			},
		],
		[
			"reasoning-echo category",
			{
				category: "reasoning-echo",
				provider: "deepseek/deepseek-r1",
				text: "reasoning_content must be passed back",
			},
		],
		[
			"request category (400)",
			{
				category: "request",
				provider: "openai/gpt-5",
				text: "invalid request (HTTP 400): unsupported parameter",
			},
		],
		[
			"unknown invalid request (400)",
			{
				category: "unknown",
				provider: "openai/gpt-5",
				text: "invalid request (HTTP 400): bad schema",
			},
		],
		[
			"unknown with non-switchable provider_failure kind request",
			{
				category: "unknown",
				provider: "openai/gpt-5",
				text: "provider refused parameter",
				providerFailure: {
					provider: "openai",
					model_id: "gpt-5",
					kind: "request",
					status: 400,
				},
			},
		],
		[
			"unknown with non-switchable provider_failure kind aborted",
			{
				category: "unknown",
				provider: "openai/gpt-5",
				text: "stream aborted",
				providerFailure: {
					provider: "openai",
					model_id: "gpt-5",
					kind: "aborted",
				},
			},
		],
		[
			"explicit switch_model_suggested false opt-out",
			{
				category: "provider",
				provider: "openai/gpt-5",
				text: "transient provider error (HTTP 502)",
				providerFailure: {
					provider: "openai",
					model_id: "gpt-5",
					kind: "transient",
					switch_model_suggested: false,
				},
			},
		],
		[
			"bare provider-less provider category",
			{
				category: "provider",
				provider: null,
				text: "internal server error",
			},
		],
		[
			"bare provider-less network notice",
			{
				category: "network",
				provider: null,
				text: "connection reset while relaying: insufficient credits",
			},
		],
		[
			"bare provider-less network timeout",
			{
				category: "network",
				provider: null,
				text: "Connection timed out",
			},
		],
		[
			"unknown without provider_failure or rendered label (disk full)",
			{
				category: "unknown",
				provider: "anthropic/claude-opus-5",
				text: "[Errno 28] No space left on device",
			},
		],
		[
			"unknown without provider_failure or rendered label (unclassified envelope)",
			{
				category: "unknown",
				provider: "anthropic/claude-opus-5",
				text: "provider returned an unclassified error envelope",
			},
		],
		[
			"unknown with rendered label but no provider/model attribution",
			{
				category: "unknown",
				provider: null,
				text: "transient provider error: ReadError",
			},
		],
		[
			"local disk quota filed under rate-limit",
			{
				category: "rate-limit",
				provider: null,
				text: "OSError: [Errno 122] Disk quota exceeded",
			},
		],
		[
			"compaction failure notice",
			{
				category: null,
				provider: null,
				text: "Compaction failed: upstream 503",
			},
		],
		[
			"unrelated prose mentioning server error",
			{
				category: null,
				provider: null,
				text: "The Flask server error happened during tests.",
			},
		],
		[
			"network category HTTP 400 invalid parameter timeout",
			{
				category: "network",
				provider: "openai/gpt-5",
				headline: "invalid request (HTTP 400): Invalid parameter 'timeout'",
				text: "[session incident (openai/gpt-5)] network: invalid request (HTTP 400): Invalid parameter 'timeout'",
			},
		],
		[
			"provider category HTTP 400 upstream rejected tool schema",
			{
				category: "provider",
				provider: "openrouter/qwen/qwen3.8-max",
				headline: "invalid request (HTTP 400): upstream rejected tool schema",
				text: "[session incident (openrouter/qwen/qwen3.8-max)] provider: invalid request (HTTP 400): upstream rejected tool schema",
			},
		],
		[
			"provider category upstream blocked by safety system",
			{
				category: "provider",
				provider: "openrouter/openai/gpt-5",
				headline: "upstream provider refused request: blocked by safety system",
				text: "[session incident (openrouter/openai/gpt-5)] provider: upstream provider refused request: blocked by safety system",
			},
		],
		[
			"provider category upstream context overflow (too many input tokens)",
			{
				category: "provider",
				provider: "openrouter/qwen/qwen3.8-max",
				headline: "upstream error: too many input tokens for model",
				text: "[session incident (openrouter/qwen/qwen3.8-max)] provider: upstream error: too many input tokens for model",
			},
		],
		[
			"unknown category Mistral too many tokens in prompt even with providerFailure",
			{
				category: "unknown",
				provider: "mistral/mistral-large",
				headline: "too many tokens in prompt",
				text: "[session incident (mistral/mistral-large)] unknown: too many tokens in prompt",
				providerFailure: {
					provider: "mistral",
					model_id: "mistral-large",
					kind: "transient",
					switch_model_suggested: true,
				},
			},
		],
		[
			"empty headline falls back to row.text and rejects HTTP 400 under network",
			{
				category: "network",
				provider: "openai/gpt-5",
				headline: "",
				text: "[session incident (openai/gpt-5)] network: invalid request (HTTP 400): Invalid parameter 'timeout'",
			},
		],
		[
			"retired update notice text",
			{
				category: null,
				provider: null,
				text: "Retired for an update — a turn was in flight and was cut; its earlier output is kept",
			},
		],
	];

	for (const [label, row] of negativeCases) {
		assert.equal(canSwitchModelOnNotice(row), false, label);
	}
});
