import { registerHooks } from 'node:module';

// The original upstream modules remain byte-for-byte unchanged. Only their
// external `playwright` import is mapped to the explicitly selected runtime.
const bridge = new URL('./runtime-bridge.mjs', import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'playwright') return { url: bridge, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

// Never allow inherited provider credentials or project .env files to turn an
// offline validation into a paid model request.
delete process.env.TYPESAFE_API_KEY;
delete process.env.OPENROUTER_API_KEY;
delete process.env.JEV_API_URL;
delete process.env.JEV_MODEL;
process.env.JEV_BROWSER_MCP = '1';

const nativeFetch = globalThis.fetch;
globalThis.fetch = (input, options) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('Validation refuses external fetch: ' + url.origin);
  }
  return nativeFetch(input, options);
};
