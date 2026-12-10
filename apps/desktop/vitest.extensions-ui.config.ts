import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
  esbuild: { jsx: "automatic" },
  resolve: { alias: { "@": resolve(import.meta.dirname, "src/renderer/src") } },
  test: { include: ["tests/extensions-ui.test.tsx"], environment: "jsdom", testTimeout: 15000, restoreMocks: true, reporters: ["default"] },
});
