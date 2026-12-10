import {defineConfig} from "vitest/config";
import {resolve} from "node:path";
export default defineConfig({
  resolve:{alias:{"@multizen/types":resolve(import.meta.dirname,"../../packages/types/src/index.ts")}},
  test:{include:["tests/extension-integration-review.test.ts"],environment:"node",testTimeout:10000,pool:"threads",maxWorkers:1,restoreMocks:true},
});
