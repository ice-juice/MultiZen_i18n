import { createHash } from "node:crypto";
import type { FingerprintConfig, Profile } from "@multizen/types";
import { fingerprintIdentityError } from "@multizen/types";

export function camoufoxOsForDevice(device: string): "windows" | "macos" | "linux" {
  if (device.startsWith("mac") || device.startsWith("imac")) return "macos";
  if (device.startsWith("windows")) return "windows";
  if (device.startsWith("linux")) return "linux";
  throw fingerprintIdentityError("FINGERPRINT_DEVICE_UNSUPPORTED");
}

/** Domain-separated stable streams; never modify process-wide Math.random. */
export function camoufoxNoiseSeed(seed: string, surface: string): number {
  return createHash("sha256").update(`multizen/camoufox/v1/${surface}\0${seed}`).digest().readUInt32BE(0) || 1;
}

/** First-materialization hints. camoufoxIdentity saves the complete native
 * result and reuses it on restart. Chrome-specific UA/Client Hints are not
 * mapped to Firefox. The finite BrowserForge screen dataset is only a hint;
 * the adapter applies and validates the complete screen group together.
 * A single region-qualified locale avoids camoufox-js's asynchronous bare
 * language lookup; the adapter subsequently sets all locale surfaces. */
export function camoufoxConfigForProfile(profile: Profile): Record<string, unknown> {
  const fp: FingerprintConfig = profile.fingerprint;
  const seed = fp.seed ?? profile.id;
  return {
    os: camoufoxOsForDevice(fp.device),
    locale: fp.locale,
    i_know_what_im_doing: true,
    screen: { minWidth: fp.screen.width, maxWidth: fp.screen.width, minHeight: fp.screen.height, maxHeight: fp.screen.height },
    viewport: null,
    config: {
      timezone: fp.timezone,
      "navigator.hardwareConcurrency": fp.hardwareConcurrency,
      "fonts:spacing_seed": camoufoxNoiseSeed(seed, "fonts"),
      "audio:seed": camoufoxNoiseSeed(seed, "audio"),
      "canvas:seed": camoufoxNoiseSeed(seed, "canvas"),
      "canvas:aaOffset": (camoufoxNoiseSeed(seed, "canvas-aa") % 101) - 50,
    },
  };
}
