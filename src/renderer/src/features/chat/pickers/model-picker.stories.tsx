/**
 * `/model` — the desktop model picker, in every state its FEEDBACK can be in.
 *
 * Why this file exists: the operator reports "insufficient feedback on hover,
 * click, etc to indicate that the model selection change has happened". That is
 * a claim about pixels in states that are hard or impossible to reach live — a
 * backend that answers in 40ms, a catalogue that never comes back, a command
 * that is in flight while you look at the row you clicked. So this story drives
 * the PRODUCTION `ModelPicker` (not a story-shaped imitation of it) with the
 * desktop transport stubbed, which is the only part that cannot exist in a
 * browser: `window.api.desktop.request`.
 *
 * What that buys, and its limit. Everything under test is real: the real
 * component, its real `options` mapping from a real-shaped catalogue payload,
 * its real toolbar (the persist checkbox and the refresh button), the real
 * `PickerHost` rows, the real footer, and the real result strip. The stub
 * answers the two operations the picker issues — `models.catalogue` and
 * `sessions.command` — so the frames are evidence about the renderer, not about
 * the backend. Two consequences worth stating rather than hiding:
 *
 *   - `canonical.frontend.selected_model` is a fixture, standing in for the
 *     session frame the owner pushes after a switch. The real app gets it from
 *     the canonical session store.
 *   - The receipt text in `Result` is the wording from the operator's own
 *     screenshot. A live capture would confirm the exact string the owner
 *     returns.
 *
 * The states a reviewer cannot reach any other way, and what each one is for:
 *
 *   - `Loading` — first paint: the catalogue has not answered, so the list is a
 *     centred spinner while the search box is already focused and typeable.
 *   - `Populated` — the resting frame, with the in-force model's indicator.
 *   - `Hovered` / `KeyboardHighlight` — the pointer's mark and the selection,
 *     reached by pointer and by arrow key. Captured as a pair, because whether
 *     the two are distinguishable is the question — and after design D2 they are
 *     two different states, not one state reached two ways: the pointer marks a
 *     row without moving the selection, and its mark clears when it leaves.
 *   - `Busy` — a row has been picked and the command is in flight: the picked
 *     row carries the mark and its own structural edge, the footer says what is
 *     being done to the session (`Switching the model…`, not "waiting for the
 *     backend"), and the right-hand control reads `Close` rather than `Cancel`.
 *   - `Result` — the command answered; the strip is up and the indicator moved.
 *   - `RefreshPending` — `Refresh from providers` clicked: the icon button keeps
 *     its constant accessible name, shows a spinner, and its tooltip reads
 *     `Refreshing…` while the rows it already had stay painted.
 *   - `RegistryOnlyOpus` / `ProviderListingOpus` — the same state twice: open,
 *     `opus` typed, one row set from the shipped registry alone and one with the
 *     row the PROVIDER lists that the registry does not hold. The pair is the
 *     operator's report, and the second half reaches it with no click.
 *   - `LiveListingFailed` — that automatic listing failing: the failure is a
 *     NOTE ABOVE rows that are still there, not a wall of error text where the
 *     list was (review round 1, R1-1 / UX U3).
 *   - `PersistChecked` — the checkbox ticked: it saved the model in force, and
 *     the result strip names the default it saved (the label is one fixed
 *     sentence and never swaps).
 *   - `Empty` / `PartialError` — a query that matches nothing, and a catalogue
 *     that came back with a per-provider failure (which keeps its rows now).
 *   - `Narrow` — the toolbar at the width where its two controls compete.
 *   - `ShowAllWire` — a NEW backend's answer (`scope`/`hidden`): the resting
 *     view lists only rows this machine can run, the control prints the count
 *     the backend reported, and pressing it reveals the needs-sign-in rows.
 *   - `ShowAllFallback` — the same gesture against an OLD backend (no `scope`,
 *     no `hidden`): the filter happens here and the control carries no count.
 *   - `NoUsableModels` — nothing is signed in, so the default view is empty:
 *     the empty state is the way out (`Connect a provider`), not a dead list.
 */

import type { Meta, StoryObj } from "@storybook/react";
import {
	expect,
	fireEvent,
	screen,
	userEvent,
	waitFor,
	within,
} from "@storybook/test";

/*
 * There is no separate "Set current model as default" button any more: the one
 * canonical default control is the fixed-label persist checkbox. The name is
 * kept for the assertions that the deleted button is absent.
 */
const DEFAULT_MODEL_LABEL =
	/Also set the current model as default for new sessions/;
const SAVE_DEFAULT_FAILED = /The default was not saved/;
const EFFORT_DEFAULT_FAILED = /The effort default was not saved/;
const EFFORT_DEFAULT_LABEL = /default effort for new sessions/i;
const EFFORT_DEFAULT_SUCCESS = /Default effort for new sessions: High/;
const EFFORT_DEFAULT_STAYS =
	/Effort not changed\. Default for new sessions stays Low\./;
/* The persist checkbox's label; it never swaps wording on tick. Both the full
 * sentence and the compact narrow-width wording name the default for new
 * sessions, so the regex resolves the checkbox at either width. */
const MODEL_DEFAULT_LABEL = /default for new sessions/i;
import type { FC, ReactNode } from "react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import "../../../styles/index.css";
import type { CanonicalSessionHandle } from "@shared/hooks/use-canonical-session";
import {
	dismissSettingsIntent,
	retrySettingsIntent,
	useSessionSettingsIntents,
} from "@shared/hooks/use-settings-intents";
import { useCanonicalSessionsStore } from "@shared/store/canonical-sessions-store";
import { useUiPreferencesStore } from "@shared/store/ui-preferences-store";
import type {
	DesktopResponse,
	SettingsIntent,
} from "../../../../../shared/desktop-contract";
import type {
	DesktopModelCatalogue,
	NativeDesktopAction,
} from "../../../../../shared/desktop-control-contract";
import type { SlashCommandMeta } from "../components/slash-commands";
import { SettingsIntentChips } from "../session-status/settings-intent-chips";
import {
	EffortPicker,
	FastPicker,
	ModelPicker,
	type PickerContext,
} from "./destination-pickers";
import type { ModelRecent } from "./model-recents";

// Story matchers are shared constants: the changed-file pre-push lint gate
// covers legacy stories too, without changing any matching semantics.
const MATCH_OPUS_5_5 = /opus-5[.-]5/;
const MATCH_GPT_5_4 = /GPT-5\.4/;
const MATCH_DETAIL_CONTEXT_OPUS =
	/Context window: 200k · \$15\/75 per 1M tokens/;
const MATCH_DETAIL_CONTEXT_GPT54 =
	/Context window: 400k · \$1\.25\/10 per 1M tokens/;
const MATCH_ANTHROPIC_CLAUDE_HAIKU_4_5 = /Anthropic: Claude Haiku 4\.5/;
const MATCH_NOT_CHANGED_DID_NOT_RUN_RECONNECT =
	/not changed|did not run|Reconnect/;
const MATCH_NOT_CHANGED_DID_NOT_RUN = /not changed|did not run/;
const MATCH_MAX = /^Max/;
const MATCH_HIGH = /^High/;
const MATCH_MODEL_ANTHROPIC_CLAUDE_OPUS_5 = /model: anthropic\/claude-opus-5 →/;
const MATCH_OPUS_5_5_9 = /Opus 5\.5/;
const MATCH_CLAUDE_OPUS_5_5 = /Claude Opus 5\.5/;
const MATCH_THE_PROVIDER_LISTING_FAILED = /The provider listing failed/;
const MATCH_CHECKING = /Checking…/;
const MATCH_PROVIDER_LISTING_IS_UNAVAILABLE =
	/Provider listing is unavailable\./;
const MATCH_THE_LAST_LISTING_THAT_ANSWERED = /the last listing that answered/;
const MATCH_THE_SHIPPED_MODELS = /the shipped models/;
const MATCH_SOME_PROVIDERS_DID_NOT_ANSWER = /Some providers did not answer/;
const MATCH_GLM_5_2 = /GLM-5\.2/;
const MATCH_MAGISTRAL_MEDIUM = /Magistral Medium/;
const MATCH_APPLIES_NEXT_STEP = /applies at the next step/;
const MATCH_HAIKU_NAME = /Claude Haiku 4\.5|claude-haiku-4-5/;
const MATCH_COULD_NOT_SWITCH_BUDGET =
	/Couldn't switch to .*did not respond in time/;
const MATCH_SWITCHING_TO = /^Switching to /;
const MATCH_TURNING_FAST_ON = /^Turning fast mode on/;
const MATCH_FAST_ON_ROW = /^On/;
const MATCH_ENTER_CONNECTS_ZAI = /Enter connects Z\.A\.I/i;

const noop = () => {};

/**
 * Hold the shutter until the story's play has driven the scope control.
 *
 * The capture rig waits for `documentElement.dataset.capturePending` to clear
 * before it photographs a story (and refuses the frame when the story's play
 * threw, reading the console). Neither half is optional here: the resting view
 * is USABLE rows only, so a frame taken before the play's press files the
 * DEFAULT state under a story named for the revealed one — measured, both
 * themes of the first capture did exactly that (the box unchecked, the count
 * still reading "(2 need sign-in)"). The latch is set in a LAYOUT effect so it
 * is on the document before the rig's readiness probe can see a drawn story,
 * and the play clears it once the revealed rows are on screen; a play that
 * throws leaves it set, which fails the run rather than shipping the wrong
 * frame under this name.
 */
const HeldForPlay: FC<{ children: ReactNode }> = ({ children }) => {
	useLayoutEffect(() => {
		document.documentElement.dataset.capturePending = "1";
		return () => {
			delete document.documentElement.dataset.capturePending;
		};
	}, []);
	return <>{children}</>;
};

/** A real-time pause, for the plays that must wait out a layout effect. */
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const MODEL_SPEC: SlashCommandMeta = {
	name: "model",
	description: "Choose the model for this session",
	aliases: [],
	arguments: "optional",
	echo: false,
	consumes_prompt: false,
	destination: "model",
	execution: "owner",
};

const EFFORT_SPEC: SlashCommandMeta = {
	...MODEL_SPEC,
	name: "effort",
	description: "Choose reasoning effort for this session",
	destination: "effort",
};

const MODEL_ACTION: NativeDesktopAction = {
	kind: "native_action",
	destination: "model",
	session_id: "sess",
	args: "",
	fields: [],
	data: {},
};

/* --------------------------------------------------------------- bridge */
/**
 * The desktop transport, stubbed.
 *
 * `desktop-api.desktopRequest` prefers `window.api.desktop.request` and falls
 * back to `fetch("/__desktop")` when it is absent. Storybook's dev server has no
 * such route, so without this every frame would photograph a transport error
 * (or a 30s deadline) instead of the picker. Installing a bridge is therefore
 * what makes the populated states reachable at all.
 */
type BridgeRequest = {
	op: string;
	live?: boolean;
	scope?: "usable" | "all";
	key?: string;
	value?: unknown;
	command?: string;
	args?: string;
	/** The receipt key of one command dispatch; a repeat must carry a new one. */
	requestId?: string;
	sessionId?: string;
	kind?: string;
};

/** A promise that never settles: the frame is the state while it is pending. */
const pending = <T,>(): Promise<T> => new Promise<T>(() => {});

/**
 * The canonical handle's optimistic paint, recorded for the plays.
 *
 * The band itself is not in this story (it lives in the composer, and
 * `chat-session-status-strip--model-switch-pending` is where its frames are),
 * but the picker's half of U1 IS: the paint must be made before the command is
 * awaited, so a play asserts the call happened while the receipt is still
 * pending. Silent no-ops would make that assertion impossible.
 */
const painted: string[] = [];
const cleared: number[] = [];

const ok = <T,>(result: T): DesktopResponse => ({
	status: 200,
	body: { result },
});

const refuse = (status: number, detail: string): DesktopResponse => ({
	status,
	body: { detail },
});

/** Install the transport a story needs. Called from `render`, before mount. */
const installBridge = (
	next: (request: BridgeRequest) => Promise<DesktopResponse | undefined>,
	commandResponse?: DesktopResponse,
) => {
	if (typeof window !== "undefined") {
		// The page's `window` is not the preload-shaped one here, so the two fields
		// this file adds are declared rather than poked at through `any`.
		const page = window as unknown as {
			api?: {
				desktop?: {
					request: (r: BridgeRequest) => Promise<DesktopResponse | undefined>;
				};
			};
			__pickerCatalogueCalls?: { total: number; live: number };
			__pickerSettingsWrites?: { key: string; value: unknown }[];
		};
		const api = page.api ?? {};
		page.api = api;
		/*
		 * Reset here, at install time, so a frame's count is ITS OWN.
		 *
		 * The field lives on `window`, which Storybook does not re-create between
		 * stories, so a counter that was only ever incremented accumulated every
		 * story's reads into the next one's number - and the numbers this file now
		 * quotes ("the picker asked twice, with no click") have to be about the
		 * frame they are printed under.
		 */
		page.__pickerCatalogueCalls = { total: 0, live: 0 };
		const frameBridge = next;
		api.desktop = {
			request: async (request: BridgeRequest) => {
				// Counted so a frame can state HOW MANY times the catalogue was asked
				// for: react-query refetches on window focus by default, and a
				// refetch re-derives the option list — which is worth knowing when a
				// captured row position does not survive the wait. The `live` half is
				// counted separately because the picker now starts the provider
				// listing BY ITSELF, so "how many catalogue reads happened with no
				// click" is a reading a frame has to be able to back with a number.
				const seen = page.__pickerCatalogueCalls ?? { total: 0, live: 0 };
				page.__pickerCatalogueCalls = seen;
				if (request.op === "models.catalogue") {
					seen.total += 1;
					if (request.live) seen.live += 1;
				}
				if (request.op === "settings.edit") {
					const writes = page.__pickerSettingsWrites ?? [];
					page.__pickerSettingsWrites = writes;
					writes.push({ key: request.key ?? "", value: request.value });
					return frameBridge(request);
				}
				if (
					request.op === "commands.entities" &&
					request.command === "effort"
				) {
					const response = await frameBridge(request);
					if (response !== undefined) return response;
				}
				if (
					request.op === "commands.entities" &&
					request.command === "effort"
				) {
					return ok({
						entities: [
							{ value: "low", name: "low" },
							{ value: "medium", name: "medium" },
							{ value: "high", name: "high" },
						],
						current: "medium",
					});
				}
				if (request.op === "providers.list") {
					return ok({ providers: [] });
				}
				if (request.op === "sessions.command") {
					// A story-specific receipt or pending promise is authoritative. Only an
					// explicit undefined opts into the frame-local ordinary receipt.
					return (
						(await frameBridge(request)) ??
						commandResponse ??
						ok({
							result: {
								kind: "notice",
								text:
									request.command === "model"
										? receipt(CURRENT_SELECTOR, request.args ?? "").text
										: "Effort set",
								style: "info",
								data: {},
							},
						})
					);
				}
				return frameBridge(request);
			},
		};
	}
};

/* --------------------------------------------------------------- fixtures */

type Row = DesktopModelCatalogue["models"][number];

const row = (
	over: Partial<Row> & { provider: string; model_id: string },
): Row => ({
	selector: `${over.provider}/${over.model_id}`,
	label: over.model_id,
	connected: true,
	context_window: 200_000,
	input_price: 3,
	output_price: 15,
	default_context_window: null,
	max_context_window: null,
	aggregated: false,
	...over,
});

/**
 * A catalogue shaped like the owner's: one family with several siblings, an
 * aggregator row, a free row, a local row that needs no credential, and one
 * provider the credential store does not have.
 */
