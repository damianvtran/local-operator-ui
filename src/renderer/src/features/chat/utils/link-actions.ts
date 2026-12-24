/**
 * What a link in a transcript points at, and what may be done with it.
 *
 * Two rules with a right answer live here rather than in the components, for the
 * same reason `quote-model.ts` and `transcript-rows.ts` do: they are asserted
 * directly (`scripts/link-actions.test.mjs`) instead of being read off a frame.
 *
 * 1. **Classification.** A link's href is a URL, a local path, or something else
 *    entirely (a `mailto:`, an unknown scheme, a relative token markdown
 *    captured). Only the first two get the new affordances; everything else keeps
 *    exactly the behaviour it had, which is why "something else" is a case here
 *    rather than a default that quietly inherits the new one.
 * 2. **The matrix.** Which buttons a link's toolbar shows is a function of the
 *    probe's answer and of whether the pane has a canvas to put the path in, and
 *    the states are not variations on one: a canvas-openable FILE gets `Open in
 *    canvas`, `Open in default app` and `Open folder`, a file type with no viewer
 *    keeps `Open` (the OS) and `Open folder`, a DIRECTORY gets Open and no folder
 *    (a Finder reveal of a directory is a no-op on macOS), and a missing path
 *    gets neither — a press that would silently do nothing is the thing this
 *    matrix exists to prevent, so the missing case states the reason instead.
 * 3. **The click.** Whether a press on an anchor opens anything is a function of
 *    the target's kind, of whether the reader is dragging a highlight over it,
 *    and of whether the pane can show it (`clickDecision`), which is the ONE
 *    place the anchor's two traps are decided — asserted directly, because
 *    neither can be read off a frame.
 *
 * ## Where a `%` is decoded, and why it is decoded here
 *
 * THE ANCHOR'S HREF ARRIVES PERCENT-ENCODED, and this module is the one place
 * that undoes it. The mdast keeps a link destination verbatim — for a detected
 * path it is already the DECODED path, because `link-grammar.ts` parses the
 * `file://` form through `new URL` — but react-markdown runs the destination
 * through `remark-rehype`'s `normalizeUri` on the way to hast, which encodes
 * every character a URI may not carry literally. So `/tmp/a b.txt` reaches this
 * module as `/tmp/a%20b.txt`, and the reader's own screenshot
 * `Screenshot 2026-09-17 at 10.14.02.png` reaches it as `%20`s.
 *
 * That encoding is invisible in a browser (the address bar re-encodes), but it is
 * not invisible to a filesystem: `shell.openPath` takes a PATH, so the encoded
 * string opened nothing, and Copy copied a string that named no file. QA measured
 * it end to end (`{"ok":false,…,"error":"Failed to open path"}`) on the story's
 * own `file://` fixture.
 *
 * So decoding belongs HERE and nowhere else: this is the boundary where a
 * rendered href becomes the thing the app acts on, and a second decode down the
 * line would break exactly the paths whose names contain a literal `%` (the
 * encoder wrote `%25`, so one decode — and only one — restores it).
 * `link-grammar.ts` decodes too, because a `file://` URL has its own `%`-escapes
 * to undo before this module ever sees it; a path that has been through both is
 * decoded once in each layer, never twice in one.
 *
 * Pure except for the probe cache, which is module-level on purpose: a row
 * re-renders per delta while a turn streams, so a per-row probe would be a stat
 * storm, and `probe-files` caps its batch at `MAX_PROBE_PATHS` anyway. The cache
 * is keyed by the SPELLING the transcript wrote - `~/x` and `/Users/you/x` are
 * two keys for one file, and that is the right granularity here: the toolbar
 * acts on the string the reader is looking at.
 *
 * THE CACHE HAS TWO READERS, and the second one is why `evidenceFor` lives here
 * rather than in the grammar. The toolbar reads it to choose its buttons; the
 * linkifier reads it - through the injected oracle `link-grammar.ts` accepts -
 * to decide whether an extensionless token is a link AT ALL, because a slash
 * command and a directory are the same shape to a scanner and only the disk
 * tells them apart. One cache, one `resetProbeCache`, and no second "does it
 * exist" knowledge in the renderer.
 *
 * Nothing here reads `window` or the DOM; the caller injects the probe function,
 * which is what lets the whole matrix be asserted without an Electron process.
 */

import { isolateLtr, t } from "@shared/i18n";
import { type TargetEvidence, normalizeFileUrl } from "./link-grammar";
import {
	MAX_EAGER_READ_BYTES,
	READ_ENCODING,
	viewerFor,
} from "./viewer-routing";

export type LinkKind = "url" | "file" | "other";

export type LinkTarget = {
	kind: LinkKind;
	/** The URL as written, or the local path (never a `file://` URL). */
	target: string;
};

/** An `http(s)` href. The only scheme this app opens in a browser. */
const HTTP_HREF = /^https?:\/\//i;

/** A `file://` href, which the app writes and a hand-written link may contain. */
const FILE_HREF = /^file:\/\//i;

/**
 * A percent-encoded href, undone once so the app acts on the path it names.
 *
 * FAIL-SAFE, never throwing: `decodeURIComponent` throws a `URIError` on a lone
 * `%` or a malformed escape, and `50% off/notes.txt` is a legal file name that
 * the encoder leaves alone (a `%` not followed by two hex digits is not an
 * escape). The literal is then the right answer, because the string the reader
 * wrote IS the path. Measured against the four shapes this has to survive:
 * `%20` (a space), `%25` (a literal `%`), `%C3%A9` (a non-ASCII name) and a
 * malformed `%2` (left verbatim).
 */
export const decodeHrefPath = (href: string): string => {
	try {
		return decodeURIComponent(href);
	} catch {
		return href;
	}
};

