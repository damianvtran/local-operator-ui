import {
	Badge,
	HoverCard,
	HoverCardContent,
	HoverCardTrigger,
} from "@shared/components/ui";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { showErrorToast } from "@shared/utils/toast-manager";
import {
	Check,
	Copy,
	ExternalLink,
	GitMerge,
	GitPullRequest,
	GitPullRequestClosed,
	GitPullRequestDraft,
	Github,
	Gitlab,
} from "lucide-react";
import type {
	FC,
	FocusEvent as ReactFocusEvent,
	KeyboardEvent as ReactKeyboardEvent,
	ReactNode,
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
	ciClause,
	forgeSigil,
	rowIsLoading,
	rowNotice,
	statePill,
} from "../code-review-model";

const COPY_FEEDBACK_MS = 1500;
const LEADING_AT = /^@+/;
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
		if (row.summary.draft) return "draft";
		switch (row.summary.state) {
			case "open":
				return "open";
			case "merged":
				return "merged";
			case "closed":
				return "closed";
			default:
				return "unknown";
		}
	}
	if (row && rowIsLoading(row)) return "pending";
	return "link-only";
}

function PillStateIcon({ state }: { state: CodeRequestPillState }) {
	switch (state) {
		case "open":
			return (
				<GitPullRequest
					className={cn("size-3 shrink-0 self-center text-info")}
					aria-hidden={true}
				/>
			);
		case "merged":
			return (
				<GitMerge
					className={cn("size-3 shrink-0 self-center text-success")}
					aria-hidden={true}
				/>
			);
		case "draft":
			return (
				<GitPullRequestDraft
					className={cn("size-3 shrink-0 self-center text-ink-dim")}
					aria-hidden={true}
				/>
			);
		case "closed":
			return (
				<GitPullRequestClosed
					className={cn("size-3 shrink-0 self-center text-ink-dim")}
					aria-hidden={true}
				/>
			);
		default:
			return (
				<GitPullRequest
					className={cn("size-3 shrink-0 self-center text-ink-dim")}
					aria-hidden={true}
				/>
			);
	}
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
	row,
	open: controlledOpen,
	onOpenChange,
}) => {
	useI18nLocale();
	const [internalOpen, setInternalOpen] = useState(false);
	const [copied, setCopied] = useState(false);
	const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const mountedRef = useRef(true);
	const triggerRef = useRef<HTMLAnchorElement | null>(null);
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
				setInternalOpen(next);
				if (next && pillIdRef.current !== null) {
					notifyPillOpened(pillIdRef.current);
				}
			}
			onOpenChange?.(next);
		},
		[controlledOpen, onOpenChange],
	);

	// Close this uncontrolled hover card whenever another pill opens its own
	// card so mixed pointer + focus interactions never leave two cards open.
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

	// Close an uncontrolled hover card whenever any ancestor scroller moves so
	// no floating preview can ever be stranded mid-transcript during scrolling.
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

	const handleCopy = useCallback(() => {
		void copyUrlToClipboard(href).then((ok) => {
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
	}, [href]);

	const handleTriggerKeyDown = useCallback(
		(event: ReactKeyboardEvent<HTMLAnchorElement>) => {
			if (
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
		[handleCopy, isOpen],
	);

	const handleTriggerFocus = useCallback(
		(event: ReactFocusEvent<HTMLAnchorElement>) => {
			if (suppressNextFocusOpenRef.current) {
				suppressNextFocusOpenRef.current = false;
				event.preventDefault();
			}
		},
		[],
	);

	// Keep the hover card open when keyboard focus moves intentionally from the
	// trigger into the card (e.g. ArrowDown -> Copy button), bypassing Radix's
	// trigger-blur close timer.
	const handleTriggerBlur = useCallback(
		(event: ReactFocusEvent<HTMLAnchorElement>) => {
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

	const state = codeRequestPillState(row);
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

	const ariaLabel = summary?.title
		? pillBadge
			? t("ui.code_review.pill.aria_with_state", {
					identity: fullIdentity,
					title: summary.title,
					state: pillBadge.label,
				})
			: t("ui.code_review.pill.aria_with_title", {
					identity: fullIdentity,
					title: summary.title,
				})
		: loading
			? t("ui.code_review.pill.aria_with_title", {
					identity: fullIdentity,
					title: t("ui.code_review.row.fetching"),
				})
			: notice
				? t("ui.code_review.pill.aria_with_title", {
						identity: fullIdentity,
						title: notice,
					})
				: t("ui.code_review.pill.aria_fallback", { identity: fullIdentity });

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
	const fallbackOpenLabel = STANDARD_HOSTS.has(parsed.host)
		? t("ui.chat.canonical.link_actions.open_in_browser")
		: t("ui.code_review.pill.open_on_host", { host: parsed.host });

	return (
		<>
			<HoverCard open={isOpen} onOpenChange={handleOpenChange}>
				<HoverCardTrigger asChild>
					<a
						ref={triggerRef}
						href={href}
						target="_blank"
						rel="noopener noreferrer"
						draggable={false}
						dir="ltr"
						data-lo-code-request-pill=""
						data-code-request-state={state}
						aria-label={ariaLabel}
						onKeyDown={handleTriggerKeyDown}
						onFocus={handleTriggerFocus}
						onBlur={handleTriggerBlur}
						className={cn(
							"lo-code-request-pill mx-0 inline-flex items-baseline gap-1 align-baseline whitespace-nowrap rounded-full border border-hairline bg-elevated px-1.5 py-[2px] text-meta font-medium leading-none tabular-nums text-ink transition-colors duration-fast hover:border-hairline-strong hover:bg-row-hover forced-colors:outline forced-colors:outline-1 focus-visible:outline-offset-1!",
						)}
					>
						<PillStateIcon state={state} />
						<span>{shortLabel}</span>
					</a>
				</HoverCardTrigger>
				<HoverCardContent
					ref={contentRef}
					onBlur={handleContentBlur}
					onKeyDown={handleContentKeyDown}
				>
					<div className={cn("flex items-center gap-1.5")}>
						<ForgeGlyph forge={parsed.forge} />
						<a
							href={href}
							target="_blank"
							rel="noopener noreferrer"
							dir="ltr"
							className={cn(
								"flex min-w-0 flex-1 items-baseline font-mono text-meta text-ink-muted no-underline hover:text-ink",
							)}
							title={fullIdentity}
						>
							<span className={cn("min-w-0 truncate")}>{headerProject}</span>
							<span className={cn("shrink-0 tabular-nums")}>
								{numberDisplay}
							</span>
						</a>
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
										className={cn("min-w-0 truncate text-ink-muted")}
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
							<div
								className={cn("my-2 h-px divider-inset")}
								aria-hidden="true"
							/>
							<p className={cn("line-clamp-3 text-meta text-ink-muted")}>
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
						) : (
							<a
								href={href}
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
						))}
				</HoverCardContent>
			</HoverCard>
			<span className={cn("sr-only")} aria-live="polite">
				{copied ? t("ui.common.actions.copied") : ""}
			</span>
		</>
	);
};
CodeRequestPill.displayName = "CodeRequestPill";
