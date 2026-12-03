# M2 native host build

Run from `<project>` on the target's native OS and architecture:

```text
node apps/desktop/scripts/build-xray-host.mjs --platform <darwin|linux> --arch <x64|arm64> --output apps/desktop/release/xray-staging/<run>/<platform-key>/host-build/xray-host
node --test scripts/xray-cross-platform/m2/build/cli.test.mjs
node --test scripts/xray-cross-platform/m2/build/support.test.mjs
```

The script compiles C11 with `-O2 -Wall -Wextra -Werror`, validates binary format and protocol 2 / HTTP / target / required capabilities, and writes `host-build-receipt.json` beside the new executable. It refuses cross-target compilation and existing output or receipt. Source hashes are checked again after compilation. Publication uses a same-filesystem hard link, so a concurrent destination produces EEXIST rather than being overwritten. The receipt is reserved with exclusive creation before compilation and updated only through its held file descriptor; a replaced pathname is reported as failure and its new contents are preserved. Failed stages remain available for review and cannot be silently reused.

Each build tool runs in a new POSIX session. Timeout or excessive output kills only that command's process group and has a further 250 ms bound for inherited stdout/stderr to close; the runner then releases its pipe handles and returns an explicit failure even if close was not observed. It does not follow a process that deliberately escapes to another group. Static-compile timeout/output overflow is terminal rather than triggering another compilation. Tests include compiler-time creation of the final output, replacement of the reserved receipt, and a compiler child retaining stdout after its parent exits.

macOS uses `xcrun --sdk macosx` for both clang and SDK selection with a 13.0 deployment target. This records the host's minimum build target; it does not claim the complete application runs on macOS 13. Linux first attempts static linkage, then records an explicit dynamic fallback. The receipt includes ELF interpreter, needed libraries and GLIBC symbol versions from `readelf`; it is not a substitute for running on the claimed minimum distribution. Neither path downloads compilers, modifies system settings, signs with a Developer ID, or publishes an installer.

The M1 asset flow supplies the official core separately. Pass the resulting host to M1 `finalize --host <native-host>` and retain the unsigned build receipt. macOS final signing changes bytes, so the final runtime digest belongs to M1's post-signing step. Version smoke proves only executable identity; functional M2 tests are separate.

On Windows, the native C# host is compiled by `prepare-xray.mjs prepare --target win32-x64`. The POSIX builder deliberately rejects Windows. The Windows host test suite lives in `../windows-host`.
