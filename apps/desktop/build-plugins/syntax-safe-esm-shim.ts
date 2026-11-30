import MagicString from "magic-string";
import type { Plugin } from "vite";

const COMMONJS_REFERENCES = /__filename|__dirname|require\(|require\.resolve\(/;
const SHIM = `
// -- MultiZen syntax-safe CommonJS shims --
import __cjs_url__ from 'node:url';
import __cjs_path__ from 'node:path';
import __cjs_mod__ from 'node:module';
const __filename = __cjs_url__.fileURLToPath(import.meta.url);
const __dirname = __cjs_path__.dirname(__filename);
const require = __cjs_mod__.createRequire(import.meta.url);
`;

/** Workaround for electron-vite 2.3.x's regex-based ESM shim insertion.
 * Its regex treats translated text such as "Choose file & import" as code.
 * Replace only that hook with Rollup's parser; leave all other upstream hooks
 * and CJS output unchanged. Revisit/remove when upgrading electron-vite.
 * A changed upstream plugin name fails explicitly rather than silently shipping
 * a broken bundle. No node_modules patch or translation rewriting is needed.
 */
export function syntaxSafeEsmShim(): Plugin {
  return {
    name: "multizen:syntax-safe-esm-shim",
    apply: "build",
    configResolved(config) {
      const shims = config.plugins.filter((plugin) => plugin.name === "vite:esm-shim");
      if (shims.length !== 1) {
        throw new Error(`Expected one electron-vite 2.3 ESM shim, found ${shims.length}; review syntaxSafeEsmShim after upgrading electron-vite.`);
      }
      shims[0]!.renderChunk = function (code, _chunk, options) {
        if (options.format !== "es" || !COMMONJS_REFERENCES.test(code) || code.includes(SHIM)) return null;
        const ast = this.parse(code);
        let insertion = code.startsWith("#!") ? code.indexOf("\n") + 1 : 0;
        for (const statement of ast.body) {
          if (statement.type === "ImportDeclaration") {
            // Rollup's parser returns start/end offsets even though ESTree's
            // public node type omits those Acorn-compatible numeric fields.
            insertion = (statement as typeof statement & { end: number }).end;
          }
        }
        const updated = new MagicString(code);
        updated.appendRight(insertion, SHIM);
        return { code: updated.toString(), map: config.build.sourcemap ? updated.generateMap({ hires: "boundary" }) : null };
      };
    },
  };
}
