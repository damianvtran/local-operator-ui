import type { DesktopNotificationDetail } from "../../../../../shared/desktop-control-contract";

/**
 * Keep the snapshot in the reply text itself. Unlike an ID lookup or a side
 * table, this survives draft persistence, clipboard moves, edit/resend and a
 * notification being updated or dismissed after the draft was opened.
 *
 * Only include this item. A detail response can contain unrelated asks and
 * conversation excerpts. A list-only fallback is labelled as an excerpt so
 * the recipient can tell when the full report was unavailable.
 */
export function notificationReplyText(
	item: DesktopNotificationDetail["item"],
): string {
	const {
		id,
		title,
		source,
		priority,
		revision,
		updated_at,
		session,
		body_md,
		links,
	} = item;
	const notification = {
		title,
		id,
		source,
		priority,
		revision,
		updated_at,
		session: { id: session.id, title: session.title },
		...(body_md ? { body_md } : { excerpt: item.excerpt }),
		links: links?.map(({ label, url }) => ({ label, url })),
	};
	// The outer <reply-to> transport has no escaping of its own. JSON keeps
	// newlines inside strings, and Unicode escapes keep literal closing tags,
	// skill/mention sigils and credential markers inert even after expansion.
	return JSON.stringify({ notification })
		.replace(/</g, "\\u003c")
		.replace(/\$/g, "\\u0024")
		.replace(/@/g, "\\u0040")
		.replace(/\[Credential /g, "\\u005bCredential ");
}

const NOTIFICATION_HEADER = '{"notification":{"title":';

/** An ordinary quote can contain arbitrary text, including malformed JSON. */
export function notificationReplyDisplay(
	text: string,
	truncated = false,
): { title: string; detail: string } | null {
	if (!text.startsWith(NOTIFICATION_HEADER)) return null;
	try {
		// The checkpoint rail may have only a capped prefix. Title goes first
		// so that a cut in the report does not show JSON in that passive chip.
		// A literal separator in the title would have escaped quotation marks.
		if (truncated) {
			const end = text.indexOf(',"id":', NOTIFICATION_HEADER.length);
			if (end !== -1) {
				const title = JSON.parse(text.slice(NOTIFICATION_HEADER.length, end));
				if (typeof title === "string" && title.trim())
					return { title, detail: title };
			}
		}
		const row = JSON.parse(text).notification;
		const body = row.body_md ?? row.excerpt;
		if (
			typeof row.title !== "string" ||
			typeof row.id !== "string" ||
			(row.source !== "notify" && row.source !== "ask") ||
			typeof row.session?.title !== "string" ||
			typeof body !== "string"
		)
			return null;
		const links = Array.isArray(row.links)
			? row.links.flatMap((link: { label?: unknown; url?: unknown }) =>
					typeof link?.label === "string" && typeof link.url === "string"
						? [`${link.label} — ${link.url}`]
						: [],
				)
			: [];
		const title = row.title.trim() || body.trim() || row.id;
		return {
			title,
			detail: [title, row.session.title, body !== title && body, ...links]
				.filter(Boolean)
				.join("\n"),
		};
	} catch {
		return null;
	}
}
