/**
 * Pure, React-free, DOM-free URL parser and label-collapse policy for inline
 * PR/MR pills.
 *
 * WHY PURE AND REACT-FREE. Both markdown renderers (`MarkdownRenderer`,
 * `TeamBridgeMarkdown`, `ProjectMarkdown`) and the `node --test` unit suite
 * execute this module directly without mounting jsdom or React.
 *
 * CONSERVATIVE ADMISSION. Only canonical PR/MR root URLs collapse into a pill:
 * deep links (`/files`, `/commits`, `/checks`, `/diffs`, `?query`, `#fragment`)
 * carry navigation intent that a collapsed `#N` pill would erase, so they stay
 * ordinary underlined links. Likewise, author-chosen descriptive prose links
 * (`[the auth refactor](url)`) are never replaced by a pill — only bare URLs
 * and boilerplate PR/MR shorthand matching the URL's own number collapse.
 */

import type { DesktopCodeRequestRow } from "../../../../shared/desktop-contract";

export type CodeRequestForge =
	| "github"
	| "gitlab"
	| "gitea"
	| "bitbucket"
	| "azure"
	| "gerrit";

export type ParsedCodeRequestUrl = {
	forge: CodeRequestForge;
	host: string;
	project: string;
	number: number;
	key: string;
	url: string;
	canonicalUrl: string;
};

const GITHUB_HOSTS = new Set(["github.com", "www.github.com"]);
const GITLAB_PUBLIC_HOSTS = new Set(["gitlab.com", "www.gitlab.com"]);
const BITBUCKET_PUBLIC_HOSTS = new Set(["bitbucket.org", "www.bitbucket.org"]);
const AZURE_PUBLIC_HOSTS = new Set(["dev.azure.com"]);
const CODEBERG_PUBLIC_HOSTS = new Set(["codeberg.org", "www.codeberg.org"]);

const GITHUB_PR_PATH = /^\/([^/]+)\/([^/]+)\/pull\/([1-9]\d*)$/;
const GITLAB_MR_PATH = /^\/([^/]+(?:\/[^/]+)+)\/-\/merge_requests\/([1-9]\d*)$/;
const GITEA_PR_PATH = /^\/([^/]+)\/([^/]+)\/pulls\/([1-9]\d*)$/;
const BITBUCKET_PR_PATH = /^\/([^/]+)\/([^/]+)\/pull-requests\/([1-9]\d*)$/;
const AZURE_PR_PATH =
	/^\/([^/]+)\/([^/]+)\/_git\/([^/]+)\/pullrequest\/([1-9]\d*)$/;
const AZURE_SHORT_PR_PATH =
	/^\/([^/]+)\/_git\/([^/]+)\/pullrequest\/([1-9]\d*)$/;
const GERRIT_CHANGE_PATH = /^\/c\/(.+?)\/\+\/([1-9]\d*)$/;