/**
 * What an href names, from its shape alone.
 *
 * Deliberately shape-based rather than provenance-based: the linkifier's own
 * anchors and a hand-written `[report](/Users/you/report.xlsx)` are the same
 * kind of thing to a reader, and giving them different behaviour would be a
 * distinction nobody can see. What the SHAPE cannot answer - "does this exist" -
 * is the probe's job, not this function's.
 *
 * Returns `null` for a missing href; `other` for anything else, including the
 * relative token markdown happily captures (`notes.md`) and a scheme this app
 * has no business opening.
 */
export function classifyHref(
	href: string | null | undefined,
): LinkTarget | null {
	if (!href) return null;
	if (HTTP_HREF.test(href)) return { kind: "url", target: href };
	if (FILE_HREF.test(href)) {
		const path = normalizeFileUrl(href);
		/*
		 * A `file://` URL that does not parse as one local path is NOT
		 * downgraded to a plain path: `file://other-host/share` names another
		 * machine's share, and opening it would be a press that fails inside
		 * Finder. `other` keeps it exactly as inert as it was.
		 */
		return path
			? { kind: "file", target: path }
			: { kind: "other", target: href };
	}
	/*
	 * `~` and `/` are the two roots this app can resolve without guessing.
	 * Everything else - `notes.md`, `./x`, `ftp://…`, `mailto:…` - is `other`.
	 */
	if (href.startsWith("/") || href.startsWith("~/")) {
		/*
		 * The plain-path branch is where a detected link arrives, so it is where the
		 * rendering layer's percent-encoding is undone — see the module header. One
		 * value, used by the anchor's href, Copy, Open, Open folder, the probe and the
		 * reveal.
		 */
		return { kind: "file", target: decodeHrefPath(href) };
	}
	return { kind: "other", target: href };
}

/**
 * What a press on a rendered anchor does, decided in ONE place.
 *
 * `markdown-renderer.tsx`'s anchor carries two traps whose removal no frame can
 * show and no other suite can catch (`scripts/chat-link-affordances.test.mjs`
 * mounts the anchor and asserts this answer instead of reading it off a still):
 *
 * 1. **`preventDefault()` on every file target** is mandatory rather than
 *    defensive. Nothing in this app guards same-window navigation - there is no
 *    `will-navigate` handler - so the default would replace the app's own window
 *    with a file the reader cannot navigate back from. It is also what makes the
 *    hand-written `[report](file:///tmp/a.pdf)` case work: with `file:` preserved
 *    by `MarkdownRenderer`'s own `urlTransform`, letting the default through would
 *    navigate the window.
 * 2. **The drag-select guard.** `mousedown` and `mouseup` inside one anchor fire
 *    `click`, so a drag that began inside a link and released inside it IS a click
 *    as far as the browser is concerned - and without this a drag over a file link
 *    would launch an application mid-gesture. `hold` is that state: the default is
 *    still cancelled, and nothing is launched.
 *
 * `browse` is "this app has nothing to add": a URL keeps the `target="_blank"`
 * path it already had into `setWindowOpenHandler` (and a highlight over a URL does
 * NOT stop that click, which is the behaviour it had before this change - stated
 * rather than silently tightened), and `other` is left entirely alone, which is
 * what "do not disrupt links markdown already captured" means in code. The old
 * `shouldOpenOnClick` predicate is folded in here rather than kept beside it: one
 * question, one answer.
 */
export type ClickOutcome =
	/** Cancel the default and open the path in the pane's own canvas. */
	| "canvas"
	/** Cancel the default and open the local path in the OS's own application. */
	| "open"
	/** Cancel the default and do nothing: the reader is selecting, not pressing. */
	| "hold"
	/** Leave the anchor's own behaviour to the browser. */
	| "browse";

/**
 * What a press on an anchor does, in one place.
 *
 * `canOpenInCanvas` is the caller's answer to "is there a canvas that can show
 * this path", and it is the caller's because both halves of it are facts about
 * the surface rather than about the target: whether a pane identity is in reach
 * (the context, `null` everywhere there is no chat pane) and whether the app has
 * a viewer for the type (`viewerFor`'s `null`, which is the ONE definition of
 * "the canvas can show this"). `opensInCanvas` in `open-in-canvas.ts` answers
 * both together, so the anchor and the toolbar cannot disagree about it.
 *
 * The decision is where the two behaviours part: a canvas-openable path goes to
 * the pane, and every other local path - a directory, a `.zip`, a type with no
 * viewer, and every path on a surface with no pane - keeps exactly the OS
 * hand-off it had before the canvas had a say.
 */
export function clickDecision(input: {
	kind: LinkKind;
	/** Whether the reader's live highlight touches this anchor. */
	hasHighlight: boolean;
	/** Whether a pane in reach has a viewer for this target's type. */
	canOpenInCanvas: boolean;
}): ClickOutcome {
	if (input.kind !== "file") return "browse";
	if (input.hasHighlight) return "hold";
	return input.canOpenInCanvas ? "canvas" : "open";
}

/**
 * The probe's answer for one path, or `null` when nothing is known yet.
 *
 * THE RESOLVED PATH IS PART OF THE ANSWER rather than a convenience, because it
 * is this app's document IDENTITY: `canvas-document.ts` states the rule (the
 * store dedupes by `id`) and the Files panel's own tile is rewritten to
 * `result.resolved` for exactly that reason (`use-mentioned-files.ts`). A press
 * that opened `~/workspace/x/report.xlsx` while the tile for the same file was
 * `/Users/…/x/report.xlsx` would put two tabs on one file, so the press needs
 * the resolved string - and the answer already carries it, where asking again
 * would cost a second round trip on the one path the reader is waiting on.
 *
 * `sizeBytes`/`mtimeMs` come from the same answer and are what make a document
 * the probe knows about a STATABLE document rather than a pointer: the size is
 * what stops an eager read from putting a multi-megabyte string into a
 * `localStorage`-persisted store, and the mtime is the freshness baseline the
 * canvas compares a later probe against.
 */
