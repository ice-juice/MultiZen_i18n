/** Measured Camoufox 152.0.4-beta.30 kernels and font resources.
 *
 * Windows x64: measured on Windows 10/11 x64 (original acceptance).
 * macOS arm64: measured on macOS 26.7 (arm64, MAC-01/MAC-02) against the
 * 152.0.4-beta.30 `mac.arm64` release asset. The executable, XUL and resource
 * identities are specific to that native build, so they never share a manifest
 * with Windows.
 *
 * WebRTC uses only the kernel identity below; font files are verified only
 * when the requested policy actually uses the font preset. These files already
 * ship in the engine; the app neither installs system fonts nor redistributes
 * OS fonts. Arimo/Cousine/Tinos and Noto resources carry SIL OFL 1.1 metadata;
 * the eight bundled font files are byte-identical in both measured builds.
 */
export const BUNDLED_FONT_FAMILIES = [
  "Arimo", "Cousine", "Tinos", "Noto Sans SC", "Noto Sans TC", "Noto Sans JP", "Noto Sans KR", "Noto Sans Symbols2",
] as const;

/** Family names as recorded in each measured resource set. The bundled
 * NotoSansSymbols2 file's name table says "Noto Sans Symbols 2"; the historical
 * Windows request keeps its original spelling, while the macOS preset uses the
 * measured name. */
export const FONT_PRESET_FAMILIES: Readonly<Record<import("@multizen/types").FontPresetRevision, readonly string[]>> = {
  "camoufox-win-v1": BUNDLED_FONT_FAMILIES,
  "camoufox-mac-v1": ["Arimo", "Cousine", "Tinos", "Noto Sans SC", "Noto Sans TC", "Noto Sans JP", "Noto Sans KR", "Noto Sans Symbols 2"],
};

export function fontFamiliesForRevision(revision: import("@multizen/types").FontPresetRevision): readonly string[] {
  const families = FONT_PRESET_FAMILIES[revision];
  if (!families) throw new Error("Unknown font preset revision");
  return families;
}

const CAMOUFOX_FONT_FILES: Readonly<Record<string, string>> = {
  "fonts/Arimo-Regular.ttf": "f405056d25ddc3ad89a852db367f1dc075d8c7212fddcf7c488e212efeb8b176",
  "fonts/Arimo-Bold.ttf": "6982e33e0370c907e364816a943ee5ce19468293aa21b9cbcb4d58bc1c230971",
  "fonts/Arimo-Italic.ttf": "9fb05a040729cef085041deeb627e488fa7fa2f126f798f3832f3eee9c1ec4ae",
  "fonts/Arimo-BoldItalic.ttf": "200c028da787741c888efee8f0416e3052160b21bce165a7607eb504a759f9fa",
  "fonts/Cousine-Regular.ttf": "829e776e4929eb6467838b92c7b700085fac2073801e6b54b224661affb34688",
  "fonts/Cousine-Bold.ttf": "1f224341677c5ceaa717417d1cb94efbdb276801b3ab1ccea697eb3a8057b6ac",
  "fonts/Cousine-Italic.ttf": "64e8ed603232b28eceebe0d18838a5e62297605203b33720d775ed628cdc222b",
  "fonts/Cousine-BoldItalic.ttf": "82755a6d4b12067daabf89eb5bf48d52b9fea4073a59792d331651510a901728",
  "fonts/Tinos-Regular.ttf": "cf264a22292950ca1679b2ade07e9e6ecb26c649ab70975d0e113f979efa827a",
  "fonts/Tinos-Bold.ttf": "971d6af5fcb3a0c05535a92a635fb63a86ea5eb935639c9b864be33f3bfaba80",
  "fonts/Tinos-Italic.ttf": "0f949a3fa0e23cd0ca94a0c4784bd8f9efb99c20070b9f73b5fd592b49c092ad",
  "fonts/Tinos-BoldItalic.ttf": "0cd67b90617a03a69a815e758d0649d00f2be48a0cb570615e94e8e5a13aae2e",
  "fonts/NotoSansSC-Regular.otf": "faa6c9df652116dde789d351359f3d7e5d2285a2b2a1f04a2d7244df706d5ea9",
  "fonts/NotoSansTC-Regular.otf": "5bab0cb3c1cf89dde07c4a95a4054b195afbcfe784d69d75c340780712237537",
  "fonts/NotoSansJP-Regular.otf": "dff723ba59d57d136764a04b9b2d03205544f7cd785a711442d6d2d085ac5073",
  "fonts/NotoSansKR-Regular.otf": "69975a0ac8472717870aefeab0a4d52739308d90856b9955313b2ad5e0148d68",
  "fonts/NotoSansSymbols2-Regular.ttf": "715e7bc4706524aba773720dd24cfbf60a05fc83cd37ce426630b968300f1f45",
};

