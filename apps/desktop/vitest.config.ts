import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
  esbuild: { jsx: "automatic" },
  resolve: { alias: { "@": resolve(import.meta.dirname, "src/renderer/src") } },
  test: {
    include: ["tests/**/*language*.test.{ts,tsx}", "tests/i18n*.test.{ts,tsx}", "tests/lifecycle*.test.{ts,tsx}", "tests/tray.test.ts", "tests/app-proxy*.test.{ts,tsx}"],
    environment: "node",
    testTimeout: 15000,
    restoreMocks: true,
    reporters: ["default"],
  },
});
