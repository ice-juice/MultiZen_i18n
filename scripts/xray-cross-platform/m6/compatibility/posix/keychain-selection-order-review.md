# Pin the user search list before selecting the private default

Product run `47259120445`, candidate `6eea2a0e4c7133d569f5c93214fbae2f9ee29f108ab5becdd7450b8eba511eda`, failed normal K2 on both Macs after completing the partition step. Original three-file artifacts are preserved under `scripts/xray-cross-platform/evidence/m6/keychain-fixture-ci-runs/47259120445/`:

- ARM artifact `15807355073`, ZIP SHA256 `acf7a64b87086270fbc34fa5c39c528bdbb96915735e842a20a3351655d3f155`.
- Intel artifact `15807105985`, ZIP SHA256 `fa116008a7a9e5952c51dc6cc53d86aea46ef7035f69f4378fca1303df9ca1c8`.

Both fixture reports record `partitionObservation.phase=complete`, one DECRYPT and one PARTITION_ID entry before and after, command exit zero, and unchanged owner and persistent item reference. Their last native operation is `select-default`, followed by `UNOWNED_ACCOUNT_SETTINGS_CHANGED`. The initial user/effective defaults were login, user list `[login]`, and effective list `[login, System]`. Selecting the private default also changed the returned lists to `[private]` and `[private, System]`. Common/system/dynamic domains remained unchanged. The old registered postcondition changed only defaults, so the derived list state was correctly rejected. Application probes had not started.

The observed change matches Apple's public preference behavior. Pinned [Apple Security source](https://github.com/apple-oss-distributions/Security/tree/db15acbe6a7f257a859ad9a3bb86097bfe0679d9), archive SHA256 `39015df163c46521d139e83ec92f921527f952fe1659e44e1a5b45c6aaa497d6`, contains:

- `OSX/libsecurity_keychain/lib/DLDBListCFPref.cpp:938-977`: read an explicit search-list preference; absent a usable preference, lines 969-972 derive a singleton from the current default.
- The same file, lines 981-994: setting a nonempty search list records that explicit list independently of the default.
- `OSX/libsecurity_keychain/lib/StorageManager.cpp:595-617`: the default setter reverts/saves the default preference without first pinning an explicit search list.

The lease now registers and performs `select-search` before `select-default`. The first exact state retains the observed defaults and foreign domains, sets the user list to `[private]`, and derives the effective list as `dynamic + user + common`. The second exact state changes only the two defaults. Each mutation still requires a durable intent and registered postcondition before native execution; arbitrary intermediate states are not accepted. Creation, partition audit, file identity checks, allowed-state matching, C code and marker contracts are unchanged.

Recovery still restores default before search, with the original ordering and identities checked. It restores the public API snapshot; it does not claim byte-for-byte restoration of private preference serialization or whether an originally implicit list remains implicit. The five new decision tests use the real lease mutation and recovery logic with simulated public preference I/O: reproduce the old default-first failure, verify the two exact registered states, recover an interruption between selection steps, preserve an explicit multi-entry list's order, and reject foreign-domain/list/original-file-identity drift before additional native writes. The in-memory journal mock checks that intent was persisted before each mutation; it is not a native durability test.

Validation: 41 lease tests passed; all `test_keychain*.py` yielded 73 tests, 72 passed and one existing POSIX descriptor test skipped on Windows. No C/SDK change requires another compile-only probe. Complete normal K2 must still pass on both native architectures before K3 can proceed. Original fixture FAIL and `FAIL_CLEANUP_UNKNOWN` / `RECOVERY_PREVIOUS_CLEANUP_FAILED` results are unchanged; no local test converts them into acceptance evidence.
