// Scope: the audited Import Settings catalogue delta, not visual or backend QA.
// Use the app's bundled translations and the same locale store and list formatter
// as the React callsite; parsing alone would not catch fallback or bidi regressions.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const root = resolve(process.argv[2] ?? ".");
const base = process.argv[3] ?? "c27218fb213573324811ff0958c2b9f99b03a5e6";
const require = createRequire(resolve(root, "package.json"));
const { TYPE, parse } = require("@formatjs/icu-messageformat-parser");
const { IntlMessageFormat } = require("intl-messageformat");
const { build } = require("esbuild");
const ns = "ui.settings.imports";
const suffixes = [
	"empty_sources", "select_all", "clear_all", "session_index_only",
	"preview_required", "review_scope", "preview_changed", "details", "progress_count",
];
const keys = suffixes.map((suffix) => `${ns}.${suffix}`).sort();
const contexts = [
	"source_heading", "select_all", "clear_all", "preview_required", "review_scope",
	"preview_changed", "details", "progress_count",
].map((suffix) => `${ns}.${suffix}`).sort();
const labels = ["Claude Code", "Codex", "omp"];
const bidiControl = /\p{Bidi_Control}/gu;
const raw = (file) => readFileSync(resolve(root, file));
const json = (file) => JSON.parse(raw(file));
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const relative = (tag) => `src/i18n/catalogues/${tag}/${ns}.json`;
const contextFile = `src/i18n/catalogues/en/${ns}.context.json`;
const en = json(relative("en"));
const manifest = json("i18n/languages.json");
const tags = ["en", ...manifest.languages.filter((row) => row.status === "supported").map((row) => row.code).sort()];
assert.deepEqual(tags, ["en", "es", "fr", "hi", "ru", "ur", "vi", "zh-CN"]);
const context = json(contextFile);
const before = (file) => JSON.parse(execFileSync("git", ["show", `${base}:${file}`], { cwd: root }));
const delta = (old, next) => [...new Set([...Object.keys(old), ...Object.keys(next)])]
	.filter((key) => JSON.stringify(old[key]) !== JSON.stringify(next[key])).sort();
assert.deepEqual(delta(before(contextFile), context), contexts, "context sidecar scope");
assert.equal(Object.keys(en).length, 78);
assert.deepEqual(Object.keys(context).sort(), Object.keys(en).sort());
const catalogueInputs = [...tags.map(relative), contextFile];
const digests = new Map(catalogueInputs.map((file) => [file, sha(raw(file))]));
const controlFree = (message) => message.replace(bidiControl, "");
const readable = (message) => JSON.stringify(message.replace(bidiControl, (cp) => `\\u${cp.codePointAt(0).toString(16).padStart(4, "0")}`)).replaceAll("\\\\u", "\\u");
const NUMBER_SAMPLES = [0, 1, 2, 5, 11, 21, 22, 25, 1.5, 1_000_000];
const argsFor = new Set([TYPE.argument, TYPE.number, TYPE.date, TYPE.time, TYPE.select, TYPE.plural]);
function signature(ast, tag, key) {
	const signatures = new Set();
	const pluralCategories = new Intl.PluralRules(tag).resolvedOptions().pluralCategories;
	const walk = (nodes) => {
		for (const node of nodes) {
			if (argsFor.has(node.type)) signatures.add(JSON.stringify([node.value, node.type, node.style ?? null]));
			assert.notEqual(node.type, TYPE.tag, `${tag}/${key}: unexpected rich tag`);
			assert.notEqual(node.type, TYPE.select, `${tag}/${key}: unexpected select argument`);
			if (node.type === TYPE.plural) {
				assert.equal(node.pluralType, "cardinal", `${tag}/${key}: expected cardinal plural`);
				assert.equal(node.offset, 0, `${tag}/${key}: unexpected plural offset`);
				assert.deepEqual(Object.keys(node.options).sort(), [...pluralCategories].sort(), `${tag}/${key}: wrong CLDR branches`);
				for (const [category, arm] of Object.entries(node.options)) {
					assert.equal(arm.value.filter((elt) => elt.type === TYPE.pound).length, 1, `${tag}/${key}/${category}: one # count per arm`);
					walk(arm.value);
				}
			}
		}
	};
	walk(ast);
	return [...signatures].sort();
}

