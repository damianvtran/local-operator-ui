import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { build } from "esbuild";

/*
 * THE RULES THAT DECIDE WHETHER ESCAPE CLOSES THE SETTINGS DIALOG, asserted
 * without a renderer.
 *
 * Settings is a Radix dialog now. Radix hears Escape in the document CAPTURE
 * phase and asks `onEscapeKeyDown` before any field, recorder or inline
 * confirm has seen the press, so the route era's "stand aside when
 * `defaultPrevented`" rule cannot work; the dialog decides from where the press
 * landed and what is open (`settingsDialogEscapeIsClaimed`). These cases pin
 * that predicate with a small attribute-model DOM (bundling the dialog's
 * whole graph into jsdom is what the memory guard killed in the route era),
 * plus source pins on the wiring: the dialog consults the predicate, the gear
 * only opens, and the tour opens through the store.
 *
 * The real-DOM half - Radix's capture order, focus return, a nested menu's
 * Escape - is exercised by the dialog's stories (`settings-dialog.stories.tsx`)
 * and in the built app.
 */
const bundle = await build({
	stdin: {
		contents: `
			export { settingsDialogEscapeIsClaimed, isBareEscape, pressLandsOnForeignOverlay } from "./src/renderer/src/features/settings/settings-escape";
			export { KEYMAP_ACTIONS } from "./src/renderer/src/shared/keymap/keymap-registry";
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	packages: "external",
	loader: { ".css": "empty" },
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
	},
	write: false,
});
const bundlePath = new URL(
	"./_settings-close-pure.bundle.mjs",
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
after(() => unlink(bundlePath).catch(() => {}));
const {
	settingsDialogEscapeIsClaimed,
	isBareEscape,
	pressLandsOnForeignOverlay,
	KEYMAP_ACTIONS,
} = await import(bundlePath.href);

const read = (path) => readFileSync(path, "utf8");

/*
 * A target with just enough of an element to answer `closest`, `matches` and
 * `querySelectorAll`: the selectors the predicate uses, matched against a small
 * attribute model.
 */
function element({ tag = "div", parent = null, ...attributes }) {
	const node = {
		tagName: tag.toUpperCase(),
		nodeType: 1,
		attributes,
		parent,
		children: [],
		value: attributes.value ?? "",
		querySelector: () => null,
		querySelectorAll(selector) {
			const found = [];
			const walk = (current) => {
				for (const child of current.children) {
					if (child.matches(selector)) found.push(child);
					walk(child);
				}
			};
			walk(node);
			return found;
		},
		getAttribute: (name) => attributes[name] ?? null,
		matches(selector) {
			return selector.split(",").some((part) => {
				const clause = part.trim();
				const attributeEquals = /^\[([a-z-]+)="([^"]*)"\]$/.exec(clause);
				if (attributeEquals) {
					return attributes[attributeEquals[1]] === attributeEquals[2];
				}
				const marker = /^\[([a-z-]+)\]$/.exec(clause);
				if (marker) return marker[1] in attributes;
				if (clause === "input") return tag === "input";
				if (clause === "textarea") return tag === "textarea";
				if (clause === "select") return tag === "select";
				if (clause.startsWith('[contenteditable="')) {
					return attributes.contenteditable !== undefined;
				}
				return false;
			});
		},
		hasAttribute: (name) => name in attributes,
		closest(selector) {
			let current = node;
			while (current) {
				if (current.matches(selector)) return current;
				current = current.parent;
			}
			return null;
		},
	};
	if (parent) parent.children.push(node);
	return node;
}

/** The settings dialog's content element, the root every press lands in. */
const settingsDialog = () =>
	element({ role: "dialog", "data-settings-dialog": "" });

/** Run the predicate for a bare Escape (or a chord) on `target`. */
function claimed({ target, dialog, ...modifiers }) {
	return settingsDialogEscapeIsClaimed(
		{ key: "Escape", target, ...modifiers },
		dialog,
	);
}

test("a bare press inside the dialog closes it", () => {
	const dialog = settingsDialog();
	assert.equal(claimed({ target: dialog }), false, "the plate itself");
	assert.equal(
		claimed({ target: element({ tag: "button", parent: dialog }) }),
		false,
		"a button on a panel",
	);
	assert.equal(claimed({ target: null }), false);
});

test("the settings dialog is NOT an owner layer; any other overlay is", () => {
	// Every press in Settings lands inside a role=dialog now. If the route-era
	// "any dialog owns the press" rule survived, Escape could never close it.
	const dialog = settingsDialog();
	const row = element({ tag: "button", parent: dialog });
	assert.equal(claimed({ target: row }), false);
	for (const role of ["dialog", "alertdialog", "menu", "listbox"]) {
		const layer = element({ role, parent: dialog });
		const inside = element({ tag: "button", parent: layer });
		assert.equal(claimed({ target: inside }), true, `inside a ${role}`);
	}
});

test("a recorder keeps the press, and so does anything inside one", () => {
	const dialog = settingsDialog();
	const recorder = element({
		tag: "input",
		"data-shortcut-recorder": "",
		parent: dialog,
	});
	assert.equal(claimed({ target: recorder }), true);
	assert.equal(
		claimed({ target: element({ tag: "span", parent: recorder }) }),
		true,
	);
});

test("the search field owns the press only while it has text or an open list", () => {
	const widget = element({ "data-settings-search": "" });
	const field = element({ tag: "input", parent: widget });
	widget.querySelector = (selector) =>
		selector === '[role="combobox"]' ? null : field;

	field.value = "";
	assert.equal(claimed({ target: field }), false, "empty, no list: close");

	field.value = "theme";
	assert.equal(claimed({ target: field }), true, "text in the field");

	const openWidget = element({ "data-settings-search": "" });
	const openField = element({ tag: "input", parent: openWidget, value: "" });
	openWidget.querySelector = (selector) =>
		selector === '[role="combobox"]'
			? { getAttribute: () => "true" }
			: openField;
	assert.equal(claimed({ target: openField }), true, "an expanded list");
});

test("a closed combobox does not own the press; an expanded one does", () => {
	const closed = element({
		tag: "button",
		role: "combobox",
		"aria-expanded": "false",
	});
	assert.equal(claimed({ target: closed }), false);
	const open = element({
		tag: "button",
		role: "combobox",
		"aria-expanded": "true",
	});
	assert.equal(claimed({ target: open }), true);
});

test("only a caret owns Escape; sliders, radios and checkboxes do not", () => {
	for (const type of [
		"range",
		"radio",
		"checkbox",
		"button",
		"file",
		"color",
	]) {
		assert.equal(
			claimed({ target: element({ tag: "input", type }) }),
			false,
			`input[type=${type}] must not own the press`,
		);
	}
	for (const type of [
		"text",
		"search",
		"email",
		"url",
		"tel",
		"password",
		"number",
		"",
	]) {
		assert.equal(
			claimed({ target: element({ tag: "input", type }) }),
			true,
			`input[type=${type || "(default)"}] is a caret`,
		);
	}
	assert.equal(claimed({ target: element({ tag: "textarea" }) }), true);
	assert.equal(claimed({ target: element({ tag: "select" }) }), true);
	assert.equal(
		claimed({ target: element({ tag: "div", contenteditable: "true" }) }),
		true,
	);
});

test("a marked non-input owner keeps the press, on the target or anywhere visible", () => {
	const dialog = settingsDialog();
	// On the target: the inline confirm's own buttons.
	const confirm = element({ "data-settings-escape-owner": "", parent: dialog });
	const keep = element({ tag: "button", parent: confirm });
	assert.equal(claimed({ target: keep, dialog }), true);

	// Elsewhere in the dialog: the provider grid's open panel listens on the
	// document, so focus need not be inside it.
	const dialog2 = settingsDialog();
	const panel = element({ "data-settings-panel": "models", parent: dialog2 });
	element({ "data-settings-escape-owner": "", parent: panel });
	const rail = element({ tag: "button", parent: dialog2 });
	assert.equal(claimed({ target: rail, dialog: dialog2 }), true);

	// …but not one left open in a HIDDEN panel: it cannot hold the close
	// hostage on a panel the reader cannot see.
	const dialog3 = settingsDialog();
	const hiddenPanel = element({
		"data-settings-panel": "models",
		hidden: "",
		parent: dialog3,
	});
	element({ "data-settings-escape-owner": "", parent: hiddenPanel });
	const row = element({ tag: "button", parent: dialog3 });
	assert.equal(claimed({ target: row, dialog: dialog3 }), false);
});

test("a chord never closes: every modifier claims the press", () => {
	const dialog = settingsDialog();
	for (const modifier of ["ctrlKey", "metaKey", "altKey", "shiftKey"]) {
		assert.equal(
			claimed({ target: dialog, [modifier]: true }),
			true,
			`${modifier}+Escape is a chord, not a close`,
		);
	}
	assert.equal(isBareEscape({ key: "Escape" }), true);
	assert.equal(isBareEscape({ key: "Esc" }), true);
	assert.equal(isBareEscape({ key: "Enter" }), false);
});

test("Cmd/Ctrl+F stands aside only for an overlay that is not Settings", () => {
	const dialog = settingsDialog();
	assert.equal(
		pressLandsOnForeignOverlay(element({ tag: "button", parent: dialog })),
		false,
		"a press on a panel is Settings' own",
	);
	const menu = element({ role: "menu", parent: dialog });
	assert.equal(
		pressLandsOnForeignOverlay(element({ tag: "button", parent: menu })),
		true,
	);
	assert.equal(pressLandsOnForeignOverlay(null), false);
});

test("the dialog decides Escape through the predicate and closes through the store", () => {
	const dialog = read(
		"src/renderer/src/features/settings/components/settings-dialog.tsx",
	);
	assert.match(
		dialog,
		/onEscapeKeyDown=\{\(event\) => \{\s*if \(settingsDialogEscapeIsClaimed\(event, contentRef\.current\)\) \{\s*event\.preventDefault\(\);/,
	);
	assert.match(
		dialog,
		/onOpenChange=\{\(next\) => !next && closeSettings\(\)\}/,
	);
	assert.match(dialog, /showClose=\{false\}/);
	assert.match(dialog, /data-settings-dialog=""/);
	assert.match(dialog, /useSuppressBrowserView\(open, "dialog", "settings"\)/);
	// No route-era document listener survives anywhere.
	const escapeSource = read(
		"src/renderer/src/features/settings/settings-escape.ts",
	);
	assert.doesNotMatch(escapeSource, /addEventListener/);
	assert.doesNotMatch(escapeSource, /useSettingsEscapeClose/);
	// The page's Cmd/Ctrl+F binding uses the foreign-overlay rule.
	const page = read(
		"src/renderer/src/features/settings/components/settings-page.tsx",
	);
	assert.match(
		page,
		/if \(pressLandsOnForeignOverlay\(event\.target\)\) return;/,
	);
	assert.doesNotMatch(page, /pressLandsOnOverlay\(/);
});

test("closing returns focus to the opener, else to the gear - never to <body> (review round 1, R-M1)", () => {
	/*
	 * The dialog is controlled by the store and has no `DialogTrigger`, so
	 * Radix's own close-focus has nothing to return to and drops focus to
	 * `<body>` (its `triggerRef` is null). The dialog must capture the opener
	 * itself, BEFORE Radix moves focus into the plate - a layout effect keyed
	 * on `open` runs before FocusScope's passive mount effect - and restore it
	 * in `onCloseAutoFocus` with Radix's default prevented, falling back to the
	 * sidebar gear when the opener has left the DOM (a menu item, a palette
	 * row). `preventScroll`, because the gear must not scroll the rail.
	 */
	const dialog = read(
		"src/renderer/src/features/settings/components/settings-dialog.tsx",
	);
	assert.match(
		dialog,
		/useLayoutEffect\(\(\) => \{\s*if \(!open\) return;\s*const active = document\.activeElement;\s*openerRef\.current =/,
	);
	assert.match(
		dialog,
		/onCloseAutoFocus=\{\(event\) => \{\s*event\.preventDefault\(\);\s*const opener = openerRef\.current;/,
	);
	assert.match(
		dialog,
		/opener\?\.isConnected\s*\?\s*opener\s*:\s*document\.querySelector<HTMLElement>\(GEAR_SELECTOR\)/,
	);
	assert.match(dialog, /target\?\.focus\(\{ preventScroll: true \}\)/);
	assert.match(
		dialog,
		/const GEAR_SELECTOR = '\[data-tour-tag="nav-item-settings"\]'/,
	);
	// The gear still carries the hook the fallback names.
	const gear = read(
		"src/renderer/src/shared/components/navigation/sidebar-foot.tsx",
	);
	assert.match(gear, /data-tour-tag="nav-item-settings"/);
	// The doc comment no longer claims Radix does this.
	assert.doesNotMatch(dialog, /Focus returns to the opener\s*\*?\s*\(Radix\)/);
	// The profile menu lets the menu close first, so the dialog's opener is the
	// row the menu returns focus to, not a detached menu item (R-m3).
	const profile = read(
		"src/renderer/src/shared/components/navigation/user-profile-sidebar.tsx",
	);
	assert.match(profile, /onCloseAutoFocus=\{openRequestedSettings\}/);
	assert.doesNotMatch(profile, /onSelect=\{\(\) => openSettings\(/);
});

test("the gear only opens Settings, and says it controls a dialog", () => {
	const gear = read(
		"src/renderer/src/shared/components/navigation/sidebar-foot.tsx",
	);
	assert.match(
		gear,
		/onClick=\{\(\) => openSettings\(parseSettingsHref\(settingsTarget\)\)\}/,
	);
	assert.match(gear, /aria-haspopup="dialog"/);
	assert.match(gear, /aria-expanded=\{isOpen\}/);
	assert.doesNotMatch(gear, /closeSettings|useCloseSettings|aria-current=/);
});

test("the tour opens Settings through the store and switches panels before anchoring", () => {
	const steps = read("src/renderer/src/features/onboarding/tour/tour-steps.ts");
	assert.match(steps, /openSettings\(\{ panel: "general" \}\)/);
	for (const panel of ["general", "appearance", "account", "about"]) {
		assert.match(
			steps,
			new RegExp(
				`beforeShowPromise: \\(\\) => showTourSettingsPanel\\("${panel}"\\)`,
			),
		);
	}
	assert.doesNotMatch(steps, /tourGearNeedsClick/);
	// The General anchor is the panel (a `section`), so the selector names no tag.
	assert.match(
		steps,
		/element: '\[data-tour-tag="settings-general-section"\]'/,
	);
});

test("no keymap action can reach the gear", () => {
	assert.ok(KEYMAP_ACTIONS.length > 0);
	for (const action of KEYMAP_ACTIONS) {
		assert.match(action.id, /^(panel|composer)\./);
		assert.doesNotMatch(action.id, /settings/i);
	}
});
