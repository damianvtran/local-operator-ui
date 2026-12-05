import { resolve } from "node:path";
import production from "../electron.vite.config.js";

// An explicit alternate electron-vite config, never imported by the normal
// build. Keep even a local candidate build outside both packagers' `out` input.
// The normal renderer and preload still come from the real app config.
const output = resolve("dist/ask-panel-native-candidate");
function candidateBuild(name) {
	const config = production[name];
	return {
		...config,
		build: { ...config.build, outDir: resolve(output, name) },
	};
}

const main = candidateBuild("main");
export default {
	...production,
	main: {
		...main,
		build: {
			...main.build,
			rollupOptions: {
				...main.build.rollupOptions,
				input: {
					index: resolve(
						"scripts/fixtures/ask-panel-native-candidate/entry.ts",
					),
				},
			},
		},
	},
	preload: candidateBuild("preload"),
	renderer: candidateBuild("renderer"),
};
