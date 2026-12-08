/** Measured Windows x64 Camoufox 152.0.4-beta.30. These files already ship in
 * the engine; the app neither installs system fonts nor redistributes OS fonts.
 * Arimo/Cousine/Tinos and Noto resources carry SIL OFL 1.1 metadata. */
export const BUNDLED_FONT_FAMILIES = [
  "Arimo", "Cousine", "Tinos", "Noto Sans SC", "Noto Sans TC", "Noto Sans JP", "Noto Sans KR", "Noto Sans Symbols2",
] as const;

export const CAMOUFOX_PRIVACY_FILES: Readonly<Record<string, string>> = {
  "camoufox.exe": "02c0a72610014670aec0d82f9b10b33cf99db89758e0863db0ae283775a08e72",
  "xul.dll": "a4ff74c368bc785f91ceeffef7968528e1f04187fc90e780df13833dba6af136",
  "camoufox.cfg": "d6fe06646948cb38911a36797fbba2c569d88ff8215984b45f6af384c9b2ea61",
  "properties.json": "10d5cfb6c8eb3824485734362a3920e07b36c3801770fffcc14a3546e56f81f4",
  "browser/omni.ja": "46cef624723c07d00a44ac651749e5e6267f54799c933397e86b18ae7a5c3861",
  "defaults/pref/channel-prefs.js": "ef9fba57b2c3755b630b44ccfe703e2753d538fa50e3c52fc279c29e6db8200f",
};
/** The original resources or the app's deterministic, verified search-only patch. */
export const CAMOUFOX_RESOURCE_VARIANTS = [
  { "omni.ja": "bc56050665ec1815c2af31d931a7d633c74805c97a4af9b4469c2554c1d1038b", "distribution/policies.json": "10eae90f5e057e5586b4a0dde0b7bee0cf7d19e174ee861a4a084162aa446f24" },
  { "omni.ja": "b97a98f737910c078328ec68d5f465ed9dc37d4613a9bad6c0ef68bcd28fcf48", "distribution/policies.json": "4ab17ac6382d30f26d12a032cb2f728c48b97343f18c26f6d88801e7a9441ff8" },
] as const;
export const CAMOUFOX_FONT_FILES: Readonly<Record<string, string>> = {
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
