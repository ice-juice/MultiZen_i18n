import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { isIP } from "node:net";
import CDP from "chrome-remote-interface";
import type { FingerprintConfig } from "@multizen/types";
import type { ProxyGeoResult } from "./proxyGeo";

const execFileAsync = promisify(execFile);
export interface ChromiumVersion { major: number; full: string }
export function fingerprintStartupError(code: string): Error & { code: string; errorCode: string } {
  return Object.assign(new Error(code), { code, errorCode: code });
}

/** The fifth CloakBrowser release component is a patch revision, not Chrome's UA version. */
export function parseChromiumVersion(value: unknown, release = false): ChromiumVersion | undefined {
  if (typeof value !== "string") return undefined;
  const match = (release ? /^(\d+\.\d+\.\d+\.\d+)(?:\.\d+)?$/ : /^(\d+\.\d+\.\d+\.\d+)$/).exec(value.trim());
  return match ? { major: Number(match[1]!.split(".")[0]), full: match[1]! } : undefined;
}

/** Read executable metadata; never launch --version against the user's default profile. */
export async function readChromiumIdentityVersion(binary: string, installedVersion: string | null): Promise<ChromiumVersion> {
  const installed = parseChromiumVersion(installedVersion, true);
  if (process.platform === "darwin") {
    let actual: ChromiumVersion | undefined;
    try {
      const result = await execFileAsync("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleShortVersionString", join(dirname(dirname(binary)), "Info.plist")], { timeout: 10000 });
      actual = parseChromiumVersion(result.stdout.trim());
    } catch { /* Unknown bundle metadata is never replaced with a guessed version. */ }
    if (!actual) throw fingerprintStartupError("FINGERPRINT_ENGINE_VERSION_UNKNOWN");
    if (installed && actual.full !== installed.full) throw fingerprintStartupError("FINGERPRINT_ENGINE_VERSION_MISMATCH");
    return actual;
  }
  if (process.platform !== "win32") {
    if (!installed) throw fingerprintStartupError("FINGERPRINT_ENGINE_VERSION_UNKNOWN");
    return installed;
  }
  let actual: ChromiumVersion | undefined;
  try {
    const result = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "[Console]::OutputEncoding=[Text.Encoding]::UTF8; (Get-Item -LiteralPath $env:MULTIZEN_IDENTITY_BINARY).VersionInfo.ProductVersion"], {
      env: { ...process.env, MULTIZEN_IDENTITY_BINARY: resolve(binary) }, windowsHide: true, timeout: 10000,
    });
    actual = parseChromiumVersion(result.stdout.trim());
  } catch { /* Unknown is an explicit startup failure below. */ }
  if (!actual) throw fingerprintStartupError("FINGERPRINT_ENGINE_VERSION_UNKNOWN");
  if (installed && actual.full !== installed.full) throw fingerprintStartupError("FINGERPRINT_ENGINE_VERSION_MISMATCH");
  return actual;
}

export function assertChromiumProtocolVersion(product: unknown, expected: ChromiumVersion): void {
  const actual = typeof product === "string" ? /^(?:HeadlessChrome|Chrome|Chromium)\/(\d+\.\d+\.\d+\.\d+)$/.exec(product)?.[1] : undefined;
  if (actual !== expected.full) throw fingerprintStartupError("FINGERPRINT_ENGINE_VERSION_MISMATCH");
}

export function chromiumFingerprintSeed(profileId: string, fingerprint: FingerprintConfig): string {
  const persisted = fingerprint.identity?.cloakbrowserSeed;
  if (persisted !== undefined) {
    if (!/^\d+$/.test(persisted) || Number(persisted) < 10000 || Number(persisted) > 99999)
      throw fingerprintStartupError("FINGERPRINT_IDENTITY_APPLY_FAILED");
    return persisted;
  }
  const hex = createHash("sha256").update(fingerprint.seed ?? profileId).digest("hex").slice(0, 8);
  return String(10000 + Number.parseInt(hex, 16) % 90000);
}

