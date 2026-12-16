/**
 * CALM ENTITY ROWS FOR AGENTS AND TEAMS (Minimal Chrome Redesign §8.2).
 *
 * The old 4-icon-column grid (`MessageSquarePlus`, `minWidth: countCh`,
 * `History` clock, blank 24px `data-entity-link-slot`, inline `data-agent-pin`,
 * and hard-navigating `MoreHorizontal`) is retired alongside `sectionEntityColumns`.
 *
 * WHAT THIS PINS, read from `chat-sidebar.tsx` and `index.css`:
 *   1. `sectionEntityColumns`, `data-entity-link-slot`, and inline `<History>` /
 *      `<MoreHorizontal>` / `data-agent-pin` buttons are absent from entity rows;
 *   2. Teams render the calm 18px neutral `TeamMonogram` (`size-4.5 rounded-[5px]
 *      bg-elevated text-ink-dim text-[10px] font-medium`, zero border);
 *   3. At rest, each entity row shows strictly at most ONE quiet cue (actionable
 *      exception dot, else expanded `ChevronDown`, else non-zero tabular count,
 *      else clean whitespace); healthy synced Hub links draw ZERO icon at rest;
 *   4. On hover/`:focus-visible`/menu-open, `data-entity-label-fade` applies a
 *      glass-safe RTL-aware `mask-image` fade and reveals overlaid
 *      `data-entity-hover-actions` (`[Chevron]` when expandable + `[⋮]` opening
 *      the hoisted `data-entity-action-menu` portal);
 *   5. The `TEAMS` section header carries a subtle `+` create button and only
 *      renders the standalone Create team row when the user has 0 teams.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const sidebar = readFileSync(
	"src/renderer/src/features/chat/components/chat-sidebar.tsx",
	"utf8",
);
const styles = readFileSync("src/renderer/src/styles/index.css", "utf8");

const stripComments = (source) =>
	source.replace(/\{\/\*[\s\S]*?\*\/\}/g, "").replace(/\/\*[\s\S]*?\*\//g, "");

function entityRowBlock(source) {
	const code = stripComments(source);
	const start = code.indexOf("<div key={key} data-entity={kind}>");
	const end = code.indexOf("{hub.notes[hubKey] &&", start);
	assert.ok(start > 0 && end > start, "calm entity row located");
	return code.slice(start, end);
}

test("retired 4-icon-column grid and blank-hole reservations stay absent", () => {
	const code = stripComments(sidebar);
	assert.equal(code.includes("sectionEntityColumns"), false);
	assert.equal(code.includes("data-entity-link-slot"), false);
	assert.equal(code.includes("data-agent-pin"), false);
	assert.equal(code.includes("<History"), false);
	assert.equal(code.includes("<MoreHorizontal"), false);
	const row = entityRowBlock(sidebar);
	assert.equal(row.includes("<HubLinkSidebarMark"), false);
	assert.equal(row.includes("<HubLinkAggregateMark"), false);
	assert.equal(row.includes("<HubUnresolvedMark"), false);
	assert.equal(row.includes("<HubUpdateMark"), false);
	assert.equal(row.includes("<MessageSquarePlus"), false);
});

test("teams render a calm 18px borderless neutral monogram", () => {
	const row = entityRowBlock(sidebar);
	assert.match(row, /<TeamMonogram name=\{displayName\} \/>/);
	const monogram = stripComments(sidebar).match(
		/function TeamMonogram[\s\S]*?^\}/m,
	);
	assert.ok(monogram, "TeamMonogram helper defined");
	assert.match(monogram[0], /teamInitials\(name\)/);
	assert.match(monogram[0], /size-4\.5/);
	assert.match(monogram[0], /bg-elevated/);
	assert.match(monogram[0], /text-ink-dim/);
	assert.doesNotMatch(monogram[0], /\bborder\b/);
});

test("entity rest cue preserves counts and promotes actionable exceptions to an interactive trailing control", () => {
	const code = stripComments(sidebar);
	const exMatch = code.match(/const restException:[\s\S]*?const canExpand =/);
	assert.ok(exMatch, "restException priority ladder located");
	assert.match(exMatch[0], /"failed"/);
	assert.match(exMatch[0], /proposalCount > 0/);
	assert.match(exMatch[0], /unresolvedOrigins\.length > 0/);
	assert.match(exMatch[0], /"review"/);
	assert.match(exMatch[0], /"available"/);
	assert.doesNotMatch(exMatch[0], /"healthy"/);
	assert.doesNotMatch(exMatch[0], /"applied"/);

	const cueMatch = code.match(
		/const restCue =[\s\S]*?const bothTrailingControls =/,
	);
	assert.ok(cueMatch, "restCue mutually-exclusive ternary located");
	assert.doesNotMatch(
		cueMatch[0],
		/restException/,
		"restException must not erase chat counts inside restCue",
	);
	assert.match(cueMatch[0], /open \?/);
	assert.match(cueMatch[0], /: attentionCount > 0 \?/);
	assert.match(cueMatch[0], /: badge > 0 \?/);
	assert.match(cueMatch[0], /tabular-nums/);
	assert.match(cueMatch[0], /: null;/);

	const row = entityRowBlock(sidebar);
	assert.match(
		code,
		/const hasTrailingControl = Boolean\(teamReview \|\| restException !== null\);/,
	);
	assert.match(code, /<EntityExceptionDot/);
	// Exception control lives outside the launcher button and outside restCueFade,
	// with hover actions constrained to column 1 so hovering never hides the dot.
	const launcherEnd = row.indexOf("</button>");
	const trailingPos = row.indexOf("{exceptionDotControl}");
	assert.ok(
		launcherEnd > 0 && trailingPos > launcherEnd,
		"exception dot renders as a sibling trailing control outside <button data-entity-name>",
	);
	assert.match(
		row,
		/hasTrailingControl \? "grid grid-cols-\[minmax\(0,1fr\)_auto\]" : "flex"/,
	);
	assert.match(row, /hasTrailingControl && "col-start-1 col-end-2"/);
});

test("entity row uses glass-safe mask-image fade and overlaid hover rail opening the hoisted menu", () => {
	const row = entityRowBlock(sidebar);
	assert.match(row, /data-entity-label-fade=""/);
	assert.match(row, /data-entity-hover-actions=""/);
	assert.match(row, /absolute inset-y-0 end-0/);
	assert.match(row, /data-disclosure/);
	assert.match(row, /data-entity-menu-button=\{key\}/);
	assert.match(row, /<MoreVertical/);
	assert.match(row, /onContextMenu=/);
	assert.match(row, /openEntityMenuAtKeyboard/);
	assert.match(stripComments(sidebar), /data-entity-action-menu=""/);
	assert.match(styles, /\[data-entity-label-fade\]/);
	assert.match(styles, /mask-image:\s*linear-gradient\(to right/);
	assert.match(styles, /:dir\(rtl\)[\s\S]*?linear-gradient\(to left/);
});

test("TEAMS section header carries a subtle + button and hides standalone create row when teams exist", () => {
	const code = stripComments(sidebar);
	assert.match(code, /data-sidebar-create-team-header=""/);
	assert.match(
		code,
		/\(teams\.data\?\.length \?\? 0\) === 0 && \(\s*<button[\s\S]*?ui\.chat\.sidebar\.teams\.create/,
	);
});
