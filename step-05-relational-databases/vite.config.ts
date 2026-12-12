import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
	plugins: [cloudflare()],
	resolve: {
		// The MCP SDK imports `zod/v4` while this project imports `zod`.
		// Point both specifiers at the same package so the bundle has one copy.
		alias: {
			"zod/v4": "zod",
		},
	},
});
