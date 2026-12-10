// Recheck only the three previously identified Urdu values. Reversing their
// exact JSON replacements to the prior hash proves the other bytes did not move.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const root = resolve(process.argv[2] ?? ".");
const require = createRequire(resolve(root, "package.json"));
const { TYPE, parse } = require("@formatjs/icu-messageformat-parser");
const { build } = require("esbuild");
const ns = "ui.settings.imports";
const head = "03b0af59d3cc2b8260c0e6bdfb1329190997e33f";
const seal = "8bea8a2f3c6b544dc15b2a489ca011a6407414acb867e4e9283873d0023e4a4e";
const prior = "i18n/audits/evidence/ur/ui.settings.imports/ebeb0decd80f-import-settings-ux-ur/record.json";
const earlierReceipt = "i18n/receipts/ebeb0decd80f-import-settings-ux-ur.json";
const read = (path) => readFileSync(resolve(root, path));
const sha = (value) => createHash("sha256").update(value).digest("hex");
const r1 = JSON.parse(read(prior));
assert.equal(sha(read(prior)), "b6f4edc947c79b3249c9a1acc0d8e2b2bf76038bc050945033167a1d7ec6cdfa");
assert.deepEqual(read(prior), read(earlierReceipt));
assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(), head);
assert.equal(r1.head, head);
for (const input of [r1.source, r1.context]) {
	assert.equal(sha(read(input.path)), input.sha256);
	assert.equal(sha(execFileSync("git", ["show", `${head}:${input.path}`], { cwd: root })), input.sha256);
}
const target = read(r1.target.path);
assert.equal(target.byteLength, 7696);
assert.equal(sha(target), seal);
const ur = JSON.parse(target);
const en = JSON.parse(read(r1.source.path));
const context = JSON.parse(read(r1.context.path));
assert.equal(Object.keys(ur).length, 78);
assert.deepEqual(Object.keys(ur).sort(), Object.keys(en).sort());
const fixed = [`${ns}.clear_all`, `${ns}.select_all`, `${ns}.progress_count`];
assert.deepEqual(r1.findings.map(({ key }) => key), fixed);
let reverse = target.toString("utf8");
for (const { id, key, current, replacement } of r1.findings) {
	assert.equal(ur[key], replacement, `${id}: exact R1 recommendation`);
	assert.equal(ur[key].normalize("NFC"), ur[key]);
	assert.doesNotMatch(ur[key], /\p{Bidi_Control}|[`<>←→↔]/u);
	assert.ok(context[key]);
	assert.equal(context[key].maxCells ?? context[key].maxChars, undefined);
	const now = `${JSON.stringify(key)}: ${JSON.stringify(replacement)}`;
	assert.equal(reverse.split(now).length, 2);
	reverse = reverse.replace(now, `${JSON.stringify(key)}: ${JSON.stringify(current)}`);
}
assert.equal(sha(reverse), r1.target.sha256, "the reversal must reproduce every R1 byte");
for (const key of fixed.slice(0, 2)) {
	for (const copy of [en[key], ur[key]]) assert.ok(parse(copy).every((node) => node.type === TYPE.literal));
}
const progress = fixed[2];
for (const [locale, message] of [["en", en[progress]], ["ur", ur[progress]]]) {
	const args = parse(message).filter(({ type }) => type !== TYPE.literal);
	assert.deepEqual(args.map(({ type, value }) => [type, value]), [[TYPE.number, "completed"], [TYPE.plural, "total"]]);
	assert.equal(args[0].style ?? null, null);
	assert.equal(args[1].pluralType, "cardinal");
	assert.equal(args[1].offset, 0);
	const forms = new Intl.PluralRules(locale).resolvedOptions().pluralCategories;
	assert.deepEqual(Object.keys(args[1].options).sort(), [...forms].sort());
	for (const { value } of Object.values(args[1].options)) {
		assert.equal(value.filter(({ type }) => type === TYPE.pound).length, 1);
		assert.ok(value.every(({ type }) => type === TYPE.pound || type === TYPE.literal));
		if (locale === "ur") assert.equal(value.find(({ type }) => type === TYPE.literal).value, " سیشن");
	}
}

const bundle = await build({
	stdin: { contents: 'export {t, translateRaw} from "./src/i18n/messages"; export {applyBackendLanguage} from "./src/i18n/locale";', resolveDir: root },
	bundle: true, format: "esm", platform: "node", write: false,
	define: { "import.meta.env": "{}" },
});
const runtime = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`);
assert.ok(runtime.applyBackendLanguage("ur"));
const visualRTL = (logical) => execFileSync("fribidi", ["--rtl", "--nopad", "--nobreak", "--clean"], { input: `${logical}\n`, encoding: "utf8" }).trimEnd();
console.log(`Node ${process.version}; ICU ${process.versions.icu}; CLDR ${process.versions.cldr}; product ${head}`);
console.log(`source ${r1.source.sha256}; context ${r1.context.sha256}; Urdu ${seal} (${target.byteLength} bytes)`);
console.log(`Exact reversal verified: three Urdu replacements only; R1 ${r1.target.sha256}; 78/78 key parity.`);
for (const key of fixed.slice(0, 2)) {
	const logical = runtime.t(key);
	assert.equal(logical, ur[key]);
	console.log(`${key}: logical ${JSON.stringify(logical)}; visual LTR codepoint order ${JSON.stringify(visualRTL(logical))}`);
}
const samples = [[0, 1, "0", "1"], [1, 2, "1", "2"], [2, 5, "2", "5"], [872, 1234, "872", "1,234"]];
for (const [completed, total, done, all] of samples) {
	const params = { completed, total };
	const logical = runtime.t(progress, params);
	assert.equal(logical, `اب تک: ${done}، کل: ${all} سیشن`);
	assert.equal(runtime.translateRaw(progress, params, "ur"), logical);
	const visual = visualRTL(logical);
	assert.equal([...visual].filter((c) => c === "،").length, 1);
	assert.ok(visual.indexOf(all) >= 0 && visual.indexOf(done) > visual.indexOf(all), "RTL progress must encounter done before total when read right-to-left");
	console.log(`progress ${completed}/${total}: logical ${JSON.stringify(logical)}; visual LTR codepoint order ${JSON.stringify(visual)}`);
}
for (const bound of [r1.source, r1.context, { path: r1.target.path, sha256: seal }]) assert.equal(sha(read(bound.path)), bound.sha256);
console.log("PASS: 3 fixed keys, 6 actual formatter/FriBidi samples, no other Urdu changes, sealed inputs unchanged.");
