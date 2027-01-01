import { vi } from "vitest";

// The bundled searches.json is empty; the tests need a few searches to work with.
vi.mock("../searches.json", async () => ({ default: (await import("./fixtures/searches.json")).default }));
