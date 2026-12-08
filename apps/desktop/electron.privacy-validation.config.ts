import configuration from "./electron.vite.config";
import { defineConfig } from "electron-vite";
import { resolve } from "node:path";
export default defineConfig(async environment => {
  const original = typeof configuration === "function" ? await configuration(environment) : configuration;
  const output = process.env.MULTIZEN_PRIVACY_BUILD_DIR;
  if (!output) throw new Error("MULTIZEN_PRIVACY_BUILD_DIR required");
  return {
    ...original,
    main: { ...original.main, build: { ...original.main?.build, outDir: resolve(output, "main") } },
    preload: { ...original.preload, build: { ...original.preload?.build, outDir: resolve(output, "preload") } },
    renderer: { ...original.renderer, build: { ...original.renderer?.build, outDir: resolve(output, "renderer") } },
  };
});
