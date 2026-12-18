import { t } from "../../../../i18n/messages";
/**
 * @file speech-store.ts
 * @description
 * The one speech-playback store: what is loading, what is playing, and the
 * audio cache behind both.
 *
 * THE KEY IS THE IDENTITY. Playback is keyed by a string that names WHAT is
 * being spoken, so one playing/loading slot can serve every surface:
 *
 *   - `msg:<id>`   - a message's own words (`messageSpeechKey`).
 *   - `sel:<scope>:<fnv1a(text)>` - a reader's highlight, hashed because the
 *     text can be the full 10000-character read (`selectionSpeechKey`).
 *
 * The two surfaces that share one store entry share its spinner and its Stop
 * state: a message row and the selection toolbar that raised a press for the
 * same words cannot disagree about whether those words are playing.
 *
 * THE GENERATION COUNTER IS THE PRESS ORDER. Presses race - a slow first
 * response can resolve after a second press has started - and a response that
 * starts playing when it lands would play under a control the reader has since
 * moved on from. Every press increments `generation`; a response whose
 * generation is stale returns before it touches the audio element, and a stale
 * failure reports nothing (the newer press owns the state).
 *
 * DISMISSAL IS NOT A PRESS. A selection toolbar can be taken away - the reader
 * clicks away, presses Escape, drags a new highlight - and the audio it started
 * must not outlive the only control that owned it. `dismiss(key)` stops this
 * key's playback and CANCELS an in-flight fetch so its response can never
 * start playing for a dismissed subject (UX review round 1, U1). A superseded
 * response is still CACHED even when its playback is suppressed: the synthesis
 * was paid for the moment it was requested, and a later press of the same
 * words must replay it, not buy it a second time (agent review round 1,
 * MINOR-1).
 *
 * TWO PRESSES OF ONE KEY NEVER PAY TWICE (agent review round 2, MINOR-1): a
 * press that arrives while the same key's synthesis is still on the wire joins
 * that fetch instead of issuing a second billed request, and `heardKeys` marks
 * the keys playback has actually started for - the datum the resting label
 * reads beside the cache, so audio fetched but never heard (a cancelled press
 * whose response landed) is offered as `Speak aloud`, not as a `Replay` of an
 * experience that did not happen (UX round 2, U-r2-3).
 *
 * FAILED PRESSES ARE BILLING-VISIBLE and must never look like nothing
 * happened: the catch both records `error` (the store's own test surface) and
 * raises the app's one error channel, so every surface that presses this store
 * discloses a failure without a second implementation of the disclosure.
 *
 * THE CACHE IS CAPPED at {@link AUDIO_CACHE_LIMIT} entries. Audio is the
 * largest thing this store holds, and a conversation replays the same handful
 * of messages far more often than it replays twenty; the cap keeps a long
 * session from pinning every utterance it ever played. A hit refreshes the
 * entry's position, so the messages in use survive and the ones untouched the
 * longest are the ones evicted.
 *
 * THE OBJECT URL BELONGS TO THE ELEMENT. `currentUrl` is the URL the playing
 * element was built from, and stop/end/error revoke THAT URL - the previous
 * implementation rebuilt a fresh URL from the cached blob to revoke it, which
 * released nothing and leaked the one that was actually playing.
 *
 * THE ELEMENT BELONGS TO THE SHARED ENGINE (sound phase, 2026-10-17). Until
 * the generated-sound lane landed, this store built its own
 * `HTMLAudioElement` per press - and so did every audio widget, which is how
 * a TTS press and a playing sound could overlap, and how a transcript
 * re-render could take the playing element away with the row. The shared
 * engine (`audio-engine-store.ts`) now owns THE one element and the exclusivity
 * rule (any start stops whatever held it); this store keeps everything that is
 * speech's own - the fetch, the cache, the press order - and delegates playback
 * through `speechOwnerId(key)`. `audioElement` below is therefore the ENGINE's
 * element when a press owns it, kept so the surfaces and the store's tests can
 * ask which element a press used; the URL revocation remains here because the
 * URL was created here (the engine never creates or revokes one).
 */

import { createLocalOperatorClient } from "@shared/api/local-operator";
import { apiConfig } from "@shared/config";
import {
	SPEECH_FAILURE_DETAIL_PREFIX,
	isUnknownAgentSpeechRefusal,
	speechFailureCopy,
	speechPlaybackCopy,
} from "@shared/lib/speech-errors";
import { fetchSpeechAgentId } from "@shared/lib/speech-target";
import {
	registerVoiceSpeechLink,
	summarySpeechKeyOf,
} from "@shared/lib/voice-speech-link";
import { useAudioEngineStore } from "@shared/store/audio-engine-store";
import { showErrorToast } from "@shared/utils/toast-manager";
import { create } from "zustand";

