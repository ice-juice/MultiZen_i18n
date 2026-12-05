import { defineConfig } from "vitest/config";
import base from "./vitest.config";

export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: [
      "tests/select.test.tsx", "tests/settings-privacy.test.ts",
      "tests/profile-list.test.tsx", "tests/profiles-language.test.tsx",
      "tests/app-proxy.test.ts", "tests/app-proxy-ui.test.tsx",
      "tests/app-update-ui.test.tsx", "tests/shell-language-settings.test.tsx",
      "tests/network-ui.test.tsx", "tests/network-xray-ui.test.tsx", "tests/search-ui.test.tsx",
    ],
    pool: "threads",
    maxWorkers: 1,
  },
});