const CATALOGUE: Row[] = [
	row({
		provider: "anthropic",
		model_id: "claude-opus-5",
		label: "Claude Opus 5",
		input_price: 15,
		output_price: 75,
	}),
	row({
		provider: "anthropic",
		model_id: "claude-sonnet-5",
		label: "Claude Sonnet 5",
	}),
	row({
		provider: "anthropic",
		model_id: "claude-haiku-4-5",
		label: "Claude Haiku 4.5",
		input_price: 1,
		output_price: 5,
	}),
	row({
		provider: "openrouter",
		model_id: "anthropic/claude-haiku-4-5",
		label: "Anthropic: Claude Haiku 4.5",
		aggregated: true,
		context_window: 200_000,
	}),
	row({
		provider: "openai",
		model_id: "gpt-5.4",
		label: "GPT-5.4",
		context_window: 400_000,
		input_price: 1.25,
		output_price: 10,
	}),
	row({
		provider: "openrouter",
		model_id: "google/gemma-4-31b-it:free",
		label: "Google: Gemma 4 31B",
		aggregated: true,
		context_window: 131_072,
		input_price: 0,
		output_price: 0,
	}),
	row({
		provider: "ollama",
		model_id: "qwen3:8b",
		label: "Qwen3 8B",
		context_window: 32_768,
		input_price: 0,
		output_price: 0,
	}),
	row({
		provider: "zai",
		model_id: "glm-5.2",
		label: "GLM-5.2",
		connected: false,
		input_price: 0.6,
		output_price: 2.2,
	}),
	/*
	 * The rows the operator's report was about, carrying the words their OWN
	 * listing publishes — `Grok 4.7` and `GPT-6 Luna`, read out of the
	 * operator's cache (`~/.local-operator/cache/models-dev.listing.json`) — and
	 * not an invented `Vendor: Model` string. Both are AGGREGATOR rows, so the
	 * backend's naming rule degrades their `label` to the selector (a reseller's
	 * name describes the model, not the route, so it is never used for
	 * display — `model/naming.py`), and the listing's own words therefore reach
	 * the filter only through `listing_name`. The `HumanNameSearch` story types
	 * the operator's exact spelling against these.
	 */
	row({
		provider: "openrouter",
		model_id: "x-ai/grok-4.7",
		listing_name: "Grok 4.7",
		aggregated: true,
		context_window: 256_000,
	}),
	row({
		provider: "openrouter",
		model_id: "openai/gpt-6-luna",
		listing_name: "GPT-6 Luna",
		aggregated: true,
		context_window: 400_000,
	}),
	/*
	 * The 5.5 pair, for the spelling the report names second: `opus 5.5` needs a
	 * row the catalogue actually holds under that version. Real ids and real
	 * listing names again (`anthropic/claude-opus-5-5` and its openrouter route,
	 * both named `Claude Opus 5.5`), so the frame answers a query a user can type
	 * rather than the story's spelling of one. `claude-opus-5` above is the
	 * control: a minor bump must not be answered by its own major.
	 */
	row({
		provider: "anthropic",
		model_id: "claude-opus-5-5",
		label: "Claude Opus 5.5",
		listing_name: "Claude Opus 5.5",
		input_price: 15,
		output_price: 75,
	}),
	row({
		provider: "openrouter",
		model_id: "anthropic/claude-opus-5.5",
		listing_name: "Claude Opus 5.5",
		aggregated: true,
	}),
	/*
	 * The name-only row: an aggregator whose listing publishes `Nano Banana` for
	 * `google/gemini-2.5-flash-image` (the operator's cache again), so no word of
	 * the query appears in any id the row carries. This is the one case the
	 * normalisation alone cannot answer, and the reason `listing_name` is a match
	 * input at all.
	 */
	row({
		provider: "openrouter",
		model_id: "google/gemini-2.5-flash-image",
		listing_name: "Nano Banana",
		aggregated: true,
		context_window: 32_768,
	}),
];

/** The model the session is on when the picker opens. */
const CURRENT = { provider: "anthropic", model_id: "claude-opus-5" };

const CURRENT_SELECTOR = `${CURRENT.provider}/${CURRENT.model_id}`;

/** The row the `Busy`/`Result` stories pick. */
const PICKED = {
	provider: "openrouter",
	model_id: "anthropic/claude-haiku-4-5",
};

const EFFORT_ACTION: NativeDesktopAction = {
	...MODEL_ACTION,
	destination: "effort",
};

const catalogue = (
	over: Partial<DesktopModelCatalogue> = {},
): DesktopModelCatalogue => ({
	models: CATALOGUE,
	source: "initial",
	errors: {},
	credentials_known: true,
	...over,
});

/**
 * The operator's report, as the difference between two listings.
 *
 * One question — *which Opus models are there?* — has to be answerable from two
 * row sets, and the pair below is that difference and nothing else. The shipped
 * registry stops at `claude-opus-5` (it holds what the last lop build shipped),
 * while Anthropic's own listing also carries `Claude Opus 5.5`; the report is
 * that the second set existed and the picker could not reach it without a click.
 *
 * The two rows removed from `REGISTRY_ROWS` are the only difference, so a frame
 * showing the extra row is evidence about the LISTING rather than about a
 * longer fixture.
 */
const REGISTRY_ROWS = CATALOGUE.filter(
	(single) => !MATCH_OPUS_5_5.test(single.model_id),
);
const registryCatalogue = (): DesktopModelCatalogue =>
	catalogue({ models: REGISTRY_ROWS });
const liveCatalogue = (): DesktopModelCatalogue =>
	catalogue({ models: CATALOGUE, source: "live" });

/**
 * The owner's `/model` receipt, worded as the operator's screenshot shows it.
 * `tone` on the picker is derived from `style`/`kind` by `toResult`.
 */
const receipt = (from: string, to: string) => ({
	kind: "notice" as const,
	style: "info" as const,
	text: `model: ${from} → ${to} (this session)`,
	data: {},
});

/* ------------------------------------------------------------- harness */

type FrameProps = {
	/** What the stub answers, and how long it takes to answer it. */
	bridge: (request: BridgeRequest) => Promise<DesktopResponse | undefined>;
	/** Optional frame-local receipt for a command the story leaves unanswered. */
	commandResponse?: DesktopResponse;
	/** The model the session is on (the session frame's stand-in). */
	selected?: { provider: string; model_id: string } | null;
	picker?: "model" | "effort" | "fast";
	/** A whole frame in place of `{selected_model: selected}`, for states such as an effort displacement. */
	frontend?: Record<string, unknown>;
	onClose?: () => void;
	renderPicker?: (context: PickerContext) => ReactNode;
	note?: PickerContext["note"];
	/** The session the picker addresses (the intent stories use several). */
	sessionId?: string;
};

/**
 * One frame: installs the transport, then renders the PRODUCTION `ModelPicker`.
 *
 * The `PickerContext` carries seven fields and the model picker reads three
 * (`sessionId`, `canonical`, `onClose`); the rest are the dispatcher's, so they
 * are filled here rather than pretended into meaningful values.
 */
const Frame: FC<FrameProps> = ({
	bridge: storyBridge,
	commandResponse,
	selected = CURRENT,
	picker = "model",
	frontend,
	onClose = noop,
	renderPicker,
	note = noop,
	sessionId = "sess",
}) => {
	installBridge(storyBridge, commandResponse);
	const isEffort = picker === "effort";
	const ctx: PickerContext = {
		action: isEffort ? EFFORT_ACTION : MODEL_ACTION,
		spec: isEffort ? EFFORT_SPEC : MODEL_SPEC,
		sessionId,
		canonical: {
			frontend: frontend ?? (selected ? { selected_model: selected } : null),
			// U1's half that lives in the picker: paint before the await, drop it
			// when the owner refuses. Recorded so a play can assert the order.
			paintPendingModel: (model: { provider: string; model_id: string }) => {
				painted.push(`${model.provider}/${model.model_id}`);
			},
			clearPendingModel: () => {
				cleared.push(painted.length);
			},
		} as unknown as CanonicalSessionHandle,
		commands: [MODEL_SPEC],
		onClose,
		note,
		dispatch: noop,
		rebind: noop,
	};
	if (picker === "fast")
		return <FastPicker {...ctx} action={{ ...MODEL_ACTION, data: {} }} />;
	if (renderPicker) return renderPicker(ctx);
	return isEffort ? <EffortPicker {...ctx} /> : <ModelPicker {...ctx} />;
};

/**
 * Seed the persisted Recents ring for one story frame and restore the ring it
 * replaced on unmount, so no later frame inherits the seeded entries.
 */
const SeededRecents: FC<{ recents: ModelRecent[]; children: ReactNode }> = ({
	recents,
	children,
}) => {
	const previous = useRef<ModelRecent[]>([]);
	useLayoutEffect(() => {
		previous.current = useUiPreferencesStore.getState().modelRecents;
		useUiPreferencesStore.setState({ modelRecents: recents });
		return () => {
			useUiPreferencesStore.setState({ modelRecents: previous.current });
		};
	}, [recents]);
	return <>{children}</>;
};

/**
 * The Recents ring the stories below seed: five rows that resolve in the
 * fixture catalogue, strongest first. `zai/glm-5.2` needs sign-in and
 * `retired/model` matches no row — neither may consume a Recents slot.
 */
const STORY_RECENTS: ModelRecent[] = [
	{ selector: "openai/gpt-5.4", count: 8, lastUsedAt: Date.now() - 60_000 },
	{
		selector: "anthropic/claude-sonnet-5",
		count: 5,
		lastUsedAt: Date.now() - 120_000,
	},
	{
		selector: "anthropic/claude-haiku-4-5",
		count: 3,
		lastUsedAt: Date.now() - 180_000,
	},
	{
		selector: "openrouter/anthropic/claude-haiku-4-5",
		count: 2,
		lastUsedAt: Date.now() - 240_000,
	},
	{ selector: "ollama/qwen3:8b", count: 1, lastUsedAt: Date.now() - 300_000 },
];

const STORY_RECENTS_WITH_INELIGIBLE: ModelRecent[] = [
	{ selector: "zai/glm-5.2", count: 9, lastUsedAt: Date.now() - 30_000 },
	{ selector: "retired/model", count: 7, lastUsedAt: Date.now() - 45_000 },
	...STORY_RECENTS,
];

/**
 * A bridge that answers the catalogue and refuses everything else.
 *
 * The LIVE half answers with `data` by default, and that default is the change
 * the picker made: it now starts the provider listing by itself on open, so a
 * bridge that HELD the live answer pending would leave every story below
 * photographing a listing that is still in flight with a refresh button whose
 * tooltip reads `Refreshing…`. A story that wants that state asks for it explicitly
 * (`RegistryOnlyOpus`, `RefreshPending`), which is also what keeps the two
 * frames of the opus pair a difference between listings rather than between
 * timings.
 */
const catalogueOnly =
	(data: DesktopModelCatalogue, onLive?: () => Promise<DesktopResponse>) =>
	(request: BridgeRequest): Promise<DesktopResponse | undefined> => {
		if (request.op === "sessions.command") return Promise.resolve(undefined);
		if (request.op !== "models.catalogue") {
			return Promise.resolve(refuse(400, `unexpected ${request.op}`));
		}
		if (request.live) return onLive ? onLive() : Promise.resolve(ok(data));
		return Promise.resolve(ok(data));
	};

/**
 * A live answer that settles ONCE and is then held pending.
 *
 * The picker's own listing now runs on mount, so a story whose subject is a
 * MANUAL refresh in flight has to let that first read finish: the automatic
 * call answers, the one the button started never does. Without this the two are
 * the same frame and the story photographs the automatic listing under a
 * caption about the button.
 */
/**
 * A live answer that settles ONCE and then FAILS.
 *
 * This is the state code review round 2's R2-1 was about, and the reason the note
 * has two sentences rather than one: on a SAME-KEY refetch failure react-query
 * KEEPS the previous `data`, so the picker draws the provider listing that
 * answered a moment ago under a sentence about a FAILED read. Claiming those rows
 * are "the shipped models" would be false in a way the user can check by looking
 * at the selectors they came to search - so the sentence follows the document
 * (`providerListingNotice(drawnFromRegistry)`), and this story is where the live
 * half of that pair is visible instead of only unit-tested.
 */
const liveThenRefuse = (data: DesktopModelCatalogue) => {
	let calls = 0;
	return () =>
		++calls === 1
			? Promise.resolve(ok(data))
			: Promise.resolve(refuse(500, "Provider listing is unavailable."));
};

const liveOnce = (data: DesktopModelCatalogue) => {
	let calls = 0;
	return () =>
		++calls === 1 ? Promise.resolve(ok(data)) : pending<DesktopResponse>();
};

/** Type into the search box the way a user does (the input holds focus). */
const typeQuery = async (text: string) => {
	await screen.findAllByRole("option");
	const input = screen.getByRole("combobox");
	await userEvent.click(input);
	await userEvent.keyboard(text);
};

/**
 * A wait long enough to survive the machine these two stories are captured on.
 *
 * The default is one second, which is a correct budget for a play a developer
 * runs on an idle laptop and is NOT one for `scripts/capture-evidence.mjs`,
 * which drives this file over CDP on a host running a fleet: the opus pair's
 * first capture died on its second theme with `Unable to find role="option"`
 * because the story had not finished preparing inside a second. The frames are
 * the evidence, so a wait that only fits an idle machine is a flake in the
 * evidence rather than a finding about the picker. The assertions themselves are
 * unchanged - only how long they are willing to wait for the state they claim.
 */
const SLOW = { timeout: 30_000 };

/** `typeQuery` with that budget, for the two frames whose waits are the point. */
const typeQuerySlowly = async (text: string) => {
	const input = await screen.findByRole("combobox", undefined, SLOW);
	await userEvent.click(input);
	await userEvent.keyboard(text);
};

/**
 * Wait for the catalogue to paint before touching the list.
 *
 * A `play` starts as soon as the story mounts, and the picker's rows arrive one
 * react-query tick later — so a `getByRole("option")` at that instant throws and
 * the whole play aborts, leaving a frame that silently photographs the untouched
 * resting state. That is how the first `hovered` capture came back
 * byte-identical to `populated`: not because the highlight is invisible (it is,
 * but that is a separate fact) but because no hover had happened at all. Every
 * play below therefore WAITS for the row it is about, and asserts the state it
 * claims to photograph — a play that silently does nothing produces a frame that
 * looks like evidence and is not.
 */
const rowFor = (name: RegExp) => screen.findByRole("option", { name });

/**
 * The catalogue reads this frame has seen, and how many of them asked the
 * PROVIDERS (`live: true`).
 *
 * The pair is the reading a frame about the automatic listing has to be able to
 * state: `live` above zero with no click anywhere in the play is what "it lists
 * the providers without being asked" means as a number, and `total` is how many
 * reads paid for it.
 */
const catalogueCalls = (): { total: number; live: number } => {
	const page = window as unknown as {
		__pickerCatalogueCalls?: { total: number; live: number };
	};
	return page.__pickerCatalogueCalls ?? { total: 0, live: 0 };
};

/** The option the list currently marks active, or null when none does. */
const activeLabel = (): string | null => {
	const active = [...document.querySelectorAll('[role="option"]')].find(
		(option) => option.getAttribute("aria-selected") === "true",
	);
	return active ? (active.textContent ?? "").trim().slice(0, 30) : null;
};

/**
 * Put the pointer on a row WITHOUT picking it.
 *
 * The pointer and the keyboard own different things now (design D2): hovering
 * marks the row for the pointer and does NOT move the selection, so this waits
 * for `data-hovered` rather than for `aria-selected` — and then asserts the
 * selection did NOT move, which is the property that separates the two states.
 * `userEvent.hover` moves the virtual pointer and dispatches
 * `pointerover`/`mouseover`/`mouseenter`, which is what the row listens on.
 */
const hoverRow = async (name: RegExp) => {
	const option = await rowFor(name);
	const before = activeLabel();
	await userEvent.hover(option);
	await waitFor(() => expect(option.getAttribute("data-hovered")).toBe("true"));
	expect(activeLabel()).toBe(before);
};

/**
 * Move the active row with the ARROW KEYS, the other way into the same state.
 *
 * `fireEvent.keyDown` rather than `userEvent.keyboard`: the handler is the
 * component's own `onKeyDown`, and driving it directly is deterministic.
 *
 * Two reasons the naive loop lied about which row was selected:
 * 1. `PickerHost` places the initial active row on the in-force model, whose DOM
 *    index is NOT fixed at 0 — Recents promotion or provider grouping can put
 *    rows above it — so measure the live `aria-selected="true"` index after the
 *    catalogue-settle beat.
 * 2. `onKeyDown` computes `active + 1` from the rendered `active` closure: N
 *    synchronous `fireEvent.keyDown` calls share one uncommitted render and all
 *    write the SAME next index (N presses collapse to 1 step). Await each press
 *    landing before sending the next so N ArrowDowns really move N rows.
 * The two `aria-selected` beats around the final sleep still prove the landing
 * survives a later re-render (`placeActive` holds a steered row by value).
 */
const arrowTo = async (index: number) => {
	await screen.findAllByRole("option");
	const input = screen.getByRole("combobox");
	await sleep(600); // let the catalogue-arrival pass of that effect settle
	const rendered = [...document.querySelectorAll('[role="option"]')];
	const initialIdx = rendered.findIndex(
		(option) => option.getAttribute("aria-selected") === "true",
	);
	if (initialIdx < 0) {
		throw new Error("arrowTo found no initially selected option");
	}
	if (initialIdx + index >= rendered.length) {
		throw new Error(
			`arrowTo(${index}) from initial index ${initialIdx} exceeds ${rendered.length} options`,
		);
	}
	for (let step = 0; step < index; step += 1) {
		fireEvent.keyDown(input, { key: "ArrowDown" });
		const stepTarget = initialIdx + step + 1;
		await waitFor(() =>
			expect(
				[...document.querySelectorAll('[role="option"]')][
					stepTarget
				]?.getAttribute("aria-selected"),
			).toBe("true"),
		);
	}
	const selected = () =>
		[...document.querySelectorAll('[role="option"]')][
			initialIdx + index
		]?.getAttribute("aria-selected");
	await waitFor(() => expect(selected()).toBe("true"));
	await sleep(600);
	await waitFor(() => expect(selected()).toBe("true"));
};

/** Pick a row: the row's handler is on `mousedown`, not `click`. */
const pickRow = async (name: RegExp) => {
	const option = await rowFor(name);
	await userEvent.hover(option);
	await userEvent.click(option);
};

// The anchored composer stories share these transport fixtures, but are kept in
// their own module so the existing fast Node story checks need not bundle MessageInput.
export const pickerStoryFixture = {
	Frame,
	MODEL_SPEC,
	EFFORT_SPEC,
	installBridge,
	receipt,
	CURRENT,
	CATALOGUE,
	row,
	catalogue,
	catalogueOnly,
	ok,
};

