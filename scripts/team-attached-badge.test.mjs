import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * THE DETACHED TEAM MARK, EXECUTED (operator, 2026-12-07).
 *
 * Editing a team's definition on the head device can leave a REMOTE session
 * running without its team. Core damianvtran/local-operator#5040 reports that on
 * the remote row's binding as `team_attached`: `false` = recorded but not in force
 * on the owner device, `true` = in force, ABSENT = not reported (older core or
 * owner, or no team). Never `null`; local rows never carry it.
 *
 * The property these cases exist for is the merge-order one: the core PR and this
 * one may land in either order, so a row whose key is ABSENT or `true` must render
 * EXACTLY what it rendered before the field existed. The bubble's markup is
 * therefore compared to a golden captured from origin/main (ad14a2ea5b) rather
 * than to itself, and the row's three channels (mark, flyout line, `sr-only`
 * clause) all hang off one clause that is `""` for every row `false` does not
 * describe.
 */

const bundle = await build({
	stdin: {
		contents: [
			'export { TeamAvatarBubble } from "./src/renderer/src/features/chat/components/team-avatar-bubble";',
			'export { remoteTeamDetachedClause } from "./src/renderer/src/features/chat/chat-remote";',
			'export { sessionRows, toCatalogueRow } from "./src/renderer/src/features/mesh/mesh-types";',
			'export { renderToStaticMarkup } from "react-dom/server";',
			'export { createElement } from "react";',
		].join("\n"),
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	jsx: "automatic",
	define: { "import.meta.env": "{}" },
	banner: {
		js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
	},
	alias: {
		"@renderer": "./src/renderer/src",
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
	},
	loader: { ".css": "empty", ".svg": "text" },
	// One React for the component and the renderer, for the reason
	// `agent-picture-edit.test.mjs` states.
	external: ["react", "react-dom", "react-dom/server", "react/jsx-runtime"],
	tsconfig: "tsconfig.app.json",
});
const bundlePath = new URL(
	`./_team-attached-badge-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
const {
	TeamAvatarBubble,
	remoteTeamDetachedClause,
	sessionRows,
	toCatalogueRow,
	renderToStaticMarkup,
	createElement,
} = await import(bundlePath.href);
await unlink(bundlePath);

const render = (props) =>
	renderToStaticMarkup(createElement(TeamAvatarBubble, props));

/*
 * TODAY'S MARK, byte for byte, as origin/main (ad14a2ea5b) rendered it for this
 * team before `detached` existed. Captured by rendering main's own
 * `team-avatar-bubble.tsx` through this same build. If a deliberate change to the
 * bubble moves this string, re-capture it from that change's base: the point is
 * that THIS change moved nothing on an attached or unreported row.
 */
const TODAY =
	'<span data-team-bubble="true" data-team-slug="lopdev" tabindex="0" role="img" aria-label="Local Operator Development" class="inline-flex w-fit shrink-0 items-center gap-1 py-0.5 whitespace-nowrap [&amp;_svg]:pointer-events-none [&amp;_svg]:size-3 [&amp;_svg]:shrink-0 border-0 bg-elevated font-normal text-ink-dim text-meta-sm rounded-full h-4 min-w-4 justify-center px-1 tabular-nums" data-state="closed"><span class="relative flex size-8 shrink-0 overflow-hidden rounded-full h-4 w-fit"><span class="flex size-full items-center justify-center rounded-full h-full w-auto bg-transparent font-normal text-inherit text-meta-sm">LD</span></span></span>';
const TEAM = { name: "Local Operator Development", slug: "lopdev" };

const remote = (binding, over = {}) => ({
	session_id: "aaaaaaaaaaaa",
	title: "Chat",
	updated_at: 1,
	locality: "remote",
	owner_device: "d_2a1c9f0e77f1",
	owner_device_name: "cloud-node-1",
	reachable: true,
	unreachable_reason: "",
	...(binding === undefined ? {} : { binding }),
	...over,
});

test("absent and attached: the clause is empty, so the row draws today's mark", () => {
	assert.equal(
		remoteTeamDetachedClause(remote({ agent: null, team: "lopdev" })),
		"",
	);
	assert.equal(
		remoteTeamDetachedClause(
			remote({ agent: null, team: "lopdev", team_attached: true }),
		),
		"",
	);
	// What the sidebar hands the bubble on those rows.
	assert.equal(render({ ...TEAM, detached: "" }), TODAY);
	assert.equal(render(TEAM), TODAY, "no prop at all: origin/main's markup");
	assert.equal(render({ ...TEAM, detached: "   " }), TODAY);
});

test("detached: the clause names the owner device and the mark wears the glyph", () => {
	const line = remoteTeamDetachedClause(
		remote({ agent: null, team: "lopdev", team_attached: false }),
	);
	assert.equal(line, "team not attached on cloud-node-1");
	assert.equal(
		remoteTeamDetachedClause(
			remote(
				{ agent: null, team: "lopdev", team_attached: false },
				{ owner_device_name: "" },
			),
		),
		"team not attached on 9f0e77f1",
		"an unnamed owner falls back to the id's tail, the location clause's rule",
	);

	const html = render({ ...TEAM, detached: line });
	assert.notEqual(html, TODAY);
	assert.match(html, /data-team-detached=""/);
	assert.match(html, /<svg[^>]*lucide-unlink-2[^>]*aria-hidden="true"/);
	assert.match(html, /data-team-detached-glyph=""/);
	// The accessible name stays the team: the row's `sr-only` clause carries the
	// line once, so the mark must not announce it a second time.
	assert.match(html, /aria-label="Local Operator Development"/);
	assert.doesNotMatch(html, /not attached/);
	// No colour of its own: the glyph inherits the plate's `ink-dim` on
	// `elevated`, the pair the "sidebar team monogram" contrast row measures.
	const glyph = html.slice(html.indexOf("<svg"));
	assert.doesNotMatch(glyph, /class="[^"]*\b(text|bg|border)-/);
	// Same face as today: everything before the glyph is the attached mark plus
	// the one data attribute.
	assert.equal(
		html.slice(0, html.indexOf("<svg")).replace(' data-team-detached=""', ""),
		TODAY.slice(0, TODAY.lastIndexOf("</span>")),
	);
});

test("the clause only speaks for a remote row with a team that reported false", () => {
	assert.equal(
		remoteTeamDetachedClause({
			...remote({ agent: null, team: "lopdev", team_attached: false }),
			locality: "local",
		}),
		"",
		"local rows never carry the key; a stray one cannot claim a device",
	);
	assert.equal(
		remoteTeamDetachedClause(
			remote({ agent: "coder", team: null, team_attached: false }),
		),
		"",
		"no team, nothing to be detached from",
	);
	assert.equal(remoteTeamDetachedClause(remote(undefined)), "");
});

test("the mesh normaliser carries team_attached only when the wire sent a boolean", () => {
	const wire = (binding) =>
		sessionRows({
			sessions: [
				{
					id: "s1",
					name: "Chat",
					mtime: 1,
					locality: "remote",
					owner_device: "d_2a1c9f0e77f1",
					owner_device_name: "cloud-node-1",
					binding,
				},
			],
		})[0].binding;
	assert.deepEqual(
		wire({ agent: null, team: "lopdev", team_attached: false }),
		{
			agent: null,
			team: "lopdev",
			team_attached: false,
		},
	);
	assert.deepEqual(wire({ agent: null, team: "lopdev", team_attached: true }), {
		agent: null,
		team: "lopdev",
		team_attached: true,
	});
	for (const absent of [undefined, null, "false", 0]) {
		const binding = wire({
			agent: null,
			team: "lopdev",
			...(absent === undefined ? {} : { team_attached: absent }),
		});
		assert.equal(
			Object.hasOwn(binding, "team_attached"),
			false,
			`${JSON.stringify(absent)} is not a report; the key stays absent`,
		);
	}
	const [row] = sessionRows({
		sessions: [
			{
				id: "s1",
				name: "Chat",
				locality: "remote",
				owner_device_name: "cloud-node-1",
				binding: { agent: null, team: "lopdev", team_attached: false },
			},
		],
	});
	const catalogue = toCatalogueRow(row);
	assert.equal(catalogue.binding.team_attached, false);
	assert.equal(
		remoteTeamDetachedClause(catalogue),
		"team not attached on cloud-node-1",
		"the federated row reaches the sidebar's clause intact",
	);
});

test("the sidebar reads one clause for the mark, the flyout and the accessible name", () => {
	const sidebar = readFileSync(
		"src/renderer/src/features/chat/components/chat-sidebar.tsx",
		"utf8",
	);
	assert.match(
		sidebar,
		/const teamDetached = remote \? remoteTeamDetachedClause\(row\) : "";/,
	);
	assert.match(
		sidebar,
		/<TeamAvatarBubble[\s\S]{0,200}?detached=\{teamDetached\}/,
		"the row's team mark is told when its team is detached",
	);
	assert.match(
		sidebar,
		/\{teamDetached && <span className="block">\{teamDetached\}<\/span>\}/,
		"the flyout draws the line on its own row, like the unreachable line",
	);
	assert.match(
		sidebar,
		/\{teamDetached && \(\s*<span className="sr-only">\s*\{listSeparator\(\)\}\s*\{teamDetached\}\s*<\/span>/,
		"the accessible name joins the same line",
	);
	const bubble = readFileSync(
		"src/renderer/src/features/chat/components/team-avatar-bubble.tsx",
		"utf8",
	);
	assert.match(
		bubble,
		/detachedLine \? \(\s*<span aria-hidden="true">\s*<span className="block">\{name\}<\/span>\s*<span className="block">\{detachedLine\}<\/span>/,
		"hovering the mark says why: the tooltip's second line is the clause",
	);
	assert.match(
		bubble,
		/:\s*\(\s*<span aria-hidden="true">\{name\}<\/span>\s*\)/,
		"an attached mark keeps today's one-line tooltip",
	);
});
