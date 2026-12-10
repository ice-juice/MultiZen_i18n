import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
  resolve: { alias: { "@multizen/types": resolve(import.meta.dirname, "../../packages/types/src/index.ts") } },
  test: {
    include: ["tests/extension-runtime-recovery.test.ts"],
    environment: "node", testTimeout: 10000, restoreMocks: true,
    pool: "threads", maxWorkers: 1, reporters: ["default"],
  },
});
