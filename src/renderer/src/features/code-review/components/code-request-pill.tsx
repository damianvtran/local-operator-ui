import { USER_CONTENT_CLASS } from "@shared/analytics/autocapture-privacy";
import {
	Badge,
	HoverCard,
	HoverCardContent,
	type HoverCardContentProps,
	HoverCardTrigger,
} from "@shared/components/ui";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { showErrorToast } from "@shared/utils/toast-manager";
import {
	Check,
	Clock3,
	Copy,
	ExternalLink,
	GitMerge,
	GitPullRequest,
	GitPullRequestClosed,
	GitPullRequestDraft,
	Github,
	Gitlab,
	Link2,
} from "lucide-react";
import type {
	FC,
	ReactElement,
	FocusEvent as ReactFocusEvent,
	KeyboardEvent as ReactKeyboardEvent,
	ReactNode,
	RefObject,
} from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { t } from "../../../../../i18n/messages";
import type { DesktopCodeRequestRow } from "../../../../../shared/desktop-contract";
import {
	type ParsedCodeRequestUrl,
	extractCollapsibleLabel,
	lookupCodeRequestRow,
	parseCodeRequestUrl,
	pillDisplayLabel,
	shouldCollapseCodeRequestLabel,
} from "../code-request-url";
import {
	CodeRequestPreview,
	useInlineCodeRequest,
} from "../code-requests-context";
import {
	ciClause,
	forgeSigil,
	rowIsLoading,
	rowNotice,
	statePill,
} from "../code-review-model";

const COPY_FEEDBACK_MS = 1500;
const LEADING_AT = /^@+/;
const SAFE_HTTP_HREF = /^https?:\/\//i;
const STANDARD_HOSTS = new Set([
	"github.com",
	"www.github.com",
	"gitlab.com",
	"www.gitlab.com",
	"gitea.com",
	"www.gitea.com",
	"codeberg.org",
	"www.codeberg.org",
]);

/**
 * Module-level coordinator for uncontrolled PR/MR pill hover cards so opening
 * a card via pointer or keyboard focus immediately closes any sibling open
 * card, preventing two hover cards from coexisting on screen.
 */
type PillOpenedListener = (openedId: number) => void;
let nextPillId = 1;
const activePillListeners = new Set<PillOpenedListener>();

function notifyPillOpened(openedId: number): void {
	for (const listener of activePillListeners) {
		listener(openedId);
	}
}

/**
 * Copy a PR/MR URL to the clipboard without importing `chat/utils/link-open`
 * (which transitively pulls `@features/chat/*` into non-chat surfaces like
 * Team Bridge and Projects). Preserves the same failure toast as `copyTarget`.
 */
async function copyUrlToClipboard(text: string): Promise<boolean> {
	try {
		if (!navigator.clipboard?.writeText) {
			throw new Error("Clipboard API unavailable");
		}
		await navigator.clipboard.writeText(text);
		return true;
	} catch (error) {
		console.error("Failed to copy: ", error);
		showErrorToast(t("ui.notices.files.copy_failed"));
		return false;
	}
}

const CI_TONE_CLASS = {
	plain: "text-ink-muted",
	danger: "text-danger",
	muted: "text-ink-dim",
} as const;

export type CodeRequestPillState =
	| "open"
	| "merged"
	| "draft"
	| "closed"
	| "pending"
	| "link-only"
	| "unknown";

export type ResolvedCodeRequestPill = {
	parsed: ParsedCodeRequestUrl;
	row: DesktopCodeRequestRow | null;
};

/**
 * Pure gate shared by all markdown renderers: returns the parsed PR/MR + any
 * matching session ledger row when this anchor should collapse into an inline
 * pill, or `null` when it must remain a normal link.
 */