/** How many utterances the audio cache keeps. See the file header. */
export const AUDIO_CACHE_LIMIT = 20;

/** How many keys the "played to its end" marks keep; a session's recent plays. */
export const PLAYED_KEYS_KEPT = 24;

/** The store key of a message's own words. */
export const messageSpeechKey = (messageId: string): string =>
	`msg:${messageId}`;

/**
 * The engine identity of one speech press.
 *
 * Speech shares the one audio engine with generated sound
 * (`audio-engine-store.ts`), so a TTS press and a sound player cannot play at
 * once: the engine's `play` stops whatever held the element. The prefix is what
 * lets `stopSpeech` stop SPEECH's playback without silencing a sound the reader
 * is listening to — "stop the reading" must not be a global mute.
 */
export const speechOwnerId = (key: string): string => `speech:${key}`;

/** Whether the engine's current owner is a speech press (see `stopSpeech`). */
const SPEECH_OWNER_PREFIX = "speech:";

/**
 * FNV-1a, 32-bit, lowercase hex. Non-cryptographic on purpose: the key only
 * has to separate two different utterances inside one conversation's cache,
 * and the full text stays the source of truth at press time.
 */
const fnv1a = (input: string): string => {
	let hash = 0x811c9dc5;
	for (let i = 0; i < input.length; i += 1) {
		hash ^= input.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0).toString(16).padStart(8, "0");
};

/**
 * The store key of a highlight read aloud. `scope` is the conversation (or
 * whatever string identifies the speaking context on the surface), and `text`
 * is the text as it will be sent - clip FIRST, so the key, the cache entry and
 * the request all describe the same characters.
 *
 * THE KEY COVERS TEXT AND SCOPE, NOTHING ELSE (agent review round 1, NIT-3,
 * scoped to documentation). Every other request parameter is fixed
 * server-side today - the daemon's route pins provider, voice and settings -
 * so two presses of the same words really are the same utterance. The day a
 * parameter gains a caller (the `language_code` on `AgentSpeechRequest` is
 * the one already plumbed), this key must grow a component for it: a cache
 * hit must never replay audio synthesised for a different language. The
 * 32-bit hash's collision surface (~1e-6 at a hundred distinct highlights in
 * one conversation) is accepted on the same round: a collision replays
 * another utterance within this scope, and the remedy - storing the text
 * beside the blob and comparing on a hit - is the upgrade this comment
 * reserves the place for.
 */
export const selectionSpeechKey = (scope: string, text: string): string =>
	`sel:${scope}:${fnv1a(text)}`;