const meta: Meta<typeof ModelPicker> = {
	excludeStories: ["pickerStoryFixture"],
	title: "chat-model-picker",
	component: ModelPicker,
	parameters: { layout: "centered" },
};
export default meta;
type Story = StoryObj<typeof ModelPicker>;

/* ------------------------------------------------------------- states */

/**
 * First paint. The catalogue has not come back, so `loading` is true and the
 * list is a centred spinner — while the search input is already focused and
 * accepts keystrokes that filter nothing yet.
 */
export const Loading: Story = {
	render: () => <Frame bridge={() => pending()} />,
};

/**
 * The resting frame. The in-force model carries the accent check, and — because
 * an empty query starts the active row there so Enter alone is a no-op — it is
 * ALSO the selected row.
 */
export const Populated: Story = {
	render: () => <Frame bridge={catalogueOnly(catalogue())} />,
};

/**
 * Populated with a seeded Recents ring: the five most-used models lead the
 * compact list as one screen-reader-named Recents group, marked by a single
 * History cue in the leading mark slot of the first non-current recent row and
 * one zero-height inset hairline after the last recent. There are no sticky
 * provider headings: every All-view row carries its provider in the trailing
 * route track, using the human brand name.
 */
export const RecentsPopulated: Story = {
	render: () => (
		<SeededRecents recents={STORY_RECENTS}>
			<Frame bridge={catalogueOnly(catalogue())} />
		</SeededRecents>
	),
	play: async () => {
		await screen.findAllByRole("option");
		expect(document.querySelector("[data-picker-group-name]")).toBeNull();
		const group = document.querySelector(
			'[role="listbox"] [role="group"]',
		) as HTMLElement | null;
		expect(group?.getAttribute("aria-label")).toBe("Recents");
		const promoted = [...(group?.querySelectorAll('[role="option"]') ?? [])];
		expect(promoted.length).toBe(5);
		expect(promoted[0]?.textContent).toContain("GPT-5.4");
		expect(promoted[0]?.textContent).toContain("OpenAI");
		expect(promoted[0]?.textContent).not.toContain("openai · ");
		expect(
			document.querySelectorAll("[data-picker-recents-group]").length,
		).toBe(1);
		expect(document.querySelectorAll("[data-picker-recents-cue]").length).toBe(
			1,
		);
		expect(
			document.querySelectorAll("[data-picker-recents-divider]").length,
		).toBe(1);
	},
};

/**
 * The ineligible-edge frame: a needs-sign-in row and a retired selector rank
 * FIRST in the ring, yet neither consumes a Recents slot — five eligible rows
 * still fill the group, and the needs-sign-in row stays out of it (the
 * resting usable-only view hides it; Show all reveals it with its `Needs
 * sign-in` caveat in the compact row).
 */
export const RecentsSkipsIneligible: Story = {
	render: () => (
		<SeededRecents recents={STORY_RECENTS_WITH_INELIGIBLE}>
			<Frame bridge={catalogueOnly(catalogue())} />
		</SeededRecents>
	),
	play: async () => {
		await screen.findAllByRole("option");
		const group = document.querySelector('[role="listbox"] [role="group"]');
		expect(group?.getAttribute("aria-label")).toBe("Recents");
		expect(group?.querySelectorAll('[role="option"]').length).toBe(5);
		const recentsText = group?.textContent ?? "";
		expect(recentsText).not.toContain("GLM-5.2");
		expect(recentsText).not.toContain("retired/model");
	},
};

/**
 * The pointer resting on a row that is NOT the current one.
 *
 * The pair with `KeyboardHighlight` is the measurement, and after D2 the two
 * frames are DIFFERENT states: this one marks the pointer's row with the
 * accent-wash tint PLUS a 1px `outline-control` edge and leaves the selection
 * where it was, where the keyboard's frame moves the selection and paints it
 * with the `sunken` ground. The edge is not decoration: `accent-wash`
 * collapses onto `elevated` in obsidian (ΔE00 0.77), so the tint alone was no
 * mark at all where it does not clear the field floor: over every palette
 * `accent-wash` on `elevated` runs from ΔE00 0.77 (obsidian) to 24.73
 * (cyberpunk), and sits under ΔE00 4 in thirteen of the fifty-nine (design
 * D12). The play asserts the separation AND what UX U1 asks for in the same
 * frame: with the pointer on a row that is NOT the keyboard's, the footer
 * still names the row Enter would pick.
 */
export const Hovered: Story = {
	render: () => <Frame bridge={catalogueOnly(catalogue())} />,
	play: async () => {
		await hoverRow(MATCH_GPT_5_4);
		// The pointer's row is not the pick target; the detail line previews the
		// hovered row's facts and reverts to the keyboard target on leave.
		const detail = () =>
			document.querySelector("[data-picker-model-detail]")?.textContent ?? "";
		await waitFor(() => expect(detail()).toMatch(MATCH_DETAIL_CONTEXT_GPT54));
		expect(
			document
				.querySelector('[role="option"][data-hovered="true"]')
				?.getAttribute("aria-selected"),
		).toBe("false");
		expect(
			document
				.querySelector('[role="option"][aria-selected="true"]')
				?.getAttribute("data-option-value"),
		).toBe(CURRENT_SELECTOR);
		const option = await rowFor(MATCH_GPT_5_4);
		await userEvent.unhover(option);
		fireEvent.mouseLeave(screen.getByRole("listbox"));
		await waitFor(() => expect(detail()).toMatch(MATCH_DETAIL_CONTEXT_OPUS));
	},
};

/** The same state by arrow key: no pointer involved at all. */
export const KeyboardHighlight: Story = {
	render: () => <Frame bridge={catalogueOnly(catalogue())} />,
	play: async () => {
		await arrowTo(4);
	},
};

/**
 * A connected row has been picked and the command is in flight. The row is
 * still only elevated, and the footer's left slot is the single place that says
 * anything is happening.
 */
const UnconfirmedModelFrame: FC<{
	disconnected?: boolean;
	readFails?: boolean;
	committed?: boolean;
	readPending?: boolean;
	cold?: boolean;
	/**
	 * How many answers are busy BEFORE the owner accepts. Omitted means every
	 * attempt is busy (the exhausted repeat); a number is the arm where the busy
	 * clears on its own, which is the whole reason the press is repeated.
	 */
	busyTimes?: number;
	/**
	 * The model the read-only snapshot (`sessions.get`) reports, when it must not be
	 * the authority the story's frames carry. The two are one variable in reality
	 * only while the frame is alive: a LOST frame plus a fresh read is the arm where
	 * the reconciliation can confirm a switch the push never did, so a story about
	 * that arm has to be able to disagree with `selected` here.
	 */
	readModel?: { provider: string; model_id: string };
}> = ({
	disconnected = false,
	readFails = false,
	committed = true,
	readPending = false,
	cold = false,
	busyTimes,
	readModel,
}) => {
	const authoritative = useRef(CURRENT);
	const [selected, setSelected] = useState(CURRENT);
	const [notes, setNotes] = useState<{ id: string; text: string }[]>([]);
	const [open, setOpen] = useState(true);
	const mutations = useRef(0);
	/*
	 * EVERY dispatch's request id, in order. A repeat must mint a NEW one: this
	 * route's receipt is claimed without `retry_safe`, so a reused id is the
	 * journal's "outcome is indeterminate" 409 rather than a second attempt.
	 */
	const requestIds = useRef<string[]>([]);
	const [reads, setReads] = useState(0);
	const [preferencesWrites, setPreferencesWrites] = useState(0);
	const note = useCallback(
		(text: string) =>
			setNotes((previous) => [...previous, { id: crypto.randomUUID(), text }]),
		[],
	);
	const backend = useCallback(
		async (request: BridgeRequest): Promise<DesktopResponse | undefined> => {
			if (request.op === "models.catalogue")
				return catalogueOnly(catalogue())(request);
			if (request.op === "settings.edit") {
				setPreferencesWrites((value) => value + 1);
				return ok({});
			}
			if (request.op === "sessions.command") {
				mutations.current += 1;
				if (request.requestId) requestIds.current.push(request.requestId);
				const value = request.args ?? "";
				const slash = value.indexOf("/");
				const model = {
					provider: value.slice(0, slash),
					model_id: value.slice(slash + 1),
				};
				const from = `${authoritative.current.provider}/${authoritative.current.model_id}`;
				/*
				 * `busyTimes` is the owner's patience running out on its own: the first
				 * N answers are busy and nothing has landed, the next one is accepted
				 * with a receipt. It is a DIFFERENT arm from `committed`, where the
				 * authority moves even though the receipt never arrives.
				 */
				const accepts =
					busyTimes !== undefined && mutations.current > busyTimes;
				if (accepts) {
					authoritative.current = model;
					setSelected(model);
					return ok({ command: "model", result: receipt(from, value) });
				}
				if (!disconnected && committed) {
					authoritative.current = model;
					setSelected(model);
				}
				// The authority changes BEFORE the missing receipt. This is not a
				// static failed-response screenshot standing in for reconciliation.
				return {
					status: 503,
					body: {
						detail: {
							code: disconnected ? "runtime_unreachable" : "runtime_busy",
							text: "Session owner is unavailable. Reconnect and reconcile before retrying.",
							retryable: !disconnected,
							retry_after_ms: 2000,
						},
					},
				};
			}
			if (request.op === "sessions.get") {
				setReads((value) => value + 1);
				if (readPending) return new Promise<DesktopResponse>(() => {});
				if (readFails) return refuse(503, "Synthetic snapshot unavailable");
				return ok({
					payload: {
						cold,
						frontend: {
							snapshot: {
								selected_model: readModel ?? authoritative.current,
								effective_model: readModel ?? authoritative.current,
							},
						},
					},
				});
			}
			return undefined;
		},
		[
			disconnected,
			readFails,
			committed,
			readPending,
			cold,
			busyTimes,
			readModel,
		],
	);
	return (
		<>
			{open && (
				<Frame
					bridge={backend}
					selected={selected}
					note={note}
					onClose={() => setOpen(false)}
				/>
			)}
			<section
				className="fixed bottom-4 left-4 z-[60] max-w-xl rounded border border-control bg-surface p-3 text-ink"
				data-testid="model-outcome-fixture"
			>
				<output data-testid="authoritative-model">{`${selected.provider}/${selected.model_id}`}</output>
				<div data-testid="model-operation-counts">{`mutations=${mutations.current}; snapshot reads=${reads}`}</div>
				<div data-testid="model-request-ids">
					{requestIds.current.join(",")}
				</div>
				<div data-testid="model-preferences-count">{`preferences writes=${preferencesWrites}`}</div>
				{notes.map((note) => (
					<p key={note.id} data-testid="model-command-note">
						{note.text}
					</p>
				))}
			</section>
		</>
	);
};

/**
 * The switch landed; the ACK was lost. The owner's own frame confirms it, so the
 * press stops repeating and reports no doubt (design round 1, D3).
 *
 * WHY THIS REPLACED `AckTimeoutIndeterminate`: once the picker stops repeating as
 * soon as a frame names the requested model, the commit-then-busy arm can no
 * longer reach the indeterminate register — the frame IS the confirmation, and
 * the extra attempts would only keep a dialog reading `Switching the model…` over
 * a session already on it. The indeterminate register still has a story: the arm
 * where nothing landed, `AckTimeoutNotApplied` below.
 */
export const AckTimeoutConfirmedByFrame: Story = {
	render: () => <UnconfirmedModelFrame />,
	play: async () => {
		await pickRow(MATCH_ANTHROPIC_CLAUDE_HAIKU_4_5);
		/*
		 * ONE dispatch and NO snapshot read: the repeat stops at its second
		 * opportunity (a fresh id is never minted), and the press never falls back
		 * to the read-only reconciliation because it was never unconfirmed.
		 */
		await waitFor(
			() =>
				expect(screen.getByTestId("model-operation-counts").textContent).toBe(
					"mutations=1; snapshot reads=0",
				),
			SLOW,
		);
		expect(screen.getByTestId("authoritative-model").textContent).toBe(
			`${PICKED.provider}/${PICKED.model_id}`,
		);
		expect(screen.queryByTestId("model-command-note")).toBeNull();
		expect(
			document.querySelector("[data-picker-model-detail]")?.textContent,
		).not.toContain("The request could not be confirmed.");
		expect(
			document.querySelector("[data-picker-model-detail]")?.textContent,
		).not.toMatch(MATCH_NOT_CHANGED_DID_NOT_RUN_RECONNECT);
	},
};

/**
 * The switch never landed, and every attempt met a busy owner.
 *
 * The repeat is bounded (`BUSY_RESENDS`, three more attempts, waits of
 * `min(max(0, retry_after_ms ?? 2000), 5000)` — six seconds with the backend's
 * 2 s hint), and what is left is the honest register rather than "did not run":
 * the switch may have applied on any attempt whose ACK was lost.
 */
export const AckTimeoutNotApplied: Story = {
	render: () => <UnconfirmedModelFrame committed={false} />,
	play: async () => {
		await pickRow(MATCH_ANTHROPIC_CLAUDE_HAIKU_4_5);
		await waitFor(
			() =>
				expect(screen.getByTestId("model-operation-counts").textContent).toBe(
					"mutations=4; snapshot reads=1",
				),
			SLOW,
		);
		expect(screen.getByTestId("authoritative-model").textContent).toBe(
			CURRENT_SELECTOR,
		);
		expect(screen.getByTestId("model-command-note").textContent).toBe(
			"The request could not be confirmed.",
		);
	},
};

/**
 * The busy owner clears on its own: the second attempt is accepted.
 *
 * This is the win the repeat exists for, and the two facts a capture alone cannot
 * show are asserted here: the second attempt carries a DIFFERENT request id (a
 * reused one would be the receipt journal's indeterminate 409, not a retry), and
 * the user is never told the switch could not be confirmed.
 */
export const BusyThenConfirmed: Story = {
	render: () => <UnconfirmedModelFrame committed={false} busyTimes={1} />,
	play: async () => {
		await pickRow(MATCH_ANTHROPIC_CLAUDE_HAIKU_4_5);
		await waitFor(
			() =>
				expect(screen.getByTestId("model-operation-counts").textContent).toBe(
					"mutations=2; snapshot reads=0",
				),
			SLOW,
		);
		const ids = (screen.getByTestId("model-request-ids").textContent ?? "")
			.split(",")
			.filter(Boolean);
		expect(ids.length).toBe(2);
		expect(new Set(ids).size).toBe(2);
		expect(screen.getByTestId("authoritative-model").textContent).toBe(
			`${PICKED.provider}/${PICKED.model_id}`,
		);
		expect(screen.queryByTestId("model-command-note")).toBeNull();
		expect(
			document.querySelector("[data-picker-model-detail]")?.textContent,
		).not.toContain("The request could not be confirmed.");
	},
};

export const DisconnectedOwnerUnconfirmed: Story = {
	render: () => <UnconfirmedModelFrame disconnected readFails />,
	play: async () => {
		await pickRow(MATCH_ANTHROPIC_CLAUDE_HAIKU_4_5);
		await waitFor(() =>
			expect(screen.getByTestId("model-operation-counts").textContent).toBe(
				"mutations=1; snapshot reads=1",
			),
		);
		expect(screen.getByTestId("authoritative-model").textContent).toBe(
			CURRENT_SELECTOR,
		);
		expect(screen.getByTestId("model-command-note").textContent).toContain(
			"Reconnect and reconcile",
		);
		expect(screen.getByTestId("model-command-note").textContent).not.toMatch(
			MATCH_NOT_CHANGED_DID_NOT_RUN,
		);
		expect(
			document.querySelectorAll('[role="option"][aria-disabled="true"]').length,
		).toBeGreaterThan(0);
		expect(
			document.querySelector("[data-picker-model-detail]")?.textContent,
		).toContain("The request could not be confirmed.");
		expect(
			document.querySelector("[data-picker-model-detail]")?.textContent,
		).not.toContain("Enter picks");
	},
};

const assertDefaultStaysLocked = async () => {
	await pickRow(MATCH_ANTHROPIC_CLAUDE_HAIKU_4_5);
	await waitFor(
		() =>
			expect(screen.getByTestId("model-operation-counts").textContent).toBe(
				"mutations=4; snapshot reads=1",
			),
		SLOW,
	);
	const checkbox = screen.getByRole("switch", { name: MODEL_DEFAULT_LABEL });
	await waitFor(() => expect(checkbox.hasAttribute("disabled")).toBe(true));
	await userEvent.click(checkbox);
	expect(screen.getByTestId("model-preferences-count").textContent).toBe(
		"preferences writes=0",
	);
	expect(checkbox.getAttribute("data-state")).toBe("unchecked");
};

/*
 * `committed={false}` on all four: the lock these stories are about is the one a
 * genuinely unconfirmed switch leaves behind. A switch whose frame names it is
 * confirmed by that frame now (see `AckTimeoutConfirmedByFrame`), so the lock arm
 * has to be the one where nothing landed — otherwise the story would be asserting
 * a state the picker no longer reaches.
 */

