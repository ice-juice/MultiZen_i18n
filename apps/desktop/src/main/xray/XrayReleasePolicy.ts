import type { XrayCapabilities } from "@multizen/types";
import { xrayPlatformCapabilities, type XrayPlatformKey } from "./XrayPlatform";

/** Release-controlled exclusions; renderer input and environment variables cannot override them. */
export const XRAY_DISABLED_PLATFORMS: readonly XrayPlatformKey[] = Object.freeze([]);

export function getXrayCapabilities(): XrayCapabilities {
  return xrayPlatformCapabilities(undefined, XRAY_DISABLED_PLATFORMS);
}
