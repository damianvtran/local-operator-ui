import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// This fixture never attaches to a daemon or loads the app's credential env.
export default defineConfig({
	root: process.cwd(),
	envDir: false,
	cacheDir:
		process.env.XDG_CACHE_HOME &&
		resolve(process.env.XDG_CACHE_HOME, "plugins-fixture"),
	plugins: [react(), tailwindcss()],
	optimizeDeps: { entries: ["scripts/plugins-fixture/index.html"] },
	resolve: {
		alias: {
			"@shared": resolve("src/renderer/src/shared"),
			"@features": resolve("src/renderer/src/features"),
			"@assets": resolve("src/renderer/src/assets"),
			"@": resolve("src/renderer/src"),
		},
	},
	server: { host: "127.0.0.1", port: 18766, strictPort: true },
});