export function resolveCodeRequestPill(
	href: string | undefined,
	children: ReactNode,
	rows?: ReadonlyMap<string, DesktopCodeRequestRow> | null,
): ResolvedCodeRequestPill | null {
	if (typeof href !== "string") return null;
	const label = extractCollapsibleLabel(children);
	if (label === null) return null;
	const parsed = parseCodeRequestUrl(href, rows);
	if (!parsed) return null;
	if (!shouldCollapseCodeRequestLabel(label, parsed, href)) return null;
	return {
		parsed,
		row: lookupCodeRequestRow(parsed, rows),
	};
}

/** Derive the pill's semantic state from a fetched row (or its absence). */
export function codeRequestPillState(
	row: DesktopCodeRequestRow | null,
): CodeRequestPillState {
	if (row && !row.link_only && row.summary) {
		const { state, draft } = row.summary;
		if (state === "merged" || state === "closed") return state;
		if (draft) return "draft";
		return state === "open" ? "open" : "unknown";
	}
	if (row && rowIsLoading(row)) return "pending";
	return "link-only";
}

const PILL_ICONS = {
	open: [GitPullRequest, "text-info"],
	merged: [GitMerge, "text-success"],
	closed: [GitPullRequestClosed, "text-danger"],
	draft: [GitPullRequestDraft, "text-warning"],
	pending: [Clock3, "text-ink-dim"],
	"link-only": [Link2, "text-ink-dim"],
	unknown: [Link2, "text-ink-dim"],
} as const;

function PillStateIcon({ state }: { state: CodeRequestPillState }) {
	const [Icon, tone] = PILL_ICONS[state];
	return (
		<Icon
			className={cn("size-3 shrink-0 self-center", tone)}
			aria-hidden={true}
		/>
	);
}

function ForgeGlyph({ forge }: { forge: string }) {
	switch (forge) {
		case "github":
			return (
				<Github
					className={cn("size-3.5 shrink-0 text-ink-dim")}
					aria-hidden={true}
				/>
			);
		case "gitlab":
			return (
				<Gitlab
					className={cn("size-3.5 shrink-0 text-ink-dim")}
					aria-hidden={true}
				/>
			);
		case "gitea":
			return (
				<svg
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					strokeWidth={2}
					strokeLinecap="round"
					strokeLinejoin="round"
					className={cn("size-3.5 shrink-0 text-ink-dim")}
					aria-hidden={true}
					data-forge-glyph="gitea"
				>
					<path d="M17 7h1a3 3 0 1 1 0 6h-1" />
					<path d="M4 7h13v8a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4Z" />
					<path d="M10.5 7v7" />
					<path d="M10.5 11.5 13 13.5" />
				</svg>
			);
		default:
			return (
				<GitPullRequest
					className={cn("size-3.5 shrink-0 text-ink-dim")}
					aria-hidden={true}
				/>
			);
	}
}

export type CodeRequestHoverIdentity = {
	forge: string;
	host: string;
	project: string;
	number: number;
};

/**
 * Derive forge/host/project/number identity for a `DesktopCodeRequestRow` by
 * parsing `row.url` first and falling back to the row's wire fields (plus URL
 * hostname if `row.host` is empty) so custom/self-hosted URLs render cleanly.
 */
export function resolveCodeRequestHoverIdentity(
	row: DesktopCodeRequestRow,
): CodeRequestHoverIdentity {
	const parsed = parseCodeRequestUrl(row.url);
	if (parsed) {
		return {
			forge: parsed.forge,
			host: parsed.host,
			project: parsed.project,
			number: parsed.number,
		};
	}
	let host = row.host?.trim().toLowerCase() ?? "";
	if (!host && row.url) {
		try {
			host = new URL(row.url).hostname.toLowerCase();
		} catch {
			host = "";
		}
	}
	return {
		forge: row.forge,
		host,
		project: row.project,
		number: row.number,
	};
}

type CodeRequestHoverCardBaseProps = {
	href: string;
	identity: CodeRequestHoverIdentity;
	parsed?: ParsedCodeRequestUrl;
	onIntent?: () => void;
	row: DesktopCodeRequestRow | null;
	side?: HoverCardContentProps["side"];
	align?: HoverCardContentProps["align"];
	sideOffset?: number;
	closeOnTriggerClick?: boolean;
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
	children: ReactElement;
};

