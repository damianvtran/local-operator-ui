/**
 * Every state provider sign-in, the Providers page, first-run onboarding and
 * the empty chat pass through, each reachable by a story id.
 *
 * ## What is real here, and what is scripted
 *
 * The components are the production ones on their production data path: the
 * list reads `providers.list`, the panel starts `auth.start` and polls
 * `auth.status` through the real `sign-in-flow.ts` and `pollAuthOperation`. The
 * DESKTOP BRIDGE (`window.api.desktop`) is the stub, exactly as
 * `provider-setup.stories.tsx` stubs it, and it replays the backend's measured
 * sequences:
 *
 * - `legacy`: the RELEASED backend -- the start answers `starting` with no URL
 *   and the URL arrives on the first poll (0.13-1.18 s later, measured in the
 *   UX walk). This is the sequence that used to need a second click.
 * - `current`: the suggested-defaults backend -- the start answers with the
 *   URL, and success carries `defaults_applied`.
 *
 * `openAuthorization` RECORDS the operation id into `window.__openedAuth` and
 * the console; nothing opens a browser. The story's readout strip prints that
 * record, so a frame of the waiting state also shows whether the page opened
 * on the first click.
 *
 * The census is the registry-derived first-run fixture the design audit used
 * (18 rows, Radient 15th), with the backend's suggestions added.
 */

import { OnboardingModal } from "@features/onboarding/components/onboarding-modal";
import { DefaultModelSummary } from "@features/onboarding/components/steps/default-model-step";
import { ConnectProviderCard } from "@features/providers/connect-provider-card";
import { ConnectProviderDialog } from "@features/providers/connect-provider-dialog";
import { useConnectProviderStore } from "@features/providers/connect-provider-store";
import { SettingsSection } from "@features/settings/components/settings-section";
import { useModelsStore } from "@shared/store/models-store";
import {
	OnboardingStep,
	useOnboardingStore,
} from "@shared/store/onboarding-store";
import type { Meta, StoryObj } from "@storybook/react";
import { expect, screen, userEvent, waitFor } from "@storybook/test";
import { Plug } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useLayoutEffect, useState } from "react";
import FIRST_RUN from "../../../../../scripts/fixtures/auth-providers-first-run.json";
import type {
	AuthOperation,
	DesktopProvider,
	DesktopResponse,
	StoredAccount,
} from "../../../../shared/desktop-contract";
import { ProviderDetail } from "./provider-detail";
import { ProviderGrid } from "./provider-grid";

/*
 * The plays below query by role and accessible name, and several share the
 * same pattern; biome's `useTopLevelRegex` wants a literal hoisted once it is
 * reused, so these are named rather than re-written per play.
 */
const SIGN_IN_AGAIN = /Sign in again/;
const API_KEY_TAB = /API key/;
const API_KEY_LABEL = /API key/i;
const SIGN_IN_RADIENT = /Sign in: Radient/;
const SAVE_BUTTON = /Save/;

