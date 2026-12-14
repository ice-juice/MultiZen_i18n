import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile, readdir } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { EngineFingerprintSnapshot, FingerprintConfig, FingerprintJsonValue, Profile } from "@multizen/types";
import type { LaunchOptions } from "camoufox-js";
import { fingerprintSource } from "@multizen/profile-manager";
import { camoufoxConfigForProfile, camoufoxNoiseSeed, camoufoxOsForDevice } from "./firefoxFingerprint";

export const CAMOUFOX_IDENTITY_ADAPTER_VERSION = "camoufox-snapshot-v1";
type NativeConfig = Record<string, FingerprintJsonValue>;
type Prefs = Record<string, string | number | boolean>;
type PreparedOptions = { executablePath: string; env: Record<string, string>; firefoxUserPrefs: Prefs; args: string[]; headless: boolean; viewport: null; };
interface KernelIdentity { executablePath: string; resourceRoot: string; identity: string; version: string; properties: Record<string, string>; }

function fail(code: string): never { throw Object.assign(new Error(code), { code, errorCode: code }); }
const digestCache = new Map<string, { signature: string; digest: string }>();
async function fileDigest(path: string): Promise<string> {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink()) fail("FINGERPRINT_KERNEL_UNVERIFIED");
  const signature = `${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
  const cached = digestCache.get(path);
  if (cached?.signature === signature) return cached.digest;
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  const digest = hash.digest("hex");
  digestCache.set(path, { signature, digest });
  return digest;
}

/** Bind native identity to implementation and fonts, never an installation path.
 * Search-only omni.ja candidates retain the same native fingerprint resources. */
export async function describeCamoufoxIdentityKernel(executablePath: string): Promise<KernelIdentity> {
  try {
    const executableRoot = dirname(executablePath);
    const resourceRoot = basename(executableRoot) === "MacOS" ? resolve(executableRoot, "../Resources") : executableRoot;
    const propertiesText = await readFile(join(resourceRoot, "properties.json"), "utf8");
    const propertyList = JSON.parse(propertiesText) as Array<{ property: string; type: string }>;
    const properties = Object.fromEntries(propertyList.map(p => [p.property, p.type]));
    const application = await readFile(join(resourceRoot, "application.ini"), "utf8");
    const version = /^Version=(\d+\.\d+[^\r\n]*)$/m.exec(application)?.[1];
    if (!version) fail("FINGERPRINT_KERNEL_UNVERIFIED");
    const nativeLibrary = process.platform === "win32" ? join(executableRoot, "xul.dll")
      : process.platform === "darwin" ? resolve(executableRoot, "../Frameworks/XUL") : join(executableRoot, "libxul.so");
    const digest = createHash("sha256").update(`${process.platform}/${process.arch}\0${version}\0${propertiesText}`);
    digest.update(await fileDigest(executablePath)).update(await fileDigest(nativeLibrary));
    const fontsDirectory = join(resourceRoot, "fonts");
    const fonts = (await readdir(fontsDirectory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, "en"));
    for (const font of fonts) {
      if (!font.isFile() || font.isSymbolicLink()) fail("FINGERPRINT_KERNEL_UNVERIFIED");
      digest.update(font.name).update(await fileDigest(join(fontsDirectory, font.name)));
    }
    return { executablePath, resourceRoot, identity: digest.digest("hex"), version, properties };
  } catch (error) {
    if ((error as { errorCode?: string }).errorCode) throw error;
    fail("FINGERPRINT_KERNEL_UNVERIFIED");
  }
}

export function decodeCamoufoxConfig(env: Record<string, unknown> | undefined): NativeConfig {
  try {
    const entries = Object.entries(env ?? {}).filter(([key]) => /^CAMOU_CONFIG_\d+$/.test(key)).sort(([a], [b]) => Number(a.slice(13)) - Number(b.slice(13)));
    if (!entries.length || entries.some(([key, value], index) => key !== `CAMOU_CONFIG_${index + 1}` || typeof value !== "string")) throw new Error();
    const config = JSON.parse(entries.map(([, value]) => value).join(""));
    if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error();
    return config as NativeConfig;
  } catch { fail("FINGERPRINT_SNAPSHOT_INVALID"); }
}

export function encodeCamoufoxConfig(config: NativeConfig, env: Record<string, unknown> = {}): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) if (!/^CAMOU_CONFIG_\d+$/.test(key) && typeof value === "string") result[key] = value;
  const text = JSON.stringify(config);
  for (let i = 0; i < text.length; i += 2047) result[`CAMOU_CONFIG_${i / 2047 + 1}`] = text.slice(i, i + 2047);
  return result;
}

const TRANSIENT_CONFIG = /^(?:addons$|geolocation:|webrtc:|proxy|window\.(?:innerWidth|innerHeight|outerWidth|outerHeight|screenX|screenY|history\.length|devicePixelRatio)$|screen\.(?:pageXOffset|pageYOffset)$)/;

/** Real window geometry can resize; the screen hardware is the stable persona.
 * Remove the sampled window dimensions instead of freezing a stale viewport. */
export function applyCamoufoxPersonaGroups(config: NativeConfig, fp: FingerprintConfig): NativeConfig {
  const next = structuredClone(config);
  for (const key of Object.keys(next)) if (TRANSIENT_CONFIG.test(key)) delete next[key];
  const avail = fp.availScreen ?? { width: fp.screen.width, height: fp.screen.height - (fp.platform === "Win32" ? 40 : fp.platform === "MacIntel" ? 80 : 30) };
  if (![fp.screen.width, fp.screen.height, avail.width, avail.height, fp.hardwareConcurrency].every(n => Number.isInteger(n) && n > 0)
    || avail.width > fp.screen.width || avail.height > fp.screen.height || !(fp.dpr >= 1 && fp.dpr <= 4)) fail("FINGERPRINT_SCREEN_INVALID");
  Object.assign(next, {
    "screen.width": fp.screen.width, "screen.height": fp.screen.height,
    "screen.availWidth": avail.width, "screen.availHeight": avail.height,
    "screen.availLeft": 0, "screen.availTop": 0,
    "navigator.hardwareConcurrency": fp.hardwareConcurrency,
    "navigator.language": fp.locale, "navigator.languages": [...fp.languages],
    "headers.Accept-Language": fp.acceptLanguage,
    "locale:all": fp.languages.join(","),
    timezone: fp.timezone,
  });
  const locale = new Intl.Locale(fp.locale);
  next["locale:language"] = locale.language;
  if (locale.region) next["locale:region"] = locale.region;
  else delete next["locale:region"];
  if (locale.script) next["locale:script"] = locale.script;
  else delete next["locale:script"];
  return next;
}

function validateNativeConfig(config: NativeConfig, properties: Record<string, string>): void {
  for (const key of ["navigator.userAgent", "navigator.platform", "webGl:vendor", "webGl:renderer", "webGl:parameters", "webGl:shaderPrecisionFormats", "webGl:contextAttributes", "webGl:supportedExtensions"]) {
    if (!(key in config)) fail("FINGERPRINT_SNAPSHOT_INVALID");
  }
  for (const key of ["canvas:seed", "audio:seed", "fonts:spacing_seed"]) {
    if (!Number.isInteger(config[key]) || Number(config[key]) < 1 || Number(config[key]) > 0xffffffff) fail("FINGERPRINT_SNAPSHOT_INVALID");
  }
  for (const [key, value] of Object.entries(config)) {
    const type = properties[key];
    const valid = type === "str" ? typeof value === "string" : type === "bool" ? typeof value === "boolean"
      : type === "int" ? Number.isInteger(value) : type === "uint" ? Number.isInteger(value) && Number(value) >= 0
      : type === "double" ? typeof value === "number" && Number.isFinite(value)
      : type === "array" ? Array.isArray(value) : type === "dict" ? value !== null && typeof value === "object" && !Array.isArray(value) : false;
    if (!valid || TRANSIENT_CONFIG.test(key)) fail("FINGERPRINT_SNAPSHOT_INVALID");
  }
}

function gpuFamily(value: string): string {
  if (/nvidia|geforce|quadro/i.test(value)) return "nvidia";
  if (/amd|radeon|ati/i.test(value)) return "amd";
  if (/apple|\bM[1234](?:\s|$)/i.test(value)) return "apple";
  if (/intel|iris/i.test(value)) return "intel";
  return "unknown";
}

async function selectGpu(fp: FingerprintConfig): Promise<[string, string]> {
  const { getPossiblePairs } = await import("camoufox-js/dist/webgl/sample.js");
  const os = camoufoxOsForDevice(fp.device);
  const pairs = (await getPossiblePairs())[os === "windows" ? "win" : os === "macos" ? "mac" : "lin"] ?? [];
  const family = gpuFamily(`${fp.webgl.vendor} ${fp.webgl.renderer}`);
  const matching = pairs.filter(p => gpuFamily(`${p.vendor} ${p.renderer}`) === family)
    .sort((a, b) => `${a.vendor}\0${a.renderer}`.localeCompare(`${b.vendor}\0${b.renderer}`, "en"));
  if (!matching.length || family === "unknown") fail("FINGERPRINT_GPU_UNSUPPORTED");
  const model = /(?:RTX|GTX|RX)\s*\d{3,4}(?:\s*Ti)?|Iris(?:\(R\))?\s*(?:Xe|Plus)|UHD(?:\s+Graphics)?\s*\d+|Apple\s+M\d(?:\s+(?:Pro|Max|Ultra))?/i.exec(fp.webgl.renderer)?.[0];
  const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const exact = model ? matching.filter(p => normalize(p.renderer).includes(normalize(model))) : [];
  const candidates = exact.length ? exact : matching;
  const selected = candidates[camoufoxNoiseSeed(fp.seed!, "gpu") % candidates.length]!;
  return [selected.vendor, selected.renderer];
}

function sourceFingerprint(fp: FingerprintConfig): Omit<FingerprintConfig, "identity"> {
  return fingerprintSource(fp);
}

export interface PreparedCamoufoxIdentity { options: PreparedOptions; snapshot: EngineFingerprintSnapshot; needsSave: boolean; firstLegacyStabilization: boolean; }

/** Generate once, persist through revision CAS, then launch. A compatible saved
 * snapshot never invokes BrowserForge or another random sample. */
export async function prepareCamoufoxIdentityLaunch(profile: Profile, input: Record<string, unknown>): Promise<PreparedCamoufoxIdentity> {
  const fp = profile.fingerprint, identity = fp.identity;
  if (!identity || !fp.seed) fail("FINGERPRINT_IDENTITY_REQUIRED");
  // The verified Windows adapter uses real Gecko DPR 1. Changing layout scale
  // to 2 on this native build failed SWGL startup; do not claim that profile.
  if (process.platform === "win32" && fp.dpr !== 1) fail("FINGERPRINT_DPR_UNSUPPORTED");
  let executablePath: string;
  if (typeof input.executable_path === "string") executablePath = input.executable_path;
  else {
    const { camoufoxPath, launchPath } = await import("camoufox-js/dist/pkgman.js");
    camoufoxPath(false);
    executablePath = launchPath();
  }
  const kernel = await describeCamoufoxIdentityKernel(executablePath);
  for (const name of ["canvas:seed", "audio:seed", "fonts:spacing_seed"]) {
    if (kernel.properties[name] !== "uint") fail("FINGERPRINT_KERNEL_UNVERIFIED");
  }
  const previous = identity.snapshots?.camoufox;
  let config: NativeConfig, prefs: Prefs;
  if (previous) {
    if (previous.adapterVersion !== CAMOUFOX_IDENTITY_ADAPTER_VERSION || previous.kernelIdentity !== kernel.identity || previous.engineVersion !== kernel.version) fail("FINGERPRINT_KERNEL_CHANGED");
    if (previous.sourceFingerprint.seed !== fp.seed || previous.sourceFingerprint.device !== fp.device) fail("FINGERPRINT_SNAPSHOT_INVALID");
    config = structuredClone(previous.config);
    prefs = { ...previous.firefoxUserPrefs };
  } else {
    const { launchOptions } = await import("camoufox-js");
    // BrowserForge's finite dataset cannot satisfy every valid logical screen
    // (including 1280x720). The entire display group is applied below, while
    // native window geometry is left real; never mix sampled available/window
    // dimensions with the requested screen's width and height.
    const { screen: _screen, ...firstIdentityInput } = camoufoxConfigForProfile(profile);
    const { screen: _callerScreen, ...firstLaunchInput } = input;
    const generated = await launchOptions({
      ...firstLaunchInput, ...firstIdentityInput,
      ff_version: Number.parseInt(kernel.version, 10),
      webgl_config: await selectGpu(fp), exclude_addons: ["UBO"], env: {},
      headless: input.headless === true,
    } as LaunchOptions & { headless: boolean });
    config = decodeCamoufoxConfig(generated.env);
    prefs = Object.fromEntries(Object.entries(generated.firefoxUserPrefs ?? {}).filter(([key]) => key.startsWith("webgl."))) as Prefs;
  }
  config = applyCamoufoxPersonaGroups(config, fp);
  validateNativeConfig(config, kernel.properties);
  for (const [key, value] of Object.entries(prefs)) {
    if (key === "layout.css.devPixelsPerPx") continue;
    if (!["webgl.enable-webgl2", "webgl.force-enabled"].includes(key) || typeof value !== "boolean") fail("FINGERPRINT_SNAPSHOT_INVALID");
  }
  prefs["layout.css.devPixelsPerPx"] = String(fp.dpr);
  const snapshot: EngineFingerprintSnapshot = {
    schemaVersion: 1, identityRevision: identity.revision,
    adapterVersion: CAMOUFOX_IDENTITY_ADAPTER_VERSION,
    kernelIdentity: kernel.identity, engineVersion: kernel.version,
    config, firefoxUserPrefs: prefs, sourceFingerprint: sourceFingerprint(fp),
  };
  const env = encodeCamoufoxConfig(config, input.env as Record<string, unknown> | undefined);
  if (process.platform === "linux") env.FONTCONFIG_PATH = join(kernel.resourceRoot, "fontconfig", camoufoxOsForDevice(fp.device) === "windows" ? "win" : camoufoxOsForDevice(fp.device) === "macos" ? "mac" : "lin");
  return {
    options: { executablePath, env, firefoxUserPrefs: { ...prefs },
      // Native startup dimensions keep the first real window inside the saved
      // display. viewport remains null and readback still rejects contradictions.
      args: ["--width", String(fp.availScreen?.width ?? fp.screen.width), "--height", String(fp.availScreen?.height ?? fp.screen.height)], headless: input.headless === true, viewport: null },
    snapshot, needsSave: !previous || previous.identityRevision !== identity.revision,
    firstLegacyStabilization: identity.origin === "legacy" && !previous,
  };
}

/** Blank-page readback happens before user content, including a worker check. */
export async function verifyCamoufoxIdentity(page: { evaluate(expression: string): Promise<unknown> }, snapshot: EngineFingerprintSnapshot, options: { checkWindowGeometry?: boolean } = {}): Promise<void> {
  try {
  const observed = await page.evaluate(`(async () => {
    const read = () => ({ ua: navigator.userAgent, platform: navigator.platform, cores: navigator.hardwareConcurrency, language: navigator.language, languages: [...navigator.languages], timezone: Intl.DateTimeFormat().resolvedOptions().timeZone });
    const main = read();
    const worker = await new Promise((resolve, reject) => {
      const url = URL.createObjectURL(new Blob(['postMessage((' + read.toString() + ')())'], { type: 'text/javascript' }));
      const w = new Worker(url); const timer = setTimeout(() => { w.terminate(); URL.revokeObjectURL(url); reject(new Error('worker timeout')); }, 3000);
      w.onmessage = e => { clearTimeout(timer); w.terminate(); URL.revokeObjectURL(url); resolve(e.data); };
      w.onerror = () => { clearTimeout(timer); w.terminate(); URL.revokeObjectURL(url); reject(new Error('worker failed')); };
    });
    const canvas = document.createElement('canvas'); const gl = canvas.getContext('webgl'); const ext = gl && gl.getExtension('WEBGL_debug_renderer_info');
    return { main, worker, screen: [screen.width, screen.height, screen.availWidth, screen.availHeight], dpr: devicePixelRatio, geometry: [innerWidth, innerHeight, outerWidth, outerHeight],
      gpu: ext ? [gl.getParameter(ext.UNMASKED_VENDOR_WEBGL), gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)] : null };
  })()` ) as { main: Record<string, unknown>; worker: Record<string, unknown>; screen: number[]; dpr: number; geometry: number[]; gpu: unknown[] | null };
  const config = snapshot.config;
  const expected = { ua: config["navigator.userAgent"], platform: config["navigator.platform"], cores: config["navigator.hardwareConcurrency"], language: config["navigator.language"], languages: config["navigator.languages"], timezone: config.timezone };
  for (const context of [observed.main, observed.worker]) {
    for (const [key, value] of Object.entries(expected)) if (JSON.stringify(context?.[key]) !== JSON.stringify(value)) fail("FINGERPRINT_APPLY_FAILED");
  }
  const expectedScreen = [config["screen.width"], config["screen.height"], config["screen.availWidth"], config["screen.availHeight"]];
  if (JSON.stringify(observed.screen) !== JSON.stringify(expectedScreen) || observed.dpr !== snapshot.sourceFingerprint.dpr) fail("FINGERPRINT_APPLY_FAILED");
  if (!observed.gpu || observed.gpu[0] !== config["webGl:vendor"] || observed.gpu[1] !== config["webGl:renderer"]) fail("FINGERPRINT_APPLY_FAILED");
  if (options.checkWindowGeometry !== false) {
    let geometry = observed.geometry;
    const exceeds = (size: number[]) => !Array.isArray(size) || size.length !== 4 || size.some(n => !Number.isFinite(n) || n <= 0)
      || size[0]! > Number(config["screen.width"]) || size[1]! > Number(config["screen.height"])
      || size[0]! > size[2]! || size[1]! > size[3]!;
    if (exceeds(geometry)) {
      // A normal single-window blank page can request a real resize. If the
      // native window manager refuses, do not expose a contradictory viewport.
      geometry = await page.evaluate(`(async () => { window.resizeTo(${Number(config["screen.availWidth"])}, ${Number(config["screen.availHeight"])}); await new Promise(resolve => setTimeout(resolve, 100)); return [innerWidth, innerHeight, outerWidth, outerHeight]; })()`) as number[];
      if (exceeds(geometry)) fail("FINGERPRINT_WINDOW_UNSUPPORTED");
    }
  }
  } catch (error) {
    if (["FINGERPRINT_APPLY_FAILED", "FINGERPRINT_WINDOW_UNSUPPORTED"].includes((error as { errorCode?: string }).errorCode ?? "")) throw error;
    fail("FINGERPRINT_APPLY_FAILED");
  }
}
