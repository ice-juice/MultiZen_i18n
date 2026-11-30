import { SourceMap } from "node:module";
import { resolve } from "node:path";
import { build, type Plugin } from "vite";
import { describe, expect, it, vi } from "vitest";
import { syntaxSafeEsmShim } from "../build-plugins/syntax-safe-esm-shim";

const entry = resolve(import.meta.dirname, "fixtures/language-shim-regression.js");
const source = [
  'import { basename } from "node:path";',
  '// import "not-a-real-import";',
  'const importAction = "Choose file & import";',
  'const exportTitle = "Export profile";',
  'const template = `import "also-not-a-module"`;',
  'export const marker = "SOURCE_MAP_MARKER";',
  'export const result = [importAction, exportTitle, template, basename(__filename), __dirname, require.resolve("node:path")];',
].join("\n");

function fixturePlugin(): Plugin {
  return { name: "virtual-shim-fixture", resolveId: (id) => id === entry ? id : null, load: (id) => id === entry ? source : null };
}

describe("electron-vite syntax-safe shim compatibility", () => {
  it("preserves import-like translations/comments/templates and original sourcemap positions", async () => {
    const legacyShim = vi.fn(() => { throw new Error("unsafe upstream shim must be replaced"); });
    const result = await build({
      configFile: false, logLevel: "silent",
      plugins: [fixturePlugin(), syntaxSafeEsmShim(), { name: "vite:esm-shim", enforce: "post", renderChunk: legacyShim }],
      build: { ssr: true, write: false, minify: false, sourcemap: true, target: "node20",
        rollupOptions: { input: entry, external: /^node:/, output: { format: "es" } },
      },
    });
    if (!("output" in result)) throw new Error("Expected one Rollup build output");
    const chunk = result.output.find((item) => item.type === "chunk");
    if (!chunk || chunk.type !== "chunk" || !chunk.map) throw new Error("Expected mapped output chunk");
    expect(legacyShim).not.toHaveBeenCalled();
    expect(chunk.code).toContain("Choose file & import");
    expect(chunk.code).toContain("Export profile");
    expect(chunk.code).toContain("also-not-a-module");
    expect(chunk.code.match(/createRequire\(import\.meta\.url\)/g)).toHaveLength(1);
    const generatedLines = chunk.code.split("\n");
    const generatedLine = generatedLines.findIndex((line) => line.includes("SOURCE_MAP_MARKER"));
    const generatedColumn = generatedLines[generatedLine]!.indexOf('"SOURCE_MAP_MARKER"');
    const location = new SourceMap(JSON.parse(chunk.map.toString())).findEntry(generatedLine, generatedColumn);
    expect(location.originalLine).toBe(5);
    expect(chunk.map.sourcesContent).toContain(source);
  });
  it("fails clearly if an electron-vite upgrade removes or renames its shim", async () => {
    await expect(build({ configFile: false, logLevel: "silent", plugins: [fixturePlugin(), syntaxSafeEsmShim()],
      build: { ssr: true, write: false, rollupOptions: { input: entry } },
    })).rejects.toThrow("review syntaxSafeEsmShim after upgrading electron-vite");
  });
  it("leaves CommonJS output alone", async () => {
    const result = await build({ configFile: false, logLevel: "silent",
      plugins: [fixturePlugin(), syntaxSafeEsmShim(), { name: "vite:esm-shim" }],
      build: { ssr: true, write: false, minify: false, rollupOptions: { input: entry, external: /^node:/, output: { format: "cjs" } } },
    });
    if (!("output" in result)) throw new Error("Expected one output");
    const chunk = result.output.find((item) => item.type === "chunk");
    expect(chunk?.type === "chunk" && chunk.code).not.toContain("createRequire(import.meta.url)");
  });
});