/**
 * Shared PR/MR hover detail card wrapper used by both inline `CodeRequestPill`
 * anchors and Overview sidebar PR rows (`CodeRequestRowHoverCard`). Owns the
 * Radix HoverCard lifecycle, single-open-card coordination, capture-phase
 * scroll dismissal, keyboard copy (`Cmd/Ctrl+C`), ArrowDown/Escape focus
 * transfer, and rich PR/MR metadata rendering.
 */
const CodeRequestHoverCardBase: FC<CodeRequestHoverCardBaseProps> = ({
	href,
	identity,
	parsed,
	onIntent,
	row: initialRow,
	side = "top",
	align = "start",
	sideOffset = 6,
	closeOnTriggerClick = false,
	open: controlledOpen,
	onOpenChange,
	children,
}) => {
	useI18nLocale();
	const [internalOpen, setInternalOpen] = useState(false);
	const [preferredSide, setPreferredSide] = useState(side);
	const [copied, setCopied] = useState(false);
	const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const mountedRef = useRef(true);
	const triggerRef = useRef<HTMLElement | null>(null);
	const contentRef = useRef<HTMLDivElement | null>(null);
	const copyButtonRef = useRef<HTMLButtonElement | null>(null);
	const suppressNextFocusOpenRef = useRef(false);
	const pillIdRef = useRef<number | null>(null);
	if (pillIdRef.current === null) {
		pillIdRef.current = nextPillId++;
	}

	const isOpen = controlledOpen ?? internalOpen;
	const handleOpenChange = useCallback(
		(next: boolean) => {
			if (controlledOpen === undefined) {
				// Anchor the header, not the growing body, for delayed ledger rows.
				// Leave room for a full card (231px at default type) and Radix's
				// collision inset. Near the bottom start above, never disable flips.
				if (next && onIntent && triggerRef.current) {
					const room =
						window.innerHeight -
						triggerRef.current.getBoundingClientRect().bottom;
					setPreferredSide(room >= 231 + sideOffset + 12 ? "bottom" : "top");
				}
				setInternalOpen(next);
				if (next && pillIdRef.current !== null) {
					notifyPillOpened(pillIdRef.current);
				}
			}
			onOpenChange?.(next);
		},
		[controlledOpen, onOpenChange, onIntent, sideOffset],
	);

	// Close this uncontrolled hover card whenever another pill or row opens its
	// own card so mixed pointer + focus interactions never leave two cards open.
	useEffect(() => {
		if (!isOpen || controlledOpen !== undefined) return;
		const myId = pillIdRef.current;
		const onOtherOpened: PillOpenedListener = (openedId) => {
			if (openedId !== myId) {
				handleOpenChange(false);
			}
		};
		activePillListeners.add(onOtherOpened);
		return () => {
			activePillListeners.delete(onOtherOpened);
		};
	}, [isOpen, controlledOpen, handleOpenChange]);

	// Close an uncontrolled hover card whenever any ancestor scroller (window,
	// transcript, or `[data-overview-body]`) moves so no floating preview can
	// ever be stranded during scrolling.
	useEffect(() => {
		if (!isOpen || controlledOpen !== undefined) return;
		const dismissOnScroll = () => handleOpenChange(false);
		window.addEventListener("scroll", dismissOnScroll, {
			capture: true,
			passive: true,
		});
		return () => {
			window.removeEventListener("scroll", dismissOnScroll, { capture: true });
		};
	}, [isOpen, controlledOpen, handleOpenChange]);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			if (copyTimerRef.current !== null) {
				clearTimeout(copyTimerRef.current);
				copyTimerRef.current = null;
			}
		};
	}, []);

	const trimmedHref = href.trim();
	const hasSafeHref = SAFE_HTTP_HREF.test(trimmedHref);
	const handleCopy = useCallback(() => {
		if (!hasSafeHref) return;
		void copyUrlToClipboard(trimmedHref).then((ok) => {
			if (!ok || !mountedRef.current) return;
			setCopied(true);
			if (copyTimerRef.current !== null) {
				clearTimeout(copyTimerRef.current);
			}
			copyTimerRef.current = setTimeout(() => {
				if (!mountedRef.current) return;
				setCopied(false);
				copyTimerRef.current = null;
			}, COPY_FEEDBACK_MS);
		});
	}, [hasSafeHref, trimmedHref]);

	const handleTriggerClick = useCallback(() => {
		if (closeOnTriggerClick && controlledOpen === undefined && isOpen) {
			handleOpenChange(false);
		}
	}, [closeOnTriggerClick, controlledOpen, isOpen, handleOpenChange]);

	const handleTriggerKeyDown = useCallback(
		(event: ReactKeyboardEvent<HTMLElement>) => {
			if (
				hasSafeHref &&
				(event.metaKey || event.ctrlKey) &&
				!event.altKey &&
				!event.shiftKey &&
				event.key.toLowerCase() === "c" &&
				(window.getSelection()?.toString() ?? "") === ""
			) {
				event.preventDefault();
				handleCopy();
				return;
			}
			if (isOpen && event.key === "ArrowDown") {
				event.preventDefault();
				copyButtonRef.current?.focus();
			}
		},
		[hasSafeHref, handleCopy, isOpen],
	);

	const handleTriggerFocus = useCallback(
		(event: ReactFocusEvent<HTMLElement>) => {
			if (suppressNextFocusOpenRef.current) {
				suppressNextFocusOpenRef.current = false;
				event.preventDefault();
			} else {
				onIntent?.();
			}
		},
		[onIntent],
	);

	// Keep the hover card open when keyboard focus moves intentionally from the
	// trigger into the card (e.g. ArrowDown -> Copy button), bypassing Radix's
	// trigger-blur close timer.
	const handleTriggerBlur = useCallback(
		(event: ReactFocusEvent<HTMLElement>) => {
			const nextTarget = event.relatedTarget as Node | null;
			if (nextTarget && contentRef.current?.contains(nextTarget)) {
				event.preventDefault();
			}
		},
		[],
	);

	const handleContentBlur = useCallback(
		(event: ReactFocusEvent<HTMLDivElement>) => {
			if (controlledOpen !== undefined) return;
			const nextTarget = event.relatedTarget as Node | null;
			if (
				nextTarget &&
				(contentRef.current?.contains(nextTarget) ||
					triggerRef.current?.contains(nextTarget))
			) {
				return;
			}
			handleOpenChange(false);
		},
		[controlledOpen, handleOpenChange],
	);

	const handleContentKeyDown = useCallback(
		(event: ReactKeyboardEvent<HTMLDivElement>) => {
			if (event.key === "Escape") {
				event.preventDefault();
				suppressNextFocusOpenRef.current = true;
				handleOpenChange(false);
				triggerRef.current?.focus();
			}
		},
		[handleOpenChange],
	);

	const renderPreview = (
		row: DesktopCodeRequestRow | null,
		waiting: boolean,
	) => {
		const summary = row && !row.link_only ? (row.summary ?? null) : null;
		const pillBadge = row && !row.link_only && summary ? statePill(row) : null;
		const numberDisplay = `${forgeSigil(identity)}${identity.number}`;
		const hasHost = identity.host.length > 0;
		const isStandardHost = hasHost && STANDARD_HOSTS.has(identity.host);
		const headerProject =
			!hasHost || isStandardHost
				? identity.project
				: `${identity.host}/${identity.project}`;
		const fullIdentity = `${headerProject}${numberDisplay}`;

		const loading = row ? rowIsLoading(row) : waiting;
		const notice = row ? rowNotice(row) : null;

		const headRef = summary?.head_ref?.trim() ?? "";
		const baseRef = summary?.base_ref?.trim() ?? "";
		const branchText =
			headRef && baseRef
				? `${headRef} \u2192 ${baseRef}`
				: headRef || baseRef || null;

		const normalizedAuthor =
			summary?.author?.trim().replace(LEADING_AT, "") ?? "";
		const authorText = normalizedAuthor ? `@${normalizedAuthor}` : null;

		const ci = summary ? ciClause(summary.ci) : null;
		const hasMeta = Boolean(branchText || authorText || ci);

		const excerpt = summary?.body_excerpt?.trim() || null;
		const copyLabel = copied
			? t("ui.common.actions.copied")
			: t("ui.chat.canonical.link_actions.copy_link");
		const fallbackOpenLabel =
			!hasHost || isStandardHost
				? t("ui.chat.canonical.link_actions.open_in_browser")
				: t("ui.code_review.pill.open_on_host", { host: identity.host });

		return (
			<>
				<div className={cn("flex items-center gap-1.5")}>
					<ForgeGlyph forge={identity.forge} />
					{hasSafeHref ? (
						<a
							href={trimmedHref}
							target="_blank"
							rel="noopener noreferrer"
							dir="ltr"
							className={cn(
								"flex min-w-0 flex-1 items-baseline font-mono text-meta text-ink-muted no-underline hover:text-ink",
							)}
							title={fullIdentity}
						>
							<span className={cn("min-w-0 truncate", USER_CONTENT_CLASS)}>
								{headerProject}
							</span>
							<span className={cn("shrink-0 tabular-nums")}>
								{numberDisplay}
							</span>
						</a>
					) : (
						<span
							dir="ltr"
							className={cn(
								"flex min-w-0 flex-1 items-baseline font-mono text-meta text-ink-muted",
							)}
							title={fullIdentity}
						>
							<span className={cn("min-w-0 truncate", USER_CONTENT_CLASS)}>
								{headerProject}
							</span>
							<span className={cn("shrink-0 tabular-nums")}>
								{numberDisplay}
							</span>
						</span>
					)}
					{hasSafeHref && (
						<button
							ref={copyButtonRef}
							type="button"
							onClick={handleCopy}
							aria-label={copyLabel}
							title={copyLabel}
							className={cn(
								"inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-sm text-ink-dim transition-colors duration-fast hover:bg-surface hover:text-ink focus-visible:outline-offset-1!",
							)}
						>
							{copied ? (
								<Check
									className={cn("size-3.5 text-success")}
									aria-hidden={true}
								/>
							) : (
								<Copy className={cn("size-3.5")} aria-hidden={true} />
							)}
						</button>
					)}
					{pillBadge && (
						<Badge
							variant={pillBadge.variant}
							shape="rounded"
							className={cn("shrink-0")}
						>
							{pillBadge.label}
						</Badge>
					)}
				</div>

				{summary?.title && (
					<p
						className={cn(
							"mt-1.5 line-clamp-2 text-body-sm font-semibold text-ink",
							USER_CONTENT_CLASS,
						)}
					>
						{summary.title}
					</p>
				)}

				{hasMeta && (
					<dl
						className={cn(
							"mt-2 grid grid-cols-[auto_1fr] items-baseline gap-x-3 gap-y-1 text-meta",
						)}
					>
						{branchText && (
							<>
								<dt className={cn("text-ink-dim")}>
									{t("ui.code_review.pill.branch")}
								</dt>
								<dd
									dir="ltr"
									className={cn(
										"min-w-0 truncate font-mono text-mono-sm text-ink-muted",
										USER_CONTENT_CLASS,
									)}
									title={branchText}
								>
									{branchText}
								</dd>
							</>
						)}
						{authorText && (
							<>
								<dt className={cn("text-ink-dim")}>
									{t("ui.code_review.pill.author")}
								</dt>
								<dd
									dir="ltr"
									className={cn(
										"min-w-0 truncate text-ink-muted",
										USER_CONTENT_CLASS,
									)}
									title={authorText}
								>
									{authorText}
								</dd>
							</>
						)}
						{ci && (
							<>
								<dt className={cn("text-ink-dim")}>
									{t("ui.code_review.pill.checks")}
								</dt>
								<dd
									className={cn("min-w-0 truncate", CI_TONE_CLASS[ci.tone])}
									title={ci.text}
								>
									{ci.text}
								</dd>
							</>
						)}
					</dl>
				)}

				{excerpt && (
					<>
						<div className={cn("my-2 h-px divider-inset")} aria-hidden="true" />
						<p
							className={cn(
								"line-clamp-3 text-meta text-ink-muted",
								USER_CONTENT_CLASS,
							)}
						>
							{excerpt}
						</p>
					</>
				)}

				{!summary &&
					(loading ? (
						<p className={cn("mt-1.5 text-meta text-ink-dim")}>
							{t("ui.code_review.code_review_row.fetching_current_state")}
						</p>
					) : notice ? (
						<p className={cn("mt-1.5 text-meta text-ink-muted")}>{notice}</p>
					) : hasSafeHref ? (
						<a
							href={trimmedHref}
							target="_blank"
							rel="noopener noreferrer"
							className={cn(
								"mt-2 inline-flex max-w-full items-center gap-1 text-meta text-ink-muted no-underline transition-colors duration-fast hover:text-ink focus-visible:outline-offset-2!",
							)}
						>
							<ExternalLink
								className={cn("size-3 shrink-0")}
								aria-hidden={true}
							/>
							<span className={cn("truncate")}>{fallbackOpenLabel}</span>
						</a>
					) : null)}
			</>
		);
	};

	return (
		<>
			<HoverCard open={isOpen} onOpenChange={handleOpenChange}>
				<HoverCardTrigger
					asChild
					ref={triggerRef as RefObject<HTMLAnchorElement>}
					onClick={closeOnTriggerClick ? handleTriggerClick : undefined}
					onKeyDown={handleTriggerKeyDown}
					onPointerEnter={(event) => {
						if (event.pointerType !== "touch") onIntent?.();
					}}
					onFocus={handleTriggerFocus}
					onBlur={handleTriggerBlur}
				>
					{children}
				</HoverCardTrigger>
				<HoverCardContent
					ref={contentRef}
					side={onIntent ? preferredSide : side}
					align={align}
					sideOffset={sideOffset}
					onBlur={handleContentBlur}
					onKeyDown={handleContentKeyDown}
				>
					<CodeRequestPreview parsed={parsed} row={initialRow}>
						{renderPreview}
					</CodeRequestPreview>
				</HoverCardContent>
			</HoverCard>
			<span className={cn("sr-only")} aria-live="polite">
				{copied ? t("ui.common.actions.copied") : ""}
			</span>
		</>
	);
};