export interface CamoufoxKernelManifest {
  platform: string;
  arch: string;
  /** Basename expected at the verified executable path. */
  executable: string;
  /** Identity files relative to the directory holding the executable. */
  executableFiles: Readonly<Record<string, string>>;
  /** Resource root relative to the executable directory (e.g. "../Resources"). */
  resourceRoot: string;
  /** Identity files relative to {@link resourceRoot}. */
  resourceFiles: Readonly<Record<string, string>>;
  /** Accepted (outer omni.ja, distribution/policies.json) resource pairs. */
  resourceVariants: ReadonlyArray<Readonly<{ "omni.ja": string; "distribution/policies.json": string }>>;
  /** Preference sources that must match exactly, or must be absent. */
  directoryChecks: ReadonlyArray<Readonly<{ path: string; names?: readonly string[]; absent?: true }>>;
}

/** The original resources or the app's deterministic, verified search-only
 * patch (Windows x64 only; search adoption is not verified elsewhere). */
const WINDOWS_RESOURCE_VARIANTS = [
  { "omni.ja": "bc56050665ec1815c2af31d931a7d633c74805c97a4af9b4469c2554c1d1038b", "distribution/policies.json": "10eae90f5e057e5586b4a0dde0b7bee0cf7d19e174ee861a4a084162aa446f24" },
  { "omni.ja": "b97a98f737910c078328ec68d5f465ed9dc37d4613a9bad6c0ef68bcd28fcf48", "distribution/policies.json": "4ab17ac6382d30f26d12a032cb2f728c48b97343f18c26f6d88801e7a9441ff8" },
] as const;

const KERNEL_MANIFESTS: Readonly<Record<string, CamoufoxKernelManifest>> = {
  "win32-x64": {
    platform: "win32",
    arch: "x64",
    executable: "camoufox.exe",
    executableFiles: {
      "camoufox.exe": "02c0a72610014670aec0d82f9b10b33cf99db89758e0863db0ae283775a08e72",
      "xul.dll": "a4ff74c368bc785f91ceeffef7968528e1f04187fc90e780df13833dba6af136",
    },
    resourceRoot: ".",
    resourceFiles: {
      "camoufox.cfg": "d6fe06646948cb38911a36797fbba2c569d88ff8215984b45f6af384c9b2ea61",
      "properties.json": "10d5cfb6c8eb3824485734362a3920e07b36c3801770fffcc14a3546e56f81f4",
      "browser/omni.ja": "46cef624723c07d00a44ac651749e5e6267f54799c933397e86b18ae7a5c3861",
      "defaults/pref/channel-prefs.js": "ef9fba57b2c3755b630b44ccfe703e2753d538fa50e3c52fc279c29e6db8200f",
    },
    resourceVariants: WINDOWS_RESOURCE_VARIANTS,
    directoryChecks: [
      { path: "defaults", names: ["pref"] },
      { path: "defaults/pref", names: ["channel-prefs.js"] },
      { path: "distribution", names: ["policies.json"] },
    ],
  },
  "darwin-arm64": {
    platform: "darwin",
    arch: "arm64",
    executable: "camoufox",
    executableFiles: {
      camoufox: "e468f25acba5085624da4d1ac809fd5679fa281ed2b0265f82efe63904900b33",
      XUL: "a2493491a898c1b994955a90efd2cf02e6d9841884a6cf3a8a32dc9f565e00b8",
    },
    resourceRoot: "../Resources",
    resourceFiles: {
      "camoufox.cfg": "d6fe06646948cb38911a36797fbba2c569d88ff8215984b45f6af384c9b2ea61",
      "properties.json": "10d5cfb6c8eb3824485734362a3920e07b36c3801770fffcc14a3546e56f81f4",
      "browser/omni.ja": "44abc31460b31c3a7507b95d6a49aaa732294cfacdcc0439cf042528a840fb54",
    },
    // The measured macOS build has no external defaults/pref directory; an
    // unexpected one would be an unverified preference source, so it must not
    // exist rather than being silently ignored.
    resourceVariants: [
      { "omni.ja": "bed61930f353ef21011487c4c0fc84e64103b00617b5f8dd0538fb261d0732a5", "distribution/policies.json": "10eae90f5e057e5586b4a0dde0b7bee0cf7d19e174ee861a4a084162aa446f24" },
    ],
    directoryChecks: [
      { path: "distribution", names: ["policies.json"] },
      { path: "defaults", absent: true },
    ],
  },
};

export function camoufoxKernelManifest(platform: string, arch: string): CamoufoxKernelManifest | undefined {
  return KERNEL_MANIFESTS[`${platform}-${arch}`];
}

/** Font resources are verified relative to the same resource root. The eight
 * measured families are byte-identical in the Windows x64 and macOS arm64
 * builds, but each preset revision keeps its own verification key. */
export function camoufoxFontFiles(revision: import("@multizen/types").FontPresetRevision): Readonly<Record<string, string>> {
  if (revision !== "camoufox-win-v1" && revision !== "camoufox-mac-v1") throw new Error("Unknown font preset revision");
  return CAMOUFOX_FONT_FILES;
}

/** Native-control sentinels measured on each host. A hidden host font must
 * measure like the fallback; a visible one must differ from it. */
export function fontSentinelsForRevision(revision: import("@multizen/types").FontPresetRevision): readonly string[] {
  if (revision === "camoufox-win-v1") return ["SimSun", "Microsoft YaHei", "Bahnschrift"];
  if (revision === "camoufox-mac-v1") return ["PingFang SC", "Songti SC", "Heiti SC"];
  throw new Error("Unknown font preset revision");
}
