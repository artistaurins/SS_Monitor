import { defineConfig } from "vitest/config";

// Unit tests cover pure parsing/filtering/formatting code, so they run in
// plain Node without the Cloudflare Vite plugin.
export default defineConfig({
	test: { include: ["test/**/*.test.ts"] },
});
