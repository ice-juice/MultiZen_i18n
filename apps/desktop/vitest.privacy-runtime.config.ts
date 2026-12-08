import { defineConfig } from "vitest/config";
export default defineConfig({ test: { include: ["tests/privacy-runtime.test.ts"], environment: "node", testTimeout: 20000 } });