/** Direct neighbors of the unconfirmed switch: none can save stale defaults. */
export const UnconfirmedDefaultPending: Story = {
	render: () => <UnconfirmedModelFrame readPending committed={false} />,
	play: assertDefaultStaysLocked,
};
export const UnconfirmedDefaultFailed: Story = {
	render: () => <UnconfirmedModelFrame readFails committed={false} />,
	play: assertDefaultStaysLocked,
};
export const UnconfirmedDefaultCold: Story = {
	render: () => <UnconfirmedModelFrame cold committed={false} />,
	play: assertDefaultStaysLocked,
};
export const UnconfirmedDefaultResolved: Story = {
	/*
	 * The push never came (no frame names the pick) but the READ does: this is the
	 * reconciliation arm, so the snapshot is the only thing that may confirm it.
	 */
	render: () => <UnconfirmedModelFrame committed={false} readModel={PICKED} />,
	play: async () => {
		await pickRow(MATCH_ANTHROPIC_CLAUDE_HAIKU_4_5);
		await waitFor(
			() =>
				expect(screen.getByTestId("model-operation-counts").textContent).toBe(
					"mutations=4; snapshot reads=1",
				),
			SLOW,
		);
		const checkbox = screen.getByRole("switch", {
			name: MODEL_DEFAULT_LABEL,
		});
		await waitFor(() => expect(checkbox.hasAttribute("disabled")).toBe(false));
		await userEvent.click(checkbox);
		await waitFor(() =>
			expect(screen.getByTestId("model-preferences-count").textContent).toBe(
				"preferences writes=2",
			),
		);
	},
};

export const ModelResolutionRefused: Story = {
	render: () => (
		<Frame
			bridge={(request) =>
				request.op === "models.catalogue"
					? catalogueOnly(catalogue())(request)
					: request.op === "sessions.command"
						? Promise.resolve(
								ok({
									result: {
										kind: "notice",
										style: "error",
										text: "cannot switch model: Timed out",
										data: {},
									},
								}),
							)
						: Promise.resolve(undefined)
			}
		/>
	),
	play: async () => {
		painted.length = 0;
		cleared.length = 0;
		await pickRow(MATCH_ANTHROPIC_CLAUDE_HAIKU_4_5);
		await waitFor(() =>
			expect(
				screen.getByText("cannot switch model: Timed out", { exact: true }),
			).toBeTruthy(),
		);
		expect(cleared.length).toBe(1);
	},
};

export const Busy: Story = {
	render: () => (
		<Frame
			bridge={(request) =>
				request.op === "models.catalogue"
					? catalogueOnly(catalogue())(request)
					: pending()
			}
		/>
	),
	play: async () => {
		painted.length = 0;
		cleared.length = 0;
		await pickRow(MATCH_ANTHROPIC_CLAUDE_HAIKU_4_5);
		// The picked row is MARKED, and the mark is in the meta slot the machine
		// detail used to occupy, so the row cannot change height while the answer
		// is pending.
		await waitFor(() =>
			expect(
				document.querySelector('[role="option"][data-picked="true"]')
					?.textContent,
			).toContain("Claude Haiku 4.5"),
		);
		// The footer names the change, in the user's terms: "the backend" is the
		// implementation's noun for the session the pick changes (D14).
		await waitFor(() =>
			expect(
				screen.getByText("Switching the model…", { exact: true }),
			).toBeTruthy(),
		);
		// Scope the Close lookup to the active quick picker containing the busy
		// hint rather than the whole document.
		const busyHint = screen.getByText("Switching the model…", { exact: true });
		const dialog = busyHint.closest<HTMLElement>("[data-quick-picker]");
		if (!dialog) throw new Error("Picker dialog was not rendered");
		await waitFor(() =>
			expect(
				within(dialog).getByRole("button", { name: "Close" }),
			).toBeTruthy(),
		);
		// U1's ordering: the paint is already on the band's side of the wire
		// while the command that will confirm it is still in flight.
		expect(painted).toEqual(["openrouter/anthropic/claude-haiku-4-5"]);
		expect(cleared).toEqual([]);
	},
};

/**
 * The command answered. The strip quotes the owner verbatim, the footer's right
 * button becomes `Done`, and the in-force indicator has moved to the picked row.
 */
export const SetCurrentAsDefault: Story = {
	render: () => (
		<Frame
			bridge={(request) =>
				request.op === "models.catalogue"
					? catalogueOnly(catalogue())(request)
					: Promise.resolve(ok({ key: request.key, value: request.value }))
			}
		/>
	),
	play: async () => {
		const page = window as unknown as {
			__pickerSettingsWrites?: { key: string; value: unknown }[];
		};
		page.__pickerSettingsWrites = [];
		// The deleted "Set current model as default" button is gone: the ONE
		// canonical default control is the fixed-label persist checkbox.
		expect(
			screen.queryByRole("button", { name: DEFAULT_MODEL_LABEL }),
		).toBeNull();
		await userEvent.click(
			await screen.findByRole("switch", { name: MODEL_DEFAULT_LABEL }),
		);
		await waitFor(() =>
			expect(page.__pickerSettingsWrites).toEqual([
				{ key: "hosting", value: CURRENT.provider },
				{ key: "model_name", value: CURRENT.model_id },
			]),
		);
		// The fixed label cannot name the saved model, so the receipt is stated in
		// the result strip instead — ticked, inside the height-locked envelope.
		await waitFor(() =>
			expect(
				document.querySelector('[role="dialog"] output')?.textContent ?? "",
			).toContain("Default for new sessions: Claude Opus 5"),
		);
		expect(
			screen
				.getByRole("switch", { name: MODEL_DEFAULT_LABEL })
				.getAttribute("data-state"),
		).toBe("checked");
	},
};

/**
 * Max chosen, a fallback serving at High (operator report, 2026-10-21). The
 * live frame's effective spec reads `high`, but the dialog changes the
 * conversation's CHOICE, so `max` is the row marked current. Ticking `high`
 * here would offer a "change" to the level that is already merely a fallback's.
 */
/** A tiny owner fixture: command acceptance updates the next frontend read. */
const DisplacedChoiceFrame: FC = () => {
	const [chosen, setChosen] = useState("max");
	const [generation, setGeneration] = useState(0);
	const [open, setOpen] = useState(true);
	return (
		<div className="flex flex-col gap-3 p-4">
			<p data-testid="effort-choice-readback">
				Selected: {effortChoiceLabel(chosen)}; in force: High
			</p>
			<button
				type="button"
				onClick={() => {
					setGeneration((n) => n + 1);
					setOpen(true);
				}}
			>
				Reopen effort picker
			</button>
			{open && (
				<Frame
					key={generation}
					onClose={() => setOpen(false)}
					picker="effort"
					frontend={{
						selected_model: {
							provider: "acme",
							model_id: "flash-1",
							reasoning_effort: chosen,
						},
						effective_model: {
							provider: "anthropic",
							model_id: "claude-sonnet-5-5",
							reasoning_effort: "high",
						},
						effort_displacement:
							chosen === "max"
								? {
										chosen: "max",
										effective: "high",
										selected: "acme/flash-1",
										serving: "anthropic/claude-sonnet-5-5",
										note: "Effort: high on anthropic/claude-sonnet-5-5; max resumes on acme/flash-1.",
									}
								: {},
					}}
					bridge={(request) => {
						if (request.op === "commands.entities")
							return Promise.resolve(
								ok({
									entities: ["low", "medium", "high", "max"].map((value) => ({
										value,
										name: value,
									})),
									current: chosen,
								}),
							);
						if (request.op === "sessions.command") {
							// Match the server's SlashOutcome envelope. Updating the owner
							// frame makes a reopen verify read-back, not just the picker's
							// transient acceptedRung latch (UX round 1, U1).
							const accepted = String(request.args);
							setChosen(accepted);
							return Promise.resolve(
								ok({
									result: {
										kind: "notice",
										text: `Effort set to ${accepted}`,
										style: "info",
										data: {},
									},
								}),
							);
						}
						return Promise.resolve(undefined);
					}}
				/>
			)}
		</div>
	);
};
const effortChoiceLabel = (value: string) =>
	value === "max" ? "Max" : value === "high" ? "High" : value;

export const EffortDisplacedMarksChoice: Story = {
	render: () => <DisplacedChoiceFrame />,
	play: async () => {
		const max = await screen.findByRole("option", { name: MATCH_MAX });
		await waitFor(() => expect(max.getAttribute("data-current")).toBe("true"));
		const high = await screen.findByRole("option", { name: MATCH_HIGH });
		expect(high.getAttribute("data-current")).toBeNull();
	},
};

/** Acceptance then remount: a fresh picker reads High back from the owner. */
export const EffortDisplacedChangeAndReadBack: Story = {
	render: () => <DisplacedChoiceFrame />,
	play: async () => {
		await waitFor(async () =>
			expect(
				(await screen.findByRole("option", { name: MATCH_MAX })).getAttribute(
					"data-current",
				),
			).toBe("true"),
		);
		await userEvent.click(
			await screen.findByRole("option", { name: MATCH_HIGH }),
		);
		await waitFor(() =>
			expect(screen.getByTestId("effort-choice-readback").textContent).toBe(
				"Selected: High; in force: High",
			),
		);
		const effortDialog = screen.getByRole("dialog", {
			name: /Reasoning effort/,
		});
		const closeButton = effortDialog.querySelector<HTMLElement>(
			"[data-picker-close]",
		);
		if (!closeButton) throw new Error("missing effort dialog close button");
		await userEvent.click(closeButton);
		await userEvent.click(
			screen.getByRole("button", { name: "Reopen effort picker" }),
		);
		await waitFor(async () =>
			expect(
				(await screen.findByRole("option", { name: MATCH_HIGH })).getAttribute(
					"data-current",
				),
			).toBe("true"),
		);
		expect(
			(await screen.findByRole("option", { name: MATCH_MAX })).getAttribute(
				"data-current",
			),
		).toBeNull();
	},
};

/** Accepted session effort may be saved as the machine default by explicit opt-in. */
export const EffortSetAsDefault: Story = {
	render: () => (
		<HeldForPlay>
			<Frame
				picker="effort"
				commandResponse={ok({
					result: {
						kind: "notice",
						text: "Effort set",
						style: "info",
						data: {},
					},
				})}
				bridge={(request) => {
					if (request.op === "commands.entities")
						return Promise.resolve(
							ok({
								entities: [
									{ value: "low", name: "low" },
									{ value: "medium", name: "medium" },
									{ value: "high", name: "high" },
								],
								current: "medium",
							}),
						);
					if (request.op === "settings.edit")
						return Promise.resolve(
							ok({ key: request.key, value: request.value }),
						);
					if (request.op === "sessions.command")
						return sleep(100).then(() => undefined);
					return Promise.resolve(ok({}));
				}}
			/>
		</HeldForPlay>
	),
	play: async () => {
		const page = window as unknown as {
			__pickerSettingsWrites?: { key: string; value: unknown }[];
		};
		page.__pickerSettingsWrites = [];
		await userEvent.click(
			await screen.findByRole("checkbox", { name: EFFORT_DEFAULT_LABEL }),
		);
		const pendingCommand = await screen.findByRole("option", { name: "High" });
		await userEvent.click(pendingCommand);
		await waitFor(() =>
			expect(screen.getByText("Switching the effort…")).toBeTruthy(),
		);
		/*
		 * The tick saves the rung in force (Medium) the moment it is made, and the
		 * pick then saves the rung it lands on: two writes, the pick's last, so
		 * config.yml ends on High.
		 */
		await waitFor(() =>
			expect(page.__pickerSettingsWrites).toEqual([
				{ key: "model_effort", value: "medium" },
				{ key: "model_effort", value: "high" },
			]),
		);
		// The ticked label states the saved default; the strip does not repeat it.
		await waitFor(() =>
			expect(screen.getByText(EFFORT_DEFAULT_SUCCESS)).toBeTruthy(),
		);
		await waitFor(() =>
			expect(
				screen.getByText(
					(_, element) =>
						element?.tagName === "P" &&
						element.textContent?.replace(/\s+/g, " ").trim() === "Effort set",
				),
			).toBeTruthy(),
		);
		// The frame is the settled state: ticked, the saved label, one strip line.
		delete document.documentElement.dataset.capturePending;
	},
};

/**
 * A refused pick does not save the rung it asked for. The tick before it has
 * already saved the rung in force, so the strip says the default STAYS that
 * rung rather than that nothing was saved, which config.yml would contradict.
 * The rung in force is Medium: the shared bridge answers the cached entity read
 * (`current: "medium"`), and the frame's model names no rung of its own.
 */
export const EffortRefusedDoesNotSaveDefault: Story = {
	render: () => (
		<HeldForPlay>
			<Frame
				picker="effort"
				commandResponse={ok({
					result: {
						kind: "notice",
						text: "Refused",
						style: "warning",
						data: {},
					},
				})}
				bridge={(request) => {
					if (request.op === "commands.entities")
						return Promise.resolve(
							ok({
								entities: [{ value: "low" }, { value: "high" }],
								current: "low",
							}),
						);
					if (request.op === "settings.edit")
						return Promise.resolve(
							ok({ key: request.key, value: request.value }),
						);
					return Promise.resolve(undefined);
				}}
			/>
		</HeldForPlay>
	),
	play: async () => {
		const page = window as unknown as {
			__pickerSettingsWrites?: { key: string; value: unknown }[];
		};
		page.__pickerSettingsWrites = [];
		await userEvent.click(
			await screen.findByRole("checkbox", { name: EFFORT_DEFAULT_LABEL }),
		);
		// The tick's own save lands before the pick: the dialog is busy until it does.
		await waitFor(() =>
			expect(page.__pickerSettingsWrites).toEqual([
				{ key: "model_effort", value: "low" },
			]),
		);
		await waitFor(() =>
			expect(
				screen
					.getByRole("checkbox", { name: EFFORT_DEFAULT_LABEL })
					.getAttribute("data-state"),
			).toBe("checked"),
		);
		await userEvent.click(await screen.findByRole("option", { name: "High" }));
		await waitFor(() =>
			expect(screen.getByText(EFFORT_DEFAULT_STAYS)).toBeTruthy(),
		);
		// The refused High was never written.
		expect(page.__pickerSettingsWrites).toEqual([
			{ key: "model_effort", value: "low" },
		]);
		expect(screen.queryByText(EFFORT_DEFAULT_FAILED)).toBeNull();
		expect(screen.getByRole("option", { name: "Low Current" })).toBeTruthy();
		delete document.documentElement.dataset.capturePending;
	},
};

export const SetCurrentAsDefaultRefused: Story = {
	render: () => (
		<Frame
			bridge={(request) =>
				request.op === "models.catalogue"
					? catalogueOnly(catalogue())(request)
					: Promise.resolve(refuse(400, "settings refused"))
			}
		/>
	),
	play: async () => {
		const page = window as unknown as {
			__pickerSettingsWrites?: { key: string; value: unknown }[];
		};
		page.__pickerSettingsWrites = [];
		expect(
			screen.queryByRole("button", { name: DEFAULT_MODEL_LABEL }),
		).toBeNull();
		const checkbox = await screen.findByRole("switch", {
			name: MODEL_DEFAULT_LABEL,
		});
		await userEvent.click(checkbox);
		await waitFor(() =>
			expect(screen.getByText(SAVE_DEFAULT_FAILED)).toBeTruthy(),
		);
		// A failed save unticks the box so ticking again is the retry (UX round
		// 1, U3) — and the label stays its one fixed sentence through both.
		await waitFor(() =>
			expect(checkbox.getAttribute("data-state")).toBe("unchecked"),
		);
		expect(checkbox).toHaveAccessibleName(MODEL_DEFAULT_LABEL);
		expect(
			checkbox.getAttribute("aria-description") ??
				document
					.querySelector(`label[for="${checkbox.id}"]`)
					?.getAttribute("title") ??
				"",
		).toMatch(
			/as the default now\. While checked, new picks also update the default\./,
		);
		// `writeModelDefaultSettings` writes hosting then model_name sequentially
		// and stops on the first refusal, so one refused save sends ONE write.
		const writesBeforeRetry = page.__pickerSettingsWrites?.length ?? 0;
		expect(writesBeforeRetry).toBe(1);
		expect(page.__pickerSettingsWrites).toEqual([
			{ key: "hosting", value: CURRENT.provider },
		]);
		// The retry is the same control, not a deleted button.
		await userEvent.click(checkbox);
		await waitFor(() => expect(page.__pickerSettingsWrites?.length).toBe(2));
		expect(page.__pickerSettingsWrites).toEqual([
			{ key: "hosting", value: CURRENT.provider },
			{ key: "hosting", value: CURRENT.provider },
		]);
		await waitFor(() =>
			expect(checkbox.getAttribute("data-state")).toBe("unchecked"),
		);
		expect(screen.getByText(SAVE_DEFAULT_FAILED)).toBeTruthy();
		expect(checkbox).toHaveAccessibleName(MODEL_DEFAULT_LABEL);
		expect(
			checkbox.getAttribute("aria-description") ??
				checkbox.closest("label")?.getAttribute("title") ??
				"",
		).toMatch(
			/as the default now\. While checked, new picks also update the default\./,
		);
	},
};

