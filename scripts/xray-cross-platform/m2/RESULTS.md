# M2 native host and adapter validation

Status: complete. All five native targets passed on commit `8c6e694dbf78b0b2e0e9c134fcd0c629cc191428fa7ae42f831f8ce465c7dfe3`, run [47033572361](https://github.com/ice-juice/MultiZen_i18n/actions/runs/47033572361). All artifact digests and reported source bytes were independently checked. No M2 result establishes packaged application acceptance.

## Native candidates

| Run | Candidate | Result |
| --- | --- | --- |
| [47028033314](https://github.com/ice-juice/MultiZen_i18n/actions/runs/47028033314) | `f0ae371` | Windows passed. GCC rejected ambiguous indentation and unchecked fortified writes. Both Macs built, but readiness sometimes re-queried peer credentials after the peer had closed. |
| [47029537082](https://github.com/ice-juice/MultiZen_i18n/actions/runs/47029537082) | `430317b` | Windows and both Linux gates passed. Each Mac passed 300 lifecycle, 100 parent-death, 12 protocol, 7 topology and 6 native adapter cases. Each Mac passed 7/12 controlled relay cases; five failures remain recorded. |
| [47031481308](https://github.com/ice-juice/MultiZen_i18n/actions/runs/47031481308) | `f144080` | Diagnostics ruled out a surviving listener. The Python parent had not reaped its own exited host. Backpressure still stalled at 671744 uploaded bytes on both Macs. |
| [47033572361](https://github.com/ice-juice/MultiZen_i18n/actions/runs/47033572361) | `8c6e694` | All five gates passed. Each Mac: 431 host cases, 6 native adapter checks, 44 unit tests. Each Linux: 410 host cases, 6 native adapter checks, 44 unit tests. Windows: 16 host groups, 6 native adapter checks, 43 unit tests and one documented POSIX-only skip. |

Each run's five downloaded artifacts were compared with the exact run-page SHA-256 values. Reported source bytes were independently bound to the committed Git blobs, including the Windows CRLF checkout representation:

- [First run downloads](../evidence/m2/ci-runs/47028033314/verified-downloads.json) and [source binding](../evidence/m2/ci-runs/47028033314/source-binding-review.json).
- [Second run downloads](../evidence/m2/ci-runs/47029537082/verified-downloads.json) and [source binding](../evidence/m2/ci-runs/47029537082/source-binding-review.json).
- [Third run downloads](../evidence/m2/ci-runs/47031481308/verified-downloads.json) and [source binding](../evidence/m2/ci-runs/47031481308/source-binding-review.json).
- [Final downloads](../evidence/m2/ci-runs/47033572361/verified-downloads.json) and [source binding](../evidence/m2/ci-runs/47033572361/source-binding-review.json).

## Corrections and remaining evidence

GCC remains configured with `-Wall -Wextra -Werror`. The production host now authenticates each readiness connection once after connecting and before writing the first byte. Later reads consume the response already buffered on that authenticated connection. The main loop still checks parent, core and guardian identities. Both native Mac results confirm that the earlier readiness failures no longer occur in their full lifecycle matrices.

The third candidate added precise role, port and transfer observations without declaring unknown identities stopped. They showed the host was already exited but still unreaped by its Python test parent. The final harness calls `poll()` on its own child before independently inspecting the saved identities; all roles must still be missing, replaced or stopped. The same five-second deadline covers fault, connection shutdown, identity checks and port reuse.

Darwin compares Unix-socket peer receive space against the sender's low-water mark. Its default can exceed the controlled peer's 1024-byte receive buffer, suppressing writable notifications despite available space. The production host now sets and reads back `SO_SNDLOWAT=1` on each Darwin UDS. Linux is unchanged. The small buffers, 500 ms read pause, full 4 MiB transfer and twenty-second limit remain. Final arm64 evidence completed 4194560 response bytes in 627.862 ms; its four active-fault cases confirmed cleanup in 119–220 ms. These are observations from this CI environment, not a cross-machine performance guarantee.

The controlled relay fixture is not official Xray. Its independent FIN behavior cannot override the official-core end-to-end request-FIN limitation established in M0. The real-core lifecycle and native adapter reports use the original pinned executable hashes.

The Windows gate includes 16 host groups, 80 instrumented atomic creation-window faults, 120 lifecycle faults, six native adapter checks and an independently compiled historic host. The historic source is immutable test data; it is never a production resource. macOS 13 runtime acceptance, system key-store integration, browsers, installers, signature sealing and upgrade/rollback remain later product gates.
