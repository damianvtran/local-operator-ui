import { USER_CONTENT_CLASS } from "@shared/analytics/autocapture-privacy";
import { Checkbox } from "@shared/components/ui/checkbox";
import { t } from "@shared/i18n";
import { cn } from "@shared/lib/utils";
import type { Element, Root } from "hast";
import type {
	CSSProperties,
	ComponentProps,
	FC,
	ReactElement,
	MouseEvent as ReactMouseEvent,
	ReactNode,
	PointerEvent as ReactPointerEvent,
} from "react";
import {
	Children,
	createContext,
	isValidElement,
	memo,
	useContext,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import ReactMarkdown, {
	type Components,
	type ExtraProps,
	type UrlTransform,
	defaultUrlTransform,
} from "react-markdown";
import rehypeKatex from "rehype-katex";
import type { remark } from "remark";
import { type CanvasPane, useCanvasPane } from "../utils/canvas-pane";
import {
	LINK_TARGET_ATTR,
	LINK_TARGET_PATH_ATTR,
	type LinkKind,
	claimFirstScan,
	classifyHref,
	clickDecision,
	evidenceFor,
	probeTargets,
	subscribeProbes,
} from "../utils/link-actions";
import { ambiguousTargetsIn } from "../utils/link-grammar";
import { openLocalTarget, selectionTouches } from "../utils/link-open";
import {
	type BlockScanner,
	createBlockScanner,
	scanMarkdownBlocks,
	trimmedEndLength,
} from "../utils/markdown-blocks";
import { rememberLocalImagePath } from "../utils/markdown-image-path";
import { closeOpenMarkdown, openFenceOf } from "../utils/markdown-remend";
import { opensInCanvas } from "../utils/open-in-canvas";
import { rehypeBlockDirection } from "../utils/rehype-block-direction";
import { remarkGfm } from "../utils/remark-gfm";
import { remarkLinkifyTargets } from "../utils/remark-linkify-targets";
import {
	isLocalImagePath,
	remarkReplyImages,
} from "../utils/remark-reply-images";
import { remarkSkillInk } from "../utils/remark-skill-ink";
import { remarkSoftBreaks } from "../utils/remark-soft-breaks";
import { remarkStreamingProse } from "../utils/remark-streaming-prose";
import { remarkTableHtml } from "../utils/remark-table-html";
import type { InlineQuoteEntry } from "../utils/reply-utils";
import {
	INK_DURATION_MS,
	type InkBatch,
	type InkText,
	STREAM_INK,
	markStreamingInk,
	nextInkStart,
	retainInkPrefix,
} from "../utils/streaming-ink";
import {
	ChecklistContext,
	type ChecklistMarker,
	checklistBlockBase,
	checklistMarkerLine,
	checklistMarkers,
	useChecklistItem,
} from "./checklist";
import { citationAwareAnchor } from "./credential-citation";
import { remarkCredentialCitations } from "./credential-citation-remark";
import { MarkdownImage } from "./markdown-image";
// NOT `remark-math`: its single-dollar tokenizer has no adjacency rules, so
// once math is on for a message a price's `$` and a later `$` pair up and the
// text between them is typeset (operator report, 2026-09-27).
// `markdown-math-guarded.ts` carries the guarded tokenizer, its provenance
// from `micromark-extension-math@3.1.0`, and the pandoc rules it implements.
import remarkGuardedMath from "./markdown-math-guarded";
import { MarkdownTable } from "./markdown-table";
import { InlineQuotesContext, quoteAwareAnchor } from "./quote-citation";
import { remarkInlineQuotes } from "./quote-citation-remark";
import "./markdown.css";
import { MAX_PROBE_PATHS } from "../../../../../shared/desktop-contract";
import { useCodeRequestsMap } from "../../code-review/code-requests-context";
import {
	CodeRequestPill,
	resolveCodeRequestPill,
} from "../../code-review/components/code-request-pill";
import {
	isBridgeScheme,
	parseBridgeHref,
} from "../../team-bridge/bridge-mention";
import { useSessionNavigator } from "../context/session-navigator-context";
import {
	extractMentionLabelText,
	isSessionScheme,
	parseSessionHref,
} from "../lib/session-mentions";
import {
	BridgeMentionLink,
	BridgeMentionsEnabled,
} from "./bridge-mention-pill";
import { ChatDiagram } from "./chat-diagram";
import { containsRenderableMath } from "./markdown-math";
import { SessionMentionPill } from "./session-mention-pill";
import { SEPARATOR_CLASS, SEPARATOR_RUN } from "./slash-token";

// katex.min.css is unconditional dead weight for the vast majority of messages,
// which contain no math. Vite turns this dynamic import into a chunk that
// injects the stylesheet, so it is fetched the first time a message actually
// needs it. Module-level state keeps that to one fetch per session and lets
// later renderers start in the loaded state instead of flashing.
let katexStylesLoaded = false;
let katexStylesPromise: Promise<unknown> | null = null;

const loadKatexStyles = (): Promise<unknown> => {
	if (!katexStylesPromise) {
		katexStylesPromise = import("katex/dist/katex.min.css").then((mod) => {
			katexStylesLoaded = true;
			return mod;
		});
	}
	return katexStylesPromise;
};

/**
 * The two knobs callers actually turn. `paragraphSpacing`, `headingScale` and
 * `codeSize` were also accepted and never once passed, so they are gone rather
 * than left as options nobody can be sure are honoured.
 */
export type MarkdownStyleProps = {
	fontSize?: string;
	lineHeight?: number | string;
};

/** Trusted view nodes positioned against this exact Markdown source. */
export type MarkdownInsert = {
	offset: number;
	/** Exclusive end of fallback source replaced by this insert, when given. */
	endOffset?: number;
	node: ReactNode;
};

type MarkdownRendererProps = {
	checklistMessageId?: string;
	/** The projection before display-only quote and summary extraction. */
	checklistSource?: string;
	checklistStart?: number;
	/** Only settled assistant prose with positive local placement can read images. */
	localImages?: boolean;
	/** Only positively local assistant prose may look up a private destination. */
	bridgeMentions?: boolean;
	inserts?: readonly MarkdownInsert[];
	streaming?: boolean;
	/** A detached stream is not live, but still lacks its final placement. */
	pendingInlineUi?: boolean;
	content: string;
	styleProps?: MarkdownStyleProps;
	className?: string;
	/**
	 * Whether a path the text merely CONTAINS becomes a link. On by default.
	 *
	 * A completed document is the case the linkifier was written for: the agent
	 * wrote a path, and it is dead text until something renders it as a link.
	 * The caller that turns it off is the canonical transcript's streaming row
	 * (`AssistantRow`), for the reason `isQuotable` refuses a streaming record: a
	 * row still receiving deltas is a prefix the next token falsifies, so a path
	 * that is half-written - `/Users/x/Workspace/opoint-renewal-2026-09-1` - would
	 * be linkified into a target that does not exist and then silently re-link as
	 * the rest of it arrived. The link appears when the row settles, which is
	 * also when the row's own Quote control appears.
	 */
	linkify?: boolean;
	/**
	 * Render the app's own credential citations as chips, in place.
	 *
	 * OPT-IN, and the asymmetry is deliberate. A citation is text the app itself
	 * wrote for a value the reader can no longer see (`credentialCitation`), so
	 * chipping it tells the reader something true about their own message. Agent
	 * output is a different matter: a citation the MODEL writes is prose about a
	 * credential, and a renderer that made it a chip would be dressing a sentence up
	 * as the app's own receipt - and would do it on the streaming path, where the
	 * text is deliberately half-parsed. So the transform travels with the caller's
	 * opt-in and nothing else turns it on (`canonical-transcript.tsx`,
	 * `message-content.tsx`), and every agent-facing render - reasoning, questions,
	 * streaming - leaves it off and renders exactly what it rendered before. It
	 * composes with `linkify`: a citation-bearing user turn is also a turn whose
	 * paths may be linkified, which is why the hook below takes both.
	 *
	 * THE READER'S OWN SINGLE NEWLINES RIDE IT TOO (report, 2026-09-25): a message
	 * sent from the composer reads back with its lines kept rather than every soft
	 * break collapsed to a space. That transform hangs off this opt-in rather than
	 * a second flag - the four citation pipelines below carry it and say why.
	 */
	credentialCitations?: boolean;
	/**
	 * The skills the turn ATTACHED (`skillBlockNames(record.text)`), so their
	 * `$name` tokens in the painted text take the command-token ink.
	 *
	 * Only meaningful with `credentialCitations`, i.e. on the reader's own turn:
	 * the ink is the same opt-in family as the chips and the kept line breaks, and
	 * an agent's answer never passes it. Absent or empty means NO plugin in the
	 * pipeline at all, so every render that does not invoke a skill is the array it
	 * always was. See `utils/remark-skill-ink.ts` for the grammar and the ordering.
	 */
	skillNames?: readonly string[];
	/**
	 * Extracted inline `<reply-to>` blocks for a user turn (`extractInlineQuotes`),
	 * rendered as inline `<QuoteChip>` elements at their exact prose positions.
	 * Only active when `credentialCitations` is true and `inlineQuoteSentinel` is
	 * non-empty.
	 */
	inlineQuotes?: readonly InlineQuoteEntry[];
	/** Collision-free private-use sentinel prefix paired with `inlineQuotes`. */
	inlineQuoteSentinel?: string;
	/**
	 * The identity of the message this text belongs to - the transcript's
	 * `record.id` - so the link evidence can tell a NEW message from a remount of
	 * an old one when their text is byte-identical (round 3, review R3-3b): a
	 * report repeating the pre-tool message word for word is still the event that
	 * says its cached negatives may have moved. Optional: a surface without one
	 * keys on the text alone (see `claimFirstScan`).
	 */
	documentId?: string;
};

const LANGUAGE_REGEX = /language-(\w+)/;
const WHITESPACE_RUN = SEPARATOR_RUN;
/*
 * A list or an indented-code block is only ended by a blank line when the NEXT
 * line does not continue it, and that is normally unknowable until the line is
 * complete (`markdown-blocks.ts`). Some partial lines already decide it: a
 * continuation has to start with a space/tab (a hung paragraph, indented code) or
 * a list marker/digit (`-`, `*`, `+`, `1.`), so a first character outside that
 * set ends the block however the line goes on.
 */
const PARTIAL_LINE_ENDS_BLOCK = new RegExp(`^[^${SEPARATOR_CLASS}\\d*+-]`);
const NEWLINE_REGEX = /\n$/;

/**
 * The anchor every markdown link renders as, wherever markdown is rendered.
 *
 * Three kinds, decided from the href's shape by `classifyHref`, and the third is
 * the one that matters most: an href this app has no business opening keeps
 * exactly the behaviour it had before this change. That is what "do not disrupt
 * links that are already captured by markdown parsing" means in code.
 *
 * `data-lo-kind` is what the transcript's hover toolbar looks for
 * (`event.target.closest("[data-lo-kind]")`), and `data-lo-target` is the
 * target it acts on - the PATH, never a `file://` URL, and never a
 * percent-encoded one, because the toolbar's Copy and Open act on a filesystem
 * path (`link-actions.ts`'s module header says which layer decodes).
 *
 * `href` and `data-lo-target` are the SAME string for a target this app opens,
 * which is the property round 1 (review N1) found broken: the anchor used to
 * carry the encoded href from the renderer beside a decoded target, so what the
 * reader saw underlined and what Copy produced were two spellings of one path.
 * For a detected `file://` URL the two are still different STRINGS by design -
 * the visible text is the URL the agent wrote, and the target is the path it
 * names - and `link-toolkit.tsx` says so where the toolbar's label is built.
 *
 * `draggable={false}` removes the browser's own LINK DRAG from the anchor, and
 * nothing more than that. It is load-bearing in the sense that matters: an `<a>`
 * carrying an href is draggable in Chromium, so a mousedown-then-drag on a link
 * started the browser's own drag instead of a text selection. What it does NOT do
 * is make the link's own text selectable - Chromium starts no selection from a
 * mousedown on an `<a href>` either way, which round 2 measured in a windowed
 * build with focus emulated and re-measured on the story surface (UX round 2,
 * U4): a drag, a double-click, a triple-click and a click+Shift+click that all
 * begin and end inside one link produce `getSelection() === ""`, no
 * `selectstart`, and no `dragstart`, while the same instrument selects in the
 * prose beside it and selects THROUGH the link from the prose. An earlier version
 * of this comment claimed the same gesture "now selects" and cited
 * `docs/evidence/chat-canonical-links/selection-link-and-prose/` as the frame of
 * a real drag - both untrue, and the set's own README says so: that frame and the
 * `selection-in-link*` pair are built through the DOM's `Selection` API by the
 * story, because no pointer gesture reaches them. The consequence is a design
 * fact rather than a defect to fix here - the link toolbar therefore offers Quote
 * on hover as well (`link-toolkit.tsx`), so the affordance does not depend on a
 * selection the browser will not make.
 *
 * WHERE A PRESS GOES. A local path this app has a VIEWER for, inside a pane that
 * has a canvas, opens THERE - the operator's ask - and every other press keeps
 * the OS hand-off exactly as it was. The pane arrives through a context
 * (`canvas-pane.tsx`) rather than a prop, because this anchor is rendered by every
 * markdown surface in the app and only one of them has a pane at all; with no
 * provider the context answers `null` and the click is the click of before.
 */
// Cheap pre-filter for canonical PR/MR root URLs accepted by
// `parseCodeRequestUrl` (`code-request-url.ts`), so ordinary docs/file links
// avoid subscribing to `CodeRequestsContext`.
const CODE_REQUEST_URL_HINT =
	/^https?:\/\/[^?#]+(?:\/pull\/|\/-\/merge_requests\/|\/pulls\/|\/pull-requests\/|\/pullrequest\/|\/c\/.+\/\+\/)[1-9]\d*\/*$/i;

const MarkdownAnchorPlain: FC<{
	href?: string;
	children?: React.ReactNode;
}> = ({ href, children }) => {
	const target = classifyHref(href);
	const pane = useCanvasPane();
	if (!target || target.kind === "other") {
		return (
			<a href={href} target="_blank" rel="noopener noreferrer">
				{children}
			</a>
		);
	}
	return (
		<a
			/*
			 * The decoded target, both as the destination and as the string the
			 * toolbar acts on (see the docstring above).
			 */
			href={target.target}
			data-lo-kind={target.kind}
			data-lo-target={target.target}
			draggable={false}
			/*
			 * A URL keeps `target="_blank"`: it leaves the app through
			 * `setWindowOpenHandler` into `shell.openExternal`, which is the path that
			 * already exists and already works. Only a local path gets the click
			 * handler, because only a local path is this app's to open.
			 */
			target={target.kind === "url" ? "_blank" : undefined}
			rel={target.kind === "url" ? "noopener noreferrer" : undefined}
			onClick={
				target.kind === "file"
					? (event) => handleFileAnchorClick(event, pane)
					: undefined
			}
		>
			{children}
		</a>
	);
};

const CodeRequestAwareAnchor: FC<{
	href: string;
	children?: React.ReactNode;
}> = ({ href, children }) => {
	const codeRequests = useCodeRequestsMap();
	const pill = resolveCodeRequestPill(href, children, codeRequests);
	if (pill) {
		return <CodeRequestPill href={href} parsed={pill.parsed} row={pill.row} />;
	}
	return <MarkdownAnchorPlain href={href}>{children}</MarkdownAnchorPlain>;
};

const SessionMentionAwareAnchor: FC<{
	sessionId: string;
	children?: React.ReactNode;
}> = ({ sessionId, children }) => {
	const navigateToSession = useSessionNavigator();
	if (!navigateToSession) {
		return <span>{children}</span>;
	}
	return (
		<SessionMentionPill
			sessionId={sessionId}
			fallbackLabel={extractMentionLabelText(children)}
		/>
	);
};

// Track HAST anchor elements whose malformed `session:` or `bridge:` href was blanked by
// `LINK_URL_TRANSFORM` so `MarkdownAnchorBase` renders them as plain `<span>`
// prose (matching `ProjectMarkdown`) without altering `defaultUrlTransform`'s
// existing `<a href="">` contract for unrelated unlisted schemes (`javascript:`,
// `data:`, `vbscript:`, `ftp:`). Keyed by HAST element identity (same WeakMap
// pattern as `markdown-image-path.ts`), so evicted trees retain no state.
const blankedInternalNodes = new WeakSet<Readonly<Element>>();

const MarkdownAnchorBase: FC<{
	node?: Element;
	href?: string;
	children?: React.ReactNode;
	pillsEnabled: boolean;
}> = ({ node, href, children, pillsEnabled }) => {
	if (typeof href === "string" && isBridgeScheme(href)) {
		const mention = pillsEnabled && parseBridgeHref(href);
		return mention ? (
			<BridgeMentionLink mention={mention}>{children}</BridgeMentionLink>
		) : (
			<span>{children}</span>
		);
	}
	// Intercept any `session:` link — whether live (`session://<valid_id>`) or
	// previously blanked as malformed by `LINK_URL_TRANSFORM` — BEFORE regular
	// link handling so ordinary links never subscribe to the sessions store, and
	// malformed, disabled (`pillsEnabled=false`), or provider-less `session:`
	// mentions degrade to plain `<span>` text instead of `target="_blank"`.
	if (
		(node && blankedInternalNodes.has(node)) ||
		(typeof href === "string" && isSessionScheme(href))
	) {
		const sessionId = typeof href === "string" ? parseSessionHref(href) : null;
		if (pillsEnabled && sessionId !== null) {
			return (
				<SessionMentionAwareAnchor sessionId={sessionId}>
					{children}
				</SessionMentionAwareAnchor>
			);
		}
		return <span>{children}</span>;
	}
	if (
		pillsEnabled &&
		typeof href === "string" &&
		CODE_REQUEST_URL_HINT.test(href.trim())
	) {
		return (
			<CodeRequestAwareAnchor href={href}>{children}</CodeRequestAwareAnchor>
		);
	}
	return <MarkdownAnchorPlain href={href}>{children}</MarkdownAnchorPlain>;
};

const MarkdownAnchor: FC<{
	node?: Element;
	href?: string;
	children?: React.ReactNode;
}> = (props) => <MarkdownAnchorBase {...props} pillsEnabled={true} />;

const MarkdownAnchorNoPills: FC<{
	node?: Element;
	href?: string;
	children?: React.ReactNode;
}> = (props) => <MarkdownAnchorBase {...props} pillsEnabled={false} />;

/**
 * The one href shape this renderer keeps alive, asked of the classifier itself.
 *
 * THE PRESERVATION AND THE CLASSIFICATION ARE ONE RULE, and that is the point. A
 * second spelling of "what a `file:` link is" is a second place for it to be
 * wrong, and it was: `/^file:/i` kept `file:/tmp/a.pdf` and even
 * `file:javascript:alert(1)` alive while `classifyHref`'s `FILE_HREF`
 * (`/^file:\/\//i`) called them `other`, so the anchor carried a live `href` with
 * `target="_blank"`, no `data-lo-*` attributes and no click handler - and left
 * through `setWindowOpenHandler` → `shell.openExternal` as a string the app had
 * never looked at, with no toolbar, no probe, no missing-file sentence and no
 * `preventDefault` guarantee. Those shapes were blanked before this transform
 * existed (round 2, code review MINOR 2).
 *
 * Asking the classifier covers the same shapes FROM THE OTHER SIDE as well: a
 * `file://` URL whose host is not this machine (`file://other-host/share`) is
 * classified `other` by `normalizeFileUrl`'s own rule, so it stays blanked and
 * inert exactly as it is on `main` - preserving it here would hand the OS another
 * string the app declines to reason about. The invariant the suites bind is
 * therefore one sentence: an href survives this transform only if
 * `classifyHref` makes it a target this app acts on.
 */
const isClassifiedFile = (url: string) => classifyHref(url)?.kind === "file";

/** The two attribute names the anchor writes, read back by its own handler. */
const LINK_TARGET_PATH = LINK_TARGET_PATH_ATTR;

/**
 * A plain click on a detected file link.
 *
 * The decision is `clickDecision`'s (`link-actions.ts`) and this function only
 * performs it, which is what makes both traps assertable without a browser: the
 * mandatory `preventDefault` for a file target, and the drag-select refusal. The
 * live selection is the input because the browser owns it - whatever ended the
 * gesture, the state that matters is whether text is still lit.
 *
 * THE FALLBACK IS PART OF THE RULE, not an error path. A pane refuses a press it
 * cannot honour - a directory, a type with no viewer, a read that failed, a path
 * the probe already knows is gone (`open-in-canvas.ts` says which) - and that
 * refusal means "do what this app did before", which is the OS attempt and its
 * own `Could not open …` toast. Without the fallback the pane's honest refusal
 * would be a press that did nothing at all, which is the failure the whole matrix
 * exists to remove.
 */
const handleFileAnchorClick = (
	event: ReactMouseEvent<HTMLAnchorElement>,
	pane: CanvasPane | null,
) => {
	const anchor = event.currentTarget;
	const kind = (anchor.getAttribute(LINK_TARGET_ATTR) ?? "file") as LinkKind;
	const target = anchor.getAttribute(LINK_TARGET_PATH);
	const outcome = clickDecision({
		kind,
		hasHighlight: selectionTouches(anchor),
		canOpenInCanvas: opensInCanvas(pane, target),
	});
	if (outcome === "browse") return;
	event.preventDefault();
	if (outcome === "hold" || !target) return;
	if (outcome === "canvas" && pane) {
		void pane.openInCanvas(target).then((opened) => {
			if (!opened) void openLocalTarget(target);
		});
		return;
	}
	void openLocalTarget(target);
};

/**
 * `file:` is preserved IN THE ONE FORM `classifyHref` CLASSIFIES, valid
 * `session://<id>` mentions are preserved IN THE ONE FORM `parseSessionHref`
 * VALIDATES, and `bridge:` is similarly restricted to `parseBridgeHref`.
 * Everything else is the library's own answer.
 * `defaultUrlTransform`'s safe list is `https?|ircs?|mailto|xmpp`, so a
 * HAND-WRITTEN `[report](file:///tmp/a.pdf)` renders as `<a href="">` - an
 * inert anchor with no target attributes and therefore no toolbar, which made
 * `classifyHref`'s `file://` branch unreachable in the app (round 1, review
 * M1). Both `file://` (classified local paths) and valid `session://<id>`
 * hrefs survive here for `key === "href"`, while `javascript:`, `data:`,
 * `vbscript:`, `ftp:`, `blob:`, `about:blank`, unclassified `file:` shapes,
 * and malformed `session:` hrefs still blank out exactly as the library
 * intends (asserted in `scripts/chat-link-affordances.test.mjs` and
 * `scripts/session-mention-pill.test.mjs`). Malformed `session:` HAST nodes
 * are tagged in `blankedInternalNodes` so `MarkdownAnchorBase` renders them as
 * plain `<span>` prose rather than a dead underlined `<a href="">`.
 *
 * Only `href` is exempted. Even local assistant images never receive a `file:`
 * or internal mention src: local image paths travel separately from the browser URL
 * (see below).
 *
 * Exported so the scheme matrix can be asserted directly, on the function rather
 * than on the handful of shapes a markdown destination can carry: `[x](…)` cannot
 * express a leading space or a control character, and the two shapes round 2's
 * code review found preserved-but-unclassified (`file:/tmp/a.pdf`,
 * `file:javascript:alert(1)`) are exactly the ones a markdown-authoring corpus
 * would not have produced anyway. `scripts/chat-link-affordances.test.mjs` and
 * `scripts/session-mention-pill.test.mjs` bind the invariant that matters:
 * EVERY `file:` href returned unchanged is classified as a file and EVERY
 * `session:` href returned unchanged passes `parseSessionHref`, so nothing
 * reaches `shell.openExternal` unclassified.
 */
export const LINK_URL_TRANSFORM: UrlTransform = (url, key, node) => {
	if (key === "href") {
		if (
			isClassifiedFile(url) ||
			parseSessionHref(url) !== null ||
			parseBridgeHref(url)
		)
			return url;
		if (node && (isSessionScheme(url) || isBridgeScheme(url))) {
			blankedInternalNodes.add(node);
		}
	}
	return defaultUrlTransform(url);
};

// Associate the decoded path with the parser node, never a DOM attribute. Even
// ordinary absolute paths must not become page requests or local actions in
// peer/unknown replies. `//host/...` is a network reference, not a local path.
function replyUrlTransform(local: boolean): UrlTransform {
	return (url, key, node) => {
		const link =
			key === "src" && node.tagName === "img" ? classifyHref(url) : null;
		if (link?.kind !== "file") return LINK_URL_TRANSFORM(url, key, node);
		const path = link.target;
		if (local && isLocalImagePath(path)) {
			rememberLocalImagePath(node, path);
		}
		return "";
	};
}
const LOCAL_REPLY_URL_TRANSFORM = replyUrlTransform(true);
const OTHER_REPLY_URL_TRANSFORM = replyUrlTransform(false);

/**
 * Hoisted, and that matters more than it looks - though not for the reason this
 * comment used to give.
 *
 * MEASURED, react-markdown 10.1.0, in jsdom, for the evidence change below:
 * `Markdown(options)` builds a fresh processor and calls `runSync` on EVERY
 * render, so a per-render literal here would not miss a memo - there is no memo
 * to miss, and the document is re-processed per render whatever the identity is.
 * What actually bounds that work is this repo's own `memo()` on the two
 * components that hold a `<ReactMarkdown>` (`MarkdownRenderer`, and
 * `ParsedBlock` below).
 *
 * So why hoist? Because it costs nothing, because a module-scope array is the
 * shape a future react-markdown restoring an internal memo would read, and
 * because a per-render literal here would allocate on the streaming path for no
 * reason at all.
 *
 * The `a` entry is the anchor every link in the app renders as
 * (`MarkdownAnchor`), because the alternative - a second anchor implementation
 * for the transcript's rows - is the "second implementation of one thing" § 9
 * refuses, and because the links that need the new behaviour are exactly the
 * ones markdown produces.
 *
 * The `table` entry is the scroll wrapper the table-width fix needs
 * (`markdown-table.tsx` carries the report): every table, in every markdown
 * render, sits in a box that overflows safely instead of squeezing or pushing
 * the page, and the entry lives on THIS map so the citations map below inherits
 * it through its spread and no third map can be forgotten.
 */
// The LRU shares the parsed tree across equal messages. Resolve the owner
// through context *at render time*, never close over the first row in the cache.
const TaskLines = createContext<ReadonlyMap<number, ChecklistMarker> | null>(
	null,
);

// Keyboard focus bridge across StreamingMarkdown -> MarkdownRenderer settle:
// the whole-document swap replaces DOM nodes, so focus would drop to <body>.
// Keyed by (message_id, index), never `source` (which changes at settle).
let orphanedFocus: { key: string; doc: Document; at: number } | null = null;
let lastFocusedTask: { key: string; doc: Document } | null = null;

function ChecklistLabel({
	task,
	children,
}: { task: ChecklistMarker; children: ReactNode }) {
	const id = useId();
	const labelRef = useRef<HTMLLabelElement>(null);
	const focusKey = `${task.message_id}:${task.index}`;
	const focusKeyRef = useRef(focusKey);
	focusKeyRef.current = focusKey;
	const { checked, toggle, failed, retrying, unsupported } =
		useChecklistItem(task);
	// Mount-only handoff: cleanup runs in the same commit as the replacement
	// mount's layout effect. Consume once and never steal focus from another
	// control the user focused in the meantime.
	useLayoutEffect(() => {
		const el = labelRef.current;
		const doc = el?.ownerDocument;
		if (
			el &&
			doc &&
			orphanedFocus &&
			orphanedFocus.key === focusKeyRef.current &&
			orphanedFocus.doc === doc &&
			performance.now() - orphanedFocus.at < 2000 &&
			(doc.activeElement === doc.body || doc.activeElement == null)
		) {
			orphanedFocus = null;
			el.querySelector<HTMLElement>('button[role="checkbox"]')?.focus({
				preventScroll: true,
			});
		}
		return () => {
			const currentEl = labelRef.current;
			const ownerDoc = currentEl?.ownerDocument;
			if (!ownerDoc) return;
			const active = ownerDoc.activeElement;
			const inside =
				currentEl !== null &&
				active !== null &&
				active !== ownerDoc.body &&
				currentEl.contains(active);
			const detachedToBody =
				(active === null || active === ownerDoc.body) &&
				lastFocusedTask?.doc === ownerDoc &&
				lastFocusedTask.key === focusKeyRef.current;
			if (inside || detachedToBody) {
				orphanedFocus = {
					key: focusKeyRef.current,
					doc: ownerDoc,
					at: performance.now(),
				};
			}
		};
	}, []);
	return (
		<>
			<label
				ref={labelRef}
				className="lo-checklist-row"
				data-checked={checked}
				htmlFor={id}
				onFocusCapture={(event) => {
					lastFocusedTask = {
						key: focusKeyRef.current,
						doc: event.currentTarget.ownerDocument,
					};
				}}
				onClickCapture={(event) => {
					// A drag is a copy, not a change to the row it crosses.
					// The button and interactive descendants own their own clicks.
					if (selectionTouches(event.currentTarget)) event.preventDefault();
				}}
			>
				<Checkbox
					id={id}
					className={cn(
						"size-5 rounded-full motion-reduce:transition-none",
						// While the initial GET is still loading (!toggle), paint the
						// transiently disabled circle like its ready paint instead of
						// flashing sunken rings / losing accent fill. Genuinely
						// unsupported rows keep generic disabled paint.
						!unsupported &&
							"data-[disabled]:border-control data-[disabled]:bg-surface data-[disabled]:text-on-accent data-[state=checked]:data-[disabled]:border-accent data-[state=checked]:data-[disabled]:bg-accent data-[state=checked]:data-[disabled]:text-on-accent",
					)}
					checked={checked}
					onCheckedChange={toggle}
					disabled={!toggle}
				/>
				<span>{children}</span>
			</label>
			{retrying && (
				<output className="lo-checklist-note text-ink-muted text-meta">
					{t("ui.chat.page_chrome.status_strip.retrying")}
				</output>
			)}
			{failed && (
				<span role="alert" className="lo-checklist-note text-danger text-meta">
					{t("ui.chat.canonical.transcript.checklist_failed")}
				</span>
			)}
		</>
	);
}

function taskChildren(task: ChecklistMarker, content: ReactNode): ReactNode {
	const nodes = Children.toArray(content);
	// GFM inserts a disabled input directly in a tight item and in the first
	// paragraph of a loose item. Do not wrap a child list in its parent's label.
	const start = nodes.findIndex((child) => isValidElement(child));
	const first = nodes[start];
	if (!isValidElement<{ children?: ReactNode; type?: string }>(first))
		return content;
	if (first.type === "p") {
		nodes[start] = <p key="task">{taskChildren(task, first.props.children)}</p>;
		return nodes;
	}
	if (first.type !== "input" || first.props.type !== "checkbox") return content;
	const boundary = nodes.findIndex(
		(node) =>
			isValidElement(node) &&
			(node.type === "ol" ||
				node.type === "ul" ||
				node.type === "pre" ||
				node.type === "blockquote"),
	);
	const end = boundary < 0 ? nodes.length : boundary;
	return (
		<>
			<ChecklistLabel task={task}>{nodes.slice(start + 1, end)}</ChecklistLabel>
			{nodes.slice(end)}
		</>
	);
}

const MarkdownListItem: Components["li"] = ({ node, children, ...rest }) => {
	const lines = useContext(TaskLines);
	const task = lines?.get((node?.position?.start.line ?? 0) - 1);
	return <li {...rest}>{task ? taskChildren(task, children) : children}</li>;
};

const MARKDOWN_COMPONENTS: Components = {
	li: MarkdownListItem,
	a: MarkdownAnchor,
	table: MarkdownTable,
	/*
	 * `img` joins the map for the operator's ask of 2026-10-11 — hovering an
	 * image offers its actions — because a markdown image is the one picture the
	 * chat's own components never see: without this entry an
	 * `![shot](/tmp/a.png)` is a bare `<img>` with no way to open, copy or
	 * reveal it. The component owns its admission (`markdown-image.tsx`): a
	 * relative `src` renders exactly as before, and the actions a target gets
	 * are the per-kind set `image-actions.ts` declares, with the canvas entry
	 * riding the same pane provider the anchor uses.
	 */
	img: MarkdownImage,
	code: ({ node: _node, className, children, ...rest }) => {
		const language = LANGUAGE_REGEX.exec(className ?? "")?.[1];

		if (language === "mermaid") {
			return (
				<ChatDiagram chart={String(children).replace(NEWLINE_REGEX, "")} />
			);
		}

		return (
			<code dir="ltr" className={className} {...rest}>
				{children}
			</code>
		);
	},
};

/**
 * The same map with the citation override, for the one caller that opts in.
 *
 * Hoisted for the same reason the map above is - and, MEASURED on react-markdown
 * 10.1.0, that reason is not a memo the library keeps: `Markdown(options)` builds
 * a fresh processor per render, so an object rebuilt per render re-processes the
 * whole document either way (see `MARKDOWN_COMPONENTS`). Module scope is kept
 * because it costs nothing, because it is what an upgrade restoring an internal
 * memo would read, and because it gives `citationAwareAnchor` one object identity
 * to be built into rather than one per frame.
 */
const MARKDOWN_COMPONENTS_NO_PILLS: Components = {
	...MARKDOWN_COMPONENTS,
	a: MarkdownAnchorNoPills,
};

const MARKDOWN_COMPONENTS_WITH_CITATIONS: Components = {
	...MARKDOWN_COMPONENTS,
	// The factories are called HERE, once at module scope, so the override keeps
	// one object identity for the renderer's whole life rather than a fresh map
	// per frame - and `quoteAwareAnchor` wraps `citationAwareAnchor` so the
	// non-authorable `data-lo-quote-verified` prop stamped by `remarkInlineQuotes`
	// reaches `quoteAwareAnchor` before `citationAwareAnchor` forwards standard
	// link props to the renderer's own anchor.
	a: quoteAwareAnchor(
		citationAwareAnchor(MarkdownAnchor) as Exclude<
			Components["a"],
			string | undefined
		>,
	),
};

const MARKDOWN_COMPONENTS_WITH_CITATIONS_NO_PILLS: Components = {
	...MARKDOWN_COMPONENTS,
	a: quoteAwareAnchor(
		citationAwareAnchor(MarkdownAnchorNoPills) as Exclude<
			Components["a"],
			string | undefined
		>,
	),
};

// An older owner can stream the source of a widget before its placement
// arrives. Hold only a top-level protocol fence for that provisional paint,
// not nested examples or adjacent prose. Never parse its payload here: only
// an owner placement can create UI, and the settled parse is unfiltered.
const INLINE_UI_FENCE = "lop-ui";
// An unfinished info string has no code to show yet. Reserving a <pre>
// for it makes the transcript jump twice when the tag finishes arriving.
function pendingFence(language: string, openingLine: boolean): boolean {
	return (
		language === INLINE_UI_FENCE ||
		(openingLine && INLINE_UI_FENCE.startsWith(language))
	);
}
function remarkPendingInlineUi() {
	return (tree: ReturnType<typeof remark.parse>) => {
		tree.children = tree.children.filter(
			(node) =>
				node.type !== "code" ||
				!pendingFence(
					node.lang ?? "",
					!node.meta &&
						!node.value &&
						node.position?.start.line === node.position?.end.line,
				),
		);
	};
}

const GFM_ONLY = [remarkGfm, remarkTableHtml];
const GFM_AND_MATH = [remarkGfm, remarkTableHtml, remarkGuardedMath];
/*
 * Every combination of the three things this pipeline can add, hoisted for the
 * reason `MARKDOWN_COMPONENTS`'s comment records - and, MEASURED on
 * react-markdown 10.1.0, that reason is NOT an internal memo: `Markdown(options)`
 * builds a fresh processor and calls `runSync` on EVERY render, so a fresh array
 * here would miss nothing and the document is re-processed per render whatever
 * the identity is. The identity is kept because it costs nothing, because a
 * module-scope array is the shape a future react-markdown restoring an internal
 * memo would read, and because a builder function returning a fresh array for
 * the same arguments would be the thing that defeats such a memo rather than the
 * thing that benefits from it. What bounds the re-parse today is this repo's own
 * `memo()` on the components that own a `<ReactMarkdown>`, plus the state bump
 * `useLinkEvidence` uses as its re-parse trigger.
 *
 * Eight constants rather than a builder, and `REMARK_PIPELINES` below is only a
 * selector over them.
 */
const GFM_LINKIFY = [remarkGfm, remarkTableHtml, remarkLinkifyTargets];
const GFM_MATH_LINKIFY = [
	remarkGfm,
	remarkTableHtml,
	remarkGuardedMath,
	remarkLinkifyTargets,
];
/*
 * THE FOUR CITATION-BEARING PIPELINES ARE ALSO THE FOUR USER-TURN PIPELINES,
 * and `remarkSoftBreaks` rides them (operator report, 2026-09-25). The report:
 * a message sent with `Prod:` / `Email:` / `Password:` each on its own line
 * reads back as ONE line, because a soft break - a single newline inside a
 * paragraph - is not a node: it is a `\n` inside a `text` node's value, and
 * HTML collapses it to a space unless a transform turns it into a `break`
 * node first. `utils/remark-soft-breaks.ts` carries the mechanism.
 *
 * WHY HERE RATHER THAN A SECOND FLAG. `credentialCitations` is, in the app as
 * it stands, the user-turn opt-in: exactly two callers turn it on
 * (`canonical-transcript.tsx`, `message-item/message-content.tsx`) and both
 * render the reader's OWN turn, while every agent-facing render leaves it off.
 * The reader's own lines are owed to the same decision as the chips - what the
 * composer showed must survive the send - so a `keepLineBreaks` prop would be
 * a second flag that coincides with this one at every call site. The coupling
 * is stated here rather than encoded twice; a future caller turning this
 * opt-in on for something that is NOT the reader's own words reopens this
 * comment, not a wiring accident.
 *
 * `remarkSoftBreaks` SITS LAST on purpose: the linkifier and the citation
 * transform each see exactly the tree they saw before this change, and the
 * soft-break walk rewrites only the `text` nodes they leave behind. The four
 * pipelines that do NOT carry citations (agent output, streaming blocks,
 * reasoning) are untouched: an agent's answer is a markdown DOCUMENT and keeps
 * CommonMark's soft-break collapse.
 */
const GFM_AND_CITATIONS = [
	remarkGfm,
	remarkTableHtml,
	remarkCredentialCitations,
	remarkSoftBreaks,
];
const GFM_MATH_AND_CITATIONS = [
	remarkGfm,
	remarkTableHtml,
	remarkGuardedMath,
	remarkCredentialCitations,
	remarkSoftBreaks,
];
const GFM_LINKIFY_AND_CITATIONS = [
	remarkGfm,
	remarkTableHtml,
	remarkLinkifyTargets,
	remarkCredentialCitations,
	remarkSoftBreaks,
];
const GFM_MATH_LINKIFY_AND_CITATIONS = [
	remarkGfm,
	remarkTableHtml,
	remarkGuardedMath,
	remarkLinkifyTargets,
	remarkCredentialCitations,
	remarkSoftBreaks,
];
/*
 * The selector, keyed by the three decisions in their own order (math, linkify,
 * citations). A key rather than three nested ternaries: eight branches nested
 * three deep is a shape no reviewer can check against the eight constants above,
 * and every value here is one of those constants rather than a literal.
 */
const REMARK_PIPELINES: Record<string, typeof GFM_MATH_LINKIFY_AND_CITATIONS> =
	{
		"000": GFM_ONLY,
		"001": GFM_AND_CITATIONS,
		"010": GFM_LINKIFY,
		"011": GFM_LINKIFY_AND_CITATIONS,
		"100": GFM_AND_MATH,
		"101": GFM_MATH_AND_CITATIONS,
		"110": GFM_MATH_LINKIFY,
		"111": GFM_MATH_LINKIFY_AND_CITATIONS,
	};
// Keep the extra image syntax out of user turns and unrelated Markdown surfaces.
const REPLY_PIPELINES = Object.fromEntries(
	Object.entries(REMARK_PIPELINES).map(([key, plugins]) => [
		key,
		[remarkReplyImages, ...plugins],
	]),
);
/*
 * THE SKILL INK IS THE ONE PLUGIN THAT NEEDS PER-MESSAGE OPTIONS, which the eight
 * hoisted arrays above cannot carry: `[remarkSkillInk, { names }]` is a different
 * entry for every distinct set of attached skills. So the arrays stay exactly as
 * they were (and every render with no attached skill still gets one of them,
 * the identity contract above untouched), and a turn that DID attach a skill gets
 * the same array with the plugin FIRST, built once per (pipeline, names) by
 * `useMathPipeline` and held by `useMemo`.
 *
 * FIRST, not last, and it is not a style choice: the plugin maps its matches onto
 * text nodes by their `position` offsets into the source, and `remarkLinkifyTargets`,
 * `remarkCredentialCitations` and `remarkSoftBreaks` all emit text nodes with no
 * `position`. Behind any of them a node has nothing to map by (`remark-skill-ink.ts`).
 */
/*
 * EVERY PIPELINE ENDS WITH `rehypeBlockDirection` (i18n census N2): each
 * paragraph, list, quote and cell carries the direction of its own first strong
 * character (code and math excluded), so an English
 * reply under ur no longer paints "!Hello" and a mixed reply reads per block.
 * Both arrays are hoisted for the identity reasons above, and both the static
 * renderer and the streaming `ParsedBlock` take theirs from `useMathPipeline`,
 * so the settled paint and every streamed block carry the same attributes
 * (`utils/rehype-block-direction.ts` carries the why).
 */
const BASE_REHYPE: [typeof rehypeBlockDirection] = [rehypeBlockDirection];
/*
 * KaTeX options (2026-11-10). Agent output is untrusted TeX, so:
 *   - `throwOnError: false` - invalid TeX renders as KaTeX's own error span (the
 *     source, in the error colour, with the parse error as its tooltip) and
 *     never breaks the message. `rehype-katex` already retries this way after a
 *     throw; stating it keeps that behaviour if the plugin's fallback changes.
 *   - `strict: "ignore"` - LaTeX-compatibility warnings (unicode text in math,
 *     `\\` in inline mode) are not errors for a reader.
 *   - `trust: false` - `\href`, `\url`, `\htmlClass` and friends stay disabled:
 *     model-written TeX must not mint links or attributes.
 *   - `errorColor` - a theme ROLE, not KaTeX's hard-coded `#cc0000`, so the
 *     error span reads correctly on all fifty-nine palettes. KaTeX writes it
 *     into an inline `style="color: ..."`, where `var()` resolves normally.
 */
const KATEX_OPTIONS = {
	throwOnError: false,
	strict: "ignore",
	trust: false,
	errorColor: "var(--lo-danger)",
} as const;
const KATEX_REHYPE: [
	[typeof rehypeKatex, typeof KATEX_OPTIONS],
	typeof rehypeBlockDirection,
] = [[rehypeKatex, KATEX_OPTIONS], rehypeBlockDirection];

/**
 * Whether the content is worth paying for the math pipeline.
 *
 * THE DECISION LIVES IN `markdown-math.ts` NOW (code review round 1, R1-1), and
 * it is no longer only about cost: the citation transform is a remark plugin and
 * the math plugin is a micromark SYNTAX extension, so enabling math can split a
 * citation at parse time - before any plugin sees a tree. The citation pass
 * therefore has to be able to veto the math pass, and that rule is a pure
 * function of the content, asserted in `scripts/credential-capture.test.mjs` over
 * the real plugin list. Read that module's header for the defect and the rule.
 */

const useStyleVariables = (
	styleProps: MarkdownStyleProps | undefined,
): CSSProperties | undefined =>
	useMemo(() => {
		if (!styleProps?.fontSize && !styleProps?.lineHeight) return undefined;
		return {
			"--md-font-size": styleProps.fontSize,
			"--md-line-height": styleProps.lineHeight,
		} as CSSProperties;
	}, [styleProps?.fontSize, styleProps?.lineHeight]);

/**
 * The math plugins wait for the stylesheet: rendering KaTeX markup before its
 * CSS arrives shows visibly broken layout, whereas holding the plugins back for
 * that one frame just leaves the raw "$x$" source on screen.
 *
 * `linkify` and `citations` are the second and third things this hook decides,
 * and they are parameters rather than props of their own because every answer
 * has to come out as ONE array identity. Measured (see `MARKDOWN_COMPONENTS`):
 * react-markdown 10.1.0 re-runs the pipeline per render whatever that identity
 * is, so it buys nothing today - it is kept as the contract a memo inside a
 * future react-markdown would read, and because keying `REMARK_PIPELINES` and
 * returning one of its constants is a better shape than nested ternaries over
 * eight combinations, or than mutating a shared array to switch pipelines.
 *
 * The name says MATH because that was its only subject when it was written, and
 * it is kept rather than renamed: the file that carries it was rewritten on `main`
 * for the linkifier in the same window this branch added the citation pass, and a
 * rename here would be a third spelling of the same function for no behaviour.
 * `REMARK_PIPELINES` above is what holds the answer; every branch of it is a
 * hoisted array, which is what such a memo would read.
 *
 * ONE EXCEPTION TO "ONE OF THE EIGHT", stated here because the paragraphs above
 * claim otherwise: a user turn that ATTACHED a skill (`skillNames`, never empty
 * for it) gets a `useMemo`'d array that is the selected constant with
 * `[remarkSkillInk, { names }]` in front. It is keyed by the names' content, so
 * the same skills give the same array across re-renders, and every render with no
 * attached skill - all of agent output, and almost all user turns - still returns
 * a hoisted constant untouched.
 */
const useMathPipeline = (
	content: string,
	linkify: boolean,
	citations: boolean,
	reply: boolean,
	skillNames?: readonly string[],
	inlineQuotes?: readonly InlineQuoteEntry[],
	inlineQuoteSentinel?: string,
) => {
	const hasLatex = useMemo(() => containsRenderableMath(content), [content]);
	/*
	 * WHAT IS REMEMBERED IS THE STYLESHEET, NOT THE DECISION (code review round 2,
	 * R2-4). This used to be one `mathEnabled` state initialised once and only ever
	 * set `true`, i.e. a latch in front of the citation veto: an instance whose
	 * content went math-document -> citation-document would have kept math on and
	 * re-opened R1-1's defect. The reviewer could not reach it (the citation opt-in
	 * only ever renders a user turn, whose text is fixed, and `ParsedBlock` passes
	 * `citations = false`), which is why this is a NIT and not a live path - but a
	 * latch in front of the guard is the shape that silently re-opens it, so the
	 * decision is re-derived from the content on every render and only the loader's
	 * own completion is state.
	 */
	const [katexReady, setKatexReady] = useState(katexStylesLoaded);
	const mathEnabled = hasLatex && katexReady;

	useEffect(() => {
		if (!hasLatex || katexReady) return;
		let cancelled = false;
		loadKatexStyles().then(() => {
			if (!cancelled) setKatexReady(true);
		});
		return () => {
			cancelled = true;
		};
	}, [hasLatex, katexReady]);

	// Keyed by the three decisions in their own order - math, linkify, citations
	// - within the surface's hoisted pipelines, never a fresh array.
	const baseKey = `${mathEnabled ? 1 : 0}${linkify ? 1 : 0}${citations ? 1 : 0}`;
	const base = (reply ? REPLY_PIPELINES : REMARK_PIPELINES)[baseKey];
	/*
	 * The key is the names' CONTENT, not the array's identity: the caller derives
	 * the list per record and a re-render must not rebuild the pipeline for the same
	 * skills. Only the user-turn (citation) pipelines carry the ink.
	 */
	const inkKey = citations && skillNames ? skillNames.join("\0") : "";
	const hasInlineQuotes = Boolean(
		citations && inlineQuotes && inlineQuotes.length > 0 && inlineQuoteSentinel,
	);
	const quoteKey = hasInlineQuotes
		? `${inlineQuoteSentinel}\u0001${(inlineQuotes ?? []).map((q) => q.text).join("\u0002")}`
		: "";
	// biome-ignore lint/correctness/useExhaustiveDependencies: `quoteKey` encodes the exact contents of `inlineQuotes` and `inlineQuoteSentinel` so a fresh array identity with identical quotes does not rebuild the plugin list.
	const remarkPlugins = useMemo(() => {
		if (inkKey === "" && !hasInlineQuotes) return base;
		const plugins: unknown[] = [];
		// `remarkSkillInk` must stay FIRST so it maps `$name` matches against
		// original source positions before downstream plugins emit synthetic nodes.
		if (inkKey !== "") {
			plugins.push([remarkSkillInk, { names: inkKey.split("\0") }]);
		}
		if (hasInlineQuotes) {
			// Insert `remarkInlineQuotes` before `remarkSoftBreaks` (the last entry
			// on citation pipelines) so soft breaks around inline quote chips keep
			// rendering cleanly.
			const softBreakAt = base.indexOf(remarkSoftBreaks);
			if (softBreakAt !== -1) {
				plugins.push(
					...base.slice(0, softBreakAt),
					[
						remarkInlineQuotes,
						{ quotes: inlineQuotes, sentinelPrefix: inlineQuoteSentinel },
					],
					...base.slice(softBreakAt),
				);
			} else {
				plugins.push(...base, [
					remarkInlineQuotes,
					{ quotes: inlineQuotes, sentinelPrefix: inlineQuoteSentinel },
				]);
			}
		} else {
			plugins.push(...base);
		}
		return plugins;
	}, [base, inkKey, hasInlineQuotes, quoteKey]);
	const pipelineKey =
		inkKey === "" && quoteKey === ""
			? baseKey
			: `${baseKey}:${inkKey}:${quoteKey}`;
	return {
		pipelineKey,
		remarkPlugins: remarkPlugins as typeof base,
		rehypePlugins: mathEnabled ? KATEX_REHYPE : BASE_REHYPE,
	};
};

// Bounded LRU cache of immutable ReactElement trees produced by synchronous
// `ReactMarkdown` (`react-markdown@10.1.0` rebuilds a fresh unified processor
// and runs `runSync` on every render). Eliminates repeated remark/rehype/KaTeX
// parsing when virtualized rows scroll back into view or settle identically.
const MARKDOWN_RENDER_LRU_MAX = 200;
const MARKDOWN_RENDER_LRU_MAX_CHARS = 200_000;
const markdownRenderLru = new Map<string, ReactNode>();

function renderCachedMarkdown(
	cacheKey: string,
	source: string,
	options: {
		remarkPlugins: ComponentProps<typeof ReactMarkdown>["remarkPlugins"];
		rehypePlugins: ComponentProps<typeof ReactMarkdown>["rehypePlugins"];
		components: Components;
		urlTransform?: UrlTransform;
	},
): ReactNode {
	if (source.length > MARKDOWN_RENDER_LRU_MAX_CHARS) {
		return ReactMarkdown({
			remarkPlugins: options.remarkPlugins,
			rehypePlugins: options.rehypePlugins,
			urlTransform: options.urlTransform ?? LINK_URL_TRANSFORM,
			components: options.components,
			children: source,
		});
	}
	const hit = markdownRenderLru.get(cacheKey);
	if (hit !== undefined) {
		// Refresh LRU recency.
		markdownRenderLru.delete(cacheKey);
		markdownRenderLru.set(cacheKey, hit);
		return hit;
	}
	const rendered = ReactMarkdown({
		remarkPlugins: options.remarkPlugins,
		rehypePlugins: options.rehypePlugins,
		urlTransform: options.urlTransform ?? LINK_URL_TRANSFORM,
		components: options.components,
		children: source,
	});
	if (markdownRenderLru.size >= MARKDOWN_RENDER_LRU_MAX) {
		const oldest = markdownRenderLru.keys().next().value;
		if (oldest !== undefined) markdownRenderLru.delete(oldest);
	}
	markdownRenderLru.set(cacheKey, rendered);
	return rendered;
}

/**
 * The evidence loop for one rendered document.
 *
 * WHAT IT IS FOR. A slash command and a directory are the same shape to a
 * scanner - `/new`, `/tmp`, `/v2/things` - so the grammar admits such a token
 * only when the disk vouches for it (`TargetPolicy.evidence`), and something has
 * to ask. This hook is that something, and it lives HERE because this file holds
 * the two components that own a `<ReactMarkdown>`: the transcript's row list is
 * `memo()`'d and its identity contract is explicit
 * (`use-mentioned-files.ts:8-14`), so a prop threaded down every row to carry
 * this would be a new input to the hottest list in the app, and a store write
 * would be a second source of truth for what a row renders.
 *
 * THE RE-PARSE TRIGGER IS THE STATE BUMP, and the measured reason it works is
 * that react-markdown 10.1.0 does NOT memoise its pipeline: `Markdown(options)`
 * calls `createProcessor` and `runSync` on every render (measured in jsdom for
 * this change - the remark plugin ran once on mount and once per re-render, with
 * the plugin array's identity held constant). So the re-render this hook
 * provokes is the whole mechanism, and nothing has to be threaded through a prop
 * or an array identity. The hoisted arrays above are kept because they cost
 * nothing and are the shape that survives a future upgrade restoring an internal
 * memo - not because they gate this today.
 *
 * ONE ASK PER DISTINCT SPELLING PER DOCUMENT. The pre-scan is deduped,
 * `probeTargets` dedupes again against the cache and against the asks already in
 * flight (two rows carrying `/tmp` paint in the same frame and would otherwise
 * both ask), and the answers land in the same cache the link toolbar reads. A
 * streaming row (`linkify` false) does no scanning and asks nothing at all - a
 * per-delta stat storm is the one shape this could go wrong in.
 *
 * A NEW MESSAGE RE-ASKS THE MISSING ONES (round 2, review R2-1): an agent that
 * lists its deliverables BEFORE the tool writes them caches a negative per name,
 * and the report that lists them after would otherwise read that negative
 * forever. `claimFirstScan` marks the first scan of each document, so the new
 * report re-probes the spellings it names that are cached as missing, and the
 * landing answer re-renders the earlier rows through `subscribeProbes` too. A
 * remount of the SAME document is not a new message and re-asks nothing.
 *
 * A FRESH PATH CREATED AFTER THE MESSAGE PAINTED, AND NEVER NAMED AGAIN, STAYS
 * PLAIN. The Files panel owns a growth-triggered retry (`use-mentioned-files`);
 * the linkifier retries only on a new message, so an extensionless file that
 * appears later with no later message naming it is not re-scanned. That is the
 * accepted false negative of plain-until-known, recorded on the pull request
 * rather than discovered by a reader.
 */
const useLinkEvidenceKey = (
	content: string,
	linkify: boolean,
	documentId?: string,
): string => {
	const [, setTick] = useState(0); // the state is the re-render, not a value
	/*
	 * Snapshot suspect targets and the exact cached evidence `remarkLinkifyTargets`
	 * just rendered with (round 4, M3). Reading `evidenceFor` only inside the
	 * passive effect raced concurrent React 18 renders: if a sibling row's
	 * in-flight probe settled between render and effect, the effect observed the
	 * post-settle `"exists"` state as `before`, saw no delta, and skipped the
	 * re-render — leaving this row stuck unlinked.
	 */
	const suspects = useMemo(
		() => (linkify ? ambiguousTargetsIn(content) : []),
		[content, linkify],
	);
	const renderedEvidenceRef = useRef<Array<ReturnType<typeof evidenceFor>>>([]);
	const currentEvidence = suspects.map(evidenceFor);
	renderedEvidenceRef.current = currentEvidence;

	useEffect(() => {
		if (!linkify || suspects.length === 0) return; // a streaming row is parsed but not linkified
		const rendered = renderedEvidenceRef.current;
		let live = true;
		const armed = new Set(suspects);
		const stop = subscribeProbes((landed) => {
			if (live && landed.some((target) => armed.has(target)))
				setTick((count) => count + 1);
		});
		if (
			suspects.some((target, index) => evidenceFor(target) !== rendered[index])
		) {
			setTick((count) => count + 1);
		}
		void probeTargets(
			suspects,
			window.api?.probeFiles,
			MAX_PROBE_PATHS,
			claimFirstScan(
				documentId === undefined ? content : `${documentId}\u0000${content}`,
			),
		).then(() => {
			/*
			 * Only re-render when the probe actually changed at least one target's
			 * evidence compared to what this row rendered with. On a conversation
			 * revisit every path is already cached, so the initial Markdown render
			 * already used the final evidence and a second AST parse would be pure waste.
			 */
			if (
				live &&
				suspects.some(
					(target, index) => evidenceFor(target) !== rendered[index],
				)
			)
				setTick((count) => count + 1);
		});
		return () => {
			live = false;
			stop();
		};
	}, [content, linkify, documentId, suspects]);

	if (currentEvidence.length === 0) return "";
	let key = "";
	for (let i = 0; i < currentEvidence.length; i += 1) {
		const value = currentEvidence[i] ?? "";
		key = i === 0 ? value : `${key}|${value}`;
	}
	return key;
};

export const useLinkEvidence = (
	content: string,
	linkify: boolean,
	documentId?: string,
): void => {
	useLinkEvidenceKey(content, linkify, documentId);
};

const MarkdownInsertContext = createContext<{
	inserts?: readonly MarkdownInsert[];
	openStart?: number;
}>({});

function MarkdownWidget({ node }: ExtraProps) {
	const { inserts } = useContext(MarkdownInsertContext);
	const index = node?.properties.index;
	return typeof index === "number" ? inserts?.[index]?.node : null;
}

function StreamingAwareAnchor({
	node,
	...props
}: ComponentProps<typeof MarkdownAnchor> & ExtraProps) {
	const { openStart } = useContext(MarkdownInsertContext);
	if (
		openStart !== undefined &&
		(node?.position?.start.offset ?? Number.POSITIVE_INFINITY) >= openStart
	)
		return <>{props.children}</>;
	return <MarkdownAnchor node={node} {...props} />;
}

function StreamingAwareAnchorNoPills({
	node,
	...props
}: ComponentProps<typeof MarkdownAnchor> & ExtraProps) {
	const { openStart } = useContext(MarkdownInsertContext);
	if (
		openStart !== undefined &&
		(node?.position?.start.offset ?? Number.POSITIVE_INFINITY) >= openStart
	)
		return <>{props.children}</>;
	return <MarkdownAnchorNoPills node={node} {...props} />;
}

// react-markdown keys siblings by tag occurrence. A stable component type
// and a top-level slot keep the same figure DOM across deltas and end.
const WIDGET_COMPONENTS = {
	a: StreamingAwareAnchor,
	"lo-inline-widget": MarkdownWidget,
};
const WIDGET_COMPONENTS_NO_PILLS = {
	a: StreamingAwareAnchorNoPills,
	"lo-inline-widget": MarkdownWidget,
};
const RICH_MARKDOWN_COMPONENTS = {
	...MARKDOWN_COMPONENTS,
	...WIDGET_COMPONENTS,
};
const RICH_MARKDOWN_COMPONENTS_NO_PILLS = {
	...MARKDOWN_COMPONENTS_NO_PILLS,
	...WIDGET_COMPONENTS_NO_PILLS,
};
const RICH_MARKDOWN_COMPONENTS_WITH_CITATIONS = {
	...MARKDOWN_COMPONENTS_WITH_CITATIONS,
	...WIDGET_COMPONENTS,
};
const RICH_MARKDOWN_COMPONENTS_WITH_CITATIONS_NO_PILLS = {
	...MARKDOWN_COMPONENTS_WITH_CITATIONS_NO_PILLS,
	...WIDGET_COMPONENTS_NO_PILLS,
};
const ORDERED_LIST_MARKER = /^\d{1,9}(?=[.)])/;

/** Insert only into the output AST: references and link evidence still see one
 * Markdown document. Removing a fence can leave adjacent items parsed as one
 * list; split at direct item spans to recover the original top-level boundary. */
export function placeMarkdownInserts(
	tree: Root,
	source: string,
	inserts: readonly MarkdownInsert[],
) {
	const isSpan = (i: number): boolean => {
		const end = inserts[i].endOffset;
		return end !== undefined && end > inserts[i].offset;
	};
	const hasSpans = inserts.some((_, i) => isSpan(i));
	const children: Root["children"] = [];
	if (!hasSpans) {
		// Untouched point-insert path: byte-identical to pre-span placement.
		let index = 0;
		const pushBefore = (offset: number) => {
			while (index < inserts.length && inserts[index].offset <= offset) {
				children.push({
					type: "element",
					tagName: "lo-inline-widget",
					properties: { index: index++ },
					children: [],
				});
			}
		};
		for (const child of tree.children) {
			const start = child.position?.start.offset;
			if (start !== undefined) pushBefore(start);
			if (
				child.type !== "element" ||
				(child.tagName !== "ul" && child.tagName !== "ol") ||
				index === inserts.length
			) {
				children.push(child);
				continue;
			}
			let segment: Element = { ...child, children: [] };
			let itemEnd: number | undefined;
			for (const item of child.children) {
				if (item.type === "element" && item.tagName === "li") {
					const itemStart = item.position?.start.offset;
					const next = inserts[index]?.offset;
					if (
						itemEnd !== undefined &&
						itemStart !== undefined &&
						next !== undefined &&
						next >= itemEnd &&
						next <= itemStart
					) {
						children.push(segment);
						pushBefore(itemStart);
						segment = { ...child, children: [] };
						if (child.tagName === "ol") {
							const marker = ORDERED_LIST_MARKER.exec(source.slice(itemStart));
							segment.properties = {
								...child.properties,
								start: marker ? Number(marker[0]) : 1,
							};
						}
					}
					itemEnd = item.position?.end.offset;
				}
				segment.children.push(item);
			}
			children.push(segment);
		}
		pushBefore(source.length);
		tree.children = children;
		return;
	}

	// Span replacement: a span insert's widget is emitted EXACTLY ONCE in place of
	// its first covered top-level block, and every remaining block inside
	// `[offset, endOffset)` is swallowed so neither fallback images nor duplicate
	// titles can paint below the widget. `emitted` prevents `pushPointBefore` or a
	// later child from ever emitting an insert twice.
	const emitted = inserts.map(() => false);
	const pushWidget = (i: number) => {
		if (emitted[i]) return;
		emitted[i] = true;
		children.push({
			type: "element",
			tagName: "lo-inline-widget",
			properties: { index: i },
			children: [],
		});
	};
	const pushPointBefore = (offset: number) => {
		for (let i = 0; i < inserts.length; i++) {
			if (!emitted[i] && !isSpan(i) && inserts[i].offset <= offset) {
				pushWidget(i);
			}
		}
	};
	const firstUnemittedPointOffset = (): number | undefined => {
		for (let i = 0; i < inserts.length; i++) {
			if (!emitted[i] && !isSpan(i)) return inserts[i].offset;
		}
		return undefined;
	};

	let activeSpanEnd: number | undefined;
	for (const child of tree.children) {
		const start = child.position?.start.offset;
		const end = child.position?.end.offset;

		if (activeSpanEnd !== undefined) {
			// Inter-block whitespace text nodes from remark-rehype carry NO position;
			// inside an active span they belong to the replaced run and must NOT clear
			// `activeSpanEnd` (clearing them leaked every `<p><img>` after the first).
			if (end === undefined) continue;
			if (
				end <= activeSpanEnd &&
				(start === undefined || start < activeSpanEnd)
			) {
				continue;
			}
			activeSpanEnd = undefined;
		}

		let covering = -1;
		if (start !== undefined && end !== undefined) {
			for (let i = 0; i < inserts.length; i++) {
				if (!emitted[i] && isSpan(i)) {
					if (
						start >= inserts[i].offset &&
						end <= (inserts[i].endOffset as number)
					) {
						covering = i;
						break;
					}
				}
			}
		}
		if (covering !== -1) {
			pushPointBefore(start as number);
			pushWidget(covering);
			activeSpanEnd = inserts[covering].endOffset as number;
			continue;
		}

		if (start !== undefined) pushPointBefore(start);
		if (
			child.type !== "element" ||
			(child.tagName !== "ul" && child.tagName !== "ol")
		) {
			children.push(child);
			continue;
		}
		let segment: Element = { ...child, children: [] };
		let itemEnd: number | undefined;
		for (const item of child.children) {
			if (item.type === "element" && item.tagName === "li") {
				const itemStart = item.position?.start.offset;
				const next = firstUnemittedPointOffset();
				if (
					itemEnd !== undefined &&
					itemStart !== undefined &&
					next !== undefined &&
					next >= itemEnd &&
					next <= itemStart
				) {
					children.push(segment);
					pushPointBefore(itemStart);
					segment = { ...child, children: [] };
					if (child.tagName === "ol") {
						const marker = ORDERED_LIST_MARKER.exec(source.slice(itemStart));
						segment.properties = {
							...child.properties,
							start: marker ? Number(marker[0]) : 1,
						};
					}
				}
				itemEnd = item.position?.end.offset;
			}
			segment.children.push(item);
		}
		children.push(segment);
	}
	for (let i = 0; i < inserts.length; i++) {
		// Point inserts past the last top-level block start still emit at document
		// end. An unemitted span (e.g. a forged range inside a `<blockquote>` that
		// matched no top-level block) is omitted: no block was swallowed for it, so
		// appending it here would duplicate the grid below the intact basis prose.
		if (!emitted[i] && !isSpan(i) && inserts[i].offset <= source.length) {
			pushWidget(i);
		}
	}
	tree.children = children;
}

/**
 * Renders a complete markdown document.
 *
 * Bare URLs are linked by remark-gfm's autolink literals. There used to be a
 * `convertUrlsToMarkdownLinks` pre-pass here as well; it declared the same
 * regex twice and returned the input unchanged whenever the first one matched,
 * which is whenever the text contains a URL — so it did nothing, ever, and what
 * it was meant to do was already being done by the plugin. What was NOT being
 * done is the other half: a bare PATH is not a URL, remark-gfm does not know
 * about paths, and `remarkLinkifyTargets` is what renders one as a link. It is a
 * plugin over the mdast rather than a text pre-pass precisely because the dead
 * pre-pass above is the recorded evidence that a text rewrite cannot tell a path
 * in a code fence or inside an existing link's label from one in prose.
 *
 * @param content - The markdown source
 * @param styleProps - Optional font size and line height overrides
 * @param linkify - Whether bare paths become links (default true)
 */
export const MarkdownRenderer: FC<MarkdownRendererProps> = memo(
	({
		content,
		checklistMessageId,
		checklistSource,
		checklistStart = 0,
		styleProps,
		className,
		localImages,
		bridgeMentions = false,
		linkify = true,
		credentialCitations = false,
		skillNames,
		inlineQuotes,
		inlineQuoteSentinel,
		documentId,
		inserts,
		streaming = false,
		pendingInlineUi = streaming,
	}) => {
		const trimmed = useMemo(
			() =>
				checklistSource !== undefined || checklistMessageId
					? content.trimEnd()
					: content.trim(),
			[content, checklistSource, checklistMessageId],
		);
		const owner = useContext(ChecklistContext);
		const tasks = useMemo(() => {
			if (!owner || !checklistMessageId) return null;
			const found = checklistMarkers(
				checklistMessageId,
				checklistSource ?? content,
				checklistStart,
				trimmed,
			);
			// While a widget-bearing row is still streaming, its whole-answer stamp
			// still changes per token, so taps defer persistence like StreamingMarkdown.
			if (!streaming) return found;
			return new Map(
				[...found].map(([line, m]) => [line, { ...m, streaming: true }]),
			);
		}, [
			owner,
			checklistMessageId,
			checklistSource,
			checklistStart,
			content,
			trimmed,
			streaming,
		]);
		// Register rendered task `source` hints and kick pending live overrides on
		// settle (`streaming=false`); streaming renders only update hints.
		useEffect(() => {
			if (owner && checklistMessageId)
				owner.setLiveTasks(checklistMessageId, tasks, streaming);
		}, [owner, checklistMessageId, tasks, streaming]);
		const { pipelineKey, remarkPlugins, rehypePlugins } = useMathPipeline(
			trimmed,
			linkify,
			credentialCitations,
			localImages !== undefined,
			skillNames,
			inlineQuotes,
			inlineQuoteSentinel,
		);
		const style = useStyleVariables(styleProps);
		/*
		 * The pre-scan runs on the SAME string the parse does, so the suspects and the
		 * tokens the plugin will meet cannot drift on a leading newline.
		 */
		const evidenceKey = useLinkEvidenceKey(trimmed, linkify, documentId);
		const hasWidgets = Boolean(inserts?.length);
		const baseComponents = linkify
			? credentialCitations
				? hasWidgets
					? RICH_MARKDOWN_COMPONENTS_WITH_CITATIONS
					: MARKDOWN_COMPONENTS_WITH_CITATIONS
				: hasWidgets
					? RICH_MARKDOWN_COMPONENTS
					: MARKDOWN_COMPONENTS
			: credentialCitations
				? hasWidgets
					? RICH_MARKDOWN_COMPONENTS_WITH_CITATIONS_NO_PILLS
					: MARKDOWN_COMPONENTS_WITH_CITATIONS_NO_PILLS
				: hasWidgets
					? RICH_MARKDOWN_COMPONENTS_NO_PILLS
					: MARKDOWN_COMPONENTS_NO_PILLS;
		const inline = useMemo(
			() =>
				inserts?.length
					? [
							...rehypePlugins,
							() => (tree: Root) =>
								placeMarkdownInserts(tree, trimmed, inserts),
						]
					: rehypePlugins,
			[rehypePlugins, inserts, trimmed],
		);
		// Widget-bearing rows keep this full-document tree for both phases. Only
		// closed explicit links are active while the tail is still being written.
		const scannerRef = useRef<BlockScanner | null>(null);
		let openStart: number | undefined;
		if (streaming) {
			scannerRef.current ??= createBlockScanner();
			scanMarkdownBlocks(scannerRef.current, trimmed);
			// The last completed fence also closed the prose before its slot,
			// even when CommonMark merges list items across the removed fence.
			const widgetBoundary = inserts?.[inserts.length - 1]?.offset ?? 0;
			openStart = Math.max(scannerRef.current.blockStart, widgetBoundary);
		}
		const context = useMemo(
			() => ({ inserts, openStart }),
			[inserts, openStart],
		);

		// Identical prose may also appear on a peer or outside the transcript.
		// A cached element carrying a local target must never cross that boundary.
		const urlTransform =
			localImages === undefined
				? LINK_URL_TRANSFORM
				: localImages
					? LOCAL_REPLY_URL_TRANSFORM
					: OTHER_REPLY_URL_TRANSFORM;
		const holdFence =
			pendingInlineUi && (trimmed.includes("```") || trimmed.includes("~~~"));
		const body =
			!hasWidgets && !streaming && !holdFence ? (
				renderCachedMarkdown(
					`${pipelineKey}\u0000${linkify ? 1 : 0}${credentialCitations ? 1 : 0}${localImages ?? ""}\u0000${evidenceKey}\u0000${trimmed}`,
					trimmed,
					{
						remarkPlugins,
						rehypePlugins,
						urlTransform,
						components: baseComponents,
					},
				)
			) : (
				<ReactMarkdown
					remarkPlugins={
						holdFence
							? [...remarkPlugins, remarkPendingInlineUi]
							: remarkPlugins
					}
					rehypePlugins={inline}
					urlTransform={urlTransform}
					components={baseComponents}
				>
					{trimmed}
				</ReactMarkdown>
			);

		const contentTree =
			inlineQuotes && inlineQuotes.length > 0 ? (
				<InlineQuotesContext.Provider value={inlineQuotes}>
					{body}
				</InlineQuotesContext.Provider>
			) : (
				body
			);

		return (
			<div
				className={cn("lo-markdown", USER_CONTENT_CLASS, className)}
				style={style}
			>
				<MarkdownInsertContext.Provider value={context}>
					<BridgeMentionsEnabled.Provider
						value={bridgeMentions && !streaming && linkify}
					>
						<TaskLines.Provider value={tasks}>{contentTree}</TaskLines.Provider>
					</BridgeMentionsEnabled.Provider>
				</MarkdownInsertContext.Provider>
			</div>
		);
	},
);

MarkdownRenderer.displayName = "MarkdownRenderer";

/**
 * Render counts of the streaming path, read by
 * `scripts/streaming-live-markdown.test.mjs` and nothing else.
 *
 * WHY IT IS IN THE PRODUCT CODE. "Only the tail re-renders while it grows" is
 * the property the block split exists for, and a DOM-mutation observer cannot
 * show it (a wasted re-render that produces the same DOM mutates nothing). A
 * counter bumped where a block's markdown is actually (re)built is the only
 * direct witness, and an integer increment per block render is below anything a
 * frame can feel. `settled` counts renders of a CLOSED block, `tail` renders of
 * the block still being written.
 */
export const streamingRenderStats = { settled: 0, tail: 0, markdown: 0 };

/**
 * The open block's component map: the shipped map with the anchor made inert.
 *
 * A half-written link target is not a target: `https://example.com/pl` would
 * autolink to a URL that does not exist, and a complete `[label](url)` is still
 * inside a paragraph that may yet grow. The label/URL text paints in place and
 * the anchor appears when the block closes - the guarantee the old plain-text tail
 * gave (`a block still being written has no anchor`), kept now that the tail is
 * parsed. A fragment, not a `<span>`, so the DOM differs from the closed form by
 * the anchor element alone.
 */
const OPEN_BLOCK_COMPONENTS: Components = {
	...MARKDOWN_COMPONENTS,
	a: ({ children }) => <>{children}</>,
};

// A batch can paint multiple leaves. Index the actual spans for selection
// compaction and their source intervals so a rewrite cannot create new spans.
const inkNodes = new WeakMap<
	InkBatch,
	Map<HTMLSpanElement, readonly [number, number]>
>();

function selectionRanges(root: HTMLElement | null) {
	const ranges: Range[] = [];
	const selection = root?.ownerDocument.getSelection();
	if (!root || !selection) return ranges;
	for (let i = 0; i < selection.rangeCount; i++) {
		const range = selection.getRangeAt(i);
		if (range.intersectsNode(root)) ranges.push(range);
	}
	return ranges;
}

function anchorsSelection(batch: InkBatch, ranges: readonly Range[]) {
	if (ranges.length === 0) return false;
	for (const span of inkNodes.get(batch)?.keys() ?? []) {
		const before = span.previousSibling;
		// The preceding text can grow when this boundary disappears. Retain
		// that boundary as well if a range or caret is in the preceding node.
		if (
			ranges.some(
				(range) =>
					range.intersectsNode(span) ||
					(before !== null && range.intersectsNode(before)),
			)
		)
			return true;
	}
	return false;
}

const AnimatedInk = memo(function AnimatedInk({
	text,
	start,
	batch,
}: { text: string; start: number; batch: InkBatch }) {
	// When Markdown re-parents an existing leaf, the new DOM node inherits the
	// original clock. No keyframe can start over just because the parser gained
	// an emphasis/list marker. A normal append keeps this span and its clock.
	const [delay] = useState(() =>
		batch.paintedAt === undefined
			? undefined
			: `${batch.paintedAt - performance.now()}ms`,
	);
	const ref = useRef<HTMLSpanElement>(null);
	const end = start + text.length;
	useLayoutEffect(() => {
		const span = ref.current;
		if (!span) return;
		const nodes =
			inkNodes.get(batch) ??
			new Map<HTMLSpanElement, readonly [number, number]>();
		inkNodes.set(batch, nodes);
		nodes.set(span, [start, end]);
		return () => {
			nodes.delete(span);
		};
	}, [batch, start, end]);
	return (
		<span
			ref={ref}
			className={batch.static ? undefined : "lo-stream-ink"}
			style={
				batch.static || delay === undefined
					? undefined
					: { animationDelay: delay }
			}
		>
			{text}
		</span>
	);
});

const inkLeaf: Components["span"] = ({ node, children, ...props }) => {
	const pieces = (node as InkText | undefined)?.[STREAM_INK];
	if (!pieces) return <span {...props}>{children}</span>;
	return (
		<>
			{pieces.map(({ text, start, batch }) =>
				batch ? (
					<AnimatedInk
						key={batch.start}
						text={text}
						start={start}
						batch={batch}
					/>
				) : (
					text
				),
			)}
		</>
	);
};
const INK_CLOSED_COMPONENTS: Components = {
	...MARKDOWN_COMPONENTS,
	span: inkLeaf,
};
const INK_OPEN_COMPONENTS: Components = {
	...OPEN_BLOCK_COMPONENTS,
	span: inkLeaf,
};

type StreamingBlockBodyProps = {
	source: string;
	closed: boolean;
	open?: ReturnType<typeof openFenceOf>;
	ink?: readonly InkBatch[];
	checklistMessageId?: string;
	candidateIndexOffset?: number;
};

const BLOCK_NEWLINE = /\r\n?|\n/;
function visibleLineAt(content: string, offset: number): number {
	return content.slice(0, offset).split(BLOCK_NEWLINE).length - 1;
}

/**
 * Per-block task map for `StreamingBlockBody`, keyed by line index inside `display`
 * (the exact string handed to the Markdown parser) so `MarkdownListItem` finds
 * markers via `node.position.start.line - 1`. Only physical marker ordinals feed
 * `index`, keeping global candidate indices identical to the whole-answer basis.
 */
function blockTaskLines(
	messageId: string | undefined,
	display: string,
	candidateIndexOffset: number,
): ReadonlyMap<number, ChecklistMarker> | null {
	if (!messageId || !display.includes("[")) return null;
	const tasks = new Map<number, ChecklistMarker>();
	let ordinal = 0;
	for (const [line, raw] of display.split(BLOCK_NEWLINE).entries()) {
		const match = checklistMarkerLine(raw);
		if (!match) continue;
		tasks.set(line, {
			message_id: messageId,
			index: candidateIndexOffset + ordinal,
			// Placeholder only: live state keys on (message_id, index), and the
			// settled whole-answer stamp replaces this at flush time.
			source: "",
			initial: match[1] !== " ",
			streaming: true,
		});
		ordinal++;
	}
	return tasks;
}

// Only the growing, unlinked, non-math pipeline can use the prose shortcut.
const OPEN_PROSE_PLUGINS = [...REPLY_PIPELINES["000"], remarkStreamingProse];

const StreamingBlockBody = memo(
	function StreamingBlockBody({
		source,
		closed,
		open,
		ink,
		checklistMessageId,
		candidateIndexOffset = 0,
	}: StreamingBlockBodyProps) {
		streamingRenderStats.markdown += 1;
		const display = useMemo(
			() => (closed ? source : closeOpenMarkdown(source, open)),
			[closed, source, open],
		);
		// Match settled MarkdownRenderer: a null owner (remote/bridge/child scope)
		// renders raw GFM fallback, never disabled ghost task circles.
		const owner = useContext(ChecklistContext);
		const liveChecklistId = owner ? checklistMessageId : undefined;
		const tasks = useMemo(
			() => blockTaskLines(liveChecklistId, display, candidateIndexOffset),
			[liveChecklistId, display, candidateIndexOffset],
		);
		const { pipelineKey, remarkPlugins, rehypePlugins } = useMathPipeline(
			display,
			closed,
			false,
			true,
		);
		// The evidence callback must rerender this parse, not its memoized parent.
		const evidenceKey = useLinkEvidenceKey(source, closed);
		const plugins = useMemo(
			() =>
				ink === undefined
					? rehypePlugins
					: [
							...rehypePlugins,
							() => (tree: Root) => markStreamingInk(tree, source, ink),
						],
			[rehypePlugins, source, ink],
		);
		// Closing a Markdown block does not settle its message. Don't share the
		// filtered element with the settled renderer's literal Markdown cache.
		const pendingUi = display.includes(INLINE_UI_FENCE);
		if (closed && ink === undefined && !pendingUi) {
			return (
				<TaskLines.Provider value={tasks}>
					{renderCachedMarkdown(
						`${pipelineKey}\u0000stream\u0000${evidenceKey}\u0000${display}`,
						display,
						{
							remarkPlugins,
							rehypePlugins,
							urlTransform: OTHER_REPLY_URL_TRANSFORM,
							components: MARKDOWN_COMPONENTS,
						},
					)}
				</TaskLines.Provider>
			);
		}
		return (
			<TaskLines.Provider value={tasks}>
				<ReactMarkdown
					remarkPlugins={
						pendingUi
							? [...remarkPlugins, remarkPendingInlineUi]
							: !closed && remarkPlugins === REPLY_PIPELINES["000"]
								? OPEN_PROSE_PLUGINS
								: remarkPlugins
					}
					rehypePlugins={plugins}
					urlTransform={OTHER_REPLY_URL_TRANSFORM}
					components={
						ink === undefined
							? closed
								? MARKDOWN_COMPONENTS
								: OPEN_BLOCK_COMPONENTS
							: closed
								? INK_CLOSED_COMPONENTS
								: INK_OPEN_COMPONENTS
					}
				>
					{display}
				</ReactMarkdown>
			</TaskLines.Provider>
		);
	},
	(previous, next) => {
		if (
			previous.source !== next.source ||
			previous.closed !== next.closed ||
			previous.open !== next.open ||
			previous.checklistMessageId !== next.checklistMessageId ||
			previous.candidateIndexOffset !== next.candidateIndexOffset
		)
			return false;
		if (previous.ink === next.ink) return true;
		if (!previous.ink || !next.ink) return false;
		// The fixed lead of an open fence must not reparse merely because bytes
		// arrived somewhere in its literal body. Compare only batches it can see.
		for (let i = 0; ; i++) {
			const a = previous.ink[i];
			const b = next.ink[i];
			const aInBody = a !== undefined && a.start < next.source.length;
			const bInBody = b !== undefined && b.start < next.source.length;
			if (!aInBody && !bInBody) return true;
			if (a !== b) return false;
		}
	},
);

/**
 * One block of a streaming message - closed, or still being written.
 *
 * THE SAME COMPONENT, AT THE SAME KEY, FOR BOTH. A closed block's source is
 * frozen, so `memo` (compared on `source` and `closed`) parses it on the frame it
 * closes and never again - the whole point of the block split. The block still
 * being written used to be painted as literal text, which is what put raw
 * backticks and asterisks on screen for the second or two before its paragraph
 * closed and then re-typeset them (operator report: `` `InfoList` `` read as
 * literal backticks, then jumped to a code span). It is now parsed too, through
 * `closeOpenMarkdown`, which appends the closers the writer has not typed yet so
 * the parse sees a well-formed block. And because it is the same component at the
 * same key (`blocks.length` is the open block's index, and becomes its closed
 * index when it closes) the hand-over from "open" to "closed" is a prop change on
 * a mounted element: the DOM the reader is looking at is the DOM that settles,
 * with no remount, no re-layout and no flash.
 *
 * COST. The open block is re-parsed per frame; closed blocks never. The cost
 * grows with the size of the OPEN BLOCK, not of the message - and one block can
 * be message-sized (a 300-item list, a 13 KB paragraph, a 200-row table), where
 * measured per-flush cost passes the 16.7 ms frame (QA Q5: p50 10.6 ms for a
 * 22 KB list). The scanner splits a list per item only when blank lines do, so
 * that case is a known limit of this design, not a bound. The one block whose
 * size is unbounded in practice and that IS cheap is an open code fence, which
 * is why it is NOT parsed per frame: its body is painted directly into the exact
 * `<pre><code class="language-x">` a parse would produce (`OpenFenceBody`), so a
 * growing fence costs one text-node update per frame. Nested fences are the
 * exception and take the parsed path (see `fence` below).
 *
 * LINKIFY follows `closed`: a closed block's source can never change again, so a
 * path inside it is a finished path; the open block is never scanned
 * (`/Users/x/opoint-renewal-2026-09-1` must not become a link to a path that does
 * not exist). That is the one deliberate difference between the two states.
 *
 * The plugin set is derived from the block's own source by the same hook the
 * completed render uses, so a block holding LaTeX reaches its final layout as
 * soon as the KaTeX stylesheet resolves and completion is a no-op for it.
 * `citations` is OFF: nothing on this path is a user turn, so a chip here could
 * only dress up text the MODEL wrote.
 */
const ParsedBlock = memo(
	({
		source,
		closed,
		ink,
		checklistMessageId,
		candidateIndexOffset,
	}: {
		source: string;
		closed: boolean;
		ink?: readonly InkBatch[];
		checklistMessageId?: string;
		candidateIndexOffset?: number;
	}) => {
		if (closed) streamingRenderStats.settled += 1;
		else streamingRenderStats.tail += 1;
		/*
		 * A fence nested in a list item or quote is NOT painted directly: its `<pre>`
		 * belongs inside that item, and a sibling `<pre>` would move into it on close
		 * (review R1-m1). It takes the parsed path, with only its closer appended.
		 */
		const previousFence = useRef<Parameters<typeof openFenceOf>[1]>(undefined);
		const open = useMemo(() => {
			const fence = closed ? null : openFenceOf(source, previousFence.current);
			// Only a compatible source can use this hint; even an interrupted
			// render cannot supply a stale opener to a corrected block.
			previousFence.current = fence ? { source, fence } : undefined;
			return fence;
		}, [closed, source]);
		const fence = open !== null && !open.nested ? open : null;
		return (
			<>
				{(fence === null || fence.before.trim() !== "") && (
					<StreamingBlockBody
						source={fence?.before ?? source}
						closed={closed}
						open={fence ? undefined : open}
						ink={ink}
						checklistMessageId={checklistMessageId}
						candidateIndexOffset={candidateIndexOffset}
					/>
				)}
				{fence && <OpenFenceBody info={fence.info} body={fence.body} />}
			</>
		);
	},
);

ParsedBlock.displayName = "ParsedBlock";

/**
 * The body of a code fence that has not closed yet, in the DOM a parse yields.
 *
 * `<pre><code class="language-ts">body\n</code></pre>` is what react-markdown
 * produces for the closed fence, so the hand-over to it moves no pixel. The
 * trailing newline is the parse's own (a code node's value ends with one) and
 * renders as nothing inside `pre`. A `mermaid` fence is painted here too, as
 * plain code: the parse routes a CLOSED one to the diagram, and a half-written
 * diagram is an error card, so it stays source until it closes.
 */
const OpenFenceBody = ({ info, body }: { info: string; body: string }) => {
	const language = info.split(WHITESPACE_RUN)[0];
	// A growing top-level fence takes this fast path instead of remark.
	if (pendingFence(language, body === "" && info === language)) return null;
	/*
	 * `dir="ltr"` on both, exactly as the closed fence carries them
	 * (`rehypeBlockDirection` pins the parse's `pre`, `MARKDOWN_COMPONENTS.code`
	 * its `code`). This path paints without either, so without the pin an open
	 * fence under ur inherited the document's rtl - right-aligned - and jumped
	 * left the moment it closed (code review round 1, R1-2).
	 */
	return (
		<pre dir="ltr">
			<code dir="ltr" className={language ? `language-${language}` : undefined}>
				{body === "" ? "" : `${body}${body.endsWith("\n") ? "" : "\n"}`}
			</code>
		</pre>
	);
};

type StreamingMarkdownProps = {
	content: string;
	styleProps?: MarkdownStyleProps;
	className?: string;
	animateInk?: boolean;
	/** True only for a live model-tail arrival, never because a row mounted. */
	revealOnMount?: boolean;
	/** Durable assistant message id enabling live interactive task checkboxes. */
	checklistMessageId?: string;
	/** The full projected message before quote/spoken-summary display splits. */
	checklistSource?: string;
	checklistStart?: number;
};

const NO_INK: readonly InkBatch[] = [];
type PaintedStream = {
	content: string;
	openStart: number;
	openEnd: number;
	openInk: readonly InkBatch[] | undefined;
	pendingStart: number;
	pendingSource: string | null;
	pendingInk: readonly InkBatch[] | undefined;
	closedEnd: number;
	closedElements: readonly ReactElement<{
		source: string;
		ink?: readonly InkBatch[];
		checklistMessageId?: string;
		candidateIndexOffset?: number;
	}>[];
	animateInk: boolean;
};

/**
 * Renders markdown as it streams in.
 *
 * Two halves, and the split is what bounds the cost:
 *
 * - Everything up to the last closed block boundary is parsed markdown, one
 *   memoised `ParsedBlock` per block. Each is parsed on the frame it closes.
 * - The block still being written is parsed too, optimistically closed
 *   (`closeOpenMarkdown`), as the SAME component at the SAME key its closed form
 *   will have - so inline code, emphasis, lists and headings are formatted the
 *   moment they are written, and the block settles in place.
 *
 * Per-frame work is therefore proportional to ONE block (the open one), never to
 * the message: the property the naive full-document re-parse lacks.
 *
 * The reveal is an annotation on the same parsed tree, not a second renderer
 * or a pacing queue. Only source-matched prose can get an inline opacity span;
 * literal, interactive and ambiguous leaves keep their existing paint path.
 */
const StreamingMarkdownImpl: FC<StreamingMarkdownProps> = ({
	content,
	styleProps,
	className,
	animateInk = false,
	revealOnMount = false,
	checklistMessageId,
	checklistSource,
	checklistStart = 0,
}) => {
	const painted = useRef<PaintedStream | null>(null);
	const rootRef = useRef<HTMLDivElement>(null);
	// During a local pointer gesture, a collapsed selection can still be the
	// start of a drag. End the hold even if the pointer is released outside.
	const drag = useRef<AbortController | null>(null);
	useEffect(() => () => drag.current?.abort(), []);
	const beginDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
		if (!event.isPrimary || event.button !== 0) return;
		const win = event.currentTarget.ownerDocument.defaultView;
		if (!win) return;
		drag.current?.abort();
		const hold = new win.AbortController();
		const pointerId = event.pointerId;
		drag.current = hold;
		const release = (end: Event) => {
			if ("pointerId" in end && end.pointerId !== pointerId) return;
			hold.abort();
			if (drag.current === hold) drag.current = null;
		};
		const options = { capture: true, signal: hold.signal };
		win.addEventListener("pointerup", release, options);
		win.addEventListener("pointercancel", release, options);
		// Focus moving off a descendant is not the end of a pointer gesture.
		win.addEventListener("blur", release, { signal: hold.signal });
	};
	const scannerRef = useRef<BlockScanner | null>(null);
	if (scannerRef.current === null) {
		scannerRef.current = createBlockScanner();
	}
	const scanner = scannerRef.current;

	// Scanning during render is safe here because it is a pure function of
	// `content` into state that is itself derived from `content`: a re-render
	// with the same string re-derives the same blocks and the same tail. Doing
	// it in an effect would paint one frame of stale text per chunk.
	scanMarkdownBlocks(scanner, content);

	const { blockStart } = scanner;
	const tailEnd = blockStart + trimmedEndLength(content.slice(blockStart));
	/*
	 * A PENDING BLANK RUN FOLLOWED BY AN INCOMPLETE NEXT LINE is two paragraphs,
	 * though the scanner correctly waits for the complete line before closing the
	 * first (`markdown-blocks.ts`: it has to see whether the next line continues a
	 * list). For a block that is neither a list, indented code nor a fence a blank
	 * line always ends it, so the first paragraph is final NOW: it is handed to a
	 * closed `ParsedBlock` at the index the scanner will give it a frame later (the
	 * source string is the scanner's own, so the memo holds and nothing re-renders),
	 * and the second paragraph is the open block. Without this the whole span was
	 * one open block that split in two when the line completed, remounting the
	 * paragraph the reader was looking at.
	 */
	let pendingClosed: string | null = null;
	let openStart = blockStart;
	if (
		(scanner.kind === "other" ||
			((scanner.kind === "list" || scanner.kind === "indented-code") &&
				PARTIAL_LINE_ENDS_BLOCK.test(content.slice(scanner.cursor)))) &&
		scanner.fence === null &&
		scanner.blankRunStart >= blockStart &&
		scanner.cursor < tailEnd &&
		content.slice(scanner.cursor, tailEnd).trim().length > 0
	) {
		pendingClosed = content.slice(blockStart, scanner.blankRunStart);
		openStart = scanner.cursor;
	}
	const tail = content.slice(openStart, tailEnd);
	const previous = painted.current;
	const extendsPaint =
		previous !== null && content.startsWith(previous.content);
	const canReveal =
		animateInk &&
		(previous === null ? revealOnMount : extendsPaint && previous.animateInk);
	const freshAt = canReveal ? (previous?.content.length ?? 0) : content.length;
	const newBatches: InkBatch[] = [];
	const now = performance.now();
	let ranges: Range[] | undefined;
	const inkFor = (source: string, start: number, key: number) => {
		// Eligibility controls minting, not DOM ownership. A gap or rewrite
		// elsewhere cannot take the already painted segments from this block.
		const oldClosed = previous?.closedElements[key];
		let prior: readonly InkBatch[] | undefined;
		const before =
			!extendsPaint && previous?.openStart === start
				? previous.content.slice(start, previous.openEnd)
				: undefined;
		if (previous?.openStart === start && (extendsPaint || source === before)) {
			prior = previous.openInk;
		} else if (
			before !== undefined &&
			previous &&
			key ===
				previous.closedElements.length + Number(previous.pendingSource !== null)
		) {
			// A same-block correction reparses the whole block. Keep only the
			// ink ownership proved by its unchanged source prefix, so an intact
			// formatted leaf can reconcile without keeping rewritten words in ink.
			prior = retainInkPrefix(
				before,
				source,
				previous.openInk ?? NO_INK,
				(batch) => inkNodes.get(batch)?.values() ?? [],
			);
		} else if (
			previous?.pendingStart === start &&
			source === previous.pendingSource
		) {
			prior = previous.pendingInk;
		} else if (oldClosed?.props.source === source) {
			prior = oldClosed.props.ink;
		}
		// Keep the same React leaf type even when starting from a static seed;
		// the first new sibling must not replace its existing text node.
		prior ??= NO_INK;
		if (!canReveal) {
			// Catch-up may extend or reparent an existing span. Keep its key
			// and boundary, but settle this block's ink without replay on resume.
			if (
				previous?.openStart === start &&
				start + source.length > previous.openEnd &&
				extendsPaint &&
				prior.some((batch) => !batch.static)
			) {
				prior = prior.map((batch) =>
					batch.static ? batch : { ...batch, static: true },
				);
			}
			return prior;
		}
		// Trailing whitespace was trimmed in the previous open block. Its
		// first visible appearance belongs to this append, not the old node.
		const freshSource =
			canReveal && previous?.openStart === start
				? Math.min(freshAt, previous.openEnd)
				: freshAt;
		const first = Math.max(0, freshSource - start);
		if (content === previous?.content || first >= source.length) return prior;
		let expired = 0;
		while (
			expired < prior.length &&
			now - (prior[expired].paintedAt ?? now) >= INK_DURATION_MS
		)
			expired++;
		if (expired > 0 && drag.current === null) {
			ranges ??= selectionRanges(rootRef.current);
			const activeRanges = ranges;
			prior =
				activeRanges.length === 0
					? prior.slice(expired)
					: prior.filter(
							(batch, i) =>
								i >= expired || anchorsSelection(batch, activeRanges),
						);
		}
		const cut = nextInkStart(source, first);
		if (cut === null) return prior;
		const batch: InkBatch = { start: cut };
		newBatches.push(batch);
		return [...prior, batch];
	};

	// Append reuses the closed array without revisiting old blocks. On a
	// rewrite the scanner has reset; reuse only same-key, same-source blocks
	// it actually closed again. Changed Markdown still goes through the parser.
	let closedEnd = extendsPaint ? previous.closedEnd : 0;
	let closedElements = extendsPaint ? previous.closedElements : [];
	if (closedElements.length < scanner.blocks.length) {
		const next = closedElements.slice();
		for (let key = next.length; key < scanner.blocks.length; key++) {
			const source = scanner.blocks[key];
			const start = content.indexOf(source, closedEnd);
			// Computed once per closed block: append-only streaming never shifts a
			// closed block's candidate base, so its memoized element is reused as-is.
			const candidateBase = checklistMessageId
				? checklistBlockBase(
						checklistSource ?? content,
						checklistStart,
						content,
						visibleLineAt(content, start),
					)
				: 0;
			const old = previous?.closedElements[key];
			next.push(
				!extendsPaint &&
					old?.props.source === source &&
					old.props.candidateIndexOffset === candidateBase ? (
					old
				) : (
					<ParsedBlock
						key={key}
						source={source}
						closed
						ink={inkFor(source, start, key)}
						checklistMessageId={checklistMessageId}
						candidateIndexOffset={candidateBase}
					/>
				),
			);
			closedEnd = start + source.length;
		}
		closedElements = next;
	}
	const openInk = inkFor(
		tail,
		openStart,
		closedElements.length + Number(pendingClosed !== null),
	);
	const pendingInk =
		pendingClosed === null
			? undefined
			: inkFor(pendingClosed, blockStart, closedElements.length);
	useLayoutEffect(() => {
		// A commit shares one elapsed-time origin across Markdown blocks. It
		// preserves their fade phase on reparent; it never schedules a start.
		const now = performance.now();
		for (const batch of newBatches) batch.paintedAt ??= now;
		painted.current = {
			content,
			openStart,
			openEnd: tailEnd,
			openInk,
			pendingStart: blockStart,
			pendingSource: pendingClosed,
			pendingInk,
			closedElements,
			closedEnd,
			animateInk,
		};
	});
	const style = useStyleVariables(styleProps);
	return (
		<div
			ref={rootRef}
			onPointerDownCapture={beginDrag}
			className={cn("lo-markdown", USER_CONTENT_CLASS, className)}
			style={style}
		>
			{/*
			 * ONE keyed list, closed blocks then the pending paragraph then the open
			 * block. They used to be three sibling slots, and React identifies a child
			 * by slot AND key: a block moving from the open slot to the pending slot
			 * to the array was a remount each time (every block was rendered twice,
			 * measured by `streamingRenderStats`), which is a DOM replacement under
			 * the reader. During an append the index stays stable, and the open
			 * block's key is the index it will hold once closed.
			 */}
			{[
				...closedElements,
				...(pendingClosed === null
					? []
					: [
							<ParsedBlock
								key={closedElements.length}
								source={pendingClosed}
								closed
								ink={pendingInk}
								checklistMessageId={checklistMessageId}
								candidateIndexOffset={
									checklistMessageId
										? checklistBlockBase(
												checklistSource ?? content,
												checklistStart,
												content,
												visibleLineAt(content, blockStart),
											)
										: 0
								}
							/>,
						]),
				...(tail === ""
					? []
					: [
							<ParsedBlock
								key={closedElements.length + Number(pendingClosed !== null)}
								source={tail}
								closed={false}
								ink={openInk}
								checklistMessageId={checklistMessageId}
								candidateIndexOffset={
									checklistMessageId
										? checklistBlockBase(
												checklistSource ?? content,
												checklistStart,
												content,
												visibleLineAt(content, openStart),
											)
										: 0
								}
							/>,
						]),
			]}
		</div>
	);
};

/*
 * `memo` skips the block scan and element list when the row re-renders for
 * unrelated record fields. Every actual text delta still reaches this renderer
 * immediately.
 */
export const StreamingMarkdown = memo(StreamingMarkdownImpl);
StreamingMarkdown.displayName = "StreamingMarkdown";