export type ProbedTarget = {
	exists: boolean;
	isFile: boolean;
	/** The path this spelling resolved to: the document's `id` and `path`. */
	resolved: string;
	/** Size in bytes, `null` when the probe could not stat a file. */
	sizeBytes: number | null;
	/** mtime in ms since epoch, `null` likewise. */
	mtimeMs: number | null;
} | null;

/** `window.api.probeFiles`, narrowed to what this module needs. */
export type ProbeFunction = (paths: string[]) => Promise<
	readonly {
		exists: boolean;
		isFile: boolean;
		resolved?: string;
		sizeBytes?: number | null;
		mtimeMs?: number | null;
		/**
		 * Present when the probe could not answer - a deadline under load, a
		 * stale mount. The answer is UNKNOWN rather than missing, and this
		 * module leaves such a spelling uncached (remediation round 1, R1-2;
		 * QA round 1, Q1).
		 */
		error?: string;
	}[]
>;

/*
 * The session's answers. A negative is cached too (the file may be created
 * later, and `use-mentioned-files` covers that case for the Files panel with a
 * growth trigger); here there are two recoveries: the click that failed, which
 * forgets the entry and re-probes rather than leaving the reader with a stale
 * "No file", and a NEW message naming the spelling (`claimFirstScan` below).
 * A FAULT is not an answer and is never cached at all - see the `error` arm in
 * `probeTargets` below.
 */
const probeCache = new Map<string, ProbedTarget>();

/**
 * Every document the transcript has pre-scanned this session, so a REMOUNT of a
 * row is told apart from a NEW row (round 2, review R2-1).
 *
 * WHY. A listed name links only on the disk's "exists", so an agent that writes
 * `Writing to ~/out/:` + names BEFORE its tool runs caches a negative for each
 * name, and the final report listing the same names - mounted after the files
 * were written - used to read that negative and stay plain for the rest of the
 * session. A new message naming a spelling is the event that says the answer
 * may have moved, so the first scan of a document re-asks the negatives among
 * its suspects; the answer lands through `notifyProbes`, which re-renders the
 * EARLIER row too.
 *
 * WHY NOT A TTL. A tool that writes in two seconds puts the report inside any
 * TTL short enough to matter, and a TTL short enough to cover it re-asks on
 * every virtualized remount - up to `probeFiles` 79 batches for one long
 * listing on each scroll (review R2-3's measurement). Keyed on the document,
 * a re-ask costs one stat per negative per NEW message, never per render or
 * per scroll. An earlier row whose files appear with no later message naming
 * them stays plain: the accepted false negative recorded in
 * `markdown-renderer.tsx`'s `useLinkEvidence`.
 *
 * BOUNDED. Cleared when it reaches `SCANNED_LIMIT` documents: the cost of the
 * clear is one extra ask round for negatives in the rows mounted after it,
 * which `probeTargets`'s dedupe and batching already bound.
 */
const scannedDocuments = new Set<string>();
const SCANNED_LIMIT = 4096;

/**
 * True exactly once per distinct document per session: the caller is the first
 * scan of it, so its cached negatives are worth asking again.
 *
 * `document` is an IDENTITY, not merely text (round 3, review R3-3b): the
 * transcript passes the record id with the content, so a later message whose
 * text is byte-identical to an earlier one is still a new document and still
 * re-checks once, while a virtualized remount of the same record is not. A
 * surface with no record id falls back to the text alone, and a byte-identical
 * second document there is the accepted false negative recorded beside the
 * plain-until-known one in `markdown-renderer.tsx`.
 */
export const claimFirstScan = (document: string): boolean => {
	if (scannedDocuments.has(document)) return false;
	if (scannedDocuments.size >= SCANNED_LIMIT) scannedDocuments.clear();
	scannedDocuments.add(document);
	return true;
};

/** What is known about a target, or `undefined` when it has not been asked. */
export const probeStateFor = (target: string): ProbedTarget | undefined =>
	probeCache.get(target);

/** Drop what was known, so the next reveal asks again. */
export const forgetProbe = (target: string): void => {
	probeCache.delete(target);
};

/**
 * Drop EVERYTHING that was known.
 *
 * For a surface that swaps the probe mid-session and must not inherit answers
 * from the one before it: the story that photographs the "No file at …" strip
 * installs a `probeFiles` stub that answers `exists: false`, and without this it
 * could inherit the optimistic or existing-file answer a previous story's reveal
 * cached for the same spelling. Not part of the app's own flow - the app's
 * recovery is `forgetProbe` on the click that failed.
 */
export const resetProbeCache = (): void => {
	probeCache.clear();
	scannedDocuments.clear();
};

/**
 * Ask about one target, once per session, and cache the answer.
 *
 * `ask` is optional because the preload is absent outside Electron (Storybook,
 * browser development), and the absence is OPTIMISTIC rather than pessimistic:
 * with no way to stat, the toolbar offers the full matrix and a press that turns
 * out to be impossible reports itself, which is a better story than a strip that
 * disables Open for a file that is plainly right there on the reader's screen.
 *
 * A throwing probe is left uncached and unanswered for the same reason
 * `use-mentioned-files` leaves its tiles unmarked: a stat that failed says
 * nothing about whether the file exists.
 *
 * This is now a one-target call into `probeTargets`, and that is the point: the
 * toolbar's `ask once, cache forever` rule and the transcript's batched
 * pre-scan are ONE implementation with one cache, so a spelling asked by a row
 * and then hovered does not pay two stats, and the toolbar's call site does not
 * change shape.
 */
export async function probeTarget(
	target: string,
	ask: ProbeFunction | undefined,
): Promise<void> {
	return probeTargets([target], ask, 1);
}

