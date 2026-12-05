import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
  esbuild: { jsx: "automatic" },
  resolve: { alias: { "@": resolve(import.meta.dirname, "src/renderer/src") } },
  test: {
    include: ["tests/select.test.tsx", "tests/settings-privacy.test.ts", "tests/profile-list.test.tsx", "tests/**/*language*.test.{ts,tsx}", "tests/i18n*.test.{ts,tsx}", "tests/lifecycle*.test.{ts,tsx}", "tests/tray.test.ts", "tests/app-proxy*.test.{ts,tsx}", "tests/engine-management*.test.{ts,tsx}", "tests/app-update*.test.{ts,tsx}", "tests/kernel-transfer*.test.{ts,tsx}"],
    environment: "node",
    testTimeout: 15000,
    restoreMocks: true,
    reporters: ["default"],
  },
});