export type CodeRequestRowHoverCardProps = {
	row: DesktopCodeRequestRow;
	side?: HoverCardContentProps["side"];
	align?: HoverCardContentProps["align"];
	sideOffset?: number;
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
	children: ReactElement;
};

/**
 * Reusable PR/MR detail hover card for any `DesktopCodeRequestRow` trigger
 * (such as Overview sidebar PR rows). Wraps its single child via Radix
 * `HoverCardTrigger asChild` without altering click navigation.
 */
export const CodeRequestRowHoverCard: FC<CodeRequestRowHoverCardProps> = ({
	row,
	side = "left",
	align = "start",
	sideOffset = 10,
	open,
	onOpenChange,
	children,
}) => {
	const identity = resolveCodeRequestHoverIdentity(row);
	return (
		<CodeRequestHoverCardBase
			href={row.url}
			identity={identity}
			row={row}
			side={side}
			align={align}
			sideOffset={sideOffset}
			closeOnTriggerClick
			open={open}
			onOpenChange={onOpenChange}
		>
			{children}
		</CodeRequestHoverCardBase>
	);
};
CodeRequestRowHoverCard.displayName = "CodeRequestRowHoverCard";

export type CodeRequestPillProps = {
	href: string;
	parsed: ParsedCodeRequestUrl;
	row: DesktopCodeRequestRow | null;
	/**
	 * Optional controlled open state for stories/tests that capture the preview
	 * card directly; omitted in production so Radix manages hover + focus and
	 * scroll dismissal closes any open card.
	 */
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
};

