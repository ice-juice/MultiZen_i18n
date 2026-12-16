import { afterEach, expect, it, vi } from "vitest";
import { GitHubProvider } from "electron-updater/out/providers/GitHubProvider";
import { APPLICATION_RELEASE_SOURCE, APPLICATION_RELEASES_URL } from "../src/shared/releaseSource";

afterEach(() => vi.unstubAllEnvs());

it.each([
  ["win32", "x64", "latest.yml", "MultiZen-2.0.0-win-x64.exe"],
  ["darwin", "x64", "latest-mac.yml", "MultiZen-2.0.0-mac-x64.zip"],
  ["darwin", "arm64", "latest-mac.yml", "MultiZen-2.0.0-mac-arm64.zip"],
  ["linux", "x64", "latest-linux.yml", "MultiZen-2.0.0-linux-x86_64.AppImage"],
  ["linux", "arm64", "latest-linux-arm64.yml", "MultiZen-2.0.0-linux-arm64.AppImage"],
])("the actual updater provider resolves %s/%s metadata and assets only from this repository", async (platform, arch, channel, asset) => {
  vi.stubEnv("TEST_UPDATER_ARCH", arch);
  const requests: string[] = [];
  const executor = { request: vi.fn(async (options: { protocol: string; hostname: string; path: string }) => {
    const url = `${options.protocol}//${options.hostname}${options.path}`; requests.push(url);
    if (url === `${APPLICATION_RELEASES_URL}.atom`) return `<feed><entry><title>2.0.0</title><link href="${APPLICATION_RELEASES_URL}/tag/v2.0.0"/><content>Released</content></entry></feed>`;
    if (url === `${APPLICATION_RELEASES_URL}/latest`) return JSON.stringify({ tag_name: "v2.0.0" });
    if (url === `${APPLICATION_RELEASES_URL}/download/v2.0.0/${channel}`) return JSON.stringify({ version: "2.0.0", files: [{ url: asset, sha512: Buffer.alloc(64, 1).toString("base64"), size: 123 }], releaseDate: "2026-12-04T00:00:00Z" });
    throw new Error(`Unexpected request ${url}`);
  }) };
  const provider = new GitHubProvider(APPLICATION_RELEASE_SOURCE, { allowPrerelease: false, channel: "latest", fullChangelog: false } as never, { platform, executor } as never);
  const info = await provider.getLatestVersion();
  expect(info.version).toBe("2.0.0");
  expect(provider.resolveFiles(info)[0]?.url.href).toBe(`${APPLICATION_RELEASES_URL}/download/v2.0.0/${asset}`);
  expect(requests).toEqual([`${APPLICATION_RELEASES_URL}.atom`, `${APPLICATION_RELEASES_URL}/latest`, `${APPLICATION_RELEASES_URL}/download/v2.0.0/${channel}`]);
});
