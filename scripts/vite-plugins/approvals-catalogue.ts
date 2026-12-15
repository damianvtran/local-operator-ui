import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { type Plugin, normalizePath } from "vite";

/**
 * The detached approvals child has its own loader and no shared JS heap. Loading
 * every desktop message there can leave the native view waiting for DOMContentLoaded
 * for over a minute, and a width rebuild pays that cost again. Give ONLY this
 * entry a private instance of the same formatter and locale resolver, with their
 * generated catalogue input narrowed to the keys the document actually calls.
 * Keep development and all other entries on the ordinary, complete catalogue.
 */
export function approvalsCataloguePlugin(): Plugin {
	const card = normalizePath(
		resolve("src/renderer/src/approvals-overlay/main.ts"),
	);
	const i18n = normalizePath(resolve("src/i18n"));
	const messages = `${i18n}/messages.ts?approvals`;
	const locale = `${i18n}/catalogue-locale.ts?approvals`;
	const catalogue = "\0approvals-catalogue";
	return {
		name: "approvals-catalogue",
		apply: "build",
		enforce: "pre",
		resolveId(source, importer) {
			if (importer === card && source === "../../../i18n/messages")
				return messages;
			if (importer === messages && source === "./catalogue-locale")
				return locale;
			if (
				(importer === messages || importer === locale) &&
				source === "./keys.gen"
			)
				return catalogue;
			return null;
		},
		load(id) {
			if (id !== catalogue) return null;
			// Read the parsed module, not a pattern over its comments or formatting.
			// A dynamic key must not silently turn a consent button into a raw id.
			const keys = new Set<string>();
			const collect = (value: unknown): void => {
				if (!value || typeof value !== "object") return;
				const node = value as {
					type?: string;
					callee?: { name?: string };
					arguments?: { value?: unknown }[];
				};
				if (node.type === "CallExpression" && node.callee?.name === "t") {
					const key = node.arguments?.[0]?.value;
					if (typeof key !== "string")
						this.error("Expected a literal approvals message key");
					keys.add(key);
				}
				for (const child of Object.values(value)) collect(child);
			};
			collect(this.getModuleInfo(card)?.ast);
			if (!keys.size) this.error("No approvals messages found");
			const root = resolve(i18n, "catalogues");
			const bundles: Record<string, Record<string, string>> = {};
			for (const dir of readdirSync(root, { withFileTypes: true })) {
				if (!dir.isDirectory()) continue;
				const bundle: Record<string, string> = {};
				for (const namespace of ["ui.browser", "ui.common.actions"]) {
					const path = resolve(root, dir.name, `${namespace}.json`);
					this.addWatchFile(path);
					const source = JSON.parse(readFileSync(path, "utf8"));
					for (const key of keys)
						if (typeof source[key] === "string") bundle[key] = source[key];
				}
				bundles[dir.name] = bundle;
			}
			for (const key of keys)
				if (!bundles.en?.[key]) this.error(`Missing approvals message: ${key}`);
			return `export const bundledCatalogues = ${JSON.stringify(bundles)}; export const bundledEnglish = bundledCatalogues.en;`;
		},
	};
}
