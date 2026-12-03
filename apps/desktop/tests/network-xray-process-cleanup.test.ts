import { createServer } from "node:net";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { removeXrayPrivateFiles, snapshotXrayPrivateFiles, type PrivateDirectoryIdentity } from "../src/main/xray/XrayProcessAdapter";

const owned: string[] = [];
afterEach(async () => { for (const path of owned.splice(0)) await rm(path, { recursive: true, force: true }); });
async function privateFixture() {
  const path = await realpath(await mkdtemp(join(tmpdir(), "multizen-owned-cleanup-")));
  owned.push(path);
  const observed = await lstat(path);
  return { path, dev: observed.dev, ino: observed.ino, uid: observed.uid, mode: observed.mode } as PrivateDirectoryIdentity;
}

it("removes an empty owned directory only when its identity still matches", async () => {
  const directory = await privateFixture();
  expect(await removeXrayPrivateFiles(directory)).toBe(true);
  await expect(lstat(directory.path)).rejects.toMatchObject({ code: "ENOENT" });
});

it("keeps unknown entries and reports cleanup uncertainty instead of recursively deleting", async () => {
  const directory = await privateFixture();
  await writeFile(join(directory.path, "foreign.txt"), "keep-this");
  expect(await removeXrayPrivateFiles(directory)).toBe(false);
  expect(await readFile(join(directory.path, "foreign.txt"), "utf8")).toBe("keep-this");
});

it("does not delete a replacement directory even when its pathname is unchanged", async () => {
  const directory = await privateFixture();
  const previous = directory.path + "-previous";
  owned.push(previous);
  await rename(directory.path, previous);
  await mkdir(directory.path);
  await writeFile(join(directory.path, "foreign.txt"), "replacement");
  expect(await removeXrayPrivateFiles(directory)).toBe(false);
  expect(await readFile(join(directory.path, "foreign.txt"), "utf8")).toBe("replacement");
});

it("does not follow a directory junction or symbolic link to a foreign directory", async () => {
  const directory = await privateFixture(), foreign = await privateFixture();
  await rm(directory.path, { recursive: true });
  await writeFile(join(foreign.path, "foreign.txt"), "not-owned");
  await symlink(foreign.path, directory.path, process.platform === "win32" ? "junction" : "dir");
  expect(await removeXrayPrivateFiles(directory)).toBe(false);
  expect(await readFile(join(foreign.path, "foreign.txt"), "utf8")).toBe("not-owned");
});

it.skipIf(process.platform === "win32")("snapshots only real private socket/lock identities and refuses a replaced lock", async () => {
  const directory = await privateFixture();
  const listener = createServer();
  await new Promise<void>((yes, no) => { listener.once("error", no); listener.listen(join(directory.path, "core.sock"), yes); });
  try {
    await chmod(join(directory.path, "core.sock"), 0o600);
    const lock = join(directory.path, "core.sock.lock");
    await writeFile(lock, "", { mode: 0o600 });
    await snapshotXrayPrivateFiles(directory);
    await rename(lock, join(directory.path, "saved.lock"));
    await writeFile(lock, "replacement", { mode: 0o600 });
    expect(await removeXrayPrivateFiles(directory)).toBe(false);
    expect(await readFile(lock, "utf8")).toBe("replacement");
  } finally { await new Promise<void>(resolve => listener.close(() => resolve())); }
});