/**
 * Everything the session has been told about one spelling, as `TargetEvidence`.
 *
 * WHAT THE GRAMMAR ASKS. `link-grammar.ts` holds no bridge to the disk - it is
 * pure and runs under `node --test` - so it takes this function as an injected
 * oracle (`TargetPolicy.evidence`) and asks it only about the tokens whose SHAPE
 * cannot answer the question (`isAmbiguousCandidate`). This is the second reader
 * of `probeCache`, and it is beside the cache rather than in the grammar because
 * the toolbar already fills that cache: a spelling the reader hovered is
 * answered from it, and a spelling nothing has asked about answers "unknown" -
 * which the gate REFUSES, so an unprobed token renders as plain text.
 *
 * This module stays `window`-free: the caller unwraps `window.api.probeFiles`,
 * exactly as `probeTarget` already required.
 */
export const evidenceFor = (target: string): TargetEvidence => {
	const known = probeCache.get(target);
	/*
	 * The truthiness test is the whole check, and its rationale has to be true:
	 * `probeCache` is only ever WRITTEN with an object (`probeTargets`'s set, below),
	 * so the value observed here is `undefined` until an answer lands - `null` is
	 * `probeStateFor`'s pre-existing spelling for "nothing is known yet" on the
	 * TOOLBAR's side and this map never holds it (round 1, review R1-7). Either way
	 * an entry nobody wrote is not evidence about the disk, so both answer `unknown`
	 * and the grammar's gate REFUSES it.
	 */
	if (!known) return "unknown";
	return known.exists ? "exists" : "missing";
};

/**
 * Who wants to know when an answer LANDS, and which spellings it was about.
 *
 * The transcript's rows are `memo()`'d and take no prop for this - see
 * `markdown-renderer.tsx`'s `useLinkEvidence` - so the component that asked
 * subscribes here and re-renders on its own state bump when its own suspect
 * list moved. Module-level, like `probeCache`, because there is one session's
 * worth of answers and one set of askers.
 *
 * The payload is the spellings that LANDED in that step, not every suspect that
 * was asked for: a row armed on three tokens and waiting for one has no reason
 * to re-parse when the other two come back, and a chunk that threw landed
 * nothing at all.
 */
const probeListeners = new Set<(landed: readonly string[]) => void>();

/** Listen for landed answers. The returned function unsubscribes. */
export const subscribeProbes = (
	listener: (landed: readonly string[]) => void,
): (() => void) => {
	probeListeners.add(listener);
	return () => {
		probeListeners.delete(listener);
	};
};

const notifyProbes = (landed: readonly string[]): void => {
	for (const listener of probeListeners) listener(landed);
};

/**
 * The spellings with an ask in flight, so two askers of one token cost one stat.
 *
 * `probeCache` alone cannot do this: it is written when the answer ARRIVES, so
 * two rows painting in the same frame - both carrying `/tmp` - would both see a
 * cold cache and both ask. That is the one shape the transcript can produce in
 * bulk, and main stats SYNCHRONOUSLY on its own event loop (`src/main/index.ts`),
 * so a duplicate batch is an app-wide stall rather than one row's delay.
 *
 * A failed chunk clears its entries here (`finally`), so the next asker retries
 * rather than inheriting a permanently in-flight token.
 */
const inFlightProbes = new Map<string, Promise<void>>();

/**
 * Whether an answer CHANGES what the session knew (round 3, review R3-1).
 *
 * Only a change is announced to `subscribeProbes`: a re-check that comes back
 * "still missing" is the common case (`/health`, `/new`, a not-yet-created
 * `~/out/`), and announcing it re-rendered EVERY mounted row naming that
 * spelling on every new message that named it - 101 rows on the 101st message,
 * 5,151 re-renders over the session, each a full react-markdown parse. A row's
 * render reads only `exists` (`evidenceFor`) and the toolbar reads `isFile`,
 * so those two are what "changed" means; the asking row still repaints itself
 * from its own `.then`.
 */
const answerChanged = (
	prior: ProbedTarget | undefined,
	next: NonNullable<ProbedTarget>,
): boolean =>
	!prior || prior.exists !== next.exists || prior.isFile !== next.isFile;

/**
 * Ask about many targets in `maxBatch`-sized sequential chunks.
 *
 * Deduped three ways (input order, `probeCache`, the in-flight set), asked in
 * order, and each chunk's answers cached as they land so a NOTIFY arrives per
 * chunk rather than once at the end - a row holding one token does not wait for
 * another row's hundred.
 *
 * `maxBatch` is a PARAMETER rather than an import of `MAX_PROBE_PATHS` on
 * purpose: this module is bundled by a bare `node --test` file
 * (`scripts/link-actions.test.mjs`), and importing `desktop-contract` would drag
 * zod in behind it. The renderer passes `MAX_PROBE_PATHS` (64) - the bound main
 * enforces - and the toolbar's one-target call passes 1.
 *
 * A chunk that throws warns ONCE per call and is left uncached: a stat that
 * failed says nothing about whether the file exists, and a second warning for a
 * second bad chunk is noise about one broken bridge.
 *
 * `recheckMissing` asks again about spellings cached as MISSING (never about
 * an "exists", which stays cached as before); the in-flight set still dedupes
 * it. Only a document's first scan passes it (`claimFirstScan`).
 *
 * A RE-CHECK IS NEVER SPENT WITHOUT AN ASK (round 3, review R3-3a). A spelling
 * already in flight when a new document re-checks it was asked BEFORE that
 * document existed - possibly before the tool wrote the file - so its answer
 * may be the stale "missing" the re-check exists to replace. Skipping it (the
 * round-2 dedupe) consumed the document's one re-check with nothing sent:
 * with 50 ms of probe latency both rows stayed plain while the file existed.
 * Such a spelling now waits for that flight and, if it landed missing, is
 * asked once more. That second pass does not defer again: any flight it meets
 * started after this document mounted, so its answer is already fresh for it,
 * and twenty documents waiting on one flight still cost one extra ask.
 */
