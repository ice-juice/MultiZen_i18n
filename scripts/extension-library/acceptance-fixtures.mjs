/** Portable, account-free fixtures for extension acceptance. */
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile, rename, rm, lstat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const SIGNED_XPI_VERSION = "1.77.4";
export const SIGNED_XPI_URL =
  "https://github.com/gorhill/uBlock/releases/download/1.77.4/uBlock0_1.77.4.firefox.signed.xpi";
export const SIGNED_XPI_SHA256 = "5ffd52b863d5a02a639423e90252f7a7f8866c5599e360970f4d1f69dfc4b74a";
export const SIGNED_OLDER_XPI_VERSION = "1.77.2";
export const SIGNED_OLDER_XPI_URL =
  "https://github.com/gorhill/uBlock/releases/download/1.77.2/uBlock0_1.77.2.firefox.signed.xpi";
// Pinned from the official HTTPS release asset; Firefox separately verifies its signature.
export const SIGNED_OLDER_XPI_SHA256 =
  "c9186bcbb5ef542465187ce52aa7d76b5315e8a020c360e3e701f678ad47d776";
export const SIGNED_MV3_VERSION = "2026.1210.1510";
export const SIGNED_MV3_URL =
  "https://github.com/uBlockOrigin/uBOL-home/releases/download/2026.1210.1510/uBOLite_2026.1210.1510.firefox.signed.xpi";
export const SIGNED_MV3_SHA256 = "e57b8d6e6d939ab7dc4645a17721e23172c24e248dc0e4681767f4bff10c98db";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const maximumBytes = 32 * 1024 * 1024;
const digest = (value) => createHash("sha256").update(value).digest("hex");

async function verifiedFile(path, expected = SIGNED_XPI_SHA256, version = SIGNED_XPI_VERSION) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size > maximumBytes)
    throw new Error(`Signed fixture is not a bounded regular file: ${path}`);
  const bytes = await readFile(path);
  if (digest(bytes) !== expected)
    throw new Error(
      `Signed fixture checksum mismatch; expected pinned version ${version}: ${path}`,
    );
  return bytes;
}