/**
 * The relay call for one utterance, in the store's fetcher shape.
 *
 * A factory rather than a store method so surfaces with their own key (the
 * selection toolbars) can call `speak` directly and still share the one
 * request path - the desktop relay attaches the auth the renderer cannot
 * (`speech-api.ts`), and a second spelling of the call is how the two ends
 * drift.
 *
 * THE TWO ROUTES, AND WHICH ONE A PRESS TAKES (`@shared/lib/speech-target`
 * carries the full argument): the agent route is the more specific target, and
 * it is the daemon's own voice selection that runs on it (`determine_voice`
 * classifies the agent's name and description). A conversation with no binding
 * takes the agent-less route, which needs no registry entry and is therefore
 * always resolvable.
 *
 * `binding` IS THE CATALOGUE'S VALUE, NOT A REGISTRY ID - the two are different
 * namespaces, and this is the seam between them: the daemon publishes the
 * PROFILE name in the binding (the resolved launch target - `aida`, the name the
 * `aida` profile row carries), while the route resolves registry ids, so the
 * value is RESOLVED (`fetchSpeechAgentId`: the profile row's own `agent_id`, then
 * the agents registry by name, then the value read as an id) before any request
 * is aimed at it. Sending it verbatim is the defect this whole change exists to
 * close, in its second half, and it is measured: `POST /v1/agents/aida/speech`
 * answers 404 with the unknown-agent sentence where
 * `POST /v1/agents/1d9c4467-.../speech` resolves the agent.
 *
 * THE UNKNOWN-AGENT REFUSAL IS THE LAST RUNG. A binding can go stale between
 * the lookup and the call (the agent deleted, the daemon's config root moved),
 * and the daemon answers that with the unknown-agent sentence - a sentence whose
 * remedy is a DIFFERENT REQUEST, not a different attempt. So that one refusal
 * fails over to the agent-less route: the reader asked to hear the conversation,
 * not for an agent that happens to be spelled correctly, and every other refusal
 * (a credit gate, a rate limit, a transport failure) propagates untouched - the
 * toast must keep saying what actually went wrong.
 *
 * THE AGENT-LESS BODY NAMES NO MODEL AND NO VOICE, deliberately. The daemon owns
 * both for this route, the way `radient_client.create_speech` already omits them
 * when a caller named none ("the hub owns the speech model choice, and a caller
 * that named no voice must not have one invented client-side"), and a fallback
 * that invented a vendor model or a fixed voice would pin the product to a
 * provider's roster - the class of defect the agent route's alias-based voice
 * exists to avoid.
 *
 * THE ROUTE NEEDS `local-operator` #1922 TO SERVE THIS SHAPE; before it, the two
 * fields were required and the request answers 422 (which the relay renders as
 * the generic failure sentence - see the copy note on the fallback in the round-1
 * PR). #1922's head is `e4f8d9e8e` ("fix(tts): round-2 remediation - body-
 * classified refusals, credential-named copy, agent-less speech"), which makes
 * `model` and `voice` optional AS A PAIR: both absent selects the descriptor path,
 * and the legacy pass-through is untouched. Until it ships, a press on a
 * conversation with no role agent fails into the ordinary toast rather than
 * speaking; every bound conversation is unaffected, which is what this change
 * fixes.
 */
export const fetchSpeechFor =
	(binding: string | null, inputText: string) =>
	async (): Promise<Blob | null> => {
		const agentless = () => client.speech.create({ input: inputText });
		const agentId = await fetchSpeechAgentId(binding);
		if (agentId === null) return agentless();
		return client.speech
			.createForAgent(agentId, { input_text: inputText })
			.catch((error: unknown) => {
				if (!isUnknownAgentSpeechRefusal(error)) throw error;
				return agentless();
			});
	};

type SpeechState = {
	/** Utterances by key, most recently used last. Capped; see the header. */
	audioCache: Map<string, Blob>;
	/**
	 * The keys this session has actually HEARD - playback started for them at
	 * least once. The resting control's label reads this beside the cache: a
	 * response that arrived for a press the reader cancelled is cached (the
	 * synthesis was paid for) but was never heard, so offering `Replay speech`
	 * for it would name an experience that did not happen (UX round 2, U-r2-3).
	 */
	heardKeys: Set<string>;
	/** The key whose fetch is in flight, or null. */
	loadingKey: string | null;
	/** The key whose audio is playing, or null. */
	playingKey: string | null;
	/** The last failure, for the surfaces' own tests; the toast is the reader's. */
	error: string | null;
	/**
	 * The engine element this store's current press plays through, or null when
	 * no press owns it. Kept as the surfaces' (and the tests') handle on "which
	 * element is this press's" - see the header.
	 */
	audioElement: HTMLAudioElement | null;
	/** The object URL `audioElement` was built from. See the header. */
	currentUrl: string | null;
	/** The press order. See the header. */
	generation: number;
	/**
	 * HOW EACH KEY'S LAST PLAY ENDED, so a card's own Play reads "Spoken aloud"
	 * and "Spoken aloud · stopped early" after the audio is gone (design D4/D6):
	 * `finished` (the element reported `ended`), `stopped` (a Stop press, another
	 * player, or voice taking the floor) or `error` (the fetch or playback
	 * failed). A key absent here has never completed a play; a new press clears
	 * its entry. Bounded like the cache (`PLAYED_KEYS_KEPT`).
	 */
	keyOutcomes: Record<string, SpeechKeyOutcome>;
};

/** How one key's last speech-store play ended; see `keyOutcomes`. */
export type SpeechKeyOutcome = "finished" | "stopped" | "error";

