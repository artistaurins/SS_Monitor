import { defineConfig } from "vitest/config";

// Unit tests cover pure parsing/filtering/formatting code, so they run in
// plain Node.
export default defineConfig({
	test: { include: ["test/**/*.test.ts"], setupFiles: ["test/setup.ts"] },
});
