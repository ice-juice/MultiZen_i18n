import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
  esbuild: { jsx: "automatic" },
  resolve: { alias: { "@": resolve(import.meta.dirname, "src/renderer/src") } },
  test: {
    include: ["tests/network*.test.{ts,tsx}", "tests/dns-route-live.test.ts", "tests/engine-management-ui.test.tsx"],
    environment: "node",
    testTimeout: 30000,
    restoreMocks: true,
    maxWorkers: 4,
  },
});