async function signedFixture({
  version = SIGNED_XPI_VERSION,
  url = SIGNED_XPI_URL,
  sha256 = SIGNED_XPI_SHA256,
  overrideKey = "MULTIZEN_EXTENSION_SIGNED_XPI",
  name = "ublock",
} = {}) {
  const verify = (path) => verifiedFile(path, sha256, version);
  const override = process.env[overrideKey];
  if (override)
    return { bytes: await verify(resolve(override)), source: "explicit-local-override" };
  const directory = join(root, ".cache", "extension-library-fixtures");
  await mkdir(directory, { recursive: true });
  const cache = join(directory, `${name}-${version}-${sha256}.xpi`);
  try {
    return { bytes: await verify(cache), source: "verified-local-cache" };
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  let response;
  try {
    response = await fetch(url, {
      signal: AbortSignal.timeout(60_000),
      headers: { "user-agent": "MultiZen-extension-acceptance" },
    });
  } catch (error) {
    throw new Error(
      `Could not download the pinned signed fixture. Set ${overrideKey} to a file with SHA-256 ${sha256}.`,
      { cause: error },
    );
  }
  if (!response.ok)
    throw new Error(
      `Pinned signed fixture download failed: HTTP ${response.status}; no alternative version is used.`,
    );
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > maximumBytes) {
    await response.body?.cancel();
    throw new Error("Pinned fixture exceeds size limit");
  }
  const pieces = [];
  let count = 0;
  if (!response.body) throw new Error("Pinned fixture download returned no body");
  const reader = response.body.getReader();
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      count += part.value.length;
      if (count > maximumBytes) throw new Error("Pinned fixture exceeds size limit");
      pieces.push(part.value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  }
  const bytes = Buffer.concat(pieces);
  if (digest(bytes) !== sha256)
    throw new Error(
      `Pinned signed fixture checksum mismatch. Expected ${sha256}; no package was published.`,
    );
  const temporary = join(directory, `.fixture-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, bytes, { flag: "wx" });
    await rename(temporary, cache);
  } catch (error) {
    // Concurrent acceptance workers may publish the identical pin.
    try {
      await verify(cache);
    } catch {
      throw error;
    }
  } finally {
    await rm(temporary, { force: true });
  }
  return { bytes, source: url };
}

/** Returns a local MV3 directory and, unless signed=false, a byte-verified XPI.
 * outputDir should be a new task-owned directory. No browser/user data is read. */
export async function prepareAcceptanceFixtures(
  outputDir,
  { signed = true, mv3 = false, older = false } = {},
) {
  const output = resolve(outputDir),
    chromiumDirectory = join(output, "chromium-probe");
  await mkdir(chromiumDirectory, { recursive: true });
  const key = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "der" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  }).publicKey.toString("base64");
  const manifest = {
    manifest_version: 3,
    name: "MultiZen acceptance probe",
    version: "1.0.0",
    key,
    permissions: ["storage", "management"],
    background: { service_worker: "background.js" },
    content_scripts: [
      {
        matches: ["http://127.0.0.1/*", "http://localhost/*"],
        js: ["content.js"],
        run_at: "document_idle",
      },
    ],
    options_ui: { page: "options.html", open_in_tab: true },
  };
  const background = `const api = typeof browser === 'undefined' ? chrome : browser;
async function storedToken(value, write) {
 return new Promise((resolve, reject) => {
  const request = indexedDB.open('multizen-acceptance', 1);
  request.onupgradeneeded = () => request.result.createObjectStore('values');
  request.onerror = () => reject(String(request.error));
  request.onsuccess = () => { const database = request.result, transaction = database.transaction('values', write ? 'readwrite' : 'readonly'); const store = transaction.objectStore('values'); const operation = write ? store.put(value, 'token') : store.get('token'); let result = null;
   operation.onsuccess = () => { result = operation.result ?? null; }; transaction.oncomplete = () => { database.close(); resolve(write ? value : result); }; transaction.onerror = () => { database.close(); reject(String(transaction.error)); };
  };
 });
}
api.runtime.onMessage.addListener((message, sender, reply) => {
 (async () => { if (message.op === 'all') return api.management.getAll();
  if (message.op === 'set') { await api.storage.local.set({token: message.token}); await storedToken(message.token, true); }
  return {id: api.runtime.id, runtimeId: api.runtime.id, version: api.runtime.getManifest().version, token: (await api.storage.local.get('token')).token ?? null, indexedDB: await storedToken(null, false)};
 })().then(reply, error => reply({error: String(error)})); return true;
});\n`;
  const content = `(async () => { const api = typeof browser === 'undefined' ? chrome : browser; const query = new URL(location.href).searchParams;
 const result = await api.runtime.sendMessage(query.has('set') ? {op:'set', token:query.get('set')} : {op:'read'});
 const marker = document.createElement('pre'); marker.id = 'extension-p0-' + api.runtime.id; marker.className = 'extension-p0'; marker.textContent = JSON.stringify(result); document.body.append(marker);
})();\n`;
  await Promise.all([
    writeFile(join(chromiumDirectory, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n"),
    writeFile(join(chromiumDirectory, "background.js"), background),
    writeFile(join(chromiumDirectory, "content.js"), content),
    writeFile(
      join(chromiumDirectory, "options.html"),
      '<!doctype html><title>MultiZen acceptance probe</title><body><pre id="result"></pre><script src="options.js"></script></body>',
    ),
    writeFile(
      join(chromiumDirectory, "options.js"),
      'document.getElementById("result").textContent = "ready";\n',
    ),
  ]);
  let xpiPath;
  if (signed) {
    const verified = await signedFixture();
    xpiPath = join(output, "ublock-signed.xpi");
    await writeFile(xpiPath, verified.bytes);
    await writeFile(
      join(output, "signed-fixture.json"),
      JSON.stringify(
        {
          version: SIGNED_XPI_VERSION,
          url: SIGNED_XPI_URL,
          source: verified.source,
          sha256: SIGNED_XPI_SHA256,
          bytes: verified.bytes.length,
        },
        null,
        2,
      ) + "\n",
    );
  }
  let mv3XpiPath;
  if (mv3) {
    const verified = await signedFixture({
      version: SIGNED_MV3_VERSION,
      url: SIGNED_MV3_URL,
      sha256: SIGNED_MV3_SHA256,
      overrideKey: "MULTIZEN_EXTENSION_SIGNED_MV3_XPI",
      name: "ubolite",
    });
    mv3XpiPath = join(output, "ubolite-signed-mv3.xpi");
    await writeFile(mv3XpiPath, verified.bytes);
    await writeFile(
      join(output, "signed-mv3-fixture.json"),
      JSON.stringify(
        {
          version: SIGNED_MV3_VERSION,
          url: SIGNED_MV3_URL,
          source: verified.source,
          sha256: SIGNED_MV3_SHA256,
          bytes: verified.bytes.length,
        },
        null,
        2,
      ) + "\n",
    );
  }
  let olderXpiPath;
  if (older) {
    const verified = await signedFixture({
      version: SIGNED_OLDER_XPI_VERSION,
      url: SIGNED_OLDER_XPI_URL,
      sha256: SIGNED_OLDER_XPI_SHA256,
      overrideKey: "MULTIZEN_EXTENSION_SIGNED_OLDER_XPI",
    });
    olderXpiPath = join(output, "ublock-signed-older.xpi");
    await writeFile(olderXpiPath, verified.bytes);
    await writeFile(
      join(output, "signed-older-fixture.json"),
      JSON.stringify(
        {
          version: SIGNED_OLDER_XPI_VERSION,
          url: SIGNED_OLDER_XPI_URL,
          source: verified.source,
          sha256: SIGNED_OLDER_XPI_SHA256,
          bytes: verified.bytes.length,
        },
        null,
        2,
      ) + "\n",
    );
  }
  return { chromiumDirectory, xpiPath, mv3XpiPath, olderXpiPath };
}
