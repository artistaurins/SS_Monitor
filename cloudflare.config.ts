import { bindings, defineConfig, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig(({ mode }) => ({
	worker: {
		name: "ssmonitor",
		compatibilityDate: "2026-11-10",
		entrypoint,
		env: {
			DB: bindings.d1({ name: "ssmonitor-db", id: "5c492534-5c2b-4c8a-9f0d-3a8bb909de83" }),
			TELEGRAM_BOT_TOKEN: bindings.secret(),
			TELEGRAM_CHAT_ID: bindings.secret(),
			// Local dev only: enables GET /__scheduled to run the monitor once.
			DEV_TRIGGER: mode === "development" && bindings.text("1"),
		},
		triggers: [triggers.scheduled({ schedule: "*/5 * * * *" })],
		// Public address: Telegram delivers bot messages here, and it serves the setup page.
		workersDev: true,
		observability: { enabled: true },
	},
}));
