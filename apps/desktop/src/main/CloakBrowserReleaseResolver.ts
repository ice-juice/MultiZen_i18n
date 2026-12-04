/** Public GitHub archives only. Licensed Pro downloads are a separate product contract. */
export const CLOAKBROWSER_RELEASE_PAGE_SIZE = 30;
export const CLOAKBROWSER_RELEASE_MAX_PAGES = 2;
const RELEASES = "https://api.github.com/repos/CloakHQ/CloakBrowser/releases";
const DOWNLOADS = "https://github.com/CloakHQ/CloakBrowser/releases/download/";

export function cloakBrowserReleasesUrl(page: number): string {
  if (!Number.isInteger(page) || page < 1 || page > CLOAKBROWSER_RELEASE_MAX_PAGES) throw new Error("CloakBrowser release page is outside the bounded public search");
  // Keep the original page-one URL; CI authorizes only these two exact URLs.
  return `${RELEASES}?per_page=${CLOAKBROWSER_RELEASE_PAGE_SIZE}${page === 1 ? "" : `&page=${page}`}`;
}

interface ReleaseAsset { name: string; browser_download_url: string; state?: string }
interface PublicRelease { tag_name: string; published_at: string; draft: boolean; prerelease: boolean; assets: ReleaseAsset[] }
export interface CloakBrowserReleaseEvidence {
  tag: string;
  publishedAt: string;
  observedAt: string;
  ageDays: number;
  distribution: "public-github-archive";
  firstObservedTag: string;
  metadataPage: number;
  inspectedReleases: number;
  maxPages: number;
  pageSize: number;
  checksumUrl: string;
  archiveName: string;
  archiveSha256: string;
  scope: string;
}
export interface PublicCloakBrowserManifest {
  version: string;
  url: string;
  sha256: string;
  release: CloakBrowserReleaseEvidence;
}
type Fetch = (url: string, options?: RequestInit) => Promise<Response>;

async function boundedText(response: Response, limit: number): Promise<string> {
  if (!response.body) throw new Error("CloakBrowser metadata response has no body");
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) throw new Error("CloakBrowser metadata exceeds the bounded response size");
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  const joined = new Uint8Array(bytes); let offset = 0;
  for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder("utf-8", { fatal: true }).decode(joined);
}

function releaseList(value: unknown): PublicRelease[] {
  if (!Array.isArray(value) || value.length > CLOAKBROWSER_RELEASE_PAGE_SIZE) throw new Error("Invalid CloakBrowser release page");
  for (const release of value) {
    if (!release || typeof release !== "object" || typeof release.tag_name !== "string"
        || typeof release.draft !== "boolean" || typeof release.prerelease !== "boolean" || !Array.isArray(release.assets)
        || release.assets.some((asset: ReleaseAsset) => !asset || typeof asset.name !== "string" || typeof asset.browser_download_url !== "string")) {
      throw new Error("Invalid CloakBrowser release metadata");
    }
  }
  return value as PublicRelease[];
}

function exactPublicAsset(release: PublicRelease, name: string): ReleaseAsset | undefined {
  const matches = release.assets.filter(asset => asset.name === name);
  if (matches.length > 1) throw new Error(`Ambiguous CloakBrowser asset ${name}`);
  const asset = matches[0];
  if (!asset) return undefined;
  if (asset.browser_download_url !== `${DOWNLOADS}${release.tag_name}/${name}` || (asset.state !== undefined && asset.state !== "uploaded")) {
    throw new Error(`CloakBrowser asset ${name} is not an uploaded official release asset`);
  }
  return asset;
}

export async function resolvePublicCloakBrowserManifest(fetch: Fetch, assetName: string, now = new Date()): Promise<PublicCloakBrowserManifest> {
  if (!/^cloakbrowser-(?:darwin-(?:arm64|x64)\.tar\.gz|windows-x64\.zip|linux-(?:arm64|x64)\.tar\.gz)$/.test(assetName)) {
    throw new Error("Unsupported CloakBrowser public archive name");
  }
  let firstObservedTag = "?", inspectedReleases = 0, inspectedPages = 0;
  // On 2026-12-03 the public Mac archive is release #31 of 33. Two pages
  // restore that existing public channel without an unbounded history crawl.
  for (let page = 1; page <= CLOAKBROWSER_RELEASE_MAX_PAGES; page++) {
    const response = await fetch(cloakBrowserReleasesUrl(page), {
      headers: { accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`HTTP ${response.status} fetching CloakBrowser releases (page ${page})`);
    }
    const releases = releaseList(JSON.parse(await boundedText(response, 4 * 1024 * 1024)));
    inspectedPages = page;
    if (page === 1) firstObservedTag = releases[0]?.tag_name ?? "?";
    for (const release of releases) {
      inspectedReleases++;
      // Pro metadata is public but its binaries need a separate license flow.
      // Numeric public tags also keep version-directory names traversal-free.
      const version = /^chromium-v?(\d+(?:\.\d+){3,4})$/.exec(release.tag_name)?.[1];
      if (release.draft || release.prerelease || !version) continue;
      const asset = exactPublicAsset(release, assetName);
      if (!asset) continue;
      const sums = exactPublicAsset(release, "SHA256SUMS");
      if (!sums) continue; // Never return an unverified archive.
      const published = Date.parse(release.published_at);
      if (!Number.isFinite(published)) throw new Error("CloakBrowser public release has no valid publication date");
      const checksumResponse = await fetch(sums.browser_download_url, { signal: AbortSignal.timeout(30_000) });
      if (!checksumResponse.ok) {
        await checksumResponse.body?.cancel().catch(() => {});
        throw new Error(`HTTP ${checksumResponse.status} fetching CloakBrowser SHA256SUMS`);
      }
      const checksumText = await boundedText(checksumResponse, 128 * 1024);
      const hashes: string[] = [];
      for (const line of checksumText.split(/\r?\n/)) {
        const match = /^([a-f0-9]{64})\s+\*?(\S+)\s*$/i.exec(line);
        if (match?.[2] === assetName) hashes.push(match[1]!.toLowerCase());
      }
      if (hashes.length !== 1) throw new Error(`CloakBrowser SHA256SUMS must contain exactly one checksum for ${assetName}`);
      return { version, url: asset.browser_download_url, sha256: hashes[0]!, release: {
        tag: release.tag_name, publishedAt: release.published_at, observedAt: now.toISOString(),
        ageDays: Math.max(0, Math.floor((now.getTime() - published) / 86_400_000)),
        distribution: "public-github-archive", firstObservedTag, metadataPage: page, inspectedReleases,
        maxPages: CLOAKBROWSER_RELEASE_MAX_PAGES, pageSize: CLOAKBROWSER_RELEASE_PAGE_SIZE, checksumUrl: sums.browser_download_url,
        archiveName: assetName, archiveSha256: hashes[0]!,
        scope: "Newest matching archive within the bounded public release list; may be historical, not the current licensed Pro channel",
      } };
    }
    if (releases.length < CLOAKBROWSER_RELEASE_PAGE_SIZE) break;
  }
  throw new Error(`No checksummed public CloakBrowser release has asset ${assetName} within ${inspectedPages} page(s) / ${inspectedReleases} release(s) (limit ${CLOAKBROWSER_RELEASE_MAX_PAGES} x ${CLOAKBROWSER_RELEASE_PAGE_SIZE}). First observed tag: ${firstObservedTag}. Licensed Pro downloads are not used.`);
}