export const Result: Story = {
	render: () => (
		<Frame
			selected={PICKED}
			bridge={(request) =>
				request.op === "models.catalogue"
					? catalogueOnly(catalogue())(request)
					: Promise.resolve(
							ok({
								result: receipt(
									CURRENT_SELECTOR,
									`${PICKED.provider}/${PICKED.model_id}`,
								),
							}),
						)
			}
		/>
	),
	play: async () => {
		await pickRow(MATCH_ANTHROPIC_CLAUDE_HAIKU_4_5);
		await waitFor(() =>
			expect(
				screen.getByText(MATCH_MODEL_ANTHROPIC_CLAUDE_OPUS_5),
			).toBeTruthy(),
		);
	},
};

/**
 * `Refresh from providers` clicked and the live listing still pending. The
 * button keeps its constant accessible name and `title` — the icon button never
 * renames itself — while its spinner states the read in flight and the rows it
 * already had stay painted (`keepPreviousData`), because a 2.33 s re-list must
 * not read as "the catalogue disappeared".
 */
export const RefreshPending: Story = {
	render: () => (
		<Frame bridge={catalogueOnly(catalogue(), liveOnce(catalogue()))} />
	),
	play: async () => {
		/*
		 * The picker starts its own provider listing on mount, so the button the
		 * user presses is the SECOND live read, and the first has to settle before
		 * there is a button to press at all. `liveOnce` is that split: the
		 * automatic read answers, the clicked one is held pending.
		 */
		await waitFor(() =>
			expect(screen.getAllByRole("option").length).toBeGreaterThan(0),
		);
		const button = await screen.findByRole("button", {
			name: "Refresh from providers",
		});
		expect(button.hasAttribute("disabled")).toBe(false);
		await userEvent.click(button);
		await waitFor(() => expect(button.hasAttribute("disabled")).toBe(true));
		// The accessible name never becomes "Refreshing…" or "Checking…": the
		// pending state is the spinner inside the same icon button.
		expect(screen.getByRole("button", { name: "Refresh from providers" })).toBe(
			button,
		);
		expect(button.textContent ?? "").toBe("");
		expect(button.querySelector(".animate-spin")).not.toBeNull();
		// The tooltip carries what the old label swap used to print.
		await waitFor(() =>
			expect(
				button.getAttribute("title") ?? button.getAttribute("aria-label"),
			).toBe("Refreshing…"),
		);
		// The pending button is disabled AND the list is still there.
		await waitFor(() =>
			expect(screen.getAllByRole("option").length).toBeGreaterThan(0),
		);
		expect(catalogueCalls().live).toBe(2);
	},
};

/**
 * The registry's own answer to `opus`, with the provider listing STILL OUT.
 *
 * This is the `before` half of the pair below and the state the operator's
 * report was photographed in: the shipped registry stops at `claude-opus-5`, so
 * one row answers the query, and the model their provider publishes is simply
 * not there. The play asserts the ABSENCE — which is the only half of a before
 * frame that can be asserted — and it is written to hold on both trees, so the
 * ROW SET is the same state before and after the change: on the released build
 * nothing has asked the providers (there was no automatic listing), and on this
 * branch the listing is out and has not answered yet.
 *
 * THE FRAME is not the same picture, and a reader comparing the two stills
 * should know it before reading the difference as a regression: on the released
 * build the refresh control sits settled at `Refresh from providers`, while on
 * this branch it is disabled and says the listing is in flight — which is the
 * whole of what the change did, stated in one control (review round 1, nit 2).
 */
export const RegistryOnlyOpus: Story = {
	render: () => (
		<Frame bridge={catalogueOnly(registryCatalogue(), () => pending())} />
	),
	play: async () => {
		await typeQuerySlowly("opus");
		await waitFor(
			() => expect(screen.getAllByRole("option").length).toBe(1),
			SLOW,
		);
		/*
		 * The assertion is the ABSENCE, which is the only half of a before frame that
		 * can be asserted, plus the one row that is there. It is read off the row's
		 * text rather than off its accessible name: the name carries the price and
		 * window detail beside the label, so an anchored `/Claude Opus 5$/` would
		 * fail on a row that is present.
		 */
		const rows = screen
			.getAllByRole("option")
			.map((option) => option.textContent ?? "");
		expect(rows).toHaveLength(1);
		expect(rows[0]).toContain("Claude Opus 5");
		expect(screen.queryByRole("option", { name: MATCH_OPUS_5_5_9 })).toBeNull();
	},
};

/**
 * The same query, the same keystrokes, and the provider's listing arrives on its
 * own — the `after` half of the pair.
 *
 * Nothing is clicked. The play types `opus` exactly as the before half does and
 * then waits for a row that is in Anthropic's listing and NOT in the registry
 * (`Claude Opus 5.5`), so the frame proves the automatic listing rather than the
 * click: `catalogueCalls().live` is the request count that paid for it, and the
 * play asserts it reached two reads without a click being dispatched anywhere.
 * The second read is the live one because the picker paints the registry first
 * and promotes itself once the registry read settles — the same
 * stale-then-update the TUI picker does.
 */
export const ProviderListingOpus: Story = {
	render: () => (
		<Frame
			bridge={catalogueOnly(registryCatalogue(), () =>
				Promise.resolve(ok(liveCatalogue())),
			)}
		/>
	),
	play: async () => {
		await typeQuerySlowly("opus");
		/*
		 * The arrival itself: BOTH Opus 5.5 rows from the provider listing
		 * (anthropic's `claude-opus-5-5` and openrouter's `anthropic/claude-opus-5.5`,
		 * neither in `REGISTRY_ROWS`) alongside the registry's `claude-opus-5`, with
		 * nothing clicked. Both 5.5 rows lead with the same human label, so query by
		 * route-qualified accessible name and assert the exact option values.
		 * The ORDER of the two paints - registry rows first, live rows replacing
		 * them - is not asserted here, because the stub answers the live read
		 * immediately and the in-between state lasts a microtask; it is asserted by
		 * the sibling frame, `after-registry-only-opus`, where the live answer is
		 * withheld and the frame is the registry paint with the listing out.
		 */
		await waitFor(() => {
			const options = screen.getAllByRole("option");
			expect(
				options.map((option) => option.getAttribute("data-option-value")),
			).toEqual([
				"anthropic/claude-opus-5",
				"anthropic/claude-opus-5-5",
				"openrouter/anthropic/claude-opus-5.5",
			]);
			const labels55 = options.filter((option) =>
				MATCH_CLAUDE_OPUS_5_5.test(option.textContent ?? ""),
			);
			expect(labels55).toHaveLength(2);
		}, SLOW);
		expect(
			screen.getByRole("option", { name: /Claude Opus 5\.5 anthropic ·/ }),
		).toHaveAttribute("data-option-value", "anthropic/claude-opus-5-5");
		expect(
			screen.getByRole("option", { name: /Claude Opus 5\.5 openrouter ·/ }),
		).toHaveAttribute(
			"data-option-value",
			"openrouter/anthropic/claude-opus-5.5",
		);
		expect(screen.getAllByRole("option")).toHaveLength(3);
		/*
		 * An EXACT equality, which is the assertion's own intent: the two reads are
		 * one per key and there is no third, so a change that re-listed on a render,
		 * on a hover or on a focus event would fail here rather than pass quietly.
		 * (An earlier revision of this play carried a paragraph arguing for a floor
		 * while the code beside it asserted equality; review round 1, R1-2 - the
		 * comment lost, because the count is the claim the frame makes.)
		 */
		expect(catalogueCalls()).toEqual({ total: 2, live: 1 });
	},
};

/**
 * The automatic listing FAILS, and the rows the dialog opened on stay.
 *
 * The state review round 1 filed as R1-1 (UX U3 is the same defect from the
 * user's side), and the reason it became a defect in this change: the live read
 * used to run only when the user pressed the button, so a failure replaced rows
 * the user had asked to refresh; now it runs on its own, and a failure that
 * erased the list would be a read nobody asked for destroying rows they already
 * had. `keepPreviousData` cannot carry those rows here - a query that settles as
 * `error` has no data of its own - so the picker draws the REGISTRY document
 * under the failure and the failure becomes a note above the rows.
 *
 * The play asserts both halves: the note names the failure in the user's terms,
 * and the row the registry answered with is still on screen. A play that only
 * checked the note would pass on a frame with the note and no list, which is the
 * defect rather than the fix.
 */
export const LiveListingFailed: Story = {
	render: () => (
		<Frame
			bridge={catalogueOnly(registryCatalogue(), () =>
				Promise.resolve(refuse(500, "Provider listing is unavailable.")),
			)}
		/>
	),
	play: async () => {
		await typeQuerySlowly("opus");
		await waitFor(
			() =>
				expect(
					screen.getByText(MATCH_THE_PROVIDER_LISTING_FAILED),
				).toBeTruthy(),
			SLOW,
		);
		/*
		 * AND IT WAITS FOR THE RETRY TO SETTLE, which is what makes this frame a
		 * picture of the state it claims (review round 2, the frame's own re-capture).
		 * The refusal above is answered once and asked AGAIN a second later, because
		 * this query inherits the application's default `retry: 1`
		 * (`src/renderer/src/shared/api/query-client.ts`) - and while that retry is out
		 * the control reads `Checking…` and no note is drawn. The note's first
		 * appearance therefore precedes the settled state by about a second, which is
		 * exactly the window a shutter fired off the earlier assertion landed in: a
		 * re-capture of this story produced a `Checking…` frame filed under the name of
		 * the FAILED state. Waiting for the pass to be out of flight pins the frame to
		 * the state the file names, without touching the retry policy the app ships.
		 */
		await waitFor(
			() => expect(screen.queryByText(MATCH_CHECKING)).toBeNull(),
			SLOW,
		);
		await waitFor(
			() => expect(screen.getAllByRole("option").length).toBe(1),
			SLOW,
		);
		expect(screen.getByRole("option").textContent).toContain("Claude Opus 5");
		/*
		 * And the developer-facing sentence is NOT the body: it travels in the
		 * notice's own detail (the tooltip), which is where a message about a
		 * transport belongs when the user has rows to work with.
		 */
		expect(
			screen.queryByText(MATCH_PROVIDER_LISTING_IS_UNAVAILABLE),
		).toBeNull();
	},
};

/**
 * The OTHER failure: the live listing HAS answered, and the re-ask failed.
 *
 * Distinct from `LiveListingFailed` above, which is a first read that never
 * produced a document at all - there the rows below the sentence really are the
 * registry's. Here a complete provider listing is on screen, the same-key
 * refetch fails, and the sentence has to say what the rows ARE rather than name
 * a provenance they do not have (round 2, code review R2-1; design round 3's D2,
 * which filed the missing story rather than the missing clause).
 */
export const RefetchFailedOverLiveRows: Story = {
	render: () => (
		<Frame
			bridge={catalogueOnly(
				registryCatalogue(),
				liveThenRefuse(liveCatalogue()),
			)}
		/>
	),
	play: async () => {
		/*
		 * The automatic listing has to have LANDED before the button is pressed:
		 * that read is what puts provider rows in the cache, and the whole point of
		 * this state is that those rows survive the failure below.
		 */
		await waitFor(() => expect(catalogueCalls().live).toBe(1), SLOW);
		await waitFor(
			() => expect(screen.getAllByRole("option").length).toBeGreaterThan(3),
			SLOW,
		);
		await userEvent.click(
			await screen.findByRole("button", { name: "Refresh from providers" }),
		);
		await waitFor(
			() =>
				expect(
					screen.getByText(MATCH_THE_PROVIDER_LISTING_FAILED),
				).toBeTruthy(),
			SLOW,
		);
		// The clause is the live one, and the registry's clause is absent - this is
		// the assertion the whole story exists for.
		expect(screen.getByText(MATCH_THE_LAST_LISTING_THAT_ANSWERED)).toBeTruthy();
		expect(screen.queryByText(MATCH_THE_SHIPPED_MODELS)).toBeNull();
		// And the rows it is drawn over are the provider listing's, not deleted.
		expect(screen.getAllByRole("option").length).toBeGreaterThan(3);
	},
};

/**
 * The persist checkbox, checked. A tick saves the model in force at once, so
 * this frame's bridge ACCEPTS the write: the state the story names is the box
 * that stayed ticked, with the receipt naming the saved default in the result
 * strip — the label is one fixed sentence and never swaps. (Under
 * `catalogueOnly`, which refuses `settings.edit`, the failed save unticks the
 * box - the retry rule - and the frame would show the unticked state.)
 */
export const PersistChecked: Story = {
	render: () => (
		<HeldForPlay>
			<Frame
				bridge={(request) =>
					request.op === "settings.edit"
						? Promise.resolve(ok({ key: request.key, value: request.value }))
						: catalogueOnly(catalogue())(request)
				}
			/>
		</HeldForPlay>
	),
	play: async () => {
		const page = window as unknown as {
			__pickerSettingsWrites?: { key: string; value: unknown }[];
		};
		page.__pickerSettingsWrites = [];
		await userEvent.click(
			await screen.findByRole("switch", { name: MODEL_DEFAULT_LABEL }),
		);
		await waitFor(() =>
			expect(page.__pickerSettingsWrites).toEqual([
				{ key: "hosting", value: CURRENT.provider },
				{ key: "model_name", value: CURRENT.model_id },
			]),
		);
		await waitFor(() =>
			expect(
				document.querySelector('[role="dialog"] output')?.textContent ?? "",
			).toContain("Default for new sessions: Claude Opus 5"),
		);
		expect(
			screen
				.getByRole("switch", { name: MODEL_DEFAULT_LABEL })
				.getAttribute("data-state"),
		).toBe("checked");
		delete document.documentElement.dataset.capturePending;
	},
};

/** The Grok row's accessible name: the listing's human name now leads it. */
const GROK_OPTION_NAME = /Grok 4\.7/;

/** The name-only row's accessible name, for the same reason. */
const NANO_OPTION_NAME = /Nano Banana/;

/** A query that matches nothing: the list is replaced by one dim line. */
export const Empty: Story = {
	render: () => <Frame bridge={catalogueOnly(catalogue())} />,
	play: async () => {
		await typeQuery("zzz");
		await waitFor(() =>
			expect(screen.getByText("Nothing matches.")).toBeTruthy(),
		);
	},
};

/**
 * The operator's exact spelling resolves a row whose HUMAN name is the match.
 *
 * This is the frame the fix exists for: `grok 4.7` used to answer
 * `Nothing matches.` because the reseller row's `label` degrades to its selector
 * and the picker never read `listing_name`. Both halves of the fix are visible
 * here -- the name is in the haystack AND the query's space is normalised -- so
 * the same query also resolves with a hyphen, a dot, or a capital. That an
 * AGGREGATOR row is the one that resolves, while a direct provider's row sits
 * above it in the resting list, is the ordering half: adding the name as a match
 * target keeps the tiers, it does not promote the aggregator.
 */
export const HumanNameSearch: Story = {
	render: () => <Frame bridge={catalogueOnly(catalogue())} />,
	play: async () => {
		await typeQuery("grok 4.7");
		/*
		 * The row's ACCESSIBLE NAME is its displayed label, and for a reseller row
		 * that label degrades to the selector (`openrouter/x-ai/grok-4.7`) -- the
		 * human name is a match INPUT, never painted. So the assertion is on the
		 * selector: the query that used to answer `Nothing matches.` now resolves
		 * the row, which is the whole fix.
		 */
		await waitFor(() =>
			expect(
				screen.getByRole("option", { name: GROK_OPTION_NAME }),
			).toBeTruthy(),
		);
		expect(screen.queryByText("Nothing matches.")).toBeNull();
	},
};

/**
 * The report's second spelling: `opus 5.5`, against a catalogue that holds it.
 *
 * The first spelling (`grok 4.7`) is answered by normalising the query against
 * the ID's own words; this one is answered by the same rule against a listing's
 * `Claude Opus 5.5`. Both resolve the ROW the words name and neither promotes
 * it: `claude-opus-5` sits above the 5.5 rows in the resting list, because this
 * is a filter and never a ranker. A minor version also does not answer with its
 * own major — `opus 5.5` does not count `Claude Opus 5` as a hit of the same
 * spelling, it simply matches it as the shorter word sequence it contains.
 */
export const OpusMinorSearch: Story = {
	render: () => <Frame bridge={catalogueOnly(catalogue())} />,
	play: async () => {
		await typeQuery("opus 5.5");
		await waitFor(() =>
			expect(
				screen.getAllByRole("option").map((row) => row.textContent),
			).toEqual(
				expect.arrayContaining([expect.stringContaining("Claude Opus 5.5")]),
			),
		);
		expect(screen.queryByText("Nothing matches.")).toBeNull();
	},
};

/**
 * The name-only query: `nano banana`, which appears in no id at all.
 *
 * The aggregator row for `google/gemini-2.5-flash-image` publishes that name in
 * its listing, and its `label` is the degraded selector — so before the name
 * joined the haystack this query could not answer the row it names, whatever
 * the normalisation did. It is the half of the fix the `grok 4.7` frame cannot
 * show, and the reason the name is a match input rather than a nicety.
 */
export const ListingNameOnlySearch: Story = {
	render: () => <Frame bridge={catalogueOnly(catalogue())} />,
	play: async () => {
		await typeQuery("nano banana");
		await waitFor(() =>
			expect(
				screen.getByRole("option", {
					name: NANO_OPTION_NAME,
				}),
			).toBeTruthy(),
		);
		expect(screen.queryByText("Nothing matches.")).toBeNull();
	},
};

