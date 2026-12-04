"""Fetch a pinned, private Linux Zig toolchain; never install into the OS."""
import hashlib
import json
import pathlib
import tarfile
import urllib.request

HERE = pathlib.Path(__file__).resolve().parent
VERSION = "0.15.2"
URL = "https://ziglang.org/download/0.15.2/zig-x86_64-linux-0.15.2.tar.xz"
SHA256 = "02aa270f183da276e5b5920b1dac44a63f1a49e55050ebde3aecc9eb82f93239"
SIZE = 53733924


def main():
    runtime = HERE / ".runtime"
    runtime.mkdir(exist_ok=True)
    archive = runtime / "zig-linux.tar.xz"
    if not archive.exists() or hashlib.sha256(archive.read_bytes()).hexdigest() != SHA256:
        with urllib.request.urlopen(URL, timeout=60) as source:
            contents = source.read(SIZE + 1)
        if len(contents) != SIZE or hashlib.sha256(contents).hexdigest() != SHA256:
            raise RuntimeError("Compiler archive differs from pinned official index")
        archive.write_bytes(contents)
    destination = runtime / f"zig-x86_64-linux-{VERSION}"
    if not (destination / "zig").is_file():
        with tarfile.open(archive, "r:xz") as bundle:
            for entry in bundle.getmembers():
                path = (runtime / entry.name).resolve()
                if not path.is_relative_to(runtime.resolve()) or entry.islnk() or entry.issym():
                    raise RuntimeError("Unexpected compiler archive path/link")
            bundle.extractall(runtime)
    print(json.dumps({"toolchain": f"zig-{VERSION}", "archiveUrl": URL,
                      "archiveSha256": SHA256, "archiveBytes": SIZE,
                      "scope": "private M0 probe compiler; not project toolchain selection"}))


if __name__ == "__main__":
    main()