/** A resource alias such as de -> de-DE is equivalent; en-US -> en-PK is not. */
export function equivalentLocale(left: unknown, right: string): boolean {
  try { return typeof left === "string" && new Intl.Locale(left).maximize().baseName === new Intl.Locale(right).maximize().baseName; }
  catch { return false; }
}

export function resolveChromiumGeography(fingerprint: FingerprintConfig, hasProxy: boolean, geo?: ProxyGeoResult): {
  timezone: string; ip?: string; coordinates: { latitude: number; longitude: number } | null;
} {
  if (!hasProxy && fingerprint.timezonePolicy === "proxy") throw fingerprintStartupError("FINGERPRINT_GEO_REQUIRED");
  if (hasProxy && (!geo || !isIP(geo.ip) || !Number.isFinite(geo.latitude) || !Number.isFinite(geo.longitude)
    || Math.abs(geo.latitude!) > 90 || Math.abs(geo.longitude!) > 180)) throw fingerprintStartupError("FINGERPRINT_GEO_REQUIRED");
  const timezone = fingerprint.timezonePolicy === "proxy" ? geo!.timezone : fingerprint.timezone;
  try { if (!timezone) throw new Error(); new Intl.DateTimeFormat("en", { timeZone: timezone }).format(); }
  catch { throw fingerprintStartupError(fingerprint.timezonePolicy === "proxy" ? "FINGERPRINT_GEO_REQUIRED" : "FINGERPRINT_IDENTITY_APPLY_FAILED"); }
  return { timezone, ip: hasProxy ? geo!.ip : undefined, coordinates: hasProxy ? { latitude: geo!.latitude!, longitude: geo!.longitude! } : null };
}

export interface NativeLocaleObservation { realm: string; date: string; number: string; language: string }
export interface NativeLocaleEvidence { engineVersion: string; locale: string; observations: NativeLocaleObservation[]; initialUrls?: string[] }
const localeChecks = new Map<string, Promise<NativeLocaleEvidence>>();

/** Check the probe and the opened profile together so they cannot use different fallbacks. */
export function consistentChromiumLocale(
  locale: string,
  observations: readonly Partial<NativeLocaleObservation>[],
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!observations.length || !observations.every(value => equivalentLocale(value?.language, locale))) return false;
  if (observations.every(value => equivalentLocale(value.date, locale) && equivalentLocale(value.number, locale))) return true;

  // On Windows, e.g. fr-LU uses Chromium's shared "fr" formatting resource.
  // Only a bare language may omit the region. An explicit fr-FR is different,
  // as is a fallback to another writing system (zh-Hant -> zh-Hans).
  if (platform !== "win32") return false;
  const requested = new Intl.Locale(locale);
  const language = requested.language;
  if (!language || !requested.region || requested.maximize().script !== new Intl.Locale(language).maximize().script) return false;
  return observations.every(value =>
    value.language === locale && value.date === language && value.number === language,
  );
}

export function chromiumNativeLocaleEnvironment(locale: string, environment: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  if (platform !== "darwin") return environment;
  const native = new Intl.Locale(locale).baseName.replaceAll("-", "_") + ".UTF-8";
  return { ...environment, LANG: native, LC_ALL: native };
}