/**
 * The catalogue came back with a per-provider listing failure. The rows the
 * other providers answered with are STILL LISTED, and the note sits above them:
 * the defect this replaces replaced 1450 usable rows with 21 provider names.
 */
export const PartialError: Story = {
	render: () => (
		<Frame
			bridge={catalogueOnly(
				catalogue({
					errors: {
						openrouter: "no credential for the listing",
						zai: "no credential for the listing",
					},
				}),
			)}
		/>
	),
	play: async () => {
		await waitFor(() =>
			expect(
				screen.getByText(MATCH_SOME_PROVIDERS_DID_NOT_ANSWER),
			).toBeTruthy(),
		);
		expect(screen.getAllByRole("option").length).toBeGreaterThan(0);
	},
};

/** The same picker at the narrow viewport (the frame's host sets the width). */
export const Narrow: Story = {
	render: () => <Frame bridge={catalogueOnly(catalogue())} />,
};

/**
 * Enter's target and the in-force model are DIFFERENT rows.
 *
 * The ✓ marks the current model (`data-current`), and the band plus the medium
 * label mark the keyboard's active row (`aria-selected`) — so the two read as
 * independent states on one row. The check sits in the TRAILING slot beside the
 * meta column (never inline beside the label), so the label column never
 * shifts and the right-hand numerals stay aligned.
 */
export const ActiveDiffersFromCurrent: Story = {
	render: () => <Frame bridge={catalogueOnly(catalogue())} />,
	play: async () => {
		await screen.findAllByRole("option");
		const input = screen.getByRole("combobox");
		await sleep(600);
		fireEvent.keyDown(input, { key: "ArrowDown" });
		const activeRow = () =>
			document.querySelector('[role="option"][aria-selected="true"]');
		await waitFor(() =>
			expect(activeRow()?.getAttribute("data-option-value")).not.toBe(
				CURRENT_SELECTOR,
			),
		);
		const active = activeRow();
		const current = document.querySelector(
			'[role="option"][data-current="true"]',
		);
		expect(current?.getAttribute("data-option-value")).toBe(CURRENT_SELECTOR);
		expect(active).not.toBe(current);
		// Weight marks Enter's target without colour; the current row stays regular.
		const nameOf = (element: Element | null) =>
			element?.querySelector("span.truncate.text-body-sm") ?? null;
		expect(nameOf(active)?.className ?? "").toContain("font-medium");
		expect(nameOf(current)?.className ?? "").not.toContain("font-medium");
		// The ✓ is the leading mark slot's content, with the accessible Current label.
		const check = current?.querySelector("[data-picker-current-check]");
		expect(check).not.toBeNull();
		expect(check?.getAttribute("aria-label")).toBe("Current");
		expect(check?.parentElement?.getAttribute("data-current")).toBe("true");
		// The compact row no longer repeats a context-window column.
		expect(active?.querySelector("span.font-mono")).toBeNull();
		// The detail line follows the keyboard-active row, not the current model.
		await waitFor(() =>
			expect(
				document.querySelector("[data-picker-model-detail]")?.textContent,
			).toContain("$3/15 per 1M tokens"),
		);
		await sleep(600);
		expect(activeRow()).toBe(active);
	},
};

/**
 * A catalogue deep enough to scroll: six providers x twelve models, plus a
 * seeded Recents ring. ProviderNavigation renders it to exercise the named
 * provider rail beside that scrolling list.
 */
const STICKY_PROVIDERS = [
	"anthropic",
	"openai",
	"google",
	"mistral",
	"xai",
	"zai",
] as const;
const STICKY_CATALOGUE = catalogue({
	models: [
		row({
			provider: "anthropic",
			model_id: "claude-opus-5",
			label: "Claude Opus 5",
			listing_name: "Claude Opus 5",
			input_price: 15,
			output_price: 75,
		}),
		...STICKY_PROVIDERS.flatMap((provider) =>
			Array.from({ length: 12 }, (_, index) =>
				row({
					provider,
					model_id: `${provider}-model-${index + 1}`,
					label: `${provider} model ${index + 1}`,
					listing_name: `${provider} model ${index + 1}`,
					input_price: 1,
					output_price: 5,
				}),
			),
		),
	],
});
const STICKY_RECENTS: ModelRecent[] = [
	{ selector: CURRENT_SELECTOR, count: 6, lastUsedAt: Date.now() - 60_000 },
	{
		selector: "openai/openai-model-1",
		count: 5,
		lastUsedAt: Date.now() - 120_000,
	},
	{
		selector: "google/google-model-1",
		count: 4,
		lastUsedAt: Date.now() - 180_000,
	},
	{
		selector: "mistral/mistral-model-1",
		count: 3,
		lastUsedAt: Date.now() - 240_000,
	},
	{
		selector: "xai/xai-model-1",
		count: 2,
		lastUsedAt: Date.now() - 300_000,
	},
];

/**
 * Provider navigation, the round-2 replacement for the sticky-heading frame.
 *
 * The compact picker has no group headings: the named provider rail beside the
 * list is the way to a provider. All leads, the current model's provider comes
 * next with the separate Current check, and the rest keep first-seen catalogue
 * order. Counts are ALL unique scoped selectors per route including promoted
 * recents. Clicking one provider filters the index space without changing the
 * active model, the current mark or the catalogue; the provider view omits the
 * repeated route track and leads with that provider's eligible recents.
 */
export const ProviderNavigation: Story = {
	render: () => (
		<SeededRecents recents={STICKY_RECENTS}>
			<Frame bridge={catalogueOnly(STICKY_CATALOGUE)} />
		</SeededRecents>
	),
	play: async () => {
		await screen.findAllByRole("option", undefined, SLOW);
		const rail = document.querySelector(
			"[data-picker-provider-nav]",
		) as HTMLElement | null;
		expect(rail?.getAttribute("aria-label")).toBe("Filter by provider");
		const buttons = [...(rail?.querySelectorAll("button") ?? [])];
		expect(
			buttons.map((button) => button.getAttribute("data-picker-provider")),
		).toEqual([
			"all",
			"anthropic",
			"openai",
			"google",
			"mistral",
			"xai",
			"zai",
		]);
		const labelOf = (button: Element) =>
			button.querySelector("[data-picker-provider-name]")?.textContent ?? "";
		expect(buttons.map(labelOf)).toEqual([
			"All",
			"Anthropic",
			"OpenAI",
			"Google",
			"Mistral",
			"xAI",
			"Z.AI",
		]);
		const countOf = (button: Element) =>
			button.querySelector("[data-picker-provider-count]")?.textContent ?? "";
		expect(buttons.map(countOf)).toEqual([
			"73",
			"13",
			"12",
			"12",
			"12",
			"12",
			"12",
		]);
		expect(buttons[0]?.getAttribute("aria-pressed")).toBe("true");
		// The current model's provider is marked independently of the filter.
		const currentProvider = buttons.find(
			(button) => button.getAttribute("data-picker-provider") === "anthropic",
		);
		expect(
			currentProvider?.querySelector(
				'[data-picker-current-badge][aria-label="Current"]',
			),
		).not.toBeNull();
		expect(
			buttons[1]?.querySelector("[data-picker-current-badge]"),
		).not.toBeNull();
		expect(
			buttons
				.slice(2)
				.some((button) => button.querySelector("[data-picker-current-badge]")),
		).toBe(false);
		// One roving tab stop in the rail.
		expect(buttons.filter((button) => button.tabIndex === 0)).toHaveLength(1);
		expect(screen.getAllByRole("option")).toHaveLength(73);
		// All view: every row names its provider in the trailing route track.
		expect(document.querySelectorAll("[data-picker-route-track]").length).toBe(
			73,
		);
		// Click OpenAI: 12 rows, approved recents first, no repeated route track.
		await userEvent.click(buttons[2] as HTMLElement);
		await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(12));
		expect(buttons[2]?.getAttribute("aria-pressed")).toBe("true");
		expect(buttons[0]?.getAttribute("aria-pressed")).toBe("false");
		expect(document.querySelectorAll("[data-picker-route-track]").length).toBe(
			0,
		);
		const filtered = screen.getAllByRole("option");
		expect(
			new Set(filtered.map((row) => row.getAttribute("data-option-value")))
				.size,
		).toBe(12);
		expect(filtered[0]?.getAttribute("data-option-value")).toBe(
			"openai/openai-model-1",
		);
		expect(filtered[0]?.getAttribute("aria-selected")).toBe("true");
		// A provider change is a deliberate transition: no lost-row message.
		expect(
			document.querySelector("[data-picker-model-detail]")?.textContent,
		).not.toContain("row you were on is gone");
		// The current model's provider check survives while browsing another.
		expect(
			buttons[1]?.querySelector("[data-picker-current-badge]"),
		).not.toBeNull();
		expect(
			document.querySelector('[role="option"][data-current="true"]'),
		).toBeNull();
		// The search field keeps focus after a pointer provider pick.
		expect(screen.getByRole("combobox")).toHaveFocus();
		// Arrow keys move roving focus only; Enter activates and returns to search.
		(buttons[2] as HTMLElement).focus();
		fireEvent.keyDown(buttons[2] as HTMLElement, { key: "ArrowDown" });
		expect(buttons[3]).toHaveFocus();
		expect(buttons[2]?.getAttribute("aria-pressed")).toBe("true");
		expect(buttons[3]?.getAttribute("aria-pressed")).toBe("false");
		fireEvent.click(buttons[3] as HTMLElement);
		await waitFor(() =>
			expect(buttons[3]?.getAttribute("aria-pressed")).toBe("true"),
		);
		expect(screen.getByRole("combobox")).toHaveFocus();
		expect(screen.getAllByRole("option")).toHaveLength(12);
		// All restores the mixed overview with the current model active again.
		await userEvent.click(buttons[0] as HTMLElement);
		await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(73));
		expect(
			document
				.querySelector('[role="option"][aria-selected="true"]')
				?.getAttribute("data-option-value"),
		).toBe(CURRENT_SELECTOR);
	},
};

/* ------------------------------------------------------- access scope */

/**
 * A bridge for a NEW backend: the `scope` the request asked for decides which
 * document answers, and the `usable` one carries the count the control prints.
 *
 * This is the shape the sibling backend change ships (`GET
 * /v1/desktop/models?scope=`), and driving it here is what keeps the wire path
 * executable rather than only described.
 */
const scopedCatalogueOnly =
	(usable: DesktopModelCatalogue, all: DesktopModelCatalogue) =>
	(request: BridgeRequest): Promise<DesktopResponse | undefined> => {
		if (request.op === "sessions.command") return Promise.resolve(undefined);
		if (request.op !== "models.catalogue") {
			return Promise.resolve(refuse(400, `unexpected ${request.op}`));
		}
		return Promise.resolve(ok(request.scope === "all" ? all : usable));
	};

/**
 * A second row no credential covers, so the wire count is not a coincidence of
 * one fixture row: two rows are hidden and the control must say two.
 */
const UNSIGNED_ROW = row({
	provider: "mistral",
	model_id: "magistral-medium",
	label: "Magistral Medium",
	connected: false,
	input_price: 2,
	output_price: 5,
});

const WIRE_ALL = catalogue({
	models: [...REGISTRY_ROWS, UNSIGNED_ROW],
	scope: "all",
});
const WIRE_HIDDEN_ROWS = [...REGISTRY_ROWS, UNSIGNED_ROW].filter(
	(single) => !single.connected,
);
const WIRE_USABLE = catalogue({
	models: REGISTRY_ROWS.filter((single) => single.connected),
	scope: "usable",
	hidden: WIRE_HIDDEN_ROWS.length,
});

/**
 * THE RESTING HALF, against a NEW backend: the control at rest prints the
 * backend's count of rows it is holding back, and the list carries only what
 * this machine can run (plus the current row). This is the frame
 * `ShowAllWire` is the press of, and `Populated` is its counterfactual: an OLD
 * backend answers the same request unfiltered and without a number.
 */
export const UsableOnlyWire: Story = {
	render: () => <Frame bridge={scopedCatalogueOnly(WIRE_USABLE, WIRE_ALL)} />,
};

/**
 * THE SCOPE CONTROL against a NEW backend, in the state the whole change
 * exists for: the resting view lists only rows this machine can run, the
 * control prints the backend's own count, and pressing it reveals the rows
 * that need a sign-in — where a pick starts the Connect flow rather than
 * switching the session (`scripts/picker-feedback.test.mjs` pins that half as
 * source text, because this story's frame is the LIST state).
 */
export const ShowAllWire: Story = {
	render: () => (
		<HeldForPlay>
			<Frame bridge={scopedCatalogueOnly(WIRE_USABLE, WIRE_ALL)} />
		</HeldForPlay>
	),
	play: async () => {
		await screen.findAllByRole("option", undefined, SLOW);
		expect(screen.queryByText(MATCH_GLM_5_2)).toBeNull();
		const control = await screen.findByRole(
			"button",
			{ name: "Show all supported models (2 need sign-in)" },
			SLOW,
		);
		await userEvent.click(control);
		// The needs-sign-in rows appear inside their own provider sections with a
		// `needs sign-in` caveat — there is no separate "Needs sign-in" heading.
		await waitFor(() => expect(screen.getByText(MATCH_GLM_5_2)).toBeTruthy());
		await waitFor(() =>
			expect(screen.getByText(MATCH_MAGISTRAL_MEDIUM)).toBeTruthy(),
		);
		const glm = document.querySelector(
			'[role="option"][data-option-value="zai/glm-5.2"]',
		);
		expect(glm?.textContent).toContain("Needs sign-in");
		expect(glm?.querySelector("[data-picker-signin-caveat]")).not.toBeNull();
		// The provider rail counts the revealed routes and never invents a
		// "Needs sign-in" destination: sign-in rows live under their provider.
		const railLabels = [
			...document.querySelectorAll("[data-picker-provider-name]"),
		].map((node) => node.textContent);
		expect(railLabels).toEqual(expect.arrayContaining(["Z.AI", "Mistral"]));
		expect(railLabels).not.toContain("Needs sign-in");
		/*
		 * Park the list on the rows the press just revealed. The revealed rows sit
		 * at the END of a 12-row list, so at rest the frame would show the checked
		 * control over the earlier provider sections and the revealed rows would be
		 * below the fold - the one thing this frame exists to show. The scroll is
		 * real element state, awaited so the shutter cannot land mid-scroll.
		 */
		const list = screen.getByRole("listbox");
		list.scrollTop = list.scrollHeight;
		await waitFor(() => expect(list.scrollTop).toBeGreaterThan(0));
		delete document.documentElement.dataset.capturePending;
	},
};

/**
 * THE SAME GESTURE against an OLD backend: the answer carries neither `scope`
 * nor `hidden`, so the scope union filters here — `row.connected`, the
 * current-model exemption, no count. The control that reveals the rows is
 * still offered (the rows are hidden, and this is the only way back to them);
 * it simply does not print a number it would have had to invent.
 */
export const ShowAllFallback: Story = {
	render: () => (
		<HeldForPlay>
			<Frame bridge={catalogueOnly(catalogue())} />
		</HeldForPlay>
	),
	play: async () => {
		await screen.findAllByRole("option", undefined, SLOW);
		expect(screen.queryByText(MATCH_GLM_5_2)).toBeNull();
		const control = await screen.findByRole(
			"button",
			{ name: "Show all supported models" },
			SLOW,
		);
		await userEvent.click(control);
		await waitFor(() => expect(screen.getByText(MATCH_GLM_5_2)).toBeTruthy());
		/* Parked on the revealed row, for the reason `ShowAllWire` states. */
		const list = screen.getByRole("listbox");
		list.scrollTop = list.scrollHeight;
		await waitFor(() => expect(list.scrollTop).toBeGreaterThan(0));
		delete document.documentElement.dataset.capturePending;
	},
};

/**
 * NOTHING RUNS: every row needs a sign-in and the current model is not in the
 * listing, so the scoped view is empty. The empty state is the way out — the
 * sentence plus `Connect a provider` opening the app's one connect dialog —
 * rather than a dead list, and the scope control stays reachable so the
 * hidden rows are still discoverable.
 */
export const NoUsableModels: Story = {
	render: () => (
		<HeldForPlay>
			<Frame
				bridge={catalogueOnly(
					catalogue({
						models: CATALOGUE.filter(
							(single) => single.selector !== CURRENT_SELECTOR,
						).map((single) => ({ ...single, connected: false })),
					}),
				)}
			/>
		</HeldForPlay>
	),
	play: async () => {
		await waitFor(() =>
			expect(screen.getByText("No models are signed in yet.")).toBeTruthy(),
		);
		expect(
			screen.getByRole("button", { name: "Connect a provider" }),
		).toBeTruthy();
		delete document.documentElement.dataset.capturePending;
	},
};

/**
 * THE WIRE-PATH DEAD END: a NEW backend answers the scoped read with ZERO rows
 * and its own count of what it is holding back, so the count and the CTA stand
 * in one composition — which no frame showed before (design round 1, D6a: the
 * set's other dead end, `no-usable-models`, runs on the OLD-backend bridge and
 * cannot print a count). The control stays reachable and still says how many
 * rows are one click away.
 */
