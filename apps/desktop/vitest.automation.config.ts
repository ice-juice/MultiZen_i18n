import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
  esbuild: { jsx: "automatic" },
  resolve: { alias: { "@": resolve(import.meta.dirname, "src/renderer/src") } },
  test: {
    include: ["tests/automation*.test.{ts,tsx}"],
    environment: "node",
    testTimeout: 30000,
    restoreMocks: true,
    reporters: ["default"],
  },
});