const SUGGESTIONS: Record<string, { id: string; name: string }> = {
	anthropic: { id: "claude-opus-5-5", name: "Claude Opus 5.5" },
	openai: { id: "gpt-6-astra", name: "GPT-6 Astra" },
	deepseek: { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
	zai: { id: "glm-5.3", name: "GLM-5.3" },
	xai: { id: "grok-4.7", name: "Grok 4.7" },
	google: { id: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
	radient: { id: "auto", name: "Auto" },
};

const CENSUS: DesktopProvider[] = (
	FIRST_RUN.providers as unknown as DesktopProvider[]
).map((row) => ({ ...row, suggested_model: SUGGESTIONS[row.id] ?? null }));

const signedIn = (ids: string[]): DesktopProvider[] =>
	CENSUS.map((row) =>
		ids.includes(row.id)
			? {
					...row,
					has_credential: true,
					configured: true,
					stored_credentials: 1,
				}
			: row,
	);

/* ------------------------------------------------------------- the bridge */

type Script =
	/** Released backend: URL on the first poll; waits in the browser forever. */
	| "legacy-waiting"
	/** Current backend: URL on the start reply; waits in the browser. */
	| "current-waiting"
	/** Anthropic's optional paste on the current backend. */
	| "optional-paste"
	/** A flow whose paste IS the flow. */
	| "paste-required"
	/** A device flow on the released backend: the code only in `instructions`. */
	| "device-legacy"
	/** Succeeds on the second poll with a defaults receipt. */
	| "succeed"
	/** The link runs out. */
	| "expire"
	/** Fails with the backend's sentence. */
	| "fail"
	/** The backend no longer holds the operation (404). */
	| "gone"
	/**
	 * A flow that needs a paste BEFORE it has any URL at all: QwenCloud's Token
	 * Plan asks for the key first (QA round 1 Q2).
	 */
	| "paste-before-url"
	/** Waiting, on the newer backend, where `launch_url` is the loopback alias. */
	| "launch-url-waiting"
	/** Another window started a sign-in: this one ends cancelled, not failed. */
	| "superseded";

/** A catalogue entry, as the models store holds it after `GET /v1/models`. */
const modelRow = (provider: string, id: string, name: string) => ({
	id,
	provider,
	info: {
		id,
		name,
		description: `${name} (story fixture)`,
		context_window: 128000,
		max_tokens: 8192,
		supports_prompt_cache: false,
		recommended: false,
	},
});

type BridgeOptions = {
	/** Composed recovery fixture: setup refuses the same login the provider row refuses. */
	phoneSetup?: boolean;
	/**
	 * Seed the models store, so the hosting and model pickers have a catalogue.
	 * WITHOUT this the two selects render empty and a story can photograph a state
	 * the app only reaches on a backend that publishes no catalogue for the provider
	 * (review round 2 R2-M3: the step-2 frame showed the empty field under a name
	 * that claimed the fix).
	 */
	models?: { provider: string; id: string; name: string }[];
	providers?: DesktopProvider[];
	ultraAccounts?: StoredAccount[];
	hosting?: string;
	model?: string;
	script?: Script;
	/** Wire snapshots for the additive recovery contract, including old-backend absence. */
	authReply?: AuthOperation;
	/** Keep the real poll pending until the play cancels it; no timing race in the fixture. */
	deferredAuth?: { reply: AuthOperation; release?: () => void };
	/** How `auth.key` answers: saved, saved-unchecked, or rejected (422). */
	key?: "valid" | "unchecked" | "rejected";
	/**
	 * The tunnel's verdict for the Radient row, when a story is about the CLAIM the
	 * row makes rather than about a panel state.
	 *
	 * `tunnel: 1` in capabilities plus this key in `accounts.list`'s answer is the
	 * pair the real backend sends; the claim cannot be photographed without both,
	 * because the verdict read is `enabled` on the feature and an absent verdict has
	 * to keep reading as "nothing known" rather than as a healthy tunnel.
	 */
	/*
	 * All three shapes the backend answers with: the provider accepting the sign-in
	 * (`ok`), refusing the grant it holds (`login_required`), and the answer that names no
	 * verdict at all (`unknown`) -- which is the state a first-run user is in one second
	 * after the browser loop finishes, and the one U19 repro A was measured in.
	 */
	loginVerdict?: "ok" | "login_required" | "unknown";
};

declare global {
	interface Window {
		__openedAuth?: string[];
	}
}

const OP_ID = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";
const AUTH_URL = "https://claude.ai/oauth/authorize?client_id=story&state=s";
const DEFAULTS = {
	hosting: "anthropic",
	model: "claude-opus-5-5",
	model_name: "Claude Opus 5.5",
	receipt: "New chats will use Claude Opus 5.5.",
};

const snapshot = (
	state: AuthOperation["state"],
	extra: Partial<AuthOperation> = {},
): AuthOperation => ({
	id: OP_ID,
	provider: "anthropic",
	state,
	message:
		state === "starting"
			? "Starting sign-in."
			: "Complete sign-in in your browser.",
	auth_url: null,
	instructions: null,
	input_required: false,
	prompt_id: null,
	expires_in: 540,
	...extra,
});

/** The scripts whose state is settled from the start reply. */
const TERMINAL_SCRIPTS = new Set<Script>([
	"succeed",
	"expire",
	"fail",
	"gone",
	"superseded",
]);

const installBridge = (options: BridgeOptions) => {
	let polls = 0;
	let starts = 0;
	let ultraAccounts = options.ultraAccounts;
	let censusFailures = 0;
	window.__openedAuth = [];
	const script = options.script ?? "legacy-waiting";
	const ok = (result: unknown): DesktopResponse => ({
		status: 200,
		body: { result },
	});
	const statusFor = (): DesktopResponse | Promise<DesktopResponse> => {
		polls += 1;
		const deferred = options.deferredAuth;
		if (deferred) {
			return new Promise((resolve) => {
				deferred.release = () => resolve(ok(deferred.reply));
			});
		}
		if (options.authReply) return ok(options.authReply);
		// Only the composed phone recovery fixture: first auth is already
		// completed/refused; the explicit SECOND start stays waiting so browser
		// evidence can verify the real re-auth flow, not merely a button label.
		if (options.phoneSetup && starts > 1)
			return ok(
				snapshot(polls < 5 ? "waiting" : "succeeded", { auth_url: AUTH_URL }),
			);
		const waiting = snapshot("waiting", { auth_url: AUTH_URL });
		switch (script) {
			case "optional-paste":
				return ok(
					snapshot("input_required", {
						auth_url: AUTH_URL,
						input_required: true,
						input_optional: true,
						prompt_id: "p1",
					}),
				);
			case "paste-before-url":
				/*
				 * No `auth_url` at all: the panel has to show the field, because the
				 * field IS how this flow proceeds (QA round 1 Q2).
				 */
				return ok(
					snapshot("input_required", {
						auth_url: null,
						input_required: true,
						input_optional: false,
						prompt_id: "token-plan",
					}),
				);
			case "launch-url-waiting":
				/*
				 * What every callback flow on the newer backend reports: `auth_url` is
				 * the provider's page and `launch_url` is the loopback alias of it. A
				 * panel that prefers `launch_url` for the host names `localhost:54549`
				 * as the provider (code round 1 M1).
				 */
				return ok(
					snapshot("waiting", {
						auth_url: AUTH_URL,
						launch_url: "http://localhost:54549/launch",
					}),
				);
			case "superseded":
				/*
				 * The supersede the backend reports when another window starts a
				 * sign-in: cancelled, in its own words, which is a NEUTRAL state and
				 * not a failure (the panel renders it as such).
				 */
				return ok(
					snapshot("cancelled", {
						message: "Replaced by a new sign-in.",
					}),
				);
			case "paste-required":
				return ok(
					snapshot("input_required", {
						auth_url: "https://auth.example.com/authorize",
						input_required: true,
						input_optional: false,
						prompt_id: "p1",
					}),
				);
			case "device-legacy":
				return ok(
					snapshot("waiting", {
						provider: "openai",
						auth_url: "https://auth.openai.com/codex/device",
						instructions: "Enter code: K7QX-M2PD",
					}),
				);
			case "succeed":
				return polls < 2
					? ok(waiting)
					: ok(
							snapshot("succeeded", {
								message: "Sign-in complete.",
								defaults_applied: DEFAULTS,
							}),
						);
			case "expire":
				return polls < 2
					? ok(waiting)
					: ok(
							snapshot("expired", {
								message: "Sign-in expired. Start again when you are ready.",
								expires_in: 0,
							}),
						);
			case "fail":
				return polls < 2
					? ok(waiting)
					: ok(
							snapshot("failed", {
								message: "Sign-in failed. Check the provider and try again.",
							}),
						);
			case "gone":
				return {
					status: 404,
					body: {
						detail: "This sign-in is no longer available. Start again.",
					},
				};
			default:
				return ok(waiting);
		}
	};
	const page = window as unknown as { api?: Record<string, unknown> };
	const api = (page.api ?? {}) as Record<string, unknown>;
	page.api = api;
	const previous = api.desktop;
	api.desktop = {
		request: async (request: {
			op: string;
			value?: unknown;
			accountId?: number;
			confirmed?: boolean;
		}): Promise<DesktopResponse> => {
			switch (request.op) {
				case "tunnel.setup.read":
				case "tunnel.setup.plan":
					return ok({
						step: "login",
						blocked_on: "login",
						configured: false,
						ready: false,
						verified: false,
						url: null,
						credential_id: 17,
						identity_label: "d***@example.test",
						credential_choices: [],
						quote: null,
						receipts: [],
						remedy: {
							kind: "sign_in",
							text: "Sign in to Radient, then check again.",
							command: null,
							url: null,
						},
						source: request.op === "tunnel.setup.read" ? "local" : "fresh",
						in_progress: false,
						progress: [],
						active_credential_id: null,
					});
				case "capabilities":
					return ok({
						desktop_contract: 1,
						desktop_available: true,
						desktop_auth: "bearer",
						features: {
							auth: 1,
							...(options.phoneSetup ? { tunnel_setup: 1 } : {}),
							...(options.loginVerdict ? { tunnel: 1 } : {}),
						},
					});
				/*
				 * The verdict the row's claim comes from. Absent unless a story asks for
				 * one, which is the shape of every backend older than the tunnel surface:
				 * no key, no read, and the row falls back to the credential row's own
				 * words rather than to a claim nobody made.
				 */
				case "accounts.list":
					if (ultraAccounts) {
						if (censusFailures > 0) {
							censusFailures--;
							return { status: 503, body: {} };
						}
						return ok({ accounts: ultraAccounts });
					}
					/*
					 * ONLY when a story asks for a verdict, and it THROWS otherwise: an
					 * answered `{accounts: []}` is an account read, which the Radient row's
					 * claim narrows on, so answering it for the stories that never asked
					 * moved their frames the first time this arm existed (measured: 3.9% of
					 * the `providers-connected` frame's pixels). Every other story must keep
					 * the bridge's own behaviour.
					 */
					if (!options.loginVerdict) {
						throw new Error(
							"unexpected desktop op in this story: accounts.list",
						);
					}
					return ok({
						/*
						 * The ACCOUNT ROW, not an empty list: the surface's verdict is read with
						 * the account read beside it, and `{accounts: []}` is the signed-out
						 * answer, which is a different arm of the same rule. The live state U19
						 * repro A was measured in answered `[{provider: "radient", state:
						 * "configured"}]` with `radient_login {state: "unknown"
						 * credential_id: null}` -- a sign-in this app holds and the provider did
						 * not confirm.
						 */
						accounts: options.loginVerdict
							? [
									{
										id: 1,
										provider: "radient",
										type: "oauth",
										identity_label: "story@example.com",
										source: "tunnel",
										state: "configured",
									},
								]
							: [],
						...(options.loginVerdict
							? {
									radient_login: {
										state: options.loginVerdict,
										credential_id: options.loginVerdict === "ok" ? 7 : null,
									},
								}
							: {}),
					});
				case "accounts.select":
					if (!ultraAccounts?.some((row) => row.id === request.accountId))
						return { status: 404, body: {} };
					ultraAccounts = ultraAccounts.map((row) => ({
						...row,
						selected: row.id === request.accountId,
					}));
					return ok({ id: request.accountId, selected: true });
				case "accounts.remove": {
					if (!ultraAccounts || !request.confirmed)
						return { status: 404, body: {} };
					const target = ultraAccounts.find(
						(row) => row.id === request.accountId,
					);
					if (!target) return { status: 404, body: {} };
					ultraAccounts = ultraAccounts
						.filter((row) => row.id !== target.id)
						.map((row) =>
							target.selected ? { ...row, selected: false } : row,
						);
					// Fail the initial read and its automatic retry so the app's Retry stays visible.
					censusFailures = 2;
					return ok({ id: target.id });
				}
				case "providers.list":
					return ok({ providers: options.providers ?? CENSUS });
				case "config.get":
					return ok({
						version: "story",
						metadata: {},
						values: {
							hosting: options.hosting ?? "",
							model_name: options.model ?? "",
						},
					});
				case "auth.start":
					if (options.authReply) return ok(options.authReply);
					starts += 1;
					if (options.phoneSetup && starts > 1) {
						polls = 0;
						return ok(snapshot("waiting", { auth_url: AUTH_URL }));
					}
					/*
					 * The TERMINAL states start already settled. They used to arrive on
					 * a later poll, which made every capture of them a race with the
					 * shutter: the frames that shipped were the waiting panel under
					 * four names (M3/D1/Q8). What each terminal state LOOKS like is
					 * this story's subject; how it arrives is the unit tests'.
					 */
					if (TERMINAL_SCRIPTS.has(script)) return statusFor();
					return ok(
						script.startsWith("current") || script === "optional-paste"
							? snapshot("waiting", { auth_url: AUTH_URL })
							: snapshot("starting"),
					);
				case "auth.status":
					return statusFor();
				case "auth.cancel":
					return ok(snapshot("cancelled", { message: "Sign-in cancelled." }));
				case "auth.key":
					if (options.key === "rejected")
						return {
							status: 422,
							body: {
								detail:
									"DeepSeek rejected this API key. Check it and try again.",
							},
						};
					return ok({
						valid: options.key === "unchecked" ? null : true,
						reason:
							options.key === "unchecked"
								? "DeepSeek could not be reached to check it."
								: null,
						defaults_applied: {
							hosting: "deepseek",
							model: "deepseek-v4.1-flash",
							model_name: "DeepSeek V4.1 Flash",
							receipt: "New chats will use DeepSeek V4.1 Flash.",
						},
					});
				case "auth.probe":
					return ok({
						reachable: false,
						detail: "Nothing answered at http://localhost:11434.",
					});
				default:
					throw new Error(`unexpected desktop op in this story: ${request.op}`);
			}
		},
		openAuthorization: async (id: string, reopen?: boolean) => {
			window.__openedAuth?.push(`${id} reopen=${Boolean(reopen)}`);
			console.log(`STORY openAuthorization ${id} reopen=${Boolean(reopen)}`);
		},
	};
	return () => {
		if (options.deferredAuth) options.deferredAuth.release = undefined;
		api.desktop = previous;
	};
};

/** The bridge, installed before the first query, and a readout of opens. */
const Bridge = ({
	options,
	children,
}: {
	options: BridgeOptions;
	children: ReactNode;
}) => {
	const [ready, setReady] = useState(false);
	useLayoutEffect(() => {
		const restore = installBridge(options);
		/*
		 * The catalogue, seeded before the children mount and dropped on the way out,
		 * so one story cannot leave a list behind for the next.
		 */
		if (options.models) {
			useModelsStore.setState({
				isInitialized: true,
				providers: [
					...new Set(options.models.map((model) => model.provider)),
				].map((id) => ({
					id,
					name: id,
					description: `${id} models`,
					url: `https://${id}.example`,
					requiredCredentials: [],
				})),
				models: options.models.map((model) =>
					modelRow(model.provider, model.id, model.name),
				),
			});
		}
		setReady(true);
		return () => {
			if (options.models) {
				useModelsStore.setState({
					isInitialized: false,
					providers: [],
					models: [],
				});
			}
			restore();
		};
	}, [options]);
	const [opens, setOpens] = useState<string[]>([]);
	useEffect(() => {
		const timer = setInterval(
			() => setOpens([...(window.__openedAuth ?? [])]),
			250,
		);
		return () => clearInterval(timer);
	}, []);
	return ready ? (
		<>
			{children}
			<output className="fixed right-2 bottom-2 rounded-sm bg-sunken px-2 py-1 font-mono text-ink-dim text-mono-sm">
				opens: {opens.length === 0 ? "none" : opens.join(", ")}
			</output>
		</>
	) : null;
};

const SettingsFrame = ({ children }: { children: ReactNode }) => (
	<div className="flex min-h-screen justify-center bg-canvas p-8">
		<div style={{ width: 896 }}>
			<SettingsSection
				title="Model providers"
				icon={Plug}
				description="Sign in to the services your agents think with. New chats use your default model."
			>
				{children}
			</SettingsSection>
		</div>
	</div>
);

const meta: Meta = {
	/*
	 * The title is also the EVIDENCE DIRECTORY: `capture-evidence.mjs` writes a
	 * set's frames to `docs/evidence/<title kebab>/<state>/<theme>.webp`, so this
	 * title is what puts them under `docs/evidence/provider-sign-in-onboarding/`
	 * (hyphenated `sign-in`, nothing else kebabifies to this directory). Renaming
	 * the title moves the frames, which is the one thing to know before touching
	 * this line.
	 */
	title: "Provider sign-in onboarding",
	parameters: { layout: "fullscreen" },
};
export default meta;
type Story = StoryObj;

const openRow = async (name: RegExp) => {
	await userEvent.click(await screen.findByRole("button", { name }));
};
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Wait for the panel to REACH a state, rather than for the clock to pass.
 *
 * The terminal stories' plays used a fixed 3800ms sleep and the rig shoots when
 * the play resolves, so four terminal frames were committed 900ms into a state
 * that arrives about 1.5s later: succeeded / expired / gone-404 / failed shipped
 * as four copies of the waiting panel (code round 1 M3, design round 1 D1).
 * Waiting on the attribute is what makes the frame a photograph of the state it
 * names, and `expectPresent` in `scripts/capture-evidence.mjs` is the rig's own
 * half of the same claim.
 */
/**
 * Press the flow's start button only when the panel is IDLE, then wait for the
 * state the frame claims.
 *
 * WHY THE GUARD: Storybook re-runs a story's play when the frame around it
 * changes -- and the capture rig changes the theme between the two frames it
 * takes of every state. A play that pressed unconditionally therefore started a
 * SECOND sign-in on the theme switch, so the shot showed "Opening your browser"
 * while the state the story is named for had already been reached and thrown
 * away: four terminal rows shipped as copies of the waiting panel for exactly
 * this reason, on top of the too-short sleep (code round 1 M3, design round 1
 * D1, QA round 1 Q8). Pressing from idle makes the play idempotent, so the
 * second pass leaves the settled frame alone.
 */
const startIfIdle = async (state: string) => {
	if (document.querySelector('[data-sign-in-state="idle"]') !== null) {
		await userEvent.click(
			await screen.findByRole("button", { name: CONTINUE_IN_BROWSER }),
		);
	}
	await waitForState(state);
};

const waitForState = async (state: string, timeout = 15000) => {
	await waitFor(
		() => {
			if (document.querySelector(`[data-sign-in-state="${state}"]`) === null) {
				throw new Error(`the panel never reached ${state}`);
			}
		},
		{ timeout },
	);
};

/* ----------------------------------------------------------- settings page */

const OPTS_FIRST_RUN: BridgeOptions = {};
/** Settings > Model providers on a first run: nothing connected. */
export const ProvidersFirstRun: Story = {
	render: () => (
		<Bridge options={OPTS_FIRST_RUN}>
			<SettingsFrame>
				<ProviderGrid />
			</SettingsFrame>
		</Bridge>
	),
};

const OPTS_CONNECTED: BridgeOptions = {
	providers: signedIn(["anthropic", "deepseek"]),
	hosting: "anthropic",
	model: "claude-opus-5-5",
};
/** Two providers connected; the default leads the Connected block. */
export const ProvidersConnected: Story = {
	render: () => (
		<Bridge options={OPTS_CONNECTED}>
			<SettingsFrame>
				<ProviderGrid onChangeModel={() => undefined} />
			</SettingsFrame>
		</Bridge>
	),
};

/** The connected row's overflow menu, opened. */
export const ProvidersConnectedMenu: Story = {
	render: ProvidersConnected.render,
	play: async () => {
		await userEvent.click(
			await screen.findByRole("button", { name: "Manage DeepSeek" }),
		);
	},
};

const ultraId = "google-ai-ultra";
const ultraProvider: DesktopProvider = {
	id: ultraId,
	storage_id: ultraId,
	name: "Google AI Ultra",
	brand: "Google AI Ultra",
	search_aliases: [],
	local: false,
	configured: true,
	credential_optional: false,
	has_credential: true,
	stored_credentials: 3,
	base_url: null,
	auth_methods: [
		{
			id: ultraId,
			method_id: ultraId,
			label: "Sign in with Google",
			kind: "browser",
			requires_secret_input: false,
			paste_fallback: false,
		},
	],
};
const ULTRA_ACCOUNTS: BridgeOptions = {
	providers: [ultraProvider],
	ultraAccounts: ["personal", "work", "expired"].map((identity, index) => ({
		id: index + 41,
		identity_label: `${identity}@example.test`,
		provider: ultraId,
		type: "oauth",
		source: "oauth",
		state: index === 2 ? "sign_in_required" : "configured",
		selected: index === 0,
	})),
};

export const UltraAccounts: Story = {
	render: () => (
		<Bridge options={ULTRA_ACCOUNTS}>
			<SettingsFrame>
				<ProviderDetail provider={ultraProvider} />
			</SettingsFrame>
		</Bridge>
	),
};

/* ------------------------------------------------------ sign-in panel states */

/**
 * A panel state, framed on ONE provider row.
 *
 * WHY THE CENSUS IS NARROWED HERE. The panel opens INLINE beneath its row, and
 * the full census makes the frame 18 rows tall -- so a viewport-sized still of
 * "the waiting state" showed rows 15-18 and not the panel at all. These frames
 * are about the panel; the list's own frames (`ProvidersFirstRun`,
 * `ProvidersConnected`) carry the full census.
 */
const panelStory = (
	options: BridgeOptions,
	row: RegExp,
	after?: () => Promise<void>,
	only?: string,
): Story => ({
	render: () => (
		<Bridge
			options={
				only
					? {
							...options,
							providers: (options.providers ?? CENSUS).filter(
								(provider) => provider.id === only,
							),
						}
					: options
			}
		>
			<SettingsFrame>
				<ProviderGrid onChangeModel={() => undefined} />
			</SettingsFrame>
		</Bridge>
	),
	play: async () => {
		await openRow(row);
		await after?.();
	},
});

/*
 * The accessible names these plays look for, hoisted so each pattern is
 * compiled once (`lint/performance/useTopLevelRegex`).
 */
const CONTINUE_IN_BROWSER = /Continue in browser/;
const PASTE_DISCLOSURE = /Browser showed a code/;
const GET_SIGN_IN_CODE = /Get a sign-in code/;

const clickContinue = async () => {
	await userEvent.click(
		await screen.findByRole("button", { name: CONTINUE_IN_BROWSER }),
	);
	await wait(2200);
};

/** Idle: the Anthropic panel before anything is pressed. */
export const PanelIdle = panelStory(
	{},
	/Sign in: Anthropic/,
	undefined,
	"anthropic",
);

/*
 * U19'S STATE, in the anatomy a live app reaches, with the whole census on screen.
 *
 * WHY THE WHOLE CENSUS AND WHY THE FULL FLOW. The first version of the refusal story
 * narrowed the grid to one row, so its frame showed "No providers match this search."
 * under an empty search field -- not a state a user is in (design round 5, D3) -- and it
 * rendered the panel's IDLE branch, while the live app showed the settled receipt branch,
 * where the panel contradicted the row it sits under (UX round 5, U19). These stories
 * drive the real flow instead: the row's own overflow item, then the panel's own
 * Continue, so the panel reaches the branch the live app reached with the surface's
 * verdict arriving beside it. The overflow trigger also shows its open state here
 * (design round 5, D1).
 *
 * WHY THERE IS ONE STORY AND NOT TWO. U19 repro A (a completed sign-in whose verdict the
 * backend answers `unknown` for) needs a credential row the BACKEND holds while the
 * tunnel reports no verdict, and this bridge cannot stand in for that pair: with the
 * account row answered and the verdict `unknown`, the surface's rule lands on the healthy
 * arm, so a second story would have photographed a pair that AGREES under a name claiming
 * otherwise -- the same defect class as the frame D3 rejected. The neutral register is
 * pinned where it can be (the claim's ink and the verdict plumbing in `provider-grid-pin`,
 * the settled-vs-verdict rule in `provider-detail-remount`), and the refused arm below is
 * photographed because it IS reachable here. QA owns repro A live.
 */
const OPTS_REFUSED_VERDICT: BridgeOptions = {
	phoneSetup: true,
	providers: signedIn(["radient"]),
	hosting: "radient",
	model: "auto",
	script: "succeed",
	loginVerdict: "login_required",
};
/**
 * U19 repro B and D1's frame: the same settled view with a REFUSED verdict -- the row's
 * warning claim, the panel stating the refusal instead of a green check, the overflow
 * trigger filled because its panel is open, and the census behind them.
 */
export const PanelRefusedVerdict: Story = {
	render: () => (
		<Bridge options={OPTS_REFUSED_VERDICT}>
			<SettingsFrame>
				<ProviderGrid onChangeModel={() => undefined} />
			</SettingsFrame>
		</Bridge>
	),
	play: async () => {
		await userEvent.click(
			await screen.findByRole("button", { name: "Manage Radient" }),
		);
		await userEvent.click(
			await screen.findByRole("menuitem", { name: SIGN_IN_AGAIN }),
		);
		await startIfIdle("succeeded");
	},
};

const OPTS_LEGACY: BridgeOptions = { script: "legacy-waiting" };
/**
 * Waiting, on the RELEASED backend: one click, the URL arrives on the first
 * poll, and the readout shows the page opened with `reopen=false`.
 */
export const PanelWaitingLegacyBackend = panelStory(
	OPTS_LEGACY,
	/Sign in: Anthropic/,
	clickContinue,
	"anthropic",
);

const OPTS_CURRENT: BridgeOptions = { script: "current-waiting" };
/** Waiting, on the current backend (URL on the start reply). */
export const PanelWaitingCurrentBackend = panelStory(
	OPTS_CURRENT,
	/Sign in: Anthropic/,
	clickContinue,
	"anthropic",
);

const OPTS_OPTIONAL: BridgeOptions = { script: "optional-paste" };
/** Anthropic's optional paste: browser first, paste behind the disclosure. */
export const PanelOptionalPaste = panelStory(
	OPTS_OPTIONAL,
	/Sign in: Anthropic/,
	clickContinue,
	"anthropic",
);

/** The same, with the "Browser showed a code?" disclosure opened. */
export const PanelOptionalPasteOpen = panelStory(
	OPTS_OPTIONAL,
	/Sign in: Anthropic/,
	async () => {
		await clickContinue();
		const disclosure = await screen.findByRole("button", {
			name: PASTE_DISCLOSURE,
		});
		/*
		 * OPEN IT ONLY IF IT IS CLOSED. Radix's disclosure is a TOGGLE, and the rig
		 * replays a play when it retries a frame -- which collapsed the very state this
		 * story exists to photograph, and was recorded as a known non-idempotence
		 * instead of fixed (review round 4, R4-n3). A play that reads the state it is
		 * about to change is idempotent by construction.
		 */
		if (disclosure.getAttribute("aria-expanded") !== "true") {
			await userEvent.click(disclosure);
		}
	},
	"anthropic",
);

const OPTS_PASTE: BridgeOptions = { script: "paste-required" };
/** A flow whose paste IS the flow: the field is open and is the headline. */
export const PanelPasteRequired = panelStory(
	OPTS_PASTE,
	/Sign in: Anthropic/,
	clickContinue,
	"anthropic",
);

/*
 * The Token Plan's DEVICE method on its own: it is the one that asks for a paste
 * before it has any URL, and leaving the key method off the row removes a tab
 * click from the play (a step that raced the tab list in one theme).
 */
const OPTS_PASTE_BEFORE_URL: BridgeOptions = {
	script: "paste-before-url",
	providers: CENSUS.filter((row) => row.id === "alibaba-token-plan").map(
		(row) => ({
			...row,
			auth_methods: row.auth_methods.filter((m) => m.kind === "device"),
		}),
	),
};
/**
 * The paste IS the flow and there is no URL yet: the field renders instead of a
 * spinner, which is what a released backend's Token Plan sign-in needs (Q2).
 */
export const PanelPasteRequiredNoUrl = panelStory(
	OPTS_PASTE_BEFORE_URL,
	/Sign in: QwenCloud/,
	async () => {
		await userEvent.click(
			await screen.findByRole("button", { name: GET_SIGN_IN_CODE }),
		);
		await wait(2200);
	},
	"alibaba-token-plan",
);

const OPTS_LAUNCH_URL: BridgeOptions = { script: "launch-url-waiting" };
/**
 * Waiting with `launch_url` set: the sentence names the PROVIDER, never the
 * loopback alias the backend uses for its own callback (code round 1 M1, UX N2).
 */
export const PanelWaitingLaunchUrl = panelStory(
	OPTS_LAUNCH_URL,
	/Sign in: Anthropic/,
	clickContinue,
	"anthropic",
);

const OPTS_SUPERSEDED: BridgeOptions = { script: "superseded" };
/** Superseded by another sign-in: cancelled, with the backend's own sentence. */
export const PanelCancelledSuperseded = panelStory(
	OPTS_SUPERSEDED,
	/Sign in: Anthropic/,
	async () => {
		await startIfIdle("unfinished");
	},
	"anthropic",
);

const OPTS_DEVICE: BridgeOptions = { script: "device-legacy" };
/** Device code on the released backend: the code parsed out of "Enter code:". */
export const PanelDeviceCode = panelStory(
	OPTS_DEVICE,
	/Sign in: OpenAI/,
	async () => {
		await userEvent.click(
			await screen.findByRole("tab", { name: "ChatGPT, with a code" }),
		);
		await userEvent.click(
			await screen.findByRole("button", { name: "Get a sign-in code" }),
		);
		await wait(2200);
	},
	"openai",
);

const OPTS_SUCCEED: BridgeOptions = {
	script: "succeed",
	/*
	 * THE CENSUS CARRIES THE CREDENTIAL this frame is about, and the play opens the row
	 * the live app would have after the sign-in: the panel's success view appears once the
	 * credential IS stored, and that same credential moves the row into the Connected
	 * block. With a first-run census the row is bare, the surface's verdict is the
	 * unconfirmed arm, and U19's fix repainted this still as "Needs sign-in" -- so a frame
	 * named for a success photographed a refusal (review round 6, R6-M1). The other
	 * movement this frame took was U22's focus ring on the action; the first reason given
	 * for the change was that one, and it was wrong.
	 */
	providers: signedIn(["anthropic"]),
};
/** Signed in, with the backend's defaults receipt and "Change". */
export const PanelSucceededWithDefault: Story = {
	render: () => (
		<Bridge options={OPTS_SUCCEED}>
			<SettingsFrame>
				<ProviderGrid onChangeModel={() => undefined} />
			</SettingsFrame>
		</Bridge>
	),
	play: async () => {
		await userEvent.click(
			await screen.findByRole("button", { name: "Manage Anthropic" }),
		);
		await userEvent.click(
			await screen.findByRole("menuitem", { name: SIGN_IN_AGAIN }),
		);
		await startIfIdle("succeeded");
	},
};

/*
 * D2's two missing frames (design round 6). Both arms ship with copy that only
 * jsdom asserted, and the neutral one is the state a first run actually reaches
 * after a browser sign-in the backend will not confirm: the row says it could
 * not confirm, and the panel says the same thing in its own words rather than
 * claiming the refusal it is not.
 */
// Exact trusted backend template; only the record IDs are synthetic.
const RETAINED_NOTICE = [
	"Retained Radient sign-ins (unavailable):",
	"  [101] Account could not be verified; record retained.",
	"  [202] Account could not be verified; record retained.",
	"  Sign in to the account you want to use:",
	"  /login radient in the app; local-operator login radient in a terminal.",
	"  Older records have not been deleted or assigned to that account.",
].join("\n");
const SIGN_IN_COMPLETE = "Sign-in complete.";
const PRESERVED_DISABLED =
	"Sign-in verified; the existing credential remains unavailable. Its saved disabled state was preserved.";

const recoveryReply = (extra: Partial<AuthOperation> = {}): AuthOperation =>
	snapshot("succeeded", {
		provider: "radient",
		message: SIGN_IN_COMPLETE,
		defaults_applied: {
			hosting: "radient",
			model: "auto",
			model_name: "Auto",
			receipt: "Existing default model unchanged.",
		},
		...extra,
	});

const recoveryStory = (reply: AuthOperation, provider = "radient"): Story => {
	const options: BridgeOptions = {
		providers: signedIn([provider]).filter((row) => row.id === provider),
		hosting: provider,
		model: "auto",
		authReply: reply,
	};
	return {
		render: () => (
			<Bridge options={options}>
				<SettingsFrame>
					<ProviderGrid onChangeModel={() => undefined} />
				</SettingsFrame>
			</Bridge>
		),
		play: async () => {
			await openRow(/^Manage /i);
			await userEvent.click(
				await screen.findByRole("menuitem", { name: SIGN_IN_AGAIN }),
			);
			const state = reply.state === "succeeded" ? "succeeded" : "unfinished";
			await startIfIdle(state);
			const panel = document.querySelector(`[data-sign-in-state="${state}"]`);
			const notice = panel?.querySelector("[data-retained-notice]");
			const visible =
				state === "succeeded" &&
				provider === "radient" &&
				reply.provider === "radient" &&
				Boolean(reply.retained_notice?.trim());
			expect(Boolean(notice)).toBe(visible);
			if (visible) {
				expect(notice?.textContent).toBe(reply.retained_notice);
				expect(notice?.querySelector("a, img, strong")).toBeNull();
				if (!notice) throw new Error("The retained notice must be rendered.");
				const style = getComputedStyle(notice);
				expect(style.whiteSpace).toBe("pre-wrap");
				expect(style.overflowWrap).toBe("anywhere");
				expect(notice.scrollWidth).toBeLessThanOrEqual(notice.clientWidth + 1);
				if (reply.retained_notice === RETAINED_NOTICE) {
					expect(notice.textContent?.split("\n")).toHaveLength(6);
					expect(notice.textContent).toContain("\n  [101] ");
					expect(notice.textContent).toContain("\n  [202] ");
				}
			}
			if (state === "succeeded") {
				expect(panel?.textContent).not.toContain(SIGN_IN_COMPLETE);
				expect(panel?.textContent).toContain(
					"Existing default model unchanged.",
				);
			} else if (reply.state === "failed") {
				expect(panel?.textContent).toContain(PRESERVED_DISABLED);
			}
		},
	};
};

export const PanelRadientRetainedNotice = recoveryStory(
	recoveryReply({ retained_notice: RETAINED_NOTICE }),
);
export const PanelRadientOldBackendNoNotice = recoveryStory(recoveryReply());
export const PanelRadientNoRetainedRecords = recoveryStory(
	recoveryReply({ retained_notice: null }),
);
// Blank/markup payloads are defensive controls, not values produced by core.
export const PanelRadientBlankNotice = recoveryStory(
	recoveryReply({ retained_notice: " \n\t " }),
);
export const PanelRadientRetainedNoticePlainText = recoveryStory(
	recoveryReply({
		retained_notice:
			"<strong>Kept</strong> **settings** [review](https://example.com)",
	}),
);
export const PanelRadientPreservedDisabled = recoveryStory(
	recoveryReply({
		state: "failed",
		message: PRESERVED_DISABLED,
		retained_notice: null,
	}),
);
export const PanelRadientCancelled = recoveryStory(
	recoveryReply({ state: "cancelled", message: "", retained_notice: null }),
);
export const PanelUnrelatedProviderNoRetainedNotice = recoveryStory(
	recoveryReply({ provider: "anthropic", retained_notice: null }),
	"anthropic",
);

const OPTS_RETAINED_LATE: BridgeOptions = {
	providers: signedIn(["radient"]).filter((row) => row.id === "radient"),
	hosting: "radient",
	model: "auto",
	authReply: snapshot("waiting", {
		provider: "radient",
		auth_url: AUTH_URL,
		retained_notice: null,
	}),
	deferredAuth: { reply: recoveryReply({ retained_notice: RETAINED_NOTICE }) },
};
export const PanelRadientLateNoticeAfterCancel: Story = {
	render: () => (
		<Bridge options={OPTS_RETAINED_LATE}>
			<SettingsFrame>
				<ProviderGrid onChangeModel={() => undefined} />
			</SettingsFrame>
		</Bridge>
	),
	play: async () => {
		await openRow(/^Manage /i);
		await userEvent.click(
			await screen.findByRole("menuitem", { name: SIGN_IN_AGAIN }),
		);
		await startIfIdle("waiting");
		await waitFor(() =>
			expect(typeof OPTS_RETAINED_LATE.deferredAuth?.release).toBe("function"),
		);
		await userEvent.click(
			await screen.findByRole("button", { name: "Cancel" }),
		);
		await waitForState("idle");
		OPTS_RETAINED_LATE.deferredAuth?.release?.();
		// Let the real poll's continuation settle before capturing its negative result.
		await wait(0);
		expect(document.querySelector("[data-retained-notice]")).toBeNull();
		expect(
			document.querySelector('[data-sign-in-state="succeeded"]'),
		).toBeNull();
	},
};

const OPTS_UNCONFIRMED: BridgeOptions = {
	script: "succeed",
	loginVerdict: "unknown",
};
/** The unconfirmed register: row and panel agree, in the panel's own words. */
export const PanelSucceededUnconfirmed = panelStory(
	OPTS_UNCONFIRMED,
	/Sign in: Anthropic/,
	async () => {
		await startIfIdle("succeeded");
	},
	"anthropic",
);

/*
 * The API-key route under a credential the provider has stopped accepting --
 * the route Radient also offers, and the one U19's contradiction survived on
 * before the settled view there was handed the same verdict object.
 */
const OPTS_KEY_REFUSED: BridgeOptions = {
	key: "valid",
	loginVerdict: "login_required",
};
/** The key route's settled view, stating the refusal the row states. */
export const PanelKeyRefusedVerdict = panelStory(
	OPTS_KEY_REFUSED,
	SIGN_IN_RADIENT,
	async () => {
		await userEvent.click(
			await screen.findByRole("tab", { name: API_KEY_TAB }),
		);
		await userEvent.type(
			await screen.findByLabelText(API_KEY_LABEL),
			"sk-test-key",
		);
		await userEvent.click(
			await screen.findByRole("button", { name: SAVE_BUTTON }),
		);
	},
	"radient",
);

const OPTS_EXPIRE: BridgeOptions = { script: "expire" };
/** The link expired; Try again, and the API-key route is offered. */
export const PanelExpired = panelStory(
	OPTS_EXPIRE,
	/Sign in: Anthropic/,
	async () => {
		await startIfIdle("unfinished");
	},
	"anthropic",
);

const OPTS_GONE: BridgeOptions = { script: "gone" };
/** The backend lost the operation (404): polling stopped, settled as expired. */
export const PanelGone404 = panelStory(
	OPTS_GONE,
	/Sign in: Anthropic/,
	async () => {
		await startIfIdle("unfinished");
	},
	"anthropic",
);

const OPTS_FAIL: BridgeOptions = { script: "fail" };
/** Failed with the backend's own sentence. */
export const PanelFailed = panelStory(
	OPTS_FAIL,
	/Sign in: Anthropic/,
	async () => {
		await startIfIdle("unfinished");
	},
	"anthropic",
);

/** The API key panel, idle. */
export const PanelApiKey = panelStory(
	{},
	/Add key: DeepSeek/,
	undefined,
	"deepseek",
);

const OPTS_KEY_REJECTED: BridgeOptions = { key: "rejected" };
/** A key the provider rejected: the backend's 422 sentence, inline. */
export const PanelInvalidKey = panelStory(
	OPTS_KEY_REJECTED,
	/Add key: DeepSeek/,
	async () => {
		await userEvent.type(
			await screen.findByLabelText("DeepSeek API key"),
			"sk-not-a-real-key",
		);
		await userEvent.click(
			await screen.findByRole("button", { name: "Save key" }),
		);
		await wait(600);
	},
	"deepseek",
);

const OPTS_KEY_OK: BridgeOptions = { key: "valid" };
/** A key accepted, with the defaults receipt. */
export const PanelKeySaved = panelStory(
	OPTS_KEY_OK,
	/Add key: DeepSeek/,
	async () => {
		await userEvent.type(
			await screen.findByLabelText("DeepSeek API key"),
			"sk-story",
		);
		await userEvent.click(
			await screen.findByRole("button", { name: "Save key" }),
		);
		await wait(600);
	},
	"deepseek",
);

const OPTS_KEY_UNCHECKED: BridgeOptions = { key: "unchecked" };
/** A key saved but not checked (`valid: null`), with the reason. */
export const PanelKeySavedUnchecked = panelStory(
	OPTS_KEY_UNCHECKED,
	/Add key: DeepSeek/,
	async () => {
		await userEvent.type(
			await screen.findByLabelText("DeepSeek API key"),
			"sk-story",
		);
		await userEvent.click(
			await screen.findByRole("button", { name: "Save key" }),
		);
		await wait(600);
	},
	"deepseek",
);

/** A local runtime: the probe runs on open. */
export const PanelLocal = panelStory(
	{},
	/Set up: Ollama/,
	async () => {
		await wait(600);
	},
	"ollama",
);

/* --------------------------------------------------------------- onboarding */

const OnboardingAt = ({ step }: { step: OnboardingStep }) => {
	useLayoutEffect(() => {
		const state = useOnboardingStore.getState();
		state.resetOnboarding();
		state.setCurrentStep(step);
	}, [step]);
	return <OnboardingModal open={true} introMode="skip" />;
};

/** Step 1 of 3 on a first run: featured rows, no Continue, "Skip for now". */
export const OnboardingStep1: Story = {
	render: () => (
		<Bridge options={OPTS_FIRST_RUN}>
			<div className="h-screen bg-canvas">
				<OnboardingAt step={OnboardingStep.CONNECT_PROVIDER} />
			</div>
		</Bridge>
	),
};

const OPTS_ONE_CONNECTED: BridgeOptions = {
	providers: signedIn(["anthropic"]),
	hosting: "anthropic",
	model: "claude-opus-5-5",
};
/** Step 1 after a sign-in: the row moved to Connected, Continue appears. */
export const OnboardingStep1Connected: Story = {
	render: () => (
		<Bridge options={OPTS_ONE_CONNECTED}>
			<div className="h-screen bg-canvas">
				<OnboardingAt step={OnboardingStep.CONNECT_PROVIDER} />
			</div>
		</Bridge>
	),
};

/** Step 2 of 3 when the backend applied the default on sign-in. */
export const OnboardingStep2Applied: Story = {
	render: () => (
		<Bridge options={OPTS_ONE_CONNECTED}>
			<div className="h-screen bg-canvas">
				<OnboardingAt step={OnboardingStep.DEFAULT_MODEL} />
			</div>
		</Bridge>
	),
};

const OPTS_PROPOSED: BridgeOptions = { providers: signedIn(["anthropic"]) };
/** Step 2 on an older backend: nothing applied, the suggestion preselected. */
export const OnboardingStep2Proposed: Story = {
	render: () => (
		<Bridge options={OPTS_PROPOSED}>
			<div className="h-screen bg-canvas">
				<OnboardingAt step={OnboardingStep.DEFAULT_MODEL} />
			</div>
		</Bridge>
	),
};
/*
 * The CURRENT-user path, not the new-backend one: a released backend sends no
 * `suggested_model` and applies no defaults on sign-in, so the step has nothing
 * to confirm and must ASK -- and the provider it displays is the one Continue has
 * to write (code round 1 M2, QA round 1 Q3, UX round 1 U1).
 */
const OPTS_CHOOSE: BridgeOptions = {
	providers: signedIn(["openrouter"]).map((row) => ({
		...row,
		suggested_model: null,
	})),
	/*
	 * The catalogue the released backend DOES publish for OpenRouter: this is the
	 * path the round-1 finding was about, and the one a first-run user takes. The
	 * model field used to sit empty and disabled behind "No models available for
	 * selected provider." even with this list loaded, because the list was read
	 * through a memo that never re-ran (QA round 2 R2-Q3).
	 */
	models: [
		{ provider: "openrouter", id: "auto", name: "Automatic" },
		{
			provider: "openrouter",
			id: "anthropic/claude-opus-5.5",
			name: "Claude Opus 5.5",
		},
	],
};
/**
 * Step 2 on a released backend: nothing applied, nothing suggested, a catalogue to
 * pick from, and Continue held until a model is chosen.
 */
export const OnboardingStep2Choose: Story = {
	render: () => (
		<Bridge options={OPTS_CHOOSE}>
			<div className="h-screen bg-canvas">
				<OnboardingAt step={OnboardingStep.DEFAULT_MODEL} />
			</div>
		</Bridge>
	),
};

const OPTS_NO_CATALOGUE: BridgeOptions = {
	providers: signedIn(["openrouter"]).map((row) => ({
		...row,
		suggested_model: null,
	})),
	/*
	 * AN EXPLICIT EMPTY CATALOGUE. Without it the story seeded nothing, so it rendered
	 * against whatever the models store held -- which is persisted to localStorage, so
	 * it photographed the PREVIOUS story's list and came out byte-identical to the
	 * main path under a name that claims the opposite (review round 3 R3-M2). `[]` is
	 * truthy, so the bridge seeds `isInitialized: true` with no providers.
	 */
	models: [],
};
/**
 * Step 2 where this Local Operator can list NOTHING for the provider: the step says
 * so in words and leaves Continue enabled, because waiting for a pick that cannot
 * happen is a dead end rather than a guard (review round 2 R2-M3's own finding was
 * that this branch was photographed under the name of the other one).
 */
export const OnboardingStep2NoCatalogue: Story = {
	render: () => (
		<Bridge options={OPTS_NO_CATALOGUE}>
			<div className="h-screen bg-canvas">
				<OnboardingAt step={OnboardingStep.DEFAULT_MODEL} />
			</div>
		</Bridge>
	),
};

/** Step 3: web search - Free, Radient, or your own keys. */
export const OnboardingStep3: Story = {
	render: () => (
		<Bridge options={OPTS_ONE_CONNECTED}>
			<div className="h-screen bg-canvas">
				<OnboardingAt step={OnboardingStep.SEARCH} />
			</div>
		</Bridge>
	),
};

/**
 * Step 3's search half in its ADD-KEYS branch: every catalogue provider gets
 * its own field, and Free is no longer the selection.
 *
 * The branch is local state, so the user's own move is what places the story
 * in it - a click on the radio the step ships - and the shutter stays closed
 * until the six rows exist, because a frame taken before the re-render is a
 * picture of the Free branch under a name that says otherwise.
 */
export const OnboardingStep3Keys: Story = {
	render: () => (
		<Bridge options={OPTS_ONE_CONNECTED}>
			<OnboardingSearchKeys />
		</Bridge>
	),
};

const OnboardingSearchKeys = () => {
	useLayoutEffect(() => {
		document.documentElement.dataset.capturePending = "1";
		/*
		 * PRESSED UNTIL THE BRANCH STICKS, not once. The modal finishes
		 * mounting after its first paint - `OnboardingAt` drives the store in a
		 * layout effect - and a click that lands before that settles can be
		 * undone by the re-render it causes, which is a frame of the FREE
		 * branch under a name that says otherwise (measured: the first cut of
		 * this story photographed the free copy). So the loop's exit condition
		 * is the state itself - one of the keys rows in the DOM - which is also
		 * what the capture table's `expectPresent` asserts.
		 */
		let timer: ReturnType<typeof setTimeout>;
		const press = (attempt = 0) => {
			document.getElementById("onboarding-search-mode-keys")?.click();
			if (
				document.querySelector("[data-search-key]") !== null ||
				attempt > 60
			) {
				document.documentElement.removeAttribute("data-capture-pending");
				return;
			}
			timer = setTimeout(() => press(attempt + 1), 50);
		};
		timer = setTimeout(() => press(), 0);
		return () => {
			clearTimeout(timer);
			document.documentElement.removeAttribute("data-capture-pending");
		};
	}, []);
	return (
		<div className="h-screen bg-canvas">
			<OnboardingAt step={OnboardingStep.SEARCH} />
		</div>
	);
};

/** The step-2 summary in its "choose" answer (no suggestion from the backend). */
export const OnboardingStep2Summaries: Story = {
	render: () => (
		<div
			className="flex min-h-screen flex-col gap-6 bg-elevated p-8"
			style={{ width: 560 }}
		>
			<DefaultModelSummary
				choice={{
					kind: "proposed",
					provider: CENSUS[1],
					model: SUGGESTIONS.anthropic,
				}}
				onChange={() => undefined}
			/>
			<DefaultModelSummary
				choice={{ kind: "none" }}
				onChange={() => undefined}
			/>
		</div>
	),
};

/* ----------------------------------------------------------- discoverability */

/** The empty-chat card, alone at the chat measure. */
export const EmptyChatCard: Story = {
	render: () => (
		<div className="flex min-h-screen items-center justify-center bg-canvas p-8">
			<div style={{ width: 720 }}>
				<ConnectProviderCard />
			</div>
		</div>
	),
};

const DialogOpener = () => {
	useLayoutEffect(() => {
		useConnectProviderStore.getState().openConnect();
		return () => useConnectProviderStore.getState().closeConnect();
	}, []);
	return <ConnectProviderDialog />;
};
/** The card's action: the connect dialog over the chat. */
export const ConnectDialog: Story = {
	render: () => (
		<Bridge options={OPTS_FIRST_RUN}>
			<div className="h-screen bg-canvas">
				<DialogOpener />
			</div>
		</Bridge>
	),
};

/* --------------------------------- OpenRouter OAuth + key and Kimi Code (new) */

/*
 * The wire shape the OpenRouter OAuth runtime serves (companion backend PR):
 * canonical `openrouter` row folds `openrouter-key` (store_credentials_as) into
 * two methods, `openrouter` browser OAuth and `openrouter-key` API key, so the
 * row belongs to `subscription` ("Log in with an account") with tabs
 * "Browser sign-in" / "API key". `kimi` carries its device-code Kimi account
 * OAuth (Kimi Code plan), `kimi-wechat` and the synthesized `kimi:api-key`.
 */
const OPENROUTER_OAUTH_ROW: DesktopProvider = {
	id: "openrouter",
	name: "OpenRouter",
	brand: "OpenRouter",
	storage_id: "openrouter",
	search_aliases: ["or", "router", "open router"],
	auth_methods: [
		{
			id: "openrouter",
			method_id: "openrouter",
			label: "OpenRouter",
			kind: "browser",
			requires_secret_input: false,
			paste_fallback: false,
			suggested_model: {
				id: "anthropic/claude-opus-5.5",
				name: "Claude Opus 5.5",
			},
		},
		{
			id: "openrouter-key",
			method_id: "openrouter-key",
			label: "OpenRouter (API key)",
			kind: "api_key",
			requires_secret_input: true,
			paste_fallback: false,
			suggested_model: {
				id: "anthropic/claude-opus-5.5",
				name: "Claude Opus 5.5",
			},
		},
	],
	local: false,
	credential_optional: false,
	has_credential: false,
	configured: false,
	stored_credentials: 0,
	suggested_model: { id: "anthropic/claude-opus-5.5", name: "Claude Opus 5.5" },
} as DesktopProvider;

const KIMI_CODE_ROW: DesktopProvider = {
	id: "kimi",
	name: "Kimi (Moonshot)",
	brand: "Kimi",
	storage_id: "kimi",
	search_aliases: ["moonshot", "k2", "k3", "kimi code", "kimi-code"],
	auth_methods: [
		{
			id: "kimi",
			method_id: "kimi",
			label: "Kimi (Moonshot)",
			kind: "device",
			requires_secret_input: false,
			paste_fallback: false,
			suggested_model: { id: "k3.2-flash", name: "Kimi K3.2 Flash" },
		},
		{
			id: "kimi-wechat",
			method_id: "kimi-wechat",
			label: "Kimi (WeChat sign-in)",
			kind: "device",
			requires_secret_input: false,
			paste_fallback: false,
			suggested_model: { id: "k3.2-flash", name: "Kimi K3.2 Flash" },
		},
		{
			id: "kimi",
			method_id: "kimi:api-key",
			label: "API key",
			kind: "api_key",
			requires_secret_input: true,
			paste_fallback: false,
			suggested_model: {
				id: "kimi-k3.1-pro",
				name: "Kimi K3.1 Pro (Moonshot API)",
			},
		},
	],
	local: false,
	credential_optional: false,
	has_credential: false,
	configured: false,
	stored_credentials: 0,
	suggested_model: {
		id: "kimi-k3.1-pro",
		name: "Kimi K3.1 Pro (Moonshot API)",
	},
} as DesktopProvider;

const OAUTH_CENSUS: DesktopProvider[] = CENSUS.map((row) =>
	row.id === "openrouter"
		? OPENROUTER_OAUTH_ROW
		: row.id === "kimi"
			? KIMI_CODE_ROW
			: row,
);

const oauthConnected = (
	ids: string[],
	extra: Record<string, Partial<DesktopProvider>> = {},
): DesktopProvider[] =>
	OAUTH_CENSUS.map((row) =>
		ids.includes(row.id)
			? {
					...row,
					has_credential: true,
					configured: true,
					stored_credentials: 1,
					...extra[row.id],
				}
			: row,
	);

const OPTS_OPENROUTER_FIRST_RUN: BridgeOptions = { providers: OAUTH_CENSUS };
const OPENROUTER_ROW_SIGN_IN = /Sign in: OpenRouter/;
const KIMI_ROW_SIGN_IN = /Sign in: Kimi Code/;
const TAB_BROWSER_SIGN_IN = "Browser sign-in";
const TAB_API_KEY = "API key";
const RX_OPENROUTER_CREDITS = /OpenRouter credits balance/;
const RX_CONTINUE_IN_BROWSER = /Continue in browser/;
const RX_OPENROUTER_API_KEY_LABEL = /OpenRouter API key/i;
const RX_KIMI_CODE_BLURB = /Kimi Code plan through your Kimi account/;
const RX_GET_A_SIGN_IN_CODE = /Get a sign-in code/;
const RX_SIGN_IN_OPENROUTER_ANY = /Sign in: OpenRouter/;
const RX_SIGN_IN_AGAIN = /Sign in again/;

const assertBothTabs = async (first: string, second: string) => {
	await waitFor(
		() => {
			const tabs = [...document.querySelectorAll('[role="tab"]')].map((el) =>
				el.textContent?.trim(),
			);
			if (!tabs.includes(first) || !tabs.includes(second)) {
				throw new Error(`expected tabs ${first} and ${second}, saw ${tabs}`);
			}
		},
		{ timeout: 15000 },
	);
	if ((window.__openedAuth ?? []).length !== 0) {
		throw new Error(
			"opening a chooser-first well must not open a browser flow",
		);
	}
};

/** Step 1 fresh: OpenRouter and Kimi Code are visible logo rows, one click from sign-in or key. */
export const OnboardingStep1OpenRouterKimi: Story = {
	render: () => (
		<Bridge options={OPTS_OPENROUTER_FIRST_RUN}>
			<div className="h-screen bg-canvas">
				<OnboardingAt step={OnboardingStep.CONNECT_PROVIDER} />
			</div>
		</Bridge>
	),
	play: async () => {
		await screen.findByText("Sign in with OpenRouter or add an API key");
		await screen.findByText("Sign in with your Kimi account or add an API key");
		await screen.findByText("Kimi Code");
		for (const [id, file] of [
			["openrouter", "openrouter.png"],
			["openai", "openai.png"],
			["anthropic", "anthropic.png"],
			["kimi", "kimi.png"],
		] as const) {
			const li = document.querySelector(`[data-provider-id="${id}"]`);
			const img = li?.querySelector("img");
			if (!img || !img.src.includes(file)) {
				throw new Error(`${id} row must render its ${file} brand logo`);
			}
		}
		if (screen.queryByRole("button", { name: "Continue" })) {
			throw new Error("Continue must stay hidden until a provider connects");
		}
	},
};

/** Step 1 with OpenRouter's well open on the Browser sign-in tab (nothing auto-launched). */
export const OnboardingStep1OpenRouterBrowserWell: Story = {
	render: () => (
		<Bridge options={OPTS_OPENROUTER_FIRST_RUN}>
			<div className="h-screen bg-canvas">
				<OnboardingAt step={OnboardingStep.CONNECT_PROVIDER} />
			</div>
		</Bridge>
	),
	play: async () => {
		await userEvent.click(
			await screen.findByRole("button", { name: OPENROUTER_ROW_SIGN_IN }),
		);
		await assertBothTabs(TAB_BROWSER_SIGN_IN, TAB_API_KEY);
		await waitForState("idle");
		await screen.findByText(RX_OPENROUTER_CREDITS);
		await screen.findByRole("button", { name: RX_CONTINUE_IN_BROWSER });
	},
};

/** Step 1 with OpenRouter's well open on the API-key tab, one click from Browser sign-in. */
export const OnboardingStep1OpenRouterApiKeyTab: Story = {
	render: () => (
		<Bridge options={OPTS_OPENROUTER_FIRST_RUN}>
			<div className="h-screen bg-canvas">
				<OnboardingAt step={OnboardingStep.CONNECT_PROVIDER} />
			</div>
		</Bridge>
	),
	play: async () => {
		await userEvent.click(
			await screen.findByRole("button", { name: OPENROUTER_ROW_SIGN_IN }),
		);
		await assertBothTabs(TAB_BROWSER_SIGN_IN, TAB_API_KEY);
		await userEvent.click(
			await screen.findByRole("tab", { name: TAB_API_KEY }),
		);
		await waitForState("api-key");
		await screen.findByLabelText(RX_OPENROUTER_API_KEY_LABEL);
	},
};

/** Step 1 with Kimi Code's well open: code sign-in, WeChat and API key all explicit. */
export const OnboardingStep1KimiCodeWell: Story = {
	render: () => (
		<Bridge options={OPTS_OPENROUTER_FIRST_RUN}>
			<div className="h-screen bg-canvas">
				<OnboardingAt step={OnboardingStep.CONNECT_PROVIDER} />
			</div>
		</Bridge>
	),
	play: async () => {
		await userEvent.click(
			await screen.findByRole("button", { name: KIMI_ROW_SIGN_IN }),
		);
		await assertBothTabs("Sign in with a code", TAB_API_KEY);
		await screen.findByRole("tab", { name: "WeChat sign-in" });
		await screen.findByText(RX_KIMI_CODE_BLURB);
		await screen.findByRole("button", { name: RX_GET_A_SIGN_IN_CODE });
	},
};

/** Step 1 after OpenRouter (OAuth) and Kimi (API key) connect: connected logo rows and footer Continue. */
export const OnboardingStep1OpenRouterKimiConnected: Story = {
	render: () => (
		<Bridge
			options={{
				providers: oauthConnected(["openrouter", "kimi"], {
					openrouter: { identity: "OpenRouter" },
				}),
			}}
		>
			<div className="h-screen bg-canvas">
				<OnboardingAt step={OnboardingStep.CONNECT_PROVIDER} />
			</div>
		</Bridge>
	),
	play: async () => {
		await waitFor(
			() => {
				if (!document.querySelector('[data-stage-connected="OpenRouter"]')) {
					throw new Error("OpenRouter connected row not painted");
				}
				if (!document.querySelector('[data-stage-connected="Kimi Code"]')) {
					throw new Error("Kimi Code connected row not painted");
				}
			},
			{ timeout: 15000 },
		);
		await screen.findByRole("button", { name: "Continue" });
		// Both connected rows keep their real brand logos in their own slots.
		for (const [id, file] of [
			["openrouter", "openrouter.png"],
			["kimi", "kimi.png"],
		] as const) {
			const img = document
				.querySelector(`[data-provider-id="${id}"]`)
				?.querySelector("img");
			if (!img || !img.src.includes(file)) {
				throw new Error(`connected ${id} row must keep ${file}`);
			}
		}
	},
};

/** Settings > Model providers: OpenRouter in "Log in with an account" with its real logo, Kimi with Kimi wording. */
export const ProvidersOpenRouterAndKimi: Story = {
	render: () => (
		<Bridge options={OPTS_OPENROUTER_FIRST_RUN}>
			<SettingsFrame>
				<ProviderGrid />
			</SettingsFrame>
		</Bridge>
	),
	play: async () => {
		await screen.findByText("Sign in with your OpenRouter account");
		await screen.findByText("Sign in with your Kimi account");
		await screen.findByText("Log in with an account");
		for (const [id, file] of [
			["openrouter", "openrouter.png"],
			["kimi", "kimi.png"],
			["openai", "openai.png"],
			["anthropic", "anthropic.png"],
			["radient", "radient.png"],
		] as const) {
			const item = document.querySelector(`[data-provider-id="${id}"]`);
			const img = item?.querySelector("img");
			if (!img || !img.src.includes(file)) {
				throw new Error(`${id} Add row must render ${file}`);
			}
		}
		// Settings multi-login on a row that ALREADY has an API key: its Connected
		// row's manage menu still opens ProviderDetail with both methods.
		const openRouterSignIn = screen.getByRole("button", {
			name: RX_SIGN_IN_OPENROUTER_ANY,
		});
		await userEvent.click(openRouterSignIn);
		await assertBothTabs(TAB_BROWSER_SIGN_IN, TAB_API_KEY);
		// Close the inline panel again so the frame shows the clean Add list.
		await userEvent.click(openRouterSignIn);
		await waitFor(
			() => {
				if (document.querySelector('[role="tab"]')) {
					throw new Error("OpenRouter panel did not collapse");
				}
			},
			{ timeout: 10000 },
		);
	},
};

/** Settings Connected row with an existing OpenRouter API key can still sign in via OAuth (multi-login). */
export const ProvidersOpenRouterKeyConnectedOAuth: Story = {
	render: () => (
		<Bridge
			options={{
				providers: oauthConnected(["openrouter"], {
					openrouter: { identity: "API key · …abcd" },
				}),
			}}
		>
			<SettingsFrame>
				<ProviderGrid />
			</SettingsFrame>
		</Bridge>
	),
	play: async () => {
		const manage = await screen.findByRole("button", {
			name: "Manage OpenRouter",
		});
		await userEvent.click(manage);
		await userEvent.click(
			await screen.findByRole("menuitem", { name: RX_SIGN_IN_AGAIN }),
		);
		await assertBothTabs(TAB_BROWSER_SIGN_IN, TAB_API_KEY);
		await screen.findByRole("tab", { name: TAB_API_KEY });
		await screen.findByRole("button", { name: RX_CONTINUE_IN_BROWSER });
	},
};