export const NoUsableWire: Story = {
	render: () => (
		<HeldForPlay>
			<Frame
				bridge={scopedCatalogueOnly(
					catalogue({
						models: [],
						scope: "usable",
						hidden: WIRE_HIDDEN_ROWS.length,
					}),
					WIRE_ALL,
				)}
			/>
		</HeldForPlay>
	),
	play: async () => {
		await waitFor(() =>
			expect(screen.getByText("No models are signed in yet.")).toBeTruthy(),
		);
		expect(
			screen.getByRole("button", { name: "Connect a provider" }),
		).toBeTruthy();
		await screen.findByRole(
			"button",
			{
				name: `Show all supported models (${WIRE_HIDDEN_ROWS.length} need sign-in)`,
			},
			SLOW,
		);
		delete document.documentElement.dataset.capturePending;
	},
};

/**
 * THE FOOTER ON A NEEDS-SIGN-IN ROW (design round 1, D2's companion frame):
 * the reveal is pressed, the search narrows to the one hidden row, and the
 * footer names the verb Enter will actually perform — `Enter connects zai`,
 * not a switch the pick will not make. The row's own line says `needs sign-in`
 * (the shared vocabulary, D5/U3) and the control keeps the wire count.
 */
export const ShowAllConnectFooter: Story = {
	render: () => (
		<HeldForPlay>
			<Frame bridge={scopedCatalogueOnly(WIRE_USABLE, WIRE_ALL)} />
		</HeldForPlay>
	),
	play: async () => {
		await screen.findAllByRole("option", undefined, SLOW);
		const control = await screen.findByRole(
			"button",
			{ name: "Show all supported models (2 need sign-in)" },
			SLOW,
		);
		await userEvent.click(control);
		await waitFor(() => expect(screen.getByText(MATCH_GLM_5_2)).toBeTruthy());
		/*
		 * Narrow to the one hidden row so the keyboard's row — and therefore the
		 * footer — is the needs-sign-in row this frame exists to show.
		 */
		await typeQuery("glm");
		await waitFor(() =>
			expect(screen.getByText(MATCH_ENTER_CONNECTS_ZAI)).toBeTruthy(),
		);
		delete document.documentElement.dataset.capturePending;
	},
};

/* ------------------------------------------------------ operator catalog */

/*
 * THE OPERATOR'S OWN CATALOGUE SHAPE, deterministic: the current model is an
 * OpenRouter Kimi listing; four eligible cross-provider recents lead; a direct
 * Kimi route serves the same family; DeepSeek holds two models (one recent,
 * one remaining); Kimi holds fifteen (one recent, fourteen remaining);
 * OpenRouter holds thirty; Radient holds `Automatic`; and the wire reports 228
 * hidden rows. This is the acceptance fixture for the compact round-2 picker.
 */
const OPERATOR_CURRENT = {
	provider: "openrouter",
	model_id: "moonshotai/kimi-k3.2-flash",
};
const OPERATOR_CURRENT_SELECTOR = `${OPERATOR_CURRENT.provider}/${OPERATOR_CURRENT.model_id}`;
const slug = (name: string) =>
	name
		.toLowerCase()
		.replace(/[^0-9a-z]+/g, "-")
		.replace(/^-+|-+$/g, "");
const namedRow = (
	provider: string,
	name: string,
	over: Partial<Row> = {},
): Row =>
	row({
		provider,
		model_id: slug(name),
		label: name,
		listing_name: name,
		context_window: 200_000,
		input_price: 3,
		output_price: 15,
		...over,
	});

const OPERATOR_CURRENT_ROW = row({
	provider: OPERATOR_CURRENT.provider,
	model_id: OPERATOR_CURRENT.model_id,
	label: "MoonshotAI: Kimi K3.2 Flash",
	listing_name: "MoonshotAI: Kimi K3.2 Flash",
	aggregated: true,
	context_window: 1_000_000,
	input_price: 0.3,
	output_price: 1.2,
});

const OPERATOR_OPENROUTER_NAMES = [
	"Tencent: Hy4.1 flash",
	"Claude Opus 5.5",
	"GPT-6 Luna",
	"Grok 4.7",
	"Nano Banana",
	"DeepSeek-V4-Pro",
	"Kimi K3.1 Pro",
	"Gemini 3.1 Pro",
	"Qwen3 Max",
	"Mistral Large 3",
	"Llama 5 405B",
	"Command R Plus",
	"Phi-5",
	"GLM-5.2",
	"Ernie 6",
	"Doubao 2.5 Pro",
	"Hunyuan 3",
	"MiniMax M3",
	"Step 4",
	"Baichuan 3",
	"Yi-Large 2",
	"Jamba 2",
	"Arctic 2",
	"Falcon 4",
	"Granite 4",
	"Olmo 3",
	"Nemotron 5",
	"Aya 3",
	"Sarling 2",
];
const OPERATOR_KIMI_NAMES = [
	"K3.1 Pro",
	"Kimi K2.6 Thinking",
	"Kimi K2.6 Instant",
	"K3.2 Turbo",
	"K3.2 Vision",
	"K3.2 Mini",
	"Kimi K2.5",
	"Kimi K2.5 Pro",
	"K1.9",
	"K1.9 Turbo",
	"K3 Dev",
	"K3 Max",
	"K3.2 Flash Preview",
	"K3.2 Long",
];
const OPERATOR_RECENT_SELECTORS = [
	{ provider: "kimi", model_id: "kimi-k3-2-flash" },
	{ provider: "deepseek", model_id: "deepseek-v4-1-flash" },
	{ provider: "radient", model_id: "auto" },
	{
		provider: "openrouter",
		model_id: slug("GPT-6 Luna"),
	},
];
const OPERATOR_DIRECT_KIMI = row({
	provider: "kimi",
	model_id: "kimi-k3-2-flash",
	label: "K3.2 Flash",
	listing_name: "K3.2 Flash",
	context_window: 1_000_000,
	input_price: 0.3,
	output_price: 1.2,
});
const OPERATOR_OPENROUTER_ROWS = [
	OPERATOR_CURRENT_ROW,
	...OPERATOR_OPENROUTER_NAMES.map((name) =>
		namedRow("openrouter", name, {
			aggregated: true,
			listing_name: name,
			// The OpenRouter recent lives in its row under this slug id.
			...(name === "GPT-6 Luna" ? { model_id: slug(name) } : {}),
		}),
	),
];
const OPERATOR_KIMI_ROWS = [
	OPERATOR_DIRECT_KIMI,
	...OPERATOR_KIMI_NAMES.map((name) =>
		namedRow("kimi", name, { listing_name: name }),
	),
];
const OPERATOR_DEEPSEEK_ROWS = [
	row({
		provider: "deepseek",
		model_id: "deepseek-v4-1-flash",
		label: "DeepSeek-V4.1-Flash",
		listing_name: "DeepSeek-V4.1-Flash",
		context_window: 200_000,
		input_price: 0.3,
		output_price: 1.2,
	}),
	row({
		provider: "deepseek",
		model_id: "deepseek-v4-pro",
		label: "DeepSeek-V4-Pro",
		listing_name: "DeepSeek-V4-Pro",
		context_window: 200_000,
		input_price: 1,
		output_price: 4,
	}),
];
const OPERATOR_RADIENT_ROWS = [
	row({
		provider: "radient",
		model_id: "auto",
		label: "Automatic",
		listing_name: "Automatic",
		routed: true,
		context_window: 1_000_000,
	}),
];
const OPERATOR_MODELS = [
	...OPERATOR_OPENROUTER_ROWS,
	...OPERATOR_KIMI_ROWS,
	...OPERATOR_DEEPSEEK_ROWS,
	...OPERATOR_RADIENT_ROWS,
];
const OPERATOR_USABLE = catalogue({
	models: OPERATOR_MODELS,
	scope: "usable",
	hidden: 228,
});
const OPERATOR_ALL = catalogue({ models: OPERATOR_MODELS, scope: "all" });
const OPERATOR_RECENTS: ModelRecent[] = OPERATOR_RECENT_SELECTORS.map(
	(entry, index) => ({
		selector: `${entry.provider}/${entry.model_id}`,
		count: 9 - index,
		lastUsedAt: Date.now() - (index + 1) * 60_000,
	}),
);

/**
 * The round-2 acceptance frame: current OpenRouter Kimi listing, four
 * cross-provider recents, the direct Kimi route of the same family, one
 * remaining DeepSeek + one DeepSeek recent, fourteen remaining Kimi + one Kimi
 * recent, thirty OpenRouter models, Radient Automatic, and a wire `hidden=228`.
 */
export const OperatorCatalog: Story = {
	render: () => (
		<SeededRecents recents={OPERATOR_RECENTS}>
			<Frame
				selected={OPERATOR_CURRENT}
				bridge={scopedCatalogueOnly(OPERATOR_USABLE, OPERATOR_ALL)}
			/>
		</SeededRecents>
	),
	play: async () => {
		await screen.findAllByRole("option", undefined, SLOW);
		const rail = document.querySelector(
			"[data-picker-provider-nav]",
		) as HTMLElement | null;
		expect(rail?.getAttribute("aria-label")).toBe("Filter by provider");
		const buttons = [...(rail?.querySelectorAll("button") ?? [])];
		const labelOf = (button: Element) =>
			button.querySelector("[data-picker-provider-name]")?.textContent ?? "";
		const countOf = (button: Element) =>
			button.querySelector("[data-picker-provider-count]")?.textContent ?? "";
		expect(buttons.map(labelOf)).toEqual([
			"All",
			"OpenRouter",
			"Kimi",
			"DeepSeek",
			"Radient",
		]);
		expect(buttons.map(countOf)).toEqual(["48", "30", "15", "2", "1"]);
		expect(buttons[0]?.getAttribute("aria-pressed")).toBe("true");
		// The current model's provider carries the separate Current check.
		const openrouter = buttons[1];
		expect(
			openrouter?.querySelector(
				'[data-picker-current-badge][aria-label="Current"]',
			),
		).not.toBeNull();
		expect(
			buttons
				.slice(2)
				.some((button) => button.querySelector("[data-picker-current-badge]")),
		).toBe(false);
		/*
		 * R3 provider rail identities: All is the neutral grid glyph in the same
		 * 20px slot (no white tile, no invented logo); every real provider wears
		 * its compact mark - artwork at alt="" inside an aria-hidden tile, or the
		 * monogram fallback - and the mark stays decorative while the name is the
		 * control's visible label.
		 */
		expect(
			buttons[0]?.querySelector('[data-picker-provider-mark="all"] svg'),
		).not.toBeNull();
		expect(buttons[0]?.querySelector("[data-provider-mark]")).toBeNull();
		for (const button of buttons.slice(1)) {
			const mark = button.querySelector('[data-provider-mark="compact"]');
			expect(mark).not.toBeNull();
			expect(mark?.getAttribute("aria-hidden")).toBe("true");
			const image = mark?.querySelector("img");
			if (image) expect(image.getAttribute("alt")).toBe("");
			else expect((mark?.textContent ?? "").trim().length).toBeGreaterThan(0);
		}
		// The current-provider signal is the 12px status circle on the mark.
		const badge = openrouter?.querySelector(
			'[data-picker-current-badge][role="img"][aria-label="Current"]',
		);
		expect(badge).not.toBeNull();
		// Model rows carry the filled treatment in CSS, never a row perimeter.
		const optionRow = document.querySelector(
			'[role="listbox"] [role="option"]',
		);
		expect(optionRow?.hasAttribute("data-picker-model-row")).toBe(true);
		expect(optionRow?.className ?? "").not.toMatch(/outline-control/);
		// Scope control is the compact visible row with the wire count.
		const scope = screen.getByRole("button", {
			name: "Show all supported models (228 need sign-in)",
		});
		expect(scope.getAttribute("aria-pressed")).toBe("false");
		expect(scope.querySelector("[data-picker-scope-label]")?.textContent).toBe(
			"Show all supported models (228 need sign-in)",
		);
		const detail = () =>
			document.querySelector("[data-picker-model-detail]")?.textContent ?? "";
		// All view leads with four recents, one cue, one divider, no headings.
		const recentsGroup = document.querySelector(
			'[role="listbox"] [role="group"][aria-label="Recents"]',
		);
		expect(recentsGroup?.querySelectorAll('[role="option"]').length).toBe(4);
		expect(document.querySelectorAll("[data-picker-recents-cue]").length).toBe(
			1,
		);
		expect(
			document.querySelectorAll("[data-picker-recents-divider]").length,
		).toBe(1);
		expect(screen.getAllByRole("option")).toHaveLength(48);
		// The active row is the current OpenRouter Kimi listing (not a recent).
		const active = () =>
			document.querySelector('[role="option"][aria-selected="true"]');
		expect(active()?.getAttribute("data-option-value")).toBe(
			OPERATOR_CURRENT_SELECTOR,
		);
		expect(active()?.textContent).toContain("MoonshotAI: Kimi K3.2 Flash");
		expect(active()?.textContent).toContain("OpenRouter");
		expect(active()?.getAttribute("data-current")).toBe("true");
		await waitFor(() =>
			expect(detail()).toContain("Context window: 1m · $0.3/1.2 per 1M tokens"),
		);
		expect(detail()).toContain(
			"Input and output prices per million tokens: $0.3/1.2",
		);
		// One click on Kimi: its entire inventory, recents first, no route track.
		await userEvent.click(buttons[2] as HTMLElement);
		await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(15));
		expect(buttons[2]?.getAttribute("aria-pressed")).toBe("true");
		expect(buttons[0]?.getAttribute("aria-pressed")).toBe("false");
		expect(document.querySelectorAll("[data-picker-route-track]").length).toBe(
			0,
		);
		const kimiRows = screen.getAllByRole("option");
		expect(
			new Set(
				kimiRows.map((element) => element.getAttribute("data-option-value")),
			).size,
		).toBe(15);
		expect(kimiRows[0]?.getAttribute("data-option-value")).toBe(
			"kimi/kimi-k3-2-flash",
		);
		expect(kimiRows[0]?.textContent).toContain("K3.2 Flash");
		expect(kimiRows[0]?.getAttribute("aria-selected")).toBe("true");
		expect(
			document
				.querySelector("[data-picker-model-list], [role=listbox]")
				?.getAttribute("data-picker-route-track"),
		).toBeNull();
		expect(
			document.querySelector("[data-picker-model-detail]")?.textContent,
		).not.toContain("row you were on is gone");
		// The OpenRouter provider keeps its Current check while Kimi is browsed.
		expect(
			buttons[1]?.querySelector("[data-picker-current-badge]"),
		).not.toBeNull();
		expect(screen.getByRole("combobox")).toHaveFocus();
		// Search suspends the rail, spans providers, and clearing restores Kimi.
		await typeQuery("kimi");
		await waitFor(() =>
			expect(document.querySelector("[data-picker-provider-nav]")).toBeNull(),
		);
		const searchRows = screen.getAllByRole("option");
		const searchValues = searchRows.map((element) =>
			element.getAttribute("data-option-value"),
		);
		expect(searchValues).toContain(OPERATOR_CURRENT_SELECTOR);
		expect(searchValues).toContain("kimi/kimi-k3-2-flash");
		expect(document.querySelectorAll("[data-picker-route-track]").length).toBe(
			searchRows.length,
		);
		expect(document.querySelector("[data-picker-recents-group]")).toBeNull();
		const input = screen.getByRole("combobox");
		await userEvent.clear(input);
		await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(15));
		expect(
			document
				.querySelector('[data-picker-provider-nav] button[aria-pressed="true"]')
				?.getAttribute("data-picker-provider"),
		).toBe("kimi");
		/*
		 * The rail unmounts while a query is active, so the buttons captured
		 * before the search are detached once it clears: re-read the restored
		 * rail instead of clicking nodes the search threw away.
		 */
		const restored = [
			...(document
				.querySelector("[data-picker-provider-nav]")
				?.querySelectorAll("button") ?? []),
		];
		expect(restored.map(labelOf)).toEqual(buttons.map(labelOf));
		// Back to OpenRouter: the active row is the current model again.
		await userEvent.click(restored[1] as HTMLElement);
		await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(30));
		expect(
			document
				.querySelector('[role="option"][aria-selected="true"]')
				?.getAttribute("data-option-value"),
		).toBe(OPERATOR_CURRENT_SELECTOR);
		// DeepSeek's two rows: the eligible recent leads, the remaining follows.
		await userEvent.click(restored[3] as HTMLElement);
		await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(2));
		expect(
			screen
				.getAllByRole("option")
				.map((element) => element.getAttribute("data-option-value")),
		).toEqual(["deepseek/deepseek-v4-1-flash", "deepseek/deepseek-v4-pro"]);
		// End on the All overview so the captured resting frame is the mixed list.
		await userEvent.click(restored[0] as HTMLElement);
		await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(48));
		expect(
			document
				.querySelector('[role="option"][aria-selected="true"]')
				?.getAttribute("data-option-value"),
		).toBe(OPERATOR_CURRENT_SELECTOR);
	},
};

/* ------------------------------------------- many providers & long names */

