import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
  esbuild: { jsx: "automatic" },
  resolve: { alias: { "@": resolve(import.meta.dirname, "src/renderer/src") } },
  test: { include: ["tests/browser-privacy-ui*.test.tsx"], environment: "jsdom", pool: "threads", maxWorkers: 1, restoreMocks: true },
});
