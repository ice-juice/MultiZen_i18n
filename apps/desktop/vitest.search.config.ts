import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
  esbuild: { jsx: "automatic" },
  resolve: {
    alias: {
      "@": resolve(import.meta.dirname, "src/renderer/src"),
      ...(process.env.MULTIZEN_TEST_SQLITE_MODULE
        ? { "better-sqlite3": resolve(process.env.MULTIZEN_TEST_SQLITE_MODULE) }
        : {}),
    },
  },
  test: {
    include: ["tests/search-*.test.{ts,tsx}"],
    environment: "node",
    testTimeout: 30000,
    restoreMocks: true,
    reporters: ["default"],
  },
});
