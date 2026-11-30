/**
 * Curated, MV3-only Chrome Web Store catalog powering the in-app "Discover"
 * extension picker. Static + bundled: no runtime network, no scraping, no
 * fingerprint impact. Every entry is a hand-verified Manifest V3 extension —
 * the install pipeline rejects MV2 (`crxPipeline.ts`), so an MV2 id here would
 * fail to install and look broken.
 *
 * Ids are the genuine 32-char (a–p) Chrome Web Store ids. To refresh/extend the
 * list, re-run the curation pass (see specs/BACKLOG.md #9) and keep MV3-only.
 */

export interface CatalogCategory {
  id: string;
  labelKey: string;
}

export interface CatalogExtension {
  /** 32-char lowercase a–p Chrome Web Store id. */
  id: string;
  name: string;
  /** One short line; shown under the name in the picker. */
  descriptionKey: string;
  /** Category id (see CATALOG_CATEGORIES). */
  category: string;
}

export const CATALOG_CATEGORIES: CatalogCategory[] = [
  { id: "adblock", labelKey: "category.adblock" },
  { id: "privacy", labelKey: "category.privacy" },
  { id: "productivity", labelKey: "category.productivity" },
  { id: "password", labelKey: "category.password" },
  { id: "developer", labelKey: "category.developer" },
  { id: "utility", labelKey: "category.utility" },
  { id: "social", labelKey: "category.social" },
];

// Verified curation pass (2026-07-05): each entry confirmed against its live
// Chrome Web Store page — 32-char id, exact name, and MV3 status (explicit MV3
// statement, or a recent 2024-2026 update while still installable after Chrome
// fully disabled MV2 in stable). Classic uBlock Origin is intentionally absent
// (MV2). Keep MV3-only when extending.
export const CATALOG_EXTENSIONS: CatalogExtension[] = [
  // Ad blocking
  { id: "ddkjiahejlhfcafbddmgiahcphecmpfh", name: "uBlock Origin Lite", descriptionKey: "description.ublock", category: "adblock" },
  { id: "bgnkhhnnamicmpeenaelnjfhikgbkllg", name: "AdGuard AdBlocker", descriptionKey: "description.adguard", category: "adblock" },
  { id: "cfhdojbkjhnklbpkdaibdccddilifddb", name: "Adblock Plus - free ad blocker", descriptionKey: "description.adblockPlus", category: "adblock" },
  { id: "mlomiejdfkolichcflejclcbmpeaniij", name: "Ghostery Tracker & Ad Blocker", descriptionKey: "description.ghostery", category: "adblock" },

  // Privacy & anti-track
  { id: "pkehgijcmpdhfbdbbnkijodmdjhbjlgp", name: "Privacy Badger", descriptionKey: "description.badger", category: "privacy" },
  { id: "ihcjicgdanjaechkgeegckofjjedodee", name: "Malwarebytes Browser Guard", descriptionKey: "description.malwarebytes", category: "privacy" },
  { id: "edibdbjcniadpccecjdfdjjppcpchdlm", name: "I still don't care about cookies", descriptionKey: "description.cookies", category: "privacy" },

  // Productivity & tabs
  { id: "laookkfknpbbblfpciffpaejjkokdgca", name: "Momentum", descriptionKey: "description.momentum", category: "productivity" },
  { id: "chphlpgkkbolifaimnlloiipkdnihall", name: "OneTab", descriptionKey: "description.onetab", category: "productivity" },
  { id: "hddnkoipeenegfoeaoibdmnaalmgkpip", name: "Toby: Tab Management Tool", descriptionKey: "description.toby", category: "productivity" },
  { id: "knheggckgoiihginacbkhaalnibhilkk", name: "Notion Web Clipper", descriptionKey: "description.notion", category: "productivity" },
  { id: "kbfnbcaeplbcioakkpcpgfkobkghlhen", name: "Grammarly: AI Writing Assistant", descriptionKey: "description.grammarly", category: "productivity" },

  // Passwords & wallets
  { id: "nngceckbapebfimnlniiiahkandclblb", name: "Bitwarden Password Manager", descriptionKey: "description.bitwarden", category: "password" },
  { id: "ghmbeldphafepmbegfdlkpapadhbakde", name: "Proton Pass: Free Password Manager", descriptionKey: "description.proton", category: "password" },
  { id: "aeblfdkhhhdcdjpifhhbdiojplfjncoa", name: "1Password – Password Manager", descriptionKey: "description.onepassword", category: "password" },
  { id: "oboonakemofpalcgghocfoadofidjkkk", name: "KeePassXC-Browser", descriptionKey: "description.keepass", category: "password" },
  { id: "nkbihfbeogaeaoehlefnkodbefgpgknn", name: "MetaMask", descriptionKey: "description.metamask", category: "password" },
  { id: "bfnaelmomeimhlpmgjnjophhpkkoljpa", name: "Phantom", descriptionKey: "description.phantom", category: "password" },

  // Developer tools
  { id: "fmkadmapgofadopljbjfkapdkoienihi", name: "React Developer Tools", descriptionKey: "description.react", category: "developer" },
  { id: "lmhkpmbekcpmknklioeibfkpmmfibljd", name: "Redux DevTools", descriptionKey: "description.redux", category: "developer" },
  { id: "gppongmhjkpfnbhagpmjfkannfbllamg", name: "Wappalyzer - Technology profiler", descriptionKey: "description.wappalyzer", category: "developer" },
  { id: "bcjindcccaagfpapjjmafapmmgkkhgoa", name: "JSON Formatter", descriptionKey: "description.json", category: "developer" },
  { id: "nhdogjmejiglipccpnnnanhbledajbpd", name: "Vue.js devtools", descriptionKey: "description.vue", category: "developer" },
  { id: "bhlhnicpbhignbdhedgjhgdocnmhomnp", name: "ColorZilla", descriptionKey: "description.colorzilla", category: "developer" },

  // Utilities
  { id: "lmjnegcaeklhafolokijcfjliaokphfk", name: "Video DownloadHelper", descriptionKey: "description.video", category: "utility" },
  { id: "fdpohaocaechififmbbbbbknoalclacl", name: "GoFullPage - Full Page Screen Capture", descriptionKey: "description.gofullpage", category: "utility" },
  { id: "nlipoenfbbikpbjkfpfillcgkoblgpmj", name: "Awesome Screenshot & Screen Recorder", descriptionKey: "description.screenshot", category: "utility" },
  { id: "eimadpbcbfnmbkopoojfekhnkhdbieeh", name: "Dark Reader", descriptionKey: "description.darkreader", category: "utility" },

  // Social & shopping
  { id: "bmnlcjabgnpnenekpadlanbbkooimhnj", name: "PayPal Honey: Automated Coupons & Rewards", descriptionKey: "description.honey", category: "social" },
  { id: "chhjbpecpncaggjpdakmflnfcopglcmi", name: "Rakuten: Get Cash Back For Shopping", descriptionKey: "description.rakuten", category: "social" },
  { id: "neebplgakaahbhdphmkckjjcegoiijjo", name: "Keepa - Amazon Price Tracker", descriptionKey: "description.keepa", category: "social" },
];