/**
 * Inline PR/MR pill with a hover preview card.
 *
 * GEOMETRY. Total outer height is 18px (`12px text-meta leading-none` +
 * `2px` top/bottom padding + `1px` top/bottom border) with zero outer margin
 * and `align-baseline`, which fits inside both the 19.5px compact and 22.4px
 * wide markdown line boxes without inflating line height.
 *
 * NO `data-lo-kind` / `data-lo-target`. Omitting those attributes keeps the
 * pill out of `LinkToolkit`'s `[data-lo-kind]` selector so the hover preview
 * card and the link action toolbar never collide on the same anchor.
 */
export const CodeRequestPill: FC<CodeRequestPillProps> = ({
	href,
	parsed,
	row: compact,
	open,
	onOpenChange,
}) => {
	useI18nLocale();
	const { row: detail, intent } = useInlineCodeRequest(parsed, compact);
	const state = codeRequestPillState(detail);
	// A former draft can retain its draft flag after closing. The card badge
	// and accessible name must agree with the terminal state of the glyph.
	const row =
		detail?.summary?.draft && (state === "merged" || state === "closed")
			? { ...detail, summary: { ...detail.summary, draft: false } }
			: detail;
	const summary = row && !row.link_only ? (row.summary ?? null) : null;
	const pillBadge = row && !row.link_only && summary ? statePill(row) : null;
	const numberDisplay = `${forgeSigil(parsed)}${parsed.number}`;
	const headerProject = STANDARD_HOSTS.has(parsed.host)
		? parsed.project
		: `${parsed.host}/${parsed.project}`;
	const fullIdentity = `${headerProject}${numberDisplay}`;
	const shortLabel = pillDisplayLabel(parsed);

	const loading = row ? rowIsLoading(row) : false;
	const notice = row ? rowNotice(row) : null;

	const title =
		summary?.title ||
		pillBadge?.label ||
		(loading ? t("ui.code_review.row.fetching") : notice);
	const ariaLabel =
		pillBadge && summary?.title
			? t("ui.code_review.pill.aria_with_state", {
					identity: fullIdentity,
					title: summary.title,
					state: pillBadge.label,
				})
			: title
				? t("ui.code_review.pill.aria_with_title", {
						identity: fullIdentity,
						title,
					})
				: t("ui.code_review.pill.aria_fallback", { identity: fullIdentity });

	return (
		<CodeRequestHoverCardBase
			href={href}
			identity={parsed}
			parsed={parsed}
			onIntent={intent}
			row={row}
			side="top"
			align="start"
			sideOffset={6}
			open={open}
			onOpenChange={onOpenChange}
		>
			<a
				href={href}
				target="_blank"
				rel="noopener noreferrer"
				draggable={false}
				dir="ltr"
				data-lo-code-request-pill=""
				data-code-request-state={state}
				aria-label={ariaLabel}
				className={cn(
					"lo-code-request-pill mx-0 inline-flex items-baseline gap-1 align-baseline whitespace-nowrap rounded-full border border-hairline bg-elevated px-1.5 py-[2px] text-meta font-medium leading-none tabular-nums text-ink transition-colors duration-fast hover:border-hairline-strong hover:bg-row-hover forced-colors:outline forced-colors:outline-1 focus-visible:outline-offset-1!",
				)}
			>
				<PillStateIcon state={state} />
				<span>{shortLabel}</span>
			</a>
		</CodeRequestHoverCardBase>
	);
};
CodeRequestPill.displayName = "CodeRequestPill";