export async function probeTargets(
	targets: readonly string[],
	ask: ProbeFunction | undefined,
	maxBatch: number,
	recheckMissing = false,
	deferInFlight = recheckMissing,
): Promise<void> {
	/*
	 * No bridge is not an error: Storybook and browser development have none, and
	 * the callers depend on this returning rather than throwing so their own
	 * effects stay quiet. Every spelling stays `unknown`, which the grammar's gate
	 * refuses, so nothing is rendered as a claim about the disk.
	 */
	if (!ask) return;
	const size = maxBatch > 0 ? Math.floor(maxBatch) : 1;
	const seen = new Set<string>();
	const wanted: string[] = [];
	const stale: string[] = [];
	const flights = new Set<Promise<void>>();
	for (const target of targets) {
		if (seen.has(target)) continue;
		seen.add(target);
		const flight = inFlightProbes.get(target);
		if (flight) {
			if (deferInFlight) {
				stale.push(target);
				flights.add(flight);
			}
			continue;
		}
		const known = probeCache.get(target);
		if (known && (known.exists || !recheckMissing)) continue;
		wanted.push(target);
	}
	if (wanted.length > 0) {
		const flight = askInChunks(wanted, ask, size);
		for (const target of wanted) inFlightProbes.set(target, flight);
		await flight;
	}
	if (stale.length === 0) return;
	await Promise.all(flights);
	await probeTargets(stale, ask, maxBatch, true, false);
}

/**
 * The asking half of `probeTargets`: `wanted` in sequential chunks, each
 * chunk's answers cached and the CHANGED ones announced as they land. It never
 * rejects - a throwing chunk is warned about and left uncached - because its
 * promise is what a deferred re-check awaits (`inFlightProbes`).
 */
async function askInChunks(
	wanted: readonly string[],
	ask: ProbeFunction,
	size: number,
): Promise<void> {
	let warned = false;
	for (let at = 0; at < wanted.length; at += size) {
		const chunk = wanted.slice(at, at + size);
		try {
			const answers = await ask(chunk);
			const landed: string[] = [];
			chunk.forEach((target, index) => {
				const answer = answers[index];
				if (!answer) return;
				/*
				 * A FAULT IS NOT A NEGATIVE (remediation round 1, R1-2; QA round 1,
				 * Q1). A probe that could not answer - a deadline under load, a
				 * stale mount - leaves the spelling UNKNOWN, exactly as a throwing
				 * chunk leaves it, rather than caching `exists: false` as a fact: the
				 * toolbar's null state offers its full matrix instead of a "No file
				 * at ..." strip, and the next ask (a reveal, a re-render) re-probes
				 * rather than reading a lie.
				 */
				if (answer.error !== undefined) return;
				const prior = probeCache.get(target);
				const next: NonNullable<ProbedTarget> = {
					exists: answer.exists,
					isFile: answer.isFile,
					/*
					 * These three are upstream's (its own inline body wrote them before this
					 * branch made the toolbar's one-target probe call into this batched path), and
					 * the fold that merged the two implementations keeps them: the canvas opens the
					 * RESOLVED path, so dropping them here would read as a working probe and a
					 * broken Open.
					 */
					resolved: answer.resolved ?? target,
					sizeBytes: answer.sizeBytes ?? null,
					mtimeMs: answer.mtimeMs ?? null,
				};
				probeCache.set(target, next);
				if (answerChanged(prior, next)) landed.push(target);
			});
			if (landed.length > 0) notifyProbes(landed);
		} catch (error) {
			if (!warned) {
				console.warn("probe-files failed:", error);
				warned = true;
			}
		} finally {
			for (const target of chunk) inFlightProbes.delete(target);
		}
	}
}

/**
 * The attribute every anchor this app owns carries, and what it names.
 *
 * The transcript's toolbar finds its subject by asking the EVENT's target what
 * it is inside (`closest(LINK_TARGET_SELECTOR)`), which is why the marker is on
 * the anchor rather than on a wrapper: a hover over the link's own text and a
 * hover over its padding are the same link, and one of them would miss a
 * wrapper's boundary.
 */
export const LINK_TARGET_ATTR = "data-lo-kind";

/**
 * The attribute carrying the target itself, as `classifyHref` resolved it.
 *
 * One name rather than a literal in every reader: the anchor writes it
 * (`markdown-renderer.tsx`) and three places read it - the toolbar's own subject
 * (`link-toolkit.tsx`), the anchor's click handler, and the story fixture that
 * finds a link by what it names.
 */
export const LINK_TARGET_PATH_ATTR = "data-lo-target";

export const LINK_TARGET_SELECTOR = `[${LINK_TARGET_ATTR}]`;

/**
 * The link toolbar's own marker, on top of the `QUOTE_TOOLKIT_ATTR` its shell
 * shares on the transcript.
 *
 * Shared with the quote control's attr because that attribute is what keeps a
 * dragged-over control out of a quote (`quote-model.ts`) - one attribute, one
 * meaning, and a toolbar that joined a quote would be the defect that comment
 * describes. This second name is what the keyboard path uses to find the
 * toolbar's own buttons, which the shared attribute cannot express - and it is
 * the hook both strips hang their subject logic on (the transcript's
 * `use-link-subject.ts` and the canvas editor's `canvas-link-toolbar.tsx`), so
 * it lives here rather than in either surface's own module.
 */
export const LINK_TOOLBAR_ATTR = "data-lo-link-toolbar";