/** Enumerate the active Mac framework and all actual ICU / locale resources. */
export async function macChromiumIdentityFiles(binary: string): Promise<string[]> {
  const contents = dirname(dirname(resolve(binary)));
  const framework = join(contents, "Frameworks", "Chromium Framework.framework");
  const versions = await realpath(join(framework, "Versions"));
  let active: string;
  try { active = await realpath(join(versions, "Current")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const entries = (await readdir(versions, { withFileTypes: true })).filter(entry => entry.isDirectory() && /^\d+\.\d+\.\d+\.\d+$/.test(entry.name));
    if (entries.length !== 1) throw fingerprintStartupError("FINGERPRINT_KERNEL_UNVERIFIED");
    active = await realpath(join(versions, entries[0]!.name));
  }
  const child = relative(versions, active);
  if (!child || child.startsWith("..") || isAbsolute(child)) throw fingerprintStartupError("FINGERPRINT_KERNEL_UNVERIFIED");
  const resources = join(active, "Resources");
  const files = [resolve(binary), join(contents, "Info.plist"), join(active, "Chromium Framework")];
  async function visit(directory: string, depth: number): Promise<void> {
    if (depth > 4) throw fingerprintStartupError("FINGERPRINT_KERNEL_UNVERIFIED");
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await visit(path, depth + 1);
      else if (entry.isFile() && /\.(pak|dat|bin)$/.test(entry.name)) files.push(path);
    }
  }
  await visit(resources, 0);
  if (!files.includes(join(resources, "resources.pak")) || !files.includes(join(resources, "icudtl.dat"))
      || !files.some(path => path.endsWith(`${sep}locale.pak`))) throw fingerprintStartupError("FINGERPRINT_KERNEL_UNVERIFIED");
  return files.sort();
}

async function digest(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) hash.update(chunk);
  return hash.digest("hex");
}

/** Bind the capability result to executable, core code and relevant language resources. */
export async function chromiumIdentityKernelKey(binary: string, _locale?: string): Promise<string> {
  try {
    if (process.platform === "darwin") {
      const files = await macChromiumIdentityFiles(binary);
      const base = dirname(dirname(resolve(binary)));
      const key = createHash("sha256").update(`darwin:${process.arch}\n`);
      // Mac bundles contain hundreds of locale files; keep file descriptors bounded.
      for (const file of files) key.update(relative(base, file).split(sep).join("/") + ":" + await digest(file) + "\n");
      return key.digest("hex");
    }
    const directory = dirname(binary);
    const files = [binary, join(directory, "chrome.dll"), join(directory, "resources.pak")];
    // Include the entire locale resource set so a language edit changes identity
    // revision, not the apparent kernel identity.
    const locales = await readdir(join(directory, "locales"));
    for (const name of locales.filter(name => name.endsWith(".pak")).sort()) files.push(join(directory, "locales", name));
    return createHash("sha256").update((await Promise.all(files.map(digest))).join(":" )).digest("hex");
  } catch { throw fingerprintStartupError("FINGERPRINT_KERNEL_UNVERIFIED"); }
}

export async function verifyChromiumNativeLocale(binary: string, version: ChromiumVersion, locale: string, kernelIdentity?: string): Promise<NativeLocaleEvidence> {
  // Cocoa also consults user language preferences. A kernel-only cache cannot
  // establish that the current Mac session still has the same native locale.
  if (process.platform === "darwin") return probeChromiumNativeLocale(binary, version, locale);
  const key = `${kernelIdentity ?? await chromiumIdentityKernelKey(binary, locale)}:${locale}`;
  let result = localeChecks.get(key);
  if (!result) {
    result = probeChromiumNativeLocale(binary, version, locale);
    localeChecks.set(key, result);
    void result.catch(() => { if (localeChecks.get(key) === result) localeChecks.delete(key); });
  }
  return result;
}

function bounded<T>(work: Promise<T>, timeout: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([work, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(fingerprintStartupError("FINGERPRINT_IDENTITY_APPLY_FAILED")), timeout);
  })]).finally(() => clearTimeout(timer));
}

/** A timed-out CDP handshake may still finish later. Close that connection so
 * an abandoned probe never leaves a socket alive after its process is cleaned. */
export async function waitForChromiumProbeConnection<T extends { close(): Promise<void> }>(opening: Promise<T>, budgetMs: number): Promise<T> {
  let abandoned = false;
  const ready = opening.then(connection => {
    if (abandoned) void bounded(connection.close(), 2000).catch(() => {});
    return connection;
  });
  try { return await bounded(ready, budgetMs); }
  catch (error) { abandoned = true; throw error; }
}

