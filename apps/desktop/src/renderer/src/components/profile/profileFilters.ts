import type { BrowserEngine, ProfileSummary } from "@multizen/types";
import type { TileData, TileState } from "./ProfileTile";

export interface ProfileFilters {
  name: string;
  engine: BrowserEngine | "";
  statuses: TileState[];
  /** `tag:` prefix keeps real tag names distinct from the untagged option. */
  tags: string[];
  proxy: string;
}

export const emptyProfileFilters = (): ProfileFilters => ({ name: "", engine: "", statuses: [], tags: [], proxy: "" });

export function compareProfileNumbers(a: ProfileSummary, b: ProfileSummary): number {
  // Production rows always have a number. Keep legacy/test rows deterministic.
  return (a.profileNumber ?? Number.MAX_SAFE_INTEGER) - (b.profileNumber ?? Number.MAX_SAFE_INTEGER)
    || a.id.localeCompare(b.id);
}

export function matchesProfileFilters(profile: TileData, filters: ProfileFilters): boolean {
  const name = filters.name.trim().toLowerCase();
  const number = /^#(\d+)$/.exec(name);
  if (number ? profile.profileNumber !== Number(number[1]) : !profile.name.toLowerCase().includes(name)) return false;
  if (filters.engine && profile.engine !== filters.engine) return false;
  if (filters.statuses.length && !filters.statuses.includes(profile.state)) return false;
  if (filters.tags.length && !filters.tags.some(tag => tag === "untagged" ? profile.tags.length === 0 : profile.tags.includes(tag.slice(4)))) return false;

  const proxy = filters.proxy.trim().toLowerCase();
  if (proxy) {
    // Modern routes supersede legacy proxy values. Include both saved and still
    // running routes when an edited proxy takes effect only at the next launch.
    const hosts = profile.network
      ? [...(profile.networkState?.saved?.hops ?? []), ...(profile.networkState?.running?.hops ?? [])].map(hop => hop.host)
      : profile.proxy ? [profile.proxy.host] : [];
    if (!hosts.some(host => host.toLowerCase().includes(proxy))) return false;
  }
  return true;
}