/**
 * How long the pointer must rest on a link before its toolbar is raised.
 *
 * 120ms: long enough that a sweep across a paragraph does not raise a strip per
 * path it crosses, short enough to read as the same gesture as the pointer
 * arriving. It is deliberately NOT the tooltip's 400-700ms - a tooltip explains, a
 * toolbar acts, and the reader who has rested on a link wants the buttons.
 *
 * One constant for both strips: the transcript's link toolbar and the canvas
 * editor's hover strip raise on the same gesture, and two timings for one
 * gesture would be a difference a reader could feel but not attribute.
 */
export const HOVER_DWELL_MS = 120;

/** The link an endpoint of the reader's highlight sits in, if any. */
const linkAncestorOf = (node: Node): Element | null => {
	const host =
		node.nodeType === Node.ELEMENT_NODE
			? (node as Element)
			: node.parentElement;
	return host?.closest(LINK_TARGET_SELECTOR) ?? null;
};

/**
 * The link the reader's highlight lies WHOLLY inside, or `null` for every other
 * shape.
 *
 * One rule, and it is deliberately the suspicious direction: BOTH endpoints have
 * to sit in the SAME link, or the answer is no. A highlight that starts in one
 * link and ends in another, one that spans a link and the prose beside it, one
 * that ends on a toolbar, and a collapsed caret all answer `null` - so the caller
 * that uses this to choose WHICH control to raise falls back to the turn's own
 * Quote control, and never to a quote attributed to a link that only half the
 * highlight came from. A wrong "yes" here is a misattributed quote, which is the
 * class of defect `quote-model.ts` spends its comments preventing; a wrong "no"
 * costs one extra press.
 *
 * Read lazily (`window`, `Node`) so this module stays importable by a node test,
 * which is where its boundaries are asserted.
 */
export function selectionLink(): Element | null {
	const range = highlightRange();
	if (!range) return null;
	const start = linkAncestorOf(range.startContainer);
	const end = linkAncestorOf(range.endContainer);
	if (!start || start !== end) return null;
	return start;
}

/** The reader's live range, or `null` when there is no highlight to speak of. */
function highlightRange(): Range | null {
	const selection = window.getSelection();
	if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
		return null;
	}
	return selection.getRangeAt(0);
}

/**
 * Whether the reader has a highlight at all, of any shape.
 *
 * The distinction the toolbar's state machine needs: "no highlight, so the
 * pointer decides the subject" and "a highlight I cannot attribute to one link, so
 * nothing does" are the same answer from `selectionWhollyWithin` and must not be.
 */
export const hasHighlight = (): boolean => highlightRange() !== null;

/**
 * Whether the reader's highlight lies wholly inside this one link.
 *
 * This is the link toolbar's `quotable`: it is why the toolbar offers Quote when
 * the reader has highlighted part or all of a link, and why it does not when the
 * highlight merely passes through one. `false` for "no highlight", for a
 * highlight somewhere else, and for every spanning shape above.
 */
export const selectionWhollyWithin = (link: Element | null): boolean =>
	link !== null && selectionLink() === link;

/**
 * The link the reader's highlight lies wholly inside AND that lives in this turn,
 * or `null`.
 *
 * The turn test is not decoration: the toolbar is scoped to the turn that owns
 * the words, and a highlight that begins in one row and ends inside a link in the
 * next would otherwise be claimed by a toolbar in a row the reader did not start
 * in.
 */
export function selectionLinkIn(turn: HTMLElement | null): Element | null {
	const link = selectionLink();
	if (!link || !turn) return null;
	return turn.contains(link) ? link : null;
}

export type LinkActionId =
	| "quote"
	| "copy"
	| "open"
	/* The OS hand-off, offered BESIDE the canvas action rather than instead of it. */
	| "open-default"
	| "open-folder";
export type LinkAction = {
	id: LinkActionId;
	/** Sentence case, and the tooltip and the accessible name together. */
	label: string;
};

export type LinkToolbarModel = {
	/** In visual order. Quote is first when it is offered; see `linkToolbarModel`. */
	actions: LinkAction[];
	/**
	 * Why an action is missing, in one sentence, or `null` when nothing is.
	 *
	 * This is the half of the missing-file case that a disabled button cannot
	 * carry: the reader is told the path names nothing rather than left to
	 * conclude the app is broken.
	 */
	note: string | null;
	/**
	 * The same reason with the path SPELLED OUT, for the tooltip and the accessible
	 * name, which have the room `note` does not. Equal to `note` whenever nothing
	 * was shortened. See `missingNote`.
	 */
	noteTitle: string | null;
	/** The strip's own accessible name: what these actions are actions ON. */
	label: string;
};

const action = (id: LinkActionId, label: string): LinkAction => ({ id, label });

/** The last path segment, for a label that fits. */
const baseName = (target: string): string =>
	target.split("/").filter(Boolean).pop() ?? target;

/**
 * How much of a missing-file reason the strip can paint before it truncates.
 *
 * From the box rather than from taste: the note's slot is `max-w-56` (224px) at
 * `text-meta` (12px), which carries roughly 38 characters, and round 1 measured
 * the ellipsis eating `report-2026-09-17.pdf` - the only part of the sentence that
 * distinguishes one missing path from another - while the DIRECTORY sat there in
 * full. 40 rather than 38 because a sentence that fits with two pixels to spare
 * is not worth a second ellipsis; a basename longer than the slot still falls to
 * the CSS clamp, which is the backstop and not the rule.
 *
 * The reveal's own `title` and accessible name keep the whole sentence either
 * way, so nothing is lost - only shortened.
 */
const MISSING_NOTE_MAX_CHARS = 40;

/** Invisible direction marks and isolates (LRM/RLM/ALM, LRE..PDI): zero width, so not budget. */
const BIDI_CONTROLS = /[\u200e\u200f\u061c\u202a-\u202e\u2066-\u2069]/g;

