import source from "./releaseSource.json";

/** MultiZen application releases only; browser engines retain their verified upstream assets. */
export const APPLICATION_RELEASE_SOURCE = Object.freeze({ ...source, provider: "github" as const });
export const APPLICATION_REPOSITORY = `${source.owner}/${source.repo}`;
export const APPLICATION_REPOSITORY_URL = `https://github.com/${APPLICATION_REPOSITORY}`;
export const APPLICATION_RELEASES_URL = `${APPLICATION_REPOSITORY_URL}/releases`;
export const APPLICATION_LATEST_RELEASE_API = `https://api.github.com/repos/${APPLICATION_REPOSITORY}/releases/latest`;

/** The first public release used unversioned installer names. */
export function applicationDownloadUrl(version: string, platform: string, arch: string): string {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
    throw new Error("Invalid stable release version");
  }
  if (platform === "darwin" && (arch === "arm64" || arch === "x64")) {
    const prefix = version === "0.4.17" ? "MultiZen" : `MultiZen-${version}`;
    return `${APPLICATION_RELEASES_URL}/download/v${version}/${prefix}-mac-${arch}.dmg`;
  }
  return `${APPLICATION_RELEASES_URL}/tag/v${version}`;
}