export interface ChromiumNativePersona { date?: string; number?: string; language?: string; platform?: string; ua?: string; dpr?: number }

/** A restored tab can replace its execution context while startup is reading
 * identity. A fresh isolated world exposes native values without page scripts
 * replacing navigator/Intl; retry only context replacement, never a mismatch. */
export async function readChromiumNativePersona(session: {
  cdpSend(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<unknown>;
}): Promise<ChromiumNativePersona> {
  const deadline = Date.now() + 5000;
  const send = (method: string, params?: Record<string, unknown>) => bounded(session.cdpSend(method, params), Math.max(1, deadline - Date.now()));
  for (;;) {
    try {
      const tree = await send("Page.getFrameTree") as { frameTree: { frame: { id: string } } };
      const world = await send("Page.createIsolatedWorld", { frameId: tree.frameTree.frame.id, worldName: "multizen-native-startup-check" }) as { executionContextId: number };
      const observed = await send("Runtime.evaluate", {
        expression: "({date:Intl.DateTimeFormat().resolvedOptions().locale,number:Intl.NumberFormat().resolvedOptions().locale,language:navigator.language,platform:navigator.platform,ua:navigator.userAgent,dpr:devicePixelRatio})",
        contextId: world.executionContextId, returnByValue: true,
      }) as { result?: { value?: ChromiumNativePersona }; exceptionDetails?: unknown };
      if (observed.exceptionDetails || !observed.result?.value) throw fingerprintStartupError("FINGERPRINT_IDENTITY_APPLY_FAILED");
      return observed.result.value;
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (Date.now() >= deadline || !/Cannot find (?:default execution )?context|Cannot find execution context|Execution context was destroyed|No frame for given id|Inspected target navigated or closed/i.test(message)) throw error;
      await new Promise(resolveDelay => setTimeout(resolveDelay, Math.min(50, Math.max(1, deadline - Date.now()))));
    }
  }
}

const observation = `(realm) => ({realm,date:Intl.DateTimeFormat().resolvedOptions().locale,number:Intl.NumberFormat().resolvedOptions().locale,language:navigator.language})`;

/** DevTools can listen before Chromium has created its initial page. Wait for
 * that page to commit about:blank, while rejecting any extra or external page. */
export async function waitForChromiumProbePage(client: {
  send(method: string): Promise<unknown>;
}, budgetMs = 10000): Promise<{ targetId: string; type: string; url?: string }> {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    const targets = await bounded(client.send("Target.getTargets"), Math.max(1, deadline - Date.now())) as {
      targetInfos: Array<{ targetId: string; type: string; url?: string }>;
    };
    if (!Array.isArray(targets.targetInfos)) throw fingerprintStartupError("FINGERPRINT_IDENTITY_APPLY_FAILED");
    const pages = targets.targetInfos.filter(target => target.type === "page");
    if (pages.length > 1 || pages.some(page => page.url && page.url !== "about:blank"))
      throw fingerprintStartupError("FINGERPRINT_IDENTITY_APPLY_FAILED");
    if (pages.length === 1 && pages[0]!.url === "about:blank") return pages[0]!;
    await new Promise(resolveDelay => setTimeout(resolveDelay, Math.min(50, Math.max(1, deadline - Date.now()))));
  }
  throw fingerprintStartupError("FINGERPRINT_IDENTITY_APPLY_FAILED");
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolveListen, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolveListen); });
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