/**
 * The missing-file reason, with the DIRECTORY ellipsised instead of the name.
 *
 * `No file at …/lo-link-missing/report-2026-09-17.pdf` when that fits, and
 * `No file at report-2026-09-17.pdf` when it does not: the basename is the whole
 * point of the sentence, so it is the LAST thing this gives up, never the first.
 * The full path is still on the anchor above the strip and in `title`.
 */
export function missingNote(target: string): { note: string; title: string } {
	/*
	 * The VISIBLE length of the sentence, bidi controls not counted. The budget is
	 * a proxy for what the reader sees, but an RTL sentence carries invisible
	 * isolation marks twice over (`isolateLtr` here, and the runtime's own FSI/PDI
	 * around a Latin-led argument in `src/i18n/bidi.ts`), so measuring the raw
	 * string charged an RTL locale up to four characters an LTR one is not
	 * charged: the same path flipped to its short form at a different length by
	 * language. Measured on the sentence built WITHOUT `isolateLtr` and with the
	 * controls stripped, LTR and RTL switch at the same visible length.
	 */
	const visibleLength = (sentenceText: string) =>
		sentenceText.replace(BIDI_CONTROLS, "").length;
	const plain = (path: string) =>
		t("ui.chat.canonical.link_actions.missing_file", { path });
	/* A path is LTR content inside a sentence that may be RTL; a no-op in LTR. */
	const sentence = (path: string) =>
		t("ui.chat.canonical.link_actions.missing_file", {
			path: isolateLtr(path),
		});
	const title = sentence(target);
	const base = baseName(target) || target;
	const parts = target.split("/").filter(Boolean);
	const directory = parts.length > 1 ? parts[parts.length - 2] : "";
	const shortPath = directory ? `…/${directory}/${base}` : target;
	return {
		/*
		 * The budget is measured on the WHOLE translated sentence, and the choice is
		 * between two whole messages - never a slice of one - so a translation can
		 * lengthen the frame around the path without this ever cutting a word. One
		 * number serves every language on purpose: it is a character proxy for the
		 * slot's pixel width, the catalogue context asks translators to keep the
		 * frame short (about 16 characters), and a frame that is longer still lands
		 * on the base-name-only message, which keeps the part that tells one missing
		 * path from another; past that the slot's CSS ellipsis is the backstop,
		 * exactly as it already is for an over-long English base name.
		 */
		note:
			visibleLength(plain(shortPath)) <= MISSING_NOTE_MAX_CHARS
				? sentence(shortPath)
				: sentence(base),
		title,
	};
}

/**
 * The buttons a link's toolbar shows, or `null` when this target has none.
 *
 * QUOTE IS ALWAYS OFFERED, and where it sits is the reader's own state.
 *
 * With a highlight inside the link it LEADS: the operator's ask ("if selecting a
 * link in part or whole, show the quote within the hover buttons") is about a
 * reader who has already chosen what they are acting on, and the press that
 * continues their gesture belongs at the leading edge rather than behind two
 * clipboard-shaped ones.
 *
 * With NO highlight it TRAILS (`Copy path` · `Open in canvas` · `Open in default
 * app` · `Open folder` · `Quote` for a canvas-openable file), and that is round
 * 2's decision rather than a leftover: the designed
 * "highlight wholly inside one link" state turned out to be unreachable with a
 * mouse in every instrument this project can drive (UX round 2, U4 - a
 * `mousedown` on an `<a href>` in Chromium starts no selection and fires no
 * `dragstart`, with or without `draggable={false}`), so a Quote that only
 * appeared for that highlight was dead UI for a pointer reader. The press is the
 * same press either way - `use-quote-press.ts` stages the highlight when there is
 * one and the link's own text when there is not - so the affordance the operator
 * asked for ("the buttons AND quote in all cases on hover or select") is real in
 * both states, and a highlight inside the link is still preferred over the
 * whole-link text.
 *
 * `quotable` is the caller's answer to "is the reader's selection wholly inside
 * THIS link" - a DOM question, and the one thing this function cannot decide. It
 * is only ever consulted for a link that is the toolbar's subject, so a `false`
 * here does not mean "this link cannot be quoted"; it means the reader has not
 * highlighted this link, and the press will quote what the link says instead.
 *
 * `canOpenInCanvas` is the caller's answer to the same question `clickDecision`
 * asks, and it is the caller's for the same reason: whether a pane is in reach
 * and whether the type has a viewer are facts about the surface, not about the
 * target.
 *
 * `omitQuote` is for a surface that is not a transcript: the canvas's WYSIWYG
 * editor has no quote to stage and no composer to stage it into, so its strip
 * offers the link's own actions and nothing else. It defaults to `false`, which
 * is exactly the matrix above - the transcript's strip never loses Quote.
 */
