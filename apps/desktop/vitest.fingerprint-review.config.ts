import { defineConfig } from "vitest/config";
export default defineConfig({ esbuild: { jsx: "automatic" }, test: {
  include: ["tests/fingerprint-integration-review.test.tsx"], environment: "jsdom",
  pool: "threads", maxWorkers: 1, restoreMocks: true,
} });