type SpeechActions = {
	/**
	 * Speak `key`, fetching through `fetcher` on a cache miss - or joining the
	 * same key's in-flight fetch, when a press raced one that is still out.
	 *
	 * The primitive every surface ends at: message surfaces through
	 * `playSpeech`, selection surfaces directly with a `selectionSpeechKey`.
	 */
	speak: (key: string, fetcher: () => Promise<Blob | null>) => Promise<void>;
	stopSpeech: () => void;
	/**
	 * VOICE WINS OVER PLAY (design D6): the voice lane's own audio started, so
	 * whatever the speech store is loading or playing stops now - the fetch is
	 * cancelled (its key is not marked heard). A key that was PLAYING records
	 * outcome `stopped` so its card reads "Spoken aloud · stopped early"; one
	 * still loading records nothing (no sound was heard). Returns the key that
	 * was silenced, or null when nothing was.
	 */
	silenceForVoice: () => string | null;
	/**
	 * Abandon this key's press: stop it if it is playing, and cancel an
	 * in-flight fetch so its response cannot start playing for a subject the
	 * reader has dismissed. The fetched audio is still cached; see the header's
	 * dismissal paragraph.
	 */
	dismiss: (key: string) => void;
	/**
	 * A message's own words, under the message's key.
	 *
	 * The wrapper the message surfaces call (`canonical-transcript.tsx`'s answer
	 * row, the legacy strip): it only names the key and hands on the fetch, so
	 * every message press shares the selection surfaces' `speak` - one request
	 * path, one cache, one generation guard.
	 *
	 * `binding` is the conversation's catalogue binding - the daemon's own
	 * attachment key, a display NAME today - or `null` for a conversation with
	 * none; `fetchSpeechFor` resolves it to a registry id and owns what each of
	 * those means.
	 */
	playSpeech: (
		messageId: string,
		binding: string | null,
		inputText: string,
	) => Promise<void>;
};

const client = createLocalOperatorClient(apiConfig.baseUrl);

/** Record one key's last outcome, bounded oldest-first like the cache. */
const withOutcome = (
	outcomes: Record<string, SpeechKeyOutcome>,
	key: string,
	outcome: SpeechKeyOutcome,
): Record<string, SpeechKeyOutcome> => {
	const next = { ...outcomes };
	delete next[key];
	next[key] = outcome;
	const keys = Object.keys(next);
	for (const stale of keys.slice(
		0,
		Math.max(0, keys.length - PLAYED_KEYS_KEPT),
	))
		delete next[stale];
	return next;
};

/** Evict oldest-first until the cache is within the cap. */
const capCache = (cache: Map<string, Blob>): void => {
	while (cache.size > AUDIO_CACHE_LIMIT) {
		const oldest = cache.keys().next().value;
		if (oldest === undefined) return;
		cache.delete(oldest);
	}
};

/**
 * One in-flight fetch per key (agent review round 2, MINOR-1): a press that
 * arrives while this key's synthesis is still out AWAITS that promise instead
 * of issuing a second billed request for identical text.
 *
 * WHY THIS WINDOW EXISTS AT ALL: U2's cancel lets the response land and be
 * cached - the synthesis is paid the moment the request is issued - but the
 * cache is only written when it LANDS, so a reader who cancels a slow read
 * and then presses again after the cancel (the exact moment U2 creates) used
 * to miss the cache and pay for the same words twice. The entry is dropped
 * the instant it settles; after that the cache is the dedupe.
 *
 * Module scope beside `capCache` rather than store state: it is a fact about
 * requests currently on the wire, not something a surface renders, and no
 * action but `speak` reads it. `dismiss` deliberately does NOT clear it - the
 * whole point is that the abandoned press's synthesis is still joinable.
 */
const inflight = new Map<string, Promise<Blob | null>>();

const fetchOnce = (
	key: string,
	fetcher: () => Promise<Blob | null>,
): Promise<Blob | null> => {
	let pending = inflight.get(key);
	if (pending === undefined) {
		pending = fetcher().finally(() => {
			inflight.delete(key);
		});
		inflight.set(key, pending);
	}
	return pending;
};

