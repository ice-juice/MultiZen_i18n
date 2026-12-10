import { defineConfig } from "vitest/config";
export default defineConfig({ esbuild: { jsx: "automatic" }, test: {
  include: ["tests/fingerprint-consistency-ui.test.tsx", "tests/fingerprint-policy-ui.test.tsx"], environment: "jsdom",
  pool: "threads", maxWorkers: 1, restoreMocks: true,
} });
