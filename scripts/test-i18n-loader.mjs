/**
 * Asynchronous ESM loader fallback for Node 22.13–22.14 (where
 * `module.registerHooks` is not yet available). Invoked only by
 * `scripts/test-i18n-preload.mjs` when `typeof module.registerHooks !== "function"`.
 */

let virtualUrl = "lo-i18n-preload:esbuild";
let virtualEsmSource = "";

export function initialize(data) {
	if (data?.virtualUrl) virtualUrl = data.virtualUrl;
	if (data?.virtualEsmSource) virtualEsmSource = data.virtualEsmSource;
}

export async function resolve(specifier, context, nextResolve) {
	if (specifier === "esbuild" && context.parentURL !== virtualUrl) {
		return { shortCircuit: true, url: virtualUrl };
	}
	return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
	if (url === virtualUrl) {
		return {
			shortCircuit: true,
			format: "module",
			source: virtualEsmSource,
		};
	}
	return nextLoad(url, context);
}
