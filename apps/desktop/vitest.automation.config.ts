import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
  esbuild: { jsx: "automatic" },
  resolve: { alias: { "@": resolve(import.meta.dirname, "src/renderer/src"),
    // Test-only escape hatch for a Node ABI build when desktop dependencies are
    // already prepared for Electron. Never rebuild the running app's binding.
    ...(process.env.MULTIZEN_TEST_SQLITE_MODULE ? { "better-sqlite3": resolve(process.env.MULTIZEN_TEST_SQLITE_MODULE) } : {}),
  } },
  test: {
    include: ["tests/automation*.test.{ts,tsx}"],
    environment: "node",
    testTimeout: 30000,
    restoreMocks: true,
    reporters: ["default"],
  },
});