export function linkToolbarModel(input: {
	kind: LinkKind;
	target: string;
	probe: ProbedTarget;
	quotable: boolean;
	canOpenInCanvas: boolean;
	omitQuote?: boolean;
}): LinkToolbarModel | null {
	const {
		kind,
		target,
		probe,
		quotable,
		canOpenInCanvas,
		omitQuote = false,
	} = input;
	if (kind === "other") return null;
	const quoteAction = omitQuote
		? null
		: action("quote", t("ui.chat.canonical.link_actions.quote"));
	const leading = quotable && quoteAction ? [quoteAction] : [];
	const trailing = !quotable && quoteAction ? [quoteAction] : [];
	const name = baseName(target) || target;

	if (kind === "url") {
		return {
			actions: [
				...leading,
				action("copy", t("ui.chat.canonical.link_actions.copy_link")),
				action("open", t("ui.chat.canonical.link_actions.open_in_browser")),
				...trailing,
			],
			note: null,
			noteTitle: null,
			label: t("ui.chat.canonical.link_toolkit.actions_for", { name }),
		};
	}

	/*
	 * Unknown is treated as a file. The optimistic direction is stated in
	 * `probeTarget`: with no probe the app has no grounds to disable anything,
	 * and a wrong guess costs one failed press that reports itself.
	 */
	const isDirectory = probe?.exists === true && !probe.isFile;
	const missing = probe?.exists === false;
	if (missing) {
		const reason = missingNote(target);
		return {
			actions: [
				...leading,
				action("copy", t("ui.chat.canonical.link_actions.copy_path")),
				...trailing,
			],
			note: reason.note,
			noteTitle: reason.title,
			label: t("ui.chat.canonical.link_toolkit.actions_for", { name }),
		};
	}
	/*
	 * A directory keeps Open and loses Open folder: `shell.showItemInFolder` on a
	 * directory selects the directory's PARENT, so the reader would watch Finder
	 * reveal somewhere they did not ask for. Opening the directory is what they
	 * wanted.
	 */
	const fileActions = actionListFor({
		target,
		isDirectory,
		probe,
		canOpenInCanvas,
	});
	/*
	 * A file the canvas can show but the press will refuse for its size gets the
	 * honest alternative and the sentence that explains it (round 3, U8a): the
	 * no-canvas action shape, plus the same note slot the missing path uses. Without
	 * it the strip offers `Open in canvas` and the press does something else.
	 */
	const overCeiling =
		!isDirectory && overEagerReadCeiling(target, probe?.sizeBytes);
	return {
		actions: [
			...leading,
			action("copy", t("ui.chat.canonical.link_actions.copy_path")),
			...fileActions,
			...trailing,
		],
		/*
		 * THE NOTE: the sentence a strip shows when the canvas is on offer for the TYPE but a press
		 * would refuse this FILE.
		 *
		 * The note slot is the missing-path one's, and the reason it is reused rather than
		 * a button being dropped silently is the reader's own expectation: the operator's
		 * rule is that a supported file opens in the canvas, so a `.csv` with no canvas
		 * button reads as a bug unless the strip says why. Sentence case, and short enough
		 * to sit in the strip's own line, because it renders beside the buttons.
		 */
		note: overCeiling
			? t("ui.chat.canonical.link_actions.too_large_note")
			: null,
		noteTitle: overCeiling
			? t("ui.chat.canonical.link_actions.too_large_title")
			: null,
		label: t("ui.chat.canonical.link_toolkit.actions_for", { name }),
	};
}

/**
 * Whether the press on this path would REFUSE it for the read ceiling.
 *
 * The press reads the eagerly-read kinds itself (`open-in-canvas.ts`, bounded by
 * `MAX_EAGER_READ_BYTES` because the store persists document contents to
 * `localStorage`) and refuses above the number, so a strip that still offered
 * `Open in canvas` would be promising a destination the press will not reach -
 * and round 3's UX pass measured exactly that: a button that reads "Open in
 * canvas" handing the file to the OS.
 *
 * The kind test comes from `READ_ENCODING` rather than from a list of extensions,
 * because "which kinds a press reads itself" is that table's own answer: the
 * `bytes`/`range` kinds (pdf, image, audio, video) read their own bytes and are
 * never capped, so a 40 MB PDF keeps its canvas action.
 */
export function overEagerReadCeiling(
	path: string,
	sizeBytes: number | null | undefined,
): boolean {
	const kind = viewerFor(path);
	if (kind === null) return false;
	const encoding = READ_ENCODING[kind];
	if (encoding !== "utf-8" && encoding !== "base64") return false;
	return (sizeBytes ?? 0) > MAX_EAGER_READ_BYTES;
}

/**
 *
 * One rule with two readers, which is why it is a function: the matrix above asks
 * it to choose between `Open in canvas`/`Open in default app` and a lone `Open`,
 * and `link-toolkit.tsx` asks it to choose an icon. A second copy of the
 * condition inside the component is exactly the kind of agreement this module
 * exists to delete — and the two answers it must not drift apart on are the
 * ones that look like details: a DIRECTORY is never canvas-openable (a directory
 * named `notes.md` has a viewer by extension and is still not a document), and a
 * path the probe already knows is GONE never is (a canvas tab onto "this is not
 * there" is worse than the OS attempt's own sentence).
 */
export function canvasActionFor(input: {
	target: string;
	isDirectory: boolean;
	probe: ProbedTarget;
	canOpenInCanvas: boolean;
}): boolean {
	if (!input.canOpenInCanvas) return false;
	if (input.isDirectory) return false;
	if (input.probe?.exists === false) return false;
	/*
	 * And the ceiling is the last of the same kind of veto: the type has a viewer,
	 * the path is there, and the press would still refuse it for its size, so the
	 * strip offers the OS and the note says why (round 3, U8a).
	 */
	return !overEagerReadCeiling(input.target, input.probe?.sizeBytes);
}

/** The non-copy actions a local target offers, in visual order. */
function actionListFor(input: {
	target: string;
	isDirectory: boolean;
	probe: ProbedTarget;
	canOpenInCanvas: boolean;
}): LinkAction[] {
	const open = t("ui.chat.canonical.link_actions.open");
	const openFolder = t("ui.chat.canonical.link_actions.open_folder");
	if (input.isDirectory) return [action("open", open)];
	/*
	 * Where the app can show the file itself, the canvas is what `Open` means and
	 * the OS gets a press of its own: the operator's ask is that a supported file
	 * opens in the canvas "by default ... unless the user clicks to open with
	 * default application". The label is the existing one the canvas's own viewer
	 * chrome already ships (`OpenInOsButton`), because two spellings of one action
	 * is how a reader concludes they do different things.
	 */
	if (canvasActionFor(input)) {
		return [
			action("open", t("ui.chat.canonical.link_actions.open_in_canvas")),
			action(
				"open-default",
				t("ui.chat.canonical.link_actions.open_in_default_app"),
			),
			action("open-folder", openFolder),
		];
	}
	return [action("open", open), action("open-folder", openFolder)];
}