const MANY_PROVIDER_NAMES = [
	"Aperture Labs",
	"Blue Harbor",
	"Cinder Compute",
	"Delta Systems",
	"Echo Labs",
	"Fieldstone",
	"Granite Works",
	"Helix Micro",
	"Ironwood",
	"Juniper Cloud",
	"Keystone AI",
	"Meridian AI",
];
const LONG_MODEL_NAME =
	"Aperture Frontier Reasoning Preview 2026 (Extended Context, Tool-Use Variant)";
const MANY_PROVIDER_ROWS: Row[] = [
	namedRow("aperture-labs", LONG_MODEL_NAME, {
		model_id: "aperture-frontier",
		context_window: 1_000_000,
		input_price: -1,
		output_price: -1,
	}),
	namedRow("aperture-labs", "Aperture Instant", {
		input_price: -1,
		output_price: -1,
	}),
	...MANY_PROVIDER_NAMES.slice(1).map((provider, index) =>
		namedRow(slug(provider), `${provider} One`, {
			context_window: index % 2 === 0 ? 200_000 : 64_000,
			...(index % 3 === 0
				? { input_price: -1, output_price: -1 }
				: { input_price: 1, output_price: 4 }),
		}),
	),
	// Actionable connect-only rows: caveat visible, picking opens Connect.
	namedRow("lumen-foundry", "Lumen Foundry Pro", {
		connected: false,
		context_window: 200_000,
		input_price: 0.6,
		output_price: 2.2,
	}),
	namedRow("cinder-compute", "Cinder Sign-in Model", {
		connected: false,
		context_window: 128_000,
	}),
];
/**
 * The two-document pair the operator's backend answers with: the `usable` answer
 * holds only what this machine can run and reports how many rows it held back,
 * the `all` answer holds everything. `MANY_PROVIDER_ROWS` carries two
 * connect-only rows (Lumen Foundry Pro, Cinder Sign-in Model), so the narrower
 * answer hides two rows while Lumen Foundry's route exists only there.
 */
const MANY_PROVIDER_CONNECTED_ROWS = MANY_PROVIDER_ROWS.filter(
	(single) => single.connected,
);
const MANY_PROVIDERS_USABLE = catalogue({
	models: MANY_PROVIDER_CONNECTED_ROWS,
	scope: "usable",
	hidden: MANY_PROVIDER_ROWS.length - MANY_PROVIDER_CONNECTED_ROWS.length,
});
const MANY_PROVIDERS_ALL = catalogue({
	models: MANY_PROVIDER_ROWS,
	scope: "all",
});
const MANY_PROVIDERS_CURRENT = {
	provider: "aperture-labs",
	model_id: "aperture-frontier",
};
const MANY_PROVIDER_RECENTS: ModelRecent[] = [
	{
		selector: "blue-harbor/blue-harbor-one",
		count: 4,
		lastUsedAt: Date.now() - 60_000,
	},
	{
		selector: "juniper-cloud/juniper-cloud-one",
		count: 3,
		lastUsedAt: Date.now() - 120_000,
	},
];
/*
 * The rail's real order: the current model's provider is hoisted first
 * (Aperture Labs), then every other route in first-seen option order. The two
 * promoted recents lead the options list, so Blue Harbor and Juniper Cloud sit
 * ahead of Cinder Compute even though the catalogue names Cinder first. Names
 * are humanized from the provider id word by word (sentence case), so the id
 * `keystone-ai` reads "Keystone Ai".
 */
const MANY_PROVIDER_RAIL_ORDER = [
	"Aperture Labs",
	"Blue Harbor",
	"Juniper Cloud",
	"Cinder Compute",
	"Delta Systems",
	"Echo Labs",
	"Fieldstone",
	"Granite Works",
	"Helix Micro",
	"Ironwood",
	"Keystone Ai",
	"Meridian Ai",
];

/**
 * Many providers (12 routes this machine can run, 13 once the scope is widened),
 * long model names, unknown prices and actionable sign-in rows: the picker opens
 * on the usable listing, the rail scrolls independently, names stay humanized,
 * the scope control prints the wire count and reveals Lumen Foundry, the
 * provider view omits the repeated route, and unknown prices stay blank while
 * the connect-only row announces "Enter connects {provider}".
 */
export const OperatorCatalogManyProviders: Story = {
	render: () => (
		<SeededRecents recents={MANY_PROVIDER_RECENTS}>
			<Frame
				selected={MANY_PROVIDERS_CURRENT}
				bridge={scopedCatalogueOnly(MANY_PROVIDERS_USABLE, MANY_PROVIDERS_ALL)}
			/>
		</SeededRecents>
	),
	play: async () => {
		await screen.findAllByRole("option", undefined, SLOW);
		const rail = () =>
			document.querySelector(
				"[data-picker-provider-nav]",
			) as HTMLElement | null;
		const buttons = () => [...(rail()?.querySelectorAll("button") ?? [])];
		const labelOf = (button: Element) =>
			button.querySelector("[data-picker-provider-name]")?.textContent ?? "";
		// Opens on the usable listing: the twelve routes this machine can run and
		// no connect-only route yet.
		const usableLabels = buttons().map(labelOf);
		expect(usableLabels).toEqual(["All", ...MANY_PROVIDER_RAIL_ORDER]);
		expect(usableLabels).not.toContain("Lumen Foundry");
		// Never a lowercase slug in the rail.
		expect(usableLabels.every((label) => label !== label.toLowerCase())).toBe(
			true,
		);
		// Unknown/custom providers fall back to a decorative monogram tile.
		for (const button of buttons().slice(1)) {
			const mark = button.querySelector('[data-provider-mark="compact"]');
			expect(mark?.getAttribute("aria-hidden")).toBe("true");
			expect((mark?.textContent ?? "").trim().length).toBeGreaterThan(0);
		}
		// Once the rail can scroll (13 rows) it takes its widened label column.
		expect(rail()?.className ?? "").toContain("w-[148px]");
		// The long model name is the active current row and renders in full text.
		expect(
			document.querySelector('[role="option"][aria-selected="true"]')
				?.textContent,
		).toContain(LONG_MODEL_NAME);
		// Unknown prices stay absent from the detail line.
		const detail = () =>
			document.querySelector("[data-picker-model-detail]")?.textContent ?? "";
		expect(detail()).toContain("Context window: 1m");
		expect(detail()).not.toContain("$");
		// The scope control is the filter toggle and prints the wire count.
		const scope = await screen.findByRole(
			"button",
			{ name: "Show all supported models (2 need sign-in)" },
			SLOW,
		);
		expect(scope.hasAttribute("data-picker-scope")).toBe(true);
		expect(scope.getAttribute("aria-pressed")).toBe("false");
		await userEvent.click(scope);
		// Pressing it reveals the connect-only route the wire had held back.
		await waitFor(() => {
			expect(scope.getAttribute("aria-pressed")).toBe("true");
			expect(buttons().map(labelOf)).toEqual([
				"All",
				...MANY_PROVIDER_RAIL_ORDER,
				"Lumen Foundry",
			]);
		});
		// A connect-only provider view announces the Connect action.
		const lumen = buttons().find(
			(button) => labelOf(button) === "Lumen Foundry",
		) as HTMLElement;
		await userEvent.click(lumen);
		await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(1));
		const connectRow = screen.getByRole("option");
		expect(connectRow.textContent).toContain("Needs sign-in");
		expect(connectRow.getAttribute("aria-disabled")).toBeNull();
		expect(connectRow.getAttribute("aria-selected")).toBe("true");
		await waitFor(() =>
			expect(
				document.querySelector("[data-picker-model-detail]")?.textContent,
			).toContain("Enter connects Lumen Foundry"),
		);
	},
};

/** The same many-provider catalog in the narrow 320px viewport (strip reflow). */
export const OperatorCatalogNarrow: Story = {
	render: () => (
		<SeededRecents recents={OPERATOR_RECENTS}>
			<Frame
				selected={OPERATOR_CURRENT}
				bridge={scopedCatalogueOnly(OPERATOR_USABLE, OPERATOR_ALL)}
			/>
		</SeededRecents>
	),
	parameters: {
		viewport: {
			defaultViewport: "pickerVeryNarrow",
			viewports: {
				pickerVeryNarrow: {
					name: "Very narrow picker",
					styles: { width: "320px", height: "600px" },
					type: "mobile",
				},
			},
		},
	},
	play: async () => {
		await screen.findAllByRole("option", undefined, SLOW);
		expect(screen.getAllByRole("option")).toHaveLength(48);
		expect(document.querySelector("[data-picker-provider-nav]")).not.toBeNull();
		const scope = screen.getByRole("button", {
			name: "Show all supported models (228 need sign-in)",
		});
		expect(scope.getAttribute("aria-pressed")).toBe("false");
		expect(scope.querySelector("[data-picker-scope-label]")?.textContent).toBe(
			"Show all supported models (228 need sign-in)",
		);
	},
};

/* ------------------------------------------------- durable settings intents */

/*
 * THE INTENT STORIES (`features.settings_intents`). The bridge advertises the
 * capability, so a pick is a POST to `settings-intents` that the dialog does
 * not wait on: it closes at once, the store's mirror holds the pick, and the
 * chips (`SettingsIntentChips`, rendered beside the picker here) say what the
 * server is doing with it. No `sessions.command` is ever sent.
 */
const INTENT_CAPABILITIES = {
	desktop_contract: 1,
	desktop_available: true,
	desktop_auth: "bearer",
	features: { settings_intents: 1 },
};

const intentSlot = (
	request: BridgeRequest,
	generation: number,
	state: SettingsIntent["state"],
): SettingsIntent => ({
	kind: (request.kind ?? "model") as SettingsIntent["kind"],
	value: request.value as string | boolean,
	effort: null,
	request_id: request.requestId ?? "",
	generation,
	base: CURRENT_SELECTOR,
	state,
	attempts: 0,
	updated_at: new Date().toISOString(),
	error: null,
});

/** Every intent POST, in order, so a play can count them and read their ids. */
const intentPosts: BridgeRequest[] = [];
const commandPosts: string[] = [];

const intentBridge =
	(
		submit: (
			request: BridgeRequest,
			n: number,
		) => Promise<DesktopResponse | undefined>,
	) =>
	(request: BridgeRequest): Promise<DesktopResponse | undefined> => {
		if (request.op === "capabilities")
			return Promise.resolve(ok(INTENT_CAPABILITIES));
		if (request.op === "models.catalogue")
			return catalogueOnly(catalogue())(request);
		if (request.op === "sessions.command") {
			commandPosts.push(request.args ?? "");
			return pending();
		}
		if (request.op === "settingsIntents.submit") {
			intentPosts.push(request);
			return submit(request, intentPosts.length);
		}
		if (request.op === "settingsIntents.list")
			return Promise.resolve(ok({ intents: {} }));
		return Promise.resolve(refuse(400, `unexpected ${request.op}`));
	};

const resetIntents = () => {
	intentPosts.length = 0;
	commandPosts.length = 0;
	useCanonicalSessionsStore.setState({ settingsIntents: {} });
};

/** The chips for one session, wired to the real store and client functions. */
const LiveChips: FC<{ sessionId: string }> = ({ sessionId }) => {
	const slots = useSessionSettingsIntents(sessionId);
	return (
		<SettingsIntentChips
			slots={slots}
			// The catalogue's label, as production's `useModelDescriber` gives it
			// (design D7), so the frames show the name users actually read.
			describeModel={(selector) =>
				CATALOGUE.find((candidate) => candidate.selector === selector)?.label ??
				selector
			}
			onRetry={(intent) => void retrySettingsIntent(sessionId, intent)}
			onDismiss={(intent) => void dismissSettingsIntent(sessionId, intent)}
		/>
	);
};

/** A picker that reopens on the next session each time it closes. */
const IntentFrame: FC<{
	bridge: FrameProps["bridge"];
	sessions: string[];
	picker?: FrameProps["picker"];
	frontend?: FrameProps["frontend"];
}> = ({ bridge, sessions, picker, frontend }) => {
	const [index, setIndex] = useState(0);
	const [reset] = useState(() => {
		resetIntents();
		return true;
	});
	void reset;
	const sessionId = sessions[Math.min(index, sessions.length - 1)];
	return (
		<div className="grid gap-3" style={{ width: 560 }}>
			{index < sessions.length && (
				<Frame
					key={sessionId}
					bridge={bridge}
					sessionId={sessionId}
					picker={picker}
					frontend={frontend}
					onClose={() => setIndex((current) => current + 1)}
				/>
			)}
			{sessions.map((id) => (
				<div key={id} data-intent-session={id}>
					<LiveChips sessionId={id} />
				</div>
			))}
		</div>
	);
};

const INTENT_SESSION = "aaaaaaaaaaaa";

/**
 * A pick against a busy runtime: the server accepts it at once and the runtime
 * answers "queued, applies at the next step". The dialog closed on the pick -
 * there is no "Switching the model..." footer to wait out - and the chip names
 * the target.
 */
export const IntentQueued: Story = {
	render: () => (
		<IntentFrame
			sessions={[INTENT_SESSION]}
			bridge={intentBridge(async (request, n) => {
				const intent = intentSlot(request, n, "queued_next_step");
				return ok({ intent, intents: { model: intent } });
			})}
		/>
	),
	play: async () => {
		await pickRow(MATCH_ANTHROPIC_CLAUDE_HAIKU_4_5);
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		await waitFor(() =>
			expect(screen.getByText(MATCH_APPLIES_NEXT_STEP).textContent).toMatch(
				MATCH_HAIKU_NAME,
			),
		);
		expect(intentPosts).toHaveLength(1);
		expect(intentPosts[0].value).toBe("openrouter/anthropic/claude-haiku-4-5");
		expect(commandPosts).toEqual([]);
	},
};

/**
 * The retry budget ran out (the runtime never answered): the chip says so in
 * plain words with Retry and Dismiss, and Retry is the SAME value under a NEW
 * request id, which this time lands.
 */
export const IntentFailedRetry: Story = {
	render: () => (
		<IntentFrame
			sessions={[INTENT_SESSION]}
			bridge={intentBridge(async (request, n) => {
				const intent: SettingsIntent =
					n === 1
						? {
								...intentSlot(request, n, "failed"),
								attempts: 25,
								error: {
									code: "retry_budget_exhausted",
									last_code: "runtime_unreachable",
									message: "",
									retryable: true,
								},
							}
						: intentSlot(request, n, "applying");
				return ok({ intent, intents: { model: intent } });
			})}
		/>
	),
	play: async () => {
		await pickRow(MATCH_ANTHROPIC_CLAUDE_HAIKU_4_5);
		await waitFor(() =>
			expect(screen.getByText(MATCH_COULD_NOT_SWITCH_BUDGET)).toBeTruthy(),
		);
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		await waitFor(() =>
			expect(screen.getByText(MATCH_SWITCHING_TO)).toBeTruthy(),
		);
		expect(intentPosts).toHaveLength(2);
		expect(intentPosts[1].value).toBe(intentPosts[0].value);
		expect(intentPosts[1].requestId).not.toBe(intentPosts[0].requestId);
	},
};

/**
 * Three conversations changed in a row while the FIRST one's POST has still
 * not answered: each pick closes its dialog at once, the next conversation's
 * picker opens straight away, and every session keeps its own pending chip.
 */
export const IntentBurstAcrossSessions: Story = {
	render: () => (
		<IntentFrame
			sessions={["aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc"]}
			bridge={intentBridge(async (request, n) => {
				if (n === 1) return pending();
				const intent = intentSlot(request, n, "applying");
				return ok({ intent, intents: { model: intent } });
			})}
		/>
	),
	play: async () => {
		for (let pick = 0; pick < 3; pick += 1) {
			await pickRow(MATCH_ANTHROPIC_CLAUDE_HAIKU_4_5);
			await waitFor(() => expect(intentPosts).toHaveLength(pick + 1));
		}
		await waitFor(() =>
			expect(screen.getAllByText(MATCH_SWITCHING_TO)).toHaveLength(3),
		);
		expect(intentPosts.map((request) => request.sessionId)).toEqual([
			"aaaaaaaaaaaa",
			"bbbbbbbbbbbb",
			"cccccccccccc",
		]);
		expect(commandPosts).toEqual([]);
	},
};

/**
 * The FAST dial is a per-session setting too: with the capability its pick is
 * a `fast` intent (boolean value) that closes the dialog at once, never a
 * `sessions.command` a busy owner would hold.
 */
export const IntentFastToggle: Story = {
	render: () => (
		<IntentFrame
			sessions={[INTENT_SESSION]}
			picker="fast"
			frontend={{
				selected_model: {
					...CURRENT,
					supports_fast_mode: true,
					fast_mode: false,
				},
			}}
			bridge={intentBridge(async (request, n) => {
				const intent = intentSlot(request, n, "applying");
				return ok({ intent, intents: { fast: intent } });
			})}
		/>
	),
	play: async () => {
		await pickRow(MATCH_FAST_ON_ROW);
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		await waitFor(() =>
			expect(screen.getByText(MATCH_TURNING_FAST_ON)).toBeTruthy(),
		);
		expect(intentPosts).toHaveLength(1);
		expect(intentPosts[0].kind).toBe("fast");
		expect(intentPosts[0].value).toBe(true);
		expect(commandPosts).toEqual([]);
	},
};
