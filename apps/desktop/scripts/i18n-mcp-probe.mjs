/** Real, read-only MCP contract probe for the isolated Electron acceptance app.
 * Never print system.info(): it contains the local bearer token.
 * The caller owns the temporary userData, loopback port and UI language control.
 */
import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { EmptyResultSchema, ErrorCode } from '@modelcontextprotocol/sdk/types.js';

const LANGUAGES = ['en', 'zh-CN', 'zh-TW'];
const REQUEST_OPTIONS = { timeout: 10000 };
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}
function digest(value) {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}
function requireCheck(condition, message) {
  if (!condition) throw new Error(message);
}

async function readTools(client) {
  const tools = [];
  const cursors = new Set();
  let cursor;
  do {
    const result = await client.listTools(cursor ? { cursor } : {}, REQUEST_OPTIONS);
    tools.push(...result.tools);
    cursor = result.nextCursor;
    if (cursor) {
      requireCheck(!cursors.has(cursor) && cursors.size < 20, 'Invalid tool pagination');
      cursors.add(cursor);
    }
  } while (cursor);
  return tools.sort((left, right) => left.name.localeCompare(right.name, 'en'));
}

async function invalidMethodCode(client) {
  try {
    await client.request({ method: 'multizen/i18n_probe_unregistered_method', params: {} }, EmptyResultSchema, REQUEST_OPTIONS);
  } catch (error) {
    // Only a real JSON-RPC MethodNotFound proves this path reached the server.
    requireCheck(error?.code === ErrorCode.MethodNotFound, 'Expected JSON-RPC MethodNotFound');
    return error.code;
  }
  throw new Error('Unregistered method unexpectedly succeeded');
}

/** @param {import('playwright-core').Page} page
 * @param {(preference: string) => Promise<unknown>} changeLanguage
 * @returns {Promise<object>} JSON-safe report with hashes, never bearer/profile data.
 */
export async function probeMcpLanguage(page, changeLanguage) {
  let stage = 'read isolated endpoint';
  let client;
  let originalPreference;
  let changedLanguage = false;
  let failure;
  let report;
  try {
    const connection = await page.evaluate(async () => {
      const info = await window.multizen.system.info();
      const language = await window.multizen.language.get();
      return { url: info.mcpHttpUrl, token: info.mcpAuthToken, preference: language.preference };
    });
    requireCheck(typeof connection.url === 'string' && typeof connection.token === 'string' && connection.token.length > 0, 'Authenticated MCP endpoint missing');
    const base = new URL(connection.url);
    requireCheck(base.protocol === 'http:' && base.hostname === '127.0.0.1' && !!base.port && !base.username && !base.password, 'Expected isolated loopback endpoint');
    originalPreference = connection.preference;
    requireCheck(['system', ...LANGUAGES].includes(originalPreference), 'Unexpected original preference');
    const endpoint = new URL('/mcp', base);
    const transport = new StreamableHTTPClientTransport(endpoint, {
      requestInit: { headers: { Authorization: `Bearer ${connection.token}` } },
      fetch: (input, init) => {
        const target = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        requireCheck(target.origin === endpoint.origin, 'Unexpected MCP request origin');
        return fetch(input, { ...init, redirect: 'error' });
      },
      reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 },
    });
    client = new Client({ name: 'multizen-i18n-readonly-probe', version: '1.0.0' }, { capabilities: {} });
    // SDK background GET/SSE errors are not proof of RPC failure (the app's
    // stateless transport intentionally rejects GET). Never log raw SDK errors.
    client.onerror = () => {};
    stage = 'connect authenticated MCP';
    await client.connect(transport, REQUEST_OPTIONS);
    report = {
      transport: 'Streamable HTTP on isolated loopback', authenticated: true,
      languages: [], toolNames: [], toolCount: 0, unchanged: false,
      readOnlyCalls: ['list_profiles', 'list_fingerprint_options'],
      profileMutations: 0, clientClosed: false, originalLanguageRestored: false,
    };
    let baseline;
    for (const language of LANGUAGES) {
      stage = `${language}: switch UI language`;
      changedLanguage = true;
      await changeLanguage(language);
      const current = await page.evaluate(() => window.multizen.language.get());
      requireCheck(current.preference === language && current.resolvedLanguage === language, 'UI language did not settle');
      stage = `${language}: tools/list`;
      const tools = await readTools(client);
      const names = tools.map(tool => tool.name);
      requireCheck(names.includes('list_profiles') && names.includes('list_fingerprint_options'), 'Read-only probe tools unavailable');
      const record = { language, toolsSha256: digest(tools) };
      for (const tool of report.readOnlyCalls) {
        stage = `${language}: ${tool}`;
        const result = await client.callTool({ name: tool, arguments: {} }, undefined, REQUEST_OPTIONS);
        requireCheck(!result.isError, 'Read-only tool failed');
        record[`${tool}Sha256`] = digest(result);
      }
      stage = `${language}: unknown method`;
      record.invalidMethodCode = await invalidMethodCode(client);
      const contract = { ...record };
      delete contract.language;
      if (!baseline) {
        baseline = contract;
        report.toolNames = names;
        report.toolCount = names.length;
      } else {
        stage = `${language}: compare original MCP contracts`;
        requireCheck(digest(contract) === digest(baseline), 'MCP contract changed with UI language');
      }
      report.languages.push(record);
    }
    report.unchanged = true;
  } catch (error) {
    // Do not expose transport errors, request headers, token or result payloads
    // through the parent script's console/error report.
    failure = new Error(`MCP language probe failed at ${stage}${typeof error?.code === 'number' ? ` (code ${error.code})` : ''}`);
  } finally {
    if (client) {
      try { await client.close(); if (report) report.clientClosed = true; }
      catch { failure ??= new Error('MCP language probe client cleanup failed'); }
    }
    if (changedLanguage && originalPreference) {
      try {
        await changeLanguage(originalPreference);
        const restored = await page.evaluate(() => window.multizen.language.get());
        requireCheck(restored.preference === originalPreference, 'Original language not restored');
        if (report) report.originalLanguageRestored = true;
      } catch { failure ??= new Error('MCP language probe could not restore original language'); }
    }
  }
  if (failure) throw failure;
  return report;
}