/** Isolated local-only fixture. It runs before the real profile may restore a website. */
export async function probeChromiumNativeLocale(binary: string, version: ChromiumVersion, locale: string): Promise<NativeLocaleEvidence> {
  const directory = await mkdtemp(join(tmpdir(), "multizen-fingerprint-locale-"));
  let child: ChildProcess | undefined;
  let client: CDP.Client | undefined;
  const servers: Server[] = [];
  const probeStarted = Date.now();
  let probePhase = "prepare";
  try {
    let frameOrigin = "";
    const server = createServer((request, response) => {
      const path = request.url?.split("?")[0];
      response.setHeader("Cache-Control", "no-store");
      response.setHeader("Content-Type", path?.endsWith(".js") ? "application/javascript" : "text/html; charset=utf-8");
      if (path === "/dedicated.js") response.end(`postMessage((${observation})('dedicated-worker'))`);
      else if (path === "/shared.js") response.end(`onconnect=e=>e.ports[0].postMessage((${observation})('shared-worker'))`);
      else if (path === "/service.js") response.end(`addEventListener('install',()=>skipWaiting());addEventListener('activate',e=>e.waitUntil(clients.claim()));addEventListener('message',e=>e.ports[0].postMessage((${observation})('service-worker')));`);
      else if (path === "/frame") response.end(`<script>parent.postMessage((${observation})(location.search.includes('cross')?'cross-origin-iframe':'same-origin-iframe'),'*')</script>`);
      else response.end(`<!doctype html><script>
        const collect=${observation};const observations=[collect('page-first-script')];
        globalThis.identityProbe=new Promise((resolve,reject)=>{
          function accept(v){observations.push(v);if(new Set(observations.map(x=>x.realm)).size===6)resolve(observations)}
          addEventListener('message',e=>{if(e.data?.realm?.endsWith('iframe'))accept(e.data)});
          const worker=new Worker('/dedicated.js');worker.onmessage=e=>{accept(e.data);worker.terminate()};worker.onerror=reject;
          const shared=new SharedWorker('/shared.js');shared.port.onmessage=e=>{accept(e.data);shared.port.close()};shared.onerror=reject;
          navigator.serviceWorker.register('/service.js').then(()=>navigator.serviceWorker.ready).then(r=>{const channel=new MessageChannel();channel.port1.onmessage=e=>{accept(e.data);channel.port1.close()};r.active.postMessage('probe',[channel.port2])}).catch(reject);
        });
        </script><iframe src='/frame'></iframe><iframe src='${frameOrigin}/frame?cross'></iframe>`);
    });
    const cross = createServer((request, response) => { response.setHeader("Content-Type", "text/html"); response.end(`<script>parent.postMessage((${observation})('cross-origin-iframe'),'*')</script>`); });
    servers.push(server, cross);
    frameOrigin = await listen(cross);
    const origin = await listen(server);
    // No inherited proxy, extensions, accounts, session or external navigation.
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => ["path", "systemroot", "windir", "systemdrive", "userprofile", "appdata", "localappdata", "temp", "tmp", "programfiles", "pathext", "home", "user", "logname", "tmpdir"].includes(key.toLowerCase())));
    const env = chromiumNativeLocaleEnvironment(locale, inherited);
    probePhase = "endpoint";
    child = spawn(binary, [`--user-data-dir=${directory}`, "--headless=new", "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-component-update", "--disable-extensions", "--proxy-server=http://127.0.0.1:9", "--proxy-bypass-list=127.0.0.1", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "--fingerprint=47110", "--fingerprint-webrtc-ip=127.0.0.1", `--lang=${locale}`, `--accept-lang=${locale}`, ...(process.platform === "darwin" ? ["--use-mock-keychain"] : []), "about:blank"], { env, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    const processHandle = child;
    // An announced endpoint does not mean the protocol or renderer is ready.
    // Intel Mac cold starts can exceed a five-second handshake. Share one
    // finite startup budget across endpoint, connection, version and page;
    // never retry a language mismatch or restart the browser to obtain a pass.
    const startupDeadline = Date.now() + (process.platform === "darwin" ? 60000 : 30000);
    const startupRemaining = () => {
      const remaining = startupDeadline - Date.now();
      if (remaining <= 0) throw fingerprintStartupError("FINGERPRINT_IDENTITY_APPLY_FAILED");
      return remaining;
    };
    const endpoint = await bounded(new Promise<string>((resolveEndpoint, reject) => {
      let stderr = "";
      processHandle.stderr!.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-16384); const match = /DevTools listening on (ws:\/\/\S+)/.exec(stderr); if (match) resolveEndpoint(match[1]!); });
      processHandle.once("error", reject);
      processHandle.once("exit", (code, signal) => reject(Object.assign(fingerprintStartupError("FINGERPRINT_IDENTITY_APPLY_FAILED"), { nativeLaunch: { code, signal, stderr: stderr.slice(-4000) } })));
    }), startupRemaining());
    probePhase = "connect";
    const connectBudget = startupRemaining();
    client = await waitForChromiumProbeConnection(CDP({ target: endpoint }), connectBudget);
    probePhase = "version";
    const actual = await bounded(client.send("Browser.getVersion"), startupRemaining()) as { product?: string };
    assertChromiumProtocolVersion(actual.product, version);
    probePhase = "initial-page";
    const target = await waitForChromiumProbePage(client, startupRemaining());
    const initialUrls = [target.url!];
    probePhase = "attach";
    const attached = await bounded(client.send("Target.attachToTarget", { targetId: target.targetId, flatten: true }), startupRemaining()) as { sessionId: string };
    await bounded(client.send("Page.enable", undefined, attached.sessionId), startupRemaining());
    probePhase = "navigation";
    await bounded(client.send("Page.navigate", { url: origin }, attached.sessionId), 15000);
    probePhase = "realms";
    let values: NativeLocaleObservation[] | undefined;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const result = await bounded(client.send("Runtime.evaluate", { expression: "globalThis.identityProbe", awaitPromise: true, returnByValue: true }, attached.sessionId), 15000) as { result?: { value?: NativeLocaleObservation[] }; exceptionDetails?: unknown };
      if (result.exceptionDetails) throw fingerprintStartupError("FINGERPRINT_IDENTITY_APPLY_FAILED");
      if (result.result?.value) { values = result.result.value; break; }
      await new Promise(r => setTimeout(r, 50));
    }
    if (!Array.isArray(values) || values.length !== 6 || !consistentChromiumLocale(locale, values))
      throw Object.assign(fingerprintStartupError("FINGERPRINT_LOCALE_UNSUPPORTED"), { nativeLocaleObservations: values, initialUrls });
    return { engineVersion: version.full, locale, observations: values, initialUrls };
  } catch (error) {
    if (process.env.MULTIZEN_BROWSER_DIAGNOSTICS === "1") {
      const value = error as { errorCode?: unknown };
      console.error("[multizen-fingerprint] locale-probe-failure", JSON.stringify({
        phase: probePhase, elapsedMs: Date.now() - probeStarted,
        errorCode: typeof value?.errorCode === "string" && /^[A-Z][A-Z0-9_]{0,79}$/.test(value.errorCode) ? value.errorCode : undefined,
        exitCode: child?.exitCode, signal: child?.signalCode,
      }));
    }
    throw error;
  } finally {
    if (client) { await bounded(client.send("Browser.close"), 2000).catch(() => {}); await bounded(client.close(), 2000).catch(() => {}); }
    if (child?.pid && child.exitCode === null) {
      await bounded(new Promise<void>(done => { if (child!.exitCode !== null) done(); else child!.once("exit", () => done()); }), 3000).catch(async () => {
        if (process.platform === "win32") await execFileAsync("taskkill", ["/PID", String(child!.pid), "/T", "/F"], { windowsHide: true }).catch(() => {});
        else child!.kill("SIGKILL");
      });
    }
    for (const server of servers) { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); }
    // Remove only the absolute directory created by this invocation under tmpdir.
    const relativePath = relative(resolve(tmpdir()), resolve(directory));
    if (isAbsolute(directory) && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath) && relativePath.startsWith("multizen-fingerprint-locale-"))
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  }
}