export const useSpeechStore = create<SpeechState & SpeechActions>(
	(set, get) => ({
		audioCache: new Map(),
		heardKeys: new Set(),
		loadingKey: null,
		playingKey: null,
		error: null,
		audioElement: null,
		currentUrl: null,
		generation: 0,
		keyOutcomes: {},

		speak: async (key, fetcher) => {
			const generation = get().generation + 1;
			get().stopSpeech(); // Stop any currently playing audio
			const keyOutcomes = { ...get().keyOutcomes };
			delete keyOutcomes[key];
			set({ loadingKey: key, error: null, generation, keyOutcomes });

			try {
				let audioBlob = get().audioCache.get(key);

				if (audioBlob) {
					/*
					 * A hit refreshes the entry's place in the eviction order: the
					 * reader asking for these words again is exactly the signal that
					 * they, not the twentieth-oldest utterance, are worth keeping.
					 */
					const cache = new Map(get().audioCache);
					cache.delete(key);
					cache.set(key, audioBlob);
					set({ audioCache: cache });
				} else {
					/*
					 * `fetchOnce`, not `fetcher`, so a re-press that races this key's
					 * still-out response joins it rather than paying again (agent review
					 * round 2, MINOR-1).
					 */
					const fetched = await fetchOnce(key, fetcher);
					if (!fetched) {
						throw new Error(t("ui.common.errors.speech_no_audio"));
					}
					/*
					 * THE CACHE WRITE COMES FIRST, BEFORE THE PRESS-ORDER CHECK, and that
					 * order is the point: the synthesis was paid for the moment this fetch
					 * was issued, so a response that lost the press race (agent review
					 * round 1, MINOR-1 - this check used to sit above the write) must still
					 * be kept for a later replay. What the check suppresses is the PLAYBACK
					 * below, never the cache: the next press of these same words is a cache
					 * hit, not a second billed call.
					 */
					audioBlob = fetched;
					const cache = new Map(get().audioCache);
					cache.set(key, fetched);
					capCache(cache);
					set({ audioCache: cache });
					if (get().generation !== generation) return;
				}

				if (get().generation !== generation) return;

				/*
				 * PLAYBACK IS THE SHARED ENGINE'S JOB NOW. The store still owns what it
				 * always owned — the URL and its revocation — while the element, the
				 * exclusivity stop and the stale-start guard moved to
				 * `audio-engine-store.ts`: a generated sound playing in another row is
				 * stopped by this press (the engine's one element), and a TTS press is
				 * stopped by a sound's press, which is the overlap the one engine exists
				 * to end.
				 */
				const audioUrl = URL.createObjectURL(audioBlob);
				const owned = await useAudioEngineStore
					.getState()
					.play(speechOwnerId(key), audioUrl, {
						onEnded: () => {
							URL.revokeObjectURL(audioUrl);
							set((state) => {
								if (
									state.audioElement !== useAudioEngineStore.getState().element
								)
									return {};
								return {
									playingKey: null,
									audioElement: null,
									currentUrl: null,
									keyOutcomes: withOutcome(state.keyOutcomes, key, "finished"),
								};
							});
						},
						onError: () => {
							URL.revokeObjectURL(audioUrl);
							set((state) =>
								state.audioElement === useAudioEngineStore.getState().element
									? {
											error: t("ui.common.errors.audio_playback"),
											playingKey: null,
											audioElement: null,
											currentUrl: null,
											// So a card's own Play reads "Couldn't play the summary" +
											// Try again, as it does for a failed fetch, not "Play".
											keyOutcomes: withOutcome(state.keyOutcomes, key, "error"),
										}
									: {},
							);
							/*
							 * THE PLAYBACK HALF OF "NO SILENT FAILURES" (copy review round 1,
							 * C1), unchanged in the move to the shared engine: the element's
							 * own detail has no reader sentence, so the sentence is fixed and
							 * the detail stays in the console.
							 */
							console.error(
								`${SPEECH_FAILURE_DETAIL_PREFIX} playback failed for ${key}`,
							);
							showErrorToast(speechPlaybackCopy());
						},
					});
				/*
				 * `play()` is the last await before this press owns the element, so the
				 * generation is re-read here too: a press that arrived while the
				 * element was starting would otherwise be overwritten by this one's
				 * `playingKey` the moment the promise settles. The engine's own guard
				 * covers its slot; THIS guard covers the store's (a dismissal bumps
				 * it without touching the engine's).
				 */
				if (!owned || get().generation !== generation) {
					useAudioEngineStore.getState().stop(speechOwnerId(key));
					URL.revokeObjectURL(audioUrl);
					return;
				}
				/*
				 * Playback is starting, so from this press on the key is `heard` - the
				 * stamp that keeps the resting label honest for audio the reader never
				 * got to hear (UX round 2, U-r2-3).
				 */
				const heard = new Set(get().heardKeys);
				heard.add(key);
				set({
					playingKey: key,
					loadingKey: null,
					audioElement: useAudioEngineStore.getState().element,
					currentUrl: audioUrl,
					heardKeys: heard,
				});
			} catch (err) {
				if (get().generation !== generation) return;
				const errorMessage =
					err instanceof Error
						? err.message
						: t("ui.common.errors.speech_generation");
				set({
					error: errorMessage,
					loadingKey: null,
					keyOutcomes: withOutcome(get().keyOutcomes, key, "error"),
				});
				/*
				 * THE READER'S HALF OF A FAILED PRESS (`toast-manager`'s one channel,
				 * the same one `copyTarget` uses): whatever the surface, the failure
				 * is visible rather than a press that did nothing. `error` keeps the
				 * raw detail for the surfaces' own tests; the TOAST carries the
				 * designed sentence - the daemon's refusals verbatim, everything else
				 * mapped (`speech-errors.ts`) so a support diagnostic never reads as
				 * copy (UX round 1 U3 / copy round 1 C5).
				 */
				showErrorToast(speechFailureCopy(err));
			}
		},

		stopSpeech: () => {
			/*
			 * ONLY SPEECH'S OWN PLAYBACK, AND ONLY WHEN IT IS SPEECH'S. The shared
			 * engine may be holding a generated sound the reader is listening to, and
			 * "stop the reading" must not silence it; the owner prefix is how this
			 * press tells the two apart. `stopSpeech` is also the first act of every
			 * press (see `speak`), where the owner is whatever the previous press
			 * left behind — the same test covers both.
			 */
			const engine = useAudioEngineStore.getState();
			if (engine.ownerId?.startsWith(SPEECH_OWNER_PREFIX)) engine.stop();
			const { currentUrl } = get();
			/*
			 * Revoke the URL the element was actually built from. The previous
			 * spelling recomputed a URL from the cached blob and revoked THAT,
			 * which released nothing and left the playing URL alive.
			 */
			if (currentUrl) URL.revokeObjectURL(currentUrl);
			/*
			 * A KEY STOPPED WHILE PLAYING READS "stopped early" on its card (a Stop
			 * press, the speaker icon taking the floor, or voice starting): the
			 * outcome is recorded here, the one place every stop goes through.
			 */
			set((state) => ({
				playingKey: null,
				audioElement: null,
				currentUrl: null,
				keyOutcomes:
					state.playingKey === null
						? state.keyOutcomes
						: withOutcome(state.keyOutcomes, state.playingKey, "stopped"),
			}));
		},

		silenceForVoice: () => {
			const { loadingKey, playingKey, generation } = get();
			const key = playingKey ?? loadingKey;
			if (key === null) return null;
			if (loadingKey !== null) {
				// The request is abandoned: a response that lands is cached but must
				// not start playing over the voice that just took the floor.
				set({ generation: generation + 1, loadingKey: null });
			}
			/*
			 * "STOPPED EARLY" IS A CLAIM ABOUT AUDIO THAT WAS HEARD: only a key that was
			 * playing records it (`stopSpeech` does). A fetch abandoned before any sound leaves no outcome,
			 * so its card falls back to the idle Play instead of saying "Spoken aloud".
			 */
			if (playingKey !== null) get().stopSpeech(); // records `stopped`
			return key;
		},

		dismiss: (key) => {
			const { loadingKey, playingKey, generation } = get();
			/*
			 * CANCEL AN IN-FLIGHT FETCH, do not await it: bumping the generation
			 * makes the response stale so it can never start playing for a subject
			 * the reader has dismissed (UX review round 1, U1's in-flight half), and
			 * clearing the slot now returns the control to resting immediately. The
			 * response still lands and is still cached - the synthesis is paid either
			 * way, and `speak`'s own comment owns that rule.
			 */
			if (loadingKey === key) {
				set({ generation: generation + 1, loadingKey: null });
			}
			if (playingKey === key) {
				get().stopSpeech();
			}
		},

		playSpeech: async (messageId, binding, inputText) => {
			await get().speak(
				messageSpeechKey(messageId),
				fetchSpeechFor(binding, inputText),
			);
		},
	}),
);

/*
 * THE SPEECH SIDE OF THE VOICE/SPEECH SEAM (design D6): voice audio starting
 * silences this player, and the voice queue's dedupe asks whether a message was
 * already read through the card's Play. Registered here, the one module that
 * owns this store, so a bundle holding only the controller sees a no-op.
 */
registerVoiceSpeechLink({
	silenceForVoice: () => {
		useSpeechStore.getState().silenceForVoice();
	},
	summaryPlayed: (messageId) => {
		const key = summarySpeechKeyOf(messageId);
		if (key === undefined) return false;
		const state = useSpeechStore.getState();
		return (
			state.playingKey === key ||
			state.loadingKey === key ||
			state.keyOutcomes[key] === "finished"
		);
	},
});