const TRAILING_SLASH = /\/$/;
const TRAILING_SLASHES = /\/+$/;
const SCHEME_PREFIX = /^https?:\/\//i;
const REGEX_META = /[.*+?^${}()|[\]\\]/g;
const SHORTHAND_PREFIX_RE =
	/^(?:PR|MR|Pull Request|Merge Request)\s*([#!])?([1-9]\d*)$/i;
const BARE_NUMBER_RE = /^([#!])([1-9]\d*)$/;

/** Sigil for a forge: `!` for GitLab merge requests, `#` everywhere else. */
function sigilForForge(forge: string): string {
	return forge === "gitlab" ? "!" : "#";
}

/** Last non-empty path segment of a forge project path (`owner/repo` -> `repo`). */
function projectRepoName(project: string): string {
	const trimmed = project.trim().replace(TRAILING_SLASHES, "");
	const slash = trimmed.lastIndexOf("/");
	return slash === -1 ? trimmed : trimmed.slice(slash + 1);
}

/**
 * Canonical lookup key matching backend `refs.py`:
 * `${host}/${project}${forge === "gitlab" ? "!" : "#"}${number}`.
 */
export function canonicalCodeRequestKey(
	host: string,
	project: string,
	forge: string,
	number: number,
): string {
	return `${host.toLowerCase()}/${project}${sigilForForge(forge)}${number}`;
}

/**
 * Compact display text for an inline pill (`#2176`, `!42`).
 */
export function pillDisplayLabel(parsed: {
	forge: string;
	number: number;
}): string {
	return `${sigilForForge(parsed.forge)}${parsed.number}`;
}

/**
 * Resolve a parsed URL against the session's code-requests map.
 *
 * For `www.github.com`, checks `www.github.com/...` first and falls back to
 * `github.com/...` (mirroring backend `refs.py`), and symmetrically checks
 * `www.github.com/...` if a row was keyed with `www.`.
 */
export function lookupCodeRequestRow(
	parsed: Pick<
		ParsedCodeRequestUrl,
		"forge" | "host" | "project" | "number" | "key"
	>,
	rows?: ReadonlyMap<string, DesktopCodeRequestRow> | null,
): DesktopCodeRequestRow | null {
	if (!rows || rows.size === 0) return null;
	const direct = rows.get(parsed.key);
	if (direct) return direct;
	if (parsed.host === "www.github.com") {
		const normalized = rows.get(
			canonicalCodeRequestKey(
				"github.com",
				parsed.project,
				parsed.forge,
				parsed.number,
			),
		);
		if (normalized) return normalized;
	} else if (parsed.host === "github.com") {
		const withWww = rows.get(
			canonicalCodeRequestKey(
				"www.github.com",
				parsed.project,
				parsed.forge,
				parsed.number,
			),
		);
		if (withWww) return withWww;
	}
	return null;
}

function parsePositiveNumber(raw: string): number | null {
	const num = Number(raw);
	return Number.isSafeInteger(num) && num > 0 ? num : null;
}

function buildParsed(
	forge: CodeRequestForge,
	host: string,
	project: string,
	number: number,
	rawHref: string,
	protocol: string,
	normalizedPath: string,
): ParsedCodeRequestUrl {
	return {
		forge,
		host,
		project,
		number,
		key: canonicalCodeRequestKey(host, project, forge, number),
		url: rawHref,
		canonicalUrl: `${protocol}//${host}${normalizedPath}`,
	};
}

/**
 * Parse a canonical PR/MR root URL, or return `null` when the URL is not a
 * supported root PR/MR link.
 *
 * Deep links (`/files`, `/commits`, `/checks`, `/diffs`, `?query`, `#fragment`)
 * always return `null` so they stay ordinary underlined links.
 *
 * Self-hosted / alternate forges (GHES, Gitea/Forgejo/Codeberg, Bitbucket,
 * Azure DevOps, Gerrit) are only admitted when the computed canonical key is
 * already present in `knownRows`, avoiding false positives on arbitrary URLs.
 */
export function parseCodeRequestUrl(
	href: string,
	knownRows?: ReadonlyMap<string, DesktopCodeRequestRow> | null,
): ParsedCodeRequestUrl | null {
	if (typeof href !== "string") return null;
	const trimmed = href.trim();
	if (trimmed === "" || trimmed.includes("?") || trimmed.includes("#")) {
		return null;
	}

	let url: URL;
	try {
		url = new URL(trimmed);
	} catch {
		return null;
	}

	if (url.protocol !== "http:" && url.protocol !== "https:") return null;
	if (url.username !== "" || url.password !== "") return null;
	if (url.search !== "" || url.hash !== "") return null;

	// `URL.host` omits default ports (`:443` on https, `:80` on http) and keeps
	// explicit non-default ports; lowercase to match backend key normalization.
	const host = url.host.toLowerCase();
	if (host === "") return null;

	// Allow at most one optional trailing slash on the canonical root path.
	const normalizedPath = url.pathname.replace(TRAILING_SLASH, "");

	// 1. GitHub PR (`/owner/repo/pull/N`) — public github.com always admitted,
	//    GHES hosts admitted when present in `knownRows`.
	const ghMatch = GITHUB_PR_PATH.exec(normalizedPath);
	if (ghMatch) {
		if (
			GITLAB_PUBLIC_HOSTS.has(host) ||
			BITBUCKET_PUBLIC_HOSTS.has(host) ||
			AZURE_PUBLIC_HOSTS.has(host) ||
			CODEBERG_PUBLIC_HOSTS.has(host)
		) {
			return null;
		}
		const num = parsePositiveNumber(ghMatch[3]);
		if (num === null) return null;
		const parsed = buildParsed(
			"github",
			host,
			`${ghMatch[1]}/${ghMatch[2]}`,
			num,
			trimmed,
			url.protocol,
			normalizedPath,
		);
		if (GITHUB_HOSTS.has(host)) return parsed;
		return lookupCodeRequestRow(parsed, knownRows) ? parsed : null;
	}

	// 2. GitLab MR (`/<group>(/<subgroup>)*/-/merge_requests/N`) — public and
	//    self-hosted GitLab both carry the unambiguous `/-/merge_requests/`
	//    segment, so both are admitted without requiring `knownRows`.
	const glMatch = GITLAB_MR_PATH.exec(normalizedPath);
	if (glMatch) {
		if (
			GITHUB_HOSTS.has(host) ||
			BITBUCKET_PUBLIC_HOSTS.has(host) ||
			AZURE_PUBLIC_HOSTS.has(host) ||
			CODEBERG_PUBLIC_HOSTS.has(host)
		) {
			return null;
		}
		const num = parsePositiveNumber(glMatch[2]);
		if (num === null) return null;
		return buildParsed(
			"gitlab",
			host,
			glMatch[1],
			num,
			trimmed,
			url.protocol,
			normalizedPath,
		);
	}

	// Remaining forges require a matching row in `knownRows`.
	if (!knownRows || knownRows.size === 0) return null;

	// 3. Gitea / Forgejo / Codeberg (`/owner/repo/pulls/N`)
	const giteaMatch = GITEA_PR_PATH.exec(normalizedPath);
	if (giteaMatch) {
		if (
			GITHUB_HOSTS.has(host) ||
			GITLAB_PUBLIC_HOSTS.has(host) ||
			BITBUCKET_PUBLIC_HOSTS.has(host) ||
			AZURE_PUBLIC_HOSTS.has(host)
		) {
			return null;
		}
		const num = parsePositiveNumber(giteaMatch[3]);
		if (num === null) return null;
		const parsed = buildParsed(
			"gitea",
			host,
			`${giteaMatch[1]}/${giteaMatch[2]}`,
			num,
			trimmed,
			url.protocol,
			normalizedPath,
		);
		return lookupCodeRequestRow(parsed, knownRows) ? parsed : null;
	}

	// 4. Bitbucket (`/owner/repo/pull-requests/N`)
	const bbMatch = BITBUCKET_PR_PATH.exec(normalizedPath);
	if (bbMatch) {
		if (
			GITHUB_HOSTS.has(host) ||
			GITLAB_PUBLIC_HOSTS.has(host) ||
			AZURE_PUBLIC_HOSTS.has(host)
		) {
			return null;
		}
		const num = parsePositiveNumber(bbMatch[3]);
		if (num === null) return null;
		const parsed = buildParsed(
			"bitbucket",
			host,
			`${bbMatch[1]}/${bbMatch[2]}`,
			num,
			trimmed,
			url.protocol,
			normalizedPath,
		);
		return lookupCodeRequestRow(parsed, knownRows) ? parsed : null;
	}

	// 5. Azure DevOps (`/<org>/<project>/_git/<repo>/pullrequest/N` or `/<project>/_git/<repo>/pullrequest/N`)
	const azureMatch = AZURE_PR_PATH.exec(normalizedPath);
	if (azureMatch) {
		const num = parsePositiveNumber(azureMatch[4]);
		if (num === null) return null;
		const parsed = buildParsed(
			"azure",
			host,
			`${azureMatch[1]}/${azureMatch[2]}/_git/${azureMatch[3]}`,
			num,
			trimmed,
			url.protocol,
			normalizedPath,
		);
		return lookupCodeRequestRow(parsed, knownRows) ? parsed : null;
	}
	const azureShortMatch = AZURE_SHORT_PR_PATH.exec(normalizedPath);
	if (azureShortMatch) {
		const num = parsePositiveNumber(azureShortMatch[3]);
		if (num === null) return null;
		const parsed = buildParsed(
			"azure",
			host,
			`${azureShortMatch[1]}/_git/${azureShortMatch[2]}`,
			num,
			trimmed,
			url.protocol,
			normalizedPath,
		);
		return lookupCodeRequestRow(parsed, knownRows) ? parsed : null;
	}

	// 6. Gerrit (`/c/<project>/+/N`)
	const gerritMatch = GERRIT_CHANGE_PATH.exec(normalizedPath);
	if (gerritMatch) {
		const project = gerritMatch[1];
		if (
			project.startsWith("/") ||
			project.endsWith("/") ||
			project.includes("//")
		) {
			return null;
		}
		const num = parsePositiveNumber(gerritMatch[2]);
		if (num === null) return null;
		const parsed = buildParsed(
			"gerrit",
			host,
			project,
			num,
			trimmed,
			url.protocol,
			normalizedPath,
		);
		return lookupCodeRequestRow(parsed, knownRows) ? parsed : null;
	}

	return null;
}

/**
 * Extract plain text from React anchor children if and only if they contain no
 * nested formatting elements (e.g. `<strong>`, `<code>`).
 *
 * Returns `null` when children carry rich formatting so links like
 * `[**bold** (#42)](url)` stay underlined prose rather than losing formatting.
 */
export function extractCollapsibleLabel(children: unknown): string | null {
	if (typeof children === "string") return children;
	if (typeof children === "number") return String(children);
	if (Array.isArray(children)) {
		let combined = "";
		for (const part of children) {
			if (typeof part === "string") {
				combined += part;
			} else if (typeof part === "number") {
				combined += String(part);
			} else {
				return null;
			}
		}
		return combined;
	}
	return null;
}

/** Normalize a URL string for bare-URL label comparison (case-insensitive scheme/host, no trailing `/`). */
function normalizeComparableUrl(raw: string): string | null {
	try {
		const parsed = new URL(raw);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			return null;
		}
		const path = parsed.pathname.replace(TRAILING_SLASH, "");
		return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${path}${parsed.search}${parsed.hash}`;
	} catch {
		return null;
	}
}

/** Strip scheme and optional trailing `/` while lowercasing the host segment. */
function normalizeSchemelessUrl(raw: string): string {
	const withoutScheme = raw
		.replace(SCHEME_PREFIX, "")
		.replace(TRAILING_SLASH, "");
	const firstSlash = withoutScheme.indexOf("/");
	if (firstSlash === -1) return withoutScheme.toLowerCase();
	return (
		withoutScheme.slice(0, firstSlash).toLowerCase() +
		withoutScheme.slice(firstSlash)
	);
}

function escapeRegExp(value: string): string {
	return value.replace(REGEX_META, "\\$&");
}

/**
 * Decide whether an anchor's plain-text label should collapse into an inline
 * `#N` / `!N` pill.
 *
 * Strictly preserves meaningful author-chosen prose links: only bare URLs
 * (with or without `https://`) and boilerplate shorthand matching the parsed
 * PR/MR number collapse.
 */
export function shouldCollapseCodeRequestLabel(
	label: string,
	parsed: ParsedCodeRequestUrl,
	href: string,
): boolean {
	const trimmed = label.trim();
	if (trimmed === "") return false;

	// 1. Bare URL matching `href` or `canonicalUrl` (with or without scheme,
	//    ignoring trailing `/` and scheme/host case).
	const comparableHref = normalizeComparableUrl(href) ?? parsed.canonicalUrl;
	const comparableLabel = normalizeComparableUrl(trimmed);
	if (comparableLabel !== null) {
		if (
			comparableLabel === comparableHref ||
			comparableLabel === parsed.canonicalUrl
		) {
			return true;
		}
	}
	const schemelessLabel = normalizeSchemelessUrl(trimmed);
	if (
		schemelessLabel === normalizeSchemelessUrl(comparableHref) ||
		schemelessLabel === normalizeSchemelessUrl(parsed.canonicalUrl)
	) {
		return true;
	}

	// 2. Bare `#N` (or `!N` on GitLab) matching `parsed.number`.
	const bareNum = BARE_NUMBER_RE.exec(trimmed);
	if (bareNum) {
		const sigil = bareNum[1];
		const num = parsePositiveNumber(bareNum[2]);
		if (num === parsed.number) {
			if (parsed.forge === "gitlab") return sigil === "!" || sigil === "#";
			return sigil === "#";
		}
		return false;
	}

	// 3. `(PR|MR|Pull Request|Merge Request)\s*[#!]?<N>` matching `parsed.number`.
	const prefixed = SHORTHAND_PREFIX_RE.exec(trimmed);
	if (prefixed) {
		const num = parsePositiveNumber(prefixed[2]);
		return num === parsed.number;
	}

	// 4. `<repo>[#!]<N>` or `<project>[#!]<N>` (case-insensitive) matching the
	//    parsed project/repo and number.
	const repo = projectRepoName(parsed.project);
	const sigilClass = parsed.forge === "gitlab" ? "[#!]" : "#";
	const candidates =
		repo !== "" && repo !== parsed.project
			? [parsed.project, repo]
			: [parsed.project];
	for (const candidate of candidates) {
		const pattern = new RegExp(
			`^${escapeRegExp(candidate)}\\s?${sigilClass}${parsed.number}$`,
			"i",
		);
		if (pattern.test(trimmed)) return true;
	}

	return false;
}