const bundle = await build({
	stdin: {
		contents: [
			'export { t, translateRaw } from "./src/i18n/messages";',
			'export { applyBackendLanguage } from "./src/i18n/locale";',
			'export { formatList } from "./src/i18n/format";',
		].join("\n"),
		resolveDir: root,
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	define: { "import.meta.env": "{}" },
});
const { t, translateRaw, applyBackendLanguage, formatList } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`);
const warnings = `${ns}.warnings_heading`;
const review = `${ns}.review_scope`;
const progress = `${ns}.progress_count`;
const esign = new Map(keys.map((key) => [key, signature(parse(en[key]), "en", key)]));
const urInputs = [];
let casesTotal = 0;
console.log(`Node ${process.version}; ICU ${process.versions.icu}; CLDR ${process.versions.cldr}; comparison base ${base}`);
console.log(`Context 78/78; 8 context deltas including the unchanged-copy source_heading; SHA-256 ${digests.get(contextFile)}`);
for (const tag of tags) {
	const file = relative(tag);
	const current = json(file);
	assert.deepEqual(Object.keys(current).sort(), Object.keys(en).sort(), `${tag}: key parity`);
	assert.deepEqual(delta(before(file), current), keys, `${tag}: exact nine-key delta`);
	assert.ok(applyBackendLanguage(tag), `${tag}: activate locale via runtime locale store`);
	const exact = (key, params = {}) => {
		const output = t(key, params);
		const expected = new IntlMessageFormat(current[key], tag).format(params);
		assert.equal(translateRaw(key, params, tag), expected, `${tag}/${key}: wrong source or failed formatting`);
		assert.equal(tag === "ur" ? controlFree(output) : output, expected, `${tag}/${key}: text differs from ICU result`);
		casesTotal++;
		return output;
	};
	for (const key of keys) {
		const message = current[key];
		assert.equal(typeof message, "string", `${tag}/${key}: not a string`);
		assert.equal(message.normalize("NFC"), message, `${tag}/${key}: non-NFC text`);
		assert.equal(controlFree(message), message, `${tag}/${key}: manual bidi control in catalogue`);
		assert.doesNotMatch(message, /`|[<>]|(?:^|\s)\/(?:[A-Za-z]|~)|[←→↔]/u, `${tag}/${key}: unexpected code/tag/path/arrow`);
		assert.deepEqual(signature(parse(message), tag, key), esign.get(key), `${tag}/${key}: ICU argument names or types differ`);
		assert.deepEqual(esign.get(key).map((item) => JSON.parse(item)[0]).sort(), Object.keys(context[key].placeholders ?? {}).sort(), `${key}: context placeholder names`);
		if (key !== review && key !== progress) exact(key);
	}
	assert.equal(current[warnings], before(file)[warnings], `${tag}: warning count message unexpectedly changed`);
	const warningSig = signature(parse(current[warnings]), tag, warnings);
	assert.deepEqual(warningSig, signature(parse(en[warnings]), "en", warnings));
	const plural = new Intl.PluralRules(tag);
	assert.deepEqual([...new Set(NUMBER_SAMPLES.map((number) => plural.select(number)))].sort(), [...plural.resolvedOptions().pluralCategories].sort(), `${tag}: no sample for a CLDR category`);
	for (const n of NUMBER_SAMPLES) {
		for (const size of [1, 2, 3]) {
			const items = labels.slice(0, size);
			const sources = formatList(items);
			assert.equal(sources, new Intl.ListFormat(tag, { type: "conjunction", style: "narrow" }).format(items));
			const output = exact(review, { sessions: n, sources });
			assert.ok(controlFree(output).includes(sources), `${tag}: source list not intact in summary`);
			if (tag === "ur" && n === 5) urInputs.push(output);
		}
		exact(progress, { completed: n === 0 ? 0 : 1, total: n });
		exact(warnings, { count: n });
	}
	const all = formatList(labels);
	console.log(`${tag}: 9/9 changes; 78/78 key parity; ${plural.resolvedOptions().pluralCategories.join("/")}; SHA-256 ${digests.get(file)}`);
	console.log(`  scope: ${readable(exact(review, { sessions: 5, sources: all }))}; progress: ${readable(exact(progress, { completed: 2, total: 5 }))}; warnings: ${readable(exact(warnings, { count: 1 }))} / ${readable(exact(warnings, { count: 2 }))}`);
}
for (const [index, rendered] of urInputs.entries()) {
	const visual = execFileSync("fribidi", ["--rtl", "--nopad", "--nobreak", "--clean"], { input: `${rendered}\n`, encoding: "utf8" }).trimEnd();
	const items = labels.slice(0, index + 1);
	for (const token of items) assert.ok(visual.includes(token), `${token}: Latin spelling reversed or split in Urdu visual order`);
	assert.equal([...visual].filter((c) => c === "،").length, index, "Urdu comma count");
	console.log(`ur FriBidi ${items.length} label(s): logical ${readable(rendered)}; visual LTR codepoint order ${readable(visual)}`);
}
for (const [file, digest] of digests) assert.equal(sha(raw(file)), digest, `${file}: changed during check`);
console.log(`PASS: ${tags.length - 1} target locales, ${keys.length * (tags.length - 1)} translated values, ${casesTotal} runtime comparisons incl. English and unchanged warning counts, 3 Urdu bidi cases; frozen input hashes unchanged.`);
